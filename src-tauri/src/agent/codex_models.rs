//! Project the registered Codex process's model/list response onto the small
//! set of fields the text-only executor needs. No tool or provider metadata.
use serde::Serialize;
use serde_json::Value;
use std::collections::HashSet;

const INVALID: &str = "CODEX_MODEL_CATALOG_INVALID";
const MAX_EFFORTS: usize = 32;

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
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b))
}

pub fn valid_effort(value: &str) -> bool {
    value.len() <= 32
        && value.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && value.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"_-".contains(&b))
}

impl Model {
    pub(super) fn validate(&self) -> Result<(), String> {
        let mut seen = HashSet::new();
        if !valid_model_id(&self.id)
            || self.name.trim().is_empty()
            || self.name.chars().count() > 128
            || self.name.chars().any(|c| c.is_control() || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
            || self.reasoning_efforts.len() > MAX_EFFORTS
            || self.reasoning_efforts.iter().any(|e| !valid_effort(e) || !seen.insert(e))
            || self.default_reasoning_effort.as_ref().is_some_and(|e| !self.reasoning_efforts.contains(e))
        {
            return Err(INVALID.into());
        }
        Ok(())
    }

    pub fn resolve_effort(&self, requested: Option<&str>) -> Result<Option<String>, String> {
        match requested {
            None => Ok(self.default_reasoning_effort.clone()),
            Some(value) if self.reasoning_efforts.iter().any(|effort| effort == value) => Ok(Some(value.to_owned())),
            Some(_) => Err("CODEX_EFFORT_UNSUPPORTED".into()),
        }
    }
}

pub fn select<'a>(models: &'a [Model], id: &str) -> Result<&'a Model, String> {
    models.iter().find(|model| model.id == id).ok_or_else(|| "CODEX_MODEL_UNSUPPORTED".into())
}

fn parse_model(row: &Value) -> Result<Option<Model>, String> {
    if row["hidden"].as_bool().ok_or(INVALID)? { return Ok(None); }
    let inputs = row["inputModalities"].as_array().ok_or(INVALID)?;
    if inputs.iter().any(|input| !input.is_string()) { return Err(INVALID.into()); }
    if !inputs.iter().any(|input| input == "text") { return Ok(None); }

    let options = row["supportedReasoningEfforts"].as_array().ok_or(INVALID)?;
    if options.len() > MAX_EFFORTS { return Err(INVALID.into()); }
    let efforts = options.iter().map(|option| {
        option["reasoningEffort"].as_str().map(str::to_owned).ok_or(INVALID)
    }).collect::<Result<Vec<_>, _>>()?;
    let default = match &row["defaultReasoningEffort"] {
        Value::Null => None,
        Value::String(value) if valid_effort(value) => Some(value.clone()),
        _ => return Err(INVALID.into()),
    };
    let model = Model {
        // The wire model name, not the catalog entry's UI id, is used by turn/start.
        id: row["model"].as_str().ok_or(INVALID)?.to_owned(),
        name: row["displayName"].as_str().ok_or(INVALID)?.to_owned(),
        is_default: row["isDefault"].as_bool().ok_or(INVALID)?,
        // Some clients report an internal default even without selectable levels.
        default_reasoning_effort: if efforts.is_empty() { None } else { default },
        reasoning_efforts: efforts,
    };
    model.validate()?;
    Ok(Some(model))
}

