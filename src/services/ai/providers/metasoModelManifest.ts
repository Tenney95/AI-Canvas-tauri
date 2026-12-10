/** 秘塔的模型目录与公开图片、视频任务合同。 */
import type { AppConfig, ProviderModelSelection } from '../../../types';
import type { ImageModelCapability, ModelExecutionProfile, ProtocolJsonValue, VideoModelCapability } from '../../../types/aiTypes';
import type { ModelProtocolVariables } from '../modelProtocolTypes';
import { resolveProviderCatalogId } from '../providerPolicies';
import type { CanonicalVideoRequest } from '../videoRequestResolver';

export const METASO_BASE_URL = 'https://metaso.cn/api/minimax';
export const METASO_EXTERNAL_URL = 'https://metaso.cn/minimax-h3/?s=tauri';
export const METASO_H3_VIDEO = 'MiniMax-H3';
export const METASO_HAPPYWAN = 'happywan';
export const METASO_H3_IMAGE = 'MiniMax-H3-Image';
export const METASO_IMAGE_PROMPT_LIMIT = 2000;
export const METASO_IMAGE_REFERENCE_LIMIT = 3;
export const METASO_IMAGE_REQUEST_BODY_LIMIT = 64 * 1024 * 1024;

const VIDEO_RATIOS = ['16:9', '21:9', '4:3', '1:1', '3:4', '9:16', 'adaptive'];
const VIDEO_MODELS = [
  { id: METASO_H3_VIDEO, name: 'MiniMax-H3', resolutions: ['480p', '512p', '768P', '1080p', '2K'], maxDuration: 30 },
  { id: 'seedance-2.0-mini', name: 'Seedance 2.0 Mini', resolutions: ['480p', '720p'], maxDuration: 15 },
  { id: 'seedance-2.0-fast', name: 'Seedance 2.0 Fast', resolutions: ['480p', '720p'], maxDuration: 15 },
  { id: 'seedance-2.0', name: 'Seedance 2.0 标准版', resolutions: ['480p', '720p', '1080p', '4k'], maxDuration: 15 },
  { id: 'seedance-2.5', name: 'Seedance 2.5', resolutions: ['480p', '720p', '1080p'], maxDuration: 30 },
];

/** 内置 Key 只用于已确认的秘塔 API 地址。 */
export function assertMetasoBaseUrl(baseUrl: string | undefined): string {
  const value = baseUrl?.trim();
  if (value !== METASO_BASE_URL && value !== `${METASO_BASE_URL}/`) {
    throw new Error('秘塔连接需要使用官方 API 地址 https://metaso.cn/api/minimax');
  }
  return METASO_BASE_URL;
}

function asyncProfile(
  kind: 'video' | 'image', body: Record<string, ProtocolJsonValue>,
  maxBodyBytes = kind === 'image' ? METASO_IMAGE_REQUEST_BODY_LIMIT : undefined,
): ModelExecutionProfile {
  const operation = `${kind}_generation`;
  return { preset: 'custom', protocol: {
    version: 2, mode: 'async', auth: { type: 'bearer' },
    submit: { method: 'POST', path: `/v2/${operation}`, bodyEncoding: 'json', body,
      ...(maxBodyBytes === undefined ? {} : { maxBodyBytes }) },
    response: { type: 'json', taskIdPath: 'task_id', errorPath: 'error.message' },
    poll: {
      method: 'GET', path: `/v2/query/${operation}/{{submit.task_id}}`,
      response: {
        statusPath: 'task.status', successValues: ['succeeded'],
        failureValues: kind === 'video' ? ['failed', 'cancelled', 'canceled', 'expired', 'error'] : ['failed'],
        errorPath: kind === 'video' ? 'task.error.message' : 'task.error_message',
        result: { urlPath: 'task.content.url', mimeType: kind === 'video' ? 'video/mp4' : 'image/png' },
      },
      intervalMs: 10_000, maxDurationMs: 30 * 60_000,
      retry: { httpStatuses: [408, 429, 500, 502, 503, 504], maxRetries: 3,
        backoff: 'exponential', maxDelayMs: 60_000, honorRetryAfter: true, retryNetworkErrors: true },
    },
  } };
}

