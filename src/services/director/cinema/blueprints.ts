/** Procedural starting shapes. Baking yields the same editable pieces as a custom design. */
import type { CinemaFinish, CinemaGeometry, CinemaPart, CinemaPiece, CinemaScene, CinemaTarget, Point, Vec3 } from '../../../types/directorCinema';
import { cameraFrames, routeFrames } from './motion';
import {
  choice, cinemaMotion, cinemaVector, list, normalizeCinemaScene, object, paint, replaceCinemaTarget, scalar,
} from './schema';

const dark = '#202937', steel = '#798999', brass = '#dd9744';
const zero: Vec3 = [0, 0, 0];
const along: Vec3 = [90, 0, 0];

function build(geometry: CinemaGeometry, at: Vec3, color: string, finish: CinemaFinish = 'paint',
  mirror = false, rotation: Vec3 = zero): CinemaPiece {
  return { geometry, at, rotation, color, finish, ...(mirror && { mirror }) };
}
function box(size: Vec3, at: Vec3, color: string, finish: CinemaFinish = 'paint', mirror = false, rotation: Vec3 = zero) {
  return build({ kind: 'box', size }, at, color, finish, mirror, rotation);
}
function plate(profile: Point[], height: number, y: number, color: string, angle = 0) {
  return build({ kind: 'extrude', profile, height }, [0, y, 0], color, 'paint', true, [0, 0, angle]);
}
function repeat(p: CinemaPiece, count: number, step: Vec3): CinemaPiece {
  return { ...p, repeat: { count, step } };
}
function ring(w: number, h: number, y: number): Point[] {
  return [[-0.68 * w, y - h], [0.68 * w, y - h], [w, y - h * 0.39], [w, y + h * 0.39],
    [0.62 * w, y + h], [-0.62 * w, y + h], [-w, y + h * 0.39], [-w, y - h * 0.39]];
}
function body(sections: [number, number, number, number][], color: string, finish: CinemaFinish = 'paint') {
  return build({ kind: 'loft', sections: sections.map(([z, w, h, y]) => [z, ring(w, h, y)]) }, zero, color, finish);
}
function part(id: string, name: string, pieces: CinemaPiece[]): CinemaPart {
  return { id, name, anchor: zero, pieces };
}

export function wingDesign(style: 'delta' | 'gull' | 'twin', color: string, trim: string): CinemaPiece[] {
  const twin = style === 'twin', gull = style !== 'delta';
  const tip = twin ? 5.85 : gull ? 6.22 : 5.4;
  const z = gull ? 1.36 : 2.56, y = gull ? 0.92 : 0.24;
  const pieces = [
    plate([[0.53, -1.88], [tip, z - 0.61], [tip, z + 0.63], [3.76, 3.18], [0.52, 1.82]], 0.26, -0.21, color, 4.6),
    plate([[1.31, -1.23], [tip - 0.24, z - 0.38], [tip - 0.45, z + 0.11], [1.15, 0.44]], 0.042, -0.07, steel, 4.6),
    plate([[3.62, 0.89], [3.9, 1.1], [4.12, 3.06], [3.76, 3.19]], 0.283, -0.21, trim, 4.6),
    plate([[1.5, 1.81], [3.43, 2.64], [3.54, 3.14], [1.58, 2.29]], 0.175, -0.245, dark, 4.6),
    box([0.142, 0.185, 1.42], [tip - 0.05, 0.08 * tip - 0.2, z], dark, 'alloy', true),
    box([0.084, 1.44, 1.22], [1.93, 0.61, 1.89], color, 'paint', true, [27, 8, -28]),
    box([0.1, 0.14, 1.24], [2.21, 1.17, 2.17], trim, 'paint', true, [27, 8, -28]),
    box([0.14, 0.111, 0.2], [tip, y, z + 0.62], '#31ffbf', 'light'),
    box([0.14, 0.111, 0.2], [-tip, y, z + 0.62], '#ff301d', 'light'),
  ];
  if (gull) pieces.push(
    box([0.135, 1.49, 1.31], [tip - 0.16, 0.92, z], color, 'paint', true, [10, 0, -13]),
    box([0.139, 0.24, 1.34], [tip - 0.031, 1.5, z + 0.103], trim, 'alloy', true, [10, 0, -13]),
  );
  if (twin) pieces.push(
    plate([[0.73, -1.04], [5.76, 0.81], [5.76, 1.95], [0.7, 0.66]], 0.152, 0.48, color, 6.1),
    plate([[1.34, -0.39], [5.74, 1.32], [5.74, 1.56], [1.34, 0.08]], 0.18, 0.48, trim, 6.1),
    box([0.1, 0.89, 0.83], [3.11, 0.41, 0.99], dark, 'alloy', true, [11, 0, 21]),
  );
  return pieces;
}

