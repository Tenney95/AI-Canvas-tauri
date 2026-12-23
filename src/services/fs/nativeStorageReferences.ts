/** 新项目存储清理的只读引用材料；不创建数据库、不补写历史或回执。 */
import { isNativeProjectId, isNativeCanvasId, isNativeEpisodeId, isNativeCanvasPreviewRow } from '../indexedDb/nativeProject/projectRepository';
import { EXCHANGE, TRANSFER, RETIRED, openNativeProjectDatabase, transact } from '../indexedDb/nativeProjectRepository';
import { safeExchangePath } from '../projectTransfer/projectExchangeDomain';
import { localMediaUrlToPath } from '../../utils/mediaUrl';
import { parseChatImageReferences } from '../../utils/chatImageReference';
import { readNativeGeneratedImageOwnership } from '../indexedDb/nativeGeneratedImageOwnership';
import { projectStoreRead } from '../projectStore/client';
import { readFolderExportReferences } from '../projectStore/folderExportRepository';
import { readMediaPages } from '../projectStore/mediaMigration';
import { nativeImageMoveKey, readFolderImageMove } from '../projectStore/namedImageMove';
import { folderListVideoEditorProjects } from '../projectStore/folderDomainRepository';
import { ensureFolderRegistryLoaded, getRegisteredFolderEntries, isFolderStoreEnabled } from '../projectStore/registryCache';
import type { ProjectMetaSnapshot } from '../projectStore/types';
import { validateNativeVideoEditorRecord } from '../videoEditorRecordValidation';

export interface NativeStorageRetiredIdentity { id: string; projectId: string; kind: string }
export interface NativeStorageSnapshot {
  exchange: unknown[];
  transfers: unknown[];
  retired: NativeStorageRetiredIdentity[];
}

const MAX_ROWS = 100_000;
const MAX_VALUES = 2_000_000;
const MAX_TEXT = 64 * 1024 * 1024;
const MAX_DEPTH = 96;
const projectRowsBySnapshot = new WeakMap<NativeStorageSnapshot, ReadonlyMap<string, NativeStorageSnapshot>>();
const unavailable = (): never => { throw new Error('新项目存储引用读取不完整'); };
const object = (value: unknown): Record<string, unknown> | undefined => value && typeof value === 'object'
  && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value))
  ? value as Record<string, unknown> : undefined;
const request = <T>(value: IDBRequest<T>): Promise<T> => new Promise((resolve, reject) => {
  value.onsuccess = () => resolve(value.result);
  value.onerror = () => reject(value.error ?? new Error('新项目存储引用读取失败'));
});

/** 归属只能来自已登记的作品字段；命名空间前缀和画布 ID 不构成作品身份。 */
export function nativeStorageRowOwner(value: unknown): string {
  const row = object(value);
  if (!row) return unavailable();
  const candidates = [row.ownerProjectId, row.targetProjectId,
    isNativeProjectId(row.projectId) ? row.projectId : undefined,
    row.kind === 'native-asset-v1' ? object(row.record)?.projectId : undefined,
    object(row.binding)?.ownerProjectId].filter((id) => id !== undefined);
  if (!candidates.length || candidates.some((id) => !isNativeProjectId(id)) || new Set(candidates).size !== 1) return unavailable();
  return candidates[0] as string;
}

/** 未知协议/状态按整项保护；只有明确终态才开放普通文件清理。 */
export function nativeStorageRowPending(value: unknown): boolean {
  const row = object(value);
  if (!row) return true;
  if (row.kind === undefined && isNativeProjectId(row.projectId) && object(row.exchange)) return false;
  if (row.kind === 'native-media-task-v1' || row.kind === 'native-editor-media-v1') {
    return !['delivered', 'failed', 'reviewed'].includes(String(row.status));
  }
  if (row.kind === 'native-character-image-v1') return !['completed', 'failed', 'reviewed'].includes(String(row.status));
  if (row.kind === 'project-model-export') return !['registered', 'aborted'].includes(String(row.phase));
  if (row.kind === 'project-model-import' || row.kind === 'native-shared-sync') return !['finalized', 'aborted'].includes(String(row.phase));
  if (row.kind === 'native-content-recovery') return row.phase !== 'ready';
  if (row.kind === 'native-builtin-image-v1') {
    if (!['inline', 'submitted', 'failed'].includes(String(row.state)) || !Array.isArray(row.tasks)) return true;
    if (row.state === 'submitted' && !row.tasks.length) return true;
    return row.tasks.some((task) => !['completed', 'failed'].includes(String(object(task)?.state)));
  }
  if (row.kind === 'native-workflow-v1') {
    if (!Array.isArray(row.tasks) || !Array.isArray(row.submissions)) return true;
    return row.tasks.some((task) => !['completed', 'failed'].includes(String(object(task)?.state)))
      || row.submissions.some((submission) => !['submitted', 'completed', 'failed', 'not-started'].includes(String(object(submission)?.state)));
  }
  if (row.kind === 'native-apimart-music-v1') return ['lyrics', 'music'].some((key) =>
    !['completed', 'failed', 'not-started', 'not-needed'].includes(String(object(row[key])?.state)));
  if (row.kind === 'video-editor-lease-v1') return true;
  if (row.kind === 'native-generated-image-ownership-v1') return !readNativeGeneratedImageOwnership(row);
  return !['native-asset-v1', 'native-output-history-v1', 'video-editor-v1'].includes(String(row.kind));
}

