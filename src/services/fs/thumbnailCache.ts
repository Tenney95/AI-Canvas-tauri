/**
 * thumbnailCache — 准备并读取项目媒体缩略图缓存。
 */
import { invoke } from '@tauri-apps/api/core';
import { localMediaUrlToPath } from '../../utils/mediaUrl';
import { bytePartsToBase64, getProjectDataDir, isTauriEnv } from './core';

const MAX_THUMBNAIL_BYTES = 4 * 1024 * 1024;
const MAX_QUEUED_BYTES = 8 * 1024 * 1024;
const MAX_QUEUED_WRITES = 64;
const MAX_METADATA_HEADER_BYTES = 1024 * 1024;
const METADATA_HEADER = 'x-aic-thumbnail-meta';

interface PendingWrite {
  blob: Blob;
  signal: AbortSignal;
  args: { projectDir: string; sourcePath: string; maxEdge: number; sourceVersion: string };
  resolve: () => void;
}

const pendingWrites: PendingWrite[] = [];
let queuedBytes = 0;
let writing = false;

async function drainWrites(): Promise<void> {
  if (writing) return;
  writing = true;
  try {
    while (pendingWrites.length > 0) {
      const job = pendingWrites.shift()!;
      queuedBytes -= job.blob.size;
      try {
        if (job.signal.aborted) continue;
        // Header 只携带固定元数据；UTF-8 转 Base64 后可安全传递中文和特殊字符路径。
        const metadata = bytePartsToBase64([new TextEncoder().encode(JSON.stringify(job.args))]);
        if (metadata.length > MAX_METADATA_HEADER_BYTES) continue;
        const bytes = new Uint8Array(await job.blob.arrayBuffer());
        if (job.signal.aborted) continue;
        if (!bytes.byteLength || bytes.byteLength > MAX_THUMBNAIL_BYTES) continue;
        await invoke<boolean>('write_project_thumbnail', bytes, { headers: { [METADATA_HEADER]: metadata } });
      } catch { /* 缓存写入失败不影响已显示的内存预览。 */ }
      finally { job.resolve(); }
    }
  } finally { writing = false; }
}

function enqueueWrite(job: Omit<PendingWrite, 'resolve'>): Promise<void> {
  // 排队只持有编码 Blob；满时放弃可重建缓存，绝不阻塞画布或无限积累 IPC。
  if (job.signal.aborted || job.blob.size === 0 || job.blob.size > MAX_THUMBNAIL_BYTES
    || pendingWrites.length >= MAX_QUEUED_WRITES || queuedBytes + job.blob.size > MAX_QUEUED_BYTES) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    pendingWrites.push({ ...job, resolve });
    queuedBytes += job.blob.size;
    void drainWrites();
  });
}

interface NativeThumbnail {
  sourceVersion: string;
  cachedBytes: number[] | Uint8Array<ArrayBuffer> | null;
  width: number | null;
  height: number | null;
}

// 与 Rust thumbnail_response 对齐。只在命中时接收固定头，缓存未命中仍返回 JSON 源版本。
const BINARY_HEADER_BYTES = 64 + 4 + 4;

function readBinaryThumbnail(raw: ArrayBuffer | number[], maxEdge: number): NativeThumbnail | null {
  // Tauri 的 postMessage 回退可将 Raw 作为数组送达，先限长再转换。
  const size = Array.isArray(raw) ? raw.length : raw.byteLength;
  if (size <= BINARY_HEADER_BYTES || size > BINARY_HEADER_BYTES + MAX_THUMBNAIL_BYTES) return null;
  const buffer = Array.isArray(raw) ? Uint8Array.from(raw).buffer : raw;
  const header = new DataView(buffer);
  const sourceVersion = new TextDecoder().decode(new Uint8Array(buffer, 0, 64));
  const width = header.getUint32(64, true);
  const height = header.getUint32(68, true);
  if (!/^[a-f0-9]{64}$/.test(sourceVersion) || !width || !height || width > maxEdge || height > maxEdge) return null;
  const cachedBytes = new Uint8Array(buffer, BINARY_HEADER_BYTES);
  const signature = new DataView(buffer, BINARY_HEADER_BYTES);
  const png = cachedBytes.length >= 8 && signature.getUint32(0) === 0x89504e47 && signature.getUint32(4) === 0x0d0a1a0a;
  const webp = cachedBytes.length >= 12 && signature.getUint32(0) === 0x52494646 && signature.getUint32(8) === 0x57454250;
  return png || webp ? { sourceVersion, width, height, cachedBytes } : null;
}

export interface ProjectThumbnailSession {
  cached: { blob: Blob; width: number; height: number } | null;
  persist: (blob: Blob) => Promise<void>;
}

/** 项目缓存只处理已落盘的真实显示源；路径与源版本由原生命令再次校验。 */
export async function prepareProjectThumbnail(
  projectId: string | null | undefined,
  source: string,
  maxEdge: number,
  signal: AbortSignal,
  generateOnMiss = false,
): Promise<ProjectThumbnailSession | null> {
  if (!projectId || !isTauriEnv() || signal.aborted || ![256, 512, 1024].includes(maxEdge)) return null;
  const sourcePath = localMediaUrlToPath(source);
  if (!sourcePath) return null;
  try {
    const projectDir = await getProjectDataDir(projectId);
    if (!projectDir || signal.aborted) return null;
    const response = await invoke<NativeThumbnail | ArrayBuffer | number[]>('prepare_project_thumbnail', {
      projectDir, sourcePath, maxEdge, binary: true, ...(generateOnMiss ? { generateOnMiss } : {}),
    });
    if (signal.aborted) return null;
    const result = response instanceof ArrayBuffer || Array.isArray(response)
      ? readBinaryThumbnail(response, maxEdge) : response;
    if (!result) return null;
    let cached: ProjectThumbnailSession['cached'] = null;
    if (result.cachedBytes && result.cachedBytes.length > 0 && result.cachedBytes.length <= MAX_THUMBNAIL_BYTES
      && Number.isInteger(result.width) && Number.isInteger(result.height)
      && result.width! > 0 && result.height! > 0 && result.width! <= maxEdge && result.height! <= maxEdge) {
      const bytes = Array.isArray(result.cachedBytes) ? Uint8Array.from(result.cachedBytes) : result.cachedBytes;
      cached = {
        blob: new Blob([bytes], { type: bytes[0] === 0x89 ? 'image/png' : 'image/webp' }),
        width: result.width!, height: result.height!,
      };
    }
    return {
      cached,
      // 固定捕获的项目目录、源版本；切换项目绝不改用新的当前项目。
      persist: (blob) => enqueueWrite({
        blob, signal, args: { projectDir, sourcePath, maxEdge, sourceVersion: result.sourceVersion },
      }),
    };
  } catch {
    // 缓存失败保持内存派生；不记录项目路径，不触发资产变更或自动保存。
    return null;
  }
}
