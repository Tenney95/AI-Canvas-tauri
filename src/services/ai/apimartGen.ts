/**
 * ai/apimartGen — APIMart 图片/视频生成 + 通用异步任务执行器
 */
import { useAppStore } from '../../store/useAppStore';
import { isCharacterImageTaskContext } from '../characterImageTaskContext';
import { captureLegacyCanvasContext } from '../projectExecutionContext';
import { recordNativeMediaSubmission, type NativeMediaTaskRecord } from '../indexedDb/nativeMediaTaskRepository';
import { assertNativeBuiltinVideoPrepared, assertNativeVideoSubmissionInput, isNativeVideoSubmissionGuard, prepareNativeBuiltinVideoTask, retainNativeVideoSubmissionFailure, type NativeMediaSubmissionPreparation } from './nativeMedia/nativeVideoSubmission';
import { PollTaskFailedError } from '../pollTask';
import { advanceMediaReceipt, retainLegacyMediaResults } from './legacyMediaSubmission';
import { savePendingTask, updatePendingTask, removeFailedMediaTask, registerNodePolling, cleanupNodePolling, pauseMediaTask, VIDEO_POLL_MAX_DURATION_MS } from '../pollManager';
import { parseGeneralImageResponses, parseMultiPathResponse } from './helpers';
import type { BatchImageResult, MediaDownloadAccess, MediaTaskReceipt } from '../../types/aiTypes';
import {
  buildApimartSeedanceRequest,
  type ApimartSeedanceRequestParams,
} from './apimartVideoModels';
import { buildImageCapabilityRequest, getImageCapability } from './mediaModelCapabilities';
import { corsSafeFetch } from './httpTransport';
import { mapImageParameters } from './imageParameterMappings';
import { runBatchTasks } from './batchUtils';
import { resolveConfiguredImageBackground } from './modelCapabilityValidation';
import { redactModelProtocolError, redactModelProtocolErrorText, throwIfDefinitiveModelResponseFailure } from './modelProtocolHttp';
import { classifyHttpResponseFailure, getHttpResponseError, HttpResponseError } from './httpUtils';
import { createMediaDownloadAccess } from './mediaDownloadAccess';
import { continueNativeMediaTask, createNativeMediaPendingError } from './nativeMedia/nativeMediaTaskContinuation';
import { isSafeNativeProtocolTaskId } from './nativeMedia/nativeProtocolContext';
import { imageResultPositions, mediaSubmissionIds } from './mediaTaskReceipt';
import { queryApimartImageResult } from './apimartImageResult';
import { queryApimartVideoResult } from './apimartVideoResult';
import { queryCompatibleMediaTask, readAsyncMediaResultUrls } from './asyncMediaResult';

export { fetchApimartTask, type ApimartTaskResult } from './apimartImageResult';

function discardFailedTask(receipt: MediaTaskReceipt | undefined): void {
  if (!receipt) return;
  removeFailedMediaTask(receipt);
}

/** 保留提交错误分类；脱敏必须早于已有的正文截断。 */
async function throwSubmitResponseError(response: Response, label: string, apiKey: string): Promise<never> {
  const body = await response.text().catch(() => '');
  let payload: unknown;
  try { payload = JSON.parse(body); } catch { /* 非 JSON 错误仍保留 HTTP 分类。 */ }
  throw new HttpResponseError(response.status,
    `${label} (${response.status}): ${redactModelProtocolErrorText(body, apiKey).slice(0, 200)}`,
    classifyHttpResponseFailure(response.status, payload));
}

/** APIMart 的业务拒绝只在没有可用任务 ID 时判定；网关/服务端错误仍可能已受理。 */
function throwApimartSubmissionFailure(payload: unknown, apiKey: string, label: string): void {
  const record = payload && typeof payload === 'object' && !Array.isArray(payload)
    ? payload as Record<string, unknown> : undefined;
  if (typeof record?.code === 'number' && Number.isInteger(record.code)
    && record.code >= 400 && record.code < 500 && record.code !== 408) {
    const detail = typeof record.message === 'string' ? record.message : typeof record.msg === 'string' ? record.msg : '';
    throw new HttpResponseError(200,
      redactModelProtocolErrorText(detail.trim() || `${label}（业务码 ${record.code}）`, apiKey), true);
  }
  throwIfDefinitiveModelResponseFailure(payload, 200, undefined, apiKey);
}
/**
 * 通用异步任务执行器 — 提交 + 轮询，兼容支持 task_id 模式的 OpenAI 兼容接口
 */
