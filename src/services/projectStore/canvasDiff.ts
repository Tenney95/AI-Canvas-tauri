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

function diffEntityCollection<T extends IdentifiedEntity>(
  prevList: readonly T[],
  nextList: readonly T[],
  replaceAll: boolean,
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
    if (previous === item) continue;
    if (previous !== undefined && configValuesEqual(previous, item)) continue;
    upserted.push({ id: item.id, payloadJson: JSON.stringify(item) });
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
  previous: Pick<CanvasDocument, 'nodes' | 'edges' | 'groups'> | null;
  next: Pick<CanvasDocument, 'nodes' | 'edges' | 'groups'>;
  replaceAll?: boolean;
}

export function computeCanvasGraphPatch(input: CanvasGraphPatchInput): PatchCanvasGraphOp {
  const full = input.replaceAll === true || input.previous === null;
  const prevNodes = (input.previous?.nodes ?? []) as IdentifiedEntity[];
  const prevEdges = (input.previous?.edges ?? []) as IdentifiedEntity[];
  const prevGroups = (input.previous?.groups ?? []) as IdentifiedEntity[];
  const nextNodes = (input.next.nodes ?? []) as IdentifiedEntity[];
  const nextEdges = (input.next.edges ?? []) as IdentifiedEntity[];
  const nextGroups = (input.next.groups ?? []) as IdentifiedEntity[];

  const nodeDiff = diffEntityCollection(prevNodes, nextNodes, full);
  const edgeDiff = diffEntityCollection(prevEdges, nextEdges, full);
  const groupDiff = diffEntityCollection(prevGroups, nextGroups, full);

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
