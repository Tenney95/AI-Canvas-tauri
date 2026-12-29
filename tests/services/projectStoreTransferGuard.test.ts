import { webcrypto } from 'node:crypto';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { activateRegisteredFolderProject } from '../../src/services/projectStore/folderProjectRepository';
import { ensureFolderRegistryLoaded, forgetFolderRegistryEntry, getActiveFolderProjectId, setActiveFolderProjectId } from '../../src/services/projectStore/registryCache';
import { serializeProjectTransfers } from '../../src/services/projectStore/transferGuard';
import type { ProjectCommitBatch, ProjectReadQuery } from '../../src/services/projectStore/types';
import {
  CANVASES, createNativeProject, openNativeProjectDatabase, request, saveNativeProjectView, TRANSFER, transact, withNativeImageMoveFence,
} from '../../src/services/indexedDb/nativeProject/projectRepository';
import { abortNativeProjectUpdate } from '../../src/services/indexedDb/nativeProject/transferRepository';
import { prepareNativeSharedAssetSync } from '../../src/services/indexedDb/nativeSharedAssetSyncRepository';
import { nativeStorageProjectProtected, readNativeStorageSnapshot } from '../../src/services/fs/nativeStorageReferences';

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
const exportPrefix = 'native-export-v1:' + projectId + ':';
let exportRows: Array<{ key: string; category: string; payload: object }>;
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
  exportRows = [];
  ipc.list.mockReset().mockResolvedValue([entry]);
  ipc.open.mockReset().mockResolvedValue({ entry, manifest: {} });
  ipc.read.mockReset().mockImplementation(async (owner: string, query: ProjectReadQuery) => {
    expect(owner).toBe(projectId);
    if (query.op === 'projectOverview') return { meta: { ...meta }, project, canvases: [{
      id: canvasId, projectId, episodeId: null, storageRootRef: project.storageRootRef, epoch: 1, revision: 0,
    }], episodes: [] };
    if (query.op === 'canvasFull') return {
      id: canvasId, projectId, epoch: 1, revision: 0, nodes: [], edges: [], groups: [],
    };
    if (query.op === 'meta') return { ...meta };
    if (query.op === 'projectKv' && query.key === key) return marker ? [structuredClone(marker)] : [];
    if (query.op === 'projectKv' && query.key === 'media-receipts-v1') return [{ category: 'migration', payload: { version: 1 } }];
    if (query.op === 'projectKv' && query.prefix === exportPrefix) {
      return structuredClone(exportRows.filter(row => row.key.startsWith(exportPrefix)));
    }
    if (['exchangeQuery', 'transferJournalQuery', 'retiredIds', 'videoEditorProjects'].includes(query.op)) return [];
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

function exportRow(phase: string, owner = projectId) {
  return {
    key: 'native-export-v1:' + owner + ':' + operationId,
    category: ['registered', 'aborted'].includes(phase) ? 'native-export-terminal' : 'native-export-pending',
    payload: { kind: 'project-model-export', id: operationId, operationId, targetProjectId: owner, projectId: owner,
      phase, sequence: 1, updatedAt: 10 },
  };
}

it.each(['prepared', 'packing', 'published'])('AC-8 清理快照保护目录导出 %s，忽略副本残留的其他作品日志', async phase => {
  await activateRegisteredFolderProject(projectId);
  const current = exportRow(phase);
  exportRows.push(current, exportRow('packing', otherId));
  const snapshot = await readNativeStorageSnapshot();
  expect(snapshot.transfers).toEqual([current.payload]);
  expect(nativeStorageProjectProtected(snapshot, projectId)).toBe(true);
  expect(nativeStorageProjectProtected(snapshot, otherId)).toBe(false);
});

it.each(['registered', 'aborted'])('AC-8 目录导出 %s 覆盖同作品旧待办并保留文件引用', async phase => {
  await transfer(exportRow('packing').payload);
  await activateRegisteredFolderProject(projectId);
  expect(nativeStorageProjectProtected(await readNativeStorageSnapshot(), projectId)).toBe(true);
  const settled = exportRow(phase);
  const payload = { ...settled.payload, exchange: { fileBindings: [{ localRelativePath: 'media/kept.png' }] } };
  exportRows.push({ ...settled, payload });
  const snapshot = await readNativeStorageSnapshot();
  expect(snapshot.transfers).toEqual([payload]);
  expect(nativeStorageProjectProtected(snapshot, projectId)).toBe(false);
});

it('AC-8 目录导出键与日志归属冲突时拒绝清理', async () => {
  await activateRegisteredFolderProject(projectId);
  exportRows.push({ ...exportRow('packing', otherId), key: exportPrefix + operationId });
  await expect(readNativeStorageSnapshot()).rejects.toThrow('invalid-export');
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

it('AC-6 排队恢复原工程时，等前一项传输结束再核对导航，失效时不重连', async () => {
  await ensureFolderRegistryLoaded();
  const transferDone = serializeProjectTransfers(projectId, async () => {
    await Promise.resolve();
    setActiveFolderProjectId(otherId);
  });
  const restore = activateRegisteredFolderProject(projectId, () => {
    if (getActiveFolderProjectId() === otherId) throw new Error('导航已被接管');
  });
  await transferDone;
  await expect(restore).rejects.toThrow('导航已被接管');
  expect(ipc.open).not.toHaveBeenCalled();
  expect(ipc.read).not.toHaveBeenCalled();
  expect(ipc.commit).not.toHaveBeenCalled();
  expect(getActiveFolderProjectId()).toBe(otherId);
});

it('AC-6 排队恢复原工程通过复核后仍要核验传输锁，拒绝不会阻塞后一次激活', async () => {
  await transfer({ kind: 'native-shared-sync', phase: 'prepared' });
  const cancelled = new Error('原画布已变化');
  await expect(activateRegisteredFolderProject(projectId, () => { throw cancelled; })).rejects.toBe(cancelled);
  const assertCurrent = vi.fn();
  await activateRegisteredFolderProject(projectId, assertCurrent);
  expect(assertCurrent).toHaveBeenCalledTimes(1);
  expect(assertCurrent).toHaveBeenCalledBefore(ipc.open);
  expect(ipc.open).toHaveBeenCalledExactlyOnceWith({ projectId, mode: 'open-registered' });
  expect(marker?.key).toBe(key);
  expect(getActiveFolderProjectId()).toBe(projectId);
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
    if (query.op === 'projectOverview') return { meta, project, canvases: [
      { id: canvasId, projectId, storageRootRef: project.storageRootRef, episodeId: null },
    ], episodes: [] };
    if (query.op === 'canvasFull') return {
      id: canvasId, projectId, epoch: 1, revision: 0, nodes: [], edges: [], groups: [],
    };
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

it.each(['graph', 'conversations', 'publication'])('keeps an interrupted %s upgrade private and resumes only verified data', async failure => {
  const registry = await import('../../src/services/projectStore/registryCache');
  const { upgradeLegacyNativeProjectToFolder } = await import('../../src/services/projectStore/legacyNativeUpgrade');
  const chat = await import('../../src/services/indexedDb/chatConversationRepository');
  const pending = { ...entry, kind: 'standalone', origin: 'managed', materializing: true };
  ipc.list.mockResolvedValue([]);
  await registry.refreshFolderRegistryCache();
  meta.changeRevision = 0;
  let stage: { category: string; payload: unknown } | null = null;
  let interrupted = false;
  const read = ipc.read.getMockImplementation()!;
  ipc.read.mockImplementation(async (owner: string, query: ProjectReadQuery) => {
    if (query.op === 'projectKv' && query.key === 'folder-materialization-v1') return stage ? [stage] : [];
    return read(owner, query);
  });
  const conversations = vi.spyOn(chat, 'getProjectConversations');
  if (failure === 'conversations') conversations.mockRejectedValueOnce(new Error('source unavailable'));
  ipc.open.mockResolvedValue({ entry: pending, manifest: {} });
  ipc.commit.mockImplementation(async (_owner: string, batch: ProjectCommitBatch) => {
    expect(batch.expectedChangeRevision).toBe(meta.changeRevision);
    if (!interrupted && ((failure === 'graph' && batch.operations[0]?.op === 'patchCanvasGraph')
      || (failure === 'publication' && batch.updateManifest?.finishMaterialization))) {
      interrupted = true;
      throw new Error('disk full');
    }
    for (const op of batch.operations) {
      if (op.op === 'putProjectKv' && op.key === 'folder-materialization-v1') {
        stage = { category: op.category, payload: JSON.parse(op.payloadJson) };
      }
    }
    if (batch.bumpChangeRevision) meta.changeRevision++;
    return { projectId, changeRevision: meta.changeRevision };
  });
  const selected = { candidateId: 'legacy-folder' };
  await expect(upgradeLegacyNativeProjectToFolder(projectId, selected)).rejects.toThrow();
  expect(ipc.open).toHaveBeenCalledWith(expect.objectContaining({ candidate: selected, mode: 'upgrade-legacy-native' }));
  expect(stage).toMatchObject({ payload: { complete: false, projectId } });
  expect(meta.changeRevision).toBe(failure === 'graph' ? 0 : 1);
  expect(registry.isRegisteredFolderProject(projectId)).toBe(false);
  ipc.list.mockResolvedValue([pending]);
  expect(await registry.refreshFolderRegistryCache()).toEqual([]);
  expect(registry.isRegisteredFolderProject(projectId)).toBe(false);
  expect(await upgradeLegacyNativeProjectToFolder(projectId)).toBe(true);
  expect(ipc.open).toHaveBeenLastCalledWith({ projectId, mode: 'open-registered', resumeMaterialization: true });
  expect(conversations).toHaveBeenCalledWith(canvasId, { includeDeleted: true });
  expect(stage).toMatchObject({ payload: { complete: true, projectId } });
  expect(registry.isRegisteredFolderProject(projectId)).toBe(true);
  expect(registry.getMaterializingFolderEntry(projectId)).toBeUndefined();
});

it('keeps a damaged project visible as failed without blocking the other upgrades', async () => {
  const { upgradeAllLegacyNativeProjectsToFolder } = await import('../../src/services/projectStore/legacyNativeUpgrade');
  const { refreshFolderRegistryCache } = await import('../../src/services/projectStore/registryCache');
  ipc.list.mockResolvedValue([]);
  await refreshFolderRegistryCache();
  const broken = canvasId.replace('033', '036');
  await createNativeProject({ projectId: otherId, canvasId: broken, name: 'Broken' }, { factory: indexedDB });
  const db = await openNativeProjectDatabase(false, {});
  try {
    await transact(db!, 'readwrite', {}, async tx => { await request(tx.objectStore(CANVASES).delete(broken)); }, [CANVASES]);
  } finally { db?.close(); }
  const result = await upgradeAllLegacyNativeProjectsToFolder();
  expect(getActiveFolderProjectId()).toBeNull();
  expect(result).toMatchObject({ total: 2, upgraded: 1, failed: [otherId], failedDetails: [{ name: 'Broken' }] });
  expect(ipc.open).toHaveBeenCalledTimes(1);
  expect(ipc.open).toHaveBeenCalledWith(expect.objectContaining({ projectId }));
});

it('reports failed catalog reads and accounts for all projects skipped after rejecting a parent', async () => {
  const registry = await import('../../src/services/projectStore/registryCache');
  const { upgradeAllLegacyNativeProjectsToFolder } = await import('../../src/services/projectStore/legacyNativeUpgrade');
  ipc.list.mockResolvedValue([]);
  await registry.refreshFolderRegistryCache();
  ipc.list.mockRejectedValueOnce(new Error('catalog unavailable'));
  await expect(upgradeAllLegacyNativeProjectsToFolder()).rejects.toThrow('catalog unavailable');
  await createNativeProject({ projectId: otherId, canvasId: canvasId.replace('033', '035'), name: 'Other' }, { factory: indexedDB });
  ipc.open.mockRejectedValue(new Error('磁盘根目录不可用'));
  const targetParentCandidate = { candidateId: 'bad-parent' };
  const failed = await upgradeAllLegacyNativeProjectsToFolder({ targetParentCandidate });
  expect(failed.total).toBe(2);
  expect(failed.failed).toEqual(expect.arrayContaining([projectId, otherId]));
  expect(failed.failedDetails[1].reason).toContain('尚未尝试');
  expect(ipc.open).toHaveBeenCalledTimes(1);
  const retried = await upgradeAllLegacyNativeProjectsToFolder({ projectId: otherId });
  expect(retried.total).toBe(1);
  expect(retried.failed).toEqual([otherId]);
  expect(ipc.open).toHaveBeenLastCalledWith(expect.objectContaining({ projectId: otherId }));
  await expect(upgradeAllLegacyNativeProjectsToFolder({ projectId: 'missing' })).rejects.toThrow('未找到原项目');
});

async function importedProject() {
  const { readNativeProjectCapture } = await import('../../src/services/indexedDb/nativeProjectRepository');
  const { refreshFolderRegistryCache } = await import('../../src/services/projectStore/registryCache');
  const { upgradeImportedProjectToFolder } = await import('../../src/services/projectStore/legacyNativeUpgrade');
  const capture = await readNativeProjectCapture(projectId, { factory: indexedDB });
  const next = capture!.aggregate;
  const imported = { ...entry, kind: 'standalone', origin: 'external' };
  ipc.list.mockResolvedValue([imported]);
  ipc.open.mockResolvedValue({ entry: imported, manifest: {} });
  await refreshFolderRegistryCache();
  meta.changeRevision = 0;
  delete meta.migratedFromIdbAt;
  const operation: Parameters<typeof upgradeImportedProjectToFolder>[0] = {
    projectId, operationId, mode: 'import-new', phase: 'db_committed', committedToken: operationId,
    id: operationId, kind: 'project-model-import', schemaVersion: 1, generation: 1, sessionId: 'native-project',
    packageDigest: 'test-package', intentDigest: 'test-intent', targetProjectId: projectId, expected: null,
    next: { ...next, previews: [], bindings: [] }, targetParentSelected: true, exchange: capture!.exchange,
    idMap: [], history: [], media: [], sequence: 3, createdAt: 1, updatedAt: 2, cleanup: 'retain-until-unreferenced',
  };
  return { next, operation, run: () => upgradeImportedProjectToFolder(operation) };
}

it.each(['匹配', '错根', '未绑定的根', '换路径', '跨画布', '绝对路径'] as const)('导入收尾只按已交付的相对身份复制生成历史（%s）', async (mode) => {
  const { next, operation, run } = await importedProject();
  const { openDB, STORE_HISTORY, STORE_METADATA } = await import('../../src/services/indexedDb/schema');
  const { forgottenHistoryKey } = await import('../../src/services/indexedDb/outputHistoryRepository');
  const db = await openDB();
  const relativePath = 'archive-assets/operation-root-0/media/example.png';
  const image = {
    id: 'imported-image', projectId: canvasId, nodeId: 'image', nodeLabel: '生成图', nodeType: 'ai-image',
    timestamp: 18, status: 'success', prompt: '测试', provider: 'example', model: 'image',
    storageRootRef: next.project.storageRootRef, relativePath, output: relativePath, mediaUrl: relativePath,
  };
  const forgotten = { ...image, id: 'forgotten-image' };
  const other = { ...image, id: 'other-image', projectId: 'c2-00000000-0000-4000-8000-000000000099' };
  for (const value of [image, forgotten]) {
    operation.history.push({ kind: 'output', sourceNamespace: 'test', archiveOriginId: value.id, value });
  }
  const stored: typeof image & { filePath?: string } = { ...image };
  if (mode === '绝对路径') stored.filePath = '/fixture/example.png';
  if (mode === '错根' || mode === '未绑定的根') stored.storageRootRef = 'r2-00000000-0000-4000-8000-000000000099';
  if (mode === '未绑定的根') operation.history[0].value = { ...stored };
  if (mode === '换路径') stored.relativePath = 'archive-assets/other.png';
  if (mode === '跨画布') operation.history[0].value = { ...image, projectId: other.projectId };
  const markerId = forgottenHistoryKey(forgotten.id);
  const rows = [stored, forgotten, other];
  const batches: ProjectCommitBatch[] = [];
  ipc.commit.mockImplementation(async (_owner: string, batch: ProjectCommitBatch) => {
    batches.push(batch);
    if (batch.bumpChangeRevision) meta.changeRevision++;
    return { projectId, changeRevision: meta.changeRevision };
  });
  try {
    const tx = db.transaction([STORE_HISTORY, STORE_METADATA], 'readwrite');
    await Promise.all([
      ...rows.map(row => request(tx.objectStore(STORE_HISTORY).put(row))),
      request(tx.objectStore(STORE_METADATA).put({ id: markerId })),
    ]);
    if (mode === '匹配') await run();
    else await expect(run()).rejects.toThrow('导入输出历史身份不符');
    const writes = batches.flatMap(batch => batch.operations).filter(op => op.op === 'putOutputHistory');
    expect(writes).toHaveLength(mode === '匹配' ? 1 : 0);
    if (mode === '匹配') {
      expect(writes[0]).toMatchObject({ id: image.id, canvasId });
      expect(JSON.parse(writes[0].payloadJson)).toEqual(image);
    }
  } finally {
    const tx = db.transaction([STORE_HISTORY, STORE_METADATA], 'readwrite');
    await Promise.all([
      ...rows.map(row => request(tx.objectStore(STORE_HISTORY).delete(row.id))),
      request(tx.objectStore(STORE_METADATA).delete(markerId)),
    ]);
  }
});

it('materializes the selected folder even when the initial shell was cached before resuming', async () => {
  const { run } = await importedProject();
  ipc.commit.mockImplementation(async (_owner: string, batch: ProjectCommitBatch) => {
    if (batch.bumpChangeRevision) meta.changeRevision++;
    return { projectId, changeRevision: meta.changeRevision };
  });
  await run();
  expect(ipc.open).toHaveBeenCalledWith({ projectId, mode: 'open-registered', resumeMaterialization: true });
  expect(ipc.commit).toHaveBeenCalledWith(projectId, expect.objectContaining({
    expectedChangeRevision: 0, operations: expect.arrayContaining([expect.objectContaining({ op: 'patchCanvasGraph', canvasId })]),
  }));
  expect(meta.changeRevision).toBeGreaterThan(0);
});

it('rejects a stale managed registration instead of importing into a different location', async () => {
  const { run } = await importedProject();
  ipc.open.mockResolvedValue({ entry: { ...entry, kind: 'standalone', origin: 'managed' }, manifest: {} });
  await expect(run()).rejects.toThrow();
  expect(ipc.commit).not.toHaveBeenCalled();
});

it.each([0, 1])('rejects an unrelated canvas in an imported database at revision %s', async rev => {
  const { next, run } = await importedProject();
  meta.changeRevision = rev;
  ipc.read.mockResolvedValueOnce({ meta, project, episodes: [], canvases: [{ ...next.canvases[0], id: 'c2-wrong' }] });
  await expect(run()).rejects.toThrow();
  expect(ipc.commit).not.toHaveBeenCalled();
});

it('checks the graph before accepting an already registered import on resume', async () => {
  const { next, run } = await importedProject();
  meta.changeRevision = 1;
  const canvas = next.canvases[0];
  canvas.nodes = [{ id: 'expected-node' }];
  ipc.read.mockResolvedValueOnce({ meta, project, episodes: [], canvases: [canvas] })
    .mockResolvedValueOnce({ ...canvas, nodes: [] });
  await expect(run()).rejects.toThrow('原导入画布内容不完整');
  ipc.read.mockResolvedValueOnce({ meta, project, episodes: [], canvases: [canvas] })
    .mockResolvedValueOnce({ ...canvas, nodes: [{ id: 'other-node' }] });
  await expect(run()).rejects.toThrow('原导入画布内容不完整');
  expect(ipc.commit).not.toHaveBeenCalled();
  ipc.read.mockResolvedValueOnce({ meta, project, episodes: [], canvases: [canvas] }).mockResolvedValueOnce(canvas);
  await run();
  expect(ipc.commit).not.toHaveBeenCalled();
});

it('keeps a failed graph publication retryable without treating the core rows as complete', async () => {
  const { run } = await importedProject();
  ipc.commit.mockImplementation(async (_owner: string, batch: ProjectCommitBatch) => {
    if (batch.operations.some(op => op.op === 'patchCanvasGraph')) throw new Error('graph not committed');
    if (batch.bumpChangeRevision) meta.changeRevision++;
    return { projectId, changeRevision: meta.changeRevision };
  });
  await expect(run()).rejects.toThrow('graph not committed');
  expect(meta.changeRevision).toBe(0);
});

async function openForImageMove() {
  const invoke = vi.fn(async (_command: string, _input: { action: string }) => undefined);
  vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke } });
  let held = false;
  vi.stubGlobal('navigator', { locks: {
    request: async (name: string, options: LockOptions, callback: (lock: Lock | null) => Promise<unknown>) => {
      expect(options.ifAvailable).toBe(true);
      if (held) return callback(null);
      held = true;
      try { return await callback({ name, mode: 'exclusive' }); }
      finally { held = false; }
    },
  } });
  delete meta.migratedFromIdbAt;
  await activateRegisteredFolderProject(projectId);
  return invoke;
}

it('AC-7 fences directory media at the scanned SQLite revision independently of the old database', async () => {
  const invoke = await openForImageMove();
  const opens = vi.spyOn(indexedDB, 'open');
  const nonce = process.env.MEDIA_TEST_NONCE ?? 'directory-move';
  const move = vi.fn(async (permit: { nonce: string }) => {
    expect(marker).toMatchObject({ key, category: 'named-image-move',
      payload: { projectId, canvasId, storageRootRef: project.storageRootRef, placement: 'working', nonce: permit.nonce } });
    expect(ipc.commit).toHaveBeenCalledWith(projectId, expect.objectContaining({
      expectedCanvas: { canvasId, expectedEpoch: 1, expectedRevision: 0 }, expectedChangeRevision: 19,
      expectedProjectEpoch: project.epoch, bumpChangeRevision: false, requireNoPendingTransfer: true,
    }));
    expect(await withNativeImageMoveFence(projectId, canvasId, 19, async () => 'invalid')).toBeUndefined();
    return nonce;
  });
  expect(await withNativeImageMoveFence(projectId, canvasId, 19, move)).toBe(nonce);
  expect(move).toHaveBeenCalledTimes(1);
  expect(opens).not.toHaveBeenCalled();
  expect(invoke.mock.calls.map(([, input]) => input.action)).toEqual(['claim', 'recover']);
  expect(marker).toBeUndefined();
  expect(meta.changeRevision).toBe(19);
  console.info('SQLITE_MOVE_RELEASED', nonce);
});

it('AC-7 exempts only the verified working nonce from the recycle snapshot and canvas projection', async () => {
  await openForImageMove();
  const save = { projectId, canvasId, episodeId: null, expectedProjectEpoch: project.epoch, expectedCanvasEpoch: 1,
    expectedCanvasRevision: 0, document: { nodes: [], edges: [], groups: [] } };
  const result = await withNativeImageMoveFence(projectId, canvasId, 19, async permit => {
    const ownedImageMove = { projectId, canvasId, nonce: permit.nonce };
    expect(nativeStorageProjectProtected(await readNativeStorageSnapshot(), projectId)).toBe(true);
    expect(nativeStorageProjectProtected(await readNativeStorageSnapshot({ ownedImageMove }), projectId)).toBe(false);
    await expect(readNativeStorageSnapshot({ ownedImageMove: { ...ownedImageMove, nonce: crypto.randomUUID() } })).rejects.toThrow();
    await expect(saveNativeProjectView(save, { imageMove: { ...permit, nonce: crypto.randomUUID() } })).rejects.toThrow();
    ipc.commit.mockImplementationOnce((owner: string, batch: ProjectCommitBatch) => {
      expect(owner).toBe(projectId);
      expect(batch).toMatchObject({ imageMoveNonce: permit.nonce, expectedChangeRevision: 19,
        expectedCanvas: { canvasId, expectedEpoch: 1, expectedRevision: 0 } });
      return { projectId, changeRevision: ++meta.changeRevision, canvasRevision: 1 };
    });
    await saveNativeProjectView(save, { imageMove: permit });
    return 'published';
  });
  expect(result).toBe('published');
  expect(meta.changeRevision).toBe(20);
  expect(marker).toBeUndefined();
});

it('AC-7 only recovers settled directory moves after the native worker is idle', async () => {
  const invoke = await openForImageMove();
  let busy = true;
  invoke.mockImplementation(async (_command, input) => {
    if (input.action === 'recover' && busy) throw new Error('native worker still busy');
  });
  expect(await withNativeImageMoveFence(projectId, canvasId, 19, async () => 'moved')).toBe('moved');
  expect(marker).toMatchObject({ payload: { placement: 'settled' } });
  busy = false;
  await activateRegisteredFolderProject(projectId);
  expect(marker).toBeUndefined();
  await expect(withNativeImageMoveFence(projectId, canvasId, 19, async () => {
    throw new Error('cannot establish file identity');
  })).rejects.toThrow('cannot establish file identity');
  expect(marker).toMatchObject({ payload: { placement: 'uncertain' } });
  const frozen = structuredClone(marker);
  await activateRegisteredFolderProject(projectId);
  expect(marker).toEqual(frozen);
  const move = vi.fn(async () => true);
  expect(await withNativeImageMoveFence(projectId, canvasId, 19, move)).toBeUndefined();
  expect(move).not.toHaveBeenCalled();
  expect(marker).toEqual(frozen);
});

it.each([
  ['native-media-task-v1', 'submitted'],
  ['native-editor-media-v1', 'outcome-unknown'],
  ['native-character-image-v1', 'prepared'],
])('AC-7 refuses a move while a directory %s receipt is pending', async (kind, status) => {
  await openForImageMove();
  const before = ipc.read.getMockImplementation()!;
  ipc.read.mockImplementation(async (owner: string, query: ProjectReadQuery) => {
    if (query.op === 'exchangeQuery' && !query.pageAfter
      && (query.prefix && kind === 'native-character-image-v1' || query.kind === kind && query.status === status)) {
      return [{ projectId: (query.prefix ?? 'task:') + operationId, ownerProjectId: owner, kind, status }];
    }
    return before(owner, query);
  });
  const work = vi.fn(async () => true);
  await expect(withNativeImageMoveFence(projectId, canvasId, 19, work)).rejects.toThrow('project-media-task-pending');
  expect(work).not.toHaveBeenCalled();
  expect(marker).toBeUndefined();
});

it('AC-7 never clears a replacement guard during native cleanup', async () => {
  const invoke = await openForImageMove();
  invoke.mockImplementation(async (_command, input) => {
    if (input.action === 'recover' && marker) {
      marker = { ...marker, payload: { ...(marker.payload as object), nonce: operationId } };
    }
  });
  await expect(withNativeImageMoveFence(projectId, canvasId, 19, async () => true))
    .rejects.toThrow('project-named-image-relocation-pending');
  expect(marker).toMatchObject({ payload: { placement: 'settled', nonce: operationId } });
});

it('AC-7 refuses a stale or inactive capture and never overwrites an old transfer', async () => {
  await openForImageMove();
  const work = vi.fn(async () => true);
  expect(await withNativeImageMoveFence(projectId, canvasId, 18, work)).toBeUndefined();
  setActiveFolderProjectId(otherId);
  expect(await withNativeImageMoveFence(projectId, canvasId, 19, work)).toBeUndefined();
  setActiveFolderProjectId(projectId);
  marker = { key, category: 'legacy-transfer', payload: { version: 1, projectId, storageRootRef: project.storageRootRef } };
  ipc.commit.mockImplementationOnce((_owner, batch) => {
    expect(batch.requireNoPendingTransfer).toBe(true);
    throw new Error('project-update-pending');
  });
  await expect(withNativeImageMoveFence(projectId, canvasId, 19, work)).rejects.toThrow('project-update-pending');
  expect(marker.category).toBe('legacy-transfer');
  expect(work).not.toHaveBeenCalled();
});

it('AC-7 retries a raced settlement without replaying the file operation', async () => {
  await openForImageMove();
  const work = vi.fn(async () => {
    ipc.commit.mockImplementationOnce(() => {
      meta.changeRevision++;
      throw Object.assign(new Error('another receipt'), { code: 'versionConflict' });
    });
    return true;
  });
  expect(await withNativeImageMoveFence(projectId, canvasId, 19, work)).toBe(true);
  expect(work).toHaveBeenCalledTimes(1);
  expect(meta.changeRevision).toBe(20);
  expect(marker).toBeUndefined();
});