export function engineDesign(count: 2 | 4, color: string, glow: string): CinemaPiece[] {
  const result: CinemaPiece[] = [];
  for (let i = 0; i < count / 2; i++) {
    const x = i ? 3.02 : 1.36, r = i ? 0.64 : 1, y = i ? 0.14 : 0.04;
    // Keep the exhaust plane behind the trailing edge when scaling the smaller outboard nacelles.
    const aft = (1 - r) * (3.332 - 2);
    const turbine = (profile: Point[], c: string, finish: CinemaFinish) => build({
      kind: 'lathe', profile: profile.map(([w, z]) => [w * r, (z - 2) * r + 2]),
    }, [x, y, aft], c, finish, true, along);
    result.push(
      turbine([[0.27, -1.56], [0.59, 0.25], [0.698, 1.06], [0.67, 2.35], [0.535, 2.9]], color, 'paint'),
      turbine([[0.7, 1.48], [0.706, 1.54], [0.692, 1.72]], dark, 'rubber'),
      turbine([[0.68, 2.22], [0.712, 2.33], [0.655, 2.49]], steel, 'alloy'),
      turbine([[0.61, 2.65], [0.673, 2.81], [0.59, 3.21]], dark, 'alloy'),
      turbine([[0.59, 3.2], [0.58, 3.27]], steel, 'alloy'),
      turbine([[0.486, 3.27], [0.418, 3.332]], glow, 'jet'),
      box([0.07, 0.047, r * 2.14], [x, y + 0.682 * r, 1.43 + aft], brass, 'paint', true),
    );
  }
  return result;
}

export function interceptor(style: 'delta' | 'gull' | 'twin' = 'delta', engines: 2 | 4 = 2,
  color = '#697c91', trim = '#df9142', glow = '#69deff'): CinemaPart[] {
  return [
    part('hull', '机身', [
      body([[-4.2, 0.13, 0.095, 0], [-2.87, 0.47, 0.28, 0.04], [-0.8, 0.92, 0.56, 0.03],
        [0.26, 1.07, 0.645, 0], [2.38, 0.82, 0.55, -0.075], [3.21, 0.608, 0.44, -0.075]], color),
      box([0.81, 0.21, 2.95], [0, 0.602, 1.32], dark, 'alloy', false, [4, 0, 0]),
      box([0.19, 0.045, 2.82], [0, 0.726, 1.336], trim, 'paint', false, [4, 0, 0]),
      box([0.256, 0.27, 3.37], [0.418, -0.612, 1.62], dark, 'alloy', true),
      box([0.9, 0.068, 0.055], [0, 0.08, 3.216], glow, 'light'),
      repeat(box([0.026, 0.21, 0.09], [0.08, -0.217, 3.217], dark, 'rubber', true), 5, [0.074, 0, 0]),
      box([0.18, 0.086, 0.236], [0, 0.636, 2.69], trim, 'light'),
    ]),
    part('wings', '机翼组', wingDesign(style, color, trim)),
    part('engines', '引擎组', engineDesign(engines, color, glow)),
    part('canopy', '座舱', [
      body([[-2.99, 0.128, 0.06, 0.319], [-1.42, 0.452, 0.329, 0.63], [-0.4, 0.463, 0.32, 0.69],
        [0.35, 0.387, 0.115, 0.617]], '#1b3747', 'glass'),
      box([0.055, 0.16, 1.25], [0.35, 0.877, -0.93], steel, 'alloy', true, [-2, 0, -20]),
    ]),
  ];
}

