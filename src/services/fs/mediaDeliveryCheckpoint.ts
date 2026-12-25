/** 云任务断点仅保存项目内相对文件名。每次复用前重新解析目录，校验文件和父目录。 */
import { lstat } from '@tauri-apps/plugin-fs';
import { getAssetUrlFromPath, getFileCategory, getProjectDataDir, joinPath } from './core';
import { getRelativeAssetPath } from './assetIndex';
import { ordinaryOriginalPath } from './managedOriginal';
import type { CloudWorkflowMediaKind } from '../../types/workflowApi';

export interface SavedMediaFile {
  relative: string;
  size: number;
  modified: number;
}

export function safeDeliveryPath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 1024 && !/[?#]/.test(value)
    && !Array.from(value).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
    && ordinaryOriginalPath(value) && ['audio', 'image', 'video'].includes(getFileCategory(value));
}

async function inspect(root: string, relative: string, kind: CloudWorkflowMediaKind) {
  if (!safeDeliveryPath(relative) || getFileCategory(relative) !== kind) return;
  let path = root;
  const parts = relative.split('/');
  for (let i = 0; i < parts.length; i++) {
    path = joinPath(path, parts[i]);
    const stat = await lstat(path);
    if (stat.isSymlink) return;
    if (i < parts.length - 1) {
      if (!stat.isDirectory) return;
    } else if (stat.isFile && stat.size > 0 && stat.mtime) {
      return { path, file: { relative, size: stat.size, modified: stat.mtime.getTime() } };
    }
  }
}

export async function captureSavedMediaFile(projectId: string, path: string, kind: CloudWorkflowMediaKind) {
  const root = await getProjectDataDir(projectId);
  const relative = root && getRelativeAssetPath(path, root);
  if (!root || !relative) return;
  return (await inspect(root, relative, kind))?.file;
}

export async function restoreSavedMediaFile(projectId: string, file: SavedMediaFile, kind: CloudWorkflowMediaKind) {
  const root = await getProjectDataDir(projectId);
  if (!root) return;
  const current = await inspect(root, file.relative, kind);
  if (!current || current.file.size !== file.size || current.file.modified !== file.modified) return;
  return { filePath: current.path, url: await getAssetUrlFromPath(current.path) };
}
