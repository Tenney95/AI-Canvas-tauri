import { invoke } from '@tauri-apps/api/core';
import { joinPath, stripVerbatimPrefix, getNativeProjectOwner } from './core';
import { canReuseProjectFile, type ProjectFileStaging } from './projectFileStaging';
import { listNamedImagePlacements, mediaFileAllocationKey, retiredMediaPaths } from '../indexedDb/mediaRelocations';
import { sha256BytesHex } from '../mediaDataUrl';

type Proof = { bytes: number; sha256: string };
type Lookup = Proof & { relative: string | null };
interface OriginalRequest {
  root: string;
  scope: 'global' | 'project';
  projectId?: string;
  source: string | Uint8Array;
  fileName: string;
  staging?: ProjectFileStaging;
  signal?: AbortSignal;
  assertCurrent?: () => void | Promise<void>;
}

const queues = new Map<string, Promise<unknown>>();
const keyOf = (path: string) => mediaFileAllocationKey(stripVerbatimPrefix(path).replace(/\\/g, '/').replace(/\/+$/, ''));

/** Serialize lookup and exclusive publication across windows sharing this origin. */
export async function withOriginalRootLock<T>(root: string, action: () => Promise<T>): Promise<T> {
  const key = keyOf(root);
  // 先按目录排队，再准备跨窗口锁名，避免后发请求因摘要先完成而抢占文件名。
  const pending = Promise.resolve(queues.get(key)).catch(() => undefined).then(async () => {
    const locks = globalThis.navigator?.locks;
    if (!locks) return action();
    const digest = await sha256BytesHex(new TextEncoder().encode(key));
    return locks.request('ai-canvas-original-' + digest, action);
  });
  queues.set(key, pending);
  try { return await pending; }
  finally { if (queues.get(key) === pending) queues.delete(key); }
}

export function ordinaryOriginalPath(relative: string, global = false): boolean {
  return relative.split('/').every(part => !!part && !part.startsWith('.') && !/[\\:]/.test(part)
    && (global || !/^(?:roots|imports|archive-assets|manuscripts)$/i.test(part))
    && !/^(?:appdata|agent-private|plugin-private|secrets|blender-private|asset-image-references)$/i.test(part));
}

/** A path explicitly selected inside a bound archive may be reused in place.
 * Do not include other storage roots in a directory-wide digest search. */
export async function originalDirectory(root: string, relative: string, owner: string): Promise<string> {
  const parts = relative.split('/');
  const nested = /^roots$/i.test(parts[0]);
  const file = nested ? parts.slice(2).join('/') : relative;
  if (!ordinaryOriginalPath(file, true) || /^(?:roots|manuscripts)(?:\/|$)/i.test(file)) {
    throw new Error('素材路径不属于可复用的项目文件');
  }
  if (!nested) return root;
  const rootRef = parts[1].toLowerCase();
  const { readNativeProject } = await import('../indexedDb/nativeProjectRepository');
  const aggregate = await readNativeProject(owner);
  if (!aggregate || aggregate.project.id !== owner || rootRef === aggregate.project.storageRootRef) {
    throw new Error('原项目素材子根不可用');
  }
  const { createNativeMediaDisplayResolver } = await import('../ai/nativeMedia/nativeMediaDisplay');
  const directory = await createNativeMediaDisplayResolver(aggregate.project).directory(rootRef);
  if (keyOf(joinPath(directory, file)) !== keyOf(joinPath(root, relative))) throw new Error('原项目素材子根已变化');
  return directory;
}

async function lookup(input: OriginalRequest, source: string | Proof): Promise<Lookup> {
  const taskId = crypto.randomUUID();
  const cancel = () => { void invoke('cancel_file_transfer', { taskId }).catch(() => {}); };
  const extension = /\.([^.\\/]+)$/.exec(input.fileName)?.[1] ?? '';
  input.signal?.throwIfAborted();
  input.signal?.addEventListener('abort', cancel, { once: true });
  try {
    const result = await invoke<Lookup>('copy_file_streamed', {
      taskId, sourcePath: { lookup: source, extension, global: input.scope === 'global' }, destinationPath: input.root,
    });
    input.signal?.throwIfAborted();
    if (!result || !Number.isSafeInteger(result.bytes) || result.bytes < 0 || !/^[a-f0-9]{64}$/.test(result.sha256)
      || result.relative !== null && (typeof result.relative !== 'string' || !ordinaryOriginalPath(result.relative, input.scope === 'global'))
      || typeof source !== 'string' && (result.bytes !== source.bytes || result.sha256 !== source.sha256)) {
      throw new Error('无法核验素材原件');
    }
    return result;
  } finally { input.signal?.removeEventListener('abort', cancel); }
}

async function assertReusable(input: OriginalRequest, match: Lookup, path: string): Promise<void> {
  if (!canReuseProjectFile(path, input.staging)) throw new Error('素材正在导入，请稍后重试');
  if (!(await retiredMediaPaths()).has(keyOf(path))) return;
  // Allocation reserves both former and current aliases of a placed image.
  // Only the registered project and matching proof can reuse the live alias.
  const owner = input.scope === 'project' && input.projectId && getNativeProjectOwner(input.projectId);
  if (owner) {
    const rows = (await listNamedImagePlacements(owner)).filter(row =>
      row.paths.includes(match.relative!) && row.bytes === match.bytes && row.sha256 === match.sha256);
    if (rows.length === 1) {
      const { readNativeProject } = await import('../indexedDb/nativeProjectRepository');
      const project = await readNativeProject(owner);
      if (project && project.project.storageRootRef === rows[0].rootRef) {
        const { createNativeMediaDisplayResolver } = await import('../ai/nativeMedia/nativeMediaDisplay');
        const current = await createNativeMediaDisplayResolver(project.project).rootImage(rows[0].rootRef, {
          relativePath: match.relative!, bytes: match.bytes, sha256: match.sha256, artifactId: rows[0].artifactId,
        });
        if (keyOf(current.filePath) === keyOf(path)) return;
      }
    }
  }
  throw new Error('素材路径已迁移，请刷新后重试');
}

/** Import only. The caller owns staging for newly created files, never for reused paths. */
export async function withManagedOriginal(input: OriginalRequest, publish: (proof: Proof) => Promise<string>) {
  const check = async () => { input.signal?.throwIfAborted(); await input.assertCurrent?.(); };
  await check();
  const source = typeof input.source === 'string' ? input.source :
    { bytes: input.source.byteLength, sha256: await sha256BytesHex(input.source) };
  return withOriginalRootLock(input.root, async () => {
    await check();
    const match = await lookup(input, source);
    await check();
    if (match.relative !== null) {
      const path = joinPath(input.root, match.relative);
      await assertReusable(input, match, path);
      await check();
      return { path, reused: true };
    }
    const proof = { bytes: match.bytes, sha256: match.sha256 };
    const path = await publish(proof);
    await check();
    return { path, reused: false };
  });
}
