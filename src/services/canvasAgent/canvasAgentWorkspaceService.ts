/**
 * canvasAgentWorkspaceService — 画布多 Agent 本地工作区内存授权、快照摘录与隔离 Git Worktree 托管服务。
 *
 * 所有 grantId、worktreeId 与 diff 快照仅驻留前端内存并与当前 projectId 绑定，
 * 绝不写入画布节点持久化数据、IndexedDB 或聊天日志；切换项目或重启后自动失效。
 */
import { invoke } from '@tauri-apps/api/core';
import { isTauriEnv } from '../fs/core';
import type { TeamExecutionTarget } from '../../types/agentTeam';
import {
  CLAUDE_CODE_EXTERNAL_PROVIDER_ID,
  CODEX_EXTERNAL_PROVIDER_ID,
} from '../../types/externalAgent';

export interface WorkspaceWorktreeSummary {
  worktreeId: string;
  branchName: string;
  nodeId: string;
}

export interface WorkspaceGrantSummary {
  grantId: string;
  projectId: string;
  displayName: string;
  isGitRepo: boolean;
  branch?: string;
  allowWorktreeWrite: boolean;
  worktrees: WorkspaceWorktreeSummary[];
}

export interface WorkspaceFileExcerpt {
  relativePath: string;
  content: string;
  truncated: boolean;
}

export interface WorkspaceSnapshotResult {
  displayName: string;
  isGitRepo: boolean;
  branch?: string;
  treeLines: string[];
  fileExcerpts: WorkspaceFileExcerpt[];
  gitStatus: string;
  gitDiffStat: string;
  gitDiffExcerpt: string;
  changedFileCount: number;
}

export interface CanvasAgentWorkspaceStateSnapshot {
  grantsByProject: Readonly<Record<string, WorkspaceGrantSummary>>;
  worktreesByNode: Readonly<Record<string, WorkspaceWorktreeSummary & { grantId: string; projectId: string }>>;
  lastSnapshotByNode: Readonly<Record<string, WorkspaceSnapshotResult>>;
}

const listeners = new Set<() => void>();
let grantsByProject: Record<string, WorkspaceGrantSummary> = {};
let worktreesByNode: Record<string, WorkspaceWorktreeSummary & { grantId: string; projectId: string }> = {};
let lastSnapshotByNode: Record<string, WorkspaceSnapshotResult> = {};
let snapshot: CanvasAgentWorkspaceStateSnapshot = {
  grantsByProject,
  worktreesByNode,
  lastSnapshotByNode,
};

function notify() {
  snapshot = {
    grantsByProject: { ...grantsByProject },
    worktreesByNode: { ...worktreesByNode },
    lastSnapshotByNode: { ...lastSnapshotByNode },
  };
  for (const listener of listeners) listener();
}

