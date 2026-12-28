//! Bounded ACP v1 JSON-RPC 2.0 client over stdio for `agy acp`.
//! Advertises zero client capabilities (`fs`/`terminal` disabled) and fails closed
//! on any host permission request or tool call event.
use super::{
    antigravity_contract as contract,
    antigravity_process::{AntigravityProcess, LaunchProfile},
    antigravity_runtime::{AntigravityProgress, AntigravityRequest, AntigravityResult, ChatSession},
};
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};
use tauri::ipc::Channel;

#[derive(Clone, Debug, Default)]
pub struct InitCapabilities {
    pub load_session: bool,
    pub session_resume: bool,
    pub session_close: bool,
    pub session_options: bool,
    pub system_prompt_append: bool,
    pub auth_logout: bool,
    pub auth_status: bool,
    pub auth_methods: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct AuthStatusInfo {
    pub authenticated: bool,
    pub account_label: Option<String>,
}

#[derive(Clone, Debug)]
pub struct DiscoveryReport {
    pub models: Vec<contract::Model>,
    pub account_label: Option<String>,
}

struct AcpClient {
    process: AntigravityProcess,
    cancellation: Arc<AtomicBool>,
    turn_submitted: Arc<AtomicBool>,
    started: Instant,
    timeout: Duration,
    sequence: u64,
    pending: VecDeque<Value>,
    active_session_id: Option<String>,
}

fn check_active_state(cancelled: bool, elapsed: Duration, timeout: Duration) -> Result<(), String> {
    if cancelled {
        return Err("ANTIGRAVITY_CANCELLED".into());
    }
    if elapsed > timeout {
        return Err("ANTIGRAVITY_TIMEOUT".into());
    }
    Ok(())
}

fn classify_rpc_error(error: &Value, api_key_mode: bool) -> String {
    let code = error["code"].as_i64();
    if code == Some(-32000) {
        return if api_key_mode {
            "ANTIGRAVITY_AUTH_FAILED"
        } else {
            "ANTIGRAVITY_ACCOUNT_REQUIRED"
        }
        .into();
    }
    if code == Some(-32002) {
        return "ANTIGRAVITY_CHAT_SESSION_LOST".into();
    }
    let message = error["message"]
        .as_str()
        .unwrap_or_default()
        .to_ascii_lowercase();
    if message.contains("authentication required")
        || message.contains("unauthenticated")
        || message.contains("unauthorized")
        || message.contains("401")
    {
        return if api_key_mode {
            "ANTIGRAVITY_AUTH_FAILED"
        } else {
            "ANTIGRAVITY_ACCOUNT_REQUIRED"
        }
        .into();
    }
    if message.contains("quota")
        || message.contains("rate limit")
        || message.contains("resource_exhausted")
        || message.contains("429")
    {
        return "ANTIGRAVITY_USAGE_LIMIT".into();
    }
    if message.contains("context") && (message.contains("limit") || message.contains("exceeded")) {
        return "ANTIGRAVITY_CONTEXT_LIMIT".into();
    }
    if message.contains("denied") || message.contains("cancelled") || message.contains("canceled") {
        return "ANTIGRAVITY_OAUTH_DENIED".into();
    }
    "ANTIGRAVITY_PROTOCOL_REJECTED".into()
}

fn parse_init_capabilities(result: &Value) -> Result<InitCapabilities, String> {
    if result["protocolVersion"].as_i64() != Some(1) {
        return Err("ANTIGRAVITY_PROTOCOL_INCOMPATIBLE".into());
    }
    let agent = &result["agentCapabilities"];
    let session = &agent["sessionCapabilities"];
    let auth = &agent["auth"];
    let auth_methods = result["authMethods"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item["id"].as_str().map(str::to_owned))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    Ok(InitCapabilities {
        load_session: agent["loadSession"].as_bool().unwrap_or(false),
        session_resume: session.get("resume").is_some_and(|v| !v.is_null()),
        session_close: session.get("close").is_some_and(|v| !v.is_null()),
        session_options: session.get("options").is_some_and(|v| !v.is_null()),
        system_prompt_append: session.get("systemPrompt").is_some_and(|v| !v.is_null()),
        auth_logout: auth.get("logout").is_some_and(|v| !v.is_null()),
        auth_status: auth.get("status").is_some_and(|v| !v.is_null()),
        auth_methods,
    })
}

fn parse_auth_status(result: &Value) -> AuthStatusInfo {
    let state = result["state"].as_str().unwrap_or("unknown");
    let authenticated = matches!(state, "authenticated" | "not_required");
    let account_label = result["accounts"]
        .as_array()
        .and_then(|accounts| {
            accounts
                .iter()
                .find(|entry| entry["active"].as_bool() == Some(true))
                .or_else(|| accounts.first())
        })
        .and_then(|entry| {
            contract::sanitize_account_label(
                entry["email"].as_str(),
                entry["label"].as_str(),
                entry["name"].as_str(),
            )
        });
    AuthStatusInfo {
        authenticated,
        account_label,
    }
}

fn validate_session_update(update: &Value) -> Result<(), String> {
    match update["sessionUpdate"].as_str() {
        Some("tool_call" | "tool_call_update") => Err("ANTIGRAVITY_TOOL_EVENT_REJECTED".into()),
        _ => Ok(()),
    }
}

fn unwrap_json_fence_if_schema(text: &str) -> String {
    let trimmed = text.trim();
    if let Some(rest) = trimmed.strip_prefix("```") {
        let after_lang = rest
            .split_once('\n')
            .map(|(_, body)| body)
            .unwrap_or(rest);
        if let Some(inner) = after_lang.strip_suffix("```") {
            let candidate = inner.trim();
            if serde_json::from_str::<Value>(candidate).is_ok() {
                return candidate.to_owned();
            }
        }
    }
    text.to_owned()
}

impl AcpClient {
    fn open(
        process: AntigravityProcess,
        cancellation: Arc<AtomicBool>,
        turn_submitted: Arc<AtomicBool>,
        started: Instant,
        timeout: Duration,
    ) -> Self {
        Self {
            process,
            cancellation,
            turn_submitted,
            started,
            timeout,
            sequence: 0,
            pending: VecDeque::new(),
            active_session_id: None,
        }
    }

