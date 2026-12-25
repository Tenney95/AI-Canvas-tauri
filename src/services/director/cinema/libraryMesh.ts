/** No URLs, plugins, scripts or external buffers. Only the single-model viewer opts into embedded base maps. */
import * as THREE from 'three';
import { MODEL_LIMITS, modelLabel, type CinemaBinding } from '../../../types/cinemaLibrary';
import type { CinemaFinish } from '../../../types/directorCinema';
import { loadBaseMaps, prepareBaseMaps } from './libraryTextures';

type Solid = THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
const fail = (): never => { throw new Error('仅支持内嵌几何与纯色材质的静态三角网格 GLB'); };
const over = (): never => { throw new Error('模型过于复杂，超出精渲上限'); };
const count = (n: unknown, limit: number) => {
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0 || n > limit) return fail();
  return n;
};
function entries(value: unknown, max: number) {
  if (!Array.isArray(value) || value.length > max || value.some((v) => !v || typeof v !== 'object' || Array.isArray(v))) return fail();
  return value as Record<string, unknown>[];
}

/** Check graph expansion and typed-array budgets before handing any bytes to GLTFLoader. */
function inspect(bytes: Uint8Array, allowMaps: boolean) {
  if (bytes.length < 32 || bytes.length > MODEL_LIMITS.glb) return fail();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u = (n: number) => view.getUint32(n, true);
  const jsonLength = u(12), bin = 20 + jsonLength;
  if (u(0) !== 0x46546c67 || u(4) !== 2 || u(8) !== bytes.length || u(16) !== 0x4e4f534a
    || jsonLength % 4 || jsonLength > 4 * 1024 * 1024 || bin + 8 >= bytes.length
    || u(bin + 4) !== 0x004e4942 || u(bin) !== bytes.length - bin - 8) return fail();
  const json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(20, bin)), (k, v) => {
    if (['uri', 'extensions', '__proto__', 'prototype', 'constructor', 'sparse', 'targets', 'weights',
      'skin', 'camera', 'canvasMapSlot'].includes(k)
      || (k.endsWith('Texture') && !(allowMaps && k === 'baseColorTexture'))) return fail();
    return v;
  });
  if (json?.asset?.version !== '2.0' || (!allowMaps && (json.images?.length || json.textures?.length)) || json.extensionsUsed?.length
    || json.extensionsRequired?.length || json.animations?.length || json.skins?.length || json.buffers?.length !== 1
    || Math.abs(count(json.buffers[0]?.byteLength, u(bin)) - u(bin)) > 3) return fail();
  const views = entries(json.bufferViews, 8192);
  for (const v of views) {
    if (v.buffer !== 0 || count(v.byteOffset ?? 0, u(bin)) + count(v.byteLength, u(bin)) > u(bin)) return fail();
  }
  const textures = allowMaps ? prepareBaseMaps(bytes, bin, json, views) : undefined;
  const accessors = entries(json.accessors, 8192);
  for (const a of accessors) {
    const v = views[count(a.bufferView, views.length - 1)];
    const n = count(a.count, MODEL_LIMITS.triangles * 3);
    if (!n || a.normalized) return fail();
    const size = a.componentType === 5126 || a.componentType === 5125 ? 4
      : a.componentType === 5123 ? 2 : a.componentType === 5121 ? 1 : fail();
    const width = size * (a.type === 'SCALAR' ? 1 : a.type === 'VEC3' ? 3 : a.type === 'VEC2' ? 2 : a.type === 'VEC4' ? 4 : fail());
    const stride = count(v.byteStride ?? width, 252);
    if (stride < width || count(a.byteOffset ?? 0, u(bin)) + (n - 1) * stride + width > Number(v.byteLength)) return fail();
  }
  const nodes = entries(json.nodes, 2048), meshes = entries(json.meshes, MODEL_LIMITS.meshes);
  const scenes = entries(json.scenes, 1);
  if (!Array.isArray(scenes[0]?.nodes) || !scenes[0].nodes.length) return fail();
  const seen = new Set<number>();
  let vertices = 0, triangles = 0, primitiveCount = 0;
  function walk(index: unknown, depth: number) {
    const id = count(index, nodes.length - 1);
    if (depth > 32 || seen.has(id)) return fail();
    seen.add(id);
    const node = nodes[id];
    if (node.mesh !== undefined) {
      for (const p of entries(meshes[count(node.mesh, meshes.length - 1)].primitives, MODEL_LIMITS.meshes)) {
        if ((p.mode ?? 4) !== 4 || !p.attributes || typeof p.attributes !== 'object') return fail();
        const attributes = p.attributes as Record<string, unknown>;
        if (textures?.mapped.has(p.material as number) && attributes.TEXCOORD_0 === undefined) return fail();
        const pos = accessors[count(attributes.POSITION, accessors.length - 1)];
        if (pos.componentType !== 5126 || pos.type !== 'VEC3') return fail();
        const points = Number(pos.count);
        for (const [key, value] of Object.entries(attributes)) {
          const a = accessors[count(value, accessors.length - 1)];
          if (!['POSITION', 'NORMAL', 'TEXCOORD_0', 'TANGENT'].includes(key) || a.count !== points
            || a.componentType !== 5126 || (key === 'NORMAL' && a.type !== 'VEC3')
            || (key === 'TEXCOORD_0' && a.type !== 'VEC2') || (key === 'TANGENT' && a.type !== 'VEC4')) return fail();
        }
        const ix = p.indices === undefined ? null : accessors[count(p.indices, accessors.length - 1)];
        if (ix && (ix.type !== 'SCALAR' || ix.componentType === 5126)) return fail();
        const elements = Number(ix?.count ?? points);
        if (elements % 3) return fail();
        vertices += points;
        triangles += elements / 3;
        if (++primitiveCount > MODEL_LIMITS.meshes || vertices > MODEL_LIMITS.vertices
          || triangles > MODEL_LIMITS.triangles) return over();
      }
    }
    if (node.children !== undefined) {
      if (!Array.isArray(node.children)) return fail();
      for (const child of node.children) walk(child, depth + 1);
    }
  }
  for (const root of scenes[0].nodes) walk(root, 0);
  if (!triangles) return fail();
  return { stats: { triangles, vertices, primitiveCount }, textures,
    singlePrimitive: meshes.length === 1 && primitiveCount === 1 && seen.size === nodes.length };
}

