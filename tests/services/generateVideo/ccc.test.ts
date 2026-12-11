import { describe, expect, it, vi } from 'vitest';
import { generateVideo } from '../../../src/services/ai/generateVideo';
import { CCC_VIDEO_MODEL_MANIFEST } from '../../../src/services/ai/providers/cccVideoModelManifest';
import { useAppStore } from '../../../src/store/useAppStore';
import { setupVideoFixture } from './videoFixture';

const mocks = vi.hoisted(() => ({ executeVideo: vi.fn() }));
vi.mock('../../../src/services/comfyWorkflow/comfyWorkflowService', () => ({ executeComfyUIVideoGenerate: mocks.executeVideo }));
setupVideoFixture(mocks.executeVideo);

const connectionId = 'ccc-video-fixture';
const baseUrl = 'https://cccapi.cn/v1';
const taskId = 'ccc-video-request-1';
const outputPath = `/v1/videos/${taskId}/content`;
const prompt = '纸船顺着溪流经过桥洞';

function configure(modelId: string) {
  const selectedModel = CCC_VIDEO_MODEL_MANIFEST.find((model) => model.id === modelId)!;
  useAppStore.getState().saveProviderConfig(connectionId, {
    name: 'CCC 视频', catalogId: 'cccapi', cccGroup: '视频', baseUrl, apiKey: 'ccc-video-key', selectedModels: [selectedModel],
  });
  const model = useAppStore.getState().config.generalModels!.find((item) => item.providerConfigId === connectionId)!;
  return { provider: 'general', model: `general/${model.id}`, prompt, seedanceDuration: 6, seedanceRatio: '16:9' };
}

function stubRequests(status: unknown = { status: 'done', video: { url: outputPath } }) {
  const fetchMock = vi.fn<typeof fetch>()
    .mockRejectedValue(new Error('未模拟的 CCC 视频网络请求'))
    .mockResolvedValueOnce(Response.json({ request_id: taskId }))
    .mockResolvedValueOnce(Response.json(status));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('CCC 视频分组提交', () => {
  it.each([
    ['seedance-2.5', '1080p'],
    ['seedance-2.0-mini', '720p'],
    ['seedance-2.0-fast', '480p'],
    ['seedance-2.0', '1080p'],
    ['MiniMax-H3', '720p'],
    ['happywan', '1080p'],
  ] as const)('%s 用原分组提交并查询 %s 文生视频', async (modelId, resolution) => {
    const fetchMock = stubRequests();

    await expect(generateVideo({ ...configure(modelId), seedanceResolution: resolution })).resolves.toMatchObject({
      url: `https://cccapi.cn${outputPath}`,
      mediaDownloadAccess: { providerConfigId: connectionId, origin: 'https://cccapi.cn', auth: { type: 'bearer' } },
    });

    expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.method ?? 'GET'])).toEqual([
      [`${baseUrl}/videos/generations`, 'POST'], [`${baseUrl}/videos/${taskId}`, 'GET'],
    ]);
    for (const [, init] of fetchMock.mock.calls) {
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer ccc-video-key');
    }
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
      model: modelId, prompt, duration: 6, aspect_ratio: '16:9', resolution,
    });
  });

  it('MiniMax-H3 按角色发送公网首尾帧与参考图', async () => {
    const first = 'https://media.example/first.png';
    const last = 'https://media.example/last.png';
    const references = ['https://media.example/person.png', 'https://media.example/location.png'];
    const fetchMock = stubRequests();
    useAppStore.setState({ nodes: [{ id: 'person', type: 'ai-image', position: { x: 0, y: 0 },
      data: { label: '角色', type: 'ai-image', imageUrl: references[0] } }] });

    await expect(generateVideo({
      ...configure('MiniMax-H3'), prompt: '让 @{person:角色} 走向桥洞', seedanceResolution: '720p', referenceMedia: [
        { kind: 'image', role: 'last_frame', origin: 'connection', url: last },
        ...references.map((url) => ({ kind: 'image' as const, role: 'reference' as const, origin: 'connection' as const, url })),
        { kind: 'image', role: 'first_frame', origin: 'connection', url: first },
      ],
    })).resolves.toMatchObject({ url: `https://cccapi.cn${outputPath}` });

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `${baseUrl}/videos/generations`, `${baseUrl}/videos/${taskId}`,
    ]);
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({
      model: 'MiniMax-H3', image: { url: first }, last_frame: { url: last },
      prompt: expect.stringContaining('<Picture 2>'),
      reference_images: references.map((url) => ({ url })),
    });
  });

  it('MiniMax-H3 在提交前拒绝本机参考图', async () => {
    const fetchMock = stubRequests();

    await expect(generateVideo({
      ...configure('MiniMax-H3'), seedanceResolution: '720p',
      referenceMedia: [{ kind: 'image', role: 'reference', origin: 'connection', url: 'asset://localhost/ccc-local.png' }],
    })).rejects.toThrow(/公网|HTTPS/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('MiniMax-H3 在提交前拒绝两个首帧', async () => {
    const fetchMock = stubRequests();

    await expect(generateVideo({
      ...configure('MiniMax-H3'), referenceMedia: [
        { kind: 'image', role: 'first_frame', origin: 'connection', url: 'https://media.example/start.png' },
        { kind: 'image', role: 'first_frame', origin: 'connection', url: 'https://media.example/other.png' },
      ],
    })).rejects.toThrow(/首帧.*只能/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['seedance-2.0-mini', 'seedance-2.0-fast'])('%s 在提交前拒绝 1080p', async (modelId) => {
    const fetchMock = stubRequests();

    await expect(generateVideo({ ...configure(modelId), seedanceResolution: '1080p' })).rejects.toThrow(/1080p|分辨率/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('文生视频模型在提交前拒绝参考素材', async () => {
    const fetchMock = stubRequests();

    await expect(generateVideo({
      ...configure('happywan'), seedanceResolution: '720p',
      referenceMedia: [{ kind: 'image', role: 'reference', origin: 'connection', url: 'https://media.example/reference.png' }],
    })).rejects.toThrow(/参考|图像|图片/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('查询返回失败时不重新提交生成', async () => {
    const fetchMock = stubRequests({ status: 'failed', error: { message: 'CCC 测试任务失败' } });

    await expect(generateVideo({ ...configure('seedance-2.5'), seedanceResolution: '720p' })).rejects.toThrow(/失败/);
    expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.method ?? 'GET'])).toEqual([
      [`${baseUrl}/videos/generations`, 'POST'], [`${baseUrl}/videos/${taskId}`, 'GET'],
    ]);
  });
});
