/**
 * fs/trash — 文件/目录删除域
 * 系统回收站、项目级 .trash 暂存（支持撤销）、项目数据目录删除、节点文件删除。
 */
import { mkdir, exists, rename, lstat } from '@tauri-apps/plugin-fs';
import { invoke } from '@tauri-apps/api/core';
import type { AppState } from '../../store/useAppStore';
import type { BaseNodeData } from '../../types';
import { isNativeNamedImagePath, isNativeNamedVideoPath, readNativeRootMediaProof } from '../ai/nativeMedia/nativeMediaContentPath';
import { localMediaUrlToPath } from '../../utils/mediaUrl';
import { isChatImageFileName } from '../../utils/chatImageReference';
import {
  normalizeDirectorResultManifestReference,
  normalizeDirectorSceneReference,
} from '../director/directorSceneSchema';
import { isTauriEnv, joinPath, notifyProjectDiskChanged, getProjectDataDir, getNativeProjectOwner, isSharedProjectDataDir, sanitizeFolderName } from './core';
import {
  forgetUndoTrashEntry, isPathInsideDir, isUndoTrashMoveActive, readUndoTrashEntries,
  relativeUndoTrashPath, stageUndoTrashMove, storageCleanupDirectory, trashPathKey, usesTrashPath, type UndoTrashEntry,
  prepareNativeMediaTrashIntent, readNativeMediaTrashIntent, type NativeMediaTrashIntent,
} from './undoTrashJournal';

export { isPathInsideDir } from './undoTrashJournal';

// Unix 的隐藏目录不在通用文件插件的访问范围内。原生命令按项目归属和回收凭据解析相对路径。
const unixProjectRoot = /^\/(?!\/)/;
async function stagedMediaExists(root: string, intent: NativeMediaTrashIntent): Promise<boolean> {
  if (!unixProjectRoot.test(root)) return exists(joinPath(root, '.trash', intent.stagedName));
  const found = await invoke<boolean>('relocate_native_named_image', {
    projectId: intent.projectId, action: 'inspect-trash', source: `.trash/${intent.stagedName}`,
    target: intent.originalRelativePath, bytes: intent.bytes, sha256: intent.sha256,
  });
  if (typeof found !== 'boolean') throw new Error('回收区生成文件状态无法确认');
  return found;
}

// 引用核验开始后，自动保存推进版本会使同一次回收失效。按画布会话计数，
// 让后来的编辑仍可使核验失效，也不妨碍切换后的新画布保存。
type TrashContext = AppState['projectExecutionContext'];
const activeMediaTrash = new WeakMap<NonNullable<TrashContext>, number>();

export function hasPendingNodeTrash(context: TrashContext): boolean {
  return !!context && activeMediaTrash.has(context);
}

async function trackNodeTrash<T>(context: TrashContext, work: () => Promise<T>): Promise<T> {
  if (context?.kind !== 'canvas') return work();
  activeMediaTrash.set(context, (activeMediaTrash.get(context) ?? 0) + 1);
  try {
    return await work();
  } finally {
    const remaining = (activeMediaTrash.get(context) ?? 1) - 1;
    if (remaining) activeMediaTrash.set(context, remaining);
    else activeMediaTrash.delete(context);
  }
}

/** Named generated media use a digest-bound journal and never fall back to copying. */
export type GeneratedMediaRetentionReason = 'ownership' | 'reference' | 'indexed' | 'verification';
export function stageDeletedNativeGeneratedMedia(get: () => AppState, node: { id: string; data: BaseNodeData },
  isCurrent: () => boolean, onRetained?: (reason: GeneratedMediaRetentionReason) => void): Promise<boolean> {
  let invokedMove = false;
  return trackNodeTrash(get().projectExecutionContext, () =>
    tryStageDeletedNativeGeneratedMedia(get, node, isCurrent, () => { invokedMove = true; }, onRetained)).catch((error) => {
    if (invokedMove) throw error;
    onRetained?.('verification');
    return false;
  });
}

