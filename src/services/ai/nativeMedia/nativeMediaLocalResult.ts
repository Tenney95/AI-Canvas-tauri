/** 本机同步产物只认受控目录内的内容摘要身份，不保存远端URL或伪造taskId。 */
import { invoke } from '@tauri-apps/api/core';
import { appDataDir } from '@tauri-apps/api/path';
import type { NativeMediaLocalResult, NativeMediaLocalResultStorage } from '../../../types/media';
import { copyLocalFileStreamed, ensureProjectDataDir, getProjectDataDir, getRelativeAssetPath, joinPath, notifyProjectDiskChanged,
  type FileTransferOptions, type NativeMediaResultStaging } from '../../fileService';
import { exists, lstat, mkdir, readDir, remove } from '@tauri-apps/plugin-fs';
import { safeExchangePath } from '../../projectTransfer/projectExchangeDomain';
import { verifyGeneratedImage } from '../../fs/generatedImageValidation';
import { resolveUniqueDestPath } from '../../fs/core';
import { withOriginalRootLock } from '../../fs/managedOriginal';
import { mediaFileAllocationKey, retiredMediaPaths } from '../../indexedDb/mediaRelocations';
import { isNativeMediaContentPath, isNativeMediaLocalResultPath, isNativeNamedMediaResult } from './nativeMediaContentPath';
import type { FolderProjectOverview } from '../../projectStore/folderProjectRepository';
import { projectStoreCommit, projectStoreRead } from '../../projectStore/client';
import { ProjectStoreClientError } from '../../projectStore/types';
import { mediaUpgradeForScope } from '../../projectStore/mediaMigration';
import { ensureFolderRegistryLoaded, getConnectedFolderProjectId, isFolderStoreEnabled, resolveFolderProjectOwner,
  withFolderMediaPublication } from '../../projectStore/registryCache';
import { readVideoResultDirectory } from '../videoDownloadRecovery';

type InspectRow = { path: string; bytes: number; sha256: string };
type PublicationOptions = Pick<FileTransferOptions, 'signal' | 'assertCurrent' | 'retryVideoDownload'>;

function resultRoot(canvasId: string, options: PublicationOptions, ensure = false) {
  const read = () => ensure ? ensureProjectDataDir(canvasId, { throwOnError: true }) : getProjectDataDir(canvasId);
  return options.retryVideoDownload ? readVideoResultDirectory(read, options) : read();
}
type FileInfo = Awaited<ReturnType<typeof lstat>>;
type StagedFile = { info: FileInfo; proof?: NativeMediaLocalResult };

const stagedFiles = new WeakMap<NativeMediaResultStaging, Map<string, StagedFile>>();
const isIndirect = (file: FileInfo) => file.isSymlink || ((file.fileAttributes ?? 0) & 0x400) !== 0;

function stagedFileName(path: string, directory: string): string {
  const name = getRelativeAssetPath(path, directory);
  if (!name || name.includes('/') || safeExchangePath(name) !== name) throw new Error('生成结果不属于本轮暂存目录');
  return name;
}

function inspect(directory: string, relativePath: string): Promise<InspectRow[]> {
  return invoke('inspect_project_archive_assets', { assetsDir: directory, selectedPaths: [relativePath] });
}

function validInspection(rows: InspectRow[], relativePath: string): rows is [InspectRow] {
  return rows.length === 1 && rows[0].path === relativePath && /^[a-f0-9]{64}$/.test(rows[0].sha256)
    && Number.isSafeInteger(rows[0].bytes) && rows[0].bytes > 0;
}

/** 仅受控目录内的检查明确返回空列表时，允许区分缺失与暂时不可读。 */
export class NativeMediaResultMissingError extends Error {}

export async function readNativeMediaLocalResult(canvasId: string, expected: NativeMediaLocalResult, options: PublicationOptions = {}): Promise<void> {
  const root = await resultRoot(canvasId, options);
  if (!root || !isNativeMediaLocalResultPath(expected)) throw new Error('原同步产物缺少受控内容身份');
  const rows = await inspect(root, expected.relativePath);
  if (rows.length === 0) throw new NativeMediaResultMissingError('原同步产物缺失或已变化，原操作保留，不会重新生成');
  if (rows.length !== 1 || rows[0].path !== expected.relativePath || rows[0].bytes !== expected.bytes
    || rows[0].sha256 !== expected.sha256) throw new Error('原同步产物缺失或已变化，原操作保留，不会重新生成');
  if (expected.storage === 'project-root-image-v1' || 'category' in expected && expected.category === 'image') {
    await verifyGeneratedImage(joinPath(root, expected.relativePath), options.signal);
    await options.assertCurrent?.();
  }
}

