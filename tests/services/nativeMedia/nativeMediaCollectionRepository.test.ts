/** 隔离 fake IndexedDB 与固定字节核验替身；不访问真实项目或模型。 */
import { webcrypto } from 'node:crypto';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { CanvasContext } from '../../../src/types/project';
import type { NativeMediaLocalOutput } from '../../../src/types/media';
import { createNativeProject, EXCHANGE, openNativeProjectDatabase, readNativeProjectCapture, saveNativeProjectView } from '../../../src/services/indexedDb/nativeProjectRepository';
import { readNativeGeneratedImageOwnership } from '../../../src/services/indexedDb/nativeGeneratedImageOwnership';
import { prepareNativeMediaTask, claimNativeMediaRecovery, listNativeMediaTasks, recordNativeMediaSubmission } from '../../../src/services/indexedDb/nativeMediaTaskRepository';
import { retainNativeMediaOutputs } from '../../../src/services/indexedDb/nativeMediaCollectionRepository';
import { buildNativeMediaCollectionCanvas } from '../../../src/services/ai/nativeMedia/nativeMediaCollectionCanvas';
import { commitNativeMediaDelivery } from '../../../src/services/indexedDb/nativeMediaDelivery';
import { readNativeOutputHistory } from '../../../src/services/indexedDb/nativeOutputHistory';
import { nativeMediaLocalOutputs, validateNativeMediaLocalOutputs } from '../../../src/services/ai/nativeMedia/nativeMediaCollection';
import { GOOGLE_NANO_BANANA_3_LAYER_MODE } from '../../../src/services/ai/providers/googleModelManifest';

const files = vi.hoisted(() => ({ read: vi.fn(async () => {}) }));
vi.mock('../../../src/services/ai/nativeMedia/nativeMediaLocalResult', () => ({ readNativeMediaLocalResult: files.read }));
let factory: IDBFactory;
beforeEach(() => { factory = new IDBFactory(); vi.stubGlobal('crypto', webcrypto); vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  files.read.mockReset(); files.read.mockResolvedValue(undefined); });
afterEach(() => vi.unstubAllGlobals());
const output = (letter: string, category: NativeMediaLocalOutput['category']): NativeMediaLocalOutput => ({
  relativePath: `media/${letter.repeat(64)}.${category === 'image' ? 'png' : category === 'audio' ? 'mp3' : 'mp4'}`,
  sha256: letter.repeat(64), bytes: 10, category,
});
it('marks the z-order of retained native Google layer files and leaves ordinary media ungrouped as layers', async () => {
  const { canvas, record } = await fixture(true, 'image');
  const background = output('a', 'image');
  const localResults = [{ ...background, relativePath: background.relativePath.replace(/\.png$/, '.jpg') },
    output('b', 'image'), output('c', 'image')];
  const ready = { ...record, localResults, resultRelativePath: localResults[0].relativePath };
  const layered = buildNativeMediaCollectionCanvas(canvas, {
    ...ready, recovery: { kind: 'general-protocol', modelId: GOOGLE_NANO_BANANA_3_LAYER_MODE, digest: 'a'.repeat(64) },
  });
  const nodes = layered.nodes as { data: Record<string, unknown> }[];
  expect(nodes.map(({ data }) => data.imageLayer)).toEqual([0, 1, 2].map((index) => ({ index, count: 3 })));
  expect(nodes.map(({ data }) => data.imageUrl)).toEqual(localResults.map((result) => result.relativePath));
  expect((buildNativeMediaCollectionCanvas(canvas, ready).nodes[0] as typeof nodes[number]).data.imageLayer).toBeUndefined();
});

