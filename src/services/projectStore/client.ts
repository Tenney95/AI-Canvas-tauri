/**
 * projectStore/client — Rust `project_store_*` 全部 15 条原生命令的强类型 IPC 封装。
 *
 * 性能与安全要点：
 * - 大载荷读/写走原始 UTF-8 二进制传输，绕过 Rust 侧 serde_json::Value 二次解析。
 * - 所有错误自动解析为结构化 ProjectStoreClientError，供自动保存与 UI 精确分流。
 */
import { invoke, type InvokeOptions } from '@tauri-apps/api/core';
import { bytePartsToBase64, isTauriEnv } from '../fs/core';
import {
  parseProjectStoreError,
  type BackupEntry,
  type CandidateInput,
  type CandidateInspection,
  type CommitReceipt,
  type CreateProjectStoreInput,
  type OpenedProjectResult,
  type PickedCandidate,
  type ProjectCommitBatch,
  type ProjectReadQuery,
  type ProjectRootProbeStatus,
  type RegisteredProjectSummary,
  type RegisterOpenInput,
  type RegistryEntry,
} from './types';

const COVER_META_HEADER = 'x-aic-project-store-meta';
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

function ensureTauriDesktop(): void {
  if (!isTauriEnv()) {
    throw new Error('目录工程存储仅在桌面客户端可用');
  }
}

async function invokeStore<T>(
  command: string,
  args?: Record<string, unknown> | Uint8Array,
  options?: InvokeOptions,
): Promise<T> {
  ensureTauriDesktop();
  try {
    return await invoke<T>(command, args, options);
  } catch (error) {
    const parsed = parseProjectStoreError(error);
    if (parsed) throw parsed;
    throw error;
  }
}

function ownedBytes(bytes: Uint8Array): Uint8Array {
  return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes
    : bytes.slice();
}

export function projectStoreList(): Promise<RegisteredProjectSummary[]> {
  return invokeStore<RegisteredProjectSummary[]>('project_store_list');
}

export function projectStoreProbeRoots(projectIds?: string[]): Promise<ProjectRootProbeStatus[]> {
  return invokeStore<ProjectRootProbeStatus[]>('project_store_probe_roots', {
    ...(projectIds ? { projectIds } : {}),
  });
}

export function projectStorePickDirectory(title?: string): Promise<PickedCandidate | null> {
  return invokeStore<PickedCandidate | null>('project_store_pick_directory', {
    ...(title ? { title } : {}),
  });
}

export function projectStorePickFile(title?: string): Promise<PickedCandidate | null> {
  return invokeStore<PickedCandidate | null>('project_store_pick_file', {
    ...(title ? { title } : {}),
  });
}

export function projectStoreInspectCandidate(input: CandidateInput): Promise<CandidateInspection> {
  return invokeStore<CandidateInspection>('project_store_inspect_candidate', { input });
}

export function projectStoreCreate(input: CreateProjectStoreInput): Promise<OpenedProjectResult> {
  return invokeStore<OpenedProjectResult>('project_store_create', { input });
}

export function projectStoreRegisterOpen(input: RegisterOpenInput): Promise<OpenedProjectResult> {
  return invokeStore<OpenedProjectResult>('project_store_register_open', { input });
}

export function projectStoreClose(projectId?: string): Promise<void> {
  return invokeStore<void>('project_store_close', {
    ...(projectId ? { projectId } : {}),
  });
}

export function projectStoreUnregister(projectId: string): Promise<boolean> {
  return invokeStore<boolean>('project_store_unregister', { projectId });
}

export function projectStoreRelocate(
  projectId: string,
  candidate: CandidateInput,
): Promise<RegistryEntry & { rollbackId?: string }> {
  return invokeStore('project_store_relocate', { projectId, candidate });
}

export function projectStoreRollbackRelocation(projectId: string, rollbackId: string): Promise<RegistryEntry> {
  return invokeStore('project_store_relocate', { projectId, rollbackId });
}

/** 读取工程库；默认对大负载开启 raw 二进制响应以消除额外 JSON 包装开销。 */
export async function projectStoreRead<T>(
  projectId: string,
  query: ProjectReadQuery,
  options: { binary?: boolean } = {},
): Promise<T> {
  const useBinary = options.binary ?? (query.op === 'canvasFull' || query.op === 'fullCapture');
  const payload = textEncoder.encode(
    JSON.stringify({ projectId, query, binary: useBinary }),
  );
  if (useBinary) {
    const buffer = await invokeStore<ArrayBuffer>('project_store_read', ownedBytes(payload));
    const jsonText = textDecoder.decode(new Uint8Array(buffer));
    return JSON.parse(jsonText) as T;
  }
  return invokeStore<T>('project_store_read', ownedBytes(payload));
}

export function projectStoreCommit(
  projectId: string,
  batch: ProjectCommitBatch & { imageMoveNonce?: string },
  options: { allowReconnect?: boolean; mediaReceipt?: boolean; exportJournal?: boolean } = {},
): Promise<CommitReceipt> {
  const payload = textEncoder.encode(
    JSON.stringify({
      projectId,
      batch,
      allowReconnect: options.allowReconnect === true,
      ...(options.mediaReceipt ? { mediaReceipt: true } : {}),
      ...(options.exportJournal ? { exportJournal: true } : {}),
    }),
  );
  return invokeStore<CommitReceipt>('project_store_commit', ownedBytes(payload));
}

export function projectStoreRecoverBackup(
  projectId: string,
  backupName?: string,
  candidate?: CandidateInput,
): Promise<BackupEntry> {
  return invokeStore<BackupEntry>('project_store_recover_backup', {
    projectId,
    ...(backupName ? { backupName } : {}),
    ...(candidate ? { candidate } : {}),
  });
}

export function projectStoreWriteCover(
  projectId: string,
  bytes: Uint8Array,
  canvasId?: string,
): Promise<void> {
  const metaJson = JSON.stringify({
    projectId,
    ...(canvasId ? { canvasId } : {}),
  });
  const encodedMeta = bytePartsToBase64([textEncoder.encode(metaJson)]);
  return invokeStore<void>('project_store_write_cover', ownedBytes(bytes), {
    headers: { [COVER_META_HEADER]: encodedMeta },
  });
}

export async function projectStoreReadCover(
  projectId: string,
  canvasId?: string,
): Promise<Uint8Array | null> {
  const buffer = await invokeStore<ArrayBuffer>('project_store_read_cover', {
    projectId,
    ...(canvasId ? { canvasId } : {}),
  });
  if (!buffer || buffer.byteLength === 0) return null;
  return new Uint8Array(buffer);
}

/** 将 `data:image/(webp|png|jpeg);base64,...` 转换为原始字节流供原生封面存储写入。 */
export function decodeCoverDataUrl(dataUrl: string): { mime: string; bytes: Uint8Array } | null {
  const match = /^data:(image\/(?:webp|png|jpeg));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!match) return null;
  const binary = atob(match[2]);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return { mime: match[1], bytes };
}

/** 根据魔数把原生读取的封面字节还原为 data URL（用于项目库卡片无外盘 I/O 渲染）。 */
export function encodeCoverBytesToDataUrl(bytes: Uint8Array): string | null {
  if (bytes.byteLength < 12) return null;
  let mime: string | null = null;
  if (
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    mime = 'image/webp';
  } else if (
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
  ) {
    mime = 'image/png';
  } else if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    mime = 'image/jpeg';
  }
  if (!mime) return null;
  return `data:${mime};base64,${bytePartsToBase64([bytes])}`;
}
