/** Real media services with isolated browser storage and the directory IPC boundary in memory. */
import { captureNativeVideoSubmissionBaseline } from '../../src/services/ai/nativeMedia/nativeVideoSubmission';
import { useAppStore as preflightStore } from '../../src/store/useAppStore';
import { registerNativeProjectFolders } from '../../src/services/fs/core';
import * as chatHistory from '../../src/services/chat/chatHistoryService';
import * as localChatFiles from '../../src/services/ai/nativeMedia/nativeMediaLocalResult';
import { webcrypto } from 'node:crypto';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import type { HistoryRecord } from '../../src/services/indexedDb/outputHistoryRepository';
import { getUnprojectedNativeOutputHistory, putNativeOutputHistoryEntries, deleteHistoryEntryFromDb } from '../../src/services/indexedDb/outputHistoryRepository';
import { nativeHistoryProjectionKey } from '../../src/services/indexedDb/outputHistoryRetention';
import { openDB, STORE_METADATA } from '../../src/services/indexedDb/schema';
import { readNativeStorageSnapshot, nativeStorageProjectProtected } from '../../src/services/fs/nativeStorageReferences';
import { afterEach, describe, beforeEach, expect, it, vi } from 'vitest';
import type { CanvasContext, CanvasDocument, ProjectRecord } from '../../src/types/project';
import type { ProjectCommitBatch, ProjectReadQuery } from '../../src/services/projectStore/types';
import { createNativeProject, EXCHANGE, openNativeProjectDatabase } from '../../src/services/indexedDb/nativeProjectRepository';
import { prepareNativeMediaTask, assertNativeMediaPrepared, claimNativeMediaRecovery, listNativeMediaTasks,
  recordNativeMediaSubmission, isNativeMediaLeaseCurrent, readNativeMediaMessageTasks } from '../../src/services/indexedDb/nativeMediaTaskRepository';
import { commitNativeMediaDelivery, commitNativeMediaMessageDelivery } from '../../src/services/indexedDb/nativeMediaDelivery';
import { readNativeOutputHistory } from '../../src/services/indexedDb/nativeOutputHistory';
import { bindNativeMediaOrigin } from '../../src/services/ai/nativeMedia/nativeMediaOrigin';
import * as workflow from '../../src/services/indexedDb/nativeWorkflowRepository';
import * as role from '../../src/services/nativeCharacterImageTask';
import * as tasks from '../../src/services/indexedDb/nativeEditorMediaTaskRepository';

const ipc = vi.hoisted(() => ({ read: vi.fn(), commit: vi.fn(), active: '', owner: '', canvas: '' }));
vi.mock('../../src/services/projectStore/client', async (original) => ({
  ...await original<typeof import('../../src/services/projectStore/client')>(),
  projectStoreRead: ipc.read, projectStoreCommit: ipc.commit,
}));
vi.mock('../../src/services/projectStore/registryCache', async (original) => ({
  ...await original<typeof import('../../src/services/projectStore/registryCache')>(),
  ensureFolderRegistryLoaded: async () => {}, isFolderStoreEnabled: () => true,
  getActiveFolderProjectId: () => ipc.active,
  getRegisteredFolderEntries: () => [{ projectId: ipc.owner, storageFormat: 'folder-v1' }],
  isRegisteredFolderProject: (id: string) => !!id && id === ipc.owner,
  resolveFolderProjectOwner: (id: string) => [ipc.owner, ipc.canvas].includes(id) ? ipc.owner : null,
}));
const nonce = process.env.MEDIA_TEST_NONCE ?? 'isolated-node';
type Row = Record<string, unknown>;
let context: CanvasContext, project: ProjectRecord, canvas: CanvasDocument;
let version: number, migrated: boolean;
const rows = new Map<string, Row>(), kv = new Map<string, Row>();
const mediaPath = 'media/' + 'a'.repeat(64) + '.mp4';
function canvasMetadata() {
  const { id, projectId, epoch, episodeId, revision, storageRootRef, revisionScope } = canvas;
  return { id, projectId, epoch, episodeId, revision, storageRootRef, revisionScope };
}
function read(owner: string, query: ProjectReadQuery) {
  expect(owner).toBe(project.id);
  const meta = { projectId: owner, epoch: project.epoch, changeRevision: version, ...(migrated ? { migratedFromIdbAt: 4 } : {}) };
  switch (query.op) {
    case 'meta': return meta;
    case 'projectOverview': return { meta, project, episodes: [], canvases: [canvasMetadata()] };
    case 'projectContent': return { projectId: owner, revisions: { source: 0, script: 0, storyGraph: 0, assets: 0 } };
    case 'canvasFull': return query.canvasId === canvas.id ? canvas : null;
    case 'canvasMeta': return query.canvasId === canvas.id ? canvasMetadata() : null;
    case 'mediaCanvasInputs': {
      if (query.canvasId !== canvas.id) return null;
      const edges = query.includeIncoming ? canvas.edges.filter(edge => (edge as Row).target === query.nodeId) : [];
      const ids = new Set([query.nodeId, ...(query.nodeIds ?? []), ...edges.map(edge => (edge as Row).source)]);
      return { epoch: canvas.epoch, revision: canvas.revision, edges, nodes: canvas.nodes.filter(node => ids.has((node as Row).id)) };
    }
    case 'exchangeQuery': return [...rows].sort(([a], [b]) => a < b ? -1 : 1).filter(([key, row]) =>
      key > (query.pageAfter ?? '') &&
      (!query.recordKey || query.recordKey === key) && (!query.prefix || key.startsWith(query.prefix))
      && (!query.kind || row.kind === query.kind) && (!query.status || row.status === query.status)
      && (!query.canvasId || row.canvasId === query.canvasId) && (!query.nodeId || row.nodeId === query.nodeId)
      && (!query.conversationId || (row.origin as Row)?.conversationId === query.conversationId)
      && (!query.messageId || (row.origin as Row)?.messageId === query.messageId)).map(([, row]) => row);
    case 'projectKv': return [...kv.values()].filter(row => !query.key || query.key === row.key);
    case 'transferJournalQuery': case 'retiredIds': case 'outputHistory': case 'videoEditorProjects': return [];
    default: throw new Error('Unexpected query ' + query.op);
  }
}
function commit(owner: string, batch: ProjectCommitBatch) {
  expect(owner).toBe(project.id);
  if (batch.expectedChangeRevision !== version) throw Object.assign(new Error('versionConflict'), { code: 'versionConflict' });
  expect(batch.expectedProjectEpoch).toBe(project.epoch);
  if (batch.expectedCanvas) expect(batch.expectedCanvas).toEqual({
    canvasId: canvas.id, expectedEpoch: canvas.epoch, expectedRevision: canvas.revision,
  });
  for (const op of batch.operations) {
    if (op.op === 'putExchangeRecord') rows.set(op.recordKey, JSON.parse(op.payloadJson));
    else if (op.op === 'patchCanvasGraph') {
      expect(batch.expectedCanvas).toBeDefined();
      canvas = { ...canvas, revision: op.nextRevision, nodes: canvas.nodes.map(node => {
        const change = op.upsertedNodes?.find(item => item.id === (node as Row).id);
        return change ? JSON.parse(change.payloadJson) : node;
      }) };
    } else if (op.op === 'putProjectKv') kv.set(op.key, { key: op.key, category: op.category, payload: JSON.parse(op.payloadJson) });
    else if (op.op !== 'putProjectRoot') throw new Error('Unexpected write ' + op.op);
  }
  if (batch.bumpChangeRevision) version++;
  return { changeRevision: version, projectId: owner, projectEpoch: project.epoch, canvasRevision: canvas.revision };
}
beforeEach(async () => {
  ipc.owner = ipc.active = ipc.canvas = '';
  rows.clear(); kv.clear(); migrated = false; version = 7;
  vi.stubGlobal('crypto', webcrypto);
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  vi.stubGlobal('indexedDB', new IDBFactory());
  const initial = await createNativeProject({ name: 'media-test' }, { factory: indexedDB });
  project = initial.project;
  canvas = { ...initial.canvas!, revision: 6, nodes: [{ id: nonce, data: { type: 'ai-video', status: 'idle' } }] };
  ipc.active = ipc.owner = project.id;
  ipc.canvas = canvas.id;
  context = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'window1',
    projectId: project.id, projectEpoch: project.epoch, canvasId: canvas.id, canvasEpoch: canvas.epoch,
    canvasRevision: canvas.revision, episodeId: null };
  ipc.read.mockReset().mockImplementation(async (owner, query) => structuredClone(read(owner, query)));
  ipc.commit.mockReset().mockImplementation(async (owner, batch) => commit(owner, batch));
});
afterEach(() => { vi.unstubAllGlobals(); });
function input() {
  return { context, operationId: crypto.randomUUID(), nodeId: nonce, providerConfigId: 'provider', providerBase: 'https://example.test',
    inputFingerprint: 'a'.repeat(64), sourceCanvasRevision: canvas.revision, category: 'video' as const };
}

