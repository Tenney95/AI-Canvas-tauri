import { cinemaBinding, modelFile } from '../../types/cinemaLibrary';
import { isOpenModelJob, type ModelJob } from '../../types/model3dJob';
import { openDB, STORE_METADATA } from './schema';

const key = (canvasId: string) => 'model3d-jobs:' + canvasId;
const safeId = /^[a-zA-Z0-9_-]{1,160}$/;
const digest = /^[0-9a-f]{64}$/;
const statuses = new Set(['unknown', 'pending', 'downloading', 'ready', 'incompatible',
  'expired', 'failed', 'published', 'applied', 'dismissed']);
const uint = (n: number) => Number.isSafeInteger(n) && n >= 0;
function invalid(): never { throw new Error('三维任务回执无效'); }

/** A strict allowlist. Neither request bodies nor provider URLs are part of a receipt. */
export function modelJob(value: ModelJob, canvasId: string): ModelJob {
  if (!value || value.version !== 1 || value.canvasId !== canvasId || !statuses.has(value.status)
    || ![value.id, value.ownerId, value.canvasId, value.nodeId, value.instanceId, value.profileId, value.connectionId]
      .every((id) => typeof id === 'string' && safeId.test(id))
    || ![value.inputHash, value.connectionHash].every((s) => typeof s === 'string' && digest.test(s))
    || ![value.revision, value.projectEpoch, value.canvasEpoch, value.createdAt].every(uint)
    || (value.faces !== undefined && (!uint(value.faces) || value.faces > 2000000))
    || !Array.isArray(value.sourceIds) || value.sourceIds.length > 8
    || value.sourceIds.some((s) => typeof s !== 'string' || !safeId.test(s))
    || (value.remoteId !== undefined && (typeof value.remoteId !== 'string' || !safeId.test(value.remoteId)))
    || (!value.remoteId && !['unknown', 'dismissed', 'failed'].includes(value.status))
    || (value.status === 'unknown' && !!value.remoteId)
    || (value.status === 'ready' && !value.candidate)
    || (['published', 'applied'].includes(value.status) && !value.adopted)
    || (value.credits !== undefined && !(Number.isFinite(value.credits) && value.credits >= 0))
    || (value.triangles !== undefined && !uint(value.triangles))) return invalid();
  const { id, revision, ownerId, projectEpoch, canvasEpoch, nodeId, instanceId, profileId, connectionId,
    inputHash, connectionHash, sourceIds, status, createdAt, remoteId, credits, triangles } = value;
  return { id, version: 1, revision, ownerId, projectEpoch, canvasId, canvasEpoch, nodeId, instanceId,
    profileId, connectionId, inputHash, connectionHash, sourceIds: [...sourceIds], status, createdAt,
    ...(value.faces && { faces: value.faces }), ...(remoteId && { remoteId }), ...(credits !== undefined && { credits }), ...(triangles !== undefined && { triangles }),
    ...(value.base && { base: cinemaBinding(value.base) }), ...(value.candidate && { candidate: modelFile(value.candidate, 'glb') }),
    ...(value.adopted && { adopted: cinemaBinding(value.adopted) }) };
}

function read(value: { id: string; jobs: ModelJob[] } | undefined, canvasId: string) {
  if (value === undefined) return [];
  if (!value || value.id !== key(canvasId) || !Array.isArray(value.jobs) || value.jobs.length > 64) return invalid();
  return value.jobs.map((row) => modelJob(row, canvasId));
}

export async function listModelJobs(canvasId: string): Promise<ModelJob[]> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE_METADATA, 'readonly').objectStore(STORE_METADATA).get(key(canvasId));
    request.onsuccess = () => {
      try { resolve(read(request.result, canvasId)); } catch (error) { reject(error); }
    };
    request.onerror = () => reject(request.error);
  });
}

/** Compare-and-set in one transaction. An outstanding billable job always survives trimming. */
export async function saveModelJob(job: ModelJob, current?: () => void): Promise<ModelJob> {
  const record = modelJob(job, job.canvasId);
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_METADATA, 'readwrite', { durability: 'strict' });
    const store = tx.objectStore(STORE_METADATA);
    const id = key(record.canvasId);
    const request = store.get(id);
    request.onsuccess = () => {
      try {
        current?.();
        const rows = read(request.result, record.canvasId);
        const old = rows.find((row) => row.id === record.id);
        if (old ? old.revision + 1 !== record.revision || old.instanceId !== record.instanceId
          || old.inputHash !== record.inputHash || old.nodeId !== record.nodeId || old.ownerId !== record.ownerId
          || old.connectionHash !== record.connectionHash || old.profileId !== record.profileId
          || old.connectionId !== record.connectionId || (old.remoteId && old.remoteId !== record.remoteId)
          : record.revision !== 0 || record.status !== 'unknown'
            || rows.some((row) => row.nodeId === record.nodeId && row.instanceId === record.instanceId && isOpenModelJob(row))) {
          throw new Error('三维建模任务已变化，请重新打开');
        }
        const others = rows.filter((item) => item.id !== record.id);
        const active = others.filter(isOpenModelJob);
        if (active.length >= 64) throw new Error('请先处理已有建模任务');
        const jobs = [record, ...active, ...others.filter((row) => !isOpenModelJob(row)).slice(0, Math.min(20, 63 - active.length))];
        store.put({ id, jobs });
      } catch (error) { reject(error); tx.abort(); }
    };
    tx.oncomplete = () => resolve(record);
    tx.onabort = () => reject(tx.error ?? new Error('无法保存三维任务回执'));
  });
}
