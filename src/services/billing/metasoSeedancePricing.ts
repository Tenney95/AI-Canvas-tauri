/** 秘塔视频的人民币参考价和实时积分估价。 */
import type { BaseNodeData } from '../../types';
import type { MediaReference } from '../../types/aiTypes';
import { useAppStore } from '../../store/useAppStore';
import { getCanvasNodeById } from '../../utils/canvasRenderProjection';
import { isRemoteMediaUrl } from '../../utils/mediaUrl';
import { collectConnectedReferenceMedia, getMediaReferenceUrl } from '../ai/connectedReferenceMedia';
import { corsSafeFetch } from '../ai/httpTransport';
import { resolvePromptWithMediaRefs } from '../ai/promptResolver';
import { METASO_BASE_URL, METASO_H3_VIDEO, METASO_MODEL_MANIFEST } from '../ai/providers/metasoModelManifest';
import { mergeSandReferences } from '../ai/providers/sandVideoContract';
import { resolveProviderCatalogId } from '../ai/providerPolicies';
import { probeReferenceMediaMetadata } from '../ai/videoInputValidation';
import { getAssetUrlFromPath } from '../fileService';
import { resolveProjectGenerationPrompt } from '../projectSettingsService';
import { applyGenerationCameraPrompt } from '../shotlistPromptService';

type SeedanceRates = Readonly<{ withVideo: number; withoutVideo: number }>;

// 官网价格弹窗的人民币参考起价，单位为分/秒。
const RATES = new Map<string, Record<string, SeedanceRates>>([
  ['seedance-2.0-mini', { '480p': { withVideo: 9, withoutVideo: 14 }, '720p': { withVideo: 19, withoutVideo: 31 } }],
  ['seedance-2.0-fast', { '480p': { withVideo: 16, withoutVideo: 27 }, '720p': { withVideo: 35, withoutVideo: 58 } }],
  ['seedance-2.0', {
    '480p': { withVideo: 27, withoutVideo: 45 }, '720p': { withVideo: 58, withoutVideo: 96 },
    '1080p': { withVideo: 146, withoutVideo: 239 }, '4k': { withVideo: 300, withoutVideo: 487 },
  }],
  ['seedance-2.5', {
    '480p': { withVideo: 39, withoutVideo: 65 }, '720p': { withVideo: 87, withoutVideo: 146 },
    '1080p': { withVideo: 215, withoutVideo: 361 },
  }],
]);

type Workspace = ReturnType<typeof useAppStore.getState>;

export function resolveMetasoVideoPricingModel(modelRef: string, config: Workspace['config']) {
  const model = config.generalModels?.find(({ id }) => `general/${id}` === modelRef);
  if (!model || model.category !== 'video' || (model.modelId !== METASO_H3_VIDEO && !RATES.has(model.modelId))) return undefined;
  const connection = config.providers[model.providerConfigId];
  if (!connection || resolveProviderCatalogId(model.providerConfigId, connection) !== 'metaso'
    || (connection.baseUrl?.trim() || METASO_BASE_URL).replace(/\/+$/, '') !== METASO_BASE_URL) return undefined;
  return METASO_MODEL_MANIFEST.find(({ id, category }) => category === 'video' && id === model.modelId);
}

export function getMetasoSeedanceRates(modelId: string, resolution: string): SeedanceRates | undefined {
  const rates = RATES.get(modelId);
  const key = resolution.trim().toLowerCase();
  return rates && Object.hasOwn(rates, key) ? rates[key] : undefined;
}

export function estimateMetasoSeedanceMicros(rates: SeedanceRates, outputSeconds: number, videoSeconds: number | null): number | null {
  if (!Number.isInteger(outputSeconds) || outputSeconds < 4 || videoSeconds === null
    || !Number.isFinite(videoSeconds) || videoSeconds < 0) return null;
  const centsPerSecond = videoSeconds > 0 ? rates.withVideo : rates.withoutVideo;
  return Math.round((outputSeconds + videoSeconds) * centsPerSecond * 10_000);
}

interface MetasoQuoteMedia {
  inputVideoSeconds: number | null;
  inputAudioSeconds: number | null;
  inputImageCount: number;
}

async function sumReferenceSeconds(
  kind: 'video' | 'audio', references: readonly MediaReference[], signal: AbortSignal,
): Promise<number | null> {
  const urls = new Set(references.filter((ref) => ref.kind === kind).map((ref) => ref.url));
  const durations = await Promise.all([...urls].map(async (url) => {
    try {
      const { durationSeconds } = await probeReferenceMediaMetadata(kind, url, signal);
      return typeof durationSeconds === 'number' && Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : null;
    } catch {
      signal.throwIfAborted();
      return null;
    }
  }));
  return durations.reduce<number | null>((sum, duration) => sum === null || duration === null ? null : sum + duration, 0);
}

async function preferLocalMetasoH3Reference(reference: MediaReference, nodes: Workspace['nodes']): Promise<MediaReference> {
  if (!isRemoteMediaUrl(reference.url)) return reference;
  const source = reference.sourceNodeId ? getCanvasNodeById(nodes, reference.sourceNodeId)?.data : undefined;
  const sourceUrl = reference.kind === 'video' ? source?.videoUrl : reference.kind === 'audio' ? source?.audioUrl : source?.imageUrl;
  const matchesSource = reference.url === sourceUrl || reference.url === source?.sourceUrl;
  const path = reference.filePath || (matchesSource ? source?.filePath : undefined);
  return path ? { ...reference, url: await getAssetUrlFromPath(path) } : reference;
}