export async function isMissingNativeMediaLocalResult(canvasId: string, expected: NativeMediaLocalResult, options: PublicationOptions = {}): Promise<boolean> {
  const root = await resultRoot(canvasId, options);
  if (!root || !isNativeMediaLocalResultPath(expected)) throw new Error('原同步产物缺少受控内容身份');
  return (await inspect(root, expected.relativePath)).length === 0;
}

export async function captureNativeMediaLocalResult(canvasId: string, filePath: string,
  storage?: NativeMediaLocalResultStorage, publicationKey?: string, options: PublicationOptions = {}): Promise<NativeMediaLocalResult> {
  const root = await resultRoot(canvasId, options), relativePath = root && getRelativeAssetPath(filePath, root);
  if (!root || !relativePath || safeExchangePath(relativePath) !== relativePath) throw new Error('同步结果尚未保存为原项目内容文件');
  const rows = await inspect(root, relativePath);
  if (!validInspection(rows, relativePath)) throw new Error('同步结果文件身份无法核验');
  const { bytes, sha256 } = rows[0];
  if (publicationKey !== undefined) {
    const expected = await namedCheckpoint(canvasId, publicationKey);
    if (!expected || expected.storage !== storage || expected.relativePath !== relativePath
      || expected.bytes !== bytes || expected.sha256 !== sha256) throw new Error('原候选文件已变化，未绑定到原任务');
  }
  if (isNativeMediaContentPath(relativePath, sha256)) return { relativePath, bytes, sha256 };
  if (storage !== undefined) {
    const file = { relativePath, bytes, sha256, storage };
    if (!isNativeNamedMediaResult(file)) {
      throw new Error(storage === 'project-root-image-v1' ? '原生图片缺少有效的根目录文件名' : '原生视频成片缺少有效的根目录文件名');
    }
    return file;
  }
  if (/^media\/[a-f0-9]{64}\./.test(relativePath) || /^imports\/retained-[a-f0-9]{64}\//.test(relativePath)) {
    throw new Error('原摘要产物字节已变化，未将替换内容绑定到原任务');
  }
  throw new Error('普通生成文件必须先从本轮暂存发布');
}

/** 隔离未交付的下载。目录由本轮独占创建，与已有项目素材分开。 */
export async function withNativeMediaResultStaging<T>(projectId: string, work: (stage: NativeMediaResultStaging) => Promise<T>): Promise<T> {
  const directory = joinPath(await appDataDir(), `native-generation-${crypto.randomUUID()}`);
  await mkdir(directory, { recursive: false });
  const original = await lstat(directory);
  if (!original.isDirectory || isIndirect(original)) throw new Error('本轮生成暂存目录不可用');
  const files = new Map<string, StagedFile>();
  const stage = Object.freeze({ projectId, directory, async rememberFile(path: string) {
    const name = stagedFileName(path, directory);
    const info = await lstat(path);
    if (!info.isFile || isIndirect(info)) throw new Error('本轮生成字节不是普通文件');
    if (!files.has(name)) files.set(name, { info });
  } });
  stagedFiles.set(stage, files);
  try { return await work(stage); }
  finally {
    stagedFiles.delete(stage);
    try {
      const entry = await lstat(directory);
      if (entry.isDirectory && !isIndirect(entry) && entry.birthtime?.getTime() === original.birthtime?.getTime()) {
        for (const [name, { info }] of files) {
          const path = joinPath(directory, name);
          const file = await lstat(path).catch(() => undefined);
          if (file?.isFile && !isIndirect(file) && file.size === info.size
            && file.birthtime?.getTime() === info.birthtime?.getTime() && file.mtime?.getTime() === info.mtime?.getTime()) await remove(path);
        }
        await remove(directory);
      }
    } catch { console.warn('[生成媒体] 未能回收本轮暂存文件'); }
  }
}

