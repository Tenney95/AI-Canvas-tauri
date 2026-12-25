/**
 * martllmModelManifest — 回归测试：MartLLM 图片与视频模型清单。
 * 全部为本地 mock：只验证请求渲染、轮询地址、同源下载与响应路径，不调用真实接口。
 */
import { describe, expect, it, vi } from 'vitest';
import { assertProviderModelsVideoCapabilities } from '../../src/components/settings/providerConnection/providerConnectionModels';
import { buildCanonicalVideoProtocolVariables } from '../../src/services/ai/generateVideo';
import {
  buildModelProtocolRequest,
  pollResolvedModelProtocol,
  previewModelProtocolResponse,
  submitModelProtocol,
} from '../../src/services/ai/modelProtocol';
import { resolvePoll } from '../../src/services/ai/modelProtocolPoll';
import { parseModelExecutionProtocol, validateModelExecutionProtocol } from '../../src/services/ai/modelProtocolValidation';
import { fetchProviderModelCatalog, getProviderDefinition } from '../../src/services/ai/providerCatalogService';
import { getProviderPolicy } from '../../src/services/ai/providerPolicies';
import { MARTLLM_BASE_URL, MARTLLM_MODEL_MANIFEST } from '../../src/services/ai/providers/martllmModelManifest';
import { resolveCanonicalVideoRequest } from '../../src/services/ai/videoRequestResolver';
import type { MediaReference } from '../../src/types/aiTypes';

const PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function model(id: string) {
  return MARTLLM_MODEL_MANIFEST.find((item) => item.id === id)!;
}

