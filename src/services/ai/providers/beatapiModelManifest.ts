/** BeatAPI public image and video task contracts (not the separate MAGI-2 adapter). */
import type { ProviderModelSelection } from '../../../types';
import type { NormalizedModelExecutionProtocol, ProtocolJsonValue, VideoModelCapability } from '../../../types/aiTypes';
import type { ModelProtocolVariables } from '../modelProtocolTypes';
import type { CanonicalVideoRequest } from '../videoRequestResolver';
import { sandPublicUrl } from './sandVideoContract';

const BEATAPI_HAPPYWAN = ['happywan', 'happywan-prime'];
const BEATAPI_BANANA = ['nano-banana-3', 'nano-banana-3-beta'];
const RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'];
const referenceTiming = { durationSeconds: { min: 2, max: 45 }, totalDurationSeconds: { max: 45 } };

function beatapiTask(kind: 'image' | 'video', body: ProtocolJsonValue): NormalizedModelExecutionProtocol {
  return {
    version: 2, mode: 'async', auth: { type: 'bearer' },
    submit: { method: 'POST', pathMode: 'origin', path: `/v1/${kind}s/tasks`, bodyEncoding: 'json', body },
    response: { type: 'json', taskIdPath: 'data.id', errorPath: 'data.error_message' },
    poll: {
      method: 'GET', pathMode: 'origin', path: '/v1/tasks/{{submit.data.id}}',
      intervalMs: 8_000, maxDurationMs: 3_600_000,
      response: { statusPath: 'data.status', successValues: ['succeeded'], failureValues: ['failed', 'cancelled', 'canceled'],
        result: { urlPath: 'data.output.media.*.url' }, errorPath: 'data.error_message' },
    },
  };
}

const SEEDANCE = ['seedance-2.6', 'seedance-2.6-flash'];
const SEEDANCE_BETA = ['seedance-2.6-beta', 'seedance-2.6-flash-beta'];
const WAN = ['wan-3.0', 'wan-3.0-prime'];
const H3 = ['minimax-h3', 'minimax-h3-fast'];
const FIXED_SOUND = [...SEEDANCE_BETA, 'happywan-beta', 'magi-2-beta'];
const shortReferenceTiming = { durationSeconds: { min: 2, max: 30 }, totalDurationSeconds: { max: 30 } };

// Public contracts are indexed at https://docs.beatapi.io/llms.txt.
// Use only the ordinary image operation. Layers, GIF and exact size are separate modes.
function imageTask(id: string, name: string): ProviderModelSelection {
  const seedream = id.startsWith('seedream-');
  const beta = id.endsWith('-beta');
  const quality = id.startsWith('gpt-image-') && !beta;
  return {
    id, name, provider: 'beatapi', category: 'image', inputModalities: ['text', 'image'],
    description: seedream ? '支持文生图和最多 10 张公开 HTTPS 参考图。' : '支持文生图和最多 16 张公开 HTTPS 参考图。',
    imageCapability: {
      resolutions: seedream ? ['1K', '1.5K', '2K', ...(beta ? ['3K'] : [])] : ['1K', '2K', '4K'],
      defaultResolution: seedream ? '2K' : id.startsWith('minimax-') ? '4K' : '1K',
      ratios: ['auto', ...RATIOS, '3:2', '2:3', ...(seedream ? [] : ['5:4', '4:5', '2:1', '1:2', '3:1', '1:3', '9:21'])],
      defaultRatio: seedream ? '1:1' : 'auto', promptMaxCharacters: 5000,
      ...(quality ? { qualities: ['low', 'medium', 'high', 'xhigh', 'max'], defaultQuality: 'medium' } : {}),
      supportsImageReference: true, maxImageReferences: seedream ? 10 : 16, supportsDataUrlReference: false,
      supportsBatch: false, maxBatchCount: 1,
    },
    executionProfile: { preset: 'custom', protocol: beatapiTask('image', { model: '{{model}}', prompt: '{{prompt}}',
      aspect_ratio: '{{aspectRatio}}', resolution: '{{imageSize}}', images: '{{imageUrls}}',
      ...(quality ? { quality: '{{imageQuality}}' } : {}) }) },
  };
}

