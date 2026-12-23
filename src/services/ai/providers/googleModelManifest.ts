/**
 * ai/providers/googleModelManifest — Google 官方模型清单与执行协议。
 * 声明 Gemini 文本、图片（Nano Banana）、视频（Omni / Veo）与 TTS 模型，
 * 以及各自走 openai 兼容端点或 interactions / predictLongRunning 的声明式协议
 * （含鉴权、请求体映射、轮询与结果抽取）。
 */
import type { ProviderModelSelection } from '../../../types';
import type { ImageModelCapability, NormalizedModelExecutionProtocol } from '../../../types/aiTypes';
import { getImageSizePresets } from '../modelSizeProfiles';
import { getImageCapabilityTemplate } from '../modelCapabilityTemplates';

export const GOOGLE_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai';

const GOOGLE_API_KEY_AUTH = { type: 'header' as const, name: 'x-goog-api-key' };

const googleInteractionProtocol = (
  mediaType: 'image' | 'video',
  fixedImageSize?: string,
): NormalizedModelExecutionProtocol => ({
  version: 2,
  mode: 'sync',
  auth: GOOGLE_API_KEY_AUTH,
  submit: {
    method: 'POST',
    path: '/v1beta/interactions',
    pathMode: 'origin',
    bodyEncoding: 'json',
    body: {
      model: '{{model}}',
      input: '{{prompt}}',
      response_format: {
        type: mediaType,
        aspect_ratio: '{{aspectRatio}}',
        ...(mediaType === 'image'
          ? { image_size: fixedImageSize ?? '{{imageSize}}' }
          : {}),
      },
    },
  },
  response: {
    type: 'json',
    result: {
      base64Path: 'steps.*.content.*.data',
      mimeType: mediaType === 'image' ? 'image/png' : 'video/mp4',
    },
    errorPath: 'error.message',
  },
});

const GOOGLE_TTS_PROTOCOL: NormalizedModelExecutionProtocol = {
  version: 2,
  mode: 'sync',
  auth: GOOGLE_API_KEY_AUTH,
  submit: {
    method: 'POST',
    path: '/v1beta/interactions',
    pathMode: 'origin',
    bodyEncoding: 'json',
    body: {
      model: '{{model}}',
      input: '{{prompt}}',
      response_format: { type: 'audio' },
      generation_config: {
        speech_config: [{ voice: 'Kore' }],
      },
    },
  },
  response: {
    type: 'json',
    result: {
      base64Path: 'steps.*.content.*.data',
      mimeType: 'audio/wav',
      base64Transform: {
        type: 'pcm-s16le-to-wav',
        sampleRate: 24_000,
        channels: 1,
      },
    },
    errorPath: 'error.message',
  },
};

const GOOGLE_VEO_PROTOCOL: NormalizedModelExecutionProtocol = {
  version: 2,
  mode: 'async',
  auth: GOOGLE_API_KEY_AUTH,
  submit: {
    method: 'POST',
    path: '/v1beta/models/{{model}}:predictLongRunning',
    pathMode: 'origin',
    bodyEncoding: 'json',
    body: {
      instances: [{ prompt: '{{prompt}}' }],
      parameters: { aspectRatio: '{{aspectRatio}}' },
    },
  },
  response: {
    type: 'json',
    taskIdPath: 'name',
    errorPath: 'error.message',
  },
  poll: {
    method: 'GET',
    path: '/v1beta/{{submit.name}}',
    pathMode: 'origin',
    response: {
      statusPath: 'done',
      successValues: ['true'],
      failureValues: ['failed', 'error', 'cancelled'],
      result: {
        urlPath: 'response.generateVideoResponse.generatedSamples.*.video.uri',
        mimeType: 'video/mp4',
        fetchUrl: true,
      },
      errorPath: 'error.message',
    },
    intervalMs: 10_000,
    maxDurationMs: 3_600_000,
    retry: {
      httpStatuses: [408, 429, 500, 502, 503, 504],
      maxRetries: 5,
      backoff: 'exponential',
      maxDelayMs: 60_000,
      honorRetryAfter: true,
      retryNetworkErrors: true,
    },
  },
};

export const GOOGLE_IMAGE_PROTOCOL = googleInteractionProtocol('image');
const GOOGLE_IMAGE_LITE_PROTOCOL = googleInteractionProtocol('image', '1K');
const GOOGLE_OMNI_VIDEO_PROTOCOL = googleInteractionProtocol('video');
const GOOGLE_PRO_IMAGE_DIMENSIONS = getImageSizePresets('google-gemini-3-pro');

