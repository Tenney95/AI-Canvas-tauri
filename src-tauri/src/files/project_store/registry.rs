//! 原生私有项目注册表、任意路径安全闸门、按卷隔离探活与最小权限恢复。
//!
//! 硬约束（原位不搬迁）：
//! - 直接打开的任意位置项目只登记其真实路径并原地读写，绝不移动或复制到全局 `baseDataDir`。
//! - 修改全局 `baseDataDir` 不影响、不搬动已登记项目。
//! - 私有注册表文件位于 `$APPDATA/project-registry/`，在首个窗口创建前即从 `fs_scope` 与 `asset_protocol_scope` 严格隔离。

use super::backup::{database_needs_recovery, list_backups, BackupEntry};
use super::error::{
    now_millis, valid_prefixed_uuid, validate_project_kind, validate_project_name,
    ProjectStoreError, StoreResult,
};
use super::manifest::{
    ensure_plain_dir_chain, ensure_plain_file, local_cover_cache_path, meta_dir, read_manifest,
    ProjectManifest, LOCK_FILE_NAME, MANIFEST_FILE_NAME, META_DIR_NAME,
};
use crate::path_policy::{
    canonicalize_simplified, is_link_or_reparse, overlaps_private_app_path, simplify_verbatim,
    NATIVE_PROJECT_BINDING_FILE,
};
use crate::registry_write::{write_registry_file, RegistryWriteErrors, RegistryWriteMode};
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap},
    fs::{self, OpenOptions},
    io::Read,
    path::{Component, Path, PathBuf},
    sync::Mutex,
    time::Duration,
};
use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_fs::FsExt;

const PRIVATE_DIRECTORY: &str = "project-registry";
const REGISTRY_FILE: &str = "projects.json";
const REGISTRY_TEMP: &str = "projects.json.tmp";
const REGISTRY_BACKUP: &str = "projects.json.backup";
const REGISTRY_LOCK: &str = "projects.lock";
const MAX_REGISTRY_BYTES: u64 = 8 * 1024 * 1024;
const MAX_REGISTERED_PROJECTS: usize = 20_000;
const PROBE_TIMEOUT_PER_VOLUME: Duration = Duration::from_millis(1500);

static REGISTRY_MUTEX: Mutex<()> = Mutex::new(());

