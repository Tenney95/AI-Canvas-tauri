//! 项目根目录轻量入口文件 `project.aicproj` 与封面缓存的原子读写。

use super::error::{
    random_hex_16, retry_transient_fs, valid_prefixed_uuid, validate_project_kind,
    validate_project_name, ProjectStoreError, StoreResult,
};
use crate::path_policy::{canonicalize_simplified, is_link_or_reparse};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs::{self, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock, RwLock, Weak},
};

pub(crate) const MANIFEST_FILE_NAME: &str = "project.aicproj";
pub(crate) const META_DIR_NAME: &str = ".aicanvas";
pub(crate) const DB_FILE_NAME: &str = "project.db";
pub(crate) const LOCK_FILE_NAME: &str = "project.lock";
pub(crate) const COVER_FILE_NAME: &str = "cover.webp";
pub(crate) const COVERS_SUBDIR: &str = "covers";
pub(crate) const BACKUPS_SUBDIR: &str = "backups";
pub(crate) const COVER_CACHE_DIR_NAME: &str = "project-covers";

const MANIFEST_FORMAT: &str = "ai-canvas-project";
const MANIFEST_SCHEMA_VERSION: u32 = 1;
const EXPECTED_DB_RELATIVE: &str = ".aicanvas/project.db";
const EXPECTED_COVER_RELATIVE: &str = ".aicanvas/cover.webp";
const MAX_MANIFEST_BYTES: u64 = 64 * 1024;
pub(crate) const MAX_COVER_BYTES: usize = 4 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectManifest {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub materializing: bool,
    pub format: String,
    pub schema_version: u32,
    pub project_id: String,
    pub name: String,
    pub kind: String,
    pub db: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cover: Option<String>,
    pub updated_at: u64,
}

impl ProjectManifest {
    pub fn new(
        project_id: String,
        name: String,
        kind: &str,
        updated_at: u64,
        has_cover: bool,
    ) -> StoreResult<Self> {
        let manifest = Self {
            materializing: false,
            format: MANIFEST_FORMAT.to_string(),
            schema_version: MANIFEST_SCHEMA_VERSION,
            project_id,
            name: validate_project_name(&name)?,
            kind: validate_project_kind(kind)?.to_string(),
            db: EXPECTED_DB_RELATIVE.to_string(),
            cover: has_cover.then(|| EXPECTED_COVER_RELATIVE.to_string()),
            updated_at,
        };
        manifest.validate()?;
        Ok(manifest)
    }

    pub(super) fn ensure_published(&self) -> StoreResult<()> {
        if self.materializing {
            return Err(ProjectStoreError::version_conflict(
                "项目仍在升级或导入中，请从原操作继续，完成后再打开",
            ));
        }
        Ok(())
    }

    pub fn validate(&self) -> StoreResult<()> {
        if self.format != MANIFEST_FORMAT {
            return Err(ProjectStoreError::invalid_input(
                "project.aicproj 格式标识无效",
            ));
        }
        if self.schema_version != MANIFEST_SCHEMA_VERSION {
            return Err(ProjectStoreError::invalid_input(
                "project.aicproj 版本不受支持，请升级 AI Canvas",
            ));
        }
        if !valid_prefixed_uuid(&self.project_id, "p2") {
            return Err(ProjectStoreError::invalid_input(
                "project.aicproj 中的项目 ID 无效",
            ));
        }
        validate_project_name(&self.name)?;
        validate_project_kind(&self.kind)?;
        if self.db != EXPECTED_DB_RELATIVE {
            return Err(ProjectStoreError::invalid_input(
                "project.aicproj 的工程库相对路径无效",
            ));
        }
        if let Some(cover) = &self.cover {
            if cover != EXPECTED_COVER_RELATIVE {
                return Err(ProjectStoreError::invalid_input(
                    "project.aicproj 的封面相对路径无效",
                ));
            }
        }
        Ok(())
    }
}

#[cfg(target_os = "macos")]
fn is_macos_system_alias(path: &Path) -> bool {
    let expected = match path.to_str() {
        Some("/var") => Path::new("/private/var"),
        Some("/tmp") => Path::new("/private/tmp"),
        Some("/etc") => Path::new("/private/etc"),
        _ => return false,
    };
    canonicalize_simplified(path).is_ok_and(|resolved| resolved == expected)
        && fs::metadata(expected).is_ok_and(|meta| meta.is_dir())
}

#[cfg(not(target_os = "macos"))]
fn is_macos_system_alias(_path: &Path) -> bool {
    false
}

