//! 画布多智能体本地工作区内存授权、白名单只读代码快照与隔离 Git Worktree 托管。
//!
//! 安全边界：
//! - 仅限本地 `main` 窗口调用（capability + `path_policy::ensure_trusted_caller` 双校验）；
//! - 目录只能通过 Rust 原生文件夹选择器 + 原生二次确认框产生，绝不接受前端传入绝对路径；
//! - 严格复用 `path_policy` 拒绝 `secrets/`、`agent-private`、`plugin-private`、Blender 私有目录、
//!   软链/目录联接、磁盘根目录与系统关键目录；
//! - 授权仅存 Rust 进程内存，切项目吊销或退出应用即自动失效；前端与画布仅见脱敏 `grantId` 与目录简称；
//! - 仅在用户于原生确认框显式批准且目录为 Git 仓库时，才允许向 Claude Code / Codex 暴露独立 worktree 写入目录。

use crate::path_policy::{
    canonicalize_simplified, ensure_trusted_caller, is_link_or_reparse, overlaps_private_app_path,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, VecDeque},
    fs::{self, OpenOptions},
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    time::{SystemTime, UNIX_EPOCH},
};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use tauri::{AppHandle, Manager, Webview};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

const MAX_GRANTS: usize = 16;
const MAX_WORKTREES_PER_GRANT: usize = 8;
const MAX_TREE_ENTRIES: usize = 120;
const MAX_TREE_DEPTH: usize = 4;
const MAX_FILE_READS: usize = 6;
const MAX_SINGLE_FILE_BYTES: usize = 64 * 1024;
const MAX_TOTAL_FILES_BYTES: usize = 128 * 1024;
const MAX_DIFF_BYTES: usize = 24 * 1024;
const WORKTREE_CONTAINER_DIR: &str = ".ai-canvas-worktrees";

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

static ID_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Clone)]
struct WorktreeRecord {
    worktree_id: String,
    branch_name: String,
    path: PathBuf,
    node_id: String,
}

#[derive(Clone)]
struct WorkspaceGrantRecord {
    grant_id: String,
    project_id: String,
    canonical_root: PathBuf,
    display_name: String,
    is_git_repo: bool,
    branch: Option<String>,
    allow_worktree_write: bool,
    worktrees: HashMap<String, WorktreeRecord>,
}

