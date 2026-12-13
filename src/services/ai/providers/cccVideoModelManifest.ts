import type { ProviderModelSelection } from '../../../types';
import type { MediaReference, ModelExecutionProfile, NormalizedModelExecutionProtocol, ProtocolJsonValue, VideoModelCapability } from '../../../types/aiTypes';
import { CCCAPI_BASE_URL } from '../../../constants/api';
import { isTauriEnv } from '../../fs/core';
import { isRemoteMediaUrl, localMediaUrlToPath } from '../../../utils/mediaUrl';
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

/** Keep the text-only contract for old tasks. Negotiate reference support with the same video key. */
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
  tiers: { resolution: string; pricePerSecond: number; referenceVideoPricePerSecond?: number }[];
  modes: ('text' | 'image' | 'video')[];
}

export interface CccMetasoV2Capabilities {
  version: 2;
  currency: 'USD';
  models: CccMetasoV2Model[];
}

const V2_TIERS = ['480p', '720p', '768P', '1080p', '4k'];
const REFERENCE_HEADERS = { 'X-CCC-Video-References': '1' };
const MAX_BODY_BYTES = 64 * 1024 * 1024;
const CCC_REFERENCE_DECODED_BYTES = MAX_BODY_BYTES * 3 / 4;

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
      || !Array.isArray(row.modes) || row.modes.length < 1 || row.modes.length > 3
      || row.modes.some((mode, index) => mode !== ['text', 'image', 'video'][index])
      || row.modes.length === 3 && !row.id.startsWith('seedance-')
      || !Array.isArray(row.ratios) || !row.ratios.length || row.ratios.length > CCC_METASO_RATIOS.length
      || !Array.isArray(row.tiers) || !row.tiers.length || row.tiers.length > V2_TIERS.length) return;
    const ratios: string[] = [];
    for (const ratio of row.ratios) {
      if (typeof ratio !== 'string' || ratio === 'adaptive' || !CCC_METASO_RATIOS.includes(ratio) || ratios.includes(ratio)) return;
      ratios.push(ratio);
    }
    const tiers: CccMetasoV2Model['tiers'] = [];
    for (const raw of row.tiers) {
      const tier = fields(raw, ['resolution', 'pricePerSecond'])
        ?? fields(raw, ['resolution', 'pricePerSecond', 'referenceVideoPricePerSecond']);
      if (!tier || typeof tier.resolution !== 'string' || !rules.resolutions.includes(tier.resolution)
        || !V2_TIERS.includes(tier.resolution) || tiers.some(({ resolution }) => resolution === tier.resolution)
        || typeof tier.pricePerSecond !== 'number' || !Number.isFinite(tier.pricePerSecond) || tier.pricePerSecond <= 0) return;
      const videoRate = tier.referenceVideoPricePerSecond;
      if (videoRate !== undefined && (typeof videoRate !== 'number' || !Number.isFinite(videoRate) || videoRate <= 0)) return;
      tiers.push({ resolution: tier.resolution, pricePerSecond: tier.pricePerSecond,
        ...(typeof videoRate === 'number' ? { referenceVideoPricePerSecond: videoRate } : {}) });
    }
    if (row.modes.includes('video') !== tiers.some((tier) => tier.referenceVideoPricePerSecond !== undefined)) return;
    models.push({ id: row.id, minDuration, maxDuration, ratios, tiers, modes: [...row.modes] });
  }
  return { version: 2, currency: 'USD', models };
}

/** Pure request preparation only. No request/retry or change to stored legacy protocols is performed here. */
export function prepareCccMetasoV2Text(request: CanonicalVideoRequest, capability: CccMetasoV2Capabilities) {
  if (request.inputMode !== 'text' || request.references.all.length) throw new Error('文生视频不接受参考素材');
  return prepareCccMetasoV2Request(request, capability);
}

export function prepareCccMetasoV2Request(request: CanonicalVideoRequest, capability: CccMetasoV2Capabilities) {
  assertCccMetasoVideoInput(request);
  const allowed = capability.models.find(({ id }) => id === request.modelId);
  const { resolutionPreset, aspectRatio, durationSeconds, audio } = request.output;
  const tier = allowed?.tiers.find(({ resolution }) => resolution === resolutionPreset);
  const refs = request.references.all;
  const hasVideo = refs.some(({ kind }) => kind === 'video');
  if (allowed && hasVideo && !allowed.modes.includes('video')) throw new Error('CCC 服务暂未开放参考视频，本次未提交');
  if (allowed && refs.length && !allowed.modes.includes('image')) throw new Error('CCC 服务暂未开放参考图，本次未提交');
  const pricePerSecond = hasVideo ? tier?.referenceVideoPricePerSecond : tier?.pricePerSecond;
  if (!allowed || !tier || !pricePerSecond || !aspectRatio || request.inputMode !== (refs.length ? 'reference' : 'text')
    || refs.some(({ kind, role }) => role !== 'reference' || kind === 'audio' || !allowed.modes.includes(kind))
    || !allowed.ratios.includes(aspectRatio) || durationSeconds < allowed.minDuration || durationSeconds > allowed.maxDuration
    || audio.policy !== 'model-default' || !request.prompt.trim()) {
    throw new Error('当前 CCC 分组未明确启用该秘塔视频选项或未提供对应的参考素材报价');
  }
  return {
    body: { model: request.modelId, content: [{ type: 'text' as const, text: request.prompt }],
      duration: durationSeconds, ratio: aspectRatio, resolution: tier.resolution },
    pricePerSecond,
    currency: capability.currency,
  };
}

