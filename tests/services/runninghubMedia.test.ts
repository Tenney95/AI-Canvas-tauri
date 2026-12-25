/**
 * runninghubMedia — 回归测试：RunningHub 标准媒体执行。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../src/store/useAppStore';
import { buildRunningHubModelRequest, executeRunningHubModel, parseRunningHubModelOutputs, queryRunningHubModel } from '../../src/services/ai/providers/runninghubMedia';
import { RUNNINGHUB_MODEL_MANIFEST, getRunningHubModel } from '../../src/services/ai/providers/runninghubModelManifest';
import { generateVideo } from '../../src/services/ai/generateVideo';
import { cancelRunningHubNodeTask, completeRunningHubNodeTask } from '../../src/services/ai/providers/runninghubWorkflow';
import * as chatHistory from '../../src/services/chat/chatHistoryService';
import { cancelNodePolling, getPendingTasksForProject, resumeRunningHubNodeTask, resumePendingTasks, savePendingTask, resumeMediaNodeTask } from '../../src/services/pollManager';
import type { RunningHubMediaKind } from '../../src/types/runninghub';

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), persist: vi.fn(), upload: vi.fn() }));
vi.mock('../../src/services/ai/httpTransport', () => ({ corsSafeFetch: mocks.fetch }));
vi.mock('../../src/services/fileService', async (original) => ({ ...await original<typeof import('../../src/services/fileService')>(), persistMediaUrlToProjectData: mocks.persist, isTauriEnv: () => true }));
vi.mock('../../src/services/ai/providers/runninghubClient', async (original) => ({ ...await original<typeof import('../../src/services/ai/providers/runninghubClient')>(), uploadRunningHubMedia: mocks.upload }));
const connection = { apiKey: 'fake-secret', baseUrl: 'https://www.runninghub.cn' };
const uploadedUrl = (source: string, mediaKind: RunningHubMediaKind = 'image', baseUrl = connection.baseUrl) => `https://rh-upload.test/${new URL(baseUrl).hostname}/${mediaKind}/${encodeURIComponent(source)}`;
const taskId = '1904152026220003329';
const ids = { image: 'seedream-v5-pro/text-to-image', video: 'minimax/h3-max-turbo/image-to-video', audio: 'rhart-audio/text-to-audio/speech-2.8-hd' };
const pending = () => getPendingTasksForProject('p1');
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let state = 'SUCCESS';
let kind: RunningHubMediaKind = 'image';
let serial = 0;
const submitted = () => mocks.fetch.mock.calls.filter(([url]) => !String(url).endsWith('/query') && !String(url).endsWith('/upload/binary'));
function setup(next: RunningHubMediaKind = 'image') {
  kind = next;
  useAppStore.setState({ currentProjectId: 'p1', projectLoadStatus: 'ready',
    projects: [{ id: 'p1', name: '项目一', createdAt: 1, updatedAt: 1 }],
    config: { ...useAppStore.getState().config, providers: { 'runninghub-model': { name: 'RH', apiKey: connection.apiKey } } },
    nodes: [{ id: 'n1', type: `ai-${kind}`, position: { x: 0, y: 0 }, data: { type: `ai-${kind}`, label: '模型测试', provider: 'runninghub', model: ids[kind], status: 'loading' } }],
  });
}
const generate = (count = 1) => executeRunningHubModel({ provider: 'runninghub', model: ids[kind], prompt: '测试模型生成内容', nodeId: 'n1' }, kind, '测试模型生成内容', kind === 'video' ? { image: ['https://input.test/first.png'], imageRoles: ['first_frame'] } : {}, count);
beforeEach(() => {
  // 只模拟轮询计时，不冻结 IndexedDB 事务的 setImmediate。
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  localStorage.clear(); useAppStore.setState(useAppStore.getInitialState(), true); setup(); state = 'SUCCESS'; serial = 0;
  mocks.upload.mockReset().mockImplementation(async (target, source, mediaKind) => ({ filename: 'rh/reference', url: uploadedUrl(source, mediaKind, target.baseUrl) }));
  mocks.persist.mockReset().mockImplementation(async (url: string) => ({ filePath: `project/${url.split('/').pop()}`, mediaUrl: `asset://localhost/${url.split('/').pop()}`, sourceUrl: url }));
  mocks.fetch.mockReset().mockImplementation(async (url: string, init: RequestInit) => {
    if (url.endsWith('/query')) {
      const queriedId = JSON.parse(String(init.body)).taskId;
      return json({ taskId: queriedId, status: state, results: [{ url: `https://cdn.test/${queriedId}.${{ image: 'png', video: 'mp4', audio: 'wav' }[kind]}` }] });
    }
    return new Response(`{"taskId":${BigInt(taskId) + BigInt(serial++)},"status":"QUEUED"}`);
  });
});
afterEach(() => { cancelNodePolling('n1'); cancelNodePolling('runninghub-message-m1'); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('RunningHub 标准媒体执行', () => {
  it('新项目隔离损坏的旧队列，缺少原生守卫仍在提交前拒绝', async () => {
    useAppStore.setState({ projectExecutionContext: { kind: 'canvas', schemaVersion: 2, modelGeneration: 1,
      runtimeEpoch: 'new', projectId: 'owner', projectEpoch: 1, canvasId: 'p1', canvasEpoch: 1, canvasRevision: 0, episodeId: null } });
    localStorage.setItem('ai_canvas_pending_tasks', '{invalid-json');
    try {
      await expect(generate()).rejects.toThrow('工作流缺少原生画布提交守卫');
      expect(submitted()).toHaveLength(0);
      expect(localStorage.getItem('ai_canvas_pending_tasks')).toBe('{invalid-json');
    } finally { localStorage.removeItem('ai_canvas_pending_tasks'); }
  });

  it('视频查询瞬断后只读同站同任务，上传和提交各一次', async () => {
    setup('video');
    const original = mocks.fetch.getMockImplementation()!;
    mocks.fetch.mockImplementationOnce(original)
      .mockRejectedValueOnce(new Error('请求失败：无法建立网络连接。未收到有效 HTTP 响应，提交结果尚未确认，请先检查服务商任务记录。'));
    const result = generate().catch((error) => error);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await result).toMatchObject([{ kind: 'video' }]);
    expect(submitted()).toHaveLength(1);
    expect(mocks.upload).toHaveBeenCalledOnce();
    expect(mocks.fetch.mock.calls.slice(1).map(([url, init]) => [url, init.method, JSON.parse(init.body)])).toEqual(
      Array(2).fill([`${connection.baseUrl}/openapi/v2/query`, 'POST', { taskId }]),
    );
  });

  it.each(['SUCCESS', 'FAILED'])('视频重开与二次断连自动续查原模型任务到 %s，只上传、生成一次', async (status) => {
    setup('video');
    const original = mocks.fetch.getMockImplementation()!;
    mocks.fetch.mockImplementationOnce(original).mockResolvedValueOnce(json({}, 503)).mockResolvedValueOnce(json({}, 503));
    await expect(generate()).rejects.toThrow('503');
    state = status;
    await resumePendingTasks('p1');
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(3));
    expect(useAppStore.getState().nodes[0].data).toMatchObject({ status: 'idle', mediaTaskState: 'paused' });
    await vi.advanceTimersByTimeAsync(15000);
    await vi.waitFor(() => expect(pending()).toEqual([]));
    expect(useAppStore.getState().nodes[0].data).toMatchObject(status === 'SUCCESS'
      ? { status: 'success', videoUrl: `asset://localhost/${taskId}.mp4` }
      : { status: 'error', error: expect.stringContaining('生成失败') });
    await vi.advanceTimersByTimeAsync(60000);
    expect(mocks.fetch.mock.calls.slice(1).map(([url, init]) => [url, JSON.parse(init.body)])).toEqual(
      Array(3).fill([`${connection.baseUrl}/openapi/v2/query`, { taskId }]),
    );
    expect(mocks.upload).toHaveBeenCalledOnce();
    expect(submitted()).toHaveLength(1);
  });

  it('RunningHub 视频人工诊断仅保留查询鉴权状态，不重复提交和上传', async () => {
    setup('video');
    const original = mocks.fetch.getMockImplementation()!;
    mocks.fetch.mockImplementationOnce(original).mockResolvedValueOnce(json({}, 503))
      .mockResolvedValueOnce(json({ message: 'signed-private-url' }, 403));
    await expect(generate()).rejects.toThrow('503');
    await resumeRunningHubNodeTask('n1');
    expect(pending()[0]?.mediaFailureDiagnostic).toEqual({ kind: 'http', httpStatus: 403 });
    expect(JSON.stringify([pending(), useAppStore.getState().nodes])).not.toContain('signed-private-url');
    expect(mocks.upload).toHaveBeenCalledOnce();
    expect(submitted()).toHaveLength(1);
  });

  it('提交时原生断连不重试，保留脱敏提示', async () => {
    setup('video');
    mocks.fetch.mockRejectedValueOnce(new Error('请求失败：无法建立网络连接。未收到有效 HTTP 响应，提交结果尚未确认，请先检查服务商任务记录。'));
    await expect(generate()).rejects.toThrow('连接中断');
    expect(mocks.fetch).toHaveBeenCalledOnce();
    expect(mocks.upload).toHaveBeenCalledOnce();
  });

  it.each([
    ['rhart-image-flux-3.1/text-to-image', 'image', { resolution: '16MP' }, { resolution: '16MP', aspectRatio: 'auto' }],
    ['rhart-image-flux-3.1-fast/text-to-image', 'image', {}, { outputFormat: 'jpeg' }],
    ['minimax/h3-image/text-to-image', 'image', { n: '10' }, { n: 10, size: 'auto' }],
    ['minimax/h3-image-highspeed/text-to-image', 'image', {}, { n: 1, outputFormat: 'jpeg' }],
    ['kling-v4/image', 'image', {}, { resolution: '2k', sequentialImageGeneration: 'disabled' }],
    ['sand-ai/magi-2/text-to-video', 'video', {}, { duration: 10, resolution: '1080p' }],
    ['bytedance/seedance-2.5-flash-token/text-to-video', 'video', {}, { duration: '5', resolution: '720p' }],
    ['alibaba/qwen-audio-3.1-tts-next', 'audio', {}, { format: 'wav' }],
    ['alibaba/qwen-audio-3.1-tts-plus', 'audio', {}, { voice: 'longanhuan_v3.1' }],
    ['alibaba/qwen-audio-3.1-tts-flash', 'audio', {}, { voice: 'yuxiaoyun_v3.1' }],
    ['bytedance/doubao-seed-tts-3.0', 'audio', {}, { voiceId: 'multi_female_tuanzi_v3_uranus_bigtts' }],
  ] as const)('%s 按官方路径发送并保留字段类型', async (model, type, parameters, expected) => {
    setup(type);
    const prompt = process.env.RELAY_PROBE || '星光透过树林';
    expect(getRunningHubModel(model)?.kind).toBe(type);
    await executeRunningHubModel({ provider: 'runninghub', model, prompt, runninghubModelParameters: { ...parameters } }, type, prompt, {});
    const [url, init] = submitted()[0];
    expect(url).toBe(connection.baseUrl + '/openapi/v2/' + model);
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({ ...expected, [type === 'audio' ? 'text' : 'prompt']: prompt });
  });

  it.each(['w1.2', 'w1.2-fast', 'w1.2-ultrafast', 'w1.2-auto'])('Vivix %s 保留显式尾帧，混用和越界在上传前失败', async (version) => {
    const model = getRunningHubModel('vivix/' + version + '/video');
    expect(model?.kind).toBe('video');
    const tail = 'https://input.test/end.png';
    const refs = { image: [tail], imageRoles: ['last_frame'] as ['last_frame'] };
    await expect(buildRunningHubModelRequest(connection, model!, '循环', {}, { ...refs, audio: ['https://input.test/a.wav'] }))
      .rejects.toThrow(/混用/);
    await expect(buildRunningHubModelRequest(connection, model!, '循环', { duration: '16' }, refs)).rejects.toThrow(/时长/);
    expect(mocks.upload).not.toHaveBeenCalled();
    await expect(buildRunningHubModelRequest(connection, model!, '循环', {}, refs))
      .resolves.toMatchObject({ lastImageUrl: uploadedUrl(tail), duration: 8, resolution: '720p' });
  });

  it('MiniMax H3 Image 非法尺寸在上传前拒绝', async () => {
    const model = getRunningHubModel('minimax/h3-image/image-edit')!;
    await expect(buildRunningHubModelRequest(connection, model, '调整尺寸', { size: '8000x2000' },
      { image: ['https://input.test/test.png'] })).rejects.toThrow(/尺寸/);
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it('Qwen TTS 语速按 0.1 递增，Plus 与 Flash 各自校验音色', async () => {
    const plus = getRunningHubModel('alibaba/qwen-audio-3.1-tts-plus')!;
    await expect(buildRunningHubModelRequest(connection, plus, '试音', { rate: '1.05' })).rejects.toThrow(/步长/);
    await expect(buildRunningHubModelRequest(connection, plus, '试音', { voice: 'yuxiaoyun_v3.1' })).rejects.toThrow(/选项/);
    await expect(buildRunningHubModelRequest(connection, plus, '试音', { rate: '1.2' })).resolves.toMatchObject({ rate: 1.2 });
  });

  it('Vivix 参数指定的同图首尾帧不重复作为普通图片提交', async () => {
    const model = getRunningHubModel('vivix/w1.2/video')!;
    const url = 'https://input.test/loop.png';
    const body = await buildRunningHubModelRequest(connection, model, '循环', { firstImageUrl: url, lastImageUrl: url }, { image: [url] });
    expect(body).toMatchObject({ firstImageUrl: uploadedUrl(url), lastImageUrl: uploadedUrl(url) });
    expect(body).not.toHaveProperty('imageUrls');
    expect(mocks.upload).toHaveBeenCalledTimes(1);
  });

  it('MAGI-2 与 Seedance 2.5 Flash 不串用关键帧、参考字段和数量', async () => {
    const url = 'https://input.test/a.png';
    const magi = 'sand-ai/magi-2/';
    const flash = 'bytedance/seedance-2.5-flash-token/';
    const model = (id: string) => getRunningHubModel(id)!;
    expect(model(magi + 'reference-to-video')?.kind).toBe('video');
    await expect(buildRunningHubModelRequest(connection, model(magi + 'reference-to-video'), '测试')).rejects.toThrow(/参考/);
    await expect(buildRunningHubModelRequest(connection, model(flash + 'multimodal-video'), '测试', {}, { image: Array(11).fill(url) })).rejects.toThrow(/数量/);
    await expect(buildRunningHubModelRequest(connection, model(flash + 'image-to-video'), '', {}, { image: [url], imageRoles: ['last_frame'] })).rejects.toThrow(/首帧/);
    expect(mocks.upload).not.toHaveBeenCalled();
    for (const [id, field] of [[magi, 'imageUrl'], [flash, 'firstFrameUrl']]) {
      const body = await buildRunningHubModelRequest(connection, model(id + 'image-to-video'), '', {}, { image: [url], imageRoles: ['first_frame'] });
      expect(body[field]).toBe(uploadedUrl(url));
    }
  });

  it.each(['minimax/h3-image/image-edit', 'minimax/h3-image-highspeed/image-edit',
    'rhart-image-flux-3.1/image-to-image', 'rhart-image-flux-3.1-fast/image-to-image'])('%s 拒绝空图和超量，不上传素材', async (id) => {
    const model = getRunningHubModel(id);
    expect(model?.kind).toBe('image');
    await expect(buildRunningHubModelRequest(connection, model!, '改图', { imageUrls: '[]' })).rejects.toThrow(/请填写/);
    const count = id.startsWith('minimax') ? 17 : 11;
    await expect(buildRunningHubModelRequest(connection, model!, '改图', {}, { image: Array(count).fill('https://input.test/a.png') })).rejects.toThrow(/数量/);
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it.each(['standard', 'prime'] as const)('HappyWan %s 文生、单尾帧及多模态走各自真实端点', async (tier) => {
    setup('video');
    const family = `alibaba/happywan-${tier}`;
    const text = (operation: string, options: Record<string, string> = {}) => ({
      provider: 'runninghub', model: `${family}/${operation}`, prompt: '准备一段演示视频', runninghubModelParameters: options,
    } as const);
    const prompt = '准备一段演示视频';
    const tail = 'https://input.test/tail.png';
    const video = 'https://input.test/shot.mp4';
    const audio = 'https://input.test/voice.wav';
    await executeRunningHubModel(text('text-to-video', { duration: '45', audio: 'false' }), 'video', prompt, {});
    await executeRunningHubModel(text('image-to-video'), 'video', prompt, { image: [tail], imageRoles: ['last_frame'] });
    await executeRunningHubModel(text('reference-to-video', { referenceTaskType: 'edit' }), 'video', prompt, { video: [video], audio: [audio] });
    const [t2v, i2v, ref2v] = submitted();
    expect(t2v[0]).toBe(`${connection.baseUrl}/openapi/v2/${family}/text-to-video`);
    expect(i2v[0]).toBe(`${connection.baseUrl}/openapi/v2/${family}/image-to-video`);
    expect(ref2v[0]).toBe(`${connection.baseUrl}/openapi/v2/${family}/reference-to-video`);
    expect(JSON.parse(t2v[1].body as string)).toMatchObject({ duration: '45', audio: false, resolution: '720p' });
    expect(JSON.parse(i2v[1].body as string)).toMatchObject({ lastFrameUrl: uploadedUrl(tail), aspectRatio: 'adaptive' });
    expect(JSON.parse(i2v[1].body as string)).not.toHaveProperty('firstFrameUrl');
    expect(JSON.parse(ref2v[1].body as string)).toMatchObject({ referenceTaskType: 'edit',
      videoUrls: [uploadedUrl(video, 'video')], audioUrls: [uploadedUrl(audio, 'audio')] });
    await expect(executeRunningHubModel(text('reference-to-video', { referenceTaskType: 'extend' }), 'video', prompt, { audio: [audio] }))
      .rejects.toThrow('需要参考视频');
    expect(submitted()).toHaveLength(3);
  });
  it.each([1, 2])('%i 张正常连线图片及重复 @ 引用走参考图接口，保留参数和节点模型', async (count) => {
    setup('video');
    const model = 'runninghub/bytedance/seedance-2.0-global/image-to-video';
    const images = Array.from({ length: count }, (_, index) => ({
      id: `image-${index}`, type: 'ai-image', position: { x: 0, y: 0 },
      data: { type: 'ai-image' as const, label: `图片${index}`, imageUrl: `https://input.test/${index}.png` },
    }));
    useAppStore.setState((store) => ({
      nodes: [{ ...store.nodes[0], data: { ...store.nodes[0].data, model } }, ...images],
      edges: images.map((image) => ({ id: `edge-${image.id}`, source: image.id, target: 'n1' })),
    }));
    await generateVideo({
      provider: 'runninghub', model, nodeId: 'n1', prompt: '参考 @{image-0:图片0} 生成视频',
      runninghubModelParameters: { duration: '8', ratio: '9:16', resolution: '1080p', generateAudio: 'false', seed: '0' },
    });
    expect(submitted()).toHaveLength(1);
    expect(submitted()[0][0]).toBe(`${connection.baseUrl}/openapi/v2/bytedance/seedance-2.0-global/multimodal-video`);
    const body = JSON.parse(submitted()[0][1].body as string);
    expect(body).toMatchObject({ imageUrls: images.map((image) => uploadedUrl(image.data.imageUrl)), duration: '8', ratio: '9:16', resolution: '1080p', generateAudio: false, seed: 0 });
    expect(mocks.upload).toHaveBeenCalledTimes(count);
    expect(body).not.toHaveProperty('firstFrameUrl');
    expect(body).not.toHaveProperty('lastFrameUrl');
    expect(useAppStore.getState().nodes[0].data.model).toBe(model);
    expect(pending()[0].runninghubModelId).toBe(model);
  });
  it('可灵 4.0 文生和全能模型使用各自接口，视频参考发送为 videoUrl 数组', async () => {
    setup('video');
    const prompt = '生成一段视频';
    const video = 'https://input.test/reference.mp4';
    await executeRunningHubModel({ provider: 'runninghub', model: 'kling-v4/text-to-video', prompt }, 'video', prompt, {});
    await executeRunningHubModel({ provider: 'runninghub', model: 'kling-v4/omni-video', prompt }, 'video', prompt, { video: [video] });
    const [text, omni] = submitted();
    expect(text[0]).toBe(`${connection.baseUrl}/openapi/v2/kling-v4/text-to-video`);
    expect(omni[0]).toBe(`${connection.baseUrl}/openapi/v2/kling-v4/omni-video`);
    expect(JSON.parse(omni[1].body as string)).toMatchObject({ videoUrl: [uploadedUrl(video, 'video')], aspectRatio: 'adaptive', duration: '5' });
    expect(JSON.parse(omni[1].body as string)).not.toHaveProperty('videoUrls');
  });
  it.each(['bytedance/seedance-2.0-global-fast', 'bytedance/seedance-2.5-global-token', 'rhart-video/sparkvideo-2.0'])('无角色旧图片数组和空帧参数也走同系列参考接口：%s', async (family) => {
    setup('video');
    const parameters = { firstFrameUrl: '', lastFrameUrl: ' ', duration: '5' };
    await executeRunningHubModel({ provider: 'runninghub', model: `${family}/image-to-video`, prompt: '参考图片生成视频', runninghubModelParameters: parameters }, 'video', '参考图片生成视频', {
      image: ['https://input.test/one.png', 'https://input.test/two.png'],
    });
    expect(submitted()[0][0]).toBe(`${connection.baseUrl}/openapi/v2/${family}/multimodal-video`);
    expect(JSON.parse(submitted()[0][1].body as string)).toMatchObject({ imageUrls: ['https://input.test/one.png', 'https://input.test/two.png'].map((url) => uploadedUrl(url)) });
    expect(parameters).toEqual({ firstFrameUrl: '', lastFrameUrl: ' ', duration: '5' });
  });
  it('参数框明确指定首帧时保留首帧接口，同一张连线图片不重复作为参考图', async () => {
    setup('video');
    const model = 'bytedance/seedance-2.0-global/image-to-video';
    const firstFrameUrl = 'https://input.test/first.png';
    await executeRunningHubModel({ provider: 'runninghub', model, prompt: '首帧生成视频', runninghubModelParameters: { firstFrameUrl } }, 'video', '首帧生成视频', { image: [firstFrameUrl] });
    expect(submitted()[0][0]).toBe(`${connection.baseUrl}/openapi/v2/${model}`);
    expect(JSON.parse(submitted()[0][1].body as string)).toMatchObject({ firstFrameUrl: uploadedUrl(firstFrameUrl) });
    expect(JSON.parse(submitted()[0][1].body as string)).not.toHaveProperty('imageUrls');
  });
  it('明确指定首尾帧角色时保留顺序语义，仅尾帧仍在提交前拦截', async () => {
    setup('video');
    const model = 'bytedance/seedance-2.0-global/image-to-video';
    useAppStore.getState().updateNodeData('n1', { model });
    await expect(executeRunningHubModel({ provider: 'runninghub', model, nodeId: 'n1', prompt: '首尾帧生成视频' }, 'video', '首尾帧生成视频', {
      image: ['https://input.test/last.png'], imageRoles: ['last_frame'],
    })).rejects.toThrow('首帧');
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(pending()).toEqual([]);
    expect(useAppStore.getState().nodes[0].data.runninghubStage).toBe('任务未提交');
    await executeRunningHubModel({ provider: 'runninghub', model, nodeId: 'n1', prompt: '首尾帧生成视频' }, 'video', '首尾帧生成视频', {
      image: ['https://input.test/last.png', 'https://input.test/first.png'], imageRoles: ['last_frame', 'first_frame'],
    });
    expect(submitted()[0][0]).toBe(`${connection.baseUrl}/openapi/v2/${model}`);
    expect(JSON.parse(submitted()[0][1].body as string)).toMatchObject({ firstFrameUrl: uploadedUrl('https://input.test/first.png'), lastFrameUrl: uploadedUrl('https://input.test/last.png') });
  });
  it('无素材也未设置首尾帧时使用同系列文生视频接口', async () => {
    setup('video');
    await executeRunningHubModel({ provider: 'runninghub', model: 'bytedance/seedance-2.0-global/image-to-video', prompt: '纯文字生成视频' }, 'video', '纯文字生成视频', {});
    expect(submitted()[0][0]).toBe(`${connection.baseUrl}/openapi/v2/bytedance/seedance-2.0-global/text-to-video`);
    expect(JSON.parse(submitted()[0][1].body as string)).not.toHaveProperty('firstFrameUrl');
  });
  it('没有同系列参考接口时提示更换模型，不跨版本改道或上传素材', async () => {
    setup('video');
    await expect(executeRunningHubModel({ provider: 'runninghub', model: 'seedance-v1.5-pro/image-to-video', prompt: '参考图片生成视频' }, 'video', '参考图片生成视频', { image: ['blob:reference'] })).rejects.toThrow('不支持普通参考素材');
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(pending()).toEqual([]);
  });
  it('参考模式仍校验数量和未知参数，错误先于上传与付费提交', async () => {
    setup('video');
    const model = 'bytedance/seedance-2.0-global/image-to-video';
    await expect(executeRunningHubModel({ provider: 'runninghub', model, prompt: '参考图片生成视频' }, 'video', '参考图片生成视频', { image: Array.from({ length: 10 }, (_, index) => `blob:ref-${index}`) })).rejects.toThrow('数量');
    await expect(executeRunningHubModel({ provider: 'runninghub', model, prompt: '参考图片生成视频', runninghubModelParameters: { unknown: 'value' } }, 'video', '参考图片生成视频', { image: ['blob:reference'] })).rejects.toThrow('参数已变化');
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.upload).not.toHaveBeenCalled();
    expect(pending()).toEqual([]);
  });
  it('参考模式网络中断后按原节点恢复，只查询已有任务', async () => {
    setup('video');
    const model = 'bytedance/seedance-2.0-global/image-to-video';
    useAppStore.getState().updateNodeData('n1', { model });
    const original = mocks.fetch.getMockImplementation()!;
    mocks.fetch.mockImplementation(async (url, init) => { if (String(url).endsWith('/query')) throw new Error('offline'); return original(url, init); });
    await expect(executeRunningHubModel({ provider: 'runninghub', model, nodeId: 'n1', prompt: '参考图片生成视频' }, 'video', '参考图片生成视频', { image: ['https://input.test/reference.png'] })).rejects.toThrow('连接中断');
    expect(pending()[0]).toMatchObject({ taskId, runninghubModelId: model });
    mocks.fetch.mockImplementation(original);
    await resumeRunningHubNodeTask('n1');
    expect(useAppStore.getState().nodes[0].data.status).toBe('success');
    expect(pending()).toEqual([]);
    expect(submitted()).toHaveLength(1);
  });
  it.each(['alibaba/wan-3.0/image-to-video', 'alibaba/wan-3.0-prime/image-to-video'])('万相首帧说明提及尾帧时仍正确绑定：%s', async (id) => {
    const model = getRunningHubModel(id)!;
    const first = 'https://input.test/first.png';
    const last = 'https://input.test/last.png';
    const body = await buildRunningHubModelRequest(connection, model, 'test', {}, {
      image: [last, first], imageRoles: ['last_frame', 'first_frame'],
    });
    expect(body).toMatchObject({ firstFrameUrl: uploadedUrl(first), lastFrameUrl: uploadedUrl(last) });
    await expect(buildRunningHubModelRequest(connection, model, 'test', {}, {
      image: [first], imageRoles: ['first_frame'],
    })).resolves.toMatchObject({ firstFrameUrl: uploadedUrl(first) });
    await expect(buildRunningHubModelRequest(connection, model, 'test', {}, {
      image: [last], imageRoles: ['last_frame'],
    })).rejects.toThrow('首帧');
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it.each(['image', 'video', 'audio'] as const)('%s 使用模型端点及 v2/query，保留长 ID 与所有已保存产物', async (value) => {
    setup(value); const result = await generate();
    expect(result[0].filePath).toBeTruthy();
    expect(submitted()[0][0]).toBe(`${connection.baseUrl}/openapi/v2/${ids[value]}`);
    expect(submitted()[0][1].headers.Authorization).toBe(`Bearer ${connection.apiKey}`);
    const body = JSON.parse(submitted()[0][1].body as string);
    expect(body.apiKey).toBeUndefined();
    if (value === 'video') expect(body).toMatchObject({ firstFrameUrl: uploadedUrl('https://input.test/first.png'), duration: '5', resolution: '768p' });
    expect(pending()[0]).toMatchObject({ taskId, taskType: 'runninghub-model', runninghubModelId: ids[value], runninghubRecoveryState: 'save_pending' });
    expect(JSON.stringify(pending())).not.toContain(connection.apiKey);
    completeRunningHubNodeTask('n1', result.taskReceipt); expect(pending()).toEqual([]);
  });
  it('全部目录操作通过类型转换与 RH 上传边界，不发送任务请求', async () => {
    for (const model of RUNNINGHUB_MODEL_MANIFEST) {
      const values: Record<string, string> = {};
      for (const field of model.parameters) {
        if (field.binding === 'prompt' || (!field.required && !field.mediaKind)) continue;
        const s = field.schema;
        if (field.defaultValue !== undefined) continue;
        if (field.mediaKind) values[field.name] = s.type === 'array' ? JSON.stringify(Array(Math.max(1, s.minItems ?? 0)).fill('https://input.test/media')) : 'https://input.test/media';
        else if (s.enum) values[field.name] = String(s.enum[0]);
        else if (s.type === 'boolean') values[field.name] = 'false';
        else if (s.type === 'number' || s.type === 'integer') values[field.name] = String(s.minimum ?? 1);
        else if (s.type === 'array') values[field.name] = JSON.stringify(Array(Math.max(1, s.minItems ?? 0)).fill(s.items?.enum?.[0] ?? 'value'));
        else values[field.name] = 'x'.repeat(Math.max(20, s.minLength ?? 0)).slice(0, s.maxLength ?? 200);
      }
      if (model.id.includes('doubao-seed-audio')) {
        delete values.image_url;
        delete values.imageUrl;
      }
      if (model.id.startsWith('vivix/w1.2')) {
        // 这里验证多模态输入，关键帧和混用拒绝有单独的参数化用例。
        delete values.firstImageUrl;
        delete values.lastImageUrl;
      }
      await expect(buildRunningHubModelRequest(connection, model, '测试模型输入的提示词足够长用于验证参数转换', values), model.id).resolves.toBeTypeOf('object');
    }
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it('Seedream 5.5 保留官方档位和自定义分辨率，在上传前拒绝无效组合', async () => {
    const model = getRunningHubModel('seedream-v5.5/image-to-image')!;
    const prompt = '保留人物并修改场景光线';
    const reference = 'https://input.test/portrait.png';
    await expect(buildRunningHubModelRequest(connection, model, prompt, { outputFormat: 'jpeg', background: 'transparent' }, { image: [reference] }))
      .rejects.toThrow('透明背景需要 PNG');
    await expect(buildRunningHubModelRequest(connection, model, prompt, { resolution: '', width: '3841', height: '2160' }, { image: [reference] }))
      .rejects.toThrow('921600–8294400');
    expect(mocks.upload).not.toHaveBeenCalled();
    const body = await buildRunningHubModelRequest(connection, model, prompt, { resolution: '', width: '3840', height: '2160' }, { image: [reference] });
    expect(body).toMatchObject({ width: 3840, height: 2160, outputFormat: 'png', imageUrls: [uploadedUrl(reference)] });
    expect(body).not.toHaveProperty('resolution');
  });

  it('Seed Audio 1.5 按字段上传参考并拒绝音频与图片混用', async () => {
    const model = getRunningHubModel('bytedance/doubao-seed-audio-1.5/audio-generation')!;
    const references = { image: ['https://input.test/scene.png'], audio: ['https://input.test/voice.wav'] };
    await expect(buildRunningHubModelRequest(connection, model, '为场景生成音频', {}, references)).rejects.toThrow('不能同时使用');
    expect(mocks.upload).not.toHaveBeenCalled();
    await expect(buildRunningHubModelRequest(connection, model, '参考录音生成音频', {}, { audio: references.audio })).resolves.toMatchObject({
      audioUrls: [uploadedUrl(references.audio[0], 'audio')], outputFormat: 'wav', sampleRate: '44100',
    });
  });

  it('H3 首尾帧、显式覆盖和本地上传按合同执行，数量错误先于上传', async () => {
    const model = getRunningHubModel(ids.video)!;
    await expect(buildRunningHubModelRequest(connection, model, 'test', {}, {
      image: ['blob:first', 'blob:last', 'blob:extra'],
      imageRoles: ['first_frame', 'last_frame', 'reference'],
    })).rejects.toThrow('全部');
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.upload).not.toHaveBeenCalled();
    const body = await buildRunningHubModelRequest(connection, model, 'test', { duration: '15', firstFrameUrl: 'blob:override' }, {
      image: ['blob:first', 'blob:override'],
      imageRoles: ['first_frame', 'last_frame'],
    });
    expect(body).toMatchObject({ firstFrameUrl: uploadedUrl('blob:override'), lastFrameUrl: uploadedUrl('blob:override'), duration: '15' });
    expect(mocks.upload).toHaveBeenCalledExactlyOnceWith(connection, 'blob:override', 'image', undefined);
  });
  it('三类外链素材均先上传 RH，同次重复引用复用上传结果并保留顺序', async () => {
    const model = getRunningHubModel('bytedance/seedance-2.0-global/multimodal-video')!;
    const sources = { image: 'https://input.test/person.png', video: 'https://input.test/action.mp4', audio: 'https://input.test/voice.wav' };
    const body = await buildRunningHubModelRequest(connection, model, '使用参考素材生成视频', {}, {
      image: [sources.image, sources.image], video: [sources.video], audio: [sources.audio],
    });
    expect(body).toMatchObject({ imageUrls: [uploadedUrl(sources.image), uploadedUrl(sources.image)], videoUrls: [uploadedUrl(sources.video, 'video')], audioUrls: [uploadedUrl(sources.audio, 'audio')] });
    expect(mocks.upload).toHaveBeenCalledTimes(3);
    for (const mediaKind of ['image', 'video', 'audio'] as const) {
      expect(mocks.upload).toHaveBeenCalledWith(connection, sources[mediaKind], mediaKind, undefined);
    }
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it('相同素材在国内和国际连接分别上传，单次请求缓存不跨站共享', async () => {
    const model = getRunningHubModel('vidu/image-to-video-q2-pro')!;
    const source = 'https://input.test/person.png';
    const international = { baseUrl: 'https://www.runninghub.ai', apiKey: 'ai-fixture' };
    for (const target of [connection, international]) {
      await expect(buildRunningHubModelRequest(target, model, '使用参考图片生成视频', {}, { image: [source] }))
        .resolves.toMatchObject({ imageUrl: uploadedUrl(source, 'image', target.baseUrl) });
      expect(mocks.upload).toHaveBeenCalledWith(target, source, 'image', undefined);
    }
    expect(mocks.upload).toHaveBeenCalledTimes(2);
  });
  it('RH 上传失败停止构造请求，不回退直传外链或提交任务', async () => {
    mocks.upload.mockRejectedValueOnce(new Error('上传失败'));
    await expect(buildRunningHubModelRequest(connection, getRunningHubModel('vidu/image-to-video-q2-pro')!, '使用参考图片生成视频', {}, { image: ['https://input.test/person.png'] })).rejects.toThrow('上传失败');
    expect(mocks.upload).toHaveBeenCalledTimes(1);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it('RunningHub 首尾帧字段只接受显式角色，普通参考图不会按顺序代填', async () => {
    const model = getRunningHubModel(ids.video)!;
    await expect(buildRunningHubModelRequest(connection, model, 'test', {}, {
      image: ['https://input.test/reference.png'],
      imageRoles: ['reference'],
    })).rejects.toThrow('首帧');
    const referenceModel = getRunningHubModel('vidu/image-to-video-q2-pro')!;
    await expect(buildRunningHubModelRequest(connection, referenceModel, 'test', {}, {
      image: ['https://input.test/reference.png'],
      imageRoles: ['reference'],
    })).resolves.toMatchObject({ imageUrl: uploadedUrl('https://input.test/reference.png') });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it('拒绝未知字段、非法 URL、流式和不支持的 Base64 结果模式', async () => {
    await expect(buildRunningHubModelRequest(connection, getRunningHubModel(ids.video)!, 'test', { token: 'secret' })).rejects.toThrow('参数');
    await expect(buildRunningHubModelRequest(connection, getRunningHubModel(ids.video)!, 'test', { firstFrameUrl: 'file:///private' })).rejects.toThrow('素材地址');
    await expect(buildRunningHubModelRequest(connection, getRunningHubModel(ids.audio)!, 'test text', { enable_base64_output: 'true' })).rejects.toThrow('Base64');
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it('可显式省略有默认值的可选字段，Seedream 自定宽高不会被 resolution 覆盖', async () => {
    const body = await buildRunningHubModelRequest(connection, getRunningHubModel(ids.image)!, '自定义画面尺寸', { width: '960', height: '1440', resolution: '' });
    expect(body).toMatchObject({ width: 960, height: 1440 }); expect(body).not.toHaveProperty('resolution');
  });
  it('网络中断后仅查询原任务，标准模型停止等待不调用工作流取消接口', async () => {
    const original = mocks.fetch.getMockImplementation()!;
    mocks.fetch.mockImplementation(async (url, init) => { if (String(url).endsWith('/query')) throw new Error('offline'); return original(url, init); });
    await expect(generate()).rejects.toThrow('连接中断'); expect(pending()[0].taskId).toBe(taskId);
    await expect(generate()).rejects.toThrow('已有');
    await expect(cancelRunningHubNodeTask('n1')).resolves.toBe('local-stopped'); expect(pending()).toHaveLength(1);
    mocks.fetch.mockImplementation(original); await resumeRunningHubNodeTask('n1');
    expect(submitted()).toHaveLength(1); expect(pending()).toEqual([]);
    expect(useAppStore.getState().nodes[0].data.status).toBe('success');
  });
  it('部分批量提交响应丢失保留已知 ID 与未知标记，不重提或丢失确认入口', async () => {
    const original = mocks.fetch.getMockImplementation()!;
    mocks.fetch.mockImplementation(async (url, init) => { if (serial === 1 && !String(url).endsWith('/query')) {
      // 进程在响应到达前退出，也必须能从磁盘记录识别未知提交。
      expect(pending()[0]).toMatchObject({ taskIds: [taskId], runninghubSubmissionUncertain: true });
      throw new Error('lost response');
    } return original(url, init); });
    await expect(generate(2)).rejects.toThrow();
    expect(pending()[0]).toMatchObject({ taskIds: [taskId], runninghubSubmissionUncertain: true });
    mocks.fetch.mockImplementation(original); await resumeRunningHubNodeTask('n1');
    expect(useAppStore.getState().nodes[0].data.status).toBe('success'); expect(pending()).toHaveLength(1);
    completeRunningHubNodeTask('n1'); expect(pending()).toHaveLength(1); expect(submitted()).toHaveLength(2);
  });
  it('批量恢复把所有已保存产物回填同组节点，不再次提交或下载本地文件', async () => {
    const original = mocks.fetch.getMockImplementation()!;
    useAppStore.setState((store) => ({ nodes: [
      { ...store.nodes[0], data: { ...store.nodes[0].data, batchGroupId: 'batch' } },
      { ...store.nodes[0], id: 'n2', data: { ...store.nodes[0].data, batchGroupId: 'batch' } },
    ] }));
    mocks.fetch.mockImplementation(async (url, init) => { if (String(url).endsWith('/query')) throw new Error('offline'); return original(url, init); });
    await expect(generate(2)).rejects.toThrow(); expect(pending()[0].taskIds).toHaveLength(2);
    mocks.fetch.mockImplementation(original); await resumeRunningHubNodeTask('n1');
    expect(useAppStore.getState().nodes.map((node) => node.data.status)).toEqual(['success', 'success']);
    expect(mocks.persist).toHaveBeenCalledTimes(2); expect(submitted()).toHaveLength(2); expect(pending()).toEqual([]);
  });
  it('保存失败可重试，模型切换后不把旧任务写入新模型节点', async () => {
    mocks.persist.mockRejectedValueOnce(new Error('disk full'));
    await expect(generate()).rejects.toThrow('disk full'); expect(pending()[0].runninghubRecoveryState).toBe('save_pending');
    useAppStore.getState().updateNodeData('n1', { model: 'runninghub/nanobanana' });
    await resumeRunningHubNodeTask('n1'); expect(pending()).toHaveLength(1); expect(mocks.persist).toHaveBeenCalledTimes(1);
    useAppStore.getState().updateNodeData('n1', { model: ids.image });
    await resumeRunningHubNodeTask('n1'); expect(pending()).toEqual([]); expect(submitted()).toHaveLength(1);
  });
  it('纯对话恢复等待原消息加载并使用模型查询合同', async () => {
    const message = { id: 'm1', conversationId: 'c1', role: 'assistant' as const, content: '', timestamp: 1, status: 'done' as const };
    useAppStore.setState({ nodes: [], messages: [message] });
    const original = mocks.fetch.getMockImplementation()!;
    mocks.fetch.mockImplementation(async (url, init) => { if (String(url).endsWith('/query')) throw new Error('offline'); return original(url, init); });
    await expect(executeRunningHubModel({ provider: 'runninghub', model: ids.image, prompt: '测试模型内容', runninghubTaskContext: { projectId: 'p1', conversationId: 'c1', messageId: 'm1', deliveryMode: 'chat' } }, 'image', '测试模型内容', {})).rejects.toThrow(taskId);
    useAppStore.setState({ messages: [] }); mocks.fetch.mockImplementation(original); await resumePendingTasks('p1');
    expect(pending()).toHaveLength(1); useAppStore.setState({ messages: [message] });
    await vi.waitFor(() => expect(useAppStore.getState().messages[0].mediaStatus).toBe('succeeded'));
    expect(pending()).toEqual([]); expect(submitted()).toHaveLength(1); expect(useAppStore.getState().messages[0].mediaResult?.provider).toBe('runninghub');
  });
  it('批次第一项终态失败，第二项仍回填原第二个节点，续查不补投', async () => {
    useAppStore.setState((store) => ({ recordOutputHistory: vi.fn(), nodes: [
      { ...store.nodes[0], data: { ...store.nodes[0].data, batchCount: 2, batchGroupId: 'batch' } },
      { ...store.nodes[0], id: 'n2', data: { ...store.nodes[0].data, batchGroupId: 'batch' } },
    ] }));
    const original = mocks.fetch.getMockImplementation()!;
    let offline = true;
    mocks.fetch.mockImplementation(async (url, init) => {
      if (String(url).endsWith('/query')) {
        if (offline) throw new Error('offline');
        if (JSON.parse(String(init.body)).taskId === taskId) return json({ taskId, status: 'FAILED' });
      }
      return original(url, init);
    });
    await expect(generate(2)).rejects.toThrow('模型连接中断，任务保留');
    offline = false;
    await resumeRunningHubNodeTask('n1');
    expect(useAppStore.getState().nodes.map((node) => node.data.status)).toEqual(['error', 'success']);
    expect(useAppStore.getState().nodes[1].data.imageUrl).toContain(String(BigInt(taskId) + 1n));
    expect(pending()).toEqual([]);
    expect(submitted()).toHaveLength(2);
    expect(mocks.persist).toHaveBeenCalledOnce();
  });

  it('所有子任务都明确失败后才可结束该批次', async () => {
    state = 'FAILED';
    await expect(generate(3)).rejects.toThrow('失败');
    expect(pending()).toHaveLength(0);
    expect(submitted()).toHaveLength(3);
    expect(mocks.persist).not.toHaveBeenCalled();
  });

  it('多次独立提交返回同一任务号时中止后续请求，保留原 ID 供核对', async () => {
    mocks.fetch.mockImplementation(async () => json({ taskId, status: 'QUEUED' }));
    await expect(generate(4)).rejects.toThrow('重复任务号');
    expect(submitted()).toHaveLength(2);
    expect(pending()[0]).toMatchObject({ taskIds: [taskId], runninghubSubmissionUncertain: true });
  });

  it('查询兼容包装响应，批次失败不阻止其余成功任务保存', async () => {
    mocks.fetch.mockResolvedValueOnce(json({ data: { taskId, status: 'FAILED' }, code: 200 })).mockResolvedValueOnce(json({ code: 0, data: { taskId: '2', status: 'SUCCESS', results: [{ url: 'https://cdn.test/ok.png' }] } }));
    await expect(queryRunningHubModel(connection, [taskId, '2'], 'image')).resolves.toEqual([{ url: 'https://cdn.test/ok.png', kind: 'image' }]);
    expect(parseRunningHubModelOutputs([{ url: 'https://cdn.test/x.mp4' }, { url: 'https://cdn.test/x.png' }, { url: 'javascript:evil' }], 'image')).toHaveLength(1);
  });
  it.each(['SUCCESS', 'FAILED'])('does not deliver or discard original task on wrong echoed %s', async (status) => {
    mocks.fetch.mockResolvedValueOnce(json({ taskId, status: 'QUEUED' }))
      .mockResolvedValueOnce(json({ taskId: '123', status, results: [{ url: 'https://cdn.test/wrong.png' }] }));
    await expect(generate()).rejects.toThrow('未确认原任务 ID');
    expect(pending()).toEqual([expect.objectContaining({ taskId })]);
    expect(mocks.persist).not.toHaveBeenCalled();
    expect(submitted()).toHaveLength(1);
  });
});

describe('RunningHub 原作业交付', () => {
  it('批次保存中断后复用已有文件，原计划的四个作业各提交一次', async () => {
    const save = mocks.persist.getMockImplementation()!;
    mocks.persist.mockImplementation(async (...args) => {
      if (mocks.persist.mock.calls.length === 3) throw new Error('disk offline');
      return save(...args);
    });
    await expect(generate(4)).rejects.toThrow();
    const ids = pending()[0].taskIds!;
    await resumeRunningHubNodeTask('n1');
    expect(submitted()).toHaveLength(4);
    expect(mocks.persist.mock.calls.map(([url]) => new URL(url).pathname))
      .toEqual([ids[0], ids[1], ids[2], ids[2], ids[3]].map((id) => `/${id}.png`));
    expect(pending()).toEqual([]);
  });
  it('旧回执与只指定节点的确认均不能清除新回执', async () => {
    const original = await generate();
    savePendingTask({ ...pending()[0], attemptId: 'another' });
    completeRunningHubNodeTask('n1');
    completeRunningHubNodeTask('n1', original.taskReceipt);
    expect(pending()[0].attemptId).toBe('another');
  });
  it.each(['原结果', '已替换'])('画布回填后对话保存失败，%s断网时不再查询、提交或重复写历史', async (mode) => {
    const context = { projectId: 'p1', conversationId: 'c1', messageId: 'm1', deliveryMode: 'both' as const };
    useAppStore.setState({ messages: [{ id: 'm1', conversationId: 'c1', role: 'assistant', content: '', timestamp: 1, status: 'done' }] });
    const history = vi.fn(async () => {});
    useAppStore.setState({ recordOutputHistory: history });
    const write = vi.spyOn(chatHistory, 'persistMessage').mockImplementation(async (current) => {
      if (current.mediaStatus === 'succeeded') throw new Error('disk offline');
    });
    try {
      await executeRunningHubModel({ provider: 'runninghub', model: ids.image, prompt: '测试模型内容', nodeId: 'n1',
        runninghubTaskContext: context }, 'image', '测试模型内容', {});
      const requests = mocks.fetch.mock.calls.length;
      mocks.fetch.mockRejectedValue(new Error('offline'));
      await resumeRunningHubNodeTask('n1');
      expect(pending()[0].deliveredNodeStamp).toBeTruthy();
      expect(useAppStore.getState().nodes[0].data.status).toBe('success');
      expect(useAppStore.getState().messages[0].mediaStatus).toBe('paused');
      expect(history).toHaveBeenCalledOnce();
      write.mockResolvedValue(undefined);
      if (mode === '已替换') useAppStore.getState().updateNodeDataTransient('n1', { imageUrl: 'asset://localhost/other' });
      await resumeRunningHubNodeTask('n1');
      expect(history).toHaveBeenCalledOnce();
      expect(mocks.fetch).toHaveBeenCalledTimes(requests);
      expect(mocks.persist).toHaveBeenCalledOnce();
      expect(submitted()).toHaveLength(1);
      if (mode === '已替换') {
        expect(useAppStore.getState().nodes[0].data.imageUrl).toBe('asset://localhost/other');
        expect(pending()).toHaveLength(1);
      } else {
        expect(pending()).toEqual([]);
        expect(useAppStore.getState().messages[0].mediaStatus).toBe('succeeded');
      }
    } finally { write.mockRestore(); }
  });

  it('纯对话的消息写入失败后，只恢复消息，不重复提交或下载', async () => {
    const context = { projectId: 'p1', conversationId: 'c1', messageId: 'm1', deliveryMode: 'chat' as const };
    const message = { id: 'm1', conversationId: 'c1', role: 'assistant' as const, content: '', timestamp: 1, status: 'done' as const };
    useAppStore.setState({ nodes: [], messages: [message] });
    const write = vi.spyOn(chatHistory, 'persistMessage').mockImplementation(async (item) => {
      if (item.mediaStatus === 'succeeded') throw new Error('disk offline');
    });
    try {
      const original = await executeRunningHubModel({ provider: 'runninghub', model: ids.image, prompt: '测试模型内容',
        runninghubTaskContext: context }, 'image', '测试模型内容', {});
      const tracking = original.taskReceipt!.nodeId;
      await expect(resumeMediaNodeTask(tracking, undefined, original.taskReceipt)).rejects.toThrow('保留');
      expect(pending()[0].runninghubRecoveryState).toBe('save_pending');
      expect(useAppStore.getState().messages[0].mediaStatus).not.toBe('succeeded');
      write.mockResolvedValue(undefined);
      await resumeMediaNodeTask(tracking, undefined, original.taskReceipt);
      expect(pending()).toEqual([]);
      expect(mocks.persist).toHaveBeenCalledOnce();
      expect(submitted()).toHaveLength(1);
    } finally { write.mockRestore(); }
  });
});