#[derive(Default)]
pub struct CanvasAgentWorkspaceState {
    grants: Mutex<HashMap<String, WorkspaceGrantRecord>>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceWorktreeSummary {
    pub worktree_id: String,
    pub branch_name: String,
    pub node_id: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceGrantSummary {
    pub grant_id: String,
    pub project_id: String,
    pub display_name: String,
    pub is_git_repo: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    pub allow_worktree_write: bool,
    pub worktrees: Vec<WorkspaceWorktreeSummary>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileExcerpt {
    pub relative_path: String,
    pub content: String,
    pub truncated: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSnapshotResult {
    pub display_name: String,
    pub is_git_repo: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    pub tree_lines: Vec<String>,
    pub file_excerpts: Vec<WorkspaceFileExcerpt>,
    pub git_status: String,
    pub git_diff_stat: String,
    pub git_diff_excerpt: String,
    pub changed_file_count: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceSnapshotRequest {
    pub grant_id: String,
    pub project_id: String,
    #[serde(default)]
    pub worktree_id: Option<String>,
    #[serde(default)]
    pub relative_paths: Vec<String>,
    #[serde(default)]
    pub max_tree_entries: Option<usize>,
}

fn ensure_main_caller(webview: &Webview) -> Result<(), String> {
    ensure_trusted_caller(webview).map_err(|_| "WORKSPACE_CALLER_REJECTED")?;
    if webview.label() != "main" {
        return Err("WORKSPACE_CALLER_REJECTED".into());
    }
    Ok(())
}

fn validate_identifier(value: &str, max_len: usize, err: &str) -> Result<String, String> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed.len() > max_len
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err(err.into());
    }
    Ok(trimmed.to_owned())
}

fn generate_opaque_id(prefix: &str) -> String {
    let seq = ID_COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mut hasher = Sha256::new();
    hasher.update(prefix.as_bytes());
    hasher.update(std::process::id().to_le_bytes());
    hasher.update(seq.to_le_bytes());
    hasher.update(nanos.to_le_bytes());
    let digest = hasher.finalize();
    let hex: String = digest[..8].iter().map(|b| format!("{b:02x}")).collect();
    format!("{prefix}-{hex}")
}

fn is_forbidden_system_or_root_dir(canonical: &Path) -> bool {
    if canonical.parent().is_none() {
        return true;
    }
    let normalized = canonical.to_string_lossy().replace('\\', "/");
    let lower = normalized.to_ascii_lowercase();

    // 拒绝常见用户主目录根与系统目录
    if let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) {
        if let Ok(canon_home) = canonicalize_simplified(Path::new(&home)) {
            if canon_home == canonical {
                return true;
            }
        }
    }

    #[cfg(windows)]
    {
        let stripped = lower.trim_end_matches('/');
        if stripped.len() <= 3 && stripped.ends_with(':') {
            return true;
        }
        for forbidden in [
            "/windows",
            "/program files",
            "/program files (x86)",
            "/programdata",
            "/system volume information",
        ] {
            if stripped.ends_with(forbidden)
                || stripped.contains(&format!("{forbidden}/"))
            {
                return true;
            }
        }
    }

    #[cfg(not(windows))]
    {
        let stripped = lower.trim_end_matches('/');
        for forbidden in [
            "/system", "/library", "/usr", "/etc", "/bin", "/sbin", "/var", "/proc", "/sys", "/dev",
        ] {
            if stripped == forbidden || stripped.starts_with(&format!("{forbidden}/")) {
                return true;
            }
        }
    }

    false
}

fn validate_plain_directory_chain(path: &Path) -> Result<(), String> {
    if !path.is_absolute()
        || path
            .components()
            .any(|part| matches!(part, Component::ParentDir))
    {
        return Err("WORKSPACE_PATH_INVALID".into());
    }
    for ancestor in path.ancestors() {
        let meta = fs::symlink_metadata(ancestor).map_err(|_| "WORKSPACE_PATH_UNAVAILABLE")?;
        if !meta.is_dir() || is_link_or_reparse(&meta) {
            return Err("WORKSPACE_SYMLINK_REJECTED".into());
        }
    }
    Ok(())
}

fn validate_workspace_root(app: &AppHandle, raw: &Path) -> Result<PathBuf, String> {
    validate_plain_directory_chain(raw)?;
    let canonical = canonicalize_simplified(raw).map_err(|_| "WORKSPACE_PATH_UNAVAILABLE")?;
    if overlaps_private_app_path(app, &canonical) {
        return Err("WORKSPACE_PRIVATE_DIR_REJECTED".into());
    }
    if is_forbidden_system_or_root_dir(&canonical) {
        return Err("WORKSPACE_SYSTEM_DIR_REJECTED".into());
    }
    Ok(canonical)
}

fn run_git_command(cwd: &Path, args: &[&str]) -> Result<String, String> {
    let mut cmd = Command::new("git");
    cmd.args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let output = cmd.output().map_err(|_| "WORKSPACE_GIT_UNAVAILABLE")?;
    if !output.status.success() {
        return Err("WORKSPACE_GIT_FAILED".into());
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn detect_git_repo(root: &Path) -> (bool, Option<String>) {
    let is_repo = run_git_command(root, &["rev-parse", "--is-inside-work-tree"])
        .map(|s| s.trim() == "true")
        .unwrap_or(false);
    if !is_repo {
        return (false, None);
    }
    let branch = run_git_command(root, &["rev-parse", "--abbrev-ref", "HEAD"])
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    (true, branch)
}

fn ensure_worktree_excluded_in_git(repo_root: &Path) {
    let Ok(git_dir_raw) = run_git_command(repo_root, &["rev-parse", "--git-common-dir"]) else {
        return;
    };
    let git_dir_trimmed = git_dir_raw.trim();
    if git_dir_trimmed.is_empty() {
        return;
    }
    let git_dir = {
        let p = PathBuf::from(git_dir_trimmed);
        if p.is_absolute() {
            p
        } else {
            repo_root.join(p)
        }
    };
    let info_dir = git_dir.join("info");
    if fs::create_dir_all(&info_dir).is_err() {
        return;
    }
    let exclude_path = info_dir.join("exclude");
    let pattern = format!("{WORKTREE_CONTAINER_DIR}/");
    let existing = fs::read_to_string(&exclude_path).unwrap_or_default();
    if existing.lines().any(|line| line.trim() == pattern) {
        return;
    }
    if let Ok(mut file) = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&exclude_path)
    {
        let prefix = if existing.is_empty() || existing.ends_with('\n') {
            ""
        } else {
            "\n"
        };
        let _ = writeln!(file, "{prefix}{pattern}");
    }
}

fn is_skipped_dir_name(name: &str) -> bool {
    matches!(
        name,
        ".git"
            | ".hg"
            | ".svn"
            | WORKTREE_CONTAINER_DIR
            | "node_modules"
            | "target"
            | "dist"
            | "build"
            | ".next"
            | ".nuxt"
            | ".cache"
            | "__pycache__"
            | ".venv"
            | "venv"
            | "vendor"
    )
}

fn is_sensitive_file_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if lower == ".env" || lower.starts_with(".env.") {
        return true;
    }
    if lower.ends_with(".pem")
        || lower.ends_with(".key")
        || lower.ends_with(".p12")
        || lower.ends_with(".pfx")
        || lower.ends_with(".kdbx")
        || lower.ends_with(".keystore")
    {
        return true;
    }
    if lower.starts_with("id_rsa")
        || lower.starts_with("id_ed25519")
        || lower.contains("secret")
        || lower.contains("credential")
        || lower.contains("token") && lower.ends_with(".json")
    {
        return true;
    }
    false
}

fn collect_bounded_tree(root: &Path, max_entries: usize) -> Vec<String> {
    let cap = max_entries.clamp(10, MAX_TREE_ENTRIES);
    let mut lines = Vec::new();
    let mut queue: VecDeque<(PathBuf, String, usize)> = VecDeque::new();
    queue.push_back((root.to_path_buf(), String::new(), 0));

    while let Some((dir, rel_prefix, depth)) = queue.pop_front() {
        if lines.len() >= cap {
            break;
        }
        let Ok(read_dir) = fs::read_dir(&dir) else {
            continue;
        };
        let mut entries: Vec<(String, PathBuf, bool)> = Vec::new();
        for item in read_dir.flatten() {
            let name = item.file_name().to_string_lossy().into_owned();
            if name.is_empty() {
                continue;
            }
            let path = item.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if is_link_or_reparse(&meta) {
                continue;
            }
            if meta.is_dir() {
                if is_skipped_dir_name(&name) {
                    continue;
                }
                entries.push((name, path, true));
            } else if meta.is_file() {
                if is_sensitive_file_name(&name) {
                    continue;
                }
                entries.push((name, path, false));
            }
        }
        entries.sort_by(|a, b| b.2.cmp(&a.2).then_with(|| a.0.cmp(&b.0)));

        for (name, path, is_dir) in entries {
            if lines.len() >= cap {
                break;
            }
            let rel = if rel_prefix.is_empty() {
                name.clone()
            } else {
                format!("{rel_prefix}/{name}")
            };
            if is_dir {
                lines.push(format!("{rel}/"));
                if depth + 1 < MAX_TREE_DEPTH {
                    queue.push_back((path, rel, depth + 1));
                }
            } else {
                lines.push(rel);
            }
        }
    }
    lines
}

fn read_safe_relative_file(
    root: &Path,
    relative_path: &str,
    remaining_budget: usize,
) -> Option<WorkspaceFileExcerpt> {
    let trimmed = relative_path.trim().replace('\\', "/");
    if trimmed.is_empty() || trimmed.len() > 260 || trimmed.starts_with('/') {
        return None;
    }
    let rel = Path::new(&trimmed);
    for component in rel.components() {
        match component {
            Component::Normal(seg) => {
                let s = seg.to_string_lossy();
                if is_skipped_dir_name(&s) || is_sensitive_file_name(&s) {
                    return None;
                }
            }
            _ => return None,
        }
    }

    let joined = root.join(rel);
    let mut cursor = joined.as_path();
    while cursor != root {
        let meta = fs::symlink_metadata(cursor).ok()?;
        if is_link_or_reparse(&meta) {
            return None;
        }
        cursor = cursor.parent()?;
    }
    let canonical = canonicalize_simplified(&joined).ok()?;
    if !canonical.starts_with(root) {
        return None;
    }
    let meta = fs::symlink_metadata(&canonical).ok()?;
    if !meta.is_file() || is_link_or_reparse(&meta) {
        return None;
    }

    let read_limit = MAX_SINGLE_FILE_BYTES.min(remaining_budget);
    if read_limit == 0 {
        return None;
    }
    let mut file = fs::File::open(&canonical).ok()?;
    let mut buf = vec![0_u8; read_limit + 1];
    let n = file.read(&mut buf).ok()?;
    buf.truncate(n);
    // 跳过二进制文件
    if buf.iter().take(4096).any(|&b| b == 0) {
        return None;
    }
    let truncated = buf.len() > read_limit;
    if truncated {
        buf.truncate(read_limit);
    }
    let content = String::from_utf8_lossy(&buf).into_owned();
    Some(WorkspaceFileExcerpt {
        relative_path: trimmed,
        content,
        truncated,
    })
}

fn truncate_utf8_bytes(input: &str, max_bytes: usize) -> String {
    if input.len() <= max_bytes {
        return input.to_owned();
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n…[已按 {} KiB 上限截断]", &input[..end], max_bytes / 1024)
}

fn grant_to_summary(record: &WorkspaceGrantRecord) -> WorkspaceGrantSummary {
    let mut worktrees: Vec<WorkspaceWorktreeSummary> = record
        .worktrees
        .values()
        .map(|wt| WorkspaceWorktreeSummary {
            worktree_id: wt.worktree_id.clone(),
            branch_name: wt.branch_name.clone(),
            node_id: wt.node_id.clone(),
        })
        .collect();
    worktrees.sort_by(|a, b| a.worktree_id.cmp(&b.worktree_id));
    WorkspaceGrantSummary {
        grant_id: record.grant_id.clone(),
        project_id: record.project_id.clone(),
        display_name: record.display_name.clone(),
        is_git_repo: record.is_git_repo,
        branch: record.branch.clone(),
        allow_worktree_write: record.allow_worktree_write,
        worktrees,
    }
}

fn remove_worktree_on_disk(repo_root: &Path, wt: &WorktreeRecord) {
    let container = repo_root.join(WORKTREE_CONTAINER_DIR);
    if !wt.path.starts_with(&container) {
        return;
    }
    if let Some(path_str) = wt.path.to_str() {
        let _ = run_git_command(repo_root, &["worktree", "remove", "--force", path_str]);
    }
    // 仅删除未合并差异为空的临时分支，避免丢弃用户手动提交
    let _ = run_git_command(repo_root, &["branch", "-d", &wt.branch_name]);
}

/// 供 `external_agent_runtime`（Claude Code）与 `codex_runtime`（Codex）在隔离 worktree 写入前复核授权。
/// 绝不接受未经原生二次确认的授权，也绝不返回主工作区根目录进行写入。
pub(crate) fn resolve_authorized_worktree_for_write(
    app: &AppHandle,
    grant_id: &str,
    worktree_id: &str,
    project_id: &str,
) -> Result<PathBuf, String> {
    let state = app.state::<CanvasAgentWorkspaceState>();
    let (canonical_root, wt_path) = {
        let grants = state
            .grants
            .lock()
            .map_err(|_| "WORKSPACE_STATE_UNAVAILABLE")?;
        let record = grants.get(grant_id).ok_or("WORKSPACE_GRANT_NOT_FOUND")?;
        if record.project_id != project_id {
            return Err("WORKSPACE_GRANT_PROJECT_MISMATCH".into());
        }
        if !record.allow_worktree_write || !record.is_git_repo {
            return Err("WORKSPACE_WRITE_NOT_AUTHORIZED".into());
        }
        let wt = record
            .worktrees
            .get(worktree_id)
            .ok_or("WORKSPACE_WORKTREE_NOT_FOUND")?;
        (record.canonical_root.clone(), wt.path.clone())
    };

    // 每次执行前复核物理目录与 path_policy（防 TOCTOU 替换软链）
    let verified_root = validate_workspace_root(app, &canonical_root)?;
    let container = verified_root.join(WORKTREE_CONTAINER_DIR);
    validate_plain_directory_chain(&wt_path)?;
    let verified_wt = canonicalize_simplified(&wt_path).map_err(|_| "WORKSPACE_WORKTREE_INVALID")?;
    if !verified_wt.starts_with(&container) || overlaps_private_app_path(app, &verified_wt) {
        return Err("WORKSPACE_WORKTREE_INVALID".into());
    }
    Ok(verified_wt)
}

#[tauri::command]
pub async fn canvas_agent_workspace_grant(
    app: AppHandle,
    webview: Webview,
    project_id: String,
    allow_worktree_write: Option<bool>,
) -> Result<Option<WorkspaceGrantSummary>, String> {
    ensure_main_caller(&webview)?;
    let project_id = validate_identifier(&project_id, 128, "WORKSPACE_PROJECT_INVALID")?;
    let want_write = allow_worktree_write.unwrap_or(false);

    let main_window = app
        .get_webview_window("main")
        .ok_or("WORKSPACE_WINDOW_UNAVAILABLE")?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_parent(&main_window)
        .set_title("选择画布智能体本地工作区目录")
        .pick_folder(move |selected| {
            let _ = tx.send(selected);
        });
    let Some(selected) = rx.await.map_err(|_| "WORKSPACE_PICK_CANCELLED")? else {
        return Ok(None);
    };
    ensure_main_caller(&webview)?;
    let raw_path = selected
        .into_path()
        .map_err(|_| "WORKSPACE_PATH_INVALID")?;

    tauri::async_runtime::spawn_blocking(move || {
        let canonical = validate_workspace_root(&app, &raw_path)?;
        let display_name = canonical
            .file_name()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("workspace")
            .to_owned();
        let (is_git_repo, branch) = detect_git_repo(&canonical);
        let effective_write = want_write && is_git_repo;

        let (title, message, confirm_label, kind) = if effective_write {
            let branch_label = branch.as_deref().unwrap_or("HEAD");
            (
                "确认授权隔离 Worktree 写入？",
                format!(
                    "已选择目录：「{display_name}」（Git 分支：{branch_label}）\n\n确认后，本会话仅允许已登记的 Claude Code / Codex 在独立 Git Worktree 分支目录内读写代码文件（禁止 Shell 命令与外部网络，主分支不会被直接改动）。\n\n授权仅保存在本次运行内存中，切换项目或关闭软件后自动失效。"
                ),
                "确认授权（隔离 Worktree）",
                MessageDialogKind::Warning,
            )
        } else {
            let git_note = if is_git_repo {
                format!("（Git 分支：{}）", branch.as_deref().unwrap_or("HEAD"))
            } else if want_write {
                "（未检测到 Git 仓库，已自动降级为只读分析模式）".to_owned()
            } else {
                "（非 Git 目录）".to_owned()
            };
            (
                "确认只读授权本地工作区？",
                format!(
                    "已选择目录：「{display_name}」{git_note}\n\n画布智能体将仅以只读方式读取脱敏目录树、指定源码摘录及 Git 变更摘要（自动过滤 .env 与密钥文件），不会修改任何本地文件。\n\n授权仅保存在本次运行内存中，切换项目或关闭软件后自动失效。"
                ),
                "确认只读授权",
                MessageDialogKind::Info,
            )
        };

        let approved = app
            .dialog()
            .message(message)
            .title(title)
            .kind(kind)
            .buttons(MessageDialogButtons::OkCancelCustom(
                confirm_label.into(),
                "取消".into(),
            ))
            .blocking_show();
        if !approved {
            return Ok(None);
        }

        let grant_id = generate_opaque_id("cws");
        let record = WorkspaceGrantRecord {
            grant_id: grant_id.clone(),
            project_id,
            canonical_root: canonical,
            display_name,
            is_git_repo,
            branch,
            allow_worktree_write: effective_write,
            worktrees: HashMap::new(),
        };
        let summary = grant_to_summary(&record);

        let state = app.state::<CanvasAgentWorkspaceState>();
        let mut grants = state
            .grants
            .lock()
            .map_err(|_| "WORKSPACE_STATE_UNAVAILABLE")?;
        if grants.len() >= MAX_GRANTS {
            return Err("WORKSPACE_GRANT_LIMIT".into());
        }
        grants.insert(grant_id, record);
        Ok(Some(summary))
    })
    .await
    .map_err(|_| "WORKSPACE_GRANT_FAILED".to_string())?
}

#[tauri::command]
pub async fn canvas_agent_workspace_revoke(
    app: AppHandle,
    webview: Webview,
    grant_id: String,
    project_id: Option<String>,
) -> Result<bool, String> {
    ensure_main_caller(&webview)?;
    let grant_id = validate_identifier(&grant_id, 96, "WORKSPACE_GRANT_INVALID")?;

    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<CanvasAgentWorkspaceState>();
        let removed = {
            let mut grants = state
                .grants
                .lock()
                .map_err(|_| "WORKSPACE_STATE_UNAVAILABLE")?;
            if let Some(expected_project) = project_id.as_deref() {
                if grants
                    .get(&grant_id)
                    .is_some_and(|record| record.project_id != expected_project)
                {
                    return Err("WORKSPACE_GRANT_PROJECT_MISMATCH".into());
                }
            }
            grants.remove(&grant_id)
        };
        if let Some(record) = removed {
            if record.is_git_repo {
                for wt in record.worktrees.values() {
                    remove_worktree_on_disk(&record.canonical_root, wt);
                }
            }
            return Ok(true);
        }
        Ok(false)
    })
    .await
    .map_err(|_| "WORKSPACE_REVOKE_FAILED".to_string())?
}

#[tauri::command]
pub async fn canvas_agent_workspace_worktree_prepare(
    app: AppHandle,
    webview: Webview,
    grant_id: String,
    project_id: String,
    node_id: String,
) -> Result<WorkspaceWorktreeSummary, String> {
    ensure_main_caller(&webview)?;
    let grant_id = validate_identifier(&grant_id, 96, "WORKSPACE_GRANT_INVALID")?;
    let project_id = validate_identifier(&project_id, 128, "WORKSPACE_PROJECT_INVALID")?;
    let node_id = validate_identifier(&node_id, 96, "WORKSPACE_NODE_INVALID")?;

    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<CanvasAgentWorkspaceState>();
        let canonical_root = {
            let grants = state
                .grants
                .lock()
                .map_err(|_| "WORKSPACE_STATE_UNAVAILABLE")?;
            let record = grants.get(&grant_id).ok_or("WORKSPACE_GRANT_NOT_FOUND")?;
            if record.project_id != project_id {
                return Err("WORKSPACE_GRANT_PROJECT_MISMATCH".into());
            }
            if !record.is_git_repo {
                return Err("WORKSPACE_GIT_REQUIRED".into());
            }
            if let Some(existing) = record.worktrees.values().find(|wt| wt.node_id == node_id) {
                if existing.path.is_dir() {
                    return Ok(WorkspaceWorktreeSummary {
                        worktree_id: existing.worktree_id.clone(),
                        branch_name: existing.branch_name.clone(),
                        node_id: existing.node_id.clone(),
                    });
                }
            }
            if record.worktrees.len() >= MAX_WORKTREES_PER_GRANT {
                return Err("WORKSPACE_WORKTREE_LIMIT".into());
            }
            record.canonical_root.clone()
        };

        let verified_root = validate_workspace_root(&app, &canonical_root)?;
        ensure_worktree_excluded_in_git(&verified_root);
        let container = verified_root.join(WORKTREE_CONTAINER_DIR);
        fs::create_dir_all(&container).map_err(|_| "WORKSPACE_WORKTREE_CREATE_FAILED")?;
        validate_plain_directory_chain(&container)?;

        let worktree_id = generate_opaque_id("wt");
        let short_suffix = worktree_id.trim_start_matches("wt-");
        let branch_name = format!("ai-canvas/agent-{short_suffix}");
        let wt_path = container.join(&worktree_id);
        let wt_path_str = wt_path
            .to_str()
            .ok_or("WORKSPACE_WORKTREE_CREATE_FAILED")?;

        run_git_command(
            &verified_root,
            &["worktree", "add", "-b", &branch_name, wt_path_str, "HEAD"],
        )
        .map_err(|_| "WORKSPACE_WORKTREE_CREATE_FAILED")?;

        let canonical_wt =
            canonicalize_simplified(&wt_path).map_err(|_| "WORKSPACE_WORKTREE_CREATE_FAILED")?;
        let record = WorktreeRecord {
            worktree_id: worktree_id.clone(),
            branch_name: branch_name.clone(),
            path: canonical_wt,
            node_id: node_id.clone(),
        };

        let mut grants = state
            .grants
            .lock()
            .map_err(|_| "WORKSPACE_STATE_UNAVAILABLE")?;
        let grant = grants.get_mut(&grant_id).ok_or("WORKSPACE_GRANT_NOT_FOUND")?;
        grant.worktrees.insert(worktree_id.clone(), record);

        Ok(WorkspaceWorktreeSummary {
            worktree_id,
            branch_name,
            node_id,
        })
    })
    .await
    .map_err(|_| "WORKSPACE_WORKTREE_CREATE_FAILED".to_string())?
}

