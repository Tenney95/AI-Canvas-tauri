/**
 * 声明 APIMart Seedance 视频模型能力表，并将通用生成参数映射为各模型请求字段。
 */
import { isRemoteMediaUrl } from '../../utils/mediaUrl';
import type { VideoGenerationOperation, VideoModelCapability } from '../../types/aiTypes';
import { mapVideoParameters } from './videoParameterMappings';
import type { ProviderModelSelection } from '../../types';
import {
  createSeedanceQuickAdaptTemplate,
  type SeedanceModelVariant,
} from './seedanceModelCapabilities';

export type ApimartSeedanceRatioField = 'aspect_ratio' | 'size';
export type ApimartSeedanceAudioField = 'audio' | 'generate_audio';

export interface ApimartSeedanceCapability {
  modelId: string;
  resolutions: readonly string[];
  defaultResolution: string;
  ratios: readonly string[];
  defaultRatio: string;
  ratioField: ApimartSeedanceRatioField;
  /** 只允许这几个时长（秒）；为空表示 min~max 连续可选 */
  durations?: number[];
  minDuration: number;
  maxDuration: number;
  defaultDuration?: number;
  automaticDurationValue?: number;
  audioField?: ApimartSeedanceAudioField;
  defaultAudio?: boolean;
  allowsAudioOnly?: boolean;
  operations: readonly VideoGenerationOperation[];
  maxImageReferences: number;
  maxVideoReferences?: number;
  maxAudioReferences?: number;
  /** MiniMax-H3 等模型用独立的首/尾帧字段（而非 image_urls 顺序推断）。 */
  frameFields?: {
    first: string;
    last: string;
  };
  /** 支持 AIGC 水印字段（watermark/aigc_watermark）。 */
  watermarkField?: 'watermark' | 'aigc_watermark';
  defaultWatermark?: boolean;
  /** 按角色收集图片，再映射到该模型使用的数组格式。 */
  imageWithRoles?: boolean;
  /** Omni 使用独立的参考素材与时长合同，不套用 Seedance 首尾帧互斥规则。 */
  omniVariant?: 'flash' | 'ext' | 'preview' | 'flash-1.2' | 'ext-1.2';
  durationMode?: 'automatic' | 'without-video';
  requestVariant?: 'flux3' | 'flux31' | 'happyhorse' | 'wan3' | 'kling-v3' | 'kling-turbo' | 'pixverse' | 'grok'
    | 'h3' | 'magi' | 'happywan' | 'seedance-flash' | 'zoe' | 'kling-v4' | 'kling-v4.5';
  inputConstraints?: VideoModelCapability['inputConstraints'];
  inputModeCapabilities?: VideoModelCapability['inputModeCapabilities'];
  operationCapabilities?: VideoModelCapability['operationCapabilities'];
}

export const APIMART_OMNI_MODELS: readonly ProviderModelSelection[] = [
  { id: 'gemini-omni-1.1-flash', name: 'Gemini Omni 1.1 Flash', category: 'video', provider: 'apimart',
    description: '最高 4K，时长自动；最多 10 张图片，支持首尾帧和单视频编辑' },
  { id: 'gemini-omni-1.1-flash-ext', name: 'Gemini Omni 1.1 Flash Ext', category: 'video', provider: 'apimart',
    description: '最高 4K，4/6/8/10 秒；1 或 3 张参考图，单视频参考时由模型决定时长' },
  { id: 'gemini-omni-flash-preview', name: 'Gemini Omni Flash Preview', category: 'video', provider: 'apimart',
    description: '720p，时长自动；最多 16 张参考图和 1 个参考视频' },
];

const OMNI_12_FLASH_ID = 'gemini-omni-1.2-flash';
const OMNI_12_EXT_ID = 'gemini-omni-1.2-flash-ext';

export const APIMART_OMNI_12_MODELS: readonly ProviderModelSelection[] = [
  { id: OMNI_12_FLASH_ID, name: 'Gemini Omni 1.2 Flash', category: 'video', provider: 'apimart',
    description: '3–15 秒，最高 4K，支持首尾帧、最多 10 张图片和单视频编辑' },
  { id: OMNI_12_EXT_ID, name: 'Gemini Omni 1.2 Flash Ext', category: 'video', provider: 'apimart',
    description: '3–15 秒，最高 4K，支持首尾帧、最多 10 张参考图和单视频编辑' },
];

