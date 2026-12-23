/**
 * assetFileMove — 移动资产文件并导入到指定资产目录。
 */
import { exists, stat } from '@tauri-apps/plugin-fs';
import { copyAssetFileToFolder, finishAssetFileMove, readFileToDataUrl, type AssetFileCopyResult, type FileTransferOptions } from '../fileService';
import { completedAssetMoveForPath, completeMediaRelocation, GLOBAL_ASSET_MOVE_DOMAIN, globalAssetMoveRevision,
  mediaFileAllocationKey, pendingAssetMoveTargets, pendingMediaRelocations, persistMediaRelocation, prepareAssetMoveCopy,
  releaseAssetMoveCopy, type MediaRelocation } from '../indexedDb/mediaRelocations';
import { getAssetIndexById, getAssetIndexByPath } from '../indexedDbService';
import { decodeDataUrlBytesAsync, MEDIA_DATA_URL_BYTE_LIMITS, sha256BytesHex } from '../mediaDataUrl';
import { assetMoveSourceStamp, getGlobalFilesDir, resolveAssetFolderDirectory, type AssetFolderSelection } from './assetLibrary';
import { getRelativeAssetPath, identifyAsset } from './assetIndex';
import { getAssetUrlFromPath, notifyProjectDiskChanged, stripVerbatimPrefix, type AssetFileEntry } from './core';
import { withManagedOriginal } from './managedOriginal';

const activeMoves = new Set<string>();
const normalize = (path: string) => stripVerbatimPrefix(path).replace(/\\/g, '/').replace(/\/+$/, '');
const key = (path: string) => /^[a-z]:\//i.test(normalize(path)) || normalize(path).startsWith('//') ? normalize(path).toLowerCase() : normalize(path);
const parent = (path: string) => normalize(path).slice(0, normalize(path).lastIndexOf('/'));
const checkCancelled = (signal?: AbortSignal) => { if (signal?.aborted) throw new DOMException('文件操作已取消', 'AbortError'); };

/** 只替缺失的旧图片引用找原件，发送的 Data URL 本身也须匹配移动回执。 */
export async function readRelocatedAssetImage(path: string, signal?: AbortSignal): Promise<string | null> {
  signal?.throwIfAborted();
  if (await exists(path).catch(() => true)) return null;
  const revision = globalAssetMoveRevision;
  const proof = await completedAssetMoveForPath(path);
  if (!proof) return null;
  const target = await getAssetIndexByPath(proof.target);
  if (target?.assetId !== proof.assetId || !['global', 'folder'].includes(target.source) || target.size !== proof.totalBytes) return null;
  signal?.throwIfAborted();
  const dataUrl = await readFileToDataUrl(proof.target, signal ? { signal } : undefined);
  if (!dataUrl) return null;
  const bytes = await decodeDataUrlBytesAsync(dataUrl, { signal, maxBytes: MEDIA_DATA_URL_BYTE_LIMITS.image });
  if (bytes.length !== proof.totalBytes || await sha256BytesHex(bytes) !== proof.digest) return null;
  for (const source of proof.sources) {
    signal?.throwIfAborted();
    if (await exists(source).catch(() => true) || await getAssetIndexByPath(source)) return null;
  }
  const stillIndexed = await getAssetIndexByPath(proof.target);
  signal?.throwIfAborted();
  return revision === globalAssetMoveRevision && stillIndexed?.assetId === proof.assetId ? dataUrl : null;
}

async function destinationInfo(selection: AssetFolderSelection, roots: readonly string[]) {
  const directory = await resolveAssetFolderDirectory(selection, roots);
  const globalRoot = await getGlobalFilesDir();
  const rootPath = selection.kind === 'folder' ? selection.rootPath : globalRoot;
  if (!rootPath) throw new Error('无法访问目标目录');
  return { directory, rootPath: normalize(rootPath), source: key(rootPath) === key(globalRoot ?? '') ? 'global' as const : 'folder' as const };
}

