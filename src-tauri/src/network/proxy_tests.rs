use super::*;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};

fn test_request(url: String, method: &str) -> ProxyFetchRequest {
    ProxyFetchRequest {
        request_id: None, upload_diagnostic_id: None, url, method: method.into(), headers: Vec::new(),
        body: None, text_body: None, magi_gateway: false, no_redirect: false,
    }
}

#[test]
fn sand_task_transport_is_scoped_to_official_routes() {
    for origin in ["https://api.sand.ai", "https://api.sandai.cn"] {
        for path in ["/compatible/ark/api/v3/contents/generations/tasks", "/v2/generations"] {
            let url = format!("{origin}{path}");
            assert!(is_sand_task_request(&test_request(url.clone(), "POST")));
            assert_eq!(proxy_response_limit(&test_request(url.clone(), "POST")).0, 128 * 1024);
            assert!(is_sand_task_request(&test_request(format!("{url}/9223372036854775807"), "GET")));
            assert!(!is_sand_task_request(&test_request(format!("{url}/9223372036854775808"), "GET")));
            assert!(!is_sand_task_request(&test_request(format!("{url}?other=1"), "POST")));
        }
    }
    let relay = "https://api.sand.ai.example/compatible/ark/api/v3/contents/generations/tasks";
    assert!(!is_sand_task_request(&test_request(relay.into(), "POST")));
}

#[test]
fn magi_gateway_task_transport_is_scoped_to_model_routes() {
    for (url, method) in [
        ("https://api.higgsfield.ai/sand/magi-2/reference-to-video", "POST"),
        ("https://api.higgsfield.ai/requests/71b37e19-ccd8-4e43-b015-3644b596c348/status", "GET"),
        ("https://api.beatapi.io/v1/videos/tasks", "POST"),
        ("https://api.beatapi.io/v1/tasks/task_7Qm2Xc9LpR4vT8sKa1Nf6YbH3eWdJ0uZ", "GET"),
        ("https://api.nereo.io/api/v1/sand/magi-2/image-to-video", "POST"),
        ("https://api.nereo.io/api/v1/alibaba/happywan-1.0/text-to-video", "POST"),
        ("https://api.nereo.io/api/v1/alibaba/happywan-1.0-prime/image-to-video", "POST"),
        ("https://api.nereo.io/api/v1/alibaba/happywan-1.0-prime/reference-to-video", "POST"),
        ("https://api.nereo.io/api/v1/requests/7c1k2n0q8x4m3v9d5a6b/status", "GET"),
    ] {
        let mut request = test_request(url.into(), method);
        assert!(!is_magi_gateway_task_request(&request));
        request.magi_gateway = true;
        assert!(is_magi_gateway_task_request(&request));
        assert_eq!(proxy_response_limit(&request).0, 128 * 1024);
        request.url = format!("{url}?other=1");
        assert!(!is_magi_gateway_task_request(&request));
    }
    assert!(!is_magi_gateway_task_request(&test_request(
        "https://api.higgsfield.ai.example/requests/71b37e19-ccd8-4e43-b015-3644b596c348/status".into(), "GET"
    )));
    for url in [
        "https://api.nereo.io/api/v1/alibaba/happywan-1.0-prime/video-edit",
        "https://api.nereo.io/api/v1/alibaba/happywan-preview/text-to-video",
        "https://api.higgsfield.ai/alibaba/happywan-1.0/text-to-video",
    ] {
        let mut request = test_request(url.into(), "POST");
        request.magi_gateway = true;
        assert!(!is_magi_gateway_task_request(&request));
    }
}

#[tokio::test]
async fn custom_upload_keeps_multipart_body_and_native_transport_diagnostics() {
    let state = ProxyHttpState::new().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/upload.php", listener.local_addr().unwrap());
    let mut request = test_request(url.clone(), "POST");
    request.upload_diagnostic_id = Some("custom-upload".into());
    request.headers.push(("Content-Type".into(), "multipart/form-data; boundary=fixture".into()));
    let body = "--fixture\r\nContent-Disposition: form-data; name=\"media\"\r\n\r\nfixture\r\n--fixture--\r\n";
    request.body = Some(base64::engine::general_purpose::STANDARD.encode(body));
    let user_agent = upload_diagnostic_user_agent(&request).unwrap();
    let server = serve_test_responses(listener, vec![
        "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok".into(),
    ]);

    let response = send_proxy_request(&state, request).await.unwrap();
    let diagnostics = upload_response_diagnostics(&response, &state.upload_proxy_snapshot, user_agent);
    assert_eq!(diagnostics.http_version, "HTTP/1.1");
    assert_eq!(diagnostics.final_url, url);
    assert_eq!(diagnostics.user_agent, "AI-Canvas/0.1");
    #[cfg(windows)]
    assert_eq!(diagnostics.proxy_policy, "Windows manual proxy and environment; actual route not exposed");
    #[cfg(not(windows))]
    assert_eq!(diagnostics.proxy_policy, "reqwest automatic; actual route not exposed");
    assert_eq!(response.bytes().await.unwrap().as_ref(), b"ok");

    let requests = server.join().unwrap();
    assert_eq!(requests.len(), 1);
    assert!(requests[0].starts_with("POST /upload.php "));
    assert!(requests[0].to_ascii_lowercase().contains("\r\ncontent-type: multipart/form-data; boundary=fixture\r\n"));
    assert!(requests[0].ends_with(body));
}

#[test]
fn upload_diagnostics_remove_proxy_secrets_and_response_url_credentials() {
    assert_eq!(sanitized_upload_proxy("http://user:private-key@127.0.0.1:18719/path?token=private#fragment"),
        "http://127.0.0.1:18719");
    assert_eq!(sanitized_upload_proxy("127.0.0.1:18719"), "http://127.0.0.1:18719");
    assert_eq!(sanitized_upload_proxy("https://user:private-key@proxy.example/path"), "https://proxy.example:443");
    assert_eq!(sanitized_upload_proxy("socks5h://user:private-key@[::1]:1081/path"), "socks5h://[::1]:1081");
    for invalid in ["", "not a valid proxy", "file:///private/credentials", "http://proxy.example\nprivate"] {
        assert_eq!(sanitized_upload_proxy(invalid), "configured");
    }
    let response_url = Url::parse("https://user:private-key@upload.example/upload?token=private#private").unwrap();
    assert_eq!(sanitized_upload_response_url(&response_url), "https://upload.example/upload");
}

