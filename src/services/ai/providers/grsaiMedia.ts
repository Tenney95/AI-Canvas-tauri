/** GRSAI 视频复用声明式提交、轮询与恢复；生成提交不重试。 */
import { GRSAI_BASE_URL } from '../../../constants/api';
import { useAppStore } from '../../../store/useAppStore';
import { createMediaDataUrlBudget } from '../../fs/mediaDataUrlRead';
import { captureLegacyCanvasContext } from '../../projectExecutionContext';
import { assertNativeBuiltinVideoPrepared, assertNativeVideoSubmissionInput, isNativeVideoSubmissionGuard, prepareNativeBuiltinVideoTask, retainNativeVideoSubmissionFailure, type NativeMediaSubmissionPreparation } from '../nativeMedia/nativeVideoSubmission';
import { recordNativeMediaSubmission, type NativeMediaTaskRecord } from '../../indexedDb/nativeMediaTaskRepository';
import { captureVideoTaskGeneration, cleanupNodePolling, pauseMediaTask, registerNodePolling, removeFailedMediaTask, savePendingTask, updatePendingTask } from '../../pollManager';
import { PollTaskFailedError } from '../../pollTask';
import { getHttpResponseError } from '../httpUtils';
import type { MediaReferenceKind, MediaTaskReceipt, VideoGenerationReferenceInput, VideoModelCapability } from '../../../types/aiTypes';
import { resolveMediaReferenceUrl } from '../../uploadService';
import { getMediaReferenceUrl, getMediaReferenceUrls } from '../connectedReferenceMedia';
import { getGrsaiVideoCapability, getGrsaiVideoProtocol, GRSAI_H3_PROTOCOL } from '../grsaiModels';
import { extractModelName } from '../helpers';
import { resolveImageUrlArray } from '../imageUtils';
import { pollResolvedModelProtocol, submitModelProtocol } from '../modelProtocol';
import type { MediaProviderAdapter } from '../mediaProviderRegistry';
import { continueNativeMediaTask, createNativeMediaPendingError } from '../nativeMedia/nativeMediaTaskContinuation';
import { isSafeNativeProtocolTaskId } from '../nativeMedia/nativeProtocolContext';
import { mapSequentially } from '../referenceMediaPreparation';
import { assertVideoInputConstraints } from '../videoInputValidation';

export function assertGrsaiVideoQueryIdentity(payload: unknown, taskId: string): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !('id' in payload) || payload.id !== taskId) {
    throw new Error('GRSAI 查询响应未确认原任务 ID，任务已保留，请继续查询原任务');
  }
}

function splitVideoReferences(input: VideoGenerationReferenceInput, capability: VideoModelCapability, model: string) {
  const references = input.references ?? [];
  const firstFrames = references.filter((reference) => reference.role === 'first_frame');
  const lastFrames = references.filter((reference) => reference.role === 'last_frame');
  const frames = [...firstFrames, ...lastFrames];
  if (frames.some((reference) => reference.kind !== 'image')) throw new Error(`GRSAI ${model} 首尾帧只能使用图片`);
  if (firstFrames.length > 1 || lastFrames.length > 1) throw new Error(`GRSAI ${model} 的首帧和尾帧各只支持一张图片`);

  const imageUrls = references.some((reference) => reference.kind === 'image')
    ? getMediaReferenceUrls(references.filter((reference) => !frames.includes(reference)), 'image') : input.imageUrls;
  const videoUrls = getMediaReferenceUrls(references, 'video');
  const audioUrls = getMediaReferenceUrls(references, 'audio');
  const ordinary = { imageUrls, videoUrls: videoUrls.length ? videoUrls : input.videoUrls, audioUrls: audioUrls.length ? audioUrls : input.audioUrls };
  if (frames.length && (ordinary.imageUrls.length || ordinary.audioUrls.length)) {
    throw new Error(`GRSAI ${model} 的首尾帧与普通参考图、参考音频互斥`);
  }
  const limits = [
    [ordinary.imageUrls.length, capability.maxImageReferences, '参考图'],
    [ordinary.videoUrls.length, capability.maxVideoReferences, '参考视频'],
    [ordinary.audioUrls.length, capability.maxAudioReferences, '参考音频'],
  ] as const;
  for (const [count, max, label] of limits) {
    if (max !== undefined && count > max) throw new Error(`GRSAI ${model} 最多支持 ${max} 个${label}`);
  }
  const firstFrame = firstFrames.at(0);
  const lastFrame = lastFrames.at(0);
  return {
    ...ordinary,
    firstImage: firstFrame ? getMediaReferenceUrl(firstFrame) : undefined,
    lastImage: lastFrame ? getMediaReferenceUrl(lastFrame) : undefined,
  };
}

