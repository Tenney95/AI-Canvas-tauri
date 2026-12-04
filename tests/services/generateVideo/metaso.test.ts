import { describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../../src/store/useAppStore';
import { generateVideo } from '../../../src/services/ai/generateVideo';
import { METASO_BASE_URL, METASO_H3_VIDEO, METASO_MODEL_MANIFEST } from '../../../src/services/ai/providers/metasoModelManifest';
import { setupVideoFixture } from './videoFixture';

const mocks = vi.hoisted(() => ({ executeVideo: vi.fn() }));
vi.mock('../../../src/services/comfyWorkflow/comfyWorkflowService', () => ({ executeComfyUIVideoGenerate: mocks.executeVideo }));
setupVideoFixture(mocks.executeVideo);

const connectionId = 'metaso-fixture-connection';
const localFrame = 'data:image/png;base64,YQ==';
const publicFrame = 'https://media.example/reference.png?signature=fixture';
const outputUrl = 'https://media.example/generated.mp4';
const taskId = '927460185783629';
const fileId = '92746018578362901';

function configure(modelId: string, baseUrl = METASO_BASE_URL) {
  const selected = METASO_MODEL_MANIFEST.find((item) => item.id === modelId)!;
  useAppStore.getState().saveProviderConfig(connectionId, {
    name: '秘塔测试', catalogId: 'metaso', baseUrl, apiKey: 'metaso-video-fixture', selectedModels: [selected],
  });
  const model = useAppStore.getState().config.generalModels!.find((item) => item.providerConfigId === connectionId)!;
  return { provider: 'general', model: `general/${model.id}`, prompt: '夜色下的宽银幕镜头' };
}

function withOriginalQuery() {
  return [new Response(JSON.stringify({ task_id: taskId })),
    new Response(JSON.stringify({ task: { status: 'succeeded', content: { url: outputUrl } } }))];
}

describe('秘塔视频提交', () => {
  it('H3 通过当前连接上传本机图，只上传一次并保留同图的首尾帧角色', async () => {
    const params = configure(METASO_H3_VIDEO);
    // 厂商也可能以 JSON 数字返回超出 JavaScript 安全整数的文件 ID。
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(`{"base_resp":{"status_code":0},"file":{"file_id":${fileId}}}`));
    for (const response of withOriginalQuery()) fetchMock.mockResolvedValueOnce(response);
    vi.stubGlobal('fetch', fetchMock);
    await expect(generateVideo({
      ...params, seedanceResolution: '768P', seedanceDuration: 6, seedanceRatio: '16:9',
      referenceMedia: [
        { kind: 'image', role: 'first_frame', origin: 'connection', url: localFrame },
        { kind: 'image', role: 'last_frame', origin: 'connection', url: localFrame },
      ],
    })).resolves.toMatchObject({ url: outputUrl });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `${METASO_BASE_URL}/v1/files/upload`,
      `${METASO_BASE_URL}/v2/video_generation`,
      `${METASO_BASE_URL}/v2/query/video_generation/${taskId}`,
    ]);
    for (const [, init] of fetchMock.mock.calls) expect(new Headers(init.headers).get('Authorization')).toBe('Bearer metaso-video-fixture');
    const form = fetchMock.mock.calls[0][1].body as FormData;
    expect(form.get('purpose')).toBe('video_generation_input');
    expect(await (form.get('file') as File).text()).toBe('a');
    const body = JSON.parse(String(fetchMock.mock.calls[1][1].body));
    expect(body).toMatchObject({ model: METASO_H3_VIDEO, duration: 6, resolution: '768P', fast_mode: false });
    expect(body.content.slice(1)).toEqual([
      { type: 'image_url', role: 'first_frame', image_url: { url: `mm_file://${fileId}` } },
      { type: 'image_url', role: 'last_frame', image_url: { url: `mm_file://${fileId}` } },
    ]);
  });

  it('Seedance 保留 HTTPS 素材原地址，与转码后的档位一起提交', async () => {
    const params = configure('seedance-2.0-fast');
    const fetchMock = vi.fn();
    for (const response of withOriginalQuery()) fetchMock.mockResolvedValueOnce(response);
    vi.stubGlobal('fetch', fetchMock);
    await expect(generateVideo({
      ...params, seedanceResolution: '720P', seedanceDuration: 6,
      referenceMedia: [{ kind: 'image', role: 'reference', origin: 'connection', url: publicFrame }],
    })).resolves.toMatchObject({ url: outputUrl });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `${METASO_BASE_URL}/v2/video_generation`, `${METASO_BASE_URL}/v2/query/video_generation/${taskId}`,
    ]);
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toMatchObject({
      model: 'seedance-2.0-fast', duration: 6, resolution: '720p',
      content: [{ type: 'text', text: expect.any(String) },
        { type: 'image_url', role: 'reference_image', image_url: { url: publicFrame } }],
    });
  });

  it.each([
    ['seedance-2.0-fast', localFrame, /可公开访问的 HTTPS/],
    [METASO_H3_VIDEO, 'mm_file://999', /私有文件引用/],
    [METASO_H3_VIDEO, 'https://name:password@media.example/unsafe.png', /可公开访问的 HTTPS/],
  ] as const)('%s 拒绝不受支持的参考素材并停止传输', async (modelId, url, error) => {
    const params = configure(modelId);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(generateVideo({
      ...params, referenceMedia: [{ kind: 'image', role: 'reference', origin: 'connection', url }],
    })).rejects.toThrow(error);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('内置秘塔连接拒绝将 Key 和素材发送到其他站点', async () => {
    const params = configure(METASO_H3_VIDEO, 'https://other.example/api/minimax');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(generateVideo(params)).rejects.toThrow('秘塔连接需要使用官方 API 地址');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('H3 先拦截超过 15 秒的 2K 请求，尚未读取本机图', async () => {
    const params = configure(METASO_H3_VIDEO);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(generateVideo({
      ...params, seedanceResolution: '2K', seedanceDuration: 16,
      referenceMedia: [{ kind: 'image', role: 'reference', origin: 'connection', url: localFrame }],
    })).rejects.toThrow(/4–15 秒/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('H3 本机图读取失败后保留错误，尚未开始上传或生成', async () => {
    const params = configure(METASO_H3_VIDEO);
    const unavailable = 'asset://localhost/unavailable.png';
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(generateVideo({
      ...params, referenceMedia: [{ kind: 'image', role: 'reference', origin: 'connection', url: unavailable }],
    })).rejects.toThrow('获取本地图片参考失败 (404)');
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([unavailable]);
  });

  it('H3 本机图准备期间换 Key 后，旧任务不向任何远端上传', async () => {
    const params = configure(METASO_H3_VIDEO);
    const source = 'asset://localhost/change-key.png';
    const fetchMock = vi.fn().mockImplementationOnce(async () => {
      useAppStore.getState().setProviderKey(connectionId, 'updated-test-key');
      return new Response(new Blob(['a'], { type: 'image/png' }));
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(generateVideo({
      ...params, referenceMedia: [{ kind: 'image', role: 'reference', origin: 'connection', url: source }],
    })).rejects.toThrow('连接配置已变化');
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([source]);
  });
});
