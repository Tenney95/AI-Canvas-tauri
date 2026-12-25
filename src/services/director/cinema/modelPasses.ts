import * as THREE from 'three';
import type { ModelDepth, ModelPass } from '../../../types/model3d';

export function cameraDepth(box: THREE.Box3, camera: THREE.PerspectiveCamera): ModelDepth {
  camera.updateMatrixWorld();
  const space = box.clone().applyMatrix4(camera.matrixWorldInverse);
  const pad = Math.max(camera.near, (space.max.z - space.min.z) * 0.01);
  const near = Math.max(camera.near, -space.max.z - pad);
  const far = Math.min(camera.far, -space.min.z + pad);
  if (!(near < far)) throw new Error('Model outside camera range');
  return { near, far, encoding: 'linear-camera-near-white' };
}

function depthMaterial({ near, far }: ModelDepth) {
  return new THREE.ShaderMaterial({
    uniforms: { zNear: { value: near }, zFar: { value: far } },
    vertexShader: `
      varying float cameraZ;
      void main() {
        vec4 eye = modelViewMatrix * vec4(position, 1.0);
        cameraZ = -eye.z;
        gl_Position = projectionMatrix * eye;
      }`,
    fragmentShader: `
      varying float cameraZ;
      uniform float zNear;
      uniform float zFar;
      void main() {
        float value = clamp((zFar - cameraZ) / (zFar - zNear), 0.0, 1.0);
        gl_FragColor = vec4(vec3(value), 1.0);
      }`,
  });
}

/** Keep hidden surfaces black in masks. Replacing materials rather than hiding occluders preserves depth testing. */
export function renderModelPass(scene: THREE.Scene, pass: ModelPass | 'highlight',
  selected: Set<THREE.Mesh> | undefined, depth: ModelDepth | undefined, render: () => void,
  highlightMaterials?: Map<string, THREE.Material>) {
  if (pass === 'color' || (pass === 'highlight' && !selected)) return render();
  if (pass === 'mask' && !selected?.size) throw new Error('Missing model selection');
  const original = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>();
  const materials = highlightMaterials ?? new Map<string, THREE.Material>();
  const background = scene.background;
  try {
    if (pass !== 'clay' && pass !== 'highlight') scene.background = new THREE.Color(0);
    scene.traverseVisible((mesh) => {
      if (!(mesh instanceof THREE.Mesh)) return;
      const active = !!selected?.has(mesh);
      if (pass === 'highlight' && !active) return;
      const side: THREE.Side = mesh.material.side;
      const key = [side, active].join('-');
      let replacement = materials.get(key);
      if (!replacement) {
        if (pass === 'clay') replacement = new THREE.MeshStandardMaterial({ roughness: 0.76 });
        else if (pass === 'depth' && depth) replacement = depthMaterial(depth);
        else if (pass === 'highlight') replacement = new THREE.MeshStandardMaterial({ color: 0x2dc3fc, emissive: 0x064563 });
        else replacement = new THREE.MeshBasicMaterial({ color: active || pass === 'outline' ? 0xffffff : 0 });
        replacement.side = side;
        materials.set(key, replacement);
      }
      original.set(mesh, mesh.material);
      mesh.material = replacement;
    });
    render();
  } finally {
    scene.background = background;
    original.forEach((material, mesh) => { mesh.material = material; });
    if (!highlightMaterials) materials.forEach((material) => material.dispose());
  }
}

export function traceSilhouette(data: Uint8ClampedArray, width: number, height: number) {
  const mask = new Uint8Array(width * height);
  for (let i = 0; i < mask.length; i++) mask[i] = data[i * 4] >= 128 ? 1 : 0;
  for (let i = 0; i < mask.length; i++) {
    const edge = (i % width > 0 && mask[i - 1] !== mask[i]) || (i % width < width - 1 && mask[i + 1] !== mask[i])
      || (i >= width && mask[i - width] !== mask[i]) || (i + width < mask.length && mask[i + width] !== mask[i]);
    data[i * 4] = data[i * 4 + 1] = data[i * 4 + 2] = edge ? 0 : 255;
    data[i * 4 + 3] = 255;
  }
}

export function outlinePng(source: HTMLCanvasElement) {
  const canvas = document.createElement('canvas');
  const { width, height } = source;
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas unavailable');
  ctx.drawImage(source, 0, 0);
  const image = ctx.getImageData(0, 0, width, height);
  traceSilhouette(image.data, width, height);
  ctx.putImageData(image, 0, 0);
  return canvas.toDataURL('image/png');
}
