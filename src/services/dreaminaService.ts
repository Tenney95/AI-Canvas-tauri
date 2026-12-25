/**
 * dreaminaService — 即梦（Dreamina）模型调用
 *
 * 通过 Rust 命令驱动官方 dreamina_cli：dreamina_generate 提交任务拿 submitId，
 * dreamina_query_result 轮询直至产物就绪。产物优先用本地文件（convertFileSrc），
 * 避免线上地址过期。
 */
import { mapImageDimensions } from './aiDimensions';
import { queryDreaminaResult } from './dreaminaResult';
import { savePendingTask, removeFailedMediaTask, pauseMediaTask, registerNodePolling, cleanupNodePolling } from './pollManager';
import { advanceMediaReceipt } from './ai/legacyMediaSubmission';
import { PollTaskFailedError } from './pollTask';
import { useAppStore } from '../store/useAppStore';
import { logAiRequest } from './ai/httpTransport';
import { getDreaminaImageModel, getDreaminaVideoCapability } from './ai/dreaminaModels';
import type { MediaReference, MediaTaskReceipt } from '../types/aiTypes';
import { invoke } from '@tauri-apps/api/core';
import { isNativeVideoSubmissionGuard } from './ai/nativeMedia/nativeVideoSubmission';
import { isCharacterImageTaskContext } from './characterImageTaskContext';

const DREAMINA_RATIOS = ['21:9', '16:9', '3:2', '4:3', '1:1', '3:4', '2:3', '9:16'];

/** 节点比例 → CLI --ratio（不在支持集内则回退 1:1） */
function mapRatio(aspectRatio?: string): string {
  const r = (aspectRatio || '').trim();
  return DREAMINA_RATIOS.includes(r) ? r : '1:1';
}

/** imageSize + 模型版本 → CLI --resolution_type */
function mapResolution(imageSize: string | undefined, modelVersion: string): string {
  const size = (imageSize || '2K').toUpperCase();
  if (modelVersion.startsWith('3')) {
    return size === '1K' ? '1k' : '2k';
  }
  if (modelVersion.toLowerCase() === '5.0pro' && size === '1.5K') return '1.5k';
  return size === '4K' ? '4k' : '2k';
}

/** 'dreamina/4.0' → '4.0' */
function modelVersionOf(model: string): string {
  const i = model.indexOf('/');
  return i >= 0 ? model.slice(i + 1) : model;
}

/** 停止等待不会终止 CLI，迟到的任务号仍要交给原回执。 */
function waitForSubmit<T>(original: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return original;
  return new Promise<T>((resolve, reject) => {
    const abort = () => { signal.removeEventListener('abort', abort); reject(new DOMException('请求已取消', 'AbortError')); };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    original.then((result) => { signal.removeEventListener('abort', abort); resolve(result); },
      (error) => { signal.removeEventListener('abort', abort); reject(error); });
  });
}

async function runLegacyDreamina(
  params: Record<string, unknown>, nodeType: 'ai-image' | 'ai-video',
  opts: { nodeId?: string; beforeSubmit?: () => void | Promise<void> }, signal?: AbortSignal,
): Promise<{ url: string; taskReceipt?: MediaTaskReceipt }> {
  const projectId = useAppStore.getState().currentProjectId;
  signal?.throwIfAborted();
  await opts.beforeSubmit?.();
  signal?.throwIfAborted();
  if (useAppStore.getState().currentProjectId !== projectId) throw new Error('原项目已切换，未提交请求');
  let receipt = opts.nodeId && projectId ? savePendingTask({
    projectId, nodeId: opts.nodeId, nodeType, provider: 'dreamina', taskType: 'dreamina', taskId: '', submitted: false,
  }) : undefined;
  try {
    logAiRequest('tauri://dreamina_generate', {
      method: 'INVOKE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: params.kind }),
    }, 'Dreamina');
    const original = invoke<{ submitId: string }>('dreamina_generate', { params }).then(({ submitId }) => {
      if (typeof submitId !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(submitId)) throw new Error('即梦未返回有效任务号');
      if (receipt) {
        receipt = advanceMediaReceipt(receipt, { taskId: submitId, submitted: true, mediaSubmissionUncertain: false,
          ...(signal?.aborted ? { mediaRecoveryState: 'query_paused', mediaRecoveryReason: 'query_interrupted' } : {}) });
        if (signal?.aborted) pauseMediaTask(receipt);
      }
      return submitId;
    });
    const submitId = await waitForSubmit(original, signal);
    signal?.throwIfAborted();
    const [url] = await queryDreaminaResult(submitId, { signal, firstOnly: true, logQuery: true });
    if (!url) throw new Error('即梦未返回生成结果');
    if (receipt) receipt = advanceMediaReceipt(receipt, { mediaRecoveryState: 'delivery_pending' });
    return { url, ...(receipt ? { taskReceipt: receipt } : {}) };
  } catch (cause) {
    const error = cause instanceof Error ? cause : new Error('即梦命令执行失败', { cause });
    if (receipt) {
      if (error instanceof PollTaskFailedError) removeFailedMediaTask(receipt);
      else throw pauseMediaTask(receipt, error, receipt.taskId ? 'query_interrupted' : 'submit_unknown') ?? error;
    }
    throw error;
  }
}

