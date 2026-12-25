import * as THREE from 'three';
import { parseRasterImageDimensions } from '../../rasterImageDimensions';

const invalid = (): never => { throw new Error('贴图仅支持限额内的内嵌 PNG 或 JPEG 基础色'); };
type Row = Record<string, unknown>;
type MapSlot = { image: Uint8Array; type: string; width: number; height: number; wrapS: THREE.Wrapping; wrapT: THREE.Wrapping };

function rows(value: unknown, max: number): Row[] {
  if (!Array.isArray(value) || value.length > max || value.some((v) => !v || typeof v !== 'object' || Array.isArray(v))) invalid();
  return value as Row[];
}

function index(id: unknown, limit: number) {
  return typeof id === 'number' && Number.isInteger(id) && id >= 0 && id < limit ? id : invalid();
}

function wrapping(n: unknown) {
  if (n === undefined || n === 10497) return THREE.RepeatWrapping;
  if (n === 33071) return THREE.ClampToEdgeWrapping;
  if (n === 33648) return THREE.MirroredRepeatWrapping;
  return invalid();
}

/** Preserve the native BIN chunk, changing only the JSON chunk. No geometry is re-indexed. */
export function withGlbJson(bytes: Uint8Array, bin: number, json: Row) {
  const encoded = new TextEncoder().encode(JSON.stringify(json));
  const n = Math.ceil(encoded.length / 4) * 4;
  const output = new Uint8Array(20 + n + bytes.length - bin);
  output.set(bytes.subarray(0, 20));
  const header = new DataView(output.buffer);
  header.setUint32(8, output.length, true);
  header.setUint32(12, n, true);
  output.fill(32, 20 + encoded.length, 20 + n);
  output.set(encoded, 20);
  output.set(bytes.subarray(bin), n + 20);
  return output;
}

/** Remove texture references before GLTFLoader, which must keep its unconditional URL rejection. */
export function prepareBaseMaps(bytes: Uint8Array, bin: number, json: Row, views: Row[]) {
  const images = rows(json.images ?? [], 4);
  const samplers = rows(json.samplers ?? [], 4);
  const textures = rows(json.textures ?? [], 4);
  let pixels = 0;
  const slots: MapSlot[] = textures.map((texture) => {
    const image = images[index(texture.source, images.length)];
    const v = views[index(image.bufferView, views.length)];
    const type = image.mimeType;
    if (v.byteStride !== undefined || typeof v.byteLength !== 'number' || v.byteLength > 12 * 1024 * 1024) return invalid();
    const start = bin + 8 + Number(v.byteOffset ?? 0);
    const data = bytes.subarray(start, start + v.byteLength);
    if (!(type === 'image/png' && data[0] === 0x89 && data[1] === 0x50
      || type === 'image/jpeg' && data[0] === 0xff && data[1] === 0xd8)) return invalid();
    const size = parseRasterImageDimensions(data);
    if (!size || size.width > 4096 || size.height > 4096 || (pixels += size.width * size.height) > 16_777_216) return invalid();
    const sampler = texture.sampler === undefined ? {} : samplers[index(texture.sampler, samplers.length)];
    return { image: data, type, ...size, wrapS: wrapping(sampler.wrapS), wrapT: wrapping(sampler.wrapT) };
  });
  const mapped = new Set<number>();
  const used = new Set<number>();
  rows(json.materials ?? [], 512).forEach((material, i) => {
    const pbr = material.pbrMetallicRoughness as Row | undefined;
    if (pbr?.baseColorTexture === undefined) return;
    const map = pbr.baseColorTexture as Row;
    if (!map || (map.texCoord ?? 0) !== 0) return invalid();
    const slot = index(map.index, slots.length);
    material.extras = { canvasMapSlot: slot };
    delete pbr.baseColorTexture;
    mapped.add(i);
    used.add(slot);
  });
  if (used.size !== textures.length || new Set(textures.map((t) => t.source)).size !== images.length) return invalid();
  delete json.images;
  delete json.samplers;
  delete json.textures;
  return { slots, mapped, data: slots.length ? withGlbJson(bytes, bin, json) : bytes };
}

export async function loadBaseMaps(slots: MapSlot[], signal: AbortSignal, maps: THREE.Texture[]) {
  for (const { image, type, width, height, wrapS, wrapT } of slots) {
    signal.throwIfAborted();
    const bitmap = await createImageBitmap(new Blob([Uint8Array.from(image)], { type }),
      { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
    if (bitmap.width !== width || bitmap.height !== height || signal.aborted) {
      bitmap.close();
      signal.throwIfAborted();
      return invalid();
    }
    const map = new THREE.Texture(bitmap);
    maps.push(map);
    map.flipY = false;
    map.wrapS = wrapS;
    map.wrapT = wrapT;
    map.colorSpace = THREE.SRGBColorSpace;
    map.needsUpdate = true;
  }
}
