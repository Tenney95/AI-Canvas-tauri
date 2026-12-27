/**
 * History slice — undo / redo with capped history stack
 */
import { t } from '../i18n';

import type { Node, Edge } from '@xyflow/react';
import type { StateCreator } from 'zustand';
import type { AppState } from './useAppStore';
import type { BaseNodeData, NodeGroup } from '../types';
import * as fileService from '../services/fileService';
import { waitForPendingNodeExits } from '../utils/nodeAnimations';
import { fitVideoNodeToShortSide } from '../utils/nodeBounds';
import { hasPendingCanvasMediaImport, pendingNodeMediaImports } from '../services/canvasDerivationGuard';
import { getHistoryGroupSize } from '../utils/historyOperationLabels';
import { getGroupLayoutComparisonPosition, getGroupLayoutOffsetX, getGroupLayoutOffsetY,
  getGroupLayoutPosition, reconcileGroupLayoutOffsets } from '../utils/groupCollapseLayout';
import { COLLAPSED_GROUP_SIZE } from './store.groups';
import { createNodeFileDeletionContext } from './store.nodes';
import { isGeneratedVideoForTrash, recycleDeletedGeneration } from './nodes/nodeLifecycle';
import type { CharacterVisualReferenceChange } from '../services/characterVisualReferencePlan';
import { isNativeMediaResultArtifact } from '../services/ai/nativeMedia/nativeMediaDisplay';

export interface HistoryEntry {
  nodes: Node<BaseNodeData>[];
  edges: Edge[];
  groups: NodeGroup[];
  /** 本检查点之后的一次角色引用修改；普通布局历史仍保留最新提示词。 */
  characterVisualChanges?: readonly CharacterVisualReferenceChange[];
}

const MAX_HISTORY = 50;
// 电影的手动同步、导出共用 filePath。撤销一次同时恢复导演输出与新建的视频节点。
const CINEMA_MEDIA_KEYS = ['imageUrl', 'thumbnailUrl', 'directorCaptureUrls', 'directorCaptureFilePaths', 'videoUrl', 'filePath'] as const satisfies readonly (keyof BaseNodeData)[];
const ANIMATION_MEDIA_KEYS = ['imageUrl', 'thumbnailUrl', 'sourceUrl', 'filePath', 'fileName', 'imageWidth', 'imageHeight'] as const satisfies readonly (keyof BaseNodeData)[];
const STRUCTURAL_NODE_DATA_KEYS = [
  'groupId',
  'storyboardCols',
  'storyboardRows',
  'storyboardRowPositions',
  'storyboardColPositions',
  'storyboardExtracted',
  'storyboardOverrides',
  'shotlistRows',
  'shotlistCinematography',
  'cameraSettings',
  'shotlistColumns',
  'shotlistColumnWidths',
  'shotlistColumnRatios',
  'shotlistScriptSource',
  'shotlistProductionSource',
  'characterLibraryLinks',
  'comfyRefmods',
  'comfyH3MemoryPreset',
  'hiddenByCharacterLibrary',
  'note',
  'animationSheet',
  'animationProcessing',
  'animationEdits',
  'animationFps',
  'animationLoop',
  'directorRuntimeKind',
  'directorPrevisScene',
  'directorCinemaScene',
  'webPreview',
  'directorCinemaPrompt',
  'directorCinemaModel',
  'directorCinemaProvider',
  'directorPrevisPrompt',
  'directorPrevisModel',
  'directorPrevisProvider',
  'aiApp',
] as const satisfies readonly (keyof BaseNodeData)[];
const LAYOUT_NODE_DATA_KEYS = [
  'nodeWidth',
  'nodeHeight',
  'displayLabel',
] as const satisfies readonly (keyof BaseNodeData)[];
const IMAGE_LAYOUT_NODE_DATA_KEYS = [...LAYOUT_NODE_DATA_KEYS, 'aspectRatio'] as const;

/** 缓存只认不可变对象身份；弱键随历史淘汰和项目切换释放，不按节点 ID 跨项目复用。 */
function cachedHistoryMap<T extends object, R>(project: (item: T) => R) {
  const items = new WeakMap<T, R>();
  const arrays = new WeakMap<T[], R[]>();
  const get = (item: T): R => {
    if (items.has(item)) return items.get(item)!;
    const value = project(item);
    items.set(item, value);
    return value;
  };
  return {
    items, get,
    map: (source: T[]): R[] => {
      const cached = arrays.get(source);
      if (cached) return cached;
      const result = source.map(get);
      arrays.set(source, result);
      return result;
    },
  };
}

function cloneNode(node: Node<BaseNodeData>): Node<BaseNodeData> {
  return { ...node, position: { ...node.position }, data: { ...node.data },
    style: node.style ? { ...node.style } : node.style };
}

function cloneEdge(edge: Edge): Edge {
  return { ...edge, data: edge.data ? { ...edge.data } : edge.data,
    style: edge.style ? { ...edge.style } : edge.style };
}