    fn check_active(&mut self) -> Result<(), String> {
        let active = check_active_state(
            self.cancellation.load(Ordering::Acquire),
            self.started.elapsed(),
            self.timeout,
        );
        if matches!(&active, Err(error) if error == "ANTIGRAVITY_CANCELLED") {
            if let Some(session_id) = self.active_session_id.clone() {
                let _ = self.process.send(&json!({
                    "jsonrpc": "2.0",
                    "method": "session/cancel",
                    "params": { "sessionId": session_id }
                }));
                let grace = Instant::now() + Duration::from_millis(250);
                while Instant::now() < grace {
                    let Ok(Some(bytes)) = self.process.receive(Duration::from_millis(20)) else {
                        continue;
                    };
                    if let Ok(value) = serde_json::from_slice::<Value>(&bytes) {
                        if value.get("id").is_some()
                            && value["result"]["stopReason"].as_str() == Some("cancelled")
                        {
                            break;
                        }
                    }
                }
            }
        }
        active
    }

    fn receive(&mut self, enforce_no_tools: bool) -> Result<Value, String> {
        loop {
            self.check_active()?;
            if let Some(bytes) = self.process.receive(Duration::from_millis(30))? {
                self.check_active()?;
                if bytes.iter().all(u8::is_ascii_whitespace) {
                    continue;
                }
                let value: Value =
                    serde_json::from_slice(&bytes).map_err(|_| "ANTIGRAVITY_PROTOCOL_INVALID")?;
                if !value.is_object() {
                    return Err("ANTIGRAVITY_PROTOCOL_INVALID".into());
                }
                if value.get("method").is_some() && value.get("id").is_some() {
                    self.check_active()?;
                    if value["method"].as_str() == Some("session/request_permission") {
                        let _ = self.process.send(&json!({
                            "jsonrpc": "2.0",
                            "id": value["id"],
                            "result": { "outcome": { "outcome": "cancelled" } }
                        }));
                    } else {
                        let _ = self.process.send(&json!({
                            "jsonrpc": "2.0",
                            "id": value["id"],
                            "error": { "code": -32601, "message": "Host requests are disabled" }
                        }));
                    }
                    return Err("ANTIGRAVITY_HOST_REQUEST_REJECTED".into());
                }
                if enforce_no_tools && value["method"].as_str() == Some("session/update") {
                    validate_session_update(&value["params"]["update"])?;
                }
                return Ok(value);
            }
        }
    }

