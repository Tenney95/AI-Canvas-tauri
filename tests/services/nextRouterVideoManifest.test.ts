import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assertProviderModelsVideoCapabilities } from '../../src/components/settings/providerConnection/providerConnectionModels';
import { generateVideo, resolveVideoPromptPolishInput } from '../../src/services/ai/generateVideo';
import * as files from '../../src/services/fileService';
import { isOfficialNativeVideoContentUrl, resolvePoll } from '../../src/services/ai/modelProtocolPoll';
import { parseModelExecutionProtocol } from '../../src/services/ai/modelProtocolValidation';
import { captureNativeProtocolContext, nativeProtocolQueryDigest, nativeProtocolTaskDigest, resolveNativeProtocolContext } from '../../src/services/ai/nativeMedia/nativeModelProtocolTask';
import { captureNativeQueryContractId, nativeQueryCredentialProof, resolveNativeQueryContract } from '../../src/services/ai/nativeMedia/nativeProtocolRecovery';
import { resumeNativeVolcengineTask } from '../../src/services/ai/nativeMedia/nativeVolcengineRecovery';
import * as persistence from '../../src/services/ai/nativeMedia/nativeMediaResultPersistence';
import * as messages from '../../src/services/ai/nativeMedia/nativeMediaMessages';
import * as tasks from '../../src/services/indexedDb/nativeMediaTaskRepository';
import * as collection from '../../src/services/indexedDb/nativeMediaCollectionRepository';
import { NEXT_ROUTER_AUDIO_MODELS } from '../../src/services/ai/providers/nextRouterAudio';
import { NEXT_ROUTER_VIDEO_MODELS, usesNextRouterVideoProtocol } from '../../src/services/ai/providers/nextRouterVideoManifest';
import { resolveConfiguredVideoCapability } from '../../src/services/ai/videoModelCapabilityResolver';
import { useAppStore } from '../../src/store/useAppStore';
import type { AIVideoGenParams, MediaReference } from '../../src/types/aiTypes';
import { jsonResponse, setupTransportFixture } from './modelRequestTransport/transportFixture';

const transport = vi.hoisted(() => ({ corsSafeFetch: vi.fn(), logAiResponse: vi.fn() }));
vi.mock('../../src/services/ai/httpTransport', () => transport);
const http = transport.corsSafeFetch;
setupTransportFixture(http);

const origin = 'https://api.openai-next.com';
const baseUrl = origin + '/v1';
const output = 'https://media.example/next.mp4';
const task = 'task_next_123';
const first: MediaReference = { kind: 'image', url: 'https://media.example/start.png', role: 'first_frame', origin: 'connection' };
const last: MediaReference = { ...first, url: 'https://media.example/end.png', role: 'last_frame' };
const image: MediaReference = { ...first, role: 'reference' };
const video: MediaReference = { ...image, kind: 'video', url: 'https://media.example/input.mp4' };
const audio: MediaReference = { ...image, kind: 'audio', role: 'reference_audio', url: 'https://media.example/sound.mp3' };
const seedance = ['doubao-seedance-2-5-260628', 'doubao-seedance-2-0-260128'];
const seedPath = '/seedance/api/v3/contents/generations/tasks';
const videos = '/v1/videos';
const kling = 'kling-4.5-preview';
const flow = 'flow-omni-1.2-flash';
const muse = 'muse-video-2.0';
const grok = 'grok-imagine-video-1.5';
const happy = 'happywan-prime';
const receipts = [
  ...seedance.map((id) => ({ id, path: seedPath, poll: seedPath, accepted: { id: task },
    result: { status: 'succeeded', content: { video_url: output } } })),
  { id: flow, path: videos, poll: videos, accepted: { id: task }, result: { status: 'completed' } },
  { id: muse, path: videos, poll: videos, accepted: { id: task, task_id: 'upstream' }, result: { status: 'completed', video_url: output } },
  { id: grok, path: '/v1/videos/generations', poll: videos, accepted: { request_id: task }, result: { status: 'done', video: { url: output } } },
  { id: 'MiniMax-H3', path: '/hailuo/v2/video_generation', poll: '/hailuo/v2/query/video_generation',
    accepted: { task_id: task }, result: { task: { status: 'succeeded', content: { url: output } } } },
  { id: kling, path: '/klingapi/text-to-video/' + kling, poll: '/klingapi/tasks',
    accepted: { data: { task_id: task } }, result: { data: { status: 'SUCCESS', url: output } } },
  { id: 'magi-2', path: '/miga/v2/generations', poll: '/miga/v2/generations',
    accepted: { id: task }, result: { status: 'succeeded', output: { videoUrl: output } } },
  { id: happy, path: '/ali/api/v1/services/aigc/video-generation/video-synthesis', poll: '/ali/api/v1/tasks',
    accepted: { output: { task_id: task } }, result: { output: { task_status: 'SUCCEEDED', video_url: output } } },
];

