/**
 * 眼睛的 SDF 着色器。
 *
 * 原实现用固定的圆角胶囊 ShapeGeometry，只能靠 scale/rotate 变形，
 * 因此最多表达「睁 / 眯 / 斜」，做不出弯月眼 ^ ^、横线眼 - -、尖角眼 > <。
 *
 * 改成在平面上用有向距离场画形状后，眼型由五个连续参数决定，
 * 参数之间可以直接插值 —— 这正是复刻 Grok 那套多边形眼睛库的前提。
 *
 * 形状构造：眼睛被看成「一条会弯曲的眼睑中心线 + 沿线的椭圆开口」。
 * 中心线给出弧度与倾斜，开口的 sqrt(1 - t²) 让两端自然收成尖角。
 */
import type { Color, Object3D, Vector4 } from 'three';

/** 眼型的五个连续参数，全部可以在表情之间插值。 */
export interface EyeShapeParams {
  /** 睁开程度：0 完全闭眼（只留一条眼睑线），1 完全睁开。 */
  open: number;
  /** 弯曲：正值上凸成弯月 ^ ^，负值下凹成 v v。 */
  curve: number;
  /** 倾斜：正值左低右高。左右眼取相反符号即得 > <。 */
  slant: number;
  /** 宽度缩放，1 为基准。 */
  width: number;
  /** 高度缩放，1 为基准。 */
  height: number;
}

/**
 * 与原胶囊眼睛对齐的基准半宽 / 半高。
 * 原 makeEyeShape(0.16, 0.34) 的总尺寸是 0.16 × 0.34，半尺寸就是这里的值。
 * 取 0.09 × 0.18 是为了在原来基础上「大一点点」，同时保持眼间距自然。
 */
const BASE_HALF_WIDTH = 0.09;
const BASE_HALF_HEIGHT = 0.18;
/**
 * 完全闭合时残留的眼睑线半厚，保证闭眼仍然看得见。
 * 按基准眼高 0.68 折算约 6%，再细就会在睡眠这类持续表情下细到几乎不可见。
 * GLSL 与 JS 参考实现共用这一个值，避免两边各写一份导致测试失真。
 */
export const EYE_LID_HALF_THICKNESS = 0.02;

/**
 * 眼型参数的取值上界。
 *
 * 弹簧会过冲，表情切换途中参数可能短暂超出两端的值，所以上界比表情表里的
 * 实际极值再宽出一部分。同时也是画布尺寸的依据 —— 没有上界的话，
 * 过冲可能把眼睛甩出画布造成边缘被切。
 */
export const EYE_PARAM_LIMITS = {
  open: { min: 0, max: 1.28 },
  curve: { min: -0.62, max: 0.62 },
  slant: { min: -0.6, max: 0.6 },
  width: { min: 0.6, max: 1.3 },
  height: { min: 0.6, max: 1.22 },
} as const;

/**
 * 绘制区域尺寸。取决定于 EYE_PARAM_LIMITS 内所有极端组合都放得下：
 * 横向最坏 0.09 × 1.3 = 0.117；纵向最坏约 0.53（弯曲、放大与倾斜叠加后的峰值）。
 * 透明部分会被 discard，画布留大一些只是多几个被丢弃的片元，不影响观感。
 */
export const EYE_PLANE_WIDTH = 0.52;
export const EYE_PLANE_HEIGHT = 1.62;

export const EYE_VERTEX_SHADER = /* glsl */ `
varying vec2 vLocal;
varying mat3 vEyeBasis;
varying vec3 vView;

void main() {
  vLocal = position.xy;
  vEyeBasis = normalMatrix;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vView = -mv.xyz;
  gl_Position = projectionMatrix * mv;
}
`;

