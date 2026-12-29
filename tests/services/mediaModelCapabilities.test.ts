/**
 * mediaModelCapabilities — 回归测试：RelayOnAPI 旧图片参数能力。
 */
import { describe, expect, it } from 'vitest';
import { normalizeSeedreamSize } from '../../src/services/ai/helpers';
import { buildImageCapabilityRequest, getImageCapability, resolveAudioParameterCapability, resolveImageExecutionCapability, resolveImageOutputsPerJob, resolveImageParameterCapability } from '../../src/services/ai/mediaModelCapabilities';
import { assertConfiguredImageReferences, assertImageModelCapability, assertModelCapabilityProtocol, resolveConfiguredImageParameters } from '../../src/services/ai/modelCapabilityValidation';
import { TOAPIS_MODEL_MANIFEST } from '../../src/services/ai/providers/toapisModelManifest';
import { RELAYON_MIDJOURNEY_MODEL_IDS, RELAYON_MODEL_MANIFEST } from '../../src/services/ai/providers/relayonModelManifest';
import { resolveMinimaxExecutionProfile } from '../../src/services/ai/providers/minimaxModelManifest';
import { LIBAPI_MODEL_MANIFEST } from '../../src/services/ai/providers/libapiModelManifest';
import { MUSE_IMAGE_MODEL, MUSE_MODEL_MANIFEST } from '../../src/services/ai/museModels';
import type { ImageModelCapability, ModelExecutionProfile, ProtocolJsonValue } from '../../src/types/aiTypes';
import { resolveImageTemplateDimensions } from '../../src/services/ai/imageModelTemplates';

describe('shared image request dimensions', () => {
  it('uses the effective parameter contract in execution without persisting UI-only empty options', () => {
    const config = { providers: { custom: { name: 'Custom', catalogId: 'custom-openai', apiKey: '' } },
      generalModels: [{ id: 'unconfigured', name: 'Unconfigured', modelId: 'private', category: 'image' as const, providerConfigId: 'custom' }] };
    expect(resolveImageParameterCapability('general/unconfigured', 'general', config)).toMatchObject({ resolutions: [], ratios: [] });
    const capability = resolveImageExecutionCapability('general/unconfigured', 'general', config)!;
    expect(capability.resolutions).toBeUndefined();
    expect(capability.ratios).toBeUndefined();
    expect(() => assertImageModelCapability(capability)).not.toThrow();
    expect(config.generalModels[0]).not.toHaveProperty('imageCapability');
  });

  it.each([
    ['flux-2-pro', '2MP', '16:9'],
    ['doubao-seedream-5.0-lite', '3K', '3:2'],
    ['apimart/gpt-image-2.5-flare', '4K', '16:9'],
  ])('matches template and built-in dimensions for %s', (model, resolution, ratio) => {
    const capability = getImageCapability(model)!;
    const request = buildImageCapabilityRequest(model, 'draw', { resolution, ratio });
    expect(request!.dimensions).toEqual(resolveImageTemplateDimensions(capability, resolution, ratio));
  });
});

describe('真实连接的音频参数能力', () => {
  it.each(['suno', 'suno-v6', 'suno-v6-wild', 'suno-v6-mini'])('APIMart %s 的标题和时长依赖自定义歌词，不展示 BPM 或分步写词', (id) => {
    const config = { providers: {}, generalModels: [] };
    const required = { title: true, lyrics: true, bpm: false, duration: true, autoGenerateLyrics: false,
      allowDisableLegacyAutoLyrics: true, titleAndDurationRequireLyrics: true, titleMaxLength: 80, durationRange: { min: 10, max: 240 } };
    for (const model of [id, `apimart/${id}`]) {
      expect(resolveAudioParameterCapability(model, 'apimart', config)).toEqual({
        kind: 'music', supportsVoiceReference: false, musicControls: required,
      });
      expect(resolveAudioParameterCapability(model, 'general', config)).toBeUndefined();
    }
    expect(resolveAudioParameterCapability(`other/${id}`, 'apimart', config)).toBeUndefined();
    expect(resolveAudioParameterCapability(`${id}-other`, 'apimart', config)).toBeUndefined();
  });

  it('Lyria 保留 Flow Music 的 BPM 和时长，只有原版 Flow Music 可以先生成歌词', () => {
    const config = { providers: {}, generalModels: [] };
    const controls = { title: true, lyrics: true, bpm: true, duration: true };
    expect(resolveAudioParameterCapability('apimart/flowmusic-lyria-3.5', 'apimart', config)?.musicControls)
      .toEqual({ ...controls, autoGenerateLyrics: false, allowDisableLegacyAutoLyrics: true });
    expect(resolveAudioParameterCapability('apimart/flowmusic', 'apimart', config)?.musicControls)
      .toEqual({ ...controls, autoGenerateLyrics: true });
  });

  it.each(['gpt-4o-mini-tts', 'apimart/gpt-4o-mini-tts'])('仅 APIMart 语音 %s 沿用面板的六种音色和五种格式', (model) => {
    const config = { providers: { apimart: { name: 'APIMart', apiKey: 'key' } }, generalModels: [] };
    expect(resolveAudioParameterCapability(model, 'apimart', config)).toEqual({
      kind: 'speech', voiceInput: 'select', supportsVoiceReference: false,
      voices: ['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer'], defaultVoice: 'alloy',
      formats: ['wav', 'opus', 'aac', 'flac', 'pcm'], defaultFormat: 'wav',
      speed: { min: 0.25, max: 4, step: 0.05, default: 1 },
    });
    expect(resolveAudioParameterCapability(model, 'general', config)).toBeUndefined();
    expect(resolveAudioParameterCapability(model, 'other', config)).toBeUndefined();
    expect(resolveAudioParameterCapability('other/gpt-4o-mini-tts', 'apimart', config)).toBeUndefined();
    expect(resolveAudioParameterCapability(model + '-custom', 'apimart', config)).toBeUndefined();
  });

  it.each(['speech-2.8-hd', 'speech-2.8-turbo'])('%s 的声音、格式与语速来自官方精确合同且不修改保存配置', (modelId) => {
    const config: Pick<AppConfig, 'providers' | 'generalModels'> = {
      providers: { official: { name: '自用 MiniMax', catalogId: 'minimax', apiKey: '' } },
      generalModels: [{ id: 'tts', name: modelId, modelId, providerConfigId: 'official', category: 'audio',
        executionProfile: resolveMinimaxExecutionProfile(modelId) }],
    };
    const saved = structuredClone(config);
    expect(resolveAudioParameterCapability('general/tts', 'general', config)).toMatchObject({
      kind: 'speech', voiceInput: 'id', defaultVoice: 'male-qn-qingse',
      formats: ['mp3', 'wav', 'flac'], defaultFormat: 'mp3', supportsVoiceReference: false,
      speed: { min: 0.5, max: 2, default: 1 },
    });
    delete config.generalModels![0].executionProfile;
    expect(resolveAudioParameterCapability('general/tts', 'general', config)?.defaultVoice).toBe('male-qn-qingse');
    expect(config.generalModels![0].executionProfile).toBeUndefined();
    config.generalModels![0].executionProfile = saved.generalModels![0].executionProfile;
    expect(config).toEqual(saved);
  });

  it('显式自定义连接即使命名为 minimax，也不继承同名语音的官方参数', () => {
    const config: Pick<AppConfig, 'providers' | 'generalModels'> = {
      providers: { minimax: { name: 'MiniMax 官方', catalogId: 'custom-openai', apiKey: '' } },
      generalModels: [{ id: 'tts', name: 'Speech', modelId: 'speech-2.8-hd', category: 'audio', providerConfigId: 'minimax',
        executionProfile: resolveMinimaxExecutionProfile('speech-2.8-hd') }],
    };
    expect(resolveAudioParameterCapability('general/tts', 'general', config)).toBeUndefined();
  });

  it('未知型号、非音频模型和修改过的官方协议不获得内置音频能力', () => {
    const profile = resolveMinimaxExecutionProfile('speech-2.8-hd')!;
    const config: Pick<AppConfig, 'providers' | 'generalModels'> = {
      providers: { official: { name: 'MiniMax', catalogId: 'minimax', apiKey: '' } },
      generalModels: [{ id: 'tts', name: 'Speech', modelId: 'speech-2.8-hd', category: 'audio', providerConfigId: 'official',
        executionProfile: profile }],
    };
    const selected = config.generalModels![0];
    selected.executionProfile!.protocol!.submit.path = '/custom/speech';
    expect(resolveAudioParameterCapability('general/tts', 'general', config)).toBeUndefined();
    selected.executionProfile = undefined;
    selected.modelId = 'speech-unpublished';
    expect(resolveAudioParameterCapability('general/tts', 'general', config)).toBeUndefined();
    selected.modelId = 'speech-2.8-hd';
    selected.category = 'text';
    expect(resolveAudioParameterCapability('general/tts', 'general', config)).toBeUndefined();
    expect(resolveAudioParameterCapability('general/missing', 'general', config)).toBeUndefined();
  });

  it('LibAPI 语音与音乐继续只在完整内置协议下获得能力', () => {
    const speech = LIBAPI_MODEL_MANIFEST.find((model) => model.id === 'gm-3.1-flash-tts')!;
    const music = LIBAPI_MODEL_MANIFEST.find((model) => model.id === 'music')!;
    const config: Pick<AppConfig, 'providers' | 'generalModels'> = {
      providers: { library: { name: 'LibAPI', catalogId: 'libapi', apiKey: '' } },
      generalModels: [speech, music].map((model) => ({ id: model.id, modelId: model.id, name: model.name,
        providerConfigId: 'library', category: 'audio', executionProfile: structuredClone(model.executionProfile) })),
    };
    expect(resolveAudioParameterCapability(`general/${speech.id}`, 'general', config)).toMatchObject({ kind: 'speech', voiceInput: 'select' });
    expect(resolveAudioParameterCapability(`general/${music.id}`, 'general', config)?.kind).toBe('music');
    delete config.generalModels![0].executionProfile;
    expect(resolveAudioParameterCapability(`general/${speech.id}`, 'general', config)).toBeUndefined();
  });
});

