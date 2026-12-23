import * as THREE from 'three';
import { toCreasedNormals } from 'three/addons/utils/BufferGeometryUtils.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import type { CinemaGeometry, CinemaPiece, CinemaProfile, CinemaScene, CinemaTarget, Point } from '../../../types/directorCinema';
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
function surface(piece: CinemaPiece, scene: CinemaScene) {
  const { finish } = piece;
  const night = scene.environment.sky === 'night' || scene.environment.landscape === 'space';
  return new THREE.ShaderMaterial({
    name: finish,
    uniforms: {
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
      uniform float polish, emission, daylight, fogScale;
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
        gl_FragColor=vec4(c,1./(1.+.02*length(ray)));
      }`,
  });
}

export function poseCinemaActor(root: THREE.Object3D, actor: CinemaScene['actors'][number], time: number) {
  const { position, rotation } = samplePosition(actor.keyframes, time);
  root.position.set(...position);
  root.rotation.set(rad(rotation[0]), rad(rotation[1]), rad(rotation[2]), 'YXZ');
}

export async function buildCinemaActors(scene: CinemaScene, signal: AbortSignal) {
  const profiles = new Map<string, CinemaProfile>();
  for (const actor of scene.actors) for (const part of actor.parts) for (const { geometry } of part.pieces) {
    if (geometry.kind === 'loft' || geometry.kind === 'extrude' || geometry.kind === 'lathe') {
      profiles.set(JSON.stringify(geometry), geometry);
    }
  }
  const { backend, meshes } = await loadCinemaProfiles(profiles, signal);
  const smoothed = new Set<string>();
  const group = new THREE.Group();
  const materials = new Map<string, THREE.Material>();
  const objects: THREE.Mesh[] = [];
  const selection = new Map<THREE.Object3D, CinemaTarget>();
  const dispose = () => {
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
