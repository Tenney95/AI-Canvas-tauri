/** 原位升级保留 IndexedDB 备份。仅接续本作品的媒体回执，从不覆盖已进入目录的版本。 */
import { getNativeProjectOwner } from '../fs/core';
import { EXCHANGE, ROOTS, openNativeProjectDatabase, transact } from '../indexedDb/nativeProjectRepository';
import { projectStoreRead, projectStoreCommit } from './client';
import type { FolderProjectOverview } from './folderProjectRepository';
import type { ProjectReadQuery, ProjectWriteOp } from './types';

// 升级开始至登记路由之前，已发出的模型请求可能返回。让旧库写入等待该项目的切换结果。
export const inFlightUpgrades = new Map<string, Promise<boolean>>();

/** 画布作用域只使用已核验的项目映射，避免等待或写入另一个活动项目。 */
export function mediaUpgradeForScope(scope: string) {
  if (!inFlightUpgrades.size) return;
  const owner = scope.startsWith('p2-') ? scope : getNativeProjectOwner(scope);
  return owner ? inFlightUpgrades.get(owner) : undefined;
}

/** 限制每次跨 IPC 传输的大小。带密封下载信息的单条回执可能接近 12 MiB。 */
export async function readMediaPages(owner: string,
  filter: Omit<Extract<ProjectReadQuery, { op: 'exchangeQuery' }>, 'op' | 'recordKey' | 'pageAfter'>, limit?: number) {
  const result: MediaRow[] = [];
  let pageAfter = '';
  for (;;) {
    const rows = await projectStoreRead<MediaRow[]>(owner, { op: 'exchangeQuery', ...filter, pageAfter });
    if (!rows.length) return result;
    for (const row of rows) {
      if (typeof row?.projectId !== 'string' || row.projectId <= pageAfter) throw new Error('媒体回执分页顺序异常');
      pageAfter = row.projectId;
      result.push(row);
      if (limit !== undefined && result.length > limit) return result;
    }
  }
}

const migrationKey = 'media-receipts-v1';
const prefixes = new Map([
  ['native-media-task-v1', 'media-task:'], ['native-builtin-image-v1', 'builtin-image-task:'],
  ['native-workflow-v1', 'workflow-task:'], ['native-apimart-music-v1', 'apimart-music:'],
  ['native-character-image-v1', 'character-image-task:'], ['native-editor-media-v1', 'editor-task:'],
  ['native-output-history-v1', 'output-history:'], ['native-generated-image-ownership-v1', 'native-generated-image-ownership-v1:'],
]);
type MediaRow = {
  projectId: string; kind: string; ownerProjectId?: string; canvasId?: string; nodeId?: string;
  anchorNodeId?: string; operationId?: string; status?: string; binding?: MediaRow;
  origin?: { conversationId?: string; messageId?: string }; entry?: { id: string };
};

export function mediaExchangeWrite(owner: string, value: object): Extract<ProjectWriteOp, { op: 'putExchangeRecord' }> {
  const row = value as MediaRow;
  const source = row.kind === 'native-builtin-image-v1' ? row.binding : row;
  const prefix = prefixes.get(row.kind);
  const suffix = row.kind === 'native-output-history-v1' ? row.entry?.id
    : row.kind === 'native-character-image-v1' ? owner + ':' + row.operationId : source?.operationId;
  if (!prefix || !suffix || source?.ownerProjectId !== owner || row.projectId !== prefix + suffix) {
    throw new Error('媒体回执归属或记录键已变化');
  }
  return {
    op: 'putExchangeRecord', recordKey: row.projectId, kind: row.kind, canvasId: source.canvasId,
    nodeId: source.nodeId ?? source.anchorNodeId, status: row.status,
    conversationId: row.origin?.conversationId, messageId: row.origin?.messageId,
    payloadJson: JSON.stringify(row),
  };
}

