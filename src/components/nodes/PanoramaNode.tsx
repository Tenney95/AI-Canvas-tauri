/**
 * PanoramaNode 360全景图节点
 * 使用 XiaoLuo-Panorama 的嵌入式核心，支持节点内预览、全屏漫游与截图。
 */
import { Icon } from '@iconify/react';
import { lazy, memo, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Handle, Position } from '@xyflow/react';
import type { PanoramaCaptureResult } from '../../types/panorama';
import type { BaseNodeData } from '../../types';
import NodeLabel from './shared/NodeLabel';
import NodeError from './shared/NodeError';
import GooeyBtn from './shared/GooeyBtn';
import ResizeHandle from './shared/ResizeHandle';
import PanoramaNodeToolbar from './shared/PanoramaNodeToolbar';
import NodeToolbarShell from './shared/NodeToolbarShell';
import FullscreenOverlay from '../shared/FullscreenOverlay';
import ViewportImage from '../shared/ViewportImage';
import XiaoLuoPanoramaViewer, {
  type XiaoLuoPanoramaViewerHandle,
} from './panorama/XiaoLuoPanoramaViewer';
import { useNodeRename } from './shared/useNodeRename';
import { useSourceFileUpload } from './shared/useSourceFileUpload';
import { useAppStore, generateId } from '../../store/useAppStore';
import { saveDataUrlToProjectData, buildNodeFileName } from '../../services/fileService';
import { useCompletionFlash } from '../../hooks/useCompletionFlash';
import { useT } from '../../i18n';
import {
  cancelCanvasDerivation,
  completeCanvasDerivation,
  isCanvasDerivationFresh,
  registerCanvasDerivation,
  type CanvasDerivationGuard,
} from '../../services/canvasDerivationGuard';

const XiaoLuoPanoramaFullscreen = lazy(
  () => import('./panorama/XiaoLuoPanoramaFullscreen'),
);

function readScreenshotAspect(dataUrl: string): Promise<number | null> {
  return new Promise((resolve) => {
    const image = new Image();
    image.onload = () => {
      if (!image.naturalWidth || !image.naturalHeight) {
        resolve(null);
        return;
      }
      resolve(image.naturalWidth / image.naturalHeight);
    };
    image.onerror = () => resolve(null);
    image.src = dataUrl;
  });
}

