/**
 * VideoNode 视频节点 — 在画布上渲染视频内容，支持上传本地视频、播放控制、连接其他节点
 */
import { lazy, Suspense, memo, useCallback, useEffect, useRef, useState, type DragEvent } from 'react';
import { flushSync } from 'react-dom';
import { Handle, Position } from '@xyflow/react';
import { isRemoteMediaUrl } from '../../utils/mediaUrl';
import { getCanvasNodeById } from '../../utils/canvasRenderProjection';
import { videoNodeDimensionsForAspectRatio } from '../../utils/nodeBounds';
import type { BaseNodeData } from '../../types';
import NodeLabel from './shared/NodeLabel';
import NodeError from './shared/NodeError';
import GooeyBtn from './shared/GooeyBtn';
import ResizeHandle from './shared/ResizeHandle';
import VideoPlayer from '../shared/VideoPlayer';
import ViewportImage from '../shared/ViewportImage';
import { acquireComfyMediaSource } from '../../services/comfyWorkflow/comfyMediaSource';
import VideoNodeToolbar, { type CaptureFramePosition } from './shared/VideoNodeToolbar';
import NodeToolbarShell from './shared/NodeToolbarShell';
import { useVideoAudioExtraction } from './shared/video/useVideoAudioExtraction';
import { useVideoDepthExtraction } from './shared/video/useVideoDepthExtraction';
import ModelDownloadDialog from '../shared/ModelDownloadDialog';
import {
  acquireCanvasVideoPoster,
  releaseCanvasVideo,
  waitForCanvasVideoReady,
  type CanvasVideoPoster,
} from './shared/video/canvasVideoPreviewCache';
import FullscreenOverlay from '../shared/FullscreenOverlay';
import { useNodeRename } from './shared/useNodeRename';
import { useSourceFileUpload } from './shared/useSourceFileUpload';
import { computeImageNodeDimensions, generateId, useAppStore } from '../../store/useAppStore';
import { blobToDataUrl, derivedNodePlacement } from '../../store/store.utils';
import { afterVideoFramePresented, seekVideoTo } from '../../utils/videoSeek';
import { downloadUrlAndSave, saveDataUrlToProjectData, buildNodeFileName } from '../../services/fileService';
import { copyFile as copyFileToClipboard } from '../../services/clipboardService';
import { useCompletionFlash } from '../../hooks/useCompletionFlash';
import { getPerformanceModeBudget } from '../../services/performanceModeRuntime';
import { useCanvasNodeLodProtection } from '../../hooks/useCanvasNodeLod';
import {
  cancelCanvasDerivation,
  completeCanvasDerivation,
  isCanvasDerivationFresh,
  registerCanvasDerivation,
} from '../../services/canvasDerivationGuard';
import { buildVideoEditorProjectId } from '../../services/indexedDbService';
import { pauseMediaTask } from '../../services/pollManager';
import type { MediaTaskReceipt } from '../../types/aiTypes';
import {
  postVideoEditorAiTransitionResult,
  postVideoEditorModels,
  subscribeVideoEditorWindow,
  isVideoEditorWindowBindingCurrent,
  type VideoEditorAiTransitionRequest,
  type VideoEditorExportResult,
  type VideoEditorFrameExportResult,
} from '../../services/videoEditorWindowService';
import { useT } from '../../i18n';
import NodeGenerationProgress from './shared/NodeGenerationProgress';
import VideoTaskStatus from './shared/VideoTaskStatus';
import VideoEditorTransitionRecovery from './shared/VideoEditorTransitionRecovery';
import { COMFY_REFMOD_MIME } from '../../utils/comfyRefmod';
import { readComfyRefmodDragPayload } from '../../utils/comfyRefmodDrag';
import { appendRefmodsToVideoNode } from '../../services/comfyWorkflow/comfyRefmodNodeService';
import { useComfyRefmodBindingRequest } from '../../hooks/useComfyRefmodBindingRequest';
const ComfyRefmodBindingDialog = lazy(() => import('./shared/ComfyRefmodBindingDialog'));

const DEFAULT_VIDEO_NODE_WIDTH = 280;
const DEFAULT_VIDEO_NODE_HEIGHT = 158;
const VIDEO_NODE_MAX_DIMENSION = 320;
const VIDEO_NODE_MIN_WIDTH = 180;
const VIDEO_NODE_MIN_HEIGHT = 110;
const VIDEO_FRAME_MAX_DIMENSION = 1280;
const VIDEO_FRAME_CAPTURE_TIMEOUT_MS = 15_000;

function fitVideoFrameDimensions(
  video: Pick<HTMLVideoElement, 'videoWidth' | 'videoHeight'>,
  maxDimension: number,
): { width: number; height: number } {
  const scale = Math.min(1, maxDimension / Math.max(video.videoWidth, video.videoHeight));
  return {
    width: Math.max(1, Math.round(video.videoWidth * scale)),
    height: Math.max(1, Math.round(video.videoHeight * scale)),
  };
}

function computeVideoNodeDimensions(videoWidth: number, videoHeight: number): { nodeWidth: number; nodeHeight: number } {
  if (videoWidth <= 0 || videoHeight <= 0) {
    return { nodeWidth: DEFAULT_VIDEO_NODE_WIDTH, nodeHeight: DEFAULT_VIDEO_NODE_HEIGHT };
  }

  const scale = Math.max(
    VIDEO_NODE_MAX_DIMENSION / Math.max(videoWidth, videoHeight),
    VIDEO_NODE_MIN_WIDTH / videoWidth,
    VIDEO_NODE_MIN_HEIGHT / videoHeight,
  );
  return {
    nodeWidth: Math.round(videoWidth * scale),
    nodeHeight: Math.round(videoHeight * scale),
  };
}

function fitVideoNodeToShortSide(
  videoWidth: number,
  videoHeight: number,
  nodeWidth?: number,
  nodeHeight?: number,
): { nodeWidth: number; nodeHeight: number } {
  const fallback = computeVideoNodeDimensions(videoWidth, videoHeight);
  if (videoWidth <= 0 || videoHeight <= 0) return fallback;
  if (videoWidth <= videoHeight) {
    const width = Math.max(VIDEO_NODE_MIN_WIDTH,
      nodeWidth && Number.isFinite(nodeWidth) && nodeWidth > 0 ? nodeWidth : fallback.nodeWidth);
    return { nodeWidth: width, nodeHeight: Math.round(width * videoHeight / videoWidth) };
  }
  const height = Math.max(VIDEO_NODE_MIN_HEIGHT, Math.ceil(VIDEO_NODE_MIN_WIDTH * videoHeight / videoWidth),
    nodeHeight && Number.isFinite(nodeHeight) && nodeHeight > 0 ? nodeHeight : fallback.nodeHeight);
  return { nodeWidth: Math.round(height * videoWidth / videoHeight), nodeHeight: height };
}

