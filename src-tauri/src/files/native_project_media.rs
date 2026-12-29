//! 新项目素材根的原生绑定。根目录来自已同步的用户设置，不接收 Renderer 路径。
use std::{collections::{HashMap, HashSet}, fs::{self, OpenOptions}, io::{Read, Write}, path::{Path, PathBuf}, sync::{Arc, Mutex, OnceLock, Weak}};
#[cfg(windows)]
use std::fs::File;
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{Manager, Runtime, Webview};
use crate::path_policy::{authorize_path, canonicalize_simplified, ensure_local_frontend_caller, ensure_trusted_caller, is_link_or_reparse as is_link, verified_user_storage_root, PathAccess};

const ERROR: &str = "新项目素材目录不可用或归属未能确认，原有文件已保留";
const RECYCLE_ERROR: &str = "项目素材目录未能确认已移入系统回收站";
const REGISTRY_DIR: &str = "native-project-media-roots";
const MAX_PROJECT_NAME_BYTES: usize = 160;
const MAX_RECYCLE_ASSET_ROOTS: usize = 4096;

/// 由主窗口的已核验联合目录提供；独立搜索窗口不能自行登记作品。
#[derive(Default)]
pub struct AssetSearchNativeRoots(Mutex<HashSet<String>>);

#[derive(Default)]
pub struct VideoEditorNativeRoot(Mutex<EditorBindings>);

#[derive(Default)]
struct EditorBindings {
    active: Option<VideoEditorLease>,
    pending: Option<std::sync::Arc<VideoEditorLease>>,
}

impl EditorBindings {
    fn revoke(&mut self, session: &str) {
        if self.active.as_ref().is_some_and(|lease| lease.session_id == session) { self.active = None; }
        if self.pending.as_ref().is_some_and(|lease| lease.session_id == session) { self.pending = None; }
    }

    fn finish(&mut self, request: &std::sync::Arc<VideoEditorLease>, checked: Result<String, String>) -> Result<(), String> {
        if !self.pending.as_ref().is_some_and(|pending| std::sync::Arc::ptr_eq(request, pending)) {
            return Err(ERROR.into());
        }
        self.pending = None;
        checked?;
        self.active = Some((**request).clone());
        Ok(())
    }
}

/// 来自既有目录设置同步。仅用于保护显式登记的素材引用，不授予文件权限。
#[derive(Default)]
pub struct NativeProjectRecycleRoots(Mutex<Option<Vec<PathBuf>>>);

pub(crate) fn sync_project_recycle_roots<R: Runtime>(app: &tauri::AppHandle<R>, directories: &[String], base: Option<&str>) {
    let state = app.try_state::<NativeProjectRecycleRoots>();
    let protected = state.as_ref().and_then(|state| state.0.lock().ok());
    // 核对及回收持有相同锁，防止素材根配置在两步之间生效。
    crate::path_policy::set_user_storage_root(app, base);
    if let Some(mut roots) = protected {
        *roots = (directories.len() <= MAX_RECYCLE_ASSET_ROOTS).then(|| directories.iter().map(|path| path.trim())
            .filter(|path| !path.is_empty() && Some(*path) != base.map(str::trim)).map(PathBuf::from).collect());
    }
}

#[derive(Clone)]
struct VideoEditorLease { project_id: String, canvas_id: String, session_id: String }

fn editor_root_allowed(label: &str, project_id: &str, canvas_id: &str, session_id: &str, lease: Option<&VideoEditorLease>) -> bool {
    label == "video-editor" && lease.is_some_and(|entry| entry.project_id == project_id
        && entry.canvas_id == canvas_id && entry.session_id == session_id)
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NativeMediaReference {
    relative_path: String,
    sha256: String,
    bytes: u64,
    mime_type: String,
}

fn media_format(mime: &str) -> Option<(&'static str, u64)> {
    const IMAGE: u64 = 32 * 1024 * 1024;
    const VIDEO: u64 = 64 * 1024 * 1024;
    match mime {
        "image/png" => Some(("png", IMAGE)), "image/jpeg" => Some(("jpg", IMAGE)),
        "image/webp" => Some(("webp", IMAGE)), "image/gif" => Some(("gif", IMAGE)),
        "image/svg+xml" => Some(("svg", IMAGE)),
        "video/mp4" => Some(("mp4", VIDEO)), "video/webm" => Some(("webm", VIDEO)),
        "video/quicktime" => Some(("mov", VIDEO)), "audio/mpeg" => Some(("mp3", IMAGE)),
        "audio/wav" => Some(("wav", IMAGE)), "audio/ogg" => Some(("ogg", IMAGE)),
        "audio/opus" => Some(("opus", IMAGE)), "audio/aac" => Some(("aac", IMAGE)),
        "audio/flac" => Some(("flac", IMAGE)), "audio/pcm" => Some(("pcm", IMAGE)),
        "application/json" => Some(("json", 256 * 1024)), _ => None,
    }
}

fn validate_media_reference(reference: &NativeMediaReference) -> Result<String, String> {
    let (extension, limit) = media_format(&reference.mime_type).ok_or(ERROR)?;
    if reference.sha256.len() != 64 || !reference.sha256.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        || reference.bytes == 0 || reference.bytes > limit { return Err(ERROR.into()); }
    let name = format!("{}.{extension}", reference.sha256);
    if reference.relative_path != format!("media/{name}") { return Err(ERROR.into()); }
    Ok(name)
}

#[cfg(any(windows, target_os = "macos", all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64"))))]
fn resume_media_staging_file(file: &mut fs::File, reference: &NativeMediaReference, data: &[u8],
    regular_metadata: impl Fn(&fs::File, u64) -> Result<fs::Metadata, String>) -> Result<(), String> {
    use std::io::{Seek, SeekFrom};
    let before = regular_metadata(file, reference.bytes)?;
    file.rewind().map_err(|_| ERROR)?;
    let mut reader = (&mut *file).take(reference.bytes + 1);
    let mut buffer = [0; 32 * 1024];
    let mut suffix = data;
    loop {
        match reader.read(&mut buffer) {
            Ok(0) => break,
            Ok(count) => suffix = suffix.strip_prefix(&buffer[..count]).ok_or(ERROR)?,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return Err(ERROR.into()),
        }
    }
    if (data.len() - suffix.len()) as u64 != before.len() || regular_metadata(file, reference.bytes)?.len() != before.len() {
        return Err(ERROR.into());
    }
    // 整段前缀都对得上才追加，原有的恢复文件不能截短或覆盖。
    file.seek(SeekFrom::Start(before.len())).map_err(|_| ERROR)?;
    file.write_all(suffix).and_then(|_| file.sync_all()).map_err(|_| ERROR)?;
    if regular_metadata(file, reference.bytes)?.len() != reference.bytes { return Err(ERROR.into()); }
    file.rewind().map_err(|_| ERROR.into())
}

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Binding {
    version: u8, project_id: String, folder: String, base_sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    creation_nonce: Option<String>,
}

fn valid_id(id: &str, prefix: &str) -> bool {
    let parts: Vec<_> = id.split('-').collect();
    parts.len() == 6 && parts[0] == prefix && [8, 4, 4, 4, 12].iter().zip(&parts[1..])
        .all(|(length, part)| part.len() == *length && part.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
        && parts[3].starts_with('4') && matches!(parts[4].as_bytes()[0], b'8' | b'9' | b'a' | b'b')
}

fn plain_dir(path: &Path) -> Result<(), String> {
    let info = fs::symlink_metadata(path).map_err(|_| ERROR)?;
    if is_link(&info) || !info.is_dir() { return Err(ERROR.into()); }
    Ok(())
}

fn plain_chain(path: &Path) -> Result<(), String> {
    for entry in path.ancestors().collect::<Vec<_>>().into_iter().rev().filter(|p| !p.as_os_str().is_empty()) {
        plain_dir(entry)?;
    }
    Ok(())
}

fn directory(path: &Path) -> Result<(), String> {
    match fs::create_dir(path) {
        Ok(()) => {},
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {},
        Err(_) => return Err(ERROR.into()),
    }
    plain_dir(path)
}

fn private_directory(path: &Path) -> Result<(), String> {
    let builder = fs::DirBuilder::new();
    #[cfg(unix)]
    let mut builder = builder;
    #[cfg(unix)]
    { use std::os::unix::fs::DirBuilderExt; builder.mode(0o700); }
    match builder.create(path) {
        Ok(()) => {},
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {},
        Err(_) => return Err(ERROR.into()),
    }
    plain_dir(path)
}

fn base_hash(path: &Path) -> Result<String, String> {
    let text = path.to_str().ok_or(ERROR)?.replace('\\', "/");
    let canonical = if cfg!(windows) { text.to_lowercase() } else { text };
    Ok(format!("{:x}", Sha256::digest(canonical.as_bytes())))
}

fn read_binding(path: &Path) -> Result<Option<Binding>, String> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(value) => value,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(ERROR.into()),
    };
    if is_link(&metadata) || !metadata.is_file() || metadata.len() > 4096 { return Err(ERROR.into()); }
    let mut options = OpenOptions::new(); options.read(true);
    #[cfg(windows)]
    { use std::os::windows::fs::OpenOptionsExt; options.custom_flags(0x00200000).share_mode(1); }
    let file = options.open(path).map_err(|_| ERROR)?;
    let opened = file.metadata().map_err(|_| ERROR)?;
    if is_link(&opened) || !opened.is_file() || opened.len() != metadata.len() { return Err(ERROR.into()); }
    let mut bytes = Vec::new(); (&file).take(4097).read_to_end(&mut bytes).map_err(|_| ERROR)?;
    if bytes.len() > 4096 || bytes.len() as u64 != opened.len() || file.metadata().map_err(|_| ERROR)?.len() != opened.len() { return Err(ERROR.into()); }
    serde_json::from_slice(&bytes).map(Some).map_err(|_| ERROR.into())
}

fn write_binding(path: &Path, binding: &Binding) -> Result<(), String> {
    let bytes = serde_json::to_vec(binding).map_err(|_| ERROR)?;
    let mut options = OpenOptions::new(); options.create_new(true).write(true);
    #[cfg(windows)]
    { use std::os::windows::fs::OpenOptionsExt; options.custom_flags(0x00200000 | 0x80000000).share_mode(0); }
    #[cfg(unix)]
    { use std::os::unix::fs::OpenOptionsExt; options.mode(0o600); }
    let mut file = options.open(path).map_err(|_| ERROR)?;
    file.write_all(&bytes).and_then(|_| file.sync_all()).map_err(|_| ERROR)?;
    Ok(())
}

fn matches_binding(binding: &Binding, project_id: &str, folder: &str, expected_hash: &str) -> bool {
    binding.version == 1 && binding.project_id == project_id && binding.folder == folder && binding.base_sha256 == expected_hash
        && binding.creation_nonce.is_none()
}

fn reserved_device_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or("").trim_end().to_ascii_uppercase();
    matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
        || ["COM", "LPT"].iter().any(|&prefix| stem.strip_prefix(prefix).is_some_and(|suffix|
            matches!(suffix, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³")))
}

/// 名称只是显示片段，不是路径；截断按 UTF-8 字符边界，跨平台保留设备名也不能成为目录。
fn sanitize_project_name(name: &str) -> String {
    let mut cleaned: String = name.chars().filter(|ch| !ch.is_control()).map(|ch|
        if "<>:\"|?*/\\".contains(ch) { '_' } else { ch }).collect();
    cleaned = cleaned.trim_matches(|ch: char| ch == '.' || ch.is_whitespace()).to_owned();
    if reserved_device_name(&cleaned) { cleaned.insert(0, '_'); }
    let mut end = cleaned.len().min(MAX_PROJECT_NAME_BYTES);
    while !cleaned.is_char_boundary(end) { end -= 1; }
    cleaned.truncate(end);
    let mut cleaned = cleaned.trim_end_matches(|ch: char| ch == '.' || ch.is_whitespace()).to_owned();
    // 截断后去掉尾部空白也可能形成设备名，结果必须仍满足自身校验。
    if reserved_device_name(&cleaned) {
        cleaned.insert(0, '_');
        while cleaned.len() > MAX_PROJECT_NAME_BYTES { let _ = cleaned.pop(); }
        cleaned = cleaned.trim_end_matches(|ch: char| ch == '.' || ch.is_whitespace()).to_owned();
    }
    if cleaned.is_empty() { "project".into() } else { cleaned }
}

fn named_folder(project_id: &str, project_name: &str) -> String {
    format!("{}-{}", sanitize_project_name(project_name), &project_id[3..11])
}

fn valid_binding(binding: &Binding, project_id: &str, expected_hash: &str) -> bool {
    if !valid_id(project_id, "p2") { return false; }
    if binding.version == 1 { return matches_binding(binding, project_id, &format!("project-{project_id}"), expected_hash); }
    if binding.version != 2 || binding.project_id != project_id || binding.base_sha256 != expected_hash
        || !binding.creation_nonce.as_ref().is_some_and(|nonce| nonce.len() == 64
            && nonce.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))) { return false; }
    let suffix = format!("-{}", &project_id[3..11]);
    let Some(name) = binding.folder.strip_suffix(&suffix) else { return false; };
    let mut components = Path::new(&binding.folder).components();
    !name.is_empty() && name.len() <= MAX_PROJECT_NAME_BYTES && sanitize_project_name(name) == name
        && matches!(components.next(), Some(std::path::Component::Normal(_))) && components.next().is_none()
}

