/**
 * projectStore/canvasDiff — 600+ 节点大画布行级增量保存差异引擎。
 *
 * 相比每 2 秒把整张画布 JSON.stringify 重写一遍：
 * - 先按不可变引用快速短路，仅对变更项序列化；
 * - 仅在 ID 顺序变化时才下发 `nodeOrderJson` / `edgeOrderJson` / `groupOrderJson`；
 * - 修改 600 节点中的 1 个节点时，仅生成 1 条 `upsertedNodes`（~1-3 KB），其余 599 行零序列化、零落盘。
 */
import type { CanvasDocument } from '../../types/project';
import { configValuesEqual } from '../configPatch';
import type { KeyedJsonRow, ProjectWriteOp } from './types';

type PatchCanvasGraphOp = Extract<ProjectWriteOp, { op: 'patchCanvasGraph' }>;
type CanvasGraph = Pick<CanvasDocument, 'nodes' | 'edges' | 'groups'>;

interface IdentifiedEntity {
  id: string;
}

function orderChanged(prev: readonly IdentifiedEntity[], next: readonly IdentifiedEntity[]): boolean {
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (prev[i].id !== next[i].id) return true;
  }
  return false;
}

// 复用基线时必须保留自有键（包括显式 undefined）和数组空位。
// 只对普通数据对象作结构比较，特殊对象仍按 structuredClone 的语义处理。
function sameSnapshotValue(before: unknown, after: unknown): boolean {
  if (Object.is(before, after)) return true;
  if (!before || !after || typeof before !== 'object' || typeof after !== 'object') return false;
  if (Array.isArray(before)) {
    if (!Array.isArray(after) || before.length !== after.length) return false;
  } else if (Object.getPrototypeOf(before) !== Object.prototype || Object.getPrototypeOf(after) !== Object.prototype) {
    return false;
  }
  const keys = Object.keys(before);
  if (keys.length !== Object.keys(after).length) return false;
  for (const key of keys) {
    if (!Object.hasOwn(after, key) || !sameSnapshotValue(
      (before as Record<string, unknown>)[key], (after as Record<string, unknown>)[key],
    )) return false;
  }
  return true;
}

function diffEntityCollection<T extends IdentifiedEntity>(
  prevList: readonly T[],
  nextList: readonly T[],
  replaceAll: boolean,
  snapshot?: unknown[],
): {
  upserted: KeyedJsonRow[];
  deletedIds: string[];
  orderJson?: string;
} {
  if (replaceAll) {
    return {
      upserted: nextList.map((item) => ({ id: item.id, payloadJson: JSON.stringify(item) })),
      deletedIds: [],
      orderJson: JSON.stringify(nextList.map((item) => item.id)),
    };
  }

  const prevById = new Map<string, T>();
  for (const item of prevList) prevById.set(item.id, item);

  const nextIds = new Set<string>();
  const upserted: KeyedJsonRow[] = [];
  for (const item of nextList) {
    nextIds.add(item.id);
    const previous = prevById.get(item.id);
    if (previous !== undefined && (snapshot ? sameSnapshotValue(previous, item) : configValuesEqual(previous, item))) {
      snapshot?.push(previous);
      continue;
    }
    const row = snapshot ? structuredClone(item) : item;
    snapshot?.push(row);
    upserted.push({ id: row.id, payloadJson: JSON.stringify(row) });
  }

  const deletedIds: string[] = [];
  for (const item of prevList) {
    if (!nextIds.has(item.id)) deletedIds.push(item.id);
  }

  const orderJson = orderChanged(prevList, nextList)
    ? JSON.stringify(nextList.map((item) => item.id))
    : undefined;

  return { upserted, deletedIds, orderJson };
}

export interface CanvasGraphPatchInput {
  canvasId: string;
  nextEpoch?: number;
  nextRevision: number;
  previous: CanvasGraph | null;
  next: CanvasGraph;
  replaceAll?: boolean;
}

export function computeCanvasGraphPatch(input: CanvasGraphPatchInput): PatchCanvasGraphOp {
  return buildPatch(input);
}

/** 同步捕获提交内容。previous 必须是仓储私有快照，不能与调用方共享可变引用。 */
export function captureCanvasGraphPatch(input: CanvasGraphPatchInput) {
  // replaceAll 会清空缺失的集合，保存入口必须收到完整的三组数组。
  if (!input.next || !Array.isArray(input.next.nodes) || !Array.isArray(input.next.edges) || !Array.isArray(input.next.groups)) {
    throw new Error('新项目仓储不可用：invalid-identity');
  }
  if (input.previous === null || input.replaceAll) {
    const document = structuredClone(input.next);
    return { document, patch: buildPatch({ ...input, next: document }) };
  }
  const document: CanvasGraph = { nodes: [], edges: [], groups: [] };
  return { document, patch: buildPatch(input, document) };
}

function buildPatch(input: CanvasGraphPatchInput, snapshot?: CanvasGraph): PatchCanvasGraphOp {
  const full = input.replaceAll === true || input.previous === null;
  const prevNodes = (input.previous?.nodes ?? []) as IdentifiedEntity[];
  const prevEdges = (input.previous?.edges ?? []) as IdentifiedEntity[];
  const prevGroups = (input.previous?.groups ?? []) as IdentifiedEntity[];
  const nextNodes = (input.next.nodes ?? []) as IdentifiedEntity[];
  const nextEdges = (input.next.edges ?? []) as IdentifiedEntity[];
  const nextGroups = (input.next.groups ?? []) as IdentifiedEntity[];

  const nodeDiff = diffEntityCollection(prevNodes, nextNodes, full, snapshot?.nodes);
  const edgeDiff = diffEntityCollection(prevEdges, nextEdges, full, snapshot?.edges);
  const groupDiff = diffEntityCollection(prevGroups, nextGroups, full, snapshot?.groups);

  return {
    op: 'patchCanvasGraph',
    canvasId: input.canvasId,
    ...(input.nextEpoch !== undefined ? { nextEpoch: input.nextEpoch } : {}),
    nextRevision: input.nextRevision,
    ...(nodeDiff.orderJson !== undefined ? { nodeOrderJson: nodeDiff.orderJson } : {}),
    ...(edgeDiff.orderJson !== undefined ? { edgeOrderJson: edgeDiff.orderJson } : {}),
    ...(groupDiff.orderJson !== undefined ? { groupOrderJson: groupDiff.orderJson } : {}),
    ...(nodeDiff.upserted.length ? { upsertedNodes: nodeDiff.upserted } : {}),
    ...(nodeDiff.deletedIds.length ? { deletedNodeIds: nodeDiff.deletedIds } : {}),
    ...(edgeDiff.upserted.length ? { upsertedEdges: edgeDiff.upserted } : {}),
    ...(edgeDiff.deletedIds.length ? { deletedEdgeIds: edgeDiff.deletedIds } : {}),
    ...(groupDiff.upserted.length ? { upsertedGroups: groupDiff.upserted } : {}),
    ...(groupDiff.deletedIds.length ? { deletedGroupIds: groupDiff.deletedIds } : {}),
    ...(full ? { replaceAll: true } : {}),
  };
}
