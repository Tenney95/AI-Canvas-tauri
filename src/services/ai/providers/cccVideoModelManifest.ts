import type { ProviderModelSelection } from '../../../types';
import type { MediaReference, ModelExecutionProfile, NormalizedModelExecutionProtocol, VideoModelCapability } from '../../../types/aiTypes';
import { CCCAPI_BASE_URL } from '../../../constants/api';
import { isTauriEnv } from '../../fs/core';
import { isRemoteMediaUrl } from '../../../utils/mediaUrl';
import type { ModelProtocolVariables } from '../modelProtocolTypes';
import type { CanonicalVideoRequest } from '../videoRequestResolver';

export const CCC_VIDEO_H3_MODEL_ID = 'MiniMax-H3';
export const CCC_VIDEO_MODEL_IDS = [
  'seedance-2.5',
  'seedance-2.0-mini',
  'seedance-2.0-fast',
  'seedance-2.0',
  CCC_VIDEO_H3_MODEL_ID,
  'happywan',
] as const;

// Official MetaSo native limits, not an entitlement for a CCC connection. The
// existing CCC catalog below must stay conservative until the server attests
// a particular model, transport and narrower billing / staging limits.
type NativeVideoRules = {
  resolutions: readonly string[];
  seconds: readonly [min: number, max: number];
  references: readonly [images: number, videos: number, audios: number, total: number];
  maxReferenceSeconds: number;
  maxVideoMiB: number;
  tailOnly?: true;
  audioOnly?: true;
  outputAudio?: true;
  frameWithOtherImages?: true;
};
const SEEDANCE_20 = {
  resolutions: ['480p', '720p'], seconds: [4, 15], references: [9, 3, 3, 15],
  maxReferenceSeconds: 15, maxVideoMiB: 50,
} as const satisfies NativeVideoRules;

// https://metaso.cn/minimax-h3/api-docs (official native V2 video, not legacy Grok compatibility).
export const CCC_METASO_VIDEO_RULES = {
  'seedance-2.5': { resolutions: ['480p', '720p', '1080p'], seconds: [4, 30],
    references: [30, 10, 10, 50], maxReferenceSeconds: 30, maxVideoMiB: 50, audioOnly: true },
  'seedance-2.0-mini': SEEDANCE_20,
  'seedance-2.0-fast': SEEDANCE_20,
  'seedance-2.0': { ...SEEDANCE_20, resolutions: ['480p', '720p', '1080p', '4k'] },
  [CCC_VIDEO_H3_MODEL_ID]: { resolutions: ['480p', '512p', '768P', '1080p', '2K'], seconds: [4, 30],
    references: [9, 3, 3, 15], maxReferenceSeconds: 15, maxVideoMiB: 50,
    tailOnly: true, outputAudio: true, frameWithOtherImages: true },
  happywan: { resolutions: ['480p', '720p', '1080p'], seconds: [2, 45], references: [50, 10, 10, 70],
    maxReferenceSeconds: 45, maxVideoMiB: 200, tailOnly: true, audioOnly: true, outputAudio: true },
} as const satisfies Record<typeof CCC_VIDEO_MODEL_IDS[number], NativeVideoRules>;

export function getCccMetasoVideoRules(modelId: string): NativeVideoRules | undefined {
  return CCC_VIDEO_MODEL_IDS.some((id) => id === modelId)
    ? CCC_METASO_VIDEO_RULES[modelId as keyof typeof CCC_METASO_VIDEO_RULES] : undefined;
}

const CCC_METASO_RATIOS = ['16:9', '21:9', '4:3', '1:1', '3:4', '9:16', 'adaptive'];

export function getCccMetasoVideoCapability(modelId: string): VideoModelCapability | undefined {
  const rules = getCccMetasoVideoRules(modelId);
  if (!rules) return;
  const happyWan = modelId === 'happywan';
  const maxReferenceDuration = happyWan ? 45 : 15;
  const [minDuration, maxDuration] = rules.seconds;
  const [maxImageReferences, maxVideoReferences, maxAudioReferences] = rules.references;
  return {
    operations: ['text-to-video', 'image-to-video', 'video-to-video'],
    resolutions: [...rules.resolutions], defaultResolution: modelId === CCC_VIDEO_H3_MODEL_ID ? '768P' : '720p',
    ratios: [...CCC_METASO_RATIOS], defaultRatio: happyWan ? 'adaptive' : '16:9',
    minDuration, maxDuration, defaultDuration: happyWan ? 5 : 4,
    supportsKeyframes: true, allowFrameAndReferenceMix: rules.frameWithOtherImages === true,
    supportsStandaloneAudio: rules.audioOnly === true, supportsAudio: rules.outputAudio === true,
    maxImageReferences, maxVideoReferences, maxAudioReferences,
    inputConstraints: {
      promptMinCharacters: 1,
      referenceVideo: { width: happyWan ? { min: 240, max: 4096 } : { min: 256, max: 5760 },
        durationSeconds: { min: 2, max: maxReferenceDuration }, totalDurationSeconds: { max: rules.maxReferenceSeconds } },
      referenceAudio: { durationSeconds: { min: 2, max: maxReferenceDuration },
        totalDurationSeconds: { max: rules.maxReferenceSeconds } },
    },
  };
}