it('原生中转分层保留每层序号，普通中转结果不冒充图层', async () => {
  const { canvas, record } = await fixture(true, 'image');
  const localResults = ['a', 'b', 'c'].map((letter) => output(letter, 'image'));
  for (const modelId of ['canvas-layers-beatapi-nano-banana-3', 'nano-banana-3']) {
    const body = buildNativeMediaCollectionCanvas(canvas, {
      ...record, localResults, resultRelativePath: localResults[0].relativePath,
      providerConfigId: 'my-beat', modelRef: 'my-beat/' + modelId,
      recovery: { kind: 'general-protocol', modelId, digest: 'a'.repeat(64) },
    });
    const nodes = body.nodes as { data: Record<string, unknown> }[];
    expect(nodes.map(({ data }) => data.imageLayer)).toEqual([0, 1, 2].map((index) =>
      modelId.startsWith('canvas-') ? { index, count: 3 } : undefined));
  }
});

it('keeps the named root file proof across a recovered delivery, saved canvas and output history', async () => {
  const { record, canvas, context } = await fixture(false, 'video');
  const bytes = 10, sha256 = 'a'.repeat(64), relativePath = 'E01-01｜台灯下.mp4';
  const file: NativeMediaLocalOutput = { category: 'video', storage: 'project-root-video-v1', relativePath, bytes, sha256 };
  expect(record.namedRootVideo).toBe(true);
  await retainNativeMediaOutputs(record, [file], { factory });
  const resumed = await claimNativeMediaRecovery(record.operationId, { ...context, runtimeEpoch: 'after-restart' }, { factory });
  const document = buildNativeMediaCollectionCanvas(canvas, resumed);
  await commitNativeMediaDelivery({ record: resumed, expectedCanvasRevision: canvas.revision, expectedAssetsRevision: 0, document }, { factory });
  const reopened = await readNativeProjectCapture(context.projectId, { factory });
  expect(reopened?.aggregate.canvases[0].nodes[0]).toMatchObject({ data: {
    relativePath, videoUrl: relativePath, nativeRootVideo: { bytes, sha256 },
  } });
  expect(await readNativeOutputHistory(context.canvasId, { factory })).toEqual([
    expect.objectContaining({ relativePath, bytes, sha256, storage: file.storage }),
  ]);
  expect(() => validateNativeMediaLocalOutputs([{ ...file, category: 'image' }])).toThrow();
});

