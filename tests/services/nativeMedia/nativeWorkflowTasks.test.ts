/** 工作流正常自动交付与重启恢复；只有隔离数据库、网络／文件替身。 */
import { webcrypto } from 'node:crypto';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import type { CanvasContext } from '../../../src/types/project';
import type { ComfyOutputs } from '../../../src/services/comfyWorkflow/comfyOutputs';
import type { NativeMediaSubmissionPreparation } from '../../../src/types/media';
const driver = vi.hoisted(() => ({ state: {} as Record<string, unknown>, listeners: new Set<() => void>(), persist: vi.fn(),
  read: vi.fn(), capture: vi.fn(), query: vi.fn(), memoryFetch: vi.fn(), project: vi.fn(), beginPreparation: vi.fn(),
  preparations: [] as Array<NativeMediaSubmissionPreparation & { release: ReturnType<typeof vi.fn> }> }));
vi.mock('../../../src/store/useAppStore', () => ({ useAppStore: { getState: () => driver.state,
  subscribe: (listener: () => void) => { driver.listeners.add(listener); return () => driver.listeners.delete(listener); } } }));
vi.mock('../../../src/services/fileService', async (original) => ({ ...await original<typeof import('../../../src/services/fileService')>(), persistMediaUrlToProjectData: driver.persist }));
vi.mock('../../../src/services/ai/nativeMedia/nativeVideoSubmission', () => ({ isNativeVideoSubmissionGuard: (guard: unknown) => typeof guard === 'function',
  captureNativeVideoSubmissionBaseline: async (_context: unknown, _nodeId: unknown, _image: unknown, _scheme: unknown,
    options?: { preparation?: NativeMediaSubmissionPreparation }) => {
    options?.preparation?.assertCurrent(); return { inputFingerprint: 'a'.repeat(64), canvasRevision: options?.preparation?.canvasRevision ?? 0 };
  }, assertNativeVideoSubmissionInput: async () => {} }));
vi.mock('../../../src/services/ai/nativeMedia/nativeMediaLocalResult', () => ({ readNativeMediaLocalResult: driver.read, captureNativeMediaLocalResult: driver.capture,
  NativeMediaResultMissingError: class extends Error {},
  withNativeMediaResultStaging: (projectId: string, work: (stage: { projectId: string; directory: string }) => unknown) => work({ projectId, directory: '/staging' }),
  inspectStagedNativeMediaResult: (stage: { projectId: string }, path: string) => driver.capture(stage.projectId, path),
  publishStagedNativeMediaResult: (_stage: unknown, proof: unknown) => proof }));
vi.mock('../../../src/services/ai/nativeMedia/nativeMediaMessages', () => ({ projectNativeMediaMessages: driver.project }));
vi.mock('../../../src/services/comfyWorkflow/comfyPolling', async (original) => ({
  ...await original<typeof import('../../../src/services/comfyWorkflow/comfyPolling')>(), pollComfyHistory: driver.query, comfyFetch: driver.memoryFetch,
}));

import { createNativeProject, readNativeProjectCapture, saveNativeProjectView } from '../../../src/services/indexedDb/nativeProjectRepository';
import { claimNativeMediaRecovery, prepareNativeMediaTask, listNativeMediaTasks } from '../../../src/services/indexedDb/nativeMediaTaskRepository';
import { bindNativeMediaOrigin } from '../../../src/services/ai/nativeMedia/nativeMediaOrigin';
import { createNativeWorkflowReceipt, readNativeWorkflowReceipt, beginNativeWorkflowSubmission, retainNativeWorkflowSubmission,
  retainNativeWorkflowTaskOutputs, DYNAMIC_COMFY_WORKFLOW_MODEL_REF, isNativeWorkflowReceiptFor, validateNativeWorkflowReceipt } from '../../../src/services/indexedDb/nativeWorkflowRepository';
import { cancelNativeWorkflowNodeTask, nativeWorkflowDigest, nativeComfyOutputFiles, submitNativeWorkflowTask, resumeNativeWorkflowTask, isNativeWorkflowExecution } from '../../../src/services/ai/nativeMedia/nativeWorkflowTasks';
import { registerNativeVideoSubmissionGuard } from '../../../src/services/ai/nativeMedia/nativeVideoSubmissionGuard';
import { resumeNativeMediaLocalResults } from '../../../src/services/ai/nativeMedia/nativeMediaAutoDelivery';

