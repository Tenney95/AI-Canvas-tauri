/**
 * useComposer — 图片合成编辑器的图层、画布、工具与撤销栈
 *
 * 图层数组顺序即 z 轴（末尾 = 最上层）。所有「带尺寸」的图层以中心为原点
 * （x/y 为中心点），便于 Transformer 绕中心旋转/缩放。
 *
 * 状态模型：layers / canvas / selectedId 均以 ref 为唯一事实来源，setState 只
 * 接收「已算好的值」而不是更新器函数。这样既能在同一 tick 内连续读写（历史快照
 * 需要读最新值），也避免 StrictMode 双调用把更新器执行两次导致重复添加图层。
 *
 * 撤销栈：所有会改变画面的操作先调用 pushHistory() 存快照。连续操作（拖滑块、
 * 方向键微调）传相同的 tag，短时间内的重复快照会被合并成一条。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { generateId } from '../../../../../store/useAppStore';
import { loadSafeImage } from '../imageUtils';
import { loadComposerImageSource } from './composerImageSource';
import { prepareComposerAlpha } from './composerAlpha';
import { t } from '../../../../../i18n';
import {
  estimateRgbaBytes,
  getComposerRetainedSourceBudgetError,
  MAX_COMPOSER_SOURCE_RGBA_BYTES,
} from '../imageResourceBudget';
import {
  releaseUnreachableComposerObjectUrls,
  trimComposerHistoryToImageBudget,
  type ComposerLayerSnapshot,
} from './composerHistoryBudget';
import { DEFAULT_ADJUSTMENTS } from '../../../../../types/composerTypes';
import type {
  BrushSettings,
  CanvasSettings,
  ComposerTool,
  ImageAdjustments,
  ImageLayer,
  Layer,
  LayerType,
} from '../../../../../types/composerTypes';

const newId = () => `layer-${generateId()}`;

/** 撤销栈条数上限；图片对象会被浅快照继续引用，另受解码字节预算约束。 */
const HISTORY_LIMIT = 80;
/** 同 tag 的连续操作在此毫秒内合并为一条历史 */
const HISTORY_MERGE_MS = 600;

const DEFAULT_CANVAS: CanvasSettings = { width: 1024, height: 1024, bg: 'transparent' };

const baseProps = (id: string, name: string, x: number, y: number) => ({
  id,
  name,
  x,
  y,
  rotation: 0,
  scaleX: 1,
  scaleY: 1,
  opacity: 1,
  visible: true,
  locked: false,
  blendMode: 'source-over' as const,
});

interface Snapshot extends ComposerLayerSnapshot {
  layers: Layer[];
  canvas: CanvasSettings;
  selectedId: string | null;
}

export type ComposerApi = ReturnType<typeof useComposer>;

/** 预览只改变本帧的显示集合。若子层又被分层，也要隐藏它的后代。 */
export function previewSplitSource(layers: Layer[], group?: ImageLayer['splitGroup']): Layer[] {
  if (!group?.sourceId || !layers.some((layer) => layer.id === group.sourceId)) return layers;
  const hidden = new Set<string>();
  const children = new Map<string, string[]>();
  for (const layer of layers) {
    if (layer.type !== 'image' || !layer.splitGroup) continue;
    const { id, sourceId } = layer.splitGroup;
    if (id === group.id) hidden.add(layer.id);
    if (sourceId) {
      const ids = children.get(sourceId) ?? [];
      ids.push(layer.id);
      children.set(sourceId, ids);
    }
  }
  if (!hidden.size) return layers;
  for (const id of hidden) {
    for (const child of children.get(id) ?? []) hidden.add(child);
  }
  return layers.map((layer) => {
    if (layer.id === group.sourceId) return { ...layer, visible: true };
    if (hidden.has(layer.id)) return { ...layer, visible: false };
    return layer;
  });
}