/** 原生命令本身不支持取消；等待可停止，真实提交的迟到ID仍必须耐久保存。 */
async function runNativeDreamina(params: Record<string, unknown>, options: { nodeId?: string; model: string; category: 'image' | 'video';
  beforeSubmit?: () => void | Promise<void> }, signal?: AbortSignal): Promise<never> {
  const { runNativeBuiltinImageTask, DREAMINA_NATIVE_BASE } = await import('./ai/nativeMedia/nativeBuiltinImageTask');
  return runNativeBuiltinImageTask({ nodeId: options.nodeId, mode: 'dreamina', modelId: options.model,
    connectionId: 'dreamina', baseUrl: DREAMINA_NATIVE_BASE, category: options.category, expectedCount: 1,
    requestMaterial: params, signal, beforeSubmit: options.beforeSubmit,
    execute: async (beforePost, received) => {
      await beforePost();
      const original = invoke<{ submitId: string }>('dreamina_generate', { params }).then(async (result) => {
        await received([result.submitId]); return { taskIds: [result.submitId] };
      });
      return waitForSubmit(original, signal);
    } });
}

/** 即梦图片生成（无参考图 → text2image；有参考图 → image2image） */
export async function generateDreaminaImage(opts: {
  prompt: string;
  model: string;
  imageSize?: string;
  aspectRatio?: string;
  imageUrls: string[];
  nodeId?: string;
  beforeSubmit?: () => void | Promise<void>;
}, externalSignal?: AbortSignal): Promise<{ url: string; width: number; height: number; taskReceipt?: MediaTaskReceipt }> {
  const native = useAppStore.getState().projectExecutionContext?.modelGeneration === 1 || isNativeVideoSubmissionGuard(opts.beforeSubmit) || isCharacterImageTaskContext(opts.beforeSubmit);
  const dims = mapImageDimensions(opts.imageSize || '2K', opts.aspectRatio || '1:1');
  const modelVersion = modelVersionOf(opts.model);
  const kind = opts.imageUrls.length > 0 ? 'image2image' : 'text2image';
  const nodeSignal = opts.nodeId ? registerNodePolling(opts.nodeId, externalSignal) : undefined;
  const signal = nodeSignal ?? externalSignal;
  try {
    const imageModel = getDreaminaImageModel(opts.model);
    if (!imageModel) throw new Error(`即梦不支持图片模型版本“${modelVersion}”`);
    if (opts.imageUrls.length > 0 && !imageModel.supportsImageReference) {
      throw new Error(`${imageModel.label} 仅支持文生图，请移除参考图片或改用 4.0 及以上模型`);
    }
    const params: Record<string, unknown> = {
      kind,
      prompt: opts.prompt,
      ratio: mapRatio(opts.aspectRatio),
      resolutionType: mapResolution(opts.imageSize, modelVersion),
    };
    // image2image 不支持 1k；model_version 为版本号时透传
    if (modelVersion && /^\d/.test(modelVersion)) params.modelVersion = modelVersion;
    if (kind === 'image2image') params.images = opts.imageUrls;
    if (native) return await runNativeDreamina(params, { nodeId: opts.nodeId, model: opts.model, category: 'image', beforeSubmit: opts.beforeSubmit }, signal);

    const result = await runLegacyDreamina(params, 'ai-image', opts, signal);
    return { ...result, width: dims.width, height: dims.height };
  } finally {
    if (opts.nodeId) cleanupNodePolling(opts.nodeId, nodeSignal);
  }
}