it('AC-1 uses the saved folder revision even when the retained browser canvas is older', async () => {
  const prepared = await prepareNativeMediaTask(input());
  await assertNativeMediaPrepared(prepared);
  expect(rows.get(prepared.projectId)).toMatchObject({ nodeId: nonce, sourceCanvasRevision: 6, status: 'prepared' });
  console.info('SQLite media receipt', rows.get(prepared.projectId)?.nodeId);
});
it('AC-1 prepares a new directory project with no browser database', async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  await expect(prepareNativeMediaTask(input())).resolves.toMatchObject({ status: 'prepared' });
});
it('AC-2 rejects a true stale revision, repeated click and edits after preparation', async () => {
  await expect(prepareNativeMediaTask({ ...input(), sourceCanvasRevision: 0 })).rejects.toThrow('已保存画布版本已变化');
  expect(rows.size).toBe(0);
  const prepared = await prepareNativeMediaTask(input());
  await expect(prepareNativeMediaTask(input())).rejects.toThrow('已有未结算');
  canvas.revision++; version++;
  await expect(assertNativeMediaPrepared(prepared)).rejects.toThrow('原媒体任务或画布已变化');
});

it('同项目并发提交、查询与接管各自的回执，不耗尽其他任务的本地版本重读次数', async () => {
  const requests = Array.from({ length: 8 }, (_, index) => ({ ...input(), nodeId: `parallel-${index}` }));
  canvas.nodes = requests.map(({ nodeId }) => ({ id: nodeId, data: { type: 'ai-video', status: 'idle' } }));
  const prepared = await Promise.all(requests.map(request => prepareNativeMediaTask(request)));
  const submitted = await Promise.all(prepared.map((record, index) =>
    recordNativeMediaSubmission(record, record.lease, { taskId: `original-${index}` })));
  const claimed = await Promise.all(submitted.map(async (record) => {
    const [copy] = await listNativeMediaTasks(project.id, { canvasId: canvas.id, operationId: record.operationId });
    expect(copy).toMatchObject({ status: 'submitted', remoteTaskId: record.remoteTaskId });
    return claimNativeMediaRecovery(record.operationId, context);
  }));
  expect(claimed.map(row => row.operationId)).toEqual(requests.map(r => r.operationId));
  expect(claimed.map(row => row.remoteTaskId)).toEqual(submitted.map(r => r.remoteTaskId));
  expect(rows.size).toBe(8);
  expect(ipc.commit).toHaveBeenCalledTimes(24);
});

it('同项目排队等候时可以取消，前一条事务失败不会阻断后续回执读取', async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  let acknowledge!: () => void;
  const started = new Promise<void>((resolve) => { acknowledge = resolve; });
  ipc.read.mockImplementationOnce(async () => {
    acknowledge();
    await blocked;
    throw new Error('读取中断');
  });
  const first = listNativeMediaTasks(project.id);
  await started;
  const controller = new AbortController();
  const cancelled = listNativeMediaTasks(project.id, { signal: controller.signal });
  const next = listNativeMediaTasks(project.id);
  await Promise.resolve();
  controller.abort();
  const results = Promise.allSettled([first, cancelled, next]);
  release();
  expect(await results).toMatchObject([
    { status: 'rejected', reason: { message: '读取中断' } },
    { status: 'rejected', reason: { name: 'AbortError' } },
    { status: 'fulfilled', value: [] },
  ]);
  expect(ipc.commit).not.toHaveBeenCalled();
});

it('AC-8 a browser shim without invoke cannot enable directory storage', async () => {
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
  const actual = await vi.importActual<typeof import('../../src/services/projectStore/registryCache')>('../../src/services/projectStore/registryCache');
  expect(actual.isFolderStoreEnabled()).toBe(false);
});

it('AC-9 rejects a real directory bridge failure without attempting a legacy read', async () => {
  const invoke = vi.fn().mockRejectedValue(new Error('registry unavailable'));
  vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke } });
  const registry = await vi.importActual<typeof import('../../src/services/projectStore/registryCache')>('../../src/services/projectStore/registryCache');
  expect(registry.isFolderStoreEnabled()).toBe(true);
  await expect(registry.refreshFolderRegistryCache()).rejects.toThrow('registry unavailable');
  expect(invoke).toHaveBeenCalledTimes(1);
});

it('AC-3 keeps the workflow slot and its parent together across recovery without replaying unknown requests', async () => {
  const digest = 'a'.repeat(64), modelId = 'movie';
  const task = await prepareNativeMediaTask({ ...input(), submissionKind: 'async', protocolDigest: digest,
    modelRef: 'workflow/movie', recovery: { kind: 'workflow', modelId, digest } });
  const receipt = await workflow.createNativeWorkflowReceipt(task, {
    adapter: 'runninghub-model', connectionId: task.providerConfigId, providerBase: task.providerBase,
    modelId, category: task.category, digest,
  }, 1);
  const slot = receipt.submissions[0].id;
  const started = await workflow.beginNativeWorkflowSubmission(task, slot);
  expect(rows.get(task.projectId)?.status).toBe('outcome-unknown');
  await expect(workflow.beginNativeWorkflowSubmission(started.record, slot)).rejects.toThrow();
  await expect(claimNativeMediaRecovery(task.operationId, context)).rejects.toThrow();
  await workflow.retainNativeWorkflowSubmission(started.record, slot, { taskId: 'original-job' });
  const resumed = await claimNativeMediaRecovery(task.operationId, { ...context, runtimeEpoch: 'restart' });
  expect(resumed.remoteTaskId).toBe('original-job');
  expect(await workflow.readNativeWorkflowReceipt(resumed)).toMatchObject({
    ownerProjectId: project.id, tasks: [{ taskId: 'original-job', state: 'submitted' }],
  });
  expect(await workflow.readNativeWorkflowReceipt(task.operationId, { factory: indexedDB })).toBeUndefined();
});

it('AC-7 blocks duplicate character renders after a lost response and keeps the original receipt for review', async () => {
  vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke: vi.fn() } });
  const execute = vi.fn(async (beforePost: () => Promise<void>) => {
    await beforePost();
    throw new Error('lost reply');
  });
  const run = (operationId: string) => role.runNativeCharacterImageTask({
    guard: role.createNativeCharacterImageSubmissionGuard({
      ownerProjectId: project.id, projectEpoch: project.epoch, characterId: nonce, operationId,
      fingerprint: 'f'.repeat(64), assertCurrent: () => {},
    }),
    modelRef: 'general/image', connectionId: 'provider', requestMaterial: {}, dimensions: { width: 640, height: 480 },
    expectedCount: 1, execute,
  });
  const id = crypto.randomUUID();
  await expect(run(id)).rejects.toMatchObject({ name: 'NativeMediaTaskPending', nativeOperationId: id });
  await expect(run(crypto.randomUUID())).rejects.toThrow('已有未结算任务');
  expect(execute).toHaveBeenCalledOnce();
  expect(await role.listPendingNativeCharacterImageTasks(project.id)).toMatchObject([
    { characterId: nonce, status: 'outcome-unknown', operationId: id },
  ]);
  await role.reviewNativeCharacterImageTask(project.id, nonce, id, () => {}, 'outcome-unknown');
  expect(rows.get(`character-image-task:${project.id}:${id}`)?.status).toBe('reviewed');
});

it('AC-7 commits an editor transition and its receipt in one directory batch and rejects stale edits', async () => {
  let editor: import('../../src/types/videoEditor').VideoEditorProjectRecord = {
    id: `${canvas.id}::node`, projectId: canvas.id, nodeId: 'node', schemaVersion: 1, name: nonce,
    createdAt: 1, updatedAt: 1, tracks: [{ id: 'track', name: 'main', kind: 'video',
      clips: ['first', 'second'].map((id, index) => ({ id, kind: 'video', fileName: `${id}.mp4`,
        relativePath: `media/${id}.mp4`, timelineStart: index, sourceIn: 0, sourceOut: 1 })) }],
  };
  ipc.read.mockImplementation(async (owner, query) => {
    if (query.op !== 'videoEditorProjects') return structuredClone(read(owner, query));
    expect(owner).toBe(project.id);
    expect(query).toMatchObject({ canvasId: canvas.id, nodeId: 'node' });
    return [structuredClone(editor)];
  });
  ipc.commit.mockImplementation(async (owner, batch: ProjectCommitBatch) => {
    const changes = batch.operations.filter(op => op.op === 'putVideoEditorProject');
    if (changes.length) {
      expect(changes).toHaveLength(1);
      expect(batch.operations).toContainEqual(expect.objectContaining({ op: 'putExchangeRecord', status: 'delivered' }));
      editor = JSON.parse(changes[0].payloadJson);
    }
    return commit(owner, { ...batch, operations: batch.operations.filter(op => op.op !== 'putVideoEditorProject') });
  });
  const prepared = await tasks.prepareNativeEditorMediaTask({ context, requestId: nonce, anchorNodeId: 'node',
    beforeClipId: 'second', modelRef: 'general/video', providerConfigId: 'provider',
    providerBase: 'https://example.test', protocolDigest: 'a'.repeat(64) });
  await tasks.assertNativeEditorMediaPrepared(context, prepared);
  await tasks.recordNativeEditorMediaSubmission(prepared, { taskId: 'transition-job' });
  const claimed = await tasks.claimNativeEditorMediaTask({ ...context, runtimeEpoch: 'restart' }, prepared.operationId);
  const saved = await tasks.retainNativeEditorMediaOutput(context, claimed, mediaPath, 2);
  editor.updatedAt++;
  await expect(tasks.commitNativeEditorMediaResult(context, saved, mediaPath)).rejects.toThrow('剪辑工程已变化');
  expect(rows.get(prepared.projectId)?.status).toBe('submitted');
  editor.updatedAt--;
  await tasks.commitNativeEditorMediaResult(context, saved, mediaPath);
  await tasks.commitNativeEditorMediaResult(context, saved, mediaPath);
  expect(editor.tracks[0].clips.map(clip => clip.id)).toEqual(['first', `ai-transition-${saved.operationId}`, 'second']);
  expect(rows.get(prepared.projectId)?.status).toBe('delivered');
});