const base = 'http://127.0.0.1:8188';
const output = (letter: string) => ({ relativePath: `media/${letter.repeat(64)}.png`, bytes: 12, sha256: letter.repeat(64), category: 'image' as const });
let releases: Array<() => void>;
function preparation(context: CanvasContext, canvasRevision = 0) {
  let released = false;
  const lease = { context, canvasRevision, release: vi.fn(() => { released = true; }), assertCurrent: () => {
    if (released || driver.state.currentProjectId !== context.canvasId) throw new Error('原准备窗口已释放或画布变化');
  } };
  driver.preparations.push(lease); return lease;
}
beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory()); vi.stubGlobal('IDBKeyRange', IDBKeyRange); vi.stubGlobal('crypto', webcrypto); releases = [];
  driver.listeners.clear(); driver.read.mockReset().mockResolvedValue(undefined); driver.project.mockReset().mockResolvedValue(undefined);
  driver.memoryFetch.mockReset();
  driver.preparations = []; driver.beginPreparation.mockReset().mockImplementation(async (context: CanvasContext) => preparation(context));
  driver.capture.mockReset().mockImplementation(async (_canvas: string, path: string) => output(path.includes('b') ? 'b' : 'a'));
  driver.persist.mockReset().mockImplementation(async (url: string) => ({ filePath: url.includes('b.png') ? 'b' : 'a' }));
  driver.query.mockReset().mockImplementation(async (_base: string, _taskId: string, _message: string, extract: (outputs: ComfyOutputs) => unknown) =>
    extract({ save: { images: [{ filename: 'a.png', type: 'output' }, { filename: 'b.png', type: 'output' }] } }));
});
afterEach(() => { for (const release of releases) release(); vi.unstubAllGlobals(); });
async function fixture(category: 'image' | 'video' | 'audio' = 'image') {
  const aggregate = await createNativeProject({ name: '合成工作流恢复' });
  const context: CanvasContext = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'first-runtime', projectId: aggregate.project.id,
    canvasId: aggregate.canvas!.id, episodeId: null, projectEpoch: aggregate.project.epoch, canvasEpoch: aggregate.canvas!.epoch, canvasRevision: 0 };
  const workflow = { id: 'workflow-fixture', name: '测试工作流', category: `ai-${category}`, adapterType: 'comfyui', fileContent: '{}' };
  driver.state = { currentProjectId: context.canvasId, projectExecutionContext: context, projectLoadStatus: 'ready', nodes: [], edges: [],
    workflows: [workflow], config: { comfyUIUrl: base, providers: {} }, projects: [], beginNativeMediaSubmissionPreparation: driver.beginPreparation };
  const nodeId = `media-message-${crypto.randomUUID()}`;
  releases.push(bindNativeMediaOrigin(context.canvasId, nodeId, { conversationId: 'original-conversation', messageId: 'original-message', deliveryMode: 'chat' },
    { material: 'original-input', assertCurrent: () => {} }));
  const descriptor = { adapter: 'comfyui' as const, connectionId: 'comfyui', providerBase: base, category, workflowId: workflow.id,
    digest: await nativeWorkflowDigest(['comfyui-native-media-v1', workflow.id, workflow.fileContent, undefined, category]) };
  return { context, nodeId, descriptor };
}
it('正常提交后自动查询全部候选并交付原对话，不要求再点恢复且只提交一次', async () => {
  const { context, nodeId, descriptor } = await fixture();
  const submit = vi.fn(async () => ({ taskId: 'original-prompt' }));
  await expect(submitNativeWorkflowTask({ nodeId, descriptor, requestMaterial: { prompt: 'only hashed' }, beforeSubmit: () => {}, submit }))
    .rejects.toMatchObject({ name: 'NativeMediaTaskDelivered' });
  expect(submit).toHaveBeenCalledTimes(1); expect(driver.query).toHaveBeenCalledTimes(1);
  const record = (await listNativeMediaTasks(context.projectId))[0];
  expect(record).toMatchObject({ status: 'delivered', remoteTaskId: 'original-prompt', origin: { messageId: 'original-message' } });
  expect(record.localResults).toEqual([output('a'), output('b')]);
});
it('同批工作流按各自任务 ID 从零编号候选，第二个任务不占用第一组回执', async () => {
  const { nodeId, descriptor } = await fixture();
  const save = vi.spyOn(await import('../../../src/services/ai/nativeMedia/nativeMediaResultPersistence'), 'persistNativeMediaResult');
  await expect(submitNativeWorkflowTask({ nodeId, descriptor, count: 2, requestMaterial: {}, beforeSubmit: () => {},
    submit: async (index) => ({ taskId: `prompt-${index}` }) })).rejects.toMatchObject({ name: 'NativeMediaTaskDelivered' });
  expect(save.mock.calls.map(([, , { candidate }]) => [candidate?.taskId, candidate?.ordinal])).toEqual([
    ['prompt-0', 0], ['prompt-0', 1], ['prompt-1', 0], ['prompt-1', 1],
  ]);
});
it.each([undefined, 'default'])('动态 ComfyUI 续查绑定原服务器 %s，恢复时只取首个同类产物', async (serverId) => {
  const { context, nodeId } = await fixture();
  const otherBase = 'http://127.0.0.1:8189';
  const config = { providers: {}, comfyUIUrl: serverId ? otherBase : base,
    comfyServers: serverId ? [{ id: serverId, name: '指定服务器', url: base }] : [] };
  driver.state = { ...driver.state, workflows: [], config };
  driver.query.mockRejectedValueOnce(new Error('首次查询断开'));
  const requestMaterial = { prompt: { sample: '不落盘的临时工作流' } };
  const descriptor = { dynamic: true as const, adapter: 'comfyui' as const, connectionId: 'comfyui', providerBase: base,
    category: 'image' as const, serverId, digest: await nativeWorkflowDigest(requestMaterial) };
  const submit = vi.fn(async () => ({ taskId: 'original-dynamic-prompt' }));
  await expect(submitNativeWorkflowTask({ nodeId, descriptor, requestMaterial, beforeSubmit: () => {}, submit }))
    .rejects.toMatchObject({ name: 'NativeMediaTaskPending' });
  const [record] = await listNativeMediaTasks(context.projectId);
  const receipt = (await readNativeWorkflowReceipt(record.operationId))!;
  expect(record).toMatchObject({ status: 'submitted', modelRef: DYNAMIC_COMFY_WORKFLOW_MODEL_REF, remoteTaskId: 'original-dynamic-prompt' });
  expect(receipt.descriptor).toEqual(descriptor);
  expect(JSON.stringify([record, receipt])).not.toContain('不落盘的临时工作流');
  expect(isNativeWorkflowReceiptFor(receipt, { ...record, modelRef: 'workflow/saved' })).toBe(false);
  expect(() => validateNativeWorkflowReceipt({ ...receipt, descriptor: { ...descriptor, workflowId: 'saved' } })).toThrow();

  driver.state = { ...driver.state, projectExecutionContext: { ...context, runtimeEpoch: 'restarted-runtime' },
    config: serverId ? { ...config, comfyUIUrl: base, comfyServers: [] } : { ...config, comfyUIUrl: otherBase } };
  await expect(resumeNativeWorkflowTask(record.operationId)).rejects.toThrow();
  expect(driver.query).toHaveBeenCalledTimes(1);
  driver.state.config = config;
  await resumeNativeWorkflowTask(record.operationId);
  expect(driver.query).toHaveBeenLastCalledWith(base, 'original-dynamic-prompt', expect.any(String), expect.any(Function), expect.any(AbortSignal));
  expect((await listNativeMediaTasks(context.projectId))[0]).toMatchObject({ status: 'delivered', localResults: [output('a')] });
  expect(submit).toHaveBeenCalledOnce();
});
it.each(['手动继续', '节点释放', '重开画布', '另选历史视频'] as const)('新项目 ComfyUI 视频保存中断且 history 清空后的%s', async (trigger) => {
  const { context, descriptor } = await fixture();
  const nodeId = 'video-node', promptId = 'original-video-prompt';
  const video = { id: nodeId, type: 'ai-video', data: { type: 'ai-video', status: 'loading', videoUrl: 'previous.mp4',
    mediaTaskState: undefined as string | undefined, mediaTaskStage: undefined as string | undefined } };
  const progress: Partial<Record<string, { projectId: string; requestId: string; promptId: string }>> = {
    [nodeId]: { projectId: context.canvasId, requestId: 'original-progress', promptId },
  };
  const clearProgress = vi.fn(() => { delete progress[nodeId]; });
  const commit = vi.fn(async () => {});
  const workflow = { id: descriptor.workflowId, category: 'ai-video', adapterType: 'comfyui', fileContent: '{}' };
  const videoDescriptor = { ...descriptor, category: 'video' as const,
    digest: await nativeWorkflowDigest(['comfyui-native-media-v1', workflow.id, workflow.fileContent, undefined, 'video']) };
  driver.state = { ...driver.state, nodes: [video], workflows: [workflow], comfyNodeProgress: progress, clearComfyNodeProgress: clearProgress,
    updateNodeDataTransient: (_id: string, patch: { mediaTaskStage: string }) => { Object.assign(video.data, patch); }, commitNativeMediaResult: commit };
  driver.query.mockImplementation(async (_base: string, taskId: string, _message: string, extract: (outputs: ComfyOutputs) => unknown) => {
    expect(taskId).toBe(promptId);
    expect(video.data.mediaTaskStage).toBeUndefined();
    return extract({ save: { videos: [{ filename: 'movie.mp4', type: 'output' }] } });
  });
  const file = { ...output('a'), relativePath: `media/${'a'.repeat(64)}.mp4`, category: 'video' as const };
  driver.capture.mockResolvedValue(file);
  driver.persist.mockImplementation(async (url: string) => {
    expect(url).toBe(`${base}/view?filename=movie.mp4&type=output`);
    expect(video.data.mediaTaskStage).toBe('saving');
    expect(progress[nodeId]).toBeUndefined();
    return { filePath: file.relativePath };
  }).mockImplementationOnce(async () => {
    expect(video.data.mediaTaskStage).toBe('saving');
    throw new Error('fixture: save directory temporarily unavailable');
  });
  const submit = vi.fn(async () => ({ taskId: promptId }));
  await expect(submitNativeWorkflowTask({ nodeId, descriptor: videoDescriptor, requestMaterial: {}, beforeSubmit: () => {}, submit }))
    .rejects.toMatchObject({ name: 'NativeMediaTaskPending' });
  expect(driver.persist.mock.calls[0][4]).toMatchObject({ retryVideoDownload: false });
  const [record] = await listNativeMediaTasks(context.projectId);
  expect(record).toMatchObject({ status: 'submitted', remoteTaskId: promptId });
  expect(commit).not.toHaveBeenCalled();
  expect(clearProgress).toHaveBeenCalledExactlyOnceWith(nodeId, 'original-progress');

  driver.query.mockRejectedValue(new Error('history 已清空'));
  video.data.mediaTaskStage = undefined;
  if (trigger === '手动继续') await resumeNativeWorkflowTask(record.operationId);
  else {
    video.data.status = 'idle';
    // 原输出已确定，工作流编辑或移除后仍能从原受信服务器取件。
    driver.state.workflows = [];
    const options = trigger === '节点释放' ? { nodeId } : {};
    if (trigger === '重开画布') driver.state.projectExecutionContext = { ...context, runtimeEpoch: 'restarted' };
    await resumeNativeMediaLocalResults(context.canvasId, { ...options, isNodeBusy: () => true });
    expect(driver.persist).toHaveBeenCalledOnce();
    const config = driver.state.config;
    driver.state.config = { providers: {}, comfyUIUrl: 'http://127.0.0.1:8189' };
    await resumeNativeMediaLocalResults(context.canvasId, options);
    expect(driver.persist).toHaveBeenCalledOnce();
    driver.state.config = config;
    driver.persist.mockRejectedValueOnce(new Error('本机目录仍不可写'));
    await resumeNativeMediaLocalResults(context.canvasId, options);
    expect(video.data).toMatchObject({ status: 'idle', mediaTaskState: 'delivery_pending', videoUrl: 'previous.mp4' });
    expect(driver.persist).toHaveBeenCalledTimes(2);
    if (trigger === '另选历史视频') {
      driver.persist.mockImplementationOnce(async () => {
        video.data = { ...video.data, status: 'success', videoUrl: 'chosen.mp4', mediaTaskState: undefined, mediaTaskStage: undefined };
        for (const listener of driver.listeners) listener();
        return { filePath: file.relativePath };
      });
      await resumeNativeMediaLocalResults(context.canvasId, options);
      await resumeNativeMediaLocalResults(context.canvasId, options);
      expect(driver.persist).toHaveBeenCalledTimes(3);
      expect(commit).not.toHaveBeenCalled();
      expect(video.data).toMatchObject({ status: 'success', videoUrl: 'chosen.mp4', mediaTaskStage: undefined });
      expect(driver.query).toHaveBeenCalledOnce(); expect(submit).toHaveBeenCalledOnce();
      return;
    }
    await Promise.all([resumeNativeMediaLocalResults(context.canvasId, options), resumeNativeMediaLocalResults(context.canvasId, options)]);
    expect(driver.persist).toHaveBeenCalledTimes(3);
  }
  expect(commit).toHaveBeenCalledWith(expect.objectContaining({ operationId: record.operationId }), file.relativePath,
    driver.state.projectExecutionContext, expect.any(AbortSignal), 'adopt-saved-comfy-video');
  expect(driver.query).toHaveBeenCalledTimes(1);
  expect(submit).toHaveBeenCalledOnce();
});
it('新项目视频仅有 promptId 时不自动查 history 或提交，仍允许手动续查', async () => {
  const { context, descriptor } = await fixture('video');
  const nodeId = 'video-node', mediaTaskState = 'paused';
  driver.state.nodes = [{ id: nodeId, type: 'ai-video', data: { type: 'ai-video', status: 'idle', mediaTaskState } }];
  driver.query.mockRejectedValue(new Error('history 暂时不可用'));
  const submit = vi.fn(async () => ({ taskId: 'original-video' }));
  await expect(submitNativeWorkflowTask({ nodeId, descriptor, requestMaterial: {}, beforeSubmit: () => {}, submit }))
    .rejects.toMatchObject({ name: 'NativeMediaTaskPending' });
  const [record] = await listNativeMediaTasks(context.projectId);
  await resumeNativeMediaLocalResults(context.canvasId);
  expect((await listNativeMediaTasks(context.projectId))[0]).toMatchObject({ operationId: record.operationId, lease: record.lease, revision: record.revision });
  expect(driver.persist).not.toHaveBeenCalled(); expect(driver.query).toHaveBeenCalledOnce();
  await expect(resumeNativeWorkflowTask(record.operationId)).rejects.toThrow('history 暂时不可用');
  expect(driver.query).toHaveBeenCalledTimes(2); expect(submit).toHaveBeenCalledOnce();
});
it.each([['image', 'images', 'png'], ['video', 'videos', 'mp4'], ['audio', 'audio', 'wav']] as const)(
  '新项目 %s 确认远端产物后按设置释放本机显存，释放响应不阻塞交付', async (category, key, extension) => {
    const { context, nodeId, descriptor } = await fixture(category);
    driver.state.config = { providers: {}, comfyUIUrl: base, comfyMemoryPolicy: 'unload-models' };
    driver.query.mockImplementationOnce(async (_base: string, _id: string, _message: string, extract: (outputs: ComfyOutputs) => unknown) =>
      extract({ save: { [key]: [{ filename: `output.${extension}`, type: 'output' }] } }));
    driver.capture.mockResolvedValue({ ...output('a'), category, relativePath: `media/${'a'.repeat(64)}.${extension}` });
    let finishRelease!: (response: Response) => void;
    driver.memoryFetch.mockResolvedValueOnce(Response.json({ queue_running: [], queue_pending: [] }))
      .mockReturnValueOnce(new Promise<Response>((resolve) => { finishRelease = resolve; }));
    try {
      await expect(submitNativeWorkflowTask({ nodeId, descriptor, requestMaterial: {}, beforeSubmit: () => {},
        submit: async () => ({ taskId: 'original-prompt' }) })).rejects.toMatchObject({ name: 'NativeMediaTaskDelivered' });
      expect((await listNativeMediaTasks(context.projectId))[0].status).toBe('delivered');
      expect(driver.memoryFetch.mock.calls.map(([url]) => url)).toEqual([`${base}/queue`, `${base}/free`]);
      expect(driver.memoryFetch.mock.calls[1][1]).toMatchObject({ method: 'POST', body: JSON.stringify({ unload_models: true, free_memory: false }) });
    } finally { finishRelease(new Response()); }
  },
);
it.each(['execution_error', 'execution_interrupted', 'http-error'] as const)(
  '按原 history 的 %s 判断是否释放显存', async (event) => {
    const { context, nodeId, descriptor } = await fixture();
    driver.state.config = { providers: {}, comfyUIUrl: base, comfyMemoryPolicy: 'free-memory' };
    const { pollComfyHistory } = await vi.importActual<typeof import('../../../src/services/comfyWorkflow/comfyPolling')>('../../../src/services/comfyWorkflow/comfyPolling');
    driver.query.mockImplementationOnce(pollComfyHistory);
    const transport = await import('../../../src/services/ai/httpTransport');
    const request = vi.spyOn(transport, 'corsSafeFetch').mockResolvedValueOnce(event === 'http-error' ? new Response(null, { status: 401 })
      : Response.json({ original: { status: { status_str: 'error', messages: [[event, { exception_message: 'fixture' }]] } } }));
    driver.memoryFetch.mockResolvedValueOnce(Response.json({ queue_running: [], queue_pending: [] })).mockResolvedValueOnce(new Response());
    try {
      await expect(submitNativeWorkflowTask({ nodeId, descriptor, requestMaterial: {}, beforeSubmit: () => {},
        submit: async () => ({ taskId: 'original' }) })).rejects.toThrow();
      expect(request.mock.calls[0][0]).toBe(`${base}/history/original`);
      expect((await listNativeMediaTasks(context.projectId))[0].status).toBe(event === 'http-error' ? 'submitted' : 'failed');
      expect(driver.memoryFetch.mock.calls.map(([url]) => url)).toEqual(event === 'execution_error' ? [`${base}/queue`, `${base}/free`] : []);
    } finally { request.mockRestore(); }
  },
);
it('首次下载前已登记全部安全文件描述，重启后只从原 ComfyUI 地址续取同一候选集合', async () => {
  const { context, nodeId, descriptor } = await fixture();
  const config = { providers: {}, comfyUIUrl: base, comfyMemoryPolicy: 'free-memory' };
  driver.state.config = config;
  driver.memoryFetch.mockResolvedValueOnce(Response.json({ queue_running: [], queue_pending: [] }))
    .mockRejectedValueOnce(new Error('释放显存失败'));
  const originalFiles = [{ filename: 'a.png', subfolder: '生成图', type: 'output' }, { filename: 'b.png', type: 'output' }];
  const historyFiles = [{ ...originalFiles[0], url: 'ignored' }, originalFiles[1], { filename: '../outside.png', type: 'output' }];
  driver.query.mockImplementationOnce(async (_base: string, _taskId: string, _message: string, extract: (outputs: ComfyOutputs) => unknown) =>
    extract({ save: { images: historyFiles } }));
  const atFirstDownload = vi.fn();
  driver.persist.mockImplementationOnce(async () => {
    const [record] = await listNativeMediaTasks(context.projectId);
    atFirstDownload((await readNativeWorkflowReceipt(record.operationId))?.tasks);
    throw new Error('下载中断');
  });
  const submit = vi.fn(async () => ({ taskId: 'original-prompt' }));
  await expect(submitNativeWorkflowTask({ nodeId, descriptor, requestMaterial: {}, beforeSubmit: () => {}, submit }))
    .rejects.toMatchObject({ name: 'NativeMediaTaskPending' });
  const [record] = await listNativeMediaTasks(context.projectId);
  expect(atFirstDownload).toHaveBeenCalledExactlyOnceWith([{ taskId: 'original-prompt', state: 'submitted', comfyOutputFiles: originalFiles }]);
  driver.query.mockRejectedValue(new Error('history 已清空'));
  driver.state = { ...driver.state, config: { comfyUIUrl: 'http://127.0.0.1:8189', providers: {} },
    projectExecutionContext: { ...context, runtimeEpoch: 'restarted-runtime' } };
  await expect(resumeNativeWorkflowTask(record.operationId)).rejects.toThrow('原 ComfyUI 工作流或服务已变化');
  expect(driver.persist).toHaveBeenCalledTimes(1);
  driver.state.config = config;
  await resumeNativeWorkflowTask(record.operationId);
  expect(driver.persist.mock.calls.slice(1).map(([url]) => url)).toEqual([
    `${base}/view?filename=a.png&subfolder=${encodeURIComponent('生成图')}&type=output`, `${base}/view?filename=b.png&type=output`]);
  expect((await listNativeMediaTasks(context.projectId))[0]).toMatchObject({ status: 'delivered', localResults: [output('a'), output('b')] });
  expect(driver.query).toHaveBeenCalledOnce();
  expect(driver.memoryFetch.mock.calls.map(([url]) => url)).toEqual([`${base}/queue`, `${base}/free`]);
  expect(submit).toHaveBeenCalledOnce();
});
it('history 返回时租约已被接管，过期任务不能写入文件描述或开始下载', async () => {
  const { context, nodeId, descriptor } = await fixture();
  driver.state.config = { providers: {}, comfyUIUrl: base, comfyMemoryPolicy: 'free-memory' };
  driver.query.mockImplementationOnce(async (_base: string, _id: string, _message: string, extract: (outputs: ComfyOutputs) => unknown) => {
    const [record] = await listNativeMediaTasks(context.projectId);
    await claimNativeMediaRecovery(record.operationId, { ...context, runtimeEpoch: 'new-runtime' });
    return extract({ save: { images: [{ filename: 'old.png', type: 'output' }] } });
  });
  await expect(submitNativeWorkflowTask({ nodeId, descriptor, requestMaterial: {}, beforeSubmit: () => {},
    submit: async () => ({ taskId: 'original-prompt' }) })).rejects.toMatchObject({ name: 'NativeMediaTaskPending' });
  const [record] = await listNativeMediaTasks(context.projectId);
  expect((await readNativeWorkflowReceipt(record.operationId))?.tasks).toEqual([{ taskId: 'original-prompt', state: 'submitted' }]);
  expect(driver.persist).not.toHaveBeenCalled();
  expect(driver.memoryFetch).not.toHaveBeenCalled();
});
it('任务候选已保存后重启可在原workflow和凭据均移除时离线交付，不重复POST或查询', async () => {
  const { context, nodeId, descriptor } = await fixture();
  let record = await prepareNativeMediaTask({ context, operationId: crypto.randomUUID(), nodeId, providerConfigId: 'comfyui', providerBase: base,
    category: 'image', fingerprintScheme: 'media-input-v3', requestFingerprint: 'b'.repeat(64), protocolDigest: descriptor.digest,
    inputFingerprint: 'a'.repeat(64), modelRef: 'workflow/workflow-fixture', sourceCanvasRevision: 0,
    recovery: { kind: 'workflow', workflowId: descriptor.workflowId, digest: descriptor.digest } });
  let receipt = await createNativeWorkflowReceipt(record, descriptor, 1);
  ({ record, receipt } = await beginNativeWorkflowSubmission(record, receipt.submissions[0].id));
  ({ record } = await retainNativeWorkflowSubmission(record, receipt.submissions[0].id, { taskId: 'persisted-original-prompt' }));
  ({ record } = await retainNativeWorkflowTaskOutputs(record, 'persisted-original-prompt', { outputs: [output('a'), output('b')] }));
  driver.state = { ...driver.state, workflows: [], config: { providers: {} }, projectExecutionContext: { ...context, runtimeEpoch: 'restarted-runtime' } };
  await resumeNativeWorkflowTask(record.operationId);
  expect(driver.query).not.toHaveBeenCalled(); expect(driver.persist).not.toHaveBeenCalled();
  expect((await listNativeMediaTasks(context.projectId))[0]).toMatchObject({ status: 'delivered', localResults: [output('a'), output('b')] });
});
it('响应丢失保留未知提交，恢复不能再次POST或盲查；切到另一集不能交付', async () => {
  const { context, nodeId, descriptor } = await fixture();
  const submit = vi.fn(async () => { throw new Error('connection lost'); });
  await expect(submitNativeWorkflowTask({ nodeId, descriptor, requestMaterial: {}, beforeSubmit: () => {}, submit })).rejects.toMatchObject({ name: 'NativeMediaTaskPending' });
  const record = (await listNativeMediaTasks(context.projectId))[0]; expect(record.status).toBe('outcome-unknown');
  await expect(resumeNativeWorkflowTask(record.operationId)).rejects.toMatchObject({ name: 'NativeMediaTaskPending' });
  driver.state = { ...driver.state, currentProjectId: `c2-${crypto.randomUUID()}`, projectExecutionContext: { ...context, canvasId: `c2-${crypto.randomUUID()}` } };
  await expect(resumeNativeWorkflowTask(record.operationId)).rejects.toThrow();
  expect(submit).toHaveBeenCalledTimes(1); expect(driver.query).not.toHaveBeenCalled(); expect(driver.persist).not.toHaveBeenCalled();
});
it('Comfy正式输出收齐多候选，视频不接收预览PNG，输出路径必须通过共同校验', () => {
  const outputs = { preview: { images: [{ filename: 'preview.png', type: 'temp' }] }, save: { images: [
    { filename: 'frame-a.png', type: 'output' }, { filename: 'frame-b.png', type: 'output' }, { filename: '../outside.png', type: 'output' },
    { filename: 'movie.mp4', type: 'output' }] } };
  expect(nativeComfyOutputFiles(outputs, 'image')).toHaveLength(2);
  expect(nativeComfyOutputFiles(outputs, 'video')).toEqual([{ filename: 'movie.mp4', type: 'output' }]);
});