fn read_creation_intent(lock: &fs::File) -> Result<Option<Binding>, String> {
    let length = lock.metadata().map_err(|_| ERROR)?.len();
    if length == 0 { return Ok(None); }
    if length > 4096 { return Err(ERROR.into()); }
    let mut bytes = Vec::new();
    lock.take(4097).read_to_end(&mut bytes).map_err(|_| ERROR)?;
    if bytes.len() as u64 != length || lock.metadata().map_err(|_| ERROR)?.len() != length { return Err(ERROR.into()); }
    serde_json::from_slice(&bytes).map(Some).map_err(|_| ERROR.into())
}

/// 自动保存和分组同步会并行查询同一作品。常规请求先在进程内排队，
/// 避免争抢非阻塞的归属锁。只共享锁，不缓存路径或校验结果。
fn binding_gate(registry: &Path, project_id: &str) -> Result<Arc<Mutex<()>>, String> {
    type Gates = HashMap<(PathBuf, String), Weak<Mutex<()>>>;
    static GATES: OnceLock<Mutex<Gates>> = OnceLock::new();
    let mut gates = GATES.get_or_init(Mutex::default).lock().map_err(|_| ERROR)?;
    let key = (registry.to_owned(), project_id.to_owned());
    if let Some(gate) = gates.get(&key).and_then(Weak::upgrade) {
        return Ok(gate);
    }
    gates.retain(|_, gate| gate.strong_count() > 0);
    let gate = Arc::new(Mutex::new(()));
    gates.insert(key, Arc::downgrade(&gate));
    Ok(gate)
}

/// 根来自原生配置；已有绑定的目录不可随显示名改变，未知目录不会被接管。
fn bind_root(base: &Path, registry: &Path, project_id: &str, create: bool, project_name: Option<&str>) -> Result<PathBuf, String> {
    let gate = binding_gate(registry, project_id)?;
    let _guard = gate.lock().map_err(|_| ERROR)?;
    with_bound_root(base, registry, project_id, create, project_name, Ok)
}

fn with_bound_root<T>(base: &Path, registry: &Path, project_id: &str, create: bool, project_name: Option<&str>,
    use_root: impl FnOnce(PathBuf) -> Result<T, String>) -> Result<T, String> {
    if !valid_id(project_id, "p2") { return Err(ERROR.into()); }
    plain_chain(base)?; plain_chain(registry)?;
    let marker = registry.join(format!("{project_id}.json"));
    let lock_path = registry.join(format!("{project_id}.lock"));
    if let Ok(metadata) = fs::symlink_metadata(&lock_path) {
        if is_link(&metadata) || !metadata.is_file() { return Err(ERROR.into()); }
    }
    let mut lock_options = OpenOptions::new(); lock_options.create(create).read(true).write(true).truncate(false);
    #[cfg(windows)]
    { use std::os::windows::fs::OpenOptionsExt; lock_options.custom_flags(0x00200000).share_mode(0); }
    #[cfg(unix)]
    { use std::os::unix::fs::OpenOptionsExt; lock_options.mode(0o600); }
    let lock = lock_options.open(&lock_path).map_err(|_| ERROR)?;
    let metadata = lock.metadata().map_err(|_| ERROR)?;
    if is_link(&metadata) || !metadata.is_file() { return Err(ERROR.into()); }
    FileExt::try_lock_exclusive(&lock).map_err(|_| ERROR)?;
    let expected_hash = base_hash(base)?;
    let target = match read_binding(&marker)? {
        Some(binding) => {
            if !valid_binding(&binding, project_id, &expected_hash) { return Err(ERROR.into()); }
            let target = base.join(&binding.folder);
            plain_dir(&target)?;
            if read_binding(&target.join(".ai-canvas-native-project.json"))?.as_ref() != Some(&binding) { return Err(ERROR.into()); }
            target
        },
        None if create => {
            // 锁文件保存首次名称；重启只能续建这个目标，部分写失败不能换名称绕过现场。
            let intent = read_creation_intent(&lock)?;
            let resuming = intent.is_some();
            let binding = match intent {
                Some(binding) => binding,
                None => Binding {
                    version: if project_name.is_some() { 2 } else { 1 }, project_id: project_id.into(),
                    folder: project_name.map(|name| named_folder(project_id, name)).unwrap_or_else(|| format!("project-{project_id}")),
                    base_sha256: expected_hash.clone(),
                    creation_nonce: if project_name.is_some() {
                        Some(crate::comfyui::media_source::new_id().map_err(|_| ERROR)?)
                    } else { None },
                },
            };
            if !valid_binding(&binding, project_id, &expected_hash) { return Err(ERROR.into()); }
            let target = base.join(&binding.folder);
            let root_marker = target.join(".ai-canvas-native-project.json");
            if binding.version == 2 {
                // 仅检查已知旧候选，不扫描目录，也不把残留 UUID 根旁的新目录当作恢复。
                match fs::symlink_metadata(base.join(format!("project-{project_id}"))) {
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {},
                    _ => return Err(ERROR.into()),
                }
            }
            let target_exists = match fs::symlink_metadata(&target) {
                Ok(_) => true,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
                Err(_) => return Err(ERROR.into()),
            };
            // v1 没有不可预测创建身份，已有目标仍按原规则拒绝；v2 三份凭据必须同 nonce。
            if target_exists {
                if !resuming || binding.version != 2 { return Err(ERROR.into()); }
                plain_dir(&target)?;
                if read_binding(&root_marker)?.as_ref() != Some(&binding) { return Err(ERROR.into()); }
            } else {
                if !resuming {
                    let bytes = serde_json::to_vec(&binding).map_err(|_| ERROR)?;
                    (&lock).write_all(&bytes).and_then(|_| lock.sync_all()).map_err(|_| ERROR)?;
                }
                fs::create_dir(&target).map_err(|_| ERROR)?;
                plain_dir(&target)?;
                write_binding(&root_marker, &binding)?;
            }
            write_binding(&marker, &binding)?;
            let verified = read_binding(&marker)?.ok_or(ERROR)?;
            if verified != binding || read_binding(&root_marker)?.as_ref() != Some(&binding) { return Err(ERROR.into()); }
            target
        },
        None => return Err(ERROR.into()),
    };
    plain_chain(&target)?;
    // 调用方可在原生归属锁尚未释放时使用已核对的根。
    use_root(target)
}

fn media_base<R: Runtime>(app: &tauri::AppHandle<R>, create: bool) -> Result<PathBuf, String> {
    let base = if let Some(root) = verified_user_storage_root(app)? { root }
    else {
        let app_data = app.path().app_data_dir().map_err(|_| ERROR)?;
        plain_chain(&app_data)?;
        let root = app_data.join("data");
        if create { directory(&root)?; } else { plain_dir(&root)?; }
        root
    };
    plain_chain(&base)?;
    authorize_path(app, base.to_str().ok_or(ERROR)?, PathAccess::Write).map_err(|_| ERROR.into())
}

fn root_caller_allowed(label: &str, create: bool, allow_search: bool) -> bool {
    label == "main" || allow_search && !create && matches!(label, "asset-search" | "video-editor")
}

fn search_root_allowed(label: &str, project_id: &str, allowed: &HashSet<String>) -> bool {
    label == "asset-search" && valid_id(project_id, "p2") && allowed.contains(project_id)
}

fn media_root<R: Runtime>(webview: &Webview<R>, project_id: &str, create: bool, allow_search: bool, project_name: Option<&str>) -> Result<String, String> {
    if !root_caller_allowed(webview.label(), create, allow_search) { return Err(ERROR.into()); }
    if webview.label() == "video-editor" { ensure_local_frontend_caller(webview).map_err(|_| ERROR)?; }
    else { ensure_trusted_caller(webview).map_err(|_| ERROR)?; }
    let app = webview.app_handle();
    // 已登记的任意位置自包含项目（含导入自选目录预先创建的 FolderV1 根）按原位目录直接解析，绝不强绑全局 baseDataDir。
    if let Some(registered_root) =
        crate::project_store::registry::resolve_registered_project_root(app, project_id)
            .map_err(|_| ERROR)?
    {
        let authorized = authorize_path(
            app,
            registered_root.to_str().ok_or(ERROR)?,
            PathAccess::Write,
        )
        .map_err(|_| ERROR)?;
        if authorized != registered_root {
            return Err(ERROR.into());
        }
        return authorized.to_str().map(str::to_owned).ok_or_else(|| ERROR.into());
    }
    let base = media_base(app, create)?;
    let private = crate::project_model_safety::private_root(app)?;
    if create { private_directory(&private)?; }
    plain_chain(&private)?;
    let registry = private.join(REGISTRY_DIR);
    if create { private_directory(&registry)?; }
    plain_chain(&registry)?;
    let target = bind_root(&base, &registry, project_id, create, project_name)?;
    // 配置可能在准备期间改变，不能把旧根当成当前授权。
    if media_base(app, false)? != base { return Err(ERROR.into()); }
    let authorized = authorize_path(app, target.to_str().ok_or(ERROR)?, PathAccess::Write).map_err(|_| ERROR)?;
    if authorized.parent() != Some(base.as_path()) { return Err(ERROR.into()); }
    authorized.to_str().map(str::to_owned).ok_or_else(|| ERROR.into())
}

#[tauri::command]
pub async fn claim_native_project_media_root<R: Runtime>(webview: Webview<R>, project_id: String, project_name: Option<String>) -> Result<String, String> {
    ensure_trusted_caller(&webview).map_err(|_| ERROR)?;
    crate::io_queue::NATIVE_WRITE.run(ERROR, move || {
        media_root(&webview, &project_id, true, false, project_name.as_deref())
    }).await
}

/// 可重新选择已有绑定的物理根。预检先核验新目录安全边界，再核对未升级旧项目的原生登记与原目录标记。
#[tauri::command]
pub async fn verify_native_project_storage_root<R: Runtime>(webview: Webview<R>, base_data_dir: Option<String>, project_ids: Vec<String>) -> Result<(), String> {
    ensure_trusted_caller(&webview).map_err(|_| ERROR)?;
    if webview.label() != "main" || project_ids.len() > 200_000 { return Err(ERROR.into()); }
    crate::io_queue::READ.tracked(webview.app_handle().clone(), "scan", None, ERROR, move || {
        ensure_trusted_caller(&webview).map_err(|_| ERROR)?;
        let app = webview.app_handle();
        let trimmed_base = base_data_dir.as_deref().map(str::trim).filter(|value| !value.is_empty());
        // 只要用户显式选择了自定义保存根目录，即便当前尚无项目也先按目录工程安全规则校验，
        // 避免将系统保留目录、磁盘根目录、安装目录或符号链接保存进配置导致后续新建必败。
        let validated_custom_base = match trimmed_base {
            Some(path) => Some(
                crate::project_store::registry::validate_project_directory(app, Path::new(path))
                    .map_err(|error| error.message)?,
            ),
            None => None,
        };
        if project_ids.is_empty() { return Ok(()); }
        // 已升级为任意位置自包含文件夹的项目不绑定全局 baseDataDir，变更默认保存根时直接跳过。
        let legacy_ids: Vec<String> = project_ids
            .into_iter()
            .filter(|id| {
                !matches!(
                    crate::project_store::registry::get_registered_entry(app, id),
                    Ok(Some(entry))
                        if entry.storage_format
                            == crate::project_store::registry::ProjectStorageFormat::FolderV1
                )
            })
            .collect();
        if legacy_ids.is_empty() { return Ok(()); }
        let base = match validated_custom_base {
            Some(resolved) => resolved,
            None => {
                let default_base = app.path().app_data_dir().map_err(|_| ERROR)?.join("data");
                plain_chain(&default_base)?;
                canonicalize_simplified(&default_base).map_err(|_| ERROR)?
            }
        };
        plain_chain(&base)?;
        let registry = crate::project_model_safety::private_root(app)?.join(REGISTRY_DIR);
        plain_chain(&registry)?;
        let mut blocked_count = 0usize;
        for id in legacy_ids {
            crate::file_job::checkpoint(0, 1)?;
            if bind_root(&base, &registry, &id, false, None).is_err() {
                blocked_count += 1;
            }
        }
        if blocked_count > 0 {
            return Err(format!(
                "仍有 {blocked_count} 个旧版项目绑定在原目录，无法直接切换。请先使用下方「一键全部落盘」或「选择新目录并迁出升级」"
            ));
        }
        Ok(())
    }).await
}

