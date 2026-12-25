import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { cinemaExample } from './blueprints';
import { buildCinemaActors } from './geometry';
import { normalizeCinemaScene } from './schema';
import { loadModelBytes, loadModelShape } from './libraryFiles';
import { decodeLibraryMesh } from './libraryMesh';
import { modelLabel, type CinemaModelVersion } from '../../../types/cinemaLibrary';
import type { CinemaPart, Vec3 } from '../../../types/directorCinema';
import { initialModelView, MODEL_ASPECT, modelView, type ModelFrame, type ModelPass, type ModelView } from '../../../types/model3d';
import { cameraDepth, outlinePng, renderModelPass } from './modelPasses';
import { createModelBrush, type BrushCount, type ModelBrush } from './modelBrush';

export async function previewResource(projectId: string, version: CinemaModelVersion | undefined, signal: AbortSignal,
  parts?: CinemaPart[]) {
  const regions = new Map<string, Set<THREE.Mesh>>();
  const labels = new Map<string, string>();
  const targets = new Map<THREE.Mesh, string>();
  function register(id: string, name: string, mesh: THREE.Mesh) {
    const region = regions.get(id) ?? new Set();
    regions.set(id, region.add(mesh));
    labels.set(id, name);
    targets.set(mesh, id);
  }
  if (version?.kind === 'glb') {
    const resource = await decodeLibraryMesh(await loadModelBytes(projectId, version.file, 'glb'), signal, 'viewer');
    for (const [name, root] of resource.groups) root.traverse((mesh) => {
      if (mesh instanceof THREE.Mesh) register(name, name, mesh);
    });
    resource.scene.traverse((mesh) => {
      if (!(mesh instanceof THREE.Mesh) || targets.has(mesh)) return;
      try {
        const name = modelLabel(mesh.userData.name ?? mesh.name);
        register('mesh:' + targets.size, name, mesh);
      } catch { /* Unnamed primitives are not semantic parts. */ }
    });
    return { root: resource.scene, groups: resource.groups, targets, regions, labels, dispose: resource.dispose,
      textured: resource.textured, editable: resource.editable };
  }
  const scene = cinemaExample();
  if (!parts && !version) throw new Error('Missing shape');
  scene.actors[0].parts = parts ?? await loadModelShape(projectId, version!);
  signal.throwIfAborted();
  const model = await buildCinemaActors(normalizeCinemaScene(scene), signal);
  const materials = model.objects.map((mesh) => {
    const target = model.selection.get(mesh);
    const part = scene.actors[0].parts.find((item) => item.id === target?.partId);
    if (part) register(part.id, part.name, mesh);
    const shading = mesh.material as THREE.ShaderMaterial;
    const converted = new THREE.MeshStandardMaterial({ color: shading.uniforms.paint.value,
      metalness: shading.name === 'alloy' ? 0.76 : 0.2, roughness: 0.45 });
    mesh.material = converted;
    return converted;
  });
  return { root: model.group, groups: new Map<string, THREE.Object3D>(), targets, regions, labels,
    textured: false, editable: undefined,
    dispose() { materials.forEach((m) => m.dispose()); model.dispose(); } };
}

export function framePixels(frame: ModelFrame, maxEdge: number) {
  const ratio = MODEL_ASPECT[frame];
  return { width: Math.round(maxEdge * Math.min(1, ratio)), height: Math.round(maxEdge / Math.max(1, ratio)) };
}

export type ModelFraming = { size: number; center: Vec3 };

export function framingForBounds(bounds: THREE.Box3): ModelFraming {
  return { size: Math.max(...bounds.getSize(new THREE.Vector3()).toArray(), 0.0001),
    center: bounds.getCenter(new THREE.Vector3()).toArray() };
}

export function positionModelCamera(camera: THREE.PerspectiveCamera, target: THREE.Vector3,
  center: THREE.Vector3, size: number, view: ModelView) {
  target.fromArray(view.target).multiplyScalar(size).add(center);
  camera.position.setFromSphericalCoords(size * view.distance, view.polar, view.yaw).add(target);
  camera.fov = view.fov;
  camera.near = size * 0.001;
  camera.far = size * 200;
  camera.aspect = MODEL_ASPECT[view.frame];
  camera.updateProjectionMatrix();
  camera.lookAt(target);
}

export function readModelCamera(camera: THREE.PerspectiveCamera, target: THREE.Vector3,
  center: THREE.Vector3, size: number, options: ModelView): ModelView {
  const offset = new THREE.Spherical().setFromVector3(camera.position.clone().sub(target));
  return { ...options, yaw: offset.theta, polar: offset.phi, distance: offset.radius / size,
    target: target.clone().sub(center).divideScalar(size).toArray(), fov: camera.fov };
}

