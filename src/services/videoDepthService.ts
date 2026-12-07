/** 第一方视频解码和封装。像素分块交由 Rust 隔离 Worker 推理。 */
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import {
  BufferTarget, CanvasSink, CanvasSource, Mp4OutputFormat, Output, canEncodeVideo,
  type InputVideoTrack,
} from 'mediabunny';
import { t } from '../i18n';
import { localMediaUrlToPath } from '../utils/mediaUrl';
import { getNativeProjectOwner, isTauriEnv, stripVerbatimPrefix } from './fs/core';
import { createVideoDepthStage, requireVideoDepthSource, VideoDepthStagingError, type VideoDepthStage } from './fs/videoDepthStaging';
import { createVideoInput } from './videoEditorMediaService';

const FRAME_RATE = 24;
const FRAME_SECONDS = 1 / FRAME_RATE;
const FRAMES_PER_CHUNK = 16;
const MAX_SECONDS = 30;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const VIDEO_BITRATE = 3_000_000;
const TIME_EPSILON = 1e-6;

interface VideoSize { width: number; height: number }
interface VideoCrop extends VideoSize { x: number; y: number }

export interface ExtractVideoDepthOptions {
  url: string;
  sourcePath: string;
  projectId: string;
  signal?: AbortSignal;
  startSeconds?: number;
  endSeconds?: number;
  referenceDuration?: number;
  /** 0–1，依次包含解码、深度推理和视频编码。 */
  onProgress?: (fraction: number) => void;
}

class VideoDepthError extends Error {}

const MODEL_REQUIRED = '视频深度模型缺失或校验失败，请先准备本地模型';

export class VideoDepthModelRequiredError extends VideoDepthError {
  readonly modelName: string;

  constructor(modelName: string) {
    super(t(MODEL_REQUIRED));
    this.modelName = modelName;
  }
}

export function isNativeVideoDepthSupported(): boolean {
  return isTauriEnv() && typeof navigator !== 'undefined' && /\bWindows\b/i.test(navigator.userAgent)
    && typeof VideoDecoder !== 'undefined' && typeof VideoEncoder !== 'undefined';
}

function canonicalWindowsPath(path: string): string {
  return stripVerbatimPrefix(path).replace(/\\/g, '/').toLowerCase();
}

function depthProfile({ width, height }: VideoSize): VideoSize {
  return width >= height ? { width: 644, height: 364 } : { width: 364, height: 644 };
}

function frameGeometry(source: VideoSize): { profile: VideoSize; crop: VideoCrop } {
  if (!Number.isFinite(source.width) || !Number.isFinite(source.height) || source.width <= 0 || source.height <= 0) {
    throw new VideoDepthError(t('无法读取视频尺寸'));
  }
  const profile = depthProfile(source);
  const scale = Math.min(profile.width / source.width, profile.height / source.height);
  const width = Math.min(profile.width, Math.round(source.width * scale / 2) * 2);
  const height = Math.min(profile.height, Math.round(source.height * scale / 2) * 2);
  if (width < 2 || height < 2) throw new VideoDepthError(t('无法读取视频尺寸'));
  return { profile, crop: { x: (profile.width - width) / 2, y: (profile.height - height) / 2, width, height } };
}

function profileModelName(profile: VideoSize): string {
  return `video-depth-anything-small-${profile.height}x${profile.width}.onnx`;
}

async function profileModelExists(modelName: string): Promise<boolean> {
  return invoke<boolean>('check_model_exists', { modelName });
}