const snapshotNodes = cachedHistoryMap((node: Node<BaseNodeData>) => {
  const snapshot = cloneNode(node);
  // 比较阶段已有的投影沿用到副本；不保留源节点，也不重复比较未变化节点的字段。
  structuralNodesWithLayout.items.set(snapshot, structuralNodesWithLayout.get(node));
  const structure = structuralNodesWithoutLayout.items.get(node);
  if (structure) structuralNodesWithoutLayout.items.set(snapshot, structure);
  return snapshot;
});
const snapshotEdges = cachedHistoryMap((edge: Edge) => {
  const snapshot = cloneEdge(edge);
  structuralEdges.items.set(snapshot, structuralEdges.get(edge));
  return snapshot;
});
const snapshotGroups = cachedHistoryMap((group: NodeGroup) => ({ ...group, nodeIds: [...group.nodeIds] }));

function createSnapshot(nodes: Node<BaseNodeData>[], edges: Edge[], groups: NodeGroup[]): HistoryEntry {
  return { nodes: snapshotNodes.map(nodes), edges: snapshotEdges.map(edges), groups: snapshotGroups.map(groups) };
}

function applyCharacterVisualHistory(
  nodes: Node<BaseNodeData>[], changes: readonly CharacterVisualReferenceChange[], direction: 'undo' | 'redo',
): Node<BaseNodeData>[] {
  const byId = new Map(changes.map((change) => [change.nodeId, change]));
  let changed = false;
  const next = nodes.map((node) => {
    const change = byId.get(node.id);
    if (!change || node.data.status === 'loading' || node.data.mediaTaskState || node.data.videoTaskState) return node;
    const undo = direction === 'undo';
    const expectedPrompt = undo ? change.nextPrompt : change.originalPrompt;
    const expectedVideo = undo ? change.nextVideoReferences : change.originalVideoReferences;
    const patch: Partial<BaseNodeData> = {};
    if (change.promptMatches && node.data.prompt === expectedPrompt) patch.prompt = undo ? change.originalPrompt : change.nextPrompt;
    if (change.videoMatches && isDeepEqual(node.data.videoReferences, expectedVideo)) {
      patch.videoReferences = undo ? change.originalVideoReferences : change.nextVideoReferences;
    }
    if (!Object.keys(patch).length) return node;
    changed = true;
    return { ...node, data: { ...node.data, ...patch } };
  });
  return changed ? next : nodes;
}

function isDeepEqual(
  left: unknown,
  right: unknown,
  seen = new WeakMap<object, object>(),
): boolean {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Object.getPrototypeOf(left) !== Object.getPrototypeOf(right)) return false;

  const seenRight = seen.get(left);
  if (seenRight) return seenRight === right;
  seen.set(left, right);

  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((value, index) => isDeepEqual(value, right[index], seen));
  }

  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord);
  const rightKeys = Object.keys(rightRecord);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) => (
    Object.prototype.hasOwnProperty.call(rightRecord, key)
    && isDeepEqual(leftRecord[key], rightRecord[key], seen)
  ));
}

function getStructuralNodeData(data: BaseNodeData): Partial<BaseNodeData> {
  const structuralData: Partial<BaseNodeData> = {};
  if (data.type === 'ai-animation' || (data.type === 'ai-director' && data.directorRuntimeKind === 'ai-cinema')) {
    const keys = data.type === 'ai-animation' ? ANIMATION_MEDIA_KEYS : CINEMA_MEDIA_KEYS;
    for (const key of keys) structuralData[key] = data[key] as never;
  }
  if ((data.type === 'ai-video' || data.type === 'source-video') && data.shotlistProductionSource?.kind === 'video') {
    structuralData.seedanceDuration = data.seedanceDuration;
  }
  for (const key of STRUCTURAL_NODE_DATA_KEYS) {
    if (Object.prototype.hasOwnProperty.call(data, key)) {
      structuralData[key] = data[key] as never;
    }
  }
  return structuralData;
}

function getNodeDataFields(
  data: BaseNodeData,
  keys: readonly (keyof BaseNodeData)[],
): Partial<BaseNodeData> {
  const fields: Partial<BaseNodeData> = {};
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(data, key)) {
      fields[key] = data[key] as never;
    }
  }
  return fields;
}

function getNodeStyleDimensions(
  node: Node<BaseNodeData>,
): Pick<NonNullable<Node<BaseNodeData>['style']>, 'width' | 'height'> {
  if (node.type === 'group') return getHistoryGroupSize(node);
  const dimensions: Pick<NonNullable<Node<BaseNodeData>['style']>, 'width' | 'height'> = {};
  if (Object.prototype.hasOwnProperty.call(node.style ?? {}, 'width')) {
    dimensions.width = node.style?.width;
  }
  if (Object.prototype.hasOwnProperty.call(node.style ?? {}, 'height')) {
    dimensions.height = node.style?.height;
  }
  return dimensions;
}

