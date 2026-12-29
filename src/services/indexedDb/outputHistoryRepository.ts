import type { HistoryQuery } from '../../types';
import { matchesHistoryQuery } from '../../utils/historyQuery';
import { localMediaUrlToPath } from '../../utils/mediaUrl';
import { stripVerbatimPrefix } from '../fs/core';
import { withRelocatedMedia } from './mediaRelocations';
import { deleteHistoryCursorEntries, deleteHistoryRecord, historyDeletionTransaction, nativeHistoryProjectionKey,
  projectHistoryRange, pruneProjectHistory } from './outputHistoryRetention';
import { openDB, STORE_HISTORY, STORE_METADATA } from './schema';
import { projectStoreCommit, projectStoreRead } from '../projectStore/client';
import { readFolderProjectOverview } from '../projectStore/folderProjectRepository';
import { getActiveFolderProjectId } from '../projectStore/registryCache';
import type { ProjectWriteOp } from '../projectStore/types';
import { safeExchangePath } from '../projectTransfer/projectExchangeDomain';
import {
  folderPutOutputHistory, folderOutputHistoryWrite,
  folderCountOutputHistory, folderQueryOutputHistory, folderReadOutputHistoryPage,
  resolvePortableScopeOwner,
} from '../projectStore/folderDomainRepository';

const FORGOTTEN_ASSET_PREFIX = 'forgotten-missing-asset:';
const FORGOTTEN_PATH_PREFIX = 'forgotten-missing-path:';
const FORGOTTEN_HISTORY_PREFIX = 'forgotten-missing-history:';
export const forgottenAssetKey = (assetId: string) => `${FORGOTTEN_ASSET_PREFIX}${encodeURIComponent(assetId)}`;
export const forgottenPathKey = (path: string) => `${FORGOTTEN_PATH_PREFIX}${encodeURIComponent(path)}`;
export const forgottenHistoryKey = (historyId: string) => `${FORGOTTEN_HISTORY_PREFIX}${encodeURIComponent(historyId)}`;
const MEDIA_HISTORY_TYPES = new Set(['ai-image', 'ai-animation', 'ai-panorama', 'ai-storyboard', 'ai-video', 'ai-audio',
  'source-image', 'source-video', 'source-audio']);

export function cleanupTimestamp(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  const timestamp = value && typeof value === 'object' && 'forgottenAt' in value ? value.forgottenAt : undefined;
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp < 0) {
    throw new Error('失效素材清理记录无效，请检查存储');
  }
  return timestamp;
}

/** Only output identity fields count; prompt text and input/reference fields are never matched. */
export function historyOutputKeys(record: HistoryRecord): string[] {
  const localKey = (reference: string | undefined) => {
    if (typeof reference !== 'string' || !reference.trim()) return undefined;
    const path = localMediaUrlToPath(reference) ?? reference;
    if (!/^[a-z]:[/\\]/i.test(path) && !path.startsWith('/') && !path.startsWith('\\\\')) return undefined;
    return imageHistoryReferenceKey(path);
  };
  // A saved copy owns its history even when its original remote/output URL is shared.
  if (typeof record.filePath === 'string' && record.filePath.trim()) {
    const path = localKey(record.filePath);
    return path ? [path] : [];
  }
  return [...new Set([record.mediaUrl, MEDIA_HISTORY_TYPES.has(record.nodeType) ? record.output : undefined]
    .map(localKey).filter((key): key is string => !!key))];
}

function withActiveHistory(tx: IDBTransaction, records: readonly HistoryRecord[], write: (active: HistoryRecord[]) => void): void {
  const paths = [...new Set(records.flatMap(historyOutputKeys))];
  const historyIds = [...new Set(records.map((record) => record.id))];
  if (!paths.length && !historyIds.length) { write([]); return; }
  const cutoffs = new Map<string, number>();
  const forgotten = new Set<string>();
  let remaining = paths.length + historyIds.length;
  const finish = () => {
    if (--remaining !== 0) return;
    write(records.filter((record) => !forgotten.has(record.id) && historyOutputKeys(record)
      .every((key) => !cutoffs.has(key) || record.timestamp > cutoffs.get(key)!)));
  };
  for (const historyId of historyIds) {
    const request = tx.objectStore(STORE_METADATA).get(forgottenHistoryKey(historyId));
    request.onsuccess = () => {
      if (request.result !== undefined) forgotten.add(historyId);
      finish();
    };
  }
  for (const path of paths) {
    const request = tx.objectStore(STORE_METADATA).get(forgottenPathKey(path));
    request.onsuccess = () => {
      try {
        const cutoff = cleanupTimestamp(request.result);
        if (cutoff !== undefined) cutoffs.set(path, cutoff);
        finish();
      } catch { tx.abort(); }
    };
  }
}

