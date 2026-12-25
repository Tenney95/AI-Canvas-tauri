export function fixture(change: Record<string, unknown> = {}, badIndex = false, extra?: Uint8Array) {
  const length = extra ? 44 + extra.byteLength : 42;
  const padded = Math.ceil(length / 4) * 4;
  const json = {
    asset: { version: '2.0' }, buffers: [{ byteLength: length }],
    bufferViews: [{ buffer: 0, byteLength: 36 }, { buffer: 0, byteOffset: 36, byteLength: 6 }],
    accessors: [
      { bufferView: 0, type: 'VEC3', componentType: 5126, count: 3, min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: 1, type: 'SCALAR', componentType: 5123, count: 3 },
    ],
    nodes: [{ children: [1] }, { name: '左前轮', children: [2], translation: [4, 0, 0] }, { mesh: 0 }],
    scene: 0, scenes: [{ nodes: [0] }], meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    ...change,
  };
  const data = new TextEncoder().encode(JSON.stringify(json));
  const n = Math.ceil(data.length / 4) * 4;
  const glb = new Uint8Array(n + 28 + padded);
  new Uint32Array(glb.buffer, 0, 5).set([0x46546c67, 2, glb.length, n, 0x4e4f534a]);
  glb.fill(32, 20, 20 + n);
  glb.set(data, 20);
  new Uint32Array(glb.buffer, 20 + n, 2).set([padded, 0x004e4942]);
  new Float32Array(glb.buffer, 28 + n, 9).set([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  new Uint16Array(glb.buffer, 64 + n, 3).set([0, 1, badIndex ? 3 : 2]);
  if (extra) glb.set(extra, 72 + n);
  return glb;
}

export function closedFixture(change: Record<string, unknown> = {}) {
  const bytes = fixture({
    nodes: [{ mesh: 0 }],
    bufferViews: [{ buffer: 0, byteLength: 48 }, { buffer: 0, byteOffset: 48, byteLength: 24 }],
    accessors: [
      { bufferView: 0, type: 'VEC3', componentType: 5126, count: 4, min: [0, 0, 0], max: [1, 1, 1] },
      { bufferView: 1, type: 'SCALAR', componentType: 5123, count: 12 },
    ], ...change,
  }, false, new Uint8Array(28));
  new Float32Array(bytes.buffer, bytes.length - 72, 12).set([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]);
  new Uint16Array(bytes.buffer, bytes.length - 24, 12).set([0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3]);
  return bytes;
}

export function textureFixture(change: Record<string, unknown> = {}, side = 1) {
  const data = new Uint8Array(48);
  data.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82], 24);
  new DataView(data.buffer).setUint32(40, side);
  new DataView(data.buffer).setUint32(44, side);
  return fixture({
    bufferViews: [{ buffer: 0, byteLength: 36 }, { buffer: 0, byteOffset: 36, byteLength: 6 },
      { buffer: 0, byteOffset: 44, byteLength: 24 }, { buffer: 0, byteOffset: 68, byteLength: 24 }],
    accessors: [
      { bufferView: 0, type: 'VEC3', componentType: 5126, count: 3, min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: 1, type: 'SCALAR', componentType: 5123, count: 3 },
      { bufferView: 2, type: 'VEC2', componentType: 5126, count: 3 },
    ],
    images: [{ bufferView: 3, mimeType: 'image/png' }], textures: [{ source: 0 }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 2 }, indices: 1, material: 0 }] }],
    ...change,
  }, false, data);
}
