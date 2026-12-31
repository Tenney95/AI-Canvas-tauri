//! Main-window-only registration, leases and receipts for the fixed Codex adviser.
use super::{codex_contract as contract, codex_process, codex_protocol, codex_oauth, codex_chat::ChatSession};
use contract::{models::{self, Model}, ConfigProfile};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{collections::HashMap, fs::{self, File, OpenOptions}, io::{Read, Seek, SeekFrom, Write}, path::{Path, PathBuf},
    sync::{atomic::{AtomicBool, Ordering}, Arc, Mutex}, time::{Duration, Instant, SystemTime, UNIX_EPOCH}};
#[cfg(windows)]
use std::os::windows::fs::OpenOptionsExt;
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use tauri::{ipc::Channel, AppHandle, Manager, Webview};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

const MAX_RUNS: usize = 128;
const MAX_CONCURRENT_RUNS: usize = 2;
const MAX_EXECUTABLE_BYTES: u64 = 512 * 1024 * 1024;
#[cfg(windows)]
const SNAPSHOT_EXECUTABLE: &str = "codex.exe";
#[cfg(not(windows))]
const SNAPSHOT_EXECUTABLE: &str = "codex";

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Registration {
    version: String, executable: PathBuf, digest: String, enabled: bool,
    #[serde(default)]
    auth_mode: AuthMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    config_profile: Option<ConfigProfile>,
}

impl Registration {
    fn profile(&self) -> Result<ConfigProfile, String> {
        // Only the two pre-probe registration formats need migration. A new
        // registration always records the profile verified on its own snapshot.
        match self.config_profile {
            Some(profile) => Ok(profile),
            None if self.version == "0.167.0" => Ok(ConfigProfile::Legacy),
            None if self.version == "0.180.0-alpha.5" => Ok(ConfigProfile::Agents),
            None => Err("CODEX_REGISTRATION_CORRUPT".into()),
        }
    }
}

