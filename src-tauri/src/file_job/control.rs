//! 任务控制只接受受信主窗口。目录固定在应用本地数据区，前端不能传路径。
use super::{journal, Job, View, JOBS, LOCK};
use std::{path::PathBuf, sync::Arc};
use tauri::{AppHandle, Runtime};

fn root<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    crate::project_model_safety::private_root(app)
}

pub(crate) fn create<R: Runtime>(app: &AppHandle<R>, kind: &'static str) -> Arc<Job> {
    let handle = app.clone();
    Job::new(kind, Box::new(move || root(&handle)))
}

async fn request<R: Runtime>(
    app: AppHandle<R>,
    action: String,
    id: Option<String>,
) -> Result<Vec<View>, String> {
    if action == "review" || action == "ack" {
        let ack = if action == "ack" {
            Some(id.ok_or(LOCK)?)
        } else {
            None
        };
        return tokio::task::spawn_blocking(move || journal::review(&root(&app)?, ack.as_deref()))
            .await
            .map_err(|_| LOCK)?;
    }
    let id = id.ok_or(LOCK)?;
    let job = JOBS
        .lock()
        .map_err(|_| LOCK)?
        .get(&id)
        .and_then(|j| j.upgrade())
        .ok_or("任务已经结束")?;
    job.change(&action)?;
    Ok(vec![])
}
impl super::FromJobError for String {
    fn job_error(message: String) -> Self {
        message
    }
}
#[tauri::command]
pub(crate) async fn control_file_job(
    webview: tauri::Webview,
    app: AppHandle,
    action: String,
    id: Option<String>,
) -> Result<Vec<View>, String> {
    crate::path_policy::ensure_trusted_caller(&webview)?;
    if webview.label() != "main" {
        return Err(LOCK.into());
    }
    request(app, action, id).await
}
