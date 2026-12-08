/**
 * uploadService — 本地参考媒体上传到远端托管服务
 * 将 asset://localhost/... 或 data:... 等本地媒体转为模型可读取的 URL
 *
 * 上传策略：
 *  - APIMart 连接 → /uploads/images、/uploads/audios、/uploads/videos（需 API Key）
 *  - ToAPIs 连接 → 当前站点 /uploads/{images,videos,audios}（仅使用该连接 Key）
 *  - LibAPI 连接 → /v1/files（仅使用该连接 Key）
 *  - MiniMax 官方连接 → /v1/files/upload（返回当前连接的 mm_file 素材引用）
 *  - 火山方舟官方连接 → 私有北京 TOS 公网上传、内网预签名链接（只在内存缓存）
 *  - 内置中转站 → 优先专用上传或随模型请求传文件，不改传图床
 *  - 其他连接 → 启用的连接图片图床或全局公共托管（默认 Uguu）
 *
 * 缓存策略：
 *  - 内存缓存：同一进程内即时复用
 *  - localStorage 持久化缓存：跨进程/Session 复用，2.5 小时过期后自动重传
 */
import { isLocalMediaUrl, isRemoteMediaUrl, isTauriAssetUrl, localMediaUrlToPath } from '../utils/mediaUrl';
import { useAppStore } from '../store/useAppStore';
import { APIMART_BASE_URL, LIBAPI_BASE_URL, TOAPIS_API_SITES, TOAPIS_BASE_URL } from '../constants/api';
import { bytePartsToBase64Async, getAssetUrlFromPath, isTauriEnv } from './fs/core';
import {
  assertMediaDataUrlSize,
  assertMediaDataUrlWithinLimitAsync,
  consumeMediaDataUrlBudgetBytes,
  isMediaDataUrl,
  readFileToDataUrl,
  type MediaDataUrlBudget,
  type MediaDataUrlKind,
} from './fileService';
import { invoke } from '@tauri-apps/api/core';
import { lstat } from '@tauri-apps/plugin-fs';
import { prepareReferenceImageUpload, prepareApimartImageUpload } from './ai/referenceImageUpload';
import { corsSafeFetch } from './ai/httpTransport';
import { getProviderPolicy, resolveProviderCatalogId, type ProviderPolicy } from './ai/providerPolicies';
import { sha256BytesHex } from './mediaDataUrl';
import { redactModelProtocolError, redactModelProtocolErrorText } from './ai/modelProtocolHttp';
import { assertMinimaxResponse, resolveMinimaxBaseUrl } from './ai/providers/minimaxModelManifest';
import { assertMetasoBaseUrl, METASO_BASE_URL } from './ai/providers/metasoModelManifest';
import type { ApiProviderConfig } from '../types';
import { uploadCustomImage } from './imageHostingService';
import { startUploadDiagnostics, logUploadFailureResponse, logUploadNetworkFailure, logUploadTransport } from './uploadDiagnostics';
import { resolveGlobalImageHosting, UGUU_UPLOAD_URL } from './imageHostingTemplates';
import type { ImageHostingConfig, PublicImageHostingProvider } from '../types/imageHosting';
import { assertVolcengineTosEndpoint, assertVolcengineTosMediaSize, uploadVolcengineTosReference } from './ai/providers/volcengineTosUpload';

const DEFAULT_UPLOAD_BASE = APIMART_BASE_URL;

/** 上传缓存 TTL：2.5 小时，给图床地址失效预留半小时安全窗口 */
const UPLOAD_TTL_MS = 150 * 60 * 1000;

/** localStorage key */
const CACHE_STORAGE_KEY = 'canvas-upload-cache-v4';

/** 包含排队时间；到期会中止 fetch 或调用 Rust cancel_proxy_fetch。 */
export const UPLOAD_TIMEOUT_MS = 120_000;

// ── 持久化缓存 ──

interface CacheEntry {
  remoteUrl: string;
  uploadedAt: number;
}

interface UploadIdentity {
  key: string;
  cacheable: boolean;
  source?: { digest: string; bytes: number };
}

type MinimaxFilePurpose = 'video_generation_input' | 'image_generation_input';

type UploadConnection = Readonly<Pick<ApiProviderConfig, 'catalogId' | 'baseUrl' | 'apiKey' | 'imageHosting' | 'tosUpload'> & {
  kind: MediaDataUrlKind;
  globalImageHosting?: { provider: PublicImageHostingProvider; config: ImageHostingConfig };
}>;

function dedicatedUploadForKind(policy: Readonly<ProviderPolicy>, kind: MediaDataUrlKind): ProviderPolicy['upload'] {
  return policy.upload === 'apimart' && kind === 'other' ? undefined : policy.upload;
}

function captureUploadConnection(provider: string, kind: MediaDataUrlKind = 'image'): UploadConnection {
  const config = useAppStore.getState().config;
  const connection = config.providers[provider];
  const policy = getProviderPolicy(resolveProviderCatalogId(provider, connection));
  const upload = dedicatedUploadForKind(policy, kind);
  // 专用上传及禁止公共托管的连接忽略无效图床配置，也不把它纳入缓存与换配置检查。
  const allowsHosting = !upload && policy.publicUploadFallback !== 'deny';
  const imageHosting = allowsHosting ? connection?.imageHosting : undefined;
  const useGlobalHosting = allowsHosting && kind !== 'other' && !(kind === 'image' && imageHosting?.enabled);
  return { catalogId: connection?.catalogId, baseUrl: connection?.baseUrl, apiKey: connection?.apiKey?.trim() ?? '',
    imageHosting: imageHosting ? structuredClone(imageHosting) : undefined, kind,
    tosUpload: upload === 'volcengine-tos' && connection?.tosUpload ? structuredClone(connection.tosUpload) : undefined,
    globalImageHosting: useGlobalHosting ? {
      provider: config.imageHosting?.provider ?? 'uguu', config: resolveGlobalImageHosting(config.imageHosting),
    } : undefined };
}

function assertUploadConnection(provider: string, expected: UploadConnection): void {
  const current = captureUploadConnection(provider, expected.kind);
  if (current.catalogId !== expected.catalogId || current.baseUrl !== expected.baseUrl || current.apiKey !== expected.apiKey
    || JSON.stringify(current.imageHosting) !== JSON.stringify(expected.imageHosting)
    || JSON.stringify(current.tosUpload) !== JSON.stringify(expected.tosUpload)
    || JSON.stringify(current.globalImageHosting) !== JSON.stringify(expected.globalImageHosting)) {
    throw new Error('参考素材上传期间连接配置已变化（含图床设置），请重新发起');
  }
}

/** 与现有文件指纹使用相同的固定块链，核对真正读取的上传副本。 */
async function fingerprintUploadBlob(blob: Blob, signal?: AbortSignal): Promise<string> {
  let previous = await sha256BytesHex(new TextEncoder().encode('asset-image-sha256-chain-v1'));
  for (let offset = 0; offset < blob.size; offset += 256 * 1024) {
    signal?.throwIfAborted();
    const chunk = new Uint8Array(await blob.slice(offset, offset + 256 * 1024).arrayBuffer());
    const input = new Uint8Array(32 + chunk.length);
    input.set(Uint8Array.from(previous.match(/../g)!, (hex) => parseInt(hex, 16)));
    input.set(chunk, 32);
    previous = await sha256BytesHex(input);
  }
  signal?.throwIfAborted();
  return sha256BytesHex(new TextEncoder().encode(`${previous}:${blob.size}`));
}

