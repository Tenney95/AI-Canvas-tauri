import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { cinemaExample, interceptor } from '../../../src/services/director/cinema/blueprints';
import { buildCinemaActors } from '../../../src/services/director/cinema/geometry';

vi.mock('../../../src/services/director/directorScultaService', () => ({
  checkSculta: async () => ({ platform: 'windows-x64', status: 'missing' }),
}));

describe('AI 电影动画 · 引擎与翼面', () => {
  it.each(['delta', 'twin', 'gull'] as const)('keeps all four exhausts visible behind %s wings', async (style) => {
    const shot = cinemaExample();
    shot.actors[0].parts = interceptor(style, 4);
    const model = await buildCinemaActors(shot, new AbortController().signal);
    try {
      model.group.updateMatrixWorld(true);
      const ray = new THREE.Raycaster();
      for (const sign of [-1, 1]) {
        for (const [x, y] of [[3.02, 0.14], [1.36, 0.04]]) {
          for (const dx of [-0.16, 0, 0.16]) {
            for (const dy of [-0.08, 0.04]) {
              ray.set(new THREE.Vector3(sign * (x + dx), y + dy, 10), new THREE.Vector3(0, 0, -1));
              const hit = ray.intersectObjects(model.objects, false)[0].object;
              expect(model.selection.get(hit)?.partId).toBe('engines');
              if (!(hit instanceof THREE.Mesh) || !(hit.material instanceof THREE.ShaderMaterial)) {
                throw new Error('Expected an exhaust mesh with a shader material');
              }
              expect(hit.material.uniforms.emission.value).toBeGreaterThan(0);
            }
          }
        }
      }
    } finally {
      model.dispose();
    }
  });
});
