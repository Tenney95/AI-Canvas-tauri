//! Main-window-only registration, leases, sessions, and receipts for the local
//! Antigravity CLI (`agy acp`) external agent.
use super::{antigravity_contract as contract, antigravity_process, antigravity_protocol};
use contract::Model;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
#[cfg(windows)]
use std::os::windows::fs::OpenOptionsExt;
use tauri::{ipc::Channel, AppHandle, Manager, Webview};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

const MAX_RUNS: usize = 128;
const MAX_CONCURRENT_RUNS: usize = 2;
const MAX_EXECUTABLE_BYTES: u64 = 512 * 1024 * 1024;
#[cfg(windows)]
const SNAPSHOT_EXECUTABLE: &str = "agy.exe";
#[cfg(not(windows))]
const SNAPSHOT_EXECUTABLE: &str = "agy";

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Registration {
    version: String,
    executable: PathBuf,
    digest: String,
    enabled: bool,
    #[serde(default)]
    auth_mode: AuthMode,
    #[serde(default)]
    google_connected: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    account_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    google_session_nonce: Option<String>,
}

#[derive(Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AuthMode {
    #[default]
    Google,
    ApiKey,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AccountAction {
    Login,
    Cancel,
    Disconnect,
    UseApiKey,
    UseGoogle,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AntigravityRequest {
    provider_id: String,
    pub invocation_id: String,
    project_id: String,
    conversation_id: String,
    task_id: String,
    stage_id: String,
    run_revision: u64,
    pub model_id: String,
    pub effort: Option<String>,
    expected_fingerprint: String,
    pub system_prompt: String,
    pub user_prompt: String,
    pub max_output_chars: usize,
    pub output_schema: Option<Value>,
    #[serde(default)]
    pub direct_chat: bool,
    chat_session_id: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityResult {
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    pub usage_known: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityProgress {
    pub invocation_id: String,
    pub phase: String,
    pub elapsed_ms: u64,
    pub output_chars: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delta: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeStatus {
    provider_id: &'static str,
    registered: bool,
    enabled: bool,
    configured: bool,
    compatible: bool,
    available: bool,
    version: Option<String>,
    execution_fingerprint: Option<String>,
    active_runs: usize,
    capabilities: Value,
    models: Vec<Model>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model_catalog_error: Option<&'static str>,
    auth_mode: AuthMode,
    api_key_configured: bool,
    account_connected: bool,
    account_label: Option<String>,
    revocation_unconfirmed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error_code: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Collection {
    invocation_id: String,
    status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    turn_submitted: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<AntigravityResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error_code: Option<String>,
}

struct RunRecord {
    direct: bool,
    cancellation: Arc<AtomicBool>,
    turn_submitted: Arc<AtomicBool>,
    collection: Collection,
    created: Instant,
}

#[derive(Default)]
struct RuntimeData {
    generation: u64,
    runs: HashMap<String, RunRecord>,
    retired: std::collections::HashSet<[u8; 32]>,
}

impl RuntimeData {
    fn seen(&self, id: &str) -> bool {
        let digest: [u8; 32] = Sha256::digest(id).into();
        self.runs.contains_key(id) || self.retired.contains(&digest)
    }

    fn reserve_receipt(&mut self) -> Result<(), String> {
        if self.runs.len() < MAX_RUNS {
            return Ok(());
        }
        if self.retired.len() >= 8192 {
            return Err("ANTIGRAVITY_SESSION_LIMIT".into());
        }
        let id = self
            .runs
            .iter()
            .filter(|(_, r)| {
                r.direct
                    && r.collection.status != "running"
                    && r.created.elapsed() > Duration::from_secs(600)
            })
            .min_by_key(|(_, r)| r.created)
            .map(|(id, _)| id.clone())
            .ok_or("ANTIGRAVITY_SESSION_LIMIT")?;
        self.retired.insert(Sha256::digest(&id).into());
        self.runs.remove(&id);
        Ok(())
    }
}

#[derive(Default)]
struct ModelCatalog {
    fingerprint: String,
    models: Vec<Model>,
    failed: bool,
}

impl ModelCatalog {
    fn refresh(
        &mut self,
        fingerprint: &str,
        force: bool,
        discover: impl FnOnce() -> Result<Vec<Model>, String>,
    ) {
        if self.fingerprint != fingerprint {
            *self = Self {
                fingerprint: fingerprint.into(),
                ..Self::default()
            };
        }
        if !force && !self.models.is_empty() {
            return;
        }
        match discover() {
            Ok(models) if !models.is_empty() => {
                self.models = models;
                self.failed = false;
            }
            _ => self.failed = true,
        }
    }

    fn seed(&mut self, fingerprint: &str, models: Vec<Model>) {
        if !models.is_empty() {
            self.fingerprint = fingerprint.into();
            self.models = models;
            self.failed = false;
        }
    }

    fn clear(&mut self) {
        *self = Self::default();
    }

    fn selected(&self, fingerprint: &str, id: &str) -> Result<Model, String> {
        if self.fingerprint != fingerprint || self.models.is_empty() {
            return Err("ANTIGRAVITY_MODEL_CATALOG_UNAVAILABLE".into());
        }
        contract::select_model(&self.models, id).cloned()
    }
}

#[derive(Default)]
pub struct AntigravityRuntimeState {
    catalog: Mutex<ModelCatalog>,
    data: Mutex<RuntimeData>,
    registration: Mutex<()>,
    login: Mutex<Option<Arc<AtomicBool>>>,
}

pub struct ChatSession {
    pub root: PathBuf,
    _lease: File,
    pub session_id: Option<String>,
}

#[cfg(unix)]
impl Drop for ChatSession {
    fn drop(&mut self) {
        // A duplicate descriptor can outlive the session that owns the lock.
        let _ = fs2::FileExt::unlock(&self._lease);
    }
}

fn chat_scope(identity: &str, project: &str, conversation: &str, first_message: &str) -> String {
    let mut hash = Sha256::new();
    for part in ["acp-chat-v1", identity, project, conversation, first_message] {
        hash.update((part.len() as u64).to_le_bytes());
        hash.update(part.as_bytes());
    }
    format!("chat-{:x}", hash.finalize())
}

fn valid_acp_session_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 256
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.' | b':'))
}

fn remove_generated(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(m) if m.is_file() && !link(&m) => {
            fs::remove_file(path).map_err(|_| "ANTIGRAVITY_CHAT_STATE_INVALID".into())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        _ => Err("ANTIGRAVITY_CHAT_STATE_INVALID".into()),
    }
}

impl ChatSession {
    fn open(
        private: &Path,
        identity: &str,
        project: &str,
        conversation: &str,
        first: &str,
    ) -> Result<Self, String> {
        let invalid = "ANTIGRAVITY_CHAT_STATE_INVALID";
        let parent = private.join("runs");
        plain_directory(&parent)?;
        let parent = parent.canonicalize().map_err(|_| invalid)?;
        let root = parent.join(chat_scope(identity, project, conversation, first));
        plain_directory(&root)?;
        if root.canonicalize().map_err(|_| invalid)? != root {
            return Err(invalid.into());
        }
        #[cfg(unix)]
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).map_err(|_| invalid)?;
        let lock = root.join("chat.lock");
        if fs::symlink_metadata(&lock).is_ok_and(|m| !m.is_file() || link(&m)) {
            return Err(invalid.into());
        }
        let lease = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(lock)
            .map_err(|_| invalid)?;
        fs2::FileExt::try_lock_exclusive(&lease).map_err(|_| "ANTIGRAVITY_CHAT_BUSY")?;
        let path = root.join("session.id");
        let session_id = match fs::symlink_metadata(&path) {
            Ok(m) if m.is_file() && !link(&m) && m.len() <= 256 => {
                let mut id = String::new();
                File::open(&path)
                    .and_then(|file| file.take(257).read_to_string(&mut id))
                    .map_err(|_| invalid)?;
                if !valid_acp_session_id(&id) {
                    return Err(invalid.into());
                }
                Some(id)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            _ => return Err(invalid.into()),
        };
        Ok(Self {
            root,
            _lease: lease,
            session_id,
        })
    }

    pub fn bind(&self, id: &str) -> Result<(), String> {
        let invalid = "ANTIGRAVITY_CHAT_STATE_INVALID";
        if !valid_acp_session_id(id) {
            return Err(invalid.into());
        }
        if let Some(expected) = &self.session_id {
            return if expected == id {
                Ok(())
            } else {
                Err("ANTIGRAVITY_PROTOCOL_IDENTITY".into())
            };
        }
        let staging = self.root.join("session.staging");
        remove_generated(&staging)?;
        let mut file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&staging)
            .map_err(|_| invalid)?;
        file.write_all(id.as_bytes())
            .and_then(|_| file.sync_all())
            .map_err(|_| invalid)?;
        drop(file);
        fs::rename(staging, self.root.join("session.id")).map_err(|_| invalid.into())
    }
}

fn caller(webview: &Webview) -> Result<(), String> {
    crate::path_policy::ensure_trusted_caller(webview)
        .map_err(|_| "ANTIGRAVITY_CALLER_REJECTED")?;
    if webview.label() != "main" {
        return Err("ANTIGRAVITY_CALLER_REJECTED".into());
    }
    Ok(())
}

fn link(metadata: &fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        false
    }
}

fn plain_directory(path: &Path) -> Result<(), String> {
    if let Ok(metadata) = fs::symlink_metadata(path) {
        if !metadata.is_dir() || link(&metadata) {
            return Err("ANTIGRAVITY_PRIVATE_PATH_INVALID".into());
        }
    } else {
        fs::create_dir(path).map_err(|_| "ANTIGRAVITY_PRIVATE_PATH_INVALID")?;
    }
    Ok(())
}

pub fn protect_private_dir<R: tauri::Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    use tauri_plugin_fs::FsExt;
    let root = crate::agent_package::agent_private_dir(app)?.join("external-antigravity");
    app.fs_scope()
        .forbid_directory(&root, true)
        .map_err(|_| "ANTIGRAVITY_PRIVATE_PATH_INVALID")?;
    app.asset_protocol_scope()
        .forbid_directory(&root, true)
        .map_err(|_| "ANTIGRAVITY_PRIVATE_PATH_INVALID")?;
    Ok(())
}

fn private_root(app: &AppHandle) -> Result<PathBuf, String> {
    let parent = crate::agent_package::agent_private_dir(app)
        .map_err(|_| "ANTIGRAVITY_PRIVATE_PATH_INVALID")?;
    if let Some(app_data) = parent.parent() {
        fs::create_dir_all(app_data).map_err(|_| "ANTIGRAVITY_PRIVATE_PATH_INVALID")?;
    }
    plain_directory(&parent)?;
    let root = parent.join("external-antigravity");
    plain_directory(&root)?;
    Ok(root)
}

fn google_home_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let root = private_root(app)?
        .canonicalize()
        .map_err(|_| "ANTIGRAVITY_PRIVATE_PATH_INVALID")?;
    let home = root.join("google-home");
    plain_directory(&home)?;
    #[cfg(unix)]
    fs::set_permissions(&home, fs::Permissions::from_mode(0o700))
        .map_err(|_| "ANTIGRAVITY_PRIVATE_PATH_INVALID")?;
    home.canonicalize()
        .map_err(|_| "ANTIGRAVITY_PRIVATE_PATH_INVALID".into())
}

