/**
 * ai/modelProtocolPoll — 异步协议的轮询执行与重试。
 *
 * 轮询请求同样强制同源（调用方传入 allowedBaseUrl 时再校验一次），
 * 只对瞬时网络错误与可重试 HTTP 状态码退避重试，避免把业务错误也重放一遍。
 */
import { isNativePollNetworkError, isPollTimeoutError, pollTask, PollTimeoutError, withPollRequestDeadline } from '../pollTask';
import { isTauriEnv } from '../fs/core';
import { assertMediaQueryIdentity } from './mediaTaskReceipt';
import { CCCAPI_BASE_URL } from '../../constants/api';
import { hasC0ControlCharacters } from '../../utils/controlCharacters';
import type {
  MediaDownloadAccess,
  ModelProtocolAuthConfig,
  ModelProtocolPollRetryConfig,
  ModelProtocolPollTemplate,
  ProtocolJsonValue,
  ResolvedModelProtocolPoll,
} from '../../types/aiTypes';
import { serializeModelProtocolBody } from './modelProtocolBody';
import { corsSafeFetch } from './httpTransport';
import {
  ModelProtocolHttpError,
  fetchSameOriginResultUrls,
  normalizeBase64Result,
  readJsonResponse,
  readSandTaskResponse,
  readMagiGatewayTaskResponse,
  redactModelProtocolError,
  redactModelProtocolErrorText,
} from './modelProtocolHttp';
import { readModelProtocolFirstScalar, readModelProtocolUrls } from './modelProtocolResponse';
import {
  applyQueryAuthentication,
  assertSerializedBodyWithinLimit,
  buildSameOriginUrl,
  renderRequestBody,
  renderRequestHeaders,
} from './modelProtocolRequest';
import {
  DEFAULT_MAX_QUERY_RETRIES,
  DEFAULT_MAX_RETRY_DELAY_MS,
  DEFAULT_RETRY_HTTP_STATUSES,
  isRecord,
  resolveAuthentication,
  validateHeaderName,
} from './modelProtocolShared';
import type { ExecuteModelProtocolResult } from './modelProtocolTypes';
import { validateAuthentication } from './modelProtocolValidation';
import { isReplicatePredictionStatus, replicatePredictionIdFromPoll } from './providers/replicateModelManifest';
import { getKlingImageQueryTaskId, selectKlingImageQueryTask } from './providers/klingImageResponse';
import { redactVolcengineError } from './providers/volcengineError';
import { sandTaskRequest, validateSandTask } from './providers/sandVideoContract';
import { waitForSandRequest } from './providers/sandRateLimit';
import { magiGatewayTaskRequest, validateMagiGatewayTask } from './providers/magiVideoGateways';
import { readTianheVideoResultUrl, tianheVideoTaskIdFromPoll } from './providers/tianheVideoResult';

type VideoDownloadAlternate = Readonly<{ primary: string; alternate: string }>;
type PolledModelResult = ExecuteModelProtocolResult & { videoDownloadAlternates?: VideoDownloadAlternate[] };
export function singleTaskVideoAlternates(taskCount: number, result?: { videoDownloadAlternates?: VideoDownloadAlternate[] }) {
  // Multi-task deliveries may have identical primary URLs and different per-task alternates.
  return taskCount === 1 ? result?.videoDownloadAlternates : undefined;
}
const VIDEO_ALTERNATES = Symbol('verified video download alternates');
type EphemeralDownloadAccess = MediaDownloadAccess & { [VIDEO_ALTERNATES]?: ReadonlyMap<string, string> };

/** Only the access object for this delivery carries alternates; never part of a persisted descriptor. */
export function withVideoDownloadAlternates(access: MediaDownloadAccess | undefined, pairs: readonly VideoDownloadAlternate[] | undefined): MediaDownloadAccess | undefined {
  if (!access || !pairs?.length) return access;
  const unique = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const { primary, alternate } of pairs) {
    if (!videoHttpsUrl(primary) || !videoHttpsUrl(alternate) || primary === alternate) continue;
    if (isRelayonVideoContentUrl(primary, access.origin)) {
      if (access.auth?.type !== 'bearer' || (access.auth.prefix ?? 'Bearer ') !== 'Bearer '
        || isRelayonTaskUrl(new URL(alternate))) continue;
    } else if (new URL(alternate).origin !== 'https://files.toapis.com') continue;
    const previous = unique.get(primary);
    if (previous && previous !== alternate) ambiguous.add(primary);
    unique.set(primary, alternate);
  }
  for (const primary of ambiguous) unique.delete(primary);
  return Object.defineProperty({ ...access }, VIDEO_ALTERNATES, { value: unique });
}