export async function executeGeneralAsyncTask(
  apiKey: string,
  baseUrl: string,
  modelName: string,
  prompt: string,
  resultField: 'videos' | 'audios' | 'images',
  providerConfigId: string,
  nodeId?: string,
  externalSignal?: AbortSignal,
  requestBody?: Record<string, unknown>,
  beforeSubmit?: () => void | Promise<void>,
  modelRef?: string,
): Promise<{ url: string; taskReceipt?: MediaTaskReceipt; mediaDownloadAccess: MediaDownloadAccess }> {
  if (useAppStore.getState().projectExecutionContext?.modelGeneration === 1 || isNativeVideoSubmissionGuard(beforeSubmit) || isCharacterImageTaskContext(beforeSubmit)) {
    const { executeNativeGeneralAsyncTask } = await import('./nativeMedia/nativeGeneralAsyncTask');
    return executeNativeGeneralAsyncTask({ apiKey, baseUrl, modelName, prompt, resultField, providerConfigId, nodeId,
      signal: externalSignal, requestBody, beforeSubmit, modelRef });
  }
  const mediaDownloadAccess = createMediaDownloadAccess(providerConfigId, baseUrl, { type: 'bearer' });
  let receipt: MediaTaskReceipt | undefined;
  let requestSent = false;
  const nodeSignal = nodeId ? registerNodePolling(nodeId, externalSignal) : undefined;
  const signal = nodeSignal ?? externalSignal;
  try {
    // 预存待续任务（在 fetch 之前），确保关窗重启后能恢复
    if (nodeId) {
      const projectId = useAppStore.getState().currentProjectId;
      if (projectId) {
        receipt = savePendingTask({
          nodeId,
          projectId,
          nodeType: resultField === 'videos' ? 'ai-video' : resultField === 'audios' ? 'ai-audio' : 'ai-image',
          provider: 'general',
          providerConfigId,
          mediaDownloadAccess,
          taskId: '',
          taskType: 'general',
          submitted: false,
        });
      }
    }

    const resource = resultField === 'audios' ? 'audio' : resultField;
    const apiUrl = `${baseUrl.replace(/\/+$/, '')}/${resource}/generations`;
    signal?.throwIfAborted();
    if (beforeSubmit) await beforeSubmit();
    signal?.throwIfAborted();
    requestSent = true;
    const submitResp = await corsSafeFetch(apiUrl, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody ?? { model: modelName, prompt, n: 1 }),
      signal,
    });

    if (!submitResp.ok) {
      await throwSubmitResponseError(submitResp, '提交失败', apiKey);
    }

    const submitResult = await submitResp.json() as Record<string, unknown>;
    const [taskId] = mediaSubmissionIds(submitResult, apiKey);

    // 无 task_id 时尝试直接从响应中解析结果（同步完成，无需轮询）
    if (!taskId) {
      const url = resultField === 'audios'
        ? readAsyncMediaResultUrls(submitResult, resultField, true, true)[0]
        : parseMultiPathResponse(submitResult, resultField)
          ?? (resultField === 'images' ? parseGeneralImageResponses(submitResult)[0] : undefined);
      const direct = url ?? (submitResult.data as Array<{ url: string }> | undefined)?.[0]?.url;
      if (direct) {
        if (receipt) receipt = await retainLegacyMediaResults(receipt, { urls: [direct] }, mediaDownloadAccess);
        return { url: direct, mediaDownloadAccess, ...(receipt ? { taskReceipt: receipt } : {}) };
      }
      throwIfDefinitiveModelResponseFailure(submitResult, submitResp.status, undefined, apiKey);
      throw new Error('响应格式异常：未返回 task_id 或结果 URL');
    }

    // 回填 taskId，标记为已提交
    if (receipt) receipt = advanceMediaReceipt(receipt, { taskId, submitted: true });

    const [url] = await queryCompatibleMediaTask(apiKey, baseUrl, taskId, resultField, {
      maxDuration: VIDEO_POLL_MAX_DURATION_MS, signal, timeoutAsPause: resultField !== 'images', allowPartial: true,
      firstOnly: resultField === 'audios',
    });
    if (receipt) receipt = advanceMediaReceipt(receipt, { mediaRecoveryState: 'delivery_pending' });
    return { url, mediaDownloadAccess, ...(receipt ? { taskReceipt: receipt } : {}) };
  } catch (unsafeError) {
    const error = redactModelProtocolError(unsafeError, apiKey);
    const rejected = !receipt?.taskId && getHttpResponseError(error)?.definitiveFailure === true;
    if (rejected || !requestSent || error instanceof PollTaskFailedError) discardFailedTask(receipt);
    else if (receipt) {
      const paused = pauseMediaTask(receipt, error, receipt.taskId ? undefined : 'submit_unknown');
      if (paused) throw paused;
    }
    throw error;
  } finally {
    if (nodeId) cleanupNodePolling(nodeId, nodeSignal);
  }
}
export async function generateApimartImagesBatch(
  apiKey: string,
  baseUrl: string,
  model: string,
  prompt: string,
  imageSize: string,
  aspectRatio: string,
  dimensions: { width: number; height: number },
  imageUrls: string[] = [],
  count = 1,
  nodeId?: string,
  externalSignal?: AbortSignal,
  imageQuality?: string,
  imageBackground?: string,
  beforeSubmit?: () => void | Promise<void>,
): Promise<BatchImageResult> {
  // 能力表驱动：命中 APIMart 生图能力表时，按模型约束分辨率 / 批量数量 / 参考图，
  // 并复用能力表换算出的结果回填尺寸；未命中则回退通用提交逻辑（兼容旧模型）。
  const requestedBatchCount = Math.max(1, Math.floor(count));
  const capabilityModel = model.startsWith('apimart/') ? model : `apimart/${model}`;
  const capability = getImageCapability(capabilityModel);
  imageBackground = resolveConfiguredImageBackground(capability, imageBackground);
  const capabilityRequest = buildImageCapabilityRequest(capabilityModel, prompt, {
    resolution: imageSize,
    imageQuality,
    imageBackground,
    ratio: aspectRatio,
    count: requestedBatchCount,
    imageUrls,
  });
  const supportsNativeBatch = capability?.supportsBatch !== false;
  const requestedCount = capability && !supportsNativeBatch
    ? requestedBatchCount
    : (capabilityRequest?.requestedCount ?? requestedBatchCount);
  const effectiveDimensions = capabilityRequest?.dimensions ?? dimensions;
  const mediaDownloadAccess = createMediaDownloadAccess('apimart', baseUrl, { type: 'bearer' });
  let receipt: MediaTaskReceipt | undefined;
  let requestSent = false;
  let uncertainSubmission = false;
  let allTasksFailed = false;
  const nodeSignal = nodeId ? registerNodePolling(nodeId, externalSignal) : undefined;
  const signal = nodeSignal ?? externalSignal;
  // 原生批量模型一次提交 n 张；不支持 n 的模型拆成多次 n=1 提交。
  const nativeSubmitBody: Record<string, unknown> = capabilityRequest?.body ?? mapImageParameters(
    'apimart',
    model,
    {
      model,
      prompt,
      imageSize,
      imageQuality,
      imageBackground,
      aspectRatio,
      batchCount: requestedCount,
      referenceImageUrls: imageUrls,
    },
  );
  const submitBodies = supportsNativeBatch
    ? [nativeSubmitBody]
    : Array.from({ length: requestedCount }, () => ({ ...nativeSubmitBody, ...(capability?.omitNativeCount ? {} : { n: 1 }) }));
  try {
    if (isNativeVideoSubmissionGuard(beforeSubmit) || isCharacterImageTaskContext(beforeSubmit) || captureLegacyCanvasContext(useAppStore.getState())?.modelGeneration === 1) {
      const { submitNativeApimartImageBatch } = await import('./nativeMedia/nativeApimartImageSubmission');
      return await submitNativeApimartImageBatch({ baseUrl, model, requestedCount, nodeId, imageUrls, bodies: submitBodies,
        requestHeaders: capability?.requestHeaders, signal, beforeSubmit,
        submit: async (body, taskSignal, submissionId) => {
          const response = await corsSafeFetch(`${baseUrl}/images/generations`, { method: 'POST', signal: taskSignal,
            headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', ...capability?.requestHeaders,
              ...(capability?.supportsIdempotency ? { 'Idempotency-Key': submissionId } : {}) }, body: JSON.stringify(body) });
          if (!response.ok) await throwSubmitResponseError(response, 'APIMart 生成提交失败', apiKey);
          const payload = await response.json() as { task_id?: string; data?: Array<{ task_id?: string }> | { task_id?: string } };
          const ids = mediaSubmissionIds(payload, apiKey);
          if (!ids.length) { throwApimartSubmissionFailure(payload, apiKey, 'APIMart 生成提交失败'); throw new Error('APIMart 未返回原任务 ID'); }
          return ids;
        } });
    }
    // 预存待续任务（在 fetch 之前），确保关窗重启后能恢复
    if (nodeId) {
      const projectId = useAppStore.getState().currentProjectId;
      if (projectId) {
        receipt = savePendingTask({
          nodeId,
          projectId,
          nodeType: 'ai-image',
          provider: 'apimart',
          providerConfigId: 'apimart',
          mediaDownloadAccess,
          taskId: '',
          taskType: 'apimart',
          batchCount: requestedCount,
          submitted: false,
        });
      }
    }

    const taskIdsBySubmission: string[][] = [];
    // 已知 ID 与仍在途的子请求必须同时保留。乱序回包按提交序号归位，不能提前把整批标为已知。
    let outstanding = 0;
    let stopped = false;
    const submissionOrder = () => {
      const positions = new Map<string, number>();
      const separate = submitBodies.length > 1 && taskIdsBySubmission.every((ids) => !ids || ids.length === 1);
      taskIdsBySubmission.forEach((ids, index) => {
        for (const id of ids) if (!positions.has(id)) positions.set(id, separate ? index : positions.size);
      });
      return positions;
    };
    const recordSubmission = () => {
      if (!receipt) return;
      const positions = submissionOrder();
      const ids = [...positions.keys()];
      const indexes = [...positions.values()];
      const current = updatePendingTask(receipt.nodeId, {
        ...(ids.length ? { taskId: ids[0], taskIds: ids, submitted: true } : {}),
        ...(submitBodies.length > 1 ? { imageTaskIndexes: indexes.some((index, i) => index !== i) ? indexes : undefined } : {}),
        ...(submitBodies.length > 1 ? { mediaSubmissionUncertain: outstanding > 0 || uncertainSubmission } : {}),
      }, receipt.taskId, receipt.attemptId, receipt.projectId);
      if (!current) throw new Error('原批次已变化，已停止提交');
      receipt = current;
    };
    let firstError: unknown;
    const submitted = await runBatchTasks(submitBodies.length, 3, async (index) => {
      let sent = false;
      try {
        if (stopped) throw firstError;
        signal?.throwIfAborted();
        if (beforeSubmit) await beforeSubmit();
        signal?.throwIfAborted();
        if (stopped) throw firstError;
        if (receipt && useAppStore.getState().currentProjectId !== receipt.projectId) throw new Error('原项目已切换，未提交请求');
        outstanding++;
        if (submitBodies.length > 1) recordSubmission();
        sent = requestSent = true;
        const submitResp = await corsSafeFetch(`${baseUrl}/images/generations`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            ...capability?.requestHeaders,
            ...(capability?.supportsIdempotency ? { 'Idempotency-Key': crypto.randomUUID() } : {}),
          },
          body: JSON.stringify(submitBodies[index]),
          signal,
        });
        if (!submitResp.ok) {
          await throwSubmitResponseError(submitResp, 'APIMart 生成提交失败', apiKey);
        }
        const submitResult = await submitResp.json() as {
          task_id?: string;
          data?: Array<{ task_id?: string }> | { task_id?: string };
        };
        const taskIds = mediaSubmissionIds(submitResult, apiKey);
        if (taskIds.length === 0) {
          throwApimartSubmissionFailure(submitResult, apiKey, 'APIMart 生成提交失败');
          throw new Error('APIMart 生成提交失败: 未返回 task_id');
        }
        // 同一次响应的别名已去重。不同付费请求返回同一任务号时，不能假定二者均已确认。
        const duplicate = taskIdsBySubmission.some((known) => known?.some((id) => taskIds.includes(id)));
        taskIdsBySubmission[index] = taskIds;
        outstanding--;
        if (duplicate) throw new Error('多个独立提交返回相同图片任务号，请核对原批次');
        recordSubmission();
        return taskIds;
      } catch (unsafeError) {
        const error = redactModelProtocolError(unsafeError, apiKey);
        const rejected = getHttpResponseError(error)?.definitiveFailure === true;
        if (sent && !taskIdsBySubmission[index]) outstanding--;
        if (sent && !rejected) uncertainSubmission = true;
        if (!sent || uncertainSubmission) stopped = true;
        firstError ??= error;
        if (sent && submitBodies.length > 1) recordSubmission();
        throw error;
      }
    });
    const positions = submissionOrder();
    const taskIds = [...new Set(submitted.results.flat())];
    // 其他子提交可能已被上游接受，不能用部分成功掩盖没有拿到 ID 的请求。
    if (uncertainSubmission) {
      if (receipt) updatePendingTask(receipt.nodeId, { mediaSubmissionUncertain: true }, receipt.taskId, receipt.attemptId, receipt.projectId);
      throw firstError || new Error('部分图片任务提交状态待确认');
    }
    if (taskIds.length === 0) throw firstError || new Error('APIMart 生成提交失败');

    // 单个任务可返回多张图，也可能一次提交返回多个任务；两种形态统一汇总。
    const failedTaskIds = new Set<string>();
    let queryInterrupted = false;
    const queryController = new AbortController();
    const batchQuerySignal = signal ? AbortSignal.any([signal, queryController.signal]) : queryController.signal;
    const completed = await runBatchTasks(taskIds.length, 3, async (index) => {
      try {
        return await queryApimartImageResult(apiKey, baseUrl, taskIds[index], {
          interval: 2000, maxDuration: VIDEO_POLL_MAX_DURATION_MS, signal: batchQuerySignal, timeoutAsPause: false,
        });
      } catch (unsafeError) {
        const error = redactModelProtocolError(unsafeError, apiKey);
        if (error instanceof PollTaskFailedError) failedTaskIds.add(taskIds[index]);
        else {
          queryInterrupted = true;
          queryController.abort(error);
        }
        firstError ??= error;
        throw error;
      }
    });
    // 未完成任务先一起保留，续取时仍查询原批次，避免部分回填后重复创建节点。
    if (queryInterrupted) throw firstError || new Error('图片任务查询已中断');
    const urls = completed.results.flat().slice(0, requestedCount);
    allTasksFailed = failedTaskIds.size === taskIds.length;
    if (urls.length === 0) throw firstError || new Error('APIMart 生成完成但未返回图片');
    const remaining = taskIds.filter((taskId) => !failedTaskIds.has(taskId));
    const imageTaskIndexes = remaining.map((id) => positions.get(id)!);
    if (receipt && failedTaskIds.size) {
      receipt = advanceMediaReceipt(receipt, { taskId: remaining[0], taskIds: remaining, imageTaskIndexes });
    }
    if (receipt) receipt = advanceMediaReceipt(receipt, { mediaRecoveryState: 'delivery_pending' });
    const results = urls.map((url) => ({
      url,
      mediaDownloadAccess,
      width: effectiveDimensions.width,
      height: effectiveDimensions.height,
      ...(receipt ? { taskReceipt: receipt } : {}),
    }));
    return {
      requestedCount,
      mediaDownloadAccess,
      results,
      ...imageResultPositions(completed.results.map((group, i) => ({ count: group.length, index: imageTaskIndexes[i] })), requestedCount),
      failedCount: Math.max(0, requestedCount - results.length),
      allTasksSettled: true,
      ...(receipt ? { taskReceipt: receipt } : {}),
    };
  } catch (unsafeError) {
    if (unsafeError instanceof Error && ['NativeMediaTaskPending', 'NativeMediaTaskDelivered'].includes(unsafeError.name)) throw unsafeError;
    const error = redactModelProtocolError(unsafeError, apiKey);
    if (!requestSent || allTasksFailed || (!receipt?.taskId && !uncertainSubmission)) discardFailedTask(receipt);
    else if (receipt) {
      const paused = pauseMediaTask(receipt, error, uncertainSubmission ? 'submit_unknown' : undefined);
      if (paused) throw paused;
    }
    throw error;
  } finally {
    if (nodeId) cleanupNodePolling(nodeId, nodeSignal);
  }
}
/** APIMart 视频生成 — 异步提交 + 轮询 */
export async function generateApimartVideo(
  apiKey: string,
  baseUrl: string,
  model: string,
  prompt: string,
  nodeId?: string,
  params: ApimartSeedanceRequestParams = {},
  externalSignal?: AbortSignal,
  beforeSubmit?: () => void | Promise<void>,
): Promise<{ url: string; taskReceipt?: MediaTaskReceipt; mediaDownloadAccess: MediaDownloadAccess }> {
  const mediaDownloadAccess = createMediaDownloadAccess('apimart', baseUrl, { type: 'bearer' });
  let receipt: MediaTaskReceipt | undefined;
  let requestSent = false;
  let nativeTask: NativeMediaTaskRecord | undefined;
  let nativePreparation: NativeMediaSubmissionPreparation | undefined;
  let nativeRemoteId: string | undefined;
  const nativeContext = captureLegacyCanvasContext(useAppStore.getState());
  const nodeSignal = nodeId ? registerNodePolling(nodeId, externalSignal) : undefined;
  const signal = nodeSignal ?? externalSignal;
  try {
    if (useAppStore.getState().projectExecutionContext !== undefined && !nativeContext) throw new Error('当前画布尚未就绪，未提交视频任务');
    if (nativeContext?.modelGeneration === 1 || isNativeVideoSubmissionGuard(beforeSubmit)) {
      await beforeSubmit?.();
      if (nativeContext?.modelGeneration !== 1) throw new Error('原生视频画布已切换，未提交请求');
      if (!isNativeVideoSubmissionGuard(beforeSubmit)) throw new Error('请从原画布视频节点发起任务，无法验证输入时不提交');
      if (!nodeId) throw new Error('新项目视频任务需要原画布节点，未提交请求');
    } else if (nodeId) {
      const projectId = useAppStore.getState().currentProjectId;
      if (projectId) {
        receipt = savePendingTask({
          nodeId,
          projectId,
          nodeType: 'ai-video',
          provider: 'apimart',
          providerConfigId: 'apimart',
          mediaDownloadAccess,
          taskId: '',
          taskType: 'apimart',
          submitted: false,
        });
      }
    }

    const seedanceRequest = buildApimartSeedanceRequest(model, prompt, params);
    const submitPath = seedanceRequest ? '/videos/generations' : '/images/generations';
    const requestBody = seedanceRequest ?? mapImageParameters('apimart', model, {
      model,
      prompt,
      batchCount: 1,
    });
    if (nativeContext?.modelGeneration === 1 || isNativeVideoSubmissionGuard(beforeSubmit)) {
      await beforeSubmit?.();
      if (nativeContext?.modelGeneration !== 1) throw new Error('原生视频画布已切换，未提交请求');
      nativePreparation = await useAppStore.getState().beginNativeMediaSubmissionPreparation(nativeContext);
      signal?.throwIfAborted();
      nativeTask = await prepareNativeBuiltinVideoTask(nativeContext, nodeId!, nativePreparation, {
        providerConfigId: 'apimart', providerBase: baseUrl, modelId: model, requestMaterial: requestBody,
      });
    }

    // 步骤 1: 提交视频生成任务
    signal?.throwIfAborted();
    if (beforeSubmit) await beforeSubmit();
    signal?.throwIfAborted();
    if (nativeTask) {
      const context = await assertNativeBuiltinVideoPrepared(nativeTask, nativeContext, nativePreparation);
      await beforeSubmit?.();
      await assertNativeVideoSubmissionInput(nativeTask, context);
      signal?.throwIfAborted();
    }
    nativePreparation?.assertCurrent(); requestSent = true; nativePreparation?.release();
    const submitResp = await corsSafeFetch(`${baseUrl}${submitPath}`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(requestBody),
      signal,
    });

    if (!submitResp.ok) {
      await throwSubmitResponseError(submitResp, 'APIMart 视频提交失败', apiKey);
    }

    const submitResult = await submitResp.json() as { code: number; data: Array<{ task_id: string; status: string }> };
    const taskIds = mediaSubmissionIds(submitResult, apiKey);
    const taskId = taskIds[0];
    if (!taskId) {
      throwApimartSubmissionFailure(submitResult, apiKey, 'APIMart 视频提交失败');
      throw new Error('APIMart 视频提交失败: 未返回 task_id');
    }

    if (nativeTask) {
      if (!taskIds.length || taskIds.length > 128 || taskIds.some((id) => !isSafeNativeProtocolTaskId(id, [apiKey]))) throw new Error('原视频任务集合包含不安全身份，原提交已保留供核对');
      nativeRemoteId = taskId;
      await recordNativeMediaSubmission(nativeTask, nativeTask.lease, { taskId, pollContext: { taskIds } });
      return await continueNativeMediaTask(nativeTask, signal);
    }

    // 回填 taskId，标记为已提交
    if (receipt) receipt = advanceMediaReceipt(receipt, { taskId, submitted: true });

    // 步骤 2: 限制本地等待时间，不取消上游生成。
    const [url] = await queryApimartVideoResult(apiKey, baseUrl, taskId, {
      maxDuration: VIDEO_POLL_MAX_DURATION_MS,
      signal,
      allowPartial: true,
    });
    if (receipt) receipt = advanceMediaReceipt(receipt, { mediaRecoveryState: 'delivery_pending' });
    return { url, mediaDownloadAccess, ...(receipt ? { taskReceipt: receipt } : {}) };
  } catch (unsafeError) {
    if (unsafeError instanceof Error && ['NativeMediaTaskPending', 'NativeMediaTaskDelivered', 'NativeMediaTaskFailed'].includes(unsafeError.name)) throw unsafeError;
    const error = redactModelProtocolError(unsafeError, apiKey);
    const rejected = !receipt?.taskId && getHttpResponseError(error)?.definitiveFailure === true;
    if (nativeTask) {
      await retainNativeVideoSubmissionFailure(nativeTask, nativeRemoteId, !requestSent || rejected);
      if (requestSent && !rejected) {
        // 原始异常可能回显连接凭据，只把脱敏后的异常保留为 cause。
        throw createNativeMediaPendingError(nativeTask, error);
      }
    }
    if (rejected || !requestSent || error instanceof PollTaskFailedError) discardFailedTask(receipt);
    else if (receipt) {
      const paused = pauseMediaTask(receipt, error, receipt.taskId ? undefined : 'submit_unknown');
      if (paused) throw paused;
    }
    throw error;
  } finally {
    nativePreparation?.release();
    if (nodeId) cleanupNodePolling(nodeId, nodeSignal);
  }
}
