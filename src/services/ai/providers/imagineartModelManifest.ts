/**
 * ai/providers/imagineartModelManifest — ImagineArt 官方模型清单与执行协议。
 * 图片与视频都是异步任务：提交后轮询生成状态，结果在 data.images / data.videos。
 * 模型与参数以公开目录 GET https://api.imagine.art/v1/models 为准；
 * 只声明目录里确有的输入字段，多传字段接口会直接报 400。
 */
import type { ProviderModelSelection } from '../../../types';
import type { NormalizedModelExecutionProtocol, ProtocolJsonValue } from '../../../types/aiTypes';

export const IMAGINEART_BASE_URL = 'https://api.imagine.art/v1';

function imagineartTask(kind: 'image' | 'video', input: ProtocolJsonValue): NormalizedModelExecutionProtocol {
  return {
    version: 2, mode: 'async', auth: { type: 'bearer' },
    submit: { method: 'POST', path: `/${kind}/generate`, bodyEncoding: 'json',
      body: { model: '{{model}}', input } },
    response: { type: 'json', taskIdPath: 'data.id', errorPath: 'message' },
    poll: {
      method: 'GET', path: '/generations/{{submit.data.id}}/status',
      // 官方文档建议图片约 3 秒、视频约 5 秒轮询一次，约 10 分钟后放弃。
      intervalMs: kind === 'image' ? 3_000 : 5_000, maxDurationMs: 600_000,
      retry: {
        httpStatuses: [408, 429, 500, 502, 503, 504],
        maxRetries: 5, backoff: 'exponential', maxDelayMs: 60_000,
        honorRetryAfter: true, retryNetworkErrors: true,
      },
      response: { statusPath: 'data.status', successValues: ['completed'], failureValues: ['failed'],
        result: { urlPath: kind === 'image' ? 'data.images.*.url' : 'data.videos.*.url' },
        errorPath: 'message' },
    },
  };
}

const imageInput = (extra: Record<string, ProtocolJsonValue> = {}): ProtocolJsonValue => ({
  prompt: '{{prompt}}', aspect_ratio: '{{aspectRatio}}', ...extra,
});

const videoInput = (extra: Record<string, ProtocolJsonValue> = {}): ProtocolJsonValue => ({
  prompt: '{{prompt}}', aspect_ratio: '{{aspectRatio}}', resolution: '{{resolution}}',
  duration: '{{duration}}', generate_audio: '{{generateAudio}}', ...extra,
});

const videoCapability = () => ({
  resolutions: ['480P', '720P', '1080P'], defaultResolution: '720P',
  ratios: ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'], defaultRatio: '16:9',
  minDuration: 2, maxDuration: 45, defaultDuration: 5,
  supportsAudio: true, supportsStandaloneAudio: false, promptMaxCharacters: 2_000,
  inputConstraints: { promptMinCharacters: 1 },
});