function projectStructuralNode(node: Node<BaseNodeData>, includeLayout: boolean) {
  return {
    id: node.id, type: node.type, parentId: node.parentId, extent: node.extent, expandParent: node.expandParent,
    data: getStructuralNodeData(node.data),
    ...(includeLayout || node.type === 'canvas-note' ? {
      position: getGroupLayoutComparisonPosition(node),
      layoutData: getNodeDataFields(node.data, node.data.type === 'ai-image' ? IMAGE_LAYOUT_NODE_DATA_KEYS : LAYOUT_NODE_DATA_KEYS),
      styleDimensions: getNodeStyleDimensions(node),
    } : {}),
  };
}
const structuralNodesWithLayout = cachedHistoryMap((node: Node<BaseNodeData>) => projectStructuralNode(node, true));
const structuralNodesWithoutLayout = cachedHistoryMap((node: Node<BaseNodeData>) => projectStructuralNode(node, false));
const structuralEdges = cachedHistoryMap((edge: Edge) => ({
  id: edge.id, source: edge.source, target: edge.target, sourceHandle: edge.sourceHandle,
  targetHandle: edge.targetHandle, type: edge.type,
}));
const structuralSnapshots = new WeakMap<HistoryEntry, unknown>();
const structuralSnapshotsWithoutLayout = new WeakMap<HistoryEntry, unknown>();

function getStructuralSnapshot(entry: HistoryEntry, includeLayout = true): unknown {
  const cache = includeLayout ? structuralSnapshots : structuralSnapshotsWithoutLayout;
  const cached = cache.get(entry);
  if (cached) return cached;
  const projection = {
    nodes: (includeLayout ? structuralNodesWithLayout : structuralNodesWithoutLayout).map(entry.nodes),
    edges: structuralEdges.map(entry.edges), groups: entry.groups,
  };
  cache.set(entry, projection);
  return projection;
}

function isInitialVideoFit(before: BaseNodeData, after: BaseNodeData): boolean {
  if ((before.type !== 'ai-video' && before.type !== 'source-video') || before.type !== after.type
    || !before.videoUrl || before.videoUrl !== after.videoUrl || before.filePath !== after.filePath
    || before.artifactId !== after.artifactId || before.videoWidth || before.videoHeight) return false;
  const { videoWidth, videoHeight } = after;
  if (!videoWidth || !videoHeight || videoWidth <= 0 || videoHeight <= 0
    || !Number.isFinite(videoWidth) || !Number.isFinite(videoHeight)) return false;
  const fitted = fitVideoNodeToShortSide(videoWidth, videoHeight, before.nodeWidth, before.nodeHeight);
  return fitted.nodeWidth === after.nodeWidth && fitted.nodeHeight === after.nodeHeight;
}

/** 第一个参数是检查点或等待前的状态。只容许同一视频初次加载时按原短边自动适配。 */
function isSameStructure(before: HistoryEntry, current: HistoryEntry): boolean {
  const target = getStructuralSnapshot(current);
  if (isDeepEqual(getStructuralSnapshot(before), target)) return true;
  if (before.nodes === current.nodes || before.nodes.length !== current.nodes.length) return false;

  let fitted: HistoryEntry['nodes'] | undefined;
  for (let i = 0; i < before.nodes.length; i++) {
    const node = before.nodes[i];
    const next = current.nodes[i];
    if (node === next) continue;
    if (node.id !== next.id || node.type !== next.type) return false;
    const { nodeWidth, nodeHeight } = next.data;
    if (node.data.nodeWidth === nodeWidth && node.data.nodeHeight === nodeHeight) continue;
    if (!isInitialVideoFit(node.data, next.data)) return false;
    fitted ??= before.nodes.slice();
    fitted[i] = { ...node, data: { ...node.data, nodeWidth, nodeHeight } };
  }
  return !!fitted && isDeepEqual(getStructuralSnapshot({ ...before, nodes: fitted }), target);
}

function isSameStructureIgnoringLayout(left: HistoryEntry, right: HistoryEntry): boolean {
  return isDeepEqual(
    getStructuralSnapshot(left, false),
    getStructuralSnapshot(right, false),
  );
}

function restoreNodeStyleDimensions(
  target: Node<BaseNodeData>,
  current: Node<BaseNodeData>,
): Node<BaseNodeData>['style'] {
  const style = { ...(current.style ?? {}) };
  for (const key of ['width', 'height'] as const) {
    if (Object.prototype.hasOwnProperty.call(target.style ?? {}, key)) {
      style[key] = target.style?.[key];
    } else {
      delete style[key];
    }
  }
  return Object.keys(style).length > 0 ? style : undefined;
}

