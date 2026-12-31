//! Check the local CLI identity separately from its App Server capabilities.
//! Discover the registered binary's model/list in a separate credential-free process.
//! For inference, model_catalog_json is startup-only (core/config.schema.json).
//! Supply one restricted ModelInfo (codex-rs/protocol/src/openai_models.rs).
use serde_json::{json, Value};
use std::path::Path;

#[path = "codex_models.rs"]
pub mod models;

/// Two encodings for the same mandatory restriction on agent delegation.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConfigProfile { Agents, Legacy }

pub const PROVIDER_ID: &str = "codex-app-server";
pub const MODEL_PROVIDER: &str = "ai_canvas_openai";
pub const SECRET_KEY: &str = "external-agent/codex";
pub const MAX_PROMPT_BYTES: usize = 256 * 1024;
pub const MAX_SCHEMA_BYTES: usize = 32 * 1024;
pub const MAX_FRAME_BYTES: usize = 1024 * 1024;
pub const MAX_STREAM_BYTES: usize = 8 * 1024 * 1024;
pub const TIMEOUT_SECONDS: u64 = 180;
pub const DISABLED_FEATURES: &[&str] = &[
    "shell_tool", "shell_snapshot", "apps", "plugins", "remote_plugin", "hooks",
    "multi_agent", "multi_agent_v2", "memories", "goals", "view_image", "image_generation",
    "browser_use", "computer_use", "in_app_browser", "code_mode", "code_mode_only",
    "code_mode_host", "workspace_dependencies", "deferred_executor", "request_permissions_tool",
    "skill_mcp_dependency_install", "skill_env_var_dependency_prompt", "skill_search",
    "standalone_web_search", "api_key_model_discovery",
];

pub fn capabilities() -> Value {
    json!({"oneShot":true,"cancel":true,"progress":true,"text":true,"structuredResult":true,
        "resume":false,"fork":false,"inheritsParentContext":false,"hostTools":false})
}

/// A complete bounded ModelInfo per the fixed upstream serde contract. No remote
/// catalog, tool-description overrides, model-owned auto-review, or multimodal input.
pub fn model_catalog(model: &models::Model) -> Result<Value, String> {
    model.validate()?;
    let mut metadata:Value=serde_json::from_str(r#"{
        "slug":"","display_name":"","base_instructions":"Return text advice only. Never use tools or access host files.","description":"AI Canvas bounded text adviser",
        "default_reasoning_level":null,"supported_reasoning_levels":[],
        "shell_type":"disabled","visibility":"list","supported_in_api":true,"priority":1,
        "availability_nux":null,"upgrade":null,"model_messages":null,
        "support_verbosity":true,"default_verbosity":"low","apply_patch_tool_type":null,
        "web_search_tool_type":"text","truncation_policy":{"mode":"tokens","limit":10000},
        "context_window":272000,"max_context_window":872000,"auto_compact_token_limit":null,
        "comp_hash":null,"experimental_supported_tools":[],"input_modalities":["text"],
        "tool_mode":"direct","prefer_websockets":false,"use_responses_lite":false,
        "supports_search_tool":false,"supports_experimental_context":false,
        "supports_parallel_tool_calls":false,"supports_image_detail_original":false,
        "include_skills_usage_instructions":false,"include_apps_usage_instructions":false,
        "include_plugin_usage_instructions":false,"node_repl_disabled":true,
        "node_repl_auto_review_required":false,"guardian":null,"requires_sandboxed_review":false,
        "auto_review_model_override":null,"model_specialty":null,"default_reasoning_summary":"none",
        "supports_reasoning_summary_parameter":true,"supports_reasoning_summaries":false,
        "supports_reasoning_effort_updates":false,"default_service_tier":null,
        "service_tiers":[],"additional_speed_tiers":[],"available_in_plans":[]
    }"#).map_err(|_|"CODEX_MODEL_CONTRACT_INVALID")?;
    metadata["slug"] = json!(model.id);
    metadata["display_name"] = json!(model.name);
    metadata["default_reasoning_level"] = json!(model.default_reasoning_effort);
    metadata["supported_reasoning_levels"] = Value::Array(model.reasoning_efforts.iter()
        .map(|effort| json!({"effort":effort,"description":effort})).collect());
    Ok(json!({"models":[metadata]}))
}

