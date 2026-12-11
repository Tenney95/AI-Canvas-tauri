/**
 * ImageNode 图像节点 — 在画布上渲染图像内容，支持上传/粘贴图片、遮罩编辑、工具栏、全屏预览
 */
import { memo, lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { canEnableSingleFileGrouping } from '../../store/store.groups';
import { Handle, Position } from '@xyflow/react';
import type { Node } from '@xyflow/react';
import type {
  AnnotationLayerProps,
  PointEditEditorProps,
} from '@tenney95/xiaoluo-image-editor';
import '@tenney95/xiaoluo-image-editor/style.css';
import type { BaseNodeData, ImageAnnotationLayer as ImageAnnotationLayerData } from '../../types';
import { selectRegisteredImageLayers } from './shared/image/composer/registeredImageLayers';
import NodeLabel from './shared/NodeLabel';
import GooeyBtn from './shared/GooeyBtn';
import ImageNodeToolbar from './shared/image/ImageNodeToolbar';
import NodeToolbarShell from './shared/NodeToolbarShell';
import ResizeHandle from './shared/ResizeHandle';
import FullscreenOverlay from '../shared/FullscreenOverlay';
import CanvasImagePreview from '../shared/CanvasImagePreview';
import NodeError from './shared/NodeError';
import ModelDownloadDialog from '../shared/ModelDownloadDialog';
import { computeImageNodeDimensions } from './shared/image/imageUtils';
import CanvasPreviewImage from './shared/image/CanvasPreviewImage';
import { useNodeRename } from './shared/useNodeRename';
import { useSourceFileUpload } from './shared/useSourceFileUpload';
import { useAppStore, generateId } from '../../store/useAppStore';
import { saveDataUrlToProjectData, buildNodeFileName } from '../../services/fileService';
import { copyImage as copyImageToClipboard } from '../../services/clipboardService';
import { startImageOutpaint } from '../../services/imageOutpaintService';
import type { OutpaintSettings } from '../../types/media';
import { executeGenerationWithImagePromptChoice as executeGeneration } from '../../services/imagePromptOverflowService';
import { useCompletionFlash } from '../../hooks/useCompletionFlash';
import { flushPendingAutoSave } from '../../hooks/useAutoSave';
import { useCanvasNodeLodPreviewRevision, useCanvasNodeLodProtection } from '../../hooks/useCanvasNodeLod';
import { createPresetNode } from './shared/toolbar/presetAction';
import type { CameraStudioResult } from './shared/image/cameraStudio';
import {
  useReferencedImageRevisions,
  withPreviewRevision,
} from '../../hooks/useReferencedImageWatcher';
import {
  cancelCanvasDerivation,
  completeCanvasDerivation,
  isCanvasDerivationFresh,
  registerCanvasDerivation,
  type CanvasDerivationGuard,
} from '../../services/canvasDerivationGuard';
import { useImageNodeOnnxActions } from './shared/image/useImageNodeOnnxActions';
import { useT } from '../../i18n';
import { getCanvasNodeById } from '../../utils/canvasRenderProjection';
import { getImageLoadRetryDelay, isRetryableImageSource } from '../../utils/imageLoadRetry';
import NodeGenerationProgress from './shared/NodeGenerationProgress';
import MediaTaskStatus from './shared/MediaTaskStatus';

const MattingEditor = lazy(() => import('./shared/image/MattingEditor'));
const CustomGridEditor = lazy(() => import('./shared/image/CustomGridEditor'));
const ExpandEditor = lazy(() => import('./shared/image/ExpandEditor'));
const CropEditor = lazy(() => import('./shared/image/CropEditor'));
const ImageComposerEditor = lazy(() => import('./shared/image/composer/ImageComposerEditor'));
const CameraStudioPanel = lazy(() => import('./shared/image/CameraStudioPanel'));
const gridSourceFields = ['type', 'imageUrl', 'thumbnailUrl', 'sourceUrl', 'filePath', 'relativePath',
  'storageRootRef', 'assetId', 'artifactId', 'mediaVersion'] as const;
interface ImageGridRequest {
  guard: CanvasDerivationGuard;
  imageUrl: string;
  sourceIn: (nodes: Node<BaseNodeData>[]) => Node<BaseNodeData> | undefined;
}
const fullscreenRequests: { pending?: CanvasDerivationGuard } = import.meta.hot?.data.imageFullscreenRequests ?? {};
if (import.meta.hot) import.meta.hot.data.imageFullscreenRequests = fullscreenRequests;

const loadImageEditorRuntime = () => import('@tenney95/xiaoluo-image-editor');

type DeferredAnnotationLayerProps = Omit<AnnotationLayerProps, 'layer'> & {
  layer: unknown;
  legacyUrl?: string;
  onLegacyError?: () => void;
};

const AnnotationLayer = lazy(async () => {
  const runtime = await loadImageEditorRuntime();
  const RuntimeAnnotationLayer = runtime.AnnotationLayer;
  return {
    default: function DeferredAnnotationLayer({
      layer,
      legacyUrl,
      onLegacyError,
      ...props
    }: DeferredAnnotationLayerProps) {
      if (runtime.isImageAnnotationLayer(layer)) {
        return <RuntimeAnnotationLayer {...props} layer={layer} />;
      }
      return legacyUrl ? (
        <img
          src={legacyUrl}
          alt="Annotation"
          className="image-preview-mask"
          onError={onLegacyError}
        />
      ) : null;
    },
  };
});

type DeferredPointEditEditorProps = Omit<PointEditEditorProps, 'initialAnnotationLayer'> & {
  initialAnnotationLayer?: unknown;
};

const PointEditEditor = lazy(async () => {
  const runtime = await loadImageEditorRuntime();
  const RuntimePointEditEditor = runtime.PointEditEditor;
  return {
    default: function DeferredPointEditEditor({
      initialAnnotationLayer,
      ...props
    }: DeferredPointEditEditorProps) {
      return (
        <RuntimePointEditEditor
          {...props}
          initialAnnotationLayer={runtime.isImageAnnotationLayer(initialAnnotationLayer)
            ? initialAnnotationLayer
            : undefined}
        />
      );
    },
  };
});

function startEditedImage({ id, label, nodeWidth, operation, pending, t }: {
  id: string;
  label: BaseNodeData['label'];
  nodeWidth: number;
  operation: 'crop' | 'compose';
  pending: { current: CanvasDerivationGuard | null };
  t: ReturnType<typeof useT>;
}): boolean {
  const store = useAppStore.getState();
  const currentPos = store.nodes.find((node) => node.id === id)?.position || { x: 0, y: 0 };
  const newNodeId = `node-${generateId()}`;
  const projectId = store.currentProjectId;
  const derivation = registerCanvasDerivation(store, id, {
    placeholderNodeId: newNodeId,
    onCancel: () => {
      const liveStore = useAppStore.getState();
      if (liveStore.currentProjectId !== projectId) return;
      liveStore.setNodes(liveStore.nodes.filter((node) => node.id !== newNodeId));
    },
  });
  if (!derivation) {
    store.showToast(t('图片节点已失效，请重试'), 'error');
    return false;
  }
  pending.current = derivation;

  store.addNode({
    id: newNodeId,
    type: 'ai-image',
    position: { x: currentPos.x + nodeWidth + 40, y: currentPos.y },
    data: {
      label: t(operation === 'crop' ? '{name} 裁切' : '{name} 合成', { name: label || t('图像') }),
      type: 'ai-image',
      role: 'source',
      status: 'loading',
      nodeWidth,
      nodeHeight: 158,
    },
  });
  return true;
}

/* ════════════════════════════════════════════
   AIImageNode
   ════════════════════════════════════════════ */
function AIImageNode({ id, data, selected }: { id: string; data: BaseNodeData; selected?: boolean }) {
  const t = useT();
  const justCompleted = useCompletionFlash(data.status);
  const updateNodeData = useAppStore((s) => s.updateNodeData);
  const updateNodeDataTransient = useAppStore((s) => s.updateNodeDataTransient);
  const commitToHistory = useAppStore((s) => s.commitToHistory);
  const previewProjectId = useAppStore((s) => s.currentProjectId);
  const isSingleSelection = useAppStore((s) => s.selectedNodeIds.length <= 1);
  const isSource = data.role === 'source';
  const nodeWidth = (data.nodeWidth as number) || 280;
  const nodeHeight = (data.nodeHeight as number) || 158;

  // ── Resize handler ──
  const handleResize = useCallback(
    (newWidth: number, newHeight: number) => {
      updateNodeDataTransient(id, { nodeWidth: newWidth, nodeHeight: newHeight } as Partial<BaseNodeData>);
    },
    [id, updateNodeDataTransient],
  );

  // ── Upload ──
  const { isUploading, handleUpload: doUpload } = useSourceFileUpload('.png,.jpg,.jpeg,.gif,.webp,.svg');

  const handleUpload = useCallback(async () => {
    const result = await doUpload();
    if (!result) return;
    const img = new Image();
    img.onload = () => {
      const contentWidth = nodeWidth - 4;
      const naturalRatio = img.naturalWidth / img.naturalHeight;
      const previewHeight = Math.round(contentWidth / naturalRatio);
      const newHeight = Math.max(120, previewHeight + 4);
      updateNodeData(id, {
        imageUrl: result.dataUrl,
        filePath: result.filePath,
        fileName: result.fileName,
        label: result.fileName,
        status: 'success',
        nodeHeight: newHeight,
        imageWidth: img.naturalWidth,
        imageHeight: img.naturalHeight,
        annotation: undefined,
        annotationLayer: undefined,
      } as Partial<BaseNodeData>);
    };
    img.src = result.dataUrl;
  }, [doUpload, id, nodeWidth, updateNodeData]);

  const [isCameraStudio, setIsCameraStudio] = useState(false);
  // 加载状态按来源记账：来源一变旧状态自然失效，无需 effect 逐个重置
  const [imgState, setImgState] = useState<{
    src?: string;
    loaded?: boolean;
    failed?: boolean;
    retryAttempt?: number;
    retrying?: boolean;
  }>({});
  const imageRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const imageRetryRef = useRef<{ src?: string; scheduledAttempts: number }>({ scheduledAttempts: 0 });
  const [fullscreenProjectId, setFullscreenProjectId] = useState<string | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [mattingFailedSrc, setMattingFailedSrc] = useState<string | undefined>();
  const [annotateFailedSrc, setAnnotateFailedSrc] = useState<string | undefined>();

  // 文件被外部工具覆盖时只刷新本地预览，不修改节点数据或撤销历史。
  const lodPreviewRevision = useCanvasNodeLodPreviewRevision();
  const revisionFor = useReferencedImageRevisions([lodPreviewRevision === undefined ? data.filePath : undefined]);
  const previewRevision = lodPreviewRevision ?? revisionFor(data.filePath);
  const rawDisplaySrc = (data.imageUrl || data.thumbnailUrl) as string | undefined;
  const displaySrc = withPreviewRevision(rawDisplaySrc, previewRevision);
  const annotationLayer = data.annotationLayer;

  // imageUrl 或外部文件版本变化后，下面这些标记自动回到初始态
  const imgLoaded = imgState.src === displaySrc && !!imgState.loaded;
  const imgLoadError = imgState.src === displaySrc && !!imgState.failed;
  const imgRetrying = imgState.src === displaySrc && !!imgState.retrying;
  const imgRetryAttempt = imgState.src === displaySrc ? (imgState.retryAttempt ?? 0) : 0;
  const mattingError = !!data.mattingMask && mattingFailedSrc === data.mattingMask;
  const annotateError = !!data.annotation && annotateFailedSrc === data.annotation;

  useEffect(() => {
    imageRetryRef.current = { src: displaySrc, scheduledAttempts: 0 };
    return () => {
      if (imageRetryTimerRef.current) clearTimeout(imageRetryTimerRef.current);
      imageRetryTimerRef.current = null;
    };
  }, [displaySrc]);

  const handlePreviewImageLoad = useCallback(() => {
    if (!displaySrc) return;
    if (imageRetryTimerRef.current) clearTimeout(imageRetryTimerRef.current);
    imageRetryTimerRef.current = null;
    imageRetryRef.current = { src: displaySrc, scheduledAttempts: 0 };
    setImgState({ src: displaySrc, loaded: true });
  }, [displaySrc]);

  const handlePreviewImageError = useCallback(() => {
    if (!displaySrc) return;

    if (imageRetryTimerRef.current) clearTimeout(imageRetryTimerRef.current);
    imageRetryTimerRef.current = null;

    if (imageRetryRef.current.src !== displaySrc) {
      imageRetryRef.current = { src: displaySrc, scheduledAttempts: 0 };
    }
    const scheduledAttempts = imageRetryRef.current.scheduledAttempts;
    const retryDelay = isRetryableImageSource(displaySrc)
      ? getImageLoadRetryDelay(scheduledAttempts)
      : null;
    if (retryDelay === null) {
      setImgState({ src: displaySrc, failed: true, retryAttempt: scheduledAttempts });
      return;
    }

    const nextAttempt = scheduledAttempts + 1;
    imageRetryRef.current.scheduledAttempts = nextAttempt;
    setImgState({ src: displaySrc, retryAttempt: scheduledAttempts, retrying: true });
    imageRetryTimerRef.current = setTimeout(() => {
      imageRetryTimerRef.current = null;
      if (imageRetryRef.current.src !== displaySrc) return;
      setImgState({ src: displaySrc, retryAttempt: nextAttempt, retrying: true });
    }, retryDelay);
  }, [displaySrc]);

  const handlePreviewImageReload = useCallback(() => {
    if (imageRetryTimerRef.current) clearTimeout(imageRetryTimerRef.current);
    imageRetryTimerRef.current = null;
    imageRetryRef.current = { src: displaySrc, scheduledAttempts: 0 };
    setImgState({});
  }, [displaySrc]);

  const handleOpenCameraStudio = useCallback(() => setIsCameraStudio(true), []);
  const handleCloseCameraStudio = useCallback(() => setIsCameraStudio(false), []);

  const handleCameraStudioGenerate = useCallback((result: CameraStudioResult) => {
    const store = useAppStore.getState();
    const sourceNode = store.nodes.find((node) => node.id === id) as Node<BaseNodeData> | undefined;
    if (!sourceNode) {
      store.showToast(t('图片节点不存在'), 'error');
      return;
    }

    const modeLabel = result.mode === 'camera'
      ? t('摄影机视角')
      : result.mode === 'lighting'
        ? t('摄影棚打光')
        : t('视角与打光');
    const { node, edge } = createPresetNode(sourceNode, {
      label: modeLabel,
      icon: 'mdi:camera-control',
      filledPrompt: result.prompt,
      shouldTrigger: true,
    });

    store.addNodeWithEdge(node, edge);
    setIsCameraStudio(false);
    void executeGeneration(node.id, node.data.prompt, undefined, node.data);
  }, [id, t]);

  /* ════════════════════════════════════════════
     Crop State
     ════════════════════════════════════════════ */
  const [isCrop, setIsCrop] = useState(false);
  const pendingCropDerivation = useRef<CanvasDerivationGuard | null>(null);

  const handleOpenCrop = useCallback(() => {
    if (pendingCropDerivation.current) {
      useAppStore.getState().showToast(t('已有裁切任务正在处理，请稍候'));
      return;
    }
    setIsCrop(true);
  }, [t]);
  const handleCloseCrop = useCallback(() => {
    setIsCrop(false);
  }, []);

  const handleCropStart = useCallback(() => {
    if (startEditedImage({ id, label: data.label, nodeWidth, operation: 'crop', pending: pendingCropDerivation, t })) {
      setIsCrop(false);
    }
  }, [id, data.label, nodeWidth, t]);

  /** 裁切和合成共用保存流程，各自保留独立的派生任务。 */
  const saveEditedImage = useCallback(
    async (
      pending: { current: CanvasDerivationGuard | null },
      operation: 'crop' | 'compose',
      imageDataUrl: string,
      metadata?: { width: number; height: number },
    ) => {
      const isCrop = operation === 'crop';
      const failureMessage = isCrop ? '裁切失败，请重试' : '合成失败，请重试';
      const derivation = pending.current;
      const nodeId = derivation?.placeholderNodeId;
      const clearPending = () => {
        if (pending.current === derivation) pending.current = null;
      };

      if (!derivation || !imageDataUrl || !nodeId) {
        if (derivation) cancelCanvasDerivation(derivation);
        clearPending();
        const store = useAppStore.getState();
        if (!derivation || store.currentProjectId === derivation.projectId) {
          store.showToast(t(failureMessage), 'error');
        }
        return;
      }
      const ensureFresh = () => {
        const fresh = isCanvasDerivationFresh(derivation, useAppStore.getState());
        if (!fresh) {
          cancelCanvasDerivation(derivation);
          clearPending();
        }
        return fresh;
      };
      if (!ensureFresh()) return;

      try {
        let assetUrl = imageDataUrl;
        let filePath: string | undefined;
        if (derivation.projectId !== 'default') {
          const savedName = buildNodeFileName(t(isCrop ? '{name} 裁切' : '{name} 合成', { name: (data.label as string) || t('图像') }), 'png', isCrop ? 'cropped' : 'composed');
          const saved = await saveDataUrlToProjectData(imageDataUrl, derivation.projectId, savedName);
          if (saved?.assetUrl) {
            assetUrl = saved.assetUrl;
            filePath = saved.filePath;
          }
        }
        if (!ensureFresh()) return;

        const dims = await computeImageNodeDimensions(assetUrl);
        if (!ensureFresh()) return;

        const liveStore = useAppStore.getState();
        liveStore.updateNodeDataTransient(nodeId, {
          imageUrl: assetUrl,
          filePath,
          status: 'success',
          imageWidth: metadata?.width ?? dims.imageWidth,
          imageHeight: metadata?.height ?? dims.imageHeight,
          nodeWidth: dims.nodeWidth,
          nodeHeight: dims.nodeHeight,
        } as Partial<BaseNodeData>);
        liveStore.commitToHistory();
        completeCanvasDerivation(derivation);
        clearPending();
        liveStore.showToast(t(isCrop ? '裁切完成，已创建新节点' : '合成完成，已创建新节点'));
      } catch {
        const shouldNotify = isCanvasDerivationFresh(derivation, useAppStore.getState());
        cancelCanvasDerivation(derivation);
        clearPending();
        if (shouldNotify) useAppStore.getState().showToast(t(failureMessage), 'error');
      }
    },
    [data.label, t],
  );

  const handleCropSave = useCallback(
    (imageDataUrl: string, metadata?: { width: number; height: number }) =>
      saveEditedImage(pendingCropDerivation, 'crop', imageDataUrl, metadata),
    [saveEditedImage],
  );

  /* ════════════════════════════════════════════
     CustomGrid State — 自定义宫格裁切
     ════════════════════════════════════════════ */
  const [customGrid, setCustomGrid] = useState<ImageGridRequest | null>(null);
  const pendingGrids = useRef(new Set<CanvasDerivationGuard>());
  useEffect(() => {
    const pending = pendingGrids.current;
    return () => pending.forEach(cancelCanvasDerivation);
  }, [id, previewProjectId]);

  const beginGrid = useCallback((): ImageGridRequest | null => {
    const initial = useAppStore.getState();
    if (initial.currentProjectId !== previewProjectId) return null;
    const imageUrl = data.imageUrl || data.thumbnailUrl;
    if (!imageUrl) {
      initial.showToast(t('无可裁切的图像'), 'error');
      return null;
    }
    const sourceIn = (nodes: typeof initial.nodes) => {
      const node = getCanvasNodeById(nodes, id);
      return node && gridSourceFields.every((key) => node.data[key] === data[key]) ? node : undefined;
    };
    if (!sourceIn(initial.nodes)) return null;
    const guard = registerCanvasDerivation(initial, id, {
      onCancel: () => {
        unsubscribe();
        if (guard) pendingGrids.current.delete(guard);
        setCustomGrid((open) => open?.guard === guard ? null : open);
      },
    });
    if (!guard) return null;
    pendingGrids.current.add(guard);
    // 即使原节点删掉又以同一 ID 加回来，旧读图也不能继续。
    const unsubscribe = useAppStore.subscribe((next, previous) => {
      if (next.nodes !== previous.nodes && !sourceIn(next.nodes)) cancelCanvasDerivation(guard);
    });
    return { guard, imageUrl, sourceIn };
  }, [data, id, previewProjectId, t]);

  const createGrid = useCallback(async (
    request: ImageGridRequest, rows: number, cols: number,
    lines?: { storyboardRowPositions: number[]; storyboardColPositions: number[] },
  ) => {
    const { guard, imageUrl, sourceIn } = request;
    try {
      if (!isCanvasDerivationFresh(guard, useAppStore.getState())) return;
      const dims = await computeImageNodeDimensions(imageUrl);
      const live = useAppStore.getState();
      const source = sourceIn(live.nodes);
      if (!source || !isCanvasDerivationFresh(guard, live)) return;
      const name = source.data.label || t('图像');
      const label = lines
        ? t('{name} 自定义宫格{rows}×{cols}', { name, rows, cols })
        : t('{name} 宫格{rows}×{cols}', { name, rows, cols });
      live.addNode({
        id: `node-${generateId()}`,
        type: 'ai-storyboard',
        position: { x: source.position.x + (source.data.nodeWidth || 280) + 60, y: source.position.y },
        data: {
          label, type: 'ai-storyboard', role: 'source', status: 'success',
          imageUrl, filePath: source.data.filePath,
          storyboardRows: rows, storyboardCols: cols, ...lines,
          nodeWidth: dims.nodeWidth, nodeHeight: dims.nodeHeight,
        },
      });
      live.showToast(lines ? t('已按线生成 {rows}×{cols} 自定义宫格节点', { rows, cols })
        : t('已生成 {rows}×{cols} 宫格分镜节点', { rows, cols }));
    } finally {
      cancelCanvasDerivation(guard);
    }
  }, [t]);

  const handleMultiGrid = useCallback((rows: number, cols: number) => {
    const request = beginGrid();
    if (request) return createGrid(request, rows, cols);
  }, [beginGrid, createGrid]);
  const handleOpenCustomGrid = useCallback(() => {
    if (!customGrid) setCustomGrid(beginGrid());
  }, [beginGrid, customGrid]);
  const handleCloseCustomGrid = () => {
    if (customGrid) cancelCanvasDerivation(customGrid.guard);
  };
  const handleCustomGridConfirm = (rowPositions: number[], colPositions: number[]) => {
    if (!customGrid) return;
    setCustomGrid(null);
    return createGrid(customGrid, rowPositions.length + 1, colPositions.length + 1, {
      storyboardRowPositions: rowPositions, storyboardColPositions: colPositions,
    });
  };

  /* ════════════════════════════════════════════
     Compose (多图自由编辑) State
     ════════════════════════════════════════════ */
  const [isCompose, setIsCompose] = useState(false);
  const [composeLayerUrls, setComposeLayerUrls] = useState<string[]>();
  const pendingComposeDerivation = useRef<CanvasDerivationGuard | null>(null);

  const handleOpenCompose = useCallback(() => {
    if (pendingComposeDerivation.current) {
      useAppStore.getState().showToast(t('已有合成任务正在处理，请稍候'));
      return;
    }
    const store = useAppStore.getState();
    const current = store.nodes.find((node) => node.id === id)?.data;
    const urls = current?.imageLayer ? selectRegisteredImageLayers(current, store.nodes) : [];
    if (current?.imageLayer && urls.length === 0) {
      store.showToast(t('图层不完整，已打开当前图片'), 'error');
    }
    setComposeLayerUrls(urls.length ? urls : undefined);
    setIsCompose(true);
  }, [id, t]);
  const handleCloseCompose = useCallback(() => {
    setIsCompose(false);
  }, []);

  const handleComposeStart = useCallback(() => {
    if (startEditedImage({ id, label: data.label, nodeWidth, operation: 'compose', pending: pendingComposeDerivation, t })) {
      setIsCompose(false);
    }
  }, [id, data.label, nodeWidth, t]);

  const handleComposeSave = useCallback(
    (imageDataUrl: string, metadata?: { width: number; height: number }) =>
      saveEditedImage(pendingComposeDerivation, 'compose', imageDataUrl, metadata),
    [saveEditedImage],
  );

  /* ════════════════════════════════════════════
     Expand (扩图 / outpainting) State
     ════════════════════════════════════════════ */
  const [isExpand, setIsExpand] = useState(false);
  const expandDerivation = useRef<CanvasDerivationGuard | null>(null);

  useEffect(() => () => {
    if (expandDerivation.current) completeCanvasDerivation(expandDerivation.current);
  }, []);
  const handleOpenExpand = useCallback(() => {
    if (expandDerivation.current) completeCanvasDerivation(expandDerivation.current);
    const guard = registerCanvasDerivation(useAppStore.getState(), id);
    expandDerivation.current = guard;
    if (guard) setIsExpand(true);
    else useAppStore.getState().showToast(t('图片节点已失效，请重试'), 'error');
  }, [id, t]);
  const handleCloseExpand = useCallback(() => {
    if (expandDerivation.current) completeCanvasDerivation(expandDerivation.current);
    expandDerivation.current = null;
    setIsExpand(false);
  }, []);

  /** 确认参数后只新增一个结果节点，垫图与原图各自保留。 */
  const handleExpandGenerate = useCallback(
    (compositeDataUrl: string, meta: OutpaintSettings) => {
      const guard = expandDerivation.current;
      expandDerivation.current = null;
      setIsExpand(false);
      if (!guard) return;
      void startImageOutpaint(id, (data.imageUrl || data.thumbnailUrl) as string, compositeDataUrl, meta, guard)
        .catch(() => {
          const state = useAppStore.getState();
          if (state.currentProjectId === guard.projectId) state.showToast(t('扩图失败'), 'error');
        });
    },
    [id, data.imageUrl, data.thumbnailUrl, t],
  );

  /* ════════════════════════════════════════════
     Matting State
     ════════════════════════════════════════════ */
  const [isMatting, setIsMatting] = useState(false);

  const handleOpenMatting = useCallback(() => setIsMatting(true), []);
  const handleCloseMatting = useCallback(() => setIsMatting(false), []);

  const handleMattingSave = useCallback(
    (maskUrl: string) => {
      updateNodeData(id, { mattingMask: maskUrl } as Partial<BaseNodeData>);
      setIsMatting(false);
    },
    [id, updateNodeData],
  );

  /* ════════════════════════════════════════════
     Annotate State
     ════════════════════════════════════════════ */
  const [isAnnotate, setIsAnnotate] = useState(false);

  const handleOpenAnnotate = useCallback(() => setIsAnnotate(true), []);
  const handleCloseAnnotate = useCallback(() => setIsAnnotate(false), []);

  const handleAnnotateSave = useCallback(
    (layer: ImageAnnotationLayerData) => {
      updateNodeData(id, {
        annotation: undefined,
        annotationLayer: layer,
      } as Partial<BaseNodeData>);
      setIsAnnotate(false);
    },
    [id, updateNodeData],
  );

  /* ════════════════════════════════════════════
     Fullscreen State
     ════════════════════════════════════════════ */
  const fullscreenOpeningRef = useRef<CanvasDerivationGuard | null>(null);
  useEffect(() => () => {
    if (fullscreenOpeningRef.current) cancelCanvasDerivation(fullscreenOpeningRef.current);
    if (fullscreenRequests.pending === fullscreenOpeningRef.current) fullscreenRequests.pending = undefined;
  }, []);
  const handleOpenFullscreen = useCallback(async () => {
    if (fullscreenOpeningRef.current || isFullscreen) return;
    const initial = useAppStore.getState();
    const source = initial.nodes.find((node) => node.id === id);
    if (!initial.currentProjectId || !source || !(source.data.imageUrl || source.data.thumbnailUrl)) return;
    const guard = registerCanvasDerivation(initial, id);
    if (!guard) return;
    // 不同节点可能共用同一次保存等待；只允许最后一次开图请求继续。
    if (fullscreenRequests.pending) cancelCanvasDerivation(fullscreenRequests.pending);
    fullscreenRequests.pending = guard;
    fullscreenOpeningRef.current = guard;
    const mediaFields = ['imageUrl', 'thumbnailUrl', 'filePath', 'mediaVersion'] as const;
    const media = mediaFields.map((field) => source.data[field]);
    const isCurrent = () => {
      const state = useAppStore.getState();
      const live = state.nodes.find((node) => node.id === id);
      return !!live && fullscreenRequests.pending === guard && state.projectLoadStatus === 'ready'
        && isCanvasDerivationFresh(guard, state)
        && live.data.type === source.data.type
        && mediaFields.every((field, index) => live.data[field] === media[index]);
    };
    const progressTimer = setTimeout(() => {
      if (isCurrent()) useAppStore.getState().showToast(t('正在保存项目…'), 'info');
    }, 300);
    try {
      // 先等已有改动提交，再给原图分配解码资源；干净画布不会因此额外截图或保存。
      const saved = await flushPendingAutoSave(guard.projectId);
      if (!isCurrent()) return;
      if (!saved) {
        useAppStore.getState().showToast(t('保存失败，编辑内容已保留'), 'error');
        return;
      }
      setFullscreenProjectId(guard.projectId);
      setIsFullscreen(true);
    } catch {
      if (isCurrent()) useAppStore.getState().showToast(t('保存失败，编辑内容已保留'), 'error');
    } finally {
      clearTimeout(progressTimer);
      completeCanvasDerivation(guard);
      if (fullscreenRequests.pending === guard) fullscreenRequests.pending = undefined;
      if (fullscreenOpeningRef.current === guard) fullscreenOpeningRef.current = null;
    }
  }, [id, isFullscreen, t]);
  const handleCloseFullscreen = useCallback(() => setIsFullscreen(false), []);

  /** 重绘 — 打开 PromptPanel 对话框 */
  const handleRepaint = useCallback(() => {
    const el = document.querySelector(`.react-flow__node[data-id="${id}"]`);
    if (el) {
      const rect = el.getBoundingClientRect();
      useAppStore.getState().openNodeDialog(id, { x: rect.left + rect.width / 2, y: rect.bottom });
    } else {
      useAppStore.getState().openNodeDialog(id);
    }
  }, [id]);

  /** 复制图像到系统剪贴板（位图，可粘贴到 PS / 聊天） */
  const handleCopyImage = useCallback(async () => {
    const store = useAppStore.getState();
    const imageUrl = (data.imageUrl || data.thumbnailUrl) as string | undefined;
    if (!imageUrl) {
      store.showToast(t('没有可用的图片'), 'error');
      return;
    }
    const ok = await copyImageToClipboard(imageUrl, {
      filePath: data.filePath,
      projectId: store.currentProjectId,
    });
    store.showToast(ok ? t('已复制图像到剪贴板') : t('复制失败'), ok ? undefined : 'error');
  }, [data.imageUrl, data.thumbnailUrl, data.filePath, t]);

  const handleReversePrompt = useCallback(() => {
    const store = useAppStore.getState();
    const imageUrl = (data.imageUrl || data.thumbnailUrl) as string | undefined;
    if (!imageUrl) {
      store.showToast(t('没有可反推的图片'), 'error');
      return;
    }
    store.setReversePromptRequest({ sourceNodeId: id, kind: 'image', imageUrls: [imageUrl] });
  }, [data.imageUrl, data.thumbnailUrl, id, t]);

  const {
    isUpscaling,
    upscaleProgress,
    downloadPrompt,
    isDownloadingModel,
    modelDownloadProgress,
    handleUpscale,
    handleDownloadConfirm,
    handleDownloadCancel,
    isMattingRunning,
    mattingDownloadPrompt,
    isDownloadingMattingModel,
    mattingDownloadProgress,
    handleSubjectMatting,
    handleMattingDownloadConfirm,
    handleMattingDownloadCancel,
  } = useImageNodeOnnxActions({
    id,
    data,
    nodeWidth,
    updateNodeDataTransient,
  });


  const { displayLabel, handleRename } = useNodeRename(id, data, t('粘贴图像'));

  // 重编辑器会自行解码原图或建立 GPU 纹理；打开期间卸载画布预览，避免同一资源双份常驻。
  const shouldSuspendCanvasPreview = isFullscreen
    || isMatting
    || isAnnotate
    || isExpand
    || isCrop
    || !!customGrid
    || isCameraStudio
    || isCompose;

  useCanvasNodeLodProtection(id, shouldSuspendCanvasPreview || isUploading || isUpscaling
    || isMattingRunning || imgLoadError || imgRetrying || mattingError || annotateError);

  return (
    <>
      <div className="node-wrapper relative" style={{ width: nodeWidth }}>
        <NodeLabel
          kind="ai-image"
          label={displayLabel}
          displayId={data.displayId as number | undefined}
          nodeId={id}
          onRename={handleRename}
        />
        <div
          className={`node image-node ${selected ? 'selected' : ''} ${data.status === 'loading' || isUploading ? 'loading' : ''} ${justCompleted ? 'just-completed' : ''}`}
          style={{ height: nodeHeight }}
        >
          <div className="node-preview compact">
            {displaySrc ? (
              <div className="image-preview-container">
                {shouldSuspendCanvasPreview && (
                  <div
                    className="image-preview-suspended pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 overflow-hidden [border-radius:inherit] bg-gradient-to-br from-canvas-card via-canvas-bg to-canvas-surface text-canvas-text-muted"
                    aria-hidden="true"
                  >
                    <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.25" opacity="0.42">
                      <rect x="3" y="3" width="18" height="18" rx="2" />
                      <circle cx="8.5" cy="8.5" r="1.5" fill="currentColor" />
                      <polyline points="21 15 16 10 5 21" />
                    </svg>
                    <span className="text-[10px] tracking-[0.16em] opacity-50">{t('编辑中')}</span>
                  </div>
                )}
                {!shouldSuspendCanvasPreview && (
                  <>
                {imgLoadError ? (
                  <div className="flex flex-col items-center justify-center gap-2 h-full min-h-[80px] text-canvas-text-muted">
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" opacity="0.5">
                      <rect x="3" y="3" width="18" height="18" rx="2" />
                      <circle cx="8.5" cy="8.5" r="1.5" fill="currentColor" />
                      <polyline points="21 15 16 10 5 21" />
                    </svg>
                    <span className="text-xs">{t('图片加载失败')}</span>
                    <button
                      onClick={(e) => { e.stopPropagation(); handlePreviewImageReload(); }}
                      className="text-[10px] px-2 py-0.5 rounded bg-canvas-hover hover:bg-canvas-border transition-colors"
                    >
                      {t('重新加载')}
                    </button>
                  </div>
                ) : (
                  <CanvasPreviewImage
                    key={`${displaySrc}:${imgRetryAttempt}`}
                    src={displaySrc}
                    nodeId={id}
                    projectId={previewProjectId}
                    nodeWidth={nodeWidth}
                    nodeHeight={nodeHeight}
                    alt="Generated"
                    className={`image-preview-img compact img-reveal${imgLoaded ? ' is-loaded' : ''}`}
                    data-source-url={data.sourceUrl}
                    onLoad={handlePreviewImageLoad}
                    onError={handlePreviewImageError}
                    onDoubleClick={(e) => { e.stopPropagation(); handleOpenFullscreen(); }}
                  />
                )}
                {imgRetrying && (
                  <div className="absolute inset-0 flex items-center justify-center bg-canvas-card" aria-hidden="true">
                    <div className="spinner" />
                  </div>
                )}
                {data.mattingMask && !mattingError && (
                  <img
                    src={data.mattingMask as string}
                    alt="Mask"
                    className="image-preview-mask"
                    onError={() => setMattingFailedSrc(data.mattingMask as string)}
                  />
                )}
                {annotationLayer ? (
                  <Suspense fallback={data.annotation && !annotateError ? (
                    <img
                      src={data.annotation as string}
                      alt="Annotation"
                      className="image-preview-mask"
                      onError={() => setAnnotateFailedSrc(data.annotation as string)}
                    />
                  ) : null}>
                    <AnnotationLayer
                      layer={annotationLayer}
                      legacyUrl={data.annotation as string | undefined}
                      onLegacyError={() => setAnnotateFailedSrc(data.annotation as string)}
                      className="image-annotation-layer"
                      fit="cover"
                    />
                  </Suspense>
                ) : data.annotation && !annotateError ? (
                  <img
                    src={data.annotation as string}
                    alt="Annotation"
                    className="image-preview-mask"
                    onError={() => setAnnotateFailedSrc(data.annotation as string)}
                  />
                ) : null}
                {/* 超分加载动画：光晕流动 + 扫描光带 */}
                {isUpscaling && (
                  <div className="upscale-glow" aria-hidden="true">
                    <div className="upscale-glow-scan" />
                    <div className="upscale-glow-ring" />
                    <span className="upscale-glow-label">
                      <span className="upscale-glow-dot" />
                      {upscaleProgress > 0 ? t('超分中 {progress}%', { progress: upscaleProgress }) : t('超分中')}
                    </span>
                  </div>
                )}
                {/* 主体识别加载动画：复用超分光晕效果 */}
                {isMattingRunning && (
                  <div className="upscale-glow" aria-hidden="true">
                    <div className="upscale-glow-scan" />
                    <div className="upscale-glow-ring" />
                    <span className="upscale-glow-label">
                      <span className="upscale-glow-dot" />
                      {t('主体识别中...')}
                    </span>
                  </div>
                )}
                  </>
                )}
                {data.status === 'loading' && (
                  <NodeGenerationProgress nodeId={id} fallbackLabel={t(data.mediaTaskStage === 'saving' ? '保存中' : '生成图像中...')} overlay />
                )}
              </div>
            ) : isUploading ? (
              <div className="node-preview-loading">
                <div className="spinner large" />
                <span>{t('上传中...')}</span>
              </div>
            ) : data.status === 'loading' ? (
              <NodeGenerationProgress nodeId={id} fallbackLabel={t(data.mediaTaskStage === 'saving' ? '保存中' : '生成图像中...')} />
            ) : (
              isSource ? (
                <button
                  type="button"
                  className="node-preview-placeholder nodrag nopan border-0 bg-transparent p-0 cursor-pointer transition-[color,transform] duration-100 hover:text-canvas-text-secondary active:scale-[0.98] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-canvas-border"
                  onClick={(event) => {
                    event.stopPropagation();
                    void handleUpload();
                  }}
                  data-tooltip={t('上传图片')}
                  aria-label={t('上传图片')}
                >
                  <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1">
                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                    <polyline points="17 8 12 3 7 8" />
                    <line x1="12" y1="3" x2="12" y2="15" />
                  </svg>
                </button>
              ) : (
                <div className="node-preview-placeholder">
                  <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1">
                    <rect x="3" y="3" width="18" height="18" rx="2" />
                    <circle cx="8.5" cy="8.5" r="1.5" />
                    <polyline points="21 15 16 10 5 21" />
                  </svg>
                </div>
              )
            )}
            {data.mediaTaskState && data.status !== 'loading' && <MediaTaskStatus nodeId={id} overlay />}
          </div>
          {data.error && <NodeError nodeId={id} message={data.error} />}
          <Handle type="source" position={Position.Left} id="left" className="node-handle handle-source handle-image" >
            <GooeyBtn className="gooey-btn-left" hue={142} />
          </Handle>
          <Handle type="source" position={Position.Right} id="right" className="node-handle handle-source handle-image" >
            <GooeyBtn className="gooey-btn-right" hue={142} />
          </Handle>
        </div>

        {/* Resize handle */}
        <ResizeHandle
          nodeId={id}
          currentWidth={nodeWidth}
          currentHeight={nodeHeight}
          minWidth={160}
          minHeight={120}
          onResizeStart={commitToHistory}
          onResizeEnd={commitToHistory}
          onResize={handleResize}
        />

        {(data.imageUrl || data.thumbnailUrl) && (
          <NodeToolbarShell visible={selected && isSingleSelection}>
            <ImageNodeToolbar
              nodeId={id}
              onUpload={handleUpload}
              onMatting={handleOpenMatting}
              onSubjectMatting={handleSubjectMatting}
              onCameraStudio={handleOpenCameraStudio}
              onExpand={handleOpenExpand}
              onMultiGrid={handleMultiGrid}
              onCustomGrid={handleOpenCustomGrid}
              onCompose={handleOpenCompose}
              onCrop={handleOpenCrop}
              onFullscreen={handleOpenFullscreen}
              onAnnotate={handleOpenAnnotate}
              onUpscale={handleUpscale}
              onRepaint={handleRepaint}
              onCopyFile={handleCopyImage}
              onReversePrompt={handleReversePrompt}
              isUpscaling={isUpscaling}
              isSubjectMattingRunning={isMattingRunning}
            />
            {selected && isSingleSelection && canEnableSingleFileGrouping(data)
              && useAppStore.getState().projectExecutionContext?.modelGeneration === 1 && (
              <button type="button" className="nodrag nopan ui-btn ui-btn--secondary"
                onClick={(event) => {
                  event.stopPropagation();
                  const path = data.filePath;
                  if (!path) return;
                  void (async () => {
                    const { ask } = await import('@tauri-apps/plugin-dialog');
                    if (!await ask(t('仅让应用管理这个节点当前链接的文件。不会搜索、合并或删除旧副本。是否继续？')
                      + '\n\n' + path, { title: t('启用单文件分组'), kind: 'warning' })) return;
                    const store = useAppStore.getState();
                    const enabled = await store.enableSingleFileGrouping(id, path);
                    store.showToast(t(enabled ? '单文件分组已启用，现有文件未移动。'
                      : '不能确认这张图可独立搬移，未修改文件。'), enabled ? 'success' : 'error');
                  })().catch(() => useAppStore.getState().showToast(t('无法启用单文件分组，未修改文件。'), 'error'));
                }}>{t('启用单文件分组')}</button>
            )}
          </NodeToolbarShell>
        )}
      </div>

      {/* 编辑器覆盖层：条件挂载 —— 关闭时不实例化组件（每个 ImageNode 少跑 6 套 hooks） */}

      <Suspense fallback={null}>
        {/* Matting Editor Overlay */}
        {isMatting && (
          <MattingEditor
            isOpen={isMatting}
            imageUrl={(data.imageUrl || data.thumbnailUrl) as string}
            initialMask={data.mattingMask as string | undefined}
            onClose={handleCloseMatting}
            onSave={handleMattingSave}
          />
        )}

        {/* Annotate Editor Overlay */}
        {isAnnotate && (
          <PointEditEditor
            isOpen={isAnnotate}
            imageUrl={(data.imageUrl || data.thumbnailUrl) as string}
            initialAnnotationLayer={annotationLayer}
            onClose={handleCloseAnnotate}
            onSave={handleAnnotateSave}
          />
        )}

        {/* Expand Editor — 扩图 */}
        {isExpand && (
          <ExpandEditor
            isOpen={isExpand}
            imageUrl={(data.imageUrl || data.thumbnailUrl) as string}
            onClose={handleCloseExpand}
            onGenerate={handleExpandGenerate}
          />
        )}

        {/* Crop Editor */}
        {isCrop && (
          <CropEditor
            isOpen={isCrop}
            imageUrl={(data.imageUrl || data.thumbnailUrl) as string}
            operationKey={`image-node:${id}`}
            onClose={handleCloseCrop}
            onStart={handleCropStart}
            onSave={handleCropSave}
          />
        )}

        {/* CustomGrid Editor */}
        {customGrid && (
          <CustomGridEditor
            isOpen
            imageUrl={customGrid.imageUrl}
            onClose={handleCloseCustomGrid}
            onConfirm={handleCustomGridConfirm}
          />
        )}
      </Suspense>

      {isCameraStudio && (
        <Suspense fallback={null}>
          <CameraStudioPanel
            isOpen={isCameraStudio}
            imageUrl={(data.imageUrl || data.thumbnailUrl) as string | undefined}
            onClose={handleCloseCameraStudio}
            onGenerate={handleCameraStudioGenerate}
          />
        </Suspense>
      )}

      {/* 多图自由编辑 / 合成（konva 懒加载，首次打开时才拉取 chunk） */}
      {isCompose && (
        <Suspense fallback={null}>
          <ImageComposerEditor
            isOpen={isCompose}
            nodeId={id}
            imageUrl={(data.imageUrl || data.thumbnailUrl) as string}
            registeredLayerUrls={composeLayerUrls}
            onClose={handleCloseCompose}
            onStart={handleComposeStart}
            onSave={handleComposeSave}
          />
        </Suspense>
      )}

      {/* Fullscreen preview */}
      <FullscreenOverlay
        isOpen={isFullscreen}
        onClose={handleCloseFullscreen}
        data-tooltip={(data.label as string) || t('图片预览')}
        hidePanel
        className="fullscreen-overlay--image-preview image-node-fullscreen-overlay"
      >
        {isFullscreen && (
          <CanvasImagePreview
            nodeId={id}
            openingProjectId={fullscreenProjectId}
            src={displaySrc}
            onClose={handleCloseFullscreen}
          />
        )}
      </FullscreenOverlay>

      {/* ── 超分模型下载弹窗（Portal → body）── */}
      <ModelDownloadDialog
        type="upscale"
        showPrompt={downloadPrompt}
        showDownloading={isDownloadingModel}
        progress={modelDownloadProgress}
        onConfirm={handleDownloadConfirm}
        onCancel={handleDownloadCancel}
      />

      {/* ── 主体识别模型下载弹窗（Portal → body）── */}
      <ModelDownloadDialog
        type="matting"
        showPrompt={mattingDownloadPrompt}
        showDownloading={isDownloadingMattingModel}
        progress={mattingDownloadProgress}
        onConfirm={handleMattingDownloadConfirm}
        onCancel={handleMattingDownloadCancel}
      />
    </>
  );
}

export default memo(AIImageNode);
