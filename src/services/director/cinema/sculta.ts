import { invoke } from '@tauri-apps/api/core';
import type { BufferGeometry, Mesh } from 'three';
import type { CinemaProfile } from '../../../types/directorCinema';
import { checkSculta } from '../directorScultaService';

export type CinemaBackend = 'three' | 'sculta' | 'missing' | 'incompatible' | 'unsupported' | 'failed';
export interface CinemaProfiles {
  backend: CinemaBackend;
  meshes: Map<string, BufferGeometry>;
}

/** Only the pinned, locally generated GLB is parsed. A model can never supply a GLB, URI or script. */
async function decodeProfiles(base64: string, keys: string[], signal: AbortSignal) {
  if (!base64?.startsWith('Z2xURgIA') || base64.length > 12 * 1024 * 1024) throw new Error('Sculta GLB 无效');
  const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
  signal.throwIfAborted();
  const raw = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const { scene } = await new GLTFLoader().parseAsync(raw.buffer, '');
  scene.updateMatrixWorld(true);
  const meshes = new Map<string, BufferGeometry>();
  let vertices = 0;
  try {
    scene.traverse((child) => {
      const mesh = child as Mesh;
      if (!mesh.isMesh) return;
      const match = /^prop_m(\d+)$/.exec(mesh.name);
      const key = match && keys[Number(match[1])];
      const positions = mesh.geometry.getAttribute('position');
      if (!key || meshes.has(key) || !positions || (vertices += positions.count) > 250_000) {
        throw new Error('Sculta 网格与构件不匹配');
      }
      // Reapply the pivot translation, otherwise the centres of asymmetric profiles would drift.
      mesh.geometry.applyMatrix4(mesh.matrixWorld);
      mesh.geometry.computeBoundingSphere();
      const sphere = mesh.geometry.boundingSphere!;
      if (!(sphere.radius > 0 && sphere.radius + sphere.center.length() <= 224)) throw new Error('Sculta 网格越界');
      meshes.set(key, mesh.geometry);
    });
    if (meshes.size !== keys.length) throw new Error('Sculta 缺少构件');
    signal.throwIfAborted();
    return meshes;
  } finally {
    scene.traverse((child) => {
      const mesh = child as Mesh;
      if (mesh.isMesh) {
        for (const material of [mesh.material].flat()) material.dispose();
        if (signal.aborted || meshes.size !== keys.length) mesh.geometry.dispose();
      }
    });
  }
}

/** Batch deduplicated outlines into one cancellable native job. No Blender preview is consumed. */
export async function loadCinemaProfiles(profiles: Map<string, CinemaProfile>, signal: AbortSignal): Promise<CinemaProfiles> {
  signal.throwIfAborted();
  if (!profiles.size) return { backend: 'three', meshes: new Map() };
  try {
    const { status } = await checkSculta();
    signal.throwIfAborted();
    if (status !== 'ready') return { backend: status, meshes: new Map() };
    const requestId = crypto.randomUUID().replaceAll('-', '');
    const cancel = () => { void invoke('director_sculta', { request: { action: 'cancel', requestId } }).catch(() => undefined); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const { glbBase64 } = await invoke<{ glbBase64: string }>('director_sculta', {
        request: { action: 'cinemaGeometry', requestId, shapes: [...profiles.values()] },
      });
      signal.throwIfAborted();
      return { backend: 'sculta', meshes: await decodeProfiles(glbBase64, [...profiles.keys()], signal) };
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  } catch {
    signal.throwIfAborted();
    return { backend: 'failed', meshes: new Map() };
  }
}
