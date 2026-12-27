//! Read-only, in-memory mounts. Neither endpoint takes a native path or fetches a URL.
use crate::{path_policy::ensure_trusted_caller, secure_random::random_bytes};
use serde::Deserialize;
use std::{collections::HashMap, ops::Range, sync::Mutex};
use tauri::{
    http::{header, Request, Response, StatusCode},
    ipc::{InvokeBody, Request as IpcRequest},
    Manager, Runtime, UriSchemeContext, Webview,
};

const MAX_BYTES: usize = 64 * 1024 * 1024;
const MAX_INDEX: usize = 1024 * 1024;
const MAX_FILES: usize = 2048;
const MAGIC: &[u8; 8] = b"ACWEB01\n";
const BAD_PACKAGE: &str = "无效的离线网页资源包";

// Sandboxed documents cannot inherit the canvas stylesheet. Bundle only
// static application code and CSS, with no IPC or access to the page source.
#[cfg(any(windows, target_os = "macos"))]
pub(crate) fn scrollbar_plugin<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    let css = include_str!("../../src/styles/ui-kit-scrollbar.css");
    let install = include_str!("web_preview_scrollbars.js");
    let style = serde_json::to_string(css).expect("serialize built-in scrollbar CSS");
    tauri::plugin::Builder::new("web-preview-scrollbars")
        .js_init_script_on_all_frames(format!("({install})({style});"))
        .build()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Item {
    path: String,
    bytes: usize,
}

struct Bundle {
    bytes: Vec<u8>,
    files: HashMap<String, (Range<usize>, &'static str)>,
}

struct Session {
    id: String,
    bundle: Bundle,
}

static SESSIONS: Mutex<Vec<Session>> = Mutex::new(Vec::new());

fn content_type(path: &str) -> Option<&'static str> {
    if path.is_empty()
        || path.len() > 480
        || path.contains(['\\', ':', '#', '?', '%', '<', '>', '"', '|', '*'])
        || path.chars().any(char::is_control)
    {
        return None;
    }
    let lower = path.to_lowercase();
    for part in lower.split('/') {
        if part.is_empty()
            || part.starts_with('.')
            || part.ends_with('.')
            || part.trim() != part
            || matches!(
                part,
                "node_modules"
                    | "bower_components"
                    | "vendor-private"
                    | "agent-private"
                    | "plugin-private"
                    | "secrets"
                    | "blender-private"
                    | "package.json"
                    | "package-lock.json"
                    | "tsconfig.json"
                    | "composer.json"
            )
            || part.split(['.', '_', '-']).any(|p| {
                matches!(
                    p,
                    "secret"
                        | "secrets"
                        | "credentials"
                        | "private"
                        | "key"
                        | "apikey"
                        | "password"
                        | "token"
                        | "tokens"
                        | "env"
                )
            })
        {
            return None;
        }
    }
    Some(match lower.rsplit_once('.')?.1 {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "otf" => "font/otf",
        "ttf" => "font/ttf",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "mp3" => "audio/mpeg",
        "ogg" => "audio/ogg",
        "wav" => "audio/wav",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "vtt" => "text/vtt",
        "glb" => "model/gltf-binary",
        _ => return None,
    })
}

fn parse_bundle(bytes: &[u8]) -> Result<Bundle, &'static str> {
    if bytes.len() < 12 || bytes.len() > MAX_BYTES || !bytes.starts_with(MAGIC) {
        return Err(BAD_PACKAGE);
    }
    let length = u32::from_le_bytes(bytes[8..12].try_into().map_err(|_| BAD_PACKAGE)?) as usize;
    if length > MAX_INDEX || length > bytes.len() - 12 {
        return Err(BAD_PACKAGE);
    }
    let mut offset = 12 + length;
    let items: Vec<Item> = serde_json::from_slice(&bytes[12..offset]).map_err(|_| BAD_PACKAGE)?;
    if items.is_empty() || items.len() > MAX_FILES {
        return Err(BAD_PACKAGE);
    }
    let mut files = HashMap::new();
    let mut paths = std::collections::HashSet::new();
    for item in items {
        let mime = content_type(&item.path).ok_or(BAD_PACKAGE)?;
        let end = offset.checked_add(item.bytes).ok_or(BAD_PACKAGE)?;
        if end > bytes.len()
            || !paths.insert(item.path.to_lowercase())
            || (item.path == "index.html" && item.bytes == 0)
        {
            return Err(BAD_PACKAGE);
        }
        files.insert(item.path, (offset..end, mime));
        offset = end;
    }
    if offset != bytes.len() || !files.contains_key("index.html") {
        return Err(BAD_PACKAGE);
    }
    Ok(Bundle {
        bytes: bytes.to_vec(),
        files,
    })
}

