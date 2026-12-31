//! AI Canvas Tauri 库入口，装配插件、窗口、命令、事件与原生服务状态。

use proxy_http::{ProxyFetchRequest, ProxyFetchResponse, ProxyFetchStreamEvent, ProxyHttpState};
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Mutex,
};
use std::{path::PathBuf, time::Duration};
use tauri::window::{Color, Effect, EffectState, EffectsBuilder};
use tauri::{
    ipc::Channel, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};
use tauri_plugin_fs::FsExt;
use url::Url;

#[path = "agent/package.rs"]
mod agent_package;
#[path = "agent/codex_contract.rs"]
mod codex_contract;
#[path = "agent/codex_oauth.rs"]
mod codex_oauth;
#[path = "agent/codex_chat.rs"]
mod codex_chat;
#[path = "agent/codex_process.rs"]
mod codex_process;
#[path = "agent/codex_protocol.rs"]
mod codex_protocol;
#[path = "agent/codex_runtime.rs"]
mod codex_runtime;
#[path = "agent/antigravity_contract.rs"]
mod antigravity_contract;
#[path = "agent/antigravity_process.rs"]
mod antigravity_process;
#[path = "agent/antigravity_protocol.rs"]
mod antigravity_protocol;
#[path = "agent/antigravity_runtime.rs"]
mod antigravity_runtime;
#[path = "agent/external_agent_contract.rs"]
mod external_agent_contract;
#[path = "agent/external_agent_process.rs"]
mod external_agent_process;
#[path = "agent/external_agent_acp.rs"]
mod external_agent_acp;
#[path = "agent/external_agent_claude.rs"]
mod external_agent_claude;
#[path = "agent/external_agent_runtime.rs"]
mod external_agent_runtime;
#[path = "agent/canvas_agent_workspace.rs"]
mod canvas_agent_workspace;
#[path = "agent/web.rs"]
mod assistant_web;
#[cfg_attr(not(windows), allow(dead_code, unused_imports))]
#[path = "director/blender_runtime/mod.rs"]
mod blender_runtime;
mod canvas_input;
mod billing;
mod native_rendering;
#[path = "network/proxy.rs"]
mod proxy_http;
#[path = "files/clipboard.rs"]
mod clipboard;
#[path = "files/clipboard_read.rs"]
mod clipboard_read;
#[path = "media/comfyui/mod.rs"]
mod comfyui;
#[path = "director/desk_runtime.rs"]
mod director_desk_runtime;
#[path = "media/dreamina.rs"]
mod dreamina;
#[path = "media/muse.rs"]
mod muse;
#[path = "media/xiaohongshu_reference.rs"]
mod xiaohongshu_reference;
#[path = "files/io_queue.rs"]
mod io_queue;
mod file_job;
pub mod storage_probe;
#[path = "files/transfer.rs"]
mod file_transfer;
#[path = "files/registry_write.rs"]
mod registry_write;
#[path = "files/native_project_media.rs"]
mod native_project_media;
#[path = "files/wsagent_shared.rs"]
mod wsagent_shared;
#[path = "files/object_storage/mod.rs"]
mod project_asset_storage;
#[path = "files/github_fallback.rs"]
mod github_fallback;
mod app_update;
#[path = "files/thumbnail_cache.rs"]
mod thumbnail_cache;
#[path = "files/theme_assets.rs"]
mod theme_assets;
#[path = "media/local_fonts.rs"]
mod local_fonts;
#[path = "media/reference_image_upload.rs"]
mod reference_image_upload;
#[path = "media/volcengine_tos.rs"]
mod volcengine_tos;
#[path = "media/relayon_video_upload.rs"]
mod relayon_video_upload;
#[path = "mcp/bridge.rs"]
mod mcp_bridge;
#[path = "mcp/client.rs"]
mod mcp_client;
#[cfg(feature = "local-onnx")]
#[path = "media/model_mirror.rs"]
mod model_mirror;
#[cfg(feature = "local-onnx")]
#[path = "media/onnx/mod.rs"]
pub mod onnx;
#[cfg(not(feature = "local-onnx"))]
pub mod onnx {
    const UNSUPPORTED_MESSAGE: &str =
        "x64-legacy 版本为兼容不支持 AVX 的 CPU，未包含本地 ONNX Runtime";

    fn unsupported<T>() -> Result<T, String> {
        Err(UNSUPPORTED_MESSAGE.to_string())
    }

    #[tauri::command]
    pub fn get_models_dir() -> Result<String, String> {
        unsupported()
    }

    #[tauri::command]
    pub fn check_model_exists(_model_name: String) -> Result<bool, String> {
        unsupported()
    }

    #[tauri::command]
    pub fn list_onnx_models(_webview: tauri::Webview) -> Result<String, String> {
        unsupported()
    }

    #[tauri::command]
    pub fn remove_onnx_model(_webview: tauri::Webview, _model_name: String) -> Result<(), String> {
        unsupported()
    }

    #[tauri::command]
    pub async fn download_onnx_model(
        _app: tauri::AppHandle,
        _model_name: String,
        _url: String,
        _task_id: String,
    ) -> Result<String, String> {
        unsupported()
    }

    #[tauri::command]
    pub async fn image_upscale(
        _app: tauri::AppHandle,
        _webview: tauri::Webview,
        _input_path: String,
        _output_path: String,
        _model_name: String,
        _task_id: String,
    ) -> Result<String, String> {
        unsupported()
    }

    #[tauri::command]
    pub async fn subject_matting(
        _app: tauri::AppHandle,
        _webview: tauri::Webview,
        _input_path: String,
        _output_path: String,
        _model_name: String,
        _task_id: String,
    ) -> Result<String, String> {
        unsupported()
    }

    #[tauri::command]
    pub async fn character_direction_grid(
        _app: tauri::AppHandle,
        _webview: tauri::Webview,
        _input_path: String,
    ) -> Result<String, String> {
        unsupported()
    }

    #[tauri::command]
    pub async fn speech_to_text(
        _app: tauri::AppHandle,
        _webview: tauri::Webview,
        _input_path: String,
        _model_name: String,
        _vocab_name: String,
        _task_id: String,
        _language: Option<String>,
    ) -> Result<String, String> {
        unsupported()
    }