it.each(['image', 'audio', 'video'] as const)('AC-3 resumes %s using the original receipt and rejects the old lease', async category => {
  canvas.nodes = [{ id: nonce, data: { type: 'ai-' + category } }];
  const task = await prepareNativeMediaTask({ ...input(), category, fingerprintScheme: 'media-input-v3',
    protocolDigest: 'a'.repeat(64), requestFingerprint: 'b'.repeat(64), modelRef: 'test/provider' });
  const submitted = await recordNativeMediaSubmission(task, task.lease, { taskId: 'remote' });
  const resumed = await claimNativeMediaRecovery(submitted.operationId, { ...context, runtimeEpoch: 'restart' });
  expect(resumed.remoteTaskId).toBe('remote');
  expect(await isNativeMediaLeaseCurrent(submitted)).toBe(false);
  expect(await isNativeMediaLeaseCurrent(resumed)).toBe(true);
  expect(await listNativeMediaTasks(project.id, { canvasId: canvas.id, statuses: ['submitted'] })).toEqual([resumed]);
});

it('AC-4 commits the canvas, local result and history together and projects once after success', async () => {
  const task = await prepareNativeMediaTask(input());
  const record = await recordNativeMediaSubmission(task, task.lease, { taskId: 'render-1' });
  const document = { nodes: [{ id: nonce, data: { type: 'ai-video', status: 'success', videoUrl: mediaPath, relativePath: mediaPath } }],
    edges: [], groups: [] };
  const data = { record, expectedCanvasRevision: 6, expectedAssetsRevision: 0, document };
  const onCommitted = vi.fn();
  ipc.commit.mockRejectedValueOnce(new Error('disk full'));
  await expect(commitNativeMediaDelivery(data, { onCommitted })).rejects.toThrow('disk full');
  expect(onCommitted).not.toHaveBeenCalled();
  expect(rows.get(task.projectId)?.status).toBe('submitted');
  expect(canvas.revision).toBe(6);
  const result = await commitNativeMediaDelivery(data, { onCommitted });
  expect(result).toMatchObject({ canvasRevision: 7, alreadyCommitted: false });
  expect(onCommitted).toHaveBeenCalledWith(result);
  expect(canvas.nodes).toEqual(document.nodes);
  expect((await readNativeOutputHistory(canvas.id)).map(row => row.relativePath)).toEqual([mediaPath]);
  await expect(commitNativeMediaDelivery(data)).resolves.toMatchObject({ alreadyCommitted: true });
  expect(canvas.revision).toBe(7);
});

