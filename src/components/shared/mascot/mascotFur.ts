import {
  Color,
  Float32BufferAttribute,
  InstancedBufferAttribute,
  InstancedBufferGeometry,
  Matrix3,
  Mesh,
  ShaderMaterial,
  Sphere,
  UniformsLib,
  UniformsUtils,
  Vector2,
  Vector3,
  Vector4,
} from 'three';

// 沿用官网 site/mascot.js 的毛束分布。小挂件即使在视网膜屏上也用轻量档。
function strandCount(size: number, pixelRatio: number) {
  if (size <= 132) return 6500;
  return size * pixelRatio > 365 ? 26000 : 14000;
}

function createCoatGeometry(count: number, radius: number) {
  const geometry = new InstancedBufferGeometry();
  const roots = new Float32Array(count * 4);
  const locks = new Float32Array(count * 4);
  const normal = new Vector3();
  const comb = new Vector3();
  let seed = count;
  const jitter = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296 - 0.5;
  };
  const spacing = 2.5 / Math.sqrt(count);

  for (let i = 0; i < count; i += 1) {
    // 给均匀分布的毛根一点随机偏移，轮廓上就不会出现整齐的行列。
    const y = (i + 0.5) * 2 / count - 1;
    const r = Math.sqrt(1 - y * y);
    const angle = i * 2.39996323;
    normal.set(
      r * Math.cos(angle) + spacing * jitter(),
      y + spacing * jitter(),
      r * Math.sin(angle) + spacing * jitter(),
    ).normalize();
    const { x, y: v, z } = normal;
    // 相邻的毛发沿同一股弧线弯曲，发梢再各自散开。
    const sweep = Math.sin(10 * v + 4 * z + Math.sin(11 * x));
    const wave = Math.cos(12 * x + 5 * v - 3 * z);
    comb.set(0.7 * x + 0.55 * sweep, 0.8 * v - 0.52 + 0.48 * wave, -0.45)
      .projectOnPlane(normal).normalize().multiplyScalar(0.18 + 0.07 * jitter());
    const length = 0.165 + 0.028 * sweep * wave + 0.073 * jitter();
    const offset = i * 4;
    normal.toArray(roots, offset);
    roots[offset + 3] = length;
    comb.x += jitter() * 0.085;
    comb.y += jitter() * 0.085;
    comb.z += jitter() * 0.085;
    comb.toArray(locks, offset);
    locks[offset + 3] = jitter();
  }

  // 所有毛发共用一条分成三段的带子，宽度和弯曲都交给顶点着色器。
  const positions: number[] = [];
  const indices: number[] = [];
  for (let i = 0; i <= 3; i += 1) {
    positions.push(-1, i / 3, 0, 1, i / 3, 0);
    const j = 2 * i;
    if (i < 3) indices.push(j, j + 1, j + 2, j + 2, j + 1, j + 3);
  }
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3));
  geometry.setAttribute('root', new InstancedBufferAttribute(roots, 4));
  geometry.setAttribute('lock', new InstancedBufferAttribute(locks, 4));
  geometry.setIndex(indices);
  geometry.instanceCount = count;
  // position 只描述一条带子，自动计算的包围球不会包含毛根分布和拖拽时的发梢。
  geometry.boundingSphere = new Sphere(new Vector3(), radius * 1.3);
  return geometry;
}

