//! Bounded process lifecycle and dual-SHA-256 executable verification for
//! generic local external CLI agents.
//!
//! Supports both native executables and Node.js npm CLI wrappers (resolved
//! statically to a verified `node` binary + entry `.js`/`.mjs`/`.cjs` script,
//! launched directly without invoking `cmd.exe` or any shell).
//! This provides process lifecycle containment and binary digest locking,
//! NOT an OS sandbox.
use super::external_agent_contract::{MAX_FRAME_BYTES, MAX_STREAM_BYTES};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{BufRead, BufReader, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc,
    },
    thread,
    time::{Duration, Instant},
};
#[cfg(unix)]
use std::os::unix::process::CommandExt;
#[cfg(windows)]
use std::os::windows::{
    fs::{MetadataExt, OpenOptionsExt},
    process::CommandExt,
};

#[cfg(windows)]
use crate::process_job::ProcessJob;

const MAX_NATIVE_BINARY_BYTES: u64 = 512 * 1024 * 1024;
const MAX_SCRIPT_BYTES: u64 = 32 * 1024 * 1024;
#[cfg(any(windows, target_os = "macos"))]
const MAX_CMD_WRAPPER_BYTES: u64 = 16 * 1024;
const MAX_STDERR_BYTES: usize = 256 * 1024;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum LaunchTarget {
    Native {
        executable: PathBuf,
        digest: String,
    },
    NodeScript {
        node_executable: PathBuf,
        node_digest: String,
        script_path: PathBuf,
        script_digest: String,
    },
}

pub fn strip_windows_verbatim(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(raw) = path.to_str() {
            if let Some(rest) = raw.strip_prefix(r"\\?\") {
                let bytes = rest.as_bytes();
                if bytes.len() >= 3
                    && bytes[0].is_ascii_alphabetic()
                    && bytes[1] == b':'
                    && (bytes[2] == b'\\' || bytes[2] == b'/')
                {
                    return PathBuf::from(rest);
                }
            }
        }
    }
    path.to_path_buf()
}

impl LaunchTarget {
    pub fn fingerprint_material(&self) -> String {
        match self {
            Self::Native { executable, digest } => {
                format!("native:{}:{}", executable.to_string_lossy(), digest)
            }
            Self::NodeScript {
                node_executable,
                node_digest,
                script_path,
                script_digest,
            } => format!(
                "node:{}:{}:{}:{}",
                node_executable.to_string_lossy(),
                node_digest,
                script_path.to_string_lossy(),
                script_digest
            ),
        }
    }

    pub fn confirmation_summary(&self) -> String {
        match self {
            Self::Native { executable, digest } => {
                format!(
                    "程序：{}\nSHA-256：{}",
                    strip_windows_verbatim(executable).display(),
                    digest
                )
            }
            Self::NodeScript {
                node_executable,
                node_digest,
                script_path,
                script_digest,
            } => format!(
                "Node 程序：{}\nNode SHA-256：{}\nCLI 入口脚本：{}\n脚本 SHA-256：{}",
                strip_windows_verbatim(node_executable).display(),
                node_digest,
                strip_windows_verbatim(script_path).display(),
                script_digest
            ),
        }
    }
}

pub fn is_link(metadata: &fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        false
    }
}