describe('Muse 图片参数能力', () => {
  it('真实连接的直连和通用模型隐藏分辨率，保留比例、单张及参考图能力且不修改保存声明', () => {
    const selected = structuredClone(MUSE_MODEL_MANIFEST.find((model) => model.id === MUSE_IMAGE_MODEL)!);
    const config: Pick<AppConfig, 'providers' | 'generalModels'> = {
      providers: { account: { name: 'Muse 登录', catalogId: 'muse', apiKey: '', selectedModels: [selected] } },
      generalModels: [{ id: 'saved-muse', name: selected.name, modelId: selected.id, category: 'image',
        providerConfigId: 'account', imageCapability: selected.imageCapability }],
    };
    const saved = structuredClone(config);
    for (const [model, provider] of [[`account/${MUSE_IMAGE_MODEL}`, 'account'], ['general/saved-muse', 'general']]) {
      const capability = resolveImageParameterCapability(model, provider, config);
      expect(capability).toMatchObject({
        resolutions: [], hasResolutionField: false, resolutionStyle: 'none',
        ratios: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'], defaultRatio: '1:1',
        supportsBatch: false, maxBatchCount: 1, supportsImageReference: true,
        maxImageReferences: 4, supportsDataUrlReference: true,
      });
      expect(capability?.defaultResolution).toBeUndefined();
    }
    expect(selected.imageCapability?.resolutions).toBeUndefined();
    expect(config).toEqual(saved);
  });
});

describe('RelayOnAPI 固定图片候选', () => {
  it.each(RELAYON_MIDJOURNEY_MODEL_IDS)('%s 的当前内置合同按作业返回四图且不改用户保存配置', (modelId) => {
    const model = structuredClone(RELAYON_MODEL_MANIFEST.find((item) => item.id === modelId)!);
    const config: Pick<AppConfig, 'providers' | 'generalModels'> = {
      providers: { saved: { name: '万象图片', catalogId: 'relayonapi', apiKey: '', selectedModels: [model] } },
      generalModels: [{ id: 'mj', name: model.name, modelId, category: 'image', providerConfigId: 'saved',
        executionProfile: model.executionProfile, imageCapability: model.imageCapability }],
    };
    const before = structuredClone(config);
    expect(resolveImageOutputsPerJob('general/mj', 'general', config)).toBe(4);
    expect(resolveImageOutputsPerJob(`saved/${modelId}`, 'saved', config)).toBe(4);
    delete config.generalModels![0].executionProfile;
    expect(resolveImageOutputsPerJob('general/mj', 'general', config)).toBe(4);
    config.generalModels![0].executionProfile = before.generalModels![0].executionProfile;
    expect(resolveImageParameterCapability('general/mj', 'general', config)?.resolutions)
      .toEqual(modelId === 'Midjourney v8.1' || modelId === 'Midjourney v8.2' ? ['1K', '2K'] : ['1K']);
    expect(config).toEqual(before);
  });

  it.each(['custom-openai', 'relayonapi'])('%s 中改过的同名协议仍按单结果处理', (catalogId) => {
    const model = structuredClone(RELAYON_MODEL_MANIFEST.find((item) => item.id === 'Midjourney v8.2')!);
    model.executionProfile!.protocol!.submit.path = '/custom/images';
    const config: Pick<AppConfig, 'providers' | 'generalModels'> = {
      providers: { relayonapi: { name: '我的连接', catalogId, apiKey: '', selectedModels: [model] } },
      generalModels: [{ id: 'mj', name: model.name, modelId: model.id, category: 'image', providerConfigId: 'relayonapi',
        executionProfile: model.executionProfile, imageCapability: model.imageCapability }],
    };
    expect(resolveImageOutputsPerJob('general/mj', 'general', config)).toBe(1);
    expect(resolveImageOutputsPerJob(`relayonapi/${model.id}`, 'relayonapi', config)).toBe(1);
    if (catalogId === 'custom-openai') {
      config.generalModels![0].executionProfile = RELAYON_MODEL_MANIFEST.find((item) => item.id === model.id)!.executionProfile;
      expect(resolveImageOutputsPerJob('general/mj', 'general', config)).toBe(1);
    }
    expect(resolveImageOutputsPerJob(undefined, undefined, config)).toBe(1);
    expect(resolveImageOutputsPerJob('unknown', 'general', config)).toBe(1);
  });
});

