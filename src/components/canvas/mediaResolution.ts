import type { BaseNodeData } from '../../types';

/** 只用原始媒体元数据。节点外框会缩放，预览图也可能来自不同尺寸的缓存。 */
export function mediaResolution(data: BaseNodeData, video: boolean): string | undefined {
  if (video ? !data.videoUrl : !data.imageUrl && !data.thumbnailUrl) return;
  const width = video ? data.videoWidth : data.imageWidth;
  const height = video ? data.videoHeight : data.imageHeight;
  if (!width || !height || width < 0 || height < 0 || !Number.isSafeInteger(width) || !Number.isSafeInteger(height)) return;
  return `${width} × ${height}`;
}

// 位图层通过现有样式探针获取同样的字体和文字颜色。深色底随画面合成，无需采样视频帧。
export const resolutionTextClass = 'font-mono text-[10px] font-semibold tabular-nums text-white';

export interface ResolutionStyle {
  font: string;
  foreground: string;
  background: string;
  digitWidth?: number;
}

export function drawMediaResolution(
  ctx: CanvasRenderingContext2D,
  card: { x: number; y: number; width: number; height: number; resolution?: string },
  style: ResolutionStyle,
) {
  const { resolution, x, y, width, height } = card;
  if (!resolution || width <= 28 || height < 34) return;
  ctx.save();
  ctx.font = style.font;
  // 等宽字体在外观变化后只量一次，避免缩放时逐个节点反复测量。
  style.digitWidth ??= ctx.measureText('0').width;
  const badgeWidth = Math.min(width - 16, Math.ceil(style.digitWidth * resolution.length) + 12);
  const left = x + width - 8 - badgeWidth;
  ctx.fillStyle = style.background;
  ctx.beginPath();
  ctx.roundRect(left, y + 8, badgeWidth, 18, 5);
  ctx.fill();
  ctx.fillStyle = style.foreground;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(resolution, left + badgeWidth / 2, y + 17, badgeWidth - 12);
  ctx.restore();
}