/** Model-level role/count and resolution-duration preflight; server may be stricter. */
export function assertCccMetasoVideoInput(request: CanonicalVideoRequest): void {
  const { modelId, references, output } = request;
  const rules = getCccMetasoVideoRules(modelId);
  if (!rules) throw new Error('CCC 未知秘塔视频型号');
  const [min, max] = rules.seconds;
  const resolution = output.resolutionPreset;
  const upper = modelId === CCC_VIDEO_H3_MODEL_ID && resolution?.toLowerCase() === '2k' ? 15 : max;
  const seconds = output.durationSeconds;
  if (!resolution || !rules.resolutions.some((candidate) => candidate.toLowerCase() === resolution.toLowerCase())
    || !Number.isInteger(seconds) || seconds < min || seconds > upper) {
    throw new Error('CCC 所选秘塔模型不支持该分辨率和时长组合');
  }
  if (modelId !== 'happywan' && !references.all.length && output.aspectRatio === 'adaptive') {
    throw new Error('CCC 秘塔文生视频需要固定画面比例');
  }
  const first = references.images.filter(({ role }) => role === 'first_frame').length;
  const last = references.images.filter(({ role }) => role === 'last_frame').length;
  const [images, videos, audios, total] = rules.references;
  if (first > 1 || last > 1 || last && !first && !rules.tailOnly
    || references.images.length > images || references.videos.length > videos
    || references.audios.length > audios || references.all.length > total) {
    throw new Error('CCC 所选秘塔模型不支持该素材数量或首尾帧组合');
  }
  if (!rules.audioOnly && !references.images.length && !references.videos.length && references.audios.length
    || first + last > 0 && (references.videos.length > 0 || references.audios.length > 0
      || !rules.frameWithOtherImages && references.images.length > first + last)) {
    throw new Error('CCC 所选秘塔模型不支持该参考素材组合');
  }
}

/** Separate, initially text-only CCC v2 contract. Never used as a fallback for old tasks. */
export const CCC_METASO_V2_PATHS = {
  capability: '/v1/metaso/videos/capabilities',
  generation: '/v1/metaso/videos/generations',
  task: '/v1/metaso/videos/',
  operation: '/v1/metaso/videos/operations/',
} as const;

export interface CccMetasoV2Model {
  id: string;
  minDuration: number;
  maxDuration: number;
  ratios: string[];
  tiers: { resolution: string; pricePerSecond: number }[];
  modes: ['text'];
}

export interface CccMetasoV2Capabilities {
  version: 2;
  currency: 'USD';
  models: CccMetasoV2Model[];
}

const V2_INITIAL_TIERS = ['480p', '720p', '768P', '1080p'];

