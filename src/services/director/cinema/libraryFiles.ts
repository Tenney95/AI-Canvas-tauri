/** Project-owned, content-addressed assets. Only verified file identities enter shared project state. */
import { useAppStore } from '../../../store/useAppStore';
import { seriesOwnerId } from '../../../store/store.utils';
import type { CinemaActor } from '../../../types/directorCinema';
import { MODEL_LIMITS, modelFile, modelLabel, modelPath, type CinemaModelVersion } from '../../../types/cinemaLibrary';
import { readVerifiedProjectFile, sha256Hex, writeImmutableProjectFile, type ProjectFileReference } from '../../fs/projectFiles';
import { withDirectorShot } from '../directorShotService';
import { appendModelVersion, libraryVersion, readLibraryShape } from './library';
import { cinemaParts } from './schema';

type Format = CinemaModelVersion['kind'] | 'sculta';
const transactions = new Set<string>();

export function loadModelBytes(projectId: string, file: ProjectFileReference, kind: Format) {
  return readVerifiedProjectFile({ projectId, reference: modelFile(file, kind), maxBytes: MODEL_LIMITS[kind] });
}

export async function loadModelShape(projectId: string, version: CinemaModelVersion) {
  const bytes = await loadModelBytes(projectId, version.file, 'shape');
  return readLibraryShape(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

async function describeFile(data: Uint8Array, kind: Format) {
  if (data.length === 0 || data.length > MODEL_LIMITS[kind]) throw new Error('三维模型文件为空或超过大小上限');
  const sha256 = await sha256Hex(data);
  const reference = modelFile({ relativePath: modelPath(kind, sha256), sha256, bytes: data.length }, kind);
  return { data, reference, maxBytes: MODEL_LIMITS[kind] };
}

export async function stageLibraryGlb(projectId: string, data: Uint8Array, signal: AbortSignal, assertCurrent: () => void) {
  const { decodeLibraryMesh } = await import('./libraryMesh');
  const mesh = await decodeLibraryMesh(data, signal, 'viewer').catch((cause: unknown) => {
    signal.throwIfAborted();
    throw new InvalidModelResult('建模结果与当前 GLB 规范不兼容', { cause });
  });
  const { triangles } = mesh.stats;
  mesh.dispose();
  assertCurrent();
  const file = await describeFile(data, 'glb');
  await writeImmutableProjectFile({ projectId, ...file, assertCurrent });
  return { candidate: file.reference, triangles };
}

export class InvalidModelResult extends Error {}

export type CinemaImport =
  | { kind: 'shape'; actor: CinemaActor }
  | { kind: 'glb'; file: File; source?: File };

async function prepare(input: CinemaImport, signal: AbortSignal) {
  signal.throwIfAborted();
  if (input.kind === 'shape') {
    if (input.actor.model?.kind === 'glb') throw new Error('请选择可编辑造型入库');
    const data = new TextEncoder().encode(JSON.stringify({ version: 1, parts: cinemaParts(input.actor.parts) }));
    return { mesh: await describeFile(data, 'shape') };
  }
  const { file, source } = input;
  if (!/\.glb$/i.test(file.name) || !file.size || file.size > MODEL_LIMITS.glb) {
    throw new Error('请选择不超过 64 MB 的 GLB 文件');
  }
  if (source && (!/\.sculta$/i.test(source.name) || !source.size || source.size > MODEL_LIMITS.sculta)) {
    throw new Error('请选择不超过 2 MB 的 Sculta 源文件');
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const { decodeLibraryMesh } = await import('./libraryMesh');
  (await decodeLibraryMesh(bytes, signal, 'viewer')).dispose();
  const mesh = await describeFile(bytes, 'glb');
  if (!source) return { mesh };
  // .sculta is a source attachment. It never enters an interpreter or a Blender job.
  const raw = new Uint8Array(await source.arrayBuffer());
  const text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  if (!text.trim() || text.includes('\0')) throw new Error('Sculta 源文件无效');
  return { mesh, source: await describeFile(raw, 'sculta') };
}

export function importCinemaModel(nodeId: string, input: CinemaImport, name: string,
  targetId?: string, signal?: AbortSignal) {
  return withDirectorShot('ai-cinema', nodeId, signal,
    (context) => importProjectModel(context, input, name, targetId));
}

/** Project imports share the same file validation, per-owner lock and rollback as shot imports. */
export async function importProjectModel(
  context: { projectId: string; signal: AbortSignal; assertFresh?: () => void },
  input: CinemaImport, name: string, targetId?: string,
) {
  const title = modelLabel(name);
  const { projectId, signal, assertFresh } = context;
  const state = useAppStore.getState();
  const owner = seriesOwnerId(state.projects, projectId);
  if (transactions.has(owner)) throw new Error('正在保存三维资产，请稍后重试');
  const original = state.dramaAssets.cinemaModels;
  const assertCurrent = () => {
    signal.throwIfAborted();
    assertFresh?.();
    const live = useAppStore.getState();
    if (live.currentProjectId !== projectId || live.projectLoadStatus !== 'ready' || live.dramaAssets.cinemaModels !== original
      || seriesOwnerId(live.projects, projectId) !== owner) {
      throw new DOMException('项目资产已变化，请重试', 'AbortError');
    }
  };
  assertCurrent();
  transactions.add(owner);
  try {
    const { mesh, source } = await prepare(input, signal);
    assertCurrent();
    const result = appendModelVersion(original ?? [], title, {
      file: mesh.reference, kind: input.kind, addedAt: Date.now(), ...(source && { source: source.reference }),
    }, targetId);
    // A repeated import can also repair a missing file without allocating a new revision.
    mesh.reference = result.version.file;
    await writeImmutableProjectFile({ projectId, ...mesh, assertCurrent });
    if (source) await writeImmutableProjectFile({ projectId, ...source,
      reference: result.version.source ?? source.reference, assertCurrent });
    assertCurrent();
    if (!result.duplicate) {
      const { setDramaAssets, dramaAssets } = useAppStore.getState();
      setDramaAssets({ ...dramaAssets, cinemaModels: result.models });
      try {
        if (await useAppStore.getState().saveCurrentProjectSilent() !== projectId) throw new Error('保存失败');
      } catch (cause) {
        const live = useAppStore.getState();
        if (live.currentProjectId === projectId && live.dramaAssets.cinemaModels === result.models) {
          const rollback = { ...live.dramaAssets };
          if (original) rollback.cinemaModels = original;
          else delete rollback.cinemaModels;
          live.setDramaAssets(rollback);
        }
        throw new Error('三维资产保存失败，原版本已保留', { cause });
      }
    }
    return result;
  } finally {
    transactions.delete(owner);
  }
}

/** Resolve within the actively opened project. The immutable file contents remain guarded across awaits. */
export async function readShotModel(actor: CinemaActor, signal: AbortSignal) {
  const binding = actor.model!;
  const state = useAppStore.getState();
  const projectId = state.currentProjectId;
  if (!projectId) throw new Error('请先打开项目');
  const { version } = libraryVersion(state.dramaAssets.cinemaModels ?? [], binding);
  const bytes = await loadModelBytes(projectId, version.file, version.kind);
  signal.throwIfAborted();
  const live = useAppStore.getState();
  if (live.currentProjectId !== projectId || live.projectLoadStatus !== 'ready') {
    throw new DOMException('项目已切换', 'AbortError');
  }
  libraryVersion(live.dramaAssets.cinemaModels ?? [], binding);
  if (binding.kind === 'shape') {
    const parts = readLibraryShape(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (JSON.stringify(parts) !== JSON.stringify(actor.parts)) throw new Error('镜头造型与入库版本不一致');
    return null;
  }
  return bytes;
}