/** A cleared path must not recover its old prompt from an unchanged canvas node. */
export async function isAssetHistoryRecordActive(record: HistoryRecord): Promise<boolean> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_METADATA, 'readonly');
    let active = false;
    withActiveHistory(tx, [record], (records) => { active = records.length === 1; });
    tx.oncomplete = () => resolve(active);
    tx.onerror = tx.onabort = () => reject(new Error('失效素材清理读取失败'));
  });
}

// ============================================
// History CRUD — AI 输出历史记录
// ============================================

export interface HistoryRecord {
  id: string;
  projectId: string;
  nodeId: string;
  nodeLabel: string;
  timestamp: number;
  prompt: string;
  output: string;
  nodeType: string;
  model: string;
  provider: string;
  status: string;
  error?: string;
  mediaUrl?: string;
  filePath?: string;
  relativePath?: string;
  storageRootRef?: string;
  params?: Record<string, unknown>;
}

export interface HistoryPageCursor {
  timestamp: number;
  id: string;
}



export interface HistoryPage {
  records: HistoryRecord[];
  nextCursor: HistoryPageCursor | null;
  hasMore: boolean;
}

/** 图片身份比较仅使用完整路径/地址；不按文件名猜测来源。 */
export function imageHistoryReferenceKey(reference: string | undefined): string | undefined {
  if (!reference || reference.startsWith('data:') || reference.startsWith('blob:')) return undefined;
  const path = stripVerbatimPrefix(localMediaUrlToPath(reference) ?? reference);
  if (/^[a-z]:[/\\]/i.test(path) || path.startsWith('/') || path.startsWith('\\\\')) {
    const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
    return /^[a-z]:\//i.test(normalized) || normalized.startsWith('//') ? normalized.toLowerCase() : normalized;
  }
  // 普通网络地址保持查询参数与大小写，签名不同的地址不能推断为同一图片。
  return reference;
}

/** 预览时只读查询匹配的最新成功图片记录；不加载或切换 Store 历史面板。 */
export async function findImageHistoryByReferences(references: string[], projectId?: string, signal?: AbortSignal): Promise<HistoryRecord | null> {
  return findMediaHistoryByReferences(references, 'ai-image', projectId, signal);
}

export async function findVideoHistoryByReferences(references: string[], projectId?: string, signal?: AbortSignal): Promise<HistoryRecord | null> {
  return findMediaHistoryByReferences(references, 'ai-video', projectId, signal);
}

async function findMediaHistoryByReferences(references: string[], nodeType: 'ai-image' | 'ai-video', projectId?: string, signal?: AbortSignal): Promise<HistoryRecord | null> {
  const keys = new Set(references.map(imageHistoryReferenceKey).filter((key): key is string => !!key));
  if (!keys.size) return null;
  if (signal?.aborted) throw new DOMException('Preview closed', 'AbortError');
  if (projectId?.startsWith('c2-')) {
    const records = await getHistoryEntriesForExport(projectId);
    signal?.throwIfAborted();
    return records.find((record) => record.status === 'success'
      && (record.nodeType === nodeType || nodeType === 'ai-image' && record.nodeType === 'ai-animation')
      && [record.filePath, record.mediaUrl, record.output].some((reference) => {
        const key = imageHistoryReferenceKey(reference); return !!key && keys.has(key);
      })) ?? null;
  }
  const db = await openDB();
  if (signal?.aborted) throw new DOMException('Preview closed', 'AbortError');
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_HISTORY, STORE_METADATA], 'readonly');
    const store = tx.objectStore(STORE_HISTORY);
    const request = projectId
      ? store.index('projectId_timestamp_id').openCursor(projectHistoryRange(projectId), 'prev')
      : store.openCursor();
    let latest: HistoryRecord | null = null;
    let scanned = 0;
    const abort = () => { try { tx.abort(); } catch { /* 事务已结束 */ } };
    signal?.addEventListener('abort', abort, { once: true });
    tx.oncomplete = () => { signal?.removeEventListener('abort', abort); resolve(latest); };
    tx.onabort = () => {
      signal?.removeEventListener('abort', abort);
      reject(signal?.aborted ? new DOMException('Preview closed', 'AbortError') : tx.error ?? new Error('生成记录读取失败'));
    };
    request.onerror = () => { /* 由事务统一报告读取失败 */ };
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      if (++scanned > 100_000) {
        reject(new Error('生成记录过多，无法完成媒体来源查询'));
        abort(); return;
      }
      const record = cursor.value as HistoryRecord;
      if ((record.nodeType === nodeType || nodeType === 'ai-image' && record.nodeType === 'ai-animation') && record.status === 'success'
        && [record.filePath, record.mediaUrl, record.output].some((reference) => {
          const key = imageHistoryReferenceKey(reference); return !!key && keys.has(key);
        }) && (!latest || record.timestamp > latest.timestamp || record.timestamp === latest.timestamp && record.id > latest.id)) {
        withActiveHistory(tx, [record], (active) => {
          if (active.length) latest = record;
          cursor.continue();
        });
        return;
      }
      cursor.continue();
    };
    if (signal?.aborted) abort();
  });
}