async function prepareVideoReferences(
  input: VideoGenerationReferenceInput,
  references: ReturnType<typeof splitVideoReferences>,
  capability: VideoModelCapability,
  model: string,
  signal?: AbortSignal,
) {
  await assertVideoInputConstraints({ ...input, ...references }, capability, model, { signal });
  const dataUrlBudget = createMediaDataUrlBudget('本次 GRSAI 视频参考媒体');
  const resolve = (url: string, kind: MediaReferenceKind) => resolveMediaReferenceUrl(url, {
    provider: 'grsai', kind, mode: 'dataUrl', signal, dataUrlBudget,
  });
  const imageUrls = await mapSequentially(references.imageUrls, (url) => resolve(url, 'image'), signal);
  const audioUrls = await mapSequentially(references.audioUrls, (url) => resolve(url, 'audio'), signal);
  const videoUrls = await mapSequentially(references.videoUrls, async (source) => {
    const url = await resolve(source, 'video');
    if (/^data:/i.test(url) && !/^data:video\/mp4[;,]/i.test(url)) {
      throw new Error(`GRSAI ${model} 只支持 MP4 参考视频`);
    }
    return { url };
  }, signal);
  return {
    imageUrls: imageUrls.length ? imageUrls : undefined,
    audioUrls: audioUrls.length ? audioUrls : undefined,
    videoUrls: videoUrls.length ? videoUrls : undefined,
    firstImage: references.firstImage ? await resolve(references.firstImage, 'image') : undefined,
    lastImage: references.lastImage ? await resolve(references.lastImage, 'image') : undefined,
  };
}

async function prepareH3References(input: VideoGenerationReferenceInput, signal?: AbortSignal) {
  const imageReferences = input.references?.filter((ref) => ref.kind === 'image');
  const audioReferences = input.references?.filter((ref) => ref.kind === 'audio');
  const images = imageReferences?.length ? imageReferences.map(getMediaReferenceUrl) : input.imageUrls;
  const audios = audioReferences?.length ? audioReferences.map(getMediaReferenceUrl) : input.audioUrls;
  const imageUrls = await resolveImageUrlArray(images, 'grsai', signal);
  const audioUrls: string[] = [];
  for (const url of audios) audioUrls.push(await resolveMediaReferenceUrl(url, { provider: 'grsai', kind: 'audio', signal }));
  return { imageUrls, audioUrls };
}