export function getVideoDownloadAlternate(access: EphemeralDownloadAccess | undefined, primary: string): string | undefined {
  return access?.[VIDEO_ALTERNATES]?.get(primary);
}

function videoHttpsUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 16384 || value.trim() !== value
    || /[\s\\]/.test(value) || hasC0ControlCharacters(value)) return;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.hash) return value;
  } catch { /* Not an absolute HTTPS URL. */ }
}

function readToapisAlternates(payload: unknown): VideoDownloadAlternate[] {
  if (!isRecord(payload) || !isRecord(payload.result) || payload.result.type !== 'video' || !Array.isArray(payload.result.data)) return [];
  const rows = payload.result.data;
  if (rows.length > 128) return [];
  const valid = new Map<string, string | undefined>();
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const primary = videoHttpsUrl(row.url);
    const candidate = videoHttpsUrl(row.fallback_url);
    const alternate = candidate && new URL(candidate).origin === 'https://files.toapis.com' && candidate !== primary ? candidate : undefined;
    if (!primary) continue;
    valid.set(primary, valid.has(primary) && valid.get(primary) !== alternate ? undefined : alternate);
  }
  return [...valid].flatMap(([primary, alternate]) => alternate ? [{ primary, alternate }] : []);
}

const RELAYON_VIDEO_ORIGINS = ['https://relayonapi.com', 'https://api.relayonapi.com'];
const RELAYON_URL_PATHS = ['url', 'video_url', 'content.video_url'];

function isRelayonTaskUrl(url: URL): boolean {
  return RELAYON_VIDEO_ORIGINS.includes(url.origin) && url.pathname.startsWith('/v1/videos/');
}

/** 只取同次查询的一个成片地址。站内任务接口统一走本地核对过的原任务 /content。 */
function relayonDirectUrl(payload: unknown, content: string, apiKey: string): string | undefined {
  const origin = new URL(content).origin;
  for (const path of RELAYON_URL_PATHS) {
    for (const value of readModelProtocolUrls(payload, path)) {
      const url = videoHttpsUrl(value.startsWith('/') && !value.startsWith('//') ? origin + value : value);
      if (url && redactModelProtocolErrorText(url, apiKey) === url && !isRelayonTaskUrl(new URL(url))) return url;
    }
  }
}

function isExactVideoUrlQuery(poll: ResolvedModelProtocolPoll, base: string | undefined, id: string | undefined,
  catalog: string | undefined, provider: 'toapis' | 'relayonapi'): boolean {
  if (catalog !== provider || !id || !/^[A-Za-z0-9_-]{1,160}$/.test(id) || !base
    || poll.method !== 'GET' || poll.body !== undefined || Object.keys(poll.headers ?? {}).length
    || poll.auth?.type !== 'bearer' || (poll.auth.prefix ?? 'Bearer ') !== 'Bearer '
    || poll.resultFetchUrl || poll.resultBase64Path || poll.resultTextPath
    || poll.statusPath !== 'status' || poll.resultMimeType !== 'video/mp4'
    || poll.successValues.length !== 1 || poll.successValues[0] !== 'completed') return false;
  const origins = provider === 'toapis' ? ['https://toapis.cn', 'https://toapis.com'] : RELAYON_VIDEO_ORIGINS;
  if (!origins.some((origin) => base.replace(/\/+$/, '') === `${origin}/v1`
    && poll.url === `${origin}/v1/videos/${provider === 'toapis' ? 'generations/' : ''}${id}`)) return false;
  if (provider === 'toapis') {
    return !poll.resultDownload && poll.resultUrlPath === 'result.data.*.url' && poll.failureValues.length === 2
      && poll.failureValues.includes('failed') && poll.failureValues.includes('cancelled') && !poll.resultUrlFallbackPaths?.length;
  }
  if (poll.failureValues.length !== 1 || poll.failureValues[0] !== 'failed') return false;
  if (poll.resultDownload) {
    return !poll.resultUrlPath && hasRelayonVideoPaths(poll) && !!nativeVideoContentUrl(poll, base, id, catalog);
  }
  return poll.resultUrlPath === 'url' && !poll.resultUrlFallbackPaths?.some((path) => !RELAYON_URL_PATHS.includes(path));
}