const HISTORY_MIGRATION_PREFIX = 'output-history-v1:';

const projectionCategory = 'native-history-projection';
type HistoryChanges = Map<string, Extract<ProjectWriteOp, { op: 'putOutputHistory' | 'deleteOutputHistory' }> | null>;

async function folderHistoryConditions(owner: string, canvasId: string) {
  const overview = await readFolderProjectOverview(owner);
  const canvas = overview?.canvases.find((item) => item.id === canvasId);
  if (!overview?.project || overview.project.id !== owner || overview.meta.projectId !== owner || canvas?.projectId !== owner) {
    throw new Error('输出历史目标画布已变化');
  }
  return {
    migratedAt: overview.meta.migratedFromIdbAt,
    conditions: {
      expectedProjectEpoch: overview.project.epoch,
      expectedChangeRevision: overview.meta.changeRevision,
      expectedCanvas: { canvasId, expectedEpoch: canvas.epoch, expectedRevision: canvas.revision },
      bumpChangeRevision: true,
    },
  };
}

/** 同一条历史的消费凭据和可见记录不得拆批。升级旧工程时可能一次补记数千条已消费凭据。 */
async function commitFolderHistory(owner: string, conditions: Awaited<ReturnType<typeof folderHistoryConditions>>['conditions'],
  changes: HistoryChanges): Promise<void> {
  const { canvasId } = conditions.expectedCanvas;
  let { expectedChangeRevision } = conditions;
  const operations: ProjectWriteOp[] = [];
  for (const [id, operation] of changes) {
    if (operation) operations.push(operation);
    if (id.startsWith(`hist-native-${canvasId}-`)) {
      const key = nativeHistoryProjectionKey(id);
      operations.push({ op: 'putProjectKv', key, category: projectionCategory, payloadJson: JSON.stringify({ id: key, projectId: canvasId }) });
    }
    if (operations.length >= 4999) {
      const receipt = await projectStoreCommit(owner, { ...conditions, expectedChangeRevision, operations: operations.splice(0) });
      expectedChangeRevision = receipt.changeRevision;
    }
  }
  if (operations.length) await projectStoreCommit(owner, { ...conditions, expectedChangeRevision, operations });
}

/** 待下载项仍关联未完成的任务，不占用已完成历史的留存额度。 */
function pruneFolderHistory(existing: HistoryRecord[], combined: Map<string, HistoryRecord>, changes: HistoryChanges): boolean {
  const sorted = [...combined.values()].filter((entry) => entry.status !== 'download_pending')
    .sort((a, b) => b.timestamp - a.timestamp || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  if (sorted.length <= 16) return false;
  const stored = new Set(existing.map((row) => row.id));
  let removed = false;
  for (const { id } of sorted.slice(16)) {
    // 新到的旧结果直接跳过。若同 ID 原先就在库里，还需要删除旧行。
    if (stored.has(id)) {
      changes.set(id, { op: 'deleteOutputHistory', id });
      removed = true;
    } else changes.set(id, null);
  }
  return removed;
}

async function retainFolderHistory(owner: string, records: HistoryRecord[]): Promise<void> {
  const canvasId = records[0].projectId;
  const initial = await folderHistoryConditions(owner, canvasId);
  let { conditions } = initial;
  let conflicts = 0;
  let incoming = records;
  for (;;) {
    if (conditions.expectedProjectEpoch !== initial.conditions.expectedProjectEpoch
      || conditions.expectedCanvas.expectedEpoch !== initial.conditions.expectedCanvas.expectedEpoch
      || resolvePortableScopeOwner(canvasId) !== owner) throw new Error('输出历史目标画布已变化');
    const existing = await folderQueryOutputHistory(owner, { canvasId, limit: 5000 });
    if (existing.some((row) => row.projectId !== canvasId)) throw new Error('输出历史目标画布已变化');
    const combined = new Map(existing.map((row) => [row.id, row]));
    const changes: HistoryChanges = new Map();
    for (const record of incoming) {
      combined.set(record.id, record);
      changes.set(record.id, folderOutputHistoryWrite(record));
    }
    const removed = pruneFolderHistory(existing, combined, changes);
    try {
      await commitFolderHistory(owner, conditions, changes);
      // 旧工程可能超过单次查询上限。后续批次只清理超量项，不能再次写入已经提交的结果。
      if (existing.length < 5000 || !removed) return;
      incoming = [];
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'versionConflict' || ++conflicts > 2) throw error;
    }
    ({ conditions } = await folderHistoryConditions(owner, canvasId));
  }
}