// https://ai.google.dev/gemini-api/docs/generate-content/image-generation#aspect-ratios-and-image-size
const GOOGLE_NANO_BANANA_3_SIZES = ['1K', '2K', '4K', '8K'];
const GOOGLE_NANO_BANANA_3_BASE_PIXELS = {
  '1:1': [1024, 1024, 2048, 2048], '1:4': [512, 2048, 1024, 4096],
  '1:8': [352, 2816, 704, 5632], '2:3': [832, 1248, 1664, 2496],
  '3:2': [1248, 832, 2496, 1664], '3:4': [864, 1152, 1752, 2336],
  '4:1': [2048, 512, 4096, 1024], '4:3': [1152, 864, 2336, 1752],
  '4:5': [895, 1120, 1817, 2272], '5:4': [1120, 895, 2272, 1817],
  '8:1': [2816, 352, 5632, 704], '9:16': [756, 1344, 1530, 2720],
  '16:9': [1344, 756, 2720, 1530], '21:9': [1493, 640, 3061, 1312],
} as const;
export const GOOGLE_NANO_BANANA_3_DIMENSIONS = Object.fromEntries(
  GOOGLE_NANO_BANANA_3_SIZES.map((size, index) => [size, Object.fromEntries(
    Object.entries(GOOGLE_NANO_BANANA_3_BASE_PIXELS).map(([ratio, [w1, h1, w2, h2]]) => [
      ratio, (index === 0 ? [w1, h1] : [w2 * 2 ** (index - 1), h2 * 2 ** (index - 1)]) as [number, number],
    ]),
  )]),
);

const GOOGLE_NANO_BANANA_3_PROTOCOL: NormalizedModelExecutionProtocol = {
  version: 2,
  mode: 'sync',
  auth: GOOGLE_API_KEY_AUTH,
  submit: {
    method: 'POST',
    path: '/v1beta/models/{{model}}:generateContent',
    pathMode: 'origin',
    bodyEncoding: 'json',
    body: {
      contents: [{ role: 'user', parts: '{{googleImageParts}}' }],
      generationConfig: {
        responseModalities: ['IMAGE'],
        imageConfig: { aspectRatio: '{{aspectRatio}}', imageSize: '{{imageSize}}', background: '{{imageBackground}}' },
        // The provider defaults to JPEG for opaque outputs. Keep the response MIME and bytes aligned.
        responseFormat: { image: { mimeType: 'IMAGE_PNG' } },
      },
    },
  },
  response: {
    type: 'json',
    result: { base64Path: 'candidates.*.content.parts.*.inlineData.data', mimeType: 'image/png' },
    errorPath: 'error.message',
  },
};

export const GOOGLE_NANO_BANANA_3_LAYER_MODE = 'gemini-nano-banana-3-layers';
export const GOOGLE_LAYER_INSTRUCTION = 'Decompose the input into 3–6 full-canvas registered PNG layers in back-to-front order. Return the fully inpainted opaque background first, then isolated foreground layers with transparent backgrounds. Keep the original positions, scale, and canvas size; do not crop or recenter any layer.';
const GOOGLE_NANO_BANANA_3_LAYERS_PROTOCOL: NormalizedModelExecutionProtocol = {
  ...GOOGLE_NANO_BANANA_3_PROTOCOL,
  submit: {
    ...GOOGLE_NANO_BANANA_3_PROTOCOL.submit,
    // This catalog choice is a local workflow alias; on the wire it is the same official model.
    path: '/v1beta/models/gemini-nano-banana-3:generateContent',
    body: {
      systemInstruction: { parts: [{ text: GOOGLE_LAYER_INSTRUCTION }] },
      contents: [{ role: 'user', parts: '{{googleImageParts}}' }],
      generationConfig: {
        responseModalities: ['TEXT', 'IMAGE'],
        thinkingConfig: { thinkingLevel: 'HIGH', includeThoughts: false },
        imageConfig: { aspectRatio: '{{aspectRatio}}', imageSize: '{{imageSize}}', background: 'AUTO' },
        responseFormat: { image: { mimeType: 'IMAGE_PNG' } },
      },
    },
  },
  response: {
    type: 'json',
    result: { base64Path: 'candidates.0.content.parts.*.inlineData.data', mimeType: 'image/png' },
    errorPath: 'error.message',
  },
};