function restoreStructuralNode(
  target: Node<BaseNodeData>,
  current: Node<BaseNodeData> | undefined,
  restoreLayout: boolean,
): Node<BaseNodeData> {
  if (!current) {
    const restored = cloneNode(target);
    restored.position = getGroupLayoutPosition(target);
    delete restored.data.groupLayoutOffsetX;
    delete restored.data.groupLayoutOffsetY;
    return restored;
  }

  if (target.type === 'canvas-note') {
    const data = { ...current.data, ...target.data };
    delete data.groupLayoutOffsetX;
    delete data.groupLayoutOffsetY;
    if (current.data.groupCollapseLayout) data.groupCollapseLayout = current.data.groupCollapseLayout;
    else delete data.groupCollapseLayout;
    return {
      ...target,
      selected: current.selected,
      dragging: false,
      measured: current.measured,
      data,
      position: getGroupLayoutPosition(target),
      style: target.style ? { ...target.style } : target.style,
    };
  }

  const data = { ...current.data };
  if (target.data.type === 'ai-app') data.label = target.data.label;
  if (target.data.type === 'ai-animation' || (target.data.type === 'ai-director'
    && target.data.directorRuntimeKind === 'ai-cinema' && current.data.directorRuntimeKind === 'ai-cinema')) {
    const keys = target.data.type === 'ai-animation' ? ANIMATION_MEDIA_KEYS : CINEMA_MEDIA_KEYS;
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(target.data, key)) data[key] = target.data[key] as never;
      else delete data[key];
    }
  }
  const targetShotSource = target.data.shotlistProductionSource;
  const currentShotSource = current.data.shotlistProductionSource;
  const videoShotSource = (target.data.type === 'ai-video' || target.data.type === 'source-video')
    && (targetShotSource?.kind === 'video' || currentShotSource?.kind === 'video');
  if (videoShotSource) {
    if (Object.prototype.hasOwnProperty.call(target.data, 'seedanceDuration')) {
      data.seedanceDuration = target.data.seedanceDuration;
    } else {
      delete data.seedanceDuration;
    }
    // 镜头引用和其时长是一项结构操作；普通布局撤销仍保留独立的文案编辑。
    if (targetShotSource?.nodeId !== currentShotSource?.nodeId || targetShotSource?.rowId !== currentShotSource?.rowId
      || targetShotSource?.kind !== currentShotSource?.kind) {
      if (Object.prototype.hasOwnProperty.call(target.data, 'prompt')) data.prompt = target.data.prompt;
      else delete data.prompt;
    }
  }
  for (const key of STRUCTURAL_NODE_DATA_KEYS) {
    // 结构撤销不恢复模型选择；旧图的槽位覆盖不能随引用移植到当前工作流。
    if (key === 'comfyRefmods' && (target.data.workflowId !== current.data.workflowId
      || target.data.provider !== current.data.provider || target.data.model !== current.data.model)) continue;
    if (Object.prototype.hasOwnProperty.call(target.data, key)) {
      data[key] = target.data[key] as never;
    } else {
      delete data[key];
    }
  }
  if (restoreLayout) {
    const keepVideoSize = isInitialVideoFit(target.data, current.data);
    for (const key of target.data.type === 'ai-image' ? IMAGE_LAYOUT_NODE_DATA_KEYS : LAYOUT_NODE_DATA_KEYS) {
      if (keepVideoSize && (key === 'nodeWidth' || key === 'nodeHeight')) continue;
      // 旧快照未保存生成比例，不能把当前已确认的参数清空。
      if (key === 'aspectRatio' && !Object.hasOwn(target.data, key)) continue;
      if (Object.prototype.hasOwnProperty.call(target.data, key)) {
        data[key] = target.data[key] as never;
      } else {
        delete data[key];
      }
    }
  }
  const parentChanged = current.parentId !== target.parentId;
  const restorePosition = restoreLayout || parentChanged;
  const position = restorePosition ? getGroupLayoutPosition(target) : { ...current.position };
  // 同层冻结节点不会参与后续重投影，须将当前冻结偏移保留在历史用户位置上。
  const frozen = !parentChanged && (current.draggable === false || current.hidden || current.data.hiddenByCharacterLibrary);
  if (restorePosition) {
    if (frozen) {
      position.x += getGroupLayoutOffsetX(current);
      position.y += getGroupLayoutOffsetY(current);
    } else {
      // 其他节点先还原为用户布局，再在整张图恢复后统一重投影。
      delete data.groupLayoutOffsetX;
      delete data.groupLayoutOffsetY;
    }
  }
  const expandedSize = restoreLayout && target.type === 'group' ? getHistoryGroupSize(target) : undefined;
  const visibleSize = expandedSize && (current.data.groupCollapsed ? COLLAPSED_GROUP_SIZE : expandedSize);
  // 保留当前开合状态；真实缩放撤销后，收起的分组下次展开也要使用还原后的尺寸。
  if (expandedSize) data.groupExpandedSize = expandedSize;
  return {
    ...current,
    type: target.type,
    parentId: target.parentId,
    extent: target.extent,
    expandParent: target.expandParent,
    position,
    style: visibleSize ? { ...current.style, ...visibleSize }
      : restoreLayout ? restoreNodeStyleDimensions(target, current) : current.style,
    ...(visibleSize ? {
      width: visibleSize.width,
      height: visibleSize.height,
      measured: target.measured ? { ...target.measured, ...visibleSize } : undefined,
    } : {}),
    data,
  };
}

