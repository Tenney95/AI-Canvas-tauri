import type { AppConfig } from '../../../types';

export const TOKENHUB_3D = {
  id: 'tokenhub-3d', name: 'Tencent TokenHub · 3D', badgeText: '3D',
  description: 'Hy3D 3.6 Flash · 3D',
  defaultBaseUrl: 'https://tokenhub.tencentmaas.com',
  externalUrl: 'https://cloud.tencent.com/document/product/1823/142355',
};
export const MODEL3D_PROVIDERS = [TOKENHUB_3D] as const;

export interface ModelProfile {
  id: string;
  provider: string;
  model: string;
  name: string;
  operation: 'image';
  price: string;
  faces?: readonly number[];
  maxImageBytes: number;
  minSide: number;
  maxSide: number;
  validHours: number;
}

/** Operation IDs include the protocol version. Never reinterpret a receipt using a newer model. */
export const MODEL_PROFILES: readonly ModelProfile[] = [
  { id: 'hy36-image-v1', provider: TOKENHUB_3D.id, model: 'hy-3d-3.6-flash', name: 'Hy3D 3.6 Flash',
    operation: 'image', price: '≈ ¥1.20', faces: [50000, 100000, 250000], validHours: 24,
    maxImageBytes: 6 * 1024 * 1024, minSide: 128, maxSide: 5000 },
];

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