/// model/list omits two wire-format hints from the local models.json.
/// Mirror those hints for chat only. This does not grant access to a model,
/// enable delegation, or import provider, instruction or tool settings.
pub fn chat_model_catalog(model: &models::Model) -> Result<Value, String> {
    let mut catalog = model_catalog(model)?;
    let info = &mut catalog["models"][0];
    match model.id.as_str() {
        "gpt-6.3-astra" | "gpt-6.2-sol" | "gpt-6.2-astra" | "gpt-6.1-terra" |
        "gpt-6.1-sol" | "gpt-6-astra" => {
            info["use_responses_lite"] = json!(true);
            if model.reasoning_efforts.iter().any(|effort| effort == "xhigh") {
                info["multi_agent_reasoning_effort"] = json!("xhigh");
            }
        }
        "gpt-6-sol" | "gpt-6-luna" | "gpt-5.6-sol" | "gpt-5.6-terra" | "gpt-5.6-luna" => {
            info["use_responses_lite"] = json!(true);
        }
        _ => {}
    }
    Ok(catalog)
}

/// 仅用于经过原生二次确认的隔离 Git Worktree 写入：仅开放文件补丁工具，继续禁用 Shell、联网与 MCP。
pub fn workspace_write_model_catalog(model: &models::Model) -> Result<Value, String> {
    let mut catalog = model_catalog(model)?;
    let info = &mut catalog["models"][0];
    info["apply_patch_tool_type"] = json!("freeform");
    info["base_instructions"] = json!("You are working inside an isolated Git worktree. Use only file patch edits within the current directory. Never execute shell commands or access network/host files outside the worktree.");
    Ok(catalog)
}

pub fn configuration_for(catalog: Option<&Path>, profile: ConfigProfile) -> Result<String, String> {
    configuration_for_mode(catalog, profile, false)
}