const FUR_VERTEX_SHADER = /* glsl */ `
#include <common>
#include <lights_pars_begin>
uniform vec3 uFurColor, uGlowColor;
uniform float uRadius, uWidth, uTime, uMotionScale, uGlow;
uniform vec2 uDragForce;
uniform mat3 uHeadToFace;
uniform vec4 uSockets[2];
attribute vec4 root, lock;
varying vec3 fiber;

// 每只眼睛的中心和半尺寸都跟着表情走。闭眼时只压低眼睑旁的一小圈毛。
float eyeGap(vec2 point, vec4 eye) {
  vec2 q = abs(point - eye.xy) - eye.zw;
  float r = min(eye.z, eye.w);
  return length(max(q + r, 0.)) - r;
}

void main() {
  float t = position.y;
  vec3 n = root.xyz;
  float phase = uTime * 1.8 + dot(n, vec3(3., 6., 2.));
  vec3 drift = 0.023 * vec3(sin(phase), cos(1.4 * phase), 0.);
  vec3 bend = lock.xyz + uMotionScale * drift;
  vec3 tip = root.w * n;
  float speed = length(uDragForce) * uMotionScale;
  if (speed > 0.001) {
    // 屏幕坐标向下为正。把逆着拖动的风换到头部坐标，歪头时风向也不跟着偏。
    vec3 wind = normalize(vec3(-uDragForce.x, uDragForce.y, 0.) * normalMatrix);
    float strength = speed * (1.6 - 0.6 * speed);
    float along = dot(n, wind);
    vec3 flow = wind - n * along;
    // 风从迎风面掠过，邻近毛束稍有先后地起伏。迎风面压低，背风面蓬起来。
    float wave = 15. * uTime - 8. * along + 1.4 * lock.w + 3. * n.z;
    float flutter = sin(wave) + 0.4 * sin(1.7 * wave + lock.w);
    vec3 swept = flow * (0.26 + 0.035 * flutter) + cross(n, wind) * (0.038 * cos(wave));
    bend = bend * (1. - 0.64 * strength) + swept * strength;
    tip *= 1. + strength * (0.38 * along - 0.12 + 0.08 * flutter);
  }
  vec3 curl = cross(n, bend) * (lock.w + 0.25 * uMotionScale * sin(phase));
  vec3 p = (0.81 * n + tip * t * (1.5 - 0.5 * t)
    + bend * t * t + curl * t * (1. - t)) * uRadius;

  vec3 face = uHeadToFace * p;
  float gap = min(eyeGap(face.xy, uSockets[0]), eyeGap(face.xy, uSockets[1]));
  float socket = step(0.68 * uRadius, face.z) * (1. - smoothstep(0., 0.084 * uRadius, gap));
  face.z = mix(face.z, min(face.z, 0.894 * uRadius), socket);
  p = face * uHeadToFace;

  vec3 tangent = tip * (1.5 - t) + 2. * bend * t + curl * (1. - 2. * t);
  vec4 mv = modelViewMatrix * vec4(p, 1.);
  vec2 d = (normalMatrix * tangent).xy;
  vec2 side = normalize(vec2(d.y, -d.x) + vec2(1.e-7));
  float scale = length(modelViewMatrix[0].xyz);
  mv.xy += side * position.x * uWidth * (1. - 0.94 * t) * scale;
  gl_Position = projectionMatrix * mv;

  vec3 N = normalize(normalMatrix * (n + 0.8 * bend));
  vec3 V = isOrthographic ? vec3(0., 0., 1.) : normalize(-mv.xyz);
  vec3 light = ambientLightColor;
  vec3 sheen = vec3(0.);
  #if NUM_HEMI_LIGHTS > 0
    for (int i = 0; i < NUM_HEMI_LIGHTS; i++)
      light += getHemisphereLightIrradiance(hemisphereLights[i], N);
  #endif
  #if NUM_DIR_LIGHTS > 0
    for (int i = 0; i < NUM_DIR_LIGHTS; i++) {
      vec3 L = directionalLights[i].direction;
      vec3 power = directionalLights[i].color;
      light += power * max(0., 0.82 * dot(N, L) + 0.18);
      float glint = max(0., dot(N, normalize(L + V)));
      sheen += power * (0.035 * pow(glint, 26.)
        + 0.052 * pow(max(0., 1. - abs(dot(N, V))), 3.) * max(0., dot(N, L)));
    }
  #endif
  float shade = (0.59 + 0.65 * t + lock.w * 0.36) * (1. - 0.62 * socket);
  fiber = (uFurColor * light * RECIPROCAL_PI + sheen + uGlowColor * uGlow) * shade;
}
`;

const FUR_FRAGMENT_SHADER = /* glsl */ `
varying vec3 fiber;
void main() {
  gl_FragColor = vec4(fiber, 1.);
  #include <colorspace_fragment>
}
`;

export function createMascotFur(color: number, radius: number, size: number, pixelRatio: number) {
  const count = strandCount(size, pixelRatio);
  const strandWidth = (amount: number) => radius * 0.0055 * Math.sqrt(26000 / amount);
  const uniforms = {
    uFurColor: { value: new Color(color) },
    uGlowColor: { value: new Color() },
    uGlow: { value: 0 },
    uRadius: { value: radius },
    uWidth: { value: strandWidth(count) },
    uDragForce: { value: new Vector2() },
    uTime: { value: 0 },
    uMotionScale: { value: 1 },
    uHeadToFace: { value: new Matrix3() },
    uSockets: { value: [new Vector4(), new Vector4()] },
  };
  const material = new ShaderMaterial({
    lights: true,
    toneMapped: false,
    uniforms: { ...UniformsUtils.clone(UniformsLib.lights), ...uniforms },
    vertexShader: FUR_VERTEX_SHADER,
    fragmentShader: FUR_FRAGMENT_SHADER,
  });
  const mesh = new Mesh(createCoatGeometry(count, radius), material);

  return {
    mesh,
    uniforms,
    resize(nextSize: number) {
      const nextCount = strandCount(nextSize, pixelRatio);
      if (nextCount === mesh.geometry.instanceCount) return;
      // 毛根从南极排到北极，切档时要重新铺满整个球面。
      const previous = mesh.geometry;
      mesh.geometry = createCoatGeometry(nextCount, radius);
      uniforms.uWidth.value = strandWidth(nextCount);
      previous.dispose();
    },
    dispose() {
      mesh.geometry.dispose();
      material.dispose();
    },
  };
}