/// 逐级核验整条目录链均为普通目录，禁止软链与 Windows 目录联接。
pub(crate) fn ensure_plain_dir_chain(path: &Path) -> StoreResult<()> {
    if !path.is_absolute() {
        return Err(ProjectStoreError::invalid_path("项目路径必须为绝对路径"));
    }
    let ancestors: Vec<_> = path
        .ancestors()
        .filter(|entry| !entry.as_os_str().is_empty())
        .collect();
    for ancestor in ancestors.into_iter().rev() {
        let metadata = fs::symlink_metadata(ancestor)
            .map_err(|error| ProjectStoreError::from_io(&error, "校验项目目录链失败"))?;
        if (!metadata.is_dir() || is_link_or_reparse(&metadata)) && !is_macos_system_alias(ancestor)
        {
            return Err(ProjectStoreError::invalid_path(
                "项目目录路径不能包含符号链接或目录联接",
            ));
        }
    }
    Ok(())
}

pub(crate) fn ensure_plain_file(path: &Path) -> StoreResult<fs::Metadata> {
    let metadata = fs::symlink_metadata(path)
        .map_err(|error| ProjectStoreError::from_io(&error, "读取项目文件属性失败"))?;
    if !metadata.is_file() || is_link_or_reparse(&metadata) {
        return Err(ProjectStoreError::invalid_path(
            "目标必须是普通文件，不允许符号链接或目录联接",
        ));
    }
    Ok(metadata)
}

#[cfg(windows)]
fn wide_windows_path(path: &Path) -> std::io::Result<Vec<u16>> {
    use std::os::windows::ffi::OsStrExt;
    use std::path::{Component, Prefix};
    use windows::Win32::Foundation::MAX_PATH;

    let mut encoded: Vec<u16> = path.as_os_str().encode_wide().collect();
    if encoded.contains(&0) {
        return Err(std::io::ErrorKind::InvalidInput.into());
    }
    encoded.push(0);
    if encoded.len() < MAX_PATH as usize {
        return Ok(encoded);
    }
    let absolute = std::path::absolute(path)?;
    let Some(Component::Prefix(prefix)) = absolute.components().next() else {
        return Err(std::io::ErrorKind::InvalidInput.into());
    };
    let (verbatim, skip) = match prefix.kind() {
        Prefix::Disk(_) => (r"\\?\", 0),
        Prefix::UNC(..) => (r"\\?\UNC\", 2),
        _ => ("", 0),
    };
    encoded.clear();
    encoded.extend(verbatim.encode_utf16());
    encoded.extend(absolute.as_os_str().encode_wide().skip(skip).chain(Some(0)));
    Ok(encoded)
}

#[cfg(windows)]
fn set_hidden_directory_attribute(path: &Path) {
    use std::mem::size_of;
    use std::os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    };
    use windows::Win32::{
        Foundation::HANDLE,
        Storage::FileSystem::{
            FileBasicInfo, SetFileInformationByHandle, FILE_ATTRIBUTE_HIDDEN, FILE_BASIC_INFO,
            FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_WRITE_ATTRIBUTES,
        },
    };
    let Ok(writer) = OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES.0 | FILE_WRITE_ATTRIBUTES.0)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS.0 | FILE_FLAG_OPEN_REPARSE_POINT.0)
        .share_mode(FILE_SHARE_READ.0 | FILE_SHARE_WRITE.0)
        .open(path)
    else {
        return;
    };
    let Ok(meta) = writer.metadata() else {
        return;
    };
    if !meta.is_dir() || is_link_or_reparse(&meta) {
        return;
    }
    let attrs = meta.file_attributes();
    if (attrs & FILE_ATTRIBUTE_HIDDEN.0) != 0 {
        return;
    }
    let info = FILE_BASIC_INFO {
        FileAttributes: attrs | FILE_ATTRIBUTE_HIDDEN.0,
        ..Default::default()
    };
    // SAFETY: FILE_BASIC_INFO 的内存布局与 FileBasicInfo 一致，句柄和结构体存活至调用结束。
    unsafe {
        let _ = SetFileInformationByHandle(
            HANDLE(writer.as_raw_handle()),
            FileBasicInfo,
            std::ptr::addr_of!(info).cast(),
            size_of::<FILE_BASIC_INFO>() as u32,
        );
    }
}

#[cfg(not(windows))]
fn set_hidden_directory_attribute(_path: &Path) {}