async function encodeFrameCanvas(canvas: HTMLCanvasElement | OffscreenCanvas) {
  const { width, height } = canvas;
  const blob = 'convertToBlob' in canvas
    ? await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.9 })
    : await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (result) => result ? resolve(result) : reject(new Error('无法编码视频帧')),
        'image/jpeg',
        0.9,
      );
    });
  return { dataUrl: await blobToDataUrl(blob), width, height };
}

async function captureVideoFrame(
  video: HTMLVideoElement,
): Promise<{ dataUrl: string; width: number; height: number }> {
  const { width, height } = fitVideoFrameDimensions(video, VIDEO_FRAME_MAX_DIMENSION);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;

  try {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('无法创建截帧画布');
    ctx.drawImage(video, 0, 0, width, height);
    return await encodeFrameCanvas(canvas);
  } finally {
    // 立即释放 backing store，不把 1280px RGBA 表面留给 GC 猜测回收时机。
    canvas.width = 1;
    canvas.height = 1;
  }
}

/** 尾帧要略微退回，正好停在 duration 上多数解码器给不出画面 */
const LAST_FRAME_BACKOFF = 0.05;

const CAPTURE_FRAME_LABELS: Record<CaptureFramePosition, string> = {
  first: '首帧',
  current: '当前帧',
  last: '尾帧',
};

function resolveCaptureTime(video: HTMLVideoElement, position: CaptureFramePosition, clickTime: number): number {
  if (position === 'first') return 0;
  const end = Number.isFinite(video.duration) && video.duration > 0 ? Math.max(0, video.duration - 0.001) : clickTime;
  return position === 'last' ? end : Math.min(clickTime, end);
}

/**
 * 把节点里的预览视频定位到目标时刻取一帧。
 * 不负责复位——连着取多帧时中间来回跳会让 seek 互相打架，由调用方取完一次性复位。
 */
async function captureFrameAtTime(
  video: HTMLVideoElement,
  targetTime: number,
): Promise<{ dataUrl: string; width: number; height: number }> {
  await seekVideoTo(video, targetTime);
  return await captureVideoFrame(video);
}

async function capturePresentedFrame(video: HTMLVideoElement, time: number, signal: AbortSignal) {
  await seekVideoTo(video, time);
  signal.throwIfAborted();
  await waitForCanvasVideoReady(video, signal);
  await new Promise<void>((resolve, reject) => {
    let cancelPresentation: (() => void) | undefined;
    const cleanup = () => {
      video.removeEventListener('seeked', present);
      signal.removeEventListener('abort', abort);
      cancelPresentation?.();
    };
    const abort = () => { cleanup(); reject(signal.reason); };
    const present = () => {
      cancelPresentation = afterVideoFramePresented(video, () => { cleanup(); resolve(); });
    };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    else if (video.seeking) video.addEventListener('seeked', present, { once: true });
    else present();
  });
  signal.throwIfAborted();
  return captureVideoFrame(video);
}

async function captureDecodedFrame(url: string, position: CaptureFramePosition, clickTime: number, signal: AbortSignal) {
  const { decodeVideoFrameAt } = await import('../../services/videoEditorMediaService');
  const time = position === 'first' ? 0 : position === 'last' ? 'last' : clickTime;
  const frame = await decodeVideoFrameAt(url, time, VIDEO_FRAME_MAX_DIMENSION, signal);
  if (!frame) return null;
  try {
    signal.throwIfAborted();
    return await encodeFrameCanvas(frame.canvas);
  } finally {
    frame.canvas.width = 1;
    frame.canvas.height = 1;
  }
}

function isTaintedCanvasError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.message.includes('Tainted canvases') || error.message.includes('may not be exported');
}

function releaseVideoElement(video: HTMLVideoElement | null): void {
  releaseCanvasVideo(video);
}

function restoreVideoTime(video: HTMLVideoElement, time: number): void {
  if (video.readyState > 0) video.currentTime = time;
}

async function captureFrameFromVideoUrl(url: string, position: CaptureFramePosition, clickTime: number, signal: AbortSignal) {
  const video = document.createElement('video');
  const lease = await acquireComfyMediaSource(url, signal);
  try {
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.src = lease.src;
    await waitForCanvasVideoReady(video, signal);
    return await capturePresentedFrame(video, resolveCaptureTime(video, position, clickTime), signal);
  } finally {
    releaseVideoElement(video);
    lease.release();
  }
}

