import { describe, expect, it } from 'vitest';
import { cinemaExample, engineDesign, interceptor, wingDesign } from '../../../src/services/director/cinema/blueprints';
import { cameraFrames, routeFrames, sampleCinemaCamera, samplePosition } from '../../../src/services/director/cinema/motion';
import { normalizeCinemaScene, readCinemaJson, replaceCinemaTarget } from '../../../src/services/director/cinema/schema';

describe('AI 电影动画 · 锁定镜头和编辑范围', () => {
  it('keeps the complete shot and unselected meshes across consecutive redesigns', () => {
    const base = cinemaExample();
    const scene = normalizeCinemaScene({ ...base, actors: [...base.actors, cinemaExample('rail').actors[0]] });
    const original = structuredClone(scene);
    const selection = { actorId: 'ship', partId: 'wings' };
    const wings = wingDesign('twin', '#aabbcc', '#eeaa44');
    const candidate = replaceCinemaTarget(scene, selection, { ...selection, pieces: wings });
    expect(candidate.actors[0].parts[1].pieces).toEqual(wings);
    expect(candidate.actors[0].parts[1].anchor).toBe(scene.actors[0].parts[1].anchor);
    expect(candidate.actors[0].parts[2]).toBe(scene.actors[0].parts[2]);
    const engines = { actorId: 'ship', partId: 'engines' };
    const next = replaceCinemaTarget(candidate, engines, { ...engines, pieces: engineDesign(4, '#909499', '#ffaa33') });
    expect(next.actors[0].parts[1]).toBe(candidate.actors[0].parts[1]);
    expect(next.actors[0].parts[2].pieces.length).toBeGreaterThan(candidate.actors[0].parts[2].pieces.length);
    const ship = { actorId: 'ship' };
    const rebuilt = replaceCinemaTarget(next, ship, { ...ship, parts: interceptor('gull', 4) });
    for (const variant of [candidate, next, rebuilt]) {
      expect(variant.camera).toBe(scene.camera);
      expect(variant.environment).toBe(scene.environment);
      expect(variant.actors[0].keyframes).toBe(scene.actors[0].keyframes);
      expect(variant.actors[1]).toBe(scene.actors[1]);
      for (const t of [0, 2.21, 8.6, 12]) expect(sampleCinemaCamera(variant, t)).toEqual(sampleCinemaCamera(scene, t));
    }
    expect(scene).toEqual(original);
  });

  it('bounds geometry, text, time and object identities, and rejects model code', () => {
    const scene = cinemaExample();
    const actor = scene.actors[0];
    for (const bad of [
      { duration: 4.99 }, { duration: 16 }, { script: 'alert(1)' }, { title: 'https://local.invalid/' },
      { actors: [actor, actor] }, { actors: [] }, { environment: { ...scene.environment, seed: Infinity } },
      { camera: { keyframes: scene.camera.keyframes.slice(1) } },
    ]) expect(() => normalizeCinemaScene({ ...scene, ...bad })).toThrow();
    expect(() => readCinemaJson('a'.repeat(600000))).toThrow();
    expect(() => readCinemaJson('return ' + JSON.stringify(scene))).toThrow();
    expect(normalizeCinemaScene(readCinemaJson('```json\n' + JSON.stringify(scene) + '\n```'))).toEqual(scene);
  });

  it('rejects mismatched IDs, no-ops, excessive arrays, invalid contours and track patches', () => {
    const scene = cinemaExample(), target = { actorId: 'ship', partId: 'wings' };
    const pieces = scene.actors[0].parts[1].pieces;
    const original = JSON.stringify(scene);
    const valid = { ...target, pieces: pieces.slice(1) };
    for (const bad of [
      { ...valid, actorId: 'other' }, { ...valid, partId: 'engines' }, { ...valid, camera: {} },
      { ...valid, pieces }, { ...valid, parts: [] }, { ...valid, pieces: [] },
      { ...valid, pieces: [{ ...pieces[0], at: [95, 0, 0] }] },
      { ...valid, pieces: [{ ...pieces[0], repeat: { count: 2000, step: [1, 0, 0] } }] },
      { ...valid, pieces: [{ ...pieces[0], geometry: { kind: 'extrude', height: 1, profile: [[0, 0], [4, 2], [1, 2], [2, 0]] } }] },
      { ...valid, pieces: [{ ...pieces[0], geometry: { kind: 'lathe', profile: [[1, 2], [2, 0]] } }] },
      { ...valid, pieces: [{ ...pieces[0], geometry: { kind: 'loft', sections: [[0, []], [1, []]] } }] },
      { ...valid, pieces: [{ ...pieces[0], geometry: { kind: 'path', url: 'file:///x' } }] },
    ]) expect(() => replaceCinemaTarget(scene, target, bad)).toThrow();
    expect(JSON.stringify(scene)).toBe(original);
  });

  it('bakes independent tracks and evaluates the 288 editorial frames deterministically', () => {
    const scene = cinemaExample();
    for (const route of ['rail', 'flight', 'glide', 'stationary'] as const) {
      const path = routeFrames(route, 12);
      for (const rig of ['chase', 'tracking', 'reveal', 'follow', 'orbit'] as const) {
        const camera = { keyframes: cameraFrames(rig, 12, path) };
        for (let f = 0; f < 288; f++) {
          const cameraPose = sampleCinemaCamera({ ...scene, camera }, f / 24);
          const pose = samplePosition(path, f / 24);
          const coords = [...cameraPose.position, ...cameraPose.target, ...pose.position, ...pose.rotation];
          if (!coords.every(Number.isFinite)) throw new Error(`${route}/${rig}/${f}`);
        }
        expect(samplePosition(path, 0).position).toEqual(path[0].position);
        expect(samplePosition(path, 12).position).toEqual(path.at(-1)?.position);
      }
    }
  });
});
