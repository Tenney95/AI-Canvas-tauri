/**
 * 下载界面的 Three.js 3D 吃豆人状态吉祥物，根据下载与完成阶段切换动画。
 *
 * 采用可实时张合的真 3D 球体壳 + 内腔渐变阴影 + 立体光泽双眼与柔光腮红，
 * 并通过与豆子轨道严格同步的咀嚼、挤压拉伸、轻跳和咬合星芒呈现活泼自然的加载反馈。
 */
import { useEffect, useRef } from 'react';
import {
  ACESFilmicToneMapping,
  BufferAttribute,
  BufferGeometry,
  CanvasTexture,
  CircleGeometry,
  Color,
  DirectionalLight,
  Group,
  HemisphereLight,
  MathUtils,
  Mesh,
  MeshBasicMaterial,
  MeshPhysicalMaterial,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  SphereGeometry,
  SRGBColorSpace,
  Timer,
  TorusGeometry,
  WebGLRenderer,
} from 'three';

export type PacmanDownloadState = 'downloading' | 'complete';

export interface PacmanDownloadMascotProps {
  progress?: number;
  state?: PacmanDownloadState;
  reduceMotion?: boolean;
}

const TARGET_FPS = 60;
const REDUCED_FPS = 15;
const FRAME_INTERVAL = 1000 / TARGET_FPS;
const REDUCED_FRAME_INTERVAL = 1000 / REDUCED_FPS;

const PACMAN_RADIUS = 0.48;
const PACMAN_X = -0.54;
const SHELL_U_SEGMENTS = 48;
const SHELL_V_SEGMENTS = 28;

const PELLET_COUNT = 5;
const SWALLOW_X = PACMAN_X + 0.3;
const SPAWN_X = 1.36;
const BASE_EAT_RATE = 2.15;

const SPARK_COUNT = 6;
const SPARK_DURATION = 0.34;

const BLINK_DURATION = 0.22;
const MIN_MOUTH_ANGLE = 0.025;
const MAX_MOUTH_ANGLE = 0.58;

interface PacmanShellData {
  geometry: BufferGeometry;
  positions: Float32Array;
  normals: Float32Array;
  sinTheta: Float32Array;
  cosTheta: Float32Array;
  cosPhi: Float32Array;
  sinPhi: Float32Array;
  lastMouthAngle: number;
}

interface SparkState {
  mesh: Mesh;
  age: number;
  vx: number;
  vy: number;
  vz: number;
  baseScale: number;
}

interface PelletEntry {
  group: Group;
  core: Mesh;
  halo: Mesh;
}

function smoothStep(edge0: number, edge1: number, x: number): number {
  const t = MathUtils.clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/** 构造以 Z 轴为极轴的预分配球体外壳，帧内原位更新顶点即可零分配平滑开合嘴部。 */
function createPacmanShell(): PacmanShellData {
  const uCount = SHELL_U_SEGMENTS + 1;
  const vCount = SHELL_V_SEGMENTS + 1;
  const vertexCount = uCount * vCount;

  const positions = new Float32Array(vertexCount * 3);
  const normals = new Float32Array(vertexCount * 3);
  const sinTheta = new Float32Array(vCount);
  const cosTheta = new Float32Array(vCount);
  const cosPhi = new Float32Array(uCount);
  const sinPhi = new Float32Array(uCount);

  for (let v = 0; v < vCount; v += 1) {
    const theta = (v / SHELL_V_SEGMENTS) * Math.PI;
    sinTheta[v] = Math.sin(theta);
    cosTheta[v] = Math.cos(theta);
  }

  const indices: number[] = [];
  for (let v = 0; v < SHELL_V_SEGMENTS; v += 1) {
    for (let u = 0; u < SHELL_U_SEGMENTS; u += 1) {
      const a = v * uCount + u;
      const b = (v + 1) * uCount + u;
      const c = (v + 1) * uCount + u + 1;
      const d = v * uCount + u + 1;
      indices.push(a, b, d, b, c, d);
    }
  }

  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new BufferAttribute(normals, 3));
  geometry.setIndex(indices);

  const shell: PacmanShellData = {
    geometry,
    positions,
    normals,
    sinTheta,
    cosTheta,
    cosPhi,
    sinPhi,
    lastMouthAngle: -1,
  };
  updatePacmanShell(shell, 0.35);
  return shell;
}

