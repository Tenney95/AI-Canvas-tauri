//! 项目工程库滚动健康备份（`.aicanvas/backups/`）与损坏现场保全恢复。
//!
//! 使用 SQLite 内置 `VACUUM INTO` 生成紧凑、一致性校验过的独立单文件备份，
//! 无需额外 Cargo 特性，不阻塞在线连接，且自动收敛为无 `-wal`/`-shm` 的单文件快照。

use super::error::{
    random_hex_16, retry_transient_fs, valid_prefixed_uuid, ProjectStoreError, StoreResult,
};
use super::manifest::{
    ensure_plain_dir_chain, ensure_plain_file, ensure_plain_subdir, meta_dir,
    replace_file_with_retry, BACKUPS_SUBDIR, DB_FILE_NAME,
};
use crate::path_policy::is_link_or_reparse;
use rusqlite::{params, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
};

pub(crate) const MAX_ROLLING_BACKUPS: usize = 3;
pub(crate) const AUTO_BACKUP_INTERVAL_MS: u64 = 6 * 60 * 60 * 1000;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupEntry {
    pub file_name: String,
    pub created_at: u64,
    pub bytes: u64,
}

fn parse_backup_timestamp(name: &str) -> Option<u64> {
    let stem = name.strip_prefix("snap-")?.strip_suffix(".db")?;
    if stem.is_empty() || stem.len() > 20 || !stem.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    stem.parse::<u64>().ok()
}

pub(crate) fn list_backups(project_root: &Path) -> StoreResult<Vec<BackupEntry>> {
    ensure_plain_dir_chain(project_root)?;
    let meta = match meta_dir(project_root, false) {
        Ok(dir) => dir,
        Err(error) if error.code == super::error::ProjectStoreErrorCode::DirectoryUnavailable => {
            return Ok(Vec::new());
        }
        Err(error) => return Err(error),
    };
    let dir = match ensure_plain_subdir(&meta, BACKUPS_SUBDIR, false) {
        Ok(dir) => dir,
        Err(error) if error.code == super::error::ProjectStoreErrorCode::DirectoryUnavailable => {
            return Ok(Vec::new());
        }
        Err(error) => return Err(error),
    };
    let entries = fs::read_dir(&dir)
        .map_err(|error| ProjectStoreError::from_io(&error, "读取项目备份目录失败"))?;
    let mut results = Vec::new();
    for item in entries {
        let Ok(entry) = item else { continue };
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        let Some(created_at) = parse_backup_timestamp(&name) else {
            continue;
        };
        let Ok(metadata) = fs::symlink_metadata(entry.path()) else {
            continue;
        };
        if !metadata.is_file() || is_link_or_reparse(&metadata) || metadata.len() == 0 {
            continue;
        }
        results.push(BackupEntry {
            file_name: name,
            created_at,
            bytes: metadata.len(),
        });
    }
    results.sort_by(|a, b| b.created_at.cmp(&a.created_at).then_with(|| b.file_name.cmp(&a.file_name)));
    Ok(results)
}

fn verify_snapshot_file(path: &Path, expected_project_id: Option<&str>) -> StoreResult<()> {
    let metadata = ensure_plain_file(path)?;
    if metadata.len() == 0 {
        return Err(ProjectStoreError::corrupt("备份快照文件为空", None));
    }
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|error| ProjectStoreError::from_sqlite(&error, "校验备份快照失败"))?;
    let check: String = conn
        .query_row("PRAGMA quick_check(1)", [], |row| row.get(0))
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "校验备份快照完整性失败"))?;
    if check != "ok" {
        return Err(ProjectStoreError::corrupt("备份快照未通过完整性检查", None));
    }
    if let Some(expected_id) = expected_project_id {
        let found: String = conn
            .query_row(
                "SELECT value FROM meta WHERE key = 'project_id'",
                [],
                |row| row.get(0),
            )
            .map_err(|_| ProjectStoreError::corrupt("备份快照缺少项目身份元数据", None))?;
        if found != expected_id {
            return Err(ProjectStoreError::corrupt("备份快照项目身份与目录不匹配", None));
        }
    }
    Ok(())
}

