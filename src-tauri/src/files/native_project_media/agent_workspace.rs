//! 仅限已绑定的项目。隐藏目录不加入通用 fs scope，命令只收内容寻址的任务引用。
use super::{ensure_trusted_caller, media_root, reserved_device_name, valid_id, PathAccess};
use crate::path_policy::authorize_path_with_roots;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{ErrorKind, Read, Write},
    path::{Path, PathBuf},
};
use tauri::{Manager, Runtime, Webview};

const ERROR: &str = "项目任务材料不可用或与引用不一致";
const WORKSPACE: &str = ".agent-workspace";
const TEAM: &str = "agent-teams";
const RESULTS: &str = "agent-results";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceReference {
    relative_path: String,
    sha256: String,
    bytes: u64,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub enum WorkspaceRequest {
    Read {},
    Write { data: String },
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(untagged)]
pub enum WorkspaceResult {
    Data(String),
    Created(bool),
}

struct Target<'a> {
    group: &'a str,
    task: &'a str,
    name: &'a str,
    key: &'a str,
}

impl WorkspaceReference {
    fn target(&self) -> Result<Target<'_>, String> {
        let digest = &self.sha256;
        if self.relative_path.len() > 384
            || digest.len() != 64
            || !digest
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err(ERROR.into());
        }
        let mut parts = self.relative_path.split('/');
        let (Some(WORKSPACE), Some(group), Some(task), Some(name), None) = (
            parts.next(),
            parts.next(),
            parts.next(),
            parts.next(),
            parts.next(),
        ) else {
            return Err(ERROR.into());
        };
        if !(1..=160).contains(&task.len())
            || reserved_device_name(task)
            || !task
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
        {
            return Err(ERROR.into());
        }
        let key = name.strip_suffix(&format!("-{digest}.json")).ok_or(ERROR)?;
        let limit = match group {
            TEAM if matches!(
                key,
                "input"
                    | "outline"
                    | "draft"
                    | "review"
                    | "decision"
                    | "revision"
                    | "original"
                    | "reader-verdict"
            ) =>
            {
                1024 * 1024
            }
            RESULTS if valid_id(key, "result") => 2 * 1024 * 1024,
            _ => return Err(ERROR.into()),
        };
        if !(1..=limit).contains(&self.bytes) {
            return Err(ERROR.into());
        }
        Ok(Target {
            group,
            task,
            name,
            key,
        })
    }

    fn matches(&self, data: &str) -> bool {
        data.len() as u64 == self.bytes && format!("{:x}", Sha256::digest(data.as_bytes())) == self.sha256
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TeamDocument {
    version: u8,
    run_id: String,
    kind: String,
    stage_id: Option<String>,
    role_id: Option<String>,
    #[serde(rename = "parentArtifactIds")]
    _parents: Vec<String>,
    text: String,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Binding {
    execution_context: Option<serde_json::Value>,
    project_scope: Option<serde_json::Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ResultDocument {
    version: u8,
    task_id: String,
    project_id: String,
    conversation_id: String,
    id: String,
    tool_id: String,
    text: String,
    result_context: Option<Binding>,
    // 仅供读回旧记录。新结果把上下文放在 resultContext 内。
    execution_context: Option<serde_json::Value>,
    project_scope: Option<serde_json::Value>,
}

impl ResultDocument {
    fn bound_to(self, owner: &str, writing: bool) -> bool {
        let binding = match self.result_context {
            Some(binding) if self.execution_context.is_none() && self.project_scope.is_none() => binding,
            None if !writing => Binding {
                execution_context: self.execution_context,
                project_scope: self.project_scope,
            },
            _ => return false,
        };
        let mut matches = self.project_id == owner;
        for ctx in [binding.execution_context, binding.project_scope]
            .into_iter()
            .flatten()
        {
            if ctx["projectId"] != owner || ctx["schemaVersion"] != 2 || !ctx["modelGeneration"].is_u64() {
                return false;
            }
            let canvas = ctx["canvasId"].as_str();
            let episode = ctx["episodeId"].as_str();
            match ctx["kind"].as_str() {
                Some("project") if canvas.is_none() && episode.is_none() => {}
                Some("episode") if canvas.is_none() && episode.is_some_and(|id| valid_id(id, "e2")) => {}
                Some("canvas")
                    if canvas.is_some_and(|id| valid_id(id, "c2"))
                        && (ctx["episodeId"].is_null() || episode.is_some_and(|id| valid_id(id, "e2"))) => {}
                _ => return false,
            }
            matches |= canvas == Some(self.project_id.as_str()) || episode == Some(self.project_id.as_str());
        }
        matches
    }
}

impl Target<'_> {
    fn validate(&self, owner: &str, data: &str, writing: bool) -> Result<(), String> {
        let valid = if self.group == TEAM {
            let doc: TeamDocument = serde_json::from_str(data).map_err(|_| ERROR)?;
            let reader = doc.role_id.as_deref() == Some("reader");
            let role_ok = if self.key == "reader-verdict" {
                reader
                    && doc
                        .stage_id
                        .as_deref()
                        .and_then(|stage| stage.strip_prefix("reader-"))
                        .is_some_and(|suffix| {
                            (1..=30).contains(&suffix.len())
                                && suffix.as_bytes()[0].is_ascii_alphanumeric()
                                && suffix
                                    .bytes()
                                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
                        })
            } else {
                !reader
            };
            doc.version == 1
                && doc.run_id == self.task
                && doc.kind == self.key
                && role_ok
                && (self.key == "original" || !doc.text.trim().is_empty())
        } else {
            let doc: ResultDocument = serde_json::from_str(data).map_err(|_| ERROR)?;
            doc.version == 1
                && doc.task_id == self.task
                && doc.id == self.key
                && !doc.conversation_id.is_empty()
                && !doc.tool_id.is_empty()
                && !doc.text.is_empty()
                && doc.bound_to(owner, writing)
        };
        if valid {
            Ok(())
        } else {
            Err(ERROR.into())
        }
    }
}

#[cfg(any(
    target_os = "macos",
    all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64"))
))]
mod platform {
    use super::super::{unix_io::same_file, AnchoredDirectory};
    use super::*;
    use std::ffi::OsStr;
    pub(super) fn metadata(file: &File, limit: u64) -> Result<std::fs::Metadata, String> {
        super::super::unix_io::regular_metadata(file, limit)
    }

