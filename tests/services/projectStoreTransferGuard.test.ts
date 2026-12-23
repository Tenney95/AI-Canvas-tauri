import { webcrypto } from 'node:crypto';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { activateRegisteredFolderProject } from '../../src/services/projectStore/folderProjectRepository';
import { forgetFolderRegistryEntry, getActiveFolderProjectId, setActiveFolderProjectId } from '../../src/services/projectStore/registryCache';
import type { ProjectCommitBatch, ProjectReadQuery } from '../../src/services/projectStore/types';
import {
  createNativeProject, openNativeProjectDatabase, request, TRANSFER, transact, withNativeImageMoveFence,
} from '../../src/services/indexedDb/nativeProject/projectRepository';
import { abortNativeProjectUpdate } from '../../src/services/indexedDb/nativeProject/transferRepository';
import { prepareNativeSharedAssetSync } from '../../src/services/indexedDb/nativeSharedAssetSyncRepository';

const ipc = vi.hoisted(() => ({ read: vi.fn(), commit: vi.fn(), open: vi.fn(), list: vi.fn() }));
vi.mock('../../src/services/projectStore/client', async original => ({
  ...await original<typeof import('../../src/services/projectStore/client')>(),
  projectStoreRead: ipc.read, projectStoreCommit: ipc.commit,
  projectStoreRegisterOpen: ipc.open, projectStoreList: ipc.list,
}));

const projectId = 'p2-00000000-0000-4000-8000-000000000031';
const otherId = 'p2-00000000-0000-4000-8000-000000000032';
const canvasId = 'c2-00000000-0000-4000-8000-000000000033';
const operationId = '00000000-0000-4000-8000-000000000034';
const key = 'media-transfer-guard-v1:' + projectId;
const entry = { projectId, storageFormat: 'folder-v1' };
let marker: { key: string; category: string; payload: unknown } | undefined;
let meta: { projectId: string; epoch: number; changeRevision: number; migratedFromIdbAt?: number };
let project: { id: string; epoch: number; storageRootRef: string };

async function transfer(row: object) {
  const db = await openNativeProjectDatabase(false, {});
  try {
    await transact(db!, 'readwrite', {}, async tx => {
      await request(tx.objectStore(TRANSFER).put({ projectId, operationId, ...row }));
    }, [TRANSFER]);
  } finally { db?.close(); }
}

function commit(owner: string, batch: ProjectCommitBatch) {
  expect(owner).toBe(projectId);
  expect(batch).toMatchObject({ expectedChangeRevision: meta.changeRevision, expectedProjectEpoch: meta.epoch });
  for (const op of batch.operations) {
    if (op.op === 'putProjectKv' && op.key === key) marker = { key, category: op.category, payload: JSON.parse(op.payloadJson) };
    else if (op.op === 'deleteProjectKv' && op.key === key) marker = undefined;
    else throw new Error('unexpected write');
  }
  if (batch.bumpChangeRevision) meta.changeRevision++;
  return { projectId, changeRevision: meta.changeRevision };
}

beforeEach(async () => {
  const factory = new IDBFactory();
  vi.stubGlobal('crypto', webcrypto);
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  vi.stubGlobal('indexedDB', factory);
  vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke: vi.fn(async () => undefined) } });
  project = (await createNativeProject({ projectId, canvasId, name: 'Transfer' }, { factory })).project;
  meta = { projectId, epoch: project.epoch, changeRevision: 19, migratedFromIdbAt: 1 };
  marker = undefined;
  ipc.list.mockReset().mockResolvedValue([entry]);
  ipc.open.mockReset().mockResolvedValue({ entry, manifest: {} });
  ipc.read.mockReset().mockImplementation(async (owner: string, query: ProjectReadQuery) => {
    expect(owner).toBe(projectId);
    if (query.op === 'projectOverview') return { meta: { ...meta }, project, canvases: [], episodes: [] };
    if (query.op === 'meta') return { ...meta };
    if (query.op === 'projectKv' && query.key === key) return marker ? [structuredClone(marker)] : [];
    throw new Error('unexpected read: ' + query.op);
  });
  ipc.commit.mockReset().mockImplementation(commit);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  forgetFolderRegistryEntry(projectId);
  setActiveFolderProjectId(null);
});

