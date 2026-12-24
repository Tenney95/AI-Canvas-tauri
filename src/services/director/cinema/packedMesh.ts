/** Lossless little-endian float32 streams and delta-encoded indices for the fixed local renderer. */
import type { BufferGeometry } from 'three';
import { MODEL_LIMITS } from '../../../types/cinemaLibrary';

const invalid = (): never => { throw new Error('精渲网格无效'); };

function base64(bytes: Uint8Array) {
  const chunks: string[] = [];
  // Each non-final chunk is divisible by three, so no padding occurs between chunks.
  for (let i = 0; i < bytes.length; i += 0x6000) {
    chunks.push(btoa(String.fromCharCode(...bytes.subarray(i, i + 0x6000))));
  }
  return chunks.join('');
}

export async function packCinemaMesh(geometry: BufferGeometry, signal: AbortSignal) {
  signal.throwIfAborted();
  const position = geometry.getAttribute('position'), normal = geometry.getAttribute('normal');
  const vertices = position.count;
  const indices = geometry.index;
  const elements = indices?.count ?? vertices;
  const triangles = elements / 3;
  if (vertices < 3 || vertices > MODEL_LIMITS.vertices || !normal || normal.count !== vertices
    || !Number.isInteger(triangles) || triangles < 1 || triangles > MODEL_LIMITS.triangles) return invalid();
  // Store byte planes separately so adjacent floats with similar exponents compress together.
  const raw = new Uint8Array((vertices * 6 + elements) * 4);
  const cell = new DataView(new ArrayBuffer(4));
  function put(offset: number, index: number, size: number, bits: number) {
    raw[offset + index] = bits;
    raw[offset + index + size] = bits >>> 8;
    raw[offset + index + size * 2] = bits >>> 16;
    raw[offset + index + size * 3] = bits >>> 24;
  }
  for (const attribute of [position, normal]) {
    const offset = attribute === position ? 0 : vertices * 12;
    const limit = attribute === position ? 1024 : 1.0001;
    for (let i = 0; i < vertices; i++) for (let j = 0; j < 3; j++) {
      const value = attribute.getComponent(i, j);
      if (!(Math.abs(value) <= limit)) return invalid();
      cell.setFloat32(0, value, true);
      put(offset, i * 3 + j, vertices * 3, cell.getUint32(0, true));
    }
  }
  let last = 0;
  for (let i = 0; i < elements; i++) {
    const value = indices ? indices.getX(i) : i;
    if (!Number.isInteger(value) || value < 0 || value >= vertices) return invalid();
    put(vertices * 24, i, elements, value - last);
    last = value;
  }
  const stream = new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate'), { signal });
  const bytes = await new Response(stream).arrayBuffer();
  signal.throwIfAborted();
  return { vertices, triangles, deflate: base64(new Uint8Array(bytes)) };
}