/** 同一工程的分集共用变更版本。读取、合并和裁剪一起排队，避免并行任务互相覆盖。 */
const folderHistoryWrites = new Map<string, Promise<void>>();

async function writeFolderHistory(owner: string, records: HistoryRecord[]): Promise<void> {
  if (!records.some((row) => row.status === 'error' || row.nodeType === 'ai-text' && row.status === 'success')) {
    return folderPutOutputHistory(owner, records);
  }
  const previous = folderHistoryWrites.get(owner);
  const write = () => retainFolderHistory(owner, records);
  const result = previous ? previous.then(write) : write();
  const tail = result.then(() => undefined, () => undefined);
  folderHistoryWrites.set(owner, tail);
  try { await result; }
  finally { if (folderHistoryWrites.get(owner) === tail) folderHistoryWrites.delete(owner); }
}

/** 每次投影只处理原画布。文件核验期间可能发生清空或另一窗口投影，写入前必须再读标记。 */
async function folderNativeHistory(owner: string, records: HistoryRecord[], write: boolean): Promise<HistoryRecord[]> {
  const canvasId = records[0].projectId;
  const prefix = `hist-native-${canvasId}-`;
  if (records.some((entry) => entry.projectId !== canvasId || !entry.id.startsWith(prefix))) {
    throw new Error('新项目输出历史归属异常');
  }
  if (getActiveFolderProjectId() !== owner) return [];
  const { conditions, migratedAt } = await folderHistoryConditions(owner, canvasId);
  const markers = await projectStoreRead<Array<{ key: string; category: string; payload: { id: string; projectId: string } }>>(
    owner, { op: 'projectKv', category: projectionCategory, prefix: nativeHistoryProjectionKey(prefix) });
  const consumed = new Set(markers.filter((row) => row.category === projectionCategory && row.payload?.id === row.key
    && row.payload.projectId === canvasId).map((row) => row.key));
  const pending = records.filter((record) => !consumed.has(nativeHistoryProjectionKey(record.id)));
  if (!pending.length) return [];

  // 升级只复制了可见历史，已删除或裁剪的旧记录要沿用同画布消费凭据，不能因更换仓储而复活。
  const prior = migratedAt ? pending.filter((record) => record.timestamp <= migratedAt) : [];
  const legacyUnseen = new Set(prior.length ? await readUnprojectedHistory(prior, true) : []);
  const adopted = new Set(prior.filter((record) => !legacyUnseen.has(record)));
  const unseen = pending.filter((record) => !adopted.has(record));
  const changes: HistoryChanges = new Map([...adopted].map((record) => [record.id, null]));
  if (write && unseen.length) {
    const existing = await folderQueryOutputHistory(owner, { canvasId, limit: 5000 });
    if (existing.some((entry) => entry.projectId !== canvasId)) throw new Error('输出历史目标画布已变化');
    const combined = new Map(existing.map((entry) => [entry.id, entry]));
    const identity = (entry: HistoryRecord) => JSON.stringify([entry.nodeType, entry.storageRootRef, entry.relativePath]);
    const successes = new Set(existing.filter((entry) => entry.status === 'success').map(identity));
    for (const record of unseen) {
      if (!record.storageRootRef || !record.relativePath || safeExchangePath(record.relativePath) !== record.relativePath) {
        throw new Error('输出历史文件身份无效');
      }
      if (changes.has(record.id)) continue;
      changes.set(record.id, null);
      if (combined.has(record.id) || record.params?.originalInputUnavailable === true && successes.has(identity(record))) continue;
      combined.set(record.id, record);
      successes.add(identity(record));
      changes.set(record.id, folderOutputHistoryWrite(record));
    }
    pruneFolderHistory(existing, combined, changes);
  }
  await commitFolderHistory(owner, conditions, changes);
  return unseen;
}