/** 只有内置合同在提交或恢复时登记这三个别名，自定义协议不补下载地址。 */
function hasRelayonVideoPaths(poll: ResolvedModelProtocolPoll): boolean {
  return poll.resultUrlFallbackPaths?.length === RELAYON_URL_PATHS.length
    && poll.resultUrlFallbackPaths.every((path, index) => path === RELAYON_URL_PATHS[index]);
}

export function resolvePoll(
  baseUrl: string,
  poll: ModelProtocolPollTemplate,
  auth: ModelProtocolAuthConfig | undefined,
  context: Record<string, unknown>,
): ResolvedModelProtocolPoll {
  if (poll.bodyEncoding === 'multipart') {
    throw new Error('异步轮询请求不支持 multipart 请求体');
  }
  const headers = renderRequestHeaders(poll, { type: 'none' }, '', context);
  const body = renderRequestBody(poll, context);
  if (poll.method !== 'GET' && body !== undefined) {
    const serializedBody = serializeModelProtocolBody(body, poll.bodyEncoding, headers);
    assertSerializedBodyWithinLimit(poll, serializedBody, '轮询请求体');
  }
  const response = poll.response;
  const result = response.result;
  return {
    ...(poll.magiGateway === true ? { magiGateway: true } : {}),
    method: poll.method,
    url: buildSameOriginUrl(baseUrl, poll, context),
    auth: structuredClone(resolveAuthentication(auth)),
    headers,
    bodyEncoding: poll.bodyEncoding,
    body,
    statusPath: response.statusPath,
    successValues: [...response.successValues],
    failureValues: [...response.failureValues],
    resultUrlPath: result.urlPath,
    resultTextPath: result.textPath,
    resultBase64Path: result.base64Path,
    resultMimeType: result.mimeType,
    resultBase64Transform: result.base64Transform
      ? structuredClone(result.base64Transform)
      : undefined,
    resultFetchUrl: result.fetchUrl,
    resultDownload: result.download ? {
      url: buildSameOriginUrl(baseUrl, result.download, context),
      headers: renderRequestHeaders(result.download, { type: 'none' }, '', context),
    } : undefined,
    errorPath: response.errorPath,
    progressPath: response.progressPath,
    intervalMs: poll.intervalMs ?? 3000,
    maxAttempts: poll.maxAttempts,
    maxDurationMs: poll.maxDurationMs,
    retry: poll.retry ? structuredClone(poll.retry) : undefined,
  };
}

function normalizeStatus(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : String(value ?? '').toLowerCase();
}

export function getDefaultModelProtocolPollRetryConfig(): Required<ModelProtocolPollRetryConfig> {
  return {
    httpStatuses: [...DEFAULT_RETRY_HTTP_STATUSES],
    maxRetries: DEFAULT_MAX_QUERY_RETRIES,
    backoff: 'fixed',
    maxDelayMs: DEFAULT_MAX_RETRY_DELAY_MS,
    honorRetryAfter: true,
    retryNetworkErrors: true,
  };
}

function resolvePollRetryConfig(
  value: ModelProtocolPollRetryConfig | undefined,
): Required<ModelProtocolPollRetryConfig> {
  const defaults = getDefaultModelProtocolPollRetryConfig();
  return {
    ...defaults,
    ...value,
    httpStatuses: value?.httpStatuses ?? defaults.httpStatuses,
  };
}

function isTransientNetworkError(error: unknown): boolean {
  if (isPollTimeoutError(error) || isNativePollNetworkError(error)) return true;
  if (error instanceof TypeError) return true;
  if (
    typeof DOMException !== 'undefined'
    && error instanceof DOMException
    && ['NetworkError', 'TimeoutError'].includes(error.name)
  ) {
    return true;
  }
  return error instanceof Error
    && /failed to fetch|network error|connection (?:closed|reset)|timed? out/i.test(error.message);
}

