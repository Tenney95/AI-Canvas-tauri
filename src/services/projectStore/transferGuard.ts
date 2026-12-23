import {
  openNativeProjectDatabase, readNativeProjectTransitionBlock, recoverAbandonedNativeImageMove,
  request, ROOTS, TRANSFER, transact,
  type NativeProjectOptions,
} from '../indexedDb/nativeProject/projectRepository';
import { projectStoreCommit, projectStoreRead } from './client';
import { parseFolderImageMove, recoverFolderImageMove, transferGuardKey } from './namedImageMove';
import {
  ensureFolderRegistryLoaded, getActiveFolderProjectId, isFolderStoreEnabled, isRegisteredFolderProject,
} from './registryCache';
import type { ProjectMetaSnapshot } from './types';

// 旧协议可能持有文件移动授权；目录库只存本作品的排他位，不复制原日志、路径或凭据。
const category = 'legacy-transfer';
type Owner = { id: string; epoch: number; storageRootRef: string };
type Guard = { key: string; category: string; payload: { version: number; projectId: string; storageRootRef: string } };
type Snapshot = { project: Owner | null; meta: ProjectMetaSnapshot };
const queues = new Map<string, Promise<void>>();

/** 主窗口串行化同一作品的旧协议建锁、升级和激活。结算只在原事务提交后入队。 */
export async function serializeProjectTransfers<T>(projectId: string, work: () => Promise<T>): Promise<T> {
  const previous = queues.get(projectId) ?? Promise.resolve();
  const result = previous.then(work);
  const tail = result.then(() => undefined, () => undefined);
  queues.set(projectId, tail);
  try { return await result; }
  finally { if (queues.get(projectId) === tail) queues.delete(projectId); }
}

async function readLegacyState(owner: Owner) {
  const db = await openNativeProjectDatabase(false, {});
  if (!db) return 'absent';
  try {
    return await transact(db, 'readonly', {}, async tx => {
      const root = await request(tx.objectStore(ROOTS).get(owner.id)) as Owner | undefined;
      if (!root || root.id !== owner.id || root.storageRootRef !== owner.storageRootRef) return 'absent';
      return await readNativeProjectTransitionBlock(tx, owner.id) ?? 'free';
    }, [ROOTS, TRANSFER]);
  } finally { db.close(); }
}

async function reconcile(owner: string, action: 'activate' | 'reserve' | 'settle', initial?: Snapshot, expectedRevision?: number) {
  // 独立副本重签后会保留原项目的 KV，不得把原项目的排他位用在新身份上。
  const key = transferGuardKey(owner);
  for (let attempt = 0; attempt < 3; attempt++) {
    const { project, meta } = attempt === 0 && initial ? initial
      : await projectStoreRead<Snapshot>(owner, { op: 'projectOverview' });
    if (!project || project.id !== owner || meta.projectId !== owner || !project.storageRootRef) {
      throw new Error('项目传输锁归属无效');
    }
    // 图片移动持有扫描文件引用时的版本，冲突重读也不能用新版本代替原证明。
    if (expectedRevision !== undefined && meta.changeRevision !== expectedRevision) return false;
    const existing = await projectStoreRead<Guard[]>(owner, { op: 'projectKv', key });
    const move = parseFolderImageMove(owner, existing);
    if (move) {
      if (move.storageRootRef !== project.storageRootRef) throw new Error('项目传输锁身份无效');
      // 旧协议的空日志无法证明目录里的移动已经结束。
      if (action === 'reserve') throw new Error('project-named-image-relocation-pending');
      if (action === 'activate' && await recoverFolderImageMove(move)) continue;
      return;
    }
    const guard = existing[0];
    if (existing.length && (existing.length !== 1 || guard?.key !== key || guard.category !== category
      || guard.payload?.version !== 1 || guard.payload.projectId !== owner
      || guard.payload.storageRootRef !== project.storageRootRef)) throw new Error('项目传输锁身份无效');
    if (!guard && !meta.migratedFromIdbAt && action === 'activate') return;
    let state = await readLegacyState(project);
    if (action === 'activate' && state === 'project-named-image-relocation-pending') {
      await recoverAbandonedNativeImageMove(owner, {}, 'directory-activation');
      state = await readLegacyState(project);
    }
    if (state === 'absent') {
      // 异机打开可没有旧备份，但不能用缺失的原库证明已解锁。
      if (action === 'reserve') throw new Error('项目传输锁来源无效');
      return;
    }
    const hold = action === 'reserve' || state !== 'free';
    if (hold === !!guard) return true;
    const payloadJson = JSON.stringify({ version: 1, projectId: owner, storageRootRef: project.storageRootRef });
    try {
      await projectStoreCommit(owner, {
        // 锁不是内容变更。原文件操作仍持有申请时的版本，生成在提交事务内直接检查此键。
        expectedProjectEpoch: project.epoch, expectedChangeRevision: meta.changeRevision, bumpChangeRevision: false,
        operations: [hold ? { op: 'putProjectKv', key, category, payloadJson } : { op: 'deleteProjectKv', key }],
      });
      return true;
    } catch (error) {
      if (attempt === 2 || !(error instanceof Error) || !('code' in error) || error.code !== 'versionConflict') throw error;
    }
  }
}

/** 调用方已持有项目队列，并在成功后才将目录标为活动。 */
export function reconcileOpeningTransferGuard(owner: string, snapshot?: Snapshot) {
  return reconcile(owner, 'activate', snapshot);
}

/** SQL 占位必须早于 IDB 事务。即使 prepare 失败也须重查，不能把其他未结操作的锁一起撤销。 */
export async function withLegacyTransferClaim<T>(
  owner: string, options: NativeProjectOptions, work: () => Promise<T>,
  snapshot?: { expectedRevision: number; onConflict: T },
): Promise<T> {
  if (options.factory || !isFolderStoreEnabled()) return work();
  return serializeProjectTransfers(owner, async () => {
    await ensureFolderRegistryLoaded();
    // 等候期间若已完成升级，旧库的移动申请即使版本数字碰巧相同也不能继续执行。
    if (snapshot && isRegisteredFolderProject(owner)) return snapshot.onConflict;
    if (!isRegisteredFolderProject(owner) || getActiveFolderProjectId() !== owner) return work();
    const reserved = await reconcile(owner, 'reserve', undefined, snapshot?.expectedRevision);
    if (snapshot && reserved === false) return snapshot.onConflict;
    try { return await work(); }
    finally {
      if (getActiveFolderProjectId() === owner) await reconcile(owner, 'settle');
    }
  });
}

/** 非活动作品不能抢占当前 SQLite 会话，重开时再核验；不受调用方已取消的 signal 影响。 */
export async function reconcileSettledTransfer(owner: string, options: NativeProjectOptions): Promise<void> {
  if (options.factory || !isFolderStoreEnabled()) return;
  await serializeProjectTransfers(owner, async () => {
    if (isRegisteredFolderProject(owner) && getActiveFolderProjectId() === owner) await reconcile(owner, 'settle');
  });
}