async function deleteFolderHistory(owner: string, canvasId: string, query: { id?: string; nodeId?: string }) {
  const { conditions } = await folderHistoryConditions(owner, canvasId);
  const rows = await folderQueryOutputHistory(owner, { canvasId, nodeId: query.nodeId, limit: 5000 });
  const changes: HistoryChanges = new Map();
  for (const row of rows) {
    if (row.projectId !== canvasId || query.id !== undefined && query.id !== row.id
      || query.nodeId !== undefined && row.nodeId !== query.nodeId) continue;
    changes.set(row.id, { op: 'deleteOutputHistory', id: row.id });
  }
  await commitFolderHistory(owner, conditions, changes);
}

/** 先读消费标记，避免每次打开面板都重验已投影的媒体文件。 */
export async function getUnprojectedNativeOutputHistory(records: HistoryRecord[]): Promise<HistoryRecord[]> {
  if (!records.length) return [];
  const owner = resolvePortableScopeOwner(records[0].projectId);
  return owner ? folderNativeHistory(owner, records, false) : readUnprojectedHistory(records, false);
}

async function readUnprojectedHistory(records: HistoryRecord[], requireCanvas: boolean): Promise<HistoryRecord[]> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_METADATA, 'readonly');
    const unseen = new Set<string>();
    for (const record of records) {
      const request = tx.objectStore(STORE_METADATA).get(nativeHistoryProjectionKey(record.id));
      request.onsuccess = () => {
        if (request.result === undefined || requireCanvas && request.result?.projectId !== record.projectId) unseen.add(record.id);
      };
    }
    tx.oncomplete = () => resolve(records.filter((record) => unseen.has(record.id)));
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('新项目输出历史标记读取失败'));
  });
}

/** 历史与消费标记原子写入；删除、清空或16条裁剪后不得被outbox再次补回。 */
export async function putNativeOutputHistoryEntries(records: HistoryRecord[]): Promise<void> {
  if (!records.length) return;
  const owner = resolvePortableScopeOwner(records[0].projectId);
  if (owner) {
    await folderNativeHistory(owner, records, true);
    return;
  }
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_HISTORY, STORE_METADATA], 'readwrite');
    const store = tx.objectStore(STORE_HISTORY), metadata = tx.objectStore(STORE_METADATA);
    for (const record of records) {
      const request = metadata.get(nativeHistoryProjectionKey(record.id));
      request.onsuccess = () => {
        if (request.result !== undefined) return;
        const existing = store.index('projectId_timestamp_id').getAll(projectHistoryRange(record.projectId));
        existing.onsuccess = () => {
          // 导入已保存完整历史时，不再把相同文件的无原稿补记添加为第二条。
          const duplicate = (existing.result as HistoryRecord[]).some((entry) => entry.id === record.id
            || record.params?.originalInputUnavailable === true && entry.status === 'success'
              && entry.relativePath === record.relativePath && entry.storageRootRef === record.storageRootRef
              && entry.nodeType === record.nodeType);
          withActiveHistory(tx, [record], (active) => {
            if (!duplicate) for (const entry of active) store.put(entry);
            metadata.put({ id: nativeHistoryProjectionKey(record.id), projectId: record.projectId });
            pruneProjectHistory(store, record.projectId);
          });
        };
      };
    }
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('新项目输出历史投影失败'));
  });
}

async function syncNativeHistory(projectId: string): Promise<void> {
  // 前缀只减少旧项目开销；实际身份由新库只读查询确认，不创建或迁移任何项目。
  if (!projectId.startsWith('c2-')) return;
  const { syncNativeOutputHistory } = await import('../ai/nativeMedia/nativeOutputHistorySync');
  await syncNativeOutputHistory(projectId);
}

async function nativeHistoryView(projectId: string, records: HistoryRecord[]): Promise<HistoryRecord[]> {
  if (!projectId.startsWith('c2-')) return records;
  const { hydrateNativeOutputHistoryRecords } = await import('../ai/nativeMedia/nativeOutputHistorySync');
  return hydrateNativeOutputHistoryRecords(projectId, records);
}

