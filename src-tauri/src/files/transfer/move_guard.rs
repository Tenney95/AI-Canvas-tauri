//! 跨卷传输只在目标卷暂存，重新打开路径后核对目录和文件身份。
//! 摘要证明内容，文件标识用于检测同名替换。两者都不能代替路径授权。
use super::{file_digest, is_link_or_reparse};
use file_id::{get_file_id, FileId};
use std::{fs, io, path::Path, time::SystemTime};

const CHANGED: &str = "文件或目录发生变化，请核对原件与目标副本";

#[derive(PartialEq, Eq)]
pub(super) struct Version {
    parent: FileId,
    file: FileId,
    len: u64,
    modified: SystemTime,
    #[cfg(unix)]
    changed: (i64, i64),
}

impl Version {
    pub(super) fn read(path: &Path) -> Result<Self, String> {
        let m = fs::symlink_metadata(path).map_err(|_| CHANGED)?;
        if !m.is_file() || is_link_or_reparse(&m) {
            return Err(CHANGED.into());
        }
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        Ok(Self {
            parent: get_file_id(path.parent().ok_or(CHANGED)?).map_err(|_| CHANGED)?,
            file: get_file_id(path).map_err(|_| CHANGED)?,
            len: m.len(),
            modified: m.modified().map_err(|_| CHANGED)?,
            #[cfg(unix)]
            changed: (m.ctime(), m.ctime_nsec()),
        })
    }

    pub(super) fn check(&self, path: &Path) -> Result<(), String> {
        if *self != Self::read(path)? {
            return Err(CHANGED.into());
        }
        Ok(())
    }

    pub(super) fn len(&self) -> u64 {
        self.len
    }
}

pub(super) struct Pair {
    source: Option<Version>,
    target: Version,
}

impl Pair {
    pub(super) fn check(&self, source: &Path, target: &Path) -> Result<(), String> {
        self.target.check(target)?;
        match &self.source {
            Some(v) => v.check(source),
            None => Err(CHANGED.into()),
        }
    }

    pub(super) fn recovered(&self) -> bool {
        self.source.is_none()
    }
}

pub(super) fn verify_move_copy(
    source: &Path,
    destination: &Path,
    expected_digest: &str,
    expected_bytes: u64,
) -> Result<Pair, String> {
    if source == destination
        || expected_digest.len() != 64
        || !expected_digest.bytes().all(|ch| ch.is_ascii_hexdigit())
    {
        return Err("文件校验信息无效".into());
    }
    let read = |path: &Path| {
        let version = Version::read(path)?;
        if version.len != expected_bytes || file_digest(path, || Ok(false))? != expected_digest {
            return Err("文件内容已变化，原文件已保留".to_string());
        }
        version.check(path)?;
        Ok(version)
    };
    let target = read(destination)?;
    let original = match fs::symlink_metadata(source) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            // 只有父目录可达时才把缺失视为上一次回收成功，不在掉盘时清除移动记录。
            fs::read_dir(source.parent().ok_or(CHANGED)?).map_err(|_| CHANGED)?;
            None
        }
        Err(_) => return Err(CHANGED.into()),
        Ok(_) => {
            let v = read(source)?;
            if v.file == target.file {
                return Err(CHANGED.into());
            }
            Some(v)
        }
    };
    target.check(destination)?;
    Ok(Pair {
        source: original,
        target,
    })
}
