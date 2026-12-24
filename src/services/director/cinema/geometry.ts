import * as THREE from 'three';
import { mergeGeometries, toCreasedNormals } from 'three/addons/utils/BufferGeometryUtils.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import type { CinemaGeometry, CinemaPiece, CinemaProfile, CinemaScene, CinemaTarget, Point } from '../../../types/directorCinema';
import type { LibraryMesh } from './libraryMesh';
import type { readShotModel } from './libraryFiles';
import { MODEL_LIMITS } from '../../../types/cinemaLibrary';
import { loadCinemaProfiles } from './sculta';
import { samplePosition } from './motion';

const rad = THREE.MathUtils.degToRad;
const points2 = (p: Point[]) => p.map(([x, y]) => new THREE.Vector2(x, y));

/** Match the native loft's vertex correspondence, including the original local pivot. */
function loft(sections: [number, Point[]][]) {
  const geometry = new THREE.BufferGeometry();
  const vertices: number[] = [], indices: number[] = [];
  const width = sections[0][1].length;
  const clockwise = THREE.ShapeUtils.isClockWise(points2(sections[0][1]));
  sections.forEach(([z, points], i) => {
    const start = i * width;
    for (const [x, y] of points) vertices.push(x, y, z);
    if (i > 0) for (let j = 0; j < width; j++) {
      const a = start + j, b = start + (j + 1) % width;
      if (clockwise) indices.push(a - width, b, b - width, a - width, a, b);
      else indices.push(a - width, b - width, b, a - width, b, a);
    }
    if (i === 0 || i === sections.length - 1) {
      for (const [a, b, c] of THREE.ShapeUtils.triangulateShape(points2(points), [])) {
        if (i === 0) indices.push(c, b, a);
        else indices.push(start + a, start + b, start + c);
      }
    }
  });
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
  geometry.setIndex(indices);
  const surface = geometry.toNonIndexed();
  surface.computeVertexNormals();
  geometry.dispose();
  return surface;
}

export function buildLocalGeometry(shape: CinemaGeometry): THREE.BufferGeometry {
  switch (shape.kind) {
    case 'extrude': {
      const footprint = new THREE.Shape(shape.profile.map(([x, z]) => new THREE.Vector2(x, -z)));
      // Exact axis exchange, with translation in the same pass as the native pivot.
      const toYUp = new THREE.Matrix4().set(
        1, 0, 0, 0,
        0, 0, 1, -shape.height / 2,
        0, -1, 0, 0,
        0, 0, 0, 1,
      );
      return new THREE.ExtrudeGeometry(footprint, { depth: shape.height, bevelEnabled: false }).applyMatrix4(toYUp);
    }
    case 'loft': return loft(shape.sections);
    case 'lathe': {
      const points = points2(shape.profile);
      return new THREE.LatheGeometry([new THREE.Vector2(0, points[0].y), ...points,
        new THREE.Vector2(0, points.at(-1)!.y)], 40);
    }
    case 'tube': return new THREE.TubeGeometry(new THREE.CatmullRomCurve3(
      shape.points.map((p) => new THREE.Vector3(...p))), shape.points.length * 5, shape.radius, 8);
    case 'box': return new RoundedBoxGeometry(...shape.size, 1, Math.min(0.085, Math.min(...shape.size) * 0.14));
    case 'cylinder': return new THREE.CylinderGeometry(0.5, 0.5, 1, 32).scale(...shape.size);
    case 'ellipsoid': return new THREE.SphereGeometry(0.5, 32, 20).scale(...shape.size);
  }
}

