//! 项目目录存储的结构化错误码、瞬时锁重试与身份生成工具。

use rusqlite::ErrorCode;
use serde::Serialize;
use std::{
    io,
    time::{SystemTime, UNIX_EPOCH},
};
#[cfg(windows)]
use std::{thread, time::Duration};

const JS_MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

/// 结构化错误码，供前端精确分流自动保存暂停、脱机提示、锁冲突与备份恢复。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ProjectStoreErrorCode {
    DirectoryUnavailable,
    DiskFull,
    ReadOnly,
    BusyLocked,
    VersionConflict,
    Corrupt,
    PermissionDenied,
    InvalidPath,
    InvalidInput,
    NotFound,
    CloneConflict,
    AlreadyExists,
    IoError,
    Internal,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectStoreError {
    pub code: ProjectStoreErrorCode,
    pub message: String,
    pub recoverable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backup_timestamp: Option<u64>,
}

impl ProjectStoreError {
    pub fn new(
        code: ProjectStoreErrorCode,
        message: impl Into<String>,
        recoverable: bool,
    ) -> Self {
        Self {
            code,
            message: message.into(),
            recoverable,
            backup_timestamp: None,
        }
    }

    pub fn with_backup_timestamp(mut self, timestamp: Option<u64>) -> Self {
        self.backup_timestamp = timestamp;
        self
    }

    pub fn invalid_input(message: impl Into<String>) -> Self {
        Self::new(ProjectStoreErrorCode::InvalidInput, message, false)
    }

    pub fn invalid_path(message: impl Into<String>) -> Self {
        Self::new(ProjectStoreErrorCode::InvalidPath, message, false)
    }

    pub fn permission_denied(message: impl Into<String>) -> Self {
        Self::new(ProjectStoreErrorCode::PermissionDenied, message, false)
    }

    pub fn directory_unavailable(message: impl Into<String>) -> Self {
        Self::new(ProjectStoreErrorCode::DirectoryUnavailable, message, true)
    }

    pub fn busy_locked(message: impl Into<String>) -> Self {
        Self::new(ProjectStoreErrorCode::BusyLocked, message, true)
    }

    pub fn version_conflict(message: impl Into<String>) -> Self {
        Self::new(ProjectStoreErrorCode::VersionConflict, message, true)
    }

    pub fn corrupt(message: impl Into<String>, backup_timestamp: Option<u64>) -> Self {
        Self::new(
            ProjectStoreErrorCode::Corrupt,
            message,
            backup_timestamp.is_some(),
        )
        .with_backup_timestamp(backup_timestamp)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(ProjectStoreErrorCode::NotFound, message, false)
    }

    pub fn clone_conflict(message: impl Into<String>) -> Self {
        Self::new(ProjectStoreErrorCode::CloneConflict, message, true)
    }

    pub fn already_exists(message: impl Into<String>) -> Self {
        Self::new(ProjectStoreErrorCode::AlreadyExists, message, false)
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(ProjectStoreErrorCode::Internal, message, false)
    }

    pub fn from_io(error: &io::Error, context: &str) -> Self {
        if is_disk_full_io(error) {
            return Self::new(
                ProjectStoreErrorCode::DiskFull,
                format!("{context}：磁盘剩余空间不足"),
                true,
            );
        }
        if is_read_only_io(error) {
            return Self::new(
                ProjectStoreErrorCode::ReadOnly,
                format!("{context}：目标磁盘或目录为只读状态"),
                true,
            );
        }
        if is_sharing_or_lock_io(error) {
            return Self::new(
                ProjectStoreErrorCode::BusyLocked,
                format!("{context}：文件正被其他程序占用，请稍后重试"),
                true,
            );
        }
        match error.kind() {
            io::ErrorKind::NotFound => Self::new(
                ProjectStoreErrorCode::DirectoryUnavailable,
                format!("{context}：目录或文件不存在，请检查磁盘连接状态"),
                true,
            ),
            io::ErrorKind::PermissionDenied => Self::new(
                ProjectStoreErrorCode::PermissionDenied,
                format!("{context}：没有目录或文件访问权限"),
                false,
            ),
            io::ErrorKind::AlreadyExists => Self::new(
                ProjectStoreErrorCode::AlreadyExists,
                format!("{context}：目标已存在，已保留原有内容"),
                false,
            ),
            _ => Self::new(
                ProjectStoreErrorCode::IoError,
                format!("{context}：本地读写失败"),
                true,
            ),
        }
    }

