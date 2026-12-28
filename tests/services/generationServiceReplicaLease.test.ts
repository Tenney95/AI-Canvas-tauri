/**
 * generationServiceReplicaLease — 回归测试：节点视频生成的宿主任务租约。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BaseNodeData } from '../../src/types';
import type { CanvasContext } from '../../src/types/project';
import type { AppState } from '../../src/store/useAppStore';
import type { CharacterDirectionGridResult } from '../../src/services/onnxService';

const mocks = vi.hoisted(() => ({
  store: { currentProjectId: 'p', nodes: [] as Array<{ id: string; type?: BaseNodeData['type']; position?: { x: number; y: number }; data: BaseNodeData }>,
    edges: [] as AppState['edges'],
    config: { theme: 'dark' as const, providers: {} }, commitToHistory: vi.fn(), getCurrentRevision: vi.fn(() => 0),
    workflows: [], projects: [], customStyles: [], addNode: vi.fn(), updateNodeDataTransient: vi.fn(), updateNodeData: vi.fn(),
    recordOutputHistory: vi.fn(), showToast: vi.fn(), mergeDramaExtract: vi.fn(),
    normalizeNativeMediaGenerationInputs: vi.fn(), projectExecutionContext: undefined as AppState['projectExecutionContext'] },
  generate: vi.fn(), persist: vi.fn(), guardFresh: true, completeGuard: vi.fn(),
  scheduleLegacy: vi.fn(),
  recordVideoSaveDiagnostic: vi.fn(),
  image: vi.fn(), imageBatch: vi.fn(), audio: vi.fn(), text: vi.fn(), textResult: vi.fn(), processText: vi.fn(), shotlist: vi.fn(), director: vi.fn(),
  prepareBatch: vi.fn(), applyBatch: vi.fn(), persistAudio: vi.fn(), completeComfy: vi.fn(), pauseComfy: vi.fn(),
  completeMedia: vi.fn(), pauseMedia: vi.fn(() => new Error('任务已保留')), endOperation: vi.fn(), registerOperation: vi.fn(), prepareMedia: vi.fn(),
  tasks: [] as Array<import('../../src/services/pollManager').PendingTask>,
  polling: new Map<string, { controller: AbortController; signal: AbortSignal }>(),
  imageOutputs: vi.fn(() => 1),
  createDirectionGrid: vi.fn<(filePath: string) => Promise<CharacterDirectionGridResult>>(),
  convertFileSrc: vi.fn<(filePath: string) => string>(),
  moveToTrash: vi.fn<(filePath: string, options?: { throwOnError?: boolean; nativeProjectId?: string }) => Promise<void>>(),
}));
vi.mock('../../src/store/useAppStore', () => ({ useAppStore: { getState: () => mocks.store } }));
vi.mock('../../src/store/store.utils', () => ({ generateId: () => 'test-id',
  derivedNodePlacement: vi.fn(() => ({ position: { x: 240, y: 30 } })) }));
vi.mock('../../src/services/aiService', () => ({ generateVideo: mocks.generate, generateImage: mocks.image,
  generateImagesBatch: mocks.imageBatch, generateAudio: mocks.audio, generateText: mocks.text, generateTextResult: mocks.textResult,
  buildPanoramaPrompt: (prompt: string) => prompt }));
vi.mock('../../src/services/ai/generateAudio', () => ({ persistAudioGenerationResult: mocks.persistAudio }));
vi.mock('../../src/services/ai/mediaModelCapabilities', async (original) => ({
  ...await original<typeof import('../../src/services/ai/mediaModelCapabilities')>(),
  resolveImageOutputsPerJob: mocks.imageOutputs,
}));
vi.mock('../../src/services/fileService', async (importOriginal) => ({
  MediaPersistenceError: (await importOriginal<typeof import('../../src/services/fileService')>()).MediaPersistenceError,
  persistMediaUrlToProjectData: mocks.persist, moveToTrash: mocks.moveToTrash,
}));
vi.mock('../../src/services/imageBatchService', () => ({ applyImageBatchResults: mocks.applyBatch,
  failImageBatchNodes: vi.fn(), prepareImageBatchNodes: mocks.prepareBatch }));
vi.mock('../../src/services/projectSettingsService', () => ({ getProjectModelKind: () => 'video', parseProjectModelRef: () => undefined,
  resolveProjectGenerationPrompt: ({ prompt }: { prompt: string }) => prompt }));
vi.mock('../../src/services/dramaAssetExtract', () => ({ postProcessDramaExtractOutput: mocks.processText,
  prepareDramaExtractPrompt: (prompt: string) => prompt }));
vi.mock('@tauri-apps/api/core', () => ({ convertFileSrc: mocks.convertFileSrc }));
vi.mock('../../src/services/onnxService', () => ({ createCharacterDirectionGrid: mocks.createDirectionGrid }));
vi.mock('../../src/services/ai/videoRequestResolver', () => ({ resolveVideoSubmissionControls: (options: { seedanceDuration?: number }) => ({ seedanceDuration: options.seedanceDuration }) }));
vi.mock('../../src/services/shotlistService', () => ({ generateShotlistRows: mocks.shotlist }));
vi.mock('../../src/services/director/directorPrevisService', () => ({ generateDirectorPrevis: mocks.director }));
vi.mock('../../src/services/workflowExecutionService', () => ({ isCloudWorkflow: () => false, savedWorkflowMedia: () => undefined }));
vi.mock('../../src/services/workflowApi/workflowApiAdapter', () => ({ completeWorkflowApiNodeTask: vi.fn() }));
vi.mock('../../src/services/ai/providers/runninghubWorkflow', () => ({ completeRunningHubNodeTask: vi.fn() }));
vi.mock('../../src/services/canvasDerivationGuard', () => ({ registerCanvasDerivation: () => ({ key: 'guard' }),
  isCanvasDerivationFresh: () => mocks.guardFresh, completeCanvasDerivation: mocks.completeGuard }));
vi.mock('../../src/services/videoBatchPlanning', () => ({ videoInputFingerprint: () => 'video-fingerprint',
  videoInputFingerprintMaterial: (node: { data: BaseNodeData }) => JSON.stringify([node.data.prompt, node.data.videoReferences]) }));
vi.mock('../../src/services/pollManager', () => ({
  updatePendingTask: (nodeId: string, _patch: unknown, taskId: string, attemptId: string, projectId: string) =>
    ({ projectId, nodeId, taskId, attemptId }),
  prepareMediaNodeGeneration: mocks.prepareMedia, completeMediaNodeTask: mocks.completeMedia, pauseMediaTask: mocks.pauseMedia,
  registerMediaNodeOperation: mocks.registerOperation,
  isNativeMediaNodeBusy: () => false,
  trackNativeMediaNodeRun: vi.fn((_canvasId: string, _nodeId: string, _controller?: AbortController) => () => {}),
  refreshNativeMediaNodeRecovery: vi.fn().mockResolvedValue(undefined),
  registerNodePolling: vi.fn((nodeId: string, parentSignal?: AbortSignal) => {
    mocks.polling.get(nodeId)?.controller.abort();
    const controller = new AbortController();
    const signal = parentSignal ? AbortSignal.any([controller.signal, parentSignal]) : controller.signal;
    mocks.polling.set(nodeId, { controller, signal });
    return signal;
  }),
  cleanupNodePolling: vi.fn((nodeId: string, expectedSignal?: AbortSignal) => {
    if (expectedSignal && mocks.polling.get(nodeId)?.signal !== expectedSignal) return false;
    return mocks.polling.delete(nodeId);
  }),
  isMediaTaskPausedError: (error: unknown) => error instanceof Error
    && (error.message === '视频查询已暂停' || error.name === 'MediaTaskPausedError'),
  prepareVideoNodeGeneration: vi.fn(), completeVideoNodeTask: vi.fn(), pauseVideoNodeTask: vi.fn(),
  beginComfyNodeDelivery: vi.fn(), completeComfyNodeTask: mocks.completeComfy, pauseComfyNodeDelivery: mocks.pauseComfy,
  getPendingTasksForProject: () => mocks.tasks,
  scheduleLegacyVideoResume: mocks.scheduleLegacy,
  recordVideoSaveDiagnostic: mocks.recordVideoSaveDiagnostic,
  VideoPollingPausedError: class extends Error {
    constructor() { super('视频查询已暂停'); }
  },
}));

import { executeGeneration, type GenerationLease } from '../../src/services/generationService';
import { PollTaskFailedError } from '../../src/services/pollTask';
import { cleanupNodePolling, registerNodePolling, trackNativeMediaNodeRun, VideoPollingPausedError } from '../../src/services/pollManager';
import * as pendingTasks from '../../src/services/ai/polling/pendingTaskLedger';
import { readNativeMediaOperationObserver } from '../../src/services/ai/nativeMedia/nativeMediaOrigin';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
const data = (): BaseNodeData => ({ type: 'ai-video', label: '复刻分段', prompt: '保留动作和运镜',
  provider: 'general', model: 'general/video-model', seedanceDuration: 15 });
const run = (lease?: GenerationLease, passData?: BaseNodeData) => executeGeneration('video', undefined, undefined, passData, lease);
const cancelled = { success: false, message: '任务已取消' };
const cancelledAfterExecution = { ...cancelled, recovery: { state: 'unknown' } };
function expectNoCommit() {
  expect(mocks.store.updateNodeData).not.toHaveBeenCalled();
  expect(mocks.store.recordOutputHistory).not.toHaveBeenCalled();
  expect(mocks.store.updateNodeDataTransient.mock.calls.every((call) => call[1].status !== 'error')).toBe(true);
}

beforeEach(() => {
  vi.clearAllMocks(); mocks.guardFresh = true; mocks.store.currentProjectId = 'p';
  mocks.tasks = [];
  mocks.store.edges = [];
  mocks.store.projectExecutionContext = undefined;
  mocks.store.getCurrentRevision.mockReset().mockReturnValue(0);
  mocks.store.normalizeNativeMediaGenerationInputs.mockReset().mockResolvedValue({ targetPatch: {}, nodePatches: new Map() });
  mocks.polling.clear();
  mocks.store.nodes = [{ id: 'video', data: data() }];
  mocks.generate.mockReset().mockResolvedValue({ url: 'generated.mp4' });
  mocks.persist.mockReset().mockResolvedValue({ mediaUrl: 'saved.mp4', sourceUrl: 'generated.mp4', filePath: 'saved.mp4' });
  mocks.store.recordOutputHistory.mockReset().mockResolvedValue(undefined);
  mocks.store.updateNodeDataTransient.mockReset();
  mocks.store.updateNodeData.mockReset().mockImplementation((id: string, patch: Partial<BaseNodeData>) => {
    mocks.store.nodes = mocks.store.nodes.map((node) => node.id === id ? { ...node, data: { ...node.data, ...patch } } : node);
  });
  mocks.registerOperation.mockReset().mockReturnValue(Object.assign(mocks.endOperation, { isCurrent: () => true }));
  mocks.prepareBatch.mockReset().mockReturnValue({ nodeIds: ['video', 'copy'], batchGroupId: 'batch' });
  mocks.applyBatch.mockReset().mockResolvedValue(true);
  mocks.imageOutputs.mockReset().mockReturnValue(1);
  mocks.imageBatch.mockReset();
  mocks.textResult.mockReset().mockResolvedValue({ text: '增强后的完整文本', comfyTaskId: 'text-prompt-original' });
  mocks.processText.mockReset().mockImplementation((_prompt: string, text: string) => ({ ok: true, output: text }));
});

describe('节点扩图的独立输入', () => {
  const outpaintData = (): BaseNodeData => ({ type: 'ai-image', label: '扩图', prompt: 'Extend the scene',
    provider: 'general', model: 'general/image', imageUrl: 'previous-result.png',
    outpaintInput: { url: 'asset://localhost/project/padded.png', relativePath: 'padded.png', width: 1600, height: 900 } });

  it.each(['general', 'comfyui'])('%s 始终使用内部垫图，结果回填不覆盖该输入', async (provider) => {
    const input = { ...outpaintData(), provider, ...(provider === 'comfyui'
      ? { model: 'comfyui/workflow', workflowId: 'wf-image', workflowInputs: { 'comfy-param::2::steps': '30' } } : {}) };
    const originalInput = structuredClone(input.outpaintInput);
    mocks.store.nodes = [{ id: 'video', data: input }];
    mocks.image.mockReset().mockResolvedValue({ url: 'generated.png', width: 1600, height: 900 });
    expect((await run()).success).toBe(true);
    expect(mocks.image.mock.calls[0][0]).toMatchObject({ image_urls: [input.outpaintInput!.url],
      provider, workflowId: input.workflowId, workflowInputs: input.workflowInputs });
    expect(mocks.store.nodes[0].data.outpaintInput).toEqual(originalInput);
    expect(mocks.store.updateNodeData.mock.calls.every(([, patch]) => !('outpaintInput' in patch))).toBe(true);
    expect(mocks.prepareBatch).not.toHaveBeenCalled();
  });

  it('新结构先持久化垫图，再将已解析的地址传给原生生成入口', async () => {
    mocks.store.projectExecutionContext = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'runtime',
      projectId: 'p', projectEpoch: 1, canvasId: 'p', episodeId: null, canvasEpoch: 1, canvasRevision: 0 };
    const input = outpaintData(); input.outpaintInput = { url: 'data:image/png;base64,AA==', width: 1600, height: 900 };
    mocks.store.nodes = [{ id: 'video', data: input }];
    const normalized = { ...input.outpaintInput, url: 'asset://localhost/project/padded.png', relativePath: 'padded.png' };
    mocks.store.normalizeNativeMediaGenerationInputs.mockImplementationOnce(async () => {
      mocks.store.nodes = [{ id: 'video', data: { ...input, outpaintInput: normalized } }];
      return { targetPatch: { outpaintInput: normalized }, nodePatches: new Map() };
    });
    mocks.imageBatch.mockRejectedValueOnce(Object.assign(new Error('fixture delivered'), { name: 'NativeMediaTaskDelivered' }));
    expect(await run()).toEqual({ success: true });
    expect(mocks.imageBatch.mock.calls[0][0]).toMatchObject({ image_urls: [normalized.url] });
  });

  it('原生扩图同时保留提示词选择和输出格式，沿用原提交守卫', async () => {
    const capabilities = await import('../../src/services/ai/mediaModelCapabilities');
    vi.spyOn(capabilities, 'resolveImageParameterCapability').mockReturnValue({
      modelId: 'image-output', resolutionStyle: 'K', resolutions: ['2K'], ratios: ['1:1'], supportsBatch: false,
      outputFormats: ['png', 'gif', 'svg'], defaultOutputFormat: 'png',
    });
    mocks.store.projectExecutionContext = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'runtime',
      projectId: 'p', projectEpoch: 1, canvasId: 'p', episodeId: null, canvasEpoch: 1, canvasRevision: 0 };
    const input = { ...outpaintData(), imageOutputFormat: 'png' as const };
    mocks.store.nodes = [{ id: 'video', data: input }];
    mocks.imageBatch.mockRejectedValueOnce(Object.assign(new Error('fixture delivered'), { name: 'NativeMediaTaskDelivered' }));
    const imagePromptResolution = { original: '完整扩图提示词', replacement: '精简扩图提示词' };
    expect(await executeGeneration('video', undefined, undefined, undefined, undefined, { imagePromptResolution })).toEqual({ success: true });
    expect(mocks.imageBatch).toHaveBeenCalledOnce();
    expect(mocks.imageBatch.mock.calls[0][0]).toMatchObject({ imagePromptResolution,
      imageOutputFormat: 'png', image_urls: [input.outpaintInput!.url] });
    expect(mocks.store.nodes[0].data.outpaintInput).toEqual(input.outpaintInput);
  });

  it('垫图缺失时拒绝生成，不退回上次结果或重新提交', async () => {
    const input = outpaintData(); input.outpaintInput!.url = undefined;
    mocks.store.nodes = [{ id: 'video', data: input }];
    expect(await run()).toEqual({ success: false, message: '扩图垫图不可用，请重新打开原图创建扩图' });
    expect(mocks.image).not.toHaveBeenCalled(); expect(mocks.imageBatch).not.toHaveBeenCalled();
    expect(mocks.prepareMedia).not.toHaveBeenCalled();
  });

  it('固定多候选模型不会破坏只新增一个结果节点的约定', async () => {
    mocks.store.nodes = [{ id: 'video', data: outpaintData() }];
    mocks.imageOutputs.mockReturnValue(4);
    expect(await run()).toEqual({ success: false, message: '扩图请选择单图输出模型' });
    expect(mocks.image).not.toHaveBeenCalled(); expect(mocks.imageBatch).not.toHaveBeenCalled();
    expect(mocks.prepareBatch).not.toHaveBeenCalled();
  });
});

describe('原生角色八向宫格', () => {
  const context: CanvasContext = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'runtime',
    projectId: 'p', projectEpoch: 1, canvasId: 'p', episodeId: null, canvasEpoch: 1, canvasRevision: 0 };
  const nodeId = 'character';
  const operationId = '32e78e03-1b5f-4523-b99f-1a35580d1998';
  const artifactId = `native-media-${operationId}`;
  const relativePath = `media/${'1'.repeat(64)}.png`;
  const filePath = `/project/${relativePath}`;
  const grid: CharacterDirectionGridResult = { grid_path: '/project/media/character-grid.png', cell_size: 512, grid_size: 1536 };
  const prompt = '生成同一角色的八个方向';
  const generate = () => executeGeneration(nodeId, prompt, 'character-8-direction-grid');

  function deliver(patch: Partial<BaseNodeData> = {}) {
    const source = mocks.store.nodes[0];
    mocks.store.nodes = [{ ...source, data: { ...source.data, status: 'success', artifactId, relativePath,
      filePath, imageUrl: `asset://localhost/project/${relativePath}`, ...patch } }];
    // 原生保存已推进画布修订，已交付的原图仍应允许本地派生。
    mocks.store.projectExecutionContext = { ...context, canvasRevision: context.canvasRevision + 1 };
    mocks.store.getCurrentRevision.mockReturnValue(context.canvasRevision + 1);
    throw Object.assign(new Error('原图已交付'), { name: 'NativeMediaTaskDelivered', nativeOperationId: operationId });
  }

  beforeEach(() => {
    mocks.store.projectExecutionContext = context;
    mocks.store.nodes = [{ id: nodeId, type: 'ai-image', position: { x: 0, y: 30 },
      data: { type: 'ai-image', role: 'generator', label: '角色', prompt, provider: 'general', model: 'general/image' } }];
    mocks.createDirectionGrid.mockReset().mockResolvedValue(grid);
    mocks.convertFileSrc.mockReset().mockReturnValue('asset://localhost/project/media/character-grid.png');
    mocks.moveToTrash.mockReset().mockResolvedValue(undefined);
  });

  it.each(['', 'opaque'])('八向临时选透明，原有背景选择 %j 和 GIF 设置不回写', async (imageBackground) => {
    const capabilities = await import('../../src/services/ai/mediaModelCapabilities');
    vi.spyOn(capabilities, 'resolveImageParameterCapability').mockReturnValue({
      modelId: 'image', resolutionStyle: 'K', resolutions: ['2K'], ratios: ['9:16'], supportsBatch: false,
      backgrounds: ['opaque', 'transparent'], defaultBackground: 'opaque',
      outputFormats: ['png', 'gif'], defaultOutputFormat: 'gif', supportsGifTransparency: true,
    });
    const saved = { imageBackground, imageOutputFormat: 'gif' as const, imageTransparent: false };
    Object.assign(mocks.store.nodes[0].data, saved);
    mocks.imageBatch.mockImplementationOnce(async () => deliver());
    const marker = process.env.GALLERY_CHECK || 'character';
    expect(await executeGeneration(nodeId, prompt + marker, 'character-8-direction-grid')).toEqual({ success: true });
    const request = mocks.imageBatch.mock.calls[0][0];
    expect(request.imageBackground).toBe('transparent');
    expect(request.imageOutputFormat).toBe('png');
    expect(request.imageTransparent).toBeUndefined();
    expect(request.prompt).toContain(marker);
    expect(request.prompt).not.toContain('#00B140');
    expect(mocks.createDirectionGrid.mock.calls).toEqual([[filePath, true]]);
    expect(mocks.store.nodes[0].data).toMatchObject(saved);
    expectNoCommit();
    if (process.env.GALLERY_CHECK) console.info('AC-1 AC-2 native', request.prompt, request.imageBackground,
      request.imageOutputFormat, mocks.createDirectionGrid.mock.calls[0]);
  });

  it('透明任务派生失败提示原片已保存，不自动重投或回落到绿幕', async () => {
    const source = mocks.store.nodes[0];
    Object.assign(source.data, { provider: 'apimart', model: 'apimart/seedream-5-5' });
    mocks.imageBatch.mockImplementationOnce(async () => deliver());
    mocks.createDirectionGrid.mockRejectedValueOnce(new Error('源图第 3 块缺少透明背景'));
    expect(await generate()).toEqual({ success: true });
    expect(mocks.imageBatch).toHaveBeenCalledOnce();
    expect(mocks.imageBatch.mock.calls[0][0].imageBackground).toBe('transparent');
    expect(mocks.createDirectionGrid.mock.calls).toEqual([[filePath, true]]);
    expect(mocks.store.nodes[0].data).toMatchObject({ status: 'success', filePath, artifactId });
    expect(mocks.store.showToast).toHaveBeenCalledWith('原图已生成，8 向宫格处理失败', 'error');
    expect(mocks.store.addNode).not.toHaveBeenCalled();
    expect(mocks.moveToTrash).not.toHaveBeenCalled();
    expectNoCommit();
  });

  it('旧项目生图的原片和历史记录使用同一临时透明选项', async () => {
    mocks.store.projectExecutionContext = undefined;
    Object.assign(mocks.store.nodes[0].data, { provider: 'apimart', model: 'apimart/seedream-5-5', imageBackground: 'opaque' });
    mocks.image.mockResolvedValueOnce({ url: 'generated.png' });
    mocks.persist.mockResolvedValueOnce({ filePath, sourceUrl: 'generated.png', mediaUrl: 'saved.png' });
    expect(await generate()).toEqual({ success: true });
    expect(mocks.image.mock.calls[0][0].imageBackground).toBe('transparent');
    expect(mocks.store.recordOutputHistory.mock.calls[0][1].params.imageBackground).toBe('transparent');
    expect(mocks.createDirectionGrid.mock.calls).toEqual([[filePath, true]]);
    expect(mocks.store.nodes[0].data.imageBackground).toBe('opaque');
  });

  it.each(['', 'opaque'])('普通生图保留节点选择 %j 和原提示，不触发八向处理', async (imageBackground) => {
    Object.assign(mocks.store.nodes[0].data, { provider: 'apimart', model: 'apimart/seedream-5-5', imageBackground });
    mocks.imageBatch.mockImplementationOnce(async () => deliver());
    expect(await executeGeneration(nodeId, prompt)).toEqual({ success: true });
    expect(mocks.imageBatch.mock.calls[0][0]).toMatchObject({ imageBackground, prompt });
    expect(mocks.createDirectionGrid).not.toHaveBeenCalled();
  });

  it('切回不支持透明的模型后，长提示的原文核对和用户选定的缩写同时切回兼容背景', async () => {
    const { getSlashCommands, fillTemplate } = await import('../../src/components/nodes/shared/slashCommands');
    const preset = getSlashCommands('ai-image').flatMap((entry) => entry.children ?? [])
      .find((entry) => entry.id === 'char-8dir-walk')!;
    const original = fillTemplate(preset.promptTemplate!, '一件红色外套');
    const replacement = fillTemplate(preset.promptTemplate!, '红外套');
    mocks.imageBatch.mockImplementationOnce(async () => deliver());
    expect(await executeGeneration(nodeId, original, preset.postProcess, undefined, undefined,
      { imagePromptResolution: { original, replacement } })).toEqual({ success: true });
    const request = mocks.imageBatch.mock.calls[0][0];
    expect(request.imagePromptResolution.original).toBe(request.prompt);
    expect(request.prompt).toContain('#00B140');
    expect(request.imagePromptResolution.replacement).toContain('红外套');
    expect(request.imagePromptResolution.replacement).toContain('#00B140');
    expect(request.imagePromptResolution.replacement).not.toContain('transparent');
    expect(mocks.createDirectionGrid).toHaveBeenCalledExactlyOnceWith(filePath);
  });

  it('沿用单个原生生成任务并从已落盘的本轮原图派生一个 3×3 分镜节点', async () => {
    mocks.imageBatch.mockImplementationOnce(async () => deliver());

    expect(await generate()).toEqual({ success: true });
    expect(mocks.imageBatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ nodeId, prompt }), 1, undefined, expect.any(Function));
    expect(mocks.image).not.toHaveBeenCalled();
    expect(mocks.persist).not.toHaveBeenCalled();
    expect(mocks.createDirectionGrid).toHaveBeenCalledExactlyOnceWith(filePath);
    expect(mocks.store.addNode).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: 'ai-storyboard',
      data: expect.objectContaining({ type: 'ai-storyboard', role: 'source', status: 'success',
        filePath: grid.grid_path, imageWidth: grid.grid_size, imageHeight: grid.grid_size,
        storyboardRows: 3, storyboardCols: 3 }),
    }));
    expect(mocks.store.nodes[0].data).toMatchObject({ status: 'success', artifactId, filePath, relativePath });
    expectNoCommit();
  });

  it.each([
    { why: '节点展示的是另一轮成功原图', patch: { artifactId: 'native-media-f32362ca-3970-4632-b2fb-2f22a36fe742' } },
    { why: '节点尚未交付成功', patch: { status: 'loading' as const } },
    { why: '节点缺少本机文件地址', patch: { filePath: undefined } },
    { why: '节点缺少已归档的相对路径', patch: { relativePath: undefined } },
  ])('$why 时跳过本地派生', async ({ patch }) => {
    mocks.imageBatch.mockImplementationOnce(async () => deliver(patch));

    expect((await generate()).success).toBe(true);
    expect(mocks.createDirectionGrid).not.toHaveBeenCalled();
    expect(mocks.store.addNode).not.toHaveBeenCalled();
  });

  it.each([
    Object.assign(new Error('仍待保存原图'), { name: 'NativeMediaTaskPending', nativeOperationId: operationId, localResultAvailable: true }),
    new Error('模型拒绝原图请求'),
  ])('原图未交付（%s）时跳过派生', async (error) => {
    mocks.imageBatch.mockRejectedValueOnce(error);

    expect(await generate()).toMatchObject({ success: false, message: error.message });
    expect(mocks.imageBatch).toHaveBeenCalledOnce();
    expect(mocks.createDirectionGrid).not.toHaveBeenCalled();
    expect(mocks.store.addNode).not.toHaveBeenCalled();
  });

  it('提交守卫在本节点的参考图被替换后阻止付费请求', async () => {
    const source = mocks.store.nodes[0];
    const originalImage = { filePath: '/project/reference.png', imageUrl: 'asset://localhost/project/reference.png' };
    mocks.store.nodes = [{ ...source, data: { ...source.data, ...originalImage } }];
    const submit = vi.fn();
    mocks.imageBatch.mockImplementationOnce(async (_params, _count, _signal, assertCurrent: () => Promise<void>) => {
      const current = mocks.store.nodes[0];
      mocks.store.nodes = [{ ...current, data: { ...current.data, imageUrl: 'asset://localhost/project/replacement.png' } }];
      await assertCurrent();
      submit();
      deliver();
    });

    expect(await executeGeneration(nodeId, `${prompt}\n@{${nodeId}:角色}`, 'character-8-direction-grid')).toEqual({
      success: false, message: '原媒体输入已变化，未提交请求',
    });
    expect(submit).not.toHaveBeenCalled();
    expect(mocks.createDirectionGrid).not.toHaveBeenCalled();
  });

  it('本地处理失败时保留已交付的原图和生成成功状态', async () => {
    mocks.imageBatch.mockImplementationOnce(async () => deliver());
    mocks.createDirectionGrid.mockRejectedValueOnce(new Error('本地处理失败'));

    expect(await generate()).toEqual({ success: true });
    expect(mocks.createDirectionGrid).toHaveBeenCalledExactlyOnceWith(filePath);
    expect(mocks.store.addNode).not.toHaveBeenCalled();
    expect(mocks.store.showToast).toHaveBeenCalledWith('原图已生成，8 向宫格处理失败', 'error');
    expect(mocks.store.nodes[0].data).toMatchObject({ status: 'success', artifactId, filePath, relativePath });
    expectNoCommit();
  });

  it.each(['画布已重新打开', '已交付原图被替换'])('处理期间%s时不写回分镜节点', async (change) => {
    const gridWork = deferred<CharacterDirectionGridResult>();
    mocks.imageBatch.mockImplementationOnce(async () => deliver());
    mocks.createDirectionGrid.mockReturnValueOnce(gridWork.promise);
    const generation = generate();
    await vi.waitFor(() => expect(mocks.createDirectionGrid).toHaveBeenCalledExactlyOnceWith(filePath));
    if (change === '画布已重新打开') {
      mocks.store.projectExecutionContext = { ...context, runtimeEpoch: 'replacement-runtime', canvasRevision: 1 };
    } else {
      const source = mocks.store.nodes[0];
      mocks.store.nodes = [{ ...source, data: { ...source.data, filePath: '/project/replaced.png' } }];
    }
    gridWork.resolve(grid);

    expect(await generation).toEqual({ success: true });
    expect(mocks.store.addNode).not.toHaveBeenCalled();
    expect(mocks.moveToTrash).toHaveBeenCalledOnce();
    expect(mocks.moveToTrash.mock.calls[0][0]).toBe(grid.grid_path);
    expectNoCommit();
  });
});

describe('节点视频生成的宿主任务租约', () => {
  it('新项目主动取消工作流时中止原请求，正常取消不记红色错误或失败历史', async () => {
    mocks.store.projectExecutionContext = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'runtime',
      projectId: 'p', projectEpoch: 1, canvasId: 'p', episodeId: null, canvasEpoch: 1, canvasRevision: 0 };
    mocks.store.nodes[0].data = { ...data(), provider: 'comfyui', model: 'comfyui/workflow', workflowId: 'wf-1' };
    const response = deferred<never>();
    mocks.generate.mockReturnValueOnce(response.promise);
    const pending = run();
    await vi.waitFor(() => expect(mocks.generate).toHaveBeenCalledOnce());
    const controller = vi.mocked(trackNativeMediaNodeRun).mock.calls[0][2];
    expect(mocks.generate.mock.calls[0][1]).toBe(controller?.signal);
    controller!.abort();
    response.reject(new DOMException('请求已取消', 'AbortError'));
    expect(await pending).toEqual(cancelled);
    expectNoCommit();
    expect(mocks.store.showToast).not.toHaveBeenCalled();
  });

  it('新项目先规范化参考素材，再冻结原生提交守卫；同一次生成不会因身份补齐自行失效', async () => {
    mocks.store.projectExecutionContext = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'runtime',
      projectId: 'p', projectEpoch: 1, canvasId: 'p', episodeId: null, canvasEpoch: 1, canvasRevision: 0 };
    mocks.store.nodes = [{ id: 'video', data: { type: 'ai-image', label: '图生图', prompt: '@{source:参考图}',
      model: 'volcengine/image', provider: 'volcengine' } }, { id: 'source', data: { type: 'ai-image', label: '参考图',
      imageUrl: 'asset://localhost/project/ref.png', filePath: '/project/ref.png' } }];
    const prepared = deferred<void>();
    mocks.store.normalizeNativeMediaGenerationInputs.mockImplementationOnce(async () => {
      await prepared.promise;
      mocks.store.nodes = mocks.store.nodes.map((node) => node.id === 'source' ? { ...node, data: { ...node.data,
        assetId: 'asset-source', relativePath: 'ref.png' } } : node);
      return { targetPatch: {}, nodePatches: new Map() };
    });
    mocks.imageBatch.mockImplementationOnce(async (_params: unknown, _count: number, _signal: unknown, guard: () => Promise<void>) => {
      await guard();
      throw Object.assign(new Error('fixture delivered'), { name: 'NativeMediaTaskDelivered' });
    });
    const pending = run();
    expect(mocks.store.normalizeNativeMediaGenerationInputs).toHaveBeenCalledOnce();
    expect(mocks.imageBatch).not.toHaveBeenCalled(); expect(mocks.prepareMedia).not.toHaveBeenCalled();
    prepared.resolve();
    expect(await pending).toEqual({ success: true });
    expect(mocks.imageBatch).toHaveBeenCalledOnce();
    expect(mocks.store.nodes[1].data.assetId).toBe('asset-source');
  });

  it('身份准备失败时不创建图片批次、不提交模型请求', async () => {
    mocks.store.projectExecutionContext = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'runtime',
      projectId: 'p', projectEpoch: 1, canvasId: 'p', episodeId: null, canvasEpoch: 1, canvasRevision: 0 };
    mocks.store.nodes = [{ id: 'video', data: { type: 'ai-image', label: '批量图生图', prompt: '保留人物', batchCount: 3,
      model: 'volcengine/image', provider: 'volcengine' } }];
    mocks.store.normalizeNativeMediaGenerationInputs.mockRejectedValueOnce(new Error('节点媒体已变化，未覆盖新内容'));
    expect(await run()).toEqual({ success: false, message: '节点媒体已变化，未覆盖新内容' });
    expect(mocks.prepareBatch).not.toHaveBeenCalled(); expect(mocks.imageBatch).not.toHaveBeenCalled();
    expect(mocks.image).not.toHaveBeenCalled(); expect(mocks.prepareMedia).not.toHaveBeenCalled();
  });

  it('目标媒体身份回补不覆盖调用方临时提示词', async () => {
    mocks.store.projectExecutionContext = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'runtime',
      projectId: 'p', projectEpoch: 1, canvasId: 'p', episodeId: null, canvasEpoch: 1, canvasRevision: 0 };
    const original: BaseNodeData = { type: 'ai-image', label: '图生图', prompt: '保存的提示词',
      model: 'volcengine/image', provider: 'volcengine', imageUrl: 'data:image/png;base64,AA==' };
    mocks.store.nodes = [{ id: 'video', data: original }];
    const patch = { imageUrl: 'asset://localhost/project/source.png', assetId: 'asset-target', relativePath: 'source.png' };
    mocks.store.normalizeNativeMediaGenerationInputs.mockImplementationOnce(async () => {
      mocks.store.nodes = [{ id: 'video', data: { ...original, ...patch } }]; return { targetPatch: patch, nodePatches: new Map([['video', patch]]) };
    });
    mocks.imageBatch.mockRejectedValueOnce(Object.assign(new Error('fixture delivered'), { name: 'NativeMediaTaskDelivered' }));
    expect(await run(undefined, { ...original, prompt: '临时重绘提示词' })).toEqual({ success: true });
    expect(mocks.imageBatch).toHaveBeenCalledWith(expect.objectContaining({ prompt: '临时重绘提示词' }), 1, undefined, expect.any(Function));
    expect(mocks.store.nodes[0].data.prompt).toBe('保存的提示词');
  });

  it('passData同源引用集合跟随规范化，不被误判为原生视频临时输入覆盖', async () => {
    mocks.store.projectExecutionContext = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'runtime',
      projectId: 'p', projectEpoch: 1, canvasId: 'p', episodeId: null, canvasEpoch: 1, canvasRevision: 0 };
    const original: BaseNodeData = { ...data(), videoReferences: [{ id: 'ref', kind: 'frame', role: 'reference', url: 'asset://localhost/project/ref.png' }] };
    mocks.store.nodes = [{ id: 'video', data: original }];
    const patch = { videoReferences: original.videoReferences!.map((reference) => ({ ...reference, assetId: 'asset-ref' })) };
    mocks.store.normalizeNativeMediaGenerationInputs.mockImplementationOnce(async () => {
      mocks.store.nodes = [{ id: 'video', data: { ...original, ...patch } }]; return { targetPatch: patch, nodePatches: new Map([['video', patch]]) };
    });
    mocks.generate.mockImplementationOnce(async (_options: unknown, _signal: unknown, guard: () => Promise<void>) => {
      await guard(); throw Object.assign(new Error('fixture delivered'), { name: 'NativeMediaTaskDelivered' });
    });
    expect(await run(undefined, original)).toEqual({ success: true });
    expect(mocks.generate).toHaveBeenCalledOnce();
  });

  it('准备媒体期间撤销宿主租约仍阻止提交，不把规范化当作放宽权限的理由', async () => {
    mocks.store.projectExecutionContext = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'runtime',
      projectId: 'p', projectEpoch: 1, canvasId: 'p', episodeId: null, canvasEpoch: 1, canvasRevision: 0 };
    mocks.store.nodes = [{ id: 'video', data: { type: 'ai-image', label: '图生图', prompt: '保留人物', model: 'volcengine/image', provider: 'volcengine' } }];
    const gate = deferred<Awaited<ReturnType<AppState['normalizeNativeMediaGenerationInputs']>>>();
    mocks.store.normalizeNativeMediaGenerationInputs.mockReturnValueOnce(gate.promise);
    let current = true;
    const lease = { signal: new AbortController().signal, assertFresh: vi.fn(() => { if (!current) throw new Error('输入已改变'); }) };
    const pending = run(lease);
    await vi.waitFor(() => expect(mocks.store.normalizeNativeMediaGenerationInputs).toHaveBeenCalledOnce());
    current = false; gate.resolve({ targetPatch: {}, nodePatches: new Map() });
    expect(await pending).toEqual({ success: false, message: '任务已取消' });
    expect(mocks.imageBatch).not.toHaveBeenCalled(); expect(mocks.prepareMedia).not.toHaveBeenCalled();
  });

  it('再次运行该节点才清除上一轮错误，新一轮失败继续保留新的错误状态', async () => {
    mocks.store.nodes[0].data = { ...data(), status: 'error', error: '上一轮明确失败' };
    const generation = deferred<{ url: string }>();
    mocks.generate.mockReturnValueOnce(generation.promise);
    const pending = run();
    await vi.waitFor(() => expect(mocks.generate).toHaveBeenCalledOnce());
    expect(mocks.store.updateNodeDataTransient).toHaveBeenCalledWith('video', expect.objectContaining({ status: 'loading', error: undefined }));
    generation.reject(new Error('新一轮失败'));
    await expect(pending).resolves.toMatchObject({ success: false });
    expect(mocks.store.updateNodeDataTransient).toHaveBeenCalledWith('video', expect.objectContaining({ status: 'error', error: '新一轮失败' }));
  });

  it('uses the shared node/MCP executor for local Comfy text and acknowledges only after durable history completes', async () => {
    const input: BaseNodeData = { type: 'ai-text', label: '文本增强', prompt: '增强提示词', provider: 'comfyui',
      model: 'comfyui/workflow', workflowId: 'wf-text', workflowInputs: { '1': '明确输入' } };
    mocks.store.nodes = [{ id: 'video', data: input }];
    const textReceipt = { projectId: 'p', nodeId: 'video', taskId: 'text-prompt-original', attemptId: 'text-attempt' };
    mocks.tasks = [{ ...textReceipt, nodeType: 'ai-text', provider: 'comfyui', taskType: 'comfyui', submitted: true }];
    const history = deferred<void>();
    mocks.store.recordOutputHistory.mockReturnValueOnce(history.promise);
    const pending = run(undefined, input);
    await vi.waitFor(() => expect(mocks.store.recordOutputHistory).toHaveBeenCalledOnce());
    expect(mocks.textResult).toHaveBeenCalledExactlyOnceWith({ prompt: '增强提示词', model: 'comfyui/workflow', provider: 'comfyui',
      nodeId: 'video', workflowId: 'wf-text', workflowInputs: { '1': '明确输入' } });
    expect(mocks.prepareMedia).toHaveBeenCalledWith('video');
    expect(mocks.store.updateNodeData).toHaveBeenCalledWith('video', { output: '增强后的完整文本', status: 'success' });
    expect(mocks.store.recordOutputHistory).toHaveBeenCalledWith('video', expect.objectContaining({
      nodeType: 'ai-text', output: '增强后的完整文本', status: 'success',
      params: { comfyTextTaskId: 'text-prompt-original', comfyTextAttemptId: 'text-attempt' } }), true, textReceipt);
    expect(mocks.completeComfy).not.toHaveBeenCalled();
    history.resolve();
    expect(await pending).toEqual({ success: true });
    expect(mocks.completeComfy).toHaveBeenCalledExactlyOnceWith('video', 'text-prompt-original');
    expect(mocks.text).not.toHaveBeenCalled();
    expect(mocks.persist).not.toHaveBeenCalled();
  });

  it('retains the original Comfy text receipt when durable history fails', async () => {
    const input: BaseNodeData = { type: 'ai-text', label: '文本增强', prompt: '增强提示词', provider: 'comfyui',
      model: 'comfyui/workflow', workflowId: 'wf-text' };
    mocks.store.nodes = [{ id: 'video', data: input }];
    const failure = new Error('history transaction aborted');
    mocks.store.recordOutputHistory.mockRejectedValueOnce(failure);
    expect((await run(undefined, input)).success).toBe(false);
    expect(mocks.completeComfy).not.toHaveBeenCalled();
    expect(mocks.pauseComfy).toHaveBeenCalledWith('video', 'text-prompt-original', expect.any(Function), failure);
    expect(mocks.textResult).toHaveBeenCalledOnce();
    expect(mocks.text).not.toHaveBeenCalled();
  });

  it('does not fill a stale canvas with a late local Comfy text result', async () => {
    const input: BaseNodeData = { type: 'ai-text', label: '文本增强', prompt: '增强提示词', provider: 'comfyui',
      model: 'comfyui/workflow', workflowId: 'wf-text' };
    mocks.store.nodes = [{ id: 'video', data: input }];
    const response = deferred<{ text: string; comfyTaskId: string }>();
    mocks.textResult.mockReturnValueOnce(response.promise);
    const pending = run(undefined, input);
    await vi.waitFor(() => expect(mocks.textResult).toHaveBeenCalledOnce());
    mocks.guardFresh = false;
    response.resolve({ text: '旧文本不能回填', comfyTaskId: 'text-prompt-original' });
    expect((await pending).success).toBe(false);
    expect(mocks.store.updateNodeData).not.toHaveBeenCalled();
    expect(mocks.store.recordOutputHistory).not.toHaveBeenCalled();
    expect(mocks.completeComfy).not.toHaveBeenCalled();
    expect(mocks.pauseComfy).toHaveBeenCalledWith('video', 'text-prompt-original', expect.any(Function), undefined);
  });

  it('does not acknowledge or merge extracted assets into a new project after awaiting text history', async () => {
    const input: BaseNodeData = { type: 'ai-text', label: '文本增强', prompt: '增强提示词', provider: 'comfyui',
      model: 'comfyui/workflow', workflowId: 'wf-text' };
    mocks.store.nodes = [{ id: 'video', data: input }];
    mocks.processText.mockReturnValueOnce({ ok: true, output: '原项目人物简介', kind: 'character', parsed: { characters: [] } });
    const history = deferred<void>();
    mocks.store.recordOutputHistory.mockReturnValueOnce(history.promise);
    const pending = run(undefined, input);
    await vi.waitFor(() => expect(mocks.store.recordOutputHistory).toHaveBeenCalledOnce());
    mocks.store.currentProjectId = 'another-project';
    history.resolve();
    expect((await pending).success).toBe(false);
    expect(mocks.completeComfy).not.toHaveBeenCalled();
    expect(mocks.store.mergeDramaExtract).not.toHaveBeenCalled();
  });

  it('propagates the node lease cancellation signal through local Comfy text execution', async () => {
    const controller = new AbortController();
    const input: BaseNodeData = { type: 'ai-text', label: '文本增强', prompt: '增强提示词', provider: 'comfyui',
      model: 'comfyui/workflow', workflowId: 'wf-text' };
    mocks.store.nodes = [{ id: 'video', data: input }];
    const response = deferred<{ text: string; comfyTaskId: string }>();
    mocks.textResult.mockReturnValueOnce(response.promise);
    const pending = run({ signal: controller.signal, assertFresh: vi.fn() }, input);
    await vi.waitFor(() => expect(mocks.textResult).toHaveBeenCalledOnce());
    expect(mocks.textResult.mock.calls[0][0]).toMatchObject({ nodeId: 'video', signal: controller.signal,
      workflowId: 'wf-text', provider: 'comfyui' });
    controller.abort();
    response.resolve({ text: '取消后的文本', comfyTaskId: 'text-prompt-original' });
    expect((await pending).success).toBe(false);
    expect(mocks.store.recordOutputHistory).not.toHaveBeenCalled();
    expect(mocks.completeComfy).not.toHaveBeenCalled();
  });

  it('delivers a fixed four-candidate image job through one batch request without entering the single-result path', async () => {
    const input: BaseNodeData = { ...data(), type: 'ai-image', model: 'general/mj', batchCount: 1 };
    mocks.store.nodes = [{ id: 'video', data: input }];
    mocks.imageOutputs.mockReturnValue(4);
    mocks.prepareBatch.mockReturnValue({ nodeIds: ['video', 'candidate-2', 'candidate-3', 'candidate-4'], batchGroupId: 'four' });
    const receipt = { projectId: 'p', nodeId: 'video', taskId: 'mj-task', attemptId: 'first' };
    mocks.imageBatch.mockResolvedValueOnce({ requestedCount: 1, expectedOutputCount: 4, failedCount: 0, taskReceipt: receipt,
      results: [1, 2, 3, 4].map((index) => ({ url: `https://cdn.example/${index}.png`, width: 1, height: 1, taskReceipt: receipt })) });
    expect(await run(undefined, input)).toEqual({ success: true });
    expect(mocks.imageBatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ collectCandidates: true }), 1, undefined, expect.any(Function));
    expect(mocks.prepareBatch).toHaveBeenCalledWith(expect.objectContaining({ count: 4, commitHistory: true }));
    expect(mocks.applyBatch).toHaveBeenCalledWith(expect.objectContaining({
      batch: expect.objectContaining({ requestedCount: 1, expectedOutputCount: 4 }),
      targetNodeIds: ['video', 'candidate-2', 'candidate-3', 'candidate-4'],
    }));
    expect(mocks.image).not.toHaveBeenCalled();
    expect(mocks.persist).not.toHaveBeenCalled();
  });

  it.each([
    { scenario: '仅本张交付', completes: true },
    { scenario: '额外的画布编辑', completes: false },
    { scenario: '其他任务的产物', completes: false },
    { scenario: '已重新打开画布', completes: false },
  ])('新项目串行生图在$scenario 后核对下一张提交资格', async ({ scenario, completes }) => {
    const context: CanvasContext = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'runtime',
      projectId: 'p', projectEpoch: 1, canvasId: 'p', episodeId: null, canvasEpoch: 1, canvasRevision: 0 };
    mocks.store.projectExecutionContext = context;
    const input: BaseNodeData = { type: 'ai-image', label: '连续图片', prompt: '山谷', provider: 'general', model: 'general/image', batchCount: 2 };
    mocks.store.nodes = [{ id: 'video', data: input }];
    mocks.prepareBatch.mockImplementationOnce(() => {
      mocks.store.nodes.push({ id: 'copy', data: { ...input, batchCount: 1, status: 'loading' } });
      return { nodeIds: ['video', 'copy'] };
    });
    mocks.imageBatch.mockImplementation(async ({ nodeId }: { nodeId: string }) => {
      const operationId = `op-${nodeId}`;
      const revision = mocks.store.getCurrentRevision() + (scenario === '额外的画布编辑' ? 2 : 1);
      mocks.store.getCurrentRevision.mockReturnValue(revision);
      mocks.store.projectExecutionContext = { ...context, canvasRevision: revision,
        runtimeEpoch: scenario === '已重新打开画布' ? 'reopened' : context.runtimeEpoch };
      mocks.store.nodes = mocks.store.nodes.map((node) => node.id !== nodeId ? node : {
        ...node, data: { ...node.data, status: 'success', artifactId: `native-media-${scenario === '其他任务的产物' ? 'other' : operationId}` },
      });
      throw Object.assign(new Error('已交付'), { name: 'NativeMediaTaskDelivered', nativeOperationId: operationId });
    });
    expect((await run()).success).toBe(completes);
    expect(mocks.imageBatch.mock.calls.map(([options]) => options.nodeId)).toEqual(completes ? ['video', 'copy'] : ['video']);
  });

  it('submits K fixed-output jobs sequentially and creates 4K output slots without changing the parent revision', async () => {
    const input: BaseNodeData = { ...data(), type: 'ai-image', model: 'general/mj', batchCount: 2 };
    mocks.store.nodes = [{ id: 'video', data: input }];
    mocks.imageOutputs.mockReturnValue(4);
    mocks.store.updateNodeDataTransient.mockImplementation((nodeId: string, patch: Partial<BaseNodeData>) => {
      mocks.store.nodes = mocks.store.nodes.map((node) => node.id === nodeId ? { ...node, data: { ...node.data, ...patch } } : node);
    });
    let sequence = 0;
    mocks.prepareBatch.mockImplementation(({ nodeId, count, commitHistory }: { nodeId: string; count: number; commitHistory: boolean }) => {
      if (commitHistory) mocks.store.commitToHistory();
      const source = mocks.store.nodes.find((node) => node.id === nodeId)!;
      const additional = Array.from({ length: count - 1 }, () => ({ id: `output-${++sequence}`,
        data: { ...source.data, batchCount: 1, status: 'loading' as const } }));
      mocks.store.nodes = [...mocks.store.nodes, ...additional];
      return { nodeIds: [nodeId, ...additional.map((node) => node.id)], batchGroupId: `group-${sequence}` };
    });
    mocks.imageBatch.mockImplementation(async () => ({ requestedCount: 1, expectedOutputCount: 4, failedCount: 0,
      results: [1, 2, 3, 4].map((index) => ({ url: `https://cdn.example/${index}.png`, width: 1, height: 1 })) }));
    expect(await run(undefined, input)).toEqual({ success: true });
    expect(mocks.imageBatch).toHaveBeenCalledTimes(2);
    expect(mocks.imageBatch.mock.calls.every(([, count]) => count === 1)).toBe(true);
    expect(mocks.prepareBatch.mock.calls.map(([options]) => [options.count, options.commitHistory])).toEqual([[2, true], [4, false], [4, false]]);
    expect(mocks.store.nodes).toHaveLength(8);
    expect(mocks.store.commitToHistory).toHaveBeenCalledOnce();
    expect(mocks.applyBatch.mock.calls.every(([options]) => options.commitHistory === false && options.batch.expectedOutputCount === 4)).toBe(true);
    expect(mocks.store.getCurrentRevision()).toBe(0);
  });

  it('原生顺序组图关联每个实际子节点的操作，并按交付数量提示完成', async () => {
    const capabilities = await import('../../src/services/ai/mediaModelCapabilities');
    const capability = vi.spyOn(capabilities, 'resolveImageParameterCapability').mockReturnValue({
      modelId: 'series-auto', resolutionStyle: 'K', resolutions: ['2K'], ratios: ['1:1'], supportsBatch: false,
      outputCountRange: { min: 2, max: 10 },
    });
    const active = vi.spyOn(pendingTasks, 'isMediaOperationActive').mockReturnValue(false);
    try {
      mocks.store.projectExecutionContext = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'runtime',
        projectId: 'p', projectEpoch: 1, canvasId: 'p', episodeId: null, canvasEpoch: 1, canvasRevision: 0 };
      const input: BaseNodeData = { ...data(), type: 'ai-image', model: 'general/series-auto', batchCount: 2 };
      mocks.store.nodes = [{ id: 'video', data: input }];
      mocks.imageOutputs.mockReturnValue(10);
      mocks.prepareBatch.mockImplementationOnce(() => {
        mocks.store.nodes.push({ id: 'copy', data: { ...input, batchCount: 1 } });
        return { nodeIds: ['video', 'copy'], batchGroupId: 'batch' };
      });
      const onNativeOperationPrepared = vi.fn(async () => {});
      const operationIds = [crypto.randomUUID(), crypto.randomUUID()];
      for (const [index, imageOutputCount] of [3, 5].entries()) {
        mocks.imageBatch.mockImplementationOnce(async ({ nodeId }: { nodeId: string }) => {
          const observer = readNativeMediaOperationObserver('p', nodeId);
          expect(observer).toBeDefined();
          await observer!(nodeId, operationIds[index]);
          throw Object.assign(new Error('fixture delivered'), { name: 'NativeMediaTaskDelivered', imageOutputCount });
        });
      }
      expect(await executeGeneration('video', undefined, undefined, input, undefined, { onNativeOperationPrepared })).toEqual({ success: true });
      expect(onNativeOperationPrepared.mock.calls).toEqual([['video', operationIds[0]], ['copy', operationIds[1]]]);
      expect(readNativeMediaOperationObserver('p', 'video')).toBeUndefined();
      expect(readNativeMediaOperationObserver('p', 'copy')).toBeUndefined();
      expect(mocks.imageBatch.mock.calls.map(([options]) => options.nodeId)).toEqual(['video', 'copy']);
      expect(mocks.store.showToast).toHaveBeenCalledWith('批量生成完成：2 次作业，共 8 张候选');
    } finally { capability.mockRestore(); active.mockRestore(); }
  });

  it('普通节点运行和助手不能同时领取同一节点的原生回执', async () => {
    mocks.store.projectExecutionContext = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'runtime',
      projectId: 'p', projectEpoch: 1, canvasId: 'p', episodeId: null, canvasEpoch: 1, canvasRevision: 0 };
    const active = vi.spyOn(pendingTasks, 'isMediaOperationActive').mockReturnValue(true);
    const onNativeOperationPrepared = vi.fn(async () => {});
    const observed = () => executeGeneration('video', undefined, undefined, undefined, undefined, { onNativeOperationPrepared });
    const response = deferred<never>();
    try {
      expect(await observed()).toMatchObject({ success: false, message: expect.stringContaining('已有活动调用') });
      expect(mocks.generate).not.toHaveBeenCalled();
      active.mockReturnValue(false);
      mocks.generate.mockReturnValueOnce(response.promise);
      const running = observed();
      await vi.waitFor(() => expect(mocks.generate).toHaveBeenCalledOnce());
      expect(await run()).toMatchObject({ success: false, message: expect.stringContaining('已有活动调用') });
      expect(await observed()).toMatchObject({ success: false, message: expect.stringContaining('已有活动调用') });
      expect(mocks.generate).toHaveBeenCalledOnce();
      response.reject(Object.assign(new Error('fixture delivered'), { name: 'NativeMediaTaskDelivered' }));
      await running;
      expect(readNativeMediaOperationObserver('p', 'video')).toBeUndefined();
    } finally { active.mockRestore(); }
  });

  it.each(['ai-image', 'source-image'] as const)('助手在拆批之前发现 %s 的子节点无法沿用原输入', async (type) => {
    const input: BaseNodeData = { type, label: '原图', prompt: '山谷', provider: 'general', model: 'general/image', batchCount: 2 };
    mocks.store.nodes = [{ id: 'video', data: input }];
    if (type === 'ai-image') mocks.store.edges = [{ id: 'reference', source: 'source', target: 'video' }];
    mocks.store.projectExecutionContext = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'runtime',
      projectId: 'p', projectEpoch: 1, canvasId: 'p', episodeId: null, canvasEpoch: 1, canvasRevision: 0 };
    const active = vi.spyOn(pendingTasks, 'isMediaOperationActive').mockReturnValue(false);
    try {
      const result = await executeGeneration('video', undefined, undefined, undefined, undefined, { onNativeOperationPrepared: vi.fn() });
      expect(result).toMatchObject({ success: false, message: expect.stringContaining('将节点生成数量设为 1') });
      expect(mocks.prepareBatch).not.toHaveBeenCalled();
      expect(mocks.imageBatch).not.toHaveBeenCalled();
    } finally { active.mockRestore(); }
  });

  it('默认 PNG 不回写生成输入，连续两张图片沿用同一租约且历史保存有效格式', async () => {
    const capabilities = await import('../../src/services/ai/mediaModelCapabilities');
    const capability = vi.spyOn(capabilities, 'resolveImageParameterCapability').mockReturnValue({
      modelId: 'image-output', resolutionStyle: 'K', resolutions: ['2K'], ratios: ['1:1'], supportsBatch: false, outputFormats: ['png', 'gif', 'svg'], defaultOutputFormat: 'png',
    });
    try {
      const input: BaseNodeData = { type: 'ai-image', label: '连续图片', prompt: '山谷',
        model: 'general/image-output', provider: 'general', batchCount: 2, aspectRatio: '1:1', imageSize: '2K' };
      mocks.store.nodes = [{ id: 'video', data: input }];
      mocks.store.updateNodeDataTransient.mockImplementation((nodeId: string, patch: Partial<BaseNodeData>) => {
        mocks.store.nodes = mocks.store.nodes.map((node) => node.id === nodeId ? { ...node, data: { ...node.data, ...patch } } : node);
      });
      mocks.prepareBatch.mockImplementation(({ nodeId }: { nodeId: string }) => {
        const source = mocks.store.nodes.find((node) => node.id === nodeId)!;
        mocks.store.nodes = [...mocks.store.nodes, { id: 'second-image', data: { ...source.data, batchCount: 1 } }];
        return { nodeIds: [nodeId, 'second-image'], batchGroupId: 'images' };
      });
      mocks.image.mockReset().mockResolvedValue({ url: 'https://cdn.example/result.png', width: 2048, height: 2048 });
      mocks.persist.mockResolvedValue({ mediaUrl: 'asset://result.png', sourceUrl: 'https://cdn.example/result.png', filePath: 'result.png' });
      expect(await run(undefined, input)).toEqual({ success: true });
      expect(mocks.image).toHaveBeenCalledTimes(2);
      expect(mocks.image.mock.calls.every(([options]) => options.imageOutputFormat === 'png')).toBe(true);
      expect(mocks.store.nodes.every((node) => node.data.imageOutputFormat === undefined)).toBe(true);
      expect(mocks.store.recordOutputHistory).toHaveBeenCalledTimes(2);
      expect(mocks.store.recordOutputHistory.mock.calls.every(([, entry]) => entry.params.imageOutputFormat === 'png')).toBe(true);
    } finally { capability.mockRestore(); }
  });

  it('rejects image post-processing for a fixed multi-candidate model before a paid request', async () => {
    const input: BaseNodeData = { ...data(), type: 'ai-image', model: 'general/mj', batchCount: 1 };
    mocks.store.nodes = [{ id: 'video', data: input }];
    mocks.imageOutputs.mockReturnValue(4);
    const result = await executeGeneration('video', undefined, 'character-8-direction-grid', input);
    expect(result.success).toBe(false);
    expect(result.message).toContain('固定多候选模型');
    expect(mocks.imageBatch).not.toHaveBeenCalled();
    expect(mocks.image).not.toHaveBeenCalled();
  });

  it.each(['ai-image', 'ai-audio', 'ai-video'] as const)('%s ComfyUI 提交未知返回暂停，不写终态失败或重投', async (type) => {
    const input: BaseNodeData = { ...data(), type, provider: 'comfyui', model: 'comfyui/workflow', workflowId: 'wf-1' };
    mocks.store.nodes = [{ id: 'video', data: input }];
    const taskReceipt = { projectId: 'p', nodeId: 'video', taskId: '', attemptId: 'pending' };
    const paused = Object.assign(new Error('提交状态未知'), { name: 'MediaTaskPausedError', reason: 'submit_unknown', taskReceipt });
    const generate = type === 'ai-image' ? mocks.image : type === 'ai-audio' ? mocks.audio : mocks.generate;
    generate.mockRejectedValueOnce(paused);
    expect(await run(undefined, input)).toEqual({ success: false, message: '提交状态未知', recovery: { state: 'unknown', receipt: taskReceipt } });
    expect(generate).toHaveBeenCalledOnce();
    expect(mocks.store.recordOutputHistory).not.toHaveBeenCalled();
    expect(mocks.persist).not.toHaveBeenCalled();
    expect(mocks.store.showToast).not.toHaveBeenCalled();
  });

  it.each(['disconnected', 'submit_unknown'] as const)('旧工作流视频 %s 仅对明确已提交的原任务安排续查', async (state) => {
    mocks.tasks = [{ projectId: 'p', nodeId: 'video', taskId: 'remote-1', attemptId: 'attempt-1', provider: 'runninghubwf',
      nodeType: 'ai-video', taskType: 'runninghub-workflow', submitted: true, runninghubRecoveryState: state }];
    const error = new TypeError('Failed to fetch');
    mocks.generate.mockRejectedValueOnce(error);
    expect(await run()).toMatchObject({ success: false, recovery: { state: state === 'disconnected' ? 'paused' : 'unknown' } });
    if (state === 'disconnected') expect(mocks.scheduleLegacy).toHaveBeenCalledExactlyOnceWith(mocks.tasks[0], error);
    else expect(mocks.scheduleLegacy).not.toHaveBeenCalled();
    expect(mocks.generate).toHaveBeenCalledOnce();
    expect(mocks.store.recordOutputHistory).not.toHaveBeenCalled();
  });

  it.each([new PollTaskFailedError('private upstream message'),
    Object.assign(new Error('private upstream message'), { name: 'NativeMediaTaskFailed' })])(
    '首次查询明确视频失败时清除恢复状态，不回显 $name 原文', async (error) => {
      mocks.generate.mockRejectedValueOnce(error);
      expect(await run()).toEqual({ success: false, message: '生成失败' });
      expect(mocks.store.updateNodeDataTransient).toHaveBeenCalledWith('video', expect.objectContaining({
        status: 'error', error: '生成失败', mediaTaskState: undefined, videoTaskState: undefined, mediaTaskStage: undefined,
        runninghubStage: undefined, workflowApiStage: undefined,
      }));
      expect(mocks.generate).toHaveBeenCalledOnce();
      expect(mocks.scheduleLegacy).not.toHaveBeenCalled();
    });

  it('云视频首次查询失败时人工诊断挂载到原节点，清除旧错误且不重新提交', async () => {
    mocks.tasks = [{ projectId: 'p', nodeId: 'video', taskId: 'remote-1', attemptId: 'attempt-1', provider: 'runninghubwf',
      nodeType: 'ai-video', taskType: 'runninghub-workflow', submitted: true, runninghubRecoveryState: 'disconnected' }];
    const failure = new Error('凭据失效');
    mocks.generate.mockRejectedValueOnce(failure);
    expect(await run()).toMatchObject({ success: false, recovery: { state: 'paused' } });
    expect(mocks.store.updateNodeDataTransient).toHaveBeenCalledWith('video', expect.objectContaining({
      status: 'idle', mediaTaskState: 'paused', error: undefined, mediaTaskStage: undefined,
    }));
    expect(mocks.scheduleLegacy).toHaveBeenCalledExactlyOnceWith(mocks.tasks[0], failure);
    expect(mocks.generate).toHaveBeenCalledOnce();
  });

  it('云视频首次保存失败时人工诊断绑定原回执，不进入提交或续查', async () => {
    mocks.tasks = [{ projectId: 'p', nodeId: 'video', taskId: 'remote-1', attemptId: 'attempt-1', provider: 'runninghubwf',
      nodeType: 'ai-video', taskType: 'runninghub-workflow', submitted: true, runninghubRecoveryState: 'save_pending' }];
    const failure = Object.assign(new Error('生成媒体未能写入项目目录：下载媒体失败'), { name: 'MediaPersistenceError' });
    mocks.generate.mockRejectedValueOnce(failure);
    expect(await run()).toMatchObject({ success: false, recovery: { state: 'delivery_pending' } });
    expect(mocks.recordVideoSaveDiagnostic).toHaveBeenCalledExactlyOnceWith(mocks.tasks[0], failure);
    expect(mocks.store.updateNodeDataTransient).toHaveBeenCalledWith('video', expect.objectContaining({
      status: 'idle', mediaTaskState: 'delivery_pending', error: undefined, mediaTaskStage: undefined,
    }));
    expect(mocks.scheduleLegacy).not.toHaveBeenCalled();
    expect(mocks.generate).toHaveBeenCalledOnce();
  });

  it('已完成任务的下载失败记为待下载，不写成生成失败，也不重新提交', async () => {
    mocks.tasks = [{ projectId: 'p', nodeId: 'video', taskId: 'remote-1', attemptId: 'attempt-1', provider: 'runninghubwf',
      nodeType: 'ai-video', taskType: 'runninghub-workflow', submitted: true, runninghubRecoveryState: 'save_pending' }];
    mocks.generate.mockRejectedValueOnce(Object.assign(new Error('生成媒体未能写入项目目录：下载媒体失败'), { name: 'MediaPersistenceError' }));
    expect(await run()).toEqual({ success: false, message: '生成已完成，待下载', recovery: {
      state: 'delivery_pending', receipt: { projectId: 'p', nodeId: 'video', taskId: 'remote-1', attemptId: 'attempt-1' },
    } });
    expect(mocks.generate).toHaveBeenCalledOnce();
    expect(mocks.store.recordOutputHistory).toHaveBeenCalledWith('video', expect.objectContaining({
      status: 'download_pending', output: '', recoveryTask: { projectId: 'p', nodeId: 'video', taskId: 'remote-1', attemptId: 'attempt-1' },
    }));
    expect(mocks.store.updateNodeDataTransient.mock.calls.every(([, patch]) => patch.status !== 'error')).toBe(true);
  });

  it('leaves a paused query out of failed output history and error toasts', async () => {
    mocks.generate.mockRejectedValueOnce(new VideoPollingPausedError());
    expect(await run()).toEqual({ success: false, message: '视频查询已暂停', recovery: { state: 'paused' } });
    expectNoCommit();
    expect(mocks.store.showToast).not.toHaveBeenCalled();
    expect(mocks.persist).not.toHaveBeenCalled();
  });
  it('rejects an expired lease at entry before changing node state or submitting a paid request', async () => {
    const assertFresh = vi.fn(() => { throw new Error('plugin revision changed'); });
    expect(await run({ assertFresh })).toEqual(cancelled);
    expect(mocks.store.updateNodeDataTransient).not.toHaveBeenCalled();
    expect(mocks.generate).not.toHaveBeenCalled(); expect(mocks.persist).not.toHaveBeenCalled(); expectNoCommit();
  });
  it('checks the lease again immediately before the paid video submission', async () => {
    const assertFresh = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValue(new Error('reference file changed'));
    expect(await run({ assertFresh })).toEqual(cancelled);
    expect(mocks.generate).not.toHaveBeenCalled(); expect(mocks.persist).not.toHaveBeenCalled(); expectNoCommit();
  });
  it('waits for asynchronous lease checks and notices cancellation before the request starts', async () => {
    const check = deferred<void>(); const controller = new AbortController();
    const assertFresh = vi.fn(() => check.promise);
    const pending = run({ signal: controller.signal, assertFresh });
    await vi.waitFor(() => expect(assertFresh).toHaveBeenCalledOnce());
    controller.abort(); check.resolve();
    expect(await pending).toEqual(cancelled); expect(mocks.generate).not.toHaveBeenCalled(); expectNoCommit();
  });
  it('does not persist or publish a held generation after the plugin revision changes', async () => {
    const response = deferred<{ url: string }>(); let current = true;
    const assertFresh = vi.fn(async () => { if (!current) throw new Error('plugin stopped'); });
    mocks.generate.mockReturnValueOnce(response.promise);
    const pending = run({ assertFresh });
    await vi.waitFor(() => expect(mocks.generate).toHaveBeenCalledOnce());
    current = false; response.resolve({ url: 'old-revision.mp4' });
    expect(await pending).toEqual(cancelledAfterExecution); expect(mocks.persist).not.toHaveBeenCalled(); expectNoCommit();
    expect(mocks.completeGuard).toHaveBeenCalledOnce();
  });
  it('does not attach a saved result or error history if the lease expires during persistence', async () => {
    const saved = deferred<{ mediaUrl: string; sourceUrl: string }>(); let current = true;
    const assertFresh = vi.fn(async () => { if (!current) throw new Error('reference changed'); });
    mocks.persist.mockReturnValueOnce(saved.promise);
    const pending = run({ assertFresh });
    await vi.waitFor(() => expect(mocks.persist).toHaveBeenCalledOnce());
    current = false; saved.resolve({ mediaUrl: 'retained-file.mp4', sourceUrl: 'generated.mp4' });
    expect(await pending).toEqual(cancelledAfterExecution); expectNoCommit();
    expect(mocks.generate).toHaveBeenCalledOnce(); expect(mocks.persist).toHaveBeenCalledOnce();
  });
  it('checks once more at the final canvas write boundary after persistence', async () => {
    const writeGate = deferred<void>(); let current = true; let calls = 0;
    const assertFresh = vi.fn(async () => {
      if (++calls === 5) await writeGate.promise;
      if (!current) throw new Error('lease revoked at write boundary');
    });
    const pending = run({ assertFresh });
    await vi.waitFor(() => expect(calls).toBe(5));
    expect(mocks.persist).toHaveBeenCalledOnce(); expectNoCommit();
    current = false; writeGate.resolve();
    expect(await pending).toEqual(cancelledAfterExecution); expectNoCommit();
  });
  it('passes the external AbortSignal to generateVideo and suppresses cancellation error history', async () => {
    const response = deferred<{ url: string }>(); const controller = new AbortController();
    mocks.generate.mockReturnValueOnce(response.promise);
    const pending = run({ signal: controller.signal, assertFresh: vi.fn(async () => undefined) });
    await vi.waitFor(() => expect(mocks.generate).toHaveBeenCalledOnce());
    expect(mocks.generate.mock.calls[0][1]).toBe(controller.signal);
    controller.abort(); response.reject(new DOMException('Provider cancelled', 'AbortError'));
    expect(await pending).toEqual(cancelledAfterExecution); expect(mocks.persist).not.toHaveBeenCalled(); expectNoCommit();
  });
  it('rechecks lease freshness when a held provider rejects and never writes an error under a revoked revision', async () => {
    const response = deferred<{ url: string }>(); let current = true;
    mocks.generate.mockReturnValueOnce(response.promise);
    const pending = run({ assertFresh: async () => { if (!current) throw new Error('revision changed'); } });
    await vi.waitFor(() => expect(mocks.generate).toHaveBeenCalledOnce());
    current = false; response.reject(new Error('upstream error'));
    expect(await pending).toEqual(cancelledAfterExecution); expectNoCommit();
  });
  it('checks the original target before ordinary model submission even without an external lease', async () => {
    expect(await run()).toEqual({ success: true });
    expect(mocks.generate).toHaveBeenCalledWith(expect.objectContaining({ model: 'general/video-model', seedanceDuration: 15 }), undefined, expect.any(Function));
    expect(mocks.generate.mock.calls[0]).toHaveLength(3);
    expect(mocks.store.updateNodeData).toHaveBeenCalledWith('video', expect.objectContaining({ videoUrl: 'saved.mp4', status: 'success' }));
    expect(mocks.store.recordOutputHistory).toHaveBeenCalledWith('video', expect.objectContaining({ status: 'success' }), true);
  });
  it('preserves the fourth passData argument and succeeds with a valid asynchronous lease', async () => {
    const passData = { ...data(), model: 'general/override', prompt: '新要求', seedanceDuration: 30 };
    const assertFresh = vi.fn(async () => undefined);
    expect(await run({ assertFresh }, passData)).toEqual({ success: true });
    expect(mocks.generate).toHaveBeenCalledWith(expect.objectContaining({ model: 'general/override', prompt: '新要求', seedanceDuration: 30 }), undefined, expect.any(Function));
    expect(assertFresh).toHaveBeenCalledTimes(5);
  });
  it('retains ordinary provider error reporting while its lease is still current', async () => {
    mocks.generate.mockRejectedValueOnce(new Error('模型未接受请求'));
    expect(await run({ assertFresh: vi.fn(async () => undefined) })).toEqual({ success: false, message: '模型未接受请求' });
    expect(mocks.store.updateNodeDataTransient).toHaveBeenLastCalledWith('video', { status: 'error', error: '模型未接受请求' });
    expect(mocks.store.recordOutputHistory).toHaveBeenCalledWith('video', expect.objectContaining({ status: 'error', error: '模型未接受请求' }));
  });
});

describe('ComfyUI 图片与音频交付边界', () => {
  function setup(kind: 'ai-image' | 'ai-audio') {
    mocks.store.nodes = [{ id: 'media', data: { type: kind, label: '本地工作流', prompt: '内容',
      provider: 'comfyui', model: 'comfyui/workflow', workflowId: 'wf' } }];
    mocks.image.mockReset().mockResolvedValue({ url: 'remote.png', width: 64, height: 64, comfyTaskId: 'original' });
    mocks.audio.mockReset().mockResolvedValue({ url: 'remote.wav', comfyTaskId: 'original' });
    mocks.persistAudio.mockReset().mockResolvedValue({ mediaUrl: 'saved.wav', outputUrl: 'remote.wav', persistence: 'saved', filePath: 'saved.wav' });
  }

  it.each(['ai-image', 'ai-audio'] as const)('%s 保存期间 revision 变化，拒绝回填和任务清理', async (kind) => {
    setup(kind);
    const saving = deferred<{ mediaUrl: string; sourceUrl: string; outputUrl: string; persistence: string }>();
    const persist = kind === 'ai-image' ? mocks.persist : mocks.persistAudio;
    persist.mockReturnValueOnce(saving.promise);
    const pending = executeGeneration('media');
    await vi.waitFor(() => expect(persist).toHaveBeenCalledOnce());
    mocks.guardFresh = false;
    saving.resolve({ mediaUrl: 'stale', sourceUrl: 'remote', outputUrl: 'remote', persistence: 'saved' });
    expect((await pending).success).toBe(false);
    expect(mocks.store.updateNodeData).not.toHaveBeenCalled();
    expect(mocks.completeComfy).not.toHaveBeenCalled();
    expect(mocks.pauseComfy).toHaveBeenCalledWith('media', 'original', expect.any(Function), undefined);
    expect(mocks.pauseComfy.mock.calls[0][2]()).toBe(false);
  });

  it.each(['ai-image', 'ai-audio'] as const)('%s 保存并写回之后才清理同一个原任务', async (kind) => {
    setup(kind);
    expect(await executeGeneration('media')).toEqual({ success: true });
    expect(mocks.completeComfy).toHaveBeenCalledWith('media', 'original');
    expect(mocks.store.updateNodeData.mock.invocationCallOrder[0]).toBeLessThan(mocks.completeComfy.mock.invocationCallOrder[0]);
  });

  it('音频落盘失败不能以临时地址冒充成功交付', async () => {
    setup('ai-audio');
    mocks.persistAudio.mockResolvedValueOnce({ mediaUrl: 'remote.wav', outputUrl: 'remote.wav', persistence: 'failed', persistError: 'disk full' });
    expect((await executeGeneration('media')).success).toBe(false);
    expect(mocks.store.updateNodeData).not.toHaveBeenCalled();
    expect(mocks.completeComfy).not.toHaveBeenCalled();
    expect(mocks.pauseComfy).toHaveBeenCalledWith('media', 'original', expect.any(Function), expect.objectContaining({ message: '音频已生成，但保存失败；请继续保存原结果' }));
  });

  it.each([
    new DOMException('音频提供方取消', 'AbortError'),
    new Error('请求已取消'),
    new Error('任务已被取消'),
  ])('音频弹窗沿用取消分类，%s 不写失败历史', async (reason) => {
    setup('ai-audio');
    mocks.audio.mockRejectedValueOnce(reason);

    await expect(executeGeneration('media')).resolves.toEqual(cancelled);

    expect(mocks.audio).toHaveBeenCalledOnce();
    expect(mocks.persistAudio).not.toHaveBeenCalled();
    expectNoCommit();
  });

  it.each(['ai-image', 'ai-audio'] as const)('%s 把原保存异常交给恢复层，不确认任务或重新生成', async (kind) => {
    setup(kind);
    const error = Object.assign(new Error('生成媒体未能写入项目目录：保存目录无法写入'), {
      name: 'MediaPersistenceError', failureKind: 'permission',
    });
    (kind === 'ai-image' ? mocks.persist : mocks.persistAudio).mockRejectedValueOnce(error);
    expect((await executeGeneration('media')).success).toBe(false);
    expect(mocks.pauseComfy).toHaveBeenCalledWith('media', 'original', expect.any(Function), error);
    expect(mocks.pauseComfy.mock.calls[0][2]()).toBe(true);
    expect(mocks.completeComfy).not.toHaveBeenCalled();
    expect(mocks.store.updateNodeData).not.toHaveBeenCalled();
    expect(kind === 'ai-image' ? mocks.image : mocks.audio).toHaveBeenCalledOnce();
  });
});

describe('跨媒体异步任务交付确认', () => {
  const receipt = { projectId: 'p', nodeId: 'video', taskId: 'original', attemptId: 'first' };

  it('普通项目的 ComfyUI 成片下载瞬断时自动再保存一次，只回填当前回执', async () => {
    const { MediaPersistenceError } = await import('../../src/services/fileService');
    const url = 'http://comfy.test/view?filename=movie.mp4&type=output';
    mocks.store.nodes[0].data = { ...data(), provider: 'comfyui', model: 'comfyui/workflow', workflowId: 'wf' };
    mocks.tasks = [{ ...receipt, provider: 'comfyui', taskType: 'comfyui', nodeType: 'ai-video', submitted: true,
      baseUrl: 'http://comfy.test', comfyRecoveryState: 'save_pending', comfyOutputFile: { filename: 'movie.mp4', type: 'output' } }];
    mocks.generate.mockResolvedValueOnce({ url, taskReceipt: receipt });
    mocks.persist.mockRejectedValueOnce(new MediaPersistenceError('connection reset'));
    expect(await run()).toEqual({ success: true });
    expect(mocks.persist.mock.calls.map(([source]) => source)).toEqual([url, url]);
    expect(mocks.generate).toHaveBeenCalledOnce();
    expect(mocks.store.recordOutputHistory).toHaveBeenCalledOnce();
    expect(mocks.completeMedia).toHaveBeenCalledExactlyOnceWith(receipt);
  });

  it.each(['持续断网', '磁盘已满', '回执已更换'] as const)('ComfyUI 成片%s时保留正确的任务且不循环保存', async (failure) => {
    const { MediaPersistenceError } = await import('../../src/services/fileService');
    mocks.store.nodes[0].data = { ...data(), provider: 'comfyui', model: 'comfyui/workflow', workflowId: 'wf' };
    mocks.tasks = [{ ...receipt, attemptId: failure === '回执已更换' ? 'replacement' : receipt.attemptId,
      provider: 'comfyui', taskType: 'comfyui', nodeType: 'ai-video', submitted: true, baseUrl: 'http://comfy.test',
      comfyRecoveryState: 'save_pending', comfyOutputFile: { filename: 'movie.mp4', type: 'output' } }];
    mocks.generate.mockResolvedValueOnce({ url: 'http://comfy.test/view?filename=movie.mp4', taskReceipt: receipt });
    mocks.persist.mockRejectedValue(new MediaPersistenceError(failure === '磁盘已满' ? '磁盘空间不足' : 'connection reset'));
    expect((await run()).success).toBe(false);
    expect(mocks.persist).toHaveBeenCalledTimes(failure === '持续断网' ? 2 : 1);
    expect(mocks.generate).toHaveBeenCalledOnce();
    expect(mocks.completeMedia).not.toHaveBeenCalled();
    expect(mocks.store.updateNodeData).not.toHaveBeenCalled();
  });

  it('视频保存继承原生成连接的下载描述，不写入节点或历史', async () => {
    const mediaDownloadAccess = { providerConfigId: 'relay-video', origin: 'https://relayonapi.com', auth: { type: 'bearer' as const } };
    mocks.generate.mockResolvedValueOnce({ url: 'https://relayonapi.com/video', taskReceipt: receipt, mediaDownloadAccess });
    expect(await run()).toEqual({ success: true });
    expect(mocks.persist).toHaveBeenCalledWith('https://relayonapi.com/video', 'p', 'ai-video', '复刻分段',
      { mediaDownloadAccess, signal: expect.any(AbortSignal), assertCurrent: expect.any(Function), retryVideoDownload: true });
    expect(JSON.stringify(mocks.store.updateNodeData.mock.calls)).not.toContain('mediaDownloadAccess');
    expect(JSON.stringify(mocks.store.recordOutputHistory.mock.calls)).not.toContain('mediaDownloadAccess');
  });

  it('普通视频续取前复核原画布，节点变更时不重提或投递', async () => {
    mocks.generate.mockResolvedValueOnce({ url: 'https://video.test/result.mp4', taskReceipt: receipt });
    const current = vi.fn();
    mocks.persist.mockImplementationOnce(async (_url, _id, _kind, _label, options) => {
      await options.assertCurrent();
      current();
      mocks.guardFresh = false;
      await options.assertCurrent();
      current();
    });
    expect((await run()).success).toBe(false);
    expect(current).toHaveBeenCalledOnce();
    expect(mocks.generate).toHaveBeenCalledOnce();
    expect(mocks.store.updateNodeData).not.toHaveBeenCalled();
    expect(mocks.completeMedia).not.toHaveBeenCalled();
  });

  it('保存和节点写入完成之后，才确认当次返回的任务身份', async () => {
    mocks.generate.mockResolvedValueOnce({ url: 'generated.mp4', taskReceipt: receipt });
    expect(await run()).toEqual({ success: true });
    expect(mocks.completeMedia).toHaveBeenCalledWith(receipt);
    expect(mocks.store.updateNodeData.mock.invocationCallOrder[0]).toBeLessThan(mocks.completeMedia.mock.invocationCallOrder[0]);
    expect(mocks.endOperation).toHaveBeenCalledOnce();
  });

  it('本地保存失败保留原任务，不确认或重新生成', async () => {
    mocks.generate.mockResolvedValueOnce({ url: 'generated.mp4', taskReceipt: receipt });
    mocks.persist.mockRejectedValueOnce(new Error('disk full'));
    expect((await run()).success).toBe(false);
    expect(mocks.completeMedia).not.toHaveBeenCalled();
    expect(mocks.pauseMedia).toHaveBeenCalledWith(receipt, expect.any(Error), 'delivery_pending');
    expect(mocks.generate).toHaveBeenCalledOnce();
  });

  it('保存使用当前取消信号，停止后保留原任务并释放保存控制器', async () => {
    const controller = new AbortController();
    mocks.generate.mockResolvedValueOnce({ url: 'generated.mp4', taskReceipt: receipt });
    mocks.persist.mockImplementationOnce((_url, _project, _kind, _label, options: { signal: AbortSignal }) => (
      new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }))
    ));
    const pending = run({ signal: controller.signal, assertFresh: vi.fn() });
    await vi.waitFor(() => expect(mocks.persist).toHaveBeenCalledOnce());
    const signal = mocks.persist.mock.calls[0][4].signal as AbortSignal;
    expect(signal.aborted).toBe(false);
    controller.abort();
    expect((await pending).success).toBe(false);
    expect(signal.aborted).toBe(true);
    expect(mocks.generate).toHaveBeenCalledOnce();
    expect(mocks.completeMedia).not.toHaveBeenCalled();
    expect(mocks.pauseMedia).toHaveBeenCalledWith(receipt, expect.any(Error), 'delivery_pending');
    expect(cleanupNodePolling).toHaveBeenCalledWith('video', signal);
    expect(mocks.polling.has('video')).toBe(false);
    expectNoCommit();
  });

  it('旧保存结束不能回填或清除替代它的新查询控制器', async () => {
    const saving = deferred<{ mediaUrl: string; sourceUrl: string }>();
    mocks.generate.mockResolvedValueOnce({ url: 'generated.mp4', taskReceipt: receipt });
    mocks.persist.mockReturnValueOnce(saving.promise);
    const pending = run();
    await vi.waitFor(() => expect(mocks.persist).toHaveBeenCalledOnce());
    const oldSignal = mocks.persist.mock.calls[0][4].signal as AbortSignal;
    const replacement = registerNodePolling('video');
    expect(oldSignal.aborted).toBe(true);
    saving.resolve({ mediaUrl: 'saved.mp4', sourceUrl: 'generated.mp4' });
    expect((await pending).success).toBe(false);
    expect(cleanupNodePolling).toHaveBeenCalledWith('video', oldSignal);
    expect(mocks.polling.get('video')?.signal).toBe(replacement);
    expect(replacement.aborted).toBe(false);
    expect(mocks.completeMedia).not.toHaveBeenCalled();
    expectNoCommit();
  });

  it('保存期间目标已变化，旧回调只暂停原receipt，不确认新任务', async () => {
    const saving = deferred<{ mediaUrl: string; sourceUrl: string }>();
    mocks.generate.mockResolvedValueOnce({ url: 'generated.mp4', taskReceipt: receipt });
    mocks.persist.mockReturnValueOnce(saving.promise);
    const pending = run();
    await vi.waitFor(() => expect(mocks.persist).toHaveBeenCalledOnce());
    mocks.guardFresh = false;
    saving.resolve({ mediaUrl: 'saved.mp4', sourceUrl: 'generated.mp4' });
    expect((await pending).success).toBe(false);
    expect(mocks.completeMedia).not.toHaveBeenCalled();
    expect(mocks.pauseMedia).toHaveBeenCalledWith(receipt, undefined, 'canvas_changed');
  });
});

describe('宿主租约覆盖所有节点生成分支', () => {
  const branches = [
    { name: '批量图片', type: 'ai-image', provider: 'comfyui', workflowId: 'wf', batchCount: 2, spy: mocks.imageBatch, signalIndex: 2 },
    { name: '全景图', type: 'ai-panorama', provider: 'comfyui', workflowId: 'wf', spy: mocks.image, signalIndex: 1 },
    { name: '音频', type: 'ai-audio', provider: 'comfyui', workflowId: 'wf', spy: mocks.audio, signalIndex: 1 },
    { name: '文本', type: 'ai-text', provider: 'general', spy: mocks.text },
    { name: '分镜', type: 'ai-shotlist', provider: 'general', spy: mocks.shotlist, signalIndex: 4 },
    { name: '导演预演', type: 'ai-director', provider: 'general', spy: mocks.director },
  ] as const;

  it.each(branches)('$name 请求继承外部信号，取消后不写结果或失败历史', async (branch) => {
    const controller = new AbortController();
    const response = deferred<never>();
    branch.spy.mockReset().mockReturnValueOnce(response.promise);
    mocks.store.nodes = [{ id: 'video', data: { ...data(), type: branch.type, provider: branch.provider,
      ...('workflowId' in branch ? { workflowId: branch.workflowId } : {}),
      ...('batchCount' in branch ? { batchCount: branch.batchCount } : {}),
      ...(branch.type === 'ai-director' ? { directorRuntimeKind: 'ai-threejs' } : {}),
    } }];
    const pending = run({ signal: controller.signal, assertFresh: vi.fn() });
    await vi.waitFor(() => expect(branch.spy).toHaveBeenCalledOnce());
    const args = branch.spy.mock.calls[0];
    expect('signalIndex' in branch ? args[branch.signalIndex] : args[0].signal).toBe(controller.signal);
    controller.abort();
    response.reject(new DOMException('Provider cancelled', 'AbortError'));
    expect((await pending).success).toBe(false);
    expectNoCommit();
    expect(mocks.persist).not.toHaveBeenCalled();
    expect(mocks.persistAudio).not.toHaveBeenCalled();
  });

  it('音频保存继承生成租约，取消保存后不确认或覆盖原任务', async () => {
    const controller = new AbortController();
    const receipt = { projectId: 'p', nodeId: 'video', taskId: 'audio-original', attemptId: 'first' };
    mocks.store.nodes = [{ id: 'video', data: { ...data(), type: 'ai-audio', provider: 'comfyui', workflowId: 'wf' } }];
    mocks.audio.mockReset().mockResolvedValue({ url: 'remote.wav', taskReceipt: receipt });
    mocks.persistAudio.mockReset().mockImplementationOnce((_result, _projectId, _label, signal?: AbortSignal) => (
      new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true }))
    ));
    const pending = run({ signal: controller.signal, assertFresh: vi.fn() });
    await vi.waitFor(() => expect(mocks.persistAudio).toHaveBeenCalledOnce());
    const signal = mocks.persistAudio.mock.calls[0][3] as AbortSignal;
    expect(signal).toBeInstanceOf(AbortSignal);
    controller.abort();
    expect((await pending).success).toBe(false);
    expect(signal.aborted).toBe(true);
    expect(mocks.audio).toHaveBeenCalledOnce();
    expect(mocks.completeMedia).not.toHaveBeenCalled();
    expect(mocks.pauseMedia).toHaveBeenCalledWith(receipt, expect.any(Error), 'delivery_pending');
    expectNoCommit();
  });

  it.each(['signal', 'input'] as const)('%s 撤销本轮租约后收回 loading，保留原回执', async (reason) => {
    const controller = new AbortController();
    const response = deferred<{ url: string; taskReceipt: { projectId: string; nodeId: string; taskId: string; attemptId: string } }>();
    const receipt = { projectId: 'p', nodeId: 'video', taskId: 'original', attemptId: 'first' };
    mocks.store.nodes[0].data.prompt = '@refmod 原输入';
    const originalPrompt = mocks.store.nodes[0].data.prompt;
    mocks.store.updateNodeDataTransient.mockImplementation((nodeId: string, patch: Partial<BaseNodeData>) => {
      mocks.store.nodes = mocks.store.nodes.map((node) => node.id === nodeId ? { ...node, data: { ...node.data, ...patch } } : node);
    });
    mocks.generate.mockReturnValueOnce(response.promise);
    const pending = run({ signal: controller.signal, assertFresh: () => {
      if (mocks.store.nodes[0].data.prompt !== originalPrompt) throw new Error('生成输入已变化');
    } });
    await vi.waitFor(() => expect(mocks.generate).toHaveBeenCalledOnce());
    expect(mocks.store.nodes[0].data.status).toBe('loading');
    mocks.guardFresh = false;
    if (reason === 'signal') controller.abort();
    else mocks.store.updateNodeDataTransient('video', { prompt: '用户的新输入' });
    response.resolve({ url: 'remote.mp4', taskReceipt: receipt });
    expect((await pending).success).toBe(false);
    expect(mocks.store.nodes[0].data.status).toBe('idle');
    expect(mocks.pauseMedia).toHaveBeenCalledWith(receipt, expect.any(Error), 'delivery_pending');
    expect(mocks.completeMedia).not.toHaveBeenCalled();
    expect(mocks.persist).not.toHaveBeenCalled();
    expectNoCommit();
  });

  it.each([
    { type: 'ai-text', edit: { output: '手工补写' }, failed: false },
    { type: 'source-text', edit: { output: '手工补写' }, failed: true },
    { type: 'ai-markdown', edit: { prompt: '下一稿提示词' }, failed: false },
  ] as const)('$type 请求晚于手工补写时保留编辑，结束本轮 loading 且不写历史', async ({ type, edit, failed }) => {
    const response = deferred<string>();
    mocks.store.nodes = [{ id: 'video', data: { ...data(), type, output: '初稿' } }];
    mocks.store.updateNodeDataTransient.mockImplementation((nodeId: string, patch: Partial<BaseNodeData>) => {
      mocks.store.nodes = mocks.store.nodes.map((node) => node.id === nodeId ? { ...node, data: { ...node.data, ...patch } } : node);
    });
    mocks.text.mockReset().mockReturnValueOnce(response.promise);
    const pending = run();
    await vi.waitFor(() => expect(mocks.text).toHaveBeenCalledOnce());
    mocks.store.updateNodeDataTransient('video', edit);
    if (failed) response.reject(new Error('过期错误'));
    else response.resolve('过期回复');
    expect((await pending).success).toBe(false);
    expect(mocks.store.nodes[0].data).toMatchObject({ type, output: '初稿', ...edit, status: 'idle', error: undefined });
    expectNoCommit();
  });

  it('文本请求取消也结束本轮 loading，不写失败历史', async () => {
    const controller = new AbortController();
    const response = deferred<string>();
    mocks.store.nodes = [{ id: 'video', data: { ...data(), type: 'ai-text' } }];
    mocks.store.updateNodeDataTransient.mockImplementation((nodeId: string, patch: Partial<BaseNodeData>) => {
      mocks.store.nodes = mocks.store.nodes.map((node) => node.id === nodeId ? { ...node, data: { ...node.data, ...patch } } : node);
    });
    mocks.text.mockReset().mockReturnValueOnce(response.promise);
    const pending = run({ signal: controller.signal, assertFresh: vi.fn() });
    await vi.waitFor(() => expect(mocks.text).toHaveBeenCalledOnce());
    controller.abort();
    response.reject(new DOMException('Provider cancelled', 'AbortError'));
    expect((await pending).success).toBe(false);
    expect(mocks.store.nodes[0].data.status).toBe('idle');
    expectNoCommit();
  });

  it('旧请求取消期间同项目拒绝重发，收尾不清掉另一项目同名节点拥有的 loading', async () => {
    const controller = new AbortController();
    const oldResponse = deferred<{ url: string }>();
    const newResponse = deferred<{ url: string }>();
    let oldOwnsNode = true;
    const oldOwner = Object.assign(vi.fn(), { isCurrent: () => oldOwnsNode });
    const newOwner = Object.assign(vi.fn(), { isCurrent: () => true });
    mocks.registerOperation.mockReset().mockReturnValueOnce(oldOwner).mockImplementationOnce(() => {
      oldOwnsNode = false;
      return newOwner;
    });
    mocks.store.updateNodeDataTransient.mockImplementation((nodeId: string, patch: Partial<BaseNodeData>) => {
      mocks.store.nodes = mocks.store.nodes.map((node) => node.id === nodeId ? { ...node, data: { ...node.data, ...patch } } : node);
    });
    mocks.generate.mockReturnValueOnce(oldResponse.promise).mockReturnValueOnce(newResponse.promise);
    const oldPending = run({ signal: controller.signal, assertFresh: vi.fn() });
    await vi.waitFor(() => expect(mocks.generate).toHaveBeenCalledTimes(1));
    controller.abort();
    expect(await run({ signal: new AbortController().signal, assertFresh: vi.fn() }))
      .toMatchObject({ success: false, message: expect.stringContaining('已有活动调用') });
    expect(mocks.generate).toHaveBeenCalledOnce();
    mocks.store.currentProjectId = 'second-project';
    const newPending = run({ signal: new AbortController().signal, assertFresh: vi.fn() });
    await vi.waitFor(() => expect(mocks.generate).toHaveBeenCalledTimes(2));
    mocks.store.updateNodeDataTransient.mockClear();
    oldResponse.resolve({ url: 'old.mp4' });
    expect((await oldPending).success).toBe(false);
    expect(mocks.store.nodes[0].data.status).toBe('loading');
    expect(mocks.store.updateNodeDataTransient).not.toHaveBeenCalled();
    expect(oldOwner).toHaveBeenCalledOnce();
    expect(newOwner).not.toHaveBeenCalled();
    newResponse.resolve({ url: 'new.mp4' });
    expect((await newPending).success).toBe(true);
    expect(newOwner).toHaveBeenCalledOnce();
  });
});