describe('folder output history during a concurrent save', () => {
  function onCanvasRead(change: (count: number) => void) {
    let count = 0;
    ipc.read.mockImplementation(async (owner, query) => {
      if (query.op === 'canvasFull') change(++count);
      return structuredClone(read(owner, query));
    });
    return () => count;
  }

  it('AC-6 reads the new saved artifact without committing or repeating receipt migration', async () => {
    migrated = true;
    const key = 'media-receipts-v1';
    kv.set(key, { key, category: 'migration', payload: { version: 1 } });
    const reads = onCanvasRead(count => {
      if (count !== 1) return;
      canvas.revision++; version++;
      canvas.nodes = [{ id: nonce, data: { type: 'ai-video', status: 'success', videoUrl: mediaPath,
        relativePath: mediaPath, artifactId: 'native-media-' + crypto.randomUUID() } }];
    });
    const result = await readNativeOutputHistory(canvas.id);
    expect(result.map(row => [row.entry.nodeId, row.relativePath])).toEqual([[nonce, mediaPath]]);
    expect(reads()).toBe(2);
    expect(ipc.read.mock.calls.filter(([, query]) => query.op === 'projectKv')).toHaveLength(1);
    expect(ipc.commit).not.toHaveBeenCalled();
    console.info('HISTORY_AFTER_SAVE', result[0].entry.nodeId);
  });

  it('AC-6 bounds repeated saves at three read attempts', async () => {
    const reads = onCanvasRead(() => { canvas.revision++; version++; });
    await expect(readNativeOutputHistory(canvas.id)).rejects.toThrow('原项目在媒体事务中已变化');
    expect(reads()).toBe(3);
    expect(ipc.commit).not.toHaveBeenCalled();
  });

  it.each(['owner', 'canvas', 'episode', 'root', 'canvasEpoch', 'projectEpoch', 'unchanged', 'backwards'])(
    'AC-7 rejects %s even when the returned canvas has a different revision', async fault => {
      const reads = onCanvasRead(() => {
        canvas.revision += fault === 'backwards' ? -1 : 1;
        if (fault !== 'unchanged') version++;
        if (fault === 'owner') canvas.projectId = 'p2-' + crypto.randomUUID();
        if (fault === 'canvas') canvas.id = 'c2-' + crypto.randomUUID();
        if (fault === 'episode') canvas.episodeId = 'e2-' + crypto.randomUUID();
        if (fault === 'root') canvas.storageRootRef = 'r2-' + crypto.randomUUID();
        if (fault === 'canvasEpoch') canvas.epoch++;
        if (fault === 'projectEpoch') project.epoch++;
      });
      await expect(readNativeOutputHistory(canvas.id)).rejects.toThrow('媒体任务与目录项目身份不一致');
      expect(reads()).toBe(1);
      expect(ipc.commit).not.toHaveBeenCalled();
    });

  it('AC-7 propagates read permission errors without retrying', async () => {
    const denied = new Error('permission denied');
    const reads = onCanvasRead(() => { throw denied; });
    await expect(readNativeOutputHistory(canvas.id)).rejects.toBe(denied);
    expect(reads()).toBe(1);
    expect(ipc.commit).not.toHaveBeenCalled();
  });

  it.each(['overview', 'meta'])('AC-7 rejects an inconsistent epoch in %s without replaying history', async phase => {
    let reads = 0;
    ipc.read.mockImplementation(async (owner, query) => {
      if (query.op === 'canvasFull') reads++;
      const result = structuredClone(read(owner, query));
      if (phase === 'overview' && query.op === 'projectOverview') {
        (result as { project: ProjectRecord }).project.epoch++;
      }
      if (phase === 'meta' && query.op === 'meta') {
        (result as { epoch: number }).epoch++;
      }
      return result;
    });
    await expect(readNativeOutputHistory(canvas.id)).rejects.toThrow('媒体任务与目录项目身份不一致');
    expect(reads).toBeLessThanOrEqual(1);
    expect(ipc.commit).not.toHaveBeenCalled();
  });

  it('AC-7 honors cancellation before retrying a concurrent save', async () => {
    const controller = new AbortController();
    const reads = onCanvasRead(() => { canvas.revision++; version++; controller.abort(); });
    await expect(readNativeOutputHistory(canvas.id, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(reads()).toBe(1);
    expect(ipc.commit).not.toHaveBeenCalled();
  });

  it('AC-7 never retries a delivery against a newer saved canvas', async () => {
    const task = await prepareNativeMediaTask(input());
    const record = await recordNativeMediaSubmission(task, task.lease, { taskId: 'write-conflict' });
    ipc.commit.mockClear();
    const reads = onCanvasRead(() => { canvas.revision++; version++; });
    const onCommitted = vi.fn();
    await expect(commitNativeMediaDelivery({ record, expectedCanvasRevision: canvas.revision,
      expectedAssetsRevision: 0, document: { nodes: [], edges: [], groups: [] } }, { onCommitted }))
      .rejects.toThrow('媒体任务与目录项目身份不一致');
    expect(reads()).toBe(1);
    expect(ipc.commit).not.toHaveBeenCalled();
    expect(onCommitted).not.toHaveBeenCalled();
    expect(rows.get(task.projectId)?.status).toBe('submitted');
  });
});

it('AC-4 chat completion is attached only to the original conversation and does not touch canvas nodes', async () => {
  const nodeId = 'media-message-' + crypto.randomUUID();
  const origin = { conversationId: 'room', messageId: 'original', agentTaskId: 'agent', deliveryMode: 'chat' as const };
  const unbind = bindNativeMediaOrigin(canvas.id, nodeId, origin);
  try {
    const task = await prepareNativeMediaTask({ ...input(), nodeId });
    const submitted = await recordNativeMediaSubmission(task, task.lease, { taskId: 'original-remote' });
    const delivered = await commitNativeMediaMessageDelivery(submitted, mediaPath);
    expect((await readNativeMediaMessageTasks(project.id, canvas.id, [origin])).records).toEqual([delivered]);
    expect(canvas.revision).toBe(6);
  } finally { unbind(); }
});

it('AC-5 binds a late acknowledgement to its original owner, never to the selected project', async () => {
  const task = await prepareNativeMediaTask(input());
  ipc.active = 'p2-' + crypto.randomUUID();
  await recordNativeMediaSubmission(task, task.lease, { taskId: 'late' });
  expect(ipc.commit).toHaveBeenLastCalledWith(project.id, expect.objectContaining({ bumpChangeRevision: true }), { mediaReceipt: true });
  expect(rows.get(task.projectId)?.remoteTaskId).toBe('late');
});

it('AC-6 upgrades outstanding receipts from IDB once and never submits a second job', async () => {
  const old = await prepareNativeMediaTask({ ...input(), sourceCanvasRevision: 0 }, { factory: indexedDB });
  await recordNativeMediaSubmission(old, old.lease, { unknown: true }, { factory: indexedDB });
  migrated = true;
  await expect(prepareNativeMediaTask(input())).rejects.toThrow('已有未结算');
  const saved = await listNativeMediaTasks(project.id);
  expect(saved).toMatchObject([{ status: 'outcome-unknown', operationId: old.operationId }]);
  expect(rows.size).toBe(1);
  await recordNativeMediaSubmission(old, old.lease, { taskId: 'recovered' });
  kv.clear();
  expect(await listNativeMediaTasks(project.id)).toMatchObject([{ remoteTaskId: 'recovered' }]);
});

it('AC-2 racing prepares cannot both reserve the same node', async () => {
  const results = await Promise.allSettled([prepareNativeMediaTask(input()), prepareNativeMediaTask(input())]);
  expect(results.filter(row => row.status === 'fulfilled')).toHaveLength(1);
  expect(results.find(row => row.status === 'rejected')?.reason.message).toContain('已有未结算');
  expect(rows.size).toBe(1);
});

describe('目录历史投影和引用保护', () => {
  const meta = { projectId: ipc.owner, changeRevision: 2, migratedFromIdbAt: undefined as number | undefined };
  const history = new Map<string, HistoryRecord>();
  const markers = new Map<string, { key: string; category: string; payload: unknown }>();
  const exchange: unknown[] = [];
  const editors: unknown[] = [];
  function entry(i: number): HistoryRecord {
    const relativePath = 'media/' + String(i).padStart(64, '0') + '.png';
    return { id: 'hist-native-' + ipc.canvas + '-' + crypto.randomUUID() + '-0', projectId: ipc.canvas, nodeId: 'node', nodeLabel: '图片',
      timestamp: i, prompt: nonce, output: 'asset://localhost/hidden', mediaUrl: 'asset://localhost/hidden', filePath: '/hidden',
      relativePath, storageRootRef: 'r2-11111111-1111-4111-8111-111111111111',
      nodeType: 'ai-image', model: 'model', provider: 'fixture', status: 'success' };
  }
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    meta.projectId = ipc.owner;
    meta.changeRevision = 2;
    meta.migratedFromIdbAt = undefined;
    history.clear(); markers.clear(); exchange.length = 0; editors.length = 0;
    ipc.read.mockReset().mockImplementation(async (owner: string, q: ProjectReadQuery) => {
      expect(owner).toBe(ipc.owner);
      if (q.op === 'meta') return { ...meta };
      if (q.op === 'projectOverview') return { meta: { ...meta }, project: { id: owner, epoch: 7 }, episodes: [],
        canvases: [{ projectId: owner, id: ipc.canvas, epoch: 5, revision: 13 }] };
      if (q.op === 'outputHistory') return [...history.values()];
      if (q.op === 'projectKv') return [...markers.values()];
      if (q.op === 'exchangeQuery') return structuredClone(exchange).map(row => row as { projectId: string })
        .filter(row => row.projectId > (q.pageAfter ?? '')).sort((a, b) => a.projectId < b.projectId ? -1 : 1);
      if (q.op === 'videoEditorProjects') return structuredClone(editors);
      if (q.op === 'transferJournalQuery' || q.op === 'retiredIds') return [];
      throw new Error(q.op);
    });
    ipc.commit.mockReset().mockImplementation(async (owner: string, batch: ProjectCommitBatch) => {
      expect(batch.operations.length).toBeLessThanOrEqual(5000);
      expect(owner).toBe(ipc.owner);
      expect(batch).toMatchObject({ expectedChangeRevision: meta.changeRevision, expectedProjectEpoch: 7,
        expectedCanvas: { canvasId: ipc.canvas, expectedEpoch: 5, expectedRevision: 13 }, bumpChangeRevision: true });
      for (const op of batch.operations) {
        if (op.op === 'putOutputHistory') history.set(op.id, JSON.parse(op.payloadJson) as HistoryRecord);
        if (op.op === 'deleteOutputHistory') history.delete(op.id);
        if (op.op === 'putProjectKv') markers.set(op.key, { key: op.key, category: op.category, payload: JSON.parse(op.payloadJson) });
      }
      meta.changeRevision++;
      return { ...meta };
    });
  });
  it('AC-4 常规保存与升级导入同样剥离媒体的本机路径，保留普通文本输出', async () => {
    const { folderPutOutputHistory } = await import('../../src/services/projectStore/folderDomainRepository');
    const record = entry(8);
    const text = { ...record, id: 'text', output: 'original text', nodeType: 'ai-text', storageRootRef: undefined, relativePath: undefined };
    ipc.commit.mockResolvedValueOnce(undefined);
    await folderPutOutputHistory(ipc.owner, [record, text]);
    const batch = ipc.commit.mock.lastCall![1] as ProjectCommitBatch;
    expect(batch.bumpChangeRevision).toBe(true);
    const payloads = batch.operations.flatMap(op => op.op === 'putOutputHistory' ? [JSON.parse(op.payloadJson)] : []);
    expect(payloads[0]).toMatchObject({ output: record.relativePath, mediaUrl: record.relativePath });
    expect(payloads[0]).not.toHaveProperty('filePath');
    expect(payloads[1].output).toBe('original text');
  });
  it('AC-4 原生输出与消费标记同批落盘，裁剪、删除和重放后仍只保留相对路径', async () => {
    const rows = Array.from({ length: 17 }, (_, index) => entry(index + 1));
    await putNativeOutputHistoryEntries(rows);
    expect(ipc.commit).toHaveBeenCalledOnce();
    expect(history.size).toBe(16);
    expect(history.has(rows[0].id)).toBe(false);
    expect(history.get(rows[1].id)).toMatchObject({ prompt: nonce, mediaUrl: rows[1].relativePath, output: rows[1].relativePath });
    expect(history.get(rows[1].id)).not.toHaveProperty('filePath');
    console.info('history', history.get(rows[1].id)?.prompt);
    expect(markers.size).toBe(17);
    await deleteHistoryEntryFromDb(ipc.canvas, rows[1].id);
    expect(await getUnprojectedNativeOutputHistory(rows)).toEqual([]);
    await putNativeOutputHistoryEntries(rows);
    expect(history.size).toBe(15);
  });
  it('AC-4 版本冲突不能单独消费待投影历史', async () => {
    const record = entry(9);
    ipc.commit.mockRejectedValueOnce(new Error('history-conflict'));
    await expect(putNativeOutputHistoryEntries([record])).rejects.toThrow('history-conflict');
    expect(await getUnprojectedNativeOutputHistory([record])).toEqual([record]);
    expect(markers.size).toBe(0);
  });
  it('AC-6 仅原位升级的工程可沿用同画布已消费标记', async () => {
    const record = entry(1);
    const db = await openDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_METADATA, 'readwrite');
      tx.objectStore(STORE_METADATA).put({ id: nativeHistoryProjectionKey(record.id), projectId: ipc.canvas });
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
    expect(await getUnprojectedNativeOutputHistory([record])).toEqual([record]);
    meta.migratedFromIdbAt = 10;
    expect(await getUnprojectedNativeOutputHistory([record])).toEqual([]);
    expect(markers.has(nativeHistoryProjectionKey(record.id))).toBe(true);
  });
  it('AC-7 目录回执覆盖同键旧副本，旧库独有未结记录继续保护文件', async () => {
    const old = { projectId: 'media-task:' + crypto.randomUUID(), kind: 'native-media-task-v1', ownerProjectId: ipc.owner,
      canvasId: ipc.canvas, status: 'submitted', operationId: crypto.randomUUID() };
    const db = (await openNativeProjectDatabase(true, {}))!;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(EXCHANGE, 'readwrite');
      tx.objectStore(EXCHANGE).put(old);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
    db.close();
    meta.migratedFromIdbAt = 10;
    expect(nativeStorageProjectProtected(await readNativeStorageSnapshot(), ipc.owner)).toBe(true);
    exchange.push({ ...old, status: 'delivered' });
    const current = await readNativeStorageSnapshot();
    expect(current.exchange).toEqual(exchange);
    expect(nativeStorageProjectProtected(current, ipc.owner)).toBe(false);
    exchange.push({ ...old, projectId: 'media-task:' + crypto.randomUUID(), operationId: crypto.randomUUID(), status: 'outcome-unknown' });
    expect(nativeStorageProjectProtected(await readNativeStorageSnapshot(), ipc.owner)).toBe(true);
  });
  it('AC-4 超过 5000 条回执时保持每个消费标记和可见历史同批，仍只展示最近 16 条', async () => {
    const records = Array.from({ length: 5100 }, (_, index) => entry(index + 1));
    await putNativeOutputHistoryEntries(records);
    expect(history.size).toBe(16);
    expect(history.has(records.at(-1)!.id)).toBe(true);
    expect(markers.size).toBe(5100);
    expect(ipc.commit).toHaveBeenCalledTimes(2);
  });
  it('AC-7 文件引用快照纳入目录中的独立剪辑轨道', async () => {
    const id = ipc.canvas + '::editor';
    editors.push({ id, projectId: ipc.canvas, nodeId: 'editor', name: 'fresh', schemaVersion: 0, createdAt: 1, updatedAt: 2,
      tracks: [{ id: 'track', name: 'video', kind: 'video', clips: [{ id: 'clip', fileName: 'video.mp4', kind: 'video',
        relativePath: 'video.mp4', timelineStart: 0, sourceIn: 0, sourceOut: 10 }] }] });
    expect((await readNativeStorageSnapshot()).exchange).toMatchObject([{ kind: 'video-editor-v1',
      ownerProjectId: ipc.owner, projectId: 'video-editor:' + id, canvasId: ipc.canvas, record: editors[0] }]);
  });
  it('AC-7 目录中混入其他项目行时关闭清理', async () => {
    exchange.push({ projectId: 'media-task:' + crypto.randomUUID(), ownerProjectId: 'p2-' + crypto.randomUUID(),
      kind: 'native-media-task-v1', status: 'delivered' });
    await expect(readNativeStorageSnapshot()).rejects.toThrow('新项目存储引用读取不完整');
  });
});

