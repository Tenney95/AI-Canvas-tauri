import * as THREE from 'three';

export const MAX_EDIT_BYTES = 24 * 1024 * 1024;
export const MAX_EDIT_TRIANGLES = 500_000;
const reject = (): never => { throw new Error('改几何需要单一、封闭、无贴图的三角网格'); };

/** Validate seams by position without welding, reindexing or rewriting the GLB sent to Meshy. */
export function verifyClosedMesh(mesh: THREE.Mesh | undefined) {
  if (!mesh || !mesh.visible) return reject();
  const { geometry } = mesh;
  const p = geometry.getAttribute('position');
  const index = geometry.getIndex();
  const n = index?.count ?? p.count;
  if (n < 12 || n % 3 || n / 3 > MAX_EDIT_TRIANGLES || p.count > MAX_EDIT_TRIANGLES * 3) return reject();
  const order = new Uint32Array(p.count);
  for (let i = 0; i < order.length; i++) order[i] = i;
  const compare = (a: number, b: number) => p.getX(a) - p.getX(b) || p.getY(a) - p.getY(b) || p.getZ(a) - p.getZ(b);
  order.sort(compare);
  const ids = new Uint32Array(p.count);
  let count = 0;
  for (let i = 0; i < order.length; i++) {
    if (i && compare(order[i - 1], order[i]) !== 0) count++;
    ids[order[i]] = count;
  }
  const edges = new Float64Array(n);
  const vertex = (i: number) => ids[index ? index.getX(i) : i];
  function pair(a: number, b: number) {
    if (a === b) return reject();
    return (Math.min(a, b) * p.count + Math.max(a, b)) * 2 + Number(a > b);
  }
  const a = new THREE.Vector3(), b = a.clone(), c = a.clone();
  let volume = 0;
  for (let i = 0; i < n; i += 3) {
    const first = vertex(i), second = vertex(i + 1), third = vertex(i + 2);
    edges[i] = pair(first, second);
    edges[i + 1] = pair(second, third);
    edges[i + 2] = pair(third, first);
    a.fromBufferAttribute(p, index ? index.getX(i) : i);
    b.fromBufferAttribute(p, index ? index.getX(i + 1) : i + 1).sub(a);
    c.fromBufferAttribute(p, index ? index.getX(i + 2) : i + 2).sub(a);
    b.cross(c);
    if (!b.lengthSq()) return reject();
    volume += a.dot(b);
  }
  if (!volume || !Number.isFinite(volume)) return reject();
  edges.sort();
  for (let i = 0; i < n; i += 2) {
    if (edges[i] % 2 !== 0 || edges[i + 1] !== edges[i] + 1) return reject();
  }
  return { mesh, triangles: n / 3 };
}

/** The overlay has three consecutive vertices per original triangle. Its order is the provider's source order. */
export function brushGeometry(mesh: THREE.Mesh, triangles: number) {
  const p = mesh.geometry.getAttribute('position');
  const ix = mesh.geometry.getIndex();
  const positions = new Float32Array(triangles * 9);
  const cells = new Uint16Array(triangles);
  const box = new THREE.Box3().setFromObject(mesh);
  const extent = Math.max(...box.getSize(new THREE.Vector3()).toArray());
  const center = box.getCenter(new THREE.Vector3());
  const cell = (x: number) => THREE.MathUtils.clamp(Math.floor(x * 16 / extent + 8), 0, 15);
  const point = new THREE.Vector3(), centroid = new THREE.Vector3();
  for (let i = 0; i < triangles; i++) {
    centroid.set(0, 0, 0);
    for (let j = i * 3; j < i * 3 + 3; j++) {
      point.fromBufferAttribute(p, ix ? ix.getX(j) : j).toArray(positions, j * 3);
      centroid.add(point);
    }
    centroid.divideScalar(3).applyMatrix4(mesh.matrixWorld).sub(center);
    cells[i] = cell(centroid.x) + 16 * cell(centroid.y) + 256 * cell(centroid.z);
  }
  return { positions, cells };
}

export function selectedFaces(pixels: Uint8Array, width: number, centerX: number, centerY: number,
  radius: number, triangles: number) {
  const result = new Set<number>();
  for (let p = 0; p < pixels.length; p += 4) {
    const id = pixels[p] + pixels[p + 1] * 256 + pixels[p + 2] * 65536 - 1;
    if (id < 0 || id >= triangles) continue;
    const dx = p / 4 % width - centerX, dy = Math.floor(p / 4 / width) - centerY;
    if (dx * dx + dy * dy <= radius * radius) result.add(id);
  }
  return result;
}

export function markCells(cells: Uint16Array, selection: Set<number>, values: Uint8Array) {
  const active = new Uint8Array(4096);
  for (const id of selection) active[cells[id]] = 1;
  let area = 0;
  for (let i = 0; i < cells.length; i++) {
    const flag = active[cells[i]] ? selection.has(i) ? 2 : 1 : 0;
    if (flag) area++;
    values[i * 3] = values[i * 3 + 1] = values[i * 3 + 2] = flag;
  }
  return area;
}