    fn rpc_raw(
        &mut self,
        method: &str,
        params: Value,
        api_key_mode: bool,
        enforce_no_tools: bool,
    ) -> Result<Value, String> {
        self.sequence += 1;
        let id = self.sequence;
        let message = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        });
        self.check_active()?;
        if method == "session/prompt" {
            self.turn_submitted.store(true, Ordering::Release);
        }
        self.process.send(&message)?;
        loop {
            let response = self.receive(enforce_no_tools)?;
            if response.get("id").is_some() {
                if response["id"] != id {
                    return Err("ANTIGRAVITY_PROTOCOL_IDENTITY".into());
                }
                if let Some(error) = response.get("error") {
                    return Err(classify_rpc_error(error, api_key_mode));
                }
                return response
                    .get("result")
                    .cloned()
                    .ok_or_else(|| "ANTIGRAVITY_PROTOCOL_INVALID".into());
            }
            if self.pending.len() >= 256 {
                return Err("ANTIGRAVITY_PROTOCOL_LIMIT".into());
            }
            self.pending.push_back(response);
        }
    }

    fn initialize(&mut self, api_key_mode: bool) -> Result<InitCapabilities, String> {
        let result = self.rpc_raw(
            "initialize",
            json!({
                "protocolVersion": 1,
                "clientCapabilities": {},
                "clientInfo": {
                    "name": "ai_canvas",
                    "title": "AI Canvas",
                    "version": "1.0.0"
                }
            }),
            api_key_mode,
            false,
        )?;
        parse_init_capabilities(&result)
    }

    fn close_session(&mut self, caps: &InitCapabilities, session_id: &str, api_key_mode: bool) {
        if caps.session_close {
            let _ = self.rpc_raw(
                "session/close",
                json!({ "sessionId": session_id }),
                api_key_mode,
                false,
            );
        }
    }
}

/// Credential-free registration check: verifies `agy acp` speaks ACP v1 `initialize`.
pub fn probe_acp(binary: &Path, home: &Path, cwd: &Path) -> Result<InitCapabilities, String> {
    let started = Instant::now();
    let process = AntigravityProcess::spawn(
        binary,
        &["acp", "--disable-telemetry"],
        home,
        cwd,
        None,
        LaunchProfile::Isolated,
    )?;
    let mut client = AcpClient::open(
        process,
        Arc::default(),
        Arc::default(),
        started,
        Duration::from_secs(contract::DISCOVERY_TIMEOUT_SECONDS),
    );
    client.initialize(false)
}

/// Interactive browser sign-in handled by the unmodified `agy acp` binary (`oauth-personal`).
pub fn login_google(
    binary: &Path,
    home: &Path,
    cwd: &Path,
    cancellation: Arc<AtomicBool>,
) -> Result<DiscoveryReport, String> {
    let started = Instant::now();
    let process = AntigravityProcess::spawn(
        binary,
        &["acp", "--disable-telemetry"],
        home,
        cwd,
        None,
        LaunchProfile::GoogleLogin,
    )?;
    let mut client = AcpClient::open(
        process,
        cancellation,
        Arc::default(),
        started,
        Duration::from_secs(contract::LOGIN_TIMEOUT_SECONDS),
    );
    let caps = client.initialize(false)?;
    if !caps.auth_methods.is_empty() && !caps.auth_methods.iter().any(|m| m == "oauth-personal") {
        return Err("ANTIGRAVITY_OAUTH_CLIENT".into());
    }
    client.rpc_raw(
        "authenticate",
        json!({ "methodId": "oauth-personal" }),
        false,
        false,
    )?;
    let mut account_label = None;
    if caps.auth_status {
        if let Ok(status_val) = client.rpc_raw("auth/status", json!({}), false, false) {
            let info = parse_auth_status(&status_val);
            account_label = info.account_label;
        }
    }
    let models = discover_models_with_client(&mut client, &caps, cwd, false).unwrap_or_default();
    Ok(DiscoveryReport {
        models,
        account_label,
    })
}

/// Attempt ACP `logout` if supported by the registered `agy acp` binary.
/// Returns `Ok(true)` when remote/keyring logout succeeded, `Ok(false)` when unsupported.
pub fn logout_google(binary: &Path, home: &Path, cwd: &Path) -> Result<bool, String> {
    let started = Instant::now();
    let process = AntigravityProcess::spawn(
        binary,
        &["acp", "--disable-telemetry"],
        home,
        cwd,
        None,
        LaunchProfile::GoogleSession,
    )?;
    let mut client = AcpClient::open(
        process,
        Arc::default(),
        Arc::default(),
        started,
        Duration::from_secs(contract::DISCOVERY_TIMEOUT_SECONDS),
    );
    let caps = client.initialize(false)?;
    if !caps.auth_logout {
        return Ok(false);
    }
    client.rpc_raw("logout", json!({}), false, false)?;
    Ok(true)
}