function loadPersistentCache(): Record<string, CacheEntry> {
  try {
    const raw = localStorage.getItem(CACHE_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as Record<string, CacheEntry>) : {};
  } catch {
    return {};
  }
}

function savePersistentCache(cache: Record<string, CacheEntry>) {
  try {
    localStorage.setItem(CACHE_STORAGE_KEY, JSON.stringify(cache));
  } catch {
    // localStorage 满了则清理过期项后重试一次
    pruneExpiredCache(cache);
    try { localStorage.setItem(CACHE_STORAGE_KEY, JSON.stringify(cache)); } catch { /* ignore */ }
  }
}

function pruneExpiredCache(cache: Record<string, CacheEntry>) {
  const now = Date.now();
  for (const key of Object.keys(cache)) {
    if (now - cache[key].uploadedAt > UPLOAD_TTL_MS) {
      delete cache[key];
    }
  }
}

/** 对 data: URL 取 hash，避免超长 key 撑爆 localStorage */
async function cacheKey(
  url: string,
  provider: string,
  kind: MediaDataUrlKind,
  connection: UploadConnection,
  signal?: AbortSignal,
): Promise<UploadIdentity> {
  // 只持久化单向摘要；换站点或换 Key 后不能沿用另一连接的上传结果。
  const connectionDigest = await sha256BytesHex(new TextEncoder().encode(JSON.stringify([
    'native-lossless-v1', provider, connection.catalogId ?? '', connection.baseUrl ?? '', connection.apiKey, connection.imageHosting,
    connection.globalImageHosting,
    connection.tosUpload,
  ])));
  signal?.throwIfAborted();
  const scope = `${provider || 'default'}:${kind}:${connectionDigest}`;
  if (!isMediaDataUrl(url)) {
    const path = localMediaUrlToPath(url);
    if (path && isTauriEnv()) {
      try {
        const info = await lstat(path);
        if (getProviderPolicy(resolveProviderCatalogId(provider, connection)).upload === 'volcengine-tos') assertVolcengineTosMediaSize(info.size, kind);
        else assertMediaDataUrlSize(info.size, kind, mediaKindLabel(kind));
        const { fingerprintAssetImage } = await import('./fs/assetImageMetadata');
        const source = await fingerprintAssetImage(path, signal);
        signal?.throwIfAborted();
        return { key: `${scope}:file:${source.bytes}:${source.digest}`, source, cacheable: true };
      } catch {
        signal?.throwIfAborted();
        // 现有权限读不到指纹时仍可沿用原素材读取入口，但不猜测缓存身份。
      }
    }
    return { key: `${scope}:uncached:${crypto.randomUUID()}`, cacheable: false };
  }
  // 两个不同种子的 32 位散列 + 完整长度，避免旧版单一 32 位 hash 碰撞；
  // 不把 header/payload 原文放入 Map 和 localStorage，避免额外持有 Data URL 副本。
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  const yieldEveryChars = 1024 * 1024;
  for (let index = 0; index < url.length; index += 1) {
    const code = url.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second ^ code, 0x5bd1e995);
    second ^= second >>> 13;
    if ((index + 1) % yieldEveryChars === 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      if (signal?.aborted) throw abortReason(signal);
    }
  }
  if (signal?.aborted) throw abortReason(signal);
  return { key: `${scope}:data:${url.length}:${first >>> 0}:${second >>> 0}`, cacheable: true };
}

/** 内存缓存使用短 key，避免把大型 data URL 持有到进程退出。 */
const memCache = new Map<string, CacheEntry>();
interface PendingUpload {
  promise: Promise<string>;
  controller: AbortController;
  consumers: number;
  settled: boolean;
}

const pendingUploads = new Map<string, PendingUpload>();
let uploadQueueTail: Promise<void> = Promise.resolve();

class UploadQueueQuarantinedError extends Error {
  constructor() {
    super('上一个媒体上传仍在原生层取消中，已隔离新上传；请稍后重试');
    this.name = 'UploadQueueQuarantinedError';
  }
}

interface UploadQueueQuarantine {
  operation: Promise<unknown>;
}

let uploadQueueQuarantine: UploadQueueQuarantine | null = null;
const queuedUploadControllers = new Set<AbortController>();

function mediaKindLabel(kind: MediaDataUrlKind): string {
  if (kind === 'video') return '视频参考';
  if (kind === 'audio') return '音频参考';
  if (kind === 'image') return '图片参考';
  return '文件';
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('请求已取消', 'AbortError');
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

async function runUploadSerially<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  externalSignal?: AbortSignal,
): Promise<T> {
  const previous = uploadQueueTail.catch(() => undefined);
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  uploadQueueTail = previous.then(() => gate);

  const operationController = new AbortController();
  queuedUploadControllers.add(operationController);
  const cancelFromCaller = () => {
    if (!operationController.signal.aborted) {
      operationController.abort(abortReason(externalSignal!));
    }
  };
  if (externalSignal?.aborted) cancelFromCaller();
  else externalSignal?.addEventListener('abort', cancelFromCaller, { once: true });
  const timeoutId = setTimeout(() => {
    if (!operationController.signal.aborted) {
      operationController.abort(new Error(`媒体上传等待超过 ${UPLOAD_TIMEOUT_MS / 1000} 秒，已取消`));
    }
  }, UPLOAD_TIMEOUT_MS);

  let operationPromise: Promise<T> | null = null;
  let operationSettled = false;
  const quarantineIfStillRunning = () => {
    if (!operationPromise || operationSettled) return;
    const quarantine = { operation: operationPromise };
    uploadQueueQuarantine = quarantine;
    for (const queuedController of queuedUploadControllers) {
      if (!queuedController.signal.aborted) {
        queuedController.abort(new UploadQueueQuarantinedError());
      }
    }
  };
  operationController.signal.addEventListener('abort', quarantineIfStillRunning, { once: true });
  try {
    await raceWithAbort(previous, operationController.signal);
    queuedUploadControllers.delete(operationController);
    if (operationController.signal.aborted) throw abortReason(operationController.signal);
    operationPromise = Promise.resolve().then(() => operation(operationController.signal));
    // 调用方可在取消/超时时立即收到拒绝，但串行 gate 只能在底层 operation
    // 真正结算后释放。若原生 invoke 未结算，后续上传会继续隔离在队列外。
    const settleOperation = () => {
      operationSettled = true;
      release();
      if (uploadQueueQuarantine?.operation === operationPromise) {
        uploadQueueQuarantine = null;
      }
    };
    void operationPromise.then(settleOperation, settleOperation);
    return await raceWithAbort(operationPromise, operationController.signal);
  } finally {
    clearTimeout(timeoutId);
    queuedUploadControllers.delete(operationController);
    operationController.signal.removeEventListener('abort', quarantineIfStillRunning);
    externalSignal?.removeEventListener('abort', cancelFromCaller);
    if (!operationPromise) release();
  }
}

function waitForPendingUpload(entry: PendingUpload, signal?: AbortSignal): Promise<string> {
  entry.consumers += 1;
  return raceWithAbort(entry.promise, signal).finally(() => {
    entry.consumers = Math.max(0, entry.consumers - 1);
    if (!entry.settled && entry.consumers === 0 && signal?.aborted && !entry.controller.signal.aborted) {
      entry.controller.abort(abortReason(signal));
    }
  });
}