    #[tauri::command]
    #[allow(clippy::too_many_arguments)]
    pub async fn onnx_video_depth(
        webview: tauri::Webview,
        _project_id: String,
        _source_path: String,
        _project_root: String,
        _task_id: String,
        _width: usize,
        _height: usize,
        _frame_count: usize,
        _crop: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        if webview.label() != "main" { return Err("视频深度提取仅主窗口可调用".into()); }
        crate::path_policy::ensure_trusted_caller(&webview)
            .map_err(|_| "视频深度提取仅主窗口可调用")?;
        unsupported()
    }
}
mod path_policy;
mod web_preview;
#[path = "platform/secure_random.rs"]
mod secure_random;
#[cfg(windows)]
#[path = "platform/process_job.rs"]
mod process_job;
// 源文件按领域归类；crate 根模块名保持稳定，避免改变 IPC、测试与安全调用路径。
#[path = "plugins/registry.rs"]
mod plugin_registry;
#[path = "plugins/delivery.rs"]
mod plugin_delivery;
#[path = "plugins/install_permissions.rs"]
pub mod plugin_install_permissions;
#[path = "plugins/runtime.rs"]
mod plugin_runtime;
#[path = "plugins/host_effects.rs"]
mod plugin_host_effects;
#[path = "plugins/artifacts.rs"]
mod plugin_artifacts;
#[path = "plugins/ui.rs"]
mod plugin_ui;
#[path = "plugins/window.rs"]
mod plugin_window;
#[path = "files/project_archive.rs"]
mod project_archive;
#[path = "files/project_store/mod.rs"]
mod project_store;
#[path = "files/novelwriter_delivery.rs"]
mod novelwriter_delivery;
#[path = "files/project_model_safety.rs"]
mod project_model_safety;
#[path = "files/project_execution_context.rs"]
mod project_execution_context;
#[path = "files/skill_archive.rs"]
mod skill_archive;
#[path = "files/skill_storage.rs"]
mod skill_storage;
#[path = "agent/provider_docs.rs"]
mod provider_docs;
mod secret_store;
#[path = "media/sprite_export.rs"]
mod sprite_export;
#[path = "media/sprite_processing.rs"]
mod sprite_processing;

static CHAT_WINDOW_LOCKED: AtomicBool = AtomicBool::new(false);
static CHAT_WINDOW_LOCK_OFFSET: Mutex<(i32, i32)> = Mutex::new((0, 0));
static CHAT_WINDOW_SIZE_SAVE_VERSION: AtomicU64 = AtomicU64::new(0);
static CHAT_WINDOW_LIFECYCLE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

const CHAT_WINDOW_DEFAULT_SIZE: (f64, f64) = (480.0, 720.0);
const CHAT_WINDOW_MIN_SIZE: (f64, f64) = (360.0, 480.0);
const CHAT_WINDOW_SIZE_FILE: &str = "chat-window-size.json";
#[derive(serde::Serialize, serde::Deserialize)]
struct ChatWindowSizeState {
    width: f64,
    height: f64,
}

fn chat_window_size_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|directory| directory.join(CHAT_WINDOW_SIZE_FILE))
        .map_err(|e| format!("读取应用数据目录失败: {e}"))
}

fn persist_chat_window_size(
    app: &tauri::AppHandle,
    physical_size: PhysicalSize<u32>,
    scale_factor: f64,
) -> Result<(), String> {
    if !scale_factor.is_finite() || scale_factor <= 0.0 {
        return Ok(());
    }
    let state = ChatWindowSizeState {
        width: physical_size.width as f64 / scale_factor,
        height: physical_size.height as f64 / scale_factor,
    };
    if state.width < CHAT_WINDOW_MIN_SIZE.0 || state.height < CHAT_WINDOW_MIN_SIZE.1 {
        return Ok(());
    }

    let path = chat_window_size_path(app)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建窗口状态目录失败: {e}"))?;
    }
    let json = serde_json::to_string(&state).map_err(|e| format!("序列化窗口尺寸失败: {e}"))?;
    std::fs::write(path, json).map_err(|e| format!("保存窗口尺寸失败: {e}"))
}

fn persist_current_chat_window_size(window: &WebviewWindow) {
    if let (Ok(size), Ok(scale_factor)) = (window.inner_size(), window.scale_factor()) {
        let _ = persist_chat_window_size(window.app_handle(), size, scale_factor);
    }
}

fn load_chat_window_size(
    app: &tauri::AppHandle,
    main_window: Option<&WebviewWindow>,
) -> (f64, f64) {
    let saved = chat_window_size_path(app)
        .ok()
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|json| serde_json::from_str::<ChatWindowSizeState>(&json).ok())
        .filter(|state| {
            state.width.is_finite()
                && state.height.is_finite()
                && state.width >= CHAT_WINDOW_MIN_SIZE.0
                && state.height >= CHAT_WINDOW_MIN_SIZE.1
        });
    let mut width = saved
        .as_ref()
        .map(|state| state.width)
        .unwrap_or(CHAT_WINDOW_DEFAULT_SIZE.0);
    let mut height = saved
        .as_ref()
        .map(|state| state.height)
        .unwrap_or(CHAT_WINDOW_DEFAULT_SIZE.1);

    if let Some(monitor) = main_window.and_then(|window| window.current_monitor().ok().flatten()) {
        let scale_factor = monitor.scale_factor();
        if scale_factor.is_finite() && scale_factor > 0.0 {
            let monitor_size = monitor.size();
            let max_width = monitor_size.width as f64 / scale_factor * 0.95;
            let max_height = monitor_size.height as f64 / scale_factor * 0.95;
            width = width.min(max_width.max(CHAT_WINDOW_MIN_SIZE.0));
            height = height.min(max_height.max(CHAT_WINDOW_MIN_SIZE.1));
        }
    }

    (width, height)
}

#[cfg(target_os = "windows")]
fn apply_native_window_corners(window: &WebviewWindow, rounded: bool) {
    use windows::Win32::{
        Foundation::HWND,
        Graphics::Dwm::{
            DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_DEFAULT, DWMWCP_ROUND,
        },
    };

    let Ok(hwnd) = window.hwnd() else {
        return;
    };
    let hwnd = HWND(hwnd.0);
    let preference = if rounded {
        DWMWCP_ROUND
    } else {
        DWMWCP_DEFAULT
    };
    unsafe {
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            &preference as *const _ as *const std::ffi::c_void,
            std::mem::size_of_val(&preference) as u32,
        );
    }
}

#[cfg(not(target_os = "windows"))]
fn apply_native_window_corners(_window: &WebviewWindow, _rounded: bool) {}

#[tauri::command]
fn set_main_window_native_corners(
    app: tauri::AppHandle,
    webview: tauri::Webview,
    rounded: Option<bool>,
    frame: Option<native_rendering::WindowFrame>,
) -> Result<bool, String> {
    path_policy::ensure_trusted_caller(&webview)?;
    if webview.label() != "main" {
        return Err("仅主窗口可修改原生外框".into());
    }
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "未找到主窗口".to_string())?;
    if let Some(rounded) = rounded {
        apply_native_window_corners(&window, rounded);
    }
    // 同步命令在 WebView2 的 UI 线程执行。合成对象不能跨线程使用。
    #[cfg(windows)]
    {
        native_rendering::window_frame::sync(&window, frame)
    }
    #[cfg(not(windows))]
    {
        let _ = frame;
        Ok(false)
    }
}