function AIPanoramaNode({ id, data, selected }: { id: string; data: BaseNodeData; selected?: boolean }) {
  const t = useT();
  const justCompleted = useCompletionFlash(data.status);
  const updateNodeData = useAppStore((state) => state.updateNodeData);
  const updateNodeDataTransient = useAppStore((state) => state.updateNodeDataTransient);
  const commitToHistory = useAppStore((state) => state.commitToHistory);
  const theme = useAppStore((state) => state.config.appearance?.mode ?? state.config.theme);
  const nodeWidth = (data.nodeWidth as number) || 280;
  const nodeHeight = (data.nodeHeight as number) || 200;

  const compactViewerRef = useRef<XiaoLuoPanoramaViewerHandle>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const panoActiveBeforeFullscreenRef = useRef(false);
  /** 视角模式：单击全景预览进入后才由查看器接管拖拽，否则拖拽用于移动节点 */
  const [panoActive, setPanoActive] = useState(false);

  const previewMode = (data.previewMode as 'image' | '360') || 'image';
  const isFullscreen = (data.panoFullscreen as boolean) || false;
  const panoramaUrl = data.imageUrl || data.thumbnailUrl || '';

  const handleResize = useCallback(
    (newWidth: number, newHeight: number) => {
      updateNodeDataTransient(id, { nodeWidth: newWidth, nodeHeight: newHeight } as Partial<BaseNodeData>);
    },
    [id, updateNodeDataTransient],
  );

  const toggleMode = useCallback(() => {
    setPanoActive(false); // 切回静态图预览时一并退出视角模式
    updateNodeDataTransient(id, {
      previewMode: previewMode === '360' ? 'image' : '360',
    } as Partial<BaseNodeData>);
  }, [id, previewMode, updateNodeDataTransient]);

  const toggleFullscreen = useCallback(() => {
    if (isFullscreen) {
      setPanoActive(panoActiveBeforeFullscreenRef.current);
      panoActiveBeforeFullscreenRef.current = false;
    } else {
      panoActiveBeforeFullscreenRef.current = panoActive;
      setPanoActive(false);
    }
    updateNodeDataTransient(id, { panoFullscreen: !isFullscreen } as Partial<BaseNodeData>);
  }, [id, isFullscreen, panoActive, updateNodeDataTransient]);

  const createScreenshotNode = useCallback(async (dataUrl: string, derivation: CanvasDerivationGuard) => {
    const ensureFresh = () => {
      const fresh = isCanvasDerivationFresh(derivation, useAppStore.getState());
      if (!fresh) cancelCanvasDerivation(derivation);
      return fresh;
    };
    const imageLabel = `全景截图-${Date.now()}`;
    const fileName = buildNodeFileName(imageLabel, 'png', 'panorama-screenshot');
    const aspect = await readScreenshotAspect(dataUrl);
    if (!ensureFresh()) return false;

    let imageUrl = dataUrl;
    let filePath: string | undefined;
    try {
      const saved = await saveDataUrlToProjectData(
        dataUrl,
        derivation.projectId,
        fileName,
      );
      if (saved) {
        imageUrl = saved.assetUrl || dataUrl;
        filePath = saved.filePath;
      }
    } catch {
      // Web 模式或文件系统不可用时保留 Data URL。
    }
    if (!ensureFresh()) return false;

    const liveStore = useAppStore.getState();
    const panoramaNode = liveStore.nodes.find((node) => node.id === id);
    const position = panoramaNode?.position ?? { x: 0, y: 0 };
    const imageNodeWidth = nodeWidth;
    const imageNodeHeight = aspect ? Math.round(imageNodeWidth / aspect) : nodeHeight;
    liveStore.addNode({
      id: `node-${generateId()}`,
      type: 'ai-image',
      position: { x: position.x + imageNodeWidth + 60, y: position.y },
      data: {
        label: imageLabel,
        type: 'ai-image' as const,
        role: 'source' as const,
        status: 'success' as const,
        imageUrl,
        filePath,
        fileName,
        nodeWidth: imageNodeWidth,
        nodeHeight: imageNodeHeight,
      },
    } as Parameters<typeof liveStore.addNode>[0]);
    completeCanvasDerivation(derivation);
    liveStore.showToast(t('截图已创建为图片节点'), 'success');
    return true;
  }, [id, nodeHeight, nodeWidth, t]);

  const handleScreenshot = useCallback(async () => {
    const store = useAppStore.getState();
    const derivation = registerCanvasDerivation(store, id);
    if (!derivation) {
      store.showToast(t('全景节点已失效，请重试'), 'error');
      return;
    }

    let dataUrl: string | null | undefined;
    try {
      dataUrl = await compactViewerRef.current?.captureScreenshot();
    } catch {
      cancelCanvasDerivation(derivation);
      if (useAppStore.getState().currentProjectId === derivation.projectId) {
        useAppStore.getState().showToast(t('截图失败'), 'error');
      }
      return;
    }
    if (!dataUrl) {
      const shouldNotify = isCanvasDerivationFresh(derivation, useAppStore.getState());
      cancelCanvasDerivation(derivation);
      if (shouldNotify) useAppStore.getState().showToast(t('截图失败'), 'error');
      return;
    }
    await createScreenshotNode(dataUrl, derivation);
  }, [createScreenshotNode, id, t]);

  const handleFullscreenCapture = useCallback(async ({ dataUrl }: PanoramaCaptureResult) => {
    const store = useAppStore.getState();
    const derivation = registerCanvasDerivation(store, id);
    if (!derivation) return;
    await createScreenshotNode(dataUrl, derivation);
  }, [createScreenshotNode, id]);

  const { isUploading, handleUpload: uploadSourceFile } = useSourceFileUpload('.png,.jpg,.jpeg,.webp');
  const handleUpload = useCallback(async () => {
    const result = await uploadSourceFile();
    if (!result) return;

    const maxWidth = 280;
    const minWidth = 160;
    const image = new Image();
    image.src = result.dataUrl;
    await new Promise<void>((resolve) => {
      image.onload = () => resolve();
      image.onerror = () => resolve();
    });

    const nodeW = Math.max(minWidth, Math.min(maxWidth, image.naturalWidth || maxWidth));
    const contentWidth = nodeW - 4;
    const nodeH = Math.round(contentWidth / 2) + 4;
    updateNodeData(id, {
      imageUrl: result.dataUrl,
      filePath: result.filePath,
      fileName: result.fileName,
      label: result.fileName,
      status: 'success',
      previewMode: '360',
      nodeWidth: nodeW,
      nodeHeight: nodeH,
      imageWidth: image.naturalWidth || nodeW,
      imageHeight: image.naturalHeight || nodeH,
    } as Partial<BaseNodeData>);
  }, [id, updateNodeData, uploadSourceFile]);

  const { displayLabel, handleRename } = useNodeRename(id, data, t('360全景图'));
  const hasImage = Boolean(panoramaUrl);
  const show360 = hasImage && previewMode === '360';
  const showImage = hasImage && previewMode === 'image';
  /** 只有 360 预览在场时视角模式才生效，避免节点换图后残留激活态 */
  const panoInteractive = show360 && panoActive;

  // 视角模式的退出：点击节点外部（画布空白、别的节点）或按 Esc。
  // 全屏漫游打开时把 Esc 让给全屏 overlay。
  useEffect(() => {
    if (!panoInteractive || isFullscreen) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && wrapperRef.current?.contains(target)) return;
      setPanoActive(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPanoActive(false);
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [panoInteractive, isFullscreen]);

  const handleOpenFullscreen = useCallback(() => {
    if (!hasImage) return;
    panoActiveBeforeFullscreenRef.current = panoActive;
    setPanoActive(false);
    updateNodeDataTransient(id, { panoFullscreen: true } as Partial<BaseNodeData>);
  }, [hasImage, id, panoActive, updateNodeDataTransient]);

  return (
    <>
      <div ref={wrapperRef} className="node-wrapper" style={{ width: nodeWidth }}>
        <NodeLabel
          kind="ai-panorama"
          label={displayLabel}
          displayId={data.displayId as number | undefined}
          nodeId={id}
          onRename={handleRename}
        />
        <div
          className={`node pano-node ${selected ? 'selected' : ''} ${panoInteractive ? 'is-pano-active' : ''} ${data.status === 'loading' || isUploading ? 'loading' : ''} ${justCompleted ? 'just-completed' : ''}`}
          style={{ height: nodeHeight }}
        >
          <div
            className="node-preview compact"
            onDoubleClick={(event) => {
              event.stopPropagation();
              handleOpenFullscreen();
            }}
          >
            {!hasImage && (
              <button
                type="button"
                className="node-upload-btn"
                onClick={(event) => {
                  event.stopPropagation();
                  void handleUpload();
                }}
                data-tooltip={t('上传全景图')}
                aria-label={t('上传全景图')}
              >
                <Icon icon="mdi:upload" width="14" height="14" />
              </button>
            )}

            {isFullscreen && hasImage ? (
              <div className="node-preview-placeholder" aria-hidden="true">
                <Icon icon="mdi:panorama-sphere-outline" width="36" height="36" />
              </div>
            ) : show360 ? (
              <XiaoLuoPanoramaViewer
                ref={compactViewerRef}
                nodeId={id}
                imageUrl={panoramaUrl}
                interactive={panoInteractive}
                onActivate={() => setPanoActive(true)}
              />
            ) : showImage ? (
              <div className="image-preview-container">
                <ViewportImage
                  src={panoramaUrl}
                  alt="360 Panorama"
                  className="image-preview-img compact"
                />
              </div>
            ) : isUploading ? (
              <div className="node-preview-loading">
                <div className="spinner large" />
                <span>{t('上传中...')}</span>
              </div>
            ) : data.status === 'loading' ? (
              <div className="node-preview-loading">
                <div className="spinner large" />
                <span>{t('生成全景图中...')}</span>
              </div>
            ) : (
              <div className="node-preview-placeholder">
                <Icon icon="mdi:panorama-sphere-outline" width="36" height="36" />
                <span className="text-xs text-canvas-text-muted mt-1">{t('上传全景图或连线生成')}</span>
              </div>
            )}
          </div>

          {data.error && <NodeError nodeId={id} message={data.error} />}

          <Handle type="source" position={Position.Left} id="left" className="node-handle handle-source handle-panorama">
            <GooeyBtn className="gooey-btn-left" hue={180} />
          </Handle>
          <Handle type="source" position={Position.Right} id="right" className="node-handle handle-source handle-panorama">
            <GooeyBtn className="gooey-btn-right" hue={180} />
          </Handle>
        </div>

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

        {hasImage && (
          <NodeToolbarShell visible={selected}>
            <PanoramaNodeToolbar
              nodeId={id}
              onUpload={handleUpload}
              onToggleMode={toggleMode}
              previewMode={previewMode}
              onScreenshot={handleScreenshot}
              onFullscreen={toggleFullscreen}
            />
          </NodeToolbarShell>
        )}
      </div>

      <FullscreenOverlay
        isOpen={isFullscreen && hasImage}
        onClose={toggleFullscreen}
        title={(data.label as string) || t('360全景图')}
        panelWidth="calc(100vw - 24px)"
        className="pano-original-overlay"
        hideHeader
        bodyClassName="fullscreen-body--pano"
        unmountOnClose
      >
        {isFullscreen && hasImage && (
          <Suspense fallback={<div className="pano-fullscreen-loading"><span className="spinner" /></div>}>
            <XiaoLuoPanoramaFullscreen
              imageUrl={panoramaUrl}
              theme={theme}
              onClose={toggleFullscreen}
              onCapture={handleFullscreenCapture}
            />
          </Suspense>
        )}
      </FullscreenOverlay>
    </>
  );
}

export default memo(AIPanoramaNode);