function updatePacmanShell(shell: PacmanShellData, mouthAngle: number): void {
  if (Math.abs(mouthAngle - shell.lastMouthAngle) < 0.0004) return;
  shell.lastMouthAngle = mouthAngle;

  const uCount = SHELL_U_SEGMENTS + 1;
  const vCount = SHELL_V_SEGMENTS + 1;
  const span = Math.PI * 2 - mouthAngle * 2;

  for (let u = 0; u < uCount; u += 1) {
    const phi = mouthAngle + (u / SHELL_U_SEGMENTS) * span;
    shell.cosPhi[u] = Math.cos(phi);
    shell.sinPhi[u] = Math.sin(phi);
  }

  const { positions, normals, sinTheta, cosTheta, cosPhi, sinPhi } = shell;
  let offset = 0;
  for (let v = 0; v < vCount; v += 1) {
    const st = sinTheta[v];
    const ct = cosTheta[v];
    for (let u = 0; u < uCount; u += 1) {
      const nx = st * cosPhi[u];
      const ny = st * sinPhi[u];
      const nz = ct;
      positions[offset] = PACMAN_RADIUS * nx;
      positions[offset + 1] = PACMAN_RADIUS * ny;
      positions[offset + 2] = PACMAN_RADIUS * nz;
      normals[offset] = nx;
      normals[offset + 1] = ny;
      normals[offset + 2] = nz;
      offset += 3;
    }
  }

  const posAttr = shell.geometry.getAttribute('position') as BufferAttribute;
  const normAttr = shell.geometry.getAttribute('normal') as BufferAttribute;
  posAttr.needsUpdate = true;
  normAttr.needsUpdate = true;
}

/** 口腔内壁烘焙径向环境遮蔽渐变：喉部深暖棕向唇缘过渡到暖珊瑚橙。 */
function createMouthInteriorTexture(): CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const grad = ctx.createRadialGradient(64, 64, 4, 64, 64, 64);
    grad.addColorStop(0, '#6a2110');
    grad.addColorStop(0.45, '#ad3c1b');
    grad.addColorStop(0.84, '#d96926');
    grad.addColorStop(1, '#e89228');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 128, 128);
  }
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  return texture;
}

/** 柔边桃色腮红贴图。 */
function createBlushTexture(): CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const grad = ctx.createRadialGradient(32, 32, 2, 32, 32, 30);
    grad.addColorStop(0, 'rgba(255, 112, 88, 0.52)');
    grad.addColorStop(0.55, 'rgba(255, 128, 96, 0.22)');
    grad.addColorStop(1, 'rgba(255, 128, 96, 0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 64, 64);
  }
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  return texture;
}

/** 底部柔和接触影，兼容浅色和深色卡片背景。 */
function createShadowTexture(): CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const grad = ctx.createRadialGradient(64, 64, 4, 64, 64, 60);
    grad.addColorStop(0, 'rgba(18, 22, 38, 0.22)');
    grad.addColorStop(0.45, 'rgba(18, 22, 38, 0.11)');
    grad.addColorStop(0.8, 'rgba(18, 22, 38, 0.03)');
    grad.addColorStop(1, 'rgba(18, 22, 38, 0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 128, 128);
  }
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  return texture;
}

/** 根据咀嚼周期相位 [0, 1) 采样嘴部开合角（0 为咬合瞬间）。 */
function sampleMouthAngle(phase: number): number {
  if (phase < 0.11) {
    return MIN_MOUTH_ANGLE;
  }
  if (phase < 0.74) {
    const openT = smoothStep(0.11, 0.74, phase);
    return MathUtils.lerp(MIN_MOUTH_ANGLE, MAX_MOUTH_ANGLE, openT);
  }
  if (phase < 0.86) {
    const peakT = (phase - 0.74) / 0.12;
    return MAX_MOUTH_ANGLE + Math.sin(peakT * Math.PI) * 0.035;
  }
  const snapT = (phase - 0.86) / 0.14;
  return MathUtils.lerp(MAX_MOUTH_ANGLE, MIN_MOUTH_ANGLE, snapT * snapT);
}

