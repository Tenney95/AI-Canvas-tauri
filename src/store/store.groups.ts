/**
 * Group slice — visual node grouping on canvas
 */
import { isProjectArchiveAssetsDirectory } from '../utils/projectArchivePaths';
import { getRelativeAssetPath } from '../services/fs/assetIndex';
import { t } from '../i18n';

import type { StateCreator } from 'zustand';
import { withLiveNamedImageMoveFence, type AppState } from './useAppStore';
import { saveNamedImageMoveProjection } from './store.projects';
import { withNativeImageMoveFence } from '../services/indexedDb/nativeProject/projectRepository';
import { invoke } from '@tauri-apps/api/core';
import { exists } from '@tauri-apps/plugin-fs';
import type { BaseNodeData, NodeGroup } from '../types';
import { GROUP_COLOR_PALETTE } from '../types';
import { generateId } from './store.utils';
import { layoutEpisodeShots } from '../utils/episodeLayout';
import { getNodeSize } from '../utils/nodeBounds';
import { detachGroupLayoutNodes, toggleGroupLayout } from '../utils/groupCollapseLayout';
import { isNodeMediaCopySource } from '../services/nodeMediaCopy';
import { createNativeMediaDisplayResolver, inspectFiles, isNativePlacedImageArtifact, nativeMediaContentDigest, nativeRootImageRenamePatch } from '../services/ai/nativeMedia/nativeMediaDisplay';
import { isNativePlacedImagePath, readNativeRootMediaProof } from '../services/ai/nativeMedia/nativeMediaContentPath';
import { nativeMediaOutputArtifactId } from '../services/ai/nativeMedia/nativeMediaCollectionCanvas';
import { nativeMediaLocalOutputs } from '../services/ai/nativeMedia/nativeMediaCollection';
import { listNativeMediaTasks } from '../services/indexedDb/nativeMediaTaskRepository';
import { readNativeProjectCapture } from '../services/indexedDb/nativeProjectRepository';
import { readRawAssetIndex } from '../services/indexedDbService';
import { readNativeAssetsForProject } from '../services/indexedDb/nativeAssetRepository';
import { listNativeVideoEditorProjectsForProject } from '../services/indexedDb/nativeVideoEditorRepository';
import { localMediaUrlToPath } from '../utils/mediaUrl';
import { resolveUniqueDestPath, joinPath, notifyProjectDiskChanged } from '../services/fs/core';
import { persistMissingNodeTextFiles } from '../services/nodeTextFilePersistence';
import { registerCanvasImport, isCanvasDerivationFresh, completeCanvasDerivation, registerCanvasDerivation, type CanvasDerivationGuard } from '../services/canvasDerivationGuard';
import {
  relocateOwnedDramaAssets,
  relocateOwnedShotlistNodes,
  stripOwnedDramaAssetsContent,
  stripOwnedDramaAssetsLibrary,
  stripOwnedShotlistNodeData,
} from './groups/namedImageReferences';
import { persistMediaRelocation, pendingMediaRelocations, completeMediaRelocation,
  isNativeClipboardImageArtifact, isOrdinaryNamedImageAssetId, listNamedImagePlacements, mediaFileAllocationKey, prepareNamedImagePlacement,
  relocateMediaReferences, relocateOwnedMediaReferences, type MediaRelocation } from '../services/indexedDb/mediaRelocations';
import {
  ensureGroupFolder,
  getAssetUrlFromPath,
  getProjectDataDir,
  moveProjectFileToFolder,
  finishProjectFileRelocation,
  removeEmptyProjectGroupFolder,
  sanitizeFolderName,
  stripVerbatimPrefix,
} from '../services/fileService';

export interface GroupSlice {
  groups: NodeGroup[];
  layoutEpisodeGroups: (selectedOnly?: boolean, columns?: number) => string[];
  groupSelectedNodes: (options?: { name?: string }) => string | null;
  ungroupSelectedNodes: () => void;
  enableSingleFileGrouping: (nodeId: string, confirmedPath: string, mode?: 'direct-root') => Promise<boolean>;
  renameGroup: (id: string, name: string) => void;
  /** 在画布上直接创建一个空文件夹（折叠态分组），拖节点进去即入组 */
  createEmptyGroup: (position: { x: number; y: number }) => void;
  /** 折叠/展开分组：不进入撤销历史；折叠后收成文件夹卡片，组内节点与其连线不再渲染 */
  toggleGroupCollapsed: (groupId: string) => void;
  setGroupColor: (groupId: string, color: string) => void;
  /** 同步节点文件与分组目录，保留新项目的共享原件和不可变产物。 */
  syncGroupFiles: () => Promise<void>;
}

/** 一次移动的结果：新路径 + 重建的展示 URL + 项目内相对路径 */
interface MovedFile {
  filePath: string;
  assetUrl: string;
  relativePath: string;
}

async function describeFile(filePath: string, folder: string | null): Promise<MovedFile> {
  const fileName = filePath.replace(/\\/g, '/').split('/').pop() ?? '';
  return {
    filePath,
    assetUrl: await getAssetUrlFromPath(filePath),
    relativePath: folder ? `${folder}/${fileName}` : fileName,
  };
}

async function moveFile(
  filePath: string | undefined,
  projectDir: string,
  folder: string | null,
  forceCopy = false,
  isFresh = () => true,
): Promise<MovedFile | null> {
  const moved = await moveProjectFileToFolder(filePath, projectDir, folder, { preserveSource: true, forceCopy });
  if (!isFresh()) return null;
  return moved ? describeFile(moved, folder) : null;
}

/** 折叠后的文件夹卡片尺寸 */
export const COLLAPSED_GROUP_SIZE = { width: 220, height: 152 };

// 自动保存每 2 秒可能触发一次，重入会让同一个文件被搬两次
let syncingGroupFiles = false;
let autoAdoptingGroupFiles = false;
let scheduledGroupWork = 0;
let queuedGroupSync: (() => Promise<void>) | null = null;
const groupIdleWaiters = new Set<() => void>();
const isGroupSyncBusy = () => syncingGroupFiles || autoAdoptingGroupFiles || scheduledGroupWork > 0 || queuedGroupSync !== null;
function notifyGroupSyncIdle() {
  if (isGroupSyncBusy()) return;
  for (const resolve of [...groupIdleWaiters]) {
    groupIdleWaiters.delete(resolve);
    resolve();
  }
}

/** 等待当前挂起或进行中的分组单文件纳管/搬移完成，避免 MCP 连续工具调用撞上活体移动围栏。 */
export function waitForGroupSyncIdle(signal?: AbortSignal): Promise<void> {
  if (!isGroupSyncBusy() || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      groupIdleWaiters.delete(finish);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    groupIdleWaiters.add(finish);
    signal?.addEventListener('abort', finish, { once: true });
    if (!isGroupSyncBusy()) finish();
  });
}

