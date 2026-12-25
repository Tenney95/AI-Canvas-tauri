/** 通用无profile合同保留原ID／所有候选；HTTP、IO及最终视图投递均为隔离替身。 */
import { createHash, webcrypto } from 'node:crypto';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { CanvasContext } from '../../../src/types/project';
import type { NativeMediaSubmissionPreparation } from '../../../src/types/media';
import type { GeneralModelConfig } from '../../../src/types';
import { createNativeProject, readNativeProjectCapture, saveNativeProjectView } from '../../../src/services/indexedDb/nativeProjectRepository';
import { listNativeMediaTasks, prepareNativeMediaTask, recordNativeMediaSubmission } from '../../../src/services/indexedDb/nativeMediaTaskRepository';
import { PollTaskFailedError } from '../../../src/services/pollTask';
import { runConfiguredModelProtocol } from '../../../src/services/ai/modelProtocolRuntime';
import { nativeMediaProtocolRequestDigest } from '../../../src/services/ai/nativeMedia/nativeModelProtocolTask';
import { buildGoogleImageParts } from '../../../src/services/ai/imageModelTemplates';
import { MINIMAX_BASE_URL, resolveMinimaxExecutionProfile } from '../../../src/services/ai/providers/minimaxModelManifest';
import { resolveCanonicalVideoRequest } from '../../../src/services/ai/videoRequestResolver';
import { CCC_HAPPYWAN_MODEL, CCC_METASO_REFERENCES_SERVER, CCC_METASO_V2_SERVER, CCC_VIDEO_H3_MODEL_ID, CCC_VIDEO_MODEL_MANIFEST } from '../../../src/services/ai/providers/cccVideoModelManifest';

const driver = vi.hoisted(() => ({ context: undefined as CanvasContext | undefined, state: {} as Record<string, unknown>, revision: 0,
  secrets: new Map<string, string>(), fetch: vi.fn(), save: vi.fn(), capture: vi.fn(), deliver: vi.fn() }));
vi.mock('../../../src/services/providerSecretService', async (original) => ({
  ...await original<typeof import('../../../src/services/providerSecretService')>(),
  readAppSecret: async (key: string) => driver.secrets.get(key) ?? null,
  writeAppSecret: async (key: string, value: string) => { driver.secrets.set(key, value); return true; },
}));
vi.mock('../../../src/store/useAppStore', () => ({ useAppStore: { getState: () => driver.state, subscribe: () => () => {} } }));
vi.mock('../../../src/services/projectExecutionContext', async (original) => ({
  ...await original<typeof import('../../../src/services/projectExecutionContext')>(), captureLegacyCanvasContext: () => driver.context,
  isProjectExpectedContextCurrent: (context: CanvasContext) => context.canvasId === driver.context?.canvasId && context.runtimeEpoch === driver.context?.runtimeEpoch,
}));
vi.mock('../../../src/services/ai/nativeMedia/nativeVideoSubmission', () => ({ isNativeVideoSubmissionGuard: () => true,
  captureNativeVideoSubmissionBaseline: async () => ({ inputFingerprint: 'a'.repeat(64), canvasRevision: driver.revision }),
  assertNativeVideoSubmissionInput: async () => {},
}));
vi.mock('../../../src/services/ai/httpTransport', () => ({ corsSafeFetch: driver.fetch, logAiResponse: vi.fn() }));
vi.mock('../../../src/services/fileService', async (original) => ({ ...await original<typeof import('../../../src/services/fileService')>(), persistMediaUrlToProjectData: driver.save }));
vi.mock('../../../src/services/ai/nativeMedia/nativeMediaLocalResult', () => ({ readNativeMediaLocalResult: async () => {}, captureNativeMediaLocalResult: driver.capture,
  withNativeMediaResultStaging: (projectId: string, work: (stage: { projectId: string; directory: string }) => unknown) => work({ projectId, directory: '/staging' }),
  inspectStagedNativeMediaResult: (stage: { projectId: string }, path: string) => driver.capture(stage.projectId, path),
  publishStagedNativeMediaResult: (_stage: unknown, proof: unknown) => proof }));
vi.mock('../../../src/services/ai/nativeMedia/nativeVolcengineRecovery', () => ({ resumeNativeVolcengineTask: driver.deliver }));

import { executeNativeGeneralAsyncTask, resumeNativeGeneralAsyncTask, nativeGeneralTaskIds, nativeGeneralTaskUrls } from '../../../src/services/ai/nativeMedia/nativeGeneralAsyncTask';

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory()); vi.stubGlobal('IDBKeyRange', IDBKeyRange); vi.stubGlobal('crypto', webcrypto);
  driver.secrets.clear(); driver.fetch.mockReset(); driver.deliver.mockReset().mockResolvedValue(undefined);
  driver.save.mockReset().mockImplementation(async (url: string, _canvasId: string, nodeType: string) => ({
    filePath: `/isolated/${createHash('sha256').update(url).digest('hex')}.${nodeType === 'ai-video' ? 'mp4' : 'wav'}`, assetUrl: 'asset://synthetic',
  }));
  driver.capture.mockReset().mockImplementation(async (_canvasId: string, path: string) => {
    const filename = path.split('/').at(-1)!;
    return { relativePath: `media/${filename}`, sha256: filename.split('.')[0], bytes: 10 };
  });
});
afterEach(() => vi.unstubAllGlobals());
async function fixture(category: 'audio' | 'video' | 'image' = 'audio', prefix: 'ai' | 'source' = 'ai') {
  const nodeType = `${prefix}-${category}` as const;
  const modelName = `remote-${category}`;
  const resultField = `${category}s` as const;
  const root = await createNativeProject({ name: '通用媒体隔离项目' });
  const { canvas } = await saveNativeProjectView({ projectId: root.project.id, canvasId: root.canvas!.id, episodeId: null,
    expectedProjectEpoch: root.project.epoch, expectedCanvasEpoch: root.canvas!.epoch, expectedCanvasRevision: 0,
    document: { nodes: [{ id: category, type: nodeType, position: { x: 0, y: 0 }, data: { type: nodeType, model: 'general/model', prompt: '合成输入' } }], edges: [], groups: [] } });
  const context: CanvasContext = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, projectId: root.project.id, canvasId: canvas.id,
    projectEpoch: root.project.epoch, canvasEpoch: canvas.epoch, canvasRevision: canvas.revision, episodeId: null, runtimeEpoch: 'initial-view' };
  driver.context = context; driver.revision = canvas.revision;
  driver.state = { currentProjectId: canvas.id, projectExecutionContext: context, nodes: canvas.nodes,
    beginNativeMediaSubmissionPreparation: async (expected: CanvasContext): Promise<NativeMediaSubmissionPreparation> => {
      const captured = structuredClone(expected); let released = false;
      const assertCurrent = () => {
        const current = driver.context;
        if (released || !current || captured.projectId !== current.projectId || captured.canvasId !== current.canvasId
          || captured.runtimeEpoch !== current.runtimeEpoch) throw new Error('隔离准备上下文已变化');
      };
      assertCurrent();
      const capture = await readNativeProjectCapture(captured.projectId), savedCanvas = capture!.aggregate.canvases.find((item) => item.id === captured.canvasId)!;
      const { canvas: saved } = await saveNativeProjectView({ projectId: captured.projectId, canvasId: captured.canvasId, episodeId: captured.episodeId,
        expectedProjectEpoch: captured.projectEpoch, expectedCanvasEpoch: captured.canvasEpoch, expectedCanvasRevision: savedCanvas.revision,
        document: { nodes: savedCanvas.nodes, edges: savedCanvas.edges, groups: savedCanvas.groups } });
      driver.revision = saved.revision; assertCurrent();
      return { context: captured, canvasRevision: saved.revision, assertCurrent, release: () => { released = true; } };
    },
    config: { providers: { custom: { apiKey: 'synthetic-key', baseUrl: 'https://general.example/v1' } },
      generalModels: [{ id: 'model', name: '合成媒体', modelId: modelName, category, providerConfigId: 'custom' }] } };
  return { context, input: { apiKey: 'synthetic-key', baseUrl: 'https://general.example/v1', modelName, prompt: '合成输入',
    resultField, providerConfigId: 'custom', nodeId: category, modelRef: 'general/model', beforeSubmit: async () => {} } };
}