fn write_restricted_cli_settings(home: &Path, use_api_key: bool) -> Result<(), String> {
    let gemini_dir = home.join(".gemini");
    plain_directory(&gemini_dir)?;
    let cli_dir = gemini_dir.join("antigravity-cli");
    plain_directory(&cli_dir)?;
    let target = cli_dir.join("settings.json");
    let staging = cli_dir.join("settings.staging");
    remove_generated(&staging)?;
    let bytes = serde_json::to_vec_pretty(&contract::restricted_settings(use_api_key))
        .map_err(|_| "ANTIGRAVITY_PRIVATE_PATH_INVALID")?;
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&staging)
        .map_err(|_| "ANTIGRAVITY_PRIVATE_PATH_INVALID")?;
    file.write_all(&bytes)
        .and_then(|_| file.sync_all())
        .map_err(|_| "ANTIGRAVITY_PRIVATE_PATH_INVALID")?;
    drop(file);
    if target.exists() {
        let meta = fs::symlink_metadata(&target).map_err(|_| "ANTIGRAVITY_PRIVATE_PATH_INVALID")?;
        if !meta.is_file() || link(&meta) {
            return Err("ANTIGRAVITY_PRIVATE_PATH_INVALID".into());
        }
    }
    fs::rename(&staging, &target).map_err(|_| "ANTIGRAVITY_PRIVATE_PATH_INVALID".into())
}

fn checked_file(path: &Path, max_bytes: u64) -> Result<File, String> {
    let metadata = fs::symlink_metadata(path).map_err(|_| "ANTIGRAVITY_FILE_UNAVAILABLE")?;
    if !metadata.is_file() || link(&metadata) || metadata.len() > max_bytes {
        return Err("ANTIGRAVITY_FILE_REJECTED".into());
    }
    File::open(path).map_err(|_| "ANTIGRAVITY_FILE_UNAVAILABLE".into())
}

fn registration(app: &AppHandle) -> Result<Option<Registration>, String> {
    let root = private_root(app)?;
    let path = root.join("registration.json");
    let backup = root.join("registration.backup");
    let recovering = !path.exists();
    let source = if path.exists() {
        path
    } else if backup.exists() {
        backup
    } else {
        return Ok(None);
    };
    let mut text = String::new();
    checked_file(&source, 32 * 1024)?
        .read_to_string(&mut text)
        .map_err(|_| "ANTIGRAVITY_REGISTRATION_CORRUPT")?;
    let mut value: Registration =
        serde_json::from_str(&text).map_err(|_| "ANTIGRAVITY_REGISTRATION_CORRUPT")?;
    if !contract::valid_version(&value.version)
        || value.digest.len() != 64
        || !value.digest.bytes().all(|c| c.is_ascii_hexdigit())
        || !value.executable.is_absolute()
    {
        return Err("ANTIGRAVITY_REGISTRATION_CORRUPT".into());
    }
    if recovering {
        value.enabled = false;
    }
    Ok(Some(value))
}

fn persist_registration(app: &AppHandle, value: &Registration) -> Result<(), String> {
    let root = private_root(app)?;
    let target = root.join("registration.json");
    let staging = root.join("registration.staging");
    let backup = root.join("registration.backup");
    if staging.exists() {
        checked_file(&staging, 32 * 1024)?;
        fs::remove_file(&staging).map_err(|_| "ANTIGRAVITY_REGISTRATION_SAVE_FAILED")?;
    }
    let bytes = serde_json::to_vec(value).map_err(|_| "ANTIGRAVITY_REGISTRATION_SAVE_FAILED")?;
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&staging)
        .map_err(|_| "ANTIGRAVITY_REGISTRATION_SAVE_FAILED")?;
    file.write_all(&bytes)
        .and_then(|_| file.sync_all())
        .map_err(|_| "ANTIGRAVITY_REGISTRATION_SAVE_FAILED")?;
    drop(file);
    if backup.exists() {
        checked_file(&backup, 32 * 1024)?;
        fs::remove_file(&backup).map_err(|_| "ANTIGRAVITY_REGISTRATION_SAVE_FAILED")?;
    }
    if target.exists() {
        checked_file(&target, 32 * 1024)?;
        fs::rename(&target, &backup).map_err(|_| "ANTIGRAVITY_REGISTRATION_SAVE_FAILED")?;
    }
    if fs::rename(&staging, &target).is_err() {
        if backup.exists() {
            let _ = fs::rename(&backup, &target);
        }
        return Err("ANTIGRAVITY_REGISTRATION_SAVE_FAILED".into());
    }
    if backup.exists() {
        let _ = fs::remove_file(backup);
    }
    Ok(())
}

