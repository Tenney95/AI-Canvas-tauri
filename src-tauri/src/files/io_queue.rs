//! 按用途隔离等待队列。准入和工作许可随阻塞闭包存活，调用方离开不会提前放行下一次写入。

use tokio::sync::Semaphore;

pub(crate) static ROOT_PROBE: Lane = Lane::new(2, 8);
pub(crate) static READ: Lane = Lane::new(3, 32);
pub(crate) static THUMBNAIL: Lane = Lane::new(2, 12);
pub(crate) static NATIVE_WRITE: Lane = Lane::new(1, 8);
pub(crate) static ARCHIVE: Lane = Lane::new(2, 8);
pub(crate) static TRANSFER: Lane = Lane::new(3, 32);
pub(crate) static MAILBOX: Lane = Lane::new(2, 16);

pub(crate) struct Lane {
    admission: Semaphore,
    workers: Semaphore,
}

struct AbortQueued(tokio::task::AbortHandle);
impl Drop for AbortQueued {
    fn drop(&mut self) {
        // 尚未启动的阻塞任务可以撤销。已启动的任务继续持有许可直到真正返回。
        self.0.abort();
    }
}

impl Lane {
    const fn new(parallel: usize, capacity: usize) -> Self {
        Self {
            admission: Semaphore::const_new(capacity),
            workers: Semaphore::const_new(parallel),
        }
    }

    // 仅用于不改变根绑定和磁盘内容的单次查询。超时后不再接收结果，
    // 已开始的闭包仍占原来的工作许可，避免坏盘产生无限后台线程。
    pub(crate) async fn probe<T: Send + 'static>(
        &'static self, failed: &'static str,
        work: impl FnOnce() -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        self.probe_for(std::time::Duration::from_secs(10), failed, work).await
    }

    async fn probe_for<T: Send + 'static>(
        &'static self, timeout: std::time::Duration, failed: &'static str,
        work: impl FnOnce() -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        tokio::time::timeout(timeout, self.run(failed, work)).await
            .map_err(|_| "存储目录响应超时，请检查连接或挂载状态".to_string())?
    }

    pub(crate) async fn run<T: Send + 'static>(
        &'static self,
        failed: &'static str,
        work: impl FnOnce() -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        self.schedule(None, failed, work).await
    }

    pub(crate) async fn schedule<T: Send + 'static>(
        &'static self,
        task: Option<&str>,
        failed: &'static str,
        work: impl FnOnce() -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        self.dispatch(None, task, failed, work).await
    }

    pub(crate) async fn tracked<T: Send + 'static, R: tauri::Runtime>(
        &'static self,
        app: tauri::AppHandle<R>,
        kind: &'static str,
        task: Option<&str>,
        failed: &'static str,
        work: impl FnOnce() -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let job = crate::file_job::create(&app, kind);
        job.watch(app, self.dispatch(Some(job.clone()), task, failed, work))
            .await
    }

    async fn dispatch<T: Send + 'static>(
        &'static self,
        job: Option<std::sync::Arc<crate::file_job::Job>>,
        task: Option<&str>,
        failed: &'static str,
        work: impl FnOnce() -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let admitted = self
            .admission
            .try_acquire()
            .map_err(|_| "文件任务队列已满，请稍后重试")?;
        let worker = loop {
            let acquire = self.workers.acquire();
            tokio::pin!(acquire);
            let worker = if let Some(id) = task {
                // 只在排队时轮询既有取消标记。持有同一个 acquire，避免重排到队尾。
                loop {
                    if crate::file_transfer::is_cancelled(id)? {
                        return Err("文件传输已取消".into());
                    }
                    tokio::select! {
                        result = &mut acquire => break result,
                        _ = tokio::time::sleep(std::time::Duration::from_millis(80)) => {}
                    }
                }
            } else {
                acquire.await
            }
            .map_err(|_| failed)?;
            if let Some(job) = &job {
                if !job.start()? {
                    drop(worker);
                    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
                    continue;
                }
            }
            break worker;
        };
        let id = task.map(str::to_owned);
        let handle = tokio::task::spawn_blocking(move || {
            let _permits = (admitted, worker);
            if let Some(id) = id {
                if crate::file_transfer::is_cancelled(&id)? {
                    return Err("文件传输已取消".into());
                }
            }
            match job {
                Some(job) => job.execute(work),
                None => work(),
            }
        });
        let _abort = AbortQueued(handle.abort_handle());
        handle.await.map_err(|_| failed)?
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[tokio::test]
    async fn offline_root_times_out_and_late_read_stays_in_its_slot() {
        static PROBE: Lane = Lane::new(1, 1);
        let (started, ready) = tokio::sync::oneshot::channel();
        let (release, gate) = std::sync::mpsc::channel();
        let task = tokio::spawn(PROBE.probe_for(Duration::from_millis(250), "read", move || {
            started.send(()).unwrap();
            gate.recv_timeout(Duration::from_secs(10)).unwrap();
            Ok("stale")
        }));
        ready.await.unwrap();
        assert!(task.await.unwrap().unwrap_err().contains("超时"));
        assert!(PROBE.probe("read", || Ok(1)).await.is_err());
        release.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            while PROBE.admission.available_permits() == 0 { tokio::task::yield_now().await; }
        }).await.unwrap();
        assert_eq!(PROBE.probe("read", || Ok("fresh")).await.unwrap(), "fresh");
    }

    #[tokio::test]
    async fn saturated_lane_rejects_overflow_and_holds_a_running_slot_after_disconnect() {
        static WRITE: Lane = Lane::new(1, 2);
        static READ_ONLY: Lane = Lane::new(1, 1);
        let (started, wait) = tokio::sync::oneshot::channel();
        let (release, gate) = std::sync::mpsc::channel();
        let running = tokio::spawn(WRITE.run("failed", move || {
            started.send(()).unwrap();
            gate.recv_timeout(Duration::from_secs(35)).unwrap();
            Ok(())
        }));
        wait.await.unwrap();
        running.abort();
        let _ = running.await;
        let pending = tokio::spawn(WRITE.run("failed", || Ok(2)));
        tokio::time::timeout(Duration::from_secs(3), async {
            while WRITE.admission.available_permits() != 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert!(!pending.is_finished());
        assert!(WRITE
            .run("failed", || Ok(3))
            .await
            .unwrap_err()
            .contains("已满"));
        assert_eq!(READ_ONLY.run("failed", || Ok(9)).await.unwrap(), 9);
        release.send(()).unwrap();
        assert_eq!(pending.await.unwrap().unwrap(), 2);
    }

    #[tokio::test]
    async fn queued_transfer_cancels_without_waiting_for_a_slow_disk_or_starting_io() {
        static LANE: Lane = Lane::new(1, 2);
        let _blocked = LANE.workers.acquire().await.unwrap();
        let id = "cancel-queued-io-test";
        let waiting = tokio::spawn(LANE.schedule(Some(id), "failed", || -> Result<(), String> {
            panic!("cancelled work must not start")
        }));
        tokio::task::yield_now().await;
        crate::file_transfer::cancel_file_transfer(id.to_owned()).unwrap();
        let error = tokio::time::timeout(Duration::from_secs(3), waiting)
            .await
            .unwrap()
            .unwrap()
            .unwrap_err();
        crate::file_transfer::clear_cancelled(id);
        assert!(error.contains("取消"));
        assert_eq!(LANE.admission.available_permits(), 2);
    }
}
