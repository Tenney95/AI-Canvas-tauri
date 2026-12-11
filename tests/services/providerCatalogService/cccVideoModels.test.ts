import { afterEach, describe, expect, it, vi } from 'vitest';
import { getCccGroupPresetModels } from '../../../src/services/ai/cccProviderGroups';
import { fetchProviderModelCatalog, getProviderDefinition } from '../../../src/services/ai/providerCatalogService';
import {
  CCC_VIDEO_MODEL_IDS,
  CCC_VIDEO_MODEL_MANIFEST,
} from '../../../src/services/ai/providers/cccVideoModelManifest';
import { jsonResponse } from './catalogResponse';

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
