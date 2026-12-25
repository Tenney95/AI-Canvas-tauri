/**
 * ai/providers/martllmModelManifest — MartLLM 图片与视频模型清单与执行协议。
 * 图片同步返回（b64_json），视频为异步任务：提交后轮询 /video/generations/{id}，
 * 结果 results[].url 与连接同源，需带同一个 Key 下载（fetchUrl）。
 * 模型与参数以公开目录 GET https://api.martllm.com/v1/models/<id> 的 parameters 为准；
 * 参考图与首尾帧接受 https 链接或 data: URI，本地素材直接内联，不经图床。
 * 文档：https://martllm.com/docs/media
 */
import type { ProviderModelSelection } from '../../../types';
import type { NormalizedModelExecutionProtocol, ProtocolJsonValue } from '../../../types/aiTypes';

export const MARTLLM_BASE_URL = 'https://api.martllm.com/v1';

function martllmImage(fields: Record<string, ProtocolJsonValue>): NormalizedModelExecutionProtocol {
  return {
    version: 2, mode: 'sync', auth: { type: 'bearer' },
    submit: { method: 'POST', path: '/images/generations', bodyEncoding: 'json',
      body: { model: '{{model}}', prompt: '{{prompt}}', ...fields, response_format: 'b64_json' } },
    response: { type: 'json', errorPath: 'error.message',
      result: { base64Path: 'data.*.b64_json', mimeType: 'image/png' } },
  };
}

function martllmVideo(fields: Record<string, ProtocolJsonValue> = {}): NormalizedModelExecutionProtocol {
  return {
    version: 2, mode: 'async', auth: { type: 'bearer' },
    submit: { method: 'POST', path: '/video/generations', bodyEncoding: 'json',
      body: {
        model: '{{model}}', prompt: '{{prompt}}', aspect_ratio: '{{aspectRatio}}',
        resolution: '{{resolution}}', duration_seconds: '{{duration}}', audio: '{{generateAudio}}', ...fields,
      } },
    response: { type: 'json', taskIdPath: 'id', errorPath: 'error.message' },
    poll: {
      method: 'GET', path: '/video/generations/{{submit.id}}',
      // 文档建议每 5–10 秒查询一次；failed / canceled / expired 均不计费。
      intervalMs: 5_000, maxDurationMs: 3_600_000,
      retry: {
        httpStatuses: [408, 429, 500, 502, 503, 504],
        maxRetries: 5, backoff: 'exponential', maxDelayMs: 60_000,
        honorRetryAfter: true, retryNetworkErrors: true,
      },
      response: { statusPath: 'status', successValues: ['succeeded'],
        failureValues: ['failed', 'canceled', 'expired'],
        result: { urlPath: 'results.*.url', mimeType: 'video/mp4', fetchUrl: true },
        errorPath: 'error.message' },
    },
  };
}

const BANANA_RATIOS = ['1:1', '3:2', '2:3', '16:9', '9:16', '21:9', '3:4', '4:3', '4:5', '5:4', '1:4', '4:1'];

// Seedream 4.5 只接受这五个像素尺寸（目录 size 枚举）。
const SEEDREAM_PIXELS = {
  '1K': {
    '1:1': [1024, 1024], '4:3': [1024, 768], '3:4': [768, 1024], '3:2': [1536, 1024], '2:3': [1024, 1536],
  },
} as const;

const videoCapability = () => ({
  resolutions: ['480p', '720p', '1080p'], defaultResolution: '720p',
  ratios: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'], defaultRatio: '16:9',
  minDuration: 2, maxDuration: 45, defaultDuration: 5,
  supportsAudio: true, supportsStandaloneAudio: false,
  inputConstraints: { promptMinCharacters: 1 },
});

export const MARTLLM_MODEL_MANIFEST: readonly ProviderModelSelection[] = [
  {
    id: 'google/nano-banana-2', name: 'Nano Banana 2', provider: 'martllm', category: 'image',
    inputModalities: ['text'],
    description: '文生图，1K / 2K / 4K，比例 1:4 到 4:1。',
    imageCapability: {
      resolutions: ['1K', '2K', '4K'], defaultResolution: '1K',
      ratios: BANANA_RATIOS, defaultRatio: '16:9',
      supportsImageReference: false, maxImageReferences: 0, supportsDataUrlReference: false,
      supportsBatch: false, maxBatchCount: 1,
    },
    executionProfile: { preset: 'custom',
      protocol: martllmImage({ aspect_ratio: '{{aspectRatio}}', resolution: '{{imageSize}}' }) },
  },
  {
    id: 'google/nano-banana-2-edit', name: 'Nano Banana 2 Edit', provider: 'martllm', category: 'image',
    inputModalities: ['text', 'image'],
    description: '按提示词改图或多图合成，最多 14 张参考图，本地图片直接内联发送。',
    imageCapability: {
      resolutions: ['1K', '2K', '4K'], defaultResolution: '1K',
      ratios: ['auto', ...BANANA_RATIOS], defaultRatio: 'auto',
      supportsImageReference: true, minImageReferences: 1, maxImageReferences: 14,
      supportsDataUrlReference: true, supportsBatch: false, maxBatchCount: 1,
    },
    executionProfile: { preset: 'custom', protocol: martllmImage({
      aspect_ratio: '{{aspectRatio}}', resolution: '{{imageSize}}', input_images: '{{inlineReferences}}',
    }) },
  },
  {
    id: 'bytedance/seedream-4.5', name: 'Seedream 4.5', provider: 'martllm', category: 'image',
    inputModalities: ['text'],
    description: '文生图，五个固定像素尺寸。',
    imageCapability: {
      resolutions: ['1K'], defaultResolution: '1K', dimensionPresets: SEEDREAM_PIXELS,
      ratios: Object.keys(SEEDREAM_PIXELS['1K']), defaultRatio: '1:1',
      supportsImageReference: false, maxImageReferences: 0, supportsDataUrlReference: false,
      supportsBatch: false, maxBatchCount: 1,
    },
    executionProfile: { preset: 'custom', protocol: martllmImage({ size: '{{size}}' }) },
  },
  {
    id: 'alibaba/happy-wan/text-to-video', name: 'HappyWan', provider: 'martllm', category: 'video',
    inputModalities: ['text'],
    description: '文生视频，2–45 秒，480p / 720p / 1080p，可同时生成音频。',
    videoCapability: {
      ...videoCapability(), operations: ['text-to-video'],
      supportsKeyframes: false, maxImageReferences: 0, maxVideoReferences: 0, maxAudioReferences: 0,
    },
    executionProfile: { preset: 'custom', protocol: martllmVideo() },
  },
  {
    id: 'alibaba/happy-wan/image-to-video', name: 'HappyWan Frames', provider: 'martllm', category: 'video',
    inputModalities: ['text', 'image'],
    description: '首帧生视频，可加尾帧，2–45 秒；本地帧图直接内联发送。',
    videoCapability: {
      ...videoCapability(), operations: ['image-to-video'], requiresReference: true,
      supportsKeyframes: true, allowFrameAndReferenceMix: false,
      maxImageReferences: 2, maxVideoReferences: 0, maxAudioReferences: 0,
    },
    executionProfile: { preset: 'custom', protocol: martllmVideo({
      image_url: '{{firstImage}}', end_image_url: '{{lastImage}}',
    }) },
  },
];