// Linear HDR values feed the same bloom and shoulder as the atmosphere. Detail is anchored
// to the model, so panel seams and the brushed finish do not swim during camera moves.
function surface(piece: Pick<CinemaPiece, 'finish'> & { color: THREE.ColorRepresentation }, scene: CinemaScene) {
  const { finish } = piece;
  const night = scene.environment.sky === 'night' || scene.environment.landscape === 'space';
  const guardFloor = scene.environment.landscape === 'snow' && scene.actors.some((actor) => actor.model);
  const material = new THREE.ShaderMaterial({
    name: finish,
    defines: guardFloor ? { PRESERVE_FLOOR: 1 } : {},
    uniforms: {
      depthSteps: { value: 2048 },
      paint: { value: new THREE.Color(piece.color) },
      polish: { value: finish === 'glass' ? 0.98 : finish === 'alloy' ? 0.71 : finish === 'rubber' ? 0.03 : 0.38 },
      emission: { value: finish === 'jet' ? 9 : finish === 'light' ? 1.05 : 0 },
      daylight: { value: night ? 0.31 : scene.environment.sky === 'noon' ? 1.33 : 0.89 },
      fogScale: { value: scene.environment.haze },
    },
    vertexShader: `
      varying vec3 surfaceNormal, ray, local;
      void main(){
        local=position;
        vec4 world=modelMatrix*vec4(position,1.);
        ray=cameraPosition-world.xyz;
        surfaceNormal=normalize(mat3(modelMatrix)*normal);
        gl_Position=projectionMatrix*viewMatrix*world;
      }`,
    fragmentShader: `
      varying vec3 surfaceNormal, ray, local;
      uniform vec3 paint;
      uniform float polish, emission, daylight, fogScale, depthSteps;
      void main(){
        vec3 N=normalize(surfaceNormal), V=normalize(ray);
        vec3 R=reflect(-V,N), L=normalize(vec3(.31,.52,-.82));
        float rim=pow(1.-clamp(dot(N,V),0.,1.),3.);
        float glass=step(.94,polish);
        float top=clamp(N.y*.65+.45,0.,1.);
        vec3 sky=mix(vec3(.018,.034,.057),vec3(.65,.8,.91),smoothstep(-.17,.29,R.y));
        sky+=exp(-abs(R.y-.06)*12.)*vec3(.69,.53,.39);
        float shine=pow(max(0.,dot(R,L)),mix(12.,100.,polish));
        vec3 light=mix(vec3(.11,.17,.25),vec3(.53,.67,.85),top);
        light+=vec3(1.44,.94,.48)*max(0.,dot(N,L));
        vec3 plate=abs(fract(local*vec3(1.81,1.05,1.21)+.04)-.5);
        float seam=smoothstep(.477,.5,max(max(plate.x,plate.y),plate.z));
        float micro=fract(sin(dot(floor(local*vec3(141.,33.,247.)),vec3(5.5,2.7,81.3)))*5433.);
        float detail=mix(1.-.23*seam+.08*(micro-.5),1.,smoothstep(9.,39.,length(ray)));
        // A dark laminated windscreen catches the horizon but transmits most of the sky.
        float ridge=.07+.057*sin(R.x*12.+R.z*3.)+.016*sin(R.x*57.);
        sky*=.35+.65*smoothstep(ridge-.015,ridge+.015,R.y);
        vec3 c=paint*light*detail+sky*mix(.027+.14*polish*polish+rim*.26,.028+.09*rim,glass);
        c+=vec3(1.,.74,.51)*(shine*(.25+polish*2.)+rim*.12*top*(1.-glass));
        c*=daylight;
        c+=emission*paint;
        c=mix(c,vec3(.093,.148,.187)*daylight,(1.-exp(-length(ray)*.0033*fogScale))*.81);
        float depthCode=1./(1.+.02*length(ray));
        #ifdef PRESERVE_FLOOR
          // The composite compares this quantized inverse distance with a continuous
          // ground plane. Never round a surface above that plane behind it.
          if(ray.y>0. && ray.y<=cameraPosition.y)
            depthCode=ceil(depthCode*depthSteps)/depthSteps;
        #endif
        gl_FragColor=vec4(c,depthCode);
      }`,
  });
  if (guardFloor) material.onBeforeRender = (renderer) => {
    material.uniforms.depthSteps.value = renderer.getRenderTarget()?.texture.type === THREE.UnsignedByteType ? 255 : 2048;
  };
  return material;
}

export function poseCinemaActor(root: THREE.Object3D, actor: CinemaScene['actors'][number], time: number) {
  const { position, rotation } = samplePosition(actor.keyframes, time);
  root.position.set(...position);
  root.rotation.set(rad(rotation[0]), rad(rotation[1]), rad(rotation[2]), 'YXZ');
}

