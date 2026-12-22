/** 真实隔离的原生视频交付、回执和历史；文件系统与会话只用测试数据。 */
import { webcrypto } from 'node:crypto';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { CanvasContext } from '../../src/types/project';
import type { NativeMediaLocalOutput } from '../../src/types/media';
import { buildNativeMediaCollectionCanvas } from '../../src/services/ai/nativeMedia/nativeMediaCollectionCanvas';
import { createNativeNodeTrashGuard } from '../../src/services/fs/nativeNodeTrash';
import { readNativeStorageSnapshot } from '../../src/services/fs/nativeStorageReferences';
import { createNativeProject, EXCHANGE, openNativeProjectDatabase, saveNativeProjectView, transact } from '../../src/services/indexedDb/nativeProjectRepository';
import { prepareNativeMediaTask } from '../../src/services/indexedDb/nativeMediaTaskRepository';
import { retainNativeMediaOutputs } from '../../src/services/indexedDb/nativeMediaCollectionRepository';
import { commitNativeMediaDelivery } from '../../src/services/indexedDb/nativeMediaDelivery';
import { readNativeOutputHistory } from '../../src/services/indexedDb/nativeOutputHistory';
import {
  beginNativeWorkflowSubmission, createNativeWorkflowReceipt, retainNativeWorkflowSubmission,
  retainNativeWorkflowSyncOutputs, retainNativeWorkflowTaskOutputs,
} from '../../src/services/indexedDb/nativeWorkflowRepository';

const io = vi.hoisted(() => ({ owner: '', messages: vi.fn() }));
vi.mock('../../src/services/fs/core', () => ({
  getNativeProjectOwner: () => io.owner, getProjectDataDir: async () => '/projects/test',
}));
vi.mock('../../src/services/ai/nativeMedia/nativeMediaLocalResult', () => ({ readNativeMediaLocalResult: vi.fn() }));
vi.mock('../../src/services/indexedDbService', () => ({
  getProjectConversations: async () => [{ id: 'conversation' }], getConversationMessages: io.messages,
}));

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  vi.stubGlobal('crypto', webcrypto);
  io.messages.mockResolvedValue({ messages: [], total: 0 });
});
afterEach(() => vi.unstubAllGlobals());

async function deliver(mode: 'comfy' | 'sync' | 'direct' | 'multiple' = 'comfy') {
  const root = await createNativeProject({ name: '隔离视频回收' });
  const projectId = root.project.id;
  io.owner = projectId;
  const canvasId = root.canvas!.id, nodeId = 'source', rootRef = root.project.storageRootRef;
  const context: CanvasContext = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'test',
    projectId, canvasId, projectEpoch: root.project.epoch, canvasEpoch: root.canvas!.epoch, canvasRevision: 0, episodeId: null };
  const { canvas } = await saveNativeProjectView({ projectId, canvasId, episodeId: null, expectedProjectEpoch: context.projectEpoch,
    expectedCanvasEpoch: context.canvasEpoch, expectedCanvasRevision: 0, document: { edges: [], groups: [],
      nodes: [{ id: nodeId, type: 'ai-video', position: { x: 0, y: 0 }, data: { type: 'ai-video', status: 'loading', label: '生成视频' } }] } });
  const operationId = crypto.randomUUID(), taskId = 'original-prompt', digest = 'a'.repeat(64);
  const workflow = mode === 'comfy' || mode === 'sync';
  const providerConfigId = mode === 'comfy' ? 'comfyui' : 'fixture';
  const providerBase = 'https://fixture.example', workflowId = 'frozen';
  let task = await prepareNativeMediaTask({ context, operationId, nodeId, providerConfigId, providerBase, category: 'video',
    submissionKind: mode === 'comfy' ? 'async' : 'sync', sourceCanvasRevision: canvas.revision, inputFingerprint: 'c'.repeat(64),
    recovery: workflow ? { kind: 'workflow', workflowId, digest } : { kind: 'general-protocol', modelId: 'video', digest } });
  const relativePath = '生成视频_' + (process.env.GUARD_TEST_NONCE ?? '4') + '.mp4';
  const bytes = 81, sha256 = 'b'.repeat(64);
  const outputs: NativeMediaLocalOutput[] = [{ relativePath, category: 'video', storage: 'project-root-video-v1', bytes, sha256 }];
  if (mode === 'multiple') outputs.push({ ...outputs[0], relativePath: '另一份.mp4' });
  if (workflow) {
    const receipt = await createNativeWorkflowReceipt(task, { adapter: mode === 'comfy' ? 'comfyui' : 'workflow-api',
      connectionId: providerConfigId, providerBase, category: 'video', workflowId, digest }, 1);
    const slot = receipt.submissions[0].id;
    task = (await beginNativeWorkflowSubmission(task, slot)).record;
    if (mode === 'sync') task = (await retainNativeWorkflowSyncOutputs(task, slot, outputs)).record;
    else {
      task = (await retainNativeWorkflowSubmission(task, slot, { taskId })).record;
      task = (await retainNativeWorkflowTaskOutputs(task, taskId, { outputs })).record;
    }
  }
  task = await retainNativeMediaOutputs(task, outputs);
  const document = buildNativeMediaCollectionCanvas(canvas, task);
  await commitNativeMediaDelivery({ record: task, document, expectedCanvasRevision: canvas.revision, expectedAssetsRevision: 0 });
  const intent = { projectId, canvasId, nodeId, rootRef, artifactId: 'native-media-' + operationId,
    originalRelativePath: relativePath, bytes, sha256, stagedName: 'native-video-' + crypto.randomUUID() + '.mp4' };
  return { intent, operationId, path: '/projects/test/' + relativePath,
    check: () => createNativeNodeTrashGuard(canvasId, [nodeId], intent) };
}