#[tauri::command]
pub async fn canvas_agent_workspace_worktree_cleanup(
    app: AppHandle,
    webview: Webview,
    grant_id: String,
    project_id: String,
    worktree_id: String,
) -> Result<bool, String> {
    ensure_main_caller(&webview)?;
    let grant_id = validate_identifier(&grant_id, 96, "WORKSPACE_GRANT_INVALID")?;
    let project_id = validate_identifier(&project_id, 128, "WORKSPACE_PROJECT_INVALID")?;
    let worktree_id = validate_identifier(&worktree_id, 96, "WORKSPACE_WORKTREE_INVALID")?;

    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<CanvasAgentWorkspaceState>();
        let removed = {
            let mut grants = state
                .grants
                .lock()
                .map_err(|_| "WORKSPACE_STATE_UNAVAILABLE")?;
            let record = grants.get_mut(&grant_id).ok_or("WORKSPACE_GRANT_NOT_FOUND")?;
            if record.project_id != project_id {
                return Err("WORKSPACE_GRANT_PROJECT_MISMATCH".into());
            }
            record
                .worktrees
                .remove(&worktree_id)
                .map(|wt| (record.canonical_root.clone(), wt))
        };
        if let Some((repo_root, wt)) = removed {
            remove_worktree_on_disk(&repo_root, &wt);
            return Ok(true);
        }
        Ok(false)
    })
    .await
    .map_err(|_| "WORKSPACE_WORKTREE_CLEANUP_FAILED".to_string())?
}