/** 同一项目相同主键以目录为准；原位升级尚未迁移的旧任务仍然参与引用保护。 */
async function mergeFolderReferences(stores: unknown[][], signal?: AbortSignal,
  permit?: { projectId: string; canvasId: string; nonce: string }): Promise<void> {
  if (!isFolderStoreEnabled()) return permit ? unavailable() : undefined;
  await ensureFolderRegistryLoaded();
  const folders = getRegisteredFolderEntries();
  if (permit && !folders.some(item => item.projectId === permit.projectId)) return unavailable();
  if (!folders.length) return;
  const keys = ['projectId', 'operationId', 'id'];
  const authoritative = keys.map(() => new Map<string, unknown>());
  let count = 0;
  for (const { projectId } of folders) {
    signal?.throwIfAborted();
    const before = await projectStoreRead<ProjectMetaSnapshot>(projectId, { op: 'meta' });
    const [exchange, transfers, retired, editors, move, exports] = await Promise.all([
      readMediaPages(projectId, {}, MAX_ROWS) as Promise<unknown[]>,
      projectStoreRead<unknown[]>(projectId, { op: 'transferJournalQuery' }),
      projectStoreRead<unknown[]>(projectId, { op: 'retiredIds' }),
      folderListVideoEditorProjects(projectId),
      readFolderImageMove(projectId),
      readFolderExportReferences(projectId),
    ]);
    const after = await projectStoreRead<ProjectMetaSnapshot>(projectId, { op: 'meta' });
    signal?.throwIfAborted();
    if (before.projectId !== projectId || after.projectId !== projectId || !Number.isSafeInteger(before.changeRevision)
      || before.changeRevision !== after.changeRevision || before.epoch !== after.epoch) return unavailable();
    const rows = [exchange, transfers, retired];
    if (!Array.isArray(editors) || rows.some((values) => !Array.isArray(values))) return unavailable();
    for (const journal of exports) transfers.push(journal);
    if (permit?.projectId === projectId) {
      if (!move || move.placement !== 'working' || move.canvasId !== permit.canvasId || move.nonce !== permit.nonce) return unavailable();
    } else if (move) {
      // 其他扫描者必须把正在移动或尚未确认结果的项目视为受保护。
      transfers.push({ kind: 'native-named-image-move-v1', operationId: nativeImageMoveKey(projectId), projectId });
    }
    count += editors.length + exchange.length + transfers.length + retired.length;
    if (count > MAX_ROWS) return unavailable();
    // 剪辑工程在目录库中有独立表，沿用旧快照的外层字段以保留轨道和片段的文件引用。
    for (const record of editors) {
      if (!isNativeCanvasId(record?.projectId)) return unavailable();
      validateNativeVideoEditorRecord(record, record.projectId);
      exchange.push({ projectId: `video-editor:${record.id}`, kind: 'video-editor-v1', ownerProjectId: projectId,
        canvasId: record.projectId, record });
    }
    for (const [index, values] of rows.entries()) {
      for (const row of values) {
        const key = object(row)?.[keys[index]];
        if (typeof key !== 'string' || !key || nativeStorageRowOwner(row) !== projectId) return unavailable();
        const scoped = `${projectId}:${key}`;
        if (authoritative[index].has(scoped)) return unavailable();
        authoritative[index].set(scoped, row);
      }
    }
  }
  for (const [index, rows] of stores.entries()) {
    const current = authoritative[index];
    if (!current.size) continue;
    const retained = rows.filter((row) => {
      const key = object(row)?.[keys[index]];
      return typeof key !== 'string' || !current.has(`${nativeStorageRowOwner(row)}:${key}`);
    });
    stores[index] = [...retained, ...current.values()];
  }
}