async function namedCandidate() {
  const files = await import('../../src/services/fileService');
  const local = await import('../../src/services/ai/nativeMedia/nativeMediaLocalResult');
  const key = 'a'.repeat(64), id = 'native-named-result-v1:' + key;
  const file = { relativePath: nonce + '.png', storage: 'project-root-image-v1' as const, bytes: 12, sha256: 'b'.repeat(64) };
  vi.spyOn(files, 'getProjectDataDir').mockResolvedValue('C:/fixture');
  const invoke = vi.fn().mockResolvedValue([{ path: file.relativePath, bytes: file.bytes, sha256: file.sha256 }]);
  vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke } });
  return { id, file, capture: () => local.captureNativeMediaLocalResult(canvas.id, 'C:/fixture/' + file.relativePath, file.storage, key) };
}

it('AC-4 checks the exact owner and canvas of the SQLite named candidate before publication', async () => {
  const { id, file, capture } = await namedCandidate();
  const payload = { ownerProjectId: project.id, canvasId: canvas.id, file };
  kv.set(id, { key: id, category: 'native-named-result-v1', payload });
  vi.stubGlobal('indexedDB', undefined);
  await expect(capture()).resolves.toEqual(file);
  payload.canvasId = 'another';
  await expect(capture()).rejects.toThrow('候选');
  payload.canvasId = canvas.id;
  payload.ownerProjectId = 'foreign';
  await expect(capture()).rejects.toThrow('候选');
  expect(ipc.commit).not.toHaveBeenCalled();
}, 20_000);

it('AC-6 copies a legacy named-result proof only for a migrated project and rechecks the key after CAS conflict', async () => {
  const { id, file, capture } = await namedCandidate();
  const { openDB, STORE_METADATA } = await import('../../src/services/indexedDb/schema');
  const db = await openDB();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_METADATA, 'readwrite');
    tx.objectStore(STORE_METADATA).put({ id, file });
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
  await expect(capture()).rejects.toThrow('原候选文件已变化');
  migrated = true;
  ipc.commit.mockImplementationOnce(async () => {
    version++;
    throw Object.assign(new Error('concurrent save'), { code: 'versionConflict' });
  });
  await expect(capture()).resolves.toEqual(file);
  expect(kv.get(id)?.payload).toEqual({ ownerProjectId: project.id, canvasId: canvas.id, file });
  await expect(capture()).resolves.toEqual(file);
  expect(ipc.commit).toHaveBeenCalledTimes(2);
  ipc.read.mockRejectedValueOnce(new Error('storage unavailable'));
  await expect(capture()).rejects.toThrow('storage unavailable');
});

it('AC-4 SQLite origin checks the stored assistant, task, conversation and media slot before submission', async () => {
  const { useAppStore } = await import('../../src/store/useAppStore');
  const execution = await import('../../src/services/projectExecutionContext');
  const { persistNativeMediaOrigin } = await import('../../src/services/ai/nativeMedia/nativeMediaOriginPersistence');
  const origin = { conversationId: 'room', messageId: 'original', agentTaskId: 'agent', deliveryMode: 'chat' as const };
  const conversation = { id: 'room', projectId: canvas.id, title: 'test', createdAt: 1, updatedAt: 1 };
  const message = { id: 'original', conversationId: 'room', agentTaskId: 'agent', role: 'assistant', content: nonce,
    timestamp: 1, status: 'streaming' };
  const task = { id: 'agent', conversationId: 'room', projectId: canvas.id, executionContext: context };
  const current = vi.spyOn(execution, 'isProjectExpectedContextCurrent').mockReturnValue(true);
  const base = useAppStore.getState();
  const state = vi.spyOn(useAppStore, 'getState').mockReturnValue({ ...base, conversations: [conversation],
    messages: [message], agentTasks: [task] } as unknown as typeof base);
  const stored = { ...message, projectId: canvas.id, sequence: 12, content: 'newer' };
  let room: Row | null = conversation, row: Row | null = stored;
  ipc.read.mockImplementation(async (owner: string, query: ProjectReadQuery) => {
    if (query.op !== 'chatMediaSnapshot') return structuredClone(read(owner, query));
    expect(owner).toBe(project.id);
    expect(query).toMatchObject({ conversationId: 'room', messageIds: ['original'] });
    return { conversation: room, messages: row ? [row] : [], maxSequence: row ? 12 : -1,
      messageCount: row ? 1 : 0, changeRevision: version };
  });
  const persist = () => persistNativeMediaOrigin(context, origin);
  try {
    vi.stubGlobal('indexedDB', undefined);
    await expect(persist()).resolves.toBeUndefined();
    expect(ipc.commit).toHaveBeenCalledTimes(1);
    expect(ipc.commit.mock.calls[0][1].operations).toEqual([]);
    for (const changes of [{ projectId: 'another' }, { conversationId: 'another' }, { agentTaskId: 'another' },
      { role: 'user' }, { mediaResult: { id: 'other' } }]) {
      row = { ...stored, ...changes };
      await expect(persist()).rejects.toThrow();
    }
    row = stored;
    for (room of [{ ...conversation, deletedAt: 1 }, { ...conversation, projectId: 'other' }, null]) {
      await expect(persist()).rejects.toThrow();
    }
    room = conversation;
    const slot = 'native-media-message-slot:original';
    kv.set(slot, { key: slot, category: 'native-media-message', payload: { id: slot } });
    await expect(persist()).rejects.toThrow();
    expect(ipc.commit).toHaveBeenCalledTimes(1);
    kv.clear();
    room = row = null;
    ipc.commit.mockImplementationOnce(async (owner: string, batch: ProjectCommitBatch) => {
      expect(batch.operations.map(op => op.op)).toEqual(['putChatConversation', 'putChatMessage']);
      expect(JSON.parse((batch.operations[1] as { payloadJson: string }).payloadJson)).toMatchObject({
        projectId: canvas.id, conversationId: 'room', agentTaskId: 'agent', sequence: 0, content: nonce,
      });
      return commit(owner, { ...batch, operations: [] });
    });
    await expect(persist()).resolves.toBeUndefined();
    expect(ipc.commit).toHaveBeenCalledTimes(2);
  } finally {
    state.mockRestore();
    current.mockRestore();
  }
}, 25_000);

