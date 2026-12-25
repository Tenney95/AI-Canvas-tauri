/** 旧项目同步提交。提交资格、未知受理与原结果续存只按同一尝试推进。 */
import { useAppStore } from '../../store/useAppStore';
import type { BatchImageResult, ImageGenerationResult, MediaDownloadAccess, MediaTaskReceipt } from '../../types/aiTypes';
import { getHttpResponseError } from './httpUtils';
import { pauseMediaTask, removeFailedMediaTask, savePendingTask, updatePendingTask } from '../pollManager';
import type { PendingTask } from './polling/pendingTaskLedger';
import { sanitizeMediaResultUrls } from './mediaDownloadAccess';
import { releaseStagedMedia, stageInlineMedia } from './mediaDeliveryStaging';
import { sameMediaReceipt } from './mediaTaskReceipt';

/** 迟到的提交或查询回包不得在原回执丢失时降级成无主结果。 */
export function advanceMediaReceipt(receipt: MediaTaskReceipt, patch: Partial<PendingTask>): MediaTaskReceipt {
  const next = updatePendingTask(receipt.nodeId, patch, receipt.taskId, receipt.attemptId, receipt.projectId);
  if (!next || !sameMediaReceipt(next, { ...receipt, taskId: patch.taskId ?? receipt.taskId })) {
    throw new Error('原生成回执已变化，已停止交付');
  }
  return next;
}

type ReturnedMedia = { urls: string[]; audio?: { bytes: Uint8Array; mime: string } };

export async function retainLegacyMediaResults(
  receipt: MediaTaskReceipt, returned: ReturnedMedia, mediaDownloadAccess: MediaDownloadAccess,
  output: Pick<PendingTask, 'expectedImageOutputs' | 'imageOutputCountRange'> = {},
): Promise<MediaTaskReceipt> {
  const secret = useAppStore.getState().config.providers[mediaDownloadAccess.providerConfigId]?.apiKey;
  const resultUrls = sanitizeMediaResultUrls(returned.urls, secret);
  const staged = !resultUrls && await stageInlineMedia(receipt, returned.urls, secret, returned.audio).catch(() => false);
  // 不向 localStorage 写不可信 URL、凭据或二进制。无法暂存时仍先尝试本次交付。
  try {
    return advanceMediaReceipt(receipt, { taskType: 'custom-protocol', taskId: receipt.taskId || `result-${crypto.randomUUID()}`,
      submitted: true, mediaSubmissionUncertain: false, resultUrls,
      stagedMediaResults: staged ? true : undefined, stagedMediaCount: staged ? returned.urls.length : undefined,
      mediaDownloadAccess, mediaRecoveryState: 'delivery_pending', ...output });
  } catch (error) {
    if (staged) releaseStagedMedia(receipt);
    throw error;
  }
}

export async function runLegacyMediaSubmission<T>(options: {
  projectId?: string | null;
  nodeId?: string;
  nodeType: 'ai-image' | 'ai-audio' | 'ai-video';
  mediaDownloadAccess?: MediaDownloadAccess;
  batchCount?: number;
  beforeSubmit?: () => void | Promise<void>;
  signal?: AbortSignal;
  execute: (beforePost: () => Promise<void>) => Promise<T>;
  output: (result: T) => ReturnedMedia;
}): Promise<{ result: T; taskReceipt?: MediaTaskReceipt }> {
  const { projectId, nodeId, nodeType, batchCount, mediaDownloadAccess, signal } = options;
  let receipt: MediaTaskReceipt | undefined;
  let entered = false;
  try {
    const result = await options.execute(async () => {
      if (entered) throw new Error('本次生成已经提交，已阻止重复请求');
      entered = true;
      signal?.throwIfAborted();
      await options.beforeSubmit?.();
      signal?.throwIfAborted();
      if (!projectId || !nodeId || !mediaDownloadAccess) return;
      if (useAppStore.getState().currentProjectId !== projectId) throw new Error('原项目已切换，未提交请求');
      receipt = savePendingTask({ nodeId, projectId, nodeType, provider: 'general',
        providerConfigId: mediaDownloadAccess.providerConfigId, mediaDownloadAccess,
        taskType: 'custom-protocol', taskId: '', submitted: false, batchCount });
    });
    if (!receipt || !mediaDownloadAccess) return { result };
    const returned = options.output(result);
    if (!returned.urls.length) throw new Error('未返回可用的生成结果');
    const taskReceipt = await retainLegacyMediaResults(receipt, returned, mediaDownloadAccess);
    return { result, taskReceipt };
  } catch (error) {
    if (receipt) {
      if (getHttpResponseError(error)?.definitiveFailure === true) removeFailedMediaTask(receipt);
      else throw pauseMediaTask(receipt, error, 'submit_unknown') ?? error;
    }
    throw error;
  }
}

/** 仅适用于合同明确要求逐张提交的接口。按作业保存进度，不把已知结果当作整个批次的回执。 */
export async function runLegacyImageJobs(
  projectId: string, nodeId: string, count: number, access: MediaDownloadAccess,
  generate: (beforePost: () => Promise<void>) => Promise<ImageGenerationResult>,
  signal?: AbortSignal, beforeSubmit?: () => void | Promise<void>,
): Promise<BatchImageResult> {
  let receipt: MediaTaskReceipt | undefined;
  const results: ImageGenerationResult[] = [];
  for (let index = 0; index < count; index++) {
    let submitted = false;
    try {
      signal?.throwIfAborted();
      const item = await generate(async () => {
        if (submitted) throw new Error('当前图片作业已经提交');
        signal?.throwIfAborted();
        await beforeSubmit?.();
        signal?.throwIfAborted();
        if (useAppStore.getState().currentProjectId !== projectId) throw new Error('原项目已切换，未提交请求');
        const pending = receipt ? updatePendingTask(nodeId, { mediaSubmissionUncertain: true }, receipt.taskId, receipt.attemptId, receipt.projectId)
          : savePendingTask({ nodeId, projectId, nodeType: 'ai-image', provider: 'general', providerConfigId: access.providerConfigId,
            taskType: 'custom-protocol', batchCount: count, taskId: '', mediaDownloadAccess: access, submitted: false });
        if (!pending) throw new Error('原任务已变化，已停止批量生成');
        receipt = pending;
        submitted = true;
      });
      if (!receipt || !submitted || !item.url) throw new Error('图片作业未取得有效回执');
      results.push({ ...item, mediaDownloadAccess: access });
      receipt = await retainLegacyMediaResults(receipt, { urls: results.map((result) => result.url) }, access);
    } catch (error) {
      if (!receipt) throw error;
      if (submitted && getHttpResponseError(error)?.definitiveFailure !== true) {
        if (receipt.taskId) updatePendingTask(nodeId, { mediaSubmissionUncertain: true }, receipt.taskId, receipt.attemptId, receipt.projectId);
        throw pauseMediaTask(receipt, error, 'submit_unknown') ?? error;
      }
      if (!results.length) { removeFailedMediaTask(receipt); throw error; }
      updatePendingTask(nodeId, { mediaSubmissionUncertain: false }, receipt.taskId, receipt.attemptId, receipt.projectId);
      if (signal?.aborted) throw pauseMediaTask(receipt, error, 'delivery_pending') ?? error;
      break;
    }
  }
  return { requestedCount: count, results: results.map((item) => ({ ...item, taskReceipt: receipt })),
    taskReceipt: receipt, mediaDownloadAccess: access, failedCount: count - results.length, allTasksSettled: true };
}