function videoTask(id: string, name: string, description: string, capability: VideoModelCapability): ProviderModelSelection {
  const wan = WAN.includes(id);
  const videoCapability: VideoModelCapability = {
    operations: ['text-to-video', 'image-to-video', 'video-to-video'],
    resolutions: ['480p', '720p', '1080p'], defaultResolution: '720p',
    ratios: [...RATIOS], defaultRatio: '16:9', minDuration: 4, maxDuration: 30, defaultDuration: 5,
    supportsStandaloneAudio: false, supportsKeyframes: false, allowFrameAndReferenceMix: false,
    maxImageReferences: 10, maxVideoReferences: 5, maxAudioReferences: 5, promptMaxCharacters: 5000,
    inputConstraints: { promptMinCharacters: 1 }, ...capability,
  };
  return {
    id, name, provider: 'beatapi', category: 'video', inputModalities: ['text', 'image'], description, videoCapability,
    executionProfile: { preset: 'custom', protocol: beatapiTask('video', {
      model: '{{model}}', prompt: '{{prompt}}', duration: '{{duration}}', resolution: '{{resolution}}', aspect_ratio: '{{aspectRatio}}',
      ...(videoCapability.supportsAudio ? { generate_audio: '{{generateAudio}}' } : {}),
      ...(SEEDANCE.includes(id) ? { task_type: '{{parameters.taskType}}' } : {}),
      ...(videoCapability.supportsKeyframes ? { images: '{{imageUrls}}' } : {}),
      ...(wan ? { images: '{{referenceImageUrls}}' }
        : id !== 'kling-v4.5-preview' ? { reference_images: '{{referenceImageUrls}}' } : {}),
      ...(videoCapability.maxVideoReferences ? { reference_videos: '{{referenceVideoUrls}}' } : {}),
      ...(videoCapability.maxAudioReferences ? { reference_audios: '{{referenceAudioUrls}}' } : {}),
    }) },
  };
}

function seedanceTask(id: string): ProviderModelSelection {
  const beta = SEEDANCE_BETA.includes(id);
  const flash = id.includes('-flash');
  return videoTask(id, `Seedance 2.6${flash ? ' Flash' : ''}${beta ? ' Beta' : ''}`,
    beta ? '4–30 秒，支持普通参考，固定有声，不支持首尾帧。' : '4–30 秒，支持首尾帧或多模态参考，参考视频按时长计费。', {
      ratios: ['adaptive', ...RATIOS], defaultRatio: beta ? '16:9' : 'adaptive',
      resolutions: flash ? ['720p', '1080p'] : ['720p', '1080p', '4K'],
      supportsStandaloneAudio: !flash && !beta,
      ...(!beta ? { supportsAudio: true, supportsKeyframes: true, inputModeCapabilities: { keyframe: { ratioFromFirstFrame: true } } } : {}),
      maxImageReferences: flash ? 10 : 30, maxVideoReferences: flash ? 5 : 10, maxAudioReferences: flash ? 5 : 10,
      inputConstraints: { promptMinCharacters: 1, referenceVideo: { ...shortReferenceTiming, width: { min: 300, max: 6000 } },
        referenceAudio: shortReferenceTiming },
    });
}