export async function inspectStagedNativeMediaResult(stage: NativeMediaResultStaging, path: string): Promise<NativeMediaLocalResult> {
  const relativePath = stagedFileName(path, stage.directory);
  const files = stagedFiles.get(stage);
  if (!files) throw new Error('本轮生成暂存已结束');
  await stage.rememberFile(path);
  const entry = files.get(relativePath)!;
  const rows = await inspect(stage.directory, relativePath);
  if (!validInspection(rows, relativePath) || rows[0].bytes !== entry.info.size) throw new Error('本轮生成字节无法核验');
  const proof = Object.freeze({ relativePath, bytes: rows[0].bytes, sha256: rows[0].sha256 });
  entry.proof = proof;
  return proof;
}

const publications = new Map<string, Promise<NativeMediaLocalResult>>();

// A crash between exclusive publication and the task receipt must not
// allocate a second name. Reserve only relative paths and content proofs.
async function namedCheckpoint(canvasId: string, key: string, proposed?: NativeMediaLocalResult,
  detached?: { ownerProjectId: string; publish: () => Promise<NativeMediaLocalResult> }): Promise<NativeMediaLocalResult | undefined> {
  const category = 'native-named-result-v1';
  const id = category + ':' + key;
  if (!isFolderStoreEnabled()) return legacyNamedCheckpoint(id, proposed);
  await ensureFolderRegistryLoaded();
  const upgrade = mediaUpgradeForScope(canvasId);
  if (upgrade) await upgrade;
  const owner = resolveFolderProjectOwner(canvasId);
  if (!owner) return legacyNamedCheckpoint(id, proposed);

  type Checkpoint = { key: string; category: string; payload: { ownerProjectId: string; canvasId: string; file: NativeMediaLocalResult } };
  for (let attempt = 0; attempt < 3; attempt++) {
    const { meta, project, canvases }: FolderProjectOverview = await projectStoreRead(owner, { op: 'projectOverview' });
    const canvas: FolderProjectOverview['canvases'][number] | undefined = canvases.find(item => item.id === canvasId);
    if (!canvas || canvas.projectId !== owner || project?.id !== owner || meta.projectId !== owner
      || !Number.isSafeInteger(meta.changeRevision) || !Number.isSafeInteger(project.epoch)
      || !Number.isSafeInteger(canvas.epoch) || !Number.isSafeInteger(canvas.revision)) {
      throw new Error('原任务候选画布归属已变化');
    }
    const rows = await projectStoreRead<Checkpoint[]>(owner, { op: 'projectKv', key: id });
    if (rows.length) {
      const row = rows[0];
      if (rows.length !== 1 || row?.key !== id || row.category !== category || row.payload?.ownerProjectId !== owner
        || row.payload.canvasId !== canvasId || !isNativeNamedMediaResult(row.payload.file)) throw new Error('原任务候选记录不可用');
      return row.payload.file;
    }
    // 仅原位升级的旧项目可接续旧命名证明。旧 key 已包含项目、画布、根、任务及候选序号。
    const legacy = meta.migratedFromIdbAt ? await legacyNamedCheckpoint(id) : undefined;
    const file = legacy ?? proposed;
    if (!file) return;
    if (!isNativeNamedMediaResult(file)) throw new Error('原任务候选记录不可用');
    const { relativePath, bytes, sha256, storage } = file;
    try {
      const receipt = await projectStoreCommit(owner, {
        expectedChangeRevision: meta.changeRevision, expectedProjectEpoch: project.epoch,
        expectedCanvas: { canvasId, expectedEpoch: canvas.epoch, expectedRevision: canvas.revision },
        bumpChangeRevision: true,
        operations: [{ op: 'putProjectKv', key: id, category, payloadJson: JSON.stringify({
          ownerProjectId: owner, canvasId, file: { relativePath, bytes, sha256, storage },
        }) }],
      });
      if (receipt.projectId !== owner || receipt.projectEpoch !== project.epoch
        || receipt.changeRevision !== meta.changeRevision + 1) throw new Error('原任务候选记录不可用');
      return file;
    } catch (error) {
      // 只有新图片的预留写入被明确判定为原库未打开，才可改用摘要路径。旧凭据和其它异常仍按原规则处理。
      if (detached?.ownerProjectId === owner && !legacy && proposed?.storage === 'project-root-image-v1'
        && error instanceof ProjectStoreClientError && error.code === 'notFound' && error.message === '目标项目尚未打开，无法保存'
        && getConnectedFolderProjectId() !== owner && resolveFolderProjectOwner(canvasId) === owner) {
        return detached.publish();
      }
      if (!(attempt < 2 && error instanceof Error && 'code' in error && error.code === 'versionConflict')) throw error;
    }
  }
  throw new Error('原任务候选画布版本已变化');
}