async function tryStageDeletedNativeGeneratedMedia(get: () => AppState, node: { id: string; data: BaseNodeData },
  isCurrent: () => boolean, markMoveInvoked: () => void, onRetained?: (reason: GeneratedMediaRetentionReason) => void): Promise<boolean> {
  const context = get().projectExecutionContext;
  const current = get();
  const { data } = node;
  const video = data.type === 'ai-video';
  const proof = readNativeRootMediaProof(video ? data.nativeRootVideo : data.nativeRootImage), artifact = data.artifactId;
  const original = data.relativePath;
  if (!isTauriEnv() || context?.kind !== 'canvas' || !proof || typeof artifact !== 'string'
    || !artifact.startsWith('native-media-') || typeof original !== 'string'
    || (video ? !isNativeNamedVideoPath(original) || data.role === 'source' || !!data.nativeRootImage
      : data.type !== 'ai-image' || !isNativeNamedImagePath(original))
    || data.status !== 'success' || !isCurrent()) return false;
  if (data.assetId) { onRetained?.('indexed'); return false; }
  if (getNativeProjectOwner(context.canvasId) !== context.projectId) return false;
  const sharedDirectory = isSharedProjectDataDir(context.canvasId);
  const root = await getProjectDataDir(context.canvasId);
  if (!root || !(unixProjectRoot.test(root) || /^(?:[a-z]:[/\\]|\\\\)/i.test(root))) return false;
  const { readNativeProjectCapture } = await import('../indexedDb/nativeProjectRepository');
  const { withNativeImageMoveFence } = await import('../indexedDb/nativeProject/projectRepository');
  const { withLiveNamedImageMoveFence } = await import('../../store/useAppStore');
  const { saveNamedImageMoveProjection } = await import('../../store/store.projects');
  const { createNativeNodeTrashGuard } = await import('./nativeNodeTrash');
  const { collectNativeStorageReferences } = await import('./nativeStorageReferences');
  const { listNamedImagePlacements, prepareNamedImagePlacement } = await import('../indexedDb/mediaRelocations');
  const { getAllAssetIndexes } = await import('../indexedDbService');
  const { isNodeMediaCopySource } = await import('../nodeMediaCopy');
  const capture = await readNativeProjectCapture(context.projectId);
  const canvas = capture?.aggregate.canvases.find((row) => row.id === context.canvasId);
  const rootRef = capture?.aggregate.project.storageRootRef;
  if (!capture || !canvas || !rootRef || canvas.storageRootRef !== rootRef || data.storageRootRef !== rootRef
    || capture.aggregate.project.kind !== 'standalone' || capture.aggregate.canvases.length !== 1
    || capture.aggregate.episodes.length !== 0 || capture.aggregate.project.storageBindings.length !== 1) return false;
  const placement = (await listNamedImagePlacements(context.projectId)).find((row) => row.artifactId === artifact);
  if (placement && (placement.paths.length !== 1 || placement.paths[0] !== original || placement.indexedAssetId)) return false;
  const path = joinPath(root, original), prior = await readNativeMediaTrashIntent(context.projectId, artifact);
  const intent: NativeMediaTrashIntent = { projectId: context.projectId, canvasId: context.canvasId, nodeId: node.id,
    rootRef, artifactId: artifact, originalRelativePath: original, ...proof,
    stagedName: prior?.stagedName ?? `native-${video ? 'video' : 'image'}-${crypto.randomUUID()}.${original.split('.').at(-1)!.toLowerCase()}` };
  if (prior && (prior.rootRef !== rootRef || prior.canvasId !== context.canvasId || prior.nodeId !== node.id
    || prior.originalRelativePath !== original || prior.sha256 !== proof.sha256 || prior.bytes !== proof.bytes)) return false;
  const roots = new Map([[rootRef, root]]);
  const owns = (other: { id: string; data: BaseNodeData }) => {
    const otherProof = video ? other.data.nativeRootVideo : other.data.nativeRootImage;
    return other.id === node.id && other.data.artifactId === artifact && other.data.relativePath === original
      && otherProof?.sha256 === proof.sha256 && otherProof?.bytes === proof.bytes;
  };
  const fresh = () => isCurrent() && get().nodes === current.nodes && get().history === current.history
    && get().messages === current.messages && get().projectExecutionContext === context && !isNodeMediaCopySource(path);
  const localReferences = [current.nodes, current.messages, current.history.map((entry) => entry.nodes.filter((other) => !owns(other)))];
  if (JSON.stringify(localReferences).includes('@asset{') || usesTrashPath(path, collectNativeStorageReferences(localReferences, roots, rootRef))) {
    onRetained?.('reference'); return false;
  }
  const guard = await createNativeNodeTrashGuard(context.canvasId, [node.id], intent).catch((error: unknown) => {
    if (error instanceof Error && error.message === '未登记生成时归属；保留原图片') return undefined;
    throw error;
  });
  if (!guard) { onRetained?.('ownership'); return false; }
  const witness = guard.generatedOwnership;
  // The directory classifier conservatively protects all native canvases. An
  // exception requires the original persisted delivery records and a complete
  // standalone reference scan. The node's current path alone is never enough.
  const privateStandaloneWitness = !!witness && witness.ownerProjectId === context.projectId
    && witness.canvasId === context.canvasId && witness.nodeId === node.id && witness.rootRef === rootRef
    && `native-media-${witness.operationId}` === artifact && witness.relativePath === original
    && witness.bytes === proof.bytes && witness.sha256 === proof.sha256;
  if (sharedDirectory && !privateStandaloneWitness) { onRetained?.('ownership'); return false; }
  if (!privateStandaloneWitness) { onRetained?.('ownership'); return false; }
  const hasIndexedFile = async () => (await getAllAssetIndexes())
    .some((entry) => typeof entry.path === 'string' && trashPathKey(entry.path) === trashPathKey(path));
  if (!fresh() || usesTrashPath(path, guard.references)) { onRetained?.('reference'); return false; }
  if (await hasIndexedFile()) { onRetained?.('indexed'); return false; }
  return await withLiveNamedImageMoveFence(get, context.projectId, async (publish) => {
    if (!fresh()) return false;
    return await withNativeImageMoveFence(context.projectId, context.canvasId, capture.changeRevision, async (permit) => {
      const stagedRelative = `.trash/${intent.stagedName}`;
      try {
        if (!fresh() || !await guard.isCurrent(permit.nonce) || await hasIndexedFile()) return false;
        if (!prior) await prepareNativeMediaTrashIntent(intent);
        // Only images support subsequent group moves. Videos stay at their original root name.
        if (!video) await prepareNamedImagePlacement({ projectId: context.projectId, rootRef, ownerNodeId: node.id, artifactId: artifact, ...proof }, original, original);
        if (unixProjectRoot.test(root)) {
          await invoke('relocate_native_named_image', { projectId: context.projectId, action: 'prepare-trash', nonce: permit.nonce,
            source: original, target: stagedRelative, ...proof });
        } else await mkdir(joinPath(root, '.trash'), { recursive: true });
        if (!fresh() || !await guard.isCurrent(permit.nonce)) return false;
        // The node's removal becomes durable before moving its only file. If this save fails, bytes stay in place.
        await saveNamedImageMoveProjection(get, permit, current.nodes, () => { if (!fresh()) throw new Error('生成文件回收归属已变化'); });
      } catch {
        // No native move was started. Finish this lease normally so a rejected
        // pre-move check cannot leave autosave blocked by an uncertain marker.
        onRetained?.('verification');
        return false;
      }
      if (!fresh()) return false;
      try {
        markMoveInvoked();
        await invoke('relocate_native_named_image', { projectId: context.projectId, action: 'trash', nonce: permit.nonce,
          source: original, target: stagedRelative, ...proof });
      } catch (error) {
        const [hasOriginal, hasStaged] = await Promise.all([exists(path), stagedMediaExists(root, intent)]);
        if (hasOriginal && !hasStaged) return false;
        if (hasOriginal || !hasStaged) throw error;
        // Lost reply after the atomic rename: re-prove those same bytes without moving again.
        await invoke('relocate_native_named_image', { projectId: context.projectId, action: 'verify-trash', nonce: permit.nonce,
          source: stagedRelative, target: original, ...proof });
      }
      publish(() => notifyProjectDiskChanged());
      return true;
    });
  }) ?? false;
}

