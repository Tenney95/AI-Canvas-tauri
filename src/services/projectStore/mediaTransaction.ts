/** 媒体事务只提供业务需要的操作。目录工程读自己的快照，并以同一 changeRevision 条件提交整个批次。 */
import type { CanvasDocument, ProjectRecord } from '../../types/project';
import type { VideoEditorProjectRecord } from '../../types/videoEditor';
import {
  CANVASES, CONTENTS, EXCHANGE, REVISIONS, ROOTS, MEDIA_TASK_NODE_INDEX,
  MEDIA_TASK_MESSAGE_INDEX, MEDIA_TASK_STATUS_INDEX, assertNoPendingNativeSharedSync, isNativeCanvasId,
  isNativeProjectId, isNativeEpisodeId, openNativeProjectDatabase, readCanvasTarget, stringKeyPrefix, transact, type NativeProjectOptions,
} from '../indexedDb/nativeProjectRepository';
import { assertNativeRoot } from '../indexedDb/nativeProject/projectRepository';
import { computeCanvasGraphPatch } from './canvasDiff';
import { projectStoreCommit, projectStoreRead } from './client';
import { projectRootToWriteOp, rememberPersistedFolderCanvas, type FolderCanvasMeta, type FolderProjectOverview } from './folderProjectRepository';
import { inFlightUpgrades, mediaExchangeWrite, migrateMediaReceipts, readMediaPages } from './mediaMigration';
import {
  ensureFolderRegistryLoaded, getActiveFolderProjectId, isFolderStoreEnabled,
  isRegisteredFolderProject, resolveFolderProjectOwner,
} from './registryCache';
import type { ExpectedCanvasCondition, ProjectMetaSnapshot, ProjectWriteOp } from './types';

type MediaDatabase = { owner: string; legacy?: undefined; close(): void } | { legacy: IDBDatabase; sourceId?: string; owner?: undefined; close(): void };
type TaskFilter = { canvasId?: string; status?: string; nodeId?: string; conversationId?: string; messageId?: string };
type MediaTarget = Omit<Awaited<ReturnType<typeof readCanvasTarget>>, 'canvas'> & { canvas: FolderCanvasMeta };
type MediaInputs = Pick<CanvasDocument, 'nodes' | 'edges' | 'epoch' | 'revision'>;

export interface MediaTransaction {
  get(store: string, key: string): Promise<unknown>;
  put(store: string, row: object): Promise<void>;
  add(store: string, row: object): Promise<void>;
  prefix(prefix: string, limit?: number): Promise<unknown[]>;
  tasks(owner: string, filter: TaskFilter, limit: number): Promise<unknown[]>;
  assertWritable(owner: string): Promise<void>;
  canvasMeta(key: string): Promise<FolderCanvasMeta | undefined>;
  canvasInputs(key: string, nodeId: string, includeIncoming: boolean): Promise<MediaInputs>;
  target(owner: string, canvasId: string): Promise<MediaTarget>;
  fullTarget(owner: string, canvasId: string): ReturnType<typeof readCanvasTarget>;
}

export async function openMediaDatabase(id: string | undefined, options: NativeProjectOptions): Promise<MediaDatabase | null> {
  if (id && !options.factory && isFolderStoreEnabled()) {
    await ensureFolderRegistryLoaded();
    const owner = isNativeCanvasId(id) ? resolveFolderProjectOwner(id) : id;
    if (owner && isRegisteredFolderProject(owner)) return { owner, close() { /* 目录会话由项目生命周期持有。 */ } };
  }
  const legacy = await openNativeProjectDatabase(false, options);
  return legacy && { legacy, sourceId: options.factory ? undefined : id, close: () => legacy.close() };
}

function request<T>(input: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    input.onsuccess = () => resolve(input.result);
    input.onerror = () => reject(input.error ?? new Error('媒体任务账本读取失败'));
  });
}