pub fn clear() {
    if let Ok(mut sessions) = SESSIONS.lock() {
        sessions.clear();
    }
}

fn mount(bytes: &[u8]) -> Result<String, &'static str> {
    let mut sessions = SESSIONS.lock().map_err(|_| BAD_PACKAGE)?;
    if sessions.len() >= 8
        || sessions.iter().map(|s| s.bundle.bytes.len()).sum::<usize>() + bytes.len()
            > 2 * MAX_BYTES
    {
        return Err("请先关闭其他离线网页");
    }
    let bundle = parse_bundle(bytes)?;
    let id: String = random_bytes::<24>()
        .map_err(|_| BAD_PACKAGE)?
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    sessions.push(Session {
        id: id.clone(),
        bundle,
    });
    Ok(id)
}

fn release(id: &str) -> Result<String, &'static str> {
    if id.len() != 48 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(BAD_PACKAGE);
    }
    SESSIONS
        .lock()
        .map_err(|_| BAD_PACKAGE)?
        .retain(|s| s.id != id);
    Ok(String::new())
}

#[tauri::command]
pub async fn web_preview_session(
    webview: Webview,
    request: IpcRequest<'_>,
) -> Result<String, String> {
    if webview.label() != "main" {
        return Err("网页预览仅主窗口可用".into());
    }
    ensure_trusted_caller(&webview)?;
    match request.body() {
        InvokeBody::Raw(bytes) if bytes.len() <= MAX_BYTES => mount(bytes),
        InvokeBody::Json(value) => match value.as_object() {
            Some(fields) if fields.len() == 1 => fields
                .get("close")
                .and_then(|id| id.as_str())
                .ok_or(BAD_PACKAGE)
                .and_then(release),
            _ => Err(BAD_PACKAGE),
        },
        _ => Err(BAD_PACKAGE),
    }
    .map_err(String::from)
}

// Decode only a single layer. Encoded separators may never change path components.
fn decode(value: &str) -> Option<String> {
    if value.len() > 3 * 480 {
        return None;
    }
    let mut result = Vec::with_capacity(value.len());
    let mut bytes = value.bytes();
    while let Some(byte) = bytes.next() {
        result.push(if byte == b'%' {
            let hi = (bytes.next()? as char).to_digit(16)?;
            let lo = (bytes.next()? as char).to_digit(16)?;
            let byte = (hi * 16 + lo) as u8;
            if byte == b'/' {
                return None;
            }
            byte
        } else {
            byte
        });
    }
    String::from_utf8(result).ok()
}

// A static build (e.g. Vite) may address its entry script as /assets/app.js. The
// protocol root is not a project root. Keep the resource in this nonce-prefixed
// mount, without changing the saved package, requesting a URL, or rewriting JS.
fn entry_response(bundle: &Bundle, bytes: &[u8]) -> Vec<u8> {
    if bytes.len() > MAX_INDEX || !bytes.contains(&b'/') {
        return bytes.to_vec();
    }
    let markup = bytes.to_ascii_lowercase();
    let mut out = Vec::new();
    let mut start = 0;
    let mut pos = 0;
    while let Some(next) = markup[pos..].iter().position(|b| *b == b'<') {
        pos += next + 1;
        if markup[pos..].starts_with(b"!--") {
            let Some(end) = markup[pos..].windows(3).position(|s| s == b"-->") else {
                break;
            };
            pos += end + 3;
            continue;
        }
        let name = pos;
        while markup.get(pos).is_some_and(u8::is_ascii_alphanumeric) {
            pos += 1;
        }
        let tag = &markup[name..pos];
        if tag.is_empty() {
            continue;
        }
        let resource = matches!(
            tag,
            b"script" | b"link" | b"img" | b"source" | b"audio" | b"video" | b"track"
        );
        while pos < bytes.len() && bytes[pos] != b'>' {
            if bytes[pos].is_ascii_whitespace() || bytes[pos] == b'/' {
                pos += 1;
                continue;
            }
            let key = pos;
            while pos < bytes.len()
                && !bytes[pos].is_ascii_whitespace()
                && !matches!(bytes[pos], b'>' | b'=')
            {
                pos += 1;
            }
            let attr = &markup[key..pos];
            while bytes.get(pos).is_some_and(u8::is_ascii_whitespace) {
                pos += 1;
            }
            if bytes.get(pos) != Some(&b'=') {
                continue;
            }
            pos += 1;
            while bytes.get(pos).is_some_and(u8::is_ascii_whitespace) {
                pos += 1;
            }
            let Some(&quote) = bytes.get(pos) else { break };
            if !matches!(quote, b'\'' | b'"') {
                while pos < bytes.len() && bytes[pos] != b'>' && !bytes[pos].is_ascii_whitespace() {
                    pos += 1;
                }
                continue;
            }
            pos += 1;
            let Some(end) = bytes[pos..].iter().position(|&b| b == quote) else {
                return bytes.to_vec();
            };
            if resource
                && matches!(attr, b"src" | b"href" | b"poster")
                && bytes[pos] == b'/'
                && end > 1
            {
                let path = bytes[pos + 1..pos + end]
                    .split(|&c| matches!(c, b'?' | b'#'))
                    .next()
                    .unwrap_or_default();
                if !path.starts_with(b"/")
                    && std::str::from_utf8(path)
                        .ok()
                        .and_then(decode)
                        .is_some_and(|file| bundle.files.contains_key(&file))
                {
                    out.extend_from_slice(&bytes[start..pos]);
                    out.push(b'.');
                    start = pos;
                }
            }
            pos += end + 1;
        }
        if pos == bytes.len() {
            break;
        }
        pos += 1;
        if matches!(tag, b"script" | b"style" | b"title" | b"textarea") {
            let close = [b"</".as_slice(), tag].concat();
            let Some(offset) = markup[pos..].windows(close.len() + 1).position(|s| {
                s.starts_with(&close)
                    && (s[close.len()].is_ascii_whitespace()
                        || matches!(s[close.len()], b'>' | b'/'))
            }) else {
                break;
            };
            pos += offset + close.len();
        }
    }
    out.extend_from_slice(&bytes[start..]);
    out
}

