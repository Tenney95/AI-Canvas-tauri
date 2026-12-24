/** A movie and a redesign have different write permissions. Neither can supply executable content. */
import { cinemaBinding } from '../../../types/cinemaLibrary';
import type {
  CinemaActor, CinemaGeometry, CinemaPart, CinemaPiece, CinemaScene, CinemaTarget, Point, Vec3,
} from '../../../types/directorCinema';
import type { PrevisCameraKeyframe, PrevisObjectKeyframe } from '../../../types/directorPrevis';

export const CINEMA_FPS = 24;
export const CINEMA_MAX_BYTES = 512 * 1024;
const invalid = (field: string): never => { throw new Error(`电影镜头数据无效：${field}`); };

export function object(value: unknown, keys: readonly string[], field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid(field);
  if (Object.keys(value).some((key) => !keys.includes(key))) return invalid(`${field}含越界字段`);
  return value as Record<string, unknown>;
}

export function list(value: unknown, min: number, max: number, field: string): unknown[] {
  return Array.isArray(value) && value.length >= min && value.length <= max ? value : invalid(field);
}

export function scalar(value: unknown, min: number, max: number, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) return invalid(field);
  // JSON has a single zero. Canonicalize signed coordinates before comparing saved shots.
  return value === 0 ? 0 : value;
}

export function choice<const T extends readonly string[]>(value: unknown, values: T, field: string): T[number] {
  return typeof value === 'string' && values.includes(value) ? value : invalid(field);
}

export function paint(value: unknown): string {
  return typeof value === 'string' && /^#[\da-f]{6}$/i.test(value) ? value.toLowerCase() : invalid('颜色');
}