describe('RelayOnAPI 旧图片参数能力', () => {
  function legacyModel(modelId: string) {
    const model = structuredClone(RELAYON_MODEL_MANIFEST.find((item) => item.id === modelId)!);
    const body = model.executionProfile!.protocol!.submit.body as Record<string, ProtocolJsonValue>;
    delete body.quality;
    delete body.background;
    delete model.imageCapability!.qualities;
    delete model.imageCapability!.defaultQuality;
    delete model.imageCapability!.backgrounds;
    delete model.imageCapability!.defaultBackground;
    return model;
  }

  it.each(['Image-2.5-Flare', 'Image-2.5-Sunburst'])('已保存 %s 的完整旧快照立即显示质量和背景，且不改比例、分辨率或配置', (modelId) => {
    const model = legacyModel(modelId);
    const config: Pick<AppConfig, 'providers' | 'generalModels'> = {
      providers: { saved: { name: '旧万象连接', catalogId: 'relayonapi', apiKey: '', selectedModels: [model] } },
      generalModels: [{ id: 'cached', name: model.name, modelId, category: 'image', providerConfigId: 'saved',
        executionProfile: model.executionProfile, imageCapability: model.imageCapability,
        imageReferenceRequestMode: model.imageReferenceRequestMode }],
    };
    const original = structuredClone(config);
    const capability = resolveImageParameterCapability('general/cached', 'general', config);
    expect(capability).toMatchObject({ qualities: ['auto', 'low', 'medium', 'high', 'xhigh', 'max'],
      backgrounds: ['auto', 'opaque', 'transparent'], resolutions: model.imageCapability!.resolutions,
      ratios: model.imageCapability!.ratios, dimensionPresets: model.imageCapability!.dimensionPresets });
    expect(capability?.defaultQuality).toBeUndefined();
    expect(capability?.defaultBackground).toBeUndefined();
    expect(resolveConfiguredImageParameters(capability!, { imageSize: '2K', aspectRatio: '9:16',
      imageQuality: 'high', imageBackground: 'transparent', count: 1 }))
      .toEqual({ imageSize: '2K', aspectRatio: '9:16', imageQuality: 'high', imageBackground: 'transparent' });
    expect(config).toEqual(original);
  });

  it.each(['image-2-01', 'image-2.5-flare-01', 'image-2.5-sunburst-01', 'nano-banana-2.1'])('%s 不继承普通 2.5 的质量或背景', (modelId) => {
    const model = RELAYON_MODEL_MANIFEST.find((item) => item.id === modelId)!;
    const config: Pick<AppConfig, 'providers' | 'generalModels'> = {
      providers: { saved: { name: '万象连接', catalogId: 'relayonapi', apiKey: '' } },
      generalModels: [{ id: 'saved', name: model.name, modelId, category: 'image', providerConfigId: 'saved',
        executionProfile: model.executionProfile, imageCapability: model.imageCapability }],
    };
    expect(resolveImageParameterCapability('general/saved', 'general', config)?.qualities).toBeUndefined();
    expect(resolveImageParameterCapability('general/saved', 'general', config)?.backgrounds).toBeUndefined();
  });

  it('未知同名前缀型号不推断普通 2.5 的参数能力', () => {
    const config: Pick<AppConfig, 'providers' | 'generalModels'> = {
      providers: { saved: { name: '万象连接', catalogId: 'relayonapi', apiKey: '' } },
      generalModels: [{ id: 'future', name: '未知图片', modelId: 'Image-2.5-Flare-future', category: 'image', providerConfigId: 'saved',
        executionProfile: { preset: 'custom', protocol: { version: 2, mode: 'sync',
          submit: { method: 'POST', path: '/custom/images', body: { prompt: '{{prompt}}' } },
          response: { type: 'json', result: { urlPath: 'url' } } } } }],
    };
    expect(resolveImageParameterCapability('general/future', 'general', config)).toBeUndefined();
  });

  it.each(['custom-openai', 'relayonapi'])('%s 的用户自定义协议按实际映射显示，不被同名目录强加六档', (catalogId) => {
    const model = legacyModel('Image-2.5-Flare');
    model.executionProfile!.protocol!.submit.path = '/custom/images';
    model.imageCapability = { ...model.imageCapability, qualities: ['low', 'high'], defaultQuality: 'low',
      backgrounds: ['opaque', 'transparent'], defaultBackground: 'opaque' };
    const config: Pick<AppConfig, 'providers' | 'generalModels'> = {
      providers: { relayonapi: { name: '自己的连接', catalogId, apiKey: '' } },
      generalModels: [{ id: 'custom', name: model.name, modelId: model.id, category: 'image', providerConfigId: 'relayonapi',
        executionProfile: model.executionProfile, imageCapability: model.imageCapability }],
    };
    const resolve = () => resolveImageParameterCapability('general/custom', 'general', config);
    expect(resolve()?.qualities).toBeUndefined();
    expect(resolve()?.backgrounds).toBeUndefined();
    const body = model.executionProfile!.protocol!.submit.body as Record<string, ProtocolJsonValue>;
    body.quality = 'high';
    body.background = 'opaque';
    expect(resolve()).toMatchObject({ qualities: ['high'], defaultQuality: 'high', backgrounds: ['opaque'],
      defaultBackground: 'opaque', backgroundIsFixed: true });
    body.quality = '{{imageQuality}}';
    body.background = '{{imageBackground}}';
    expect(resolve()).toMatchObject({ qualities: ['low', 'high'], defaultQuality: 'low',
      backgrounds: ['opaque', 'transparent'], defaultBackground: 'opaque' });
    expect(resolve()?.backgroundIsFixed).not.toBe(true);
  });
});

describe('custom image parameter declarations', () => {
  it('resolves a gateway model using its own saved tiers instead of a same-name provider', () => {
    const config = { providers: { custom: { name: 'Custom', apiKey: '', catalogId: 'custom-openai' } },
      generalModels: [{ id: 'image', name: 'Image', modelId: 'gpt-image-2.5', category: 'image' as const, providerConfigId: 'custom',
        imageCapability: { resolutions: ['1K'], defaultResolution: '1K', ratios: ['1:1'], defaultRatio: '1:1' } }] };
    expect(resolveImageParameterCapability('general/image', 'general', config)?.resolutions).toEqual(['1K']);
    expect(resolveImageParameterCapability('general/image', 'general', { ...config,
      generalModels: [{ ...config.generalModels[0], imageCapability: undefined }] })?.resolutions).toEqual([]);
  });

  it('uses declared defaults and rejects unsupported parameters and references', () => {
    const capability = { resolutions: ['1K'], defaultResolution: '1K', ratios: ['16:9'], defaultRatio: '16:9',
      supportsBatch: true, maxBatchCount: 2, supportsImageReference: false };
    expect(resolveConfiguredImageParameters(capability, { count: 1 })).toEqual({ imageSize: '1K', aspectRatio: '16:9' });
    expect(() => resolveConfiguredImageParameters(capability, { imageSize: '4K', count: 1 })).toThrow('分辨率');
    expect(() => resolveConfiguredImageParameters(capability, { count: 3 })).toThrow('最多生成 2');
    expect(() => assertConfiguredImageReferences(capability, 1)).toThrow('不支持参考图');
    expect(() => assertImageModelCapability({ resolutions: ['1K'], defaultResolution: '2K' })).toThrow('defaultResolution');
  });

  it('does not accept an audio toggle without a request mapping', () => {
    expect(() => assertModelCapabilityProtocol({ id: 'video', name: 'Video', category: 'video', provider: 'custom',
      videoCapability: { supportsAudio: true }, executionProfile: { preset: 'custom', protocol: {
        version: 2, mode: 'sync', submit: { method: 'POST', path: '/videos', body: { prompt: '{{prompt}}' } },
        response: { type: 'json', result: { urlPath: 'url' } },
      } } })).toThrow('音频开关');
  });

  it('rejects image reference declarations that their transport cannot honor', () => {
    const model = { id: 'image', name: 'Image', category: 'image' as const, provider: 'custom',
      imageCapability: { supportsImageReference: true, supportsDataUrlReference: false },
      executionProfile: { preset: 'custom' as const, protocol: {
        version: 2 as const, mode: 'sync' as const, submit: { method: 'POST' as const, path: '/images', body: { prompt: '{{prompt}}' } },
        response: { type: 'json' as const, result: { urlPath: 'url' } },
      } },
    };
    expect(() => assertModelCapabilityProtocol({ ...model,
      imageReferenceRequestMode: 'generation-json-image-urls' })).toThrow('参考图');
    expect(() => assertModelCapabilityProtocol({ ...model,
      imageReferenceRequestMode: 'generation-json-image-data-urls' })).toThrow('Base64');
  });
});
import { resolveBuiltInImageRequestContract } from '../../src/services/ai/imageRequestContracts';
import { getProviderDefinition } from '../../src/services/ai/providerCatalogService';
import type { AppConfig } from '../../src/types';