it('引用准备后切到旧项目，原native守卫仍要求新仓储失败关闭，不降级成旧请求', async () => {
  const { context, nodeId, descriptor } = await fixture();
  driver.state = { ...driver.state, projectExecutionContext: { ...context, modelGeneration: 0 } };
  const guard = registerNativeVideoSubmissionGuard(() => {}), submit = vi.fn(async () => ({ taskId: 'must-not-submit' }));
  expect(isNativeWorkflowExecution(guard)).toBe(true);
  await expect(submitNativeWorkflowTask({ nodeId, descriptor, requestMaterial: {}, beforeSubmit: guard, submit })).rejects.toThrow('守卫');
  expect(submit).not.toHaveBeenCalled(); expect(driver.query).not.toHaveBeenCalled();
});

it('两个POST分别短准备，网络期间同正文自动保存可推进版本且不改原sourceRevision', async () => {
  const { context, nodeId, descriptor } = await fixture();
  const save = async () => {
    const capture = (await readNativeProjectCapture(context.projectId))!, canvas = capture.aggregate.canvases[0];
    return saveNativeProjectView({ projectId: context.projectId, expectedProjectEpoch: context.projectEpoch, canvasId: context.canvasId,
      episodeId: null, expectedCanvasEpoch: context.canvasEpoch, expectedCanvasRevision: canvas.revision,
      document: { nodes: canvas.nodes, edges: canvas.edges, groups: canvas.groups } });
  };
  driver.beginPreparation.mockImplementation(async () => preparation(context, (await save()).canvas.revision));
  const submit = vi.fn(async (index: number) => {
    expect(driver.preparations[index].release).toHaveBeenCalledOnce();
    await save(); // 已释放的网络等待窗口可正常自动保存。
    return { taskId: `original-task-${index}` };
  });
  await expect(submitNativeWorkflowTask({ nodeId, descriptor, count: 2, requestMaterial: {}, beforeSubmit: () => {}, submit }))
    .rejects.toMatchObject({ name: 'NativeMediaTaskDelivered' });
  expect(submit).toHaveBeenCalledTimes(2); expect(driver.beginPreparation).toHaveBeenCalledTimes(2);
  expect(driver.preparations.map((lease) => lease.canvasRevision)).toEqual([1, 3]);
  expect((await listNativeMediaTasks(context.projectId))[0]).toMatchObject({ sourceCanvasRevision: 1, status: 'delivered' });
});