function select(id: string) {
  const item = NEXT_ROUTER_VIDEO_MODELS.find((entry) => entry.id === id);
  expect(item?.category).toBe('video');
  const providerConfigId = 'next-fixture';
  useAppStore.setState(({ config }) => ({ config: { ...config,
    providers: { [providerConfigId]: { name: 'Next Router', catalogId: 'next-router', baseUrl, apiKey: 'nr-fixture' } },
    generalModels: [{ ...item!, id: 'video-fixture', providerConfigId, modelId: id }],
  } }));
  return { model: 'general/video-fixture', provider: 'general', prompt: process.env.NEXT_ROUTER_NONCE || '海上的月亮' };
}

async function submit(id: string, referenceMedia: MediaReference[] = [], controls: Partial<AIVideoGenParams> = {}) {
  const { accepted, result } = receipts.find((item) => item.id === id)!;
  http.mockReset().mockRejectedValue(new Error('意外网络请求'));
  http.mockResolvedValueOnce(jsonResponse(accepted)).mockResolvedValueOnce(jsonResponse(result));
  if (id === flow) http.mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'video/mp4' } }));
  const params = select(id);
  const response = await generateVideo({ ...params, referenceMedia, ...controls });
  expect(http).toHaveBeenCalledTimes(id === flow ? 3 : 2);
  const [url, request] = http.mock.calls[0];
  expect(new Headers(request.headers).get('authorization')).toBe('Bearer nr-fixture');
  expect(request.method).toBe('POST');
  expect(http.mock.calls[1][1].method).toBe('GET');
  expect(response.url).toBe(id === flow ? 'data:video/mp4;base64,AQID' : output);
  return { url, body: JSON.parse(request.body), headers: new Headers(request.headers) };
}

