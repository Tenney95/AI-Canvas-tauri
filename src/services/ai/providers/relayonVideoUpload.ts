import { invoke } from '@tauri-apps/api/core';
import type { MediaReference, MediaReferenceKind, ProtocolJsonValue } from '../../../types/aiTypes';
import { isRemoteMediaUrl, localMediaUrlToPath } from '../../../utils/mediaUrl';
import { bytePartsToBase64, getMimeType, isTauriEnv } from '../../fs/core';
import { sha256BytesHex } from '../../mediaDataUrl';
import { getMediaReferenceUrl } from '../connectedReferenceMedia';

export const CCC_VIDEO_REFERENCE_ORIGIN = 'https://cccapi.cn';
export const CCC_VIDEO_REFERENCE_ENDPOINT = CCC_VIDEO_REFERENCE_ORIGIN + '/v1/videos/references/generations';
const CCC_H3 = 'MiniMax-H3';

export async function assertCccVideoReferenceCapability(apiKey: string, signal?: AbortSignal): Promise<void> {
  if (!isTauriEnv()) throw new Error('CCC H3 本地参考素材仅支持桌面应用');
  const deadline = AbortSignal.timeout(10_000);
  const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const unsupported = '当前 CCC 视频连接未启用本地参考上传，请检查视频分组权限或改用公网 HTTPS 素材。';
  try {
    const { corsSafeFetch } = await import('../httpTransport');
    const response = await corsSafeFetch(CCC_VIDEO_REFERENCE_ORIGIN + '/v1/videos/references/capabilities', {
      method: 'GET', headers: { Authorization: 'Bearer ' + apiKey, Accept: 'application/json', 'Cache-Control': 'no-store' },
      cache: 'no-store', redirect: 'error', credentials: 'omit', signal: active,
    }, { sensitive: true });
    if (response.status !== 200 || !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') ?? '')
      || !/\bno-store\b/i.test(response.headers.get('cache-control') ?? '') || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(unsupported);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let text = '', bytes = 0;
    try {
      for (;;) {
        const item = await reader.read();
        if (item.done) break;
        bytes += item.value.byteLength;
        if (bytes > 1024) throw new Error(unsupported);
        text += decoder.decode(item.value, { stream: true });
      }
      const value = JSON.parse(text + decoder.decode()) as { version?: unknown; model?: unknown } | null;
      if (!value || value.version !== 1 || value.model !== CCC_H3 || Object.keys(value).length !== 2) throw new Error(unsupported);
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  } catch {
    signal?.throwIfAborted();
    throw new Error(unsupported);
  }
}

type UploadPart = { name: string; value: string } | { name: string; fileIndex: number; filename: string };
interface FileInfo { bytes: number; mimeType: string; sha256: string }
interface Source {
  kind: MediaReferenceKind;
  url: string;
  path?: string;
  remoteUrl?: string;
  mimeType?: string;
  dataOffset?: number;
}

export interface PreparedRelayonVideoUpload {
  references: MediaReference[];
  transport?: 'ccc-h3';
  fingerprint(renderedBody: ProtocolJsonValue): Promise<string>;
  submit(url: string, init: RequestInit, renderedBody: ProtocolJsonValue, signal?: AbortSignal): Promise<Response>;
  release(): Promise<void>;
}

// IPC 每次只传一小块；总量取决于原文件。
const CHUNK_BYTES = 192 * 1024;
const CHUNK_BASE64_CHARS = CHUNK_BYTES / 3 * 4;

function describeSource(kind: MediaReferenceKind, url: string): Source {
  if (/^data:/i.test(url)) {
    const header = /^data:([^;,]+)(?:;[^,]*)?;base64,/i.exec(url.slice(0, 4097));
    if (!header) throw new Error('万象参考文件的 Base64 数据格式无效');
    return { kind, url, dataOffset: header[0].length, mimeType: header[1].toLowerCase() };
  }
  if (/^blob:/i.test(url)) return { kind, url };
  const path = localMediaUrlToPath(url) ?? (/^(?:\/|[a-z]:[\\/]|\\\\)/i.test(url) ? url : undefined);
  if (path) return { kind, url, path };
  if (isRemoteMediaUrl(url)) {
    const remote = new URL(url);
    if (remote.protocol === 'https:' && !remote.username && !remote.password) return { kind, url, remoteUrl: url };
  }
  throw new Error('万象参考素材需要本地文件或可公开访问的 HTTPS 地址');
}

function* decodeDataChunks(source: Source, signal: AbortSignal): Generator<Uint8Array<ArrayBuffer>> {
  let carry = '', padded = false;
  for (let offset = source.dataOffset!; offset < source.url.length; offset += CHUNK_BASE64_CHARS) {
    signal.throwIfAborted();
    const end = offset + CHUNK_BASE64_CHARS;
    const text = carry + source.url.slice(offset, end).replace(/[\t\n\f\r ]/g, '');
    const count = end >= source.url.length ? text.length : text.length - text.length % 4;
    carry = text.slice(count);
    if (padded && text) throw new Error('万象参考文件的 Base64 数据格式无效');
    if (!count) continue;
    const part = text.slice(0, count);
    let decoded: string;
    try { decoded = atob(part); }
    catch (cause) { throw new Error('万象参考文件的 Base64 数据格式无效', { cause }); }
    padded = part.includes('=');
    yield Uint8Array.from(decoded, (character) => character.charCodeAt(0));
  }
}

function mediaType(source: Source, value: string | undefined): string {
  const mime = value?.split(';', 1)[0].trim().toLowerCase();
  if (mime?.startsWith(source.kind + '/')) return mime;
  if (!mime || mime === 'application/octet-stream') {
    const extension = (source.path ?? source.remoteUrl ?? '').split(/[?#]/, 1)[0].split('.').pop();
    const fallback = getMimeType(extension?.toLowerCase() ?? '');
    if (fallback.startsWith(source.kind + '/')) return fallback;
  }
  throw new Error('万象参考文件类型与所选素材不符');
}

async function readAsBlob(source: Source, signal: AbortSignal): Promise<Blob> {
  if (source.dataOffset !== undefined) {
    const parts: BlobPart[] = [];
    for (const chunk of decodeDataChunks(source, signal)) {
      parts.push(chunk);
      if (parts.length % 8 === 0) await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    return new Blob(parts, { type: mediaType(source, source.mimeType) });
  }
  const response = await fetch(source.url, { signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
  if (!response.ok) throw new Error('读取万象参考文件失败');
  const blob = await response.blob();
  const mimeType = mediaType(source, blob.type);
  return mimeType === blob.type ? blob : blob.slice(0, blob.size, mimeType);
}

async function appendBlobUrl(requestId: string, index: number, url: string, signal: AbortSignal): Promise<void> {
  const response = await fetch(url, { signal, credentials: 'omit' });
  if (!response.ok || !response.body) throw new Error('读取万象参考文件失败');
  const reader = response.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      for (let offset = 0; offset < value.length; offset += CHUNK_BYTES) {
        signal.throwIfAborted();
        const chunk = bytePartsToBase64([value.subarray(offset, offset + CHUNK_BYTES)]);
        await invoke('append_relayon_video_upload', { requestId, index, chunk });
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function uploadParts(body: ProtocolJsonValue, markerIndexes: Map<string, number>): UploadPart[] {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('万象文件直传缺少表单字段');
  const parts: UploadPart[] = [];
  for (const [name, field] of Object.entries(body)) {
    for (const item of Array.isArray(field) ? field : [field]) {
      if (item && typeof item === 'object' && !Array.isArray(item) && Object.hasOwn(item, '$file')) {
        const filename = typeof item.filename === 'string' ? item.filename : 'upload.bin';
        for (const marker of Array.isArray(item.$file) ? item.$file : [item.$file]) {
          const fileIndex = typeof marker === 'string' ? markerIndexes.get(marker) : undefined;
          if (fileIndex === undefined) throw new Error('万象文件字段没有对应的已准备素材');
          parts.push({ name, fileIndex, filename });
        }
      } else {
        const value = item === null ? '' : typeof item === 'object' ? JSON.stringify(item) : String(item);
        parts.push({ name, value });
      }
    }
  }
  return parts;
}

function cccUploadParts(body: ProtocolJsonValue, indexes: Map<string, number>): UploadPart[] {
  if (!body || typeof body !== 'object' || Array.isArray(body) || body.model !== CCC_H3) {
    throw new Error('CCC H3 文件表单缺少有效请求');
  }
  const wire = { ...body };
  const used = new Set<number>();
  const marker = (value: ProtocolJsonValue): ProtocolJsonValue => {
    const index = typeof value === 'string' ? indexes.get(value) : undefined;
    if (index === undefined) return value;
    if (used.has(index)) throw new Error('CCC H3 暂不支持将同一个本地文件用于多个参考位置');
    used.add(index);
    return 'ccc-ref:' + index;
  };
  const image = (value: ProtocolJsonValue): ProtocolJsonValue => (
    value && typeof value === 'object' && !Array.isArray(value) && typeof value.url === 'string'
      ? { ...value, url: marker(value.url) } : value
  );
  for (const field of ['image', 'last_frame'] as const) if (wire[field] !== undefined) wire[field] = image(wire[field]);
  if (Array.isArray(wire.reference_images)) wire.reference_images = wire.reference_images.map(image);
  for (const field of ['metaso_reference_videos', 'metaso_reference_audios'] as const) {
    const list = wire[field];
    if (Array.isArray(list)) wire[field] = list.map(marker);
  }
  if (used.size !== indexes.size || !used.size) throw new Error('CCC H3 本地参考位置与文件不匹配');
  const request = JSON.stringify(wire);
  if (new TextEncoder().encode(request).byteLength > 64 * 1024) throw new Error('CCC H3 请求内容超过 64 KiB');
  return [
    { name: 'model', value: CCC_H3 }, { name: 'request', value: request },
    ...Array.from({ length: used.size }, (_, index) => ({ name: 'file_' + index, fileIndex: index, filename: 'reference-' + index })),
  ];
}

export async function prepareRelayonVideoUpload(references: readonly MediaReference[], signal?: AbortSignal,
  assetOrigin?: string): Promise<PreparedRelayonVideoUpload | undefined> {
  signal?.throwIfAborted();
  const ccc = assetOrigin === CCC_VIDEO_REFERENCE_ORIGIN;
  if (ccc && references.some((ref) => !localMediaUrlToPath(getMediaReferenceUrl(ref)))) {
    throw new Error('CCC H3 只能暂存明确选中的本机文件');
  }
  const fileKinds = new Set(references.filter((ref) => !isRemoteMediaUrl(getMediaReferenceUrl(ref))).map((ref) => ref.kind));
  if (!fileKinds.size) return;
  const sources: Source[] = [];
  const indexes = { image: new Map<string, number>(), audio: new Map<string, number>(), video: new Map<string, number>() };
  const positions = references.map((reference) => {
    if (!fileKinds.has(reference.kind)) return undefined;
    const url = getMediaReferenceUrl(reference), known = indexes[reference.kind].get(url);
    if (known !== undefined) return known;
    const index = sources.push(describeSource(reference.kind, url)) - 1;
    indexes[reference.kind].set(url, index);
    return index;
  });

  const desktop = isTauriEnv();
  if (assetOrigin && !desktop) throw new Error('当前连接的本地素材上传需要 Tauri 桌面应用');
  const requestId = desktop ? crypto.randomUUID() : '';
  const controller = new AbortController();
  const blobs: Blob[] = [];
  const info: FileInfo[] = [];
  let nativeCleanupNeeded = false, submitted = false;
  let cleanup: Promise<void> | undefined;
  const onAbort = () => { void release(); };
  const release = (): Promise<void> => {
    if (cleanup) return cleanup;
    signal?.removeEventListener('abort', onAbort);
    controller.abort();
    blobs.length = 0;
    // 提交的响应可能已经带回任务 ID，清理问题不能把它变成提交失败。
    cleanup = nativeCleanupNeeded ? invoke<void>('cancel_relayon_video_upload', { requestId }).catch(() => {}) : Promise.resolve();
    return cleanup;
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  const active = controller.signal;
  try {
    if (desktop) {
      active.throwIfAborted();
      nativeCleanupNeeded = true;
      await invoke('prepare_relayon_video_upload', { requestId, sandOrigin: assetOrigin, sources: sources.map(({ kind, path, remoteUrl, mimeType }) =>
        ({ kind, path, remoteUrl, mimeType })) });
      for (const [index, source] of sources.entries()) {
        active.throwIfAborted();
        if (source.dataOffset !== undefined) {
          for (const bytes of decodeDataChunks(source, active)) {
            await invoke('append_relayon_video_upload', { requestId, index, chunk: bytePartsToBase64([bytes]) });
          }
        } else if (/^blob:/i.test(source.url)) {
          await appendBlobUrl(requestId, index, source.url, active);
        }
      }
      active.throwIfAborted();
      const sealed = await invoke<FileInfo[]>('seal_relayon_video_upload', { requestId });
      if (sealed.length !== sources.length || sealed.some((file, i) => !Number.isSafeInteger(file.bytes) || file.bytes <= 0
        || !/^[a-f0-9]{64}$/.test(file.sha256) || mediaType(sources[i], file.mimeType) !== file.mimeType)) {
        throw new Error('万象参考文件没有完整的内容摘要');
      }
      if (ccc && (sealed.some(({ mimeType }) => ![
        'image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif',
        'video/mp4', 'video/quicktime', 'audio/wav', 'audio/mpeg',
      ].includes(mimeType)) || sealed.reduce((sum, file) => sum + file.bytes, 0) >= 64 * 1024 * 1024)) {
        throw new Error('CCC H3 参考素材格式无效或总量超过 64 MiB');
      }
      info.push(...sealed);
    } else {
      for (const source of sources) {
        active.throwIfAborted();
        const blob = await readAsBlob(source, active);
        if (blob.size === 0) throw new Error('万象参考文件为空');
        blobs.push(blob);
        info.push({ bytes: blob.size, mimeType: blob.type, sha256: '' });
      }
    }
    active.throwIfAborted();
    const markers = info.map((file, index) => `relayon-file:${index}:${file.mimeType}`);
    const markerIndexes = new Map(markers.map((value, index) => [value, index]));
    return {
      references: references.map((ref, index) => {
        const position = positions[index];
        return position === undefined ? { ...ref, url: getMediaReferenceUrl(ref) }
          : { ...ref, url: markers[position], sourceUrl: undefined, filePath: undefined };
      }),
      release,
      ...(ccc ? { transport: 'ccc-h3' as const } : {}),
      async fingerprint(body) {
        active.throwIfAborted();
        if (submitted) throw new Error('万象视频请求已经提交');
        const fields = [];
        for (const part of (ccc ? cccUploadParts(body, markerIndexes) : uploadParts(body, markerIndexes))) {
          if ('value' in part) fields.push([part.name, 'text', part.value]);
          else {
            const file = info[part.fileIndex];
            // 桌面直接采用原生快照摘要；Web 仅在调用方要取指纹时才读取 Blob。
            if (!file.sha256) file.sha256 = await sha256BytesHex(new Uint8Array(await blobs[part.fileIndex].arrayBuffer()));
            fields.push([part.name, 'file', part.filename, file.mimeType, file.bytes, file.sha256]);
          }
          active.throwIfAborted();
        }
        return sha256BytesHex(new TextEncoder().encode(JSON.stringify([ccc ? 'ccc-h3-reference-submit-v1' : 'relayon-video-upload-v1', fields])));
      },
      async submit(url, init, body, sendSignal) {
        active.throwIfAborted();
        sendSignal?.throwIfAborted();
        if (submitted) throw new Error('万象视频请求已经提交');
        if (ccc && (url !== CCC_VIDEO_REFERENCE_ENDPOINT || init.method !== 'POST')) throw new Error('CCC H3 提交地址无效');
        const parts = ccc ? cccUploadParts(body, markerIndexes) : uploadParts(body, markerIndexes);
        const headers = new Headers(init.headers);
        headers.delete('Content-Type');
        headers.delete('Content-Length');
        submitted = true;
        sendSignal?.addEventListener('abort', onAbort, { once: true });
        try {
          if (desktop) {
            const pairs: [string, string][] = [];
            headers.forEach((value, key) => pairs.push([key, value]));
            const response = await invoke<{ status: number; body: string; headers?: [string, string][] }>(
              'submit_relayon_video_upload', { requestId, url, headers: pairs, parts });
            // 收到 HTTP 响应时，原生端已经回收了这次快照。
            nativeCleanupNeeded = false;
            return new Response([204, 205, 304].includes(response.status) ? null : response.body,
              { status: response.status, headers: response.headers });
          }
          const form = new FormData();
          for (const part of parts) {
            if ('value' in part) form.append(part.name, part.value);
            else form.append(part.name, blobs[part.fileIndex], part.filename);
          }
          const response = await fetch(url, { ...init, headers, body: form, credentials: 'omit',
            signal: sendSignal ? AbortSignal.any([active, sendSignal]) : active, redirect: 'error' });
          // 上传结束就放掉文件，让调用方继续读取响应里的任务 ID。
          blobs.length = 0;
          return response;
        } finally {
          sendSignal?.removeEventListener('abort', onAbort);
        }
      },
    };
  } catch (error) {
    await release();
    throw error;
  }
}