/// 将用户明确选择的保存目录和素材目录加入本次进程的文件与 asset 协议 scope。
/// ComfyUI 安装目录不经过此命令，仍由专用启动命令独立校验。
///
/// `base_data_dir` 另外会被记为原生侧的用户存储根：需要落到用户目录的派生数据
/// （例如智能体压缩包解压目录）由它定位，从而不必占用系统盘。
#[tauri::command]
async fn sync_authorized_directories(
    app: tauri::AppHandle,
    directories: Vec<String>,
    base_data_dir: Option<String>,
) -> Result<Vec<String>, String> {
    io_queue::NATIVE_WRITE.run("同步授权目录任务失败", move || {
        native_project_media::sync_project_recycle_roots(&app, &directories, base_data_dir.as_deref());

        let fs_scope = app.fs_scope();
        let asset_scope = app.state::<tauri::scope::Scopes>();
        let mut rejected = Vec::new();

        for directory in directories {
            let trimmed = directory.trim();
            if trimmed.is_empty() {
                continue;
            }

            let path = std::path::PathBuf::from(trimmed);
            if !path.is_absolute() {
                rejected.push(trimmed.to_string());
                continue;
            }

            let Ok(canonical) = path.canonicalize() else {
                rejected.push(trimmed.to_string());
                continue;
            };
            if !canonical.is_dir() {
                rejected.push(trimmed.to_string());
                continue;
            }

            fs_scope
                .allow_directory(&canonical, true)
                .map_err(|e| format!("文件权限授权失败 {}: {e}", canonical.display()))?;
            asset_scope
                .allow_directory(&canonical, true)
                .map_err(|e| format!("asset 协议授权失败 {}: {e}", canonical.display()))?;
        }

        Ok(rejected)
    }).await
}

#[tauri::command]
fn cancel_proxy_fetch(
    state: tauri::State<'_, ProxyHttpState>,
    request_id: String,
) -> Result<(), String> {
    proxy_http::cancel_proxy_fetch(state, request_id)
}

#[tauri::command]
async fn proxy_fetch(
    state: tauri::State<'_, ProxyHttpState>,
    req: ProxyFetchRequest,
) -> Result<ProxyFetchResponse, String> {
    proxy_http::proxy_fetch(state, req).await
}

#[tauri::command]
async fn proxy_stream_fetch(
    state: tauri::State<'_, ProxyHttpState>,
    req: ProxyFetchRequest,
    on_event: Channel<ProxyFetchStreamEvent>,
) -> Result<(), String> {
    proxy_http::proxy_stream_fetch(state, req, on_event).await
}

#[tauri::command]
async fn fetch_image_data_url(
    state: tauri::State<'_, ProxyHttpState>,
    url: String,
) -> Result<String, String> {
    proxy_http::fetch_image_data_url(state, url).await
}

/// 将文件或目录移动到系统回收站/废纸篓。
/// 只接受应用自有数据目录或用户已授权目录内的路径，避免被注入的 Renderer 删除任意文件。
#[tauri::command]
async fn move_to_trash(
    app: tauri::AppHandle,
    webview: tauri::Webview,
    path: String,
    native_project_id: Option<String>,
) -> Result<(), String> {
    path_policy::ensure_trusted_caller(&webview)?;
    io_queue::NATIVE_WRITE.tracked(app.clone(), "trash", None, "回收任务未确认，请检查目标文件", move || {
        if let Some(project_id) = native_project_id {
            return native_project_media::recycle_native_project_media_root(&webview, &project_id, &path);
        }
        path_policy::ensure_trusted_caller(&webview)?;
        let target = path_policy::authorize_path(&app, &path, path_policy::PathAccess::Read)?;
        file_job::commit_after(|| {
            path_policy::ensure_trusted_caller(&webview)?;
            if path_policy::authorize_path(&app, &path, path_policy::PathAccess::Read)? != target {
                return Err("回收路径已变化，请重新核对".into());
            }
            if target.is_dir()
                && (std::fs::symlink_metadata(target.join(path_policy::NATIVE_PROJECT_BINDING_FILE)).is_ok()
                    || std::fs::symlink_metadata(target.join("project.aicproj")).is_ok())
            {
                return Err("请从项目库回收原生项目目录".into());
            }
            Ok(())
        })?;
        trash::delete(&target).map_err(|e| format!("移动文件到回收站失败: {}", e))
    }).await
}

/// 使用指定应用打开文件（直接调用系统进程 API，绕过 shell 插件权限限制）。
/// 待打开文件必须已授权，被启动的程序必须是系统已安装应用且不在应用可写目录内。
#[tauri::command]
async fn open_with_app(
    app: tauri::AppHandle,
    webview: tauri::Webview,
    app_path: String,
    file_path: String,
) -> Result<(), String> {
    path_policy::ensure_trusted_caller(&webview)?;
    io_queue::READ.run("打开文件任务失败，请重试", move || {
        let target = path_policy::authorize_path(&app, &file_path, path_policy::PathAccess::Read)?;
        let launch_target = path_policy::authorize_launch_target(&app, &app_path)?;

        #[cfg(target_os = "windows")]
        {
            std::process::Command::new(&launch_target)
                .arg(&target)
                .spawn()
                .map_err(|e| format!("启动应用失败: {e}"))?;
        }
        #[cfg(target_os = "macos")]
        {
            // open 能启动不代表找到了应用；等它确认后，前端才停止尝试下一个候选。
            let status = std::process::Command::new("/usr/bin/open")
                .arg("-a")
                .arg(launch_target)
                .arg(target)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .map_err(|_| "无法启动应用，请检查应用安装状态".to_string())?;
            if !status.success() {
                return Err("应用未能打开文件，请检查应用安装状态与文件类型".to_string());
            }
        }
        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        {
            let _ = (launch_target, target);
            return Err("不支持的操作系统".to_string());
        }
        Ok(())
    }).await
}

/// 在系统文件管理器中打开目录，或定位并选中文件。
/// 路径会先校验授权并规范化：既避免暴露任意目录，也避免系统文件管理器在参数无效时回退到默认目录。
#[tauri::command]
async fn reveal_in_file_manager(
    app: tauri::AppHandle,
    webview: tauri::Webview,
    path: String,
    select: bool,
) -> Result<(), String> {
    path_policy::ensure_trusted_caller(&webview)?;
    io_queue::READ.run("打开文件任务失败，请重试", move || {
        // 设置面板里可以定位应用安装目录，因此这里额外允许自身安装/资源目录。
        let canonical_path = path_policy::authorize_path_with_roots(
            &app,
            &path,
            path_policy::PathAccess::Read,
            &path_policy::app_install_roots(&app),
        )?;

        if !select && !canonical_path.is_dir() {
            return Err(format!(
                "要打开的路径不是文件夹: {}",
                canonical_path.display()
            ));
        }

        #[cfg(target_os = "windows")]
        {
            // `canonicalize` 在 Windows 上通常返回 `\\?\` 扩展路径；Explorer 对该前缀支持不稳定。
            let canonical_text = canonical_path.to_string_lossy();
            let explorer_path = if let Some(path) = canonical_text.strip_prefix(r"\\?\UNC\") {
                format!(r"\\{path}")
            } else if let Some(path) = canonical_text.strip_prefix(r"\\?\") {
                path.to_string()
            } else {
                canonical_text.into_owned()
            };
            let mut command = std::process::Command::new("explorer.exe");
            if select {
                command.arg("/select,");
            }
            command
                .arg(explorer_path)
                .spawn()
                .map_err(|e| format!("启动 Windows 资源管理器失败: {e}"))?;
        }
        #[cfg(target_os = "macos")]
        {
            let mut command = std::process::Command::new("open");
            if select {
                command.arg("-R");
            }
            command
                .arg(&canonical_path)
                .spawn()
                .map_err(|e| format!("启动 Finder 失败: {e}"))?;
        }
        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        {
            let target_path = if select && canonical_path.is_file() {
                canonical_path
                    .parent()
                    .ok_or_else(|| format!("无法确定文件所在目录: {}", canonical_path.display()))?
            } else {
                canonical_path.as_path()
            };
            std::process::Command::new("xdg-open")
                .arg(target_path)
                .spawn()
                .map_err(|e| format!("启动文件管理器失败: {e}"))?;
        }

        Ok(())
    }).await
}

