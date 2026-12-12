/**
 * fs/assetLibrary — 全局资产库（项目无关）+ 外部文件夹 + 全局资产
 * 全局 file 目录、递归遍历外部文件夹、添加文件/文件夹、保存到永久目录、删除永久文件。
 */
import { writeFile, mkdir, exists, stat, readDir } from '@tauri-apps/plugin-fs';
import { open } from '@tauri-apps/plugin-dialog';
import {
  isTauriEnv,
  joinPath,
  getBaseDir,
  getNativeProjectOwner,
  getProjectDataDir,
  getConvertFileSrc,
  resolveUniqueDestPath,
  getFileCategory,
  stripVerbatimPrefix,
  CATEGORY_EXTENSIONS,
  type AssetFileEntry,
} from './core';
import { moveToTrash } from './trash';
import { getRelativeAssetPath, identifyAsset, identifyAssetBatch } from './assetIndex';
import { AssetScanRelocationChanged, createScanNativeAssetPathLookup, getAllAssetIndexes, getAssetIndexByPath,
  loadProjectAssetPathLookup, putAssetIndex, putAssetIndexes, type AssetIndexRecord, type NativeAssetPathLookup } from '../indexedDbService';
import { GLOBAL_ASSET_MOVE_DOMAIN, globalAssetMoveRevision, mediaFileAllocationKey, pendingAssetMoveTargets, readPendingMediaRelocations, retiredMediaPaths,
  type MediaRelocation } from '../indexedDb/mediaRelocations';
import { decodeDataUrlBytesAsync } from '../mediaDataUrl';
import { withManagedOriginal } from './managedOriginal';
import { isProjectAgentInternalFile, isProjectAgentWorkspaceDirectory } from '../../utils/agentProjectWorkspace';
import { isNativeMediaPendingFile } from '../../utils/nativeMediaPendingFile';
import { isNativeProjectBindingFile } from '../../utils/nativeProjectBindingFile';

/** 仅用于目录浏览的运行时条目，不写入资产索引或持久化配置。 */
export interface AssetFolderEntry {
  rootPath: string;
  relativePath: string;
  parentRelativePath: string | null;
  name: string;
  fileCount: number;
  availability: 'online' | 'offline' | 'unscanned';
}

export type AssetFolderSelection =
  | { kind: 'all' }
  | { kind: 'global' }
  | { kind: 'folder'; rootPath: string; relativePath: string };

export interface AssetScanOptions {
  signal?: AbortSignal;
  /** 调用方已知的历史版本路径；在 stat 与身份识别前排除，不为旧版本分配新共享身份。 */
  excludedFilePaths?: readonly string[];
  /** 精确项目路径模式：只复用这些项目的现有身份，新路径不从丢失指纹候选接管身份。 */
  projectIdentityScope?: readonly string[];
  /** 跨素材根扫描时保留已登记索引的原始归属和相对路径基准。 */
  preserveProjectIdentity?: boolean;
  /** 已完成稳定身份识别的新增条目；完整列表仍通过返回值获取。 */
  onFiles?: (batch: AssetFileEntry[]) => void;
}

/** 同步必须区分完整扫描与受限／失败的部分结果，不能据部分结果推断删除。 */
export interface AssetDirectoryScanResult {
  files: AssetFileEntry[];
  folders: AssetFolderEntry[];
  truncated: boolean;
  complete: boolean;
  failedDirectories: number;
  failedFiles: number;
}

function throwIfScanAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('资源扫描已取消', 'AbortError');
}

function comparablePath(path: string): string {
  const normalized = stripVerbatimPrefix(path).replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[a-z]:\//i.test(normalized) || normalized.startsWith('//') ? normalized.toLowerCase() : normalized;
}

/** 同名替换可能连内容都一样，续办回收时还要认出最初的磁盘文件。 */
export function assetMoveSourceStamp(info: Awaited<ReturnType<typeof stat>>): string | undefined {
  const fields = [info.birthtime?.getTime(), info.mtime?.getTime(), info.dev, info.ino];
  return fields.some((field) => field != null) ? JSON.stringify(fields) : undefined;
}

async function directoryHasNativeProjectBinding(directory: string): Promise<boolean> {
  // 只检查目录条目名称，项目归属标记的内容由原生仓储管理。
  return (await readDir(directory)).some((entry) => isNativeProjectBindingFile(entry.name));
}