const REGISTRY_WRITE_ERRORS: RegistryWriteErrors = RegistryWriteErrors {
    write: "写入项目注册表临时文件失败",
    prepare: "准备替换项目注册表失败",
    commit: "提交项目注册表失败",
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProjectOrigin {
    /// 在默认文件保存根目录下新建的项目。
    Managed,
    /// 用户从任意位置直接打开或指定任意位置新建的项目（永不搬迁到 baseDataDir）。
    External,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProjectStorageFormat {
    FolderV1,
    LegacyNativeV11,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RegistryEntry {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub materializing: bool,
    pub project_id: String,
    pub root_path: String,
    pub origin: ProjectOrigin,
    pub storage_format: ProjectStorageFormat,
    pub name: String,
    pub kind: String,
    pub updated_at: u64,
    pub last_opened_at: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RegistryFile {
    pub schema_version: u32,
    pub projects: BTreeMap<String, RegistryEntry>,
}

impl Default for RegistryFile {
    fn default() -> Self {
        Self {
            schema_version: 1,
            projects: BTreeMap::new(),
        }
    }
}

/// 返回给启动页的零外部磁盘 I/O 轻量列表项。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredProjectSummary {
    pub materializing: bool,
    pub project_id: String,
    pub name: String,
    pub kind: String,
    pub root_path: String,
    pub origin: ProjectOrigin,
    pub storage_format: ProjectStorageFormat,
    pub updated_at: u64,
    pub last_opened_at: u64,
    pub has_cached_cover: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRootProbeStatus {
    pub project_id: String,
    pub status: &'static str, // "online" | "offline" | "timeout" | "mismatch" | "corrupt"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<u64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum CandidateInspection {
    #[serde(rename_all = "camelCase")]
    ValidExisting {
        project_id: String,
        name: String,
        project_kind: String,
        root_path: String,
        already_registered: bool,
    },
    #[serde(rename_all = "camelCase")]
    CloneConflict {
        project_id: String,
        name: String,
        project_kind: String,
        candidate_root_path: String,
        registered_root_path: String,
        registered_root_exists: bool,
    },
    #[serde(rename_all = "camelCase")]
    LegacyNativeV11 {
        project_id: String,
        root_path: String,
    },
    #[serde(rename_all = "camelCase")]
    CorruptProject {
        project_id: String,
        name: String,
        root_path: String,
        backups: Vec<BackupEntry>,
    },
    #[serde(rename_all = "camelCase")]
    PlainFolder {
        root_path: String,
        entry_count: usize,
    },
}

pub(crate) fn private_directory<R: Runtime>(app: &AppHandle<R>) -> StoreResult<PathBuf> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join(PRIVATE_DIRECTORY))
        .map_err(|_| ProjectStoreError::internal("无法定位应用私有项目注册表目录"))
}

fn normalized_for_compare(path: &Path) -> PathBuf {
    let resolved = path
        .canonicalize()
        .map(simplify_verbatim)
        .unwrap_or_else(|_| path.components().collect());
    #[cfg(windows)]
    {
        PathBuf::from(resolved.to_string_lossy().to_lowercase())
    }
    #[cfg(not(windows))]
    {
        resolved
    }
}

pub(crate) fn same_canonical_path(left: &Path, right: &Path) -> bool {
    normalized_for_compare(left) == normalized_for_compare(right)
}

pub(crate) fn is_private_path<R: Runtime>(app: &AppHandle<R>, path: &Path) -> bool {
    private_directory(app)
        .map(|directory| normalized_for_compare(path).starts_with(normalized_for_compare(&directory)))
        .unwrap_or(false)
}

pub(crate) fn overlaps_private_path<R: Runtime>(app: &AppHandle<R>, path: &Path) -> bool {
    private_directory(app)
        .map(|directory| {
            let private = normalized_for_compare(&directory);
            let target = normalized_for_compare(path);
            target.starts_with(&private) || private.starts_with(&target)
        })
        .unwrap_or(false)
}

pub(crate) fn isolate_private_storage<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let directory = private_directory(app).map_err(|error| error.message)?;
    app.fs_scope()
        .forbid_directory(&directory, true)
        .map_err(|_| "无法隔离项目注册表 fs 范围".to_string())?;
    app.asset_protocol_scope()
        .forbid_directory(&directory, true)
        .map_err(|_| "无法隔离项目注册表 asset 范围".to_string())?;
    if let Ok(canonical) = canonicalize_simplified(&directory) {
        app.fs_scope()
            .forbid_directory(&canonical, true)
            .map_err(|_| "无法隔离项目注册表 fs 范围".to_string())?;
        app.asset_protocol_scope()
            .forbid_directory(&canonical, true)
            .map_err(|_| "无法隔离项目注册表 asset 范围".to_string())?;
    }
    Ok(())
}

fn plain_file_check(path: &Path) -> Result<(), String> {
    let metadata = fs::symlink_metadata(path).map_err(|_| "注册表文件不可访问".to_string())?;
    if !metadata.is_file() || is_link_or_reparse(&metadata) {
        return Err("注册表文件不是普通文件".to_string());
    }
    Ok(())
}

fn ensure_private_dir(directory: &Path, create: bool) -> StoreResult<bool> {
    match fs::symlink_metadata(directory) {
        Ok(metadata) => {
            if !metadata.is_dir() || is_link_or_reparse(&metadata) {
                return Err(ProjectStoreError::permission_denied(
                    "项目注册表目录异常，已拒绝访问",
                ));
            }
            ensure_plain_dir_chain(directory)?;
            Ok(true)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            if !create {
                return Ok(false);
            }
            if let Some(parent) = directory.parent() {
                fs::create_dir_all(parent)
                    .map_err(|err| ProjectStoreError::from_io(&err, "创建应用数据父目录失败"))?;
            }
            #[cfg_attr(not(unix), allow(unused_mut))]
            let mut builder = fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            match builder.create(directory) {
                Ok(()) => {}
                Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(err) => {
                    return Err(ProjectStoreError::from_io(&err, "创建项目注册表目录失败"));
                }
            }
            ensure_plain_dir_chain(directory)?;
            Ok(true)
        }
        Err(error) => Err(ProjectStoreError::from_io(&error, "访问项目注册表目录失败")),
    }
}

pub(crate) fn read_registry_at(directory: &Path) -> StoreResult<RegistryFile> {
    if !ensure_private_dir(directory, false)? {
        return Ok(RegistryFile::default());
    }
    let primary = directory.join(REGISTRY_FILE);
    let backup = directory.join(REGISTRY_BACKUP);
    let candidate = if fs::symlink_metadata(&primary).is_ok() {
        primary
    } else if fs::symlink_metadata(&backup).is_ok() {
        backup
    } else {
        return Ok(RegistryFile::default());
    };
    let metadata = fs::symlink_metadata(&candidate)
        .map_err(|error| ProjectStoreError::from_io(&error, "读取项目注册表属性失败"))?;
    if !metadata.is_file() || is_link_or_reparse(&metadata) || metadata.len() > MAX_REGISTRY_BYTES {
        return Err(ProjectStoreError::corrupt("项目注册表文件损坏或体积异常", None));
    }
    let mut file = OpenOptions::new()
        .read(true)
        .open(&candidate)
        .map_err(|error| ProjectStoreError::from_io(&error, "打开项目注册表失败"))?;
    let mut bytes = Vec::new();
    (&mut file)
        .take(MAX_REGISTRY_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| ProjectStoreError::from_io(&error, "读取项目注册表失败"))?;
    if bytes.len() as u64 > MAX_REGISTRY_BYTES {
        return Err(ProjectStoreError::corrupt("项目注册表超出体积上限", None));
    }
    let parsed: RegistryFile = serde_json::from_slice(&bytes)
        .map_err(|_| ProjectStoreError::corrupt("项目注册表 JSON 损坏", None))?;
    if parsed.schema_version != 1 || parsed.projects.len() > MAX_REGISTERED_PROJECTS {
        return Err(ProjectStoreError::corrupt("项目注册表版本或条目数无效", None));
    }
    Ok(parsed)
}

pub(crate) fn write_registry_at(directory: &Path, registry: &RegistryFile) -> StoreResult<()> {
    if registry.projects.len() > MAX_REGISTERED_PROJECTS {
        return Err(ProjectStoreError::invalid_input("已登记项目数量超过上限"));
    }
    ensure_private_dir(directory, true)?;
    let lock_path = directory.join(REGISTRY_LOCK);
    let lock_file = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(&lock_path)
        .map_err(|error| ProjectStoreError::from_io(&error, "锁定项目注册表失败"))?;
    FileExt::lock_exclusive(&lock_file)
        .map_err(|error| ProjectStoreError::from_io(&error, "获取项目注册表独占锁失败"))?;

    let bytes = serde_json::to_vec_pretty(registry)
        .map_err(|_| ProjectStoreError::internal("序列化项目注册表失败"))?;
    let write_res = write_registry_file(
        &directory.join(REGISTRY_FILE),
        &directory.join(REGISTRY_TEMP),
        &directory.join(REGISTRY_BACKUP),
        &bytes,
        RegistryWriteMode::ExclusiveSynced(plain_file_check),
        REGISTRY_WRITE_ERRORS,
    );
    let _ = FileExt::unlock(&lock_file);
    write_res.map_err(ProjectStoreError::internal)
}

fn with_registry_read<R: Runtime, T>(
    app: &AppHandle<R>,
    work: impl FnOnce(&RegistryFile) -> StoreResult<T>,
) -> StoreResult<T> {
    isolate_private_storage(app).map_err(ProjectStoreError::permission_denied)?;
    let _guard = REGISTRY_MUTEX
        .lock()
        .map_err(|_| ProjectStoreError::internal("项目注册表锁不可用"))?;
    let dir = private_directory(app)?;
    let registry = read_registry_at(&dir)?;
    work(&registry)
}

pub(crate) fn with_registry_write<R: Runtime, T>(
    app: &AppHandle<R>,
    work: impl FnOnce(&mut RegistryFile) -> StoreResult<T>,
) -> StoreResult<T> {
    write_and_publish(app, work, || {})
}

// 权限更新和登记共用一把锁。临时文件写入或原子替换失败时绝不发布预备授权。
fn write_and_publish<R: Runtime, T>(
    app: &AppHandle<R>,
    work: impl FnOnce(&mut RegistryFile) -> StoreResult<T>,
    publish: impl FnOnce(),
) -> StoreResult<T> {
    isolate_private_storage(app).map_err(ProjectStoreError::permission_denied)?;
    let _guard = REGISTRY_MUTEX
        .lock()
        .map_err(|_| ProjectStoreError::internal("项目注册表锁不可用"))?;
    let dir = private_directory(app)?;
    let mut registry = read_registry_at(&dir)?;
    let result = work(&mut registry)?;
    write_registry_at(&dir, &registry)?;
    publish();
    Ok(result)
}

/// 路径安全闸门：校验物理普通目录、无软链/重解析点、非盘符根/系统目录/主目录根/应用私有目录重叠。
/// 允许任意合法盘符与文件夹，支持原位打开不搬迁。
pub(crate) fn validate_project_directory_path(
    raw: &Path,
    forbidden_roots: &[PathBuf],
    exact_forbidden_roots: &[PathBuf],
) -> StoreResult<PathBuf> {
    let raw_text = raw.to_string_lossy();
    if raw_text.is_empty()
        || raw_text.trim() != raw_text
        || raw_text.chars().count() > 32_768
        || raw_text.chars().any(char::is_control)
    {
        return Err(ProjectStoreError::invalid_path("项目目录路径格式无效"));
    }
    if !raw.is_absolute()
        || raw
            .components()
            .any(|part| matches!(part, Component::ParentDir))
    {
        return Err(ProjectStoreError::invalid_path(
            "项目目录必须为不包含 .. 的绝对路径",
        ));
    }
    ensure_plain_dir_chain(raw)?;
    let resolved = canonicalize_simplified(raw)
        .map_err(|error| ProjectStoreError::from_io(&error, "解析项目目录真实路径失败"))?;
    let metadata = fs::symlink_metadata(&resolved)
        .map_err(|error| ProjectStoreError::from_io(&error, "校验项目真实目录失败"))?;
    if !metadata.is_dir() || is_link_or_reparse(&metadata) {
        return Err(ProjectStoreError::invalid_path(
            "项目目录必须是普通文件夹，不能是符号链接或目录联接",
        ));
    }
    validate_project_location(&resolved, forbidden_roots, exact_forbidden_roots)?;
    Ok(resolved)
}

pub(super) fn validate_project_location(
    resolved: &Path,
    forbidden_roots: &[PathBuf],
    exact_forbidden_roots: &[PathBuf],
) -> StoreResult<()> {
    // 禁止将整个磁盘根 / 文件系统根直接作为项目目录打开。
    if resolved.parent().is_none() {
        return Err(ProjectStoreError::invalid_path(
            "不能将磁盘根目录作为项目目录",
        ));
    }
    if is_system_reserved_directory(resolved) {
        return Err(ProjectStoreError::invalid_path(
            "不能将操作系统保留目录作为项目目录",
        ));
    }
    let normalized = normalized_for_compare(resolved);
    for forbidden in exact_forbidden_roots {
        if normalized == normalized_for_compare(forbidden) {
            return Err(ProjectStoreError::invalid_path(
                "不能将用户主目录或应用根目录直接作为项目目录，请选择具体子文件夹",
            ));
        }
    }
    for private in forbidden_roots {
        let p = normalized_for_compare(private);
        if normalized.starts_with(&p) || p.starts_with(&normalized) {
            return Err(ProjectStoreError::permission_denied(
                "所选目录与应用安装或私有安全区域重叠，已拒绝访问",
            ));
        }
    }
    Ok(())
}

fn is_system_reserved_directory(path: &Path) -> bool {
    #[cfg(windows)]
    {
        let lower = path.to_string_lossy().replace('/', "\\").to_lowercase();
        let trimmed = lower.trim_end_matches('\\');
        // 拒绝 X:\Windows、X:\Program Files、X:\Program Files (x86)、X:\ProgramData、X:\System Volume Information、X:\$Recycle.Bin
        if let Some(rest) = trimmed.get(2..) {
            for reserved in [
                "\\windows",
                "\\program files",
                "\\program files (x86)",
                "\\programdata",
                "\\system volume information",
                "\\$recycle.bin",
            ] {
                if rest == reserved || rest.starts_with(&format!("{reserved}\\")) {
                    return true;
                }
            }
        }
        false
    }
    #[cfg(not(windows))]
    {
        let text = path.to_string_lossy();
        let trimmed = text.trim_end_matches('/');
        for reserved in [
            "/bin",
            "/sbin",
            "/etc",
            "/usr",
            "/dev",
            "/proc",
            "/sys",
            "/System",
            "/Library",
            "/Applications",
            "/private/etc",
        ] {
            if trimmed == reserved || trimmed.starts_with(&format!("{reserved}/")) {
                return true;
            }
        }
        false
    }
}

fn project_directory_exclusions<R: Runtime>(app: &AppHandle<R>) -> (Vec<PathBuf>, Vec<PathBuf>) {
    let mut forbidden_overlap = Vec::new();
    let mut exact_forbidden = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(install_dir) = exe.parent() {
            if let Ok(canon) = canonicalize_simplified(install_dir) {
                forbidden_overlap.push(canon);
            }
        }
    }
    if let Ok(home) = app.path().home_dir() {
        exact_forbidden.push(home);
    }
    for app_root in [
        app.path().app_data_dir(),
        app.path().app_local_data_dir(),
        app.path().app_config_dir(),
        app.path().app_cache_dir(),
    ]
    .into_iter()
    .flatten()
    {
        exact_forbidden.push(app_root);
    }
    if let Ok(reg_dir) = private_directory(app) {
        forbidden_overlap.push(reg_dir);
    }
    (forbidden_overlap, exact_forbidden)
}

