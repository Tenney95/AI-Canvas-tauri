import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { useAppStore } from '../../src/store/useAppStore';
import { generateText } from '../../src/services/ai/generateText';
import { cinemaExample } from '../../src/services/director/cinema/blueprints';
import { decodeLibraryMesh } from '../../src/services/director/cinema/libraryMesh';
import { modelActor, redesignModel } from '../../src/services/director/cinema/modelShape';
import { cameraDepth, renderModelPass, traceSilhouette } from '../../src/services/director/cinema/modelPasses';
import { textureFixture } from './model3dFixture';

vi.mock('../../src/services/ai/generateText', () => ({ generateText: vi.fn() }));
vi.mock('../../src/services/fileService', async (original) => ({
  ...await original<typeof import('../../src/services/fileService')>(), isTauriEnv: () => true,
}));
afterEach(() => vi.unstubAllGlobals());

const projectId = 'studio-project';
const parts = cinemaExample().actors[0].parts;
const wings = parts.find((p) => p.id === 'wings')!;
const signal = new AbortController().signal;
const params = { projectId, name: '飞行器', parts, partId: 'wings', provider: 'service',
  model: 'service/model', instruction: '抬高机翼 @{ref}', signal };
const reply = { actorId: 'model', partId: 'wings', pieces: wings.pieces.map((p) => ({ ...p, color: '#4499aa' })) };