fn checked_binary_file(path: &Path) -> Result<File, String> {
    let mut cursor = Some(path);
    while let Some(current) = cursor {
        let metadata =
            fs::symlink_metadata(current).map_err(|_| "ANTIGRAVITY_EXECUTABLE_UNAVAILABLE")?;
        if link(&metadata) {
            return Err("ANTIGRAVITY_EXECUTABLE_REJECTED".into());
        }
        cursor = current.parent();
    }
    let name = path
        .file_name()
        .and_then(|v| v.to_str())
        .unwrap_or_default();
    #[cfg(windows)]
    if !name.eq_ignore_ascii_case("agy.exe") {
        return Err("ANTIGRAVITY_EXECUTABLE_REJECTED".into());
    }
    #[cfg(not(windows))]
    if name != "agy" {
        return Err("ANTIGRAVITY_EXECUTABLE_REJECTED".into());
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    options.share_mode(0x00000001).custom_flags(0x00200000);
    let mut file = options
        .open(path)
        .map_err(|_| "ANTIGRAVITY_EXECUTABLE_UNAVAILABLE")?;
    let metadata = file
        .metadata()
        .map_err(|_| "ANTIGRAVITY_EXECUTABLE_UNAVAILABLE")?;
    if !metadata.is_file() || link(&metadata) || metadata.len() > MAX_EXECUTABLE_BYTES {
        return Err("ANTIGRAVITY_EXECUTABLE_REJECTED".into());
    }
    let mut magic = [0_u8; 4];
    file.read_exact(&mut magic)
        .map_err(|_| "ANTIGRAVITY_EXECUTABLE_REJECTED")?;
    #[cfg(windows)]
    let native = magic.starts_with(b"MZ");
    #[cfg(target_os = "linux")]
    let native = magic == [0x7f, b'E', b'L', b'F'];
    #[cfg(target_os = "macos")]
    let native = matches!(
        magic,
        [0xcf, 0xfa, 0xed, 0xfe]
            | [0xfe, 0xed, 0xfa, 0xcf]
            | [0xca, 0xfe, 0xba, 0xbe]
            | [0xca, 0xfe, 0xba, 0xbf]
    );
    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    let native = false;
    if !native {
        return Err("ANTIGRAVITY_EXECUTABLE_REJECTED".into());
    }
    file.seek(SeekFrom::Start(0))
        .map_err(|_| "ANTIGRAVITY_EXECUTABLE_UNAVAILABLE")?;
    Ok(file)
}

fn copy_executable(
    source: &mut impl Read,
    target: &mut impl Write,
    cancellation: &AtomicBool,
    max_bytes: u64,
) -> Result<String, String> {
    let mut digest = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    let mut total = 0_u64;
    loop {
        if cancellation.load(Ordering::Acquire) {
            return Err("ANTIGRAVITY_CANCELLED".into());
        }
        let count = source
            .read(&mut buffer)
            .map_err(|_| "ANTIGRAVITY_EXECUTABLE_UNAVAILABLE")?;
        if cancellation.load(Ordering::Acquire) {
            return Err("ANTIGRAVITY_CANCELLED".into());
        }
        if count == 0 {
            break;
        }
        total = total
            .checked_add(count as u64)
            .ok_or("ANTIGRAVITY_EXECUTABLE_REJECTED")?;
        if total > max_bytes {
            return Err("ANTIGRAVITY_EXECUTABLE_REJECTED".into());
        }
        target
            .write_all(&buffer[..count])
            .map_err(|_| "ANTIGRAVITY_PRIVATE_PATH_INVALID")?;
        digest.update(&buffer[..count]);
    }
    Ok(format!("{:x}", digest.finalize()))
}

fn binary_digest(path: &Path) -> Result<String, String> {
    let mut file = checked_binary_file(path)?;
    copy_executable(
        &mut file,
        &mut std::io::sink(),
        &AtomicBool::new(false),
        MAX_EXECUTABLE_BYTES,
    )
}

fn new_session_nonce() -> Result<String, String> {
    let bytes = crate::secure_random::random_bytes::<32>()
        .map_err(|_| "ANTIGRAVITY_STATE_UNAVAILABLE")?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

fn fingerprint(registration: &Registration, identity: &str) -> String {
    let mut digest = Sha256::new();
    digest.update(contract::PROVIDER_ID.as_bytes());
    digest.update([0]);
    digest.update(&registration.version);
    digest.update([0]);
    digest.update(&registration.digest);
    digest.update([0]);
    digest.update(match registration.auth_mode {
        AuthMode::Google => b"google\0".as_slice(),
        AuthMode::ApiKey => b"apiKey\0".as_slice(),
    });
    digest.update(identity);
    format!("{:x}", digest.finalize())
}

fn secret(app: &AppHandle) -> Result<Option<String>, String> {
    crate::secret_store::read_internal_secret_sync(app, contract::SECRET_KEY)
        .map_err(|_| "ANTIGRAVITY_SECRET_UNAVAILABLE".into())
}

fn credential_identity(app: &AppHandle, reg: &Registration) -> Result<String, String> {
    match reg.auth_mode {
        AuthMode::ApiKey => secret(app)?
            .filter(|v| !v.trim().is_empty())
            .ok_or_else(|| "ANTIGRAVITY_KEY_NOT_CONFIGURED".into()),
        AuthMode::Google => {
            if !reg.google_connected {
                return Err("ANTIGRAVITY_ACCOUNT_REQUIRED".into());
            }
            reg.google_session_nonce
                .clone()
                .filter(|v| !v.is_empty())
                .ok_or_else(|| "ANTIGRAVITY_ACCOUNT_REQUIRED".into())
        }
    }
}

struct ExecutableSnapshot {
    executable: PathBuf,
    _identity: File,
}

struct Workspace {
    root: PathBuf,
    parent: PathBuf,
    home: PathBuf,
    cwd: PathBuf,
}

impl Workspace {
    fn reopen(chat: &ChatSession, persistent_home: Option<PathBuf>) -> Result<Self, String> {
        let root = chat.root.clone();
        let parent = root
            .parent()
            .ok_or("ANTIGRAVITY_PRIVATE_PATH_INVALID")?
            .to_path_buf();
        let home = match persistent_home {
            Some(path) => path,
            None => {
                let h = root.join("home");
                plain_directory(&h)?;
                h
            }
        };
        let cwd = root.join("work");
        plain_directory(&cwd)?;
        remove_generated(&root.join(SNAPSHOT_EXECUTABLE))?;
        Ok(Self {
            root,
            parent,
            home,
            cwd,
        })
    }

    fn create(app: &AppHandle, persistent_home: Option<PathBuf>) -> Result<Self, String> {
        let parent = private_root(app)?.join("runs");
        plain_directory(&parent)?;
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| "ANTIGRAVITY_PRIVATE_PATH_INVALID")?
            .as_nanos();
        let parent = parent
            .canonicalize()
            .map_err(|_| "ANTIGRAVITY_PRIVATE_PATH_INVALID")?;
        let root = parent.join(format!("run-{}-{nonce}", std::process::id()));
        #[cfg(not(unix))]
        fs::create_dir(&root).map_err(|_| "ANTIGRAVITY_PRIVATE_PATH_INVALID")?;
        #[cfg(unix)]
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&root)
            .map_err(|_| "ANTIGRAVITY_PRIVATE_PATH_INVALID")?;
        let home = match persistent_home {
            Some(path) => path,
            None => {
                let h = root.join("home");
                plain_directory(&h)?;
                h
            }
        };
        let cwd = root.join("work");
        plain_directory(&cwd)?;
        #[cfg(unix)]
        for directory in [&root, &home, &cwd] {
            fs::set_permissions(directory, fs::Permissions::from_mode(0o700))
                .map_err(|_| "ANTIGRAVITY_PRIVATE_PATH_INVALID")?;
        }
        Ok(Self {
            root,
            parent,
            home,
            cwd,
        })
    }

    fn snapshot_executable(
        &self,
        source: &mut File,
        digest: &str,
        cancellation: &AtomicBool,
    ) -> Result<ExecutableSnapshot, String> {
        if cancellation.load(Ordering::Acquire) {
            return Err("ANTIGRAVITY_CANCELLED".into());
        }
        if self.root.parent() != Some(self.parent.as_path())
            || !self.parent.canonicalize().is_ok_and(|p| p == self.parent)
            || !self.root.canonicalize().is_ok_and(|p| p == self.root)
            || !fs::symlink_metadata(&self.root).is_ok_and(|m| m.is_dir() && !link(&m))
        {
            return Err("ANTIGRAVITY_PRIVATE_PATH_INVALID".into());
        }
        let executable = self.root.join(SNAPSHOT_EXECUTABLE);
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(windows)]
        options.share_mode(0);
        #[cfg(unix)]
        options.mode(0o600);
        let mut snapshot = options
            .open(&executable)
            .map_err(|_| "ANTIGRAVITY_PRIVATE_PATH_INVALID")?;
        source
            .seek(SeekFrom::Start(0))
            .map_err(|_| "ANTIGRAVITY_EXECUTABLE_UNAVAILABLE")?;
        if copy_executable(source, &mut snapshot, cancellation, MAX_EXECUTABLE_BYTES)? != digest {
            return Err("ANTIGRAVITY_IDENTITY_CHANGED".into());
        }
        snapshot
            .sync_all()
            .map_err(|_| "ANTIGRAVITY_PRIVATE_PATH_INVALID")?;
        #[cfg(unix)]
        snapshot
            .set_permissions(fs::Permissions::from_mode(0o500))
            .map_err(|_| "ANTIGRAVITY_PRIVATE_PATH_INVALID")?;
        drop(snapshot);
        let mut identity = checked_binary_file(&executable)?;
        if copy_executable(&mut identity, &mut std::io::sink(), cancellation, MAX_EXECUTABLE_BYTES)?
            != digest
        {
            return Err("ANTIGRAVITY_IDENTITY_CHANGED".into());
        }
        Ok(ExecutableSnapshot {
            executable,
            _identity: identity,
        })
    }
}

