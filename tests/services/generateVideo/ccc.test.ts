import { describe, expect, it, vi } from 'vitest';
import { generateVideo } from '../../../src/services/ai/generateVideo';
import { resolveModelExecutionProfile, submitModelProtocol } from '../../../src/services/ai/modelProtocol';
import { registerNativeVideoSubmissionGuard } from '../../../src/services/ai/nativeMedia/nativeVideoSubmissionGuard';
import { assertCccVideoReferenceCapability, CCC_VIDEO_REFERENCE_ORIGIN, prepareRelayonVideoUpload } from '../../../src/services/ai/providers/relayonVideoUpload';
import { CCC_VIDEO_MODEL_MANIFEST } from '../../../src/services/ai/providers/cccVideoModelManifest';
import { useAppStore } from '../../../src/store/useAppStore';
import { setupVideoFixture } from './videoFixture';

const mocks = vi.hoisted(() => ({ executeVideo: vi.fn(), invoke: vi.fn() }));
vi.mock('../../../src/services/comfyWorkflow/comfyWorkflowService', () => ({ executeComfyUIVideoGenerate: mocks.executeVideo }));
vi.mock('@tauri-apps/api/core', async (load) => ({
  ...await load<typeof import('@tauri-apps/api/core')>(), invoke: mocks.invoke,
}));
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
    ['MiniMax-H3', '720p'],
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

  it.each([
    'happywan', 'seedance-2.0-mini', 'seedance-2.0-fast', 'seedance-2.0', 'seedance-2.5',
  ])('%s 不从旧项目提交到原 Grok 路径，即使配置仍显示同一模型', async (modelId) => {
    const fetchMock = stubRequests();
    await expect(generateVideo({ ...configure(modelId), seedanceResolution: '720p' }))
      .rejects.toThrow('可恢复的原生项目');
    expect(fetchMock).not.toHaveBeenCalled();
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

  it('MiniMax-H3 未绑定桌面项目时不上传本机参考图', async () => {
    const fetchMock = stubRequests();

    await expect(generateVideo({
      ...configure('MiniMax-H3'), seedanceResolution: '720p',
      referenceMedia: [{ kind: 'image', role: 'reference', origin: 'connection', url: 'asset://localhost/ccc-local.png' }],
    })).rejects.toThrow(/原画布|HTTPS/);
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

    await expect(generateVideo({ ...configure('MiniMax-H3'), seedanceResolution: '720p' })).rejects.toThrow(/失败/);
    expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.method ?? 'GET'])).toEqual([
      [`${baseUrl}/videos/generations`, 'POST'], [`${baseUrl}/videos/${taskId}`, 'GET'],
    ]);
  });
});