/// 在线生成经校验的滚动快照（最多保留最近 3 份）。
pub(crate) fn create_rolling_backup(
    conn: &Connection,
    project_root: &Path,
    project_id: &str,
    now: u64,
) -> StoreResult<BackupEntry> {
    if !valid_prefixed_uuid(project_id, "p2") {
        return Err(ProjectStoreError::invalid_input("项目 ID 无效"));
    }
    let meta = meta_dir(project_root, true)?;
    let backups_dir = ensure_plain_subdir(&meta, BACKUPS_SUBDIR, true)?;
    let nonce = random_hex_16()?;
    let temp_path = backups_dir.join(format!(".snap-{now}-{nonce}.tmp"));
    let temp_str = temp_path
        .to_str()
        .ok_or_else(|| ProjectStoreError::invalid_path("备份路径包含无效编码"))?;

    if let Err(error) = conn.execute("VACUUM INTO ?1", params![temp_str]) {
        let _ = fs::remove_file(&temp_path);
        return Err(ProjectStoreError::from_sqlite(&error, "创建滚动备份快照失败"));
    }
    if let Err(error) = verify_snapshot_file(&temp_path, Some(project_id)) {
        let _ = fs::remove_file(&temp_path);
        return Err(error);
    }

    // 避免同一毫秒内重名：递增时间戳直到唯一。
    let mut stamp = now;
    let mut final_name = format!("snap-{stamp}.db");
    let mut final_path = backups_dir.join(&final_name);
    for _ in 0..32 {
        if fs::symlink_metadata(&final_path).is_err() {
            break;
        }
        stamp = stamp.saturating_add(1);
        final_name = format!("snap-{stamp}.db");
        final_path = backups_dir.join(&final_name);
    }

    if let Err(error) = replace_file_with_retry(&temp_path, &final_path) {
        let _ = fs::remove_file(&temp_path);
        return Err(ProjectStoreError::from_io(&error, "发布滚动备份快照失败"));
    }
    let bytes = ensure_plain_file(&final_path)?.len();

    // 滚动清理超出上限的最旧快照；清理失败不影响本次已发布快照。
    if let Ok(existing) = list_backups(project_root) {
        for stale in existing.into_iter().skip(MAX_ROLLING_BACKUPS) {
            let stale_path = backups_dir.join(&stale.file_name);
            let _ = retry_transient_fs(|| fs::remove_file(&stale_path));
        }
    }

    Ok(BackupEntry {
        file_name: final_name,
        created_at: stamp,
        bytes,
    })
}

/// 原地保全损坏的主库（以及可能残留的 WAL/SHM/JOURNAL），绝不静默删除。
pub(crate) fn quarantine_corrupt_db(project_root: &Path, now: u64) -> StoreResult<Option<PathBuf>> {
    let meta = meta_dir(project_root, false)?;
    let main_db = meta.join(DB_FILE_NAME);
    if fs::symlink_metadata(&main_db).is_err() {
        return Ok(None);
    }
    let nonce = random_hex_16()?;
    let quarantined = meta.join(format!("{DB_FILE_NAME}.corrupt-{now}-{nonce}"));
    replace_file_with_retry(&main_db, &quarantined)
        .map_err(|error| ProjectStoreError::from_io(&error, "保全损坏工程库失败"))?;
    for suffix in ["-wal", "-shm", "-journal"] {
        let sidecar = meta.join(format!("{DB_FILE_NAME}{suffix}"));
        if fs::symlink_metadata(&sidecar).is_ok() {
            let sidecar_target = meta.join(format!("{DB_FILE_NAME}{suffix}.corrupt-{now}-{nonce}"));
            let _ = replace_file_with_retry(&sidecar, &sidecar_target);
        }
    }
    Ok(Some(quarantined))
}

/// 校验备份快照 → 保全原损坏库 → 原子还原为 `.aicanvas/project.db`。
pub(crate) fn restore_from_backup(
    project_root: &Path,
    backup_name: Option<&str>,
    expected_project_id: &str,
    now: u64,
) -> StoreResult<BackupEntry> {
    if !valid_prefixed_uuid(expected_project_id, "p2") {
        return Err(ProjectStoreError::invalid_input("项目 ID 格式无效"));
    }
    let backups = list_backups(project_root)?;
    let selected = match backup_name {
        Some(name) => {
            if parse_backup_timestamp(name).is_none() {
                return Err(ProjectStoreError::invalid_input("备份文件名无效"));
            }
            backups
                .into_iter()
                .find(|entry| entry.file_name == name)
                .ok_or_else(|| ProjectStoreError::not_found("指定的备份快照不存在"))?
        }
        None => backups
            .into_iter()
            .next()
            .ok_or_else(|| ProjectStoreError::not_found("该项目没有可用的健康备份快照"))?,
    };

    let meta = meta_dir(project_root, false)?;
    let backups_dir = ensure_plain_subdir(&meta, BACKUPS_SUBDIR, false)?;
    let source = backups_dir.join(&selected.file_name);
    verify_snapshot_file(&source, Some(expected_project_id))?;

    let nonce = random_hex_16()?;
    let restoring = meta.join(format!(".{DB_FILE_NAME}.restoring-{nonce}"));
    let copy_res = fs::read(&source).and_then(|bytes| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&restoring)?;
        file.write_all(&bytes)?;
        file.sync_all()
    });
    if let Err(error) = copy_res {
        let _ = fs::remove_file(&restoring);
        return Err(ProjectStoreError::from_io(&error, "准备恢复工程库副本失败"));
    }
    if let Err(error) = verify_snapshot_file(&restoring, Some(expected_project_id)) {
        let _ = fs::remove_file(&restoring);
        return Err(error);
    }

    // 先保全当前损坏主库，再原子发布已校验副本。
    quarantine_corrupt_db(project_root, now)?;
    let destination = meta.join(DB_FILE_NAME);
    if let Err(error) = replace_file_with_retry(&restoring, &destination) {
        let _ = fs::remove_file(&restoring);
        return Err(ProjectStoreError::from_io(&error, "替换恢复工程库失败"));
    }
    Ok(selected)
}
