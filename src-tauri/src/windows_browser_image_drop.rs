//! Windows-only bounded image import. Never forwards native HTML to the WebView.
use base64::Engine;
use serde::Serialize;
use std::{
    io::{Cursor, Write},
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Listener, Manager};
use url::Url;
use wry::{BrowserImageData, BrowserImageDrop};

const MAX_BYTES: usize = 12 << 20;
const OFFER: &str = "canvas-browser-image-offer";
const ACCEPT: &str = "canvas-browser-image-accept";
const RESULT: &str = "canvas-browser-image-result";
#[derive(Clone, Serialize)]
struct Offer {
    id: String,
    x: i32,
    y: i32,
}
#[derive(Clone, Serialize)]
struct ResultNotice {
    id: String,
    image: Option<String>,
    error: Option<DropFailure>,
}

// This enum is the only failure information the renderer receives. Keep
// URLs, HTTP headers, image data details and connection errors private.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum DropFailure {
    Busy,
    NoImage,
    UnsupportedSource,
    UnsafeDestination,
    Redirect,
    Download,
    InvalidImage,
    TooLarge,
}
struct Pending {
    id: String,
    data: BrowserImageData,
    when: Instant,
}

pub(super) fn create(
    app: &tauri::App,
    create: impl FnOnce() -> tauri::Result<tauri::WebviewWindow>,
) -> tauri::Result<()> {
    let app_handle = app.handle().clone();
    let pending = Arc::new(Mutex::new(None::<Pending>));
    let offer_pending = pending.clone();
    let accept_app = app_handle.clone();
    let worker = Arc::new(tokio::sync::Semaphore::new(1));
    app_handle.listen(ACCEPT, move |event| {
        let Ok(id) = serde_json::from_str::<String>(event.payload()) else {
            return;
        };
        let entry = pending.lock().ok().and_then(|mut p| {
            if !p
                .as_ref()
                .is_some_and(|v| v.id == id && v.when.elapsed() < Duration::from_secs(2))
            {
                return None;
            }
            p.take()
        });
        let Some(entry) = entry else { return };
        if !accept_app
            .get_webview("main")
            .and_then(|view| view.url().ok())
            .is_some_and(|url| is_main_origin(url.origin().ascii_serialization().as_str()))
        {
            return;
        }
        let handle = accept_app.clone();
        let Ok(permit) = worker.clone().try_acquire_owned() else {
            send_main(
                &handle,
                RESULT,
                ResultNotice {
                    id,
                    image: None,
                    error: Some(DropFailure::Busy),
                },
            );
            return;
        };
        tauri::async_runtime::spawn(async move {
            let _permit = permit;
            let (image, error) = match receive(entry.data).await {
                Ok(image) => (Some(image), None),
                Err(error) => (None, Some(error)),
            };
            send_main(&handle, RESULT, ResultNotice { id, image, error });
        });
    });
    let main = wry::with_browser_image_drop_handler(
        move |drop| offer(&app_handle, offer_pending.clone(), drop),
        create,
    )?;
    debug_assert_eq!(main.label(), "main");
    Ok(())
}

// Tauri's event target is listener-declared. Directly address the actual main
// WebView instead so other windows cannot subscribe to the nonce or pixels.
fn is_main_origin(origin: &str) -> bool {
    matches!(origin, "http://tauri.localhost" | "https://tauri.localhost")
        || cfg!(debug_assertions) && origin == "http://localhost:1420"
}

fn send_main(app: &AppHandle, event: &'static str, value: impl Serialize) {
    let Some(view) = app.get_webview("main") else {
        return;
    };
    let Ok(detail) = serde_json::to_string(&value) else {
        return;
    };
    // event is a private constant and detail contains only trusted coordinates,
    // random nonce and canonical base64 PNG; no user-provided source strings.
    // Confirm the document at execution time, not just the container label;
    // navigation between Rust dispatch and WebView execution must not forward pixels.
    let allow_dev = cfg!(debug_assertions);
    let _ = view.eval(format!(
        "if(location.origin==='http://tauri.localhost'||location.origin==='https://tauri.localhost'||({allow_dev}&&location.origin==='http://localhost:1420')){{window.dispatchEvent(new CustomEvent('{event}',{{detail:{detail}}}));}}"
    ));
}

