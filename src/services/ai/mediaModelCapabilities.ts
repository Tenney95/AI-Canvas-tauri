/**
 * 通用媒体模型能力表 —— 跨 Provider 的图片 / 音频模型能力声明与参数映射基础设施。
 *
 * 不同生图模型的分辨率档位、批量数量、参考图能力差异很大，统一按能力表约束，
 * 替代「全局 2K + 1:1 + 统一 n」的兜底。音频模型按 kind（speech / music）声明能力。
 * 字段语义与 types/aiTypes.ts 的 ImageModelCapability / AudioModelCapability 对齐，
 * 供参数面板与生成入口消费。
 */
import type { AudioModelCapability, ImageModelCapability, ModelExecutionProfile } from '../../types/aiTypes';
import type { AppConfig } from '../../types';
import { getRunningHubModel } from './providers/runninghubModelManifest';
import { getGrsaiImageCapability } from './grsaiModels';
import { relayLayerMode, relayLayerModel } from './imageLayerModels';
import { MUSE_IMAGE_CAPABILITY, MUSE_IMAGE_MODEL } from './museModels';
import { getProviderDefinition, resolveKlingModelContract } from './providerCatalogService';
import { isCccBananaModelId } from './cccProviderGroups';
import { comparableProtocol, modelProtocolUsesVariable, resolveModelExecutionProfile } from './modelProtocol';
import { resolveToapisImageModelContract } from './providers/toapisModelManifest';
import { getRelayonImageOutputsPerJob, resolveRelayonImageModelContract } from './providers/relayonModelManifest';
import { getLibapiAudioCapability, usesLibapiModelProtocol } from './providers/libapiModelManifest';
import { getMinimaxAudioCapability, resolveMinimaxExecutionProfile, usesMinimaxModelProtocol } from './providers/minimaxModelManifest';
import { getNextRouterAudioCapability, usesNextRouterAudioProtocol } from './providers/nextRouterAudio';
import { resolveNextRouterImageContract } from './providers/nextRouterImage';
import { resolveConfiguredImageBackground, resolveConfiguredImageQuality } from './modelCapabilityValidation';
import { getImageSizePresets, resolveImageDimensions } from './modelSizeProfiles';
import { getImageCapabilityTemplate } from './modelCapabilityTemplates';
import { resolveEffectivePromptLimits } from './imagePromptLimits';

/* ── 生图能力表 ── */

export interface ImageCapabilityRequestParams {
  /** 分辨率档位，如 '1K' | '2K' | '4K' | '2MP'。 */
  resolution?: string;
  /** 生成质量，与分辨率独立；仅按该渠道的精确型号声明发送。 */
  imageQuality?: string;
  /** 图片背景模式；空字符串显式沿用接口默认。 */
  imageBackground?: string;
  /** 宽高比，如 '1:1' | '16:9' | 'auto'。 */
  ratio?: string;
  /** 批量生成数量。 */
  count?: number;
  /** 参考图 URL（图生图 / 编辑）。 */
  imageUrls?: string[];
}

export interface ImageCapabilityRequest {
  body: Record<string, unknown>;
  /** 提交后用于回填结果的像素尺寸（能力表若无法换算则保留调用方传入值）。 */
  dimensions: { width: number; height: number };
  /** 实际生效的批量数量（能力表钳制后）。 */
  requestedCount: number;
}

/**
 * 分辨率字段的取值风格。部分模型（FLUX.2）用 MP 而非 K，部分模型无 resolution 字段。
 */
export type ImageResolutionStyle = 'K' | 'MP' | 'none';

const COMMON_RATIOS = ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3'] as const;

export interface ImageCapability extends ImageModelCapability {
  /** 仅运行期：只在该档允许自动画幅，其他档必须发送具体像素。 */
  autoRatioResolution?: string;
  /** 仅运行期：由实际协议的固定背景字面量派生，不从模型声明读取。 */
  backgroundIsFixed?: boolean;
  /** 模型 ID（文档中的实际 model 值）。 */
  modelId: string;
  /** 分辨率取值风格：K（1K/2K/4K）、MP（1MP/2MP...）、none（无 resolution 字段）。 */
  resolutionStyle: ImageResolutionStyle;
  /** 厂商公布的实际像素映射；未声明时沿用短边换算。 */
  dimensionPresets?: Record<string, Record<string, readonly [number, number]>>;
  ratioField?: 'size' | 'aspect_ratio';
  /** 协议不接受 n；由适配器按单张任务执行。 */
  omitNativeCount?: boolean;
  /** 长图模式的高度随内容确定，不发送宽高比字段。 */
  omitNativeRatio?: boolean;
  staticFields?: Record<string, unknown>;
  requestHeaders?: Record<string, string>;
  supportsIdempotency?: boolean;
}

// https://docs.apimart.ai/cn/api-reference/images/gpt-image-2.5/generation
// 已核实的 APIMart 2.5／2.6 共用尺寸与批量合同；质量只在其精确型号覆盖中声明。
const GPT_IMAGE_25_CAPABILITY: Omit<ImageCapability, 'modelId'> = {
  resolutionStyle: 'K',
  ...getImageCapabilityTemplate('gpt-image-2.5', {
    resolutions: ['1k', '2k', '4k'], defaultResolution: '1k',
    ratios: ['auto', '1:1', '3:2', '2:3', '4:3', '3:4', '5:4', '4:5', '16:9', '9:16', '2:1', '1:2', '21:9', '9:21', '3:1', '1:3'],
    maxBatchCount: 4, supportsDataUrlReference: false,
    qualities: undefined, defaultQuality: undefined, backgrounds: undefined,
    dimensionPresets: getImageSizePresets('apimart-gpt-2.5'),
  }),
};

// https://docs.apimart.ai/cn/api-reference/images/gemini-nano-banana-2.1/generation
const APIMART_NANO_BANANA_21_EXTREME_RATIOS = ['1:4', '4:1', '1:8', '8:1'];
const APIMART_NANO_BANANA_21_CAPABILITY: Omit<ImageCapability, 'modelId'> = {
  ...getImageCapabilityTemplate('nano-banana-2.1', {
    ratios: ['auto', ...COMMON_RATIOS, '4:5', '5:4', '21:9', ...APIMART_NANO_BANANA_21_EXTREME_RATIOS],
    defaultRatio: 'auto',
  }),
  resolutionStyle: 'K',
  dimensionPresets: getImageSizePresets('google-nano-banana-2.1'),
};

