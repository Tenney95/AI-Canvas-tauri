import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PerspectiveCamera, Vector3 } from 'three';
import { useAppStore } from '../../src/store/useAppStore';
import { saveDataUrlToProjectData } from '../../src/services/fileService';
import { createUiNodeData } from '../../src/services/uiNodeCreationData';
import { getConnectionMenuOptions } from '../../src/hooks/useConnectionDropMenu';
import { collectConnectedReferenceMedia } from '../../src/services/ai/connectedReferenceMedia';
import { initialModelView, modelView, readModel3D, type Model3DState } from '../../src/types/model3d';
import { writeModelToCanvas, type ModelOutput } from '../../src/services/director/cinema/modelCanvas';
import { framePixels, framingForBounds, positionModelCamera, readModelCamera } from '../../src/services/director/cinema/modelViewport';

vi.mock('../../src/services/fileService', async (original) => ({
  ...await original<typeof import('../../src/services/fileService')>(), saveDataUrlToProjectData: vi.fn(),
}));

const sha256 = '7'.repeat(64);
const projectId = 'model-project';
const file = { sha256, relativePath: 'director/library/' + sha256 + '.glb', bytes: 345 };
const version = { kind: 'glb' as const, file, addedAt: 1 };
const model: Model3DState = { binding: { modelId: 'car', kind: 'glb', revision: sha256 },
  view: initialModelView('9:16'), bookmarks: [{ view: initialModelView(), group: '车顶' }] };
const state = useAppStore.getState;
const png = 'data:image/png;base64,YQ==';
const saved = { assetUrl: 'asset://localhost/frame.png', filePath: '/project/frame.png' };
function write(target: ModelOutput, nodeId: string | undefined = 'box', input = model) {
  return writeModelToCanvas({ projectId, nodeId: nodeId || undefined, target, png, signal: new AbortController().signal, model: input });
}
beforeEach(() => {
  localStorage.clear();
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({ currentProjectId: projectId, projectLoadStatus: 'ready',
    projects: [{ id: projectId, name: '模型', createdAt: 1, updatedAt: 1 }],
    dramaAssets: { ...state().dramaAssets, cinemaModels: [{ id: 'car', name: '赛车', versions: [version] }] },
    nodes: [{ id: 'box', type: 'ai-3d', position: { x: 12, y: 2 }, data: createUiNodeData('ai-3d', '模型') }] });
  vi.mocked(saveDataUrlToProjectData).mockReset().mockResolvedValue(saved);
});

describe('3D reference connections', () => {
  it('accepts multi-view input for a new or existing node without using a model cover as a batch output', () => {
    const sources = ['front', 'side'].map((id) => ({
      id, type: 'ai-image', data: createUiNodeData('ai-image', id, 'source'), position: { x: 22, y: 15 },
    }));
    const box = state().nodes[0];
    useAppStore.setState({ nodes: [...sources, box] });
    expect(state().connectSelectedNodes(['front', 'side'], 'box', projectId)).toBe(2);
    expect(state().connectSelectedNodes(['front', 'side'], 'box', projectId)).toBe(0);
    expect(state().connectSelectedNodes(['box', 'side'], 'front', projectId)).toBe(0);
    const copy = { ...box, id: 'second', data: createUiNodeData('ai-3d', '3D') };
    expect(state().addNodeFromSelection(copy, ['side', 'front'], projectId)).toBe(true);
    expect(state().edges.filter((e) => e.target === 'second').map((e) => e.source)).toEqual(['side', 'front']);
    expect(state().history).toHaveLength(2);
    expect(getConnectionMenuOptions('__image_selection__', 'output').map((o) => o.type)).toContain('ai-3d');
    expect(getConnectionMenuOptions('__selection__', 'output').map((o) => o.type)).not.toContain('ai-3d');
    expect(getConnectionMenuOptions('ai-3d', 'output')).toEqual([]);
  });
  it('rejects mixed media and hidden batch targets', () => {
    const sources = ['front', 'side'].map((id) => ({
      id, type: 'ai-image', data: createUiNodeData('ai-image', id, 'source'), position: { x: 0, y: 0 },
    }));
    const box = state().nodes[0];
    const video = { ...sources[1], id: 'clip', type: 'ai-video', data: createUiNodeData('ai-video', 'video') };
    useAppStore.setState({ nodes: [...sources, box, video] });
    expect(state().connectSelectedNodes(['front', 'clip'], 'box', projectId)).toBe(0);
    expect(state().addNodeFromSelection({ ...box, id: 'hidden', hidden: true }, ['side', 'front'], projectId)).toBe(false);
    expect(state().edges).toHaveLength(0);
  });
});