fn valid_hex_digest(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn hash_file(file: &mut File, max_bytes: u64) -> Result<String, String> {
    file.seek(SeekFrom::Start(0))
        .map_err(|_| "EXTERNAL_AGENT_EXECUTABLE_UNAVAILABLE")?;
    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    let mut total = 0_u64;
    loop {
        let count = file
            .read(&mut buffer)
            .map_err(|_| "EXTERNAL_AGENT_EXECUTABLE_UNAVAILABLE")?;
        if count == 0 {
            break;
        }
        total = total.saturating_add(count as u64);
        if total > max_bytes {
            return Err("EXTERNAL_AGENT_EXECUTABLE_REJECTED".into());
        }
        hasher.update(&buffer[..count]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

fn open_checked_regular_file(path: &Path, max_bytes: u64) -> Result<File, String> {
    if !path.is_absolute() {
        return Err("EXTERNAL_AGENT_EXECUTABLE_REJECTED".into());
    }
    let metadata =
        fs::symlink_metadata(path).map_err(|_| "EXTERNAL_AGENT_EXECUTABLE_UNAVAILABLE")?;
    if !metadata.is_file() || is_link(&metadata) || metadata.len() > max_bytes {
        return Err("EXTERNAL_AGENT_EXECUTABLE_REJECTED".into());
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    options.share_mode(0x00000001).custom_flags(0x00200000);
    let file = options
        .open(path)
        .map_err(|_| "EXTERNAL_AGENT_EXECUTABLE_UNAVAILABLE")?;
    let opened = file
        .metadata()
        .map_err(|_| "EXTERNAL_AGENT_EXECUTABLE_UNAVAILABLE")?;
    if !opened.is_file() || is_link(&opened) || opened.len() > max_bytes {
        return Err("EXTERNAL_AGENT_EXECUTABLE_REJECTED".into());
    }
    Ok(file)
}

fn is_native_magic(file: &mut File) -> Result<bool, String> {
    file.seek(SeekFrom::Start(0))
        .map_err(|_| "EXTERNAL_AGENT_EXECUTABLE_UNAVAILABLE")?;
    let mut magic = [0_u8; 4];
    if file.read_exact(&mut magic).is_err() {
        return Ok(false);
    }
    file.seek(SeekFrom::Start(0))
        .map_err(|_| "EXTERNAL_AGENT_EXECUTABLE_UNAVAILABLE")?;
    #[cfg(windows)]
    let native = magic.starts_with(b"MZ");
    #[cfg(target_os = "linux")]
    let native = magic == [0x7f, b'E', b'L', b'F'];
    #[cfg(target_os = "macos")]
    let native = matches!(
        magic,
        [0xcf, 0xfa, 0xed, 0xfe]
            | [0xfe, 0xed, 0xfa, 0xcf]
            | [0xca, 0xfe, 0xba, 0xbe]
            | [0xca, 0xfe, 0xba, 0xbf]
    );
    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    let native = false;
    Ok(native)
}

fn is_js_script_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| {
            ext.eq_ignore_ascii_case("js")
                || ext.eq_ignore_ascii_case("mjs")
                || ext.eq_ignore_ascii_case("cjs")
        })
}

fn has_node_shebang(file: &mut File) -> Result<bool, String> {
    file.seek(SeekFrom::Start(0))
        .map_err(|_| "EXTERNAL_AGENT_EXECUTABLE_UNAVAILABLE")?;
    let mut head = [0_u8; 128];
    let count = file
        .read(&mut head)
        .map_err(|_| "EXTERNAL_AGENT_EXECUTABLE_UNAVAILABLE")?;
    file.seek(SeekFrom::Start(0))
        .map_err(|_| "EXTERNAL_AGENT_EXECUTABLE_UNAVAILABLE")?;
    let line = std::str::from_utf8(&head[..count])
        .ok()
        .and_then(|s| s.lines().next())
        .unwrap_or_default();
    Ok(line.starts_with("#!") && line.to_ascii_lowercase().contains("node"))
}

#[cfg(windows)]
pub fn windows_registry_path(
    hive: windows::Win32::System::Registry::HKEY,
    subkey: &str,
) -> Option<std::ffi::OsString> {
    use std::ffi::{OsStr, OsString};
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use windows::{
        core::PCWSTR,
        Win32::{
            Foundation::ERROR_SUCCESS,
            System::Registry::{
                RegGetValueW, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ, RRF_ZEROONFAILURE,
            },
        },
    };
    const MAX_PATH_BYTES: u32 = 128 * 1024;
    let subkey_wide: Vec<u16> = OsStr::new(subkey)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let value_wide: Vec<u16> = OsStr::new("Path")
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let flags = RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | RRF_ZEROONFAILURE;
    let mut byte_count = 0u32;
    let first = unsafe {
        RegGetValueW(
            hive,
            PCWSTR(subkey_wide.as_ptr()),
            PCWSTR(value_wide.as_ptr()),
            flags,
            None,
            None,
            Some(&mut byte_count),
        )
    };
    if first != ERROR_SUCCESS
        || byte_count == 0
        || byte_count > MAX_PATH_BYTES
        || byte_count % 2 != 0
    {
        return None;
    }
    let mut buffer = vec![0u16; (byte_count / 2) as usize];
    let second = unsafe {
        RegGetValueW(
            hive,
            PCWSTR(subkey_wide.as_ptr()),
            PCWSTR(value_wide.as_ptr()),
            flags,
            None,
            Some(buffer.as_mut_ptr().cast()),
            Some(&mut byte_count),
        )
    };
    if second != ERROR_SUCCESS || byte_count % 2 != 0 {
        return None;
    }
    let written = (byte_count / 2) as usize;
    if written > buffer.len() {
        return None;
    }
    buffer.truncate(written);
    while buffer.last() == Some(&0) {
        buffer.pop();
    }
    if buffer.is_empty() {
        return None;
    }
    Some(OsString::from_wide(&buffer))
}

pub fn search_path_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths).filter(|p| p.is_absolute()) {
            if !dirs.contains(&dir) {
                dirs.push(dir);
            }
        }
    }
    #[cfg(windows)]
    {
        use windows::Win32::System::Registry::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
        for (hive, subkey) in [
            (HKEY_CURRENT_USER, "Environment"),
            (
                HKEY_LOCAL_MACHINE,
                r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment",
            ),
        ] {
            if let Some(paths) = windows_registry_path(hive, subkey) {
                for dir in std::env::split_paths(&paths).filter(|p| p.is_absolute()) {
                    if !dirs.contains(&dir) {
                        dirs.push(dir);
                    }
                }
            }
        }
        if let Some(appdata) = std::env::var_os("APPDATA") {
            let npm_dir = PathBuf::from(appdata).join("npm");
            if !dirs.contains(&npm_dir) {
                dirs.push(npm_dir);
            }
        }
        if let Some(local_appdata) = std::env::var_os("LOCALAPPDATA") {
            for candidate in [
                PathBuf::from(&local_appdata).join("pnpm"),
                PathBuf::from(&local_appdata).join("Programs").join("nodejs"),
                PathBuf::from(&local_appdata).join("Volta").join("bin"),
                PathBuf::from(&local_appdata)
                    .join("doubao-cli")
                    .join("app")
                    .join("current"),
            ] {
                if !dirs.contains(&candidate) {
                    dirs.push(candidate);
                }
            }
        }
        if let Some(profile) = std::env::var_os("USERPROFILE") {
            for candidate in [
                PathBuf::from(&profile).join(".local").join("bin"),
                PathBuf::from(&profile).join(".bun").join("bin"),
                PathBuf::from(&profile).join(".volta").join("bin"),
                PathBuf::from(&profile).join("scoop").join("shims"),
            ] {
                if !dirs.contains(&candidate) {
                    dirs.push(candidate);
                }
            }
        }
    }
    #[cfg(not(windows))]
    {
        if let Some(home) = std::env::var_os("HOME") {
            for candidate in [
                PathBuf::from(&home).join(".local").join("bin"),
                PathBuf::from(&home).join(".npm-global").join("bin"),
                PathBuf::from(&home).join(".volta").join("bin"),
                PathBuf::from(&home).join(".bun").join("bin"),
                PathBuf::from(&home).join(".opencode").join("bin"),
            ] {
                if !dirs.contains(&candidate) {
                    dirs.push(candidate);
                }
            }
        }
        for candidate in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"] {
            let dir = PathBuf::from(candidate);
            if !dirs.contains(&dir) {
                dirs.push(dir);
            }
        }
    }
    dirs
}