function label(value: unknown): string {
  if (typeof value !== 'string' || value.length > 80 || !value.trim()
    || /[<>`{}\\/]|[\r\n\t]|(?:javascript|data|file):/iu.test(value)) return invalid('名称');
  return value.trim();
}

function identifier(value: unknown): string {
  return typeof value === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/.test(value) ? value : invalid('对象编号');
}

function distinct<T extends { id: string }>(items: T[]): T[] {
  if (new Set(items.map((item) => item.id)).size !== items.length) invalid('重复编号');
  return items;
}

function vec(value: unknown, limit: number, min = -limit): Vec3 {
  return list(value, 3, 3, '三维向量').map((v) => scalar(v, min, limit, '坐标或尺寸')) as Vec3;
}

function point(value: unknown): Point {
  return list(value, 2, 2, '截面坐标').map((v) => scalar(v, -64, 64, '截面范围')) as Point;
}

function cross(a: Point, b: Point, c: Point): number {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function area(p: Point[]): number {
  return p.reduce((sum, a, i) => sum + cross([0, 0], a, p[(i + 1) % p.length]), 0);
}

function polygon(value: unknown): Point[] {
  const points = list(value, 3, 32, '轮廓点数').map(point);
  if (Math.abs(area(points)) < 0.00001) invalid('零面积轮廓');
  const n = points.length;
  for (let i = 0; i < n; i++) {
    const a = points[i], b = points[(i + 1) % n];
    if (Math.hypot(a[0] - b[0], a[1] - b[1]) < 0.0001) invalid('重合顶点');
    for (let j = i + 2; j < n && !(i === 0 && j === n - 1); j++) {
      const c = points[j], d = points[(j + 1) % n];
      if ([0, 1].some((axis) => Math.max(a[axis], b[axis]) < Math.min(c[axis], d[axis])
        || Math.max(c[axis], d[axis]) < Math.min(a[axis], b[axis]))) continue;
      if (cross(a, b, c) * cross(a, b, d) <= 0 && cross(c, d, a) * cross(c, d, b) <= 0) invalid('自交轮廓');
    }
  }
  return points;
}

function geometry(value: unknown): CinemaGeometry {
  const kind = (value as { kind?: unknown } | null)?.kind;
  if (kind === 'extrude') {
    const shape = object(value, ['kind', 'profile', 'height'], '挤出体');
    return { kind, profile: polygon(shape.profile), height: scalar(shape.height, 0.005, 64, '厚度') };
  }
  if (kind === 'loft') {
    const shape = object(value, ['kind', 'sections'], '放样');
    const sections = list(shape.sections, 2, 12, '放样截面数').map((item): [number, Point[]] => {
      const [z, contour] = list(item, 2, 2, '放样截面');
      return [scalar(z, -64, 64, '截面位置'), polygon(contour)];
    });
    if (sections.some(([z, p], i) => i && (z <= sections[i - 1][0] || p.length !== sections[0][1].length
      || area(p) * area(sections[0][1]) < 0))) invalid('截面顺序、点数或绕向');
    return { kind, sections };
  }
  if (kind === 'lathe') {
    const shape = object(value, ['kind', 'profile'], '旋转体');
    const profile = list(shape.profile, 2, 32, '母线点数').map(point);
    if (profile.some(([radius, y], i) => radius < 0.002 || (i > 0 && y <= profile[i - 1][1]))) invalid('母线顺序或半径');
    return { kind, profile };
  }
  if (kind === 'tube') {
    const shape = object(value, ['kind', 'points', 'radius'], '管线');
    const points = list(shape.points, 2, 24, '路径点数').map((p) => vec(p, 64));
    if (points.some((p, i) => i && p.every((v, j) => v === points[i - 1][j]))) invalid('重复的路径点');
    return { kind, points, radius: scalar(shape.radius, 0.002, 10, '管径') };
  }
  const shape = object(value, ['kind', 'size'], '几何体');
  return { kind: choice(kind, ['box', 'ellipsoid', 'cylinder'], '几何类型'), size: vec(shape.size, 64, 0.002) };
}

function piece(value: unknown): CinemaPiece {
  const raw = object(value, ['geometry', 'color', 'finish', 'at', 'rotation', 'mirror', 'repeat'], '构件');
  const result: CinemaPiece = {
    geometry: geometry(raw.geometry), color: paint(raw.color), at: vec(raw.at, 100),
    rotation: raw.rotation === undefined ? [0, 0, 0] : vec(raw.rotation, 360),
    finish: choice(raw.finish, ['alloy', 'paint', 'glass', 'rubber', 'light', 'jet'], '材质'),
  };
  if (raw.mirror !== undefined && typeof raw.mirror !== 'boolean') invalid('镜像');
  if (raw.mirror) result.mirror = true;
  if (raw.repeat !== undefined) {
    const repeat = object(raw.repeat, ['count', 'step'], '阵列');
    const count = scalar(repeat.count, 2, 24, '阵列数量');
    const step = vec(repeat.step, 40);
    if (!Number.isInteger(count) || !step.some(Boolean) || Math.hypot(...step) * (count - 1) > 120) invalid('阵列范围');
    result.repeat = { count, step };
  }
  return result;
}

export function cinemaParts(input: unknown): CinemaPart[] {
  return distinct(list(input, 1, 24, '部件数').map((item) => {
    const raw = object(item, ['id', 'name', 'anchor', 'pieces'], '部件');
    return {
      id: identifier(raw.id), name: label(raw.name), anchor: vec(raw.anchor, 64),
      pieces: list(raw.pieces, 1, 64, '构件数').map(piece),
    };
  }));
}

function track<T extends { time: number }>(value: unknown, duration: number, parse: (v: unknown) => T): T[] {
  const frames = list(value, 2, 129, '关键帧数').map(parse);
  if (frames[0].time !== 0 || frames.at(-1)!.time !== duration
    || frames.some((frame, i) => i && frame.time - frames[i - 1].time < 0.001)) invalid('关键帧顺序或首尾时间');
  return frames;
}

export function cinemaMotion(value: unknown, duration: number) {
  return track(value, duration, (f): PrevisObjectKeyframe => {
    const k = object(f, ['time', 'position', 'rotation'], '运动');
    return { time: scalar(k.time, 0, duration, '时间'), position: vec(k.position, 3000), rotation: vec(k.rotation, 3600) };
  });
}

export { vec as cinemaVector };

/** AI/MCP responses may never attach a project model by guessing its identity. */
export function normalizeCinemaScene(input: unknown): CinemaScene {
  return parseScene(input, false);
}

export function normalizeStoredCinemaScene(input: unknown): CinemaScene {
  return parseScene(input, true);
}

function parseScene(input: unknown, stored: boolean): CinemaScene {
  const raw = object(input, ['schemaVersion', 'title', 'duration', 'aspectRatio', 'environment', 'score', 'camera', 'actors'], '镜头');
  if (raw.schemaVersion !== 1) invalid('版本');
  const duration = scalar(raw.duration, 5, 15, '片长（5–15 秒）');
  const world = object(raw.environment, ['landscape', 'sky', 'portal', 'haze', 'seed'], '环境');
  const seed = scalar(world.seed, 0, 2147483647, '随机种子');
  if (!Number.isInteger(seed) || typeof world.portal !== 'boolean') return invalid('环境参数');
  const camera = object(raw.camera, ['keyframes'], '摄影机');
  const keyframes = track(camera.keyframes, duration, (frame): PrevisCameraKeyframe => {
    const k = object(frame, ['time', 'position', 'target', 'focalLength', 'roll'], '摄影机');
    const position = vec(k.position, 3000), target = vec(k.target, 3000);
    if (Math.hypot(...target.map((v, i) => v - position[i])) < 0.01) invalid('摄影机与注视点重合');
    return { time: scalar(k.time, 0, duration, '时间'), position, target,
      focalLength: scalar(k.focalLength, 12, 160, '焦距'), roll: scalar(k.roll, -180, 180, '横滚') };
  });
  let instances = 0, pieces = 0;
  const profiles = new Set<string>();
  const actors = distinct(list(raw.actors, 1, 8, '对象数').map((v): CinemaActor => {
    const item = object(v, ['id', 'name', 'scale', 'keyframes', 'parts', ...(stored ? ['model'] : [])], '对象');
    const parts = cinemaParts(item.parts);
    for (const part of parts) for (const p of part.pieces) {
      instances += (p.mirror ? 2 : 1) * (p.repeat?.count ?? 1);
      if (['extrude', 'loft', 'lathe'].includes(p.geometry.kind)) profiles.add(JSON.stringify(p.geometry));
      if (++pieces > 224 || profiles.size > 96 || instances > 512) invalid('几何预算超限');
    }
    return {
      id: identifier(item.id), name: label(item.name), scale: scalar(item.scale, 0.05, 12, '比例'), parts,
      keyframes: cinemaMotion(item.keyframes, duration),
      ...(item.model !== undefined && { model: cinemaBinding(item.model) }),
    };
  }));
  const result: CinemaScene = {
    schemaVersion: 1, title: label(raw.title), duration, aspectRatio: choice(raw.aspectRatio, ['16:9', '2.39:1'], '画幅'),
    score: choice(raw.score, ['swell', 'pulse', 'ambient'], '配乐'),
    environment: { landscape: choice(world.landscape, ['fjord', 'ocean', 'snow', 'space'], '地形'),
      sky: choice(world.sky, ['dawn', 'noon', 'dusk', 'night'], '天色'), portal: world.portal,
      haze: scalar(world.haze, 0, 2, '雾量'), seed },
    camera: { keyframes }, actors,
  };
  if (new TextEncoder().encode(JSON.stringify(result)).length > CINEMA_MAX_BYTES) invalid('工程大小');
  return result;
}

export function readCinemaJson(text: string): unknown {
  if (!text || text.length > CINEMA_MAX_BYTES || new TextEncoder().encode(text).length > CINEMA_MAX_BYTES) invalid('数据大小');
  try { return JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')); }
  catch (cause) { throw new Error('电影镜头 JSON 格式无效', { cause }); }
}

export function cinemaSelection(scene: CinemaScene, target: CinemaTarget) {
  const actor = scene.actors.find((item) => item.id === target.actorId);
  if (!actor) return invalid('选中对象已不存在');
  const part = actor.parts.find((item) => item.id === target.partId);
  if (target.partId !== undefined && !part) return invalid('目标部件已不存在');
  return { actor, part };
}

/** Bound the radial extent in the original coordinate system, independent of piece rotations. */
function designRadius(parts: CinemaPart[], section?: string) {
  let radius = 0;
  for (const { anchor, pieces, id } of parts) {
    if (section && id !== section) continue;
    for (const { geometry: g, at, repeat } of pieces) {
      let extent: number;
      switch (g.kind) {
        case 'extrude': extent = Math.max(...g.profile.map(([x, z]) => Math.hypot(x, g.height / 2, z))); break;
        case 'loft': extent = Math.max(...g.sections.flatMap(([z, contour]) => contour.map(([x, y]) => Math.hypot(x, y, z)))); break;
        case 'lathe': extent = Math.max(...g.profile.map(([r, y]) => Math.hypot(r, y))); break;
        case 'tube': extent = g.radius + Math.max(...g.points.map((v) => Math.hypot(...v))); break;
        default: extent = Math.hypot(...g.size) / 2;
      }
      const array = repeat ? Math.hypot(...repeat.step) * (repeat.count - 1) : 0;
      radius = Math.max(radius, (section ? 0 : Math.hypot(...anchor)) + Math.hypot(...at) + extent + array);
    }
  }
  return radius;
}

/** The patch cannot even express a change to camera, track, root scale or a sibling. */
export function replaceCinemaTarget(scene: CinemaScene, target: CinemaTarget, input: unknown): CinemaScene {
  const { actor, part } = cinemaSelection(scene, target);
  const patch = object(input, part ? ['actorId', 'partId', 'pieces'] : ['actorId', 'parts'], '局部修改');
  if (patch.actorId !== actor.id || patch.partId !== part?.id) invalid('修改目标不匹配');
  const parts = part
    ? actor.parts.map((p) => p === part ? { ...p, pieces: list(patch.pieces, 1, 64, '构件数').map(piece) } : p)
    : cinemaParts(patch.parts);
  if (JSON.stringify(parts) === JSON.stringify(actor.parts)) invalid('造型没有变化');
  if (designRadius(parts, part?.id) > 1 + 2.5 * designRadius(actor.parts, part?.id)) invalid('造型超出选区范围');
  if (actor.model?.kind === 'glb') invalid('请先在三维资产库解除模型绑定');
  const changed = { ...actor, parts };
  // Editing a saved procedural shape forks it locally. The library revision remains immutable.
  delete changed.model;
  const updated = { ...scene, actors: scene.actors.map((a) => a === actor ? changed : a) };
  normalizeStoredCinemaScene(updated);
  return updated;
}