async function legacyNamedCheckpoint(id: string, proposed?: NativeMediaLocalResult): Promise<NativeMediaLocalResult | undefined> {
  const { openDB, STORE_METADATA } = await import('../../indexedDb/schema');
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_METADATA, proposed ? 'readwrite' : 'readonly', { durability: 'strict' });
    const store = tx.objectStore(STORE_METADATA);
    const read = store.get(id);
    let value: NativeMediaLocalResult | undefined;
    read.onsuccess = () => {
      if (read.result === undefined) {
        if (proposed) store.add({ id, file: proposed });
        value = proposed;
      } else if (!isNativeNamedMediaResult(read.result?.file)) {
        tx.abort();
      } else value = read.result.file;
    };
    tx.oncomplete = () => resolve(value);
    tx.onabort = () => reject(new Error('原任务候选记录不可用', { cause: tx.error }));
  });
}

/** Named results retain their display names and independent task identities. */
async function publishNamedResult(
  canvasId: string, key: string, options: FileTransferOptions,
  download: (stage: NativeMediaResultStaging) => Promise<string>,
): Promise<string> {
  if (!/^[a-f0-9]{64}$/.test(key) || !!options.namedRootImage === !!options.namedRootVideo) {
    throw new Error('原任务候选标识无效');
  }
  const storage = options.namedRootImage ? 'project-root-image-v1' : 'project-root-video-v1';
  const root = await resultRoot(canvasId, options, true);
  if (!root) throw new Error('原项目媒体目录不可用');
  const check = async () => {
    options.signal?.throwIfAborted();
    await options.assertCurrent?.();
    if (await resultRoot(canvasId, options) !== root) throw new Error('生成产物项目目录已变化');
  };
  const verified = async (file: NativeMediaLocalResult): Promise<string | undefined> => {
    if (file.storage !== storage || !isNativeNamedMediaResult(file)) throw new Error('候选存储位置已变化');
    const path = joinPath(root, file.relativePath);
    if ((await retiredMediaPaths()).has(mediaFileAllocationKey(path))) throw new Error('候选文件已迁移');
    const rows = await inspect(root, file.relativePath);
    await check();
    if (rows.length === 0) return;
    if (!validInspection(rows, file.relativePath) || rows[0].bytes !== file.bytes || rows[0].sha256 !== file.sha256) {
      throw new Error('原候选文件已变化，未覆盖或重新下载');
    }
    return path;
  };
  await check();
  const existing = await namedCheckpoint(canvasId, key);
  if (existing) {
    const path = await verified(existing);
    if (path) {
      if (options.namedRootImage) await verifyGeneratedImage(path, options.signal);
      await check();
      return path;
    }
  }
  return withNativeMediaResultStaging(canvasId, async (stage) => {
    const stagedPath = await download(stage);
    const { relativePath, bytes, sha256 } = await inspectStagedNativeMediaResult(stage, stagedPath);
    // 校验失败不能写入不可变候选摘要，否则原任务重新取回正确字节时会被当作文件被替换。
    if (options.namedRootImage) await verifyGeneratedImage(stagedPath, options.signal);
    await check();
    return withOriginalRootLock(root, async () => {
      await check();
      let file = existing ?? await namedCheckpoint(canvasId, key);
      if (!file) {
        const path = await resolveUniqueDestPath(root, relativePath, true);
        const proposed = { relativePath: stagedFileName(path, root), bytes, sha256, storage } as const;
        if (!isNativeNamedMediaResult(proposed)) throw new Error('原任务候选文件名无效');
        const detached = options.namedRootImage && options.detachedImage;
        if (!detached) file = await namedCheckpoint(canvasId, key, proposed);
        else {
          const { ownerProjectId, onPublished } = detached;
          const checkOwner = async () => {
            await check();
            if (resolveFolderProjectOwner(canvasId) !== ownerProjectId) throw new Error('原任务候选画布归属已变化');
          };
          file = await namedCheckpoint(canvasId, key, proposed, {
            ownerProjectId,
            publish: () => publishStagedResult(stage, { relativePath, bytes, sha256 }, { signal: options.signal, assertCurrent: checkOwner }),
          });
          if (file && file.storage === undefined) {
            await checkOwner();
            if (file.bytes !== bytes || file.sha256 !== sha256 || !isNativeMediaContentPath(file.relativePath, sha256)) {
              throw new Error('重试的候选内容与原任务不一致');
            }
            onPublished({ ownerProjectId, canvasId, publicationKey: key, file });
            return joinPath(root, file.relativePath);
          }
        }
      }
      if (!file || file.bytes !== bytes || file.sha256 !== sha256) throw new Error('重试的候选内容与原任务不一致');
      const prior = await verified(file);
      if (prior) return prior;
      const destination = joinPath(root, file.relativePath);
      await copyLocalFileStreamed(joinPath(stage.directory, relativePath), destination, {
        signal: options.signal, assertCurrent: check, expectedContent: { bytes, sha256 },
      });
      notifyProjectDiskChanged();
      return destination;
    });
  });
}

