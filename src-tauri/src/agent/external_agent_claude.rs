//! Bounded Claude Code CLI (`claude -p --output-format stream-json`) driver.
//!
//! Explicitly disables all built-in tools (`--tools ""`), slash commands
//! (`--disable-slash-commands`), and external MCP servers (`--strict-mcp-config`),
//! and fails closed if any `tool_use` or control request event is observed.
use super::{
    external_agent_contract as contract,
    external_agent_process::{self, ExternalAgentProcess, LaunchTarget},
    external_agent_runtime::{
        ChatSession, ExternalAgentProgress, ExternalAgentRequest, ExternalAgentResult,
    },
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::ipc::Channel;

fn check_active_state(cancelled: bool, elapsed: Duration, timeout: Duration) -> Result<(), String> {
    if cancelled {
        return Err("EXTERNAL_AGENT_CANCELLED".into());
    }
    if elapsed > timeout {
        return Err("EXTERNAL_AGENT_TIMEOUT".into());
    }
    Ok(())
}

fn emit_progress(
    channel: &Channel<ExternalAgentProgress>,
    request: &ExternalAgentRequest,
    started: Instant,
    phase: &str,
    chars: usize,
) {
    let _ = channel.send(ExternalAgentProgress {
        invocation_id: request.invocation_id.clone(),
        phase: phase.into(),
        elapsed_ms: started.elapsed().as_millis().min(u64::MAX as u128) as u64,
        output_chars: chars,
        delta: None,
    });
}

fn generate_session_uuid(request: &ExternalAgentRequest) -> String {
    let mut hash = Sha256::new();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    hash.update(b"ai-canvas-claude-session-v1");
    hash.update(nanos.to_le_bytes());
    hash.update(request.project_id.as_bytes());
    hash.update(request.conversation_id.as_bytes());
    hash.update(request.invocation_id.as_bytes());
    let mut bytes: [u8; 16] = hash.finalize()[..16].try_into().unwrap_or([0_u8; 16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0], bytes[1], bytes[2], bytes[3],
        bytes[4], bytes[5],
        bytes[6], bytes[7],
        bytes[8], bytes[9],
        bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]
    )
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

fn build_prompt_text(request: &ExternalAgentRequest, workspace_write: bool) -> String {
    if request.direct_chat {
        return request.user_prompt.clone();
    }
    let mut sections = Vec::new();
    if !request.system_prompt.trim().is_empty() {
        sections.push(format!(
            "Task role and output requirements:\n{}",
            request.system_prompt
        ));
    }
    if workspace_write {
        sections.push(
            "Constraint: You are working inside an isolated Git worktree. You may only use Read, Edit, Write, Glob, and Grep inside the current directory. Never execute shell commands, access files outside this worktree, or call web/MCP tools. End with a concise summary of your edits."
                .to_owned(),
        );
    } else {
        sections.push(
            "Constraint: Return bounded text advice only. Do not use tools, read host files, browse the web, or execute commands."
                .to_owned(),
        );
    }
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

fn classify_claude_error(text: &str) -> String {
    let lower = text.to_ascii_lowercase();
    if lower.contains("not logged in")
        || lower.contains("authentication")
        || lower.contains("unauthorized")
        || lower.contains("please login")
        || lower.contains("oauth")
        || lower.contains("401")
    {
        return "EXTERNAL_AGENT_AUTH_REQUIRED".into();
    }
    if lower.contains("rate limit")
        || lower.contains("usage limit")
        || lower.contains("quota")
        || lower.contains("overloaded")
        || lower.contains("429")
    {
        return "EXTERNAL_AGENT_USAGE_LIMIT".into();
    }
    if lower.contains("session") && (lower.contains("not found") || lower.contains("no conversation"))
    {
        return "EXTERNAL_AGENT_CHAT_SESSION_LOST".into();
    }
    if lower.contains("context") && (lower.contains("limit") || lower.contains("too long")) {
        return "EXTERNAL_AGENT_CONTEXT_LIMIT".into();
    }
    "EXTERNAL_AGENT_EXECUTION_FAILED".into()
}

/// Registration check: verify `claude --help` supports headless stream-json and `--tools`.
pub fn probe_claude(target: &LaunchTarget, cwd: &Path) -> Result<(), String> {
    let help = external_agent_process::run_probe_command(
        target,
        &["--help"],
        cwd,
        Duration::from_secs(12),
        64 * 1024,
    )
    .map_err(|_| "EXTERNAL_AGENT_PROTOCOL_INCOMPATIBLE".to_string())?;
    if !help.contains("--output-format") || !help.contains("--tools") {
        return Err("EXTERNAL_AGENT_PROTOCOL_INCOMPATIBLE".into());
    }
    Ok(())
}

pub fn discover_models() -> Vec<contract::Model> {
    contract::claude_default_models()
}

fn is_allowed_workspace_tool(name: Option<&str>) -> bool {
    matches!(name, Some("Read" | "Edit" | "Write" | "Glob" | "Grep"))
}

#[allow(clippy::too_many_arguments)]
pub fn execute(
    target: &LaunchTarget,
    cwd: &Path,
    request: &ExternalAgentRequest,
    cancellation: Arc<AtomicBool>,
    turn_submitted: Arc<AtomicBool>,
    channel: &Channel<ExternalAgentProgress>,
    session: Option<&ChatSession>,
    workspace_write: bool,
) -> Result<ExternalAgentResult, String> {
    let started = Instant::now();
    let timeout = Duration::from_secs(contract::TIMEOUT_SECONDS);
    emit_progress(channel, request, started, "initializing", 0);
    check_active_state(cancellation.load(Ordering::Acquire), started.elapsed(), timeout)?;

    let mut args = vec![
        "-p".to_owned(),
        "--verbose".to_owned(),
        "--output-format".to_owned(),
        "stream-json".to_owned(),
        "--include-partial-messages".to_owned(),
        "--tools".to_owned(),
        if workspace_write {
            "Read,Edit,Write,Glob,Grep".to_owned()
        } else {
            String::new()
        },
        "--disable-slash-commands".to_owned(),
        "--strict-mcp-config".to_owned(),
        "--mcp-config".to_owned(),
        r#"{"mcpServers":{}}"#.to_owned(),
        "--model".to_owned(),
        request.model_id.clone(),
    ];
    if workspace_write {
        args.push("--permission-mode".to_owned());
        args.push("acceptEdits".to_owned());
    }

    if let Some(effort) = request.effort.as_deref() {
        args.push("--effort".to_owned());
        args.push(effort.to_owned());
    }

    let bound_session_id = if let Some(chat) = session {
        if let Some(existing) = chat.session_id.as_deref() {
            args.push("--resume".to_owned());
            args.push(existing.to_owned());
            Some(existing.to_owned())
        } else {
            let fresh = generate_session_uuid(request);
            args.push("--session-id".to_owned());
            args.push(fresh.clone());
            Some(fresh)
        }
    } else {
        args.push("--no-session-persistence".to_owned());
        None
    };

    let mut process = ExternalAgentProcess::spawn(target, &args, cwd, false)?;
    emit_progress(channel, request, started, "running", 0);
    check_active_state(cancellation.load(Ordering::Acquire), started.elapsed(), timeout)?;

    let prompt_text = build_prompt_text(request, workspace_write);
    turn_submitted.store(true, Ordering::Release);
    process.send_raw(prompt_text.into_bytes())?;
    process.close_stdin();

    let mut streamed_text = String::new();
    let mut assistant_fallback = String::new();
    let mut final_result_text: Option<String> = None;
    let mut output_chars = 0_usize;
    let mut input_tokens = None;
    let mut output_tokens = None;
    let mut reported_session_id: Option<String> = None;
    let mut last_progress = Instant::now();

    loop {
        check_active_state(cancellation.load(Ordering::Acquire), started.elapsed(), timeout)?;
        match process.receive(Duration::from_millis(30)) {
            Ok(Some(bytes)) => {
                if bytes.iter().all(u8::is_ascii_whitespace) {
                    continue;
                }
                let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
                    continue;
                };
                if !value.is_object() {
                    continue;
                }
                if let Some(sid) = value["session_id"]
                    .as_str()
                    .filter(|s| !s.is_empty() && s.len() <= 256)
                {
                    reported_session_id = Some(sid.to_owned());
                }
                match value["type"].as_str() {
                    Some("control_request") => {
                        return Err("EXTERNAL_AGENT_TOOL_EVENT_REJECTED".into());
                    }
                    Some("stream_event") => {
                        let ev = &value["event"];
                        if ev["type"].as_str() == Some("content_block_start") {
                            let block_type = ev["content_block"]["type"].as_str();
                            if block_type == Some("server_tool_use")
                                || (block_type == Some("tool_use")
                                    && (!workspace_write
                                        || !is_allowed_workspace_tool(
                                            ev["content_block"]["name"].as_str(),
                                        )))
                            {
                                return Err("EXTERNAL_AGENT_TOOL_EVENT_REJECTED".into());
                            }
                        }
                        if ev["type"].as_str() == Some("content_block_delta")
                            && ev["delta"]["type"].as_str() == Some("text_delta")
                        {
                            if let Some(delta) = ev["delta"]["text"].as_str() {
                                if !delta.is_empty() {
                                    output_chars =
                                        output_chars.saturating_add(delta.encode_utf16().count());
                                    if output_chars > request.max_output_chars * 2 {
                                        return Err("EXTERNAL_AGENT_OUTPUT_LIMIT".into());
                                    }
                                    streamed_text.push_str(delta);
                                    if session.is_some() {
                                        let _ = channel.send(ExternalAgentProgress {
                                            invocation_id: request.invocation_id.clone(),
                                            phase: "running".into(),
                                            elapsed_ms: started
                                                .elapsed()
                                                .as_millis()
                                                .min(u64::MAX as u128)
                                                as u64,
                                            output_chars,
                                            delta: Some(delta.to_owned()),
                                        });
                                    }
                                }
                            }
                        }
                    }
                    Some("assistant") => {
                        if let Some(blocks) = value["message"]["content"].as_array() {
                            for block in blocks {
                                let block_type = block["type"].as_str();
                                if block_type == Some("server_tool_use")
                                    || (block_type == Some("tool_use")
                                        && (!workspace_write
                                            || !is_allowed_workspace_tool(block["name"].as_str())))
                                {
                                    return Err("EXTERNAL_AGENT_TOOL_EVENT_REJECTED".into());
                                }
                                if block["type"].as_str() == Some("text") {
                                    if let Some(text) = block["text"].as_str() {
                                        assistant_fallback.push_str(text);
                                    }
                                }
                            }
                        }
                    }
                    Some("result") => {
                        if value["is_error"].as_bool() == Some(true)
                            || value["subtype"].as_str().is_some_and(|s| s.contains("error"))
                        {
                            let detail = value["result"]
                                .as_str()
                                .or_else(|| value["error"].as_str())
                                .unwrap_or_default();
                            return Err(classify_claude_error(detail));
                        }
                        if let Some(text) = value["result"].as_str() {
                            final_result_text = Some(text.to_owned());
                        }
                        if let Some(usage) = value.get("usage") {
                            if let Some(val) = usage["input_tokens"]
                                .as_u64()
                                .filter(|v| *v <= 9_007_199_254_740_991)
                            {
                                input_tokens = Some(val);
                            }
                            if let Some(val) = usage["output_tokens"]
                                .as_u64()
                                .filter(|v| *v <= 9_007_199_254_740_991)
                            {
                                output_tokens = Some(val);
                            }
                        }
                    }
                    _ => {}
                }
            }
            Ok(None) => {}
            Err(error) if error == "EXTERNAL_AGENT_PROCESS_DISCONNECTED" => {
                break;
            }
            Err(error) => return Err(error),
        }

        if last_progress.elapsed() >= Duration::from_millis(250) {
            emit_progress(channel, request, started, "running", output_chars);
            last_progress = Instant::now();
        }
    }

    let raw_text = if !streamed_text.trim().is_empty() {
        streamed_text
    } else if let Some(text) = final_result_text.filter(|t| !t.trim().is_empty()) {
        text
    } else {
        assistant_fallback
    };

    if raw_text.trim().is_empty() {
        if let Ok(Some(false)) = process.exited() {
            return Err("EXTERNAL_AGENT_AUTH_REQUIRED".into());
        }
        return Err("EXTERNAL_AGENT_RESULT_INVALID".into());
    }

    let final_text = if request.output_schema.is_some() {
        unwrap_json_fence_if_schema(&raw_text)
    } else {
        raw_text
    };
    if final_text.encode_utf16().count() > request.max_output_chars {
        return Err("EXTERNAL_AGENT_OUTPUT_LIMIT".into());
    }

    if let Some(chat) = session {
        check_active_state(cancellation.load(Ordering::Acquire), started.elapsed(), timeout)?;
        if let Some(sid) = bound_session_id.or(reported_session_id) {
            chat.bind(&sid)?;
        }
    }

    Ok(ExternalAgentResult {
        text: final_text,
        input_tokens,
        output_tokens,
        usage_known: input_tokens.is_some() && output_tokens.is_some(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_claude_error_messages() {
        assert_eq!(
            classify_claude_error("Error: Not logged in. Please login first."),
            "EXTERNAL_AGENT_AUTH_REQUIRED"
        );
        assert_eq!(
            classify_claude_error("429 rate limit exceeded"),
            "EXTERNAL_AGENT_USAGE_LIMIT"
        );
        assert_eq!(
            classify_claude_error("No conversation found with session id"),
            "EXTERNAL_AGENT_CHAT_SESSION_LOST"
        );
    }
}