it('AC-4 delivers one named image with its original ownership and reuses the receipt', async () => {
  const local = await import('../../src/services/ai/nativeMedia/nativeMediaLocalResult');
  vi.spyOn(local, 'readNativeMediaLocalResult').mockResolvedValue(undefined);
  const { retainNativeMediaOutputs } = await import('../../src/services/indexedDb/nativeMediaCollectionRepository');
  const { buildNativeMediaCollectionCanvas } = await import('../../src/services/ai/nativeMedia/nativeMediaCollectionCanvas');
  canvas.nodes = [{ id: nonce, type: 'ai-image', position: { x: 0, y: 0 },
    data: { type: 'ai-image', status: 'loading', prompt: '原输入', displayId: 1 } }];
  const task = await prepareNativeMediaTask({ ...input(), category: 'image', submissionKind: 'sync',
    fingerprintScheme: 'media-input-v2', modelRef: 'workflow/frozen', protocolDigest: 'a'.repeat(64),
    requestFingerprint: 'b'.repeat(64), recovery: { kind: 'workflow', workflowId: 'frozen', digest: 'a'.repeat(64) } });
  const file = { relativePath: '生成图像.png', bytes: 10, sha256: 'a'.repeat(64), category: 'image' as const,
    storage: 'project-root-image-v1' as const };
  const retained = await retainNativeMediaOutputs(task, [file]);
  const document = buildNativeMediaCollectionCanvas(canvas, retained);
  const data = { record: retained, expectedCanvasRevision: 6, expectedAssetsRevision: 0, document };
  await commitNativeMediaDelivery(data);
  expect(rows.get('native-generated-image-ownership-v1:' + task.operationId)).toMatchObject({
    ownerProjectId: project.id, canvasId: canvas.id, nodeId: nonce, relativePath: file.relativePath, sha256: file.sha256,
  });
  await expect(commitNativeMediaDelivery(data)).resolves.toMatchObject({ alreadyCommitted: true });
  expect(canvas.revision).toBe(7);
});

it('AC-6 waits for the original project to finish upgrading before saving a late provider id', async () => {
  const { inFlightUpgrades } = await import('../../src/services/projectStore/mediaMigration');
  const old = await prepareNativeMediaTask({ ...input(), sourceCanvasRevision: 0 }, { factory: indexedDB });
  let ready!: () => void;
  ipc.owner = '';
  const gate = new Promise<boolean>(resolve => { ready = () => resolve(true); });
  inFlightUpgrades.set(project.id, gate);
  try {
    const pending = recordNativeMediaSubmission(old, old.lease, { taskId: 'during-copy' });
    await new Promise(resolve => setTimeout(resolve, 0));
    ipc.owner = project.id;
    rows.set(old.projectId, structuredClone(old) as unknown as Row);
    ready();
    await pending;
    expect(rows.get(old.projectId)?.remoteTaskId).toBe('during-copy');
  } finally { ready(); inFlightUpgrades.delete(project.id); }
});

it('AC-6 reads every large receipt page before deciding whether a matching job exists', async () => {
  const first = await prepareNativeMediaTask(input());
  const second = { ...first, operationId: crypto.randomUUID(), nodeId: 'b' };
  second.projectId = 'media-task:' + second.operationId;
  rows.set(second.projectId, second as unknown as Row);
  ipc.read.mockImplementation(async (owner, query: ProjectReadQuery) => {
    const result = read(owner, query);
    if (query.op !== 'exchangeQuery' || query.recordKey) return result;
    return (result as Row[]).sort((a, b) => String(a.projectId).localeCompare(String(b.projectId)))
      .filter(row => String(row.projectId) > (query.pageAfter ?? '')).slice(0, 1);
  });
  expect(await listNativeMediaTasks(project.id)).toHaveLength(2);
});

describe('AC-4 folder chat delivery', () => {
  const conversationId = 'room', rootId = '消息'.repeat(30);
  let conversation: Row;
  const messages = new Map<string, Row>();
  const message = { id: rootId, conversationId, role: 'assistant' as const, content: nonce, timestamp: 3,
    status: 'done' as const, agentTaskId: 'agent' };
  beforeEach(() => {
    messages.clear();
    conversation = { id: conversationId, projectId: project.id, title: 'Chat', updatedAt: 1, messageCount: 0 };
    ipc.read.mockImplementation(async (owner, query: ProjectReadQuery) => {
      if (query.op !== 'chatMediaSnapshot') return structuredClone(read(owner, query));
      expect(owner).toBe(project.id);
      expect(query.conversationId).toBe(conversationId);
      const local = [...messages.values()].filter(row => row.conversationId === conversationId);
      return structuredClone({ conversation, messages: query.messageIds.map(id => messages.get(id)).filter(Boolean),
        maxSequence: Math.max(-1, ...local.map(row => Number(row.sequence))), messageCount: local.length, changeRevision: version });
    });
    ipc.commit.mockImplementation(async (owner, batch: ProjectCommitBatch) => {
      const receipt = commit(owner, { ...batch, operations: batch.operations.filter(op =>
        op.op !== 'putChatConversation' && op.op !== 'putChatMessage') });
      for (const op of batch.operations) {
        if (op.op === 'putChatConversation') conversation = JSON.parse(op.payloadJson);
        if (op.op === 'putChatMessage') messages.set(op.id, JSON.parse(op.payloadJson));
      }
      return receipt;
    });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  async function fixture() {
    const service = chatHistory;
    const verifyFile = vi.spyOn(localChatFiles, 'readNativeMediaLocalResult').mockResolvedValue(undefined);
    const operationId = crypto.randomUUID();
    const record: import('../../src/services/indexedDb/nativeMediaTaskRepository').NativeMediaTaskRecord = {
      projectId: 'media-task:' + operationId, kind: 'native-media-task-v1', operationId, ownerProjectId: project.id,
      canvasId: canvas.id, episodeId: null, projectEpoch: project.epoch, canvasEpoch: canvas.epoch,
      sourceCanvasRevision: canvas.revision, nodeId: nonce, inputFingerprint: 'a'.repeat(64),
      providerConfigId: 'provider', providerBase: 'https://example.test', category: 'video', status: 'delivered',
      deliveryDigest: 'd'.repeat(64), committedCanvasRevision: canvas.revision, resultRelativePath: mediaPath,
      lease: crypto.randomUUID(), revision: 4, createdAt: 1, updatedAt: 10,
      origin: { conversationId, messageId: rootId, agentTaskId: message.agentTaskId, deliveryMode: 'chat' },
      localResults: [{ category: 'video', relativePath: mediaPath, sha256: 'a'.repeat(64), bytes: 10 },
        { category: 'image', relativePath: 'media/' + 'b'.repeat(64) + '.png', sha256: 'b'.repeat(64), bytes: 8 }],
    };
    rows.set(record.projectId, { ...record });
    const deliver = () => service.projectNativeMediaMessageBatch(record, [undefined, undefined], () => true);
    return { service, record, deliver, verifyFile, extra: 'media-output-native-media-' + operationId + '-1' };
  }

  it('persists the original and appends all media in one batch, without re-creating a deleted result', async () => {
    const { service, record, deliver, verifyFile, extra } = await fixture();
    await service.persistMessage(message, canvas.id, conversationId);
    expect(messages.get(rootId)).toMatchObject({ projectId: project.id, sequence: 0, content: nonce });
    const first = await deliver();
    expect(first.created).toBe(true);
    expect(messages.get(extra)).toMatchObject({ sequence: 1, mediaResult: { kind: 'image' } });
    expect(conversation.messageCount).toBe(2);
    expect([...kv.keys()].every(key => new TextEncoder().encode(key).length <= 256)).toBe(true);
    expect((ipc.commit.mock.lastCall![1] as ProjectCommitBatch).operations.map(op => op.op).sort()).toEqual([
      'putChatConversation', 'putChatMessage', 'putChatMessage', 'putProjectKv', 'putProjectKv', 'putProjectKv',
    ]);
    await service.persistMessage({ ...message, content: 'late update' }, canvas.id, conversationId);
    expect(messages.get(rootId)).toMatchObject({ content: 'late update', mediaResult: { sourceUrl: mediaPath } });
    expect((await service.loadNativeMediaMessageProjection(record, new Set([extra])))?.map(row => row.id)).toEqual([extra]);
    messages.delete(extra); version++;
    await service.persistMessage({ ...message, id: extra }, canvas.id, conversationId);
    expect((await deliver()).messages.map(row => row.id)).toEqual([rootId]);
    expect(messages.has(extra)).toBe(false);
    expect(verifyFile).toHaveBeenCalledTimes(2);
    console.info('folder chat projection', first.messages[0].content);
  });

  it('re-reads the sequence on a conflict, and rejects an occupied extra message without any overwrite', async () => {
    const { service, deliver, extra } = await fixture();
    ipc.commit.mockImplementationOnce(async () => {
      messages.set('parallel', { id: 'parallel', conversationId, sequence: 4 });
      version++;
      throw Object.assign(new Error('stale'), { code: 'versionConflict' });
    });
    await service.persistMessage(message, project.id, conversationId);
    expect(messages.get(rootId)?.sequence).toBe(5);
    messages.set(extra, { id: extra, conversationId: 'other', sequence: 0 });
    await expect(deliver()).rejects.toThrow('身份被占用');
    expect(messages.get(extra)?.conversationId).toBe('other');
    expect(messages.get(rootId)?.mediaResult).toBeUndefined();
    expect(kv.size).toBe(0);
  });

  it('honors original upgrade receipts, including suppression when the original was removed', async () => {
    const { service, deliver, record } = await fixture();
    expect((await deliver()).messages).toEqual([]);
    const db = await openDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_METADATA, 'readwrite');
      for (const row of kv.values()) tx.objectStore(STORE_METADATA).put(row.payload);
      tx.oncomplete = () => resolve();
      tx.onabort = tx.onerror = () => reject(tx.error);
    });
    kv.clear();
    expect(await service.loadNativeMediaMessageProjection(record)).toBeUndefined();
    migrated = true;
    expect(await service.loadNativeMediaMessageProjection(record)).toEqual([]);
    await service.persistMessage(message, project.id, conversationId);
    expect(messages.has(rootId)).toBe(false);
  });

  it('AC-5 verifies files before writing and refuses to write after project switch', async () => {
    const { service, deliver, verifyFile } = await fixture();
    await service.persistMessage(message, project.id, conversationId);
    verifyFile.mockRejectedValueOnce(new Error('invalid digest'));
    await expect(deliver()).rejects.toThrow('invalid digest');
    verifyFile.mockImplementationOnce(async () => { ipc.active = 'another'; });
    await expect(deliver()).rejects.toThrow('已切换');
    expect(kv.size).toBe(0);
    expect(messages.get(rootId)?.mediaResult).toBeUndefined();
  });
});