// Superelliptic profiles retain broad flat sides at the doors and a rolled roof.
function coach(sections: [number, number, number, number][], color: string, finish: CinemaFinish = 'paint') {
  const contour = (w: number, h: number, y: number): Point[] => {
    const curve = (v: number) => Math.abs(v) < 1e-8 ? 0 : Math.sign(v) * Math.abs(v) ** 0.54;
    return Array.from({ length: 24 }, (_, i) => {
      const t = i * Math.PI / 12;
      return [w * curve(Math.cos(t)), y + h * curve(Math.sin(t))];
    });
  };
  return build({ kind: 'loft', sections: sections.map(([z, w, h, y]) => [z, contour(w, h, y)]) }, zero, color, finish);
}

export function maglev(cars = 3, color = '#b6c5ce', trim = '#d25021', glow = '#fcbd79'): CinemaPart[] {
  const length = 12.8;
  const all = (piece: CinemaPiece) => repeat(piece, cars, [0, 0, length]);
  const side = (path: Vec3[], radius: number, paint: string, finish: CinemaFinish) =>
    build({ kind: 'tube', radius, points: path }, zero, paint, finish, true);
  return [
    part('nose', '列车头部', [
      coach([[-8.94, 0.19, 0.1, 0.83], [-8.72, 0.81, 0.32, 0.87], [-8.15, 1.16, 0.49, 0.91],
        [-7.36, 1.32, 0.65, 0.99], [-6.43, 1.42, 0.81, 1.1], [-5.42, 1.51, 1.05, 1.24],
        [-4.14, 1.58, 1.32, 1.44], [-3.06, 1.606, 1.45, 1.58], [-1.91, 1.61, 1.49, 1.62],
        [0.025, 1.61, 1.49, 1.62]], color),
      coach([[-6.04, 0.51, 0.08, 1.99], [-5.66, 0.93, 0.18, 2.046], [-4.62, 1.23, 0.314, 2.324],
        [-3.65, 1.43, 0.39, 2.545], [-2.85, 1.505, 0.377, 2.69], [-2.5, 1.44, 0.26, 2.81],
        [-2.21, 1.36, 0.127, 2.927]], '#071a2c', 'glass'),
      coach([[-8.84, 0.64, 0.083, 0.754], [-8.24, 1.19, 0.146, 0.57],
        [-6.5, 1.419, 0.255, 0.443], [-3.8, 1.47, 0.236, 0.323], [0, 1.46, 0.21, 0.256]], dark, 'alloy'),
      side([[0.57, 1.067, -8.73], [1.09, 1.17, -8.2], [1.293, 1.257, -7.46]], 0.115, dark, 'glass'),
      side([[0.58, 1.091, -8.817], [1.162, 1.17, -8.246], [1.36, 1.272, -7.505]], 0.055, '#84eaff', 'jet'),
      side([[1.32, 1.06, -7.4], [1.445, 1.09, -6.09], [1.565, 1.063, -4.16],
        [1.61, 1.115, -2.035], [1.62, 1.146, 0]], 0.078, trim, 'paint'),
      side([[1.31, 0.78, -7.4], [1.417, 0.821, -6.09], [1.5, 0.867, -4.16],
        [1.572, 0.8, -2.035], [1.593, 0.812, 0]], 0.021, steel, 'alloy'),
      box([0.071, 0.49, 0.96], [1.575, 2.06, -0.887], dark, 'glass', true),
      repeat(box([0.042, 0.254, 0.086], [1.571, 0.79, -2.81], dark, 'rubber', true, [11, 0, 0]), 7, [0, 0, 0.142]),
    ]),
    part('cars', '车厢', [
      all(coach([[0, 1.61, 1.49, 1.62], [12.53, 1.61, 1.49, 1.62]], color)),
      all(box([3.236, 0.932, 12.49], [0, 2.046, 6.265], dark, 'glass')),
      all(box([3.247, 0.166, 12.51], [0, 1.146, 6.28], trim)),
      all(box([3.192, 0.036, 12.53], [0, 0.83, 6.28], steel, 'alloy')),
      all(box([2.24, 0.22, 11.87], [0, 3.021, 6.25], steel, 'alloy')),
      all(box([1.36, 0.095, 6.35], [0, 3.14, 6.25], dark, 'rubber')),
      all(box([0.26, 0.1, 11.33], [0.882, 3.111, 6.26], color, 'paint', true)),
      all(box([3.03, 2.6, 0.44], [0, 1.62, 12.54], dark, 'rubber')),
      all(box([0.052, 1.96, 1.046], [1.602, 1.534, 0.88], steel, 'alloy', true)),
      all(box([0.033, 1.9, 0.96], [1.622, 1.532, 0.88], color, 'paint', true)),
      all(box([0.043, 0.604, 0.37], [1.636, 1.981, 0.88], dark, 'glass', true)),
      all(box([0.08, 0.096, 0.46], [1.625, 1.16, 0.88], trim, 'light', true)),
      ...Array.from({ length: cars }, (_, i) => repeat(
        box([0.052, 0.47, 0.835], [1.626, 2.06, 2.12 + i * length], glow, 'light', true), 8, [0, 0, 1.339])),
      ...Array.from({ length: cars }, (_, i) => repeat(
        box([1.36, 0.046, 0.089], [0, 3.19, 3.254 + i * length], steel, 'alloy'), 20, [0, 0, 0.31])),
    ]),
    part('drive', '悬浮底盘', [
      all(box([2.96, 0.6, 12.5], [0, 0.28, 6.28], dark, 'alloy')),
      all(box([3, 0.067, 12.23], [0, 0.146, 6.32], '#82dfff', 'light')),
      all(box([2.42, 0.49, 2.62], [0, 0.053, 1.92], dark, 'rubber')),
      all(box([2.42, 0.49, 2.62], [0, 0.053, 10.65], dark, 'rubber')),
      box([2.45, 0.41, 6.45], [0, 0.313, -3.15], dark, 'rubber'),
    ]),
  ];
}

