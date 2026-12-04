use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};

use serde::{de::DeserializeOwned, Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager, Runtime, Webview};

use crate::{
    path_policy::{authorize_path, ensure_trusted_caller, PathAccess},
    project_archive::{
        reauthorize_archive_path, unpack_archive_file, ProjectArchiveUnpackResult,
        MAX_PROJECT_ARCHIVE_BYTES,
    },
};

pub(crate) const DIRECTORY: &str = "AI Canvas NovelWriter";
const BINDINGS_LIMIT: usize = 128 * 1024;
const SIDECAR_LIMIT: usize = 4 * 1024;
const MAX_PENDING: usize = 64;
const IO_ERROR: &str = "无法访问本机 NovelWriter 同步目录";
const INVALID_REQUEST: &str = "NovelWriter 同步请求无效或已处理";
const UNLINKED: &str = "此作品未关联到请求中的 AI Canvas 项目";
const BAD_ARCHIVE: &str = "NovelWriter 同步包大小或 SHA-256 校验失败";
static SIDECAR_WRITE: Mutex<()> = Mutex::new(());

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct NovelWriterBinding {
    lineage_id: String,
    project_id: String,
    project_name: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    request_id: String,
    lineage_id: String,
    project_id: String,
    sha256: String,
    bytes: u64,
}