#[test]
fn upload_diagnostics_are_optional_and_use_camel_case_in_both_response_modes() {
    let legacy: ProxyFetchRequest = serde_json::from_value(serde_json::json!({
        "url": "https://upload.example/upload", "method": "POST", "headers": [], "body": null,
    })).unwrap();
    assert!(upload_diagnostic_user_agent(&legacy).is_none());
    let mut request = legacy;
    for invalid in [String::new(), "upload diagnostic".into(), "x".repeat(129)] {
        request.upload_diagnostic_id = Some(invalid);
        assert!(upload_diagnostic_user_agent(&request).is_none());
    }
    request.upload_diagnostic_id = Some("upload:diagnostic-1".into());
    assert_eq!(upload_diagnostic_user_agent(&request).as_deref(), Some("AI-Canvas/0.1"));
    request.headers.push(("uSeR-aGeNt".into(), "upload-fixture".into()));
    assert_eq!(upload_diagnostic_user_agent(&request).as_deref(), Some("upload-fixture"));
    let legacy_response = serde_json::to_value(ProxyFetchResponse {
        status: 502, body: String::new(), headers: Vec::new(), upload_diagnostics: None,
    }).unwrap();
    assert!(legacy_response.get("uploadDiagnostics").is_none());
    let legacy_meta = serde_json::to_value(ProxyFetchStreamEvent::Meta {
        status: 502, headers: Vec::new(), upload_diagnostics: None,
    }).unwrap();
    assert!(legacy_meta.get("uploadDiagnostics").is_none());
    let diagnostics = UploadDiagnostics {
        http_version: "HTTP/2.0".into(), remote_address: Some("127.0.0.1:18719".into()),
        final_url: "https://upload.example/upload".into(), proxy_environment: Vec::new(),
        no_proxy_present: false, proxy_snapshot_time_ms: 123, user_agent: "upload-fixture".into(),
        proxy_policy: "reqwest automatic; actual route not exposed",
    };
    let response = serde_json::to_value(ProxyFetchResponse {
        status: 502, body: String::new(), headers: Vec::new(), upload_diagnostics: Some(diagnostics.clone()),
    }).unwrap();
    let meta = serde_json::to_value(ProxyFetchStreamEvent::Meta {
        status: 502, headers: Vec::new(), upload_diagnostics: Some(diagnostics),
    }).unwrap();
    assert_eq!(meta["event"], "meta");
    assert_eq!(response["uploadDiagnostics"], meta["uploadDiagnostics"]);
    assert_eq!(response["uploadDiagnostics"]["proxySnapshotTimeMs"], 123);
    assert_eq!(response["uploadDiagnostics"]["httpVersion"], "HTTP/2.0");
    assert!(response.get("upload_diagnostics").is_none());
}

#[test]
fn ccc_metaso_video_task_client_only_matches_canonical_control_plane() {
    let root = "https://cccapi.cn/v1/metaso/videos";
    for (method, suffix) in [("POST", "generations"), ("GET", "capabilities"), ("GET", "original_Job-1"), ("GET", "operations/isolated_attempt-1")] {
        let request = test_request(format!("{root}/{suffix}"), method);
        assert!(is_ccc_metaso_video_task_request(&request));
        assert_eq!(proxy_response_limit(&request).0, VIDEO_TASK_RESPONSE_MAX_BYTES);
    }
    for (method, url) in [
        ("POST", format!("{root}/generations?try=1")), ("POST", format!("{root}/%67enerations")),
        ("POST", format!("{root}/generations/")), ("GET", format!("{root}/job/content")),
        ("GET", format!("{root}/job#x")), ("GET", format!("{root}/{}", "a".repeat(161))),
        ("POST", "https://cccapi.cn.evil.invalid/v1/metaso/videos/generations".into()),
        ("POST", "https://cccapi.cn:444/v1/metaso/videos/generations".into()),
        ("POST", "https://cccapi.cn/v1/videos/generations".into()),
    ] {
        assert!(!is_ccc_metaso_video_task_request(&test_request(url, method)));
    }
}

#[tokio::test]
async fn ccc_metaso_video_task_client_never_follows_307_308_or_resends_after_reply_lost() {
    let state = ProxyHttpState::new().unwrap();
    for status in [Some("307 Temporary Redirect"), Some("308 Permanent Redirect"), None] {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let server = std::thread::spawn(move || {
            let (mut stream, request) = read_test_request(&listener);
            assert!(request.starts_with("POST /initial "));
            if let Some(status) = status {
                write!(stream, "HTTP/1.1 {status}\r\nLocation: http://{address}/other\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
            } else {
                stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 24\r\nConnection: close\r\n\r\n{").unwrap();
            }
            drop(stream);
            rx.recv_timeout(Duration::from_secs(5)).unwrap();
            assert!(matches!(listener.accept(), Err(error) if error.kind() == std::io::ErrorKind::WouldBlock));
        });
        let reply = state.current_clients().unwrap().no_redirect_client.post(format!("http://{address}/initial"))
            .body("synthetic JSON").send().await;
        match status {
            Some(value) => assert_eq!(reply.unwrap().status().as_u16().to_string(), &value[..3]),
            None => {
                let reply = reply.unwrap();
                assert_eq!(reply.status().as_u16(), 200);
                assert!(reply.bytes().await.is_err());
            }
        }
        tx.send(()).unwrap();
        server.join().unwrap();
    }
}

fn accept_test_connection(listener: &TcpListener) -> TcpStream {
    listener.set_nonblocking(true).unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    let stream = loop {
        match listener.accept() {
            Ok((stream, _)) => break stream,
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                assert!(std::time::Instant::now() < deadline, "未收到预期测试请求");
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(error) => panic!("接收测试请求失败: {error}"),
        }
    };
    stream.set_nonblocking(false).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    stream
}

fn read_test_request(listener: &TcpListener) -> (TcpStream, String) {
    let mut stream = accept_test_connection(listener);
    let mut bytes = Vec::new();
    while !bytes.ends_with(b"\r\n\r\n") {
        let mut byte = [0];
        stream.read_exact(&mut byte).unwrap();
        bytes.push(byte[0]);
        assert!(bytes.len() < 16 * 1024, "测试请求头超过上限");
    }
    let headers = String::from_utf8(bytes.clone()).unwrap();
    let body_len = headers.lines().find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.eq_ignore_ascii_case("content-length")
            .then(|| value.trim().parse::<usize>().unwrap())
    }).unwrap_or(0);
    assert!(body_len < 1024, "测试请求体超过上限");
    let mut body = vec![0; body_len];
    stream.read_exact(&mut body).unwrap();
    bytes.extend_from_slice(&body);
    (stream, String::from_utf8(bytes).unwrap())
}