it('AC-6 resumes an interrupted batch without losing a newer IDB acknowledgement or replacing live SQLite rows', async () => {
  const old = await prepareNativeMediaTask({ ...input(), sourceCanvasRevision: 0 }, { factory: indexedDB });
  rows.set(old.projectId, structuredClone(old) as unknown as Row);
  await recordNativeMediaSubmission(old, old.lease, { taskId: 'during-interruption' }, { factory: indexedDB });
  const key = 'media-receipts-v1';
  kv.set(key, { key, category: 'migration', payload: { version: 1, staging: [old.projectId], changeRevision: version } });
  migrated = true;
  expect(await listNativeMediaTasks(project.id)).toMatchObject([{ remoteTaskId: 'during-interruption' }]);
  expect(kv.get(key)?.payload).toEqual({ version: 1 });
});

it('AC-6 routes a pending original message by its canvas after the upgrade has registered the owner', async () => {
  const { inFlightUpgrades } = await import('../../src/services/projectStore/mediaMigration');
  const { folderMessageOwner } = await import('../../src/services/chat/folderMediaMessages');
  const core = await import('../../src/services/fs/core');
  vi.spyOn(core, 'getNativeProjectOwner').mockImplementation(id => id === canvas.id ? project.id : undefined);
  let ready!: () => void;
  ipc.owner = ipc.canvas = '';
  inFlightUpgrades.set(project.id, new Promise<boolean>(resolve => { ready = () => resolve(true); }));
  try {
    const pending = folderMessageOwner(canvas.id, 'old-room');
    await new Promise(resolve => setTimeout(resolve, 0));
    ipc.owner = project.id;
    ipc.canvas = canvas.id;
    ready();
    expect(await pending).toBe(project.id);
  } finally { ready(); inFlightUpgrades.delete(project.id); }
});

it('AC-3/5/8 limits directory preflight to the target, avoids IDB and guards the actual SQLite commit', async () => {
  const nodes = Array.from({ length: 599 }, (_, i) => ({ id: 'other-' + i, data: { type: 'ai-text', prompt: 'x'.repeat(1024) } }));
  canvas.nodes = [...canvas.nodes, ...nodes];
  let returnedBytes = 0;
  const accesses = vi.spyOn(indexedDB, 'open');
  ipc.read.mockImplementation(async (owner, query) => {
    const response = read(owner, query);
    returnedBytes += new TextEncoder().encode(JSON.stringify(response)).byteLength;
    return structuredClone(response);
  });
  const start = performance.now();
  const prepared = await prepareNativeMediaTask(input());
  await assertNativeMediaPrepared(prepared);
  const elapsed = performance.now() - start;
  const calls = ipc.read.mock.calls.map(([, query]) => query.op);
  const metrics = { node: rows.get(prepared.projectId)?.nodeId, nodes: canvas.nodes.length,
    full: calls.filter(op => op === 'canvasFull').length, inputs: calls.filter(op => op === 'mediaCanvasInputs').length,
    idb: accesses.mock.calls.length, reads: calls.length, commits: ipc.commit.mock.calls.length,
    returnedBytes, ms: +elapsed.toFixed(2) };
  console.info('MEDIA_PREFLIGHT', JSON.stringify(metrics));
  expect(metrics).toMatchObject({ node: nonce, full: 0, inputs: 1, idb: 0 });
  expect(calls).not.toContain('transferJournalQuery');
  expect(returnedBytes).toBeLessThan(50_000);
  expect(ipc.commit).toHaveBeenCalledTimes(2);
  for (const [, batch] of ipc.commit.mock.calls) {
    expect(batch.requireNoPendingTransfer).toBe(true);
    expect(batch.expectedCanvas).toEqual({ canvasId: canvas.id, expectedRevision: 6, expectedEpoch: canvas.epoch });
  }
});

it('AC-4 checks saved source identity, all incoming edges and target labels without the full graph', async () => {
  const sha256 = 'b'.repeat(64);
  const imageReference = { sourceNodeId: 'source', relativePath: 'media/' + sha256 + '.png', bytes: 12,
    sha256, mimeType: 'image/png' as const };
  const candidate = { ...input(), providerConfigId: 'volcengine', imageReference };
  canvas.nodes = [{ id: nonce, data: { type: 'ai-video', label: '  片头  ' } },
    { id: 'source', data: { type: 'source-image', relativePath: 'wrong.png' } }];
  canvas.edges = [{ id: 'e1', source: 'source', target: nonce }];
  await expect(prepareNativeMediaTask(candidate)).rejects.toThrow('保存的参考图片');
  canvas.nodes[1] = { id: 'source', data: { type: 'source-image', relativePath: imageReference.relativePath } };
  canvas.edges.push({ id: 'e2', source: 'unexpected', target: nonce });
  await expect(prepareNativeMediaTask(candidate)).rejects.toThrow('保存的参考图片');
  canvas.edges.pop();
  const task = await prepareNativeMediaTask(candidate);
  expect(task.namedRootVideoLabel).toBe('片头');
  expect(ipc.read.mock.calls.some(([, q]) => q.op === 'canvasFull')).toBe(false);
});

it('AC-4 rejects inconsistent persisted input metadata and leaves no prepared row', async () => {
  ipc.read.mockImplementation(async (owner, query) => {
    const row = read(owner, query);
    return query.op === 'mediaCanvasInputs' ? { ...row, revision: 0 } : structuredClone(row);
  });
  await expect(prepareNativeMediaTask(input())).rejects.toThrow();
  expect(rows.size).toBe(0);
});