/** 先完成副本及持久化引用迁移，再回收源文件；失败不删除源文件。 */
export async function moveAssetFile(
  file: AssetFileEntry, selection: AssetFolderSelection, roots: readonly string[],
  onRelocated: (move: MediaRelocation) => unknown, options?: FileTransferOptions,
): Promise<{ path: string; moved: boolean }> {
  const source = mediaFileAllocationKey(file.path);
  if (activeMoves.has(source)) throw new Error('此资产正在移动，请稍后重试');
  activeMoves.add(source);
  try { return await moveAssetFileToFolder(file, selection, roots, onRelocated, options); }
  finally { activeMoves.delete(source); }
}

async function moveAssetFileToFolder(
  file: AssetFileEntry, selection: AssetFolderSelection, roots: readonly string[],
  onRelocated: (move: MediaRelocation) => unknown, options?: FileTransferOptions,
) {
  if (file.category !== 'image' || !['global', 'folder'].includes(file.source ?? '') || file.availability === 'offline') {
    throw new Error('仅支持移动全局资产中的本地图片');
  }
  const globalRoot = await getGlobalFilesDir();
  const sourceRoot = [globalRoot, ...roots].find((root) => root && getRelativeAssetPath(file.path, root) !== undefined);
  if (!sourceRoot) throw new Error('源文件不在已登记的资产目录内');
  const destination = await destinationInfo(selection, roots);
  checkCancelled(options?.signal);
  if (key(parent(file.path)) === key(destination.directory)) return { path: file.path, moved: false };

  // 上次引用已提交但回收失败时，重试原操作；不再创建第二份副本。
  const sourceMoves = (await pendingMediaRelocations(GLOBAL_ASSET_MOVE_DOMAIN)).filter((item) =>
    item.assetMove && key(item.oldPath) === key(file.path));
  const pending = sourceMoves.filter((item) => !file.assetId || file.assetId === item.assetMove!.assetId);
  let move = pending[0];
  if (move) {
    if (pending.length !== 1 || key(parent(move.newPath)) !== key(destination.directory)) {
      throw new Error('请先在上次选择的目标目录完成移动');
    }
    const [sourceIndex, targetIndex] = await Promise.all([getAssetIndexByPath(normalize(file.path)), getAssetIndexByPath(move.newPath)]);
    if (sourceIndex || targetIndex?.assetId !== move.assetMove!.assetId) throw new Error('资产位置已变化，请刷新列表后重试');
  } else {
    const previous = file.assetId ? await getAssetIndexById(file.assetId) : undefined;
    if (previous && key(previous.path) !== key(file.path)) throw new Error('资产位置已变化，请刷新列表后重试');
    const sourceStamp = assetMoveSourceStamp(await stat(file.path));
    // 旧版刷新可能已给残留原件分配了新 ID。无法证明是替换文件时，保留双方并停止复制。
    if (sourceMoves.some((item) => !item.assetMove!.sourceStamp || item.assetMove!.sourceStamp === sourceStamp)) {
      throw new Error('原位置存在未完成的移动，无法确认当前文件身份');
    }
    const identity = await identifyAsset(file.path, { assetId: file.assetId, source: file.source as 'global' | 'folder', rootPath: sourceRoot });
    const copy = await publishMoveCopy(identity.assetId, file.path, destination.directory, options);
    checkCancelled(options?.signal);
    const targetStat = await stat(copy.path);
    const relativePath = getRelativeAssetPath(copy.path, destination.rootPath);
    if (!relativePath) throw new Error('目标文件位置无效，原文件已保留');
    move = { oldPath: normalize(file.path), newPath: normalize(copy.path), oldAssetUrl: file.assetUrl,
      assetUrl: await getAssetUrlFromPath(copy.path), relativePath, projectId: GLOBAL_ASSET_MOVE_DOMAIN,
      assetMove: { assetId: identity.assetId, rootPath: destination.rootPath, source: destination.source, digest: copy.digest, totalBytes: copy.totalBytes,
        mtimeMs: targetStat.mtime?.getTime() ?? 0, sourceStamp } };
    checkCancelled(options?.signal);
    const { prepareFolderRelocation } = await import('../projectStore/folderMediaRelocations');
    await prepareFolderRelocation(move);
    checkCancelled(options?.signal);
    await persistMediaRelocation(move);
  }
  const expectedStamp = move.assetMove!.sourceStamp;
  const assertOriginal = async () => {
    if (expectedStamp && await exists(file.path) && assetMoveSourceStamp(await stat(file.path)) !== expectedStamp) {
      throw new Error('原文件已变化，请刷新列表后重试');
    }
  };
  // 续接前先确认旧位置没有被另一份文件占用；异步投递期间也可能发生替换。
  if (pending.length) await assertOriginal();
  checkCancelled(options?.signal);
  await onRelocated(move);
  await assertOriginal();
  checkCancelled(options?.signal);
  await finishAssetFileMove(move.oldPath, { path: move.newPath, digest: move.assetMove!.digest, totalBytes: move.assetMove!.totalBytes });
  await completeMediaRelocation(move);
  notifyProjectDiskChanged();
  return { path: move.newPath, moved: true };
}