function createFlux2ImageCapability(modelId: string): ImageCapability {
  return {
    modelId,
    resolutions: ['1MP', '2MP', '3MP', '4MP'],
    defaultResolution: '2MP',
    ratios: [...COMMON_RATIOS, '21:9', '9:21'],
    defaultRatio: '1:1',
    resolutionStyle: 'MP',
    supportsBatch: false,
    supportsImageReference: true,
    maxImageReferences: 8,
    supportsDataUrlReference: true,
  };
}

function createQwenImageCapability(
  modelId: string,
  { maxImageReferences, supportsDataUrlReference }: { maxImageReferences: number; supportsDataUrlReference: boolean },
): ImageCapability {
  return {
    modelId,
    resolutions: ['1K', '2K'],
    defaultResolution: '1K',
    ratios: [...COMMON_RATIOS],
    defaultRatio: '1:1',
    resolutionStyle: 'K',
    supportsBatch: true,
    maxBatchCount: 6,
    supportsImageReference: true,
    maxImageReferences,
    supportsDataUrlReference,
  };
}

function createGrokImagineBaseCapability(modelId: string): ImageCapability {
  return {
    modelId,
    resolutions: [],
    ratios: ['1:1', '16:9', '9:16', '3:2', '2:3'],
    defaultRatio: '1:1',
    resolutionStyle: 'none',
    supportsBatch: true,
    maxBatchCount: 10,
    supportsImageReference: true,
    maxImageReferences: 1,
    supportsDataUrlReference: true,
  };
}

function createGeminiPreviewCapability(modelId: string, template: 'nano-banana-2' | 'nano-banana-pro'): ImageCapability {
  return {
    modelId,
    resolutionStyle: 'K',
    ...getImageCapabilityTemplate(template, {
      resolutions: ['1K'], ratios: [...COMMON_RATIOS, '4:5', '5:4', '21:9'], maxBatchCount: undefined,
    }),
  };
}

function createGptImage1Capability(modelId: 'gpt-image-1' | 'gpt-image-1.5'): ImageCapability {
  return {
    modelId,
    resolutionStyle: 'K',
    ...getImageCapabilityTemplate(modelId, {
      resolutions: ['1k', '2k', '4k'], defaultResolution: '1k', maxBatchCount: 4,
      supportsDataUrlReference: false, qualities: undefined, defaultQuality: undefined,
    }),
  };
}

function createWan27ImageCapability(modelId: string, resolutions: string[]): ImageCapability {
  return {
    modelId,
    resolutions,
    defaultResolution: '2K',
    ratios: [...COMMON_RATIOS],
    defaultRatio: '1:1',
    resolutionStyle: 'K',
    supportsBatch: true,
    maxBatchCount: 4,
    supportsImageReference: true,
    maxImageReferences: 9,
    supportsDataUrlReference: true,
  };
}

/**
 * 生图能力表。modelId 以各 Provider 文档为准；getImageCapability 用归一化 key 匹配，
 * 兼容 defaultModels 里旧的历史 ID（如 seedream-4.0 → doubao-seedream-4.0）。
 */
const IMAGE_CAPABILITIES: Record<string, ImageCapability> = {
  // ── Nano Banana / Gemini 系列 ──
  'gemini-3.1-flash-image-preview': createGeminiPreviewCapability('gemini-3.1-flash-image-preview', 'nano-banana-2'),
  'gemini-3-pro-image-preview': createGeminiPreviewCapability('gemini-3-pro-image-preview', 'nano-banana-pro'),
  'gemini-2.5-flash-image-preview': {
    modelId: 'gemini-2.5-flash-image-preview',
    resolutionStyle: 'K',
    ...getImageCapabilityTemplate('nano-banana', { maxImageReferences: 14, maxBatchCount: undefined }),
  },

  // ── GPT-Image 系列 ──
  'gpt-image-2.5-flare': {
    ...GPT_IMAGE_25_CAPABILITY,
    modelId: 'gpt-image-2.5-flare',
  },
  'gpt-image-2.5-sunburst': {
    ...GPT_IMAGE_25_CAPABILITY,
    modelId: 'gpt-image-2.5-sunburst',
  },
  'gpt-image-1': createGptImage1Capability('gpt-image-1'),
  'gpt-image-1.5': createGptImage1Capability('gpt-image-1.5'),
  'gpt-image-2': {
    modelId: 'gpt-image-2',
    resolutionStyle: 'K',
    // APIMart 的 gpt-image-2 不接受 n>1；多图由调用层拆成多次 n=1 请求。
    ...getImageCapabilityTemplate('gpt-image-2', {
      resolutions: ['1k', '2k', '4k'], defaultResolution: '1k',
      ratios: ['1:1', '3:2', '2:3', '4:3', '3:4', '5:4', '4:5', '16:9', '9:16', '1:2', '2:1', '1:3', '3:1', '21:9', '9:21'],
      supportsBatch: false, maxBatchCount: undefined, qualities: undefined, defaultQuality: undefined,
    }),
  },

  // ── Imagen 4.0（仅文生图）──
  'imagen-4.0-apimart': {
    modelId: 'imagen-4.0-apimart',
    resolutions: [],
    ratios: ['1:1', '4:3', '3:4', '16:9', '9:16'],
    defaultRatio: '16:9',
    resolutionStyle: 'none',
    supportsBatch: false,
    supportsImageReference: false,
  },

  // ── FLUX.2 系列（分辨率用 MP，n 固定 1）──
  'flux-2-pro': createFlux2ImageCapability('flux-2-pro'),
  'flux-2-flex': createFlux2ImageCapability('flux-2-flex'),
  'flux-2-max': createFlux2ImageCapability('flux-2-max'),

  // ── Qwen Image 系列 ──
  'qwen-image-2.0': createQwenImageCapability('qwen-image-2.0', { maxImageReferences: 9, supportsDataUrlReference: false }),
  'qwen-image-2.0-pro': createQwenImageCapability('qwen-image-2.0-pro', { maxImageReferences: 9, supportsDataUrlReference: false }),
  'qwen-image-3.0': createQwenImageCapability('qwen-image-3.0', { maxImageReferences: 3, supportsDataUrlReference: true }),
  'qwen-image-3.0-pro': createQwenImageCapability('qwen-image-3.0-pro', { maxImageReferences: 3, supportsDataUrlReference: true }),

  // ── Z-Image-Turbo（仅文生图，无 n）──
  'z-image-turbo': {
    modelId: 'z-image-turbo',
    resolutions: ['1K', '2K'],
    defaultResolution: '1K',
    ratios: [...COMMON_RATIOS],
    defaultRatio: '1:1',
    resolutionStyle: 'K',
    supportsBatch: false,
    supportsImageReference: false,
  },

  // ── Grok Imagine 系列（无 resolution 字段）──
  'grok-imagine-1.0-apimart': createGrokImagineBaseCapability('grok-imagine-1.0-apimart'),
  'grok-imagine-1.5-apimart': createGrokImagineBaseCapability('grok-imagine-1.5-apimart'),
  'grok-imagine-2.0-ext': createGrokImagineBaseCapability('grok-imagine-2.0-ext'),

  // ── wan2.7 image（size 支持分辨率关键词，n 1-4）──
  'wan2.7-image': createWan27ImageCapability('wan2.7-image', ['1K', '2K']),
  'wan2.7-image-pro': createWan27ImageCapability('wan2.7-image-pro', ['1K', '2K', '4K']),

  // ── Seedream 系列（doubao-seedream-*）──
  'doubao-seedream-4.0': {
    modelId: 'doubao-seedream-4.0',
    resolutionStyle: 'K',
    ...getImageCapabilityTemplate('seedream-4'),
  },
  'doubao-seedream-4.5': {
    modelId: 'doubao-seedream-4.5',
    resolutionStyle: 'K',
    ...getImageCapabilityTemplate('seedream-4.5'),
  },
  'doubao-seedream-5.0-lite': {
    modelId: 'doubao-seedream-5-0-lite',
    resolutionStyle: 'K',
    ...getImageCapabilityTemplate('seedream-5-lite'),
  },
  'doubao-seedream-5.0-pro': {
    modelId: 'doubao-seedream-5-0-pro',
    resolutionStyle: 'K',
    ...getImageCapabilityTemplate('seedream-5-pro', { dimensionPresets: getImageSizePresets('volcengine-seedream-5-pro') }),
  },
  'doubao-seedream-5.0-flash': {
    modelId: 'doubao-seedream-5-0-flash',
    resolutionStyle: 'K',
    ...getImageCapabilityTemplate('seedream-5-pro', { dimensionPresets: getImageSizePresets('volcengine-seedream-5-pro') }),
  },
  'doubao-seedream-5.5-261028': {
    modelId: 'doubao-seedream-5-5-261028',
    resolutionStyle: 'K',
    ...getImageCapabilityTemplate('seedream-5-pro', { dimensionPresets: getImageSizePresets('volcengine-seedream-5-pro') }),
  },
};