#[derive(Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum AuthMode { #[default] ApiKey, Chatgpt }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AccountAction { Login, Cancel, Disconnect, UseApiKey, UseChatgpt }

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodexRequest {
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
    #[serde(default)]
    pub workspace_grant_id: Option<String>,
    #[serde(default)]
    pub workspace_worktree_id: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexResult {
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    pub usage_known: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexProgress {
    pub invocation_id: String, pub phase: String, pub elapsed_ms: u64, pub output_chars: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delta: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeStatus {
    provider_id: &'static str, registered: bool, enabled: bool, configured: bool,
    compatible: bool, available: bool, version: Option<String>, execution_fingerprint: Option<String>,
    active_runs: usize, capabilities: Value, models: Vec<Model>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model_catalog_error: Option<&'static str>,
    auth_mode: AuthMode, api_key_configured: bool, chatgpt_connected: bool,
    account_label: Option<String>, revocation_unconfirmed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error_code: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Collection {
    invocation_id: String, status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    turn_submitted: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<CodexResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error_code: Option<String>,
}

struct RunRecord {
    direct: bool, cancellation: Arc<AtomicBool>, turn_submitted: Arc<AtomicBool>,
    collection: Collection, created: Instant,
}
#[derive(Default)]
struct RuntimeData {
    generation: u64, runs: HashMap<String, RunRecord>,
    retired: std::collections::HashSet<[u8;32]>,
}

impl RuntimeData {
    fn seen(&self,id:&str) -> bool {
        let digest:[u8;32]=Sha256::digest(id).into();
        self.runs.contains_key(id) || self.retired.contains(&digest)
    }

    fn reserve_receipt(&mut self) -> Result<(),String> {
        if self.runs.len()<MAX_RUNS {return Ok(());}
        // A long chat should not exhaust the team receipt budget. Discard only
        // expired direct-chat receipts, preserving replay protection until exit.
        if self.retired.len()>=8192 {return Err("CODEX_SESSION_LIMIT".into());}
        let id=self.runs.iter().filter(|(_,r)|r.direct && r.collection.status!="running"
            && r.created.elapsed()>Duration::from_secs(600))
            .min_by_key(|(_,r)|r.created).map(|(id,_)|id.clone()).ok_or("CODEX_SESSION_LIMIT")?;
        self.retired.insert(Sha256::digest(&id).into());
        self.runs.remove(&id);
        Ok(())
    }
}
#[derive(Default)]
pub struct CodexRuntimeState {
    catalog: Mutex<ModelCatalog>,
    data: Mutex<RuntimeData>, registration: Mutex<()>, login: Mutex<Option<Arc<AtomicBool>>>,
}

fn caller(webview: &Webview) -> Result<(), String> {
    crate::path_policy::ensure_trusted_caller(webview).map_err(|_| "CODEX_CALLER_REJECTED")?;
    if webview.label() != "main" { return Err("CODEX_CALLER_REJECTED".into()); }
    Ok(())
}

pub(crate) fn link(metadata: &fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() { return true; }
    #[cfg(windows)] { use std::os::windows::fs::MetadataExt; metadata.file_attributes() & 0x400 != 0 }
    #[cfg(not(windows))] { false }
}

pub(crate) fn plain_directory(path: &Path) -> Result<(), String> {
    if let Ok(metadata) = fs::symlink_metadata(path) {
        if !metadata.is_dir() || link(&metadata) { return Err("CODEX_PRIVATE_PATH_INVALID".into()); }
    } else { fs::create_dir(path).map_err(|_| "CODEX_PRIVATE_PATH_INVALID")?; }
    Ok(())
}

pub fn protect_private_dir<R: tauri::Runtime>(app:&AppHandle<R>) -> Result<(),String> {
    use tauri_plugin_fs::FsExt;
    let root=crate::agent_package::agent_private_dir(app)?.join("external-codex");
    app.fs_scope().forbid_directory(&root,true).map_err(|_|"CODEX_PRIVATE_PATH_INVALID")?;
    app.asset_protocol_scope().forbid_directory(&root,true).map_err(|_|"CODEX_PRIVATE_PATH_INVALID")?;
    Ok(())
}

fn private_root(app: &AppHandle) -> Result<PathBuf, String> {
    let parent = crate::agent_package::agent_private_dir(app).map_err(|_| "CODEX_PRIVATE_PATH_INVALID")?;
    if let Some(app_data) = parent.parent() {
        fs::create_dir_all(app_data).map_err(|_| "CODEX_PRIVATE_PATH_INVALID")?;
    }
    plain_directory(&parent)?;
    let root = parent.join("external-codex"); plain_directory(&root)?;
    Ok(root)
}

fn checked_file(path: &Path, max_bytes: u64) -> Result<File, String> {
    let metadata = fs::symlink_metadata(path).map_err(|_| "CODEX_FILE_UNAVAILABLE")?;
    if !metadata.is_file() || link(&metadata) || metadata.len() > max_bytes { return Err("CODEX_FILE_REJECTED".into()); }
    File::open(path).map_err(|_| "CODEX_FILE_UNAVAILABLE".into())
}

fn registration(app: &AppHandle) -> Result<Option<Registration>, String> {
    let root = private_root(app)?;
    let path = root.join("registration.json");
    let backup = root.join("registration.backup");
    let recovering = !path.exists();
    let source = if path.exists() { path } else if backup.exists() { backup } else { return Ok(None); };
    let mut text = String::new(); checked_file(&source, 32 * 1024)?.read_to_string(&mut text).map_err(|_| "CODEX_REGISTRATION_CORRUPT")?;
    let mut value: Registration = serde_json::from_str(&text).map_err(|_| "CODEX_REGISTRATION_CORRUPT")?;
    value.profile()?;
    if !contract::valid_version(&value.version) || value.digest.len() != 64 || !value.digest.bytes().all(|c| c.is_ascii_hexdigit()) || !value.executable.is_absolute() {
        return Err("CODEX_REGISTRATION_CORRUPT".into());
    }
    if recovering { value.enabled=false; }
    Ok(Some(value))
}

fn persist_registration(app: &AppHandle, value: &Registration) -> Result<(), String> {
    let root = private_root(app)?;
    let target = root.join("registration.json");
    let staging = root.join("registration.staging");
    let backup = root.join("registration.backup");
    if staging.exists() { checked_file(&staging, 32 * 1024)?; fs::remove_file(&staging).map_err(|_| "CODEX_REGISTRATION_SAVE_FAILED")?; }
    let bytes = serde_json::to_vec(value).map_err(|_| "CODEX_REGISTRATION_SAVE_FAILED")?;
    let mut file = OpenOptions::new().write(true).create_new(true).open(&staging).map_err(|_| "CODEX_REGISTRATION_SAVE_FAILED")?;
    file.write_all(&bytes).and_then(|_| file.sync_all()).map_err(|_| "CODEX_REGISTRATION_SAVE_FAILED")?;
    if backup.exists() { checked_file(&backup, 32 * 1024)?; fs::remove_file(&backup).map_err(|_| "CODEX_REGISTRATION_SAVE_FAILED")?; }
    if target.exists() { checked_file(&target, 32 * 1024)?; fs::rename(&target, &backup).map_err(|_| "CODEX_REGISTRATION_SAVE_FAILED")?; }
    if fs::rename(&staging, &target).is_err() {
        if backup.exists() { let _ = fs::rename(&backup, &target); }
        return Err("CODEX_REGISTRATION_SAVE_FAILED".into());
    }
    if backup.exists() { let _ = fs::remove_file(backup); }
    Ok(())
}

fn checked_binary_file(path: &Path) -> Result<File, String> {
    // Reject every selected path component before canonicalization; no script or shell wrapper.
    let mut cursor = Some(path);
    while let Some(current) = cursor {
        let metadata = fs::symlink_metadata(current).map_err(|_| "CODEX_EXECUTABLE_UNAVAILABLE")?;
        if link(&metadata) { return Err("CODEX_EXECUTABLE_REJECTED".into()); }
        cursor = current.parent();
    }
    let name = path.file_name().and_then(|v| v.to_str()).unwrap_or_default();
    #[cfg(windows)]
    if !name.eq_ignore_ascii_case("codex.exe") { return Err("CODEX_EXECUTABLE_REJECTED".into()); }
    #[cfg(not(windows))]
    if name != "codex" { return Err("CODEX_EXECUTABLE_REJECTED".into()); }
    let mut options = OpenOptions::new(); options.read(true);
    // Retain the opened identity while copying. Windows refuses concurrent
    // writers/replacement and opens a reparse point itself rather than its target.
    #[cfg(windows)]
    options.share_mode(0x00000001).custom_flags(0x00200000);
    let mut file = options.open(path).map_err(|_| "CODEX_EXECUTABLE_UNAVAILABLE")?;
    let metadata = file.metadata().map_err(|_| "CODEX_EXECUTABLE_UNAVAILABLE")?;
    if !metadata.is_file() || link(&metadata) || metadata.len() > MAX_EXECUTABLE_BYTES {
        return Err("CODEX_EXECUTABLE_REJECTED".into());
    }
    let mut magic = [0_u8; 4]; file.read_exact(&mut magic).map_err(|_| "CODEX_EXECUTABLE_REJECTED")?;
    #[cfg(windows)] let native = magic.starts_with(b"MZ");
    #[cfg(target_os = "linux")] let native = magic == [0x7f, b'E', b'L', b'F'];
    #[cfg(target_os = "macos")] let native = matches!(magic, [0xcf,0xfa,0xed,0xfe] | [0xfe,0xed,0xfa,0xcf] | [0xca,0xfe,0xba,0xbe] | [0xca,0xfe,0xba,0xbf]);
    #[cfg(not(any(windows, target_os="linux", target_os="macos")))] let native = false;
    if !native { return Err("CODEX_EXECUTABLE_REJECTED".into()); }
    file.seek(SeekFrom::Start(0)).map_err(|_| "CODEX_EXECUTABLE_UNAVAILABLE")?;
    Ok(file)
}

fn copy_executable(source: &mut impl Read, target: &mut impl Write, cancellation: &AtomicBool, max_bytes: u64) -> Result<String, String> {
    let mut digest = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    let mut total = 0_u64;
    loop {
        if cancellation.load(Ordering::Acquire) { return Err("CODEX_CANCELLED".into()); }
        let count = source.read(&mut buffer).map_err(|_| "CODEX_EXECUTABLE_UNAVAILABLE")?;
        if cancellation.load(Ordering::Acquire) { return Err("CODEX_CANCELLED".into()); }
        if count == 0 { break; }
        total = total.checked_add(count as u64).ok_or("CODEX_EXECUTABLE_REJECTED")?;
        if total > max_bytes { return Err("CODEX_EXECUTABLE_REJECTED".into()); }
        target.write_all(&buffer[..count]).map_err(|_| "CODEX_PRIVATE_PATH_INVALID")?;
        digest.update(&buffer[..count]);
    }
    Ok(format!("{:x}", digest.finalize()))
}

fn binary_digest(path: &Path) -> Result<String, String> {
    let mut file = checked_binary_file(path)?;
    copy_executable(&mut file, &mut std::io::sink(), &AtomicBool::new(false), MAX_EXECUTABLE_BYTES)
}

fn fingerprint(registration: &Registration, key: &str) -> String {
    let mut digest = Sha256::new();
    digest.update(&registration.version); digest.update([0]); digest.update(&registration.digest); digest.update([0]);
    if registration.auth_mode == AuthMode::Chatgpt { digest.update(b"chatgpt\0"); }
    digest.update(key);
    format!("{:x}", digest.finalize())
}

fn secret(app: &AppHandle) -> Result<Option<String>, String> {
    crate::secret_store::read_internal_secret_sync(app, contract::SECRET_KEY).map_err(|_| "CODEX_SECRET_UNAVAILABLE".into())
}

fn credential_identity(app: &AppHandle, mode: AuthMode) -> Result<String, String> {
    match mode {
        AuthMode::ApiKey => secret(app)?.filter(|v|!v.trim().is_empty()).ok_or_else(||"CODEX_KEY_NOT_CONFIGURED".into()),
        AuthMode::Chatgpt => codex_oauth::profile(app)?.filter(|p|p.connected).map(|p|p.identity)
            .ok_or_else(||"CODEX_ACCOUNT_REQUIRED".into()),
    }
}

// Exactly one installation/identity at a time. The fingerprint deliberately
// excludes model and effort so a different choice can reuse the same chat.
#[derive(Default)]
struct ModelCatalog {
    fingerprint: String,
    models: Vec<Model>,
    failed: bool,
}

impl ModelCatalog {
    fn refresh(&mut self, fingerprint: &str, force: bool, discover: impl FnOnce() -> Result<Vec<Model>, String>) {
        if self.fingerprint != fingerprint {
            *self = Self { fingerprint: fingerprint.into(), ..Self::default() };
        }
        if !force && !self.models.is_empty() { return; }
        match discover() {
            Ok(models) if !models.is_empty() => {
                self.models = models;
                self.failed = false;
            }
            // Keep only the last verified catalog for the same identity.
            _ => self.failed = true,
        }
    }

    fn selected(&self, fingerprint: &str, id: &str) -> Result<Model, String> {
        if self.fingerprint != fingerprint || self.models.is_empty() {
            return Err("CODEX_MODEL_CATALOG_UNAVAILABLE".into());
        }
        models::select(&self.models, id).cloned()
    }
}

fn discover_models(app: &AppHandle, registration: &Registration) -> Result<Vec<Model>, String> {
    let workspace = Workspace::create(app)?;
    let mut source = checked_binary_file(&registration.executable)?;
    let snapshot = workspace.snapshot_executable(&mut source, &registration.digest, &AtomicBool::new(false))?;
    drop(source);
    workspace.discover(&snapshot, registration.profile()?)
}

fn status(app: &AppHandle) -> RuntimeStatus {
    status_with_catalog(app, None)
}

fn status_with_catalog(app: &AppHandle, refresh: Option<bool>) -> RuntimeStatus {
    let mut selected = None;
    let mut result = RuntimeStatus { provider_id: contract::PROVIDER_ID, registered:false, enabled:false, configured:false,
        compatible:false, available:false, version:None, execution_fingerprint:None, active_runs:0,
        auth_mode:AuthMode::ApiKey, api_key_configured:false, chatgpt_connected:false, account_label:None, revocation_unconfirmed:false,
        capabilities:contract::capabilities(), models:Vec::new(), model_catalog_error:None, error_code:None };
    if let Ok(data) = app.state::<CodexRuntimeState>().data.lock() {
        result.active_runs = data.runs.values().filter(|run| run.collection.status == "running").count();
    }
    let key = match secret(app) { Ok(value) => value.filter(|v| !v.trim().is_empty()), Err(error) => { result.error_code=Some(error); None } };
    result.api_key_configured = key.is_some();
    let account = codex_oauth::profile(app);
    if let Ok(Some(profile)) = &account {
        result.chatgpt_connected = profile.connected;
        result.account_label = Some(profile.label.clone());
    }
    result.configured = result.api_key_configured;
    match registration(app) {
        Ok(Some(value)) => {
            result.registered=true; result.enabled=value.enabled; result.version=Some(value.version.clone());
            result.compatible = binary_digest(&value.executable).is_ok_and(|digest| digest == value.digest);
            if !result.compatible { result.error_code=Some("CODEX_IDENTITY_CHANGED".into()); }
            result.auth_mode = value.auth_mode;
            let identity = match value.auth_mode {
                AuthMode::ApiKey => key,
                AuthMode::Chatgpt => match account {
                    Ok(profile) => profile.filter(|p|p.connected).map(|p|p.identity),
                    Err(e) => { result.error_code=Some(e); None },
                }
            };
            result.configured=identity.is_some();
            if let Some(identity)=identity { result.execution_fingerprint=Some(fingerprint(&value, &identity)); }
            selected = Some(value);
        }
        Ok(None) => { result.error_code.get_or_insert("CODEX_NOT_REGISTERED".into()); },
        Err(error) => { result.error_code=Some(error); },
    }
    if result.error_code.is_none() && !result.configured {
        result.error_code=Some(if result.auth_mode==AuthMode::Chatgpt {"CODEX_ACCOUNT_REQUIRED"} else {"CODEX_KEY_NOT_CONFIGURED"}.into());
    }
    if result.error_code.is_none() && !result.enabled { result.error_code=Some("CODEX_DISABLED".into()); }
    result.available=result.registered && result.enabled && result.configured && result.compatible && result.error_code.is_none();
    if result.available {
        if let (Some(fingerprint), Some(registration)) = (&result.execution_fingerprint, selected.as_ref()) {
            let runtime = app.state::<CodexRuntimeState>();
            if let Ok(mut cache) = runtime.catalog.lock() {
                if let Some(force) = refresh {
                    cache.refresh(fingerprint, force, || discover_models(app, registration));
                }
                if cache.fingerprint == *fingerprint {
                    result.models = cache.models.clone();
                    if cache.failed {
                        result.model_catalog_error = Some("CODEX_MODEL_CATALOG_UNAVAILABLE");
                    }
                }
            } else {
                result.model_catalog_error = Some("CODEX_MODEL_CATALOG_UNAVAILABLE");
            };
        }
    }
    result
}

fn cancel_all(app: &AppHandle) {
    if let Ok(mut data) = app.state::<CodexRuntimeState>().data.lock() {
        data.generation=data.generation.wrapping_add(1);
        for run in data.runs.values_mut() {
            run.cancellation.store(true, Ordering::Release);
            if run.collection.result.take().is_some() {
                run.collection.status="unknown".into();
                run.collection.error_code=Some("CODEX_IDENTITY_CHANGED".into());
            }
        }
    }
}

pub fn shutdown(app: &AppHandle) {
    cancel_login(&app.state::<CodexRuntimeState>());
    cancel_all(app);
    let deadline=Instant::now()+Duration::from_secs(2);
    while Instant::now()<deadline {
        let active=app.state::<CodexRuntimeState>().data.lock().map(|data|
            data.runs.values().any(|run|run.collection.status=="running")).unwrap_or(false);
        if !active {break;}
        std::thread::sleep(Duration::from_millis(10));
    }
}

struct ExecutableSnapshot { executable: PathBuf, _identity: File }

/// Both formats enforce the same restrictions. Only a failed configuration or
/// startup can trigger a second, credential-free attempt. Do not retry a rejected
/// host request, invalid catalog, timeout or untrusted configuration source.
fn detect_profile(mut discover: impl FnMut(ConfigProfile) -> Result<Vec<Model>, String>) -> Result<ConfigProfile, String> {
    use ConfigProfile::{Agents, Legacy};
    let incompatible = "CODEX_PROTOCOL_INCOMPATIBLE";
    match discover(Agents) {
        Ok(models) if !models.is_empty() => Ok(Agents),
        Err(error) if matches!(error.as_str(), "CODEX_CONFIGURATION_REJECTED" | "CODEX_PROCESS_DISCONNECTED") => {
            match discover(Legacy) {
                Ok(models) if !models.is_empty() => Ok(Legacy),
                _ => Err(incompatible.into()),
            }
        }
        _ => Err(incompatible.into()),
    }
}

struct Workspace { root: PathBuf, parent: PathBuf, home: PathBuf, cwd: PathBuf }
impl Workspace {
    fn reopen(chat: &ChatSession) -> Result<Self, String> {
        let root=chat.root.clone();
        let parent=root.parent().ok_or("CODEX_PRIVATE_PATH_INVALID")?.to_path_buf();
        let home=root.join("home");
        let cwd=root.join("work");
        plain_directory(&home)?;
        plain_directory(&cwd)?;
        // The session lock is held. Never reuse a binary or provider configuration
        // left by an interrupted run, or copy them from the desktop installation.
        for path in [root.join(SNAPSHOT_EXECUTABLE),home.join("config.toml"),home.join("models.json")] {
            crate::codex_chat::remove_generated(&path)?;
        }
        Ok(Self { root, parent, home, cwd })
    }
    fn create(app: &AppHandle) -> Result<Self,String> {
        let parent=private_root(app)?.join("runs"); plain_directory(&parent)?;
        let nonce=SystemTime::now().duration_since(UNIX_EPOCH).map_err(|_| "CODEX_PRIVATE_PATH_INVALID")?.as_nanos();
        let parent=parent.canonicalize().map_err(|_|"CODEX_PRIVATE_PATH_INVALID")?;
        let root=parent.join(format!("run-{}-{nonce}",std::process::id()));
        #[cfg(not(unix))]
        fs::create_dir(&root).map_err(|_| "CODEX_PRIVATE_PATH_INVALID")?;
        #[cfg(unix)]
        fs::DirBuilder::new().mode(0o700).create(&root).map_err(|_| "CODEX_PRIVATE_PATH_INVALID")?;
        let workspace=Self {home:root.join("home"),cwd:root.join("work"),root,parent};
        plain_directory(&workspace.home)?;plain_directory(&workspace.cwd)?;
        #[cfg(unix)]
        for directory in [&workspace.root, &workspace.home, &workspace.cwd] {
            fs::set_permissions(directory, fs::Permissions::from_mode(0o700)).map_err(|_| "CODEX_PRIVATE_PATH_INVALID")?;
        }
        Ok(workspace)
    }
    fn snapshot_executable(&self, source: &mut File, digest: &str, cancellation: &AtomicBool) -> Result<ExecutableSnapshot, String> {
        if cancellation.load(Ordering::Acquire) { return Err("CODEX_CANCELLED".into()); }
        if self.root.parent() != Some(self.parent.as_path())
            || !self.parent.canonicalize().is_ok_and(|path| path == self.parent)
            || !self.root.canonicalize().is_ok_and(|path| path == self.root)
            || !fs::symlink_metadata(&self.root).is_ok_and(|metadata| metadata.is_dir() && !link(&metadata)) {
            return Err("CODEX_PRIVATE_PATH_INVALID".into());
        }
        let executable = self.root.join(SNAPSHOT_EXECUTABLE);
        let mut options = OpenOptions::new(); options.write(true).create_new(true);
        #[cfg(windows)]
        options.share_mode(0);
        #[cfg(unix)]
        options.mode(0o600);
        let mut snapshot = options.open(&executable).map_err(|_| "CODEX_PRIVATE_PATH_INVALID")?;
        source.seek(SeekFrom::Start(0)).map_err(|_| "CODEX_EXECUTABLE_UNAVAILABLE")?;
        if copy_executable(source, &mut snapshot, cancellation, MAX_EXECUTABLE_BYTES)? != digest {
            return Err("CODEX_IDENTITY_CHANGED".into());
        }
        snapshot.sync_all().map_err(|_| "CODEX_PRIVATE_PATH_INVALID")?;
        #[cfg(unix)]
        snapshot.set_permissions(fs::Permissions::from_mode(0o500)).map_err(|_| "CODEX_PRIVATE_PATH_INVALID")?;
        // Close the writable handle before loading an executable image. The new
        // Windows read lease denies writes and deletion through process exit.
        drop(snapshot);
        let mut identity = checked_binary_file(&executable)?;
        // Verify bytes read back from the actual private snapshot, never reopen
        // the installed program by path to decide which bytes are executed.
        if copy_executable(&mut identity, &mut std::io::sink(), cancellation, MAX_EXECUTABLE_BYTES)? != digest {
            return Err("CODEX_IDENTITY_CHANGED".into());
        }
        Ok(ExecutableSnapshot { executable, _identity: identity })
    }
    fn write_private(&self, name: &str, bytes: &[u8]) -> Result<(), String> {
        let mut file = OpenOptions::new().write(true).create_new(true).open(self.home.join(name))
            .map_err(|_| "CODEX_PRIVATE_PATH_INVALID")?;
        file.write_all(bytes).map_err(|_| "CODEX_PRIVATE_PATH_INVALID".into())
    }

    fn probe_profile(&self, snapshot: &ExecutableSnapshot) -> Result<ConfigProfile, String> {
        detect_profile(|profile| {
            if profile == ConfigProfile::Legacy {
                // The first process has exited. Replace only its generated config.
                crate::codex_chat::remove_generated(&self.home.join("config.toml"))?;
            }
            self.discover(snapshot, profile)
        })
    }

    fn discover(&self, snapshot: &ExecutableSnapshot, profile: ConfigProfile) -> Result<Vec<Model>, String> {
        self.write_private("config.toml", contract::configuration_for(None, profile)?.as_bytes())?;
        codex_protocol::list_models(&snapshot.executable, &self.home, &self.cwd, profile)
    }

    fn prepare(&self, model: &Model, profile: ConfigProfile, direct: bool, workspace_write: bool) -> Result<(),String> {
        let catalog = self.home.join("models.json");
        let spec = if workspace_write {
            contract::workspace_write_model_catalog(model)?
        } else if direct {
            contract::chat_model_catalog(model)?
        } else {
            contract::model_catalog(model)?
        };
        let bytes = serde_json::to_vec(&spec).map_err(|_| "CODEX_CONFIGURATION_REJECTED")?;
        self.write_private("models.json", &bytes)?;
        self.write_private("config.toml", contract::configuration_for_mode(Some(&catalog), profile, workspace_write)?.as_bytes())
    }
}
impl Drop for Workspace {
    fn drop(&mut self) {
        // This path is created above, never supplied by Renderer. Validate before recursive cleanup.
        if self.root.parent()==Some(self.parent.as_path())
            && self.parent.file_name().is_some_and(|name|name=="runs")
            && self.parent.canonicalize().is_ok_and(|path|path==self.parent)
            && self.root.canonicalize().is_ok_and(|path|path.parent()==Some(self.parent.as_path())&&path==self.root)
            && fs::symlink_metadata(&self.root).is_ok_and(|m|m.is_dir()&&!link(&m)) {
            if self.root.file_name().and_then(|s|s.to_str()).is_some_and(|n|n.starts_with("chat-")) {
                let _=crate::codex_chat::remove_generated(&self.root.join(SNAPSHOT_EXECUTABLE));
            } else {
                let _=fs::remove_dir_all(&self.root);
            }
        }
    }
}

fn valid_id(value:&str)->bool { !value.is_empty()&&value.len()<=200&&value.bytes().all(|c|c.is_ascii_alphanumeric()||matches!(c,b'-'|b'_'|b'.'|b':')) }
fn validate_request(request:&CodexRequest)->Result<(),String> {
    if request.provider_id!=contract::PROVIDER_ID || ![&request.invocation_id,&request.project_id,&request.conversation_id,&request.task_id,&request.stage_id].iter().all(|v|valid_id(v))
        || request.run_revision==0 || request.run_revision>9_007_199_254_740_991 || !models::valid_model_id(&request.model_id)
        || request.effort.as_deref().is_some_and(|effort| !request.direct_chat || !models::valid_effort(effort))
        || !(2000..=64000).contains(&request.max_output_chars) || request.expected_fingerprint.len()!=64
        || request.system_prompt.len()+request.user_prompt.len()>contract::MAX_PROMPT_BYTES || request.user_prompt.trim().is_empty()
    {return Err("CODEX_INPUT_REJECTED".into());}
    if request.direct_chat != request.chat_session_id.is_some()
        || request.chat_session_id.as_deref().is_some_and(|id|!valid_id(id))
        || (request.direct_chat && (request.stage_id!="chat" || request.output_schema.is_some() || !request.system_prompt.is_empty())) {
        return Err("CODEX_INPUT_REJECTED".into());
    }
    if let Some(schema)=&request.output_schema {
        if !schema.is_object()||serde_json::to_vec(schema).map_err(|_|"CODEX_SCHEMA_REJECTED")?.len()>contract::MAX_SCHEMA_BYTES||!safe_schema(schema,0) {return Err("CODEX_SCHEMA_REJECTED".into());}
    }
    Ok(())
}

fn safe_schema(value:&Value,depth:usize)->bool {
    if depth>16{return false;}
    match value {
        Value::Object(fields)=>fields.len()<=128&&fields.iter().all(|(key,value)|
            (key!="$ref"||value.as_str().is_some_and(|v|v.starts_with('#')))&&safe_schema(value,depth+1)),
        Value::Array(items)=>items.len()<=128&&items.iter().all(|v|safe_schema(v,depth+1)),
        _=>true,
    }
}

#[tauri::command]
pub async fn codex_runtime_status(app:AppHandle,webview:Webview,refresh_models:Option<bool>)->Result<RuntimeStatus,String> {
    caller(&webview)?;
    tauri::async_runtime::spawn_blocking(move||{
        let state = app.state::<CodexRuntimeState>();
        // A status read should not wait on the interactive browser flow.
        if state.login.lock().map_err(|_|"CODEX_STATE_UNAVAILABLE")?.is_some() {
            return Ok(status(&app));
        }
        let _lock = state.registration.lock().map_err(|_|"CODEX_STATE_UNAVAILABLE")?;
        Ok(status_with_catalog(&app, Some(refresh_models.unwrap_or(false))))
    }).await.map_err(|_|"CODEX_STATE_UNAVAILABLE".to_string())?
}

// The desktop app adds its resource directory only to its own children's PATH.
// Query the installed package by its publisher-bound family for applications
// launched independently from the Start menu. No shell, launch or PATH mutation.
#[cfg(windows)]
fn desktop_binary() -> Option<PathBuf> {
    use std::{ffi::OsString, os::windows::ffi::OsStringExt, ptr};
    #[link(name="kernel32")]
    unsafe extern "system" {
        fn GetPackagesByPackageFamily(family:*const u16,count:*mut u32,names:*mut *mut u16,length:*mut u32,buffer:*mut u16) -> i32;
        fn GetPackagePathByFullName(name:*const u16,length:*mut u32,buffer:*mut u16) -> i32;
    }
    let family:Vec<_>="OpenAI.Codex_2p2nqsd0c76g0\0".encode_utf16().collect();
    let mut names=[ptr::null_mut();16];
    let mut storage=vec![0u16;8192];
    let mut count=names.len() as u32;
    let mut length=storage.len() as u32;
    // SAFETY: both buffer sizes are in UTF-16 units, the names point inside
    // storage on success, and the buffers outlive the path lookup.
    if unsafe {GetPackagesByPackageFamily(family.as_ptr(),&mut count,names.as_mut_ptr(),&mut length,storage.as_mut_ptr())}!=0 {return None;}
    for &name in names.get(..count as usize)? {
        if name.is_null() {continue;}
        let mut path=vec![0u16;32768];
        let mut size=path.len() as u32;
        if unsafe {GetPackagePathByFullName(name,&mut size,path.as_mut_ptr())}!=0 {continue;}
        let end=path.iter().position(|c|*c==0)?;
        let binary=PathBuf::from(OsString::from_wide(&path[..end])).join("app/resources/codex.exe");
        if binary.is_absolute() && checked_binary_file(&binary).is_ok() {return Some(binary);}
    }
    None
}

fn installed_binary() -> Result<PathBuf, String> {
    #[cfg(windows)]
    if let Some(binary)=desktop_binary() {return Ok(binary);}
    let paths=std::env::var_os("PATH").ok_or("CODEX_NOT_DETECTED")?;
    std::env::split_paths(&paths)
        .filter(|p|p.is_absolute())
        .map(|p|p.join(SNAPSHOT_EXECUTABLE))
        .find(|p|checked_binary_file(p).is_ok())
        .ok_or_else(||"CODEX_NOT_DETECTED".into())
}

#[tauri::command]
pub async fn codex_runtime_register(app:AppHandle,webview:Webview, auto_detect:Option<bool>)->Result<RuntimeStatus,String> {
    caller(&webview)?;
    tauri::async_runtime::spawn_blocking(move||{
        let state=app.state::<CodexRuntimeState>();let _lock=state.registration.lock().map_err(|_|"CODEX_STATE_UNAVAILABLE")?;
        let selected=if auto_detect==Some(true) { installed_binary()? } else {
            app.dialog().file().set_title("登记本机 Codex").blocking_pick_file().ok_or("CODEX_REGISTRATION_CANCELLED")?
                .into_path().map_err(|_|"CODEX_EXECUTABLE_REJECTED")?
        };
        let digest=binary_digest(&selected)?;
        let executable=selected.canonicalize().map_err(|_|"CODEX_EXECUTABLE_UNAVAILABLE")?;
        let prompt=format!("程序：{}\nSHA-256：{}\n\n仅登记你信任的 Codex 原生程序。它拥有当前用户的进程权限，摘要登记不构成系统沙箱。\n\n确认后会在独立目录检查版本和协议兼容性，检查时不提供账号凭据。启用后程序会接收所选凭据并将任务材料发送至 OpenAI，按你选择的 ChatGPT 套餐或 API Key 计量。不会读取桌面端的登录信息。",executable.display(),digest);
        let approved=app.dialog().message(prompt)
            .title("信任并登记此本机程序？").kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom("信任并检查兼容性".into(),"取消".into())).blocking_show();
        if !approved{return Err("CODEX_REGISTRATION_CANCELLED".into());}
        let workspace=Workspace::create(&app)?;
        let mut source=checked_binary_file(&executable)?;
        let snapshot=workspace.snapshot_executable(&mut source,&digest,&AtomicBool::new(false))?;
        drop(source);
        let version=codex_process::probe_version(&snapshot.executable,&workspace.home,&workspace.cwd)?;
        let profile=workspace.probe_profile(&snapshot)?;
        if binary_digest(&executable)?!=digest{return Err("CODEX_IDENTITY_CHANGED".into());}
        let auth_mode=registration(&app)?.map(|r|r.auth_mode).unwrap_or_default();
        persist_registration(&app,&Registration {version,executable,digest,enabled:false,auth_mode,config_profile:Some(profile)})?;
        cancel_all(&app);
        Ok(status(&app))
    }).await.map_err(|_|"CODEX_STATE_UNAVAILABLE".to_string())?
}

#[tauri::command]
pub async fn codex_runtime_configure(app:AppHandle,webview:Webview,enabled:bool)->Result<RuntimeStatus,String> {
    caller(&webview)?;
    tauri::async_runtime::spawn_blocking(move||{
        let state=app.state::<CodexRuntimeState>();let _lock=state.registration.lock().map_err(|_|"CODEX_STATE_UNAVAILABLE")?;
        let mut value=registration(&app)?.ok_or("CODEX_NOT_REGISTERED")?;
        if enabled {
            if binary_digest(&value.executable)?!=value.digest {return Err("CODEX_IDENTITY_CHANGED".into());}
            credential_identity(&app,value.auth_mode)?;
        }
        cancel_all(&app);value.enabled=enabled;persist_registration(&app,&value)?;Ok(status(&app))
    }).await.map_err(|_|"CODEX_STATE_UNAVAILABLE".to_string())?
}

fn cancel_login(state:&CodexRuntimeState) {
    if let Ok(slot)=state.login.lock() {
        if let Some(active)=slot.as_ref() { active.store(true,Ordering::Release); }
    }
}

fn save_account_mode(app: &AppHandle, value: &Registration) -> Result<RuntimeStatus, String> {
    if binary_digest(&value.executable)? != value.digest { return Err("CODEX_IDENTITY_CHANGED".into()); }
    credential_identity(app, value.auth_mode)?;
    cancel_all(app);
    persist_registration(app, value)?;
    Ok(status(app))
}

fn confirm_connection(updated: RuntimeStatus, focus: impl FnOnce()) -> Result<RuntimeStatus, String> {
    if !updated.available || updated.auth_mode != AuthMode::Chatgpt || !updated.chatgpt_connected {
        return Err(updated.error_code.unwrap_or_else(|| "CODEX_ACCOUNT_REQUIRED".into()));
    }
    focus();
    Ok(updated)
}

#[tauri::command]
pub async fn codex_runtime_account(app:AppHandle,webview:Webview,action:AccountAction)->Result<RuntimeStatus,String> {
    caller(&webview)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state=app.state::<CodexRuntimeState>();
        // Cancellation must be available while the browser is awaiting consent.
        if matches!(action,AccountAction::Cancel) {
            cancel_login(&state);
            return Ok(status(&app));
        }
        let _lock=state.registration.try_lock().map_err(|_|"CODEX_OAUTH_BUSY")?;
        let current=registration(&app)?;
        if matches!(action,AccountAction::Disconnect) {
            if let Some(mut value)=current.filter(|v|v.auth_mode==AuthMode::Chatgpt) {
                cancel_all(&app);
                value.enabled=false;
                persist_registration(&app,&value)?;
            }
            let revoked=codex_oauth::disconnect(&app)?;
            let mut updated=status(&app);
            updated.revocation_unconfirmed=!revoked;
            return Ok(updated);
        }
        let mut value=current.ok_or("CODEX_NOT_REGISTERED")?;
        match action {
            AccountAction::Login => {
                let cancel=Arc::new(AtomicBool::new(false));
                *state.login.lock().map_err(|_|"CODEX_STATE_UNAVAILABLE")?=Some(cancel.clone());
                let result=binary_digest(&value.executable).and_then(|digest| {
                    if digest!=value.digest {return Err("CODEX_IDENTITY_CHANGED".into());}
                    codex_oauth::login(&app, &cancel, || {
                        // End the cancellable phase before committing the mode, as for an ordinary login.
                        *state.login.lock().map_err(|_| "CODEX_STATE_UNAVAILABLE")? = None;
                        if cancel.load(Ordering::Acquire) { return Err("CODEX_CANCELLED".into()); }
                        value.auth_mode = AuthMode::Chatgpt;
                        value.enabled = true;
                        let updated = save_account_mode(&app, &value)?;
                        confirm_connection(updated, || {
                            // A window manager may deny foreground activation. Login is still valid.
                            if let Some(main) = app.get_webview_window("main") {
                                let _ = main.unminimize();
                                let _ = main.show();
                                let _ = main.set_focus();
                            }
                        })
                    })
                });
                *state.login.lock().map_err(|_|"CODEX_STATE_UNAVAILABLE")?=None;
                return result;
            }
            AccountAction::UseApiKey => { value.auth_mode=AuthMode::ApiKey; value.enabled=false; }
            AccountAction::UseChatgpt => { value.auth_mode=AuthMode::Chatgpt; value.enabled=false; }
            _ => return Err("CODEX_INPUT_REJECTED".into()),
        }
        save_account_mode(&app, &value)
    }).await.map_err(|_|"CODEX_STATE_UNAVAILABLE".to_owned())?
}

#[tauri::command]
pub async fn codex_runtime_remove(app:AppHandle,webview:Webview)->Result<RuntimeStatus,String> {
    caller(&webview)?;
    tauri::async_runtime::spawn_blocking(move||{
        let state=app.state::<CodexRuntimeState>();let _lock=state.registration.lock().map_err(|_|"CODEX_STATE_UNAVAILABLE")?;
        cancel_all(&app);
        for name in ["registration.json","registration.backup","registration.staging"] {
            let path=private_root(&app)?.join(name);if path.exists(){checked_file(&path,32*1024)?;fs::remove_file(path).map_err(|_|"CODEX_REGISTRATION_SAVE_FAILED")?;}
        }
        Ok(status(&app))
    }).await.map_err(|_|"CODEX_STATE_UNAVAILABLE".to_string())?
}

#[tauri::command]
pub async fn codex_runtime_start(app:AppHandle,webview:Webview,request:CodexRequest,on_progress:Channel<CodexProgress>)->Result<CodexResult,String> {
    caller(&webview)?;validate_request(&request)?;
    tauri::async_runtime::spawn_blocking(move||{
        let state=app.state::<CodexRuntimeState>();
        let mut request = request;
        let (registration,model,mut source,key,cancellation,turn_submitted,generation)={
            let _lock=state.registration.lock().map_err(|_|"CODEX_STATE_UNAVAILABLE")?;
            let registration=registration(&app)?.filter(|v|v.enabled).ok_or("CODEX_NOT_AVAILABLE")?;
            let identity=credential_identity(&app,registration.auth_mode)?;
            if fingerprint(&registration,&identity)!=request.expected_fingerprint {return Err("CODEX_IDENTITY_CHANGED".into());}
            // Recheck before refreshing credentials or dispatching a turn.
            let model = state.catalog.lock().map_err(|_|"CODEX_STATE_UNAVAILABLE")?
                .selected(&request.expected_fingerprint, &request.model_id)?;
            request.effort = model.resolve_effort(request.effort.as_deref())?;
            let key=match registration.auth_mode {
                AuthMode::ApiKey => identity,
                AuthMode::Chatgpt => {
                    let token=codex_oauth::access(&app)?;
                    if credential_identity(&app,registration.auth_mode)?!=identity {return Err("CODEX_IDENTITY_CHANGED".into());}
                    token
                }
            };
            let source=checked_binary_file(&registration.executable)?;
            let mut data=state.data.lock().map_err(|_|"CODEX_STATE_UNAVAILABLE")?;
            if data.seen(&request.invocation_id){return Err("CODEX_INVOCATION_ALREADY_STARTED".into());}
            data.reserve_receipt()?;
            if data.runs.values().filter(|v|v.collection.status=="running").count()>=MAX_CONCURRENT_RUNS {return Err("CODEX_CONCURRENCY_LIMIT".into());}
            let cancellation=Arc::new(AtomicBool::new(false));let turn_submitted=Arc::new(AtomicBool::new(false));let generation=data.generation;
            data.runs.insert(request.invocation_id.clone(),RunRecord {direct:request.direct_chat,cancellation:Arc::clone(&cancellation),turn_submitted:Arc::clone(&turn_submitted),created:Instant::now(),collection:Collection {
                invocation_id:request.invocation_id.clone(),status:"running".into(),turn_submitted:Some(false),result:None,error_code:None}});
            (registration,model,source,key,cancellation,turn_submitted,generation)
        };
        let mut outcome:Result<CodexResult,String>=(||{
            let session = request.chat_session_id.as_deref().map(|session_id| {
                let root=private_root(&app)?;
                ChatSession::open(&root, &request.expected_fingerprint, &request.project_id, &request.conversation_id, session_id)
            }).transpose()?;
            let authorized_worktree = match (
                request.workspace_grant_id.as_deref(),
                request.workspace_worktree_id.as_deref(),
            ) {
                (Some(grant_id), Some(worktree_id)) => {
                    if request.direct_chat || request.chat_session_id.is_some() {
                        return Err("WORKSPACE_WRITE_UNSUPPORTED_PROVIDER".into());
                    }
                    Some(crate::canvas_agent_workspace::resolve_authorized_worktree_for_write(
                        &app,
                        grant_id,
                        worktree_id,
                        &request.project_id,
                    )?)
                }
                (Some(_), None) | (None, Some(_)) => {
                    return Err("WORKSPACE_WORKTREE_REQUIRED".into());
                }
                (None, None) => None,
            };
            let workspace_write = authorized_worktree.is_some();
            let workspace=match &session {
                Some(chat)=>Workspace::reopen(chat)?,
                None=>Workspace::create(&app)?,
            };
            let snapshot=workspace.snapshot_executable(&mut source,&registration.digest,&cancellation)?;
            drop(source);
            let profile=registration.profile()?;
            workspace.prepare(&model,profile,request.direct_chat,workspace_write)?;
            let run_cwd = authorized_worktree.as_deref().unwrap_or(workspace.cwd.as_path());
            let outcome=codex_protocol::execute(&snapshot.executable,&workspace.home,run_cwd,&request,&key,Arc::clone(&cancellation),Arc::clone(&turn_submitted),&on_progress,session.as_ref(),profile,workspace_write);
            // Keep the checked snapshot handle through execution. CodexProcess
            // keeps its own lease if child reaping has to finish asynchronously.
            // Workspace owns cleanup of the per-invocation snapshot.
            drop(snapshot);
            outcome
        })();
        let _registration_lock=state.registration.lock().map_err(|_|"CODEX_STATE_UNAVAILABLE")?;
        if outcome.is_ok() && registration_from_lease(&app,&request.expected_fingerprint,generation).is_err() {
            outcome=Err("CODEX_IDENTITY_CHANGED".into());
        }
        let mut data=state.data.lock().map_err(|_|"CODEX_STATE_UNAVAILABLE")?;
        if cancellation.load(Ordering::Acquire) {outcome=Err("CODEX_CANCELLED".into());}
        if let Some(run)=data.runs.get_mut(&request.invocation_id){
            run.collection.turn_submitted=Some(turn_submitted.load(Ordering::Acquire));
            match &outcome {
                Ok(result)=>{run.collection.status="completed".into();run.collection.result=Some(result.clone());},
                Err(error)=>{run.collection.status=if error=="CODEX_CANCELLED"{"cancelled"}else{"failed"}.into();run.collection.error_code=Some(error.clone());}
            }
            let _=on_progress.send(CodexProgress {invocation_id:request.invocation_id.clone(),phase:run.collection.status.clone(),
                elapsed_ms:run.created.elapsed().as_millis().min(u64::MAX as u128)as u64,
                output_chars:run.collection.result.as_ref().map_or(0,|v|v.text.encode_utf16().count()),delta:None});
        }
        outcome
    }).await.map_err(|_|"CODEX_RESULT_UNKNOWN".to_string())?
}

fn registration_from_lease(app:&AppHandle,expected:&str,generation:u64)->Result<String,String> {
    // Caller holds the registration lock until the final receipt has been committed.
    let state=app.state::<CodexRuntimeState>();
    let value=registration(app)?.filter(|v|v.enabled).ok_or("CODEX_IDENTITY_CHANGED")?;
    let key=credential_identity(app,value.auth_mode)?;
    if fingerprint(&value,&key)!=expected||binary_digest(&value.executable)?!=value.digest
        ||state.data.lock().map_err(|_|"CODEX_STATE_UNAVAILABLE")?.generation!=generation{return Err("CODEX_IDENTITY_CHANGED".into());}
    Ok(value.digest)
}

#[tauri::command]
pub fn codex_runtime_cancel(app:AppHandle,webview:Webview,invocation_id:String)->Result<bool,String> {
    caller(&webview)?;if !valid_id(&invocation_id){return Err("CODEX_INPUT_REJECTED".into());}
    let state=app.state::<CodexRuntimeState>();let mut data=state.data.lock().map_err(|_|"CODEX_STATE_UNAVAILABLE")?;
    if let Some(run)=data.runs.get(&invocation_id){run.cancellation.store(true,Ordering::Release);return Ok(true);}
    // Cancellation may reach native before the async start command is scheduled.
    if data.seen(&invocation_id) {return Ok(false);}
    data.reserve_receipt()?;
    data.runs.insert(invocation_id.clone(),RunRecord {direct:false,cancellation:Arc::new(AtomicBool::new(true)),turn_submitted:Arc::new(AtomicBool::new(false)),created:Instant::now(),collection:Collection {
        invocation_id,status:"cancelled".into(),turn_submitted:Some(false),result:None,error_code:Some("CODEX_CANCELLED".into())}});
    Ok(true)
}

#[tauri::command]
pub fn codex_runtime_collect(app:AppHandle,webview:Webview,invocation_id:String)->Result<Collection,String> {
    caller(&webview)?;if !valid_id(&invocation_id){return Err("CODEX_INPUT_REJECTED".into());}
    let state=app.state::<CodexRuntimeState>();let mut data=state.data.lock().map_err(|_|"CODEX_STATE_UNAVAILABLE")?;
    if let Some(run)=data.runs.get_mut(&invocation_id){
        run.collection.turn_submitted=Some(run.turn_submitted.load(Ordering::Acquire));
        if run.created.elapsed()>Duration::from_secs(600)&&run.collection.status!="running" {
            run.collection.result=None;run.collection.status="unknown".into();run.collection.error_code=Some("CODEX_RECEIPT_EXPIRED".into());
        }
        return Ok(run.collection.clone());
    }
    Ok(Collection {invocation_id,status:"unknown".into(),turn_submitted:None,result:None,error_code:Some("CODEX_RESULT_UNKNOWN".into())})
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn focus_only_after_the_enabled_chatgpt_registration_is_available() {
        let ready = || RuntimeStatus {
            provider_id: contract::PROVIDER_ID, registered: true, enabled: true, configured: true,
            compatible: true, available: true, version: None, execution_fingerprint: None,
            active_runs: 0, capabilities: contract::capabilities(), models: Vec::new(),
            model_catalog_error: None, auth_mode: AuthMode::Chatgpt, api_key_configured: false,
            chatgpt_connected: true, account_label: None, revocation_unconfirmed: false, error_code: None,
        };
        let mut focused = 0;
        for pending in [
            RuntimeStatus { available: false, error_code: Some("CODEX_IDENTITY_CHANGED".into()), ..ready() },
            RuntimeStatus { auth_mode: AuthMode::ApiKey, ..ready() },
            RuntimeStatus { chatgpt_connected: false, ..ready() },
        ] {
            assert!(confirm_connection(pending, || focused += 1).is_err());
        }
        assert_eq!(focused, 0);
        assert!(confirm_connection(ready(), || focused += 1).is_ok());
        assert_eq!(focused, 1);
    }

    #[test]
    fn expired_chat_does_not_block_new_turns_or_enable_replay() {
        let mut data=RuntimeData::default();
        for index in 0..MAX_RUNS {
            data.runs.insert(index.to_string(),RunRecord {
                direct:index>0,created:Instant::now(),cancellation:Arc::new(AtomicBool::new(false)),
                turn_submitted:Arc::new(AtomicBool::new(true)),collection:Collection {
                    invocation_id:index.to_string(),status:"completed".into(),turn_submitted:Some(true),
                    result:None,error_code:None,
                }
            });
        }
        assert!(data.reserve_receipt().is_err());
        for id in ["0","1"] { data.runs.get_mut(id).unwrap().created-=Duration::from_secs(610); }
        data.reserve_receipt().unwrap();
        assert!(data.runs.contains_key("0"));
        assert!(!data.runs.contains_key("1"));
        assert!(data.seen("1"));
        assert!(!data.seen("new"));
    }
    #[test]
    fn legacy_registration_and_account_identities_are_distinct() {
        let mut registration: Registration=serde_json::from_value(serde_json::json!({
            "version":"0.167.0","executable":"codex.exe","digest":"a".repeat(64),"enabled":true
        })).unwrap();
        assert!(registration.auth_mode==AuthMode::ApiKey);
        let key=fingerprint(&registration,"identity");
        let old=format!("{}\0{}\0identity",registration.version,registration.digest);
        assert_eq!(key,format!("{:x}",Sha256::digest(old.as_bytes())));
        registration.auth_mode=AuthMode::Chatgpt;
        assert_ne!(key,fingerprint(&registration,"identity"));
        assert_ne!(fingerprint(&registration,"identity"),fingerprint(&registration,"different"));
        assert_eq!(serde_json::to_value(&registration).unwrap()["authMode"],"chatgpt");
    }

    #[test]
    fn old_registrations_resolve_their_profile_and_new_ones_store_the_verified_choice() {
        let mut registration: Registration = serde_json::from_value(serde_json::json!({
            "version":"0.167.0","executable":"codex.exe","digest":"a".repeat(64),"enabled":true
        })).unwrap();
        assert_eq!(registration.profile().unwrap(), ConfigProfile::Legacy);
        registration.version = "0.180.0-alpha.5".into();
        assert_eq!(registration.profile().unwrap(), ConfigProfile::Agents);
        registration.version = "1.23.45".into();
        assert_eq!(registration.profile().unwrap_err(), "CODEX_REGISTRATION_CORRUPT");
        for profile in [ConfigProfile::Agents, ConfigProfile::Legacy] {
            registration.config_profile = Some(profile);
            let encoded = serde_json::to_vec(&registration).unwrap();
            let restored: Registration = serde_json::from_slice(&encoded).unwrap();
            assert_eq!(restored.profile().unwrap(), profile);
            assert_eq!(restored.version, registration.version);
        }
    }

    #[test]
    fn profile_probe_only_retries_a_configuration_mismatch_and_hides_diagnostics() {
        use ConfigProfile::{Agents, Legacy};
        assert_eq!(detect_profile(|profile| {
            assert_eq!(profile, Agents);
            Ok(vec![contract::test_model()])
        }).unwrap(), Agents);
        for reason in ["CODEX_CONFIGURATION_REJECTED", "CODEX_PROCESS_DISCONNECTED"] {
            let mut attempts = Vec::new();
            let result = detect_profile(|profile| {
                attempts.push(profile);
                if profile == Agents { Err(reason.into()) } else { Ok(vec![contract::test_model()]) }
            });
            assert_eq!(attempts, [Agents, Legacy]);
            assert_eq!(result.unwrap(), Legacy);
        }
        for reason in ["CODEX_HOST_REQUEST_REJECTED", "CODEX_CONFIGURATION_SOURCE_REJECTED",
            "CODEX_TIMEOUT", "CODEX_MODEL_CATALOG_INVALID", "private diagnostic"] {
            assert_eq!(detect_profile(|profile| {
                assert_eq!(profile, Agents);
                Err(reason.into())
            }).unwrap_err(), "CODEX_PROTOCOL_INCOMPATIBLE");
        }
        assert_eq!(detect_profile(|_| Ok(vec![])).unwrap_err(), "CODEX_PROTOCOL_INCOMPATIBLE");
        assert_eq!(detect_profile(|_| Err("CODEX_CONFIGURATION_REJECTED".into())).unwrap_err(), "CODEX_PROTOCOL_INCOMPATIBLE");
    }

    #[test]
    fn model_cache_is_bound_to_identity_and_replaces_only_on_success() {
        let mut cache = ModelCatalog::default();
        let original = contract::test_model();
        cache.refresh("one", false, || Ok(vec![original.clone()]));
        cache.refresh("one", false, || panic!("status must reuse a verified catalog"));
        assert_eq!(cache.selected("one", &original.id).unwrap(), original);
        assert_eq!(cache.selected("one", "unknown").unwrap_err(), "CODEX_MODEL_UNSUPPORTED");
        assert_eq!(cache.selected("two", &original.id).unwrap_err(), "CODEX_MODEL_CATALOG_UNAVAILABLE");
        cache.refresh("one", true, || Err("offline".into()));
        assert!(cache.failed);
        assert_eq!(cache.selected("one", &original.id).unwrap(), original);
        let next = Model { id: "new-model".into(), ..original.clone() };
        cache.refresh("one", true, || Ok(vec![next.clone()]));
        assert!(!cache.failed);
        assert!(cache.selected("one", &original.id).is_err());
        assert_eq!(cache.selected("one", &next.id).unwrap(), next);
        cache.refresh("two", false, || Err("offline".into()));
        assert!(cache.failed && cache.models.is_empty());
        assert!(cache.selected("two", &next.id).is_err());
    }

    #[test]
    fn direct_request_accepts_model_and_effort_before_catalog_validation() {
        let mut value=serde_json::json!({"providerId":"codex-app-server","invocationId":"run1","projectId":"p","conversationId":"c","taskId":"t","stageId":"chat",
            "runRevision":1,"modelId":"gpt-6.3-astra","effort":"persistent","expectedFingerprint":"a".repeat(64),"systemPrompt":"","userPrompt":"hello",
            "maxOutputChars":64000,"directChat":true,"chatSessionId":"first-message"});
        let accepts=|v:Value| serde_json::from_value::<CodexRequest>(v).is_ok_and(|r|validate_request(&r).is_ok());
        assert!(accepts(value.clone()), "new catalog model and effort must pass the IPC shape check");
        for bad in ["", "HIGH", "a b", "../x", "ultra\n"] {
            value["effort"]=Value::String(bad.into());
            assert!(!accepts(value.clone()));
        }
    }

    #[test]
    fn direct_requests_need_a_generation_and_cannot_set_an_account_or_thread() {
        let mut value=serde_json::json!({"providerId":"codex-app-server","invocationId":"run1","projectId":"p","conversationId":"c","taskId":"t","stageId":"chat",
            "runRevision":1,"modelId":contract::test_model().id,"expectedFingerprint":"a".repeat(64),"systemPrompt":"","userPrompt":"hello",
            "maxOutputChars":64000,"directChat":true,"chatSessionId":"first-message"});
        let accepts=|v:Value| serde_json::from_value::<CodexRequest>(v).is_ok_and(|r|validate_request(&r).is_ok());
        assert!(accepts(value.clone()));
        for (key,bad) in [("chatSessionId","../other"),("stageId","review"),("systemPrompt","override"),
            ("threadId","external"),("authMode","apiKey"),("cwd","other")] {
            let mut changed=value.clone();
            changed[key]=Value::String(bad.into());
            assert!(!accepts(changed),"{key}");
        }
        value["chatSessionId"]=Value::Null;
        assert!(!accepts(value));
    }

    #[test]
    fn private_workspace_reopens_only_chat_history() {
        let root=std::env::temp_dir().join(format!("canvas-workspace-{:x}",u128::from_le_bytes(crate::secure_random::random_bytes().unwrap())));
        fs::create_dir(&root).unwrap();
        let session=ChatSession::open(&root,"id","project","conv","first").unwrap();
        let ws=Workspace::reopen(&session).unwrap();
        ws.prepare(&contract::test_model(),ConfigProfile::Agents,true).unwrap();
        fs::write(ws.home.join("config.toml"),"untrusted").unwrap();
        session.bind("test-id").unwrap();
        drop(ws);
        drop(session);
        let session=ChatSession::open(&root,"id","project","conv","first").unwrap();
        assert_eq!(session.thread.as_deref(),Some("test-id"));
        let ws=Workspace::reopen(&session).unwrap();
        ws.prepare(&contract::test_model(),ConfigProfile::Agents,true).unwrap();
        assert!(!fs::read_to_string(ws.home.join("config.toml")).unwrap().contains("untrusted"));
        // Explicit offline validation only. A normal test run never executes an installed program.
        if let Some(expected)=std::env::var_os("AI_CANVAS_TEST_CODEX_EXE") {
            let path=installed_binary().unwrap().canonicalize().unwrap();
            assert_eq!(path,PathBuf::from(expected).canonicalize().unwrap());
            let digest=binary_digest(&path).unwrap();
            let mut source=checked_binary_file(&path).unwrap();
            let snapshot=ws.snapshot_executable(&mut source,&digest,&AtomicBool::new(false)).unwrap();
            let version=codex_process::probe_version(&snapshot.executable,&ws.home,&ws.cwd).unwrap();
            println!("detected and verified isolated snapshot {version} {:?}",std::env::var("AI_CANVAS_VERIFY_NONCE"));
            // Discovery must read the local program's catalog, never the inference fixture.
            for name in ["models.json", "config.toml"] {
                crate::codex_chat::remove_generated(&ws.home.join(name)).unwrap();
            }
            let profile = ws.probe_profile(&snapshot).unwrap();
            crate::codex_chat::remove_generated(&ws.home.join("config.toml")).unwrap();
            let models = ws.discover(&snapshot, profile).unwrap();
            println!("verified registration and rediscovery {version} {profile:?} models={} {:?}", models.len(), std::env::var("AI_CANVAS_VERIFY_NONCE"));
            assert!(!models.is_empty());
            for model in &models {
                assert!(contract::model_catalog(model).is_ok());
                let spec = contract::chat_model_catalog(model).unwrap();
                println!("chat profile {}", spec["models"][0]);
                assert_eq!(model.resolve_effort(None).unwrap(), model.default_reasoning_effort);
            }
            println!("verified catalog {}", serde_json::to_string(&models).unwrap());
        }
        drop(ws);
        drop(session);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn executable_copy_hashes_the_written_bytes_and_obeys_cancel_and_limit() {
        let bytes = b"native executable snapshot";
        let expected = format!("{:x}", Sha256::digest(bytes));
        let mut copied = Vec::new();
        let active = AtomicBool::new(false);
        assert_eq!(copy_executable(&mut &bytes[..], &mut copied, &active, bytes.len() as u64).unwrap(), expected);
        assert_eq!(copied.as_slice(), bytes.as_slice());
        assert_eq!(copy_executable(&mut &copied[..], &mut std::io::sink(), &active, bytes.len() as u64).unwrap(), expected);
        let mut rejected = Vec::new();
        assert_eq!(copy_executable(&mut &bytes[..], &mut rejected, &active, 3).unwrap_err(), "CODEX_EXECUTABLE_REJECTED");
        assert!(rejected.is_empty());
        assert_eq!(copy_executable(&mut &bytes[..], &mut rejected, &AtomicBool::new(true), bytes.len() as u64).unwrap_err(), "CODEX_CANCELLED");
        assert!(rejected.is_empty());
    }

    #[test]
    fn requests_cannot_add_process_parameters() {
        let request=serde_json::json!({"providerId":"codex-app-server","invocationId":"run1","projectId":"p","conversationId":"c","taskId":"t","stageId":"s",
            "runRevision":1,"modelId":"gpt-6.1-sol","expectedFingerprint":"a".repeat(64),"systemPrompt":"role","userPrompt":"task","maxOutputChars":2000});
        assert!(validate_request(&serde_json::from_value(request.clone()).unwrap()).is_ok());
        let mut unsafe_request=request;unsafe_request["executable"]=Value::String("other".into());
        assert!(serde_json::from_value::<CodexRequest>(unsafe_request).is_err());
        assert!(!valid_id("../other"));
    }

    #[test]
    fn missing_receipt_does_not_claim_that_a_turn_was_not_submitted() {
        let unknown=Collection {invocation_id:"unknown".into(),status:"unknown".into(),turn_submitted:None,result:None,error_code:None};
        assert!(serde_json::to_value(unknown).unwrap().get("turnSubmitted").is_none());
        let checked=Collection {invocation_id:"checked".into(),status:"failed".into(),turn_submitted:Some(false),result:None,error_code:None};
        assert_eq!(serde_json::to_value(checked).unwrap()["turnSubmitted"],false);
    }
}