export async function nativeGeneratedMediaTrashState(projectId: string, rootRef: string, root: string, artifact: string,
  relativePath: string, proof: { sha256: string; bytes: number }): Promise<NativeMediaTrashIntent | undefined> {
  const row = await readNativeMediaTrashIntent(projectId, artifact);
  if (!row || row.rootRef !== rootRef || row.originalRelativePath !== relativePath || row.bytes !== proof.bytes || row.sha256 !== proof.sha256) return;
  if (!await stagedMediaExists(root, row)) return;
  if (unixProjectRoot.test(root)) return row;
  const info = await lstat(joinPath(root, '.trash', row.stagedName));
  if (!info.isFile || info.isSymlink || info.size !== proof.bytes) throw new Error('回收区生成文件已变化');
  return row;
}

export function restoreNativeGeneratedMediaFromTrash(get: () => AppState, artifact: string,
  isCurrent: () => boolean, expectedRelativePath?: string): Promise<boolean> {
  return trackNodeTrash(get().projectExecutionContext, () => tryRestoreNativeGeneratedMediaFromTrash(get, artifact, isCurrent, expectedRelativePath));
}

async function tryRestoreNativeGeneratedMediaFromTrash(get: () => AppState, artifact: string,
  isCurrent: () => boolean, expectedRelativePath?: string): Promise<boolean> {
  if (!isTauriEnv()) return false;
  const context = get().projectExecutionContext;
  if (context?.kind !== 'canvas') return false;
  const { readNativeProjectCapture } = await import('../indexedDb/nativeProjectRepository');
  const { withNativeImageMoveFence } = await import('../indexedDb/nativeProject/projectRepository');
  const { withLiveNamedImageMoveFence } = await import('../../store/useAppStore');
  const [root, capture, intent] = await Promise.all([getProjectDataDir(context.canvasId), readNativeProjectCapture(context.projectId),
    readNativeMediaTrashIntent(context.projectId, artifact)]);
  if (!root || !capture || !intent || !isCurrent() || intent.canvasId !== context.canvasId
    || capture.aggregate.project.storageRootRef !== intent.rootRef) return false;
  const staged = await nativeGeneratedMediaTrashState(context.projectId, intent.rootRef, root, artifact, intent.originalRelativePath, intent);
  const original = joinPath(root, intent.originalRelativePath);
  const { inspectFiles } = await import('../ai/nativeMedia/nativeMediaDisplay');
  const originalVerified = async () => {
    const files = await inspectFiles(root, [intent.originalRelativePath]);
    return files.length === 1 && files[0].path === intent.originalRelativePath && files[0].bytes === intent.bytes && files[0].sha256 === intent.sha256;
  };
  // 上次还原的回收记录会留给重做。此后原件可能已搬入分组，
  // 再次撤销只能接受本次历史节点对应的、经搬移记录证明的唯一文件。
  if (expectedRelativePath !== undefined && expectedRelativePath !== intent.originalRelativePath) {
    const { listNamedImagePlacements } = await import('../indexedDb/mediaRelocations');
    const placement = (await listNamedImagePlacements(context.projectId)).find((row) => row.artifactId === artifact);
    if (!staged && placement && placement.rootRef === intent.rootRef && placement.ownerNodeId === intent.nodeId
      && placement.bytes === intent.bytes && placement.sha256 === intent.sha256
      && placement.paths.includes(intent.originalRelativePath) && placement.paths.includes(expectedRelativePath)) {
      const matches = (await inspectFiles(root, placement.paths)).filter((row) =>
        placement.paths.includes(row.path) && row.bytes === intent.bytes && row.sha256 === intent.sha256);
      if (matches.length === 1 && matches[0].path === expectedRelativePath) return false;
    }
    throw new Error('无法确认生成产物的原始文件');
  }
  if (!staged) {
    if (await originalVerified()) return false;
    throw new Error('无法确认生成产物的原始文件');
  }
  if (await exists(original)) throw new Error('生成文件原位置已被占用，未覆盖原文件');
  const result = await withLiveNamedImageMoveFence(get, context.projectId, async (publish) =>
    withNativeImageMoveFence(context.projectId, context.canvasId, capture.changeRevision, async (permit) => {
      if (!isCurrent() || get().projectExecutionContext !== context) throw new Error('生成文件所属画布已变化');
      try {
        await invoke('relocate_native_named_image', { projectId: context.projectId, action: 'restore', nonce: permit.nonce,
          source: `.trash/${staged.stagedName}`, target: staged.originalRelativePath, bytes: staged.bytes, sha256: staged.sha256 });
      } catch (error) {
        if (await stagedMediaExists(root, staged)) {
          // A rejected move may leave a competing file at the original name.
          // Verify the staged bytes still survive and close the lease, without replacing either file.
          await invoke('relocate_native_named_image', { projectId: context.projectId, action: 'verify-trash', nonce: permit.nonce,
            source: `.trash/${staged.stagedName}`, target: staged.originalRelativePath, bytes: staged.bytes, sha256: staged.sha256 });
          return false;
        }
        if (!await originalVerified()) throw error;
      }
      publish(() => notifyProjectDiskChanged());
      return true;
    }));
  if (!result) throw new Error('生成文件正在移动，请稍后重试');
  return true;
}

