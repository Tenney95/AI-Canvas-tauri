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
fn project_location_rejects_a_missing_child_inside_the_installation_directory() {
    let temp = TempDir::new("project-location");
    let install = temp.path().join("app");
    let parent = install.join("data");
    fs::create_dir_all(&parent).unwrap();
    let target = parent.join("新项目-12345678");

    let error = super::registry::validate_project_location(&target, &[install], &[]).unwrap_err();
    assert_eq!(error.code, ProjectStoreErrorCode::PermissionDenied);
    assert!(!target.exists());
}

#[test]
fn project_location_allows_a_sibling_but_open_still_requires_a_real_directory() {
    let temp = TempDir::new("project-sibling");
    let install = temp.path().join("app");
    fs::create_dir(&install).unwrap();
    let target = temp.path().join("app-project-12345678");
    let forbidden = std::slice::from_ref(&install);

    super::registry::validate_project_location(&target, forbidden, &[]).unwrap();
    assert!(validate_project_directory_path(&target, forbidden, &[]).is_err());
    fs::create_dir(&target).unwrap();
    assert_eq!(
        validate_project_directory_path(&target, forbidden, &[]).unwrap(),
        target
    );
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
            materializing: false,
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
            materializing: false,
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
            require_no_pending_transfer: false,
            image_move_nonce: None,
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
            require_no_pending_transfer: false,
            image_move_nonce: None,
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
            require_no_pending_transfer: false,
            image_move_nonce: None,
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
fn relocation_failed_open_keeps_previous_session_writable() {
    let temp = TempDir::new("relocation-failed-open");
    let old = temp.path().join("原工程");
    let other = temp.path().join("wrong");
    let (pid, _, _) = create_sample_folder_project(&old, "原工程", "standalone");
    create_sample_folder_project(&other, "另一个项目", "standalone");
    let sessions = ProjectSessionManager::default();
    sessions.open_project(&pid, old.clone()).unwrap();
    assert!(sessions.open_project(&pid, other).is_err());
    assert_eq!(sessions.active_project_root(&pid).unwrap(), Some(old.clone()));
    assert_eq!(acquire_project_lock(&old).unwrap_err().code, ProjectStoreErrorCode::BusyLocked);
    sessions.commit(&pid, serde_json::from_str(r#"{"operations":[],"expectedChangeRevision":0}"#).unwrap(), false).unwrap();
    sessions.shutdown();
}

fn copy_relocation_target(old: &Path, target: &Path) {
    fs::create_dir_all(target.join(META_DIR_NAME)).unwrap();
    fs::copy(old.join("project.aicproj"), target.join("project.aicproj")).unwrap();
    fs::copy(old.join(META_DIR_NAME).join(DB_FILE_NAME), target.join(META_DIR_NAME).join(DB_FILE_NAME)).unwrap();
}

#[test]
fn relocation_checks_locks_real_writes_and_registry_failure_before_switch() {
    let temp = TempDir::new("relocation");
    let old = temp.path().join("原工程");
    let next = temp.path().join("目标 [a] 目录");
    let (pid, _, _) = create_sample_folder_project(&old, "原工程", "standalone");
    copy_relocation_target(&old, &next);
    let sessions = ProjectSessionManager::default();
    sessions.open_project(&pid, old.clone()).unwrap();
    let locked = acquire_project_lock(&next).unwrap();
    let result = sessions.relocate_project(&pid, &next, false, |_| Ok(()));
    assert_eq!(result.unwrap_err().code, ProjectStoreErrorCode::BusyLocked);
    drop(locked);
    fs::write(next.join("media"), b"occupied").unwrap();
    assert!(sessions.relocate_project(&pid, &next, false, |_| Ok(())).is_err());
    assert_eq!(fs::read(next.join("media")).unwrap(), b"occupied");
    fs::remove_file(next.join("media")).unwrap();
    fs::create_dir(next.join("media")).unwrap();

    let denied = sessions.relocate_project(&pid, &next, false, |_| {
        Err::<(), _>(super::error::ProjectStoreError::permission_denied("registry denied"))
    });
    assert_eq!(denied.unwrap_err().code, ProjectStoreErrorCode::PermissionDenied);
    assert_eq!(sessions.active_project_root(&pid).unwrap(), Some(old.clone()));
    assert!(acquire_project_lock(&old).is_err());
    drop(acquire_project_lock(&next).unwrap());
    sessions.relocate_project(&pid, &next, false, |_| Ok(())).unwrap();
    sessions.relocate_project(&pid, &next, false, |_| Ok(())).unwrap();
    assert_eq!(sessions.active_project_root(&pid).unwrap(), Some(next.clone()));
    drop(acquire_project_lock(&old).unwrap());
    let stale = sessions.open_registered_project(&pid, &old, || Ok(next.clone()));
    assert_eq!(stale.unwrap_err().code, ProjectStoreErrorCode::VersionConflict);
    assert!(sessions.reconnect_active(&pid, old.clone()).is_err());
    assert_eq!(sessions.active_project_root(&pid).unwrap(), Some(next.clone()));
    let nonce = super::error::random_hex_16().unwrap();
    let batch = serde_json::from_value(serde_json::json!({
        "expectedChangeRevision": 0, "bumpChangeRevision": true, "operations": [],
        "updateManifest":{"name":nonce,"kind":"standalone","updatedAt":now_millis()}
    })).unwrap();
    sessions.commit(&pid, batch, false).unwrap();
    sessions.shutdown();
    assert_eq!(read_manifest(&next).unwrap().unwrap().name, nonce);
    assert_eq!(read_manifest(&old).unwrap().unwrap().name, "原工程");
    let conn = open_readonly_connection(&next).unwrap();
    assert_eq!(read_meta(&conn).unwrap().change_revision, 1);
    let probes: i64 = conn.query_row("SELECT count(*) FROM meta WHERE key LIKE 'probe-%'", [], |r| r.get(0)).unwrap();
    assert_eq!(probes, 0);
    assert_eq!(fs::read_dir(next.join("media")).unwrap().count(), 0);
    println!("relocation saved nonce={} revision=1", read_manifest(&next).unwrap().unwrap().name);
}

#[test]
fn relocation_rejects_invalid_targets_and_keeps_unrelated_activity() {
    let temp = TempDir::new("relocation-other");
    let old = temp.path().join("active");
    let target = temp.path().join("inactive");
    let (pid, _, _) = create_sample_folder_project(&old, "当前项目", "standalone");
    let (other, _, _) = create_sample_folder_project(&target, "新项目", "standalone");
    let sessions = ProjectSessionManager::default();
    sessions.open_project(&pid, old.clone()).unwrap();
    assert!(sessions.relocate_project(&pid, &target, false, |_| Ok(())).is_err());
    sessions.relocate_project(&other, &target, false, |_| Ok(())).unwrap();
    assert_eq!(sessions.active_project_root(&pid).unwrap(), Some(old.clone()));
    let (conn, policy) = open_connection(&target, false).unwrap();
    conn.execute_batch("INSERT INTO exchange_records(record_key,kind,status,payload_json)
        VALUES ('task','native-media-task-v1','submitted','{}')").unwrap();
    checkpoint_and_switch_delete(&conn, policy);
    drop(conn);
    assert!(sessions.relocate_project(&other, &target, true, |_| Ok(())).is_err());
    fs::write(target.join(META_DIR_NAME).join(DB_FILE_NAME), b"bad db").unwrap();
    assert!(sessions.relocate_project(&other, &target, true, |_| Ok(())).is_err());
    assert_eq!(sessions.active_project_root(&pid).unwrap(), Some(old));
    sessions.shutdown();
}

#[test]
fn relocation_only_blocks_exports_belonging_to_the_current_project() {
    let temp = TempDir::new("relocation-export");
    let (pid, _, _) = create_sample_folder_project(temp.path(), "拷贝后的项目", "standalone");
    let (conn, policy) = open_connection(temp.path(), false).unwrap();
    let insert = |owner: &str| {
        conn.execute("INSERT INTO project_kv VALUES('native-export-v1:' || ?1 || ':op', 'native-export-pending', '{}')",
            [owner]).unwrap();
    };
    insert(&format!("{pid}-old"));
    super::relocation::check_idle(&conn, &pid).unwrap();
    insert(&pid);
    assert!(super::relocation::check_idle(&conn, &pid).is_err());
    checkpoint_and_switch_delete(&conn, policy);
}

#[test]
fn relocation_readonly_database_cannot_pass_write_probe() {
    let temp = TempDir::new("relocation-readonly");
    let (pid, _, _) = create_sample_folder_project(temp.path(), "只读库", "standalone");
    let mut conn = open_readonly_connection(temp.path()).unwrap();
    assert!(super::relocation::check_target(&mut conn, &pid, temp.path()).is_err());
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
                require_no_pending_transfer: false,
                image_move_nonce: None,
                bump_change_revision: true,
                update_manifest: Some(ManifestSyncHint {
                    finish_materialization: false,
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
fn unfinished_project_stays_private_across_manifest_updates_until_explicit_publication() {
    let root = TempDir::new("pending-publication");
    let (pid, _, _) = create_sample_folder_project(root.path(), "待发布", "standalone");
    let mut manifest = read_manifest(root.path()).unwrap().unwrap();
    manifest.materializing = true;
    write_manifest_atomic(root.path(), &manifest).unwrap();

    let sessions = ProjectSessionManager::default();
    let pending = sessions.open_project(&pid, root.path().to_owned()).unwrap();
    assert_eq!(pending.ensure_published().unwrap_err().code, ProjectStoreErrorCode::VersionConflict);
    assert!(list_backups(root.path()).unwrap().is_empty());
    assert_eq!(sessions.create_backup(&pid).unwrap_err().code, ProjectStoreErrorCode::VersionConflict);

    let progress = |revision: i64, complete: bool| -> ProjectCommitBatch {
        serde_json::from_value(serde_json::json!({
            "expectedChangeRevision": revision,
            "expectedProjectEpoch": 1,
            "bumpChangeRevision": true,
            "updateManifest": {
                "name": "升级中的项目", "kind": "standalone", "updatedAt": now_millis(),
                "finishMaterialization": complete
            },
            "operations": [{
                "op": "putProjectKv", "key": "folder-materialization-v1", "category": "migration",
                "payloadJson": serde_json::json!({ "projectId": pid, "source": 1, "complete": complete }).to_string()
            }]
        })).unwrap()
    };
    let (receipt, updated) = sessions.commit(&pid, progress(0, false), false).unwrap();
    assert!(updated.unwrap().materializing);
    sessions.close_project(Some(&pid)).unwrap();
    let reopened = sessions.open_project(&pid, root.path().to_owned()).unwrap();
    assert!(reopened.materializing);
    assert!(list_backups(root.path()).unwrap().is_empty());
    let stale = sessions.commit(&pid, progress(0, true), false).unwrap_err();
    assert_eq!(stale.code, ProjectStoreErrorCode::VersionConflict);
    assert!(read_manifest(root.path()).unwrap().unwrap().materializing);

    for invalid in [
        serde_json::json!({ "projectId": pid, "source": 1, "complete": false }),
        serde_json::json!({ "projectId": pid, "source": "", "complete": true }),
        serde_json::json!({ "projectId": pid, "source": 2, "complete": true }),
        serde_json::json!({ "projectId": new_prefixed_uuid("p2").unwrap(), "source": 1, "complete": true }),
    ] {
        let mut forged = progress(receipt.change_revision, true);
        let ProjectWriteOp::PutProjectKv { payload_json, .. } = &mut forged.operations[0] else {
            panic!("expected a migration record")
        };
        *payload_json = invalid.to_string();
        assert!(sessions.commit(&pid, forged, false).is_err());
        assert!(read_manifest(root.path()).unwrap().unwrap().materializing);
    }

    // 封面在会话建立之后写入。最终发布不能从工作线程的旧清单丢掉它。
    super::manifest::declare_primary_cover(root.path(), &pid).unwrap();
    let (done, published) = sessions.commit(&pid, progress(receipt.change_revision, true), false).unwrap();
    let published = published.unwrap();
    published.ensure_published().unwrap();
    assert_eq!(published.cover.as_deref(), Some(".aicanvas/cover.webp"));

    // 完成后若仅缓存登记失败，重试必须原样返回清单且不能二次提升数据库版本。
    let mut retry = progress(done.change_revision, true);
    retry.update_manifest.as_mut().unwrap().name = "不得覆盖已发布名称".into();
    let (same, cached) = sessions.commit(&pid, retry, false).unwrap();
    assert_eq!(same.change_revision, done.change_revision);
    assert_eq!(cached.as_ref(), Some(&published));
    assert_eq!(read_manifest(root.path()).unwrap(), Some(published));
    sessions.close_project(Some(&pid)).unwrap();
    let reopened = sessions.open_project(&pid, root.path().to_owned()).unwrap();
    reopened.ensure_published().unwrap();
    assert_eq!(list_backups(root.path()).unwrap().len(), 1);
    sessions.shutdown();
}

#[test]
fn initialization_rechecks_legacy_markers_and_orphaned_databases_under_lock() {
    use super::registry::{ensure_initializable_root, inspect_unmanifested_root};
    let root = TempDir::new("init-guard");
    let project_id = new_prefixed_uuid("p2").unwrap();
    let marker = root.path().join(crate::path_policy::NATIVE_PROJECT_BINDING_FILE);
    ensure_initializable_root(root.path(), None).unwrap();
    let _lock = acquire_project_lock(root.path()).unwrap();
    ensure_initializable_root(root.path(), None).unwrap();

    for invalid in [b"{".to_vec(), b"{}".to_vec(), vec![b' '; 4097]] {
        fs::write(&marker, invalid).unwrap();
        assert!(inspect_unmanifested_root(root.path()).is_err());
        assert!(ensure_initializable_root(root.path(), None).is_err());
    }
    fs::write(&marker, serde_json::json!({ "projectId": project_id }).to_string()).unwrap();
    assert_eq!(inspect_unmanifested_root(root.path()).unwrap().as_ref(), Some(&project_id));
    assert!(ensure_initializable_root(root.path(), None).is_err());
    ensure_initializable_root(root.path(), Some(&project_id)).unwrap();

    fs::write(db_file_path(root.path()), b"unpublished database").unwrap();
    assert!(ensure_initializable_root(root.path(), Some(&project_id)).is_err());
    assert_eq!(fs::read(db_file_path(root.path())).unwrap(), b"unpublished database");
    for name in [DB_FILE_NAME, "project.db-wal", "project.db-shm", "project.db-journal", "backups"] {
        let orphan = TempDir::new("orphan");
        let meta = orphan.path().join(META_DIR_NAME);
        fs::create_dir(&meta).unwrap();
        fs::write(meta.join(name), b"preserve").unwrap();
        assert!(ensure_initializable_root(orphan.path(), None).is_err());
    }
}

#[test]
fn recovery_refuses_a_different_registered_directory_and_never_rolls_back_a_healthy_db() {
    use super::registry::ensure_recovery_location;
    let temp = TempDir::new("restore-target");
    let original = temp.path().join("original");
    let copy = temp.path().join("copy");
    let (pid, _, _) = create_sample_folder_project(&original, "原项目", "standalone");
    let entry = RegistryEntry {
        project_id: pid.clone(),
        root_path: original.to_string_lossy().into_owned(),
        origin: ProjectOrigin::External,
        storage_format: ProjectStorageFormat::FolderV1,
        name: "原项目".to_owned(),
        kind: "standalone".to_owned(),
        updated_at: 0,
        last_opened_at: 0,
        materializing: false,
    };
    assert!(super::registry::ensure_clone_location(&original, Some(&entry)).is_err());
    assert!(super::registry::ensure_clone_location(&copy, None).is_err());
    super::registry::ensure_clone_location(&copy, Some(&entry)).unwrap();
    let (conn, policy) = open_connection(&original, false).unwrap();
    let snapshot = create_rolling_backup(&conn, &original, &pid, now_millis()).unwrap();
    checkpoint_and_switch_delete(&conn, policy);
    drop(conn);
    let healthy = fs::read(db_file_path(&original)).unwrap();
    let original_backup = original.join(META_DIR_NAME).join("backups").join(&snapshot.file_name);
    fs::create_dir_all(copy.join(META_DIR_NAME).join("backups")).unwrap();
    fs::copy(&original_backup, copy.join(META_DIR_NAME).join("backups").join(&snapshot.file_name)).unwrap();
    fs::copy(original.join("project.aicproj"), copy.join("project.aicproj")).unwrap();
    fs::write(db_file_path(&copy), b"broken copy").unwrap();

    let err = restore_from_backup(&copy, Some(&snapshot.file_name), &pid, now_millis(), || {
        ensure_recovery_location(&copy, Some(&entry))
    }).unwrap_err();
    assert_eq!(err.code, ProjectStoreErrorCode::CloneConflict);
    assert_eq!(fs::read(db_file_path(&copy)).unwrap(), b"broken copy");
    let err = restore_from_backup(&original, None, &pid, now_millis(), || {
        ensure_recovery_location(&original, Some(&entry))
    }).unwrap_err();
    assert_eq!(err.code, ProjectStoreErrorCode::VersionConflict);
    assert_eq!(fs::read(db_file_path(&original)).unwrap(), healthy);

    let lock = acquire_project_lock(&copy).unwrap();
    let err = restore_from_backup(&copy, None, &pid, now_millis(), || Ok(())).unwrap_err();
    assert_eq!(err.code, ProjectStoreErrorCode::BusyLocked);
    drop(lock);
    restore_from_backup(&copy, None, &pid, now_millis(), || ensure_recovery_location(&copy, None)).unwrap();
    assert_eq!(read_meta(&open_readonly_connection(&copy).unwrap()).unwrap().project_id, pid);
    assert_eq!(fs::read(db_file_path(&original)).unwrap(), healthy);
}

#[test]
fn recovery_preserves_orphaned_sidecars_when_the_main_database_is_missing() {
    let root = TempDir::new("restore-sidecars");
    let (pid, _, _) = create_sample_folder_project(root.path(), "日志保全", "standalone");
    let (conn, policy) = open_connection(root.path(), false).unwrap();
    create_rolling_backup(&conn, root.path(), &pid, now_millis()).unwrap();
    checkpoint_and_switch_delete(&conn, policy);
    drop(conn);
    let meta = root.path().join(META_DIR_NAME);
    fs::rename(db_file_path(root.path()), meta.join("saved.db")).unwrap();
    for suffix in ["-wal", "-shm", "-journal"] {
        fs::write(meta.join(format!("{DB_FILE_NAME}{suffix}")), suffix).unwrap();
    }
    restore_from_backup(root.path(), None, &pid, 123, || Ok(())).unwrap();
    for suffix in ["-wal", "-shm", "-journal"] {
        let name = format!("{DB_FILE_NAME}{suffix}");
        assert!(!meta.join(&name).exists());
        let saved = fs::read_dir(&meta).unwrap().flatten()
            .find(|e| e.file_name().to_string_lossy().starts_with(&format!("{name}.corrupt-123-")))
            .unwrap();
        assert_eq!(fs::read_to_string(saved.path()).unwrap(), suffix);
    }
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
            require_no_pending_transfer: false,
            image_move_nonce: None,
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
    let restored = restore_from_backup(&project_dir, None, &pid, now_millis(), || Ok(())).unwrap();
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
    let child_root = new_prefixed_uuid("r2").unwrap();

    let (mut conn, policy) = open_connection(&project_dir, false).unwrap();
    let folder = format!("project-{old_pid}");
    let bindings = serde_json::json!([
        { "rootRef": r2_root, "folderName": folder, "sourceRecordIds": [], "source": "project-managed" },
        { "rootRef": child_root, "folderName": format!("{folder}/roots/{child_root}"), "sourceRecordIds": [], "source": "project-managed" }
    ]);
    conn.execute("UPDATE project_root SET data_folder=?1, storage_bindings_json=?2",
        rusqlite::params![folder, bindings.to_string()]).unwrap();
    commit_batch(
        &mut conn,
        &old_pid,
        ProjectCommitBatch {
            expected_change_revision: Some(0),
            expected_project_epoch: None,
            expected_canvas: None,
            require_no_pending_transfer: false,
            image_move_nonce: None,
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
                ProjectWriteOp::PutChatMessage {
                    id: "message-1".into(),
                    conversation_id: "conv-1".into(),
                    sequence: 1,
                    request_id: None,
                    payload_json: serde_json::json!({ "projectId": old_pid, "content": old_pid }).to_string(),
                },
                ProjectWriteOp::PutVideoEditorProject {
                    id: format!("{old_c1}::clip"),
                    canvas_id: old_c1.clone(),
                    node_id: Some("clip".into()),
                    updated_at: 30,
                    payload_json: serde_json::json!({
                        "id": format!("{old_c1}::clip"), "projectId": old_c1, "nodeId": "clip"
                    }).to_string(),
                },
                ProjectWriteOp::PutExchangeRecord {
                    record_key: old_pid.clone(),
                    kind: "native-project-exchange".into(),
                    canvas_id: None,
                    node_id: None,
                    status: None,
                    conversation_id: None,
                    message_id: None,
                    payload_json: serde_json::json!({
                        "projectId": old_pid,
                        "exchange": {
                            "identities": [{ "kind": "canvas", "sourceId": old_c1, "localId": old_c1 }],
                            "bundle": { "projectId": old_pid }
                        }
                    }).to_string(),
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
    let new_folder = format!("project-{}", rekeyed.project_id);
    assert_eq!(overview["project"]["dataFolder"], new_folder);
    assert_eq!(overview["project"]["storageBindings"][0]["folderName"], new_folder);
    assert_eq!(overview["project"]["storageBindings"][1]["folderName"], format!("{new_folder}/roots/{child_root}"));
    assert_eq!(overview["project"]["storageBindings"][1]["rootRef"], child_root);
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

    let message: String = conn.query_row("SELECT payload_json FROM chat_messages", [], |r| r.get(0)).unwrap();
    let message: serde_json::Value = serde_json::from_str(&message).unwrap();
    assert_eq!(message["projectId"], rekeyed.project_id);
    assert_eq!(message["content"], old_pid);
    let exchange: String = conn.query_row(
        "SELECT payload_json FROM exchange_records WHERE record_key = ?1",
        [&rekeyed.project_id], |r| r.get(0),
    ).unwrap();
    let exchange: serde_json::Value = serde_json::from_str(&exchange).unwrap();
    assert_eq!(exchange["projectId"], rekeyed.project_id);
    assert_eq!(exchange["exchange"]["identities"][0]["localId"], new_c1);
    assert_eq!(exchange["exchange"]["identities"][0]["sourceId"], old_c1);
    assert_eq!(exchange["exchange"]["bundle"]["projectId"], old_pid);
    let editor_key = format!("{new_c1}::clip");
    let editor: String = conn.query_row(
        "SELECT payload_json FROM video_editor_projects WHERE id = ?1 AND canvas_id = ?2",
        [&editor_key, &new_c1], |r| r.get(0),
    ).unwrap();
    let editor: serde_json::Value = serde_json::from_str(&editor).unwrap();
    assert_eq!(editor["id"], editor_key);
    assert_eq!(editor["projectId"], new_c1);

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
fn project_output_history_page_counts_without_loading_all_payloads_and_keeps_ties() {
    let temp = TempDir::new("history-page");
    let dir = temp.path().join("project");
    create_sample_folder_project(&dir, "输出历史分页", "standalone");
    let (conn, _) = open_connection(&dir, false).unwrap();
    conn.execute_batch(
        "WITH RECURSIVE numbers(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM numbers WHERE i<5001)
         INSERT INTO output_history(id, canvas_id, node_id, timestamp, payload_json)
         SELECT printf('h%04d', i), 'a', CASE WHEN i=1 THEN 'target' ELSE 'n' END, 42,
             json_object('id', printf('h%04d', i), 'timestamp', 42) FROM numbers;
         INSERT INTO output_history VALUES ('foreign','b','target',43,'{}'),
             ('older','a','n',41,'{\"id\":\"older\",\"timestamp\":41}');",
    )
    .unwrap();
    let read = |query: serde_json::Value| -> serde_json::Value {
        let query = serde_json::from_value(query).unwrap();
        serde_json::from_slice(&execute_read_query(&conn, &query).unwrap()).unwrap()
    };
    let count = |id: &str| read(serde_json::json!({"op":"outputHistoryCount", "canvasId":id}));
    assert_eq!(count("a"), 5003);
    assert_eq!(count("b"), 1);
    assert_eq!(count("empty"), 0);
    let page = |node: Option<&str>, before: serde_json::Value| {
        read(serde_json::json!({
            "op":"outputHistoryPage", "canvasId":"a", "nodeId":node, "before":before, "limit":17
        }))
    };
    let first = page(None, serde_json::Value::Null);
    assert_eq!(first.as_array().unwrap().len(), 17);
    assert_eq!(first[0]["id"], "h5001");
    assert_eq!(page(None, first[15].clone())[0], first[16]);
    let tail = page(None, serde_json::json!({"timestamp":42, "id":"h0001"}));
    assert_eq!(tail.as_array().unwrap().len(), 2);
    assert_eq!(tail[0]["id"], "h0000");
    assert_eq!(tail[1]["id"], "older");
    let target = page(Some("target"), serde_json::Value::Null);
    assert_eq!(target.as_array().unwrap().len(), 1);
    assert_eq!(target[0]["id"], "h0001");
}

#[test]
fn project_chat_page_starts_at_latest_and_keeps_legacy_sequence_ties() {
    let temp = TempDir::new("message-page");
    let dir = temp.path().join("project");
    create_sample_folder_project(&dir, "长会话分页", "standalone");
    let (conn, _) = open_connection(&dir, false).unwrap();
    conn.execute_batch(
        "WITH RECURSIVE numbers(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM numbers WHERE i<5001)
         INSERT INTO chat_messages(id, conversation_id, sequence, payload_json)
         SELECT 'm'||i, 'c', i, json_object('id', 'm'||i, 'sequence', i) FROM numbers;
         INSERT INTO chat_messages(id, conversation_id, sequence, payload_json) VALUES
            ('y','c',5001,'{\"id\":\"y\"}'), ('z','c',5001,'{\"id\":\"z\"}'),
            ('other','other',6000,'{\"id\":\"other\"}');",
    )
    .unwrap();
    let page = |before: serde_json::Value, offset: i64, limit: i64| -> serde_json::Value {
        let query = serde_json::from_value(serde_json::json!({
            "op": "chatMessagePage", "conversationId": "c", "before": before,
            "offset": offset, "limit": limit,
        }))
        .unwrap();
        serde_json::from_slice(&execute_read_query(&conn, &query).unwrap()).unwrap()
    };
    let first = page(serde_json::Value::Null, 0, 2);
    assert_eq!(first["total"], 5004);
    assert_eq!(
        first["messages"],
        serde_json::json!([{"id":"z"},{"id":"y"}])
    );
    let cursor = serde_json::json!({"sequence": 5001, "id": "y"});
    // 非活动项目已有只读事务，翻页前新消息到达也不能重复上一页。
    conn.execute(
        "INSERT INTO chat_messages(id, conversation_id, sequence, payload_json)
         VALUES ('new','c',5002,'{\"id\":\"new\"}')",
        [],
    )
    .unwrap();
    let _read = conn.unchecked_transaction().unwrap();
    let older = page(cursor.clone(), 0, 2);
    assert_eq!(older["total"], 5002);
    assert_eq!(older["messages"][0]["id"], "m5001");
    assert_eq!(older["messages"][1]["id"], "m5000");
    assert_eq!(page(cursor.clone(), 5001, 2)["messages"][0]["id"], "m0");
    assert_eq!(
        page(cursor, 0, 0),
        serde_json::json!({"total":5002, "messages":[]})
    );
    assert_eq!(
        page(serde_json::Value::Null, 5005, 1)["messages"],
        serde_json::json!([])
    );
    assert_eq!(
        page(serde_json::Value::Null, 0, 9000)["messages"]
            .as_array()
            .unwrap()
            .len(),
        5000
    );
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
            require_no_pending_transfer: false,
            image_move_nonce: None,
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
            require_no_pending_transfer: false,
            image_move_nonce: None,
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

#[test]
fn media_receipt_ipc_accepts_opt_in_without_relaxing_other_fields() {
    let mut envelope = serde_json::json!({
        "projectId": new_prefixed_uuid("p2").unwrap(),
        "batch": { "operations": [] },
        "mediaReceipt": true,
    });
    let parsed = serde_json::from_value::<super::CommitRequestEnvelope>(envelope.clone());
    assert!(
        parsed.is_ok(),
        "mediaReceipt 选项未获识别: {:?}",
        parsed.err()
    );
    envelope["rootPath"] = "untrusted".into();
    assert!(serde_json::from_value::<super::CommitRequestEnvelope>(envelope).is_err());
}

fn receipt_op(row: &serde_json::Value) -> ProjectWriteOp {
    let scope = row.get("binding").unwrap_or(row);
    serde_json::from_value(serde_json::json!({
        "op": "putExchangeRecord",
        "recordKey": row["projectId"],
        "kind": row["kind"],
        "canvasId": scope["canvasId"],
        "nodeId": scope.get("nodeId").or_else(|| scope.get("anchorNodeId")),
        "status": row["status"],
        "payloadJson": row.to_string(),
    }))
    .unwrap()
}

fn receipt_batch(expected: i64, operations: Vec<ProjectWriteOp>) -> ProjectCommitBatch {
    ProjectCommitBatch {
        expected_change_revision: Some(expected),
        expected_project_epoch: Some(1),
        expected_canvas: None,
        require_no_pending_transfer: false,
        image_move_nonce: None,
        bump_change_revision: true,
        update_manifest: None,
        operations,
    }
}

#[test]
fn media_receipt_preserves_active_project_and_rejects_stale_or_unrelated_writes() {
    let temp = TempDir::new("late-media");
    let original = temp.path().join("Original");
    let (pid, cid, _) = create_sample_folder_project(&original, "原画布", "standalone");
    let current = temp.path().join("Current");
    let (other, _, _) = create_sample_folder_project(&current, "当前画布", "standalone");
    let manager = ProjectSessionManager::default();
    let operation = "352df443-d694-43cc-a206-58b887447d1a";
    let key = format!("media-task:{operation}");
    let marker =
        std::env::var("MEDIA_TEST_MARKER").unwrap_or_else(|_| new_prefixed_uuid("ack").unwrap());
    let mut row = serde_json::json!({
        "kind": "native-media-task-v1", "projectId": key, "ownerProjectId": pid, "projectEpoch": 1,
        "operationId": operation, "canvasId": cid, "canvasEpoch": 1, "episodeId": null, "nodeId": "node",
        "lease": "8d596a91-8603-4b68-969c-234264985aa8", "status": "outcome-unknown", "revision": 0,
    });
    manager.open_project(&pid, original.clone()).unwrap();
    manager
        .commit(&pid, receipt_batch(0, vec![receipt_op(&row)]), false)
        .unwrap();
    let mut barrier = receipt_batch(1, vec![]);
    barrier.bump_change_revision = false;
    assert_eq!(
        manager
            .commit_media_receipt(&pid, barrier, || panic!(
                "active project should use its worker"
            ))
            .unwrap()
            .change_revision,
        1
    );
    manager.open_project(&other, current.clone()).unwrap();

    row["status"] = "submitted".into();
    row["remoteTaskId"] = marker.clone().into();
    row["revision"] = 1.into();
    let save = |batch| manager.commit_media_receipt(&pid, batch, || Ok(original.clone()));
    let update = || receipt_batch(1, vec![receipt_op(&row)]);
    assert_eq!(
        manager.commit(&pid, update(), false).unwrap_err().code,
        ProjectStoreErrorCode::NotFound
    );
    assert_eq!(
        manager
            .commit_media_receipt(&pid, update(), || Ok(current.clone()))
            .unwrap_err()
            .code,
        ProjectStoreErrorCode::VersionConflict
    );
    let lock = acquire_project_lock(&original).unwrap();
    assert_eq!(
        save(update()).unwrap_err().code,
        ProjectStoreErrorCode::BusyLocked
    );
    drop(lock);
    let mut wrong_epoch = update();
    wrong_epoch.expected_project_epoch = Some(2);
    assert_eq!(
        save(wrong_epoch).unwrap_err().code,
        ProjectStoreErrorCode::VersionConflict
    );
    let mut no_cas = update();
    no_cas.expected_change_revision = None;
    assert!(save(no_cas).is_err());
    let mut mixed = update();
    mixed.operations.push(ProjectWriteOp::DeleteExchangeRecord {
        record_key: key.clone(),
    });
    assert!(save(mixed).is_err());
    for (field, value) in [
        (
            "lease",
            serde_json::json!("bbdb46d5-4934-420d-b4e4-a800ae61a72a"),
        ),
        ("ownerProjectId", serde_json::json!(other)),
        ("nodeId", serde_json::json!("other")),
        ("revision", serde_json::json!(3)),
        ("projectId", serde_json::json!("media-task:missing")),
        ("kind", serde_json::json!("video-editor-v1")),
        ("status", serde_json::json!("delivered")),
    ] {
        let mut bad = row.clone();
        bad[field] = value;
        assert!(
            save(receipt_batch(1, vec![receipt_op(&bad)])).is_err(),
            "accepted changed {field}"
        );
    }
    assert_eq!(save(update()).unwrap().change_revision, 2);
    assert_eq!(
        save(update()).unwrap_err().code,
        ProjectStoreErrorCode::VersionConflict
    );
    assert_eq!(
        manager.active_project_root(&other).unwrap().as_ref(),
        Some(&current)
    );
    assert!(manager.active_project_root(&pid).unwrap().is_none());
    let _released = acquire_project_lock(&original).unwrap();
    let query =
        serde_json::from_value(serde_json::json!({"op":"exchangeQuery","recordKey":key})).unwrap();
    let conn = open_readonly_connection(&original).unwrap();
    let saved: serde_json::Value =
        serde_json::from_slice(&execute_read_query(&conn, &query).unwrap()).unwrap();
    assert_eq!(saved, serde_json::json!([row]));
    assert_eq!(saved[0]["remoteTaskId"], marker);
    println!("RECEIPT_SQLITE={}", saved[0]["remoteTaskId"]);
    assert_eq!(read_meta(&conn).unwrap().change_revision, 2);
    assert_eq!(manager.read(&other, query).unwrap(), b"[]");
}

#[test]
fn media_receipt_checks_parent_identity_and_keeps_child_updates_atomic() {
    let temp = TempDir::new("late-child");
    let root = temp.path().join("Music");
    let (pid, cid, _) = create_sample_folder_project(&root, "音乐", "standalone");
    let (mut conn, _) = open_connection(&root, false).unwrap();
    let op = "9267c22d-66d8-486b-bad1-e6f816b58e43";
    let lease = "e4bbed91-d0fc-40d6-8868-787a2c77e743";
    let mut parent = serde_json::json!({
        "kind": "native-media-task-v1", "projectId": format!("media-task:{op}"),
        "operationId": op, "ownerProjectId": pid, "projectEpoch": 1, "canvasId": cid, "canvasEpoch": 1,
        "nodeId": "audio", "episodeId": null, "lease": lease, "status": "outcome-unknown", "revision": 0,
        "providerConfigId": "apimart", "recovery": {"kind":"builtin-audio"}, "submissionKind": "async",
        "requestFingerprint":"fingerprint"
    });
    let mut child = serde_json::json!({
        "kind": "native-apimart-music-v1", "projectId": format!("apimart-music:{op}"),
        "operationId": op, "ownerProjectId": pid, "projectEpoch": 1, "canvasId": cid, "canvasEpoch": 1,
        "episodeId": null, "submissionLease": lease, "revision": 0, "inputFile": {"sha256":"fingerprint"},
        "music": {"submissionId": op, "state":"unknown"}, "lyrics":{"submissionId": lease, "state":"not-needed"}
    });
    commit_batch(&mut conn, &pid, receipt_batch(0, vec![receipt_op(&child)])).unwrap();
    child["revision"] = 1.into();
    child["music"]["taskId"] = "music-id".into();
    child["music"]["state"] = "submitted".into();
    let late = |conn: &mut rusqlite::Connection, n, ops| {
        super::database::commit_late_media_receipt(conn, &pid, receipt_batch(n, ops))
    };
    assert!(late(&mut conn, 1, vec![receipt_op(&child)]).is_err());
    commit_batch(&mut conn, &pid, receipt_batch(1, vec![receipt_op(&parent)])).unwrap();
    parent["remoteTaskId"] = "music-id".into();
    parent["status"] = "submitted".into();
    parent["revision"] = 1.into();
    let mut tampered = child.clone();
    tampered["music"]["submissionId"] = lease.into();
    assert!(late(
        &mut conn,
        2,
        vec![receipt_op(&parent), receipt_op(&tampered)]
    )
    .is_err());
    assert_eq!(read_meta(&conn).unwrap().change_revision, 2);
    late(&mut conn, 2, vec![receipt_op(&child)]).unwrap();
    late(&mut conn, 3, vec![receipt_op(&parent)]).unwrap();
    assert_eq!(read_meta(&conn).unwrap().change_revision, 4);
}

#[test]
fn media_receipt_read_refuses_a_replaced_manifest_or_database() {
    let temp = TempDir::new("late-read");
    let original = temp.path().join("Original");
    let (pid, _, _) = create_sample_folder_project(&original, "原始项目", "standalone");
    let replacement = temp.path().join("Replacement");
    let (other, _, _) = create_sample_folder_project(&replacement, "其他项目", "standalone");
    let read =
        |target: &str| super::read_registered_folder(&original, target, &ProjectReadQuery::Meta);
    assert!(read(&pid).is_ok());
    assert_eq!(
        read(&other).unwrap_err().code,
        ProjectStoreErrorCode::VersionConflict
    );
    write_manifest_atomic(&original, &read_manifest(&replacement).unwrap().unwrap()).unwrap();
    assert_eq!(
        read(&other).unwrap_err().code,
        ProjectStoreErrorCode::VersionConflict
    );
}

#[test]
fn media_receipt_handles_bound_workflow_image_editor_and_character_results() {
    let temp = TempDir::new("late-kinds");
    let root = temp.path().join("Project");
    let (pid, cid, _) = create_sample_folder_project(&root, "回执种类", "standalone");
    let (mut conn, _) = open_connection(&root, false).unwrap();
    let lease = "64a7764e-1762-438e-a99a-bddc3813c333";
    let scope = |op: &str| {
        serde_json::json!({
            "operationId": op, "ownerProjectId": pid, "projectEpoch": 1, "canvasId": cid,
            "canvasEpoch": 1, "episodeId": null, "nodeId": "node", "providerConfigId": "vendor",
            "providerBase": "https://example.test", "category": "image",
        })
    };
    let image_id = "103b2be0-9a50-4aa6-816e-afced26c2d10";
    let workflow_id = "0a38117f-bae7-4a96-827c-71426d8e626c";
    let mut image = scope(image_id);
    image["recovery"] = serde_json::json!({"kind":"builtin-image"});
    let mut child = serde_json::json!({
        "kind": "native-builtin-image-v1", "projectId": format!("builtin-image-task:{image_id}"),
        "binding": image, "mode":"standard", "revision":0, "state":"unknown", "tasks":[],
    });
    let mut workflow = scope(workflow_id);
    workflow["recovery"] = serde_json::json!({"kind":"workflow","digest":"digest"});
    let mut side = serde_json::json!({
        "kind": "native-workflow-v1", "projectId": format!("workflow-task:{workflow_id}"),
        "operationId": workflow_id, "ownerProjectId": pid, "projectEpoch": 1, "canvasId": cid,
        "canvasEpoch": 1, "episodeId": null, "nodeId": "node", "revision": 0, "tasks": [],
        "descriptor": {"digest":"digest", "connectionId":"vendor", "providerBase":"https://example.test", "category":"image"},
        "submissions":[{"id":lease,"state":"unknown","taskIds":[]},{"id":workflow_id,"state":"prepared","taskIds":[]}],
    });
    for (row, op) in [(&mut image, image_id), (&mut workflow, workflow_id)] {
        row["projectId"] = format!("media-task:{op}").into();
        row["kind"] = "native-media-task-v1".into();
        row["revision"] = 0.into();
        row["lease"] = lease.into();
        row["status"] = "outcome-unknown".into();
    }
    let editor_id = "3c47b774-e2cb-434e-b580-b021b1453615";
    let mut editor = serde_json::json!({
        "kind": "native-editor-media-v1", "projectId": format!("editor-task:{editor_id}"),
        "operationId": editor_id, "ownerProjectId": pid, "projectEpoch": 1, "canvasId": cid,
        "canvasEpoch": 1, "episodeId": null, "anchorNodeId": "anchor", "revision": 0,
        "status":"outcome-unknown", "lease":lease, "submissionLease":editor_id,
    });
    let actor_id = "0327dc45-d7b2-48b7-a21d-14d7dd45db09";
    let mut actor = serde_json::json!({
        "kind":"native-character-image-v1", "projectId":format!("character-image-task:{pid}:{actor_id}"),
        "operationId":actor_id, "ownerProjectId": pid, "projectEpoch":1, "characterId":"actor",
        "revision":0, "status":"outcome-unknown", "outputs":[],
    });
    let seed = [&image, &workflow, &child, &side, &editor, &actor].map(receipt_op);
    commit_batch(&mut conn, &pid, receipt_batch(0, seed.into())).unwrap();
    for row in [
        &mut image,
        &mut workflow,
        &mut child,
        &mut side,
        &mut editor,
        &mut actor,
    ] {
        row["revision"] = 1.into();
    }
    for row in [&mut image, &mut workflow, &mut editor] {
        row["status"] = "submitted".into();
        row["remoteTaskId"] = "remote".into();
    }
    actor["status"] = "completed".into();
    actor["outputs"] = serde_json::json!([{"index":0}]);
    side["submissions"][0]["state"] = "submitted".into();
    side["submissions"][0]["taskIds"] = serde_json::json!(["remote"]);
    workflow["status"] = "prepared".into();
    assert!(super::database::commit_late_media_receipt(
        &mut conn,
        &pid,
        receipt_batch(1, vec![receipt_op(&workflow)]),
    )
    .is_err());
    child["state"] = "submitted".into();
    for row in [&mut child, &mut side] {
        row["tasks"] = serde_json::json!([{"taskId":"remote","state":"submitted"}]);
    }
    let mut stale_binding = child.clone();
    stale_binding["binding"]["nodeId"] = "other".into();
    assert!(super::database::commit_late_media_receipt(
        &mut conn,
        &pid,
        receipt_batch(1, vec![receipt_op(&stale_binding)]),
    )
    .is_err());
    let updated = [&image, &workflow, &child, &side, &editor, &actor].map(receipt_op);
    super::database::commit_late_media_receipt(&mut conn, &pid, receipt_batch(1, updated.into()))
        .unwrap();
    assert_eq!(read_meta(&conn).unwrap().change_revision, 2);
}

#[test]
fn media_receipt_exchange_pages_are_bounded_and_keep_legacy_reads() {
    let temp = TempDir::new("media-pages");
    let root = temp.path().join("Page");
    create_sample_folder_project(&root, "多条回执", "standalone");
    let (conn, _) = open_connection(&root, false).unwrap();
    conn.execute_batch(
        r#"WITH RECURSIVE entries(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM entries WHERE i<1001)
           INSERT INTO exchange_records(record_key, kind, payload_json)
           SELECT printf('task-%04d',i), 'job', printf('{"projectId":"task-%04d"}',i) FROM entries;"#,
    )
    .unwrap();
    let read = |query| {
        let query = serde_json::from_value(query).unwrap();
        execute_read_query(&conn, &query).unwrap()
    };
    let page = |after: &str| {
        let query = serde_json::json!({"op":"exchangeQuery","pageAfter":after,"kind":"job","prefix":"task-"});
        serde_json::from_slice::<Vec<serde_json::Value>>(&read(query)).unwrap()
    };
    let legacy = read(serde_json::json!({"op":"exchangeQuery","kind":"job"}));
    assert_eq!(
        serde_json::from_slice::<Vec<serde_json::Value>>(&legacy)
            .unwrap()
            .len(),
        1001
    );
    let first = page("");
    assert_eq!(first.len(), 1000);
    assert_eq!(first[0]["projectId"], "task-0001");
    let last = page(first.last().unwrap()["projectId"].as_str().unwrap());
    assert_eq!(last, vec![serde_json::json!({"projectId":"task-1001"})]);
    assert!(page("task-1001").is_empty());
    conn.execute_batch(
        r#"UPDATE exchange_records SET payload_json = printf('{"projectId":"%s","payload":"%.*c"}',record_key,10485760,'x')
           WHERE record_key <= 'task-0004';"#,
    )
    .unwrap();
    let large = read(serde_json::json!({"op":"exchangeQuery","kind":"job","pageAfter":""}));
    assert!(large.len() > 30 * 1024 * 1024 && large.len() <= 40 * 1024 * 1024);
    assert_eq!(page("task-0003")[0]["projectId"], "task-0004");
}

#[test]
fn media_receipt_chat_snapshot_finds_foreign_ids_and_rejects_stale_overwrite() {
    let temp = TempDir::new("chat-media");
    let root = temp.path().join("Messages");
    let (pid, _, _) = create_sample_folder_project(&root, "聊天", "standalone");
    let (mut conn, _) = open_connection(&root, false).unwrap();
    let message = |id: &str, conversation: &str, sequence: i64| ProjectWriteOp::PutChatMessage {
        id: id.into(),
        conversation_id: conversation.into(),
        sequence,
        request_id: None,
        payload_json:
            serde_json::json!({"id":id, "conversationId":conversation, "sequence":sequence})
                .to_string(),
    };
    let mut initial = receipt_batch(
        0,
        vec![
            ProjectWriteOp::PutChatConversation {
                id: "here".into(),
                scope_id: pid.clone(),
                updated_at: 1,
                deleted_at: None,
                pinned: false,
                payload_json: serde_json::json!({"id":"here","projectId":pid}).to_string(),
            },
            message("local", "here", 5001),
            message("foreign", "there", 9999),
        ],
    );
    initial.bump_change_revision = false;
    let result = commit_batch(&mut conn, &pid, initial).unwrap();
    assert_eq!(
        result.change_revision, 1,
        "chat writes must advance the CAS version"
    );
    let query = serde_json::from_value(serde_json::json!({
        "op":"chatMediaSnapshot","conversationId":"here","messageIds":["foreign","missing","local"]
    }))
    .unwrap();
    let snapshot = |db: &rusqlite::Connection| -> serde_json::Value {
        serde_json::from_slice(&execute_read_query(db, &query).unwrap()).unwrap()
    };
    let before = snapshot(&conn);
    assert_eq!(before["conversation"]["projectId"], pid);
    assert_eq!(before["messages"][0]["conversationId"], "there");
    assert_eq!(before["messages"][1]["id"], "local");
    assert_eq!(before["messageCount"], 1);
    assert_eq!(before["maxSequence"], 5001);
    assert_eq!(before["changeRevision"], 1);
    let mut remove = receipt_batch(
        1,
        vec![
            ProjectWriteOp::DeleteChatMessagesByConversation {
                conversation_id: "here".into(),
            },
            ProjectWriteOp::DeleteChatConversation { id: "here".into() },
        ],
    );
    remove.bump_change_revision = false;
    assert_eq!(
        commit_batch(&mut conn, &pid, remove)
            .unwrap()
            .change_revision,
        2
    );
    let conflict = commit_batch(
        &mut conn,
        &pid,
        receipt_batch(1, vec![message("local", "here", 1)]),
    )
    .unwrap_err();
    assert_eq!(conflict.code, ProjectStoreErrorCode::VersionConflict);
    let after = snapshot(&conn);
    assert!(after["conversation"].is_null());
    assert_eq!(after["messageCount"], 0);
    assert_eq!(after["maxSequence"], -1);
}

#[test]
fn media_receipt_partial_submission_retains_first_id_without_rearming_slots() {
    let temp = TempDir::new("partial-batch");
    let root = temp.path().join("Images");
    let (pid, cid, _) = create_sample_folder_project(&root, "批次", "standalone");
    let (mut conn, _) = open_connection(&root, false).unwrap();
    let op = "4be61492-a770-4379-b303-23a119afe83e";
    let mut row = serde_json::json!({
        "kind":"native-media-task-v1","projectId":format!("media-task:{op}"),"operationId":op,
        "ownerProjectId":pid,"projectEpoch":1,"canvasId":cid,"canvasEpoch":1,"episodeId":null,
        "lease":"9a30136e-f1f9-4f18-b5ee-799ac34b81de","nodeId":"images","revision":0,
        "status":"outcome-unknown","apimartImageBatch":{"tasks":[],"submissions":[
            {"id":op,"state":"unknown","taskIds":[]},
            {"id":"33e9e56b-c964-4ab2-be92-c98c7176da13","state":"prepared","taskIds":[]}
        ]}
    });
    commit_batch(&mut conn, &pid, receipt_batch(0, vec![receipt_op(&row)])).unwrap();
    row["revision"] = 1.into();
    row["status"] = "prepared".into();
    row["apimartImageBatch"]["submissions"][0]["state"] = "prepared".into();
    let late = |db: &mut rusqlite::Connection, value: &serde_json::Value| {
        super::database::commit_late_media_receipt(
            db,
            &pid,
            receipt_batch(1, vec![receipt_op(value)]),
        )
    };
    assert!(late(&mut conn, &row).is_err());
    row["apimartImageBatch"]["submissions"][0]["state"] = "submitted".into();
    row["apimartImageBatch"]["submissions"][0]["taskIds"] = serde_json::json!(["first"]);
    row["apimartImageBatch"]["tasks"] = serde_json::json!([{"taskId":"first","state":"submitted"}]);
    row["remoteTaskId"] = "first".into();
    assert!(
        late(&mut conn, &row).is_ok(),
        "first paid id must survive switching projects"
    );
}

#[test]
fn media_preflight_reads_only_requested_nodes_and_ordered_incoming_edges() {
    let temp = TempDir::new("media-preflight");
    let root = temp.path().join("Preflight");
    let (_, canvas_id, _) = create_sample_folder_project(&root, "预检范围", "standalone");
    let id = canvas_id.unwrap();
    let (conn, _) = open_connection(&root, false).unwrap();
    let nonce = std::env::var("MEDIA_TEST_NONCE").unwrap_or_else(|_| "isolated".into());
    conn.execute(
        "WITH RECURSIVE items(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM items WHERE i<600)
         INSERT INTO canvas_nodes(canvas_id,node_id,payload_json,updated_at)
         SELECT ?1, 'n'||i, json_object('id','n'||i,'label',?2,'prompt',printf('%01024d',i)),1 FROM items",
        rusqlite::params![id, nonce],
    ).unwrap();
    for (edge, source, target) in [("z", "n2", "n1"), ("b", "n3", "n1"), ("c", "n1", "n4")] {
        let json = serde_json::json!({"id":edge,"source":source,"target":target});
        conn.execute(
            "INSERT INTO canvas_edges VALUES(?1, ?2, ?3)",
            rusqlite::params![id, edge, json.to_string()],
        )
        .unwrap();
    }
    conn.execute(
        r#"UPDATE canvases SET edge_order_json='["z","c","b"]' WHERE id=?1"#,
        [&id],
    )
    .unwrap();
    let read = |query| {
        let q: ProjectReadQuery =
            serde_json::from_value(query).expect("预检查询必须能通过现有读取命令");
        execute_read_query(&conn, &q).unwrap()
    };
    let full = read(serde_json::json!({"op":"canvasFull","canvasId":id}));
    let bytes = read(serde_json::json!({
        "op":"mediaCanvasInputs","canvasId":id,"nodeId":"n1",
        "nodeIds":["n6","n6","n1","missing"], "includeIncoming":true
    }));
    let view: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    let nodes = view["nodes"].as_array().unwrap();
    assert_eq!(nodes.len(), 4);
    for key in ["n1", "n2", "n3", "n6"] {
        assert!(nodes
            .iter()
            .any(|row| row["id"] == key && row["label"] == nonce));
    }
    assert_eq!(view["edges"][0]["id"], "z");
    assert_eq!(view["edges"][1]["id"], "b");
    assert_eq!(view["edges"].as_array().unwrap().len(), 2);
    assert!(view["revision"].is_number() && view["epoch"].is_number());
    let tiny = read(serde_json::json!({"op":"mediaCanvasInputs","canvasId":id,"nodeId":"n1"}));
    let target: serde_json::Value = serde_json::from_slice(&tiny).unwrap();
    assert_eq!(target["nodes"].as_array().unwrap().len(), 1);
    assert!(target["edges"].as_array().unwrap().is_empty());
    assert!(bytes.len() < full.len() / 100);
    println!(
        "MEDIA_SQLITE node={} full={} subset={} target={}",
        target["nodes"][0]["label"],
        full.len(),
        bytes.len(),
        tiny.len()
    );
}

#[test]
fn named_image_move_guards_graph_in_the_same_transaction() {
    let temp = TempDir::new("named-move");
    let (pid, cid, root) = create_sample_folder_project(temp.path(), "移动", "standalone");
    let cid = cid.unwrap();
    let (mut conn, _) = open_connection(temp.path(), false).unwrap();
    let nonce = super::error::random_hex_16().unwrap();
    let batch = |token: Option<&str>| serde_json::from_value(serde_json::json!({
        "imageMoveNonce":token, "expectedChangeRevision":0, "expectedProjectEpoch":1,
        "expectedCanvas":{"canvasId":cid,"expectedEpoch":1,"expectedRevision":0},
        "bumpChangeRevision":true,
        "operations":[{"op":"patchCanvasGraph","canvasId":cid,"nextRevision":1,"replaceAll":false}]
    })).unwrap();
    assert!(commit_batch(&mut conn, &pid, batch(Some(&nonce))).is_err());
    let guard = serde_json::json!({"version":1,"projectId":pid,"canvasId":cid,"storageRootRef":root,
        "nonce":nonce,"placement":"working"});
    conn.execute("INSERT INTO project_kv VALUES ('media-transfer-guard-v1:' || ?1, 'named-image-move', ?2)",
        [&pid, &guard.to_string()]).unwrap();
    for token in [None, Some("stale")] {
        assert!(commit_batch(&mut conn, &pid, batch(token)).is_err());
        assert_eq!(read_meta(&conn).unwrap().change_revision, 0);
    }
    commit_batch(&mut conn, &pid, batch(Some(&nonce))).unwrap();
    assert_eq!(read_meta(&conn).unwrap().change_revision, 1);
    println!("named image permit committed nonce={nonce}");
}

#[test]
fn media_preflight_rechecks_transfer_state_inside_the_sqlite_transaction() {
    let temp = TempDir::new("media-guard");
    let root = temp.path().join("Guard");
    let (pid, _, _) = create_sample_folder_project(&root, "预检排他", "standalone");
    let (mut conn, _) = open_connection(&root, false).unwrap();
    let expected = read_meta(&conn).unwrap().change_revision;
    let guarded = |write| {
        let ops = if write {
            serde_json::json!([{"op":"putProjectKv","key":"guard-test","category":"guard-test","payloadJson":"{}"}])
        } else {
            serde_json::json!([])
        };
        serde_json::from_value(serde_json::json!({
            "expectedChangeRevision":expected, "requireNoPendingTransfer":true,
            "operations":ops, "bumpChangeRevision":write
        }))
        .unwrap()
    };
    conn.execute_batch(
        r#"INSERT INTO transfer_journal VALUES('a','update',NULL,'working','{"phase":"finalized"}');"#,
    ).unwrap();
    for write in [false, true] {
        assert!(commit_batch(&mut conn, &pid, guarded(write)).is_err());
    }
    conn.execute_batch("UPDATE transfer_journal SET phase=NULL")
        .unwrap();
    assert!(commit_batch(&mut conn, &pid, guarded(true)).is_err());
    conn.execute_batch("UPDATE transfer_journal SET phase='aborted'")
        .unwrap();
    conn.execute(
        "INSERT INTO project_kv VALUES('media-transfer-guard-v1:' || ?1, 'legacy-transfer', '{}')",
        [&pid],
    )
    .unwrap();
    assert!(commit_batch(&mut conn, &pid, guarded(false)).is_err());
    assert!(commit_batch(&mut conn, &pid, guarded(true)).is_err());
    assert_eq!(read_meta(&conn).unwrap().change_revision, expected);
    let written: i64 = conn
        .query_row(
            "SELECT count(*) FROM project_kv WHERE key='guard-test'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(written, 0);
    conn.execute(
        "DELETE FROM project_kv WHERE key='media-transfer-guard-v1:' || ?1",
        [&pid],
    )
    .unwrap();
    // 独立副本保留的原项目标记不能冻结其他身份。
    conn.execute_batch(
        "INSERT INTO project_kv VALUES('media-transfer-guard-v1:other','legacy-transfer','{}')",
    )
    .unwrap();
    commit_batch(&mut conn, &pid, guarded(false)).unwrap();
    conn.execute_batch("UPDATE transfer_journal SET phase='finalized'")
        .unwrap();
    commit_batch(&mut conn, &pid, guarded(true)).unwrap();
    assert_eq!(read_meta(&conn).unwrap().change_revision, expected + 1);
}

fn export_batch(pid: &str, root: &str, id: &str, phase: &str, seq: i64) -> ProjectCommitBatch {
    use serde_json::json;
    let head = json!({"canonicalVersion": 2, "revisionId": "c".repeat(64)});
    let mut row = json!({
        "id": id, "operationId": id, "projectId": pid, "targetProjectId": pid,
        "kind": "project-model-export", "sessionId": "native-project", "schemaVersion": 1,
        "generation": 1, "phase": phase, "sequence": seq, "createdAt": 1, "updatedAt": seq + 1,
        "expectedChangeRevision": 0, "expectedToken": "a".repeat(64), "expectedExchange": null,
        "includesHistory": true, "head": head,
        "exchange": {"localHead": head, "bundle": {"head": head}, "stateVersion": 1, "lineageId": "local",
            "identities": [{"kind": "project", "localId": pid}, {"kind":"storage-root", "localId": root}],
            "published": []},
    });
    if matches!(phase, "published" | "registered") || (phase == "aborted" && seq == 3) {
        row["packageDigest"] = "b".repeat(64).into();
        row["outputRef"] = "opaque-report".into();
    }
    let mut batch = receipt_batch(0, vec![ProjectWriteOp::PutProjectKv {
        key: format!("native-export-v1:{pid}:{id}"),
        category: if matches!(phase, "registered" | "aborted") {
            "native-export-terminal".to_owned()
        } else {
            "native-export-pending".to_owned()
        },
        payload_json: row.to_string(),
    }]);
    batch.bump_change_revision = false;
    batch.require_no_pending_transfer = matches!(phase, "prepared" | "packing");
    if matches!(phase, "published" | "aborted") {
        batch.expected_change_revision = None;
    }
    batch
}

#[test]
fn export_journal_active_and_inactive_commit_only_the_original_publication() {
    let temp = TempDir::new("export-journal");
    let original = temp.path().join("Original");
    let (pid, _, root) = create_sample_folder_project(&original, "原作品", "standalone");
    let current = temp.path().join("Current");
    let (other, _, _) = create_sample_folder_project(&current, "当前作品", "series");
    let manager = ProjectSessionManager::default();
    let operation = new_prefixed_uuid("export").unwrap();
    let batch = |phase, seq| export_batch(&pid, &root, &operation, phase, seq);
    manager.open_project(&pid, original.clone()).unwrap();
    manager.commit_export_journal(&pid, batch("prepared", 0), || panic!("active")).unwrap();
    manager.open_project(&other, current.clone()).unwrap();
    let save = |batch| manager.commit_export_journal(&pid, batch, || Ok(original.clone()));
    assert!(save(export_batch(&pid, &root, "second", "prepared", 0)).is_err());
    assert!(save(export_batch(&other, &root, &operation, "packing", 1)).is_err());
    assert!(save(batch("published", 2)).is_err());
    let mut mixed = batch("packing", 1);
    mixed.operations.push(ProjectWriteOp::DeleteExchangeRecord { record_key: pid.clone() });
    assert!(save(mixed).is_err());
    assert_eq!(save(batch("packing", 1)).unwrap().change_revision, 0);
    assert!(save(batch("packing", 1)).is_err());
    save(batch("published", 2)).unwrap();
    let mut forged = batch("registered", 3);
    if let ProjectWriteOp::PutProjectKv { payload_json, .. } = &mut forged.operations[0] {
        *payload_json = payload_json.replace("opaque-report", "forged-report");
    }
    assert!(save(forged).is_err());
    let query = || serde_json::from_value(serde_json::json!({"op":"exchangeQuery","recordKey":pid})).unwrap();
    {
        let conn = open_readonly_connection(&original).unwrap();
        assert_eq!(execute_read_query(&conn, &query()).unwrap(), b"[]");
    }
    save(batch("registered", 3)).unwrap();
    assert!(save(batch("registered", 3)).is_err());
    assert_eq!(manager.active_project_root(&other).unwrap().as_ref(), Some(&current));
    assert_eq!(manager.read(&other, query()).unwrap(), b"[]");
    let conn = open_readonly_connection(&original).unwrap();
    let saved: serde_json::Value = serde_json::from_slice(&execute_read_query(&conn, &query()).unwrap()).unwrap();
    let published = &saved[0]["exchange"]["published"];
    assert_eq!(published.as_array().unwrap().len(), 1);
    assert_eq!(published[0]["operationId"], operation);
    assert_eq!(published[0]["outputRef"], "opaque-report");
    println!("EXPORT_SQLITE={}", published[0]["operationId"]);
}

#[test]
fn export_journal_checks_transfer_guards_and_retains_published_on_stale_source() {
    let temp = TempDir::new("export-guard");
    let original = temp.path().join("Original");
    let (pid, _, root) = create_sample_folder_project(&original, "守卫", "standalone");
    let (mut conn, _) = open_connection(&original, false).unwrap();
    let batch = |phase, seq| export_batch(&pid, &root, "my-export", phase, seq);
    conn.execute("INSERT INTO project_kv VALUES('media-transfer-guard-v1:' || ?1, 'legacy-transfer', '{}')", [&pid]).unwrap();
    assert!(commit_batch(&mut conn, &pid, batch("prepared", 0)).is_err());
    conn.execute("DELETE FROM project_kv WHERE key='media-transfer-guard-v1:' || ?1", [&pid]).unwrap();
    conn.execute_batch("INSERT INTO transfer_journal VALUES('a','update',NULL,'working','{}')").unwrap();
    assert!(commit_batch(&mut conn, &pid, batch("prepared", 0)).is_err());
    conn.execute_batch("UPDATE transfer_journal SET phase='finalized'").unwrap();
    commit_batch(&mut conn, &pid, batch("prepared", 0)).unwrap();
    commit_batch(&mut conn, &pid, batch("packing", 1)).unwrap();
    let mut edit = receipt_batch(0, vec![]);
    edit.require_no_pending_transfer = true;
    assert_eq!(commit_batch(&mut conn, &pid, edit).unwrap().change_revision, 1);
    commit_batch(&mut conn, &pid, batch("published", 2)).unwrap();
    assert_eq!(commit_batch(&mut conn, &pid, batch("registered", 3)).unwrap_err().code,
        ProjectStoreErrorCode::VersionConflict);
    let saved: String = conn.query_row("SELECT payload_json FROM project_kv WHERE category='native-export-pending'",
        [], |row| row.get(0)).unwrap();
    let row: serde_json::Value = serde_json::from_str(&saved).unwrap();
    assert_eq!(row["phase"], "published");
    assert_eq!(row["outputRef"], "opaque-report");
    commit_batch(&mut conn, &pid, batch("aborted", 3)).unwrap();
}

#[test]
fn legacy_media_migration_copies_ordinary_tree_skips_markers_and_detects_overlap() {
    use super::{copy_legacy_project_media_tree, paths_overlap_for_migration};

    let temp = TempDir::new("legacy-migrate");
    let src = temp.path().join("legacy-src");
    let dst = temp.path().join("safe-dst");
    fs::create_dir_all(src.join("images").join("nested")).unwrap();
    fs::create_dir_all(src.join(".aicanvas")).unwrap();
    fs::create_dir_all(&dst).unwrap();

    fs::write(src.join(".ai-canvas-native-project.json"), b"{\"version\":2}").unwrap();
    fs::write(src.join("project.aicproj"), b"old-manifest").unwrap();
    fs::write(src.join(".aicanvas").join("project.db"), b"old-db").unwrap();
    fs::write(src.join("images").join("frame.png"), b"png-bytes").unwrap();
    fs::write(src.join("images").join("nested").join("clip.mp4"), b"mp4-bytes").unwrap();

    copy_legacy_project_media_tree(&src, &dst).unwrap();

    assert_eq!(fs::read(dst.join("images").join("frame.png")).unwrap(), b"png-bytes");
    assert_eq!(fs::read(dst.join("images").join("nested").join("clip.mp4")).unwrap(), b"mp4-bytes");
    assert!(!dst.join(".ai-canvas-native-project.json").exists());
    assert!(!dst.join("project.aicproj").exists());
    assert!(!dst.join(".aicanvas").exists());
    // 原目录必须原样保留，绝不删除或改写
    assert!(src.join(".ai-canvas-native-project.json").exists());
    assert_eq!(fs::read(src.join("images").join("frame.png")).unwrap(), b"png-bytes");

    // 重叠路径检测不能误判兄弟前缀，但必须拦住父子/相同目录
    assert!(paths_overlap_for_migration(&src, &src));
    assert!(paths_overlap_for_migration(&src, &src.join("images")));
    assert!(paths_overlap_for_migration(&src, temp.path()));
    assert!(!paths_overlap_for_migration(&src, &dst));
    assert!(!paths_overlap_for_migration(
        &temp.path().join("data"),
        &temp.path().join("data2"),
    ));
}