it.each([
  { kind: 'native-shared-sync', phase: 'prepared' },
  { kind: 'native-project-update', phase: 'prepared' },
  { kind: 'project-model-import', mode: 'update-existing', phase: 'db_committed' },
  { kind: 'project-model-import', mode: 'restore-content', phase: 'media_ready' },
  { kind: 'native-shared-sync' },
])('AC-5 mirrors unfinished $kind/$mode/$phase at activation', async row => {
  await transfer({ ...row, secret: 'never-copy-old-payload' });
  await activateRegisteredFolderProject(projectId);
  expect(marker?.key).toBe(key);
  expect(JSON.stringify(marker)).not.toContain('never-copy-old-payload');
});

it('AC-5 guards the unindexed image move even after a restart', async () => {
  await transfer({ projectId: undefined, operationId: 'native-named-image-move:' + projectId,
    kind: 'native-named-image-move-v1', canvasId, placement: 'uncertain', nonce: operationId });
  await activateRegisteredFolderProject(projectId);
  expect(marker?.key).toBe(key);
});

it('AC-5 leaves unrelated operations alone and opens a new directory without IDB', async () => {
  await transfer({ kind: 'native-shared-sync', phase: 'prepared', projectId: otherId });
  await transfer({ operationId: 'export', kind: 'project-model-export', phase: 'registered' });
  await transfer({ operationId: 'snapshot', kind: 'native-content-recovery', phase: 'ready' });
  await transfer({ operationId: 'import', kind: 'project-model-import', mode: 'import-new', phase: 'prepared' });
  await transfer({ operationId: 'done', kind: 'native-shared-sync', phase: 'aborted' });
  await activateRegisteredFolderProject(projectId);
  expect(marker).toBeUndefined();
  setActiveFolderProjectId(null);
  delete meta.migratedFromIdbAt;
  const openDb = vi.spyOn(indexedDB, 'open');
  await activateRegisteredFolderProject(projectId);
  expect(openDb).not.toHaveBeenCalled();
});

it('AC-6 keeps the project frozen until the last transfer is settled, even across a switch', async () => {
  await transfer({ kind: 'project-model-import', id: operationId, mode: 'restore-content', phase: 'prepared', sequence: 0 });
  await transfer({ kind: 'native-shared-sync', operationId: 'sync', phase: 'prepared' });
  await activateRegisteredFolderProject(projectId);
  await abortNativeProjectUpdate(operationId);
  expect(marker?.key).toBe(key);
  setActiveFolderProjectId(otherId);
  await transfer({ kind: 'native-shared-sync', operationId: 'sync', phase: 'finalized' });
  expect(marker?.key).toBe(key);
  await activateRegisteredFolderProject(projectId);
  expect(marker).toBeUndefined();
});

it('AC-6 reserves before preparing IDB and reconciles rejected and racing claims', async () => {
  await activateRegisteredFolderProject(projectId);
  const input = { projectId, operationId, expectedProjectEpoch: project.epoch,
    expectedAssetsRevision: 0, expectedLibrary: undefined, receiptDigest: 'a'.repeat(64) };
  ipc.commit.mockImplementationOnce(() => { throw new Error('disk full'); });
  await expect(prepareNativeSharedAssetSync(input)).rejects.toThrow('disk full');
  await expect(prepareNativeSharedAssetSync({ ...input, expectedAssetsRevision: 8 })).rejects.toThrow();
  expect(marker).toBeUndefined();
  ipc.commit.mockImplementationOnce(() => {
    meta.changeRevision++;
    throw Object.assign(new Error('versionConflict'), { code: 'versionConflict' });
  });
  const results = await Promise.allSettled([prepareNativeSharedAssetSync(input),
    prepareNativeSharedAssetSync({ ...input, operationId: crypto.randomUUID() })]);
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
  expect(marker?.key).toBe(key);
});

it('AC-6 will not clear an old lock whose owning root cannot be verified', async () => {
  await transfer({ kind: 'native-shared-sync', phase: 'prepared' });
  await activateRegisteredFolderProject(projectId);
  expect(marker?.key).toBe(key);
  await transfer({ kind: 'native-shared-sync', phase: 'aborted' });
  project = { ...project, storageRootRef: 'other' };
  setActiveFolderProjectId(null);
  await expect(activateRegisteredFolderProject(projectId)).rejects.toThrow();
  expect(marker?.key).toBe(key);
  expect(getActiveFolderProjectId()).toBeNull();
});

