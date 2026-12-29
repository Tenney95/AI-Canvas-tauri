//! Fixed provider specifications, version validation, and ACP/CLI model
//! projection for generic local external CLI agents (Claude Code, OpenCode,
//! Cursor CLI, GitHub Copilot CLI, Kimi Code CLI, Cline, WorkBuddy / CodeBuddy,
//! and Doubao CLI).
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashSet;

pub const MAX_PROMPT_BYTES: usize = 256 * 1024;
pub const MAX_SCHEMA_BYTES: usize = 32 * 1024;
pub const MAX_FRAME_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_STREAM_BYTES: usize = 8 * 1024 * 1024;
pub const TIMEOUT_SECONDS: u64 = 180;
pub const DISCOVERY_TIMEOUT_SECONDS: u64 = 25;

const MAX_MODELS: usize = 256;
const MAX_EFFORTS: usize = 32;
const INVALID_CATALOG: &str = "EXTERNAL_AGENT_MODEL_CATALOG_INVALID";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProtocolKind {
    Acp,
    ClaudeStreamJson,
}

#[derive(Clone, Copy, Debug)]
pub struct ProviderSpec {
    pub id: &'static str,
    pub display_name: &'static str,
    pub command: &'static str,
    pub protocol: ProtocolKind,
    pub acp_args: &'static [&'static str],
    pub default_model_id: &'static str,
    pub default_model_name: &'static str,
}

pub const PROVIDER_SPECS: &[ProviderSpec] = &[
    ProviderSpec {
        id: "claude-code",
        display_name: "Claude Code",
        command: "claude",
        protocol: ProtocolKind::ClaudeStreamJson,
        acp_args: &[],
        default_model_id: "sonnet",
        default_model_name: "Claude Sonnet",
    },
    ProviderSpec {
        id: "opencode-acp",
        display_name: "OpenCode",
        command: "opencode",
        protocol: ProtocolKind::Acp,
        acp_args: &["acp"],
        default_model_id: "default",
        default_model_name: "OpenCode Default",
    },
    ProviderSpec {
        id: "cursor-acp",
        display_name: "Cursor CLI",
        command: "cursor-agent",
        protocol: ProtocolKind::Acp,
        acp_args: &["acp"],
        default_model_id: "auto",
        default_model_name: "Cursor Auto",
    },
    ProviderSpec {
        id: "copilot-acp",
        display_name: "GitHub Copilot CLI",
        command: "copilot",
        protocol: ProtocolKind::Acp,
        acp_args: &["--acp"],
        default_model_id: "default",
        default_model_name: "Copilot Default",
    },
    ProviderSpec {
        id: "kimi-acp",
        display_name: "Kimi Code CLI",
        command: "kimi",
        protocol: ProtocolKind::Acp,
        acp_args: &["acp"],
        default_model_id: "default",
        default_model_name: "Kimi Default",
    },
    ProviderSpec {
        id: "cline-acp",
        display_name: "Cline",
        command: "cline",
        protocol: ProtocolKind::Acp,
        acp_args: &["--acp"],
        default_model_id: "default",
        default_model_name: "Cline Default",
    },
    ProviderSpec {
        id: "workbuddy-acp",
        display_name: "WorkBuddy / CodeBuddy",
        command: "codebuddy",
        protocol: ProtocolKind::Acp,
        acp_args: &["--acp"],
        default_model_id: "default",
        default_model_name: "WorkBuddy Default",
    },
    ProviderSpec {
        id: "doubao-acp",
        display_name: "豆包 CLI",
        command: "doubao",
        protocol: ProtocolKind::Acp,
        acp_args: &["acp", "serve"],
        default_model_id: "default",
        default_model_name: "豆包默认模型",
    },
];

pub fn provider_spec(provider_id: &str) -> Result<&'static ProviderSpec, String> {
    PROVIDER_SPECS
        .iter()
        .find(|spec| spec.id == provider_id)
        .ok_or_else(|| "EXTERNAL_AGENT_PROVIDER_UNSUPPORTED".into())
}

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