export const EYE_FRAGMENT_SHADER = /* glsl */ `
precision highp float;
#include <common>
#include <lights_pars_begin>

uniform vec3 uColor;
uniform float uOpacity;
uniform float uOpen;
uniform float uCurve;
uniform float uSlant;
uniform float uWidth;
uniform float uHeight;

varying vec2 vLocal;
varying mat3 vEyeBasis;
varying vec3 vView;

const float BASE_HALF_WIDTH = ${BASE_HALF_WIDTH};
const float BASE_HALF_HEIGHT = ${BASE_HALF_HEIGHT};
const float LID_THICKNESS = ${EYE_LID_HALF_THICKNESS};

float lidCenter(float x, float halfW) {
  float t = clamp(x / halfW, -1.0, 1.0);
  float arch = max(1.0 - t * t, 0.0);
  return (uCurve * arch + uSlant * 0.16 * t) * BASE_HALF_HEIGHT;
}

/** 眼睛的距离场：负为内部，正为外部。 */
float eyeDistance(vec2 p) {
  float halfW = BASE_HALF_WIDTH * max(uWidth, 0.001);
  float center = lidCenter(p.x, halfW);
  float openH = uOpen * uHeight * BASE_HALF_HEIGHT;
  float halfH = openH + LID_THICKNESS;
  // 圆角半径参考原胶囊：r = min(w, h * 0.6)，这样睁眼时两端是圆的，
  // 闭眼时因为 halfH 很小半径也变得很小，变成一条可见的细线
  float radius = min(halfW, halfH * 0.6);
  vec2 q = vec2(abs(p.x), abs(p.y - center)) - vec2(halfW, halfH) + radius;
  float baseDist = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - radius;

  // slant 主要驱动上眼睑眉弓斜切：压低内侧上睑、保留饱满下眼睑，避免整只眼被切变成尖叶
  float absS = abs(uSlant);
  if (absS < 0.001 || openH < 0.001) return baseDist;
  float slope = uSlant * 1.05;
  float cutY = uCurve * BASE_HALF_HEIGHT + halfH - openH * (1.45 * absS);
  float browDist = (p.y - (cutY + slope * p.x)) * inversesqrt(1.0 + slope * slope);
  float k = 0.044 * smoothstep(0.0, 0.2, absS);
  float h = max(k - abs(baseDist - browDist), 0.0) / max(k, 1e-5);
  return max(baseDist, browDist) + h * h * k * 0.25;
}

void main() {
  float d = eyeDistance(vLocal);
  // 用屏幕空间导数做抗锯齿，缩放时边缘始终平滑
  float aa = max(fwidth(d), 1e-4);
  float alpha = (1.0 - smoothstep(-aa, aa, d)) * uOpacity;
  // 透明像素直接丢弃：眼睛是贴在球面上的平面，
  // 不丢弃会与球体、绒毛争抢透明排序并产生边缘脏边
  if (alpha < 0.01) discard;
  // 在眼型内部还原胶囊的曲面法线，转头时反光就会沿着眼睛移动。
  float halfW = BASE_HALF_WIDTH * uWidth;
  float halfH = BASE_HALF_HEIGHT * uOpen * uHeight + LID_THICKNESS;
  float cap = min(halfW, halfH * 0.6);
  vec2 p = vec2(vLocal.x, vLocal.y - lidCenter(vLocal.x, halfW));
  vec2 xy = vec2(p.x / halfW, (p.y - clamp(p.y, cap - halfH, halfH - cap)) / cap);
  vec3 N = normalize(vEyeBasis * vec3(xy, sqrt(max(0., 1. - dot(xy, xy)))));
  vec3 V = normalize(vView);
  vec3 light = ambientLightColor;
  vec3 gloss = vec3(0.);
  #if NUM_HEMI_LIGHTS > 0
    for (int i = 0; i < NUM_HEMI_LIGHTS; i++)
      light += getHemisphereLightIrradiance(hemisphereLights[i], N);
  #endif
  #if NUM_DIR_LIGHTS > 0
    for (int i = 0; i < NUM_DIR_LIGHTS; i++) {
      vec3 L = directionalLights[i].direction;
      vec3 power = directionalLights[i].color;
      light += power * max(0., dot(N, L));
      float glint = max(0., dot(N, normalize(L + V)));
      gloss += power * (0.035 * pow(glint, 22.) + 0.38 * pow(glint, 150.));
    }
  #endif
  // 和官网一样留一个小亮点。闭眼时让反光消失，保留清楚的眼睑线。
  float fleck = length(p - vec2(-0.31 * halfW, 0.71 * halfH));
  float highlight = 1. - smoothstep(0.08 * halfW, 0.2 * halfW + aa, fleck);
  vec3 enamel = uColor * light * RECIPROCAL_PI + gloss + vec3(highlight);
  gl_FragColor = vec4(mix(uColor, enamel, smoothstep(0.22, 0.82, uOpen)), alpha);
  #include <colorspace_fragment>
}
`;

/**
 * 眼睛材质需要的 uniform 集合。左右眼各持一份，才能做出 < ○ > 这类异形眼。
 *
 * 用 type 而不是 interface：类型别名的对象类型才有隐式索引签名，
 * 可以原样交给 ShaderMaterial 的 uniforms，不需要再 cast 一次。
 */
export type EyeUniforms = {
  uColor: { value: Color };
  uOpacity: { value: number };
  uOpen: { value: number };
  uCurve: { value: number };
  uSlant: { value: number };
  uWidth: { value: number };
  uHeight: { value: number };
};