fn serve_test_responses(
    listener: TcpListener,
    responses: Vec<String>,
) -> std::thread::JoinHandle<Vec<String>> {
    std::thread::spawn(move || responses.into_iter().map(|response| {
        let (mut stream, request) = read_test_request(&listener);
        stream.write_all(response.as_bytes()).unwrap();
        request
    }).collect())
}

// 每个 future 独立模拟 Windows 手动代理，避免改注册表或污染并发测试的进程环境。
#[cfg(windows)]
tokio::task_local! {
    pub(super) static WINDOWS_PROXY: Result<Option<(String, String)>, String>;
}

#[cfg(windows)]
fn proxy_reply(body: &str) -> String {
    format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())
}

#[cfg(windows)]
#[tokio::test]
async fn windows_proxy_switches_new_requests_without_restarting() {
    let state = ProxyHttpState::new().unwrap();
    let nonce = std::env::var("PROXY_TEST_NONCE").unwrap_or_else(|_| "fixture".into());
    let origin = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/images/generations/{nonce}", origin.local_addr().unwrap());
    let a = TcpListener::bind("127.0.0.1:0").unwrap();
    let b = TcpListener::bind("127.0.0.1:0").unwrap();
    let first = a.local_addr().unwrap().to_string();
    let second = b.local_addr().unwrap().to_string();
    let direct = serve_test_responses(origin, vec![proxy_reply("direct"); 3]);
    let proxy_a = serve_test_responses(a, vec![proxy_reply("A")]);
    let proxy_b = serve_test_responses(b, vec![proxy_reply("B"); 2]);
    for (setting, method, no_redirect, expected) in [
        (None, "POST", false, "direct"),
        (Some((first, String::new())), "POST", false, "A"),
        (Some((second.clone(), String::new())), "GET", false, "B"),
        (Some((second.clone(), String::new())), "GET", true, "B"),
        (Some((second, "127.0.0.1".into())), "POST", false, "direct"),
        (None, "POST", false, "direct"),
    ] {
        let mut req = test_request(url.clone(), method);
        req.no_redirect = no_redirect;
        let response = WINDOWS_PROXY.scope(Ok(setting), send_proxy_request(&state, req)).await.unwrap();
        let body = response.text().await.unwrap();
        assert_eq!(body, expected, "下一次 {method} 请求没有跟随当前代理");
    }
    for (server, name, count) in [(direct, "direct", 3), (proxy_a, "A", 1), (proxy_b, "B", 2)] {
        let requests = server.join().unwrap();
        assert_eq!(requests.len(), count);
        for request in requests {
            let line = request.lines().next().unwrap();
            assert!(line.contains(&nonce));
            assert_eq!(line.contains("http://"), name != "direct");
            println!("PROXY-ROUTE {name} {line}");
        }
    }
}

#[cfg(windows)]
#[tokio::test]
async fn windows_proxy_https_connect_uses_each_new_https_endpoint() {
    let state = ProxyHttpState::new().unwrap();
    let http = TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = TcpListener::bind("127.0.0.1:0").unwrap();
    let target = origin.local_addr().unwrap();
    let proxies = [TcpListener::bind("127.0.0.1:0").unwrap(), TcpListener::bind("127.0.0.1:0").unwrap()];
    for proxy in proxies {
        let endpoint = proxy.local_addr().unwrap();
        let server = serve_test_responses(proxy, vec![
            "HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".into(),
        ]);
        let setting = format!("http={};https={endpoint}", http.local_addr().unwrap());
        let req = test_request(format!("https://{target}/images/generations"), "POST");
        let result = WINDOWS_PROXY.scope(Ok(Some((setting, String::new()))), send_proxy_request(&state, req)).await;
        assert!(result.is_err());
        let requests = server.join().unwrap();
        assert!(requests[0].starts_with(&format!("CONNECT {target} HTTP/1.1")));
        println!("PROXY-HTTPS {endpoint} CONNECT {target}");
    }
    for unused in [http, origin] {
        unused.set_nonblocking(true).unwrap();
        assert_eq!(unused.accept().unwrap_err().kind(), std::io::ErrorKind::WouldBlock);
    }
}

#[cfg(windows)]
#[tokio::test]
async fn windows_proxy_reuses_pools_and_preserves_environment_precedence() {
    let state = ProxyHttpState::new().unwrap();
    let manual = Some(("http=localhost:8111;https=localhost:8222".into(), "*.internal; localhost".into()));
    let first = WINDOWS_PROXY.sync_scope(Ok(manual.clone()), || state.current_clients()).unwrap();
    let same = WINDOWS_PROXY.sync_scope(Ok(manual.clone()), || state.current_clients()).unwrap();
    let direct = WINDOWS_PROXY.sync_scope(Ok(None), || state.current_clients()).unwrap();
    assert!(Arc::ptr_eq(&first, &same));
    assert!(!Arc::ptr_eq(&first, &direct));
    let settings = windows_proxy::Settings::resolve(manual, |name| Ok(match name {
        "HTTP_PROXY" => "localhost:8444",
        "ALL_PROXY" => "localhost:8555",
        "NO_PROXY" => "override.example",
        _ => "",
    }.into())).unwrap();
    let expected = windows_proxy::Settings::resolve(
        Some(("http=localhost:8444;https=localhost:8222".into(), "override.example".into())),
        |_| Ok(String::new()),
    ).unwrap();
    assert!(settings == expected);
    assert_eq!(settings.proxies().unwrap().len(), 2);
    println!("PROXY-CACHE reused=true replaced=true environment-precedence=ok");
}

