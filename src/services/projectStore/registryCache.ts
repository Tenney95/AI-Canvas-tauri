/**
 * projectStore/registryCache — 已登记目录项目的轻量内存路由缓存。
 *
 * 职责：
 * - 记录桌面端已登记的 FolderV1 项目摘要（零外盘 I/O，来自 Rust 私有注册表）；
 * - 记录 `canvasId / episodeId / projectId -> ownerProjectId` 及项目内对话/任务/记忆归属索引；
 * - 记录当前活动会话项目 ID 及各目录在线探测状态，供启动页与领域仓储路由使用。
 */
import { projectStoreList, projectStoreProbeRoots } from './client';
import type {
  ProjectRootProbeStatus,
  RegisteredProjectSummary,
  RegistryEntry,
} from './types';

interface FolderRegistryState {
  loaded: boolean;
  entries: Map<string, RegisteredProjectSummary>;
  probeStatuses: Map<string, ProjectRootProbeStatus>;
  memberToProjectId: Map<string, string>;
  conversationToProjectId: Map<string, string>;
  taskToProjectId: Map<string, string>;
  memoryToProjectId: Map<string, string>;
  activeProjectId: string | null;
}

const state: FolderRegistryState = import.meta.hot?.data.folderRegistryState ?? {
  loaded: false,
  entries: new Map(),
  probeStatuses: new Map(),
  memberToProjectId: new Map(),
  conversationToProjectId: new Map(),
  taskToProjectId: new Map(),
  memoryToProjectId: new Map(),
  activeProjectId: null,
};
if (import.meta.hot) import.meta.hot.data.folderRegistryState = state;

let pendingRefresh: Promise<RegisteredProjectSummary[]> | null = null;
let locationVersion = 0;
// 中断的升级只保留续接位置，不允许业务查询从空库读取原项目。
const materializing = new Map<string, RegistryEntry>();
const relocating = new Set<string>();
const publishing = new Map<string, number>();

/** 文件复制和改址互斥，覆盖发出命令到最终摘要复核。 */
export function beginFolderRelocation(owner: string): (() => void) | undefined {
  if (relocating.has(owner) || publishing.has(owner)) return;
  relocating.add(owner);
  return () => { relocating.delete(owner); };
}

export async function withFolderMediaPublication<T>(id: string, publish: () => Promise<T>): Promise<T> {
  const owner = resolveFolderProjectOwner(id) ?? id;
  if (relocating.has(owner)) throw new Error('生成产物项目目录已变化');
  publishing.set(owner, (publishing.get(owner) ?? 0) + 1);
  try { return await publish(); }
  finally {
    const count = (publishing.get(owner) ?? 1) - 1;
    if (count) publishing.set(owner, count);
    else publishing.delete(owner);
  }
}

/** 仅在原生回退成功后恢复旧会话的索引，避免对话和任务误落到旧库。 */
export function captureFolderOwnerIndexes(projectId: string): () => void {
  const snapshots = [state.memberToProjectId, state.conversationToProjectId, state.taskToProjectId, state.memoryToProjectId]
    .map(index => ({ index, keys: [...index].filter(([, owner]) => owner === projectId).map(([id]) => id) }));
  return () => {
    if (!state.entries.has(projectId)) return;
    for (const { index, keys } of snapshots) {
      for (const key of keys) if (!index.has(key)) index.set(key, projectId);
    }
  };
}

export function replaceFolderLocation(entry: RegistryEntry): void {
  forgetFolderRegistryEntry(entry.projectId);
  rememberFolderRegistryEntry(entry);
}

export function isFolderStoreEnabled(): boolean {
  // 目录仓储依赖 IPC。Web 预览可能只注入了环境标记，没有可用的命令桥。
  return typeof window !== 'undefined'
    && typeof (window as Window & { __TAURI_INTERNALS__?: { invoke?: unknown } }).__TAURI_INTERNALS__?.invoke === 'function';
}

export async function refreshFolderRegistryCache(): Promise<RegisteredProjectSummary[]> {
  if (!isFolderStoreEnabled()) return [];
  if (pendingRefresh) return pendingRefresh;
  const version = locationVersion;
  pendingRefresh = projectStoreList()
    .then((list) => {
      if (version !== locationVersion) return getRegisteredFolderEntries();
      state.entries.clear();
      materializing.clear();
      for (const item of list) {
        if (item.materializing) {
          materializing.set(item.projectId, item);
        } else if (item.storageFormat === 'folder-v1') {
          state.entries.set(item.projectId, item);
          state.memberToProjectId.set(item.projectId, item.projectId);
        }
      }
      state.loaded = true;
      return list.filter(item => !item.materializing);
    })
    .finally(() => {
      if (version === locationVersion) pendingRefresh = null;
    });
  return pendingRefresh;
}

export async function ensureFolderRegistryLoaded(): Promise<void> {
  if (!isFolderStoreEnabled() || state.loaded) return;
  await refreshFolderRegistryCache();
}

export function getMaterializingFolderEntry(projectId: string): RegistryEntry | undefined {
  return materializing.get(projectId);
}