export function isLegacyApimartOmni(model: string): boolean {
  return model.replace(/^apimart\//i, '').toLowerCase() === 'omni-flash-ext';
}

/** 仅替换已选择的旧条目；保留其它模型和用户有意关闭的新模型。 */
export function replaceLegacyApimartOmni(
  models: ProviderModelSelection[] | undefined,
): ProviderModelSelection[] | undefined {
  const legacy = models?.find((model) => isLegacyApimartOmni(model.id));
  if (!models || !legacy) return models;
  const retained = models.filter((model) => !isLegacyApimartOmni(model.id));
  return [...retained, ...APIMART_OMNI_MODELS
    .filter((model) => !retained.some((item) => item.id.replace(/^apimart\//i, '') === model.id))
    .map((model) => ({ ...model, provider: legacy.provider }))];
}

export interface ApimartSeedanceRequestParams {
  resolution?: string;
  ratio?: string;
  duration?: number;
  generateAudio?: boolean;
  imageUrls?: string[];
  videoUrls?: string[];
  audioUrls?: string[];
  operation?: VideoGenerationOperation;
  /** MiniMax-H3 首帧图 URL（写入 first_frame_image）。 */
  firstFrameUrl?: string;
  /** MiniMax-H3 尾帧图 URL（写入 last_frame_image）。 */
  lastFrameUrl?: string;
  /** MiniMax-H3 是否添加 AIGC 水印。 */
  watermark?: boolean;
  /** Seedance 2.0/2.5 带角色的图片（写入 image_with_roles）：首帧 / 尾帧 / 参考图。 */
  imageWithRoles?: Array<{ url: string; role: 'first_frame' | 'last_frame' | 'reference_image' }>;
}

const COMMON_RATIOS = ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9', 'adaptive'] as const;
const SD_1_RESOLUTIONS = ['480p', '720p', '1080p'] as const;
// MiniMax-H3 分辨率（2K / 768P），宽高比不支持 adaptive，仅具体比例
const H3_RESOLUTIONS = ['2K', '768P'] as const;
const H3_RATIOS = ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'] as const;

function createApimartSeedance10ProCapability(modelId: string): ApimartSeedanceCapability {
  return {
    modelId,
    resolutions: SD_1_RESOLUTIONS,
    defaultResolution: '1080p',
    ratios: COMMON_RATIOS,
    defaultRatio: '16:9',
    ratioField: 'aspect_ratio',
    minDuration: 2,
    maxDuration: 12,
    defaultDuration: 5,
    operations: ['text-to-video', 'image-to-video'],
    maxImageReferences: 9,
  };
}

function createApimartMiniMaxH3Capability(modelId: string): ApimartSeedanceCapability {
  return {
    modelId,
    resolutions: H3_RESOLUTIONS,
    defaultResolution: '2K',
    ratios: H3_RATIOS,
    defaultRatio: '16:9',
    ratioField: 'aspect_ratio',
    minDuration: 4,
    maxDuration: 15,
    defaultDuration: 5,
    operations: ['text-to-video', 'image-to-video', 'video-to-video'],
    maxImageReferences: 9,
    maxVideoReferences: 3,
    maxAudioReferences: 3,
    frameFields: { first: 'first_frame_image', last: 'last_frame_image' },
    watermarkField: 'watermark',
    defaultWatermark: false,
  };
}

function createApimartSeedance2Capability(
  variant: SeedanceModelVariant,
  modelId: string,
): ApimartSeedanceCapability {
  const capability = createSeedanceQuickAdaptTemplate(variant, 'apimart').capability;
  return {
    modelId,
    resolutions: capability.resolutions ?? [],
    defaultResolution: capability.defaultResolution ?? capability.resolutions?.[0] ?? '720p',
    ratios: capability.ratios ?? [],
    defaultRatio: capability.defaultRatio ?? capability.ratios?.[0] ?? '16:9',
    ratioField: 'size',
    ...(capability.durations?.length ? { durations: capability.durations } : {}),
    minDuration: capability.minDuration ?? 4,
    maxDuration: capability.maxDuration ?? 15,
    ...(capability.defaultDuration === undefined ? {} : { defaultDuration: capability.defaultDuration }),
    ...(capability.automaticDurationValue === undefined
      ? {}
      : { automaticDurationValue: capability.automaticDurationValue }),
    audioField: capability.supportsAudio ? 'generate_audio' : undefined,
    defaultAudio: capability.supportsAudio,
    allowsAudioOnly: capability.supportsStandaloneAudio,
    operations: capability.operations ?? [],
    maxImageReferences: capability.maxImageReferences ?? 0,
    maxVideoReferences: capability.maxVideoReferences,
    maxAudioReferences: capability.maxAudioReferences,
    imageWithRoles: true,
    ...(variant === '2.5' ? { watermarkField: 'watermark' as const, defaultWatermark: false } : {}),
    inputConstraints: capability.inputConstraints,
    inputModeCapabilities: capability.inputModeCapabilities,
    operationCapabilities: capability.operationCapabilities,
  };
}

const OMNI_CAPABILITY: ApimartSeedanceCapability = {
  modelId: 'gemini-omni-1.1-flash',
  resolutions: ['360p', '720p', '1080p', '4k'], defaultResolution: '720p',
  ratios: ['16:9', '9:16'], defaultRatio: '16:9', ratioField: 'aspect_ratio',
  minDuration: 3, maxDuration: 10, defaultDuration: 6,
  operations: ['text-to-video', 'image-to-video', 'video-to-video'],
  maxImageReferences: 10, maxVideoReferences: 1, maxAudioReferences: 0,
  frameFields: { first: 'first_frame_image', last: 'last_frame_image' },
  omniVariant: 'flash', durationMode: 'automatic',
  inputConstraints: { referenceVideo: { durationSeconds: { max: 10 } } },
};

const OMNI_12_CAPABILITY: ApimartSeedanceCapability = {
  ...OMNI_CAPABILITY, modelId: OMNI_12_FLASH_ID, omniVariant: 'flash-1.2',
  maxDuration: 15, defaultDuration: 10, durationMode: undefined,
  inputConstraints: { referenceVideo: { durationSeconds: { max: 15 } } },
};

const NEW_VIDEO_BASE: ApimartSeedanceCapability = {
  modelId: '', resolutions: ['720p', '1080p'], defaultResolution: '720p',
  ratios: ['16:9', '9:16', '1:1', '4:3', '3:4'], defaultRatio: '16:9', ratioField: 'aspect_ratio',
  minDuration: 3, maxDuration: 15, defaultDuration: 5,
  operations: ['text-to-video', 'image-to-video'], maxImageReferences: 9,
};
const KLING_V3_MODES: Record<string, string> = { '720p': 'std', '1080p': 'pro', '4k': '4k' };
const H3_REFERENCE_CONSTRAINTS = {
  promptMinCharacters: 1,
  referenceVideo: { durationSeconds: { min: 2, max: 15 }, totalDurationSeconds: { max: 15 } },
  referenceAudio: { durationSeconds: { min: 2, max: 15 }, totalDurationSeconds: { max: 15 } },
};
const NEW_VIDEO_CAPABILITIES: Record<string, ApimartSeedanceCapability> = {
  // https://docs.apimart.ai/en/api-reference/videos/kling-v4.5-preview/generation
  'kling-v4.5-preview': {
    ...NEW_VIDEO_BASE, modelId: 'kling-v4.5-preview', requestVariant: 'kling-v4.5',
    resolutions: ['480p', '1080p'], defaultResolution: '1080p', ratios: H3_RATIOS,
    maxDuration: 45, maxImageReferences: 2, imageWithRoles: true,
    inputConstraints: { promptMinCharacters: 1 }, inputModeCapabilities: { keyframe: { ratioFromFirstFrame: true } },
  },
  // https://docs.apimart.ai/en/api-reference/videos/flux-3.1-video/generation
  'flux-3.1-video': {
    ...NEW_VIDEO_BASE, modelId: 'flux-3.1-video', requestVariant: 'flux31',
    resolutions: ['hd', 'fhd', 'qhd', 'uhd'], defaultResolution: 'hd',
    ratios: ['auto', '21:9', '2:1', '16:9', '4:3', '1:1', '3:4', '9:16', '9:21'], defaultRatio: 'auto',
    minDuration: 5, maxDuration: 20, maxImageReferences: 8, maxVideoReferences: 8, maxAudioReferences: 8,
    operations: ['text-to-video', 'image-to-video', 'video-to-video'], allowsAudioOnly: true,
    imageWithRoles: true, inputConstraints: { promptMinCharacters: 1 },
  },
  // https://apimart.ai/model/kling-4-0 and https://apimart.ai/model/kling-4-0-flash
  ...Object.fromEntries(['kling-v4', 'kling-v4-flash'].map((modelId) => {
    const flash = modelId.endsWith('-flash');
    return [modelId, {
      ...NEW_VIDEO_BASE, modelId, requestVariant: 'kling-v4',
      resolutions: flash ? ['720p'] : ['720p', '1080p'], defaultResolution: '720p',
      ratios: ['16:9', '9:16', '1:1', '21:9', 'auto'], defaultRatio: '16:9',
      minDuration: 3, maxDuration: flash ? 20 : 30,
      operations: ['text-to-video', 'image-to-video', 'video-to-video'], imageWithRoles: true,
      inputModeCapabilities: { keyframe: { ratioFromFirstFrame: true },
        text: { ratios: ['16:9', '9:16', '1:1', '21:9'] } },
      maxImageReferences: 10, maxVideoReferences: 5, maxAudioReferences: 0,
      inputConstraints: { referenceVideo: { durationSeconds: { min: 3, max: flash ? 20 : 30 },
        totalDurationSeconds: { max: flash ? 20 : 30 } } },
    } satisfies ApimartSeedanceCapability];
  })),
  // https://apimart.ai/model/apimart-zoe — 仅普通生成；草稿、转正式与编辑不复用此合同。
  'apimart-zoe': {
    ...NEW_VIDEO_BASE, modelId: 'apimart-zoe', requestVariant: 'zoe',
    resolutions: ['480p', '720p', '1080p', '2k', '4k'], defaultResolution: '720p',
    ratios: COMMON_RATIOS, defaultRatio: '16:9', minDuration: 4, maxDuration: 30, automaticDurationValue: -1,
    operations: ['text-to-video', 'image-to-video', 'video-to-video'],
    imageWithRoles: true, audioField: 'audio', allowsAudioOnly: false,
    maxImageReferences: 30, maxVideoReferences: 10, maxAudioReferences: 10,
    inputConstraints: { promptMinCharacters: 1,
      referenceVideo: { width: { min: 300, max: 6000 }, durationSeconds: { min: 1.8, max: 15.2 } },
      referenceAudio: { durationSeconds: { min: 1.8, max: 15.2 }, totalDurationSeconds: { max: 30.2 } },
    },
  },
  'minimax-h3-lite': {
    ...createApimartMiniMaxH3Capability('MiniMax-H3-Lite'), requestVariant: 'h3',
    resolutions: ['480P', '768P'], defaultResolution: '768P',
    inputConstraints: H3_REFERENCE_CONSTRAINTS, inputModeCapabilities: { keyframe: { ratioFromFirstFrame: true } },
  },
  'minimax-h3-max': {
    ...createApimartMiniMaxH3Capability('MiniMax-H3-Max'), requestVariant: 'h3',
    resolutions: ['480P', '768P', '1080P'], defaultResolution: '768P', minDuration: 5,
    inputConstraints: H3_REFERENCE_CONSTRAINTS, inputModeCapabilities: { keyframe: { ratioFromFirstFrame: true } },
  },
  'magi-2': {
    ...NEW_VIDEO_BASE, modelId: 'magi-2', requestVariant: 'magi',
    resolutions: ['1080p'], defaultResolution: '1080p', ratios: H3_RATIOS,
    minDuration: 4, maxDuration: 30, operations: ['text-to-video', 'image-to-video', 'video-to-video'],
    imageWithRoles: true, audioField: 'generate_audio', defaultAudio: true, allowsAudioOnly: true,
    maxImageReferences: 10, maxVideoReferences: 5, maxAudioReferences: 5,
    inputModeCapabilities: { keyframe: { ratioFromFirstFrame: true } },
    inputConstraints: {
      promptMinCharacters: 1,
      referenceVideo: { durationSeconds: { min: 2, max: 30 }, totalDurationSeconds: { max: 30 } },
      referenceAudio: { durationSeconds: { min: 2, max: 30 }, totalDurationSeconds: { max: 30 } },
    },
  },
  // https://docs.apimart.ai/en/api-reference/videos/seedance-2-6/generation
  ...Object.fromEntries(['seedance-2-5-flash', 'seedance-2-6'].map((modelId) => {
    const is26 = modelId === 'seedance-2-6';
    return [modelId, {
      ...NEW_VIDEO_BASE, modelId, requestVariant: 'seedance-flash',
      resolutions: is26 ? ['720p', '1080p', '4k'] : ['480p', '720p'],
      ratios: COMMON_RATIOS, defaultRatio: 'adaptive', ratioField: 'size',
      minDuration: 4, maxDuration: 30, automaticDurationValue: -1,
      operations: ['text-to-video', 'image-to-video', 'video-to-video'],
      imageWithRoles: true, audioField: 'generate_audio', defaultAudio: true, allowsAudioOnly: true,
      maxImageReferences: is26 ? 30 : 10, maxVideoReferences: is26 ? 10 : 5, maxAudioReferences: is26 ? 10 : 5,
      inputModeCapabilities: { keyframe: { ratios: ['adaptive'], defaultRatio: 'adaptive' } },
      inputConstraints: {
        promptMinCharacters: 1,
        referenceVideo: { durationSeconds: { min: 2, max: 30 }, totalDurationSeconds: { max: 30 },
          ...(is26 ? { width: { min: 300, max: 6000 } } : {}) },
        referenceAudio: { durationSeconds: { min: 2, max: 30 }, totalDurationSeconds: { max: 30 } },
      },
    } satisfies ApimartSeedanceCapability];
  })),
  ...Object.fromEntries(['happywan', 'happywan-prime'].map((modelId) => [modelId, {
    ...NEW_VIDEO_BASE, modelId, requestVariant: 'happywan' as const,
    resolutions: ['480P', '720P', '1080P'], defaultResolution: '1080P',
    ratios: COMMON_RATIOS, defaultRatio: 'adaptive', minDuration: 2, maxDuration: 45, automaticDurationValue: -1,
    operations: ['text-to-video', 'image-to-video', 'video-to-video'] as const,
    imageWithRoles: true, audioField: 'audio' as const, defaultAudio: true, allowsAudioOnly: true,
    maxImageReferences: 50, maxVideoReferences: 10, maxAudioReferences: 10,
    inputConstraints: {
      referenceVideo: { durationSeconds: { min: 2, max: 45 }, totalDurationSeconds: { max: 45 } },
      referenceAudio: { durationSeconds: { min: 2, max: 45 }, totalDurationSeconds: { max: 45 } },
    },
  }])),
  'flux-3-video': {
    ...NEW_VIDEO_BASE, modelId: 'flux-3-video', requestVariant: 'flux3',
    resolutions: ['hd', 'fhd'], defaultResolution: 'hd',
    ratios: ['auto', '21:9', '2:1', '16:9', '4:3', '1:1', '3:4', '9:16'],
    defaultRatio: 'auto', minDuration: 5, maxDuration: 20, maxImageReferences: 10, maxVideoReferences: 1,
    operations: ['text-to-video', 'image-to-video', 'video-to-video'], audioField: 'audio', defaultAudio: true,
  },
  ...Object.fromEntries(['happyhorse-1.0', 'happyhorse-1.1'].map((modelId) => [modelId, {
    ...NEW_VIDEO_BASE, modelId, requestVariant: 'happyhorse' as const,
    resolutions: ['720P', '1080P'], defaultResolution: '720P',
    frameFields: { first: 'first_frame_image', last: 'last_frame_image' },
    ...(modelId === 'happyhorse-1.0' ? {
      operations: ['text-to-video', 'image-to-video', 'video-to-video'] as const, maxVideoReferences: 1,
      inputConstraints: { referenceVideo: { durationSeconds: { min: 3, max: 60 } } },
    } : {}),
  }])),
  ...Object.fromEntries(['wan3.0-video', 'wan3.0-video-prime'].map((modelId) => [modelId, {
    ...NEW_VIDEO_BASE, modelId, requestVariant: 'wan3' as const,
    resolutions: ['480P', '720P', '1080P'], defaultResolution: '720P',
    ratios: ['adaptive', ...NEW_VIDEO_BASE.ratios], defaultRatio: 'adaptive', ratioField: 'size' as const,
    minDuration: 2, maxDuration: 30, automaticDurationValue: -1,
    operations: ['text-to-video', 'image-to-video', 'video-to-video'] as const,
    maxImageReferences: 10, maxVideoReferences: 5, maxAudioReferences: 5,
    imageWithRoles: true, audioField: 'audio' as const, defaultAudio: true,
    allowsAudioOnly: true,
    inputConstraints: {
      referenceVideo: { durationSeconds: { min: 1, max: 15 }, totalDurationSeconds: { max: 15 } },
      referenceAudio: { durationSeconds: { min: 1, max: 15 }, totalDurationSeconds: { max: 15 } },
    },
  }])),
  'kling-v3': {
    ...NEW_VIDEO_BASE, modelId: 'kling-v3', requestVariant: 'kling-v3',
    resolutions: Object.keys(KLING_V3_MODES), ratios: ['16:9', '9:16', '1:1'], maxImageReferences: 2,
    imageWithRoles: true, audioField: 'audio', defaultAudio: false,
  },
  'kling-3.0-turbo': {
    ...NEW_VIDEO_BASE, modelId: 'kling-3.0-turbo', requestVariant: 'kling-turbo',
    ratios: ['16:9', '9:16', '1:1'], maxImageReferences: 1,
    frameFields: { first: 'first_frame_image', last: 'last_frame_image' },
  },
  'pixverse-v6': {
    ...NEW_VIDEO_BASE, modelId: 'pixverse-v6', requestVariant: 'pixverse',
    resolutions: ['360p', '540p', '720p', '1080p'], defaultResolution: '540p',
    ratios: ['16:9', '4:3', '1:1', '3:4', '9:16', '2:3', '3:2', '21:9'], ratioField: 'size',
    minDuration: 1, maxImageReferences: 7, audioField: 'audio', defaultAudio: false,
    frameFields: { first: 'first_frame_image', last: 'last_frame_image' },
  },
  'grok-imagine-1.5-video-ext': {
    ...NEW_VIDEO_BASE, modelId: 'grok-imagine-1.5-video-ext', requestVariant: 'grok',
    resolutions: ['480p', '720p'], defaultResolution: '480p',
    ratios: ['16:9', '9:16', '1:1', '3:2', '2:3'], ratioField: 'size',
    minDuration: 6, defaultDuration: 6, maxImageReferences: 7,
  },
};

export const APIMART_VIDEO_CATALOG_ADDITIONS: readonly ProviderModelSelection[] = [
  ['seedance-2-6', 'Seedance 2.6', '720p/1080p/4K，4–30 秒或自动时长，支持首尾帧与多模态参考'],
  ['kling-v4.5-preview', 'Kling 4.5 Preview', '480p/1080p，3–45 秒，支持首尾帧，输出带音频'],
  ['flux-3.1-video', 'FLUX 3.1 Video', '最高 4K，5–20 秒，支持首帧或合计最多 8 项参考'],
  ['MiniMax-H3-Lite', 'MiniMax H3 Lite', '480P/768P，4–15 秒，支持首尾帧与多模态参考'],
  ['MiniMax-H3-Max', 'MiniMax H3 Max', '480P/768P/1080P，5–15 秒，支持首尾帧与多模态参考'],
  ['magi-2', 'MAGI-2', '1080p，4–30 秒，支持首尾帧与图片、视频和音频参考'],
  ['apimart-zoe', 'APIMart Zoe', '最高 4K，4–30 秒，支持首尾帧和多模态参考'],
  ['kling-v4', 'Kling 4.0', '720p/1080p，3–30 秒，支持首尾帧及图片、视频参考'],
  ['kling-v4-flash', 'Kling 4.0 Flash', '720p，3–20 秒，支持首帧及图片、视频参考'],
  ['seedance-2-5-flash', 'Seedance 2.5 Flash', '480p/720p，4–30 秒或自动时长，支持首尾帧与多模态参考'],
  ['happywan', 'HappyWan Standard', '480P/720P/1080P，2–45 秒，支持首尾帧与多模态参考'],
  ['happywan-prime', 'HappyWan Prime', '480P/720P/1080P，2–45 秒，支持首尾帧与多模态参考'],
].map(([id, name, description]): ProviderModelSelection => ({ id, name, description, category: 'video', provider: 'apimart' }));

export const APIMART_UPDATED_VIDEO_MODELS: readonly ProviderModelSelection[] = [
  ['flux-3-video', 'FLUX 3 Video', '5–20 秒，支持图片关键帧、视频续写和同步音频'],
  ['happyhorse-1.0', 'HappyHorse 1.0', '3–15 秒，支持参考图与视频编辑'],
  ['happyhorse-1.1', 'HappyHorse 1.1', '3–15 秒，支持首帧和多图参考'],
  ['wan3.0-video', 'Wan 3.0 Video', '2–30 秒或自动时长，支持图像、视频和音频参考'],
  ['wan3.0-video-prime', 'Wan 3.0 Video Prime', '全能参考视频，支持首尾帧与音频'],
  ['kling-3.0-turbo', 'Kling 3.0 Turbo', '3–15 秒，720p/1080p，支持显式首帧'],
  ['pixverse-v6', 'Pixverse V6', '1–15 秒，支持多图参考和首尾帧过渡'],
  ['grok-imagine-1.5-video-ext', 'Grok Imagine 1.5 Video', '6–15 秒，最多 7 张参考图'],
].map(([id, name, description]): ProviderModelSelection => ({ id, name, description, category: 'video', provider: 'apimart' }))
  .concat(APIMART_OMNI_12_MODELS, APIMART_VIDEO_CATALOG_ADDITIONS);

const APIMART_SEEDANCE_CAPABILITIES: Record<string, ApimartSeedanceCapability> = {
  ...NEW_VIDEO_CAPABILITIES,
  'seedance-2.0': createApimartSeedance2Capability('2.0-standard', 'seedance-2.0'),
  'seedance-2.0-fast': createApimartSeedance2Capability('2.0-fast', 'seedance-2.0-fast'),
  'seedance-2.0-mini': createApimartSeedance2Capability('2.0-mini', 'seedance-2.0-mini'),
  'seedance-2.5': createApimartSeedance2Capability('2.5', 'seedance-2.5'),
  'gemini-omni-1.1-flash': OMNI_CAPABILITY,
  'gemini-omni-1.1-flash-ext': {
    ...OMNI_CAPABILITY, modelId: 'gemini-omni-1.1-flash-ext',
    omniVariant: 'ext', durationMode: 'without-video',
    inputConstraints: undefined,
    minDuration: 4, durations: [4, 6, 8, 10], maxImageReferences: 3,
  },
  'gemini-omni-flash-preview': {
    ...OMNI_CAPABILITY, modelId: 'gemini-omni-flash-preview',
    omniVariant: 'preview', resolutions: ['720p'], maxImageReferences: 16,
    inputConstraints: { referenceVideo: { durationSeconds: { min: 1, max: 24 } } },
  },
  [OMNI_12_FLASH_ID]: OMNI_12_CAPABILITY,
  [OMNI_12_EXT_ID]: { ...OMNI_12_CAPABILITY, modelId: OMNI_12_EXT_ID, omniVariant: 'ext-1.2' },
  'doubao-seedance-1-0-pro-fast': createApimartSeedance10ProCapability('doubao-seedance-1-0-pro-fast'),
  'doubao-seedance-1-0-pro-quality': createApimartSeedance10ProCapability('doubao-seedance-1-0-pro-quality'),
  'doubao-seedance-1-5-pro': {
    modelId: 'doubao-seedance-1-5-pro',
    resolutions: SD_1_RESOLUTIONS,
    defaultResolution: '720p',
    ratios: COMMON_RATIOS,
    defaultRatio: '16:9',
    ratioField: 'aspect_ratio',
    minDuration: 4,
    maxDuration: 12,
    defaultDuration: 5,
    audioField: 'audio',
    defaultAudio: true,
    operations: ['text-to-video', 'image-to-video'],
    maxImageReferences: 9,
  },
  'doubao-seedance-2.0': createApimartSeedance2Capability('2.0-standard', 'doubao-seedance-2.0'),
  'doubao-seedance-2.0-fast': createApimartSeedance2Capability('2.0-fast', 'doubao-seedance-2.0-fast'),
  'doubao-seedance-2.0-mini': createApimartSeedance2Capability('2.0-mini', 'doubao-seedance-2.0-mini'),
  'doubao-seedance-2.5': createApimartSeedance2Capability('2.5', 'doubao-seedance-2.5'),
  'minimax-h3': createApimartMiniMaxH3Capability('MiniMax-H3'),
  'minimax-h3-context-ir': createApimartMiniMaxH3Capability('MiniMax-H3-Context-IR'),
  'minimax-h3-regeneration': createApimartMiniMaxH3Capability('MiniMax-H3-Regeneration'),
};

function normalizeModelId(model: string): string {
  if (isLegacyApimartOmni(model)) return 'gemini-omni-1.1-flash-ext';
  const stripped = model.startsWith('apimart/') ? model.slice('apimart/'.length) : model;
  // 能力表 key 统一小写，模型 ID（如 MiniMax-H3）大小写不敏感地查找
  return stripped.toLowerCase();
}

export function getApimartSeedanceCapability(
  model?: string,
): ApimartSeedanceCapability | undefined {
  return model ? APIMART_SEEDANCE_CAPABILITIES[normalizeModelId(model)] : undefined;
}

export function isApimartSeedanceModel(model?: string): boolean {
  return Boolean(getApimartSeedanceCapability(model));
}

export function buildApimartSeedanceRequest(
  model: string,
  prompt: string,
  params: ApimartSeedanceRequestParams,
): Record<string, unknown> | null {
  const capability = getApimartSeedanceCapability(model);
  if (!capability) return null;
  if (capability.omniVariant) return buildOmniRequest(capability, prompt, params);
  if (capability.requestVariant) return buildUpdatedVideoRequest(capability, prompt, params);

  const imageUrls = (params.imageUrls ?? []).filter(Boolean);
  const videoUrls = (params.videoUrls ?? []).filter(Boolean);
  const audioUrls = (params.audioUrls ?? []).filter(Boolean);
  const frameFields = capability.frameFields;
  const hasFrame = frameFields
    ? Boolean(params.firstFrameUrl?.trim() || params.lastFrameUrl?.trim())
    : false;
  // image_with_roles 携带的带角色图片（Seedance 2.0/2.5）
  const imageWithRoles = (params.imageWithRoles ?? [])
    .filter((item) => item.url?.trim()
      && (item.role === 'first_frame' || item.role === 'last_frame' || item.role === 'reference_image'));
  const hasFrameRoles = imageWithRoles.some((item) => item.role === 'first_frame' || item.role === 'last_frame');
  const hasImageWithRoles = imageWithRoles.length > 0;
  // 首/尾帧（frameFields 独立字段 或 image_with_roles 首/尾帧）与 image_urls / 视频 / 音频严格互斥，混用会返回 400。
  // 注意：image_with_roles 中的 reference_image 属于「带角色的参考图」，本身可与首/尾帧共存，
  // 但不得与 image_urls（无角色参考图）混用。
  if ((hasFrame || hasFrameRoles) && (imageUrls.length > 0 || videoUrls.length > 0 || audioUrls.length > 0)) {
    throw new Error(`APIMart ${model} 首尾帧与参考素材不能同时使用`);
  }
  if (hasImageWithRoles && imageUrls.length > 0) {
    throw new Error(`APIMart ${model} image_with_roles 与 image_urls 不能同时使用`);
  }
  const operation = params.operation
    ?? (videoUrls.length > 0
      ? 'video-to-video'
      : imageUrls.length > 0 || hasFrame || hasFrameRoles || hasImageWithRoles ? 'image-to-video' : 'text-to-video');
  if (!capability.operations.includes(operation)) {
    throw new Error(`APIMart ${model} 不支持 ${operation}`);
  }
  // 参考图上限对 image_urls 与 image_with_roles 一并生效（后者也是参考图，只是带角色）
  if (imageUrls.length + imageWithRoles.length > capability.maxImageReferences) {
    throw new Error(`APIMart ${model} 最多支持 ${capability.maxImageReferences} 张参考图`);
  }
  if (videoUrls.length > (capability.maxVideoReferences ?? 0)) {
    throw new Error(capability.maxVideoReferences
      ? `APIMart ${model} 最多支持 ${capability.maxVideoReferences} 个参考视频`
      : `APIMart ${model} 不支持参考视频`);
  }
  if (audioUrls.length > (capability.maxAudioReferences ?? 0)) {
    throw new Error(capability.maxAudioReferences
      ? `APIMart ${model} 最多支持 ${capability.maxAudioReferences} 个参考音频`
      : `APIMart ${model} 不支持参考音频`);
  }
  // MiniMax-H3：音频不能单独使用，必须搭配参考图或参考视频
  // （Seedance 2.5 支持纯音频参考，仅 H3 系列保留此限制）
  if (frameFields
    && audioUrls.length > 0
    && imageUrls.length === 0
    && videoUrls.length === 0
    && !hasFrame) {
    throw new Error(`APIMart ${model} 参考音频不能单独使用，请搭配参考图或参考视频`);
  }

  const resolution = params.resolution && capability.resolutions.includes(params.resolution)
    ? params.resolution
    : capability.defaultResolution;
  const ratio = params.ratio && capability.ratios.includes(params.ratio)
    ? params.ratio
    : capability.defaultRatio;
  // 首/尾帧任务：APIMart 规定 size 仅 adaptive（提交阶段同步校验），强制覆盖，忽略用户所选比例。
  const effectiveRatio = hasFrameRoles && ratio !== 'adaptive' ? 'adaptive' : ratio;
  const requestedDuration = Number.isFinite(params.duration)
    ? Math.round(params.duration as number)
    : capability.defaultDuration ?? capability.automaticDurationValue ?? capability.minDuration;
  const duration = requestedDuration === capability.automaticDurationValue
    ? requestedDuration
    : Math.min(capability.maxDuration, Math.max(capability.minDuration, requestedDuration));

  const body = mapVideoParameters('apimart', capability.modelId, {
    model: capability.modelId,
    prompt,
    resolution,
    aspectRatio: effectiveRatio,
    duration,
  });
  if (capability.ratioField !== 'aspect_ratio') {
    delete body.aspect_ratio;
    body[capability.ratioField] = effectiveRatio;
  }
  if (frameFields) {
    if (params.firstFrameUrl?.trim()) body[frameFields.first] = params.firstFrameUrl.trim();
    if (params.lastFrameUrl?.trim()) body[frameFields.last] = params.lastFrameUrl.trim();
    // MiniMax-H3 参考图（role=reference）仍走 image_urls，与首尾帧互斥已在上方校验
    if (imageUrls.length > 0) body.image_urls = imageUrls;
  } else if (hasImageWithRoles) {
    // Seedance 2.0/2.5：带角色图片走 image_with_roles（与 image_urls 互斥，此时不写 image_urls）
    body.image_with_roles = imageWithRoles.map(({ url, role }) => ({ url: url.trim(), role }));
  } else {
    if (imageUrls.length > 0) body.image_urls = imageUrls;
  }
  if (videoUrls.length > 0) body.video_urls = videoUrls;
  if (audioUrls.length > 0) body.audio_urls = audioUrls;
  if (capability.audioField) {
    body[capability.audioField] = params.generateAudio ?? capability.defaultAudio ?? false;
  }
  if (capability.watermarkField) {
    body[capability.watermarkField] = params.watermark ?? capability.defaultWatermark ?? false;
  }
  return body;
}

function buildUpdatedVideoRequest(
  capability: ApimartSeedanceCapability,
  prompt: string,
  params: ApimartSeedanceRequestParams,
): Record<string, unknown> {
  const variant = capability.requestVariant;
  const roles = params.imageWithRoles ?? [];
  const images = [...(params.imageUrls ?? []), ...roles.filter((item) => item.role === 'reference_image').map((item) => item.url)].filter(Boolean);
  const videos = (params.videoUrls ?? []).filter(Boolean);
  const audios = (params.audioUrls ?? []).filter(Boolean);
  const firstRoles = roles.filter((item) => item.role === 'first_frame');
  const lastRoles = roles.filter((item) => item.role === 'last_frame');
  if (firstRoles.length + Number(Boolean(params.firstFrameUrl)) > 1
    || lastRoles.length + Number(Boolean(params.lastFrameUrl)) > 1) throw new Error('每种首尾帧角色只能选择 1 张图片');
  const first = params.firstFrameUrl?.trim() || firstRoles[0]?.url.trim();
  const last = params.lastFrameUrl?.trim() || lastRoles[0]?.url.trim();
  const hasFrames = Boolean(first || last);
  if (last && !first && variant !== 'happywan') throw new Error('尾帧必须同时提供首帧');
  if (hasFrames && !['happyhorse', 'wan3', 'kling-v3', 'kling-turbo', 'pixverse', 'h3', 'magi', 'happywan', 'seedance-flash', 'zoe', 'kling-v4', 'kling-v4.5', 'flux31'].includes(variant ?? '')) {
    throw new Error('该模型不支持显式首尾帧');
  }
  if (last && (variant === 'happyhorse' || variant === 'kling-turbo' || variant === 'flux31')) throw new Error('该模型仅支持首帧，不支持尾帧');
  if (last && capability.modelId === 'kling-v4-flash') throw new Error('Kling 4.0 Flash 仅支持首帧，不支持尾帧');
  if (hasFrames && (images.length || videos.length || audios.length)) throw new Error('首尾帧与参考素材不能同时使用');
  if (images.length > capability.maxImageReferences) throw new Error(`最多支持 ${capability.maxImageReferences} 张参考图`);
  if (videos.length > (capability.maxVideoReferences ?? 0)) throw new Error(`最多支持 ${capability.maxVideoReferences ?? 0} 个参考视频`);
  if (audios.length > (capability.maxAudioReferences ?? 0)) throw new Error(`最多支持 ${capability.maxAudioReferences ?? 0} 个参考音频`);
  if (params.operation && !capability.operations.includes(params.operation)) throw new Error(`该模型不支持 ${params.operation}`);
  const allUrls = [...images, ...videos, ...audios, ...(first ? [first] : []), ...(last ? [last] : [])];
  if (allUrls.some((url) => !isRemoteMediaUrl(url))) throw new Error('参考素材必须是可访问的 HTTP/HTTPS URL');
  if (variant === 'flux31' && allUrls.length > 8) throw new Error('FLUX 3.1 参考素材合计最多 8 项');
  const requiresPrompt = variant === 'kling-v3' || variant === 'pixverse' || variant === 'h3' || variant === 'magi' || variant === 'seedance-flash' || variant === 'zoe'
    || variant === 'flux31' || variant === 'kling-v4.5'
    || (variant === 'kling-v4' && !hasFrames)
    || (variant === 'happyhorse' && !first) || !allUrls.length;
  if (!prompt.trim() && requiresPrompt) throw new Error('提示词不能为空');
  const resolutionInput = params.resolution?.toLowerCase();
  const resolutionAlias = (variant === 'flux3' || variant === 'flux31') && resolutionInput
    ? ({ '720p': 'hd', '1080p': 'fhd', '1440p': 'qhd', '2k': 'qhd', '2160p': 'uhd', '4k': 'uhd' } as Record<string, string>)[resolutionInput] ?? resolutionInput
    : resolutionInput;
  const resolution = resolutionAlias
    ? capability.resolutions.find((item) => item.toLowerCase() === resolutionAlias)
    : capability.defaultResolution;
  if (!resolution) throw new Error(`分辨率仅支持 ${capability.resolutions.join(' / ')}`);
  const ratio = params.ratio ?? capability.defaultRatio;
  if (!capability.ratios.includes(ratio)) throw new Error(`比例仅支持 ${capability.ratios.join(' / ')}`);
  const duration = params.duration ?? capability.defaultDuration!;
  if (!Number.isInteger(duration) || duration !== capability.automaticDurationValue
    && (duration < capability.minDuration || duration > capability.maxDuration)) throw new Error('视频时长超出模型支持范围');
  const body: Record<string, unknown> = {
    model: capability.modelId, prompt, duration, [capability.ratioField]: ratio,
    ...(variant === 'kling-v3' ? { mode: KLING_V3_MODES[resolution] } : { resolution }),
  };
  if (capability.audioField) body[capability.audioField] = params.generateAudio ?? capability.defaultAudio;
  if (variant === 'flux31') {
    if (first) body.first_frame_image = first;
    if (images.length) body.image_urls = images;
    if (videos.length) body.video_urls = videos;
    if (audios.length) body.audio_urls = audios;
  } else if (variant === 'h3') {
    if (audios.length && !images.length && !videos.length) throw new Error('参考音频不能单独使用，请搭配参考图或参考视频');
    if (first) { body.first_frame_image = first; delete body.aspect_ratio; }
    if (last) body.last_frame_image = last;
    if (images.length) body.image_urls = images;
    if (videos.length) body.video_urls = videos;
    if (audios.length) body.audio_urls = audios;
    body.watermark = params.watermark ?? false;
  } else if (variant === 'magi' || variant === 'happywan' || variant === 'seedance-flash' || variant === 'zoe' || variant === 'kling-v4' || variant === 'kling-v4.5') {
    if (variant === 'zoe' && audios.length && !images.length && !videos.length) {
      throw new Error('参考音频不能单独使用，请搭配参考图或参考视频');
    }
    if (hasFrames) {
      body.image_with_roles = [
        ...(first ? [{ url: first, role: 'first_frame' }] : []),
        ...(last ? [{ url: last, role: 'last_frame' }] : []),
      ];
      if (variant === 'magi' || variant === 'kling-v4' || variant === 'kling-v4.5') delete body.aspect_ratio;
      if (variant === 'seedance-flash') body.size = 'adaptive';
    } else if (variant === 'kling-v4.5' && images.length) {
      body.image_urls = images;
      delete body.aspect_ratio;
    } else if (images.length || videos.length || audios.length) {
      body.omni_reference_task_type = 'reference';
      if (images.length) {
        body.image_urls = images;
        if (variant === 'happywan') body.generation_type = 'reference';
      }
      if (videos.length) body.video_urls = videos;
      if (audios.length) body.audio_urls = audios;
    } else if (variant === 'kling-v4' && ratio === 'auto') {
      delete body.aspect_ratio;
    }
  } else if (variant === 'wan3') {
    if (hasFrames) body.image_with_roles = [
      ...(first ? [{ url: first, role: 'first_frame' }] : []),
      ...(last ? [{ url: last, role: 'last_frame' }] : []),
    ];
    else if (images.length) { body.image_urls = images; body.generation_type = 'reference'; }
    if (videos.length) body.video_urls = videos;
    if (audios.length) body.audio_urls = audios;
  } else if (variant === 'happyhorse') {
    if (first) { body.first_frame_image = first; delete body.aspect_ratio; }
    if (images.length) body.image_urls = images;
    if (videos.length) {
      if (images.length > 5) throw new Error('HappyHorse 视频编辑最多支持 5 张参考图');
      body.video_url = videos[0]; delete body.duration; delete body.aspect_ratio;
    }
  } else if (variant === 'kling-v3') {
    const frames = first ? [first, ...(last ? [last] : [])] : images;
    if (frames.length) body.image_urls = frames;
  } else if (variant === 'kling-turbo') {
    if (images.length) throw new Error('Kling Turbo 请将图片明确设置为首帧');
    if (first) { body.first_frame_image = first; delete body.aspect_ratio; }
  } else if (variant === 'pixverse') {
    if (first && last) {
      if (![5, 8].includes(duration)) throw new Error('Pixverse 首尾帧过渡仅支持 5 或 8 秒');
      body.first_frame_image = first; body.last_frame_image = last; delete body.size;
    } else if (first) { body.image_urls = [first]; delete body.size; }
    else if (images.length) body.img_references = images;
  } else {
    if (images.length) body.image_urls = images;
    if (videos.length) body.video_url = videos[0];
    if (variant === 'grok' && images.length) delete body.size;
  }
  return body;
}

function buildOmniRequest(
  capability: ApimartSeedanceCapability,
  prompt: string,
  params: ApimartSeedanceRequestParams,
): Record<string, unknown> {
  const variant = capability.omniVariant;
  const isOmni12 = variant === 'flash-1.2' || variant === 'ext-1.2';
  const images = (params.imageUrls ?? []).filter(Boolean);
  const videos = (params.videoUrls ?? []).filter(Boolean);
  const first = params.firstFrameUrl?.trim();
  const last = params.lastFrameUrl?.trim();
  if (params.imageWithRoles?.length) throw new Error('Omni 请使用首尾帧字段或普通参考图');
  if (params.audioUrls?.length) throw new Error('Omni 不支持参考音频');
  if (params.operation && !capability.operations.includes(params.operation)) throw new Error('Omni 不支持该生成方式');
  if (videos.length > 1) throw new Error('Omni 最多支持 1 个参考视频');
  if (isOmni12 && !prompt.trim()) throw new Error('Omni 1.2 提示词不能为空');
  if (!prompt.trim() && !images.length && !videos.length && !first && !last) throw new Error('提示词或参考素材至少提供一项');
  if (variant === 'ext' && !prompt.trim()) throw new Error('Omni Ext 提示词不能为空');
  if (last && (variant === 'ext' || variant === 'preview')) throw new Error('该 Omni 模型不支持尾帧，请使用 Gemini Omni 1.1 Flash');
  if (last && !first) throw new Error('Omni 尾帧必须同时提供首帧');
  if (images.length + Number(Boolean(first)) + Number(Boolean(last)) > capability.maxImageReferences) {
    throw new Error(`Omni 图片与首尾帧合计最多 ${capability.maxImageReferences} 张`);
  }
  const allUrls = [...images, ...videos, ...(first ? [first] : []), ...(last ? [last] : [])];
  if (allUrls.some((value) => !isRemoteMediaUrl(value))) throw new Error('Omni 参考素材必须是可访问的 HTTP/HTTPS URL');

  const requestedResolution = params.resolution?.toLowerCase();
  const resolution = requestedResolution === '2160p' ? '4k' : requestedResolution ?? capability.defaultResolution;
  if (!capability.resolutions.includes(resolution)) throw new Error(`Omni 分辨率仅支持 ${capability.resolutions.join(' / ')}`);
  const ratio = params.ratio ?? capability.defaultRatio;
  if (!capability.ratios.includes(ratio)) throw new Error('Omni 比例仅支持 16:9 / 9:16');
  const body: Record<string, unknown> = { model: capability.modelId, prompt, resolution };
  if (!videos.length) body.aspect_ratio = ratio;
  if (isOmni12) {
    if (variant === 'ext-1.2' && first && (images.length || videos.length)) {
      throw new Error('Omni 1.2 Ext 首尾帧不能混用普通参考图或视频');
    }
    if (first) body.first_frame_image = first;
    if (last) body.last_frame_image = last;
    if (images.length) body.image_urls = images;
    if (!videos.length) {
      const duration = params.duration ?? capability.defaultDuration;
      const maxDuration = last ? 10 : capability.maxDuration;
      if (duration === undefined || !Number.isInteger(duration) || duration < capability.minDuration || duration > maxDuration) {
        throw new Error(`Omni 1.2 时长必须是 ${capability.minDuration}–${maxDuration} 秒的整数`);
      }
      body.duration = duration;
    } else if (variant === 'ext-1.2') {
      body.omni_reference_task_type = 'edit';
    }
  } else if (variant === 'ext') {
    if (first && images.length) throw new Error('Omni Ext 首帧模式不能混用参考图');
    const referenceImages = first ? [first] : images;
    if (referenceImages.length && ![1, 3].includes(referenceImages.length)) throw new Error('Omni Ext 参考图只能为 1 张或 3 张');
    if (referenceImages.length) {
      body.image_urls = referenceImages;
      body.generation_type = first ? 'frame' : 'reference';
    }
    if (!videos.length) {
      const duration = params.duration ?? capability.defaultDuration;
      if (duration === undefined || !capability.durations?.includes(duration)) {
        throw new Error('Omni Ext 时长仅支持 4 / 6 / 8 / 10 秒');
      }
      body.duration = duration;
    }
  } else if (variant === 'flash') {
    if (first) body.first_frame_image = first;
    if (last) body.last_frame_image = last;
    if (images.length) body.image_urls = images;
  } else {
    if (first && images.length) throw new Error('Omni Preview 请将图片统一作为参考图使用');
    if (first || images.length) body.image_urls = first ? [first] : images;
  }
  if (videos.length) body.video_urls = videos;
  return body;
}
