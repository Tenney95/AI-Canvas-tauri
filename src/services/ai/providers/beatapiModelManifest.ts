/** BeatAPI public image and video task contracts (not the separate MAGI-2 adapter). */
import type { ProviderModelSelection } from '../../../types';
import type { NormalizedModelExecutionProtocol, ProtocolJsonValue } from '../../../types/aiTypes';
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
];

export function assertBeatapiBuiltInBaseUrl(modelId: string, baseUrl?: string): void {
  if (BEATAPI_ADDED_MODELS.some(({ id }) => id === modelId) && baseUrl?.trim().replace(/\/$/, '') !== 'https://api.beatapi.io') {
    throw new Error('BeatAPI 内置模型需要官方 API 地址 https://api.beatapi.io');
  }
}

export function assertBeatapiImageReferences(modelId: string, urls: readonly string[]): void {
  if (BEATAPI_BANANA.includes(modelId) && urls.some((url) => !sandPublicUrl(url))) {
    throw new Error('BeatAPI Nano Banana 3 参考图须为公开 HTTPS 地址');
  }
}

export function assertBeatapiHappyWanInput(request: CanonicalVideoRequest): void {
  if (!BEATAPI_HAPPYWAN.includes(request.modelId)) return;
  const { images, all } = request.references;
  if (!Number.isInteger(request.output.durationSeconds)) throw new Error('BeatAPI HappyWan 视频时长须为整秒');
  if (images.some(({ role }) => role === 'last_frame') && !images.some(({ role }) => role === 'first_frame')) {
    throw new Error('BeatAPI HappyWan 需先选首帧才能使用尾帧');
  }
  if (all.some(({ url }) => !sandPublicUrl(url))) throw new Error('BeatAPI HappyWan 参考素材须为公开 HTTPS 地址');
}

export function beatapiVideoVariables(request: CanonicalVideoRequest, variables: ModelProtocolVariables): ModelProtocolVariables {
  if (!BEATAPI_HAPPYWAN.includes(request.modelId)) return variables;
  const first = request.references.images.find(({ role }) => role === 'first_frame')?.url;
  const last = request.references.images.find(({ role }) => role === 'last_frame')?.url;
  return { ...variables, imageUrls: first ? [first, ...(last ? [last] : [])] : undefined };
}
