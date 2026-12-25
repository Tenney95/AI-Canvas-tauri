import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { cinemaExample } from './blueprints';
import { buildCinemaActors } from './geometry';
import { loadModelBytes, loadModelShape } from './libraryFiles';
import { decodeLibraryMesh } from './libraryMesh';
import type { CinemaModelVersion } from '../../../types/cinemaLibrary';
import { initialModelView, MODEL_ASPECT, modelView, type ModelFrame, type ModelView } from '../../../types/model3d';

export async function previewResource(projectId: string, version: CinemaModelVersion, signal: AbortSignal) {
  if (version.kind === 'glb') {
    const resource = await decodeLibraryMesh(await loadModelBytes(projectId, version.file, 'glb'), signal);
    return { root: resource.scene, groups: resource.groups, dispose: resource.dispose };
  }
  const scene = cinemaExample();
  scene.actors[0].parts = await loadModelShape(projectId, version);
  signal.throwIfAborted();
  const model = await buildCinemaActors(scene, signal);
  const materials = model.objects.map((mesh) => {
    const shading = mesh.material as THREE.ShaderMaterial;
    const converted = new THREE.MeshStandardMaterial({ color: shading.uniforms.paint.value,
      metalness: shading.name === 'alloy' ? 0.76 : 0.2, roughness: 0.45 });
    mesh.material = converted;
    return converted;
  });
  return { root: model.group, groups: new Map<string, THREE.Object3D>(),
    dispose() { materials.forEach((m) => m.dispose()); model.dispose(); } };
}

export function framePixels(frame: ModelFrame, maxEdge: number) {
  const ratio = MODEL_ASPECT[frame];
  return { width: Math.round(maxEdge * Math.min(1, ratio)), height: Math.round(maxEdge / Math.max(1, ratio)) };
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
  expanded: boolean, lost: () => void) {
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
  let options = initialModelView();
  function draw() {
    if (active) renderer.render(scene, camera);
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
  function apply(view: ModelView) {
    options = modelView(view);
    scene.background = expanded && options.background === 'studio' ? new THREE.Color(0xeeeeee) : null;
    positionModelCamera(camera, controls.target, center, size, options);
    controls.update();
    resize();
  }
  function focus(name: string, view?: ModelView) {
    const focus = resource.groups.get(name);
    active = !!focus || !name;
    canvas.hidden = !active;
    if (!active) return false;
    // Hide unnamed siblings too. Only rendering the selected children must not change their transforms.
    resource.root.traverse((o) => { if (o instanceof THREE.Mesh) o.visible = !focus; });
    focus?.traverse((o) => { if (o instanceof THREE.Mesh) o.visible = true; });
    resource.root.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(focus ?? resource.root);
    size = Math.max(...box.getSize(new THREE.Vector3()).toArray(), 0.0001);
    box.getCenter(center);
    controls.minDistance = size * 0.02;
    controls.maxDistance = size * 30;
    controls.cursor.copy(center);
    controls.maxTargetRadius = size * 60;
    apply(expanded ? view ?? initialModelView() : { ...initialModelView(), yaw: 2.173, polar: 1.234 });
    return true;
  }
  function capture(maxEdge: 512 | 1024 | 2048) {
    if (!active || !expanded || renderer.getContext().isContextLost()) throw new Error('3D viewport unavailable');
    const { width, height } = framePixels(options.frame, maxEdge);
    try {
      renderer.setDrawingBufferSize(width, height, 1);
      draw();
      const png = canvas.toDataURL('image/png');
      if (!png.startsWith('data:image/png;base64,') || renderer.getContext().isContextLost()) throw new Error('3D capture failed');
      return png;
    } finally { resize(); }
  }
  const observer = new ResizeObserver(resize);
  observer.observe(element);
  controls.addEventListener('change', draw);
  canvas.addEventListener('webglcontextlost', lost);
  function dispose() {
    active = false;
    canvas.removeEventListener('webglcontextlost', lost);
    observer.disconnect();
    controls.removeEventListener('change', draw);
    controls.dispose();
    resource.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
    canvas.remove();
  }
  return { focus, apply, read, capture, dispose };
}

export type ModelViewport = ReturnType<typeof mountModelViewport>;