function restoreStructuralSnapshot(
  target: HistoryEntry,
  current: HistoryEntry,
): HistoryEntry {
  const currentNodes = new Map(current.nodes.map((node) => [node.id, node]));
  const currentEdges = new Map(current.edges.map((edge) => [edge.id, edge]));
  const restoreLayout = isSameStructureIgnoringLayout(target, current);
  const targetMembers = new Map(target.groups.map((group) => [group.id, group.nodeIds]));
  const currentMembers = new Map(current.groups.map((group) => [group.id, group.nodeIds]));
  const layoutGroups = new Set<string>();
  const relocatedGroups = new Set<string>();
  for (const node of target.nodes) {
    if (node.type !== 'group') continue;
    const groupId = node.data.groupId;
    // 只把成员变化的容器与归属一起还原，其他分组仍保留独立布局。
    const membersChanged = typeof groupId === 'string'
      && !isDeepEqual(targetMembers.get(groupId), currentMembers.get(groupId));
    if (!restoreLayout && !membersChanged) continue;
    layoutGroups.add(node.id);
    const previous = currentNodes.get(node.id);
    const targetPosition = getGroupLayoutComparisonPosition(node);
    const previousPosition = previous && getGroupLayoutComparisonPosition(previous);
    if (previousPosition
      && (targetPosition.x !== previousPosition.x || targetPosition.y !== previousPosition.y)) {
      relocatedGroups.add(node.id);
    }
  }
  const restoredNodes = target.nodes.map((node) => restoreStructuralNode(
    node,
    currentNodes.get(node.id),
    // 左／上边缩放会反向调整已有子节点坐标，须随父框一起还原。
    restoreLayout || layoutGroups.has(node.id)
      || (node.parentId !== undefined && relocatedGroups.has(node.parentId)),
  ));
  const returningNodes = new Set(restoredNodes.filter((node) => (
    !currentNodes.has(node.id) || currentNodes.get(node.id)?.parentId !== node.parentId
  )).map((node) => node.id));
  const targetNodes = new Map(target.nodes.map((node) => [node.id, node]));
  const restoredById = new Map(restoredNodes.map((node) => [node.id, node]));
  const validVertical = (vertical: NonNullable<BaseNodeData['groupCollapseLayout']>['vertical']) => vertical === undefined
    || !!vertical && Number.isFinite(vertical.deltaY) && Array.isArray(vertical.nodeIds)
      && (vertical.expandedNodeIds === undefined || Array.isArray(vertical.expandedNodeIds));
  const nodesWithLayouts = restoredNodes.map((node) => {
    if (node.type !== 'group' || !returningNodes.size) return node;
    const targetNode = targetNodes.get(node.id);
    const targetLayout = targetNode?.data.groupCollapseLayout;
    if (!targetLayout || !Array.isArray(targetLayout.nodeIds)
      || (targetLayout.expandedNodeIds !== undefined && !Array.isArray(targetLayout.expandedNodeIds))
      || !validVertical(targetLayout.vertical)
      || !Number.isFinite(targetLayout.deltaX) || targetLayout.parentId !== node.parentId) return node;
    const sourceReturning = returningNodes.has(node.id);
    const currentLayout = node.data.groupCollapseLayout;
    const layout = sourceReturning ? targetLayout
      : currentLayout && Array.isArray(currentLayout.nodeIds) && Number.isFinite(currentLayout.deltaX)
        && (currentLayout.expandedNodeIds === undefined || Array.isArray(currentLayout.expandedNodeIds))
        && validVertical(currentLayout.vertical)
        && currentLayout.parentId === node.parentId
        ? currentLayout : { ...targetLayout, nodeIds: [], expandedNodeIds: [],
          ...(targetLayout.vertical ? { vertical: { ...targetLayout.vertical, nodeIds: [], expandedNodeIds: [] } } : {}),
        };
    const members = new Set(layout.nodeIds);
    const expandedMembers = new Set(layout.expandedNodeIds ?? []);
    const vertical = layout.vertical ?? (targetLayout.vertical
      ? { ...targetLayout.vertical, nodeIds: [], expandedNodeIds: [] } : undefined);
    const verticalMembers = new Set(vertical?.nodeIds ?? []);
    const verticalExpandedMembers = new Set(vertical?.expandedNodeIds ?? []);
    for (const id of targetLayout.nodeIds) {
      if (returningNodes.has(id) && restoredById.get(id)?.parentId === node.parentId) members.add(id);
    }
    for (const id of targetLayout.expandedNodeIds ?? []) {
      if (returningNodes.has(id) && restoredById.get(id)?.parentId === node.parentId) expandedMembers.add(id);
    }
    for (const id of targetLayout.vertical?.nodeIds ?? []) {
      if (returningNodes.has(id) && restoredById.get(id)?.parentId === node.parentId) verticalMembers.add(id);
    }
    for (const id of targetLayout.vertical?.expandedNodeIds ?? []) {
      if (returningNodes.has(id) && restoredById.get(id)?.parentId === node.parentId) verticalExpandedMembers.add(id);
    }
    if (!sourceReturning && members.size === layout.nodeIds.length
      && expandedMembers.size === (layout.expandedNodeIds?.length ?? 0)
      && verticalMembers.size === (layout.vertical?.nodeIds.length ?? 0)
      && verticalExpandedMembers.size === (layout.vertical?.expandedNodeIds?.length ?? 0)) return node;
    // 换/脱组会解除展示关系；撤销只接回本次回到原层的节点，其他浏览状态沿用当前记录。
    return { ...node, data: { ...node.data,
      groupCollapseLayout: { ...layout, nodeIds: [...members],
        ...(expandedMembers.size ? { expandedNodeIds: [...expandedMembers] } : {}),
        ...(vertical ? { vertical: { ...vertical, nodeIds: [...verticalMembers],
          ...(verticalExpandedMembers.size ? { expandedNodeIds: [...verticalExpandedMembers] } : {}),
        } } : {}),
      },
    } };
  });
  return {
    nodes: reconcileGroupLayoutOffsets(nodesWithLayouts),
    edges: target.edges.map((edge) => {
      const currentEdge = currentEdges.get(edge.id);
      return currentEdge
        ? {
            ...currentEdge,
            source: edge.source,
            target: edge.target,
            sourceHandle: edge.sourceHandle,
            targetHandle: edge.targetHandle,
            type: edge.type,
          }
        : cloneEdge(edge);
    }),
    groups: target.groups.map((group) => ({ ...group, nodeIds: [...group.nodeIds] })),
  };
}