describe('standalone shape edit', () => {
  beforeEach(() => {
    vi.mocked(generateText).mockReset();
    useAppStore.setState(useAppStore.getInitialState(), true);
    useAppStore.setState({ currentProjectId: projectId, projectLoadStatus: 'ready',
      projects: [{ id: projectId, name: '模型', createdAt: 1, updatedAt: 1 }] });
  });
  it('preserves the selected origin and siblings without resolving mentions or modifying a shot', async () => {
    vi.mocked(generateText).mockResolvedValue(JSON.stringify(reply));
    const candidate = await redesignModel(params);
    expect(candidate.filter((p) => p.id !== 'wings')).toEqual(parts.filter((p) => p.id !== 'wings'));
    expect(candidate.find((p) => p.id === 'wings')).toEqual({ ...wings, pieces: reply.pieces });
    const [request] = vi.mocked(generateText).mock.calls[0];
    expect(request.nodeId).toBeUndefined();
    expect(request.prompt).not.toContain('@');
    expect(request.prompt).toContain('"partId":"wings"');
    expect(useAppStore.getState().nodes).toEqual([]);
  });
  it.each([{ ...reply, anchor: [0, 1, 0] }, { ...reply, partId: 'tail' }, { ...reply, script: 'a' }])(
    'rejects out of contract patches', async (patch) => {
      vi.mocked(generateText).mockResolvedValue(JSON.stringify(patch));
      await expect(redesignModel(params)).rejects.toThrow();
    });
  it('allows whole-shape design and rejects imported graphs above the expanded instance limit', async () => {
    vi.mocked(generateText).mockResolvedValue(JSON.stringify({ actorId: 'model', design: { kind: 'maglev', cars: 2 } }));
    await expect(redesignModel({ ...params, partId: undefined })).rejects.toThrow('造型超出选区范围');
    vi.mocked(generateText).mockResolvedValue(JSON.stringify({ actorId: 'model', design: {
      kind: 'interceptor', engines: 4, wings: 'twin', color: '#676767',
    } }));
    expect(await redesignModel({ ...params, partId: undefined })).not.toEqual(parts);
    const huge = { ...wings.pieces[0], mirror: true, repeat: { count: 24, step: [0.1, 0, 0] } };
    expect(() => modelActor([{ ...wings, pieces: Array(20).fill(huge) }], 'model')).toThrow();
  });
  it('does not repurpose a GLB, a workflow or a changed canvas', async () => {
    await expect(redesignModel({ ...params, version: { kind: 'glb', addedAt: 0,
      file: { sha256: 'a'.repeat(64), bytes: 1, relativePath: 'x.glb' } } })).rejects.toThrow();
    await expect(redesignModel({ ...params, provider: 'comfyui' })).rejects.toThrow();
    expect(generateText).not.toHaveBeenCalled();
    vi.mocked(generateText).mockImplementation(async () => {
      useAppStore.getState().incrementRevision();
      return JSON.stringify(reply);
    });
    await expect(redesignModel(params)).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('model passes', () => {
  it('keeps occluders and restores materials and background on render failure', () => {
    const scene = new THREE.Scene();
    const left = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
    const right = new THREE.Mesh(left.geometry, left.material);
    const original = left.material;
    scene.add(left, right);
    expect(() => renderModelPass(scene, 'mask', new Set([left]), undefined, () => {
      expect(left.material.color.getHex()).toBe(0xffffff);
      expect(right.material.color.getHex()).toBe(0);
      expect(right.visible).toBe(true);
      throw new Error('test failure');
    })).toThrow('test failure');
    expect(left.material).toBe(original);
    expect(right.material).toBe(original);
    expect(scene.background).toBeNull();
    expect(() => renderModelPass(scene, 'mask', undefined, undefined, () => {})).toThrow();
  });
  it('projects near/far in camera space, keeping flat objects representable', () => {
    const camera = new THREE.PerspectiveCamera();
    camera.position.z = 5;
    const depth = cameraDepth(new THREE.Box3(new THREE.Vector3(-1, -1, 1), new THREE.Vector3(1, 1, 1)), camera);
    expect(depth.near).toBeLessThan(4);
    expect(depth.far).toBeGreaterThan(4);
    expect(depth.encoding).toBe('linear-camera-near-white');
  });
  it('traces silhouettes without a false line across the row boundary', () => {
    const data = new Uint8ClampedArray(32);
    for (const n of [2, 3, 6, 7]) data[n * 4] = 255;
    traceSilhouette(data, 4, 2);
    expect([...data.filter((_, i) => i % 4 === 0)]).toEqual([255, 0, 0, 255, 255, 0, 0, 255]);
  });
});

describe('bounded embedded base maps', () => {
  it('keeps the shot profile strict and disposes the viewer bitmap once', async () => {
    const bitmap = { width: 1, height: 1, close: vi.fn() };
    const decode = vi.fn().mockResolvedValue(bitmap);
    vi.stubGlobal('createImageBitmap', decode);
    const bytes = textureFixture();
    await expect(decodeLibraryMesh(bytes, signal)).rejects.toThrow();
    expect(decode).not.toHaveBeenCalled();
    const resource = await decodeLibraryMesh(bytes, signal, 'viewer');
    try {
      expect(resource.textured).toBe(true);
      expect(decode).toHaveBeenCalledTimes(1);
      const mesh = resource.scene.getObjectByProperty('type', 'Mesh') as THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
      expect(mesh.material.map?.image).toBe(bitmap);
      expect(mesh.material.map?.colorSpace).toBe(THREE.SRGBColorSpace);
    } finally { resource.dispose(); }
    expect(bitmap.close).toHaveBeenCalledTimes(1);
  });
  it('rejects external URLs, non-color maps, wrong UVs, and excessive dimensions before decoding', async () => {
    const decode = vi.fn();
    vi.stubGlobal('createImageBitmap', decode);
    for (const bytes of [textureFixture({ images: [{ uri: 'https://untrusted.invalid/texture.png' }] }),
      textureFixture({ materials: [{ normalTexture: { index: 0 } }] }),
      textureFixture({ images: [{ bufferView: 3, mimeType: 'image/svg+xml' }] }),
      textureFixture({ materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0, texCoord: 1 } } }] }),
      textureFixture({ meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }] }] }),
      textureFixture({}, 4097)]) await expect(decodeLibraryMesh(bytes, signal, 'viewer')).rejects.toThrow();
    expect(decode).not.toHaveBeenCalled();
  });
  it('closes unexpected and cancelled bitmap results', async () => {
    const controller = new AbortController();
    const close = vi.fn();
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValueOnce({ width: 2, height: 1, close })
      .mockImplementationOnce(async () => { controller.abort(); return { width: 1, height: 1, close }; }));
    await expect(decodeLibraryMesh(textureFixture(), signal, 'viewer')).rejects.toThrow();
    await expect(decodeLibraryMesh(textureFixture(), controller.signal, 'viewer')).rejects.toMatchObject({ name: 'AbortError' });
    expect(close).toHaveBeenCalledTimes(2);
  });
});
