import { describe, expect, it } from 'vitest';
import { Matrix4 } from 'three';
import { buildCinemaActors } from '../../src/services/director/cinema/geometry';
import { cinemaExample } from '../../src/services/director/cinema/blueprints';
import { buildCyclesSnapshot, viewportCyclesSnapshot } from '../../src/services/director/cinema/cyclesSnapshot';
import { decodeLibraryMesh, modelComponent } from '../../src/services/director/cinema/libraryMesh';

function fixture(change: Record<string, unknown> = {}, badIndex = false) {
  const json = {
    asset: { version: '2.0' }, buffers: [{ byteLength: 42 }],
    bufferViews: [{ buffer: 0, byteLength: 36 }, { buffer: 0, byteOffset: 36, byteLength: 6 }],
    accessors: [
      { bufferView: 0, type: 'VEC3', componentType: 5126, count: 3, min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: 1, type: 'SCALAR', componentType: 5123, count: 3 },
    ],
    nodes: [{ children: [1] }, { name: '左前轮', children: [2], translation: [4, 0, 0] }, { mesh: 0 }],
    scene: 0, scenes: [{ nodes: [0] }], meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    ...change,
  };
  const data = new TextEncoder().encode(JSON.stringify(json));
  const n = Math.ceil(data.length / 4) * 4;
  const glb = new Uint8Array(n + 28 + 44);
  new Uint32Array(glb.buffer, 0, 5).set([0x46546c67, 2, glb.length, n, 0x4e4f534a]);
  glb.fill(32, 20, 20 + n);
  glb.set(data, 20);
  new Uint32Array(glb.buffer, 20 + n, 2).set([44, 0x004e4942]);
  new Float32Array(glb.buffer, 28 + n, 9).set([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  new Uint16Array(glb.buffer, 64 + n, 3).set([0, 1, badIndex ? 3 : 2]);
  return glb;
}

describe('static model profile', () => {
  it('preserves assembly names and positions for reusable subgroups', async () => {
    const model = await decodeLibraryMesh(fixture(), new AbortController().signal);
    try {
      expect(model.stats.triangles).toEqual(1);
      expect(modelComponent(model, { group: '左前轮' }).position.toArray()).toEqual([4, 0, 0]);
      expect(() => modelComponent(model, { group: '不存在' })).toThrow();
      expect(model.bounds.max.toArray()).toEqual([5, 1, 0]);
    } finally { model.dispose(); }
  });

  it('reuses the exact live subgroup geometry and transform when a still is handed to Cycles', async () => {
    const scene = cinemaExample();
    const actor = scene.actors[0];
    actor.model = { kind: 'glb', modelId: 'car', revision: '7'.repeat(64), group: '左前轮', restRotation: [73, 0, 0] };
    const model = await buildCinemaActors(scene, new AbortController().signal, async () => fixture());
    try {
      model.at(53 / 24);
      const data = buildCyclesSnapshot(scene, model);
      expect(data.objects).toHaveLength(1);
      const mesh = model.objects[0];
      expect(Array.from(mesh.geometry.getAttribute('position').array)).toEqual(data.geometries[0].positions);
      expect(data.geometries[0].indices).toEqual([0, 1, 2]);
      const transform = new Matrix4().fromArray(data.actors[0][53]).multiply(new Matrix4().fromArray(data.objects[0].matrix));
      expect(transform.elements.every((v, i) => Math.abs(v - mesh.matrixWorld.elements[i]) < 1e-6)).toBe(true);
    } finally { model.dispose(); }
  });

  it('batches equally shaded rigid submeshes without merging selectable actors or changing their triangles', async () => {
    const scene = cinemaExample();
    const actor = scene.actors[0];
    actor.model = { kind: 'glb', modelId: 'engine', revision: '3'.repeat(64) };
    scene.actors.push({ ...actor, id: 'other' });
    const count = 352;
    const input = fixture({
      nodes: [{ children: Array.from({ length: count }, (_, i) => i + 1) },
        ...Array.from({ length: count }, () => ({ mesh: 0 }))],
      materials: [{ doubleSided: true }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }] }],
    });
    const signal = new AbortController().signal;
    const model = await buildCinemaActors(scene, signal, async () => input);
    try {
      const data = JSON.parse(await viewportCyclesSnapshot(scene, model, signal));
      expect(model.objects.map((o) => model.selection.get(o)?.actorId)).toEqual([actor.id, 'other']);
      expect(data.objects.map((o: { actor: number }) => o.actor)).toEqual([0, 1]);
      for (const obj of data.objects) {
        expect(obj.doubleSided).toBe(true);
        expect(data.geometries[obj.geometry].triangles).toBe(count);
      }
    } finally { model.dispose(); }
  });

  it('checks catalog identity even when two objects request identical bytes', async () => {
    const scene = cinemaExample();
    const actor = scene.actors[0];
    actor.model = { kind: 'glb', modelId: 'valid', revision: '5'.repeat(64) };
    scene.actors.push({ ...actor, id: 'other', model: { ...actor.model, modelId: 'missing' } });
    await expect(buildCinemaActors(scene, new AbortController().signal, async (item) => {
      if (item.model?.modelId === 'missing') throw new Error('unknown mesh');
      return fixture();
    })).rejects.toThrow('unknown mesh');
  });

  it('rejects out-of-bounds local transforms before attempting to load them in Blender', async () => {
    const scene = cinemaExample();
    scene.actors[0].model = { kind: 'glb', modelId: 'car', revision: '8'.repeat(64) };
    const signal = new AbortController().signal;
    const model = await buildCinemaActors(scene, signal, async () =>
      fixture({ nodes: [{ mesh: 0, translation: [1200, 0, 0] }] }));
    try {
      await expect(viewportCyclesSnapshot(scene, model, signal)).rejects.toThrow('精渲网格无效');
    } finally { model.dispose(); }
  });

  it('rejects unbounded, cyclic, corrupt or remotely referenced sources before display', async () => {
    const signal = new AbortController().signal;
    for (const bytes of [
      fixture().subarray(0, 21), fixture({}, true),
      fixture({ nodes: [{ children: [0] }] }),
      fixture({ buffers: [{ byteLength: 42, uri: 'https://example.org/file.bin' }] }),
      fixture({ images: [{ uri: 'file:///external.png' }] }),
      fixture({ accessors: [{ count: 9_000_000, type: 'VEC3', componentType: 5126, bufferView: 0 }] }),
    ]) await expect(decodeLibraryMesh(bytes, signal)).rejects.toThrow();
    await expect(decodeLibraryMesh(fixture(), AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
  });
});