fn offer(app: &AppHandle, pending: Arc<Mutex<Option<Pending>>>, drop: BrowserImageDrop) {
    use windows::Win32::Security::Cryptography::{
        BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG,
    };
    let mut bytes = [0u8; 16];
    if !unsafe { BCryptGenRandom(None, &mut bytes, BCRYPT_USE_SYSTEM_PREFERRED_RNG) }.is_ok() {
        return;
    }
    let id = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes);
    let (x, y) = drop.position;
    {
        let Ok(mut p) = pending.lock() else { return };
        *p = Some(Pending {
            id: id.clone(),
            data: drop.data,
            when: Instant::now(),
        });
    }
    send_main(
        app,
        OFFER,
        Offer {
            id: id.clone(),
            x,
            y,
        },
    );
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(2)).await;
        if let Ok(mut value) = pending.lock() {
            if value.as_ref().is_some_and(|v| v.id == id) {
                value.take();
            }
        }
    });
}

async fn receive(data: BrowserImageData) -> Result<String, DropFailure> {
    let (bytes, mime) = match data {
        BrowserImageData::Raster(bytes) => (bytes, None),
        BrowserImageData::Html(html) => {
            let source = image_src(&html).ok_or(DropFailure::NoImage)?;
            if let Some(payload) = source.strip_prefix("data:") {
                let (kind, value) = payload
                    .split_once(";base64,")
                    .ok_or(DropFailure::InvalidImage)?;
                let mime = trusted_mime(kind).ok_or(DropFailure::InvalidImage)?;
                if value.len() > MAX_BYTES.div_ceil(3) * 4 {
                    return Err(DropFailure::TooLarge);
                }
                (
                    base64::engine::general_purpose::STANDARD
                        .decode(value)
                        .map_err(|_| DropFailure::InvalidImage)?,
                    Some(mime),
                )
            } else {
                let (bytes, mime) =
                    download(Url::parse(&source).map_err(|_| DropFailure::UnsupportedSource)?)
                        .await?;
                (bytes, Some(mime))
            }
        }
    };
    tauri::async_runtime::spawn_blocking(move || raster_data(bytes, mime))
        .await
        .map_err(|_| DropFailure::InvalidImage)?
}

// CF_HTML offsets are byte offsets, not character counts. Slice first so
// padding or producer-private bytes after the fragment cannot invalidate UTF-8.
fn clipboard_html_fragment(bytes: &[u8]) -> Option<&[u8]> {
    let bytes = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes);
    if !bytes.starts_with(b"Version:") {
        return Some(bytes.split(|&byte| byte == 0).next()?);
    }
    let header_end = bytes.iter().take(1024).position(|&byte| byte == b'<')?;
    let header = std::str::from_utf8(&bytes[..header_end]).ok()?;
    let offset = |name| {
        let mut values = header.lines().filter_map(|line| line.strip_prefix(name));
        let first = values.next()?;
        if values.next().is_some()
            || first.len() > 12
            || !first.bytes().all(|byte| byte.is_ascii_digit())
        {
            return None;
        }
        first.parse::<usize>().ok()
    };
    match (offset("StartFragment:"), offset("EndFragment:")) {
        (Some(start), Some(end)) if start >= header_end && start < end => bytes.get(start..end),
        // Some producers omit numeric offsets; use the actual HTML and let
        // explicit StartFragment markers (if present) handle the slice.
        (None, None) => bytes.get(header_end..)?.split(|&byte| byte == 0).next(),
        _ => None,
    }
}