#[tauri::command]
pub async fn canvas_agent_workspace_snapshot(
    app: AppHandle,
    webview: Webview,
    request: WorkspaceSnapshotRequest,
) -> Result<WorkspaceSnapshotResult, String> {
    ensure_main_caller(&webview)?;
    let grant_id = validate_identifier(&request.grant_id, 96, "WORKSPACE_GRANT_INVALID")?;
    let project_id = validate_identifier(&request.project_id, 128, "WORKSPACE_PROJECT_INVALID")?;

    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<CanvasAgentWorkspaceState>();
        let (canonical_root, target_dir, display_name, is_git_repo, fallback_branch) = {
            let grants = state
                .grants
                .lock()
                .map_err(|_| "WORKSPACE_STATE_UNAVAILABLE")?;
            let record = grants.get(&grant_id).ok_or("WORKSPACE_GRANT_NOT_FOUND")?;
            if record.project_id != project_id {
                return Err("WORKSPACE_GRANT_PROJECT_MISMATCH".into());
            }
            let (dir, branch) = if let Some(wt_id) = request.worktree_id.as_deref() {
                let wt = record
                    .worktrees
                    .get(wt_id)
                    .ok_or("WORKSPACE_WORKTREE_NOT_FOUND")?;
                (wt.path.clone(), Some(wt.branch_name.clone()))
            } else {
                (record.canonical_root.clone(), record.branch.clone())
            };
            (
                record.canonical_root.clone(),
                dir,
                record.display_name.clone(),
                record.is_git_repo,
                branch,
            )
        };

        let verified_root = validate_workspace_root(&app, &canonical_root)?;
        validate_plain_directory_chain(&target_dir)?;
        let verified_target =
            canonicalize_simplified(&target_dir).map_err(|_| "WORKSPACE_PATH_UNAVAILABLE")?;
        if verified_target != verified_root
            && !verified_target.starts_with(verified_root.join(WORKTREE_CONTAINER_DIR))
        {
            return Err("WORKSPACE_PATH_INVALID".into());
        }

        let tree_lines = collect_bounded_tree(
            &verified_target,
            request.max_tree_entries.unwrap_or(80),
        );

        let mut remaining = MAX_TOTAL_FILES_BYTES;
        let mut file_excerpts = Vec::new();
        for rel_path in request.relative_paths.iter().take(MAX_FILE_READS) {
            if remaining == 0 {
                break;
            }
            if let Some(excerpt) = read_safe_relative_file(&verified_target, rel_path, remaining) {
                remaining = remaining.saturating_sub(excerpt.content.len());
                file_excerpts.push(excerpt);
            }
        }

        let (branch, git_status, git_diff_stat, git_diff_excerpt, changed_file_count) =
            if is_git_repo {
                let (_, live_branch) = detect_git_repo(&verified_target);
                let status_raw =
                    run_git_command(&verified_target, &["status", "--short", "--untracked-files=normal"])
                        .unwrap_or_default();
                let changed_count = status_raw
                    .lines()
                    .filter(|line| !line.trim().is_empty())
                    .count();
                let diff_stat =
                    run_git_command(&verified_target, &["diff", "--stat"]).unwrap_or_default();
                let diff_raw = run_git_command(&verified_target, &["diff"]).unwrap_or_default();
                (
                    live_branch.or(fallback_branch),
                    truncate_utf8_bytes(status_raw.trim(), 6 * 1024),
                    truncate_utf8_bytes(diff_stat.trim(), 4 * 1024),
                    truncate_utf8_bytes(diff_raw.trim(), MAX_DIFF_BYTES),
                    changed_count,
                )
            } else {
                (None, String::new(), String::new(), String::new(), 0)
            };

        Ok(WorkspaceSnapshotResult {
            display_name,
            is_git_repo,
            branch,
            tree_lines,
            file_excerpts,
            git_status,
            git_diff_stat,
            git_diff_excerpt,
            changed_file_count,
        })
    })
    .await
    .map_err(|_| "WORKSPACE_SNAPSHOT_FAILED".to_string())?
}

