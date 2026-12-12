import type { ShapeConfig } from 'konva/lib/Shape';
import { getEditorSourceBudgetError } from '../imageResourceBudget';

interface ComposerAlpha {
  bounds: { x: number; y: number; width: number; height: number };
  hitFunc?: ShapeConfig['hitFunc'];
}

// 复制和撤销共享同一张已解码的图片。换图或释放历史后不再持有旧掩码。
const masks = new WeakMap<HTMLImageElement, ComposerAlpha | undefined>();
const STRIP_PIXELS = 256 * 1024; // 临时画布与单次读取各不超过 1 MiB。
const MAX_HIT_RUNS = 16 * 1024; // 每段 3 个 Uint16，常驻最多 96 KiB。

/** 命中区域使用裁剪框内的局部坐标。旋转、翻转和视口缩放由 Konva 统一处理。 */
function createHitFunc(runs: Uint16Array, left: number, top: number): ComposerAlpha['hitFunc'] {
  return (context, shape) => {
    context.beginPath();
    for (let i = 0; i < runs.length; i += 3) {
      context.rect(runs[i] - left, runs[i + 1] - top, runs[i + 2], 1);
    }
    context.fillStrokeShape(shape);
  };
}

function readAlpha(image: HTMLImageElement): ComposerAlpha | undefined {
  const { naturalWidth: width, naturalHeight: height } = image;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || getEditorSourceBudgetError(width, height)) return;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = Math.min(height, Math.floor(STRIP_PIXELS / width));
  try {
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return;
    let left = width, top = height, right = 0, bottom = 0, pixels = 0;
    let runs: number[] | undefined = [];
    for (let y = 0; y < height; y += canvas.height) {
      const rows = Math.min(canvas.height, height - y);
      context.clearRect(0, 0, width, rows);
      context.drawImage(image, 0, y, width, rows, 0, 0, width, rows);
      const { data } = context.getImageData(0, 0, width, rows);
      for (let row = 0; row < rows; row++) {
        const alpha = row * width * 4 + 3;
        let start = -1;
        for (let x = 0; x <= width; x++) {
          // 连最淡的阴影也要保留。行尾的哨兵使最后一个像素也能结算。
          if (x < width && data[alpha + x * 4] > 0) {
            if (start < 0) start = x;
          } else if (start >= 0) {
            left = Math.min(left, start);
            top = Math.min(top, y + row);
            right = Math.max(right, x);
            bottom = y + row + 1;
            pixels += x - start;
            // 极碎的噪点仍计算准确边界，命中退回主体矩形，限制每次重绘的路径开销。
            if (runs && runs.length >= MAX_HIT_RUNS * 3) runs = undefined;
            runs?.push(start, y + row, x - start);
            start = -1;
          }
        }
      }
    }
    if (pixels === width * height) return;
    if (!pixels) return { bounds: { x: 0, y: 0, width, height }, hitFunc: () => {} };
    const bounds = { x: left, y: top, width: right - left, height: bottom - top };
    if (!runs || pixels === bounds.width * bounds.height) return { bounds };
    return { bounds, hitFunc: createHitFunc(new Uint16Array(runs), left, top) };
  } finally {
    canvas.width = canvas.height = 1;
  }
}

/** 仅在分层图解码后调用一次。受跨域限制或不支持像素读取时沿用原图矩形。 */
export function prepareComposerAlpha(image: HTMLImageElement): void {
  if (masks.has(image) || typeof document === 'undefined') return;
  try {
    masks.set(image, readAlpha(image));
  } catch {
    masks.set(image, undefined);
  }
}

export function getComposerAlpha(image: HTMLImageElement): ComposerAlpha | undefined {
  return masks.get(image);
}