export function libraryFinish(material: THREE.MeshStandardMaterial): CinemaFinish {
  if (material.emissive?.getHex()) return 'light';
  if (material.transparent && material.opacity < 1) return 'glass';
  if (material.metalness >= 0.55) return 'alloy';
  if (material.roughness > 0.55 && material.color.getHSL({ h: 0, s: 0, l: 0 }).l < 0.12) return 'rubber';
  return 'paint';
}

export async function decodeLibraryMesh(bytes: Uint8Array, signal: AbortSignal, mode: 'shot' | 'viewer' = 'shot') {
  signal.throwIfAborted();
  const { stats, textures, singlePrimitive } = inspect(bytes, mode === 'viewer');
  const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
  signal.throwIfAborted();
  const manager = new THREE.LoadingManager().setURLModifier(fail);
  const { scene } = await new GLTFLoader(manager).parseAsync(Uint8Array.from(textures?.data ?? bytes).buffer, '');
  const maps: THREE.Texture[] = [];
  const meshes: Solid[] = [];
  scene.traverse((o) => { if (o instanceof THREE.Mesh) meshes.push(o as Solid); });
  const dispose = () => {
    for (const map of maps.splice(0)) {
      map.dispose();
      (map.image as ImageBitmap).close();
    }
    for (const mesh of meshes) {
      mesh.geometry.dispose();
      for (const material of [mesh.material].flat()) material.dispose();
    }
  };
  try {
    signal.throwIfAborted();
    if (meshes.length !== stats.primitiveCount) return fail();
    if (textures) await loadBaseMaps(textures.slots, signal, maps);
    const used = new Set<THREE.Texture>();
    scene.updateMatrixWorld(true);
    for (const mesh of meshes) {
      const geo = mesh.geometry, position = geo.getAttribute('position');
      if (!(mesh.material instanceof THREE.MeshStandardMaterial) || !position
        || !mesh.matrixWorld.elements.every(Number.isFinite) || Math.abs(mesh.matrixWorld.determinant()) < 1e-12
        || !mesh.material.color.toArray().every((v) => Number.isFinite(v) && v >= 0 && v <= 1)) return fail();
      if (geo.index) for (let i = 0; i < geo.index.count; i++) if (geo.index.getX(i) >= position.count) return fail();
      if (!geo.getAttribute('normal')) geo.computeVertexNormals();
      const normal = geo.getAttribute('normal');
      const uv = geo.getAttribute('uv');
      const slot = mesh.material.userData.canvasMapSlot;
      if (slot !== undefined) {
        if (!uv || !maps[slot]) return fail();
        mesh.material.map = maps[slot];
        used.add(maps[slot]);
      }
      for (let i = 0; i < position.count; i++) {
        if (uv && !(Math.abs(uv.getX(i)) <= 1e5 && Math.abs(uv.getY(i)) <= 1e5)) return fail();
        if (!(Math.abs(position.getX(i)) <= 3000 && Math.abs(position.getY(i)) <= 3000 && Math.abs(position.getZ(i)) <= 3000
          && Math.abs(normal.getX(i)) <= 1.0001 && Math.abs(normal.getY(i)) <= 1.0001 && Math.abs(normal.getZ(i)) <= 1.0001)) return fail();
      }
      // Imported min/max are untrusted, including for picking and preview framing.
      geo.computeBoundingBox();
      geo.computeBoundingSphere();
    }
    if (used.size !== maps.length) return fail();
    const bounds = new THREE.Box3().setFromObject(scene);
    if (bounds.isEmpty() || !(bounds.getSize(new THREE.Vector3()).length() > 1e-6)
      || ![...bounds.min.toArray(), ...bounds.max.toArray()].every((n) => Math.abs(n) <= 3000)) return fail();
    const groups = new Map<string, THREE.Object3D>();
    const roots = scene.children.length === 1 ? scene.children[0].children : scene.children;
    const duplicates = new Set<string>();
    for (const root of roots) {
      if (!(root instanceof THREE.Mesh) && !root.children.length) continue;
      let name: string;
      try { name = modelLabel(root.userData.name ?? root.name); } catch { continue; }
      if (groups.has(name)) duplicates.add(name);
      groups.set(name, root);
    }
    for (const name of duplicates) groups.delete(name);
    return { scene, bounds, stats, groups, dispose, textured: maps.length > 0,
      editable: singlePrimitive && !maps.length ? meshes[0] : undefined };
  } catch (cause) {
    dispose();
    throw cause;
  }
}

export type LibraryMesh = Awaited<ReturnType<typeof decodeLibraryMesh>>;

export function modelComponent(model: LibraryMesh, binding: Pick<CinemaBinding, 'group'>) {
  const subject = binding.group ? model.groups.get(binding.group) : model.scene;
  if (!subject) throw new Error('该版本没有对应的模型部件');
  return subject;
}
