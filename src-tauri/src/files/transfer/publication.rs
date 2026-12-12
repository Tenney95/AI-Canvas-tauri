//! 已授权暂存文件与目录的独占发布。禁止覆盖目标或向最终名逐块写入。

use std::{io, path::Path};

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Publication {
    /// 仅此分支仍需由调用方在完成必要的目录同步后清理暂存名。
    Linked,
    Renamed,
}

pub(crate) fn publish_file(staged: &Path, target: &Path) -> io::Result<Publication> {
    #[cfg(windows)]
    return rename_exclusive(staged, target).map(|_| Publication::Renamed);
    #[cfg(not(windows))]
    link_or_rename(
        || std::fs::hard_link(staged, target),
        || rename_exclusive(staged, target),
    )
}

#[cfg(not(windows))]
fn link_or_rename(
    link: impl FnOnce() -> io::Result<()>,
    rename: impl FnOnce() -> io::Result<()>,
) -> io::Result<Publication> {
    match link() {
        Ok(()) => Ok(Publication::Linked),
        Err(e)
            if matches!(
                e.kind(),
                io::ErrorKind::Unsupported
                    | io::ErrorKind::PermissionDenied
                    | io::ErrorKind::InvalidInput
                    | io::ErrorKind::TooManyLinks
            ) =>
        {
            rename().map(|_| Publication::Renamed)
        }
        Err(e) => Err(e),
    }
}

#[cfg(windows)]
pub(crate) fn rename_exclusive(staged: &Path, target: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows::{
        core::{HRESULT, PCWSTR},
        Win32::{
            Foundation::{ERROR_ALREADY_EXISTS, ERROR_FILE_EXISTS},
            Storage::FileSystem::{MoveFileExW, MOVEFILE_WRITE_THROUGH},
        },
    };
    let wide = |path: &Path| {
        let mut bytes: Vec<u16> = path.as_os_str().encode_wide().collect();
        if bytes.contains(&0) {
            return Err(io::ErrorKind::InvalidInput);
        }
        bytes.push(0);
        Ok(bytes)
    };
    let from = wide(staged)?;
    let to = wide(target)?;
    // 不启用 REPLACE_EXISTING 或 COPY_ALLOWED，跨卷与目标占用均停止。
    unsafe {
        MoveFileExW(
            PCWSTR(from.as_ptr()),
            PCWSTR(to.as_ptr()),
            MOVEFILE_WRITE_THROUGH,
        )
    }
    .map_err(|error| {
        let code = error.code();
        if code == HRESULT::from_win32(ERROR_ALREADY_EXISTS.0)
            || code == HRESULT::from_win32(ERROR_FILE_EXISTS.0)
        {
            io::ErrorKind::AlreadyExists.into()
        } else {
            io::Error::other(error.to_string())
        }
    })
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(crate) fn rename_exclusive(staged: &Path, target: &Path) -> io::Result<()> {
    use std::{
        ffi::CString,
        os::raw::{c_char, c_int, c_uint},
        os::unix::ffi::OsStrExt,
    };
    let from = CString::new(staged.as_os_str().as_bytes())?;
    let to = CString::new(target.as_os_str().as_bytes())?;
    #[cfg(target_os = "linux")]
    let status = {
        extern "C" {
            fn renameat2(
                old_dir: c_int,
                old: *const c_char,
                new_dir: c_int,
                new: *const c_char,
                flags: c_uint,
            ) -> c_int;
        }
        // Linux uapi/linux/fs.h: RENAME_NOREPLACE=1; uapi/linux/fcntl.h: AT_FDCWD=-100.
        unsafe { renameat2(-100, from.as_ptr(), -100, to.as_ptr(), 1) }
    };
    #[cfg(target_os = "macos")]
    let status = {
        extern "C" {
            fn renamex_np(old: *const c_char, new: *const c_char, flags: c_uint) -> c_int;
        }
        // Apple xnu/bsd/sys/stdio.h: RENAME_EXCL=0x00000004 (macOS 10.12+).
        unsafe { renamex_np(from.as_ptr(), to.as_ptr(), 4) }
    };
    if status == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
pub(crate) fn rename_exclusive(_: &Path, _: &Path) -> io::Result<()> {
    Err(io::ErrorKind::Unsupported.into())
}

#[cfg(all(test, not(windows)))]
mod tests {
    use super::*;
    use io::ErrorKind;

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn linkless_volume_publishes_the_same_file_and_rejects_a_late_collision() {
        use std::{fs, os::unix::fs::MetadataExt};
        let root = super::super::tests::test_directory("linkless");
        let staged = root.join("staged.part");
        let target = root.join("result");
        let publish = || {
            link_or_rename(
                || Err(ErrorKind::Unsupported.into()),
                || rename_exclusive(&staged, &target),
            )
        };
        fs::write(&staged, b"complete").unwrap();
        let inode = fs::metadata(&staged).unwrap().ino();
        assert_eq!(publish().unwrap(), Publication::Renamed);
        assert!(!staged.exists());
        assert_eq!(fs::metadata(&target).unwrap().ino(), inode);
        fs::write(&staged, b"another").unwrap();
        assert_eq!(publish().unwrap_err().kind(), ErrorKind::AlreadyExists);
        assert_eq!(fs::read(&target).unwrap(), b"complete");
        assert_eq!(fs::read(&staged).unwrap(), b"another");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn no_links_and_no_exclusive_rename_never_fall_back_to_writing_the_destination() {
        let result = link_or_rename(
            || Err(ErrorKind::Unsupported.into()),
            || Err(ErrorKind::Unsupported.into()),
        );
        assert_eq!(result.unwrap_err().kind(), ErrorKind::Unsupported);
    }

    #[test]
    fn occupied_or_failed_storage_does_not_start_a_second_publication() {
        for kind in [
            ErrorKind::AlreadyExists,
            ErrorKind::StorageFull,
            ErrorKind::Other,
        ] {
            let result = link_or_rename(|| Err(kind.into()), || panic!("must not retry"));
            assert_eq!(result.unwrap_err().kind(), kind);
        }
    }
}