fn find_node_executable(preferred_dir: Option<&Path>) -> Result<PathBuf, String> {
    let binary_name = if cfg!(windows) { "node.exe" } else { "node" };
    let mut candidates = Vec::new();
    if let Some(dir) = preferred_dir {
        candidates.push(dir.join(binary_name));
    }
    for dir in search_path_dirs() {
        candidates.push(dir.join(binary_name));
    }
    #[cfg(windows)]
    {
        for key in ["ProgramFiles", "ProgramFiles(x86)"] {
            if let Some(root) = std::env::var_os(key) {
                candidates.push(PathBuf::from(root).join("nodejs").join(binary_name));
            }
        }
    }
    for candidate in candidates {
        let Ok(canonical) = candidate.canonicalize() else {
            continue;
        };
        if let Ok(mut file) = open_checked_regular_file(&canonical, MAX_NATIVE_BINARY_BYTES) {
            if is_native_magic(&mut file).unwrap_or(false) {
                return Ok(canonical);
            }
        }
    }
    Err("EXTERNAL_AGENT_EXECUTABLE_REJECTED".into())
}

#[cfg(any(target_os = "macos", all(unix, test)))]
fn local_node_cmd_entry(line: &str) -> Option<&str> {
    // npm puts the Node invocation after "endLocal & ... &". Ignore examples in echo and REM lines.
    let line = line.trim_start_matches('@');
    let (mut program, mut args) = line.split_once(char::is_whitespace)?;
    if program.eq_ignore_ascii_case("endlocal") {
        let (_, command) = line.rsplit_once(" & ")?;
        (program, args) = command.trim_start().split_once(char::is_whitespace)?;
    }
    let program = program
        .trim_matches('"')
        .to_ascii_lowercase()
        .replace('/', "\\");
    if !matches!(
        program.as_str(),
        "node" | "node.exe" | "%_prog%" | r"%dp0%\node.exe" | r"%~dp0\node.exe" | "%~dp0node.exe"
    ) {
        return None;
    }
    let args = args.trim_start();
    if let Some(quoted) = args.strip_prefix('"') {
        Some(quoted.split_once('"')?.0)
    } else {
        args.split_whitespace().next()
    }
}

/// Statically parse a Windows npm/pnpm/yarn `.cmd` shim to locate the real
/// Node.js CLI entrypoint (`.js`/`.mjs`/`.cjs` or extensionless `node_modules`
/// bin script verified by shebang) without ever executing the `.cmd` script.
#[cfg(any(windows, target_os = "macos", test))]
pub fn parse_npm_cmd_script_entry(cmd_dir: &Path, content: &str) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    for line in content.lines() {
        let trimmed = line.trim();
        #[cfg(unix)]
        if cmd_dir.is_absolute() {
            candidates.extend(local_node_cmd_entry(trimmed));
            continue;
        }
        let upper = trimmed.to_ascii_uppercase();
        if trimmed.is_empty()
            || trimmed.starts_with("::")
            || upper.starts_with("REM ")
            || upper.starts_with("SET ")
        {
            continue;
        }
        // Extract quoted segments first (standard npm/pnpm/yarn shim style).
        let mut remainder = trimmed;
        while let Some(start) = remainder.find('"') {
            let after = &remainder[start + 1..];
            let Some(end) = after.find('"') else {
                break;
            };
            candidates.push(&after[..end]);
            remainder = &after[end + 1..];
        }
        // Also inspect unquoted whitespace tokens as fallback.
        for token in trimmed.split_whitespace() {
            let unquoted = token.trim_matches('"');
            if !unquoted.is_empty() {
                candidates.push(unquoted);
            }
        }
    }
    let windows_absolute = |path: &str| {
        let bytes = path.as_bytes();
        path.starts_with(r"\\")
            || path.starts_with("//")
            || (bytes.len() >= 3
                && bytes[0].is_ascii_alphabetic()
                && bytes[1] == b':'
                && matches!(bytes[2], b'\\' | b'/'))
    };
    let expand_candidate = |raw: &str| -> Option<PathBuf> {
        let entry = if raw.get(..5).is_some_and(|prefix| {
            prefix.eq_ignore_ascii_case("%dp0%") || prefix.eq_ignore_ascii_case("%~dp0")
        }) {
            raw[5..].trim_start_matches(['\\', '/'])
        } else {
            raw
        };
        #[cfg(unix)]
        if cmd_dir.is_absolute() {
            // Translate the shim's path only. The local directory may itself contain a backslash.
            if entry.starts_with('\\') || entry.starts_with("//") || entry.contains([':', '%']) {
                return None;
            }
            return Some(cmd_dir.join(entry.replace('\\', "/")));
        }
        // A Windows path still has Windows separators when parsed on a Mac.
        if windows_absolute(entry) {
            return Some(PathBuf::from(entry));
        }
        let dir = cmd_dir.to_string_lossy();
        if !cfg!(windows) && windows_absolute(&dir) {
            let base = dir.trim_end_matches(['\\', '/']);
            return Some(PathBuf::from(format!(r"{base}\{entry}")));
        }
        Some(cmd_dir.join(entry))
    };
    for raw in &candidates {
        let lower = raw.to_ascii_lowercase();
        if lower.ends_with(".js") || lower.ends_with(".mjs") || lower.ends_with(".cjs") {
            return expand_candidate(raw);
        }
    }
    for raw in &candidates {
        let lower = raw.to_ascii_lowercase();
        let in_node_modules = lower.contains("node_modules\\") || lower.contains("node_modules/");
        let forbidden_ext = [
            ".exe", ".cmd", ".bat", ".com", ".ps1", ".sh", ".dll", ".node", ".json",
        ]
        .iter()
        .any(|ext| lower.ends_with(ext));
        if in_node_modules && !forbidden_ext && !lower.ends_with('\\') && !lower.ends_with('/') {
            return expand_candidate(raw);
        }
    }
    None
}