describe('CCC 当前香蕉分辨率', () => {
  it.each(['gemini-3-pro-image-preview', 'nano-banana-pro'])('旧 CCC %s 复用现行三档，保留其他渠道的独立能力', (modelId) => {
    const config = { providers: { saved: { name: 'CCC', catalogId: 'cccapi', apiKey: '' } },
      generalModels: [{ id: 'legacy', modelId, name: modelId, category: 'image' as const, providerConfigId: 'saved' }] };
    expect(resolveImageParameterCapability('general/legacy', 'general', config)?.resolutions).toEqual(['1K', '2K', '4K']);
    expect(resolveImageExecutionCapability('general/legacy', 'general', config)?.resolutions).toEqual(['1K', '2K', '4K']);
    expect(getImageCapability(`google/${modelId}`)?.resolutions).toEqual(['1K']);
  });

  it('CCC 标准 Images 不继承 APIMart 的同名像素表', () => {
    const config = { providers: { saved: { name: 'CCC', catalogId: 'cccapi', apiKey: '' } },
      generalModels: [{ id: 'legacy', modelId: 'gpt-image-2.5-sunburst', name: 'Sunburst', category: 'image' as const, providerConfigId: 'saved' }] };
    expect(resolveImageParameterCapability('general/legacy', 'general', config)?.dimensionPresets).toBeUndefined();
    expect(resolveImageExecutionCapability('general/legacy', 'general', config)?.dimensionPresets).toBeUndefined();
    expect(getImageCapability('apimart/gpt-image-2.5-sunburst')?.dimensionPresets).toBeDefined();
  });

  function customCccConfig(modelId: string, body: ProtocolJsonValue, imageCapability?: ImageModelCapability): Pick<AppConfig, 'providers' | 'generalModels'> {
    const executionProfile: ModelExecutionProfile = { preset: 'custom', protocol: { version: 2, mode: 'sync',
      submit: { method: 'POST', path: '/my-image', body },
      response: { type: 'json', result: { urlPath: 'url' } },
    } };
    return {
      providers: { banana: { name: 'CCC', apiKey: '', catalogId: 'cccapi', selectedModels: [
        { id: modelId, name: modelId, category: 'image', provider: 'banana', executionProfile, imageCapability },
      ] } },
      generalModels: [{ id: 'custom-banana', modelId, name: modelId, category: 'image', providerConfigId: 'banana',
        executionProfile, imageCapability }],
    };
  }

  it.each(['Nano-Banana-pro', 'Nano-Banana-2', 'Nano-Banana-2.1', 'Nano-Banana-3', 'nano-banana-pro', 'gemini-3-pro-image-preview'])(
    '%s 的 prompt-only 自定义协议不继承目录档位或比例，通用及直连一致', (modelId) => {
      const config = customCccConfig(modelId, { prompt: '{{prompt}}' });
      const saved = structuredClone(config);
      for (const [model, provider] of [['general/custom-banana', 'general'], [`banana/${modelId}`, 'banana']]) {
        expect(resolveImageParameterCapability(model, provider, config)).toMatchObject({ resolutions: [], ratios: [] });
        expect(resolveImageParameterCapability(model, provider, config)?.defaultResolution).toBeUndefined();
        expect(resolveImageParameterCapability(model, provider, config)?.defaultRatio).toBeUndefined();
      }
      // 通用记录未复制协议时，仍按当前已选模型的真实协议判断。
      delete config.generalModels![0].executionProfile;
      expect(resolveImageParameterCapability('general/custom-banana', 'general', config))
        .toMatchObject({ resolutions: [], ratios: [] });
      config.generalModels![0].executionProfile = saved.generalModels![0].executionProfile;
      expect(config).toEqual(saved);
    },
  );

  const mappedParameterCases: Array<{ name: string; body: ProtocolJsonValue; resolution: boolean; ratio: boolean }> = [
    { name: '分辨率', body: { image_size: '{{imageSize}}' }, resolution: true, ratio: false },
    { name: '比例', body: { ratio: '{{aspectRatio}}' }, resolution: false, ratio: true },
    { name: 'size 宽高', body: { size: '{{size}}' }, resolution: true, ratio: true },
    { name: '成对像素宽高', body: { width: '{{width}}', height: '{{height}}' }, resolution: true, ratio: true },
    { name: '单独宽度', body: { width: '{{width}}' }, resolution: false, ratio: false },
    { name: '单独高度', body: { height: '{{height}}' }, resolution: false, ratio: false },
    { name: '固定参数', body: { image_size: '4K', ratio: '9:16' }, resolution: false, ratio: false },
  ];
  it.each(mappedParameterCases)('只为实际映射的 $name 保留继承选项', ({ body, resolution, ratio }) => {
    const config = customCccConfig('Nano-Banana-pro', body);
    const capability = resolveImageParameterCapability('general/custom-banana', 'general', config)!;
    expect(capability.resolutions).toEqual(resolution ? ['1K', '2K', '4K'] : []);
    expect(capability.ratios?.includes('9:16') ?? false).toBe(ratio);
    if (!resolution) expect(capability.defaultResolution).toBeUndefined();
    if (!ratio) expect(capability.defaultRatio).toBeUndefined();
  });

  it('轮询请求中的变量不作为生成提交的可调参数', () => {
    const config = customCccConfig('Nano-Banana-pro', { prompt: '{{prompt}}' });
    config.generalModels![0].executionProfile = { preset: 'custom', protocol: { version: 2, mode: 'async',
      submit: { method: 'POST', path: '/my-image', body: { prompt: '{{prompt}}' } },
      response: { type: 'json', taskIdPath: 'id' },
      poll: { method: 'GET', path: '/tasks/{{submit.task_id}}', query: { size: '{{imageSize}}', ratio: '{{aspectRatio}}' },
        response: { statusPath: 'status', successValues: ['completed'], failureValues: ['failed'], result: { urlPath: 'url' } } },
    } };
    expect(resolveImageParameterCapability('general/custom-banana', 'general', config))
      .toMatchObject({ resolutions: [], ratios: [] });
  });

  it('显式能力及空数组保留原声明，不向保存配置反写派生能力', () => {
    const declarations: ImageModelCapability[] = [
      { resolutions: ['2K'], defaultResolution: '2K', ratios: ['9:16'], defaultRatio: '9:16' },
      { resolutions: [], ratios: [] },
      { resolutions: ['2K'], ratios: ['9:16'] },
    ];
    for (const imageCapability of declarations) {
      const config = customCccConfig('Nano-Banana-pro', { prompt: '{{prompt}}' }, imageCapability);
      const saved = structuredClone(config);
      const capability = resolveImageParameterCapability('general/custom-banana', 'general', config)!;
      expect(capability).toMatchObject({ resolutions: imageCapability.resolutions, ratios: imageCapability.ratios });
      expect(capability.defaultResolution).toBe(imageCapability.defaultResolution);
      expect(capability.defaultRatio).toBe(imageCapability.defaultRatio);
      // 空数组供面板表示不展示；持久化能力校验仍按原规则拒绝空选项。
      if (imageCapability.resolutions?.length) expect(() => assertImageModelCapability(capability)).not.toThrow();
      expect(config).toEqual(saved);
    }
  });

  it.each(['Nano-Banana-pro', 'Nano-Banana-2', 'Nano-Banana-2.1', 'Nano-Banana-3'])(
    '%s 的通用与旧直连节点均从真实 CCC 目录显示三档', (modelId) => {
      const native = getProviderDefinition('cccapi')!.models!.find((model) => model.id === modelId)!;
      expect(native, modelId).toBeDefined();
      const config: Pick<AppConfig, 'providers' | 'generalModels'> = {
        providers: { banana: { name: 'CCC 香蕉', apiKey: '', catalogId: 'cccapi', cccGroup: '🍌香蕉（官k）',
          selectedModels: [{ id: modelId, name: modelId, category: 'image', provider: 'banana',
            executionProfile: structuredClone(native.executionProfile) }] } },
        generalModels: [{ id: 'saved-banana', name: modelId, modelId, category: 'image', providerConfigId: 'banana',
          executionProfile: structuredClone(native.executionProfile) }],
      };
      const original = structuredClone(config);
      for (const [model, provider] of [[`general/saved-banana`, 'general'], [`banana/${modelId}`, 'banana'], [modelId, 'banana']]) {
        const capability = resolveImageParameterCapability(model, provider, config);
        expect(capability?.resolutions).toEqual(['1K', '2K', '4K']);
        expect(capability?.ratios).toContain('9:16');
        for (const imageSize of ['2K', '4K']) {
          expect(resolveConfiguredImageParameters(capability!, { imageSize, aspectRatio: '9:16', count: 1 }))
            .toMatchObject({ imageSize, aspectRatio: '9:16' });
        }
      }
      expect(config).toEqual(original);
    },
  );

  it('显式自定义连接同名型号不继承 CCC 档位，包括连接名为 cccapi', () => {
    for (const modelId of ['Nano-Banana-pro', 'Nano-Banana-2', 'Nano-Banana-2.1', 'Nano-Banana-3']) {
      const config: Pick<AppConfig, 'providers' | 'generalModels'> = {
        providers: { cccapi: { name: '自己的接口', apiKey: '', catalogId: 'custom-openai' } },
        generalModels: [{ id: 'custom-banana', name: modelId, modelId, category: 'image', providerConfigId: 'cccapi' }],
      };
      expect(resolveImageParameterCapability('general/custom-banana', 'general', config)?.resolutions).toEqual([]);
    }
  });

  it('用户已保存的档位与协议优先，面板解析不覆盖配置', () => {
    const config: Pick<AppConfig, 'providers' | 'generalModels'> = {
      providers: { banana: { name: 'CCC', apiKey: '', catalogId: 'cccapi' } },
      generalModels: [{ id: 'customized-banana', name: '自己的 Pro', modelId: 'Nano-Banana-pro', category: 'image', providerConfigId: 'banana',
        imageCapability: { resolutions: ['2K'], defaultResolution: '2K', ratios: ['9:16'], defaultRatio: '9:16' },
        executionProfile: { preset: 'custom', protocol: { version: 2, mode: 'sync',
          submit: { method: 'POST', path: '/my-image', body: { size: '{{imageSize}}' } },
          response: { type: 'json', result: { urlPath: 'url' } },
        } },
      }],
    };
    const original = structuredClone(config);
    expect(resolveImageParameterCapability('general/customized-banana', 'general', config))
      .toMatchObject({ resolutions: ['2K'], defaultResolution: '2K', ratios: ['9:16'], defaultRatio: '9:16' });
    expect(config).toEqual(original);
  });
});