#[derive(Serialize)]
pub(crate) struct PendingRequest {
    #[serde(flatten)]
    request: Request,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<ReceiptStatus>,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ReceiptStatus {
    NeedsReview,
    Applied,
    NoChanges,
    Rejected,
    Cancelled,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Receipt {
    request_id: String,
    status: ReceiptStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
}

fn main_caller<R: Runtime>(webview: &Webview<R>) -> Result<(), String> {
    ensure_trusted_caller(webview)?;
    if webview.label() != "main" {
        return Err("仅主窗口可以处理 NovelWriter 同步".into());
    }
    Ok(())
}

fn invalid_data() -> io::Error {
    io::Error::from(io::ErrorKind::InvalidData)
}

fn valid_hash(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn valid_identity(value: &str) -> bool {
    (1..=128).contains(&value.len())
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

#[derive(Clone, Copy)]
enum EntryKind {
    Ancestor,
    Directory,
    Sidecar,
    Archive,
}

impl EntryKind {
    fn is_directory(self) -> bool {
        matches!(self, Self::Ancestor | Self::Directory)
    }

    fn is_private(self) -> bool {
        !matches!(self, Self::Ancestor)
    }
}

#[cfg(windows)]
fn open_checked(path: &Path, kind: EntryKind) -> io::Result<File> {
    use crate::plugin_delivery::windows_security::{verify_profile_file, CurrentUser};
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows::Win32::{
        Foundation::HANDLE,
        Storage::FileSystem::{
            GetFileInformationByHandle, GetFileType, BY_HANDLE_FILE_INFORMATION,
            FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS,
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_READ, FILE_READ_ATTRIBUTES,
            FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TYPE_DISK, READ_CONTROL,
        },
    };
    let directory = kind.is_directory();
    let share = match kind {
        EntryKind::Ancestor | EntryKind::Directory => FILE_SHARE_READ | FILE_SHARE_WRITE,
        EntryKind::Sidecar => FILE_SHARE_READ | FILE_SHARE_DELETE,
        EntryKind::Archive => FILE_SHARE_READ,
    };
    let access = if directory {
        FILE_READ_ATTRIBUTES.0 | if kind.is_private() { READ_CONTROL.0 } else { 0 }
    } else {
        FILE_GENERIC_READ.0
    };
    // Keep the checked path stable and a published archive read-only for the duration of decode.
    let file = OpenOptions::new()
        .access_mode(access)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0 | FILE_FLAG_BACKUP_SEMANTICS.0)
        .share_mode(share.0)
        .open(path)?;
    let handle = HANDLE(file.as_raw_handle());
    let mut attributes = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the handle stays live and `attributes` is the expected output buffer.
    unsafe { GetFileInformationByHandle(handle, &mut attributes) }.map_err(|_| invalid_data())?;
    if unsafe { GetFileType(handle) } != FILE_TYPE_DISK
        || (attributes.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY.0 != 0) != directory
        || attributes.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0
        || (!directory && attributes.nNumberOfLinks != 1)
    {
        return Err(invalid_data());
    }
    if kind.is_private() {
        let user = CurrentUser::read().map_err(|_| invalid_data())?;
        verify_profile_file(handle, &user).map_err(|_| invalid_data())?;
    }
    Ok(file)
}

#[cfg(unix)]
fn open_checked(path: &Path, kind: EntryKind) -> io::Result<File> {
    use std::os::unix::fs::MetadataExt;

    extern "C" {
        fn geteuid() -> u32;
    }

    let directory = kind.is_directory();
    let expected = fs::symlink_metadata(path)?;
    if (directory && !expected.is_dir()) || (!directory && !expected.is_file()) {
        return Err(invalid_data());
    }
    let file = File::open(path)?;
    let held = file.metadata()?;
    if held.dev() != expected.dev()
        || held.ino() != expected.ino()
        || (!directory && held.nlink() != 1)
        // SAFETY: geteuid reads the current effective user and takes no arguments.
        || (kind.is_private() && (held.uid() != unsafe { geteuid() } || held.mode() & 0o077 != 0))
    {
        return Err(invalid_data());
    }
    Ok(file)
}

fn ensure_directory(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    let created = {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new().mode(0o700).create(path)
    };
    #[cfg(windows)]
    let created = fs::create_dir(path);
    match created {
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Ok(()),
        result => result,
    }
}

struct Mailbox {
    root: PathBuf,
    _pins: Vec<File>,
}

impl Mailbox {
    fn open(base: &Path) -> io::Result<Self> {
        #[cfg(windows)]
        {
            use std::path::{Component, Prefix};
            if !matches!(base.components().next(), Some(Component::Prefix(prefix))
                if matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)))
            {
                return Err(invalid_data());
            }
        }
        if !base.is_absolute() {
            return Err(invalid_data());
        }
        let mut ancestors: Vec<_> = base.ancestors().filter(|path| path.is_absolute()).collect();
        ancestors.reverse();
        let mut pins = ancestors
            .into_iter()
            .map(|path| open_checked(path, EntryKind::Ancestor))
            .collect::<io::Result<Vec<_>>>()?;
        let root = base.join(DIRECTORY);
        ensure_directory(&root)?;
        pins.push(open_checked(&root, EntryKind::Directory)?);
        let deliveries = root.join("deliveries");
        ensure_directory(&deliveries)?;
        pins.push(open_checked(&deliveries, EntryKind::Directory)?);
        Ok(Self { root, _pins: pins })
    }

    fn request_directory(&self, id: &str) -> io::Result<(PathBuf, File)> {
        if !valid_hash(id) {
            return Err(invalid_data());
        }
        let path = self.root.join("deliveries").join(id);
        let handle = open_checked(&path, EntryKind::Directory)?;
        Ok((path, handle))
    }
}

fn read_json<T: DeserializeOwned>(path: &Path, limit: usize) -> io::Result<Option<T>> {
    let file = match open_checked(path, EntryKind::Sidecar) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > limit {
        return Err(invalid_data());
    }
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|_| invalid_data())
}

fn write_json<T: Serialize>(path: &Path, value: &T, limit: usize) -> io::Result<()> {
    let bytes = serde_json::to_vec(value).map_err(|_| invalid_data())?;
    if bytes.len() > limit {
        return Err(invalid_data());
    }
    let nonce = crate::secure_random::random_bytes::<8>().map_err(|_| invalid_data())?;
    let pending = path.with_extension(format!("{:016x}.tmp", u64::from_le_bytes(nonce)));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&pending)?;
    let written = file.write_all(&bytes).and_then(|()| file.sync_all());
    drop(file);
    let published = written.and_then(|()| fs::rename(&pending, path));
    if published.is_err() {
        let _ = fs::remove_file(pending);
    }
    published
}