it.each([422, 504])('MiniMax 原生提交 HTTP %i 区分确认拒绝与结果未知', async (status) => {
  const { context, input } = await fixture('video');
  const modelId = 'MiniMax-H3-Max';
  const model: GeneralModelConfig = { id: 'model', modelId, name: modelId, category: 'video', providerConfigId: input.providerConfigId,
    executionProfile: resolveMinimaxExecutionProfile(modelId) };
  driver.state.config = { providers: { [input.providerConfigId]: { catalogId: 'minimax', baseUrl: MINIMAX_BASE_URL, apiKey: 'synthetic-key' } },
    generalModels: [model] };
  driver.fetch.mockResolvedValueOnce(Response.json({ error: { message: 'upstream private text https://example.com/private (1026)' } }, { status }));

  const result = runConfiguredModelProtocol({ model, category: 'video', nodeId: input.nodeId, beforeSubmit: input.beforeSubmit,
    variables: { model: modelId, prompt: input.prompt, duration: 10, seedanceResolution: '480P', aspectRatio: '16:9',
      referenceImageUrls: [], referenceVideoUrls: [], referenceAudioUrls: [] } });
  if (status === 422) {
    await expect(result).rejects.toMatchObject({ name: 'ModelProtocolHttpError', status: 422, definitiveFailure: true,
      message: 'MiniMax 请求失败（HTTP 422，业务码 1026）：输入内容未通过平台审核' });
  } else await expect(result).rejects.toMatchObject({ name: 'NativeMediaTaskPending', remoteTaskKnown: false });
  const [record] = await listNativeMediaTasks(context.projectId);
  expect(record.status).toBe(status === 422 ? 'failed' : 'outcome-unknown');
  expect(record.remoteTaskId).toBeUndefined();
  expect(driver.fetch.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
    [`${MINIMAX_BASE_URL}/v2/video_generation`, 'POST'],
  ]);
  expect(driver.deliver).not.toHaveBeenCalled();
});

it.each([401, 403, 504])('声明式中转提交 HTTP %i 与原回执一致，明确拒绝时返回脱敏错误', async (status) => {
  const { context, input } = await fixture();
  const model: GeneralModelConfig = { id: 'model', modelId: 'remote-audio', name: '测试音频', category: 'audio', providerConfigId: 'custom',
    executionProfile: { preset: 'custom', protocol: { version: 2, mode: 'sync',
      submit: { method: 'POST', path: '/generate' }, response: { type: 'json', result: { urlPath: 'url' } } } } };
  driver.fetch.mockResolvedValueOnce(Response.json({ error: { message: `access denied for ${input.apiKey}` } }, { status }));
  const result = runConfiguredModelProtocol({ model, category: 'audio', nodeId: input.nodeId, beforeSubmit: input.beforeSubmit, variables: {} });
  if (status === 504) {
    await expect(result).rejects.toMatchObject({ name: 'NativeMediaTaskPending', remoteTaskKnown: false });
  } else {
    await expect(result).rejects.toMatchObject({ name: 'ModelProtocolHttpError', status, definitiveFailure: true,
      message: expect.stringContaining('access denied') });
    await expect(result).rejects.toHaveProperty('message', expect.not.stringContaining(input.apiKey));
  }
  const [record] = await listNativeMediaTasks(context.projectId);
  expect(record.status).toBe(status === 504 ? 'outcome-unknown' : 'failed');
  expect(record.remoteTaskId).toBeUndefined();
  expect(driver.fetch).toHaveBeenCalledOnce(); expect(driver.deliver).not.toHaveBeenCalled();
});

