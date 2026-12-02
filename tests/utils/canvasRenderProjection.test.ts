/**
 * canvasRenderProjection — 回归测试：canvas render projection。
 */
import { describe, expect, it } from 'vitest';
import type { Edge, Node, NodeChange } from '@xyflow/react';
import type { BaseNodeData } from '../../src/types';
import { createCanvasNoteData } from '../../src/types/canvasNote';
import { resolveCanvasMentionNodes } from '../../src/components/nodes/shared/mentionEditorSources';
import {
  canAnimateCanvasEdgeFlow,
  createCanvasEdgeProjection,
  createCanvasNodeProjectionCache,
  getCanvasNodeById,
  hydrateCanvasNodeChanges,
  hydrateCanvasNodeData,
  projectCanvasNodesForReactFlow,
  projectSelectedCanvasEdges,
  projectTransientCanvasNode,
  syncCanvasNodeIndex,
} from '../../src/utils/canvasRenderProjection';

function makeNode(
  id: string,
  overrides: Partial<Node<BaseNodeData>> = {},
): Node<BaseNodeData> {
  return {
    id,
    type: 'ai-image',
    position: { x: 0, y: 0 },
    data: {
      label: id,
      type: 'ai-image',
      displayId: 1,
      imageUrl: `data:image/png;base64,${'A'.repeat(4_096)}`,
      output: '不应进入 React Flow 的重数据',
    },
    ...overrides,
  };
}