fn check_private_project_location<R: Runtime>(app: &AppHandle<R>, path: &Path) -> StoreResult<()> {
    if overlaps_private_app_path(app, path) {
        return Err(ProjectStoreError::permission_denied(
            "所选目录与应用私有安全区域重叠，已拒绝访问",
        ));
    }
    Ok(())
}

/// 只预检已核验父目录下的拟建位置。创建后仍须重新校验实际目录及整条路径。
pub(super) fn preflight_project_directory<R: Runtime>(
    app: &AppHandle<R>,
    target: &Path,
) -> StoreResult<()> {
    let (forbidden_overlap, exact_forbidden) = project_directory_exclusions(app);
    validate_project_location(target, &forbidden_overlap, &exact_forbidden)?;
    check_private_project_location(app, target)
}

pub(crate) fn validate_project_directory<R: Runtime>(
    app: &AppHandle<R>,
    raw: &Path,
) -> StoreResult<PathBuf> {
    let (forbidden_overlap, exact_forbidden) = project_directory_exclusions(app);
    let resolved = validate_project_directory_path(raw, &forbidden_overlap, &exact_forbidden)?;
    check_private_project_location(app, &resolved)?;
    Ok(resolved)
}

fn prepare_grants<R: Runtime>(
    app: &AppHandle<R>, owner: &str, root: Option<&Path>,
) -> StoreResult<impl FnOnce() + use<R>> {
    let fs = app.fs_scope().prepare_directory_grant(owner, root)
        .map_err(|_| ProjectStoreError::permission_denied("准备项目目录文件权限失败"))?;
    let assets = app.asset_protocol_scope().prepare_directory_grant(owner, root)
        .map_err(|_| ProjectStoreError::permission_denied("准备项目目录资源协议权限失败"))?;
    Ok(move || { fs(); assets(); })
}

