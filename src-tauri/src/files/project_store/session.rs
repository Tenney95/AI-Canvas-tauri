//! 单活动项目常驻 SQLite 会话管理器（独占锁、专用写执行线程、空闲自动 checkpoint、关闭零边车、热拔盘自愈）。

use super::backup::{
    create_rolling_backup, list_backups, BackupEntry, AUTO_BACKUP_INTERVAL_MS,
};
use super::database::{
    checkpoint_and_switch_delete, checkpoint_wal_truncate, commit_batch, commit_late_media_receipt,
    commit_session_batch, execute_read_query, open_connection, quick_check, read_meta, update_last_backup_at,
    CommitReceipt, JournalPolicy, ProjectCommitBatch, ProjectReadQuery,
};
use super::error::{now_millis, ProjectStoreError, ProjectStoreErrorCode, StoreResult};
use super::manifest::{
    ensure_plain_dir_chain, meta_dir, read_manifest, update_manifest, ProjectManifest,
    LOCK_FILE_NAME,
};
use crate::path_policy::is_link_or_reparse;
use fs2::FileExt;
use std::{
    fs::{self, File, OpenOptions},
    path::{Path, PathBuf},
    sync::{mpsc, Arc, Mutex},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

const IDLE_CHECKPOINT_AFTER: Duration = Duration::from_secs(5);
const WORKER_POLL_INTERVAL: Duration = Duration::from_secs(2);

enum WorkerRequest {
    CheckRelocation {
        target: PathBuf,
        reply: mpsc::Sender<StoreResult<Option<File>>>,
    },
    Read {
        query: ProjectReadQuery,
        reply: mpsc::Sender<StoreResult<Vec<u8>>>,
    },
    Commit {
        batch: ProjectCommitBatch,
        reply: mpsc::Sender<StoreResult<(CommitReceipt, Option<ProjectManifest>)>>,
    },
    Backup {
        reply: mpsc::Sender<StoreResult<BackupEntry>>,
    },
    Close {
        reply: mpsc::Sender<()>,
    },
}

struct ActiveHandle {
    project_id: String,
    root_path: PathBuf,
    tx: mpsc::Sender<WorkerRequest>,
    join: Option<JoinHandle<()>>,
}

impl ActiveHandle {
    fn close_gracefully(&mut self) {
        let (done_tx, done_rx) = mpsc::channel();
        if self.tx.send(WorkerRequest::Close { reply: done_tx }).is_ok() {
            let _ = done_rx.recv_timeout(Duration::from_secs(10));
        }
        if let Some(handle) = self.join.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for ActiveHandle {
    fn drop(&mut self) {
        self.close_gracefully();
    }
}

/// 进程级单活动项目会话表：全应用任何时刻最多 1 个项目持有常驻 SQLite 连接与目录锁。
/// 切换项目、返回启动页或退出应用时彻底释放连接与锁，保证资源管理器改名/移动/拔盘零占用。
#[derive(Clone, Default)]
pub(crate) struct ProjectSessionManager {
    active: Arc<Mutex<Option<ActiveHandle>>>,
}

/// 打开 `.aicanvas/project.lock` 并立即获取非阻塞跨进程独占锁。
pub(crate) fn acquire_project_lock(project_root: &Path) -> StoreResult<File> {
    let meta = meta_dir(project_root, true)?;
    let lock_path = meta.join(LOCK_FILE_NAME);
    if let Ok(metadata) = fs::symlink_metadata(&lock_path) {
        if !metadata.is_file() || is_link_or_reparse(&metadata) {
            return Err(ProjectStoreError::invalid_path(
                "项目锁文件不是普通文件，已拒绝打开",
            ));
        }
    }
    let mut options = OpenOptions::new();
    options.create(true).read(true).write(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options
        .open(&lock_path)
        .map_err(|error| ProjectStoreError::from_io(&error, "打开项目独占锁失败"))?;
    let metadata = file
        .metadata()
        .map_err(|error| ProjectStoreError::from_io(&error, "校验项目独占锁失败"))?;
    if !metadata.is_file() || is_link_or_reparse(&metadata) {
        return Err(ProjectStoreError::invalid_path("项目独占锁已被替换为非普通文件"));
    }
    FileExt::try_lock_exclusive(&file).map_err(|_| {
        ProjectStoreError::busy_locked("该项目已在另一个 AI Canvas 窗口或实例中打开，请先关闭后再试")
    })?;
    Ok(file)
}

struct OpenedDatabase {
    lock_file: File,
    conn: rusqlite::Connection,
    policy: JournalPolicy,
    manifest: ProjectManifest,
}

fn open_verified_database(
    project_id: &str,
    root_path: &Path,
    refresh_backup: bool,
) -> StoreResult<OpenedDatabase> {
    open_database_with_lock(project_id, root_path, refresh_backup, None)
}

fn open_database_with_lock(
    project_id: &str,
    root_path: &Path,
    refresh_backup: bool,
    retained_lock: Option<File>,
) -> StoreResult<OpenedDatabase> {
    ensure_plain_dir_chain(root_path)?;
    let manifest = read_manifest(root_path)?
        .ok_or_else(|| ProjectStoreError::directory_unavailable("项目目录缺少 project.aicproj"))?;
    if manifest.project_id != project_id {
        return Err(ProjectStoreError::version_conflict(
            "目录中的 project.aicproj 与已登记项目 ID 不一致",
        ));
    }

    let lock_file = match retained_lock {
        Some(file) => file,
        None => acquire_project_lock(root_path)?,
    };
    let (conn, policy) = match open_connection(root_path, false) {
        Ok(pair) => pair,
        Err(error) if error.code == ProjectStoreErrorCode::Corrupt => {
            let latest_backup = list_backups(root_path)
                .ok()
                .and_then(|list| list.first().map(|item| item.created_at));
            return Err(ProjectStoreError::corrupt(
                "项目工程库损坏，原文件已保留，可从健康备份恢复",
                latest_backup,
            ));
        }
        Err(error) => return Err(error),
    };

    if let Err(error) = quick_check(&conn) {
        let latest_backup = list_backups(root_path)
            .ok()
            .and_then(|list| list.first().map(|item| item.created_at));
        return Err(error.with_backup_timestamp(latest_backup));
    }
    let meta = match read_meta(&conn) {
        Ok(meta) => meta,
        Err(error) if error.code == ProjectStoreErrorCode::Corrupt => {
            let latest_backup = list_backups(root_path)
                .ok()
                .and_then(|list| list.first().map(|item| item.created_at));
            return Err(error.with_backup_timestamp(latest_backup));
        }
        Err(error) => return Err(error),
    };
    if meta.project_id != project_id {
        return Err(ProjectStoreError::corrupt(
            "project.aicproj 与 .aicanvas/project.db 的项目 ID 不匹配",
            None,
        ));
    }

    // 每次健康打开后，若距上次健康备份超过间隔（或从未备份），自动刷新一份滚动快照。
    let now = now_millis();
    let should_backup = match meta.last_backup_at {
        None => true,
        Some(prev) => now.saturating_sub(prev) >= AUTO_BACKUP_INTERVAL_MS,
    };
    if refresh_backup
        && !manifest.materializing
        && should_backup
        && create_rolling_backup(&conn, root_path, project_id, now).is_ok()
    {
        let _ = update_last_backup_at(&conn, now);
    }

    Ok(OpenedDatabase {
        lock_file,
        conn,
        policy,
        manifest,
    })
}

fn is_manifest_write_failure(error: &ProjectStoreError) -> bool {
    matches!(
        error.code,
        ProjectStoreErrorCode::IoError
            | ProjectStoreErrorCode::DiskFull
            | ProjectStoreErrorCode::ReadOnly
            | ProjectStoreErrorCode::PermissionDenied
            | ProjectStoreErrorCode::BusyLocked
    )
}

fn spawn_session_worker(
    project_id: String,
    root_path: PathBuf,
    opened: OpenedDatabase,
) -> StoreResult<ActiveHandle> {
    let (tx, rx) = mpsc::channel::<WorkerRequest>();
    let worker_project_id = project_id.clone();
    let worker_root = root_path.clone();

    let join = thread::Builder::new()
        .name("aic-project-db".to_string())
        .spawn(move || {
            let OpenedDatabase {
                lock_file,
                mut conn,
                policy,
                mut manifest,
            } = opened;
            let mut dirty_since: Option<Instant> = None;

            loop {
                match rx.recv_timeout(WORKER_POLL_INTERVAL) {
                    Ok(WorkerRequest::CheckRelocation { target, reply }) => {
                        let result = (|| {
                            if target == worker_root {
                                super::relocation::check_target(&mut conn, &worker_project_id, &target)?;
                                return Ok(None);
                            }
                            super::relocation::check_idle(&conn, &worker_project_id)?;
                            // Unix 允许重命名已打开的目录。仅同一锁文件可继承独占锁。
                            #[cfg(unix)]
                            {
                                use std::os::unix::fs::MetadataExt;
                                let path = target.join(super::manifest::META_DIR_NAME).join(LOCK_FILE_NAME);
                                if let (Ok(old), Ok(new)) = (lock_file.metadata(), fs::symlink_metadata(path)) {
                                    if new.is_file() && new.nlink() == 1 && (old.dev(), old.ino()) == (new.dev(), new.ino()) {
                                        return lock_file.try_clone().map(Some)
                                            .map_err(|e| ProjectStoreError::from_io(&e, "保留项目独占锁失败"));
                                    }
                                }
                            }
                            Ok(None)
                        })();
                        let _ = reply.send(result);
                    }
                    Ok(WorkerRequest::Read { query, reply }) => {
                        let result = execute_read_query(&conn, &query);
                        let _ = reply.send(result);
                    }
                    Ok(WorkerRequest::Commit { batch, reply }) => {
                        let canvas_save = batch.expected_canvas.is_some()
                            && batch.image_move_nonce.is_none()
                            && !manifest.materializing;
                        let sync_hint = batch.update_manifest.as_ref().map(|hint| {
                            (hint.name.clone(), hint.kind.clone(), hint.updated_at, hint.finish_materialization)
                        });
                        let result = commit_session_batch(&mut conn, &worker_project_id, batch, manifest.materializing).and_then(
                            |mut receipt| {
                                dirty_since = Some(Instant::now());
                                let mut updated_manifest = None;
                                if let Some((name, kind, updated_at, finish)) = sync_hint {
                                    let mut writing_manifest = false;
                                    let updated = update_manifest(&worker_root, &worker_project_id, |current| {
                                        // 发布后登记同步失败时，仅回传已发布的磁盘清单，不回写旧名称或时间。
                                        if finish && !current.materializing {
                                            return Ok(());
                                        }
                                        if current.materializing != manifest.materializing {
                                            return Err(ProjectStoreError::version_conflict("项目清单发布状态已变化"));
                                        }
                                        let mut next = ProjectManifest::new(
                                            worker_project_id.clone(), name, &kind, updated_at, current.cover.is_some(),
                                        )?;
                                        next.materializing = current.materializing && !finish;
                                        *current = next;
                                        writing_manifest = true;
                                        Ok(())
                                    });
                                    match updated {
                                        Ok(next) => manifest = next,
                                        Err(error) if canvas_save && !finish && writing_manifest
                                            && receipt.canvas_revision.is_some()
                                            && is_manifest_write_failure(&error) =>
                                        {
                                            // 仅普通画布提交后的写入错误可续存，保留读取、身份和发布校验。
                                            receipt.manifest_sync_pending = true;
                                            return Ok((receipt, None));
                                        }
                                        Err(error) => return Err(error),
                                    }
                                    updated_manifest = Some(manifest.clone());
                                }
                                Ok((receipt, updated_manifest))
                            },
                        );
                        let _ = reply.send(result);
                    }
                    Ok(WorkerRequest::Backup { reply }) => {
                        if let Err(error) = manifest.ensure_published() {
                            let _ = reply.send(Err(error));
                            continue;
                        }
                        let now = now_millis();
                        let result =
                            create_rolling_backup(&conn, &worker_root, &worker_project_id, now)
                                .inspect(|_| {
                                    let _ = update_last_backup_at(&conn, now);
                                });
                        let _ = reply.send(result);
                    }
                    Ok(WorkerRequest::Close { reply }) => {
                        checkpoint_and_switch_delete(&conn, policy);
                        drop(conn);
                        // Unix 的复制句柄共享同一把锁，最后一个文件句柄关闭时才释放。
                        drop(lock_file);
                        let _ = reply.send(());
                        break;
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        if let Some(last) = dirty_since {
                            if last.elapsed() >= IDLE_CHECKPOINT_AFTER {
                                checkpoint_wal_truncate(&conn, policy);
                                dirty_since = None;
                            }
                        }
                    }
                    Err(mpsc::RecvTimeoutError::Disconnected) => {
                        checkpoint_and_switch_delete(&conn, policy);
                        drop(conn);
                        // Unix 的复制句柄共享同一把锁，最后一个文件句柄关闭时才释放。
                        drop(lock_file);
                        break;
                    }
                }
            }
        })
        .map_err(|_| ProjectStoreError::internal("启动项目工程库执行线程失败"))?;

    Ok(ActiveHandle {
        project_id,
        root_path,
        tx,
        join: Some(join),
    })
}

impl ProjectSessionManager {
    #[cfg(test)]
    pub(crate) fn open_project(&self, project_id: &str, root_path: PathBuf) -> StoreResult<ProjectManifest> {
        self.open_registered_project(project_id, &root_path, || Ok(root_path.clone()))
    }

    /// 等待会话锁期间目录可能已被重新定位，旧打开请求不能夺回写入权。
    pub(crate) fn open_registered_project(
        &self,
        project_id: &str,
        expected: &Path,
        registered_root: impl FnOnce() -> StoreResult<PathBuf>,
    ) -> StoreResult<ProjectManifest> {
        let mut guard = self
            .active
            .lock()
            .map_err(|_| ProjectStoreError::internal("项目会话管理器状态异常"))?;
        let root_path = registered_root()?;
        if root_path != expected {
            return Err(ProjectStoreError::version_conflict("项目位置已改变，请重新打开"));
        }

        // 若已是同一活动项目且目录一致，复用现有常驻连接，避免重复加锁。
        if let Some(current) = guard.as_ref() {
            if current.project_id == project_id && current.root_path == root_path {
                let manifest = read_manifest(&root_path)?
                    .filter(|manifest| manifest.project_id == project_id)
                    .ok_or_else(|| ProjectStoreError::version_conflict("活动目录项目归属已变化"))?;
                return Ok(manifest);
            }
        }

        // 目标连接和工作线程均建立后才替换旧会话。

        let opened = open_verified_database(project_id, &root_path, true)?;
        let manifest = opened.manifest.clone();
        let handle = spawn_session_worker(project_id.to_string(), root_path, opened)?;
        *guard = Some(handle);
        Ok(manifest)
    }

    /// 与读写入队、重连和非活动回执共用一把锁。登记失败时新工作线程自动退出。
    pub(crate) fn relocate_project<T>(
        &self,
        project_id: &str,
        root: &Path,
        activate: bool,
        publish: impl FnOnce(&ProjectManifest) -> StoreResult<T>,
    ) -> StoreResult<T> {
        let mut active = self.active.lock()
            .map_err(|_| ProjectStoreError::internal("项目会话管理器状态异常"))?;
        let current = active.as_ref().filter(|handle| handle.project_id == project_id);
        let mut retained = None;
        if let Some(handle) = current {
            let (reply, rx) = mpsc::channel();
            handle.tx.send(WorkerRequest::CheckRelocation { target: root.to_owned(), reply })
                .map_err(|_| ProjectStoreError::directory_unavailable("原项目会话不可用"))?;
            retained = rx.recv().map_err(|_| ProjectStoreError::directory_unavailable("核对原项目时连接中断"))??;
            if handle.root_path == root {
                let manifest = read_manifest(root)?
                    .filter(|item| item.project_id == project_id)
                    .ok_or_else(|| ProjectStoreError::version_conflict("活动目录项目归属已变化"))?;
                return publish(&manifest);
            }
        }
        let mut opened = open_database_with_lock(project_id, root, false, retained)?;
        super::relocation::check_target(&mut opened.conn, project_id, root)?;
        if !activate && current.is_none() {
            let result = publish(&opened.manifest);
            checkpoint_and_switch_delete(&opened.conn, opened.policy);
            return result;
        }
        let manifest = opened.manifest.clone();
        let next = spawn_session_worker(project_id.to_owned(), root.to_owned(), opened)?;
        let result = publish(&manifest)?;
        *active = Some(next);
        Ok(result)
    }

    pub(crate) fn close_project(&self, project_id: Option<&str>) -> StoreResult<()> {
        let mut guard = self
            .active
            .lock()
            .map_err(|_| ProjectStoreError::internal("项目会话管理器状态异常"))?;
        let should_close = match (guard.as_ref(), project_id) {
            (Some(_), None) => true,
            (Some(current), Some(target)) => current.project_id == target,
            (None, _) => false,
        };
        if should_close {
            if let Some(mut handle) = guard.take() {
                handle.close_gracefully();
            }
        }
        Ok(())
    }

    pub(crate) fn active_project_root(&self, project_id: &str) -> StoreResult<Option<PathBuf>> {
        let guard = self
            .active
            .lock()
            .map_err(|_| ProjectStoreError::internal("项目会话管理器状态异常"))?;
        Ok(guard
            .as_ref()
            .filter(|handle| handle.project_id == project_id)
            .map(|handle| handle.root_path.clone()))
    }

    pub(crate) fn read(&self, project_id: &str, query: ProjectReadQuery) -> StoreResult<Vec<u8>> {
        let tx = {
            let guard = self
                .active
                .lock()
                .map_err(|_| ProjectStoreError::internal("项目会话管理器状态异常"))?;
            let handle = guard
                .as_ref()
                .filter(|handle| handle.project_id == project_id)
                .ok_or_else(|| ProjectStoreError::not_found("目标项目尚未打开，无法读取工程库"))?;
            handle.tx.clone()
        };
        let (reply_tx, reply_rx) = mpsc::channel();
        tx.send(WorkerRequest::Read {
            query,
            reply: reply_tx,
        })
        .map_err(|_| ProjectStoreError::directory_unavailable("项目工程库会话已关闭"))?;
        reply_rx
            .recv()
            .map_err(|_| ProjectStoreError::directory_unavailable("项目工程库读取中断"))?
    }

    /// 仅补记原提交的响应。与打开/关闭互斥，不接管当前会话，不向旧目录传递路径参数。
    pub(crate) fn commit_media_receipt(
        &self,
        project_id: &str,
        batch: ProjectCommitBatch,
        registered_root: impl FnOnce() -> StoreResult<PathBuf>,
    ) -> StoreResult<CommitReceipt> {
        self.commit_bound(project_id, batch, registered_root, commit_late_media_receipt)
    }

    /// 卡片导出允许非活动项目写自己的日志。外层限定写入形状，SQLite 事务内再检查旧操作和版本。
    pub(crate) fn commit_export_journal(
        &self,
        project_id: &str,
        batch: ProjectCommitBatch,
        registered_root: impl FnOnce() -> StoreResult<PathBuf>,
    ) -> StoreResult<CommitReceipt> {
        if !super::database::is_export_journal_batch(&batch) {
            return Err(ProjectStoreError::permission_denied("仅允许登记本项目的导出操作"));
        }
        self.commit_bound(project_id, batch, registered_root, commit_batch)
    }

    fn commit_bound(
        &self,
        project_id: &str,
        batch: ProjectCommitBatch,
        registered_root: impl FnOnce() -> StoreResult<PathBuf>,
        commit_inactive: fn(&mut rusqlite::Connection, &str, ProjectCommitBatch) -> StoreResult<CommitReceipt>,
    ) -> StoreResult<CommitReceipt> {
        let guard = self
            .active
            .lock()
            .map_err(|_| ProjectStoreError::internal("项目会话管理器状态异常"))?;
        if let Some(handle) = guard
            .as_ref()
            .filter(|handle| handle.project_id == project_id)
        {
            // 在允许关闭会话前先入队，避免切换项目时 Close 抢在回执之前。
            let (reply, receive) = mpsc::channel();
            handle
                .tx
                .send(WorkerRequest::Commit { batch, reply })
                .map_err(|_| ProjectStoreError::directory_unavailable("项目工程库会话已断开"))?;
            drop(guard);
            let (receipt, _) = receive
                .recv()
                .map_err(|_| ProjectStoreError::directory_unavailable("项目工程库写入中断"))??;
            return Ok(receipt);
        }

        let root = registered_root()?;
        let OpenedDatabase {
            lock_file,
            mut conn,
            policy,
            ..
        } = open_verified_database(project_id, &root, false)?;
        let result = commit_inactive(&mut conn, project_id, batch);
        checkpoint_and_switch_delete(&conn, policy);
        drop(conn);
        drop(lock_file);
        result
    }

    /// 原子提交写入；若因外接盘曾断开导致句柄失效，允许在重连后由本次显式保存自动重建连接并救稿。
    pub(crate) fn commit(
        &self,
        project_id: &str,
        batch: ProjectCommitBatch,
        allow_reconnect: bool,
    ) -> StoreResult<(CommitReceipt, Option<ProjectManifest>)> {
        // 入队必须位于会话锁内，否则已校验过空闲的旧项目仍可能收到迟到写入。
        let (reply_tx, reply_rx) = mpsc::channel();
        let (sent, root_path) = {
            let guard = self
                .active
                .lock()
                .map_err(|_| ProjectStoreError::internal("项目会话管理器状态异常"))?;
            let handle = guard
                .as_ref()
                .filter(|handle| handle.project_id == project_id)
                .ok_or_else(|| ProjectStoreError::not_found("目标项目尚未打开，无法保存"))?;
            (handle.tx.send(WorkerRequest::Commit { batch, reply: reply_tx }), handle.root_path.clone())
        };
        let reply_rx = match sent {
            Ok(()) => reply_rx,
            Err(mpsc::SendError(WorkerRequest::Commit { batch: unsent, .. }))
                if allow_reconnect && ensure_plain_dir_chain(&root_path).is_ok() =>
            {
                self.reconnect_active(project_id, root_path.clone())?;
                let (retry_tx, retry_rx) = mpsc::channel();
                let guard = self.active.lock()
                    .map_err(|_| ProjectStoreError::internal("项目会话管理器状态异常"))?;
                let handle = guard.as_ref()
                    .filter(|handle| handle.project_id == project_id && handle.root_path == root_path)
                    .ok_or_else(|| ProjectStoreError::directory_unavailable("重连后会话不可用"))?;
                handle.tx.send(WorkerRequest::Commit { batch: unsent, reply: retry_tx })
                    .map_err(|_| ProjectStoreError::directory_unavailable("项目工程库重连后写入失败"))?;
                retry_rx
            }
            Err(_) => {
                return Err(ProjectStoreError::directory_unavailable(
                    "项目工程库会话已断开，请重新保存",
                ));
            }
        };
        let result = reply_rx
            .recv()
            .map_err(|_| ProjectStoreError::directory_unavailable("项目工程库写入中断"))?;

        if let Err(ref error) = result {
            if allow_reconnect
                && matches!(
                    error.code,
                    ProjectStoreErrorCode::DirectoryUnavailable | ProjectStoreErrorCode::IoError
                )
            {
                // 销毁已失效的旧连接句柄，便于用户插回外接盘后下一次 Ctrl+S 自动重连。
                if ensure_plain_dir_chain(&root_path).is_ok() {
                    let _ = self.reconnect_active(project_id, root_path);
                }
            }
        }
        result
    }

    pub(crate) fn reconnect_active(&self, project_id: &str, root_path: PathBuf) -> StoreResult<()> {
        let mut guard = self
            .active
            .lock()
            .map_err(|_| ProjectStoreError::internal("项目会话管理器状态异常"))?;
        if !guard.as_ref().is_some_and(|handle| handle.project_id == project_id && handle.root_path == root_path) {
            return Err(ProjectStoreError::version_conflict("原项目位置已变化，已取消旧连接重试"));
        }
        if let Some(mut previous) = guard.take() {
            previous.close_gracefully();
        }
        let opened = open_verified_database(project_id, &root_path, true)?;
        let handle = spawn_session_worker(project_id.to_string(), root_path, opened)?;
        *guard = Some(handle);
        Ok(())
    }

    #[allow(dead_code)]
    pub(crate) fn create_backup(&self, project_id: &str) -> StoreResult<BackupEntry> {
        let tx = {
            let guard = self
                .active
                .lock()
                .map_err(|_| ProjectStoreError::internal("项目会话管理器状态异常"))?;
            let handle = guard
                .as_ref()
                .filter(|handle| handle.project_id == project_id)
                .ok_or_else(|| ProjectStoreError::not_found("目标项目尚未打开，无法创建备份"))?;
            handle.tx.clone()
        };
        let (reply_tx, reply_rx) = mpsc::channel();
        tx.send(WorkerRequest::Backup { reply: reply_tx })
            .map_err(|_| ProjectStoreError::directory_unavailable("项目工程库会话已关闭"))?;
        reply_rx
            .recv()
            .map_err(|_| ProjectStoreError::directory_unavailable("创建备份中断"))?
    }

    pub(crate) fn shutdown(&self) {
        if let Ok(mut guard) = self.active.lock() {
            if let Some(mut handle) = guard.take() {
                handle.close_gracefully();
            }
        }
    }
}
