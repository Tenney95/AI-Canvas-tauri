/**
 * MattingEditor — 图像遮罩编辑全屏覆盖层（portal 到 body）
 * 封装抠图画布、笔画追踪、历史管理、键盘快捷键
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import ImageEditorZoomControls from './ImageEditorZoomControls';
import MattingToolbar from './MattingToolbar';
import { MAX_MATTING_CANVAS_EDGE, MAX_MATTING_HISTORY_BYTES } from './imageResourceBudget';
import { floodFillImageData, trimImageDataHistory } from './mattingUtils';
import { loadSafeImage } from './imageUtils';
import { createFrameCoalescer } from '../../../../utils/frameCoalescer';
import { addNativeEditCommandListener, resolveUndoRedoShortcut } from '../../../../utils/editHistoryShortcut';
import { isEditableTarget } from '../../../../utils/textSelection';
import { useDialogFocus } from '../../../../hooks/useDialogFocus';
import { useT } from '../../../../i18n';

/* ── Types ── */
type MattingTool = 'brush' | 'eraser' | 'bucket';
type BrushMode = 'normal' | 'alpha';

interface MattingEditorProps {
  isOpen: boolean;
  imageUrl: string;
  initialMask?: string;
  onClose: () => void;
  onSave: (maskUrl: string) => void;
}

/* 蒙版以"满 alpha"绘制到画布（满色叠满色仍是满色，任意重叠都不会变深），
   显示时由画布 CSS opacity 统一降到 MASK_DISPLAY_ALPHA，保存时再把该透明度烤进输出，
   使最终蒙版处处一致、且与下游消费格式（半透明黄）保持不变。 */
const MASK_RGB: [number, number, number] = [255, 200, 0];
const MASK_DISPLAY_ALPHA = 0.45;
const MASK_COLOR = `rgba(${MASK_RGB[0]}, ${MASK_RGB[1]}, ${MASK_RGB[2]}, 1)`;