let historyTransitionQueue: Promise<void> = Promise.resolve();

function enqueueHistoryTransition(operation: () => Promise<boolean>): Promise<boolean> {
  const result = historyTransitionQueue.then(operation, operation);
  historyTransitionQueue = result.then(() => undefined, () => undefined);
  return result;
}

function appendHistoryCheckpoint(
  state: Pick<AppState, 'nodes' | 'edges' | 'groups' | 'history' | 'historyIndex'>,
  characterVisualChanges?: readonly CharacterVisualReferenceChange[],
  refreshImportedMedia = false,
) {
  const { nodes, edges, groups, history, historyIndex } = state;
  // 撤销／重做后当前画布对应 index + 1 的已恢复检查点，纯展示提交不能截断剩余重做。
  const restoredCheckpoint = history[historyIndex + 1]?.characterVisualChanges ? undefined : history[historyIndex + 1];
  const previous = restoredCheckpoint ?? (historyIndex >= 0 ? history[Math.min(historyIndex, history.length - 1)] : undefined);
  if (!characterVisualChanges?.length && previous && !previous.characterVisualChanges
    && !history[historyIndex + 1]?.characterVisualChanges && isSameStructure(previous, { nodes, edges, groups })) {
    if (!refreshImportedMedia) return;
    // 结构相同的旧检查点可能仍是 loading 占位。替换基线，避免多出一次空撤销。
    const index = restoredCheckpoint ? historyIndex + 1 : historyIndex;
    return { history: [...history.slice(0, index), createSnapshot(nodes, edges, groups)], historyIndex: index };
  }
  const snapshot = createSnapshot(nodes, edges, groups);
  if (characterVisualChanges?.length) snapshot.characterVisualChanges = structuredClone(characterVisualChanges);
  // 真实修改发生后保留恢复基线，使新分支仍能撤销回该检查点。
  const newHistory = history.slice(0, historyIndex + (restoredCheckpoint ? 2 : 1));
  newHistory.push(snapshot);
  if (newHistory.length > MAX_HISTORY) newHistory.shift();
  return { history: newHistory, historyIndex: newHistory.length - 1 };
}

export interface HistorySlice {
  history: HistoryEntry[];
  historyIndex: number;
  undo: (options?: { isCurrent?: () => boolean }) => Promise<boolean>;
  redo: () => Promise<boolean>;
  commitToHistory(options: { refreshImportedMedia: true }): void;
  commitToHistory(): void;
  commitCharacterVisualHistory: (changes: readonly CharacterVisualReferenceChange[]) => void;
}

