/**
 * imagineartModelManifest — 回归测试：ImagineArt 官方模型清单。
 * 全部为本地 mock：只验证请求渲染、轮询地址与响应路径，不调用真实接口。
 */
import { describe, expect, it, vi } from 'vitest';
import { assertProviderModelsVideoCapabilities } from '../../src/components/settings/providerConnection/providerConnectionModels';
import { buildCanonicalVideoProtocolVariables } from '../../src/services/ai/generateVideo';
import {
  buildModelProtocolRequest,
  previewModelProtocolResponse,
  submitModelProtocol,
} from '../../src/services/ai/modelProtocol';
import { parseModelExecutionProtocol, validateModelExecutionProtocol } from '../../src/services/ai/modelProtocolValidation';
import { fetchProviderModelCatalog, getProviderDefinition } from '../../src/services/ai/providerCatalogService';
import { IMAGINEART_BASE_URL, IMAGINEART_MODEL_MANIFEST } from '../../src/services/ai/providers/imagineartModelManifest';
import { resolveCanonicalVideoRequest } from '../../src/services/ai/videoRequestResolver';
import type { MediaReference } from '../../src/types/aiTypes';

function model(id: string) {
  return IMAGINEART_MODEL_MANIFEST.find((item) => item.id === id)!;
}