fn discover_models_with_client(
    client: &mut AcpClient,
    caps: &InitCapabilities,
    cwd: &Path,
    api_key_mode: bool,
) -> Result<Vec<contract::Model>, String> {
    let cwd_str = cwd.to_str().ok_or("ANTIGRAVITY_PRIVATE_PATH_INVALID")?;
    if caps.session_options {
        if let Ok(result) = client.rpc_raw(
            "session/options",
            json!({ "cwd": cwd_str }),
            api_key_mode,
            false,
        ) {
            let parsed = contract::parse_session_models(&result)?;
            if !parsed.models.is_empty() {
                return Ok(parsed.models);
            }
        }
    }
    let created = client.rpc_raw(
        "session/new",
        json!({ "cwd": cwd_str, "mcpServers": [] }),
        api_key_mode,
        false,
    )?;
    if let Some(session_id) = created["sessionId"].as_str() {
        client.close_session(caps, session_id, api_key_mode);
    }
    let parsed = contract::parse_session_models(&created)?;
    if parsed.models.is_empty() {
        return Err("ANTIGRAVITY_MODEL_CATALOG_UNAVAILABLE".into());
    }
    Ok(parsed.models)
}

pub fn discover_models(
    binary: &Path,
    home: &Path,
    cwd: &Path,
    api_key: Option<&str>,
) -> Result<DiscoveryReport, String> {
    let api_key_mode = api_key.is_some();
    let started = Instant::now();
    let process = AntigravityProcess::spawn(
        binary,
        &["acp", "--disable-telemetry"],
        home,
        cwd,
        api_key,
        if api_key_mode {
            LaunchProfile::Isolated
        } else {
            LaunchProfile::GoogleSession
        },
    )?;
    let mut client = AcpClient::open(
        process,
        Arc::default(),
        Arc::default(),
        started,
        Duration::from_secs(contract::DISCOVERY_TIMEOUT_SECONDS),
    );
    let caps = client.initialize(api_key_mode)?;
    let mut account_label = None;
    if !api_key_mode && caps.auth_status {
        let status_val = client.rpc_raw("auth/status", json!({}), false, false)?;
        let info = parse_auth_status(&status_val);
        if !info.authenticated {
            return Err("ANTIGRAVITY_ACCOUNT_REQUIRED".into());
        }
        account_label = info.account_label;
    }
    let models = match discover_models_with_client(&mut client, &caps, cwd, api_key_mode) {
        Ok(models) => models,
        Err(error)
            if api_key_mode
                && error == "ANTIGRAVITY_AUTH_FAILED"
                && caps.auth_methods.iter().any(|m| m == "gemini-api-key") =>
        {
            client.rpc_raw(
                "authenticate",
                json!({ "methodId": "gemini-api-key" }),
                true,
                false,
            )?;
            discover_models_with_client(&mut client, &caps, cwd, true)?
        }
        Err(error) => return Err(error),
    };
    Ok(DiscoveryReport {
        models,
        account_label,
    })
}

fn emit_progress(
    channel: &Channel<AntigravityProgress>,
    request: &AntigravityRequest,
    started: Instant,
    phase: &str,
    chars: usize,
) {
    let _ = channel.send(AntigravityProgress {
        invocation_id: request.invocation_id.clone(),
        phase: phase.into(),
        elapsed_ms: started.elapsed().as_millis().min(u64::MAX as u128) as u64,
        output_chars: chars,
        delta: None,
    });
}

fn build_prompt_text(request: &AntigravityRequest, used_system_prompt: bool) -> String {
    if request.direct_chat {
        return request.user_prompt.clone();
    }
    let mut sections = Vec::new();
    if !used_system_prompt && !request.system_prompt.trim().is_empty() {
        sections.push(format!(
            "Task role and output requirements:\n{}",
            request.system_prompt
        ));
    }
    sections.push(
        "Constraint: Return bounded text advice only. Do not use tools, read host files, browse the web, or execute commands."
            .to_owned(),
    );
    if let Some(schema) = &request.output_schema {
        if let Ok(encoded) = serde_json::to_string(schema) {
            sections.push(format!(
                "Output format requirement: Respond ONLY with valid JSON matching this JSON Schema (no markdown code fences or extra commentary):\n{encoded}"
            ));
        }
    }
    sections.push(format!("Selected task materials:\n{}", request.user_prompt));
    sections.join("\n\n")
}