export const createHistorySlice: StateCreator<AppState, [], [], HistorySlice> = (set, get, api) => {
  let stopWatchingRestore: (() => void) | undefined;
  function inCurrentProject(operation: (isCurrent: () => boolean) => Promise<boolean>) {
    const { currentProjectId, getProjectSessionToken } = get();
    const session = getProjectSessionToken?.();
    const isCurrent = () => get().currentProjectId === currentProjectId && getProjectSessionToken?.() === session;
    return enqueueHistoryTransition(() => isCurrent() ? operation(isCurrent) : Promise.resolve(false));
  }
  return {
  history: [],
  historyIndex: -1,

  undo: (options) => inCurrentProject(async (isCurrent) => {
    if (options?.isCurrent?.() === false) return false;
    // 删除会在退场动画结束后落状态。先等待，确保捕获到真实的删除后状态，避免回调覆盖撤销结果。
    await waitForPendingNodeExits();
    // 文件暂存不等动画，必须单独等：还原跑在暂存前面的话，文件会在节点复活之后才进 .trash
    await fileService.waitForPendingNodeFileDeletions();

    if (!isCurrent() || options?.isCurrent?.() === false) return false;
    const beforeImport = get();
    const imports = hasPendingCanvasMediaImport(beforeImport)
      && pendingNodeMediaImports(beforeImport.currentProjectId, new Set(beforeImport.nodes.map((node) => node.id)));
    if (imports) {
      // 等到占位节点取得文件路径再保存重做快照；新操作或切换项目立即释放历史队列。
      const sameHistory = () => isCurrent() && options?.isCurrent?.() !== false
        && get().history === beforeImport.history && get().historyIndex === beforeImport.historyIndex;
      let cancelled!: () => void;
      const changed = new Promise<false>((resolve) => { cancelled = () => resolve(false); });
      const unsubscribe = api.subscribe(() => { if (!sameHistory()) cancelled(); });
      try { if (await Promise.race([imports, changed]) === false) return false; } finally { unsubscribe(); }
      if (!sameHistory() || !isSameStructureIgnoringLayout(beforeImport, get())) return false;
    }

    const { historyIndex, history, nodes, edges, groups, currentProjectId } = get();
    if (history.length === 0) return false;

    const current = createSnapshot(nodes, edges, groups);
    const restoredCheckpoint = history[historyIndex + 1];
    const changedSinceRestore = restoredCheckpoint && !restoredCheckpoint.characterVisualChanges
      && !isSameStructure(restoredCheckpoint, current);
    if (historyIndex < 0 && !changedSinceRestore) return false;
    let checkpointIndex = Math.min(historyIndex + (changedSinceRestore ? 1 : 0), history.length - 1);
    // 兼容少数在操作结束后额外提交的快照，撤销时跳过与当前画布完全相同的记录。
    while (checkpointIndex >= 0 && !history[checkpointIndex].characterVisualChanges && isSameStructure(history[checkpointIndex], current)) {
      checkpointIndex -= 1;
    }
    if (checkpointIndex < 0) {
      // Agent checkpoints may intentionally contain byte-for-byte identical snapshots.
      if (historyIndex >= 0 && isDeepEqual(history[historyIndex], current)) {
        set({ historyIndex: historyIndex - 1 });
        return true;
      }
      set({ historyIndex: -1 });
      return false;
    }

    const entry = history[checkpointIndex];
    if (entry.characterVisualChanges) {
      const updated = applyCharacterVisualHistory(nodes, entry.characterVisualChanges, 'undo');
      set({ nodes: updated, historyIndex: checkpointIndex - 1 });
      if (updated !== nodes) get().incrementRevision();
      return updated !== nodes;
    }
    const nextHistory = [...history];
    const redoEntryIndex = checkpointIndex + 1;
    if (!nextHistory[redoEntryIndex] || !isSameStructure(nextHistory[redoEntryIndex], current)) {
      nextHistory.splice(redoEntryIndex, nextHistory.length - redoEntryIndex, current);
    } else if (!nextHistory[redoEntryIndex].characterVisualChanges && (imports
      || nextHistory[redoEntryIndex].nodes.some((node, index) => node.data.role === 'source'
        && node.data.status === 'loading' && current.nodes[index].data.status !== 'loading'))) {
      // 连续拖入时，上一个源节点的占位可能已在既有分支中，哪怕复制此刻已经结束。
      nextHistory[redoEntryIndex] = current;
    }

    // Restore files BEFORE updating state so React renders with files already on disk.
    const currentNodeIds = new Set(nodes.map((node) => node.id));
    const currentGroupIds = new Set(groups.map((group) => group.id));
    const revivedFolders = await fileService.resolveGroupUndoTrashPaths(
      entry.groups.filter((group) => !currentGroupIds.has(group.id)).map((group) => group.name),
      currentProjectId,
    );
    const restorePath = async (path: string): Promise<boolean> => {
      const latest = get();
      if (!isCurrent() || options?.isCurrent?.() === false || latest.history !== history
        || latest.historyIndex !== historyIndex) return false;
      const outcome = await fileService.restoreUndoTrashForHistory(path, currentProjectId);
      if (outcome !== 'occupied' && outcome !== 'failed') return true;
      if (isCurrent() && options?.isCurrent?.() !== false) {
        const name = path.split(/[/\\]/).at(-1) ?? '';
        get().showToast(outcome === 'occupied'
          ? t('无法撤销，请移走项目中占用原位置的「{name}」后重试', { name })
          : t('无法还原「{name}」，请检查项目目录后重试撤销', { name }), 'error');
      }
      return false;
    };
    // 先还原父目录；发生冲突时保持历史游标，已经还原的条目下次视为原位文件。
    for (const folder of revivedFolders) if (!await restorePath(folder)) return false;
    if (get().projectExecutionContext?.kind === 'canvas') {
      for (const node of entry.nodes) {
        if (currentNodeIds.has(node.id) || !(node.type === 'ai-image' || isGeneratedVideoForTrash(node)) || !isNativeMediaResultArtifact(node.data.artifactId)
          || typeof node.data.artifactId !== 'string') continue;
        try {
          const { restoreNativeGeneratedMediaFromTrash } = await import('../services/fs/trash');
          await restoreNativeGeneratedMediaFromTrash(get, node.data.artifactId, () => isCurrent() && options?.isCurrent?.() !== false
            && get().history === history && get().historyIndex === historyIndex, node.data.relativePath);
        } catch {
          if (isCurrent()) get().showToast(node.type === 'ai-video' ? t('无法恢复回收站中的生成视频，请检查原位置后重试')
            : t('无法恢复回收站中的生成图片，请检查原位置后重试'), 'error');
          return false;
        }
      }
    }
    const revivedPathGroups = await Promise.all(entry.nodes.map((node) => (
      currentNodeIds.has(node.id)
        ? Promise.resolve([])
        : fileService.resolveNodeUndoTrashPaths(node.data, currentProjectId)
    )));
    const revivedPaths = [...new Set(revivedPathGroups.flat())];
    if (revivedPaths.length > 0) {
      for (const path of revivedPaths) if (!await restorePath(path)) return false;
      // 节点复活但文件没回来时，界面上只会表现为"打不开"，必须明说，别让用户以为撤销成功了
      void Promise.all(revivedPaths.map((filePath) => fileService.isFileMissing(filePath)))
        .then((missing) => {
          const lost = missing.filter(Boolean).length;
          if (lost > 0) get().showToast(t('已撤销，但 {count} 个媒体文件未能还原', { count: lost }), 'error');
        })
        .catch(() => {});
    }

    const latest = get();
    const latestSnapshot = createSnapshot(latest.nodes, latest.edges, latest.groups);
    if (!isCurrent() || options?.isCurrent?.() === false || latest.history !== history
      || latest.historyIndex !== historyIndex || !isSameStructure(current, latestSnapshot)) return false;

    const restored = restoreStructuralSnapshot(entry, latestSnapshot);
    set({
      nodes: restored.nodes,
      edges: restored.edges,
      groups: restored.groups,
      history: nextHistory,
      historyIndex: checkpointIndex - 1,
    });
    return true;
  }),

  redo: () => inCurrentProject(async (isCurrent) => {
    await waitForPendingNodeExits();
    if (!isCurrent()) return false;

    const { historyIndex, history, nodes, edges, groups, currentProjectId } = get();
    const referenceChanges = history[historyIndex + 1]?.characterVisualChanges;
    if (referenceChanges) {
      const updated = applyCharacterVisualHistory(nodes, referenceChanges, 'redo');
      set({ nodes: updated, historyIndex: historyIndex + 1 });
      if (updated !== nodes) get().incrementRevision();
      return updated !== nodes;
    }
    const current = createSnapshot(nodes, edges, groups);
    const restoredCheckpoint = history[historyIndex + 1];
    if (restoredCheckpoint && !restoredCheckpoint.characterVisualChanges && !isSameStructure(restoredCheckpoint, current)) {
      // 动作前的重复提交可能只保留了基线；真实修改后旧分支不能覆盖新画布。
      set({ history: history.slice(0, historyIndex + 2), historyIndex: historyIndex + 1 });
      return false;
    }
    let targetIndex = historyIndex + 2;
    while (targetIndex < history.length && isSameStructure(history[targetIndex], current)) {
      targetIndex += 1;
    }
    if (targetIndex >= history.length) return false;

    const entry = history[targetIndex];
    const targetNodeIds = new Set(entry.nodes.map((node) => node.id));
    const projectId = currentProjectId;
    const keepReferences = new Set<string>();
    entry.nodes.forEach((node) => {
      fileService.collectNodeFileReferences(node.data).forEach((reference) => keepReferences.add(reference));
    });
    get().messages.forEach((message) => {
      const filePath = message.mediaResult?.filePath;
      if (filePath) keepReferences.add(filePath);
    });
    const removedNodes = nodes.filter((node) => !targetNodeIds.has(node.id));
    removedNodes.filter((node) => node.data.artifactId).forEach((node) => {
      fileService.collectNodeFileReferences(node.data).forEach((path) => keepReferences.add(path));
    });
    const latest = get();
    const latestSnapshot = createSnapshot(latest.nodes, latest.edges, latest.groups);
    if (!isCurrent() || latest.history !== history
      || latest.historyIndex !== historyIndex || !isSameStructure(current, latestSnapshot)) return false;

    // 先同步提交重做。文件移动后再因布局或历史变化放弃提交，会让仍在画布上的节点丢失原件。
    const restored = restoreStructuralSnapshot(entry, latestSnapshot);
    set({
      nodes: restored.nodes,
      edges: restored.edges,
      groups: restored.groups,
      historyIndex: targetIndex - 1,
    });
    const removedIds = new Set(removedNodes.map((node) => node.id));
    const stillRemoved = () => isCurrent() && !get().nodes.some((node) => removedIds.has(node.id));
    await fileService.deleteNodeFiles(
      removedNodes.filter((node) => !node.data.artifactId).map((node) => node.data), keepReferences, projectId,
      fileService.deletedGroupFolderNames(groups, removedIds),
      createNodeFileDeletionContext(get, nodes, removedIds, projectId, stillRemoved),
    );
    if (removedNodes.length === 1 && stillRemoved() && get().projectExecutionContext?.kind === 'canvas'
      && (isGeneratedVideoForTrash(removedNodes[0])
        || removedNodes[0].type === 'ai-image' && isNativeMediaResultArtifact(removedNodes[0].data.artifactId))) {
      await recycleDeletedGeneration(get, removedNodes[0], stillRemoved);
    }
    return true;
  }),

  commitToHistory: (options?: { refreshImportedMedia: true }) => {
    stopWatchingRestore?.();
    stopWatchingRestore = undefined;
    set((state) => {
      const patch = appendHistoryCheckpoint(state, undefined, options?.refreshImportedMedia === true);
      const checkpoint = state.history[state.historyIndex + 1];
      if (!patch && checkpoint && !checkpoint.characterVisualChanges && state.history[state.historyIndex + 2]) {
        // 动作前的重复提交先保留 redo；真实结构变化后再复用基线，让界面立即可以撤销新动作。
        const unsubscribe = api.subscribe((next) => {
          const sameBranch = next.history === state.history && next.historyIndex === state.historyIndex
            && next.currentProjectId === state.currentProjectId && next.commitToHistory === state.commitToHistory;
          if (sameBranch && isSameStructure(checkpoint, next)) return;
          unsubscribe();
          stopWatchingRestore = undefined;
          if (sameBranch) set({ history: state.history.slice(0, state.historyIndex + 2), historyIndex: state.historyIndex + 1 });
        });
        stopWatchingRestore = unsubscribe;
      }
      return patch ?? state;
    });
  },
  commitCharacterVisualHistory: (changes) => set((state) => appendHistoryCheckpoint(state, changes) ?? state),
  };
};