pub(crate) enum LegacyMediaRootLookup {
    /// 旧项目在原生登记表中无素材目录绑定记录。
    Unbound,
    /// 旧项目已登记在当前旧根目录下的真实素材目录。
    Bound(PathBuf),
}

/// 仅供 `project_store` 安全迁出升级调用：只读解析旧项目素材目录，不修改或删除原目录。
pub(crate) fn inspect_legacy_project_media_root<R: Runtime>(
    webview: &Webview<R>,
    project_id: &str,
) -> Result<LegacyMediaRootLookup, String> {
    ensure_trusted_caller(webview).map_err(|_| ERROR)?;
    if webview.label() != "main" || !valid_id(project_id, "p2") {
        return Err(ERROR.into());
    }
    let app = webview.app_handle();
    let private = crate::project_model_safety::private_root(app)?;
    plain_chain(&private)?;
    let registry = private.join(REGISTRY_DIR);
    if matches!(fs::symlink_metadata(&registry), Err(error) if error.kind() == std::io::ErrorKind::NotFound) {
        return Ok(LegacyMediaRootLookup::Unbound);
    }
    plain_chain(&registry)?;
    let marker = registry.join(format!("{project_id}.json"));
    if matches!(fs::symlink_metadata(&marker), Err(error) if error.kind() == std::io::ErrorKind::NotFound) {
        return Ok(LegacyMediaRootLookup::Unbound);
    }
    let base = media_base(app, false)?;
    let target = bind_root(&base, &registry, project_id, false, None)?;
    if media_base(app, false)? != base {
        return Err(ERROR.into());
    }
    Ok(LegacyMediaRootLookup::Bound(target))
}

pub(crate) fn resolve_native_project_media_root<R: Runtime>(webview: Webview<R>, project_id: String) -> Result<String, String> {
    media_root(&webview, &project_id, false, false, None)
}

#[cfg(target_os = "macos")]
pub(crate) fn resolve_project_media_import_root<R: Runtime>(webview: &Webview<R>, owner_id: &str, raw: &str) -> Result<PathBuf, String> {
    let app = webview.app_handle();
    let target = crate::path_policy::authorize_existing_plain_directory(app, raw)?;
    if owner_id.starts_with("p2-") {
        if target != PathBuf::from(media_root(webview, owner_id, false, false, None)?) { return Err(ERROR.into()); }
        return Ok(target);
    }
    if target.parent() != Some(media_base(app, false)?.as_path()) { return Err(ERROR.into()); }
    if !matches!(fs::symlink_metadata(target.join(".ai-canvas-native-project.json")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound)
        || !matches!(fs::symlink_metadata(target.join("project.aicproj")),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound)
    {
        return Err(ERROR.into());
    }
    Ok(target)
}

#[cfg(target_os = "macos")]
pub(crate) use unix_io::publish_project_media_stream;

fn check_recycle_root(target: &Path, authorized: &Path, expected_path: &str) -> Result<(), String> {
    if target != authorized || target.to_str() != Some(expected_path) { return Err(ERROR.into()); }
    plain_chain(target)
}

fn recycle_roots_overlap(left: &Path, right: &Path) -> bool {
    #[cfg(windows)]
    let (left, right) = (PathBuf::from(left.to_string_lossy().to_lowercase()), PathBuf::from(right.to_string_lossy().to_lowercase()));
    left.starts_with(&right) || right.starts_with(&left)
}

fn check_protected_recycle_roots(target: &Path, protected_roots: &[PathBuf]) -> Result<(), String> {
    for path in protected_roots {
        if !path.is_absolute() { return Err(ERROR.into()); }
        // 再解析一次，避免目录登记之后新增或改指的文件夹链接绕过保护。
        let resolved = canonicalize_simplified(path).map_err(|_| ERROR)?;
        if recycle_roots_overlap(target, &resolved) { return Err("项目目录仍被资源库引用，原有文件已保留".into()); }
    }
    Ok(())
}

/// 实际回收前仍须使用主窗口、当前储存根及同一份原生目录登记。
pub(crate) fn recycle_native_project_media_root<R: Runtime>(webview: &Webview<R>, project_id: &str, expected_path: &str) -> Result<(), String> {
    if !root_caller_allowed(webview.label(), false, false) { return Err(ERROR.into()); }
    ensure_trusted_caller(webview).map_err(|_| ERROR)?;
    let app = webview.app_handle();
    if let Some(target) =
        crate::project_store::registry::resolve_registered_project_root(app, project_id)
            .map_err(|_| ERROR)?
    {
        if let Some(store_state) = app.try_state::<crate::project_store::ProjectStoreState>() {
            let _ = store_state.sessions.close_project(Some(project_id));
        }
        let roots = app.try_state::<NativeProjectRecycleRoots>().ok_or(ERROR)?;
        let protected = roots.0.lock().map_err(|_| ERROR)?;
        crate::file_job::commit_after(|| {
            ensure_trusted_caller(webview).map_err(|_| ERROR)?;
            check_protected_recycle_roots(&target, protected.as_deref().ok_or(ERROR)?)?;
            if crate::project_store::registry::resolve_registered_project_root(app, project_id)
                .map_err(|_| ERROR)?
                .as_ref()
                != Some(&target)
            {
                return Err(ERROR.into());
            }
            let authorized = authorize_path(app, expected_path, PathAccess::Write).map_err(|_| ERROR)?;
            check_recycle_root(&target, &authorized, expected_path)?;
            Ok(())
        })?;
        move_owned_root_to_recycle_bin(&target)?;
        return match fs::symlink_metadata(&target) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let _ = crate::project_store::registry::unregister_project(app, project_id);
                Ok(())
            }
            _ => Err(RECYCLE_ERROR.into()),
        };
    }
    let base = media_base(app, false)?;
    let registry = crate::project_model_safety::private_root(app)?.join(REGISTRY_DIR);
    with_bound_root(&base, &registry, project_id, false, None, |target| {
        let roots = app.try_state::<NativeProjectRecycleRoots>().ok_or(ERROR)?;
        let protected = roots.0.lock().map_err(|_| ERROR)?;
        crate::file_job::commit_after(|| {
            ensure_trusted_caller(webview).map_err(|_| ERROR)?;
            check_protected_recycle_roots(&target, protected.as_deref().ok_or(ERROR)?)?;
            if media_base(app, false)? != base || target.parent() != Some(base.as_path()) { return Err(ERROR.into()); }
            let authorized = authorize_path(app, expected_path, PathAccess::Write).map_err(|_| ERROR)?;
            check_recycle_root(&target, &authorized, expected_path)?;
            Ok(())
        })?;
        move_owned_root_to_recycle_bin(&target)?;
        match fs::symlink_metadata(&target) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            _ => Err(RECYCLE_ERROR.into()),
        }
    })
}

#[cfg(windows)]
fn move_owned_root_to_recycle_bin(target: &Path) -> Result<(), String> {
    use std::{os::windows::ffi::OsStrExt, path::{Component, Prefix}};
    use windows::{core::PCWSTR, Win32::{
        Foundation::RPC_E_CHANGED_MODE,
        System::Com::{CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_APARTMENTTHREADED},
        UI::Shell::{FileOperation, IFileOperation, IShellItem, SHCreateItemFromParsingName,
            FOF_NOERRORUI, FOF_SILENT, FOFX_EARLYFAILURE, FOFX_RECYCLEONDELETE},
    }};
    if !matches!(target.components().next(), Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::Disk(_))) {
        return Err(RECYCLE_ERROR.into());
    }
    let wide: Vec<u16> = target.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    // 仅在本次初始化成功时平衡 COM 引用，已经初始化的异线程模型保持原状。
    let initialized = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
    if initialized.is_err() && initialized != RPC_E_CHANGED_MODE { return Err(RECYCLE_ERROR.into()); }
    // FOFX_RECYCLEONDELETE 要求回收；不给 Shell 确认永久删除，也不作永久删除兜底。
    let aborted = (|| -> windows::core::Result<bool> {
        // SAFETY: COM 已初始化，wide 在 Shell 解析路径期间保持有效且以 NUL 结尾。
        unsafe {
            let operation: IFileOperation = CoCreateInstance(&FileOperation, None, CLSCTX_ALL)?;
            operation.SetOperationFlags(FOFX_RECYCLEONDELETE | FOFX_EARLYFAILURE | FOF_NOERRORUI | FOF_SILENT)?;
            let item: IShellItem = SHCreateItemFromParsingName(PCWSTR(wide.as_ptr()), None)?;
            operation.DeleteItem(&item, None)?;
            operation.PerformOperations()?;
            Ok(operation.GetAnyOperationsAborted()?.as_bool())
        }
    })();
    if initialized.is_ok() { unsafe { CoUninitialize() }; }
    if matches!(aborted, Ok(false)) { Ok(()) } else { Err(RECYCLE_ERROR.into()) }
}

#[cfg(not(windows))]
fn move_owned_root_to_recycle_bin(target: &Path) -> Result<(), String> {
    trash::delete(target).map_err(|_| RECYCLE_ERROR.into())
}

#[tauri::command]
pub fn sync_native_asset_search_roots<R: Runtime>(webview: Webview<R>, project_ids: Vec<String>) -> Result<(), String> {
    if webview.label() != "main" { return Err(ERROR.into()); }
    ensure_trusted_caller(&webview).map_err(|_| ERROR)?;
    let state = webview.app_handle().state::<AssetSearchNativeRoots>();
    let mut allowed = state.0.lock().map_err(|_| ERROR)?;
    if project_ids.len() > 200_000 || project_ids.iter().any(|id| !valid_id(id, "p2")) { allowed.clear(); return Err(ERROR.into()); }
    *allowed = project_ids.into_iter().collect();
    Ok(())
}

// 只在只读查询的后台通道执行。配置变更不能让过期查询返回旧根。
fn query_storage<R: Runtime, T>(
    webview: &Webview<R>,
    query: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    let app = webview.app_handle();
    let before = verified_user_storage_root(app)?;
    if let Some(root) = &before {
        crate::storage_probe::check(root)?;
    }
    if verified_user_storage_root(app)? != before { return Err(ERROR.into()); }
    let value = query()?;
    if verified_user_storage_root(app)? != before { return Err(ERROR.into()); }
    Ok(value)
}

fn query_project_storage<R: Runtime, T>(
    webview: &Webview<R>,
    project_id: &str,
    query: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    let app = webview.app_handle();
    if let Ok(Some(entry)) = crate::project_store::registry::get_registered_entry(app, project_id) {
        crate::storage_probe::check(Path::new(&entry.root_path))?;
        return query();
    }
    query_storage(webview, query)
}

#[tauri::command]
pub async fn resolve_asset_search_native_project_root<R: Runtime>(webview: Webview<R>, project_id: String) -> Result<String, String> {
    ensure_trusted_caller(&webview).map_err(|_| ERROR)?;
    crate::io_queue::ROOT_PROBE.probe(ERROR, move || {
        ensure_trusted_caller(&webview).map_err(|_| ERROR)?;
        let state = webview.app_handle().state::<AssetSearchNativeRoots>();
        let check = || {
            let allowed = state.0.lock().map_err(|_| ERROR)?;
            search_root_allowed(webview.label(), &project_id, &allowed).then_some(()).ok_or(ERROR)
        };
        check()?;
        let root = query_project_storage(&webview, &project_id, || media_root(&webview, &project_id, false, true, None))?;
        check()?;
        Ok(root)
    }).await
}

/// 只接受主窗口为已核验画布创建的会话；替换会撤销旧会话。
#[tauri::command]
pub async fn bind_video_editor_native_root<R: Runtime>(webview: Webview<R>, project_id: String, canvas_id: String, session_id: String) -> Result<(), String> {
    if webview.label() != "main" || !valid_id(&project_id, "p2") || !valid_id(&canvas_id, "c2")
        || session_id.len() != 36 || !session_id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') { return Err(ERROR.into()); }
    ensure_trusted_caller(&webview).map_err(|_| ERROR)?;
    let state = webview.app_handle().state::<VideoEditorNativeRoot>();
    let pending = std::sync::Arc::new(VideoEditorLease { project_id: project_id.clone(), canvas_id, session_id });
    state.0.lock().map_err(|_| ERROR)?.pending = Some(pending.clone());
    let caller = webview.clone();
    let checked = crate::io_queue::ROOT_PROBE.probe(ERROR, move || query_project_storage(&caller, &project_id, || media_root(&caller, &project_id, false, false, None))).await;
    let mut bindings = state.0.lock().map_err(|_| ERROR)?;
    bindings.finish(&pending, checked)
}

