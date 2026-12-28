//! Fixed contract, restricted settings, version validation, and ACP configOption
//! model projection for the local Antigravity CLI (`agy acp`) external agent.
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashSet;

pub const PROVIDER_ID: &str = "antigravity-acp";
pub const SECRET_KEY: &str = "external-agent/antigravity";
pub const MAX_PROMPT_BYTES: usize = 256 * 1024;
pub const MAX_SCHEMA_BYTES: usize = 32 * 1024;
pub const MAX_FRAME_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_STREAM_BYTES: usize = 8 * 1024 * 1024;
pub const TIMEOUT_SECONDS: u64 = 180;
pub const DISCOVERY_TIMEOUT_SECONDS: u64 = 20;
pub const LOGIN_TIMEOUT_SECONDS: u64 = 180;

const MAX_MODELS: usize = 256;
const MAX_EFFORTS: usize = 32;
const INVALID_CATALOG: &str = "ANTIGRAVITY_MODEL_CATALOG_INVALID";

pub fn capabilities() -> Value {
    json!({
        "oneShot": true,
        "cancel": true,
        "progress": true,
        "text": true,
        "structuredResult": true,
        "resume": false,
        "fork": false,
        "inheritsParentContext": false,
        "hostTools": false
    })
}

/// Strict CLI settings written inside AI Canvas's private HOME directory before
/// every `agy acp` launch. Denies all host tool namespaces so the agent stays a
/// bounded text adviser even if a model attempts tool invocation.
pub fn restricted_settings(use_api_key: bool) -> Value {
    json!({
        "agentMode": "",
        "toolPermission": "strict",
        "allowNonWorkspaceAccess": false,
        "enableTerminalSandbox": true,
        "disableSlashCommands": true,
        "notifications": false,
        "showTips": false,
        "showFeedbackSurvey": false,
        "sharedServer": "off",
        "modelProvider": if use_api_key { "gemini" } else { "" },
        "permissions": {
            "allow": [],
            "ask": [],
            "deny": [
                "command(*)",
                "unsandboxed(*)",
                "read_file(*)",
                "write_file(*)",
                "read_url(*)",
                "execute_url(*)",
                "mcp(*)"
            ]
        }
    })
}

/// Bounded SemVer identifier (with optional prerelease/build metadata). Used for
/// display and execution fingerprinting, never as proof of protocol safety.
pub fn valid_version(version: &str) -> bool {
    fn identifiers(text: &str, prerelease: bool) -> bool {
        text.split('.').all(|id| {
            !id.is_empty()
                && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                && !(prerelease
                    && id.len() > 1
                    && id.starts_with('0')
                    && id.bytes().all(|b| b.is_ascii_digit()))
        })
    }
    if version.len() > 128 {
        return false;
    }
    let (base, build) = version
        .split_once('+')
        .map_or((version, None), |(a, b)| (a, Some(b)));
    let (core, pre) = base
        .split_once('-')
        .map_or((base, None), |(a, b)| (a, Some(b)));
    let mut parts = core.split('.');
    (0..3).all(|_| {
        parts.next().is_some_and(|part| {
            (part.len() == 1 || !part.starts_with('0'))
                && part.bytes().all(|b| b.is_ascii_digit())
                && part.parse::<u64>().is_ok()
        })
    }) && parts.next().is_none()
        && pre.is_none_or(|value| identifiers(value, true))
        && build.is_none_or(|value| identifiers(value, false))
}

/// Extract a validated SemVer string from `agy --version` output.
pub fn validate_version(text: &str) -> Result<String, String> {
    if text.is_empty()
        || text.len() > 512
        || text
            .bytes()
            .any(|b| b == 0 || (b < 0x20 && !matches!(b, b'\r' | b'\n' | b'\t')))
    {
        return Err("ANTIGRAVITY_VERSION_UNSUPPORTED".into());
    }
    let line = text
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .ok_or_else(|| "ANTIGRAVITY_VERSION_UNSUPPORTED".to_string())?;
    let lower = line.to_ascii_lowercase();
    let remainder = lower
        .strip_prefix("google antigravity cli ")
        .or_else(|| lower.strip_prefix("antigravity-cli "))
        .or_else(|| lower.strip_prefix("antigravity cli "))
        .or_else(|| lower.strip_prefix("antigravity "))
        .or_else(|| lower.strip_prefix("agy version "))
        .or_else(|| lower.strip_prefix("agy "))
        .map(|rest| &line[line.len() - rest.len()..])
        .unwrap_or(line);
    let token = remainder
        .split_whitespace()
        .next()
        .unwrap_or_default()
        .trim_start_matches(['v', 'V']);
    if !valid_version(token) {
        return Err("ANTIGRAVITY_VERSION_UNSUPPORTED".into());
    }
    Ok(token.to_owned())
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Model {
    pub id: String,
    pub name: String,
    pub reasoning_efforts: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_reasoning_effort: Option<String>,
    pub is_default: bool,
}

pub fn valid_model_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && !id.trim().is_empty()
        && !id.contains("..")
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.:-/ ()+".contains(&b))
}