describe('Next Router API 视频', () => {
  it('九款候选的媒体合同均可保存', () => {
    expect(NEXT_ROUTER_VIDEO_MODELS.map(({ id }) => id).sort()).toEqual(receipts.map(({ id }) => id).sort());
    assertProviderModelsVideoCapabilities(NEXT_ROUTER_VIDEO_MODELS);
  });

  it.each([
    ...seedance.map((id) => ({ id, images: 9, videos: 1, audios: 1 })),
    { id: 'MiniMax-H3', images: 6, videos: 3, audios: 3 },
    { id: happy, images: 50, videos: 10, audios: 10 },
    { id: 'magi-2', images: 10, videos: 5, audios: 5 },
  ])('$id 参数目录限制各类参考数量，超限不发请求', async ({ id, images, videos, audios }) => {
    expect(NEXT_ROUTER_VIDEO_MODELS.find((entry) => entry.id === id)?.videoCapability).toMatchObject({
      maxImageReferences: images, maxVideoReferences: videos, maxAudioReferences: audios,
    });
    const excess = Array.from({ length: videos + 1 }, (_, index) => ({ ...video, url: video.url + '?index=' + index }));
    await expect(generateVideo({ ...select(id), referenceMedia: excess })).rejects.toThrow(/参考视频/);
    expect(http).not.toHaveBeenCalled();
  });

  it('自定义的同名模型沿用自己的合同', () => {
    const profile = structuredClone(NEXT_ROUTER_VIDEO_MODELS.find((entry) => entry.id === kling)!.executionProfile!);
    profile.protocol!.submit.path = '/custom';
    expect(usesNextRouterVideoProtocol(kling, profile)).toBe(false);
  });

  it.each(receipts)('$id 文生视频从原提交身份恢复查询并取件', async ({ id, path, poll, accepted }) => {
    const { url, body } = await submit(id);
    expect(url).toBe(origin + path);
    expect(JSON.stringify(body)).toContain(process.env.NEXT_ROUTER_NONCE || '海上的月亮');
    const profile = NEXT_ROUTER_VIDEO_MODELS.find((entry) => entry.id === id)!.executionProfile!;
    const protocol = parseModelExecutionProtocol(profile.protocol!);
    const identity = captureNativeProtocolContext(protocol, accepted);
    const context = resolveNativeProtocolContext(protocol, task, identity);
    const restored = resolvePoll(baseUrl, protocol.poll!, protocol.auth, context);
    expect(restored.url).toBe(origin + poll + '/' + task);
    expect(http.mock.calls[1][0]).toBe(restored.url);
    if (process.env.NEXT_ROUTER_NONCE && id === seedance[0]) {
      console.info('NEXT_ROUTER_VIDEO_REQUEST', body.content[0].text, http.mock.calls[1][0]);
    }
    expect(() => resolveNativeProtocolContext(protocol, 'other', identity)).toThrow();
    if (id === flow) {
      expect(restored.resultDownload?.url).toBe(restored.url + '/content');
      expect(http.mock.calls[2][0]).toBe(restored.url + '/content');
      expect(new Headers(http.mock.calls[2][1].headers).get('authorization')).toBe('Bearer nr-fixture');
      expect(isOfficialNativeVideoContentUrl(restored.url + '/content', origin)).toBe(true);
    }
  });

  it.each([...seedance, 'MiniMax-H3'])('%s 区分首尾帧和普通参考，保留带角色的 content', async (id) => {
    const { body } = await submit(id, [first, last]);
    expect(body.content.slice(1)).toEqual([
      { type: 'image_url', role: 'first_frame', image_url: { url: first.url } },
      { type: 'image_url', role: 'last_frame', image_url: { url: last.url } },
    ]);
    if (id === 'MiniMax-H3') expect(body.resolution).toBe('768P');
    if (id === seedance[0]) expect(body).not.toHaveProperty('ratio');
    const reference = await submit(id, [image]);
    expect(reference.body.content[1]).toMatchObject({ role: 'reference_image', image_url: { url: image.url } });
  });

  it('Kling 图生改用首尾帧路径并仅从 outputs 取件', async () => {
    const params = select(kling);
    http.mockResolvedValueOnce(jsonResponse({ data: { task_id: task } }))
      .mockResolvedValueOnce(jsonResponse({ data: { status: 'SUCCESS', outputs: [{ url: output }] } }));
    const result = await generateVideo({ ...params, referenceMedia: [first, last] });
    expect(result.url).toBe(output);
    expect(http.mock.calls[0][0]).toBe(origin + '/klingapi/image-to-video/' + kling);
    expect(JSON.parse(http.mock.calls[0][1].body)).toEqual({
      settings: { resolution: '480p', duration: 5 },
      contents: [{ type: 'prompt', text: params.prompt }, { type: 'first_frame', url: first.url }, { type: 'last_frame', url: last.url }],
    });
  });

  it('Flow 使用字符串时长和单首帧，Muse 使用 reference_images，两者均可内联', async () => {
    const url = 'data:image/webp;base64,QUJD';
    const omni = await submit(flow, [{ ...first, url }], { seedanceResolution: '360p', seedanceRatio: '9:16' });
    expect(omni.body).toMatchObject({ seconds: '5', size: '360x640', input_reference: url });
    const clip = await submit(muse, [{ ...image, url }]);
    expect(clip.body).toMatchObject({ reference_images: [url], seconds: 4 });
  });

  it('Grok 区分首帧和多参考', async () => {
    const frame = await submit(grok, [first]);
    expect(frame.body.image).toEqual({ url: first.url });
    expect(frame.body).not.toHaveProperty('reference_images');
    const refs = await submit(grok, [image, { ...image, url: last.url }]);
    expect(refs.body.reference_images).toEqual([{ url: image.url }, { url: last.url }]);
    expect(refs.body).not.toHaveProperty('image');
  });

  it('HappyWan 传异步头、原始音轨开关，首尾帧与多参考分开', async () => {
    const frames = await submit(happy, [first, last], { generateAudio: false });
    expect(frames.headers.get('X-DashScope-Async')).toBe('enable');
    expect(frames.body.parameters).toMatchObject({ reference_task_type: 'auto', resolution: '720P', audio: false });
    expect(frames.body.input.media).toEqual([{ type: 'first_frame', url: first.url }, { type: 'last_frame', url: last.url }]);
    const refs = await submit(happy, [image, audio, video]);
    expect(refs.body.parameters.reference_task_type).toBe('reference');
    expect(refs.body.input.media).toContainEqual({ type: 'reference_video', url: video.url });
  });

  it('HappyWan 和 MiniMax H3 支持仅尾帧，不把尾帧改为首帧', async () => {
    const wan = await submit(happy, [last], { prompt: '' });
    expect(wan.body.parameters.reference_task_type).toBe('auto');
    expect(wan.body.input).toEqual({ media: [{ type: 'last_frame', url: last.url }] });
    const h3 = await submit('MiniMax-H3', [last]);
    expect(h3.body.content.slice(1)).toEqual([{ type: 'image_url', role: 'last_frame', image_url: { url: last.url } }]);
  });

  it('MAGI-2 分类型组装三个 URL，文本不重复', async () => {
    const { body } = await submit('magi-2', [image, audio, video]);
    expect(body.parts).toHaveLength(4);
    expect(body.parts).toContainEqual({ type: 'reference_image', image: { url: image.url } });
    expect(body.parts).toContainEqual({ type: 'reference_video', video: { url: video.url } });
    expect(body.parts).toContainEqual({ type: 'reference_audio', audio: { url: audio.url } });
  });

  it('非法模式、超时长或非公开引用均不发请求', async () => {
    await expect(generateVideo({ ...select(flow), referenceMedia: [last] })).rejects.toThrow(/尾帧/);
    await expect(generateVideo({ ...select(kling), referenceMedia: [image] })).rejects.toThrow(/首帧/);
    await expect(generateVideo({ ...select('magi-2'), referenceMedia: [{ ...video, url: 'data:video/mp4;base64,QUJD' }] })).rejects.toThrow(/HTTPS/);
    await expect(generateVideo({ ...select(seedance[0]), referenceMedia: [first, { ...image, url: last.url }] })).rejects.toThrow(/混用/);
    await expect(generateVideo({ ...select(seedance[1]), seedanceDuration: 16 })).rejects.toThrow();
    await expect(generateVideo({ ...select(happy), seedanceDuration: 5.5 })).rejects.toThrow(/整秒/);
    expect(http).not.toHaveBeenCalled();
  });

  it('提交结果未知时不重投', async () => {
    http.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(generateVideo(select(muse))).rejects.toThrow();
    expect(http).toHaveBeenCalledOnce();
  });

  it('任务失败时停止查询且不重投', async () => {
    http.mockResolvedValueOnce(jsonResponse({ id: task }))
      .mockResolvedValueOnce(jsonResponse({ status: 'failed', error: { message: 'fixture failed' } }));
    await expect(generateVideo(select(seedance[0]))).rejects.toThrow(/fixture failed/);
    expect(http.mock.calls.map(([, request]) => request.method)).toEqual(['POST', 'GET']);
  });
});