pub(crate) fn ensure_plain_subdir(parent: &Path, name: &str, create: bool) -> StoreResult<PathBuf> {
    ensure_plain_dir_chain(parent)?;
    let child = parent.join(name);
    match fs::symlink_metadata(&child) {
        Ok(metadata) => {
            if !metadata.is_dir() || is_link_or_reparse(&metadata) {
                return Err(ProjectStoreError::invalid_path(
                    "项目工程目录损坏或被替换为非普通目录",
                ));
            }
            Ok(child)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound && create => {
            match fs::create_dir(&child) {
                Ok(()) => {}
                Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(err) => {
                    return Err(ProjectStoreError::from_io(&err, "创建项目工程子目录失败"));
                }
            }
            let metadata = fs::symlink_metadata(&child)
                .map_err(|err| ProjectStoreError::from_io(&err, "校验项目工程子目录失败"))?;
            if !metadata.is_dir() || is_link_or_reparse(&metadata) {
                return Err(ProjectStoreError::invalid_path(
                    "项目工程子目录不是普通目录",
                ));
            }
            if name == META_DIR_NAME {
                set_hidden_directory_attribute(&child);
            }
            Ok(child)
        }
        Err(error) => Err(ProjectStoreError::from_io(&error, "访问项目工程子目录失败")),
    }
}

pub(crate) fn meta_dir(project_root: &Path, create: bool) -> StoreResult<PathBuf> {
    ensure_plain_subdir(project_root, META_DIR_NAME, create)
}

pub(crate) fn manifest_path(project_root: &Path) -> PathBuf {
    project_root.join(MANIFEST_FILE_NAME)
}

pub(crate) fn read_manifest(project_root: &Path) -> StoreResult<Option<ProjectManifest>> {
    ensure_plain_dir_chain(project_root)?;
    let path = manifest_path(project_root);
    let metadata = match fs::symlink_metadata(&path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(ProjectStoreError::from_io(&error, "读取 project.aicproj 失败")),
    };
    if !metadata.is_file() || is_link_or_reparse(&metadata) {
        return Err(ProjectStoreError::invalid_path(
            "project.aicproj 必须是普通文件",
        ));
    }
    if metadata.len() == 0 || metadata.len() > MAX_MANIFEST_BYTES {
        return Err(ProjectStoreError::corrupt(
            "project.aicproj 体积异常或内容为空",
            None,
        ));
    }
    let mut file = OpenOptions::new()
        .read(true)
        .open(&path)
        .map_err(|error| ProjectStoreError::from_io(&error, "打开 project.aicproj 失败"))?;
    let mut bytes = Vec::new();
    (&mut file)
        .take(MAX_MANIFEST_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| ProjectStoreError::from_io(&error, "读取 project.aicproj 失败"))?;
    if bytes.len() as u64 > MAX_MANIFEST_BYTES {
        return Err(ProjectStoreError::corrupt("project.aicproj 超出大小限制", None));
    }
    let manifest: ProjectManifest = serde_json::from_slice(&bytes)
        .map_err(|_| ProjectStoreError::corrupt("project.aicproj JSON 格式损坏", None))?;
    manifest.validate()?;
    Ok(Some(manifest))
}

/// 通用原子文件替换（独占写临时文件 + sync_all + Windows 杀毒瞬时锁重试替换）。
pub(crate) fn atomic_write_bytes(target: &Path, bytes: &[u8], context: &str) -> StoreResult<()> {
    let parent = target
        .parent()
        .ok_or_else(|| ProjectStoreError::invalid_path("目标文件缺少父目录"))?;
    ensure_plain_dir_chain(parent)?;
    if let Ok(existing) = fs::symlink_metadata(target) {
        if !existing.is_file() || is_link_or_reparse(&existing) {
            return Err(ProjectStoreError::invalid_path(
                "目标文件必须是普通文件，拒绝覆盖链接或目录",
            ));
        }
    }
    let nonce = random_hex_16()?;
    let temp_name = format!(
        ".{}.tmp-{nonce}",
        target
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or("file")
    );
    let temp_path = parent.join(temp_name);
    let write_res = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp_path)
        .and_then(|mut file| {
            file.write_all(bytes)?;
            file.sync_all()
        });
    if let Err(error) = write_res {
        let _ = fs::remove_file(&temp_path);
        return Err(ProjectStoreError::from_io(&error, context));
    }

    let replace_res = replace_file_with_retry(&temp_path, target);
    if let Err(error) = replace_res {
        let _ = fs::remove_file(&temp_path);
        return Err(ProjectStoreError::from_io(&error, context));
    }
    Ok(())
}