pub fn valid_effort(value: &str) -> bool {
    (1..=32).contains(&value.len())
        && value
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphabetic)
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
}

fn valid_display_name(name: &str) -> bool {
    !name.trim().is_empty()
        && name.chars().count() <= 128
        && !name
            .chars()
            .any(|c| c.is_control() || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
}

impl Model {
    pub fn validate(&self) -> Result<(), String> {
        let mut seen = HashSet::new();
        if !valid_model_id(&self.id)
            || !valid_display_name(&self.name)
            || self.reasoning_efforts.len() > MAX_EFFORTS
            || self
                .reasoning_efforts
                .iter()
                .any(|effort| !valid_effort(effort) || !seen.insert(effort))
            || self
                .default_reasoning_effort
                .as_ref()
                .is_some_and(|effort| !self.reasoning_efforts.contains(effort))
        {
            return Err(INVALID_CATALOG.into());
        }
        Ok(())
    }

    pub fn resolve_effort(&self, requested: Option<&str>) -> Result<Option<String>, String> {
        match requested {
            None => Ok(self.default_reasoning_effort.clone()),
            Some(value) if self.reasoning_efforts.iter().any(|effort| effort == value) => {
                Ok(Some(value.to_owned()))
            }
            Some(_) => Err("ANTIGRAVITY_EFFORT_UNSUPPORTED".into()),
        }
    }
}

pub fn select_model<'a>(models: &'a [Model], id: &str) -> Result<&'a Model, String> {
    models
        .iter()
        .find(|model| model.id == id)
        .ok_or_else(|| "ANTIGRAVITY_MODEL_UNSUPPORTED".into())
}

/// Flatten either flat `SessionConfigSelectOption[]` or grouped `SessionConfigSelectGroup[]`.
fn flatten_select_options(value: &Value) -> Result<Vec<(String, String)>, String> {
    let entries = value.as_array().ok_or(INVALID_CATALOG)?;
    let mut flattened = Vec::new();
    for entry in entries {
        if let Some(group_options) = entry.get("options").and_then(Value::as_array) {
            for option in group_options {
                let id = option["value"].as_str().ok_or(INVALID_CATALOG)?;
                let name = option["name"].as_str().unwrap_or(id);
                flattened.push((id.to_owned(), name.to_owned()));
            }
        } else {
            let id = entry["value"].as_str().ok_or(INVALID_CATALOG)?;
            let name = entry["name"].as_str().unwrap_or(id);
            flattened.push((id.to_owned(), name.to_owned()));
        }
    }
    Ok(flattened)
}

#[derive(Clone, Debug, Default)]
pub struct ParsedConfigOptions {
    pub model_config_id: Option<String>,
    /// Explicit selection only. Discovery's first-entry fallback is not an acknowledgement.
    pub current_model_id: Option<String>,
    pub thought_config_id: Option<String>,
    pub models: Vec<Model>,
    pub thought_levels: Vec<String>,
    pub current_thought_level: Option<String>,
}