/// Resolve a user-selected or PATH-detected file into a locked `LaunchTarget`.
pub fn resolve_launch_target(path: &Path) -> Result<LaunchTarget, String> {
    if !path.is_absolute() {
        return Err("EXTERNAL_AGENT_EXECUTABLE_REJECTED".into());
    }

    // Read the wrapper as data and run the verified entry with the local Node binary.
    #[cfg(any(windows, target_os = "macos"))]
    if path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd"))
    {
        let canonical_cmd = path
            .canonicalize()
            .map_err(|_| "EXTERNAL_AGENT_EXECUTABLE_UNAVAILABLE")?;
        let cmd_dir = canonical_cmd
            .parent()
            .ok_or("EXTERNAL_AGENT_EXECUTABLE_REJECTED")?;
        let mut cmd_file = open_checked_regular_file(&canonical_cmd, MAX_CMD_WRAPPER_BYTES)?;
        let mut content = String::new();
        cmd_file
            .read_to_string(&mut content)
            .map_err(|_| "EXTERNAL_AGENT_EXECUTABLE_REJECTED")?;
        let entry = parse_npm_cmd_script_entry(cmd_dir, &content)
            .ok_or("EXTERNAL_AGENT_EXECUTABLE_REJECTED")?;
        let canonical_script = entry
            .canonicalize()
            .map_err(|_| "EXTERNAL_AGENT_EXECUTABLE_REJECTED")?;
        let mut script_file = open_checked_regular_file(&canonical_script, MAX_SCRIPT_BYTES)?;
        if !is_js_script_extension(&canonical_script) && !has_node_shebang(&mut script_file)? {
            return Err("EXTERNAL_AGENT_EXECUTABLE_REJECTED".into());
        }
        let script_digest = hash_file(&mut script_file, MAX_SCRIPT_BYTES)?;
        let node_executable = find_node_executable(Some(cmd_dir))?;
        let mut node_file = open_checked_regular_file(&node_executable, MAX_NATIVE_BINARY_BYTES)?;
        if !is_native_magic(&mut node_file)? {
            return Err("EXTERNAL_AGENT_EXECUTABLE_REJECTED".into());
        }
        let node_digest = hash_file(&mut node_file, MAX_NATIVE_BINARY_BYTES)?;
        return Ok(LaunchTarget::NodeScript {
            node_executable,
            node_digest,
            script_path: canonical_script,
            script_digest,
        });
    }

    let canonical = path
        .canonicalize()
        .map_err(|_| "EXTERNAL_AGENT_EXECUTABLE_UNAVAILABLE")?;
    let mut file = open_checked_regular_file(&canonical, MAX_NATIVE_BINARY_BYTES)?;
    if is_native_magic(&mut file)? {
        let digest = hash_file(&mut file, MAX_NATIVE_BINARY_BYTES)?;
        return Ok(LaunchTarget::Native {
            executable: canonical,
            digest,
        });
    }

    // Direct Node.js CLI entry script (e.g. symlink-resolved npm bin on Unix or selected `.js` on Windows).
    if is_js_script_extension(&canonical) || has_node_shebang(&mut file)? {
        let meta = file
            .metadata()
            .map_err(|_| "EXTERNAL_AGENT_EXECUTABLE_UNAVAILABLE")?;
        if meta.len() > MAX_SCRIPT_BYTES {
            return Err("EXTERNAL_AGENT_EXECUTABLE_REJECTED".into());
        }
        let script_digest = hash_file(&mut file, MAX_SCRIPT_BYTES)?;
        let node_executable = find_node_executable(canonical.parent())?;
        let mut node_file = open_checked_regular_file(&node_executable, MAX_NATIVE_BINARY_BYTES)?;
        if !is_native_magic(&mut node_file)? {
            return Err("EXTERNAL_AGENT_EXECUTABLE_REJECTED".into());
        }
        let node_digest = hash_file(&mut node_file, MAX_NATIVE_BINARY_BYTES)?;
        return Ok(LaunchTarget::NodeScript {
            node_executable,
            node_digest,
            script_path: canonical,
            script_digest,
        });
    }

    Err("EXTERNAL_AGENT_EXECUTABLE_REJECTED".into())
}