describe('image model capability resolution', () => {
  const grsaiConfig: Pick<AppConfig, 'providers' | 'generalModels'> = {
    providers: {
      grsai: { name: 'GRSAI', apiKey: '' },
      'saved-grsai': { name: '旧 GRSAI 连接', apiKey: '', catalogId: 'grsai' },
      custom: { name: '自定义接口', apiKey: '', catalogId: 'custom-openai' },
    },
    generalModels: [{ id: 'saved-pro', name: 'Nano Banana Pro', modelId: 'nano-banana-pro', category: 'image', providerConfigId: 'saved-grsai' }],
  };

  it.each([
    ['grsai/nano-banana-pro', 'grsai'],
    ['nano-banana-pro', 'grsai'],
    ['saved-grsai/nano-banana-pro', 'saved-grsai'],
    ['general/saved-pro', 'general'],
    ['saved-pro', 'general'],
  ])('shows all GRSAI Pro tiers for model reference %s', (model, provider) => {
    const capability = resolveImageParameterCapability(model, provider, grsaiConfig);
    expect(capability?.resolutions).toEqual(['1K', '2K', '4K']);
    expect(capability?.modelId).toBe('nano-banana-pro');
    for (const imageSize of ['2K', '4K']) {
      const contract = resolveBuiltInImageRequestContract(getProviderDefinition('grsai'), capability!.modelId, imageSize, '16:9');
      expect(contract?.kind).toBe('protocol');
      if (contract?.kind === 'protocol') expect(contract.protocol.submit.body).toMatchObject({ imageSize, aspectRatio: '16:9' });
    }
  });

  it.each([
    ['nano-banana-2', ['1K', '2K', '4K']],
    ['nano-banana-2.1', ['1K', '2K', '4K']],
    ['nano-banana-pro-cl', ['1K']],
    ['nano-banana-pro-vip', ['1K', '2K']],
    ['nano-banana-pro-4k-vip', ['4K']],
  ])('keeps GRSAI channel-specific tiers for %s', (model, resolutions) => {
    expect(resolveImageParameterCapability(model, 'grsai', grsaiConfig)?.resolutions).toEqual(resolutions);
  });

  it('does not apply GRSAI tiers based only on a Nano Banana Pro model name', () => {
    expect(resolveImageParameterCapability('custom/nano-banana-pro', 'custom', grsaiConfig)?.resolutions).toEqual(['1K']);
    expect(resolveImageParameterCapability('google/gemini-3-pro-image-preview', 'google', grsaiConfig)?.resolutions).toEqual(['1K']);
    expect(resolveImageParameterCapability(undefined, 'grsai', grsaiConfig)).toBeUndefined();
  });

  it('keeps GRSAI image tiers separate from APIMart and other same-name models', () => {
    expect(getImageCapability('grsai/nano-banana-2.1')?.resolutions).toEqual(['1K', '2K', '4K']);
    expect(getImageCapability('grsai/nano-banana-2.1')?.ratios).toContain('1:8');
    expect(getImageCapability('grsai/nano-banana-2-lite')?.resolutions).toEqual(['1K']);
    expect(getImageCapability('grsai/nano-banana-2-lite')?.ratios).not.toContain('1:8');
    expect(getImageCapability('grsai/gpt-image-2.5')?.resolutions).toEqual(['1K']);
    expect(getImageCapability('grsai/nano-banana-2-4k-cl')?.resolutions).toEqual(['4K']);
    expect(getImageCapability('grsai/gpt-image-2.5-flare')?.resolutions).toEqual(['1K', '2K', '4K']);
    expect(getImageCapability('apimart/gpt-image-2.5-flare')?.resolutions).toEqual(['1k', '2k', '4k']);
  });
  it('resolves the versioned Volcengine Seedream 5.0 Pro model', () => {
    const capability = getImageCapability('volcengine/doubao-seedream-5-0-pro-260628');

    expect(capability).toMatchObject({
      modelId: 'doubao-seedream-5-0-pro',
      resolutions: ['1K', '1.5K', '2K'],
      defaultResolution: '2K',
      defaultRatio: 'auto',
    });
    expect(capability?.ratios).toContain('auto');
    expect(capability?.dimensionPresets?.['2K']?.['16:9']).toEqual([2816, 1584]);
  });

  it.each([
    ['volcengine/doubao-seedream-5-0-lite-260128', ['2K', '3K', '4K']],
    ['volcengine/doubao-seedream-4-5-251128', ['2K', '4K']],
    ['volcengine/doubao-seedream-4-0-250828', ['1K', '2K', '4K']],
  ])('resolves versioned model %s', (model, resolutions) => {
    expect(getImageCapability(model)?.resolutions).toEqual(resolutions);
  });

  it('keeps Seedream 5.0 Pro 1.5K instead of degrading it', () => {
    expect(normalizeSeedreamSize('doubao-seedream-5-0-pro-260628', '1.5K')).toBe('1.5K');
  });

  it('keeps Volcengine Seedream 5.0 Flash single-image limits and the documented portrait pixels', () => {
    const model = 'volcengine/doubao-seedream-5-0-flash-260915';
    expect(getImageCapability(model)).toMatchObject({
      modelId: 'doubao-seedream-5-0-flash',
      resolutions: ['1K', '1.5K', '2K'],
      defaultRatio: 'auto',
      supportsBatch: false,
      maxImageReferences: 10,
    });
    expect(getImageCapability(model)?.dimensionPresets?.['1.5K']?.['9:16']).toEqual([1152, 2048]);
    expect(normalizeSeedreamSize('doubao-seedream-5-0-flash-260915', '1.5K')).toBe('1.5K');
    expect(normalizeSeedreamSize('doubao-seedream-5-0-flash-260915', '4K')).toBe('2K');
  });

  it('resolves the official single-image capability for Seedream 5.5', () => {
    const capability = getImageCapability('volcengine/doubao-seedream-5-5-261028');
    expect(capability).toMatchObject({
      modelId: 'doubao-seedream-5-5-261028',
      resolutions: ['1K', '1.5K', '2K'],
      defaultResolution: '2K',
      supportsBatch: false,
      maxImageReferences: 10,
    });
    expect(capability?.dimensionPresets?.['1.5K']?.['9:16']).toEqual([1152, 2048]);
  });
});