it('原生单张生成图片在同一交付事务登记归属，失败和重复提交不会留下多笔归属', async () => {
  const { record, canvas, context } = await fixture(true, 'image');
  const relativePath = '生成图像.png', bytes = 10, sha256 = 'a'.repeat(64);
  const retained = await retainNativeMediaOutputs(record, [{ relativePath, bytes, sha256, category: 'image', storage: 'project-root-image-v1' }], { factory });
  const document = buildNativeMediaCollectionCanvas(canvas, retained);
  const check = async () => {
    const db = (await openNativeProjectDatabase(false, { factory }))!;
    try {
      return await new Promise<unknown>((resolve, reject) => {
        const tx = db.transaction(EXCHANGE);
        const request = tx.objectStore(EXCHANGE).get(`native-generated-image-ownership-v1:${record.operationId}`);
        tx.oncomplete = () => resolve(request.result);
        tx.onabort = () => reject(tx.error);
      });
    } finally { db.close(); }
  };
  const input = { record: retained, expectedCanvasRevision: canvas.revision, expectedAssetsRevision: 0, document };
  expect(await check()).toBeUndefined();
  files.read.mockRejectedValueOnce(new Error('changed bytes'));
  await expect(commitNativeMediaDelivery(input, { factory })).rejects.toThrow('changed bytes');
  expect(await check()).toBeUndefined();
  expect(await listNativeMediaTasks(context.projectId, { factory })).toMatchObject([{ status: 'submitted' }]);
  await commitNativeMediaDelivery(input, { factory });
  const row = readNativeGeneratedImageOwnership(await check());
  expect(row).toMatchObject({ ownerProjectId: context.projectId, canvasId: context.canvasId, rootRef: retained.resultRootRef,
    nodeId: retained.nodeId, operationId: record.operationId, relativePath, bytes, sha256 });
  await expect(commitNativeMediaDelivery(input, { factory })).resolves.toMatchObject({ alreadyCommitted: true });
  expect(await check()).toEqual(row);
  expect(await readNativeOutputHistory(context.canvasId, { factory })).toMatchObject([{ relativePath, bytes, sha256 }]);
});
async function fixture(sync: boolean, category: NativeMediaLocalOutput['category'] = 'audio', sourceType = `ai-${category}`) {
  const root = await createNativeProject({ name: '隔离完整媒体作业' }, { factory });
  const context: CanvasContext = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'original', projectId: root.project.id,
    projectEpoch: root.project.epoch, canvasId: root.canvas!.id, canvasEpoch: root.canvas!.epoch, canvasRevision: 0, episodeId: null };
  const { canvas } = await saveNativeProjectView({ projectId: context.projectId, canvasId: context.canvasId, episodeId: null,
    expectedProjectEpoch: context.projectEpoch, expectedCanvasEpoch: context.canvasEpoch, expectedCanvasRevision: 0,
    document: { nodes: [{ id: 'source', type: sourceType, position: { x: 0, y: 0 }, data: { type: sourceType, displayId: 1,
      prompt: '原输入', status: 'loading', animationFrames: 8, animationAction: 'idle', characterLibraryLinks: [{ characterId: 'original-role' }] } }], edges: [], groups: [] } }, { factory });
  let record = await prepareNativeMediaTask({ context, operationId: crypto.randomUUID(), nodeId: 'source', providerConfigId: 'provider', providerBase: 'https://fixture.example',
    category, submissionKind: sync ? 'sync' : 'async', fingerprintScheme: 'media-input-v2', modelRef: 'workflow/frozen',
    protocolDigest: 'a'.repeat(64), requestFingerprint: 'b'.repeat(64), inputFingerprint: 'c'.repeat(64), sourceCanvasRevision: canvas.revision,
    recovery: { kind: 'workflow', workflowId: 'frozen', digest: 'a'.repeat(64) } }, { factory });
  if (!sync) record = await recordNativeMediaSubmission(record.operationId, record.lease, { taskId: 'original-task' }, { factory });
  return { context, canvas, record };
}

it('同步完整混合产物先耐久保留，重启无远端ID仍可按原集合原子交付', async () => {
  const { context, canvas, record } = await fixture(true);
  const outputs = [output('a', 'audio'), output('b', 'image'), output('c', 'video')];
  const retained = await retainNativeMediaOutputs(record, outputs, { factory });
  expect(retained).toMatchObject({ status: 'submitted', resultRelativePath: outputs[0].relativePath });
  expect(retained.remoteTaskId).toBeUndefined(); expect(nativeMediaLocalOutputs(retained)).toEqual(outputs);
  const resumed = await claimNativeMediaRecovery(record.operationId, { ...context, runtimeEpoch: 'after-restart' }, { factory });
  const body = buildNativeMediaCollectionCanvas(canvas, resumed);
  expect(body.nodes).toHaveLength(3);
  expect((body.nodes[1] as { data: Record<string, unknown> }).data).toMatchObject({ type: 'source-image', imageUrl: outputs[1].relativePath });
  expect((body.nodes[1] as { data: Record<string, unknown> }).data.characterLibraryLinks).toBeUndefined();
  await expect(commitNativeMediaDelivery({ record: resumed, expectedCanvasRevision: canvas.revision, expectedAssetsRevision: 0,
    document: { ...body, nodes: body.nodes.slice(0, 2) } }, { factory })).rejects.toThrow('完整');
  expect((await listNativeMediaTasks(context.projectId, { factory }))[0].status).toBe('submitted');
  const delivered = await commitNativeMediaDelivery({ record: resumed, expectedCanvasRevision: canvas.revision, expectedAssetsRevision: 0, document: body }, { factory });
  expect(delivered.record.status).toBe('delivered');
  expect((await readNativeProjectCapture(context.projectId, { factory }))!.aggregate.canvases[0].nodes).toHaveLength(3);
});