async function trimProjectHistory(projectId: string): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = historyDeletionTransaction(db, projectId);
    pruneProjectHistory(tx.objectStore(STORE_HISTORY), projectId);
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('历史记录裁剪失败'));
  });
}

/** 保存单条历史记录 */
export async function putHistoryEntry(record: HistoryRecord): Promise<void> {
  const folderOwner = resolvePortableScopeOwner(record.projectId);
  if (folderOwner) {
    await writeFolderHistory(folderOwner, [record]);
    return;
  }
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_HISTORY, STORE_METADATA], 'readwrite');
    const store = tx.objectStore(STORE_HISTORY);
    withRelocatedMedia(tx, record, (next) => {
      withActiveHistory(tx, [next], (active) => {
        for (const entry of active) store.put(entry);
        if (active.length) pruneProjectHistory(store, record.projectId);
      });
    });
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('文件引用写入事务失败'));
  });
}

/** 导入旧节点历史时可新增记录。转换已入库的媒体时，带上读到的原记录以核对并发修改。 */
export async function putHistoryEntries(records: HistoryRecord[], originals?: readonly HistoryRecord[]): Promise<void> {
  if (records.length === 0) return;
  if (!originals) {
    const byCanvas = new Map<string, { owner: string; batch: HistoryRecord[] }>();
    const remaining: HistoryRecord[] = [];
    for (const record of records) {
      const owner = resolvePortableScopeOwner(record.projectId);
      if (owner) {
        const group = byCanvas.get(record.projectId) ?? { owner, batch: [] };
        group.batch.push(record);
        byCanvas.set(record.projectId, group);
      } else {
        remaining.push(record);
      }
    }
    for (const { owner, batch } of byCanvas.values()) {
      await writeFolderHistory(owner, batch);
    }
    if (remaining.length === 0) return;
    records = remaining;
  }
  const originalById = originals && new Map(originals.map((record) => [record.id, record]));
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_HISTORY, STORE_METADATA], 'readwrite');
    const store = tx.objectStore(STORE_HISTORY);
    withRelocatedMedia(tx, records, (next) => {
      withActiveHistory(tx, next, (active) => {
        if (originalById) {
          for (const record of active) {
            const original = originalById.get(record.id);
            if (!original) continue;
            const read = store.get(record.id);
            read.onsuccess = () => {
              const current = read.result as HistoryRecord | undefined;
              if (!current || current.projectId !== original.projectId || current.output !== original.output
                || current.mediaUrl !== original.mediaUrl || current.filePath !== original.filePath) return;
              store.put({ ...current, output: record.output, mediaUrl: record.mediaUrl, filePath: record.filePath });
            };
          }
          return;
        }
        for (const record of active) store.put(record);
        for (const projectId of new Set(active.map((record) => record.projectId))) pruneProjectHistory(store, projectId);
      });
    });
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('文件引用写入事务失败'));
  });
}

/** 删除单条历史记录 */
export async function deleteHistoryEntryFromDb(projectId: string, id: string): Promise<void> {
  const folderOwner = resolvePortableScopeOwner(projectId);
  if (folderOwner) {
    await deleteFolderHistory(folderOwner, projectId, { id });
    return;
  }
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = historyDeletionTransaction(db, projectId);
    const store = tx.objectStore(STORE_HISTORY);
    const request = store.get(id);
    request.onsuccess = () => {
      const record = request.result as HistoryRecord | undefined;
      if (record?.projectId === projectId) deleteHistoryRecord(store, projectId, id);
    };
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('历史记录清理失败'));
  });
}

/** 保留与 IndexedDB 一致的 Unicode 关键词匹配，收到足够的命中项就停止读取。 */
async function readFolderHistory(
  owner: string,
  canvasId: string,
  options: { query?: HistoryQuery; cursor?: HistoryPageCursor | null; take?: number; nodeId?: string },
): Promise<HistoryRecord[]> {
  const { query = {}, take = Infinity, nodeId } = options;
  const filtering = Boolean(query.nodeType || query.search?.trim());
  const records: HistoryRecord[] = [];
  let before = options.cursor ?? null;
  while (records.length < take) {
    const size = Math.min(256, Math.max(filtering ? 64 : 1, take - records.length));
    const batch = await folderReadOutputHistoryPage(owner, canvasId, size, before, nodeId);
    for (const record of batch) {
      if (filtering && !matchesHistoryQuery(record, query)) continue;
      records.push(record);
      if (records.length === take) return records;
    }
    if (batch.length < size) break;
    const last = batch[batch.length - 1];
    if (before && last.id === before.id) throw new Error('输出历史分页游标未前进');
    before = { timestamp: last.timestamp, id: last.id };
  }
  return records;
}