fn read_request(directory: &Path, id: &str) -> io::Result<Request> {
    let request: Request =
        read_json(&directory.join("request.json"), SIDECAR_LIMIT)?.ok_or_else(invalid_data)?;
    if request.request_id != id
        || !valid_hash(&request.sha256)
        || !valid_identity(&request.lineage_id)
        || !valid_identity(&request.project_id)
        || !(1..=MAX_PROJECT_ARCHIVE_BYTES).contains(&request.bytes)
    {
        return Err(invalid_data());
    }
    Ok(request)
}

fn read_receipt(directory: &Path, id: &str) -> io::Result<Option<Receipt>> {
    let receipt: Option<Receipt> = read_json(&directory.join("receipt.json"), SIDECAR_LIMIT)?;
    if receipt
        .as_ref()
        .is_some_and(|receipt| receipt.request_id != id)
    {
        return Err(invalid_data());
    }
    Ok(receipt)
}

fn has_binding(mailbox: &Mailbox, request: &Request) -> io::Result<bool> {
    let bindings: Vec<NovelWriterBinding> =
        read_json(&mailbox.root.join("bindings.json"), BINDINGS_LIMIT)?.unwrap_or_default();
    let mut matching = bindings
        .iter()
        .filter(|binding| binding.lineage_id == request.lineage_id);
    Ok(matching
        .next()
        .is_some_and(|binding| binding.project_id == request.project_id)
        && matching.next().is_none())
}

fn verified_archive(directory: &Path, request: &Request) -> io::Result<File> {
    let mut file = open_checked(&directory.join("archive.aicanvas"), EntryKind::Archive)?;
    if file.metadata()?.len() != request.bytes {
        return Err(invalid_data());
    }
    let mut digest = Sha256::new();
    let mut buffer = vec![0; 128 * 1024];
    let mut bytes = 0;
    let mut reader = Read::by_ref(&mut file).take(request.bytes + 1);
    loop {
        let count = reader.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        digest.update(&buffer[..count]);
        bytes += count as u64;
    }
    if bytes != request.bytes || format!("{:x}", digest.finalize()) != request.sha256 {
        return Err(invalid_data());
    }
    file.seek(SeekFrom::Start(0))?;
    Ok(file)
}

fn mailbox_base<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    app.path().data_dir().map_err(|_| IO_ERROR.into())
}

#[tauri::command]
pub(crate) async fn novelwriter_sync_publish_bindings<R: Runtime>(
    webview: Webview<R>,
    app: AppHandle<R>,
    bindings: Vec<NovelWriterBinding>,
) -> Result<(), String> {
    main_caller(&webview)?;
    let base = mailbox_base(&app)?;
    if bindings.len() > 512
        || bindings.iter().any(|binding| {
            !valid_identity(&binding.lineage_id)
                || !valid_identity(&binding.project_id)
                || binding.project_name.len() > 512
        })
    {
        return Err("NovelWriter 关联清单无效".into());
    }
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        let _write = SIDECAR_WRITE.lock().map_err(|_| IO_ERROR)?;
        let mailbox = Mailbox::open(&base).map_err(|_| IO_ERROR)?;
        write_json(
            &mailbox.root.join("bindings.json"),
            &bindings,
            BINDINGS_LIMIT,
        )
        .map_err(|_| IO_ERROR.into())
    })
    .await
    .map_err(|_| IO_ERROR.to_string())?
}