function pruneExpiredMemoryCache(now = Date.now()) {
  for (const [key, entry] of memCache) {
    if (now - entry.uploadedAt > UPLOAD_TTL_MS) memCache.delete(key);
  }
}

/** 判断是否为本地图片 URL（需上传后才能发给远程 AI） */
export const isLocalImageUrl = isLocalMediaUrl;

async function decodeBase64DataUrlParts(
  dataUrl: string,
  payloadStart: number,
  signal?: AbortSignal,
): Promise<Array<Uint8Array<ArrayBuffer>>> {
  const sourceChunkChars = 32 * 1024;
  const parts: Array<Uint8Array<ArrayBuffer>> = [];
  let carry = '';
  let chunksSinceYield = 0;
  for (let offset = payloadStart; offset < dataUrl.length; offset += sourceChunkChars) {
    if (signal?.aborted) throw abortReason(signal);
    const end = Math.min(offset + sourceChunkChars, dataUrl.length);
    const normalized = carry + dataUrl.slice(offset, end).replace(/[\t\n\f\r ]/g, '');
    const isLast = end === dataUrl.length;
    const decodableLength = isLast
      ? normalized.length
      : normalized.length - (normalized.length % 4);
    if (decodableLength > 0) {
      const binary = atob(normalized.slice(0, decodableLength));
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
      }
      parts.push(bytes);
    }
    carry = normalized.slice(decodableLength);
    chunksSinceYield += 1;
    if (chunksSinceYield >= 32) {
      chunksSinceYield = 0;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      if (signal?.aborted) throw abortReason(signal);
    }
  }
  if (carry) {
    const binary = atob(carry);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    parts.push(bytes);
  }
  return parts;
}

/** data URL → Blob；分块解码并定期让出事件循环，避免构造整文件大小的 binary string。 */
async function dataUrlToBlob(
  dataUrl: string,
  signal?: AbortSignal,
): Promise<{ blob: Blob; ext: string }> {
  if (signal?.aborted) throw abortReason(signal);
  const commaIndex = dataUrl.indexOf(',');
  if (commaIndex < 0) throw new Error('Data URL 格式无效：缺少内容分隔符');
  const header = dataUrl.slice(0, commaIndex);
  const mime = header.match(/^data:(.*?);/i)?.[1] || 'image/png';
  let parts: BlobPart[];
  if (/;base64(?:;|$)/i.test(header)) {
    parts = await decodeBase64DataUrlParts(dataUrl, commaIndex + 1, signal);
  } else {
    parts = [decodeURIComponent(dataUrl.slice(commaIndex + 1))];
  }
  if (signal?.aborted) throw abortReason(signal);
  return { blob: new Blob(parts, { type: mime }), ext: mime.split('/')[1] || 'png' };
}

/** 内联图片也复用上传压缩；分块编解码，未转换时保留原 data URL。 */
export async function prepareReferenceImageDataUrl(dataUrl: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  if (!/^data:image\/(?:png|jpeg|jpg)(?:;[^,]*)?;base64,/i.test(dataUrl)) return dataUrl;
  await assertMediaDataUrlWithinLimitAsync(dataUrl, 'image', '参考图', signal);
  const { blob } = await dataUrlToBlob(dataUrl, signal);
  const prepared = await prepareReferenceImageUpload(blob, signal);
  if (prepared === blob) return dataUrl;
  const bytes = new Uint8Array(await prepared.arrayBuffer());
  const encoded = await bytePartsToBase64Async([bytes], signal);
  signal?.throwIfAborted();
  return `data:${prepared.type};base64,${encoded}`;
}

/** fetch URL → Blob（Tauri asset protocol 的本地 URL 可通过 fetch 获取） */
async function fetchUrlToBlob(
  url: string,
  kind: MediaDataUrlKind,
  label: string,
  signal?: AbortSignal,
): Promise<{ blob: Blob; ext: string }> {
  // 已有 asset URL 与界面使用同一地址，保留协议、编码和查询参数；仅 file URL 需要转换。
  const localPath = isTauriAssetUrl(url) ? undefined : localMediaUrlToPath(url);
  const readUrl = localPath && isTauriEnv() ? await getAssetUrlFromPath(localPath) : url;
  const response = await fetch(readUrl, { signal });
  if (!response.ok) {
    const hint = response.status === 404 ? '，参考素材已失效或文件不可访问，请重新选择或导入素材' : '';
    throw new Error(`获取本地${label}失败 (${response.status})${hint}`);
  }
  const contentLength = Number(response.headers.get('Content-Length'));
  if (Number.isFinite(contentLength) && contentLength >= 0) {
    assertMediaDataUrlSize(contentLength, kind, label);
  }
  const blob = await response.blob();
  assertMediaDataUrlSize(blob.size, kind, label);
  const contentType = response.headers.get('Content-Type') || '';
  const ext = contentType.split('/')[1] || url.split('.').pop()?.split('?')[0] || 'png';
  return { blob, ext };
}

/** URL → Blob（自动判定 data: 或 asset:） */
async function urlToBlob(
  url: string,
  kind: MediaDataUrlKind,
  label = mediaKindLabel(kind),
  signal?: AbortSignal,
  expectedSource?: UploadIdentity['source'],
  prepareImage = true,
): Promise<{ blob: Blob; ext: string }> {
  const source = await (isMediaDataUrl(url)
    ? dataUrlToBlob(url, signal)
    : fetchUrlToBlob(url, kind, label, signal));
  if (expectedSource && (source.blob.size !== expectedSource.bytes
    || await fingerprintUploadBlob(source.blob, signal) !== expectedSource.digest)) {
    throw new Error('参考素材在读取期间发生变化，请重新上传');
  }
  signal?.throwIfAborted();
  const blob = kind === 'image' && prepareImage ? await prepareReferenceImageUpload(source.blob, signal) : source.blob;
  return blob === source.blob ? source : { blob, ext: blob.type === 'image/png' ? 'png' : blob.type === 'image/jpeg' ? 'jpg' : source.ext };
}

/** 公共托管保留媒体 MIME 和原字节，仅把 MIME 别名转换为常见文件后缀。 */
function publicUploadExtension(url: string, kind: MediaDataUrlKind, ext: string): string {
  const mimeExtension = ext.toLowerCase().split(';')[0].trim();
  const pathExtension = localMediaUrlToPath(url)?.match(/\.([a-z0-9]{1,10})$/i)?.[1]?.toLowerCase();
  const extension = mimeExtension === 'octet-stream' && pathExtension ? pathExtension : mimeExtension;
  const aliases: Record<string, string> = { jpeg: 'jpg', quicktime: 'mov', 'x-wav': 'wav', wave: 'wav', 'vnd.wave': 'wav', 'x-m4a': 'm4a' };
  const normalized = kind === 'audio' && extension === 'mp4' ? 'm4a'
    : kind === 'audio' && extension === 'mpeg' ? 'mp3' : aliases[extension] ?? extension;
  return normalized.replace(/[^a-z0-9]/g, '') || 'bin';
}