/// Extract a validated SemVer string from `<cli> --version` stdout.
pub fn validate_version(text: &str) -> Result<String, String> {
    if text.is_empty()
        || text.len() > 1024
        || text
            .bytes()
            .any(|b| b == 0 || (b < 0x20 && !matches!(b, b'\r' | b'\n' | b'\t')))
    {
        return Err("EXTERNAL_AGENT_VERSION_UNSUPPORTED".into());
    }
    for line in text.lines().map(str::trim).filter(|line| !line.is_empty()) {
        for raw_token in line.split_whitespace() {
            let candidate = raw_token
                .trim_matches(|c: char| matches!(c, '(' | ')' | '[' | ']' | ',' | ';' | '"' | '\''))
                .trim_start_matches(['v', 'V']);
            if valid_version(candidate) {
                return Ok(candidate.to_owned());
            }
        }
    }
    Err("EXTERNAL_AGENT_VERSION_UNSUPPORTED".into())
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
            Some(_) => Err("EXTERNAL_AGENT_EFFORT_UNSUPPORTED".into()),
        }
    }
}

pub fn select_model<'a>(models: &'a [Model], id: &str) -> Result<&'a Model, String> {
    models
        .iter()
        .find(|model| model.id == id)
        .ok_or_else(|| "EXTERNAL_AGENT_MODEL_UNSUPPORTED".into())
}

pub fn claude_default_models() -> Vec<Model> {
    let efforts = vec![
        "low".to_owned(),
        "medium".to_owned(),
        "high".to_owned(),
        "max".to_owned(),
    ];
    vec![
        Model {
            id: "sonnet".into(),
            name: "Claude Sonnet".into(),
            reasoning_efforts: efforts.clone(),
            default_reasoning_effort: None,
            is_default: true,
        },
        Model {
            id: "opus".into(),
            name: "Claude Opus".into(),
            reasoning_efforts: efforts,
            default_reasoning_effort: None,
            is_default: false,
        },
        Model {
            id: "haiku".into(),
            name: "Claude Haiku".into(),
            reasoning_efforts: Vec::new(),
            default_reasoning_effort: None,
            is_default: false,
        },
    ]
}

pub fn fallback_default_model(spec: &ProviderSpec) -> Model {
    Model {
        id: spec.default_model_id.into(),
        name: spec.default_model_name.into(),
        reasoning_efforts: Vec::new(),
        default_reasoning_effort: None,
        is_default: true,
    }
}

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
    pub current_model_id: Option<String>,
    pub thought_config_id: Option<String>,
    pub models: Vec<Model>,
    pub thought_levels: Vec<String>,
    pub current_thought_level: Option<String>,
}

/// Project ACP v1 `configOptions` (or legacy `models`) onto bounded model entries.
pub fn parse_session_models(result: &Value) -> Result<ParsedConfigOptions, String> {
    let mut parsed = ParsedConfigOptions::default();

    if let Some(options) = result.get("configOptions").and_then(Value::as_array) {
        let thought_option = options.iter().find(|opt| {
            opt["type"] == "select"
                && (opt["category"] == "thought_level"
                    || matches!(opt["id"].as_str(), Some("thought_level" | "reasoning" | "effort")))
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
                    continue;
                }
                if parsed.models.len() >= MAX_MODELS {
                    break;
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
                    if !seen.insert(id.to_owned()) {
                        continue;
                    }
                    if parsed.models.len() >= MAX_MODELS {
                        break;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_diverse_cli_version_formats() {
        assert_eq!(validate_version("2.1.38 (Claude Code)\n").unwrap(), "2.1.38");
        assert_eq!(validate_version("opencode 0.14.2\n").unwrap(), "0.14.2");
        assert_eq!(validate_version("kimi, version 0.45.0\n").unwrap(), "0.45.0");
        assert_eq!(
            validate_version("GitHub Copilot CLI v1.2.3-beta.1\r\n").unwrap(),
            "1.2.3-beta.1"
        );
        assert_eq!(
            validate_version("invalid text").unwrap_err(),
            "EXTERNAL_AGENT_VERSION_UNSUPPORTED"
        );
    }

    #[test]
    fn resolves_all_eight_provider_specs() {
        for id in [
            "claude-code",
            "opencode-acp",
            "cursor-acp",
            "copilot-acp",
            "kimi-acp",
            "cline-acp",
            "workbuddy-acp",
            "doubao-acp",
        ] {
            assert!(provider_spec(id).is_ok(), "missing spec for {id}");
        }
        assert_eq!(
            provider_spec("unknown").unwrap_err(),
            "EXTERNAL_AGENT_PROVIDER_UNSUPPORTED"
        );
    }

    #[test]
    fn claude_default_models_pass_validation() {
        let models = claude_default_models();
        assert_eq!(models.len(), 3);
        for model in &models {
            model.validate().unwrap();
        }
        assert!(models[0].is_default);
    }
}
