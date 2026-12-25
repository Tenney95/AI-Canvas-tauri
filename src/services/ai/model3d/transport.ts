import { corsSafeFetch } from '../httpTransport';
import type { AppConfig } from '../../../types';
import { modelConnections, type ModelProfile } from './catalog';
import { sha256BytesHex } from '../../mediaDataUrl';

export type ModelRequest = { path: string; method: 'POST' | 'GET'; body?: Record<string, unknown> };
export type ModelResult = { status: 'pending' | 'failed' | 'expired' }
  | { status: 'complete'; url: string; credits?: number };
export interface ModelAdapter {
  build: (profile: ModelProfile, source: { images: string[]; prompt?: string; faces?: number }) => Record<string, unknown>;
  upload?: (connection: { baseUrl: string; apiKey: string }, payload: Record<string, unknown>,
    signal: AbortSignal) => Promise<Record<string, unknown>>;
  submit: (profile: ModelProfile, payload: Record<string, unknown>) => ModelRequest;
  receipt: (response: Record<string, unknown>) => string;
  query: (profile: ModelProfile, id: string) => ModelRequest;
  result: (response: Record<string, unknown>, id: string, profile?: ModelProfile) => ModelResult;
}

export class MissingGlb extends Error {}
export class ModelRequestRejected extends Error {}

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('三维建模响应无效');
  return value as Record<string, unknown>;
}

export function remoteId(id: unknown): string {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(id)) throw new Error('未收到有效任务编号');
  return id;
}

export function signedLink(value: unknown): string {
  if (typeof value !== 'string' || value.length > 16384 || !value.startsWith('https://')) throw new Error('模型下载地址无效');
  const url = new URL(value);
  if (url.username || url.password || url.port || url.hash || !url.hostname.includes('.')
    || /^(?:\d+\.)+\d+$/.test(url.hostname) || /\.(?:local|localhost)$/.test(url.hostname)) throw new Error('模型下载地址无效');
  return url.href;
}

export async function fingerprint(value: unknown) {
  return sha256BytesHex(new TextEncoder().encode(JSON.stringify(value)));
}

export async function resolveModelConnection(profile: ModelProfile, providers: AppConfig['providers'], id: string) {
  const connection = modelConnections(profile, providers).find((item) => item.id === id);
  if (!connection) throw new Error('请先配置对应的三维建模连接');
  return { baseUrl: connection.baseUrl, apiKey: providers[id].apiKey.trim(),
    hash: await fingerprint([profile.id, profile.provider, profile.model, id, connection.baseUrl]) };
}

/** Sensitive transport suppresses debug bodies and headers. One send, with a bounded response. */
export async function modelRequest(connection: Awaited<ReturnType<typeof resolveModelConnection>>,
  request: ModelRequest, signal: AbortSignal) {
  const { baseUrl, apiKey } = connection;
  if (!request.path.startsWith('/') || request.path.startsWith('//')) throw new Error('三维建模配置不可用');
  const timeout = AbortSignal.timeout(90000);
  const response = await corsSafeFetch(baseUrl + request.path, {
    method: request.method, signal: AbortSignal.any([signal, timeout]), redirect: 'error',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
    ...(request.body && { body: JSON.stringify(request.body) }),
  }, { sensitive: true });
  if (!response.ok) {
    await response.body?.cancel();
    // A timeout, conflict, or gateway error can still hide a successful billable POST.
    if ([400, 401, 402, 403, 404, 405, 413, 415, 422].includes(response.status)) {
      throw new ModelRequestRejected('厂商拒绝提交，请检查密钥、余额和模型参数');
    }
    throw new Error('三维建模请求未成功');
  }
  const text = await response.text();
  if (text.length > 128 * 1024) throw new Error('三维建模响应过大');
  return record(JSON.parse(text.replace(/("taskId"\s*:\s*)(\d{16,})(?=\s*[,}])/g, '$1"$2"')));
}
