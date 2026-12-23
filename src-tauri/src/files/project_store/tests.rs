use super::backup::{
    create_rolling_backup, list_backups, restore_from_backup, MAX_ROLLING_BACKUPS,
};
use super::database::{
    checkpoint_and_switch_delete, commit_batch, db_file_path, execute_read_query,
    initialize_new_database, open_connection, open_readonly_connection, read_meta,
    rekey_cloned_project, ExpectedCanvasCondition, KeyedJsonRow, ManifestSyncHint,
    ProjectCommitBatch, ProjectReadQuery, ProjectWriteOp,
};
use super::error::{new_prefixed_uuid, now_millis, ProjectStoreErrorCode};
use super::is_project_meta_path;
use super::manifest::{
    read_cover_bytes, read_manifest, write_cover_bytes, write_manifest_atomic, ProjectManifest,
    DB_FILE_NAME, META_DIR_NAME,
};
use super::registry::{
    read_registry_at, validate_project_directory_path, write_registry_at, ProjectOrigin,
    ProjectStorageFormat, RegistryEntry, RegistryFile,
};
use super::session::{acquire_project_lock, ProjectSessionManager};
use crate::path_policy::canonicalize_simplified;
use fs2::FileExt;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

static TEST_SEQ: AtomicU64 = AtomicU64::new(0);

struct TempDir(PathBuf);

impl TempDir {
    fn new(prefix: &str) -> Self {
        let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "ai-canvas-project-store-{prefix}-{}-{seq}-{}",
            std::process::id(),
            now_millis()
        ));
        fs::create_dir_all(&root).expect("create temp dir");
        let canonical = canonicalize_simplified(&root).expect("canonical temp dir");
        Self(canonical)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn create_sample_folder_project(
    project_dir: &Path,
    name: &str,
    kind: &str,
) -> (String, Option<String>, String) {
    fs::create_dir_all(project_dir).expect("create project dir");
    let pid = new_prefixed_uuid("p2").unwrap();
    let cid = if kind == "standalone" {
        Some(new_prefixed_uuid("c2").unwrap())
    } else {
        None
    };
    let rid = new_prefixed_uuid("r2").unwrap();
    let now = now_millis();

    let lock = acquire_project_lock(project_dir).expect("acquire lock");
    let (mut conn, policy) = open_connection(project_dir, true).expect("open new db");
    initialize_new_database(
        &mut conn,
        &pid,
        name,
        kind,
        cid.as_deref(),
        &rid,
        ".",
        now,
        "0.11.28-test",
    )
    .expect("init db");
    checkpoint_and_switch_delete(&conn, policy);
    drop(conn);
    let _ = FileExt::unlock(&lock);
    drop(lock);

    let manifest = ProjectManifest::new(pid.clone(), name.to_string(), kind, now, false).unwrap();
    write_manifest_atomic(project_dir, &manifest).expect("write manifest");
    (pid, cid, rid)
}