// The model can author every mesh and keyframe, or ask the host to bake a compact design.
function engines(value: unknown): 2 | 4 {
  if (value !== 2 && value !== 4) throw new Error('引擎数无效');
  return value;
}

function expandDesign(input: unknown): CinemaPart[] {
  const design = object(input, ['kind', 'wings', 'engines', 'cars', 'color', 'trim', 'glow'], '对象设计');
  const color = design.color === undefined ? undefined : paint(design.color);
  const trim = design.trim === undefined ? undefined : paint(design.trim);
  const glow = design.glow === undefined ? undefined : paint(design.glow);
  if (design.kind === 'maglev' && design.wings === undefined && design.engines === undefined) {
    const cars = scalar(design.cars, 2, 5, '车厢数');
    if (!Number.isInteger(cars)) throw new Error('车厢数无效');
    return maglev(cars, color, trim, glow);
  }
  if (design.kind !== 'interceptor' || design.cars !== undefined) throw new Error('对象设计无效');
  return interceptor(choice(design.wings, ['delta', 'gull', 'twin'], '翼型'), engines(design.engines), color, trim, glow);
}

export function compileCinemaScene(input: unknown): CinemaScene {
  const scene = object(input, ['schemaVersion', 'title', 'duration', 'aspectRatio', 'environment', 'score', 'camera', 'actors'], '镜头');
  const duration = scalar(scene.duration, 5, 15, '片长');
  let leaderFlight = false;
  const actors = list(scene.actors, 1, 8, '对象数').map((value, index) => {
    const a = object(value, ['id', 'name', 'scale', 'route', 'offset', 'keyframes', 'design', 'parts'], '对象');
    if ((a.parts !== undefined) === (a.design !== undefined)) throw new Error('造型定义缺失或重复');
    if (a.keyframes !== undefined && (a.offset !== undefined || a.route !== undefined)) throw new Error('运动定义重复');
    const offset = a.offset === undefined ? zero : cinemaVector(a.offset, 500);
    const keyframes = a.keyframes !== undefined ? cinemaMotion(a.keyframes, duration)
      : routeFrames(choice(a.route, ['flight', 'rail', 'glide', 'stationary'], '运动轨迹'), duration, offset);
    if (!index) leaderFlight = a.route === 'flight' && !offset.some(Boolean);
    return { id: a.id, name: a.name, scale: a.scale, keyframes,
      parts: a.design === undefined ? a.parts : expandDesign(a.design) };
  });
  const camera = object(scene.camera, ['rig', 'keyframes'], '摄影机');
  if (camera.rig === undefined) return normalizeCinemaScene({ ...scene, actors });
  if (camera.keyframes !== undefined) throw new Error('摄影机定义重复');
  const rig = choice(camera.rig, ['chase', 'tracking', 'orbit', 'reveal', 'follow'], '运镜');
  if (rig === 'chase' && !leaderFlight) throw new Error('追逐镜头需匹配飞行路线');
  return normalizeCinemaScene({ ...scene, actors, camera: { keyframes: cameraFrames(rig, duration, actors[0].keyframes) } });
}