// Re-select at most once, entirely before session/prompt. A failed RPC is never retried.
fn configure_session(
    session_id: &str,
    setup_result: &Value,
    model_id: &str,
    effort: Option<&str>,
    mut rpc: impl FnMut(&str, Value) -> Result<Value, String>,
) -> Result<(), String> {
    const MODEL: &str = "ANTIGRAVITY_MODEL_UNSUPPORTED";
    const EFFORT: &str = "ANTIGRAVITY_EFFORT_UNSUPPORTED";

    let initial = contract::parse_session_models(setup_result)?;
    let legacy = initial.model_config_id.is_none() && setup_result.get("models").is_some();
    let mut model_key = initial
        .model_config_id
        .as_deref()
        .unwrap_or("model")
        .to_owned();
    let mut mismatch = MODEL;
    for retry in [false, true] {
        let reply = if legacy {
            rpc(
                "session/set_model",
                json!({ "sessionId": session_id, "modelId": model_id }),
            )?
        } else {
            rpc(
                "session/set_config_option",
                json!({
                    "sessionId": session_id, "configId": model_key, "value": model_id
                }),
            )?
        };
        let selected = contract::parse_session_models(&reply)?;
        if let Some(key) = &selected.model_config_id {
            model_key.clone_from(key);
        }
        // Older servers return {}. Silence must not clear an earlier conflict.
        if (retry || reply.get("configOptions").is_some() || reply.get("models").is_some())
            && selected.current_model_id.as_deref() != Some(model_id)
        {
            mismatch = MODEL;
            continue;
        }
        let Some(level) = effort else { return Ok(()) };
        let choices = if reply.get("configOptions").is_some() {
            Some(&selected)
        } else if legacy && setup_result.get("configOptions").is_some() {
            Some(&initial)
        } else {
            None
        };
        let key = match choices {
            Some(options) => {
                let Some(id) = options.thought_config_id.as_deref().filter(|id| {
                    !id.is_empty() && options.thought_levels.iter().any(|v| v == level)
                }) else {
                    mismatch = EFFORT;
                    continue;
                };
                id
            }
            None => "thought_level",
        };
        let reply = rpc(
            "session/set_config_option",
            json!({
                "sessionId": session_id, "configId": key, "value": level
            }),
        )?;
        let applied = contract::parse_session_models(&reply)?;
        if let Some(key) = &applied.model_config_id {
            model_key.clone_from(key);
        }
        // A strength change can silently reset the model. Check both on this last reply.
        let reports_options = reply.get("configOptions").is_some();
        let reports_model = reports_options || reply.get("models").is_some();
        let must_confirm = retry && (!legacy || mismatch == EFFORT);
        if must_confirm && !reports_model {
            continue;
        }
        if reports_model && applied.current_model_id.as_deref() != Some(model_id) {
            mismatch = MODEL;
            continue;
        }
        if (reports_options || must_confirm)
            && applied.current_thought_level.as_deref() != Some(level)
        {
            mismatch = EFFORT;
            continue;
        }
        return Ok(());
    }
    Err(mismatch.into())
}