describe('canvas render projection', () => {
  it('passes expanded group background events through and invalidates the cache when collapsed', () => {
    const cache = createCanvasNodeProjectionCache();
    const group = makeNode('group', { type: 'group', selected: true });
    const expanded = projectCanvasNodesForReactFlow([group], cache)[0];
    expect(expanded.style?.pointerEvents).toBe('none');
    const collapsed = { ...group, data: { ...group.data, groupCollapsed: true } };
    expect(projectCanvasNodesForReactFlow([collapsed], cache)[0].style?.pointerEvents).not.toBe('none');
    expect(projectCanvasNodesForReactFlow([group], cache)[0].style?.pointerEvents).toBe('none');
    expect(group.style?.pointerEvents).toBeUndefined();
  });

  it('keeps full Store data while React Flow receives a lightweight data shell', () => {
    const source = makeNode('far-node', { position: { x: 1_000_000, y: 1_000_000 } });
    const projected = projectCanvasNodesForReactFlow(
      [source],
      createCanvasNodeProjectionCache(),
    )[0];

    expect(projected).not.toBe(source);
    expect(projected.position).toBe(source.position);
    expect(projected.data).toMatchObject({
      label: 'far-node',
      type: 'ai-image',
      displayId: 1,
    });
    expect(projected.data).not.toHaveProperty('imageUrl');
    expect(projected.data).not.toHaveProperty('output');
    expect(source.data.imageUrl).toContain('data:image/png;base64,');
    expect(getCanvasNodeById([source], source.id)?.data).toBe(source.data);

    syncCanvasNodeIndex([]);
    expect(getCanvasNodeById([], source.id)).toBeUndefined();
  });

  it('reuses unchanged geometry projections and hydrates the latest full data by id', () => {
    const cache = createCanvasNodeProjectionCache();
    const source = makeNode('node-a');
    const sibling = makeNode('node-b', { position: { x: 400, y: 0 } });
    const first = projectCanvasNodesForReactFlow([source, sibling], cache);
    const updatedSource = {
      ...source,
      data: {
        ...source.data,
        imageUrl: 'asset://localhost/new-image.png',
        status: 'success' as const,
      },
    };
    const second = projectCanvasNodesForReactFlow([updatedSource, sibling], cache);

    expect(second).toBe(first);
    expect(second[0]).toBe(first[0]);
    expect(second[1]).toBe(first[1]);
    expect(hydrateCanvasNodeData(second[0], [updatedSource, sibling]).data).toBe(updatedSource.data);

    const movedSource = { ...updatedSource, position: { x: 120, y: 80 } };
    const third = projectCanvasNodesForReactFlow([movedSource, sibling], cache);
    expect(third[0]).not.toBe(second[0]);
    expect(third[0].position).toEqual({ x: 120, y: 80 });
    expect(third[1]).toBe(second[1]);
  });

  it('restores full Store data before a React Flow replace change is applied', () => {
    const source = makeNode('replace-source');
    const projected = projectCanvasNodesForReactFlow(
      [source],
      createCanvasNodeProjectionCache(),
    )[0];
    const changes: NodeChange<Node<BaseNodeData>>[] = [{
      id: source.id,
      type: 'replace',
      item: projected,
    }];
    const hydrated = hydrateCanvasNodeChanges(changes, [source]);

    expect(hydrated).not.toBe(changes);
    expect(hydrated[0]).toMatchObject({ id: source.id, type: 'replace' });
    if (hydrated[0].type !== 'replace') throw new Error('replace change expected');
    expect(hydrated[0].item.data).toBe(source.data);
  });

  it('does not reuse a projection when optional top-level field names change', () => {
    const cache = createCanvasNodeProjectionCache();
    const source = makeNode('optional-fields', { draggable: undefined });
    const first = projectCanvasNodesForReactFlow([source], cache);
    const updated = { ...source, selectable: undefined };
    delete updated.draggable;
    const second = projectCanvasNodesForReactFlow([updated], cache);

    expect(second).not.toBe(first);
    expect(second[0]).not.toBe(first[0]);
    expect(Object.prototype.hasOwnProperty.call(second[0], 'draggable')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(second[0], 'selectable')).toBe(true);
  });

  it('keeps a 5000-node projection stable for a single heavy-data update', () => {
    const sharedImage = `data:image/png;base64,${'A'.repeat(4_096)}`;
    const nodes = Array.from({ length: 5_000 }, (_, index): Node<BaseNodeData> => ({
      id: `node-${index}`,
      type: 'ai-image',
      position: { x: (index % 100) * 320, y: Math.floor(index / 100) * 220 },
      data: {
        label: `节点${index}`,
        type: 'ai-image',
        imageUrl: sharedImage,
      },
    }));
    const cache = createCanvasNodeProjectionCache();
    const first = projectCanvasNodesForReactFlow(nodes, cache);
    const dataUpdated = [...nodes];
    dataUpdated[2_500] = {
      ...dataUpdated[2_500],
      data: { ...dataUpdated[2_500].data, status: 'success', mediaVersion: 2 },
    };
    const second = projectCanvasNodesForReactFlow(dataUpdated, cache);

    expect(second).toBe(first);
    expect(second.every((node, index) => node === first[index])).toBe(true);

    const positionUpdated = [...dataUpdated];
    positionUpdated[2_500] = {
      ...positionUpdated[2_500],
      position: { x: 999, y: 888 },
    };
    const third = projectCanvasNodesForReactFlow(positionUpdated, cache);
    expect(third).not.toBe(second);
    expect(third.filter((node, index) => node !== second[index])).toHaveLength(1);
    expect(third[2_500].position).toEqual({ x: 999, y: 888 });
  });

  it('preserves canvas-note hit testing and keeps transient draft data intact', () => {
    const note = makeNode('note', {
      type: 'canvas-note',
      style: { opacity: 0.8 },
      data: {
        label: '笔记',
        type: 'canvas-note',
        note: createCanvasNoteData('text', { text: '草稿内容' }),
      },
    });
    const projected = projectCanvasNodesForReactFlow(
      [note],
      createCanvasNodeProjectionCache(),
    )[0];
    const transient = projectTransientCanvasNode(note);

    expect(projected.style).toMatchObject({ opacity: 0.8, pointerEvents: 'none' });
    expect(projected.data).not.toHaveProperty('note');
    expect(transient.style).toMatchObject({ opacity: 0.8, pointerEvents: 'none' });
    expect(transient.data).toBe(note.data);
    expect(note.style).toEqual({ opacity: 0.8 });
  });

  it('indexes incident edges and only replaces edges related to selected nodes', () => {
    const edges: Edge[] = [
      { id: 'ab', source: 'a', target: 'b' },
      { id: 'bc', source: 'b', target: 'c', type: 'smoothstep' },
      { id: 'dd', source: 'd', target: 'd' },
      { id: 'ef', source: 'e', target: 'f' },
    ];
    const projection = createCanvasEdgeProjection(edges);

    expect(createCanvasEdgeProjection(edges)).toBe(projection);
    expect(projection.incidentEdgeIndexesByNodeId.get('d')).toEqual([2]);
    const layeredEdges = projection.getLayeredEdges(false);
    expect(projectSelectedCanvasEdges(projection, [], false)).toBe(layeredEdges);

    const selected = projectSelectedCanvasEdges(projection, ['b', 'd'], false);
    expect(selected[0]).not.toBe(layeredEdges[0]);
    expect(selected[1]).not.toBe(layeredEdges[1]);
    expect(selected[2]).not.toBe(layeredEdges[2]);
    expect(selected[3]).toBe(layeredEdges[3]);
    expect(selected[0].type).toBe('selected-node-flow');
    expect(selected[1].data?.selectedNodeFlowBaseType).toBe('default');
    expect(selected[2].data?.selectedNodeFlowBaseType).toBe('default');
    expect(edges.every((edge) => edge.type !== 'selected-node-flow')).toBe(true);
  });

  it('switches ordinary routes as cached render data without rewriting the project or custom edges', () => {
    const data = Object.freeze({ inputOrder: 2 });
    const edges: Edge[] = [
      Object.freeze({ id: 'ab', source: 'a', target: 'b', type: 'smoothstep', data }),
      Object.freeze({ id: 'ac', source: 'a', target: 'c', type: 'straight', zIndex: 0 }),
      Object.freeze({ id: 'bc', source: 'b', target: 'c' }),
    ];
    Object.freeze(edges);
    const projection = createCanvasEdgeProjection(edges);
    const curved = projectSelectedCanvasEdges(projection, [], false);
    const orthogonal = projectSelectedCanvasEdges(projection, [], true);

    expect(curved.map((edge) => edge.type)).toEqual(['default', 'straight', 'default']);
    expect(orthogonal.map((edge) => edge.type)).toEqual(['smoothstep', 'straight', 'smoothstep']);
    expect(projectSelectedCanvasEdges(projection, [], false)).toBe(curved);
    expect(projectSelectedCanvasEdges(projection, [], true)).toBe(orthogonal);
    expect(curved[0].data).toBe(data);
    expect(curved[1]).toBe(edges[1]);
    expect(orthogonal[1]).toBe(edges[1]);
    const selected = projectSelectedCanvasEdges(projection, ['a'], false);
    expect(selected[0].data?.selectedNodeFlowBaseType).toBe('default');
    expect(selected[1]).toBe(edges[1]);
    expect(edges.map((edge) => edge.type)).toEqual(['smoothstep', 'straight', undefined]);
  });

  it('keeps a far connected node available to @ through the full Store graph', () => {
    const source = makeNode('far-source', {
      position: { x: 1_000_000, y: 1_000_000 },
      data: {
        label: '远处参考图',
        type: 'ai-image',
        imageUrl: 'asset://localhost/reference.png',
      },
    });
    const target = makeNode('target', {
      type: 'ai-video',
      data: { label: '视频生成', type: 'ai-video' },
    });
    const edges: Edge[] = [{ id: 'far-to-target', source: source.id, target: target.id }];
    const projected = projectCanvasNodesForReactFlow(
      [source, target],
      createCanvasNodeProjectionCache(),
    );

    expect(projected[0].data).not.toHaveProperty('imageUrl');
    expect(resolveCanvasMentionNodes(target.id, [source, target], edges)).toEqual([
      expect.objectContaining({ id: source.id, label: '远处参考图', outputType: 'image' }),
    ]);
  });

  it('bounds selected-edge decoration without removing high-fan-out inputs or edge data', () => {
    const edges: Edge[] = Array.from({ length: 80 }, (_, index) => ({
      id: `reference-${index}`, source: 'reference', target: `clip-${index}`,
      data: { inputOrder: index },
    }));
    const selected = projectSelectedCanvasEdges(createCanvasEdgeProjection(edges), ['reference'], true);

    expect(selected).toHaveLength(80);
    expect(selected.filter((edge) => edge.data?.selectedNodeFlowAnimated)).toHaveLength(12);
    selected.forEach((edge, index) => {
      expect(edge).toMatchObject({ source: 'reference', target: `clip-${index}`, type: 'selected-node-flow' });
      expect(edge.data).toMatchObject({ inputOrder: index, selectedNodeFlowBaseType: 'smoothstep' });
    });
    expect(edges.every((edge) => edge.data?.selectedNodeFlowAnimated === undefined)).toBe(true);
  });

  it('keeps ordinary flow masks but rejects long or large offscreen surfaces', () => {
    expect(canAnimateCanvasEdgeFlow(1024, 768)).toBe(true);
    expect(canAnimateCanvasEdgeFlow(512, 36_000)).toBe(false);
    expect(canAnimateCanvasEdgeFlow(3000, 3000)).toBe(false);
    expect(canAnimateCanvasEdgeFlow(Infinity, 512)).toBe(false);
    expect(canAnimateCanvasEdgeFlow(Number.NaN, 512)).toBe(false);
  });
});
