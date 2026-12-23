/**
 * projectStore/openRouting — 统一「打开 / 导入」路径分流与展示辅助函数。
 *
 * 将拖放路径或选择器路径无副作用地分类为：
 * - `.aicanvas` 项目归档包（交给既有导入与更新合并向导）；
 * - `project.aicproj` 入口文件或任意目录候选（交给原生 `project_store_inspect_candidate` 原位检测）。
 */
import type { BackupEntry, ProjectRootOnlineStatus } from './types';

export type DroppedProjectTarget =
  | { kind: 'archive'; path: string }
  | { kind: 'folder-or-manifest'; path: string }
  | { kind: 'invalid'; reason: 'empty' | 'multiple' };

export function classifyDroppedProjectPaths(paths: readonly string[]): DroppedProjectTarget {
  const cleaned = paths.map((p) => p.trim()).filter(Boolean);
  if (cleaned.length === 0) return { kind: 'invalid', reason: 'empty' };
  if (cleaned.length > 1) return { kind: 'invalid', reason: 'multiple' };
  const target = cleaned[0];
  if (/\.aicanvas$/i.test(target)) {
    return { kind: 'archive', path: target };
  }
  return { kind: 'folder-or-manifest', path: target };
}

export function isProjectManifestFilePath(path: string): boolean {
  const leaf = path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';
  return leaf.toLowerCase() === 'project.aicproj';
}

export function isOfflineProbeStatus(status: ProjectRootOnlineStatus | undefined): boolean {
  return status === 'offline' || status === 'timeout' || status === 'mismatch';
}

export function formatBackupTimestamp(timestamp: number): string {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return '';
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function formatBackupSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function sortBackupsNewestFirst(backups: readonly BackupEntry[]): BackupEntry[] {
  return [...backups].sort((a, b) => b.createdAt - a.createdAt || b.fileName.localeCompare(a.fileName));
}