export async function hasNativeVideoDepthModel(width: number, height: number): Promise<boolean> {
  if (!isNativeVideoDepthSupported() || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return false;
  return profileModelExists(profileModelName(depthProfile({ width, height }))).catch(() => false);
}

function createCanvas(size: VideoSize): { canvas: HTMLCanvasElement; context: CanvasRenderingContext2D } {
  const canvas = document.createElement('canvas');
  canvas.width = size.width;
  canvas.height = size.height;
  const context = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
  if (!context) throw new VideoDepthError(t('无法创建视频画布'));
  return { canvas, context };
}

function framesFor(duration: number): number {
  return Math.max(1, Math.ceil((duration - TIME_EPSILON) * FRAME_RATE));
}

async function stageFrames(options: {
  track: InputVideoTrack; timestamps: number[]; frameCount: number;
  profile: VideoSize; crop: VideoCrop; stage: VideoDepthStage;
  signal?: AbortSignal; onProgress?: (fraction: number) => void;
}): Promise<void> {
  const { track, timestamps, frameCount, profile, crop, stage, signal, onProgress } = options;
  // 只指定限制缩放的轴，CanvasSink 保留旋转后的长宽比。
  const sinkSize = crop.width === profile.width ? { width: crop.width } : { height: crop.height };
  const sink = new CanvasSink(track, { ...sinkSize, poolSize: 1 });
  const { canvas, context } = createCanvas(profile);
  const frameBytes = profile.width * profile.height * 3;
  const rgb = new Uint8Array(frameBytes * Math.min(frameCount, FRAMES_PER_CHUNK));
  const frames = sink.canvasesAtTimestamps(timestamps);
  try {
    for (let index = 0; index < frameCount; index++) {
      signal?.throwIfAborted();
      if (index < timestamps.length) {
        const next = await frames.next();
        signal?.throwIfAborted();
        if (next.done || !next.value) throw new VideoDepthError(t('视频轨无法解码'));
        context.drawImage(next.value.canvas, crop.x, crop.y, crop.width, crop.height);
      }
      // 源区间结束后沿用上一轮的画布像素，供复刻生成器补齐所需参考时长。
      const rgba = context.getImageData(0, 0, profile.width, profile.height).data;
      const inChunk = index % FRAMES_PER_CHUNK;
      for (let pixel = 0, offset = inChunk * frameBytes; pixel < rgba.length; pixel += 4) {
        rgb[offset++] = rgba[pixel];
        rgb[offset++] = rgba[pixel + 1];
        rgb[offset++] = rgba[pixel + 2];
      }
      if (inChunk + 1 === FRAMES_PER_CHUNK || index + 1 === frameCount) {
        await stage.writeRgb(Math.floor(index / FRAMES_PER_CHUNK), rgb.subarray(0, (inChunk + 1) * frameBytes));
        signal?.throwIfAborted();
        onProgress?.((index + 1) / frameCount * 0.25);
      }
    }
  } finally {
    try { await frames.return(undefined); }
    finally { canvas.width = canvas.height = 1; }
  }
}

async function encodeDepthVideo(options: {
  stage: VideoDepthStage; crop: VideoCrop; duration: number; frameCount: number;
  signal?: AbortSignal; onProgress?: (fraction: number) => void;
}): Promise<Blob> {
  const { stage, crop, duration, frameCount, signal, onProgress } = options;
  const { width, height } = crop;
  const { canvas, context } = createCanvas(crop);
  const image = context.createImageData(width, height);
  const frameBytes = width * height;
  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat(), target });
  const source = new CanvasSource(canvas, { codec: 'avc', bitrate: VIDEO_BITRATE });
  let finalized = false;
  const cancel = () => { void output.cancel().catch(() => undefined); };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    signal?.throwIfAborted();
    output.addVideoTrack(source, { frameRate: FRAME_RATE });
    await output.start();
    for (let first = 0; first < frameCount; first += FRAMES_PER_CHUNK) {
      signal?.throwIfAborted();
      const count = Math.min(FRAMES_PER_CHUNK, frameCount - first);
      const bytes = await stage.readGray(first / FRAMES_PER_CHUNK, count * frameBytes, signal);
      for (let index = 0; index < count; index++) {
        signal?.throwIfAborted();
        for (let pixel = 0, offset = 0; pixel < frameBytes; pixel++) {
          const depth = bytes[index * frameBytes + pixel];
          image.data[offset++] = depth;
          image.data[offset++] = depth;
          image.data[offset++] = depth;
          image.data[offset++] = 255;
        }
        context.putImageData(image, 0, 0);
        const timestamp = (first + index) / FRAME_RATE;
        await source.add(timestamp, Math.min(FRAME_SECONDS, duration - timestamp));
      }
      onProgress?.(0.8 + (first + count) / frameCount * 0.19);
    }
    source.close();
    await output.finalize();
    finalized = true;
    signal?.throwIfAborted();
    if (!target.buffer?.byteLength || target.buffer.byteLength > MAX_OUTPUT_BYTES) {
      throw new VideoDepthError(t('深度视频产物无效或超过 16 MiB'));
    }
    return new Blob([target.buffer], { type: 'video/mp4' });
  } finally {
    signal?.removeEventListener('abort', cancel);
    source.close();
    if (!finalized) await output.cancel().catch(() => undefined);
    canvas.width = canvas.height = 1;
  }
}