it.each([413, 504])('自定义视频提交一次并区分 HTTP %i 的明确拒绝与状态未知', async (status) => {
  const { context, input } = await fixture('video', status === 504 ? 'source' : 'ai');
  const model: GeneralModelConfig = {
    id: 'model', modelId: input.modelName, name: '自建视频', category: 'video', providerConfigId: 'custom',
    executionProfile: { preset: 'custom', protocol: { version: 2, mode: 'async',
      submit: { method: 'POST', path: '/generate', body: { model: '{{model}}', reference_video: '{{referenceVideoUrl}}' } },
      response: { type: 'json', taskIdPath: 'id' },
      poll: { method: 'GET', path: '/tasks/{{submit.id}}', retry: { maxRetries: 0 },
        response: { statusPath: 'status', successValues: ['completed'], failureValues: ['failed'], result: { urlPath: 'url' } } },
    } },
  };
  driver.state.config = { providers: { custom: { baseUrl: input.baseUrl, apiKey: input.apiKey } }, generalModels: [model] };
  const inlineVideo = `data:video/mp4;base64,${'A'.repeat(status === 413 ? 32 * 1024 * 1024 : 16)}`;
  // 413 用例的四个兼容入口累计超过旧指纹容量，实际请求只映射一份。
  if (status === 413) expect(inlineVideo.length * 4).toBeGreaterThan(128 * 1024 * 1024);
  const videoUrls = [inlineVideo];
  driver.fetch.mockImplementationOnce(async (url: string, init?: RequestInit) => {
    expect(url).toBe(`${input.baseUrl}/generate`);
    expect(init?.method).toBe('POST');
    const body = JSON.parse(init?.body as string) as { model: string; reference_video: string };
    expect(body.model).toBe(model.modelId);
    expect(body.reference_video === inlineVideo).toBe(true);
    expect((await listNativeMediaTasks(context.projectId))[0]).toMatchObject({
      status: 'outcome-unknown', requestFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    if (status === 504) return new Response('', { status });
    return Response.json({ error: { message: `上游不支持提交该参考视频 ${input.apiKey}` } }, { status });
  });

  const result = runConfiguredModelProtocol({ model, category: 'video', nodeId: input.nodeId, beforeSubmit: input.beforeSubmit,
    variables: { model: model.modelId, videoUrls, referenceVideoUrls: videoUrls, referenceVideoUrl: inlineVideo,
      inlineReferences: [inlineVideo], seedanceContent: [{ type: 'video_url', video_url: { url: inlineVideo }, role: 'reference_video' }] },
  });
  if (status === 413) {
    await expect(result).rejects.toMatchObject({ name: 'ModelProtocolHttpError', status, definitiveFailure: true,
      message: expect.stringContaining('上游不支持提交该参考视频') });
    await expect(result).rejects.toHaveProperty('message', expect.not.stringContaining(input.apiKey));
  } else await expect(result).rejects.toMatchObject({ name: 'NativeMediaTaskPending', remoteTaskKnown: false });

  const receipts = await listNativeMediaTasks(context.projectId);
  expect(receipts).toHaveLength(1);
  expect(receipts[0].status).toBe(status === 413 ? 'failed' : 'outcome-unknown');
  expect(receipts[0].targetNodeType).toBe(status === 504 ? 'source-video' : undefined);
  expect(receipts[0].remoteTaskId).toBeUndefined();
  expect(driver.fetch).toHaveBeenCalledOnce();
  expect(driver.deliver).not.toHaveBeenCalled();
});

it('原始图片节点的 Google 请求按去重摘要绑定原图，状态未知时保留同一回执', async () => {
  const { context, input } = await fixture('image', 'source');
  const model: GeneralModelConfig = { id: 'model', modelId: input.modelName, name: '自定义生图', category: 'image',
    providerConfigId: 'custom', executionProfile: { preset: 'custom', protocol: { version: 2, mode: 'sync',
      submit: { method: 'POST', path: '/generate', body: { parts: '{{googleImageParts}}' } },
      response: { type: 'json', result: { urlPath: 'url' } } } } };
  const imageUrls = ['data:image/png;base64,YQ==', 'data:image/jpeg;base64,Yg=='];
  const variables = { imageUrls, inlineReferences: [...imageUrls], googleImageParts: buildGoogleImageParts(input.prompt, imageUrls) };
  driver.state.config = { providers: { custom: { baseUrl: input.baseUrl, apiKey: input.apiKey } }, generalModels: [model] };
  driver.fetch.mockResolvedValueOnce(new Response('', { status: 504 }));
  await expect(runConfiguredModelProtocol({ model, category: 'image', nodeId: input.nodeId, beforeSubmit: input.beforeSubmit, variables }))
    .rejects.toMatchObject({ name: 'NativeMediaTaskPending' });
  expect(driver.fetch).toHaveBeenCalledOnce();
  expect(await listNativeMediaTasks(context.projectId)).toMatchObject([{ targetNodeType: 'source-image', status: 'outcome-unknown',
    requestFingerprint: await nativeMediaProtocolRequestDigest(variables) }]);
});

it('完整解析多个原ID与每项多个URL，不能悄悄省略无效候选', () => {
  expect(nativeGeneralTaskIds({ data: [{ task_id: 'original-a' }, { task_id: 'original-b' }], task_id: 'original-a' })).toEqual(['original-a', 'original-b']);
  expect(nativeGeneralTaskUrls({ result: { audios: [{ url: ['https://cdn.example/a.wav', 'https://cdn.example/b.wav'] }, { url: 'https://cdn.example/c.wav' }] } }, 'audios')).toHaveLength(3);
  expect(nativeGeneralTaskUrls({ data: [{ url: ['https://cdn.example/a.png', 'https://cdn.example/b.png'] }, { b64_json: 'AQID' }] }, 'images')).toHaveLength(3);
  expect(() => nativeGeneralTaskUrls({ audios: [{ url: 'https://cdn.example/a.wav' }, {}] }, 'audios')).toThrow('候选');
});

it.each(['none', 'bearer'] as const)('声明式异步模型按原 %s 鉴权首次查询，重开续取只使用原任务', async (auth) => {
  const { context, input } = await fixture();
  const model: GeneralModelConfig = { id: 'model', modelId: 'remote-audio', name: '自建音频', category: 'audio', providerConfigId: 'custom',
    executionProfile: { preset: 'custom', protocol: { version: 2, mode: 'async', ...(auth === 'none' ? { auth: { type: 'none' } } : {}),
      submit: { method: 'POST', path: '/generate' }, response: { type: 'json', taskIdPath: 'id' },
      poll: { method: 'GET', path: '/tasks/{{submit.id}}', retry: { maxRetries: 0 },
        response: { statusPath: 'status', successValues: ['completed'], failureValues: ['failed'], result: { urlPath: 'url' } } } } } };
  const provider = { baseUrl: input.baseUrl, apiKey: auth === 'none' ? '' : input.apiKey };
  driver.state.config = { providers: { custom: provider }, generalModels: [model] };
  const { resumeNativeVolcengineTask } = await vi.importActual<typeof import('../../../src/services/ai/nativeMedia/nativeVolcengineRecovery')>('../../../src/services/ai/nativeMedia/nativeVolcengineRecovery');
  driver.deliver.mockImplementationOnce(resumeNativeVolcengineTask);
  driver.fetch.mockResolvedValueOnce(Response.json({ id: 'original' }))
    .mockResolvedValueOnce(new Response('', { status: 504 }))
    .mockResolvedValueOnce(Response.json({ status: 'completed', url: `${input.baseUrl}/audio.wav` }));
  await expect(runConfiguredModelProtocol({ model, category: 'audio', nodeId: input.nodeId, beforeSubmit: input.beforeSubmit, variables: {} }))
    .rejects.toMatchObject({ name: 'NativeMediaTaskPending', remoteTaskKnown: true });
  const [receipt] = await listNativeMediaTasks(context.projectId);
  expect(receipt).toMatchObject({ status: 'submitted', remoteTaskId: 'original' });
  expect(driver.fetch).toHaveBeenCalledTimes(2);

  driver.context = { ...context, runtimeEpoch: 'after-restart' };
  driver.state.commitNativeMediaResult = vi.fn();
  if (auth === 'bearer') {
    provider.apiKey = '';
    await expect(resumeNativeVolcengineTask(receipt.operationId)).rejects.toThrow('API Key');
    expect(driver.fetch).toHaveBeenCalledTimes(2);
    provider.apiKey = 'updated-key';
  }
  await resumeNativeVolcengineTask(receipt.operationId);
  const query = `${input.baseUrl}/tasks/original`, originalHeader = auth === 'none' ? null : `Bearer ${input.apiKey}`;
  expect(driver.fetch.mock.calls.map(([url, init]) => [url, init.method, new Headers(init.headers).get('Authorization')])).toEqual([
    [`${input.baseUrl}/generate`, 'POST', originalHeader], [query, 'GET', originalHeader], [query, 'GET', auth === 'none' ? null : 'Bearer updated-key'],
  ]);
  expect(driver.save).toHaveBeenCalledExactlyOnceWith(`${input.baseUrl}/audio.wav`, context.canvasId, 'ai-audio', expect.any(String),
    expect.objectContaining({ mediaDownloadAccess: expect.objectContaining({ auth: { type: auth } }) }));
  expect(driver.state.commitNativeMediaResult).toHaveBeenCalledOnce();
});

it('正常提交在POST前已有未知意图，所有原task和候选保存后自动投递', async () => {
  const { context, input } = await fixture();
  driver.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      expect((await listNativeMediaTasks(context.projectId))[0].status).toBe('outcome-unknown');
      return Response.json({ data: [{ task_id: 'task-a' }, { task_id: 'task-b' }] });
    }
    return Response.json({ data: { status: 'completed', result: { audios: [{ url: `${url.includes('task-a') ? 'https://cdn.example/a' : 'https://cdn.example/b'}.wav` }] } } });
  });
  await expect(executeNativeGeneralAsyncTask(input)).rejects.toMatchObject({ name: 'NativeMediaTaskDelivered' });
  const [record] = await listNativeMediaTasks(context.projectId);
  expect(record.pollContext).toEqual({ taskIds: ['task-a', 'task-b'] }); expect(record.localResults).toHaveLength(2);
  expect(record.completion).toEqual({ taskCount: 2, failedTasks: 0 }); expect(driver.deliver).toHaveBeenCalledWith(record.operationId, expect.any(AbortSignal));
  expect(driver.fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
});
it.each(['general', 'apimart'])('%s 续查前一个任务失败时，后一个任务的各候选继续使用原回执', async (provider) => {
  const { context, input } = await fixture('video');
  const urls = ['https://cdn.example/a.mp4', 'https://cdn.example/b.mp4', 'https://cdn.example/c.mp4'];
  const taskIds = ['task-a', 'task-b'];
  const query = provider === 'general'
    ? vi.spyOn(await import('../../../src/services/ai/asyncMediaResult'), 'queryCompatibleMediaTask')
    : vi.spyOn(await import('../../../src/services/ai/apimartVideoResult'), 'queryApimartVideoResult');
  query.mockResolvedValueOnce(urls.slice(0, 1)).mockResolvedValueOnce(urls.slice(1))
    .mockRejectedValueOnce(new PollTaskFailedError()).mockResolvedValueOnce(urls.slice(1));
  driver.save.mockImplementation(async (url: string) => {
    if (driver.save.mock.calls.length === 3) throw new Error('本机写入中断');
    return { filePath: `/isolated/${createHash('sha256').update(url).digest('hex')}.mp4` };
  });
  if (provider === 'general') {
    driver.fetch.mockResolvedValueOnce(Response.json({ data: taskIds.map((task_id) => ({ task_id })) }));
    await expect(executeNativeGeneralAsyncTask(input)).rejects.toMatchObject({ name: 'NativeMediaTaskPending' });
    const [record] = await listNativeMediaTasks(context.projectId);
    await resumeNativeGeneralAsyncTask(record.operationId);
  } else {
    driver.state.config = { providers: { apimart: { apiKey: input.apiKey, baseUrl: input.baseUrl } } };
    driver.state.commitNativeMediaResult = vi.fn();
    const { resumeNativeVolcengineTask } = await vi.importActual<typeof import('../../../src/services/ai/nativeMedia/nativeVolcengineRecovery')>('../../../src/services/ai/nativeMedia/nativeVolcengineRecovery');
    const record = await prepareNativeMediaTask({ context, operationId: crypto.randomUUID(), nodeId: input.nodeId,
      providerConfigId: 'apimart', providerBase: input.baseUrl, inputFingerprint: 'a'.repeat(64), sourceCanvasRevision: context.canvasRevision, category: 'video' });
    await recordNativeMediaSubmission(record.operationId, record.lease, { taskId: taskIds[0], pollContext: { taskIds } });
    await expect(resumeNativeVolcengineTask(record.operationId)).rejects.toThrow('本机写入中断');
    await resumeNativeVolcengineTask(record.operationId);
  }
  expect(driver.save.mock.calls.map(([url]) => url)).toEqual([...urls, ...urls.slice(1)]);
  const keys = driver.save.mock.calls.map(([, , , , options]) => options.nativePublicationKey);
  expect(keys.every((key) => /^[a-f0-9]{64}$/.test(key))).toBe(true);
  expect(new Set(keys).size).toBe(3);
  expect(keys.slice(3)).toEqual(keys.slice(1, 3));
});
it('视频已有回执的查询超时保留可识别的原因，不向节点暴露查询详情', async () => {
  const { input } = await fixture('video');
  const taskId = process.env.NATIVE_TEST_NONCE ?? crypto.randomUUID();
  driver.fetch.mockResolvedValueOnce(Response.json({ data: [{ task_id: taskId }] }))
    .mockResolvedValueOnce(new Response('', { status: 504 }));
  const failure = await executeNativeGeneralAsyncTask(input).catch((error: unknown) => error);
  expect(failure).toMatchObject({ name: 'NativeMediaTaskPending', remoteTaskKnown: true,
    cause: expect.objectContaining({ name: 'PollTimeoutError' }), message: expect.not.stringContaining(taskId) });
  expect(driver.fetch.mock.calls.map(([url, init]) => [url, init.method])).toEqual([
    [`${input.baseUrl}/videos/generations`, 'POST'], [`${input.baseUrl}/tasks/${taskId}?language=zh`, 'GET'],
  ]);
  if (process.env.NATIVE_TEST_NONCE) console.info('NATIVE_VIDEO', driver.fetch.mock.calls[1][0]);
});
it('原生视频首查返回明确失败时终止恢复，不再次提交', async () => {
  const { context, input } = await fixture('video');
  driver.fetch.mockResolvedValueOnce(Response.json({ data: [{ task_id: 'failed-video' }] }))
    .mockResolvedValueOnce(Response.json({ data: { status: 'failed' } }));
  await expect(executeNativeGeneralAsyncTask(input)).rejects.toMatchObject({ name: 'PollTaskFailedError' });
  const [receipt] = await listNativeMediaTasks(context.projectId);
  expect(receipt).toMatchObject({ status: 'failed', remoteTaskId: 'failed-video' });
  expect(driver.fetch.mock.calls.map(([, init]) => init.method)).toEqual(['POST', 'GET']);
  expect(driver.deliver).not.toHaveBeenCalled();
});
it('原生视频查询超时后只用原连接和原 ID 续查，无第二次 POST', async () => {
  const { context, input } = await fixture('video');
  const taskId = `original-video-${crypto.randomUUID()}`;
  const outputUrl = 'https://cdn.example/video.mp4?signature=a,b';
  driver.fetch
    .mockResolvedValueOnce(Response.json({ data: [{ task_id: taskId }] }))
    .mockResolvedValueOnce(new Response('', { status: 504 }))
    .mockResolvedValueOnce(Response.json({ data: { status: 'completed', result: { videos: [{ url: outputUrl }] } } }));

  await expect(executeNativeGeneralAsyncTask(input))
    .rejects.toMatchObject({ name: 'NativeMediaTaskPending', remoteTaskKnown: true });
  const [receipt] = await listNativeMediaTasks(context.projectId);
  expect(receipt).toMatchObject({ status: 'submitted', remoteTaskId: taskId, pollContext: { taskIds: [taskId] } });
  expect(driver.save).not.toHaveBeenCalled();

  await resumeNativeGeneralAsyncTask(receipt.operationId);

  const queryUrl = `${input.baseUrl}/tasks/${taskId}?language=zh`;
  expect(driver.fetch.mock.calls.map(([url, init]) => [url, init.method, init.headers.Authorization])).toEqual([
    [`${input.baseUrl}/videos/generations`, 'POST', 'Bearer synthetic-key'],
    [queryUrl, 'GET', 'Bearer synthetic-key'],
    [queryUrl, 'GET', 'Bearer synthetic-key'],
  ]);
  expect(driver.save).toHaveBeenCalledExactlyOnceWith(outputUrl, context.canvasId, 'ai-video', '原通用产物 1', expect.any(Object));
  expect(driver.deliver).toHaveBeenCalledExactlyOnceWith(receipt.operationId, expect.any(AbortSignal));
});
it('原生音频查询超时后使用原 ID 续查并保存完整的有序候选', async () => {
  const { context, input } = await fixture();
  const taskId = `original-audio-${crypto.randomUUID()}`;
  const urls = ['https://cdn.example/one.mp3?signature=a,b', 'https://cdn.example/two.mp3?signature=c,d'];
  driver.fetch
    .mockResolvedValueOnce(Response.json({ data: [{ task_id: taskId }] }))
    .mockResolvedValueOnce(new Response('', { status: 504 }))
    .mockResolvedValueOnce(Response.json({ data: { status: 'completed', result: { audios: [{ url: urls }] } } }));

  await expect(executeNativeGeneralAsyncTask(input))
    .rejects.toMatchObject({ name: 'NativeMediaTaskPending', remoteTaskKnown: true });
  const [receipt] = await listNativeMediaTasks(context.projectId);
  expect(receipt).toMatchObject({ status: 'submitted', remoteTaskId: taskId, pollContext: { taskIds: [taskId] } });
  expect(driver.save).not.toHaveBeenCalled();

  await resumeNativeGeneralAsyncTask(receipt.operationId);

  const queryUrl = `${input.baseUrl}/tasks/${taskId}?language=zh`;
  expect(driver.fetch.mock.calls.map(([url, init]) => [url, init?.method ?? 'GET', init?.headers.Authorization])).toEqual([
    [`${input.baseUrl}/audio/generations`, 'POST', 'Bearer synthetic-key'],
    [queryUrl, 'GET', 'Bearer synthetic-key'],
    [queryUrl, 'GET', 'Bearer synthetic-key'],
  ]);
  expect(driver.save.mock.calls.map(([url, canvasId, type]) => [url, canvasId, type])).toEqual(
    urls.map((url) => [url, context.canvasId, 'ai-audio']),
  );
  const [delivered] = await listNativeMediaTasks(context.projectId);
  expect(delivered.localResults).toHaveLength(urls.length);
  expect(driver.deliver).toHaveBeenCalledExactlyOnceWith(receipt.operationId, expect.any(AbortSignal));
});