    pub(super) struct Folder(AnchoredDirectory);

    impl Folder {
        pub(super) fn open(
            root: &Path,
            target: &Target<'_>,
            create: bool,
            check_root: impl FnOnce() -> Result<(), String>,
        ) -> Result<Self, String> {
            let mut dir = AnchoredDirectory::open(root)?;
            check_root()?;
            for name in [WORKSPACE, target.group, target.task] {
                dir = dir.workspace_child(OsStr::new(name), create)?;
            }
            Ok(Self(dir))
        }

        pub(super) fn verify(&self) -> Result<(), String> {
            self.0.verify()
        }

        pub(super) fn file(&self, name: &str) -> std::io::Result<File> {
            self.0.open_file(OsStr::new(name))
        }

        pub(super) fn publish(
            &mut self,
            name: &str,
            temp: &str,
            data: &str,
            check: impl FnOnce() -> Result<(), String>,
        ) -> Result<(), String> {
            let temporary = OsStr::new(temp);
            self.verify()?;
            let mut file = self.0.create_file(temporary).map_err(|_| ERROR)?;
            let owned = |staged: &File| {
                self.file(temp)
                    .is_ok_and(|current| same_file(&current, staged) == Ok(true))
            };
            let result = (|| {
                file.write_all(data.as_bytes())
                    .and_then(|_| file.sync_all())
                    .map_err(|_| ERROR)?;
                check()?;
                self.verify()?;
                if !owned(&file) || metadata(&file, data.len() as u64)?.len() != data.len() as u64 {
                    return Err(ERROR.into());
                }
                self.0.rename_file(temporary, OsStr::new(name), false)?;
                self.0.sync().map_err(|_| ERROR.to_string())
            })();
            if result.is_err() && owned(&file) {
                let _ = self.0.remove_file(temporary);
            }
            result
        }
    }
}

