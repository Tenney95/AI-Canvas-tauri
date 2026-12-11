import { afterEach, describe, expect, it, vi } from 'vitest';
import { getCccGroupPresetModels } from '../../../src/services/ai/cccProviderGroups';
import { fetchProviderModelCatalog, getProviderDefinition } from '../../../src/services/ai/providerCatalogService';
import {
  CCC_VIDEO_MODEL_IDS,
  CCC_VIDEO_MODEL_MANIFEST,
  getCccMetasoVideoCapability,
  getCccMetasoVideoRules,
  assertCccMetasoVideoInput,
  readCccMetasoV2Capabilities,
  prepareCccMetasoV2Text,
} from '../../../src/services/ai/providers/cccVideoModelManifest';
import { jsonResponse } from './catalogResponse';
import { resolveCanonicalVideoRequest } from '../../../src/services/ai/videoRequestResolver';

const videoModels = [
  ['seedance-2.5', ['480p', '720p', '1080p']],
  ['seedance-2.0-mini', ['480p', '720p']],
  ['seedance-2.0-fast', ['480p', '720p']],
  ['seedance-2.0', ['480p', '720p', '1080p']],
  ['MiniMax-H3', ['480p', '720p', '1080p']],
  ['happywan', ['480p', '720p', '1080p']],
] as const;

describe('CCC 视频分组目录', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const catalog = getProviderDefinition('cccapi')?.models ?? [];

  it('预置目录按广场顺序列出六款视频模型和各自可用档位', () => {
    const ids = videoModels.map(([id]) => id);
    expect(CCC_VIDEO_MODEL_IDS).toEqual(ids);
    expect(CCC_VIDEO_MODEL_MANIFEST.map(({ id }) => id)).toEqual(ids);
    const presets = getCccGroupPresetModels(catalog, '视频');
    expect(presets.map(({ id }) => id)).toEqual(ids);

    for (const [index, [id, resolutions]] of videoModels.entries()) {
      const model = presets[index];
      expect(model, id).toMatchObject({
        id,
        category: 'video',
        provider: 'cccapi',
        executionProfile: { preset: 'custom' },
        videoCapability: { resolutions, ratios: ['16:9', '9:16'], minDuration: 4, maxDuration: 15 },
      });
      if (id === 'MiniMax-H3') expect(model?.videoCapability?.operations).toContain('image-to-video');
      else expect(model?.videoCapability?.operations).toEqual(['text-to-video']);
    }
    expect(getCccGroupPresetModels(catalog, 'CCC生图稳定').map(({ id }) => id)).toContain('gpt-image-2');
    expect(getCccGroupPresetModels(catalog, 'CCC生图稳定').some(({ category }) => category === 'video')).toBe(false);
  });

  it('秘塔原生文档档位单独声明，不替换当前 CCC 分组授权', () => {
    expect(getCccMetasoVideoRules('MiniMax-H3')).toMatchObject({
      resolutions: ['480p', '512p', '768P', '1080p', '2K'], seconds: [4, 30], references: [9, 3, 3, 15],
    });
    for (const id of ['seedance-2.0-mini', 'seedance-2.0-fast']) {
      expect(getCccMetasoVideoRules(id)).toMatchObject({ resolutions: ['480p', '720p'], seconds: [4, 15] });
    }
    expect(getCccMetasoVideoRules('seedance-2.0')).toMatchObject({ resolutions: ['480p', '720p', '1080p', '4k'] });
    expect(getCccMetasoVideoRules('seedance-2.5')).toMatchObject({ seconds: [4, 30], references: [30, 10, 10, 50], audioOnly: true });
    expect(getCccMetasoVideoRules('happywan')).toMatchObject({ seconds: [2, 45], references: [50, 10, 10, 70],
      maxVideoMiB: 200, tailOnly: true, audioOnly: true });
    expect(getCccMetasoVideoCapability('MiniMax-H3')).toMatchObject({
      supportsAudio: true, supportsStandaloneAudio: false, inputConstraints: { referenceVideo: { totalDurationSeconds: { max: 15 } } },
    });
    expect(getCccMetasoVideoRules('future-video')).toBeUndefined();
    expect(CCC_VIDEO_MODEL_MANIFEST.find(({ id }) => id === 'happywan')?.videoCapability).toMatchObject({
      maxDuration: 15, operations: ['text-to-video'],
    });
  });

  it('按当前视频分组 Key 的远端目录筛选，并附上 HappyWan 执行协议', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse({ data: [
      { id: 'happywan', type: 'text' },
      { id: 'seedance-2.0-fast', type: 'video', video_capability: { resolutions: ['1080p'], maxDuration: 30 } },
      { id: 'future-video', type: 'video' },
      { id: 'gpt-image-2', type: 'image' },
    ] }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await fetchProviderModelCatalog({
      providerId: 'ccc-video-fixture', fallbackModels: [...catalog],
      config: { name: 'CCC 视频', apiKey: 'fixture-video-key', catalogId: 'cccapi', cccGroup: '视频' },
    });

    expect(fetchMock).toHaveBeenCalledWith('https://cccapi.cn/v1/models', expect.objectContaining({
      method: 'GET', headers: { Authorization: 'Bearer fixture-video-key' },
    }));
    expect(result.source).toBe('remote');
    expect(result.models.map(({ id }) => id).sort()).toEqual(['happywan', 'seedance-2.0-fast']);
    expect(result.models.find(({ id }) => id === 'happywan')).toMatchObject({
      category: 'video', provider: 'ccc-video-fixture',
      executionProfile: CCC_VIDEO_MODEL_MANIFEST.find(({ id }) => id === 'happywan')?.executionProfile,
    });
    expect(result.models.find(({ id }) => id === 'seedance-2.0-fast')?.videoCapability).toMatchObject({
      resolutions: ['480p', '720p'], maxDuration: 15,
    });
  });

  it.each([undefined, '旧分组'])('保留空白和未知分组从 Key 返回的模型（%s）', async (cccGroup) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(jsonResponse({ data: [
      { id: 'happywan' }, { id: 'future-video', type: 'video' }, { id: 'gpt-image-2' },
    ] })));

    const result = await fetchProviderModelCatalog({
      providerId: 'cccapi', fallbackModels: [...catalog],
      config: { name: 'CCC', apiKey: 'fixture-legacy-key', catalogId: 'cccapi', cccGroup },
    });

    expect(result.source).toBe('remote');
    expect(result.models.map(({ id }) => id).sort()).toEqual(['future-video', 'gpt-image-2', 'happywan']);
    expect(result.models.find(({ id }) => id === 'happywan')?.category).toBe('video');
  });
});