/** 调用方只在打开时挂载本组件（关闭即卸载），因此状态靠卸载重置，无需 effect 复位。 */
export default function MattingEditor({
  isOpen,
  imageUrl,
  initialMask,
  onClose,
  onSave,
}: MattingEditorProps) {
  const t = useT();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const strokeBaseline = useRef<ImageData | null>(null);
  const strokePoints = useRef<{ x: number; y: number }[]>([]);
  const isDrawing = useRef(false);
  const strokeFrames = useMemo(() => createFrameCoalescer<() => void>((draw) => draw()), []);
  const historyRef = useRef<ImageData[]>([]);
  const loadEpochRef = useRef(0);
  const canvasReadyRef = useRef(false);
  const loadIdentity = useMemo(() => ({ isOpen, imageUrl, initialMask }), [isOpen, imageUrl, initialMask]);
  const [canvasState, setCanvasState] = useState<{ identity: object; failed: boolean } | null>(null);
  const canvasReady = isOpen && canvasState !== null && canvasState.identity === loadIdentity && !canvasState.failed;
  const loadFailed = canvasState !== null && canvasState.identity === loadIdentity && canvasState.failed;

  const [tool, setTool] = useState<MattingTool>('brush');
  const [brushMode, setBrushMode] = useState<BrushMode>('normal');
  const [brushSize, setBrushSize] = useState(40);
  // 撤销栈游标 + 长度：长度必须进 state，渲染期读 historyRef.current 会读到过期值
  const [history, setHistory] = useState({ idx: -1, len: 0 });
  useDialogFocus(isOpen, dialogRef, onClose, { zIndex: 10000 });

  // ── 缩放 / 平移 ──
  const stageRef = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const offsetRef = useRef({ x: 0, y: 0 });
  const [panReady, setPanReady] = useState(false); // 空格按下 → 进入平移就绪态（手型光标）
  const spaceDown = useRef(false);
  const isPanning = useRef(false);
  const [panning, setPanning] = useState(false); // 仅用于光标样式，渲染期不能读 isPanning.current
  const panStart = useRef({ x: 0, y: 0, ox: 0, oy: 0 });

  // 每个画布单位对应的屏幕像素（含缩放）——用于让画笔光标圆圈与实际笔触直径一致
  const [dispScale, setDispScale] = useState(1);
  const recomputeDispScale = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas || !canvas.width) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width > 0) setDispScale(rect.width / canvas.width);
  }, []);

  useEffect(() => { offsetRef.current = offset; }, [offset]);

  useEffect(() => {
    const canvas = canvasRef.current;
    return () => {
      historyRef.current = [];
      if (canvas) {
        canvas.width = 1;
        canvas.height = 1;
      }
    };
  }, []);

  useLayoutEffect(() => {
    loadEpochRef.current += 1;
    canvasReadyRef.current = false;
    return () => {
      loadEpochRef.current += 1;
      canvasReadyRef.current = false;
      strokeFrames.cancel();
      isDrawing.current = false;
      strokeBaseline.current = null;
      strokePoints.current = [];
    };
  }, [isOpen, imageUrl, initialMask, strokeFrames]);

  const resetView = useCallback(() => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
  }, []);

  const handleZoomChange = useCallback((nextScale: number) => {
    const next = Math.max(0.5, Math.min(6, nextScale));
    setScale(next);
    if (next <= 1) setOffset({ x: 0, y: 0 });
  }, []);

  // ── Initialize canvas ──
  useEffect(() => {
    const canvas = canvasRef.current;
    const image = imageRef.current;
    if (!isOpen || !canvas || !image) return;
    const epoch = loadEpochRef.current;
    let active = true;
    const isCurrent = () => active && epoch === loadEpochRef.current && canvasRef.current === canvas;
    // 主图只作展示；遮罩复用受预算约束的同源 Blob 解码，不能直接把 asset URL 画入可导出的画布。
    void Promise.all([image.decode(), initialMask ? loadSafeImage(initialMask, { label: '画笔蒙版' }) : null]).then(([, maskImage]) => {
      if (!isCurrent()) return;
      // 后备尺寸使用主图自然分辨率，封顶后仍与主图严格等比。
      let w = image.naturalWidth;
      let h = image.naturalHeight;
      if (!w || !h) {
        const rect = image.getBoundingClientRect();
        w = Math.round(rect.width);
        h = Math.round(rect.height);
      }
      const longest = Math.max(w, h);
      if (longest > MAX_MATTING_CANVAS_EDGE) {
        const k = MAX_MATTING_CANVAS_EDGE / longest;
        w = Math.round(w * k);
        h = Math.round(h * k);
      }
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas unavailable');
      ctx.clearRect(0, 0, w, h);
      if (maskImage) {
        ctx.drawImage(maskImage, 0, 0, w, h);
        // 归一化：已保存的蒙版是半透明的，统一拉回满 alpha，保证后续涂抹不累加、显示不二次衰减
        const initial = ctx.getImageData(0, 0, w, h);
        const d = initial.data;
        for (let i = 0; i < d.length; i += 4) {
          if (d[i + 3] > 10) {
            d[i] = MASK_RGB[0];
            d[i + 1] = MASK_RGB[1];
            d[i + 2] = MASK_RGB[2];
            d[i + 3] = 255;
          } else {
            d[i + 3] = 0;
          }
        }
        ctx.putImageData(initial, 0, 0);
      }
      historyRef.current = [ctx.getImageData(0, 0, w, h)];
      canvasReadyRef.current = true;
      setHistory({ idx: 0, len: 1 });
      setCanvasState({ identity: loadIdentity, failed: false });
      requestAnimationFrame(recomputeDispScale);
    }).catch(() => {
      if (!isCurrent()) return;
      canvasReadyRef.current = false;
      setCanvasState({ identity: loadIdentity, failed: true });
    });
    return () => { active = false; };
  }, [isOpen, imageUrl, initialMask, loadIdentity, recomputeDispScale]);

  // ── History management ──
  const pushHistory = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas || !canvasReadyRef.current) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);

    // Use functional update to get current history cursor
    setHistory((current) => {
      const newHistory = historyRef.current.slice(0, current.idx + 1);
      newHistory.push(imageData);
      const trimmed = trimImageDataHistory(newHistory, MAX_MATTING_HISTORY_BYTES);
      historyRef.current = trimmed;
      return { idx: trimmed.length - 1, len: trimmed.length };
    });
  }, []);

  const finishStroke = useCallback(() => {
    if (!isDrawing.current) return;
    strokeFrames.flush();
    isDrawing.current = false;
    strokeBaseline.current = null;
    strokePoints.current = [];
    pushHistory();
  }, [pushHistory, strokeFrames]);

  const restoreHistory = useCallback((idx: number) => {
    const canvas = canvasRef.current;
    if (!canvas || !canvasReadyRef.current) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const imageData = historyRef.current[idx];
    if (!imageData) return;
    ctx.putImageData(imageData, 0, 0);
  }, []);

  // ── Coordinate conversion ──
  const getCanvasCoords = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>): [number, number] => {
      const canvas = canvasRef.current;
      if (!canvas) return [0, 0];
      const rect = canvas.getBoundingClientRect();
      const scaleX = canvas.width / rect.width;
      const scaleY = canvas.height / rect.height;
      return [(e.clientX - rect.left) * scaleX, (e.clientY - rect.top) * scaleY];
    },
    [],
  );

  // ── Pointer handlers ──
  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      e.preventDefault();
      const canvas = canvasRef.current;
      if (!canvas || !canvasReadyRef.current) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      finishStroke();
      // 中键 或 空格+左键 → 平移视图（不绘制）
      if (e.button === 1 || spaceDown.current) {
        isPanning.current = true;
        setPanning(true);
        panStart.current = { x: e.clientX, y: e.clientY, ox: offsetRef.current.x, oy: offsetRef.current.y };
        canvas.setPointerCapture(e.pointerId);
        return;
      }

      isDrawing.current = true;
      canvas.setPointerCapture(e.pointerId);

      const [x, y] = getCanvasCoords(e);

      if (tool === 'bucket') {
        const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const fillR = brushMode === 'normal' ? MASK_RGB[0] : 0;
        const fillG = brushMode === 'normal' ? MASK_RGB[1] : 0;
        const fillB = brushMode === 'normal' ? MASK_RGB[2] : 0;
        const fillA = brushMode === 'normal' ? 255 : 0;
        const changed = floodFillImageData(imageData, x, y, [fillR, fillG, fillB, fillA]);
        if (changed) ctx.putImageData(imageData, 0, 0);
        isDrawing.current = changed;
        return;
      }

      strokeBaseline.current = ctx.getImageData(0, 0, canvas.width, canvas.height);
      strokePoints.current = [{ x, y }];
    },
    [tool, brushMode, finishStroke, getCanvasCoords],
  );

  const drawStroke = useCallback(() => {
    const ctx = canvasRef.current?.getContext('2d');
    const baseline = strokeBaseline.current;
    const points = strokePoints.current;
    if (!ctx || !baseline || !points.length) return;
    ctx.putImageData(baseline, 0, 0);
    ctx.save();
    ctx.globalCompositeOperation = tool === 'brush' && brushMode === 'normal' ? 'source-over' : 'destination-out';
    ctx.strokeStyle = tool === 'brush' ? MASK_COLOR : '#000';
    ctx.lineWidth = brushSize;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(points[0].x, points[0].y);
    for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
    ctx.stroke();
    ctx.restore();
  }, [tool, brushMode, brushSize]);

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (isPanning.current) {
        const dx = e.clientX - panStart.current.x;
        const dy = e.clientY - panStart.current.y;
        setOffset({ x: panStart.current.ox + dx, y: panStart.current.oy + dy });
        return;
      }
      if (!canvasReadyRef.current || !isDrawing.current || tool === 'bucket') return;
      e.preventDefault();
      const [x, y] = getCanvasCoords(e);
      // 每个点都留下，一帧内只用最新的笔刷设置重画一次完整笔迹。
      strokePoints.current.push({ x, y });
      strokeFrames.schedule(drawStroke);
    },
    [drawStroke, getCanvasCoords, strokeFrames, tool],
  );

  const handlePointerUp = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (isPanning.current) {
        isPanning.current = false;
        setPanning(false);
        const canvas = canvasRef.current;
        if (canvas?.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
        return;
      }
      const canvas = canvasRef.current;
      if (canvas?.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
      finishStroke();
    },
    [finishStroke],
  );

  // ── Undo / Redo / Clear ──
  const handleUndo = useCallback(() => {
    if (!canvasReadyRef.current) return;
    finishStroke();
    setHistory((current) => {
      const newIdx = current.idx - 1;
      if (newIdx < 0) return current;
      restoreHistory(newIdx);
      return { ...current, idx: newIdx };
    });
  }, [finishStroke, restoreHistory]);

  const handleRedo = useCallback(() => {
    if (!canvasReadyRef.current) return;
    finishStroke();
    setHistory((current) => {
      const newIdx = current.idx + 1;
      if (newIdx >= historyRef.current.length) return current;
      restoreHistory(newIdx);
      return { ...current, idx: newIdx };
    });
  }, [finishStroke, restoreHistory]);

  const handleClear = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas || !canvasReadyRef.current) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    finishStroke();
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    pushHistory();
  }, [finishStroke, pushHistory]);

  // ── Save ──
  const handleSave = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas || !canvasReadyRef.current) return;
    strokeFrames.flush();
    // 画布内部是满 alpha；导出时统一乘以显示透明度，得到处处一致的半透明蒙版
    const out = document.createElement('canvas');
    try {
      out.width = canvas.width;
      out.height = canvas.height;
      const octx = out.getContext('2d');
      if (!octx) return;
      octx.globalAlpha = MASK_DISPLAY_ALPHA;
      octx.drawImage(canvas, 0, 0);
      const maskUrl = out.toDataURL('image/png');
      onSave(maskUrl);
    } finally {
      out.width = 1;
      out.height = 1;
    }
  }, [onSave, strokeFrames]);

  // ── Keyboard shortcuts ──
  useEffect(() => {
    if (!isOpen) return;

    const handleKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (isEditableTarget(target)) return;

      const editCommand = resolveUndoRedoShortcut(e);
      if (editCommand) {
        e.preventDefault();
        e.stopPropagation();
        if (editCommand === 'undo') handleUndo();
        else handleRedo();
        return;
      }

      if (e.ctrlKey || e.metaKey || e.altKey) return;

      switch (e.key.toLowerCase()) {
        case 'b':
          setTool('brush');
          setBrushMode((prev) => (prev === 'normal' ? 'alpha' : 'normal'));
          break;
        case 'e':
          setTool('eraser');
          break;
        case 'g':
          setTool('bucket');
          break;
        case 'r':
          handleClear();
          break;
      }
    };

    window.addEventListener('keydown', handleKey);
    const removeNativeEdit = addNativeEditCommandListener((command) => {
      const active = typeof document !== 'undefined' ? document.activeElement : null;
      if (isEditableTarget(active)) return false;
      if (command === 'undo') handleUndo();
      else handleRedo();
      return true;
    });
    return () => {
      window.removeEventListener('keydown', handleKey);
      removeNativeEdit();
    };
  }, [isOpen, handleClear, handleUndo, handleRedo]);

  // ── 滚轮缩放（非 passive，允许 preventDefault）──
  useEffect(() => {
    if (!isOpen) return;
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const delta = e.deltaY > 0 ? -0.12 : 0.12;
      setScale((prev) => Math.max(0.5, Math.min(6, Math.round((prev + prev * delta) * 100) / 100)));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [isOpen]);

  // ── 缩放级别 / 窗口变化后，重算光标换算比例 ──
  useEffect(() => {
    if (!isOpen) return;
    const id = requestAnimationFrame(recomputeDispScale);
    window.addEventListener('resize', recomputeDispScale);
    return () => {
      cancelAnimationFrame(id);
      window.removeEventListener('resize', recomputeDispScale);
    };
  }, [isOpen, scale, recomputeDispScale]);

  // ── 空格键：进入/退出平移就绪态 ──
  useEffect(() => {
    if (!isOpen) return;
    const down = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA') return;
      if (e.code === 'Space') {
        e.preventDefault();
        spaceDown.current = true;
        setPanReady(true);
      }
    };
    const up = (e: KeyboardEvent) => {
      if (e.code === 'Space') {
        spaceDown.current = false;
        setPanReady(false);
      }
    };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
    };
  }, [isOpen]);

  if (!isOpen) return null;

  // 画笔光标圆圈的屏幕直径 = 笔刷画布尺寸 × 显示换算比例（含缩放），保证与实际笔触一致
  const cursorD = Math.max(6, Math.round(brushSize * dispScale));

  return createPortal(
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-label={t('画笔蒙版')} tabIndex={-1} data-tauri-drag-region className="matting-overlay">
      <div className="matting-toolbar-dock">
        <MattingToolbar
          onCancel={onClose}
          onSave={handleSave}
          onToolChange={setTool}
          onBrushSizeChange={setBrushSize}
          onBrushModeChange={setBrushMode}
          onUndo={handleUndo}
          onRedo={handleRedo}
          onClear={handleClear}
          canUndo={canvasReady && history.idx > 0}
          canRedo={canvasReady && history.idx < history.len - 1}
          canSave={canvasReady}
        />
        <ImageEditorZoomControls
          scale={scale}
          minScale={0.5}
          maxScale={6}
          onZoomChange={handleZoomChange}
          onReset={resetView}
        />
      </div>

      <div data-tauri-drag-region className="matting-stage" ref={stageRef}>
        <div
          className="matting-zoom"
          style={{ transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})` }}
        >
          <div className="matting-viewport">
            <img
              ref={imageRef}
              src={imageUrl}
              alt="Editing"
              className="matting-image"
              draggable={false}
            />
            <canvas
              ref={canvasRef}
              className={`matting-canvas${tool === 'bucket' ? ' cursor-crosshair' : ''}`}
              style={{
                opacity: MASK_DISPLAY_ALPHA,
                ...(panReady
                  ? { cursor: panning ? 'grabbing' : 'grab' }
                  : tool !== 'bucket'
                    ? {
                        cursor: `url('data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="${cursorD}" height="${cursorD}" viewBox="0 0 ${cursorD} ${cursorD}"><circle cx="${cursorD / 2}" cy="${cursorD / 2}" r="${cursorD / 2 - 1}" fill="none" stroke="white" stroke-width="1" opacity="0.8"/></svg>') ${cursorD / 2} ${cursorD / 2}, auto`,
                      }
                    : {}),
              }}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
            />
          </div>
        </div>

      </div>
      {loadFailed && <p role="alert" className="ui-alert ui-alert--danger absolute bottom-3 left-3">{t('{label}加载失败', { label: t('画笔蒙版') })}</p>}
    </div>,
    document.body,
  );
}