impl Drop for Workspace {
    fn drop(&mut self) {
        if self.root.parent() == Some(self.parent.as_path())
            && self.parent.file_name().is_some_and(|name| name == "runs")
            && self.parent.canonicalize().is_ok_and(|p| p == self.parent)
            && self
                .root
                .canonicalize()
                .is_ok_and(|p| p.parent() == Some(self.parent.as_path()) && p == self.root)
            && fs::symlink_metadata(&self.root).is_ok_and(|m| m.is_dir() && !link(&m))
        {
            if self
                .root
                .file_name()
                .and_then(|s| s.to_str())
                .is_some_and(|n| n.starts_with("chat-"))
            {
                let _ = remove_generated(&self.root.join(SNAPSHOT_EXECUTABLE));
            } else {
                let _ = fs::remove_dir_all(&self.root);
            }
        }
    }
}

fn discover_models(
    app: &AppHandle,
    reg: &Registration,
    api_key: Option<&str>,
) -> Result<antigravity_protocol::DiscoveryReport, String> {
    let persistent_home = if api_key.is_none() {
        Some(google_home_dir(app)?)
    } else {
        None
    };
    let workspace = Workspace::create(app, persistent_home)?;
    write_restricted_cli_settings(&workspace.home, api_key.is_some())?;
    let mut source = checked_binary_file(&reg.executable)?;
    let snapshot =
        workspace.snapshot_executable(&mut source, &reg.digest, &AtomicBool::new(false))?;
    drop(source);
    antigravity_protocol::discover_models(&snapshot.executable, &workspace.home, &workspace.cwd, api_key)
}

fn status(app: &AppHandle) -> RuntimeStatus {
    status_with_catalog(app, None)
}

fn status_with_catalog(app: &AppHandle, refresh: Option<bool>) -> RuntimeStatus {
    let mut selected = None;
    let mut result = RuntimeStatus {
        provider_id: contract::PROVIDER_ID,
        registered: false,
        enabled: false,
        configured: false,
        compatible: false,
        available: false,
        version: None,
        execution_fingerprint: None,
        active_runs: 0,
        auth_mode: AuthMode::Google,
        api_key_configured: false,
        account_connected: false,
        account_label: None,
        revocation_unconfirmed: false,
        capabilities: contract::capabilities(),
        models: Vec::new(),
        model_catalog_error: None,
        error_code: None,
    };
    if let Ok(data) = app.state::<AntigravityRuntimeState>().data.lock() {
        result.active_runs = data
            .runs
            .values()
            .filter(|run| run.collection.status == "running")
            .count();
    }
    let key = match secret(app) {
        Ok(value) => value.filter(|v| !v.trim().is_empty()),
        Err(error) => {
            result.error_code = Some(error);
            None
        }
    };
    result.api_key_configured = key.is_some();
    match registration(app) {
        Ok(Some(value)) => {
            result.registered = true;
            result.enabled = value.enabled;
            result.version = Some(value.version.clone());
            result.compatible =
                binary_digest(&value.executable).is_ok_and(|digest| digest == value.digest);
            if !result.compatible {
                result.error_code = Some("ANTIGRAVITY_IDENTITY_CHANGED".into());
            }
            result.auth_mode = value.auth_mode;
            result.account_connected = value.google_connected;
            result.account_label = value.account_label.clone();
            let identity = match value.auth_mode {
                AuthMode::ApiKey => key.clone(),
                AuthMode::Google => {
                    if value.google_connected {
                        value.google_session_nonce.clone().filter(|v| !v.is_empty())
                    } else {
                        None
                    }
                }
            };
            result.configured = identity.is_some();
            if let Some(identity) = identity {
                result.execution_fingerprint = Some(fingerprint(&value, &identity));
            }
            selected = Some(value);
        }
        Ok(None) => {
            result
                .error_code
                .get_or_insert("ANTIGRAVITY_NOT_REGISTERED".into());
        }
        Err(error) => {
            result.error_code = Some(error);
        }
    }
    if result.error_code.is_none() && !result.configured {
        result.error_code = Some(
            if result.auth_mode == AuthMode::Google {
                "ANTIGRAVITY_ACCOUNT_REQUIRED"
            } else {
                "ANTIGRAVITY_KEY_NOT_CONFIGURED"
            }
            .into(),
        );
    }
    if result.error_code.is_none() && !result.enabled {
        result.error_code = Some("ANTIGRAVITY_DISABLED".into());
    }
    result.available = result.registered
        && result.enabled
        && result.configured
        && result.compatible
        && result.error_code.is_none();

    if result.available {
        if let (Some(fp), Some(mut reg)) = (result.execution_fingerprint.clone(), selected) {
            let api_key_ref = (reg.auth_mode == AuthMode::ApiKey)
                .then_some(key.as_deref())
                .flatten();
            let runtime = app.state::<AntigravityRuntimeState>();
            let mut auth_revoked = false;
            if let Ok(mut cache) = runtime.catalog.lock() {
                if let Some(force) = refresh {
                    let mut discovered_label = None;
                    cache.refresh(&fp, force, || match discover_models(app, &reg, api_key_ref) {
                        Ok(report) => {
                            discovered_label = report.account_label;
                            Ok(report.models)
                        }
                        Err(error) if error == "ANTIGRAVITY_ACCOUNT_REQUIRED" => {
                            auth_revoked = true;
                            Err(error)
                        }
                        Err(error) => Err(error),
                    });
                    if let Some(label) = discovered_label {
                        if reg.account_label.as_deref() != Some(label.as_str()) {
                            reg.account_label = Some(label.clone());
                            let _ = persist_registration(app, &reg);
                            result.account_label = Some(label);
                        }
                    }
                    if auth_revoked {
                        cache.clear();
                    }
                }
                if cache.fingerprint == fp {
                    result.models = cache.models.clone();
                    if cache.failed {
                        result.model_catalog_error = Some("ANTIGRAVITY_MODEL_CATALOG_UNAVAILABLE");
                    }
                }
            } else {
                result.model_catalog_error = Some("ANTIGRAVITY_MODEL_CATALOG_UNAVAILABLE");
            }
            if auth_revoked && reg.auth_mode == AuthMode::Google {
                reg.google_connected = false;
                reg.enabled = false;
                let _ = persist_registration(app, &reg);
                result.account_connected = false;
                result.configured = false;
                result.enabled = false;
                result.available = false;
                result.models.clear();
                result.model_catalog_error = None;
                result.error_code = Some("ANTIGRAVITY_ACCOUNT_REQUIRED".into());
            }
        }
    }
    result
}