#[tauri::command]
pub fn revoke_video_editor_native_root<R: Runtime>(webview: Webview<R>, session_id: String) -> Result<(), String> {
    if webview.label() != "main" { return Err(ERROR.into()); }
    ensure_trusted_caller(&webview).map_err(|_| ERROR)?;
    let state = webview.app_handle().state::<VideoEditorNativeRoot>();
    state.0.lock().map_err(|_| ERROR)?.revoke(&session_id);
    Ok(())
}

#[tauri::command]
pub async fn resolve_video_editor_native_root<R: Runtime>(webview: Webview<R>, project_id: String, canvas_id: String, session_id: String) -> Result<String, String> {
    ensure_local_frontend_caller(&webview).map_err(|_| ERROR)?;
    crate::io_queue::ROOT_PROBE.probe(ERROR, move || {
        if webview.label() != "video-editor" { return Err(ERROR.into()); }
        ensure_local_frontend_caller(&webview).map_err(|_| ERROR)?;
        let state = webview.app_handle().state::<VideoEditorNativeRoot>();
        let check = || {
            let bindings = state.0.lock().map_err(|_| ERROR)?;
            editor_root_allowed(webview.label(), &project_id, &canvas_id, &session_id, bindings.active.as_ref())
                .then_some(()).ok_or(ERROR)
        };
        check()?;
        let root = query_project_storage(&webview, &project_id, || media_root(&webview, &project_id, false, true, None))?;
        check()?;
        Ok(root)
    }).await
}

#[tauri::command]
pub async fn resolve_native_project_media_subroot<R: Runtime>(webview: Webview<R>, project_id: String, root_ref: String, create: bool) -> Result<String, String> {
    ensure_trusted_caller(&webview).map_err(|_| ERROR)?;
    let resolve = move || {
        if !valid_id(&root_ref, "r2") { return Err(ERROR.into()); }
        let lookup = || media_root(&webview, &project_id, false, false, None);
        let root = PathBuf::from(if create { lookup()? } else { query_project_storage(&webview, &project_id, lookup)? });
        let parent = root.join("roots");
        if create { directory(&parent)?; }
        plain_dir(&parent)?;
        let child = parent.join(root_ref);
        if create { fs::create_dir(&child).map_err(|_| ERROR)?; }
        plain_chain(&child)?;
        let authorized = authorize_path(webview.app_handle(), child.to_str().ok_or(ERROR)?, PathAccess::Write).map_err(|_| ERROR)?;
        let actual_parent = authorize_path(webview.app_handle(), parent.to_str().ok_or(ERROR)?, PathAccess::Write).map_err(|_| ERROR)?;
        if authorized.parent() != Some(actual_parent.as_path()) || actual_parent.parent() != Some(root.as_path()) { return Err(ERROR.into()); }
        if media_root(&webview, &project_id, false, false, None)? != root.to_str().ok_or(ERROR)? { return Err(ERROR.into()); }
        authorized.to_str().map(str::to_owned).ok_or_else(|| ERROR.into())
    };
    if create { crate::io_queue::NATIVE_WRITE.run(ERROR, resolve).await }
    else { crate::io_queue::ROOT_PROBE.probe(ERROR, resolve).await }
}

// Windows: keep every ancestor open without FILE_SHARE_WRITE or FILE_SHARE_DELETE.
// The media directory may share writes only while a no-share staging file pins it
// nonempty for publication; it never shares DELETE. OPEN_REPARSE_POINT inspects
// the entry itself; conflicting existing handles fail closed.
#[cfg(windows)]
pub(crate) fn lease_directory(path: &Path, share_write: bool) -> Result<File, String> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};
    let sharing = FILE_SHARE_READ.0 | if share_write { FILE_SHARE_WRITE.0 } else { 0 };
    let file = OpenOptions::new().read(true).custom_flags(0x02000000 | 0x00200000)
        .share_mode(sharing).open(path).map_err(|_| ERROR)?;
    let metadata = file.metadata().map_err(|_| ERROR)?;
    if is_link(&metadata) || !metadata.is_dir() { return Err(ERROR.into()); }
    Ok(file)
}

#[cfg(windows)]
fn lease_media_directory<R: Runtime>(webview: &Webview<R>, project_id: &str, create: bool) -> Result<(PathBuf, Vec<File>), String> {
    let root = PathBuf::from(media_root(webview, project_id, false, false, None)?);
    let mut leases = Vec::new();
    for ancestor in root.ancestors().collect::<Vec<_>>().into_iter().rev().filter(|p| !p.as_os_str().is_empty()) {
        leases.push(lease_directory(ancestor, false)?);
    }
    // Once all ancestors are leased, the ownership marker is rechecked against the
    // current native configuration before any project content is touched.
    if media_root(webview, project_id, false, false, None)? != root.to_str().ok_or(ERROR)? { return Err(ERROR.into()); }
    let media = root.join("media");
    if create { directory(&media)?; }
    leases.push(lease_directory(&media, false)?);
    plain_chain(&media)?;
    if media_root(webview, project_id, false, false, None)? != root.to_str().ok_or(ERROR)? { return Err(ERROR.into()); }
    Ok((media, leases))
}

#[cfg(windows)]
fn read_media_file(path: &Path, reference: &NativeMediaReference) -> Result<Vec<u8>, String> {
    use std::os::windows::fs::OpenOptionsExt;
    let file = OpenOptions::new().read(true).custom_flags(0x00200000).share_mode(0x00000001)
        .open(path).map_err(|_| ERROR)?;
    verify_windows_media_file(&file, reference)
}

#[cfg(windows)]
fn verify_windows_media_file(file: &File, reference: &NativeMediaReference) -> Result<Vec<u8>, String> {
    let metadata = file.metadata().map_err(|_| ERROR)?;
    if is_link(&metadata) || !metadata.is_file() || metadata.len() != reference.bytes { return Err(ERROR.into()); }
    let mut bytes = Vec::new();
    file.take(reference.bytes + 1).read_to_end(&mut bytes).map_err(|_| ERROR)?;
    if bytes.len() as u64 != reference.bytes || file.metadata().map_err(|_| ERROR)?.len() != reference.bytes
        || format!("{:x}", Sha256::digest(&bytes)) != reference.sha256 { return Err(ERROR.into()); }
    Ok(bytes)
}

#[cfg(windows)]
fn windows_staging_metadata(file: &File, limit: u64) -> Result<fs::Metadata, String> {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::{Foundation::HANDLE, Storage::FileSystem::{GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION}};
    let metadata = file.metadata().map_err(|_| ERROR)?;
    let mut information = BY_HANDLE_FILE_INFORMATION::default();
    unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut information) }.map_err(|_| ERROR)?;
    if is_link(&metadata) || !metadata.is_file() || metadata.len() > limit || information.nNumberOfLinks != 1 {
        return Err(ERROR.into());
    }
    Ok(metadata)
}

#[cfg(windows)]
pub(crate) fn rename_windows_media_file(file: &File, destination: &Path) -> Result<(), String> {
    use std::{mem::{offset_of, size_of}, os::windows::{ffi::OsStrExt, io::AsRawHandle}, ptr};
    use windows::Win32::{Foundation::HANDLE, Storage::FileSystem::{
        FILE_RENAME_INFO, FileRenameInfo, SetFileInformationByHandle,
    }};
    let name: Vec<u16> = destination.as_os_str().encode_wide().collect();
    if !destination.is_absolute() || name.contains(&0) { return Err(ERROR.into()); }
    let name_bytes = name.len().checked_mul(size_of::<u16>()).ok_or(ERROR)?;
    let total = offset_of!(FILE_RENAME_INFO, FileName).checked_add(name_bytes)
        .and_then(|size| size.checked_add(size_of::<u16>())).ok_or(ERROR)?;
    let total_bytes = u32::try_from(total).map_err(|_| ERROR)?;
    let name_bytes = u32::try_from(name_bytes).map_err(|_| ERROR)?;
    let mut storage = vec![0_usize; total.max(size_of::<FILE_RENAME_INFO>()).div_ceil(size_of::<usize>())];
    let info = storage.as_mut_ptr().cast::<FILE_RENAME_INFO>();
    // SAFETY: an aligned, zeroed rename record leaves ReplaceIfExists false. The tail
    // holds the wide path and a zero terminator. The open DELETE handle identifies the
    // exact source, and the caller keeps the common parent path leased.
    unsafe {
        (*info).RootDirectory = HANDLE::default();
        (*info).FileNameLength = name_bytes;
        ptr::copy_nonoverlapping(name.as_ptr(), ptr::addr_of_mut!((*info).FileName).cast(), name.len());
        SetFileInformationByHandle(HANDLE(file.as_raw_handle()), FileRenameInfo, info.cast(), total_bytes)
    }.map_err(|_| ERROR.into())
}


fn safe_named_media_component(part: &str) -> bool {
    let lower = part.to_ascii_lowercase();
    let first = lower.split('.').next().unwrap_or_default();
    !part.is_empty() && !part.starts_with(['.', ' ']) && !part.ends_with(['.', ' '])
        && !part.chars().any(|c| c.is_control() || matches!(c,'/'|'\\'|':'|'*'|'?'|'"'|'<'|'>'|'|'))
        && !matches!(first,"con"|"prn"|"aux"|"nul"|"conin$"|"conout$")
        && !(first.len()==4 && (first.starts_with("com") || first.starts_with("lpt")) && first.as_bytes()[3].is_ascii_digit())
        && !matches!(lower.as_str(),"archive-assets"|"imports"|"roots"|"media"|"appdata"|"agent-private"|
            "plugin-private"|"blender-private"|"secrets"|"library"|"manuscripts")
}

fn safe_named_image_placement(path: &str) -> bool {
    let parts: Vec<_> = path.split('/').collect();
    if !(1..=2).contains(&parts.len()) || path.len() > 512 { return false; }
    if !parts.iter().all(|part| safe_named_media_component(part)) { return false; }
    parts.last().and_then(|name| name.rsplit_once('.')).is_some_and(|(_,extension)|
        matches!(extension.to_ascii_lowercase().as_str(),"png"|"jpg"|"jpeg"|"webp"|"gif"|"svg"|"avif"|"bmp"|"tif"|"tiff"|"heic"|"heif"))
}

// The generated-image recycle lane accepts exactly one private, typed child of
// the project recycle directory. The ordinary move operation cannot target it.
fn safe_named_image_recycle_path(path: &str) -> bool {
    path.strip_prefix(".trash/native-image-")
        .and_then(|tail| tail.split_once('.'))
        .is_some_and(|(id, extension)| valid_id(&format!("p2-{id}"), "p2")
            && matches!(extension, "png" | "jpg" | "jpeg" | "webp" | "gif" | "svg" | "avif" | "bmp" | "tif" | "tiff" | "heic" | "heif"))
}

fn safe_named_media_recycle_pair(original: &str, staged: &str) -> bool {
    let Some((stem, extension)) = staged.rsplit_once('.') else { return false; };
    if !original.rsplit_once('.').is_some_and(|(_, ext)| ext.eq_ignore_ascii_case(extension)) { return false; }
    // 视频只接受主根的单个文件和独立暂存名称，不允许随图片分组搬移。
    if let Some(id) = stem.strip_prefix(".trash/native-video-") {
        return matches!(extension, "mp4" | "mov" | "mkv" | "webm") && valid_id(&format!("p2-{id}"), "p2")
            && original.encode_utf16().count() <= 255 && safe_named_media_component(original) && !reserved_device_name(original);
    }
    safe_named_image_placement(original) && safe_named_image_recycle_path(staged)
}

fn safe_named_image_move_pair(action: &str, source: &str, target: &str) -> bool {
    match action {
        "move" => safe_named_image_placement(source) && safe_named_image_placement(target),
        "trash" | "prepare-trash" => safe_named_media_recycle_pair(source, target),
        "restore" | "verify-trash" | "inspect-trash" => safe_named_media_recycle_pair(target, source),
        _ => false,
    }
}