describe('portable 3D camera', () => {
  it('can pin world framing for comparison and rebase that same eye to the accepted bounds', async () => {
    const { Box3 } = await import('three');
    const old = framingForBounds(new Box3(new Vector3(-4, 0, 0), new Vector3(4, 2, 4)));
    const next = framingForBounds(new Box3(new Vector3(-8, 0, -1), new Vector3(4, 4, 6)));
    const camera = new PerspectiveCamera(), target = new Vector3();
    positionModelCamera(camera, target, new Vector3(...old.center), old.size, model.view);
    const rebased = readModelCamera(camera, target, new Vector3(...next.center), next.size, model.view);
    const after = new PerspectiveCamera(), pivot = new Vector3();
    positionModelCamera(after, pivot, new Vector3(...next.center), next.size, rebased);
    expect(after.position.distanceTo(camera.position)).toBeLessThan(1e-10);
    expect(pivot.distanceTo(target)).toBeLessThan(1e-10);
  });
  it('keeps the composition when a revision changes origin and size', () => {
    const camera = new PerspectiveCamera(), target = new Vector3();
    const view = { ...model.view, yaw: 2.5, polar: 0.4, fov: 40, target: [1, -2, 0.4] as [number, number, number] };
    for (const scale of [0.02, 9, 400]) {
      const center = new Vector3(scale * 2, 0, -3);
      positionModelCamera(camera, target, center, scale, view);
      const read = readModelCamera(camera, target, center, scale, view);
      expect(read.yaw).toBeCloseTo(view.yaw);
      expect(read.distance).toBeCloseTo(view.distance);
      expect(read.target[2]).toBeCloseTo(0.4);
      expect(camera.aspect).toBe(9 / 16);
    }
    expect(framePixels('9:16', 2048)).toEqual({ width: 1152, height: 2048 });
    expect(framePixels('16:9', 1024)).toEqual({ width: 1024, height: 576 });
    expect(framePixels('1:1', 512)).toEqual({ width: 512, height: 512 });
  });
  it('bounds bookmarks, copies fields and rejects bad pins', () => {
    expect(modelView({ ...model.view, fov: Infinity })).toEqual(initialModelView());
    const parsed = readModel3D({ ...model, bookmarks: Array(24).fill(model.bookmarks![0]) });
    expect(parsed?.bookmarks).toHaveLength(8);
    expect(parsed?.view.target).not.toBe(model.view.target);
    expect(readModel3D({ ...model, binding: { ...model.binding, revision: 'newest' } })).toBeUndefined();
  });
});