/** 旧库各命名空间在同一事务读取。目录快照以变更版本核对，超限或身份异常均停止扫描。 */
export async function readNativeStorageSnapshot(options: { signal?: AbortSignal;
  ownedImageMove?: { projectId: string; canvasId: string; nonce: string } } = {}): Promise<NativeStorageSnapshot> {
  const database = await openNativeProjectDatabase(false, options);
  let rows: unknown[][] = [[], [], []];
  try {
    if (database) rows = await transact(database, 'readonly', options, async (tx) => {
      const stores = [EXCHANGE, TRANSFER, RETIRED].map((name) => tx.objectStore(name));
      const counts = await Promise.all(stores.map((store) => request(store.count())));
      if (counts.some((count) => !Number.isSafeInteger(count) || count < 0) || counts.reduce((sum, count) => sum + count, 0) > MAX_ROWS) return unavailable();
      const values = await Promise.all(stores.map((store) => request<unknown[]>(store.getAll())));
      if (values.some((group, index) => group.length !== counts[index])) return unavailable();
      return values;
    }, [EXCHANGE, TRANSFER, RETIRED]);
  } finally { database?.close(); }
  const permit = options.ownedImageMove;
  if (permit && isFolderStoreEnabled()) await ensureFolderRegistryLoaded();
  const folderPermit = permit && isFolderStoreEnabled() && getRegisteredFolderEntries().some(item => item.projectId === permit.projectId)
    ? permit : undefined;
  // 仅放行本次移动已核实的工作标记，其他并行操作继续参与保护。
  if (permit && !folderPermit) {
    const isOwnedFence = (value: unknown) => {
      const row = object(value);
      return isNativeProjectId(permit.projectId) && isNativeCanvasId(permit.canvasId) && row
        && Object.keys(row).length === 5 && row.kind === 'native-named-image-move-v1' && row.placement === 'working'
        && row.operationId === `native-named-image-move:${permit.projectId}` && row.canvasId === permit.canvasId && row.nonce === permit.nonce;
    };
    if (rows[1].filter(isOwnedFence).length !== 1) return unavailable();
    rows[1] = rows[1].filter((row) => !isOwnedFence(row));
  }
  await mergeFolderReferences(rows, options.signal, folderPermit);
  if (rows.reduce((sum, group) => sum + group.length, 0) > MAX_ROWS) return unavailable();
  const [rawExchange, transfers, rawRetired] = rows;
  // 仅含六个已知字段的内嵌封面没有磁盘引用；保留带扩展字段的记录供保护检查。
  const exchange = rawExchange.filter((row) => !(isNativeCanvasPreviewRow(row) && Object.keys(row).length === 6));
  assertBoundedMaterial([exchange, transfers, rawRetired], true);
  const retired = rawRetired.map((value): NativeStorageRetiredIdentity => {
    const row = object(value);
    if (!row || !isNativeProjectId(row.projectId) || typeof row.id !== 'string' || typeof row.kind !== 'string'
      || (row.kind === 'project' ? row.id !== row.projectId : row.kind === 'canvas' ? !isNativeCanvasId(row.id)
        : row.kind === 'episode' ? !isNativeEpisodeId(row.id) : true)) return unavailable();
    return Object.freeze({ ...row, id: row.id, projectId: row.projectId, kind: row.kind });
  });
  return indexNativeStorageSnapshot({ exchange, transfers, retired });
}

/** 索引只跟随这次只读事务的材料，下一份快照重新核对全部归属。 */
function indexNativeStorageSnapshot(snapshot: NativeStorageSnapshot): NativeStorageSnapshot {
  const byProject = new Map<string, NativeStorageSnapshot>();
  const rowsFor = (projectId: string) => {
    let rows = byProject.get(projectId);
    if (!rows) { rows = { exchange: [], transfers: [], retired: [] }; byProject.set(projectId, rows); }
    return rows;
  };
  for (const row of snapshot.exchange) rowsFor(nativeStorageRowOwner(row)).exchange.push(row);
  for (const row of snapshot.transfers) rowsFor(nativeStorageRowOwner(row)).transfers.push(row);
  for (const row of snapshot.retired) rowsFor(row.projectId).retired.push(row);
  Object.freeze(snapshot.exchange); Object.freeze(snapshot.transfers); Object.freeze(snapshot.retired);
  Object.freeze(snapshot);
  projectRowsBySnapshot.set(snapshot, byProject);
  return snapshot;
}

