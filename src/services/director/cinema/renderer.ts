import * as THREE from 'three';
import type { CinemaScene, CinemaTarget } from '../../../types/directorCinema';
import { buildCinemaActors } from './geometry';
import { sampleCinemaCamera } from './motion';
import { createCinemaPost } from './post';
import { CINEMA_FPS, normalizeStoredCinemaScene } from './schema';

export interface CinemaBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}
export type CinemaRenderer = ReturnType<typeof createCinemaRenderer>;
type Actors = Awaited<ReturnType<typeof buildCinemaActors>>;

function matches(hit: CinemaTarget, selected: CinemaTarget) {
  return hit.actorId === selected.actorId && (!selected.partId || hit.partId === selected.partId);
}

/** Normalized visible bounds are for the floating controls only. Never paint UI on the output. */
function projectedBounds(camera: THREE.Camera, actors: Actors, target: CinemaTarget): CinemaBounds | null {
  const matrix = new THREE.Matrix4(), p = new THREE.Vector3();
  let left = 1, top = 1, right = 0, bottom = 0;
  for (const [mesh, id] of actors.selection) {
    if (!matches(id, target)) continue;
    const position = (mesh as THREE.Mesh).geometry.getAttribute('position');
    matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).multiply(mesh.matrixWorld);
    for (let i = 0; i < position.count; i++) {
      p.fromBufferAttribute(position, i).applyMatrix4(matrix);
      if (p.z < -1 || p.z > 1) continue;
      const x = (1 + p.x) / 2, y = (1 - p.y) / 2;
      left = Math.min(x, left); right = Math.max(x, right);
      top = Math.min(y, top); bottom = Math.max(y, bottom);
    }
  }
  if (left >= right || top >= bottom) return null;
  return { left: Math.max(0, left), top: Math.max(0, top), right: Math.min(1, right), bottom: Math.min(1, bottom) };
}

export function createCinemaRenderer(canvas: HTMLCanvasElement) {
  const renderer = new THREE.WebGLRenderer({ canvas, alpha: false, preserveDrawingBuffer: true, powerPreference: 'high-performance' });
  const post = createCinemaPost(renderer);
  const camera = new THREE.PerspectiveCamera(40, 16 / 9, 0.08, 4000);
  const raycaster = new THREE.Raycaster();
  const white = new THREE.MeshBasicMaterial({ color: 0xffffff });
  const black = new THREE.MeshBasicMaterial({ color: 0 });
  let actors: Actors | undefined;
  let data: CinemaScene | undefined;
  let epoch = 0, disposed = false, failed = false;
  renderer.debug.onShaderError = (gl, program, vertex, fragment) => {
    failed = true;
    console.error('Movie shader', gl.getProgramInfoLog(program), gl.getShaderInfoLog(vertex), gl.getShaderInfoLog(fragment));
  };

  function ensureActive() {
    if (disposed) throw new DOMException('电影画面已关闭', 'AbortError');
    if (failed || renderer.getContext().isContextLost()) throw new Error('电影画面渲染失败，请检查 WebGL 2 支持');
  }

  function drawMask(model: Actors, target: CinemaTarget) {
    const original = model.objects.map((mesh) => mesh.material);
    try {
      for (const mesh of model.objects) mesh.material = matches(model.selection.get(mesh)!, target) ? white : black;
      renderer.setRenderTarget(post.mask);
      renderer.render(model.group, camera);
    } finally {
      model.objects.forEach((mesh, index) => { mesh.material = original[index]; });
      renderer.setRenderTarget(null);
    }
  }

  return {
    canvas,
    async cyclesSnapshot(signal: AbortSignal) {
      const token = epoch;
      const { viewportCyclesSnapshot } = await import('./cyclesSnapshot');
      signal.throwIfAborted();
      ensureActive();
      if (!actors || !data || token !== epoch) throw new DOMException('镜头已切换', 'AbortError');
      const json = await viewportCyclesSnapshot(data, actors, signal);
      signal.throwIfAborted();
      if (token !== epoch) throw new DOMException('镜头已切换', 'AbortError');
      return json;
    },
    async load(input: CinemaScene, signal: AbortSignal) {
      ensureActive();
      const token = ++epoch;
      const scene = normalizeStoredCinemaScene(input);
      const next = await buildCinemaActors(scene, signal);
      try {
        if (token !== epoch) throw new DOMException('镜头已切换', 'AbortError');
        signal.throwIfAborted();
        if (!actors) await post.warmup(camera);
        ensureActive();
        if (token !== epoch) throw new DOMException('镜头已切换', 'AbortError');
        signal.throwIfAborted();
        post.configure(scene);
      } catch (cause) {
        next.dispose();
        throw cause;
      }
      if (actors) {
        post.scene.remove(actors.group);
        actors.dispose();
      }
      actors = next;
      data = scene;
      post.scene.add(next.group);
      return next.backend;
    },
    draw(time: number, width: number, height: number, selection?: CinemaTarget, jitter?: readonly [number, number]): CinemaBounds | null {
      ensureActive();
      if (!actors || !data) throw new Error('请先载入电影镜头');
      const t = THREE.MathUtils.clamp(time, 0, data.duration);
      const pose = sampleCinemaCamera(data, t);
      camera.aspect = width / height;
      camera.fov = THREE.MathUtils.radToDeg(2 * Math.atan(18 / (pose.focalLength * camera.aspect)));
      camera.updateProjectionMatrix();
      camera.position.set(...pose.position);
      camera.lookAt(...pose.target);
      camera.rotateZ(THREE.MathUtils.degToRad(pose.roll));
      // The terrain rays use the camera basis too. Offset both geometry and landscape by a fraction of a pixel.
      if (jitter) {
        camera.rotateY(-2 * jitter[0] / (width * camera.projectionMatrix.elements[0]));
        camera.rotateX(2 * jitter[1] / (height * camera.projectionMatrix.elements[5]));
      }
      camera.updateMatrixWorld();
      actors.at(t);
      post.resize(width, height);
      if (selection) drawMask(actors, selection);
      post.draw(camera, actors.group.children[0].position, 12 * t / data.duration, Math.round(t * CINEMA_FPS), !!selection);
      ensureActive();
      return selection ? projectedBounds(camera, actors, selection) : null;
    },
    pick(x: number, y: number): CinemaTarget | null {
      if (!actors || !data || x < 0 || y < 0 || x > 1 || y > 1) return null;
      if (Math.abs(0.5 - y) > 0.5 * camera.aspect / (data.aspectRatio === '2.39:1' ? 2.39 : 16 / 9)) return null;
      raycaster.setFromCamera(new THREE.Vector2(x * 2 - 1, 1 - y * 2), camera);
      const hit = raycaster.intersectObjects(actors.objects, false)[0];
      return hit ? actors.selection.get(hit.object) ?? null : null;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      epoch++;
      actors?.dispose();
      actors = undefined;
      white.dispose();
      black.dispose();
      post.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}