export function createEyeUniforms(color: Color): EyeUniforms {
  return {
    uColor: { value: color },
    uOpacity: { value: 1 },
    uOpen: { value: 1 },
    uCurve: { value: 0 },
    uSlant: { value: 0 },
    uWidth: { value: 1 },
    uHeight: { value: 1 },
  };
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

/** 把插值后的眼型夹回上界并写进 uniform。每帧调用，不分配对象。 */
export function applyEyeShape(uniforms: EyeUniforms, shape: EyeShapeParams): void {
  uniforms.uOpen.value = clamp(shape.open, EYE_PARAM_LIMITS.open.min, EYE_PARAM_LIMITS.open.max);
  uniforms.uCurve.value = clamp(shape.curve, EYE_PARAM_LIMITS.curve.min, EYE_PARAM_LIMITS.curve.max);
  uniforms.uSlant.value = clamp(shape.slant, EYE_PARAM_LIMITS.slant.min, EYE_PARAM_LIMITS.slant.max);
  uniforms.uWidth.value = clamp(shape.width, EYE_PARAM_LIMITS.width.min, EYE_PARAM_LIMITS.width.max);
  uniforms.uHeight.value = clamp(shape.height, EYE_PARAM_LIMITS.height.min, EYE_PARAM_LIMITS.height.max);
}

/** 毛发只需要眼型的外轮廓。弯月眼的中心会抬高，斜眼则要给眼角留出空间。 */
export function updateEyeSocket(socket: Vector4, eye: Object3D, uniforms: EyeUniforms): void {
  const arch = uniforms.uCurve.value * BASE_HALF_HEIGHT;
  const halfWidth = BASE_HALF_WIDTH * uniforms.uWidth.value;
  const halfHeight = BASE_HALF_HEIGHT * uniforms.uOpen.value * uniforms.uHeight.value
    + EYE_LID_HALF_THICKNESS + Math.abs(arch) / 2
    + Math.abs(uniforms.uSlant.value) * 0.16 * BASE_HALF_HEIGHT;
  const tilt = Math.abs(Math.sin(eye.rotation.z));
  socket.set(
    eye.position.x,
    eye.position.y + arch * eye.scale.y / 2,
    (halfWidth + tilt * halfHeight) * eye.scale.x,
    (halfHeight + tilt * halfWidth) * eye.scale.y,
  );
}

/**
 * 距离场的 JS 参考实现，与 GLSL 中的 eyeDistance 逐行对应。
 *
 * 存在的意义是让眼型语义能在 Node 下单测 —— WebGL 里画得对不对没法断言，
 * 但「open=0 时只剩一条线」「curve>0 时中线上凸」这类几何性质可以。
 * 修改 GLSL 时必须同步改这里，否则测试会失去意义。
 */
export function eyeDistanceAt(x: number, y: number, shape: EyeShapeParams): number {
  const halfW = BASE_HALF_WIDTH * Math.max(shape.width, 0.001);
  const t = Math.min(Math.max(x / halfW, -1), 1);
  const arch = Math.max(1 - t * t, 0);
  const center = (shape.curve * arch + shape.slant * 0.16 * t) * BASE_HALF_HEIGHT;
  const openH = shape.open * shape.height * BASE_HALF_HEIGHT;
  const halfH = openH + EYE_LID_HALF_THICKNESS;
  const radius = Math.min(halfW, halfH * 0.6);
  const qx = Math.abs(x) - halfW + radius;
  const qy = Math.abs(y - center) - halfH + radius;
  const inside = Math.max(qx, 0) ** 2 + Math.max(qy, 0) ** 2;
  const outside = Math.min(Math.max(qx, qy), 0);
  const baseDist = Math.sqrt(inside) + outside - radius;

  const absS = Math.abs(shape.slant);
  if (absS < 0.001 || openH < 0.001) return baseDist;
  const slope = shape.slant * 1.05;
  const cutY = shape.curve * BASE_HALF_HEIGHT + halfH - openH * (1.45 * absS);
  const browDist = (y - (cutY + slope * x)) / Math.sqrt(1 + slope * slope);
  const smoothT = Math.min(Math.max(absS / 0.2, 0), 1);
  const k = 0.044 * smoothT * smoothT * (3 - 2 * smoothT);
  const h = Math.max(k - Math.abs(baseDist - browDist), 0) / Math.max(k, 1e-5);
  return Math.max(baseDist, browDist) + h * h * k * 0.25;
}

/** 判断某点是否落在眼睛内部，供测试与调试使用。 */
export function isInsideEye(x: number, y: number, shape: EyeShapeParams): boolean {
  return eyeDistanceAt(x, y, shape) < 0;
}