const retiredFolders = new Map<string, Set<string>>();
function retireFolders(projectId: string | null, names: string[]) {
  if (projectId) retiredFolders.set(projectId, new Set([...(retiredFolders.get(projectId) ?? []), ...names]));
}

/** 正文、参数和画布位置不影响归档；只记录实际参与搬运和共享判断的字段。 */
function groupFilesSignature(state: Pick<AppState, 'nodes' | 'groups'>): string {
  return JSON.stringify([
    state.groups.map((group) => [group.id, sanitizeFolderName(group.name)]),
    state.nodes.map((node) => [node.id, node.type, node.parentId, node.data.filePath, Boolean(node.data.nativeRootImage),
      node.data.storyboardOverrides?.map((cell) => cell?.filePath), node.data.directorCaptureFilePaths]),
  ]);
}


/** Ownership check is conservative: other canvas, project/episode and asset
 * consumers are left alone rather than strand a bare path. History receipts for
 * exactly this artifact keep using their old path via the durable proof. */
function hasNamedImagePath(value: unknown, targets: ReadonlySet<string>, root: string): boolean {
  if (typeof value === 'string') {
    const raw = localMediaUrlToPath(value) ?? value;
    const path = mediaFileAllocationKey(raw);
    return targets.has(path) || targets.has(mediaFileAllocationKey(root + '/' + raw));
  }
  if (Array.isArray(value)) return value.some((entry) => hasNamedImagePath(entry, targets, root));
  return Boolean(value && typeof value === 'object' && Object.values(value).some((entry) => hasNamedImagePath(entry, targets, root)));
}

function isAbsoluteImagePath(path: string): boolean {
  return /^(?:[a-z]:[\\/]|\\\\|\/)/i.test(stripVerbatimPrefix(path));
}

function isNativeLocalSourceImage(data: BaseNodeData): boolean {
  return (data.type === 'ai-image' || data.type === 'source-image') && data.role === 'source' && data.status === 'success'
    && typeof data.filePath === 'string' && isAbsoluteImagePath(data.filePath);
}

export function canEnableSingleFileGrouping(data: BaseNodeData): boolean {
  return isNativeLocalSourceImage(data) && (!data.assetId || isOrdinaryNamedImageAssetId(data.assetId))
    && !data.artifactId && !data.nativeRootImage;
}

