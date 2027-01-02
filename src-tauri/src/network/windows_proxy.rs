//! Windows 当前用户的手动代理。读取和建连共用同一份配置，避免二次读取失败时静默直连。

use windows::{
    core::{w, PCWSTR},
    Win32::{
        Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS},
        System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD, RRF_RT_REG_SZ},
    },
};

const INTERNET_SETTINGS: PCWSTR =
    w!("Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings");
const READ_ERROR: &str = "读取 Windows 系统代理失败，请检查代理设置后重试";
const CONFIG_ERROR: &str = "系统代理地址无效或协议不受支持，请检查代理设置后重试";

// 可能含代理凭据，只在进程内比较，不输出 Debug 或写入诊断。
#[derive(Default, PartialEq, Eq)]
pub(super) struct Settings {
    http: String,
    https: String,
    bypass: String,
}

impl Settings {
    pub(super) fn read() -> Result<Self, String> {
        #[cfg(test)]
        if let Ok(mock) = super::proxy_http_tests::WINDOWS_PROXY.try_with(Clone::clone) {
            return Self::resolve(mock?, |_| Ok(String::new()));
        }

        // 与 hyper-util 的系统匹配器一致，CGI 环境不采纳代理。
        if std::env::var_os("REQUEST_METHOD").is_some() {
            return Ok(Self::default());
        }
        Self::resolve(manual_proxy()?, |name| match std::env::var(name) {
            Ok(value) => Ok(value),
            Err(std::env::VarError::NotPresent) => Ok(String::new()),
            Err(_) => Err(READ_ERROR.into()),
        })
    }

    pub(super) fn resolve(
        manual: Option<(String, String)>,
        env: impl Fn(&str) -> Result<String, String>,
    ) -> Result<Self, String> {
        let mut settings = Self {
            http: env("HTTP_PROXY")?,
            https: env("HTTPS_PROXY")?,
            bypass: env("NO_PROXY")?,
        };
        if let Some((server, exceptions)) = manual {
            let (http, https) = split_server(&server)?;
            if settings.http.is_empty() {
                settings.http = http.into();
            }
            if settings.https.is_empty() {
                settings.https = https.into();
            }
            if settings.bypass.is_empty() {
                settings.bypass = normalize_windows_bypass(&exceptions);
            }
        }
        let fallback = env("ALL_PROXY")?;
        if settings.http.is_empty() {
            settings.http.clone_from(&fallback);
        }
        if settings.https.is_empty() {
            settings.https = fallback;
        }
        Ok(settings)
    }

    pub(super) fn proxies(&self) -> Result<Vec<reqwest::Proxy>, String> {
        let mut proxies = Vec::new();
        for (value, https) in [(&self.http, false), (&self.https, true)] {
            if value.is_empty() {
                continue;
            }
            let address = if value.contains("://") { value.clone() } else { format!("http://{value}") };
            let url = url::Url::parse(&address).map_err(|_| CONFIG_ERROR)?;
            if !matches!(url.scheme(), "http" | "https") || url.host().is_none()
                || url.port() == Some(0) || value.chars().any(char::is_control)
                || url.path() != "/" || url.query().is_some() || url.fragment().is_some()
            {
                return Err(CONFIG_ERROR.into());
            }
            let proxy = if https { reqwest::Proxy::https(url) } else { reqwest::Proxy::http(url) }
                .map_err(|_| CONFIG_ERROR)?;
            proxies.push(proxy.no_proxy(reqwest::NoProxy::from_string(&self.bypass)));
        }
        Ok(proxies)
    }
}

const WINDOWS_LOCAL_BYPASS_ENTRIES: &[&str] = &[
    "localhost",
    "127.0.0.0/8",
    "::1",
    "10.0.0.0/8",
    "172.16.0.0/12",
    "192.168.0.0/16",
    "100.64.0.0/10",
    "169.254.0.0/16",
    "fe80::/10",
    "fc00::/7",
];

fn ipv4_wildcard_to_cidr(entry: &str) -> Option<String> {
    let prefix = entry.strip_suffix(".*")?;
    let octets: Vec<u8> = prefix
        .split('.')
        .map(|part| part.parse::<u8>().ok())
        .collect::<Option<Vec<_>>>()?;
    match octets.as_slice() {
        [a] => Some(format!("{a}.0.0.0/8")),
        [a, b] => Some(format!("{a}.{b}.0.0/16")),
        [a, b, c] => Some(format!("{a}.{b}.{c}.0/24")),
        _ => None,
    }
}

