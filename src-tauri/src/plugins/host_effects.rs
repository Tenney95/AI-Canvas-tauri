//! 插件的受控联网、私有偏好和原生切图。插件界面只持有宿主签发的引用。
use crate::{
    path_policy::ensure_trusted_caller,
    plugin_registry::{self, PluginHostGrant},
};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::{
    collections::HashMap,
    fs,
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager, Webview};
use tauri_plugin_dialog::DialogExt;
use tokio_util::sync::CancellationToken;
use url::Url;

#[path = "ui_slice.rs"]
mod ui_slice;
#[path = "ui_slice_pixels.rs"]
mod ui_slice_pixels;
#[path = "ui_slice_text.rs"]
mod ui_slice_text;
#[cfg(windows)]
#[path = "ui_slice_ocr.rs"]
mod ui_slice_ocr;

const MAX_REQUEST_BYTES: usize = 64 * 1024;
const MAX_RESPONSE_BYTES: usize = 256 * 1024;
const MAX_SETTINGS_BYTES: usize = 256 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const UI_SLICE_SELECTION_TTL: Duration = Duration::from_secs(60);
const MAX_UI_SLICE_SESSIONS: usize = 8;
const MAX_UI_SLICE_DRAFTS: usize = 192;
static UI_SLICE_PICKER_SLOT: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);

#[derive(Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PluginHostIdentity {
    pub plugin_id: String,
    pub source_digest: String,
    pub revision_digest: String,
    pub tool_id: String,
    pub invocation_id: String,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum UiSlicePicker {
    OpenDraft,
    SaveDraft,
    Export,
}

#[derive(Deserialize)]
#[serde(tag = "type", deny_unknown_fields)]
pub(crate) enum HostEffect {
    #[serde(rename = "network.request")]
    Network {
        url: String,
        #[serde(default = "get_method")]
        method: String,
        #[serde(default)]
        headers: HashMap<String, String>,
        body: Option<String>,
    },
    #[serde(rename = "settings.get")]
    Get { key: String },
    #[serde(rename = "settings.set")]
    Set { key: String, value: Value },
    #[serde(rename = "settings.delete")]
    Delete { key: String },
    #[serde(rename = "image.uiSlice.sessionOpen", rename_all = "camelCase")]
    UiSliceSessionOpen { native_window: bool },
    #[serde(rename = "image.uiSlice.sessionClose")]
    UiSliceSessionClose,
    #[serde(rename = "image.uiSlice.inspect", rename_all = "camelCase")]
    UiSliceInspect { source_path: String, assume_srgb: bool },
    #[serde(rename = "image.uiSlice.ocr", rename_all = "camelCase")]
    UiSliceOcr { source_path: String, source_sha256: String, assume_srgb: bool, limit: usize },
    #[serde(rename = "image.uiSlice.pick", rename_all = "camelCase")]
    UiSlicePick { purpose: UiSlicePicker, file_name: Option<String> },
    #[serde(rename = "image.uiSlice.openDraft", rename_all = "camelCase")]
    UiSliceOpenDraft { source_path: String, selection_id: String, assume_srgb: bool },
    #[serde(rename = "image.uiSlice.prepareGeneration", rename_all = "camelCase")]
    UiSlicePrepareGeneration {
        request: ui_slice::PrepareGeneration,
        expected_root: String,
        #[serde(default)]
        legacy_output: bool,
    },
    #[serde(rename = "image.uiSlice.publish", rename_all = "camelCase")]
    UiSlicePublish {
        source_path: String,
        selection_id: Option<String>,
        source_sha256: String,
        assume_srgb: bool,
        items: Vec<ui_slice_pixels::Item>,
        #[serde(default)]
        missing: Vec<ui_slice::Missing>,
        #[serde(default)]
        include_source: bool,
        #[serde(default)]
        new_draft: bool,
        draft_ref: Option<String>,
        text_workpack: Option<ui_slice_text::TextWorkpack>,
        #[serde(default)]
        generation_files: Vec<ui_slice::GenerationFile>,
        history_draft_ref: Option<String>,
    },
}

fn get_method() -> String {
    "GET".to_string()
}
fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

struct PendingRequest {
    token: CancellationToken,
    active: bool,
    created: Instant,
}
type RequestMap = HashMap<(String, String), PendingRequest>;
static REQUESTS: OnceLock<Mutex<RequestMap>> = OnceLock::new();
fn requests() -> &'static Mutex<RequestMap> {
    REQUESTS.get_or_init(|| Mutex::new(HashMap::new()))
}

struct RequestLease {
    key: (String, String),
    token: CancellationToken,
}
impl RequestLease {
    fn register(plugin_id: &str, request_id: &str, session: Option<&CancellationToken>) -> Result<Self, String> {
        if !valid_id(plugin_id) || !valid_id(request_id) {
            return Err("插件请求身份无效".into());
        }
        let key = (plugin_id.to_string(), request_id.to_string());
        let mut map = requests().lock().map_err(|_| "插件请求锁异常")?;
        map.retain(|_, entry| entry.active || entry.created.elapsed() < Duration::from_secs(60));
        if let Some(entry) = map.get(&key) {
            if entry.active {
                return Err("插件请求 ID 正在使用".into());
            }
            map.remove(&key);
            return Err("插件操作已取消".into());
        }
        if map.len() >= 64
            || map.values().filter(|entry| entry.active).count() >= 16
            || map
                .iter()
                .filter(|((id, _), entry)| id == plugin_id && entry.active)
                .count()
                >= 4
        {
            return Err("插件宿主请求并发已达上限".into());
        }
        let token = session.map_or_else(CancellationToken::new, CancellationToken::child_token);
        map.insert(
            key.clone(),
            PendingRequest {
                token: token.clone(),
                active: true,
                created: Instant::now(),
            },
        );
        Ok(Self { key, token })
    }
}
impl Drop for RequestLease {
    fn drop(&mut self) {
        if let Ok(mut map) = requests().lock() {
            map.remove(&self.key);
        }
    }
}

pub(crate) fn cancel_plugin_requests(plugin_id: Option<&str>) {
    if let Ok(map) = requests().lock() {
        for ((id, _), entry) in map.iter() {
            if plugin_id.is_none_or(|expected| expected == id) {
                entry.token.cancel();
            }
        }
    }
    if plugin_id.is_none_or(|id| id == UI_SLICE_PLUGIN_ID) {
        revoke_all_ui_slice_sessions();
    }
}

fn cancel_request(plugin_id: &str, request_id: &str) -> Result<(), String> {
    if !valid_id(plugin_id) || !valid_id(request_id) {
        return Err("插件请求身份无效".into());
    }
    let mut map = requests().lock().map_err(|_| "插件请求锁异常")?;
    map.retain(|_, entry| entry.active || entry.created.elapsed() < Duration::from_secs(60));
    let key = (plugin_id.to_string(), request_id.to_string());
    if !map.contains_key(&key) {
        if map.len() >= 64 {
            return Err("插件取消记录已达上限".into());
        }
        // 取消可能比执行命令先到，短期标记让后到的请求也能立即停止。
        map.insert(
            key.clone(),
            PendingRequest {
                token: CancellationToken::new(),
                active: false,
                created: Instant::now(),
            },
        );
    }
    map.get(&key).expect("request inserted").token.cancel();
    Ok(())
}