describe('APIMart 新图片模型合同', () => {
  it.each(['gpt-image-2.6-flare', 'gpt-image-2.6-sunburst'])('%s 保留文档的尺寸、批量、参考与默认参数合同', (modelId) => {
    const model = `apimart/${modelId}`;
    expect(getImageCapability(model)).toMatchObject({ resolutions: ['1k', '2k', '4k'],
      supportsBatch: true, maxBatchCount: 4, maxImageReferences: 16, supportsDataUrlReference: false });
    const request = buildImageCapabilityRequest(model, 'portrait', { resolution: '2K', ratio: '9:16', count: 8 });
    expect(request).toEqual({ body: { model: modelId, prompt: 'portrait', n: 4, size: '9:16', resolution: '2k', quality: 'auto' },
      dimensions: { width: 1152, height: 2048 }, requestedCount: 4 });
    expect(request?.body).not.toHaveProperty('background');
    expect(() => buildImageCapabilityRequest(model, 'portrait', { ratio: '8:1' })).toThrow('不支持比例');
    expect(() => buildImageCapabilityRequest(model, 'portrait', {
      imageUrls: Array.from({ length: 17 }, (_, index) => `https://reference.example/${index}.png`),
    })).toThrow('最多支持 16 张');
    for (const prefix of ['cccapi', 'custom']) {
      expect(getImageCapability(`${prefix}/${modelId}`)).toBeUndefined();
    }
  });

  it('uses an explicit user ratio and rejects unsupported ratios instead of silently changing it', () => {
    expect(buildImageCapabilityRequest('apimart/gpt-image-2.5-sunburst', 'portrait', { ratio: '9:16' })?.body)
      .toMatchObject({ size: '9:16' });
    expect(() => buildImageCapabilityRequest('apimart/gpt-image-2.5-sunburst', 'portrait', { ratio: '8:1' }))
      .toThrow('不支持比例 8:1');
    expect(buildImageCapabilityRequest('apimart/gpt-image-2.5-sunburst', 'portrait', {})?.body)
      .toMatchObject({ size: '1:1' });
  });
  it('Nano Banana 原版与官方渠道开放真实档位，保留其他厂商能力', () => {
    expect(buildImageCapabilityRequest('apimart/gemini-3.1-flash-image-preview', 'prompt', { resolution: '4K', ratio: '8:1' })?.body)
      .toMatchObject({ resolution: '4K', size: '8:1' });
    expect(buildImageCapabilityRequest('apimart/gemini-3.1-flash-image-preview-official', 'prompt', { resolution: '0.5K' })?.dimensions)
      .toEqual({ width: 512, height: 512 });
    expect(getImageCapability('google/gemini-3.1-flash-image-preview')?.resolutions).toEqual(['1K']);
  });

  it('Nano Banana 2.1 官方版允许四张和高分辨率极端比例', () => {
    const modelId = 'gemini-nano-banana-2.1';
    const model = `apimart/${modelId}`;
    const imageUrls = ['https://cdn.example/reference.png'];
    expect(buildImageCapabilityRequest(model, 'edit', { resolution: '2k', ratio: '16:9', count: 4, imageUrls }))
      .toEqual({ body: { model: modelId, prompt: 'edit', resolution: '2K', size: '16:9', n: 4, image_urls: imageUrls },
        dimensions: { width: 2752, height: 1536 }, requestedCount: 4 });
    expect(buildImageCapabilityRequest(model, 'panorama', { resolution: '4K', ratio: '8:1' })?.body)
      .toMatchObject({ resolution: '4K', size: '8:1' });
    expect(buildImageCapabilityRequest(model, 'automatic crop', {})?.body)
      .toMatchObject({ resolution: '1K', size: 'auto', n: 1 });
  });

  it('Nano Banana 2.1 Ext 只在 1K 接受极端比例，每次只提交一张', () => {
    const modelId = 'gemini-nano-banana-2.1-ext';
    const model = `apimart/${modelId}`;
    expect(getImageCapability(model)?.supportsBatch).toBe(false);
    expect(buildImageCapabilityRequest(model, 'panorama', { resolution: '1k', ratio: '4:1', count: 4 })?.body)
      .toEqual({ model: modelId, prompt: 'panorama', resolution: '1K', size: '4:1', n: 1 });
    expect(buildImageCapabilityRequest(model, 'landscape', { resolution: '4K', ratio: '16:9' })?.body)
      .toMatchObject({ resolution: '4K', size: '16:9', n: 1 });
    expect(() => buildImageCapabilityRequest(model, 'panorama', { resolution: '2k', ratio: '4:1' }))
      .toThrow('4:1 仅支持 1K');
    expect(() => buildImageCapabilityRequest(model, 'panorama', { resolution: '4K', ratio: '1:8' }))
      .toThrow('1:8 仅支持 1K');
  });

  it('GPT Image 2.6 Ext 默认使用 Flare，独立限制比例、数量与质量', () => {
    const modelId = 'gpt-image-2.6-ext';
    const model = `apimart/${modelId}`;
    const imageUrls = ['https://cdn.example/reference.png'];
    expect(getImageCapability(model)).toMatchObject({ supportsBatch: false, maxImageReferences: 16 });
    expect(buildImageCapabilityRequest(model, 'edit', {
      resolution: '4K', ratio: '21:9', count: 4, imageQuality: 'XHIGH', imageBackground: 'transparent', imageUrls,
    })).toEqual({ body: { model: modelId, prompt: 'edit', version: 'flare', resolution: '4k', size: '21:9',
      n: 1, quality: 'xhigh', image_urls: imageUrls }, dimensions: { width: 3840, height: 1648 }, requestedCount: 1 });
    expect(buildImageCapabilityRequest(model, 'generate', {})?.body)
      .toEqual({ model: modelId, prompt: 'generate', version: 'flare', resolution: '1k', size: 'auto', n: 1 });
    expect(() => buildImageCapabilityRequest(model, 'generate', { ratio: '9:21' })).toThrow('不支持比例 9:21');
  });

  it('GPT Image 2.6 Ext 在高分辨率拒绝已声明为 GIF 或 BMP 的参考图', () => {
    const model = 'apimart/gpt-image-2.6-ext';
    const gif = 'data:image/gif;base64,R0lGODlh';
    const bmp = 'data:image/bmp;base64,Qk0=';
    expect(() => buildImageCapabilityRequest(model, 'edit', { resolution: '2K', imageUrls: [gif] }))
      .toThrow('参考图不支持 GIF 或 BMP');
    expect(() => buildImageCapabilityRequest(model, 'edit', { resolution: '4k', imageUrls: [bmp] }))
      .toThrow('参考图不支持 GIF 或 BMP');
    expect(buildImageCapabilityRequest(model, 'edit', { resolution: '1K', imageUrls: [gif, bmp] })?.body)
      .toMatchObject({ resolution: '1k', image_urls: [gif, bmp] });
    const convertedUrl = 'https://cdn.example/reference.gif?format=png';
    expect(buildImageCapabilityRequest(model, 'edit', { resolution: '2K', imageUrls: [convertedUrl] })?.body)
      .toMatchObject({ resolution: '2k', image_urls: [convertedUrl] });
  });

  it('将 Grok 2.0 官方比例写入 aspect_ratio，保留三图顺序', () => {
    const imageUrls = ['https://cdn.example/a.png', 'https://cdn.example/b.png', 'https://cdn.example/c.png'];
    const request = buildImageCapabilityRequest('apimart/grok-imagine-image-2.0', 'edit', { resolution: '2K', ratio: '9:20', imageUrls, count: 10 });
    expect(request?.body).toEqual({ model: 'grok-imagine-image-2.0', prompt: 'edit', n: 10, aspect_ratio: '9:20', resolution: '2k', image_urls: imageUrls });
    expect(() => buildImageCapabilityRequest('apimart/grok-imagine-image-2.0', 'edit', { imageUrls: [...imageUrls, imageUrls[0]] })).toThrow('最多支持 3 张');
  });

  it('Grok 2.0 Ext 拒绝参考图，接受七种比例与最多十二张输出', () => {
    expect(buildImageCapabilityRequest('apimart/grok-imagine-2.0-ext', 'prompt', { count: 12, ratio: '4:3', resolution: '4K' })?.body)
      .toEqual({ model: 'grok-imagine-2.0-ext', prompt: 'prompt', n: 12, size: '4:3' });
    expect(() => buildImageCapabilityRequest('apimart/grok-imagine-2.0-ext', 'edit', { imageUrls: ['https://cdn.example/a.png'] })).toThrow('仅文生图');
  });

  it.each(['gemini-3.1-flash-lite-image', 'gemini-3.1-flash-lite-image-ext'])('%s 始终提交 1K，不伪装为高分辨率', (model) => {
    expect(buildImageCapabilityRequest(`apimart/${model}`, 'prompt', { resolution: '4K', count: 4 })?.body)
      .toMatchObject({ model, resolution: '1K', n: 1 });
  });

  it('Seedream 中转像素表与火山直连保持隔离', () => {
    expect(buildImageCapabilityRequest('apimart/seedream-5-0-pro', 'prompt', { resolution: '2K', ratio: '16:9' })?.dimensions).toEqual({ width: 2560, height: 1440 });
    expect(buildImageCapabilityRequest('apimart/seedream-5-0-flash', 'prompt', { resolution: '1.5K', ratio: '2:1' })?.dimensions).toEqual({ width: 2176, height: 1088 });
    expect(getImageCapability('volcengine/doubao-seedream-5-0-pro-260628')?.dimensionPresets?.['2K']?.['16:9']).toEqual([2816, 1584]);
  });

  it('GPT Image Ext 显式传入版本，并限制合法比例与输出档位', () => {
    expect(buildImageCapabilityRequest('apimart/gpt-image-2.5-ext', 'prompt', { resolution: '4k', ratio: '21:9', count: 4 })?.body)
      .toEqual({ model: 'gpt-image-2.5-ext', prompt: 'prompt', version: 'flare', resolution: '4K', size: '21:9', n: 4 });
  });
});