/// Project ACP v1 `configOptions` (or legacy `models`) returned by `session/options`,
/// `session/new`, `session/resume`, or `session/set_config_option` onto bounded model entries.
pub fn parse_session_models(result: &Value) -> Result<ParsedConfigOptions, String> {
    let mut parsed = ParsedConfigOptions::default();

    if let Some(options) = result.get("configOptions").and_then(Value::as_array) {
        let thought_option = options.iter().find(|opt| {
            opt["type"] == "select"
                && (opt["category"] == "thought_level"
                    || matches!(opt["id"].as_str(), Some("thought_level" | "reasoning")))
        });
        if let Some(opt) = thought_option {
            parsed.thought_config_id = opt["id"].as_str().map(str::to_owned);
            let mut seen_efforts = HashSet::new();
            for (value, _) in flatten_select_options(&opt["options"])? {
                if parsed.thought_levels.len() >= MAX_EFFORTS {
                    break;
                }
                if valid_effort(&value) && seen_efforts.insert(value.clone()) {
                    parsed.thought_levels.push(value);
                }
            }
            parsed.current_thought_level = opt["currentValue"]
                .as_str()
                .filter(|value| parsed.thought_levels.iter().any(|item| item.as_str() == *value))
                .map(str::to_owned);
        }

        let model_option = options.iter().find(|opt| {
            opt["type"] == "select"
                && (opt["category"] == "model" || opt["id"].as_str() == Some("model"))
        });
        if let Some(opt) = model_option {
            parsed.model_config_id = opt["id"].as_str().map(str::to_owned);
            let current = opt["currentValue"].as_str();
            let mut seen = HashSet::new();
            for (id, name) in flatten_select_options(&opt["options"])? {
                if !valid_model_id(&id) || !valid_display_name(&name) {
                    continue;
                }
                if !seen.insert(id.clone()) {
                    return Err(INVALID_CATALOG.into());
                }
                if parsed.models.len() >= MAX_MODELS {
                    return Err(INVALID_CATALOG.into());
                }
                let is_default = current.is_some_and(|active| active == id.as_str());
                let model = Model {
                    is_default,
                    id,
                    name,
                    reasoning_efforts: parsed.thought_levels.clone(),
                    default_reasoning_effort: parsed.current_thought_level.clone(),
                };
                model.validate()?;
                parsed.models.push(model);
            }
        }
    }

    // Legacy models may supply discovery entries, but cannot confirm a cleared selector.
    let model_cleared = parsed.model_config_id.is_some() && parsed.models.is_empty();
    if parsed.models.is_empty() {
        if let Some(legacy) = result.get("models").and_then(Value::as_object) {
            let current = legacy.get("currentModelId").and_then(Value::as_str);
            if let Some(available) = legacy.get("availableModels").and_then(Value::as_array) {
                let mut seen = HashSet::new();
                for entry in available {
                    let Some(id) = entry["modelId"]
                        .as_str()
                        .or_else(|| entry["id"].as_str())
                    else {
                        continue;
                    };
                    let name = entry["name"].as_str().unwrap_or(id);
                    if !valid_model_id(id) || !valid_display_name(name) {
                        continue;
                    }
                    if !seen.insert(id.to_owned()) || parsed.models.len() >= MAX_MODELS {
                        return Err(INVALID_CATALOG.into());
                    }
                    let model = Model {
                        id: id.to_owned(),
                        name: name.to_owned(),
                        reasoning_efforts: parsed.thought_levels.clone(),
                        default_reasoning_effort: parsed.current_thought_level.clone(),
                        is_default: current.is_some_and(|active| active == id),
                    };
                    model.validate()?;
                    parsed.models.push(model);
                }
            }
        }
    }

    if let Some(current) = parsed.models.iter().find(|model| model.is_default) {
        if !model_cleared {
            parsed.current_model_id = Some(current.id.clone());
        }
    } else if let Some(first) = parsed.models.first_mut() {
        first.is_default = true;
    }

    Ok(parsed)
}