/// Re-verify SHA-256 digests and file invariants of a registered `LaunchTarget`.
pub fn verify_launch_target(target: &LaunchTarget) -> Result<Vec<File>, String> {
    match target {
        LaunchTarget::Native { executable, digest } => {
            if !valid_hex_digest(digest) {
                return Err("EXTERNAL_AGENT_REGISTRATION_CORRUPT".into());
            }
            let mut file = open_checked_regular_file(executable, MAX_NATIVE_BINARY_BYTES)
                .map_err(|_| "EXTERNAL_AGENT_IDENTITY_CHANGED")?;
            if !is_native_magic(&mut file)? {
                return Err("EXTERNAL_AGENT_IDENTITY_CHANGED".into());
            }
            let actual = hash_file(&mut file, MAX_NATIVE_BINARY_BYTES)
                .map_err(|_| "EXTERNAL_AGENT_IDENTITY_CHANGED")?;
            if actual != *digest {
                return Err("EXTERNAL_AGENT_IDENTITY_CHANGED".into());
            }
            Ok(vec![file])
        }
        LaunchTarget::NodeScript {
            node_executable,
            node_digest,
            script_path,
            script_digest,
        } => {
            if !valid_hex_digest(node_digest) || !valid_hex_digest(script_digest) {
                return Err("EXTERNAL_AGENT_REGISTRATION_CORRUPT".into());
            }
            let mut node_file =
                open_checked_regular_file(node_executable, MAX_NATIVE_BINARY_BYTES)
                    .map_err(|_| "EXTERNAL_AGENT_IDENTITY_CHANGED")?;
            if !is_native_magic(&mut node_file)? {
                return Err("EXTERNAL_AGENT_IDENTITY_CHANGED".into());
            }
            let actual_node = hash_file(&mut node_file, MAX_NATIVE_BINARY_BYTES)
                .map_err(|_| "EXTERNAL_AGENT_IDENTITY_CHANGED")?;
            if actual_node != *node_digest {
                return Err("EXTERNAL_AGENT_IDENTITY_CHANGED".into());
            }

            let mut script_file = open_checked_regular_file(script_path, MAX_SCRIPT_BYTES)
                .map_err(|_| "EXTERNAL_AGENT_IDENTITY_CHANGED")?;
            let actual_script = hash_file(&mut script_file, MAX_SCRIPT_BYTES)
                .map_err(|_| "EXTERNAL_AGENT_IDENTITY_CHANGED")?;
            if actual_script != *script_digest {
                return Err("EXTERNAL_AGENT_IDENTITY_CHANGED".into());
            }
            Ok(vec![node_file, script_file])
        }
    }
}

pub struct ExternalAgentProcess {
    child: Option<Child>,
    _leases: Vec<File>,
    input: Option<mpsc::SyncSender<Vec<u8>>>,
    output: mpsc::Receiver<Result<Vec<u8>, String>>,
    stderr_exceeded: Arc<AtomicBool>,
    #[cfg(windows)]
    job: ProcessJob,
}