function calculateRetryDelayMs(
  intervalMs: number,
  retryCount: number,
  retry: Required<ModelProtocolPollRetryConfig>,
  retryAfterMs?: number,
): number {
  const multiplier = retry.backoff === 'exponential'
    ? 2 ** Math.max(0, retryCount - 1)
    : retry.backoff === 'linear'
      ? retryCount
      : 1;
  const backoffDelay = intervalMs * multiplier;
  const localDelay = Math.max(intervalMs, Math.min(retry.maxDelayMs, backoffDelay));
  return retry.honorRetryAfter && retryAfterMs !== undefined ? Math.max(localDelay, retryAfterMs) : localDelay;
}

function buildResolvedRequestInit(
  poll: ResolvedModelProtocolPoll,
  apiKey: string,
): RequestInit {
  const errors: string[] = [];
  validateAuthentication(poll.auth, errors);
  if (poll.headers !== undefined && !isRecord(poll.headers)) {
    throw new Error('轮询请求头必须是 JSON 对象');
  }
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(poll.headers ?? {})) {
    validateHeaderName(name, '轮询请求 ', errors);
    if (typeof value !== 'string') errors.push('轮询请求头的值必须是字符串');
    headers[name] = value;
  }
  if (errors.length > 0) throw new Error(errors[0]);

  const auth = resolveAuthentication(poll.auth);
  if (apiKey && auth.type === 'bearer') {
    headers.Authorization = `${auth.prefix ?? 'Bearer '}${apiKey}`;
  } else if (apiKey && auth.type === 'header') {
    headers[auth.name!] = `${auth.prefix ?? ''}${apiKey}`;
  }
  const body = poll.method === 'GET' || poll.body === undefined
    ? undefined
    : serializeModelProtocolBody(poll.body, poll.bodyEncoding, headers);
  return {
    method: poll.method,
    headers,
    body,
  };
}

export function assertGrsaiVideoQueryIdentity(payload: unknown, taskId: string): void {
  if (!isRecord(payload) || payload.id !== taskId) {
    throw new Error('GRSAI 查询响应未确认原任务 ID，任务已保留，请继续查询原任务');
  }
}

/** 续查只有原轮询描述，不能按当前模型名或当前连接猜测任务归属。 */
function isGrsaiVideoQuery(poll: ResolvedModelProtocolPoll, taskId: string): boolean {
  if (poll.method !== 'GET' || poll.auth?.type !== 'bearer' || poll.resultUrlPath !== 'results.*.url'
    || poll.statusPath !== 'status' || poll.successValues.length !== 1 || poll.successValues[0] !== 'succeeded'
    || poll.failureValues.length !== 2 || !poll.failureValues.includes('failed') || !poll.failureValues.includes('violation')
    || poll.errorPath !== 'error' || poll.progressPath !== 'progress') return false;
  const url = new URL(poll.url);
  if (url.pathname !== '/v1/api/result' || url.searchParams.size !== 1 || !url.searchParams.has('id')) return false;
  if (!taskId || url.searchParams.get('id') !== taskId) throw new Error('GRSAI 查询地址与原任务 ID 不一致');
  return true;
}

