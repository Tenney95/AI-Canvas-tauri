//! Main-window-only registration, leases, sessions, and receipts for generic
//! local external CLI agents (Claude Code, OpenCode, Cursor CLI, GitHub Copilot
//! CLI, Kimi Code CLI, Cline).
use super::{
    external_agent_acp,
    external_agent_claude,
    external_agent_contract::{self as contract, Model, ProtocolKind, ProviderSpec},
    external_agent_process::{self, LaunchTarget},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use tauri::{ipc::Channel, AppHandle, Manager, Webview};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

const MAX_RUNS: usize = 128;
const MAX_CONCURRENT_RUNS: usize = 2;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Registration {
    version: String,
    target: LaunchTarget,
    enabled: bool,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExternalAgentRequest {
    pub provider_id: String,
    pub invocation_id: String,
    pub project_id: String,
    pub conversation_id: String,
    pub task_id: String,
    pub stage_id: String,
    pub run_revision: u64,
    pub model_id: String,
    pub effort: Option<String>,
    pub expected_fingerprint: String,
    pub system_prompt: String,
    pub user_prompt: String,
    pub max_output_chars: usize,
    pub output_schema: Option<Value>,
    #[serde(default)]
    pub direct_chat: bool,
    pub chat_session_id: Option<String>,
    #[serde(default)]
    pub workspace_grant_id: Option<String>,
    #[serde(default)]
    pub workspace_worktree_id: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalAgentResult {
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    pub usage_known: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalAgentProgress {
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
    auth_mode: &'static str,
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
    result: Option<ExternalAgentResult>,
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
    retired: HashSet<[u8; 32]>,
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
            return Err("EXTERNAL_AGENT_SESSION_LIMIT".into());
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
            .ok_or("EXTERNAL_AGENT_SESSION_LIMIT")?;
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
    ) -> Result<(), String> {
        if self.fingerprint != fingerprint {
            *self = Self {
                fingerprint: fingerprint.into(),
                ..Self::default()
            };
        }
        if !force && !self.models.is_empty() {
            return Ok(());
        }
        match discover() {
            Ok(models) if !models.is_empty() => {
                self.models = models;
                self.failed = false;
                Ok(())
            }
            Ok(_) => {
                self.failed = true;
                Err("EXTERNAL_AGENT_MODEL_CATALOG_UNAVAILABLE".into())
            }
            Err(error) => {
                self.failed = true;
                Err(error)
            }
        }
    }

    fn clear(&mut self) {
        *self = Self::default();
    }

    fn selected(&self, fingerprint: &str, id: &str) -> Result<Model, String> {
        if self.fingerprint != fingerprint || self.models.is_empty() {
            return Err("EXTERNAL_AGENT_MODEL_CATALOG_UNAVAILABLE".into());
        }
        contract::select_model(&self.models, id).cloned()
    }
}

#[derive(Default)]
struct ProviderState {
    catalog: Mutex<ModelCatalog>,
    data: Mutex<RuntimeData>,
    registration: Mutex<()>,
}

#[derive(Default)]
pub struct ExternalAgentRuntimeState {
    providers: Mutex<HashMap<&'static str, Arc<ProviderState>>>,
}

impl ExternalAgentRuntimeState {
    fn provider(&self, spec: &'static ProviderSpec) -> Result<Arc<ProviderState>, String> {
        let mut map = self
            .providers
            .lock()
            .map_err(|_| "EXTERNAL_AGENT_STATE_UNAVAILABLE")?;
        Ok(Arc::clone(
            map.entry(spec.id)
                .or_insert_with(|| Arc::new(ProviderState::default())),
        ))
    }

    fn all_providers(&self) -> Vec<Arc<ProviderState>> {
        self.providers
            .lock()
            .map(|map| map.values().cloned().collect())
            .unwrap_or_default()
    }
}

pub struct ChatSession {
    pub root: PathBuf,
    pub cwd: PathBuf,
    _lease: File,
    pub session_id: Option<String>,
}

#[cfg(unix)]
impl Drop for ChatSession {
    fn drop(&mut self) {
        let _ = fs2::FileExt::unlock(&self._lease);
    }
}

fn chat_scope(
    provider_id: &str,
    identity: &str,
    project: &str,
    conversation: &str,
    first_message: &str,
) -> String {
    let mut hash = Sha256::new();
    for part in [
        "external-agent-chat-v1",
        provider_id,
        identity,
        project,
        conversation,
        first_message,
    ] {
        hash.update((part.len() as u64).to_le_bytes());
        hash.update(part.as_bytes());
    }
    format!("chat-{:x}", hash.finalize())
}

fn valid_session_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 256
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.' | b':'))
}

fn plain_directory(path: &Path) -> Result<(), String> {
    if let Ok(metadata) = fs::symlink_metadata(path) {
        if !metadata.is_dir() || external_agent_process::is_link(&metadata) {
            return Err("EXTERNAL_AGENT_PRIVATE_PATH_INVALID".into());
        }
    } else {
        fs::create_dir(path).map_err(|_| "EXTERNAL_AGENT_PRIVATE_PATH_INVALID")?;
    }
    Ok(())
}

fn remove_generated(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(m) if m.is_file() && !external_agent_process::is_link(&m) => {
            fs::remove_file(path).map_err(|_| "EXTERNAL_AGENT_CHAT_STATE_INVALID".into())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        _ => Err("EXTERNAL_AGENT_CHAT_STATE_INVALID".into()),
    }
}

impl ChatSession {
    fn open(
        private: &Path,
        provider_id: &str,
        identity: &str,
        project: &str,
        conversation: &str,
        first: &str,
    ) -> Result<Self, String> {
        let invalid = "EXTERNAL_AGENT_CHAT_STATE_INVALID";
        let parent = private.join("runs");
        plain_directory(&parent)?;
        let parent = parent.canonicalize().map_err(|_| invalid)?;
        let root = parent.join(chat_scope(
            provider_id,
            identity,
            project,
            conversation,
            first,
        ));
        plain_directory(&root)?;
        if root.canonicalize().map_err(|_| invalid)? != root {
            return Err(invalid.into());
        }
        #[cfg(unix)]
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).map_err(|_| invalid)?;
        let cwd = root.join("work");
        plain_directory(&cwd)?;
        let cwd = cwd.canonicalize().map_err(|_| invalid)?;
        let lock = root.join("chat.lock");
        if fs::symlink_metadata(&lock)
            .is_ok_and(|m| !m.is_file() || external_agent_process::is_link(&m))
        {
            return Err(invalid.into());
        }
        let lease = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(lock)
            .map_err(|_| invalid)?;
        fs2::FileExt::try_lock_exclusive(&lease).map_err(|_| "EXTERNAL_AGENT_CHAT_BUSY")?;
        let path = root.join("session.id");
        let session_id = match fs::symlink_metadata(&path) {
            Ok(m) if m.is_file() && !external_agent_process::is_link(&m) && m.len() <= 256 => {
                let mut id = String::new();
                File::open(&path)
                    .and_then(|file| file.take(257).read_to_string(&mut id))
                    .map_err(|_| invalid)?;
                if !valid_session_id(&id) {
                    return Err(invalid.into());
                }
                Some(id)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            _ => return Err(invalid.into()),
        };
        Ok(Self {
            root,
            cwd,
            _lease: lease,
            session_id,
        })
    }

    pub fn bind(&self, id: &str) -> Result<(), String> {
        let invalid = "EXTERNAL_AGENT_CHAT_STATE_INVALID";
        if !valid_session_id(id) {
            return Err(invalid.into());
        }
        if let Some(expected) = &self.session_id {
            return if expected == id {
                Ok(())
            } else {
                Err("EXTERNAL_AGENT_PROTOCOL_IDENTITY".into())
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

struct EphemeralWorkdir {
    root: PathBuf,
    cwd: PathBuf,
}

impl EphemeralWorkdir {
    fn create(private: &Path) -> Result<Self, String> {
        let runs = private.join("runs");
        plain_directory(&runs)?;
        let runs = runs
            .canonicalize()
            .map_err(|_| "EXTERNAL_AGENT_PRIVATE_PATH_INVALID")?;
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let pid = std::process::id();
        let mut root = runs.join(format!("run-{pid}-{nanos}"));
        let mut attempt = 0_u32;
        while root.exists() {
            attempt += 1;
            root = runs.join(format!("run-{pid}-{nanos}-{attempt}"));
        }
        plain_directory(&root)?;
        let cwd = root.join("work");
        plain_directory(&cwd)?;
        let cwd = cwd
            .canonicalize()
            .map_err(|_| "EXTERNAL_AGENT_PRIVATE_PATH_INVALID")?;
        Ok(Self { root, cwd })
    }
}

impl Drop for EphemeralWorkdir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn caller(webview: &Webview) -> Result<(), String> {
    crate::path_policy::ensure_trusted_caller(webview)
        .map_err(|_| "EXTERNAL_AGENT_CALLER_REJECTED")?;
    if webview.label() != "main" {
        return Err("EXTERNAL_AGENT_CALLER_REJECTED".into());
    }
    Ok(())
}

pub fn protect_private_dir<R: tauri::Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    use tauri_plugin_fs::FsExt;
    let root = crate::agent_package::agent_private_dir(app)?.join("external-agents");
    app.fs_scope()
        .forbid_directory(&root, true)
        .map_err(|_| "EXTERNAL_AGENT_PRIVATE_PATH_INVALID")?;
    app.asset_protocol_scope()
        .forbid_directory(&root, true)
        .map_err(|_| "EXTERNAL_AGENT_PRIVATE_PATH_INVALID")?;
    Ok(())
}

fn provider_private_root(app: &AppHandle, spec: &ProviderSpec) -> Result<PathBuf, String> {
    let parent = crate::agent_package::agent_private_dir(app)
        .map_err(|_| "EXTERNAL_AGENT_PRIVATE_PATH_INVALID")?;
    if let Some(app_data) = parent.parent() {
        fs::create_dir_all(app_data).map_err(|_| "EXTERNAL_AGENT_PRIVATE_PATH_INVALID")?;
    }
    plain_directory(&parent)?;
    let external_root = parent.join("external-agents");
    plain_directory(&external_root)?;
    let root = external_root.join(spec.id);
    plain_directory(&root)?;
    Ok(root)
}

fn checked_file(path: &Path, max_bytes: u64) -> Result<File, String> {
    let metadata = fs::symlink_metadata(path).map_err(|_| "EXTERNAL_AGENT_FILE_UNAVAILABLE")?;
    if !metadata.is_file() || external_agent_process::is_link(&metadata) || metadata.len() > max_bytes
    {
        return Err("EXTERNAL_AGENT_FILE_REJECTED".into());
    }
    File::open(path).map_err(|_| "EXTERNAL_AGENT_FILE_UNAVAILABLE".into())
}

fn registration(app: &AppHandle, spec: &ProviderSpec) -> Result<Option<Registration>, String> {
    let root = provider_private_root(app, spec)?;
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
        .map_err(|_| "EXTERNAL_AGENT_REGISTRATION_CORRUPT")?;
    let mut value: Registration =
        serde_json::from_str(&text).map_err(|_| "EXTERNAL_AGENT_REGISTRATION_CORRUPT")?;
    if !contract::valid_version(&value.version) {
        return Err("EXTERNAL_AGENT_REGISTRATION_CORRUPT".into());
    }
    if recovering {
        value.enabled = false;
    }
    Ok(Some(value))
}

fn persist_registration(
    app: &AppHandle,
    spec: &ProviderSpec,
    value: &Registration,
) -> Result<(), String> {
    let root = provider_private_root(app, spec)?;
    let target = root.join("registration.json");
    let staging = root.join("registration.staging");
    let backup = root.join("registration.backup");
    if staging.exists() {
        checked_file(&staging, 32 * 1024)?;
        fs::remove_file(&staging).map_err(|_| "EXTERNAL_AGENT_REGISTRATION_SAVE_FAILED")?;
    }
    let bytes =
        serde_json::to_vec(value).map_err(|_| "EXTERNAL_AGENT_REGISTRATION_SAVE_FAILED")?;
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&staging)
        .map_err(|_| "EXTERNAL_AGENT_REGISTRATION_SAVE_FAILED")?;
    file.write_all(&bytes)
        .and_then(|_| file.sync_all())
        .map_err(|_| "EXTERNAL_AGENT_REGISTRATION_SAVE_FAILED")?;
    drop(file);
    if backup.exists() {
        checked_file(&backup, 32 * 1024)?;
        fs::remove_file(&backup).map_err(|_| "EXTERNAL_AGENT_REGISTRATION_SAVE_FAILED")?;
    }
    if target.exists() {
        checked_file(&target, 32 * 1024)?;
        fs::rename(&target, &backup).map_err(|_| "EXTERNAL_AGENT_REGISTRATION_SAVE_FAILED")?;
    }
    if fs::rename(&staging, &target).is_err() {
        if backup.exists() {
            let _ = fs::rename(&backup, &target);
        }
        return Err("EXTERNAL_AGENT_REGISTRATION_SAVE_FAILED".into());
    }
    if backup.exists() {
        let _ = fs::remove_file(backup);
    }
    Ok(())
}

fn fingerprint(spec: &ProviderSpec, reg: &Registration) -> String {
    let mut hash = Sha256::new();
    for part in [
        "external-agent-v1",
        spec.id,
        &reg.version,
        &reg.target.fingerprint_material(),
    ] {
        hash.update((part.len() as u64).to_le_bytes());
        hash.update(part.as_bytes());
    }
    format!("{:x}", hash.finalize())
}

fn discover_models(
    app: &AppHandle,
    spec: &ProviderSpec,
    reg: &Registration,
) -> Result<Vec<Model>, String> {
    match spec.protocol {
        ProtocolKind::ClaudeStreamJson => Ok(external_agent_claude::discover_models()),
        ProtocolKind::Acp => {
            let root = provider_private_root(app, spec)?;
            let workdir = EphemeralWorkdir::create(&root)?;
            external_agent_acp::discover_models(&reg.target, spec, &workdir.cwd)
        }
    }
}

fn status_with_catalog(
    app: &AppHandle,
    spec: &'static ProviderSpec,
    provider_state: &ProviderState,
    refresh: Option<bool>,
) -> RuntimeStatus {
    let mut selected = None;
    let mut result = RuntimeStatus {
        provider_id: spec.id,
        auth_mode: "cli",
        registered: false,
        enabled: false,
        configured: false,
        compatible: false,
        available: false,
        version: None,
        execution_fingerprint: None,
        active_runs: 0,
        capabilities: contract::capabilities(),
        models: Vec::new(),
        model_catalog_error: None,
        error_code: None,
    };
    if let Ok(data) = provider_state.data.lock() {
        result.active_runs = data
            .runs
            .values()
            .filter(|run| run.collection.status == "running")
            .count();
    }
    match registration(app, spec) {
        Ok(Some(value)) => {
            result.registered = true;
            result.enabled = value.enabled;
            result.configured = true;
            result.version = Some(value.version.clone());
            result.compatible = external_agent_process::verify_launch_target(&value.target).is_ok();
            if !result.compatible {
                result.error_code = Some("EXTERNAL_AGENT_IDENTITY_CHANGED".into());
            } else {
                result.execution_fingerprint = Some(fingerprint(spec, &value));
            }
            selected = Some(value);
        }
        Ok(None) => {
            result.error_code = Some("EXTERNAL_AGENT_NOT_REGISTERED".into());
        }
        Err(error) => {
            result.error_code = Some(error);
        }
    }
    if result.error_code.is_none() && !result.enabled {
        result.error_code = Some("EXTERNAL_AGENT_DISABLED".into());
    }
    result.available = result.registered
        && result.enabled
        && result.configured
        && result.compatible
        && result.error_code.is_none();

    if result.available {
        if let (Some(fp), Some(reg)) = (result.execution_fingerprint.clone(), selected) {
            if let Ok(mut cache) = provider_state.catalog.lock() {
                if let Some(force) = refresh {
                    if let Err(err) = cache.refresh(&fp, force, || discover_models(app, spec, &reg))
                    {
                        if err == "EXTERNAL_AGENT_AUTH_REQUIRED" {
                            result.available = false;
                            result.error_code = Some(err);
                            cache.clear();
                        }
                    }
                }
                if result.available && cache.fingerprint == fp {
                    result.models = cache.models.clone();
                    if cache.failed {
                        result.model_catalog_error = Some("EXTERNAL_AGENT_MODEL_CATALOG_UNAVAILABLE");
                    }
                }
            } else {
                result.model_catalog_error = Some("EXTERNAL_AGENT_MODEL_CATALOG_UNAVAILABLE");
            }
        }
    }
    result
}

fn cancel_provider_runs(provider_state: &ProviderState) {
    if let Ok(mut data) = provider_state.data.lock() {
        data.generation = data.generation.wrapping_add(1);
        for run in data.runs.values_mut() {
            run.cancellation.store(true, Ordering::Release);
            if run.collection.result.take().is_some() {
                run.collection.status = "unknown".into();
                run.collection.error_code = Some("EXTERNAL_AGENT_IDENTITY_CHANGED".into());
            }
        }
    }
}

pub fn shutdown(app: &AppHandle) {
    let providers = app.state::<ExternalAgentRuntimeState>().all_providers();
    for provider in &providers {
        cancel_provider_runs(provider);
    }
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline {
        let active = providers.iter().any(|provider| {
            provider
                .data
                .lock()
                .map(|data| data.runs.values().any(|run| run.collection.status == "running"))
                .unwrap_or(false)
        });
        if !active {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn detect_candidate(spec: &ProviderSpec) -> Result<LaunchTarget, String> {
    let mut candidates = Vec::new();
    let dirs = external_agent_process::search_path_dirs();
    #[cfg(windows)]
    {
        for dir in &dirs {
            candidates.push(dir.join(format!("{}.exe", spec.command)));
            candidates.push(dir.join(format!("{}.cmd", spec.command)));
        }
    }
    #[cfg(not(windows))]
    {
        for dir in &dirs {
            candidates.push(dir.join(spec.command));
        }
        // Prefer a native command or npm symlink anywhere on PATH over a Windows shim.
        #[cfg(target_os = "macos")]
        for dir in &dirs {
            candidates.push(dir.join(format!("{}.cmd", spec.command)));
        }
    }
    for candidate in candidates {
        if !candidate.exists() {
            continue;
        }
        if let Ok(target) = external_agent_process::resolve_launch_target(&candidate) {
            return Ok(target);
        }
    }
    Err("EXTERNAL_AGENT_NOT_DETECTED".into())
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

fn validate_request(request: &ExternalAgentRequest) -> Result<&'static ProviderSpec, String> {
    let spec = contract::provider_spec(&request.provider_id)?;
    if ![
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
        return Err("EXTERNAL_AGENT_INPUT_REJECTED".into());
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
        return Err("EXTERNAL_AGENT_INPUT_REJECTED".into());
    }
    if let Some(schema) = &request.output_schema {
        if !schema.is_object()
            || serde_json::to_vec(schema)
                .map_err(|_| "EXTERNAL_AGENT_SCHEMA_REJECTED")?
                .len()
                > contract::MAX_SCHEMA_BYTES
            || !safe_schema(schema, 0)
        {
            return Err("EXTERNAL_AGENT_SCHEMA_REJECTED".into());
        }
    }
    Ok(spec)
}

#[tauri::command]
pub async fn external_agent_runtime_status(
    app: AppHandle,
    webview: Webview,
    provider_id: String,
    refresh_models: Option<bool>,
) -> Result<RuntimeStatus, String> {
    caller(&webview)?;
    let spec = contract::provider_spec(&provider_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let provider_state = app.state::<ExternalAgentRuntimeState>().provider(spec)?;
        let _lock = provider_state
            .registration
            .lock()
            .map_err(|_| "EXTERNAL_AGENT_STATE_UNAVAILABLE")?;
        Ok(status_with_catalog(
            &app,
            spec,
            &provider_state,
            Some(refresh_models.unwrap_or(false)),
        ))
    })
    .await
    .map_err(|_| "EXTERNAL_AGENT_STATE_UNAVAILABLE".to_string())?
}

#[tauri::command]
pub async fn external_agent_runtime_register(
    app: AppHandle,
    webview: Webview,
    provider_id: String,
    auto_detect: Option<bool>,
) -> Result<RuntimeStatus, String> {
    caller(&webview)?;
    let spec = contract::provider_spec(&provider_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let provider_state = app.state::<ExternalAgentRuntimeState>().provider(spec)?;
        let _lock = provider_state
            .registration
            .lock()
            .map_err(|_| "EXTERNAL_AGENT_STATE_UNAVAILABLE")?;
        let target = if auto_detect == Some(true) {
            detect_candidate(spec)?
        } else {
            let selected = app
                .dialog()
                .file()
                .set_title(format!(
                    "登记本机 {} ({})",
                    spec.display_name, spec.command
                ))
                .blocking_pick_file()
                .ok_or("EXTERNAL_AGENT_REGISTRATION_CANCELLED")?
                .into_path()
                .map_err(|_| "EXTERNAL_AGENT_EXECUTABLE_REJECTED")?;
            external_agent_process::resolve_launch_target(&selected)?
        };

        let protocol_name = match spec.protocol {
            ProtocolKind::Acp => "ACP v1",
            ProtocolKind::ClaudeStreamJson => "Claude Stream JSON",
        };
        let prompt = format!(
            "{}\n\n仅登记你信任的本机 {} 程序。它拥有当前用户的进程权限，摘要登记不构成系统沙箱。\n\n确认后会在独立空目录检查版本和 {} 协议兼容性；启用后将复用本机已登录 CLI 凭据，以只读纯文本模式运行并拒绝本地文件/命令工具调用。",
            target.confirmation_summary(),
            spec.display_name,
            protocol_name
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
            return Err("EXTERNAL_AGENT_REGISTRATION_CANCELLED".into());
        }

        let root = provider_private_root(&app, spec)?;
        let workdir = EphemeralWorkdir::create(&root)?;
        let version = external_agent_process::probe_version(&target, &workdir.cwd)?;
        match spec.protocol {
            ProtocolKind::Acp => {
                external_agent_acp::probe_acp(&target, spec, &workdir.cwd)?;
            }
            ProtocolKind::ClaudeStreamJson => {
                external_agent_claude::probe_claude(&target, &workdir.cwd)?;
            }
        }
        external_agent_process::verify_launch_target(&target)?;

        let next = Registration {
            version,
            target,
            enabled: false,
        };
        persist_registration(&app, spec, &next)?;
        if let Ok(mut cache) = provider_state.catalog.lock() {
            cache.clear();
        }
        cancel_provider_runs(&provider_state);
        Ok(status_with_catalog(&app, spec, &provider_state, None))
    })
    .await
    .map_err(|_| "EXTERNAL_AGENT_STATE_UNAVAILABLE".to_string())?
}

#[tauri::command]
pub async fn external_agent_runtime_configure(
    app: AppHandle,
    webview: Webview,
    provider_id: String,
    enabled: bool,
) -> Result<RuntimeStatus, String> {
    caller(&webview)?;
    let spec = contract::provider_spec(&provider_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let provider_state = app.state::<ExternalAgentRuntimeState>().provider(spec)?;
        let _lock = provider_state
            .registration
            .lock()
            .map_err(|_| "EXTERNAL_AGENT_STATE_UNAVAILABLE")?;
        let mut value = registration(&app, spec)?.ok_or("EXTERNAL_AGENT_NOT_REGISTERED")?;
        if enabled {
            external_agent_process::verify_launch_target(&value.target)?;
        }
        cancel_provider_runs(&provider_state);
        value.enabled = enabled;
        persist_registration(&app, spec, &value)?;
        Ok(status_with_catalog(
            &app,
            spec,
            &provider_state,
            enabled.then_some(false),
        ))
    })
    .await
    .map_err(|_| "EXTERNAL_AGENT_STATE_UNAVAILABLE".to_string())?
}

#[tauri::command]
pub async fn external_agent_runtime_remove(
    app: AppHandle,
    webview: Webview,
    provider_id: String,
) -> Result<RuntimeStatus, String> {
    caller(&webview)?;
    let spec = contract::provider_spec(&provider_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let provider_state = app.state::<ExternalAgentRuntimeState>().provider(spec)?;
        let _lock = provider_state
            .registration
            .lock()
            .map_err(|_| "EXTERNAL_AGENT_STATE_UNAVAILABLE")?;
        cancel_provider_runs(&provider_state);
        if let Ok(mut cache) = provider_state.catalog.lock() {
            cache.clear();
        }
        let root = provider_private_root(&app, spec)?;
        for name in ["registration.json", "registration.backup", "registration.staging"] {
            let path = root.join(name);
            if path.exists() {
                checked_file(&path, 32 * 1024)?;
                fs::remove_file(path).map_err(|_| "EXTERNAL_AGENT_REGISTRATION_SAVE_FAILED")?;
            }
        }
        Ok(status_with_catalog(&app, spec, &provider_state, None))
    })
    .await
    .map_err(|_| "EXTERNAL_AGENT_STATE_UNAVAILABLE".to_string())?
}

fn registration_from_lease(
    app: &AppHandle,
    spec: &ProviderSpec,
    provider_state: &ProviderState,
    expected: &str,
    generation: u64,
) -> Result<(), String> {
    let value = registration(app, spec)?
        .filter(|v| v.enabled)
        .ok_or("EXTERNAL_AGENT_IDENTITY_CHANGED")?;
    if fingerprint(spec, &value) != expected
        || external_agent_process::verify_launch_target(&value.target).is_err()
        || provider_state
            .data
            .lock()
            .map_err(|_| "EXTERNAL_AGENT_STATE_UNAVAILABLE")?
            .generation
            != generation
    {
        return Err("EXTERNAL_AGENT_IDENTITY_CHANGED".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn external_agent_runtime_start(
    app: AppHandle,
    webview: Webview,
    request: ExternalAgentRequest,
    on_progress: Channel<ExternalAgentProgress>,
) -> Result<ExternalAgentResult, String> {
    caller(&webview)?;
    let spec = validate_request(&request)?;
    tauri::async_runtime::spawn_blocking(move || {
        let provider_state = app.state::<ExternalAgentRuntimeState>().provider(spec)?;
        let mut request = request;
        let (reg, cancellation, turn_submitted, generation) = {
            let _lock = provider_state
                .registration
                .lock()
                .map_err(|_| "EXTERNAL_AGENT_STATE_UNAVAILABLE")?;
            let reg = registration(&app, spec)?
                .filter(|v| v.enabled)
                .ok_or("EXTERNAL_AGENT_NOT_AVAILABLE")?;
            if fingerprint(spec, &reg) != request.expected_fingerprint {
                return Err("EXTERNAL_AGENT_IDENTITY_CHANGED".into());
            }
            external_agent_process::verify_launch_target(&reg.target)?;
            let model = provider_state
                .catalog
                .lock()
                .map_err(|_| "EXTERNAL_AGENT_STATE_UNAVAILABLE")?
                .selected(&request.expected_fingerprint, &request.model_id)?;
            request.effort = model.resolve_effort(request.effort.as_deref())?;
            let mut data = provider_state
                .data
                .lock()
                .map_err(|_| "EXTERNAL_AGENT_STATE_UNAVAILABLE")?;
            if data.seen(&request.invocation_id) {
                return Err("EXTERNAL_AGENT_INVOCATION_ALREADY_STARTED".into());
            }
            data.reserve_receipt()?;
            if data
                .runs
                .values()
                .filter(|v| v.collection.status == "running")
                .count()
                >= MAX_CONCURRENT_RUNS
            {
                return Err("EXTERNAL_AGENT_CONCURRENCY_LIMIT".into());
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
            (reg, cancellation, turn_submitted, generation)
        };

        let mut outcome: Result<ExternalAgentResult, String> = (|| {
            let root = provider_private_root(&app, spec)?;
            let session = request
                .chat_session_id
                .as_deref()
                .map(|session_id| {
                    ChatSession::open(
                        &root,
                        spec.id,
                        &request.expected_fingerprint,
                        &request.project_id,
                        &request.conversation_id,
                        session_id,
                    )
                })
                .transpose()?;
            let authorized_worktree = match (
                request.workspace_grant_id.as_deref(),
                request.workspace_worktree_id.as_deref(),
            ) {
                (Some(grant_id), Some(worktree_id)) => {
                    if request.direct_chat || request.chat_session_id.is_some() || !matches!(spec.protocol, ProtocolKind::ClaudeStreamJson) {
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
            let ephemeral = if session.is_none() && authorized_worktree.is_none() {
                Some(EphemeralWorkdir::create(&root)?)
            } else {
                None
            };
            let workspace_write = authorized_worktree.is_some();
            let cwd = match (&authorized_worktree, &session, &ephemeral) {
                (Some(wt), _, _) => wt.as_path(),
                (None, Some(chat), _) => chat.cwd.as_path(),
                (None, None, Some(work)) => work.cwd.as_path(),
                (None, None, None) => return Err("EXTERNAL_AGENT_PRIVATE_PATH_INVALID".into()),
            };
            match spec.protocol {
                ProtocolKind::Acp => external_agent_acp::execute(
                    &reg.target,
                    spec,
                    cwd,
                    &request,
                    Arc::clone(&cancellation),
                    Arc::clone(&turn_submitted),
                    &on_progress,
                    session.as_ref(),
                ),
                ProtocolKind::ClaudeStreamJson => external_agent_claude::execute(
                    &reg.target,
                    cwd,
                    &request,
                    Arc::clone(&cancellation),
                    Arc::clone(&turn_submitted),
                    &on_progress,
                    session.as_ref(),
                    workspace_write,
                ),
            }
        })();

        let _lock = provider_state
            .registration
            .lock()
            .map_err(|_| "EXTERNAL_AGENT_STATE_UNAVAILABLE")?;
        if outcome.is_ok()
            && registration_from_lease(
                &app,
                spec,
                &provider_state,
                &request.expected_fingerprint,
                generation,
            )
            .is_err()
        {
            outcome = Err("EXTERNAL_AGENT_IDENTITY_CHANGED".into());
        }
        let mut data = provider_state
            .data
            .lock()
            .map_err(|_| "EXTERNAL_AGENT_STATE_UNAVAILABLE")?;
        if cancellation.load(Ordering::Acquire) {
            outcome = Err("EXTERNAL_AGENT_CANCELLED".into());
        }
        if let Some(run) = data.runs.get_mut(&request.invocation_id) {
            run.collection.turn_submitted = Some(turn_submitted.load(Ordering::Acquire));
            match &outcome {
                Ok(result) => {
                    run.collection.status = "completed".into();
                    run.collection.result = Some(result.clone());
                }
                Err(error) => {
                    run.collection.status = if error == "EXTERNAL_AGENT_CANCELLED" {
                        "cancelled"
                    } else {
                        "failed"
                    }
                    .into();
                    run.collection.error_code = Some(error.clone());
                }
            }
            let _ = on_progress.send(ExternalAgentProgress {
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
    .map_err(|_| "EXTERNAL_AGENT_RESULT_UNKNOWN".to_string())?
}

#[tauri::command]
pub fn external_agent_runtime_cancel(
    app: AppHandle,
    webview: Webview,
    provider_id: String,
    invocation_id: String,
) -> Result<bool, String> {
    caller(&webview)?;
    let spec = contract::provider_spec(&provider_id)?;
    if !valid_id(&invocation_id) {
        return Err("EXTERNAL_AGENT_INPUT_REJECTED".into());
    }
    let provider_state = app.state::<ExternalAgentRuntimeState>().provider(spec)?;
    let mut data = provider_state
        .data
        .lock()
        .map_err(|_| "EXTERNAL_AGENT_STATE_UNAVAILABLE")?;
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
                error_code: Some("EXTERNAL_AGENT_CANCELLED".into()),
            },
        },
    );
    Ok(true)
}

#[tauri::command]
pub fn external_agent_runtime_collect(
    app: AppHandle,
    webview: Webview,
    provider_id: String,
    invocation_id: String,
) -> Result<Collection, String> {
    caller(&webview)?;
    let spec = contract::provider_spec(&provider_id)?;
    if !valid_id(&invocation_id) {
        return Err("EXTERNAL_AGENT_INPUT_REJECTED".into());
    }
    let provider_state = app.state::<ExternalAgentRuntimeState>().provider(spec)?;
    let mut data = provider_state
        .data
        .lock()
        .map_err(|_| "EXTERNAL_AGENT_STATE_UNAVAILABLE")?;
    if let Some(run) = data.runs.get_mut(&invocation_id) {
        run.collection.turn_submitted = Some(run.turn_submitted.load(Ordering::Acquire));
        if run.created.elapsed() > Duration::from_secs(600) && run.collection.status != "running" {
            run.collection.result = None;
            run.collection.status = "unknown".into();
            run.collection.error_code = Some("EXTERNAL_AGENT_RECEIPT_EXPIRED".into());
        }
        return Ok(run.collection.clone());
    }
    Ok(Collection {
        invocation_id,
        status: "unknown".into(),
        turn_submitted: None,
        result: None,
        error_code: Some("EXTERNAL_AGENT_RESULT_UNKNOWN".into()),
    })
}