/** ToAPIs 不回退到其他连接凭据或公共图床；同一 Key 的两站由用户显式选择。 */
async function uploadToToapis(url: string, connection: UploadConnection, kind: MediaDataUrlKind, signal?: AbortSignal, source?: UploadIdentity['source']): Promise<string> {
  const apiKey = connection?.apiKey?.trim();
  if (!apiKey) throw new Error('ToAPIs 参考素材上传失败：请在「设置 → API Key → ToAPIs」填写当前连接的 Key');
  const baseUrl = (connection.baseUrl || TOAPIS_BASE_URL).trim().replace(/\/+$/, '');
  if (!TOAPIS_API_SITES.some((site) => site.baseUrl === baseUrl)) {
    throw new Error('ToAPIs 上传站点无效，请在「设置 → API Key → ToAPIs → API 站点」重新选择国内站或国际站');
  }
  const { blob, ext } = await urlToBlob(url, kind, undefined, signal, source);
  const limit = (kind === 'image' ? 10 : 50) * 1024 * 1024;
  if (blob.size > limit) throw new Error(`ToAPIs ${mediaKindLabel(kind)}单个文件不能超过 ${kind === 'image' ? 10 : 50} MB`);
  const allowed = kind === 'image' ? ['jpg', 'jpeg', 'png', 'webp', 'gif']
    : kind === 'video' ? ['mp4', 'webm', 'mov', 'quicktime'] : ['mp3', 'mpeg', 'wav', 'x-wav', 'm4a', 'mp4', 'x-m4a'];
  const extension = ext.toLowerCase().split(';')[0];
  if (!allowed.includes(extension)) throw new Error(`ToAPIs ${mediaKindLabel(kind)}格式不支持，请改用${kind === 'image' ? ' JPG / PNG / WebP / GIF' : kind === 'video' ? ' MP4 / WebM / MOV' : ' MP3 / WAV / M4A'}`);
  const form = new FormData();
  const filenameExt = extension === 'quicktime' ? 'mov' : extension === 'mpeg' ? 'mp3' : extension === 'x-wav' ? 'wav' : extension === 'x-m4a' || kind === 'audio' && extension === 'mp4' ? 'm4a' : extension;
  form.append('file', blob, `reference.${filenameExt}`);
  form.append('purpose', 'generation');
  const response = await corsSafeFetch(`${baseUrl}/uploads/${kind === 'image' ? 'images' : kind === 'video' ? 'videos' : 'audios'}`, {
    method: 'POST', headers: { Authorization: `Bearer ${apiKey}` }, body: form, signal,
  });
  signal?.throwIfAborted();
  if (!response.ok) throw new Error(`ToAPIs ${mediaKindLabel(kind)}上传失败（HTTP ${response.status}），请检查当前站点、Key 权限与文件限制`);
  const result = await response.json().catch(() => {
    throw new Error(`ToAPIs ${mediaKindLabel(kind)}上传返回了无效 JSON`);
  }) as { success?: boolean; data?: { url?: unknown } };
  if (result.success !== true || typeof result.data?.url !== 'string' || !isRemoteMediaUrl(result.data.url)) {
    throw new Error(`ToAPIs ${mediaKindLabel(kind)}上传未返回有效公网 URL`);
  }
  return result.data.url;
}