/// 探活可能在重定位后才返回。旧探活不得恢复旧路径授权。
fn authorize_project_root_scope<R: Runtime>(
    app: &AppHandle<R>, entry: &RegistryEntry, canonical: &Path,
) -> StoreResult<()> {
    let publish = prepare_grants(app, &entry.project_id, Some(canonical))?;
    with_registry_read(app, |registry| {
        if !registry.projects.get(&entry.project_id).is_some_and(|current|
            current.root_path == entry.root_path && current.storage_format == entry.storage_format
        ) {
            return Err(ProjectStoreError::version_conflict("项目登记位置已变化"));
        }
        publish();
        Ok(())
    })
}

/// 启动页零外部磁盘 I/O 列表：仅读取本机高速盘私有注册表 + 核对本机封面缓存是否存在。
pub(crate) fn list_registered_projects<R: Runtime>(
    app: &AppHandle<R>,
) -> StoreResult<Vec<RegisteredProjectSummary>> {
    let cache_root = app.path().app_cache_dir().ok();
    with_registry_read(app, |registry| {
        let mut items: Vec<RegisteredProjectSummary> = registry
            .projects
            .values()
            .map(|entry| {
                let has_cached_cover = cache_root
                    .as_deref()
                    .and_then(|cache| local_cover_cache_path(cache, &entry.project_id).ok())
                    .is_some_and(|path| {
                        fs::symlink_metadata(&path)
                            .is_ok_and(|meta| meta.is_file() && !is_link_or_reparse(&meta))
                    });
                RegisteredProjectSummary {
                    materializing: entry.materializing,
                    project_id: entry.project_id.clone(),
                    name: entry.name.clone(),
                    kind: entry.kind.clone(),
                    root_path: entry.root_path.clone(),
                    origin: entry.origin,
                    storage_format: entry.storage_format,
                    updated_at: entry.updated_at,
                    last_opened_at: entry.last_opened_at,
                    has_cached_cover,
                }
            })
            .collect();
        items.sort_by(|a, b| {
            b.updated_at
                .cmp(&a.updated_at)
                .then_with(|| b.last_opened_at.cmp(&a.last_opened_at))
        });
        Ok(items)
    })
}