describe('media submission baseline', () => {
  const requested = new Set<string>();
  const imageNode = (id: string) => ({ id, type: 'source-image', data: { type: 'source-image', imageUrl: 'image-' + id } });
  const capture = (id: string, scheme: 'media-input-v3' | 'video-input-v1' = 'media-input-v3') =>
    captureNativeVideoSubmissionBaseline(context, id, undefined, scheme, { preparedReferences: true,
      preparation: { context, canvasRevision: canvas.revision, assertCurrent() {}, release() {} } });
  beforeEach(() => {
    requested.clear();
    registerNativeProjectFolders([{ id: canvas.id, projectId: project.id }]);
    const target = { id: nonce, data: { type: 'ai-video', prompt: '@{script:文档}', workflowInputs: { image: '@{direct:图片}' } } };
    canvas.nodes = [target, imageNode('direct'), imageNode('source'), imageNode('unused'), imageNode('avatar'),
      { id: 'board', data: { type: 'ai-storyboard', storyboardRows: 2, storyboardCols: 2, imageUrl: 'sheet' } },
      { id: 'script', data: { type: 'ai-text', output: '@{board/cell/1:分镜} @drama{actor:人物}' } }];
    canvas.edges = [{ id: 'in', source: 'source', target: nonce }, { id: 'out', source: nonce, target: 'unused' }];
    const base = preflightStore.getState();
    vi.spyOn(preflightStore, 'getState').mockReturnValue({ ...base, projectExecutionContext: context, projectLoadStatus: 'ready',
      currentProjectId: canvas.id, projects: [{ id: canvas.id }], nodes: structuredClone(canvas.nodes), edges: structuredClone(canvas.edges),
      dramaAssets: { characters: [{ id: 'actor', kind: 'character', imageNodeId: 'avatar' }], props: [], scenes: [] },
    } as unknown as typeof base);
    ipc.read.mockImplementation(async (owner: string, query: ProjectReadQuery) => {
      const result = read(owner, query);
      if (query.op === 'mediaCanvasInputs') {
        expect(query.nodeIds?.length ?? 0).toBeLessThanOrEqual(512);
        for (const node of (result as { nodes: Row[] }).nodes) requested.add(String(node.id));
      }
      return structuredClone(result);
    });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it.each(['receipt', 'canvas', 'busy'] as const)('重新核实提交前的保存基线 %s，不跨画布版本或重试写入', async cause => {
    let metadataReads = 0;
    ipc.read.mockImplementation(async (owner: string, query: ProjectReadQuery) => {
      if (query.op === 'meta' && (++metadataReads === 1 || cause === 'busy')) {
        version++;
        if (cause === 'canvas') canvas.revision++;
      }
      return structuredClone(read(owner, query));
    });
    if (cause === 'receipt') await expect(capture(nonce)).resolves.toMatchObject({ canvasRevision: canvas.revision });
    else await expect(capture(nonce)).rejects.toThrow('保存的画布身份已变化');
    expect(metadataReads).toBe(cause === 'receipt' ? 2 : cause === 'busy' ? 3 : 1);
    expect(ipc.commit).not.toHaveBeenCalled();
  });

  it('AC-3 reads exactly the saved graph dependencies including script images and character sources', async () => {
    await expect(capture(nonce)).resolves.toMatchObject({ canvasRevision: canvas.revision });
    expect([...requested].sort()).toEqual([nonce, 'script', 'direct', 'source', 'board', 'avatar'].sort());
    expect(ipc.read.mock.calls.map(([, query]) => query.op)).not.toContain('canvasFull');
    console.info('media input target', nonce, 'dependencies', requested.size - 1);
  });

  it('AC-4 rejects changed script material found only on the stored canvas', async () => {
    const stored = canvas.nodes.find(value => (value as Row).id === 'script') as { data: { output: string } };
    stored.data.output = '@{saved-only:插图}';
    canvas.nodes.push(imageNode('saved-only'));
    await expect(capture(nonce)).rejects.toThrow('保存的节点或参考素材');
    expect(requested.has('saved-only')).toBe(true);
  });

  it('AC-4 refuses a changed dependency even though the saved canvas revision matches', async () => {
    const board = canvas.nodes.find(value => (value as Row).id === 'board') as { data: { imageUrl: string } };
    board.data.imageUrl = 'changed';
    await expect(capture(nonce)).rejects.toThrow('保存的节点或参考素材');
  });

  it('AC-3 follows an exact shot through nested rows and its image frame for legacy fingerprints', async () => {
    canvas.nodes = [{ id: nonce, data: { type: 'ai-video', prompt: '@{sheet/shot/1:镜头}' } },
      { id: 'sheet', data: { type: 'ai-shotlist', shotlistRows: [{ id: '1', content: '@{child/shot/2:镜头}' }] } },
      { id: 'child', data: { type: 'ai-shotlist', shotlistRows: [{ id: '2', content: 'scene', frame: { kind: 'image', nodeId: 'frame' } }] } },
      imageNode('frame'), imageNode('unused')];
    canvas.edges = [];
    const state = preflightStore.getState();
    vi.mocked(preflightStore.getState).mockReturnValue({ ...state, nodes: structuredClone(canvas.nodes), edges: [] } as typeof state);
    await expect(capture(nonce, 'video-input-v1')).resolves.toMatchObject({ canvasRevision: canvas.revision });
    expect([...requested].sort()).toEqual([nonce, 'sheet', 'child', 'frame'].sort());
  });

  it('AC-3 splits large reference lists while keeping all incoming edges in the first read', async () => {
    const refs = Array.from({ length: 513 }, (_, i) => imageNode('ref-' + i));
    canvas.nodes = [{ id: nonce, data: { type: 'ai-video', prompt: refs.map(row => '@{' + row.id + ':x}').join(' ') } },
      ...refs, imageNode('source')];
    const state = preflightStore.getState();
    vi.mocked(preflightStore.getState).mockReturnValue({ ...state, nodes: structuredClone(canvas.nodes) } as typeof state);
    await expect(capture(nonce)).resolves.toMatchObject({ canvasRevision: canvas.revision });
    const reads = ipc.read.mock.calls.map(([, query]) => query).filter(query => query.op === 'mediaCanvasInputs');
    expect(reads.map(query => query.includeIncoming)).toEqual([true, false]);
    expect(requested.size).toBe(515);
  });

  it('AC-3 checks a chat-only submission from the overview without loading nodes', async () => {
    const id = 'media-message-' + crypto.randomUUID();
    const release = bindNativeMediaOrigin(canvas.id, id, { conversationId: 'room', messageId: 'msg', deliveryMode: 'chat' },
      { material: nonce, assertCurrent() {} });
    try {
      await expect(capture(id)).resolves.toMatchObject({ canvasRevision: canvas.revision });
      expect(ipc.read.mock.calls.map(([, query]) => query.op)).toEqual(['projectOverview']);
    } finally { release(); }
  });

  it('AC-4 stops reading if the reservation expires while reading the first input slice', async () => {
    const cancelled = () => {
      if (ipc.read.mock.calls.some(([, query]) => query.op === 'mediaCanvasInputs')) throw new Error('cancelled');
    };
    await expect(captureNativeVideoSubmissionBaseline(context, nonce, undefined, 'media-input-v3', { preparedReferences: true,
      preparation: { context, canvasRevision: canvas.revision, assertCurrent: cancelled, release() {} },
    })).rejects.toThrow('cancelled');
    expect(ipc.read.mock.calls.at(-1)?.[1].op).toBe('mediaCanvasInputs');
  });

  it('AC-4 rejects missing targets and missing saved source images', async () => {
    canvas.nodes = (canvas.nodes as Row[]).filter(row => row.id !== 'source');
    await expect(capture(nonce)).rejects.toThrow('保存的节点或参考素材');
    canvas.nodes = [];
    await expect(capture(nonce)).rejects.toThrow('保存的节点或参考素材');
  });

  it('AC-7 still reads a legacy canvas through IndexedDB without a directory bridge', async () => {
    const registry = await import('../../src/services/projectStore/registryCache');
    vi.spyOn(registry, 'isFolderStoreEnabled').mockReturnValue(false);
    const id = 'media-message-' + crypto.randomUUID();
    const release = bindNativeMediaOrigin(canvas.id, id, { conversationId: 'legacy', messageId: 'msg', deliveryMode: 'chat' },
      { material: nonce, assertCurrent() {} });
    try {
      canvas.revision = 0;
      await expect(capture(id)).resolves.toMatchObject({ canvasRevision: 0 });
      expect(ipc.read).not.toHaveBeenCalled();
    } finally { release(); }
  });
});

it('AC-3 serializes and restores the material root with overview metadata alone', async () => {
  registerNativeProjectFolders([{ id: canvas.id, projectId: project.id }]);
  const core = await import('../../src/services/fs/core');
  const storage = await import('../../src/services/storageService');
  const root = vi.spyOn(core, 'getProjectDataDir').mockResolvedValue('isolated-project');
  try {
    await storage.normalizeProjectMediaNodes(canvas.id, [{ id: nonce, type: 'ai-image', position: { x: 0, y: 0 },
      data: { type: 'ai-image', label: 'image', storageRootRef: canvas.storageRootRef } }]);
    expect(ipc.read.mock.calls.map(([, query]) => query.op)).toEqual(['projectOverview']);
  } finally { root.mockRestore(); }
});

it('AC-5 preflights a migrated directory without reopening the legacy database after receipt handoff', async () => {
  migrated = true;
  await listNativeMediaTasks(project.id);
  expect(kv.get('media-receipts-v1')?.payload).toEqual({ version: 1 });
  const opens = vi.spyOn(indexedDB, 'open');
  ipc.read.mockClear();
  try {
    const task = await prepareNativeMediaTask(input());
    await assertNativeMediaPrepared(task);
    expect(opens).not.toHaveBeenCalled();
    const calls = ipc.read.mock.calls.map(([, query]) => query.op);
    expect(calls).not.toContain('transferJournalQuery');
    expect(calls).not.toContain('canvasFull');
    console.info('MIGRATED_PREFLIGHT', task.nodeId, 'idb', opens.mock.calls.length);
  } finally { opens.mockRestore(); }
});

it('AC-4 stops a submission when the saved target changes its category', async () => {
  canvas.nodes = [{ id: nonce, data: { type: 'ai-audio' } }];
  await expect(prepareNativeMediaTask(input())).rejects.toThrow('原节点与媒体类型不一致');
  expect(ipc.commit).not.toHaveBeenCalled();
});
