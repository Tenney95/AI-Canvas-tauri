//! Lifecycle containment for a user-trusted native `agy` executable.
//! This is process lifecycle and path containment, NOT an OS sandbox.
use super::antigravity_contract::{MAX_FRAME_BYTES, MAX_STREAM_BYTES};
use std::{
    fs::{self, File, OpenOptions},
    io::{BufRead, BufReader, Read, Write},
    path::Path,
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

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum LaunchProfile {
    /// Completely stripped environment for `--version` or isolated API-key runs.
    Isolated,
    /// Minimal OS environment required for Google keyring access (`oauth-personal`).
    GoogleSession,
    /// Minimal OS environment including system lookup vars needed for browser sign-in.
    GoogleLogin,
}

pub struct AntigravityProcess {
    child: Option<Child>,
    executable_identity: Option<File>,
    input: mpsc::SyncSender<Vec<u8>>,
    output: mpsc::Receiver<Result<Vec<u8>, String>>,
    stderr_exceeded: Arc<AtomicBool>,
    #[cfg(windows)]
    job: ProcessJob,
}

fn snapshot_layout_matches(binary: &Path, home: &Path, cwd: &Path) -> bool {
    let Some(root) = binary.parent() else {
        return false;
    };
    let executable_name = if cfg!(windows) { "agy.exe" } else { "agy" };
    let home_allowed = home.parent() == Some(root) && home.file_name().is_some_and(|n| n == "home")
        || (home.file_name().is_some_and(|n| n == "google-home")
            && root.parent().and_then(Path::parent) == home.parent());
    binary.is_absolute()
        && home.is_absolute()
        && cwd.is_absolute()
        && cwd.parent() == Some(root)
        && binary.file_name().is_some_and(|name| name == executable_name)
        && home_allowed
        && cwd.file_name().is_some_and(|name| name == "work")
        && root
            .parent()
            .and_then(Path::file_name)
            .is_some_and(|name| name == "runs")
}

fn open_executable_snapshot(binary: &Path, home: &Path, cwd: &Path) -> Result<File, String> {
    if !snapshot_layout_matches(binary, home, cwd) {
        return Err("ANTIGRAVITY_PRIVATE_PATH_INVALID".into());
    }
    for path in [binary, home, cwd] {
        if !path.canonicalize().is_ok_and(|actual| actual == path) {
            return Err("ANTIGRAVITY_PRIVATE_PATH_INVALID".into());
        }
        let metadata =
            fs::symlink_metadata(path).map_err(|_| "ANTIGRAVITY_PRIVATE_PATH_INVALID")?;
        if metadata.file_type().is_symlink() {
            return Err("ANTIGRAVITY_PRIVATE_PATH_INVALID".into());
        }
        #[cfg(windows)]
        if metadata.file_attributes() & 0x400 != 0 {
            return Err("ANTIGRAVITY_PRIVATE_PATH_INVALID".into());
        }
        if (path == binary && !metadata.is_file()) || (path != binary && !metadata.is_dir()) {
            return Err("ANTIGRAVITY_PRIVATE_PATH_INVALID".into());
        }
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    options.share_mode(0x00000001).custom_flags(0x00200000);
    let identity = options
        .open(binary)
        .map_err(|_| "ANTIGRAVITY_EXECUTABLE_UNAVAILABLE")?;
    let metadata = identity
        .metadata()
        .map_err(|_| "ANTIGRAVITY_EXECUTABLE_UNAVAILABLE")?;
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return Err("ANTIGRAVITY_EXECUTABLE_REJECTED".into());
    }
    #[cfg(windows)]
    if metadata.file_attributes() & 0x400 != 0 {
        return Err("ANTIGRAVITY_EXECUTABLE_REJECTED".into());
    }
    Ok(identity)
}

fn apply_os_env(command: &mut Command, profile: LaunchProfile) {
    #[cfg(windows)]
    {
        for key in ["SystemRoot", "SystemDrive", "WINDIR"] {
            if let Some(value) = std::env::var_os(key) {
                command.env(key, value);
            }
        }
        if profile == LaunchProfile::GoogleLogin {
            for key in ["ComSpec", "PATHEXT", "PATH", "ProgramFiles", "ProgramFiles(x86)"] {
                if let Some(value) = std::env::var_os(key) {
                    command.env(key, value);
                }
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        if profile != LaunchProfile::Isolated {
            for key in ["USER", "LOGNAME", "LANG", "LC_ALL"] {
                if let Some(value) = std::env::var_os(key) {
                    command.env(key, value);
                }
            }
        }
        if profile == LaunchProfile::GoogleLogin {
            if let Some(value) = std::env::var_os("PATH") {
                command.env("PATH", value);
            }
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if profile != LaunchProfile::Isolated {
            for key in [
                "DBUS_SESSION_BUS_ADDRESS",
                "XDG_RUNTIME_DIR",
                "USER",
                "LOGNAME",
                "LANG",
                "LC_ALL",
            ] {
                if let Some(value) = std::env::var_os(key) {
                    command.env(key, value);
                }
            }
        }
        if profile == LaunchProfile::GoogleLogin {
            for key in ["DISPLAY", "WAYLAND_DISPLAY", "XDG_CURRENT_DESKTOP", "PATH"] {
                if let Some(value) = std::env::var_os(key) {
                    command.env(key, value);
                }
            }
        }
    }
}

impl AntigravityProcess {
    pub fn spawn(
        binary: &Path,
        args: &[&str],
        home: &Path,
        cwd: &Path,
        api_key: Option<&str>,
        profile: LaunchProfile,
    ) -> Result<Self, String> {
        let allowed_args = matches!(
            args,
            ["--version"] | ["acp", "--disable-telemetry"] | ["acp"]
        );
        if !allowed_args {
            return Err("ANTIGRAVITY_ARGUMENT_REJECTED".into());
        }
        // Only launch the verified per-run private copy, never the original installation path.
        let executable_identity = open_executable_snapshot(binary, home, cwd)?;
        let mut command = Command::new(binary);
        command
            .args(args)
            .current_dir(cwd)
            .env_clear()
            .env("HOME", home)
            .env("USERPROFILE", home)
            .env("APPDATA", home)
            .env("LOCALAPPDATA", home)
            .env("XDG_CONFIG_HOME", home)
            .env("XDG_DATA_HOME", home)
            .env("TEMP", cwd)
            .env("TMP", cwd)
            .env("TMPDIR", cwd)
            .env("AGY_CLI_DISABLE_AUTO_UPDATE", "true")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        apply_os_env(&mut command, profile);
        if let Some(secret) = api_key {
            command.env("GEMINI_API_KEY", secret);
        }
        #[cfg(windows)]
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW; no shell or script launch.
        #[cfg(unix)]
        command.process_group(0);
        let mut child = command
            .spawn()
            .map_err(|_| "ANTIGRAVITY_PROCESS_START_FAILED")?;
        #[cfg(windows)]
        let job = match ProcessJob::attach(&child)
            .map_err(|_| "ANTIGRAVITY_PROCESS_CONTAINMENT_FAILED".to_string())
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
                let _identity = executable_identity;
                let _ = child.wait();
            });
            return Err("ANTIGRAVITY_PROCESS_PIPE_FAILED".into());
        };
        let (input, writer) = mpsc::sync_channel::<Vec<u8>>(8);
        thread::spawn(move || {
            let mut stdin = stdin;
            while let Ok(bytes) = writer.recv() {
                if stdin.write_all(&bytes).and_then(|_| stdin.flush()).is_err() {
                    break;
                }
            }
        });
        let (sender, output) = mpsc::sync_channel(32);
        thread::spawn(move || read_frames(stdout, sender));
        let stderr_exceeded = Arc::new(AtomicBool::new(false));
        let limit = Arc::clone(&stderr_exceeded);
        thread::spawn(move || {
            // Drain, count, and discard. Raw stderr never leaves this thread.
            let mut reader = stderr;
            let mut buffer = [0_u8; 4096];
            let mut bytes = 0_usize;
            while let Ok(count) = reader.read(&mut buffer) {
                if count == 0 {
                    break;
                }
                bytes = bytes.saturating_add(count);
                if bytes > 64 * 1024 {
                    limit.store(true, Ordering::Release);
                    break;
                }
            }
        });
        Ok(Self {
            child: Some(child),
            executable_identity: Some(executable_identity),
            input,
            output,
            stderr_exceeded,
            #[cfg(windows)]
            job,
        })
    }

    pub fn send(&self, value: &serde_json::Value) -> Result<(), String> {
        let mut bytes = serde_json::to_vec(value).map_err(|_| "ANTIGRAVITY_PROTOCOL_INVALID")?;
        if bytes.len() > MAX_FRAME_BYTES {
            return Err("ANTIGRAVITY_INPUT_LIMIT".into());
        }
        bytes.push(b'\n');
        self.input
            .try_send(bytes)
            .map_err(|_| "ANTIGRAVITY_PROCESS_PIPE_FAILED".into())
    }

    pub fn receive(&self, timeout: Duration) -> Result<Option<Vec<u8>>, String> {
        if self.stderr_exceeded.load(Ordering::Acquire) {
            return Err("ANTIGRAVITY_STDERR_LIMIT".into());
        }
        match self.output.recv_timeout(timeout) {
            Ok(line) => line.map(Some),
            Err(mpsc::RecvTimeoutError::Timeout) => Ok(None),
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                Err("ANTIGRAVITY_PROCESS_DISCONNECTED".into())
            }
        }
    }

    pub fn exited(&mut self) -> Result<Option<bool>, String> {
        self.child
            .as_mut()
            .ok_or("ANTIGRAVITY_PROCESS_DISCONNECTED")?
            .try_wait()
            .map(|status| status.map(|value| value.success()))
            .map_err(|_| "ANTIGRAVITY_PROCESS_WAIT_FAILED".into())
    }

    pub fn terminate(&mut self) {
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

impl Drop for AntigravityProcess {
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
            let identity = self.executable_identity.take();
            thread::spawn(move || {
                let _identity = identity;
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
                let _ = sender.send(Err("ANTIGRAVITY_PROCESS_PIPE_FAILED".into()));
                return;
            }
        };
        let consumed = chunk
            .iter()
            .position(|byte| *byte == b'\n')
            .map_or(chunk.len(), |index| index + 1);
        total = total.saturating_add(consumed);
        if frame.len() + consumed > MAX_FRAME_BYTES || total > MAX_STREAM_BYTES {
            let _ = sender.send(Err("ANTIGRAVITY_PROTOCOL_LIMIT".into()));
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

pub fn probe_version(binary: &Path, home: &Path, cwd: &Path) -> Result<String, String> {
    let mut process = AntigravityProcess::spawn(
        binary,
        &["--version"],
        home,
        cwd,
        None,
        LaunchProfile::Isolated,
    )?;
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut stdout = Vec::new();
    while Instant::now() < deadline {
        match process.receive(Duration::from_millis(30)) {
            Ok(Some(line)) => {
                stdout.extend(line);
                if stdout.len() > 4096 {
                    return Err("ANTIGRAVITY_VERSION_UNSUPPORTED".into());
                }
            }
            Ok(None) => {}
            Err(error) if error == "ANTIGRAVITY_PROCESS_DISCONNECTED" => {
                if let Some(success) = process.exited()? {
                    if !success {
                        return Err("ANTIGRAVITY_VERSION_UNSUPPORTED".into());
                    }
                    let text = std::str::from_utf8(&stdout)
                        .map_err(|_| "ANTIGRAVITY_VERSION_UNSUPPORTED")?;
                    return super::antigravity_contract::validate_version(text);
                }
                thread::sleep(Duration::from_millis(5));
            }
            Err(error) => return Err(error),
        }
    }
    Err("ANTIGRAVITY_VERSION_TIMEOUT".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn process_layout_only_accepts_private_snapshot_paths() {
        let base = if cfg!(windows) {
            Path::new("C:\\agent-private\\external-antigravity")
        } else {
            Path::new("/agent-private/external-antigravity")
        };
        let root = base.join("runs").join("run-test");
        let binary = root.join(if cfg!(windows) { "agy.exe" } else { "agy" });
        let home = root.join("home");
        let google_home = base.join("google-home");
        let cwd = root.join("work");
        assert!(snapshot_layout_matches(&binary, &home, &cwd));
        assert!(snapshot_layout_matches(&binary, &google_home, &cwd));
        assert!(!snapshot_layout_matches(&base.join("agy"), &home, &cwd));
        assert!(!snapshot_layout_matches(&binary, &home, &base.join("work")));
        assert!(!snapshot_layout_matches(&root.join("other"), &home, &cwd));
    }
}