fn volume_bucket_key(path: &str) -> String {
    #[cfg(windows)]
    {
        let normalized = path.replace('/', "\\");
        if let Some(rest) = normalized.strip_prefix(r"\\") {
            let mut parts = rest.split('\\');
            let server = parts.next().unwrap_or_default();
            let share = parts.next().unwrap_or_default();
            return format!(r"\\{}\{}", server.to_lowercase(), share.to_lowercase());
        }
        if normalized.len() >= 2 && normalized.as_bytes()[1] == b':' {
            return normalized[..2].to_ascii_lowercase();
        }
        "default".to_string()
    }
    #[cfg(not(windows))]
    {
        let mut parts = path.split('/').filter(|p| !p.is_empty());
        match (parts.next(), parts.next()) {
            (Some("Volumes"), Some(vol)) => format!("/Volumes/{vol}"),
            (Some("mnt"), Some(vol)) => format!("/mnt/{vol}"),
            (Some("media"), Some(vol)) => format!("/media/{vol}"),
            _ => "/".to_string(),
        }
    }
}

/// 按卷/盘符分组的异步有界探活：单个慢盘或离线 NAS 1.5s 超时，绝不阻塞其它本地盘项目。
pub(crate) async fn probe_registered_roots<R: Runtime>(
    app: AppHandle<R>,
    project_ids: Option<Vec<String>>,
) -> StoreResult<Vec<ProjectRootProbeStatus>> {
    let targets: Vec<RegistryEntry> = with_registry_read(&app, |registry| {
        let filter = project_ids.as_ref();
        Ok(registry
            .projects
            .values()
            .filter(|entry| {
                filter.is_none_or(|ids| ids.iter().any(|id| id == &entry.project_id))
            })
            .cloned()
            .collect())
    })?;

    let mut by_volume = HashMap::<String, Vec<RegistryEntry>>::new();
    for entry in targets {
        by_volume
            .entry(volume_bucket_key(&entry.root_path))
            .or_default()
            .push(entry);
    }

    let mut handles = Vec::with_capacity(by_volume.len());
    for (_, entries) in by_volume {
        let app_clone = app.clone();
        handles.push(tokio::spawn(async move {
            let mut out = Vec::with_capacity(entries.len());
            for entry in entries {
                let id = entry.project_id.clone();
                let app_inner = app_clone.clone();
                let probe_entry = entry.clone();
                let task = tokio::task::spawn_blocking(move || probe_single_entry(&app_inner, &probe_entry));
                match tokio::time::timeout(PROBE_TIMEOUT_PER_VOLUME, task).await {
                    Ok(Ok(status)) => out.push(status),
                    Ok(Err(_)) => out.push(ProjectRootProbeStatus {
                        project_id: id,
                        status: "offline",
                        name: None,
                        kind: None,
                        updated_at: None,
                    }),
                    Err(_) => {
                        // 本卷响应超时，同卷剩余项目直接标 timeout，避免连续卡顿。
                        out.push(ProjectRootProbeStatus {
                            project_id: id,
                            status: "timeout",
                            name: None,
                            kind: None,
                            updated_at: None,
                        });
                        break;
                    }
                }
            }
            out
        }));
    }

    let mut statuses = Vec::new();
    for handle in handles {
        if let Ok(mut part) = handle.await {
            statuses.append(&mut part);
        }
    }
    Ok(statuses)
}