/** 只读完整、有界的错误 JSON；网页和任意服务端文案都不带回日志或界面。 */
async function readLibapiUploadFailure(response: Response, signal?: AbortSignal): Promise<{ codes: string[]; html: boolean }> {
  signal?.throwIfAborted();
  const empty = { codes: [] as string[], html: (response.headers.get('Content-Type') ?? '').toLowerCase().includes('html') };
  const maxBytes = 8 * 1024;
  if (empty.html || Number(response.headers.get('Content-Length')) > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    signal?.throwIfAborted();
    return empty;
  }

  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    reader = response.body?.getReader();
  } catch {
    signal?.throwIfAborted();
    return empty;
  }
  if (!reader) return empty;
  const cancel = () => { void reader?.cancel().catch(() => undefined); };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      if (size + value.byteLength > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return empty;
      }
      chunks.push(value);
      size += value.byteLength;
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    const text = new TextDecoder().decode(bytes).trim();
    if (/^<(?:!doctype\s+html|html\b)/iu.test(text)) return { codes: [], html: true };
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty;
    const root = parsed as Record<string, unknown>;
    const error = root.error && typeof root.error === 'object' && !Array.isArray(root.error)
      ? root.error as Record<string, unknown> : root;
    return { codes: [error.code, root.code, error.type, root.type].filter((code): code is string => typeof code === 'string'), html: false };
  } catch {
    await reader.cancel().catch(() => undefined);
    signal?.throwIfAborted();
    return empty;
  } finally {
    signal?.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

async function libapiUploadError(response: Response, apiKey: string, kind: MediaDataUrlKind, signal?: AbortSignal): Promise<Error> {
  const { codes, html } = await readLibapiUploadFailure(response, signal);
  signal?.throwIfAborted();
  // 具体 code 优先，只有它不能识别时才参考较宽泛的 type。
  const code = codes.find((value) => [
    'api_key_inactive', 'insufficient_permissions', 'content_policy_violation',
    'model_not_allowed', 'model_not_available_for_api_key', 'api_key_quota_exceeded', 'insufficient_funds',
  ].includes(value));
  let hint = '服务端未接受上传，请核对当前连接与参考素材，或联系 LibAPI 核查。';
  if (response.status === 401) {
    hint = '当前连接的 Key 未通过认证，请核对是否填写完整、有效或已过期。';
  } else if (response.status === 403) {
    if (code === 'api_key_inactive') {
      hint = '当前连接的 Key 已停用、删除或撤销，请到 LibAPI 控制台「API 密钥」恢复或更换 Key。';
    } else if (code === 'insufficient_permissions') {
      hint = '当前 Key 权限不足，请到 LibAPI 控制台「API 密钥」核对并开启「文件」权限；模型权限与文件权限分别配置。';
    } else if (code === 'content_policy_violation') {
      hint = '参考素材被 LibAPI 的安全策略拒绝，请调整素材或联系平台核查。';
    } else if (code === 'model_not_allowed') {
      hint = '当前 Key 的模型访问范围受限，请核对这把 Key 的可用模型。';
    } else if (code === 'model_not_available_for_api_key') {
      hint = '当前接口或模型未向 API Key 开放，请按 LibAPI 文档选择可用接口。';
    } else {
      hint = html
        ? '上传返回了访问拒绝页面，可能受网关或访问策略限制，请联系 LibAPI 核查。'
        : '服务端拒绝上传，但未提供可识别的原因；请先核对当前 Key 的「文件」权限，已开启则联系 LibAPI 核查。';
    }
  } else if (response.status === 402) {
    hint = code === 'api_key_quota_exceeded'
      ? '当前 Key 的总额度已用完，请到 LibAPI 控制台核对或调整这把 Key 的额度。'
      : '账户或 Key 额度受限，请到 LibAPI 核对账户余额及当前 Key 额度。';
  } else if (response.status === 413) {
    hint = '文件或请求体超过服务端大小限制；LibAPI 单文件上限为 50 MB，请压缩或更换素材。';
  } else if (response.status === 400) {
    hint = '上传参数或素材不被接受，请核对文件格式、内容与接口要求。';
  } else if (response.status === 429) {
    hint = '上传频率或服务容量受限，请稍后手动重试。';
  } else if (response.status >= 500) {
    hint = 'LibAPI 上传服务暂不可用，请稍后手动重试。';
  }
  // 请求 ID 方便平台定位；不让异常头把 Key、地址或自由文本带到界面。
  const requestId = response.headers.get('X-Request-Id')?.trim();
  const safeRequestId = requestId && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/u.test(requestId)
    && !/^(?:https?|file|asset|data|blob|wss?|ftp):/iu.test(requestId)
    && !/^sk-/iu.test(requestId) && !requestId.includes(apiKey) && !requestId.includes(encodeURIComponent(apiKey));
  return new Error(`LibAPI ${mediaKindLabel(kind)}上传失败（HTTP ${response.status}）：${hint}${safeRequestId ? `；请求 ID：${requestId}` : ''}`);
}

/** LibAPI 参考素材只使用当前连接上传，不借用公共图床或其他连接的 Key。 */
async function uploadToLibapi(url: string, connection: UploadConnection, kind: MediaDataUrlKind, signal?: AbortSignal, source?: UploadIdentity['source']): Promise<string> {
  const apiKey = connection?.apiKey?.trim();
  if (!apiKey) throw new Error('LibAPI 参考素材上传失败：请在「设置 → API Key → LibAPI」填写当前连接的 Key');
  const baseUrl = (connection.baseUrl || LIBAPI_BASE_URL).trim().replace(/\/+$/, '');
  if (baseUrl !== LIBAPI_BASE_URL) throw new Error('LibAPI 上传地址无效，请在「设置 → API Key → LibAPI」恢复官方接口地址');
  const { blob, ext } = await urlToBlob(url, kind, undefined, signal, source);
  if (blob.size > 50 * 1024 * 1024) throw new Error('LibAPI 单个上传文件不能超过 50 MB；模型自身的素材限制仍需分别满足');
  const extension = ext.toLowerCase().split(';')[0];
  const aliases: Record<string, string> = { jpeg: 'jpg', quicktime: 'mov', mpeg: 'mp3', 'x-wav': 'wav', 'x-m4a': 'm4a' };
  const filenameExt = kind === 'audio' && extension === 'mp4' ? 'm4a' : aliases[extension] ?? extension;
  const allowed = kind === 'image' ? ['jpg', 'png', 'webp', 'gif', 'heic']
    : kind === 'video' ? ['mp4', 'webm', 'mov'] : kind === 'audio' ? ['mp3', 'wav', 'm4a'] : [];
  if (!allowed.includes(filenameExt)) throw new Error(`LibAPI ${mediaKindLabel(kind)}格式不支持，请按厂商文档转换文件格式后重试`);
  const form = new FormData();
  form.append('file', blob, `reference.${filenameExt}`);
  const response = await corsSafeFetch(`${baseUrl}/files`, {
    method: 'POST', headers: { Authorization: `Bearer ${apiKey}` }, body: form, signal,
  });
  signal?.throwIfAborted();
  if (!response.ok) throw await libapiUploadError(response, apiKey, kind, signal);
  const result = await response.json().catch(() => {
    signal?.throwIfAborted();
    throw new Error('LibAPI 上传返回了无效 JSON');
  }) as { url?: unknown } | null;
  signal?.throwIfAborted();
  if (typeof result?.url !== 'string' || !isRemoteMediaUrl(result.url)) {
    throw new Error('LibAPI 上传未返回有效公网 URL，本次尚未提交生成请求；请重试上传');
  }
  return result.url;
}

/** 官方文件 ID 为 int64；在 JSON 数值转为 Number 前保留其原始十进制值。 */
async function readMinimaxUploadResponse(response: Response, signal?: AbortSignal): Promise<unknown> {
  const limit = 16 * 1024;
  const reader = response.body?.getReader();
  if (!reader) throw new Error('MiniMax 上传响应为空');
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener('abort', cancel, { once: true });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  let bytes = 0;
  try {
    while (true) {
      signal?.throwIfAborted();
      const chunk = await reader.read();
      signal?.throwIfAborted();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > limit) throw new Error('MiniMax 上传响应超过大小限制');
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
    // 只改完整的十进制 JSON token，不处理小数、指数或引号内的文本。
    return JSON.parse(text.replace(/("file_id"\s*:\s*)(\d+)(?=\s*[,}])/g, '$1"$2"')) as unknown;
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    signal?.throwIfAborted();
    if (error instanceof SyntaxError || error instanceof TypeError) throw new Error('MiniMax 上传返回了无效 JSON', { cause: error });
    throw error;
  } finally {
    signal?.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

/** 官方素材直传失败不回退公共图床；私有引用只交付给本次连接及上传用途。 */
async function uploadToMinimax(url: string, connection: UploadConnection, kind: MediaDataUrlKind,
  purpose: MinimaxFilePurpose, signal?: AbortSignal, source?: UploadIdentity['source'],
  metasoConnectionId?: string): Promise<string> {
  const apiKey = connection.apiKey?.trim();
  const providerName = metasoConnectionId ? '秘塔' : 'MiniMax';
  if (!apiKey) throw new Error(metasoConnectionId ? '秘塔素材上传失败，请填写当前连接的 API Key'
    : 'MiniMax 素材上传失败：请在「设置 → API Key → MiniMax 官方」填写当前连接的 Key');
  const baseUrl = metasoConnectionId
    ? assertMetasoBaseUrl(connection.baseUrl?.trim() || METASO_BASE_URL)
    : resolveMinimaxBaseUrl(connection.baseUrl);
  const { blob, ext } = await urlToBlob(url, kind, undefined, signal, source);
  const limitMb = purpose === 'image_generation_input' ? 64
    : kind === 'image' ? 30 : kind === 'video' ? 50 : kind === 'audio' ? 15 : 0;
  if (!limitMb) throw new Error('MiniMax 官方上传仅支持图片、视频或音频参考');
  if (!blob.size || blob.size > limitMb * 1024 * 1024) throw new Error(`${providerName} ${mediaKindLabel(kind)}必须为非空文件，单个文件不能超过 ${limitMb} MB`);
  const mimeExtension = ext.toLowerCase().split(';')[0];
  const pathExtension = localMediaUrlToPath(url)?.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
  const extension = mimeExtension === 'octet-stream' && pathExtension ? pathExtension : mimeExtension;
  const aliases: Record<string, string> = { jpeg: 'jpg', quicktime: 'mov', mpeg: 'mp3', 'x-wav': 'wav', wave: 'wav', 'vnd.wave': 'wav' };
  const filenameExt = aliases[extension] ?? extension;
  const allowed = kind === 'image' ? ['jpg', 'png', 'webp', 'heic', 'heif'] : kind === 'video' ? ['mp4', 'mov'] : ['mp3', 'wav'];
  if (!allowed.includes(filenameExt)) throw new Error(`${providerName} ${mediaKindLabel(kind)}格式不支持，请改用${kind === 'image' ? ' JPG / PNG / WebP / HEIC / HEIF' : kind === 'video' ? ' MP4 / MOV' : ' MP3 / WAV'}`);
  const form = new FormData();
  form.append('purpose', purpose);
  form.append('file', blob, `reference.${filenameExt}`);
  if (metasoConnectionId) assertUploadConnection(metasoConnectionId, connection);
  const response = await corsSafeFetch(`${baseUrl}/v1/files/upload`, {
    method: 'POST', headers: { Authorization: `Bearer ${apiKey}` }, body: form, signal,
  }).catch((error: unknown) => {
    signal?.throwIfAborted();
    if (error instanceof Error && error.name === 'AbortError') throw error;
    throw new Error(`${metasoConnectionId ? '秘塔' : 'MiniMax 官方'}参考素材上传失败，本轮尚未提交生成请求。请检查连接后重试。`, { cause: error });
  });
  const payload = await readMinimaxUploadResponse(response, signal);
  assertMinimaxResponse(payload);
  if (!response.ok) throw new Error(`${providerName} ${mediaKindLabel(kind)}上传失败（HTTP ${response.status}），请核对当前连接与文件限制`);
  const result = payload as { base_resp?: { status_code?: unknown }; file?: { file_id?: unknown; download_url?: unknown } } | null;
  const fileId = result?.file?.file_id;
  if ((metasoConnectionId || result?.base_resp?.status_code === 0) && typeof fileId === 'string' && /^[1-9]\d{0,19}$/.test(fileId)) {
    return `mm_file://${fileId}`;
  }
  const download = result?.file?.download_url;
  if (metasoConnectionId && typeof download === 'string' && isRemoteMediaUrl(download)) {
    const url = new URL(download);
    if (url.protocol === 'https:' && !url.username && !url.password) return download;
  }
  throw new Error(`${providerName} 上传未返回有效文件 ID，本次尚未提交生成请求`);
}

// ── APIMart 上传 ──

const APIMART_UPLOAD_PATHS = {
  image: '/uploads/images',
  audio: '/uploads/audios?retention_days=3',
  video: '/uploads/videos?retention_days=3',
} as const;

async function uploadToApimart(
  url: string,
  connection: UploadConnection,
  signal: AbortSignal,
  source: UploadIdentity['source'],
  beforeUpload: () => void,
): Promise<string> {
  const { kind, apiKey } = connection;
  if (kind === 'other') throw new Error('APIMart 参考素材上传仅支持图片、音频和视频');
  const label = kind === 'image' ? '图片' : mediaKindLabel(kind);
  const uploadBaseUrl = (connection.baseUrl || DEFAULT_UPLOAD_BASE).trim().replace(/\/+$/, '');

  if (!apiKey) {
    throw new Error(`未配置 APIMart 的 API Key，无法上传${label}\n请在「设置 → API Key → APIMart」中配置`);
  }

  const original = await urlToBlob(url, kind, undefined, signal, source, false);
  let blob = original.blob;
  let ext = original.ext;
  if (kind === 'image') {
    blob = await prepareApimartImageUpload(blob, signal);
    ext = blob.type === 'image/png' ? 'png' : blob.type === 'image/jpeg' ? 'jpg' : ext;
  } else {
    const limitMiB = kind === 'audio' ? 15 : 50;
    if (!blob.size) throw new Error(`APIMart ${label}文件为空`);
    if (blob.size > limitMiB * 1024 * 1024) {
      throw new Error(`APIMart ${label}单个文件不能超过 ${limitMiB} MiB`);
    }
    ext = publicUploadExtension(url, kind, ext);
  }

  const formData = new FormData();
  formData.append('file', blob, `canvas-upload-${Date.now()}.${ext}`);

  signal.throwIfAborted();
  beforeUpload();
  const resp = await corsSafeFetch(`${uploadBaseUrl}${APIMART_UPLOAD_PATHS[kind]}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: formData,
    signal,
  });

  if (!resp.ok) {
    const errBody = await resp.text().catch(() => '');
    throw new Error(`${label}上传失败 (${resp.status}): ${redactModelProtocolErrorText(errBody, apiKey).slice(0, 200)}`);
  }

  const result = (await resp.json()) as { url?: unknown } | null;
  signal.throwIfAborted();
  if (typeof result?.url !== 'string' || !isRemoteMediaUrl(result.url)) {
    throw new Error(`${label}上传失败: 未返回有效公网 URL`);
  }

  return result.url;
}

// ── uguu.se 免费图床上传 ──

/** 将单文件 FormData 序列化为 base64 multipart；调用前已执行严格字节预算。 */
async function formDataToBase64(
  formData: FormData,
  kind: MediaDataUrlKind,
  signal?: AbortSignal,
): Promise<{ body: string; contentType: string }> {
  if (signal?.aborted) throw abortReason(signal);
  const boundary = '----WebKitFormBoundary' + Math.random().toString(36).substring(2);
  const encoder = new TextEncoder();

  // uploadToUguu 只 append 了一个 files[] 字段，直接用 get 取值
  const file = formData.get('files[]');
  if (!(file instanceof Blob)) throw new Error('FormData 中未找到文件');
  assertMediaDataUrlSize(file.size, kind, mediaKindLabel(kind));

  const filename = (file as File).name || 'blob';
  let header = `--${boundary}\r\n`;
  header += `Content-Disposition: form-data; name="files[]"; filename="${filename}"\r\n`;
  header += `Content-Type: ${file.type || 'application/octet-stream'}\r\n\r\n`;
  const fileBytes = new Uint8Array(await file.arrayBuffer());
  if (signal?.aborted) throw abortReason(signal);
  const body = await bytePartsToBase64Async([
    encoder.encode(header),
    fileBytes,
    encoder.encode(`\r\n--${boundary}--\r\n`),
  ], signal);
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

let uploadRequestSequence = 0;

async function uploadToUguu(
  url: string,
  kind: MediaDataUrlKind,
  signal?: AbortSignal,
  source?: UploadIdentity['source'],
): Promise<string> {
  const { blob, ext } = await urlToBlob(url, kind, undefined, signal, source);

  const formData = new FormData();
  formData.append('files[]', blob, `canvas-upload-${Date.now()}.${publicUploadExtension(url, kind, ext)}`);
  const diagnostic = startUploadDiagnostics('uguu', UGUU_UPLOAD_URL, formData);

  // Tauri 环境：走 Rust proxy_fetch 绕过浏览器 CORS
  if (isTauriEnv()) {
    const { body, contentType } = await formDataToBase64(formData, kind, signal);
    const requestId = `media-upload-${Date.now()}-${uploadRequestSequence += 1}`;
    const cancelNativeRequest = () => {
      void invoke('cancel_proxy_fetch', { requestId }).catch((error) => {
        console.warn('[uploadService] 取消原生上传失败:', error);
      });
    };
    signal?.addEventListener('abort', cancelNativeRequest, { once: true });
    let result: { status: number; body: string; headers?: [string, string][]; uploadDiagnostics?: unknown };
    const headers: [string, string][] = [
      ['Content-Type', contentType],
      ['User-Agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'],
      ['Accept', '*/*'],
      ['Accept-Language', 'zh-CN,zh;q=0.9,en;q=0.8'],
    ];
    logUploadTransport(diagnostic, { transport: 'tauri-buffered', requestId, contentType, headers,
      wireBytes: body.length * 3 / 4 - (body.endsWith('==') ? 2 : body.endsWith('=') ? 1 : 0) });
    try {
      if (signal?.aborted) throw abortReason(signal);
      result = await invoke<typeof result>('proxy_fetch', {
        req: {
          requestId,
          url: UGUU_UPLOAD_URL,
          method: 'POST',
          headers,
          body,
          ...(diagnostic ? { uploadDiagnosticId: diagnostic.id } : {}),
        },
      });
      if (signal?.aborted) throw abortReason(signal);
      logUploadTransport(diagnostic, { transport: 'tauri-buffered', requestId, native: result.uploadDiagnostics });
    } catch (cause) {
      logUploadNetworkFailure(diagnostic, cause);
      throw cause;
    } finally {
      signal?.removeEventListener('abort', cancelNativeRequest);
    }

    if (result.status < 200 || result.status >= 300) {
      if (diagnostic) {
        try {
          const bytes = Uint8Array.from(atob(result.body), (char) => char.charCodeAt(0));
          await logUploadFailureResponse(diagnostic, new Response(bytes, { status: result.status, headers: result.headers }), signal);
        } catch { /* 诊断解码失败也必须保留下面的原始 HTTP 错误。 */ }
      }
      const errBody = (() => { try { return atob(result.body); } catch { return result.body; } })();
      throw new Error(`Uguu 上传失败 (${result.status}): ${errBody.slice(0, 200)}`);
    }

    const json = JSON.parse(atob(result.body)) as { success: boolean; files?: Array<{ url: string }> };
    const publicUrl = json?.files?.[0]?.url;
    if (!publicUrl) throw new Error('Uguu 未返回图片 URL');
    return publicUrl;
  }

  // 浏览器开发模式：直接 fetch（ugu.se 无 CORS 头，仅在开发代理下可用）
  logUploadTransport(diagnostic, { transport: 'browser-fetch' });
  let resp: Response;
  try { resp = await fetch(UGUU_UPLOAD_URL, { method: 'POST', body: formData, signal }); }
  catch (cause) { logUploadNetworkFailure(diagnostic, cause); throw cause; }

  if (!resp.ok) {
    const errBody = await resp.text().catch(() => '');
    if (diagnostic) await logUploadFailureResponse(diagnostic,
      new Response(errBody, { status: resp.status, headers: resp.headers }), signal).catch(() => undefined);
    throw new Error(`Uguu 上传失败 (${resp.status}): ${errBody.slice(0, 200)}`);
  }

  const result = (await resp.json()) as { success: boolean; files?: Array<{ url: string }> };
  const publicUrl = result?.files?.[0]?.url;
  if (!publicUrl) throw new Error('Uguu 未返回图片 URL');

  return publicUrl;
}

// ── 缓存查/写 ──

/** 查缓存：先内存后 localStorage，命中且未过期则返回，过期则清除 */
function getCachedUrl(key: string, persist = true): string | null {

  // 内存缓存（最快）
  const mem = memCache.get(key);
  if (mem && Date.now() - mem.uploadedAt < UPLOAD_TTL_MS) return mem.remoteUrl;
  if (mem) memCache.delete(key);
  if (!persist) return null;

  // localStorage 持久化缓存
  const persistent = loadPersistentCache();
  const entry = persistent[key];
  if (entry && Date.now() - entry.uploadedAt < UPLOAD_TTL_MS) {
    memCache.set(key, entry);
    return entry.remoteUrl;
  }

  // 过期则清理
  if (entry) {
    delete persistent[key];
    savePersistentCache(persistent);
  }

  return null;
}

/** 写缓存：同时写内存和 localStorage */
function setCachedUrl(key: string, remoteUrl: string, persist = true) {
  const entry = { remoteUrl, uploadedAt: Date.now() };
  pruneExpiredMemoryCache(entry.uploadedAt);
  memCache.set(key, entry);
  if (!persist) return;

  const persistent = loadPersistentCache();
  persistent[key] = entry;
  savePersistentCache(persistent);
}

/**
 * 上传参考文件；方舟同时把外部 HTTP(S) 素材导入自己的 TOS。
 * @param url    素材 URL（其他连接的已有公网地址仍直接使用）
 * @param provider 连接身份；图片优先使用显式配置的图床，否则沿用厂商上传策略
 * @returns 公网 URL；MiniMax 官方返回仅供该连接生成请求使用的 mm_file 引用
 */
export function uploadToRemote(
  url: string,
  provider = '',
  kind: MediaDataUrlKind = 'image',
  signal?: AbortSignal,
): Promise<string> {
  return uploadReference(url, provider, kind, signal);
}

/** H3 Image 的私有文件 ID 与视频参考用途隔离，只接受本机素材或公网 HTTPS 引用。 */
export function uploadMinimaxImageReference(url: string, provider: string, signal?: AbortSignal): Promise<string> {
  return uploadReference(url, provider, 'image', signal, 'image_generation_input');
}

/** 秘塔 H3 视频本地素材直传。其他秘塔模型按各自的公开参考素材合同处理。 */
export function uploadMetasoVideoReference(url: string, provider: string, kind: 'image' | 'video' | 'audio', signal?: AbortSignal): Promise<string> {
  return uploadReference(url, provider, kind, signal, 'video_generation_input', true);
}

async function uploadReference(
  url: string,
  provider: string,
  kind: MediaDataUrlKind,
  signal?: AbortSignal,
  minimaxPurpose: MinimaxFilePurpose = 'video_generation_input',
  metasoVideo = false,
): Promise<string> {
  const providerConfig = useAppStore.getState().config.providers[provider];
  const catalogId = resolveProviderCatalogId(provider, providerConfig);
  const policy = getProviderPolicy(catalogId);
  if (metasoVideo) {
    if (catalogId !== 'metaso' || !providerConfig || !isLocalImageUrl(url)) throw new Error('秘塔 H3 上传仅接收当前连接的本机素材');
    assertMetasoBaseUrl(providerConfig.baseUrl?.trim() || METASO_BASE_URL);
  }
  const usesTos = policy.upload === 'volcengine-tos';
  const isMinimaxImage = minimaxPurpose === 'image_generation_input';
  if (isMinimaxImage) {
    signal?.throwIfAborted();
    if (policy.upload !== 'minimax') throw new Error('H3 Image 参考素材需要使用 MiniMax 官方连接');
    if (!isLocalImageUrl(url)) {
      if (isRemoteMediaUrl(url)) {
        const reference = new URL(url);
        if (reference.protocol === 'https:' && !reference.username && !reference.password) return url;
      }
      throw new Error('MiniMax 参考图须为本机文件或可公开访问的 HTTPS 地址');
    }
  }
  // 已入库的方舟 Asset ID 是官方逻辑引用，不是待下载的本地 asset protocol。
  if (usesTos && /^asset:\/\/(?!localhost$)[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/i.test(url)) {
    signal?.throwIfAborted();
    return url;
  }
  if (!isLocalImageUrl(url) && !(usesTos && isRemoteMediaUrl(url))) return url;
  if (signal?.aborted) throw abortReason(signal);
  if (policy.referenceTransport === 'request-files') {
    throw new Error('万象本地参考素材须随模型请求提交文件；当前调用路径仅接收公网 URL，请配置该模型支持的文件或内联传输协议，不会改传全局图床');
  }
  if (policy.publicUploadFallback === 'deny' && !metasoVideo && !dedicatedUploadForKind(policy, kind)) {
    throw new Error(`当前内置连接尚未接入${mediaKindLabel(kind)}独立文件上传，请使用模型支持的文件或内联传输协议，或公开可访问的 HTTPS 素材地址；不会改传图床`);
  }
  if (uploadQueueQuarantine) throw new UploadQueueQuarantinedError();
  const connection = captureUploadConnection(provider, kind);
  if (usesTos) assertVolcengineTosEndpoint(connection.baseUrl);
  if (isMediaDataUrl(url)) {
    await assertMediaDataUrlWithinLimitAsync(url, kind, mediaKindLabel(kind), signal);
  }
  const identity = await cacheKey(url, provider, kind, connection, signal);
  assertUploadConnection(provider, connection);
  const key = isMinimaxImage ? `${identity.key}:image_generation_input` : identity.key;

  // 查缓存（内存 → localStorage），命中且未过期则直接返回
  const persistCache = !usesTos && !metasoVideo;
  const cached = identity.cacheable ? getCachedUrl(key, persistCache) : null;
  if (cached) return cached;

  const existing = pendingUploads.get(key);
  if (existing) return waitForPendingUpload(existing, signal);
  if (uploadQueueQuarantine) throw new UploadQueueQuarantinedError();

  const controller = new AbortController();
  const entry: PendingUpload = {
    promise: Promise.resolve(''),
    controller,
    consumers: 0,
    settled: false,
  };
  const pending = runUploadSerially(async (operationSignal) => {
    assertUploadConnection(provider, connection);
    // 排队期间另一个调用可能已完成上传，再查一次缓存避免重复传输。
    const queuedCached = identity.cacheable ? getCachedUrl(key, persistCache) : null;
    if (queuedCached) return queuedCached;

    const upload = metasoVideo ? 'minimax' : dedicatedUploadForKind(getProviderPolicy(resolveProviderCatalogId(provider, connection)), kind);
    const customImageHosting = upload ? undefined : kind === 'image' && connection.imageHosting?.enabled ? connection.imageHosting
      : connection.globalImageHosting?.provider !== 'uguu' ? connection.globalImageHosting?.config : undefined;
    let customUrl: string | undefined;
    if (customImageHosting && kind !== 'other') {
      const { blob, ext } = await urlToBlob(url, kind, undefined, operationSignal, identity.source);
      assertUploadConnection(provider, connection);
      customUrl = await uploadCustomImage(blob, `reference.${publicUploadExtension(url, kind, ext)}`, customImageHosting, operationSignal,
        { connection, kind, beforeUpload: () => assertUploadConnection(provider, connection) });
    }
    const publicUrl = customUrl ?? (usesTos
      ? await uploadVolcengineTosReference(url, kind, connection.tosUpload, operationSignal, identity.source,
        () => assertUploadConnection(provider, connection))
      : upload === 'toapis'
      ? await uploadToToapis(url, connection, kind, operationSignal, identity.source)
      : upload === 'libapi'
      ? await uploadToLibapi(url, connection, kind, operationSignal, identity.source)
      : upload === 'minimax'
      ? await uploadToMinimax(url, connection, kind, minimaxPurpose, operationSignal, identity.source, metasoVideo ? provider : undefined)
      : upload === 'apimart'
      ? await uploadToApimart(url, connection, operationSignal, identity.source,
        () => assertUploadConnection(provider, connection))
      : await uploadToUguu(url, kind, operationSignal, identity.source));

    // 写入双层缓存（2.5 小时有效期）
    operationSignal.throwIfAborted();
    assertUploadConnection(provider, connection);
    if (identity.cacheable) setCachedUrl(key, publicUrl, persistCache);
    return publicUrl;
  }, controller.signal).catch((err) => {
    const sourceType = isMediaDataUrl(url) ? 'data' : url.split(':', 1)[0] || 'unknown';
    const currentKey = useAppStore.getState().config.providers[provider]?.apiKey?.trim() ?? '';
    const safeError = redactModelProtocolError(redactModelProtocolError(err, connection.apiKey), currentKey);
    const reason = safeError instanceof Error ? safeError.message : typeof safeError === 'string' ? safeError : '媒体上传失败';
    console.error('[uploadService] Upload failed:', { sourceType, sourceLength: url.length, provider, reason });
    throw safeError instanceof Error || typeof safeError === 'string' ? safeError : new Error(reason);
  }).finally(() => {
    entry.settled = true;
    if (pendingUploads.get(key) === entry) pendingUploads.delete(key);
  });
  entry.promise = pending;
  pendingUploads.set(key, entry);
  return waitForPendingUpload(entry, signal);
}

/**
 * 本地媒体参考统一解析入口：把本地文件（data: / asset: / file:）按目标形态处理为
 * 公网 URL 或 base64 data URL，供各类模型 Provider 统一拦截。
 *
 * 分发策略：
 *  - `dataUrl`   → 读取本地文件转 base64 data URL（general 通用协议等）
 *  - `publicUrl` → 按当前连接上传；MiniMax 返回 mm_file，其他返回公网 URL
 *
 * @param url     原始 URL（方舟统一经 TOS；其他连接公网原样返回）
 * @param options.provider 提供商标识，决定上传图床
 * @param options.mode     可显式指定 'publicUrl' 或 'dataUrl'。省略时按当前连接的素材传输方式处理。
 * @param options.kind     媒体类型（image / video / audio），用于 apimart 图床分流
 */
export async function resolveMediaReferenceUrl(
  url: string,
  options: {
    provider?: string;
    mode?: 'publicUrl' | 'dataUrl';
    kind?: 'image' | 'video' | 'audio';
    signal?: AbortSignal;
    dataUrlBudget?: MediaDataUrlBudget;
  } = {},
): Promise<string> {
  const {
    provider = '', kind = 'image', signal, dataUrlBudget,
  } = options;
  if (signal?.aborted) throw abortReason(signal);
  // 方舟本地与远端参考统一经 TOS；内联只作受限原生传输，不向上游发送 Base64。
  const providerConfig = useAppStore.getState().config.providers[provider];
  const policy = getProviderPolicy(resolveProviderCatalogId(provider, providerConfig));
  if (policy.upload === 'volcengine-tos') {
    return uploadToRemote(url, provider, kind, signal);
  }
  const mode = options.mode ?? (policy.referenceTransport === 'inline-data' ? 'dataUrl' : 'publicUrl');
  // Windows 的 Tauri asset URL 也使用 HTTP，仍需读取并上传本地素材。
  if (isRemoteMediaUrl(url)) return url;
  if (isMediaDataUrl(url) && mode === 'dataUrl') {
    const bytes = await assertMediaDataUrlWithinLimitAsync(
      url,
      kind,
      mediaKindLabel(kind),
      signal,
    );
    consumeMediaDataUrlBudgetBytes(dataUrlBudget, bytes);
    return kind === 'image' ? prepareReferenceImageDataUrl(url, signal) : url;
  }

  if (mode === 'dataUrl') {
    const dataUrl = await readFileToDataUrl(url, {
      kind,
      label: mediaKindLabel(kind),
      dataUrlBudget,
      signal,
    });
    if (!dataUrl) {
      throw new Error(`无法读取本地${kind === 'video' ? '视频' : kind === 'audio' ? '音频' : '图片'}参考，请重新导入文件`);
    }
    return kind === 'image' ? prepareReferenceImageDataUrl(dataUrl, signal) : dataUrl;
  }

  // 内置中转站缺少对应媒体的上传合同时明确失败，不改传连接或全局图床。
  return uploadToRemote(url, provider, kind, signal);
}
