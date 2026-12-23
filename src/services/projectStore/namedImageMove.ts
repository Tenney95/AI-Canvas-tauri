/** 目录项目的命名文件移动与旧协议共用排他键；目录授权和物理改名仍由原生命令处理。 */
import { isNativeCanvasId, NATIVE_PROJECT_UUID_PATTERN } from '../../types/project';
import type { NativeImageMovePermit } from '../indexedDb/nativeProject/projectRepository';
import { projectStoreCommit, projectStoreRead } from './client';
import type { FolderProjectOverview } from './folderProjectRepository';
import { migrateMediaReceipts, readMediaPages } from './mediaMigration';
import { getActiveFolderProjectId } from './registryCache';
import { serializeProjectTransfers } from './transferGuard';

export const nativeImageMoveKey = (id: string) => 'native-named-image-move:' + id;
export const transferGuardKey = (owner: string) => 'media-transfer-guard-v1:' + owner;
const category = 'named-image-move';
const noncePattern = new RegExp('^' + NATIVE_PROJECT_UUID_PATTERN + '$');
const pending = () => new Error('project-named-image-relocation-pending');
type Marker = NativeImageMovePermit & {
  version: 1;
  storageRootRef: string;
  canvasId: string;
  placement: 'working' | 'settled' | 'uncertain';
};
type Guard = { key: string; category: string; payload: unknown };
const retry = new Map<string, Marker>();
const live = new Map<string, { marker: Marker; revision: number }>();

export async function nativeImageProcessFence(projectId: string, action: 'claim' | 'recover', nonce?: string) {
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('relocate_native_named_image', { projectId, action, ...(nonce ? { nonce } : {}) });
}

export function parseFolderImageMove(owner: string, rows: Guard[]): Marker | undefined {
  if (!rows.length || rows.length === 1 && rows[0]?.category === 'legacy-transfer') return;
  const row = rows[0], marker = row?.payload as Marker | undefined;
  if (rows.length !== 1 || row?.key !== transferGuardKey(owner) || row.category !== category
    || !marker || Object.keys(marker).length !== 6 || marker.version !== 1 || marker.projectId !== owner
    || !isNativeCanvasId(marker.canvasId) || typeof marker.nonce !== 'string' || !noncePattern.test(marker.nonce)
    || typeof marker.storageRootRef !== 'string' || !marker.storageRootRef
    || !['working', 'settled', 'uncertain'].includes(marker.placement)) throw pending();
  return marker;
}

export async function readFolderImageMove(owner: string) {
  const rows = await projectStoreRead<Guard[]>(owner, { op: 'projectKv', key: transferGuardKey(owner) });
  return parseFolderImageMove(owner, rows);
}

/** 投影只能由本次工作回调发起，提交时 SQLite 还要在写事务内验证相同的锁和画布。 */
export function assertFolderImageProjection(owner: string, canvasId: string, permit: NativeImageMovePermit, revision: number) {
  const current = live.get(owner);
  if (!current || getActiveFolderProjectId() !== owner || permit.projectId !== owner || current.revision !== revision
    || current.marker.canvasId !== canvasId || current.marker.nonce !== permit.nonce) throw pending();
}

function put(marker: Marker) {
  return { op: 'putProjectKv' as const, key: transferGuardKey(marker.projectId), category, payloadJson: JSON.stringify(marker) };
}

/** 持有 Web Lock 和作品队列。原生线程确认退出后重读锁，绝不删除替换进来的其他操作。 */
async function transition(marker: Marker, outcome?: 'settled' | 'uncertain'): Promise<boolean> {
  const { projectId: owner } = marker;
  if (!outcome) {
    if (marker.placement !== 'settled') throw pending();
    try { await nativeImageProcessFence(owner, 'recover'); }
    catch { return false; }
  }
  // 后台回执也能推进项目版本。只重试同一锁的结算，绝不重试物理操作。
  for (let attempt = 0; ; attempt++) {
    const { project, meta } = await projectStoreRead<FolderProjectOverview>(owner, { op: 'projectOverview' });
    const current = await readFolderImageMove(owner);
    if (project?.id !== owner || meta.projectId !== owner || project.storageRootRef !== marker.storageRootRef
      || !current || current.placement !== marker.placement || current.nonce !== marker.nonce
      || current.canvasId !== marker.canvasId || current.storageRootRef !== marker.storageRootRef) throw pending();
    try {
      await projectStoreCommit(owner, {
        expectedProjectEpoch: project.epoch, expectedChangeRevision: meta.changeRevision, bumpChangeRevision: false,
        operations: [outcome ? put({ ...marker, placement: outcome }) : { op: 'deleteProjectKv', key: transferGuardKey(owner) }],
      });
      return true;
    } catch (error) {
      if (attempt === 2 || !(error instanceof Error) || !('code' in error) || error.code !== 'versionConflict') throw error;
    }
  }
}