fn cancel_all(app: &AppHandle) {
    if let Ok(mut data) = app.state::<AntigravityRuntimeState>().data.lock() {
        data.generation = data.generation.wrapping_add(1);
        for run in data.runs.values_mut() {
            run.cancellation.store(true, Ordering::Release);
            if run.collection.result.take().is_some() {
                run.collection.status = "unknown".into();
                run.collection.error_code = Some("ANTIGRAVITY_IDENTITY_CHANGED".into());
            }
        }
    }
}

fn cancel_login(state: &AntigravityRuntimeState) {
    if let Ok(slot) = state.login.lock() {
        if let Some(active) = slot.as_ref() {
            active.store(true, Ordering::Release);
        }
    }
}

pub fn shutdown(app: &AppHandle) {
    cancel_login(&app.state::<AntigravityRuntimeState>());
    cancel_all(app);
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline {
        let active = app
            .state::<AntigravityRuntimeState>()
            .data
            .lock()
            .map(|data| data.runs.values().any(|run| run.collection.status == "running"))
            .unwrap_or(false);
        if !active {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[cfg(windows)]
fn windows_registry_path(
    hive: windows::Win32::System::Registry::HKEY,
    subkey: &str,
) -> Option<std::ffi::OsString> {
    use std::ffi::{OsStr, OsString};
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use windows::{
        core::PCWSTR,
        Win32::{
            Foundation::ERROR_SUCCESS,
            System::Registry::{
                RegGetValueW, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ, RRF_ZEROONFAILURE,
            },
        },
    };
    const MAX_PATH_BYTES: u32 = 128 * 1024;
    let subkey_wide: Vec<u16> = OsStr::new(subkey)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let value_wide: Vec<u16> = OsStr::new("Path")
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let flags = RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | RRF_ZEROONFAILURE;
    let mut byte_count = 0u32;
    let first = unsafe {
        RegGetValueW(
            hive,
            PCWSTR(subkey_wide.as_ptr()),
            PCWSTR(value_wide.as_ptr()),
            flags,
            None,
            None,
            Some(&mut byte_count),
        )
    };
    if first != ERROR_SUCCESS
        || byte_count == 0
        || byte_count > MAX_PATH_BYTES
        || byte_count % 2 != 0
    {
        return None;
    }
    let mut buffer = vec![0u16; (byte_count / 2) as usize];
    let second = unsafe {
        RegGetValueW(
            hive,
            PCWSTR(subkey_wide.as_ptr()),
            PCWSTR(value_wide.as_ptr()),
            flags,
            None,
            Some(buffer.as_mut_ptr().cast()),
            Some(&mut byte_count),
        )
    };
    if second != ERROR_SUCCESS || byte_count % 2 != 0 {
        return None;
    }
    let written = (byte_count / 2) as usize;
    if written > buffer.len() {
        return None;
    }
    buffer.truncate(written);
    while buffer.last() == Some(&0) {
        buffer.pop();
    }
    if buffer.is_empty() {
        return None;
    }
    Some(OsString::from_wide(&buffer))
}

fn installed_binary() -> Result<PathBuf, String> {
    let mut candidates = Vec::new();
    #[cfg(windows)]
    {
        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
            candidates.push(PathBuf::from(local_app_data).join("agy").join("bin").join(SNAPSHOT_EXECUTABLE));
        }
        if let Some(profile) = std::env::var_os("USERPROFILE") {
            candidates.push(PathBuf::from(profile).join(".local").join("bin").join(SNAPSHOT_EXECUTABLE));
        }
    }
    #[cfg(not(windows))]
    {
        if let Some(home) = std::env::var_os("HOME") {
            candidates.push(PathBuf::from(home).join(".local").join("bin").join(SNAPSHOT_EXECUTABLE));
        }
    }
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths).filter(|p| p.is_absolute()) {
            candidates.push(dir.join(SNAPSHOT_EXECUTABLE));
        }
    }
    #[cfg(windows)]
    {
        use windows::Win32::System::Registry::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
        for (hive, subkey) in [
            (HKEY_CURRENT_USER, "Environment"),
            (
                HKEY_LOCAL_MACHINE,
                r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment",
            ),
        ] {
            if let Some(paths) = windows_registry_path(hive, subkey) {
                for dir in std::env::split_paths(&paths).filter(|p| p.is_absolute()) {
                    candidates.push(dir.join(SNAPSHOT_EXECUTABLE));
                }
            }
        }
    }
    candidates
        .into_iter()
        .find(|p| p.is_absolute() && checked_binary_file(p).is_ok())
        .ok_or_else(|| "ANTIGRAVITY_NOT_DETECTED".into())
}

fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 200
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.' | b':'))
}

fn safe_schema(value: &Value, depth: usize) -> bool {
    if depth > 16 {
        return false;
    }
    match value {
        Value::Object(fields) => {
            fields.len() <= 128
                && fields.iter().all(|(key, value)| {
                    (key != "$ref" || value.as_str().is_some_and(|v| v.starts_with('#')))
                        && safe_schema(value, depth + 1)
                })
        }
        Value::Array(items) => {
            items.len() <= 128 && items.iter().all(|v| safe_schema(v, depth + 1))
        }
        _ => true,
    }
}

