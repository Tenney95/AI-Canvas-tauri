//! 两个改址入口共用。校验期间不改用户登记，不替换活动会话。
use super::error::{now_millis, random_hex_16, ProjectStoreError, StoreResult};
use super::manifest::{ensure_plain_dir_chain, manifest_path, read_manifest, META_DIR_NAME};
use super::registry::{
    get_registered_entry, replace_registered_root, resolve_candidate_directory,
    validate_project_directory, ProjectStorageFormat,
};
use super::{OpenedProjectResult, ProjectSessionManager};
use rusqlite::Connection;
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::Path,
};
use tauri::{AppHandle, Runtime};

fn probe_directory(dir: &Path) -> StoreResult<()> {
    ensure_plain_dir_chain(dir)?;
    let path = dir.join(format!(".aic-write-{}.tmp", random_hex_16()?));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&path)
        .map_err(|e| ProjectStoreError::from_io(&e, "项目目录无法创建文件"))?;
    let write = file.write_all(b"probe").and_then(|_| file.sync_all());
    drop(file);
    fs::remove_file(&path)
        .map_err(|e| ProjectStoreError::from_io(&e, "项目目录无法清理写入探测文件"))?;
    write.map_err(|e| ProjectStoreError::from_io(&e, "项目目录写入失败"))
}

pub(super) fn check_idle(conn: &Connection, pid: &str) -> StoreResult<()> {
    let busy: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM transfer_journal WHERE phase IS NULL OR phase NOT IN ('finalized','aborted'))
             OR EXISTS(SELECT 1 FROM project_kv WHERE key='media-transfer-guard-v1:' || ?1)
             OR EXISTS(SELECT 1 FROM project_kv WHERE category='native-export-pending'
                    AND instr(key,'native-export-v1:' || ?1 || ':')=1)
             OR EXISTS(SELECT 1 FROM exchange_records WHERE
                (kind IN ('native-editor-media-v1','native-media-task-v1') AND status IN ('prepared','submitted','outcome-unknown'))
                OR (kind='native-character-image-v1' AND coalesce(status,json_extract(payload_json,'$.status'),'') NOT IN ('completed','failed','reviewed')))",
        [pid], |row| row.get(0),
    ).map_err(|e| ProjectStoreError::from_sqlite(&e, "核对项目迁移任务失败"))?;
    if busy {
        return Err(ProjectStoreError::busy_locked(
            "项目仍有未结任务，暂不能更换目录",
        ));
    }
    Ok(())
}

pub(super) fn check_target(conn: &mut Connection, pid: &str, root: &Path) -> StoreResult<()> {
    check_idle(conn, pid)?;
    // 目录可写不代表工程文件可写。只打开已有清单，不截断、不改内容。
    let manifest = manifest_path(root);
    super::manifest::ensure_plain_file(&manifest)?;
    OpenOptions::new()
        .write(true)
        .open(&manifest)
        .map_err(|e| ProjectStoreError::from_io(&e, "项目清单无法写入"))?;
    probe_directory(root)?;
    probe_directory(&root.join(META_DIR_NAME))?;
    let media = root.join("media");
    match fs::symlink_metadata(&media) {
        Ok(_) => probe_directory(&media)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(ProjectStoreError::from_io(&e, "检查项目素材目录失败")),
    }
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| ProjectStoreError::from_sqlite(&e, "项目工程库无法开启写事务"))?;
    tx.execute(
        "INSERT INTO meta(key,value) VALUES(?1, 'probe')",
        [format!("probe-{}", random_hex_16()?)],
    )
    .map_err(|e| ProjectStoreError::from_sqlite(&e, "项目工程库无法写入"))?;
    tx.rollback()
        .map_err(|e| ProjectStoreError::from_sqlite(&e, "工程库写入检查未能回滚"))
}

