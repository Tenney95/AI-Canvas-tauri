import { describe, expect, it } from 'vitest';
import { cinemaExample, compileCinemaPatch, compileCinemaScene, maglev } from '../../../src/services/director/cinema/blueprints';
import { normalizeCinemaScene } from '../../../src/services/director/cinema/schema';

const craft = { id: 'ship', name: '飞行器', scale: 1, route: 'flight', design: { kind: 'interceptor', wings: 'delta', engines: 2 } };
const movie = { ...cinemaExample(), camera: { rig: 'chase' }, actors: [craft] };
const target = { actorId: 'ship', partId: 'wings' };
const design = { kind: 'wings', style: 'twin', color: '#a89981', trim: '#dba748' };

describe('AI 电影动画 · 压缩镜头与局部结构', () => {
  it('bakes only data, with camera and actor movement independent of editable meshes', () => {
    expect(compileCinemaScene(movie)).toEqual(cinemaExample());
    const train = { id: 'train', name: '磁浮列车', scale: 1, route: 'rail', design: { kind: 'maglev', cars: 3 } };
    expect(compileCinemaScene({ ...cinemaExample('rail'), camera: { rig: 'tracking' }, actors: [train] })).toEqual(cinemaExample('rail'));
    for (const cars of [2, 4, 5]) {
      const result = compileCinemaScene({ ...movie, camera: { rig: 'tracking' }, actors: [{ ...train, design: { kind: 'maglev', cars } }] });
      expect(result.actors[0].parts).toEqual(normalizeCinemaScene({ ...result, actors: [{ ...result.actors[0], parts: maglev(cars) }] }).actors[0].parts);
    }
  });

  it('supports a custom object with authored path and an independently framed camera', () => {
    const path = [{ time: 0, position: [-2, 3, 1], rotation: [0, 0, 0] }, { time: 5, position: [4, 5, -9], rotation: [0, 30, 20] }];
    const satellite = { id: 'orb', name: '卫星', scale: 0.8, keyframes: path,
      parts: [{ id: 'lens', name: '透镜', anchor: [0, 0, 0],
        pieces: [{ geometry: { kind: 'ellipsoid', size: [2, 2, 1] }, at: [0, 0, 0], color: '#13bdbf', finish: 'glass' }] }] };
    const actors = [satellite, { ...craft, route: 'glide', offset: [3, 2, 0] }];
    const camera = { keyframes: path.map(({ time }) => ({ time, position: [0, 2, 16], target: [0, 3, 0], focalLength: 35, roll: 1 })) };
    const scene = compileCinemaScene({ ...movie, duration: 5, camera, actors });
    expect(scene.camera).toEqual(camera);
    expect(scene.actors[0].keyframes).toEqual(path);
    expect(scene.actors[0].parts[0].pieces[0].geometry.kind).toBe('ellipsoid');
    for (const rig of ['orbit', 'follow', 'reveal']) {
      expect(compileCinemaScene({ ...scene, camera: { rig } }).camera.keyframes.at(-1)?.time).toBe(5);
    }
  });

  it('supports both structured and freeform designs, preserving every other byte', () => {
    const scene = compileCinemaScene({ ...movie, actors: [craft, { ...craft, id: 'escort', offset: [11, 1, 14] }] });
    const twin = compileCinemaPatch(scene, target, { ...target, design });
    expect(twin.camera).toBe(scene.camera);
    expect(twin.actors[1]).toBe(scene.actors[1]);
    const edit = compileCinemaPatch(scene, target, { ...target, pieces: twin.actors[0].parts[1].pieces });
    expect(edit).toEqual(twin);
    const whole = compileCinemaPatch(scene, { actorId: 'ship' }, { actorId: 'ship', design: { ...craft.design, engines: 4 } });
    expect(whole.actors[0].parts).not.toEqual(scene.actors[0].parts);
    expect(whole.actors[0].keyframes).toBe(scene.actors[0].keyframes);
  });

  it('rejects mixed definitions, unsafe keys, wrong targets and unexpected fields', () => {
    const bad = [{ duration: 4.99 }, { duration: 15.01 }, { camera: { rig: 'follow', keyframes: [] } },
      { actors: [{ ...craft, parts: [] }] }, { actors: [{ ...craft, keyframes: [] }] },
      { actors: [{ ...craft, design: { ...craft.design, exec: 'hello' } }] },
      { actors: [{ ...craft, design: { kind: 'maglev', cars: 2.1 } }] },
      { actors: [{ ...craft, route: 'stationary' }] }, { actors: [{ ...craft, offset: [999, 0, 0] }] }];
    for (const patch of bad) expect(() => compileCinemaScene({ ...movie, ...patch })).toThrow();
    for (const change of [{ actorId: 'else' }, { partId: 'hull' }, { camera: {} }, { pieces: [] }, { parts: [] },
      { design: { ...design, shader: 'bad' } }, { design: { ...design, color: 'url(...)' } }]) {
      expect(() => compileCinemaPatch(cinemaExample(), target, { ...target, design, ...change })).toThrow();
    }
  });
});