function alignModel(component: THREE.Object3D, actor: CinemaScene['actors'][number]) {
  const matrix = actor.model?.group ? component.matrixWorld.clone().invert() : new THREE.Matrix4();
  const rest = actor.model?.restRotation;
  if (rest) matrix.premultiply(new THREE.Matrix4().makeRotationFromEuler(
    new THREE.Euler(rad(rest[0]), rad(rest[1]), rad(rest[2]), 'YXZ')).invert());
  if (!actor.model?.fit) return matrix;

  const source = new THREE.Box3(), dest = new THREE.Box3();
  component.traverse((o) => {
    if (o instanceof THREE.Mesh) source.union(o.geometry.boundingBox.clone().applyMatrix4(
      new THREE.Matrix4().multiplyMatrices(matrix, o.matrixWorld)));
  });
  // Measure the prior design in actor-local space. Do not change scale, keyframes or camera.
  for (const part of actor.parts) for (const piece of part.pieces) {
    const geo = buildLocalGeometry(piece.geometry);
    geo.computeBoundingBox();
    const [x, y, z] = piece.rotation;
    const rotation = new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(rad(x), rad(y), rad(z), 'YXZ'));
    for (const sign of piece.mirror ? [1, -1] : [1]) {
      for (let i = 0; i < (piece.repeat?.count ?? 1); i++) {
        const offset = new THREE.Vector3(...piece.at);
        if (piece.repeat) offset.addScaledVector(new THREE.Vector3(...piece.repeat.step), i);
        const local = new THREE.Matrix4().makeTranslation(...part.anchor).multiply(new THREE.Matrix4().makeScale(sign, 1, 1))
          .multiply(rotation.clone().setPosition(offset));
        dest.union(geo.boundingBox!.clone().applyMatrix4(local));
      }
    }
    geo.dispose();
  }
  const size = (box: THREE.Box3) => Math.max(...box.getSize(new THREE.Vector3()).toArray());
  const scale = size(dest) / size(source);
  if (!(scale > 0 && scale <= 1024)) throw new Error('模型尺寸不适合当前对象');
  const offset = dest.getCenter(new THREE.Vector3()).addScaledVector(source.getCenter(new THREE.Vector3()), -scale);
  offset.y = dest.min.y - source.min.y * scale;
  return matrix.premultiply(new THREE.Matrix4().makeScale(scale, scale, scale).setPosition(offset));
}

/** The per-object budget applies to the complete shot. Static GLB fragments may share a draw only
 * within one actor, one material and an identical transform. No welding, winding or pivot changes. */
function batchStaticMeshes(objects: THREE.Mesh[], selection: Map<THREE.Object3D, CinemaTarget>,
  baked: Set<THREE.BufferGeometry>) {
  const batches = new Map<string, THREE.Mesh[]>();
  let vertices = 0;
  for (const mesh of objects) {
    // Local editable pieces use pivots and part-level picking. Leave those completely untouched.
    if (mesh.matrixAutoUpdate || Array.isArray(mesh.material)) continue;
    const { geometry } = mesh;
    vertices += geometry.getAttribute('position').count;
    if (vertices > MODEL_LIMITS.vertices) throw new Error('模型过于复杂，超出精渲上限');
    const format = Object.keys(geometry.attributes).sort().map((k) => k + geometry.getAttribute(k).itemSize);
    const key = [mesh.parent!.id, mesh.material.uuid, !!geometry.index, ...format, ...mesh.matrix.elements].join(':');
    const group = batches.get(key);
    if (group) group.push(mesh);
    else batches.set(key, [mesh]);
  }
  for (const group of batches.values()) {
    if (group.length < 2) continue;
    const geometry = mergeGeometries(group.map((mesh) => mesh.geometry));
    if (!geometry) throw new Error('精渲网格无效');
    baked.add(geometry);
    group[0].geometry = geometry;
    for (const mesh of group.slice(1)) {
      mesh.removeFromParent();
      selection.delete(mesh);
    }
  }
  return objects.filter((mesh) => selection.has(mesh));
}