// Inspect one simple browser IMG src in the fragment, never render HTML or use links.
fn image_src(bytes: &[u8]) -> Option<String> {
    let html = std::str::from_utf8(clipboard_html_fragment(bytes)?).ok()?;
    let fragment = if let Some((_, rest)) = html.split_once("<!--StartFragment-->") {
        rest.split_once("<!--EndFragment-->")?.0
    } else {
        html
    };
    let mut rest = fragment;
    let mut found = None;
    let mut images = 0;
    while let Some((_, after)) = rest.split_once('<') {
        if let Some(comment) = after.strip_prefix("!--") {
            rest = comment.split_once("-->")?.1;
            continue;
        }
        let mut quote = None;
        let end = after
            .bytes()
            .enumerate()
            .find_map(|(i, ch)| match (quote, ch) {
                (Some(open), close) if open == close => {
                    quote = None;
                    None
                }
                (None, q @ (b'\'' | b'"')) => {
                    quote = Some(q);
                    None
                }
                (None, b'>') => Some(i),
                _ => None,
            })?;
        let (tag, next) = after.split_at(end);
        rest = &next[1..];
        let name_end = tag
            .find(|c: char| c.is_ascii_whitespace() || c == '/')
            .unwrap_or(tag.len());
        let name = &tag[..name_end];
        if matches!(
            name.to_ascii_lowercase().as_str(),
            "script" | "style" | "textarea" | "template" | "iframe" | "svg" | "title"
        ) {
            return None;
        }
        if !name.eq_ignore_ascii_case("img") {
            continue;
        }
        images += 1;
        if images != 1 {
            return None;
        }
        let mut attrs = tag[name_end..].trim();
        while !attrs.is_empty() && attrs != "/" {
            let stop = attrs
                .find(|c: char| c.is_ascii_whitespace() || c == '=')
                .unwrap_or(attrs.len());
            let name = &attrs[..stop];
            if name.is_empty()
                || !name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b':'))
            {
                return None;
            }
            attrs = attrs[stop..].trim_start();
            let Some(after) = attrs.strip_prefix('=') else {
                continue;
            };
            let value = after.trim_start();
            let quote = *value.as_bytes().first()?;
            if !matches!(quote, b'\'' | b'"') {
                return None;
            }
            let closing = value.as_bytes()[1..].iter().position(|b| *b == quote)? + 1;
            if name.eq_ignore_ascii_case("src") {
                if found.is_some() {
                    return None;
                }
                let src = &value[1..closing];
                if src.chars().any(char::is_control) {
                    return None;
                }
                found = Some(src.replace("&amp;", "&"));
            }
            attrs = value[closing + 1..].trim_start();
        }
    }
    found
}

fn trusted_mime(value: &str) -> Option<&'static str> {
    Some(match value {
        "image/png" => "image/png",
        "image/jpeg" => "image/jpeg",
        "image/webp" => "image/webp",
        "image/gif" => "image/gif",
        _ => return None,
    })
}

fn raster_data(bytes: Vec<u8>, announced: Option<&'static str>) -> Result<String, DropFailure> {
    if bytes.is_empty() {
        return Err(DropFailure::InvalidImage);
    }
    if bytes.len() > MAX_BYTES {
        return Err(DropFailure::TooLarge);
    }
    let format = image::guess_format(&bytes).map_err(|_| DropFailure::InvalidImage)?;
    let mime = trusted_mime(format.to_mime_type()).ok_or(DropFailure::InvalidImage)?;
    if announced.is_some_and(|v| v != mime) {
        return Err(DropFailure::InvalidImage);
    }
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(4096);
    limits.max_image_height = Some(4096);
    limits.max_alloc = Some(80 << 20);
    let mut reader = image::ImageReader::with_format(Cursor::new(&bytes), format);
    reader.limits(limits);
    let pixels = reader.decode().map_err(|cause| match cause {
        image::ImageError::Limits(_) => DropFailure::TooLarge,
        _ => DropFailure::InvalidImage,
    })?;
    // Return only decoded pixels in a bounded, static PNG. WebView must never
    // receive original multi-frame containers, EXIF, or non-image trailing bytes.
    let mut output = CappedPng(Vec::new());
    use image::{GenericImageView, ImageEncoder};
    let (width, height) = pixels.dimensions();
    let rgba = pixels.into_rgba8();
    image::codecs::png::PngEncoder::new(&mut output)
        .write_image(&rgba, width, height, image::ExtendedColorType::Rgba8)
        .map_err(|cause| match cause {
            image::ImageError::IoError(error)
                if error.kind() == std::io::ErrorKind::FileTooLarge =>
            {
                DropFailure::TooLarge
            }
            _ => DropFailure::InvalidImage,
        })?;
    Ok(format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(output.0)
    ))
}

