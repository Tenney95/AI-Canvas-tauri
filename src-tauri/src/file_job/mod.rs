//! 每个本地文件任务有独立控制状态。控制锁只保护内存，禁止在锁内调用文件系统。
use serde::Serialize;
use std::{
    cell::RefCell,
    collections::HashMap,
    future::Future,
    hash::{BuildHasher, Hasher, RandomState},
    path::PathBuf,
    sync::{Arc, LazyLock, Mutex, Weak},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Runtime};

pub(crate) mod control;
mod journal;
pub(crate) use journal::stage;
pub(crate) use journal::discard_stage;
pub(crate) use control::*;
#[cfg(test)]
mod tests;
type Dir = Box<dyn Fn() -> Result<PathBuf, String> + Send + Sync>;
type Registry = HashMap<String, Weak<Job>>;
static JOBS: LazyLock<Mutex<Registry>> = LazyLock::new(Default::default);
const STOP: &str = "文件任务已取消，未提交目标";
const TIMEOUT: &str = "文件任务长时间无进展，已停止提交";

const LOCK: &str = "文件任务状态不可用";

#[derive(Clone, Serialize)]
pub(crate) struct View {
    id: String,
    kind: &'static str,
    phase: &'static str,
    bytes: u64,
    items: u64,
    sequence: u64,
}
struct State {
    view: View,
    last: Instant,
    started: bool,
    stopped: Option<&'static str>,
    marker: Option<journal::Marker>,
}
pub(crate) struct Job {
    id: String,
    dir: Dir,
    state: Mutex<State>,
}
thread_local! {
    // 仅在同步闭包期间绑定，不跨 await，不让阻塞池复用线程时继承旧任务。
    static ACTIVE: RefCell<Option<Arc<Job>>> = const { RefCell::new(None) };
}

/// 监视方断开后仅撤销尚未进入提交的任务。已启动的阻塞闭包继续持有队列许可。
struct Registration(Arc<Job>);
impl Registration {
    fn new(job: &Arc<Job>) -> Result<Self, String> {
        let mut jobs = JOBS.lock().map_err(|_| LOCK)?;
        if jobs.contains_key(&job.id) {
            return Err(LOCK.into());
        }
        jobs.insert(job.id.clone(), Arc::downgrade(job));
        Ok(Self(job.clone()))
    }
}
impl Drop for Registration {
    fn drop(&mut self) {
        let _ = self.0.change("cancel");
        if let Ok(mut jobs) = JOBS.lock() {
            jobs.remove(&self.0.id);
        }
    }
}