it('AC-6 rechecks an inactive settlement on reopen without writing into the active project', async () => {
  await transfer({ kind: 'project-model-import', id: operationId, mode: 'update-existing', phase: 'prepared', sequence: 0 });
  await activateRegisteredFolderProject(projectId);
  expect(marker?.key).toBe(key);
  setActiveFolderProjectId(otherId);
  await abortNativeProjectUpdate(operationId);
  expect(ipc.commit).toHaveBeenCalledTimes(1);
  await activateRegisteredFolderProject(projectId);
  expect(marker).toBeUndefined();
  expect(ipc.commit).toHaveBeenCalledTimes(2);
});

it('AC-6 reserves the move until the physical owner releases it and recovers verified settled locks', async () => {
  const invoke = vi.fn(async () => undefined);
  vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke } });
  vi.stubGlobal('navigator', { locks: {
    request: (name: string, _opts: LockOptions, callback: (lock: Lock) => Promise<unknown>) => callback({ name, mode: 'exclusive' }),
  } });
  await transfer({ projectId: undefined, operationId: 'native-named-image-move:' + projectId,
    kind: 'native-named-image-move-v1', canvasId, placement: 'settled', nonce: operationId });
  await activateRegisteredFolderProject(projectId);
  expect(invoke).toHaveBeenCalledWith('relocate_native_named_image', { projectId, action: 'recover' }, undefined);
  expect(marker).toBeUndefined();
  const nonce = process.env.MEDIA_TEST_NONCE ?? 'guard-test';
  meta.changeRevision = 0;
  const result = await withNativeImageMoveFence(projectId, canvasId, meta.changeRevision, async () => {
    expect(meta.changeRevision).toBe(0);
    expect(marker?.key).toBe(key);
    return nonce;
  });
  expect(result).toBe(nonce);
  expect(marker).toBeUndefined();
  expect(meta.changeRevision).toBe(0);
  const staleMove = vi.fn(async () => nonce);
  ipc.commit.mockImplementationOnce(() => {
    meta.changeRevision++;
    throw Object.assign(new Error('versionConflict'), { code: 'versionConflict' });
  });
  expect(await withNativeImageMoveFence(projectId, canvasId, 0, staleMove)).toBeUndefined();
  expect(staleMove).not.toHaveBeenCalled();
  expect(marker).toBeUndefined();
  console.info('TRANSFER_FENCE_RELEASED', result);
});

it('AC-6 cannot reactivate a stale project after a switch during the lock check', async () => {
  ipc.read.mockImplementationOnce(async () => {
    setActiveFolderProjectId(otherId);
    return { meta, project };
  });
  await expect(activateRegisteredFolderProject(projectId)).rejects.toThrow('已切换项目');
  expect(getActiveFolderProjectId()).toBe(otherId);
});

it('AC-6 hands off an existing upgrade without taking the foreground back from a later project', async () => {
  const registry = await import('../../src/services/projectStore/registryCache');
  const { upgradeLegacyNativeProjectToFolder } = await import('../../src/services/projectStore/legacyNativeUpgrade');
  ipc.list.mockResolvedValueOnce([]);
  await registry.refreshFolderRegistryCache();
  await transfer({ kind: 'native-shared-sync', phase: 'prepared' });
  ipc.read.mockImplementation(async (owner: string, query: ProjectReadQuery) => {
    expect(owner).toBe(projectId);
    if (query.op === 'projectOverview') return { meta, project, canvases: [{ id: canvasId }], episodes: [] };
    if (query.op === 'projectKv' && query.key === 'media-receipts-v1') {
      return [{ category: 'migration', payload: { version: 1 } }];
    }
    if (query.op === 'projectKv' && query.key === key) {
      setActiveFolderProjectId(otherId);
      return [];
    }
    throw new Error('unexpected read: ' + query.op);
  });
  expect(await upgradeLegacyNativeProjectToFolder(projectId)).toBe(true);
  expect(marker?.key).toBe(key);
  expect(registry.isRegisteredFolderProject(projectId)).toBe(true);
  expect(getActiveFolderProjectId()).toBe(otherId);
});