#[cfg(windows)]
#[tokio::test]
async fn windows_proxy_translates_ipv4_wildcards_and_local_token_to_cidr() {
    let bypass = windows_proxy::normalize_windows_bypass("localhost;127.*;192.168.*;100.96.154.*;<local>;*.internal");
    for expected in ["localhost", "127.0.0.0/8", "192.168.0.0/16", "100.96.154.0/24", "100.64.0.0/10", "internal"] {
        assert!(bypass.split(',').any(|entry| entry == expected), "missing {expected} in {bypass}");
    }
    let state = ProxyHttpState::new().unwrap();
    let origin = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/uploads/images", origin.local_addr().unwrap());
    let proxy = TcpListener::bind("127.0.0.1:0").unwrap();
    let proxy_addr = proxy.local_addr().unwrap().to_string();
    proxy.set_nonblocking(true).unwrap();
    let direct = serve_test_responses(origin, vec![proxy_reply("direct-ok"); 2]);
    for override_rule in ["127.*", "localhost;192.168.*;<local>"] {
        let req = test_request(url.clone(), "POST");
        let response = WINDOWS_PROXY
            .scope(Ok(Some((proxy_addr.clone(), override_rule.into()))), send_proxy_request(&state, req))
            .await
            .unwrap();
        assert_eq!(response.text().await.unwrap(), "direct-ok");
    }
    assert_eq!(direct.join().unwrap().len(), 2);
    assert_eq!(proxy.accept().unwrap_err().kind(), std::io::ErrorKind::WouldBlock);
}

#[cfg(windows)]
#[tokio::test]
async fn windows_proxy_rejects_failed_refresh_before_any_request_and_recovers() {
    let state = ProxyHttpState::new().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/submit", listener.local_addr().unwrap());
    let previous = WINDOWS_PROXY.sync_scope(Ok(None), || state.current_clients()).unwrap();
    let nonce = std::env::var("PROXY_TEST_NONCE").unwrap_or_else(|_| "fixture".into());
    for setting in [
        Err("读取 Windows 系统代理失败".into()),
        Ok(Some((String::new(), String::new()))),
        Ok(Some((format!("ftp://{nonce}:secret@localhost:8080"), String::new()))),
        Ok(Some(("http=127.0.0.1:xxx;https=localhost:443".into(), String::new()))),
        Ok(Some(("http=localhost:8080;socks=localhost:1080".into(), String::new()))),
    ] {
        let request = test_request(url.clone(), "POST");
        let error = WINDOWS_PROXY.scope(setting, send_proxy_request(&state, request)).await.unwrap_err();
        assert!(error.contains("代理") && !error.contains(&nonce) && !error.contains("secret"));
        println!("PROXY-REJECT {nonce} {error}");
    }
    listener.set_nonblocking(true).unwrap();
    assert_eq!(listener.accept().unwrap_err().kind(), std::io::ErrorKind::WouldBlock);
    let restored = WINDOWS_PROXY.sync_scope(Ok(None), || state.current_clients()).unwrap();
    assert!(Arc::ptr_eq(&previous, &restored));
    let server = serve_test_responses(listener, vec![proxy_reply("restored")]);
    let client = WINDOWS_PROXY.sync_scope(Ok(None), || state.client()).unwrap();
    assert_eq!(client.get(url).send().await.unwrap().text().await.unwrap(), "restored");
    assert_eq!(server.join().unwrap().len(), 1);
}

#[cfg(windows)]
#[tokio::test]
async fn windows_proxy_refresh_keeps_in_flight_post_and_does_not_replay_it() {
    let state = ProxyHttpState::new().unwrap();
    let origin = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/images/generations", origin.local_addr().unwrap());
    let proxy = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = proxy.local_addr().unwrap().to_string();
    let (started, ready) = tokio::sync::oneshot::channel();
    let (release, resume) = std::sync::mpsc::channel();
    let before = std::thread::spawn(move || {
        let (mut stream, request) = read_test_request(&proxy);
        started.send(()).unwrap();
        resume.recv_timeout(Duration::from_secs(5)).unwrap();
        stream.write_all(proxy_reply("original").as_bytes()).unwrap();
        proxy.set_nonblocking(true).unwrap();
        assert_eq!(proxy.accept().unwrap_err().kind(), std::io::ErrorKind::WouldBlock);
        request
    });
    let after = serve_test_responses(origin, vec![proxy_reply("new")]);
    let mut req = test_request(url.clone(), "POST");
    let nonce = std::env::var("PROXY_TEST_NONCE").unwrap_or_else(|_| "fixture".into());
    req.text_body = Some(nonce.clone());
    let pending = WINDOWS_PROXY.scope(Ok(Some((address, String::new()))), send_proxy_request(&state, req));
    let switch = async {
        ready.await.unwrap();
        let client = WINDOWS_PROXY.sync_scope(Ok(None), || state.client()).unwrap();
        let response = client.get(url).send().await.unwrap();
        assert_eq!(response.text().await.unwrap(), "new");
        release.send(()).unwrap();
    };
    let (response, ()) = tokio::join!(pending, switch);
    assert_eq!(response.unwrap().text().await.unwrap(), "original");
    let post = before.join().unwrap();
    assert!(post.starts_with("POST http://") && post.ends_with(&nonce));
    assert!(after.join().unwrap()[0].starts_with("GET /"));
    println!("PROXY-INFLIGHT {nonce} POST=1 GET=1 original=ok new=ok");
}

#[test]
fn only_headerless_and_queryless_get_or_head_downloads_are_public() {
    for method in ["GET", "HEAD"] {
        let request = test_request("https://cdn.example/image.png".into(), method);
        assert!(is_public_proxy_download(&request));
    }
    for url in [
        "https://cdn.example/image.png?arbitrary-name=private-key",
        "https://cdn.example/image.png?",
        "https://user:secret@cdn.example/image.png",
        "ftp://cdn.example/image.png",
        "not a URL",
    ] {
        assert!(!is_public_proxy_download(&test_request(url.into(), "GET")));
    }
    for header in ["Authorization", "X-API-Key", "X-Goog-Api-Key", "X-Private-Token", "Accept", "Range"] {
        let mut request = test_request("https://cdn.example/image.png".into(), "GET");
        request.headers.push((header.into(), "private-key".into()));
        assert!(!is_public_proxy_download(&request));
    }
    let mut request = test_request("https://api.example/generate".into(), "POST");
    assert!(!is_public_proxy_download(&request));
    request.method = "GET".into();
    request.text_body = Some(String::new());
    assert!(!is_public_proxy_download(&request));
    request.text_body = None;
    request.body = Some(String::new());
    assert!(!is_public_proxy_download(&request));
}