describe('ImagineArt 官方模型清单', () => {
  it('注册独立厂商，本地清单目录不发网络请求', async () => {
    expect(getProviderDefinition('imagineart')).toMatchObject({
      id: 'imagineart',
      defaultBaseUrl: IMAGINEART_BASE_URL,
      catalogAdapter: 'local-manifest',
      models: IMAGINEART_MODEL_MANIFEST,
    });
    expect(IMAGINEART_MODEL_MANIFEST.map((item) => [item.id, item.category])).toEqual([
      ['imagineart-2.0', 'image'],
      ['imagineart-2.0-edit', 'image'],
      ['imagineart-1.5-pro', 'image'],
      ['gpt-image-2.0', 'image'],
      ['grok-imagine-2.0', 'image'],
      ['happy-wan', 'video'],
      ['happy-wan-frames', 'video'],
    ]);
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const result = await fetchProviderModelCatalog({
      providerId: 'imagineart-connection',
      config: { catalogId: 'imagineart', name: 'ImagineArt', apiKey: 'fixture' },
      // 与设置页一致：本地清单经 fallbackModels 传入，不发网络请求。
      fallbackModels: [...IMAGINEART_MODEL_MANIFEST],
    });
    expect(result.source).toBe('local-manifest');
    expect(result.models.map(({ id }) => id).sort()).toEqual(IMAGINEART_MODEL_MANIFEST.map(({ id }) => id).sort());
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(() => assertProviderModelsVideoCapabilities(result.models)).not.toThrow();
  });

  it('所有协议都通过本地 schema 校验', () => {
    for (const item of IMAGINEART_MODEL_MANIFEST) {
      expect(validateModelExecutionProtocol(item.executionProfile?.protocol), item.id).toEqual([]);
    }
  });

  it('文生图只发送目录声明的字段，无分辨率输入的模型不带 resolution', () => {
    const plain = buildModelProtocolRequest({
      baseUrl: IMAGINEART_BASE_URL, apiKey: 'fixture',
      protocol: model('imagineart-2.0').executionProfile!.protocol!,
      variables: { model: 'imagineart-2.0', prompt: '雨夜的短剧街道', aspectRatio: '9:16', imageSize: '2K' },
    });
    expect(plain.url).toBe('https://api.imagine.art/v1/image/generate');
    expect(plain.renderedBody).toEqual({
      model: 'imagineart-2.0',
      input: { prompt: '雨夜的短剧街道', aspect_ratio: '9:16' },
    });

    const sized = buildModelProtocolRequest({
      baseUrl: IMAGINEART_BASE_URL, apiKey: 'fixture',
      protocol: model('gpt-image-2.0').executionProfile!.protocol!,
      variables: { model: 'gpt-image-2.0', prompt: '海报', aspectRatio: '16:9', imageSize: '1K' },
    });
    expect(sized.renderedBody).toEqual({
      model: 'gpt-image-2.0',
      input: { prompt: '海报', aspect_ratio: '16:9', resolution: '1K' },
    });

    const edit = buildModelProtocolRequest({
      baseUrl: IMAGINEART_BASE_URL, apiKey: 'fixture',
      protocol: model('imagineart-2.0-edit').executionProfile!.protocol!,
      variables: {
        model: 'imagineart-2.0-edit', prompt: '把外套换成红色', aspectRatio: 'auto',
        imageUrls: ['https://example.com/character.png'],
      },
    });
    expect(edit.renderedBody).toEqual({
      model: 'imagineart-2.0-edit',
      input: {
        prompt: '把外套换成红色', aspect_ratio: 'auto',
        image_urls: ['https://example.com/character.png'],
      },
    });
  });

  it('视频请求保留大写分辨率档位，首尾帧分别映射', () => {
    const compile = (id: string, references: MediaReference[]) => {
      const config = model(id);
      const request = resolveCanonicalVideoRequest(
        { model: id, provider: 'general', prompt: '镜头推近', seedanceDuration: 10, generateAudio: true },
        { capability: config.videoCapability, references },
      );
      return buildModelProtocolRequest({
        baseUrl: IMAGINEART_BASE_URL, apiKey: 'fixture',
        protocol: config.executionProfile!.protocol!,
        variables: buildCanonicalVideoProtocolVariables(request),
      });
    };

    const text = compile('happy-wan', []);
    expect(text.url).toBe('https://api.imagine.art/v1/video/generate');
    expect(text.renderedBody).toEqual({
      model: 'happy-wan',
      input: {
        prompt: '镜头推近', aspect_ratio: '16:9', resolution: '720P',
        duration: 10, generate_audio: true,
      },
    });

    const frame: MediaReference = {
      kind: 'image', origin: 'connection', role: 'first_frame', url: 'https://example.com/first.png',
    };
    const frames = compile('happy-wan-frames', [frame, { ...frame, role: 'last_frame', url: 'https://example.com/last.png' }]);
    expect(frames.renderedBody).toEqual({
      model: 'happy-wan-frames',
      input: {
        prompt: '镜头推近', aspect_ratio: '16:9', resolution: '720P',
        duration: 10, generate_audio: true,
        image_url: 'https://example.com/first.png',
        end_image_url: 'https://example.com/last.png',
      },
    });
  });

  it('从 data.id 构建轮询地址，并解析完成与失败响应', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({
      status: 'success', data: { id: 'gen_fixture', status: 'pending' },
    }), { status: 202, headers: { 'Content-Type': 'application/json' } })));

    const protocol = model('happy-wan').executionProfile!.protocol!;
    const submitted = await submitModelProtocol({
      apiKey: 'fixture',
      baseUrl: IMAGINEART_BASE_URL,
      protocol,
      variables: {
        model: 'happy-wan', prompt: '海浪', aspectRatio: '16:9',
        resolution: '720P', duration: 5, generateAudio: false,
      },
    });
    expect(submitted.taskId).toBe('gen_fixture');
    expect(submitted.poll).toMatchObject({
      method: 'GET',
      url: 'https://api.imagine.art/v1/generations/gen_fixture/status',
      statusPath: 'data.status',
      successValues: ['completed'],
      failureValues: ['failed'],
      resultUrlPath: 'data.videos.*.url',
      intervalMs: 5_000,
    });

    const parsed = parseModelExecutionProtocol(model('imagineart-2.0').executionProfile!.protocol!);
    expect(parsed.poll?.intervalMs).toBe(3_000);
    expect(previewModelProtocolResponse(parsed, {
      status: 'success',
      data: { status: 'completed', images: [{ url: 'https://example.com/output.png' }] },
    }).find(({ id }) => id === 'poll-result-url')?.values).toEqual(['https://example.com/output.png']);
    expect(parsed.poll?.response.errorPath).toBe('message');
  });
});
