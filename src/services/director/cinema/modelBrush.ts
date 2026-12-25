import * as THREE from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { brushGeometry, markCells, selectedFaces, verifyClosedMesh } from './modelTopology';

export type BrushMode = 'orbit' | 'paint' | 'erase';
export interface BrushCount { selected: number; area: number; total: number }

/** Render face IDs into a private depth-tested buffer. A stroke only selects visible triangles. */
export function createModelBrush(source: THREE.Mesh | undefined, camera: THREE.PerspectiveCamera,
  renderer: THREE.WebGLRenderer, controls: OrbitControls, draw: () => void, notify: (next: BrushCount) => void) {
  const { mesh, triangles } = verifyClosedMesh(source);
  if (Array.isArray(mesh.material)) throw new Error('改几何需要单一、封闭、无贴图的三角网格');
  const { positions, cells } = brushGeometry(mesh, triangles);
  const flags = new THREE.BufferAttribute(new Uint8Array(triangles * 3), 1).setUsage(THREE.DynamicDrawUsage);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('flag', flags);
  const side: THREE.Side = mesh.material.side;
  const surface = new THREE.ShaderMaterial({
    side, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
    vertexShader: `
      attribute float flag;
      varying float mark;
      void main() {
        mark = flag;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: `
      varying float mark;
      void main() {
        if (mark < 0.5) discard;
        gl_FragColor = mark > 1.5 ? vec4(0.05,0.78,1.,0.88) : vec4(1.,0.68,0.08,0.50);
      }`,
  });
  const overlay = new THREE.Mesh(geometry, surface);
  overlay.renderOrder = 1;
  mesh.add(overlay);
  const picking = new THREE.ShaderMaterial({
    side, blending: THREE.NoBlending,
    vertexShader: `
      varying vec3 pick;
      void main() {
        int id = gl_VertexID / 3 + 1;
        pick = vec3(float(id & 255), float((id >> 8) & 255), float((id >> 16) & 255)) / 255.0;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: `
      varying vec3 pick;
      void main() { gl_FragColor = vec4(pick, 1.0); }`,
  });
  const pickScene = new THREE.Scene();
  pickScene.background = new THREE.Color(0);
  const ids = new THREE.Mesh(geometry, picking);
  ids.matrixAutoUpdate = false;
  ids.matrix.copy(mesh.matrixWorld);
  pickScene.add(ids);
  const target = new THREE.WebGLRenderTarget(1, 1, { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
  const canvas = renderer.domElement;
  const cursor = canvas.ownerDocument.createElement('span');
  cursor.className = 'model-brush-cursor';
  cursor.setAttribute('aria-hidden', 'true');
  cursor.hidden = true;
  canvas.after(cursor);
  const selection = new Set<number>();
  let mode: BrushMode = 'orbit', radius = 14, stroke: number | undefined;
  let dirty = true, disposed = false, frame: number | undefined;
  function invalidate() { dirty = true; }
  function publish() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    const area = markCells(cells, selection, flags.array as Uint8Array);
    flags.needsUpdate = true;
    notify({ selected: selection.size, area, total: triangles });
    draw();
  }
  function hideCursor() { cursor.hidden = true; }
  function paint(event: PointerEvent) {
    if (disposed || mode === 'orbit' || !event.isPrimary) return;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const cx = event.clientX - rect.left, cy = event.clientY - rect.top;
    cursor.hidden = cx < 0 || cy < 0 || cx > rect.width || cy > rect.height;
    if (!cursor.hidden) cursor.style.transform =
      `translate(${canvas.offsetLeft + cx - radius}px,${canvas.offsetTop + cy - radius}px)`;
    if (event.pointerId !== stroke) return;
    const scale = Math.min(2, 2048 / Math.max(rect.width, rect.height));
    const w = Math.max(1, Math.round(rect.width * scale)), h = Math.max(1, Math.round(rect.height * scale));
    if (dirty || w !== target.width || h !== target.height) {
      const previous = renderer.getRenderTarget();
      try {
        target.setSize(w, h);
        renderer.setRenderTarget(target);
        renderer.render(pickScene, camera);
        dirty = false;
      } finally { renderer.setRenderTarget(previous); }
    }
    const x = Math.floor(cx * scale);
    const y = h - 1 - Math.floor(cy * scale);
    const r = Math.ceil(radius * scale);
    const left = Math.max(0, x - r), bottom = Math.max(0, y - r);
    const width = Math.min(w, x + r + 1) - left, height = Math.min(h, y + r + 1) - bottom;
    if (width <= 0 || height <= 0) return;
    const pixels = new Uint8Array(width * height * 4);
    renderer.readRenderTargetPixels(target, left, bottom, width, height, pixels);
    const before = selection.size;
    for (const id of selectedFaces(pixels, width, x - left, y - bottom, r, triangles)) {
      if (mode === 'erase') selection.delete(id);
      else selection.add(id);
    }
    if (selection.size !== before && frame === undefined) frame = requestAnimationFrame(publish);
  }
  function start(event: PointerEvent) {
    if (mode === 'orbit' || event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    canvas.setPointerCapture(event.pointerId);
    stroke = event.pointerId;
    paint(event);
  }
  function stop(event: PointerEvent) {
    if (event.pointerId !== stroke) return;
    stroke = undefined;
    if (frame !== undefined) publish();
    if (event.pointerType !== 'mouse') hideCursor();
  }
  function configure(next: BrushMode, pixels: number) {
    if (disposed) return;
    mode = next;
    radius = THREE.MathUtils.clamp(pixels, 2, 60);
    controls.enabled = mode === 'orbit';
    canvas.classList.toggle('model-brush-active', mode !== 'orbit');
    hideCursor();
    cursor.classList.toggle('model-brush-cursor--erase', mode === 'erase');
    cursor.style.width = cursor.style.height = radius * 2 + 'px';
    stroke = undefined;
    dirty = true;
  }
  controls.addEventListener('change', invalidate);
  canvas.addEventListener('pointerdown', start);
  canvas.addEventListener('pointermove', paint);
  canvas.addEventListener('pointerleave', hideCursor);
  canvas.addEventListener('pointerup', stop);
  canvas.addEventListener('pointercancel', stop);
  canvas.addEventListener('lostpointercapture', stop);
  function dispose() {
    if (disposed) return;
    configure('orbit', radius);
    disposed = true;
    if (frame !== undefined) cancelAnimationFrame(frame);
    cursor.remove();
    controls.removeEventListener('change', invalidate);
    canvas.removeEventListener('pointerdown', start);
    canvas.removeEventListener('pointermove', paint);
    canvas.removeEventListener('pointerleave', hideCursor);
    canvas.removeEventListener('pointerup', stop);
    canvas.removeEventListener('pointercancel', stop);
    canvas.removeEventListener('lostpointercapture', stop);
    overlay.removeFromParent();
    geometry.dispose();
    surface.dispose();
    picking.dispose();
    target.dispose();
    selection.clear();
    draw();
  }
  return { configure, dispose, triangles, faces: () => [...selection].sort((a, b) => a - b),
    clear() { if (!disposed) { selection.clear(); publish(); } } };
}
export type ModelBrush = ReturnType<typeof createModelBrush>;