/** 按时间倒序读取一页历史；筛选在游标扫描期间完成，不保留未命中记录。 */
export async function getHistoryEntriesPage(
  projectId: string,
  limit: number,
  cursor: HistoryPageCursor | null = null,
  query: HistoryQuery = {},
): Promise<HistoryPage> {
  await syncNativeHistory(projectId);
  const folderOwner = resolvePortableScopeOwner(projectId);
  if (folderOwner) {
    const size = limit > 0 ? Math.ceil(limit) : 0;
    const pageRecords = await readFolderHistory(folderOwner, projectId, { cursor, query, take: size + 1 });
    const hasMore = pageRecords.length > size;
    if (hasMore) pageRecords.pop();
    const last = pageRecords.at(-1);
    return {
      records: await nativeHistoryView(projectId, pageRecords),
      nextCursor: hasMore && last ? { timestamp: last.timestamp, id: last.id } : null,
      hasMore,
    };
  }
  const db = await openDB();
  const page = await new Promise<HistoryPage>((resolve, reject) => {
    const tx = db.transaction([STORE_HISTORY, STORE_METADATA], 'readonly');
    const index = tx.objectStore(STORE_HISTORY).index('projectId_timestamp_id');
    const request = index.openCursor(projectHistoryRange(projectId, cursor), 'prev');
    const records: HistoryRecord[] = [];
    let nextCursor: HistoryPageCursor | null = null;
    let hasMore = false;
    tx.oncomplete = () => resolve({ records, nextCursor: hasMore ? nextCursor : null, hasMore });
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('生成记录读取失败'));

    request.onsuccess = () => {
      const current = request.result;
      if (!current) return;
      if (records.length >= limit) {
        hasMore = true;
        return;
      }

      const record = current.value as HistoryRecord;
      if (matchesHistoryQuery(record, query)) {
        withActiveHistory(tx, [record], (active) => {
          if (active.length) {
            records.push(record);
            nextCursor = { timestamp: record.timestamp, id: record.id };
          }
          current.continue();
        });
        return;
      }
      current.continue();
    };
    request.onerror = () => { /* 事务统一报告。 */ };
  });
  return { ...page, records: await nativeHistoryView(projectId, page.records) };
}

/** 仅在用户显式导出时扫描并返回全部匹配记录。 */
export async function getHistoryEntriesForExport(
  projectId: string,
  query: HistoryQuery = {},
): Promise<HistoryRecord[]> {
  await syncNativeHistory(projectId);
  const folderOwner = resolvePortableScopeOwner(projectId);
  if (folderOwner) {
    const filtered = await readFolderHistory(folderOwner, projectId, { query });
    return nativeHistoryView(projectId, filtered);
  }
  return nativeHistoryView(projectId, await readActiveIndexedHistory(projectId, query));
}

/** 读取仍有效的持久化记录。新导入在完成目录登记前不能解析本机展示地址。 */
export async function readActiveIndexedHistory(projectId: string, query: HistoryQuery = {}): Promise<HistoryRecord[]> {
  const db = await openDB();
  return new Promise<HistoryRecord[]>((resolve, reject) => {
    const tx = db.transaction([STORE_HISTORY, STORE_METADATA], 'readonly');
    const request = tx.objectStore(STORE_HISTORY)
      .index('projectId_timestamp_id')
      .openCursor(projectHistoryRange(projectId), 'prev');
    const records: HistoryRecord[] = [];
    tx.oncomplete = () => resolve(records);
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('生成记录读取失败'));
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      const record = cursor.value as HistoryRecord;
      if (matchesHistoryQuery(record, query)) {
        withActiveHistory(tx, [record], (active) => { records.push(...active); cursor.continue(); });
        return;
      }
      cursor.continue();
    };
    request.onerror = () => { /* 事务统一报告。 */ };
  });
}

