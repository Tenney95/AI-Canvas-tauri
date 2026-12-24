//! Native Sign in with ChatGPT (OAuth authorization code + S256 PKCE).
//! https://developers.openai.com/siwc/token-sharing-open-source/sign-in
//! Only the trusted main-window runtime calls these blocking entry points. The
//! browser, Codex executable and renderer never see a refresh token.
use crate::{
    secret_store::{self, CODEX_OAUTH_SESSION},
    secure_random::random_bytes,
};
use axum::{
    extract::RawQuery,
    http::{header, HeaderMap, Method, StatusCode},
    routing::get,
    Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use reqwest::blocking::{Client, Response};
use ring::signature::{RsaPublicKeyComponents, RSA_PKCS1_2048_8192_SHA256};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    io::Read,
    net::{Ipv4Addr, TcpListener},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::AppHandle;
use tauri_plugin_shell::ShellExt;
use tokio::sync::oneshot;
use url::{form_urlencoded, Url};

const ISSUER: &str = "https://auth.openai.com";
const AUTHORIZE: &str = "https://auth.openai.com/api/accounts/authorize";
const TOKEN: &str = "https://auth.openai.com/api/accounts/oauth/token";
const JWKS: &str = "https://auth.openai.com/.well-known/jwks.json";
const REVOKE: &str = "https://auth.openai.com/api/accounts/oauth/revoke";
const RESOURCE: &str = "https://api.openai.com/v1";
const DYNAMIC_ID: &str = "dynamic_agent_client";
const PLAN: &str = "chatgpt.tokens.use.direct";
const SCOPES: &str = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const INVALID: &str = "CODEX_OAUTH_INVALID";
const NETWORK: &str = "CODEX_OAUTH_NETWORK";
const EXPIRED: &str = "CODEX_OAUTH_EXPIRED";
const SCOPE: &str = "CODEX_OAUTH_SCOPE";
const STORE: &str = "CODEX_SECRET_UNAVAILABLE";
const BROWSER: &str = "CODEX_OAUTH_BROWSER";
const LIMIT: usize = 128 * 1024;

pub(crate) struct Profile {
    pub label: String,
    pub identity: String,
    pub connected: bool,
}

// One personal registration. Keep its ID and verified account on sign-out,
// never infer a workspace or thread owner from a display label.
#[derive(Serialize, Deserialize)]
struct Registration {
    host_id: String,
    client_id: Option<String>,
    account: Option<Account>,
}

#[derive(Serialize, Deserialize)]
struct Account {
    subject: String,
    label: String,
    session: Option<Session>,
}

#[derive(Serialize, Deserialize)]
struct Session {
    id_token: String,
    access_token: String,
    refresh_token: Option<String>,
    expires_at: u64,
    scope: String,
}

impl Session {
    fn authorized(&self) -> bool {
        self.scope.split_ascii_whitespace().any(|s| s == PLAN)
    }
}

fn now() -> Result<u64, String> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| INVALID)?
        .as_secs())
}

