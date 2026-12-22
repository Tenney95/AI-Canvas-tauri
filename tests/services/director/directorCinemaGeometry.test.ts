import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { checkSculta } from '../../../src/services/director/directorScultaService';
import { buildCinemaActors, buildLocalGeometry } from '../../../src/services/director/cinema/geometry';
import { sampleCinemaCamera, samplePosition } from '../../../src/services/director/cinema/motion';
import { cinemaExample } from '../../../src/services/director/cinema/blueprints';
import { loadCinemaProfiles } from '../../../src/services/director/cinema/sculta';
import type { CinemaProfile } from '../../../src/types/directorCinema';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('../../../src/services/director/directorScultaService', () => ({ checkSculta: vi.fn() }));
const profiles = new Map<string, CinemaProfile>([
  ['one', { kind: 'extrude', profile: [[0, 0], [2, 0], [0, 1]], height: 1 }],
]);

describe('电影动画的本地网格', () => {
  it('maps an asymmetric XZ footprint to Y-up metres and caps a loft', () => {
    const shape = buildLocalGeometry(profiles.get('one')!);
    shape.computeBoundingBox();
    expect(shape.boundingBox?.min.toArray()).toEqual([0, -0.5, 0]);
    expect(shape.boundingBox?.max.toArray()).toEqual([2, 0.5, 1]);
    shape.dispose();
    const loft = buildLocalGeometry({ kind: 'loft', sections: [
      [-1, [[0, 0], [1, 0], [0, 1]]], [1, [[0, 0], [2, 0], [0, 1]]],
    ] });
    expect(loft.getAttribute('position').count).toBe(24);
    expect(Array.from(loft.getAttribute('normal').array).every(Number.isFinite)).toBe(true);
    loft.dispose();
  });

  it.each(['tide', 'rail'] as const)('uses a selectable %s scene in the absence of Sculta', async (kind) => {
    vi.mocked(checkSculta).mockResolvedValue({ platform: 'windows-x64', status: 'missing' });
    const scene = cinemaExample(kind);
    const actors = await buildCinemaActors(scene, new AbortController().signal);
    expect(actors.backend).toBe('missing');
    expect(invoke).not.toHaveBeenCalled();
    actors.at(2.21);
    const hull = new THREE.Box3().setFromObject(actors.group, true);
    const size = hull.getSize(new THREE.Vector3());
    expect(size.x).toBeGreaterThan(kind === 'tide' ? 9 : 3);
    expect(size.z).toBeGreaterThan(kind === 'tide' ? 7 : 37);
    for (const part of scene.actors[0].parts) {
      expect([...actors.selection.values()]).toContainEqual({ actorId: scene.actors[0].id, partId: part.id });
    }
    actors.dispose();
    expect(actors.group.children).toHaveLength(0);
  });

  it('keeps the moving nose visible in the 2.39 aperture on all 288 tracking frames', () => {
    const scene = cinemaExample('rail');
    const camera = new THREE.PerspectiveCamera(40, 16 / 9, 0.08, 4000);
    const point = new THREE.Vector3();
    let covered = 0;
    for (let frame = 0; frame < 288; frame++) {
      const t = frame / 24;
      const pose = sampleCinemaCamera(scene, t);
      camera.fov = THREE.MathUtils.radToDeg(2 * Math.atan(18 / (pose.focalLength * camera.aspect)));
      camera.updateProjectionMatrix();
      camera.position.set(...pose.position);
      camera.lookAt(...pose.target);
      camera.rotateZ(THREE.MathUtils.degToRad(pose.roll));
      camera.updateMatrixWorld();
      const [x, y, z] = samplePosition(scene.actors[0].keyframes, t).position;
      point.set(x, y + 0.83, z - 8.94).project(camera);
      if (Math.abs(point.x) < 0.96 && Math.abs(point.y) < camera.aspect / 2.39 && Math.abs(point.z) < 1) covered++;
    }
    expect(covered).toBe(288);
  });

  it('keeps work in the native request scope, calls cancel and rejects late GLB data', async () => {
    vi.mocked(checkSculta).mockResolvedValue({ platform: 'windows-x64', status: 'ready' });
    const controller = new AbortController();
    let reply!: (value: { glbBase64: string }) => void;
    const pending = new Promise<{ glbBase64: string }>((resolve) => { reply = resolve; });
    invoke.mockReturnValueOnce(pending).mockResolvedValueOnce(null);
    const result = loadCinemaProfiles(profiles, controller.signal);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce());
    const request = invoke.mock.calls[0][1].request;
    expect(request).toEqual({ action: 'cinemaGeometry', requestId: expect.stringMatching(/^[a-f0-9]{32}$/), shapes: [...profiles.values()] });
    controller.abort();
    reply({ glbBase64: 'invalid' });
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(invoke).toHaveBeenLastCalledWith('director_sculta', { request: { action: 'cancel', requestId: request.requestId } });
  });

  it('reports invalid native data and never loads external URLs', async () => {
    vi.mocked(checkSculta).mockResolvedValue({ platform: 'windows-x64', status: 'ready' });
    invoke.mockResolvedValueOnce({ glbBase64: 'https://example.invalid/a' });
    const result = await loadCinemaProfiles(profiles, new AbortController().signal);
    expect(result.backend).toBe('failed');
    expect(result.meshes.size).toBe(0);
  });
});