fn valid_named_media_request(action: &str, source: &str, target: &str, bytes: u64, sha256: &str) -> bool {
    safe_named_image_move_pair(action, source, target) && !source.eq_ignore_ascii_case(target)
        && (1..=512 << 20).contains(&bytes) && sha256.len() == 64
        && sha256.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

#[cfg(any(windows, target_os = "macos", all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64"))))]
fn move_verified_named_image(root: &Path, action: &str, source: &str, target: &str, bytes: u64, sha256: &str,
    verify_owner: impl FnOnce() -> Result<(), String>) -> Result<(), String> {
    if !matches!(action, "move" | "trash" | "restore" | "verify-trash")
        || !valid_named_media_request(action, source, target, bytes, sha256) {
        return Err(ERROR.into());
    }
    let join = |path: &str| path.split('/').fold(root.to_owned(), |folder, leaf| folder.join(leaf));
    let from = join(source);
    let to = join(target);
    #[cfg(windows)]
    { move_windows_named_file(root, &from, &to, action == "verify-trash", bytes, sha256, verify_owner) }
    #[cfg(unix)]
    { unix_io::move_named_file(&from, &to, action == "verify-trash", bytes, sha256, verify_owner) }
}

#[cfg(windows)]
fn move_windows_named_file(root: &Path, from: &Path, to: &Path, verify_only: bool, bytes: u64, sha256: &str,
    verify_owner: impl FnOnce() -> Result<(), String>) -> Result<(), String> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows::Win32::Storage::FileSystem::{DELETE, FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_READ, FILE_SHARE_READ};
    let from_folder = from.parent().ok_or(ERROR)?;
    let to_folder = to.parent().ok_or(ERROR)?;
    let mut leases = Vec::new();
    for ancestor in root.ancestors().collect::<Vec<_>>().into_iter().rev().filter(|p| !p.as_os_str().is_empty()) {
        leases.push(lease_directory(ancestor, ancestor == from_folder || ancestor == to_folder)?);
    }
    if from_folder != root { leases.push(lease_directory(from_folder, true)?); }
    if to_folder != root && to_folder != from_folder { leases.push(lease_directory(to_folder, true)?); }
    verify_owner()?;
    let mut file = OpenOptions::new().read(true).access_mode(FILE_GENERIC_READ.0 | DELETE.0)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0).share_mode(FILE_SHARE_READ.0)
        .open(from).map_err(|_| ERROR)?;
    if windows_staging_metadata(&file, bytes)?.len() != bytes { return Err(ERROR.into()); }
    verify_named_media_bytes(&mut file, bytes, sha256)?;
    if verify_only { return Ok(()); }
    // The DELETE handle and leased roots identify the exact checked file;
    // the Windows helper refuses an existing target and never copies.
    rename_windows_media_file(&file, to)
}

#[cfg(any(windows, target_os = "macos", all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64"))))]
fn verify_named_media_bytes(file: &mut fs::File, bytes: u64, sha256: &str) -> Result<(), String> {
    let mut verifier = Sha256::new();
    let mut actual = 0u64;
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let n=file.read(&mut buffer).map_err(|_| ERROR)?;
        if n==0 {break}
        actual += n as u64;
        if actual>bytes {return Err(ERROR.into());}
        verifier.update(&buffer[..n]);
    }
    if actual != bytes || format!("{:x}",verifier.finalize()) != sha256 {return Err(ERROR.into());}
    Ok(())
}

#[cfg(any(windows, target_os = "macos", all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64"))))]
type NamedImageMoveClaims = std::collections::HashMap<String, (String, bool)>;
#[cfg(any(windows, target_os = "macos", all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64"))))]
static NAMED_IMAGE_MOVES: std::sync::LazyLock<Mutex<NamedImageMoveClaims>> =
    std::sync::LazyLock::new(|| Mutex::new(NamedImageMoveClaims::new()));

#[cfg(any(windows, target_os = "macos", all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64"))))]
fn change_named_image_move_claim(claims: &mut NamedImageMoveClaims, project: &str, nonce: Option<&str>) -> Result<(), String> {
    if claims.get(project).is_some_and(|(_, running)| *running) { return Err(ERROR.into()); }
    if let Some(nonce) = nonce { claims.insert(project.to_owned(), (nonce.to_owned(), false)); }
    else { claims.remove(project); }
    Ok(())
}

#[cfg(any(windows, target_os = "macos", all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64"))))]
fn start_named_image_move_claim(claims: &mut NamedImageMoveClaims, project: &str, nonce: &str) -> Result<(), String> {
    let (claimed, running) = claims.get_mut(project).ok_or(ERROR)?;
    if *running || claimed != nonce { return Err(ERROR.into()); }
    *running = true;
    Ok(())
}

#[cfg(any(windows, target_os = "macos", all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64"))))]
struct NamedImageMoveWorker { project: String, nonce: String }
#[cfg(any(windows, target_os = "macos", all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64"))))]
impl Drop for NamedImageMoveWorker {
    fn drop(&mut self) {
        if let Ok(mut claims) = NAMED_IMAGE_MOVES.lock() {
            if let Some((nonce, running)) = claims.get_mut(&self.project) {
                if nonce == &self.nonce { *running = false; }
            }
        }
    }
}

#[tauri::command]
pub async fn relocate_native_named_image<R: Runtime>(webview: Webview<R>, project_id: String,
    action: String, nonce: Option<String>, source: Option<String>, target: Option<String>,
    bytes: Option<u64>, sha256: Option<String>) -> Result<Option<bool>, String> {
    ensure_trusted_caller(&webview)?;
    if webview.label() != "main" || !valid_id(&project_id, "p2")
        || nonce.as_ref().is_some_and(|n| !valid_id(&format!("p2-{n}"), "p2")) { return Err(ERROR.into()); }
    #[cfg(any(windows, target_os = "macos", all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64"))))]
    {
        if action == "claim" || action == "recover" {
            if source.is_some() || target.is_some() || bytes.is_some() || sha256.is_some()
                || (action == "claim") != nonce.is_some() { return Err(ERROR.into()); }
            return crate::io_queue::NATIVE_WRITE.run(ERROR, move || {
                media_root(&webview, &project_id, false, false, None)?;
                let mut claims = NAMED_IMAGE_MOVES.lock().map_err(|_| ERROR)?;
                change_named_image_move_claim(&mut claims, &project_id, nonce.as_deref()).map(|_| None)
            }).await;
        }
        let (source, target, bytes, sha256) = (
            source.ok_or(ERROR)?, target.ok_or(ERROR)?, bytes.ok_or(ERROR)?, sha256.ok_or(ERROR)?,
        );
        if !valid_named_media_request(&action, &source, &target, bytes, &sha256) { return Err(ERROR.into()); }
        // Unix glob grants intentionally omit dot directories. Only this typed,
        // project-bound status read may run without a live renderer move claim.
        #[cfg(unix)]
        if action == "inspect-trash" {
            if nonce.is_some() { return Err(ERROR.into()); }
            return crate::io_queue::NATIVE_WRITE.run(ERROR, move || {
                let root = media_root(&webview, &project_id, false, false, None)?;
                unix_io::inspect_named_trash(Path::new(&root), &source, bytes, || {
                    if media_root(&webview, &project_id, false, false, None)? != root { return Err(ERROR.into()); }
                    Ok(())
                }).map(Some)
            }).await;
        }
        #[cfg(windows)]
        if matches!(action.as_str(), "prepare-trash" | "inspect-trash") { return Err(ERROR.into()); }
        let nonce = nonce.ok_or(ERROR)?;
        let worker = {
            let mut claims = NAMED_IMAGE_MOVES.lock().map_err(|_| ERROR)?;
            start_named_image_move_claim(&mut claims, &project_id, &nonce)?;
            NamedImageMoveWorker { project: project_id, nonce }
        };
        return crate::io_queue::NATIVE_WRITE.run(ERROR, move || {
            // This guard survives a caller disconnect/WebView reload.
            let worker = worker;
            let root = media_root(&webview, &worker.project, false, false, None)?;
            let verify_owner = || {
                if media_root(&webview, &worker.project, false, false, None)? != root { return Err(ERROR.into()); }
                Ok(())
            };
            #[cfg(unix)]
            if action == "prepare-trash" {
                return unix_io::prepare_named_trash(Path::new(&root), verify_owner).map(|_| None);
            }
            move_verified_named_image(Path::new(&root), &action, &source, &target, bytes, &sha256, verify_owner)
                .map(|_| None)
        }).await;
    }
    #[cfg(not(any(windows, target_os = "macos", all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))))]
    { let _ = (action, source, target, bytes, sha256); Err(ERROR.into()) }
}

// 普通节点附件没有生成任务的回执。只接收项目相对路径，原生计算凭据，
// 让暂存名同时绑定作品、原位置和内容。不能用它恢复其他记录或移动目录。
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NodeTrashProof {
    staged_name: String,
    bytes: u64,
    sha256: String,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(
    not(any(
        target_os = "macos",
        all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "aarch64")
        )
    )),
    allow(dead_code)
)]
pub enum NodeTrashRequest {
    Prepare {},
    Stage { proof: NodeTrashProof },
    Restore { proof: NodeTrashProof },
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
#[cfg_attr(
    not(any(
        target_os = "macos",
        all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "aarch64")
        )
    )),
    allow(dead_code)
)]
pub enum NodeTrashResult {
    Prepared { proof: NodeTrashProof },
    Staged,
    Restored,
    Untracked,
    Occupied,
}

fn safe_node_attachment(path: &str) -> bool {
    const EXTENSIONS: &[&str] = &[
        "png", "jpg", "jpeg", "webp", "gif", "svg", "avif", "bmp", "tif", "tiff", "heic", "heif",
        "mp4", "mov", "mkv", "webm", "m4v", "avi", "mp3", "wav", "m4a", "ogg", "opus", "aac",
        "flac", "pcm", "txt", "md", "srt", "vtt",
    ];
    if path.len() > 512 || path.split('/').count() > 2 {
        return false;
    }
    if !path.split('/').all(|part| {
        safe_named_media_component(part)
            && !reserved_device_name(part)
            && !matches!(
                part.to_ascii_lowercase().as_str(),
                "director"
                    | "agent-results"
                    | "agent-teams"
                    | "asset-image-references"
                    | "project.aicproj"
            )
    }) {
        return false;
    }
    path.rsplit_once('.')
        .is_some_and(|(_, ext)| EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()))
}

#[tauri::command]
pub async fn recycle_native_node_file<R: Runtime>(
    webview: Webview<R>,
    project_id: String,
    original_relative_path: String,
    request: NodeTrashRequest,
) -> Result<NodeTrashResult, String> {
    ensure_trusted_caller(&webview).map_err(|_| ERROR)?;
    if webview.label() != "main"
        || !valid_id(&project_id, "p2")
        || !safe_node_attachment(&original_relative_path)
    {
        return Err(ERROR.into());
    }
    #[cfg(any(
        target_os = "macos",
        all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "aarch64")
        )
    ))]
    {
        crate::io_queue::NATIVE_WRITE
            .run(ERROR, move || {
                let root = media_root(&webview, &project_id, false, false, None)?;
                let parent = Path::new(&root);
                let original = parent.join(&original_relative_path);
                let verify = || {
                    if media_root(&webview, &project_id, false, false, None)? != root
                        || authorize_path(
                            webview.app_handle(),
                            original.to_str().ok_or(ERROR)?,
                            PathAccess::Write,
                        )
                        .map_err(|_| ERROR)?
                            != original
                    {
                        return Err(ERROR.into());
                    }
                    Ok(())
                };
                unix_io::recycle_node_file(
                    parent,
                    &project_id,
                    &original_relative_path,
                    request,
                    verify,
                )
            })
            .await
    }
    #[cfg(not(any(
        target_os = "macos",
        all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "aarch64")
        )
    )))]
    {
        let _ = request;
        Err(ERROR.into())
    }
}

/// Old builds could leave a short write under the final digest. Preserve only a verified
/// strict byte prefix as a recoverable side file. Every ambiguous destination stays put.
#[cfg(windows)]
fn isolate_windows_media_partial(target: &Path, data: &[u8]) -> Result<bool, String> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows::Win32::Storage::FileSystem::{DELETE, FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_READ, FILE_SHARE_READ};
    let file = match OpenOptions::new().read(true).access_mode(FILE_GENERIC_READ.0 | DELETE.0)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0).share_mode(FILE_SHARE_READ.0).open(target) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(_) => return Err(ERROR.into()),
    };
    let metadata = file.metadata().map_err(|_| ERROR)?;
    if is_link(&metadata) || !metadata.is_file() || metadata.len() > data.len() as u64 { return Err(ERROR.into()); }
    let mut bytes = Vec::new();
    (&file).take(data.len() as u64 + 1).read_to_end(&mut bytes).map_err(|_| ERROR)?;
    if bytes.len() as u64 != metadata.len() || !data.starts_with(&bytes) { return Err(ERROR.into()); }
    if bytes.len() == data.len() { return Ok(true); }
    let recovered = format!(".native-media-{}.pending", crate::comfyui::media_source::new_id().map_err(|_| ERROR)?);
    rename_windows_media_file(&file, &target.with_file_name(recovered))?;
    Ok(false)
}