describe('图片生成质量按渠道隔离', () => {
  it.each([
    ['apimart/gpt-image-1-official', ['auto', 'low', 'medium', 'high'], 'auto'],
    ['apimart/gpt-image-1.5-official', ['auto', 'low', 'medium', 'high'], 'auto'],
    ['apimart/gpt-image-2-official', ['auto', 'low', 'medium', 'high'], 'auto'],
    ['apimart/gpt-image-2.5-flare', ['auto', 'low', 'medium', 'high', 'xhigh', 'max'], 'auto'],
    ['apimart/gpt-image-2.5-sunburst', ['auto', 'low', 'medium', 'high', 'xhigh', 'max'], 'auto'],
    ['apimart/gpt-image-2.6-flare', ['auto', 'low', 'medium', 'high', 'xhigh', 'max'], 'auto'],
    ['apimart/gpt-image-2.6-sunburst', ['auto', 'low', 'medium', 'high', 'xhigh', 'max'], 'auto'],
    ['grsai/gpt-image-2', ['auto'], 'auto'],
    ['grsai/gpt-image-2-vip', ['medium'], 'medium'],
    ['grsai/gpt-image-2.5', ['auto'], 'auto'],
    ['grsai/gpt-image-2.5-flare', ['low', 'medium', 'high'], 'medium'],
    ['grsai/gpt-image-2.5-sunburst', ['low', 'medium', 'high', 'xhigh', 'max'], 'medium'],
  ])('%s 只展示该渠道文档的质量并保留默认值', (model, qualities, defaultQuality) => {
    expect(getImageCapability(model as string)).toMatchObject({ qualities, defaultQuality });
  });

  it.each(['apimart/gpt-image-1', 'apimart/gpt-image-1.5', 'apimart/gpt-image-2',
    'apimart/gpt-image-2.5-ext', 'apimart/gpt-image-2.5-flare-unknown',
    'cccapi/gpt-image-2.5-flare', 'custom/gpt-image-2.5-flare', 'gpt-image-2.5-flare'])(
    '不把同名或未知渠道 %s 当作已确认质量能力', (model) => {
    expect(getImageCapability(model)?.qualities).toBeUndefined();
  });

  it('APIMart 请求中的质量不改变分辨率或比例，未声明质量的型号不发送质量', () => {
    expect(buildImageCapabilityRequest('apimart/gpt-image-2.5-sunburst', 'prompt', {
      imageQuality: 'max', resolution: '2K', ratio: '16:9',
    })?.body).toMatchObject({ quality: 'max', resolution: '2k', size: '16:9' });
    expect(buildImageCapabilityRequest('apimart/gpt-image-2-official', 'prompt', {})?.body).toMatchObject({ quality: 'auto' });
    expect(() => buildImageCapabilityRequest('apimart/gpt-image-2-official', 'prompt', { imageQuality: 'max' })).toThrow('质量');
    expect(buildImageCapabilityRequest('apimart/gpt-image-2', 'prompt', { imageQuality: 'max' })?.body).not.toHaveProperty('quality');
  });

  it('旧内置连接的标准请求补充已确认质量，自定义同名连接只使用自己的声明', () => {
    const config: Pick<AppConfig, 'providers' | 'generalModels'> = {
      providers: {
        savedCcc: { name: 'CCC', apiKey: '', catalogId: 'cccapi' },
        savedApimart: { name: 'APIMart', apiKey: '', catalogId: 'apimart' },
        custom: { name: 'Custom', apiKey: '', catalogId: 'custom-openai' },
      },
      generalModels: ['savedCcc', 'savedApimart', 'custom'].map((providerConfigId) => ({
        id: providerConfigId, name: 'GPT', modelId: 'gpt-image-2.5-flare', category: 'image' as const, providerConfigId,
        imageCapability: { resolutions: ['1K'], defaultResolution: '1K', ratios: ['1:1'], defaultRatio: '1:1' },
      })),
    };
    for (const id of ['savedCcc', 'savedApimart']) {
      expect(resolveImageParameterCapability(`general/${id}`, 'general', config)).toMatchObject({
        resolutions: ['1K'], qualities: ['auto', 'low', 'medium', 'high', 'xhigh', 'max'], defaultQuality: 'auto',
      });
    }
    expect(resolveImageParameterCapability('general/custom', 'general', config)?.qualities).toBeUndefined();
    expect(resolveImageParameterCapability('cccapi/gpt-image-2.5', 'cccapi', config)?.qualities).toBeUndefined();
  });

  it('CCC 已确认的 Images 合同优先于旧 custom 协议，质量仍按当前目录发送', () => {
    const config: Pick<AppConfig, 'providers' | 'generalModels'> = {
      providers: { ccc: { name: 'CCC', apiKey: '', catalogId: 'cccapi' } },
      generalModels: [{ id: 'ccc-image', name: 'Sunburst', modelId: 'gpt-image-2.5-sunburst', category: 'image',
        providerConfigId: 'ccc', imageCapability: { qualities: ['high'], defaultQuality: 'high' },
        executionProfile: { preset: 'custom', protocol: { version: 2, mode: 'sync',
          submit: { method: 'POST', path: '/old/images', body: { quality: 'high' } },
          response: { type: 'json', result: { urlPath: 'url' } },
        } },
      }],
    };
    expect(resolveImageParameterCapability('general/ccc-image', 'general', config))
      .toMatchObject({ qualities: ['auto', 'low', 'medium', 'high', 'xhigh', 'max'], defaultQuality: 'auto' });
  });

  it('自定义固定质量保持单值，未映射与动态映射不能继承目录质量', () => {
    const base = { id: 'saved', name: 'GPT', modelId: 'gpt-image-2.5-flare', category: 'image' as const,
      providerConfigId: 'savedApimart', imageCapability: { qualities: ['low', 'high'], defaultQuality: 'low' } };
    const config: Pick<AppConfig, 'providers' | 'generalModels'> = {
      providers: { savedApimart: { name: 'APIMart', apiKey: '', catalogId: 'apimart' } },
      generalModels: [{ ...base, executionProfile: { preset: 'custom', protocol: {
        version: 2, mode: 'sync', submit: { method: 'POST', path: '/images', body: { quality: 'high' } },
        response: { type: 'json', result: { urlPath: 'url' } },
      } } }],
    };
    expect(resolveImageParameterCapability('general/saved', 'general', config)).toMatchObject({ qualities: ['high'], defaultQuality: 'high' });
    const saved = config.generalModels![0];
    saved.executionProfile!.protocol!.submit.body = { prompt: '{{prompt}}' };
    expect(resolveImageParameterCapability('general/saved', 'general', config)?.qualities).toBeUndefined();
    saved.executionProfile!.protocol!.submit.body = { quality: '{{imageQuality}}' };
    expect(resolveImageParameterCapability('general/saved', 'general', config)).toMatchObject({ qualities: ['low', 'high'], defaultQuality: 'low' });
  });

  it('输出格式只展示实际接线的能力，未映射的GIF控件不继承', () => {
    const model = RELAYON_MODEL_MANIFEST.find((item) => item.id === 'image-2.6-flare-01')!;
    const config: Pick<AppConfig, 'providers' | 'generalModels'> = {
      providers: { custom: { name: 'Custom', apiKey: '', catalogId: 'custom-openai' } },
      generalModels: [{ id: 'formats', name: 'Formats', modelId: 'private-image', category: 'image',
        providerConfigId: 'custom', imageCapability: structuredClone(model.imageCapability),
        executionProfile: structuredClone(model.executionProfile) }],
    };
    const resolve = () => resolveImageParameterCapability('general/formats', 'general', config);
    expect(resolve()).toMatchObject({ outputFormats: ['png', 'gif', 'svg'],
      gifFrameCount: { default: 9 }, gifFrameDurationMs: { default: 200 }, supportsGifTransparency: true });
    config.generalModels![0].executionProfile!.protocol!.submit.body = { output_format: 'png' };
    expect(resolve()?.outputFormats).toBeUndefined();
    expect(resolve()?.gifFrameCount).toBeUndefined();
    expect(resolve()?.gifFrameDurationMs).toBeUndefined();
    expect(resolve()?.supportsGifTransparency).toBeUndefined();
    expect(config.generalModels![0].imageCapability?.outputFormats).toEqual(['png', 'gif', 'svg']);
    for (const profile of [{ preset: 'openai-gpt-image' as const }, undefined]) {
      config.generalModels![0].executionProfile = profile;
      expect(resolve()?.outputFormats).toBeUndefined();
      expect(resolve()?.gifFrameCount).toBeUndefined();
      expect(() => assertModelCapabilityProtocol({ ...model, executionProfile: profile })).toThrow('格式');
    }
  });

  it('单一固定GIF格式保留声明，但帧数等控件仍须有对应变量', () => {
    const config: Pick<AppConfig, 'providers' | 'generalModels'> = {
      providers: { custom: { name: 'Custom', apiKey: '', catalogId: 'custom-openai' } },
      generalModels: [{ id: 'gif', name: 'GIF', modelId: 'private-gif', category: 'image', providerConfigId: 'custom',
        imageCapability: { outputFormats: ['gif'], defaultOutputFormat: 'gif',
          gifFrameCount: { min: 2, max: 16, default: 9 },
          gifFrameDurationMs: { min: 20, max: 655350, step: 10, default: 200 }, supportsGifTransparency: true },
        executionProfile: { preset: 'custom', protocol: { version: 2, mode: 'sync',
          submit: { method: 'POST', path: '/images', body: { output_format: 'gif', frame_count: '{{imageFrameCount}}' } },
          response: { type: 'json', result: { urlPath: 'url' } } } } }],
    };
    const capability = resolveImageParameterCapability('general/gif', 'general', config);
    expect(capability).toMatchObject({ outputFormats: ['gif'], defaultOutputFormat: 'gif', gifFrameCount: { default: 9 } });
    expect(capability?.gifFrameDurationMs).toBeUndefined();
    expect(capability?.supportsGifTransparency).toBeUndefined();
  });

  it('已保存的 ToAPIs 完整旧合同与当前节点目录使用相同质量能力', () => {
    const current = TOAPIS_MODEL_MANIFEST.find((model) => model.id === 'gpt-image-2.5-sunburst-vip')!;
    const previous = structuredClone(current.executionProfile!);
    (previous.protocol!.submit.body as Record<string, ProtocolJsonValue>).quality = 'high';
    delete (previous.protocol!.submit.body as Record<string, ProtocolJsonValue>).background;
    const config: Pick<AppConfig, 'providers' | 'generalModels'> = {
      providers: { savedToapis: { name: 'ToAPIs', apiKey: '', catalogId: 'toapis' } },
      generalModels: [{ id: 'saved', name: current.name, modelId: current.id, category: 'image',
        providerConfigId: 'savedToapis', executionProfile: previous,
        imageCapability: { ...current.imageCapability, qualities: undefined, defaultQuality: undefined,
          backgrounds: undefined, defaultBackground: undefined },
      }],
    };
    expect(resolveImageParameterCapability('general/saved', 'general', config))
      .toMatchObject({ qualities: current.imageCapability!.qualities, defaultQuality: 'high' });
    expect((previous.protocol!.submit.body as Record<string, ProtocolJsonValue>).quality).toBe('high');
  });
});