export function compileCinemaPatch(scene: CinemaScene, target: CinemaTarget, input: unknown): CinemaScene {
  const value = object(input, ['actorId', 'partId', 'pieces', 'parts', 'design'], '造型修改');
  if (value.design === undefined) return replaceCinemaTarget(scene, target, value);
  const { actorId, partId, design } = object(value, ['actorId', 'partId', 'design'], '造型修改');
  if (actorId !== target.actorId || partId !== target.partId) throw new Error('修改目标不匹配');
  if (partId === undefined) return replaceCinemaTarget(scene, target, { actorId, parts: expandDesign(design) });
  if (partId === 'wings') {
    const d = object(design, ['kind', 'style', 'color', 'trim'], '翼型');
    if (d.kind !== 'wings') throw new Error('修改目标不匹配');
    const pieces = wingDesign(choice(d.style, ['delta', 'gull', 'twin'], '翼型'), paint(d.color), paint(d.trim));
    return replaceCinemaTarget(scene, target, { actorId, partId, pieces });
  }
  if (partId === 'engines') {
    const d = object(design, ['kind', 'count', 'color', 'glow'], '引擎');
    if (d.kind !== 'engines') throw new Error('修改目标不匹配');
    const pieces = engineDesign(engines(d.count), paint(d.color), paint(d.glow));
    return replaceCinemaTarget(scene, target, { actorId, partId, pieces });
  }
  throw new Error('请提供部件构件');
}

export function cinemaExample(kind: 'tide' | 'rail' = 'tide'): CinemaScene {
  const tide = kind === 'tide', duration = 12;
  const keyframes = routeFrames(tide ? 'flight' : 'rail', duration);
  return normalizeCinemaScene({
    schemaVersion: 1, title: tide ? '潮汐之门' : '雪原列车', duration, aspectRatio: '2.39:1',
    environment: { landscape: tide ? 'fjord' : 'snow', portal: tide, sky: tide ? 'dawn' : 'dusk', haze: 1, seed: tide ? 747 : 452 },
    score: tide ? 'swell' : 'pulse', camera: { keyframes: cameraFrames(tide ? 'chase' : 'tracking', duration, keyframes) },
    actors: [{ id: tide ? 'ship' : 'train', name: tide ? '飞行器' : '磁浮列车', scale: 1, keyframes,
      parts: tide ? interceptor() : maglev() }],
  });
}
