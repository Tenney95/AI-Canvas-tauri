//! 自包含文件夹项目存储（`project.aicproj` + `.aicanvas/project.db`）的原生主入口。
//!
//! 权限与安全边界：
//! - 所有命令仅向本地 `main` 窗口开放，并在命令内部双重校验 `ensure_trusted_caller` 与窗口标签。
//! - 私有项目注册表由 `privacy_plugin()` 在首个窗口创建前隔离，不允许 Renderer 直接读写。
//! - 直接打开的任意位置项目严格原地挂载、原地读写，绝不移动或复制到全局 `baseDataDir`。

pub(crate) mod backup;
pub(crate) mod database;
pub(crate) mod error;
pub(crate) mod manifest;
pub(crate) mod registry;
mod relocation;
pub(crate) mod session;
pub(crate) mod transport;

#[cfg(test)]
mod tests;

use backup::BackupEntry;
use database::{
    checkpoint_and_switch_delete, initialize_new_database, mark_migrated_from_idb, open_connection,
    open_readonly_connection, rekey_cloned_project, CommitReceipt, ProjectCommitBatch,
    ProjectReadQuery,
};
use error::{
    new_prefixed_uuid, now_millis, random_hex_16, valid_prefixed_uuid, validate_project_kind,
    validate_project_name, ProjectStoreError, StoreResult,
};
use manifest::{
    ensure_plain_dir_chain, ensure_plain_file, read_cover_bytes, read_manifest, write_cover_bytes,
    write_manifest_atomic, ProjectManifest, MANIFEST_FILE_NAME, META_DIR_NAME,
};
use registry::{
    get_registered_entry, inspect_candidate,
    isolate_private_storage, list_registered_projects, probe_registered_roots,
    resolve_candidate_directory, same_canonical_path, sync_registry_manifest_cache,
    touch_last_opened, unregister_project, upsert_registry_entry, validate_project_directory,
    CandidateInspection, ProjectOrigin, ProjectRootProbeStatus, ProjectStorageFormat,
    RegisteredProjectSummary, RegistryEntry,
};
use session::{acquire_project_lock, ProjectSessionManager};

use crate::path_policy::{
    canonicalize_simplified, ensure_trusted_caller, is_link_or_reparse, overlaps_private_app_path,
    verified_user_storage_root,
};
use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine};
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    fs,
    path::{Component, Path, PathBuf},
    sync::Mutex,
};
use tauri::{ipc::Response, AppHandle, Manager, Runtime, State, Webview};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_fs::FsExt;

const MAX_PENDING_CANDIDATES: usize = 32;
const META_HEADER: &str = "x-aic-project-store-meta";
const MAX_HEADER_BYTES: usize = 8192;
const MAX_PROJECT_FOLDER_NAME_BYTES: usize = 160;

#[derive(Default)]
pub struct ProjectStoreState {
    pub(crate) sessions: ProjectSessionManager,
    pending_candidates: Mutex<VecDeque<(String, PathBuf)>>,
    relocations: std::sync::Arc<Mutex<VecDeque<relocation::Rollback>>>,
}

impl ProjectStoreState {
    fn remember_candidate(&self, path: PathBuf) -> StoreResult<String> {
        let id = random_hex_16()?;
        let mut queue = self
            .pending_candidates
            .lock()
            .map_err(|_| ProjectStoreError::internal("候选路径缓存不可用"))?;
        while queue.len() >= MAX_PENDING_CANDIDATES {
            queue.pop_front();
        }
        queue.push_back((id.clone(), path));
        Ok(id)
    }