export const grsaiMediaProviderAdapter: MediaProviderAdapter = {
  providerId: 'grsai', capabilities: ['video'],
  async generateVideo({ params, resolveReferenceInput, signal: externalSignal, beforeSubmit }) {
    const provider = useAppStore.getState().config.providers.grsai;
    if (!provider?.apiKey) throw new Error('请先配置 GRSAI 的 API Key');
    const baseUrl = provider.baseUrl?.trim() || GRSAI_BASE_URL;
    const model = extractModelName(params.model, params.provider);
    const capability = getGrsaiVideoCapability(model, params.seedanceResolution);
    const protocol = getGrsaiVideoProtocol(model);
    if (!capability || !protocol) throw new Error(`GRSAI 未适配视频模型 ${model}`);
    const isH3 = protocol === GRSAI_H3_PROTOCOL;
    const modelLabel = isH3 ? 'GRSAI H3' : `GRSAI ${model}`;
    const input = await resolveReferenceInput();
    if (!input.prompt.trim()) throw new Error('提示词不能为空');
    if (isH3) {
      if (input.videoUrls.length || input.operation === 'video-to-video') throw new Error('GRSAI H3 不支持参考视频');
      if (input.references?.some((ref) => ref.role === 'first_frame' || ref.role === 'last_frame')) {
        throw new Error('GRSAI H3 不支持专用首尾帧，请将图片设为普通参考图');
      }
      if (input.imageUrls.length > 9 || input.audioUrls.length > 3) throw new Error('GRSAI H3 最多支持 9 张参考图和 3 段参考音频');
    }
    const references = isH3 ? undefined : splitVideoReferences(input, capability, model);
    const resolution = params.seedanceResolution?.toLowerCase() ?? capability.defaultResolution!;
    if (!capability.resolutions!.includes(resolution)) throw new Error(`${modelLabel} 分辨率仅支持 ${capability.resolutions!.join(' / ')}`);
    const ratio = params.seedanceRatio ?? capability.defaultRatio!;
    if (!capability.ratios!.includes(ratio)) throw new Error(`${modelLabel} 比例仅支持 ${capability.ratios!.join(' / ')}`);
    const duration = params.seedanceDuration ?? capability.defaultDuration!;
    if (!Number.isInteger(duration) || duration < capability.minDuration! || duration > capability.maxDuration!) {
      throw new Error(`${modelLabel} ${resolution} 时长仅支持 ${capability.minDuration}–${capability.maxDuration} 秒`);
    }
    const nodeSignal = params.nodeId ? registerNodePolling(params.nodeId, externalSignal) : undefined;
    const projectId = useAppStore.getState().currentProjectId;
    const videoGeneration = captureVideoTaskGeneration(params.nodeId);
    let receipt: MediaTaskReceipt | undefined;
    let requestSent = false;
    let rejected = false;
    let nativeTask: NativeMediaTaskRecord | undefined;
    let nativePreparation: NativeMediaSubmissionPreparation | undefined;
    let nativeRemoteId: string | undefined;
    const nativeContext = captureLegacyCanvasContext(useAppStore.getState());
    const signal = nodeSignal ?? externalSignal;
    try {
      signal?.throwIfAborted();
      if (useAppStore.getState().projectExecutionContext !== undefined && !nativeContext) throw new Error('当前画布尚未就绪，未提交视频任务');
      if (nativeContext?.modelGeneration === 1 || isNativeVideoSubmissionGuard(beforeSubmit)) {
        await beforeSubmit?.();
        if (nativeContext?.modelGeneration !== 1) throw new Error('原生视频画布已切换，未提交请求');
        if (!isNativeVideoSubmissionGuard(beforeSubmit) || !params.nodeId) throw new Error('请从原画布视频节点发起任务，无法验证输入时不提交');
      }
      const mediaVariables = references ? await prepareVideoReferences(input, references, capability, model, signal)
        : await prepareH3References(input, signal);
      const variables = { model, prompt: input.prompt, resolution, duration,
        aspectRatio: isH3 ? ratio === '9:16' ? 'portrait' : 'landscape' : ratio, ...mediaVariables };
      if (nativeContext?.modelGeneration === 1 || isNativeVideoSubmissionGuard(beforeSubmit)) {
        await beforeSubmit?.();
        if (nativeContext?.modelGeneration !== 1) throw new Error('原生视频画布已切换，未提交请求');
        nativePreparation = await useAppStore.getState().beginNativeMediaSubmissionPreparation(nativeContext);
        signal?.throwIfAborted();
        nativeTask = await prepareNativeBuiltinVideoTask(nativeContext, params.nodeId!, nativePreparation, {
          providerConfigId: 'grsai', providerBase: baseUrl, modelId: model, requestMaterial: variables,
        });
      }
      signal?.throwIfAborted();
      if (beforeSubmit) await beforeSubmit();
      signal?.throwIfAborted();
      if (!nativeTask && params.nodeId && projectId) receipt = savePendingTask({ nodeId: params.nodeId, projectId, nodeType: 'ai-video',
        provider: 'grsai', providerConfigId: 'grsai', taskId: '', taskType: 'custom-protocol', videoGeneration, submitted: false });
      if (nativeTask) {
        const context = await assertNativeBuiltinVideoPrepared(nativeTask, nativeContext, nativePreparation);
        await beforeSubmit?.();
        await assertNativeVideoSubmissionInput(nativeTask, context);
        signal?.throwIfAborted();
      }
      nativePreparation?.assertCurrent(); requestSent = true; nativePreparation?.release();
      const submitted = await submitModelProtocol({ apiKey: provider.apiKey, baseUrl, protocol, signal, sensitive: !isH3,
        variables,
        validateResponse: (payload) => {
          const result = payload as { status?: string; error?: string } | null;
          if (result?.status === 'failed' || result?.status === 'violation') {
            rejected = true;
            throw new Error(result.error || `${modelLabel} 提交失败`);
          }
        },
      });
      if (!submitted.taskId || !submitted.poll) throw new Error(`${modelLabel} 未返回任务 ID`);
      if (nativeTask) {
        if (!isSafeNativeProtocolTaskId(submitted.taskId, [provider.apiKey])) throw new Error('原视频任务身份包含不安全字段，原提交已保留供核对');
        nativeRemoteId = submitted.taskId;
        await recordNativeMediaSubmission(nativeTask.operationId, nativeTask.lease, { taskId: nativeRemoteId });
        return await continueNativeMediaTask(nativeTask, signal);
      }
      if (params.nodeId) receipt = updatePendingTask(params.nodeId, { taskId: submitted.taskId,
        protocolPoll: submitted.poll, submitted: true }, receipt?.taskId, receipt?.attemptId) ?? receipt;
      const result = await pollResolvedModelProtocol(submitted.poll, provider.apiKey, signal, baseUrl,
        (payload) => assertGrsaiVideoQueryIdentity(payload, submitted.taskId!));
      const url = result.urls?.[0];
      if (!url) throw new Error(`${modelLabel} 完成但没有返回视频`);
      if (receipt) receipt = updatePendingTask(receipt.nodeId, { mediaRecoveryState: 'delivery_pending' }, receipt.taskId, receipt.attemptId) ?? receipt;
      return { url, ...(receipt ? { taskReceipt: receipt } : {}) };
    } catch (error) {
      if (error instanceof Error && ['NativeMediaTaskPending', 'NativeMediaTaskDelivered', 'NativeMediaTaskFailed'].includes(error.name)) throw error;
      const certainHttpRejection = !receipt?.taskId && getHttpResponseError(error)?.definitiveFailure === true;
      if (nativeTask) {
        await retainNativeVideoSubmissionFailure(nativeTask, nativeRemoteId, !requestSent || rejected || certainHttpRejection);
        if (requestSent && !rejected && !certainHttpRejection) throw createNativeMediaPendingError(nativeTask, error);
      }
      if (receipt) {
        if (rejected || !requestSent || certainHttpRejection || error instanceof PollTaskFailedError) {
          removeFailedMediaTask(receipt);
        } else {
          const paused = pauseMediaTask(receipt, error, receipt.taskId ? undefined : 'submit_unknown');
          if (paused) throw paused;
        }
      }
      throw error;
    } finally {
      nativePreparation?.release();
      if (params.nodeId) cleanupNodePolling(params.nodeId, nodeSignal);
    }
  },
};