function legacyTransaction(tx: IDBTransaction): MediaTransaction {
  let saved: CanvasDocument | undefined;
  async function canvasMeta(key: string) {
    if (saved?.id !== key) saved = await request(tx.objectStore(CANVASES).get(key));
    return saved;
  }
  return {
    canvasMeta,
    async canvasInputs(key) { return await canvasMeta(key) ?? invalid(); },
    get: (store, key) => request(tx.objectStore(store).get(key)),
    async put(store, row) {
      await request(tx.objectStore(store).put(row));
      if (store === CANVASES) saved = undefined;
    },
    async add(store, row) { await request(tx.objectStore(store).add(row)); },
    prefix: (prefix, limit) => request(tx.objectStore(EXCHANGE).getAll(
      IDBKeyRange.bound(prefix, prefix + '\uffff'), limit === undefined ? undefined : limit + 1)),
    tasks(owner, filter, limit) {
      const scope = ['native-media-task-v1', owner], store = tx.objectStore(EXCHANGE);
      const { canvasId, status, nodeId, conversationId, messageId } = filter;
      if (status) return request(store.index(MEDIA_TASK_STATUS_INDEX).getAll(
        canvasId ? [...scope, status, canvasId] : stringKeyPrefix([...scope, status]), limit + 1));
      if (canvasId && conversationId && messageId) return request(store.index(MEDIA_TASK_MESSAGE_INDEX)
        .getAll([...scope, canvasId, conversationId, messageId], limit + 1));
      const path = canvasId ? [...scope, canvasId] : scope;
      return request(store.index(MEDIA_TASK_NODE_INDEX).getAll(nodeId ? [...path, nodeId] : stringKeyPrefix(path), limit + 1));
    },
    assertWritable: owner => assertNoPendingNativeSharedSync(tx, owner),
    target: (owner, canvasId) => readCanvasTarget(tx, owner, canvasId),
    fullTarget: (owner, canvasId) => readCanvasTarget(tx, owner, canvasId),
  };
}

function invalid(): never { throw new Error('媒体任务与目录项目身份不一致'); }

type HistorySnapshot = { meta: ProjectMetaSnapshot; canvas: FolderCanvasMeta; storageRootRef: string };
class HistoryCanvasAdvanced extends Error {}

function sameCanvasIdentity(a: FolderCanvasMeta, b: FolderCanvasMeta) {
  return a.id === b.id && a.projectId === b.projectId && a.epoch === b.epoch && a.episodeId === b.episodeId
    && a.storageRootRef === b.storageRootRef && a.revisionScope === b.revisionScope;
}

function matchOwner(row: unknown, owner: string, key?: string): void {
  if (!row || typeof row !== 'object') return invalid();
  const value = row as { projectId?: string; ownerProjectId?: string; binding?: { ownerProjectId?: string } };
  if (key && value.projectId !== key) return invalid();
  if (value.projectId !== owner && (value.ownerProjectId ?? value.binding?.ownerProjectId) !== owner) return invalid();
}

class DirectoryMediaTransaction implements MediaTransaction {
  readonly operations: ProjectWriteOp[] = [];
  historySnapshot?: HistorySnapshot;
  private readonly canvases = new Map<string, Promise<CanvasDocument | null>>();
  private readonly inserted = new Set<string>();
  private updatedCanvas?: CanvasDocument;
  private expectedCanvas?: ExpectedCanvasCondition;
  private checkTransfers = false;
  private receiptsOnly = true;

  private readonly owner: string;
  private readonly overview: FolderProjectOverview;
  private readonly options: NativeProjectOptions;

  constructor(owner: string, overview: FolderProjectOverview, options: NativeProjectOptions) {
    this.owner = owner;
    this.overview = overview;
    this.options = options;
  }

  async canvasMeta(key: string) {
    const meta = this.overview.canvases.find(item => item.id === key);
    if (!meta) return undefined;
    if (meta.projectId !== this.owner || this.expectedCanvas && this.expectedCanvas.canvasId !== key) return invalid();
    this.expectedCanvas = { canvasId: key, expectedEpoch: meta.epoch, expectedRevision: meta.revision };
    return meta;
  }

  async canvasInputs(key: string, nodeId: string, includeIncoming: boolean) {
    const meta = await this.canvasMeta(key);
    if (!meta) return invalid();
    const inputs = await projectStoreRead<MediaInputs | null>(this.owner, {
      op: 'mediaCanvasInputs', canvasId: key, nodeId, includeIncoming,
    });
    if (!inputs || inputs.epoch !== meta.epoch || inputs.revision !== meta.revision) return invalid();
    return inputs;
  }