fn new_host() -> Result<String, String> {
    let mut bytes = random_bytes::<16>().map_err(|_| INVALID)?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex = format!("{:032x}", u128::from_be_bytes(bytes));
    Ok(format!(
        "urn:uuid:{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    ))
}

fn load(app: &AppHandle) -> Result<Option<Registration>, String> {
    secret_store::read_internal_secret_sync(app, CODEX_OAUTH_SESSION)
        .map_err(|_| STORE)?
        .map(|data| serde_json::from_str(&data).map_err(|_| STORE.to_string()))
        .transpose()
}

fn save(app: &AppHandle, record: &Registration) -> Result<(), String> {
    let data = serde_json::to_string(record).map_err(|_| STORE)?;
    secret_store::set_internal_secret_sync(app, CODEX_OAUTH_SESSION, &data).map_err(|_| STORE.to_string())
}

fn account_profile(record: &Registration, timestamp: u64) -> Option<Profile> {
    let client = record.client_id.as_ref()?;
    let account = record.account.as_ref()?;
    let mut hash = Sha256::new();
    for field in [ISSUER, client.as_str(), &account.subject] {
        hash.update((field.len() as u64).to_be_bytes());
        hash.update(field.as_bytes());
    }
    let identity = format!("{:x}", hash.finalize());
    Some(Profile {
        label: format!("{} · {}", account.label, &identity[..6]),
        identity,
        connected: account
            .session
            .as_ref()
            .is_some_and(|s| s.authorized() && (s.expires_at > timestamp || s.refresh_token.is_some())),
    })
}

pub(crate) fn profile(app: &AppHandle) -> Result<Option<Profile>, String> {
    let timestamp = now()?;
    Ok(load(app)?.and_then(|record| account_profile(&record, timestamp)))
}

struct Attempt {
    state: String,
    nonce: String,
    verifier: String,
    redirect: String,
}

impl Attempt {
    fn new(port: u16) -> Result<Self, String> {
        let random = || random_bytes::<32>().map(|b| B64.encode(b)).map_err(|_| INVALID);
        Ok(Self {
            state: random()?,
            nonce: random()?,
            verifier: random()?,
            redirect: format!("http://127.0.0.1:{port}/auth/callback"),
        })
    }

    fn url(&self, record: &Registration) -> Result<Url, String> {
        let mut url = Url::parse(AUTHORIZE).map_err(|_| INVALID)?;
        let mut query = url.query_pairs_mut();
        query
            .append_pair("client_id", record.client_id.as_deref().unwrap_or(DYNAMIC_ID))
            .append_pair("ext_agent_host_id", &record.host_id)
            .append_pair("response_type", "code")
            .append_pair("redirect_uri", &self.redirect)
            .append_pair("scope", SCOPES)
            .append_pair("resource", RESOURCE)
            .append_pair("state", &self.state)
            .append_pair("nonce", &self.nonce)
            .append_pair("code_challenge_method", "S256")
            .append_pair("code_challenge", &B64.encode(Sha256::digest(self.verifier.as_bytes())));
        if record.client_id.is_none() {
            query.append_pair("agent_name_hint", "AI Canvas");
        } else if let Some(session) = record.account.as_ref().and_then(|a| a.session.as_ref()) {
            query.append_pair("id_token_hint", &session.id_token);
            if !session.authorized() {
                query.append_pair("prompt", "consent");
            }
        }
        drop(query);
        Ok(url)
    }
}

struct Grant {
    code: String,
    client_id: String,
}

// Requests unrelated to the pending state (including browser probes) must
// neither complete nor cancel a login. Reject duplicate response parameters.
fn callback(query: &str, state: &str, saved_id: Option<&str>) -> Option<Result<Grant, String>> {
    if query.len() > 16 * 1024 {
        return None;
    }
    let mut params = HashMap::new();
    for (key, value) in form_urlencoded::parse(query.as_bytes()) {
        if params.insert(key, value).is_some() {
            return None;
        }
    }
    if params.get("state")? != state {
        return None;
    }
    if params.get("iss").is_some_and(|issuer| issuer != ISSUER) {
        return Some(Err(INVALID.into()));
    }
    if let Some(error) = params.get("error") {
        return Some(Err(if error == "access_denied" {
            "CODEX_OAUTH_DENIED"
        } else {
            INVALID
        }
        .into()));
    }
    let client_id = params
        .get("client_id")
        .map(|v| v.as_ref())
        .or(saved_id)
        .unwrap_or_default();
    let code = params.get("code").map(|v| v.as_ref()).unwrap_or_default();
    if client_id.is_empty()
        || client_id.len() > 512
        || client_id == DYNAMIC_ID
        || !client_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-._:".contains(&b))
        || saved_id.is_some_and(|id| id != client_id)
        || code.is_empty()
        || code.len() > 8192
        || !code.bytes().all(|b| b.is_ascii_graphic())
    {
        return Some(Err(INVALID.into()));
    }
    Some(Ok(Grant {
        client_id: client_id.into(),
        code: code.into(),
    }))
}

fn active(cancel: &AtomicBool) -> Result<(), String> {
    if cancel.load(Ordering::Acquire) {
        return Err("CODEX_CANCELLED".into());
    }
    Ok(())
}

// Only these fixed labels cross the browser boundary. Never echo parameters,
// account details, provider errors or the login state into the response.
fn page_status(error: Option<&str>) -> &'static str {
    match error {
        None => "success",
        Some("CODEX_OAUTH_DENIED") => "denied",
        Some("CODEX_CANCELLED") => "cancelled",
        Some(NETWORK) => "network",
        Some(EXPIRED) => "expired",
        Some(SCOPE) => "scope",
        Some("CODEX_OAUTH_CLIENT") => "client",
        Some(STORE | "CODEX_REGISTRATION_SAVE_FAILED") => "storage",
        Some("CODEX_IDENTITY_CHANGED") => "changed",
        Some(INVALID) => "invalid",
        Some(_) => "failed",
    }
}

fn callback_page(
    completion: Option<oneshot::Receiver<&'static str>>,
) -> axum::response::Response {
    use axum::{body::Body, response::IntoResponse};
    use futures_util::{stream, StreamExt};
    use std::convert::Infallible;

    let Ok(bytes) = random_bytes::<18>() else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let nonce = B64.encode(bytes);
    let policy = format!(
        "default-src 'none'; script-src 'nonce-{nonce}'; style-src 'nonce-{nonce}'; \
         base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
    );
    let status = if completion.is_some() { StatusCode::OK } else { StatusCode::BAD_REQUEST };
    let page = include_str!("codex_oauth_callback.html").replace("{{nonce}}", &nonce);
    // Flush replaceState and the pending view immediately. DOMContentLoaded sees
    // the final marker only after the native account operation has settled.
    let body = stream::iter([Ok::<_, Infallible>(page)]).chain(stream::once(async move {
        let outcome = match completion {
            Some(rx) => rx.await.unwrap_or("failed"),
            None => "invalid",
        };
        Ok(format!(r#"<template id="result" data-status="{outcome}"></template></body></html>"#))
    }));
    (
        status,
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CONTENT_SECURITY_POLICY, policy.as_str()),
            (header::CACHE_CONTROL, "no-store"),
            (header::REFERRER_POLICY, "no-referrer"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        Body::from_stream(body),
    ).into_response()
}

fn wait_for_browser<T>(
    listener: TcpListener,
    attempt: &Attempt,
    saved_id: Option<String>,
    cancel: &AtomicBool,
    finish: impl FnOnce(Grant) -> Result<T, String>,
) -> Result<T, String> {
    let host = listener.local_addr().map_err(|_| BROWSER)?.to_string();
    listener.set_nonblocking(true).map_err(|_| BROWSER)?;
    let state = attempt.state.clone();
    let (tx, mut rx) = oneshot::channel();
    let pending = std::sync::Arc::new(std::sync::Mutex::new(Some(tx)));
    let router = Router::new().route(
        "/auth/callback",
        get(move |method: Method, headers: HeaderMap, RawQuery(query): RawQuery| {
            let response = if method == Method::GET
                && headers.get(header::HOST).and_then(|h| h.to_str().ok()) == Some(host.as_str())
            {
                query.and_then(|q| callback(&q, &state, saved_id.as_deref()))
            } else {
                None
            };
            // Only one state-bound request can claim the pending operation.
            let completion = response.and_then(|grant| {
                let sender = pending.lock().ok()?.take()?;
                let (reply, done) = oneshot::channel();
                sender.send((grant, reply)).ok()?;
                Some(done)
            });
            async move { callback_page(completion) }
        }),
    );

    // A single worker keeps the response streaming while the original blocking
    // thread handles token exchange, storage and the executor registration.
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
        .map_err(|_| BROWSER)?;
    let ((grant, reply), server) = runtime.block_on(async {
        let listener = tokio::net::TcpListener::from_std(listener).map_err(|_| BROWSER)?;
        let (stop, stopping) = oneshot::channel();
        let server = tokio::spawn(async move {
            axum::serve(listener, router)
                .with_graceful_shutdown(async { let _ = stopping.await; })
                .await
        });
        let start = Instant::now();
        loop {
            active(cancel)?;
            if start.elapsed() > Duration::from_secs(180) {
                return Err("CODEX_OAUTH_TIMEOUT".to_string());
            }
            if let Ok(packet) = tokio::time::timeout(Duration::from_millis(100), &mut rx).await {
                let _ = stop.send(());
                break Ok((packet.map_err(|_| BROWSER)?, server));
            }
        }
    })?;
    let result = grant.and_then(|grant| {
        active(cancel)?;
        finish(grant)
    });
    // Closing a tab early must not change the result returned to the app.
    let _ = reply.send(page_status(result.as_ref().err().map(String::as_str)));
    runtime.block_on(async {
        let _ = tokio::time::timeout(Duration::from_millis(250), server).await;
    });
    result
}

fn http() -> Result<Client, String> {
    Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(12))
        .build()
        .map_err(|_| NETWORK.into())
}

fn read_json(response: Response) -> Result<Value, String> {
    let mut bytes = Vec::new();
    response
        .take((LIMIT + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| NETWORK)?;
    if bytes.len() > LIMIT {
        return Err(INVALID.into());
    }
    serde_json::from_slice(&bytes).map_err(|_| INVALID.into())
}

fn fetch(client: &Client, endpoint: &str) -> Result<Value, String> {
    let response = client.get(endpoint).send().map_err(|_| NETWORK)?;
    if response.status() != StatusCode::OK {
        return Err(NETWORK.into());
    }
    read_json(response)
}

fn exchange_error(value: &Value) -> &'static str {
    let code = value["error"].as_str().or_else(|| value["error"]["code"].as_str());
    match code {
        Some(
            "invalid_grant"
            | "invalid_refresh_token"
            | "token_expired"
            | "refresh_token_expired"
            | "refresh_token_invalidated"
            | "refresh_token_reused",
        ) => EXPIRED,
        Some("invalid_client") => "CODEX_OAUTH_CLIENT",
        Some("access_denied") => "CODEX_OAUTH_DENIED",
        Some("invalid_scope") => SCOPE,
        _ => INVALID,
    }
}

fn exchange(client: &Client, form: &[(&str, &str)]) -> Result<Value, String> {
    let response = client.post(TOKEN).form(form).send().map_err(|_| NETWORK)?;
    let status = response.status();
    if status.is_server_error() || status == StatusCode::TOO_MANY_REQUESTS {
        return Err(NETWORK.into());
    }
    let result = read_json(response)?;
    if status != StatusCode::OK {
        return Err(exchange_error(&result).into());
    }
    Ok(result)
}

fn decode(raw: &str) -> Result<Vec<u8>, String> {
    B64.decode(raw).map_err(|_| INVALID.into())
}

fn string(value: &Value, key: &str) -> Result<String, String> {
    value[key]
        .as_str()
        .filter(|v| !v.is_empty() && v.len() <= 16_384 && !v.chars().any(char::is_control))
        .map(str::to_owned)
        .ok_or_else(|| INVALID.into())
}

// The issuer advertises RS256. Never load algorithms or key URLs supplied by
// a token. Verify the signature over the original base64url segments first.
fn verify_id_token(raw: &str, keys: &Value, client: &str, nonce: &str, timestamp: u64) -> Result<Account, String> {
    let (signed, signature) = raw.rsplit_once('.').ok_or(INVALID)?;
    let (header, payload) = signed.split_once('.').ok_or(INVALID)?;
    let header: Value = serde_json::from_slice(&decode(header)?).map_err(|_| INVALID)?;
    if header["alg"] != "RS256" || header.get("crit").is_some() {
        return Err(INVALID.into());
    }
    let kid = string(&header, "kid")?;
    let mut matching = keys["keys"].as_array().ok_or(INVALID)?.iter().filter(|key| {
        key["kty"] == "RSA"
            && key["kid"] == kid
            && key.get("alg").is_none_or(|v| v == "RS256")
            && key.get("use").is_none_or(|v| v == "sig")
    });
    let key = matching.next().ok_or(INVALID)?;
    if matching.next().is_some() {
        return Err(INVALID.into());
    }
    RsaPublicKeyComponents {
        n: decode(&string(key, "n")?)?,
        e: decode(&string(key, "e")?)?,
    }
    .verify(&RSA_PKCS1_2048_8192_SHA256, signed.as_bytes(), &decode(signature)?)
    .map_err(|_| INVALID)?;
    let claims: Value = serde_json::from_slice(&decode(payload)?).map_err(|_| INVALID)?;
    let audience_matches = match &claims["aud"] {
        Value::String(id) => id == client,
        Value::Array(ids) => ids.iter().any(|id| id == client) && (ids.len() == 1 || claims["azp"] == client),
        _ => false,
    };
    if claims["iss"] != ISSUER
        || !audience_matches
        || claims["nonce"] != nonce
        || claims.get("azp").is_some_and(|id| id != client)
        || claims["exp"].as_u64().is_none_or(|exp| exp <= timestamp)
        || claims
            .get("nbf")
            .is_some_and(|v| v.as_u64().is_none_or(|nbf| nbf > timestamp))
        || claims
            .get("iat")
            .is_some_and(|v| v.as_u64().is_none_or(|iat| iat > timestamp + 60))
    {
        return Err(INVALID.into());
    }
    let label = claims["email"]
        .as_str()
        .and_then(|email| email.split_once('@'))
        .filter(|(_, domain)| {
            !domain.is_empty()
                && domain.len() <= 128
                && domain.bytes().all(|b| b.is_ascii_alphanumeric() || b".-".contains(&b))
        })
        .and_then(|(name, domain)| {
            name.chars()
                .next()
                .filter(char::is_ascii_alphanumeric)
                .map(|first| format!("{first}***@{domain}"))
        })
        .unwrap_or_else(|| "ChatGPT".into());
    Ok(Account {
        subject: string(&claims, "sub")?,
        label,
        session: None,
    })
}

fn parse_session(result: &Value, previous: Option<&Session>, timestamp: u64) -> Result<Session, String> {
    let scope = match result.get("scope") {
        Some(value) => value.as_str().ok_or(INVALID)?.to_string(),
        None => previous.map_or_else(String::new, |s| s.scope.clone()),
    };
    let expires_in = result["expires_in"]
        .as_u64()
        .filter(|n| *n > 0 && *n <= 86400)
        .ok_or(INVALID)?;
    if !string(result, "token_type")?.eq_ignore_ascii_case("Bearer") {
        return Err(INVALID.into());
    }
    let refresh_token = if result.get("refresh_token").is_some() {
        Some(string(result, "refresh_token")?)
    } else if previous.is_some() {
        // A successful refresh must replace the rotating token.
        return Err(EXPIRED.into());
    } else {
        None
    };
    let id_token = match previous {
        // Only a nonce-verified sign-in ID token is used as a browser hint.
        Some(s) => s.id_token.clone(),
        None => string(result, "id_token")?,
    };
    Ok(Session {
        id_token,
        access_token: string(result, "access_token")?,
        refresh_token,
        expires_at: timestamp.checked_add(expires_in).ok_or(INVALID)?,
        scope,
    })
}

fn accept_account(record: &mut Registration, mut account: Account, session: Session) -> Result<(), String> {
    if record.account.as_ref().is_some_and(|a| a.subject != account.subject) {
        return Err(INVALID.into());
    }
    account.session = Some(session);
    record.account = Some(account);
    Ok(())
}

pub(crate) fn login<T>(
    app: &AppHandle,
    cancel: &AtomicBool,
    finish: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    active(cancel)?;
    let lease = secret_store::lock_codex_oauth(app).map_err(|_| STORE)?;
    let mut record = match load(app)? {
        Some(record) => record,
        None => {
            let record = Registration {
                host_id: new_host()?,
                client_id: None,
                account: None,
            };
            save(app, &record)?;
            record
        }
    };
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).map_err(|_| BROWSER)?;
    let attempt = Attempt::new(listener.local_addr().map_err(|_| BROWSER)?.port())?;
    let url = attempt.url(&record)?;
    active(cancel)?;
    #[allow(deprecated)]
    app.shell().open(url.as_str(), None).map_err(|_| BROWSER)?;
    wait_for_browser(listener, &attempt, record.client_id.clone(), cancel, |grant| {
        active(cancel)?;
        if record.client_id.is_none() {
            record.client_id = Some(grant.client_id.clone());
            save(app, &record)?;
        }
        let client = http()?;
        let response = exchange(
            &client,
            &[
                ("grant_type", "authorization_code"),
                ("client_id", &grant.client_id),
                ("code", &grant.code),
                ("code_verifier", &attempt.verifier),
                ("redirect_uri", &attempt.redirect),
                ("resource", RESOURCE),
            ],
        )?;
        let session = parse_session(&response, None, now()?)?;
        active(cancel)?;
        let keys = fetch(&client, JWKS)?;
        let account = verify_id_token(&session.id_token, &keys, &grant.client_id, &attempt.nonce, now()?)?;
        let allowed = session.authorized();
        accept_account(&mut record, account, session)?;
        active(cancel)?;
        save(app, &record)?;
        if !allowed {
            return Err(SCOPE.into());
        }
        drop(lease);
        finish()
    })
}

// Signal whether the entire record must be persisted before another token
// can be used. Terminal refresh errors clear the grant, transient ones do not.
fn renew_if_needed(
    record: &mut Registration,
    timestamp: u64,
    exchange_refresh: impl FnOnce(&str, &str) -> Result<Value, String>,
) -> Result<bool, String> {
    let client_id = record.client_id.as_deref().ok_or(EXPIRED)?;
    let account = record.account.as_mut().ok_or(EXPIRED)?;
    let session = account.session.as_ref().ok_or(EXPIRED)?;
    if !session.authorized() {
        return Err(SCOPE.into());
    }
    if session.expires_at > timestamp + 90 || (session.refresh_token.is_none() && session.expires_at > timestamp) {
        return Ok(false);
    }
    let result = session
        .refresh_token
        .as_deref()
        .ok_or_else(|| EXPIRED.to_string())
        .and_then(|refresh| exchange_refresh(client_id, refresh))
        .and_then(|response| parse_session(&response, Some(session), timestamp));
    account.session = match result {
        Ok(value) => Some(value),
        Err(error) if error == EXPIRED => None,
        Err(error) => return Err(error),
    };
    Ok(true)
}

pub(crate) fn access(app: &AppHandle) -> Result<String, String> {
    let _lease = secret_store::lock_codex_oauth(app).map_err(|_| STORE)?;
    let mut record = load(app)?.ok_or(EXPIRED)?;
    if renew_if_needed(&mut record, now()?, |client_id, refresh| {
        exchange(
            &http()?,
            &[
                ("grant_type", "refresh_token"),
                ("client_id", client_id),
                ("refresh_token", refresh),
                ("resource", RESOURCE),
            ],
        )
    })? {
        save(app, &record)?;
    }
    let session = record.account.and_then(|a| a.session).ok_or(EXPIRED)?;
    if !session.authorized() {
        return Err(SCOPE.into());
    }
    Ok(session.access_token)
}

fn revoke(client: &Client, client_id: &str, refresh: &str) -> Result<bool, String> {
    let discovery = fetch(client, "https://auth.openai.com/.well-known/openid-configuration")?;
    if discovery["issuer"] != ISSUER || discovery["revocation_endpoint"] != REVOKE {
        return Err(INVALID.into());
    }
    let mut response = client
        .post(REVOKE)
        .form(&[
            ("token", refresh),
            ("token_type_hint", "refresh_token"),
            ("client_id", client_id),
        ])
        .send()
        .map_err(|_| NETWORK)?;
    if response.status().is_server_error() {
        return Err(NETWORK.into());
    }
    Ok(response.status() == StatusCode::OK && response.read(&mut [0_u8; 1]).is_ok_and(|n| n == 0))
}

fn sign_out(record: &mut Registration, end_session: impl FnOnce(&str, &str) -> Result<bool, String>) -> bool {
    let Some(account) = record.account.as_mut() else {
        return true;
    };
    let Some(session) = account.session.take() else {
        return true;
    };
    match (record.client_id.as_deref(), session.refresh_token.as_deref()) {
        (Some(id), Some(token)) => end_session(id, token).unwrap_or(false),
        _ => false,
    }
}

pub(crate) fn disconnect(app: &AppHandle) -> Result<bool, String> {
    let _lease = secret_store::lock_codex_oauth(app).map_err(|_| STORE)?;
    let Some(mut record) = load(app)? else { return Ok(true) };
    let revoked = sign_out(&mut record, |id, token| {
        let client = http()?;
        let result = revoke(&client, id, token);
        if matches!(&result, Err(error) if error == NETWORK) {
            std::thread::sleep(Duration::from_millis(500));
            return revoke(&client, id, token);
        }
        result
    });
    save(app, &record)?;
    Ok(revoked)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{io::Write, net::TcpStream};

    // Synthetic, long-expired RS256 fixture signed offline. No signing key
    // or live credential is stored in the tree.
    const SIGNED: &str = concat!(
        "eyJhbGciOiJSUzI1NiIsImtpZCI6Im9mZmxpbmUifQ.",
        "eyJpc3MiOiJodHRwczovL2F1dGgub3BlbmFpLmNvbSIsImF1ZCI6Im9mZmxpbmUtY2xpZW50Iiwic3ViIjoib2ZmbGluZS11c2VyIiwiZW1haWwiOiJ0ZXN0QGV4YW1wbGUuaW52YWxpZCIsIm5vbmNlIjoiZXhhbXBsZS1ub25jZSIsImV4cCI6MjAwMCwiaWF0IjoxMDAwfQ.",
        "EcYfaHdAxtBze6redR1R_KZfXeYVZZ_UnM9vFrjY_alCVfLIIWV8yFqJAfPThq72kvGB8lTI8kU6qtoXRYmztMvlV_7kurH2I8WRI4vRyceNS4iWG0S0PJjbOlnwpB4vE46-y36lb30t7lW1UB0snipi0WcUQ_86Nh3d0x8EpIYTbjrdKNQSvCrWR8GsUYSaYD4_0mdJBZXWCKKmi3id63pIsOjj2THXjkK5pAA6jcKH7vnpDARYlVzyCfz67fDRkfqTZ2k8hdZdUi8XcQIiRDdqoY2UWtICxUVXcPspz0xnzlc-MWwiSihn0scNOSYPOu8qScrBP094m6MlH0ywpQ",
    );
    const MODULUS: &str = "szW1O1_XXrEA9w594me3bt5e7LqOVG9krBBnZm6oM0aJ0I6vm8jSsc4qatLUFoZviDA9PLZDhYeHsPf9RiY8fephOUCPOCBQA8tHV_2y6utEu34Q77ym5UJUAW6M3D6Q20D190I_NbgzhH9cVegG8oYM14d5wzW9C08V8O-nGeMTStsNj06xBg6sIkukyGNOlXaZWAj4iyyDrc7q0TYjzaDuP-6dUe-kZ0egDa8qOr8Kc49SWSCGNKjF6BUSMuyuJubFH1CxookQKf2XW4VIzobrHaw481KUELrAYaPlrwHE6m1bOpZteNzNEYt4OjgTbjooizkOlLcaks1srb9GfQ";

    fn keys() -> Value {
        json!({"keys":[{"kid":"offline","use":"sig","kty":"RSA","alg":"RS256","n":MODULUS,"e":"AQAB"}]})
    }

    fn account() -> Account {
        verify_id_token(SIGNED, &keys(), "offline-client", "example-nonce", 1500).unwrap()
    }

    fn registration() -> Registration {
        Registration {
            host_id: new_host().unwrap(),
            client_id: None,
            account: None,
        }
    }

    fn response() -> Value {
        json!({"id_token":SIGNED,"token_type":"Bearer","access_token":"access-A",
            "refresh_token":"refresh-A","scope":SCOPES,"expires_in":3600})
    }

    #[test]
    fn new_and_returning_authorization_bind_pkce_client_and_host() {
        let attempt = Attempt::new(17293).unwrap();
        let mut record = registration();
        let url = attempt.url(&record).unwrap();
        let pairs: HashMap<_, _> = url.query_pairs().collect();
        assert_eq!(pairs["redirect_uri"], "http://127.0.0.1:17293/auth/callback");
        assert_eq!(pairs["client_id"], DYNAMIC_ID);
        assert_eq!(pairs["agent_name_hint"], "AI Canvas");
        assert_eq!(pairs["scope"], SCOPES);
        assert_eq!(
            pairs["code_challenge"],
            B64.encode(Sha256::digest(attempt.verifier.as_bytes()))
        );
        assert_eq!(pairs["code_challenge_method"], "S256");
        assert!(record.host_id.starts_with("urn:uuid:"));
        assert_eq!(record.host_id.len(), 45);
        assert_ne!(attempt.state, attempt.nonce);
        assert!(!url.as_str().contains(&attempt.verifier));
        record.client_id = Some("offline-client".into());
        let session = parse_session(&response(), None, 1000).unwrap();
        accept_account(&mut record, account(), session).unwrap();
        let another = Attempt::new(17294).unwrap().url(&record).unwrap();
        let next: HashMap<_, _> = another.query_pairs().collect();
        assert_eq!(next["client_id"], "offline-client");
        assert_eq!(next["id_token_hint"], SIGNED);
        assert!(!next.contains_key("agent_name_hint"));
        assert_ne!(next["state"], pairs["state"]);
        assert_eq!(next["ext_agent_host_id"], pairs["ext_agent_host_id"]);
        assert!(!another.as_str().contains("access-A") && !another.as_str().contains("refresh-A"));
    }

    fn request(port: u16, host: &str, query: &str) -> String {
        let mut socket = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
        socket.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        write!(
            socket,
            "GET /auth/callback?{query} HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\n\r\n"
        )
        .unwrap();
        let mut response = String::new();
        socket.read_to_string(&mut response).unwrap();
        response
    }

    #[test]
    fn loopback_ignores_wrong_state_and_host_then_accepts_the_bound_request() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let attempt = Attempt::new(port).unwrap();
        let code = Attempt::new(port).unwrap().nonce;
        let cancel = AtomicBool::new(false);
        std::thread::scope(|scope| {
            let waiter = scope.spawn(|| wait_for_browser(listener, &attempt, None, &cancel, Ok));
            let query = format!("state={}&code={code}&client_id=offline-client", attempt.state);
            assert!(request(port, "localhost", &query).starts_with("HTTP/1.1 400"));
            assert!(request(port, "127.0.0.1", "state=wrong&code=forged").starts_with("HTTP/1.1 400"));
            let reply = request(port, "127.0.0.1", &query);
            assert!(reply.starts_with("HTTP/1.1 200") && !reply.contains(&code));
            assert!(reply.contains("text/html; charset=utf-8"), "expected an HTML return page");
            assert!(reply.contains("history.replaceState") && reply.contains("window.close()"));
            assert!(reply.contains(r#"data-status="success""#));
            assert!(!reply.contains(&attempt.state) && !reply.contains("offline-client"));
            assert!(reply.contains("no-store") && reply.contains("no-referrer"));
            assert!(reply.contains("default-src 'none'") && !reply.contains("{{nonce}}"));
            let result = waiter.join().unwrap().unwrap();
            assert_eq!(result.client_id, "offline-client");
            assert_eq!(result.code, code);
            println!("Offline loopback nonce received: {}", result.code);
        });
    }

    #[test]
    fn loopback_page_reports_the_final_result() {
        // The optional browser fixture uses only a synthetic, per-test grant.
        // No credential store, OpenAI request or desktop account is involved.
        let fixture = std::env::var("AI_CANVAS_TEST_CALLBACK").ok();
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let attempt = Attempt::new(port).unwrap();
        let denied = fixture.as_deref() == Some("denied");
        let query = if denied {
            format!("state={}&error=access_denied", attempt.state)
        } else {
            format!("state={}&client_id=offline-client&code=synthetic", attempt.state)
        };
        let cancel = AtomicBool::new(false);
        std::thread::scope(|scope| {
            let browser = if fixture.is_some() {
                println!("START_CALLBACK {}?{query}", attempt.redirect);
                std::io::stdout().flush().unwrap();
                None
            } else {
                Some(scope.spawn(|| request(port, "127.0.0.1", &query)))
            };
            let result = wait_for_browser(listener, &attempt, None, &cancel, |grant| {
                assert_eq!(grant.code, "synthetic");
                if fixture.is_some() {
                    std::thread::sleep(Duration::from_millis(1600));
                    Ok(())
                } else {
                    // Even a valid grant must not close the page on a late save failure.
                    Err("CODEX_REGISTRATION_SAVE_FAILED".into())
                }
            });
            if let Some(browser) = browser {
                let reply = browser.join().unwrap();
                assert_eq!(result.unwrap_err(), "CODEX_REGISTRATION_SAVE_FAILED");
                assert!(reply.contains(r#"data-status="storage""#));
                assert!(!reply.contains(r#"data-status="success""#));
                assert!(!reply.contains("CODEX_REGISTRATION_SAVE_FAILED"));
                assert!(!reply.contains("synthetic"));
            } else if denied {
                assert_eq!(result.unwrap_err(), "CODEX_OAUTH_DENIED");
            } else {
                result.unwrap();
            }
        });
    }

    #[test]
    fn callback_denial_and_cancellation_never_report_success() {
        for (query, expected) in [
            ("error=access_denied", "denied"),
            ("error=unknown&error_description=private", "invalid"),
            ("client_id=offline-client&code=cancel", "cancelled"),
        ] {
            let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
            let port = listener.local_addr().unwrap().port();
            let attempt = Attempt::new(port).unwrap();
            let cancel = AtomicBool::new(false);
            std::thread::scope(|scope| {
                let browser = scope.spawn(|| request(port, "127.0.0.1", &format!("state={}&{query}", attempt.state)));
                let result = wait_for_browser(listener, &attempt, None, &cancel, |_| {
                    assert_eq!(expected, "cancelled");
                    cancel.store(true, Ordering::Release);
                    active(&cancel)
                });
                assert!(result.is_err());
                let reply = browser.join().unwrap();
                assert!(reply.contains(&format!(r#"data-status="{expected}""#)));
                assert!(!reply.contains(r#"data-status="success""#));
                assert!(!reply.contains("private"));
            });
        }
    }

    #[test]
    fn rejects_denial_duplicate_or_substituted_client_and_cancel() {
        assert!(callback("state=x&state=x&code=t", "x", Some("id")).is_none());
        assert_eq!(
            callback("state=x&error=access_denied", "x", None)
                .unwrap()
                .err()
                .unwrap(),
            "CODEX_OAUTH_DENIED"
        );
        for query in [
            "state=x&code=t",
            "state=x&code=t&client_id=dynamic_agent_client",
            "state=x&client_id=ok&iss=wrong&code=t",
        ] {
            assert!(callback(query, "x", None).unwrap().is_err());
        }
        assert!(callback("state=x&code=t&client_id=other", "x", Some("id"))
            .unwrap()
            .is_err());
        assert_eq!(
            callback("state=x&code=t", "x", Some("id")).unwrap().unwrap().client_id,
            "id"
        );
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let attempt = Attempt::new(listener.local_addr().unwrap().port()).unwrap();
        assert_eq!(
            wait_for_browser(listener, &attempt, None, &AtomicBool::new(true), Ok)
                .err()
                .unwrap(),
            "CODEX_CANCELLED"
        );
    }

    #[test]
    fn rs256_checks_signature_kid_nonce_audience_and_expiry() {
        let signed = account();
        assert_eq!(signed.subject, "offline-user");
        assert_eq!(signed.label, "t***@example.invalid");
        let tampered = SIGNED.replacen('.', ".A", 1);
        for (token, client, nonce, time) in [
            (tampered.as_str(), "offline-client", "example-nonce", 1500),
            (SIGNED, "another-client", "example-nonce", 1500),
            (SIGNED, "offline-client", "changed", 1500),
            (SIGNED, "offline-client", "example-nonce", 2000),
        ] {
            assert!(verify_id_token(token, &keys(), client, nonce, time).is_err());
        }
        let mut wrong = keys();
        wrong["keys"][0]["kid"] = json!("other");
        assert!(verify_id_token(SIGNED, &wrong, "offline-client", "example-nonce", 1500).is_err());
    }

    #[test]
    fn refresh_rotates_grant_without_changing_thread_identity_or_downgrading_scope() {
        let mut record = registration();
        record.client_id = Some("offline-client".into());
        let original = parse_session(&response(), None, 1000).unwrap();
        accept_account(&mut record, account(), original).unwrap();
        let current = account_profile(&record, 1200).unwrap();
        assert!(current.connected && !current.label.contains("test@"));
        let saved = record.account.as_ref().unwrap().session.as_ref().unwrap();
        let mut update = json!({"access_token":"access-B","token_type":"Bearer","expires_in":3600});
        assert!(parse_session(&update, Some(saved), 4500).is_err());
        update["refresh_token"] = json!("refresh-B");
        let replacement = parse_session(&update, Some(saved), 4500).unwrap();
        assert_eq!(replacement.expires_at, 8100);
        assert_eq!(replacement.refresh_token.as_deref(), Some("refresh-B"));
        assert!(replacement.authorized());
        update["scope"] = json!("openid profile chatgpt.tokens.use.direct-extra");
        assert!(!parse_session(&update, Some(saved), 4500).unwrap().authorized());
        record.account.as_mut().unwrap().session = Some(replacement);
        let mut restored: Registration = serde_json::from_str(&serde_json::to_string(&record).unwrap()).unwrap();
        assert_eq!(account_profile(&restored, 4500).unwrap().identity, current.identity);
        let mut another = account();
        another.subject = "other-user".into();
        assert!(accept_account(&mut restored, another, parse_session(&response(), None, 4500).unwrap()).is_err());
        restored.account.as_mut().unwrap().session = None;
        let logged_out = account_profile(&restored, 4500).unwrap();
        assert!(!logged_out.connected);
        assert_eq!(logged_out.identity, current.identity);
        restored.client_id = Some("another-workspace".into());
        assert_ne!(account_profile(&restored, 4500).unwrap().identity, current.identity);
        assert_eq!(exchange_error(&json!({"error":"invalid_grant"})), EXPIRED);
        assert_eq!(
            exchange_error(&json!({"error":{"code":"refresh_token_reused"}})),
            EXPIRED
        );
    }

    fn signed_in() -> Registration {
        let mut record = registration();
        record.client_id = Some("offline-client".into());
        accept_account(&mut record, account(), parse_session(&response(), None, 1000).unwrap()).unwrap();
        record
    }

    #[test]
    fn renew_only_near_expiry_and_preserve_credentials_on_transient_failure() {
        let mut record = signed_in();
        assert!(!renew_if_needed(&mut record, 1200, |_, _| panic!("unexpected refresh")).unwrap());
        let before = serde_json::to_vec(&record).unwrap();
        assert_eq!(
            renew_if_needed(&mut record, 4590, |_, _| Err(NETWORK.into())).unwrap_err(),
            NETWORK
        );
        assert_eq!(before, serde_json::to_vec(&record).unwrap());
        assert!(renew_if_needed(&mut record, 4590, |client, refresh| {
            assert_eq!((client, refresh), ("offline-client", "refresh-A"));
            Ok(json!({"access_token":"access-B","token_type":"Bearer","expires_in":3600,"refresh_token":"refresh-B"}))
        })
        .unwrap());
        assert!(renew_if_needed(&mut record, 8189, |_, refresh| {
            assert_eq!(refresh, "refresh-B");
            Err(EXPIRED.into())
        })
        .unwrap());
        assert!(record.account.as_ref().unwrap().session.is_none());
        assert_eq!(record.client_id.as_deref(), Some("offline-client"));
    }

    #[test]
    fn missing_plan_consent_disables_auth_and_sign_out_always_clears_tokens() {
        let mut record = signed_in();
        record.account.as_mut().unwrap().session.as_mut().unwrap().scope = "openid".into();
        assert!(!account_profile(&record, 1200).unwrap().connected);
        assert_eq!(
            renew_if_needed(&mut record, 1200, |_, _| panic!("unexpected refresh")).unwrap_err(),
            SCOPE
        );
        let prompt = Attempt::new(9000).unwrap().url(&record).unwrap();
        assert!(prompt.query_pairs().any(|(k, v)| k == "prompt" && v == "consent"));
        for remote_success in [true, false] {
            let mut record = signed_in();
            let identity = account_profile(&record, 1200).unwrap().identity;
            let confirmed = sign_out(&mut record, |client, refresh| {
                assert_eq!((client, refresh), ("offline-client", "refresh-A"));
                if remote_success {
                    Ok(true)
                } else {
                    Err(NETWORK.into())
                }
            });
            assert_eq!(confirmed, remote_success);
            let profile = account_profile(&record, 1200).unwrap();
            assert!(!profile.connected && identity == profile.identity);
            let saved = serde_json::to_string(&record).unwrap();
            assert!(!saved.contains(SIGNED) && !saved.contains("access-A") && !saved.contains("refresh-A"));
            let url = Attempt::new(9000).unwrap().url(&record).unwrap();
            let query: HashMap<_, _> = url.query_pairs().collect();
            assert_eq!(query["client_id"], "offline-client");
            assert!(!query.contains_key("id_token_hint"));
        }
    }
}