/** 快闭慢开的眨眼包络，返回值 0.1..1。 */
function sampleBlinkScale(blinkAge: number): number {
  if (blinkAge < 0 || blinkAge >= BLINK_DURATION) return 1;
  if (blinkAge < 0.06) {
    return MathUtils.lerp(1, 0.1, smoothStep(0, 0.06, blinkAge));
  }
  if (blinkAge < 0.095) return 0.1;
  return MathUtils.lerp(0.1, 1, smoothStep(0.095, BLINK_DURATION, blinkAge));
}

export default function PacmanDownloadMascot({
  progress,
  state = 'downloading',
  reduceMotion = false,
}: PacmanDownloadMascotProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const runtimeRef = useRef({ progress, state, reduceMotion });

  useEffect(() => {
    runtimeRef.current = { progress, state, reduceMotion };
  }, [progress, state, reduceMotion]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const mediaQuery =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;
    let systemReduceMotion = mediaQuery?.matches ?? false;
    const handleMotionPreferenceChange = (event: MediaQueryListEvent) => {
      systemReduceMotion = event.matches;
    };
    mediaQuery?.addEventListener('change', handleMotionPreferenceChange);

    const width = container.clientWidth || 1;
    const height = container.clientHeight || 1;
    const scene = new Scene();

    const camera = new PerspectiveCamera(34, width / height, 0.1, 20);
    const updateCameraFraming = (w: number, h: number) => {
      const aspect = Math.max(w / Math.max(h, 1), 0.5);
      camera.aspect = aspect;
      // 宽画幅（下载弹窗 256×144）与方画幅（更新态角落吉祥物 100×100）自适应构图。
      const compactFactor = aspect < 1.4 ? 1.42 / aspect : 1;
      const targetX = aspect < 1.35 ? -0.14 : 0.1;
      camera.position.set(targetX, 0.22 * compactFactor, 2.72 * compactFactor);
      camera.lookAt(targetX, -0.04, 0);
      camera.updateProjectionMatrix();
    };
    updateCameraFraming(width, height);

    const renderer = new WebGLRenderer({ antialias: true, alpha: true });
    renderer.toneMapping = ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.06;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height);
    container.appendChild(renderer.domElement);

    /* ── 柔和棚拍灯光：半球光 + 主柔光 + 暖补光 + 轮廓冷边光 ── */
    const hemiLight = new HemisphereLight(0xfffaf0, 0x7e6292, 1.18);
    scene.add(hemiLight);

    const keyLight = new DirectionalLight(0xfffbf2, 1.52);
    keyLight.position.set(-1.6, 2.7, 3.2);
    scene.add(keyLight);

    const fillLight = new DirectionalLight(0xffdca8, 0.52);
    fillLight.position.set(2.4, -0.5, 1.9);
    scene.add(fillLight);

    const rimLight = new DirectionalLight(0xeaf2ff, 0.92);
    rimLight.position.set(-1.9, 1.2, -2.5);
    scene.add(rimLight);

    /* ── 吃豆人主体组 ── */
    const pacman = new Group();
    pacman.position.set(PACMAN_X, 0, 0);
    pacman.rotation.y = -0.1;
    scene.add(pacman);

    const bodyMat = new MeshPhysicalMaterial({
      color: 0xffc824,
      roughness: 0.34,
      metalness: 0.02,
      clearcoat: 0.42,
      clearcoatRoughness: 0.28,
      sheen: 0.24,
      sheenRoughness: 0.58,
      sheenColor: new Color(0xffe98a),
    });

    const shell = createPacmanShell();
    const bodyMesh = new Mesh(shell.geometry, bodyMat);
    bodyMesh.frustumCulled = false;
    pacman.add(bodyMesh);

    // 口腔内壁与圆润唇缘：分别挂在上下颌组，随嘴角同步开合。
    const mouthTexture = createMouthInteriorTexture();
    const mouthInteriorMat = new MeshPhysicalMaterial({
      map: mouthTexture,
      roughness: 0.78,
      metalness: 0,
    });

    const upperCapGeo = new CircleGeometry(PACMAN_RADIUS - 0.014, 40, -Math.PI / 2, Math.PI);
    upperCapGeo.rotateX(Math.PI / 2);
    const lowerCapGeo = new CircleGeometry(PACMAN_RADIUS - 0.014, 40, -Math.PI / 2, Math.PI);
    lowerCapGeo.rotateX(-Math.PI / 2);

    const lipRimGeo = new TorusGeometry(PACMAN_RADIUS - 0.015, 0.014, 10, 36, Math.PI);
    lipRimGeo.rotateZ(-Math.PI / 2);
    lipRimGeo.rotateX(Math.PI / 2);

    const upperJaw = new Group();
    const upperCap = new Mesh(upperCapGeo, mouthInteriorMat);
    const upperLipRim = new Mesh(lipRimGeo, bodyMat);
    upperJaw.add(upperCap, upperLipRim);
    pacman.add(upperJaw);

    const lowerJaw = new Group();
    const lowerCap = new Mesh(lowerCapGeo, mouthInteriorMat);
    const lowerLipRim = new Mesh(lipRimGeo, bodyMat);
    lowerJaw.add(lowerCap, lowerLipRim);

    // 柔和圆润的小舌头，张嘴时自然露出一抹暖珊瑚色，闭嘴时平滑收起。
    const tongueGeo = new SphereGeometry(1, 20, 14);
    const tongueMat = new MeshPhysicalMaterial({
      color: 0xf16a65,
      roughness: 0.5,
      metalness: 0,
      clearcoat: 0.25,
      clearcoatRoughness: 0.35,
    });
    const tongueMesh = new Mesh(tongueGeo, tongueMat);
    tongueMesh.position.set(0.17, 0.012, 0);
    tongueMesh.scale.set(0.16, 0.052, 0.14);
    lowerJaw.add(tongueMesh);
    pacman.add(lowerJaw);

    /* ── 对称立体双眼（随上眉轻微扬起，并带自然眨眼与双高光）── */
    const eyePivot = new Group();
    pacman.add(eyePivot);

    const eyeGeo = new SphereGeometry(1, 24, 18);
    const eyeMat = new MeshPhysicalMaterial({
      color: 0x16141e,
      roughness: 0.08,
      metalness: 0.04,
      clearcoat: 1,
      clearcoatRoughness: 0.06,
    });
    const catchlightGeo = new SphereGeometry(1, 14, 10);
    const catchlightMat = new MeshBasicMaterial({ color: 0xffffff });

    const eyeGroups: Group[] = [];
    const eyePhi = 1.04;
    const eyeTheta = 0.78;
    const eyeSinT = Math.sin(eyeTheta);
    const eyeCosT = Math.cos(eyeTheta);

    for (const side of [1, -1] as const) {
      const nx = eyeSinT * Math.cos(eyePhi);
      const ny = eyeSinT * Math.sin(eyePhi);
      const nz = eyeCosT * side;

      const eyeAnchor = new Group();
      eyeAnchor.position.set(
        (PACMAN_RADIUS - 0.008) * nx,
        (PACMAN_RADIUS - 0.008) * ny,
        (PACMAN_RADIUS - 0.008) * nz,
      );
      eyeAnchor.lookAt(nx * 2, ny * 2, nz * 2);

      const eyeGroup = new Group();
      const pupil = new Mesh(eyeGeo, eyeMat);
      pupil.scale.set(0.052, 0.068, 0.032);
      eyeGroup.add(pupil);

      const mainCatchlight = new Mesh(catchlightGeo, catchlightMat);
      mainCatchlight.scale.setScalar(0.0155);
      mainCatchlight.position.set(-0.016 * side, 0.023, 0.028);
      eyeGroup.add(mainCatchlight);

      const subCatchlight = new Mesh(catchlightGeo, catchlightMat);
      subCatchlight.scale.setScalar(0.0075);
      subCatchlight.position.set(0.014 * side, -0.018, 0.029);
      eyeGroup.add(subCatchlight);

      eyeAnchor.add(eyeGroup);
      eyePivot.add(eyeAnchor);
      eyeGroups.push(eyeGroup);
    }

    /* ── 柔和双颊腮红 ── */
    const blushTexture = createBlushTexture();
    const blushGeo = new PlaneGeometry(0.19, 0.13);
    const blushMat = new MeshBasicMaterial({
      map: blushTexture,
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
    });

    const blushLen = Math.hypot(-0.05, 0.14, 0.455);
    for (const side of [1, -1] as const) {
      const bnx = -0.05 / blushLen;
      const bny = 0.14 / blushLen;
      const bnz = (0.455 / blushLen) * side;
      const blush = new Mesh(blushGeo, blushMat);
      blush.position.set(
        (PACMAN_RADIUS + 0.005) * bnx,
        (PACMAN_RADIUS + 0.005) * bny,
        (PACMAN_RADIUS + 0.005) * bnz,
      );
      blush.lookAt(bnx * 2, bny * 2, bnz * 2);
      pacman.add(blush);
    }

    /* ── 底部柔光接触影 ── */
    const shadowTexture = createShadowTexture();
    const shadowGeo = new PlaneGeometry(1.16, 0.68);
    const shadowMat = new MeshBasicMaterial({
      map: shadowTexture,
      transparent: true,
      depthWrite: false,
    });
    const shadowMesh = new Mesh(shadowGeo, shadowMat);
    shadowMesh.rotation.x = -Math.PI / 2;
    shadowMesh.position.set(PACMAN_X + 0.02, -0.58, 0);
    scene.add(shadowMesh);

    /* ── 悬浮能量豆（普通蜂蜜金豆 + 每第 4 颗强力珊瑚光豆）── */
    const pelletGeo = new SphereGeometry(0.056, 24, 18);
    const pelletHaloGeo = new SphereGeometry(0.095, 18, 14);
    const normalPelletMat = new MeshPhysicalMaterial({
      color: 0xffb436,
      emissive: new Color(0xff9400),
      emissiveIntensity: 0.24,
      roughness: 0.22,
      metalness: 0.02,
      clearcoat: 0.75,
      clearcoatRoughness: 0.16,
    });
    const powerPelletMat = new MeshPhysicalMaterial({
      color: 0xff7b54,
      emissive: new Color(0xff5e3a),
      emissiveIntensity: 0.34,
      roughness: 0.18,
      metalness: 0.04,
      clearcoat: 0.85,
      clearcoatRoughness: 0.14,
    });
    const powerHaloMat = new MeshBasicMaterial({
      color: 0xffb38a,
      transparent: true,
      opacity: 0.28,
      depthWrite: false,
    });

    const pellets: PelletEntry[] = [];
    for (let i = 0; i < PELLET_COUNT; i += 1) {
      const group = new Group();
      const core = new Mesh(pelletGeo, normalPelletMat);
      const halo = new Mesh(pelletHaloGeo, powerHaloMat);
      halo.visible = false;
      group.add(core, halo);
      scene.add(group);
      pellets.push({ group, core, halo });
    }

    /* ── 咬合碎光粒子池（预分配，零 GC）── */
    const sparkGeo = new SphereGeometry(0.022, 10, 8);
    const sparkNormalMat = new MeshBasicMaterial({
      color: 0xffde68,
      transparent: true,
      opacity: 0.9,
      depthWrite: false,
    });
    const sparkPowerMat = new MeshBasicMaterial({
      color: 0xff936e,
      transparent: true,
      opacity: 0.92,
      depthWrite: false,
    });

    const sparks: SparkState[] = [];
    for (let i = 0; i < SPARK_COUNT; i += 1) {
      const mesh = new Mesh(sparkGeo, sparkNormalMat);
      mesh.visible = false;
      scene.add(mesh);
      sparks.push({ mesh, age: SPARK_DURATION + 1, vx: 0, vy: 0, vz: 0, baseScale: 1 });
    }

    const triggerBiteSparks = (isPower: boolean) => {
      const sparkMat = isPower ? sparkPowerMat : sparkNormalMat;
      for (let i = 0; i < SPARK_COUNT; i += 1) {
        const spark = sparks[i];
        const fan = (i / (SPARK_COUNT - 1) - 0.5) * 1.45;
        const speed = (isPower ? 1.15 : 0.86) + (i % 2) * 0.24;
        spark.age = 0;
        spark.vx = Math.cos(fan) * speed * 0.52 + 0.18;
        spark.vy = Math.sin(fan) * speed * 0.78 + 0.34;
        spark.vz = (i % 2 === 0 ? 1 : -1) * (0.28 + (i % 3) * 0.14);
        spark.baseScale = isPower ? 1.25 : 0.92;
        spark.mesh.material = sparkMat;
        spark.mesh.position.set(PACMAN_X + 0.32, 0.01, 0.06);
        spark.mesh.scale.setScalar(spark.baseScale);
        spark.mesh.visible = true;
      }
    };

    const clock = new Timer();
    let raf = 0;
    let lastTime = 0;
    let streamPos = 0.22;
    let lastChompIndex = 0;
    let completeBlend = 0;
    let nextBlinkIn = 2.4;
    let blinkAge = -1;

    const render = (now: number) => {
      raf = requestAnimationFrame(render);
      if (document.hidden) return;

      const {
        progress: rawProgress,
        state: currentState,
        reduceMotion: propReduceMotion,
      } = runtimeRef.current;
      const isReducedMotion = propReduceMotion || systemReduceMotion;
      const minInterval = isReducedMotion ? REDUCED_FRAME_INTERVAL : FRAME_INTERVAL;

      const elapsed = now - lastTime;
      if (elapsed < minInterval) return;
      lastTime = now - (elapsed % minInterval);

      clock.update();
      const t = clock.getElapsed();
      const dt = Math.min(elapsed / 1000, 0.05);

      const clampedProgress =
        typeof rawProgress === 'number' ? MathUtils.clamp(rawProgress, 0, 1) : undefined;
      const complete = currentState === 'complete' || clampedProgress === 1;

      completeBlend = MathUtils.damp(completeBlend, complete ? 1 : 0, 7, dt);

      if (isReducedMotion) {
        const staticMouth = complete ? MIN_MOUTH_ANGLE : 0.34;
        updatePacmanShell(shell, staticMouth);
        upperJaw.rotation.z = staticMouth;
        lowerJaw.rotation.z = -staticMouth;
        const showInside = staticMouth > MIN_MOUTH_ANGLE + 0.005;
        upperCap.visible = showInside;
        lowerCap.visible = showInside;
        tongueMesh.visible = showInside;
        tongueMesh.scale.y = 0.045;
        eyePivot.rotation.z = staticMouth * 0.2;
        for (const eg of eyeGroups) eg.scale.y = 1;
        pacman.position.set(PACMAN_X, 0, 0);
        pacman.scale.set(1, 1, 1);
        pacman.rotation.set(0, -0.1, 0);
        shadowMesh.scale.set(1, 1, 1);

        pellets.forEach((entry, index) => {
          const s = (index + 0.6) / PELLET_COUNT;
          const isPower = index === 2;
          entry.core.material = isPower ? powerPelletMat : normalPelletMat;
          entry.halo.visible = isPower && !complete;
          entry.group.visible = !complete;
          entry.group.position.set(MathUtils.lerp(SWALLOW_X + 0.22, SPAWN_X, s), 0, 0);
          entry.group.scale.setScalar((isPower ? 1.24 : 1) * (1 - completeBlend));
        });
        for (const spark of sparks) spark.mesh.visible = false;

        renderer.render(scene, camera);
        return;
      }

      // 持续推进吃豆节奏；随真实进度略微提速，完成时自然减速停驻。
      const tempoBoost = typeof clampedProgress === 'number' ? 1 + clampedProgress * 0.14 : 1;
      const effectiveRate = BASE_EAT_RATE * tempoBoost * (1 - completeBlend * 0.92);
      streamPos += dt * effectiveRate;

      const chompIndex = Math.floor(streamPos);
      const pelletPhase = streamPos - chompIndex;

      if (chompIndex > lastChompIndex && !complete) {
        lastChompIndex = chompIndex;
        triggerBiteSparks(chompIndex % 4 === 0);
      }

      // 嘴部开合 + 内部舌头与唇缘联动
      const activeMouth = sampleMouthAngle(pelletPhase);
      const mouthAngle = MathUtils.lerp(activeMouth, MIN_MOUTH_ANGLE, completeBlend);
      updatePacmanShell(shell, mouthAngle);
      upperJaw.rotation.z = mouthAngle;
      lowerJaw.rotation.z = -mouthAngle;

      const mouthOpenFactor = smoothStep(0.05, 0.34, mouthAngle);
      upperCap.visible = mouthAngle > MIN_MOUTH_ANGLE + 0.004;
      lowerCap.visible = mouthAngle > MIN_MOUTH_ANGLE + 0.004;
      tongueMesh.visible = mouthOpenFactor > 0.02;
      tongueMesh.scale.y = 0.012 + mouthOpenFactor * 0.044;

      // 眉毛与双眼随张嘴微微抬起，并周期性自然眨眼
      eyePivot.rotation.z = mouthAngle * 0.22;
      if (blinkAge >= 0) {
        blinkAge += dt;
        if (blinkAge >= BLINK_DURATION) {
          blinkAge = -1;
          nextBlinkIn = 2.6 + ((Math.sin(t * 7.3) + 1) * 0.5) * 2.4;
        }
      } else {
        nextBlinkIn -= dt;
        if (nextBlinkIn <= 0) {
          blinkAge = 0;
        }
      }
      const blinkY = sampleBlinkScale(blinkAge);
      const happySquint = completeBlend > 0.5 ? 0.82 + Math.sin(t * 4.5) * 0.04 : 1;
      for (const eg of eyeGroups) {
        eg.scale.y = Math.min(blinkY, happySquint);
      }

      // 与咬合同步的等体积挤压拉伸、轻盈跃动和重心前探
      const gulpPulse = pelletPhase < 0.28 ? Math.sin((pelletPhase / 0.28) * Math.PI) : 0;
      const openLiftWindow =
        pelletPhase >= 0.32 && pelletPhase <= 0.92
          ? Math.sin(((pelletPhase - 0.32) / 0.6) * Math.PI)
          : 0;

      const chompScaleY = 1 - 0.068 * gulpPulse + 0.042 * openLiftWindow;
      const completeBreathY = 1 + Math.sin(t * 4.2) * 0.028;
      const scaleY = MathUtils.lerp(chompScaleY, completeBreathY, completeBlend);
      const scaleXZ = 1 / Math.sqrt(scaleY);

      const chompHopY = openLiftWindow * 0.046 - gulpPulse * 0.016;
      const completeFloatY = Math.sin(t * 3.4) * 0.036 + 0.02;
      const posY = MathUtils.lerp(chompHopY, completeFloatY, completeBlend);
      const lungeX = (gulpPulse * 0.028 - openLiftWindow * 0.014) * (1 - completeBlend);

      pacman.position.set(PACMAN_X + lungeX, posY, 0);
      pacman.scale.set(scaleXZ, scaleY, scaleXZ);
      pacman.rotation.z = MathUtils.lerp(
        (mouthAngle - 0.26) * 0.13,
        Math.sin(t * 2.4) * 0.04,
        completeBlend,
      );
      pacman.rotation.y = MathUtils.lerp(
        -0.1 + Math.sin(t * 1.9) * 0.055,
        -0.2 + Math.sin(t * 2.1) * 0.06,
        completeBlend,
      );

      // 接触影随跳跃高度反向缩放
      const shadowScale = MathUtils.clamp(1 - posY * 1.6, 0.78, 1.12);
      shadowMesh.position.x = PACMAN_X + 0.02 + lungeX * 0.6;
      shadowMesh.scale.set(shadowScale, shadowScale, 1);

      // 悬浮能量豆流：右侧柔滑淡入、轻盈波浪漂浮、临近嘴部加速吸入
      const pelletVisibility = 1 - completeBlend;
      pellets.forEach((entry, index) => {
        const rawSlot = (((index - streamPos) % PELLET_COUNT) + PELLET_COUNT) % PELLET_COUNT;
        const s = rawSlot / PELLET_COUNT;
        const globalId = Math.round(streamPos + rawSlot);
        const isPower = globalId % 4 === 0;

        const suction = s < 0.1 ? 1 - s / 0.1 : 0;
        const spawnIn = smoothStep(1, 0.84, s);
        const swallowOut = smoothStep(0.004, 0.048, s);
        const pulse = 1 + Math.sin(t * (isPower ? 6.4 : 4.2) + globalId) * (isPower ? 0.11 : 0.06);
        const baseScale = isPower ? 1.28 : 1;
        const finalScale = baseScale * pulse * spawnIn * swallowOut * pelletVisibility;

        entry.group.visible = finalScale > 0.03;
        if (!entry.group.visible) return;

        entry.core.material = isPower ? powerPelletMat : normalPelletMat;
        entry.halo.visible = isPower;
        if (isPower) {
          const haloPulse = 1 + Math.sin(t * 6.4 + globalId) * 0.16;
          entry.halo.scale.setScalar(haloPulse);
        }

        const x = MathUtils.lerp(SWALLOW_X, SPAWN_X, s) - suction * suction * 0.06;
        const y = Math.sin(t * 3.1 + globalId * 1.15) * 0.028 * (1 - suction);
        entry.group.position.set(x, y, 0);
        entry.group.scale.setScalar(finalScale);
      });

      // 咬合碎光粒子更新
      for (const spark of sparks) {
        if (spark.age >= SPARK_DURATION) {
          spark.mesh.visible = false;
          continue;
        }
        spark.age += dt;
        const lifeT = spark.age / SPARK_DURATION;
        if (lifeT >= 1) {
          spark.mesh.visible = false;
          continue;
        }
        spark.vy -= 2.4 * dt;
        spark.mesh.position.x += spark.vx * dt;
        spark.mesh.position.y += spark.vy * dt;
        spark.mesh.position.z += spark.vz * dt;
        const easeOut = 1 - lifeT * lifeT;
        spark.mesh.scale.setScalar(Math.max(0.01, spark.baseScale * easeOut));
      }

      renderer.render(scene, camera);
    };
    raf = requestAnimationFrame(render);

    const resizeObserver = new ResizeObserver(() => {
      const w = container.clientWidth || 1;
      const h = container.clientHeight || 1;
      updateCameraFraming(w, h);
      renderer.setSize(w, h);
    });
    resizeObserver.observe(container);

    return () => {
      cancelAnimationFrame(raf);
      resizeObserver.disconnect();
      mediaQuery?.removeEventListener('change', handleMotionPreferenceChange);

      shell.geometry.dispose();
      bodyMat.dispose();
      upperCapGeo.dispose();
      lowerCapGeo.dispose();
      lipRimGeo.dispose();
      mouthTexture.dispose();
      mouthInteriorMat.dispose();
      tongueGeo.dispose();
      tongueMat.dispose();
      eyeGeo.dispose();
      eyeMat.dispose();
      catchlightGeo.dispose();
      catchlightMat.dispose();
      blushTexture.dispose();
      blushGeo.dispose();
      blushMat.dispose();
      shadowTexture.dispose();
      shadowGeo.dispose();
      shadowMat.dispose();
      pelletGeo.dispose();
      pelletHaloGeo.dispose();
      normalPelletMat.dispose();
      powerPelletMat.dispose();
      powerHaloMat.dispose();
      sparkGeo.dispose();
      sparkNormalMat.dispose();
      sparkPowerMat.dispose();

      renderer.dispose();
      if (container.contains(renderer.domElement)) {
        container.removeChild(renderer.domElement);
      }
    };
  }, []);

  return (
    <div
      ref={containerRef}
      style={{ width: '100%', height: '100%', pointerEvents: 'none' }}
    />
  );
}