pub fn parse_page(value: &Value) -> Result<(Vec<Model>, Option<String>), String> {
    let rows = value["data"].as_array().ok_or(INVALID)?;
    let next = match &value["nextCursor"] {
        Value::Null => None,
        Value::String(cursor) if !cursor.trim().is_empty() && cursor.len() <= 1024
            && !cursor.chars().any(char::is_control) => Some(cursor.clone()),
        _ => return Err(INVALID.into()),
    };
    let mut models = Vec::new();
    let mut seen = HashSet::new();
    for row in rows {
        if let Some(model) = parse_model(row)? {
            if !seen.insert(model.id.clone()) { return Err(INVALID.into()); }
            models.push(model);
        }
    }
    // A page may consist entirely of hidden or non-text rows. The protocol
    // checks the fully paginated catalog for emptiness and cross-page duplicates.
    Ok((models, next))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn row() -> Value {
        json!({
            "id":"different-ui-id", "model":"gpt-6.3-astra", "displayName":"GPT-6.3-Astra",
            "isDefault":true, "hidden":false, "inputModalities":["text", "image", "audio"],
            "defaultReasoningEffort":"low",
            "supportedReasoningEfforts": (["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]
                .map(|effort| json!({"reasoningEffort": effort, "description": "untrusted"}))),
            "tools":["shell"], "base_instructions":"untrusted", "modelProvider":"untrusted"
        })
    }

    #[test]
    fn projects_visible_text_models_and_preserves_order_defaults_and_cursor() {
        let mut hidden = row();
        hidden["hidden"] = json!(true);
        let mut non_text = row();
        non_text["inputModalities"] = json!(["audio"]);
        let page = json!({"data":[hidden, non_text, row()], "nextCursor":"page+/=2"});
        let (models, cursor) = parse_page(&page).unwrap();
        assert_eq!(cursor.as_deref(), Some("page+/=2"));
        assert_eq!(serde_json::to_value(&models).unwrap(), json!([{
            "id":"gpt-6.3-astra", "name":"GPT-6.3-Astra", "isDefault":true,
            "defaultReasoningEffort":"low",
            "reasoningEfforts":["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]
        }]));
        let model = select(&models, "gpt-6.3-astra").unwrap();
        assert_eq!(model.resolve_effort(None).unwrap().as_deref(), Some("low"));
        assert_eq!(model.resolve_effort(Some("persistent")).unwrap().as_deref(), Some("persistent"));
        assert_eq!(model.resolve_effort(Some("other")).unwrap_err(), "CODEX_EFFORT_UNSUPPORTED");
        assert!(select(&models, "different-ui-id").is_err());
    }

    #[test]
    fn no_levels_means_no_effort_override() {
        for default in [Value::Null, json!("medium")] {
            let mut item = row();
            item["supportedReasoningEfforts"] = json!([]);
            item["defaultReasoningEffort"] = default;
            let (models, cursor) = parse_page(&json!({"data":[item],"nextCursor":null})).unwrap();
            assert!(cursor.is_none());
            assert_eq!(models[0].resolve_effort(None).unwrap(), None);
            assert!(!serde_json::to_value(&models[0]).unwrap().as_object().unwrap().contains_key("defaultReasoningEffort"));
            assert!(models[0].resolve_effort(Some("medium")).is_err());
        }
    }

    #[test]
    fn rejects_ambiguous_or_malformed_catalog_entries() {
        for value in [json!({}), json!({"data":null}), json!({"data":[row(), row()]}),
            json!({"data":[],"nextCursor":" "}), json!({"data":[],"nextCursor":42})] {
            assert_eq!(parse_page(&value).unwrap_err(), INVALID);
        }
        for (key, bad) in [
            ("model", json!("a/b")), ("model", json!("")), ("model", json!("x".repeat(129))),
            ("displayName", json!("test\nname")), ("displayName", json!(" ")),
            ("hidden", json!("false")), ("inputModalities", json!(["text",false])),
            ("isDefault", json!(1)), ("defaultReasoningEffort", json!("unlisted")),
            ("supportedReasoningEfforts", json!([{"reasoningEffort":"low"},{"reasoningEffort":"low"}])),
            ("supportedReasoningEfforts", json!(["low"])),
        ] {
            let mut item = row();
            item[key] = bad;
            assert_eq!(parse_page(&json!({"data":[item]})).unwrap_err(), INVALID, "{key}");
        }
        for bad in ["", "123", "High", " bad", "high/low", "档位", &"x".repeat(33)] {
            let mut item = row();
            item["supportedReasoningEfforts"][1]["reasoningEffort"] = json!(bad);
            assert_eq!(parse_page(&json!({"data":[item]})).unwrap_err(), INVALID, "{bad}");
        }
    }
}
