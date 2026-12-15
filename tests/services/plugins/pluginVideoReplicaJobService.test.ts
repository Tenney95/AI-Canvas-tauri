/** 插件按段准备素材和待生成节点，视频只能由用户在画布上手动提交。 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PluginInvocationResources, PluginModelSummary, PluginNodeHostEffect, PluginVideoReplicaJobSummary, PluginVideoReplicaStart } from '../../../src/types/plugin';
import type { Edge, Node } from '@xyflow/react';
import type { BaseNodeData, WorkflowDefinition, WorkflowIONode } from '../../../src/types';
import type { MediaReference, VideoModelCapability } from '../../../src/types/aiTypes';
import type { ResolvedMediaModel } from '../../../src/types/media';
import { VLM_MAX_IMAGES } from '../../../src/services/ai/imageUtils';
import { createH3QuickAdaptTemplate } from '../../../src/services/ai/h3ModelCapabilities';

const mocks = vi.hoisted(() => ({
  state: {} as Record<string, unknown>, revision: 1, duration: 60, hasAudio: true,
  sourceDigest: 'source-content', referenceDigest: 'reference-content',
  fileDigests: new Map<string, string>(),
  sourcePath: 'G:/project/source.mp4', catalog: [] as PluginModelSummary[],
  capability: undefined as VideoModelCapability | undefined, model: {} as ResolvedMediaModel,
  subscribers: new Set<() => void>(), saved: [] as PluginVideoReplicaJobSummary[],
  generate: vi.fn(), normalize: vi.fn(), materials: vi.fn(), effect: vi.fn(),
  extract: vi.fn(), transcribe: vi.fn(), speech: vi.fn(), download: vi.fn(),
  depthSupported: vi.fn(), inspectDepth: vi.fn(), promptDepth: vi.fn(), extractDepth: vi.fn(),
  createEditor: vi.fn(), updateEditor: vi.fn(), export: vi.fn(), exportStatus: vi.fn(), cancelExport: vi.fn(),
  probeGenerated: vi.fn(), fingerprint: vi.fn(), probeSource: vi.fn(),
  promptMedia: vi.fn(), promptReferences: vi.fn(), extractIO: vi.fn(), mediaInputs: vi.fn(), save: vi.fn(),
}));
vi.mock('../../../src/store/useAppStore', () => ({ useAppStore: { getState: () => mocks.state,
  subscribe: (fn: () => void) => { mocks.subscribers.add(fn); return () => mocks.subscribers.delete(fn); } } }));
vi.mock('../../../src/services/plugins/pluginModelCatalog', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../src/services/plugins/pluginModelCatalog')>(),
  buildPluginModelCatalog: () => mocks.catalog,
}));
vi.mock('../../../src/services/ai/videoModelCapabilityResolver', () => ({ resolveVideoModelCapability: () => mocks.capability }));
vi.mock('../../../src/services/ai/generationRuntime', () => ({ resolveMediaModel: () => mocks.model }));
vi.mock('../../../src/services/comfyUIWindowService', () => ({ extractComfyUIIONodes: mocks.extractIO }));
vi.mock('../../../src/services/fs/assetImageMetadata', () => ({ fingerprintAssetImage: mocks.fingerprint }));
vi.mock('../../../src/services/ai/promptResolver', () => ({
  resolvePromptToChatContent: async (text: string) => ({ content: text, textContent: text }),
  resolvePromptWithMediaRefs: mocks.promptMedia,
}));
vi.mock('../../../src/services/plugins/pluginPromptReferenceService', () => ({
  rewritePluginPromptReferences: async (text: string) => text.replace('@{plugin-ref-opaque:角色}', '@{character:角色}'),
  resolvePluginPromptReferencesForModel: mocks.promptReferences,
}));
vi.mock('../../../src/services/canvasDerivationGuard', () => ({
  registerCanvasDerivation: () => ({ baseRevision: mocks.revision }), completeCanvasDerivation: vi.fn(),
  isCanvasDerivationFresh: (guard: { baseRevision: number }) => guard.baseRevision === mocks.revision,
}));
vi.mock('../../../src/services/plugins/pluginResourceService', () => ({
  mintPluginInvocationResources: async () => resources(), clearPluginInvocationResources: vi.fn(),
  resolvePluginResourceHostUrl: async () => 'asset://source.mp4',
  resolvePluginMediaWorkspaceInputs: mocks.mediaInputs,
}));
vi.mock('../../../src/services/plugins/pluginRuntime', () => ({ executeNodePluginTool: mocks.materials, executePluginUiHostEffect: mocks.effect }));
vi.mock('../../../src/services/plugins/pluginVideoReplicaAudioService', () => ({
  extractReplicaSegmentAudio: mocks.extract, transcribeReplicaSegmentAudio: mocks.transcribe,
  inspectReplicaSpeechModels: mocks.speech, prepareReplicaSpeechModels: mocks.download,
}));
vi.mock('../../../src/services/videoDepthService', () => ({
  isNativeVideoDepthSupported: mocks.depthSupported, inspectNativeVideoDepthModel: mocks.inspectDepth,
  extractVideoDepth: mocks.extractDepth,
}));
vi.mock('../../../src/services/plugins/pluginVideoReplicaDepthPrompt', () => ({ requestReplicaDepthModel: mocks.promptDepth }));
vi.mock('../../../src/services/videoEditorMediaService', () => ({
  createVideoInput: async () => ({ getPrimaryAudioTrack: async () => mocks.hasAudio ? {} : null, dispose: vi.fn() }),
  probeVideoSource: mocks.probeSource,
}));
vi.mock('../../../src/services/videoEditorInspectionService', () => ({ probeControlledNode: mocks.probeGenerated }));
vi.mock('../../../src/services/videoEditorControlService', () => ({ createControlledEditor: mocks.createEditor, updateControlledEditor: mocks.updateEditor }));
vi.mock('../../../src/services/videoEditorExportService', () => ({
  startControlledExport: mocks.export, getControlledExport: mocks.exportStatus, cancelControlledExport: mocks.cancelExport,
}));
vi.mock('../../../src/services/plugins/pluginVideoReplicaJobRepository', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../src/services/plugins/pluginVideoReplicaJobRepository')>(),
  readPluginVideoReplicaJobs: async () => structuredClone(mocks.saved),
  savePluginVideoReplicaJob: async (job: PluginVideoReplicaJobSummary) => {
    const copy = structuredClone(job);
    await mocks.save(copy);
    const index = mocks.saved.findIndex((item) => item.jobId === job.jobId);
    if (index < 0) mocks.saved.push(copy); else mocks.saved[index] = copy;
  },
}));

function resources(): PluginInvocationResources { return { self: [{ resourceId: 'source', origin: 'node-self', access: 'read',
  displayName: 'source.mp4', mediaType: 'video/mp4', size: 100, source: { nodeId: 'source' } }], incoming: [], inputs: {}, package: [], derived: [] }; }
const identity = { projectId: 'project', pluginId: 'replica', nodeId: 'source', sourceDigest: 'a'.repeat(64), revisionDigest: 'b'.repeat(64) };
const request: PluginVideoReplicaStart = { type: 'video.replicaJob.start', resourceId: 'source', modelId: 'general/video',
  analysisModelId: 'general/vision', character: '@{plugin-ref-opaque:角色}', controls: ['depth'], audioMode: 'original', transcribe: true };

function hostEffectResult(effect: PluginNodeHostEffect) {
  if (effect.type === 'video.detectShots') return { ok: true, value: { shots: [{ inPoint: effect.start, outPoint: effect.end }] } };
  if (effect.type === 'model.generate') return { ok: true, value: { text: '按时间顺序行走，摄影机推进。' } };
  if (effect.type === 'video.extractFrames') return { ok: true, value: {
    frames: (effect.samples ?? []).map((sample) => ({ resourceId: `frame-${sample.key}` })),
    contactSheetResourceId: 'frame-contact-sheet',
  } };
  throw new Error(`Unexpected host effect: ${effect.type}`);
}

function paidAnalysisCalls() {
  return mocks.effect.mock.calls.filter(([input]) => (input as { effect: PluginNodeHostEffect }).effect.type === 'model.generate');
}

function replacement(reference: MediaReference = { kind: 'image', origin: 'prompt', role: 'reference',
  url: 'asset://replacement.png', filePath: 'G:/project/replacement.png', sourceNodeId: 'character' }) {
  mocks.promptMedia.mockResolvedValue({ references: [reference], prompt: '替换角色', imageUrls: [], videoUrls: [], audioUrls: [] });
  mocks.promptReferences.mockResolvedValue({ prompt: '替换角色：图片1中的角色', imageUrls: reference.kind === 'image' ? [reference.url] : [] });
}

function configureComfy(classType = 'VHS_LoadVideo', withStoredIO = true) {
  const ioNodes: WorkflowIONode[] = [{ nodeId: 'load-video', type: 'video', title: '参考视频' }];
  const workflow: WorkflowDefinition = { id: 'workflow', name: '视频工作流', category: 'ai-video', fileName: 'workflow.json', createdAt: 1,
    fileContent: JSON.stringify({ 'load-video': { class_type: classType, inputs: { video: 'reference.mp4' } } }),
    ...(withStoredIO ? { ioNodes } : {}) };
  mocks.state.workflows = [workflow];
  mocks.catalog.push({ id: 'comfyui/workflow', provider: 'comfyui', category: 'video', name: '视频工作流' });
  mocks.capability = undefined;
  mocks.model = { configId: 'comfyui/workflow', provider: 'comfyui', requestModel: 'comfyui/workflow', workflowId: 'workflow' };
  mocks.extractIO.mockReturnValue(ioNodes);
  return workflow;
}

function append(nodes: Node<BaseNodeData>[], edges: Edge[] = []) {
  (mocks.state.nodes as Node<BaseNodeData>[]).push(...nodes);
  (mocks.state.edges as Edge[]).push(...edges); mocks.revision++;
  for (const listener of mocks.subscribers) listener();
}

function segmentNodes() {
  return (mocks.state.nodes as Node<BaseNodeData>[]).filter((node) => node.data.type === 'ai-video');
}

function afterFirstSegment(action: (summary: PluginVideoReplicaJobSummary) => void | Promise<void>) {
  let fired = false;
  mocks.save.mockImplementation(async (summary: PluginVideoReplicaJobSummary) => {
    if (fired || summary.status !== 'preparing' || summary.completedSegments !== 1) return;
    fired = true;
    await action(summary);
  });
}

function context(jobIdentity = identity) {
  const permissions = ['node.read', 'node.write', 'models.read', 'models.invoke', 'files.connected.read', 'files.output.create', 'prompt.references.read'] as const;
  return { ...jobIdentity, resources: resources(), tool: { pluginId: jobIdentity.pluginId, runtime: 'python', permissions,
    tool: { id: 'replicate', title: '复刻', resourceAccess: { self: true }, pythonExecution: { mediaWorkspace: true } } },
  resourceReadContext: { ...jobIdentity, invocationId: 'ui-invocation', baseRevision: mocks.revision, permissions, state: mocks.state } } as never;
}

beforeEach(() => {
  vi.resetModules(); vi.clearAllMocks(); mocks.saved = []; mocks.subscribers.clear();
  mocks.revision = 1; mocks.duration = 60; mocks.hasAudio = true; mocks.sourceDigest = 'source-content';
  mocks.referenceDigest = 'reference-content'; mocks.sourcePath = 'G:/project/source.mp4';
  mocks.fileDigests = new Map();
  mocks.catalog = [
    { id: 'general/video', provider: 'general', category: 'video', name: '30秒模型' },
    { id: 'general/vision', provider: 'general', category: 'text', name: '视觉', inputModalities: ['image', 'text'] },
  ];
  mocks.capability = { operations: ['video-to-video', 'image-to-video', 'text-to-video'], maxDuration: 30, minDuration: 2,
    maxVideoReferences: 8, maxAudioReferences: 8, maxImageReferences: 4 };
  mocks.model = { configId: 'general/video', provider: 'general', requestModel: 'general/video' };
  mocks.state = { currentProjectId: 'project', getCurrentRevision: () => mocks.revision,
    config: { providers: { relay: { baseUrl: 'https://model.invalid' } }, generalModels: [
      { id: 'video', providerConfigId: 'relay' }, { id: 'vision', providerConfigId: 'relay' },
    ] }, workflows: [], dramaAssets: {}, globalCharacters: [], projects: [], edges: [],
    installedPlugins: [{ ...identity, id: 'replica', enabled: true, manifest: { apiVersion: 2, runtime: 'python',
      requiredCapabilities: ['video.replicaPipeline'], permissions: ['node.read', 'node.write', 'models.read', 'models.invoke', 'files.connected.read', 'files.output.create', 'prompt.references.read'] } }],
    nodes: [{ id: 'source', type: 'source-video', position: { x: 100, y: 200 }, data: { type: 'source-video', videoUrl: 'asset://source.mp4', filePath: 'G:/project/source.mp4' } },
      { id: 'character', type: 'ai-text', position: { x: 0, y: 0 }, data: { type: 'ai-text', output: '角色设定' } }],
    addNodesWithEdges: append, showToast: vi.fn(), startVideoBatch: mocks.generate,
    normalizeNativeMediaGenerationInputs: mocks.normalize,
  };
  mocks.fingerprint.mockImplementation(async (path: string) => ({ digest: path === mocks.sourcePath ? mocks.sourceDigest
    : path.startsWith('G:/project/replacement.') ? mocks.referenceDigest : mocks.fileDigests.get(path) ?? `original-content:${path}`, bytes: 100 }));
  mocks.promptMedia.mockResolvedValue({ references: [], prompt: '', imageUrls: [], videoUrls: [], audioUrls: [] });
  mocks.promptReferences.mockResolvedValue({ prompt: '替换角色：角色', imageUrls: [] });
  mocks.extractIO.mockReturnValue([]); mocks.mediaInputs.mockImplementation(async () => [{ resourceId: 'source', path: mocks.sourcePath }]);
  mocks.save.mockResolvedValue(undefined);
  mocks.probeSource.mockImplementation(async () => ({ duration: mocks.duration, width: 1280, height: 720, decodable: true }));
  mocks.speech.mockResolvedValue({ ready: true }); mocks.download.mockResolvedValue(undefined);
  mocks.extract.mockImplementation(async ({ start, end, referenceDuration }: { start: number; end: number; referenceDuration?: number }) => ({
    filePath: `G:/project/audio-${start}-${end}-${referenceDuration ?? end - start}.wav`, fileName: 'audio.wav',
    assetUrl: `asset://audio-${start}-${end}.wav`, duration: end - start,
  })); mocks.transcribe.mockResolvedValue('保留这段对白');
  mocks.effect.mockImplementation(async ({ effect }: { effect: PluginNodeHostEffect }) => hostEffectResult(effect));
  mocks.materials.mockImplementation(async (_tool, _source, parameters: { controls: string[]; shots: Array<{ key: string; frameResourceId?: string }> }, _lease,
    hostTask: { nativeDepth?: { keys: string[] }; materialLayout?: { position: { x: number; y: number }; nodeWidth: number; nodeHeight: number; gap: number } }) => {
    const layout = hostTask.materialLayout;
    const parentId = (mocks.state.nodes as Node<BaseNodeData>[]).find((node) => node.id === 'source')?.parentId;
    const controls = hostTask.nativeDepth ? ['depth', ...parameters.controls] : parameters.controls;
    const nodes: Node<BaseNodeData>[] = parameters.shots.flatMap((shot) => controls.map((control) => ({
      id: `${shot.key}-${control}`, type: 'source-video', position: { x: 0, y: 0 }, ...(parentId ? { parentId } : {}),
      data: { type: 'source-video', label: shot.key, filePath: `G:/project/${shot.key}-${control}.mp4`, videoUrl: `asset://${shot.key}-${control}.mp4` } } as Node<BaseNodeData>)));
    for (const [index, node] of nodes.entries()) if (layout) {
      node.position = { x: layout.position.x, y: layout.position.y + index * (layout.nodeHeight + layout.gap) };
      Object.assign(node.data, { nodeWidth: layout.nodeWidth, nodeHeight: layout.nodeHeight });
    }
    if (parameters.shots.some((shot) => shot.frameResourceId)) nodes.push({ id: `${parameters.shots[0].key}-frame`, type: 'source-image',
      position: { x: 0, y: 0 }, data: { type: 'source-image', label: '首帧', filePath: `G:/project/${parameters.shots[0].key}-frame.jpg`,
        imageUrl: 'asset://analysis-frame.jpg', status: 'success' } });
    append(nodes); return { nodes, edges: [], nodeIdsByKey: {} };
  });
});

// 所有分支都禁止自动提交，包含启动失败、取消、部分准备及旧任务恢复。
afterEach(() => {
  expect(mocks.generate).not.toHaveBeenCalled();
  expect(mocks.normalize).not.toHaveBeenCalled();
  expect(mocks.probeGenerated).not.toHaveBeenCalled();
  expect(mocks.createEditor).not.toHaveBeenCalled();
  expect(mocks.updateEditor).not.toHaveBeenCalled();
  expect(mocks.export).not.toHaveBeenCalled();
  expect(mocks.exportStatus).not.toHaveBeenCalled();
  expect(mocks.cancelExport).not.toHaveBeenCalled();
  for (const [input] of paidAnalysisCalls()) expect(input.effect.modelId).toBe(request.analysisModelId);
  for (const [summary] of mocks.save.mock.calls) {
    expect(['generating', 'composing']).not.toContain(summary.status);
    expect(summary.outputNodeId).toBeUndefined();
  }
});

async function start(overrides: Partial<PluginVideoReplicaStart> = {}, jobIdentity = identity) {
  const service = await import('../../../src/services/plugins/pluginVideoReplicaJobService');
  const result = await service.startPluginVideoReplicaJob(context(jobIdentity), { ...request, ...overrides });
  if (!('jobId' in result)) return { service, result };
  await vi.waitFor(() => expect(mocks.saved.at(-1)?.status).toMatch(/succeeded|failed|cancelled|unknown/));
  return { service, result, final: await service.getPluginVideoReplicaJob(jobIdentity, result.jobId) };
}

it('prepares all fourteen manual segments in order, with original sound references and no finished video', async () => {
  const { final } = await start({ cuts: Array.from({ length: 13 }, (_, i) => (i + 1) * 4) });
  const videos = segmentNodes();
  expect(final).toMatchObject({ status: 'succeeded', totalSegments: 14, completedSegments: 14, progress: 1 });
  expect(final?.outputNodeId).toBeUndefined();
  expect(final?.segmentNodeIds).toEqual(videos.map((node) => node.id));
  expect(new Set(final?.segmentNodeIds).size).toBe(14);
  expect(videos.map((node) => node.data.seedanceDuration)).toEqual([...Array(13).fill(4), 8]);
  expect(videos.at(-1)?.data.prompt).toContain('52.000–60.000');
  for (const [index, node] of videos.entries()) {
    expect(node.data).toMatchObject({ status: 'idle', generateAudio: false, label: `复刻第 ${index + 1}/14 段` });
    expect(node.data.videoUrl).toBeUndefined();
    expect(node.data.output).toBeUndefined();
    expect(node.data.prompt).toContain('保留这段对白');
  }
  expect(mocks.materials).toHaveBeenCalledTimes(14);
  expect(mocks.materials.mock.calls.every((call) => call[4].materialsOnly === true)).toBe(true);
  expect(JSON.stringify(mocks.materials.mock.calls)).not.toContain('plugin-ref-opaque');
  expect((mocks.state.nodes as Node<BaseNodeData>[]).filter((node) => node.data.type === 'ai-video')[0].data.prompt).toContain('@{character:角色}');
  expect(JSON.stringify(final)).not.toContain('G:/');
});

it('opens interrupted prepare-only checkpoints without resubmitting and permits an explicit new task', async () => {
  const { final } = await start();
  expect(final?.status).toBe('succeeded');
  const checkpoints = mocks.save.mock.calls.map(([item]) => item as PluginVideoReplicaJobSummary)
    .filter((item) => item.status === 'preparing');
  expect(checkpoints.map((item) => item.completedSegments)).toEqual([0, 1, 1]);
  const priorNodes = segmentNodes().map((node) => node.id);
  const observedCalls = () => [mocks.save, mocks.effect, mocks.materials].map((mock) => mock.mock.calls.length);
  const before = observedCalls();
  vi.resetModules();
  const service = await import('../../../src/services/plugins/pluginVideoReplicaJobService');
  for (const checkpoint of checkpoints) {
    mocks.saved = [checkpoint];
    const restored = await service.findPluginVideoReplicaJob(identity);
    expect(restored).toMatchObject({ status: 'cancelled', segmentNodeIds: checkpoint.segmentNodeIds });
    expect(await service.getPluginVideoReplicaJob(identity, checkpoint.jobId)).toEqual(restored);
  }
  expect(observedCalls()).toEqual(before);
  expect(segmentNodes().map((node) => node.id)).toEqual(priorNodes);
  const fresh = await start();
  expect(fresh.final?.status).toBe('succeeded');
  expect(fresh.final?.jobId).not.toBe(final?.jobId);
  expect(segmentNodes().map((node) => node.id)).toEqual(expect.arrayContaining(priorNodes));
});

it.each(['queued', 'preparing', 'generating', 'composing', 'unknown', 'paused'] as const)(
  'retains an interrupted %s legacy job for review without automatically preparing new segments', async (status) => {
    mocks.saved.push({ ...identity, jobId: 'legacy-job', modelId: request.modelId, status, stage: '旧版复刻任务',
      totalSegments: 2, completedSegments: 1, segmentNodeIds: ['existing-segment'], progress: 0.5, createdAt: 1, updatedAt: 1 });
    const service = await import('../../../src/services/plugins/pluginVideoReplicaJobService');
    expect(await service.findPluginVideoReplicaJob(identity)).toMatchObject({
      status: status === 'generating' || status === 'unknown' ? 'unknown' : 'paused', segmentNodeIds: ['existing-segment'],
    });
    await expect(service.startPluginVideoReplicaJob(context(), request)).rejects.toThrow('核对');
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.effect).not.toHaveBeenCalled();
    expect(mocks.materials).not.toHaveBeenCalled();
    expect(segmentNodes()).toHaveLength(0);
  },
);

it('prepares a 27.367s portrait clip as two idle H3 nodes with independent analysis, audio and controls', async () => {
  mocks.duration = 27.367;
  mocks.probeSource.mockResolvedValue({ duration: mocks.duration, width: 720, height: 1280, decodable: true });
  mocks.capability = createH3QuickAdaptTemplate('h3-standard', 'minimax').capability;
  const marker = '第二段独立镜头描述';
  mocks.effect.mockImplementation(async ({ effect }: { effect: PluginNodeHostEffect }) =>
    effect.type === 'model.generate' && paidAnalysisCalls().length === 2
      ? { ok: true, value: { text: marker } } : hostEffectResult(effect));
  const { final } = await start({ resolution: '768P' });
  expect(final).toMatchObject({ status: 'succeeded', completedSegments: 2, totalSegments: 2, progress: 1 });
  expect(final?.outputNodeId).toBeUndefined();
  const fullProgress = mocks.save.mock.calls.filter(([summary]) => summary.progress === 1);
  expect(fullProgress.map(([summary]) => summary.status)).toEqual(['succeeded']);
  expect(mocks.save.mock.calls.map(([summary]) => summary)).toContainEqual(expect.objectContaining({
    status: 'preparing', completedSegments: 1, segmentNodeIds: [final!.segmentNodeIds[0]], progress: 0.5,
  }));
  expect(mocks.materials).toHaveBeenCalledTimes(2);
  expect(paidAnalysisCalls()).toHaveLength(2);
  const nodes = mocks.state.nodes as Node<BaseNodeData>[];
  const videos = nodes.filter((node) => node.type === 'ai-video');
  expect(final?.segmentNodeIds).toEqual(videos.map((node) => node.id));
  expect(videos).toHaveLength(2);
  expect(videos.map((node) => node.data.seedanceDuration)).toEqual([15, 13]);
  for (const [index, video] of videos.entries()) {
    expect(video.data).toMatchObject({ status: 'idle', label: `复刻第 ${index + 1}/2 段`, seedanceRatio: '9:16',
      nodeWidth: 300, nodeHeight: 533, seedanceResolution: '768P', provider: 'general', model: request.modelId });
    expect(video.data.videoUrl).toBeUndefined();
  }
  expect(videos[0].data.prompt).toContain('0.000–15.000');
  expect(videos[0].data.prompt).not.toContain(marker);
  const second = videos[1];
  for (const text of ['15.000–27.367', '@{character:角色}', '保留这段对白', marker]) expect(second.data.prompt).toContain(text);
  const inputs = (mocks.state.edges as Edge[]).filter((edge) => edge.target === second.id)
    .map((edge) => nodes.find((node) => node.id === edge.source)?.data);
  expect(inputs.map((data) => data?.type)).toEqual(['source-video', 'source-audio']);
  expect(inputs[0]?.label).toContain('segment-2');
  expect(inputs[1]?.label).toContain('第 2 段');
});

it.each([
  { width: 1920, height: 1080, aspectRatio: undefined, expected: '16:9', nodeHeight: 169 },
  { width: 1024, height: 1024, aspectRatio: undefined, expected: '1:1', nodeHeight: 300 },
  { width: 720, height: 1280, aspectRatio: '16:9', expected: '16:9', nodeHeight: 169 },
  { width: 1280, height: 720, aspectRatio: '9:16', expected: '9:16', nodeHeight: 533 },
])('matches source $width×$height or manual $aspectRatio when preparing each node', async ({ width, height, aspectRatio, expected, nodeHeight }) => {
  mocks.probeSource.mockResolvedValue({ duration: 27.367, width, height, decodable: true });
  mocks.capability = { ...mocks.capability, ratios: ['16:9', '9:16', '1:1'], defaultRatio: '1:1' };
  const { final } = await start({ aspectRatio, maxSegmentSeconds: 15 });
  expect(final).toMatchObject({ status: 'succeeded', completedSegments: 2 });
  expect(segmentNodes()).toHaveLength(2);
  for (const node of segmentNodes()) {
    expect(node.data).toMatchObject({ seedanceRatio: expected, nodeWidth: 300, nodeHeight, status: 'idle' });
  }
});

it('matches a non-reduced ratio declared only for reference videos', async () => {
  mocks.probeSource.mockResolvedValue({ duration: 10, width: 2520, height: 1080, decodable: true });
  mocks.capability = { ...mocks.capability, inputModeCapabilities: { reference: { ratios: ['21:9'] } } };
  const { final } = await start();
  expect(final?.status).toBe('succeeded');
  expect(segmentNodes()[0].data.seedanceRatio).toBe('21:9');
});

it('respects manual adaptive mode instead of replacing it with a fixed ratio', async () => {
  mocks.capability = { ...mocks.capability, ratios: ['16:9', 'adaptive'] };
  const { final } = await start({ aspectRatio: 'adaptive' });
  expect(final?.status).toBe('succeeded');
  expect(segmentNodes().map((node) => node.data.seedanceRatio)).toEqual(['adaptive', 'adaptive']);
});

it('rejects an unsupported source ratio before analysis and accepts a supported manual choice', async () => {
  mocks.probeSource.mockResolvedValue({ duration: 27.367, width: 720, height: 1280, decodable: true });
  mocks.capability = { ...mocks.capability, ratios: ['16:9'], defaultRatio: '16:9' };
  await expect(start()).rejects.toThrow(/比例.*手动选择/);
  expect(mocks.effect).not.toHaveBeenCalled();
  expect(mocks.speech).not.toHaveBeenCalled();
  expect(mocks.materials).not.toHaveBeenCalled();
  expect(mocks.saved).toEqual([]);
  const { final } = await start({ aspectRatio: '16:9', maxSegmentSeconds: 15 });
  expect(final?.status).toBe('succeeded');
  expect(segmentNodes().map((node) => node.data.seedanceRatio)).toEqual(['16:9', '16:9']);
});

it('does not silently replace an unsupported manual ratio with the compatible source ratio', async () => {
  mocks.capability = { ...mocks.capability, ratios: ['16:9'] };
  await expect(start({ aspectRatio: '9:16' })).rejects.toThrow('所选比例不受模型支持');
  expect(mocks.effect).not.toHaveBeenCalled();
  expect(mocks.materials).not.toHaveBeenCalled();
  expect(mocks.saved).toEqual([]);
});

it('keeps the first prepared segment when cancelled before the second analysis', async () => {
  mocks.duration = 27.367;
  const service = await import('../../../src/services/plugins/pluginVideoReplicaJobService');
  afterFirstSegment(async (summary) => { await service.cancelPluginVideoReplicaJob(identity, summary.jobId); });
  const { final } = await start({ maxSegmentSeconds: 15 });
  expect(final).toMatchObject({ status: 'cancelled', completedSegments: 1, totalSegments: 2 });
  expect(segmentNodes()).toHaveLength(1);
  expect(final?.segmentNodeIds).toEqual([segmentNodes()[0].id]);
  expect(segmentNodes()[0].data.status).toBe('idle');
  expect(paidAnalysisCalls()).toHaveLength(1);
  expect(mocks.materials).toHaveBeenCalledTimes(1);
});

it('keeps the first node after a second-segment analysis failure and redacts the provider response', async () => {
  mocks.duration = 27.367;
  mocks.effect.mockImplementation(async ({ effect }: { effect: PluginNodeHostEffect }) =>
    effect.type === 'model.generate' && paidAnalysisCalls().length === 2
      ? { ok: false, error: 'HTTP 429 private provider response' } : hostEffectResult(effect));
  const { final } = await start({ maxSegmentSeconds: 15 });
  expect(final).toMatchObject({ status: 'failed', totalSegments: 2, completedSegments: 1, progress: 0.5 });
  expect(final?.error).toContain('第 2 段');
  expect(final?.error).toContain('限流');
  expect(final?.error).not.toContain('private');
  expect(segmentNodes()).toHaveLength(1);
  expect(final?.segmentNodeIds).toEqual([segmentNodes()[0].id]);
  expect(segmentNodes()[0].data.status).toBe('idle');
  expect(paidAnalysisCalls()).toHaveLength(2);
  expect(mocks.materials).toHaveBeenCalledOnce();
});

it('prepares all prompts and controls without model calls when visual analysis is disabled', async () => {
  const { final } = await start({ maxSegmentSeconds: 15, analysisModelId: undefined });
  expect(final).toMatchObject({ status: 'succeeded', completedSegments: 4, totalSegments: 4 });
  expect(final?.segmentNodeIds).toHaveLength(4);
  expect(mocks.materials).toHaveBeenCalledTimes(4);
  expect(paidAnalysisCalls()).toHaveLength(0);
  for (const node of segmentNodes()) {
    expect(node.data.prompt).toContain('@{character:角色}');
    expect(node.data.prompt).toContain('保留这段对白');
  }
});

it('does not report all segments ready after the user removed the first video node', async () => {
  afterFirstSegment(() => {
    const nodes = mocks.state.nodes as Node<BaseNodeData>[];
    nodes.splice(nodes.indexOf(segmentNodes()[0]), 1);
  });
  const { final } = await start();
  expect(final).toMatchObject({ status: 'failed', completedSegments: 1 });
  expect(final?.error).toContain('视频节点');
  expect(paidAnalysisCalls()).toHaveLength(1);
});

it('does not overwrite a user-edited first prompt while preparing the remaining segments', async () => {
  afterFirstSegment(() => { segmentNodes()[0].data.prompt = '用户修改'; });
  const { final } = await start();
  expect(final).toMatchObject({ status: 'succeeded', completedSegments: 2 });
  expect(segmentNodes()[0].data.prompt).toBe('用户修改');
  expect(segmentNodes()[1].data.prompt).toContain('复刻参考片第 2 段');
  expect(paidAnalysisCalls()).toHaveLength(2);
});

function useNativeReplicaInputs() {
  mocks.state.projectExecutionContext = { modelGeneration: 1 };
  const character = (mocks.state.nodes as Node<BaseNodeData>[])[1];
  character.type = 'source-image';
  character.data = { type: 'source-image', label: '角色', filePath: 'G:/project/replacement.png', imageUrl: 'asset://replacement.png' };
  replacement();
}

it('leaves native asset normalization to manual generation while preparing both audio references', async () => {
  mocks.duration = 27.367;
  useNativeReplicaInputs();
  const { final } = await start({ maxSegmentSeconds: 15 });
  expect(final).toMatchObject({ status: 'succeeded', completedSegments: 2, totalSegments: 2 });
  const audio = (mocks.state.nodes as Node<BaseNodeData>[]).filter((node) => node.type === 'source-audio');
  expect(audio).toHaveLength(2);
  for (const node of audio) {
    expect(node.data.assetId).toBeUndefined();
    expect(node.data.relativePath).toBeUndefined();
    expect(node.data.audioUrl).toBeTruthy();
  }
});

it.each(['character', 'assetId', 'storageRootRef', 'path', 'relativePath', 'root rebind', 'deleted'] as const)(
  'stops further work on a real %s change to native references', async (kind) => {
    useNativeReplicaInputs();
    const nodes = mocks.state.nodes as Node<BaseNodeData>[];
    if (kind === 'root rebind') nodes[1].data.storageRootRef = 'original-root';
    afterFirstSegment(() => {
      const audio = nodes.find((node) => node.type === 'source-audio')!;
      if (kind === 'assetId' || kind === 'storageRootRef' || kind === 'relativePath') audio.data[kind] = 'replaced';
      if (kind === 'path') audio.data.filePath = 'G:/project/other.wav';
      if (kind === 'character') nodes[1].data.imageUrl = 'asset://other.png';
      if (kind === 'root rebind') nodes[1].data.storageRootRef = 'other-root';
      if (kind === 'deleted') nodes.splice(nodes.indexOf(audio), 1);
    });
    const { final } = await start();
    expect(final).toMatchObject({ status: 'failed', completedSegments: 1 });
    expect(paidAnalysisCalls()).toHaveLength(1);
    expect(mocks.materials).toHaveBeenCalledTimes(1);
  },
);

it('keeps a background job bound to its starting epoch before each subsequent analysis', async () => {
  const expectedContext = { kind: 'canvas' as const, schemaVersion: 2 as const, modelGeneration: 0,
    runtimeEpoch: 'fixture-process', projectId: 'project', projectEpoch: 0, canvasId: 'project', episodeId: null,
    canvasEpoch: 0, canvasRevision: 1 };
  mocks.state.projectExecutionContext = expectedContext;
  afterFirstSegment(() => {
    mocks.state.projectExecutionContext = { ...expectedContext, canvasEpoch: 1 };
    for (const subscriber of mocks.subscribers) subscriber();
  });
  const service = await import('../../../src/services/plugins/pluginVideoReplicaJobService');
  const summary = await service.startPluginVideoReplicaJob(Object.assign(context(), { expectedContext }), request);
  expect(summary).toHaveProperty('jobId');
  await vi.waitFor(() => expect(mocks.saved.at(-1)?.status).toBe('cancelled'));
  expect(mocks.saved.at(-1)?.completedSegments).toBe(1);
  expect(paidAnalysisCalls()).toHaveLength(1);
  expect(segmentNodes()).toHaveLength(1);
  expect(JSON.stringify(mocks.saved)).not.toContain('runtimeEpoch');
});

it('does not resume a previously completed legacy export or lose the original output id', async () => {
  mocks.saved.push({ ...identity, jobId: 'legacy-job', modelId: request.modelId, status: 'succeeded', stage: '旧版成片',
    totalSegments: 2, completedSegments: 2, segmentNodeIds: ['one', 'two'], outputNodeId: 'full-video',
    progress: 1, createdAt: 1, updatedAt: 1 });
  const service = await import('../../../src/services/plugins/pluginVideoReplicaJobService');
  expect(await service.findPluginVideoReplicaJob(identity)).toMatchObject({ status: 'succeeded', outputNodeId: 'full-video' });
  expect(mocks.effect).not.toHaveBeenCalled();
  expect(mocks.save).not.toHaveBeenCalled();
});

const portraitDepthModel = 'video-depth-anything-small-644x364.onnx';
function officialReplica(ready = false) {
  const pluginId = 'com.aicanvas.video-replica';
  Object.assign((mocks.state.installedPlugins as object[])[0], { id: pluginId, pluginId });
  mocks.duration = 27.367;
  mocks.probeSource.mockResolvedValue({ duration: mocks.duration, width: 720, height: 1280, decodable: true });
  mocks.depthSupported.mockReturnValue(true);
  mocks.inspectDepth.mockResolvedValue({ modelName: portraitDepthModel, ready });
  return { ...identity, pluginId };
}

it.each(['download', 'cancel', 'busy', 'inspection failure'] as const)(
  'stops before speech download, paid analysis, job storage or canvas writes on depth %s', async (decision) => {
    const official = officialReplica();
    mocks.speech.mockResolvedValue({ ready: false });
    if (decision === 'inspection failure') mocks.inspectDepth.mockRejectedValue(new Error('private inspection detail'));
    else mocks.promptDepth.mockResolvedValue(decision);
    await expect(start({ downloadSpeech: true }, official)).rejects.toThrow(/深度|取消/);
    expect(mocks.inspectDepth).toHaveBeenCalledWith(720, 1280);
    if (decision === 'inspection failure') expect(mocks.promptDepth).not.toHaveBeenCalled();
    else expect(mocks.promptDepth.mock.calls.map(([name]) => name)).toEqual([portraitDepthModel]);
    expect(mocks.download).not.toHaveBeenCalled();
    expect(mocks.extract).not.toHaveBeenCalled();
    expect(mocks.materials).not.toHaveBeenCalled();
    expect(paidAnalysisCalls()).toHaveLength(0);
    expect(mocks.state.nodes).toHaveLength(2);
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.subscribers.size).toBe(0);
  },
);

it('passes a ready portrait depth model to native rendering without prompting or sending depth to Python', async () => {
  const { final } = await start({}, officialReplica(true));
  expect(final).toMatchObject({ status: 'succeeded', completedSegments: 1 });
  expect(mocks.inspectDepth).toHaveBeenCalledWith(720, 1280);
  expect(mocks.promptDepth).not.toHaveBeenCalled();
  const [, , parameters, , task] = mocks.materials.mock.calls[0];
  expect(parameters.controls).toEqual([]);
  const keys = parameters.shots.map(({ key }: { key: string }) => `control_${key}_depth`);
  expect(keys).toHaveLength(2);
  expect(task.nativeDepth).toMatchObject({ keys, order: keys, render: expect.any(Function) });
});

it.each(['reshot', 'unsupported', 'canny'] as const)('preserves Python controls for %s', async (route) => {
  const official = officialReplica();
  mocks.depthSupported.mockReturnValue(route !== 'unsupported');
  mocks.promptDepth.mockResolvedValue('reshot');
  const controls: PluginVideoReplicaStart['controls'] = route === 'canny' ? ['canny'] : ['depth'];
  const { final } = await start({ controls }, official);
  expect(final).toMatchObject({ status: 'succeeded', completedSegments: 1 });
  expect(mocks.inspectDepth).toHaveBeenCalledTimes(route === 'reshot' ? 1 : 0);
  expect(mocks.promptDepth).toHaveBeenCalledTimes(route === 'reshot' ? 1 : 0);
  expect(mocks.materials.mock.calls[0][2].controls).toEqual(controls);
  expect(mocks.materials.mock.calls[0][4].nativeDepth).toBeUndefined();
});

it('ignores a late ReShot choice after the plugin session closes', async () => {
  const official = officialReplica();
  const controller = new AbortController();
  mocks.promptDepth.mockImplementationOnce(async (_name: string, signal: AbortSignal) => {
    expect(signal).toBe(controller.signal);
    controller.abort();
    return 'reshot';
  });
  const service = await import('../../../src/services/plugins/pluginVideoReplicaJobService');
  await expect(service.startPluginVideoReplicaJob(Object.assign(context(official), { signal: controller.signal }), request))
    .rejects.toThrow('复刻启动已取消');
  expect(mocks.saved).toEqual([]);
  expect(mocks.effect).not.toHaveBeenCalled();
  expect(mocks.state.nodes).toHaveLength(2);
});

it('collects the speech choice first but never starts that transfer if the depth prompt is cancelled', async () => {
  const official = officialReplica();
  mocks.speech.mockResolvedValue({ ready: false });
  const { result } = await start({}, official);
  expect(result).toEqual({ speechModelsRequired: true });
  expect(mocks.promptDepth).not.toHaveBeenCalled();
  mocks.promptDepth.mockResolvedValueOnce('cancel');
  await expect(start({ downloadSpeech: true }, official)).rejects.toThrow('取消');
  expect(mocks.download).not.toHaveBeenCalled();
  expect(mocks.saved).toEqual([]);
  expect(paidAnalysisCalls()).toHaveLength(0);
});

it('leaves line art with the plugin when native depth is ready', async () => {
  const { final } = await start({ controls: ['canny', 'depth'] }, officialReplica(true));
  expect(final?.status).toBe('succeeded');
  expect(mocks.promptDepth).not.toHaveBeenCalled();
  const [, , parameters, , task] = mocks.materials.mock.calls[0];
  expect(parameters.controls).toEqual(['canny']);
  expect(task.nativeDepth.order).toEqual(parameters.shots.flatMap(({ key }: { key: string }) =>
    [`control_${key}_canny`, `control_${key}_depth`]));
});

it('rechecks the model on a fresh click without resuming the download request', async () => {
  const official = officialReplica();
  mocks.promptDepth.mockResolvedValueOnce('download');
  await expect(start({}, official)).rejects.toThrow('创建分段节点');
  expect(mocks.saved).toEqual([]);
  expect(paidAnalysisCalls()).toHaveLength(0);
  mocks.inspectDepth.mockResolvedValue({ modelName: portraitDepthModel, ready: true });
  const { final } = await start({}, official);
  expect(final?.status).toBe('succeeded');
  expect(mocks.inspectDepth).toHaveBeenCalledTimes(2);
  expect(mocks.promptDepth).toHaveBeenCalledOnce();
  expect(segmentNodes()).toHaveLength(1);
});

it('requests explicit speech model preparation before any media submission', async () => {
  mocks.speech.mockResolvedValue({ ready: false });
  const { result } = await start();
  expect(result).toEqual({ speechModelsRequired: true }); expect(mocks.download).not.toHaveBeenCalled(); expect(mocks.generate).not.toHaveBeenCalled();
  const { final } = await start({ downloadSpeech: true });
  expect(mocks.download).toHaveBeenCalledTimes(1);
  expect(final).toMatchObject({ status: 'succeeded', completedSegments: 2 });
  expect(mocks.transcribe).toHaveBeenCalledTimes(2);
});

it.each(['speech', 'download'] as const)('preserves the safe %s failure before creating a job or submitting media', async (source) => {
  const { LocalSpeechModelError } = await import('../../../src/services/onnxService');
  const cause = new LocalSpeechModelError('语音模型下载未完成，请切换下载来源后重试');
  if (source === 'download') mocks.speech.mockResolvedValue({ ready: false });
  mocks[source].mockRejectedValueOnce(cause);
  const failure = await start({ downloadSpeech: true }).catch((error: unknown) => error);
  expect(failure).toMatchObject({ message: cause.message, cause });
  expect(mocks.effect).not.toHaveBeenCalled(); expect(mocks.materials).not.toHaveBeenCalled();
  expect(mocks.generate).not.toHaveBeenCalled(); expect(mocks.saved).toEqual([]);
});

it('reports cancellation instead of a model download error when startup was cancelled', async () => {
  const { LocalSpeechModelError } = await import('../../../src/services/onnxService');
  const controller = new AbortController();
  mocks.speech.mockResolvedValue({ ready: false });
  mocks.download.mockImplementationOnce(async () => {
    controller.abort();
    throw new LocalSpeechModelError('语音模型下载未完成，请重试');
  });
  const service = await import('../../../src/services/plugins/pluginVideoReplicaJobService');
  await expect(service.startPluginVideoReplicaJob(Object.assign(context(), { signal: controller.signal }), {
    ...request, downloadSpeech: true,
  })).rejects.toThrow('复刻启动已取消');
  expect(mocks.download).toHaveBeenCalledOnce(); expect(mocks.generate).not.toHaveBeenCalled();
  expect(mocks.effect).not.toHaveBeenCalled(); expect(mocks.saved).toEqual([]);
});

it.each([
  ['HTTP 401 private credential https://private.invalid', '连接认证失败'],
  ['HTTP 429 rate limit', '请求被限流'],
  ['model does not support image inputs', '不支持本次图片输入'],
  ['HTTP 502 upstream private response', '服务或上游返回错误'],
  ['视觉输入最多允许 6 张图片', '超出宿主视觉输入'],
  ['读取参考图 1 失败 (404)', '参考图读取或格式转换失败'],
  ['模型返回结果为空', '未返回可解析的文字'],
  ['unknown failure involving vision-model private response', '尚未识别具体接口原因'],
])('explains a failed visual analysis without starting video generation or exposing provider details (%s)', async (error, expected) => {
  mocks.effect.mockImplementation(async ({ effect }: { effect: PluginNodeHostEffect }) => effect.type === 'model.generate'
    ? { ok: false, error } : hostEffectResult(effect));
  const { service, final } = await start();
  expect(final?.status).toBe('failed'); expect(final?.error).toContain(expected);
  expect(final?.error).not.toMatch(/private|credential|https?:/);
  expect(final?.completedSegments).toBe(0);
  expect(mocks.materials).not.toHaveBeenCalled(); expect(mocks.generate).not.toHaveBeenCalled();
  expect(paidAnalysisCalls()).toHaveLength(1); expect(mocks.export).not.toHaveBeenCalled();
  expect(await service.findPluginVideoReplicaJob(identity)).toMatchObject({ jobId: final!.jobId, status: 'failed' });
});

it('keeps a cloned display snapshot in memory for reopening without persisting it or restoring old grants', async () => {
  const service = await import('../../../src/services/plugins/pluginVideoReplicaJobService');
  const replicaUi = { version: 1, character: '原替换要求', duration: 60, frames: [{ format: 'jpeg', base64: 'AAAA', actualTime: 0 }] };
  const result = await service.startPluginVideoReplicaJob(Object.assign(context(), { uiParameters: { replicaUi, ignored: 'not a display snapshot' } }), request);
  if (!('jobId' in result)) throw new Error('missing job');
  replicaUi.character = '外部修改';
  expect(await service.getPluginVideoReplicaJobUiParameters(identity, result.jobId))
    .toEqual({ replicaUi: { ...replicaUi, character: '原替换要求' } });
  await vi.waitFor(() => expect(mocks.saved.at(-1)?.status).toBe('succeeded'));
  expect(JSON.stringify(mocks.saved)).not.toContain('原替换要求');
  expect(JSON.stringify(mocks.saved)).not.toContain('replicaUi');
  await expect(service.getPluginVideoReplicaJobUiParameters({ ...identity, nodeId: 'character' }, result.jobId)).rejects.toThrow('不属于');
});

it.each(['registered', 'apimart'] as const)('rejects the %s provider before preparation, paid calls or task persistence', async (provider) => {
  mocks.model = { ...mocks.model, provider };
  mocks.catalog = mocks.catalog.map((model) => ({ ...model, videoReplicaSupport: { supported: true } }));
  const service = await import('../../../src/services/plugins/pluginVideoReplicaJobService');
  await expect(service.startPluginVideoReplicaJob(context(), request)).rejects.toThrow('请选择其他视频模型或工作流');
  expect(mocks.probeSource).not.toHaveBeenCalled();
  expect(mocks.fingerprint).not.toHaveBeenCalled();
  expect(mocks.effect).not.toHaveBeenCalled();
  expect(mocks.materials).not.toHaveBeenCalled();
  expect(mocks.extract).not.toHaveBeenCalled();
  expect(mocks.generate).not.toHaveBeenCalled();
  expect(mocks.save).not.toHaveBeenCalled();
  expect(mocks.saved).toEqual([]);
});

it('stops if the source file content changes while controls are being prepared', async () => {
  mocks.materials.mockImplementationOnce(async () => { mocks.sourceDigest = 'replacement-content'; return { nodes: [], edges: [], nodeIdsByKey: {} }; });
  const { final } = await start();
  expect(final).toMatchObject({ status: 'failed', completedSegments: 0 }); expect(mocks.generate).not.toHaveBeenCalled();
  expect(final?.error).toContain('文件已变更');
});

it('keeps an exact short last interval in the prompt while honoring the minimum manual video duration', async () => {
  mocks.duration = 15.367;
  const { final } = await start({ maxSegmentSeconds: 15 });
  expect(final).toMatchObject({ status: 'succeeded', completedSegments: 2 });
  expect(segmentNodes().map((node) => node.data.seedanceDuration)).toEqual([15, 2]);
  expect(segmentNodes()[1].data.prompt).toContain('15.000–15.367');
});

it.each(['model', 'mute'] as const)('preserves the legacy %s audio strategy on every manual node', async (audioMode) => {
  const { final } = await start({ audioMode });
  expect(final?.status).toBe('succeeded');
  expect(segmentNodes().map((node) => node.data.generateAudio)).toEqual([audioMode === 'model', audioMode === 'model']);
});

it('reports a silent source and avoids audio extraction or model download', async () => {
  mocks.hasAudio = false; mocks.speech.mockResolvedValue({ ready: false });
  const { final } = await start(); expect(final?.status).toBe('succeeded'); expect(final?.warnings?.join('')).toContain('没有音轨');
  expect(mocks.extract).not.toHaveBeenCalled(); expect(mocks.download).not.toHaveBeenCalled();
});

it('cancels a pending analysis without writing a late node or starting another segment', async () => {
  let release!: () => void;
  mocks.effect.mockImplementation(async ({ effect }: { effect: PluginNodeHostEffect }) => {
    if (effect.type === 'model.generate') await new Promise<void>((resolve) => { release = resolve; });
    return hostEffectResult(effect);
  });
  const service = await import('../../../src/services/plugins/pluginVideoReplicaJobService');
  const summary = await service.startPluginVideoReplicaJob(context(), request);
  if (!('jobId' in summary)) throw new Error('missing job');
  await vi.waitFor(() => expect(paidAnalysisCalls()).toHaveLength(1));
  await expect(service.getPluginVideoReplicaJob({ ...identity, nodeId: 'character' }, summary.jobId)).rejects.toThrow('不属于');
  await service.cancelPluginVideoReplicaJob(identity, summary.jobId); release();
  await vi.waitFor(() => expect(mocks.saved.at(-1)?.status).toBe('cancelled'));
  expect(mocks.saved.at(-1)).toMatchObject({ completedSegments: 0, segmentNodeIds: [] });
  expect(segmentNodes()).toHaveLength(0);
  expect(paidAnalysisCalls()).toHaveLength(1);
  expect(mocks.materials).not.toHaveBeenCalled();
});

it('changing the plugin revision stops the next segment and rejects the old observer identity', async () => {
  afterFirstSegment(() => {
    const plugins = mocks.state.installedPlugins as Array<{ revisionDigest: string }>;
    plugins[0].revisionDigest = 'c'.repeat(64); for (const listener of mocks.subscribers) listener();
  });
  const service = await import('../../../src/services/plugins/pluginVideoReplicaJobService');
  const summary = await service.startPluginVideoReplicaJob(context(), request);
  if (!('jobId' in summary)) throw new Error('missing job');
  await vi.waitFor(() => expect(mocks.saved.at(-1)?.status).toBe('cancelled'));
  expect(segmentNodes()).toHaveLength(1);
  expect(paidAnalysisCalls()).toHaveLength(1);
  await expect(service.getPluginVideoReplicaJob(identity, summary.jobId)).rejects.toThrow('版本已变化');
});

it.each([30, 7])('uses one ComfyUI video upload slot and no image slots with a %i-second workflow setting', async (maxSegmentSeconds) => {
  configureComfy(); mocks.hasAudio = false;
  const { final } = await start({ modelId: 'comfyui/workflow', maxSegmentSeconds });
  const limit = Math.min(15, maxSegmentSeconds);
  expect(final).toMatchObject({ status: 'succeeded', totalSegments: Math.ceil(60 / limit) });
  expect(segmentNodes()).toHaveLength(Math.ceil(60 / limit));
  const nodes = mocks.state.nodes as Node<BaseNodeData>[];
  const generated = nodes.filter((node) => node.data.type === 'ai-video');
  expect(nodes.some((node) => node.data.type === 'source-image')).toBe(false);
  for (const node of generated) {
    expect(node.data).toMatchObject({ provider: 'comfyui', workflowId: 'workflow', status: 'idle' });
    expect(node.data.seedanceDuration).toBeGreaterThan(0);
    expect(node.data.seedanceDuration).toBeLessThanOrEqual(limit);
    const sources = (mocks.state.edges as Edge[]).filter((edge) => edge.target === node.id)
      .map((edge) => nodes.find((candidate) => candidate.id === edge.source)?.data.type);
    expect(sources).toEqual(['source-video']);
  }
  for (const call of mocks.materials.mock.calls) {
    const shots = (call[2] as { shots: Array<{ referenceDuration: number }> }).shots;
    expect(shots).toHaveLength(1);
    expect(shots[0].referenceDuration).toBeLessThanOrEqual(limit);
  }
  expect(mocks.extractIO).not.toHaveBeenCalled();
});

it('extracts ComfyUI input declarations when the workflow has no stored IO nodes', async () => {
  const workflow = configureComfy('VHS_LoadVideo', false); mocks.hasAudio = false;
  const { final } = await start({ modelId: 'comfyui/workflow', maxSegmentSeconds: 30 });
  expect(final).toMatchObject({ status: 'succeeded', totalSegments: 4 });
  expect(mocks.extractIO).toHaveBeenCalledWith(workflow.fileContent);
  expect(segmentNodes()).toHaveLength(4);
});

it('rejects a ComfyUI path loader before any analysis, materials or generation submission', async () => {
  configureComfy('LoadVideoPath');
  await expect(start({ modelId: 'comfyui/workflow', maxSegmentSeconds: 30 })).rejects.toThrow();
  expect(mocks.effect).not.toHaveBeenCalled(); expect(mocks.materials).not.toHaveBeenCalled();
  expect(mocks.generate).not.toHaveBeenCalled(); expect(mocks.download).not.toHaveBeenCalled();
  expect(mocks.saved).toEqual([]);
});

it('does not infer a normal model capability from a user-selected segment duration', async () => {
  mocks.capability = undefined;
  await expect(start({ maxSegmentSeconds: 30 })).rejects.toThrow('未声明视频能力');
  expect(mocks.effect).not.toHaveBeenCalled(); expect(mocks.generate).not.toHaveBeenCalled();
  expect(mocks.materials).not.toHaveBeenCalled(); expect(mocks.saved).toEqual([]);
});

it('starts with one control interval per segment when video reference support is explicit but its count is unknown', async () => {
  mocks.duration = 29.188;
  mocks.capability!.maxDuration = 15;
  mocks.capability!.maxVideoReferences = undefined;
  mocks.capability!.maxAudioReferences = undefined;
  replacement();
  const { final } = await start();
  expect(final?.status).toBe('succeeded');
  expect(segmentNodes()).toHaveLength(2);
  expect(mocks.materials.mock.calls.map((call) => call[2].shots.map((shot: { inPoint: number; outPoint: number }) => [shot.inPoint, shot.outPoint])))
    .toEqual([[[0, 15]], [[15, 29.188]]]);
  expect(mocks.capability!.maxVideoReferences).toBeUndefined();
});

it('requires video reference support when both its operation and count declarations are absent', async () => {
  mocks.capability!.operations = undefined;
  mocks.capability!.maxVideoReferences = undefined;
  await expect(start()).rejects.toThrow('未明确声明视频参考能力');
  expect(mocks.speech).not.toHaveBeenCalled(); expect(mocks.download).not.toHaveBeenCalled();
  expect(mocks.effect).not.toHaveBeenCalled(); expect(mocks.materials).not.toHaveBeenCalled();
  expect(mocks.generate).not.toHaveBeenCalled(); expect(mocks.saved).toEqual([]);
});

it('explains when selected control types exceed the declared video reference quota', async () => {
  mocks.capability!.maxVideoReferences = 1;
  await expect(start({ controls: ['depth', 'pose'] })).rejects.toThrow('最多支持 1 个参考视频');
  expect(mocks.materials).not.toHaveBeenCalled(); expect(mocks.generate).not.toHaveBeenCalled();
  expect(mocks.saved).toEqual([]);
});

it('reports unsupported resolution without returning untrusted parameter text', async () => {
  mocks.capability!.resolutions = ['720p'];
  await expect(start({ resolution: 'https://private.invalid/model?token=private-token' }))
    .rejects.toThrow(/^模型预检未通过：所选分辨率不受模型支持，请调整视频分辨率$/);
  expect(mocks.materials).not.toHaveBeenCalled(); expect(mocks.generate).not.toHaveBeenCalled();
  expect(mocks.saved).toEqual([]);
});

it.each([
  ['mediaInputs', '源视频授权'],
  ['fingerprint', '读取源视频文件'],
  ['probeSource', '源视频探测或解码'],
  ['promptMedia', '替换引用解析'],
  ['speech', '本地语音模型检查或准备'],
] as const)('identifies the %s startup failure without exposing its underlying details', async (mock, stage) => {
  const cause = new Error('G:/private/source.mp4 https://private.invalid/?token=private-token');
  mocks[mock].mockRejectedValueOnce(cause);
  const failure = await start().catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  expect(failure).toMatchObject({ message: expect.stringContaining(stage), cause });
  expect((failure as Error).message).not.toMatch(/private|token=|G:\//);
  expect(mocks.effect).not.toHaveBeenCalled(); expect(mocks.materials).not.toHaveBeenCalled();
  expect(mocks.generate).not.toHaveBeenCalled(); expect(mocks.saved).toEqual([]);
});

it('does not reject preliminary reference checks because the generated prompt does not exist yet', async () => {
  mocks.capability!.inputConstraints = { promptMinCharacters: 1000 };
  mocks.effect.mockImplementation(async ({ effect }: { effect: PluginNodeHostEffect }) => effect.type === 'model.generate'
    ? { ok: true, value: { text: '按镜头顺序描述动作和构图。'.repeat(100) } } : hostEffectResult(effect));
  const { final } = await start();
  expect(final?.status).toBe('succeeded');
});

it('enforces final prompt constraints before writing a manual node', async () => {
  mocks.capability!.inputConstraints = { promptMinCharacters: 1000 };
  const { final } = await start();
  expect(final).toMatchObject({ status: 'failed', completedSegments: 0 });
  expect(final?.error).toContain('模型预检未通过：生成参数不符合模型要求');
  expect(segmentNodes()).toHaveLength(0);
  expect(paidAnalysisCalls()).toHaveLength(1); expect(mocks.generate).not.toHaveBeenCalled();
});

it('includes replacement video references in the initial quota check before paid analysis', async () => {
  mocks.capability!.maxVideoReferences = 2;
  mocks.speech.mockResolvedValue({ ready: false });
  replacement({ kind: 'video', origin: 'prompt', role: 'reference', url: 'asset://replacement.mp4', filePath: 'G:/project/replacement.mp4' });
  await expect(start({ downloadSpeech: true })).rejects.toThrow('替换引用与控制素材的总数超过模型参考额度');
  expect(mocks.speech).not.toHaveBeenCalled(); expect(mocks.download).not.toHaveBeenCalled();
  expect(mocks.effect).not.toHaveBeenCalled(); expect(mocks.materials).not.toHaveBeenCalled();
  expect(mocks.generate).not.toHaveBeenCalled(); expect(mocks.saved).toEqual([]);
});

it('preserves the model image quota for replacement images instead of adding another extracted frame', async () => {
  mocks.capability!.maxImageReferences = 1; replacement();
  const { final } = await start();
  expect(final?.status).toBe('succeeded');
  const nodes = mocks.state.nodes as Node<BaseNodeData>[];
  expect(nodes.some((node) => node.data.type === 'source-image')).toBe(false);
  for (const generated of nodes.filter((node) => node.data.type === 'ai-video')) {
    const sources = (mocks.state.edges as Edge[]).filter((edge) => edge.target === generated.id)
      .map((edge) => nodes.find((node) => node.id === edge.source)?.data.type);
    expect(sources).not.toContain('source-image');
  }
});

it('uses replacement identity as the highest priority and never creates source-frame or explanatory nodes', async () => {
  mocks.duration = 12; replacement();
  const { final } = await start();
  expect(final?.status).toBe('succeeded');
  const created = (mocks.state.nodes as Node<BaseNodeData>[]).filter((node) => !['source', 'character'].includes(node.id));
  expect(created.every((node) => ['source-video', 'source-audio', 'ai-video'].includes(node.data.type))).toBe(true);
  const generated = created.find((node) => node.data.type === 'ai-video')!;
  expect(generated.data.prompt).toContain('@{character:角色}');
  expect(generated.data.prompt).toContain('优先级最高');
  expect(generated.data.prompt).toContain('主角的身份、面容、发型与服装以替换角色引用图');
  expect(paidAnalysisCalls()[0][0].effect.prompt).toContain('不把原角色的面容、发型、服装写成需要保留的要求');
  expect(mocks.materials.mock.calls.flatMap((call) => call[2].shots).every((shot) => !shot.frameResourceId)).toBe(true);
});

it('analyzes the authorized target character and scene together with the contact sheet, then uses the rewritten description', async () => {
  mocks.duration = 12; replacement();
  const images = ['asset://replacement.png', 'asset://replacement-scene.png'];
  mocks.promptReferences.mockResolvedValue({ prompt: '替换角色：图片1；替换场景：图片2', imageUrls: images });
  mocks.effect.mockImplementation(async ({ effect }: { effect: PluginNodeHostEffect }) => effect.type === 'model.generate'
    ? { ok: true, value: { text: '银灰色长发、深灰交领长袍的女侠坐在船头，摄影机向前推进。' } }
    : hostEffectResult(effect));
  const { final } = await start({ scene: '替换为指定场景' });
  expect(final?.status).toBe('succeeded');
  const [analysis] = paidAnalysisCalls()[0];
  expect(analysis.effect.imageUrls).toEqual(images);
  expect(analysis.effect.resourceIds).toEqual(['frame-contact-sheet']);
  expect([...analysis.trustedMediaReferences]).toEqual(images);
  expect(analysis.effect.prompt).toContain('前 2 张输入图是用户的替换参考图');
  expect(analysis.effect.prompt).toContain('替换角色：图片1；替换场景：图片2');
  expect(analysis.effect.prompt).toContain('最后一张是原视频关键帧联系表，不是替换参考图');
  expect(analysis.effect.prompt).toContain('不能只在开头追加一条替换指令、后文仍描述原主角');
  expect(paidAnalysisCalls()).toHaveLength(1);
  const generated = (mocks.state.nodes as Node<BaseNodeData>[]).find((node) => node.data.type === 'ai-video')!;
  expect(generated.data.prompt).toContain('银灰色长发、深灰交领长袍的女侠');
  expect(generated.data.prompt).toContain('角色、场景与风格以替换要求为准');
  expect(generated.data.prompt).toContain('@{character:角色}');
});

it('allows five distinct replacement images and one contact sheet without truncating or duplicating the request', async () => {
  mocks.duration = 12; replacement();
  const images = Array.from({ length: VLM_MAX_IMAGES - 1 }, (_, index) => `asset://replacement-${index}.png`);
  mocks.promptReferences.mockResolvedValue({ prompt: '替换角色参考图', imageUrls: [...images, images[0]] });
  const { final } = await start();
  expect(final?.status).toBe('succeeded');
  const [analysis] = paidAnalysisCalls()[0];
  expect(analysis.effect.imageUrls).toEqual(images);
  expect(analysis.effect.imageUrls.length + analysis.effect.resourceIds.length).toBe(VLM_MAX_IMAGES);
  expect(paidAnalysisCalls()).toHaveLength(1);
});

it('rejects too many analysis references before any paid or material step, while analysis remains optional', async () => {
  mocks.duration = 12; replacement();
  mocks.promptReferences.mockResolvedValue({ prompt: '替换角色参考图', imageUrls: Array.from({ length: VLM_MAX_IMAGES }, (_, index) => `asset://replacement-${index}.png`) });
  await expect(start()).rejects.toThrow('最多使用 5 张替换参考图');
  expect(mocks.effect).not.toHaveBeenCalled(); expect(mocks.materials).not.toHaveBeenCalled();
  expect(mocks.generate).not.toHaveBeenCalled();
  const { final } = await start({ analysisModelId: undefined });
  expect(final?.status).toBe('succeeded'); expect(paidAnalysisCalls()).toHaveLength(0);
});

it('reuses one audio node for transcription and an identical model audio reference in each segment', async () => {
  mocks.duration = 29.188; mocks.capability!.maxDuration = 15;
  const { final } = await start();
  expect(final).toMatchObject({ status: 'succeeded', totalSegments: 2 });
  expect(mocks.extract).toHaveBeenCalledTimes(2); expect(mocks.transcribe).toHaveBeenCalledTimes(2);
  const audioNodes = (mocks.state.nodes as Node<BaseNodeData>[]).filter((node) => node.data.type === 'source-audio');
  expect(audioNodes).toHaveLength(2);
  for (const node of audioNodes) expect((mocks.state.edges as Edge[]).filter((edge) => edge.source === node.id)).toHaveLength(1);
});

it('places each segment in an aligned media row after existing siblings and preserves its parent group', async () => {
  mocks.duration = 29.188; mocks.capability!.maxDuration = 15;
  const existing = mocks.state.nodes as Node<BaseNodeData>[];
  existing[0].parentId = 'group'; existing[1].parentId = 'group';
  existing[1].position = { x: 8000, y: 900 }; existing[1].data.nodeWidth = 700;
  const originalPositions = existing.map((node) => ({ id: node.id, position: { ...node.position } }));
  const { final } = await start();
  expect(final?.status).toBe('succeeded');
  const nodes = mocks.state.nodes as Node<BaseNodeData>[];
  const generated = nodes.filter((node) => node.data.type === 'ai-video');
  const audio = nodes.filter((node) => node.data.type === 'source-audio');
  for (const [index, result] of generated.entries()) {
    const controlId = `${mocks.materials.mock.calls[index][2].shots[0].key}-depth`;
    const control = nodes.find((node) => node.id === controlId)!;
    expect([control.parentId, audio[index].parentId, result.parentId]).toEqual(['group', 'group', 'group']);
    expect([audio[index].position.y, result.position.y]).toEqual([control.position.y, control.position.y]);
    expect(control.position.x).toBeGreaterThanOrEqual(8780);
    expect(audio[index].position.x - control.position.x).toBe(380);
    expect(result.position.x - audio[index].position.x).toBe(380);
    if (index > 0) expect(result.position.y).toBeGreaterThanOrEqual(generated[index - 1].position.y + Number(generated[index - 1].data.nodeHeight) + 80);
  }
  for (const before of originalPositions) expect(nodes.find((node) => node.id === before.id)?.position).toEqual(before.position);
});

it('does not execute the plugin material tool when no controls were requested', async () => {
  mocks.duration = 12; mocks.hasAudio = false; replacement();
  const { final } = await start({ controls: [] });
  expect(final?.status).toBe('succeeded'); expect(mocks.materials).not.toHaveBeenCalled();
  expect(paidAnalysisCalls()).toHaveLength(1);
  expect(segmentNodes()[0].data.status).toBe('idle');
  const created = (mocks.state.nodes as Node<BaseNodeData>[]).filter((node) => !['source', 'character'].includes(node.id));
  expect(created.map((node) => node.data.type)).toEqual(['ai-video']);
});

it('rejects a source binding whose audio path differs from the authorized video', async () => {
  (mocks.state.nodes as Node<BaseNodeData>[])[0].data.filePath = 'G:/project/other.mp4';
  await expect(start()).rejects.toThrow('音轨来源不一致');
  expect(mocks.effect).not.toHaveBeenCalled(); expect(mocks.generate).not.toHaveBeenCalled();
});

it('rechecks the native workspace path before processing each material batch', async () => {
  mocks.mediaInputs.mockResolvedValueOnce([{ resourceId: 'source', path: mocks.sourcePath }])
    .mockResolvedValue([{ resourceId: 'source', path: 'G:/project/replaced.mp4' }]);
  const { final } = await start();
  expect(final).toMatchObject({ status: 'failed', completedSegments: 0 });
  expect(final?.error).toContain('授权源视频已变化');
  expect(mocks.effect).not.toHaveBeenCalled(); expect(mocks.materials).not.toHaveBeenCalled();
  expect(mocks.generate).not.toHaveBeenCalled();
});

it('keeps every ordered sample in one annotated contact sheet for visual analysis', async () => {
  mocks.duration = 12; mocks.hasAudio = false;
  mocks.effect.mockImplementation(async ({ effect }: { effect: PluginNodeHostEffect }) => effect.type === 'video.detectShots'
    ? { ok: true, value: { shots: [{ inPoint: 0, outPoint: 2 }, { inPoint: 2, outPoint: 9 }, { inPoint: 9, outPoint: 12 }] } }
    : hostEffectResult(effect));
  const { final } = await start();
  expect(final).toMatchObject({ status: 'succeeded', totalSegments: 1 });
  const effects = mocks.effect.mock.calls.map(([input]) => (input as { effect: PluginNodeHostEffect }).effect);
  expect(effects.map((effect) => effect.type)).toEqual(['video.detectShots', 'video.extractFrames', 'model.generate']);
  const extraction = effects.find((effect) => effect.type === 'video.extractFrames');
  const analysis = effects.find((effect) => effect.type === 'model.generate');
  if (extraction?.type !== 'video.extractFrames' || analysis?.type !== 'model.generate') throw new Error('missing effects');
  const samples = extraction.samples ?? [];
  expect(samples).toHaveLength(9); expect(analysis.resourceIds).toEqual(['frame-contact-sheet']);
  for (const [index, time] of [0.2, 1, 1.8, 2.7, 5.5, 8.3, 9.3, 10.5, 11.7].entries()) {
    expect(samples[index].time).toBeCloseTo(time);
  }
  expect(analysis.prompt).toContain('0.000–2.000秒；2.000–9.000秒；9.000–12.000秒');
  expect(analysis.prompt).toContain('从左到右、从上到下');
  expect(analysis.prompt).toContain('每镜依次提供前、中、后3帧');
  expect(mocks.materials.mock.calls[0][2].shots[0].frameResourceId).toBeUndefined();
});

it.each([1, 2, 8])('fits %i shots within the shared VLM image budget without dropping samples or retrying', async (shotCount) => {
  mocks.duration = 12; mocks.hasAudio = false;
  mocks.effect.mockImplementation(async ({ effect }: { effect: PluginNodeHostEffect }) => {
    if (effect.type === 'video.detectShots') return { ok: true, value: {
      shots: Array.from({ length: shotCount }, (_, index) => ({ inPoint: index * 12 / shotCount, outPoint: (index + 1) * 12 / shotCount })),
    } };
    if (effect.type === 'model.generate' && (effect.resourceIds?.length ?? 0) > VLM_MAX_IMAGES) {
      return { ok: false, error: `视觉输入最多允许 ${VLM_MAX_IMAGES} 张图片` };
    }
    return hostEffectResult(effect);
  });
  const { final } = await start();
  expect(final).toMatchObject({ status: 'succeeded', totalSegments: 1 });
  const effects = mocks.effect.mock.calls.map(([input]) => (input as { effect: PluginNodeHostEffect }).effect);
  const extraction = effects.find((effect) => effect.type === 'video.extractFrames');
  const analysis = effects.find((effect) => effect.type === 'model.generate');
  if (extraction?.type !== 'video.extractFrames' || analysis?.type !== 'model.generate') throw new Error('missing effects');
  expect(extraction.samples).toHaveLength(shotCount * 3);
  expect(analysis.resourceIds).toEqual(['frame-contact-sheet']);
  expect(paidAnalysisCalls()).toHaveLength(1);
  expect(segmentNodes()).toHaveLength(1);
});

it.each(['missing-sheet', 'partial-frames'] as const)('stops before paid analysis when contact sheet input is incomplete (%s)', async (failure) => {
  mocks.duration = 12; mocks.hasAudio = false;
  mocks.effect.mockImplementation(async ({ effect }: { effect: PluginNodeHostEffect }) => {
    if (effect.type === 'video.detectShots') return { ok: true, value: {
      shots: Array.from({ length: 3 }, (_, index) => ({ inPoint: index * 4, outPoint: (index + 1) * 4 })),
    } };
    if (effect.type === 'video.extractFrames') return { ok: true, value: {
      frames: (effect.samples ?? []).slice(0, failure === 'partial-frames' ? 8 : 9)
        .map((sample) => ({ resourceId: `frame-${sample.key}` })),
      ...(failure === 'partial-frames' ? { contactSheetResourceId: 'frame-contact-sheet' } : {}),
    } };
    return hostEffectResult(effect);
  });
  const { final } = await start();
  expect(final).toMatchObject({ status: 'failed', completedSegments: 0 });
  expect(final?.error).toContain(failure === 'missing-sheet' ? '联系表未能准备' : '关键帧未能准备');
  expect(paidAnalysisCalls()).toHaveLength(0); expect(mocks.materials).not.toHaveBeenCalled();
  expect(mocks.generate).not.toHaveBeenCalled();
});

it('stops before paid analysis when one generation segment contains more than eight natural shots', async () => {
  mocks.duration = 9; mocks.hasAudio = false;
  mocks.effect.mockImplementation(async ({ effect }: { effect: PluginNodeHostEffect }) => effect.type === 'video.detectShots'
    ? { ok: true, value: { shots: Array.from({ length: 9 }, (_, index) => ({ inPoint: index, outPoint: index + 1 })) } }
    : hostEffectResult(effect));
  const { final } = await start();
  expect(final).toMatchObject({ status: 'failed', completedSegments: 0 });
  expect(paidAnalysisCalls()).toHaveLength(0); expect(mocks.materials).not.toHaveBeenCalled();
  expect(mocks.generate).not.toHaveBeenCalled(); expect(final?.error).toContain('镜头过密');
});

it.each(['source', 'replacement'] as const)('prevents paid analysis if the %s file changes during audio preparation', async (kind) => {
  if (kind === 'replacement') replacement();
  mocks.extract.mockImplementationOnce(async () => {
    if (kind === 'source') mocks.sourceDigest = 'new-source-content';
    else mocks.referenceDigest = 'new-reference-content';
    return null;
  });
  const { final } = await start();
  expect(final).toMatchObject({ status: 'failed', completedSegments: 0 });
  expect(paidAnalysisCalls()).toHaveLength(0); expect(mocks.materials).not.toHaveBeenCalled();
  expect(mocks.generate).not.toHaveBeenCalled();
});

it.each([
  { stage: 'video.detectShots', kind: 'source', paid: 0 },
  { stage: 'video.detectShots', kind: 'replacement', paid: 0 },
  { stage: 'video.extractFrames', kind: 'source', paid: 0 },
  { stage: 'video.extractFrames', kind: 'replacement', paid: 0 },
  { stage: 'model.generate', kind: 'source', paid: 1 },
  { stage: 'model.generate', kind: 'replacement', paid: 1 },
] as const)('stops further submission when $kind changes while $stage is pending', async ({ stage, kind, paid }) => {
  if (kind === 'replacement') replacement();
  let reached = false; let release!: () => void;
  mocks.effect.mockImplementation(async ({ effect }: { effect: PluginNodeHostEffect }) => {
    if (effect.type === stage && !reached) {
      reached = true; await new Promise<void>((resolve) => { release = resolve; });
    }
    return hostEffectResult(effect);
  });
  const service = await import('../../../src/services/plugins/pluginVideoReplicaJobService');
  const summary = await service.startPluginVideoReplicaJob(context(), request);
  if (!('jobId' in summary)) throw new Error('missing job');
  await vi.waitFor(() => expect(reached).toBe(true));
  if (kind === 'source') mocks.sourceDigest = 'new-source-content';
  else mocks.referenceDigest = 'new-reference-content';
  release();
  await vi.waitFor(() => expect(mocks.saved.at(-1)?.status).toBe('failed'));
  expect(paidAnalysisCalls()).toHaveLength(paid); expect(mocks.materials).not.toHaveBeenCalled();
  expect(segmentNodes()).toHaveLength(0);
});

it.each(['source', 'replacement', 'parent'] as const)('rechecks %s before beginning the next segment', async (kind) => {
  if (kind === 'replacement') replacement();
  afterFirstSegment(() => {
    if (kind === 'source') mocks.sourceDigest = 'new-source-content';
    else if (kind === 'replacement') mocks.referenceDigest = 'new-reference-content';
    else (mocks.state.nodes as Node<BaseNodeData>[])[0].parentId = 'new-group';
  });
  const { final } = await start();
  expect(final).toMatchObject({ status: 'failed', completedSegments: 1 });
  expect(final?.segmentNodeIds).toEqual([segmentNodes()[0].id]);
  expect(segmentNodes()).toHaveLength(1);
  expect(paidAnalysisCalls()).toHaveLength(1);
  expect(mocks.materials).toHaveBeenCalledOnce();
});

it('rejects a model configuration changed while the initial video probe is pending', async () => {
  let reached = false; let release!: () => void;
  mocks.probeSource.mockImplementationOnce(async () => {
    reached = true; await new Promise<void>((resolve) => { release = resolve; });
    return { duration: 60, width: 1280, height: 720, decodable: true };
  });
  const service = await import('../../../src/services/plugins/pluginVideoReplicaJobService');
  const pending = service.startPluginVideoReplicaJob(context(), request);
  await vi.waitFor(() => expect(reached).toBe(true));
  const config = mocks.state.config as { generalModels: Array<{ modelId?: string }> };
  config.generalModels[0].modelId = 'a-different-video-model';
  release();
  await expect(pending).rejects.toThrow('模型配置已变更');
  expect(mocks.effect).not.toHaveBeenCalled(); expect(mocks.materials).not.toHaveBeenCalled();
  expect(mocks.generate).not.toHaveBeenCalled(); expect(mocks.saved).toEqual([]);
});

it('rejects a source node changed while initial replacement references are being resolved', async () => {
  let reached = false; let release!: () => void;
  mocks.promptMedia.mockImplementationOnce(async () => {
    reached = true; await new Promise<void>((resolve) => { release = resolve; });
    return { references: [], prompt: '角色参考', imageUrls: [], videoUrls: [], audioUrls: [] };
  });
  const service = await import('../../../src/services/plugins/pluginVideoReplicaJobService');
  const pending = service.startPluginVideoReplicaJob(context(), request);
  await vi.waitFor(() => expect(reached).toBe(true));
  (mocks.state.nodes as Node<BaseNodeData>[])[0].data.relativePath = 'other-video.mp4';
  release();
  await expect(pending).rejects.toThrow('源视频或模型配置已变更');
  expect(mocks.effect).not.toHaveBeenCalled(); expect(mocks.materials).not.toHaveBeenCalled();
  expect(mocks.generate).not.toHaveBeenCalled(); expect(mocks.saved).toEqual([]);
});

it.each(['source-video', 'source-audio'] as const)('checks captured %s contents before the next paid analysis', async (type) => {
  let changedPath: string | undefined;
  afterFirstSegment(() => {
    const media = (mocks.state.nodes as Node<BaseNodeData>[]).find((node) => node.id !== 'source' && node.data.type === type)!;
    changedPath = media.data.filePath;
    if (!changedPath) throw new Error('missing prepared media file');
    mocks.fileDigests.set(changedPath, 'externally-overwritten-content');
  });
  const { final } = await start();
  expect(changedPath).toBeDefined();
  expect(mocks.fingerprint.mock.calls.filter(([path]) => path === changedPath).length).toBeGreaterThan(1);
  expect(final).toMatchObject({ status: 'failed', completedSegments: 1 });
  expect(final?.error).toContain('素材文件已变更');
  expect(paidAnalysisCalls()).toHaveLength(1);
  expect(segmentNodes()).toHaveLength(1);
});

it('discards a late second analysis if the first control video was overwritten while waiting', async () => {
  let release!: () => void;
  mocks.effect.mockImplementation(async ({ effect }: { effect: PluginNodeHostEffect }) => {
    if (effect.type === 'model.generate' && paidAnalysisCalls().length === 2) {
      await new Promise<void>((resolve) => { release = resolve; });
    }
    return hostEffectResult(effect);
  });
  const service = await import('../../../src/services/plugins/pluginVideoReplicaJobService');
  const summary = await service.startPluginVideoReplicaJob(context(), request);
  if (!('jobId' in summary)) throw new Error('missing job');
  await vi.waitFor(() => expect(paidAnalysisCalls()).toHaveLength(2));
  const control = (mocks.state.nodes as Node<BaseNodeData>[]).find((node) => node.id !== 'source' && node.data.type === 'source-video')!;
  const originalPath = control.data.filePath!;
  mocks.fileDigests.set(originalPath, 'overwritten-during-provider-wait');
  release();
  await vi.waitFor(() => expect(mocks.saved.at(-1)?.status).toBe('failed'));
  expect(mocks.saved.at(-1)).toMatchObject({ completedSegments: 1, segmentNodeIds: [segmentNodes()[0].id] });
  expect(control.data.filePath).toBe(originalPath);
  expect(mocks.materials).toHaveBeenCalledOnce();
  expect(segmentNodes()).toHaveLength(1);
  expect(segmentNodes()[0].data.status).toBe('idle');
});

it('does not replace a manually generated first output or consume it as input for another segment', async () => {
  const filePath = 'G:/project/manual-output.mp4';
  afterFirstSegment(() => {
    Object.assign(segmentNodes()[0].data, { filePath, videoUrl: 'asset://manual-output.mp4', status: 'success' });
  });
  const { final } = await start();
  expect(final).toMatchObject({ status: 'succeeded', completedSegments: 2 });
  const [first, second] = segmentNodes();
  expect(first.data).toMatchObject({ filePath, videoUrl: 'asset://manual-output.mp4', status: 'success' });
  expect(second.data.status).toBe('idle');
  expect(second.data.videoUrl).toBeUndefined();
  expect((mocks.state.edges as Edge[]).some((edge) => edge.source === first.id)).toBe(false);
  expect(mocks.fingerprint.mock.calls.some(([path]) => path === filePath)).toBe(false);
});
