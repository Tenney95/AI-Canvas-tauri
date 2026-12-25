//! Generated models only use signed, public HTTPS links. Never attach provider credentials.
use super::{
    download_media_response_to_file, emit_transfer_progress, is_cancelled, wait_media_download,
    AppHandle, FileTransferResult, MEDIA_DOWNLOAD_IDLE_TIMEOUT,
};
use reqwest::{redirect::Policy, Client, Url};
use std::{fs::File, io::Read, net::SocketAddr, path::Path, time::Duration};

const MAX_BYTES: u64 = 64 * 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(15);
const BAD_ADDRESS: &str = "三维模型下载地址不可用";
const BAD_CONTAINER: &str = "下载结果不是完整的 GLB 2.0 文件";

fn public_domain(url: &Url) -> Result<&str, String> {
    let host = url.domain().ok_or(BAD_ADDRESS)?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || url.port().is_some()
        || !host.contains('.')
        || host.ends_with('.')
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || url.as_str().len() > 16 * 1024
    {
        return Err(BAD_ADDRESS.into());
    }
    Ok(host)
}

fn check_addresses(addresses: &[SocketAddr]) -> Result<(), String> {
    if addresses.is_empty()
        || addresses
            .iter()
            .any(|a| a.port() != 443 || crate::assistant_web::is_disallowed_ip(a.ip()))
    {
        return Err(BAD_ADDRESS.into());
    }
    Ok(())
}

/// Resolve and pin each hop separately. A signed link must never reach a private address via
/// a redirect, DNS re-resolution or the system proxy.
async fn pinned_client(url: &Url) -> Result<Client, String> {
    let host = public_domain(url)?;
    let addresses: Vec<_> = tokio::time::timeout(TIMEOUT, tokio::net::lookup_host((host, 443)))
        .await
        .map_err(|_| BAD_ADDRESS)?
        .map_err(|_| BAD_ADDRESS)?
        .collect();
    check_addresses(&addresses)?;
    Client::builder()
        .no_proxy()
        .https_only(true)
        .referer(false)
        .redirect(Policy::none())
        .resolve_to_addrs(host, &addresses)
        .connect_timeout(TIMEOUT)
        .build()
        .map_err(|_| BAD_ADDRESS.into())
}

async fn fetch(url: &str, task_id: &str) -> Result<reqwest::Response, String> {
    let mut current = Url::parse(url).map_err(|_| BAD_ADDRESS)?;
    let mut cancelled = || is_cancelled(task_id);
    for _ in 0..=5 {
        if cancelled()? {
            return Err("文件传输已取消".into());
        }
        let client = pinned_client(&current).await?;
        let response = wait_media_download(
            client.get(current.clone()).send(),
            MEDIA_DOWNLOAD_IDLE_TIMEOUT,
            &mut cancelled,
        )
        .await?;
        if !matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
            return Ok(response);
        }
        let location = response
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok())
            .ok_or(BAD_ADDRESS)?;
        current = current.join(location).map_err(|_| BAD_ADDRESS)?;
    }
    Err("三维模型下载重定向次数超过上限".into())
}

fn check_header(header: &[u8; 20], length: u64) -> Result<(), String> {
    let json_size = u32::from_le_bytes([header[12], header[13], header[14], header[15]]) as u64;
    if !(24..=MAX_BYTES).contains(&length)
        || header[..4] != *b"glTF"
        || header[4..8] != 2_u32.to_le_bytes()
        || header[8..12] != (length as u32).to_le_bytes()
        || header[16..] != *b"JSON"
        || json_size < 4
        || json_size % 4 != 0
        || json_size + 20 > length
    {
        return Err(BAD_CONTAINER.into());
    }
    Ok(())
}

pub(super) fn download(
    app: &AppHandle,
    task_id: &str,
    url: &str,
    destination: &Path,
) -> Result<FileTransferResult, String> {
    if destination.extension().and_then(|s| s.to_str()) != Some("glb") {
        return Err("三维模型下载文件名无效".into());
    }
    let response = tauri::async_runtime::block_on(fetch(url, task_id))?;
    let mut result = download_media_response_to_file(
        task_id,
        response,
        destination,
        Some(MAX_BYTES),
        MEDIA_DOWNLOAD_IDLE_TIMEOUT,
        |path, _| {
            let mut file = File::open(path).map_err(|_| BAD_CONTAINER)?;
            let mut header = [0; 20];
            file.read_exact(&mut header).map_err(|_| BAD_CONTAINER)?;
            check_header(&header, file.metadata().map_err(|_| BAD_CONTAINER)?.len())
        },
        |bytes, total| emit_transfer_progress(app, task_id, bytes, total),
    )?;
    result.content_type = Some("model/gltf-binary".into());
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signed_links_reject_credentials_private_targets_and_downgrades() {
        let start = Url::parse("https://model.example.org/file?sig=transient").unwrap();
        assert!(public_domain(&start).is_ok());
        for hop in [
            "http://model.example.org/a",
            "//user:pw@model.example.org",
            "https://127.0.0.1/file",
            "https://[::1]/",
            "https://a.local/",
            "https://a.example:8443/",
        ] {
            assert!(public_domain(&start.join(hop).unwrap()).is_err());
        }
    }

    #[test]
    fn mixed_public_and_private_dns_results_are_rejected() {
        let public = "8.8.8.8:443".parse().unwrap();
        assert!(check_addresses(&[public]).is_ok());
        assert!(check_addresses(&[]).is_err());
        for addr in [
            "192.168.1.1:443",
            "10.1.1.1:443",
            "169.254.169.254:443",
            "[::ffff:127.0.0.1]:443",
            "[fd00::1]:443",
            "8.8.8.8:80",
        ] {
            assert!(check_addresses(&[public, addr.parse().unwrap()]).is_err());
        }
    }

    #[test]
    fn container_checks_magic_version_length_and_json_chunk_before_publication() {
        let header = *b"glTF\x02\0\0\0\x18\0\0\0\x04\0\0\0JSON";
        assert!(check_header(&header, 24).is_ok());
        for index in [0, 4, 8, 12, 16] {
            let mut changed = header;
            changed[index] ^= 1;
            assert!(check_header(&changed, 24).is_err());
        }
        for length in [0, 23, 25, MAX_BYTES + 1] {
            assert!(check_header(&header, length).is_err());
        }
    }
}