it('一个原任务失败时仍保存其余全部已确认候选，并单独冻结失败计数', async () => {
  const { context, input } = await fixture();
  driver.fetch.mockImplementation(async (url: string, init?: RequestInit) => init?.method === 'POST'
    ? Response.json({ data: [{ task_id: 'task-good' }, { task_id: 'task-bad' }] })
    : url.includes('task-bad') ? Response.json({ status: 'failed' }) : Response.json({ status: 'completed', result: { audios: [{ url: ['https://cdn.example/a.wav', 'https://cdn.example/b.wav'] }] } }));
  await expect(executeNativeGeneralAsyncTask(input)).rejects.toMatchObject({ name: 'NativeMediaTaskDelivered', partial: true, resultCount: 2 });
  const [record] = await listNativeMediaTasks(context.projectId);
  expect(record.localResults).toHaveLength(2); expect(record.completion).toEqual({ taskCount: 2, failedTasks: 1 });
  expect(record.pollContext).toEqual({ taskIds: ['task-good', 'task-bad'] });
});
it('inline同步响应切集后先保存原根，重启无Key仅交付缓存且不伪造远端ID', async () => {
  const { context, input } = await fixture();
  driver.fetch.mockImplementation(async () => { driver.context = { ...context, runtimeEpoch: 'switched-view' };
    return Response.json({ data: [{ url: 'https://cdn.example/a.wav' }, { url: 'https://cdn.example/b.wav' }] }); });
  await expect(executeNativeGeneralAsyncTask(input)).rejects.toMatchObject({ name: 'NativeMediaTaskPending' });
  const [record] = await listNativeMediaTasks(context.projectId);
  expect(record.submissionKind).toBe('sync'); expect(record.remoteTaskId).toBeUndefined(); expect(record.localResults).toHaveLength(2);
  expect(driver.deliver).not.toHaveBeenCalled();
  driver.context = { ...context, runtimeEpoch: 'after-restart' }; driver.state.config = { providers: {}, generalModels: [] };
  await resumeNativeGeneralAsyncTask(record.operationId);
  expect(driver.deliver).toHaveBeenCalledWith(record.operationId, undefined); expect(driver.fetch).toHaveBeenCalledOnce();
});
it('提交结果未知时保留原操作，续接不会重新POST', async () => {
  const { context, input } = await fixture(); driver.fetch.mockRejectedValue(new Error('network unavailable'));
  await expect(executeNativeGeneralAsyncTask(input)).rejects.toMatchObject({ name: 'NativeMediaTaskPending' });
  const [record] = await listNativeMediaTasks(context.projectId); expect(record.status).toBe('outcome-unknown');
  await expect(resumeNativeGeneralAsyncTask(record.operationId)).rejects.toThrow('未知'); expect(driver.fetch).toHaveBeenCalledOnce();
});