function AIVideoNode({ id, data, selected }: { id: string; data: BaseNodeData; selected?: boolean }) {
  const t = useT();
  const justCompleted = useCompletionFlash(data.status);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const fullscreenVideoRef = useRef<HTMLVideoElement | null>(null);
  const fullscreenPlaybackRef = useRef({ currentTime: 0, wasPlaying: false });
  const compactPlaybackRestoreRef = useRef<{
    source: string;
    currentTime: number;
    shouldPlay: boolean;
    volume?: number;
    muted?: boolean;
  } | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [generatedCover, setGeneratedCover] = useState<(CanvasVideoPoster & { source: string; projectId: string | null }) | null>(null);
  const [failedCover, setFailedCover] = useState<string | null>(null);
  const [activatedSource, setActivatedSource] = useState<string | null>(null);
  const [playingSource, setPlayingSource] = useState<string | null>(null);
  const pendingVideoOperations = useRef(new Set<AbortController>());
  const heldPosters = useRef(new Set<() => void>());
  const [dismissedCoverSource, setDismissedCoverSource] = useState<string | null>(null);
  const updateNodeData = useAppStore((s) => s.updateNodeData);
  const updateNodeDataTransient = useAppStore((s) => s.updateNodeDataTransient);
  const commitToHistory = useAppStore((s) => s.commitToHistory);
  const openNodeDialog = useAppStore((s) => s.openNodeDialog);
  const isSingleSelection = useAppStore((s) => s.selectedNodeIds.length <= 1);
  const projectId = useAppStore((s) => s.currentProjectId);
  const [refmodDragOver, setRefmodDragOver] = useState(false);
  const refmodBinding = useComfyRefmodBindingRequest(projectId);
  const handleRefmodDragOver = useCallback((event: DragEvent<HTMLDivElement>) => {
    if (!Array.from(event.dataTransfer.types).includes(COMFY_REFMOD_MIME)) return;
    event.preventDefault(); event.stopPropagation();
    event.dataTransfer.dropEffect = 'copy';
    setRefmodDragOver(true);
  }, []);
  const handleRefmodDrop = useCallback((event: DragEvent<HTMLDivElement>) => {
    if (!Array.from(event.dataTransfer.types).includes(COMFY_REFMOD_MIME)) return;
    event.preventDefault(); event.stopPropagation(); setRefmodDragOver(false);
    const payload = event.dataTransfer.getData(COMFY_REFMOD_MIME);
    void (async () => {
      try {
        const references = readComfyRefmodDragPayload(payload);
        await appendRefmodsToVideoNode(id, references, projectId, refmodBinding.requestMapping);
        useAppStore.getState().showToast('参考包已添加，可在 @ → ComfyUI → ComfyUI 角色中查看手工绑定。', 'success');
      } catch (error) {
        useAppStore.getState().showToast(error instanceof Error ? error.message : '添加参考包失败', 'error');
      }
    })();
  }, [id, projectId, refmodBinding.requestMapping]);
  const isSource = data.role === 'source';
  const fallbackDimensions = computeVideoNodeDimensions(data.videoWidth ?? 0, data.videoHeight ?? 0);
  const emptyRatio = data.seedanceRatio ?? (
    data.shotlistProductionSource?.kind === 'video' ? '16:9' : undefined
  );
  // 旧项目可能保存了横屏框尺寸；空节点展示跟随当前比例，成片继续使用真实媒体尺寸。
  const emptyDimensions = !isSource && !data.videoUrl && !data.thumbnailUrl
    ? videoNodeDimensionsForAspectRatio(emptyRatio, data.nodeWidth ?? fallbackDimensions.nodeWidth)
    : null;
  const nodeWidth = emptyDimensions?.nodeWidth ?? data.nodeWidth ?? fallbackDimensions.nodeWidth;
  const nodeHeight = emptyDimensions?.nodeHeight ?? data.nodeHeight ?? fallbackDimensions.nodeHeight;
  const source = data.videoUrl;
  if (generatedCover && (generatedCover.source !== source || generatedCover.projectId !== projectId)) {
    setGeneratedCover(null);
  }
  const shouldMountPlayer = !!source && !isFullscreen
    && (activatedSource === source || playingSource === source);
  // 既有生成结果会把视频本身写入 thumbnailUrl，不能把它当作图片封面。
  const suppliedCover = typeof data.thumbnailUrl === 'string'
    && data.thumbnailUrl !== source && data.thumbnailUrl !== data.sourceUrl
    && data.thumbnailUrl !== failedCover ? data.thumbnailUrl : null;

  useEffect(() => {
    if (!source || suppliedCover || isFullscreen || shouldMountPlayer) return;
    const controller = new AbortController();
    let current = true;
    let retries = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let pendingDerivation: ReturnType<typeof registerCanvasDerivation> = null;
    const requestPoster = () => {
      if (!current || controller.signal.aborted) return;
      const derivation = registerCanvasDerivation(useAppStore.getState(), id);
      pendingDerivation = derivation;
      void acquireCanvasVideoPoster(source, controller.signal).then((poster) => {
        if (!current) { poster?.release(); return; }
        if (poster) {
          heldPosters.current.add(poster.release);
          setGeneratedCover({ ...poster, source, projectId });
          const state = useAppStore.getState();
          const liveData = getCanvasNodeById(state.nodes, id)?.data;
          // 封面读取期间可能又缩放了节点；按最新尺寸重建派生守卫，而不是丢掉这次比例校正。
          const writeDerivation = derivation && isCanvasDerivationFresh(derivation, state)
            ? derivation : state.currentProjectId === projectId && liveData?.videoUrl === source
              ? registerCanvasDerivation(state, id) : null;
          const fittedDimensions = liveData && fitVideoNodeToShortSide(
            poster.videoWidth, poster.videoHeight, liveData.nodeWidth, liveData.nodeHeight,
          );
          if (writeDerivation && isCanvasDerivationFresh(writeDerivation, state) && liveData?.videoUrl === source
            && (liveData.videoWidth !== poster.videoWidth || liveData.videoHeight !== poster.videoHeight
              || liveData.nodeWidth !== fittedDimensions?.nodeWidth
              || liveData.nodeHeight !== fittedDimensions?.nodeHeight)) {
            state.updateNodeDataTransient(id, {
              videoWidth: poster.videoWidth, videoHeight: poster.videoHeight,
              ...fittedDimensions,
            });
          }
          if (writeDerivation && writeDerivation !== derivation) completeCanvasDerivation(writeDerivation);
        }
        if (derivation) completeCanvasDerivation(derivation);
        pendingDerivation = null;
        // 等失败缓存过期再重试，最多补两次；保持共享队列的单解码器和失败冷却。
        if (!poster && retries < 2) {
          retries++;
          retryTimer = setTimeout(requestPoster, getPerformanceModeBudget().previewIdleMs + 50);
        }
      });
    };
    requestPoster();
    return () => {
      current = false;
      clearTimeout(retryTimer);
      controller.abort();
      if (pendingDerivation) cancelCanvasDerivation(pendingDerivation);
    };
  }, [source, suppliedCover, projectId, isFullscreen, shouldMountPlayer, id]);

  useEffect(() => () => {
    if (generatedCover) {
      generatedCover.release();
      heldPosters.current.delete(generatedCover.release);
    }
  }, [generatedCover]);

  useEffect(() => {
    const held = heldPosters.current;
    const operations = pendingVideoOperations.current;
    return () => {
      held.forEach((release) => release());
      held.clear();
      operations.forEach((controller) => controller.abort());
      operations.clear();
    };
  }, []);

  useEffect(() => {
    const video = shouldMountPlayer ? videoRef.current : null;
    const operations = pendingVideoOperations.current;
    // StrictMode 的额外 cleanup 会清除 src；setup 必须恢复同一 DOM 的当前来源。
    // VideoPlayer 独占显示源；这里仅保留原来源对应的播放状态。
    const previousPlayback = compactPlaybackRestoreRef.current;
    if (video && previousPlayback && previousPlayback.source === source) {
      if (typeof previousPlayback.volume === 'number') video.volume = previousPlayback.volume;
      if (typeof previousPlayback.muted === 'boolean') video.muted = previousPlayback.muted;
    }
    return () => {
      operations.forEach((controller) => controller.abort());
      operations.clear();
      if (video && source && video.readyState > 0) {
        compactPlaybackRestoreRef.current = { source, currentTime: video.ended ? 0 : video.currentTime, shouldPlay: false,
          volume: video.volume, muted: video.muted };
      }
      releaseVideoElement(video);
    };
  }, [shouldMountPlayer, source, projectId]);

  const setCompactVideoElement = useCallback((video: HTMLVideoElement | null) => {
    const previous = videoRef.current;
    if (!video && previous && source && previous.readyState > 0) {
      compactPlaybackRestoreRef.current = {
        source, currentTime: previous.ended ? 0 : previous.currentTime, shouldPlay: false,
        volume: previous.volume, muted: previous.muted,
      };
    }
    videoRef.current = video;
  }, [source]);

  const activateCompactVideo = useCallback(() => {
    if (!source || isFullscreen) return null;
    // 点击回调内同步挂载，随后的 play() 仍属于用户手势，兼容 WebKit。
    flushSync(() => setActivatedSource(source));
    return videoRef.current;
  }, [source, isFullscreen]);

  const handleVolumeChange = useCallback((volume: number, muted: boolean) => {
    if (!source) return;
    const previous = compactPlaybackRestoreRef.current;
    const saved = previous?.source === source ? previous : null;
    const video = videoRef.current;
    compactPlaybackRestoreRef.current = {
      source,
      currentTime: video && video.readyState > 0 ? video.currentTime : saved?.currentTime ?? 0,
      shouldPlay: saved?.shouldPlay ?? false,
      volume,
      muted,
    };
  }, [source]);

  const handleResize = useCallback(
    (newWidth: number, newHeight: number) => {
      updateNodeDataTransient(id, { nodeWidth: newWidth, nodeHeight: newHeight });
    },
    [id, updateNodeDataTransient],
  );

  const handleLoadedMetadata = useCallback((event: React.SyntheticEvent<HTMLVideoElement>) => {
    const video = event.currentTarget;
    const videoWidth = video.videoWidth;
    const videoHeight = video.videoHeight;
    const state = useAppStore.getState();
    const liveData = getCanvasNodeById(state.nodes, id)?.data;
    if (state.currentProjectId !== projectId || !liveData || liveData.videoUrl !== data.videoUrl) return;
    if (videoWidth > 0 && videoHeight > 0) {
      const fittedDimensions = fitVideoNodeToShortSide(
        videoWidth, videoHeight, liveData.nodeWidth, liveData.nodeHeight,
      );
      const mediaDimensionsChanged = liveData.videoWidth !== videoWidth || liveData.videoHeight !== videoHeight;
      const nodeDimensionsChanged = liveData.nodeWidth !== fittedDimensions.nodeWidth
        || liveData.nodeHeight !== fittedDimensions.nodeHeight;
      if (mediaDimensionsChanged || nodeDimensionsChanged) {
        updateNodeDataTransient(id, {
          videoWidth,
          videoHeight,
          ...fittedDimensions,
        });
      }
    }

    const source = data.videoUrl;
    const pendingRestore = compactPlaybackRestoreRef.current;
    if (source && pendingRestore?.source === source) {
      const duration = Number.isFinite(video.duration) ? video.duration : 0;
      video.currentTime = duration > 0
        ? Math.min(Math.max(pendingRestore.currentTime, 0), Math.max(duration - 0.01, 0))
        : Math.max(pendingRestore.currentTime, 0);
      compactPlaybackRestoreRef.current = null;
      if (pendingRestore.shouldPlay) {
        void video.play().catch(() => {});
      }
      return;
    }
  }, [
    data.videoUrl,
    id,
    projectId,
    updateNodeDataTransient,
  ]);

  const dismissInitialCover = useCallback(() => {
    if (data.videoUrl) setDismissedCoverSource(data.videoUrl);
  }, [data.videoUrl]);

  // ── Upload handler for source nodes ──
  const { isUploading, handleUpload: doUpload } = useSourceFileUpload('.mp4,.webm,.avi,.mov,.mkv');

  const handleUpload = useCallback(async () => {
    const result = await doUpload();
    if (!result) return;
    updateNodeData(id, {
      videoUrl: result.dataUrl,
      thumbnailUrl: undefined,
      sourceUrl: undefined,
      filePath: result.filePath,
      fileName: result.fileName,
      label: result.fileName,
      status: 'success',
    } as Partial<BaseNodeData>);
  }, [doUpload, id, updateNodeData]);

  /* ════════════════════════════════════════════
     Fullscreen State — 双击 / 工具栏按钮打开全屏预览
     ════════════════════════════════════════════ */
  const [isReversingPrompt, setIsReversingPrompt] = useState(false);
  const { isExtractingAudio, handleExtractAudio } = useVideoAudioExtraction(id, data.videoUrl);
  const { depthProgress, handleExtractDepth, depthModelDialog } = useVideoDepthExtraction(id, data.videoUrl, data.filePath);
  const handleOpenFullscreen = useCallback(() => {
    if (!data.videoUrl && !data.thumbnailUrl) return;
    const compactVideo = videoRef.current;
    const savedPlayback = compactPlaybackRestoreRef.current;
    fullscreenPlaybackRef.current = {
      currentTime: compactVideo?.currentTime
        ?? (savedPlayback && savedPlayback.source === data.videoUrl ? savedPlayback.currentTime : 0),
      wasPlaying: compactVideo ? !compactVideo.paused && !compactVideo.ended : false,
    };
    compactVideo?.pause();
    setIsFullscreen(true);
  }, [data.videoUrl, data.thumbnailUrl]);
  const handleCloseFullscreen = useCallback(() => {
    const fullscreenVideo = fullscreenVideoRef.current;
    if (data.videoUrl) {
      compactPlaybackRestoreRef.current = {
        ...(compactPlaybackRestoreRef.current?.source === data.videoUrl ? compactPlaybackRestoreRef.current : {}),
        source: data.videoUrl,
        currentTime: fullscreenVideo?.currentTime ?? fullscreenPlaybackRef.current.currentTime,
        // 旧实现关闭全屏后，节点播放器会保持打开前的播放/暂停状态。
        // 全屏播放器会自动播放，不能据此把原本暂停的节点意外改成播放。
        shouldPlay: fullscreenPlaybackRef.current.wasPlaying,
      };
      setActivatedSource(fullscreenPlaybackRef.current.wasPlaying ? data.videoUrl : null);
    }
    releaseVideoElement(fullscreenVideo);
    fullscreenVideoRef.current = null;
    setIsFullscreen(false);
  }, [data.videoUrl]);
  const setFullscreenVideoElement = useCallback((video: HTMLVideoElement | null) => {
    // React StrictMode 会额外执行一次 callback ref 的 detach/attach。
    // detach 时不能移除 src，否则同一 DOM 节点重新 attach 后会停在 0:00。
    if (!video) return;
    if (fullscreenVideoRef.current && fullscreenVideoRef.current !== video) {
      releaseVideoElement(fullscreenVideoRef.current);
    }
    fullscreenVideoRef.current = video;
  }, []);
  const handleFullscreenLoadedMetadata = useCallback((event: React.SyntheticEvent<HTMLVideoElement>) => {
    const video = event.currentTarget;
    const duration = Number.isFinite(video.duration) ? video.duration : 0;
    video.currentTime = duration > 0
      ? Math.min(Math.max(fullscreenPlaybackRef.current.currentTime, 0), Math.max(duration - 0.01, 0))
      : Math.max(fullscreenPlaybackRef.current.currentTime, 0);
  }, []);

  useEffect(() => () => {
    releaseVideoElement(fullscreenVideoRef.current);
    fullscreenVideoRef.current = null;
  }, []);

  const { displayLabel, handleRename } = useNodeRename(id, data, t('粘贴视频'));
  const generatedCoverUrl = generatedCover && generatedCover.source === data.videoUrl && generatedCover.projectId === projectId
    ? generatedCover.src
    : null;
  const initialCoverUrl = suppliedCover || generatedCoverUrl;
  const showInitialCover = !!initialCoverUrl && dismissedCoverSource !== data.videoUrl;

  // 独立编辑器窗口导出完成后，在源节点旁新建一个视频节点承载结果
  useEffect(() => {
    const projectId = useAppStore.getState().currentProjectId;
    if (!projectId) return;

    const instanceId = buildVideoEditorProjectId(projectId, id);
    return subscribeVideoEditorWindow(instanceId, (message, binding) => {
      if (!binding || !isVideoEditorWindowBindingCurrent(instanceId, binding)) return;
      const assertCurrent = () => {
        if (!isVideoEditorWindowBindingCurrent(instanceId, binding)) throw new Error('剪辑窗口原画布上下文已撤销');
      };
      // 编辑器没有 Store 也没有 API Key：模型目录与转场生成都由主窗口代跑
      if (message.type === 'storyai:video-editor-models-request') {
        void (async () => {
          const { listVideoEditorVideoModels } = await import('../../services/videoEditorAiTransitionService');
          assertCurrent();
          await postVideoEditorModels(instanceId, listVideoEditorVideoModels());
        })().catch((error) => console.error('[videoEditor] 下发视频模型列表失败:', error));
        return;
      }

      if (message.type === 'storyai:video-editor-ai-transition-request') {
        const request = (message.payload ?? {}) as Partial<VideoEditorAiTransitionRequest>;
        const requestId = typeof request.requestId === 'string' ? request.requestId : '';
        if (!requestId) return;
        void (async () => {
          let receipt: MediaTaskReceipt | undefined;
          try {
            const { runVideoEditorAiTransition } = await import('../../services/videoEditorAiTransitionService');
            assertCurrent();
            const outcome = await runVideoEditorAiTransition(
              request as VideoEditorAiTransitionRequest,
              projectId,
              id,
              undefined,
              assertCurrent,
            );
            receipt = outcome.taskReceipt;
            assertCurrent();
            await postVideoEditorAiTransitionResult(instanceId, { requestId, videoUrl: outcome.videoUrl,
              filePath: outcome.filePath, fileName: outcome.fileName }, binding);
            // emitTo 成功不等于剪辑器已接纳片段；原目标可能被删除，保留主动取回入口。
          } catch (error) {
            if (receipt) pauseMediaTask(receipt, error,
              isVideoEditorWindowBindingCurrent(instanceId, binding) ? 'delivery_pending' : 'canvas_changed');
            console.error('[videoEditor] AI 转场生成失败:', error);
            if (!isVideoEditorWindowBindingCurrent(instanceId, binding)) return;
            await postVideoEditorAiTransitionResult(instanceId, {
              requestId,
              ...(error instanceof Error && error.name === 'NativeEditorTransitionPending'
                ? { pending: true } : { error: error instanceof Error ? error.message : String(error) }),
            }, binding).catch(() => {});
          }
        })();
        return;
      }

      if (message.type === 'storyai:video-editor-frame-exported') {
        const framePayload = (message.payload ?? {}) as Partial<VideoEditorFrameExportResult>;
        const imageUrl = typeof framePayload.imageUrl === 'string' ? framePayload.imageUrl : '';
        if (!imageUrl) return;

        const frameStore = useAppStore.getState();
        const frameDerivation = registerCanvasDerivation(frameStore, id);
        if (!frameDerivation) return;

        void (async () => {
          try {
            const dims = await computeImageNodeDimensions(imageUrl);
            // 取帧要等图片解码，期间可能已切项目或删节点，落盘前再验一次
            if (!isCanvasDerivationFresh(frameDerivation, useAppStore.getState())) {
              cancelCanvasDerivation(frameDerivation);
              return;
            }

            const liveStore = useAppStore.getState();
            const frameSource = liveStore.nodes.find((node) => node.id === id);
            const framePosition = frameSource?.position ?? { x: 0, y: 0 };
            const time = typeof framePayload.time === 'number' ? framePayload.time : 0;

            liveStore.addNode({
              id: `node-${generateId()}`,
              type: 'ai-image',
              // 放在剪辑结果节点下方，避免和"导出为新节点"的产物叠在一起
              position: {
                x: framePosition.x + nodeWidth + 40,
                y: framePosition.y + nodeHeight + 40,
              },
              data: {
                label: t('{name} {time}s 帧', { name: displayLabel, time: time.toFixed(2) }),
                type: 'ai-image',
                role: 'source',
                status: 'success',
                imageUrl,
                filePath: typeof framePayload.filePath === 'string' ? framePayload.filePath : undefined,
                fileName: typeof framePayload.fileName === 'string' ? framePayload.fileName : undefined,
                imageWidth: typeof framePayload.width === 'number' ? framePayload.width : undefined,
                imageHeight: typeof framePayload.height === 'number' ? framePayload.height : undefined,
                ...dims,
              },
            } as Parameters<typeof liveStore.addNode>[0]);

            completeCanvasDerivation(frameDerivation);
            useAppStore.getState().showToast(t('当前帧已生成图片节点'));
          } catch (error) {
            cancelCanvasDerivation(frameDerivation);
            console.error('[videoEditor] 当前帧回写失败:', error);
            useAppStore.getState().showToast(t('当前帧生成节点失败'), 'error');
          }
        })();
        return;
      }

      if (message.type !== 'storyai:video-editor-exported') return;
      const payload = (message.payload ?? {}) as Partial<VideoEditorExportResult>;
      const videoUrl = typeof payload.videoUrl === 'string' ? payload.videoUrl : '';
      if (!videoUrl) return;

      // 导出是跨窗口的异步结果：期间可能已切换项目或删掉源节点，
      // 用派生守卫挡掉过期回写，避免落到别的画布上
      const store = useAppStore.getState();
      const derivation = registerCanvasDerivation(store, id);
      if (!derivation) return;
      if (!isCanvasDerivationFresh(derivation, useAppStore.getState())) {
        cancelCanvasDerivation(derivation);
        return;
      }

      const sourceNode = store.nodes.find((node) => node.id === id);
      const position = sourceNode?.position ?? { x: 0, y: 0 };
      const outputWidth = typeof payload.width === 'number' ? payload.width : 0;
      const outputHeight = typeof payload.height === 'number' ? payload.height : 0;
      const dimensions = computeVideoNodeDimensions(outputWidth, outputHeight);

      store.addNode({
        id: `node-${generateId()}`,
        type: 'ai-video',
        position: { x: position.x + nodeWidth + 40, y: position.y },
        data: {
          label: t('{name} 剪辑', { name: displayLabel }),
          type: 'ai-video',
          role: 'source',
          status: 'success',
          videoUrl,
          filePath: typeof payload.filePath === 'string' ? payload.filePath : undefined,
          fileName: typeof payload.fileName === 'string' ? payload.fileName : undefined,
          videoDuration: typeof payload.duration === 'number' ? payload.duration : undefined,
          videoWidth: outputWidth || undefined,
          videoHeight: outputHeight || undefined,
          ...dimensions,
        },
      } as Parameters<typeof store.addNode>[0]);

      completeCanvasDerivation(derivation);
      useAppStore.getState().showToast(t('剪辑结果已生成新节点'));
    });
  }, [displayLabel, id, nodeHeight, nodeWidth, t]);

  const handleCopyFile = useCallback(async () => {
    const store = useAppStore.getState();
    const filePath = data.filePath as string | undefined;
    if (!filePath) {
      store.showToast(t('该视频没有本地文件，无法复制'), 'error');
      return;
    }
    const ok = await copyFileToClipboard(filePath);
    store.showToast(ok ? t('已复制视频到剪贴板') : t('复制失败'), ok ? undefined : 'error');
  }, [data.filePath, t]);

  const handleCaptureFrame = useCallback(async (position: CaptureFramePosition = 'current') => {
    if (pendingVideoOperations.current.size) return;
    const store = useAppStore.getState();
    const videoUrl = data.videoUrl;
    const frameLabel = t(CAPTURE_FRAME_LABELS[position]);

    if (!videoUrl || getCanvasNodeById(store.nodes, id)?.data.videoUrl !== videoUrl) {
      store.showToast(t('没有可截取的视频'), 'error');
      return;
    }
    const player = videoRef.current;
    const saved = compactPlaybackRestoreRef.current;
    const clickTime = player && player.readyState > 0
      ? player.currentTime : saved?.source === videoUrl ? saved.currentTime : 0;

    const controller = new AbortController();
    const derivation = registerCanvasDerivation(store, id, { onCancel: () => controller.abort() });
    if (!derivation) {
      store.showToast(t('视频节点已失效，请重试'), 'error');
      return;
    }
    pendingVideoOperations.current.add(controller);
    let fallbackPlayer: HTMLVideoElement | null = null;
    try {
      const ensureFresh = () => {
        const state = useAppStore.getState();
        const fresh = !controller.signal.aborted && isCanvasDerivationFresh(derivation, state)
          && getCanvasNodeById(state.nodes, id)?.data.videoUrl === videoUrl;
        if (!fresh) cancelCanvasDerivation(derivation);
        return fresh;
      };
      const deadline = () => AbortSignal.any([controller.signal, AbortSignal.timeout(VIDEO_FRAME_CAPTURE_TIMEOUT_MS)]);
      const tryDecodedFrame = async (url: string) => {
        try {
          return await captureDecodedFrame(url, position, clickTime, deadline());
        } catch {
          return null;
        }
      };

      const createFrameNode = async (
        frame: { dataUrl: string; width: number; height: number },
        localizedSource?: Pick<BaseNodeData, 'videoUrl' | 'filePath' | 'sourceUrl'>,
      ): Promise<boolean> => {
        const dims = await computeImageNodeDimensions(frame.dataUrl);
        if (!ensureFresh()) return false;

        let liveStore = useAppStore.getState();
        const currentNode = liveStore.nodes.find((node) => node.id === id);
        const currentPosition = currentNode?.position ?? { x: 0, y: 0 };
        const frameFileName = buildNodeFileName(`${displayLabel} ${frameLabel}`, 'jpg', `video-frame-${Date.now()}`);
        const savedFrame = derivation.projectId !== 'default'
          ? await saveDataUrlToProjectData(frame.dataUrl, derivation.projectId, frameFileName)
          : null;
        if (!ensureFresh()) return false;

        liveStore = useAppStore.getState();
        const imageUrl = savedFrame?.assetUrl || frame.dataUrl;

        if (localizedSource) {
          // 取帧和保存均已完成；接下来同步交付，避免自己的来源更新触发播放器卸载而取消结果。
          pendingVideoOperations.current.delete(controller);
          liveStore.updateNodeData(id, localizedSource);
          liveStore = useAppStore.getState();
        }

        liveStore.addNode({
          id: `node-${generateId()}`,
          type: 'ai-image',
          ...derivedNodePlacement({
            position: currentPosition,
            parentId: currentNode?.parentId,
            data: currentNode?.data ?? ({ nodeWidth } as BaseNodeData),
          }),
          data: {
            label: `${displayLabel} ${frameLabel}`,
            type: 'ai-image',
            role: 'source',
            status: 'success',
            imageUrl,
            filePath: savedFrame?.filePath,
            fileName: frameFileName,
            imageWidth: frame.width,
            imageHeight: frame.height,
            ...dims,
          },
        } as Parameters<typeof liveStore.addNode>[0]);
        completeCanvasDerivation(derivation);
        return true;
      };

      try {
        let frame = await tryDecodedFrame(videoUrl);
        if (!ensureFresh()) return;
        if (!frame) {
          const signal = deadline();
          const livePlayer = videoRef.current;
          // 播放中从独立元素读点击时刻，避免 seek 打断节点预览。
          fallbackPlayer = livePlayer?.paused ? livePlayer : null;
          if (fallbackPlayer) {
            const video = fallbackPlayer;
            await waitForCanvasVideoReady(video, signal);
            if (!ensureFresh()) return;
            const restoreTime = video.currentTime;
            try {
              frame = await capturePresentedFrame(video, resolveCaptureTime(video, position, clickTime), signal);
            } finally {
              if (ensureFresh() && videoRef.current === video && video.currentTime !== restoreTime) {
                restoreVideoTime(video, restoreTime);
              }
            }
          } else {
            frame = await captureFrameFromVideoUrl(videoUrl, position, clickTime, signal);
          }
        }
        if (!ensureFresh()) return;
        const created = await createFrameNode(frame);
        if (created) useAppStore.getState().showToast(t('已截取{frame}为图像节点', { frame: frameLabel }), 'success');
      } catch (error) {
        if (!ensureFresh()) return;
        if (!isTaintedCanvasError(error)) {
          cancelCanvasDerivation(derivation);
          const message = error instanceof Error ? error.message : t('截取{frame}失败', { frame: frameLabel });
          if (useAppStore.getState().currentProjectId === derivation.projectId) {
            useAppStore.getState().showToast(t('截取{frame}失败：{message}', { frame: frameLabel, message }), 'error');
          }
          return;
        }

        if (!ensureFresh()) return;
        const remoteUrl = isRemoteMediaUrl(data.sourceUrl) ? data.sourceUrl : videoUrl;
        if (!isRemoteMediaUrl(remoteUrl)) {
          cancelCanvasDerivation(derivation);
          const message = error instanceof Error ? error.message : t('本地资源截帧失败');
          useAppStore.getState().showToast(t('截取{frame}失败：{message}', { frame: frameLabel, message }), 'error');
          return;
        }
        if (derivation.projectId === 'default') {
          cancelCanvasDerivation(derivation);
          useAppStore.getState().showToast(t('该视频来源禁止导出{frame}，请先上传为本地视频后再截帧', { frame: frameLabel }), 'error');
          return;
        }
        useAppStore.getState().showToast(t('远程视频受跨域限制，正在转为本地资源后重试...'), 'success');
        const saved = await downloadUrlAndSave(remoteUrl, derivation.projectId, 'video-source');
        if (!ensureFresh()) return;
        if (!saved?.assetUrl) {
          cancelCanvasDerivation(derivation);
          useAppStore.getState().showToast(t('远程视频本地化失败，无法截取{frame}', { frame: frameLabel }), 'error');
          return;
        }

        try {
          const decoded = await tryDecodedFrame(saved.assetUrl);
          if (!ensureFresh()) return;
          const frame = decoded ?? await captureFrameFromVideoUrl(saved.assetUrl, position, clickTime, deadline());
          if (!ensureFresh()) return;
          const created = await createFrameNode(frame, {
            videoUrl: saved.assetUrl,
            filePath: saved.filePath,
            sourceUrl: remoteUrl,
          });
          if (created) useAppStore.getState().showToast(t('已截取{frame}为图像节点', { frame: frameLabel }), 'success');
        } catch (fallbackError) {
          if (!ensureFresh()) return;
          cancelCanvasDerivation(derivation);
          const message = fallbackError instanceof Error ? fallbackError.message : t('本地资源截帧失败');
          if (useAppStore.getState().currentProjectId === derivation.projectId) {
            useAppStore.getState().showToast(t('截取{frame}失败：{message}', { frame: frameLabel, message }), 'error');
          }
        }
      }
    } finally {
      pendingVideoOperations.current.delete(controller);
      cancelCanvasDerivation(derivation);
      if (fallbackPlayer?.paused && pendingVideoOperations.current.size === 0 && videoRef.current === fallbackPlayer) {
        setActivatedSource(null);
      }
    }
  }, [data.sourceUrl, data.videoUrl, displayLabel, id, nodeWidth, t]);

  // 反推提示词：抽首/中/尾三帧当序列喂给文本模型，让它把画面和运动一起还原
  const handleShowPrompt = useCallback(() => {
    const nodeElement = document.querySelector(`.react-flow__node[data-id="${id}"]`);
    if (nodeElement) {
      const rect = nodeElement.getBoundingClientRect();
      openNodeDialog(id, { x: rect.left + rect.width / 2, y: rect.bottom });
      return;
    }
    openNodeDialog(id);
  }, [id, openNodeDialog]);

  const handleReversePrompt = useCallback(async () => {
    const store = useAppStore.getState();
    if (store.reversePromptRequest || pendingVideoOperations.current.size) return;
    const videoUrl = data.videoUrl;
    if (!videoUrl || getCanvasNodeById(store.nodes, id)?.data.videoUrl !== videoUrl) {
      store.showToast(t('没有可反推的视频'), 'error');
      return;
    }
    const video = videoRef.current ?? activateCompactVideo();
    if (!video) {
      store.showToast(t('没有可反推的视频'), 'error');
      return;
    }
    const controller = new AbortController();
    const derivation = registerCanvasDerivation(store, id, { onCancel: () => controller.abort() });
    if (!derivation) return;
    const isSourceCurrent = (state: ReturnType<typeof useAppStore.getState>) => (
      !controller.signal.aborted && isCanvasDerivationFresh(derivation, state)
      && getCanvasNodeById(state.nodes, id)?.data.videoUrl === videoUrl
    );
    pendingVideoOperations.current.add(controller);
    setIsReversingPrompt(true);
    let restoreTime = video.currentTime;
    try {
      await waitForCanvasVideoReady(video, controller.signal);
      restoreTime = video.currentTime;
      const duration = Number.isFinite(video.duration) ? video.duration : 0;
      const times = duration > 0
        ? [0, duration / 2, Math.max(0, duration - LAST_FRAME_BACKOFF)]
        : [video.currentTime];
      const frames: string[] = [];
      for (const time of times) {
        if (!isSourceCurrent(useAppStore.getState())) return;
        frames.push((await captureFrameAtTime(video, time)).dataUrl);
      }
      const current = useAppStore.getState();
      if (!isSourceCurrent(current) || current.reversePromptRequest) return;
      current.setReversePromptRequest({
        sourceNodeId: id,
        kind: 'video',
        videoUrl,
        imageUrls: frames,
      });
    } catch (error) {
      if (!isSourceCurrent(useAppStore.getState())) return;
      const message = isTaintedCanvasError(error)
        ? t('远程视频受跨域限制，请先把视频本地化后再反推')
        : error instanceof Error ? error.message : t('读取视频帧失败');
      useAppStore.getState().showToast(message, 'error');
    } finally {
      // 三帧一次性取完再复位，中间来回跳会让 seek 互相打架
      if (isSourceCurrent(useAppStore.getState())) restoreVideoTime(video, restoreTime);
      pendingVideoOperations.current.delete(controller);
      completeCanvasDerivation(derivation);
      setIsReversingPrompt(false);
      if (pendingVideoOperations.current.size === 0 && videoRef.current === video && video.paused) setActivatedSource(null);
    }
  }, [activateCompactVideo, data.videoUrl, id, t]);

  useCanvasNodeLodProtection(id, isFullscreen || !!playingSource || !!activatedSource
    || isUploading || isReversingPrompt || isExtractingAudio || !!failedCover);

  return (
    <div className={`node-wrapper relative ${refmodDragOver ? 'rounded-xl ring-2 ring-brand' : ''}`} style={{ width: nodeWidth }}
      onDragEnter={handleRefmodDragOver} onDragOver={handleRefmodDragOver} onDrop={handleRefmodDrop}
      onDragLeave={(event) => {
        if (!Array.from(event.dataTransfer.types).includes(COMFY_REFMOD_MIME)) return;
        event.stopPropagation();
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setRefmodDragOver(false);
      }}>
      <NodeLabel
        kind="ai-video"
        label={displayLabel}
        displayId={data.displayId as number | undefined}
        nodeId={id}
        onRename={handleRename}
      />
      {data.videoUrl && (
        <NodeToolbarShell visible={selected && isSingleSelection}>
          <VideoNodeToolbar
            nodeId={id}
            onCaptureFrame={handleCaptureFrame}
            onExtractAudio={handleExtractAudio}
            isExtractingAudio={isExtractingAudio}
            onExtractDepth={handleExtractDepth}
            depthProgress={depthProgress}
            onFullscreen={handleOpenFullscreen}
            onCopyFile={handleCopyFile}
            onReversePrompt={handleReversePrompt}
            onShowPrompt={handleShowPrompt}
            isReversingPrompt={isReversingPrompt}
          />
        </NodeToolbarShell>
      )}
      <div
        className={`node video-node ${selected ? 'selected' : ''} ${data.status === 'loading' || isUploading ? 'loading' : ''} ${justCompleted ? 'just-completed' : ''}`}
        style={{ height: nodeHeight }}
      >
        <div className={`node-preview compact${data.videoUrl || data.thumbnailUrl ? ' has-media' : ''}`}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)
              && (!videoRef.current || videoRef.current.paused) && pendingVideoOperations.current.size === 0) setActivatedSource(null);
          }}
          onDoubleClick={(event) => { event.stopPropagation(); handleOpenFullscreen(); }}>
          {data.videoUrl ? (
            <VideoPlayer
              key={`${projectId}:${data.videoUrl}`}
              mediaRef={setCompactVideoElement}
              src={data.videoUrl}
              name={displayLabel}
              compact
              active={shouldMountPlayer}
              poster={initialCoverUrl ?? undefined}
              durationHint={generatedCover && generatedCover.source === source ? generatedCover.duration
                : typeof data.videoDuration === 'number' ? data.videoDuration : 0}
              crossOrigin="anonymous"
              onLoadedMetadata={handleLoadedMetadata}
              onPlay={() => { dismissInitialCover(); setPlayingSource(source ?? null); }}
              onPause={() => { setPlayingSource(null); setActivatedSource(null); }}
              onVolumeChange={handleVolumeChange}
              onEnded={() => { setPlayingSource(null); setActivatedSource(null); }}
              onPosterError={() => { if (suppliedCover) setFailedCover(suppliedCover); }}
              onRequestPlayback={activateCompactVideo}
              onError={dismissInitialCover}
              onRequestSeek={() => { dismissInitialCover(); activateCompactVideo(); }}
              onFullscreen={handleOpenFullscreen}
            />
          ) : data.thumbnailUrl ? (
            <ViewportImage
              src={data.thumbnailUrl}
              alt="Video thumbnail"
              className="video-node-poster"
              onDoubleClick={(e) => { e.stopPropagation(); handleOpenFullscreen(); }}
            />
          ) : isUploading ? (
            <div className="node-preview-loading">
              <div className="spinner large" />
              <span>{t('上传中...')}</span>
            </div>
          ) : data.status === 'loading' ? (
            <NodeGenerationProgress nodeId={id} fallbackLabel={t(data.mediaTaskStage === 'saving' ? '保存中' : '生成视频中...')} />
          ) : (
            isSource ? (
              <button
                type="button"
                className="node-preview-placeholder nodrag nopan border-0 bg-transparent p-0 cursor-pointer transition-[color,transform] duration-100 hover:text-canvas-text-secondary active:scale-[0.98] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-canvas-border"
                onClick={(event) => {
                  event.stopPropagation();
                  void handleUpload();
                }}
                data-tooltip={t('上传视频')}
                aria-label={t('上传视频')}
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
                  <polygon points="23 7 16 12 23 17 23 7" />
                  <rect x="1" y="5" width="15" height="14" rx="2" />
                </svg>
              </div>
            )
          )}
          {(data.videoUrl || data.thumbnailUrl) && data.status === 'loading' && (
            <NodeGenerationProgress nodeId={id} fallbackLabel={t(data.mediaTaskStage === 'saving' ? '保存中' : '生成视频中...')} overlay />
          )}
          {shouldMountPlayer && showInitialCover && (
            <ViewportImage src={initialCoverUrl} alt="" className="video-node-initial-cover" draggable={false}
              onError={() => { if (suppliedCover) setFailedCover(suppliedCover); }} />
          )}
          {(data.mediaTaskState || data.videoTaskState === 'paused') && data.status !== 'loading' && <VideoTaskStatus nodeId={id} overlay />}
        </div>
        {data.error && <NodeError nodeId={id} message={data.error} />}
        <Handle type="source" position={Position.Left} id="left" className="node-handle handle-source handle-video" >
          <GooeyBtn className="gooey-btn-left" hue={217} />
        </Handle>
        <Handle type="source" position={Position.Right} id="right" className="node-handle handle-source handle-video" >
          <GooeyBtn className="gooey-btn-right" hue={217} />
        </Handle>
      </div>

      {selected && projectId && <VideoEditorTransitionRecovery projectId={projectId} anchorNodeId={id} />}

      <ResizeHandle
        nodeId={id}
        currentWidth={nodeWidth}
        currentHeight={nodeHeight}
        minWidth={VIDEO_NODE_MIN_WIDTH}
        minHeight={VIDEO_NODE_MIN_HEIGHT}
        lockAspectRatio
        onResizeStart={commitToHistory}
        onResizeEnd={commitToHistory}
        onResize={handleResize}
      />

      {refmodBinding.request && <Suspense fallback={null}><ComfyRefmodBindingDialog key={refmodBinding.requestId} request={refmodBinding.request} onApply={refmodBinding.apply} onClose={refmodBinding.close} /></Suspense>}
      {/* 全屏预览 */}
      <FullscreenOverlay
        isOpen={isFullscreen}
        onClose={handleCloseFullscreen}
        hidePanel
        title={(data.label as string) || t('视频预览')}
        className="fullscreen-overlay--image-preview"
      >
        <div data-tauri-drag-region className="flex h-full w-full items-center justify-center bg-canvas-bg">
          {isFullscreen && (data.videoUrl ? (
            <div className="h-[92vh] w-[92vw] min-h-0 min-w-0 rounded bg-canvas-bg">
              <VideoPlayer
                mediaRef={setFullscreenVideoElement}
                src={data.videoUrl}
                poster={initialCoverUrl ?? undefined}
                name={displayLabel}
                className="pt-3"
                autoPlay
                crossOrigin="anonymous"
                onLoadedMetadata={handleFullscreenLoadedMetadata}
                onEscape={handleCloseFullscreen}
              />
            </div>
          ) : data.thumbnailUrl ? (
            <ViewportImage
              src={data.thumbnailUrl}
              alt="Video thumbnail"
              className="fullscreen-img-view"
            />
          ) : null)}
        </div>
      </FullscreenOverlay>
      {(depthModelDialog.showPrompt || depthModelDialog.showDownloading) && (
        <ModelDownloadDialog type="videoDepth" {...depthModelDialog} />
      )}
    </div>
  );
}

export default memo(AIVideoNode);