it('准备后的guard或sidecar失败均释放短窗口，未发送的主回执不遗留prepared', async () => {
  const { context, nodeId, descriptor } = await fixture();
  const submit = vi.fn(async () => ({ taskId: 'never-submitted' }));
  const guard = vi.fn(() => { if (driver.preparations.length) throw new Error('原输入已变化'); });
  await expect(submitNativeWorkflowTask({ nodeId, descriptor, requestMaterial: {}, beforeSubmit: guard, submit })).rejects.toThrow('原输入已变化');
  expect(driver.preparations[0].release).toHaveBeenCalledOnce(); expect(submit).not.toHaveBeenCalled();
  expect((await listNativeMediaTasks(context.projectId))[0].status).toBe('failed');
  await expect(submitNativeWorkflowTask({ nodeId, descriptor, count: 0, requestMaterial: {}, beforeSubmit: () => {}, submit })).rejects.toThrow();
  expect(driver.preparations[1].release).toHaveBeenCalledOnce();
  expect((await listNativeMediaTasks(context.projectId)).every((row) => row.status === 'failed')).toBe(true);
});

async function submittedNodeTask(
  context: CanvasContext, nodeId: string, descriptor: Parameters<typeof createNativeWorkflowReceipt>[1], taskId: string,
) {
  const prepared = await prepareNativeMediaTask({ context, operationId: crypto.randomUUID(), nodeId,
    providerConfigId: descriptor.connectionId, providerBase: descriptor.providerBase, submissionKind: 'async',
    category: descriptor.category, fingerprintScheme: 'media-input-v3', requestFingerprint: 'b'.repeat(64), protocolDigest: descriptor.digest,
    inputFingerprint: 'a'.repeat(64), modelRef: `workflow/${descriptor.workflowId}`, sourceCanvasRevision: 0,
    recovery: { kind: 'workflow', workflowId: descriptor.workflowId, digest: descriptor.digest, expectedCount: 1 } });
  const receipt = await createNativeWorkflowReceipt(prepared, descriptor, 1);
  const slotId = receipt.submissions[0].id;
  const { record } = await beginNativeWorkflowSubmission(prepared, slotId);
  return (await retainNativeWorkflowSubmission(record, slotId, { taskId })).record;
}