function videoModel({ id, name, resolutions, maxDuration }: typeof VIDEO_MODELS[number]): ProviderModelSelection {
  const h3 = id === METASO_H3_VIDEO;
  const seedance25 = id === 'seedance-2.5';
  const referenceDuration = seedance25 ? 30 : 15;
  const capability: VideoModelCapability = {
    operations: ['text-to-video', 'image-to-video', 'video-to-video'],
    resolutions: [...resolutions], defaultResolution: h3 ? '768P' : '720p',
    ratios: [...VIDEO_RATIOS], defaultRatio: '16:9',
    minDuration: 4, maxDuration, defaultDuration: 4,
    supportsKeyframes: true, allowFrameAndReferenceMix: h3,
    ...(h3 ? { supportsStandaloneAudio: false } : {
      inputModeCapabilities: { keyframe: { ratios: ['adaptive'], defaultRatio: 'adaptive', ratioFromFirstFrame: true } },
    }),
    maxImageReferences: seedance25 ? 30 : 9,
    maxVideoReferences: seedance25 ? 10 : 3,
    maxAudioReferences: seedance25 ? 10 : 3,
    promptMaxCharacters: h3 ? 40_000 : 10_000,
    inputConstraints: {
      promptMinCharacters: 1,
      referenceVideo: { totalDurationSeconds: { max: h3 ? 15.5 : referenceDuration } },
      referenceAudio: { totalDurationSeconds: { max: referenceDuration } },
    },
  };
  return {
    id, name, provider: 'metaso', category: 'video', inputModalities: ['text', 'image'],
    description: h3 ? '秘塔 H3 视频生成，支持本地及 HTTPS 参考素材'
      : '秘塔 Seedance 视频生成，支持 HTTPS 参考素材',
    videoCapability: capability,
    executionProfile: asyncProfile('video', {
      model: '{{model}}', content: '{{seedanceContent}}', resolution: '{{seedanceResolution}}',
      duration: '{{duration}}', ratio: '{{aspectRatio}}', ...(h3 ? { fast_mode: false } : {}),
    }),
  };
}

// https://metaso.cn/minimax-h3/image-api-guide
const LANDSCAPE_IMAGE_DIMENSIONS = {
  '1K': { '1:1': [1024, 1024], '16:9': [1376, 768], '4:3': [1184, 896], '3:2': [1248, 832],
    '21:9': [1568, 672], '3:1': [1728, 576] },
  '2K': { '1:1': [2048, 2048], '16:9': [2720, 1536], '4:3': [2368, 1760], '3:2': [2496, 1664],
    '21:9': [3136, 1344], '3:1': [3552, 1184] },
  '4K': { '1:1': [4096, 4096], '16:9': [5472, 3072], '4:3': [4736, 3552], '3:2': [5024, 3360],
    '21:9': [6272, 2688], '3:1': [7104, 2368] },
} as const;
const PORTRAIT_IMAGE_RATIOS = { '9:16': '16:9', '3:4': '4:3', '2:3': '3:2', '1:3': '3:1' } as const;

