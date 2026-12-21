/** Official Replicate models share the Prediction lifecycle. Model entries declare only input and output shape. */
import type { ProviderModelSelection } from '../../../types';
import type { MediaReference, ModelExecutionProfile, NormalizedModelExecutionProtocol, ProtocolJsonValue, ResolvedModelProtocolPoll } from '../../../types/aiTypes';
import type { ModelProtocolVariables } from '../modelProtocolTypes';

export const REPLICATE_BASE_URL = 'https://api.replicate.com/v1';
const REPLICATE_FAILURE_STATUSES = ['failed', 'canceled', 'aborted'] as const;
const replicatePredictionStatuses: ReadonlySet<string> = new Set([
  'starting', 'processing', 'succeeded', ...REPLICATE_FAILURE_STATUSES,
]);

export function isReplicatePredictionStatus(value: unknown): value is string {
  return typeof value === 'string' && replicatePredictionStatuses.has(value);
}

export function replicatePredictionIdFromPoll(poll: ResolvedModelProtocolPoll): string | undefined {
  if (poll.method !== 'GET' || poll.auth?.type !== 'bearer' || poll.statusPath !== 'status'
    || (poll.resultUrlPath !== 'output' && poll.resultUrlPath !== 'output.*')) return undefined;
  const url = new URL(poll.url);
  if (url.origin !== 'https://api.replicate.com' || url.search || url.hash) return undefined;
  return /^\/v1\/predictions\/([a-z0-9_-]+)$/i.exec(url.pathname)?.[1];
}

const RATIOS = ['1:1', '16:9', '21:9', '3:2', '2:3', '4:5', '5:4', '3:4', '4:3', '9:16', '9:21'];

export function replicatePredictionProtocolV1(
  slug: string,
  input: Record<string, ProtocolJsonValue>,
  outputPath: 'output' | 'output.*',
): NormalizedModelExecutionProtocol {
  if (!/^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9.-]*$/.test(slug)) throw new Error('Replicate 官方模型 ID 无效');
  return {
    version: 2,
    mode: 'async',
    auth: { type: 'bearer' },
    submit: { method: 'POST', path: '/models/' + slug + '/predictions', bodyEncoding: 'json', body: { input } },
    response: { type: 'json', taskIdPath: 'id', errorPath: 'detail' },
    poll: {
      method: 'GET', path: '/predictions/{{submit.id}}',
      response: { statusPath: 'status', successValues: ['succeeded'], failureValues: [...REPLICATE_FAILURE_STATUSES],
        errorPath: 'error', result: { urlPath: outputPath } },
      intervalMs: 3_000, maxDurationMs: 3_600_000,
      retry: { maxRetries: 5, backoff: 'exponential', maxDelayMs: 30_000, honorRetryAfter: true, retryNetworkErrors: true },
    },
  };
}

function profile(slug: string, input: Record<string, ProtocolJsonValue>, outputPath: 'output' | 'output.*'): ModelExecutionProfile {
  return { preset: 'custom', protocol: replicatePredictionProtocolV1(slug, input, outputPath) };
}

const SEEDANCE_26 = new Set(['bytedance/seedance-2.6', 'bytedance/seedance-2.6-flash']);
const WAN_3 = new Set(['alibaba/wan-3', 'alibaba/wan-3-prime']);

export function assertReplicateVideoInput(id: string, references: readonly MediaReference[], prompt: string, duration?: number): void {
  const seedance = SEEDANCE_26.has(id);
  const wan = WAN_3.has(id);
  const kling = id === 'kwaivgi/kling-v4.5-preview';
  if (!seedance && !wan && !kling && id !== 'pixverse/pixverse-v7') return;
  if (duration !== undefined && !Number.isInteger(duration)) throw new Error('视频时长须为整秒');
  if (seedance && !references.length && !prompt.trim()) throw new Error('Seedance 2.6 需要提示词或参考素材');
  const images = references.filter(({ kind }) => kind === 'image');
  const first = images.filter(({ role }) => role === 'first_frame').length;
  const last = images.filter(({ role }) => role === 'last_frame').length;
  if (last && !seedance && !kling) throw new Error('当前模型不支持尾帧');
  if (first > 1 || last > 1 || (last && !first)) throw new Error('首帧和尾帧各限一张，尾帧需要与首帧配合使用');
  if ((wan || kling) && images.length > first + last) throw new Error('请将图片设为首帧或支持的尾帧');
}