it('声明式同步中转下载中断后重开原画布仅续存剩余签名链接，账本不暴露链接或 Key', async () => {
  const { context, input } = await fixture();
  const model: GeneralModelConfig = { id: 'model', modelId: 'sync-audio', name: '同步音频', category: 'audio', providerConfigId: 'custom',
    executionProfile: { preset: 'custom', protocol: { version: 2, mode: 'sync',
      submit: { method: 'POST', path: '/generate' }, response: { type: 'json', result: { urlPath: 'data.*.url' } } } } };
  const urls = ['https://cdn.example/a.wav?signature=first-private', 'https://cdn.example/b.wav?signature=second-private'];
  driver.fetch.mockResolvedValueOnce(Response.json({ data: urls.map((url) => ({ url })) }));
  const save = driver.save.getMockImplementation()!;
  driver.save.mockImplementationOnce(save).mockRejectedValueOnce(new Error('下载中断'));
  await expect(runConfiguredModelProtocol({ model, category: 'audio', nodeId: input.nodeId, beforeSubmit: input.beforeSubmit, variables: {} }))
    .rejects.toMatchObject({ name: 'NativeMediaTaskPending', remoteTaskKnown: true, localResultAvailable: false });
  const [partial] = await listNativeMediaTasks(context.projectId);
  expect(partial).toMatchObject({ status: 'submitted', syncDownload: { count: 2, saved: [{ category: 'audio' }] } });
  expect(partial.remoteTaskId).toBeUndefined(); expect(partial.localResults).toBeUndefined();
  for (const secret of ['cdn.example', 'first-private', 'second-private', 'synthetic-key']) expect(JSON.stringify(partial)).not.toContain(secret);
  const { saveNativeSyncDownload, prepareNativeSyncDownload } = await import('../../../src/services/ai/nativeMedia/nativeSyncMediaDownload');
  await expect(saveNativeSyncDownload({ ...partial, operationId: crypto.randomUUID() })).rejects.toThrow();
  const access = { providerConfigId: 'custom', origin: 'https://general.example' };
  await expect(prepareNativeSyncDownload(partial, ['https://general.example/result?key=synthetic-key'], access, input.apiKey)).resolves.toBe(partial);
  expect(driver.save).toHaveBeenCalledTimes(2);
  const { describeNativeMediaRecovery } = await import('../../../src/services/ai/nativeMedia/nativeMediaRecoverySummary');
  expect(describeNativeMediaRecovery(partial)).toMatchObject({ canResume: true, resultCount: 1, expectedCount: 2, cachedOnly: false });
  driver.context = { ...context, runtimeEpoch: 'restart' };
  driver.state.messages = [];
  const project = vi.fn();
  driver.state.commitNativeMediaResult = project;
  const { resumeNativeVolcengineTask } = await vi.importActual<typeof import('../../../src/services/ai/nativeMedia/nativeVolcengineRecovery')>('../../../src/services/ai/nativeMedia/nativeVolcengineRecovery');
  driver.save.mockRejectedValueOnce(new Error('签名链接暂不可用'));
  await expect(resumeNativeVolcengineTask(partial.operationId)).rejects.toThrow();
  expect(project).not.toHaveBeenCalled();
  await resumeNativeVolcengineTask(partial.operationId);
  const [complete] = await listNativeMediaTasks(context.projectId);
  expect(complete.syncDownload).toBeUndefined(); expect(complete.localResults).toHaveLength(2);
  expect(project).toHaveBeenCalledOnce();
  expect(driver.save.mock.calls.map(([url]) => url)).toEqual([urls[0], urls[1], urls[1], urls[1]]);
  expect(driver.fetch.mock.calls.map(([, init]) => init.method)).toEqual(['POST']);
});

