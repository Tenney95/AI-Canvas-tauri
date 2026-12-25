export function fixture(change: Record<string, unknown> = {}, badIndex = false) {
  const json = {
    asset: { version: '2.0' }, buffers: [{ byteLength: 42 }],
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
  const glb = new Uint8Array(n + 28 + 44);
  new Uint32Array(glb.buffer, 0, 5).set([0x46546c67, 2, glb.length, n, 0x4e4f534a]);
  glb.fill(32, 20, 20 + n);
  glb.set(data, 20);
  new Uint32Array(glb.buffer, 20 + n, 2).set([44, 0x004e4942]);
  new Float32Array(glb.buffer, 28 + n, 9).set([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  new Uint16Array(glb.buffer, 64 + n, 3).set([0, 1, badIndex ? 3 : 2]);
  return glb;
}