export function replicateVideoVariables(id: string, variables: ModelProtocolVariables): ModelProtocolVariables {
  return SEEDANCE_26.has(id) && variables.firstImage ? { ...variables, aspectRatio: 'adaptive' } : variables;
}

export const REPLICATE_MODEL_MANIFEST: readonly ProviderModelSelection[] = [
  {
    // https://replicate.com/google/nano-banana-3
    id: 'google/nano-banana-3', name: 'Nano Banana 3', provider: 'replicate', category: 'image',
    inputModalities: ['text', 'image'],
    imageCapability: {
      ratios: ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'], defaultRatio: '1:1',
      resolutions: ['1K', '2K', '4K', '8K'], defaultResolution: '1K',
      supportsBatch: false, supportsImageReference: true, maxImageReferences: 14,
      outputFormats: ['png'], defaultOutputFormat: 'png',
    },
    executionProfile: profile('google/nano-banana-3', {
      prompt: '{{prompt}}', image_input: '{{imageUrls}}', aspect_ratio: '{{aspectRatio}}',
      resolution: '{{imageSize}}', output_format: '{{imageOutputFormat}}',
    }, 'output'),
  },
  {
    // https://replicate.com/black-forest-labs/flux-3.1-image
    id: 'black-forest-labs/flux-3.1-image', name: 'FLUX 3.1 Image', provider: 'replicate', category: 'image',
    inputModalities: ['text', 'image'],
    imageCapability: {
      ratios: ['auto', '1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '21:9', '9:21', '4:5', '5:4'], defaultRatio: 'auto',
      resolutions: ['1k', '2k', '4k'], defaultResolution: '1k', qualities: ['quality', 'fast'], defaultQuality: 'quality',
      supportsBatch: false, supportsImageReference: true, maxImageReferences: 10,
      outputFormats: ['png'], defaultOutputFormat: 'png',
    },
    executionProfile: profile('black-forest-labs/flux-3.1-image', {
      prompt: '{{prompt}}', images: '{{imageUrls}}', aspect_ratio: '{{aspectRatio}}', resolution: '{{imageSize}}',
      mode: '{{imageQuality}}', output_format: '{{imageOutputFormat}}', grounding: 'off',
    }, 'output'),
  },
  {
    // https://replicate.com/ideogram-ai/ideogram-4-6
    id: 'ideogram-ai/ideogram-4-6', name: 'Ideogram 4.6', provider: 'replicate', category: 'image',
    inputModalities: ['text', 'image'],
    imageCapability: {
      // The documented automatic sizes let Ideogram pick the ratio using the prompt and input images.
      ratios: ['auto'], defaultRatio: 'auto', resolutions: ['auto_2k', 'auto_4k'], defaultResolution: 'auto_2k',
      qualities: ['medium', 'high'], defaultQuality: 'medium', supportsBatch: true, maxBatchCount: 8,
      supportsImageReference: true, maxImageReferences: 5,
    },
    executionProfile: profile('ideogram-ai/ideogram-4-6', {
      prompt: '{{prompt}}', images: '{{imageUrls}}', size: '{{imageSize}}', quality: '{{imageQuality}}', num_images: '{{n}}',
    }, 'output.*'),
  },
  ...['happywan', 'happywan-prime'].map((id): ProviderModelSelection => {
    // https://replicate.com/alibaba/happywan and https://replicate.com/alibaba/happywan-prime
    const slug = 'alibaba/' + id;
    return {
      id: slug, name: id.endsWith('-prime') ? 'HappyWan Prime' : 'HappyWan',
      provider: 'replicate', category: 'video', inputModalities: ['text', 'image'],
      videoCapability: {
        operations: ['text-to-video', 'image-to-video', 'video-to-video'],
        ratios: ['adaptive', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16'], defaultRatio: 'adaptive',
        minDuration: 2, maxDuration: 45, defaultDuration: 5, automaticDurationValue: -1,
        resolutions: ['480p', '720p', '1080p'], defaultResolution: '720p',
        promptMaxCharacters: 25_000, supportsAudio: true, supportsStandaloneAudio: true,
        supportsKeyframes: true, allowFrameAndReferenceMix: false,
        maxImageReferences: 50, maxVideoReferences: 10, maxAudioReferences: 10,
        inputConstraints: {
          referenceVideo: { durationSeconds: { min: 2, max: 45 }, totalDurationSeconds: { max: 45 } },
          referenceAudio: { durationSeconds: { min: 2, max: 45 }, totalDurationSeconds: { max: 45 } },
        },
      },
      executionProfile: profile(slug, {
        prompt: '{{prompt}}', first_frame_image: '{{firstImage}}', last_frame_image: '{{lastImage}}',
        reference_images: '{{referenceImageUrls}}', reference_videos: '{{referenceVideoUrls}}',
        reference_audios: '{{referenceAudioUrls}}', aspect_ratio: '{{aspectRatio}}',
        resolution: '{{resolution}}', duration: '{{duration}}', generate_audio: '{{generateAudio}}', task_type: 'auto',
      }, 'output'),
    };
  }),
  {
    id: 'kwaivgi/kling-v4-image', name: 'Kling 4.0 Image', provider: 'replicate', category: 'image',
    inputModalities: ['text', 'image'],
    imageCapability: {
      ratios: ['auto', '1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '21:9'], defaultRatio: 'auto',
      resolutions: ['2k', '4k', '8k'], defaultResolution: '2k', supportsBatch: true, maxBatchCount: 9,
      // 8–10 张参考图时上限更低，使用全部支持的共同范围。
      promptMaxCharacters: 10_000, promptMaxNonAsciiCharacters: 4200,
      supportsImageReference: true, maxImageReferences: 10,
    },
    executionProfile: profile('kwaivgi/kling-v4-image', {
      prompt: '{{prompt}}', reference_images: '{{imageUrls}}', resolution: '{{imageSize}}',
      aspect_ratio: '{{aspectRatio}}', num_images: '{{n}}', result_type: 'single',
    }, 'output.*'),
  },
  ...['bytedance/seedance-2.6', 'bytedance/seedance-2.6-flash'].map((id): ProviderModelSelection => {
    const flash = id.endsWith('-flash');
    return {
      id, name: flash ? 'Seedance 2.6 Flash' : 'Seedance 2.6', provider: 'replicate', category: 'video',
      inputModalities: ['text', 'image'],
      videoCapability: {
        operations: ['text-to-video', 'image-to-video', 'video-to-video'],
        ratios: ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9', 'adaptive'], defaultRatio: '16:9',
        minDuration: 4, maxDuration: 30, defaultDuration: 5, automaticDurationValue: -1,
        resolutions: flash ? ['720p', '1080p'] : ['720p', '4k'], defaultResolution: '720p',
        supportsAudio: true, supportsStandaloneAudio: false, supportsKeyframes: true, allowFrameAndReferenceMix: false,
        maxImageReferences: 30, maxVideoReferences: 10, maxAudioReferences: 10,
        inputConstraints: {
          referenceVideo: { totalDurationSeconds: { max: 30 } },
          referenceAudio: { totalDurationSeconds: { max: 30 } },
        },
      },
      executionProfile: profile(id, {
        prompt: '{{prompt}}', image: '{{firstImage}}', last_frame_image: '{{lastImage}}',
        reference_images: '{{referenceImageUrls}}', reference_videos: '{{referenceVideoUrls}}',
        reference_audios: '{{referenceAudioUrls}}', aspect_ratio: '{{aspectRatio}}',
        resolution: '{{resolution}}', duration: '{{duration}}', generate_audio: '{{generateAudio}}',
      }, 'output'),
    };
  }),
  {
    id: 'kwaivgi/kling-v4.5-preview', name: 'Kling 4.5 Preview', provider: 'replicate', category: 'video',
    inputModalities: ['text', 'image'],
    videoCapability: {
      operations: ['text-to-video', 'image-to-video'], ratios: ['16:9', '9:16', '1:1', '21:9'], defaultRatio: '16:9',
      minDuration: 3, maxDuration: 45, defaultDuration: 5, resolutions: ['480p', '1080p'], defaultResolution: '1080p',
      promptMaxCharacters: 52_000, promptMaxNonAsciiCharacters: 22_000, inputConstraints: { promptMinCharacters: 1 },
      supportsKeyframes: true, allowFrameAndReferenceMix: false, maxImageReferences: 2, maxVideoReferences: 0, maxAudioReferences: 0,
    },
    executionProfile: profile('kwaivgi/kling-v4.5-preview', {
      prompt: '{{prompt}}', start_image: '{{firstImage}}', end_image: '{{lastImage}}',
      aspect_ratio: '{{aspectRatio}}', resolution: '{{resolution}}', duration: '{{duration}}',
    }, 'output'),
  },
  ...['alibaba/wan-3', 'alibaba/wan-3-prime'].map((id): ProviderModelSelection => ({
    id, name: id.endsWith('-prime') ? 'Wan 3.0 Prime' : 'Wan 3.0', provider: 'replicate', category: 'video',
    inputModalities: ['text', 'image'],
    videoCapability: {
      operations: ['text-to-video', 'image-to-video'], ratios: ['adaptive', '16:9', '9:16', '1:1', '4:3', '3:4'], defaultRatio: 'adaptive',
      minDuration: 2, maxDuration: 30, defaultDuration: 5, resolutions: ['480p', '720p', '1080p'], defaultResolution: '1080p',
      supportsKeyframes: true, allowFrameAndReferenceMix: false, maxImageReferences: 1, maxVideoReferences: 0, maxAudioReferences: 0,
      inputConstraints: { promptMinCharacters: 1 },
    },
    executionProfile: profile(id, {
      prompt: '{{prompt}}', image: '{{firstImage}}', resolution: '{{resolution}}', duration: '{{duration}}', aspect_ratio: '{{aspectRatio}}',
    }, 'output'),
  })),
  {
    id: 'pixverse/pixverse-v7', name: 'PixVerse V7', provider: 'replicate', category: 'video', inputModalities: ['text', 'image'],
    videoCapability: {
      operations: ['text-to-video', 'image-to-video', 'video-to-video'],
      ratios: ['16:9', '4:3', '3:2', '21:9', '1:1', '9:16', '3:4', '2:3'], defaultRatio: '16:9',
      minDuration: 1, maxDuration: 60, defaultDuration: 5, resolutions: ['480p', '720p', '1080p', '2k'], defaultResolution: '720p',
      supportsAudio: true, supportsStandaloneAudio: false, supportsKeyframes: true, allowFrameAndReferenceMix: false,
      maxImageReferences: 30, maxVideoReferences: 5, maxAudioReferences: 5,
      inputConstraints: { promptMinCharacters: 1, referenceVideo: { totalDurationSeconds: { min: 3, max: 30 } },
        referenceAudio: { totalDurationSeconds: { min: 3, max: 30 } } },
    },
    executionProfile: profile('pixverse/pixverse-v7', {
      prompt: '{{prompt}}', image: '{{firstImage}}', reference_images: '{{referenceImageUrls}}',
      reference_videos: '{{referenceVideoUrls}}', reference_audios: '{{referenceAudioUrls}}',
      aspect_ratio: '{{aspectRatio}}', quality: '{{resolution}}', duration: '{{duration}}', generate_audio_switch: '{{generateAudio}}',
    }, 'output'),
  },
  ...['flux-schnell', 'flux-dev'].map((id): ProviderModelSelection => {
    const slug = 'black-forest-labs/' + id;
    return {
      id: slug, name: id === 'flux-dev' ? 'FLUX.1 Dev' : 'FLUX.1 Schnell',
      provider: 'replicate', category: 'image', inputModalities: ['text'],
      imageCapability: { ratios: [...RATIOS], defaultRatio: '1:1', supportsBatch: true, maxBatchCount: 4,
        supportsImageReference: false, maxImageReferences: 0 },
      executionProfile: profile(slug, { prompt: '{{prompt}}', aspect_ratio: '{{aspectRatio}}', num_outputs: '{{n}}' }, 'output.*'),
    };
  }),
  ...['veo-3.1', 'veo-3.1-fast'].map((id): ProviderModelSelection => {
    const slug = 'google/' + id;
    return {
      id: slug, name: id.endsWith('-fast') ? 'Veo 3.1 Fast · 文生视频' : 'Veo 3.1 · 文生视频',
      provider: 'replicate', category: 'video', inputModalities: ['text'],
      videoCapability: { operations: ['text-to-video'], ratios: ['16:9', '9:16'], defaultRatio: '16:9',
        durations: [4, 6, 8], defaultDuration: 8, resolutions: ['720p', '1080p'], defaultResolution: '1080p',
        maxImageReferences: 0, maxVideoReferences: 0, maxAudioReferences: 0,
        supportsAudio: true, inputConstraints: { promptMinCharacters: 1 } },
      executionProfile: profile(slug, { prompt: '{{prompt}}', aspect_ratio: '{{aspectRatio}}', duration: '{{duration}}',
        resolution: '{{resolution}}', generate_audio: '{{generateAudio}}' }, 'output'),
    };
  }),
];