    pub fn from_sqlite(error: &rusqlite::Error, context: &str) -> Self {
        if let rusqlite::Error::SqliteFailure(sqlite_err, _) = error {
            return match sqlite_err.code {
                ErrorCode::DiskFull => Self::new(
                    ProjectStoreErrorCode::DiskFull,
                    format!("{context}：磁盘剩余空间不足，未保存内容已保留在内存"),
                    true,
                ),
                ErrorCode::ReadOnly => Self::new(
                    ProjectStoreErrorCode::ReadOnly,
                    format!("{context}：项目工程库所在目录为只读"),
                    true,
                ),
                ErrorCode::DatabaseBusy
                | ErrorCode::DatabaseLocked
                | ErrorCode::FileLockingProtocolFailed => Self::new(
                    ProjectStoreErrorCode::BusyLocked,
                    format!("{context}：项目工程库正忙或被其他实例占用，请稍后重试"),
                    true,
                ),
                ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase => Self::new(
                    ProjectStoreErrorCode::Corrupt,
                    format!("{context}：项目工程库文件损坏或格式异常，原文件已保留"),
                    false,
                ),
                ErrorCode::PermissionDenied => Self::new(
                    ProjectStoreErrorCode::PermissionDenied,
                    format!("{context}：没有项目工程库读写权限"),
                    false,
                ),
                ErrorCode::CannotOpen | ErrorCode::NotFound => Self::new(
                    ProjectStoreErrorCode::DirectoryUnavailable,
                    format!("{context}：无法打开项目工程库，请检查目录是否存在或硬盘已连接"),
                    true,
                ),
                ErrorCode::SystemIoFailure => Self::new(
                    ProjectStoreErrorCode::IoError,
                    format!("{context}：项目工程库磁盘 I/O 异常，请检查磁盘连接状态"),
                    true,
                ),
                _ => Self::new(
                    ProjectStoreErrorCode::IoError,
                    format!("{context}：项目工程库操作失败"),
                    true,
                ),
            };
        }
        Self::new(
            ProjectStoreErrorCode::Internal,
            format!("{context}：项目工程库读写异常"),
            false,
        )
    }
}

pub type StoreResult<T> = Result<T, ProjectStoreError>;

fn is_disk_full_io(error: &io::Error) -> bool {
    #[cfg(windows)]
    {
        // ERROR_DISK_FULL (112), ERROR_HANDLE_DISK_FULL (39)
        if matches!(error.raw_os_error(), Some(39 | 112)) {
            return true;
        }
    }
    #[cfg(unix)]
    {
        // ENOSPC (28), EDQUOT (122 on Linux, 69 on macOS)
        if matches!(error.raw_os_error(), Some(28 | 69 | 122)) {
            return true;
        }
    }
    let _ = error;
    false
}

fn is_read_only_io(error: &io::Error) -> bool {
    #[cfg(windows)]
    {
        // ERROR_WRITE_PROTECT (19)
        if error.raw_os_error() == Some(19) {
            return true;
        }
    }
    #[cfg(unix)]
    {
        // EROFS (30)
        if error.raw_os_error() == Some(30) {
            return true;
        }
    }
    let _ = error;
    false
}

fn is_sharing_or_lock_io(error: &io::Error) -> bool {
    #[cfg(windows)]
    {
        // ERROR_SHARING_VIOLATION (32), ERROR_LOCK_VIOLATION (33)
        if matches!(error.raw_os_error(), Some(32 | 33)) {
            return true;
        }
    }
    let _ = error;
    false
}

/// 仅对 Windows 杀毒软件扫描导致的瞬时共享/重命名冲突做有界退避重试。
pub(crate) fn retry_transient_fs<T>(mut op: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    #[cfg(windows)]
    {
        const DELAYS_MS: [u64; 5] = [15, 30, 60, 120, 240];
        let mut attempt = 0;
        loop {
            match op() {
                Ok(value) => return Ok(value),
                Err(error)
                    if attempt < DELAYS_MS.len()
                        && matches!(error.raw_os_error(), Some(5 | 32 | 33)) =>
                {
                    thread::sleep(Duration::from_millis(DELAYS_MS[attempt]));
                    attempt += 1;
                }
                Err(error) => return Err(error),
            }
        }
    }
    #[cfg(not(windows))]
    {
        op()
    }
}

pub(crate) fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(JS_MAX_SAFE_INTEGER as u128) as u64
}

pub(crate) fn random_hex_16() -> StoreResult<String> {
    let bytes = crate::secure_random::random_bytes::<8>()
        .map_err(|_| ProjectStoreError::internal("无法生成安全随机数"))?;
    let mut out = String::with_capacity(16);
    for byte in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{byte:02x}");
    }
    Ok(out)
}

pub(crate) fn new_prefixed_uuid(prefix: &str) -> StoreResult<String> {
    let mut bytes = crate::secure_random::random_bytes::<16>()
        .map_err(|_| ProjectStoreError::internal("无法生成项目身份标识"))?;
    // RFC 4122 UUIDv4
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Ok(format!(
        "{prefix}-{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0], bytes[1], bytes[2], bytes[3],
        bytes[4], bytes[5],
        bytes[6], bytes[7],
        bytes[8], bytes[9],
        bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]
    ))
}

pub(crate) fn valid_prefixed_uuid(id: &str, prefix: &str) -> bool {
    let parts: Vec<_> = id.split('-').collect();
    parts.len() == 6
        && parts[0] == prefix
        && [8, 4, 4, 4, 12]
            .iter()
            .zip(&parts[1..])
            .all(|(length, part)| {
                part.len() == *length
                    && part
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            })
        && parts[3].starts_with('4')
        && matches!(parts[4].as_bytes()[0], b'8' | b'9' | b'a' | b'b')
}

pub(crate) fn validate_project_name(name: &str) -> StoreResult<String> {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 256 || trimmed.chars().any(char::is_control)
    {
        return Err(ProjectStoreError::invalid_input("项目名称无效或长度超限"));
    }
    Ok(trimmed.to_owned())
}

pub(crate) fn validate_project_kind(kind: &str) -> StoreResult<&'static str> {
    match kind {
        "standalone" => Ok("standalone"),
        "series" => Ok("series"),
        _ => Err(ProjectStoreError::invalid_input("项目类型无效")),
    }
}