#[cfg(windows)]
mod platform {
    pub(super) use super::super::windows_staging_metadata as metadata;
    use super::super::{directory, lease_directory, rename_windows_media_file};
    use super::*;
    use std::{
        fs::OpenOptions,
        os::windows::{fs::OpenOptionsExt, io::AsRawHandle},
    };
    use windows::Win32::{
        Foundation::HANDLE,
        Storage::FileSystem::{
            FileDispositionInfo, SetFileInformationByHandle, DELETE, FILE_DISPOSITION_INFO,
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_FLAG_WRITE_THROUGH, FILE_GENERIC_READ, FILE_GENERIC_WRITE,
            FILE_SHARE_READ,
        },
    };

    pub(super) struct Folder {
        path: PathBuf,
        leases: Vec<File>,
    }

    impl Folder {
        pub(super) fn open(
            root: &Path,
            target: &Target<'_>,
            create: bool,
            check_root: impl FnOnce() -> Result<(), String>,
        ) -> Result<Self, String> {
            let mut leases = Vec::new();
            for ancestor in root
                .ancestors()
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .filter(|p| !p.as_os_str().is_empty())
            {
                leases.push(lease_directory(ancestor, false)?);
            }
            check_root()?;
            let mut path = root.to_owned();
            for name in [WORKSPACE, target.group, target.task] {
                path.push(name);
                if create {
                    directory(&path)?;
                }
                leases.push(lease_directory(&path, false)?);
            }
            Ok(Self { path, leases })
        }

        pub(super) fn verify(&self) -> Result<(), String> {
            super::super::plain_chain(&self.path)
        }

        pub(super) fn file(&self, name: &str) -> std::io::Result<File> {
            OpenOptions::new()
                .read(true)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
                .share_mode(FILE_SHARE_READ.0)
                .open(self.path.join(name))
        }

        pub(super) fn publish(
            &mut self,
            name: &str,
            temp: &str,
            data: &str,
            check: impl FnOnce() -> Result<(), String>,
        ) -> Result<(), String> {
            let mut file = OpenOptions::new()
                .read(true)
                .write(true)
                .create_new(true)
                .access_mode(FILE_GENERIC_READ.0 | FILE_GENERIC_WRITE.0 | DELETE.0)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0 | FILE_FLAG_WRITE_THROUGH.0)
                .share_mode(0)
                .open(self.path.join(temp))
                .map_err(|_| ERROR)?;
            let mut moved = false;
            let result = (|| {
                file.write_all(data.as_bytes())
                    .and_then(|_| file.sync_all())
                    .map_err(|_| ERROR)?;
                check()?;
                self.verify()?;
                if metadata(&file, data.len() as u64)?.len() != data.len() as u64 {
                    return Err(ERROR.into());
                }
                // 与媒体文件相同，仅在不共享的暂存文件仍固定目录时放开末级目录的写共享。
                let lease = self.leases.last_mut().ok_or(ERROR)?;
                *lease = lease_directory(&self.path, true)?;
                let published = rename_windows_media_file(&file, &self.path.join(name));
                moved = published.is_ok();
                *lease = lease_directory(&self.path, false)?;
                published
            })();
            if !moved {
                // SAFETY: 只操作本次 create_new 的独占句柄，决不按文件名移除占用者。
                let disposition = FILE_DISPOSITION_INFO {
                    DeleteFile: true.into(),
                };
                unsafe {
                    let _ = SetFileInformationByHandle(
                        HANDLE(file.as_raw_handle()),
                        FileDispositionInfo,
                        std::ptr::addr_of!(disposition).cast(),
                        std::mem::size_of_val(&disposition) as u32,
                    );
                }
            }
            result
        }
    }
}

