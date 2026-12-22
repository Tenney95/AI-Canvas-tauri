import type { CinemaScene, Vec3 } from '../../../types/directorCinema';
import type { PrevisCameraKeyframe, PrevisObjectKeyframe } from '../../../types/directorPrevis';

export type CinemaRoute = 'flight' | 'rail' | 'glide' | 'stationary';
export type CinemaRig = 'chase' | 'tracking' | 'orbit' | 'reveal' | 'follow';
const degrees = 180 / Math.PI;
const clamp = (n: number, low: number, high: number) => Math.max(low, Math.min(high, n));

function smooth(a: number, b: number, value: number): number {
  const x = clamp((value - a) / (b - a), 0, 1);
  return x * x * (3 - 2 * x);
}
function bell(d: number, width: number): number { return Math.exp(-((d / width) ** 2)); }

// Monotone cubic interpolation avoids overshooting corners and keeps flat holds perfectly still.
function sample<T extends { time: number }>(frames: T[], time: number) {
  let i = 0;
  while (i < frames.length - 2 && time > frames[i + 1].time) i++;
  const a = frames[i], b = frames[i + 1], left = frames[i - 1], right = frames[i + 2];
  const dt = b.time - a.time;
  const t = clamp((time - a.time) / dt, 0, 1);
  const tangent = (d: number, e: number) => d * e > 0 ? 2 * d * e / (d + e) : 0;
  function scalar(read: (frame: T) => number) {
    const x = read(a), y = read(b), d = (y - x) / dt;
    const start = left ? tangent(d, (x - read(left)) / (a.time - left.time)) : d;
    const end = right ? tangent(d, (read(right) - y) / (right.time - b.time)) : d;
    return x + (y - x) * t * t * (3 - 2 * t) + dt * t * (1 - t) * ((1 - t) * start - t * end);
  }
  function vector(read: (frame: T) => Vec3): Vec3 {
    return [0, 1, 2].map((axis) => scalar((frame) => read(frame)[axis])) as Vec3;
  }
  return { vector, scalar };
}

export function samplePosition(frames: PrevisObjectKeyframe[], time: number): PrevisObjectKeyframe {
  const { vector } = sample(frames, time);
  return { time, position: vector((k) => k.position), rotation: vector((k) => k.rotation) };
}

export function sampleCinemaCamera(scene: CinemaScene, time: number): PrevisCameraKeyframe {
  const { vector, scalar } = sample(scene.camera.keyframes, time);
  return { time, position: vector((k) => k.position), target: vector((k) => k.target),
    focalLength: scalar((k) => k.focalLength), roll: scalar((k) => k.roll) };
}

// These paths use the same shore centreline as environment.glsl. Bake them once when creating
// a shot so a replacement mesh can never change the framing, even if its bounds are different.
function channel(z: number): number {
  return -53 + 56 * smooth(19, 151, z) + 6 * Math.sin(z * 0.041 - 1.9) * (1 - smooth(97, 172, z));
}
function chase(t: number): Vec3 {
  const z = t * 22;
  return [channel(z) + 2.35 * Math.sin(t * 1.32 - 0.4) + 3.5 * smooth(5, 10, t),
    2.91 + 0.75 * Math.sin(1.6 * t + 0.4) + 3.8 * smooth(1.9, 4.2, t) + 6.4 * smooth(5.3, 9, t), -z];
}
function flight(t: number): Vec3 {
  const k = t - 0.89;
  const z = t * 22 + 34 * (1 - Math.exp(-0.68 * k)) + 1.4 * k + 4 * Math.max(0, t - 8.15) ** 2;
  return [
    channel(z) + 1.9 * Math.sin(2 * t - 1) + 2.6 * Math.cos(1.15 * t) - 1.8 * smooth(5, 6.9, t)
      - 4.86 * Math.sin((t - 6) * 0.94) * smooth(5, 7, t),
    4.58 + 2.82 * bell(t - 1, 0.7) + 1.03 * Math.sin(1.38 * t - 0.1)
      + 6.7 * smooth(5.6, 7.5, t) + 1.36 * Math.max(0, t - 8.48) ** 2,
    -z,
  ];
}
function velocity(a: Vec3, b: Vec3): Vec3 {
  const v = b.map((x, i) => x - a[i]);
  const length = Math.hypot(...v);
  return v.map((x) => x / length) as Vec3;
}