it('RunningHub 视频回执无法读目录时保留已写文件，不重新查询或下载', async () => {
  const { context, descriptor } = await fixture('video');
  const taskId = 'retained-task';
  const record = await submittedNodeTask(context, 'video-node',
    { ...descriptor, adapter: 'runninghub-workflow', connectionId: 'runninghub', providerBase: 'https://www.runninghub.cn' }, taskId);
  const file = { ...output('a'), relativePath: `media/${'a'.repeat(64)}.mp4`, category: 'video' as const };
  await retainNativeWorkflowTaskOutputs(record, taskId, { outputs: [file] });
  driver.read.mockClear().mockRejectedValueOnce(new Error('存储探测繁忙'));
  await expect(resumeNativeWorkflowTask(record.operationId)).rejects.toThrow('存储探测繁忙');
  expect(driver.read.mock.calls[0][2]).toMatchObject({ retryVideoDownload: true, assertCurrent: expect.any(Function) });
  expect(driver.persist).not.toHaveBeenCalled();
  expect(driver.query).not.toHaveBeenCalled();
});

it('RunningHub 视频原任务全部明确失败时返回失败分类，不保留待续查状态', async () => {
  const { PollTaskFailedError } = await import('../../../src/services/pollTask');
  const { context, descriptor } = await fixture('video');
  const workflowId = descriptor.workflowId;
  const runninghub = { version: 1, kind: 'workflow', remoteId: '1900000000000000001', connectionId: 'runninghub', parameters: [] };
  driver.state.workflows = [{ id: workflowId, runninghub }];
  driver.state.config = { providers: { runninghub: { name: 'RH', apiKey: 'fixture' } } };
  const record = await submittedNodeTask(context, 'video-node', { ...descriptor, adapter: 'runninghub-workflow',
    connectionId: 'runninghub', providerBase: 'https://www.runninghub.cn',
    digest: await nativeWorkflowDigest(['runninghub-workflow-v1', workflowId, runninghub, 'video']) }, 'failed-video');
  const query = vi.spyOn(await import('../../../src/services/ai/providers/runninghubWorkflow'), 'queryRunningHubWorkflow')
    .mockRejectedValue(new PollTaskFailedError('private upstream message'));
  try {
    await expect(resumeNativeWorkflowTask(record.operationId)).rejects.toBeInstanceOf(PollTaskFailedError);
    expect(query).toHaveBeenCalledOnce();
    expect((await listNativeMediaTasks(context.projectId))[0].status).toBe('failed');
    expect(driver.persist).not.toHaveBeenCalled();
  } finally { query.mockRestore(); }
});