fn apply_cli_session_env(command: &mut Command, cwd: &Path) {
    command.env_clear();
    command.env("TEMP", cwd);
    command.env("TMP", cwd);
    command.env("TMPDIR", cwd);
    command.env("NO_COLOR", "1");
    command.env("CI", "1");
    command.env("DISABLE_AUTOUPDATER", "1");
    command.env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1");

    #[cfg(windows)]
    let allowlist: &[&str] = &[
        "SystemRoot",
        "SystemDrive",
        "WINDIR",
        "USERPROFILE",
        "HOME",
        "HOMEDRIVE",
        "HOMEPATH",
        "APPDATA",
        "LOCALAPPDATA",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "XDG_CACHE_HOME",
        "PATH",
        "PATHEXT",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "no_proxy",
        "SSL_CERT_FILE",
        "NODE_EXTRA_CA_CERTS",
    ];
    #[cfg(not(windows))]
    let allowlist: &[&str] = &[
        "HOME",
        "USER",
        "LOGNAME",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "XDG_CACHE_HOME",
        "XDG_RUNTIME_DIR",
        "DBUS_SESSION_BUS_ADDRESS",
        "PATH",
        "LANG",
        "LC_ALL",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "no_proxy",
        "SSL_CERT_FILE",
        "NODE_EXTRA_CA_CERTS",
    ];

    for key in allowlist {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
}

impl ExternalAgentProcess {
    pub fn spawn(
        target: &LaunchTarget,
        args: &[String],
        cwd: &Path,
        isolated_env: bool,
    ) -> Result<Self, String> {
        let leases = verify_launch_target(target)?;
        let launch_cwd = strip_windows_verbatim(cwd);
        let mut command = match target {
            LaunchTarget::Native { executable, .. } => {
                let mut cmd = Command::new(strip_windows_verbatim(executable));
                cmd.args(args);
                cmd
            }
            LaunchTarget::NodeScript {
                node_executable,
                script_path,
                ..
            } => {
                let mut cmd = Command::new(strip_windows_verbatim(node_executable));
                cmd.arg(strip_windows_verbatim(script_path));
                cmd.args(args);
                cmd
            }
        };
        command
            .current_dir(&launch_cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        if isolated_env {
            command
                .env_clear()
                .env("HOME", &launch_cwd)
                .env("USERPROFILE", &launch_cwd)
                .env("APPDATA", &launch_cwd)
                .env("LOCALAPPDATA", &launch_cwd)
                .env("XDG_CONFIG_HOME", &launch_cwd)
                .env("XDG_DATA_HOME", &launch_cwd)
                .env("TEMP", &launch_cwd)
                .env("TMP", &launch_cwd)
                .env("TMPDIR", &launch_cwd)
                .env("NO_COLOR", "1");
            #[cfg(windows)]
            for key in ["SystemRoot", "SystemDrive", "WINDIR"] {
                if let Some(value) = std::env::var_os(key) {
                    command.env(key, value);
                }
            }
        } else {
            apply_cli_session_env(&mut command, &launch_cwd);
        }

        #[cfg(windows)]
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW; direct exec without shell.
        #[cfg(unix)]
        command.process_group(0);

        let mut child = command
            .spawn()
            .map_err(|_| "EXTERNAL_AGENT_PROCESS_START_FAILED")?;
        #[cfg(windows)]
        let job = match ProcessJob::attach(&child)
            .map_err(|_| "EXTERNAL_AGENT_PROCESS_CONTAINMENT_FAILED".to_string())
        {
            Ok(job) => job,
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(error);
            }
        };
        let (Some(stdin), Some(stdout), Some(stderr)) =
            (child.stdin.take(), child.stdout.take(), child.stderr.take())
        else {
            let _ = child.kill();
            thread::spawn(move || {
                let _leases = leases;
                let _ = child.wait();
            });
            return Err("EXTERNAL_AGENT_PROCESS_PIPE_FAILED".into());
        };

        let (input, writer) = mpsc::sync_channel::<Vec<u8>>(16);
        thread::spawn(move || {
            let mut stdin = stdin;
            while let Ok(bytes) = writer.recv() {
                if stdin.write_all(&bytes).and_then(|_| stdin.flush()).is_err() {
                    break;
                }
            }
            drop(stdin);
        });

        let (sender, output) = mpsc::sync_channel(64);
        thread::spawn(move || read_frames(stdout, sender));

        let stderr_exceeded = Arc::new(AtomicBool::new(false));
        let limit = Arc::clone(&stderr_exceeded);
        thread::spawn(move || {
            let mut reader = stderr;
            let mut buffer = [0_u8; 4096];
            let mut bytes = 0_usize;
            while let Ok(count) = reader.read(&mut buffer) {
                if count == 0 {
                    break;
                }
                bytes = bytes.saturating_add(count);
                if bytes > MAX_STDERR_BYTES {
                    limit.store(true, Ordering::Release);
                    break;
                }
            }
        });

        Ok(Self {
            child: Some(child),
            _leases: leases,
            input: Some(input),
            output,
            stderr_exceeded,
            #[cfg(windows)]
            job,
        })
    }

    pub fn send_json(&self, value: &serde_json::Value) -> Result<(), String> {
        let mut bytes = serde_json::to_vec(value).map_err(|_| "EXTERNAL_AGENT_PROTOCOL_INVALID")?;
        if bytes.len() > MAX_FRAME_BYTES {
            return Err("EXTERNAL_AGENT_INPUT_LIMIT".into());
        }
        bytes.push(b'\n');
        self.send_raw(bytes)
    }

    pub fn send_raw(&self, bytes: Vec<u8>) -> Result<(), String> {
        let Some(tx) = self.input.as_ref() else {
            return Err("EXTERNAL_AGENT_PROCESS_PIPE_FAILED".into());
        };
        tx.send(bytes)
            .map_err(|_| "EXTERNAL_AGENT_PROCESS_PIPE_FAILED".into())
    }

    pub fn close_stdin(&mut self) {
        self.input.take();
    }

    pub fn receive(&self, timeout: Duration) -> Result<Option<Vec<u8>>, String> {
        if self.stderr_exceeded.load(Ordering::Acquire) {
            return Err("EXTERNAL_AGENT_STDERR_LIMIT".into());
        }
        match self.output.recv_timeout(timeout) {
            Ok(line) => line.map(Some),
            Err(mpsc::RecvTimeoutError::Timeout) => Ok(None),
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                Err("EXTERNAL_AGENT_PROCESS_DISCONNECTED".into())
            }
        }
    }

    pub fn exited(&mut self) -> Result<Option<bool>, String> {
        self.child
            .as_mut()
            .ok_or("EXTERNAL_AGENT_PROCESS_DISCONNECTED")?
            .try_wait()
            .map(|status| status.map(|value| value.success()))
            .map_err(|_| "EXTERNAL_AGENT_PROCESS_WAIT_FAILED".into())
    }

    pub fn terminate(&mut self) {
        self.input.take();
        if let Some(child) = self.child.as_mut() {
            #[cfg(windows)]
            self.job.terminate();
            #[cfg(unix)]
            {
                unsafe extern "C" {
                    fn kill(pid: i32, signal: i32) -> i32;
                }
                if let Ok(pid) = i32::try_from(child.id()) {
                    unsafe {
                        let _ = kill(-pid, 9);
                    }
                }
            }
            let _ = child.kill();
        }
    }
}