#[test]
fn path_gate_rejects_drive_roots_traversal_symlinks_and_private_overlaps() {
    let temp = TempDir::new("path-gate");
    let user_dir = temp.path().join("workspace").join("MovieA");
    let private_dir = temp.path().join("app-private");
    let exact_home = temp.path().join("user-home");
    fs::create_dir_all(&user_dir).unwrap();
    fs::create_dir_all(&private_dir).unwrap();
    fs::create_dir_all(&exact_home).unwrap();

    // 合法任意位置子目录应通过
    let ok = validate_project_directory_path(
        &user_dir,
        std::slice::from_ref(&private_dir),
        std::slice::from_ref(&exact_home),
    )
    .expect("normal user directory allowed");
    assert_eq!(ok, user_dir);

    // 相对路径、包含 .. 的遍历路径拒绝
    assert_eq!(
        validate_project_directory_path(Path::new("relative/project"), &[], &[])
            .unwrap_err()
            .code,
        ProjectStoreErrorCode::InvalidPath
    );
    assert_eq!(
        validate_project_directory_path(&user_dir.join("..").join("MovieA"), &[], &[])
            .unwrap_err()
            .code,
        ProjectStoreErrorCode::InvalidPath
    );

    // 盘符根 / 文件系统根拒绝
    #[cfg(windows)]
    let fs_root = PathBuf::from(r"C:\");
    #[cfg(not(windows))]
    let fs_root = PathBuf::from("/");
    assert_eq!(
        validate_project_directory_path(&fs_root, &[], &[])
            .unwrap_err()
            .code,
        ProjectStoreErrorCode::InvalidPath
    );

    // 系统保留目录拒绝
    #[cfg(windows)]
    let sys_dir = PathBuf::from(r"C:\Windows");
    #[cfg(not(windows))]
    let sys_dir = PathBuf::from("/etc");
    if sys_dir.is_dir() {
        assert_eq!(
            validate_project_directory_path(&sys_dir, &[], &[])
                .unwrap_err()
                .code,
            ProjectStoreErrorCode::InvalidPath
        );
    }

    // 精确禁止根（如用户主目录根）拒绝，但其子文件夹允许
    assert_eq!(
        validate_project_directory_path(&exact_home, &[], std::slice::from_ref(&exact_home))
            .unwrap_err()
            .code,
        ProjectStoreErrorCode::InvalidPath
    );
    let home_child = exact_home.join("MyProject");
    fs::create_dir(&home_child).unwrap();
    assert!(validate_project_directory_path(&home_child, &[], &[exact_home]).is_ok());

    // 私有目录自身、其子目录以及其祖先目录均拒绝
    let private_child = private_dir.join("nested");
    fs::create_dir(&private_child).unwrap();
    for bad in [&private_dir, &private_child, temp.path()] {
        assert_eq!(
            validate_project_directory_path(bad, std::slice::from_ref(&private_dir), &[])
                .unwrap_err()
                .code,
            ProjectStoreErrorCode::PermissionDenied
        );
    }

    #[cfg(unix)]
    {
        let link = temp.path().join("linked-project");
        std::os::unix::fs::symlink(&user_dir, &link).unwrap();
        assert_eq!(
            validate_project_directory_path(&link, &[], &[])
                .unwrap_err()
                .code,
            ProjectStoreErrorCode::InvalidPath
        );
    }
}

#[test]
fn manifest_roundtrip_tamper_rejection_and_meta_path_guard() {
    let temp = TempDir::new("manifest");
    let pid = new_prefixed_uuid("p2").unwrap();
    let manifest = ProjectManifest::new(pid.clone(), "测试项目".into(), "standalone", 1_700_000_000_000, false)
        .unwrap();
    write_manifest_atomic(temp.path(), &manifest).unwrap();
    let loaded = read_manifest(temp.path()).unwrap().expect("manifest exists");
    assert_eq!(loaded, manifest);

    // 篡改 db 路径或格式应被拒绝
    fs::write(
        temp.path().join("project.aicproj"),
        r#"{"format":"ai-canvas-project","schemaVersion":1,"projectId":"p2-12345678-1234-4123-8123-123456789abc","name":"X","kind":"standalone","db":"../escape.db","updatedAt":1}"#,
    )
    .unwrap();
    assert_eq!(
        read_manifest(temp.path()).unwrap_err().code,
        ProjectStoreErrorCode::InvalidInput
    );

    // 损坏 JSON 返回 Corrupt
    fs::write(temp.path().join("project.aicproj"), b"{not-json").unwrap();
    assert_eq!(
        read_manifest(temp.path()).unwrap_err().code,
        ProjectStoreErrorCode::Corrupt
    );

    // 元路径守卫精准拦截 project.aicproj 与 .aicanvas/，但不误伤 *.aicanvas 归档文件
    assert!(is_project_meta_path(Path::new("/work/proj/project.aicproj")));
    assert!(is_project_meta_path(Path::new("/work/proj/.aicanvas")));
    assert!(is_project_meta_path(Path::new("/work/proj/.aicanvas/project.db")));
    assert!(!is_project_meta_path(Path::new("/work/exports/movie.aicanvas")));
    assert!(!is_project_meta_path(Path::new("/work/proj/images/shot01.png")));
}

#[test]
fn registry_atomic_persistence_and_reload() {
    let temp = TempDir::new("registry");
    let reg_dir = temp.path().join("project-registry");
    let pid_managed = new_prefixed_uuid("p2").unwrap();
    let pid_external = new_prefixed_uuid("p2").unwrap();

    let mut reg = RegistryFile::default();
    reg.projects.insert(
        pid_managed.clone(),
        RegistryEntry {
            project_id: pid_managed.clone(),
            root_path: temp.path().join("managed").to_string_lossy().into_owned(),
            origin: ProjectOrigin::Managed,
            storage_format: ProjectStorageFormat::FolderV1,
            name: "托管项目".into(),
            kind: "standalone".into(),
            updated_at: 100,
            last_opened_at: 100,
        },
    );
    reg.projects.insert(
        pid_external.clone(),
        RegistryEntry {
            project_id: pid_external.clone(),
            root_path: temp.path().join("external").to_string_lossy().into_owned(),
            origin: ProjectOrigin::External,
            storage_format: ProjectStorageFormat::FolderV1,
            name: "任意盘原位项目".into(),
            kind: "series".into(),
            updated_at: 200,
            last_opened_at: 250,
        },
    );

    write_registry_at(&reg_dir, &reg).unwrap();
    let reloaded = read_registry_at(&reg_dir).unwrap();
    assert_eq!(reloaded.schema_version, 1);
    assert_eq!(reloaded.projects.len(), 2);
    assert_eq!(reloaded.projects[&pid_managed].origin, ProjectOrigin::Managed);
    assert_eq!(reloaded.projects[&pid_external].origin, ProjectOrigin::External);
    assert!(!reg_dir.join("projects.json.tmp").exists());
}

#[test]
fn six_hundred_node_canvas_incremental_patch_order_and_cas() {
    let temp = TempDir::new("canvas-600");
    let project_dir = temp.path().join("BigCanvas");
    let (pid, cid_opt, _) = create_sample_folder_project(&project_dir, "600节点压测", "standalone");
    let cid = cid_opt.unwrap();

    let (mut conn, policy) = open_connection(&project_dir, false).unwrap();

    // 批量写入 600 节点 + 200 连线 + 20 分组
    let mut node_order = Vec::with_capacity(600);
    let mut upserted_nodes = Vec::with_capacity(600);
    for i in 0..600 {
        let id = format!("node-{i:03}");
        node_order.push(id.clone());
        upserted_nodes.push(KeyedJsonRow {
            id: id.clone(),
            payload_json: format!(
                r#"{{"id":"{id}","type":"image","position":{{"x":{},"y":{}}},"data":{{"label":"Shot {i}"}}}}"#,
                i * 10,
                i * 5
            ),
        });
    }
    let mut edge_order = Vec::with_capacity(200);
    let mut upserted_edges = Vec::with_capacity(200);
    for i in 0..200 {
        let id = format!("edge-{i:03}");
        edge_order.push(id.clone());
        upserted_edges.push(KeyedJsonRow {
            id: id.clone(),
            payload_json: format!(r#"{{"id":"{id}","source":"node-{i:03}","target":"node-{:03}"}}"#, i + 1),
        });
    }
    let mut group_order = Vec::with_capacity(20);
    let mut upserted_groups = Vec::with_capacity(20);
    for i in 0..20 {
        let id = format!("group-{i:02}");
        group_order.push(id.clone());
        upserted_groups.push(KeyedJsonRow {
            id: id.clone(),
            payload_json: format!(r#"{{"id":"{id}","title":"Group {i}"}}"#),
        });
    }

    let receipt1 = commit_batch(
        &mut conn,
        &pid,
        ProjectCommitBatch {
            expected_change_revision: Some(0),
            expected_project_epoch: Some(1),
            expected_canvas: Some(ExpectedCanvasCondition {
                canvas_id: cid.clone(),
                expected_epoch: 1,
                expected_revision: 0,
            }),
            bump_change_revision: true,
            update_manifest: None,
            operations: vec![ProjectWriteOp::PatchCanvasGraph {
                canvas_id: cid.clone(),
                next_epoch: None,
                next_revision: 1,
                node_order_json: Some(serde_json::to_string(&node_order).unwrap()),
                edge_order_json: Some(serde_json::to_string(&edge_order).unwrap()),
                group_order_json: Some(serde_json::to_string(&group_order).unwrap()),
                upserted_nodes,
                deleted_node_ids: vec![],
                upserted_edges,
                deleted_edge_ids: vec![],
                upserted_groups,
                deleted_group_ids: vec![],
                replace_all: true,
            }],
        },
    )
    .expect("commit 600 nodes");
    assert_eq!(receipt1.change_revision, 1);
    assert_eq!(receipt1.canvas_revision, Some(1));

    // 增量更新 1 个节点并删除 1 个节点（不重写其他 598 个节点）
    let mut updated_order = node_order.clone();
    updated_order.pop(); // 删除 node-599
    let receipt2 = commit_batch(
        &mut conn,
        &pid,
        ProjectCommitBatch {
            expected_change_revision: Some(1),
            expected_project_epoch: Some(1),
            expected_canvas: Some(ExpectedCanvasCondition {
                canvas_id: cid.clone(),
                expected_epoch: 1,
                expected_revision: 1,
            }),
            bump_change_revision: true,
            update_manifest: None,
            operations: vec![ProjectWriteOp::PatchCanvasGraph {
                canvas_id: cid.clone(),
                next_epoch: None,
                next_revision: 2,
                node_order_json: Some(serde_json::to_string(&updated_order).unwrap()),
                edge_order_json: None,
                group_order_json: None,
                upserted_nodes: vec![KeyedJsonRow {
                    id: "node-005".into(),
                    payload_json: r#"{"id":"node-005","type":"image","position":{"x":999,"y":888},"data":{"label":"Updated 5"}}"#.into(),
                }],
                deleted_node_ids: vec!["node-599".into()],
                upserted_edges: vec![],
                deleted_edge_ids: vec![],
                upserted_groups: vec![],
                deleted_group_ids: vec![],
                replace_all: false,
            }],
        },
    )
    .expect("incremental patch");
    assert_eq!(receipt2.change_revision, 2);
    assert_eq!(receipt2.canvas_revision, Some(2));

    // 读取整图并核验顺序、内容与数量
    let raw = execute_read_query(&conn, &ProjectReadQuery::CanvasFull { canvas_id: cid.clone() }).unwrap();
    let parsed: serde_json::Value = serde_json::from_slice(&raw).unwrap();
    let nodes = parsed["nodes"].as_array().unwrap();
    assert_eq!(nodes.len(), 599);
    assert_eq!(nodes[0]["id"], "node-000");
    assert_eq!(nodes[5]["id"], "node-005");
    assert_eq!(nodes[5]["position"]["x"], 999);
    assert_eq!(nodes[598]["id"], "node-598");
    assert_eq!(parsed["edges"].as_array().unwrap().len(), 200);
    assert_eq!(parsed["groups"].as_array().unwrap().len(), 20);

    // 过期版本号 CAS 必须拒绝，不覆盖数据
    let stale_err = commit_batch(
        &mut conn,
        &pid,
        ProjectCommitBatch {
            expected_change_revision: Some(2),
            expected_project_epoch: Some(1),
            expected_canvas: Some(ExpectedCanvasCondition {
                canvas_id: cid.clone(),
                expected_epoch: 1,
                expected_revision: 1, // 过期
            }),
            bump_change_revision: true,
            update_manifest: None,
            operations: vec![],
        },
    )
    .unwrap_err();
    assert_eq!(stale_err.code, ProjectStoreErrorCode::VersionConflict);

    checkpoint_and_switch_delete(&conn, policy);
}

#[test]
fn single_active_session_lock_graceful_close_and_folder_rename() {
    let temp = TempDir::new("session-close");
    let project_dir = temp.path().join("RenameableProject");
    let (pid, cid_opt, _) = create_sample_folder_project(&project_dir, "可改名项目", "standalone");
    let cid = cid_opt.unwrap();

    let sessions = ProjectSessionManager::default();
    let opened = sessions
        .open_project(&pid, project_dir.clone())
        .expect("open active session");
    assert_eq!(opened.project_id, pid);

    // 活动期间第二个实例获取独占锁必须返回 BusyLocked
    let busy_err = acquire_project_lock(&project_dir).unwrap_err();
    assert_eq!(busy_err.code, ProjectStoreErrorCode::BusyLocked);

    // 执行一次写提交并同步 manifest
    let (receipt, updated_manifest) = sessions
        .commit(
            &pid,
            ProjectCommitBatch {
                expected_change_revision: Some(0),
                expected_project_epoch: Some(1),
                expected_canvas: Some(ExpectedCanvasCondition {
                    canvas_id: cid.clone(),
                    expected_epoch: 1,
                    expected_revision: 0,
                }),
                bump_change_revision: true,
                update_manifest: Some(ManifestSyncHint {
                    name: "改名后显示名".into(),
                    kind: "standalone".into(),
                    updated_at: now_millis(),
                }),
                operations: vec![ProjectWriteOp::PatchCanvasGraph {
                    canvas_id: cid,
                    next_epoch: None,
                    next_revision: 1,
                    node_order_json: Some(r#"["n1"]"#.into()),
                    edge_order_json: None,
                    group_order_json: None,
                    upserted_nodes: vec![KeyedJsonRow {
                        id: "n1".into(),
                        payload_json: r#"{"id":"n1","type":"text"}"#.into(),
                    }],
                    deleted_node_ids: vec![],
                    upserted_edges: vec![],
                    deleted_edge_ids: vec![],
                    upserted_groups: vec![],
                    deleted_group_ids: vec![],
                    replace_all: false,
                }],
            },
            false,
        )
        .expect("commit through active worker");
    assert_eq!(receipt.change_revision, 1);
    assert_eq!(
        updated_manifest.as_ref().map(|m| m.name.as_str()),
        Some("改名后显示名")
    );

    // 优雅关闭会话后应收敛 WAL（无 -wal/-shm）并释放目录句柄，允许直接重命名文件夹
    sessions.close_project(Some(&pid)).expect("close session");
    let meta_path = project_dir.join(META_DIR_NAME);
    assert!(!meta_path.join(format!("{DB_FILE_NAME}-wal")).exists());
    assert!(!meta_path.join(format!("{DB_FILE_NAME}-shm")).exists());

    let renamed_dir = temp.path().join("RenamedInExplorer");
    fs::rename(&project_dir, &renamed_dir).expect("folder rename after graceful close");
    assert!(renamed_dir.join("project.aicproj").is_file());
}

#[test]
fn rolling_backups_prune_to_three_and_corrupt_quarantine_restores() {
    let temp = TempDir::new("backup-recover");
    let project_dir = temp.path().join("BackupProject");
    let (pid, _, _) = create_sample_folder_project(&project_dir, "备份恢复测试", "standalone");

    let (mut conn, policy) = open_connection(&project_dir, false).unwrap();
    commit_batch(
        &mut conn,
        &pid,
        ProjectCommitBatch {
            expected_change_revision: Some(0),
            expected_project_epoch: None,
            expected_canvas: None,
            bump_change_revision: true,
            update_manifest: None,
            operations: vec![ProjectWriteOp::PutProjectKv {
                key: "sentinel".into(),
                category: "test".into(),
                payload_json: r#"{"ok":true}"#.into(),
            }],
        },
    )
    .unwrap();

    // 连续生成 4 份滚动备份，只保留最近 3 份
    for step in 1..=4u64 {
        create_rolling_backup(&conn, &project_dir, &pid, 1_700_000_000_000 + step * 1000).unwrap();
    }
    checkpoint_and_switch_delete(&conn, policy);
    drop(conn);

    let backups = list_backups(&project_dir).unwrap();
    assert_eq!(backups.len(), MAX_ROLLING_BACKUPS);
    assert!(backups[0].created_at > backups[1].created_at);

    // 模拟断电损坏主库
    let db_path = db_file_path(&project_dir);
    fs::write(&db_path, b"corrupted-not-a-valid-sqlite-header").unwrap();

    // 直接打开必须报 Corrupt 且附带可用备份时间戳
    let sessions = ProjectSessionManager::default();
    let err = sessions.open_project(&pid, project_dir.clone()).unwrap_err();
    assert_eq!(err.code, ProjectStoreErrorCode::Corrupt);
    assert!(err.backup_timestamp.is_some());

    // 从最近健康快照恢复，同时检查损坏原库已保全为 .corrupt-* 而非静默删除
    let restored = restore_from_backup(&project_dir, None, &pid, now_millis()).unwrap();
    assert_eq!(restored.file_name, backups[0].file_name);

    let has_quarantine = fs::read_dir(project_dir.join(META_DIR_NAME))
        .unwrap()
        .flatten()
        .any(|entry| {
            entry
                .file_name()
                .to_str()
                .is_some_and(|name| name.starts_with("project.db.corrupt-"))
        });
    assert!(has_quarantine, "损坏的旧主库必须原地保全");

    // 恢复后重新打开并核验原有数据完整保留
    sessions.open_project(&pid, project_dir.clone()).unwrap();
    let kv_bytes = sessions
        .read(
            &pid,
            ProjectReadQuery::ProjectKv {
                key: Some("sentinel".into()),
                category: None,
                prefix: None,
            },
        )
        .unwrap();
    let kv: serde_json::Value = serde_json::from_slice(&kv_bytes).unwrap();
    assert_eq!(kv[0]["payload"]["ok"], true);
    sessions.shutdown();
}

#[test]
fn rekey_cloned_project_rekeys_p2_e2_c2_and_preserves_r2_roots() {
    let temp = TempDir::new("rekey-clone");
    let project_dir = temp.path().join("ClonedSeries");
    let (old_pid, _, r2_root) = create_sample_folder_project(&project_dir, "克隆短剧", "series");
    let old_e1 = new_prefixed_uuid("e2").unwrap();
    let old_c1 = new_prefixed_uuid("c2").unwrap();

    let (mut conn, policy) = open_connection(&project_dir, false).unwrap();
    commit_batch(
        &mut conn,
        &old_pid,
        ProjectCommitBatch {
            expected_change_revision: Some(0),
            expected_project_epoch: None,
            expected_canvas: None,
            bump_change_revision: true,
            update_manifest: None,
            operations: vec![
                ProjectWriteOp::PutEpisode {
                    id: old_e1.clone(),
                    canvas_id: old_c1.clone(),
                    name: "第 1 集".into(),
                    order_rank: 1000,
                    display_no: Some(1),
                    created_at: 10,
                    updated_at: 10,
                    epoch: 0,
                    revision: 0,
                    settings_policy_json: r#"{"mode":"inherit"}"#.into(),
                    creation_profile_json: None,
                    team_profile_override_json: None,
                },
                ProjectWriteOp::PutCanvasMeta {
                    id: old_c1.clone(),
                    episode_id: Some(old_e1.clone()),
                    storage_root_ref: r2_root.clone(),
                    epoch: 0,
                    revision: 0,
                    revision_scope: "episode".into(),
                    node_order_json: Some(r#"["n1"]"#.into()),
                    edge_order_json: None,
                    group_order_json: None,
                },
                ProjectWriteOp::PatchCanvasGraph {
                    canvas_id: old_c1.clone(),
                    next_epoch: None,
                    next_revision: 1,
                    node_order_json: None,
                    edge_order_json: None,
                    group_order_json: None,
                    upserted_nodes: vec![KeyedJsonRow {
                        id: "n1".into(),
                        payload_json: r#"{"id":"n1","type":"text"}"#.into(),
                    }],
                    deleted_node_ids: vec![],
                    upserted_edges: vec![],
                    deleted_edge_ids: vec![],
                    upserted_groups: vec![],
                    deleted_group_ids: vec![],
                    replace_all: false,
                },
                ProjectWriteOp::PutChatConversation {
                    id: "conv-1".into(),
                    scope_id: old_pid.clone(),
                    updated_at: 20,
                    deleted_at: None,
                    pinned: false,
                    payload_json: format!(r#"{{"id":"conv-1","projectId":"{old_pid}","canvasId":"{old_c1}"}}"#),
                },
                ProjectWriteOp::PutProjectMemory {
                    id: "mem-1".into(),
                    updated_at: 20,
                    conversation_id: Some("conv-1".into()),
                    payload_json: format!(r#"{{"id":"mem-1","projectId":"{old_pid}","fact":"主角穿红衣"}}"#),
                },
                ProjectWriteOp::PutTransferJournal {
                    operation_id: "op-old".into(),
                    kind: "export".into(),
                    mode: None,
                    phase: Some("prepared".into()),
                    payload_json: r#"{"op":"old"}"#.into(),
                },
            ],
        },
    )
    .unwrap();

    let rekeyed = rekey_cloned_project(&mut conn, &old_pid, now_millis()).unwrap();
    assert_ne!(rekeyed.project_id, old_pid);
    assert!(rekeyed.project_id.starts_with("p2-"));

    // 外键完整性应为 0 冲突
    let fk_violations: i64 = conn
        .query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |r| r.get(0))
        .unwrap();
    assert_eq!(fk_violations, 0);

    let overview_bytes = execute_read_query(&conn, &ProjectReadQuery::ProjectOverview).unwrap();
    let overview: serde_json::Value = serde_json::from_slice(&overview_bytes).unwrap();
    assert_eq!(overview["project"]["id"], rekeyed.project_id);
    // 物理 roots/<r2-...> 子根 ID 必须保持不变
    assert_eq!(overview["project"]["storageRootRef"], r2_root);
    let new_e1 = overview["episodes"][0]["id"].as_str().unwrap().to_string();
    let new_c1 = overview["canvases"][0]["id"].as_str().unwrap().to_string();
    assert_ne!(new_e1, old_e1);
    assert_ne!(new_c1, old_c1);
    assert_eq!(overview["episodes"][0]["canvasId"], new_c1);
    assert_eq!(overview["canvases"][0]["storageRootRef"], r2_root);

    // 节点随新 canvasId 仍可完整读出
    let canvas_bytes = execute_read_query(&conn, &ProjectReadQuery::CanvasFull { canvas_id: new_c1.clone() }).unwrap();
    let canvas: serde_json::Value = serde_json::from_slice(&canvas_bytes).unwrap();
    assert_eq!(canvas["nodes"].as_array().unwrap().len(), 1);

    // 会话、记忆内嵌的旧 ID 已同步切换，且旧传输日志已清空
    let convs: serde_json::Value = serde_json::from_slice(
        &execute_read_query(
            &conn,
            &ProjectReadQuery::ChatConversations {
                scope_id: Some(rekeyed.project_id.clone()),
                include_deleted: false,
            },
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(convs.as_array().unwrap().len(), 1);
    assert_eq!(convs[0]["projectId"], rekeyed.project_id);
    assert_eq!(convs[0]["canvasId"], new_c1);

    let journals: serde_json::Value = serde_json::from_slice(
        &execute_read_query(
            &conn,
            &ProjectReadQuery::TransferJournalQuery {
                operation_id: None,
                kind: None,
                mode: None,
                phase: None,
            },
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(journals.as_array().unwrap().len(), 0);

    let meta = read_meta(&conn).unwrap();
    assert_eq!(meta.project_id, rekeyed.project_id);
    checkpoint_and_switch_delete(&conn, policy);
}

#[test]
fn project_chat_memories_assets_and_cover_cache_roundtrip() {
    let temp = TempDir::new("portable-data");
    let project_dir = temp.path().join("PortableProject");
    let cache_dir = temp.path().join("local-app-cache");
    fs::create_dir_all(&cache_dir).unwrap();
    let (pid, _, r2_root) = create_sample_folder_project(&project_dir, "随目录迁移测试", "standalone");

    let (mut conn, policy) = open_connection(&project_dir, false).unwrap();
    commit_batch(
        &mut conn,
        &pid,
        ProjectCommitBatch {
            expected_change_revision: Some(0),
            expected_project_epoch: None,
            expected_canvas: None,
            bump_change_revision: true,
            update_manifest: None,
            operations: vec![
                ProjectWriteOp::PutChatConversation {
                    id: "conv-a".into(),
                    scope_id: pid.clone(),
                    updated_at: 1000,
                    deleted_at: None,
                    pinned: true,
                    payload_json: r#"{"id":"conv-a","title":"分镜讨论"}"#.into(),
                },
                ProjectWriteOp::PutChatMessage {
                    id: "msg-1".into(),
                    conversation_id: "conv-a".into(),
                    sequence: 1,
                    request_id: Some("req-1".into()),
                    payload_json: r#"{"id":"msg-1","role":"user","text":"优化开场镜头"}"#.into(),
                },
                ProjectWriteOp::PutAgentTask {
                    id: "task-1".into(),
                    scope_id: pid.clone(),
                    conversation_id: "conv-a".into(),
                    status: "completed".into(),
                    updated_at: 1001,
                    payload_json: r#"{"id":"task-1","status":"completed"}"#.into(),
                },
                ProjectWriteOp::PutProjectMemory {
                    id: "mem-a".into(),
                    updated_at: 1002,
                    conversation_id: Some("conv-a".into()),
                    payload_json: r#"{"id":"mem-a","content":"保持青橙电影色调"}"#.into(),
                },
                ProjectWriteOp::PutProjectAsset {
                    asset_id: "asset-1".into(),
                    root_ref: r2_root.clone(),
                    relative_path: "media/shot01.png".into(),
                    fingerprint: Some("sha256-abc".into()),
                    meta_json: r#"{"width":1920,"height":1080}"#.into(),
                },
            ],
        },
    )
    .unwrap();

    // 绝对路径或穿越路径写入素材索引必须被拒绝
    let bad_asset = commit_batch(
        &mut conn,
        &pid,
        ProjectCommitBatch {
            expected_change_revision: None,
            expected_project_epoch: None,
            expected_canvas: None,
            bump_change_revision: false,
            update_manifest: None,
            operations: vec![ProjectWriteOp::PutProjectAsset {
                asset_id: "asset-bad".into(),
                root_ref: r2_root.clone(),
                relative_path: "../outside/secret.png".into(),
                fingerprint: None,
                meta_json: "{}".into(),
            }],
        },
    )
    .unwrap_err();
    assert_eq!(bad_asset.code, ProjectStoreErrorCode::InvalidInput);
    checkpoint_and_switch_delete(&conn, policy);
    drop(conn);

    // 只读连接可完整读出对话、消息、任务、项目记忆与相对路径素材索引
    let ro = open_readonly_connection(&project_dir).unwrap();
    let msgs: serde_json::Value = serde_json::from_slice(
        &execute_read_query(
            &ro,
            &ProjectReadQuery::ChatMessages {
                conversation_id: "conv-a".into(),
                after_sequence: None,
                limit: Some(50),
            },
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(msgs[0]["text"], "优化开场镜头");

    let assets: serde_json::Value = serde_json::from_slice(
        &execute_read_query(
            &ro,
            &ProjectReadQuery::ProjectAssets {
                root_ref: Some(r2_root),
                relative_path: None,
                fingerprint: None,
            },
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(assets[0]["relativePath"], "media/shot01.png");

    // 封面写入同步镜像到本机高速缓存，且在外部目录离线（project_root = None）时仍可直接命中缓存
    let webp_stub = b"RIFF\x18\x00\x00\x00WEBPVP8 \x0c\x00\x00\x00\x00\x00\x00\x00";
    write_cover_bytes(&project_dir, Some(&cache_dir), &pid, None, webp_stub).unwrap();
    let offline_cached = read_cover_bytes(None, Some(&cache_dir), &pid, None)
        .unwrap()
        .expect("cached cover should hit offline");
    assert_eq!(offline_cached.as_slice(), webp_stub);
}