pub(crate) fn replace_file_with_retry(source: &Path, target: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use windows::core::PCWSTR;
        use windows::Win32::Storage::FileSystem::{
            MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
        };
        let from = wide_windows_path(source)?;
        let to = wide_windows_path(target)?;
        retry_transient_fs(|| {
            // SAFETY: from 与 to 为 NUL 结尾的 UTF-16 缓冲区，调用期间保持有效。
            let ok = unsafe {
                MoveFileExW(
                    PCWSTR(from.as_ptr()),
                    PCWSTR(to.as_ptr()),
                    MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
                )
            };
            match ok {
                Ok(()) => Ok(()),
                Err(error) => {
                    let hr = error.code().0 as u32;
                    if (hr & 0xFFFF_0000) == 0x8007_0000 {
                        Err(std::io::Error::from_raw_os_error((hr & 0xFFFF) as i32))
                    } else {
                        Err(std::io::Error::last_os_error())
                    }
                }
            }
        })
    }
    #[cfg(not(windows))]
    {
        retry_transient_fs(|| fs::rename(source, target))
    }
}

/// 同一工程的媒体操作必须一直看到打开时的清单。只在查找锁时共享表，
/// 不缓存目录授权或归属判断，也不让一个工程的 I/O 阻塞其他工程。
pub(crate) fn manifest_gate(project_root: &Path) -> StoreResult<Arc<RwLock<()>>> {
    type Gates = HashMap<PathBuf, Weak<RwLock<()>>>;
    static GATES: OnceLock<Mutex<Gates>> = OnceLock::new();
    let key = canonical_root_or_err(project_root)?;
    let mut gates = GATES.get_or_init(Mutex::default).lock()
        .map_err(|_| ProjectStoreError::internal("项目清单锁不可用"))?;
    if let Some(gate) = gates.get(&key).and_then(Weak::upgrade) {
        return Ok(gate);
    }
    gates.retain(|_, gate| gate.strong_count() > 0);
    let gate = Arc::new(RwLock::new(()));
    gates.insert(key, Arc::downgrade(&gate));
    Ok(gate)
}

pub(crate) fn write_manifest_atomic(
    project_root: &Path,
    manifest: &ProjectManifest,
) -> StoreResult<()> {
    let gate = manifest_gate(project_root)?;
    let _guard = gate.write()
        .map_err(|_| ProjectStoreError::internal("项目清单更新锁不可用"))?;
    write_manifest_locked(project_root, manifest)
}

fn write_manifest_locked(
    project_root: &Path,
    manifest: &ProjectManifest,
) -> StoreResult<()> {
    manifest.validate()?;
    let mut bytes = serde_json::to_vec_pretty(manifest)
        .map_err(|_| ProjectStoreError::internal("序列化 project.aicproj 失败"))?;
    bytes.push(b'\n');
    atomic_write_bytes(&manifest_path(project_root), &bytes, "写入 project.aicproj 失败")
}

/// 封面与工作线程都要修改已存在的清单。串行读改写，避免一方用旧副本覆盖另一方。
pub(super) fn update_manifest(
    project_root: &Path,
    project_id: &str,
    edit: impl FnOnce(&mut ProjectManifest) -> StoreResult<()>,
) -> StoreResult<ProjectManifest> {
    let gate = manifest_gate(project_root)?;
    let _guard = gate.write()
        .map_err(|_| ProjectStoreError::internal("项目清单更新锁不可用"))?;
    let current = read_manifest(project_root)?
        .filter(|value| value.project_id == project_id)
        .ok_or_else(|| ProjectStoreError::version_conflict("项目清单已变化，已停止更新"))?;
    let mut next = current.clone();
    edit(&mut next)?;
    if next != current {
        write_manifest_locked(project_root, &next)?;
    }
    Ok(next)
}

pub(super) fn declare_primary_cover(project_root: &Path, project_id: &str) -> StoreResult<()> {
    update_manifest(project_root, project_id, |manifest| {
        manifest.cover = Some(EXPECTED_COVER_RELATIVE.to_owned());
        Ok(())
    })?;
    Ok(())
}

fn valid_cover_image_bytes(bytes: &[u8]) -> bool {
    if bytes.is_empty() || bytes.len() > MAX_COVER_BYTES {
        return false;
    }
    let is_webp = bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP";
    let is_png = bytes.len() >= 8 && &bytes[0..8] == b"\x89PNG\r\n\x1a\n";
    let is_jpeg = bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF;
    is_webp || is_png || is_jpeg
}

pub(crate) fn local_cover_cache_path(cache_root: &Path, project_id: &str) -> StoreResult<PathBuf> {
    if !valid_prefixed_uuid(project_id, "p2") {
        return Err(ProjectStoreError::invalid_input("项目 ID 格式无效"));
    }
    Ok(cache_root
        .join(COVER_CACHE_DIR_NAME)
        .join(format!("{project_id}.webp")))
}