export function useComposer() {
  const [layers, setLayersState] = useState<Layer[]>([]);
  const [selectedId, setSelectedIdState] = useState<string | null>(null);
  const [canvas, setCanvasState] = useState<CanvasSettings>(DEFAULT_CANVAS);
  const [tool, setToolState] = useState<ComposerTool>('select');
  const [brush, setBrushState] = useState<BrushSettings>({ color: '#ffffff', size: 12 });
  const [historyDepth, setHistoryDepth] = useState({ past: 0, future: 0 });
  const [retainedImageBytes, setRetainedImageBytes] = useState(0);

  const layersRef = useRef<Layer[]>([]);
  const canvasRef = useRef<CanvasSettings>(DEFAULT_CANVAS);
  const selectedIdRef = useRef<string | null>(null);

  const pastRef = useRef<Snapshot[]>([]);
  const futureRef = useRef<Snapshot[]>([]);
  const lastTagRef = useRef<{ tag: string; at: number } | null>(null);
  const imageLoadQueueRef = useRef<Promise<void>>(Promise.resolve());
  const imageSession = useRef(0);
  const ownedObjectUrlsRef = useRef<Set<string>>(new Set());
  const pendingOwnedObjectUrlsRef = useRef<Set<string>>(new Set());

  const releaseUnreachableOwnedObjectUrls = useCallback((currentLayers = layersRef.current) => {
    releaseUnreachableComposerObjectUrls(
      ownedObjectUrlsRef.current,
      pendingOwnedObjectUrlsRef.current,
      [
        currentLayers,
        ...pastRef.current.map((item) => item.layers),
        ...futureRef.current.map((item) => item.layers),
      ],
    );
  }, []);

  const releaseOwnedObjectUrls = useCallback(() => {
    imageSession.current += 1;
    pendingOwnedObjectUrlsRef.current.clear();
    releaseUnreachableComposerObjectUrls(
      ownedObjectUrlsRef.current,
      pendingOwnedObjectUrlsRef.current,
      [],
    );
  }, []);

  useEffect(() => releaseOwnedObjectUrls, [releaseOwnedObjectUrls]);

  /* ── 基础写入（ref 与 state 同步） ── */
  const commitLayers = useCallback((next: Layer[]) => {
    const trimmedHistory = trimComposerHistoryToImageBudget(
      next,
      pastRef.current,
      futureRef.current,
    );
    if (trimmedHistory.past !== pastRef.current || trimmedHistory.future !== futureRef.current) {
      pastRef.current = trimmedHistory.past;
      futureRef.current = trimmedHistory.future;
      setHistoryDepth({ past: trimmedHistory.past.length, future: trimmedHistory.future.length });
    }
    const budgetError = getComposerRetainedSourceBudgetError(trimmedHistory.totalBytes);
    if (budgetError) {
      releaseUnreachableOwnedObjectUrls();
      throw new RangeError(budgetError);
    }
    setRetainedImageBytes(trimmedHistory.totalBytes);
    layersRef.current = next;
    setLayersState(next);
    releaseUnreachableOwnedObjectUrls(next);
  }, [releaseUnreachableOwnedObjectUrls]);

  const setSelectedId = useCallback((id: string | null) => {
    selectedIdRef.current = id;
    setSelectedIdState(id);
  }, []);

  const commitCanvas = useCallback((next: CanvasSettings) => {
    canvasRef.current = next;
    setCanvasState(next);
  }, []);

  /* ── 撤销栈 ── */
  const syncHistoryDepth = useCallback(() => {
    setHistoryDepth({ past: pastRef.current.length, future: futureRef.current.length });
  }, []);

  const snapshot = useCallback((): Snapshot => ({
    layers: layersRef.current,
    canvas: canvasRef.current,
    selectedId: selectedIdRef.current,
  }), []);

  /**
   * 记录一条历史。tag 相同且间隔很短的连续操作会合并，
   * 避免拖一次滑块就压进几十条快照。
   */
  const pushHistory = useCallback((tag?: string) => {
    const now = Date.now();
    if (tag && lastTagRef.current?.tag === tag && now - lastTagRef.current.at < HISTORY_MERGE_MS) {
      lastTagRef.current.at = now;
      return;
    }
    lastTagRef.current = tag ? { tag, at: now } : null;
    pastRef.current = [...pastRef.current, snapshot()].slice(-HISTORY_LIMIT);
    futureRef.current = [];
    syncHistoryDepth();
    releaseUnreachableOwnedObjectUrls();
  }, [releaseUnreachableOwnedObjectUrls, snapshot, syncHistoryDepth]);

  const applySnapshot = useCallback((snap: Snapshot) => {
    commitLayers(snap.layers);
    commitCanvas(snap.canvas);
    setSelectedId(snap.layers.some((l) => l.id === snap.selectedId) ? snap.selectedId : null);
  }, [commitCanvas, commitLayers, setSelectedId]);

  const undo = useCallback(() => {
    const snap = pastRef.current.pop();
    if (!snap) return;
    futureRef.current = [...futureRef.current, snapshot()].slice(-HISTORY_LIMIT);
    lastTagRef.current = null;
    applySnapshot(snap);
    syncHistoryDepth();
  }, [applySnapshot, snapshot, syncHistoryDepth]);

  const redo = useCallback(() => {
    const snap = futureRef.current.pop();
    if (!snap) return;
    pastRef.current = [...pastRef.current, snapshot()].slice(-HISTORY_LIMIT);
    lastTagRef.current = null;
    applySnapshot(snap);
    syncHistoryDepth();
  }, [applySnapshot, snapshot, syncHistoryDepth]);

  const clearHistory = useCallback(() => {
    pastRef.current = [];
    futureRef.current = [];
    lastTagRef.current = null;
    setRetainedImageBytes(trimComposerHistoryToImageBudget(
      layersRef.current,
      [],
      [],
    ).totalBytes);
    syncHistoryDepth();
    releaseUnreachableOwnedObjectUrls();
  }, [releaseUnreachableOwnedObjectUrls, syncHistoryDepth]);

  const selectedLayer = layers.find((l) => l.id === selectedId) ?? null;

  /* ── 图层增删改 ── */

  /** 修改图层。tag 用于合并连续修改（如滑块），传 null 表示不记历史 */
  const updateLayer = useCallback((id: string, patch: Partial<Layer>, tag?: string | null) => {
    if (tag !== null) pushHistory(tag);
    commitLayers(layersRef.current.map((l) => (l.id === id ? ({ ...l, ...patch } as Layer) : l)));
  }, [commitLayers, pushHistory]);

  const removeLayer = useCallback((id: string) => {
    pushHistory();
    commitLayers(layersRef.current.filter((l) => l.id !== id));
    if (selectedIdRef.current === id) setSelectedId(null);
  }, [commitLayers, pushHistory, setSelectedId]);

  const duplicateLayer = useCallback((id: string) => {
    const idx = layersRef.current.findIndex((l) => l.id === id);
    if (idx < 0) return;
    pushHistory();
    const copyId = newId();
    const src = layersRef.current[idx];
    const copy = { ...src, id: copyId, name: t('{name} 副本', { name: src.name }), x: src.x + 24, y: src.y + 24 } as Layer;
    if (copy.type === 'image') delete copy.splitGroup;
    const next = layersRef.current.slice();
    next.splice(idx + 1, 0, copy);
    commitLayers(next);
    setSelectedId(copyId);
  }, [commitLayers, pushHistory, setSelectedId]);

  /** dir: 'up'|'down' 相邻交换；'top'|'bottom' 置顶/置底 */
  const reorderLayer = useCallback((id: string, dir: 'up' | 'down' | 'top' | 'bottom') => {
    const idx = layersRef.current.findIndex((l) => l.id === id);
    if (idx < 0) return;
    pushHistory();
    const next = layersRef.current.slice();
    const [item] = next.splice(idx, 1);
    if (dir === 'top') next.push(item);
    else if (dir === 'bottom') next.unshift(item);
    else if (dir === 'up') next.splice(Math.min(idx + 1, next.length), 0, item);
    else next.splice(Math.max(idx - 1, 0), 0, item);
    commitLayers(next);
  }, [commitLayers, pushHistory]);

  /** 拖动图层列表重排：把 from 位置的图层插到 to 位置（均为 layers 数组下标） */
  const moveLayerToIndex = useCallback((from: number, to: number) => {
    const list = layersRef.current;
    if (from === to || from < 0 || from >= list.length || to < 0 || to >= list.length) return;
    pushHistory();
    const next = list.slice();
    const [item] = next.splice(from, 1);
    next.splice(to, 0, item);
    commitLayers(next);
  }, [commitLayers, pushHistory]);

  const addLayer = useCallback((layer: Layer) => {
    pushHistory();
    commitLayers([...layersRef.current, layer]);
    setSelectedId(layer.id);
  }, [commitLayers, pushHistory, setSelectedId]);

  const enqueueImageOperation = useCallback(<T,>(operation: () => Promise<T>): Promise<T> => {
    const session = imageSession.current;
    const task = imageLoadQueueRef.current
      .catch(() => undefined)
      .then(() => {
        if (session !== imageSession.current) throw new Error(t('编辑器已关闭'));
        return operation();
      });
    imageLoadQueueRef.current = task.then(() => undefined, () => undefined);
    return task;
  }, []);

  const reserveImageBytes = useCallback(({ width, height }: { width: number; height: number }, count = 1) => {
    const additional = estimateRgbaBytes(width, height);
    if (!additional) throw new RangeError('图片图层尺寸无效，请重新添加图片');
    const bytes = additional.bytes * count;
    const trimmed = trimComposerHistoryToImageBudget(
      layersRef.current, pastRef.current, futureRef.current, MAX_COMPOSER_SOURCE_RGBA_BYTES, bytes,
    );
    const budgetError = getComposerRetainedSourceBudgetError(trimmed.totalBytes);
    if (budgetError) throw new RangeError(budgetError);
    if (trimmed.past !== pastRef.current || trimmed.future !== futureRef.current) {
      pastRef.current = trimmed.past;
      futureRef.current = trimmed.future;
      syncHistoryDepth();
    }
    releaseUnreachableOwnedObjectUrls();
    setRetainedImageBytes(trimmed.totalBytes - bytes);
  }, [releaseUnreachableOwnedObjectUrls, syncHistoryDepth]);

  /** 节点底图按画板边界对位，后加素材居中留边，完整分层组保留像素坐标。 */
  const addImageLayer = useCallback(async (
    src: string,
    label = t('图片'),
    onLoaded?: (image: HTMLImageElement) => void,
    fitToCanvas: boolean | 'seed' = true,
    splitGroup?: ImageLayer['splitGroup'],
  ) => enqueueImageOperation(async () => {
    const session = imageSession.current;
    const checkSession = () => {
      if (session !== imageSession.current) throw new Error(t('编辑器已关闭'));
    };
    const beforeDecode = (size: { width: number; height: number }) => {
      checkSession();
      reserveImageBytes(size);
    };
    // 底图与普通导入均允许生成大图工作副本，完整分层组须逐像素对齐。
    const loaded = fitToCanvas ? await loadComposerImageSource(src, beforeDecode)
      : { src, image: await loadSafeImage(src, { label: '合成器源图', beforeDecode }) };
    const workingCopy = loaded.src !== src;
    try {
      checkSession();
      const { naturalWidth: width, naturalHeight: height } = loaded.image;
      reserveImageBytes({ width, height });
      onLoaded?.(loaded.image);
      if (splitGroup) prepareComposerAlpha(loaded.image);
      const cv = canvasRef.current;
      const padding = workingCopy ? 1 : 0.9;
      const fit = fitToCanvas === true ? Math.min(1, Math.min(cv.width / width, cv.height / height) * padding) : 1;
      addLayer({
        ...baseProps(newId(), workingCopy ? t('{name}（工作副本）', { name: label }) : label, cv.width / 2, cv.height / 2),
        type: 'image', src: loaded.src, image: loaded.image, width, height,
        originalSize: loaded.originalSize, splitGroup,
        scaleX: fitToCanvas === 'seed' ? cv.width / width : fit,
        scaleY: fitToCanvas === 'seed' ? cv.height / height : fit,
        adjustments: { ...DEFAULT_ADJUSTMENTS },
      });
      if (workingCopy) ownedObjectUrlsRef.current.add(loaded.src);
      return workingCopy ? { width, height } : undefined;
    } catch (error) {
      if (workingCopy) URL.revokeObjectURL(loaded.src);
      throw error;
    }
  }), [addLayer, enqueueImageOperation, reserveImageBytes]);

  const replaceImageLayer = useCallback((id: string, src: string) => enqueueImageOperation(async () => {
    const session = imageSession.current;
    const img = await loadSafeImage(src, { label: '合成器源图', beforeDecode: reserveImageBytes });
    if (session !== imageSession.current) throw new Error(t('编辑器已关闭'));
    prepareComposerAlpha(img);
    updateLayer(id, {
      image: img,
      src,
      originalSize: undefined,
      width: img.naturalWidth,
      height: img.naturalHeight,
    } as Partial<Layer>);
    return img;
  }), [enqueueImageOperation, reserveImageBytes, updateLayer]);

  /** 先验证和解码整组。最后一次性隐藏原图、插入新层，撤销时还原原来的选择和变换。 */
  const insertRegisteredLayers = useCallback((
    source: ImageLayer, urls: readonly string[], isCurrent: () => boolean,
    range = { min: 3, max: 6 },
  ) => enqueueImageOperation(async () => {
    const fresh = () => isCurrent() && layersRef.current.includes(source);
    if (!fresh()) return false;
    if (urls.length < range.min || urls.length > range.max || !urls.every(Boolean)) {
      throw new Error(t('分层结果不完整，请在画布中查看原任务'));
    }
    const parts: ImageLayer[] = [];
    const splitGroup = { id: newId(), sourceId: source.id };
    for (const [index, src] of urls.entries()) {
      const image = await loadSafeImage(src, {
        label: '合成器源图',
        beforeDecode: (size) => {
          if (!fresh()) throw new Error(t('分层结果已保留在画布，当前图层已更改'));
          if (index === 0) {
            try { reserveImageBytes(size, urls.length); }
            catch (cause) {
              throw new RangeError(t('图层超出编辑内存上限，完整结果已保留在画布'), { cause });
            }
          } else if (size.width !== parts[0].width || size.height !== parts[0].height) {
            throw new Error(t('图层尺寸不一致，无法按原始像素位置合成'));
          }
        },
      });
      if (!fresh()) return false;
      const { naturalWidth: width, naturalHeight: height } = image;
      if (index > 0 && (width !== parts[0].width || height !== parts[0].height)) {
        throw new Error(t('图层尺寸不一致，无法按原始像素位置合成'));
      }
      prepareComposerAlpha(image);
      parts.push({
        ...source, id: newId(), name: index === 0 ? t('背景图层') : t('图层 {index}', { index: index + 1 }),
        src, image, width, height, splitGroup, originalSize: undefined, adjustments: { ...source.adjustments },
        scaleX: source.scaleX * source.width / width, scaleY: source.scaleY * source.height / height,
      });
    }
    const next = layersRef.current.slice();
    next.splice(next.indexOf(source), 1, { ...source, visible: false }, ...parts);
    pushHistory();
    commitLayers(next);
    // 等待期间用户可能已经开始操作其他图层或切换到画笔。
    if (selectedIdRef.current === source.id) setSelectedId(parts[parts.length - 1].id);
    return true;
  }), [commitLayers, enqueueImageOperation, pushHistory, reserveImageBytes, setSelectedId]);

  /** 浏览器 File/剪贴板用 object URL，避免把整张图片再膨胀成 Base64 字符串。 */
  const addImageFileLayer = useCallback(async (file: File, label = file.name || t('图片')) => {
    const src = URL.createObjectURL(file);
    ownedObjectUrlsRef.current.add(src);
    pendingOwnedObjectUrlsRef.current.add(src);
    try {
      await addImageLayer(src, label);
      pendingOwnedObjectUrlsRef.current.delete(src);
      releaseUnreachableOwnedObjectUrls();
    } catch (error) {
      pendingOwnedObjectUrlsRef.current.delete(src);
      if (ownedObjectUrlsRef.current.delete(src)) URL.revokeObjectURL(src);
      throw error;
    }
  }, [addImageLayer, releaseUnreachableOwnedObjectUrls]);

  const addText = useCallback((text = t('双击编辑文字'), label = t('文字')) => {
    const cv = canvasRef.current;
    const id = newId();
    addLayer({
      ...baseProps(id, label, cv.width / 2, cv.height / 2),
      type: 'text',
      text,
      fontSize: Math.round(cv.height / 14),
      fontFamily: 'sans-serif',
      fontStyle: 'bold',
      fill: '#ffffff',
      align: 'center',
      width: Math.round(cv.width * 0.6),
      lineHeight: 1.2,
      letterSpacing: 0,
      stroke: '#000000',
      strokeWidth: 0,
      shadow: false,
    });
  }, [addLayer]);

  const addShape = useCallback((type: Extract<LayerType, 'rect' | 'ellipse' | 'line' | 'arrow'>) => {
    const cv = canvasRef.current;
    const cx = cv.width / 2;
    const cy = cv.height / 2;
    const s = Math.min(cv.width, cv.height) * 0.3;
    const id = newId();
    if (type === 'rect' || type === 'ellipse') {
      addLayer({
        ...baseProps(id, t(type === 'rect' ? '矩形' : '椭圆'), cx, cy),
        type,
        width: s,
        height: s * 0.7,
        fill: '#6366f1',
        stroke: '#ffffff',
        strokeWidth: 0,
        cornerRadius: 0,
      });
    } else {
      addLayer({
        ...baseProps(id, t(type === 'line' ? '直线' : '箭头'), cx - s / 2, cy),
        type,
        points: [0, 0, s, 0],
        stroke: '#ffffff',
        strokeWidth: Math.max(2, Math.round(s / 30)),
      });
    }
  }, [addLayer]);

  /** 收笔时落一条画笔/橡皮图层（points 为画布绝对坐标，图层原点取 0,0） */
  const addBrushStroke = useCallback((points: number[], erase: boolean) => {
    if (points.length < 4) return;
    const id = newId();
    addLayer({
      ...baseProps(id, t(erase ? '橡皮' : '画笔'), 0, 0),
      type: 'brush',
      points,
      stroke: brush.color,
      strokeWidth: brush.size,
      erase,
    });
  }, [addLayer, brush.color, brush.size]);

  /* ── 画布 ── */
  const updateCanvas = useCallback((patch: Partial<CanvasSettings>, tag?: string | null) => {
    if (tag !== null) pushHistory(tag);
    commitCanvas({ ...canvasRef.current, ...patch });
  }, [commitCanvas, pushHistory]);

  /* ── 便捷操作 ── */
  const flipLayer = useCallback((id: string, axis: 'x' | 'y') => {
    const layer = layersRef.current.find((l) => l.id === id);
    if (!layer) return;
    updateLayer(id, axis === 'x' ? { scaleX: -layer.scaleX } : { scaleY: -layer.scaleY });
  }, [updateLayer]);

  const resetTransform = useCallback((id: string) => {
    updateLayer(id, { rotation: 0, scaleX: 1, scaleY: 1 });
  }, [updateLayer]);

  const setAdjustments = useCallback((id: string, patch: Partial<ImageAdjustments>, tag?: string | null) => {
    const layer = layersRef.current.find((l) => l.id === id);
    if (!layer || layer.type !== 'image') return;
    updateLayer(id, { adjustments: { ...layer.adjustments, ...patch } } as Partial<Layer>, tag);
  }, [updateLayer]);

  const resetAdjustments = useCallback((id: string) => {
    updateLayer(id, { adjustments: { ...DEFAULT_ADJUSTMENTS } } as Partial<Layer>);
  }, [updateLayer]);

  const setTool = useCallback((next: ComposerTool) => {
    setToolState(next);
    if (next !== 'select') setSelectedId(null);
  }, [setSelectedId]);

  const setBrush = useCallback((patch: Partial<BrushSettings>) => {
    setBrushState((prev) => ({ ...prev, ...patch }));
  }, []);

  const reset = useCallback(() => {
    commitLayers([]);
    setSelectedId(null);
    commitCanvas(DEFAULT_CANVAS);
    setToolState('select');
    clearHistory();
    releaseOwnedObjectUrls();
  }, [clearHistory, commitCanvas, commitLayers, releaseOwnedObjectUrls, setSelectedId]);

  return {
    layers,
    layersRef,
    selectedId,
    setSelectedId,
    selectedLayer,
    canvas,
    canvasRef,
    updateCanvas,
    tool,
    setTool,
    brush,
    setBrush,
    updateLayer,
    removeLayer,
    duplicateLayer,
    reorderLayer,
    moveLayerToIndex,
    addImageLayer,
    addImageFileLayer,
    replaceImageLayer,
    insertRegisteredLayers,
    addText,
    addShape,
    addBrushStroke,
    flipLayer,
    resetTransform,
    setAdjustments,
    resetAdjustments,
    pushHistory,
    undo,
    redo,
    canUndo: historyDepth.past > 0,
    canRedo: historyDepth.future > 0,
    retainedImageBytes,
    clearHistory,
    reset,
  };
}