export const CCC_HAPPYWAN_MODEL = 'happywan';
export const CCC_METASO_V2_SERVER = 'ccc-metaso-video-v2';
export const CCC_METASO_REFERENCES_SERVER = 'ccc-metaso-references-v2';

export function assertCccLocalVideoReferences(references: readonly MediaReference[]): void {
  for (const { kind, role, url } of references) {
    const path = localMediaUrlToPath(url);
    if (role !== 'reference' || kind === 'audio'
      || !(path && !/^[\\/]{2}/.test(path) || url.startsWith('data:') || url.startsWith('blob:'))) {
      throw new Error('CCC 秘塔仅接受本机普通参考图或 MP4 参考视频，请先导入素材');
    }
  }
}

/** Only read local bytes after the selected tier and reference modes have been confirmed. */
export async function cccReferenceContent(request: CanonicalVideoRequest, signal?: AbortSignal) {
  // Loading the file layer while the provider catalog is initialized would create a cycle.
  const { createMediaDataUrlBudget, readFileToDataUrl } = await import('../../fs/mediaDataUrlRead');
  const dataUrlBudget = createMediaDataUrlBudget('CCC 秘塔参考素材', CCC_REFERENCE_DECODED_BYTES);
  const content: ProtocolJsonValue[] = [{ type: 'text', text: request.prompt }];
  assertCccLocalVideoReferences(request.references.all);
  for (const { kind, url: source } of request.references.all) {
    signal?.throwIfAborted();
    const url = await readFileToDataUrl(source, { kind, dataUrlBudget, signal });
    const prefix = kind === 'video' ? /^data:video\/mp4;base64,/ : /^data:image\/(?:png|jpeg|webp);base64,/;
    if (!url || !prefix.test(url)) throw new Error('CCC 秘塔参考素材仅支持 PNG、JPEG、WebP 图片和 MP4 视频');
    content.push(kind === 'video'
      ? { type: 'video_url', role: 'reference_video', video_url: { url } }
      : { type: 'image_url', role: 'reference_image', image_url: { url } });
  }
  return content;
}

export function usesCccMetasoV2Model(modelId: string): boolean {
  return modelId !== CCC_VIDEO_H3_MODEL_ID && CCC_VIDEO_MODEL_IDS.some((id) => id === modelId);
}

export function isCccMetasoV2TaskId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(value)
    && value !== 'capabilities' && value !== 'generations';
}

export function cccMetasoV2Protocol(modelId: string, withReferences = false): NormalizedModelExecutionProtocol {
  const generation = CCC_METASO_V2_PATHS.generation.slice('/v1'.length);
  const task = CCC_METASO_V2_PATHS.task.slice('/v1'.length);
  return {
    version: 2, mode: 'async', auth: { type: 'bearer' },
    submit: { method: 'POST', path: generation,
      ...(withReferences ? { headers: { ...REFERENCE_HEADERS }, maxBodyBytes: MAX_BODY_BYTES } : {}),
      body: { model: modelId, content: withReferences ? '{{seedanceContent}}' : [{ type: 'text', text: '{{prompt}}' }], duration: '{{duration}}',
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
      headers: { Authorization: 'Bearer ' + apiKey, Accept: 'application/json', 'Cache-Control': 'no-store',
        ...(path === CCC_METASO_V2_PATHS.capability ? REFERENCE_HEADERS : {}) },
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
    throw new Error('当前 CCC 视频连接未明确启用所选秘塔原生视频或没有已报价档位；本次未提交。请检查视频分组或服务版本。');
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
  const rules = CCC_METASO_VIDEO_RULES[id];
  const seedance = id.startsWith('seedance-');
  return {
    id, name: id, provider: 'cccapi', category: 'video', inputModalities: ['text', 'image'],
    description: h3 ? 'CCC 视频分组，支持公网参考素材，720p 档输出 768P'
      : seedance ? 'CCC 视频分组，支持本机参考图及已报价档位的 MP4 参考视频' : 'CCC 视频分组，支持本机参考图',
    videoCapability: {
      operations: h3 || seedance ? ['text-to-video', 'image-to-video', 'video-to-video'] : ['text-to-video', 'image-to-video'],
      resolutions: h3 ? ['480p', '720p', '1080p'] : [...rules.resolutions], defaultResolution: '720p',
      ratios: ['16:9', '9:16'], defaultRatio: '16:9',
      minDuration: 4, maxDuration: 15, defaultDuration: 4,
      durations: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
      supportsKeyframes: h3, allowFrameAndReferenceMix: h3,
      maxImageReferences: rules.references[0], maxVideoReferences: h3 || seedance ? rules.references[1] : 0, maxAudioReferences: h3 ? 3 : 0,
      ...(h3 ? { supportsStandaloneAudio: false } : {}),
      inputConstraints: {
        promptMinCharacters: 1,
        ...(h3 ? {
          referenceVideo: { totalDurationSeconds: { max: 15 } },
          referenceAudio: { totalDurationSeconds: { max: 15 } },
        } : { maxBase64DecodedBytes: CCC_REFERENCE_DECODED_BYTES,
          ...(seedance ? { referenceVideo: { durationSeconds: { min: 2, max: 15 },
            totalDurationSeconds: { max: rules.maxReferenceSeconds } } } : {}) }),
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