/** Explicit history deletion: fail visibly, accept only regular files owned by this project. */
export async function recycleHistoryFile(projectId: string, filePath: string, assertCurrent: (fileExists: boolean) => void): Promise<void> {
  if (!isTauriEnv()) throw new Error('删除本地文件需要桌面环境');
  const root = await getProjectDataDir(projectId);
  const segments = filePath.replace(/\\/g, '/').split('/');
  if (!root || !isPathInsideDir(filePath, root) || segments.some((part) => part === '..' || part === '.')) {
    throw new Error('不能从生成历史删除项目目录以外的文件');
  }
  if (!await exists(filePath)) { assertCurrent(false); return; }
  const info = await lstat(filePath);
  if (!info.isFile || info.isSymlink) throw new Error('历史记录未指向普通文件');
  assertCurrent(true);
  try { await invoke('move_to_trash', { path: filePath }); }
  catch { throw new Error('文件移入回收站失败，请重试'); }
  notifyProjectDiskChanged();
}

interface NodeFileReferences {
  filePath?: unknown;
  videoReferences?: unknown;
  directorCaptureFilePaths?: unknown;
  directorScene?: unknown;
  directorResultManifest?: unknown;
  storyboardOverrides?: unknown;
  shotlistRows?: unknown;
  outpaintInput?: unknown;
}

const DIRECTOR_SCENE_REFERENCE_PREFIX = 'director-scene:';