fn serve(label: &str, request: &Request<Vec<u8>>) -> Option<Response<Vec<u8>>> {
    if label != "main" || request.method() != "GET" {
        return None;
    }
    let (id, name) = request.uri().path().strip_prefix('/')?.split_once('/')?;
    let name = decode(name)?;
    let (body, mime) = {
        let sessions = SESSIONS.lock().ok()?;
        let session = sessions.iter().find(|s| s.id == id)?;
        let (range, mime) = session.bundle.files.get(&name)?;
        let bytes = &session.bundle.bytes[range.clone()];
        let body = if name == "index.html" {
            entry_response(&session.bundle, bytes)
        } else {
            bytes.to_vec()
        };
        (body, *mime)
    };
    // An opaque origin can load only the current mount. No host API, forms, nested frames or workers.
    let base = format!("http://canvas-preview.localhost/{id}/ canvas-preview://localhost/{id}/");
    let csp = format!(
        "sandbox allow-scripts; default-src 'none'; base-uri 'none'; form-action 'none'; \
        frame-src 'none'; worker-src 'none'; object-src 'none'; script-src 'unsafe-inline' {base}; \
        style-src 'unsafe-inline' {base}; connect-src {base}; img-src data: blob: {base}; \
        font-src data: {base}; media-src blob: {base}"
    );
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "null")
        .header("X-Content-Type-Options", "nosniff")
        .header("Referrer-Policy", "no-referrer")
        .header("Content-Security-Policy", csp)
        .body(body)
        .ok()
}