it('RunningHub 混合产物只补取已确认缺少的那项，沿用其原序号与任务', async () => {
  const { context, descriptor } = await fixture('video');
  const { NativeMediaResultMissingError } = await import('../../../src/services/ai/nativeMedia/nativeMediaLocalResult');
  const workflowId = descriptor.workflowId;
  const runninghub = { version: 1, kind: 'workflow', remoteId: '1900000000000000001', connectionId: 'runninghub', parameters: [] };
  driver.state.workflows = [{ id: workflowId, runninghub }];
  driver.state.config = { providers: { runninghub: { name: 'RH', apiKey: 'fixture' } } };
  driver.state.commitNativeMediaResult = vi.fn();
  const taskId = 'partly-missing';
  const record = await submittedNodeTask(context, 'video-node', { ...descriptor, adapter: 'runninghub-workflow',
    connectionId: 'runninghub', providerBase: 'https://www.runninghub.cn',
    digest: await nativeWorkflowDigest(['runninghub-workflow-v1', workflowId, runninghub, 'video']) }, taskId);
  const video = { ...output('a'), relativePath: `media/${'a'.repeat(64)}.mp4`, category: 'video' as const };
  await retainNativeWorkflowTaskOutputs(record, taskId, { outputs: [video, output('b')] });
  driver.read.mockRejectedValueOnce(new NativeMediaResultMissingError());
  driver.capture.mockResolvedValue(video);
  const query = vi.spyOn(await import('../../../src/services/ai/providers/runninghubWorkflow'), 'queryRunningHubWorkflow')
    .mockResolvedValue([{ url: 'https://cdn.test/keep.png', kind: 'image' }, { url: 'https://cdn.test/movie.mp4', kind: 'video' }]);
  const save = vi.spyOn(await import('../../../src/services/ai/nativeMedia/nativeMediaResultPersistence'), 'persistNativeMediaResult');
  try {
    await resumeNativeWorkflowTask(record.operationId);
    expect(query).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledExactlyOnceWith('https://cdn.test/movie.mp4', context.canvasId,
      expect.objectContaining({ retryVideoDownload: true, candidate: expect.objectContaining({ taskId, ordinal: 1 }) }));
    expect(driver.state.commitNativeMediaResult).toHaveBeenCalledOnce();
  } finally { query.mockRestore(); save.mockRestore(); }
});