export function subscribeCanvasAgentWorkspaces(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getCanvasAgentWorkspaceSnapshot(): CanvasAgentWorkspaceStateSnapshot {
  return snapshot;
}

export function getActiveCanvasAgentWorkspaceGrant(projectId: string | null | undefined): WorkspaceGrantSummary | undefined {
  if (!projectId) return undefined;
  return grantsByProject[projectId];
}

export function getCanvasAgentNodeWorktree(nodeId: string): (WorkspaceWorktreeSummary & { grantId: string; projectId: string }) | undefined {
  return worktreesByNode[nodeId];
}

/** 仅 Claude Code 与 Codex App Server 在阶段 3 支持隔离 Git Worktree 内的受控文件编辑。 */
export function supportsIsolatedWorktreeWrite(target?: TeamExecutionTarget): boolean {
  return target?.kind === 'external-agent'
    && (target.providerId === CLAUDE_CODE_EXTERNAL_PROVIDER_ID || target.providerId === CODEX_EXTERNAL_PROVIDER_ID);
}

function assertDesktop(): void {
  if (!isTauriEnv()) {
    throw new Error('本地工作区协作与 Git Worktree 隔离仅在 Tauri 桌面版可用');
  }
}

function mapWorkspaceError(error: unknown, fallback: string): Error {
  const code = typeof error === 'string' ? error : error instanceof Error ? error.message : '';
  switch (code) {
    case 'WORKSPACE_PRIVATE_DIR_REJECTED':
      return new Error('所选目录与应用私有安全目录重叠，已拒绝授权', { cause: error });
    case 'WORKSPACE_SYSTEM_DIR_REJECTED':
      return new Error('不允许授权磁盘根目录、用户主目录根或系统目录，请选择具体项目文件夹', { cause: error });
    case 'WORKSPACE_SYMLINK_REJECTED':
      return new Error('所选目录或其父路径包含符号链接或目录联接，已拒绝授权', { cause: error });
    case 'WORKSPACE_GIT_REQUIRED':
      return new Error('隔离 Worktree 模式需要所选目录为有效 Git 仓库', { cause: error });
    case 'WORKSPACE_GIT_UNAVAILABLE':
      return new Error('未检测到本机 git 命令，无法创建或读取 Git Worktree', { cause: error });
    case 'WORKSPACE_GRANT_NOT_FOUND':
    case 'WORKSPACE_GRANT_PROJECT_MISMATCH':
      return new Error('本地工作区授权已失效，请重新选择工作区目录', { cause: error });
    case 'WORKSPACE_WRITE_NOT_AUTHORIZED':
      return new Error('当前授权为只读模式，未开启隔离 Worktree 写入权限', { cause: error });
    case 'WORKSPACE_WORKTREE_LIMIT':
      return new Error('当前工作区活动 Worktree 数量已达上限（8 个），请先清理闲置分支', { cause: error });
    default:
      return new Error(fallback, { cause: error });
  }
}

/** 经 Rust 原生文件夹选择器与二次确认框授权当前项目的本地工作区。 */
export async function grantCanvasAgentWorkspace(
  projectId: string,
  allowWorktreeWrite = false,
): Promise<WorkspaceGrantSummary | null> {
  assertDesktop();
  // 若该项目已有旧授权，先在成功后吊销旧授权
  const previous = grantsByProject[projectId];
  let created: WorkspaceGrantSummary | null;
  try {
    created = await invoke<WorkspaceGrantSummary | null>('canvas_agent_workspace_grant', {
      projectId,
      allowWorktreeWrite,
    });
  } catch (error) {
    throw mapWorkspaceError(error, '授权本地工作区失败');
  }
  if (!created) return null;

  if (previous && previous.grantId !== created.grantId) {
    void invoke('canvas_agent_workspace_revoke', {
      grantId: previous.grantId,
      projectId,
    }).catch(() => undefined);
    // 清理旧授权下的节点绑定
    const nextWts = { ...worktreesByNode };
    for (const [nid, entry] of Object.entries(nextWts)) {
      if (entry.grantId === previous.grantId) delete nextWts[nid];
    }
    worktreesByNode = nextWts;
  }

  grantsByProject = { ...grantsByProject, [projectId]: created };
  notify();
  return created;
}

/** 吊销项目当前内存工作区授权并回收托管 worktree。 */
export async function revokeCanvasAgentWorkspace(projectId: string): Promise<boolean> {
  const existing = grantsByProject[projectId];
  if (!existing) return false;

  const nextGrants = { ...grantsByProject };
  delete nextGrants[projectId];
  grantsByProject = nextGrants;

  const nextWts = { ...worktreesByNode };
  const nextSnaps = { ...lastSnapshotByNode };
  for (const [nid, entry] of Object.entries(nextWts)) {
    if (entry.projectId === projectId || entry.grantId === existing.grantId) {
      delete nextWts[nid];
      delete nextSnaps[nid];
    }
  }
  worktreesByNode = nextWts;
  lastSnapshotByNode = nextSnaps;
  notify();

  if (!isTauriEnv()) return true;
  try {
    return await invoke<boolean>('canvas_agent_workspace_revoke', {
      grantId: existing.grantId,
      projectId,
    });
  } catch {
    return false;
  }
}

export async function prepareCanvasAgentNodeWorktree(
  projectId: string,
  nodeId: string,
): Promise<WorkspaceWorktreeSummary> {
  assertDesktop();
  const grant = grantsByProject[projectId];
  if (!grant) {
    throw new Error('请先在节点配置中授权本地工作区目录');
  }
  try {
    const wt = await invoke<WorkspaceWorktreeSummary>('canvas_agent_workspace_worktree_prepare', {
      grantId: grant.grantId,
      projectId,
      nodeId,
    });
    const updatedGrant: WorkspaceGrantSummary = {
      ...grant,
      worktrees: [
        ...grant.worktrees.filter((item) => item.worktreeId !== wt.worktreeId),
        wt,
      ],
    };
    grantsByProject = { ...grantsByProject, [projectId]: updatedGrant };
    worktreesByNode = {
      ...worktreesByNode,
      [nodeId]: { ...wt, grantId: grant.grantId, projectId },
    };
    notify();
    return wt;
  } catch (error) {
    throw mapWorkspaceError(error, '创建隔离 Git Worktree 失败');
  }
}

export async function cleanupCanvasAgentNodeWorktree(
  projectId: string,
  nodeId: string,
): Promise<boolean> {
  const binding = worktreesByNode[nodeId];
  const grant = grantsByProject[projectId];
  if (!binding || !grant) return false;

  const nextWts = { ...worktreesByNode };
  delete nextWts[nodeId];
  worktreesByNode = nextWts;
  const nextSnaps = { ...lastSnapshotByNode };
  delete nextSnaps[nodeId];
  lastSnapshotByNode = nextSnaps;
  grantsByProject = {
    ...grantsByProject,
    [projectId]: {
      ...grant,
      worktrees: grant.worktrees.filter((item) => item.worktreeId !== binding.worktreeId),
    },
  };
  notify();

  if (!isTauriEnv()) return true;
  try {
    return await invoke<boolean>('canvas_agent_workspace_worktree_cleanup', {
      grantId: binding.grantId,
      projectId,
      worktreeId: binding.worktreeId,
    });
  } catch (error) {
    throw mapWorkspaceError(error, '清理隔离 Git Worktree 失败');
  }
}

export async function fetchCanvasAgentWorkspaceSnapshot(
  projectId: string,
  options: {
    nodeId?: string;
    worktreeId?: string;
    relativePaths?: string[];
    maxTreeEntries?: number;
  } = {},
): Promise<WorkspaceSnapshotResult> {
  assertDesktop();
  const grant = grantsByProject[projectId];
  if (!grant) {
    throw new Error('本地工作区尚未授权');
  }
  try {
    const result = await invoke<WorkspaceSnapshotResult>('canvas_agent_workspace_snapshot', {
      request: {
        grantId: grant.grantId,
        projectId,
        ...(options.worktreeId ? { worktreeId: options.worktreeId } : {}),
        relativePaths: options.relativePaths ?? [],
        ...(options.maxTreeEntries ? { maxTreeEntries: options.maxTreeEntries } : {}),
      },
    });
    if (options.nodeId) {
      lastSnapshotByNode = { ...lastSnapshotByNode, [options.nodeId]: result };
      notify();
    }
    return result;
  } catch (error) {
    throw mapWorkspaceError(error, '读取工作区快照与 Git diff 失败');
  }
}

/** 将脱敏工作区快照格式化为可读上下文，注入只读分析或隔离 worktree 协作提示词。 */
export function formatWorkspaceSnapshotForPrompt(
  snap: WorkspaceSnapshotResult,
  options: { worktreeBranch?: string; writeEnabled?: boolean } = {},
): string {
  const lines: string[] = [
    `【已授权本地工作区】目录名：${snap.displayName}`
    + (snap.isGitRepo ? ` | Git 分支：${options.worktreeBranch || snap.branch || 'HEAD'}` : ' | 非 Git 目录')
    + (options.writeEnabled ? ' | 权限：隔离 Git Worktree 受控文件编辑' : ' | 权限：白名单只读分析'),
  ];
  if (snap.treeLines.length > 0) {
    lines.push(`### 目录结构（前 ${snap.treeLines.length} 项）\n\`\`\`\n${snap.treeLines.join('\n')}\n\`\`\``);
  }
  if (snap.fileExcerpts.length > 0) {
    for (const file of snap.fileExcerpts) {
      lines.push(
        `### 文件摘录：${file.relativePath}${file.truncated ? '（已截断）' : ''}\n\`\`\`\n${file.content}\n\`\`\``,
      );
    }
  }
  if (snap.gitStatus) {
    lines.push(`### 当前 Git 状态（${snap.changedFileCount} 处变更）\n\`\`\`\n${snap.gitStatus}\n\`\`\``);
  }
  if (snap.gitDiffStat) {
    lines.push(`### Git Diff 统计\n\`\`\`\n${snap.gitDiffStat}\n\`\`\``);
  }
  if (snap.gitDiffExcerpt) {
    lines.push(`### Git Diff 摘要\n\`\`\`diff\n${snap.gitDiffExcerpt}\n\`\`\``);
  }
  return lines.join('\n\n');
}

/** 当隔离 worktree 执行完成后提取变更摘要并附在节点输出尾部，供下游审阅 Agent 直接审查。 */
export function formatWorkspaceDiffHandoff(snap: WorkspaceSnapshotResult): string {
  if (!snap.isGitRepo || snap.changedFileCount === 0) return '';
  const parts: string[] = [
    `\n\n---\n### 隔离 Worktree 代码变更摘要（分支：${snap.branch || 'HEAD'} · ${snap.changedFileCount} 个变更项）`,
  ];
  if (snap.gitStatus) parts.push(`\`\`\`\n${snap.gitStatus}\n\`\`\``);
  if (snap.gitDiffStat) parts.push(`\`\`\`\n${snap.gitDiffStat}\n\`\`\``);
  if (snap.gitDiffExcerpt) parts.push(`\`\`\`diff\n${snap.gitDiffExcerpt}\n\`\`\``);
  return parts.join('\n\n');
}

/** 仅用于测试重置内存状态。 */
export function resetCanvasAgentWorkspaceMemory(): void {
  grantsByProject = {};
  worktreesByNode = {};
  lastSnapshotByNode = {};
  notify();
}
