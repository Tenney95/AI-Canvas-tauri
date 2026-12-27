//! 仅记录不透明编号和动作，不存项目路径、正文和凭据。启动时只核对，不重放写操作。
use super::View;
use std::{
    fs::{self, File, OpenOptions},
    io,
    path::{Path, PathBuf},
};
const ERROR: &str = "无法核对文件任务记录，请检查本地存储";
const KINDS: [&str; 5] = ["copy", "pack", "trash", "sync", "general"];
pub(super) struct Marker {
    path: PathBuf,
    _lease: File,
}

#[cfg(unix)]
impl Drop for Marker {
    fn drop(&mut self) {
        // 文件描述符的副本可能晚于标记释放。任务结束时就解锁，让下一次核对能看到中断记录。
        let _ = File::unlock(&self._lease);
    }
}

fn safe_dir(root: &Path, create: bool) -> io::Result<PathBuf> {
    let path = root.join("file-job-checks-v1");
    if create {
        fs::create_dir_all(root)?;
    }
    if !fs::symlink_metadata(root)?.is_dir() {
        return Err(io::Error::other(ERROR));
    }
    if create {
        match fs::create_dir(&path) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e),
        }
    }
    if !fs::symlink_metadata(&path)?.is_dir() {
        return Err(io::Error::other(ERROR));
    }
    Ok(path)
}