describe('CCC 秘塔独立接口准备', () => {
  const model = {
    id: 'MiniMax-H3', minDuration: 4, maxDuration: 15, ratios: ['16:9'],
    tiers: [{ resolution: '768P', pricePerSecond: 0.2 }], modes: ['text'],
  };
  const response = { version: 2, currency: 'USD', models: [model] };
  const capability = getCccMetasoVideoCapability(model.id);
  const request = (seconds = 6, aspect = '16:9') => resolveCanonicalVideoRequest({
    provider: 'general', model: model.id, prompt: '岸边一盏灯',
    seedanceDuration: seconds, seedanceRatio: aspect, seedanceResolution: '768P',
  }, { capability, references: [] });

  it('只准备明确报价的本机生成参数，完全不走旧接口', () => {
    const bound = readCccMetasoV2Capabilities(response);
    expect(bound).toBeDefined();
    expect(prepareCccMetasoV2Text(request(), bound!)).toEqual({
      body: { model: 'MiniMax-H3', content: [{ type: 'text', text: '岸边一盏灯' }],
        duration: 6, ratio: '16:9', resolution: '768P' }, pricePerSecond: 0.2, currency: 'USD',
    });
    expect(() => prepareCccMetasoV2Text(request(16), bound!)).toThrow(/未明确启用/);
    expect(() => prepareCccMetasoV2Text(request(6, '9:16'), bound!)).toThrow(/未明确启用/);
  });

  it('按原生官方规则区分 H3 首尾帧加参考图与首尾帧加音频', () => {
    const current = request();
    const frame = { kind: 'image', role: 'first_frame', origin: 'connection', url: 'https://fixture.test/frame.png' } as const;
    const image = { kind: 'image', role: 'reference', origin: 'connection', url: 'https://fixture.test/image.png' } as const;
    const audio = { kind: 'audio', role: 'reference_audio', origin: 'connection', url: 'https://fixture.test/audio.wav' } as const;
    expect(() => assertCccMetasoVideoInput({ ...current, references: {
      ...current.references, all: [frame, image], images: [frame, image],
    } })).not.toThrow();
    expect(() => assertCccMetasoVideoInput({ ...current, references: {
      ...current.references, all: [frame, audio], images: [frame], audios: [audio],
    } })).toThrow(/参考素材组合/);
  });

  it('不接受旧能力、非 USD、缺报价、高档位自动套价、重复型号或未冻结的素材模式', () => {
    for (const invalid of [
      { ...response, version: 1 },
      { ...response, currency: 'credits' },
      { ...response, models: [model, model] },
      { ...response, models: [{ ...model, maxDuration: 30 }] },
      { ...response, models: [{ ...model, ratios: ['adaptive'] }] },
      { ...response, models: [{ ...model, modes: ['text', 'reference'] }] },
      { ...response, models: [{ ...model, tiers: [{ resolution: '2K', pricePerSecond: 0.2 }] }] },
      { ...response, models: [{ ...model, tiers: [{ resolution: '768P', pricePerSecond: 0 }] }] },
      { ...response, models: [{ ...model, tiers: [{ resolution: '768p', pricePerSecond: 0.2 }] }] },
    ]) expect(readCccMetasoV2Capabilities(invalid)).toBeUndefined();
  });
});