impl Drop for ExternalAgentProcess {
    fn drop(&mut self) {
        self.terminate();
        if let Some(mut child) = self.child.take() {
            let deadline = Instant::now() + Duration::from_millis(500);
            loop {
                match child.try_wait() {
                    Ok(Some(_)) => return,
                    Ok(None) if Instant::now() < deadline => {
                        thread::sleep(Duration::from_millis(5))
                    }
                    Ok(None) | Err(_) => break,
                }
            }
            let leases = std::mem::take(&mut self._leases);
            thread::spawn(move || {
                let _leases = leases;
                let _ = child.wait();
            });
        }
    }
}

fn read_frames(stdout: impl Read, sender: mpsc::SyncSender<Result<Vec<u8>, String>>) {
    let mut reader = BufReader::new(stdout);
    let mut frame = Vec::new();
    let mut total = 0_usize;
    loop {
        let chunk = match reader.fill_buf() {
            Ok([]) => {
                if !frame.is_empty() {
                    let _ = sender.send(Ok(frame));
                }
                return;
            }
            Ok(chunk) => chunk,
            Err(_) => {
                let _ = sender.send(Err("EXTERNAL_AGENT_PROCESS_PIPE_FAILED".into()));
                return;
            }
        };
        let consumed = chunk
            .iter()
            .position(|byte| *byte == b'\n')
            .map_or(chunk.len(), |index| index + 1);
        total = total.saturating_add(consumed);
        if frame.len() + consumed > MAX_FRAME_BYTES || total > MAX_STREAM_BYTES {
            let _ = sender.send(Err("EXTERNAL_AGENT_PROTOCOL_LIMIT".into()));
            return;
        }
        let complete = chunk[consumed - 1] == b'\n';
        frame.extend_from_slice(&chunk[..consumed]);
        reader.consume(consumed);
        if complete && sender.send(Ok(std::mem::take(&mut frame))).is_err() {
            return;
        }
    }
}

pub fn run_probe_command(
    target: &LaunchTarget,
    args: &[&str],
    cwd: &Path,
    timeout: Duration,
    max_bytes: usize,
) -> Result<String, String> {
    let owned: Vec<String> = args.iter().map(|s| (*s).to_owned()).collect();
    // Use the allowlisted CLI session env (same as ACP probe/execution) instead of
    // overriding HOME/USERPROFILE/LOCALAPPDATA/XDG_DATA_HOME with the empty temp dir.
    // Two-layer CLIs such as Doubao CLI 2.x resolve their downloaded runtime and app
    // data dir via those user-directory variables even for `--version`.
    let mut process = ExternalAgentProcess::spawn(target, &owned, cwd, false)?;
    process.close_stdin();
    let deadline = Instant::now() + timeout;
    let mut stdout = Vec::new();
    while Instant::now() < deadline {
        match process.receive(Duration::from_millis(30)) {
            Ok(Some(line)) => {
                if stdout.len() < max_bytes {
                    let remain = max_bytes - stdout.len();
                    let take = remain.min(line.len());
                    stdout.extend_from_slice(&line[..take]);
                }
            }
            Ok(None) => {}
            Err(error) if error == "EXTERNAL_AGENT_PROCESS_DISCONNECTED" => {
                if let Some(success) = process.exited()? {
                    if !success {
                        return Err("EXTERNAL_AGENT_VERSION_UNSUPPORTED".into());
                    }
                    let text = std::str::from_utf8(&stdout)
                        .map_err(|_| "EXTERNAL_AGENT_VERSION_UNSUPPORTED")?;
                    return Ok(text.to_owned());
                }
                thread::sleep(Duration::from_millis(5));
            }
            Err(error) => return Err(error),
        }
    }
    Err("EXTERNAL_AGENT_TIMEOUT".into())
}

