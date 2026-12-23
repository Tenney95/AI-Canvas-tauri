import { memo, useLayoutEffect, useRef } from 'react';
import type { useStoreApi } from '@xyflow/react';
import type { CanvasNodeLodRuntime } from '../../services/canvasNodeLodRuntime';
import { CANVAS_NEAR_MEDIA_MAX_ZOOM } from '../../services/canvasFarNodeMode';
import { getPerformanceModeBudget, getPerformanceModeEnabled, subscribePerformanceMode } from '../../services/performanceModeRuntime';
import { createFrameCoalescer } from '../../utils/frameCoalescer';
import { CANVAS_NODE_Z_INDEX } from '../../utils/canvasElementLayering';
import { acquireCachedCanvasImagePreview, acquireCanvasImagePreview } from '../nodes/shared/image/canvasImagePreviewCache';
import { canvasImageTier } from '../nodes/shared/image/canvasImageDisplay';
import NodeLabel from '../nodes/shared/NodeLabel';
import { acquireCanvasVideoPoster } from '../nodes/shared/video/canvasVideoPreviewCache';
import { CANVAS_MEDIA_TITLE_HEIGHT, drawCanvasNearMedia, drawCanvasNearMediaTitle, readCanvasNearMediaStyle, type CanvasMediaDetails } from './canvasNearMediaStyle';
import { collectMediaDamage, intersectsMediaDamage, mediaBodyPixels, paintMediaDamage, type BitmapRect } from './canvasMediaRasterDamage';
import type { FarNodeGpuCard, FarNodeWebGpu } from './canvasFarNodeWebGpu';
import { drawMediaResolution, resolutionTextClass, type ResolutionStyle } from './mediaResolution';

export interface CanvasFarNodeCard {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  source: string;
  image: boolean;
  resolution?: string;
  detail?: CanvasMediaDetails;
}

interface Props {
  cards: readonly CanvasFarNodeCard[];
  store: ReturnType<typeof useStoreApi>;
  projectId: string | null;
  runtime: CanvasNodeLodRuntime;
  near: boolean;
  webGpuRequested: boolean;
  onUnavailable(): void;
  onPreviewError(source: string, image: boolean): void;
}

interface Preview {
  controller: AbortController;
  cancel?: () => void;
  release?: () => void;
  image?: HTMLImageElement;
  ready: boolean;
  lastUsed: number;
}

interface CardStyle { background: string; stroke: string; radius: number; resolution: ResolutionStyle }

interface RasterCard {
  card: CanvasFarNodeCard;
  key: string;
  textureKey?: string;
  image?: HTMLImageElement;
  pixels?: BitmapRect;
}

interface BitmapWindow {
  left: number;
  top: number;
  right: number;
  bottom: number;
  cssWidth: number;
  cssHeight: number;
  zoom: number;
  ratio: number;
}

const BITMAP_GUTTER = 288;
const BITMAP_REDRAW_MARGIN = 44;
const BITMAP_MAX_EDGE = 4096;
const SETTLED_REDRAW_MIN_ZOOM = 0.35;
const SETTLED_REDRAW_MAX_ZOOM = 0.55;
const SETTLED_REDRAW_SCALE = 1.10;
const SETTLED_REDRAW_DELAY_MS = 150;
const NEAR_SETTLED_REDRAW_SCALE = 1.005;
const DEFAULT_PREVIEW_EDGE = 256;
const GPU_INIT_TIMEOUT_MS = 8000;
const BITMAP_CLASS = 'pointer-events-none absolute left-0 top-0 origin-top-left';

function setCardStyle(ctx: CanvasRenderingContext2D, style: CardStyle) {
  ctx.fillStyle = style.background;
  ctx.strokeStyle = style.stroke;
  ctx.lineWidth = 1;
}