const namedMoveBlocked = Symbol('named-move-blocked');
const namedMovePublished = Symbol('named-move-published');
const namedMoveNeedsReload = Symbol('named-move-needs-reload');
const namedMoveActive = Symbol('named-move-active');
async function moveNamedImage(node: AppState['nodes'][number], folder: string | null, projectDir: string,
  guard: CanvasDerivationGuard, get: () => AppState, set: Parameters<StateCreator<AppState>>[0], fresh: () => boolean) {
  const context = guard.expectedContext;
  const { data } = node;
  const proof = readNativeRootMediaProof(data.nativeRootImage);
  const artifactId = data.artifactId, relativePath = data.relativePath;
  const root = stripVerbatimPrefix(projectDir).replace(/\\/g, '/').replace(/\/+$/, '');
  if (!context || !isAbsoluteImagePath(projectDir) || !proof || !isNativePlacedImageArtifact(artifactId)
    || typeof artifactId !== 'string' || !isNativePlacedImagePath(relativePath)
    || data.status !== 'success' || data.assetId && !isOrdinaryNamedImageAssetId(data.assetId)) return;
  const owner = context.projectId;
  const [capture, tasks, journal, assets, editors] = await Promise.all([
    readNativeProjectCapture(owner), listNativeMediaTasks(owner), listNamedImagePlacements(owner),
    readNativeAssetsForProject(owner), listNativeVideoEditorProjectsForProject(owner),
  ]);
  if (!capture || !fresh()) return;
  const { aggregate } = capture;
  const rootRef = aggregate.project.storageRootRef;
  const canvas = aggregate.canvases.find((item) => item.id === context.canvasId);
  if (!canvas || ((data.storageRootRef ?? canvas.storageRootRef) !== rootRef)) return;
  const row = journal.find((item) => item.artifactId === artifactId);
  const clipboard = isNativeClipboardImageArtifact(artifactId);
  if (clipboard && (!row || data.role !== 'source')) return namedMoveBlocked;
  if (row && (row.ownerNodeId !== node.id || row.rootRef !== rootRef || row.sha256 !== proof.sha256 || row.bytes !== proof.bytes
    || row.indexedAssetId !== data.assetId) || data.assetId && !row) return namedMoveBlocked;
  const display = createNativeMediaDisplayResolver(aggregate.project);
  const physical = await display.rootImage(rootRef, { ...proof, relativePath, artifactId });
  if (!fresh() || isNodeMediaCopySource(physical.filePath)) return;
  const fromFolder = physical.relativePath.includes('/') ? physical.relativePath.split('/')[0] : null;
  if (fromFolder === folder) return physical.relativePath === relativePath && physical.filePath === data.filePath ? undefined : physical;
  const aliases = new Set([relativePath, physical.relativePath, ...(row?.paths ?? [])]);
  const targetPaths = new Set([...aliases, ...(row?.indexedAssetId ? [row.indexedAssetId] : [])]
    .map((path) => mediaFileAllocationKey(root + '/' + path)));
  const hasPath = (object: unknown) => hasNamedImagePath(object, targetPaths, root);
  const live = get();
  const strippedPersistedContent = stripOwnedDramaAssetsContent(aggregate.content, node.id, rootRef);
  const strippedLiveDrama = stripOwnedDramaAssetsLibrary(live.dramaAssets, node.id, rootRef);
  if (hasPath(live.messages)
    || live.nodes.some((other) => other.id !== node.id && hasPath(stripOwnedShotlistNodeData(other.data, node.id, rootRef)))
    || live.history.some((entry) => entry.nodes.some((other) => {
      // Undo can resurrect a deleted bare reference. The actual generated
      // owner can follow its verified alias; other historic nodes pin it.
      const oldProof = readNativeRootMediaProof(other.data.nativeRootImage);
      if (other.id === node.id) {
        return !(other.data.artifactId === artifactId
          && oldProof?.sha256 === proof.sha256 && oldProof.bytes === proof.bytes) && hasPath(other.data);
      }
      return hasPath(stripOwnedShotlistNodeData(other.data, node.id, rootRef));
    }))
    || aggregate.canvases.some((item) => item.nodes.some((entry) => {
      const candidate = entry as { id?: string; data?: unknown } | null;
      if (item.id === context.canvasId && candidate?.id === node.id) return false;
      const checked = item.id === context.canvasId && candidate
        ? { ...candidate, data: stripOwnedShotlistNodeData(candidate.data, node.id, rootRef) }
        : entry;
      return hasPath(checked);
    }))
    || hasPath([strippedPersistedContent, strippedLiveDrama, aggregate.episodeContents, capture.exchange, editors,
      assets.filter((asset) => asset.rootRef === rootRef)])) return namedMoveBlocked;
  // Observe the exact completed artifact; protect any other task receipt or
  // live input snapshot. The allocated file is also checked natively by hash.
  if (tasks.some((task) => hasPath(task.imageReference))) return namedMoveBlocked;
  const matches = tasks.flatMap((task) => nativeMediaLocalOutputs(task).flatMap((output, ordinal) =>
    aliases.has(output.relativePath) ? [{ task, output, ordinal }] : []));
  if (clipboard ? matches.length !== 0
    : matches.length !== 1 || matches[0].task.status !== 'delivered' || matches[0].task.canvasId !== context.canvasId
      || nativeMediaOutputArtifactId(matches[0].task.operationId, matches[0].ordinal) !== artifactId
      || matches[0].output.storage !== 'project-root-image-v1' || matches[0].output.sha256 !== proof.sha256
      || matches[0].output.bytes !== proof.bytes) return namedMoveBlocked;
  if (tasks.some((task) => ['prepared', 'submitted', 'outcome-unknown'].includes(task.status))) return namedMoveActive;

  const name = physical.relativePath.split('/').at(-1)!;
  const preferred = folder ? folder + '/' + name : name;
  if (!isNativePlacedImagePath(preferred)) return namedMoveBlocked;
  const folderPath = folder ? await ensureGroupFolder(context.canvasId, folder) : projectDir;
  if (!folderPath || !fresh()) return namedMoveBlocked;
  const target = row?.paths.some((path) => mediaFileAllocationKey(path) === mediaFileAllocationKey(preferred))
    && !await exists(joinPath(projectDir, preferred)) ? preferred
    : (folder ? folder + '/' : '') + (await resolveUniqueDestPath(folderPath, name, true)).split(/[\\/]/).at(-1);
  if (!isNativePlacedImagePath(target) || !fresh()) return namedMoveBlocked;
  const persistedDramaAssets = (aggregate.content as { dramaAssets?: unknown } | undefined)?.dramaAssets;
  const persistedHasDramaRef = Boolean(persistedDramaAssets && hasPath(persistedDramaAssets));
  const buildProjection = (state: AppState, nextMedia: { relativePath: string; filePath: string; url: string }) => {
    const ownerUpdated = state.nodes.map((item) => item.id === node.id ? { ...item, data: { ...item.data,
      ...nativeRootImageRenamePatch(item.data, nextMedia) } } : item);
    const shotlistNodes = relocateOwnedShotlistNodes(ownerUpdated, node.id, rootRef, hasPath, nextMedia);
    let historyChanged = false;
    const history = state.history.map((entry) => {
      const updated = relocateOwnedShotlistNodes(entry.nodes, node.id, rootRef, hasPath, nextMedia);
      if (!updated.changed) return entry;
      historyChanged = true;
      return { ...entry, nodes: updated.nodes };
    });
    const drama = relocateOwnedDramaAssets(state.dramaAssets, node.id, rootRef, hasPath, nextMedia);
    return {
      nodes: shotlistNodes.nodes,
      history,
      historyChanged,
      dramaAssets: drama.dramaAssets,
      dramaChanged: drama.changed,
    };
  };
  if (persistedHasDramaRef && !buildProjection(live, { relativePath: target, filePath: joinPath(projectDir, target), url: '' }).dramaChanged) {
    return namedMoveBlocked;
  }
  const assertCurrent = () => {
    if (!fresh() || isNodeMediaCopySource(physical.filePath)) throw new Error('生成图片引用已变化');
  };
  let osAttempted = false;
  try {
    return await withLiveNamedImageMoveFence(get, owner, async (publish) => {
      assertCurrent();
      return await withNativeImageMoveFence(owner, context.canvasId, capture.changeRevision, async (permit) => {
        assertCurrent();
        await prepareNamedImagePlacement({ projectId: owner, rootRef, ownerNodeId: node.id, artifactId, ...proof,
          ...(row?.indexedAssetId ? { indexedAssetId: row.indexedAssetId } : {}) },
          physical.relativePath, target);
        assertCurrent();
        const filePath = joinPath(projectDir, target), url = await getAssetUrlFromPath(filePath);
        assertCurrent();
        osAttempted = true;
        try {
          await invoke('relocate_native_named_image', { projectId: owner, action: 'move', nonce: permit.nonce, source: physical.relativePath, target, ...proof });
        } catch (error) {
          const actual = await createNativeMediaDisplayResolver(aggregate.project)
            .rootImage(rootRef, { ...proof, relativePath, artifactId }).catch(() => undefined);
          if (actual?.relativePath === physical.relativePath) return namedMoveBlocked;
          // Native may have carried out the atomic rename before the caller
          // saw an error. The intent and unique digest-verified destination
          // permit normal projection of that exact file, without a second move.
          if (actual?.relativePath !== target) throw error;
        }
        const current = get(), liveContext = current.projectExecutionContext;
        if (liveContext?.kind !== 'canvas' || liveContext.projectId !== owner) throw new Error('生成图片所属画布已变化');
        const projected = buildProjection(current, { relativePath: target, filePath, url });
        if (persistedHasDramaRef && !projected.dramaChanged) throw new Error('项目资产库引用已变化');
        const updateLive = () => publish(() => set({
          nodes: projected.nodes,
          ...(projected.historyChanged ? { history: projected.history } : {}),
          ...(projected.dramaChanged ? { dramaAssets: projected.dramaAssets } : {}),
          projectExecutionContext: { ...liveContext, runtimeEpoch: crypto.randomUUID() },
        }));
        try {
          await saveNamedImageMoveProjection(get, permit, projected.nodes, () => {
            if (!fresh()) throw new Error('生成图片引用已变化');
          }, projected.dramaChanged ? projected.dramaAssets : undefined);
        } catch {
          try {
            await invoke('relocate_native_named_image', { projectId: owner, action: 'move', nonce: permit.nonce, source: target, target: physical.relativePath, ...proof });
          } catch {
            // A competing physical file or interrupted move can prevent a
            // verified rollback. Rebind the matching live owner to the known
            // new placement; the durable intent still allows safe reopening.
            const actual = await createNativeMediaDisplayResolver(aggregate.project).rootImage(rootRef, { ...proof, relativePath, artifactId });
            if (actual.relativePath === target) updateLive();
            throw new Error('生成图片位置已改变，已保留原有文件与恢复记录');
          }
          return namedMoveBlocked;
        }
        updateLive();
        notifyProjectDiskChanged();
        return namedMovePublished;
      });
    }) ?? namedMoveBlocked;
  } catch {
    // The committed write-ahead entry is the authority on reopen, even
    // when native success was followed by a failed owner projection.
    return osAttempted ? namedMoveNeedsReload : namedMoveBlocked;
  }
}