fn validate_request(request: &AntigravityRequest) -> Result<(), String> {
    if request.provider_id != contract::PROVIDER_ID
        || ![
            &request.invocation_id,
            &request.project_id,
            &request.conversation_id,
            &request.task_id,
            &request.stage_id,
        ]
        .iter()
        .all(|v| valid_id(v))
        || request.run_revision == 0
        || request.run_revision > 9_007_199_254_740_991
        || !contract::valid_model_id(&request.model_id)
        || request
            .effort
            .as_deref()
            .is_some_and(|effort| !request.direct_chat || !contract::valid_effort(effort))
        || !(2000..=64000).contains(&request.max_output_chars)
        || request.expected_fingerprint.len() != 64
        || request.system_prompt.len() + request.user_prompt.len() > contract::MAX_PROMPT_BYTES
        || request.user_prompt.trim().is_empty()
    {
        return Err("ANTIGRAVITY_INPUT_REJECTED".into());
    }
    if request.direct_chat != request.chat_session_id.is_some()
        || request
            .chat_session_id
            .as_deref()
            .is_some_and(|id| !valid_id(id))
        || (request.direct_chat
            && (request.stage_id != "chat"
                || request.output_schema.is_some()
                || !request.system_prompt.is_empty()))
    {
        return Err("ANTIGRAVITY_INPUT_REJECTED".into());
    }
    if let Some(schema) = &request.output_schema {
        if !schema.is_object()
            || serde_json::to_vec(schema)
                .map_err(|_| "ANTIGRAVITY_SCHEMA_REJECTED")?
                .len()
                > contract::MAX_SCHEMA_BYTES
            || !safe_schema(schema, 0)
        {
            return Err("ANTIGRAVITY_SCHEMA_REJECTED".into());
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn antigravity_runtime_status(
    app: AppHandle,
    webview: Webview,
    refresh_models: Option<bool>,
) -> Result<RuntimeStatus, String> {
    caller(&webview)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AntigravityRuntimeState>();
        if state
            .login
            .lock()
            .map_err(|_| "ANTIGRAVITY_STATE_UNAVAILABLE")?
            .is_some()
        {
            return Ok(status(&app));
        }
        let _lock = state
            .registration
            .lock()
            .map_err(|_| "ANTIGRAVITY_STATE_UNAVAILABLE")?;
        Ok(status_with_catalog(
            &app,
            Some(refresh_models.unwrap_or(false)),
        ))
    })
    .await
    .map_err(|_| "ANTIGRAVITY_STATE_UNAVAILABLE".to_string())?
}

#[tauri::command]
pub async fn antigravity_runtime_register(
    app: AppHandle,
    webview: Webview,
    auto_detect: Option<bool>,
) -> Result<RuntimeStatus, String> {
    caller(&webview)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AntigravityRuntimeState>();
        let _lock = state
            .registration
            .lock()
            .map_err(|_| "ANTIGRAVITY_STATE_UNAVAILABLE")?;
        let selected = if auto_detect == Some(true) {
            installed_binary()?
        } else {
            app.dialog()
                .file()
                .set_title("登记本机 Antigravity CLI (agy)")
                .blocking_pick_file()
                .ok_or("ANTIGRAVITY_REGISTRATION_CANCELLED")?
                .into_path()
                .map_err(|_| "ANTIGRAVITY_EXECUTABLE_REJECTED")?
        };
        let digest = binary_digest(&selected)?;
        let executable = selected
            .canonicalize()
            .map_err(|_| "ANTIGRAVITY_EXECUTABLE_UNAVAILABLE")?;
        let prompt = format!(
            "程序：{}\nSHA-256：{}\n\n仅登记你信任的 Antigravity CLI（agy）原生程序。它拥有当前用户的进程权限，摘要登记不构成系统沙箱。\n\n确认后会在独立目录检查版本和 ACP 协议兼容性，检查时不发起登录。启用后程序会以受限权限运行并将任务材料发送至 Google，按你选择的 Google 账号套餐或 Gemini API Key 计量。",
            executable.display(),
            digest
        );
        let approved = app
            .dialog()
            .message(prompt)
            .title("信任并登记此本机程序？")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom(
                "信任并检查兼容性".into(),
                "取消".into(),
            ))
            .blocking_show();
        if !approved {
            return Err("ANTIGRAVITY_REGISTRATION_CANCELLED".into());
        }
        let workspace = Workspace::create(&app, None)?;
        write_restricted_cli_settings(&workspace.home, false)?;
        let mut source = checked_binary_file(&executable)?;
        let snapshot =
            workspace.snapshot_executable(&mut source, &digest, &AtomicBool::new(false))?;
        drop(source);
        let version = antigravity_process::probe_version(
            &snapshot.executable,
            &workspace.home,
            &workspace.cwd,
        )?;
        antigravity_protocol::probe_acp(&snapshot.executable, &workspace.home, &workspace.cwd)?;
        if binary_digest(&executable)? != digest {
            return Err("ANTIGRAVITY_IDENTITY_CHANGED".into());
        }
        let previous = registration(&app).ok().flatten();
        let next = Registration {
            version,
            executable,
            digest,
            enabled: false,
            auth_mode: previous.as_ref().map(|r| r.auth_mode).unwrap_or_default(),
            google_connected: previous.as_ref().is_some_and(|r| r.google_connected),
            account_label: previous.as_ref().and_then(|r| r.account_label.clone()),
            google_session_nonce: previous
                .as_ref()
                .and_then(|r| r.google_session_nonce.clone()),
        };
        persist_registration(&app, &next)?;
        if let Ok(mut cache) = state.catalog.lock() {
            cache.clear();
        }
        cancel_all(&app);
        Ok(status(&app))
    })
    .await
    .map_err(|_| "ANTIGRAVITY_STATE_UNAVAILABLE".to_string())?
}

#[tauri::command]
pub async fn antigravity_runtime_configure(
    app: AppHandle,
    webview: Webview,
    enabled: bool,
) -> Result<RuntimeStatus, String> {
    caller(&webview)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AntigravityRuntimeState>();
        let _lock = state
            .registration
            .lock()
            .map_err(|_| "ANTIGRAVITY_STATE_UNAVAILABLE")?;
        let mut value = registration(&app)?.ok_or("ANTIGRAVITY_NOT_REGISTERED")?;
        if enabled {
            if binary_digest(&value.executable)? != value.digest {
                return Err("ANTIGRAVITY_IDENTITY_CHANGED".into());
            }
            credential_identity(&app, &value)?;
        }
        cancel_all(&app);
        value.enabled = enabled;
        persist_registration(&app, &value)?;
        Ok(status_with_catalog(&app, enabled.then_some(false)))
    })
    .await
    .map_err(|_| "ANTIGRAVITY_STATE_UNAVAILABLE".to_string())?
}