#[test]
fn redirect_policy_checks_origins_downgrades_target_credentials_and_hop_limit() {
    let origin = reqwest::Url::parse("https://api.example/start").unwrap();
    for strict in [true, false] {
        for target in [
            "http://api.example/final", "file:///private/resource",
            "https://user:secret@api.example/final",
        ] {
            let target = reqwest::Url::parse(target).unwrap();
            assert!(proxy_redirect_rejection(&target, &[origin.clone()], strict).is_some());
        }
        let target = reqwest::Url::parse("https://api.example/final").unwrap();
        assert!(proxy_redirect_rejection(&target, &[], strict).is_some());
        assert!(proxy_redirect_rejection(&target, &vec![origin.clone(); 11], strict).is_some());
        assert!(proxy_redirect_rejection(&target, &vec![origin.clone(); 10], strict).is_none());
    }
    for target in ["https://other.example/final", "https://api.example:444/final"] {
        let target = reqwest::Url::parse(target).unwrap();
        assert!(proxy_redirect_rejection(&target, &[origin.clone()], true).is_some());
        assert!(proxy_redirect_rejection(&target, &[origin.clone()], false).is_none());
    }
    let default_port = reqwest::Url::parse("https://api.example:443/final").unwrap();
    assert!(proxy_redirect_rejection(&default_port, &[origin], true).is_none());
    let upgraded = reqwest::Url::parse("https://cdn.example/final").unwrap();
    let insecure = reqwest::Url::parse("http://download.example/start").unwrap();
    assert!(proxy_redirect_rejection(&upgraded, &[insecure], false).is_none());
}

#[tokio::test]
async fn explicit_headers_queries_and_post_bodies_never_reach_a_redirected_origin() {
    let state = ProxyHttpState::new().unwrap();
    let mut cases = Vec::new();
    for header in ["Authorization", "X-API-Key", "X-Goog-Api-Key", "X-Private-Token", "aCcEpT", "Range"] {
        for status in ["302 Found", "307 Temporary Redirect"] {
            cases.push((Some(header), "GET", status, false));
        }
    }
    cases.extend([(None, "GET", "302 Found", true), (None, "POST", "307 Temporary Redirect", false)]);
    for (header, method, status, query) in cases {
        let target = TcpListener::bind("127.0.0.1:0").unwrap();
        target.set_nonblocking(true).unwrap();
        let source = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut request = test_request(format!("http://{}/start", source.local_addr().unwrap()), method);
        if let Some(header) = header { request.headers.push((header.into(), "private-key".into())); }
        if query { request.url.push_str("?arbitrary-name=private-key"); }
        if method == "POST" { request.text_body = Some("private request body".into()); }
        let server = serve_test_responses(source, vec![format!(
            "HTTP/1.1 {status}\r\nLocation: http://{}/final\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            target.local_addr().unwrap(),
        )]);
        let message = send_proxy_request(&state, request).await.unwrap_err();
        assert!(message.contains("请求失败"));
        assert!(message.contains("重定向被安全策略拒绝"));
        assert!(!message.contains("private-key"));
        assert!(!message.contains("127.0.0.1"));
        assert_eq!(server.join().unwrap().len(), 1);
        assert!(matches!(target.accept(), Err(error) if error.kind() == std::io::ErrorKind::WouldBlock));
    }
}

#[tokio::test]
async fn public_downloads_follow_cross_origin_redirects_without_automatic_referer() {
    let state = ProxyHttpState::new().unwrap();
    for method in ["GET", "HEAD"] {
        let target = TcpListener::bind("127.0.0.1:0").unwrap();
        let source = TcpListener::bind("127.0.0.1:0").unwrap();
        let request = test_request(format!("http://{}/start", source.local_addr().unwrap()), method);
        let source_server = serve_test_responses(source, vec![format!(
            "HTTP/1.1 302 Found\r\nLocation: http://{}/final\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            target.local_addr().unwrap(),
        )]);
        let target_server = serve_test_responses(target, vec![
            "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok".into(),
        ]);
        let response = send_proxy_request(&state, request).await.unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::OK);
        assert_eq!(source_server.join().unwrap().len(), 1);
        let requests = target_server.join().unwrap();
        assert!(requests[0].starts_with(&format!("{method} /final ")));
        assert!(!requests[0].to_ascii_lowercase().contains("\r\nreferer:"));
    }
}