fn sync(dir: &Path) -> io::Result<()> {
    #[cfg(unix)]
    File::open(dir)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = dir;
    Ok(())
}
impl Marker {
    pub(super) fn prepare(root: &Path, kind: &str, id: &str) -> Result<Self, String> {
        if !KINDS.contains(&kind) || !valid(id) {
            return Err(ERROR.into());
        }
        let dir = safe_dir(root, true).map_err(|_| ERROR)?;
        let path = dir.join(format!("{kind}-{id}.check"));
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|_| ERROR)?;
        file.try_lock().map_err(|_| ERROR)?;
        file.sync_all()
            .and_then(|_| sync(&dir))
            .map_err(|_| ERROR)?;
        let marker = Self { path, _lease: file };
        marker.verify()?;
        Ok(marker)
    }

    // 文件锁只约束已打开的句柄，同名替换或写入内容后不能继续按名字删除。
    pub(super) fn verify(&self) -> Result<(), String> {
        let dir = self.path.parent().ok_or(ERROR)?;
        let parent = fs::symlink_metadata(dir).map_err(|_| ERROR)?;
        let m = fs::symlink_metadata(&self.path).map_err(|_| ERROR)?;
        if !parent.is_dir() || !m.is_file() || m.len() != 0 {
            return Err(ERROR.into());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if m.nlink() != 1 {
                return Err(ERROR.into());
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if (parent.file_attributes() | m.file_attributes()) & 0x400 != 0 {
                return Err(ERROR.into());
            }
        }
        let held = same_file::Handle::from_file(self._lease.try_clone().map_err(|_| ERROR)?)
            .map_err(|_| ERROR)?;
        if same_file::Handle::from_path(&self.path).map_err(|_| ERROR)? != held {
            return Err(ERROR.into());
        }
        Ok(())
    }

    pub(super) fn clear(self) -> Result<(), String> {
        self.verify()?;
        fs::remove_file(&self.path)
            .and_then(|_| sync(self.path.parent().ok_or_else(|| io::Error::other(ERROR))?))
            .map_err(|_| ERROR.into())
    }
}
fn valid(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

pub(super) fn review(root: &Path, ack: Option<&str>) -> Result<Vec<View>, String> {
    let dir = match safe_dir(root, false) {
        Ok(d) => d,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(vec![]),
        Err(_) => return Err(ERROR.into()),
    };
    let mut rows = vec![];
    for item in fs::read_dir(dir).map_err(|_| ERROR)? {
        let item = item.map_err(|_| ERROR)?;
        let name = item.file_name();
        let Some((kind, id)) = name
            .to_str()
            .and_then(|n| n.strip_suffix(".check"))
            .and_then(|n| n.split_once('-'))
        else {
            continue;
        };
        let Some(&kind) = KINDS.iter().find(|&&k| k == kind) else {
            continue;
        };
        if !valid(id) || !item.file_type().map_err(|_| ERROR)?.is_file() {
            continue;
        }
        let file = match OpenOptions::new().read(true).write(true).open(item.path()) {
            Ok(f) => f,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(_) => return Err(ERROR.into()),
        };
        match file.try_lock() {
            Ok(()) => {}
            Err(fs::TryLockError::WouldBlock) => continue,
            Err(_) => return Err(ERROR.into()),
        }
        if !item.path().try_exists().map_err(|_| ERROR)?
            || file.metadata().map_err(|_| ERROR)?.len() != 0
        {
            continue;
        }
        let marker = Marker {
            path: item.path(),
            _lease: file,
        };
        marker.verify()?;
        if ack == Some(id) {
            marker.clear()?;
        } else {
            rows.push(View {
                id: id.into(),
                kind,
                phase: "review",
                bytes: 0,
                items: 0,
                sequence: 0,
            });
        }
    }
    Ok(rows)
}

/// 在首个暂存文件出现前落盘。保持 running，取消仍可生效，重启仅提示人工核对。
pub(crate) fn stage(kind: &'static str) -> Result<Option<String>, String> {
    let Some(job) = super::ACTIVE.with(|a| a.borrow().clone()) else {
        return Ok(None);
    };
    {
        let s = job.state.lock().map_err(|_| ERROR)?;
        if s.view.kind != kind {
            return Ok(None);
        }
        if s.view.phase != "running" || s.marker.is_some() {
            return Err(ERROR.into());
        }
    }
    let marker = Marker::prepare(&(job.dir)()?, kind, &job.id)?;
    let mut state = job.state.lock().map_err(|_| ERROR)?;
    if let Some(err) = state.stopped {
        drop(state);
        marker.clear()?;
        return Err(err.into());
    }
    state.marker = Some(marker);
    Ok(Some(job.id.clone()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn retired_marker_is_visible_while_a_duplicate_handle_is_still_open() {
        let (root, _) = super::super::tests::fixture();
        let id = "0123456789abcdef0123456789abcdef";
        let marker = Marker::prepare(&root.0, "pack", id).unwrap();
        let duplicate = marker._lease.try_clone().unwrap();
        assert!(review(&root.0, Some(id)).unwrap().is_empty());
        drop(marker);
        let rows = review(&root.0, None).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, id);
        drop(duplicate);
        assert!(review(&root.0, Some(id)).unwrap().is_empty());
    }

    #[test]
    fn marker_name_reuse_or_foreign_content_prevents_cleanup() {
        for replace in [true, false] {
            let (root, _) = super::super::tests::fixture();
            let id = "1234567890abcdef1234567890abcdef";
            let marker = Marker::prepare(&root.0, "pack", id).unwrap();
            let path = marker.path.clone();
            if replace {
                fs::rename(&path, path.with_extension("saved")).unwrap();
                fs::write(&path, b"").unwrap();
            } else {
                use std::io::Write;
                (&marker._lease).write_all(b"foreign").unwrap();
            }
            assert!(marker.clear().is_err());
            assert!(path.exists());
        }
    }
}

/// 只有确认临时文件未创建或已被本任务移除后，才撤销准备阶段的提示。
pub(crate) fn discard_stage() {
    let Some(job) = super::ACTIVE.with(|a| a.borrow().clone()) else {
        return;
    };
    let marker = {
        let Ok(mut state) = job.state.lock() else {
            return;
        };
        if state.view.kind != "copy" || !matches!(state.view.phase, "running" | "stopping") {
            return;
        }
        state.marker.take()
    };
    if marker.is_some_and(|m| m.clear().is_err()) {
        if let Ok(mut state) = job.state.lock() {
            state.view.phase = "review";
        }
    }
}