pub fn sanitize_account_label(email: Option<&str>, label: Option<&str>, name: Option<&str>) -> Option<String> {
    if let Some(raw_email) = email {
        if let Some((local, domain)) = raw_email.trim().split_once('@') {
            if !domain.is_empty()
                && domain.len() <= 128
                && domain
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b".-".contains(&b))
            {
                if let Some(first) = local.chars().next().filter(char::is_ascii_alphanumeric) {
                    return Some(format!("{first}***@{domain}"));
                }
            }
        }
    }
    for candidate in [label, name].into_iter().flatten() {
        let trimmed = candidate.trim();
        if !trimmed.is_empty() && valid_display_name(trimmed) {
            return Some(trimmed.chars().take(64).collect());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_agy_version_strings_and_rejects_malformed_text() {
        assert_eq!(validate_version("agy 1.6.1\n").unwrap(), "1.6.1");
        assert_eq!(
            validate_version("agy version v1.6.2-beta.1+win\r\n").unwrap(),
            "1.6.2-beta.1+win"
        );
        assert_eq!(
            validate_version("Google Antigravity CLI 1.5.28 (abc123)\n").unwrap(),
            "1.5.28"
        );
        for invalid in [
            "",
            "agy ",
            "agy 1.2",
            "agy 1.02.3",
            "agy ../bin",
            "agy 1.2.3\u{0}",
        ] {
            assert_eq!(
                validate_version(invalid).unwrap_err(),
                "ANTIGRAVITY_VERSION_UNSUPPORTED"
            );
        }
    }

    #[test]
    fn restricted_settings_deny_all_host_tool_namespaces() {
        let google = restricted_settings(false);
        assert_eq!(google["toolPermission"], "strict");
        assert_eq!(google["allowNonWorkspaceAccess"], false);
        assert_eq!(google["modelProvider"], "");
        assert_eq!(google["permissions"]["allow"], json!([]));
        let deny = google["permissions"]["deny"].as_array().unwrap();
        for rule in [
            "command(*)",
            "unsandboxed(*)",
            "read_file(*)",
            "write_file(*)",
            "read_url(*)",
            "execute_url(*)",
            "mcp(*)",
        ] {
            assert!(deny.iter().any(|item| item == rule), "missing {rule}");
        }
        let api = restricted_settings(true);
        assert_eq!(api["modelProvider"], "gemini");
    }

    #[test]
    fn parses_flat_and_grouped_acp_config_options_and_thought_levels() {
        let response = json!({
            "sessionId": "sess_1",
            "configOptions": [
                {
                    "id": "model",
                    "name": "Model",
                    "category": "model",
                    "type": "select",
                    "currentValue": "gemini-4-neon",
                    "options": [
                        {
                            "group": "gemini",
                            "name": "Gemini",
                            "options": [
                                { "value": "gemini-4-neon", "name": "Gemini 4 Neon" },
                                { "value": "gemini-4-hydrogen", "name": "Gemini 4 Hydrogen" }
                            ]
                        }
                    ]
                },
                {
                    "id": "thought_level",
                    "name": "Thinking level",
                    "category": "thought_level",
                    "type": "select",
                    "currentValue": "High",
                    "options": [
                        { "value": "Low", "name": "Low" },
                        { "value": "High", "name": "High" },
                        { "value": "Extra", "name": "Extra" }
                    ]
                }
            ]
        });
        let parsed = parse_session_models(&response).unwrap();
        assert_eq!(parsed.model_config_id.as_deref(), Some("model"));
        assert_eq!(parsed.thought_config_id.as_deref(), Some("thought_level"));
        assert_eq!(parsed.models.len(), 2);
        assert!(parsed.models[0].is_default);
        assert_eq!(parsed.models[0].id, "gemini-4-neon");
        assert_eq!(
            parsed.models[0].reasoning_efforts,
            vec!["Low", "High", "Extra"]
        );
        assert_eq!(
            parsed.models[0].default_reasoning_effort.as_deref(),
            Some("High")
        );
        assert_eq!(
            parsed.models[0].resolve_effort(Some("Extra")).unwrap().as_deref(),
            Some("Extra")
        );
        assert!(parsed.models[0].resolve_effort(Some("Unknown")).is_err());
    }

    #[test]
    fn distinguishes_a_reported_model_from_the_catalog_fallback() {
        let mut reply = json!({ "models": {
            "availableModels": [{ "modelId": "a" }], "currentModelId": "b"
        } });
        let options = parse_session_models(&reply).unwrap();
        assert!(options.models[0].is_default);
        assert_eq!(options.current_model_id, None);

        reply["models"]["currentModelId"] = json!("a");
        let options = parse_session_models(&reply).unwrap();
        assert_eq!(options.current_model_id.as_deref(), Some("a"));

        reply["configOptions"] = json!([{
            "id": "model", "type": "select", "currentValue": "a", "options": []
        }]);
        let options = parse_session_models(&reply).unwrap();
        assert!(options.models[0].is_default);
        assert_eq!(options.current_model_id, None);
    }

    #[test]
    fn masks_email_into_safe_account_label() {
        assert_eq!(
            sanitize_account_label(Some("alice@gmail.com"), Some("Google"), None).as_deref(),
            Some("a***@gmail.com")
        );
        assert_eq!(
            sanitize_account_label(None, Some("Google AI Pro"), None).as_deref(),
            Some("Google AI Pro")
        );
        assert_eq!(sanitize_account_label(None, Some("bad\nlabel"), None), None);
    }
}
