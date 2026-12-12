import { t } from '../../../../../i18n';
import { fetchImageForCrop } from '../../../../../services/fileService';
import { readRasterImageDimensions, type RasterImageDimensions } from '../../../../../services/rasterImageDimensions';
import { assertEditorSourceBudget, getEditorSourceBudgetError } from '../imageResourceBudget';
import { loadSafeImage } from '../imageUtils';

// Only the resize operation may read an 8K original. The composer retains the smaller PNG.
const MAX_INPUT_BYTES = 128 * 1024 * 1024;
const MAX_INPUT_PIXELS = 8192 * 8192;
const MAX_INPUT_EDGE = 22528; // 8:1 at Google's area-based 8K setting
const WORKING_EDGE = 2048;

const copyError = () => new RangeError(t('无法创建大图工作副本，请先缩小图片后重试'));

async function readComposerSource(src: string): Promise<Blob> {
  const response = await fetch(await fetchImageForCrop(src));
  if (!response.ok) throw new Error(t('图片读取失败：HTTP {status}', { status: response.status }));
  if (!response.body || Number(response.headers.get('content-length')) > MAX_INPUT_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw copyError();
  }
  // An absent or compressed Content-Length cannot enforce the actual byte budget.
  let bytes = 0;
  const bounded = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > MAX_INPUT_BYTES) throw copyError();
      controller.enqueue(chunk);
    },
  }));
  return new Response(bounded, { headers: response.headers }).blob();
}

async function resizeToPng(blob: Blob, { width, height }: RasterImageDimensions): Promise<Blob> {
  const canvas = document.createElement('canvas');
  const bitmap = await createImageBitmap(blob, {
    resizeWidth: width, resizeHeight: height, resizeQuality: 'high', imageOrientation: 'from-image',
  });
  try {
    if (bitmap.width !== width || bitmap.height !== height) throw copyError();
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { alpha: true });
    if (!ctx) throw copyError();
    ctx.drawImage(bitmap, 0, 0);
    const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!png) throw copyError();
    return png;
  } finally {
    bitmap.close();
    canvas.width = canvas.height = 1;
  }
}

/** For a working copy the caller owns the returned URL. The original URL always stays with its owner. */
export async function loadComposerImageSource(
  src: string,
  beforeDecode: (dimensions: RasterImageDimensions) => void,
): Promise<{ image: HTMLImageElement; src: string; originalSize?: RasterImageDimensions }> {
  const blob = await readComposerSource(src);
  const originalSize = await readRasterImageDimensions(blob);
  if (!originalSize || !getEditorSourceBudgetError(originalSize.width, originalSize.height)) {
    // Reuse the checked bytes, including for remote sources. Only loadSafeImage decodes them.
    const url = URL.createObjectURL(blob);
    try {
      return { image: await loadSafeImage(url, { label: '合成器源图', beforeDecode }), src };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  const edge = Math.max(originalSize.width, originalSize.height);
  if (edge > MAX_INPUT_EDGE || originalSize.width * originalSize.height > MAX_INPUT_PIXELS
    || typeof createImageBitmap !== 'function') throw copyError();
  const scale = WORKING_EDGE / edge;
  const size = {
    width: Math.max(1, Math.round(originalSize.width * scale)),
    height: Math.max(1, Math.round(originalSize.height * scale)),
  };
  assertEditorSourceBudget(size.width, size.height);
  beforeDecode(size);
  const url = URL.createObjectURL(await resizeToPng(blob, size));
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return { image, src: url, originalSize };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}