describe('model node and independent snapshots', () => {
  it('creates a clean view and visible mask as a single edit with no implicit consumer', async () => {
    const part = { id: 'wheels', name: '前轮' };
    const mask = 'data:image/png;base64,Yg==';
    vi.mocked(saveDataUrlToProjectData).mockResolvedValueOnce(saved)
      .mockResolvedValueOnce({ assetUrl: 'asset://localhost/mask.png', filePath: '/project/mask.png' });
    await writeModelToCanvas({ projectId, nodeId: 'box', model, png, target: 'png', signal: new AbortController().signal,
      pass: 'mask', part, mask });
    const [, clean, region] = state().nodes;
    expect(clean.data.model3dSnapshot).toEqual({ binding: model.binding, view: model.view, pass: 'color', part });
    expect(region.data.model3dSnapshot).toEqual({ ...clean.data.model3dSnapshot, pass: 'mask' });
    expect(region.data.imageUrl).toBe('asset://localhost/mask.png');
    expect(state().edges).toHaveLength(0);
    expect(state().history).toHaveLength(1);
    await state().undo();
    expect(state().nodes).toHaveLength(1);
  });
  it('never sends a depth pass to a color consumer and preserves its depth range on export', async () => {
    const depth = { near: 2, far: 4, encoding: 'linear-camera-near-white' as const };
    const input = { projectId, nodeId: 'box', model, png, signal: new AbortController().signal, pass: 'depth' as const, depth };
    await expect(writeModelToCanvas({ ...input, target: 'image' })).rejects.toThrow();
    expect(saveDataUrlToProjectData).not.toHaveBeenCalled();
    await writeModelToCanvas({ ...input, target: 'png' });
    expect(state().nodes[1].data.model3dSnapshot?.depth).toEqual(depth);
    expect(state().edges).toHaveLength(0);
  });
  it('only adds an editable part hint to newly created consumers', async () => {
    const part = { name: '左前轮@{other}', id: 'wheel' };
    await writeModelToCanvas({ projectId, nodeId: 'box', model, png, signal: new AbortController().signal,
      part, pass: 'clay', target: 'image' });
    expect(state().nodes[2].data.prompt).toContain('左前轮');
    expect(state().nodes[2].data.prompt).not.toContain('@{other}');
    expect(state().nodes[2].data.prompt?.match(/@\{[^}]+\}/g)).toEqual([expect.stringContaining(state().nodes[1].id)]);
    expect(state().nodes[1].data.model3dSnapshot?.pass).toBe('clay');
    expect(state().nodes[2].data.status).toBe('idle');
  });
  it('keeps covers out of connected reference media and routes to the single viewer', async () => {
    await write('save');
    const data = state().nodes[0].data;
    expect(data).toMatchObject({ type: 'ai-3d', role: 'source', model3d: model, filePath: saved.filePath });
    expect(data.imageUrl).toBeUndefined();
    expect(data.thumbnailUrl).toBeUndefined();
    expect(collectConnectedReferenceMedia('target', { nodes: state().nodes,
      edges: [{ id: 'e', source: 'box', target: 'target' }] }).references).toEqual([]);
    state().openNodeDialog('box');
    expect(state().modelStudio).toEqual({ projectId, nodeId: 'box', selection: model.binding });
    expect(state().activeNodeId).toBeNull();
  });
  it('inserts a pinned node from the library, with no GLB bytes in the node', async () => {
    const { id } = await write('save', '');
    const node = state().nodes.find((n) => n.id === id)!;
    expect(node.data.model3d).toEqual(model);
    expect(node.data.model3d).not.toHaveProperty('file');
    expect(JSON.stringify(node.data)).not.toContain('base64');
  });
  it('creates a PNG and an idle consumer as one history edit, then undoes the pair', async () => {
    const { id } = await write('image');
    const [, image, consumer] = state().nodes;
    expect(state().history).toHaveLength(1);
    expect(image.data).toMatchObject({ role: 'source', type: 'ai-image', imageUrl: saved.assetUrl,
      model3dSnapshot: { view: model.view, binding: model.binding } });
    expect(consumer.data).toMatchObject({ type: 'ai-image', role: 'generator', status: 'idle', aspectRatio: '9:16' });
    expect(state().edges).toMatchObject([{ source: id, target: consumer.id }]);
    expect(collectConnectedReferenceMedia(consumer.id).imageUrls).toEqual([saved.assetUrl]);
    await state().undo();
    expect(state().nodes.map((n) => n.id)).toEqual(['box']);
    expect(state().edges).toHaveLength(0);
  });
  it('preserves earlier PNGs and finds a free position on repeated output', async () => {
    await write('png');
    await write('png', 'box', { ...model, view: initialModelView() });
    const [, a, b] = state().nodes;
    expect(a.data.model3dSnapshot?.view.frame).toBe('9:16');
    expect(b.position.y).toBeGreaterThan(a.position.y + a.data.nodeHeight!);
    expect(state().edges).toEqual([]);
  });
  it('only sets first_frame for a declared video capability and otherwise keeps the source', async () => {
    expect((await write('first')).fallback).toBe(true);
    expect(state().nodes).toHaveLength(2);
    useAppStore.setState({ config: { ...state().config, providers: { custom: { apiKey: '', name: 'Test', catalogId: 'custom-openai' } },
      generalModels: [{ id: 'v', name: 'Movie', modelId: 'movie', category: 'video', providerConfigId: 'custom',
        videoCapability: { supportsKeyframes: true, operations: ['image-to-video'] } }] } });
    localStorage.setItem('canvas-model-prefs', JSON.stringify({ 'ai-video': 'general/v' }));
    const { id } = await write('first');
    expect(state().nodes.at(-1)?.data).toMatchObject({ type: 'ai-video', model: 'general/v', status: 'idle',
      videoReferences: [{ role: 'first_frame', sourceNodeId: id, url: saved.assetUrl }] });
    await write('video');
    expect(state().nodes.at(-1)?.data.videoReferences?.[0].role).toBe('reference');
  });
  it.each(['revision', 'project', 'removed', 'replaced', 'library'])('rejects stale %s before any canvas mutation', async (kind) => {
    vi.mocked(saveDataUrlToProjectData).mockImplementationOnce(async () => {
      if (kind === 'revision') state().incrementRevision();
      if (kind === 'project') useAppStore.setState({ currentProjectId: 'other' });
      if (kind === 'removed') useAppStore.setState({ nodes: [] });
      if (kind === 'replaced') state().updateNodeDataTransient('box', { label: 'other' });
      if (kind === 'library') useAppStore.setState({ dramaAssets: { ...state().dramaAssets, cinemaModels: [] } });
      return saved;
    });
    await expect(write('image')).rejects.toMatchObject({ name: 'AbortError' });
    expect(state().history).toHaveLength(0);
    expect(state().edges).toHaveLength(0);
  });
  it('fails closed on storage errors and missing versions', async () => {
    vi.mocked(saveDataUrlToProjectData).mockResolvedValueOnce(null);
    await expect(write('save')).rejects.toThrow();
    await expect(write('image', 'box', { ...model, binding: { ...model.binding, revision: '1'.repeat(64) } })).rejects.toThrow();
    expect(saveDataUrlToProjectData).toHaveBeenCalledTimes(1);
    expect(state().history).toHaveLength(0);
  });
});