export async function resolveMetasoQuoteMedia(
  nodeId: string, data: BaseNodeData, duration: number, modelId: string, signal: AbortSignal,
): Promise<MetasoQuoteMedia> {
  const h3 = modelId === METASO_H3_VIDEO;
  const state = useAppStore.getState();
  const settings = state.projects.find(({ id }) => id === state.currentProjectId)?.settings;
  const prompt = applyGenerationCameraPrompt(resolveProjectGenerationPrompt({
    prompt: data.prompt ?? '', data, settings, customStyles: state.customStyles,
  }), state.nodes, data.cameraSettings, duration);
  const manual = (data.videoReferences ?? []).map((item): MediaReference => ({
    kind: item.mediaKind ?? 'image', role: item.role, origin: 'connection',
    url: item.provider === 'volcengine' && item.assetId && item.previewUrl ? item.previewUrl : item.url,
    sourceNodeId: item.sourceNodeId,
  }));
  const fromPrompt = /@(?:asset|drama|image)?\{/.test(prompt)
    ? (await resolvePromptWithMediaRefs(prompt, {
      preserveBindings: true, includeScriptImages: true, preferLocalMedia: h3, cameraSettings: data.cameraSettings, signal,
    })).references
    : [];
  const linked = collectConnectedReferenceMedia(nodeId, state).references;
  const all = [...manual, ...fromPrompt, ...linked];
  const references = h3 ? await Promise.all(all.map((reference) => preferLocalMetasoH3Reference(reference, state.nodes))) : all;
  const refs = mergeSandReferences(references.map((reference) => ({
    ...reference, role: reference.kind === 'audio' ? 'reference_audio' : reference.role,
    url: getMediaReferenceUrl(reference),
  }))).filter(({ url }) => url.trim());
  const [inputVideoSeconds, inputAudioSeconds] = await Promise.all([
    sumReferenceSeconds('video', refs, signal), h3 ? 0 : sumReferenceSeconds('audio', refs, signal),
  ]);
  return { inputVideoSeconds, inputAudioSeconds, inputImageCount: refs.filter(({ kind }) => kind === 'image').length };
}

export const METASO_QUOTE_TTL_MS = 60_000;
const quoteCache = new Map<string, { credits: number; expiresAt: number }>();
let h3RetailReference: { yuanPerCredit: number; expiresAt: number } | undefined;

async function readMetasoPricingJson(url: string, signal: AbortSignal, body?: string): Promise<unknown> {
  signal.throwIfAborted();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await corsSafeFetch(url, {
    method: body === undefined ? 'GET' : 'POST', headers,
    ...(body === undefined ? { cache: 'no-store' as const } : { body }),
    credentials: 'omit', redirect: 'error', signal: deadline,
  }, { sensitive: true });
  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }
  const reader = response.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let size = 0;
  let json = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      deadline.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > 16 * 1024) {
        await reader.cancel();
        return null;
      }
      json += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(json + decoder.decode()) as unknown;
}

export async function fetchMetasoH3YuanPerCredit(signal: AbortSignal): Promise<number | null> {
  signal.throwIfAborted();
  if (h3RetailReference && h3RetailReference.expiresAt > Date.now()) return h3RetailReference.yuanPerCredit;
  const result = await readMetasoPricingJson(new URL('/api/h3/prices', METASO_BASE_URL).href, signal) as {
    errCode?: unknown;
    data?: { displayReference?: { retailMaxPackage?: { packagePriceYuan?: unknown; packageCredits?: unknown } } };
  } | null;
  const retail = result?.data?.displayReference?.retailMaxPackage;
  const price = retail?.packagePriceYuan;
  const credits = retail?.packageCredits;
  if (result?.errCode !== 0 || typeof price !== 'number' || !Number.isFinite(price) || price <= 0
    || typeof credits !== 'number' || !Number.isFinite(credits) || credits <= 0) return null;
  const yuanPerCredit = price / credits;
  if (!Number.isFinite(yuanPerCredit) || yuanPerCredit <= 0) return null;
  h3RetailReference = { yuanPerCredit, expiresAt: Date.now() + METASO_QUOTE_TTL_MS };
  return yuanPerCredit;
}

export async function fetchMetasoVideoCredits(
  model: string, resolution: string, outputVideoSeconds: number, media: MetasoQuoteMedia, signal: AbortSignal,
): Promise<number | null> {
  signal.throwIfAborted();
  const { inputVideoSeconds, inputImageCount } = media;
  // H3 标准通道的参考音频免费，账户端 Context IR 另计。
  const inputAudioSeconds = model === METASO_H3_VIDEO ? 0 : media.inputAudioSeconds;
  if (inputVideoSeconds === null || inputAudioSeconds === null) return null;
  const body = JSON.stringify({ model, resolution, outputVideoSeconds, inputVideoSeconds, inputAudioSeconds, inputImageCount,
    taskType: 'GENERATION', contextIrEnabled: false });
  const cached = quoteCache.get(body);
  if (cached && cached.expiresAt > Date.now()) return cached.credits;
  const result = await readMetasoPricingJson(`${METASO_BASE_URL}/v2/credits/estimate`, signal, body) as {
    errCode?: unknown; data?: { totalCreditCost?: unknown };
  } | null;
  const credits = result?.data?.totalCreditCost;
  if (result?.errCode !== 0 || typeof credits !== 'number' || !Number.isFinite(credits) || credits < 0) return null;
  if (quoteCache.size >= 64) {
    const oldest = quoteCache.keys().next().value;
    if (oldest !== undefined) quoteCache.delete(oldest);
  }
  quoteCache.set(body, { credits, expiresAt: Date.now() + METASO_QUOTE_TTL_MS });
  return credits;
}