/// 切换当前 WebView 的开发者工具（先关闭再打开实现 toggle 效果）
#[tauri::command]
async fn toggle_devtools(app: tauri::AppHandle) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or("未找到主窗口".to_string())?;
    window.close_devtools();
    window.open_devtools();
    Ok(())
}

fn valid_chat_window_session(session_id: &str) -> bool {
    (8..=160).contains(&session_id.len())
        && session_id.bytes().all(|value| value.is_ascii_alphanumeric() || value == b'_' || value == b'-')
}

fn chat_window_url(session_id: &str) -> Result<WebviewUrl, String> {
    if !valid_chat_window_session(session_id) {
        return Err("对话窗口会话无效".into());
    }
    // 由 Tauri 根据当前 devUrl 或打包资源解析，与主窗口保持同源。
    Ok(WebviewUrl::App(format!("index.html?view=chat&session={session_id}").into()))
}

/// 同名窗口重建后旧请求不得关闭新实例；URL 由原生创建时绑定。
fn chat_window_session_matches(url: &Url, session_id: &str) -> bool {
    if !valid_chat_window_session(session_id) { return false; }
    let sessions: Vec<_> = url.query_pairs().filter(|(key, _)| key == "session").collect();
    let views: Vec<_> = url.query_pairs().filter(|(key, _)| key == "view").collect();
    sessions.len() == 1 && sessions[0].1 == session_id && views.len() == 1 && views[0].1 == "chat"
}

fn ensure_chat_window_host(webview: &tauri::Webview) -> Result<(), String> {
    path_policy::ensure_trusted_caller(webview)?;
    if webview.label() != "main" { return Err("对话窗口由主窗口管理".into()); }
    Ok(())
}

/// 打开独立的 AI 对话助手窗口
#[tauri::command]
async fn open_chat_window(app: tauri::AppHandle, webview: tauri::Webview, session_id: String, reuse_existing: Option<bool>) -> Result<(), String> {
    ensure_chat_window_host(&webview)?;
    let _guard = CHAT_WINDOW_LIFECYCLE_LOCK.lock().await;
    let url = chat_window_url(&session_id)?;
    // 复用当前窗口，保留输入、同步握手及位置锁；close 是异步事件，不能同名立即重建。
    if let Some(window) = app.get_webview_window("chat-assistant") {
        if !chat_window_session_matches(&window.url().map_err(|_| "无法核对对话窗口会话")?, &session_id) {
            return Err("原独立窗口会话尚未结束，未覆盖已有窗口".into());
        }
        window
            .unminimize()
            .map_err(|e| format!("恢复对话窗口失败: {e}"))?;
        window
            .show()
            .map_err(|e| format!("显示对话窗口失败: {e}"))?;
        window
            .set_focus()
            .map_err(|e| format!("聚焦对话窗口失败: {e}"))?;
        return Ok(());
    }
    // Renderer 查询与原生命令之间旧窗口可能已释放；旧 nonce 只能复用，不能创建新实例。
    if reuse_existing.unwrap_or(false) { return Err("原对话窗口已关闭，请重新打开".into()); }
    CHAT_WINDOW_LOCKED.store(false, Ordering::Release);

    let main_window = app.get_webview_window("main");
    let (chat_width, chat_height) = load_chat_window_size(&app, main_window.as_ref());
    let chat_window_effects = EffectsBuilder::new()
        .effects([Effect::HudWindow, Effect::Acrylic])
        .state(EffectState::FollowsWindowActiveState)
        .radius(16.0)
        .color(Color(10, 10, 15, 178))
        .build();
    let mut chat_window_builder = WebviewWindowBuilder::new(&app, "chat-assistant", url)
        .title("AI 对话助手")
        .inner_size(chat_width, chat_height)
        .min_inner_size(360.0, 480.0)
        .resizable(true)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .effects(chat_window_effects)
        .visible(false);

    if let Some(parent) = main_window.as_ref() {
        chat_window_builder = chat_window_builder
            .parent(parent)
            .map_err(|e| format!("绑定对话窗口到主窗口失败: {e}"))?;
    }

    let chat_window = chat_window_builder
        .build()
        .map_err(|e| format!("创建对话窗口失败: {e}"))?;
    apply_native_window_corners(&chat_window, true);

    // 与主窗口内的助手面板保持一致：显示在主窗口右侧，并留出相同的边距。
    let positioned = if let Some(main_window) = main_window {
        match (
            main_window.outer_position(),
            main_window.outer_size(),
            main_window.scale_factor(),
            chat_window.outer_size(),
        ) {
            (Ok(main_position), Ok(main_size), Ok(scale_factor), Ok(chat_size)) => {
                let right_margin = (10.0 * scale_factor).round() as i32;
                let top_margin = (30.0 * scale_factor).round() as i32;
                let x = main_position.x + main_size.width as i32
                    - chat_size.width as i32
                    - right_margin;
                let y = main_position.y + top_margin;
                chat_window
                    .set_position(PhysicalPosition::new(x, y))
                    .is_ok()
            }
            _ => false,
        }
    } else {
        false
    };

    if !positioned {
        let _ = chat_window.center();
    }
    if let Err(error) = chat_window.show().and_then(|_| chat_window.set_focus()) {
        // 持有生命周期锁和本次 build 返回的实例，页面未加载完成也可回收；复用窗口不走此分支。
        let _ = chat_window.destroy();
        return Err(format!("显示或聚焦对话窗口失败: {error}"));
    }

    Ok(())
}