it.each(['comfy', 'sync', 'direct'] as const)('%s 单份成片仅从只读投影排除本次输出，原回执与可恢复历史不变', async (mode) => {
  const { intent, operationId, path, check } = await deliver(mode);
  const snapshot = await readNativeStorageSnapshot();
  const pending = check();
  await expect(pending).resolves.toHaveProperty('generatedOwnership', { ownerProjectId: intent.projectId, canvasId: intent.canvasId, nodeId: intent.nodeId,
    operationId, rootRef: intent.rootRef, relativePath: intent.originalRelativePath, bytes: intent.bytes, sha256: intent.sha256 });
  const guard = await pending;
  expect(guard.references).not.toContain(path);
  await expect(guard.isCurrent()).resolves.toBe(true);
  expect(await readNativeStorageSnapshot()).toEqual(snapshot);
  expect(await readNativeOutputHistory(intent.canvasId)).toMatchObject([{ relativePath: intent.originalRelativePath, sha256: intent.sha256 }]);
  expect((await createNativeNodeTrashGuard(intent.canvasId, [intent.nodeId])).references).toContain(path);
  if (process.env.GUARD_TEST_NONCE) console.log('verified video history', guard.generatedOwnership?.relativePath);
});

it('回收前出现新的会话引用时，旧核验失效且再次核验保护原件', async () => {
  const { path, check } = await deliver();
  const guard = await check();
  io.messages.mockResolvedValue({ messages: [{ mediaResult: { filePath: path } }], total: 1 });
  await expect(guard.isCurrent()).resolves.toBe(false);
  expect((await check()).references).toContain(path);
});

it('一份任务关联多份输出时不能凭首条记录回收', async () => {
  const { check } = await deliver('multiple');
  await expect(check()).rejects.toThrow();
});

it('由任务补出的历史不能替代真实交付的历史行', async () => {
  const { check, intent, operationId } = await deliver();
  const db = (await openNativeProjectDatabase(false, {}))!;
  try {
    await transact(db, 'readwrite', {}, async (tx) => {
      tx.objectStore(EXCHANGE).delete(`output-history:hist-native-${intent.canvasId}-${operationId}-0`);
    }, [EXCHANGE]);
  } finally { db.close(); }
  expect(await readNativeOutputHistory(intent.canvasId)).toMatchObject([{ relativePath: intent.originalRelativePath }]);
  await expect(check()).rejects.toThrow('视频输出历史与原任务不匹配');
});

it.each(['native-media-task-v1', 'native-workflow-v1', 'native-output-history-v1'])('%s 归属变化即停止，不能只按文件名回收', async (kind) => {
  const { check } = await deliver();
  const guard = await check();
  const row = (await readNativeStorageSnapshot()).exchange.find((value) => (value as { kind: string }).kind === kind) as Record<string, unknown>;
  const db = (await openNativeProjectDatabase(false, {}))!;
  try {
    await transact(db, 'readwrite', {}, async (tx) => {
      tx.objectStore(EXCHANGE).put({ ...row, ...(kind === 'native-output-history-v1' ? { sha256: 'f'.repeat(64) } : { nodeId: 'other' }) });
    }, [EXCHANGE]);
  } finally { db.close(); }
  await expect(guard.isCurrent()).resolves.toBe(false);
  await expect(check()).rejects.toThrow();
});