/** One renderer, no animation loop. Snapshot pixels are independent of window size and DPR. */
export function mountModelViewport(element: HTMLDivElement, resource: Awaited<ReturnType<typeof previewResource>>,
  expanded: boolean, lost: () => void, pick?: (id: string) => void) {
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  const canvas = renderer.domElement;
  canvas.setAttribute('aria-hidden', 'true');
  element.append(canvas);
  const camera = new THREE.PerspectiveCamera();
  const controls = new OrbitControls(camera, canvas);
  controls.enablePan = controls.enableZoom = expanded;
  const key = new THREE.DirectionalLight(0xfff4de, 3.2);
  key.position.set(2, 5, -3);
  const rim = new THREE.DirectionalLight(0xb8dcff, 3);
  rim.position.set(-4, 2, 1);
  const scene = new THREE.Scene();
  scene.add(new THREE.HemisphereLight(0xffffff, 0x9da4aa, 1.65), key, rim, resource.root);
  let active = false;
  let size = 1;
  const center = new THREE.Vector3();
  const bounds = new THREE.Box3();
  const highlights = new Map<string, THREE.Material>();
  let selection = '';
  let brush: ModelBrush | undefined;
  function startBrush(notify: (count: BrushCount) => void) {
    if (!active || !expanded) throw new Error('3D viewport unavailable');
    brush?.dispose();
    brush = createModelBrush(resource.editable, camera, renderer, controls, draw, notify);
    return brush;
  }
  let options = initialModelView();
  function draw() {
    if (active) renderModelPass(scene, 'highlight', resource.regions.get(selection), undefined,
      () => renderer.render(scene, camera), highlights);
  }
  function select(id: string) {
    selection = resource.regions.has(id) ? id : '';
    draw();
  }
  const ray = new THREE.Raycaster();
  let down: PointerEvent | undefined;
  function start(event: PointerEvent) {
    down = event.button === 0 && event.isPrimary ? event : undefined;
  }
  function finish(event: PointerEvent) {
    const from = down;
    down = undefined;
    if (!from || !pick || !active || from.pointerId !== event.pointerId
      || Math.hypot(event.clientX - from.clientX, event.clientY - from.clientY) > 4) return;
    const rect = canvas.getBoundingClientRect();
    ray.setFromCamera(new THREE.Vector2((event.clientX - rect.left) / rect.width * 2 - 1,
      1 - (event.clientY - rect.top) / rect.height * 2), camera);
    const hit = ray.intersectObject(resource.root, true).find((item) => item.object.visible);
    pick(hit ? resource.targets.get(hit.object as THREE.Mesh) ?? '' : '');
  }
  function resize() {
    let w = element.clientWidth, h = element.clientHeight;
    if (!w || !h || !active) return;
    if (expanded) {
      w = Math.min(w, h * camera.aspect);
      h = w / camera.aspect;
      canvas.style.width = Math.floor(w) + 'px';
      canvas.style.height = Math.floor(h) + 'px';
    } else {
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      const direction = camera.position.clone().sub(controls.target).normalize();
      camera.position.copy(controls.target).addScaledVector(direction, size * 1.82 / Math.min(1.28, camera.aspect));
      controls.update();
    }
    renderer.setDrawingBufferSize(Math.floor(w), Math.floor(h), Math.min(2, devicePixelRatio || 1));
    draw();
  }
  function read() {
    return readModelCamera(camera, controls.target, center, size, options);
  }
  function readForAsset() {
    const frame = framingForBounds(bounds);
    return readModelCamera(camera, controls.target, new THREE.Vector3(...frame.center), frame.size, options);
  }
  function apply(view: ModelView) {
    options = modelView(view);
    scene.background = expanded && options.background === 'studio' ? new THREE.Color(0xeeeeee) : null;
    positionModelCamera(camera, controls.target, center, size, options);
    controls.update();
    resize();
  }
  function focus(name: string, view?: ModelView, reference?: ModelFraming) {
    const focus = resource.groups.get(name);
    active = !!focus || !name;
    canvas.hidden = !active;
    if (!active) return false;
    // Hide unnamed siblings too. Only rendering the selected children must not change their transforms.
    resource.root.traverse((o) => { if (o instanceof THREE.Mesh) o.visible = !focus; });
    focus?.traverse((o) => { if (o instanceof THREE.Mesh) o.visible = true; });
    resource.root.updateMatrixWorld(true);
    bounds.setFromObject(focus ?? resource.root);
    // When reviewing a shape edit, maintain the original world-space eye and pivot, even as its bounds change.
    const frame = reference ?? framingForBounds(bounds);
    size = frame.size;
    center.fromArray(frame.center);
    controls.minDistance = size * 0.02;
    controls.maxDistance = size * 30;
    controls.cursor.copy(center);
    controls.maxTargetRadius = size * 60;
    apply(expanded ? view ?? initialModelView() : { ...initialModelView(), yaw: 2.173, polar: 1.234 });
    return true;
  }
  function depth() { return cameraDepth(bounds, camera); }
  function capture(maxEdge: 512 | 1024 | 2048, pass: ModelPass = 'color') {
    if (!active || !expanded || renderer.getContext().isContextLost()) throw new Error('3D viewport unavailable');
    const { width, height } = framePixels(options.frame, maxEdge);
    try {
      renderer.setDrawingBufferSize(width, height, 1);
      renderModelPass(scene, pass, resource.regions.get(selection), pass === 'depth' ? depth() : undefined,
        () => renderer.render(scene, camera));
      const png = pass === 'outline' ? outlinePng(canvas) : canvas.toDataURL('image/png');
      if (!png.startsWith('data:image/png;base64,') || renderer.getContext().isContextLost()) throw new Error('3D capture failed');
      return png;
    } finally { resize(); }
  }
  const observer = new ResizeObserver(resize);
  observer.observe(element);
  controls.addEventListener('change', draw);
  if (expanded && pick) {
    canvas.addEventListener('pointerdown', start);
    canvas.addEventListener('pointerup', finish);
  }
  canvas.addEventListener('webglcontextlost', lost);
  function dispose() {
    active = false;
    brush?.dispose();
    canvas.removeEventListener('webglcontextlost', lost);
    canvas.removeEventListener('pointerdown', start);
    canvas.removeEventListener('pointerup', finish);
    observer.disconnect();
    controls.removeEventListener('change', draw);
    controls.dispose();
    highlights.forEach((material) => material.dispose());
    resource.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
    canvas.remove();
  }
  const parts = [...resource.labels].map(([id, name]) => ({ id, name }));
  return { focus, apply, read, readForAsset, framing: () => framingForBounds(bounds),
    capture, depth, parts, select, startBrush, dispose, textured: resource.textured };
}

export type ModelViewport = ReturnType<typeof mountModelViewport>;