struct CappedPng(Vec<u8>);
impl Write for CappedPng {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        if bytes.len() > MAX_BYTES.saturating_sub(self.0.len()) {
            return Err(std::io::Error::from(std::io::ErrorKind::FileTooLarge));
        }
        self.0.extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn allow_source(url: &Url) -> Option<&str> {
    let host = url.host_str()?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.fragment().is_some()
        || url.as_str().len() > 4096
    {
        return None;
    }
    if matches!(
        host,
        "img0.baidu.com"
            | "img1.baidu.com"
            | "img2.baidu.com"
            | "img3.baidu.com"
            | "tiebapic.baidu.com"
            | "imgsa.baidu.com"
            | "gimg2.baidu.com"
            | "imgsrc.baidu.com"
            | "ss0.bdstatic.com"
            | "ss1.bdstatic.com"
            | "ss2.bdstatic.com"
            | "img.baidu.com"
    ) || host
        .strip_suffix(".bdimg.com")
        .is_some_and(|s| !s.is_empty() && !s.contains('.'))
    {
        return Some(host);
    }
    None
}

fn public(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(a) => {
            let [x, y, z, _] = a.octets();
            x > 0
                && x < 224
                && !matches!(x, 10 | 127)
                && !(x == 100 && (64..128).contains(&y))
                && !(x == 169 && y == 254)
                && !(x == 172 && (16..32).contains(&y))
                && !(x == 192 && (y == 168 || y == 0 || (y == 88 && z == 99)))
                && !(x == 198 && (matches!(y, 18 | 19) || (y == 51 && z == 100)))
                && !(x == 203 && y == 0 && z == 113)
        }
        IpAddr::V6(a) => {
            let parts = a.segments();
            parts[0] & 0xe000 == 0x2000
                && parts[0] != 0x2002
                && !(parts[0] == 0x2001 && (parts[1] < 0x0200 || parts[1] == 0x0db8))
                && !(parts[0] == 0x3fff && parts[1] < 0x1000)
        }
    }
}

const GOOGLE_DOH: &str = "https://dns.google/resolve";
const GOOGLE_BOOTSTRAP: std::net::Ipv4Addr = std::net::Ipv4Addr::new(8, 8, 8, 8);
const DOH_MAX_BYTES: usize = 16 << 10;
const ADDR_LIMIT: usize = 16;
const CNAME_LIMIT: usize = 4;

// The public resolver is a fallback only for known synthetic DNS ranges,
// never for mixed results, local destinations, lookup errors or empty DNS.
fn needs_baidu_doh(addresses: &[SocketAddr]) -> Result<bool, DropFailure> {
    if addresses.is_empty() || addresses.len() > ADDR_LIMIT {
        return Err(DropFailure::UnsafeDestination);
    }
    if addresses.iter().all(|address| public(address.ip())) {
        return Ok(false);
    }
    if addresses.iter().all(|address| {
        matches!(address.ip(), IpAddr::V4(ip) if {
            let [a, b, _, _] = ip.octets();
            a == 198 && matches!(b, 18 | 19)
        })
    }) {
        return Ok(true);
    }
    Err(DropFailure::UnsafeDestination)
}

#[derive(serde::Deserialize)]
struct DohMessage {
    #[serde(rename = "Status")]
    status: u16,
    #[serde(rename = "TC")]
    truncated: bool,
    #[serde(rename = "Question")]
    question: Vec<DohQuestion>,
    #[serde(rename = "Answer", default)]
    answer: Vec<DohRecord>,
}

