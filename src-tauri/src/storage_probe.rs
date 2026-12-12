//! 桌面端自定义根目录的只读可用性探测。子进程只读一个目录项，不返回路径或内容。
//! 结果不作为授权或卷身份证明。写入前仍须执行原有路径、归属及版本校验。
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, Instant},
};

const SWITCH: &str = "--storage-probe-v1";
const ROOT: &str = "APP_STORAGE_PROBE_ROOT_V1";
const OFFLINE: &str = "自定义存储目录不可用，请检查挂载状态或访问权限";
const TIMEOUT: &str = "自定义存储目录响应超时，请检查连接";
const BUSY: &str = "存储探测繁忙，请稍后重试";
const PAUSED: &str = "目录连续无响应，已暂停探测，请在 30 秒后重试";
static DESKTOP: OnceLock<()> = OnceLock::new();
static CHILDREN: AtomicUsize = AtomicUsize::new(0);
type ResultCode = Result<(), &'static str>;

/// 仅主程序在启动 Tauri 前调用。其他 CLI 和嵌入式调用不递归启动自身。
pub fn desktop_entry() {
    if std::env::args_os().nth(1).as_deref() == Some(SWITCH.as_ref()) {
        let ok = std::env::var_os(ROOT)
            .map(PathBuf::from)
            .is_some_and(|path| path.is_absolute() && readable(&path));
        std::process::exit(if ok { 0 } else { 2 });
    }
    let _ = DESKTOP.set(());
}

fn readable(path: &Path) -> bool {
    std::fs::read_dir(path)
        .and_then(|mut entries| entries.next().transpose())
        .is_ok()
}

struct Permit;
impl Drop for Permit {
    fn drop(&mut self) {
        CHILDREN.fetch_sub(1, Ordering::AcqRel);
    }
}

// 如果内核暂时不能回收已终止的进程，留给监督线程等待，并继续占用一个名额。
fn supervise(mut command: Command, timeout: Duration) -> ResultCode {
    if CHILDREN.fetch_add(1, Ordering::AcqRel) >= 4 {
        CHILDREN.fetch_sub(1, Ordering::AcqRel);
        return Err(BUSY);
    }
    let permit = Permit;
    let deadline = Instant::now() + timeout;
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    std::thread::Builder::new()
        .name("storage-probe".into())
        .spawn(move || {
            let _permit = permit;
            command
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                command.creation_flags(0x08000000);
            }
            let Ok(mut child) = command.spawn() else {
                let _ = tx.send(Err("无法启动存储探测进程"));
                return;
            };
            loop {
                match child.try_wait() {
                    Ok(Some(status)) => {
                        let _ = tx.send(if status.success() {
                            Ok(())
                        } else {
                            Err(OFFLINE)
                        });
                        return;
                    }
                    Ok(None) if Instant::now() < deadline => {
                        std::thread::sleep(Duration::from_millis(10))
                    }
                    _ => {
                        let _ = child.kill();
                        let _ = tx.send(Err(TIMEOUT));
                        let _ = child.wait();
                        return;
                    }
                }
            }
        })
        .map_err(|_| BUSY)?;
    rx.recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .unwrap_or(Err(TIMEOUT))
}

#[derive(Default)]
struct Health {
    failures: u8,
    until: Option<Instant>,
}
impl Health {
    fn check(&mut self, probe: impl FnOnce() -> ResultCode) -> ResultCode {
        if self.until.is_some_and(|end| end > Instant::now()) {
            return if self.failures == 0 {
                Ok(())
            } else {
                Err(PAUSED)
            };
        }
        let result = probe();
        match result {
            Ok(()) => {
                self.failures = 0;
                self.until = Some(Instant::now() + Duration::from_secs(3));
            }
            Err(OFFLINE | TIMEOUT) => {
                self.failures = self.failures.saturating_add(1);
                if self.failures >= 2 {
                    self.until = Some(Instant::now() + Duration::from_secs(30));
                }
            }
            _ => {}
        }
        result
    }
}

pub(crate) fn check(root: &Path) -> ResultCode {
    if DESKTOP.get().is_none() {
        return Ok(());
    }
    type Roots = HashMap<PathBuf, Arc<Mutex<Health>>>;
    static ROOTS: OnceLock<Mutex<Roots>> = OnceLock::new();
    let state = {
        let mut roots = ROOTS
            .get_or_init(Default::default)
            .lock()
            .map_err(|_| BUSY)?;
        if roots.len() >= 64 && !roots.contains_key(root) {
            roots.retain(|_, v| {
                Arc::strong_count(v) > 1
                    || v.try_lock()
                        .map_or(true, |h| h.until.is_some_and(|end| end > Instant::now()))
            });
            if roots.len() >= 64 {
                return Err(BUSY);
            }
        }
        roots.entry(root.into()).or_default().clone()
    };
    let mut health = state.lock().map_err(|_| BUSY)?;
    health.check(|| {
        let mut command = Command::new(std::env::current_exe().map_err(|_| BUSY)?);
        command.arg(SWITCH).env(ROOT, root);
        supervise(command, Duration::from_secs(3))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recovery_requires_a_fresh_probe_and_busy_is_not_a_disk_failure() {
        let mut h = Health::default();
        assert_eq!(h.check(|| Err(BUSY)), Err(BUSY));
        assert_eq!(h.failures, 0);
        assert_eq!(h.check(|| Err(TIMEOUT)), Err(TIMEOUT));
        assert_eq!(h.check(|| Err(OFFLINE)), Err(OFFLINE));
        assert_eq!(h.check(|| panic!()), Err(PAUSED));
        h.until = Some(Instant::now());
        assert!(h.check(|| Ok(())).is_ok());
        assert!(h.check(|| panic!()).is_ok());
        assert_eq!(h.failures, 0);
    }

    #[test]
    fn probe_child_fixture() {
        if std::env::var_os("APP_PROBE_TEST_SLEEP").is_some() {
            std::thread::sleep(Duration::from_secs(20));
        }
    }

    #[test]
    fn deadline_stops_child_and_releases_capacity() {
        let test = || {
            let mut child = Command::new(std::env::current_exe().unwrap());
            child.arg("tests::probe_child_fixture");
            child
        };
        let mut slow = test();
        slow.env("APP_PROBE_TEST_SLEEP", "1");
        let start = Instant::now();
        assert_eq!(supervise(slow, Duration::from_millis(150)), Err(TIMEOUT));
        assert!(start.elapsed() < Duration::from_secs(5));
        assert!(supervise(test(), Duration::from_secs(5)).is_ok());
        for _ in 0..200 {
            if CHILDREN.load(Ordering::Acquire) == 0 {
                return;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!("probe child still active");
    }
}