#[tokio::test]
async fn protocol_result_download_rejects_redirects_with_or_without_headers() {
    let state = ProxyHttpState::new().unwrap();
    for status in ["302 Found", "307 Temporary Redirect", "308 Permanent Redirect"] {
        for authenticated in [false, true] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!("http://{}/result", listener.local_addr().unwrap());
            let mut request = test_request(url, "GET");
            if authenticated {
                request.headers.push(("Authorization".into(), "test-credential".into()));
            }
            let mut wire = serde_json::to_value(&request).unwrap();
            wire["noRedirect"] = true.into();
            let request = serde_json::from_value(wire).unwrap();
            let server = serve_test_responses(listener, vec![format!(
                "HTTP/1.1 {status}\r\nLocation: /next\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            )]);
            let error = send_proxy_request(&state, request).await.unwrap_err();
            assert_eq!(error, "结果下载不允许重定向");
            let requests = server.join().unwrap();
            assert_eq!(requests.len(), 1);
            assert!(requests[0].starts_with("GET /result "));
        }
    }
}

#[test]
fn existing_proxy_requests_allow_the_original_redirect_policy() {
    let mut wire = serde_json::to_value(test_request("https://example.test/file".into(), "GET")).unwrap();
    wire.as_object_mut().unwrap().remove("noRedirect");
    let request: ProxyFetchRequest = serde_json::from_value(wire).unwrap();
    assert!(!request.no_redirect);
}

#[tokio::test]
async fn same_origin_307_preserves_headers_and_post_body() {
    let state = ProxyHttpState::new().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let mut request = test_request(format!("http://{}/start", listener.local_addr().unwrap()), "POST");
    request.headers.push(("X-Private-Token".into(), "private-key".into()));
    request.text_body = Some("private request body".into());
    let server = serve_test_responses(listener, vec![
        "HTTP/1.1 307 Temporary Redirect\r\nLocation: /final\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".into(),
        "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok".into(),
    ]);
    let response = send_proxy_request(&state, request).await.unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    let requests = server.join().unwrap();
    assert_eq!(requests.len(), 2);
    assert!(requests[1].starts_with("POST /final "));
    assert!(requests[1].to_ascii_lowercase().contains("\r\nx-private-token: private-key\r\n"));
    assert!(requests[1].ends_with("private request body"));
    assert!(!requests[1].to_ascii_lowercase().contains("\r\nreferer:"));
}

#[tokio::test]
async fn duplicate_bodies_are_rejected_before_waiting_for_a_slot() {
    let req: ProxyFetchRequest = serde_json::from_value(serde_json::json!({
        "url": "http://127.0.0.1:1/", "method": "POST", "headers": [],
        "body": "YQ==", "textBody": "文本"
    })).unwrap();
    let state = ProxyHttpState { body_slots: tokio::sync::Semaphore::new(0), ..ProxyHttpState::new().unwrap() };
    let result = tokio::time::timeout(
        Duration::from_millis(200), send_proxy_request(&state, req),
    ).await.expect("格式错误不应排队或发送");
    assert!(result.unwrap_err().contains("格式重复"));
}

#[tokio::test]
async fn invalid_legacy_base64_releases_its_slot_without_sending() {
    let req: ProxyFetchRequest = serde_json::from_value(serde_json::json!({
        "url": "http://127.0.0.1:1/", "method": "POST", "headers": [], "body": "invalid!"
    })).unwrap();
    assert!(req.text_body.is_none());
    let state = ProxyHttpState { body_slots: tokio::sync::Semaphore::new(1), ..ProxyHttpState::new().unwrap() };
    let result = send_proxy_request(&state, req).await;
    assert!(result.unwrap_err().contains("base64"));
    assert_eq!(state.body_slots.available_permits(), 1);
}

#[tokio::test]
async fn transport_errors_do_not_expose_request_url_or_credentials() {
    let error = reqwest::Client::new()
        .get("http://user:secret@127.0.0.1:1/?api_key=private-key")
        .header("invalid header", "value")
        .send()
        .await
        .unwrap_err();
    let message = proxy_transport_error(error);
    assert!(message.contains("提交结果尚未确认"));
    assert!(!message.contains("secret"));
    assert!(!message.contains("private-key"));
    assert!(!message.contains("127.0.0.1"));
}

const ARK_DIAGNOSTIC_HOST: &str = "ark.cn-beijing.volces.com";
const ARK_DIAGNOSTIC_URL: &str = "https://ark.cn-beijing.volces.com/api/v3/models?opaque=ark-test-private-query";

async fn ark_diagnostic_error(
    builder: reqwest::ClientBuilder,
    url: &str,
) -> String {
    let error = builder.timeout(Duration::from_secs(5)).build().unwrap()
        .get(url)
        .bearer_auth("ark-test-private-key")
        .send().await.unwrap_err();
    assert!(error.is_connect());
    assert!(!error.is_timeout());
    let message = proxy_transport_error(error);
    assert!(message.starts_with("请求失败：无法建立网络连接"), "{message}");
    assert!(message.contains("提交结果尚未确认"), "{message}");
    for private_value in [
        "ark-test-private-key",
        "ark-test-private-query",
        "ark-test-private-resolver",
        "ark-test-private-proxy",
        "127.0.0.1",
        "https://",
    ] {
        assert!(!message.contains(private_value), "{message}");
    }
    message
}

struct ArkTestUnavailableDns;

impl reqwest::dns::Resolve for ArkTestUnavailableDns {
    fn resolve(&self, _: reqwest::dns::Name) -> reqwest::dns::Resolving {
        Box::pin(async {
            Err(std::io::Error::other("ark-test-private-resolver").into())
        })
    }
}

struct ArkTestPendingDns;

impl reqwest::dns::Resolve for ArkTestPendingDns {
    fn resolve(&self, _: reqwest::dns::Name) -> reqwest::dns::Resolving {
        Box::pin(std::future::pending())
    }
}

#[tokio::test]
async fn ark_connection_diagnostic_preserves_the_connect_timeout_prefix() {
    let error = reqwest::Client::builder()
        .no_proxy()
        .dns_resolver(std::sync::Arc::new(ArkTestPendingDns))
        .connect_timeout(Duration::from_millis(100))
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap()
        .get(ARK_DIAGNOSTIC_URL)
        .send()
        .await
        .unwrap_err();
    assert!(error.is_connect() && error.is_timeout(), "{error:?}");
    let message = proxy_transport_error(error);
    assert!(message.starts_with("请求失败：网络请求超时"), "{message}");
    assert!(message.contains("提交结果尚未确认"), "{message}");
    assert!(!message.contains("具体建连阶段未知"), "{message}");
}

#[test]
fn ark_connection_diagnostic_returns_only_a_known_label_or_the_unknown_fallback() {
    let certificate = std::io::Error::other(std::io::Error::new(
        std::io::ErrorKind::InvalidData,
        "invalid peer certificate: ark-test-private-certificate",
    ));
    assert_eq!(ark_connection_failure_detail(Some(&certificate)), "TLS 证书校验失败");

    let unknown = std::io::Error::other("an upstream description containing dns error");
    assert_eq!(ark_connection_failure_detail(Some(&unknown)), "具体建连阶段未知");
    assert_eq!(ark_connection_failure_detail(None), "具体建连阶段未知");
}

#[tokio::test]
async fn ark_connection_dns_diagnostic_is_scoped_to_the_official_host() {
    let client = || reqwest::Client::builder().no_proxy()
        .dns_resolver(std::sync::Arc::new(ArkTestUnavailableDns));
    let official = ark_diagnostic_error(client(), ARK_DIAGNOSTIC_URL).await;
    assert!(official.contains("DNS 解析失败"), "{official}");
    let lookalike = ark_diagnostic_error(client(),
        "https://ark.cn-beijing.volces.com.example/api/v3/models?opaque=ark-test-private-query").await;
    assert!(!lookalike.contains("DNS 解析失败"), "{lookalike}");
    assert!(!lookalike.contains("具体建连阶段未知"), "{lookalike}");
}

#[tokio::test]
async fn ark_connection_tcp_diagnostic_identifies_a_refused_loopback_connection() {
    let socket = tokio::net::TcpSocket::new_v4().unwrap();
    socket.bind("127.0.0.1:0".parse().unwrap()).unwrap();
    let client = reqwest::Client::builder().no_proxy()
        .resolve(ARK_DIAGNOSTIC_HOST, socket.local_addr().unwrap());
    // macOS 上保留已绑定但未监听的套接字可能导致超时，释放端口后再验证拒连。
    #[cfg(target_os = "macos")]
    drop(socket);
    let message = ark_diagnostic_error(client, ARK_DIAGNOSTIC_URL).await;
    assert!(message.contains("TCP 建连失败"), "{message}");
}

#[tokio::test]
async fn ark_connection_tls_diagnostic_identifies_a_closed_handshake() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let client = reqwest::Client::builder().no_proxy()
        .resolve(ARK_DIAGNOSTIC_HOST, listener.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        let mut stream = accept_test_connection(&listener);
        let mut header = [0; 5];
        stream.read_exact(&mut header).unwrap();
        assert_eq!(header[0], 22);
        let length = u16::from_be_bytes([header[3], header[4]]);
        let mut client_hello = vec![0; usize::from(length)];
        stream.read_exact(&mut client_hello).unwrap();
        stream.shutdown(std::net::Shutdown::Write).unwrap();
    });
    let message = ark_diagnostic_error(client, ARK_DIAGNOSTIC_URL).await;
    server.join().unwrap();
    assert!(message.contains("TLS 握手失败"), "{message}");
}