it.each(['运行中', '重开后'])('删除%s的原生 ComfyUI 节点，按原回执撤销并释放该轮占用', async (mode) => {
  const { cancelNodePolling, getNativeMediaNodeRecovery, isNativeMediaNodeBusy, refreshNativeMediaNodeRecovery,
    trackNativeMediaNodeRun } = await import('../../../src/services/pollManager');
  const { context, descriptor } = await fixture();
  const nodeId = 'canvas-workflow';
  const record = await submittedNodeTask(context, nodeId, descriptor, 'owned-prompt');
  driver.state.nodes = [{ id: nodeId, data: { type: 'ai-image', workflowId: descriptor.workflowId } }];
  driver.state.updateNodeDataTransient = vi.fn();
  driver.state.showToast = vi.fn();
  const controller = new AbortController();
  const finish = mode === '运行中' ? trackNativeMediaNodeRun(context.canvasId, nodeId, controller, true) : undefined;
  if (!finish) {
    await refreshNativeMediaNodeRecovery(context, nodeId, record.operationId);
    expect(getNativeMediaNodeRecovery(nodeId)).toBe(record.operationId);
  }
  driver.memoryFetch.mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(Response.json({ queue_running: [], queue_pending: [] }))
    .mockResolvedValueOnce(Response.json({}));
  cancelNodePolling(nodeId, { deletedFrom: context.canvasId });
  finish?.();
  expect(controller.signal.aborted).toBe(!!finish);
  await vi.waitFor(() => expect(isNativeMediaNodeBusy(context.canvasId, nodeId)).toBe(false));
  expect(driver.memoryFetch.mock.calls[0]?.[0]).toBe(`${base}/api/jobs/owned-prompt/cancel`);
  expect((await readNativeWorkflowReceipt(record.operationId))?.tasks[0].state).toBe('failed');
  expect(getNativeMediaNodeRecovery(nodeId)).toBeUndefined();
  expect(driver.state.showToast).not.toHaveBeenCalled();
});

