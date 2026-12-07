/**
 * Mascot — Three.js 吉祥物
 *
 * 一个带短绒毛的柔和圆球，会自然眨眼，眼睛跟随鼠标方向，
 * 鼠标悬浮在球体上时整体高亮。
 *
 * 待机时有小动作：光标静止一会儿后自主张望、偶尔歪头、偶尔二连眨或眨单眼，
 * 呼吸浮动上叠了一层轻微的挤压拉伸。
 * 状态切换时给一次肢体反应：成功蹦一下，失败摇头，思考时轻微歪头。
 *
 * 请求模型时（loading=true）彩带绕着球体旋转，完成后平滑收起。
 *
 * 用法：放进任意有尺寸的容器即可（组件会铺满父级）。
 *   <div style={{ width: 480, height: 480 }}>
 *     <Mascot loading={isLoading} />
 *   </div>
 */
import { useEffect, useRef, type RefObject } from 'react';
import { gsap } from 'gsap';
import { createOrbitRibbons, type OrbitRibbons } from './mascotOrbitRibbons';
import {
  BLINK_DURATION,
  REACTION_DURATIONS,
  getBlinkOpenness,
  getPointerGaze,
  getReactionPose,
  getSquashWidth,
  pickNextGazeIndex,
  samplePerformancePose,
  type MascotPerformancePose,
  type MascotReactionKind,
} from './mascotMotion';
import {
  SPRING_PRESETS,
  createSpringConfig,
  createSpringState,
  exponentialApproach,
  rateFromLerp,
  resetSpring,
  stepSpring,
  type SpringState,
} from './mascotSpring';
import {
  EYE_FRAGMENT_SHADER,
  EYE_PLANE_HEIGHT,
  EYE_PLANE_WIDTH,
  EYE_VERTEX_SHADER,
  applyEyeShape,
  createEyeUniforms,
  type EyeUniforms,
} from './mascotEyeShader';
import {
  EXPRESSIONS,
  EXPRESSION_LENGTH,
  EYE_STRIDE,
  createExpressionVector,
  flattenExpression,
  readBodyPose,
  readEyeExpression,
  type BodyPose,
  type EyeExpression,
  type ExpressionId,
} from './mascotExpressions';
import {
  MASCOT_CLIPS,
  advanceClip,
  createClipState,
  isGazeLocked,
  requestClip,
  sampleClipVector,
  startClip,
  stopClip,
  type MascotClipId,
} from './mascotClips';
import {
  ACESFilmicToneMapping,
  Scene,
  PerspectiveCamera,
  WebGLRenderer,
  HemisphereLight,
  DirectionalLight,
  AmbientLight,
  BackSide,
  Group,
  MeshPhysicalMaterial,
  ShaderMaterial,
  Color,
  Mesh,
  InstancedMesh,
  SphereGeometry,
  CylinderGeometry,
  TorusGeometry,
  ExtrudeGeometry,
  CanvasTexture,
  SRGBColorSpace,
  type BufferGeometry,
  PlaneGeometry,
  MeshBasicMaterial,
  Shape,
  Vector2,
  Raycaster,
  MathUtils,
  Matrix4,
  DataTexture,
  RGBAFormat,
  UnsignedByteType,
  RepeatWrapping,
  LinearFilter,
} from 'three';

/* ── 可调参数 ── */
const SPHERE_RADIUS = 1;
const EYE_MAX_ANGLE = 0.42; // 眼睛跟随鼠标的最大偏转（弧度）
/** 眼睛在球面上的基准位置，表情里的 offsetX / offsetY 叠加在它之上。 */
const EYE_BASE_X = 0.225;
const EYE_BASE_Y = 0.04;
const EYE_SURFACE_LIFT = 0.045;
const HEAD_MAX_ANGLE = 0.16; // 身体比眼神慢半拍跟随，保留转头的重量感
const FOLLOW_LERP = 0.12; // 跟随平滑系数（沿用旧手感，换算成帧率无关的速率后使用）
const FOLLOW_RATE = rateFromLerp(FOLLOW_LERP);
const LIGHT_APPROACH_RATE = rateFromLerp(0.1);
const COLOR_APPROACH_RATE = rateFromLerp(0.14);
const BLUSH_APPROACH_RATE = rateFromLerp(0.12);
const BLINK_MIN = 2.2; // 两次眨眼最小间隔（秒）
const BLINK_MAX = 5.5; // 两次眨眼最大间隔（秒）
const GAZE_SPRING = createSpringConfig(3.2, 0.92);
const PERFORMANCE_SPRING = createSpringConfig(3.4, 0.78);
const POKE_SPRING = createSpringConfig(4.2, 0.42);
// 限帧：Tauri 透明窗口下 rAF 不受垂直同步限制（实测 ~1700Hz），必须自行限频，
// 否则渲染循环以每秒上千次全速跑满主线程
const IDLE_FPS = 30;
const ACTIVE_FPS = 60;
const POINTER_ACTIVITY_MS = 250;
const STATUS_TRANSITION_ACTIVE_MS = 320;
const THINKING_POINTER_PRIORITY_MS = 900;
const THINKING_GAZE_MIN_INTERVAL = 0.8;
const THINKING_GAZE_MAX_INTERVAL = 1.4;
const FUR_SHELL_COUNT_LARGE = 44;
const FUR_SHELL_COUNT_COMPACT = 26;
const FUR_COMPACT_MAX_PX = 132;
const FUR_LENGTH = 0.2;
const FUR_NOISE_SIZE = 256;
const FUR_NOISE_SCALE = 3.2;
const FUR_DRAG_BEND = 0.78;
const FUR_DRAG_SPRING = 92;
const FUR_DRAG_DAMPING = 10.5;
const FUR_DRAG_REST_THRESHOLD = 0.002;

const THINKING_GAZE_POINTS = [
  [-0.34, 0.2],
  [0.28, 0.3],
  [0.16, -0.04],
  [-0.16, 0.34],
  [0.04, 0.1],
] as const;

/* ── 待机小动作 ── */
// 光标静止这么久之后，视线从「跟随」切成「自主张望」。比思考态放得更宽，
// 免得用户只是停下来看画布就被吉祥物移开视线。
const IDLE_GAZE_DELAY_MS = 2600;
const IDLE_GAZE_MIN_INTERVAL = 1.8;
const IDLE_GAZE_MAX_INTERVAL = 3.4;
// 待机张望比思考时看得更远，视线幅度也更大
const IDLE_GAZE_POINTS = [
  [-0.62, 0.12],
  [0.58, 0.2],
  [0.3, -0.3],
  [-0.4, -0.22],
  [0.1, 0.42],
  [-0.12, -0.36],
] as const;
const IDLE_TILT_MIN_INTERVAL = 6;
const IDLE_TILT_MAX_INTERVAL = 11;
const IDLE_TILT_HOLD = 1.3; // 单次歪头保持时长（秒）
const IDLE_TILT_ANGLE = 0.09;
const DOUBLE_BLINK_CHANCE = 0.18;
const DOUBLE_BLINK_GAP = 0.22; // 二连眨的两下之间的间隔（秒）
const WINK_CHANCE = 0.12;

type MascotTheme = 'dark' | 'light';
export type MascotStatus = 'idle' | 'thinking' | 'success' | 'error';

/**
 * 业务状态对应的常驻表情。
 *
 * 这是「没有片段播放时」的表情，也是片段播完后的回落目标。
 * 原来的 EYE_POSES 把眼型压成 scale/rotate 三个数字，已被 EXPRESSIONS 取代。
 */
const STATUS_EXPRESSIONS: Record<MascotStatus, ExpressionId> = {
  idle: 'neutral',
  thinking: 'thinking',
  success: 'success',
  error: 'error',
};

const STATUS_COLORS: Record<Exclude<MascotStatus, 'idle'>, number> = {
  thinking: 0x7ea6ff,
  success: 0x57c7a2,
  error: 0xd98282,
};

/** 表情片段的克制边光与微发光联动，仅在业务状态为 idle 时叠加，避免盖过任务状态色。 */
const CLIP_ACCENTS: Partial<Record<MascotClipId, {
  color: number;
  emissiveScale: number;
  rimBoost: number;
}>> = {
  angry: { color: 0xf06b6b, emissiveScale: 0.95, rimBoost: 0.22 },
  excited: { color: 0x6ed4b2, emissiveScale: 0.8, rimBoost: 0.18 },
  surprised: { color: 0x76b8ff, emissiveScale: 0.72, rimBoost: 0.18 },
  remind: { color: 0x8e9aff, emissiveScale: 0.85, rimBoost: 0.2 },
  sleep: { color: 0x6f7ea8, emissiveScale: 0, rimBoost: -0.06 },
  sleepy: { color: 0x7887b0, emissiveScale: 0, rimBoost: -0.04 },
};