/** 直接登记项目子目录时仍检查其所在作品的归属边界。 */
export async function hasNativeAssetRootAncestor(path: string): Promise<boolean> {
  const base = await getBaseDir();
  const relative = base && getRelativeAssetPath(path, base);
  if (!base || !relative || relative.split('/').some((part) => !part || part === '.' || part === '..')) return false;
  return directoryHasNativeProjectBinding(joinPath(base, relative.split('/')[0]));
}

/** 按实际父目录筛选，兼容 Windows 分隔符和重复登记的父/子目录。 */
export function selectAssetFolderFiles(files: AssetFileEntry[], selection: AssetFolderSelection): AssetFileEntry[] {
  const visible = files.filter((file) => !isNativeMediaPendingFile(file.path) && !isNativeProjectBindingFile(file.path));
  if (selection.kind === 'all') return visible;
  if (selection.kind === 'global') return visible.filter((file) => file.source === 'global' && !file.relativePath?.includes('/'));
  const directory = comparablePath(`${selection.rootPath.replace(/[\\/]+$/, '')}/${selection.relativePath}`);
  return visible.filter((file) => {
    const path = comparablePath(file.path);
    return path.slice(0, path.lastIndexOf('/')) === directory;
  });
}

/** 全局文件目录：{baseDataDir}/file（手动添加的单文件落此处）*/
export async function getGlobalFilesDir(): Promise<string | null> {
  const base = await getBaseDir();
  if (!base) return null;
  return joinPath(base, 'file');
}

async function ensureGlobalFilesDir(): Promise<string | null> {
  if (!isTauriEnv()) return null;
  const dir = await getGlobalFilesDir();
  if (!dir) return null;
  try {
    if (!(await exists(dir))) await mkdir(dir, { recursive: true });
    return dir;
  } catch (err) {
    console.error('Failed to create global files dir:', dir, err);
    return null;
  }
}

/** 列出全局 file 目录的文件，包含用户创建的子目录。 */
export async function listGlobalFiles(options: AssetScanOptions = {}): Promise<AssetFileEntry[]> {
  return (await listGlobalFolderContents(options)).files;
}

export async function listGlobalFolderContents(options: AssetScanOptions = {}): Promise<{ files: AssetFileEntry[]; folders: AssetFolderEntry[]; truncated: boolean; rootPath: string | null }> {
  throwIfScanAborted(options.signal);
  const dir = await getGlobalFilesDir();
  const available = dir && await exists(dir).catch(() => false);
  throwIfScanAborted(options.signal);
  if (!dir || !available) return { files: [], folders: [], truncated: false, rootPath: dir };
  return { ...await scanDirectoryFiles(dir, { ...options, source: 'global' }), rootPath: dir };
}

/** 只把已登记目录或全局目录作为写入目标，不接受聚合视图。 */
export async function resolveAssetFolderDirectory(selection: AssetFolderSelection, roots: readonly string[]): Promise<string> {
  if (!isTauriEnv()) throw new Error('目录操作仅支持桌面应用');
  const globalRoot = await getGlobalFilesDir();
  if (selection.kind === 'all') throw new Error('请选择具体文件夹');
  if (selection.kind === 'global') {
    const directory = await ensureGlobalFilesDir();
    if (!directory) throw new Error('无法访问导入文件目录');
    return directory;
  }
  if (![...roots, ...(globalRoot ? [globalRoot] : [])].some((root) => comparablePath(root) === comparablePath(selection.rootPath))) {
    throw new Error('该文件夹引用已移除');
  }
  if (selection.relativePath && selection.relativePath.split(/[\\/]/).some((part) => !part || part === '.' || part === '..' || part.includes(':'))) {
    throw new Error('文件夹相对路径无效');
  }
  const directory = selection.relativePath ? joinPath(selection.rootPath, selection.relativePath) : selection.rootPath;
  if (await hasNativeAssetRootAncestor(directory) || await directoryHasNativeProjectBinding(directory)) {
    throw new Error('请在项目资源库中管理此文件夹');
  }
  return directory;
}

