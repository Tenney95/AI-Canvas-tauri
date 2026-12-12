/** 小消息兼容旧调用，较大的字节视图直接传给 Tauri。写入失败时不自动重放。 */
import { invoke } from '@tauri-apps/api/core';

const INLINE_BYTES = 64 * 1024;

export function writeNativeMedia<T extends string>(projectId: string, mimeType: T, data: Uint8Array) {
  type Receipt = { relativePath: string; sha256: string; bytes: number; mimeType: T };
  if (data.length <= INLINE_BYTES) {
    return invoke<Receipt>('write_native_project_media', { projectId, mimeType, data: Array.from(data) });
  }
  const meta = new TextEncoder().encode(JSON.stringify({ projectId, mimeType }));
  if (meta.length > 6144) throw new Error('项目素材元数据过大');
  const headers = { 'x-aic-media-meta': btoa(String.fromCharCode(...meta)) };
  // 只传视图覆盖的字节，防止同一缓冲区的其他内容进入 IPC。
  const bytes = data.byteOffset === 0 && data.byteLength === data.buffer.byteLength ? data : data.slice();
  return invoke<Receipt>('write_native_project_media', bytes, { headers });
}