pub(super) fn relocate<R: Runtime>(
    app: &AppHandle<R>,
    sessions: &ProjectSessionManager,
    candidate: &Path,
    expected_id: Option<&str>,
    activate: bool,
    expected_root: Option<&str>,
) -> StoreResult<(OpenedProjectResult, super::RegistryEntry)> {
    let root = validate_project_directory(app, &resolve_candidate_directory(candidate)?)?;
    let manifest = read_manifest(&root)?
        .ok_or_else(|| ProjectStoreError::not_found("所选目录缺少 project.aicproj，无法重定位"))?;
    manifest.ensure_published()?;
    let pid = manifest.project_id.as_str();
    if expected_id.is_some_and(|expected| expected != pid) {
        return Err(ProjectStoreError::version_conflict(
            "所选目录属于另一个项目，无法重定位到当前卡片",
        ));
    }
    let previous = get_registered_entry(app, pid)?
        .filter(|entry| entry.storage_format == ProjectStorageFormat::FolderV1)
        .ok_or_else(|| ProjectStoreError::not_found("未找到原项目的目录登记"))?;
    if previous.materializing {
        return Err(ProjectStoreError::version_conflict("项目升级或导入未完成，无法重定位"));
    }
    if expected_root.is_some_and(|expected| expected != previous.root_path) {
        return Err(ProjectStoreError::version_conflict(
            "项目位置已再次变化，无法回退",
        ));
    }
    sessions.relocate_project(pid, &root, activate, |verified| {
        verified.ensure_published()?;
        if validate_project_directory(app, &root)? != root
            || read_manifest(&root)?.is_none_or(|m| m.project_id != pid)
        {
            return Err(ProjectStoreError::version_conflict(
                "项目目录在检查期间发生变化",
            ));
        }
        let mut next = previous.clone();
        next.root_path = root.to_string_lossy().into_owned();
        next.name = verified.name.clone();
        next.kind = verified.kind.clone();
        next.updated_at = verified.updated_at;
        next.last_opened_at = now_millis();
        let entry = replace_registered_root(app, next, &previous.root_path)?;
        Ok((
            OpenedProjectResult {
                entry,
                manifest: verified.clone(),
                initial_canvas_id: None,
            },
            previous,
        ))
    })
}

// 仅允许主窗口在重载失败时恢复刚刚替换的同一登记，不接收渲染端给出的回退路径。
pub(super) struct Rollback {
    token: String,
    previous: super::RegistryEntry,
    installed: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Relocated {
    #[serde(flatten)]
    entry: super::RegistryEntry,
    #[serde(skip_serializing_if = "Option::is_none")]
    rollback_id: Option<String>,
}

pub(super) fn switch<R: Runtime>(
    app: &AppHandle<R>,
    sessions: &ProjectSessionManager,
    rollbacks: &std::sync::Mutex<std::collections::VecDeque<Rollback>>,
    pid: &str,
    selected: Option<std::path::PathBuf>,
    rollback_id: Option<String>,
) -> StoreResult<Relocated> {
    let mut history = rollbacks
        .lock()
        .map_err(|_| ProjectStoreError::internal("项目重定位状态不可用"))?;
    match (selected, rollback_id) {
        (Some(path), None) => {
            let token = random_hex_16()?;
            let (opened, previous) = relocate(app, sessions, &path, Some(pid), false, None)?;
            history.retain(|row| row.previous.project_id != pid);
            if history.len() == super::MAX_PENDING_CANDIDATES {
                history.pop_front();
            }
            history.push_back(Rollback {
                token: token.clone(),
                previous,
                installed: opened.entry.root_path.clone(),
            });
            Ok(Relocated {
                entry: opened.entry,
                rollback_id: Some(token),
            })
        }
        (None, Some(token)) => {
            let row = history
                .iter()
                .find(|row| row.token == token && row.previous.project_id == pid)
                .ok_or_else(|| ProjectStoreError::invalid_input("项目回退凭据已过期"))?;
            let (opened, _) = relocate(
                app,
                sessions,
                Path::new(&row.previous.root_path),
                Some(pid),
                false,
                Some(&row.installed),
            )?;
            history.retain(|row| row.token != token);
            Ok(Relocated {
                entry: opened.entry,
                rollback_id: None,
            })
        }
        _ => Err(ProjectStoreError::invalid_input(
            "缺少有效的目录选择或回退凭据",
        )),
    }
}