pub(super) fn normalize_windows_bypass(exceptions: &str) -> String {
    let mut normalized = Vec::new();
    let mut push_unique = |value: String| {
        if !value.is_empty()
            && !normalized
                .iter()
                .any(|existing: &String| existing.eq_ignore_ascii_case(&value))
        {
            normalized.push(value);
        }
    };
    for raw in exceptions.split(';').map(str::trim).filter(|s| !s.is_empty()) {
        if raw.eq_ignore_ascii_case("<local>") {
            for local in WINDOWS_LOCAL_BYPASS_ENTRIES {
                push_unique((*local).into());
            }
        } else if let Some(cidr) = ipv4_wildcard_to_cidr(raw) {
            push_unique(cidr);
        } else {
            push_unique(raw.replace("*.", ""));
        }
    }
    normalized.join(",")
}

// Windows 既可使用一个地址，也可按目标协议分别配置 http=...;https=...。
fn split_server(server: &str) -> Result<(&str, &str), String> {
    let server = server.trim();
    if server.is_empty() {
        return Err(CONFIG_ERROR.into());
    }
    if !server.contains(';') && !server.split_once('=').is_some_and(|(key, _)| {
        matches!(key.trim().to_ascii_lowercase().as_str(), "http" | "https" | "ftp" | "socks")
    }) {
        return Ok((server, server));
    }
    let (mut http, mut https) = ("", "");
    let mut socks = false;
    for part in server.split(';').map(str::trim).filter(|s| !s.is_empty()) {
        let (key, value) = part.split_once('=').ok_or(CONFIG_ERROR)?;
        let value = value.trim();
        if value.is_empty() {
            return Err(CONFIG_ERROR.into());
        }
        match key.trim().to_ascii_lowercase().as_str() {
            "http" => http = value,
            "https" => https = value,
            "ftp" => (),
            "socks" => socks = true,
            _ => return Err(CONFIG_ERROR.into()),
        }
    }
    // 当前构建不支持 SOCKS，不能把需要 SOCKS 回退的目标误当作直连。
    if (http.is_empty() && https.is_empty()) || (socks && (http.is_empty() || https.is_empty())) {
        return Err(CONFIG_ERROR.into());
    }
    Ok((http, https))
}

fn manual_proxy() -> Result<Option<(String, String)>, String> {
    let mut enabled = 0u32;
    let mut bytes = size_of::<u32>() as u32;
    // SAFETY: RRF_RT_REG_DWORD 限制类型，输出缓冲区是已初始化的一个 DWORD。
    let status = unsafe {
        RegGetValueW(HKEY_CURRENT_USER, INTERNET_SETTINGS, w!("ProxyEnable"), RRF_RT_REG_DWORD,
            None, Some((&raw mut enabled).cast()), Some(&mut bytes))
    };
    if status == ERROR_FILE_NOT_FOUND || (status == ERROR_SUCCESS && enabled == 0) {
        return Ok(None);
    }
    if status != ERROR_SUCCESS {
        return Err(READ_ERROR.into());
    }
    let server = read_string(w!("ProxyServer"))?.ok_or(CONFIG_ERROR)?;
    let bypass = read_string(w!("ProxyOverride"))?.unwrap_or_default();
    Ok(Some((server, bypass)))
}

fn read_string(name: PCWSTR) -> Result<Option<String>, String> {
    let mut bytes = 0u32;
    // SAFETY: 先只取字节数，第二次读取时传入等长、对齐的 UTF-16 缓冲区。
    let status = unsafe {
        RegGetValueW(HKEY_CURRENT_USER, INTERNET_SETTINGS, name, RRF_RT_REG_SZ,
            None, None, Some(&mut bytes))
    };
    if status == ERROR_FILE_NOT_FOUND {
        return Ok(None);
    }
    if status != ERROR_SUCCESS || !(2..=131_072).contains(&bytes) || bytes % 2 != 0 {
        return Err(READ_ERROR.into());
    }
    let mut buf = vec![0u16; (bytes / 2) as usize];
    let status = unsafe {
        RegGetValueW(HKEY_CURRENT_USER, INTERNET_SETTINGS, name, RRF_RT_REG_SZ,
            None, Some(buf.as_mut_ptr().cast()), Some(&mut bytes))
    };
    if status != ERROR_SUCCESS || bytes % 2 != 0 {
        return Err(READ_ERROR.into());
    }
    buf.truncate((bytes / 2) as usize);
    let text = String::from_utf16(&buf).map_err(|_| READ_ERROR)?;
    Ok(Some(text.trim_end_matches('\0').into()))
}