fn ensure_host_caller(webview: &Webview) -> Result<(), String> {
    ensure_trusted_caller(webview)?;
    if webview.label() != "main" {
        return Err("插件宿主能力只能由主窗口调用".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn cancel_plugin_host_effect(
    webview: Webview,
    plugin_id: String,
    request_id: String,
) -> Result<(), String> {
    ensure_host_caller(&webview)?;
    let result = cancel_request(&plugin_id, &request_id);
    if plugin_id == UI_SLICE_PLUGIN_ID {
        if let Ok(mut sessions) = ui_slice_sessions().lock() {
            for session in sessions.values_mut() {
                if session.selection.as_ref().is_some_and(|selection| selection.id == request_id) {
                    session.selection = None;
                }
            }
        }
    }
    result
}

fn require_permission(grant: &PluginHostGrant, permission: &str) -> Result<(), String> {
    if !grant.permissions.iter().any(|value| value == permission) {
        return Err(format!("插件未声明 {permission} 权限"));
    }
    Ok(())
}

pub(crate) fn validate_origin(raw: &str) -> Result<(), String> {
    let url = Url::parse(raw).map_err(|_| "网络授权必须是精确的公共 HTTPS 来源")?;
    let host = url.host_str().unwrap_or("");
    if raw.len() > 512
        || url.scheme() != "https"
        || url.origin().ascii_serialization() != raw
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
        || !matches!(url.host(), Some(url::Host::Domain(_)))
        || !host.contains('.')
        || host.len() > 253
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.split('.').any(|label| {
            label.is_empty()
                || label.len() > 63
                || label.starts_with('-')
                || label.ends_with('-')
                || !label
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
        })
    {
        return Err("网络授权必须是精确的公共 HTTPS 来源，不能包含路径、端口或 IP".into());
    }
    Ok(())
}

fn validate_request(
    url: &str,
    method: &str,
    headers: &HashMap<String, String>,
    body: Option<&str>,
    origins: &[String],
) -> Result<Url, String> {
    if url.len() > 4096 {
        return Err("网络请求 URL 过长".into());
    }
    let parsed = Url::parse(url).map_err(|_| "网络请求 URL 无效")?;
    let origin = parsed.origin().ascii_serialization();
    validate_origin(&origin)?;
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.fragment().is_some()
        || !origins.contains(&origin)
    {
        return Err("网络请求来源未获授权".into());
    }
    if !["GET", "POST", "PUT", "PATCH", "DELETE"].contains(&method)
        || (method == "GET" && body.is_some())
    {
        return Err("网络请求方法或正文无效".into());
    }
    if body.is_some_and(|value| value.len() > MAX_REQUEST_BYTES) {
        return Err("网络请求正文超过 64 KiB".into());
    }
    if headers.len() > 16 {
        return Err("网络请求 header 过多".into());
    }
    for (name, value) in headers {
        if !["accept", "content-type", "authorization", "x-api-key"]
            .contains(&name.to_ascii_lowercase().as_str())
            || value.len() > 4096
            || value.contains(['\r', '\n'])
            || reqwest::header::HeaderValue::from_str(value).is_err()
        {
            return Err("网络请求 header 无效或未获支持".into());
        }
    }
    Ok(parsed)
}

fn validate_addresses(addresses: &[SocketAddr]) -> Result<(), String> {
    if addresses.is_empty()
        || addresses.len() > 64
        || addresses
            .iter()
            .any(|address| crate::assistant_web::is_disallowed_ip(address.ip()))
    {
        return Err("网络请求目标不是公共地址".into());
    }
    Ok(())
}

async fn request_network(
    url: Url,
    method: String,
    headers: HashMap<String, String>,
    body: Option<String>,
) -> Result<Value, String> {
    let host = url.host_str().ok_or("网络请求缺少域名")?;
    let addresses: Vec<_> = tokio::net::lookup_host((host, 443))
        .await
        .map_err(|_| "网络请求域名解析失败")?
        .take(65)
        .collect();
    validate_addresses(&addresses)?;
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .resolve_to_addrs(host, &addresses)
        .connect_timeout(Duration::from_secs(10))
        .timeout(REQUEST_TIMEOUT)
        .build()
        .map_err(|_| "无法创建插件网络请求")?;
    let method = reqwest::Method::from_bytes(method.as_bytes()).map_err(|_| "网络请求方法无效")?;
    let mut request = client.request(method, url);
    for (name, value) in headers {
        request = request.header(name, value);
    }
    if let Some(body) = body {
        request = request.body(body);
    }
    let response = request.send().await.map_err(|_| "插件网络请求失败")?;
    read_network_response(response).await
}

async fn read_network_response(mut response: reqwest::Response) -> Result<Value, String> {
    if response.status().is_redirection() {
        return Err("插件网络请求不允许重定向，请使用获准的最终地址".into());
    }
    if response
        .content_length()
        .is_some_and(|bytes| bytes > MAX_RESPONSE_BYTES as u64)
    {
        return Err("网络响应超过 256 KiB".into());
    }
    let status = response.status().as_u16();
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string();
    if content_type.len() > 1024 {
        return Err("网络响应 Content-Type 过长".into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "无法读取插件网络响应")? {
        if bytes
            .len()
            .checked_add(chunk.len())
            .is_none_or(|size| size > MAX_RESPONSE_BYTES)
        {
            return Err("网络响应超过 256 KiB".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    let text = String::from_utf8(bytes).map_err(|_| "网络响应必须是 UTF-8 文本")?;
    if text.encode_utf16().count() > 256_000 {
        return Err("网络响应字符串超过 256000 个字符".into());
    }
    Ok(json!({ "status": status, "contentType": content_type, "body": text }))
}

fn sensitive_key(key: &str) -> bool {
    let normalized: String = key
        .chars()
        .filter(|character| character.is_ascii_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect();
    matches!(
        normalized.as_str(),
        "apikey"
            | "password"
            | "secret"
            | "token"
            | "accesstoken"
            | "refreshtoken"
            | "authorization"
            | "credential"
            | "credentials"
            | "filepath"
            | "absolutepath"
            | "filecontent"
            | "webpagebody"
    )
}
fn validate_key(key: &str) -> Result<(), String> {
    if key.is_empty()
        || key.len() > 64
        || !key.as_bytes()[0].is_ascii_alphabetic()
        || !key
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
        || sensitive_key(key)
    {
        return Err("插件设置 key 无效或包含敏感字段".into());
    }
    Ok(())
}
fn validate_setting(value: &Value, depth: usize) -> Result<(), String> {
    if depth > 8 {
        return Err("插件设置嵌套深度不能超过 8 层".into());
    }
    match value {
        Value::String(text)
            if text.starts_with('/')
                || text.starts_with("\\\\")
                || text.starts_with("file:")
                || text.starts_with("asset:")
                || (text.as_bytes().get(1) == Some(&b':')
                    && text
                        .as_bytes()
                        .get(2)
                        .is_some_and(|byte| matches!(byte, b'/' | b'\\'))) =>
        {
            return Err("插件设置不能保存本地绝对路径".into())
        }
        Value::Array(values) => {
            if values.len() > 256 {
                return Err("插件设置数组不能超过 256 项".into());
            }
            for value in values {
                validate_setting(value, depth + 1)?;
            }
        }
        Value::Object(values) => {
            if values.len() > 128 {
                return Err("插件设置对象不能超过 128 个键".into());
            }
            for (key, value) in values {
                if sensitive_key(key)
                    || matches!(key.as_str(), "__proto__" | "constructor" | "prototype")
                {
                    return Err("插件设置不能保存凭据、路径或正文等敏感字段".into());
                }
                validate_setting(value, depth + 1)?;
            }
        }
        _ => {}
    }
    Ok(())
}

fn plain_path(path: &Path, directory: bool) -> Result<bool, String> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(_) => return Err("插件设置文件不可用".into()),
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return Err("插件设置路径不能是重解析点".into());
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if !directory && metadata.nlink() != 1 {
            return Err("插件设置文件不能有多个硬链接".into());
        }
    }
    if metadata.file_type().is_symlink()
        || (directory && !metadata.is_dir())
        || (!directory && !metadata.is_file())
    {
        return Err("插件设置路径不安全".into());
    }
    Ok(true)
}
fn settings_path(private_dir: &Path, plugin_id: &str) -> Result<PathBuf, String> {
    if !valid_id(plugin_id) || plugin_id == "." || plugin_id == ".." {
        return Err("插件设置身份无效".into());
    }
    if !plain_path(private_dir, true)? {
        return Err("插件私有目录不存在".into());
    }
    let directory = private_dir.join("settings");
    if !plain_path(&directory, true)? {
        fs::create_dir(&directory).map_err(|_| "无法创建插件设置目录")?;
    }
    Ok(directory.join(format!("{plugin_id}.json")))
}
fn read_settings(path: &Path) -> Result<Map<String, Value>, String> {
    let backup = path.with_extension("json.bak");
    if !plain_path(path, false)? {
        if !plain_path(&backup, false)? {
            return Ok(Map::new());
        }
        fs::rename(&backup, path).map_err(|_| "无法恢复插件设置")?;
    }
    if fs::metadata(path).map_err(|_| "插件设置文件不可用")?.len() > MAX_SETTINGS_BYTES as u64
    {
        return Err("插件设置文件超过大小限制".into());
    }
    let bytes = fs::read(path).map_err(|_| "无法读取插件设置")?;
    if bytes.len() > MAX_SETTINGS_BYTES {
        return Err("插件设置文件超过大小限制".into());
    }
    let values: Map<String, Value> =
        serde_json::from_slice(&bytes).map_err(|_| "插件设置文件损坏")?;
    if values.len() > 128 {
        return Err("插件设置最多保存 128 个键".into());
    }
    for (key, value) in &values {
        validate_key(key)?;
        validate_setting(value, 1)?;
    }
    Ok(values)
}
fn write_settings(
    path: &Path,
    values: &Map<String, Value>,
    token: &CancellationToken,
) -> Result<(), String> {
    let bytes = serde_json::to_vec(values).map_err(|_| "插件设置无法序列化")?;
    if values.len() > 128 || bytes.len() > MAX_SETTINGS_BYTES {
        return Err("插件设置总大小超过 256 KiB 或 128 个键".into());
    }
    let temporary = path.with_extension("json.tmp");
    let backup = path.with_extension("json.bak");
    let has_file = plain_path(path, false)?;
    for stale in [&temporary, &backup] {
        if plain_path(stale, false)? {
            fs::remove_file(stale).map_err(|_| "无法清理插件设置暂存")?;
        }
    }
    fs::write(&temporary, bytes).map_err(|_| "无法暂存插件设置")?;
    if token.is_cancelled() {
        let _ = fs::remove_file(&temporary);
        return Err("插件操作已取消".into());
    }
    if has_file {
        fs::rename(path, &backup).map_err(|_| "无法准备插件设置更新")?;
    }
    if fs::rename(&temporary, path).is_err() {
        if has_file {
            let _ = fs::rename(&backup, path);
        }
        let _ = fs::remove_file(&temporary);
        return Err("无法提交插件设置".into());
    }
    if has_file {
        let _ = fs::remove_file(&backup);
    }
    Ok(())
}
pub(crate) fn remove_settings_at(private_dir: &Path, plugin_id: &str) -> Result<(), String> {
    let directory = private_dir.join("settings");
    if !plain_path(&directory, true)? {
        return Ok(());
    }
    let path = settings_path(private_dir, plugin_id)?;
    for path in [
        path.clone(),
        path.with_extension("json.bak"),
        path.with_extension("json.tmp"),
    ] {
        if plain_path(&path, false)? {
            fs::remove_file(&path).map_err(|_| "无法清理插件设置")?;
        }
    }
    Ok(())
}

fn execute_settings(
    private_dir: &Path,
    plugin_id: &str,
    grant: &PluginHostGrant,
    effect: &HostEffect,
    token: &CancellationToken,
) -> Result<Value, String> {
    let (key, permission) = match effect {
        HostEffect::Get { key } => (key, "settings.read"),
        HostEffect::Set { key, .. } | HostEffect::Delete { key } => (key, "settings.write"),
        _ => return Err("插件设置操作无效".into()),
    };
    require_permission(grant, permission)?;
    validate_key(key)?;
    if token.is_cancelled() {
        return Err("插件操作已取消".into());
    }
    let path = settings_path(private_dir, plugin_id)?;
    let mut values = read_settings(&path)?;
    match effect {
        HostEffect::Get { .. } => {
            Ok(json!({ "value": values.get(key), "found": values.contains_key(key) }))
        }
        HostEffect::Set { value, .. } => {
            validate_setting(value, 1)?;
            if serde_json::to_vec(value)
                .map_err(|_| "插件设置无法序列化")?
                .len()
                > MAX_REQUEST_BYTES
            {
                return Err("单个插件设置超过 64 KiB".into());
            }
            values.insert(key.clone(), value.clone());
            write_settings(&path, &values, token)?;
            Ok(json!({ "saved": true }))
        }
        HostEffect::Delete { .. } => {
            let removed = values.remove(key).is_some();
            if removed {
                write_settings(&path, &values, token)?;
            }
            Ok(json!({ "removed": removed }))
        }
        _ => unreachable!(),
    }
}

const UI_SLICE_PLUGIN_ID: &str = "ai-canvas.ui-slice";
const UI_SLICE_TOOL_ID: &str = "slice-image";
const UI_SLICE_SESSION_CLOSED: &str = "切图会话已关闭";
const UI_SLICE_SELECTION_INVALID: &str = "文件选择已失效，请重新选择";
const UI_SLICE_STORAGE_ERROR: &str = "切图素材目录不可用或归属未能确认。请重新打开原项目并检查文件保存位置。";
const UI_SLICE_PNG_MAX_BYTES: usize = 32 * 1024 * 1024;

fn ui_slice_root_identity(directory: &Path) -> Result<file_id::FileId, String> {
    let metadata = fs::symlink_metadata(directory).map_err(|_| UI_SLICE_STORAGE_ERROR)?;
    if !metadata.is_dir() || crate::path_policy::is_link_or_reparse(&metadata) {
        return Err(UI_SLICE_STORAGE_ERROR.into());
    }
    file_id::get_file_id(directory).map_err(|_| UI_SLICE_STORAGE_ERROR.into())
}

pub(super) struct UiSliceSelection {
    pub(super) path: PathBuf,
    pub(super) identity: file_id::FileId,
    pub(super) archive_name: Option<String>,
}

struct PickedUiSlicePath {
    id: String,
    purpose: UiSlicePicker,
    selection: UiSliceSelection,
    created_at: Instant,
}

struct UiSliceDraft {
    source_sha256: String,
    file: ui_slice::DraftFile,
}

struct UiSliceSession {
    identity: PluginHostIdentity,
    native_window: bool,
    token: CancellationToken,
    selection: Option<PickedUiSlicePath>,
    drafts: HashMap<String, UiSliceDraft>,
}

impl UiSliceSession {
    fn take_selection(&mut self, id: &str, purpose: UiSlicePicker) -> Result<UiSliceSelection, String> {
        if self.selection.as_ref().is_some_and(|selection| selection.created_at.elapsed() >= UI_SLICE_SELECTION_TTL) {
            self.selection = None;
        }
        if self.selection.as_ref().is_some_and(|selection| selection.id == id && selection.purpose == purpose) {
            return self.selection.take().map(|selection| selection.selection).ok_or_else(|| UI_SLICE_SELECTION_INVALID.into());
        }
        Err(UI_SLICE_SELECTION_INVALID.into())
    }
}

impl Drop for UiSliceSession {
    fn drop(&mut self) {
        self.token.cancel();
    }
}

static UI_SLICE_SESSIONS: OnceLock<Mutex<HashMap<String, UiSliceSession>>> = OnceLock::new();

fn ui_slice_sessions() -> &'static Mutex<HashMap<String, UiSliceSession>> {
    UI_SLICE_SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn with_ui_slice_session<T>(
    identity: &PluginHostIdentity,
    operation: impl FnOnce(&mut UiSliceSession) -> Result<T, String>,
) -> Result<T, String> {
    let mut sessions = ui_slice_sessions().lock().map_err(|_| UI_SLICE_SESSION_CLOSED)?;
    let session = sessions.get_mut(&identity.invocation_id)
        .filter(|session| session.identity == *identity && !session.token.is_cancelled())
        .ok_or(UI_SLICE_SESSION_CLOSED)?;
    operation(session)
}

pub(crate) fn revoke_ui_slice_session(plugin_id: &str, invocation_id: &str) {
    if plugin_id == UI_SLICE_PLUGIN_ID {
        if let Ok(mut sessions) = ui_slice_sessions().lock() {
            sessions.remove(invocation_id);
        }
    }
}

pub(crate) fn revoke_all_ui_slice_sessions() {
    if let Ok(mut sessions) = ui_slice_sessions().lock() {
        sessions.clear();
    }
}

fn with_ui_slice_authority<T>(
    app: &AppHandle,
    identity: &PluginHostIdentity,
    operation: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    plugin_registry::with_plugin_host_authority(app, identity, |_, grant| {
        require_permission(grant, "ui.custom")?;
        require_permission(grant, "files.connected.read")?;
        require_permission(grant, "files.output.create")?;
        operation()
    })
}

fn save_ui_slice_draft(
    identity: &PluginHostIdentity,
    token: &CancellationToken,
    mut result: Value,
    source_sha256: String,
    draft_ref: Option<String>,
) -> Result<Value, String> {
    let fields = result.as_object_mut().ok_or("切图回执格式无效")?;
    if let Some(draft) = fields.remove("draft") {
        let draft = serde_json::from_value(draft).map_err(|_| "切图草稿回执格式无效")?;
        let draft_ref = match draft_ref {
            Some(id) => id,
            None => {
                let bytes = crate::secure_random::random_bytes::<32>().map_err(|_| "无法分配草稿引用")?;
                bytes.iter().map(|byte| format!("{byte:02x}")).collect()
            }
        };
        with_ui_slice_session(identity, |session| {
            ui_slice_pixels::check_cancelled(token)?;
            if session.drafts.len() >= MAX_UI_SLICE_DRAFTS && !session.drafts.contains_key(&draft_ref) {
                return Err("当前窗口的草稿引用已达上限".into());
            }
            session.drafts.insert(draft_ref.clone(), UiSliceDraft { source_sha256, file: draft });
            Ok(())
        })?;
        fields.insert("draftRef".into(), Value::String(draft_ref));
    }
    Ok(result)
}

async fn pick_ui_slice_path(
    app: &AppHandle,
    identity: &PluginHostIdentity,
    request_id: &str,
    purpose: UiSlicePicker,
    file_name: Option<&str>,
    native_window: bool,
    token: &CancellationToken,
) -> Result<Value, String> {
    let archive_name = match (purpose, file_name) {
        (UiSlicePicker::SaveDraft, Some(name)) => Some(ui_slice::workpack_file_name(name)?),
        (_, None) => None,
        _ => return Err("只有保存工作包时可指定文件名".into()),
    };
    let _picker = tokio::select! {
        biased;
        _ = token.cancelled() => return Err("切图操作已取消".into()),
        slot = UI_SLICE_PICKER_SLOT.acquire() => slot.map_err(|_| "文件选择器不可用")?,
    };
    let owner_label = with_ui_slice_authority(app, identity, || {
        let owner_label = crate::plugin_window::dialog_owner_label(identity, native_window)?;
        with_ui_slice_session(identity, |session| {
            ui_slice_pixels::check_cancelled(token)?;
            session.selection = None;
            Ok(owner_label)
        })
    })?;
    let owner = app.get_webview_window(&owner_label).ok_or("切图窗口已关闭")?;
    let dialog = app.dialog().file().set_parent(&owner);
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let done = move |selected| { let _ = sender.send(selected); };
    match purpose {
        UiSlicePicker::OpenDraft => dialog.set_title("选择切图工作稿")
            .add_filter("切图工作稿", &["zip"]).pick_file(done),
        UiSlicePicker::SaveDraft if archive_name.is_some() => dialog.set_title("选择 PS 工作包保存目录").pick_folder(done),
        UiSlicePicker::SaveDraft => dialog.set_title("保存 PS 工作包")
            .add_filter("PS 工作包", &["zip"])
            .set_file_name(format!("ui-slice-draft-{request_id}.zip"))
            .save_file(done),
        UiSlicePicker::Export => dialog.set_title("选择切图 ZIP 保存目录").pick_folder(done),
    }
    // 系统对话框没有取消句柄。等它关闭再释放选择器，已取消的请求不会登记路径。
    let selected = receiver.await.map_err(|_| "文件选择器已关闭")?;
    ui_slice_pixels::check_cancelled(token)?;
    let Some(selected) = selected else { return Ok(Value::Null); };
    let path = selected.simplified().into_path().map_err(|_| "请选择本机路径")?;
    let (path, archive_name) = if purpose == UiSlicePicker::SaveDraft && archive_name.is_none() {
        let name = path.file_name().and_then(|name| name.to_str()).ok_or("请选择有效的工作包文件名")?;
        let parent = path.parent().filter(|parent| parent.is_absolute()).ok_or("请选择本机保存目录")?;
        (parent.to_path_buf(), Some(name.to_owned()))
    } else {
        (path, archive_name)
    };
    let root = crate::path_policy::canonicalize_simplified(&path).map_err(|_| "所选路径不可用")?;
    let file_identity = file_id::get_file_id(&root).map_err(|_| "无法确认所选路径身份")?;
    let roots = std::slice::from_ref(&root);
    let opening_file = matches!(purpose, UiSlicePicker::OpenDraft);
    let verified = if opening_file {
        crate::path_policy::authorize_existing_plain_file_with_roots(
            app, path.to_str().ok_or("工作稿文件名无效")?, roots,
        )?
    } else {
        crate::path_policy::reauthorize_existing_plain_directory_with_roots(app, &path, roots)?
    };
    if verified != root || file_id::get_file_id(&verified).ok() != Some(file_identity) {
        return Err("所选路径已变化，请重新选择".into());
    }
    verified.to_str().ok_or("所选路径名称无效")?;
    with_ui_slice_authority(app, identity, || {
        if crate::plugin_window::dialog_owner_label(identity, native_window)? != owner_label {
            return Err(UI_SLICE_SESSION_CLOSED.into());
        }
        with_ui_slice_session(identity, |session| {
            ui_slice_pixels::check_cancelled(token)?;
            session.selection = Some(PickedUiSlicePath {
                id: request_id.to_owned(), purpose, created_at: Instant::now(),
                selection: UiSliceSelection { path: verified, identity: file_identity, archive_name },
            });
            Ok(Value::String(request_id.to_owned()))
        })
    })
}

#[tauri::command]
pub async fn execute_plugin_host_effect(
    app: AppHandle,
    webview: Webview,
    identity: PluginHostIdentity,
    request_id: String,
    effect: HostEffect,
) -> Result<Value, String> {
    ensure_host_caller(&webview)?;
    if !valid_id(&identity.invocation_id) {
        return Err("插件调用 ID 无效".into());
    }
    if matches!(&effect,
        HostEffect::UiSliceSessionOpen { .. } | HostEffect::UiSliceSessionClose
        | HostEffect::UiSliceInspect { .. } | HostEffect::UiSlicePick { .. } | HostEffect::UiSliceOcr { .. }
        | HostEffect::UiSliceOpenDraft { .. } | HostEffect::UiSlicePublish { .. } | HostEffect::UiSlicePrepareGeneration { .. }
    ) {
        if identity.plugin_id != UI_SLICE_PLUGIN_ID || identity.tool_id != UI_SLICE_TOOL_ID {
            return Err("当前插件工具不能使用切图能力".into());
        }
        if matches!(&effect, HostEffect::UiSliceSessionClose) {
            // 停用之后也要允许清理，但会话身份仍然必须完全一致。
            let mut sessions = ui_slice_sessions().lock().map_err(|_| UI_SLICE_SESSION_CLOSED)?;
            if sessions.get(&identity.invocation_id).is_some_and(|session| session.identity == identity) {
                sessions.remove(&identity.invocation_id);
            }
            return Ok(Value::Null);
        }
        if let HostEffect::UiSliceSessionOpen { native_window } = effect {
            return with_ui_slice_authority(&app, &identity, || {
                let mut sessions = ui_slice_sessions().lock().map_err(|_| UI_SLICE_SESSION_CLOSED)?;
                if sessions.len() >= MAX_UI_SLICE_SESSIONS || sessions.contains_key(&identity.invocation_id) {
                    return Err("无法创建切图文件授权会话".into());
                }
                sessions.insert(identity.invocation_id.clone(), UiSliceSession {
                    identity: identity.clone(), native_window, token: CancellationToken::new(),
                    selection: None, drafts: HashMap::new(),
                });
                Ok(Value::Null)
            });
        }
        let (native_window, session_token) = with_ui_slice_session(&identity, |session| {
            Ok((session.native_window, session.token.clone()))
        })?;
        let lease = RequestLease::register(&identity.plugin_id, &request_id, Some(&session_token))?;
        if let HostEffect::UiSlicePick { purpose, ref file_name } = effect {
            return pick_ui_slice_path(&app, &identity, &request_id, purpose, file_name.as_deref(), native_window, &lease.token).await;
        }
        let slot = tokio::select! {
            biased;
            _ = lease.token.cancelled() => return Err("切图操作已取消".into()),
            slot = ui_slice::SLOT.acquire() => slot.map_err(|_| "切图工作队列已关闭")?,
        };
        return tauri::async_runtime::spawn_blocking(move || {
            let _slot = slot;
            let authorize = |operation: &mut dyn FnMut() -> Result<(), String>| {
                with_ui_slice_authority(&app, &identity, || {
                    crate::plugin_window::dialog_owner_label(&identity, native_window)?;
                    with_ui_slice_session(&identity, |_| {
                        ui_slice_pixels::check_cancelled(&lease.token)?;
                        operation()
                    })
                })
            };
            authorize(&mut || Ok(()))?;
            match effect {
                HostEffect::UiSliceInspect { source_path, assume_srgb } => {
                    let result = ui_slice::inspect(&app, &source_path, assume_srgb, &lease.token)?;
                    authorize(&mut || Ok(()))?;
                    Ok(result)
                }
                HostEffect::UiSliceOcr { source_path, source_sha256, assume_srgb, limit } => {
                    let result = ui_slice::ocr(&app, &source_path, &source_sha256, assume_srgb, limit, &lease.token)?;
                    authorize(&mut || Ok(()))?;
                    Ok(result)
                }
                HostEffect::UiSliceOpenDraft { source_path, selection_id, assume_srgb } => {
                    let selection = with_ui_slice_session(&identity, |session| {
                        session.take_selection(&selection_id, UiSlicePicker::OpenDraft)
                    })?;
                    let result = ui_slice::open_draft(&app, &selection, &source_path, assume_srgb, &lease.token)?;
                    authorize(&mut || Ok(()))?;
                    let source_sha256 = result["sourceSha256"].as_str().ok_or("切图原图回执无效")?.to_owned();
                    save_ui_slice_draft(&identity, &lease.token, result, source_sha256, None)
                }
                HostEffect::UiSlicePrepareGeneration { request, expected_root, legacy_output } => {
                    let resolve_root = || {
                        let directory = if legacy_output {
                            crate::path_policy::authorize_existing_plain_directory(&app, &expected_root)
                        } else {
                            crate::native_project_media::resolve_native_project_media_root(webview.clone(), request.project_id.clone())
                                .map(PathBuf::from)
                                .and_then(|root| if root == Path::new(&expected_root) { Ok(root) } else { Err(UI_SLICE_STORAGE_ERROR.into()) })
                        }.map_err(|_| UI_SLICE_STORAGE_ERROR)?;
                        let identity = ui_slice_root_identity(&directory)?;
                        Ok::<_, String>((directory, identity))
                    };
                    let root = resolve_root()?;
                    let (mut result, png) = ui_slice::prepare_generation(&app, &request, &lease.token)?;
                    if png.len() > UI_SLICE_PNG_MAX_BYTES { return Err("原位成品超过 32 MiB 保存上限".into()); }
                    if resolve_root()? != root { return Err(UI_SLICE_STORAGE_ERROR.into()); }
                    authorize(&mut || Ok(()))?;
                    if legacy_output {
                        use base64::{engine::general_purpose::STANDARD, Engine};
                        result["pngSha256"] = json!(ui_slice_pixels::digest(&png));
                        result["pngBase64"] = json!(STANDARD.encode(&png));
                    } else {
                        let file = crate::native_project_media::write_native_project_media(
                            webview.clone(), request.project_id.clone(), "image/png".into(), png,
                        ).map_err(|_| "切图素材目录写入失败。请检查原项目的目录权限和剩余空间，原有文件已保留。")?;
                        if resolve_root()? != root { return Err(UI_SLICE_STORAGE_ERROR.into()); }
                        result["file"] = json!(file);
                    }
                    authorize(&mut || Ok(()))?;
                    Ok(result)
                }
                HostEffect::UiSlicePublish {
                    source_path, selection_id, source_sha256, assume_srgb, items, missing, include_source,
                    new_draft, draft_ref, text_workpack, generation_files, history_draft_ref,
                } => {
                    let selection;
                    let draft;
                    let destination = match (selection_id.as_deref(), new_draft, draft_ref.as_deref()) {
                        (Some(id), _, None) if include_source => {
                            selection = with_ui_slice_session(&identity, |session| session.take_selection(id, UiSlicePicker::SaveDraft))?;
                            ui_slice::Destination::NewWorkpack(&selection)
                        }
                        (Some(id), false, None) => {
                            selection = with_ui_slice_session(&identity, |session| session.take_selection(id, UiSlicePicker::Export))?;
                            ui_slice::Destination::Directory(&selection)
                        }
                        (None, false, Some(id)) if include_source => {
                            draft = with_ui_slice_session(&identity, |session| {
                                session.drafts.get(id)
                                    .filter(|draft| draft.source_sha256 == source_sha256)
                                    .map(|draft| draft.file.clone())
                                    .ok_or_else(|| "草稿引用已失效，请重新打开草稿".into())
                            })?;
                            ui_slice::Destination::OverwriteDraft(&draft)
                        }
                        _ => return Err("切图保存目标无效".into()),
                    };
                    let history_draft = history_draft_ref.as_deref().map(|id| with_ui_slice_session(&identity, |session| {
                        session.drafts.get(id).filter(|draft| draft.source_sha256 == source_sha256)
                            .map(|draft| draft.file.clone()).ok_or_else(|| "生成历史工作包已失效，请重新打开".into())
                    })).transpose()?;
                    let result = ui_slice::publish_with_text(&app, ui_slice::Publish {
                        source: &source_path, destination, source_sha256: &source_sha256,
                        assume_srgb, items: &items, missing: &missing, include_source,
                    }, text_workpack.as_ref(), ui_slice::GenerationSources { files: &generation_files, draft: history_draft.as_ref() },
                        &request_id, &lease.token, authorize)?;
                    save_ui_slice_draft(&identity, &lease.token, result, source_sha256, draft_ref)
                }
                _ => unreachable!("slice effects matched above"),
            }
        }).await.map_err(|_| "切图工作线程异常")?;
    }
    let lease = RequestLease::register(&identity.plugin_id, &request_id, None)?;
    if let HostEffect::Network {
        url,
        method,
        headers,
        body,
    } = effect
    {
        let url = plugin_registry::with_plugin_host_authority(&app, &identity, |_, grant| {
            require_permission(grant, "network.request")?;
            validate_request(
                &url,
                &method,
                &headers,
                body.as_deref(),
                &grant.network_origins,
            )
        })?;
        let result = tokio::select! {
            biased;
            _ = lease.token.cancelled() => return Err("插件操作已取消".into()),
            result = tokio::time::timeout(REQUEST_TIMEOUT, request_network(url, method, headers, body)) => result.map_err(|_| "插件网络请求超时")??,
        };
        if lease.token.is_cancelled() {
            return Err("插件操作已取消".into());
        }
        plugin_registry::with_plugin_host_authority(&app, &identity, |_, grant| {
            require_permission(grant, "network.request")?;
            Ok(result)
        })
    } else {
        plugin_registry::with_plugin_host_authority(&app, &identity, |directory, grant| {
            execute_settings(directory, &identity.plugin_id, grant, &effect, &lease.token)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn test_id() -> String {
        static SEQUENCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        format!(
            "{}-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
            SEQUENCE.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        )
    }
    fn directory() -> PathBuf {
        let directory =
            std::env::temp_dir().join(format!("ai-canvas-plugin-settings-{}", test_id()));
        fs::create_dir(&directory).unwrap();
        directory
    }
    fn grant() -> PluginHostGrant {
        PluginHostGrant {
            permissions: vec!["settings.read".into(), "settings.write".into()],
            network_origins: vec![],
        }
    }

    #[test]
    fn ui_slice_prepare_generation_defaults_to_native_output() {
        let mut effect = json!({ "type": "image.uiSlice.prepareGeneration", "expectedRoot": "fixture-root", "request": {
            "projectId": "fixture", "sourcePath": "source.png", "sourceSha256": "a".repeat(64),
            "assumeSrgb": false, "item": { "label": "fixture", "rect": { "x0": 0, "y0": 0, "x1": 2, "y1": 2 } },
            "subject": true, "generatedPath": "generated.png", "outputSha256": "b".repeat(64)
        }});
        let decode = |effect| match serde_json::from_value::<HostEffect>(effect).unwrap() {
            HostEffect::UiSlicePrepareGeneration { expected_root, legacy_output, .. } => {
                assert_eq!(expected_root, "fixture-root");
                legacy_output
            }
            _ => panic!("unexpected host effect"),
        };
        assert!(!decode(effect.clone()));
        effect["legacyOutput"] = json!(true);
        assert!(decode(effect.clone()));
        effect.as_object_mut().unwrap().remove("expectedRoot");
        assert!(serde_json::from_value::<HostEffect>(effect).is_err());
    }

    #[test]
    fn ui_slice_directory_identity_rejects_replacement() {
        let directory = std::env::temp_dir().join(format!("ai-canvas-ui-slice-root-{}", test_id()));
        let previous = directory.with_extension("previous");
        assert!(ui_slice_root_identity(&directory).is_err());
        fs::create_dir(&directory).unwrap();
        let original = ui_slice_root_identity(&directory).unwrap();
        fs::rename(&directory, &previous).unwrap();
        fs::create_dir(&directory).unwrap();
        let replacement = ui_slice_root_identity(&directory);
        fs::remove_dir(&directory).unwrap();
        fs::write(&directory, b"not a directory").unwrap();
        let not_directory = ui_slice_root_identity(&directory);
        fs::remove_file(&directory).unwrap();
        fs::remove_dir(&previous).unwrap();
        assert_ne!(replacement.unwrap(), original);
        assert!(not_directory.is_err());
    }

    #[test]
    fn network_contract_rejects_unapproved_origins_and_transport_overrides() {
        let origins = vec!["https://api.example.com".to_string()];
        for origin in [
            "http://api.example.com",
            "https://localhost",
            "https://127.0.0.1",
            "https://[::1]",
            "https://api.example.com/",
            "https://api.example.com:443",
            "https://api.example.com:8443",
            "https://*.example.com",
            "https://api.example.com/path",
            "https://name:secret@api.example.com",
            "https://a.local",
        ] {
            assert!(validate_origin(origin).is_err(), "{origin}");
        }
        assert!(validate_origin(&origins[0]).is_ok());
        assert!(validate_request(
            "https://api.example.com/items?q=hello",
            "POST",
            &HashMap::new(),
            Some("{}"),
            &origins
        )
        .is_ok());
        assert!(validate_request(
            "https://sub.api.example.com/items",
            "GET",
            &HashMap::new(),
            None,
            &origins
        )
        .is_err());
        assert!(validate_request(
            "https://api.example.com",
            "GET",
            &HashMap::from([("Host".into(), "other.example.com".into())]),
            None,
            &origins
        )
        .is_err());
        assert!(validate_request(
            "https://api.example.com",
            "POST",
            &HashMap::new(),
            Some(&"a".repeat(MAX_REQUEST_BYTES + 1)),
            &origins
        )
        .is_err());
        assert!(validate_request(
            "https://api.example.com",
            "GET",
            &HashMap::new(),
            Some("{}"),
            &origins
        )
        .is_err());
    }
    #[test]
    fn rejects_private_mixed_and_empty_dns_answers() {
        for ip in [
            "127.0.0.1",
            "10.0.0.1",
            "169.254.169.254",
            "192.168.1.1",
            "100.64.0.1",
            "198.18.0.1",
            "::1",
            "fc00::1",
            "::ffff:127.0.0.1",
        ] {
            assert!(
                validate_addresses(&[SocketAddr::new(ip.parse().unwrap(), 443)]).is_err(),
                "{ip}"
            );
        }
        let public = SocketAddr::new("8.8.8.8".parse().unwrap(), 443);
        assert!(validate_addresses(&[public]).is_ok());
        assert!(validate_addresses(&[]).is_err());
        assert!(
            validate_addresses(&[public, SocketAddr::new("10.0.0.1".parse().unwrap(), 443)])
                .is_err()
        );
    }
    #[test]
    fn settings_are_isolated_bounded_and_reject_sensitive_fields() {
        let directory = directory();
        let token = CancellationToken::new();
        let set = HostEffect::Set {
            key: "preferences".into(),
            value: json!({"language": "zh-CN", "frameCount": 12}),
        };
        execute_settings(&directory, "plugin.a", &grant(), &set, &token).unwrap();
        let get = HostEffect::Get {
            key: "preferences".into(),
        };
        assert_eq!(
            execute_settings(&directory, "plugin.a", &grant(), &get, &token).unwrap()["value"]
                ["frameCount"],
            12
        );
        assert_eq!(
            execute_settings(&directory, "plugin.b", &grant(), &get, &token).unwrap()["found"],
            false
        );
        for value in [
            json!({"api_key": "secret"}),
            json!({"nested": {"accessToken": "secret"}}),
            json!("/private/example"),
            json!({"x": "a".repeat(MAX_REQUEST_BYTES)}),
        ] {
            assert!(execute_settings(
                &directory,
                "plugin.a",
                &grant(),
                &HostEffect::Set {
                    key: "invalid".into(),
                    value
                },
                &token
            )
            .is_err());
        }
        assert!(execute_settings(
            &directory,
            "plugin.a",
            &PluginHostGrant {
                permissions: vec![],
                network_origins: vec![]
            },
            &get,
            &token
        )
        .is_err());
        token.cancel();
        assert!(execute_settings(
            &directory,
            "plugin.a",
            &grant(),
            &HostEffect::Set {
                key: "preferences".into(),
                value: json!(false)
            },
            &token
        )
        .is_err());
        assert_eq!(
            read_settings(&settings_path(&directory, "plugin.a").unwrap()).unwrap()["preferences"]
                ["frameCount"],
            12
        );
        remove_settings_at(&directory, "plugin.a").unwrap();
        assert!(
            read_settings(&settings_path(&directory, "plugin.a").unwrap())
                .unwrap()
                .is_empty()
        );
        fs::remove_dir_all(directory).unwrap();
    }
    #[tokio::test]
    async fn network_responses_reject_redirects_oversized_bodies_and_invalid_utf8() {
        async fn response(status: u16, body: Vec<u8>, length: Option<usize>) -> reqwest::Response {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            // 回环服务只用来检查响应读取；生产请求仍必须先通过公共 DNS 校验。
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            tokio::spawn(async move {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut request = [0; 4096];
                stream.read(&mut request).await.unwrap();
                let length_header = length
                    .map(|length| format!("Content-Length: {length}\r\n"))
                    .unwrap_or_default();
                let headers =
                    format!("HTTP/1.1 {status} Result\r\nConnection: close\r\n{length_header}\r\n");
                let _ = stream.write_all(headers.as_bytes()).await;
                let _ = stream.write_all(&body).await;
            });
            reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap()
                .get(format!("http://{address}"))
                .send()
                .await
                .unwrap()
        }
        assert!(read_network_response(response(302, vec![], None).await)
            .await
            .is_err());
        assert!(
            read_network_response(response(200, vec![], Some(MAX_RESPONSE_BYTES + 1)).await)
                .await
                .is_err()
        );
        assert!(read_network_response(
            response(200, vec![b'a'; MAX_RESPONSE_BYTES + 1], None).await
        )
        .await
        .is_err());
        assert!(read_network_response(response(200, vec![0xff], None).await)
            .await
            .is_err());
        assert!(
            read_network_response(response(200, vec![b'a'; 256_001], None).await)
                .await
                .is_err()
        );
        let result =
            read_network_response(response(429, "请求过多".as_bytes().to_vec(), None).await)
                .await
                .unwrap();
        assert_eq!(result["status"], 429);
        assert_eq!(result["body"], "请求过多");
    }
    #[test]
    fn settings_keep_existing_values_when_depth_or_total_quota_is_exceeded() {
        let directory = directory();
        let token = CancellationToken::new();
        let mut value = json!(true);
        for _ in 0..7 {
            value = json!({"child": value});
        }
        execute_settings(
            &directory,
            "plugin.depth",
            &grant(),
            &HostEffect::Set {
                key: "preferences".into(),
                value: value.clone(),
            },
            &token,
        )
        .unwrap();
        let result = execute_settings(
            &directory,
            "plugin.depth",
            &grant(),
            &HostEffect::Get {
                key: "preferences".into(),
            },
            &token,
        )
        .unwrap();
        assert_eq!(result["value"], value);
        assert!(execute_settings(
            &directory,
            "plugin.depth",
            &grant(),
            &HostEffect::Set {
                key: "preferences".into(),
                value: json!({"child": value})
            },
            &token
        )
        .is_err());
        let path = settings_path(&directory, "plugin.quota").unwrap();
        for index in 0..4 {
            execute_settings(
                &directory,
                "plugin.quota",
                &grant(),
                &HostEffect::Set {
                    key: format!("item{index}"),
                    value: json!("a".repeat(64_000)),
                },
                &token,
            )
            .unwrap();
        }
        let before = fs::read(&path).unwrap();
        assert!(execute_settings(
            &directory,
            "plugin.quota",
            &grant(),
            &HostEffect::Set {
                key: "extra".into(),
                value: json!("a".repeat(64_000))
            },
            &token
        )
        .is_err());
        assert_eq!(fs::read(&path).unwrap(), before);
        let values: Map<_, _> = (0..128)
            .map(|index| (format!("item{index}"), json!(null)))
            .collect();
        fs::write(&path, serde_json::to_vec(&values).unwrap()).unwrap();
        assert!(execute_settings(
            &directory,
            "plugin.quota",
            &grant(),
            &HostEffect::Set {
                key: "extra".into(),
                value: json!(false)
            },
            &token
        )
        .is_err());
        assert_eq!(read_settings(&path).unwrap(), values);
        let result = execute_settings(
            &directory,
            "plugin.quota",
            &grant(),
            &HostEffect::Get {
                key: "item0".into(),
            },
            &token,
        )
        .unwrap();
        assert_eq!(result, json!({"value": null, "found": true}));
        fs::remove_dir_all(directory).unwrap();
    }
    #[test]
    fn settings_recover_a_backup_and_refuse_corrupt_content() {
        let directory = directory();
        let path = settings_path(&directory, "plugin.a").unwrap();
        fs::write(path.with_extension("json.bak"), br#"{"language":"zh-CN"}"#).unwrap();
        assert_eq!(read_settings(&path).unwrap()["language"], "zh-CN");
        fs::write(&path, b"invalid JSON").unwrap();
        assert!(read_settings(&path).is_err());
        fs::write(&path, vec![b'a'; MAX_SETTINGS_BYTES + 1]).unwrap();
        assert!(read_settings(&path).is_err());
        // 文件超限仍可卸载；清理只删除自己目录中的普通文件，不读取正文。
        remove_settings_at(&directory, "plugin.a").unwrap();
        assert!(!path.exists());
        fs::remove_dir_all(directory).unwrap();
    }
    #[cfg(unix)]
    #[test]
    fn settings_refuse_symlinked_directories_and_files() {
        use std::os::unix::fs::symlink;
        let directory = directory();
        let target = directory.join("target");
        fs::create_dir(&target).unwrap();
        symlink(&target, directory.join("settings")).unwrap();
        assert!(settings_path(&directory, "plugin.a").is_err());
        fs::remove_file(directory.join("settings")).unwrap();
        let path = settings_path(&directory, "plugin.a").unwrap();
        let source = directory.join("source.json");
        fs::write(&source, b"{}").unwrap();
        symlink(&source, &path).unwrap();
        assert!(read_settings(&path).is_err());
        fs::remove_dir_all(directory).unwrap();
    }
    #[test]
    fn slice_selection_is_purpose_bound_single_use_and_expires() {
        let selected = || PickedUiSlicePath {
            id: "selection".into(), purpose: UiSlicePicker::Export,
            selection: UiSliceSelection {
                path: PathBuf::from("output"), identity: file_id::FileId::new_inode(1, 2), archive_name: None,
            },
            created_at: Instant::now(),
        };
        let mut session = UiSliceSession {
            identity: PluginHostIdentity {
                plugin_id: UI_SLICE_PLUGIN_ID.into(), tool_id: UI_SLICE_TOOL_ID.into(),
                source_digest: "source".into(), revision_digest: "revision".into(),
                invocation_id: "session".into(),
            },
            native_window: false,
            token: CancellationToken::new(),
            selection: Some(selected()),
            drafts: HashMap::new(),
        };
        assert!(session.take_selection("other", UiSlicePicker::Export).is_err());
        assert!(session.take_selection("selection", UiSlicePicker::SaveDraft).is_err());
        assert_eq!(session.take_selection("selection", UiSlicePicker::Export).unwrap().path, PathBuf::from("output"));
        assert!(session.take_selection("selection", UiSlicePicker::Export).is_err());

        session.selection = Some(PickedUiSlicePath {
            created_at: Instant::now() - UI_SLICE_SELECTION_TTL,
            ..selected()
        });
        assert!(session.take_selection("selection", UiSlicePicker::Export).is_err());
        assert!(session.selection.is_none());

        let operation = session.token.child_token();
        drop(session);
        assert!(operation.is_cancelled());
    }

    #[test]
    fn early_cancellation_and_revision_revocation_stop_requests() {
        let id = format!("test-{}", test_id());
        cancel_request(&id, "early").unwrap();
        assert!(RequestLease::register(&id, "early", None).is_err());
        let lease = RequestLease::register(&id, "active", None).unwrap();
        assert!(RequestLease::register(&id, "active", None).is_err());
        cancel_plugin_requests(Some(&id));
        assert!(lease.token.is_cancelled());
    }
}