#[allow(clippy::too_many_arguments)]
pub fn execute(
    binary: &Path,
    home: &Path,
    cwd: &Path,
    request: &AntigravityRequest,
    api_key: Option<&str>,
    cancellation: Arc<AtomicBool>,
    turn_submitted: Arc<AtomicBool>,
    channel: &Channel<AntigravityProgress>,
    session: Option<&ChatSession>,
) -> Result<AntigravityResult, String> {
    let api_key_mode = api_key.is_some();
    let started = Instant::now();
    emit_progress(channel, request, started, "initializing", 0);
    check_active_state(
        cancellation.load(Ordering::Acquire),
        started.elapsed(),
        Duration::from_secs(contract::TIMEOUT_SECONDS),
    )?;
    let process = AntigravityProcess::spawn(
        binary,
        &["acp", "--disable-telemetry"],
        home,
        cwd,
        api_key,
        if api_key_mode {
            LaunchProfile::Isolated
        } else {
            LaunchProfile::GoogleSession
        },
    )?;
    let mut client = AcpClient::open(
        process,
        cancellation,
        turn_submitted,
        started,
        Duration::from_secs(contract::TIMEOUT_SECONDS),
    );
    let caps = client.initialize(api_key_mode)?;
    emit_progress(channel, request, started, "checking", 0);

    let cwd_str = cwd.to_str().ok_or("ANTIGRAVITY_PRIVATE_PATH_INVALID")?;
    let previous_session_id = session.and_then(|s| s.session_id.as_deref());
    let mut used_system_prompt = false;

    let open_session = |client: &mut AcpClient, used_system_prompt: &mut bool| -> Result<(String, Value), String> {
        if let Some(existing_id) = previous_session_id {
            if caps.session_resume {
                let res = client.rpc_raw(
                    "session/resume",
                    json!({ "sessionId": existing_id, "cwd": cwd_str, "mcpServers": [] }),
                    api_key_mode,
                    false,
                )?;
                client.pending.clear();
                return Ok((existing_id.to_owned(), res));
            }
            if caps.load_session {
                let res = client.rpc_raw(
                    "session/load",
                    json!({ "sessionId": existing_id, "cwd": cwd_str, "mcpServers": [] }),
                    api_key_mode,
                    false,
                )?;
                // Discard history replay notifications from `session/load`.
                client.pending.clear();
                return Ok((existing_id.to_owned(), res));
            }
            return Err("ANTIGRAVITY_CHAT_SESSION_LOST".into());
        }
        let mut params = json!({ "cwd": cwd_str, "mcpServers": [] });
        if !request.direct_chat && caps.system_prompt_append {
            let mut instruction = String::from(
                "Return only bounded text advice for the supplied task. Never use tools, read host files, browse the web, or run commands.",
            );
            if !request.system_prompt.trim().is_empty() {
                instruction.push_str("\n\n");
                instruction.push_str(&request.system_prompt);
            }
            params["systemPrompt"] = json!({
                "mode": "append",
                "content": [{ "type": "text", "text": instruction }]
            });
            *used_system_prompt = true;
        }
        let res = client.rpc_raw("session/new", params, api_key_mode, false)?;
        let session_id = res["sessionId"]
            .as_str()
            .filter(|id| !id.is_empty() && id.len() <= 256)
            .ok_or("ANTIGRAVITY_PROTOCOL_IDENTITY")?
            .to_owned();
        client.pending.clear();
        Ok((session_id, res))
    };

    let (session_id, setup_result) = match open_session(&mut client, &mut used_system_prompt) {
        Ok(pair) => pair,
        Err(error)
            if api_key_mode
                && error == "ANTIGRAVITY_AUTH_FAILED"
                && caps.auth_methods.iter().any(|m| m == "gemini-api-key") =>
        {
            client.rpc_raw(
                "authenticate",
                json!({ "methodId": "gemini-api-key" }),
                true,
                false,
            )?;
            open_session(&mut client, &mut used_system_prompt)?
        }
        Err(error) => return Err(error),
    };
    client.active_session_id = Some(session_id.clone());

    configure_session(
        &session_id,
        &setup_result,
        &request.model_id,
        request.effort.as_deref(),
        |method, params| client.rpc_raw(method, params, api_key_mode, false),
    )?;

    client.pending.clear();
    emit_progress(channel, request, started, "running", 0);

    let prompt_text = build_prompt_text(request, used_system_prompt);
    client.sequence += 1;
    let prompt_id = client.sequence;
    client.check_active()?;
    client.turn_submitted.store(true, Ordering::Release);
    client.process.send(&json!({
        "jsonrpc": "2.0",
        "id": prompt_id,
        "method": "session/prompt",
        "params": {
            "sessionId": session_id,
            "prompt": [{ "type": "text", "text": prompt_text }]
        }
    }))?;

    let mut accumulated = String::new();
    let mut output_chars = 0_usize;
    let mut input_tokens = None;
    let mut output_tokens = None;
    let mut last_progress = Instant::now();

    loop {
        client.check_active()?;
        let event = match client.pending.pop_front() {
            Some(value) => value,
            None => client.receive(true)?,
        };
        if event.get("id").is_some() {
            if event["id"] != prompt_id {
                return Err("ANTIGRAVITY_PROTOCOL_IDENTITY".into());
            }
            if let Some(error) = event.get("error") {
                return Err(classify_rpc_error(error, api_key_mode));
            }
            let result = event
                .get("result")
                .ok_or("ANTIGRAVITY_PROTOCOL_INVALID")?;
            let stop_reason = result["stopReason"].as_str().unwrap_or_default();
            if stop_reason == "cancelled" {
                return Err("ANTIGRAVITY_CANCELLED".into());
            }
            if stop_reason == "max_tokens" {
                return Err("ANTIGRAVITY_OUTPUT_LIMIT".into());
            }
            if stop_reason != "end_turn" {
                return Err("ANTIGRAVITY_EXECUTION_FAILED".into());
            }
            let final_text = if request.output_schema.is_some() {
                unwrap_json_fence_if_schema(&accumulated)
            } else {
                accumulated
            };
            if final_text.trim().is_empty() {
                return Err("ANTIGRAVITY_RESULT_INVALID".into());
            }
            if final_text.encode_utf16().count() > request.max_output_chars {
                return Err("ANTIGRAVITY_OUTPUT_LIMIT".into());
            }
            if let Some(chat) = session {
                client.check_active()?;
                chat.bind(&session_id)?;
            } else {
                client.close_session(&caps, &session_id, api_key_mode);
            }
            return Ok(AntigravityResult {
                text: final_text,
                input_tokens,
                output_tokens,
                usage_known: input_tokens.is_some() && output_tokens.is_some(),
            });
        }

        if event["method"].as_str() == Some("session/update") {
            let params = &event["params"];
            if params.get("sessionId").is_some() && params["sessionId"].as_str() != Some(session_id.as_str()) {
                return Err("ANTIGRAVITY_PROTOCOL_IDENTITY".into());
            }
            let update = &params["update"];
            validate_session_update(update)?;
            match update["sessionUpdate"].as_str() {
                Some("agent_message_chunk") => {
                    if update["content"]["type"].as_str() == Some("text") {
                        if let Some(delta) = update["content"]["text"].as_str() {
                            if !delta.is_empty() {
                                output_chars = output_chars.saturating_add(delta.encode_utf16().count());
                                if output_chars > request.max_output_chars * 2 {
                                    return Err("ANTIGRAVITY_OUTPUT_LIMIT".into());
                                }
                                accumulated.push_str(delta);
                                if session.is_some() {
                                    let _ = channel.send(AntigravityProgress {
                                        invocation_id: request.invocation_id.clone(),
                                        phase: "running".into(),
                                        elapsed_ms: started.elapsed().as_millis().min(u64::MAX as u128) as u64,
                                        output_chars,
                                        delta: Some(delta.to_owned()),
                                    });
                                }
                            }
                        }
                    }
                }
                Some("usage_update") => {
                    if let Some(val) = update["inputTokens"]
                        .as_u64()
                        .filter(|v| *v <= 9_007_199_254_740_991)
                    {
                        input_tokens = Some(val);
                    }
                    if let Some(val) = update["outputTokens"]
                        .as_u64()
                        .filter(|v| *v <= 9_007_199_254_740_991)
                    {
                        output_tokens = Some(val);
                    }
                }
                _ => {}
            }
        }

        if last_progress.elapsed() >= Duration::from_millis(250) {
            emit_progress(channel, request, started, "running", output_chars);
            last_progress = Instant::now();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn options(model: &str, effort: &str) -> Value {
        json!({ "configOptions": [
            { "id": "engine", "type": "select", "category": "model",
              "currentValue": model, "options": [{ "value": "a" }, { "value": "b" }] },
            { "id": "depth", "type": "select", "category": "thought_level",
              "currentValue": effort, "options": [{ "value": "High" }, { "value": "Low" }] }
        ] })
    }

    #[test]
    fn reapplies_settings_once_if_effort_changed_the_model() {
        let mut calls = Vec::new();
        let result = configure_session(
            "s",
            &options("a", "Low"),
            "b",
            Some("High"),
            |method, params| {
                assert_eq!(method, "session/set_config_option");
                assert_eq!(params["sessionId"], "s");
                calls.push((params["configId"].clone(), params["value"].clone()));
                Ok(match calls.len() {
                    2 => options("a", "High"),
                    4 => options("b", "High"),
                    _ => options("b", "Low"),
                })
            },
        );
        assert_eq!(result, Ok(()));
        let model = (json!("engine"), json!("b"));
        let effort = (json!("depth"), json!("High"));
        assert_eq!(calls, [model.clone(), effort.clone(), model, effort]);
    }

    #[test]
    fn stops_after_one_retry_when_selected_values_still_do_not_match() {
        for (state, expected, count) in [
            (options("a", "High"), "ANTIGRAVITY_MODEL_UNSUPPORTED", 2),
            (options("b", "Low"), "ANTIGRAVITY_EFFORT_UNSUPPORTED", 4),
            (options("b", "Unknown"), "ANTIGRAVITY_EFFORT_UNSUPPORTED", 4),
        ] {
            let mut calls = 0;
            let result = configure_session("s", &options("a", "Low"), "b", Some("High"), |_, _| {
                calls += 1;
                Ok(state.clone())
            });
            assert_eq!(result.as_ref().map_err(String::as_str), Err(expected));
            assert_eq!(calls, count);
        }
    }

    #[test]
    fn never_sets_a_withdrawn_or_empty_effort_and_rejects_missing_confirmation() {
        let mut missing = options("b", "Low");
        missing["configOptions"].as_array_mut().unwrap().pop();
        let mut empty = options("b", "Low");
        empty["configOptions"][1]["options"] = json!([]);
        for state in [empty, missing] {
            let mut selectors = Vec::new();
            let result = configure_session("s", &state, "b", Some("High"), |_, p| {
                selectors.push(p["configId"].clone());
                Ok(state.clone())
            });
            assert_eq!(
                result.as_ref().map_err(String::as_str),
                Err("ANTIGRAVITY_EFFORT_UNSUPPORTED")
            );
            assert_eq!(selectors, [json!("engine"), json!("engine")]);
        }
        let mut calls = 0;
        let result = configure_session("s", &json!({}), "b", None, |_, _| {
            calls += 1;
            Ok(if calls == 1 {
                options("a", "Low")
            } else {
                json!({})
            })
        });
        assert_eq!(
            result.as_ref().map_err(String::as_str),
            Err("ANTIGRAVITY_MODEL_UNSUPPORTED")
        );
        assert_eq!(calls, 2);
    }

    #[test]
    fn supports_legacy_replies_but_does_not_retry_rpc_errors() {
        let mut calls = Vec::new();
        let result = configure_session(
            "s",
            &json!({ "models": {} }),
            "b",
            Some("Low"),
            |method, p| {
                calls.push((method.to_owned(), p));
                Ok(json!({}))
            },
        );
        assert_eq!(result, Ok(()));
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].0, "session/set_model");
        assert_eq!(calls[0].1["modelId"], "b");
        assert_eq!(calls[1].1["configId"], "thought_level");
        assert_eq!(calls[1].1["value"], "Low");
        let mut count = 0;
        let failed = configure_session("s", &json!({}), "b", None, |_, _| {
            count += 1;
            Err("ANTIGRAVITY_CANCELLED".into())
        });
        assert_eq!(
            failed.as_ref().map_err(String::as_str),
            Err("ANTIGRAVITY_CANCELLED")
        );
        assert_eq!(count, 1);
    }

    #[test]
    fn parses_initialize_capabilities_and_rejects_wrong_protocol_version() {
        let valid = json!({
            "protocolVersion": 1,
            "agentCapabilities": {
                "loadSession": true,
                "sessionCapabilities": { "resume": {}, "close": {}, "options": {} },
                "auth": { "logout": {}, "status": {} }
            },
            "authMethods": [
                { "id": "oauth-personal", "name": "Continue with Google" },
                { "id": "gemini-api-key", "name": "Gemini API key" }
            ]
        });
        let caps = parse_init_capabilities(&valid).unwrap();
        assert!(caps.load_session && caps.session_resume && caps.session_close && caps.session_options);
        assert!(caps.auth_logout && caps.auth_status);
        assert_eq!(caps.auth_methods, vec!["oauth-personal", "gemini-api-key"]);

        let wrong_version = json!({ "protocolVersion": 2 });
        assert_eq!(
            parse_init_capabilities(&wrong_version).unwrap_err(),
            "ANTIGRAVITY_PROTOCOL_INCOMPATIBLE"
        );
    }

    #[test]
    fn rejects_tool_call_updates_and_classifies_auth_and_quota_errors() {
        assert_eq!(
            validate_session_update(&json!({ "sessionUpdate": "tool_call", "toolCallId": "1" }))
                .unwrap_err(),
            "ANTIGRAVITY_TOOL_EVENT_REJECTED"
        );
        assert_eq!(
            validate_session_update(&json!({ "sessionUpdate": "tool_call_update" })).unwrap_err(),
            "ANTIGRAVITY_TOOL_EVENT_REJECTED"
        );
        assert!(validate_session_update(&json!({ "sessionUpdate": "agent_message_chunk" })).is_ok());

        assert_eq!(
            classify_rpc_error(&json!({ "code": -32000, "message": "Authentication required" }), false),
            "ANTIGRAVITY_ACCOUNT_REQUIRED"
        );
        assert_eq!(
            classify_rpc_error(&json!({ "code": -32000, "message": "Authentication required" }), true),
            "ANTIGRAVITY_AUTH_FAILED"
        );
        assert_eq!(
            classify_rpc_error(&json!({ "code": -32002, "message": "Session not found" }), false),
            "ANTIGRAVITY_CHAT_SESSION_LOST"
        );
        assert_eq!(
            classify_rpc_error(&json!({ "code": -32001, "message": "RESOURCE_EXHAUSTED quota" }), false),
            "ANTIGRAVITY_USAGE_LIMIT"
        );
    }

    #[test]
    fn extracts_auth_status_and_unwraps_schema_json_fence() {
        let info = parse_auth_status(&json!({
            "state": "authenticated",
            "accounts": [{ "label": "Google AI Pro", "email": "tenne@gmail.com", "active": true }]
        }));
        assert!(info.authenticated);
        assert_eq!(info.account_label.as_deref(), Some("t***@gmail.com"));

        assert_eq!(
            unwrap_json_fence_if_schema("```json\n{\"ok\":true}\n```"),
            "{\"ok\":true}"
        );
        assert_eq!(unwrap_json_fence_if_schema("plain text"), "plain text");
    }

    #[test]
    fn cancellation_and_deadline_fail_closed() {
        let limit = Duration::from_secs(contract::TIMEOUT_SECONDS);
        assert_eq!(
            check_active_state(true, Duration::ZERO, limit).unwrap_err(),
            "ANTIGRAVITY_CANCELLED"
        );
        assert_eq!(
            check_active_state(false, limit + Duration::from_secs(1), limit).unwrap_err(),
            "ANTIGRAVITY_TIMEOUT"
        );
        assert!(check_active_state(false, Duration::ZERO, limit).is_ok());
    }
}