export async function buildCinemaActors(scene: CinemaScene, signal: AbortSignal,
  readModel?: typeof readShotModel) {
  const profiles = new Map<string, CinemaProfile>();
  for (const actor of scene.actors.filter((a) => a.model?.kind !== 'glb')) for (const part of actor.parts) for (const { geometry } of part.pieces) {
    if (geometry.kind === 'loft' || geometry.kind === 'extrude' || geometry.kind === 'lathe') {
      profiles.set(JSON.stringify(geometry), geometry);
    }
  }
  const { backend, meshes } = await loadCinemaProfiles(profiles, signal);
  const smoothed = new Set<string>();
  const group = new THREE.Group();
  const materials = new Map<string, THREE.Material>();
  let objects: THREE.Mesh[] = [];
  const selection = new Map<THREE.Object3D, CinemaTarget>();
  const imported = new Map<string, LibraryMesh>();
  const baked = new Set<THREE.BufferGeometry>();
  const dispose = () => {
    for (const geometry of baked) geometry.dispose();
    for (const resource of imported.values()) resource.dispose();
    for (const g of meshes.values()) g.dispose();
    for (const m of materials.values()) m.dispose();
    group.clear();
  };
  try {
    signal.throwIfAborted();
    for (const actor of scene.actors) {
      const root = new THREE.Group();
      root.scale.setScalar(actor.scale);
      group.add(root);
      if (actor.model) {
        const { revision, kind } = actor.model;
        const read = readModel ?? (await import('./libraryFiles')).readShotModel;
        if (kind === 'shape') await read(actor, signal);
        else {
          const { decodeLibraryMesh, modelComponent, libraryFinish } = await import('./libraryMesh');
          // A digest shared by two catalog entries does not authorize a missing model ID.
          const cacheKey = actor.model.modelId + ':' + revision;
          let model = imported.get(cacheKey);
          if (!model) {
            const bytes = await read(actor, signal);
            if (!bytes) throw new Error('镜头引用的三维资产版本不存在');
            model = await decodeLibraryMesh(bytes, signal);
            imported.set(cacheKey, model);
          }
          const component = modelComponent(model, actor.model);
          const basis = alignModel(component, actor);
          const start = objects.length;
          component.traverse((o) => {
            if (!(o instanceof THREE.Mesh)) return;
            const original = o.material as THREE.MeshStandardMaterial;
            const finish = libraryFinish(original);
            const key = finish + original.side + ':' + original.color.toArray().join(',');
            const material = materials.get(key) ?? surface({ finish, color: original.color }, scene);
            material.side = original.side;
            materials.set(key, material);
            const mesh = new THREE.Mesh(o.geometry, material);
            mesh.matrixAutoUpdate = false;
            mesh.matrix.multiplyMatrices(basis, o.matrixWorld);
            // Blender's local transforms must be rigid. Bake any scale/shear into a private
            // geometry for both engines, keeping reflection in the transform for face winding.
            const gram = new THREE.Matrix3().setFromMatrix4(mesh.matrix);
            const metric = gram.clone().transpose().multiply(gram);
            if (metric.elements.some((v, i) => Math.abs(v - (i % 4 === 0 ? 1 : 0)) > 1e-6)) {
              const reflected = mesh.matrix.determinant() < 0;
              const mirror = new THREE.Matrix4().makeScale(reflected ? -1 : 1, 1, 1);
              const local = mesh.matrix.clone().setPosition(0, 0, 0).premultiply(mirror);
              mesh.geometry = o.geometry.clone().applyMatrix4(local);
              baked.add(mesh.geometry);
              mesh.matrix.copy(mirror.copyPosition(mesh.matrix));
            }
            root.add(mesh);
            objects.push(mesh);
            selection.set(mesh, { actorId: actor.id });
          });
          if (objects.length === start) throw new Error('该版本没有对应的模型部件');
          continue;
        }
      }
      for (const part of actor.parts) {
        const target = { actorId: actor.id, partId: part.id };
        const pivot = new THREE.Group();
        pivot.position.set(...part.anchor);
        root.add(pivot);
        for (const piece of part.pieces) {
          const key = JSON.stringify(piece.geometry);
          let geometry = meshes.get(key) ?? buildLocalGeometry(piece.geometry);
          if (piece.geometry.kind === 'loft' && !smoothed.has(key)) {
            const curved = toCreasedNormals(geometry, rad(44));
            if (curved !== geometry) geometry.dispose();
            geometry = curved;
            smoothed.add(key);
          }
          meshes.set(key, geometry);
          const materialKey = piece.finish + piece.color;
          const material = materials.get(materialKey) ?? surface(piece, scene);
          materials.set(materialKey, material);
          for (const sign of piece.mirror ? [1, -1] : [1]) {
            const base = new THREE.Group();
            base.scale.x = sign;
            pivot.add(base);
            for (let i = 0; i < (piece.repeat?.count ?? 1); i++) {
              const mesh = new THREE.Mesh(geometry, material);
              mesh.position.set(...piece.at);
              if (piece.repeat) mesh.position.addScaledVector(new THREE.Vector3(...piece.repeat.step), i);
              mesh.rotation.set(rad(piece.rotation[0]), rad(piece.rotation[1]), rad(piece.rotation[2]), 'YXZ');
              base.add(mesh);
              objects.push(mesh);
              selection.set(mesh, target);
            }
          }
        }
      }
    }
    if (imported.size) {
      const triangles = objects.reduce((sum, mesh) => sum +
        (mesh.geometry.index?.count ?? mesh.geometry.getAttribute('position').count) / 3, 0);
      if (triangles > MODEL_LIMITS.triangles) throw new Error('模型过于复杂，超出精渲上限');
      if (objects.length > MODEL_LIMITS.meshes) objects = batchStaticMeshes(objects, selection, baked);
      if (objects.length > MODEL_LIMITS.meshes) throw new Error('模型过于复杂，超出精渲上限');
    }
    signal.throwIfAborted();
  } catch (cause) {
    dispose();
    throw cause;
  }
  return {
    group, backend, objects, selection, dispose,
    at(time: number) {
      group.children.forEach((actor, i) => {
        poseCinemaActor(actor, scene.actors[i], time);
      });
      group.updateMatrixWorld(true);
    },
  };
}