export function routeFrames(route: CinemaRoute, duration: number, offset: Vec3 = [0, 0, 0]): PrevisObjectKeyframe[] {
  const count = route === 'stationary' ? 1 : 96;
  return Array.from({ length: count + 1 }, (_, index) => {
    const u = index / count, t = 12 * u;
    let position: Vec3 = [0, 5, -24], rotation: Vec3 = [0, 0, 0];
    if (route === 'flight') {
      position = flight(t);
      const l = velocity(flight(t - 0.045), position), r = velocity(position, flight(t + 0.045));
      const bank = clamp((r[0] - l[0]) * 13, -0.51, 0.51) + 0.093 * Math.sin(2.76 * t);
      rotation = [Math.asin((l[1] + r[1]) * 0.5) * degrees,
        Math.atan2(-l[0] - r[0], -l[2] - r[2]) * degrees, -bank * degrees];
    } else if (route === 'rail') {
      position = [0, 0.37, -30 - 28 * t];
    } else if (route === 'glide') {
      position = [3 * Math.sin(t * 0.7), 7 + 2 * Math.sin(t * 0.9), -30 - 18 * t];
      rotation = [5 * Math.cos(t * 0.9), -6 * Math.cos(t * 0.7), -9 * Math.sin(t * 0.7)];
    }
    return { time: u * duration, position: position.map((v, i) => v + offset[i]) as Vec3, rotation };
  });
}

export function cameraFrames(rig: CinemaRig, duration: number, path: PrevisObjectKeyframe[]): PrevisCameraKeyframe[] {
  return Array.from({ length: 97 }, (_, i) => {
    const u = i / 96, time = u * duration, t = 12 * u;
    const { position: [x, y, z] } = samplePosition(path, time);
    if (rig === 'chase') {
      const position = chase(t), target = chase(t + 1.42);
      target[0] += (5 - target[0]) * smooth(4, 9, t) * 0.69 + 0.52 * Math.sin(0.81 * t) - 1.3 * bell(t - 4.7, 1.2);
      target[1] = position[1] + 1.14 + 3.06 * smooth(2.18, 10.6, t) + 0.26 * Math.sin(t * 1.16);
      return { time, position, target, focalLength: 36 * (0.777 - 0.009 * smooth(4, 10, t)),
        roll: degrees * (0.096 * Math.sin(1.26 * t + 1.32) * (1 - 0.82 * smooth(4, 8, t)) - 0.0095) };
    }
    if (rig === 'tracking') {
      const climb = smooth(4, 12, t);
      return { time, position: [x + 7 + 26 * climb, y + 1.45 + 11 * climb, z - 18 + 2.9 * Math.sin(u * Math.PI) + 5 * climb],
        target: [x, y + 1.9, z - 1.8 + 12.4 * climb], focalLength: 30 - 6 * climb, roll: -1.3 * Math.sin(t * 0.63) };
    }
    if (rig === 'orbit') {
      const a = u * Math.PI * 1.45 - 0.65, r = 22 - 8 * Math.sin(Math.PI * u);
      return { time, position: [x + r * Math.sin(a), y + 1.4 + 5 * u, z + r * Math.cos(a)],
        target: [x, y, z], focalLength: 32, roll: 3 * Math.sin(a) };
    }
    const reveal = rig === 'reveal', distance = reveal ? 12 + 42 * smooth(1, 12, t) : 21 + 4 * Math.sin(t * 0.62);
    return { time, position: [x + 5 * Math.sin(t * 0.49), y + (reveal ? 2 + 10 * u : 2), z + distance],
      target: [x, y + 0.65 + (reveal ? 5 * u : 0), z], focalLength: 28, roll: 1.5 * Math.sin(t * 0.71) };
  });
}