/** Only the explicit initial quoted subset is eligible. Models that merely appear in /models cannot opt in. */
export function readCccMetasoV2Capabilities(value: unknown): CccMetasoV2Capabilities | undefined {
  const fields = (input: unknown, names: readonly string[]): Record<string, unknown> | undefined => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return;
    const row = input as Record<string, unknown>;
    return Object.keys(row).length === names.length && names.every((key) => Object.hasOwn(row, key)) ? row : undefined;
  };
  const response = fields(value, ['version', 'currency', 'models']);
  if (!response || response.version !== 2 || response.currency !== 'USD'
    || !Array.isArray(response.models) || !response.models.length || response.models.length > CCC_VIDEO_MODEL_IDS.length) return;
  const models: CccMetasoV2Model[] = [];
  for (const candidate of response.models) {
    const row = fields(candidate, ['id', 'minDuration', 'maxDuration', 'ratios', 'tiers', 'modes']);
    if (!row || typeof row.id !== 'string' || models.some(({ id }) => id === row.id)) return;
    const rules = getCccMetasoVideoRules(row.id);
    const { minDuration, maxDuration } = row;
    if (!rules || typeof minDuration !== 'number' || typeof maxDuration !== 'number'
      || !Number.isSafeInteger(minDuration) || !Number.isSafeInteger(maxDuration)
      || minDuration < rules.seconds[0] || minDuration > maxDuration || maxDuration > Math.min(rules.seconds[1], 15)
      || !Array.isArray(row.modes) || row.modes.length !== 1 || row.modes[0] !== 'text'
      || !Array.isArray(row.ratios) || !row.ratios.length || row.ratios.length > CCC_METASO_RATIOS.length
      || !Array.isArray(row.tiers) || !row.tiers.length || row.tiers.length > V2_INITIAL_TIERS.length) return;
    const ratios: string[] = [];
    for (const ratio of row.ratios) {
      if (typeof ratio !== 'string' || ratio === 'adaptive' || !CCC_METASO_RATIOS.includes(ratio) || ratios.includes(ratio)) return;
      ratios.push(ratio);
    }
    const tiers: CccMetasoV2Model['tiers'] = [];
    for (const raw of row.tiers) {
      const tier = fields(raw, ['resolution', 'pricePerSecond']);
      if (!tier || typeof tier.resolution !== 'string' || !rules.resolutions.includes(tier.resolution)
        || !V2_INITIAL_TIERS.includes(tier.resolution) || tiers.some(({ resolution }) => resolution === tier.resolution)
        || typeof tier.pricePerSecond !== 'number' || !Number.isFinite(tier.pricePerSecond) || tier.pricePerSecond <= 0) return;
      tiers.push({ resolution: tier.resolution, pricePerSecond: tier.pricePerSecond });
    }
    models.push({ id: row.id, minDuration, maxDuration, ratios, tiers, modes: ['text'] });
  }
  return { version: 2, currency: 'USD', models };
}

/** Pure request preparation only. No request/retry or change to stored legacy protocols is performed here. */
export function prepareCccMetasoV2Text(request: CanonicalVideoRequest, capability: CccMetasoV2Capabilities) {
  assertCccMetasoVideoInput(request);
  const allowed = capability.models.find(({ id }) => id === request.modelId);
  const { resolutionPreset, aspectRatio, durationSeconds, audio } = request.output;
  const tier = allowed?.tiers.find(({ resolution }) => resolution === resolutionPreset);
  if (!allowed || !tier || request.inputMode !== 'text' || !!request.references.all.length || !aspectRatio
    || !allowed.ratios.includes(aspectRatio) || durationSeconds < allowed.minDuration || durationSeconds > allowed.maxDuration
    || audio.policy !== 'model-default' || !request.prompt.trim()) {
    throw new Error('当前 CCC 分组未明确启用该秘塔文生视频选项');
  }
  return {
    body: { model: request.modelId, content: [{ type: 'text' as const, text: request.prompt }],
      duration: durationSeconds, ratio: aspectRatio, resolution: tier.resolution },
    pricePerSecond: tier.pricePerSecond,
    currency: capability.currency,
  };
}

export const CCC_HAPPYWAN_MODEL = 'happywan';
export const CCC_METASO_V2_SERVER = 'ccc-metaso-video-v2';
export function usesCccMetasoV2Model(modelId: string): boolean {
  return modelId !== CCC_VIDEO_H3_MODEL_ID && CCC_VIDEO_MODEL_IDS.some((id) => id === modelId);
}

export function isCccMetasoV2TaskId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(value)
    && value !== 'capabilities' && value !== 'generations';
}

export function cccMetasoV2Protocol(modelId: string): NormalizedModelExecutionProtocol {
  const generation = CCC_METASO_V2_PATHS.generation.slice('/v1'.length);
  const task = CCC_METASO_V2_PATHS.task.slice('/v1'.length);
  return {
    version: 2, mode: 'async', auth: { type: 'bearer' },
    submit: { method: 'POST', path: generation,
      body: { model: modelId, content: [{ type: 'text', text: '{{prompt}}' }], duration: '{{duration}}',
        ratio: '{{aspectRatio}}', resolution: '{{seedanceResolution}}' } },
    response: { type: 'json', taskIdPath: 'request_id' },
    poll: { method: 'GET', path: task + '{{submit.request_id}}',
      response: { statusPath: 'status', successValues: ['done'], failureValues: ['failed', 'cancelled'],
        result: { urlPath: 'video.url', mimeType: 'video/mp4' } },
      intervalMs: 10_000, maxDurationMs: 3_600_000 },
  };
}