async function pollResolvedModelProtocolRequest(
  poll: ResolvedModelProtocolPoll,
  apiKey: string,
  signal?: AbortSignal,
  allowedBaseUrl?: string,
  validateResponse?: (payload: unknown) => void,
  sensitive = poll.sensitive === true,
  expectedTaskId?: string,
  nativeVideoDownloadCatalog?: string,
): Promise<PolledModelResult> {
  if (poll.resultDownload) {
    if (!allowedBaseUrl) throw new Error('同源结果下载缺少厂商连接地址');
    if (new URL(poll.resultDownload.url).origin !== new URL(allowedBaseUrl).origin) {
      throw new Error('模型结果下载地址与厂商连接地址不同源');
    }
    // 恢复描述按不可信数据处理；在发起任何查询前复核下载 Header 和鉴权。
    buildResolvedRequestInit({
      ...poll, method: 'GET', headers: poll.resultDownload.headers, body: undefined,
    }, apiKey);
  }
  if (allowedBaseUrl) {
    const pollUrl = new URL(poll.url);
    const baseUrl = new URL(allowedBaseUrl);
    if (pollUrl.origin !== baseUrl.origin) {
      throw new Error('轮询地址与厂商连接地址不同源');
    }
  }
  const successValues = new Set(poll.successValues.map(normalizeStatus));
  const failureValues = new Set(poll.failureValues.map(normalizeStatus));
  // 旧 CCC 轮询只有固定 Tasks 地址。首次取图、原生恢复和旧回执续查共用这一次身份核验。
  const cccPath = poll.method === 'GET' && poll.statusPath === 'data.status'
    && poll.resultUrlPath === 'data.result.images.*.url' && new URL(poll.url).pathname.match(/\/tasks\/([^/]+)$/);
  const cccTaskId = cccPath ? decodeURIComponent(cccPath[1]) : undefined;
  if (cccTaskId && expectedTaskId && cccTaskId !== expectedTaskId) throw new Error('图片查询地址与原任务 ID 不一致');
  const grsaiVideo = expectedTaskId !== undefined && isGrsaiVideoQuery(poll, expectedTaskId);
  const toapisVideo = isExactVideoUrlQuery(poll, allowedBaseUrl, expectedTaskId, nativeVideoDownloadCatalog, 'toapis');
  const relayonVideo = isExactVideoUrlQuery(poll, allowedBaseUrl, expectedTaskId, nativeVideoDownloadCatalog, 'relayonapi');
  const relayonContent = relayonVideo && hasRelayonVideoPaths(poll) && isTauriEnv() ? poll.url + '/content' : undefined;
  const nextKling = poll.resultUrlPath === 'data.url' && poll.statusPath === 'data.status'
    && poll.resultUrlFallbackPaths?.[0] === 'data.outputs.0.url';
  const privateQuery = sensitive || toapisVideo || !!relayonContent;
  const tianheTaskId = tianheVideoTaskIdFromPoll(poll);
  if (tianheTaskId) {
    if (expectedTaskId !== undefined && tianheTaskId !== expectedTaskId) {
      throw new Error('天河查询地址与原任务回执的 ID 不一致，请核对原任务');
    }
    for (const status of ['succeed', 'succeeded', 'success', 'done', 'finished']) successValues.add(status);
    for (const status of ['failure', 'error', 'canceled']) failureValues.add(status);
  }
  const statusPaths = tianheTaskId
    ? [poll.statusPath, 'state', 'task_status', 'data.status', 'data.state', 'data.task_status', 'task.status']
    : [poll.statusPath];
  const readStatus = (payload: unknown) => {
    for (const path of statusPaths) {
      const status = normalizeStatus(readModelProtocolFirstScalar(payload, path));
      if (status) return status;
    }
    return '';
  };
  const klingTaskId = getKlingImageQueryTaskId(poll);
  if (klingTaskId && expectedTaskId !== undefined && klingTaskId !== expectedTaskId) {
    throw new Error('Kling 查询地址与原任务回执的 ID 不一致，请核对原任务');
  }
  const predictionId = replicatePredictionIdFromPoll(poll);
  const sand = sandTaskRequest(poll.url, poll.method);
  const gateway = poll.magiGateway === true ? magiGatewayTaskRequest(poll.url, poll.method) : undefined;
  if (poll.magiGateway === true && (!gateway?.taskId || expectedTaskId !== undefined && gateway.taskId !== expectedTaskId)) {
    throw new Error('MAGI-2 查询地址与原任务 ID 不一致');
  }
  if (sand && expectedTaskId !== undefined && sand.taskId !== expectedTaskId) throw new Error('Sand AI 查询地址与原任务 ID 不一致');
  if (predictionId && expectedTaskId !== undefined && predictionId !== expectedTaskId) {
    throw new Error('Replicate 查询地址与原任务 ID 不一致');
  }
  // 旧回执仍能识别 Replicate 新增的终态，无需改写已保存的合同。
  if (predictionId) failureValues.add('aborted');
  const retry = resolvePollRetryConfig(poll.retry);
  const retryHttpStatuses = new Set(retry.httpStatuses);
  let consecutiveErrors = 0;
  let requestActive = false;
  let queryMayRetry = true;
  const fetchState = async (querySignal: AbortSignal): Promise<ProtocolJsonValue> => {
    if (requestActive) {
      queryMayRetry = false;
      throw new PollTimeoutError('上一次任务查询尚未释放，已暂停等待，请继续查询原任务');
    }
    requestActive = true;
    queryMayRetry = true;
    try {
      const requestUrl = applyQueryAuthentication(poll.url, poll.auth, apiKey);
      const requestInit = { ...buildResolvedRequestInit(poll, apiKey), signal: querySignal };
      if (sand || gateway) {
        if (sand) await waitForSandRequest(sand.site.origin, 'query', querySignal);
        const response = await corsSafeFetch(requestUrl, { ...requestInit, redirect: 'error', credentials: 'omit' },
          { sensitive: true, ...(gateway ? { magiGateway: true } : {}) });
        const payload = sand ? await readSandTaskResponse(response, 'query')
          : await readMagiGatewayTaskResponse(response, gateway!.gateway.name);
        querySignal.throwIfAborted();
        queryMayRetry = false;
        if (sand) validateSandTask(payload, sand.taskId, apiKey, sand.site.variant);
        if (gateway) validateMagiGatewayTask(gateway.gateway, payload, gateway.taskId, apiKey);
        consecutiveErrors = 0;
        return payload as ProtocolJsonValue;
      }
      const traceId = import.meta.env.DEV && !privateQuery
        ? globalThis.crypto?.randomUUID?.() ?? `ai-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}` : undefined;
      const debug = traceId ? { body: poll.method === 'GET' ? undefined : poll.body, bodyEncoding: poll.bodyEncoding ?? 'json',
        traceId, stage: 'poll' as const, apiKey } : undefined;
      const response = await (privateQuery ? corsSafeFetch(requestUrl, requestInit, { sensitive: true })
        : debug ? corsSafeFetch(requestUrl, requestInit, { debug }) : corsSafeFetch(requestUrl, requestInit));
      let payload = await readJsonResponse(response, '模型任务查询失败',
        klingTaskId ? 'message' : poll.errorPath, apiKey, {
        url: requestUrl, method: poll.method, source: 'Model Protocol', traceId, apiKey, sensitive: privateQuery,
      });
      querySignal.throwIfAborted();
      queryMayRetry = false;
      try {
        if (klingTaskId) payload = selectKlingImageQueryTask(payload, klingTaskId) as ProtocolJsonValue;
        // 只核对明确的任务号，厂商对象和候选资源的普通 id 由各自协议解析。
        const taskId = cccTaskId || expectedTaskId;
        if (taskId && !klingTaskId && !predictionId && !grsaiVideo && !toapisVideo && !relayonVideo) {
          assertMediaQueryIdentity(payload, taskId, 'envelope');
        }
        if (grsaiVideo) assertGrsaiVideoQueryIdentity(payload, expectedTaskId);
        if (predictionId && (!isRecord(payload) || payload.id !== predictionId || !isReplicatePredictionStatus(payload.status))) {
          throw new Error('Replicate 未返回原任务的有效状态，请继续查询原任务');
        }
        if (toapisVideo && (!isRecord(payload) || payload.id !== expectedTaskId)) {
          throw new Error('ToAPIs 查询响应未确认原任务 ID，任务已保留，请继续查询原任务');
        }
        if (relayonVideo && isRecord(payload) && [payload.id, payload.task_id].some((echo) =>
          echo !== undefined && echo !== expectedTaskId
          && !(typeof echo === 'number' && Number.isSafeInteger(echo) && String(echo) === expectedTaskId))) {
          throw new Error('万象查询响应与原任务 ID 不一致，任务已保留，请继续查询原任务');
        }
        validateResponse?.(payload);
      } catch (error) {
        throw redactModelProtocolError(error, apiKey);
      }
      querySignal.throwIfAborted();
      consecutiveErrors = 0;
      return payload;
    } finally {
      requestActive = false;
    }
  };
  const result = await pollTask<ProtocolJsonValue, PolledModelResult>({
    fetchState,
    onFetchError: (error, remainingMs) => {
      const retryAfterMs = error instanceof ModelProtocolHttpError ? error.retryAfterMs : undefined;
      const retryableHttpError = error instanceof ModelProtocolHttpError
        && retryHttpStatuses.has(error.status);
      const retryableNetworkError = retry.retryNetworkErrors
        && !(error instanceof ModelProtocolHttpError)
        && isTransientNetworkError(error);
      if (queryMayRetry && (retryableHttpError || retryableNetworkError) && consecutiveErrors < retry.maxRetries) {
        consecutiveErrors += 1;
        const retryDelayMs = calculateRetryDelayMs(
          poll.intervalMs,
          consecutiveErrors,
          retry,
          retryAfterMs,
        );
        if (retryDelayMs >= remainingMs || retryDelayMs > 2_147_483_647) {
          throw new PollTimeoutError('模型任务轮询超时');
        }
        return retryDelayMs;
      }
      return 'throw';
    },
    isComplete: (payload) => {
      const status = readStatus(payload);
      if (!successValues.has(status)) return null;
      if (tianheTaskId) {
        const url = readTianheVideoResultUrl(payload, poll.url, apiKey);
        if (url) return { urls: [url] };
      }
      if (relayonContent) {
        const direct = relayonDirectUrl(payload, relayonContent, apiKey);
        if (direct && !poll.resultDownload) return { urls: [direct] };
        return { urls: [relayonContent], ...(direct
          ? { videoDownloadAlternates: [{ primary: relayonContent, alternate: direct }] } : {}) };
      }
      if (poll.resultDownload) return {};
      const resultUrlPaths = [poll.resultUrlPath, ...(poll.resultUrlFallbackPaths ?? [])].filter(
        (path): path is string => typeof path === 'string' && path.length > 0,
      );
      const urls = relayonVideo || nextKling
        ? (relayonVideo ? RELAYON_URL_PATHS : resultUrlPaths).map((path) => readModelProtocolUrls(payload, path))
          .find((candidates) => candidates.length > 0)?.slice(0, 1) ?? []
        : poll.resultUrlFallbackPaths?.length
        ? [...new Set([...new Set(resultUrlPaths)].flatMap((path) => readModelProtocolUrls(payload, path)))]
        : poll.resultUrlPath ? readModelProtocolUrls(payload, poll.resultUrlPath) : [];
      const base64Urls = poll.resultBase64Path
        ? readModelProtocolUrls(payload, poll.resultBase64Path).map((value) =>
            normalizeBase64Result(value, poll.resultMimeType!, poll.resultBase64Transform))
        : [];
      const textValue = poll.resultTextPath
        ? readModelProtocolFirstScalar(payload, poll.resultTextPath)
        : undefined;
      const text = textValue === undefined || textValue === null ? undefined : String(textValue);
      // 厂商可能返回 /v1/... 站内路径；按原 API origin 解析，不能按 /v1 base 路径拼接。
      const resolvedUrls = urls.map((value) => {
        const path = value.trim();
        if (!path.startsWith('/')) return value;
        if (!allowedBaseUrl || path.startsWith('//')) throw new Error('模型结果相对地址缺少受信来源或不是站内路径');
        const origin = new URL(allowedBaseUrl).origin;
        const resolved = new URL(path, origin);
        if (resolved.origin !== origin || resolved.username || resolved.password) throw new Error('模型结果相对地址与厂商连接地址不同源');
        return resolved.toString();
      });
      const mediaUrls = [...resolvedUrls, ...base64Urls];
      if (mediaUrls.length === 0 && !text) throw new Error('模型任务完成但未返回配置的结果');
      return {
        ...(mediaUrls.length > 0 ? { urls: mediaUrls } : {}),
        ...(text ? { text } : {}),
        ...(toapisVideo ? { videoDownloadAlternates: readToapisAlternates(payload) } : {}),
      };
    },
    isFailed: (payload) => {
      const status = readStatus(payload);
      if (!failureValues.has(status)) return null;
      const detail = (poll.errorPath ? readModelProtocolFirstScalar(payload, poll.errorPath) : undefined)
        || (tianheTaskId ? readModelProtocolFirstScalar(payload, 'task.error.message') : undefined);
      return redactModelProtocolErrorText(`模型任务失败：${detail || status}`, apiKey);
    },
    interval: poll.intervalMs,
    maxAttempts: poll.maxAttempts,
    maxDuration: poll.maxDurationMs,
    timeoutMsg: '模型任务轮询超时',
    signal,
  });
  if (poll.resultDownload && !result.urls?.length) {
    const download = poll.resultDownload;
    const nativeUrl = nativeVideoContentUrl(poll, allowedBaseUrl, expectedTaskId, nativeVideoDownloadCatalog);
    if (nativeUrl) return { urls: [nativeUrl] };
    return {
      urls: await withPollRequestDeadline((querySignal) => fetchSameOriginResultUrls(
        [download.url], allowedBaseUrl!, poll.auth, apiKey,
        poll.resultMimeType, querySignal, download.headers, sensitive,
      ), signal),
    };
  }
  if (result.urls && poll.resultFetchUrl) {
    if (!allowedBaseUrl) throw new Error('同源结果下载缺少厂商连接地址');
    const urls = result.urls;
    return {
      ...result,
      urls: await withPollRequestDeadline((querySignal) => fetchSameOriginResultUrls(
        urls,
        allowedBaseUrl,
        poll.auth,
        apiKey,
        poll.resultMimeType,
        querySignal,
        undefined,
        sensitive,
      ), signal),
    };
  }
  return result;
}

