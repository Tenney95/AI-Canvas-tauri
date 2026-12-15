import { DEFAULT_FRAME_REFRACTION } from '../../../services/appearance/appearanceDefaults';
import type { AppearanceWindowFrame } from '../../../types';

export type FrameScene = 'waves' | 'icons' | 'lines';
type Bounds = { x: number; y: number; width: number; height: number };
const SCALE = 2;
// Draw beyond the crop so even a 16px rim at 140% can bend the pattern at the edge.
const MARGIN = 72;
const clamp = (v: number, max: number) => Math.max(0, Math.min(max, v));

// Only the preview's own drawing is used as a texture. Never read a window or DOM snapshot.
function drawScene(ctx: CanvasRenderingContext2D, scene: FrameScene, w: number, h: number) {
  const style = getComputedStyle(document.documentElement);
  const ink = (token: string) => `rgb(${style.getPropertyValue('--tw-' + token)})`;
  const sky = ink('sky-300');
  const blue = ink('indigo-600');
  const warm = ink('orange-400');
  const light = ink('indigo-50');
  const fill = ctx.createLinearGradient(0, h, w * 0.72, 0);
  fill.addColorStop(0, blue);
  fill.addColorStop(0.35, scene === 'waves' ? ink('cyan-500') : ink('blue-500'));
  if (scene === 'waves') {
    fill.addColorStop(0.48, sky);
    fill.addColorStop(0.53, warm);
    fill.addColorStop(0.67, ink('pink-500'));
  }
  fill.addColorStop(1, blue);
  ctx.fillStyle = fill;
  ctx.fillRect(0, 0, w, h);
  if (scene !== 'icons') {
    const step = scene === 'waves' ? 13 : 19;
    for (let i = -1; i * step < w + h + step; i++) {
      const x = i * step;
      const accent = scene === 'lines' && i % 5 === 0;
      ctx.strokeStyle = accent ? warm : light;
      ctx.lineWidth = accent ? 4 : scene === 'lines' ? 2 : 1.2;
      ctx.globalAlpha = scene === 'waves' ? 0.7 : 1;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      if (scene === 'lines') ctx.lineTo(x - h * 0.8, h);
      else ctx.bezierCurveTo(x - h * 0.6, h * 0.35, x - h, h * 0.4, x - h * 0.65, h);
      ctx.stroke();
    }
    return;
  }

  const colors = [ink('sky-400'), ink('pink-500'), ink('emerald-500'), warm];
  for (let row = 0; row * 66 < h + 28; row++) {
    for (let col = 0; col * 66 < w + 28; col++) {
      const kind = (col + 2 * row) % colors.length;
      ctx.save();
      ctx.translate(col * 66 + 34, row * 66 + 18);
      ctx.rotate(-0.13);
      ctx.beginPath();
      ctx.roundRect(-24, -24, 48, 48, 12);
      ctx.fillStyle = colors[kind];
      ctx.fill();
      ctx.fillStyle = ctx.strokeStyle = light;
      ctx.lineWidth = 2.6;
      ctx.lineJoin = 'round';
      if (kind === 0) {
        ctx.strokeRect(-12, -10, 24, 20);
        ctx.stroke(new Path2D('M-10 6 L-4 -1 L0 4 L6 -4 L12 3'));
      } else if (kind === 1) {
        ctx.fill(new Path2D('M-7 -11 L11 0 L-7 11 Z'));
      } else if (kind === 2) {
        for (let i = -2; i <= 2; i++) {
          const bar = 12 - Math.abs(i) * 3;
          ctx.fillRect(i * 5 - 1.5, -bar, 3, bar * 2);
        }
      } else {
        ctx.beginPath();
        ctx.arc(0, 0, 7, 0, Math.PI * 2);
        ctx.fill();
        for (let i = 0; i < 8; i++) {
          ctx.rotate(Math.PI / 4);
          ctx.fillRect(-1, 10, 2, 4);
        }
      }
      ctx.restore();
    }
  }
}

/** Signed distance and outward normal. The straight inner section also covers radius < width. */
export function frameProfile(px: number, py: number, halfW: number, halfH: number, radius: number, width: number) {
  const ax = Math.abs(px) - halfW + radius;
  const ay = Math.abs(py) - halfH + radius;
  const cx = Math.max(0, ax);
  const cy = Math.max(0, ay);
  const length = cx && cy ? Math.hypot(cx, cy) : cx + cy;
  const depth = radius - length - Math.min(0, Math.max(ax, ay));
  if (depth < 0 || depth > width) return null;
  const nx = Math.sign(px) * (length ? cx / length : Number(ax >= ay));
  const ny = Math.sign(py) * (length ? cy / length : Number(ax < ay));
  const t = depth / width;
  const height = Math.sqrt(4 * t * (1 - t));
  // The incidence angle starts flat at the outside seam, then steepens towards the panel.
  const sinI = 0.945 * t ** 1.55;
  const deviation = Math.asin(sinI) - Math.asin(sinI / 1.46);
  const offset = Math.tan(deviation) * (5.1 * width + 1) * (0.82 + 0.18 * height);
  const key = -0.52 * nx - 0.854 * ny;
  const shine = 0.032 + (0.13 + 0.57 * Math.max(0, key) ** 2) * Math.exp(-depth * 2.4)
    + (0.06 + 0.29 * Math.max(0, -key)) * Math.exp(-(width - depth) * 2.6)
    + 0.065 * Math.max(0, key) * (1 - height);
  return { dx: nx * offset, dy: ny * offset, shine, gain: (1 - shine) * (0.99 - 0.17 * Math.exp(-((t - 0.8) ** 2) / 0.028)) };
}