    fn lookup_candidate(&self, candidate_id: &str) -> StoreResult<Option<PathBuf>> {
        let queue = self
            .pending_candidates
            .lock()
            .map_err(|_| ProjectStoreError::internal("候选路径缓存不可用"))?;
        Ok(queue
            .iter()
            .rev()
            .find(|(id, _)| id == candidate_id)
            .map(|(_, path)| path.clone()))
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PickedCandidate {
    pub candidate_id: String,
    pub path: String,
    pub display_name: String,
    pub is_file: bool,
    /// `"directory" | "project-manifest" | "project-archive"`
    pub file_kind: &'static str,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedProjectResult {
    pub entry: RegistryEntry,
    pub manifest: ProjectManifest,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub initial_canvas_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CandidateInput {
    pub candidate_id: Option<String>,
    pub dropped_path: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateProjectInput {
    #[serde(default)]
    pub materializing: bool,
    pub name: String,
    #[serde(default = "default_standalone_kind")]
    pub kind: String,
    #[serde(default)]
    pub parent_candidate: Option<CandidateInput>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub canvas_id: Option<String>,
}

fn default_standalone_kind() -> String {
    "standalone".to_string()
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RegisterOpenMode {
    /// 正常原地打开已存在的文件夹项目（若已登记且路径一致直接打开）。
    Open,
    /// 直接激活本机私有注册表中已登记的文件夹项目（无需重新弹出选择器）。
    OpenRegistered,
    /// 对复制的克隆目录原地重签全新 p2/e2/c2 身份并独立登记，绝不复制到 baseDataDir。
    CloneNewId,
    /// 将已登记项目原地重绑到移动后的新位置。
    RelocateExisting,
    /// 经用户明确确认后，在已有普通文件夹内原地初始化工程文件（保留目录内全部原有文件）。
    InitPlainFolder,
    /// 将现有 v0.11.x（p2/e2/c2）项目在其原物理绑定目录内无损落盘升级为自包含文件夹项目。
    UpgradeLegacyNative,
    /// 将处于受限目录的旧版 v0.11.x 项目安全复制迁出到用户选择的合法目录并落盘为自包含文件夹（保留原目录不删）。
    MigrateLegacyNative,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RegisterOpenInput {
    #[serde(default)]
    pub resume_materialization: bool,
    #[serde(default)]
    pub candidate: Option<CandidateInput>,
    #[serde(default)]
    pub project_id: Option<String>,
    pub mode: RegisterOpenMode,
    #[serde(default)]
    pub init_name: Option<String>,
    #[serde(default)]
    pub init_kind: Option<String>,
    #[serde(default)]
    pub init_storage_root_ref: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReadRequestEnvelope {
    project_id: String,
    query: ProjectReadQuery,
    #[serde(default)]
    binary: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CommitRequestEnvelope {
    project_id: String,
    batch: ProjectCommitBatch,
    #[serde(default)]
    allow_reconnect: bool,
    #[serde(default)]
    media_receipt: bool,
    #[serde(default)]
    export_journal: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CoverWriteMeta {
    project_id: String,
    #[serde(default)]
    canvas_id: Option<String>,
}

/// 在 fs 插件之后、首个 Renderer 创建前隔离 `$APPDATA/project-registry`。
pub(crate) fn privacy_plugin<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("project-store-privacy")
        .setup(|app, _| {
            isolate_private_storage(app).map_err(|_| {
                std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "无法隔离项目注册表私有目录",
                )
            })?;
            Ok(())
        })
        .build()
}

/// 供 `path_policy.rs` 与归档模块识别受保护的项目工程元文件（`project.aicproj` 与 `.aicanvas/`）。
pub(crate) fn is_project_meta_path(path: &Path) -> bool {
    if path
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.eq_ignore_ascii_case(MANIFEST_FILE_NAME))
    {
        return true;
    }
    path.components().any(|component| {
        matches!(
            component,
            Component::Normal(name)
                if name
                    .to_str()
                    .is_some_and(|text| text.eq_ignore_ascii_case(META_DIR_NAME))
        )
    })
}

/// 退出应用或主窗口销毁时优雅收口：排空写入、收敛 WAL 并释放目录锁。
pub(crate) fn shutdown<R: Runtime>(app: &AppHandle<R>) {
    if let Some(state) = app.try_state::<ProjectStoreState>() {
        state.sessions.shutdown();
    }
}

fn ensure_main_caller<R: Runtime>(webview: &Webview<R>) -> StoreResult<()> {
    ensure_trusted_caller(webview).map_err(ProjectStoreError::permission_denied)?;
    if webview.label() != "main" {
        return Err(ProjectStoreError::permission_denied(
            "项目工程存储命令仅允许主窗口调用",
        ));
    }
    Ok(())
}

/// 解析候选路径：只接受原生对话框签发的 `candidateId`，或已由 OS 原生拖放登记进 `fs_scope` 的路径。
fn resolve_authorized_candidate<R: Runtime>(
    app: &AppHandle<R>,
    state: &ProjectStoreState,
    input: &CandidateInput,
) -> StoreResult<PathBuf> {
    match (&input.candidate_id, &input.dropped_path) {
        (Some(id), None) => state
            .lookup_candidate(id)?
            .ok_or_else(|| ProjectStoreError::permission_denied("目录选择凭据无效或已过期，请重新选择")),
        (None, Some(raw)) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() || trimmed != raw || raw.chars().any(char::is_control) {
                return Err(ProjectStoreError::invalid_path("拖入路径格式无效"));
            }
            let path = PathBuf::from(trimmed);
            if !path.is_absolute() {
                return Err(ProjectStoreError::invalid_path("拖入路径必须为绝对路径"));
            }
            let canonical = canonicalize_simplified(&path)
                .map_err(|error| ProjectStoreError::from_io(&error, "解析拖入路径失败"))?;
            if !app.fs_scope().is_allowed(&canonical) {
                return Err(ProjectStoreError::permission_denied(
                    "该路径未通过系统选择器或原生拖放授权，已拒绝访问",
                ));
            }
            Ok(canonical)
        }
        _ => Err(ProjectStoreError::invalid_input(
            "必须提供原生选择凭据或已授权拖入路径之一",
        )),
    }
}

fn reserved_device_name(name: &str) -> bool {
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || ["COM", "LPT"].iter().any(|&prefix| {
        stem.strip_prefix(prefix).is_some_and(|suffix| {
            matches!(
                suffix,
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
    })
}

fn sanitize_folder_segment(name: &str) -> String {
    let mut cleaned: String = name
        .chars()
        .filter(|ch| !ch.is_control())
        .map(|ch| if "<>:\"|?*/\\".contains(ch) { '_' } else { ch })
        .collect();
    cleaned = cleaned
        .trim_matches(|ch: char| ch == '.' || ch.is_whitespace())
        .to_owned();
    if reserved_device_name(&cleaned) {
        cleaned.insert(0, '_');
    }
    let mut end = cleaned.len().min(MAX_PROJECT_FOLDER_NAME_BYTES);
    while !cleaned.is_char_boundary(end) {
        end -= 1;
    }
    cleaned.truncate(end);
    cleaned = cleaned
        .trim_end_matches(|ch: char| ch == '.' || ch.is_whitespace())
        .to_owned();
    if reserved_device_name(&cleaned) {
        cleaned.insert(0, '_');
    }
    if cleaned.is_empty() {
        "project".into()
    } else {
        cleaned
    }
}

fn build_readable_folder_name(name: &str, project_id: &str) -> String {
    let short_id = project_id
        .strip_prefix("p2-")
        .and_then(|rest| rest.get(..8))
        .unwrap_or("project");
    format!("{}-{short_id}", sanitize_folder_segment(name))
}

const MAX_LEGACY_MIGRATION_DEPTH: usize = 32;
const MAX_LEGACY_MIGRATION_ENTRIES: usize = 100_000;
const LEGACY_BINDING_MARKER: &str = ".ai-canvas-native-project.json";

pub(crate) fn paths_overlap_for_migration(left: &Path, right: &Path) -> bool {
    #[cfg(windows)]
    let (left, right) = (
        PathBuf::from(left.to_string_lossy().replace('/', "\\").to_lowercase()),
        PathBuf::from(right.to_string_lossy().replace('/', "\\").to_lowercase()),
    );
    #[cfg(not(windows))]
    let (left, right) = (left.to_path_buf(), right.to_path_buf());
    left.starts_with(&right) || right.starts_with(&left)
}

/// 将旧项目目录中的普通素材文件与子目录无损复制到新项目目录，跳过旧绑定标记且拒绝链接/特殊项，绝不改动原目录。
pub(crate) fn copy_legacy_project_media_tree(src: &Path, dst: &Path) -> StoreResult<()> {
    let src_meta = fs::symlink_metadata(src)
        .map_err(|error| ProjectStoreError::from_io(&error, "读取原项目目录失败"))?;
    if !src_meta.is_dir() || is_link_or_reparse(&src_meta) {
        return Err(ProjectStoreError::invalid_path(
            "原项目目录必须是普通文件夹，不能是符号链接或目录联接",
        ));
    }
    let mut stack: Vec<(PathBuf, PathBuf, usize)> = vec![(src.to_path_buf(), dst.to_path_buf(), 0)];
    let mut total_entries = 0usize;

    while let Some((cur_src, cur_dst, depth)) = stack.pop() {
        if depth > MAX_LEGACY_MIGRATION_DEPTH {
            return Err(ProjectStoreError::invalid_path(
                "原项目目录层级过深，已阻止迁出",
            ));
        }
        let entries = fs::read_dir(&cur_src)
            .map_err(|error| ProjectStoreError::from_io(&error, "读取原项目目录内容失败"))?;
        for entry in entries {
            total_entries += 1;
            if total_entries > MAX_LEGACY_MIGRATION_ENTRIES {
                return Err(ProjectStoreError::invalid_path(
                    "原项目目录文件数量超出迁出上限，请先清理后再试",
                ));
            }
            let entry = entry
                .map_err(|error| ProjectStoreError::from_io(&error, "枚举原项目素材失败"))?;
            let file_name = entry.file_name();
            if depth == 0
                && file_name.to_str().is_some_and(|name| {
                    name.eq_ignore_ascii_case(LEGACY_BINDING_MARKER)
                        || name.eq_ignore_ascii_case(MANIFEST_FILE_NAME)
                        || name.eq_ignore_ascii_case(META_DIR_NAME)
                })
            {
                continue;
            }
            let entry_path = entry.path();
            let meta = fs::symlink_metadata(&entry_path)
                .map_err(|error| ProjectStoreError::from_io(&error, "检查原项目素材属性失败"))?;
            if is_link_or_reparse(&meta) {
                return Err(ProjectStoreError::invalid_path(
                    "原项目目录包含符号链接或目录联接，已阻止迁出",
                ));
            }
            let next_dst = cur_dst.join(&file_name);
            if meta.is_dir() {
                fs::create_dir(&next_dst)
                    .map_err(|error| ProjectStoreError::from_io(&error, "创建迁出素材子目录失败"))?;
                stack.push((entry_path, next_dst, depth + 1));
            } else if meta.is_file() {
                fs::copy(&entry_path, &next_dst)
                    .map_err(|error| ProjectStoreError::from_io(&error, "复制旧项目素材文件失败"))?;
            } else {
                return Err(ProjectStoreError::invalid_path(
                    "原项目目录包含不支持的特殊文件，已阻止迁出",
                ));
            }
        }
    }
    Ok(())
}

fn resolve_default_base_dir<R: Runtime>(app: &AppHandle<R>) -> StoreResult<PathBuf> {
    if let Some(user_root) = verified_user_storage_root(app)
        .map_err(ProjectStoreError::directory_unavailable)?
    {
        ensure_plain_dir_chain(&user_root)?;
        return Ok(user_root);
    }
    let app_data = app
        .path()
        .app_data_dir()
        .map_err(|_| ProjectStoreError::directory_unavailable("无法定位应用数据目录"))?;
    let data_dir = app_data.join("data");
    if fs::symlink_metadata(&data_dir).is_err() {
        fs::create_dir_all(&data_dir)
            .map_err(|error| ProjectStoreError::from_io(&error, "创建默认项目存储根目录失败"))?;
    }
    ensure_plain_dir_chain(&data_dir)?;
    canonicalize_simplified(&data_dir)
        .map_err(|error| ProjectStoreError::from_io(&error, "解析默认项目存储根目录失败"))
}

#[tauri::command]
pub async fn project_store_list<R: Runtime>(
    webview: Webview<R>,
    app: AppHandle<R>,
) -> StoreResult<Vec<RegisteredProjectSummary>> {
    ensure_main_caller(&webview)?;
    tokio::task::spawn_blocking(move || list_registered_projects(&app))
        .await
        .map_err(|_| ProjectStoreError::internal("读取已登记项目列表任务异常"))?
}

#[tauri::command]
pub async fn project_store_probe_roots<R: Runtime>(
    webview: Webview<R>,
    app: AppHandle<R>,
    project_ids: Option<Vec<String>>,
) -> StoreResult<Vec<ProjectRootProbeStatus>> {
    ensure_main_caller(&webview)?;
    probe_registered_roots(app, project_ids).await
}

#[tauri::command]
pub async fn project_store_pick_directory<R: Runtime>(
    webview: Webview<R>,
    app: AppHandle<R>,
    state: State<'_, ProjectStoreState>,
    title: Option<String>,
) -> StoreResult<Option<PickedCandidate>> {
    ensure_main_caller(&webview)?;
    isolate_private_storage(&app).map_err(ProjectStoreError::permission_denied)?;
    let main = app
        .get_webview_window("main")
        .ok_or_else(|| ProjectStoreError::internal("未找到主窗口"))?;
    let dialog_title = title
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty() && text.chars().count() <= 80 && !text.chars().any(char::is_control))
        .unwrap_or("选择项目文件夹")
        .to_string();

    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_parent(&main)
        .set_title(&dialog_title)
        .pick_folder(move |selected| {
            let _ = tx.send(selected);
        });
    let Some(selected) = rx
        .await
        .map_err(|_| ProjectStoreError::internal("目录选择已中断"))?
    else {
        return Ok(None);
    };
    ensure_main_caller(&webview)?;
    let raw = selected
        .into_path()
        .map_err(|_| ProjectStoreError::invalid_path("请选择本机文件夹"))?;
    let canonical = validate_project_directory(&app, &raw)?;
    let display_name = canonical
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("项目目录")
        .to_string();
    let path_str = canonical.to_string_lossy().into_owned();
    let candidate_id = state.remember_candidate(canonical)?;
    Ok(Some(PickedCandidate {
        candidate_id,
        path: path_str,
        display_name,
        is_file: false,
        file_kind: "directory",
    }))
}

#[tauri::command]
pub async fn project_store_pick_file<R: Runtime>(
    webview: Webview<R>,
    app: AppHandle<R>,
    state: State<'_, ProjectStoreState>,
    title: Option<String>,
) -> StoreResult<Option<PickedCandidate>> {
    ensure_main_caller(&webview)?;
    isolate_private_storage(&app).map_err(ProjectStoreError::permission_denied)?;
    let main = app
        .get_webview_window("main")
        .ok_or_else(|| ProjectStoreError::internal("未找到主窗口"))?;
    let dialog_title = title
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty() && text.chars().count() <= 80 && !text.chars().any(char::is_control))
        .unwrap_or("选择 AI Canvas 项目文件或项目包")
        .to_string();

    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_parent(&main)
        .set_title(&dialog_title)
        .add_filter("AI Canvas 项目或项目包", &["aicproj", "aicanvas"])
        .pick_file(move |selected| {
            let _ = tx.send(selected);
        });
    let Some(selected) = rx
        .await
        .map_err(|_| ProjectStoreError::internal("文件选择已中断"))?
    else {
        return Ok(None);
    };
    ensure_main_caller(&webview)?;
    let raw = selected
        .into_path()
        .map_err(|_| ProjectStoreError::invalid_path("请选择本机项目文件"))?;
    let is_archive = raw
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("aicanvas"));
    if is_archive {
        ensure_plain_file(&raw)?;
        let canonical_file = canonicalize_simplified(&raw)
            .map_err(|error| ProjectStoreError::from_io(&error, "解析项目包文件路径失败"))?;
        ensure_plain_file(&canonical_file)?;
        if overlaps_private_app_path(&app, &canonical_file) {
            return Err(ProjectStoreError::permission_denied(
                "所选文件位于应用私有区域，已拒绝访问",
            ));
        }
        app.fs_scope()
            .allow_file(&canonical_file)
            .map_err(|_| ProjectStoreError::permission_denied("授予项目包文件读取权限失败"))?;
        let display_name = canonical_file
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("项目包")
            .to_string();
        let path_str = canonical_file.to_string_lossy().into_owned();
        let candidate_id = state.remember_candidate(canonical_file)?;
        return Ok(Some(PickedCandidate {
            candidate_id,
            path: path_str,
            display_name,
            is_file: true,
            file_kind: "project-archive",
        }));
    }

    let parent_dir = resolve_candidate_directory(&raw)?;
    let canonical_dir = validate_project_directory(&app, &parent_dir)?;
    let display_name = canonical_dir
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("项目目录")
        .to_string();
    let path_str = canonical_dir.to_string_lossy().into_owned();
    let candidate_id = state.remember_candidate(canonical_dir)?;
    Ok(Some(PickedCandidate {
        candidate_id,
        path: path_str,
        display_name,
        is_file: true,
        file_kind: "project-manifest",
    }))
}

#[tauri::command]
pub async fn project_store_inspect_candidate<R: Runtime>(
    webview: Webview<R>,
    app: AppHandle<R>,
    state: State<'_, ProjectStoreState>,
    input: CandidateInput,
) -> StoreResult<CandidateInspection> {
    ensure_main_caller(&webview)?;
    let candidate_path = resolve_authorized_candidate(&app, &state, &input)?;
    tokio::task::spawn_blocking(move || inspect_candidate(&app, &candidate_path))
        .await
        .map_err(|_| ProjectStoreError::internal("检查候选项目目录任务异常"))?
}

#[tauri::command]
pub async fn project_store_create<R: Runtime>(
    webview: Webview<R>,
    app: AppHandle<R>,
    state: State<'_, ProjectStoreState>,
    input: CreateProjectInput,
) -> StoreResult<OpenedProjectResult> {
    ensure_main_caller(&webview)?;
    let clean_name = validate_project_name(&input.name)?;
    let clean_kind = validate_project_kind(&input.kind)?.to_string();
    let project_id = match input.project_id {
        Some(id) => {
            if !valid_prefixed_uuid(&id, "p2") {
                return Err(ProjectStoreError::invalid_input("指定的项目 ID 无效"));
            }
            id
        }
        None => new_prefixed_uuid("p2")?,
    };
    let canvas_id = if clean_kind == "standalone" {
        match input.canvas_id {
            Some(cid) => {
                if !valid_prefixed_uuid(&cid, "c2") {
                    return Err(ProjectStoreError::invalid_input("指定的画布 ID 无效"));
                }
                Some(cid)
            }
            None => Some(new_prefixed_uuid("c2")?),
        }
    } else {
        None
    };

    let (parent_dir, origin) = match &input.parent_candidate {
        Some(candidate) => {
            let picked = resolve_authorized_candidate(&app, &state, candidate)?;
            let dir = validate_project_directory(&app, &picked)?;
            (dir, ProjectOrigin::External)
        }
        None => (resolve_default_base_dir(&app)?, ProjectOrigin::Managed),
    };

    let folder_name = build_readable_folder_name(&clean_name, &project_id);
    let target_dir = parent_dir.join(&folder_name);
    let app_version = app.package_info().version.to_string();
    let app_clone = app.clone();
    let canvas_id_for_init = canvas_id.clone();

    let (canonical_root, manifest, entry) = tokio::task::spawn_blocking(move || {
        if fs::symlink_metadata(&target_dir).is_ok() {
            return Err(ProjectStoreError::already_exists(
                "目标项目文件夹已存在，已取消新建以避免覆盖",
            ));
        }
        registry::preflight_project_directory(&app_clone, &target_dir)?;
        fs::create_dir(&target_dir)
            .map_err(|error| ProjectStoreError::from_io(&error, "创建项目文件夹失败"))?;
        let canonical = validate_project_directory(&app_clone, &target_dir)?;
        let now = now_millis();
        let storage_root_ref = format!("r2-{}", &project_id[3..]);
        let logical_data_folder = format!("project-{project_id}");

        let init_result = (|| -> StoreResult<ProjectManifest> {
            let lock_file = acquire_project_lock(&canonical)?;
            let (mut conn, policy) = open_connection(&canonical, true)?;
            initialize_new_database(
                &mut conn,
                &project_id,
                &clean_name,
                &clean_kind,
                canvas_id_for_init.as_deref(),
                &storage_root_ref,
                &logical_data_folder,
                now,
                &app_version,
            )?;
            checkpoint_and_switch_delete(&conn, policy);
            drop(conn);
            let _ = FileExt::unlock(&lock_file);
            drop(lock_file);

            let mut manifest =
                ProjectManifest::new(project_id.clone(), clean_name.clone(), &clean_kind, now, false)?;
            manifest.materializing = input.materializing;
            write_manifest_atomic(&canonical, &manifest)?;
            Ok(manifest)
        })();

        let manifest = match init_result {
            Ok(m) => m,
            Err(error) => {
                // 仅在新建阶段清理自己刚建的空壳失败目录。
                let _ = fs::remove_dir_all(&canonical);
                return Err(error);
            }
        };

        let entry = upsert_registry_entry(
            &app_clone,
            RegistryEntry {
                materializing: manifest.materializing,
                project_id: manifest.project_id.clone(),
                root_path: canonical.to_string_lossy().into_owned(),
                origin,
                storage_format: ProjectStorageFormat::FolderV1,
                name: manifest.name.clone(),
                kind: manifest.kind.clone(),
                updated_at: manifest.updated_at,
                last_opened_at: now,
            },
        )?;
        Ok((canonical, manifest, entry))
    })
    .await
    .map_err(|_| ProjectStoreError::internal("新建项目文件夹任务异常"))??;

    let sessions = state.sessions.clone();
    let pid_for_open = entry.project_id.clone();
    let opened_manifest =
        tokio::task::spawn_blocking(move || {
            sessions.open_registered_project(&pid_for_open, &canonical_root, || registered_folder(&app, &pid_for_open))
        })
            .await
            .map_err(|_| ProjectStoreError::internal("打开新建项目会话任务异常"))??;
    Ok(OpenedProjectResult {
        entry,
        manifest: opened_manifest.max_updated(manifest),
        initial_canvas_id: canvas_id,
    })
}

trait ManifestExt {
    fn max_updated(self, other: Self) -> Self;
}
impl ManifestExt for ProjectManifest {
    fn max_updated(self, other: Self) -> Self {
        if self.updated_at >= other.updated_at {
            self
        } else {
            other
        }
    }
}

/// 在原路径直接登记并打开项目文件夹（绝不搬移或复制到 `baseDataDir`）。
#[tauri::command]
pub async fn project_store_register_open<R: Runtime>(
    webview: Webview<R>,
    app: AppHandle<R>,
    state: State<'_, ProjectStoreState>,
    input: RegisterOpenInput,
) -> StoreResult<OpenedProjectResult> {
    ensure_main_caller(&webview)?;
    let app_version = app.package_info().version.to_string();
    let app_clone = app.clone();
    let mode = input.mode;
    let init_name = input.init_name;
    let init_kind = input.init_kind;
    let init_storage_root_ref = input.init_storage_root_ref;
    let requested_project_id = input.project_id;

    let pre_authorized_candidate: Option<PathBuf> = match mode {
        RegisterOpenMode::OpenRegistered | RegisterOpenMode::UpgradeLegacyNative
            if input.candidate.is_none() => None,
        _ => {
            let candidate = input
                .candidate
                .as_ref()
                .ok_or_else(|| ProjectStoreError::invalid_input("缺少已授权的项目目录候选"))?;
            Some(resolve_authorized_candidate(&app, &state, candidate)?)
        }
    };
    let webview_for_upgrade = webview.clone();

    if matches!(mode, RegisterOpenMode::RelocateExisting) {
        let target = pre_authorized_candidate
            .ok_or_else(|| ProjectStoreError::invalid_input("缺少目标项目目录"))?;
        let sessions = state.sessions.clone();
        return tokio::task::spawn_blocking(move || {
            relocation::relocate(&app_clone, &sessions, &target, requested_project_id.as_deref(), true, None)
                .map(|(opened, _)| opened)
        }).await.map_err(|_| ProjectStoreError::internal("重绑并打开项目失败"))?;
    }

    let (canonical_root, entry, initial_canvas_id) = tokio::task::spawn_blocking(move || {
        let target_path = match mode {
            RegisterOpenMode::OpenRegistered => {
                let pid = requested_project_id
                    .as_deref()
                    .filter(|id| valid_prefixed_uuid(id, "p2"))
                    .ok_or_else(|| ProjectStoreError::invalid_input("打开已登记项目需要有效的项目 ID"))?;
                let existing = get_registered_entry(&app_clone, pid)?
                    .ok_or_else(|| ProjectStoreError::not_found("未找到该项目的登记记录"))?;
                let registered = PathBuf::from(existing.root_path);
                if let Some(candidate) = &pre_authorized_candidate {
                    let parent = validate_project_directory(&app_clone, candidate)?;
                    if !input.resume_materialization || registered.parent().is_none_or(|p| !same_canonical_path(p, &parent)) {
                        return Err(ProjectStoreError::version_conflict("上次升级尚未完成，请先在原目标目录继续升级"));
                    }
                }
                registered
            }
            RegisterOpenMode::UpgradeLegacyNative => {
                let pid = requested_project_id
                    .as_deref()
                    .filter(|id| valid_prefixed_uuid(id, "p2"))
                    .ok_or_else(|| ProjectStoreError::invalid_input("升级现有项目需要有效的项目 ID"))?;
                let legacy_root = crate::native_project_media::resolve_native_project_media_root(
                    webview_for_upgrade.clone(),
                    pid.to_string(),
                )
                .map_err(ProjectStoreError::directory_unavailable)?;
                let bound = PathBuf::from(legacy_root);
                if let Some(candidate) = &pre_authorized_candidate {
                    let selected = validate_project_directory(&app_clone, &resolve_candidate_directory(candidate)?)?;
                    if !same_canonical_path(&bound, &selected) {
                        return Err(ProjectStoreError::version_conflict(
                            "所选旧目录与本机原项目绑定的位置不同，请选择原项目目录",
                        ));
                    }
                }
                bound
            }
            _ => pre_authorized_candidate
                .ok_or_else(|| ProjectStoreError::invalid_path("无法解析目标项目路径"))?,
        };
        let dir = resolve_candidate_directory(&target_path)?;
        let canonical = validate_project_directory(&app_clone, &dir)?;
        let now = now_millis();

        match mode {
            RegisterOpenMode::OpenRegistered => {
                let pid = requested_project_id.ok_or_else(|| {
                    ProjectStoreError::invalid_input("缺少目标项目 ID")
                })?;
                let existing = get_registered_entry(&app_clone, &pid)?
                    .ok_or_else(|| ProjectStoreError::not_found("未找到该项目的登记记录"))?;
                let manifest = read_manifest(&canonical)?.ok_or_else(|| {
                    ProjectStoreError::directory_unavailable("项目目录缺少 project.aicproj，请检查磁盘或重新定位")
                })?;
                if !input.resume_materialization {
                    manifest.ensure_published()?;
                }
                if manifest.project_id != pid {
                    return Err(ProjectStoreError::version_conflict(
                        "项目目录中的 project.aicproj 与已登记身份不一致",
                    ));
                }
                let entry = upsert_registry_entry(
                    &app_clone,
                    RegistryEntry {
                        materializing: manifest.materializing,
                        project_id: pid,
                        root_path: canonical.to_string_lossy().into_owned(),
                        origin: existing.origin,
                        storage_format: ProjectStorageFormat::FolderV1,
                        name: manifest.name,
                        kind: manifest.kind,
                        updated_at: manifest.updated_at,
                        last_opened_at: now,
                    },
                )?;
                Ok((canonical, entry, None))
            }
            RegisterOpenMode::UpgradeLegacyNative => {
                let project_id = requested_project_id.ok_or_else(|| {
                    ProjectStoreError::invalid_input("缺少升级项目 ID")
                })?;
                if let Some(existing_manifest) = read_manifest(&canonical)? {
                    if existing_manifest.project_id != project_id {
                        return Err(ProjectStoreError::version_conflict(
                            "目标目录已属于另一个项目，无法原地升级",
                        ));
                    }
                    let entry = upsert_registry_entry(
                        &app_clone,
                        RegistryEntry {
                            materializing: existing_manifest.materializing,
                            project_id,
                            root_path: canonical.to_string_lossy().into_owned(),
                            origin: ProjectOrigin::Managed,
                            storage_format: ProjectStorageFormat::FolderV1,
                            name: existing_manifest.name,
                            kind: existing_manifest.kind,
                            updated_at: existing_manifest.updated_at,
                            last_opened_at: now,
                        },
                    )?;
                    return Ok((canonical, entry, None));
                }

                let clean_name = validate_project_name(init_name.as_deref().unwrap_or("未命名项目"))?;
                let clean_kind = validate_project_kind(init_kind.as_deref().unwrap_or("standalone"))?;
                let storage_root_ref = match init_storage_root_ref {
                    Some(ref r) if valid_prefixed_uuid(r, "r2") => r.clone(),
                    _ => format!("r2-{}", &project_id[3..]),
                };
                let logical_data_folder = format!("project-{project_id}");

                registry::ensure_initializable_root(&canonical, Some(&project_id))?;
                let lock_file = acquire_project_lock(&canonical)?;
                registry::ensure_initializable_root(&canonical, Some(&project_id))?;
                let (mut conn, policy) = open_connection(&canonical, true)?;
                initialize_new_database(
                    &mut conn,
                    &project_id,
                    &clean_name,
                    clean_kind,
                    None,
                    &storage_root_ref,
                    &logical_data_folder,
                    now,
                    &app_version,
                )?;
                mark_migrated_from_idb(&conn, now)?;
                checkpoint_and_switch_delete(&conn, policy);
                drop(conn);

                let mut manifest = ProjectManifest::new(
                    project_id.clone(),
                    clean_name,
                    clean_kind,
                    now,
                    false,
                )?;
                manifest.materializing = true;
                write_manifest_atomic(&canonical, &manifest)?;
                drop(lock_file);
                let entry = upsert_registry_entry(
                    &app_clone,
                    RegistryEntry {
                        materializing: true,
                        project_id,
                        root_path: canonical.to_string_lossy().into_owned(),
                        origin: ProjectOrigin::Managed,
                        storage_format: ProjectStorageFormat::FolderV1,
                        name: manifest.name,
                        kind: manifest.kind,
                        updated_at: manifest.updated_at,
                        last_opened_at: now,
                    },
                )?;
                Ok((canonical, entry, None))
            }
            RegisterOpenMode::MigrateLegacyNative => {
                let project_id = requested_project_id
                    .filter(|id| valid_prefixed_uuid(id, "p2"))
                    .ok_or_else(|| ProjectStoreError::invalid_input("迁出升级需要有效的项目 ID"))?;
                if let Some(existing) = get_registered_entry(&app_clone, &project_id)? {
                    if existing.storage_format == ProjectStorageFormat::FolderV1 {
                        return Err(ProjectStoreError::already_exists(
                            "该项目已完成目录化升级，无需重复迁出",
                        ));
                    }
                }
                let clean_name = validate_project_name(init_name.as_deref().unwrap_or("未命名项目"))?;
                let clean_kind = validate_project_kind(init_kind.as_deref().unwrap_or("standalone"))?;
                let storage_root_ref = match init_storage_root_ref {
                    Some(ref r) if valid_prefixed_uuid(r, "r2") => r.clone(),
                    _ => format!("r2-{}", &project_id[3..]),
                };
                let logical_data_folder = format!("project-{project_id}");

                let legacy_lookup = crate::native_project_media::inspect_legacy_project_media_root(
                    &webview_for_upgrade,
                    &project_id,
                )
                .map_err(ProjectStoreError::directory_unavailable)?;

                let folder_name = build_readable_folder_name(&clean_name, &project_id);
                let target_dir = canonical.join(&folder_name);
                if let crate::native_project_media::LegacyMediaRootLookup::Bound(ref legacy_root) =
                    legacy_lookup
                {
                    if paths_overlap_for_migration(legacy_root, &canonical)
                        || paths_overlap_for_migration(legacy_root, &target_dir)
                    {
                        return Err(ProjectStoreError::invalid_path(
                            "目标目录不能与原项目目录重叠，请选择其他普通文件夹",
                        ));
                    }
                }
                if fs::symlink_metadata(&target_dir).is_ok() {
                    return Err(ProjectStoreError::already_exists(
                        "目标目录内已存在同名项目文件夹，已取消迁出以避免覆盖",
                    ));
                }
                fs::create_dir(&target_dir)
                    .map_err(|error| ProjectStoreError::from_io(&error, "创建迁出项目文件夹失败"))?;
                let project_root = match validate_project_directory(&app_clone, &target_dir) {
                    Ok(path) => path,
                    Err(error) => {
                        let _ = fs::remove_dir_all(&target_dir);
                        return Err(error);
                    }
                };

                let init_result = (|| -> StoreResult<ProjectManifest> {
                    if let crate::native_project_media::LegacyMediaRootLookup::Bound(
                        ref legacy_root,
                    ) = legacy_lookup
                    {
                        copy_legacy_project_media_tree(legacy_root, &project_root)?;
                    }
                    let lock_file = acquire_project_lock(&project_root)?;
                    let (mut conn, policy) = open_connection(&project_root, true)?;
                    initialize_new_database(
                        &mut conn,
                        &project_id,
                        &clean_name,
                        clean_kind,
                        None,
                        &storage_root_ref,
                        &logical_data_folder,
                        now,
                        &app_version,
                    )?;
                    mark_migrated_from_idb(&conn, now)?;
                    checkpoint_and_switch_delete(&conn, policy);
                    drop(conn);
                    let _ = FileExt::unlock(&lock_file);
                    drop(lock_file);

                    let mut manifest = ProjectManifest::new(
                        project_id.clone(),
                        clean_name.clone(),
                        clean_kind,
                        now,
                        false,
                    )?;
                    manifest.materializing = true;
                    write_manifest_atomic(&project_root, &manifest)?;
                    Ok(manifest)
                })();

                let manifest = match init_result {
                    Ok(manifest) => manifest,
                    Err(error) => {
                        let _ = fs::remove_dir_all(&project_root);
                        return Err(error);
                    }
                };

                let entry = match upsert_registry_entry(
                    &app_clone,
                    RegistryEntry {
                        materializing: true,
                        project_id,
                        root_path: project_root.to_string_lossy().into_owned(),
                        origin: ProjectOrigin::Managed,
                        storage_format: ProjectStorageFormat::FolderV1,
                        name: manifest.name,
                        kind: manifest.kind,
                        updated_at: manifest.updated_at,
                        last_opened_at: now,
                    },
                ) {
                    Ok(entry) => entry,
                    Err(error) => {
                        let _ = fs::remove_dir_all(&project_root);
                        return Err(error);
                    }
                };
                Ok((project_root, entry, None))
            }
            RegisterOpenMode::InitPlainFolder => {
                registry::ensure_initializable_root(&canonical, None)?;
                let fallback_name = canonical
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("新建项目");
                let clean_name = validate_project_name(init_name.as_deref().unwrap_or(fallback_name))?;
                let project_id = new_prefixed_uuid("p2")?;
                let canvas_id = new_prefixed_uuid("c2")?;
                let storage_root_ref = format!("r2-{}", &project_id[3..]);
                let logical_data_folder = format!("project-{project_id}");

                let lock_file = acquire_project_lock(&canonical)?;
                registry::ensure_initializable_root(&canonical, None)?;
                let (mut conn, policy) = open_connection(&canonical, true)?;
                initialize_new_database(
                    &mut conn,
                    &project_id,
                    &clean_name,
                    "standalone",
                    Some(&canvas_id),
                    &storage_root_ref,
                    &logical_data_folder,
                    now,
                    &app_version,
                )?;
                checkpoint_and_switch_delete(&conn, policy);
                drop(conn);

                let manifest =
                    ProjectManifest::new(project_id.clone(), clean_name.clone(), "standalone", now, false)?;
                write_manifest_atomic(&canonical, &manifest)?;
                drop(lock_file);
                let entry = upsert_registry_entry(
                    &app_clone,
                    RegistryEntry {
                        materializing: false,
                        project_id,
                        root_path: canonical.to_string_lossy().into_owned(),
                        origin: ProjectOrigin::External,
                        storage_format: ProjectStorageFormat::FolderV1,
                        name: manifest.name,
                        kind: manifest.kind,
                        updated_at: manifest.updated_at,
                        last_opened_at: now,
                    },
                )?;
                Ok((canonical, entry, Some(canvas_id)))
            }
            RegisterOpenMode::CloneNewId => {
                let old_manifest = read_manifest(&canonical)?.ok_or_else(|| {
                    ProjectStoreError::not_found("所选目录缺少 project.aicproj，无法作为副本打开")
                })?;
                old_manifest.ensure_published()?;
                let lock_file = acquire_project_lock(&canonical)?;
                registry::ensure_clone_location(
                    &canonical, get_registered_entry(&app_clone, &old_manifest.project_id)?.as_ref(),
                )?;
                if read_manifest(&canonical)?.as_ref() != Some(&old_manifest) {
                    return Err(ProjectStoreError::version_conflict("副本清单已变化，请重新选择"));
                }
                let (mut conn, policy) = open_connection(&canonical, false)?;
                let rekeyed = rekey_cloned_project(&mut conn, &old_manifest.project_id, now)?;
                checkpoint_and_switch_delete(&conn, policy);
                drop(conn);
                let new_manifest = ProjectManifest::new(
                    rekeyed.project_id.clone(),
                    rekeyed.name.clone(),
                    &rekeyed.kind,
                    rekeyed.updated_at,
                    old_manifest.cover.is_some(),
                )?;
                write_manifest_atomic(&canonical, &new_manifest)?;
                drop(lock_file);
                let entry = upsert_registry_entry(
                    &app_clone,
                    RegistryEntry {
                        materializing: false,
                        project_id: new_manifest.project_id,
                        root_path: canonical.to_string_lossy().into_owned(),
                        origin: ProjectOrigin::External,
                        storage_format: ProjectStorageFormat::FolderV1,
                        name: new_manifest.name,
                        kind: new_manifest.kind,
                        updated_at: new_manifest.updated_at,
                        last_opened_at: now,
                    },
                )?;
                Ok((canonical, entry, None))
            }
            RegisterOpenMode::RelocateExisting => unreachable!("重绑已在登记前单独处理"),
            RegisterOpenMode::Open => {
                let manifest = read_manifest(&canonical)?.ok_or_else(|| {
                    ProjectStoreError::not_found("所选目录缺少 project.aicproj，不是有效的项目文件夹")
                })?;
                manifest.ensure_published()?;
                let existing = get_registered_entry(&app_clone, &manifest.project_id)?;
                if let Some(prev) = &existing {
                    let prev_path = PathBuf::from(&prev.root_path);
                    if !same_canonical_path(&prev_path, &canonical) {
                        return Err(ProjectStoreError::clone_conflict(
                            "检测到与已登记项目相同的 ID 但路径不同，请选择作为独立副本打开或按搬家重绑",
                        ));
                    }
                }
                let origin = existing
                    .as_ref()
                    .map(|item| item.origin)
                    .unwrap_or(ProjectOrigin::External);
                let entry = upsert_registry_entry(
                    &app_clone,
                    RegistryEntry {
                        materializing: false,
                        project_id: manifest.project_id,
                        root_path: canonical.to_string_lossy().into_owned(),
                        origin,
                        storage_format: ProjectStorageFormat::FolderV1,
                        name: manifest.name,
                        kind: manifest.kind,
                        updated_at: manifest.updated_at,
                        last_opened_at: now,
                    },
                )?;
                Ok((canonical, entry, None))
            }
        }
    })
    .await
    .map_err(|_| ProjectStoreError::internal("登记并打开项目目录任务异常"))??;

    let sessions = state.sessions.clone();
    let pid_for_open = entry.project_id.clone();
    let app_for_touch = app.clone();
    let manifest = tokio::task::spawn_blocking(move || {
        let opened = sessions.open_registered_project(&pid_for_open, &canonical_root, || {
            registered_folder(&app_for_touch, &pid_for_open)
        })?;
        let _ = touch_last_opened(&app_for_touch, &pid_for_open);
        Ok::<_, ProjectStoreError>(opened)
    })
    .await
    .map_err(|_| ProjectStoreError::internal("打开项目会话任务异常"))??;
    Ok(OpenedProjectResult {
        entry,
        manifest,
        initial_canvas_id,
    })
}

#[tauri::command]
pub async fn project_store_close<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, ProjectStoreState>,
    project_id: Option<String>,
) -> StoreResult<()> {
    ensure_main_caller(&webview)?;
    if let Some(ref pid) = project_id {
        if !valid_prefixed_uuid(pid, "p2") {
            return Err(ProjectStoreError::invalid_input("项目 ID 格式无效"));
        }
    }
    let sessions = state.sessions.clone();
    tokio::task::spawn_blocking(move || sessions.close_project(project_id.as_deref()))
        .await
        .map_err(|_| ProjectStoreError::internal("关闭项目会话任务异常"))?
}

/// 仅从本机项目注册表中移出登记，绝不删除磁盘上的任何项目文件。
#[tauri::command]
pub async fn project_store_unregister<R: Runtime>(
    webview: Webview<R>,
    app: AppHandle<R>,
    state: State<'_, ProjectStoreState>,
    project_id: String,
) -> StoreResult<bool> {
    ensure_main_caller(&webview)?;
    if !valid_prefixed_uuid(&project_id, "p2") {
        return Err(ProjectStoreError::invalid_input("项目 ID 格式无效"));
    }
    let sessions = state.sessions.clone();
    tokio::task::spawn_blocking(move || {
        sessions.close_project(Some(&project_id))?;
        unregister_project(&app, &project_id)
    })
    .await
    .map_err(|_| ProjectStoreError::internal("移除项目列表记录任务异常"))?
}

/// 为脱机/搬家项目重新定位到新文件夹（原地重绑，绝不复制或搬移）。
#[tauri::command]
pub async fn project_store_relocate<R: Runtime>(
    webview: Webview<R>,
    app: AppHandle<R>,
    state: State<'_, ProjectStoreState>,
    project_id: String,
    candidate: Option<CandidateInput>,
    rollback_id: Option<String>,
) -> StoreResult<relocation::Relocated> {
    ensure_main_caller(&webview)?;
    if !valid_prefixed_uuid(&project_id, "p2") {
        return Err(ProjectStoreError::invalid_input("项目 ID 格式无效"));
    }
    let selected = candidate.as_ref()
        .map(|input| resolve_authorized_candidate(&app, &state, input)).transpose()?;
    let sessions = state.sessions.clone();
    let rollbacks = state.relocations.clone();
    tokio::task::spawn_blocking(move || {
        relocation::switch(&app, &sessions, &rollbacks, &project_id, selected, rollback_id)
    })
    .await
    .map_err(|_| ProjectStoreError::internal("重定位项目目录任务异常"))?
}

fn registered_folder<R: Runtime>(app: &AppHandle<R>, project_id: &str) -> StoreResult<PathBuf> {
    let entry = get_registered_entry(app, project_id)?
        .filter(|entry| matches!(entry.storage_format, ProjectStorageFormat::FolderV1))
        .ok_or_else(|| ProjectStoreError::not_found("未找到已登记的目录项目"))?;
    validate_project_directory(app, Path::new(&entry.root_path))
}

fn read_registered_folder(
    root: &Path,
    project_id: &str,
    query: &ProjectReadQuery,
) -> StoreResult<Vec<u8>> {
    let manifest = read_manifest(root)?
        .ok_or_else(|| ProjectStoreError::directory_unavailable("项目目录缺少 project.aicproj"))?;
    if manifest.project_id != project_id {
        return Err(ProjectStoreError::version_conflict(
            "项目目录已被其他项目替换",
        ));
    }
    let mut conn = open_readonly_connection(root)?;
    let tx = conn
        .transaction()
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "开启工程库只读事务失败"))?;
    if database::read_meta(&tx)?.project_id != project_id {
        return Err(ProjectStoreError::version_conflict(
            "工程库身份与登记项目不一致",
        ));
    }
    database::execute_read_query(&tx, query)
}

#[tauri::command]
pub async fn project_store_read<R: Runtime>(
    webview: Webview<R>,
    app: AppHandle<R>,
    state: State<'_, ProjectStoreState>,
    request: tauri::ipc::Request<'_>,
) -> StoreResult<Response> {
    ensure_main_caller(&webview)?;
    let raw = transport::extract_utf8_request_bytes(request.body())?;
    let envelope: ReadRequestEnvelope = serde_json::from_slice(&raw)
        .map_err(|_| ProjectStoreError::invalid_input("读取参数格式无效"))?;
    if !valid_prefixed_uuid(&envelope.project_id, "p2") {
        return Err(ProjectStoreError::invalid_input("项目 ID 格式无效"));
    }

    let sessions = state.sessions.clone();
    let project_id = envelope.project_id;
    let query = envelope.query;
    let binary = envelope.binary;
    // 优先走当前活动项目常驻连接；若查询的是非活动已登记项目（例如导出/搜索/预览），走短生命周期只读连接不拿写锁。
    let bytes = tokio::task::spawn_blocking(move || {
        if sessions.active_project_root(&project_id)?.is_some() {
            sessions.read(&project_id, query)
        } else {
            let canonical = registered_folder(&app, &project_id)?;
            read_registered_folder(&canonical, &project_id, &query)
        }
    })
    .await
    .map_err(|_| ProjectStoreError::internal("读取项目工程库任务异常"))??;
    transport::utf8_json_response(bytes, binary)
}

#[tauri::command]
pub async fn project_store_commit<R: Runtime>(
    webview: Webview<R>,
    app: AppHandle<R>,
    state: State<'_, ProjectStoreState>,
    request: tauri::ipc::Request<'_>,
) -> StoreResult<CommitReceipt> {
    ensure_main_caller(&webview)?;
    let raw = transport::extract_utf8_request_bytes(request.body())?;
    let envelope: CommitRequestEnvelope = serde_json::from_slice(&raw)
        .map_err(|_| ProjectStoreError::invalid_input("保存提交载荷格式无效"))?;
    if !valid_prefixed_uuid(&envelope.project_id, "p2") {
        return Err(ProjectStoreError::invalid_input("项目 ID 格式无效"));
    }

    let sessions = state.sessions.clone();
    tokio::task::spawn_blocking(move || {
        if envelope.export_journal {
            if envelope.media_receipt || envelope.allow_reconnect || envelope.batch.update_manifest.is_some() {
                return Err(ProjectStoreError::invalid_input("导出操作不能重连项目或修改清单"));
            }
            return sessions.commit_export_journal(&envelope.project_id, envelope.batch, || {
                registered_folder(&app, &envelope.project_id)
            });
        }
        if envelope.media_receipt {
            if envelope.allow_reconnect || envelope.batch.update_manifest.is_some() {
                return Err(ProjectStoreError::invalid_input(
                    "补记媒体回执不能重连项目或更新清单",
                ));
            }
            return sessions.commit_media_receipt(&envelope.project_id, envelope.batch, || {
                registered_folder(&app, &envelope.project_id)
            });
        }
        let finishing = envelope.batch.update_manifest.as_ref().is_some_and(|hint| hint.finish_materialization);
        let (receipt, updated_manifest) = sessions.commit(
            &envelope.project_id,
            envelope.batch,
            envelope.allow_reconnect,
        )?;
        if let Some(manifest) = updated_manifest {
            let sync = sync_registry_manifest_cache(&app, &manifest);
            if finishing {
                sync?;
            }
        }
        Ok(receipt)
    })
    .await
    .map_err(|_| ProjectStoreError::internal("提交项目工程库保存任务异常"))?
}

#[tauri::command]
pub async fn project_store_recover_backup<R: Runtime>(
    webview: Webview<R>,
    app: AppHandle<R>,
    state: State<'_, ProjectStoreState>,
    project_id: String,
    backup_name: Option<String>,
    candidate: Option<CandidateInput>,
) -> StoreResult<BackupEntry> {
    ensure_main_caller(&webview)?;
    if !valid_prefixed_uuid(&project_id, "p2") {
        return Err(ProjectStoreError::invalid_input("项目 ID 格式无效"));
    }
    let selected = candidate.as_ref()
        .map(|input| resolve_authorized_candidate(&app, &state, input))
        .transpose()?;
    tokio::task::spawn_blocking(move || {
        // 打开弹窗绑定实际选中的目录。仅项目库入口允许按登记路径恢复。
        let canonical = match &selected {
            Some(path) => validate_project_directory(&app, &resolve_candidate_directory(path)?)?,
            None => registered_folder(&app, &project_id)?,
        };
        let verify_location = || {
            let entry = get_registered_entry(&app, &project_id)?;
            if selected.is_none() && entry.is_none() {
                return Err(ProjectStoreError::not_found("未找到该项目的登记记录"));
            }
            registry::ensure_recovery_location(&canonical, entry.as_ref())
        };
        verify_location()?;
        // 不关闭活动会话。持有项目锁时禁止恢复，成功后由原入口按正常导航流程打开。
        backup::restore_from_backup(
            &canonical,
            backup_name.as_deref(),
            &project_id,
            now_millis(),
            verify_location,
        )
    })
    .await
    .map_err(|_| ProjectStoreError::internal("从健康备份恢复工程库任务异常"))?
}

#[tauri::command]
pub async fn project_store_write_cover<R: Runtime>(
    webview: Webview<R>,
    app: AppHandle<R>,
    state: State<'_, ProjectStoreState>,
    request: tauri::ipc::Request<'_>,
) -> StoreResult<()> {
    ensure_main_caller(&webview)?;
    let bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(data)
            if !data.is_empty() && data.len() <= manifest::MAX_COVER_BYTES =>
        {
            data.clone()
        }
        _ => {
            return Err(ProjectStoreError::invalid_input(
                "封面图片必须以原始二进制上传且不超过 4 MiB",
            ));
        }
    };
    let header_values = request.headers().get_all(META_HEADER);
    let mut headers = header_values.iter();
    let encoded = headers
        .next()
        .ok_or_else(|| ProjectStoreError::invalid_input("缺少封面写入元数据头"))?;
    if headers.next().is_some() || encoded.as_bytes().len() > MAX_HEADER_BYTES {
        return Err(ProjectStoreError::invalid_input("封面写入元数据头无效"));
    }
    let decoded = BASE64_STANDARD
        .decode(encoded.as_bytes())
        .map_err(|_| ProjectStoreError::invalid_input("封面元数据解码失败"))?;
    let meta: CoverWriteMeta = serde_json::from_slice(&decoded)
        .map_err(|_| ProjectStoreError::invalid_input("封面元数据字段无效"))?;
    if !valid_prefixed_uuid(&meta.project_id, "p2") {
        return Err(ProjectStoreError::invalid_input("项目 ID 格式无效"));
    }

    let active_root = state.sessions.active_project_root(&meta.project_id)?;
    let cache_root = app.path().app_cache_dir().ok();
    tokio::task::spawn_blocking(move || {
        let root = match active_root {
            Some(path) => path,
            None => {
                let entry = get_registered_entry(&app, &meta.project_id)?
                    .ok_or_else(|| ProjectStoreError::not_found("项目未登记，无法保存封面"))?;
                validate_project_directory(&app, Path::new(&entry.root_path))?
            }
        };
        write_cover_bytes(
            &root,
            cache_root.as_deref(),
            &meta.project_id,
            meta.canvas_id.as_deref(),
            &bytes,
        )?;
        // 若首次写入主封面，顺带补齐 project.aicproj 中的 cover 声明。
        if meta.canvas_id.is_none() {
            let _ = manifest::declare_primary_cover(&root, &meta.project_id);
        }
        Ok(())
    })
    .await
    .map_err(|_| ProjectStoreError::internal("保存项目封面任务异常"))?
}

#[tauri::command]
pub async fn project_store_read_cover<R: Runtime>(
    webview: Webview<R>,
    app: AppHandle<R>,
    state: State<'_, ProjectStoreState>,
    project_id: String,
    canvas_id: Option<String>,
) -> StoreResult<Response> {
    ensure_main_caller(&webview)?;
    if !valid_prefixed_uuid(&project_id, "p2") {
        return Err(ProjectStoreError::invalid_input("项目 ID 格式无效"));
    }
    let sessions = state.sessions.clone();
    let cache_root = app.path().app_cache_dir().ok();
    let bytes = tokio::task::spawn_blocking(move || {
        // 启动页主封面优先命中本机高速缓存，完全不触碰任何外部盘或离线卷。
        if canvas_id.is_none() {
            if let Some(cached) = read_cover_bytes(None, cache_root.as_deref(), &project_id, None)? {
                return Ok(Some(cached));
            }
        }
        let project_root = match sessions.active_project_root(&project_id)? {
            Some(path) => Some(path),
            None => get_registered_entry(&app, &project_id)?
                .and_then(|entry| validate_project_directory(&app, Path::new(&entry.root_path)).ok()),
        };
        read_cover_bytes(
            project_root.as_deref(),
            cache_root.as_deref(),
            &project_id,
            canvas_id.as_deref(),
        )
    })
    .await
    .map_err(|_| ProjectStoreError::internal("读取项目封面任务异常"))??;

    Ok(transport::raw_bytes_response(bytes.unwrap_or_default()))
}
