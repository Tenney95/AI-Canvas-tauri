//! 新调用传原始二进制和固定元数据。旧调用保留 JSON 数组，不改变任何项目根授权。
use super::{media_format, ERROR};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use tauri::http::HeaderMap;
use tauri::ipc::{InvokeBody, InvokeResponseBody, Response};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Metadata {
    project_id: String,
    mime_type: String,
}

const META: &str = "x-aic-media-meta";

pub(super) fn input(
    body: &InvokeBody,
    headers: &HeaderMap,
) -> Result<(String, String, Vec<u8>), String> {
    let mut fields = headers.get_all(META).iter();
    let header = fields.next();
    if fields.next().is_some() {
        return Err(ERROR.into());
    }
    match (body, header) {
        (InvokeBody::Raw(bytes), Some(value)) if value.as_bytes().len() <= 8192 => {
            let json = STANDARD.decode(value.as_bytes()).map_err(|_| ERROR)?;
            let meta: Metadata = serde_json::from_slice(&json).map_err(|_| ERROR)?;
            let (_, limit) = media_format(&meta.mime_type).ok_or(ERROR)?;
            if bytes.is_empty() || bytes.len() as u64 > limit {
                return Err(ERROR.into());
            }
            Ok((meta.project_id, meta.mime_type, bytes.clone()))
        }
        (InvokeBody::Json(json), None) => {
            let project = json["projectId"].as_str().ok_or(ERROR)?;
            let mime = json["mimeType"].as_str().ok_or(ERROR)?;
            let (_, limit) = media_format(mime).ok_or(ERROR)?;
            let data = json["data"].as_array().ok_or(ERROR)?;
            if data.is_empty() || data.len() as u64 > limit {
                return Err(ERROR.into());
            }
            let bytes = data
                .iter()
                .map(|v| v.as_u64().and_then(|n| u8::try_from(n).ok()).ok_or(ERROR))
                .collect::<Result<Vec<_>, _>>()?;
            Ok((project.to_owned(), mime.to_owned(), bytes))
        }
        _ => Err(ERROR.into()),
    }
}

pub(super) fn output(bytes: Vec<u8>, binary: bool) -> Result<Response, String> {
    let body = if binary {
        InvokeResponseBody::Raw(bytes)
    } else {
        InvokeResponseBody::Json(serde_json::to_string(&bytes).map_err(|_| ERROR)?)
    };
    Ok(Response::new(body))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn binary_and_legacy_inputs_are_equivalent_and_unambiguous() {
        let mut headers = HeaderMap::new();
        let meta = json!({"projectId":"画布","mimeType":"image/png"});
        let value: tauri::http::HeaderValue = STANDARD.encode(meta.to_string()).parse().unwrap();
        let legacy =
            InvokeBody::Json(json!({"projectId":"画布","mimeType":"image/png","data":[0,255]}));
        let raw = InvokeBody::Raw(vec![0, 255]);
        let expected = input(&legacy, &headers).unwrap();
        assert!(input(&raw, &headers).is_err());
        headers.insert(META, value.clone());
        assert_eq!(input(&raw, &headers).unwrap(), expected);
        assert!(input(&legacy, &headers).is_err());
        headers.append(META, value);
        assert!(input(&raw, &headers).is_err());
        let bad = json!({"projectId":"a","mimeType":"image/png","path":"a"});
        headers.insert(META, STANDARD.encode(bad.to_string()).parse().unwrap());
        assert!(input(&raw, &headers).is_err());
    }
}