fn probe_single_entry<R: Runtime>(
    app: &AppHandle<R>,
    entry: &RegistryEntry,
) -> ProjectRootProbeStatus {
    let raw = PathBuf::from(&entry.root_path);
    let Ok(canonical) = validate_project_directory(app, &raw) else {
        return ProjectRootProbeStatus {
            project_id: entry.project_id.clone(),
            status: "offline",
            name: None,
            kind: None,
            updated_at: None,
        };
    };

    if entry.storage_format == ProjectStorageFormat::LegacyNativeV11 {
        let marker_exists = fs::symlink_metadata(canonical.join(NATIVE_PROJECT_BINDING_FILE))
            .is_ok_and(|meta| meta.is_file() && !is_link_or_reparse(&meta));
        if marker_exists && authorize_project_root_scope(app, entry, &canonical).is_ok() {
            return ProjectRootProbeStatus {
                project_id: entry.project_id.clone(),
                status: "online",
                name: None,
                kind: None,
                updated_at: None,
            };
        }
        return ProjectRootProbeStatus {
            project_id: entry.project_id.clone(),
            status: "offline",
            name: None,
            kind: None,
            updated_at: None,
        };
    }

    match read_manifest(&canonical) {
        Ok(Some(manifest)) => {
            if manifest.project_id != entry.project_id {
                return ProjectRootProbeStatus {
                    project_id: entry.project_id.clone(),
                    status: "mismatch",
                    name: None,
                    kind: None,
                    updated_at: None,
                };
            }
            if authorize_project_root_scope(app, entry, &canonical).is_err() {
                return ProjectRootProbeStatus {
                    project_id: entry.project_id.clone(), status: "offline",
                    name: None, kind: None, updated_at: None,
                };
            }
            ProjectRootProbeStatus {
                project_id: entry.project_id.clone(),
                status: "online",
                name: Some(manifest.name),
                kind: Some(manifest.kind),
                updated_at: Some(manifest.updated_at),
            }
        }
        Ok(None) => ProjectRootProbeStatus {
            project_id: entry.project_id.clone(),
            status: "offline",
            name: None,
            kind: None,
            updated_at: None,
        },
        Err(_) => ProjectRootProbeStatus {
            project_id: entry.project_id.clone(),
            status: "corrupt",
            name: None,
            kind: None,
            updated_at: None,
        },
    }
}

/// 缺少清单时仍可能保有工程库、日志、备份或旧版绑定。仅锁文件可由上次建库尝试留下。
pub(super) fn inspect_unmanifested_root(root: &Path) -> StoreResult<Option<String>> {
    ensure_plain_dir_chain(root)?;
    match fs::symlink_metadata(root.join(META_DIR_NAME)) {
        Ok(_) => {
            let entries = fs::read_dir(meta_dir(root, false)?)
                .map_err(|error| ProjectStoreError::from_io(&error, "检查已有工程目录失败"))?;
            for entry in entries {
                let entry = entry
                    .map_err(|error| ProjectStoreError::from_io(&error, "检查已有工程文件失败"))?;
                if entry.file_name() != LOCK_FILE_NAME {
                    return Err(ProjectStoreError::corrupt(
                        "目录中已有 .aicanvas 工程数据，但缺少 project.aicproj。请保留原目录，勿初始化新项目",
                        None,
                    ));
                }
                ensure_plain_file(&entry.path())?;
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(ProjectStoreError::from_io(&error, "检查已有工程目录失败")),
    }

    let marker = root.join(NATIVE_PROJECT_BINDING_FILE);
    let metadata = match fs::symlink_metadata(&marker) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(ProjectStoreError::from_io(&error, "检查旧版项目标记失败")),
    };
    let invalid_marker = || ProjectStoreError::corrupt(
        "旧版项目标记无法识别，请保留原目录和原机应用数据，勿初始化新项目",
        None,
    );
    if !metadata.is_file() || is_link_or_reparse(&metadata) || metadata.len() > 4096 {
        return Err(invalid_marker());
    }
    let mut bytes = Vec::new();
    fs::File::open(marker)
        .and_then(|file| file.take(4097).read_to_end(&mut bytes))
        .map_err(|error| ProjectStoreError::from_io(&error, "读取旧版项目标记失败"))?;
    if bytes.len() as u64 != metadata.len() {
        return Err(invalid_marker());
    }
    let value: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| invalid_marker())?;
    let project_id = value.get("projectId")
        .and_then(|id| id.as_str())
        .filter(|id| valid_prefixed_uuid(id, "p2"))
        .ok_or_else(invalid_marker)?;
    Ok(Some(project_id.to_owned()))
}

/// 新建和原位升级都必须在独占锁内再次复核，不能用之前弹窗的探测结果代替。
pub(super) fn ensure_initializable_root(root: &Path, legacy_id: Option<&str>) -> StoreResult<()> {
    if read_manifest(root)?.is_some() {
        return Err(ProjectStoreError::already_exists("该文件夹已是 AI Canvas 项目目录，请直接打开"));
    }
    if inspect_unmanifested_root(root)?.as_deref() != legacy_id {
        return Err(ProjectStoreError::version_conflict(
            "旧版项目绑定与当前操作不符，请保留原目录并从原项目入口升级",
        ));
    }
    Ok(())
}