async function reservedMoveNames(directory: string) {
  const targets = await pendingAssetMoveTargets();
  const directoryKey = mediaFileAllocationKey(directory).replace(/\/+$/, '');
  return [...targets].filter((path) => parent(path) === directoryKey).map((path) => path.split('/').at(-1)!);
}

async function publishMoveCopy(assetId: string, source: string, directory: string, options?: FileTransferOptions) {
  const reservedNames = await reservedMoveNames(directory);
  const plan = async (replace?: AssetFileCopyResult) => {
    const proposed = await copyAssetFileToFolder(source, directory, options, { kind: 'plan', reservedNames });
    checkCancelled(options?.signal);
    return prepareAssetMoveCopy(assetId, source, directory, proposed, replace);
  };
  let prepared = await plan();
  for (;;) {
    const indexed = await getAssetIndexByPath(normalize(prepared.copy.path));
    if (!indexed || indexed.assetId === assetId) {
      try {
        return await copyAssetFileToFolder(source, directory, options, { kind: 'publish', ...prepared });
      } catch (error) {
        if (!prepared.resume || (error instanceof Error ? error.message : error) !== 'asset-move-target-occupied') {
          if (!await exists(prepared.copy.path).catch(() => true)) {
            await releaseAssetMoveCopy(assetId, source, directory, prepared.copy);
          }
          throw error;
        }
      }
    }
    // 原计划名已被独立文件或旧资产索引占用。保留占用者，重新登记一个空闲名字。
    const name = normalize(prepared.copy.path).split('/').at(-1)!;
    if (reservedNames.includes(name) && !prepared.resume) throw new Error('移动目标已被占用，请刷新后重试');
    reservedNames.push(name);
    prepared = await plan(prepared.copy);
  }
}

/** 外部拖入是复制导入；每个文件独立落盘，取消保留已完成的副本。 */
export async function importAssetFilesToFolder(paths: readonly string[], selection: AssetFolderSelection, roots: readonly string[], options?: FileTransferOptions): Promise<number> {
  if (!paths.length || paths.length > 100) throw new Error('每次可拖入 1–100 个文件');
  const destination = await destinationInfo(selection, roots);
  let completed = 0;
  for (const path of [...new Set(paths)]) {
    checkCancelled(options?.signal);
    const copy = destination.source === 'global'
      ? await withManagedOriginal({ root: destination.rootPath, source: path, fileName: normalize(path).split('/').pop() || 'file',
        scope: 'global', signal: options?.signal, assertCurrent: options?.assertCurrent },
      async ({ bytes, sha256 }) => {
        const reservedNames = await reservedMoveNames(destination.directory);
        const plan = await copyAssetFileToFolder(path, destination.directory, options, { kind: 'plan', reservedNames });
        if (plan.totalBytes !== bytes || plan.digest !== sha256) throw new Error('源文件已变化，请重新导入');
        return (await copyAssetFileToFolder(path, destination.directory, options, { kind: 'publish', copy: plan, resume: false })).path;
      })
      : await copyAssetFileToFolder(path, destination.directory, options);
    await identifyAsset(copy.path, { rootPath: destination.rootPath, source: destination.source });
    completed++;
    notifyProjectDiskChanged();
  }
  return completed;
}