/** 限定媒体命名空间，逐条筛选，绝不将别的作品或整个旧库装入内存。 */
async function readLegacyMedia(owner: string, root: string): Promise<ReturnType<typeof mediaExchangeWrite>[]> {
  const db = await openNativeProjectDatabase(false, {});
  if (!db) return [];
  try {
    return await transact(db, 'readonly', {}, async tx => {
      const project = await new Promise<{storageRootRef: string} | undefined>((resolve, reject) => {
        const query = tx.objectStore(ROOTS).get(owner);
        query.onsuccess = () => resolve(query.result);
        query.onerror = () => reject(query.error);
      });
      if (!project || project.storageRootRef !== root) return [];
      const result: ReturnType<typeof mediaExchangeWrite>[] = [];
      await Promise.all([...prefixes].map(([kind, prefix]) => new Promise<void>((resolve, reject) => {
        const request = tx.objectStore(EXCHANGE).openCursor(IDBKeyRange.bound(prefix, prefix + '\uffff'));
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return resolve();
          try {
            const value = cursor.value as MediaRow;
            if (value?.ownerProjectId === owner || value?.binding?.ownerProjectId === owner) {
              if (value.kind !== kind || value.projectId !== cursor.key) throw new Error('原媒体回执身份不完整');
              result.push(mediaExchangeWrite(owner, value));
            }
            cursor.continue();
          } catch (error) { reject(error); }
        };
      })));
      return result;
    }, [ROOTS, EXCHANGE]);
  } finally { db.close(); }
}

const pending = new Map<string, Promise<boolean>>();

export async function migrateMediaReceipts(overview: FolderProjectOverview): Promise<boolean> {
  const owner = overview.project?.id;
  if (!owner || !overview.meta.migratedFromIdbAt) return false;
  const running = pending.get(owner);
  if (running) return running;
  const migration = copyReceipts(overview);
  pending.set(owner, migration);
  try { return await migration; }
  finally { pending.delete(owner); }
}

async function copyReceipts(overview: FolderProjectOverview): Promise<boolean> {
  const { meta, project } = overview;
  if (!project || !meta.migratedFromIdbAt) return false;
  const owner = project.id;
  type Stage = { version: number; staging?: string[]; changeRevision?: number };
  const marker = await projectStoreRead<{ category: string; payload: Stage }[]>(owner, { op: 'projectKv', key: migrationKey });
  if (marker.length) {
    if (marker.length !== 1 || marker[0].category !== 'migration' || marker[0].payload?.version !== 1) {
      throw new Error('媒体回执迁移标记损坏');
    }
    if (!marker[0].payload.staging) return false;
    if (!Array.isArray(marker[0].payload.staging) || marker[0].payload.staging.some(key => typeof key !== 'string')) {
      throw new Error('媒体回执迁移进度损坏');
    }
  }
  // 仅本次升级写入、且之后目录未改动的临时副本可重新接续。已在目录独立更新过的结果永远优先。
  const stage = marker[0]?.payload;
  const staging = new Set(stage?.changeRevision === meta.changeRevision ? stage.staging : []);
  const legacy = await readLegacyMedia(owner, project.storageRootRef);
  const operations: ReturnType<typeof mediaExchangeWrite>[] = [];
  if (legacy.length) {
    const existing = new Set<string>();
    for (const kind of new Set(legacy.map(row => row.kind))) {
      const rows = await readMediaPages(owner, { kind });
      for (const row of rows) existing.add(row.projectId);
    }
    for (const row of legacy) if (!existing.has(row.recordKey) || staging.has(row.recordKey)) operations.push(row);
  }
  // 每批同事务记录临时副本的键，最后一批才替换为正式标记。
  let expectedChangeRevision = meta.changeRevision;
  let start = 0, bytes = 0;
  const encoder = new TextEncoder();
  const commit = async (end: number) => {
    const batch: ProjectWriteOp[] = operations.slice(start, end);
    const last = end === operations.length;
    if (!last) for (let i = start; i < end; i++) staging.add(operations[i].recordKey);
    const progress: Stage = last ? { version: 1 } : { version: 1, staging: [...staging], changeRevision: expectedChangeRevision + 1 };
    batch.push({ op: 'putProjectKv', key: migrationKey, category: 'migration', payloadJson: JSON.stringify(progress) });
    const result = await projectStoreCommit(owner, { expectedProjectEpoch: project.epoch, expectedChangeRevision,
      bumpChangeRevision: true, operations: batch });
    expectedChangeRevision = result.changeRevision;
    start = end;
    bytes = 0;
  };
  for (const [index, operation] of operations.entries()) {
    const size = encoder.encode(JSON.stringify(operation)).byteLength;
    if (index - start >= 4999 || (index > start && bytes + size > 48 * 1024 * 1024)) await commit(index);
    bytes += size;
  }
  await commit(operations.length);
  return true;
}