export const BEATAPI_ADDED_MODELS: readonly ProviderModelSelection[] = [
  // https://docs.beatapi.io/api-reference/image-api/nano-banana-3
  ...BEATAPI_BANANA.map((id): ProviderModelSelection => ({
    id, name: id.endsWith('-beta') ? 'Nano Banana 3 Beta（按图）' : 'Nano Banana 3（按 Token）',
    provider: 'beatapi', category: 'image', inputModalities: ['text', 'image'],
    description: 'BeatAPI 原生异步生图，支持公开 HTTPS 参考图；不默认开启分层。',
    imageCapability: {
      resolutions: ['1K', '2K', '4K', '8K'], defaultResolution: '1K',
      ratios: ['auto', ...RATIOS, '3:2', '2:3', '4:5', '5:4', '1:4', '4:1', '1:8', '8:1'], defaultRatio: 'auto',
      backgrounds: ['auto', 'opaque', 'transparent'], defaultBackground: 'auto',
      supportsImageReference: true, maxImageReferences: 14, supportsDataUrlReference: false,
      supportsBatch: false, maxBatchCount: 1,
    },
    executionProfile: { preset: 'custom', protocol: beatapiTask('image', { model: '{{model}}', prompt: '{{prompt}}',
      aspect_ratio: '{{aspectRatio}}', resolution: '{{imageSize}}', images: '{{imageUrls}}', background: '{{imageBackground}}' }) },
  })),
  // https://docs.beatapi.io/api-reference/video-api/happywan
  ...BEATAPI_HAPPYWAN.map((id): ProviderModelSelection => ({
    id, name: id.endsWith('-prime') ? 'HappyWan Prime' : 'HappyWan',
    provider: 'beatapi', category: 'video', inputModalities: ['text', 'image'],
    description: '4–45 秒，可用公开 HTTPS 首尾帧或图、视频及音频参考。',
    videoCapability: {
      operations: ['text-to-video', 'image-to-video', 'video-to-video'],
      resolutions: ['480p', '720p', '1080p'], defaultResolution: '720p',
      ratios: [...RATIOS], defaultRatio: '16:9', minDuration: 4, maxDuration: 45, defaultDuration: 5,
      inputModeCapabilities: { keyframe: { ratioFromFirstFrame: true } },
      supportsAudio: true, supportsStandaloneAudio: false, supportsKeyframes: true, allowFrameAndReferenceMix: false,
      maxImageReferences: 50, maxVideoReferences: 10, maxAudioReferences: 10, promptMaxCharacters: 20_000,
      inputConstraints: { promptMinCharacters: 1, referenceVideo: referenceTiming, referenceAudio: referenceTiming },
    },
    executionProfile: { preset: 'custom', protocol: beatapiTask('video', { model: '{{model}}', prompt: '{{prompt}}',
      aspect_ratio: '{{aspectRatio}}', resolution: '{{resolution}}', duration: '{{duration}}', generate_audio: '{{generateAudio}}',
      images: '{{imageUrls}}',
      reference_images: '{{referenceImageUrls}}', reference_videos: '{{referenceVideoUrls}}', reference_audios: '{{referenceAudioUrls}}',
    }) },
  })),
  imageTask('seedream-5.5', 'Seedream 5.5'),
  imageTask('seedream-5.5-beta', 'Seedream 5.5 Beta'),
  imageTask('gpt-image-2.6-flare', 'GPT Image 2.6 Flare'),
  imageTask('gpt-image-2.6-sunburst', 'GPT Image 2.6 Sunburst'),
  imageTask('gpt-image-2.6-flare-beta', 'GPT Image 2.6 Flare Beta'),
  imageTask('gpt-image-2.6-sunburst-beta', 'GPT Image 2.6 Sunburst Beta'),
  imageTask('minimax-h3-image', 'MiniMax H3 Image'),
  imageTask('minimax-h3-image-highspeed', 'MiniMax H3 Image Highspeed'),
  ...[...SEEDANCE, ...SEEDANCE_BETA].map(seedanceTask),
  ...WAN.map((id) => videoTask(id, id.endsWith('-prime') ? 'Wan 3.0 Prime' : 'Wan 3.0',
    '支持文生、图片或音视频参考，图片不能与音视频混用。', {
      minDuration: id.endsWith('-prime') ? 4 : 2, ratios: RATIOS.filter((ratio) => ratio !== '21:9'), supportsStandaloneAudio: true,
    })),
  videoTask('kling-v4.5-preview', 'Kling 4.5 Preview', '4–45 秒，1080p 文生或首尾帧。', {
    operations: ['text-to-video', 'image-to-video'], resolutions: ['1080p'], defaultResolution: '1080p',
    maxDuration: 45, supportsKeyframes: true, supportsAudio: true, maxImageReferences: 2, maxVideoReferences: 0, maxAudioReferences: 0,
  }),
  videoTask('happywan-beta', 'HappyWan Beta', '4–45 秒，支持普通参考，固定有声，不支持首尾帧。', {
    maxDuration: 45, maxImageReferences: 50, maxVideoReferences: 10, maxAudioReferences: 10, promptMaxCharacters: 20_000,
    inputConstraints: { promptMinCharacters: 1, referenceVideo: referenceTiming, referenceAudio: referenceTiming },
  }),
  videoTask('magi-2-beta', 'MAGI-2 Beta', '4–30 秒，1080p，支持普通参考，固定有声。', {
    resolutions: ['1080p'], defaultResolution: '1080p', supportsStandaloneAudio: true,
    inputConstraints: { promptMinCharacters: 1, referenceVideo: shortReferenceTiming, referenceAudio: shortReferenceTiming },
  }),
  ...H3.map((id) => videoTask(id, id.endsWith('-fast') ? 'MiniMax H3 Fast' : 'MiniMax H3',
    '4–30 秒，2K 最长 15 秒，支持首尾帧或多模态参考。', {
      resolutions: ['480p', '768p', '1080p', '2K'], defaultResolution: '768p', supportsKeyframes: true,
      ratios: [...RATIOS, 'adaptive'], inputModeCapabilities: {
        text: { ratios: [...RATIOS] }, keyframe: { ratioFromFirstFrame: true }, reference: { defaultRatio: 'adaptive' },
      },
      maxImageReferences: 9, maxVideoReferences: 3, maxAudioReferences: 3,
      inputConstraints: { promptMinCharacters: 1, referenceVideo: { totalDurationSeconds: { max: 15 } },
        referenceAudio: { durationSeconds: { min: 2, max: 15 } } },
    })),
  videoTask('minimax-h3-normal', 'MiniMax H3 Normal', '5–15 秒，支持首尾帧或最多 4 图、1 视频参考。', {
    resolutions: ['480p', '768p', '1080p'], defaultResolution: '768p', supportsKeyframes: true,
    minDuration: 5, maxDuration: 15, maxImageReferences: 4, maxVideoReferences: 1, maxAudioReferences: 0,
    inputConstraints: { promptMinCharacters: 1, referenceVideo: { durationSeconds: { max: 15 } } },
  }),
];