  private async canvas(key: string, historyRead = false) {
    const meta = await this.canvasMeta(key);
    if (!meta) return undefined;
    let promise = this.canvases.get(key);
    if (!promise) {
      promise = projectStoreRead<CanvasDocument | null>(this.owner, { op: 'canvasFull', canvasId: key });
      this.canvases.set(key, promise);
    }
    const canvas = await promise;
    if (!canvas || !sameCanvasIdentity(canvas, meta)) return invalid();
    if (historyRead) {
      const { project, meta: snapshot } = this.overview;
      if (!project || project.epoch !== snapshot.epoch || !Number.isSafeInteger(snapshot.changeRevision)
        || !Number.isSafeInteger(canvas.revision) || !Number.isSafeInteger(meta.revision)) return invalid();
      this.historySnapshot = { meta: snapshot, storageRootRef: project.storageRootRef, canvas: { ...meta, revision: canvas.revision } };
      if (canvas.revision > meta.revision) throw new HistoryCanvasAdvanced();
    }
    if (canvas.revision !== meta.revision) return invalid();
    return canvas;
  }

  async fullTarget(owner: string, canvasId: string) {
    const target = await this.target(owner, canvasId);
    const canvas = await this.canvas(canvasId);
    if (!canvas) return invalid();
    return { ...target, canvas };
  }

  async target(owner: string, canvasId: string) {
    const project = this.overview.project, canvas = await this.canvasMeta(canvasId);
    if (!project || owner !== this.owner || !canvas || !isNativeCanvasId(canvasId)) return invalid();
    const { episodes, canvases } = this.overview;
    const episode = episodes.find(item => item.canvasId === canvas.id) ?? null;
    const ids = new Set(canvases.map(item => item.id));
    assertNativeRoot(project);
    if (ids.size !== canvases.length || canvases.some(item => !isNativeCanvasId(item.id) || item.projectId !== owner)
      || project.lastOpenedCanvasId && !ids.has(project.lastOpenedCanvasId)
      || (project.kind === 'standalone'
        ? episodes.length !== 0 || ids.size !== 1 || canvas.episodeId !== null
        : project.kind !== 'series' || !episode || episode.id !== canvas.episodeId || episodes.length !== ids.size
          || new Set(episodes.map(item => item.canvasId)).size !== ids.size
          || new Set(episodes.map(item => item.id)).size !== ids.size
          || new Set(episodes.map(item => item.orderRank)).size !== ids.size
          || episodes.some(item => !isNativeEpisodeId(item.id) || !Number.isSafeInteger(item.orderRank) || item.orderRank < 0
            || item.projectId !== owner || !ids.has(item.canvasId)))) return invalid();
    return { project, canvas, episode };
  }

  async get(store: string, key: string): Promise<unknown> {
    if (store === CANVASES) return this.canvas(key, true);
    if (store === EXCHANGE) {
      if (key.startsWith('video-editor:')) {
        const id = key.slice('video-editor:'.length);
        const canvasId = id.slice(0, id.indexOf('::')), nodeId = id.slice(canvasId.length + 2);
        const records = await projectStoreRead<VideoEditorProjectRecord[]>(this.owner, { op: 'videoEditorProjects', canvasId, nodeId });
        const record = records.find(item => item.id === id && item.projectId === canvasId);
        return record && { projectId: key, kind: 'video-editor-v1', ownerProjectId: this.owner, canvasId, record };
      }
      const [row] = await projectStoreRead<unknown[]>(this.owner, { op: 'exchangeQuery', recordKey: key });
      if (row !== undefined) matchOwner(row, this.owner, key);
      return row;
    }
    if (key !== this.owner) return invalid();
    if (store === ROOTS) return this.overview.project;
    if (store === REVISIONS) return { projectId: key, changeRevision: this.overview.meta.changeRevision };
    if (store === CONTENTS) return projectStoreRead(this.owner, { op: 'projectContent' });
    return invalid();
  }

  async prefix(prefix: string, limit?: number) {
    const rows = await readMediaPages(this.owner, { prefix }, limit);
    for (const row of rows) matchOwner(row, this.owner);
    return rows;
  }