pub fn probe_version(target: &LaunchTarget, cwd: &Path) -> Result<String, String> {
    let text = run_probe_command(target, &["--version"], cwd, Duration::from_secs(12), 4096)?;
    super::external_agent_contract::validate_version(&text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_standard_windows_npm_cmd_shim() {
        let dir = Path::new(r"C:\Users\demo\AppData\Roaming\npm");
        let shim = r#"@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0
IF EXIST "%dp0%\node.exe" (
  SET "_prog=%dp0%\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)
endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\node_modules\opencode-ai\bin\opencode.js" %*
"#;
        let parsed = parse_npm_cmd_script_entry(dir, shim).unwrap();
        assert_eq!(
            parsed,
            PathBuf::from(r"C:\Users\demo\AppData\Roaming\npm\node_modules\opencode-ai\bin\opencode.js")
        );
    }

    #[test]
    fn parses_extensionless_and_cjs_npm_cmd_shims() {
        let dir = Path::new(r"C:\Users\demo\AppData\Roaming\npm");
        let codebuddy_shim = r#"@ECHO off
endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\node_modules\@tencent-ai\codebuddy-code\bin\codebuddy" %*
"#;
        assert_eq!(
            parse_npm_cmd_script_entry(dir, codebuddy_shim).unwrap(),
            PathBuf::from(
                r"C:\Users\demo\AppData\Roaming\npm\node_modules\@tencent-ai\codebuddy-code\bin\codebuddy"
            )
        );
        let doubao_shim = r#"@ECHO off
endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\node_modules\@bytedance\doubao-cli\scripts\run.cjs" %*
"#;
        assert_eq!(
            parse_npm_cmd_script_entry(dir, doubao_shim).unwrap(),
            PathBuf::from(
                r"C:\Users\demo\AppData\Roaming\npm\node_modules\@bytedance\doubao-cli\scripts\run.cjs"
            )
        );
    }

    #[test]
    fn rejects_non_js_cmd_shim() {
        let dir = Path::new(r"C:\tools");
        let shim = "@ECHO off\r\ncalc.exe %*\r\n";
        assert!(parse_npm_cmd_script_entry(dir, shim).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn resolves_cmd_entries_relative_to_the_local_bin_directory() {
        let dir = Path::new("/Users/demo/CLI tools/bin");
        for (entry, expected) in [
            (r"%dp0%\node_modules\demo\cli.js", "node_modules/demo/cli.js"),
            (
                r"%~dp0node_modules\demo/bin/run.cjs",
                "node_modules/demo/bin/run.cjs",
            ),
            (
                r"%DP0%/node_modules\demo\bin\cli",
                "node_modules/demo/bin/cli",
            ),
            (r".\lib\my tool.mjs", "lib/my tool.mjs"),
        ] {
            let shim = format!(r#"node "{entry}" %*"#);
            assert_eq!(
                parse_npm_cmd_script_entry(dir, &shim),
                Some(dir.join(expected))
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn ignores_comments_and_examples_when_locating_the_node_command() {
        let dir = Path::new("/opt/homebrew/bin");
        let shim = r#"@REM "old.js"
echo "example.js"
endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" "%dp0%\node_modules\demo\cli.js" %*
"#;
        assert_eq!(
            parse_npm_cmd_script_entry(dir, shim),
            Some(dir.join("node_modules/demo/cli.js"))
        );
        assert!(parse_npm_cmd_script_entry(dir, r#"other.exe "example.js""#).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn rejects_unmapped_windows_paths_in_a_local_cmd_shim() {
        let dir = Path::new("/opt/homebrew/bin");
        for entry in [r"C:\npm\cli.js", r"\\host\share\cli.js", r"%APPDATA%\cli.js"] {
            let shim = format!(r#"node "{entry}" %*"#);
            assert_eq!(parse_npm_cmd_script_entry(dir, &shim), None);
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_cmd_registration_locks_node_and_the_entry_script() {
        let nonce = u128::from_le_bytes(crate::secure_random::random_bytes().unwrap());
        let dir = std::env::temp_dir().join(format!("npm shim-{nonce:x}"));
        fs::create_dir(&dir).unwrap();
        let node = dir.join("node");
        let shim = dir.join("demo.cmd");
        let script = dir.join("node_modules/demo/bin/cli");
        fs::create_dir_all(script.parent().unwrap()).unwrap();
        // A Mach-O header is enough for the fixture. This test never starts a process.
        fs::write(&node, [0xcf, 0xfa, 0xed, 0xfe]).unwrap();
        fs::write(&shim, r#"node "%dp0%\node_modules\demo\bin\cli" %*"#).unwrap();
        fs::write(&script, "#!/usr/bin/env node\n").unwrap();

        let target = resolve_launch_target(&shim).unwrap();
        let LaunchTarget::NodeScript {
            node_executable,
            script_path,
            ..
        } = &target
        else {
            panic!("expected a Node script");
        };
        assert_eq!(node_executable, &node.canonicalize().unwrap());
        assert_eq!(script_path, &script.canonicalize().unwrap());
        verify_launch_target(&target).unwrap();
        fs::write(&script, "#!/bin/sh\n").unwrap();
        assert!(verify_launch_target(&target).is_err());
        assert!(resolve_launch_target(&shim).is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn cli_session_env_preserves_user_dirs_and_strips_unrelated_vars() {
        let cwd = Path::new(if cfg!(windows) {
            r"C:\temp\probe-cwd"
        } else {
            "/tmp/probe-cwd"
        });
        let mut cmd = Command::new(if cfg!(windows) { "cmd" } else { "sh" });
        apply_cli_session_env(&mut cmd, cwd);
        let envs: std::collections::HashMap<_, _> = cmd
            .get_envs()
            .filter_map(|(k, v)| v.map(|val| (k.to_os_string(), val.to_os_string())))
            .collect();
        assert_eq!(
            envs.get(std::ffi::OsStr::new("TEMP")).map(PathBuf::from),
            Some(cwd.to_path_buf())
        );
        assert_eq!(
            envs.get(std::ffi::OsStr::new("NO_COLOR")),
            Some(&std::ffi::OsString::from("1"))
        );
        assert_eq!(
            envs.get(std::ffi::OsStr::new("DISABLE_AUTOUPDATER")),
            Some(&std::ffi::OsString::from("1"))
        );
        #[cfg(windows)]
        for key in ["USERPROFILE", "LOCALAPPDATA", "APPDATA"] {
            if let Some(expected) = std::env::var_os(key) {
                assert_eq!(envs.get(std::ffi::OsStr::new(key)), Some(&expected));
            }
        }
        #[cfg(not(windows))]
        for key in ["HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME"] {
            if let Some(expected) = std::env::var_os(key) {
                assert_eq!(envs.get(std::ffi::OsStr::new(key)), Some(&expected));
            }
        }
        assert!(!envs.contains_key(std::ffi::OsStr::new("OPENAI_API_KEY")));
        assert!(!envs.contains_key(std::ffi::OsStr::new("ANTHROPIC_API_KEY")));
    }
}