export function assertCccMetasoV2Receipt(value: unknown, taskId?: string): void {
  const reply = value as Record<string, unknown> | null;
  const id = reply?.request_id;
  const invalid = 'CCC 秘塔原生视频 返回的原任务标识或状态无法核对；请勿重新提交。';
  if (!reply || !isCccMetasoV2TaskId(id)) throw new Error(invalid);
  if (taskId === undefined) {
    if (Object.keys(reply).length !== 1) throw new Error(invalid);
    return;
  }
  const status = reply.status;
  if (id !== taskId || typeof status !== 'string' || !['pending', 'done', 'failed', 'cancelled'].includes(status)) throw new Error(invalid);
  if (status === 'done') {
    const video = reply.video as { url?: unknown } | undefined;
    const expected = CCC_METASO_V2_PATHS.task + id + '/content';
    if (!video || video.url !== expected && video.url !== new URL(expected, CCCAPI_BASE_URL).href) throw new Error(invalid);
  }
}

async function readCccMetasoV2Json(path: string, apiKey: string, signal?: AbortSignal): Promise<unknown> {
  const deadline = AbortSignal.timeout(10_000);
  try {
    const { corsSafeFetch } = await import('../httpTransport');
    const url = new URL(path, CCCAPI_BASE_URL).href;
    const res = await corsSafeFetch(url, { method: 'GET',
      headers: { Authorization: 'Bearer ' + apiKey, Accept: 'application/json', 'Cache-Control': 'no-store' },
      credentials: 'omit', redirect: 'error', cache: 'no-store',
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    }, { sensitive: true });
    if (res.status !== 200 || !/^application\/json(?:;|$)/i.test(res.headers.get('content-type') ?? '')
      || !/\bno-store\b/i.test(res.headers.get('cache-control') ?? '') || !res.body) {
      await res.body?.cancel().catch(() => undefined);
      return;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let text = '', bytes = 0;
    try {
      for (;;) {
        const item = await reader.read();
        if (item.done) break;
        bytes += item.value.byteLength;
        if (bytes > 8192) return;
        text += decoder.decode(item.value, { stream: true });
      }
      return JSON.parse(text + decoder.decode()) as unknown;
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  } catch {
    signal?.throwIfAborted();
  }
}

export async function readCccMetasoV2Capability(modelId: string, apiKey: string, signal?: AbortSignal): Promise<CccMetasoV2Capabilities> {
  if (!isTauriEnv()) throw new Error('CCC 秘塔原生视频需要桌面应用；本次未提交。');
  const capability = readCccMetasoV2Capabilities(await readCccMetasoV2Json(CCC_METASO_V2_PATHS.capability, apiKey, signal));
  if (!capability?.models.some(({ id }) => id === modelId)) {
    throw new Error('当前 CCC 视频连接未明确启用所选秘塔原生文生视频或没有已报价档位；本次未提交。请检查视频分组或服务版本。');
  }
  return capability;
}

export async function readCccMetasoV2OriginalOperation(operationId: string, apiKey: string, signal?: AbortSignal): Promise<string | undefined> {
  if (!isTauriEnv() || !isCccMetasoV2TaskId(operationId)) return;
  const row = await readCccMetasoV2Json(CCC_METASO_V2_PATHS.operation + operationId, apiKey, signal);
  if (row && typeof row === 'object' && !Array.isArray(row) && Object.keys(row).length === 2 && 'request_id' in row
    && 'status' in row && isCccMetasoV2TaskId(row.request_id)
    && typeof row.status === 'string' && ['pending', 'done', 'failed', 'cancelled'].includes(row.status)) return row.request_id;
}

const VIDEO_GENERATIONS_PATH = '/videos/generations';
const VIDEO_STATUS_PATH = '/videos/{{submit.request_id}}';

// CCC 视频分组通过秘塔的 Sub2API Grok 通道转发。
function cccVideoProtocol(withReferences: boolean): NormalizedModelExecutionProtocol {
  return {
    version: 2,
    mode: 'async',
    auth: { type: 'bearer' },
    submit: {
      method: 'POST',
      path: VIDEO_GENERATIONS_PATH,
      body: {
        model: '{{model}}', prompt: '{{prompt}}', duration: '{{duration}}',
        aspect_ratio: '{{aspectRatio}}', resolution: '{{seedanceResolution}}',
        ...(withReferences ? {
          image: '{{inlineReferences.firstFrame}}',
          last_frame: '{{inlineReferences.lastFrame}}',
          reference_images: '{{inlineReferences.images}}',
          metaso_reference_videos: '{{referenceVideoUrls}}',
          metaso_reference_audios: '{{referenceAudioUrls}}',
        } : {}),
      },
    },
    response: { type: 'json', taskIdPath: 'request_id', errorPath: 'error.message' },
    poll: {
      method: 'GET', path: VIDEO_STATUS_PATH,
      response: {
        statusPath: 'status', successValues: ['done'], failureValues: ['failed', 'expired'],
        errorPath: 'error.message', result: { urlPath: 'video.url', mimeType: 'video/mp4' },
      },
      intervalMs: 10_000, maxDurationMs: 3_600_000,
      retry: { httpStatuses: [408, 429, 500, 502, 503, 504], maxRetries: 3, retryNetworkErrors: true, honorRetryAfter: true },
    },
  };
}

export const CCC_VIDEO_MODEL_MANIFEST: readonly ProviderModelSelection[] = CCC_VIDEO_MODEL_IDS.map((id): ProviderModelSelection => {
  const h3 = id === CCC_VIDEO_H3_MODEL_ID;
  const hd = id !== 'seedance-2.0-mini' && id !== 'seedance-2.0-fast';
  return {
    id, name: id, provider: 'cccapi', category: 'video', inputModalities: h3 ? ['text', 'image'] : ['text'],
    description: h3 ? 'CCC 视频分组，支持公网参考素材，720p 档输出 768P' : 'CCC 视频分组，文生视频',
    videoCapability: {
      operations: h3 ? ['text-to-video', 'image-to-video', 'video-to-video'] : ['text-to-video'],
      resolutions: hd ? ['480p', '720p', '1080p'] : ['480p', '720p'], defaultResolution: '720p',
      ratios: ['16:9', '9:16'], defaultRatio: '16:9',
      minDuration: 4, maxDuration: 15, defaultDuration: 4,
      durations: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
      supportsKeyframes: h3, allowFrameAndReferenceMix: h3,
      maxImageReferences: h3 ? 9 : 0, maxVideoReferences: h3 ? 3 : 0, maxAudioReferences: h3 ? 3 : 0,
      ...(h3 ? { supportsStandaloneAudio: false } : {}),
      inputConstraints: {
        promptMinCharacters: 1,
        ...(h3 ? {
          referenceVideo: { totalDurationSeconds: { max: 15 } },
          referenceAudio: { totalDurationSeconds: { max: 15 } },
        } : {}),
      },
    },
    executionProfile: { preset: 'custom', protocol: cccVideoProtocol(h3) },
  };
});

export function usesCccVideoProtocol(modelId: string, profile: ModelExecutionProfile | undefined): boolean {
  const protocol = profile?.preset === 'custom' ? profile.protocol : undefined;
  return CCC_VIDEO_MODEL_IDS.some((id) => id === modelId)
    && protocol?.version === 2 && protocol.submit.path === VIDEO_GENERATIONS_PATH
    && protocol.response.taskIdPath === 'request_id' && protocol.poll?.path === VIDEO_STATUS_PATH;
}

export function assertCccVideoReferences(references: readonly MediaReference[]): void {
  const frameRoles = new Set<MediaReference['role']>();
  for (const { kind, role, url } of references) {
    if (role === 'first_frame' || role === 'last_frame') {
      if (kind !== 'image' || frameRoles.has(role)) throw new Error('CCC MiniMax-H3 的首帧和尾帧各只能使用一张图片');
      frameRoles.add(role);
    }
    const source = isRemoteMediaUrl(url) ? new URL(url) : undefined;
    if (source?.protocol !== 'https:' || source.username || source.password || source.hash
      || /(^|\.)(localhost|local)\.?$/i.test(source.hostname) || /^(127\.|\[::1\]$)/.test(source.hostname)) {
      throw new Error('CCC 视频参考素材须使用可公开访问的 HTTPS 地址');
    }
  }
}

export function cccH3VideoVariables(variables: ModelProtocolVariables): ModelProtocolVariables {
  const { firstImage, lastImage, referenceImageUrls } = variables;
  return {
    ...variables,
    inlineReferences: {
      ...(typeof firstImage === 'string' ? { firstFrame: { url: firstImage } } : {}),
      ...(typeof lastImage === 'string' ? { lastFrame: { url: lastImage } } : {}),
      ...(Array.isArray(referenceImageUrls) && referenceImageUrls.length > 0
        ? { images: referenceImageUrls.map((url) => ({ url })) } : {}),
    },
  };
}