#[tauri::command]
pub async fn antigravity_runtime_account(
    app: AppHandle,
    webview: Webview,
    action: AccountAction,
) -> Result<RuntimeStatus, String> {
    caller(&webview)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AntigravityRuntimeState>();
        if matches!(action, AccountAction::Cancel) {
            cancel_login(&state);
            return Ok(status(&app));
        }
        let _lock = state
            .registration
            .try_lock()
            .map_err(|_| "ANTIGRAVITY_OAUTH_BUSY")?;
        let current = registration(&app)?;
        if matches!(action, AccountAction::Disconnect) {
            let mut revoked = true;
            if let Some(mut value) = current {
                cancel_all(&app);
                if value.google_connected {
                    revoked = false;
                    if binary_digest(&value.executable).is_ok_and(|d| d == value.digest) {
                        if let Ok(home) = google_home_dir(&app) {
                            let _ = write_restricted_cli_settings(&home, false);
                            if let Ok(workspace) = Workspace::create(&app, Some(home)) {
                                if let Ok(mut source) = checked_binary_file(&value.executable) {
                                    if let Ok(snapshot) = workspace.snapshot_executable(
                                        &mut source,
                                        &value.digest,
                                        &AtomicBool::new(false),
                                    ) {
                                        drop(source);
                                        revoked = antigravity_protocol::logout_google(
                                            &snapshot.executable,
                                            &workspace.home,
                                            &workspace.cwd,
                                        )
                                        .unwrap_or(false);
                                    }
                                }
                            }
                        }
                    }
                }
                if value.auth_mode == AuthMode::Google {
                    value.enabled = false;
                }
                value.google_connected = false;
                value.account_label = None;
                value.google_session_nonce = None;
                persist_registration(&app, &value)?;
            }
            if let Ok(mut cache) = state.catalog.lock() {
                cache.clear();
            }
            let mut updated = status(&app);
            updated.revocation_unconfirmed = !revoked;
            return Ok(updated);
        }

        let mut value = current.ok_or("ANTIGRAVITY_NOT_REGISTERED")?;
        if binary_digest(&value.executable)? != value.digest {
            return Err("ANTIGRAVITY_IDENTITY_CHANGED".into());
        }

        match action {
            AccountAction::Login => {
                let cancel = Arc::new(AtomicBool::new(false));
                *state
                    .login
                    .lock()
                    .map_err(|_| "ANTIGRAVITY_STATE_UNAVAILABLE")? = Some(cancel.clone());
                let outcome = (|| -> Result<RuntimeStatus, String> {
                    let home = google_home_dir(&app)?;
                    write_restricted_cli_settings(&home, false)?;
                    let workspace = Workspace::create(&app, Some(home))?;
                    let mut source = checked_binary_file(&value.executable)?;
                    let snapshot = workspace.snapshot_executable(&mut source, &value.digest, &cancel)?;
                    drop(source);
                    let report = antigravity_protocol::login_google(
                        &snapshot.executable,
                        &workspace.home,
                        &workspace.cwd,
                        Arc::clone(&cancel),
                    )?;
                    *state
                        .login
                        .lock()
                        .map_err(|_| "ANTIGRAVITY_STATE_UNAVAILABLE")? = None;
                    if cancel.load(Ordering::Acquire) {
                        return Err("ANTIGRAVITY_CANCELLED".into());
                    }
                    if binary_digest(&value.executable)? != value.digest {
                        return Err("ANTIGRAVITY_IDENTITY_CHANGED".into());
                    }
                    let nonce = new_session_nonce()?;
                    value.auth_mode = AuthMode::Google;
                    value.google_connected = true;
                    value.account_label = report.account_label;
                    value.google_session_nonce = Some(nonce.clone());
                    value.enabled = true;
                    cancel_all(&app);
                    persist_registration(&app, &value)?;
                    let fp = fingerprint(&value, &nonce);
                    if let Ok(mut cache) = state.catalog.lock() {
                        cache.seed(&fp, report.models);
                    }
                    let updated = status_with_catalog(&app, Some(false));
                    if let Some(main) = app.get_webview_window("main") {
                        let _ = main.unminimize();
                        let _ = main.show();
                        let _ = main.set_focus();
                    }
                    Ok(updated)
                })();
                *state
                    .login
                    .lock()
                    .map_err(|_| "ANTIGRAVITY_STATE_UNAVAILABLE")? = None;
                return outcome;
            }
            AccountAction::UseApiKey => {
                value.auth_mode = AuthMode::ApiKey;
                value.enabled = false;
                credential_identity(&app, &value)?;
            }
            AccountAction::UseGoogle => {
                value.auth_mode = AuthMode::Google;
                value.enabled = false;
                credential_identity(&app, &value)?;
            }
            AccountAction::Cancel | AccountAction::Disconnect => {
                return Err("ANTIGRAVITY_INPUT_REJECTED".into());
            }
        }
        cancel_all(&app);
        persist_registration(&app, &value)?;
        if let Ok(mut cache) = state.catalog.lock() {
            cache.clear();
        }
        Ok(status(&app))
    })
    .await
    .map_err(|_| "ANTIGRAVITY_STATE_UNAVAILABLE".to_owned())?
}

#[tauri::command]
pub async fn antigravity_runtime_remove(
    app: AppHandle,
    webview: Webview,
) -> Result<RuntimeStatus, String> {
    caller(&webview)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AntigravityRuntimeState>();
        let _lock = state
            .registration
            .lock()
            .map_err(|_| "ANTIGRAVITY_STATE_UNAVAILABLE")?;
        cancel_all(&app);
        if let Ok(mut cache) = state.catalog.lock() {
            cache.clear();
        }
        for name in [
            "registration.json",
            "registration.backup",
            "registration.staging",
        ] {
            let path = private_root(&app)?.join(name);
            if path.exists() {
                checked_file(&path, 32 * 1024)?;
                fs::remove_file(path).map_err(|_| "ANTIGRAVITY_REGISTRATION_SAVE_FAILED")?;
            }
        }
        Ok(status(&app))
    })
    .await
    .map_err(|_| "ANTIGRAVITY_STATE_UNAVAILABLE".to_string())?
}

fn registration_from_lease(app: &AppHandle, expected: &str, generation: u64) -> Result<String, String> {
    let state = app.state::<AntigravityRuntimeState>();
    let value = registration(app)?
        .filter(|v| v.enabled)
        .ok_or("ANTIGRAVITY_IDENTITY_CHANGED")?;
    let identity = credential_identity(app, &value)?;
    if fingerprint(&value, &identity) != expected
        || binary_digest(&value.executable)? != value.digest
        || state
            .data
            .lock()
            .map_err(|_| "ANTIGRAVITY_STATE_UNAVAILABLE")?
            .generation
            != generation
    {
        return Err("ANTIGRAVITY_IDENTITY_CHANGED".into());
    }
    Ok(value.digest)
}

#[tauri::command]
pub async fn antigravity_runtime_start(
    app: AppHandle,
    webview: Webview,
    request: AntigravityRequest,
    on_progress: Channel<AntigravityProgress>,
) -> Result<AntigravityResult, String> {
    caller(&webview)?;
    validate_request(&request)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AntigravityRuntimeState>();
        let mut request = request;
        let (reg, mut source, api_key, cancellation, turn_submitted, generation) = {
            let _lock = state
                .registration
                .lock()
                .map_err(|_| "ANTIGRAVITY_STATE_UNAVAILABLE")?;
            let reg = registration(&app)?
                .filter(|v| v.enabled)
                .ok_or("ANTIGRAVITY_NOT_AVAILABLE")?;
            let identity = credential_identity(&app, &reg)?;
            if fingerprint(&reg, &identity) != request.expected_fingerprint {
                return Err("ANTIGRAVITY_IDENTITY_CHANGED".into());
            }
            let model = state
                .catalog
                .lock()
                .map_err(|_| "ANTIGRAVITY_STATE_UNAVAILABLE")?
                .selected(&request.expected_fingerprint, &request.model_id)?;
            request.effort = model.resolve_effort(request.effort.as_deref())?;
            let api_key = match reg.auth_mode {
                AuthMode::ApiKey => Some(identity),
                AuthMode::Google => None,
            };
            let source = checked_binary_file(&reg.executable)?;
            let mut data = state
                .data
                .lock()
                .map_err(|_| "ANTIGRAVITY_STATE_UNAVAILABLE")?;
            if data.seen(&request.invocation_id) {
                return Err("ANTIGRAVITY_INVOCATION_ALREADY_STARTED".into());
            }
            data.reserve_receipt()?;
            if data
                .runs
                .values()
                .filter(|v| v.collection.status == "running")
                .count()
                >= MAX_CONCURRENT_RUNS
            {
                return Err("ANTIGRAVITY_CONCURRENCY_LIMIT".into());
            }
            let cancellation = Arc::new(AtomicBool::new(false));
            let turn_submitted = Arc::new(AtomicBool::new(false));
            let generation = data.generation;
            data.runs.insert(
                request.invocation_id.clone(),
                RunRecord {
                    direct: request.direct_chat,
                    cancellation: Arc::clone(&cancellation),
                    turn_submitted: Arc::clone(&turn_submitted),
                    created: Instant::now(),
                    collection: Collection {
                        invocation_id: request.invocation_id.clone(),
                        status: "running".into(),
                        turn_submitted: Some(false),
                        result: None,
                        error_code: None,
                    },
                },
            );
            (reg, source, api_key, cancellation, turn_submitted, generation)
        };

        let mut outcome: Result<AntigravityResult, String> = (|| {
            let persistent_home = if api_key.is_none() {
                Some(google_home_dir(&app)?)
            } else {
                None
            };
            let session = request
                .chat_session_id
                .as_deref()
                .map(|session_id| {
                    let root = private_root(&app)?;
                    ChatSession::open(
                        &root,
                        &request.expected_fingerprint,
                        &request.project_id,
                        &request.conversation_id,
                        session_id,
                    )
                })
                .transpose()?;
            let workspace = match &session {
                Some(chat) => Workspace::reopen(chat, persistent_home)?,
                None => Workspace::create(&app, persistent_home)?,
            };
            write_restricted_cli_settings(&workspace.home, api_key.is_some())?;
            let snapshot =
                workspace.snapshot_executable(&mut source, &reg.digest, &cancellation)?;
            drop(source);
            let outcome = antigravity_protocol::execute(
                &snapshot.executable,
                &workspace.home,
                &workspace.cwd,
                &request,
                api_key.as_deref(),
                Arc::clone(&cancellation),
                Arc::clone(&turn_submitted),
                &on_progress,
                session.as_ref(),
            );
            drop(snapshot);
            outcome
        })();

        let _registration_lock = state
            .registration
            .lock()
            .map_err(|_| "ANTIGRAVITY_STATE_UNAVAILABLE")?;
        if outcome.is_ok()
            && registration_from_lease(&app, &request.expected_fingerprint, generation).is_err()
        {
            outcome = Err("ANTIGRAVITY_IDENTITY_CHANGED".into());
        }
        let mut data = state
            .data
            .lock()
            .map_err(|_| "ANTIGRAVITY_STATE_UNAVAILABLE")?;
        if cancellation.load(Ordering::Acquire) {
            outcome = Err("ANTIGRAVITY_CANCELLED".into());
        }
        if let Some(run) = data.runs.get_mut(&request.invocation_id) {
            run.collection.turn_submitted = Some(turn_submitted.load(Ordering::Acquire));
            match &outcome {
                Ok(result) => {
                    run.collection.status = "completed".into();
                    run.collection.result = Some(result.clone());
                }
                Err(error) => {
                    run.collection.status = if error == "ANTIGRAVITY_CANCELLED" {
                        "cancelled"
                    } else {
                        "failed"
                    }
                    .into();
                    run.collection.error_code = Some(error.clone());
                }
            }
            let _ = on_progress.send(AntigravityProgress {
                invocation_id: request.invocation_id.clone(),
                phase: run.collection.status.clone(),
                elapsed_ms: run.created.elapsed().as_millis().min(u64::MAX as u128) as u64,
                output_chars: run
                    .collection
                    .result
                    .as_ref()
                    .map_or(0, |v| v.text.encode_utf16().count()),
                delta: None,
            });
        }
        outcome
    })
    .await
    .map_err(|_| "ANTIGRAVITY_RESULT_UNKNOWN".to_string())?
}