#[cfg(windows)]
fn write_windows_media_file(media: &Path, media_lease: &mut File, name: &str, reference: &NativeMediaReference, data: &[u8],
    verify_binding: impl FnOnce() -> Result<(), String>) -> Result<(), String> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows::Win32::Storage::FileSystem::{
        DELETE, FILE_FLAG_OPEN_REPARSE_POINT, FILE_FLAG_WRITE_THROUGH, FILE_GENERIC_READ, FILE_GENERIC_WRITE,
    };
    let target = media.join(name);
    if read_media_file(&target, reference).is_ok_and(|bytes| bytes == data) { return Ok(()); }
    let temporary = media.join(format!(".native-media-{}.pending", validate_media_reference(reference)?));
    let open_staging = |create_new| OpenOptions::new().read(true).write(true).create_new(create_new)
        .access_mode(FILE_GENERIC_READ.0 | FILE_GENERIC_WRITE.0 | DELETE.0)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0 | FILE_FLAG_WRITE_THROUGH.0)
        .share_mode(0).open(&temporary);
    let mut file = match open_staging(true) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => open_staging(false).map_err(|_| ERROR)?,
        Err(_) => return Err(ERROR.into()),
    };
    resume_media_staging_file(&mut file, reference, data, windows_staging_metadata)?;
    if verify_windows_media_file(&file, reference)? != data { return Err(ERROR.into()); }
    verify_binding()?;

    // Rename opens its target directory with FILE_WRITE_DATA. A read-only share
    // lease would block our own publication. The no-share staging handle keeps
    // media nonempty (so it cannot become a reparse point) throughout this phase.
    // https://learn.microsoft.com/windows-hardware/drivers/ddi/ntifs/ns-ntifs-_file_rename_information
    // https://learn.microsoft.com/windows/win32/fileio/reparse-points
    // Open each replacement before dropping the previous directory lease.
    *media_lease = lease_directory(media, true)?;
    let publication = (|| {
        // A different writer can publish valid identical bytes while this stage is open.
        let existing = match isolate_windows_media_partial(&target, data) {
            Ok(existing) => existing,
            Err(_) if read_media_file(&target, reference).is_ok_and(|bytes| bytes == data) => true,
            Err(error) => return Err(error),
        };
        let published = !existing && rename_windows_media_file(&file, &target).is_ok();
        if published { file.sync_all().map_err(|_| ERROR)?; }
        Ok(())
    })();
    // Restore the strong lease even after publication fails, before releasing
    // the pinned file or doing another path-based read. Failure stops all I/O.
    *media_lease = lease_directory(media, false)?;
    publication?;
    drop(file);
    if read_media_file(&target, reference)? == data { Ok(()) } else { Err(ERROR.into()) }
}

// macOS and the two supported Linux desktop ABIs have distinct fcntl constants.
// Keep this boundary dependency-free, as with project_archive's exclusive Unix publication.
#[cfg(any(target_os = "macos", all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64"))))]
pub(crate) use unix_io::AnchoredDirectory;

#[cfg(any(target_os = "macos", all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64"))))]
mod unix_io {
    use super::*;
    use std::{ffi::{CString, OsStr}, fs::File, io::{Seek, SeekFrom}, os::{fd::{AsRawFd, FromRawFd},
        raw::{c_char, c_int, c_uint}, unix::{ffi::OsStrExt, fs::{MetadataExt, OpenOptionsExt}}}, path::Component};

    // Constants follow Apple xnu bsd/sys/fcntl.h and Linux arch/{x86,arm64}/...
    // fcntl.h; arm64 deliberately differs from x86_64 for directory/no-follow.
    #[cfg(target_os = "macos")]
    const FLAGS: (c_int, c_int, c_int, c_int, c_int, c_int) = (0x100, 0x100000, 0x1000000, 0x200, 0x800, 0x4);
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    const FLAGS: (c_int, c_int, c_int, c_int, c_int, c_int) = (0x20000, 0x10000, 0x80000, 0x40, 0x80, 0x800);
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    const FLAGS: (c_int, c_int, c_int, c_int, c_int, c_int) = (0x8000, 0x4000, 0x80000, 0x40, 0x80, 0x800);
    const NOFOLLOW: c_int = FLAGS.0;
    const DIRECTORY: c_int = FLAGS.1;
    const CLOEXEC: c_int = FLAGS.2;
    const CREATE: c_int = FLAGS.3;
    const EXCLUSIVE: c_int = FLAGS.4;
    const NONBLOCK: c_int = FLAGS.5;
    #[cfg(target_os = "macos")]
    type Mode = u16;
    #[cfg(target_os = "linux")]
    type Mode = u32;

    extern "C" {
        fn openat(directory: c_int, path: *const c_char, flags: c_int, ...) -> c_int;
        fn mkdirat(directory: c_int, path: *const c_char, mode: Mode) -> c_int;
        #[cfg(target_os = "macos")]
        fn renameatx_np(from_dir: c_int, from: *const c_char, to_dir: c_int, to: *const c_char, flags: c_uint) -> c_int;
        fn unlinkat(directory: c_int, path: *const c_char, flags: c_int) -> c_int;
        #[cfg(target_os = "linux")]
        fn renameat2(from_dir: c_int, from: *const c_char, to_dir: c_int, to: *const c_char, flags: c_uint) -> c_int;
    }

    fn component(name: &OsStr) -> Result<CString, String> {
        let bytes = name.as_bytes();
        if bytes.is_empty() || bytes == b"." || bytes == b".." || bytes.contains(&b'/') { return Err(ERROR.into()); }
        CString::new(bytes).map_err(|_| ERROR.into())
    }

    fn open_at(directory: &File, name: &OsStr, extra: c_int, create: bool) -> std::io::Result<File> {
        let name = component(name).map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
        let flags = NOFOLLOW | CLOEXEC | NONBLOCK | extra;
        // SAFETY: the descriptor is borrowed for this call; the component is NUL-terminated.
        // A successful descriptor is immediately transferred to exactly one owning File.
        let descriptor = unsafe {
            if create { openat(directory.as_raw_fd(), name.as_ptr(), flags, 0o600 as c_uint) }
            else { openat(directory.as_raw_fd(), name.as_ptr(), flags) }
        };
        if descriptor < 0 { return Err(std::io::Error::last_os_error()); }
        Ok(unsafe { File::from_raw_fd(descriptor) })
    }

    pub(super) fn same_file(left: &File, right: &File) -> Result<bool, String> {
        let left = left.metadata().map_err(|_| ERROR)?;
        let right = right.metadata().map_err(|_| ERROR)?;
        Ok(left.dev() == right.dev() && left.ino() == right.ino())
    }

    fn open_chain(path: &Path) -> Result<Vec<File>, String> {
        let mut parts = path.components();
        if parts.next() != Some(Component::RootDir) { return Err(ERROR.into()); }
        let root = OpenOptions::new().read(true).custom_flags(NOFOLLOW | CLOEXEC | DIRECTORY).open("/").map_err(|_| ERROR)?;
        let mut chain = vec![root];
        for part in parts {
            let Component::Normal(name) = part else { return Err(ERROR.into()); };
            let file = open_at(chain.last().ok_or(ERROR)?, name, DIRECTORY, false).map_err(|_| ERROR)?;
            if !file.metadata().map_err(|_| ERROR)?.is_dir() { return Err(ERROR.into()); }
            chain.push(file);
        }
        Ok(chain)
    }

    fn verify_chain(path: &Path, original: &[File]) -> Result<(), String> {
        let current = open_chain(path)?;
        if current.len() != original.len() { return Err(ERROR.into()); }
        for (expected, actual) in original.iter().zip(&current) {
            if !same_file(expected, actual)? { return Err(ERROR.into()); }
        }
        Ok(())
    }

    pub(crate) struct AnchoredDirectory {
        path: PathBuf,
        chain: Vec<File>,
    }

    impl AnchoredDirectory {
        pub(crate) fn open(path: &Path) -> Result<Self, String> {
            Ok(Self { path: path.to_owned(), chain: open_chain(path)? })
        }

        pub(super) fn workspace_child(&self, name: &OsStr, create: bool) -> Result<Self, String> {
            let child = component(name)?;
            self.verify()?;
            if create {
                // SAFETY: name is a single checked component and the parent stays open.
                let status = unsafe { mkdirat(self.directory().as_raw_fd(), child.as_ptr(), 0o700) };
                if status != 0 && std::io::Error::last_os_error().kind() != std::io::ErrorKind::AlreadyExists {
                    return Err(ERROR.into());
                }
                if status == 0 { self.sync().map_err(|_| ERROR)?; }
            }
            let handle = open_at(self.directory(), name, DIRECTORY, false).map_err(|_| ERROR)?;
            let folder = Self::open(&self.path.join(name))?;
            self.verify()?;
            if !same_file(&handle, folder.directory())? { return Err(ERROR.into()); }
            Ok(folder)
        }

        fn directory(&self) -> &File {
            self.chain.last().expect("open_chain always retains the root directory")
        }

        pub(crate) fn verify(&self) -> Result<(), String> {
            verify_chain(&self.path, &self.chain)
        }

        pub(crate) fn identity(&self) -> std::io::Result<file_id::FileId> {
            let metadata = self.directory().metadata()?;
            Ok(file_id::FileId::new_inode(metadata.dev(), metadata.ino()))
        }

        pub(crate) fn open_file(&self, name: &OsStr) -> std::io::Result<File> {
            open_at(self.directory(), name, 0, false)
        }

        pub(crate) fn create_file(&self, name: &OsStr) -> std::io::Result<File> {
            open_at(self.directory(), name, 2 | CREATE | EXCLUSIVE, true)
        }

        pub(crate) fn remove_file(&self, name: &OsStr) -> Result<(), String> {
            let name = component(name)?;
            // SAFETY: The descriptor stays open and the name is one validated component.
            if unsafe { unlinkat(self.directory().as_raw_fd(), name.as_ptr(), 0) } != 0 {
                return Err(ERROR.into());
            }
            Ok(())
        }

        pub(crate) fn rename_file(&self, from: &OsStr, to: &OsStr, exchange: bool) -> Result<(), String> {
            self.rename_to(from, self, to, exchange)
        }

        fn rename_to(&self, from: &OsStr, target: &Self, to: &OsStr, exchange: bool) -> Result<(), String> {
            let from = component(from)?;
            let to = component(to)?;
            let directory = self.directory().as_raw_fd();
            let destination = target.directory().as_raw_fd();
            // SAFETY: Both names are validated single components and both directories remain open.
            #[cfg(target_os = "macos")]
            let result = unsafe { renameatx_np(directory, from.as_ptr(), destination, to.as_ptr(), if exchange { 0x2 } else { 0x4 }) };
            #[cfg(target_os = "linux")]
            let result = unsafe { renameat2(directory, from.as_ptr(), destination, to.as_ptr(), if exchange { 2 } else { 1 }) };
            if result != 0 { return Err(ERROR.into()); }
            Ok(())
        }