export async function createAssetSubfolder(selection: AssetFolderSelection, roots: readonly string[], name: string): Promise<string> {
  const clean = name.trim();
  if (!clean || clean === '.' || clean === '..' || /[\\/:*?"<>|]/.test(clean) || [...clean].some((char) => char.charCodeAt(0) < 32)
    || /[. ]$/.test(clean) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(clean) || clean.length > 255) {
    throw new Error('文件夹名称无效，请去掉特殊字符');
  }
  const parent = await resolveAssetFolderDirectory(selection, roots);
  const directory = joinPath(parent, clean);
  if (await exists(directory)) throw new Error('同名文件夹或文件已存在');
  // 非 recursive 创建不覆盖同名目录；权限仍由 fs 插件 scope 校验。
  await mkdir(directory);
  return directory;
}

/**
 * 递归遍历目录收集文件（带数量/深度上限，避免超大目录卡死）。
 * stat 小批并行，身份识别串行；边扫描边返回稳定条目，整体用栈迭代而非深递归。
 */
export async function scanDirectoryFiles(
  rootDir: string,
  opts: AssetScanOptions & {
    maxFiles?: number; maxDepth?: number; maxDirectories?: number;
    excludedRootDirectories?: readonly string[]; excludedDirectories?: readonly string[];
    source?: 'project' | 'folder' | 'global'; projectId?: string;
  } = {},
  sharedNativePathLookup?: NativeAssetPathLookup,
): Promise<AssetDirectoryScanResult> {
  throwIfScanAborted(opts.signal);
  if (!isTauriEnv()) return { files: [], folders: [], truncated: false, complete: false, failedDirectories: 0, failedFiles: 0 };
  const projectScan = opts.source === 'project';
  if (!projectScan && await hasNativeAssetRootAncestor(rootDir)) {
    throwIfScanAborted(opts.signal);
    return { files: [], folders: [], truncated: false, complete: true, failedDirectories: 0, failedFiles: 0 };
  }
  const nativePathLookup = projectScan ? undefined : sharedNativePathLookup ?? createScanNativeAssetPathLookup(opts.signal);
  const maxFiles = opts.maxFiles ?? 3000;
  const maxDepth = opts.maxDepth ?? 8;
  const maxDirectories = Math.max(1, opts.maxDirectories ?? 3000);
  const excludedFiles = new Set((opts.excludedFilePaths ?? []).map(comparablePath));
  const retiredPaths = projectScan ? await retiredMediaPaths() : undefined;
  const nativeOwner = projectScan && opts.projectId ? getNativeProjectOwner(opts.projectId) : undefined;
  let scopedLookup: ReturnType<typeof loadProjectAssetPathLookup> | undefined;
  let confirmedOwnerRoot: Promise<boolean> | undefined;
  let retiredCanvasIds: Promise<Set<string>> | undefined;
  throwIfScanAborted(opts.signal);
  const indexedFilePaths = new Map<string, string>();
  let indexedAliases: Map<string, AssetIndexRecord | null> | undefined;
  const getFilePath = (directory: string, name: string) => {
    const path = joinPath(stripVerbatimPrefix(directory), name);
    return indexedFilePaths.get(path) ?? path;
  };
  const findIndexedAlias = async (path: string) => {
    throwIfScanAborted(opts.signal);
    if (!indexedAliases) {
      const indexes = await getAllAssetIndexes();
      throwIfScanAborted(opts.signal);
      indexedAliases = new Map();
      for (const index of indexes) {
        const key = mediaFileAllocationKey(index.path);
        const previous = indexedAliases.get(key);
        if (previous === undefined) indexedAliases.set(key, index);
        else if (previous === null || previous.assetId !== index.assetId || previous.path !== index.path) {
          indexedAliases.set(key, null);
        }
      }
    }
    const indexed = indexedAliases.get(mediaFileAllocationKey(path));
    if (indexed === null) throw new Error('项目文件资产身份存在歧义，请先修复');
    return indexed;
  };
  const convertFileSrc = await getConvertFileSrc();
  throwIfScanAborted(opts.signal);
  const out: AssetFileEntry[] = [];
  const root: AssetFolderEntry = {
    rootPath: rootDir, relativePath: '', parentRelativePath: null,
    name: rootDir.split(/[\\/]/).filter(Boolean).pop() || rootDir, fileCount: 0, availability: 'unscanned',
  };
  const folders: AssetFolderEntry[] = [root];
  const projectFolders = new Set<AssetFolderEntry>();
  const stack: { dir: string; depth: number; folder: AssetFolderEntry }[] = [{ dir: rootDir, depth: 0, folder: root }];
  let truncated = false;
  let failedDirectories = 0;
  let failedFiles = 0;
  let sourceRevision = -1;
  let journalVersion: number | undefined;
  const retryMovedFiles = (error: unknown): undefined => {
    if (!(error instanceof AssetScanRelocationChanged)) throw error;
    sourceRevision = -1;
    return undefined;
  };
  let pendingSources: Map<string, MediaRelocation['assetMove']> | undefined;

  while (stack.length > 0 && out.length < maxFiles) {
    throwIfScanAborted(opts.signal);
    const { dir, depth, folder } = stack.pop()!;
    let entries: Awaited<ReturnType<typeof readDir>>;
    try {
      entries = await readDir(dir);
      folder.availability = 'online';
    } catch {
      throwIfScanAborted(opts.signal);
      folder.availability = 'offline';
      failedDirectories++;
      continue;
    }
    throwIfScanAborted(opts.signal);
    if (!projectScan && entries.some((entry) => isNativeProjectBindingFile(entry.name))) {
      projectFolders.add(folder);
      continue;
    }
    // 不跟随符号链接扩大外部目录授权或形成遍历环。
    let fileEntries: typeof entries = [];
    for (const entry of entries) {
      if (!entry.isFile || entry.isSymlink || isNativeMediaPendingFile(entry.name) || isNativeProjectBindingFile(entry.name)) continue;
      if (projectScan && isProjectAgentInternalFile(folder.relativePath ? `${folder.relativePath}/${entry.name}` : entry.name)) continue;
      const filePath = getFilePath(dir, entry.name);
      if (excludedFiles.has(comparablePath(filePath))) continue;
      if (retiredPaths?.has(mediaFileAllocationKey(filePath))) {
        throwIfScanAborted(opts.signal);
        const indexed = await getAssetIndexByPath(filePath);
        throwIfScanAborted(opts.signal);
        // 搬运残留的旧副本不是新资产；共享拆分后仍有精确身份的原文件继续保留。
        if (!indexed) {
          const alias = await findIndexedAlias(filePath);
          throwIfScanAborted(opts.signal);
          if (!alias) continue;
          if (alias.source !== 'project') {
            throw new Error('项目文件包含其他来源的资产身份，请先复制为独立项目资产');
          }
          // 大小写别名沿用索引中的路径，后续 stat/严格查找/批量识别不能再建新 UUID。
          indexedFilePaths.set(filePath, alias.path);
        }
      }
      fileEntries.push(entry);
    }
    if (!projectScan && fileEntries.length) {
      // 先拿到这一层的目录项，再排除未发布的目标、识别刚进入待回收状态的原件。
      const pending = await pendingAssetMoveTargets();
      throwIfScanAborted(opts.signal);
      if (pending.size) fileEntries = fileEntries.filter((entry) =>
        !pending.has(mediaFileAllocationKey(getFilePath(dir, entry.name))));
    }
    const subDirs = entries.filter((e) => e.isDirectory && !e.isSymlink
      && !opts.excludedDirectories?.includes(e.name)
      && !isNativeProjectBindingFile(e.name)
      && !(opts.source === 'project' && isProjectAgentWorkspaceDirectory(folder.relativePath ? `${folder.relativePath}/${e.name}` : e.name))
      && !(depth === 0 && opts.excludedRootDirectories?.includes(e.name)));

    const initialFileCount = out.length;
    const statBatchSize = 12;
    batches: for (let offset = 0; offset < fileEntries.length && out.length < maxFiles; offset += statBatchSize) {
      if (!projectScan && sourceRevision !== globalAssetMoveRevision) {
        sourceRevision = globalAssetMoveRevision;
        const { moves, version } = await readPendingMediaRelocations(GLOBAL_ASSET_MOVE_DOMAIN);
        journalVersion = version;
        pendingSources = moves.length ? new Map(moves.map((move) => [comparablePath(move.oldPath), move.assetMove])) : undefined;
      }
      throwIfScanAborted(opts.signal);
      const batchEntries = fileEntries.slice(offset, offset + statBatchSize);
      const statResults = await Promise.all(batchEntries.map(async (e) => {
        const filePath = getFilePath(dir, e.name);
        try {
          const s = await stat(filePath);
          const createdAt = s.birthtime?.getTime();
          const modifiedAt = s.mtime?.getTime();
          const receipt = pendingSources?.get(comparablePath(filePath));
          const awaitingRecycle = receipt && receipt.totalBytes === s.size
            && (!receipt.sourceStamp || receipt.sourceStamp === assetMoveSourceStamp(s))
            && !await getAssetIndexByPath(filePath, nativePathLookup);
          return { name: e.name, filePath, size: s.size ?? 0, mtimeMs: modifiedAt ?? 0,
            awaitingRecycle,
            createdAt: Number.isFinite(createdAt) ? createdAt : undefined,
            modifiedAt: Number.isFinite(modifiedAt) ? modifiedAt : undefined };
        } catch {
          return null;
        }
      }));
      throwIfScanAborted(opts.signal);
      if (!projectScan && sourceRevision !== globalAssetMoveRevision) {
        // 读取属性时刚有移动提交，按新日志重新判断这一批，再登记身份。
        offset -= statBatchSize;
        continue;
      }
      const batch: AssetFileEntry[] = [];
      // 首批仍逐项发布首个结果；后续普通扫描合并已知身份刷新，精确项目扫描保留原隔离流程。
      const validResults = statResults.filter((entry): entry is NonNullable<typeof entry> => entry !== null)
        .slice(0, maxFiles - out.length);
      const indexable = pendingSources ? validResults.filter((entry) => !entry.awaitingRecycle) : validResults;
      let exactByPath: Map<string, AssetIndexRecord | undefined> | undefined;
      if (nativeOwner && opts.projectIdentityScope && validResults.length) {
        const lookup = await (scopedLookup ??= loadProjectAssetPathLookup(nativeOwner, stripVerbatimPrefix(rootDir), opts.signal));
        const indexed = await lookup(validResults.map((entry) => entry.filePath));
        exactByPath = new Map(validResults.map((entry, index) => [entry.filePath, indexed[index]]));
      }
      const batchIdentities = out.length > 0 && !opts.projectIdentityScope
        ? await identifyAssetBatch(indexable.map((entry) => ({ path: entry.filePath, options: {
            rootPath: rootDir, source: opts.source ?? 'folder', projectId: opts.projectId,
            size: entry.size, mtimeMs: entry.mtimeMs,
          } })), opts.signal, journalVersion, nativePathLookup).catch(retryMovedFiles)
        : undefined;
      if (!projectScan && sourceRevision !== globalAssetMoveRevision) {
        offset -= statBatchSize;
        continue;
      }
      const identitiesByPath = batchIdentities
        ? new Map(indexable.map((entry, index) => [entry.filePath, batchIdentities[index]])) : undefined;
      throwIfScanAborted(opts.signal);
      for (const [entryIndex, r] of statResults.entries()) {
        if (!r) { failedFiles++; continue; }
        if (out.length >= maxFiles) { truncated = true; break; }
        throwIfScanAborted(opts.signal);
        const ext = `.${r.name.split('.').pop()?.toLowerCase()}`;
        const assetUrl = CATEGORY_EXTENSIONS.image.includes(ext) && convertFileSrc ? convertFileSrc(r.filePath) : undefined;
        let assetId: string | undefined;
        let existingIdentity: AssetIndexRecord | undefined;
        let retiredAssetOwner: string | undefined;
        if (opts.projectIdentityScope) {
          const relativePath = getRelativeAssetPath(r.filePath, rootDir);
          if (opts.source !== 'project' || !opts.projectId || !opts.projectIdentityScope.includes(opts.projectId) || !relativePath) {
            throw new Error('项目文件身份范围无效，请重新预览');
          }
          let indexed = exactByPath ? exactByPath.get(r.filePath) : await getAssetIndexByPath(r.filePath);
          if (indexed?.source === 'folder' && indexed.projectId === undefined && !indexed.assetId.startsWith('na2-')
            && indexed.rootPath && indexed.relativePath && !retiredPaths?.has(mediaFileAllocationKey(indexed.path))
            && getRelativeAssetPath(indexed.path, indexed.rootPath) === indexed.relativePath
            && nativeOwner && opts.projectIdentityScope.includes(nativeOwner)) {
            // 只在原生绑定复核后的作品主根修补同一物理路径的旧外部投影，保留原素材 ID 和标签。
            confirmedOwnerRoot ??= getProjectDataDir(nativeOwner).then((directory) => !!directory
              && comparablePath(directory) === comparablePath(rootDir)).catch(() => false);
            if (await confirmedOwnerRoot) {
              throwIfScanAborted(opts.signal);
              const [reclaimed] = await putAssetIndexes([{ ...indexed, source: 'project', projectId: nativeOwner,
                rootPath: stripVerbatimPrefix(rootDir).replace(/\\/g, '/'), relativePath }], { expectedFolderProjection: indexed });
              indexed = reclaimed;
              existingIdentity = reclaimed;
            }
          }
          if (indexed && (indexed.source !== 'project' || !indexed.projectId || !opts.projectIdentityScope.includes(indexed.projectId))) {
            const indexRoot = indexed.rootPath;
            const nestedRoot = indexRoot && getRelativeAssetPath(indexRoot, rootDir);
            const indexedRelativePath = indexRoot && getRelativeAssetPath(indexed.path, indexRoot);
            if (!nativeOwner || !opts.projectIdentityScope.includes(nativeOwner) || indexed.source !== 'project' || !indexed.projectId
              || !indexRoot || (comparablePath(indexRoot) !== comparablePath(rootDir)
                && (!nestedRoot || nestedRoot.split('/').some((part) => !part || part === '.' || part === '..')))
              || comparablePath(indexed.path) !== comparablePath(r.filePath)
              || !indexedRelativePath || indexedRelativePath !== indexed.relativePath) {
              throw new Error('项目文件包含其他来源的资产身份，请先复制为独立项目资产');
            }
            confirmedOwnerRoot ??= getProjectDataDir(nativeOwner).then((directory) => !!directory
              && comparablePath(directory) === comparablePath(rootDir)).catch(() => false);
            retiredCanvasIds ??= import('../indexedDb/nativeProjectRepository').then(async ({ listNativeRetiredCanvasIds }) =>
              new Set(await listNativeRetiredCanvasIds(nativeOwner, { signal: opts.signal })));
            const [rootConfirmed, retired] = await Promise.all([confirmedOwnerRoot, retiredCanvasIds]);
            throwIfScanAborted(opts.signal);
            if (!rootConfirmed || !retired.has(indexed.projectId)) throw new Error('项目文件包含其他来源的资产身份，请先复制为独立项目资产');
            // 分集删除只退役画布，文件继续属于同一作品。沿用原索引，仅将展示归属收敛到作品。
            retiredAssetOwner = nativeOwner;
            existingIdentity = indexed;
          }
          assetId = indexed?.assetId ?? crypto.randomUUID();
          if (indexed && opts.preserveProjectIdentity) {
            if (nativeOwner && opts.projectIdentityScope.includes(nativeOwner) && indexed.path === r.filePath
              && !indexed.assetId.startsWith('na2-') && indexed.rootPath === undefined && indexed.relativePath === undefined) {
              confirmedOwnerRoot ??= getProjectDataDir(nativeOwner).then((directory) => !!directory
                && comparablePath(directory) === comparablePath(rootDir)).catch(() => false);
              if (await confirmedOwnerRoot) {
                throwIfScanAborted(opts.signal);
                // 文件与归属已核实，补齐旧索引缺少的定位字段。
                [indexed] = await putAssetIndexes([{ ...indexed,
                  rootPath: stripVerbatimPrefix(rootDir).replace(/\\/g, '/'), relativePath,
                }], { repairMissingProjectLocation: true });
                throwIfScanAborted(opts.signal);
              }
            }
            if (!indexed.rootPath || !getRelativeAssetPath(r.filePath, indexed.rootPath)
              || comparablePath(indexed.rootPath) !== comparablePath(rootDir) && !getRelativeAssetPath(indexed.rootPath, rootDir)) {
              throw new Error('项目文件的素材根与当前项目不一致，请先修复身份');
            }
            existingIdentity = indexed;
          }
          if (!indexed) {
            // 先登记全新身份，让既有识别器仅刷新精确路径，不接管其他来源的丢失记录。
            // path 唯一索引会拒绝并发登记，保留原记录。
            await putAssetIndex({ assetId, path: stripVerbatimPrefix(r.filePath).replace(/\\/g, '/'),
              rootPath: stripVerbatimPrefix(rootDir).replace(/\\/g, '/'), relativePath, projectId: opts.projectId,
              source: 'project', size: r.size, mtimeMs: r.mtimeMs, fingerprint: `${r.size}:${r.mtimeMs}`,
              status: 'online', updatedAt: Date.now() });
            throwIfScanAborted(opts.signal);
          }
        }
        const retiredIdentity = retiredAssetOwner ? existingIdentity : undefined;
        // 原素材 ID 已属于目标副本；原件仍可拖到目标目录续办回收，无须给它登记第二个 ID。
        const identity = r.awaitingRecycle ? undefined : retiredIdentity ?? identitiesByPath?.get(r.filePath) ?? await identifyAsset(r.filePath, {
          assetId,
          ...(nativePathLookup && { nativePathLookup }),
          rootPath: existingIdentity?.rootPath ?? rootDir,
          source: opts.source ?? 'folder',
          projectId: existingIdentity?.projectId ?? opts.projectId,
          size: r.size,
          mtimeMs: r.mtimeMs,
        }, journalVersion).catch(retryMovedFiles);
        throwIfScanAborted(opts.signal);
        if (!projectScan && sourceRevision !== globalAssetMoveRevision) {
          // 前面的条目可能已经显示，从本文件重新读取，避免重复发布同一张卡片。
          if (batch.length) opts.onFiles?.(batch);
          offset += entryIndex - statBatchSize;
          continue batches;
        }
        if (!projectScan && identity?.source === 'project') continue;
        const ownerProjectId = retiredAssetOwner ?? identity?.projectId;
        const file: AssetFileEntry = {
          assetId: identity?.assetId,
          ...(projectScan && ownerProjectId ? { ownerProjectId } : {}),
          name: r.name,
          path: r.filePath,
          relativePath: identity ? identity.relativePath : getRelativeAssetPath(r.filePath, rootDir),
          assetUrl,
          size: r.size,
          createdAt: r.createdAt,
          modifiedAt: r.modifiedAt,
          category: getFileCategory(r.name),
          availability: 'online',
          source: opts.source,
        };
        out.push(file);
        batch.push(file);
        // 首个条目立即可见，后续合并通知，避免逐文件触发渲染。
        if (out.length === 1) opts.onFiles?.(batch.splice(0));
      }
      throwIfScanAborted(opts.signal);
      if (batch.length) opts.onFiles?.(batch);
      if (out.length >= maxFiles && offset + batchEntries.length < fileEntries.length) truncated = true;
    }

    folder.fileCount = out.length - initialFileCount;
    if (depth < maxDepth) {
      for (const d of subDirs) {
        if (opts.excludedDirectories?.includes(d.name)) continue;
        // 项目派生缓存只占用根目录；分组和外部目录内的同名文件夹仍是用户素材。
        if (depth === 0 && opts.excludedRootDirectories?.includes(d.name)) continue;
        if (folders.length >= maxDirectories) { truncated = true; break; }
        const child: AssetFolderEntry = {
          rootPath: rootDir,
          relativePath: folder.relativePath ? `${folder.relativePath}/${d.name}` : d.name,
          parentRelativePath: folder.relativePath,
          name: d.name,
          fileCount: 0,
          availability: 'unscanned',
        };
        folders.push(child);
        stack.push({ dir: joinPath(stripVerbatimPrefix(dir), d.name), depth: depth + 1, folder: child });
      }
    } else if (subDirs.length > 0) {
      truncated = true;
    }
  }
  throwIfScanAborted(opts.signal);
  truncated ||= stack.length > 0;
  return { files: out, folders: folders.filter((folder) => !projectFolders.has(folder)), truncated, complete: !truncated && failedDirectories === 0 && failedFiles === 0,
    failedDirectories, failedFiles };
}

/** 保留原文件扫描接口，项目文件和独立资源搜索继续返回扁平列表。 */
export async function walkDirectoryFiles(
  rootDir: string,
  opts: AssetScanOptions & {
    maxFiles?: number; maxDepth?: number;
    excludedRootDirectories?: readonly string[]; excludedDirectories?: readonly string[];
    source?: 'project' | 'folder' | 'global'; projectId?: string;
  } = {},
): Promise<AssetFileEntry[]> {
  return (await scanDirectoryFiles(rootDir, opts)).files;
}

/** 一次扫描同时收集真实目录和文件，空目录也可浏览。 */
export async function listExternalFolderContents(
  roots: string[],
  opts: AssetScanOptions & { maxFilesPerFolder?: number; maxDepth?: number; maxDirectories?: number } = {},
): Promise<{ files: AssetFileEntry[]; folders: AssetFolderEntry[]; truncated: boolean }> {
  throwIfScanAborted(opts.signal);
  if (!isTauriEnv()) return { files: [], folders: [], truncated: false };
  const nativePathLookup = createScanNativeAssetPathLookup(opts.signal);
  const results = await Promise.all(roots.map(async (root) => {
    const withFolderRoot = (file: AssetFileEntry): AssetFileEntry => ({ ...file, source: 'folder', folderRoot: root });
    const result = await scanDirectoryFiles(root, {
      maxFiles: opts.maxFilesPerFolder, maxDepth: opts.maxDepth, maxDirectories: opts.maxDirectories,
      source: 'folder', signal: opts.signal,
      onFiles: opts.onFiles ? (batch) => opts.onFiles?.(batch.map(withFolderRoot)) : undefined,
    }, nativePathLookup);
    return { ...result, files: result.files.map(withFolderRoot) };
  }));
  throwIfScanAborted(opts.signal);
  return {
    files: results.flatMap((result) => result.files),
    folders: results.flatMap((result) => result.folders),
    truncated: results.some((result) => result.truncated),
  };
}

/** 列出登记的外部文件夹中的全部文件（递归，整体上限） */
export async function listExternalFolderFiles(
  folders: string[],
  opts: { maxFilesPerFolder?: number } = {},
): Promise<AssetFileEntry[]> {
  if (!isTauriEnv() || folders.length === 0) return [];
  const perFolder = opts.maxFilesPerFolder ?? 3000;
  const nativePathLookup = createScanNativeAssetPathLookup();
  const results = await Promise.all(
    folders.map(async (folder) => {
      if (!(await exists(folder).catch(() => false))) return [];
      const { files } = await scanDirectoryFiles(folder, { maxFiles: perFolder, source: 'folder' }, nativePathLookup);
      return files.map((f) => ({ ...f, source: 'folder' as const, folderRoot: folder }));
    }),
  );
  return results.flat();
}

/** 全局库以整个 file 根为复用范围。用户登记的外部文件夹仍然按指定目录复制。 */
async function saveLibraryOriginal(source: string | Uint8Array, name: string, directory: string, globalRoot?: string): Promise<string> {
  const publish = async (proof?: { bytes: number; sha256: string }) => {
    const path = await resolveUniqueDestPath(directory, name);
    if (typeof source !== 'string') {
      await writeFile(path, source, { createNew: true });
      return path;
    }
    const { copyLocalFileStreamed } = await import('../fileService');
    return (proof ? await copyLocalFileStreamed(source, path, { expectedContent: proof })
      : await copyLocalFileStreamed(source, path)).path;
  };
  if (!globalRoot) return publish();
  return (await withManagedOriginal({ root: globalRoot, scope: 'global', source, fileName: name }, publish)).path;
}

/** 选择本地文件（可多选）拷贝到指定资产目录；未指定时沿用全局 file 根目录。 */
export async function addAssetFilesToGlobal(
  selection: AssetFolderSelection = { kind: 'global' }, roots: readonly string[] = [],
): Promise<number> {
  if (!isTauriEnv()) return 0;
  const selected = await open({ multiple: true, title: '添加文件到资产库' });
  if (!selected) return 0;
  const paths = Array.isArray(selected) ? selected : [selected];
  const destDir = await resolveAssetFolderDirectory(selection, roots);
  const global = await getGlobalFilesDir();
  const managed = global && (selection.kind === 'global' || selection.kind === 'folder'
    && comparablePath(selection.rootPath) === comparablePath(global)) ? global : undefined;

  let count = 0;
  for (const src of paths) {
    try {
      const fileName = src.split(/[\\/]/).pop() || 'file';
      await saveLibraryOriginal(src, fileName, destDir, managed);
      count++;
    } catch (err) {
      console.error('Failed to add file to global:', src, err);
    }
  }
  return count;
}

/** 选择一个本地文件夹，返回其路径（仅登记引用，不拷贝） */
export async function pickAssetFolder(): Promise<string | null> {
  if (!isTauriEnv()) return null;
  const selected = await open({ directory: true, title: '添加本地文件夹' });
  if (typeof selected !== 'string') return null;
  if (await hasNativeAssetRootAncestor(selected) || await directoryHasNativeProjectBinding(selected)) {
    throw new Error('请在项目资源库中管理此文件夹');
  }
  return selected;
}

/** 将文件拷贝到全局永久目录 {baseDataDir}/file */
export async function saveToPermanent(filePath: string): Promise<string | null> {
  if (!isTauriEnv()) return null;
  const destDir = await ensureGlobalFilesDir();
  if (!destDir) return null;

  try {
    const fileName = filePath.split(/[\\/]/).pop() || 'file';
    return await saveLibraryOriginal(filePath, fileName, destDir, destDir);
  } catch (err) {
    console.error('Failed to save file to permanent:', filePath, err);
    return null;
  }
}

/**
 * 将 asset entry 保存到永久目录 — 支持磁盘文件和 data URL 两种来源
 * 节点和资产库的虚拟条目从 entry.assetUrl（data URL）解码写入。
 */
export async function saveAssetToPermanent(
  entry: AssetFileEntry,
): Promise<string | null> {
  if (!isTauriEnv()) return null;

  // 虚拟路径：从 data URL 解码写入
  if (entry.path.startsWith('virtual://') || entry.path.startsWith('node://')) {
    if (!entry.assetUrl || !entry.assetUrl.startsWith('data:')) return null;
    const destDir = await ensureGlobalFilesDir();
    if (!destDir) return null;

    try {
      const name = entry.name.split(/[\\/]/).pop();
      if (!name || name === '.' || name === '..') return null;
      const bytes = await decodeDataUrlBytesAsync(entry.assetUrl);
      return await saveLibraryOriginal(bytes, name, destDir, destDir);
    } catch (err) {
      console.error('Failed to save virtual asset to permanent:', entry.name, err);
      return null;
    }
  }

  // 真实磁盘路径
  return saveToPermanent(entry.path);
}

/** 删除全局资产的文件（移入回收站） */
export async function deletePermanentFile(filePath: string): Promise<void> {
  await moveToTrash(filePath, { throwOnError: true });
}