describe('GPT Image 2.5 背景能力与请求', () => {
  it.each([
    ['apimart/gpt-image-2.5-flare', ['auto', 'opaque', 'transparent']],
    ['apimart/gpt-image-2.5-sunburst', ['auto', 'opaque', 'transparent']],
    ['apimart/gpt-image-2.6-flare', ['auto', 'opaque', 'transparent']],
    ['apimart/gpt-image-2.6-sunburst', ['auto', 'opaque', 'transparent']],
    ['grsai/gpt-image-2.5-flare', ['transparent']],
    ['grsai/gpt-image-2.5-sunburst', ['transparent']],
  ] as const)('%s 按精确渠道声明背景并保持接口缺省值', (model, backgrounds) => {
    expect(getImageCapability(model)?.backgrounds).toEqual(backgrounds);
    expect(getImageCapability(model)?.defaultBackground).toBeUndefined();
  });

  it.each(['gpt-image-2.5-flare', 'custom/gpt-image-2.5-flare', 'apimart/gpt-image-2.5-ext',
    'apimart/gpt-image-2.5-flare-unknown', 'apimart/gpt-image-2-official', 'grsai/gpt-image-2.5'])(
    '不向裸型号、未知别名或未确认型号 %s 泄漏背景能力', (model) => {
      expect(getImageCapability(model)?.backgrounds).toBeUndefined();
      expect(getImageCapability(model)?.defaultBackground).toBeUndefined();
    },
  );

  it('APIMart 透明请求使用 PNG，默认、auto 和 opaque 不被改成透明', () => {
    const request = (imageBackground?: string) => buildImageCapabilityRequest('apimart/gpt-image-2.5-sunburst', 'portrait', {
      imageBackground, imageQuality: 'high', resolution: '2K', ratio: '9:16',
    })!.body;
    expect(request('TRANSPARENT')).toMatchObject({ background: 'transparent', output_format: 'png',
      quality: 'high', resolution: '2k', size: '9:16' });
    for (const value of [undefined, '']) {
      expect(request(value)).not.toHaveProperty('background');
      expect(request(value)).not.toHaveProperty('output_format');
    }
    for (const value of ['auto', 'opaque']) {
      expect(request(value)).toMatchObject({ background: value });
      expect(request(value)).not.toHaveProperty('output_format');
    }
    expect(() => request('solid')).toThrow('背景');
    const unknown = buildImageCapabilityRequest('apimart/gpt-image-2', 'portrait', { imageBackground: 'transparent' })!.body;
    expect(unknown).not.toHaveProperty('background');
    expect(unknown).not.toHaveProperty('output_format');
  });

  it('内置 CCC 的旧固定背景协议不覆盖当前标准合同，未声明默认仍省略', () => {
    const config: Pick<AppConfig, 'providers' | 'generalModels'> = {
      providers: { ccc: { name: 'CCC', apiKey: '', catalogId: 'cccapi' } },
      generalModels: [{ id: 'saved', name: 'Sunburst', category: 'image', modelId: 'gpt-image-2.5-sunburst', providerConfigId: 'ccc',
        imageCapability: { backgrounds: ['opaque'], defaultBackground: 'opaque' },
        executionProfile: { preset: 'custom', protocol: { version: 2, mode: 'sync',
          submit: { method: 'POST', path: '/old/images', body: { background: 'opaque' } },
          response: { type: 'json', result: { urlPath: 'url' } },
        } },
      }],
    };
    const capability = resolveImageParameterCapability('general/saved', 'general', config);
    expect(capability?.backgrounds).toEqual(['auto', 'opaque', 'transparent']);
    expect(capability?.defaultBackground).toBeUndefined();
  });

  it('自定义协议动态背景仅保留显式能力，固定背景只读单值，无映射时不展示', () => {
    const config: Pick<AppConfig, 'providers' | 'generalModels'> = {
      providers: { custom: { name: 'Custom', apiKey: '', catalogId: 'custom-openai' } },
      generalModels: [{ id: 'saved', name: 'Custom GPT', category: 'image', modelId: 'gpt-image-2.5-flare', providerConfigId: 'custom',
        imageCapability: { backgrounds: ['opaque', 'transparent'], defaultBackground: 'transparent' },
        executionProfile: { preset: 'custom', protocol: { version: 2, mode: 'sync',
          submit: { method: 'POST', path: '/images', body: { background: '{{imageBackground}}' } },
          response: { type: 'json', result: { urlPath: 'url' } },
        } },
      }],
    };
    const resolve = () => resolveImageParameterCapability('general/saved', 'general', config);
    expect(resolve()).toMatchObject({ backgrounds: ['opaque', 'transparent'], defaultBackground: 'transparent' });
    config.generalModels![0].executionProfile!.protocol!.submit.body = { background: 'opaque' };
    expect(resolve()).toMatchObject({ backgrounds: ['opaque'], defaultBackground: 'opaque' });
    config.generalModels![0].executionProfile!.protocol!.submit.body = { prompt: '{{prompt}}' };
    expect(resolve()?.backgrounds).toBeUndefined();
    expect(resolve()?.defaultBackground).toBeUndefined();
    config.generalModels![0].providerConfigId = 'apimart';
    config.providers.apimart = { name: 'APIMart', apiKey: '' };
    expect(resolve()?.backgrounds).toBeUndefined();
  });

  it.each(['custom-openai', 'toapis'])('%s 动态单选默认背景仍可省略，固定标记仅由实际协议派生', (catalogId) => {
    const declaration = { backgrounds: ['transparent'], defaultBackground: 'transparent', backgroundIsFixed: true };
    const config: Pick<AppConfig, 'providers' | 'generalModels'> = {
      providers: { saved: { name: 'Saved', apiKey: '', catalogId } },
      generalModels: [{ id: 'image', name: 'GPT', category: 'image', modelId: 'gpt-image-2.5-sunburst-vip', providerConfigId: 'saved',
        imageCapability: declaration,
        executionProfile: { preset: 'custom', protocol: { version: 2, mode: 'sync',
          submit: { method: 'POST', path: '/custom/images', body: { background: '{{imageBackground}}' } },
          response: { type: 'json', result: { urlPath: 'url' } },
        } },
      }],
    };
    const resolve = () => resolveImageParameterCapability('general/image', 'general', config);
    expect(resolve()).toMatchObject({ backgrounds: ['transparent'], defaultBackground: 'transparent' });
    expect(resolve()?.backgroundIsFixed).not.toBe(true);
    config.generalModels![0].executionProfile!.protocol!.submit.body = { background: 'transparent' };
    expect(resolve()).toMatchObject({ backgrounds: ['transparent'], defaultBackground: 'transparent', backgroundIsFixed: true });
    config.generalModels![0].executionProfile!.protocol!.submit.body = { prompt: '{{prompt}}' };
    expect(resolve()?.backgroundIsFixed).not.toBe(true);
    expect(resolve()?.backgrounds).toBeUndefined();
    config.generalModels![0].executionProfile = { preset: 'openai-gpt-image' };
    expect(resolve()?.backgroundIsFixed).not.toBe(true);
    expect(declaration.backgroundIsFixed).toBe(true);
  });
});