pub fn shutdown(app: &AppHandle) {
    if let Ok(mut grants) = app.state::<CanvasAgentWorkspaceState>().grants.lock() {
        grants.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filters_sensitive_files_and_skipped_dirs() {
        assert!(is_sensitive_file_name(".env"));
        assert!(is_sensitive_file_name(".env.local"));
        assert!(is_sensitive_file_name("server.pem"));
        assert!(is_sensitive_file_name("private.key"));
        assert!(is_sensitive_file_name("id_rsa"));
        assert!(is_sensitive_file_name("app_secrets.json"));
        assert!(!is_sensitive_file_name("README.md"));
        assert!(!is_sensitive_file_name("AgentNode.tsx"));

        assert!(is_skipped_dir_name(".git"));
        assert!(is_skipped_dir_name("node_modules"));
        assert!(is_skipped_dir_name(WORKTREE_CONTAINER_DIR));
        assert!(!is_skipped_dir_name("src"));
    }

    #[test]
    fn rejects_traversal_and_sensitive_relative_reads() {
        let dir = std::env::temp_dir().join(format!(
            "ai-canvas-ws-test-{}",
            generate_opaque_id("t")
        ));
        let _ = fs::create_dir_all(dir.join("src"));
        let _ = fs::write(dir.join("src/main.ts"), "export const ok = true;\n");
        let _ = fs::write(dir.join(".env"), "API_KEY=secret\n");
        let canonical = canonicalize_simplified(&dir).unwrap();

        assert!(read_safe_relative_file(&canonical, "../outside.txt", 4096).is_none());
        assert!(read_safe_relative_file(&canonical, ".env", 4096).is_none());
        assert!(read_safe_relative_file(&canonical, "/etc/passwd", 4096).is_none());
        let ok = read_safe_relative_file(&canonical, "src/main.ts", 4096).unwrap();
        assert_eq!(ok.relative_path, "src/main.ts");
        assert!(ok.content.contains("export const ok = true;"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn truncates_utf8_safely_on_char_boundary() {
        let text = "中文测试内容abc".repeat(20);
        let out = truncate_utf8_bytes(&text, 31);
        assert!(out.contains("截断"));
        assert!(out.is_char_boundary(out.len()));
    }
}
