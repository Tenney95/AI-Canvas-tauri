import { isLocalMediaUrl } from '../../../utils/mediaUrl';
import { bytePartsToBase64Async } from '../../fs/core';
import { createMediaDataUrlBudget, readFileToDataUrl } from '../../fs/mediaDataUrlRead';
import { decodeDataUrlBytesAsync, MEDIA_DATA_URL_BYTE_LIMITS, sha256BytesHex } from '../../mediaDataUrl';
import { parseRasterImageDimensions } from '../../rasterImageDimensions';
import type { ModelProfile } from './catalog';

const invalid = (): never => { throw new Error('图片尺寸或格式不符合建模要求'); };
const maxBytes = MEDIA_DATA_URL_BYTE_LIMITS.image;
const maxPixels = 32_000_000;

export interface ModelImageReview {
  dataUrl: string;
  width: number;
  height: number;
  bytes: number;
  digest: string;
  resized: boolean;
}

function encode(canvas: HTMLCanvasElement, type: string) {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('图片尺寸或格式不符合建模要求')), type, 0.94);
  });
}

/** Only reduce an oversized local raster. Preserve aspect ratio and alpha, never write over the source. */
async function fit(bytes: Uint8Array, type: string, profile: ModelProfile, signal: AbortSignal) {
  signal.throwIfAborted();
  const bitmap = await createImageBitmap(new Blob([Uint8Array.from(bytes)], { type }));
  try {
    signal.throwIfAborted();
    const { width, height } = bitmap;
    if (!width || !height || width * height > maxPixels) return invalid();
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) return invalid();
    let scale = Math.min(1, profile.maxSide / Math.max(width, height));
    for (let i = 0; i < 6; i++) {
      const w = Math.floor(width * scale), h = Math.floor(height * scale);
      if (Math.min(w, h) < profile.minSide) return invalid();
      canvas.width = w;
      canvas.height = h;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bitmap, 0, 0, w, h);
      const blob = await encode(canvas, type === 'image/jpeg' ? type : 'image/png');
      signal.throwIfAborted();
      if (blob.size > 0 && blob.size <= profile.maxImageBytes) {
        const result = new Uint8Array(await blob.arrayBuffer());
        const dataUrl = 'data:' + blob.type + ';base64,' + await bytePartsToBase64Async([result], signal);
        return { dataUrl, width: w, height: h, bytes: blob.size, digest: await sha256BytesHex(result), resized: true };
      }
      scale *= Math.min(0.82, Math.sqrt(profile.maxImageBytes / blob.size) * 0.94);
    }
    return invalid();
  } finally { bitmap.close(); }
}

async function readImage(profile: ModelProfile, url: string, signal: AbortSignal): Promise<ModelImageReview> {
  if (!isLocalMediaUrl(url)) return invalid();
  const dataUrl = await readFileToDataUrl(url, { signal, kind: 'image',
    dataUrlBudget: createMediaDataUrlBudget('三维建模参考图', maxBytes) });
  if (!dataUrl || !/^data:image\/(?:jpeg|jpg|png|webp);base64,/i.test(dataUrl)) throw new Error('请选择本地 PNG、JPEG 或 WebP 图片');
  const bytes = await decodeDataUrlBytesAsync(dataUrl, { maxBytes, signal });
  const size = parseRasterImageDimensions(bytes);
  const type = bytes[0] === 0x89 && bytes[1] === 0x50 ? 'image/png'
    : bytes[0] === 0xff && bytes[1] === 0xd8 ? 'image/jpeg'
    : String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP'
      ? 'image/webp' : undefined;
  if (!type || !size || size.width * size.height > maxPixels || Math.max(size.width, size.height) > 12000
    || Math.min(size.width, size.height) < profile.minSide) return invalid();
  if (bytes.length > profile.maxImageBytes || Math.max(size.width, size.height) > profile.maxSide) {
    return fit(bytes, type, profile, signal);
  }
  return { dataUrl: 'data:' + type + ';base64,' + dataUrl.slice(dataUrl.indexOf(',') + 1),
    ...size, bytes: bytes.length, digest: await sha256BytesHex(bytes), resized: false };
}

/** Bound peak memory by decoding one reference at a time. No image or digest is written to a receipt. */
export async function reviewModelImages(profile: ModelProfile, urls: string[], signal: AbortSignal) {
  if (urls.length > (profile.maxImages ?? 1)) return invalid();
  const images: ModelImageReview[] = [];
  for (const url of urls) {
    signal.throwIfAborted();
    const image = await readImage(profile, url, signal);
    if (images.some((row) => row.digest === image.digest)) throw new Error('请使用不同视角的图片');
    images.push(image);
  }
  return images;
}