it('任何产物字节失败都不发布部分集合，原异步ID保留且不能替换冻结结果', async () => {
  const { context, record } = await fixture(false);
  const outputs = [output('d', 'audio'), output('e', 'audio')];
  files.read.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('second output changed'));
  await expect(retainNativeMediaOutputs(record, outputs, { factory })).rejects.toThrow('second');
  expect((await listNativeMediaTasks(context.projectId, { factory }))[0]).toMatchObject({ status: 'submitted', remoteTaskId: 'original-task' });
  expect((await listNativeMediaTasks(context.projectId, { factory }))[0].localResults).toBeUndefined();
  const retained = await retainNativeMediaOutputs(record, outputs, { factory, completion: { taskCount: 2, failedTasks: 1 } });
  await expect(retainNativeMediaOutputs(retained, outputs, { factory, completion: { taskCount: 2, failedTasks: 0 } })).rejects.toThrow();
  await expect(retainNativeMediaOutputs(retained, [output('f', 'audio')], { factory })).rejects.toThrow();
  await claimNativeMediaRecovery(record.operationId, context, { factory });
  await expect(retainNativeMediaOutputs(retained, outputs, { factory })).rejects.toThrow('租约');
});

it('异步合同返回inline全集合时只在同原意图无远端ID下原子转本机交付，不伪造任务', async () => {
  const { context, record } = await fixture(true);
  // 以真实异步prepared合同另建节点，不把一个同步原任务改造成异步请求。
  const prepared = await prepareNativeMediaTask({ context, operationId: crypto.randomUUID(), nodeId: 'inline-node', providerConfigId: 'provider',
    providerBase: 'https://fixture.example', category: 'audio', submissionKind: 'async', fingerprintScheme: 'media-input-v2', modelRef: 'general/frozen',
    protocolDigest: 'a'.repeat(64), requestFingerprint: 'b'.repeat(64), inputFingerprint: 'c'.repeat(64), sourceCanvasRevision: record.sourceCanvasRevision,
    recovery: { kind: 'general-protocol', digest: 'a'.repeat(64) } }, { factory });
  const unknown = await recordNativeMediaSubmission(prepared.operationId, prepared.lease, { unknown: true }, { factory });
  const retained = await retainNativeMediaOutputs(unknown, [output('c', 'audio')], { factory, inlineSubmission: true });
  expect(retained).toMatchObject({ submissionKind: 'sync', status: 'submitted' }); expect(retained.remoteTaskId).toBeUndefined();
  expect((await claimNativeMediaRecovery(prepared.operationId, { ...context, runtimeEpoch: 'restarted' }, { factory })).localResults).toHaveLength(1);
});

it('动画主节点身份来自已保存画布并保留帧表语义，额外结果不冒充动画工程', async () => {
  const { canvas, record } = await fixture(true, 'image', 'ai-animation');
  expect(record.targetNodeType).toBe('ai-animation');
  const retained = await retainNativeMediaOutputs(record, [output('a', 'image'), output('b', 'image')], { factory });
  const body = buildNativeMediaCollectionCanvas(canvas, retained);
  expect((body.nodes[0] as { data: Record<string, unknown> }).data).toMatchObject({ type: 'ai-animation', animationSheet: { frameCount: 8, action: 'idle' } });
  expect((body.nodes[1] as { data: Record<string, unknown> }).data.type).toBe('ai-image');
});