function stringPath(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function collectDirectorSceneIds(nodeData: NodeFileReferences): string[] {
  const sceneIds = new Set<string>();
  try {
    sceneIds.add(normalizeDirectorSceneReference(nodeData.directorScene).sceneId);
  } catch {
    // 兼容轻量导演台与旧节点；无合法 Scene 引用时只处理普通文件路径。
  }
  try {
    sceneIds.add(normalizeDirectorResultManifestReference(nodeData.directorResultManifest).sceneId);
  } catch {
    // 同上。损坏或不完整引用不得扩大删除范围。
  }
  // 同一节点声明两个不同 sceneId 时视为数据冲突，失败关闭目录回收。
  return sceneIds.size <= 1 ? [...sceneIds] : [];
}

function directorSceneReferenceKey(sceneId: string): string {
  return `${DIRECTOR_SCENE_REFERENCE_PREFIX}${sceneId}`;
}

/**
 * 收集节点仍在使用的文件/Director Scene 引用键。
 * Scene 使用逻辑键而非绝对路径，避免共享判断依赖异步项目目录解析。
 */
export function collectNodeFileReferences(nodeData: NodeFileReferences): Set<string> {
  const references = collectNodeOwnedReferences(nodeData);
  // 手选帧可以来自别的节点或素材库。它们保护原件，但不随视频节点回收。
  if (Array.isArray(nodeData.videoReferences)) {
    for (const item of nodeData.videoReferences) {
      if (!item || typeof item !== 'object') continue;
      for (const value of [item.url, item.previewUrl]) {
        if (typeof value !== 'string') continue;
        const path = localMediaUrlToPath(value) ?? (/^(?:[a-z]:[/\\]|[/\\])/i.test(value) ? value : undefined);
        if (path) references.add(path);
      }
    }
  }
  return references;
}

function collectNodeOwnedReferences(nodeData: NodeFileReferences): Set<string> {
  const references = new Set<string>();
  const filePath = stringPath(nodeData.filePath);
  if (filePath) references.add(filePath);
  if (nodeData.outpaintInput && typeof nodeData.outpaintInput === 'object' && !Array.isArray(nodeData.outpaintInput)) {
    const input = nodeData.outpaintInput as { filePath?: unknown; url?: unknown };
    const path = stringPath(input.filePath) ?? localMediaUrlToPath(typeof input.url === 'string' ? input.url : undefined);
    if (path) references.add(path);
  }
  if (Array.isArray(nodeData.directorCaptureFilePaths)) {
    nodeData.directorCaptureFilePaths.forEach((value) => {
      const path = stringPath(value);
      if (path) references.add(path);
    });
  }
  if (Array.isArray(nodeData.storyboardOverrides)) {
    nodeData.storyboardOverrides.forEach((value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return;
      const path = stringPath((value as { filePath?: unknown }).filePath);
      if (path) references.add(path);
    });
  }
  if (Array.isArray(nodeData.shotlistRows)) {
    nodeData.shotlistRows.forEach((row) => {
      if (!row || typeof row !== 'object' || Array.isArray(row)) return;
      for (const binding of [row.frame, row.video]) {
        if (!binding || typeof binding !== 'object' || Array.isArray(binding)) continue;
        const path = stringPath(binding.filePath) ?? localMediaUrlToPath(binding.url);
        if (path) references.add(path);
      }
    });
  }
  collectDirectorSceneIds(nodeData).forEach((sceneId) => {
    references.add(directorSceneReferenceKey(sceneId));
  });
  return references;
}

/**
 * 将节点引用解析成真正需要暂存/恢复的路径。
 * Blender Scene bundle 按目录处理，目录内的截图、视频与 .blend 不再逐文件重复移动。
 */
export async function resolveNodeUndoTrashPaths(
  nodeData: NodeFileReferences,
  projectId?: string | null,
  keepReferences?: ReadonlySet<string>,
): Promise<string[]> {
  const directPaths = [...collectNodeOwnedReferences(nodeData)]
    .filter((reference) => !reference.startsWith(DIRECTOR_SCENE_REFERENCE_PREFIX));

  // 未提供项目时保持旧兼容行为，但不扩大到 Director capture 数组或目录。
  if (projectId === undefined) {
    const filePath = stringPath(nodeData.filePath);
    return filePath && !keepReferences?.has(filePath) ? [filePath] : [];
  }
  // 新结构共用作品根，但文件可按全作品引用判断独占；旧剧集保持原保护行为。
  if (!projectId || !getNativeProjectOwner(projectId) && isSharedProjectDataDir(projectId)) return [];

  const projectRoot = await getProjectDataDir(projectId).catch(() => null);
  if (!projectRoot) return [];

  const sceneDirs = collectDirectorSceneIds(nodeData).map((sceneId) => ({
    sceneId,
    path: joinPath(projectRoot, 'director', 'scenes', sceneId),
  }));
  const paths = new Set<string>();

  for (const sceneDir of sceneDirs) {
    const shared = keepReferences?.has(directorSceneReferenceKey(sceneDir.sceneId))
      || [...(keepReferences ?? [])].some((reference) => (
        !reference.startsWith(DIRECTOR_SCENE_REFERENCE_PREFIX)
        && isPathInsideDir(reference, sceneDir.path)
      ));
    if (!shared && isPathInsideDir(sceneDir.path, projectRoot)) paths.add(sceneDir.path);
  }

  for (const filePath of directPaths) {
    if (keepReferences && usesTrashPath(filePath, keepReferences)) continue;
    // Scene bundle 始终作为一个不可变整体保留或回收，不能只抽走其中某个 artifact。
    if (sceneDirs.some((sceneDir) => isPathInsideDir(filePath, sceneDir.path))) continue;
    if (isPathInsideDir(filePath, projectRoot)) paths.add(filePath);
    else console.warn('[fileService] 跳过删除非本项目文件:', filePath);
  }

  return [...paths];
}

/** 将文件或目录移入系统回收站；显式删除使用 throwOnError，避免失败被当作成功。 */
export async function moveToTrash(filePath: string, options?: { throwOnError?: boolean; nativeProjectId?: string }): Promise<void> {
  const strict = options?.throwOnError || options?.nativeProjectId !== undefined;
  if (!isTauriEnv()) {
    if (strict) throw new Error('系统回收站仅在桌面应用中可用');
    return;
  }
  try {
    await invoke('move_to_trash', { path: filePath, ...(options?.nativeProjectId !== undefined ? { nativeProjectId: options.nativeProjectId } : {}) });
    if (strict) notifyProjectDiskChanged();
    else console.log('[fileService] Moved to trash:', filePath);
  } catch (err) {
    if (strict) throw err;
    console.warn('[fileService] Failed to move to trash:', filePath, err);
  }
}

// ============================================
// Undo-trash staging
// ============================================

/** 进行中的节点文件删除，撤销前要等它们结束 */
const pendingNodeFileDeletions = new Set<Promise<void>>();

/** Legacy callers without project context use the source parent as their staging root. */
function getFileParent(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  return normalized.slice(0, Math.max(0, normalized.lastIndexOf('/')));
}

async function assertTrashParentsSafe(path: string, root: string): Promise<void> {
  const normalizedRoot = root.replace(/\\/g, '/').replace(/\/+$/, '');
  const relative = relativeUndoTrashPath(path, normalizedRoot);
  if (!relative) throw new Error('回收路径不属于项目目录');
  if (await exists(root) && (await lstat(root)).isSymlink) throw new Error('回收根目录包含符号链接');
  const parts = relative.split('/').slice(0, -1);
  let parent = normalizedRoot;
  for (const part of parts) {
    parent = joinPath(parent, part);
    if (await exists(parent) && (await lstat(parent)).isSymlink) throw new Error('回收路径包含符号链接');
  }
}

async function prepareNativeNodeFile(args: { projectId: string; originalRelativePath: string }) {
  const prepared = await invoke<{ status: string; proof?: { stagedName: string; bytes: number; sha256: string } }>(
    'recycle_native_node_file', { ...args, request: { action: 'prepare' } });
  if (prepared?.status !== 'prepared' || !prepared.proof) throw new Error('附件暂存凭据无效');
  return prepared.proof;
}

// Unix 只把独占的普通附件交给原生命令，通用文件插件无需访问隐藏目录。
async function stageNativeNodeFile(filePath: string, root: string, projectId: string, canMove: () => Promise<boolean>): Promise<boolean> {
  const originalRelativePath = relativeUndoTrashPath(filePath, root);
  if (!originalRelativePath) return false;
  await assertTrashParentsSafe(filePath, root);
  if (!await exists(filePath)) return false;
  const args = { projectId, originalRelativePath };
  const { stagedName, bytes, sha256 } = await prepareNativeNodeFile(args);
  return stageUndoTrashMove(joinPath(root, '.trash'), originalRelativePath, stagedName, async () => {
    // 读取原件和提交日志都可能耗时，最后再核对一次画布、共享引用及在途复制。
    if (!await canMove()) return false;
    const reply = await invoke<{ status: string }>('recycle_native_node_file', {
      ...args, request: { action: 'stage', proof: { stagedName, bytes, sha256 } },
    });
    if (reply?.status !== 'staged') throw new Error('附件暂存结果未确认');
    return true;
  }, { projectId, bytes, sha256 });
}

/** Move a file to the project-level .trash staging directory (for undo support) */
export async function moveToUndoTrash(
  filePath: string, projectId?: string | null, canMove?: () => Promise<boolean>,
): Promise<void> {
  if (!isTauriEnv()) return;
  try {
    const owner = projectId && getNativeProjectOwner(projectId);
    const root = await projectUndoTrashRoot(projectId, filePath);
    if (!root) return;
    const moved = owner && unixProjectRoot.test(root)
      ? canMove && await stageNativeNodeFile(filePath, root, owner, canMove)
      : await stageProjectTrashPath(filePath, root, canMove);
    if (moved) notifyProjectDiskChanged();
  } catch {
    // 绝不退回系统回收站：那条路径撤销不回来，节点复活后就成了指向空文件的死节点。
    // 暂存失败时宁可把文件留在原地当孤儿文件，交给存储体检去回收。
    console.warn('[fileService] 回收暂存未确认，保留恢复记录');
  }
}

/** 原路径先入日志；后续操作只接收本次实际移动的条目，期间一直保留恢复锁。 */
export async function stageProjectTrashPath(filePath: string, root: string, canMove?: (entry: UndoTrashEntry) => Promise<boolean>): Promise<boolean> {
  return stageProjectFile(filePath, root, joinPath(root, '.trash'), canMove);
}

/** 永久清理使用现有权限可访问的普通目录，移动仍与原文件在同一项目根内。 */
export async function stageProjectCleanupPath(filePath: string, root: string, canMove: (entry: UndoTrashEntry) => Promise<boolean>,
  afterMove: (entry: UndoTrashEntry) => Promise<void>): Promise<boolean> {
  return stageProjectFile(filePath, root, storageCleanupDirectory(root), canMove, afterMove);
}

async function stageProjectFile(filePath: string, root: string, trashDir: string, canMove?: (entry: UndoTrashEntry) => Promise<boolean>,
  afterMove?: (entry: UndoTrashEntry) => Promise<void>): Promise<boolean> {
  if (!root || !isPathInsideDir(filePath, root)) return false;
  await assertTrashParentsSafe(filePath, root);
  if (isPathInsideDir(filePath, trashDir) || !await exists(filePath)) return false;
  if ((await lstat(filePath)).isSymlink) throw new Error('不能回收符号链接');
  await assertTrashParentsSafe(trashDir, root);
  if (await exists(trashDir) && (await lstat(trashDir)).isSymlink) throw new Error('回收目录无效');
  await mkdir(trashDir, { recursive: true });
  const fileName = filePath.split(/[/\\]/).pop() || 'file';
  const id = `${Date.now()}-${crypto.randomUUID()}`;
  const readableName = `${id}-${fileName}`;
  // 原名始终保存在日志中。长文件名使用短暂存名，兼容按字节限制文件名的平台。
  const stagedName = !afterMove && new TextEncoder().encode(readableName).length <= 255 ? readableName : id;
  const trashPath = joinPath(trashDir, stagedName);
  if (await exists(trashPath)) throw new Error('回收目标已存在');
  const relativePath = relativeUndoTrashPath(filePath, root);
  if (!relativePath) return false;
  return stageUndoTrashMove(trashDir, relativePath, stagedName, async (entry) => {
    if (canMove && !await canMove(entry)) return false;
    await assertTrashParentsSafe(filePath, root);
    await assertTrashParentsSafe(trashPath, root);
    if (await exists(trashPath)) throw new Error('回收目标已存在');
    await rename(filePath, trashPath);
    await afterMove?.(entry);
    return true;
  });
}

async function projectUndoTrashRoot(projectId: string | null | undefined, filePath: string): Promise<string | null> {
  if (projectId) return getProjectDataDir(projectId);
  return projectId === undefined ? getFileParent(filePath) : null;
}

/** 文件是否已不在原路径上（仅 Tauri 端有意义），用于撤销后确认媒体是否真的回来了 */
export async function isFileMissing(filePath: string): Promise<boolean> {
  if (!isTauriEnv()) return false;
  try {
    return !(await exists(filePath));
  } catch {
    return false;
  }
}

type UndoTrashRestoreResult = 'restored' | 'untracked' | 'occupied' | 'failed';

async function restoreUndoTrashEntry(entry: UndoTrashEntry, assertCurrent?: () => void): Promise<UndoTrashRestoreResult> {
  const { originalPath: filePath, stagedPath: trashPath, root } = entry;
  try {
    if (isUndoTrashMoveActive(entry)) return 'failed';
    if (entry.nativeFile) {
      const { projectId, bytes, sha256 } = entry.nativeFile;
      const currentRoot = await getProjectDataDir(projectId);
      const originalRelativePath = relativeUndoTrashPath(filePath, root);
      const stagedName = relativeUndoTrashPath(trashPath, joinPath(root, '.trash'));
      if (!currentRoot || trashPathKey(currentRoot) !== trashPathKey(root) || !originalRelativePath || !stagedName) return 'failed';
      assertCurrent?.();
      const reply = await invoke<{ status: string }>('recycle_native_node_file', {
        projectId, originalRelativePath, request: { action: 'restore', proof: { stagedName, bytes, sha256 } },
      });
      if (reply?.status === 'occupied') return 'occupied';
      if (reply?.status !== 'restored' && reply?.status !== 'untracked') return 'failed';
      // 移动前中断或还原后丢失回复，只有原位置仍是同一份内容才能结清记录。
      if (reply.status === 'untracked') {
        if (!await exists(filePath)) return 'failed';
        assertCurrent?.();
        const current = await prepareNativeNodeFile({ projectId, originalRelativePath });
        if (current.bytes !== bytes || current.sha256 !== sha256) return 'failed';
      }
      await forgetUndoTrashEntry(entry).catch(() => undefined);
      if (reply.status === 'restored') notifyProjectDiskChanged();
      return reply.status;
    }
    await assertTrashParentsSafe(filePath, root);
    await assertTrashParentsSafe(trashPath, root);
    const trashExists = await exists(trashPath);
    if (!trashExists) {
      await forgetUndoTrashEntry(entry);
      return 'untracked';
    }
    if (await exists(filePath)) return 'occupied';
    if ((await lstat(trashPath)).isSymlink) return 'failed';
    const parent = getFileParent(filePath);
    if (parent) await mkdir(parent, { recursive: true });
    if (await exists(filePath)) return 'occupied';
    assertCurrent?.();
    await rename(trashPath, filePath);
    await forgetUndoTrashEntry(entry).catch(() => undefined);
    notifyProjectDiskChanged();
    return 'restored';
  } catch {
    console.warn('[fileService] 节点暂存还原未完成，已保留原记录');
    return 'failed';
  }
}

/** Restore a staged file without relying on the current window's lifetime. */
export async function restoreFromUndoTrash(filePath: string, projectId?: string | null): Promise<boolean> {
  return await restoreUndoTrashForHistory(filePath, projectId) === 'restored';
}

export async function restoreUndoTrashForHistory(filePath: string, projectId?: string | null): Promise<UndoTrashRestoreResult> {
  if (!isTauriEnv()) return 'untracked';
  const key = trashPathKey(filePath);
  try {
    const root = await projectUndoTrashRoot(projectId, filePath);
    if (!root || !isPathInsideDir(filePath, root)) return 'untracked';
    const entries = await readProjectTrashEntries(root);
    for (const entry of entries.filter((item) => trashPathKey(item.originalPath) === key).sort(newestStagedFirst)) {
      if (entry.nativeFile && (!projectId || getNativeProjectOwner(projectId) !== entry.nativeFile.projectId)) return 'failed';
      const result = await restoreUndoTrashEntry(entry);
      if (result !== 'untracked') return result;
    }
    return 'untracked';
  } catch { return 'failed'; }
}

function newestStagedFirst(left: UndoTrashEntry, right: UndoTrashEntry): number {
  return right.stagedAt - left.stagedAt || right.id.localeCompare(left.id);
}

async function readProjectTrashEntries(root: string): Promise<UndoTrashEntry[]> {
  const entries = await Promise.all([readUndoTrashEntries(joinPath(root, '.trash')), readUndoTrashEntries(storageCleanupDirectory(root))]);
  return entries.flat();
}

/** 加载持久化画布时先恢复仍被其引用的原件，再解析素材索引和预览。 */
export async function recoverUndoTrashReferences(
  root: string,
  collectReferences: () => Promise<{ references: ReadonlySet<string>; groupNames: readonly string[] }>,
  assertCurrent?: () => void,
): Promise<void> {
  if (!isTauriEnv()) return;
  await waitForPendingNodeFileDeletions();
  const entries = await readProjectTrashEntries(root);
  if (!entries.length) return;
  assertCurrent?.();
  const { references, groupNames } = await collectReferences();
  const folders = new Set<string>();
  for (const name of groupNames) {
    const folder = sanitizeFolderName(name);
    if (folder && !folder.startsWith('.')) folders.add(trashPathKey(joinPath(root, folder)));
  }
  const referenced = entries.filter((entry) => folders.has(trashPathKey(entry.originalPath)) || usesTrashPath(entry.originalPath, references));
  // 先还原父目录，避免单文件还原时创建目录，导致整组原件无法复位。
  referenced.sort((a, b) => a.originalPath.length - b.originalPath.length || newestStagedFirst(a, b));
  for (const entry of referenced) {
    assertCurrent?.();
    await restoreUndoTrashEntry(entry, assertCurrent);
  }
}

/** 将目录移至回收站（Tauri 端），trash crate 本身支持直接移动整个目录 */
async function removeDirRecursive(dirPath: string): Promise<void> {
  if (!isTauriEnv()) return;
  await invoke('move_to_trash', { path: dirPath });
  console.log('[fileService] Moved dir to trash:', dirPath);
}

/** 删除项目的本地数据目录（Tauri 端），包括所有媒体文件 */
export async function deleteProjectDataDir(projectId: string, options: { throwOnError?: boolean } = {}): Promise<void> {
  if (!isTauriEnv()) {
    if (options.throwOnError) throw new Error('清理项目目录需要桌面应用');
    return;
  }
  const dirPath = await getProjectDataDir(projectId);
  if (!dirPath) {
    if (options.throwOnError) throw new Error('无法定位待清理的项目目录');
    return;
  }
  try {
    // 严格清理可重试；上次已移走或外部已清理的目录视为完成。
    if (options.throwOnError && !await exists(dirPath)) return;
    await removeDirRecursive(dirPath);
    console.log('[fileService] Deleted project data dir:', dirPath);
  } catch (err) {
    if (options.throwOnError) throw err;
    console.warn('[fileService] Failed to delete project data dir:', dirPath, err);
  }
}

/**
 * 节点文件是否属于指定项目。
 *
 * 跨项目复制粘贴会让副本的 filePath 仍指向源项目（详见 store.clipboard 的跨项目落地逻辑），
 * 这类路径一旦被当成「本项目的文件」删除，源项目的素材就会被搬进 .trash 并最终进系统废纸篓。
 * 因此删除前必须确认文件确实在本项目目录内。
 */
export async function isProjectOwnedFile(
  filePath: string,
  projectId: string | null,
): Promise<boolean> {
  if (!projectId) return false;
  const projectDir = await getProjectDataDir(projectId).catch(() => null);
  if (!projectDir) return false;
  return isPathInsideDir(filePath, projectDir);
}

/** 尝试删除节点关联的本地文件（如果有 filePath，移入 undo-trash 暂存，撤销时可还原）。
 *  keepPaths：仍被存活节点引用的 filePath 集合 —— 命中则跳过，避免复制节点删除时连累原节点文件。
 *  projectId：当前项目 —— 文件不在该项目目录内时一律不删，避免误删其他项目的素材。 */
export function deleteNodeFile(
  nodeData: NodeFileReferences,
  keepPaths?: ReadonlySet<string>,
  projectId?: string | null,
): Promise<void> {
  return deleteNodeFiles([nodeData], keepPaths, projectId);
}

/** Removed group folders include groups emptied by deleting their last children. */
export function deletedGroupFolderNames(
  groups: ReadonlyArray<{ id: string; name: string; nodeIds: string[] }>,
  deletedIds: ReadonlySet<string>,
): string[] {
  return groups.filter((group) => deletedIds.has(group.id)
    || (group.nodeIds.length > 0 && group.nodeIds.every((id) => deletedIds.has(id)))).map((group) => group.name);
}

export async function resolveGroupUndoTrashPaths(
  names: readonly string[], projectId: string | null | undefined, keepPaths?: ReadonlySet<string>,
): Promise<string[]> {
  if (!names.length || !projectId || isSharedProjectDataDir(projectId)) return [];
  const root = await getProjectDataDir(projectId);
  if (!root) return [];
  return [...new Set(names.map((name) => sanitizeFolderName(name)))].filter((name) =>
    !!name && !name.startsWith('.') && !['appdata', 'director'].includes(name.toLowerCase()))
    .map((name) => joinPath(root, name))
    .filter((path) => ![...(keepPaths ?? [])].some((reference) =>
      reference.replace(/\\/g, '/').toLowerCase() === path.replace(/\\/g, '/').toLowerCase()
      || isPathInsideDir(reference, path)));
}

export interface NodeFileDeletionContext {
  deletedNodeIds: readonly string[];
  /** 只用于合并发起删除的画布会话的自动保存，不替代移动前的实时引用核验。 */
  executionContext?: TrashContext;
  /** 项目切换或节点变化时返回 null；异步回收前重新检查当前画布与消息。 */
  getLiveKeepPaths: (chatImagePath?: (name: string) => string) => ReadonlySet<string> | null;
}

/** 旧结构整组暂存；新结构逐文件核对共享引用，再复用同一撤销暂存流程。 */
export async function deleteNodeFiles(
  nodeData: readonly NodeFileReferences[], keepPaths?: ReadonlySet<string>,
  projectId?: string | null, groupNames: readonly string[] = [],
  context?: NodeFileDeletionContext,
): Promise<void> {
  const native = projectId && getNativeProjectOwner(projectId);
  // 新结构不整组搬迁。没有明确删除范围、自有文件或场景时，不扫描作品或推迟保存。
  if (native && (!context || !nodeData.some((data) => collectNodeOwnedReferences(data).size > 0))) return;
  const session = context?.executionContext;
  const target = native && session?.kind === 'canvas' && session.canvasId === projectId
    && session.projectId === native ? session : null;
  const operation = trackNodeTrash(target, async () => {
    const guard = native && projectId && context
      ? await (await import('./nativeNodeTrash')).createNativeNodeTrashGuard(projectId, context.deletedNodeIds).catch(() => null) : undefined;
    if (native && !guard) {
      console.warn('[fileService] 无法确认作品引用，节点文件保留');
      return;
    }
    const folders = native ? [] : await resolveGroupUndoTrashPaths(groupNames, projectId, keepPaths);
    const files = (await Promise.all(nodeData.map((data) => resolveNodeUndoTrashPaths(data, projectId, keepPaths)))).flat();
    const paths = [...new Set([...folders, ...files])].filter((path) =>
      !folders.some((folder) => isPathInsideDir(path, folder)));
    for (const path of paths) {
      if (guard) {
        // 元数据与整组目录不随节点搬迁；场景 bundle 仍按原来的整体语义处理。
        const root = await getProjectDataDir(projectId!);
        if (!root || trashPathKey(path).slice(trashPathKey(root).length + 1)
          .split('/').some((part) => part.startsWith('.')) || usesTrashPath(path, guard.references)) continue;
        const { isNodeMediaCopySource } = await import('../nodeMediaCopy');
        await moveToUndoTrash(path, projectId, async () => {
          if (!await guard.isCurrent()) return false;
          const live = context!.getLiveKeepPaths((name) => joinPath(root, guard.chatImagePaths?.get(name) ?? name));
          return live !== null && !usesTrashPath(path, live) && !isNodeMediaCopySource(path);
        });
      } else {
        // 旧项目的聊天附件直属项目根，聊天记录可以在当前窗口之外；由存储体检统一回收。
        const name = trashPathKey(path).split('/').at(-1);
        if (projectId && name && isChatImageFileName(name)) {
          const root = await getProjectDataDir(projectId);
          if (!root || trashPathKey(path) === trashPathKey(joinPath(root, name))) continue;
        }
        await moveToUndoTrash(path, projectId, context ? async () => {
          const live = context.getLiveKeepPaths();
          return live !== null && !usesTrashPath(path, live);
        } : undefined);
      }
    }
  });
  // 删除是即发即忘的（节点退场动画不等文件系统），撤销必须能等它落定，
  // 否则还原会跑在暂存前面：节点回来了，文件随后才被搬进 .trash，成了死节点
  pendingNodeFileDeletions.add(operation);
  try {
    await operation;
  } finally {
    pendingNodeFileDeletions.delete(operation);
  }
}

/** 等待所有进行中的节点文件删除完成（撤销前调用，避免与暂存竞争） */
export async function waitForPendingNodeFileDeletions(): Promise<void> {
  while (pendingNodeFileDeletions.size > 0) {
    await Promise.allSettled([...pendingNodeFileDeletions]);
  }
}