export interface BuildDreaminaVideoParamsOptions {
  prompt: string;
  model: string;
  references: readonly MediaReference[];
  ratio?: string;
  duration?: number;
  resolution?: string;
}

export function buildDreaminaVideoParams(
  opts: BuildDreaminaVideoParamsOptions,
): Record<string, unknown> {
  const capability = getDreaminaVideoCapability(opts.model);
  if (!capability) {
    throw new Error(`即梦不支持视频模型版本“${modelVersionOf(opts.model)}”`);
  }

  const images = opts.references.filter((item) => item.kind === 'image');
  const videos = opts.references.filter((item) => item.kind === 'video');
  const audios = opts.references.filter((item) => item.kind === 'audio');
  const totalReferences = images.length + videos.length + audios.length;
  if (images.length > capability.maxImageReferences
    || videos.length > capability.maxVideoReferences
    || audios.length > capability.maxAudioReferences
    || totalReferences > capability.maxTotalReferences) {
    throw new Error(
      `${capability.label} 参考素材超限：最多 ${capability.maxImageReferences} 张图片、`
      + `${capability.maxVideoReferences} 个视频、${capability.maxAudioReferences} 个音频，`
      + `总计 ${capability.maxTotalReferences} 个`,
    );
  }
  if (images.length === 0 && videos.length === 0 && audios.length > 0 && !capability.allowsAudioOnly) {
    throw new Error(`${capability.label} 使用参考音频时至少需要一张参考图或一个参考视频`);
  }

  const resolution = capability.resolutions.includes(opts.resolution ?? '')
    ? opts.resolution!
    : capability.defaultResolution;
  const ratio = capability.ratios.includes(opts.ratio ?? '')
    ? opts.ratio!
    : capability.defaultRatio;
  const duration = Math.min(
    capability.maxDuration,
    Math.max(capability.minDuration, Math.floor(opts.duration ?? capability.defaultDuration)),
  );
  const base: Record<string, unknown> = {
    prompt: opts.prompt,
    modelVersion: capability.version,
    duration,
    videoResolution: resolution,
  };

  const firstFrame = images.find((item) => item.role === 'first_frame');
  const lastFrame = images.find((item) => item.role === 'last_frame');
  const isFramePair = images.length === 2
    && videos.length === 0
    && audios.length === 0
    && firstFrame
    && lastFrame;
  if (isFramePair) {
    return { ...base, kind: 'frames2video', first: firstFrame.url, last: lastFrame.url };
  }
  if (firstFrame && images.length === 1 && videos.length === 0 && audios.length === 0) {
    return { ...base, kind: 'image2video', image: firstFrame.url };
  }
  if (firstFrame || lastFrame) {
    throw new Error('即梦首尾帧模式需要单独的首帧或一组首尾帧，不能仅提供尾帧或混用其他参考素材；请调整参考角色');
  }
  if (videos.length > 0 || audios.length > 0 || images.length > 0) {
    return {
      ...base,
      kind: 'multimodal2video',
      ratio,
      images: images.map((item) => item.url),
      videos: videos.map((item) => item.url),
      audios: audios.map((item) => item.url),
    };
  }
  return { ...base, kind: 'text2video', ratio };
}

/** 即梦视频生成：按素材自动选择文生、图生、首尾帧或全模态命令。 */
export async function generateDreaminaVideo(opts: {
  prompt: string;
  model: string;
  references: readonly MediaReference[];
  nodeId?: string;
  ratio?: string;
  duration?: number;
  resolution?: string;
  beforeSubmit?: () => void | Promise<void>;
}, externalSignal?: AbortSignal): Promise<{ url: string; taskReceipt?: MediaTaskReceipt }> {
  const native = useAppStore.getState().projectExecutionContext?.modelGeneration === 1 || isNativeVideoSubmissionGuard(opts.beforeSubmit);
  const nodeSignal = opts.nodeId ? registerNodePolling(opts.nodeId, externalSignal) : undefined;
  const signal = nodeSignal ?? externalSignal;
  try {
    const params = buildDreaminaVideoParams(opts);
    if (native) return await runNativeDreamina(params, { nodeId: opts.nodeId, model: opts.model, category: 'video', beforeSubmit: opts.beforeSubmit }, signal);
    return await runLegacyDreamina(params, 'ai-video', opts, signal);
  } finally {
    if (opts.nodeId) cleanupNodePolling(opts.nodeId, nodeSignal);
  }
}
