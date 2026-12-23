import type { ProviderModelSelection } from '../../../types';
import type { ImageModelCapability, ModelExecutionProfile, NormalizedModelExecutionProtocol, ProtocolJsonValue } from '../../../types/aiTypes';
import { sandPublicUrl } from './sandVideoContract';

const GPT = 'gpt-image-2.6';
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

// NextLabs API 站的 Images 扩展在 JSON 中用 image 数组，Muse 编辑则是单文件。
export const NEXT_ROUTER_IMAGE_MODELS: readonly ProviderModelSelection[] = [
  image(GPT, 'GPT Image 2.6', '文生图或最多 4 张公网 HTTPS 参考图，支持透明背景', {
    resolutions: ['1K'], defaultResolution: '1K', ratios: ['auto', '1:1', '3:2', '2:3'], defaultRatio: 'auto',
    dimensionPresets: { '1K': { '1:1': [1024, 1024], '3:2': [1536, 1024], '2:3': [1024, 1536] } },
    qualities: ['auto', 'low', 'medium', 'high'], defaultQuality: 'auto',
    backgrounds: ['auto', 'transparent', 'opaque'], defaultBackground: 'auto',
    supportsImageReference: true, maxImageReferences: 4, supportsDataUrlReference: false,
  }, generate({ image: '{{imageUrls}}', size: '{{size}}', quality: '{{imageQuality}}',
    background: '{{imageBackground}}', output_format: 'png' })),
  image(BANANA, 'Nano Banana 3', '文生图或最多 14 张参考图，随请求提交图片', {
    resolutions: ['1K', '2K', '4K'], defaultResolution: '1K',
    ratios: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '5:4', '4:5', '21:9'], defaultRatio: '1:1',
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
  image('grok-imagine-image-2.0', 'Grok Imagine Image 2.0', '仅文生图', {
    supportsImageReference: false, hasResolutionField: false,
  }, generate({})),
  image(SEEDREAM, 'Seedream 5.5', '文生图或最多 10 张公网 HTTPS 参考图', {
    resolutions: ['1K', '2K'], defaultResolution: '2K', supportsImageReference: true,
    maxImageReferences: 10, supportsDataUrlReference: false,
  }, generate({ image: '{{imageUrls}}', size: '{{imageSize}}', watermark: false })),
  image(MUSE, 'Muse Image 2.0', '文生图或单张图片编辑', {
    supportsImageReference: true, maxImageReferences: 1, hasResolutionField: false,
  }, imageProfile({ method: 'POST', path: '/images/edits', bodyEncoding: 'multipart',
    body: { model: '{{model}}', prompt: '{{prompt}}', n: '1', image: { $file: '{{imageUrls}}' } } })),
];

/** 仅切换本次提交，不改写连接里保存的编辑协议。 */
export function nextRouterImageProfile(id: string, references: readonly string[]): ModelExecutionProfile | undefined {
  if ((id === GPT || id === SEEDREAM) && references.some((url) => !sandPublicUrl(url))) {
    throw new Error('Next Router 的该模型只接受公网 HTTPS 参考图，请使用图片链接或选择支持本地图片的模型');
  }
  if (id === MUSE && !references.length) return generate({ n: 1 });
  return undefined;
}