const DEFAULT_RIM_COLOR = 0xa8b3ff;

const MASCOT_PALETTE: Record<MascotTheme, {
  body: number;
  eyes: number;
  blush: number;
  emissive: number;
  roughness: number;
  metalness: number;
  clearcoat: number;
  clearcoatRoughness: number;
  opacity: number;
  rimLightIntensity: number;
  furRimStrength: number;
  hoverEmissiveIntensity: number;
  hoverKeyLightIntensity: number;
  shadow: number;
  shadowOpacity: number;
  statusEmissiveIntensity: number;
  statusRimBoost: number;
}> = {
  dark: {
    body: 0xedeff5,
    eyes: 0x1a1a1f,
    blush: 0xff7fa2,
    emissive: 0x8a93ff,
    roughness: 0.6,
    metalness: 0,
    clearcoat: 0.04,
    clearcoatRoughness: 0.48,
    opacity: 1,
    rimLightIntensity: 0.45,
    furRimStrength: 0.24,
    hoverEmissiveIntensity: 0.28,
    hoverKeyLightIntensity: 1.85,
    shadow: 0x05060b,
    shadowOpacity: 0.26,
    statusEmissiveIntensity: 0.14,
    statusRimBoost: 0.22,
  },
  light: {
    body: 0x7e889b,
    eyes: 0xf9fbff,
    blush: 0xff7496,
    emissive: 0xa4b2cb,
    roughness: 0.56,
    metalness: 0.04,
    clearcoat: 0.08,
    clearcoatRoughness: 0.58,
    opacity: 1,
    rimLightIntensity: 0.62,
    furRimStrength: 0.34,
    hoverEmissiveIntensity: 0.14,
    hoverKeyLightIntensity: 1.68,
    shadow: 0x455064,
    shadowOpacity: 0.22,
    statusEmissiveIntensity: 0.12,
    statusRimBoost: 0.18,
  },
};

function createFurNoiseTexture() {
  const data = new Uint8Array(FUR_NOISE_SIZE * FUR_NOISE_SIZE * 4);
  const randomAt = (x: number, y: number, seed: number) => {
    let value = Math.imul(x + 1, 374761393)
      ^ Math.imul(y + 1, 668265263)
      ^ seed;
    value = Math.imul(value ^ (value >>> 13), 1274126177);
    return ((value ^ (value >>> 16)) >>> 0) / 0xffffffff;
  };

  for (let y = 0; y < FUR_NOISE_SIZE; y += 1) {
    for (let x = 0; x < FUR_NOISE_SIZE; x += 1) {
      const offset = (y * FUR_NOISE_SIZE + x) * 4;
      const strandSeed = randomAt(x, y, 0x51f15e);
      const strandLength = strandSeed > 0.42
        ? 0.58 + Math.pow(randomAt(x, y, 0x7f4a7c), 0.58) * 0.42
        : 0;
      const colorVariation = randomAt(x, y, 0x9e3779);
      data[offset] = Math.round(strandLength * 255);
      data[offset + 1] = Math.round(colorVariation * 255);
      data[offset + 2] = 255;
      data[offset + 3] = 255;
    }
  }

  const texture = new DataTexture(
    data,
    FUR_NOISE_SIZE,
    FUR_NOISE_SIZE,
    RGBAFormat,
    UnsignedByteType,
  );
  texture.wrapS = RepeatWrapping;
  texture.wrapT = RepeatWrapping;
  texture.minFilter = LinearFilter;
  texture.magFilter = LinearFilter;
  texture.needsUpdate = true;
  return texture;
}

const FUR_VERTEX_SHADER = `
uniform float uFurLength;
uniform vec2 uDragForce;
uniform float uTime;
uniform float uMotionScale;

varying vec2 vFurUv;
varying vec3 vFurNormal;
varying float vFurLayer;

void main() {
  float shellScale = 1.0;
  vec4 shellPosition = vec4(position, 1.0);

  #ifdef USE_INSTANCING
    shellScale = length(instanceMatrix[0].xyz);
  #endif

  vFurLayer = clamp((shellScale - 1.0) / uFurLength, 0.0, 1.0);
  vec3 furDirection = normalize(normal + vec3(0.06, -0.16, 0.0));
  float strandHeight = length(position) * uFurLength * vFurLayer;
  float breezePhase = uTime * 1.45 + position.y * 4.2 + position.x * 3.1;
  vec3 breeze = vec3(sin(breezePhase), cos(breezePhase * 0.85) * 0.6, 0.0)
    * (0.011 * uMotionScale * vFurLayer * vFurLayer);
  vec3 dragDirection = vec3(-uDragForce.x, uDragForce.y, 0.0);
  vec3 dragBend = dragDirection * strandHeight * vFurLayer * ${FUR_DRAG_BEND.toFixed(2)};
  shellPosition = vec4(position + furDirection * strandHeight + dragBend + breeze, 1.0);
  vFurUv = uv;
  vFurNormal = normalize(normalMatrix * normal);
  gl_Position = projectionMatrix * modelViewMatrix * shellPosition;
}
`;

const FUR_FRAGMENT_SHADER = `
uniform sampler2D uFurNoise;
uniform vec3 uFurColor;
uniform vec3 uGlowColor;
uniform vec3 uRimColor;
uniform float uRimStrength;
uniform float uNoiseScale;
uniform float uSmoothness;
uniform float uOpacity;
uniform float uGlow;

varying vec2 vFurUv;
varying vec3 vFurNormal;
varying float vFurLayer;

void main() {
  vec4 noiseSample = texture2D(uFurNoise, vFurUv * uNoiseScale);
  float strandLength = max(noiseSample.r, 0.02);
  float strandPosition = vFurLayer / strandLength;
  if (strandPosition >= 1.0) discard;

  float alpha = pow(1.0 - strandPosition, uSmoothness) * uOpacity;
  if (alpha < 0.02) discard;

  vec3 normal = normalize(vFurNormal);
  vec3 lightDirection = normalize(vec3(-0.48, 0.72, 1.0));
  float diffuse = max(dot(normal, lightDirection), 0.0);
  float skyFill = 0.5 + 0.5 * normal.y;
  float rim = pow(1.0 - clamp(abs(normal.z), 0.0, 1.0), 2.1);
  float velvetTip = rim * (0.35 + 0.65 * vFurLayer);
  float variation = mix(0.94, 1.03, noiseSample.g);
  float rootShade = mix(0.68, 1.04, smoothstep(0.0, 0.88, strandPosition));
  vec3 color = uFurColor * (0.64 + 0.28 * diffuse + 0.12 * skyFill) * variation * rootShade;
  color += uRimColor * velvetTip * uRimStrength;
  color += uGlowColor * uGlow * (0.2 + 0.42 * rim);

  gl_FragColor = vec4(color, alpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const SOFT_RADIAL_VERTEX_SHADER = `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const SHADOW_FRAGMENT_SHADER = `
uniform vec3 uColor;
uniform float uOpacity;
varying vec2 vUv;
void main() {
  vec2 p = vUv * 2.0 - 1.0;
  float r2 = dot(p, p);
  float alpha = exp(-r2 * 3.4) * smoothstep(1.0, 0.16, sqrt(r2)) * uOpacity;
  if (alpha < 0.004) discard;
  gl_FragColor = vec4(uColor, alpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const BLUSH_FRAGMENT_SHADER = `