// Only callers that already save authenticated video to disk opt in. Do not persist this flag.
const NATIVE_VIDEO_DOWNLOAD_ORIGINS: ReadonlyMap<string, readonly string[]> = new Map([
  ['next-router', ['https://api.openai-next.com']],
  ['relayonapi', RELAYON_VIDEO_ORIGINS],
  ['aigc-si', ['https://aigc-si.com']],
  ['tianhe', ['https://hcc-chat.shuzhisuanwang.com']],
]);

// CCC 的轮询结果已提供下载路径，只需在文件落盘后将其识别为受保护来源。
const PROTECTED_VIDEO_CONTENT_ORIGINS = new Set([
  ...[...NATIVE_VIDEO_DOWNLOAD_ORIGINS.values()].flat(),
  new URL(CCCAPI_BASE_URL).origin,
]);

/** A credential-free locator for an official protected result, never a public source URL. */
export function isOfficialNativeVideoContentUrl(url: string, origin?: string): boolean {
  if (!origin || !PROTECTED_VIDEO_CONTENT_ORIGINS.has(origin)
    || !url.startsWith(`${origin}/v1/videos/`) || !url.endsWith('/content')) return false;
  return /^[A-Za-z0-9_-]{1,160}\/content$/.test(url.slice(`${origin}/v1/videos/`.length));
}