#[tauri::command]
pub(crate) async fn novelwriter_sync_list<R: Runtime>(
    webview: Webview<R>,
    app: AppHandle<R>,
) -> Result<Vec<PendingRequest>, String> {
    main_caller(&webview)?;
    let base = mailbox_base(&app)?;
    tauri::async_runtime::spawn_blocking(move || -> Result<Vec<PendingRequest>, String> {
        let mailbox = Mailbox::open(&base).map_err(|_| IO_ERROR)?;
        let directories = fs::read_dir(mailbox.root.join("deliveries")).map_err(|_| IO_ERROR)?;
        let mut pending = Vec::new();
        for entry in directories.flatten() {
            let name = entry.file_name();
            let Some(id) = name.to_str() else { continue };
            let Ok((path, _pin)) = mailbox.request_directory(id) else {
                continue;
            };
            let Ok(receipt) = read_receipt(&path, id) else {
                continue;
            };
            let status = receipt.map(|receipt| receipt.status);
            if status.is_none() || status == Some(ReceiptStatus::NeedsReview) {
                let Ok(request) = read_request(&path, id) else {
                    continue;
                };
                pending.push(PendingRequest { request, status });
                if pending.len() == MAX_PENDING {
                    break;
                }
            }
        }
        Ok(pending)
    })
    .await
    .map_err(|_| IO_ERROR.to_string())?
}

#[tauri::command]
pub(crate) async fn novelwriter_sync_unpack<R: Runtime>(
    webview: Webview<R>,
    app: AppHandle<R>,
    request_id: String,
    assets_dir: String,
) -> Result<ProjectArchiveUnpackResult, String> {
    main_caller(&webview)?;
    let base = mailbox_base(&app)?;
    let target = authorize_path(&app, &assets_dir, PathAccess::Write)?;
    tauri::async_runtime::spawn_blocking(move || -> Result<ProjectArchiveUnpackResult, String> {
        let mailbox = Mailbox::open(&base).map_err(|_| IO_ERROR)?;
        let (path, _pin) = mailbox
            .request_directory(&request_id)
            .map_err(|_| INVALID_REQUEST)?;
        let request = read_request(&path, &request_id).map_err(|_| INVALID_REQUEST)?;
        if read_receipt(&path, &request_id)
            .map_err(|_| INVALID_REQUEST)?
            .is_some_and(|receipt| receipt.status != ReceiptStatus::NeedsReview)
        {
            return Err(INVALID_REQUEST.into());
        }
        if !has_binding(&mailbox, &request).map_err(|_| UNLINKED)? {
            return Err(UNLINKED.into());
        }
        let file = verified_archive(&path, &request).map_err(|_| BAD_ARCHIVE)?;
        if !has_binding(&mailbox, &request).map_err(|_| UNLINKED)? {
            return Err(UNLINKED.into());
        }
        reauthorize_archive_path(&app, &target, PathAccess::Write)?;
        unpack_archive_file(file, &target)
    })
    .await
    .map_err(|_| IO_ERROR.to_string())?
}