/// 探测用户选中的文件夹或 `project.aicproj` 文件（不会修改任何磁盘内容）。
pub(crate) fn inspect_candidate<R: Runtime>(
    app: &AppHandle<R>,
    raw: &Path,
) -> StoreResult<CandidateInspection> {
    let target_dir = resolve_candidate_directory(raw)?;
    let canonical = validate_project_directory(app, &target_dir)?;
    let root_text = canonical.to_string_lossy().into_owned();

    // 1. 检查新版 project.aicproj + .aicanvas/project.db
    if let Some(manifest) = read_manifest(&canonical)? {
        manifest.ensure_published()?;
        let existing = get_registered_entry(app, &manifest.project_id)?;
        if database_needs_recovery(&canonical, &manifest.project_id)? {
            ensure_recovery_location(&canonical, existing.as_ref())?;
            let backups = list_backups(&canonical)?;
            return Ok(CandidateInspection::CorruptProject {
                project_id: manifest.project_id,
                name: manifest.name,
                root_path: root_text,
                backups,
            });
        }

        if let Some(reg_entry) = existing {
            let reg_path = PathBuf::from(&reg_entry.root_path);
            if !same_canonical_path(&reg_path, &canonical) {
                let reg_exists = fs::symlink_metadata(&reg_path).is_ok_and(|m| m.is_dir());
                return Ok(CandidateInspection::CloneConflict {
                    project_id: manifest.project_id,
                    name: manifest.name,
                    project_kind: manifest.kind,
                    candidate_root_path: root_text,
                    registered_root_path: reg_entry.root_path,
                    registered_root_exists: reg_exists,
                });
            }
            return Ok(CandidateInspection::ValidExisting {
                project_id: manifest.project_id,
                name: manifest.name,
                project_kind: manifest.kind,
                root_path: root_text,
                already_registered: true,
            });
        }

        return Ok(CandidateInspection::ValidExisting {
            project_id: manifest.project_id,
            name: manifest.name,
            project_kind: manifest.kind,
            root_path: root_text,
            already_registered: false,
        });
    }

    // 2. 检查旧 v0.11.x 原生绑定标记 .ai-canvas-native-project.json（供阶段 2 引导原地升级）
    if let Some(project_id) = inspect_unmanifested_root(&canonical)? {
        return Ok(CandidateInspection::LegacyNativeV11 {
            project_id,
            root_path: root_text,
        });
    }

    // 3. 普通非项目文件夹：绝不静默写入，返回条目数供 UI 明确提示。
    let entry_count = fs::read_dir(&canonical)
        .map(|iter| iter.take(10_000).count())
        .unwrap_or(0);
    Ok(CandidateInspection::PlainFolder {
        root_path: root_text,
        entry_count,
    })
}

/// 选择副本之后，登记可能已被另一窗口改址。绝不能给当前登记的原件换 ID。
pub(super) fn ensure_clone_location(selected: &Path, existing: Option<&RegistryEntry>) -> StoreResult<()> {
    if existing.is_none_or(|entry| {
        entry.materializing || entry.storage_format != ProjectStorageFormat::FolderV1
            || same_canonical_path(Path::new(&entry.root_path), selected)
    }) {
        return Err(ProjectStoreError::version_conflict("项目登记已变化，请重新核对原件和副本位置"));
    }
    Ok(())
}

pub(super) fn ensure_recovery_location(
    selected: &Path,
    existing: Option<&RegistryEntry>,
) -> StoreResult<()> {
    if existing.is_some_and(|entry| entry.materializing) {
        return Err(ProjectStoreError::version_conflict("项目升级尚未完成，不能恢复备份"));
    }
    if existing.is_some_and(|entry| {
        entry.storage_format != ProjectStorageFormat::FolderV1
            || !same_canonical_path(Path::new(&entry.root_path), selected)
    }) {
        return Err(ProjectStoreError::clone_conflict(
            "该项目已登记在其他位置，已取消恢复。请保留两个目录并核对原项目位置",
        ));
    }
    Ok(())
}

/// 若用户选择的是 `project.aicproj` 文件，自动定位到其所在项目文件夹。
pub(crate) fn resolve_candidate_directory(raw: &Path) -> StoreResult<PathBuf> {
    let metadata = fs::symlink_metadata(raw)
        .map_err(|error| ProjectStoreError::from_io(&error, "无法访问所选项目路径"))?;
    if is_link_or_reparse(&metadata) {
        return Err(ProjectStoreError::invalid_path(
            "不能打开符号链接或目录联接",
        ));
    }
    if metadata.is_dir() {
        return Ok(raw.to_path_buf());
    }
    if metadata.is_file() {
        let is_manifest = raw
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.eq_ignore_ascii_case(MANIFEST_FILE_NAME));
        if !is_manifest {
            return Err(ProjectStoreError::invalid_input(
                "请选择项目文件夹或 project.aicproj 工程文件",
            ));
        }
        return raw
            .parent()
            .map(Path::to_path_buf)
            .ok_or_else(|| ProjectStoreError::invalid_path("无法确定工程文件所在目录"));
    }
    Err(ProjectStoreError::invalid_path("所选目标既不是文件夹也不是有效工程文件"))
}