async function relocateGroupedFiles(projectId: string, projectDir: string, guard: CanvasDerivationGuard,
  set: Parameters<StateCreator<AppState>>[0], get: () => AppState,
  pending: MediaRelocation[], scanFiles: boolean): Promise<{ finished: boolean; complete: boolean }> {
  const native = guard.expectedContext?.modelGeneration === 1;
  const fresh = () => isCanvasDerivationFresh(guard, get());
  let expectedSignature = groupFilesSignature(get());
  const inputsFresh = () => {
    if (get().currentProjectId !== projectId) return false;
    if (groupFilesSignature(get()) !== expectedSignature) {
      queuedGroupSync = get().syncGroupFiles;
      return false;
    }
    return fresh();
  };
  const aborted = { finished: false, complete: false };
  const key = (value: string) => value.replace(/\\/g, '/');
  let indexedNodes: AppState['nodes'] | undefined;
  let indexedGroups: AppState['groups'] | undefined;
  let nodeById = new Map<string, AppState['nodes'][number]>();
  let folderByGroupId = new Map<string, string>();
  let ownersByPath = new Map<string, Set<string>>();
  const index = () => {
    const state = get();
    if (indexedNodes === state.nodes && indexedGroups === state.groups) return;
    indexedNodes = state.nodes;
    indexedGroups = state.groups;
    nodeById = new Map(state.nodes.map((node) => [node.id, node]));
    folderByGroupId = new Map(state.groups.map((group) => [group.id, sanitizeFolderName(group.name)]));
    ownersByPath = new Map();
    for (const node of state.nodes) {
      for (const path of [node.data.filePath, ...(node.data.storyboardOverrides ?? []).map((cell) => cell?.filePath),
        ...(node.data.directorCaptureFilePaths ?? [])]) {
        if (!path) continue;
        const normalized = key(path);
        let owners = ownersByPath.get(normalized);
        if (!owners) { owners = new Set(); ownersByPath.set(normalized, owners); }
        owners.add(node.id);
      }
    }
  };
  const finish = async (move: MediaRelocation) => {
    if (!inputsFresh() || isNodeMediaCopySource(move.oldPath)) return false;
    if (!move.ownerId) {
      index();
      if (ownersByPath.has(key(move.oldPath))) return false;
      await finishProjectFileRelocation(move.oldPath, move.newPath, projectDir);
      if (!inputsFresh()) return false;
    }
    await completeMediaRelocation(move);
    return inputsFresh();
  };
  if (!inputsFresh()) return aborted;
  if (native) {
    // 旧日志缺少新库的引用范围证明。撤去待清理项，保留源与副本，由当前画布按新规则重新归档。
    for (const move of pending) {
      if (!inputsFresh()) return aborted;
      await completeMediaRelocation(move);
    }
  } else if (pending.length) {
    set((state) => pending.reduce((current, move) => move.ownerId
      ? relocateOwnedMediaReferences(current, move, move.ownerId) : relocateMediaReferences(current, [move]), state));
    expectedSignature = groupFilesSignature(get());
    if (await get().saveCurrentProjectSilent() !== projectId || !inputsFresh()) return aborted;
    for (const move of pending) if (!await finish(move)) return aborted;
  }
  if (!scanFiles) return { finished: inputsFresh(), complete: inputsFresh() };
  index();
  const nodeIds = [...nodeById.values()].filter((node) => node.type !== 'group').map((node) => node.id);
  const root = stripVerbatimPrefix(projectDir).replace(/\\/g, '/').replace(/\/+$/, '');
  let complete = true;
  let keptUnverifiedImage = false;
  for (const nodeId of nodeIds) {
    index();
    const initial = nodeById.get(nodeId);
    if (!initial || !fresh()) return aborted;
    const slots = [null, ...(initial.data.storyboardOverrides ?? []).map((_, index) => index)];
    for (const slot of slots) {
      if (!fresh()) return aborted;
      index();
      const node = nodeById.get(nodeId);
      if (!node) break;
      const path = slot === null ? node.data.filePath : node.data.storyboardOverrides?.[slot]?.filePath;
      if (native && slot === null && node.data.nativeRootImage) {
        const folder = node.parentId ? folderByGroupId.get(node.parentId) ?? null : null;
        const placed = await moveNamedImage(node, folder, projectDir, guard, get, set, inputsFresh);
        if (placed === namedMoveNeedsReload) {
          get().showToast(t('生成图片已保留。位置尚未确认，请重新打开项目恢复文件引用。'), 'error');
          return aborted;
        }
        if (placed === namedMovePublished) {
          queuedGroupSync = get().syncGroupFiles;
          return aborted; // exact new runtime epoch needs a new derivation
        }
        if (!inputsFresh()) return aborted;
        if (placed === namedMoveBlocked || placed === namedMoveActive) {
          complete = false; // a later explicit sync may find the file no longer pinned
          get().showToast(t(placed === namedMoveActive
            ? '画布已分组，但项目仍有生成任务，原图暂留原位。任务结束后可重新分组。'
            : '画布已分组，但此原图仍被其他内容引用或无法验证归属，文件保留原位。'), 'error');
          continue;
        }
        if (placed && typeof placed === 'object') {
          set((state) => ({ nodes: state.nodes.map((item) => item.id === nodeId
            ? { ...item, data: { ...item.data, ...nativeRootImageRenamePatch(item.data, placed) } } : item) }));
          expectedSignature = groupFilesSignature(get());
          if (await get().saveCurrentProjectSilent() !== projectId || !inputsFresh()) return aborted;
        }
        continue;
      }
      if (!path) continue;
      if (isNodeMediaCopySource(path)) { complete = false; continue; }
      // 旧项目的同画布共享引用先拆副本；新项目的素材还可能被其他画布和恢复点引用。
      const shared = !native && (ownersByPath.get(key(path))?.size ?? 0) > 1;
      const folder = node.parentId ? folderByGroupId.get(node.parentId) ?? null : null;
      if (native && folder && (isProjectArchiveAssetsDirectory(folder) || /^(?:roots|media)$/i.test(folder))) continue;
      const normalized = key(stripVerbatimPrefix(path));
      if (!normalized.startsWith(`${root}/`)) continue;
      const relativePath = normalized.slice(root.length + 1);
      const segments = relativePath.split('/');
      if (native && (slot === null && (node.data.nativeRootImage || node.data.nativeRootVideo)
        || [...(ownersByPath.get(key(path)) ?? [])].some((owner) => {
          const data = nodeById.get(owner)?.data;
          return data?.filePath && (data.nativeRootImage || data.nativeRootVideo) && key(data.filePath) === key(path);
        })
        || segments[0].toLowerCase() === 'roots' || nativeMediaContentDigest(relativePath.toLowerCase()))) continue;
      const currentFolder = segments.length > 1 ? segments.slice(0, -1).join('/') : null;
      if (segments.some((part) => !part || part.startsWith('.')
        || /^(?:appdata|agent-private|plugin-private|blender-private|secrets)$/i.test(part))
        || (!folder && segments.length > 2)
        || (currentFolder === folder && !shared)) continue;
      if (native) {
        // 只有上方核验了归属和跨画布引用的原图可以落盘搬移。
        // 对尚未纳管的单文件原图（含 MCP 导入的 source-image），先尝试安全纳管并在下一轮搬移；
        // 其他无法确认归属的文件只改画布分组，不退回旧项目的复制流程。
        if (slot === null && canEnableSingleFileGrouping(node.data)) {
          const adopted = await get().enableSingleFileGrouping(node.id, path, folder ? 'direct-root' : undefined);
          if (adopted) {
            queuedGroupSync = get().syncGroupFiles;
            return aborted;
          }
          complete = false;
          keptUnverifiedImage = true;
        } else if (slot === null && isNativeLocalSourceImage(node.data)) {
          complete = false;
          keptUnverifiedImage = true;
        }
        continue;
      }
      const moved = await moveFile(path, projectDir, folder, shared, inputsFresh);
      if (!inputsFresh()) return aborted;
      if (!moved) { complete = false; continue; }
      const oldAssetUrl = await getAssetUrlFromPath(path);
      if (!inputsFresh()) return aborted;
      const move: MediaRelocation = { oldPath: path, newPath: moved.filePath, assetUrl: moved.assetUrl,
        relativePath: moved.relativePath, projectId, ownerId: shared ? nodeId : undefined, oldAssetUrl };
      await persistMediaRelocation(move, shared ? nodeId : undefined);
      if (!inputsFresh()) return aborted; // 已落盘的迁移留待下次打开项目恢复。
      set((state) => shared ? relocateOwnedMediaReferences(state, move, nodeId) : relocateMediaReferences(state, [move]));
      expectedSignature = groupFilesSignature(get());
      if (await get().saveCurrentProjectSilent() !== projectId || !inputsFresh()) return aborted;
      if (!await finish(move)) return aborted;
    }
  }
  const finished = inputsFresh();
  if (keptUnverifiedImage && finished) {
    get().showToast(t('画布分组已更新。无法确认旧图片可独立搬移，文件保留在原位置，没有创建副本。'));
  }
  return { finished, complete: complete && finished };
}

