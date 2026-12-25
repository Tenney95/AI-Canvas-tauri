/** 同步内联结果没有可重查的远端 ID。完成交付或明确放弃前，按原项目和尝试暂存。 */
import type { MediaTaskReceipt } from '../../types/aiTypes';
import { openDB, STORE_METADATA } from '../indexedDb/schema';
import { bytePartsToBase64Async } from '../fs/core';
import { decodeDataUrlBytesAsync, MEDIA_DATA_URL_BYTE_LIMITS } from '../mediaDataUrl';
import { sanitizeMediaResultUrls } from './mediaDownloadAccess';

type Binary = { bytes: Uint8Array; mime: string };
type Part = string | Binary;
const session = new Map<string, Part[]>();
const MAX_TOTAL = 128 * 1024 * 1024;
const validMime = /^(image|audio|video)\/[a-z0-9.+-]{1,64}$/i;

function stagingId(task: MediaTaskReceipt): string {
  if (!task.attemptId) throw new Error('原媒体尝试身份已丢失');
  return 'media-delivery:' + JSON.stringify([task.projectId, task.attemptId]);
}

function checkBytes(part: Binary, total: number): number {
  if (!validMime.test(part.mime) || !(part.bytes instanceof Uint8Array) || !part.bytes.length
    || part.bytes.length > MEDIA_DATA_URL_BYTE_LIMITS[part.mime.split('/')[0].toLowerCase() as 'image' | 'video' | 'audio']
    || total + part.bytes.length > MAX_TOTAL) throw new Error('内联媒体类型或大小不适合暂存');
  return total + part.bytes.length;
}

async function storage(id: string, operation: 'get' | 'delete' | 'put', parts?: Part[]): Promise<Part[] | undefined> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_METADATA, operation === 'get' ? 'readonly' : 'readwrite');
    const store = tx.objectStore(STORE_METADATA);
    const request = operation === 'get' ? store.get(id) : operation === 'delete' ? store.delete(id) : store.put({ id, parts });
    tx.oncomplete = () => resolve(operation === 'get' ? request.result?.parts : undefined);
    tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('本地媒体暂存失败'));
  });
}

export async function stageInlineMedia(
  task: MediaTaskReceipt, urls: readonly string[], secret?: string, audio?: Binary,
): Promise<boolean> {
  if (!urls.length || urls.length > 32 || !task.attemptId || audio && urls.length !== 1) return false;
  const id = stagingId(task);
  const parts: Part[] = [];
  let total = 0;
  for (const url of urls) {
    if (sanitizeMediaResultUrls([url], secret)) { parts.push(url); continue; }
    const mime = /^data:([^;,]+)[;,]/i.exec(url.slice(0, 96))?.[1]?.toLowerCase();
    if (!audio && (!mime || !validMime.test(mime))) return false;
    const part = audio ?? { mime: mime!, bytes: await decodeDataUrlBytesAsync(url, {
      maxBytes: Math.min(MAX_TOTAL - total, MEDIA_DATA_URL_BYTE_LIMITS[mime!.split('/')[0] as 'image' | 'video' | 'audio']),
    }) };
    total = checkBytes(part, total);
    parts.push(part);
  }
  try {
    await storage(id, 'put', parts);
    session.delete(id);
  }
  catch {
    // 隐私模式或磁盘配额不足时仍保留本次会话的续存能力，避免无限占用内存。
    let reserved = 0;
    for (const [key, list] of session) {
      if (key === id) continue;
      for (const part of list) if (typeof part !== 'string') reserved += part.bytes.length;
    }
    if (reserved + total > MAX_TOTAL) return false;
    session.set(id, parts);
  }
  return true;
}

export class StagedMediaUnavailableError extends Error {
  constructor() { super('原暂存媒体不可用，请先核对原结果'); }
}

export async function readStagedMedia(
  task: MediaTaskReceipt & { stagedMediaCount?: number }, secret?: string, signal?: AbortSignal,
): Promise<string[]> {
  const id = stagingId(task);
  const parts = session.get(id) ?? await storage(id, 'get');
  // 同一批逐张暂存，若最后一次磁盘写入失败，重启后的旧快照不能代表完整批次。
  if (!Array.isArray(parts) || !parts.length || parts.length > 32
    || task.stagedMediaCount !== undefined && parts.length !== task.stagedMediaCount) throw new StagedMediaUnavailableError();
  const urls: string[] = [];
  let total = 0;
  for (const part of parts) {
    if (typeof part === 'string') {
      if (!sanitizeMediaResultUrls([part], secret)) throw new Error('原媒体下载地址无效');
      urls.push(part);
    } else {
      total = checkBytes(part, total);
      urls.push(`data:${part.mime};base64,${await bytePartsToBase64Async([part.bytes], signal)}`);
    }
  }
  return urls;
}

export function releaseStagedMedia(task: MediaTaskReceipt): void {
  if (!task.attemptId) return;
  const id = stagingId(task);
  session.delete(id);
  void storage(id, 'delete').catch(() => undefined);
}