#[tokio::test]
async fn ark_connection_proxy_diagnostic_identifies_a_rejected_tunnel_without_exposing_headers() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let proxy = reqwest::Proxy::all(format!("http://{}", listener.local_addr().unwrap())).unwrap();
    let client = reqwest::Client::builder().proxy(proxy);
    let server = serve_test_responses(listener, vec![
        "HTTP/1.1 407 Proxy Authentication Required\r\nX-Private: ark-test-private-proxy\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".into(),
    ]);
    let message = ark_diagnostic_error(client, ARK_DIAGNOSTIC_URL).await;
    let requests = server.join().unwrap();
    assert!(requests[0].starts_with("CONNECT ark.cn-beijing.volces.com:443 HTTP/1.1"));
    assert!(message.contains("代理隧道建立失败"), "{message}");
}

#[test]
fn response_size_limit_accepts_exact_limit_and_rejects_overflow() {
    assert_eq!(checked_response_size(60, 4, 64, "测试响应"), Ok(64));
    assert!(checked_response_size(60, 5, 64, "测试响应").is_err());
    assert!(checked_response_size(usize::MAX, 1, usize::MAX, "测试响应").is_err());
}

#[test]
fn cancellation_registration_cleans_up_when_dropped() {
    let cancellations = Mutex::default();
    let (sender, _receiver) = tokio::sync::oneshot::channel();

    {
        let _registration = ProxyFetchCancellationRegistration::register(
            &cancellations,
            "request-1".to_string(),
            sender,
        )
        .expect("应成功注册取消句柄");
        assert!(lock_proxy_fetch_cancellations(&cancellations)
            .active
            .contains_key("request-1"));
    }

    assert!(lock_proxy_fetch_cancellations(&cancellations).active.is_empty());
}

#[test]
fn early_cancellation_waits_for_registration_without_expiring_or_growing_on_duplicates() {
    let cancellations = Mutex::default();
    cancel_proxy_request(&cancellations, "delayed-request").unwrap();
    cancel_proxy_request(&cancellations, "delayed-request").unwrap();
    let (sender, _receiver) = tokio::sync::oneshot::channel();
    let other = ProxyFetchCancellationRegistration::register(
        &cancellations,
        "other-request".into(),
        sender,
    )
    .unwrap();
    drop(other);
    assert_eq!(
        lock_proxy_fetch_cancellations(&cancellations).early_cancelled.len(),
        1
    );

    let (sender, _receiver) = tokio::sync::oneshot::channel();
    let error = ProxyFetchCancellationRegistration::register(
        &cancellations,
        "delayed-request".into(),
        sender,
    )
    .err()
    .expect("提前取消的请求不能开始发送");
    assert_eq!(error, "请求已取消");
    let registry = lock_proxy_fetch_cancellations(&cancellations);
    assert!(registry.active.is_empty());
    assert!(registry.early_cancelled.is_empty());
    assert!(!registry.overflowed);
}

#[test]
fn cancelled_active_id_remains_reserved_until_its_registration_drops() {
    let cancellations = Mutex::default();
    let (sender, mut receiver) = tokio::sync::oneshot::channel();
    let registration = ProxyFetchCancellationRegistration::register(
        &cancellations,
        "active-request".into(),
        sender,
    )
    .unwrap();
    cancel_proxy_request(&cancellations, "active-request").unwrap();
    assert_eq!(receiver.try_recv(), Ok(()));
    cancel_proxy_request(&cancellations, "active-request").unwrap();
    let (sender, _receiver) = tokio::sync::oneshot::channel();
    let error = ProxyFetchCancellationRegistration::register(
        &cancellations,
        "active-request".into(),
        sender,
    )
    .err()
    .expect("旧请求结束前不能复用 ID");
    assert!(error.contains("重复"));
    assert!(lock_proxy_fetch_cancellations(&cancellations)
        .early_cancelled
        .is_empty());
    drop(registration);
    assert!(lock_proxy_fetch_cancellations(&cancellations).active.is_empty());
    let (sender, _receiver) = tokio::sync::oneshot::channel();
    let replacement = ProxyFetchCancellationRegistration::register(
        &cancellations,
        "active-request".into(),
        sender,
    )
    .unwrap();
    drop(replacement);
    assert!(lock_proxy_fetch_cancellations(&cancellations).active.is_empty());
}

#[test]
fn early_cancellation_overflow_fails_closed_even_after_known_ids_are_consumed() {
    let cancellations = Mutex::default();
    let (sender, mut receiver) = tokio::sync::oneshot::channel();
    let active = ProxyFetchCancellationRegistration::register(
        &cancellations,
        "active-request".into(),
        sender,
    )
    .unwrap();
    for index in 0..PROXY_MAX_EARLY_CANCELLATIONS {
        cancel_proxy_request(&cancellations, &format!("early-{index}")).unwrap();
    }
    cancel_proxy_request(&cancellations, "early-0").unwrap();
    assert!(cancel_proxy_request(&cancellations, "unrecorded-cancellation")
        .unwrap_err()
        .contains("重启"));
    // 饱和后仍要接收已有请求的取消，不能因保护状态锁住停止入口。
    cancel_proxy_request(&cancellations, "active-request").unwrap();
    assert_eq!(receiver.try_recv(), Ok(()));
    drop(active);
    let (sender, _receiver) = tokio::sync::oneshot::channel();
    let consumed = ProxyFetchCancellationRegistration::register(
        &cancellations,
        "early-0".into(),
        sender,
    )
    .err()
    .expect("已记录的提前取消仍应消费");
    assert_eq!(consumed, "请求已取消");
    for index in 0..1024 {
        assert!(cancel_proxy_request(&cancellations, &format!("overflow-{index}")).is_err());
    }
    for id in ["new-request", "unrecorded-cancellation"] {
        let (sender, _receiver) = tokio::sync::oneshot::channel();
        let error =
            ProxyFetchCancellationRegistration::register(&cancellations, id.into(), sender)
                .err()
                .expect("无法还原的取消必须让后续注册保持关闭");
        assert!(error.contains("重启"));
    }
    let registry = lock_proxy_fetch_cancellations(&cancellations);
    assert!(registry.active.is_empty());
    assert_eq!(
        registry.early_cancelled.len(),
        PROXY_MAX_EARLY_CANCELLATIONS - 1
    );
    assert!(registry.overflowed);
}