it('CCC H3 本地提交仅发生一次，原生回执按同一远端 ID 脱敏续查', async () => {
  const { context, input } = await fixture('video');
  const cccBase = 'https://cccapi.cn/v1';
  const manifest = CCC_VIDEO_MODEL_MANIFEST.find((entry) => entry.id === CCC_VIDEO_H3_MODEL_ID)!;
  const model: GeneralModelConfig = { id: 'model', modelId: manifest.id, name: manifest.name, category: 'video',
    providerConfigId: input.providerConfigId, executionProfile: manifest.executionProfile };
  driver.state.config = { providers: { [input.providerConfigId]: { catalogId: 'cccapi', cccGroup: '视频',
    baseUrl: cccBase, apiKey: input.apiKey } }, generalModels: [model] };
  const { resumeNativeVolcengineTask } = await vi.importActual<typeof import('../../../src/services/ai/nativeMedia/nativeVolcengineRecovery')>('../../../src/services/ai/nativeMedia/nativeVolcengineRecovery');
  driver.deliver.mockImplementationOnce(resumeNativeVolcengineTask);
  driver.fetch.mockResolvedValueOnce(Response.json({ error: { message: 'no result' } }, { status: 404 }));
  const staged = { transport: 'ccc-h3' as const, references: [], release: vi.fn(),
    fingerprint: vi.fn().mockResolvedValue('b'.repeat(64)),
    submit: vi.fn().mockResolvedValue(Response.json({ request_id: 'ccc-original-id' })) };
  await expect(runConfiguredModelProtocol({
    model, category: 'video', nodeId: input.nodeId, beforeSubmit: input.beforeSubmit, assertConnectionCurrent: vi.fn(), relayonUpload: staged,
    variables: { model: manifest.id, prompt: input.prompt, duration: 6, seedanceResolution: '720p', aspectRatio: '16:9',
      inlineReferences: { firstFrame: { url: 'relayon-file:0:image/png' } } },
  })).rejects.toMatchObject({ name: 'NativeMediaTaskPending', remoteTaskKnown: true });
  expect(staged.submit).toHaveBeenCalledExactlyOnceWith(cccBase + '/videos/references/generations',
    expect.objectContaining({ method: 'POST' }), expect.anything(), expect.anything());
  expect(driver.fetch).toHaveBeenCalledExactlyOnceWith(cccBase + '/videos/ccc-original-id',
    expect.objectContaining({ method: 'GET' }), { sensitive: true });
  const [receipt] = await listNativeMediaTasks(context.projectId);
  expect(receipt).toMatchObject({ status: 'submitted', remoteTaskId: 'ccc-original-id' });
  expect(JSON.stringify(receipt)).not.toContain('relayon-file:');
  expect(driver.save).not.toHaveBeenCalled();
});