#[derive(serde::Deserialize)]
struct DohQuestion {
    name: String,
    #[serde(rename = "type")]
    kind: u16,
}

#[derive(serde::Deserialize)]
struct DohRecord {
    name: String,
    #[serde(rename = "type")]
    kind: u16,
    data: String,
}

fn dns_name(name: &str) -> Option<String> {
    let name = name.strip_suffix('.').unwrap_or(name);
    if name.len() > 253
        || !name.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-')
        })
    {
        return None;
    }
    Some(name.to_ascii_lowercase())
}

fn parse_baidu_doh(host: &str, bytes: &[u8]) -> Option<Vec<SocketAddr>> {
    if bytes.len() > DOH_MAX_BYTES {
        return None;
    }
    let reply: DohMessage = serde_json::from_slice(bytes).ok()?;
    let [question] = reply.question.as_slice() else {
        return None;
    };
    let mut owner = dns_name(host)?;
    if reply.status != 0
        || reply.truncated
        || question.kind != 1
        || dns_name(&question.name)? != owner
        || reply.answer.is_empty()
        || reply.answer.len() > ADDR_LIMIT + CNAME_LIMIT
    {
        return None;
    }
    let normalized = reply
        .answer
        .iter()
        .map(|record| dns_name(&record.name))
        .collect::<Option<Vec<_>>>()?;
    let mut seen = std::collections::HashSet::new();
    let mut consumed = 0;
    // Observed CDN answers contain CNAME(s) and a terminal record. Validate
    // the entire connected chain, not any unrelated address in the reply.
    for depth in 0..=CNAME_LIMIT {
        if !seen.insert(owner.clone()) {
            return None;
        }
        let relevant = reply
            .answer
            .iter()
            .zip(&normalized)
            .filter_map(|(record, name)| (*name == owner).then_some(record))
            .collect::<Vec<_>>();
        if relevant.is_empty() {
            return None;
        }
        consumed += relevant.len();
        if let [alias] = relevant.as_slice() {
            if alias.kind == 5 {
                if depth == CNAME_LIMIT {
                    return None;
                }
                owner = dns_name(&alias.data)?;
                continue;
            }
        }
        if relevant.len() > ADDR_LIMIT || consumed != reply.answer.len() {
            return None;
        }
        let mut addresses = Vec::with_capacity(relevant.len());
        for record in relevant {
            if record.kind != 1 {
                return None;
            }
            let ip = IpAddr::V4(record.data.parse::<std::net::Ipv4Addr>().ok()?);
            if !public(ip) {
                return None;
            }
            let address = SocketAddr::new(ip, 443);
            if !addresses.contains(&address) {
                addresses.push(address);
            }
        }
        return Some(addresses);
    }
    None
}

fn baidu_doh_request(host: &str) -> Result<Url, DropFailure> {
    let candidate =
        Url::parse(&format!("https://{host}/")).map_err(|_| DropFailure::UnsafeDestination)?;
    if allow_source(&candidate) != Some(host) {
        return Err(DropFailure::UnsafeDestination);
    }
    let mut url = Url::parse(GOOGLE_DOH).map_err(|_| DropFailure::Download)?;
    url.query_pairs_mut()
        .append_pair("name", host)
        .append_pair("type", "A")
        .append_pair("edns_client_subnet", "0.0.0.0/0");
    Ok(url)
}

