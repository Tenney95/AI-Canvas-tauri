/*!
 * Adapted 3D geometry (MIT)
 * https://github.com/Gonghysin/clawd-3d/blob/main/parts.js
 * https://github.com/yousifamanuel/clawd-mochi
 * https://github.com/Matthew-Nelson/usage-meter/blob/main/mascot.mjs
 * https://github.com/meto-ventus/dsh-ventus-whale/blob/main/src/client/whale-model.ts
 *
 * MIT License
 *
 * Copyright (c) 2026 GongHysin
 * Copyright (c) 2026 Yousuf Amanuel
 * Copyright (c) 2026 Matt Nelson
 * Copyright (c) 2026 Ventus
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import {
  CapsuleGeometry,
  CatmullRomCurve3,
  Color,
  DirectionalLight,
  ExtrudeGeometry,
  Group,
  HemisphereLight,
  IcosahedronGeometry,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  OrthographicCamera,
  Scene,
  Shape,
  SphereGeometry,
  TorusGeometry,
  TubeGeometry,
  Vector3,
  WebGLRenderer,
  type BufferGeometry,
  type Material,
} from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import type { CanvasAgentMascotPlatform, CanvasAgentMascotPose } from '../../../types/canvasAgent';
import { createMascotFur } from './mascotFur';

type Point = [number, number, number];
type Platform = CanvasAgentMascotPlatform;
type Pose = CanvasAgentMascotPose;

export interface PlatformModelOptions {
  platform: Platform;
  pose: Pose;
  isLead: boolean;
  dark: boolean;
  accent: string;
  gold: string;
}

// Ventus 的 TAIL_PATH 转为以尾根为原点、Y 轴向上的三维挤出轮廓。
function whaleFluke() {
  const shape = new Shape();
  const x = (v: number) => (v - 22.379) * 0.077;
  const y = (v: number) => (9.998 - v) * 0.077;
  shape.moveTo(x(17.902), y(4.103));
  shape.lineTo(0, 0);
  const curves = [
    [22.435, 9.614, 22.507, 9.073, 22.499, 8.762],
    [22.494, 8.572, 22.538, 8.499, 22.755, 8.477],
    [23.354, 8.408, 23.935, 8.244, 24.469, 7.95],
    [26.019, 7.104, 26.644, 5.713, 26.791, 4.047],
    [26.813, 3.792, 26.787, 3.529, 26.517, 3.395],
    [26.235, 3.257, 26.114, 3.52, 25.949, 3.653],
    [25.892, 3.697, 25.845, 3.753, 25.797, 3.805],
    [25.385, 4.245, 24.903, 4.534, 24.274, 4.5],
    [23.354, 4.448, 22.568, 4.737, 21.873, 5.441],
    [21.726, 4.573, 21.235, 4.055, 20.489, 3.723],
    [20.099, 3.551, 19.703, 3.377, 19.43, 3.002],
    [19.239, 2.735, 19.186, 2.437, 19.091, 2.143],
    [19.03, 1.966, 18.97, 1.785, 18.766, 1.754],
    [18.544, 1.72, 18.457, 1.905, 18.37, 2.061],
    [18.023, 2.695, 17.889, 3.395, 17.902, 4.103],
  ];
  for (const [a, b, c, d, e, f] of curves) {
    shape.bezierCurveTo(x(a), y(b), x(c), y(d), x(e), y(f));
  }
  return shape;
}

function star(points = 4) {
  const path = new Shape();
  for (let i = 0; i < points * 2; i++) {
    const a = i * Math.PI / points;
    const r = i % 2 === 0 ? 0.15 : 0.062;
    const x = Math.sin(a) * r;
    const y = Math.cos(a) * r;
    if (i === 0) path.moveTo(x, y);
    else path.lineTo(x, y);
  }
  path.closePath();
  return path;
}

/** 所有角色都朝向 +Z。眼睛单独分组，眨眼和转头不用重建模型。 */
export function createPlatformModel({ platform, pose, isLead, dark, accent, gold }: PlatformModelOptions) {
  const root = new Group();
  const body = new Group();
  const lids: Group[] = [];
  const materials = new Set<Material>();
  const geometries = new Set<BufferGeometry>();
  root.add(body);
  function paint(color: Color | string | number, roughness = 0.38, metalness = 0.04) {
    const material = new MeshStandardMaterial({ color, roughness, metalness });
    materials.add(material);
    return material;
  }

  const tint = new Color(accent);
  const white = paint(0xffffff);
  const shell = paint(tint);
  const soft = paint(tint.clone().lerp(white.color, 0.68));
  const edge = paint(tint.clone().multiplyScalar(0.46), 0.32, 0.18);
  const glass = paint(0x0f172a, 0.24, 0.14);
  const pupil = paint(0x080910, 0.22);
  const metal = paint(gold, 0.26, 0.24);
  const led = new MeshBasicMaterial({ color: tint.clone().lerp(white.color, 0.53) });
  const glint = new MeshBasicMaterial({ color: white.color });
  materials.add(led);
  materials.add(glint);
  const sphere = new SphereGeometry(1, 28, 20);
  geometries.add(sphere);
  let orbit: Group | undefined;
  let coat: ReturnType<typeof createMascotFur> | undefined;

  function part(geometry: BufferGeometry, material: Material, at: Point, parent = body) {
    const mesh = new Mesh(geometry, material);
    geometries.add(geometry);
    mesh.position.set(...at);
    parent.add(mesh);
    return mesh;
  }

  function oval(mat: Material, at: Point, radii: Point, parent = body) {
    const mesh = part(sphere, mat, at, parent);
    mesh.scale.set(...radii);
    return mesh;
  }

  function block(mat: Material, at: Point, size: Point, r: number, parent = body) {
    return part(new RoundedBoxGeometry(...size, 3, r), mat, at, parent);
  }

  function line(mat: Material, points: Point[], radius: number, parent = body) {
    const path = new CatmullRomCurve3(points.map((p) => new Vector3(...p)));
    return part(new TubeGeometry(path, 16, radius, 8, false), mat, [0, 0, 0], parent);
  }

  function relief(shape: Shape, mat: Material, at: Point, bevel = 0.028) {
    const geo = new ExtrudeGeometry(shape, {
      depth: 0.09, bevelSegments: 3, bevelSize: bevel, bevelThickness: bevel, curveSegments: 8,
    });
    return part(geo, mat, at);
  }

  function face(x: number, y: number, z: number, mat: Material, pixel = false, center = 0) {
    const happy = pose === 'approved' || pose === 'handoff';
    const attentive = pose === 'receiving' || pose === 'streaming' || pose === 'summoning';
    const puff = platform === 'ai-canvas';
    const radius = puff ? 0.064 : pixel ? 0.082 : 0.089;
    const height = puff ? 0.29 : pixel ? 0.29 : 0.26;
    for (const sign of [-1, 1]) {
      const eye = new Group();
      const cx = center + sign * x + (pose === 'thinking' ? 0.043 : 0);
      const cy = y + (pose === 'thinking' ? 0.055 : 0);
      eye.position.set(cx, cy, z);
      eye.rotation.y = sign * (pixel ? 0 : 0.18);
      body.add(eye);
      if (happy) {
        line(mat, [[-0.105, -0.035, 0], [0, 0.044, 0.018], [0.105, -0.035, 0]], 0.038, eye);
      } else if (pose === 'error') {
        for (const side of [-1, 1]) {
          block(mat, [0, 0, 0], [0.068, 0.31, 0.07], 0.03, eye).rotation.z = side * Math.PI / 4;
        }
      } else {
        if (pixel) {
          block(mat, [0, 0, 0], [radius * 2, height, 0.075], 0.022, eye);
        } else {
          part(new CapsuleGeometry(radius, height - 2 * radius, 7, 16), mat, [0, 0, 0], eye);
          const highlight = puff ? 0.011 : 0.023;
          oval(glint, [-0.022, 0.075, radius * 0.9], [highlight, highlight, highlight], eye);
        }
        if (pose === 'revising') {
          block(mat, [0, 0.175, 0.02], [0.235, 0.047, 0.052], 0.018, eye).rotation.z = sign * 0.34;
        }
        lids.push(eye);
      }
      if (coat) coat.uniforms.uSockets.value[sign < 0 ? 0 : 1].set(cx, cy, radius + 0.016, height / 2);
    }
    if (attentive) body.rotation.x = -0.04;
  }

  function smile(cx: number, y: number, z: number, mat: Material = pupil) {
    const dip = pose === 'error' || pose === 'revising' ? 0.05 : -0.052;
    line(mat, [[cx - 0.096, y, z], [cx, y + dip, z + 0.01], [cx + 0.096, y, z]], 0.026);
  }

  function antenna(x: number, from: number, top: number) {
    block(edge, [x, (from + top) / 2, 0], [0.065, top - from, 0.065], 0.032);
    oval(shell, [x, top, 0], [0.145, 0.145, 0.145]);
  }

  const sides = [-1, 1];
  switch (platform) {
    case 'claude-code': {
      // Clawd 体素坐标沿用 clawd-3d 的 parts.js，将毫米换算到统一取景范围。
      const unit = 0.037;
      block(shell, [0, 6.285 * unit, -unit], [51.02 * unit, 36.97 * unit, 18 * unit], 0.12);
      for (const side of sides) {
        block(shell, [side * 28.345 * unit, 6.25 * unit, 0], [5.67 * unit, 12.7 * unit, 0.44], 0.06);
        for (const center of [11.375, 22.675]) {
          block(edge, [side * center * unit, -18.485 * unit, 0], [5.67 * unit, 12.57 * unit, 0.46], 0.05);
        }
      }
      face(15.51 * unit, 12.6 * unit, 9 * unit, pupil, true);
      smile(0, 0.056, 0.309);
      break;
    }
    case 'codex-app-server': {
      // usage-meter 的多面宝石嵌在六瓣机壳里，正面留出连续的玻璃面罩。
      const gem = paint(tint, 0.33, 0.15);
      gem.flatShading = true;
      part(new IcosahedronGeometry(1.15), gem, [0, -0.07, -0.05]).scale.set(0.93, 0.76, 0.62);
      for (let i = 0; i < 6; i++) {
        const a = (i + 0.5) * Math.PI / 3;
        const petal = oval(shell, [0.64 * Math.sin(a), 0.53 * Math.cos(a) - 0.07, 0.04], [0.54, 0.37, 0.47]);
        petal.rotation.z = -a + 0.44;
      }
      block(soft, [0, -0.07, 0.53], [1.63, 1.04, 0.53], 0.35);
      block(glass, [0, -0.07, 0.666], [1.49, 0.9, 0.49], 0.31);
      antenna(0, 0.55, 1.04);
      face(0.30, -0.045, 0.923, led);
      block(led, [0, -0.54, 0.71], [0.39, 0.074, 0.091], 0.036);
      break;
    }
    case 'antigravity-acp': {
      // usage-meter 的倾斜轨道让近侧星环从眼睛下方绕过。
      const ring = new Group();
      orbit = new Group();
      part(new SphereGeometry(0.17, 20, 16), metal, [1.18, 0, 0], orbit);
      part(new TorusGeometry(1.18, 0.05, 12, 64), shell, [0, 0, 0], orbit);
      ring.rotation.x = -1.2;
      ring.add(orbit);
      body.add(ring);
      body.rotation.z = 0.25;
      part(new SphereGeometry(0.85, 40, 32), soft, [0, 0, 0]);
      oval(edge, [0, 0.045, 0.53], [0.77, 0.48, 0.41]);
      oval(glass, [0, 0.05, 0.6], [0.703, 0.406, 0.38]);
      face(0.252, 0.065, 0.98, led);
      break;
    }
    case 'cursor-acp': {
      // 把光标嵌在斜切的顶面，露出侧面和下方的发光底座。
      block(shell, [0, 0, 0], [1.72, 1.63, 1.55], 0.213);
      block(glass, [0, -0.007, 0.26], [1.65, 1.47, 1.17], 0.176);
      const arrow = new Shape();
      arrow.moveTo(-0.42, 0.37);
      arrow.lineTo(0.44, 0.024);
      arrow.lineTo(0.026, -0.048);
      arrow.lineTo(-0.086, -0.406);
      arrow.closePath();
      relief(arrow, white, [0, 0.83, 0.004]).rotation.x = -Math.PI / 2;
      face(0.345, 0.031, 0.862, led);
      smile(0, -0.241, 0.865, led);
      body.rotation.set(0.41, -0.45, 0);
      break;
    }
    case 'copilot-acp': {
      oval(shell, [0, -0.086, 0], [0.965, 0.88, 0.768]);
      for (const side of sides) {
        const ear = new Shape();
        ear.moveTo(-0.293, 0);
        ear.lineTo(0.025, 0.625);
        ear.lineTo(0.28, 0);
        ear.closePath();
        const wing = relief(ear, edge, [side * 0.597, 0.5, -0.135], 0.057);
        wing.rotation.z = -side * 0.405;
        for (const x of [0.23, 0.609]) {
          oval(edge, [side * x, -0.862 + 0.27 * x, -0.035], [0.167, 0.27, 0.201]);
        }
        const x = side * 0.435;
        block(soft, [x, 0.1, 0.642], [0.943, 0.787, 0.46], 0.213).rotation.z = side * 0.058;
        block(glass, [x, 0.1, 0.747], [0.823, 0.667, 0.391], 0.19).rotation.z = side * 0.058;
      }
      face(0.435, 0.105, 0.96, led);
      smile(0, -0.417, 0.724, glint);
      break;
    }
    case 'kimi-acp': {
      const moon = new Shape();
      moon.moveTo(0.25, 1.012);
      moon.bezierCurveTo(-1.43, 1.31, -1.467, -1.232, 0.125, -1.035);
      moon.bezierCurveTo(0.541, -1.002, 0.85, -0.798, 1, -0.471);
      moon.bezierCurveTo(-0.362, -0.971, -0.703, 0.53, 0.25, 1.012);
      relief(moon, glass, [-0.048, 0, 0.031], 0.082);
      oval(shell, [0.213, -0.052, 0.155], [0.762, 0.775, 0.611]);
      oval(white, [0.219, -0.052, 0.284], [0.68, 0.675, 0.558]);
      face(0.23, -0.05, 0.823, pupil, false, 0.22);
      smile(0.22, -0.257, 0.833);
      relief(star(), shell, [0.904, 0.74, 0.252]);
      break;
    }
    case 'doubao-acp': {
      oval(shell, [0, -0.12, 0], [0.923, 0.922, 0.862]);
      oval(white, [0, -0.174, 0.21], [0.813, 0.758, 0.763]);
      for (const side of sides) {
        oval(shell, [side * 0.307, 0.878, 0.033], [0.434, 0.19, 0.24]).rotation.z = side * 0.46;
        oval(soft, [side * 0.443, -0.279, 0.853], [0.127, 0.065, 0.044]);
      }
      face(0.292, -0.082, 0.947, edge);
      smile(0, -0.319, 0.965, edge);
      break;
    }
    case 'workbuddy-acp': {
      oval(shell, [0, -0.039, 0], [0.91, 1.012, 0.81]);
      oval(white, [0, -0.093, 0.321], [0.716, 0.843, 0.576]);
      for (const side of sides) {
        oval(edge, [side * 0.874, -0.187, 0], [0.203, 0.51, 0.264]).rotation.z = side * 0.435;
        oval(metal, [side * 0.345, -0.946, 0.204], [0.254, 0.116, 0.317]);
      }
      const scarf = paint(0xf43f5e);
      part(new TorusGeometry(0.685, 0.1, 12, 48), scarf, [0, -0.618, 0.118]).rotation.x = Math.PI / 2;
      block(scarf, [0.389, -0.767, 0.743], [0.179, 0.441, 0.116], 0.061).rotation.z = 0.22;
      const beak = new Shape();
      beak.moveTo(-0.143, 0);
      beak.lineTo(0, -0.173);
      beak.lineTo(0.143, 0);
      beak.closePath();
      relief(beak, metal, [0, -0.061, 0.883]);
      face(0.291, 0.149, 0.839, pupil);
      break;
    }
    case 'opencode-acp': {
      block(edge, [0, -0.05, 0], [1.938, 1.54, 1.133], 0.303);
      block(soft, [0, -0.03, 0.323], [1.898, 1.426, 0.714], 0.28);
      block(glass, [0, -0.034, 0.474], [1.69, 1.221, 0.593], 0.248);
      for (const side of sides) {
        line(shell, [[side * 0.25, 0.584, 0], [side * 0.521, 1.028, 0]], 0.048);
        oval(shell, [side * 0.521, 1.028, 0], [0.067, 0.067, 0.067]);
        block(edge, [side * 0.507, -0.867, 0], [0.316, 0.181, 0.565], 0.061);
      }
      line(led, [[-0.594, 0.377, 0.786], [-0.439, 0.26, 0.786], [-0.594, 0.143, 0.786]], 0.044);
      block(led, [-0.248, 0.143, 0.786], [0.202, 0.062, 0.034], 0.016);
      face(0.335, -0.175, 0.782, led, true);
      break;
    }
    case 'cline-acp': {
      block(shell, [0, -0.123, 0], [1.85, 1.66, 1.351], 0.556);
      block(white, [0, -0.123, 0.267], [1.691, 1.53, 1.078], 0.471);
      block(glass, [0, 0.012, 0.582], [1.423, 0.862, 0.624], 0.302);
      antenna(0, 0.576, 1.026);
      for (const side of sides) {
        block(edge, [side * 0.956, -0.098, 0], [0.293, 0.656, 0.545], 0.137);
      }
      for (const x of [-0.236, 0, 0.236]) {
        block(edge, [x, -0.567, 0.775], [0.162, 0.092, 0.091], 0.038);
      }
      face(0.282, 0.01, 0.899, metal);
      break;
    }
    case 'deepseek': {
      oval(shell, [-0.208, -0.097, 0], [0.927, 0.773, 0.804]);
      oval(white, [-0.207, -0.356, 0.073], [0.838, 0.544, 0.657]);
      oval(shell, [0.503, -0.123, -0.079], [0.503, 0.322, 0.377]).rotation.z = 0.375;
      relief(whaleFluke(), shell, [0.795, -0.025, -0.096]).rotation.z = -0.334;
      oval(edge, [0.484, -0.323, 0.475], [0.334, 0.104, 0.158]).rotation.z = -0.436;
      for (const side of sides) {
        const x = -0.327 + side * 0.38;
        line(soft, [[-0.327, 0.58, 0], [-0.327 + side * 0.119, 0.903, 0], [x, 0.978, 0]], 0.054);
        oval(soft, [x, 0.978, 0], [0.093, 0.072, 0.084]);
      }
      face(0.263, -0.063, 0.799, pupil, false, -0.307);
      smile(-0.307, -0.293, 0.794);
      break;
    }
    case 'minimax': {
      oval(soft, [0, -0.058, 0], [0.879, 0.879, 0.828]);
      part(new TorusGeometry(0.899, 0.098, 16, 54, Math.PI), shell, [0, 0, 0]);
      for (const side of sides) {
        block(shell, [side * 0.902, -0.062, 0.018], [0.389, 0.716, 0.607], 0.179);
        block(edge, [side * 1.061, -0.062, 0.018], [0.188, 0.471, 0.398], 0.087);
        oval(shell, [side * 0.458, -0.166, 0.699], [0.111, 0.061, 0.033]);
      }
      face(0.299, -0.04, 0.807, pupil);
      smile(0, -0.278, 0.819, edge);
      break;
    }
    case 'qwen': {
      oval(shell, [0, -0.141, 0], [0.968, 0.889, 0.782]);
      oval(soft, [0, -0.175, 0.127], [0.863, 0.768, 0.736]);
      for (const side of sides) {
        const ear = new Shape();
        ear.moveTo(-0.34, 0);
        ear.lineTo(0, 0.722);
        ear.lineTo(0.34, 0);
        ear.closePath();
        const outer = relief(ear, shell, [side * 0.56, 0.358, -0.055], 0.077);
        outer.rotation.z = -side * 0.468;
        const inner = relief(ear, soft, [side * 0.612, 0.468, 0.138]);
        inner.scale.setScalar(0.63);
        inner.rotation.z = outer.rotation.z;
      }
      relief(star(), shell, [0, 0.276, 0.739]);
      face(0.305, -0.166, 0.836, pupil);
      smile(0, -0.385, 0.859, edge);
      break;
    }
    case 'ai-canvas': {
      // 与悬浮助手共用毛束、眼窝和黑白材质，避免每个节点创建独立的 WebGL 上下文。
      const color = dark ? 0xffffff : 0x171925;
      const core = paint(color, 1, 0);
      core.color.multiplyScalar(0.64);
      oval(core, [0, 0, 0], [0.812, 0.812, 0.812]);
      coat = createMascotFur(color, 1, 100, 1);
      body.add(coat.mesh);
      face(0.193, 0.014, 0.937, dark ? pupil : white);
      break;
    }
  }

  if (isLead) {
    body.scale.setScalar(0.884);
    body.position.y = -0.135;
    const crown = new Shape();
    crown.moveTo(-0.354, 0);
    crown.lineTo(-0.47, 0.35);
    crown.lineTo(-0.18, 0.176);
    crown.lineTo(0, 0.433);
    crown.lineTo(0.18, 0.176);
    crown.lineTo(0.47, 0.35);
    crown.lineTo(0.354, 0);
    crown.closePath();
    const crest = relief(crown, metal, [0, 0.787, 0.435], 0.043);
    root.add(crest);
    oval(shell, [0, 0.937, 0.583], [0.072, 0.072, 0.052], root);
  }

  const yaw = platform === 'cursor-acp' ? 0 : platform === 'claude-code' ? -0.265 : -0.115;
  const pitch = platform === 'cursor-acp' ? 0 : 0.09;
  return {
    root,
    poseAt(time: number, openness: number, lookX: number, lookY: number) {
      root.rotation.set(pitch - lookY * 0.17, yaw + lookX * 0.34, pose === 'thinking' ? -0.105 : 0);
      const stretch = pose === 'streaming' || pose === 'receiving' || pose === 'summoning' ? 1.15 : 1;
      for (const eye of lids) eye.scale.y = openness * stretch;
      if (orbit) orbit.rotation.z = -0.34 + time * 0.4;
      if (coat) {
        coat.uniforms.uTime.value = time;
        for (const socket of coat.uniforms.uSockets.value) {
          socket.w = 0.064 + 0.081 * openness * stretch;
        }
      }
    },
    dispose() {
      coat?.dispose();
      for (const geometry of geometries) geometry.dispose();
      for (const material of materials) material.dispose();
    },
  };
}