/// 仅由主窗口在草稿交接成功后销毁绑定实例，不依赖子 Renderer 再次处理 close 事件。
#[tauri::command]
async fn close_chat_window(app: tauri::AppHandle, webview: tauri::Webview, session_id: String) -> Result<(), String> {
    ensure_chat_window_host(&webview)?;
    if !valid_chat_window_session(&session_id) { return Err("对话窗口会话无效".into()); }
    let _guard = CHAT_WINDOW_LIFECYCLE_LOCK.lock().await;
    if let Some(window) = app.get_webview_window("chat-assistant") {
        if !chat_window_session_matches(&window.url().map_err(|_| "无法核对对话窗口会话")?, &session_id) {
            return Err("对话窗口已重新打开，未关闭新会话".into());
        }
        persist_current_chat_window_size(&window);
        window
            .destroy()
            .map_err(|e| format!("关闭对话窗口失败: {e}"))?;
        // 等注册表释放标签后再允许下一次打开，防止快速收回/重开命中旧窗口。
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while app.get_webview_window("chat-assistant").is_some() {
            if tokio::time::Instant::now() >= deadline {
                return Err("对话窗口尚未完成关闭，请稍后重试".to_string());
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
    CHAT_WINDOW_LOCKED.store(false, Ordering::Release);
    Ok(())
}

#[cfg(test)]
mod chat_window_session_tests {
    use super::{chat_window_session_matches, chat_window_url, WebviewUrl};
    use url::Url;

    #[test]
    fn chat_window_uses_the_configured_app_origin_and_bound_session() {
        let session = "session-1234";
        let WebviewUrl::App(path) = chat_window_url(session).unwrap() else {
            panic!("chat must use the configured app origin");
        };
        for base in ["http://localhost:1420/", "http://127.0.0.1:15527/", "tauri://localhost/"] {
            let base = Url::parse(base).unwrap();
            let resolved = base.join(path.to_str().unwrap()).unwrap();
            assert_eq!(resolved.scheme(), base.scheme());
            assert_eq!(resolved.host_str(), base.host_str());
            assert_eq!(resolved.port(), base.port());
            assert_eq!(resolved.path(), "/index.html");
            assert!(chat_window_session_matches(&resolved, session));
        }
        assert!(chat_window_url("session-1234&view=main").is_err());
    }

    #[test]
    fn only_bound_chat_instance_matches() {
        for source in ["http://localhost:1420/?view=chat&session=session-1234", "http://tauri.localhost/index.html?view=chat&session=session-1234"] {
            let url = Url::parse(source).unwrap();
            assert!(chat_window_session_matches(&url, "session-1234"));
            assert!(!chat_window_session_matches(&url, "session-5678"));
        }
        for source in ["http://localhost:1420/?view=chat&session=session-1234&session=session-5678",
            "http://localhost:1420/?view=chat&view=main&session=session-1234",
            "http://localhost:1420/?view=main&session=session-1234",
            "http://localhost:1420/?view=chat"] {
            assert!(!chat_window_session_matches(&Url::parse(source).unwrap(), "session-1234"));
        }
        assert!(!chat_window_session_matches(&Url::parse("http://localhost:1420/?view=chat&session=short").unwrap(), "short"));
    }
}

/// 锁定或解锁对话窗口与主窗口的相对位置。
#[tauri::command]
async fn set_chat_window_locked(app: tauri::AppHandle, locked: bool) -> Result<(), String> {
    if locked {
        let main_window = app
            .get_webview_window("main")
            .ok_or("未找到主窗口".to_string())?;
        let chat_window = app
            .get_webview_window("chat-assistant")
            .ok_or("未找到对话窗口".to_string())?;
        let main_position = main_window
            .outer_position()
            .map_err(|e| format!("读取主窗口位置失败: {e}"))?;
        let chat_position = chat_window
            .outer_position()
            .map_err(|e| format!("读取对话窗口位置失败: {e}"))?;

        let mut offset = CHAT_WINDOW_LOCK_OFFSET
            .lock()
            .map_err(|_| "保存对话窗口锁定位置失败".to_string())?;
        *offset = (
            chat_position.x - main_position.x,
            chat_position.y - main_position.y,
        );
    }

    CHAT_WINDOW_LOCKED.store(locked, Ordering::Release);
    Ok(())
}

pub fn run() {
    #[allow(unused_mut)]
    let mut context = tauri::generate_context!();
    let maintenance_request = project_model_safety::cold_request()
        .expect("项目模型维护启动参数无效或此构建不允许维护");
    #[cfg(target_os = "macos")]
    let receive_plugin_delivery = maintenance_request.is_none();
    #[cfg(windows)]
    let windows_plugin_wake = if maintenance_request.is_none() {
        use plugin_delivery::{prepare_windows_launch, WindowsLaunch};
        match prepare_windows_launch(&context.config().identifier) {
            WindowsLaunch::EndPackageInvocation => return,
            WindowsLaunch::RejectDevelopmentInvocation => std::process::exit(1),
            WindowsLaunch::Continue(wake) => wake,
        }
    } else {
        None
    };
    if maintenance_request.is_some() {
        // Must happen before Builder creates any configured webview, on every OS.
        for window in &mut context.config_mut().app.windows { window.create = false; }
    }
    #[cfg(windows)]
    let main_window_config = native_rendering::defer_main_window(context.config_mut());
    // Windows WebView2/Chromium 渲染优化：
    // - CalculateNativeWinOcclusion：原生窗口遮挡检测。在虚拟显示适配器 / 远程桌面
    //   工具（MuMu、向日葵、Virtual Display 等）环境下常误判窗口被遮挡，从而错误节流。
    // - 其余生产参数强制 GPU 光栅化并忽略黑名单，但保留 Chromium 默认帧率限制。
    // - 仅诊断时可设置 AI_CANVAS_DISABLE_FRAME_RATE_LIMIT=1 临时解除帧率限制。
    #[cfg(target_os = "windows")]
    {
        let mut browser_arguments = String::from(
            "--disable-features=CalculateNativeWinOcclusion --enable-gpu-rasterization --ignore-gpu-blocklist --enable-zero-copy",
        );
        if std::env::var("AI_CANVAS_DISABLE_FRAME_RATE_LIMIT").as_deref() == Ok("1") {
            browser_arguments.push_str(" --disable-frame-rate-limit");
        }
        std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", browser_arguments);
    }

    let proxy_http_state = ProxyHttpState::new().expect("初始化代理 HTTP 客户端失败");

    let builder = tauri::Builder::default().on_page_load(|webview, payload| {
        #[cfg(windows)]
        if webview.label() == "main"
            && matches!(payload.event(), tauri::webview::PageLoadEvent::Started)
        {
            native_rendering::window_frame::clear();
        }
        #[cfg(target_os = "macos")]
        native_rendering::record_main_page_load(webview, payload);
        native_rendering::apply_window_ui_scale(webview);
        if webview.label() == "main" && matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
            web_preview::clear();
        }
        comfyui::media_source::on_page_load(webview, payload);
    });
    #[cfg(target_os = "macos")]
    let builder = builder
        .plugin(web_preview::scrollbar_plugin())
        .menu(canvas_input::build_macos_menu)
        .on_menu_event(canvas_input::handle_macos_menu_event)
        .on_web_content_process_terminate(native_rendering::recover_web_content);

    builder
        .manage(native_rendering::NativeRenderingState::default())
        .manage(proxy_http_state)
        .manage(comfyui::management::ManagementState::default())
        .manage(comfyui::runtime_console::ComfyUIRuntimeState::default())
        .manage(comfyui::progress::ComfyProgressState::default())
        .manage(comfyui::media_source::ComfyMediaState::default())
        .manage(comfyui::installer::ComfyUIInstallerState::default())
        .manage(comfyui::model_dedupe::ModelDedupeState::default())
        .manage(blender_runtime::BlenderRuntimeState::default())
        .manage(blender_runtime::ProjectGrantState::default())
        .manage(blender_runtime::production_blender_job_core())
        .manage(mcp_bridge::McpBridgeState::default())
        .manage(wsagent_shared::WsagentSharedState::default())
        .manage(plugin_delivery::DeliveryState::default())
        .manage(mcp_client::McpClientState::default())
        .manage(codex_runtime::CodexRuntimeState::default())
        .manage(antigravity_runtime::AntigravityRuntimeState::default())
        .manage(external_agent_runtime::ExternalAgentRuntimeState::default())
        .manage(canvas_agent_workspace::CanvasAgentWorkspaceState::default())
        .manage(project_asset_storage::ObjectStorageState::default())
        .manage(path_policy::UserStorageRoot::default())
        .manage(native_project_media::AssetSearchNativeRoots::default())
        .manage(native_project_media::VideoEditorNativeRoot::default())
        .manage(native_project_media::NativeProjectRecycleRoots::default())
        .manage(billing::BillingStoragePath::default())
        .manage(project_model_safety::ProjectModelMaintenanceState::default())
        .manage(project_store::ProjectStoreState::default())
        .register_uri_scheme_protocol("project-model-maintenance", project_model_safety::handle_protocol)
        .register_uri_scheme_protocol("director-desk", director_desk_runtime::handle_protocol)
        .register_uri_scheme_protocol("plugin-ui", plugin_ui::handle_protocol)
        .register_uri_scheme_protocol("plugin-window", plugin_window::handle_protocol)
        .register_uri_scheme_protocol("theme-image", theme_assets::handle_protocol)
        .register_uri_scheme_protocol("canvas-preview", web_preview::handle_protocol)
        .register_uri_scheme_protocol("xhs-reference-toolbar", xiaohongshu_reference::toolbar_protocol)
        .register_asynchronous_uri_scheme_protocol("comfy-media", comfyui::media_source::handle_protocol)
        .plugin(tauri_plugin_fs::init())
        .plugin(skill_storage::privacy_plugin())
        .plugin(comfyui::installation::privacy_plugin())
        .plugin(project_store::privacy_plugin())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_drag::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(canvas_input::init())
        .invoke_handler(tauri::generate_handler![
            native_project_media::claim_native_project_media_root,
            native_project_media::verify_native_project_storage_root,
            native_project_media::ipc::resolve_native_project_media_root,
            native_project_media::relocate_native_named_image,
            native_project_media::recycle_native_node_file,
            native_project_media::agent_workspace::access_native_agent_workspace,
            native_project_media::sync_native_asset_search_roots,
            native_project_media::resolve_asset_search_native_project_root,
            native_project_media::bind_video_editor_native_root,
            native_project_media::revoke_video_editor_native_root,
            native_project_media::resolve_video_editor_native_root,
            native_project_media::resolve_native_project_media_subroot,
            native_project_media::ipc::write_native_project_media,
            native_project_media::read_native_project_media,
            project_model_safety::project_model_get_maintenance_lease,
            project_model_safety::project_model_verify_maintenance_lease,
            project_model_safety::project_model_get_production_stop_evidence,
            project_model_safety::project_model_open_backup,
            project_model_safety::project_model_write_backup_entry,
            project_model_safety::project_model_read_backup_entry,
            project_model_safety::project_model_seal_backup,
            project_model_safety::project_model_verify_backup_seal,
            theme_assets::store_theme_image,
            web_preview::web_preview_session,
            reference_image_upload::optimize_reference_png,
            reference_image_upload::optimize_reference_jpeg,
            volcengine_tos::upload_volcengine_tos_reference,
            volcengine_tos::cancel_volcengine_tos_upload,
            relayon_video_upload::prepare_relayon_video_upload,
            relayon_video_upload::append_relayon_video_upload,
            relayon_video_upload::seal_relayon_video_upload,
            relayon_video_upload::submit_relayon_video_upload,
            relayon_video_upload::cancel_relayon_video_upload,
            billing::billing_upsert,
            billing::billing_query,
            billing::billing_get_by_task,
            billing::billing_clear_preview,
            billing::billing_clear,
            billing::billing_export,
            billing::billing_set_storage_path,
            billing::billing_get_storage_path,
            billing::billing_has_history,
            fetch_image_data_url,
            comfyui::media_source::open_comfy_media_source,
            comfyui::media_source::close_comfy_media_source,
            proxy_fetch,
            proxy_stream_fetch,
            cancel_proxy_fetch,
            assistant_web::assistant_web_search,
            assistant_web::assistant_web_extract,
            assistant_web::assistant_web_render,
            provider_docs::provider_docs_read,
            blender_runtime::discover_blender_installations,
            blender_runtime::register_blender_installation,
            blender_runtime::sculta::director_sculta,
            blender_runtime::project_grant::create_blender_project_grant,
            blender_runtime::project_grant::revoke_blender_project_grant,
            blender_runtime::start_blender_job,
            blender_runtime::get_blender_job_status,
            blender_runtime::cancel_blender_job,
            blender_runtime::collect_blender_job_result,
            agent_package::agent_source_link,
            agent_package::agent_package_import_archive,
            agent_package::agent_source_remove,
            agent_package::agent_source_read_text,
            project_archive::pack_project_archive,
            project_archive::verify_project_archive_publication,
            project_archive::unpack_project_archive,
            project_store::project_store_list,
            project_store::project_store_probe_roots,
            project_store::project_store_pick_directory,
            project_store::project_store_pick_file,
            project_store::project_store_inspect_candidate,
            project_store::project_store_create,
            project_store::project_store_register_open,
            project_store::project_store_close,
            project_store::project_store_unregister,
            project_store::project_store_relocate,
            project_store::project_store_read,
            project_store::project_store_commit,
            project_store::project_store_recover_backup,
            project_store::project_store_write_cover,
            project_store::project_store_read_cover,
            novelwriter_delivery::novelwriter_sync_publish_bindings,
            novelwriter_delivery::novelwriter_sync_list,
            novelwriter_delivery::novelwriter_sync_unpack,
            novelwriter_delivery::novelwriter_sync_respond,
            project_archive::inspect_project_archive_assets,
            project_archive::publish_project_import_assets,
            skill_archive::read_skill_archive,
            skill_storage::save_skill_files,
            skill_storage::register_skill_folder,
            skill_storage::list_skill_source_files,
            skill_storage::read_skill_source_file,
            skill_storage::remove_skill_source_files,
            thumbnail_cache::prepare_project_thumbnail,
            thumbnail_cache::write_project_thumbnail,
            thumbnail_cache::prepare_project_agent_workspace,
            file_transfer::copy_file_streamed,
            file_transfer::copy_asset_folder,
            file_transfer::copy_asset_file_to_folder,
            file_transfer::finish_asset_file_move,
            file_transfer::download_file_streamed,
            app_update::download_app_update,
            file_transfer::cancel_file_transfer,
            project_asset_storage::project_asset_storage_snapshot,
            project_asset_storage::project_asset_storage_save_connection,
            project_asset_storage::project_asset_storage_remove_connection,
            project_asset_storage::project_asset_storage_bind_project,
            project_asset_storage::project_asset_storage_probe_project,
            project_asset_storage::project_asset_storage_unbind_project,
            project_asset_storage::project_asset_storage_cancel,
            project_asset_storage::project_asset_storage_preview_cleanup,
            project_asset_storage::project_asset_storage_apply_cleanup,
            project_asset_storage::project_asset_storage_preview_asset_delete,
            project_asset_storage::project_asset_storage_apply_asset_delete,
            project_asset_storage::project_asset_storage_list_heads,
            project_asset_storage::project_asset_storage_prepare_publish,
            project_asset_storage::project_asset_storage_publish_revision,
            project_asset_storage::project_asset_storage_download_revision,
            project_asset_storage::project_asset_storage_recover_operation,
            project_asset_storage::project_asset_storage_acknowledge_apply,
            director_desk_runtime::director_desk_runtime_status,
            director_desk_runtime::install_director_desk_runtime,
            director_desk_runtime::cancel_director_desk_install,
            director_desk_runtime::remove_director_desk_runtime,
            file_job::control::control_file_job,
            move_to_trash,
            clipboard::copy_files_to_clipboard,
            clipboard_read::read_canvas_clipboard,
            clipboard_read::read_asset_folder_clipboard,
            dreamina::dreamina_login_start,
            dreamina::dreamina_login_runtime,
            dreamina::dreamina_logout,
            dreamina::dreamina_status,
            dreamina::dreamina_generate,
            dreamina::dreamina_query_result,
            muse::muse_login_open,
            muse::muse_auth_status,
            muse::muse_import_cookies,
            muse::muse_logout,
            muse::muse_prepare,
            muse::muse_submit,
            muse::muse_send,
            muse::muse_cancel_prepared,
            muse::muse_release,
            muse::muse_query,
            muse::muse_task_open,
            xiaohongshu_reference::xiaohongshu_reference_open,
            xiaohongshu_reference::xiaohongshu_reference_focus,
            xiaohongshu_reference::xiaohongshu_reference_import,
            xiaohongshu_reference::xiaohongshu_reference_set_status,
            xiaohongshu_reference::xiaohongshu_reference_close,
            open_chat_window,
            close_chat_window,
            set_chat_window_locked,
            open_with_app,
            reveal_in_file_manager,
            toggle_devtools,
            set_main_window_native_corners,
            native_rendering::sync_native_performance_mode,
            native_rendering::set_app_ui_scale,
            native_rendering::consume_webview_recovery,
            sync_authorized_directories,
            comfyui::launch_comfyui,
            comfyui::progress::stream_comfyui_progress,
            comfyui::progress::cancel_comfyui_progress,
            comfyui::runtime_console::get_comfyui_runtime_status,
            comfyui::installation::select_comfyui_installation,
            comfyui::installation::get_comfyui_installation,
            comfyui::installer::get_comfyui_install_info,
            comfyui::installer::choose_comfyui_install_target,
            comfyui::installer::install_comfyui_portable,
            comfyui::installer::cancel_comfyui_install,
            comfyui::open_comfyui_window,
            comfyui::complete_comfyui_workflow_save,
            comfyui::management::open_comfyui_settings_window,
            comfyui::management::get_comfyui_management_snapshot,
            comfyui::management::list_comfyui_versions,
            comfyui::management::apply_comfyui_repository_action,
            comfyui::management::list_comfyui_catalog,
            comfyui::management::install_comfyui_extension,
            comfyui::management::install_comfyui_dependencies,
            comfyui::management::cancel_comfyui_dependencies,
            comfyui::model_dedupe::scan_comfyui_duplicate_models,
            comfyui::model_dedupe::choose_comfyui_model_scan_root,
            comfyui::model_dedupe::cancel_comfyui_model_scan,
            comfyui::model_dedupe_links::apply_comfyui_model_deduplication,
            comfyui::model_dedupe_links::apply_comfyui_model_deduplication_batch,
            comfyui::model_dedupe_history::list_comfyui_model_dedupe_history,
            comfyui::model_dedupe_links::list_comfyui_model_dedupe_recoveries,
            comfyui::model_dedupe_links::recover_comfyui_model_dedupe,
            comfyui::launch_settings::get_comfyui_launch_settings,
            comfyui::launch_settings::save_comfyui_launch_settings,
            comfyui::launch_settings::configure_comfyui_shared_models,
            comfyui::runtime_console::start_comfyui_managed,
            comfyui::runtime_console::stop_comfyui_managed,
            comfyui::runtime_console::get_comfyui_runtime_snapshot,
            onnx::get_models_dir,
            onnx::check_model_exists,
            onnx::list_onnx_models,
            onnx::remove_onnx_model,
            onnx::image_upscale,
            onnx::subject_matting,
            onnx::speech_to_text,
            onnx::onnx_video_depth,
            onnx::character_direction_grid,
            sprite_export::export_sprite_frames,
            sprite_processing::preview_sprite_sheet,
            onnx::download_onnx_model,
            mcp_bridge::mcp_bridge_start,
            mcp_bridge::mcp_bridge_stop,
            mcp_bridge::mcp_bridge_status,
            mcp_bridge::mcp_bridge_respond,
            wsagent_shared::wsagent_shared_activate,
            wsagent_shared::wsagent_shared_status,
            wsagent_shared::wsagent_shared_connect,
            wsagent_shared::media::wsagent_shared_open,
            wsagent_shared::media::wsagent_shared_media_list,
            wsagent_shared::media::wsagent_shared_media_preview,
            wsagent_shared::media::wsagent_shared_media_import,
            wsagent_shared::entities::wsagent_shared_entities_list,
            wsagent_shared::entities::wsagent_shared_entities_apply,
            wsagent_shared::scripts::wsagent_shared_scripts_list,
            wsagent_shared::scripts::wsagent_shared_scripts_read,
            wsagent_shared::scripts::wsagent_shared_scripts_apply,
            wsagent_shared::plugin_install::wsagent_plugin_install_project,
            wsagent_shared::wsagent_shared_revoke,
            wsagent_shared::wsagent_shared_list,
            wsagent_shared::wsagent_shared_read,
            wsagent_shared::wsagent_shared_preview,
            wsagent_shared::wsagent_shared_publish,
            mcp_client::mcp_client_configure,
            mcp_client::mcp_client_fetch,
            mcp_client::mcp_client_cancel,
            secret_store::secret_set,
            secret_store::secret_get,
            secret_store::secret_delete,
            secret_store::secret_store_available,
            codex_runtime::codex_runtime_status,
            codex_runtime::codex_runtime_account,
            codex_runtime::codex_runtime_register,
            codex_runtime::codex_runtime_configure,
            codex_runtime::codex_runtime_remove,
            codex_runtime::codex_runtime_start,
            codex_runtime::codex_runtime_cancel,
            codex_runtime::codex_runtime_collect,
            antigravity_runtime::antigravity_runtime_status,
            antigravity_runtime::antigravity_runtime_account,
            antigravity_runtime::antigravity_runtime_register,
            antigravity_runtime::antigravity_runtime_configure,
            antigravity_runtime::antigravity_runtime_remove,
            antigravity_runtime::antigravity_runtime_start,
            antigravity_runtime::antigravity_runtime_cancel,
            antigravity_runtime::antigravity_runtime_collect,
            external_agent_runtime::external_agent_runtime_status,
            external_agent_runtime::external_agent_runtime_register,
            external_agent_runtime::external_agent_runtime_configure,
            external_agent_runtime::external_agent_runtime_remove,
            external_agent_runtime::external_agent_runtime_start,
            external_agent_runtime::external_agent_runtime_cancel,
            external_agent_runtime::external_agent_runtime_collect,
            canvas_agent_workspace::canvas_agent_workspace_grant,
            canvas_agent_workspace::canvas_agent_workspace_revoke,
            canvas_agent_workspace::canvas_agent_workspace_snapshot,
            canvas_agent_workspace::canvas_agent_workspace_worktree_prepare,
            canvas_agent_workspace::canvas_agent_workspace_worktree_cleanup,
            local_fonts::list_local_fonts,
            plugin_delivery::plugin_delivery_take,
            plugin_delivery::plugin_delivery_check,
            plugin_delivery::plugin_delivery_finish,
            plugin_registry::stage_plugin_revision,
            plugin_registry::activate_plugin_revision,
            plugin_registry::ensure_plugin_registration,
            plugin_registry::set_plugin_registration_enabled,
            plugin_registry::remove_plugin_registration,
            plugin_registry::repair_plugin_registry,
            plugin_registry::get_plugin_registration_status,
            plugin_registry::read_plugin_package_resource,
            plugin_window::open_plugin_ui_window,
            plugin_window::close_plugin_ui_window,
            plugin_window::respond_plugin_ui_window_request,
            plugin_window::plugin_ui_window_request,
            plugin_runtime::execute_node_plugin_tool,
            plugin_runtime::cancel_node_plugin_tool,
            plugin_artifacts::prepare_plugin_media_workspace,
            plugin_artifacts::read_plugin_media_artifact,
            plugin_artifacts::release_plugin_media_workspace,
            plugin_host_effects::execute_plugin_host_effect,
            plugin_host_effects::cancel_plugin_host_effect,
            plugin_runtime::get_python_plugin_runtime_status,
        ])
        .on_window_event(|window, event| {
            wsagent_shared::on_window_event(window, event);
            project_model_safety::on_window_event(window, event);
            plugin_window::on_window_event(window, event);
            comfyui::progress::on_window_event(window, event);
            comfyui::media_source::on_window_event(window, event);
            xiaohongshu_reference::on_window_event(window, event);
            if window.label() == "chat-assistant" {
                if let tauri::WindowEvent::Resized(size) = event {
                    let Ok(scale_factor) = window.scale_factor() else {
                        return;
                    };
                    let app = window.app_handle().clone();
                    let size = *size;
                    let save_version =
                        CHAT_WINDOW_SIZE_SAVE_VERSION.fetch_add(1, Ordering::AcqRel) + 1;
                    tauri::async_runtime::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(350)).await;
                        if CHAT_WINDOW_SIZE_SAVE_VERSION.load(Ordering::Acquire) == save_version {
                            let _ = persist_chat_window_size(&app, size, scale_factor);
                        }
                    });
                }
                return;
            }
            if window.label() == "main" && matches!(event, tauri::WindowEvent::Destroyed) {
                project_store::shutdown(window.app_handle());
                #[cfg(windows)]
                native_rendering::window_frame::shutdown();
            }
            if window.label() != "main" || !CHAT_WINDOW_LOCKED.load(Ordering::Acquire) {
                return;
            }
            let tauri::WindowEvent::Moved(main_position) = event else {
                return;
            };
            let Ok(offset) = CHAT_WINDOW_LOCK_OFFSET.lock() else {
                return;
            };
            if let Some(chat_window) = window.app_handle().get_webview_window("chat-assistant") {
                let _ = chat_window.set_position(PhysicalPosition::new(
                    main_position.x + offset.0,
                    main_position.y + offset.1,
                ));
            }
        })
        .setup(move |_app| {
            #[cfg(target_os = "macos")]
            native_rendering::record_app_started(_app.handle());
            // 凭据目录只允许本进程的 secret_* 命令访问：从 fs 与 asset scope 中拒掉，
            // 否则 Renderer 能绕过命令直接读走整份凭据文件
            secret_store::deny_secret_dir_access(_app.handle());
            // Agent 外部来源的真实路径只保存在 Rust 私有注册表中，Renderer 仅持有 sourceId。
            // 拒绝失败只影响 Agent 子系统的诊断，不得阻断普通功能启动。
            agent_package::deny_agent_private_dir_access(_app.handle());
            codex_runtime::protect_private_dir(_app.handle()).map_err(std::io::Error::other)?;
            antigravity_runtime::protect_private_dir(_app.handle()).map_err(std::io::Error::other)?;
            external_agent_runtime::protect_private_dir(_app.handle()).map_err(std::io::Error::other)?;
            // 插件入口源码与活动/回滚版本只保存在 Rust 私有注册表中。
            plugin_registry::deny_plugin_private_dir_access(_app.handle());
            project_model_safety::deny_private_access(_app.handle()).map_err(std::io::Error::other)?;
            if let Some(request) = maintenance_request {
                project_model_safety::start_maintenance(_app, request).map_err(std::io::Error::other)?;
                return Ok(());
            }
            if let Err(error) = blender_runtime::prepare_blender_private_runtime(_app.handle()) {
                eprintln!("[blender-runtime] {error}");
            }

            #[cfg(windows)]
            {
                // Keep WebView2's existing core initialization order, then attach the preview script.
                _app.handle().plugin(web_preview::scrollbar_plugin())?;
                native_rendering::create_main_window(_app, main_window_config)?;
                if let Some(wake) = windows_plugin_wake {
                    wake.start(_app.handle());
                }
            }
            Ok(())
        })
        .build(context)
        .expect("error while building tauri application")
        .run(move |app_handle, event| {
            path_policy::authorize_native_drop(app_handle, &event);
            #[cfg(target_os = "macos")]
            if receive_plugin_delivery {
                if let tauri::RunEvent::Opened { urls } = &event {
                    plugin_delivery::on_opened(app_handle, urls);
                }
            }
            if matches!(event, tauri::RunEvent::Exit) {
                project_store::shutdown(app_handle);
                #[cfg(windows)]
                native_rendering::window_frame::shutdown();
                #[cfg(windows)]
                plugin_delivery::stop_windows_wake(app_handle);
                codex_runtime::shutdown(app_handle);
                antigravity_runtime::shutdown(app_handle);
                external_agent_runtime::shutdown(app_handle);
                canvas_agent_workspace::shutdown(app_handle);
                comfyui::progress::shutdown_progress(app_handle);
                comfyui::installer::shutdown_installation(app_handle);
                comfyui::runtime_console::shutdown_runtime(app_handle);
                comfyui::media_source::shutdown(app_handle);
                plugin_window::revoke_all_sessions();
                app_handle
                    .state::<blender_runtime::BlenderJobCore>()
                    .shutdown();
            }
        });
}
