import type { ProviderModelSelection } from '../../../types';
import type { ImageModelCapability, ModelExecutionProfile, NormalizedModelExecutionProtocol, ProtocolJsonValue } from '../../../types/aiTypes';
import { isLocalMediaUrl } from '../../../utils/mediaUrl';
import { configValuesEqual } from '../../configPatch';
import { comparableProtocol } from '../modelProtocol';
import { getImageSizePresets } from '../modelSizeProfiles';
import { GOOGLE_NANO_BANANA_3_DIMENSIONS } from './googleModelManifest';
import { sandPublicUrl } from './sandVideoContract';

const GPT = 'gpt-image-2.6';
const GROK = 'grok-imagine-image-2.0';
const SEEDREAM = 'doubao-seedream-5-5-261028';
const MUSE = 'muse-image-2.0';
const BANANA = 'gemini-nano-banana-3';

function imageProfile(submit: NormalizedModelExecutionProtocol['submit']): ModelExecutionProfile {
  return { preset: 'custom', protocol: {
    version: 2, mode: 'sync', auth: { type: 'bearer' }, submit,
    response: { type: 'json', errorPath: 'error.message',
      result: { urlPath: 'data.*.url', base64Path: 'data.*.b64_json', mimeType: 'image/png' } },
  } };
}

function generate(fields: Record<string, ProtocolJsonValue>): ModelExecutionProfile {
  return imageProfile({ method: 'POST', path: '/images/generations', bodyEncoding: 'json',
    body: { model: '{{model}}', prompt: '{{prompt}}', ...fields } });
}

function image(id: string, name: string, description: string, capability: ImageModelCapability,
  executionProfile: ModelExecutionProfile): ProviderModelSelection {
  return {
    id, name, description, provider: 'next-router', category: 'image', executionProfile,
    inputModalities: capability.supportsImageReference ? ['text', 'image'] : ['text'],
    imageCapability: { supportsBatch: false, ...capability },
  };
}

type Dimensions = NonNullable<ImageModelCapability['dimensionPresets']>;

function pixelOptions(dimensionPresets: Dimensions, defaultResolution: string, defaultRatio = 'auto') {
  return {
    resolutions: Object.keys(dimensionPresets), defaultResolution, dimensionPresets,
    ratios: [...(defaultRatio === 'auto' ? ['auto'] : []), ...Object.keys(dimensionPresets[defaultResolution])],
    defaultRatio,
  };
}

// Meta 按两边向上对齐到 16 后的总像素计，范围为 262144–4608000，比例限 1:4 至 4:1。
// https://dev.meta.ai/docs/muse-image
const musePixels: Dimensions = {
  '1K': {
    '1:1': [1024, 1024], '3:2': [1536, 1024], '2:3': [1024, 1536],
    '4:3': [1152, 864], '3:4': [864, 1152], '5:4': [1280, 1024], '4:5': [1024, 1280],
    '16:9': [1536, 864], '9:16': [864, 1536], '2:1': [1536, 768], '1:2': [768, 1536],
    '21:9': [1792, 768], '9:21': [768, 1792], '3:1': [1920, 640], '1:3': [640, 1920],
    '4:1': [2048, 512], '1:4': [512, 2048],
  },
  '2K': {
    '1:1': [2048, 2048], '3:2': [2304, 1536], '2:3': [1536, 2304],
    '4:3': [2304, 1728], '3:4': [1728, 2304], '5:4': [2240, 1792], '4:5': [1792, 2240],
    '16:9': [2560, 1440], '9:16': [1440, 2560], '2:1': [2880, 1440], '1:2': [1440, 2880],
    '21:9': [3024, 1296], '9:21': [1296, 3024], '3:1': [3456, 1152], '1:3': [1152, 3456],
    '4:1': [4096, 1024], '1:4': [1024, 4096],
  },
};

function museEdit(size: boolean) {
  return imageProfile({ method: 'POST', path: '/images/edits', bodyEncoding: 'multipart',
    body: { model: '{{model}}', prompt: '{{prompt}}', n: '1', ...(size ? { size: '{{size}}' } : {}),
      image: { $file: '{{imageUrls}}' } } });
}

// 请求路径和参考图按 NextLabs，分辨率和比例按各型号原厂规格。
export const NEXT_ROUTER_IMAGE_MODELS: readonly ProviderModelSelection[] = [
  image(GPT, 'GPT Image 2.6', '文生图或最多 4 张本机或公网 HTTPS 参考图，支持透明背景', {
    ...pixelOptions(getImageSizePresets('openai-gpt'), '1K'),
    qualities: ['auto', 'low', 'medium', 'high'], defaultQuality: 'auto',
    backgrounds: ['auto', 'transparent', 'opaque'], defaultBackground: 'auto',
    supportsImageReference: true, maxImageReferences: 4, supportsDataUrlReference: true,
  }, generate({ image: '{{imageUrls}}', size: '{{size}}', quality: '{{imageQuality}}',
    background: '{{imageBackground}}', output_format: 'png' })),
  image(BANANA, 'Nano Banana 3', '文生图或最多 14 张参考图，随请求提交图片', {
    ...pixelOptions(structuredClone(GOOGLE_NANO_BANANA_3_DIMENSIONS), '1K', '1:1'),
    supportsImageReference: true, maxImageReferences: 14, supportsDataUrlReference: true,
  }, { preset: 'custom', protocol: {
    version: 2, mode: 'sync', auth: { type: 'bearer' },
    submit: { method: 'POST', pathMode: 'origin', path: `/v1beta/models/${BANANA}:generateContent`,
      bodyEncoding: 'json', body: {
        contents: [{ parts: '{{googleImageParts}}' }],
        generationConfig: { responseModalities: ['IMAGE'],
          imageConfig: { aspectRatio: '{{aspectRatio}}', imageSize: '{{imageSize}}' } },
      } },
    response: { type: 'json', errorPath: 'error.message',
      result: { base64Path: 'candidates.0.content.parts.*.inlineData.data', mimeType: 'image/png' } },
  } }),
  image(GROK, 'Grok Imagine Image 2.0', '仅文生图', {
    resolutions: ['1K', '2K'], defaultResolution: '1K', defaultRatio: 'auto',
    ratios: ['auto', '1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '2:1', '1:2',
      '19.5:9', '9:19.5', '20:9', '9:20', '21:9', '5:2'],
    supportsImageReference: false,
  }, generate({ resolution: '{{imageSize}}', aspect_ratio: '{{aspectRatio}}' })),
  image(SEEDREAM, 'Seedream 5.5', '文生图或最多 10 张本机或公网 HTTPS 参考图', {
    ...pixelOptions(getImageSizePresets('volcengine-seedream-5-pro'), '2K'),
    supportsImageReference: true, maxImageReferences: 10, supportsDataUrlReference: true,
  }, generate({ image: '{{imageUrls}}', size: '{{size}}', watermark: false })),
  image(MUSE, 'Muse Image 2.0', '文生图或单张图片编辑', {
    ...pixelOptions(musePixels, '1K'), supportsImageReference: true, maxImageReferences: 1,
  }, museEdit(true)),
];