/** 仅在激活队列内或本进程持有已结算凭据时调用。不得凭超时或旧库空记录解除未决移动。 */
export async function recoverFolderImageMove(marker: Marker): Promise<boolean> {
  if (marker.placement !== 'settled' || typeof navigator === 'undefined' || !navigator.locks) return false;
  const owner = marker.projectId;
  return navigator.locks.request(nativeImageMoveKey(owner), { ifAvailable: true }, async lock => {
    if (!lock) return false;
    const cleared = await transition(marker);
    if (cleared) retry.delete(owner);
    else retry.set(owner, marker);
    return cleared;
  });
}

export function retryFolderImageMove(owner: string) {
  const marker = retry.get(owner);
  if (!marker) return;
  return serializeProjectTransfers(owner, async () => {
    if (retry.get(owner) !== marker || getActiveFolderProjectId() !== owner) return;
    const current = await readFolderImageMove(owner);
    if (current?.nonce !== marker.nonce) retry.delete(owner);
    else await recoverFolderImageMove(marker);
  });
}

async function assertMediaIdle(owner: string) {
  const roles = await readMediaPages(owner, { prefix: 'character-image-task:' + owner + ':' }, 100_000);
  if (roles.length > 100_000 || roles.some(row => row.kind !== 'native-character-image-v1'
    || row.ownerProjectId !== owner || !['completed', 'failed', 'reviewed'].includes(row.status ?? ''))) {
    throw new Error('project-media-task-pending');
  }
  const tasks = await Promise.all(['native-media-task-v1', 'native-editor-media-v1'].flatMap(kind =>
    ['prepared', 'submitted', 'outcome-unknown'].map(status => readMediaPages(owner, { kind, status }, 0))));
  if (tasks.some(rows => rows.length)) throw new Error('project-media-task-pending');
}

async function reserve(owner: string, canvasId: string, revision: number, nonce: string, signal?: AbortSignal) {
  if (getActiveFolderProjectId() !== owner) return;
  const overview = await projectStoreRead<FolderProjectOverview>(owner, { op: 'projectOverview' });
  const { meta, project, canvases } = overview;
  const canvas = canvases.find(row => row.id === canvasId);
  if (project?.id !== owner || meta.projectId !== owner || meta.changeRevision !== revision
    || !project.storageRootRef || canvas?.projectId !== owner || await readFolderImageMove(owner)) return;
  // 未接续的旧任务也必须计入。接续推进版本后，原文件引用扫描已经过期，须重新扫描。
  if (meta.migratedFromIdbAt && await migrateMediaReceipts(overview)) return;
  await assertMediaIdle(owner);
  signal?.throwIfAborted();
  if (getActiveFolderProjectId() !== owner) return;
  const marker: Marker = { version: 1, projectId: owner, storageRootRef: project.storageRootRef, canvasId, nonce, placement: 'working' };
  try {
    await projectStoreCommit(owner, {
      expectedProjectEpoch: project.epoch, expectedChangeRevision: revision, requireNoPendingTransfer: true,
      expectedCanvas: { canvasId, expectedEpoch: canvas.epoch, expectedRevision: canvas.revision },
      bumpChangeRevision: false, operations: [put(marker)],
    });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'versionConflict') return;
    throw error;
  }
  return marker;
}

export async function withFolderImageMoveFence<T>(owner: string, canvasId: string, revision: number,
  work: (permit: NativeImageMovePermit) => Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  signal?.throwIfAborted();
  await retryFolderImageMove(owner);
  return navigator.locks.request(nativeImageMoveKey(owner), { ifAvailable: true }, async lock => {
    if (!lock || getActiveFolderProjectId() !== owner) return;
    const permit = Object.freeze({ projectId: owner, nonce: crypto.randomUUID() });
    let claimed = false;
    try {
      await nativeImageProcessFence(owner, 'claim', permit.nonce);
      claimed = true;
      const marker = await serializeProjectTransfers(owner, () => reserve(owner, canvasId, revision, permit.nonce, signal));
      if (!marker) return;
      let outcome: 'settled' | 'uncertain' = 'settled';
      try {
        signal?.throwIfAborted();
        if (getActiveFolderProjectId() !== owner) return;
        live.set(owner, { marker, revision });
        outcome = 'uncertain';
        const result = await work(permit);
        outcome = 'settled';
        return result;
      } finally {
        live.delete(owner);
        await serializeProjectTransfers(owner, async () => {
          await transition(marker, outcome);
          if (outcome !== 'settled') return;
          const settled: Marker = { ...marker, placement: outcome };
          retry.set(owner, settled);
          if (await transition(settled) || await transition(settled)) {
            retry.delete(owner);
            claimed = false;
          }
        });
      }
    } finally {
      if (claimed) await nativeImageProcessFence(owner, 'recover').catch(() => undefined);
    }
  });
}