  async tasks(owner: string, filter: TaskFilter, limit: number) {
    if (owner !== this.owner) return invalid();
    const rows = await readMediaPages(owner, { kind: 'native-media-task-v1', ...filter }, limit);
    for (const row of rows) matchOwner(row, owner);
    return rows;
  }

  async add(store: string, row: object) {
    const key = (row as { projectId: string }).projectId;
    if (store !== EXCHANGE || this.inserted.has(key) || await this.get(store, key) !== undefined) return invalid();
    this.inserted.add(key);
    this.receiptsOnly = false;
    await this.put(store, row);
  }

  async put(store: string, row: object) {
    if (store === REVISIONS) {
      const revision = row as { projectId: string; changeRevision: number };
      if (revision.projectId !== this.owner || revision.changeRevision !== this.overview.meta.changeRevision + 1) return invalid();
      return; // 同批次的 bumpChangeRevision 统一递增一次。
    }
    if (store === EXCHANGE) {
      const item = row as { kind: string; ownerProjectId: string; canvasId: string; record: VideoEditorProjectRecord };
      if (item.kind !== 'video-editor-v1') {
        this.operations.push(mediaExchangeWrite(this.owner, row));
        return;
      }
      const { record, canvasId } = item;
      if (item.ownerProjectId !== this.owner || record.projectId !== canvasId || !record.id.startsWith(canvasId + '::')) return invalid();
      this.operations.push({ op: 'putVideoEditorProject', id: record.id, canvasId, nodeId: record.id.slice(canvasId.length + 2),
        updatedAt: record.updatedAt, payloadJson: JSON.stringify(record) });
    } else if (store === ROOTS) {
      const project = row as ProjectRecord;
      if (project.id !== this.owner || project.epoch !== this.overview.project?.epoch) return invalid();
      this.operations.push(projectRootToWriteOp(project));
    } else if (store === CANVASES) {
      const next = row as CanvasDocument, previous = await this.canvas(next.id);
      if (!previous || next.projectId !== this.owner || previous.epoch !== next.epoch || next.revision !== previous.revision + 1) return invalid();
      this.operations.push(computeCanvasGraphPatch({ canvasId: next.id, previous, next, nextRevision: next.revision, nextEpoch: next.epoch }));
      this.updatedCanvas = next;
    } else return invalid();
    this.receiptsOnly = false;
  }

  async assertWritable(owner: string) {
    if (owner !== this.owner || getActiveFolderProjectId() !== owner) return invalid();
    this.checkTransfers = true;
  }

  async finish(mode: IDBTransactionMode) {
    const { meta, project } = this.overview;
    if (!project || (this.operations.length && mode !== 'readwrite')) return invalid();
    if (this.checkTransfers && getActiveFolderProjectId() !== this.owner) return invalid();
    this.options.signal?.throwIfAborted();
    if (!this.operations.length && !this.checkTransfers) {
      const fresh = await projectStoreRead<ProjectMetaSnapshot>(this.owner, { op: 'meta' });
      if (this.historySnapshot && (fresh.projectId !== this.owner || fresh.epoch !== meta.epoch
        || !Number.isSafeInteger(fresh.changeRevision) || fresh.changeRevision < meta.changeRevision)) return invalid();
      return fresh.projectId === this.owner && fresh.changeRevision === meta.changeRevision && fresh.epoch === meta.epoch;
    }
    const receipt = await projectStoreCommit(this.owner, {
      expectedChangeRevision: meta.changeRevision, expectedProjectEpoch: project.epoch,
      ...(this.checkTransfers ? { requireNoPendingTransfer: true } : {}),
      expectedCanvas: this.expectedCanvas, bumpChangeRevision: this.operations.length > 0, operations: this.operations,
    }, { mediaReceipt: this.receiptsOnly && !this.checkTransfers && this.operations.length > 0 });
    if (receipt.projectId !== this.owner || receipt.changeRevision !== meta.changeRevision + (this.operations.length ? 1 : 0)) return invalid();
    if (this.updatedCanvas) rememberPersistedFolderCanvas(this.owner, this.updatedCanvas);
    return true;
  }
}