uniform vec3 uColor;
uniform float uOpacity;
varying vec2 vUv;
void main() {
  vec2 p = vUv * 2.0 - 1.0;
  float r2 = dot(p, p);
  float alpha = exp(-r2 * 4.4) * smoothstep(1.0, 0.12, sqrt(r2)) * uOpacity;
  if (alpha < 0.004) discard;
  gl_FragColor = vec4(uColor, alpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

/** 通过 ref 暴露的命令式接口，用来触发一次性动画片段。 */
export interface MascotHandle {
  /** 请求播放片段。返回是否真的播放 —— 优先级不够时会被当前片段挡下；预览可传 force 强制切换。 */
  playClip: (id: MascotClipId, options?: { force?: boolean }) => boolean;
  /** 清除当前正在播放的片段，平滑回落到业务状态表情。 */
  clearClip: () => void;
  /** 触发一次轻量果冻弹跳反馈（点击/戳一戳）。 */
  poke: () => void;
  /** 片场帽子与头部共用变换及深度缓冲，不使用浮在面前的 DOM 贴图。 */
  setDirectorHat: (visible: boolean) => void;
}

interface MascotProps {
  /** 请求模型中 → 彩带环绕球体 */
  loading?: boolean;
  /** 当前助手状态，用于眼神与低强度状态色反馈 */
  status?: MascotStatus;
  /** 根据界面主题切换球体明暗，保证背景对比度 */
  theme?: MascotTheme;
  /** 遵循系统减弱动态偏好，保留状态反馈但移除空间运动 */
  reduceMotion?: boolean;
  /** 读取拖拽速度形成的受力，不触发 React 逐帧重渲染 */
  getDragForce?: () => { x: number; y: number; active: boolean };
  /** 拿到播放句柄以触发动画片段，例如窗口重新聚焦时播放「醒来」 */
  handleRef?: RefObject<MascotHandle | null>;
}

export default function Mascot({
  loading = false,
  status = 'idle',
  theme = 'dark',
  reduceMotion = false,
  getDragForce,
  handleRef,
}: MascotProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  // 句柄本身保持稳定，playClip 在场景建好后填进去，避免父组件拿到半成品
  const handle = useRef<MascotHandle>({
    playClip: () => false,
    clearClip: () => {},
    poke: () => {},
    setDirectorHat: () => {},
  });
  // 把最新 loading 放进 ref，供常驻渲染循环读取（避免重建场景）
  const loadingRef = useRef(loading);
  const statusRef = useRef(status);
  const statusChangedAtRef = useRef(0);
  const themeRef = useRef(theme);
  const reduceMotionRef = useRef(reduceMotion);
  const getDragForceRef = useRef(getDragForce);
  useEffect(() => {
    loadingRef.current = loading;
  }, [loading]);
  useEffect(() => {
    if (statusRef.current !== status) {
      statusRef.current = status;
      statusChangedAtRef.current = performance.now();
    }
  }, [status]);
  useEffect(() => {
    themeRef.current = theme;
  }, [theme]);
  useEffect(() => {
    reduceMotionRef.current = reduceMotion;
  }, [reduceMotion]);
  useEffect(() => {
    getDragForceRef.current = getDragForce;
  }, [getDragForce]);

  useEffect(() => {
    if (!handleRef) return undefined;
    const api = handle.current;
    handleRef.current = api;
    return () => {
      // 只在仍然指向自己设置的对象时才清空，避免覆盖调用方后来的赋值
      if (handleRef.current === api) handleRef.current = null;
    };
  }, [handleRef]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const width = container.clientWidth || 1;
    const height = container.clientHeight || 1;

    /* ── 场景 / 相机 / 渲染器 ── */
    const scene = new Scene();

    const camera = new PerspectiveCamera(35, width / height, 0.1, 100);
    // 为跳跃、表情拉伸和外层绒毛留出运动边距，100px 容器里也不能切掉头顶。
    camera.position.set(0, 0, 5.35);

    const renderer = new WebGLRenderer({ antialias: true, alpha: true });
    renderer.toneMapping = ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.04;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(width, height);
    container.appendChild(renderer.domElement);

    let appliedTheme = themeRef.current;
    const initialPalette = MASCOT_PALETTE[appliedTheme];

    /* ── 灯光：半球光给出柔和的上亮下暗过渡，方向光给出高光 ── */
    const hemiLight = new HemisphereLight(0xffffff, 0x202028, 1.05);
    scene.add(hemiLight);

    const keyLight = new DirectionalLight(0xffffff, 1.4);
    keyLight.position.set(-1.4, 2.2, 2.5);
    scene.add(keyLight);

    // 浅色主题用冷色侧光勾出珍珠烟灰轮廓；暗色主题下强度为 0。
    const rimLight = new DirectionalLight(DEFAULT_RIM_COLOR, initialPalette.rimLightIntensity);
    rimLight.position.set(2.4, 0.8, 3);
    scene.add(rimLight);

    const ambient = new AmbientLight(0xffffff, 0.18);
    scene.add(ambient);

    /* ── 头部组（整体可轻微转动）── */
    const head = new Group();
    scene.add(head);

    // 彩蛋首次触发才创建帽子；帽冠包住绒毛，帽檐向前伸出，由真实深度决定遮挡。
    let directorHat: Group | null = null;
    let hatBodyMaterial: MeshPhysicalMaterial | null = null;
    let hatTrimMaterial: MeshPhysicalMaterial | null = null;
    let hatBadgeTexture: CanvasTexture | null = null;
    const hatMeshes: Mesh[] = [];
    const badgeCanvas = document.createElement('canvas');
    const updateHatPalette = () => {
      if (!directorHat) return;
      const tokens = getComputedStyle(container);
      const bodyColor = tokens.getPropertyValue('--theme-hover').trim();
      const trimColor = tokens.getPropertyValue('--accent-amber').trim();
      hatBodyMaterial?.color.set(bodyColor);
      hatTrimMaterial?.color.set(trimColor);
      const context = badgeCanvas.getContext('2d');
      if (context && hatBadgeTexture) {
        context.clearRect(0, 0, 128, 64);
        context.fillStyle = tokens.getPropertyValue('--theme-surface').trim();
        context.fillRect(0, 0, 128, 64);
        context.strokeStyle = trimColor;
        context.lineWidth = 4;
        context.strokeRect(3, 3, 122, 58);
        context.fillStyle = trimColor;
        context.font = 'bold 34px sans-serif';
        context.textAlign = 'center';
        context.textBaseline = 'middle';
        context.fillText('DIR.', 64, 34);
        hatBadgeTexture.needsUpdate = true;
      }
    };
    const ensureDirectorHat = () => {
      if (directorHat) return directorHat;
      const hat = new Group();
      directorHat = hat;
      head.add(hat);
      hatBodyMaterial = new MeshPhysicalMaterial({ roughness: 0.85, metalness: 0.05 });
      hatTrimMaterial = new MeshPhysicalMaterial({ roughness: 0.55, metalness: 0.25 });
      const addMesh = (geometry: BufferGeometry, material: MeshPhysicalMaterial | MeshBasicMaterial) => {
        const mesh = new Mesh(geometry, material);
        hat.add(mesh);
        hatMeshes.push(mesh);
        return mesh;
      };
      addMesh(new SphereGeometry(1.255, 48, 24, 0, Math.PI * 2, 0, Math.acos(0.58 / 1.255)), hatBodyMaterial);
      const band = addMesh(new CylinderGeometry(1.095, 1.13, 0.12, 48, 1, true), hatBodyMaterial);
      band.position.y = 0.585;
      const piping = addMesh(new TorusGeometry(1.13, 0.015, 6, 64), hatTrimMaterial);
      piping.rotation.x = Math.PI / 2;
      piping.position.y = 0.525;

      const brimShape = new Shape();
      brimShape.moveTo(-1.06, 0.45);
      brimShape.quadraticCurveTo(0, 0.94, 1.06, 0.45);
      brimShape.quadraticCurveTo(1.19, 1.32, 0.58, 1.68);
      brimShape.quadraticCurveTo(0, 1.87, -0.58, 1.68);
      brimShape.quadraticCurveTo(-1.19, 1.32, -1.06, 0.45);
      brimShape.closePath();
      const brim = addMesh(new ExtrudeGeometry(brimShape, {
        depth: 0.035, bevelEnabled: true, bevelSize: 0.018, bevelThickness: 0.012, bevelSegments: 2, steps: 1,
      }), hatBodyMaterial);
      brim.rotation.x = Math.PI / 2;
      brim.position.y = 0.54;

      badgeCanvas.width = 128;
      badgeCanvas.height = 64;
      hatBadgeTexture = new CanvasTexture(badgeCanvas);
      hatBadgeTexture.colorSpace = SRGBColorSpace;
      const badge = addMesh(new PlaneGeometry(0.48, 0.24), new MeshBasicMaterial({ map: hatBadgeTexture }));
      badge.position.set(0, 0.88, 0.935);
      badge.rotation.x = -0.7;
      const button = addMesh(new SphereGeometry(0.05, 12, 8), hatTrimMaterial);
      button.position.y = 1.27;
      updateHatPalette();
      return hat;
    };
    let staticDirty = true;
    const markStaticDirty = () => {
      staticDirty = true;
    };
    const mascotApi = handle.current;
    mascotApi.setDirectorHat = (visible) => {
      if (!visible && !directorHat) return;
      const hat = directorHat ?? ensureDirectorHat();
      markStaticDirty();
      gsap.killTweensOf([hat.position, hat.rotation]);
      if (visible) {
        hat.visible = true;
        hat.position.y = reduceMotionRef.current ? 0 : 0.95;
        hat.rotation.z = reduceMotionRef.current ? -0.06 : -0.24;
        gsap.to(hat.position, { y: 0, duration: reduceMotionRef.current ? 0 : 0.65, ease: 'back.out(1.2)' });
        gsap.to(hat.rotation, { z: -0.06, duration: reduceMotionRef.current ? 0 : 0.65, ease: 'power3.out' });
      } else {
        gsap.to(hat.position, {
          y: 0.35, duration: reduceMotionRef.current ? 0 : 0.18, ease: 'power2.out',
          onComplete: () => { hat.visible = false; },
        });
      }
    };

    /* ── 球体内核：负责实体明暗、射线命中和加载形态 ── */
    const sphereMat = new MeshPhysicalMaterial({
      color: initialPalette.body,
      roughness: initialPalette.roughness,
      metalness: initialPalette.metalness,
      clearcoat: initialPalette.clearcoat,
      clearcoatRoughness: initialPalette.clearcoatRoughness,
      specularIntensity: 0.62,
      emissive: new Color(initialPalette.emissive),
      emissiveIntensity: 0, // 悬浮时提升
      // 不透明且写深度：生成态不再淡出球体，这样绕到球背面的彩带才会被正确遮挡。
      // 之前为了做粒子云过渡设的 transparent + depthWrite:false 会让彩带整个画在球前面。
      transparent: false,
      depthWrite: true,
    });
    const sphere = new Mesh(
      new SphereGeometry(SPHERE_RADIUS, 64, 64),
      sphereMat,
    );
    sphere.renderOrder = 1;
    head.add(sphere);

    /* ── 短绒：参考 shells 技术，按容器尺寸自适应壳层数，降低 100px 挂件填充开销 ── */
    const furNoise = createFurNoiseTexture();
    const furGeometry = new SphereGeometry(SPHERE_RADIUS, 36, 24);
    const furUniforms = {
      uFurNoise: { value: furNoise },
      uFurColor: { value: new Color(initialPalette.body) },
      uGlowColor: { value: new Color(initialPalette.emissive) },
      uRimColor: { value: new Color(DEFAULT_RIM_COLOR) },
      uRimStrength: { value: initialPalette.furRimStrength },
      uFurLength: { value: FUR_LENGTH },
      uDragForce: { value: new Vector2(0, 0) },
      uTime: { value: 0 },
      uMotionScale: { value: 1 },
      uNoiseScale: { value: FUR_NOISE_SCALE },
      uSmoothness: { value: 0.96 },
      uOpacity: { value: 1 },
      uGlow: { value: 0 },
    };
    const furMat = new ShaderMaterial({
      uniforms: furUniforms,
      vertexShader: FUR_VERTEX_SHADER,
      fragmentShader: FUR_FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
    });
    const fur = new InstancedMesh(furGeometry, furMat, FUR_SHELL_COUNT_LARGE);
    const furMatrix = new Matrix4();
    let appliedFurShellCount = 0;
    const applyFurShellDensity = (w: number, h: number) => {
      const targetCount = Math.max(w, h) <= FUR_COMPACT_MAX_PX
        ? FUR_SHELL_COUNT_COMPACT
        : FUR_SHELL_COUNT_LARGE;
      if (targetCount === appliedFurShellCount) return;
      appliedFurShellCount = targetCount;
      fur.count = targetCount;
      for (let index = 0; index < targetCount; index += 1) {
        const layer = (index + 1) / targetCount;
        const scale = 1 + FUR_LENGTH * layer;
        furMatrix.makeScale(scale, scale, scale);
        fur.setMatrixAt(index, furMatrix);
      }
      fur.instanceMatrix.needsUpdate = true;
      fur.computeBoundingSphere();
    };
    applyFurShellDensity(width, height);
    fur.renderOrder = 2;
    head.add(fur);

    // 绒毛不写深度，背面彩带原先会从内核与毛尖之间透出来。
    // 在绒毛绘制之后补后半球深度，将交接处推到毛尖附近；前方彩带和眼睛不受影响。
    const ribbonOcclusionMat = new MeshBasicMaterial({
      colorWrite: false,
      depthWrite: true,
      transparent: true,
      side: BackSide,
    });
    const ribbonOccluder = new Mesh(sphere.geometry, ribbonOcclusionMat);
    ribbonOccluder.scale.setScalar(1 + FUR_LENGTH * 0.85);
    ribbonOccluder.renderOrder = 2.5;
    ribbonOccluder.visible = false;
    head.add(ribbonOccluder);

    const shadowGeo = new PlaneGeometry(1.75, 0.42);
    const shadowUniforms = {
      uColor: { value: new Color(initialPalette.shadow) },
      uOpacity: { value: initialPalette.shadowOpacity },
    };
    const shadowMat = new ShaderMaterial({
      uniforms: shadowUniforms,
      vertexShader: SOFT_RADIAL_VERTEX_SHADER,
      fragmentShader: SHADOW_FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
    });
    const groundShadow = new Mesh(shadowGeo, shadowMat);
    groundShadow.position.set(0, -1.12, -0.35);
    groundShadow.renderOrder = -1;
    scene.add(groundShadow);

    /* ── 眼睛组：绕球心转动 → 眼睛在球面上滑动 = 看向鼠标 ── */
    const eyeGroup = new Group();
    head.add(eyeGroup);

    // 情绪腮红：柔和径向晕染，仅在开心、兴奋、提醒或轻抚悬浮时浮现。
    const blushGeo = new PlaneGeometry(0.32, 0.2);
    const blushUniforms = {
      uColor: { value: new Color(initialPalette.blush) },
      uOpacity: { value: 0 },
    };
    const blushMat = new ShaderMaterial({
      uniforms: blushUniforms,
      vertexShader: SOFT_RADIAL_VERTEX_SHADER,
      fragmentShader: BLUSH_FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
    });
    for (const sign of [-1, 1]) {
      const cheek = new Mesh(blushGeo, blushMat);
      cheek.position.set(sign * 0.34, EYE_BASE_Y - 0.19, SPHERE_RADIUS * 1.008);
      cheek.rotation.y = sign * 0.32;
      cheek.renderOrder = 3.5;
      eyeGroup.add(cheek);
    }

    // 眼睛是 SDF 平面：形状由 uniform 决定，因此每只眼要独立一份材质，
    // 才能做出 < ○ > 这种左右不同形的表情。两眼共用同一个 Color 实例，
    // 主题切换时改一次就够。
    const eyeColor = new Color(initialPalette.eyes);
    const eyeGeo = new PlaneGeometry(EYE_PLANE_WIDTH, EYE_PLANE_HEIGHT);
    const eyeUniformsList: EyeUniforms[] = [];
    const eyeMaterials: ShaderMaterial[] = [];
    const eyes: Mesh[] = [];
    for (const sign of [-1, 1]) {
      const uniforms = createEyeUniforms(eyeColor);
      const eyeMat = new ShaderMaterial({
        uniforms,
        vertexShader: EYE_VERTEX_SHADER,
        fragmentShader: EYE_FRAGMENT_SHADER,
        transparent: true,
        depthWrite: false,
      });
      const eye = new Mesh(eyeGeo, eyeMat);
      const baseEyeX = sign * EYE_BASE_X;
      eye.position.set(
        baseEyeX,
        EYE_BASE_Y,
        Math.sqrt(SPHERE_RADIUS * SPHERE_RADIUS - baseEyeX * baseEyeX) + EYE_SURFACE_LIFT,
      );
      eye.rotation.y = Math.asin(baseEyeX / SPHERE_RADIUS) * 0.92;
      eye.renderOrder = 4;
      eyeGroup.add(eye);
      eyes.push(eye);
      eyeUniformsList.push(uniforms);
      eyeMaterials.push(eyeMat);
    }

    /* ── 鼠标 / 悬浮状态 ──
     * 默认监听整个窗口跟随光标；思考态在光标静止后切换为自主微扫视。
     * look 为相对吉祥物中心的方向 [-1,1]，以角色尺寸为参考归一化。 */
    const look = new Vector2(0, 0); // 全局视线方向（目标）
    const localPointer = new Vector2(0, 0); // 画布内 NDC，仅用于悬浮检测
    // 自主张望：思考态与待机态共用一套落点调度，只是落点集合与节奏不同
    const wanderLookTarget = new Vector2(0, 0);
    let hovering = false;
    let lastPointerMoveAt = 0;
    let nextWanderAt = 0;
    let wanderIndex = -1;
    let wanderEngaged = false;
    let previousVisualStatus = statusRef.current;

    const raycaster = new Raycaster();
    const finePointerQuery = window.matchMedia('(hover: hover) and (pointer: fine)');

    const handlePointerMove = (e: PointerEvent) => {
      if (!finePointerQuery.matches || reduceMotionRef.current) {
        look.set(0, 0);
        hovering = false;
        return;
      }

      lastPointerMoveAt = performance.now();
      const rect = renderer.domElement.getBoundingClientRect();

      // 先做矩形命中，只有进入 100px 画布后才执行 Three.js 射线检测。
      const insideCanvas = e.clientX >= rect.left
        && e.clientX <= rect.right
        && e.clientY >= rect.top
        && e.clientY <= rect.bottom;
      if (insideCanvas) {
        localPointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
        localPointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
        raycaster.setFromCamera(localPointer, camera);
        hovering = raycaster.intersectObject(sphere, false).length > 0;
      } else {
        hovering = false;
      }

      // 全局视线：相对吉祥物中心的方向，归一化并夹紧
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const gaze = getPointerGaze(e.clientX - cx, cy - e.clientY, Math.min(rect.width, rect.height));
      look.set(gaze.x, gaze.y);
    };
    const handleWindowLeave = () => {
      look.set(0, 0); // 光标离开窗口 → 视线回正
      hovering = false;
    };
    window.addEventListener('pointermove', handlePointerMove);
    document.addEventListener('pointerleave', handleWindowLeave);
    window.addEventListener('blur', handleWindowLeave);

    /* ── 表情：片段给出目标，弹簧负责过去 ──
     * 目标向量每帧由片段采样，当前向量由弹簧逐分量追赶。
     * 眼型分量用偏硬的弹簧（跟手、不抖），身体分量用偏软的（保留回弹）。 */
    const clipState = createClipState();
    const expressionTarget = createExpressionVector();
    const expressionCurrent = createExpressionVector();
    flattenExpression(expressionCurrent, EXPRESSIONS.neutral);
    const expressionSprings: SpringState[] = Array.from(
      { length: EXPRESSION_LENGTH },
      (_, index) => createSpringState(expressionCurrent[index]),
    );
    const springConfigFor = (index: number) => (
      index < EYE_STRIDE * 2 ? SPRING_PRESETS.eye : SPRING_PRESETS.body
    );
    // 复用的读取缓冲，避免每帧给两个眼睛各分配一个对象
    const scratchEye: EyeExpression = {
      open: 1, curve: 0, slant: 0, width: 1, height: 1, rotationZ: 0, offsetX: 0, offsetY: 0,
    };
    const scratchBody: BodyPose = { squashY: 1, lift: 0, tilt: 0 };
    const performancePose: MascotPerformancePose = {
      x: 0, lift: 0, squashY: 1, tilt: 0, yaw: 0, pitch: 0, eyeOpen: 1,
    };
    const performanceKeys = ['x', 'lift', 'squashY', 'tilt', 'yaw', 'pitch'] as const;
    const performanceSprings = {
      x: createSpringState(), lift: createSpringState(), squashY: createSpringState(1),
      tilt: createSpringState(), yaw: createSpringState(), pitch: createSpringState(),
    };
    const gazeSprings = { x: createSpringState(), y: createSpringState() };
    const headSprings = { yaw: createSpringState(), pitch: createSpringState(), roll: createSpringState() };
    const pokeSquashSpring = createSpringState(0);
    const pokeTiltSpring = createSpringState(0);
    let expressionAnimating = false;
    let gazeAnimating = false;
    let pokeAnimating = false;
    let pokeDirection = 1;
    const triggerPoke = () => {
      if (reduceMotionRef.current) return;
      pokeSquashSpring.velocity -= 2.35;
      pokeDirection = -pokeDirection;
      pokeTiltSpring.velocity += pokeDirection * 1.35;
      pokeAnimating = true;
      lastPointerMoveAt = performance.now();
    };
    const handleCanvasClick = (e: MouseEvent) => {
      if (reduceMotionRef.current) return;
      const rect = renderer.domElement.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      localPointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      localPointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(localPointer, camera);
      if (raycaster.intersectObject(sphere, false).length > 0) {
        triggerPoke();
      }
    };
    renderer.domElement.addEventListener('click', handleCanvasClick);
    // 把命令对象捕获进局部变量，避免 cleanup 中直接读 handle.current 触发 eslint 警告
    const api = handle.current;
    api.playClip = (id, options) => {
      if (options?.force) {
        startClip(clipState, id);
        markStaticDirty();
        return true;
      }
      const played = requestClip(clipState, id);
      if (played) markStaticDirty();
      return played;
    };
    api.clearClip = () => {
      stopClip(clipState);
      markStaticDirty();
    };
    api.poke = triggerPoke;

    /* ── 眨眼调度 ── */
    let blink = 1; // 1 = 睁开, 0 = 闭合
    let nextBlinkAt = BLINK_MIN;
    let blinkStart = -1;
    let blinkEye = -1; // -1 = 双眼，0/1 = 只眨这一只（眨单眼）
    let pendingBlinks = 0; // 待补的连眨次数
    let blinkIsFollowUp = false;

    const startBlink = (now: number) => {
      blinkStart = now;
      // 连眨的第二下必须双眼，单眨眼连着来会显得抽搐
      blinkEye = !blinkIsFollowUp && Math.random() < WINK_CHANCE
        ? (Math.random() < 0.5 ? 0 : 1)
        : -1;
    };

    const scheduleBlink = (now: number) => {
      if (pendingBlinks > 0) {
        pendingBlinks -= 1;
        blinkIsFollowUp = true;
        nextBlinkAt = now + DOUBLE_BLINK_GAP;
        return;
      }
      blinkIsFollowUp = false;
      pendingBlinks = Math.random() < DOUBLE_BLINK_CHANCE ? 1 : 0;
      nextBlinkAt = now + BLINK_MIN + Math.random() * (BLINK_MAX - BLINK_MIN);
    };

    /* ── 歪头与状态转场反应 ── */
    let idleTiltTarget = 0;
    let idleTiltUntil = 0;
    let nextIdleTiltAt = MathUtils.randFloat(IDLE_TILT_MIN_INTERVAL, IDLE_TILT_MAX_INTERVAL);
    let reactionKind: MascotReactionKind | null = null;
    let reactionStart = 0;

    /* ── LOADING 形态状态 ── */
    let orbitRibbons: OrbitRibbons | null = null;
    let creatingRibbons = false;
    const loadObj = { val: 0 }; // 0 = 圆球, 1 = 彩带环绕，gsap 驱动缓动过渡
    let loadTween: gsap.core.Tween | null = null;
    let prevLoadTarget = 0;
    let hoverScale = 1;
    let hoverLift = 0;
    let prevHeadX = 0;
    let prevHeadY = 0;
    let prevHeadYaw = 0;
    const inertialForce = new Vector2(0, 0);
    // 头部偏航的「跟随鼠标」分量：过渡自转在 loadAmount 算出后再叠加，避免被自身 lerp 吃掉
    const targetEmissiveColor = new Color(initialPalette.emissive);
    const targetRimColor = new Color(DEFAULT_RIM_COLOR);
    const dragForce = new Vector2(0, 0);
    const dragForceVelocity = new Vector2(0, 0);

    /* ── 渲染循环（限帧 + 后台暂停，同 NebulaBackground）── */
    let raf = 0;
    let lastTime = performance.now();
    let lastRenderedAt = lastTime;
    let t = 0;
    let prevMotionEnabled = !reduceMotionRef.current;

    const render = (now: number) => {
      raf = requestAnimationFrame(render);
      // React Flow 交互期间冻结装饰性 WebGL，优先保证节点拖拽与画布缩放帧率。
      if (document.hidden || document.documentElement.classList.contains('canvas-interacting')) {
        lastRenderedAt = now;
        lastTime = now;
        return;
      }
      const motionEnabled = !reduceMotionRef.current;
      const visualStatus = statusRef.current;
      const nextThemeCheck = themeRef.current;
      if (motionEnabled !== prevMotionEnabled) {
        prevMotionEnabled = motionEnabled;
        staticDirty = true;
      }
      const hasFiniteClip = clipState.clipId !== null && Number.isFinite(MASCOT_CLIPS[clipState.clipId].duration);
      if (!motionEnabled) {
        const needsStaticRender = staticDirty
          || visualStatus !== previousVisualStatus
          || nextThemeCheck !== appliedTheme
          || hasFiniteClip
          || loadObj.val > 0.002;
        if (!needsStaticRender) {
          lastRenderedAt = now;
          lastTime = now;
          return;
        }
      }
      const isHovering = motionEnabled && finePointerQuery.matches && hovering;
      const reportedDragForce = getDragForceRef.current?.();
      const dragMotionActive = motionEnabled && Boolean(
        reportedDragForce?.active
        || dragForce.lengthSq() > FUR_DRAG_REST_THRESHOLD * FUR_DRAG_REST_THRESHOLD
        || dragForceVelocity.lengthSq() > FUR_DRAG_REST_THRESHOLD * FUR_DRAG_REST_THRESHOLD,
      );
      const isActive = motionEnabled && (
        loadingRef.current
        || isHovering
        || dragMotionActive
        || pokeAnimating
        || blinkStart >= 0
        || expressionAnimating
        || gazeAnimating
        || (clipState.clipId !== null && Number.isFinite(MASCOT_CLIPS[clipState.clipId].duration))
        // 蹦跳/摇头比状态转场的 320ms 活跃窗口更长，不补这条后半段会掉回 30fps
        || reactionKind !== null
        || loadObj.val > 0.002
        || now - lastPointerMoveAt < POINTER_ACTIVITY_MS
        || now - statusChangedAtRef.current < STATUS_TRANSITION_ACTIVE_MS
      );
      const frameInterval = 1000 / (isActive ? ACTIVE_FPS : IDLE_FPS);
      const elapsed = now - lastTime;
      if (elapsed < frameInterval) return;
      lastTime = now - (elapsed % frameInterval);
      // 限帧余数只用于调度，不能重复计入积分；片段、眨眼、反应共用实际渲染时钟。
      const deltaSeconds = Math.min((now - lastRenderedAt) / 1000, 1 / 15);
      lastRenderedAt = now;
      t += deltaSeconds;
      // 片段进度要在视线逻辑之前推进：睡眠这类片段需要立刻锁住视线，不能晚一帧
      advanceClip(clipState, deltaSeconds);
      if (!motionEnabled) {
        dragForce.set(0, 0);
        dragForceVelocity.set(0, 0);
        inertialForce.set(0, 0);
        resetSpring(pokeSquashSpring, 0);
        resetSpring(pokeTiltSpring, 0);
        pokeAnimating = false;
        // 减弱动态中途开启时，正在进行的蹦跳/摇头要立即收掉，否则位移和旋转会卡住不回正
        reactionKind = null;
      } else {
        const pokeSquashRest = stepSpring(pokeSquashSpring, 0, POKE_SPRING, deltaSeconds);
        const pokeTiltRest = stepSpring(pokeTiltSpring, 0, POKE_SPRING, deltaSeconds);
        pokeAnimating = !(pokeSquashRest && pokeTiltRest);

        const targetX = (reportedDragForce?.active ? reportedDragForce.x : 0) + inertialForce.x;
        const targetY = (reportedDragForce?.active ? reportedDragForce.y : 0) + inertialForce.y;
        dragForceVelocity.x += (
          (targetX - dragForce.x) * FUR_DRAG_SPRING
          - dragForceVelocity.x * FUR_DRAG_DAMPING
        ) * deltaSeconds;
        dragForceVelocity.y += (
          (targetY - dragForce.y) * FUR_DRAG_SPRING
          - dragForceVelocity.y * FUR_DRAG_DAMPING
        ) * deltaSeconds;
        dragForce.x += dragForceVelocity.x * deltaSeconds;
        dragForce.y += dragForceVelocity.y * deltaSeconds;

        if (!reportedDragForce?.active
          && inertialForce.lengthSq() <= FUR_DRAG_REST_THRESHOLD * FUR_DRAG_REST_THRESHOLD
          && dragForce.lengthSq() <= FUR_DRAG_REST_THRESHOLD * FUR_DRAG_REST_THRESHOLD
          && dragForceVelocity.lengthSq()
            <= FUR_DRAG_REST_THRESHOLD * FUR_DRAG_REST_THRESHOLD) {
          dragForce.set(0, 0);
          dragForceVelocity.set(0, 0);
        }
      }
      furUniforms.uDragForce.value.copy(dragForce);
      furUniforms.uTime.value = t;
      furUniforms.uMotionScale.value = motionEnabled ? 1 : 0;

      if (visualStatus !== previousVisualStatus) {
        wanderLookTarget.set(0, 0);
        wanderIndex = -1;
        nextWanderAt = t;
        reactionKind = null;
        // 光靠眼型和颜色读不出成败，给一次一次性的肢体反应。
        if (motionEnabled && visualStatus === 'success') {
          reactionKind = 'hop';
          reactionStart = t;
        } else if (motionEnabled && visualStatus === 'error') {
          reactionKind = 'shake';
          reactionStart = t;
        }
        previousVisualStatus = visualStatus;
      }

      // 思考态与待机态都会在光标静止后自主张望，待机态等得更久、看得更远、节奏更慢。
      const isThinking = visualStatus === 'thinking';
      // 睡眠 / 打盹 / 放松期间角色不关注外界：视线回正，既不跟随鼠标也不自主张望；
      // 反应类片段仍可跟随活跃光标，但暂停随机张望，避免斜着眼朝墙角生气或惊讶。
      const gazeLocked = isGazeLocked(clipState);
      const canWander = motionEnabled && (visualStatus === 'idle' || isThinking) && clipState.clipId === null;
      const wanderDelay = isThinking ? THINKING_POINTER_PRIORITY_MS : IDLE_GAZE_DELAY_MS;
      const wanderActive = canWander && now - lastPointerMoveAt >= wanderDelay;
      if (wanderActive && !wanderEngaged) nextWanderAt = t; // 刚接管视线就换个新落点
      wanderEngaged = wanderActive;
      if (wanderActive) {
        const gazePoints = isThinking ? THINKING_GAZE_POINTS : IDLE_GAZE_POINTS;
        if (t >= nextWanderAt) {
          wanderIndex = pickNextGazeIndex(wanderIndex, gazePoints.length, Math.random());
          const [gazeX, gazeY] = gazePoints[wanderIndex];
          wanderLookTarget.set(gazeX, gazeY);
          nextWanderAt = t + (isThinking
            ? MathUtils.randFloat(THINKING_GAZE_MIN_INTERVAL, THINKING_GAZE_MAX_INTERVAL)
            : MathUtils.randFloat(IDLE_GAZE_MIN_INTERVAL, IDLE_GAZE_MAX_INTERVAL));
        }
      }

      const reactionPose = reactionKind
        ? getReactionPose(reactionKind, (t - reactionStart) / REACTION_DURATIONS[reactionKind])
        : null;
      if (reactionKind && t - reactionStart >= REACTION_DURATIONS[reactionKind]) reactionKind = null;

      const nextTheme = themeRef.current;
      if (nextTheme !== appliedTheme) {
        appliedTheme = nextTheme;
        updateHatPalette();
        const palette = MASCOT_PALETTE[appliedTheme];
        sphereMat.color.setHex(palette.body);
        sphereMat.emissive.setHex(palette.emissive);
        sphereMat.roughness = palette.roughness;
        sphereMat.metalness = palette.metalness;
        sphereMat.clearcoat = palette.clearcoat;
        sphereMat.clearcoatRoughness = palette.clearcoatRoughness;
        sphereMat.needsUpdate = true;
        furUniforms.uFurColor.value.setHex(palette.body);
        furUniforms.uRimStrength.value = palette.furRimStrength;
        eyeColor.setHex(palette.eyes); // 两只眼共用这一个 Color 实例
        blushUniforms.uColor.value.setHex(palette.blush);
        shadowUniforms.uColor.value.setHex(palette.shadow);
        // 每帧会在主题基准上叠加离地高度带来的阴影淡化。
        shadowUniforms.uOpacity.value = palette.shadowOpacity;
        rimLight.intensity = palette.rimLightIntensity;
      }

      // 鼠标刚移动时仍优先跟随用户，静止够久才交给自主张望。
      const allowGaze = (visualStatus === 'idle' || isThinking) && !gazeLocked;
      const gazeTarget = wanderActive ? wanderLookTarget : look;
      const px = motionEnabled && allowGaze ? gazeTarget.x : 0;
      const py = motionEnabled && allowGaze ? gazeTarget.y : 0;
      // 头部跟随也要一起停，否则头转了眼睛不转，看着很别扭
      const headPx = px * (isThinking ? 0.6 : 1);
      const headPy = py * (isThinking ? 0.6 : 1);

      if (motionEnabled) {
        // 眼睛先锁定落点，身体随后跟上；直接追赶同一目标，避免两次滤波拖慢扫视。
        const gazeXRest = stepSpring(gazeSprings.x, px, GAZE_SPRING, deltaSeconds);
        const gazeYRest = stepSpring(gazeSprings.y, py, GAZE_SPRING, deltaSeconds);
        const yawRest = stepSpring(headSprings.yaw, headPx * HEAD_MAX_ANGLE, SPRING_PRESETS.head, deltaSeconds);
        const pitchRest = stepSpring(headSprings.pitch, -headPy * HEAD_MAX_ANGLE, SPRING_PRESETS.head, deltaSeconds);
        gazeAnimating = !(gazeXRest && gazeYRest && yawRest && pitchRest);
      } else {
        for (const spring of [...Object.values(gazeSprings), ...Object.values(headSprings)]) resetSpring(spring, 0);
        gazeAnimating = false;
      }
      eyeGroup.rotation.set(-gazeSprings.y.value * EYE_MAX_ANGLE, gazeSprings.x.value * EYE_MAX_ANGLE, 0);

      // 歪头：待机时每隔几秒歪一下再回正。
      // 思考态的歪头交给 thinking 表情自带的 tilt，避免两处叠加把头歪过头。
      let headRollTarget = 0;
      if (motionEnabled && visualStatus === 'idle' && clipState.clipId === null) {
        if (t >= nextIdleTiltAt) {
          idleTiltTarget = (Math.random() < 0.5 ? -1 : 1)
            * MathUtils.randFloat(IDLE_TILT_ANGLE * 0.5, IDLE_TILT_ANGLE);
          idleTiltUntil = t + IDLE_TILT_HOLD;
          nextIdleTiltAt = idleTiltUntil
            + MathUtils.randFloat(IDLE_TILT_MIN_INTERVAL, IDLE_TILT_MAX_INTERVAL);
        }
        headRollTarget = (t < idleTiltUntil ? idleTiltTarget : 0) - px * 0.09;
      }
      if (motionEnabled) stepSpring(headSprings.roll, headRollTarget, SPRING_PRESETS.head, deltaSeconds);
      // head.rotation.z 与 head.position.y 在表情求出之后统一赋值，
      // 因为要把表情自带的 tilt / lift 叠上去 —— 见下方「写入身体姿态」。

      // 状态表情期间暂停随机眨眼，避免与眼神姿态互相覆盖。
      // 片段播放期间同样不眨：睡眠本来就是闭眼，反应片段又太短，插一次眨眼反而乱。
      const canBlink = motionEnabled && (visualStatus === 'idle' || isThinking) && clipState.clipId === null;
      if (!canBlink) {
        blink = 1;
        blinkStart = -1;
        nextBlinkAt = t + BLINK_MIN;
      } else if (blinkStart < 0 && t >= nextBlinkAt) {
        startBlink(t);
      }
      if (canBlink && blinkStart >= 0) {
        blink = getBlinkOpenness(t - blinkStart);
        if (t - blinkStart >= BLINK_DURATION) {
          blink = 1;
          blinkStart = -1;
          scheduleBlink(t);
        }
      }
      // 表情负责眼型，眨眼在插值完成后独立合成，确保眼睑真的闭合。
      sampleClipVector(clipState, STATUS_EXPRESSIONS[visualStatus], expressionTarget);
      if (motionEnabled && visualStatus === 'idle' && clipState.clipId === null) {
        // 打量时两眼稍有先后和大小差异，与侧倾使用同一个注视方向。
        expressionTarget[0] *= 1 + px * 0.14;
        expressionTarget[EYE_STRIDE] *= 1 - px * 0.14;
      }
      expressionAnimating = false;
      for (let index = 0; index < EXPRESSION_LENGTH; index += 1) {
        const target = expressionTarget[index];
        if (motionEnabled) {
          const atRest = stepSpring(expressionSprings[index], target, springConfigFor(index), deltaSeconds);
          if (!atRest) expressionAnimating = true;
        } else {
          // 减弱动态：不做过渡，但表情本身要立刻呈现，状态反馈不能丢
          resetSpring(expressionSprings[index], target);
        }
        expressionCurrent[index] = expressionSprings[index].value;
      }
      samplePerformancePose(visualStatus, clipState.clipId, clipState.elapsed, t, performancePose);
      for (const key of performanceKeys) {
        if (motionEnabled) {
          stepSpring(performanceSprings[key], performancePose[key], PERFORMANCE_SPRING, deltaSeconds);
        } else {
          resetSpring(performanceSprings[key], key === 'squashY' ? 1 : 0);
        }
      }
      for (let index = 0; index < eyes.length; index += 1) {
        const eye = eyes[index];
        const sign = index === 0 ? -1 : 1;
        readEyeExpression(expressionCurrent, index, scratchEye);
        const eyeBlink = blinkEye < 0 || blinkEye === index ? blink : 1;
        scratchEye.open *= eyeBlink * (motionEnabled ? performancePose.eyeOpen : 1);
        applyEyeShape(eyeUniformsList[index], scratchEye);
        const eyeX = sign * EYE_BASE_X + scratchEye.offsetX;
        eye.position.set(
          eyeX,
          EYE_BASE_Y + scratchEye.offsetY,
          Math.sqrt(Math.max(SPHERE_RADIUS * SPHERE_RADIUS - eyeX * eyeX, 0.25)) + EYE_SURFACE_LIFT,
        );
        eye.rotation.y = Math.asin(MathUtils.clamp(eyeX / SPHERE_RADIUS, -0.5, 0.5)) * 0.92;
        eye.rotation.z = scratchEye.rotationZ;
      }
      readBodyPose(expressionCurrent, scratchBody);

      const pokeTilt = motionEnabled ? MathUtils.clamp(pokeTiltSpring.value, -0.18, 0.18) : 0;
      const pokeSquashOffset = motionEnabled ? MathUtils.clamp(pokeSquashSpring.value, -0.18, 0.14) : 0;
      const pokeAnchorLift = Math.min(pokeSquashOffset, 0) * 0.55;

      // 写入身体姿态：表情自带的侧倾与起伏，叠在待机歪头、呼吸、轻抚抬升和状态反应之上
      head.rotation.z = motionEnabled
        ? headSprings.roll.value + scratchBody.tilt + performanceSprings.tilt.value + pokeTilt
        : 0;
      head.rotation.x = headSprings.pitch.value + performanceSprings.pitch.value;
      head.position.x = performanceSprings.x.value;
      head.position.y = motionEnabled
        ? performanceSprings.lift.value + (reactionPose?.lift ?? 0) + scratchBody.lift + hoverLift + pokeAnchorLift
        : 0;

      // 状态色与反应片段色只进入低强度自发光和侧缘光，悬浮反馈仍保持更高优先级。
      const activePalette = MASCOT_PALETTE[appliedTheme];
      const wantLoad = loadingRef.current;
      const hasStatusColor = visualStatus !== 'idle';
      const clipAccent = !hasStatusColor && clipState.clipId ? CLIP_ACCENTS[clipState.clipId] : undefined;
      const accentHex = hasStatusColor
        ? STATUS_COLORS[visualStatus]
        : clipAccent ? clipAccent.color : activePalette.emissive;
      const rimHex = hasStatusColor
        ? STATUS_COLORS[visualStatus]
        : clipAccent ? clipAccent.color : DEFAULT_RIM_COLOR;
      targetEmissiveColor.setHex(accentHex);
      targetRimColor.setHex(rimHex);
      const colorStep = motionEnabled ? 1 - Math.exp(-COLOR_APPROACH_RATE * deltaSeconds) : 1;
      sphereMat.emissive.lerp(targetEmissiveColor, colorStep);
      rimLight.color.lerp(targetRimColor, colorStep);
      furUniforms.uRimColor.value.copy(rimLight.color);
      const targetEmissive = isHovering
        ? activePalette.hoverEmissiveIntensity
        : hasStatusColor
          ? activePalette.statusEmissiveIntensity
          : clipAccent ? activePalette.statusEmissiveIntensity * clipAccent.emissiveScale : 0;
      sphereMat.emissiveIntensity = motionEnabled
        ? exponentialApproach(sphereMat.emissiveIntensity, targetEmissive, LIGHT_APPROACH_RATE, deltaSeconds)
        : targetEmissive;
      furUniforms.uGlowColor.value.copy(sphereMat.emissive);
      furUniforms.uGlow.value = sphereMat.emissiveIntensity;
      const rimBoost = hasStatusColor
        ? activePalette.statusRimBoost
        : clipAccent ? clipAccent.rimBoost : 0;
      const targetFurRim = Math.max(
        activePalette.furRimStrength + rimBoost * 0.5 + (isHovering ? 0.1 : 0),
        0.08,
      );
      furUniforms.uRimStrength.value = motionEnabled
        ? exponentialApproach(furUniforms.uRimStrength.value, targetFurRim, LIGHT_APPROACH_RATE, deltaSeconds)
        : targetFurRim;
      const targetBlush = visualStatus === 'success' || clipState.clipId === 'excited'
        ? 0.46
        : clipState.clipId === 'remind' || clipState.clipId === 'wake'
          ? 0.28
          : isHovering && visualStatus !== 'error' && clipState.clipId !== 'angry'
            ? 0.24
            : 0;
      blushUniforms.uOpacity.value = motionEnabled
        ? exponentialApproach(blushUniforms.uOpacity.value, targetBlush, BLUSH_APPROACH_RATE, deltaSeconds)
        : targetBlush;
      const targetRimIntensity = Math.max(activePalette.rimLightIntensity + rimBoost, 0.12);
      rimLight.intensity = motionEnabled
        ? exponentialApproach(rimLight.intensity, targetRimIntensity, LIGHT_APPROACH_RATE, deltaSeconds)
        : targetRimIntensity;
      const targetKeyIntensity = isHovering ? activePalette.hoverKeyLightIntensity : 1.4;
      keyLight.intensity = motionEnabled
        ? exponentialApproach(keyLight.intensity, targetKeyIntensity, LIGHT_APPROACH_RATE, deltaSeconds)
        : targetKeyIntensity;
      hoverScale = motionEnabled
        ? exponentialApproach(hoverScale, isHovering ? 1.04 : 1, FOLLOW_RATE, deltaSeconds)
        : 1;
      hoverLift = motionEnabled
        ? exponentialApproach(hoverLift, isHovering ? 0.032 : 0, FOLLOW_RATE, deltaSeconds)
        : 0;

      /* ── LOADING 形态：彩带环绕，球体与绒毛保持原样 ── */
      if (wantLoad && !orbitRibbons && !creatingRibbons) {
        creatingRibbons = true;
        orbitRibbons = createOrbitRibbons();
        orbitRibbons.group.visible = false;
        // 挂在场景上而不是头部：头部会随呼吸起伏、随反应位移缩放，
        // 彩带应该稳定地绕着球心转，不该跟着一起晃
        scene.add(orbitRibbons.group);
        creatingRibbons = false;
      }
      // gsap 驱动彩带强度：0 = 收起，1 = 完全展开
      if (!motionEnabled && loadObj.val !== 0) {
        loadTween?.kill();
        loadObj.val = 0;
        prevLoadTarget = 0;
      }
      const loadTarget = motionEnabled && wantLoad && orbitRibbons ? 1 : 0;
      if (loadTarget !== prevLoadTarget) {
        prevLoadTarget = loadTarget;
        loadTween?.kill();
        loadTween = gsap.to(loadObj, {
          val: loadTarget,
          duration: loadTarget ? 0.45 : 0.6,
          ease: loadTarget ? 'power2.out' : 'power2.inOut',
        });
      }
      const ribbonIntensity = loadObj.val;

      // 头部：跟随偏航 + 摇头。生成时球体不再自转，让彩带成为唯一的运动焦点
      head.rotation.y = headSprings.yaw.value + performanceSprings.yaw.value + (reactionPose?.yaw ?? 0);
      // 把自身位移动量与摇头角速度耦合进绒毛惯性受力，留出微小死区以免待机呼吸拉高空闲帧率
      if (motionEnabled && deltaSeconds > 0.001) {
        const invDt = 1 / deltaSeconds;
        const deadzone = (v: number, threshold: number) => (
          Math.abs(v) <= threshold ? 0 : v - Math.sign(v) * threshold
        );
        const velX = deadzone(MathUtils.clamp((head.position.x - prevHeadX) * invDt, -3.5, 3.5), 0.12);
        const velY = deadzone(MathUtils.clamp((head.position.y - prevHeadY) * invDt, -3.5, 3.5), 0.12);
        const velYaw = deadzone(MathUtils.clamp((head.rotation.y - prevHeadYaw) * invDt, -4.5, 4.5), 0.18);
        inertialForce.set(
          MathUtils.clamp(velX * 0.45 + velYaw * 0.36, -0.9, 0.9),
          MathUtils.clamp(velY * 0.52, -0.9, 0.9),
        );
      } else {
        inertialForce.set(0, 0);
      }
      prevHeadX = head.position.x;
      prevHeadY = head.position.y;
      prevHeadYaw = head.rotation.y;

      // 四层挤压叠乘：呼吸、状态反应（蹦跳落地）、表情自带的胖瘦、戳一戳果冻弹跳
      const squashY = motionEnabled
        ? performanceSprings.squashY.value * (reactionPose?.squashY ?? 1) * scratchBody.squashY * (1 + pokeSquashOffset)
        : 1;
      const squashWidth = getSquashWidth(squashY);
      head.scale.set(hoverScale * squashWidth, hoverScale * squashY, hoverScale * squashWidth);
      const shadowLift = Math.max(head.position.y, 0);
      groundShadow.scale.setScalar(1 - Math.min(shadowLift * 0.55, 0.22));
      shadowUniforms.uOpacity.value = activePalette.shadowOpacity * (1 - Math.min(shadowLift * 1.4, 0.48));

      // 彩带绕到球体背面的部分由深度测试自动遮挡，不需要像 2D 那样手动分前后段
      if (orbitRibbons) {
        const show = ribbonIntensity > 0.002;
        ribbonOccluder.visible = show;
        orbitRibbons.group.visible = show;
        orbitRibbons.setIntensity(ribbonIntensity);
        if (show && motionEnabled) orbitRibbons.update(deltaSeconds, camera.position);
      }

      renderer.render(scene, camera);
      if (!motionEnabled) staticDirty = false;
    };
    raf = requestAnimationFrame(render);

    /* ── 尺寸响应 ── */
    const resizeObserver = new ResizeObserver(() => {
      const w = container.clientWidth || 1;
      const h = container.clientHeight || 1;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      applyFurShellDensity(w, h);
      renderer.setSize(w, h);
      markStaticDirty();
    });
    resizeObserver.observe(container);

    /* ── 清理 ── */
    return () => {
      cancelAnimationFrame(raf);
      resizeObserver.disconnect();
      window.removeEventListener('pointermove', handlePointerMove);
      document.removeEventListener('pointerleave', handleWindowLeave);
      window.removeEventListener('blur', handleWindowLeave);
      renderer.domElement.removeEventListener('click', handleCanvasClick);
      sphere.geometry.dispose();
      sphereMat.dispose();
      furGeometry.dispose();
      furMat.dispose();
      ribbonOcclusionMat.dispose();
      furNoise.dispose();
      shadowGeo.dispose();
      shadowMat.dispose();
      blushGeo.dispose();
      blushMat.dispose();
      eyeGeo.dispose();
      for (const material of eyeMaterials) material.dispose();
      // 场景销毁后不能再接受播放请求，否则会写进已经失效的状态
      api.playClip = () => false;
      api.clearClip = () => {};
      api.poke = () => {};
      api.setDirectorHat = () => {};
      if (directorHat) gsap.killTweensOf([directorHat.position, directorHat.rotation]);
      const hatMaterials = new Set(hatMeshes.flatMap((mesh) => Array.isArray(mesh.material) ? mesh.material : [mesh.material]));
      for (const mesh of hatMeshes) {
        mesh.geometry.dispose();
      }
      for (const material of hatMaterials) material.dispose();
      hatBadgeTexture?.dispose();
      loadTween?.kill();
      if (orbitRibbons) {
        scene.remove(orbitRibbons.group);
        orbitRibbons.dispose();
        orbitRibbons = null;
      }
      renderer.dispose();
      if (container.contains(renderer.domElement)) {
        container.removeChild(renderer.domElement);
      }
    };
  }, []);

  return (
    <div
      ref={containerRef}
      className="h-full w-full cursor-pointer"
    />
  );
}