export const createGroupSlice: StateCreator<AppState, [], [], GroupSlice> = (set, get) => {
  let syncedSignature: { projectId: string; signature: string } | undefined;
  const idleWork: Array<() => void> = [];
  const drainIdle = () => {
    if (autoAdoptingGroupFiles || syncingGroupFiles) return;
    while (idleWork.length && !autoAdoptingGroupFiles && !syncingGroupFiles) idleWork.shift()?.();
  };
  const deferDirectGroupAction = (action: () => void) => {
    if (!autoAdoptingGroupFiles && !syncingGroupFiles) return false;
    const { currentProjectId, selectedNodeIds, projectExecutionContext } = get();
    if (projectExecutionContext?.kind !== 'canvas' || projectExecutionContext.modelGeneration !== 1) return false;
    const selected = [...selectedNodeIds];
    idleWork.push(() => {
      const state = get(), current = state.projectExecutionContext;
      if (state.currentProjectId === currentProjectId && current?.kind === 'canvas'
        && current.canvasId === projectExecutionContext.canvasId && current.projectId === projectExecutionContext.projectId
        && current.canvasEpoch === projectExecutionContext.canvasEpoch
        && selected.length === state.selectedNodeIds.length && selected.every((id, index) => state.selectedNodeIds[index] === id)) action();
    });
    return true;
  };
  const runDirectImageIntent = (nodeIds: string[]) => {
    const state = get(), origin = state.projectExecutionContext;
    if (origin?.kind !== 'canvas' || origin.modelGeneration !== 1) return;
    const ids = new Set(nodeIds);
    const candidates = state.nodes.flatMap((node) => ids.has(node.id) && canEnableSingleFileGrouping(node.data)
      ? [{ id: node.id, path: node.data.filePath!, parent: node.parentId }] : []);
    scheduledGroupWork += 1;
    if (!candidates.length) {
      queueMicrotask(() => {
        void get().syncGroupFiles().finally(() => {
          scheduledGroupWork = Math.max(0, scheduledGroupWork - 1);
          notifyGroupSyncIdle();
        });
      });
      return;
    }
    const job = () => {
      if (autoAdoptingGroupFiles || syncingGroupFiles) { idleWork.push(job); return; }
      autoAdoptingGroupFiles = true;
      void (async () => {
        let epoch = origin.runtimeEpoch;
        try {
          for (const candidate of candidates) {
            const live = get(), context = live.projectExecutionContext;
            if (context?.kind !== 'canvas' || context.canvasId !== origin.canvasId || context.projectId !== origin.projectId
              || context.runtimeEpoch !== epoch) break;
            const node = live.nodes.find((item) => item.id === candidate.id);
            if (!node || node.parentId !== candidate.parent || node.data.filePath !== candidate.path) continue;
            if (await live.enableSingleFileGrouping(candidate.id, candidate.path, 'direct-root')) {
              epoch = get().projectExecutionContext?.runtimeEpoch;
            }
          }
        } finally {
          autoAdoptingGroupFiles = false;
          const queued = queuedGroupSync;
          queuedGroupSync = null;
          try {
            const liveContext = get().projectExecutionContext;
            const stillOriginalCanvas = liveContext?.kind === 'canvas' && liveContext.canvasId === origin.canvasId
              && liveContext.projectId === origin.projectId;
            if (queued || stillOriginalCanvas) await (queued ?? get().syncGroupFiles)();
          } finally {
            drainIdle();
            scheduledGroupWork = Math.max(0, scheduledGroupWork - 1);
            notifyGroupSyncIdle();
          }
        }
      })().catch(() => {
        if (get().currentProjectId === origin.canvasId) {
          get().showToast(t('无法确认旧图片可独立搬移，文件保留在原位置，没有创建副本。'), 'error');
        }
      });
    };
    queueMicrotask(job);
  };
  return {
  groups: [],

  layoutEpisodeGroups: (selectedOnly = false, columns = 3) => {
    const state = get();
    const result = layoutEpisodeShots(state.nodes, selectedOnly ? state.selectedNodeIds : undefined, columns);
    if (!result.groupIds.length) {
      get().showToast('没有可整理的镜头组，请先将每镜素材放入独立 SH 镜头组并展开', 'error');
      return [];
    }
    get().commitToHistory();
    set({ nodes: result.nodes });
    get().showToast(t('已统一 {count} 个镜头组布局，可撤销{skipped}', { count: result.groupIds.length, skipped: result.skipped ? t('；跳过 {count} 个折叠或嵌套组', { count: result.skipped }) : '' }));
    return result.groupIds;
  },

  groupSelectedNodes: (options) => {
    if (deferDirectGroupAction(() => { get().groupSelectedNodes(options); })) return null;
    const { selectedNodeIds, groups, nodes } = get();
    if (selectedNodeIds.length === 0) {
      get().showToast('请先选中节点', 'error');
      return null;
    }

    // Auto-detect ungroup scenario:
    // - any selected node has parentId (inside a group)
    // - any selected node is itself a group node
    const shouldUngroup = nodes.some(
      (n) => selectedNodeIds.includes(n.id) && (n.parentId != null || n.type === 'group'),
    );
    if (shouldUngroup) {
      get().ungroupSelectedNodes();
      return null;
    }

    if (selectedNodeIds.length < 2) {
      get().showToast('请至少选中 2 个节点', 'error');
      return null;
    }

    const requestedName = options?.name?.trim();
    if (requestedName && groups.some((g) => sanitizeFolderName(g.name) === sanitizeFolderName(requestedName))) {
      get().showToast('分组名称已存在', 'error');
      return null;
    }

    const candidateIds = selectedNodeIds;

    get().commitToHistory();

    // Compute bounding box from absolute positions
    const selectedNodes = nodes.filter((n) => candidateIds.includes(n.id));
    const minLeft = Math.min(...selectedNodes.map((n) => {
      const absX = n.parentId ? n.position.x + (nodes.find(p => p.id === n.parentId)?.position.x || 0) : n.position.x;
      return absX;
    }));
    const minTop = Math.min(...selectedNodes.map((n) => {
      const absY = n.parentId ? n.position.y + (nodes.find(p => p.id === n.parentId)?.position.y || 0) : n.position.y;
      return absY;
    }));

    const padding = 36;
    const titleBarH = 36;
    const gX = minLeft - padding;
    const gY = minTop - padding - titleBarH;

    // Calculate relative positions & group dimensions
    const relMap = new Map<string, { x: number; y: number }>();
    let maxRight = 0;
    let maxBottom = 0;

    for (let i = 0; i < candidateIds.length; i++) {
      const n = nodes.find((nn) => nn.id === candidateIds[i])!;
      const absX = n.parentId ? n.position.x + (nodes.find(p => p.id === n.parentId)?.position.x || 0) : n.position.x;
      const absY = n.parentId ? n.position.y + (nodes.find(p => p.id === n.parentId)?.position.y || 0) : n.position.y;
      const rx = absX - gX;
      const ry = absY - gY;
      relMap.set(n.id, { x: rx, y: ry });
      const size = getNodeSize(n);
      const right = rx + size.width;
      const bottom = ry + size.height;
      if (right > maxRight) maxRight = right;
      if (bottom > maxBottom) maxBottom = bottom;
    }

    const gW = Math.max(200, maxRight + padding);
    const gH = Math.max(120, maxBottom + padding);

    const usedColors = new Set(groups.map((g) => g.color));
    const color = GROUP_COLOR_PALETTE.find((c) => !usedColors.has(c)) || GROUP_COLOR_PALETTE[0];

    // 分组名同时也是本地文件夹名，重名会撞同一个文件夹，所以创建时就去重
    let groupName = requestedName || '分组';
    if (!requestedName) {
      for (let i = 2; groups.some((g) => sanitizeFolderName(g.name) === sanitizeFolderName(groupName)); i++) groupName = `分组 ${i}`;
    }

    const groupId = `group-${generateId()}`;
    const newGroup: NodeGroup = {
      id: groupId,
      name: groupName,
      nodeIds: candidateIds,
      color,
      createdAt: Date.now(),
    };

    // Build the group node — must appear BEFORE its children in the nodes array
    const groupNode = {
      id: groupId,
      type: 'group' as const,
      position: { x: gX, y: gY },
      data: { label: newGroup.name, type: 'comment' as const, groupId, color },
      style: { width: gW, height: gH },
    };

    set((state) => ({
      groups: [...state.groups, newGroup],
      nodes: detachGroupLayoutNodes([
        // Place group node BEFORE children (xyflow requirement)
        groupNode,
        ...state.nodes.map((n) =>
          candidateIds.includes(n.id)
            ? { ...n, parentId: groupId, position: relMap.get(n.id)! }
            : n
        ),
      ], new Set(candidateIds)),
    }));

    void ensureGroupFolder(get().currentProjectId, newGroup.name);
    runDirectImageIntent(candidateIds);

    get().showToast(t('已创建「{name}」（{count} 个节点）', { name: newGroup.name, count: candidateIds.length }));
    return groupId;
  },

  enableSingleFileGrouping: async (nodeId, confirmedPath, mode) => {
    const initial = get(), target = initial.nodes.find((node) => node.id === nodeId);
    const context = initial.projectExecutionContext;
    if (context?.kind !== 'canvas' || context.modelGeneration !== 1 || !target || !canEnableSingleFileGrouping(target.data)
      || target.data.filePath !== confirmedPath) return false;
    const guard = registerCanvasDerivation(initial, nodeId);
    if (!guard) return false;
    const current = () => isCanvasDerivationFresh(guard, get()) && get().nodes.find((node) => node.id === nodeId) === target
      && !isNodeMediaCopySource(confirmedPath);
    const check = () => { if (!current()) throw new Error('原图片引用已变化'); };
    try {
      const directory = await getProjectDataDir(context.canvasId);
      if (!directory || !current()) return false;
      if (!isAbsoluteImagePath(directory)) return false;
      const root = stripVerbatimPrefix(directory).replace(/\\/g, '/').replace(/\/+$/, '');
      const fullPath = stripVerbatimPrefix(confirmedPath).replace(/\\/g, '/');
      const relativePath = getRelativeAssetPath(fullPath, root);
      if (!isNativePlacedImagePath(relativePath) || mode === 'direct-root' && relativePath.includes('/')
        || target.data.relativePath && target.data.relativePath !== relativePath) return false;
      const [capture, assets, editors, tasks] = await Promise.all([
        readNativeProjectCapture(context.projectId),
        readNativeAssetsForProject(context.projectId), listNativeVideoEditorProjectsForProject(context.projectId),
        listNativeMediaTasks(context.projectId),
      ]);
      if (!capture || !current()) return false;
      const { aggregate } = capture;
      const rootRef = aggregate.project.storageRootRef, canvas = aggregate.canvases.find((value) => value.id === context.canvasId);
      if (!canvas || canvas.storageRootRef !== rootRef || target.data.storageRootRef && target.data.storageRootRef !== rootRef) return false;
      const expected = new Set([mediaFileAllocationKey(fullPath)]);
      const holds = (object: unknown) => hasNamedImagePath(object, expected, root);
      const persisted = canvas.nodes.find((entry) => (entry as { id?: string } | null)?.id === nodeId) as { data?: BaseNodeData } | undefined;
      if (persisted && (!persisted.data || !holds(persisted.data) || persisted.data.artifactId)) return false;
      const assetId = target.data.assetId ?? persisted?.data?.assetId;
      if (assetId && (!isOrdinaryNamedImageAssetId(assetId)
        || (persisted && persisted.data?.assetId !== assetId)
        || target.data.assetId && target.data.assetId !== assetId)) return false;
      const indexed = assetId ? await readRawAssetIndex(assetId) : undefined;
      if (!current() || assetId && (!indexed || indexed.source !== 'project' || indexed.status !== 'online'
        || indexed.projectId !== context.projectId && indexed.projectId !== context.canvasId
        || indexed.relativePath !== relativePath || !indexed.rootPath
        || mediaFileAllocationKey(indexed.path) !== mediaFileAllocationKey(fullPath)
        || mediaFileAllocationKey(indexed.rootPath) !== mediaFileAllocationKey(root))) return false;
      if (assetId) expected.add(mediaFileAllocationKey(root + '/' + assetId));
      const ownExact = (data: BaseNodeData) => canEnableSingleFileGrouping(data)
        && mediaFileAllocationKey(data.filePath!) === mediaFileAllocationKey(fullPath);
      const linkedOther = (data: BaseNodeData) => {
        // These fields are display names, not an independent reference to the file.
        const { filePath, relativePath: _relative, assetId: ownAssetId, imageUrl, thumbnailUrl, output, sourceUrl,
          fileName: _fileName, label: _label, displayLabel: _displayLabel, ...rest } = data;
        if (ownAssetId && ownAssetId !== assetId) return true;
        return holds(rest) || [filePath, imageUrl, thumbnailUrl, output, sourceUrl].some((value) =>
          typeof value === 'string' && Boolean(localMediaUrlToPath(value)) && !holds(value));
      };
      if (linkedOther(target.data)
        || initial.nodes.some((node) => node.id !== nodeId && holds(stripOwnedShotlistNodeData(node.data, nodeId, rootRef)))
        || initial.history.some((entry) => entry.nodes.some((node) =>
          node.id === nodeId
            ? holds(node.data) && (!ownExact(node.data) || linkedOther(node.data))
            : holds(stripOwnedShotlistNodeData(node.data, nodeId, rootRef))))
        || aggregate.canvases.some((item) => item.nodes.some((entry) => {
          const node = entry as { id?: string; data?: unknown } | null;
          if (item.id === context.canvasId && node?.id === nodeId) return false;
          const checked = item.id === context.canvasId && node
            ? { ...node, data: stripOwnedShotlistNodeData(node.data, nodeId, rootRef) }
            : entry;
          return holds(checked);
        }))
        || holds([initial.messages, stripOwnedDramaAssetsContent(aggregate.content, nodeId, rootRef),
          stripOwnedDramaAssetsLibrary(initial.dramaAssets, nodeId, rootRef),
          aggregate.episodeContents, capture.exchange, editors,
          assets.filter((asset) => asset.rootRef === rootRef)])
        || tasks.some((task) => holds(task.imageReference) || nativeMediaLocalOutputs(task).some((output) => holds(output.relativePath)))) return false;
      const rows = await inspectFiles(directory, [relativePath]);
      const [row] = rows;
      if (!current() || rows.length !== 1 || row.path !== relativePath) return false;
      const proof = readNativeRootMediaProof({ bytes: row.bytes, sha256: row.sha256 });
      if (!proof || indexed && indexed.size !== proof.bytes) return false;
      const artifactId = 'native-manual-image-' + crypto.randomUUID();
      const patch = { artifactId, ...(assetId ? { assetId } : {}), relativePath, storageRootRef: rootRef,
        nativeRootImage: { bytes: proof.bytes, sha256: proof.sha256 } };
      return await withLiveNamedImageMoveFence(get, context.projectId, (publish) =>
        withNativeImageMoveFence(context.projectId, context.canvasId, capture.changeRevision, async (permit) => {
          check();
          await prepareNamedImagePlacement({ projectId: context.projectId, rootRef, ownerNodeId: nodeId,
            artifactId, bytes: proof.bytes, sha256: proof.sha256, ...(assetId ? { indexedAssetId: assetId } : {}) },
          relativePath, relativePath, 'manual', indexed);
          check();
          const state = get();
          const nodes = state.nodes.map((node) => node === target ? { ...node, data: { ...node.data, ...patch } } : node);
          const history = state.history.map((entry) => ({ ...entry, nodes: entry.nodes.map((node) =>
            node.id === nodeId && ownExact(node.data) ? { ...node, data: { ...node.data, ...patch } } : node) }));
          await saveNamedImageMoveProjection(get, permit, nodes, check);
          publish(() => set({ nodes, history, projectExecutionContext: { ...context, runtimeEpoch: crypto.randomUUID() } }));
          return true;
        })) ?? false;
    } catch {
      return false;
    } finally {
      completeCanvasDerivation(guard);
    }
  },

  ungroupSelectedNodes: () => {
    if (deferDirectGroupAction(() => get().ungroupSelectedNodes())) return;
    const { selectedNodeIds, groups, nodes } = get();
    if (selectedNodeIds.length === 0) {
      get().showToast('请先选中节点或分组', 'error');
      return;
    }

    // Find groups that contain any selected nodes (or are themselves selected group nodes)
    const affectedGroupIds = new Set<string>();
    for (const n of nodes) {
      if (selectedNodeIds.includes(n.id) && n.parentId) affectedGroupIds.add(n.parentId);
    }
    // Also include selected group nodes themselves
    for (const id of selectedNodeIds) {
      const gn = nodes.find((n) => n.id === id);
      if (gn?.data?.groupId) affectedGroupIds.add(gn.data.groupId as string);
    }

    if (affectedGroupIds.size === 0) {
      get().showToast('选中节点未属于任何分组', 'error');
      return;
    }

    get().commitToHistory();

    const dissolvedNames: string[] = [];
    const newNodeGroups = groups.filter((g) => {
      if (affectedGroupIds.has(g.id)) {
        dissolvedNames.push(g.name);
        return false;
      }
      return true;
    });

    // Collect all child IDs of dissolved groups
    const dissolvedChildIds = new Set<string>();
    for (const gid of affectedGroupIds) {
      const gn = groups.find((g) => g.id === gid);
      if (gn) gn.nodeIds.forEach((id) => dissolvedChildIds.add(id));
    }

    // Remove parentId and convert to absolute positions
    set((state) => ({
      groups: newNodeGroups,
      nodes: detachGroupLayoutNodes(state.nodes
        .filter((n) => {
          // Remove dissolved group nodes
          if (affectedGroupIds.has(n.id) && n.type === 'group') return false;
          return true;
        })
        .map((n) => {
          if (dissolvedChildIds.has(n.id) && n.parentId) {
            const pn = state.nodes.find((p) => p.id === n.parentId);
            return {
              ...n,
              parentId: undefined,
              position: {
                x: (pn ? pn.position.x : 0) + n.position.x,
                y: (pn ? pn.position.y : 0) + n.position.y,
              },
            };
          }
          return n;
        }), new Set([...affectedGroupIds, ...dissolvedChildIds])),
    }));

    retireFolders(get().currentProjectId, dissolvedNames);
    runDirectImageIntent([...dissolvedChildIds]);
    const dissolvedGroupNames = groups.filter((g) => affectedGroupIds.has(g.id)).map((g) => g.name);
    get().showToast(t('已解散分组「{name}」', { name: dissolvedGroupNames.join('、') }));
  },

  createEmptyGroup: (position) => {
    const { groups } = get();
    const usedColors = new Set(groups.map((g) => g.color));
    const color = GROUP_COLOR_PALETTE.find((c) => !usedColors.has(c)) || GROUP_COLOR_PALETTE[0];
    let groupName = '分组';
    for (let i = 2; groups.some((g) => g.name === groupName); i++) groupName = `分组 ${i}`;
    const groupId = `group-${generateId()}`;

    get().commitToHistory();
    set((state) => ({
      groups: [...state.groups, { id: groupId, name: groupName, nodeIds: [], color, createdAt: Date.now() }],
      // 分组节点必须排在子节点之前（xyflow 要求）
      nodes: [
        {
          id: groupId,
          type: 'group' as const,
          position,
          data: { label: groupName, type: 'comment' as const, groupId, color, groupCollapsed: true },
          style: { ...COLLAPSED_GROUP_SIZE },
          ...COLLAPSED_GROUP_SIZE,
        },
        ...state.nodes,
      ],
    }));

    void ensureGroupFolder(get().currentProjectId, groupName);
    get().showToast(t('已创建「{name}」', { name: groupName }));
  },

  toggleGroupCollapsed: (groupId) => {
    const groupNode = get().nodes.find((n) => n.id === groupId && n.type === 'group');
    if (!groupNode) return;
    const collapsed = groupNode.data.groupCollapsed === true;
    const childIds = new Set(get().nodes.filter((n) => n.parentId === groupId).map((n) => n.id));
    // 开合只改变浏览状态，不创建历史记录或截断重做分支。
    set((state) => {
      // 几何统一求解；收起后组内不可见节点退出选区。
      const nodes = toggleGroupLayout(state.nodes, groupId, COLLAPSED_GROUP_SIZE).map((node) =>
        !collapsed && childIds.has(node.id) && node.selected ? { ...node, selected: false } : node);
      return {
        nodes,
        selectedNodeIds: collapsed
          ? state.selectedNodeIds
          : state.selectedNodeIds.filter((id) => !childIds.has(id)),
      };
    });
  },

  setGroupColor: (groupId, color) => {
    if (!get().groups.some((g) => g.id === groupId)) return;
    get().commitToHistory();
    set((state) => ({
      groups: state.groups.map((g) => (g.id === groupId ? { ...g, color } : g)),
      nodes: state.nodes.map((n) => (n.id === groupId
        ? { ...n, data: { ...n.data, color } }
        : n)),
    }));
  },

  renameGroup: (id, name) => {
    const oldName = get().groups.find((g) => g.id === id)?.name;
    if (!oldName || oldName === name) return;
    if (get().groups.some((group) => group.id !== id && sanitizeFolderName(group.name) === sanitizeFolderName(name))) {
      get().showToast('分组名称已存在', 'error');
      return;
    }

    get().commitToHistory();
    set((s) => ({
      groups: s.groups.map((g) => (g.id === id ? { ...g, name } : g)),
      // 分组节点的 label 是显示与持久化的来源，一并改掉
      nodes: s.nodes.map((n) => (n.id === id ? { ...n, data: { ...n.data, label: name } } : n)),
    }));

    const projectId = get().currentProjectId;
    retireFolders(projectId, [oldName]);
    // 逐文件提交引用迁移，完成后只清理空目录。
    scheduledGroupWork += 1;
    void ensureGroupFolder(projectId, name).then(() => {
      if (get().currentProjectId === projectId) return get().syncGroupFiles();
    }).finally(() => {
      scheduledGroupWork = Math.max(0, scheduledGroupWork - 1);
      notifyGroupSyncIdle();
    });
  },

  syncGroupFiles: async () => {
    if (syncingGroupFiles || autoAdoptingGroupFiles) {
      queuedGroupSync = get().syncGroupFiles;
      return;
    }
    const projectId = get().currentProjectId;
    if (!projectId) return;
    const guard = registerCanvasImport(get());
    if (!guard) return;
    let initialSignature = groupFilesSignature(get());
    const fresh = () => {
      if (get().currentProjectId !== projectId) return false;
      if (groupFilesSignature(get()) !== initialSignature) {
        queuedGroupSync = get().syncGroupFiles;
        return false;
      }
      return isCanvasDerivationFresh(guard, get());
    };
    syncingGroupFiles = true;
    try {
      // MCP 和历史节点可只有正文；先补项目文件，再沿同一迁移日志归档到分组。
      if (!await persistMissingNodeTextFiles(get, () => isCanvasDerivationFresh(guard, get()))) return;
      initialSignature = groupFilesSignature(get());
      // pending 始终优先读取，不能因为媒体签名没变而跳过重启或保存失败后的恢复。
      const pending = await pendingMediaRelocations(projectId);
      if (!fresh()) return;
      const scanFiles = syncedSignature?.projectId !== projectId || syncedSignature.signature !== groupFilesSignature(get());
      if (!scanFiles && !pending.length && !retiredFolders.get(projectId)?.size) return;
      const projectDir = await getProjectDataDir(projectId);
      if (!projectDir || !fresh()) return;
      const outcome = await relocateGroupedFiles(projectId, projectDir, guard, set, get, pending, scanFiles || pending.length > 0);
      if (!outcome.finished) return;
      if (!isCanvasDerivationFresh(guard, get())) return;
      const completedSignature = groupFilesSignature(get());
      const inputsFresh = () => {
        if (get().currentProjectId !== projectId) return false;
        if (groupFilesSignature(get()) !== completedSignature) {
          queuedGroupSync = get().syncGroupFiles;
          return false;
        }
        return isCanvasDerivationFresh(guard, get());
      };
      if (retiredFolders.get(projectId)?.size
        && (await get().saveCurrentProjectSilent() !== projectId || !inputsFresh())) return;
      for (const name of retiredFolders.get(projectId) ?? []) {
        if (!inputsFresh()) return;
        if (!get().groups.some((group) => sanitizeFolderName(group.name) === sanitizeFolderName(name))) {
          await removeEmptyProjectGroupFolder(projectDir, name);
          if (!inputsFresh()) return;
        }
        retiredFolders.get(projectId)?.delete(name);
      }
      if (inputsFresh() && outcome.complete) syncedSignature = { projectId, signature: completedSignature };
    } catch {
      if (get().currentProjectId === projectId) get().showToast('节点文件保存或分组归档未完成，正文和原文件已保留，请重试', 'error');
    } finally {
      if (get().currentProjectId && get().currentProjectId !== projectId) queuedGroupSync = get().syncGroupFiles;
      completeCanvasDerivation(guard);
      syncingGroupFiles = false;
      // 归档期间的新请求合并成一轮，项目切换和异步改源都不会被忙碌标记吞掉。
      const queued = queuedGroupSync;
      queuedGroupSync = null;
      if (queued) await queued();
      drainIdle();
      notifyGroupSyncIdle();
    }
  },
  };
};