pub(crate) fn write_cover_bytes(
    project_root: &Path,
    cache_root: Option<&Path>,
    project_id: &str,
    canvas_id: Option<&str>,
    bytes: &[u8],
) -> StoreResult<PathBuf> {
    if !valid_prefixed_uuid(project_id, "p2") {
        return Err(ProjectStoreError::invalid_input("项目 ID 格式无效"));
    }
    if !valid_cover_image_bytes(bytes) {
        return Err(ProjectStoreError::invalid_input(
            "封面图片格式无效或超过 4 MiB 上限",
        ));
    }
    let meta = meta_dir(project_root, true)?;
    let target = match canvas_id {
        Some(cid) => {
            if !valid_prefixed_uuid(cid, "c2") {
                return Err(ProjectStoreError::invalid_input("画布 ID 格式无效"));
            }
            let covers = ensure_plain_subdir(&meta, COVERS_SUBDIR, true)?;
            covers.join(format!("{cid}.webp"))
        }
        None => meta.join(COVER_FILE_NAME),
    };
    atomic_write_bytes(&target, bytes, "保存项目封面失败")?;

    // 主封面同步镜像到本机高速缓存，启动页首屏渲染不触碰外部盘。
    if canvas_id.is_none() {
        if let Some(cache) = cache_root {
            if let Ok(cache_dir) = ensure_plain_subdir(cache, COVER_CACHE_DIR_NAME, true) {
                let cached_file = cache_dir.join(format!("{project_id}.webp"));
                let _ = atomic_write_bytes(&cached_file, bytes, "同步封面缓存失败");
            }
        }
    }
    Ok(target)
}

pub(crate) fn read_cover_bytes(
    project_root: Option<&Path>,
    cache_root: Option<&Path>,
    project_id: &str,
    canvas_id: Option<&str>,
) -> StoreResult<Option<Vec<u8>>> {
    if !valid_prefixed_uuid(project_id, "p2") {
        return Err(ProjectStoreError::invalid_input("项目 ID 格式无效"));
    }
    if canvas_id.is_none() {
        if let Some(cache) = cache_root {
            let cached = local_cover_cache_path(cache, project_id)?;
            if let Ok(bytes) = read_bounded_cover_file(&cached) {
                if let Some(data) = bytes {
                    return Ok(Some(data));
                }
            }
        }
    }
    let Some(root) = project_root else {
        return Ok(None);
    };
    ensure_plain_dir_chain(root)?;
    let meta = match meta_dir(root, false) {
        Ok(dir) => dir,
        Err(error) if error.code == super::error::ProjectStoreErrorCode::DirectoryUnavailable => {
            return Ok(None);
        }
        Err(error) => return Err(error),
    };
    let path = match canvas_id {
        Some(cid) => {
            if !valid_prefixed_uuid(cid, "c2") {
                return Err(ProjectStoreError::invalid_input("画布 ID 格式无效"));
            }
            meta.join(COVERS_SUBDIR).join(format!("{cid}.webp"))
        }
        None => meta.join(COVER_FILE_NAME),
    };
    let bytes = read_bounded_cover_file(&path)?;
    // 回填本机缓存，后续启动免外部盘读取。
    if canvas_id.is_none() {
        if let (Some(data), Some(cache)) = (&bytes, cache_root) {
            if let Ok(cache_dir) = ensure_plain_subdir(cache, COVER_CACHE_DIR_NAME, true) {
                let cached_file = cache_dir.join(format!("{project_id}.webp"));
                let _ = atomic_write_bytes(&cached_file, data, "回填封面缓存失败");
            }
        }
    }
    Ok(bytes)
}

fn read_bounded_cover_file(path: &Path) -> StoreResult<Option<Vec<u8>>> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(ProjectStoreError::from_io(&error, "读取封面文件失败")),
    };
    if !metadata.is_file() || is_link_or_reparse(&metadata) || metadata.len() > MAX_COVER_BYTES as u64
    {
        return Ok(None);
    }
    let bytes =
        fs::read(path).map_err(|error| ProjectStoreError::from_io(&error, "读取封面内容失败"))?;
    if !valid_cover_image_bytes(&bytes) {
        return Ok(None);
    }
    Ok(Some(bytes))
}

#[allow(dead_code)]
pub(crate) fn canonical_root_or_err(path: &Path) -> StoreResult<PathBuf> {
    ensure_plain_dir_chain(path)?;
    canonicalize_simplified(path)
        .map_err(|error| ProjectStoreError::from_io(&error, "解析项目目录真实路径失败"))
}