export function isRelayonVideoContentUrl(url: string, origin: string): boolean {
  return RELAYON_VIDEO_ORIGINS.includes(origin) && isOfficialNativeVideoContentUrl(url, origin);
}

function nativeVideoContentUrl(poll: ResolvedModelProtocolPoll, baseUrl?: string,
  taskId?: string, catalogId?: string): string | undefined {
  const origins = catalogId && NATIVE_VIDEO_DOWNLOAD_ORIGINS.get(catalogId);
  const download = poll.resultDownload;
  if (!origins || !isTauriEnv() || !baseUrl || !download || !taskId || !/^[A-Za-z0-9_-]{1,160}$/.test(taskId)
    || poll.method !== 'GET' || poll.body !== undefined || Object.keys(poll.headers ?? {}).length
    || poll.statusPath !== 'status' || poll.resultMimeType !== 'video/mp4'
    || poll.successValues.length !== 1 || poll.successValues[0] !== 'completed'
    || (poll.auth?.type ?? 'bearer') !== 'bearer' || (poll.auth?.prefix ?? 'Bearer ') !== 'Bearer '
    || poll.resultFetchUrl || poll.resultBase64Path || poll.resultTextPath
    || Object.keys(download.headers ?? {}).length) return;
  const base = new URL(baseUrl);
  if (!origins.includes(base.origin) || base.username || base.password || base.search || base.hash) return;
  const queryUrl = `${base.origin}/v1/videos/${taskId}`;
  return poll.url === queryUrl && download.url === `${queryUrl}/content`
    && isOfficialNativeVideoContentUrl(download.url, base.origin) ? download.url : undefined;
}

/** 按解析后的模型协议查询原任务，供首次取回和续查共用。敏感查询错误在返回前脱敏。 */
export async function pollResolvedModelProtocol(
  poll: ResolvedModelProtocolPoll,
  apiKey: string,
  signal?: AbortSignal,
  allowedBaseUrl?: string,
  validateResponse?: (payload: unknown) => void,
  sensitive = poll.sensitive === true,
  expectedTaskId?: string,
  nativeVideoDownloadCatalog?: string,
): Promise<PolledModelResult> {
  try {
    return await pollResolvedModelProtocolRequest(poll, apiKey, signal, allowedBaseUrl, validateResponse, sensitive, expectedTaskId, nativeVideoDownloadCatalog);
  } catch (error) {
    throw sensitive ? redactVolcengineError(error, apiKey) : error;
  }
}
