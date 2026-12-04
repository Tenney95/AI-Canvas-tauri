/** 本机 NovelWriter 文件关联和项目导入状态。导入权限与基线仍由原生项目更新器核对。 */
import type { NovelWriterProjectLinkState } from '../../types/scriptWorkbench';

const storagePrefix = 'ai-canvas:novelwriter-project-link:v1:';
const identityPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const subscribers = new Set<() => void>();
const activeCounts = new Map<string, number>();

function notify(): void {
  for (const listener of subscribers) listener();
}

export function subscribeNovelWriterProjectLink(listener: () => void): () => void {
  subscribers.add(listener);
  return () => { subscribers.delete(listener); };
}

export function getNovelWriterProjectLineage(projectId?: string | null): string | null {
  if (!projectId || !identityPattern.test(projectId) || typeof window === 'undefined') return null;
  try {
    const lineageId = window.localStorage.getItem(storagePrefix + projectId);
    return lineageId && identityPattern.test(lineageId) ? lineageId : null;
  } catch {
    return null;
  }
}

export function getNovelWriterProjectLinkState(projectId?: string | null): NovelWriterProjectLinkState {
  if (projectId && activeCounts.has(projectId)) return 'syncing';
  return getNovelWriterProjectLineage(projectId) ? 'linked' : 'unlinked';
}

export function linkNovelWriterProject(projectId: string, lineageId: string): boolean {
  if (!identityPattern.test(projectId) || !identityPattern.test(lineageId)) return false;
  const existing = getNovelWriterProjectLineage(projectId);
  if (existing === lineageId) return true;
  if (existing) return false;
  try {
    window.localStorage.setItem(storagePrefix + projectId, lineageId);
  } catch {
    return false;
  }
  notify();
  return true;
}

export function unlinkNovelWriterProject(projectId: string): boolean {
  if (!identityPattern.test(projectId) || activeCounts.has(projectId)) return false;
  try {
    window.localStorage.removeItem(storagePrefix + projectId);
  } catch {
    return false;
  }
  notify();
  return true;
}

/** 仅在指定作品开始应用已验证的 NovelWriter 项目更新时调用。 */
export function beginNovelWriterProjectSync(projectId: string): () => void {
  const active = activeCounts.get(projectId) ?? 0;
  activeCounts.set(projectId, active + 1);
  if (!active) notify();
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    const remaining = (activeCounts.get(projectId) ?? 1) - 1;
    if (remaining) activeCounts.set(projectId, remaining);
    else {
      activeCounts.delete(projectId);
      notify();
    }
  };
}