        pub(crate) fn sync(&self) -> std::io::Result<()> {
            self.directory().sync_all()
        }
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn publish_project_media_stream<G>(root: &Path, reader: &mut impl Read, bytes: u64,
        stem: &str, extension: &str, mut check_current: impl FnMut() -> Result<(), String>,
        acquire_commit: impl FnOnce() -> Result<G, String>) -> Result<String, String> {
        use std::time::{Duration, Instant};

        let failure = "未能写入作品素材，原有文件已保留";
        let random = crate::secure_random::random_bytes::<32>().map_err(|_| failure)?;
        let temporary = format!(".native-media-{:x}.pending", Sha256::digest(random));
        let temporary = OsStr::new(&temporary);
        let chain = open_chain(root)?;
        let directory = chain.last().ok_or(failure)?;
        crate::file_transfer::ensure_disk_space(root, Some(bytes))?;
        check_current()?;
        let mut file = open_at(directory, temporary, 2 | CREATE | EXCLUSIVE, true).map_err(|_| failure)?;
        let mut owned_name = Some(temporary.to_owned());
        let result = (|| {
            let mut digest = Sha256::new();
            let mut copied = 0_u64;
            let mut buffer = vec![0; 256 * 1024];
            let mut checked_at = Instant::now();
            loop {
                let read = reader.read(&mut buffer).map_err(|_| "WSAGENT 媒体下载中断，请重试")?;
                if read == 0 { break; }
                copied = copied.checked_add(read as u64).filter(|size| *size <= bytes).ok_or("WSAGENT 媒体大小不匹配")?;
                if checked_at.elapsed() >= Duration::from_millis(250) {
                    check_current()?;
                    checked_at = Instant::now();
                }
                file.write_all(&buffer[..read]).map_err(|_| failure)?;
                digest.update(&buffer[..read]);
            }
            if copied != bytes { return Err("WSAGENT 媒体下载不完整，请重试".into()); }
            file.sync_all().map_err(|_| failure)?;
            let digest = format!("{:x}", digest.finalize());
            let file_name = format!("{stem}-{}.{extension}", &digest[..16]);
            let target_name = OsStr::new(&file_name);

            let existing = match open_at(directory, target_name, 0, false) {
                Ok(mut target) => {
                    if regular_metadata(&target, bytes)?.len() != bytes { return Err(failure.into()); }
                    let mut target_digest = Sha256::new();
                    let count = std::io::copy(&mut (&mut target).take(bytes + 1), &mut target_digest).map_err(|_| failure)?;
                    if count != bytes || format!("{:x}", target_digest.finalize()) != digest { return Err(failure.into()); }
                    Some(target)
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
                Err(_) => return Err(failure.into()),
            };

            let _lease = acquire_commit()?;
            verify_chain(root, &chain)?;
            if let Some(existing) = existing {
                let current = open_at(directory, target_name, 0, false).map_err(|_| failure)?;
                if !same_file(&existing, &current)? { return Err(failure.into()); }
                return Ok(file_name);
            }
            let staged = open_at(directory, temporary, 0, false).map_err(|_| failure)?;
            if !same_file(&file, &staged)? || regular_metadata(&staged, bytes)?.len() != bytes { return Err(failure.into()); }
            let from = component(temporary)?;
            let to = component(target_name)?;
            // SAFETY: both names are validated components anchored to the same live directory.
            if unsafe { renameatx_np(directory.as_raw_fd(), from.as_ptr(), directory.as_raw_fd(), to.as_ptr(), 0x4) } != 0 {
                return Err(failure.into());
            }
            owned_name = Some(target_name.to_owned());
            directory.sync_all().map_err(|_| failure)?;
            let published = open_at(directory, target_name, 0, false).map_err(|_| failure)?;
            if !same_file(&file, &published)? { return Err(failure.into()); }
            verify_chain(root, &chain)?;
            owned_name = None;
            Ok(file_name)
        })();

        if let Some(name) = owned_name {
            if open_at(directory, &name, 0, false).ok().and_then(|current| same_file(&file, &current).ok()) == Some(true) {
                let name = component(&name)?;
                // SAFETY: name is one component and the descriptor belongs to the anchored directory.
                let _ = unsafe { unlinkat(directory.as_raw_fd(), name.as_ptr(), 0) };
            }
        }
        result
    }

    pub(super) fn regular_metadata(file: &File, limit: u64) -> Result<fs::Metadata, String> {
        let metadata = file.metadata().map_err(|_| ERROR)?;
        if !metadata.is_file() || metadata.nlink() != 1 || metadata.len() > limit { return Err(ERROR.into()); }
        Ok(metadata)
    }

    pub(super) fn prepare_named_trash(root: &Path, verify_owner: impl FnOnce() -> Result<(), String>) -> Result<(), String> {
        let parent = AnchoredDirectory::open(root)?;
        verify_owner()?;
        parent.verify()?;
        let name = OsStr::new(".trash");
        let component = component(name)?;
        // SAFETY: the parent stays open and the only name accepted here is the fixed child ".trash".
        if unsafe { mkdirat(parent.directory().as_raw_fd(), component.as_ptr(), 0o700) } != 0
            && std::io::Error::last_os_error().kind() != std::io::ErrorKind::AlreadyExists {
            return Err(ERROR.into());
        }
        let folder = open_at(parent.directory(), name, DIRECTORY, false).map_err(|_| ERROR)?;
        parent.sync().map_err(|_| ERROR)?;
        parent.verify()?;
        let current = open_at(parent.directory(), name, DIRECTORY, false).map_err(|_| ERROR)?;
        if !same_file(&folder, &current)? { return Err(ERROR.into()); }
        Ok(())
    }

    fn optional_trash_entry(folder: &File, name: &OsStr, flags: c_int) -> Result<Option<File>, String> {
        match open_at(folder, name, flags, false) {
            Ok(file) => Ok(Some(file)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(_) => Err(ERROR.into()),
        }
    }

    // History needs the same presence and size information as lstat. The move,
    // restore and lost-reply verification paths separately check the full digest.
    pub(super) fn inspect_named_trash(root: &Path, staged: &str, bytes: u64,
        verify_owner: impl FnOnce() -> Result<(), String>) -> Result<bool, String> {
        let parent = AnchoredDirectory::open(root)?;
        let trash = OsStr::new(".trash");
        let name = OsStr::new(staged.strip_prefix(".trash/").ok_or(ERROR)?);
        let folder = optional_trash_entry(parent.directory(), trash, DIRECTORY)?;
        let opened = folder.as_ref().map(|f| optional_trash_entry(f, name, 0)).transpose()?.flatten();
        verify_owner()?;
        parent.verify()?;
        let current = optional_trash_entry(parent.directory(), trash, DIRECTORY)?;
        match (&folder, &current) {
            (None, None) => return Ok(false),
            (Some(before), Some(after)) if same_file(before, after)? => {}
            _ => return Err(ERROR.into()),
        }
        let found = optional_trash_entry(current.as_ref().ok_or(ERROR)?, name, 0)?;
        match (opened, found) {
            (None, None) => Ok(false),
            (Some(before), Some(after)) if same_file(&before, &after)? && regular_metadata(&after, bytes)?.len() == bytes => Ok(true),
            _ => Err(ERROR.into()),
        }
    }

    pub(super) fn move_named_file(from: &Path, to: &Path, verify_only: bool, bytes: u64, sha256: &str,
        verify_owner: impl FnOnce() -> Result<(), String>) -> Result<(), String> {
        let source = AnchoredDirectory::open(from.parent().ok_or(ERROR)?)?;
        let target = AnchoredDirectory::open(to.parent().ok_or(ERROR)?)?;
        let original = from.file_name().ok_or(ERROR)?;
        let destination = to.file_name().ok_or(ERROR)?;
        let mut file = source.open_file(original).map_err(|_| ERROR)?;
        let before = regular_metadata(&file, bytes)?;
        if before.len() != bytes { return Err(ERROR.into()); }
        FileExt::try_lock_exclusive(&file).map_err(|_| ERROR)?;
        verify_named_media_bytes(&mut file, bytes, sha256)?;

        // Unix locks are advisory. Recheck every directory and the pinned inode at
        // both names around the exclusive rename. Only the rename may change ctime.
        let verify_entry = |folder: &AnchoredDirectory, name: &OsStr, renamed: bool| -> Result<(), String> {
            source.verify()?;
            target.verify()?;
            let current = folder.open_file(name).map_err(|_| ERROR)?;
            let now = regular_metadata(&current, bytes)?;
            if !same_file(&file, &current)? || now.len() != bytes
                || (now.mtime(), now.mtime_nsec()) != (before.mtime(), before.mtime_nsec())
                || (!renamed && (now.ctime(), now.ctime_nsec()) != (before.ctime(), before.ctime_nsec())) {
                return Err(ERROR.into());
            }
            Ok(())
        };
        verify_owner()?;
        verify_entry(&source, original, false)?;
        if verify_only { return Ok(()); }
        source.rename_to(original, &target, destination, false)?;
        target.sync().map_err(|_| ERROR)?;
        if source.path != target.path { source.sync().map_err(|_| ERROR)?; }
        verify_entry(&target, destination, true)
    }

    const NODE_FILE_LIMIT: u64 = 512 << 20;

    fn node_trash_name(
        id: &str,
        project: &str,
        relative: &str,
        bytes: u64,
        digest: &str,
    ) -> String {
        let binding = Sha256::digest(format!(
            "node-v1\0{id}\0{project}\0{relative}\0{bytes}\0{digest}"
        ));
        format!("native-node-{id}-{binding:x}")
    }

    fn verify_node_proof(
        proof: &NodeTrashProof,
        project: &str,
        relative: &str,
    ) -> Result<(), String> {
        let hex = |s: &str| {
            s.len() == 64
                && s.bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        };
        let (id, _) = proof
            .staged_name
            .strip_prefix("native-node-")
            .and_then(|s| s.rsplit_once('-'))
            .ok_or(ERROR)?;
        let (stamp, nonce) = id.split_once('-').ok_or(ERROR)?;
        if !(1..=16).contains(&stamp.len())
            || !stamp.bytes().all(|b| b.is_ascii_digit())
            || !hex(nonce)
            || !hex(&proof.sha256)
            || !(1..=NODE_FILE_LIMIT).contains(&proof.bytes)
            || proof.staged_name
                != node_trash_name(id, project, relative, proof.bytes, &proof.sha256)
        {
            return Err(ERROR.into());
        }
        Ok(())
    }

    pub(super) fn recycle_node_file(
        root: &Path,
        project: &str,
        relative: &str,
        request: NodeTrashRequest,
        verify_owner: impl Fn() -> Result<(), String>,
    ) -> Result<NodeTrashResult, String> {
        if !valid_id(project, "p2") || !safe_node_attachment(relative) {
            return Err(ERROR.into());
        }
        verify_owner()?;
        let original = root.join(relative);
        match request {
            NodeTrashRequest::Prepare {} => {
                let source = AnchoredDirectory::open(original.parent().ok_or(ERROR)?)?;
                let file = source
                    .open_file(original.file_name().ok_or(ERROR)?)
                    .map_err(|_| ERROR)?;
                let bytes = regular_metadata(&file, NODE_FILE_LIMIT)?.len();
                if bytes == 0 {
                    return Err(ERROR.into());
                }
                let mut digest = Sha256::new();
                let read =
                    std::io::copy(&mut file.take(bytes + 1), &mut digest).map_err(|_| ERROR)?;
                if read != bytes {
                    return Err(ERROR.into());
                }
                source.verify()?;
                verify_owner()?;
                let sha256 = format!("{:x}", digest.finalize());
                let stamp = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map_err(|_| ERROR)?
                    .as_millis();
                let nonce = crate::comfyui::media_source::new_id().map_err(|_| ERROR)?;
                let staged_name = node_trash_name(
                    &format!("{stamp}-{nonce}"),
                    project,
                    relative,
                    bytes,
                    &sha256,
                );
                Ok(NodeTrashResult::Prepared {
                    proof: NodeTrashProof {
                        staged_name,
                        bytes,
                        sha256,
                    },
                })
            }
            NodeTrashRequest::Stage { proof } => {
                verify_node_proof(&proof, project, relative)?;
                prepare_named_trash(root, &verify_owner)?;
                let staged = root.join(".trash").join(&proof.staged_name);
                move_named_file(
                    &original,
                    &staged,
                    false,
                    proof.bytes,
                    &proof.sha256,
                    verify_owner,
                )?;
                Ok(NodeTrashResult::Staged)
            }
            NodeTrashRequest::Restore { proof } => {
                verify_node_proof(&proof, project, relative)?;
                let staged = format!(".trash/{}", proof.staged_name);
                if !inspect_named_trash(root, &staged, proof.bytes, &verify_owner)? {
                    return Ok(NodeTrashResult::Untracked);
                }
                if original.try_exists().map_err(|_| ERROR)? {
                    return Ok(NodeTrashResult::Occupied);
                }
                move_named_file(
                    &root.join(staged),
                    &original,
                    false,
                    proof.bytes,
                    &proof.sha256,
                    verify_owner,
                )?;
                Ok(NodeTrashResult::Restored)
            }
        }
    }

    fn read_binding_file(file: &mut File) -> Result<Binding, String> {
        let before = regular_metadata(file, 4096)?;
        file.seek(SeekFrom::Start(0)).map_err(|_| ERROR)?;
        let mut bytes = Vec::new();
        (&mut *file).take(4097).read_to_end(&mut bytes).map_err(|_| ERROR)?;
        if bytes.len() as u64 != before.len() || regular_metadata(file, 4096)?.len() != before.len() { return Err(ERROR.into()); }
        serde_json::from_slice(&bytes).map_err(|_| ERROR.into())
    }

    enum AnchoredMarker {
        Legacy(Binding),
        FolderManifest(String),
    }

    fn read_folder_manifest_project_id(file: &mut File) -> Result<String, String> {
        let before = regular_metadata(file, 64 * 1024)?;
        if before.len() == 0 { return Err(ERROR.into()); }
        file.seek(SeekFrom::Start(0)).map_err(|_| ERROR)?;
        let mut bytes = Vec::new();
        (&mut *file).take(64 * 1024 + 1).read_to_end(&mut bytes).map_err(|_| ERROR)?;
        if bytes.len() as u64 != before.len() || regular_metadata(file, 64 * 1024)?.len() != before.len() {
            return Err(ERROR.into());
        }
        let manifest: crate::project_store::manifest::ProjectManifest =
            serde_json::from_slice(&bytes).map_err(|_| ERROR)?;
        manifest.validate().map_err(|_| ERROR)?;
        Ok(manifest.project_id)
    }

    pub(super) struct Directory {
        path: PathBuf,
        chain: Vec<File>,
        media: File,
        marker: File,
        marker_name: &'static str,
        binding: AnchoredMarker,
    }

    impl Directory {
        pub(super) fn open(path: &Path, create: bool) -> Result<Self, String> {
            let chain = open_chain(path)?;
            let root = chain.last().ok_or(ERROR)?;
            let (marker, marker_name, binding) =
                match open_at(root, OsStr::new("project.aicproj"), 0, false) {
                    Ok(mut file) => {
                        let pid = read_folder_manifest_project_id(&mut file)?;
                        (file, "project.aicproj", AnchoredMarker::FolderManifest(pid))
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                        let mut file = open_at(root, OsStr::new(".ai-canvas-native-project.json"), 0, false)
                            .map_err(|_| ERROR)?;
                        let legacy = read_binding_file(&mut file)?;
                        (file, ".ai-canvas-native-project.json", AnchoredMarker::Legacy(legacy))
                    }
                    Err(_) => return Err(ERROR.into()),
                };
            if create {
                let name = component(OsStr::new("media"))?;
                // SAFETY: root remains owned by chain and name is one validated component.
                if unsafe { mkdirat(root.as_raw_fd(), name.as_ptr(), 0o700) } != 0
                    && std::io::Error::last_os_error().kind() != std::io::ErrorKind::AlreadyExists { return Err(ERROR.into()); }
            }
            let media = open_at(root, OsStr::new("media"), DIRECTORY, false).map_err(|_| ERROR)?;
            let directory = Self { path: path.to_owned(), chain, media, marker, marker_name, binding };
            directory.verify()?;
            if create { directory.chain.last().ok_or(ERROR)?.sync_all().map_err(|_| ERROR)?; }
            Ok(directory)
        }

        pub(super) fn verify(&self) -> Result<(), String> {
            // Unix directory descriptors do not lock names in place. Reopen every component
            // and fail closed if the authorized pathname no longer denotes the anchored objects.
            verify_chain(&self.path, &self.chain)?;
            let root = self.chain.last().ok_or(ERROR)?;
            let current_media = open_at(root, OsStr::new("media"), DIRECTORY, false).map_err(|_| ERROR)?;
            if !same_file(&self.media, &current_media)? { return Err(ERROR.into()); }
            let mut marker = open_at(root, OsStr::new(self.marker_name), 0, false).map_err(|_| ERROR)?;
            if !same_file(&self.marker, &marker)? { return Err(ERROR.into()); }
            match &self.binding {
                AnchoredMarker::Legacy(expected) => {
                    if read_binding_file(&mut marker)? != *expected { return Err(ERROR.into()); }
                }
                AnchoredMarker::FolderManifest(expected_pid) => {
                    if read_folder_manifest_project_id(&mut marker)? != *expected_pid {
                        return Err(ERROR.into());
                    }
                }
            }
            Ok(())
        }

        fn read_opened(&self, name: &OsStr, file: &mut File, reference: &NativeMediaReference) -> Result<Vec<u8>, String> {
            let before = regular_metadata(file, reference.bytes)?;
            if before.len() != reference.bytes { return Err(ERROR.into()); }
            file.seek(SeekFrom::Start(0)).map_err(|_| ERROR)?;
            let mut bytes = Vec::new();
            (&mut *file).take(reference.bytes + 1).read_to_end(&mut bytes).map_err(|_| ERROR)?;
            if bytes.len() as u64 != reference.bytes || regular_metadata(file, reference.bytes)?.len() != reference.bytes
                || format!("{:x}", Sha256::digest(&bytes)) != reference.sha256 { return Err(ERROR.into()); }
            let current = open_at(&self.media, name, 0, false).map_err(|_| ERROR)?;
            if !same_file(file, &current)? { return Err(ERROR.into()); }
            self.verify()?;
            Ok(bytes)
        }

        pub(super) fn read(&self, name: &str, reference: &NativeMediaReference) -> Result<Vec<u8>, String> {
            self.verify()?;
            let name = OsStr::new(name);
            let mut file = open_at(&self.media, name, 0, false).map_err(|_| ERROR)?;
            self.read_opened(name, &mut file, reference)
        }

        pub(super) fn write(&self, name: &str, reference: &NativeMediaReference, data: &[u8]) -> Result<(), String> {
            self.verify()?;
            match open_at(&self.media, OsStr::new(name), 0, false) {
                Ok(mut file) => return if self.read_opened(OsStr::new(name), &mut file, reference)? == data { Ok(()) } else { Err(ERROR.into()) },
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {},
                Err(_) => return Err(ERROR.into()),
            }
            // One stage per content identity survives failures and is resumed without
            // allocating another file. Old random stages remain untouched.
            let temporary = format!(".native-media-{}.pending", validate_media_reference(reference)?);
            let temporary_name = OsStr::new(&temporary);
            let mut file = match open_at(&self.media, temporary_name, 2 | CREATE | EXCLUSIVE, true) {
                Ok(file) => file,
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => open_at(&self.media, temporary_name, 2, false).map_err(|_| ERROR)?,
                Err(_) => return Err(ERROR.into()),
            };
            regular_metadata(&file, reference.bytes)?;
            FileExt::try_lock_exclusive(&file).map_err(|_| ERROR)?;
            let current = open_at(&self.media, temporary_name, 0, false).map_err(|_| ERROR)?;
            if !same_file(&file, &current)? { return Err(ERROR.into()); }
            self.verify()?;
            resume_media_staging_file(&mut file, reference, data, regular_metadata)?;
            if self.read_opened(temporary_name, &mut file, reference)? != data { return Err(ERROR.into()); }
            let from = component(temporary_name)?;
            let to = component(OsStr::new(name))?;
            // SAFETY: both names are validated single components relative to the same live
            // directory descriptor. These flags never replace an existing destination.
            #[cfg(target_os = "macos")]
            let published = unsafe { renameatx_np(self.media.as_raw_fd(), from.as_ptr(), self.media.as_raw_fd(), to.as_ptr(), 0x4) };
            #[cfg(target_os = "linux")]
            let published = unsafe { renameat2(self.media.as_raw_fd(), from.as_ptr(), self.media.as_raw_fd(), to.as_ptr(), 1) };
            if published != 0 {
                if std::io::Error::last_os_error().kind() != std::io::ErrorKind::AlreadyExists { return Err(ERROR.into()); }
                return if self.read(name, reference)? == data { Ok(()) } else { Err(ERROR.into()) };
            }
            self.media.sync_all().map_err(|_| ERROR)?;
            let current = open_at(&self.media, OsStr::new(name), 0, false).map_err(|_| ERROR)?;
            if !same_file(&file, &current)? || self.read(name, reference)? != data { return Err(ERROR.into()); }
            self.verify()
        }
    }

    pub(super) fn with_verified_directory<T>(
        root: &Path,
        create: bool,
        verify_owner: impl Fn() -> Result<(), String>,
        work: impl FnOnce(&Directory) -> Result<T, String>,
    ) -> Result<T, String> {
        // 保持清单身份稳定直到最后一次归属复核。外部替换仍由原有文件和目录校验拒绝。
        let gate = crate::project_store::manifest::manifest_gate(root).map_err(|_| ERROR)?;
        let _guard = gate.read().map_err(|_| ERROR)?;
        let directory = Directory::open(root, create)?;
        verify_owner()?;
        directory.verify()?;
        let result = work(&directory)?;
        directory.verify()?;
        verify_owner()?;
        directory.verify()?;
        Ok(result)
    }

    pub(super) fn with_directory<R: Runtime, T>(webview: &Webview<R>, project_id: &str, create: bool,
        work: impl FnOnce(&Directory) -> Result<T, String>) -> Result<T, String> {
        let root = PathBuf::from(media_root(webview, project_id, false, false, None)?);
        with_verified_directory(&root, create, || {
            if media_root(webview, project_id, false, false, None)? != root.to_str().ok_or(ERROR)? {
                return Err(ERROR.into());
            }
            Ok(())
        }, work)
    }
}

pub(crate) fn write_native_project_media<R: Runtime>(webview: Webview<R>, project_id: String, mime_type: String, data: Vec<u8>) -> Result<NativeMediaReference, String> {
    let (extension, limit) = media_format(&mime_type).ok_or(ERROR)?;
    if data.is_empty() || data.len() as u64 > limit { return Err(ERROR.into()); }
    if mime_type == "application/json" { serde_json::from_slice::<serde_json::Value>(&data).map_err(|_| ERROR)?; }
    if mime_type == "image/svg+xml" { crate::file_transfer::validate_svg_image_bytes(&data).map_err(|_| ERROR)?; }
    let sha256 = format!("{:x}", Sha256::digest(&data));
    let reference = NativeMediaReference { relative_path: format!("media/{sha256}.{extension}"), sha256, bytes: data.len() as u64, mime_type };
    let name = validate_media_reference(&reference)?;
    #[cfg(windows)]
    {
        let (media, mut leases) = lease_media_directory(&webview, &project_id, true)?;
        let verify_binding = || {
            let root = media_root(&webview, &project_id, false, false, None)?;
            if media.parent() != Some(Path::new(&root)) { return Err(ERROR.into()); }
            Ok(())
        };
        write_windows_media_file(&media, leases.last_mut().ok_or(ERROR)?, &name, &reference, &data, &verify_binding)?;
        verify_binding()?;
        Ok(reference)
    }
    #[cfg(any(target_os = "macos", all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64"))))]
    { unix_io::with_directory(&webview, &project_id, true, |directory| { directory.write(&name, &reference, &data)?; Ok(reference) }) }
    #[cfg(not(any(windows, target_os = "macos", all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))))]
    { let _ = (webview, project_id, name, reference); Err(ERROR.into()) }
}

#[path = "native_project_media/agent_workspace.rs"]
pub mod agent_workspace;

#[path = "native_project_media/transport.rs"]
mod transport;

#[tauri::command]
pub async fn read_native_project_media<R: Runtime>(webview: Webview<R>, project_id: String, reference: NativeMediaReference, binary: Option<bool>) -> Result<tauri::ipc::Response, String> {
    ensure_trusted_caller(&webview).map_err(|_| ERROR)?;
    let bytes = crate::io_queue::READ.run(ERROR, move || {
        let name = validate_media_reference(&reference)?;
        #[cfg(windows)]
        {
            let (media, _leases) = lease_media_directory(&webview, &project_id, false)?;
            let bytes = read_media_file(&media.join(name), &reference)?;
            media_root(&webview, &project_id, false, false, None)?;
            Ok(bytes)
        }
        #[cfg(any(target_os = "macos", all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64"))))]
        { unix_io::with_directory(&webview, &project_id, false, |directory| directory.read(&name, &reference)) }
        #[cfg(not(any(windows, target_os = "macos", all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))))]
        { let _ = (webview, project_id, name, reference); Err(ERROR.into()) }
    }).await?;
    transport::output(bytes, binary.unwrap_or(false))
}

// 缩略图、视频和插件已在各自的阻塞任务中调用同步核心。只有 IPC 入口在此排队。
pub(crate) mod ipc {
    use super::*;

    #[tauri::command]
    pub async fn resolve_native_project_media_root<R: Runtime>(webview: Webview<R>, project_id: String) -> Result<String, String> {
        ensure_trusted_caller(&webview).map_err(|_| ERROR)?;
        crate::io_queue::ROOT_PROBE.probe(ERROR, move || query_project_storage(&webview, &project_id, || super::resolve_native_project_media_root(webview.clone(), project_id.clone()))).await
    }

    #[tauri::command]
    pub async fn write_native_project_media<R: Runtime>(webview: Webview<R>, request: tauri::ipc::Request<'_>) -> Result<NativeMediaReference, String> {
        ensure_trusted_caller(&webview).map_err(|_| ERROR)?;
        let (project_id, mime_type, data) = transport::input(request.body(), request.headers())?;
        crate::io_queue::NATIVE_WRITE.run(ERROR, move || super::write_native_project_media(webview, project_id, mime_type, data)).await
    }
}

#[cfg(test)]
#[path = "native_project_media/tests.rs"]
mod tests;