export function nativeStorageProjectRows(snapshot: NativeStorageSnapshot, projectId: string): NativeStorageSnapshot {
  if (!isNativeProjectId(projectId)) return unavailable();
  const indexed = projectRowsBySnapshot.get(snapshot);
  if (indexed) {
    const rows = indexed.get(projectId);
    // 跟原来的 filter 一样返回独立数组，调用方整理列表不会改坏索引。
    return { exchange: rows ? [...rows.exchange] : [], transfers: rows ? [...rows.transfers] : [], retired: rows ? [...rows.retired] : [] };
  }
  // 外部构造的材料可能仍会变化，不能把它当作已冻结的事务快照缓存。
  return { exchange: snapshot.exchange.filter((row) => nativeStorageRowOwner(row) === projectId),
    transfers: snapshot.transfers.filter((row) => nativeStorageRowOwner(row) === projectId),
    retired: snapshot.retired.filter((row) => row.projectId === projectId) };
}

export function nativeStorageProjectProtected(snapshot: NativeStorageSnapshot, projectId: string): boolean {
  const rows = nativeStorageProjectRows(snapshot, projectId);
  const terminalTasks = new Set(rows.exchange.flatMap((value) => {
    const row = object(value);
    return row?.kind === 'native-media-task-v1' && typeof row.operationId === 'string' && !nativeStorageRowPending(row)
      ? [row.operationId] : [];
  }));
  const pending = (value: unknown): boolean => {
    const row = object(value);
    if (row && ['native-builtin-image-v1', 'native-workflow-v1', 'native-apimart-music-v1'].includes(String(row.kind))) {
      const operationId = row.operationId ?? object(row.binding)?.operationId;
      // 主账本结束跟踪不会重写所有旧阶段；已结束的原操作不能永久阻塞项目清理。
      if (typeof operationId === 'string' && terminalTasks.has(operationId)) return false;
    }
    return nativeStorageRowPending(value);
  };
  return rows.exchange.some(pending) || rows.transfers.some(nativeStorageRowPending);
}

function assertBoundedMaterial(value: unknown, freeze = false): void {
  let count = 0, text = 0;
  const ancestors = new Set<object>();
  const walk = (item: unknown, depth: number): void => {
    if (++count > MAX_VALUES || depth > MAX_DEPTH) return unavailable();
    if (typeof item === 'string') { text += item.length; if (text > MAX_TEXT) return unavailable(); return; }
    if (!item || typeof item !== 'object') return;
    if (ancestors.has(item)) return unavailable();
    if (!Array.isArray(item) && !object(item)) return unavailable();
    ancestors.add(item);
    for (const child of Object.values(item)) walk(child, depth + 1);
    ancestors.delete(item);
    if (freeze) Object.freeze(item);
  };
  walk(value, 0);
}

