/** 新剪辑工程只持久化作品内相对路径；运行时重新解析素材。 */
import { exists, lstat } from '@tauri-apps/plugin-fs';
import { getRelativeAssetPath, resolveIndexedAssetPath } from './fs/assetIndex';
import { localMediaUrlToPath, isTauriAssetUrl } from '../utils/mediaUrl';
import { safeExchangePath } from './projectTransfer/projectExchangeDomain';
import type { VideoEditorClip, VideoEditorProjectRecord } from '../types/videoEditor';

type ClipFiles = Pick<typeof import('./fileService'), 'copyFileToProjectData' | 'saveBinaryToProjectData' | 'joinPath' | 'getNativeProjectOwner'>;

function checkPath(path: string): string {
  if (safeExchangePath(path) !== path || /^roots(?:\/|$)/i.test(path)) throw new Error('剪辑素材路径无效');
  return path;
}

// 只在本次保存或恢复中共享已验证的画布归属。独立剪辑窗口仍通过原会话租约读取项目目录。
function editorPaths(canvasId: string, root: string, files: ClipFiles, assertCurrent: () => Promise<void>,
  windowSubroots?: readonly string[]) {
  const readTarget = async () => {
    const { readNativeOutputHistoryTarget } = await import('./indexedDb/nativeProjectRepository');
    const target = await readNativeOutputHistoryTarget(canvasId);
    await assertCurrent();
    if (!target || target.canvas.id !== canvasId || target.project.id !== files.getNativeProjectOwner(canvasId)) {
      throw new Error('剪辑素材不属于当前作品');
    }
    return target.project.storageBindings.map((binding) => binding.rootRef).filter((ref) => ref !== target.project.storageRootRef);
  };
  let target: ReturnType<typeof readTarget> | undefined;
  const resolve = async (relative: string, rootRef: string | undefined, requireFile: boolean) => {
    checkPath(relative);
    if (rootRef === undefined) return files.joinPath(root, relative);
    // 独立窗口只接收主窗口核对过的子根标识，不直接读取工程库。
    const subroots = windowSubroots ?? await (target ??= readTarget());
    if (!subroots.includes(rootRef)) {
      throw new Error('剪辑素材子根未绑定');
    }
    // 根登记已经过仓储核验。逐级拒绝普通链接及 Windows 重解析点，缺失时保留离线引用。
    const parts = ['roots', rootRef, ...relative.split('/')];
    let current = root;
    for (const [index, part] of parts.entries()) {
      current = files.joinPath(current, part);
      if (!requireFile && !await exists(current)) return undefined;
      const info = await lstat(current);
      if (info.isSymlink || ((info.fileAttributes ?? 0) & 0x400) !== 0
        || !(index === parts.length - 1 ? info.isFile : info.isDirectory)) throw new Error('剪辑素材路径无效');
    }
    return current;
  };
  const bind = async (clip: VideoEditorClip, relative: string) => {
    if (/^roots(?:\/|$)/i.test(relative)) {
      const [, rootRef, ...parts] = relative.split('/');
      const path = parts.join('/');
      if (!rootRef || !path) throw new Error('剪辑素材路径无效');
      clip.storageRootRef = rootRef.toLowerCase();
      await resolve(path, clip.storageRootRef, true);
      clip.relativePath = path;
    } else {
      clip.relativePath = checkPath(relative);
      delete clip.storageRootRef;
    }
  };
  return { resolve, bind };
}

async function prepareClip(clip: VideoEditorClip, projectId: string, root: string, assertCurrent: () => Promise<void>,
  files: ClipFiles, paths: ReturnType<typeof editorPaths>): Promise<VideoEditorClip> {
  const next = { ...clip };
  let path = next.filePath ?? (next.sourceUrl && isTauriAssetUrl(next.sourceUrl) ? localMediaUrlToPath(next.sourceUrl) ?? undefined : undefined);
  if (!path && next.assetId) path = await resolveIndexedAssetPath(next.assetId) ?? undefined;
  await assertCurrent();
  if (path) {
    let relative = getRelativeAssetPath(path, root);
    if (!relative) {
      const copied = await files.copyFileToProjectData(path, projectId, {
        assertCurrent, reuseExistingProjectFile: true, deduplicateByContent: true,
      });
      if (!copied) throw new Error('剪辑素材无法复制到项目目录');
      relative = getRelativeAssetPath(copied.filePath, root);
      delete next.assetId;
    }
    if (!relative) throw new Error('剪辑素材不属于当前作品');
    await paths.bind(next, relative);
    delete next.filePath;
    if (next.sourceUrl && (isTauriAssetUrl(next.sourceUrl) || /^(?:data:|blob:)/i.test(next.sourceUrl))) delete next.sourceUrl;
    return next;
  }
  if (next.relativePath) {
    await paths.resolve(next.relativePath, next.storageRootRef, false);
    return next;
  }
  if (next.sourceUrl && /^(?:data:|blob:)/i.test(next.sourceUrl)) {
    const response = await fetch(next.sourceUrl);
    if (!response.ok) throw new Error('剪辑素材读取失败');
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!bytes.length || bytes.length > 64 * 1024 * 1024) throw new Error('剪辑素材超过允许的内存上限');
    await assertCurrent();
    const saved = await files.saveBinaryToProjectData(bytes, projectId, next.fileName || 'video-editor-media',
      { assertCurrent, throwOnError: true, deduplicateByContent: true });
    await assertCurrent();
    const relative = saved && getRelativeAssetPath(saved.filePath, root);
    if (!relative) throw new Error('剪辑素材保存失败');
    await paths.bind(next, relative);
    delete next.sourceUrl;
  }
  return next;
}

export async function prepareNativeVideoEditorRecord(record: VideoEditorProjectRecord,
  assertCurrent: () => Promise<void>, windowSubroots?: readonly string[]): Promise<VideoEditorProjectRecord> {
  // 旧仓储的模块装配不能加载带展示 Store 的文件服务；仅在真实素材读写时进入。
  const files = await import('./fileService');
  await assertCurrent();
  const root = await files.getProjectDataDir(record.projectId);
  if (!root) throw new Error('项目素材目录不可用');
  await assertCurrent();
  const paths = editorPaths(record.projectId, root, files, assertCurrent, windowSubroots);
  const tracks = await Promise.all(record.tracks.map(async (track) => ({ ...track,
    clips: await Promise.all(track.clips.map((clip) => prepareClip(clip, record.projectId, root, assertCurrent, files, paths))) })));
  await assertCurrent();
  return { ...record, tracks };
}

export async function restoreNativeVideoEditorRecord(record: VideoEditorProjectRecord,
  assertCurrent: () => Promise<void>): Promise<VideoEditorProjectRecord> {
  const files = await import('./fileService');
  await assertCurrent();
  const root = await files.getProjectDataDir(record.projectId);
  if (!root) throw new Error('项目素材目录不可用');
  await assertCurrent();
  const paths = editorPaths(record.projectId, root, files, assertCurrent);
  const tracks = await Promise.all(record.tracks.map(async (track) => ({ ...track,
    clips: await Promise.all(track.clips.map(async (clip) => {
      if (!clip.relativePath) return clip;
      const path = await paths.resolve(clip.relativePath, clip.storageRootRef, false);
      if (!path || !await exists(path)) return clip;
      return { ...clip, filePath: path, sourceUrl: await files.getAssetUrlFromPath(path) };
    })) })));
  await assertCurrent();
  return { ...record, tracks };
}