/** 使用 nodeId 索引读取指定节点的全部历史记录，按生成时间倒序返回。 */
export async function getNodeHistoryEntries(projectId: string, nodeId: string): Promise<HistoryRecord[]> {
  await syncNativeHistory(projectId);
  const folderOwner = resolvePortableScopeOwner(projectId);
  if (folderOwner) {
    const records = await readFolderHistory(folderOwner, projectId, { nodeId });
    records.sort((left, right) => right.timestamp - left.timestamp || right.id.localeCompare(left.id));
    return nativeHistoryView(projectId, records);
  }
  const db = await openDB();
  const entries = await new Promise<HistoryRecord[]>((resolve, reject) => {
    const tx = db.transaction([STORE_HISTORY, STORE_METADATA], 'readonly');
    let records: HistoryRecord[] = [];
    const request = tx.objectStore(STORE_HISTORY)
      .index('projectId_nodeId')
      .getAll(IDBKeyRange.only([projectId, nodeId]));
    request.onsuccess = () => {
      withActiveHistory(tx, request.result as HistoryRecord[], (active) => {
        records = active.sort((left, right) => right.timestamp - left.timestamp || right.id.localeCompare(left.id));
      });
    };
    tx.oncomplete = () => resolve(records);
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('生成记录读取失败'));
  });
  return nativeHistoryView(projectId, entries);
}

export async function getHistoryEntryCount(projectId: string): Promise<number> {
  await syncNativeHistory(projectId);
  const folderOwner = resolvePortableScopeOwner(projectId);
  if (folderOwner) {
    return folderCountOutputHistory(folderOwner, projectId);
  }
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE_HISTORY, 'readonly')
      .objectStore(STORE_HISTORY)
      .index('projectId_timestamp_id')
      .count(projectHistoryRange(projectId));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function hasCompletedHistoryMigration(projectId: string): Promise<boolean> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE_METADATA, 'readonly')
      .objectStore(STORE_METADATA)
      .get(`${HISTORY_MIGRATION_PREFIX}${projectId}`);
    request.onsuccess = () => resolve(Boolean(request.result));
    request.onerror = () => reject(request.error);
  });
}

export async function markHistoryMigrationCompleted(projectId: string): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_METADATA, 'readwrite');
    tx.objectStore(STORE_METADATA).put({
      id: `${HISTORY_MIGRATION_PREFIX}${projectId}`,
      completedAt: Date.now(),
    });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/** 把 v14 及更早版本中可由节点 ID 确定归属的历史记录认领到当前项目。 */
export async function claimLegacyHistoryEntries(
  projectId: string,
  nodeIds: readonly string[],
): Promise<void> {
  const uniqueNodeIds = [...new Set(nodeIds)];
  if (uniqueNodeIds.length === 0) return;
  const db = await openDB();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_HISTORY, 'readwrite');
    const nodeIndex = tx.objectStore(STORE_HISTORY).index('nodeId');
    for (const nodeId of uniqueNodeIds) {
      const request = nodeIndex.openCursor(IDBKeyRange.only(nodeId));
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        const record = cursor.value as HistoryRecord & { projectId?: string };
        if (!record.projectId) cursor.update({ ...record, projectId });
        cursor.continue();
      };
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  await trimProjectHistory(projectId);
}

/** 清空指定项目的全部历史记录 */
export async function clearAllHistoryEntries(projectId: string): Promise<void> {
  await syncNativeHistory(projectId);
  const folderOwner = resolvePortableScopeOwner(projectId);
  if (folderOwner) {
    await deleteFolderHistory(folderOwner, projectId, {});
    return;
  }
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = historyDeletionTransaction(db, projectId);
    const store = tx.objectStore(STORE_HISTORY);
    const request = store
      .index('projectId_timestamp_id')
      .openKeyCursor(projectHistoryRange(projectId));
    deleteHistoryCursorEntries(store, projectId, request);
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('历史记录清理失败'));
  });
}

/** 使用 nodeId 索引批量删除指定节点的历史记录。 */
export async function deleteNodeHistoryEntries(projectId: string, nodeId: string): Promise<void> {
  await syncNativeHistory(projectId);
  const folderOwner = resolvePortableScopeOwner(projectId);
  if (folderOwner) {
    await deleteFolderHistory(folderOwner, projectId, { nodeId });
    return;
  }
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = historyDeletionTransaction(db, projectId);
    const store = tx.objectStore(STORE_HISTORY);
    const request = store
      .index('projectId_nodeId')
      .openKeyCursor(IDBKeyRange.only([projectId, nodeId]));
    deleteHistoryCursorEntries(store, projectId, request);
    request.onerror = () => reject(request.error);
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('节点历史记录清理失败'));
  });
}
