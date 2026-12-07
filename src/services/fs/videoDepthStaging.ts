/** 当前第一方任务私有的像素暂存。仅访问本次 UUID 目录内的已知分块。 */
import { appDataDir } from '@tauri-apps/api/path';
import { lstat, mkdir, open, remove, writeFile } from '@tauri-apps/plugin-fs';
import { t } from '../../i18n';
import { getRelativeAssetPath } from './assetIndex';
import { getProjectDataDir, joinPath } from './core';
import { assertSafeProjectRelativePath } from './projectFiles';

export class VideoDepthStagingError extends Error {}

/** 拒绝项目外相对路径和符号链接；真正的原生推理入口仍会复核所有权。 */
export async function requireVideoDepthSource(projectId: string, sourcePath: string): Promise<{
  projectRoot: string;
  assertCurrent(): Promise<void>;
}> {
  try {
    const projectRoot = await getProjectDataDir(projectId);
    if (!projectRoot) throw new VideoDepthStagingError(t('请先将视频导入当前项目，再提取深度视频'));
    const relative = assertSafeProjectRelativePath(getRelativeAssetPath(sourcePath, projectRoot));
    const parts = relative.split('/');
    const canonicalInput = joinPath(projectRoot, relative);
    const readStamp = async () => {
      let directory = projectRoot;
      for (const part of ['', ...parts.slice(0, -1)]) {
        if (part) directory = joinPath(directory, part);
        const info = await lstat(directory);
        if (!info.isDirectory || info.isSymlink) throw new VideoDepthStagingError(t('请先将视频导入当前项目，再提取深度视频'));
      }
      const file = await lstat(canonicalInput);
      if (!file.isFile || file.isSymlink) throw new VideoDepthStagingError(t('请先将视频导入当前项目，再提取深度视频'));
      if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > 256 * 1024 * 1024) {
        throw new VideoDepthStagingError(t('源视频为空或超过 256 MiB'));
      }
      return `${file.size}:${file.mtime?.getTime()}:${file.birthtime?.getTime()}`;
    };
    const initial = await readStamp();
    return { projectRoot, async assertCurrent() {
      if (await readStamp() !== initial) throw new VideoDepthStagingError(t('深度视频提取期间源视频已变化，请重试'));
    } };
  } catch (error) {
    if (error instanceof VideoDepthStagingError) throw error;
    throw new VideoDepthStagingError(t('请先将视频导入当前项目，再提取深度视频'), { cause: error });
  }
}

export interface VideoDepthStage {
  writeRgb(chunk: number, bytes: Uint8Array): Promise<void>;
  readGray(chunk: number, size: number, signal?: AbortSignal): Promise<Uint8Array>;
  dispose(): Promise<void>;
}

export async function createVideoDepthStage(taskId: string, chunkCount: number): Promise<VideoDepthStage> {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(taskId)
    || !Number.isInteger(chunkCount) || chunkCount < 1 || chunkCount > 45) {
    throw new VideoDepthStagingError(t('无法准备深度视频临时目录'));
  }
  const root = joinPath(await appDataDir(), 'aicanvas-video-depth');
  await mkdir(root, { recursive: true });
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory || rootInfo.isSymlink) throw new VideoDepthStagingError(t('无法准备深度视频临时目录'));
  const directory = joinPath(root, taskId);
  await mkdir(directory);

  function chunkPath(kind: 'rgb' | 'gray', index: number): string {
    if (!Number.isInteger(index) || index < 0 || index >= chunkCount) throw new VideoDepthStagingError(t('深度视频产物无效'));
    return joinPath(directory, `${kind}-${String(index).padStart(3, '0')}.raw`);
  }

  return {
    writeRgb(index, bytes) {
      return writeFile(chunkPath('rgb', index), bytes, { createNew: true });
    },
    async readGray(index, size, signal) {
      const path = chunkPath('gray', index);
      const initial = await lstat(path);
      if (!initial.isFile || initial.isSymlink || initial.size !== size) throw new VideoDepthStagingError(t('深度视频产物无效'));
      const file = await open(path, { read: true });
      try {
        const info = await file.stat();
        if (!info.isFile || info.size !== size) throw new VideoDepthStagingError(t('深度视频产物无效'));
        const bytes = new Uint8Array(size);
        let offset = 0;
        while (offset < size) {
          signal?.throwIfAborted();
          const count = await file.read(bytes.subarray(offset));
          if (!count) throw new VideoDepthStagingError(t('深度视频产物无效'));
          offset += count;
        }
        return bytes;
      } finally {
        await file.close();
      }
    },
    async dispose() {
      // 原生调用返回后才清理。本轮只删除自己的已知分块，不递归删除目录。
      const [parent, task] = await Promise.all([lstat(root), lstat(directory)]).catch(() => []);
      if (!parent?.isDirectory || parent.isSymlink || !task?.isDirectory || task.isSymlink) return;
      for (let index = 0; index < chunkCount; index++) {
        await Promise.all([
          remove(chunkPath('rgb', index)).catch(() => undefined),
          remove(chunkPath('gray', index)).catch(() => undefined),
        ]);
      }
      await remove(directory).catch(() => undefined);
    },
  };
}