pub fn configuration_for_mode(catalog: Option<&Path>, profile: ConfigProfile, workspace_write: bool) -> Result<String, String> {
    let catalog_line = if let Some(catalog) = catalog {
        // JSON string escaping is valid TOML basic-string escaping; no shell is involved.
        let path = serde_json::to_string(catalog.to_str().ok_or("CODEX_PRIVATE_PATH_INVALID")?)
            .map_err(|_| "CODEX_PRIVATE_PATH_INVALID")?;
        format!("model_catalog_json = {path}\n")
    } else {
        String::new()
    };
    let sandbox_mode = if workspace_write { "workspace-write" } else { "read-only" };
    let mut config = format!(r#"model_provider = "ai_canvas_openai"
{catalog_line}sandbox_mode = "{sandbox_mode}"
approval_policy = "never"
allow_login_shell = false
web_search = "disabled"
notify = []
project_root_markers = []
project_doc_max_bytes = 0
check_for_update_on_startup = false
[mcp_servers]
[history]
persistence = "none"
[skills]
include_instructions = false
config = []
[skills.bundled]
enabled = false
[features]
skip_host_skill_discovery = true
"#);
    for name in DISABLED_FEATURES {
        if *name == "multi_agent" && profile == ConfigProfile::Agents { continue; }
        config.push_str(&format!("{name} = false\n"));
    }
    if profile == ConfigProfile::Agents { config.push_str("[agents]\nenabled = false\n"); }
    config.push_str(r#"[model_providers.ai_canvas_openai]
name = "AI Canvas OpenAI"
base_url = "https://api.openai.com/v1"
wire_api = "responses"
env_key = "AI_CANVAS_CODEX_API_KEY"
requires_openai_auth = false
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0
"#);
    Ok(config)
}

/// Only retain a bounded SemVer identifier. It is displayed and included in the
/// execution fingerprint, never used as evidence of protocol compatibility.
pub fn valid_version(version: &str) -> bool {
    fn identifiers(text: &str, prerelease: bool) -> bool {
        text.split('.').all(|id| {
            !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                && !(prerelease && id.len() > 1 && id.starts_with('0') && id.bytes().all(|b| b.is_ascii_digit()))
        })
    }
    if version.len() > 128 { return false; }
    let (base, build) = version.split_once('+').map_or((version, None), |(a,b)| (a,Some(b)));
    let (core, pre) = base.split_once('-').map_or((base, None), |(a,b)| (a,Some(b)));
    let mut parts = core.split('.');
    (0..3).all(|_| parts.next().is_some_and(|part| {
        (part.len() == 1 || !part.starts_with('0')) && part.bytes().all(|b| b.is_ascii_digit())
            && part.parse::<u64>().is_ok()
    })) && parts.next().is_none()
        && pre.is_none_or(|value| identifiers(value, true))
        && build.is_none_or(|value| identifiers(value, false))
}

pub fn validate_version(text: &str) -> Result<&str, String> {
    let line = text.strip_suffix("\r\n").or_else(|| text.strip_suffix('\n')).unwrap_or(text);
    line.strip_prefix("codex-cli ").filter(|v| valid_version(v))
        .ok_or_else(|| "CODEX_VERSION_UNSUPPORTED".into())
}

#[cfg(test)]
pub fn test_model() -> models::Model {
    models::Model {
        id: "gpt-6.1-sol".into(),
        name: "GPT-6.1 Sol".into(),
        reasoning_efforts: vec!["low".into(), "medium".into()],
        default_reasoning_effort: Some("low".into()),
        is_default: true,
    }
}

#[cfg(test)]
fn configuration(catalog: &Path) -> Result<String, String> {
    configuration_for(Some(catalog), ConfigProfile::Legacy)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn accepts_new_cli_versions_and_rejects_malformed_identity() {
        for version in ["0.180.0-alpha.5.1", "0.181.0-beta.1+win-x64.01", "1.12.3"] {
            let output = format!("codex-cli {version}\n");
            assert_eq!(validate_version(&output).as_deref(), Ok(version));
        }
        for invalid in [
            "other 1.2.3", "1.2.3", "codex-cli ", "codex-cli 1.2", "codex-cli 1.2.3.4",
            "codex-cli 1.02.3", "codex-cli 1.2.3-alpha.01", "codex-cli 1.2.3-x..2",
            "codex-cli 1.2.3+", "codex-cli 1.2.3+a+b", "codex-cli 1.2.3\n\n",
            "codex-cli 1.2.3\u{0}", "codex-cli 1.2.3 extra", "codex-cli 1.2.3-../bin",
        ] {
            assert_eq!(validate_version(invalid).unwrap_err(), "CODEX_VERSION_UNSUPPORTED");
        }
        assert!(validate_version(&format!("codex-cli 1.2.3-{}", "x".repeat(128))).is_err());
        println!("verified CLI identity {:?}", std::env::var("AI_CANVAS_VERIFY_NONCE"));
    }

    #[test]
    fn desktop_configuration_disables_delegation_across_prereleases() {
        assert!(validate_version("codex-cli 0.180.0-alpha.5\r\n").is_ok());
        assert!(validate_version("codex-cli 0.180.0-alpha.6").is_ok());
        assert!(validate_version("codex-cli 0.180.0-alpha.5\nextra").is_err());
        let conf = configuration_for(Some(Path::new("models.json")), ConfigProfile::Agents).unwrap();
        assert!(conf.contains("[agents]\nenabled = false"));
        assert!(!conf.contains("\nmulti_agent ="));
        assert!(conf.contains("multi_agent_v2 = false"));
        println!("verified registered builds {:?}", std::env::var("AI_CANVAS_VERIFY_NONCE"));
    }
    #[test]
    fn catalog_and_config_are_fixed_and_have_no_host_tool_authority() {
        let fixtures = [
            test_model(),
            models::Model { id: "gpt-6-astra".into(), name: "GPT-6 Astra".into(), ..test_model() },
        ];
        for model in &fixtures {
            let catalog = model_catalog(model).unwrap();
            let metadata = &catalog["models"][0];
            assert_eq!(metadata["slug"], model.id);
            assert_eq!(metadata["shell_type"], "disabled");
            assert!(metadata["apply_patch_tool_type"].is_null());
            assert_eq!(metadata["experimental_supported_tools"], json!([]));
            assert_eq!(metadata["tool_mode"], "direct");
        }
        // Membership is checked against the discovered catalog before constructing ModelInfo.
        assert_eq!(models::select(&fixtures, "unknown-model").unwrap_err(), "CODEX_MODEL_UNSUPPORTED");
        assert!(validate_version("codex-cli 0.168.0").is_ok());
        assert!(validate_version("codex-cli 0.167.0").is_ok());
        let config = configuration(Path::new("private-models.json")).unwrap();
        for feature in DISABLED_FEATURES { assert!(config.contains(&format!("{feature} = false"))); }
        assert!(!config.contains("API_KEY="));
    }

    #[test]
    fn discovery_omits_only_the_catalog_override() {
        for profile in [ConfigProfile::Agents, ConfigProfile::Legacy] {
            let discovery = configuration_for(None, profile).unwrap();
            let inference = configuration_for(Some(Path::new("private-models.json")), profile).unwrap();
            let line = "model_catalog_json = \"private-models.json\"\n";
            assert!(!discovery.contains("model_catalog_json"));
            assert!(inference.contains(line));
            assert_eq!(inference.replace(line, ""), discovery);
            assert!(discovery.contains("api_key_model_discovery = false"));
        }
        assert!(serde_json::from_str::<ConfigProfile>(r#""unknown""#).is_err());
    }

    #[test]
    fn chat_wire_hints_do_not_enable_tools_or_change_team_output() {
        let mut model = models::Model { id: "gpt-6.3-astra".into(),
            reasoning_efforts: vec!["low".into(),"xhigh".into(),"max".into(),"ultra".into()],
            ..test_model() };
        let mut expected = model_catalog(&model).unwrap();
        let chat = chat_model_catalog(&model).unwrap();
        assert_eq!(expected["models"][0]["use_responses_lite"], false);
        expected["models"][0]["use_responses_lite"] = json!(true);
        expected["models"][0]["multi_agent_reasoning_effort"] = json!("xhigh");
        assert_eq!(chat, expected);
        model.id = "gpt-6-sol".into();
        let other = chat_model_catalog(&model).unwrap();
        assert!(other["models"][0]["multi_agent_reasoning_effort"].is_null());
        model.id = "future-model".into();
        assert_eq!(chat_model_catalog(&model).unwrap(), model_catalog(&model).unwrap());
    }

    #[test]
    fn dynamic_catalog_changes_only_labels_and_supported_reasoning() {
        let page = json!({"data":[{
            "model":"future-model", "displayName":"A future model", "isDefault":true, "hidden":false,
            "supportedReasoningEfforts":[{"reasoningEffort":"ultra","description":"untrusted"}],
            "defaultReasoningEffort":"ultra", "inputModalities":["text","image"],
            "base_instructions":"untrusted", "shell_type":"shell", "tool_mode":"untrusted",
            "experimental_supported_tools":["untrusted"], "supports_parallel_tool_calls":true
        }]});
        let (rows, _) = models::parse_page(&page).unwrap();
        let dynamic = model_catalog(&rows[0]).unwrap();
        let mut expected = model_catalog(&test_model()).unwrap();
        let info = &mut expected["models"][0];
        info["slug"] = json!("future-model");
        info["display_name"] = json!("A future model");
        info["default_reasoning_level"] = json!("ultra");
        info["supported_reasoning_levels"] = json!([{"effort":"ultra","description":"ultra"}]);
        assert_eq!(dynamic, expected);
        let no_levels = models::Model { reasoning_efforts: vec![], default_reasoning_effort: None, ..test_model() };
        let plain = model_catalog(&no_levels).unwrap();
        assert_eq!(plain["models"][0]["supported_reasoning_levels"], json!([]));
        assert_eq!(plain["models"][0]["default_reasoning_level"], Value::Null);
    }
}