describe('MartLLM 模型清单', () => {
  it('注册独立厂商，本地清单目录不发网络请求，参考素材内联', async () => {
    expect(getProviderDefinition('martllm')).toMatchObject({
      id: 'martllm',
      defaultBaseUrl: MARTLLM_BASE_URL,
      catalogAdapter: 'local-manifest',
      models: MARTLLM_MODEL_MANIFEST,
    });
    expect(getProviderPolicy('martllm')).toMatchObject({
      syncGeneralModels: true, referenceTransport: 'inline-data', publicUploadFallback: 'deny',
    });
    expect(MARTLLM_MODEL_MANIFEST.map((item) => [item.id, item.category])).toEqual([
      ['google/nano-banana-2', 'image'],
      ['google/nano-banana-2-edit', 'image'],
      ['bytedance/seedream-4.5', 'image'],
      ['alibaba/happy-wan/text-to-video', 'video'],
      ['alibaba/happy-wan/image-to-video', 'video'],
    ]);
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const result = await fetchProviderModelCatalog({
      providerId: 'martllm-connection',
      config: { catalogId: 'martllm', name: 'MartLLM', apiKey: 'fixture' },
      fallbackModels: [...MARTLLM_MODEL_MANIFEST],
    });
    expect(result.source).toBe('local-manifest');
    expect(result.models.map(({ id }) => id).sort()).toEqual(MARTLLM_MODEL_MANIFEST.map(({ id }) => id).sort());
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(() => assertProviderModelsVideoCapabilities(result.models)).not.toThrow();
  });

  it('所有协议都通过本地 schema 校验', () => {
    for (const item of MARTLLM_MODEL_MANIFEST) {
      expect(validateModelExecutionProtocol(item.executionProfile?.protocol), item.id).toEqual([]);
    }
  });

  it('图片请求只发送目录声明的字段，并要求 b64_json', () => {
    const plain = buildModelProtocolRequest({
      baseUrl: MARTLLM_BASE_URL, apiKey: 'fixture',
      protocol: model('google/nano-banana-2').executionProfile!.protocol!,
      variables: { model: 'google/nano-banana-2', prompt: '雨夜的短剧街道', aspectRatio: '9:16', imageSize: '2K' },
    });
    expect(plain.url).toBe('https://api.martllm.com/v1/images/generations');
    expect(plain.renderedBody).toEqual({
      model: 'google/nano-banana-2', prompt: '雨夜的短剧街道',
      aspect_ratio: '9:16', resolution: '2K', response_format: 'b64_json',
    });

    const edit = buildModelProtocolRequest({
      baseUrl: MARTLLM_BASE_URL, apiKey: 'fixture',
      protocol: model('google/nano-banana-2-edit').executionProfile!.protocol!,
      variables: {
        model: 'google/nano-banana-2-edit', prompt: '把外套换成红色', aspectRatio: 'auto', imageSize: '1K',
        inlineReferences: [PIXEL],
      },
    });
    expect(edit.renderedBody).toEqual({
      model: 'google/nano-banana-2-edit', prompt: '把外套换成红色',
      aspect_ratio: 'auto', resolution: '1K', input_images: [PIXEL], response_format: 'b64_json',
    });

    const seedream = buildModelProtocolRequest({
      baseUrl: MARTLLM_BASE_URL, apiKey: 'fixture',
      protocol: model('bytedance/seedream-4.5').executionProfile!.protocol!,
      variables: { model: 'bytedance/seedream-4.5', prompt: '海报', size: '1536x1024' },
    });
    expect(seedream.renderedBody).toEqual({
      model: 'bytedance/seedream-4.5', prompt: '海报', size: '1536x1024', response_format: 'b64_json',
    });
    expect(model('bytedance/seedream-4.5').imageCapability?.dimensionPresets?.['1K']?.['3:2']).toEqual([1536, 1024]);

    const parsed = parseModelExecutionProtocol(model('google/nano-banana-2').executionProfile!.protocol!);
    expect(parsed.mode).toBe('sync');
    expect(parsed.response.result).toEqual({ base64Path: 'data.*.b64_json', mimeType: 'image/png' });
    expect(parsed.response.errorPath).toBe('error.message');
  });

  it('视频请求使用小写分辨率档位与 duration_seconds，首尾帧分别映射', () => {
    const compile = (id: string, references: MediaReference[]) => {
      const config = model(id);
      const request = resolveCanonicalVideoRequest(
        { model: id, provider: 'general', prompt: '镜头推近', seedanceDuration: 10, generateAudio: true },
        { capability: config.videoCapability, references },
      );
      return buildModelProtocolRequest({
        baseUrl: MARTLLM_BASE_URL, apiKey: 'fixture',
        protocol: config.executionProfile!.protocol!,
        variables: buildCanonicalVideoProtocolVariables(request),
      });
    };

    const text = compile('alibaba/happy-wan/text-to-video', []);
    expect(text.url).toBe('https://api.martllm.com/v1/video/generations');
    expect(text.renderedBody).toEqual({
      model: 'alibaba/happy-wan/text-to-video', prompt: '镜头推近',
      aspect_ratio: '16:9', resolution: '720p', duration_seconds: 10, audio: true,
    });

    const frame: MediaReference = { kind: 'image', origin: 'connection', role: 'first_frame', url: PIXEL };
    const frames = compile('alibaba/happy-wan/image-to-video', [frame, { ...frame, role: 'last_frame', url: 'https://example.com/last.png' }]);
    expect(frames.renderedBody).toEqual({
      model: 'alibaba/happy-wan/image-to-video', prompt: '镜头推近',
      aspect_ratio: '16:9', resolution: '720p', duration_seconds: 10, audio: true,
      image_url: PIXEL, end_image_url: 'https://example.com/last.png',
    });
  });

  it('从 id 构建轮询地址，并解析完成、失败与过期响应', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({
      id: 'job_fixture', status: 'queued', poll_url: '/v1/video/generations/job_fixture',
    }), { status: 202, headers: { 'Content-Type': 'application/json' } })));

    const protocol = model('alibaba/happy-wan/text-to-video').executionProfile!.protocol!;
    const submitted = await submitModelProtocol({
      apiKey: 'fixture',
      baseUrl: MARTLLM_BASE_URL,
      protocol,
      variables: {
        model: 'alibaba/happy-wan/text-to-video', prompt: '海浪', aspectRatio: '16:9',
        resolution: '720p', duration: 5, generateAudio: false,
      },
    });
    expect(submitted.taskId).toBe('job_fixture');
    expect(submitted.poll).toMatchObject({
      method: 'GET',
      url: 'https://api.martllm.com/v1/video/generations/job_fixture',
      statusPath: 'status',
      successValues: ['succeeded'],
      failureValues: ['failed', 'canceled', 'expired'],
      resultUrlPath: 'results.*.url',
      intervalMs: 5_000,
    });

    const parsed = parseModelExecutionProtocol(protocol);
    expect(previewModelProtocolResponse(parsed, {
      id: 'job_fixture', status: 'succeeded',
      results: [{ artifact_index: 0, url: 'https://api.martllm.com/v1/media/artifacts/job_fixture/0', content_type: 'video/mp4' }],
    }).find(({ id }) => id === 'poll-result-url')?.values).toEqual(['https://api.martllm.com/v1/media/artifacts/job_fixture/0']);
    expect(parsed.poll?.response.errorPath).toBe('error.message');
  });

  it('视频运行中续查同一任务，完成后带同一个 Key 下载同源结果', async () => {
    const artifact = `${MARTLLM_BASE_URL}/media/artifacts/job_1/0`;
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ id: 'job_1', status: 'running', progress: 0.4 }, { status: 202 }))
      .mockResolvedValueOnce(Response.json({ id: 'job_1', status: 'succeeded', results: [{ artifact_index: 0, url: artifact }] }))
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'video/mp4' } }));
    vi.stubGlobal('fetch', fetchMock);
    vi.useFakeTimers();
    try {
      const protocol = parseModelExecutionProtocol(model('alibaba/happy-wan/text-to-video').executionProfile!.protocol!);
      const query = resolvePoll(MARTLLM_BASE_URL, protocol.poll!, protocol.auth, { submit: { id: 'job_1' } });
      const result = pollResolvedModelProtocol(query, 'fixture-key', undefined, MARTLLM_BASE_URL);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(result).resolves.toMatchObject({ urls: ['data:video/mp4;base64,AQID'] });
      const status = `${MARTLLM_BASE_URL}/video/generations/job_1`;
      expect(fetchMock.mock.calls.map(([input, init]) => [input, init.method])).toEqual([
        [status, 'GET'], [status, 'GET'], [artifact, 'GET'],
      ]);
      expect(fetchMock.mock.calls[2][1].headers).toMatchObject({ Authorization: 'Bearer fixture-key' });
    } finally {
      vi.useRealTimers();
    }
  });
});
