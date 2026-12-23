import { describe, expect, it, vi } from 'vitest';
import { Color, Matrix4, PerspectiveCamera, MathUtils } from 'three';
import { buildCinemaActors } from '../../../src/services/director/cinema/geometry';
import { cinemaExample, interceptor } from '../../../src/services/director/cinema/blueprints';
import { buildCyclesSnapshot, serializeCyclesSnapshot } from '../../../src/services/director/cinema/cyclesSnapshot';
import { sampleCinemaCamera } from '../../../src/services/director/cinema/motion';

vi.mock('../../../src/services/director/directorScultaService', () => ({
  checkSculta: async () => ({ status: 'missing' }),
}));

describe('Cycles 电影快照', () => {
  it('keeps a physical finish and linear color attached to the approved geometry', async () => {
    const scene = cinemaExample('rail');
    const actors = await buildCinemaActors(scene, new AbortController().signal);
    try {
      const first = scene.actors[0].parts[0].pieces[0];
      const material = actors.objects[0].material;
      if (Array.isArray(material)) throw new Error('single material expected');
      expect(material.name).toBe(first.finish);
      expect(material).toMatchObject({ uniforms: { paint: { value: new Color(first.color) } } });
    } finally { actors.dispose(); }
  });

  it.each(['tide', 'rail'] as const)('preserves the %s preview meshes, handedness and camera at every frame', async (kind) => {
    const scene = cinemaExample(kind);
    if (kind === 'tide') {
      scene.actors[0].parts = interceptor('twin', 4);
      scene.actors.push({ ...scene.actors[0], id: 'escort', scale: 0.45 });
    }
    const actors = await buildCinemaActors(scene, new AbortController().signal);
    try {
      actors.at(53 / 24);
      const original = actors.objects.map((mesh) => mesh.matrixWorld.clone());
      const data = buildCyclesSnapshot(scene, actors);
      expect(serializeCyclesSnapshot(data)).not.toContain(scene.title);
      expect(data.frames).toBe(288);
      expect(data.geometries.length).toBeLessThan(data.objects.length);
      expect(data.objects.length).toBe(original.length);
      expect(data.actors).toHaveLength(scene.actors.length);
      expect(data.environment).toEqual(scene.environment);
      data.objects.forEach((entry, i) => {
        const model = new Matrix4().fromArray(data.actors[entry.actor][53]).multiply(new Matrix4().fromArray(entry.matrix));
        expect(model.elements.every((v, j) => Math.abs(v - original[i].elements[j]) < 1e-6)).toBe(true);
        expect(actors.objects[i].matrixWorld).toEqual(original[i]);
        const source = actors.objects[i].geometry.getAttribute('position');
        const mesh = data.geometries[entry.geometry];
        expect(mesh.positions.length).toBe(source.count * 3);
        expect(mesh.positions[0]).toBeCloseTo(source.getX(0), 5);
      });
      const camera = new PerspectiveCamera();
      data.camera.forEach(({ matrix, lens }, frame) => {
        const pose = sampleCinemaCamera(scene, frame / 24);
        camera.position.set(...pose.position);
        camera.lookAt(...pose.target);
        camera.rotateZ(MathUtils.degToRad(pose.roll));
        camera.updateMatrixWorld();
        expect(matrix).toEqual(camera.matrixWorld.toArray());
        expect(lens).toBe(pose.focalLength);
      });
    } finally { actors.dispose(); }
  });

  it('rejects nonfinite or out-of-range geometry before serializing the snapshot', async () => {
    const scene = cinemaExample('tide');
    const actors = await buildCinemaActors(scene, new AbortController().signal);
    try {
      const geometry = actors.objects[0].geometry;
      geometry.getAttribute('position').setX(0, NaN);
      expect(() => buildCyclesSnapshot(scene, actors)).toThrow('精渲网格无效');
      geometry.getAttribute('position').setX(0, 0);
      geometry.setIndex([0, 1, geometry.getAttribute('position').count]);
      expect(() => buildCyclesSnapshot(scene, actors)).toThrow('精渲网格无效');
    } finally { actors.dispose(); }
  });
});