#[tauri::command]
pub(crate) async fn novelwriter_sync_respond<R: Runtime>(
    webview: Webview<R>,
    app: AppHandle<R>,
    request_id: String,
    status: ReceiptStatus,
    message: Option<String>,
) -> Result<(), String> {
    main_caller(&webview)?;
    let base = mailbox_base(&app)?;
    let message = message.map(|text| {
        text.chars()
            .scan(0, |bytes, ch| {
                *bytes += ch.len_utf8();
                (*bytes <= 512).then_some(ch)
            })
            .collect()
    });
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        let _write = SIDECAR_WRITE.lock().map_err(|_| IO_ERROR)?;
        let mailbox = Mailbox::open(&base).map_err(|_| IO_ERROR)?;
        let (path, _pin) = mailbox
            .request_directory(&request_id)
            .map_err(|_| INVALID_REQUEST)?;
        read_request(&path, &request_id).map_err(|_| INVALID_REQUEST)?;
        if let Some(previous) = read_receipt(&path, &request_id).map_err(|_| INVALID_REQUEST)? {
            if previous.status == status {
                return Ok(());
            }
            if previous.status != ReceiptStatus::NeedsReview {
                return Err(INVALID_REQUEST.into());
            }
        }
        let receipt = Receipt {
            request_id,
            status,
            message,
        };
        write_json(&path.join("receipt.json"), &receipt, SIDECAR_LIMIT).map_err(|_| IO_ERROR)?;
        if status != ReceiptStatus::NeedsReview {
            // Keep the receipt readable after restart without retaining another project archive.
            let _ = fs::remove_file(path.join("archive.aicanvas"));
        }
        Ok(())
    })
    .await
    .map_err(|_| IO_ERROR.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TestDirectory(PathBuf);

    impl TestDirectory {
        fn new() -> Self {
            let nonce = crate::secure_random::random_bytes::<8>().unwrap();
            #[cfg(windows)]
            let base = PathBuf::from(std::env::var_os("APPDATA").unwrap());
            #[cfg(unix)]
            let base = std::env::temp_dir();
            let base = crate::path_policy::canonicalize_simplified(&base).unwrap();
            let path = base.join(format!(
                "canvas-novelwriter-{:016x}",
                u64::from_le_bytes(nonce)
            ));
            ensure_directory(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn request() -> Request {
        Request {
            request_id: "b".repeat(64),
            lineage_id: "novelwriter-book1".into(),
            project_id: "p2_project".into(),
            sha256: "c".repeat(64),
            bytes: 21,
        }
    }

    #[test]
    fn request_descriptor_rejects_wrong_directory_id_and_oversize() {
        let directory = TestDirectory::new();
        let path = directory.0.join("request.json");
        let mut value = request();
        write_json(&path, &value, SIDECAR_LIMIT).unwrap();
        assert!(read_request(&directory.0, &value.request_id).is_ok());
        assert!(read_request(&directory.0, &"a".repeat(64)).is_err());
        value.bytes = MAX_PROJECT_ARCHIVE_BYTES + 1;
        write_json(&path, &value, SIDECAR_LIMIT).unwrap();
        assert!(read_request(&directory.0, &value.request_id).is_err());
    }

    #[test]
    fn only_a_unique_lineage_binding_authorizes_the_requested_target() {
        let directory = TestDirectory::new();
        let mailbox = Mailbox::open(&directory.0).unwrap();
        let request = request();
        let path = mailbox.root.join("bindings.json");
        let binding = |project_id: &str| NovelWriterBinding {
            lineage_id: request.lineage_id.clone(),
            project_id: project_id.into(),
            project_name: "Synced project".into(),
        };
        write_json(&path, &[binding("unrelated")], BINDINGS_LIMIT).unwrap();
        assert!(!has_binding(&mailbox, &request).unwrap());
        write_json(&path, &[binding(&request.project_id)], BINDINGS_LIMIT).unwrap();
        assert!(has_binding(&mailbox, &request).unwrap());
        write_json(
            &path,
            &[binding(&request.project_id), binding("unrelated")],
            BINDINGS_LIMIT,
        )
        .unwrap();
        assert!(!has_binding(&mailbox, &request).unwrap());
    }

    #[test]
    fn archive_digest_is_verified_on_the_file_that_will_be_unpacked() {
        let directory = TestDirectory::new();
        let archive = directory.0.join("archive.aicanvas");
        let content = "native archive test nonce";
        write_json(&archive, &content, SIDECAR_LIMIT).unwrap();
        let expected = serde_json::to_vec(content).unwrap();
        let mut request = request();
        request.bytes = expected.len() as u64;
        assert!(verified_archive(&directory.0, &request).is_err());
        request.sha256 = format!("{:x}", Sha256::digest(&expected));
        let mut file = verified_archive(&directory.0, &request).unwrap();
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes).unwrap();
        assert_eq!(bytes, expected);
        drop(file);
        fs::hard_link(archive, directory.0.join("second-link")).unwrap();
        assert!(verified_archive(&directory.0, &request).is_err());
    }
}