#[tauri::command]
pub fn antigravity_runtime_cancel(
    app: AppHandle,
    webview: Webview,
    invocation_id: String,
) -> Result<bool, String> {
    caller(&webview)?;
    if !valid_id(&invocation_id) {
        return Err("ANTIGRAVITY_INPUT_REJECTED".into());
    }
    let state = app.state::<AntigravityRuntimeState>();
    let mut data = state
        .data
        .lock()
        .map_err(|_| "ANTIGRAVITY_STATE_UNAVAILABLE")?;
    if let Some(run) = data.runs.get(&invocation_id) {
        run.cancellation.store(true, Ordering::Release);
        return Ok(true);
    }
    if data.seen(&invocation_id) {
        return Ok(false);
    }
    data.reserve_receipt()?;
    data.runs.insert(
        invocation_id.clone(),
        RunRecord {
            direct: false,
            cancellation: Arc::new(AtomicBool::new(true)),
            turn_submitted: Arc::new(AtomicBool::new(false)),
            created: Instant::now(),
            collection: Collection {
                invocation_id,
                status: "cancelled".into(),
                turn_submitted: Some(false),
                result: None,
                error_code: Some("ANTIGRAVITY_CANCELLED".into()),
            },
        },
    );
    Ok(true)
}

#[tauri::command]
pub fn antigravity_runtime_collect(
    app: AppHandle,
    webview: Webview,
    invocation_id: String,
) -> Result<Collection, String> {
    caller(&webview)?;
    if !valid_id(&invocation_id) {
        return Err("ANTIGRAVITY_INPUT_REJECTED".into());
    }
    let state = app.state::<AntigravityRuntimeState>();
    let mut data = state
        .data
        .lock()
        .map_err(|_| "ANTIGRAVITY_STATE_UNAVAILABLE")?;
    if let Some(run) = data.runs.get_mut(&invocation_id) {
        run.collection.turn_submitted = Some(run.turn_submitted.load(Ordering::Acquire));
        if run.created.elapsed() > Duration::from_secs(600) && run.collection.status != "running" {
            run.collection.result = None;
            run.collection.status = "unknown".into();
            run.collection.error_code = Some("ANTIGRAVITY_RECEIPT_EXPIRED".into());
        }
        return Ok(run.collection.clone());
    }
    Ok(Collection {
        invocation_id,
        status: "unknown".into(),
        turn_submitted: None,
        result: None,
        error_code: Some("ANTIGRAVITY_RESULT_UNKNOWN".into()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fingerprint_distinguishes_auth_modes_and_sessions() {
        let mut reg = Registration {
            version: "1.6.1".into(),
            executable: PathBuf::from("agy.exe"),
            digest: "a".repeat(64),
            enabled: true,
            auth_mode: AuthMode::Google,
            google_connected: true,
            account_label: Some("u***@gmail.com".into()),
            google_session_nonce: Some("nonce-a".into()),
        };
        let fp_google = fingerprint(&reg, "nonce-a");
        assert_ne!(fp_google, fingerprint(&reg, "nonce-b"));
        reg.auth_mode = AuthMode::ApiKey;
        assert_ne!(fp_google, fingerprint(&reg, "nonce-a"));
    }

    #[test]
    fn validates_direct_and_team_requests_strictly() {
        let mut req = serde_json::json!({
            "providerId": "antigravity-acp",
            "invocationId": "run-1",
            "projectId": "p1",
            "conversationId": "c1",
            "taskId": "t1",
            "stageId": "chat",
            "runRevision": 1,
            "modelId": "gemini-4-neon",
            "effort": "High",
            "expectedFingerprint": "a".repeat(64),
            "systemPrompt": "",
            "userPrompt": "hello",
            "maxOutputChars": 64000,
            "directChat": true,
            "chatSessionId": "msg-1"
        });
        let accepts = |v: Value| {
            serde_json::from_value::<AntigravityRequest>(v)
                .is_ok_and(|r| validate_request(&r).is_ok())
        };
        assert!(accepts(req.clone()));

        let mut bad_effort = req.clone();
        bad_effort["effort"] = Value::String("../bad".into());
        assert!(!accepts(bad_effort));

        let mut bad_provider = req.clone();
        bad_provider["providerId"] = Value::String("codex-app-server".into());
        assert!(!accepts(bad_provider));

        req["chatSessionId"] = Value::Null;
        assert!(!accepts(req));
    }

    #[test]
    fn chat_session_binds_and_isolates_by_scope() {
        let root = std::env::temp_dir().join(format!(
            "antigravity-chat-{:x}",
            u128::from_le_bytes(crate::secure_random::random_bytes().unwrap())
        ));
        fs::create_dir(&root).unwrap();
        let session = ChatSession::open(&root, "fp1", "proj", "conv", "first").unwrap();
        assert!(session.session_id.is_none());
        assert!(ChatSession::open(&root, "fp1", "proj", "conv", "first").is_err());
        assert!(session.bind("../escape").is_err());
        session.bind("sess_abc123").unwrap();
        #[cfg(unix)]
        let duplicate = session._lease.try_clone().unwrap();
        drop(session);

        let resumed = ChatSession::open(&root, "fp1", "proj", "conv", "first").unwrap();
        #[cfg(unix)]
        drop(duplicate);
        assert_eq!(resumed.session_id.as_deref(), Some("sess_abc123"));
        assert!(resumed.bind("sess_other").is_err());
        drop(resumed);

        let other = ChatSession::open(&root, "fp2", "proj", "conv", "first").unwrap();
        assert!(other.session_id.is_none());
        drop(other);
        fs::remove_dir_all(root).unwrap();
    }
}