it.each(['image', 'video', 'audio'] as const)('原始 %s 节点按原类型恢复和交付，历史仍指向原节点', async (category) => {
  const sourceType = `source-${category}`;
  const { context, canvas, record } = await fixture(false, category, sourceType);
  expect(record.targetNodeType).toBe(sourceType);
  await retainNativeMediaOutputs(record, [output('a', category)], { factory });
  const resumed = await claimNativeMediaRecovery(record.operationId, { ...context, runtimeEpoch: 'after-restart' }, { factory });
  const body = buildNativeMediaCollectionCanvas(canvas, resumed);
  expect(body.nodes[0]).toMatchObject({ id: 'source', type: sourceType, data: { type: sourceType } });
  expect(() => buildNativeMediaCollectionCanvas(canvas, { ...resumed, targetNodeType: undefined })).toThrow('类型');
  const delivered = await commitNativeMediaDelivery({ record: resumed, expectedCanvasRevision: canvas.revision,
    expectedAssetsRevision: 0, document: body }, { factory });
  expect(delivered.record).toMatchObject({ status: 'delivered', targetNodeType: sourceType });
  expect(await readNativeOutputHistory(context.canvasId, { factory })).toMatchObject([{ entry: { nodeId: 'source', nodeType: `ai-${category}` } }]);
});

it('原始节点和模型媒体类别不同，在准备回执时拒绝', async () => {
  await expect(fixture(false, 'video', 'source-image')).rejects.toThrow('原节点与媒体类型不一致');
});

it('作品主根产物不继承导入节点或画布的旧子根，旧回执也依权威主根投递', async () => {
  const { canvas, record } = await fixture(true, 'image');
  const retained = await retainNativeMediaOutputs(record, [output('a', 'image'), output('b', 'image')], { factory });
  const child = `r2-${crypto.randomUUID()}`, primary = record.resultRootRef!;
  const node = canvas.nodes[0] as { data: Record<string, unknown> };
  const imported = { ...canvas, storageRootRef: child, nodes: [{ ...node, data: { ...node.data, storageRootRef: child } }] };
  const projected = buildNativeMediaCollectionCanvas(imported, retained, primary);
  expect(projected.nodes.every((item) => (item as { data: Record<string, unknown> }).data.storageRootRef === primary)).toBe(true);
  expect(() => buildNativeMediaCollectionCanvas(imported, retained, child)).toThrow('主根');
  const oldReceipt = { ...retained }; delete oldReceipt.resultRootRef;
  const oldProjected = buildNativeMediaCollectionCanvas(imported, oldReceipt, primary);
  expect((oldProjected.nodes[0] as { data: Record<string, unknown> }).data.storageRootRef).toBe(primary);
});

it.each([[280, 280], [158, 280], [185, 327]])('新结构整组交付保留当前画框 %s×%s，后续候选沿用同一比例', async (nodeWidth, nodeHeight) => {
  const { canvas, record } = await fixture(true, 'image');
  const retained = await retainNativeMediaOutputs(record, [output('a', 'image'), output('b', 'image')], { factory });
  const source = canvas.nodes[0] as { data: Record<string, unknown> };
  const current = { ...canvas, nodes: [{ ...source, data: { ...source.data, aspectRatio: '9:16', nodeWidth, nodeHeight } }] };
  const body = buildNativeMediaCollectionCanvas(current, retained);
  expect(body.nodes).toHaveLength(2);
  for (const node of body.nodes) expect((node as { data: Record<string, unknown> }).data)
    .toMatchObject({ aspectRatio: '9:16', nodeWidth, nodeHeight, status: 'success' });
});

it('集合只接受受控摘要文件和已知字段，拒绝地址、任意路径及访问器', () => {
  expect(() => validateNativeMediaLocalOutputs([{ ...output('a', 'audio'), relativePath: 'https://fixture.example/track.mp3' }])).toThrow();
  expect(() => validateNativeMediaLocalOutputs([{ ...output('a', 'audio'), relativePath: 'imports/unknown/file.mp3' }])).toThrow();
  const accessor = { ...output('a', 'audio') }; Object.defineProperty(accessor, 'bytes', { get: () => { throw new Error('getter must not run'); } });
  expect(() => validateNativeMediaLocalOutputs([accessor])).toThrow('受控文件');
});