it.each([
  ['capability-404', 404, 'receipt', CCC_HAPPYWAN_MODEL, '720p'],
  ['unquoted-tier', 200, 'not-sent', CCC_HAPPYWAN_MODEL, '720p'],
  ['receipt', 200, 'receipt', CCC_HAPPYWAN_MODEL, '720p'],
  ['owned-content', 200, 'done', CCC_HAPPYWAN_MODEL, '720p'],
  ['mismatched-content', 200, 'mismatched', CCC_HAPPYWAN_MODEL, '720p'],
  ['redirect-307', 200, 307, CCC_HAPPYWAN_MODEL, '720p'],
  ['redirect-308', 200, 308, CCC_HAPPYWAN_MODEL, '720p'],
  ['reply-lost/404', 200, 'lost', CCC_HAPPYWAN_MODEL, '720p'],
  ['reply-lost/recovered', 200, 'recovered', CCC_HAPPYWAN_MODEL, '720p'],
  ['reply-lost/unknown', 200, 'unknown', CCC_HAPPYWAN_MODEL, '720p'],
  ['submit-422', 200, 422, CCC_HAPPYWAN_MODEL, '720p'],
  ['seedance-2.0-mini', 200, 'receipt', 'seedance-2.0-mini', '480p'],
  ['seedance-2.0-fast', 200, 'receipt', 'seedance-2.0-fast', '720p'],
  ['seedance-2.0', 200, 'receipt', 'seedance-2.0', '1080p'],
  ['seedance-2.0-4k', 200, 'done', 'seedance-2.0', '4k'],
  ['seedance-2.5', 200, 'receipt', 'seedance-2.5', '1080p'],
  ['image-happywan', 200, 'done', CCC_HAPPYWAN_MODEL, '480p'],
  ['image-seedance-2.0-mini', 200, 'receipt', 'seedance-2.0-mini', '480p'],
  ['image-seedance-2.0-fast', 200, 'receipt', 'seedance-2.0-fast', '720p'],
  ['image-seedance-2.5', 200, 'receipt', 'seedance-2.5', '1080p'],
  ['image-seedance-2.0', 200, 'done', 'seedance-2.0', '4k'],
  ['image-unavailable', 200, 'not-sent', 'happywan', '720p'],
  ['video-seedance-2.0', 200, 'done', 'seedance-2.0', '4k'],
  ['video-seedance-2.5', 200, 'recovered', 'seedance-2.5', '720p'],
  ['video-unquoted', 200, 'not-sent', 'seedance-2.0', '720p'],
] as const)('CCC 秘塔原生视频 %s 保留原路径和回执约束', async (_name, status, outcome, modelId, resolution) => {
  const { context, input } = await fixture('video');
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
  const baseUrl = 'https://cccapi.cn/v1';
  const manifest = CCC_VIDEO_MODEL_MANIFEST.find((entry) => entry.id === modelId)!;
  const model: GeneralModelConfig = { id: 'model', modelId: manifest.id, name: manifest.name, category: 'video',
    providerConfigId: input.providerConfigId, executionProfile: manifest.executionProfile };
  driver.state.config = { providers: { [input.providerConfigId]: { catalogId: 'cccapi', cccGroup: '视频', baseUrl, apiKey: input.apiKey } },
    generalModels: [model] };
  const video = _name.startsWith('video-');
  const media = _name.startsWith('image-') || video;
  const extended = media || resolution === '4k';
  const imageUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j8Z0AAAAASUVORK5CYII=';
  const videoUrl = 'data:video/mp4;base64,AAAAGGZ0eXBpc29tAAAAAGlzb21pc28y';
  const request = resolveCanonicalVideoRequest({
    provider: 'general', model: model.modelId, prompt: input.prompt,
    seedanceDuration: 6, seedanceRatio: '16:9', seedanceResolution: resolution,
  }, { references: media ? [{ kind: 'image', role: 'reference', origin: 'connection', url: imageUrl },
    ...(video ? [{ kind: 'video', role: 'reference', origin: 'connection', url: videoUrl } as const] : [])] : [], capability: manifest.videoCapability });
  const stableId = 'ccc_ms_original_synthetic';
  let operationId: string | undefined;
  driver.fetch.mockImplementationOnce(async (url: string, init?: RequestInit) => {
    expect(url).toBe(baseUrl + '/metaso/videos/capabilities');
    expect(new Headers(init?.headers).get('X-CCC-Video-References')).toBe('1');
    expect(init?.method).toBe('GET');
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer synthetic-key');
    return Response.json({ version: 2, currency: 'USD', models: [{ id: manifest.id, minDuration: modelId === CCC_HAPPYWAN_MODEL ? 2 : 4,
      maxDuration: 15, ratios: ['16:9'], tiers: [{ resolution: _name === 'unquoted-tier' ? '480p' : resolution, pricePerSecond: 0.12,
        ...(video && outcome !== 'not-sent' ? { referenceVideoPricePerSecond: 0.04 } : {}) },
        ...(video && outcome === 'not-sent' ? [{ resolution: '480p', pricePerSecond: 0.11, referenceVideoPricePerSecond: 0.03 }] : [])],
      modes: video ? ['text', 'image', 'video'] : media && outcome !== 'not-sent' ? ['text', 'image'] : ['text'] }] },
    { status, headers: { 'Cache-Control': 'no-store' } });
  });
  if (status === 200 && outcome !== 'not-sent') {
    driver.fetch.mockImplementationOnce(async (url: string, init?: RequestInit) => {
      expect(url).toBe(baseUrl + '/metaso/videos/generations');
      expect(init?.method).toBe('POST');
      expect(init?.redirect).toBe('error');
      const [pending] = await listNativeMediaTasks(context.projectId);
      operationId = pending.operationId;
      expect(new Headers(init?.headers).get('X-CCC-Operation-Key')).toBe(operationId);
      expect(new Headers(init?.headers).get('X-CCC-Video-References')).toBe(extended ? '1' : null);
      expect(pending.status).toBe('outcome-unknown');
      expect(JSON.parse(String(init?.body))).toEqual({
        model: modelId, content: [{ type: 'text', text: input.prompt },
          ...(media ? [{ type: 'image_url', role: 'reference_image', image_url: { url: imageUrl } }] : []),
          ...(video ? [{ type: 'video_url', role: 'reference_video', video_url: { url: videoUrl } }] : [])],
        duration: 6, ratio: '16:9', resolution,
      });
      if (typeof outcome === 'number') return new Response(null, { status: outcome, headers: { location: baseUrl + '/videos/generations' } });
      if (outcome === 'lost' || outcome === 'recovered' || outcome === 'unknown') throw new Error('mock response was lost');
      return Response.json({ request_id: stableId });
    });
    if (outcome !== 'receipt' && outcome !== 'done' && outcome !== 'mismatched' && outcome !== 422) driver.fetch.mockImplementationOnce(async (url: string, init?: RequestInit) => {
      expect(url).toBe(baseUrl + '/metaso/videos/operations/' + operationId);
      expect(init?.method).toBe('GET');
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer synthetic-key');
      return Response.json({ request_id: stableId, status: outcome === 'recovered' ? 'pending' : 'submit_unknown' }, {
        status: outcome === 'recovered' || outcome === 'unknown' ? 200 : 404, headers: { 'Cache-Control': 'no-store' },
      });
    });
    const { resumeNativeVolcengineTask } = await vi.importActual<typeof import('../../../src/services/ai/nativeMedia/nativeVolcengineRecovery')>('../../../src/services/ai/nativeMedia/nativeVolcengineRecovery');
    driver.deliver.mockImplementationOnce(resumeNativeVolcengineTask);
    // Simulate a transient unavailable original task, now persisted for query only.
    if (outcome === 'receipt' || outcome === 'recovered') driver.fetch.mockResolvedValueOnce(Response.json({}, { status: 404 }));
    if (outcome === 'done' || outcome === 'mismatched') {
      driver.state.messages = [];
      driver.state.commitNativeMediaResult = vi.fn();
      driver.fetch.mockResolvedValueOnce(Response.json({ request_id: stableId, status: 'done',
        video: { url: '/v1/metaso/videos/' + (outcome === 'done' ? stableId : 'other-task') + '/content' } }));
    }
  }
  const generation = runConfiguredModelProtocol({ model, category: 'video', nodeId: input.nodeId,
    beforeSubmit: input.beforeSubmit, assertConnectionCurrent: vi.fn(), variables: {}, cccMetasoV2: request });
  if (status === 200 && (outcome === 'receipt' || outcome === 'recovered' || outcome === 'done' || outcome === 'mismatched')) {
    await expect(generation).rejects.toMatchObject({ name: 'NativeMediaTaskPending', remoteTaskKnown: true });
    const [receipt] = await listNativeMediaTasks(context.projectId);
    expect(receipt).toMatchObject({ status: 'submitted', remoteTaskId: stableId,
      recovery: { serverId: extended ? CCC_METASO_REFERENCES_SERVER : CCC_METASO_V2_SERVER } });
    expect(JSON.stringify(receipt)).not.toContain('base64,');
    expect(driver.fetch.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      [baseUrl + '/metaso/videos/capabilities', 'GET'], [baseUrl + '/metaso/videos/generations', 'POST'],
      ...(outcome === 'recovered' ? [[baseUrl + '/metaso/videos/operations/' + operationId, 'GET']] : []),
      [baseUrl + '/metaso/videos/' + stableId, 'GET'],
    ]);
    expect(JSON.stringify(receipt)).not.toContain(input.apiKey);
    if (outcome === 'done') {
      expect(driver.save).toHaveBeenCalledExactlyOnceWith(baseUrl + '/metaso/videos/' + stableId + '/content',
        context.canvasId, 'ai-video', expect.any(String), expect.objectContaining({
          mediaDownloadAccess: expect.objectContaining({ auth: { type: 'bearer' }, origin: 'https://cccapi.cn' }),
        }));
      expect(driver.state.commitNativeMediaResult).toHaveBeenCalledOnce();
    }
    if (outcome === 'mismatched') expect(driver.save).not.toHaveBeenCalled();
  } else if (status === 404 || outcome === 'not-sent') {
    await expect(generation).rejects.toThrow(_name === 'image-unavailable' ? 'CCC 服务暂未开放参考图'
      : outcome === 'not-sent' ? '未明确启用' : '本次未提交');
    expect(driver.fetch).toHaveBeenCalledOnce();
    expect(await listNativeMediaTasks(context.projectId)).toEqual([]);
  } else if (outcome === 422) {
    await expect(generation).rejects.toMatchObject({ status: 422, definitiveFailure: true });
    expect(driver.fetch.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      [baseUrl + '/metaso/videos/capabilities', 'GET'], [baseUrl + '/metaso/videos/generations', 'POST'],
    ]);
    expect((await listNativeMediaTasks(context.projectId))[0]?.status).toBe('failed');
  } else {
    await expect(generation).rejects.toMatchObject({ name: 'NativeMediaTaskPending', remoteTaskKnown: false });
    expect(driver.fetch.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      [baseUrl + '/metaso/videos/capabilities', 'GET'], [baseUrl + '/metaso/videos/generations', 'POST'],
      [baseUrl + '/metaso/videos/operations/' + operationId, 'GET'],
    ]);
    expect(driver.deliver).not.toHaveBeenCalled();
    const [receipt] = await listNativeMediaTasks(context.projectId);
    expect(receipt).toMatchObject({ status: 'outcome-unknown', recovery: { serverId: CCC_METASO_V2_SERVER } });
  }
});