pub(crate) fn upsert_registry_entry<R: Runtime>(
    app: &AppHandle<R>,
    entry: RegistryEntry,
) -> StoreResult<RegistryEntry> {
    write_registered_root(app, entry, None)
}

pub(super) fn replace_registered_root<R: Runtime>(
    app: &AppHandle<R>, entry: RegistryEntry, expected: &str,
) -> StoreResult<RegistryEntry> {
    write_registered_root(app, entry, Some(expected))
}

fn write_registered_root<R: Runtime>(
    app: &AppHandle<R>, entry: RegistryEntry, expected: Option<&str>,
) -> StoreResult<RegistryEntry> {
    if !valid_prefixed_uuid(&entry.project_id, "p2") {
        return Err(ProjectStoreError::invalid_input("项目 ID 格式无效"));
    }
    validate_project_name(&entry.name)?;
    validate_project_kind(&entry.kind)?;
    let publish = prepare_grants(app, &entry.project_id, Some(Path::new(&entry.root_path)))?;
    write_and_publish(app, |registry| {
        let previous = registry.projects.get(&entry.project_id);
        let unchanged = match expected {
            Some(old) => previous.is_some_and(|row| row.root_path == old && row.storage_format == ProjectStorageFormat::FolderV1),
            None => previous.is_none_or(|row| row.root_path == entry.root_path),
        };
        if !unchanged {
            return Err(ProjectStoreError::version_conflict("项目登记位置已变化，请刷新后重新选择"));
        }
        registry.projects.insert(entry.project_id.clone(), entry.clone());
        Ok(entry)
    }, publish)
}

pub(crate) fn sync_registry_manifest_cache<R: Runtime>(
    app: &AppHandle<R>,
    manifest: &ProjectManifest,
) -> StoreResult<()> {
    with_registry_write(app, |registry| {
        if let Some(entry) = registry.projects.get_mut(&manifest.project_id) {
            entry.materializing = manifest.materializing;
            entry.name = manifest.name.clone();
            entry.kind = manifest.kind.clone();
            entry.updated_at = manifest.updated_at;
        }
        Ok(())
    })
}

pub(crate) fn unregister_project<R: Runtime>(
    app: &AppHandle<R>,
    project_id: &str,
) -> StoreResult<bool> {
    if !valid_prefixed_uuid(project_id, "p2") {
        return Err(ProjectStoreError::invalid_input("项目 ID 格式无效"));
    }
    let revoke = prepare_grants(app, project_id, None)?;
    write_and_publish(app, |registry| Ok(registry.projects.remove(project_id).is_some()), revoke)
}

pub(crate) fn get_registered_entry<R: Runtime>(
    app: &AppHandle<R>,
    project_id: &str,
) -> StoreResult<Option<RegistryEntry>> {
    if !valid_prefixed_uuid(project_id, "p2") {
        return Err(ProjectStoreError::invalid_input("项目 ID 格式无效"));
    }
    with_registry_read(app, |registry| Ok(registry.projects.get(project_id).cloned()))
}

/// 供 `native_project_media.rs` 解析已登记在任意位置的合法项目根（不再强绑全局 `baseDataDir`）。
pub(crate) fn resolve_registered_project_root<R: Runtime>(
    app: &AppHandle<R>,
    project_id: &str,
) -> Result<Option<PathBuf>, String> {
    if !valid_prefixed_uuid(project_id, "p2") {
        return Ok(None);
    }
    let entry = get_registered_entry(app, project_id).map_err(|error| error.message)?;
    let Some(entry) = entry else {
        return Ok(None);
    };
    let canonical = validate_project_directory(app, Path::new(&entry.root_path))
        .map_err(|error| error.message)?;

    match entry.storage_format {
        ProjectStorageFormat::FolderV1 => {
            let manifest = read_manifest(&canonical)
                .map_err(|error| error.message)?
                .ok_or_else(|| "项目目录缺少 project.aicproj，原有文件已保留".to_string())?;
            if manifest.project_id != project_id {
                return Err("项目目录归属标识不匹配，原有文件已保留".to_string());
            }
        }
        ProjectStorageFormat::LegacyNativeV11 => {
            let marker = canonical.join(NATIVE_PROJECT_BINDING_FILE);
            let meta = fs::symlink_metadata(&marker)
                .map_err(|_| "项目归属标记缺失，原有文件已保留".to_string())?;
            if !meta.is_file() || is_link_or_reparse(&meta) {
                return Err("项目归属标记无效，原有文件已保留".to_string());
            }
        }
    }
    authorize_project_root_scope(app, &entry, &canonical).map_err(|error| error.message)?;
    Ok(Some(canonical))
}

pub(crate) fn touch_last_opened<R: Runtime>(app: &AppHandle<R>, project_id: &str) -> StoreResult<()> {
    let now = now_millis();
    with_registry_write(app, |registry| {
        if let Some(entry) = registry.projects.get_mut(project_id) {
            entry.last_opened_at = now;
        }
        Ok(())
    })
}