function drawCard(
  ctx: CanvasRenderingContext2D,
  card: Pick<CanvasFarNodeCard, 'x' | 'y' | 'width' | 'height' | 'resolution'>,
  style: CardStyle,
  image?: HTMLImageElement,
) {
  const { x, y, width, height } = card;
  const radius = Math.min(style.radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, radius);
  ctx.fill();
  if (width > 1 && height > 1) {
    // The DOM preview uses a one-world-pixel inset shadow below the image.
    ctx.beginPath();
    ctx.roundRect(x + 0.5, y + 0.5, width - 1, height - 1, Math.max(0, radius - 0.5));
    ctx.stroke();
  }
  if (!image) return;
  const scale = Math.min(width / image.naturalWidth, height / image.naturalHeight);
  const imageWidth = image.naturalWidth * scale;
  const imageHeight = image.naturalHeight * scale;
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, radius);
  ctx.clip();
  ctx.drawImage(image, x + (width - imageWidth) / 2, y + (height - imageHeight) / 2, imageWidth, imageHeight);
  if (card.resolution) drawMediaResolution(ctx, card, style.resolution);
  ctx.restore();
}

/** The viewport moves and scales one reusable world-space bitmap between rasterizations. */
export default memo(function CanvasFarNodeBitmap({
  cards, store, projectId, runtime, near, webGpuRequested, onUnavailable, onPreviewError,
}: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const gpuCanvasRef = useRef<HTMLCanvasElement>(null);
  const probeRef = useRef<HTMLDivElement>(null);
  const nearProbeRef = useRef<HTMLDivElement>(null);
  const cardsRef = useRef(cards);
  const redrawRef = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    const gpuCanvas = gpuCanvasRef.current;
    const probe = probeRef.current;
    const viewport = canvas?.closest<HTMLElement>('.react-flow__viewport');
    const view = canvas?.ownerDocument.defaultView;
    let context: CanvasRenderingContext2D | null = null;
    try { context = canvas?.getContext('2d') ?? null; } catch { /* Restore DOM below. */ }
    if (!canvas || !probe || !viewport || !view || !context || typeof context.roundRect !== 'function') {
      onUnavailable();
      return;
    }

    const ctx = context;
    const previews = new Map<string, Preview>();
    const wanted = new Set<string>();
    let style: CardStyle | null = null;
    let nearStyle: ReturnType<typeof readCanvasNearMediaStyle> | null = null;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let resolution: MediaQueryList | undefined;
    let stopped = false;
    let bitmap: BitmapWindow | undefined;
    const settledRedrawKey = {};
    let settledRedraw: { bitmap: BitmapWindow; transform: string; cancel: () => void } | undefined;
    let needsFullDraw = true;
    let previewChanged = false;
    let rasterCount = 0;
    let partialRasterCount = 0;
    let projectedCards: typeof cards | undefined;
    let keyedCards: RasterCard[] = [];
    const visible: RasterCard[] = [];
    const gpuAbort = new AbortController();
    let gpu: FarNodeWebGpu | undefined;
    let gpuTimeout: number | undefined;
    let gpuStatus = 'off';
    let gpuReason = '';
    let presentedCanvas = canvas;

    const reportGpuStatus = () => {
      if (presentedCanvas.dataset.webgpuStatus !== gpuStatus) presentedCanvas.dataset.webgpuStatus = gpuStatus;
      if (gpuReason) {
        if (presentedCanvas.dataset.webgpuReason !== gpuReason) presentedCanvas.dataset.webgpuReason = gpuReason;
      } else if (presentedCanvas.dataset.webgpuReason !== undefined) {
        delete presentedCanvas.dataset.webgpuReason;
      }
    };

    const present = (target: HTMLCanvasElement) => {
      if (target !== presentedCanvas) {
        presentedCanvas.hidden = true;
        delete presentedCanvas.dataset.canvasFarLayer;
        presentedCanvas = target;
        target.hidden = false;
        target.dataset.canvasFarLayer = 'viewport';
      }
      const backend = target === canvas ? 'canvas2d' : 'webgpu';
      if (target.dataset.canvasFarBackend !== backend) target.dataset.canvasFarBackend = backend;
      reportGpuStatus();
    };

    const fallbackToCanvas2d = (reason: string) => {
      if (stopped || gpuAbort.signal.aborted) return;
      gpuAbort.abort();
      view.clearTimeout(gpuTimeout);
      gpu?.destroy();
      gpu = undefined;
      gpuStatus = 'failed';
      gpuReason = reason;
      reportGpuStatus();
      needsFullDraw = true;
      schedule();
    };

    const disposePreview = (key: string, entry: Preview) => {
      previews.delete(key);
      entry.cancel?.();
      entry.controller.abort();
      entry.image?.removeAttribute('src');
      entry.release?.();
    };

    const pruneIdle = (now: number) => {
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      idleTimer = undefined;
      const budget = getPerformanceModeBudget();
      const idle: Array<{ key: string; entry: Preview; bytes: number }> = [];
      let idleBytes = 0;
      for (const [key, entry] of previews) {
        if (wanted.has(key)) continue;
        if (!entry.ready || now - entry.lastUsed >= budget.previewIdleMs) {
          disposePreview(key, entry);
          continue;
        }
        const bytes = (entry.image?.naturalWidth ?? 0) * (entry.image?.naturalHeight ?? 0) * 4;
        idle.push({ key, entry, bytes });
        idleBytes += bytes;
      }
      if (!idle.length) return;
      idle.sort((a, b) => a.entry.lastUsed - b.entry.lastUsed);
      const maxEntries = budget.imageIdleEntries + budget.videoIdleEntries;
      const maxBytes = budget.imageIdleBytes + budget.videoIdleBytes;
      let index = 0;
      while (index < idle.length && (idle.length - index > maxEntries || idleBytes > maxBytes)) {
        const { key, entry, bytes } = idle[index++];
        disposePreview(key, entry);
        idleBytes -= bytes;
      }
      if (idle[index]) {
        idleTimer = setTimeout(() => pruneIdle(Date.now()), Math.max(1, idle[index].entry.lastUsed + budget.previewIdleMs - now));
      }
    };

    const requestPreview = (key: string, card: CanvasFarNodeCard, now: number, edge = DEFAULT_PREVIEW_EDGE): Preview => {
      const previous = previews.get(key);
      if (previous) {
        previous.lastUsed = now;
        return previous;
      }
      const entry: Preview = { controller: new AbortController(), ready: false, lastUsed: now };
      previews.set(key, entry);
      const { signal } = entry.controller;
      entry.cancel = runtime.prepareDisplay(entry, async () => {
        try {
          let lease;
          if (card.image) {
            let cached = acquireCachedCanvasImagePreview(card.source, edge, signal, projectId);
            if (cached && cached.maxEdge !== edge) {
              cached.release();
              cached = null;
            }
            lease = cached ?? await acquireCanvasImagePreview(card.source, edge, signal, projectId);
          } else {
            lease = await acquireCanvasVideoPoster(card.source, signal);
          }
          if (stopped || signal.aborted) { lease?.release(); return; }
          if (!lease) throw new Error('Preview is unavailable');
          entry.release = lease.release;
          const image = canvas.ownerDocument.createElement('img');
          entry.image = image;
          image.decoding = 'async';
          image.src = lease.src;
          await image.decode();
          if (stopped || signal.aborted) return;
          if (!image.naturalWidth || !image.naturalHeight) throw new Error('Preview has no image content');
          entry.ready = true;
          previewChanged = true;
          schedule();
        } catch {
          if (stopped || signal.aborted) return;
          disposePreview(key, entry);
          if (edge > DEFAULT_PREVIEW_EDGE) {
            // A failed upgrade keeps the low-resolution lease and stays quiet until it leaves the raster.
            previews.set(key, { controller: new AbortController(), ready: false, lastUsed: now });
            return;
          }
          if (cardsRef.current.some((candidate) => candidate.source === card.source && candidate.image === card.image)) {
            onPreviewError(card.source, card.image);
          }
        }
      }, card.id, edge > DEFAULT_PREVIEW_EDGE ? SETTLED_REDRAW_DELAY_MS : 0);
      return entry;
    };

    const cancelSettledRedraw = () => {
      settledRedraw?.cancel();
      settledRedraw = undefined;
    };

    const refineAfterZoom = (cached: BitmapWindow, transform: string, width: number, height: number) => {
      if (settledRedraw?.bitmap === cached && settledRedraw.transform === transform) return;
      cancelSettledRedraw();
      const cancel = runtime.enqueueDisplay(settledRedrawKey, () => {
        settledRedraw = undefined;
        const size = store.getState();
        if (stopped || bitmap !== cached || viewport.style.transform !== transform || (!near && !getPerformanceModeEnabled())
          || size.width !== width || size.height !== height || (view.devicePixelRatio || 1) !== cached.ratio) return;
        // Reuse the existing backing canvas and decoded previews at the settled viewport scale.
        bitmap = undefined;
        draw();
      }, undefined, SETTLED_REDRAW_DELAY_MS);
      settledRedraw = { bitmap: cached, transform, cancel };
    };

    const draw = () => {
      if (stopped) return;
      try {
        const { width, height } = store.getState();
        if (!(width > 0 && height > 0)) return;
        // This inline transform belongs to the committed tree, even if the Store is a frame ahead.
        const transform = viewport.style.transform;
        const matrix = new DOMMatrixReadOnly(transform || undefined);
        const { a: zoom, e: x, f: y } = matrix;
        if (!matrix.is2D || matrix.b !== 0 || matrix.c !== 0 || matrix.d !== zoom
          || ![zoom, x, y, width, height].every(Number.isFinite) || zoom <= 0) {
          throw new Error('Unsupported canvas viewport transform');
        }
        const ratio = view.devicePixelRatio || 1;
        const left = -x / zoom, top = -y / zoom;
        const right = (width - x) / zoom, bottom = (height - y) / zoom;
        const guard = BITMAP_REDRAW_MARGIN / zoom;
        const covered = bitmap && bitmap.ratio === ratio && zoom >= bitmap.zoom * 0.6 && zoom <= bitmap.zoom * 1.55
          && left - guard >= bitmap.left && top - guard >= bitmap.top
          && right + guard <= bitmap.right && bottom + guard <= bitmap.bottom;
        const refineNear = near && zoom > SETTLED_REDRAW_MAX_ZOOM;
        if (covered && bitmap && !webGpuRequested && (near || getPerformanceModeEnabled())
          && zoom >= SETTLED_REDRAW_MIN_ZOOM && zoom <= (near ? CANVAS_NEAR_MEDIA_MAX_ZOOM : SETTLED_REDRAW_MAX_ZOOM)
          && zoom > bitmap.zoom * (refineNear ? NEAR_SETTLED_REDRAW_SCALE : SETTLED_REDRAW_SCALE)) {
          refineAfterZoom(bitmap, transform, width, height);
        } else {
          cancelSettledRedraw();
        }
        const sameCards = projectedCards === cardsRef.current;
        if (covered && !needsFullDraw && !previewChanged && sameCards) return;

        if (!bitmap || !covered) {
          const gutter = BITMAP_GUTTER / zoom;
          bitmap = {
            left: left - gutter, top: top - gutter,
            right: right + gutter, bottom: bottom + gutter,
            cssWidth: width + 2 * BITMAP_GUTTER, cssHeight: height + 2 * BITMAP_GUTTER,
            zoom, ratio,
          };
          for (const target of [canvas, gpuCanvas]) {
            if (!target) continue;
            target.style.width = `${bitmap.cssWidth}px`;
            target.style.height = `${bitmap.cssHeight}px`;
            target.style.transform = `translate(${bitmap.left}px,${bitmap.top}px) scale(${1 / bitmap.zoom})`;
          }
        }
        const raster = bitmap;
        const renderRatio = Math.min(ratio, BITMAP_MAX_EDGE / Math.max(raster.cssWidth, raster.cssHeight));
        const pixelWidth = Math.min(BITMAP_MAX_EDGE, Math.ceil(raster.cssWidth * renderRatio));
        const pixelHeight = Math.min(BITMAP_MAX_EDGE, Math.ceil(raster.cssHeight * renderRatio));
        if (!style) {
          const computed = view.getComputedStyle(probe);
          style = {
            background: computed.backgroundColor,
            stroke: computed.getPropertyValue('--canvas-edge').trim(),
            radius: Math.max(0, Number.parseFloat(computed.borderTopLeftRadius) || 0),
            resolution: {
              font: `${computed.fontWeight} ${computed.fontSize} ${computed.fontFamily}`,
              foreground: computed.color,
              background: computed.getPropertyValue('--black-alpha-60').trim(),
            },
          };
        }
        const cardStyle = style;
        const scaleX = raster.zoom * pixelWidth / raster.cssWidth;
        const scaleY = raster.zoom * pixelHeight / raster.cssHeight;
        const gpuCards: FarNodeGpuCard[] | null = gpu && gpuCanvas ? [] : null;
        const reusePixels = covered && !needsFullDraw && sameCards && !gpuCards
          && canvas.width === pixelWidth && canvas.height === pixelHeight;
        let damage: BitmapRect[] | null = reusePixels ? [] : null;

        if (!sameCards) {
          projectedCards = cardsRef.current;
          keyedCards = projectedCards.map((card) => ({ card, key: `${card.image ? 'image' : 'video'}:${card.source}` }));
        }
        const now = Date.now();
        let rendered = 0, ready = 0, detailTarget = 0, detailReady = 0;
        const cap = near ? getPerformanceModeBudget().imagePreviewMaxEdge || 1024 : DEFAULT_PREVIEW_EDGE;
        wanted.clear();
        visible.length = 0;
        for (const item of keyedCards) {
          const { card, key } = item;
          const cardRight = card.x + card.width, cardBottom = card.y + card.height;
          const cardTop = card.detail?.title ? card.y - CANVAS_MEDIA_TITLE_HEIGHT : card.y;
          if (cardRight <= raster.left || card.x >= raster.right
            || cardBottom <= raster.top || cardTop >= raster.bottom) {
            item.image = undefined;
            item.pixels = undefined;
            continue;
          }
          const edge = card.detail && card.image
            ? Math.min(cap, canvasImageTier(Math.max(card.width, card.height) * raster.zoom * renderRatio) || cap)
            : DEFAULT_PREVIEW_EDGE;
          let entry: Preview | undefined;
          if (edge > DEFAULT_PREVIEW_EDGE) {
            const detailKey = `${edge}:${key}`;
            wanted.add(detailKey);
            entry = requestPreview(detailKey, card, now, edge);
            detailTarget++;
            if (entry.ready) detailReady++;
          }
          if (!entry?.ready) {
            wanted.add(key);
            entry = requestPreview(key, card, now);
          }
          const image = entry.ready ? entry.image : undefined;
          if (gpuCards) {
            // 缩略图仍按来源共享，绘有不同分辨率的纹理需分别缓存。
            item.textureKey ??= card.resolution ? `${card.resolution}:${key}` : key;
            gpuCards.push({ ...card, textureKey: item.textureKey, image });
          } else {
            if (!reusePixels || !item.pixels) {
              item.pixels = mediaBodyPixels(card, raster, scaleX, scaleY, pixelWidth, pixelHeight);
            }
            // Compare the selected tier, not the decoded resource: one source can serve multiple
            // cards and a late low-resolution response may already be superseded by a sharp one.
            if (damage && item.image !== image) {
              damage = collectMediaDamage(damage, item.pixels, pixelWidth * pixelHeight);
            }
            visible.push(item);
          }
          item.image = image;
          rendered++;
          if (entry.ready) ready++;
        }
        pruneIdle(now);
        if (gpuCards && gpu && gpuCanvas) {
          const candidate = gpu;
          try {
            candidate.draw({
              width: pixelWidth, height: pixelHeight, left: raster.left, top: raster.top,
              scaleX, scaleY, styleToken: cardStyle, cards: gpuCards,
            }, (tile, item) => {
              setCardStyle(tile, cardStyle);
              drawCard(tile, { ...item, x: 0, y: 0 }, cardStyle, item.image);
            });
          } catch {
            fallbackToCanvas2d('gpu-render');
            return;
          }
          if (gpu !== candidate) return;
          gpuStatus = 'active';
          present(gpuCanvas);
          if (canvas.width || canvas.height) canvas.width = canvas.height = 0;
        } else {
          if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
          if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
          paintMediaDamage(ctx, pixelWidth, pixelHeight, damage, () => {
            ctx.setTransform(scaleX, 0, 0, scaleY, -raster.left * scaleX, -raster.top * scaleY);
            setCardStyle(ctx, cardStyle);
            for (const { card, image, pixels } of visible) {
              const repaintBody = damage === null || (pixels && intersectsMediaDamage(pixels, damage));
              if (card.detail && nearProbeRef.current) {
                nearStyle ??= readCanvasNearMediaStyle(view, nearProbeRef.current);
                const nearCard = { ...card, detail: card.detail };
                if (repaintBody) {
                  drawCanvasNearMedia(ctx, nearCard, nearStyle, image);
                  if (image && card.resolution) drawMediaResolution(ctx, card, cardStyle.resolution);
                } else if (card.detail.title) {
                  // A neighbouring title can overlap the cleared body, particularly with custom fonts.
                  drawCanvasNearMediaTitle(ctx, nearCard, nearStyle);
                }
              } else if (repaintBody) drawCard(ctx, card, cardStyle, image);
            }
          });
          present(canvas);
        }
        const renderedCount = String(rendered);
        const readyCount = String(ready);
        if (presentedCanvas.dataset.renderedNodeCount !== renderedCount) {
          presentedCanvas.dataset.renderedNodeCount = renderedCount;
          presentedCanvas.dataset.previewTargetCount = renderedCount;
        }
        if (presentedCanvas.dataset.previewReadyCount !== readyCount) presentedCanvas.dataset.previewReadyCount = readyCount;
        if (near) {
          presentedCanvas.dataset.detailTargetCount = String(detailTarget);
          presentedCanvas.dataset.detailReadyCount = String(detailReady);
        }
        if (damage === null || damage.length > 0) {
          presentedCanvas.dataset.bitmapRasterCount = String(++rasterCount);
          if (damage) partialRasterCount++;
          presentedCanvas.dataset.bitmapPartialRasterCount = String(partialRasterCount);
        }
        needsFullDraw = false;
        previewChanged = false;
      } catch { fail(); }
    };
    const frame = createFrameCoalescer(draw);
    const schedule = () => { if (!stopped) frame.schedule(undefined); };
    const fail = () => {
      if (stopped) return;
      stopped = true;
      frame.cancel();
      cancelSettledRedraw();
      onUnavailable();
    };
    redrawRef.current = schedule;
    const unsubscribe = store.subscribe((current, previous) => {
      if (current.width === previous.width && current.height === previous.height) return;
      cancelSettledRedraw();
      schedule();
    });
    const viewportObserver = new MutationObserver(schedule);
    viewportObserver.observe(viewport, { attributes: true, attributeFilter: ['style'] });
    const appearanceObserver = new MutationObserver(() => { style = nearStyle = null; needsFullDraw = true; schedule(); });
    appearanceObserver.observe(canvas.ownerDocument.documentElement, {
      attributes: true, attributeFilter: ['style', 'data-theme', 'data-appearance-id'],
    });
    const unsubscribeMode = subscribePerformanceMode(() => { needsFullDraw = true; pruneIdle(Date.now()); schedule(); });
    const watchResolution = () => {
      resolution?.removeEventListener('change', watchResolution);
      resolution = view.matchMedia(`(resolution: ${view.devicePixelRatio || 1}dppx)`);
      resolution.addEventListener('change', watchResolution);
      schedule();
    };
    watchResolution();
    view.addEventListener('resize', schedule);
    canvas.addEventListener('contextlost', fail);
    if (import.meta.env.DEV && gpuCanvas && webGpuRequested) {
      if (!/^win/i.test(view.navigator.platform || '')) {
        gpuStatus = 'unsupported';
        gpuReason = 'windows-only';
      } else if (!('gpu' in view.navigator)) {
        gpuStatus = 'unsupported';
        gpuReason = 'webgpu-unavailable';
      } else {
        gpuStatus = 'initializing';
        gpuTimeout = view.setTimeout(() => fallbackToCanvas2d('gpu-init-timeout'), GPU_INIT_TIMEOUT_MS);
        void import('./canvasFarNodeWebGpu')
          .then(({ createFarNodeWebGpu }) =>
            createFarNodeWebGpu(gpuCanvas, gpuAbort.signal, () => fallbackToCanvas2d('gpu-device-error')))
          .then((backend) => {
            view.clearTimeout(gpuTimeout);
            if (stopped || gpuAbort.signal.aborted) { backend.destroy(); return; }
            gpu = backend;
            needsFullDraw = true;
            schedule();
          }, () => fallbackToCanvas2d('gpu-init'));
      }
    }
    reportGpuStatus();
    draw();
    return () => {
      stopped = true;
      gpuAbort.abort();
      view.clearTimeout(gpuTimeout);
      gpu?.destroy();
      // The fallback element is reused after a backend switch.
      canvas.hidden = false;
      canvas.dataset.canvasFarLayer = 'viewport';
      redrawRef.current = null;
      frame.cancel();
      cancelSettledRedraw();
      unsubscribe();
      unsubscribeMode();
      viewportObserver.disconnect();
      appearanceObserver.disconnect();
      resolution?.removeEventListener('change', watchResolution);
      view.removeEventListener('resize', schedule);
      canvas.removeEventListener('contextlost', fail);
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      for (const [key, entry] of previews) disposePreview(key, entry);
      canvas.width = canvas.height = 0;
      if (gpuCanvas) {
        gpuCanvas.width = gpuCanvas.height = 0;
        gpuCanvas.hidden = true;
        delete gpuCanvas.dataset.canvasFarLayer;
      }
    };
  }, [near, onPreviewError, onUnavailable, projectId, runtime, store, webGpuRequested]);

  useLayoutEffect(() => {
    cardsRef.current = cards;
    redrawRef.current?.();
  }, [cards]);

  return <>
    <canvas ref={canvasRef} className={BITMAP_CLASS}
      style={{ zIndex: CANVAS_NODE_Z_INDEX }} width={0} height={0} data-canvas-far-layer="viewport"
      data-canvas-far-backend="canvas2d" aria-hidden="true" />
    {import.meta.env.DEV && webGpuRequested && <canvas ref={gpuCanvasRef} className={BITMAP_CLASS}
      style={{ zIndex: CANVAS_NODE_Z_INDEX }} width={0} height={0} hidden aria-hidden="true" />}
    <div ref={probeRef} className={`canvas-node-lod-preview hidden ${resolutionTextClass}`} aria-hidden="true" />
    {near && <div ref={nearProbeRef} className="hidden" aria-hidden="true">
      <NodeLabel kind="ai-image" nodeId="" label="M" displayId={0} onRename={() => {}} />
      <div className="node image-node"><div className="node-preview compact" /></div>
      <div className="node video-node"><div className="node-preview compact has-media" /></div>
    </div>}
  </>;
});
