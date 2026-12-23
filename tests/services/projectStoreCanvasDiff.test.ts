import { describe, expect, it } from 'vitest';
import { computeCanvasGraphPatch } from '../../src/services/projectStore/canvasDiff';

function makeNode(index: number, label = `Node ${index}`) {
  return {
    id: `node-${index}`,
    type: 'ai-text',
    position: { x: index * 20, y: index * 10 },
    data: { label, type: 'ai-text', prompt: `Prompt for node ${index}` },
  };
}

function makeEdge(index: number) {
  return {
    id: `edge-${index}`,
    source: `node-${index}`,
    target: `node-${index + 1}`,
  };
}

describe('computeCanvasGraphPatch', () => {
  it('600 节点画布只修改 1 个节点时仅输出 1 条 upsert 且不重写顺序数组', () => {
    const nodes = Array.from({ length: 600 }, (_, i) => makeNode(i));
    const edges = Array.from({ length: 599 }, (_, i) => makeEdge(i));
    const groups = [{ id: 'g-1', name: '镜头组 1', nodeIds: ['node-0', 'node-1'] }];

    const nextNodes = nodes.slice();
    nextNodes[321] = makeNode(321, '已修改节点 321');

    const patch = computeCanvasGraphPatch({
      canvasId: 'c2-11111111-1111-4111-8111-111111111111',
      nextEpoch: 1,
      nextRevision: 5,
      previous: { nodes, edges, groups },
      next: { nodes: nextNodes, edges, groups },
    });

    expect(patch.op).toBe('patchCanvasGraph');
    expect(patch.replaceAll).toBeUndefined();
    expect(patch.upsertedNodes).toHaveLength(1);
    expect(patch.upsertedNodes?.[0].id).toBe('node-321');
    expect(patch.deletedNodeIds).toBeUndefined();
    expect(patch.nodeOrderJson).toBeUndefined();
    expect(patch.upsertedEdges).toBeUndefined();
    expect(patch.edgeOrderJson).toBeUndefined();
    expect(patch.upsertedGroups).toBeUndefined();
    expect(patch.groupOrderJson).toBeUndefined();
    expect(JSON.stringify(patch).length).toBeLessThan(4096);
  });

  it('无改动时返回零 upsert、零删除、零顺序字段', () => {
    const nodes = Array.from({ length: 120 }, (_, i) => makeNode(i));
    const edges = [makeEdge(0)];
    const groups = [{ id: 'g-1', name: '组', nodeIds: ['node-0'] }];

    const patch = computeCanvasGraphPatch({
      canvasId: 'c2-11111111-1111-4111-8111-111111111111',
      nextRevision: 2,
      previous: { nodes, edges, groups },
      next: { nodes: nodes.map((n) => ({ ...n, data: { ...n.data } })), edges, groups },
    });

    expect(patch.upsertedNodes).toBeUndefined();
    expect(patch.deletedNodeIds).toBeUndefined();
    expect(patch.nodeOrderJson).toBeUndefined();
    expect(patch.upsertedEdges).toBeUndefined();
    expect(patch.deletedEdgeIds).toBeUndefined();
    expect(patch.edgeOrderJson).toBeUndefined();
    expect(patch.upsertedGroups).toBeUndefined();
    expect(patch.deletedGroupIds).toBeUndefined();
    expect(patch.groupOrderJson).toBeUndefined();
  });

  it('仅重排顺序时仅下发 nodeOrderJson，不重复序列化节点正文', () => {
    const n0 = makeNode(0);
    const n1 = makeNode(1);
    const n2 = makeNode(2);

    const patch = computeCanvasGraphPatch({
      canvasId: 'c2-11111111-1111-4111-8111-111111111111',
      nextRevision: 3,
      previous: { nodes: [n0, n1, n2], edges: [], groups: [] },
      next: { nodes: [n2, n0, n1], edges: [], groups: [] },
    });

    expect(patch.upsertedNodes).toBeUndefined();
    expect(patch.deletedNodeIds).toBeUndefined();
    expect(patch.nodeOrderJson).toBe(JSON.stringify(['node-2', 'node-0', 'node-1']));
  });

  it('删除节点/连线/分组时精确报告 deletedIds 与新顺序', () => {
    const n0 = makeNode(0);
    const n1 = makeNode(1);
    const e0 = makeEdge(0);
    const g0 = { id: 'g-0', name: 'A', nodeIds: ['node-0'] };

    const patch = computeCanvasGraphPatch({
      canvasId: 'c2-11111111-1111-4111-8111-111111111111',
      nextRevision: 4,
      previous: { nodes: [n0, n1], edges: [e0], groups: [g0] },
      next: { nodes: [n0], edges: [], groups: [] },
    });

    expect(patch.upsertedNodes).toBeUndefined();
    expect(patch.deletedNodeIds).toEqual(['node-1']);
    expect(patch.nodeOrderJson).toBe(JSON.stringify(['node-0']));
    expect(patch.deletedEdgeIds).toEqual(['edge-0']);
    expect(patch.edgeOrderJson).toBe('[]');
    expect(patch.deletedGroupIds).toEqual(['g-0']);
    expect(patch.groupOrderJson).toBe('[]');
  });

  it('首次全量落盘或 replaceAll=true 时下发全部行并标记 replaceAll', () => {
    const nodes = [makeNode(0), makeNode(1)];
    const patch = computeCanvasGraphPatch({
      canvasId: 'c2-11111111-1111-4111-8111-111111111111',
      nextRevision: 1,
      previous: null,
      next: { nodes, edges: [], groups: [] },
    });

    expect(patch.replaceAll).toBe(true);
    expect(patch.upsertedNodes).toHaveLength(2);
    expect(patch.nodeOrderJson).toBe(JSON.stringify(['node-0', 'node-1']));
  });
});