export const GOOGLE_MODEL_MANIFEST: readonly ProviderModelSelection[] = [
  {
    id: 'gemini-3.6-flash',
    name: 'Gemini 3.6 Flash',
    category: 'text',
    provider: 'google',
    description: 'Google 官方生产级文本与多模态模型',
    executionProfile: { preset: 'openai-chat' },
  },
  {
    id: 'gemini-3.5-flash-lite',
    name: 'Gemini 3.5 Flash-Lite',
    category: 'text',
    provider: 'google',
    description: 'Google 官方低延迟、低成本文本模型',
    executionProfile: { preset: 'openai-chat' },
  },
  ...([
    { id: 'gemini-3.1-flash-lite-image', name: 'Gemini 3.1 Flash Lite Image', protocol: GOOGLE_IMAGE_LITE_PROTOCOL,
      imageCapability: undefined },
    { id: 'gemini-3.1-flash-image', name: 'Gemini 3.1 Flash Image', protocol: GOOGLE_IMAGE_PROTOCOL,
      imageCapability: undefined },
    { id: 'gemini-3-pro-image', name: 'Gemini 3 Pro Image', protocol: GOOGLE_IMAGE_PROTOCOL,
      imageCapability: getImageCapabilityTemplate('nano-banana-pro', {
        ratios: Object.keys(GOOGLE_PRO_IMAGE_DIMENSIONS['1K']),
        dimensionPresets: GOOGLE_PRO_IMAGE_DIMENSIONS,
        // 当前 Interactions 合同只有文本 input；图片参考仍由显式原生快速模板配置。
        supportsImageReference: false, maxImageReferences: undefined, supportsDataUrlReference: undefined,
      }) },
  ] satisfies Array<{
    id: string;
    name: string;
    protocol: NormalizedModelExecutionProtocol;
    imageCapability?: ImageModelCapability;
  }>).map(({ id, name, protocol, imageCapability }) => ({
    id,
    name,
    category: 'image' as const,
    provider: 'google',
    description: 'Google 官方 Nano Banana 图片生成模型（当前接入文生图）',
    imageCapability,
    executionProfile: {
      preset: 'custom' as const,
      protocol,
    },
  })),
  {
    id: 'gemini-nano-banana-3',
    name: 'Gemini Nano Banana 3',
    category: 'image',
    provider: 'google',
    description: 'Google 官方文生图和参考图编辑模型，支持 8K 与透明背景',
    imageCapability: {
      resolutions: GOOGLE_NANO_BANANA_3_SIZES,
      defaultResolution: '1K',
      ratios: Object.keys(GOOGLE_NANO_BANANA_3_BASE_PIXELS),
      defaultRatio: '1:1',
      dimensionPresets: GOOGLE_NANO_BANANA_3_DIMENSIONS,
      backgrounds: ['AUTO', 'OPAQUE', 'TRANSPARENT'],
      defaultBackground: 'AUTO',
      supportsBatch: false,
      maxBatchCount: 1,
      supportsImageReference: true,
      maxImageReferences: 14,
      supportsDataUrlReference: true,
    },
    executionProfile: { preset: 'custom', protocol: GOOGLE_NANO_BANANA_3_PROTOCOL },
  },
  {
    id: GOOGLE_NANO_BANANA_3_LAYER_MODE,
    name: 'Gemini Nano Banana 3（分层编辑）',
    category: 'image',
    provider: 'google',
    description: '对一张参考图拆分背景和前景，可在合成编辑器中调整图层',
    imageCapability: {
      // Keep 3–6 simultaneous layers within the editor's local source-image budget.
      resolutions: ['1K', '2K'], defaultResolution: '1K',
      ratios: Object.keys(GOOGLE_NANO_BANANA_3_BASE_PIXELS), defaultRatio: '1:1',
      dimensionPresets: GOOGLE_NANO_BANANA_3_DIMENSIONS,
      supportsBatch: false, maxBatchCount: 1, outputCountRange: { min: 3, max: 6 },
      supportsImageReference: true, minImageReferences: 1, maxImageReferences: 1, supportsDataUrlReference: true,
    },
    executionProfile: { preset: 'custom', protocol: GOOGLE_NANO_BANANA_3_LAYERS_PROTOCOL },
  },
  {
    id: 'gemini-omni-flash-preview',
    name: 'Gemini Omni Flash Video（文生视频）',
    category: 'video',
    provider: 'google',
    description: 'Google 官方原生多模态视频模型，当前接入文生视频',
    executionProfile: { preset: 'custom', protocol: GOOGLE_OMNI_VIDEO_PROTOCOL },
  },
  {
    id: 'veo-3.1-generate-preview',
    name: 'Veo 3.1（文生视频）',
    category: 'video',
    provider: 'google',
    description: 'Google 官方高质量异步视频生成模型，自动鉴权下载结果',
    executionProfile: { preset: 'custom', protocol: GOOGLE_VEO_PROTOCOL },
  },
  {
    id: 'gemini-3.1-flash-tts-preview',
    name: 'Gemini 3.1 Flash TTS（Kore / WAV）',
    category: 'audio',
    provider: 'google',
    description: 'Google 官方语音生成模型，24kHz 单声道 PCM 自动封装为 WAV',
    executionProfile: { preset: 'custom', protocol: GOOGLE_TTS_PROTOCOL },
  },
];