// 整个窗口只用一台相机和一个离屏渲染器。渲染后立即把画面复制到各自的 Canvas。
function createStudio() {
  const renderer = new WebGLRenderer({ alpha: true, antialias: true, powerPreference: 'low-power' });
  renderer.setSize(192, 192, false);
  const scene = new Scene();
  const camera = new OrthographicCamera(-1.4, 1.4, 1.4, -1.4, 0.1, 20);
  camera.position.z = 5;
  const key = new DirectionalLight(0xfffbf5, 2.25);
  const edge = new DirectionalLight(0x799eff, 2);
  key.position.set(-4, 6, 4);
  edge.position.set(5, 2, -4);
  scene.add(key, edge, new HemisphereLight(0xffffff, 0x8b99c8, 1.8));
  return {
    render(root: Group, ctx: CanvasRenderingContext2D) {
      scene.add(root);
      try {
        renderer.render(scene, camera);
        // 上下文丢失时保留上一次的完整画面，首帧则继续使用矢量图。
        if (renderer.getContext().isContextLost()) return false;
        ctx.drawImage(renderer.domElement, 0, 0, ctx.canvas.width, ctx.canvas.height);
        return true;
      } finally {
        scene.remove(root);
      }
    },
    dispose() {
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}

type Model = ReturnType<typeof createPlatformModel>;
let studio: ReturnType<typeof createStudio> | undefined;
const models = new Map<string, { model: Model; uses: number }>();
const active = new Map<(time: number) => void, () => void>();
let timer: number | undefined;
let idleRelease: number | undefined;

function tick() {
  timer = undefined;
  const now = performance.now() / 1000;
  if (!document.hidden && !document.documentElement.classList.contains('canvas-interacting')) {
    for (const [update, release] of active) {
      try {
        update(now);
      } catch {
        // 单个角色绘制失败时只回退自己的图形。
        release();
      }
    }
  }
  if (active.size) timer = window.setTimeout(tick, 50);
}

export function mountPlatformCanvas(
  host: HTMLSpanElement,
  options: PlatformModelOptions,
  size: number,
  reduced: boolean,
) {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  canvas.width = canvas.height = Math.min(192, Math.max(96, Math.ceil(size * 2)));
  ctx.globalCompositeOperation = 'copy';
  canvas.className = 'block h-full w-full';
  const key = JSON.stringify(options);
  let entry = models.get(key);
  if (!entry) {
    entry = { model: createPlatformModel(options), uses: 0 };
    models.set(key, entry);
  }
  const { model } = entry;
  entry.uses++;
  window.clearTimeout(idleRelease);
  const living = options.platform === 'ai-canvas' || options.platform === 'antigravity-acp';
  const canBlink = options.pose === 'idle' || options.pose === 'queued';
  const phase = [...options.platform].reduce((sum, char) => sum + char.charCodeAt(0), 0) % 43 / 10;
  let previousBlink = -1;
  let lookX = 0;
  let lookY = 0;
  let targetX = 0;
  let targetY = 0;
  let released = false;
  const follow = (event: PointerEvent) => {
    const box = host.getBoundingClientRect();
    if (!box.width || !box.height) return;
    targetX = (event.clientX - box.left) / box.width * 2 - 1;
    targetY = 1 - (event.clientY - box.top) / box.height * 2;
  };
  const center = () => { targetX = 0; targetY = 0; };

  function release() {
    if (released) return;
    released = true;
    active.delete(update);
    canvas.removeEventListener('pointermove', follow);
    canvas.removeEventListener('pointerleave', center);
    canvas.remove();
    if (entry && --entry.uses === 0) {
      model.dispose();
      models.delete(key);
    }
    if (!active.size) {
      window.clearTimeout(timer);
      timer = undefined;
    }
    // 切姿态、换主题时所有节点会一起重新挂载，短暂保留上下文避免反复创建。
    if (!models.size) {
      idleRelease = window.setTimeout(() => {
        studio?.dispose();
        studio = undefined;
      }, 500);
    }
  }

  const update = (time: number) => {
    const blink = reduced || !canBlink ? 1 : Math.min(1, 0.1 + Math.abs((time + phase) % 4.6 - 4.35) * 9);
    if (!living && previousBlink === blink && lookX === targetX && lookY === targetY) return true;
    lookX = Math.abs(targetX - lookX) < 0.01 ? targetX : lookX + (targetX - lookX) * 0.44;
    lookY = Math.abs(targetY - lookY) < 0.01 ? targetY : lookY + (targetY - lookY) * 0.44;
    model.poseAt(time, blink, lookX, lookY);
    if (!studio?.render(model.root, ctx)) return false;
    previousBlink = blink;
    return true;
  };

  try {
    studio ??= createStudio();
    if (!update(reduced ? 0 : performance.now() / 1000)) {
      release();
      return;
    }
    host.appendChild(canvas);
    if (!reduced) {
      canvas.addEventListener('pointermove', follow);
      canvas.addEventListener('pointerleave', center);
      active.set(update, release);
      if (timer === undefined) timer = window.setTimeout(tick, 50);
    }
    return release;
  } catch (error) {
    release();
    throw error;
  }
}