export function rememberFolderRegistryEntry(entry: RegistryEntry, hasCachedCover = false): void {
  if (entry.storageFormat !== 'folder-v1') return;
  if (entry.materializing) {
    forgetFolderRegistryEntry(entry.projectId);
    materializing.set(entry.projectId, entry);
    return;
  }
  locationVersion++;
  pendingRefresh = null;
  materializing.delete(entry.projectId);
  const previous = state.entries.get(entry.projectId);
  state.entries.set(entry.projectId, {
    ...entry,
    hasCachedCover: hasCachedCover || previous?.hasCachedCover === true,
  });
  state.memberToProjectId.set(entry.projectId, entry.projectId);
  state.loaded = true;
}

export function forgetFolderRegistryEntry(projectId: string): void {
  // 移除或改址前发出的列表和探测请求不能恢复旧登记。
  locationVersion++;
  pendingRefresh = null;
  materializing.delete(projectId);
  state.entries.delete(projectId);
  state.probeStatuses.delete(projectId);
  for (const [member, owner] of state.memberToProjectId) {
    if (owner === projectId) state.memberToProjectId.delete(member);
  }
  for (const [id, owner] of state.conversationToProjectId) {
    if (owner === projectId) state.conversationToProjectId.delete(id);
  }
  for (const [id, owner] of state.taskToProjectId) {
    if (owner === projectId) state.taskToProjectId.delete(id);
  }
  for (const [id, owner] of state.memoryToProjectId) {
    if (owner === projectId) state.memoryToProjectId.delete(id);
  }
  if (getConnectedFolderProjectId() === projectId) setActiveFolderProjectId(null);
}

export function registerFolderProjectMembers(
  projectId: string,
  memberIds: readonly string[],
): void {
  if (!state.entries.has(projectId)) return;
  state.memberToProjectId.set(projectId, projectId);
  for (const id of memberIds) {
    if (id) state.memberToProjectId.set(id, projectId);
  }
}

export function getRegisteredFolderEntries(): RegisteredProjectSummary[] {
  return [...state.entries.values()];
}

export function getRegisteredFolderEntry(projectId: string): RegisteredProjectSummary | undefined {
  return state.entries.get(projectId);
}

export function isRegisteredFolderProject(projectId: string | null | undefined): boolean {
  return !!projectId && state.entries.has(projectId);
}

/** 将 projectId / canvasId / episodeId 解析为所属的 FolderV1 项目 ID；非目录项目返回 null。 */
export function resolveFolderProjectOwner(id: string | null | undefined): string | null {
  if (!id || !isFolderStoreEnabled()) return null;
  if (state.entries.has(id)) return id;
  const owner = state.memberToProjectId.get(id);
  return owner && state.entries.has(owner) ? owner : null;
}

let opening: { projectId: string } | undefined;

export function setActiveFolderProjectId(projectId: string | null): void {
  opening = undefined;
  state.activeProjectId = projectId;
}

export function getConnectedFolderProjectId(): string | null {
  return opening?.projectId ?? state.activeProjectId;
}

/** 原生连接已切换，排他标记核验成功前不对媒体事务发布新会话。 */
export function beginFolderActivation(projectId: string): () => boolean {
  setActiveFolderProjectId(null);
  const session = { projectId };
  opening = session;
  return () => {
    if (opening !== session) return false;
    setActiveFolderProjectId(projectId);
    return true;
  };
}

export function getActiveFolderProjectId(): string | null {
  return state.activeProjectId;
}

export function rememberFolderConversationOwner(conversationId: string, projectId: string): void {
  if (state.entries.has(projectId)) state.conversationToProjectId.set(conversationId, projectId);
}

export function resolveFolderOwnerByConversation(conversationId: string): string | null {
  const owner = state.conversationToProjectId.get(conversationId);
  return owner && state.entries.has(owner) ? owner : null;
}

export function rememberFolderTaskOwner(taskId: string, projectId: string): void {
  if (state.entries.has(projectId)) state.taskToProjectId.set(taskId, projectId);
}

export function resolveFolderOwnerByTask(taskId: string): string | null {
  const owner = state.taskToProjectId.get(taskId);
  return owner && state.entries.has(owner) ? owner : null;
}

export function rememberFolderMemoryOwner(memoryId: string, projectId: string): void {
  if (state.entries.has(projectId)) state.memoryToProjectId.set(memoryId, projectId);
}

export function resolveFolderOwnerByMemory(memoryId: string): string | null {
  const owner = state.memoryToProjectId.get(memoryId);
  return owner && state.entries.has(owner) ? owner : null;
}

export function getCachedProbeStatus(projectId: string): ProjectRootProbeStatus | undefined {
  return state.probeStatuses.get(projectId);
}

export async function probeFolderProjectRoots(
  projectIds?: string[],
): Promise<ProjectRootProbeStatus[]> {
  if (!isFolderStoreEnabled()) return [];
  const version = locationVersion;
  const results = await projectStoreProbeRoots(projectIds);
  if (version !== locationVersion) return [];
  for (const item of results) {
    state.probeStatuses.set(item.projectId, item);
    const existing = state.entries.get(item.projectId);
    if (existing && item.status === 'online') {
      state.entries.set(item.projectId, {
        ...existing,
        ...(item.name ? { name: item.name } : {}),
        ...(item.kind ? { kind: item.kind } : {}),
        ...(item.updatedAt !== undefined ? { updatedAt: item.updatedAt } : {}),
      });
    }
  }
  return results;
}