function normalizedPath(value: string): string {
  const path = value.replace(/\\/g, '/').replace(/^\/\/\?\/UNC\//i, '//').replace(/^\/\/\?\//, '');
  if (path.includes('\0') || path.split('/').some((part) => part === '..')) return unavailable();
  const prefix = path.startsWith('//') ? '//' : path.startsWith('/') ? '/' : '';
  const result = prefix + path.split('/').filter((part) => part && part !== '.').join('/');
  return /^[a-z]:\//i.test(result) || result.startsWith('//') ? result.toLowerCase() : result;
}

const pathFields = new Set(['relativePath', 'imageRelativePath', 'filePath', 'imageFilePath', 'path',
  'resultPath', 'resultRelativePath', 'localRelativePath', 'copyPath', 'fromPath', 'toPath', 'destinationPath',
  'directorCaptureRelativePaths', 'directorCaptureFilePaths', 'output', 'mediaUrl', 'imageUrl', 'videoUrl', 'audioUrl',
  'thumbnailUrl', 'sourceUrl', 'url']);
const externalFields = new Set(['sourceRootRef', 'sourceRelativePath', 'sourcePath', 'sourceRef', 'sourceFiles',
  'sourceBackup', 'logicalRoot', 'logicalPath', 'bundle']);
const textNodeTypes = new Set(['ai-text', 'source-text', 'ai-markdown']);

/**
 * 本机字段按显式根继承，外部来源及 canonical bundle 不当成本机路径。
 * 素材索引本体保守保留，覆盖只用 assetId 的引用；没有登记的普通废弃原件仍可清理。
 */
export function collectNativeStorageReferences(value: unknown, roots: ReadonlyMap<string, string>, defaultRootRef: string,
  chatImages?: { rootRef: string; paths: ReadonlyMap<string, string> }): Set<string> {
  assertBoundedMaterial(value);
  if (!roots.has(defaultRootRef)) return unavailable();
  const paths = new Set<string>();
  const rootPath = (rootRef: string): string => {
    const root = roots.get(rootRef);
    if (!root) return unavailable();
    return normalizedPath(root);
  };
  const add = (value: string, rootRef: string): void => {
    if (!value) return;
    const local = localMediaUrlToPath(value) ?? value;
    if (/^(?:[a-z]:[/\\]|[/\\])/i.test(local)) { paths.add(normalizedPath(local)); return; }
    if (/^[a-z]:/i.test(local)) return unavailable();
    if (/^[a-z][a-z0-9+.-]*:/i.test(local)) return;
    const relative = safeExchangePath(local);
    paths.add(normalizedPath(`${rootPath(rootRef)}/${relative}`));
  };
  const walk = (item: unknown, inheritedRoot: string, field = '', textOutput = false): void => {
    if (typeof item === 'string') {
      if (chatImages && item.includes('@image{')) for (const { fileName } of parseChatImageReferences(item)) {
        add(chatImages.paths.get(fileName) ?? fileName, chatImages.rootRef);
      }
      if (pathFields.has(field) && !(field === 'output' && textOutput)) add(item, inheritedRoot);
      else if (localMediaUrlToPath(item) || /^(?:[a-z]:[/\\]|[/\\])/i.test(item)) add(item, inheritedRoot);
      return;
    }
    if (Array.isArray(item)) { for (const child of item) walk(child, inheritedRoot, field, textOutput); return; }
    const row = object(item);
    if (!row) return;
    let bound = inheritedRoot;
    for (const key of ['storageRootRef', 'rootRef', 'resultRootRef']) {
      const rootRef = row[key];
      if (rootRef === undefined) continue;
      if (typeof rootRef !== 'string' || !roots.has(rootRef)) return unavailable();
      bound = rootRef;
    }
    rootPath(bound);
    if (row.kind === 'native-asset-v1') {
      const record = object(row.record);
      if (!record || typeof record.rootRef !== 'string' || !roots.has(record.rootRef)) return unavailable();
      walk(record, record.rootRef);
      return;
    }
    // exchange 的文件根是来源逻辑 ID，只有 identities 显式映射后的路径属于本机。
    if (Array.isArray(row.identities) && Array.isArray(row.fileBindings) && row.bundle !== undefined) {
      const mapped = new Map<string, string>();
      for (const value of row.identities) {
        const identity = object(value);
        if (identity?.kind !== 'storage-root') continue;
        if (typeof identity.sourceId !== 'string' || typeof identity.localId !== 'string' || !roots.has(identity.localId)
          || mapped.has(identity.sourceId) && mapped.get(identity.sourceId) !== identity.localId) return unavailable();
        mapped.set(identity.sourceId, identity.localId);
      }
      for (const value of row.fileBindings) {
        const binding = object(value), root = binding && typeof binding.rootRef === 'string' ? mapped.get(binding.rootRef) : undefined;
        if (!root || typeof binding?.localRelativePath !== 'string') return unavailable();
        add(binding.localRelativePath, root);
      }
      return;
    }
    const outputIsText = textOutput || textNodeTypes.has(String(row.type)) || textNodeTypes.has(String(row.nodeType));
    for (const [key, child] of Object.entries(row)) {
      if (externalFields.has(key)) continue;
      walk(child, bound, key, outputIsText);
    }
    if (typeof row.sceneId === 'string' && row.sceneId) {
      const directory = safeExchangePath(`director/scenes/${row.sceneId}`);
      paths.add(`${rootPath(bound)}/${directory}/`);
    }
  };
  walk(value, defaultRootRef);
  return paths;
}