describe('Next Router 本机视频参考图', () => {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j8Z0AAAAASUVORK5CYII=';
  const local = { ...image, url: png };
  const h3 = 'MiniMax-H3';

  it.each(['asset', 'https'])('H3 生成图 #15 同时连线和点名到 #16，润色与提交只引用一次本机原图 (%s)', async (type) => {
    const asset = 'asset://localhost/generated-15.png';
    const imageUrl = type === 'asset' ? asset : 'https://media.example/generated-15.png';
    vi.spyOn(files, 'getAssetUrlFromPath').mockResolvedValue(asset);
    const read = vi.spyOn(files, 'readFileToDataUrl').mockResolvedValueOnce(png);
    useAppStore.setState({ nodes: [
      { id: 'source-15', type: 'ai-image', position: { x: 0, y: 0 }, data: {
        type: 'ai-image', label: '#15', imageUrl, filePath: '/fixture/generated-15.png', sourceUrl: 'https://expired.example/old.png',
      } },
      { id: 'target-16', type: 'ai-video', position: { x: 300, y: 0 }, data: { type: 'ai-video', label: '#16' } },
    ], edges: [{ id: 'edge-15-16', source: 'source-15', target: 'target-16' }] });
    const token = process.env.NEXT_ROUTER_NONCE || '测试';
    const controls = { nodeId: 'target-16', prompt: '让 @{source-15:生成图} 缓慢移动 ' + token };
    const polish = await resolveVideoPromptPolishInput({ ...select(h3), ...controls });
    expect(polish.references).toEqual([{ kind: 'image', role: 'reference_image', index: 1 }]);
    expect(read).not.toHaveBeenCalled();
    const { body } = await submit(h3, [], controls);
    expect(read.mock.calls.map(([url]) => url)).toEqual([asset]);
    expect(body.content[0].text).toContain(token);
    expect(body.content.slice(1)).toEqual([{ type: 'image_url', role: 'reference_image', image_url: { url: png } }]);
    expect(JSON.stringify(body)).not.toMatch(/asset:|expired\.example|source-15|generated-15/);
    if (process.env.NEXT_ROUTER_NONCE) console.log('NEXTROUTER_E2E', h3, type, body.content[0].text, body.content.length - 1);
  });

  it.each([...seedance, h3])('%s 本机普通参考与首尾帧均按原顺序发送', async (id) => {
    const refs = await submit(id, [image, local]);
    expect(refs.body.content.slice(1)).toEqual([image.url, png].map((url) => ({
      type: 'image_url', role: 'reference_image', image_url: { url },
    })));
    const frames = await submit(id, [{ ...first, url: png }, last]);
    expect(frames.body.content.slice(1)).toEqual([
      { type: 'image_url', role: 'first_frame', image_url: { url: png } },
      { type: 'image_url', role: 'last_frame', image_url: { url: last.url } },
    ]);
  });

  it('HappyWan 本机图混用带文件副本的公网音视频，后两者保持 HTTPS', async () => {
    const { body } = await submit(happy, [local, { ...video, filePath: '/fixture/clip.mp4' }, { ...audio, filePath: '/fixture/a.mp3' }]);
    expect(body.input.media).toEqual([
      { type: 'reference_image', url: png }, { type: 'reference_video', url: video.url }, { type: 'reference_audio', url: audio.url },
    ]);
  });

  it('H3 点名带本地副本的视频时保留其公网地址', async () => {
    useAppStore.setState({ nodes: [
      { id: 'clip', type: 'ai-video', position: { x: 0, y: 0 }, data: {
        type: 'ai-video', label: '视频', videoUrl: video.url, filePath: '/fixture/clip.mp4',
      } },
    ] });
    class Clip {
      duration = 3;
      videoWidth = 640;
      onloadedmetadata: (() => void) | null = null;
      removeAttribute = vi.fn();
      load() { this.onloadedmetadata?.(); }
    }
    vi.stubGlobal('HTMLVideoElement', Clip);
    vi.stubGlobal('document', { createElement: () => new Clip() });
    try {
      const { body } = await submit(h3, [local], { prompt: '模仿 @{clip:视频} 的运镜' });
      expect(body.content.slice(1)).toEqual([
        { type: 'image_url', role: 'reference_image', image_url: { url: png } },
        { type: 'video_url', role: 'reference_video', video_url: { url: video.url } },
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('Grok、Kling 和 MAGI-2 分别沿用各自的图片字段', async () => {
    const start = { ...first, url: png };
    expect((await submit(grok, [local])).body.reference_images).toEqual([{ url: png }]);
    expect((await submit(grok, [start])).body.image).toEqual({ url: png });
    expect((await submit(kling, [start])).body.contents[1]).toEqual({ type: 'first_frame', url: png });
    expect((await submit('magi-2', [local])).body.parts[1]).toEqual({ type: 'reference_image', image: { url: png } });
  });

  it('本地音视频、伪装音频和损坏的图片在提交前拦截', async () => {
    const params = select(h3);
    for (const ref of [
      { ...audio, url: 'data:audio/mpeg;base64,QUJD' }, { ...video, url: 'asset://localhost/input.mp4' },
      { ...image, url: 'data:audio/mpeg;base64,QUJD' }, { ...image, url: 'data:image/png;base64,!!!' },
    ]) {
      await expect(generateVideo({ ...params, referenceMedia: [image, ref] })).rejects.toThrow();
    }
    expect(http).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('渠道拒收本机参考图时不改传图床或重投', async () => {
    http.mockResolvedValueOnce(new Response('image rejected', { status: 400 }));
    await expect(generateVideo({ ...select(h3), referenceMedia: [local] })).rejects.toThrow();
    expect(http.mock.calls.map(([url, init]) => [url, init.method])).toEqual([[origin + '/hailuo/v2/video_generation', 'POST']]);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('本机图片读取失败时不回退过期链接或公共图床', async () => {
    const read = vi.spyOn(files, 'readFileToDataUrl').mockResolvedValueOnce(null);
    await expect(generateVideo({ ...select(h3), referenceMedia: [
      { ...image, url: 'asset://localhost/missing.png', sourceUrl: image.url },
    ] })).rejects.toThrow(/无法读取本地图片/);
    expect(read).toHaveBeenCalledOnce();
    expect(http).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('同一请求的本机首尾帧共享 48 MiB 预算，超限时不提交', async () => {
    const read = vi.spyOn(files, 'readFileToDataUrl').mockImplementation(async (_, options) => {
      const budget = options?.dataUrlBudget;
      expect(budget?.maxBytes).toBe(48 * 1024 * 1024);
      files.consumeMediaDataUrlBudgetBytes(budget, 25 * 1024 * 1024);
      return png;
    });
    await expect(generateVideo({ ...select(h3), referenceMedia: [
      { ...first, url: 'asset://localhost/start.png' }, { ...last, url: 'asset://localhost/end.png' },
    ] })).rejects.toThrow(/转换总上限/);
    expect(read).toHaveBeenCalledTimes(2);
    expect(http).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});

describe('Next Router 视频原厂画幅和分辨率', () => {
  const ratios = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'];
  const adaptive = [...ratios, 'adaptive'];
  const h3 = 'MiniMax-H3';
  const find = (id: string) => NEXT_ROUTER_VIDEO_MODELS.find((item) => item.id === id)!;

  it.each([
    ...seedance.map((id) => ({ id, resolutions: ['480p', '720p', '1080p', '4k'], allowed: adaptive })),
    { id: flow, resolutions: ['360p', '720p', '1080p', '4k'], allowed: ['16:9', '9:16'] },
    { id: grok, resolutions: ['480p', '720p', '1080p'], allowed: [...ratios, '3:2', '2:3', '5:2'] },
    { id: happy, resolutions: ['480P', '720P', '1080P', '4K'], allowed: [...adaptive, 'UHD', 'DCI'] },
    { id: h3, resolutions: ['768P', '2K'], allowed: adaptive },
    { id: kling, resolutions: ['480p', '1080p'], allowed: adaptive },
    { id: muse, resolutions: ['720p'], allowed: ratios },
    { id: 'magi-2', resolutions: ['1080p'], allowed: adaptive },
  ])('$id 仅暴露原厂支持的档位', ({ id, resolutions, allowed }) => {
    const caps = find(id).videoCapability!;
    expect(caps.resolutions?.toSorted()).toEqual(resolutions.toSorted());
    expect(caps.ratios?.toSorted()).toEqual(allowed.toSorted());
  });

  it.each(seedance)('%s 4K 发送小写 4k，首帧按版本处理画幅', async (id) => {
    const text = await submit(id, [], { seedanceResolution: '4K', seedanceRatio: '21:9' });
    expect(text.body).toMatchObject({ resolution: '4k', ratio: '21:9' });
    const frame = await submit(id, [first], { seedanceResolution: '1080p', seedanceRatio: '4:3' });
    expect(frame.body.resolution).toBe('1080p');
    if (id === seedance[0]) expect(frame.body).not.toHaveProperty('ratio');
    else expect(frame.body.ratio).toBe('4:3');
  });

  it.each([
    ['360p', '640x360'], ['720p', '1280x720'], ['1080p', '1920x1080'], ['4k', '3840x2160'],
  ])('Flow %s 的横竖屏发送实际像素', async (resolution, size) => {
    const wide = await submit(flow, [], { seedanceResolution: resolution, seedanceRatio: '16:9' });
    expect(wide.body.size).toBe(size);
    const portrait = await submit(flow, [first], { seedanceResolution: resolution, seedanceRatio: '9:16' });
    expect(portrait.body.size).toBe(size.split('x').reverse().join('x'));
  });

  it('Grok 1080p 可文生和首帧，普通参考最高 720p，首帧跟随原图', async () => {
    const text = await submit(grok, [], { seedanceResolution: '1080p', seedanceRatio: '5:2' });
    expect(text.body).toMatchObject({ resolution: '1080p', aspect_ratio: '5:2' });
    const frame = await submit(grok, [first], { seedanceResolution: '1080p', seedanceRatio: '1:1' });
    expect(frame.body.resolution).toBe('1080p');
    expect(frame.body).not.toHaveProperty('aspect_ratio');
    const refs = await submit(grok, [image], { seedanceResolution: '720p', seedanceRatio: '21:9' });
    expect(refs.body).toMatchObject({ resolution: '720p', aspect_ratio: '21:9' });
    http.mockClear();
    await expect(generateVideo({ ...select(grok), referenceMedia: [image], seedanceResolution: '1080p' })).rejects.toThrow(/分辨率/);
    expect(http).not.toHaveBeenCalled();
  });

  it('HappyWan 仅 4K 文生与参考开放 UHD/DCI，低档和首尾帧拒绝特殊画幅', async () => {
    for (const referenceMedia of [[], [image]]) {
      const auto = await submit(happy, referenceMedia, { seedanceRatio: 'adaptive' });
      expect(auto.body.parameters.ratio).toBe('adaptive');
      for (const ratio of ['UHD', 'DCI']) {
        const clip = await submit(happy, referenceMedia, { seedanceResolution: '4k', seedanceRatio: ratio });
        expect(clip.body.parameters).toMatchObject({ resolution: '4K', ratio });
      }
    }
    const frame = await submit(happy, [first], { seedanceResolution: '4K', seedanceRatio: '9:16' });
    expect(frame.body.parameters).toMatchObject({ resolution: '4K', ratio: '9:16' });
    http.mockClear();
    await expect(generateVideo({ ...select(happy), seedanceResolution: '1080P', seedanceRatio: 'UHD' })).rejects.toThrow(/宽高比/);
    await expect(generateVideo({ ...select(happy), referenceMedia: [first], seedanceResolution: '4K', seedanceRatio: 'DCI' })).rejects.toThrow(/宽高比/);
    expect(http).not.toHaveBeenCalled();
  });

  it('普通 MiniMax H3 2K 首尾帧强制自适应，文生须固定比例', async () => {
    const frames = await submit(h3, [first, last], { seedanceResolution: '2k', seedanceRatio: '1:1' });
    expect(frames.body).toMatchObject({ resolution: '2K', ratio: 'adaptive' });
    const endOnly = await submit(h3, [last], { seedanceResolution: '2K' });
    expect(endOnly.body.ratio).toBe('adaptive');
    expect(endOnly.body.content.slice(1)).toEqual([{ type: 'image_url', role: 'last_frame', image_url: { url: last.url } }]);
    const refs = await submit(h3, [image], { seedanceResolution: '2K', seedanceRatio: '3:4' });
    expect(refs.body).toMatchObject({ resolution: '2K', ratio: '3:4' });
    http.mockClear();
    await expect(generateVideo({ ...select(h3), referenceMedia: [last], prompt: '', seedanceResolution: '2K' }))
      .rejects.toThrow(/需要提示词/);
    await expect(generateVideo({ ...select(h3), seedanceRatio: 'adaptive' })).rejects.toThrow(/宽高比/);
    await expect(generateVideo({ ...select(h3), seedanceResolution: '480P' })).rejects.toThrow(/分辨率/);
    expect(http).not.toHaveBeenCalled();
  });

  it('Kling 图生不发比例，Muse 和 MAGI 固定档位不额外注入请求字段', async () => {
    const clip = await submit(kling, [first], { seedanceResolution: '1080p', seedanceRatio: '21:9' });
    expect(clip.body.settings.resolution).toBe('1080p');
    expect(clip.body.settings).not.toHaveProperty('aspect_ratio');
    const meta = await submit(muse, [], { seedanceResolution: '720p', seedanceRatio: '21:9' });
    expect(meta.body.aspect_ratio).toBe('21:9');
    expect(meta.body).not.toHaveProperty('resolution');
    const magi = await submit('magi-2', [], { seedanceResolution: '1080p', seedanceRatio: 'adaptive' });
    expect(magi.body.aspectRatio).toBe('adaptive');
    expect(magi.body).not.toHaveProperty('resolution');
  });

  it('原内置合同只升级完整旧尺寸快照，保留部分声明、自定义参数与用户协议', () => {
    const entry = find(seedance[0]);
    const profile = entry.executionProfile!;
    const old = { ...structuredClone(entry.videoCapability!), resolutions: ['480p', '720p'] };
    const resolved = resolveConfiguredVideoCapability('next-router', entry.id, profile, old);
    expect(resolved?.resolutions).toContain('4k');
    expect(old.resolutions).toEqual(['480p', '720p']);
    for (const custom of [{ ...old, maxDuration: 12 }, { resolutions: ['480p'] }, { ...entry.videoCapability, defaultResolution: '480p' }]) {
      expect(resolveConfiguredVideoCapability('next-router', entry.id, profile, custom)).toEqual(custom);
    }
    const edited = structuredClone(profile);
    edited.protocol!.submit.path = '/custom';
    expect(resolveConfiguredVideoCapability('next-router', entry.id, edited, old)).toEqual(old);
    expect(resolveConfiguredVideoCapability('custom-openai', entry.id, profile, old)).toEqual(old);
  });
});

const audioOutput = 'https://media.example/next.mp3';
const resumable = [
  ...receipts.map((item) => ({ ...item, category: 'video' as const })),
  { id: 'eleven_v4', category: 'audio' as const, poll: '/elevenlabs/v1/tasks',
    accepted: { data: { task_id: task } }, result: { status: 'completed', outputs: [audioOutput] } },
  { id: 'suno-v6.1', category: 'audio' as const, poll: '/suno-music/fetch',
    accepted: { data: task }, result: { data: { status: 'SUCCESS', data: { clips: [{ audio_url: audioOutput }] } } } },
  { id: 'muse-podcast', category: 'audio' as const, poll: '/v1/videos',
    accepted: { id: task }, result: { status: 'completed', video_url: audioOutput } },
];

describe('Next Router 原生自动续查', () => {
  beforeEach(() => { vi.stubGlobal('crypto', webcrypto); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it.each(resumable)('$id 重启后只用原任务 GET 取件，拒绝身份变化', async ({ id, category, poll, accepted, result }) => {
    const catalog = 'next-router';
    const models = category === 'video' ? NEXT_ROUTER_VIDEO_MODELS : NEXT_ROUTER_AUDIO_MODELS;
    const protocol = parseModelExecutionProtocol(models.find((item) => item.id === id)!.executionProfile!.protocol!);
    const digest = await nativeProtocolQueryDigest(id, protocol);
    const serverId = await captureNativeQueryContractId(catalog, category, id, digest);
    expect(serverId).toMatch(/^next-router-.+-v1$/);
    const frozen = await resolveNativeQueryContract(serverId, catalog, category, id, digest);
    expect(frozen?.submit.path).toBe('/recovery-only');
    expect(frozen?.submit.body).toBeUndefined();
    expect(frozen?.poll).toEqual(protocol.poll);
    const other = category === 'video' ? 'audio' : 'video';
    expect(await resolveNativeQueryContract(serverId, catalog, other, id, digest)).toBeUndefined();
    expect(await resolveNativeQueryContract(serverId, catalog, category, id, 'f'.repeat(64))).toBeUndefined();
    expect(await resolveNativeQueryContract(serverId, 'custom-openai', category, id, digest)).toBeUndefined();

    const operationId = crypto.randomUUID(), providerConfigId = 'next-fixture', apiKey = 'nr-fixture';
    const canvas = { kind: 'canvas' as const, schemaVersion: 2 as const, modelGeneration: 1 as const, runtimeEpoch: 'new-runtime',
      projectId: 'p2-' + crypto.randomUUID(), canvasId: 'c2-' + crypto.randomUUID(),
      canvasEpoch: 0, projectEpoch: 0, canvasRevision: 1, episodeId: null };
    const record: tasks.NativeMediaTaskRecord = {
      kind: 'native-media-task-v1', projectId: 'media-task:' + operationId, ownerProjectId: canvas.projectId, operationId,
      canvasId: canvas.canvasId, episodeId: null, canvasEpoch: 0, projectEpoch: 0, sourceCanvasRevision: 1,
      nodeId: 'output', fingerprintScheme: 'media-input-v3', inputFingerprint: 'a'.repeat(64), providerConfigId, providerBase: baseUrl,
      modelRef: 'general/original', protocolDigest: await nativeProtocolTaskDigest(id, protocol), category,
      submissionKind: 'async', status: 'submitted', remoteTaskId: task, pollContext: captureNativeProtocolContext(protocol, accepted),
      lease: crypto.randomUUID(), revision: 1, createdAt: 1, updatedAt: 1,
      recovery: { kind: 'general-protocol', modelId: id, serverId, digest,
        credentialProof: await nativeQueryCredentialProof(operationId, providerConfigId, apiKey) },
    };
    expect(JSON.stringify(record)).not.toContain(apiKey);

    // 重启后只有回执和原连接，当前模型目录不再提供该项。仅替换本地账本和产物读写。
    const commit = vi.fn().mockResolvedValue(undefined);
    const reopen = (key: string) => useAppStore.setState(({ config }) => ({
      currentProjectId: canvas.canvasId, projectLoadStatus: 'ready', projectExecutionContext: canvas, commitNativeMediaResult: commit,
      config: { ...config, generalModels: [], providers: { [providerConfigId]: {
        name: 'Next Router', catalogId: catalog, baseUrl, apiKey: key,
      } } },
    }));
    vi.spyOn(tasks, 'listNativeMediaTasks').mockResolvedValue([structuredClone(record)]);
    vi.spyOn(tasks, 'claimNativeMediaRecovery').mockResolvedValue(structuredClone(record));
    vi.spyOn(tasks, 'isNativeMediaLeaseCurrent').mockResolvedValue(true);
    const persist = vi.spyOn(persistence, 'persistNativeMediaResult').mockResolvedValue({
      category, relativePath: 'media/output.' + (category === 'video' ? 'mp4' : 'mp3'), bytes: 3, sha256: 'b'.repeat(64),
    });
    vi.spyOn(collection, 'retainNativeMediaOutputs').mockResolvedValue(record);
    vi.spyOn(messages, 'projectNativeMediaMessages').mockResolvedValue(undefined);
    const resume = () => resumeNativeVolcengineTask(operationId, undefined, {
      expectedSubmission: { lease: record.lease, revision: record.revision },
    });
    reopen('different-key');
    await expect(resume()).rejects.toThrow(/API Key/);
    expect(http).not.toHaveBeenCalled();
    reopen(apiKey);
    http.mockResolvedValueOnce(jsonResponse(result));
    if (id === flow) http.mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'video/mp4' } }));
    await resume();
    const expectedUrl = origin + poll + '/' + task;
    expect(http.mock.calls.map(([url, init]) => [init.method, url])).toEqual([
      ['GET', expectedUrl], ...(id === flow ? [['GET', expectedUrl + '/content']] : []),
    ]);
    expect(persist.mock.calls[0][0]).toBe(id === flow ? 'data:video/mp4;base64,AQID' : category === 'audio' ? audioOutput : output);
    expect(commit).toHaveBeenCalledOnce();
    expect(commit.mock.calls[0][0].remoteTaskId).toBe(task);
    expect(commit.mock.calls[0][0].operationId).toBe(operationId);
  });
});