// https://docs.apimart.ai/cn/api-reference/images/mai-image-2.7/generation
const APIMART_MAI_27_DIMENSIONS = {
  '1K': {
    '1:1': [1024, 1024], '4:3': [1152, 864], '3:4': [864, 1152],
    '3:2': [1248, 832], '2:3': [832, 1248], '16:9': [1344, 768], '9:16': [768, 1344],
    '2:1': [1536, 768], '1:2': [768, 1536], '21:9': [1792, 768], '9:21': [768, 1792],
    '4:1': [3072, 768], '1:4': [768, 3072],
  },
  '2K': {
    '1:1': [2048, 2048], '4:3': [2336, 1760], '3:4': [1760, 2336],
    '3:2': [2496, 1664], '2:3': [1664, 2496], '16:9': [2720, 1536], '9:16': [1536, 2720],
    '2:1': [2880, 1440], '1:2': [1440, 2880], '21:9': [3104, 1312], '9:21': [1312, 3104],
    '4:1': [4096, 1024], '1:4': [1024, 4096],
  },
} as const;

// APIMart 的同名中转模型合同独立于火山等直连能力，避免覆盖其像素表。
const APIMART_IMAGE_CAPABILITIES: Record<string, ImageCapability> = {
  // https://docs.apimart.ai/en/api-reference/images/flux-3.1-image/generation
  'flux-3.1-image': {
    modelId: 'flux-3.1-image', resolutionStyle: 'MP', resolutions: ['1MP', '2MP', '4MP', '8MP', '12MP', '16MP'],
    defaultResolution: '1MP', ratioField: 'aspect_ratio', defaultRatio: 'auto',
    ratios: ['auto', ...COMMON_RATIOS, '21:9', '2:1', '7:5', '5:4', '4:5', '5:7', '1:2', '9:21'],
    supportsBatch: false, supportsImageReference: true, maxImageReferences: 10, supportsDataUrlReference: true,
  },
  // https://docs.apimart.ai/en/api-reference/images/kling-v4-image/generation
  'kling-v4-image': {
    modelId: 'kling-v4-image', resolutionStyle: 'K', resolutions: ['2K', '4K', '8K'], defaultResolution: '2K',
    ratios: ['auto', ...COMMON_RATIOS, '21:9'], defaultRatio: 'auto',
    supportsImageReference: true, maxImageReferences: 10, supportsDataUrlReference: false,
    supportsBatch: true, maxBatchCount: 9,
  },
  // https://apimart.ai/model/kling-image-4-0-long-image
  'kling-v4-long-image': {
    modelId: 'kling-v4-long-image', resolutionStyle: 'K', resolutions: ['1K', '2K'], defaultResolution: '1K',
    supportsImageReference: false, supportsBatch: false, maxBatchCount: 1,
    omitNativeRatio: true, staticFields: { skill: 'webpage' },
  },
  // https://docs.apimart.ai/en/api-reference/images/gemini-nano-banana-3/generation
  ...Object.fromEntries(['gemini-nano-banana-3', 'gemini-nano-banana-3-ext'].map((modelId) => [modelId, {
    modelId, resolutionStyle: 'K', resolutions: ['1K', '2K', '4K', '8K'], defaultResolution: '1K',
    ratios: ['auto', ...COMMON_RATIOS, '4:5', '5:4', '21:9', ...APIMART_NANO_BANANA_21_EXTREME_RATIOS], defaultRatio: 'auto',
    supportsImageReference: true, maxImageReferences: 14, supportsDataUrlReference: true,
    supportsBatch: false, maxBatchCount: 1, backgrounds: ['auto', 'opaque', 'transparent'],
    ...(modelId.endsWith('-ext') ? { ratioField: 'aspect_ratio', omitNativeCount: true } : {}),
  } satisfies ImageCapability])),
  // https://apimart.ai/zh/model/seedream-5-5
  'seedream-5-5': {
    modelId: 'seedream-5-5', resolutionStyle: 'K', resolutions: ['1K', '1.5K', '2K'], defaultResolution: '2K',
    ratios: [...COMMON_RATIOS, '2:1', '1:2', '21:9'], defaultRatio: '1:1',
    supportsImageReference: true, maxImageReferences: 10, supportsDataUrlReference: true,
    supportsBatch: false, maxBatchCount: 1, backgrounds: ['auto', 'opaque', 'transparent'],
  },
  // https://docs.apimart.ai/cn/api-reference/images/minimax-h3-image/generation
  ...Object.fromEntries(['minimax-h3-image', 'minimax-h3-image-highspeed'].map((modelId) => [modelId, {
    modelId, resolutionStyle: 'K', resolutions: ['1K', '2K', '4K'], defaultResolution: '4K',
    ratios: ['auto', ...COMMON_RATIOS, '1:2', '2:1', '1:3', '3:1', '9:21', '21:9'], defaultRatio: 'auto',
    supportsImageReference: true, maxImageReferences: 16, supportsDataUrlReference: true,
    supportsBatch: true, maxBatchCount: 10, promptMaxCharacters: 32_000,
  }])),
  ...Object.fromEntries(['mai-image-2.7', 'mai-image-2.7-flash'].map((modelId) => [modelId, {
    modelId, resolutionStyle: 'K', resolutions: ['1K', '2K'], defaultResolution: '1K',
    ratios: Object.keys(APIMART_MAI_27_DIMENSIONS['1K']), defaultRatio: '1:1',
    dimensionPresets: APIMART_MAI_27_DIMENSIONS,
    supportsImageReference: true, maxImageReferences: 5, supportsDataUrlReference: true,
    supportsBatch: false, maxBatchCount: 1, promptMaxCharacters: 20_000,
  }])),
  // https://docs.apimart.ai/cn/api-reference/images/gpt-image-1/generation
  ...Object.fromEntries(['gpt-image-1-official', 'gpt-image-1.5-official'].map((modelId) => [modelId, {
    ...IMAGE_CAPABILITIES[modelId.replace('-official', '')], modelId,
    qualities: ['auto', 'low', 'medium', 'high'], defaultQuality: 'auto',
  }])),
  // https://docs.apimart.ai/cn/api-reference/images/gpt-image-2.5/generation
  // https://docs.apimart.ai/cn/api-reference/images/gpt-image-2.6/generation
  ...Object.fromEntries(['gpt-image-2.5-flare', 'gpt-image-2.5-sunburst',
    'gpt-image-2.6-flare', 'gpt-image-2.6-sunburst'].map((modelId) => [modelId, {
    ...GPT_IMAGE_25_CAPABILITY, modelId,
    qualities: ['auto', 'low', 'medium', 'high', 'xhigh', 'max'], defaultQuality: 'auto',
    backgrounds: ['auto', 'opaque', 'transparent'],
  }])),
  ...Object.fromEntries(['gemini-3.1-flash-lite-image', 'gemini-3.1-flash-lite-image-ext'].map((modelId) => [modelId, {
    ...IMAGE_CAPABILITIES['gemini-3.1-flash-image-preview'], modelId,
    ratios: ['auto', ...COMMON_RATIOS, '4:5', '5:4', '21:9'],
  }])),
  ...Object.fromEntries(['gemini-3.1-flash-image-preview', 'gemini-3.1-flash-image-preview-official'].map((modelId) => [modelId, {
    ...IMAGE_CAPABILITIES['gemini-3.1-flash-image-preview'], modelId,
    resolutions: ['0.5K', '1K', '2K', '4K'],
    ratios: ['auto', ...COMMON_RATIOS, '4:5', '5:4', '21:9', '1:4', '4:1', '1:8', '8:1'],
  }])),
  ...Object.fromEntries(['gemini-3-pro-image-preview', 'gemini-3-pro-image-preview-official'].map((modelId) => [modelId, {
    ...IMAGE_CAPABILITIES['gemini-3-pro-image-preview'], modelId,
    resolutions: ['1K', '2K', '4K'], ratios: ['auto', ...COMMON_RATIOS, '4:5', '5:4', '21:9'],
  }])),
  'gemini-nano-banana-2.1': {
    ...APIMART_NANO_BANANA_21_CAPABILITY, modelId: 'gemini-nano-banana-2.1', supportsBatch: true, maxBatchCount: 4,
  },
  'gemini-nano-banana-2.1-ext': {
    ...APIMART_NANO_BANANA_21_CAPABILITY, modelId: 'gemini-nano-banana-2.1-ext',
  },
  // https://docs.apimart.ai/cn/api-reference/images/gpt-image-2/official
  'gpt-image-2-official': { ...GPT_IMAGE_25_CAPABILITY, modelId: 'gpt-image-2-official', supportsDataUrlReference: true,
    dimensionPresets: undefined, qualities: ['auto', 'low', 'medium', 'high'], defaultQuality: 'auto' },
  'gpt-image-2.5-ext': {
    ...GPT_IMAGE_25_CAPABILITY, modelId: 'gpt-image-2.5-ext',
    resolutions: ['1K', '2K', '4K'], defaultResolution: '1K',
    ratios: ['auto', ...COMMON_RATIOS, '5:4', '4:5', '21:9'],
    dimensionPresets: undefined, supportsDataUrlReference: true,
    staticFields: { version: 'flare' },
  },
  // https://docs.apimart.ai/cn/api-reference/images/gpt-image-2.6-ext/generation
  'gpt-image-2.6-ext': {
    ...GPT_IMAGE_25_CAPABILITY, modelId: 'gpt-image-2.6-ext',
    ratios: ['auto', ...COMMON_RATIOS, '5:4', '4:5', '21:9'], defaultRatio: 'auto',
    supportsBatch: false, maxBatchCount: 1, supportsDataUrlReference: true,
    qualities: ['auto', 'low', 'medium', 'high', 'xhigh', 'max'],
    staticFields: { version: 'flare' },
  },
  ...Object.fromEntries(['seedream-5-0-pro', 'seedream-5-0-flash'].map((modelId) => [modelId, {
    ...IMAGE_CAPABILITIES['doubao-seedream-5.0-pro'], modelId, defaultResolution: '1K',
    ratios: ['auto', ...COMMON_RATIOS, '2:1', '1:2', '21:9'],
    dimensionPresets: getImageSizePresets('apimart-seedream-5'),
  }])),
  'grok-imagine-1.5-apimart': {
    ...IMAGE_CAPABILITIES['grok-imagine-1.5-apimart'], maxImageReferences: 5, supportsDataUrlReference: false,
  },
  'grok-imagine-2.0-ext': {
    ...IMAGE_CAPABILITIES['grok-imagine-2.0-ext'],
    ratios: [...COMMON_RATIOS], maxBatchCount: 12,
    supportsImageReference: false, maxImageReferences: 0, supportsDataUrlReference: false,
  },
  'grok-imagine-image-2.0': {
    modelId: 'grok-imagine-image-2.0', resolutions: ['1k', '2k'], defaultResolution: '1k',
    ratios: ['auto', ...COMMON_RATIOS, '9:19.5', '19.5:9', '9:20', '20:9', '1:2', '2:1'],
    defaultRatio: '1:1', resolutionStyle: 'K', ratioField: 'aspect_ratio',
    supportsBatch: true, maxBatchCount: 10, supportsImageReference: true,
    maxImageReferences: 3, supportsDataUrlReference: false,
    requestHeaders: { 'X-APIMart-Response-Version': '2026-07-27' }, supportsIdempotency: true,
  },
};