// 旧连接持久化了尺寸和完整协议。只替换原内置选项，用户收窄的候选、参考图上限等保留。
const previousSizes: Record<string, ImageModelCapability> = {
  [GPT]: pixelOptions({ '1K': { '1:1': [1024, 1024], '3:2': [1536, 1024], '2:3': [1024, 1536] } }, '1K'),
  [BANANA]: { resolutions: ['1K', '2K', '4K'], defaultResolution: '1K', defaultRatio: '1:1',
    ratios: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '5:4', '4:5', '21:9'] },
  [SEEDREAM]: { resolutions: ['1K', '2K'], defaultResolution: '2K' },
  [GROK]: { hasResolutionField: false },
  [MUSE]: { hasResolutionField: false },
};
const previousProfiles: Partial<Record<string, ModelExecutionProfile>> = {
  [SEEDREAM]: generate({ image: '{{imageUrls}}', size: '{{imageSize}}', watermark: false }),
  [GROK]: generate({}),
  [MUSE]: museEdit(false),
};
const sizeFields = ['resolutions', 'defaultResolution', 'ratios', 'defaultRatio', 'dimensionPresets', 'hasResolutionField'] as const;

export function resolveNextRouterImageContract(id: string, profile?: ModelExecutionProfile, declared?: ImageModelCapability) {
  const known = NEXT_ROUTER_IMAGE_MODELS.find((item) => item.id === id);
  if (!known?.imageCapability || !known.executionProfile) return undefined;
  const saved = comparableProtocol(profile);
  const current = !profile || !!saved && saved === comparableProtocol(known.executionProfile);
  if (!current && (!saved || saved !== comparableProtocol(previousProfiles[id]))) return undefined;
  const useDefaults = !declared || sizeFields.every((key) => declared[key] === undefined)
    || sizeFields.every((key) => configValuesEqual(declared[key], previousSizes[id][key]));
  if (!current && !useDefaults) return undefined;
  const overrides = { ...declared };
  if (useDefaults) for (const key of sizeFields) delete overrides[key];
  const imageCapability = useDefaults ? { ...known.imageCapability, ...overrides } : overrides;
  // 旧内置连接保存了 supportsDataUrlReference: false。仅在协议匹配时更新传输能力。
  const inlineLocalImages = id === GPT || id === SEEDREAM;
  if (inlineLocalImages) imageCapability.supportsDataUrlReference = true;
  return {
    executionProfile: known.executionProfile,
    imageCapability,
    inlineLocalImages,
    // size=auto 与具体像素互斥，只有默认档可直接交给模型决定画幅。
    autoRatioResolution: (id === GPT || id === MUSE) && imageCapability.ratios?.includes('1:1')
      && imageCapability.ratios.includes('auto') ? '1K' : undefined,
  };
}

export function nextRouterImageSizeVariables(id: string, imageSize: string, ratio: string, pixels: string) {
  return {
    imageSize: id === GROK ? imageSize.toLowerCase() : imageSize,
    size: ratio !== 'auto' ? pixels : id === SEEDREAM ? imageSize : 'auto',
  };
}

/** 图片与视频的本机参考图均使用 NextLabs CLI 的图片 data URL 格式。 */
export function assertNextRouterInlineImage(url: string): void {
  const length = url.length - url.indexOf(',') - 1;
  const invalidLength = url.endsWith('=') ? length % 4 !== 0 : length % 4 === 1;
  if (invalidLength || !/^data:image\/[\w.+-]+;base64,[a-z0-9+/]+={0,2}$/i.test(url)) {
    throw new Error('Next Router 无法读取参考图，请重新导入有效的图片文件');
  }
}

/** 仅切换本次提交，不改写连接里保存的编辑协议。 */
export function nextRouterImageProfile(id: string, references: readonly string[]): ModelExecutionProfile | undefined {
  if ((id === GPT || id === SEEDREAM) && references.some((url) => !isLocalMediaUrl(url) && !sandPublicUrl(url))) {
    throw new Error('Next Router 参考图须为本机图片或公网 HTTPS 地址');
  }
  if (id === MUSE && !references.length) return generate({ n: 1, size: '{{size}}' });
  return undefined;
}