impl Job {
    pub(crate) fn new(kind: &'static str, dir: Dir) -> Arc<Self> {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        let id = format!(
            "{stamp:016x}{:016x}",
            RandomState::new().build_hasher().finish()
        );
        Arc::new(Self {
            id: id.clone(),
            dir,
            state: Mutex::new(State {
                view: View {
                    id,
                    kind,
                    phase: "queued",
                    bytes: 0,
                    items: 0,
                    sequence: 0,
                },
                started: false,
                stopped: None,
                last: Instant::now(),
                marker: None,
            }),
        })
    }

    pub(crate) fn change(&self, action: &str) -> Result<(), String> {
        let mut s = self.state.lock().map_err(|_| LOCK)?;
        let phase = s.view.phase;
        match action {
            "cancel" if matches!(phase, "queued" | "paused" | "running") => {
                s.stopped = Some(STOP);
                s.view.phase = "stopping";
            }
            "pause" if phase == "queued" => s.view.phase = "paused",
            "resume" if phase == "paused" => {
                s.view.phase = "queued";
                s.last = Instant::now();
            }
            _ => return Err("任务状态已变化，无法执行该操作".into()),
        }
        Ok(())
    }

    // 取得许可后再次检查。暂停的任务退回许可，不占工作线程或目录锁。
    pub(crate) fn start(&self) -> Result<bool, String> {
        let mut s = self.state.lock().map_err(|_| LOCK)?;
        if let Some(message) = s.stopped {
            return Err(message.into());
        }
        if s.view.phase == "paused" {
            return Ok(false);
        }
        if s.view.phase != "queued" {
            return Err(LOCK.into());
        }
        s.started = true;
        s.view.phase = "running";
        s.last = Instant::now();
        Ok(true)
    }

    fn snapshot(&self, now: Instant) -> View {
        let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let idle = now.saturating_duration_since(s.last);
        match s.view.phase {
            "queued" | "running"
                if idle >= Duration::from_secs(if s.view.phase == "queued" { 120 } else { 60 }) =>
            {
                s.stopped = Some(TIMEOUT);
                s.view.phase = "stopping";
            }
            "committing" if idle >= Duration::from_secs(30) => s.view.phase = "checking",
            _ => {}
        }
        s.view.sequence += 1;
        s.view.clone()
    }

    #[cfg(test)]
    fn enter_commit(&self) -> Result<(), String> {
        self.commit_after(|| Ok(()))
    }

    fn commit_after(&self, check: impl FnOnce() -> Result<(), String>) -> Result<(), String> {
        let kind = {
            let s = self.state.lock().map_err(|_| LOCK)?;
            if let Some(message) = s.stopped {
                return Err(message.into());
            }
            if s.view.phase != "running" {
                return Err(LOCK.into());
            }
            s.view.kind
        };
        let prior = self.state.lock().map_err(|_| LOCK)?.marker.take();
        let staged = prior.is_some();
        let marker = match prior {
            Some(marker) => {
                if let Err(error) = marker.verify() {
                    self.state.lock().map_err(|_| LOCK)?.view.phase = "review";
                    return Err(error);
                }
                marker
            }
            None => journal::Marker::prepare(&(self.dir)()?, kind, &self.id)?,
        };
        // 标记同步可能等待慢盘，必须在这之后复核最终授权与目录归属。
        if let Err(error) = check() {
            if staged {
                self.state.lock().map_err(|_| LOCK)?.marker = Some(marker);
            } else { marker.clear()?; }
            return Err(error);
        }
        let mut s = self.state.lock().map_err(|_| LOCK)?;
        if let Some(message) = s.stopped {
            if staged {
                s.marker = Some(marker);
            } else {
                drop(s);
                marker.clear()?;
            }
            return Err(message.into());
        }
        s.marker = Some(marker);
        s.view.phase = "committing";
        s.last = Instant::now();
        Ok(())
    }

    pub(crate) fn execute<T, E: FromJobError>(
        self: &Arc<Self>,
        work: impl FnOnce() -> Result<T, E>,
    ) -> Result<T, E> {
        struct Reset(Option<Arc<Job>>);
        impl Drop for Reset {
            fn drop(&mut self) {
                ACTIVE.with(|a| a.replace(self.0.take()));
            }
        }
        let _reset = Reset(ACTIVE.with(|a| a.replace(Some(self.clone()))));
        checkpoint(0, 0).map_err(E::job_error)?;
        let result = work();
        let marker = {
            let mut s = self.state.lock().map_err(|_| E::job_error(LOCK.into()))?;
            if (s.stopped.is_some() || result.is_err()) && s.marker.is_some() {
                s.view.phase = "review";
            }
            if let Some(message) = s.stopped {
                return Err(E::job_error(message.into()));
            }
            if result.is_ok() {
                s.view.phase = "finished";
                s.marker.take()
            } else {
                None
            }
        };
        if let Some(marker) = marker {
            // 提交已返回有效回执时，提示记录清理失败不能吞掉回执或引发重复投递。
            if marker.clear().is_err() {
                self.state
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .view
                    .phase = "review";
            }
        }
        result
    }

    pub(crate) async fn watch<T, E: FromJobError, R: Runtime>(
        self: &Arc<Self>,
        app: AppHandle<R>,
        work: impl Future<Output = Result<T, E>>,
    ) -> Result<T, E> {
        let _registration = Registration::new(self).map_err(E::job_error)?;
        tokio::pin!(work);
        let mut tick = tokio::time::interval(Duration::from_millis(200));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        tick.tick().await;
        let mut shown = false;
        let result = loop {
            tokio::select! {
                result=&mut work=>break result,
                _=tick.tick()=>{
                    let view=self.snapshot(Instant::now());
                    let _=app.emit_to("main","file-job-state",&view);
                    shown=true;
                    if view.phase=="stopping" {
                        let state=self.state.lock().map_err(|_|E::job_error(LOCK.into()))?;
                        // 暂存目录由调用方清理，写任务必须等闭包实际退出。
                        if !state.started || matches!(view.kind,"scan"|"lookup"|"audio"){
                            break Err(E::job_error(state.stopped.unwrap_or(STOP).into()));
                        }
                    }
                }
            }
        };
        let mut view = self.snapshot(Instant::now());
        let unknown = view.phase == "review"
            || (result.is_err() && matches!(view.phase, "committing" | "checking" | "finished"));
        view.phase = if unknown { "review" } else { "done" };
        if shown || unknown {
            let _ = app.emit_to("main", "file-job-state", &view);
        }
        result
    }
}

pub(crate) trait FromJobError {
    fn job_error(message: String) -> Self;
}
pub(crate) fn checkpoint(bytes: usize, items: u64) -> Result<(), String> {
    ACTIVE.with(|a| {
        let slot = a.borrow();
        let Some(job) = slot.as_ref() else {
            return Ok(());
        };
        let mut s = job.state.lock().map_err(|_| LOCK)?;
        if let Some(message) = s.stopped {
            return Err(message.into());
        }
        s.view.bytes = s.view.bytes.saturating_add(bytes as u64);
        s.view.items = s.view.items.saturating_add(items);
        s.last = Instant::now();
        Ok(())
    })
}

/// 只在目标对外可见之前调用一次。无 IPC 上下文的 CLI 和原有单测保持原行为。
pub(crate) fn commit() -> Result<(), String> {
    commit_after(|| Ok(()))
}

pub(crate) fn commit_after(check: impl FnOnce() -> Result<(), String>) -> Result<(), String> {
    let job = ACTIVE.with(|a| a.borrow().clone());
    match job {
        Some(job) => job.commit_after(check),
        None => check(),
    }
}

pub(crate) struct Meter<T>(pub T);
impl<T: std::io::Read> std::io::Read for Meter<T> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        checkpoint(0, 0).map_err(std::io::Error::other)?;
        let limit = buf.len().min(256 * 1024);
        let n = self.0.read(&mut buf[..limit])?;
        checkpoint(n, 0).map_err(std::io::Error::other)?;
        Ok(n)
    }
}

impl<T: std::io::Write> std::io::Write for Meter<T> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        checkpoint(0, 0).map_err(std::io::Error::other)?;
        let n = self.0.write(&buf[..buf.len().min(256 * 1024)])?;
        checkpoint(n, 0).map_err(std::io::Error::other)?;
        Ok(n)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.0.flush()
    }
}