export function isBeatapiTask(modelId: string, category: 'image' | 'video'): boolean {
  return BEATAPI_ADDED_MODELS.some((entry) => entry.id === modelId && entry.category === category);
}

export function assertBeatapiBuiltInBaseUrl(modelId: string, baseUrl?: string): void {
  if (BEATAPI_ADDED_MODELS.some(({ id }) => id === modelId) && baseUrl?.trim().replace(/\/$/, '') !== 'https://api.beatapi.io') {
    throw new Error('BeatAPI 内置模型需要官方 API 地址 https://api.beatapi.io');
  }
}

export function assertBeatapiImageReferences(modelId: string, urls: readonly string[]): void {
  if (isBeatapiTask(modelId, 'image') && urls.some((url) => !sandPublicUrl(url))) {
    throw new Error(`BeatAPI ${BEATAPI_BANANA.includes(modelId) ? 'Nano Banana 3' : modelId} 参考图须为公开 HTTPS 地址`);
  }
}

export function assertBeatapiVideoInput(request: CanonicalVideoRequest): void {
  const { modelId, references, output } = request;
  if (!isBeatapiTask(modelId, 'video')) return;
  const name = BEATAPI_HAPPYWAN.includes(modelId) ? 'HappyWan' : modelId;
  const { images, videos, audios, all } = references;
  if (!Number.isInteger(output.durationSeconds)) throw new Error(`BeatAPI ${name} 视频时长须为整秒`);
  const first = images.filter(({ role }) => role === 'first_frame').length;
  const last = images.filter(({ role }) => role === 'last_frame').length;
  if (last && !first) throw new Error(`BeatAPI ${name} 需先选首帧才能使用尾帧`);
  if (first > 1 || last > 1) throw new Error(`BeatAPI ${name} 首帧和尾帧各只能使用一张图片`);
  if (all.some(({ url }) => !sandPublicUrl(url))) throw new Error(`BeatAPI ${name} 参考素材须为公开 HTTPS 地址`);
  if (WAN.includes(modelId) && images.length && (videos.length || audios.length)) {
    throw new Error('BeatAPI Wan 3.0 图片和音视频参考不能混用');
  }
  if (modelId === 'kling-v4.5-preview' && images.some(({ role }) => role === 'reference')) {
    throw new Error('BeatAPI Kling 4.5 Preview 只接受首帧或首尾帧，请指定图片角色');
  }
  if (FIXED_SOUND.includes(modelId) && output.audio.policy === 'mute') {
    throw new Error(`BeatAPI ${name} 固定生成有声视频，不能关闭音轨`);
  }
  if (modelId === 'happywan-beta' && videos.length && output.resolutionPreset === '480p'
    && (output.durationSeconds < 5 || output.aspectRatio === '21:9')) {
    throw new Error('BeatAPI HappyWan Beta 的 480p 视频参考至少需要 5 秒输出，且不支持 21:9');
  }
  if (H3.includes(modelId) && output.resolutionPreset === '2K' && output.durationSeconds > 15) {
    throw new Error('BeatAPI MiniMax H3 的 2K 视频最长 15 秒');
  }
}

export function beatapiVideoVariables(request: CanonicalVideoRequest, variables: ModelProtocolVariables): ModelProtocolVariables {
  if (!isBeatapiTask(request.modelId, 'video')) return variables;
  const first = request.references.images.find(({ role }) => role === 'first_frame')?.url;
  const last = request.references.images.find(({ role }) => role === 'last_frame')?.url;
  return {
    ...variables, imageUrls: first ? [first, ...(last ? [last] : [])] : undefined,
    ...(SEEDANCE.includes(request.modelId) && request.inputMode === 'reference' ? { parameters: { taskType: 'reference' } } : {}),
  };
}