it('删除 ComfyUI 节点后切项目，只取消原画布的任务，不影响同名节点', async () => {
  const original = await fixture();
  const nodeId = 'same-node';
  const taskId = process.env.COMFY_DELETE_NONCE || 'original-prompt';
  const first = await submittedNodeTask(original.context, nodeId, original.descriptor, taskId);
  const next = await fixture();
  const second = await submittedNodeTask(next.context, nodeId, next.descriptor, 'other-prompt');
  driver.memoryFetch.mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(Response.json({ queue_running: [[0, 'other-prompt']], queue_pending: [] }))
    .mockResolvedValueOnce(Response.json({}));
  await expect(cancelNativeWorkflowNodeTask(original.context, nodeId, first.operationId, 'node-deleted')).resolves.toBeUndefined();
  expect(driver.memoryFetch.mock.calls.map(([url, init]) => [init.method ?? 'GET', url])).toEqual([
    ['POST', `${base}/api/jobs/${taskId}/cancel`], ['GET', `${base}/queue`], ['GET', `${base}/history/${taskId}`],
  ]);
  expect((await readNativeWorkflowReceipt(first.operationId))?.tasks).toEqual([{ taskId, state: 'failed' }]);
  expect((await readNativeWorkflowReceipt(second.operationId))?.tasks).toEqual([{ taskId: 'other-prompt', state: 'submitted' }]);
  if (process.env.COMFY_DELETE_NONCE) console.info(driver.memoryFetch.mock.calls[0][0]);
});

it.each(['chat', 'completed', 'saved-file', 'runninghub-workflow'] as const)('删除节点跳过 %s，不取消、不修改回执', async (mode) => {
  const { context, descriptor, nodeId: chatId } = await fixture();
  const nodeId = mode === 'chat' ? chatId : 'original-node';
  const record = await submittedNodeTask(context, nodeId, mode === 'runninghub-workflow'
    ? { ...descriptor, adapter: mode, connectionId: 'runninghub', providerBase: 'https://www.runninghub.cn' } : descriptor, 'keep-task');
  if (mode === 'completed') await retainNativeWorkflowTaskOutputs(record, 'keep-task', { outputs: [output('a')] });
  if (mode === 'saved-file') await retainNativeWorkflowTaskOutputs(record, 'keep-task', {
    comfyOutputFiles: [{ filename: 'result.png', type: 'output' }],
  });
  const before = await readNativeWorkflowReceipt(record.operationId);
  await expect(cancelNativeWorkflowNodeTask(context, nodeId, record.operationId, 'node-deleted')).resolves.toBeUndefined();
  expect(await readNativeWorkflowReceipt(record.operationId)).toEqual(before);
  expect(driver.memoryFetch).not.toHaveBeenCalled();
});

it('删除时不替换失效的 operationId，原服务变化保留待核对回执', async () => {
  const { context, descriptor } = await fixture();
  const record = await submittedNodeTask(context, 'reused-node', descriptor, 'new-prompt');
  await expect(cancelNativeWorkflowNodeTask(context, record.nodeId, crypto.randomUUID(), 'node-deleted')).resolves.toBeUndefined();
  driver.state.config = { comfyUIUrl: 'http://127.0.0.1:8190', providers: {} };
  await expect(cancelNativeWorkflowNodeTask(context, record.nodeId, record.operationId, 'node-deleted')).resolves.toEqual(record);
  expect(driver.memoryFetch).not.toHaveBeenCalled();
});