pub fn handle_protocol<R: Runtime>(
    context: UriSchemeContext<'_, R>,
    request: Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let label = context.webview_label();
    let local = label == "main"
        && context
            .app_handle()
            .get_webview_window(label)
            .is_some_and(|view| ensure_trusted_caller(view.as_ref()).is_ok());
    if local {
        if let Some(reply) = serve(label, &request) {
            return reply;
        }
    }
    Response::builder()
        .status(StatusCode::NOT_FOUND)
        .header(header::CACHE_CONTROL, "no-store")
        .body(Vec::new())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pack(items: &[(&str, usize)], payload: &[u8]) -> Vec<u8> {
        let index = serde_json::to_vec(
            &items
                .iter()
                .map(|(path, bytes)| serde_json::json!({ "path": path, "bytes": bytes }))
                .collect::<Vec<_>>(),
        )
        .unwrap();
        [
            MAGIC.as_slice(),
            &(index.len() as u32).to_le_bytes(),
            &index,
            payload,
        ]
        .concat()
    }

    fn get(id: &str, name: &str) -> Request<Vec<u8>> {
        Request::builder()
            .uri(format!("/{id}/{name}"))
            .body(vec![])
            .unwrap()
    }

    #[test]
    fn rejects_truncated_extended_ambiguous_and_private_files() {
        let good = pack(&[("index.html", 1)], b"a");
        assert!(parse_bundle(&good).is_ok());
        for i in 0..good.len() {
            assert!(parse_bundle(&good[..i]).is_err());
        }
        for path in [
            "../x.js",
            "a/../x.js",
            ".",
            "a\\x.js",
            "a//q.js",
            "/file.png",
            "f:/index.html",
            "src/%2e%2e/a.css",
            "x.js?",
            "x.exe",
            ".git/x.js",
            "env.json",
            "secret.json",
            "my-api-key.json",
            ".env",
            "plugin-private/x.js",
            "private/a.js",
            "node_modules/a.js",
            "secret/key.json",
            "INDEX.HTML",
            "index.html",
            " folder /x.js",
            "x.js\0.js",
        ] {
            assert!(
                parse_bundle(&pack(&[("index.html", 1), (path, 1)], b"ab")).is_err(),
                "{path}"
            );
        }
        for bad in [
            pack(&[("x.html", 1)], b"a"),
            pack(&[("index.html", 0)], b""),
            pack(&[("index.html", 5)], b"a"),
            pack(&[("index.html", 1)], b"ab"),
            pack(&[("index.html", usize::MAX)], b"a"),
            pack(&vec![("index.html", 1); MAX_FILES + 1], b"a"),
            [MAGIC.as_slice(), &u32::MAX.to_le_bytes()].concat(),
        ] {
            assert!(parse_bundle(&bad).is_err());
        }
    }

    #[test]
    fn serves_root_relative_entry_assets_without_broadening_the_mount() {
        let html = r#"<!doctype html><!-- <img src="/style.css"> -->
<LINK rel="stylesheet" href='/style.css?v=3'>
<script type="module" crossorigin src = "/assets/index.js"></script>
<script>const html='<img src="/style.css">';</script>
<img data-src="/style.css" src="//assets/index.js">
<img alt='> test' src="/missing.png"><img src="/../style.css">
<img src="/%E8%BD%A6.png"><a href="https://example.com">link</a>"#;
        let raw = pack(
            &[
                ("index.html", html.len()),
                ("style.css", 1),
                ("assets/index.js", 1),
                ("车.png", 1),
            ],
            &[html.as_bytes(), b"abc"].concat(),
        );
        let id = mount(&raw).unwrap();
        let expected = html
            .replace("href='/style.css", "href='./style.css")
            .replace("src = \"/assets/index.js", "src = \"./assets/index.js")
            .replace("src=\"/%E8", "src=\"./%E8");
        let first = serve("main", &get(&id, "index.html")).unwrap();
        assert_eq!(std::str::from_utf8(first.body()).unwrap(), expected);
        assert_eq!(
            serve("main", &get(&id, "index.html")).unwrap().body(),
            first.body()
        );
        assert_eq!(
            serve("main", &get(&id, "assets/index.js")).unwrap().body(),
            b"b"
        );
        assert!(serve("main", &get(&id, "missing.png")).is_none());
        assert!(serve("main", &get("assets", "index.js")).is_none());
        release(&id).unwrap();
    }

    #[test]
    fn read_only_scoped_mounts_release_without_affecting_other_nodes() {
        let id = mount(&pack(&[("index.html", 1), ("图/车+1.js", 2)], b"abc")).unwrap();
        let second = mount(&pack(&[("index.html", 1)], b"d")).unwrap();
        assert_ne!(id, second);
        assert_eq!(id.len(), 48);
        let path = "%E5%9B%BE/%E8%BD%A6+1.js?v=2";
        let reply = serve("main", &get(&id, path)).unwrap();
        assert_eq!(reply.body(), b"bc");
        assert_eq!(reply.headers()["Cache-Control"], "no-store");
        assert_eq!(reply.headers()["Access-Control-Allow-Origin"], "null");
        assert_eq!(reply.headers()["X-Content-Type-Options"], "nosniff");
        assert_eq!(
            reply.headers()["Content-Type"],
            "text/javascript; charset=utf-8"
        );
        let csp = reply.headers()["Content-Security-Policy"].to_str().unwrap();
        for expected in [
            "sandbox allow-scripts",
            "default-src 'none'",
            "frame-src 'none'",
            "worker-src 'none'",
            "form-action 'none'",
            "base-uri 'none'",
            &id,
        ] {
            assert!(csp.contains(expected));
        }
        assert!(!csp.contains("allow-same-origin"));
        assert!(serve("chat-assistant", &get(&id, path)).is_none());
        assert!(serve("main", &get(&second, path)).is_none());
        for path in [
            "%E5%9B%BE%2F%E8%BD%A6+1.js",
            "%2e%2e/index.html",
            "x%",
            "x%xy",
            "%ff",
            "unknown.html",
        ] {
            assert!(serve("main", &get(&id, path)).is_none());
        }
        let mut post = get(&id, "index.html");
        *post.method_mut() = tauri::http::Method::POST;
        assert!(serve("main", &post).is_none());
        assert!(release("../../").is_err());
        release(&id).unwrap();
        assert!(serve("main", &get(&id, "index.html")).is_none());
        assert_eq!(
            serve("main", &get(&second, "index.html")).unwrap().body(),
            b"d"
        );
        release(&second).unwrap();
    }
}
