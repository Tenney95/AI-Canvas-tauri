/** 分层是已有模型的一次独立作业。内部型号用于恢复与回填，不发送给厂商。 */
import { APIMART_BASE_URL, GRSAI_BASE_URL, GRSAI_GLOBAL_BASE_URL, TOAPIS_API_SITES } from '../../constants/api';
import type { ApiProviderConfig, ProviderModelSelection } from '../../types';
import type { NormalizedModelExecutionProtocol, ProtocolJsonValue } from '../../types/aiTypes';
import { MAX_IMAGE_LAYER_COUNT } from '../../types/aiTypes';
import { configValuesEqual } from '../configPatch';
import { createImageQuickAdaptTemplate } from './imageModelTemplates';
import { BEATAPI_ADDED_MODELS } from './providers/beatapiModelManifest';
import { TOAPIS_MODEL_MANIFEST } from './providers/toapisModelManifest';
import { getGrsaiImageCapability } from './grsaiModels';

const origins = {
  apimart: [APIMART_BASE_URL, 'https://api.apimart.ai/v1'],
  beatapi: ['https://api.beatapi.io'],
  toapis: TOAPIS_API_SITES.map(({ baseUrl }) => String(baseUrl)),
  grsai: [GRSAI_BASE_URL, GRSAI_GLOBAL_BASE_URL],
};

type Channel = keyof typeof origins;
function mode(channel: Channel, base: string, max: number, promptOnly = false) {
  return { channel, base, id: `canvas-layers-${channel}-${base}`, promptOnly,
    range: { min: channel === 'beatapi' ? 3 : 2, max } };
}

export const RELAY_LAYER_MODES = [
  mode('apimart', 'gemini-nano-banana-3', MAX_IMAGE_LAYER_COUNT),
  mode('beatapi', 'nano-banana-3', 6),
  mode('beatapi', 'nano-banana-3-beta', 6),
  mode('toapis', 'gemini-nano-banana-3', MAX_IMAGE_LAYER_COUNT),
  mode('toapis', 'gemini-nano-banana-3-official', MAX_IMAGE_LAYER_COUNT, true),
  mode('grsai', 'nano-banana-3', MAX_IMAGE_LAYER_COUNT, true),
];

export type RelayLayerMode = typeof RELAY_LAYER_MODES[number];

export function relayLayerMode(id: string | undefined) {
  return RELAY_LAYER_MODES.find((item) => item.id === id);
}

function sourceModel(item: RelayLayerMode) {
  const models = item.channel === 'beatapi' ? BEATAPI_ADDED_MODELS
    : item.channel === 'toapis' ? TOAPIS_MODEL_MANIFEST : undefined;
  return models?.find(({ id }) => id === item.base);
}

export function enabledRelayLayer(item: RelayLayerMode, catalog: string | undefined, provider?: ApiProviderConfig) {
  if (catalog !== item.channel || !provider?.apiKey?.trim()
    || provider.visibleModelCategories && !provider.visibleModelCategories.includes('image')) return false;
  const urls = origins[item.channel];
  const url = provider.baseUrl?.trim().replace(/\/+$/, '') || urls[0];
  const parent = provider.selectedModels?.find((model) => model.id === item.base && model.category === 'image');
  return urls.includes(url) && !!parent && (!parent.executionProfile
    || configValuesEqual(parent.executionProfile, sourceModel(item)?.executionProfile));
}

export function relayLayerRatios(item: RelayLayerMode): string[] {
  if (item.channel === 'beatapi') return ['auto'];
  if (item.channel === 'grsai') return getGrsaiImageCapability(item.base)!.ratios!;
  return sourceModel(item)?.imageCapability?.ratios ?? ['auto'];
}

// 沿用各站普通生图的鉴权、任务回执和轮询。分层只接收一个来源，不复用批次数量。
function layerProtocol(item: RelayLayerMode): NormalizedModelExecutionProtocol {
  const common = { model: item.base, prompt: '{{prompt}}' };
  const refs = { ...common, image_urls: '{{imageUrls}}', n: 1 };
  if (item.channel === 'grsai') {
    return {
      version: 2, mode: 'sync', auth: { type: 'bearer' },
      submit: { method: 'POST', path: '/api/generate', bodyEncoding: 'json', body: {
        ...common, images: '{{imageUrls}}', imageSize: '{{imageSize}}', aspectRatio: '{{aspectRatio}}', replyType: 'json',
      } },
      response: { type: 'json', result: { urlPath: 'results.*.url' }, errorPath: 'error' },
    };
  }
  const profile = item.channel === 'apimart'
    ? createImageQuickAdaptTemplate('banana:apimart').executionProfile : sourceModel(item)?.executionProfile;
  if (profile?.preset !== 'custom' || profile.protocol?.version !== 2 || profile.protocol.mode !== 'async') {
    throw new Error('未找到分层请求协议');
  }
  const protocol = structuredClone(profile.protocol);
  let body: Record<string, ProtocolJsonValue>;
  if (item.channel === 'beatapi') {
    body = { ...common, layers: true, resolution: '{{imageSize}}', images: '{{imageUrls}}' };
  } else if (item.channel === 'apimart') {
    body = { ...refs, layer_decomposition: true, resolution: '{{imageSize}}', output_format: 'png' };
  } else {
    body = item.promptOnly ? { ...refs, size: '{{aspectRatio}}', quality: '{{imageSize}}' }
      : { ...refs, task: 'layer', size: '{{aspectRatio}}', metadata: { resolution: '{{imageSize}}' } };
  }
  protocol.submit.body = body;
  return protocol;
}

export function relayLayerModel(item: RelayLayerMode): ProviderModelSelection {
  return {
    id: item.id, name: item.base + '（分层编辑）', category: 'image', provider: item.channel,
    imageCapability: {
      resolutions: ['1K', '2K'], defaultResolution: '1K', ratios: relayLayerRatios(item), defaultRatio: 'auto',
      supportsImageReference: true, minImageReferences: 1, maxImageReferences: 1,
      supportsDataUrlReference: item.channel === 'grsai', supportsBatch: false, maxBatchCount: 1,
      outputCountRange: { ...item.range },
    },
    executionProfile: { preset: 'custom', protocol: layerProtocol(item) },
  };
}