export async function extractVideoDepth(options: ExtractVideoDepthOptions): Promise<Blob> {
  const { projectId, sourcePath, url, signal, onProgress } = options;
  if (!isNativeVideoDepthSupported()) throw new VideoDepthError(t('提取深度视频需要支持视频编解码的 Windows 桌面版'));
  const urlPath = localMediaUrlToPath(url);
  if (!urlPath || canonicalWindowsPath(urlPath) !== canonicalWindowsPath(sourcePath)) {
    throw new VideoDepthError(t('请先将视频导入当前项目，再提取深度视频'));
  }
  signal?.throwIfAborted();
  const taskId = crypto.randomUUID();
  let input: Awaited<ReturnType<typeof createVideoInput>> | undefined;
  let stage: VideoDepthStage | undefined;
  let workerRunning = false;
  const abort = () => {
    input?.dispose();
    if (workerRunning) void invoke('cancel_file_transfer', { taskId }).catch(() => undefined);
  };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const source = await requireVideoDepthSource(projectId, sourcePath);
    signal?.throwIfAborted();
    input = await createVideoInput(url);
    signal?.throwIfAborted();
    const track = await input.getPrimaryVideoTrack();
    if (!track || !(await track.canDecode())) throw new VideoDepthError(t('视频轨无法解码'));
    const [firstTimestamp, lastTimestamp] = await Promise.all([track.getFirstTimestamp(), track.computeDuration()]);
    const visibleStart = Math.max(0, firstTimestamp);
    const start = options.startSeconds ?? visibleStart;
    const end = options.endSeconds ?? lastTimestamp;
    const duration = options.referenceDuration ?? end - start;
    const contentEnd = Math.min(end, lastTimestamp);
    if (![visibleStart, lastTimestamp, start, end, duration].every(Number.isFinite) || start < 0 || duration <= 0
      || contentEnd <= Math.max(start, visibleStart) || end > lastTimestamp + FRAME_SECONDS
      || duration < end - start - TIME_EPSILON) {
      throw new VideoDepthError(t('视频时长或分段范围无效'));
    }
    if (duration > MAX_SECONDS + TIME_EPSILON) throw new VideoDepthError(t('视频超过 30 秒，请先裁剪再提取深度视频'));
    const { profile, crop } = frameGeometry({ width: track.displayWidth, height: track.displayHeight });
    if (!(await canEncodeVideo('avc', { width: crop.width, height: crop.height, bitrate: VIDEO_BITRATE }))) {
      throw new VideoDepthError(t('当前设备不支持 H.264 视频编码'));
    }
    const modelName = profileModelName(profile);
    const modelExists = await profileModelExists(modelName).catch((error: unknown) => {
      throw new VideoDepthError(t('无法检查视频深度模型，请检查桌面版本和模型目录权限'), { cause: error });
    });
    if (!modelExists) throw new VideoDepthModelRequiredError(modelName);
    signal?.throwIfAborted();

    const frameCount = framesFor(duration);
    const timestamps = Array.from({ length: Math.min(frameCount, framesFor(contentEnd - start)) }, (_, index) => (
      Math.max(visibleStart, start + index / FRAME_RATE)
    ));
    stage = await createVideoDepthStage(taskId, Math.ceil(frameCount / FRAMES_PER_CHUNK));
    await stageFrames({ track, timestamps, frameCount, profile, crop, stage, signal, onProgress });
    input.dispose();
    input = undefined;
    await source.assertCurrent();
    const unlisten = onProgress && await listen<{ taskId: string; done: number; total: number }>('onnx-video-depth-progress', ({ payload }) => {
      if (!signal?.aborted && payload.taskId === taskId && payload.total > 0) {
        onProgress(0.25 + Math.max(0, Math.min(1, payload.done / payload.total)) * 0.55);
      }
    });
    try {
      signal?.throwIfAborted();
      workerRunning = true;
      const result = await invoke<{ frameCount: number; width: number; height: number }>('onnx_video_depth', {
        projectId: getNativeProjectOwner(projectId) ?? projectId,
        sourcePath, projectRoot: source.projectRoot, taskId, frameCount, ...profile, crop,
      });
      signal?.throwIfAborted();
      if (result.frameCount !== frameCount || result.width !== crop.width || result.height !== crop.height) {
        throw new VideoDepthError(t('深度视频产物无效'));
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof VideoDepthError) throw error;
      if (error === MODEL_REQUIRED) throw new VideoDepthModelRequiredError(modelName);
      throw new VideoDepthError(t('深度视频推理失败，请检查本地模型和推理设备'), { cause: error });
    } finally {
      workerRunning = false;
      unlisten?.();
    }
    onProgress?.(0.8);
    const video = await encodeDepthVideo({ stage, crop, duration, frameCount, signal, onProgress });
    await source.assertCurrent();
    signal?.throwIfAborted();
    onProgress?.(1);
    return video;
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof VideoDepthError || error instanceof VideoDepthStagingError) throw error;
    throw new Error(t('深度视频提取失败，请检查视频编码和本地存储空间'), { cause: error });
  } finally {
    signal?.removeEventListener('abort', abort);
    input?.dispose();
    await stage?.dispose();
  }
}