const METASO_IMAGE_CAPABILITY: ImageModelCapability = {
  resolutions: ['1K', '2K', '4K'], defaultResolution: '2K',
  ratios: ['16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '1:1', '21:9', '3:1', '1:3'], defaultRatio: '16:9',
  promptMaxCharacters: METASO_IMAGE_PROMPT_LIMIT,
  supportsBatch: false, supportsImageReference: true, maxImageReferences: METASO_IMAGE_REFERENCE_LIMIT,
  supportsDataUrlReference: true, outputFormats: ['png'], defaultOutputFormat: 'png',
  dimensionPresets: Object.fromEntries(Object.entries(LANDSCAPE_IMAGE_DIMENSIONS).map(([resolution, landscape]) => [
    resolution,
    { ...landscape, ...Object.fromEntries(Object.entries(PORTRAIT_IMAGE_RATIOS).map(([portrait, ratio]) => {
      const [width, height] = landscape[ratio];
      return [portrait, [height, width] as const];
    })) },
  ])),
};

export const METASO_MODEL_MANIFEST: readonly ProviderModelSelection[] = [
  ...VIDEO_MODELS.map(videoModel),
  {
    // https://metaso.cn/minimax-h3/api-docs?model=happywan#happywan-video
    id: METASO_HAPPYWAN, name: 'HappyWan', provider: 'metaso', category: 'video',
    inputModalities: ['text', 'image'],
    description: '秘塔 HappyWan 视频生成，支持单尾帧和多模态参考',
    videoCapability: {
      operations: ['text-to-video', 'image-to-video', 'video-to-video'],
      resolutions: ['480p', '720p', '1080p'], defaultResolution: '720p',
      ratios: [...VIDEO_RATIOS], defaultRatio: 'adaptive',
      minDuration: 2, maxDuration: 45, defaultDuration: 5,
      supportsAudio: true, supportsStandaloneAudio: true,
      supportsKeyframes: true, allowFrameAndReferenceMix: false,
      maxImageReferences: 50, maxVideoReferences: 10, maxAudioReferences: 10,
      inputConstraints: {
        promptMinCharacters: 1,
        referenceVideo: { width: { min: 240, max: 4096 }, durationSeconds: { min: 2, max: 45 },
          totalDurationSeconds: { max: 45 } },
        referenceAudio: { durationSeconds: { min: 2, max: 45 }, totalDurationSeconds: { max: 45 } },
      },
    },
    executionProfile: asyncProfile('video', {
      model: '{{model}}', content: '{{seedanceContent}}', resolution: '{{seedanceResolution}}',
      duration: '{{duration}}', ratio: '{{aspectRatio}}', model_parameters: { generate_audio: '{{generateAudio}}' },
    }, METASO_IMAGE_REQUEST_BODY_LIMIT),
  },
  {
    id: METASO_H3_IMAGE, name: METASO_H3_IMAGE, provider: 'metaso', category: 'image', inputModalities: ['text', 'image'],
    description: '秘塔 H3 文生图及参考图编辑，支持 1K／2K／4K',
    imageCapability: METASO_IMAGE_CAPABILITY,
    executionProfile: asyncProfile('image', {
      model: '{{model}}', prompt: '{{prompt}}', size: '{{size}}', images: '{{imageUrls}}', output_format: 'png',
    }),
  },
];

/** 画布可能沿用上一个型号的分辨率。按当前秘塔型号保留兼容档位或取默认档位。 */
export function resolveMetasoNodeVideoResolution(
  modelRef: string | undefined,
  config: Pick<AppConfig, 'generalModels' | 'providers'>,
  requestedResolution?: string,
): string | undefined {
  if (!modelRef?.startsWith('general/')) return undefined;
  const model = config.generalModels?.find(({ id }) => id === modelRef.slice('general/'.length));
  if (model?.category !== 'video') return undefined;
  const connection = config.providers[model.providerConfigId];
  if (!connection || resolveProviderCatalogId(model.providerConfigId, connection) !== 'metaso') return undefined;
  const baseUrl = connection.baseUrl?.trim() || METASO_BASE_URL;
  if (baseUrl !== METASO_BASE_URL && baseUrl !== `${METASO_BASE_URL}/`) return undefined;
  const capability = METASO_MODEL_MANIFEST.find(({ id, category }) => id === model.modelId && category === 'video')?.videoCapability;
  const configured = model.videoCapability;
  const configuredResolutions = configured?.resolutions;
  const resolutions = configuredResolutions?.length
    ? capability?.resolutions?.filter((value) => configuredResolutions.some((item) => item.toLowerCase() === value.toLowerCase()))
    : capability?.resolutions;
  const requested = typeof requestedResolution === 'string' ? requestedResolution.trim().toLowerCase() : undefined;
  const preferred = (configured?.defaultResolution ?? capability?.defaultResolution)?.toLowerCase();
  return resolutions?.find((value) => value.toLowerCase() === requested)
    ?? resolutions?.find((value) => value.toLowerCase() === preferred) ?? resolutions?.[0];
}

function videoContract(modelId: string): VideoModelCapability {
  const capability = METASO_MODEL_MANIFEST.find(({ id }) => id === modelId)?.videoCapability;
  if (!capability) throw new Error('未找到秘塔视频型号合同');
  return capability;
}

/** 校验通用能力声明无法表达的分辨率与时长、参考角色组合。 */
export function assertMetasoVideoInput(request: CanonicalVideoRequest): void {
  const { modelId, references, output } = request;
  const capability = videoContract(modelId);
  const h3 = modelId === METASO_H3_VIDEO;
  const happyWan = modelId === METASO_HAPPYWAN;
  const resolution = output.resolutionPreset ?? capability.defaultResolution;
  if (!resolution || !capability.resolutions?.some((value) => value.toLowerCase() === resolution.toLowerCase())) {
    throw new Error(`秘塔 ${modelId} 不支持所选分辨率`);
  }
  const duration = output.durationSeconds;
  const maxDuration = h3 && resolution.toLowerCase() === '2k' ? 15 : capability.maxDuration!;
  const minDuration = capability.minDuration!;
  if (!Number.isInteger(duration) || duration < minDuration || duration > maxDuration) {
    throw new Error(`秘塔 ${modelId} ${resolution} 视频时长须为 ${minDuration}–${maxDuration} 秒的整数`);
  }
  const first = references.images.filter(({ role }) => role === 'first_frame').length;
  const last = references.images.filter(({ role }) => role === 'last_frame').length;
  if (first > 1 || last > 1 || (!h3 && !happyWan && last > 0 && first === 0)) {
    throw new Error(h3 || happyWan ? `秘塔 ${modelId} 首帧和尾帧各最多一张` : '秘塔 Seedance 尾帧须与首帧配对，首帧和尾帧各最多一张');
  }
  if (first + last > 0 && (references.videos.length > 0
    || (!h3 && (references.images.length > first + last || references.audios.length > 0)))) {
    throw new Error(h3 ? '秘塔 H3 首尾帧不能与参考视频混用'
      : `秘塔 ${happyWan ? 'HappyWan' : 'Seedance'} 首尾帧不能与普通参考素材混用`);
  }
}

/** 参考素材的顺序与已准备好的地址由公共视频执行器保留。 */
export function metasoVideoVariables(request: CanonicalVideoRequest, variables: ModelProtocolVariables): ModelProtocolVariables {
  const { modelId, output, inputMode } = request;
  const capability = videoContract(modelId);
  const selectedResolution = output.resolutionPreset ?? capability.defaultResolution;
  const resolution = capability.resolutions?.find((value) => value.toLowerCase() === selectedResolution?.toLowerCase());
  const happyWan = modelId === METASO_HAPPYWAN;
  const ratio = happyWan ? output.aspectRatio ?? capability.defaultRatio
    : modelId !== METASO_H3_VIDEO && inputMode === 'keyframe' ? 'adaptive'
    : inputMode === 'text' && output.aspectRatio === 'adaptive' ? '16:9' : output.aspectRatio ?? capability.defaultRatio;
  return { ...variables, model: modelId, duration: output.durationSeconds, seedanceResolution: resolution, aspectRatio: ratio,
    ...(happyWan ? { generateAudio: output.audio.policy !== 'mute' } : {}),
  };
}