/** 流式独占保存摘要文件，同一内容的并发下载只复用已核验的产物。 */
export async function publishNamedNativeMediaOnce(...args: Parameters<typeof publishNamedResult>): Promise<string> {
  return withFolderMediaPublication(args[0], () => publishNamedResult(...args));
}

export async function publishStagedNativeMediaResult(stage: NativeMediaResultStaging, file: NativeMediaLocalResult,
  options: PublicationOptions = {}): Promise<NativeMediaLocalResult> {
  return withFolderMediaPublication(stage.projectId, () => publishStagedResult(stage, file, options));
}

async function publishStagedResult(stage: NativeMediaResultStaging, file: NativeMediaLocalResult,
  options: PublicationOptions): Promise<NativeMediaLocalResult> {
  const { relativePath: sourceName, bytes, sha256 } = file;
  const captured = stagedFiles.get(stage)?.get(sourceName)?.proof;
  if (!captured || captured.bytes !== bytes || captured.sha256 !== sha256) throw new Error('本轮生成字节缺少可核验证明');
  const assertCurrent = async () => { options.signal?.throwIfAborted(); await options.assertCurrent?.(); };
  await assertCurrent();
  const root = await resultRoot(stage.projectId, options, true);
  if (!root) throw new Error('原项目媒体目录不可用');
  const key = JSON.stringify([root, sha256]);
  const publication = Promise.resolve(publications.get(key)).catch(() => undefined).then(async () => {
    await assertCurrent();
    const directory = joinPath(root, 'media');
    if (!(await exists(directory))) {
      try { await mkdir(directory, { recursive: false }); }
      catch (error) { if (!(await exists(directory))) throw error; }
    }
    const targetDirectory = await lstat(directory);
    if (!targetDirectory.isDirectory || isIndirect(targetDirectory)) throw new Error('原项目媒体目录不可用');
    const byDigest = new RegExp(`^${sha256}\\.[a-z0-9]{1,16}$`);
    const names = (await readDir(directory)).map((entry) => entry.name).filter((name) => byDigest.test(name)).sort();
    const extension = /\.([a-z0-9]{1,16})$/i.exec(sourceName)?.[1]?.toLowerCase() ?? 'bin';
    const relativePath = `media/${names[0] ?? `${sha256}.${extension}`}`;
    const destinationPath = joinPath(root, relativePath);
    if (!names.length) {
      if (await resultRoot(stage.projectId, options) !== root) throw new Error('生成产物项目目录已变化');
      try { await copyLocalFileStreamed(joinPath(stage.directory, sourceName), destinationPath, { ...options, assertCurrent,
        expectedContent: { bytes, sha256 } }); }
      catch (error) {
        await assertCurrent();
        if (!(await exists(destinationPath))) throw error;
      }
    }
    const rows = await inspect(root, relativePath);
    if (!validInspection(rows, relativePath) || rows[0].bytes !== bytes || rows[0].sha256 !== sha256) {
      throw new Error('已保留产物与原字节不一致，未覆盖文件');
    }
    await assertCurrent();
    if (await resultRoot(stage.projectId, options) !== root) throw new Error('生成产物项目目录已变化');
    if (!names.length) notifyProjectDiskChanged();
    return { relativePath, bytes, sha256 };
  });
  publications.set(key, publication);
  try { return await publication; }
  finally { if (publications.get(key) === publication) publications.delete(key); }
}