function sample(image: ImageData, x: number, y: number, channel: number) {
  const u = clamp(x, image.width - 1.001);
  const v = clamp(y, image.height - 1.001);
  const ix = Math.floor(u);
  const iy = Math.floor(v);
  const a = (iy * image.width + ix) * 4 + channel;
  const b = a + image.width * 4;
  const data = image.data;
  return (data[a] + (u - ix) * (data[a + 4] - data[a])) * (1 - v + iy)
    + (data[b] + (u - ix) * (data[b + 4] - data[b])) * (v - iy);
}

/** Cache the unmodified picture and the softly blurred layer across drag events. */
export function createFramePainter(canvas: HTMLCanvasElement, detail: HTMLCanvasElement) {
  const ctx = canvas.getContext('2d');
  const zoom = detail.getContext('2d');
  const back = document.createElement('canvas');
  const surface = back.getContext('2d', { willReadFrequently: true });
  if (!ctx || !zoom || !surface) return null;

  let previous = '';
  let geometry = '';
  let points: (NonNullable<ReturnType<typeof frameProfile>> & { x: number; y: number })[] = [];
  let base: ImageData;
  let texture: ImageData;
  let output: ImageData;
  return (scene: FrameScene, frame: AppearanceWindowFrame, box: Bounds, strength: number) => {
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return;
    const theme = document.documentElement;
    const blur = theme.hasAttribute('data-performance-mode') ? 0 : frame.blur;
    const key = [w, h, scene, blur, theme.dataset.theme].join('/');
    if (key !== previous) {
      canvas.width = w * SCALE;
      canvas.height = h * SCALE;
      back.width = (w + MARGIN * 2) * SCALE;
      back.height = (h + MARGIN * 2) * SCALE;
      surface.save();
      surface.scale(SCALE, SCALE);
      drawScene(surface, scene, back.width / SCALE, back.height / SCALE);
      surface.restore();
      base = surface.getImageData(MARGIN * SCALE, MARGIN * SCALE, canvas.width, canvas.height);
      if (blur) {
        // As on the desktop, mix in frost instead of blurring away the whole picture.
        surface.save();
        surface.filter = `blur(${blur * SCALE * 0.5}px)`;
        surface.globalAlpha = Math.sqrt(blur / 48);
        surface.drawImage(back, 0, 0);
        surface.restore();
      }
      texture = surface.getImageData(0, 0, back.width, back.height);
      output = ctx.createImageData(canvas.width, canvas.height);
      previous = key;
    }

    output.data.set(base.data);
    const radius = Math.min(box.width / 2, box.height / 2, frame.radius);
    const width = frame.width;
    const dimensions = [box.width, box.height, radius, width].join('/');
    if (geometry !== dimensions) {
      // The normal, falloff and Snell calculation stay fixed as the preview moves.
      points = [];
      const halfW = box.width / 2;
      const halfH = box.height / 2;
      const inset = Math.max(width, radius);
      for (let y = 0; y < box.height * SCALE; y++) {
        const py = (y + 0.5) / SCALE - halfH;
        for (let x = 0; x < box.width * SCALE; x++) {
          const px = (x + 0.5) / SCALE - halfW;
          if (Math.abs(py) < halfH - inset && Math.abs(px) < halfW - inset) continue;
          const profile = frameProfile(px, py, halfW, halfH, radius, width);
          if (profile) points.push({ x, y, ...profile });
        }
      }
      geometry = dimensions;
    }

    const tint = [1, 3, 5].map(i => parseInt(frame.color.slice(i, i + 2), 16));
    const leftPx = Math.round(box.x * SCALE);
    const topPx = Math.round(box.y * SCALE);
    const reflection = strength / DEFAULT_FRAME_REFRACTION;
    for (const point of points) {
      const x = leftPx + point.x;
      const y = topPx + point.y;
      const index = (y * canvas.width + x) * 4;
      for (let i = 0; i < 3; i++) {
        const k = (1 + (1 - i) * 0.017) * strength * SCALE / 100;
        const value = sample(texture, x + MARGIN * SCALE + point.dx * k, y + MARGIN * SCALE + point.dy * k, i);
        const glass = value + reflection * (value * (point.gain - 1) + 255 * point.shine);
        output.data[index + i] = glass * (1 - frame.opacity) + tint[i] * frame.opacity;
      }
    }
    ctx.putImageData(output, 0, 0);
    const inner = Math.max(0, radius - width);
    ctx.save();
    ctx.scale(SCALE, SCALE);
    ctx.beginPath();
    ctx.roundRect(box.x + width, box.y + width, box.width - 2 * width, box.height - 2 * width, inner);
    ctx.fillStyle = getComputedStyle(theme).getPropertyValue('--theme-surface');
    ctx.fill();
    ctx.restore();

    const dw = detail.clientWidth * SCALE;
    const dh = detail.clientHeight * SCALE;
    if (!dw || !dh) return;
    if (detail.width !== dw || detail.height !== dh) { detail.width = dw; detail.height = dh; }
    const top = clamp(box.y * SCALE + Math.max(width / 2, radius * 0.3) * SCALE - dh / 8, canvas.height - dh / 4);
    const left = Math.max(0, box.x * SCALE - 6 * SCALE);
    zoom.drawImage(canvas, left, top, dw / 4, dh / 4, 0, 0, dw, dh);
  };
}