#[test]
fn active_request_limit_recovers_when_an_existing_registration_drops() {
    let cancellations = Mutex::default();
    let mut registrations = Vec::new();
    for index in 0..PROXY_MAX_ACTIVE_REQUESTS {
        let (sender, _receiver) = tokio::sync::oneshot::channel();
        registrations.push(
            ProxyFetchCancellationRegistration::register(
                &cancellations,
                format!("active-{index}"),
                sender,
            )
            .unwrap(),
        );
    }
    let (sender, _receiver) = tokio::sync::oneshot::channel();
    let error = ProxyFetchCancellationRegistration::register(
        &cancellations,
        "over-capacity".into(),
        sender,
    )
    .err()
    .expect("在途请求必须有界");
    assert!(error.contains("等待已有请求"));
    drop(registrations.pop());
    let (sender, _receiver) = tokio::sync::oneshot::channel();
    registrations.push(
        ProxyFetchCancellationRegistration::register(
            &cancellations,
            "after-capacity-released".into(),
            sender,
        )
        .unwrap(),
    );
    drop(registrations);
    let registry = lock_proxy_fetch_cancellations(&cancellations);
    assert!(registry.active.is_empty());
    assert!(!registry.overflowed);
}

#[test]
fn invalid_request_ids_never_allocate_cancellation_state() {
    let cancellations = Mutex::default();
    for id in [
        String::new(),
        "a".repeat(PROXY_MAX_REQUEST_ID_BYTES + 1),
        "中".repeat(86),
    ] {
        assert!(cancel_proxy_request(&cancellations, &id).is_err());
        let (sender, _receiver) = tokio::sync::oneshot::channel();
        assert!(
            ProxyFetchCancellationRegistration::register(&cancellations, id, sender).is_err()
        );
    }
    let boundary = format!("{}a", "中".repeat(85));
    assert_eq!(boundary.len(), PROXY_MAX_REQUEST_ID_BYTES);
    let (sender, _receiver) = tokio::sync::oneshot::channel();
    let valid =
        ProxyFetchCancellationRegistration::register(&cancellations, boundary, sender).unwrap();
    drop(valid);
    let registry = lock_proxy_fetch_cancellations(&cancellations);
    assert!(registry.active.is_empty());
    assert!(registry.early_cancelled.is_empty());
    assert!(!registry.overflowed);
}

#[tokio::test]
async fn registered_cancellation_is_checked_before_polling_the_network_request() {
    let cancellations = Mutex::default();
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let registration = ProxyFetchCancellationRegistration::register(
        &cancellations,
        "not-started".into(),
        sender,
    )
    .unwrap();
    cancel_proxy_request(&cancellations, "not-started").unwrap();
    let mut polled = false;
    let request = async {
        polled = true;
        Ok(())
    };
    let result = run_cancellable_proxy_request(receiver, request).await;
    assert_eq!(result.unwrap_err(), "请求已取消");
    assert!(!polled);
    drop(registration);
    assert!(lock_proxy_fetch_cancellations(&cancellations).active.is_empty());
}

#[test]
fn meshy_receipts_ignore_large_task_input_and_drop_other_formats() {
    let raw = serde_json::json!({
        "id":"task_1", "status":"SUCCEEDED", "expires_at": 1_800_000_000_000_u64,
        "consumed_credits":20, "input":{"image_url": "x".repeat(200_000)},
        "output": {"model_urls": {"glb":"https://cdn.example/a.glb", "obj":"hidden"}, "extra": "hidden"}
    });
    let bytes = meshy_receipt(&serde_json::to_vec(&raw).unwrap()).unwrap();
    assert!(bytes.len() < 256);
    let compact: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(compact["id"], "task_1");
    assert_eq!(compact["output"]["model_urls"]["glb"], "https://cdn.example/a.glb");
    assert!(compact.get("input").is_none());
    assert!(compact["output"]["model_urls"].get("obj").is_none());
    assert!(meshy_receipt(br#"{"result":"v1"}"#).is_err());
    let large = serde_json::json!({"id":"t", "status":"x".repeat(VIDEO_TASK_RESPONSE_MAX_BYTES)});
    assert!(meshy_receipt(&serde_json::to_vec(&large).unwrap()).is_err());
}

#[test]
fn model3d_task_requests_are_bounded_and_exact() {
    let base = "https://api.meshy.ai/openapi/v2";
    for site in ["cn", "ai"] {
        for model in ["hitem3d-v2", "hunyuan3d-v3.1"] {
            let url = format!("https://www.runninghub.{site}/openapi/v2/{model}/image-to-3d");
            assert!(is_model3d_task_request(&test_request(url.clone(), "POST")));
            assert!(!is_model3d_task_request(&test_request(format!("{url}/other"), "POST")));
        }
    }
    for action in ["text-to-3d", "image-to-3d", "multi-image-to-3d", "model-edit"] {
        let url = format!("{base}/{action}");
        assert!(is_model3d_task_request(&test_request(url.clone(), "POST")));
        assert!(!is_model3d_task_request(&test_request(url, "GET")));
    }
    for suffix in ["", "abc?a=b", "a/b", "..", "%2F", "任务"] {
        assert!(!is_model3d_task_request(&test_request(format!("{base}/tasks/{suffix}"), "GET")));
    }
    assert!(is_model3d_task_request(&test_request(format!("{base}/tasks/task-1_2"), "GET")));
    assert!(!is_model3d_task_request(&test_request(format!("{base}/tasks/task-1_2"), "POST")));
    for action in ["submit", "query"] {
        let url = format!("https://tokenhub.tencentmaas.com/v1/api/3d/{action}");
        let request = test_request(url.clone(), "POST");
        assert!(is_model3d_task_request(&request));
        assert_eq!(proxy_response_limit(&request).0, 128 * 1024);
        assert!(!is_model3d_task_request(&test_request(url.clone(), "GET")));
        assert!(!is_model3d_task_request(&test_request(format!("{url}?other=1"), "POST")));
    }
}