const IMAGE_MODEL_ID_ALIASES: Record<string, string> = {
  'seedream-4.0': 'doubao-seedream-4.0',
  'seedream-4.5': 'doubao-seedream-4.5',
  'seedream-5.0-lite': 'doubao-seedream-5.0-lite',
  'seedream-5.0-pro': 'doubao-seedream-5.0-pro',
  'grok-imagine': 'grok-imagine-1.5-apimart',
  'nano-banana': 'gemini-2.5-flash-image-preview',
  'nano-banana-ext': 'gemini-2.5-flash-image-preview',
  'nano-banana-3.1': 'gemini-3.1-flash-image-preview',
  'nano-banana-pro': 'gemini-3-pro-image-preview',
};

/** 去掉 `provider/` 前缀并归一化别名，得到能力表查询 key。 */
function normalizeImageModelId(model: string): string {
  const stripped = model.includes('/') ? model.slice(model.indexOf('/') + 1) : model;
  const key = stripped.toLowerCase().replace(
    /^(doubao-seedream-[45])-(\d)(?=-|$)/,
    '$1.$2',
  );
  return IMAGE_MODEL_ID_ALIASES[key] ?? key;
}

export function getImageCapability(model?: string): ImageCapability | undefined {
  if (model === `muse/${MUSE_IMAGE_MODEL}`) {
    // 空数组仅供运行期隐藏控件；持久化声明省略分辨率选项。
    return { ...MUSE_IMAGE_CAPABILITY, resolutions: [], modelId: MUSE_IMAGE_MODEL, resolutionStyle: 'none' };
  }
  if (model?.startsWith('grsai/')) {
    const capability = getGrsaiImageCapability(model);
    if (capability) return { ...capability, modelId: model.slice('grsai/'.length), resolutionStyle: 'none' };
  }
  if (model && (!model.includes('/') || model.startsWith('apimart/'))) {
    const key = model.replace(/^apimart\//, '').toLowerCase();
    const override = APIMART_IMAGE_CAPABILITIES[key];
    if (override) return model.startsWith('apimart/') ? override
      : { ...override, qualities: undefined, defaultQuality: undefined, backgrounds: undefined, defaultBackground: undefined };
  }
  if (model && /^runninghub(?:-model)?\//.test(model)) {
    const definition = getRunningHubModel(model, true);
    if (!definition || definition.kind !== 'image') return undefined;
    const resolution = definition.parameters.find((field) => field.name === 'resolution');
    const ratio = definition.parameters.find((field) => ['aspectRatio', 'ratio'].includes(field.name));
    const references = definition.parameters.filter((field) => field.binding === 'image');
    const prompt = definition.parameters.find((field) => field.binding === 'prompt');
    return { modelId: definition.id, promptMaxCharacters: prompt?.schema.maxLength,
      resolutions: resolution?.schema.enum?.map(String) ?? [], defaultResolution: String(resolution?.defaultValue ?? ''),
      ratios: ratio?.schema.enum?.map(String) ?? [], defaultRatio: String(ratio?.defaultValue ?? ''), resolutionStyle: resolution ? 'K' : 'none',
      supportsBatch: true, maxBatchCount: 16, supportsImageReference: references.length > 0,
      maxImageReferences: references.length ? Math.max(...references.map((field) => field.schema.type === 'array' ? (field.schema.maxItems ?? 64) : (field.referenceIndex ?? 0) + 1)) : 0,
      supportsDataUrlReference: true };
  }
  if (!model) return undefined;
  const normalizedModelId = normalizeImageModelId(model);
  const exact = IMAGE_CAPABILITIES[normalizedModelId];
  if (exact) return exact;
  const versionedKey = Object.keys(IMAGE_CAPABILITIES)
    .sort((left, right) => right.length - left.length)
    .find((key) => normalizedModelId.startsWith(`${key}-`));
  return versionedKey ? IMAGE_CAPABILITIES[versionedKey] : undefined;
}

/** 固定候选数量绑定真实厂商和完整内置协议，不改变同名自定义连接。 */
export function resolveImageOutputsPerJob(
  model: string | undefined,
  provider: string | undefined,
  config: Pick<AppConfig, 'providers' | 'generalModels'>,
): number {
  if (!model) return 1;
  const generalModel = provider === 'general'
    ? config.generalModels?.find((item) => item.id === model.replace(/^general\//, '')) : undefined;
  const connectionId = generalModel?.providerConfigId ?? provider;
  if (!connectionId) return 1;
  const definition = getProviderDefinition(connectionId, config.providers[connectionId]);
  const modelId = generalModel?.modelId ?? (model.startsWith(`${connectionId}/`) ? model.slice(connectionId.length + 1) : model);
  const layer = !generalModel && relayLayerMode(modelId);
  if (layer && definition?.id === layer.channel) return layer.range.min;
  const profile = generalModel?.executionProfile
    ?? config.providers[connectionId]?.selectedModels?.find((item) => item.id === modelId)?.executionProfile
    ?? (definition?.id === 'kling' ? definition.models?.find((item) => item.id === modelId)?.executionProfile : undefined);
  const kling = definition?.id === 'kling' ? resolveKlingModelContract(modelId, profile) : undefined;
  if (kling?.category === 'image' && modelId === 'kling-image-4.0-series') return 10;
  const range = kling?.imageCapability?.outputCountRange ?? generalModel?.imageCapability?.outputCountRange
    ?? (definition?.id === 'google' ? definition.models?.find((item) => item.id === modelId)?.imageCapability?.outputCountRange : undefined);
  if (range) return range.min;
  return definition?.id === 'relayonapi' ? getRelayonImageOutputsPerJob(modelId, profile) : 1;
}

/** 参数面板按生成入口相同的连接身份解析，兼容旧节点的原始 ID 和通用模型引用。 */
export function resolveImageParameterCapability(
  model: string | undefined,
  provider: string | undefined,
  config: Pick<AppConfig, 'providers' | 'generalModels'>,
): ImageCapability | undefined {
  if (!model) return undefined;
  const generalModel = provider === 'general'
    ? config.generalModels?.find((item) => item.id === model.replace(/^general\//, ''))
    : undefined;
  const connectionId = generalModel?.providerConfigId ?? provider;
  const definition = connectionId ? getProviderDefinition(connectionId, config.providers[connectionId]) : undefined;
  const modelId = generalModel?.modelId
    ?? (connectionId && model.startsWith(`${connectionId}/`) ? model.slice(connectionId.length + 1) : model);
  const selection = connectionId ? config.providers[connectionId]?.selectedModels?.find((item) => item.id === modelId) : undefined;
  const layer = !generalModel && relayLayerMode(modelId);
  if (layer && definition?.id === layer.channel) {
    return { modelId, resolutionStyle: 'K', ...relayLayerModel(layer).imageCapability };
  }
  const declared = generalModel?.imageCapability ?? selection?.imageCapability;
  const catalogModel = definition?.models?.find((item) => item.id === modelId && item.category === 'image');
  // CCC 已确认的原生 Images 合同在生成入口优先于旧连接协议，参数面板必须使用相同边界。
  const catalogStandard = definition?.id === 'cccapi' && catalogModel?.imageReferenceRequestMode === 'edits-multipart';
  const profile = catalogStandard ? undefined : generalModel?.executionProfile
    ?? (definition?.id === 'cccapi' || definition?.id === 'kling' ? selection?.executionProfile ?? catalogModel?.executionProfile : undefined);
  if (definition?.id === 'grsai') {
    return getImageCapability(modelId.startsWith('grsai/') ? modelId : `grsai/${modelId}`);
  }
  if (definition?.id === 'next-router') {
    const saved = profile ?? selection?.executionProfile;
    const contract = resolveNextRouterImageContract(modelId, saved, declared);
    const effective = imageCapabilityForProtocol({ modelId, resolutionStyle: 'none',
      ...(contract?.imageCapability ?? declared), autoRatioResolution: contract?.autoRatioResolution,
    }, contract?.executionProfile ?? saved);
    return { ...effective, resolutions: effective.resolutions ?? [], ratios: effective.ratios ?? [] };
  }
  if (definition?.id === 'toapis') {
    const contract = resolveToapisImageModelContract(modelId, profile, declared);
    if (contract.imageCapability) {
      const effective = imageCapabilityForProtocol({ modelId, resolutionStyle: 'none', ...contract.imageCapability }, contract.executionProfile);
      return { ...effective, resolutions: effective.resolutions ?? [], ratios: effective.ratios ?? [] };
    }
  }
  if (definition?.id === 'relayonapi') {
    const contract = resolveRelayonImageModelContract(modelId, profile ?? selection?.executionProfile, declared);
    if (contract.imageCapability) {
      const effective = imageCapabilityForProtocol({ modelId, resolutionStyle: 'none', ...contract.imageCapability }, contract.executionProfile);
      return { ...effective, resolutions: effective.resolutions ?? [], ratios: effective.ratios ?? [] };
    }
  }
  const klingContract = definition?.id === 'kling' ? resolveKlingModelContract(modelId, profile) : undefined;
  if (generalModel && !klingContract) {
    // 自定义网关的同名模型不能继承其他厂商能力。
    if (definition?.id === 'custom-openai' || definition?.id !== 'cccapi' && profile?.preset === 'custom'
      && comparableProtocol(profile) !== comparableProtocol(catalogModel?.executionProfile)) {
      if (definition?.id !== 'custom-openai' && !declared && !catalogModel) return undefined;
      const effective = imageCapabilityForProtocol({ modelId, resolutionStyle: 'none', ...declared }, profile);
      return { ...effective, resolutions: effective.resolutions ?? [], ratios: effective.ratios ?? [] };
    }
  }
  // 固定目录的参数只来自自身合同，同名模型不能借用其他渠道的比例与尺寸表。
  const fallback = definition?.policy?.fixedModelCatalog ? undefined
    : definition ? getImageCapability(`${definition.id}/${modelId}`) : getImageCapability(model);
  const catalog = catalogModel?.imageCapability;
  const verified = klingContract?.imageCapability;
  const parameterDeclaration = catalogStandard ? catalog : declared;
  const standard = !profile || profile.preset === 'openai-image' || profile.preset === 'openai-gpt-image';
  let capability = imageCapabilityForProtocol({ modelId, resolutionStyle: fallback?.resolutionStyle ?? 'none',
    ...fallback, ...catalog, ...declared,
    ...(verified ? resolveEffectivePromptLimits(verified, declared) : {}),
    ...(verified?.outputCountRange ? { outputCountRange: verified.outputCountRange } : {}),
    // 通用同名回退可能来自 APIMart；CCC 未声明精确像素时不得借用另一渠道的表。
    ...(definition?.id === 'cccapi' ? {
      dimensionPresets: catalogStandard ? catalog?.dimensionPresets : declared?.dimensionPresets ?? catalog?.dimensionPresets,
    } : {}),
    ...(standard && definition?.id !== 'custom-openai' ? {
      qualities: parameterDeclaration?.qualities ?? catalog?.qualities ?? fallback?.qualities,
      defaultQuality: parameterDeclaration?.qualities ? parameterDeclaration.defaultQuality
        : parameterDeclaration?.defaultQuality ?? catalog?.defaultQuality ?? fallback?.defaultQuality,
      backgrounds: parameterDeclaration?.backgrounds ?? catalog?.backgrounds ?? fallback?.backgrounds,
      defaultBackground: parameterDeclaration?.backgrounds ? parameterDeclaration.defaultBackground
        : parameterDeclaration?.defaultBackground ?? catalog?.defaultBackground ?? fallback?.defaultBackground,
    } : {
      qualities: declared?.qualities, defaultQuality: declared?.defaultQuality,
      backgrounds: declared?.backgrounds, defaultBackground: declared?.defaultBackground,
    }),
  }, profile);
  if (definition?.id === 'cccapi' && (isCccBananaModelId(modelId) || catalogModel?.executionProfile?.preset === 'custom')
    && profile?.preset === 'custom') {
    const source = JSON.stringify(profile.protocol?.submit) ?? '';
    const mapsDimensions = modelProtocolUsesVariable(source, 'width') && modelProtocolUsesVariable(source, 'height');
    // 用户声明仍是权威；只有从目录继承的选项需要复核是否能进入改写后的请求。
    if (declared?.resolutions !== undefined) capability = { ...capability, defaultResolution: declared.defaultResolution };
    if (declared?.ratios !== undefined) capability = { ...capability, defaultRatio: declared.defaultRatio };
    if (declared?.resolutions?.length === 0
      || (declared?.resolutions === undefined && !mapsDimensions && !modelProtocolUsesVariable(source, 'imageSize', 'size'))) {
      capability = { ...capability, resolutions: [], defaultResolution: declared?.defaultResolution, resolutionStyle: 'none' };
    }
    if (declared?.ratios?.length === 0
      || (declared?.ratios === undefined && !mapsDimensions && !modelProtocolUsesVariable(source, 'aspectRatio', 'size'))) {
      capability = { ...capability, ratios: [], defaultRatio: declared?.defaultRatio };
    }
  }
  if (!fallback && !catalog && !declared) return undefined;
  return { ...capability,
    ...(generalModel ? { resolutions: capability.resolutions ?? [], ratios: capability.ratios ?? [] } : {}) };
}

/** 画布和非交互生成共用，避免高分辨率被 size=auto 覆盖。 */
export function imageSizeRequiresFixedRatio(autoRatioResolution: string, imageSize?: string) {
  return !!imageSize && imageSize.toLowerCase() !== autoRatioResolution.toLowerCase();
}

/** 生成沿用参数面板的有效合同，移除仅供隐藏控件的空数组，不把它们当成持久化声明。 */
export function resolveImageExecutionCapability(
  model: string | undefined,
  provider: string | undefined,
  config: Pick<AppConfig, 'providers' | 'generalModels'>,
): ImageModelCapability | undefined {
  const capability = resolveImageParameterCapability(model, provider, config);
  if (!capability) return undefined;
  return { ...capability,
    resolutions: capability.resolutions?.length ? capability.resolutions : undefined,
    ratios: capability.ratios?.length ? capability.ratios : undefined,
    qualities: capability.qualities?.length ? capability.qualities : undefined,
    backgrounds: capability.backgrounds?.length ? capability.backgrounds : undefined,
  };
}

/** 旧自定义协议的固定参数保持固定；未映射时不能展示一个不会进入请求的可调控件。 */
function imageCapabilityForProtocol(
  capability: ImageCapability,
  profile: ModelExecutionProfile | undefined,
): ImageCapability {
  let effective: ImageCapability = { ...capability, backgroundIsFixed: undefined };
  if (profile?.preset !== 'custom' && !capability.outputFormats?.length) return effective;
  const submit = profile?.preset === 'custom' ? profile.protocol?.submit
    : capability.outputFormats?.length ? resolveModelExecutionProfile(profile)?.submit : undefined;
  const source = JSON.stringify(submit) ?? '';
  const body = submit?.body;
  if (profile?.preset === 'custom') for (const [variable, field, options, fallback] of [
    ['imageQuality', 'quality', 'qualities', 'defaultQuality'],
    ['imageBackground', 'background', 'backgrounds', 'defaultBackground'],
  ] as const) {
    if (new RegExp(`{{\\s*${variable}\\s*}}`).test(source)) continue;
    const value = body && typeof body === 'object' && !Array.isArray(body) ? body[field] : undefined;
    const fixed = typeof value === 'string' && value && !value.includes('{{') ? value : undefined;
    effective = { ...effective, [options]: fixed ? [fixed] : undefined, [fallback]: fixed,
      ...(field === 'background' ? { backgroundIsFixed: fixed !== undefined } : {}),
    };
  }
  const fixedFormat = body && typeof body === 'object' && !Array.isArray(body) ? body.output_format : undefined;
  const supportedFixedFormat = effective.outputFormats?.length === 1 && fixedFormat === effective.outputFormats[0];
  if (effective.outputFormats?.length && !modelProtocolUsesVariable(source, 'imageOutputFormat') && !supportedFixedFormat) {
    // 固定/未接线的协议不能显示可变格式控件，也不能继承GIF专属选项。
    effective = { ...effective, outputFormats: undefined, defaultOutputFormat: undefined,
      textOnlyOutputFormats: undefined, squareOnlyOutputFormats: undefined,
      gifFrameCount: undefined, gifFrameDurationMs: undefined, supportsGifTransparency: undefined };
  }
  if (!modelProtocolUsesVariable(source, 'imageFrameCount')) effective.gifFrameCount = undefined;
  if (!modelProtocolUsesVariable(source, 'imageFrameDurationMs')) effective.gifFrameDurationMs = undefined;
  if (!modelProtocolUsesVariable(source, 'imageTransparent')) effective.supportsGifTransparency = undefined;
  return effective;
}

/**
 * 依据能力表把通用生图参数映射为请求体，并做数量 / 参考图能力校验。
 * 返回 null 表示该模型不在生图能力表中（调用方应回退到通用提交逻辑）。
 */
export function buildImageCapabilityRequest(
  model: string,
  prompt: string,
  params: ImageCapabilityRequestParams,
): ImageCapabilityRequest | null {
  const capability = getImageCapability(model);
  if (!capability) return null;

  const imageUrls = (params.imageUrls ?? []).filter(Boolean);

  // 图生图能力校验：不支持参考图的模型，传入参考图应显式报错而非静默丢弃。
  if (!capability.supportsImageReference && imageUrls.length > 0) {
    throw new Error(`图片模型 "${capability.modelId}" 不支持参考图（仅文生图）`);
  }
  if (imageUrls.length > (capability.maxImageReferences ?? 0)) {
    throw new Error(`${capability.modelId} 最多支持 ${capability.maxImageReferences} 张参考图`);
  }

  // 批量数量钳制：不支持批量或上限为 1 的模型固定为 1。
  const maxBatch = capability.supportsBatch === false
    ? 1
    : (capability.maxBatchCount ?? 1);
  const minimum = capability.minBatchCount ?? 1;
  const requestedCount = Math.min(maxBatch, Math.max(minimum, Math.floor(params.count ?? minimum)));

  // 分辨率未声明该档位时回退默认值；显式选择的比例不能被模型默认值覆盖。
  // 分辨率档位做大小写不敏感匹配（'2K' 与 '2k' 视为同一档），避免用户默认值被误判为不支持。
  let normalizedResolution = params.resolution?.toLowerCase();
  if (capability.modelId === 'flux-3.1-image' && normalizedResolution) {
    const aliases: Record<string, string> = { '1k': '1mp', hd: '1mp', fhd: '2mp', '2k': '4mp', qhd: '4mp', uhd: '8mp', '4k': '16mp' };
    normalizedResolution = aliases[normalizedResolution] ?? normalizedResolution;
  }
  const matchedResolution = (capability.resolutions ?? []).find((item) => item.toLowerCase() === normalizedResolution);
  if (capability.modelId === 'flux-3.1-image' && normalizedResolution && !matchedResolution) {
    throw new Error('FLUX 3.1 Image 分辨率仅支持 1/2/4/8/12/16 MP');
  }
  const resolution = matchedResolution ?? capability.defaultResolution;
  const requestedRatio = params.ratio === '自适应' ? 'auto' : params.ratio;
  if (requestedRatio !== undefined && capability.ratios?.length && !capability.ratios.includes(requestedRatio)) {
    throw new Error(`图片模型 "${capability.modelId}" 不支持比例 ${params.ratio}，可选：${capability.ratios.join('、')}`);
  }
  const ratio = requestedRatio ?? capability.defaultRatio ?? '1:1';

  if (capability.modelId === 'gemini-nano-banana-2.1-ext' && resolution !== '1K'
    && APIMART_NANO_BANANA_21_EXTREME_RATIOS.includes(ratio)) {
    throw new Error(`Nano Banana 2.1 Ext 的比例 ${ratio} 仅支持 1K`);
  }
  // 仅检查显式声明的 Data URL MIME，公网图片格式由 APIMart 按实际文件校验。
  if (capability.modelId === 'gpt-image-2.6-ext' && resolution !== '1k'
    && imageUrls.some((url) => /^data:image\/(?:gif|bmp|x-ms-bmp)[;,]/i.test(url))) {
    throw new Error('GPT Image 2.6 Ext 的 2K/4K 参考图不支持 GIF 或 BMP');
  }

  const body: Record<string, unknown> = {
    ...capability.staticFields,
    model: capability.modelId,
    prompt,
    ...(capability.omitNativeCount ? {} : { n: requestedCount }),
    ...(capability.omitNativeRatio ? {} : { [capability.ratioField ?? 'size']: ratio }),
  };
  const imageQuality = resolveConfiguredImageQuality(capability, params.imageQuality);
  if (imageQuality !== undefined) body.quality = imageQuality;
  const imageBackground = resolveConfiguredImageBackground(capability, params.imageBackground);
  if (imageBackground !== undefined) body.background = imageBackground;
  if (imageBackground === 'transparent') body.output_format = 'png';
  // 仅当能力表声明了分辨率字段风格才写 resolution（K / MP）；none 表示模型无此字段。
  if (capability.resolutionStyle !== 'none' && resolution) {
    body.resolution = resolution;
  }
  if (imageUrls.length > 0) {
    body.image_urls = imageUrls;
  }

  const dimensions = resolveImageDimensions(capability, resolution, ratio);

  return { body, dimensions, requestedCount };
}

/* ── 音频能力表 ── */

export type AudioCapabilityKind = 'speech' | 'music';

/** APIMart 语音与未声明专用参数的旧面板共用同一套可选值。 */
export const DEFAULT_SPEECH_CAPABILITY = {
  kind: 'speech',
  voiceInput: 'select',
  voices: ['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer'],
  defaultVoice: 'alloy',
  formats: ['wav', 'opus', 'aac', 'flac', 'pcm'],
  defaultFormat: 'wav',
  speed: { min: 0.25, max: 4, step: 0.05, default: 1 },
  supportsVoiceReference: false,
} satisfies AudioModelCapability;

/** 音频参数与执行共用真实连接及完整合同；同名自定义模型不继承官方能力。 */
export function resolveAudioParameterCapability(
  model: string | undefined,
  provider: string | undefined,
  config: Pick<AppConfig, 'providers' | 'generalModels'>,
): AudioModelCapability | undefined {
  if (provider === 'apimart' && model) {
    const id = model.replace(/^apimart\//, '');
    return Object.hasOwn(AUDIO_CAPABILITIES, id) ? AUDIO_CAPABILITIES[id] : undefined;
  }
  if (!model || provider !== 'general') return undefined;
  const selected = config.generalModels?.find((item) => item.id === model.replace(/^general\//, ''));
  if (selected?.category !== 'audio') return undefined;
  const connection = config.providers[selected.providerConfigId];
  if (!connection) return undefined;
  const catalogId = getProviderDefinition(selected.providerConfigId, connection)?.id;
  if (catalogId === 'next-router' && usesNextRouterAudioProtocol(selected.modelId, selected.executionProfile)) {
    return getNextRouterAudioCapability(selected.modelId);
  }
  if (catalogId === 'libapi' && usesLibapiModelProtocol(selected.modelId, selected.executionProfile)) {
    return getLibapiAudioCapability(selected.modelId);
  }
  if (catalogId === 'minimax') {
    const profile = resolveMinimaxExecutionProfile(selected.modelId, selected.executionProfile);
    if (usesMinimaxModelProtocol(selected.modelId, profile)) return getMinimaxAudioCapability(selected.modelId);
  }
  return undefined;
}

const SUNO_CAPABILITY: AudioModelCapability = {
  kind: 'music',
  supportsVoiceReference: false,
  musicControls: {
    title: true, lyrics: true, bpm: false, duration: true, autoGenerateLyrics: false,
    allowDisableLegacyAutoLyrics: true, titleAndDurationRequireLyrics: true,
    titleMaxLength: 80, durationRange: { min: 10, max: 240 },
  },
};

const AUDIO_CAPABILITIES: Record<string, AudioModelCapability> = {
  'gpt-4o-mini-tts': DEFAULT_SPEECH_CAPABILITY,
  flowmusic: {
    kind: 'music',
    supportsVoiceReference: false,
    musicControls: { title: true, lyrics: true, bpm: true, duration: true, autoGenerateLyrics: true },
  },
  'flowmusic-lyria-3.5': {
    kind: 'music',
    supportsVoiceReference: false,
    musicControls: {
      title: true, lyrics: true, bpm: true, duration: true, autoGenerateLyrics: false, allowDisableLegacyAutoLyrics: true,
    },
  },
  suno: SUNO_CAPABILITY,
  'suno-v6': SUNO_CAPABILITY,
  'suno-v6-wild': SUNO_CAPABILITY,
  'suno-v6-mini': SUNO_CAPABILITY,
};

/** 结构化音频能力表（含音色列表 / 是否支持音色参考），供参数面板与生成入口消费。 */
export function getAudioCapabilityDetail(model: string): AudioModelCapability | undefined {
  if (/^runninghub(?:-model)?\//.test(model)) {
    const definition = getRunningHubModel(model);
    if (!definition?.audioPurpose) return undefined;
    return { kind: definition.audioPurpose, supportsVoiceReference: definition.parameters.some((field) => field.binding === 'audio'),
      voices: definition.parameters.find((field) => ['voice', 'voice_id', 'speaker'].includes(field.name))?.schema.enum?.map(String) };
  }
  return AUDIO_CAPABILITIES[normalizeImageModelId(model)];
}

export function getAudioCapability(model: string): AudioCapabilityKind | undefined {
  return getAudioCapabilityDetail(model)?.kind;
}
