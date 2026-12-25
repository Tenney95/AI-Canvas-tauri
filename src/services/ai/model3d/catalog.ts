import type { AppConfig } from '../../../types';

export const TOKENHUB_3D = {
  id: 'tokenhub-3d', name: 'Tencent TokenHub · 3D', badgeText: '3D',
  description: 'Hy3D 3.6 Flash · 3D',
  defaultBaseUrl: 'https://tokenhub.tencentmaas.com',
  externalUrl: 'https://cloud.tencent.com/document/product/1823/142355',
};
export const MESHY_3D = {
  id: 'meshy-3d', name: 'Meshy', badgeText: '3D', description: 'Meshy · API v2',
  defaultBaseUrl: 'https://api.meshy.ai',
  externalUrl: 'https://docs.meshy.ai/en/api/v2/image-to-3d',
};
export const MODEL3D_PROVIDERS = [TOKENHUB_3D, MESHY_3D] as const;

export interface ModelProfile {
  id: string;
  provider: string;
  model: string;
  name: string;
  operation: 'image' | 'text' | 'multi';
  texture?: boolean;
  maxPrompt?: number;
  maxImages?: number;
  price: string;
  faces?: readonly number[];
  maxImageBytes: number;
  minSide: number;
  maxSide: number;
  validHours?: number;
}

const common = { faces: [50000, 100000, 250000], maxImageBytes: 6 * 1024 * 1024, maxSide: 5000 };
const hy36 = { ...common, provider: TOKENHUB_3D.id, model: 'hy-3d-3.6-flash',
  name: 'Hy3D 3.6 Flash', validHours: 24, minSide: 128 };
const meshy75 = { ...common, provider: MESHY_3D.id, model: 'meshy-7.5', name: 'Meshy 7.5',
  minSide: 32, price: '≈ 20 credits' };

/** Operation IDs include the protocol version. Never reinterpret a receipt using a newer model. */
export const MODEL_PROFILES: readonly ModelProfile[] = [
  { ...hy36, id: 'hy36-image-v1', operation: 'image', price: '≈ ¥1.20' },
  { ...hy36, id: 'hy36-text-v1', operation: 'text', maxPrompt: 1024, price: '≈ ¥1.80' },
  { ...hy36, id: 'hy36-texture-v1', operation: 'image', texture: true, price: '≈ ¥3.00' },
  { ...meshy75, id: 'meshy75-text-v2', operation: 'text', maxPrompt: 800 },
  { ...meshy75, id: 'meshy75-image-v2', operation: 'image' },
  { ...meshy75, id: 'meshy75-multi-v2', operation: 'multi', maxImages: 4 },
];

export function modelOperation(profile: ModelProfile) {
  if (profile.operation === 'text') return '文字生成白模';
  if (profile.operation === 'multi') return '多图生成白模';
  return profile.texture ? '单图生成贴图模型' : '单图生成白模';
}

export function modelProfile(id: string) {
  const profile = MODEL_PROFILES.find((item) => item.id === id);
  if (!profile) throw new Error('三维建模配置不可用');
  return profile;
}

export function modelConnections(profile: ModelProfile, providers: AppConfig['providers']) {
  const service = MODEL3D_PROVIDERS.find((item) => item.id === profile.provider);
  if (!service) return [];
  return Object.entries(providers).flatMap(([id, config]) => {
    if ((config.catalogId || id) !== profile.provider || !config.apiKey?.trim()
      || (config.baseUrl && config.baseUrl.trim().replace(/\/+$/, '') !== service.defaultBaseUrl)) return [];
    return [{ id, label: config.name || service.name, baseUrl: service.defaultBaseUrl }];
  });
}
