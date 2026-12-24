//! 同名导出只在用户已选的普通项目包上生效。建议名不授予相邻文件写入权限。

use super::{
    canonicalize_simplified, plain_asset_metadata, sync_publication_directory,
    ARCHIVE_OUTPUT_OCCUPIED, PUBLICATION_ERROR,
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    fs, io,
    path::{Path, PathBuf},
};

pub(super) const INVALID_OUTPUT: &str = "无法核对导出目标，请选择普通 .aicanvas 文件";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Conflict {
    pub(super) suggested_name: String,
    pub(super) overwrite_token: String,
}

pub(super) struct Overwrite {
    raw: PathBuf,
    token: String,
}

fn archive_name(path: &Path) -> bool {
    path.is_absolute()
        && path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("aicanvas"))
        && path.file_name().and_then(|name| name.to_str()).is_some_and(|name| {
            !name.chars().any(char::is_control) && !(cfg!(windows) && name.contains(':'))
        })
}

// authorize_path 会解析符号链接，必须同时核对选择框返回的原始路径。
// 令牌仅标识这次看到的文件版本，不能替代主窗口和路径授权。
fn revision(raw: &Path, output: &Path) -> Result<Option<String>, String> {
    if !archive_name(raw) || !archive_name(output) {
        return Err(INVALID_OUTPUT.into());
    }
    crate::path_policy::ensure_plain_skill_directory_chain(raw.parent().ok_or(INVALID_OUTPUT)?)
        .map_err(|_| INVALID_OUTPUT)?;
    let Some(metadata) = plain_asset_metadata(raw).map_err(|_| INVALID_OUTPUT)? else {
        return Ok(None);
    };
    if !metadata.is_file() || canonicalize_simplified(raw).map_err(|_| INVALID_OUTPUT)? != output {
        return Err(INVALID_OUTPUT.into());
    }
    let parent = output.parent().ok_or(INVALID_OUTPUT)?;
    let directory_id = file_id::get_file_id(parent).map_err(|_| INVALID_OUTPUT)?;
    let file_id = file_id::get_file_id(output).map_err(|_| INVALID_OUTPUT)?;
    let modified = metadata.modified().map_err(|_| INVALID_OUTPUT)?;
    let path = output.to_str().ok_or(INVALID_OUTPUT)?;
    let identity = format!("{path}\0{directory_id:?}\0{file_id:?}\0{modified:?}\0{}", metadata.len());
    Ok(Some(format!("{:x}", Sha256::digest(identity))))
}

pub(super) fn inspect(raw: &Path, output: &Path) -> Result<Option<Conflict>, String> {
    let Some(overwrite_token) = revision(raw, output)? else {
        return Ok(None);
    };
    let mut stem = raw.file_stem().and_then(|name| name.to_str()).ok_or(INVALID_OUTPUT)?;
    for index in 1..=9999 {
        let suffix = format!(" ({index}).aicanvas");
        while stem.len() + suffix.len() > 255 {
            stem = &stem[..stem.char_indices().next_back().ok_or(INVALID_OUTPUT)?.0];
        }
        let suggested_name = format!("{stem}{suffix}");
        match fs::symlink_metadata(output.with_file_name(&suggested_name)) {
            Ok(_) => continue,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return Ok(Some(Conflict { suggested_name, overwrite_token }));
            }
            Err(_) => return Err(INVALID_OUTPUT.into()),
        }
    }
    Err(INVALID_OUTPUT.into())
}

impl Overwrite {
    pub(super) fn confirm(raw: &Path, output: &Path, token: String) -> Result<Self, String> {
        let overwrite = Self { raw: raw.to_owned(), token };
        overwrite.check(output)?;
        Ok(overwrite)
    }

    fn check(&self, output: &Path) -> Result<(), String> {
        if matches!(revision(&self.raw, output), Ok(Some(current)) if current == self.token) {
            Ok(())
        } else {
            Err(ARCHIVE_OUTPUT_OCCUPIED.into())
        }
    }

    pub(super) fn publish(
        &self,
        temporary: &Path,
        output: &Path,
        recheck: impl FnOnce() -> Result<(), String>,
    ) -> Result<(), String> {
        let parent = output.parent().ok_or(PUBLICATION_ERROR)?;
        // 目标发生变化时还没有进入提交阶段，文件任务可安全撤回它的待复核标记。
        crate::file_job::commit_after(|| {
            recheck()?;
            self.check(output)
        })?;
        // 不预删、不跨卷复制、不使用未重新检查目标的自动重试。
        #[cfg(windows)]
        replace_windows(temporary, output)?;
        #[cfg(not(windows))]
        fs::rename(temporary, output).map_err(|_| PUBLICATION_ERROR)?;
        sync_publication_directory(parent)
    }
}

#[cfg(windows)]
fn replace_windows(temporary: &Path, output: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use std::path::{Component, Prefix};
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };

    // 两条路径均基于同一已规范化父目录。兼容盘符、UNC 和超过 MAX_PATH 的路径。
    let wide = |path: &Path| {
        let Some(Component::Prefix(prefix)) = path.components().next() else {
            return Err(PUBLICATION_ERROR);
        };
        let (start, skip) = match prefix.kind() {
            Prefix::Disk(_) => (r"\\?\", 0),
            Prefix::UNC(..) => (r"\\?\UNC\", 2),
            _ => return Err(PUBLICATION_ERROR),
        };
        Ok(start.encode_utf16().chain(path.as_os_str().encode_wide().skip(skip)).chain([0]).collect::<Vec<_>>())
    };
    let from = wide(temporary)?;
    let to = wide(output)?;
    // SAFETY: 两个经过路径策略校验的 UTF-16 缓冲区以 NUL 结尾，调用期间有效。
    unsafe {
        MoveFileExW(
            PCWSTR(from.as_ptr()),
            PCWSTR(to.as_ptr()),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    }
    .map_err(|_| PUBLICATION_ERROR.to_owned())
}