export async function transactMedia<T>(db: MediaDatabase, mode: IDBTransactionMode, options: NativeProjectOptions,
  work: (tx: MediaTransaction) => Promise<T>, stores: readonly string[], strict = false, onCommitted?: (result: T) => void): Promise<T> {
  options.signal?.throwIfAborted();
  if (db.legacy && mode === 'readwrite' && db.sourceId && isNativeProjectId(db.sourceId) && isFolderStoreEnabled()) {
    const upgrade = inFlightUpgrades.get(db.sourceId);
    if (upgrade) await upgrade;
    options.signal?.throwIfAborted();
    if (isRegisteredFolderProject(db.sourceId)) {
      return transactMedia({ owner: db.sourceId, close() {} }, mode, options, work, stores, strict, onCommitted);
    }
  }
  if (db.legacy) return transact(db.legacy, mode, options, tx => {
    if (strict && tx.durability !== 'strict') throw new Error('媒体回执需要严格耐久存储，未提交生成');
    return work(legacyTransaction(tx));
  }, stores, strict, onCommitted);

  const owner = db.owner;
  // 同一目录的回执共享 changeRevision，交错的读改写会耗尽彼此的版本重读次数。
  // 仅排队本窗口的本地事务。模型提交、查询、下载及文件验件均在事务外执行。
  const previous = folderMediaTails.get(owner) ?? Promise.resolve();
  const result = previous.then(() => transactFolderMedia(owner, mode, options, work, onCommitted));
  const tail = result.then(() => undefined, () => undefined);
  folderMediaTails.set(owner, tail);
  try { return await result; }
  finally { if (folderMediaTails.get(owner) === tail) folderMediaTails.delete(owner); }
}

// 不复用项目传输锁，目录移动等操作本身也需要读取媒体回执。
const folderMediaTails = new Map<string, Promise<void>>();

async function transactFolderMedia<T>(owner: string, mode: IDBTransactionMode, options: NativeProjectOptions,
  work: (tx: MediaTransaction) => Promise<T>, onCommitted?: (result: T) => void): Promise<T> {
  let previous: HistorySnapshot | undefined;
  // 只重算尚未提交的本地读写，不重试网络、文件 IO 或提交后的运行时投影。
  for (let attempt = 0; attempt < 3; attempt++) {
    options.signal?.throwIfAborted();
    let overview = await projectStoreRead<FolderProjectOverview>(owner, { op: 'projectOverview' });
    if (!isNativeProjectId(owner) || overview.project?.id !== owner || overview.meta.projectId !== owner) return invalid();
    if (previous) {
      // 历史读取期间可能恰好保存画布。只重读同一代项目中确已推进的快照，不再执行迁移。
      const { canvas } = previous;
      const current = overview.canvases.find(item => item.id === canvas.id);
      if (overview.meta.epoch !== previous.meta.epoch || overview.project.epoch !== previous.meta.epoch
        || overview.project.storageRootRef !== previous.storageRootRef
        || !Number.isSafeInteger(overview.meta.changeRevision) || overview.meta.changeRevision <= previous.meta.changeRevision
        || !current || !sameCanvasIdentity(current, canvas) || current.revision < canvas.revision) return invalid();
    } else if (overview.meta.migratedFromIdbAt && getActiveFolderProjectId() === owner && await migrateMediaReceipts(overview)) {
      overview = await projectStoreRead<FolderProjectOverview>(owner, { op: 'projectOverview' });
      if (overview.project?.id !== owner || overview.meta.projectId !== owner) return invalid();
    }
    const tx = new DirectoryMediaTransaction(owner, overview, options);
    let result: T;
    try { result = await work(tx); }
    catch (error) {
      if (mode !== 'readonly' || !(error instanceof HistoryCanvasAdvanced) || !tx.historySnapshot) throw error;
      previous = tx.historySnapshot;
      continue;
    }
    try {
      if (!await tx.finish(mode)) {
        if (mode === 'readonly') previous = tx.historySnapshot;
        continue;
      }
    } catch (error) {
      if (!tx.historySnapshot && attempt < 2 && error instanceof Error && 'code' in error && error.code === 'versionConflict') continue;
      throw error;
    }
    try { onCommitted?.(result); }
    catch (cause) { throw new Error('数据已提交，但本机视图投影失败；原回执已保留', { cause }); }
    return result;
  }
  throw new Error('原项目在媒体事务中已变化');
}