#[cfg(any(
    windows,
    target_os = "macos",
    all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64"))
))]
pub(super) fn execute(
    root: &Path,
    project: &str,
    reference: &WorkspaceReference,
    request: WorkspaceRequest,
    verify: impl Fn(&Path, PathAccess) -> Result<(), String>,
) -> Result<WorkspaceResult, String> {
    if !valid_id(project, "p2") {
        return Err(ERROR.into());
    }
    let target = reference.target()?;
    let (access, data) = match &request {
        WorkspaceRequest::Write { data } => {
            if !reference.matches(data) {
                return Err(ERROR.into());
            }
            target.validate(project, data, true)?;
            (PathAccess::Write, Some(data))
        }
        WorkspaceRequest::Read {} => (PathAccess::Read, None),
    };
    let path = root.join(&reference.relative_path);
    let mut folder = platform::Folder::open(root, &target, data.is_some(), || verify(root, access))?;
    let read = |folder: &platform::Folder| -> Result<Option<String>, String> {
        verify(&path, access)?;
        folder.verify()?;
        let file = match folder.file(target.name) {
            Ok(file) => file,
            Err(error) if error.kind() == ErrorKind::NotFound && data.is_some() => return Ok(None),
            Err(_) => return Err(ERROR.into()),
        };
        let check_length =
            || platform::metadata(&file, reference.bytes).is_ok_and(|m| m.len() == reference.bytes);
        if !check_length() {
            return Err(ERROR.into());
        }
        let mut content = String::new();
        (&file)
            .take(reference.bytes + 1)
            .read_to_string(&mut content)
            .map_err(|_| ERROR)?;
        if !check_length() || !reference.matches(&content) {
            return Err(ERROR.into());
        }
        target.validate(project, &content, false)?;
        folder.verify()?;
        verify(&path, PathAccess::Read)?;
        Ok(Some(content))
    };
    match (data, read(&folder)?) {
        (None, Some(content)) => Ok(WorkspaceResult::Data(content)),
        (Some(data), Some(existing)) if data == &existing => Ok(WorkspaceResult::Created(false)),
        (Some(data), None) => {
            let random = crate::secure_random::random_bytes::<32>().map_err(|_| ERROR)?;
            let temp = format!(".agent-{:x}.pending", Sha256::digest(random));
            folder.publish(target.name, &temp, data, || verify(&path, PathAccess::Write))?;
            if read(&folder)?.as_ref() != Some(data) {
                return Err(ERROR.into());
            }
            Ok(WorkspaceResult::Created(true))
        }
        _ => Err(ERROR.into()),
    }
}

#[tauri::command]
pub async fn access_native_agent_workspace<R: Runtime>(
    webview: Webview<R>,
    project_id: String,
    reference: WorkspaceReference,
    request: WorkspaceRequest,
) -> Result<WorkspaceResult, String> {
    ensure_trusted_caller(&webview).map_err(|_| ERROR)?;
    if webview.label() != "main" || !valid_id(&project_id, "p2") {
        return Err(ERROR.into());
    }
    #[cfg(any(
        windows,
        target_os = "macos",
        all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64"))
    ))]
    {
        let lane = match &request {
            WorkspaceRequest::Read {} => &crate::io_queue::READ,
            WorkspaceRequest::Write { .. } => &crate::io_queue::NATIVE_WRITE,
        };
        lane.run(ERROR, move || {
            let resolve = || {
                media_root(&webview, &project_id, false, false, None)
                    .map(PathBuf::from)
                    .map_err(|_| ERROR.to_owned())
            };
            let root = resolve()?;
            // 只为本次校验提供已绑定目录下的固定根，不修改窗口或通用命令的 fs scope。
            let extra = [root.join(WORKSPACE)];
            execute(&root, &project_id, &reference, request, |path, access| {
                if resolve()? != root {
                    return Err(ERROR.into());
                }
                if path != root
                    && authorize_path_with_roots(
                        webview.app_handle(),
                        path.to_str().ok_or(ERROR)?,
                        access,
                        &extra,
                    )
                    .map_err(|_| ERROR)?
                        != path
                {
                    return Err(ERROR.into());
                }
                Ok(())
            })
            .map_err(|_| ERROR.to_owned())
        })
        .await
    }
    #[cfg(not(any(
        windows,
        target_os = "macos",
        all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64"))
    )))]
    {
        let _ = (reference, request);
        Err(ERROR.into())
    }
}
