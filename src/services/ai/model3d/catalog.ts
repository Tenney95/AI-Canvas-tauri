import type { AppConfig } from '../../../types';
import { RUNNINGHUB_API_SITES } from '../../../constants/api';
import { resolveRunningHubCredential, runningHubCredentialId } from '../../runninghubSiteCredentials';

export const TOKENHUB_3D = {
  id: 'tokenhub-3d', name: 'Tencent TokenHub · 3D', badgeText: '3D',
  description: 'Hy3D 3.6 Flash · Tripo · Rodin',
  defaultBaseUrl: 'https://tokenhub.tencentmaas.com',
  externalUrl: 'https://cloud.tencent.com/document/product/1823/142355',
};
export const MESHY_3D = {
  id: 'meshy-3d', name: 'Meshy', badgeText: '3D', description: 'Meshy · API v2',
  defaultBaseUrl: 'https://api.meshy.ai',
  externalUrl: 'https://docs.meshy.ai/en/api/v2/image-to-3d',
};
export const MODEL3D_PROVIDERS = [TOKENHUB_3D, MESHY_3D] as const;
export const RUNNINGHUB_3D = 'runninghub-model';

export interface ModelProfile {
  id: string;
  provider: string;
  model: string;
  name: string;
  operation: 'image' | 'text' | 'multi' | 'edit' | 'segment';
  format?: 'tripo' | 'rodin' | 'hitem' | 'rh-hunyuan';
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
  { ...meshy75, id: 'meshy-edit-v2', model: 'model-edit', name: 'Meshy v2', operation: 'edit', faces: undefined, maxPrompt: 600 },
  { ...hy36, id: 'tripo35-text-v1', model: 'tripo-3d-3.5', format: 'tripo', name: 'Tripo 3.5',
    operation: 'text', maxPrompt: 1024, price: '≈ ¥2.10' },
  { ...hy36, id: 'tripo-segment-v1', model: 'tripo-3d-smartsegment', format: 'tripo', name: 'Tripo SmartSegment',
    operation: 'segment', faces: undefined, maxPrompt: 500, price: '≈ ¥3.85' },
  { ...hy36, id: 'rodin25-text-v1', model: 'rodin-gen-3d-2.5', name: 'Rodin Gen-2.5 · Medium', format: 'rodin',
    operation: 'text', maxPrompt: 1024, price: '≈ ¥2.72' },
  { ...common, id: 'rh-hy31-image-v1', provider: RUNNINGHUB_3D, name: 'RunningHub · Hy3D 3.1',
    model: 'hunyuan3d-v3.1/image-to-3d', operation: 'image', minSide: 128, format: 'rh-hunyuan', price: '' },
  { ...common, id: 'rh-hitem2-image-v1', provider: RUNNINGHUB_3D, name: 'RunningHub · Hitem3D v2',
    model: 'hitem3d-v2/image-to-3d', operation: 'image', minSide: 256, format: 'hitem', faces: [1000000], price: '' },
];

export function needsModel(profile: ModelProfile) {
  return profile.operation === 'edit' || profile.operation === 'segment';
}

export function modelOperation(profile: ModelProfile) {
  if (profile.operation === 'edit') return '云端改几何';
  if (profile.operation === 'segment') return '智能分割模型';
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
  if (profile.provider === RUNNINGHUB_3D) return RUNNINGHUB_API_SITES.flatMap((site) => {
    const source = resolveRunningHubCredential(providers, RUNNINGHUB_3D, site.id);
    if (!source?.apiKey?.trim() || (source.baseUrl && !source.baseUrl.startsWith('https://'))) return [];
    const credential = runningHubCredentialId(site.id, RUNNINGHUB_3D);
    return [{ id: providers[credential] === source ? credential : RUNNINGHUB_3D,
      label: 'RunningHub · ' + new URL(site.baseUrl).hostname, baseUrl: new URL(site.baseUrl).origin }];
  });
  const service = MODEL3D_PROVIDERS.find((item) => item.id === profile.provider);
  if (!service) return [];
  return Object.entries(providers).flatMap(([id, config]) => {
    if ((config.catalogId || id) !== profile.provider || !config.apiKey?.trim()
      || (config.baseUrl && config.baseUrl.trim().replace(/\/+$/, '') !== service.defaultBaseUrl)) return [];
    return [{ id, label: config.name || service.name, baseUrl: service.defaultBaseUrl }];
  });
}