async fn baidu_public_addresses(host: &str) -> Result<Vec<SocketAddr>, DropFailure> {
    let url = baidu_doh_request(host)?;
    let client = reqwest::Client::builder()
        .https_only(true)
        .no_proxy()
        .referer(false)
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .resolve(
            "dns.google",
            SocketAddr::new(IpAddr::V4(GOOGLE_BOOTSTRAP), 443),
        )
        .timeout(Duration::from_secs(3))
        .build()
        .map_err(|_| DropFailure::Download)?;
    let mut response = client
        .get(url)
        .send()
        .await
        .map_err(|_| DropFailure::Download)?;
    if !response.status().is_success()
        || response
            .content_length()
            .is_some_and(|n| n > DOH_MAX_BYTES as u64)
    {
        return Err(DropFailure::UnsafeDestination);
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .map(str::trim);
    if !matches!(
        content_type,
        Some("application/json" | "application/x-javascript")
    ) {
        return Err(DropFailure::UnsafeDestination);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| DropFailure::Download)? {
        if chunk.len() > DOH_MAX_BYTES.saturating_sub(bytes.len()) {
            return Err(DropFailure::UnsafeDestination);
        }
        bytes.extend_from_slice(&chunk);
    }
    parse_baidu_doh(host, &bytes).ok_or(DropFailure::UnsafeDestination)
}

async fn download(url: Url) -> Result<(Vec<u8>, &'static str), DropFailure> {
    let host = allow_source(&url).ok_or(DropFailure::UnsupportedSource)?;
    let addresses =
        tokio::time::timeout(Duration::from_secs(3), tokio::net::lookup_host((host, 443)))
            .await
            .map_err(|_| DropFailure::Download)?
            .map_err(|_| DropFailure::Download)?;
    let addresses: Vec<SocketAddr> = addresses.take(ADDR_LIMIT + 1).collect();
    let addresses = if needs_baidu_doh(&addresses)? {
        baidu_public_addresses(host).await?
    } else {
        addresses
    };
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .resolve_to_addrs(host, &addresses)
        .timeout(Duration::from_secs(8))
        .build()
        .map_err(|_| DropFailure::Download)?;
    let mut response = client
        .get(url)
        .send()
        .await
        .map_err(|_| DropFailure::Download)?;
    check_image_response(response.status(), response.content_length())?;
    let mime = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .map(str::trim)
        .and_then(trusted_mime)
        .ok_or(DropFailure::InvalidImage)?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| DropFailure::Download)? {
        if bytes.len() + chunk.len() > MAX_BYTES {
            return Err(DropFailure::TooLarge);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok((bytes, mime))
}

fn check_image_response(
    status: reqwest::StatusCode,
    length: Option<u64>,
) -> Result<(), DropFailure> {
    if status.is_redirection() {
        return Err(DropFailure::Redirect);
    }
    if !status.is_success() {
        return Err(DropFailure::Download);
    }
    if length.is_some_and(|length| length > MAX_BYTES as u64) {
        return Err(DropFailure::TooLarge);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn baidu_doh_is_used_only_for_bounded_all_synthetic_answers() {
        fn addresses(values: &[&str]) -> Vec<SocketAddr> {
            values
                .iter()
                .map(|value| SocketAddr::new(value.parse().unwrap(), 443))
                .collect()
        }
        assert_eq!(
            needs_baidu_doh(&addresses(&["198.18.0.1", "198.19.255.1"])),
            Ok(true)
        );
        assert_eq!(
            needs_baidu_doh(&addresses(&["1.1.1.1", "2606:4700::1"])),
            Ok(false)
        );
        for case in [
            vec![],
            vec!["198.18.0.1", "1.1.1.1"],
            vec!["198.18.0.1", "127.0.0.1"],
            vec!["198.19.0.1", "::ffff:198.18.0.1"],
            vec!["192.168.1.1"],
            vec!["198.18.0.1"; 17],
        ] {
            assert_eq!(
                needs_baidu_doh(&addresses(&case)),
                Err(DropFailure::UnsafeDestination)
            );
        }
        let q = baidu_doh_request("img2.baidu.com").unwrap();
        assert_eq!(q.host_str(), Some("dns.google"));
        assert_eq!(q.path(), "/resolve");
        assert_eq!(
            q.query_pairs().into_owned().collect::<Vec<_>>(),
            vec![
                ("name".into(), "img2.baidu.com".into()),
                ("type".into(), "A".into()),
                ("edns_client_subnet".into(), "0.0.0.0/0".into()),
            ]
        );
        assert!(baidu_doh_request("img2.baidu.com/signed?private=token").is_err());
        assert!(baidu_doh_request("other.example").is_err());
        assert!(baidu_doh_request("img2.baidu.com@other.example").is_err());
    }

    #[test]
    fn baidu_doh_revalidates_exact_question_alias_chain_and_terminal_addresses() {
        use serde_json::json;
        let mock = json!({
            "Status": 0, "TC": false,
            "Question":[{"name":"img2.baidu.com.","type":1}],
            "Answer":[
                {"name":"img2.baidu.com.","type":5,"data":"alias1.example."},
                {"name":"alias1.example.","type":5,"data":"alias2.example."},
                {"name":"alias2.example.","type":1,"data":"8.8.4.4"}
            ]
        });
        let check = |value: &serde_json::Value| {
            parse_baidu_doh("img2.baidu.com", &serde_json::to_vec(value).unwrap())
        };
        assert_eq!(check(&mock), Some(vec!["8.8.4.4:443".parse().unwrap()]));
        for (path, value) in [
            ("/TC", json!(true)),
            ("/Status", json!(3)),
            ("/Question/0/type", json!(28)),
            ("/Question/0/name", json!("img3.baidu.com.")),
            ("/Answer/0/data", json!("alias2.example.")),
            ("/Answer/1/data", json!("img2.baidu.com.")),
            ("/Answer/2/name", json!("unrelated.example.")),
            ("/Answer/2/type", json!(28)),
            ("/Answer/2/data", json!("198.18.0.1")),
            ("/Answer/2/data", json!("127.0.0.1")),
            ("/Answer/2/data", json!("100.64.1.1")),
            ("/Answer/2/data", json!("8.8.4.4:443")),
        ] {
            let mut bad = mock.clone();
            *bad.pointer_mut(path).unwrap() = value;
            assert!(check(&bad).is_none(), "{path}");
        }
        let mut ambiguous = mock.clone();
        ambiguous["Answer"]
            .as_array_mut()
            .unwrap()
            .push(json!({"name":"img2.baidu.com.","type":5,"data":"unexpected.example."}));
        assert!(check(&ambiguous).is_none());
        let mut mixed = mock.clone();
        mixed["Answer"]
            .as_array_mut()
            .unwrap()
            .push(json!({"name":"alias2.example.","type":1,"data":"192.168.1.1"}));
        assert!(check(&mixed).is_none());
        let mut too_many = mock.clone();
        for i in 1..=16 {
            too_many["Answer"]
                .as_array_mut()
                .unwrap()
                .push(json!({"name":"alias2.example.","type":1,"data":format!("8.1.2.{i}")}));
        }
        assert!(check(&too_many).is_none());
        assert!(parse_baidu_doh("img2.baidu.com", &vec![b' '; DOH_MAX_BYTES + 1]).is_none());
    }

    #[tokio::test]
    async fn decodes_inline_from_byte_offset_cf_html_and_reports_safe_refusals() {
        use image::ImageEncoder;
        let mut png = Vec::new();
        image::codecs::png::PngEncoder::new(&mut png)
            .write_image(&[255, 0, 0], 1, 1, image::ExtendedColorType::Rgb8)
            .unwrap();
        let inline = format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(png)
        );
        let header = |a: usize, b: usize| {
            format!("Version:1.0\r\nStartFragment:{a:09}\r\nEndFragment:{b:09}\r\n")
        };
        let prefix = "<html><body>\u{4f60}<!--StartFragment-->";
        let fragment = format!("<img src='{inline}'>");
        let start = header(0, 0).len() + prefix.len();
        let end = start + fragment.len();
        let mut bytes = format!(
            "{}{prefix}{fragment}<!--EndFragment--></body></html>",
            header(start, end)
        )
        .into_bytes();
        bytes.extend_from_slice(&[0xff, 0xd8, 0]);
        assert_eq!(image_src(&bytes).as_deref(), Some(inline.as_str()));
        assert!(receive(BrowserImageData::Html(bytes))
            .await
            .unwrap()
            .starts_with("data:image/png;base64,"));
        for source in [
            "blob:https://image.baidu.com/synthetic",
            "https://example.invalid/test.png",
        ] {
            let bytes = format!("<img src='{source}'>").into_bytes();
            assert_eq!(
                receive(BrowserImageData::Html(bytes)).await,
                Err(DropFailure::UnsupportedSource)
            );
        }
        assert_eq!(
            receive(BrowserImageData::Html(
                b"<a href='https://img0.baidu.com/a'>only a link</a>".to_vec()
            ))
            .await,
            Err(DropFailure::NoImage)
        );
        assert_eq!(
            check_image_response(reqwest::StatusCode::FOUND, None),
            Err(DropFailure::Redirect)
        );
        assert_eq!(
            check_image_response(reqwest::StatusCode::FORBIDDEN, None),
            Err(DropFailure::Download)
        );
        assert_eq!(
            check_image_response(reqwest::StatusCode::OK, Some(MAX_BYTES as u64 + 1)),
            Err(DropFailure::TooLarge)
        );
        assert_eq!(
            serde_json::to_value(DropFailure::UnsupportedSource).unwrap(),
            serde_json::json!("unsupported_source")
        );
    }
    #[test]
    fn browser_drop_reply_trusts_only_the_bundled_or_exact_debug_origin() {
        assert!(is_main_origin("http://tauri.localhost"));
        assert!(is_main_origin("https://tauri.localhost"));
        assert_eq!(
            is_main_origin("http://localhost:1420"),
            cfg!(debug_assertions)
        );
        for bad in [
            "https://tauri.localhost.example",
            "http://localhost:8188",
            "http://127.0.0.1:1420",
            "null",
            "https://baidu.com",
        ] {
            assert!(!is_main_origin(bad));
        }
    }
    #[test]
    fn trusted_image_src_only_uses_img_in_fragment() {
        assert_eq!(image_src(b"<!--StartFragment--><a href=\"https://unrelated.test\"><IMG src=\"https://img0.baidu.com/a?x=y&amp;v=2\" /></a><!--EndFragment-->").as_deref(),Some("https://img0.baidu.com/a?x=y&v=2"));
        for bad in [
            b"<a href=\"https://img0.baidu.com/a\">text</a>".as_slice(),
            b"<img src='a' src='b'>",
            b"<a title=\"<img src='a'>\">only link</a>",
            b"<!-- <img src='a'> --> no image",
            b"<script><img src='a'></script>",
            b"<img src='a'><img src='b'>",
            b"<img src='\na'>",
        ] {
            assert!(image_src(bad).is_none());
        }
    }
    #[test]
    fn dropped_https_origin_and_public_ip_are_guarded() {
        assert!(allow_source(&Url::parse("https://img0.baidu.com/test").unwrap()).is_some());
        for bad in [
            "http://img0.baidu.com/a",
            "https://img0.baidu.com.evil.test/a",
            "https://user@img0.baidu.com/a",
            "https://img0.baidu.com:444/a",
            "https://127.0.0.1/x",
            "https://metaso.cn/a",
        ] {
            assert!(allow_source(&Url::parse(bad).unwrap()).is_none());
        }
        for bad in [
            "127.0.0.1",
            "10.0.0.2",
            "100.64.0.1",
            "192.168.0.1",
            "169.254.169.254",
            "::1",
            "::ffff:8.8.8.8",
            "fd00::1",
            "2002::1",
            "2001:db8::1",
        ] {
            assert!(!public(bad.parse().unwrap()));
        }
        assert!(public("1.1.1.1".parse().unwrap()));
    }
    #[test]
    fn only_decodable_matching_raster_survives() {
        use image::ImageEncoder;
        let mut png = Vec::new();
        image::codecs::png::PngEncoder::new(&mut png)
            .write_image(&[255, 0, 0], 1, 1, image::ExtendedColorType::Rgb8)
            .unwrap();
        assert!(raster_data(png.clone(), Some("image/png"))
            .unwrap()
            .starts_with("data:image/png;base64,"));
        assert!(raster_data(png, Some("image/jpeg")).is_err());
        assert!(raster_data(b"<html>not image</html>".to_vec(), Some("image/png")).is_err());
    }
}