describe('CCC 视频分组本地参考原生表单', () => {
  const local = 'asset://localhost/C%3A%5Cfixtures%5Cprivate-ccc.png';
  const capabilityPath = baseUrl + '/videos/references/capabilities';
  const submissionPath = baseUrl + '/videos/references/generations';
  function fixture(capability = 200) {
    const params = configure('MiniMax-H3');
    const nodeId = 'ccc-fixture-node';
    const projectId = 'ccc-fixture-project';
    useAppStore.setState({
      currentProjectId: projectId,
      projectLoadStatus: 'ready',
      projectExecutionContext: { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, projectId, projectEpoch: 0,
        canvasId: projectId, canvasEpoch: 0, canvasRevision: 0, episodeId: null },
      nodes: [{ id: nodeId, type: 'ai-video', position: { x: 0, y: 0 }, data: {
        label: '图生视频', type: 'ai-video', prompt: params.prompt, provider: params.provider, model: params.model,
      } }],
    });
    vi.stubGlobal('window', { __TAURI_INTERNALS__: { transformCallback: vi.fn(() => 1) } });
    mocks.invoke.mockReset();
    mocks.invoke.mockImplementation(async (name: string, args) => {
      if (name === 'proxy_stream_fetch') {
        args.onEvent.onmessage({ event: 'meta', status: capability, headers: [
          ['content-type', 'application/json'], ['cache-control', 'no-store'],
        ] });
        if (capability === 200) args.onEvent.onmessage({ event: 'chunk', body: btoa(JSON.stringify({ version: 1, model: 'MiniMax-H3' })) });
        args.onEvent.onmessage({ event: 'done' });
        return;
      }
      if (name === 'prepare_relayon_video_upload' || name === 'cancel_relayon_video_upload' || name === 'cancel_proxy_request') return;
      if (name === 'seal_relayon_video_upload') return [{ bytes: 100, mimeType: 'image/png', sha256: '1'.repeat(64) }];
      if (name === 'submit_relayon_video_upload') return {
        status: 200, body: JSON.stringify({ request_id: taskId }), headers: [['content-type', 'application/json']],
      };
      throw new Error('意外的原生命令: ' + name);
    });
    return {
      ...params, nodeId, seedanceResolution: '720p',
      referenceMedia: [{ kind: 'image' as const, role: 'first_frame' as const, origin: 'connection' as const, url: local }],
    };
  }

  it('原生新入口表单不包含本地文件名，返回原查询合同，不重复提交', async () => {
    const params = fixture();
    await assertCccVideoReferenceCapability('ccc-video-key');
    const upload = await prepareRelayonVideoUpload(params.referenceMedia, undefined, CCC_VIDEO_REFERENCE_ORIGIN);
    if (!upload) throw new Error('test fixture did not stage the file');
    try {
      const protocol = resolveModelExecutionProfile(CCC_VIDEO_MODEL_MANIFEST.find((item) => item.id === 'MiniMax-H3')?.executionProfile)!;
      const options = { apiKey: 'ccc-video-key', baseUrl, protocol, relayonUpload: upload, sensitive: true,
        variables: { model: 'MiniMax-H3', prompt, duration: 6, aspectRatio: '16:9', seedanceResolution: '720p',
          inlineReferences: { firstFrame: { url: upload.references[0].url } } } };
      await expect(submitModelProtocol(options)).resolves.toMatchObject({ taskId, poll: { url: baseUrl + '/videos/' + taskId } });
      await expect(submitModelProtocol(options)).rejects.toThrow(/已经提交/);
      const capability = mocks.invoke.mock.calls.find(([name]) => name === 'proxy_stream_fetch');
      expect(capability?.[1].req).toMatchObject({ url: capabilityPath, method: 'GET',
        headers: expect.arrayContaining([['authorization', 'Bearer ccc-video-key']]) });
      const sends = mocks.invoke.mock.calls.filter(([name]) => name === 'submit_relayon_video_upload');
      expect(sends).toHaveLength(1);
      expect(sends[0][1]).toMatchObject({ url: submissionPath, parts: [
        { name: 'model', value: 'MiniMax-H3' }, { name: 'request', value: expect.any(String) }, { name: 'file_0', fileIndex: 0 },
      ] });
      const wire = sends[0][1].parts[1].value;
      expect(JSON.parse(wire)).toMatchObject({
        model: 'MiniMax-H3', duration: 6, aspect_ratio: '16:9', resolution: '720p', image: { url: 'ccc-ref:0' },
      });
      expect(wire).not.toContain('private-ccc.png');
      expect(wire).not.toContain('ccc-video-key');
    } finally { await upload.release(); }
  });

  it('旧服务没有能力，既不暂存也不提交，不回退旧付费入口', async () => {
    const params = fixture(404);
    await expect(generateVideo(params, undefined, registerNativeVideoSubmissionGuard(vi.fn()))).rejects.toThrow(/未启用本地参考/);
    expect(mocks.invoke.mock.calls.filter(([name]) => name === 'proxy_stream_fetch').map(([, args]) => args.req.url))
      .toEqual([capabilityPath]);
    expect(mocks.invoke.mock.calls.some(([name]) => /prepare|submit_relayon/.test(name))).toBe(false);
  });
});
