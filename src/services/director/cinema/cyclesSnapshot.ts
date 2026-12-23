import * as THREE from 'three';
import type { CinemaScene } from '../../../types/directorCinema';
import { poseCinemaActor, type buildCinemaActors } from './geometry';
import { sampleCinemaCamera } from './motion';
import { CINEMA_FPS } from './schema';

type Actors = Awaited<ReturnType<typeof buildCinemaActors>>;
type Attribute = THREE.BufferAttribute | THREE.InterleavedBufferAttribute;

function tripleArray(attribute: Attribute) {
  const values: number[] = [];
  for (let i = 0; i < attribute.count; i++) {
    values.push(attribute.getX(i), attribute.getY(i), attribute.getZ(i));
  }
  if (!values.every(Number.isFinite)) throw new Error('精渲网格无效');
  // Keep the IPC envelope small without welding the model's hard edges.
  return values.map((v) => Math.round(v * 1e6) / 1e6);
}

function meshData(geometry: THREE.BufferGeometry) {
  const position = geometry.getAttribute('position');
  if (!geometry.hasAttribute('normal')) geometry.computeVertexNormals();
  const normal = geometry.getAttribute('normal');
  const index = geometry.getIndex();
  const indices = Array.from({ length: index?.count ?? position.count }, (_, i) => index ? index.getX(i) : i);
  if (indices.length % 3 || normal.count !== position.count
    || indices.some((i) => !Number.isInteger(i) || i < 0 || i >= position.count)) throw new Error('精渲网格无效');
  return { positions: tripleArray(position), normals: tripleArray(normal), indices };
}

/** No paths, object labels, shaders or model-authored code cross into Blender. */
export function buildCyclesSnapshot(scene: CinemaScene, model: Actors) {
  const frames = Math.round(scene.duration * CINEMA_FPS);
  const geometries: ReturnType<typeof meshData>[] = [];
  const lookup = new Map<THREE.BufferGeometry, number>();
  const roots = model.group.children;
  let vertices = 0, triangles = 0, total = 0;
  const objects = model.objects.map((mesh) => {
    const { geometry, material } = mesh;
    const count = (geometry.index?.count ?? geometry.getAttribute('position').count) / 3;
    total += count;
    let index = lookup.get(geometry);
    if (index === undefined) {
      triangles += count;
      vertices += geometry.getAttribute('position').count;
      if (vertices > 300_000 || triangles > 400_000) throw new Error('模型过于复杂，超出精渲上限');
      index = geometries.length;
      lookup.set(geometry, index);
      geometries.push(meshData(geometry));
    }
    if (total > 2_000_000) throw new Error('模型过于复杂，超出精渲上限');
    // Compose only the local chain. The actor root moves separately on the film timeline.
    const transform = new THREE.Matrix4();
    let parent: THREE.Object3D | null = mesh;
    while (parent && parent.parent !== model.group) {
      parent.updateMatrix();
      transform.premultiply(parent.matrix);
      parent = parent.parent;
    }
    const actor = parent ? roots.indexOf(parent) : -1;
    if (actor < 0 || !(material instanceof THREE.ShaderMaterial)
      || !(material.uniforms.paint?.value instanceof THREE.Color)) throw new Error('精渲网格无效');
    return {
      actor, geometry: index, matrix: transform.toArray(),
      color: material.uniforms.paint.value.toArray(), finish: material.name,
    };
  });

  const actors = scene.actors.map((source) => {
    const root = new THREE.Object3D();
    root.scale.setScalar(source.scale);
    return Array.from({ length: frames }, (_, i) => {
      poseCinemaActor(root, source, i / CINEMA_FPS);
      root.updateMatrix();
      return root.matrix.toArray();
    });
  });
  const lens = new THREE.PerspectiveCamera();
  const camera = Array.from({ length: frames }, (_, i) => {
    const pose = sampleCinemaCamera(scene, i / CINEMA_FPS);
    lens.position.set(...pose.position);
    lens.lookAt(...pose.target);
    lens.rotateZ(THREE.MathUtils.degToRad(pose.roll));
    lens.updateMatrix();
    return { matrix: lens.matrix.toArray(), lens: pose.focalLength };
  });
  return { version: 1, frames, aspectRatio: scene.aspectRatio, environment: { ...scene.environment },
    geometries, objects, actors, camera };
}

export function serializeCyclesSnapshot(data: ReturnType<typeof buildCyclesSnapshot>) {
  const json = JSON.stringify(data);
  // Every possible field and enum above is ASCII.
  if (json.length > 24 * 1024 * 1024) throw new Error('模型过于复杂，超出精渲上限');
  return json;
}