export const IMAGINEART_MODEL_MANIFEST: readonly ProviderModelSelection[] = [
  {
    id: 'imagineart-2.0', name: 'ImagineArt 2.0', provider: 'imagineart', category: 'image',
    inputModalities: ['text'],
    description: 'ImagineArt 官方文生图，文字与版式较准。',
    imageCapability: {
      ratios: ['1:1', '9:16', '16:9', '4:3', '3:4', '2:3', '3:2', '21:9', '4:5', '5:4'],
      defaultRatio: '16:9', promptMaxCharacters: 2_000,
      supportsImageReference: false, maxImageReferences: 0, supportsDataUrlReference: false,
      supportsBatch: false, maxBatchCount: 1,
    },
    executionProfile: { preset: 'custom', protocol: imagineartTask('image', imageInput()) },
  },
  {
    id: 'imagineart-2.0-edit', name: 'ImagineArt 2.0 Edit', provider: 'imagineart', category: 'image',
    inputModalities: ['text', 'image'],
    description: '按提示词改图，参考图须为公开 HTTPS 地址，最多 3 张。',
    imageCapability: {
      ratios: ['auto', '1:1', '9:16', '16:9', '4:3', '3:4', '2:3', '3:2', '21:9', '4:5', '5:4'],
      defaultRatio: 'auto', promptMaxCharacters: 2_000,
      supportsImageReference: true, minImageReferences: 1, maxImageReferences: 3,
      supportsDataUrlReference: false, supportsBatch: false, maxBatchCount: 1,
    },
    executionProfile: { preset: 'custom',
      protocol: imagineartTask('image', imageInput({ image_urls: '{{imageUrls}}' })) },
  },
  {
    id: 'imagineart-1.5-pro', name: 'ImagineArt 1.5 Pro', provider: 'imagineart', category: 'image',
    inputModalities: ['text'],
    description: 'ImagineArt 官方文生图，细节与质感优先。',
    imageCapability: {
      ratios: ['1:1', '9:16', '16:9', '4:3', '3:4', '1:3', '3:1', '2:3', '3:2'],
      defaultRatio: '16:9', promptMaxCharacters: 2_000,
      supportsImageReference: false, maxImageReferences: 0, supportsDataUrlReference: false,
      supportsBatch: false, maxBatchCount: 1,
    },
    executionProfile: { preset: 'custom', protocol: imagineartTask('image', imageInput()) },
  },
  {
    id: 'gpt-image-2.0', name: 'GPT Image 2', provider: 'imagineart', category: 'image',
    inputModalities: ['text'],
    description: '经 ImagineArt 调用的 GPT Image 2 文生图。',
    imageCapability: {
      resolutions: ['1K'], defaultResolution: '1K',
      ratios: ['1:1', '4:3', '3:4', '3:2', '16:9', '9:16', '21:9', '2:3', '4:5'],
      defaultRatio: '16:9', promptMaxCharacters: 2_000,
      supportsImageReference: false, maxImageReferences: 0, supportsDataUrlReference: false,
      supportsBatch: false, maxBatchCount: 1,
    },
    executionProfile: { preset: 'custom',
      protocol: imagineartTask('image', imageInput({ resolution: '{{imageSize}}' })) },
  },
  {
    id: 'grok-imagine-2.0', name: 'Grok Imagine 2.0', provider: 'imagineart', category: 'image',
    inputModalities: ['text'],
    description: '经 ImagineArt 调用的 Grok Imagine 2.0 文生图。',
    imageCapability: {
      resolutions: ['1k', '2k'], defaultResolution: '1k',
      ratios: ['auto', '1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'],
      defaultRatio: 'auto', promptMaxCharacters: 2_000,
      supportsImageReference: false, maxImageReferences: 0, supportsDataUrlReference: false,
      supportsBatch: false, maxBatchCount: 1,
    },
    executionProfile: { preset: 'custom',
      protocol: imagineartTask('image', imageInput({ resolution: '{{imageSize}}' })) },
  },
  {
    id: 'happy-wan', name: 'Happy Wan', provider: 'imagineart', category: 'video',
    inputModalities: ['text'],
    description: '文生视频，2–45 秒，可同时生成音频。',
    videoCapability: {
      ...videoCapability(), operations: ['text-to-video'],
      supportsKeyframes: false, maxImageReferences: 0, maxVideoReferences: 0, maxAudioReferences: 0,
    },
    executionProfile: { preset: 'custom', protocol: imagineartTask('video', videoInput()) },
  },
  {
    id: 'happy-wan-frames', name: 'Happy Wan Frames', provider: 'imagineart', category: 'video',
    inputModalities: ['text', 'image'],
    description: '首帧生视频，可加尾帧；帧图须为公开 HTTPS 地址，2–45 秒。',
    videoCapability: {
      ...videoCapability(), operations: ['image-to-video'], requiresReference: true,
      supportsKeyframes: true, allowFrameAndReferenceMix: false,
      maxImageReferences: 2, maxVideoReferences: 0, maxAudioReferences: 0,
    },
    executionProfile: { preset: 'custom', protocol: imagineartTask('video', videoInput({
      image_url: '{{firstImage}}', end_image_url: '{{lastImage}}',
    })) },
  },
];
