/** 无声明式 profile 的既有通用任务合同；新项目保留原 ID，恢复绝不重发生成。 */
import type { MediaKind, NativeMediaLocalOutput } from '../../../types/media';
import type { CanvasContext } from '../../../types/project';
import { useAppStore } from '../../../store/useAppStore';
import { executeCharacterImageTask, isCharacterImageTaskContext } from '../../characterImageTaskContext';
import { resolveGeneralModelConnection } from '../helpers';
import { queryCompatibleMediaTask, readAsyncMediaResultUrls as nativeGeneralTaskUrls, type AsyncMediaResultField as ResultField } from '../asyncMediaResult';
import { corsSafeFetch } from '../httpTransport';
import { classifyHttpResponseFailure, getHttpResponseError, HttpResponseError } from '../httpUtils';
import { throwIfDefinitiveModelResponseFailure } from '../modelProtocolHttp';
import { createMediaDownloadAccess } from '../mediaDownloadAccess';
import { captureLegacyCanvasContext, isProjectExpectedContextCurrent } from '../../projectExecutionContext';
import { assertNativeVideoSubmissionInput, captureNativeVideoSubmissionBaseline, isNativeVideoSubmissionGuard } from './nativeVideoSubmission';
import { assertNativeMediaPrepared, claimNativeMediaRecovery, failNativeMediaTask, isNativeMediaLeaseCurrent, listNativeMediaTasks,
  normalizeNativeMediaProviderBase, prepareNativeMediaTask, recordNativeMediaSubmission, type NativeMediaTaskRecord } from '../../indexedDb/nativeMediaTaskRepository';
import { retainNativeMediaOutputs } from '../../indexedDb/nativeMediaCollectionRepository';
import { nativeMediaLocalOutputs, MAX_NATIVE_MEDIA_OUTPUTS } from './nativeMediaCollection';
import { persistNativeMediaResult } from './nativeMediaResultPersistence';
import { sha256BytesHex } from '../../mediaDataUrl';
import { projectModelSourceToken } from '../../projectModelComparisonMaterial';
import { PollTaskFailedError } from '../../pollTask';
import { VIDEO_POLL_MAX_DURATION_MS } from '../../pollManager';

export const NATIVE_GENERAL_ASYNC_KIND = 'general-async-v1';
const categoryFor = (field: ResultField): MediaKind => field === 'videos' ? 'video' : field === 'audios' ? 'audio' : 'image';
const fieldFor = (category: MediaKind): ResultField => category === 'video' ? 'videos' : category === 'audio' ? 'audios' : 'images';
const digest = (modelId: string, field: ResultField) => sha256BytesHex(new TextEncoder().encode(projectModelSourceToken([NATIVE_GENERAL_ASYNC_KIND, modelId, field])));
const recordObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const validId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(value);

export { readAsyncMediaResultUrls as nativeGeneralTaskUrls } from '../asyncMediaResult';
export function nativeGeneralTaskIds(payload: unknown): string[] {
  if (!recordObject(payload)) return [];
  const ids: unknown[] = Array.isArray(payload.data) ? payload.data.flatMap((item) => recordObject(item) && item.task_id !== undefined ? [item.task_id] : []) : [];
  if (payload.task_id !== undefined) ids.push(payload.task_id);
  if (ids.some((id) => !validId(id)) || ids.length > 128) throw new Error('原任务 ID 格式或数量异常，不能安全续查');
  return [...new Set(ids as string[])];
}
function originalConnection(record: NativeMediaTaskRecord) {
  const selected = record.modelRef && resolveGeneralModelConnection(record.modelRef, { forRecovery: true });
  if (!selected || selected.model.executionProfile || selected.model.modelId !== record.recovery?.modelId
    || selected.providerConfigId !== record.providerConfigId || selected.model.category !== record.category
    || normalizeNativeMediaProviderBase(selected.baseUrl) !== record.providerBase || !selected.apiKey) throw new Error('原通用连接或合同已变化，请恢复后续查，不会重新生成');
  return selected;
}
function contextFor(record?: NativeMediaTaskRecord): CanvasContext {
  const context = captureLegacyCanvasContext(useAppStore.getState());
  if (!context || context.modelGeneration !== 1 || record && (context.projectId !== record.ownerProjectId || context.canvasId !== record.canvasId
    || context.episodeId !== record.episodeId || context.projectEpoch !== record.projectEpoch || context.canvasEpoch !== record.canvasEpoch)) throw new Error('请返回原通用媒体任务画布');
  return context;
}
function receiptError(record: NativeMediaTaskRecord, delivered = false, cause?: unknown): Error {
  const error = new Error(delivered ? `原通用媒体已保存并交付（${record.operationId}）` : `原通用媒体操作 ${record.operationId} 已保留，请续查原任务，不要重新生成。`,
    cause === undefined ? undefined : { cause });
  error.name = delivered ? 'NativeMediaTaskDelivered' : 'NativeMediaTaskPending';
  return Object.assign(error, { nativeOperationId: record.operationId,
    localResultAvailable: !!(record.localResults?.length || record.localResult),
    remoteTaskKnown: record.status === 'submitted' && !!record.remoteTaskId });
}
async function deliver(record: NativeMediaTaskRecord, signal?: AbortSignal): Promise<void> {
  const { resumeNativeVolcengineTask } = await import('./nativeVolcengineRecovery'); await resumeNativeVolcengineTask(record.operationId, signal);
}
type GeneralCandidate = { url: string; taskId?: string; ordinal: number };
async function retainUrls(record: NativeMediaTaskRecord, candidates: readonly GeneralCandidate[], baseUrl: string,
  options: { signal?: AbortSignal; assertCurrent?: () => void; inlineSubmission?: boolean; completion?: { taskCount: number; failedTasks: number } } = {}): Promise<NativeMediaTaskRecord> {
  const outputs: NativeMediaLocalOutput[] = [], access = createMediaDownloadAccess(record.providerConfigId, baseUrl, { type: 'bearer' });
  for (const { url, taskId, ordinal } of candidates) {
    options.assertCurrent?.();
    outputs.push(await persistNativeMediaResult(url, record.canvasId, { category: record.category, namedRootVideo: record.namedRootVideo,
      candidate: { record, taskId, ordinal },
      namedRootImage: Boolean(record.namedRootImageLabel), label: record.namedRootImageLabel || record.namedRootVideoLabel || `原通用产物 ${outputs.length + 1}`,
      missingFileMessage: '原通用媒体产物尚未完整保存',
      signal: options.signal, assertCurrent: options.assertCurrent, mediaDownloadAccess: access }));
  }
  return retainNativeMediaOutputs(record, outputs, { inlineSubmission: options.inlineSubmission, signal: options.signal, completion: options.completion });
}
export async function executeNativeGeneralAsyncTask(input: { apiKey: string; baseUrl: string; modelName: string; prompt: string;
  resultField: ResultField; providerConfigId: string; nodeId?: string; signal?: AbortSignal; requestBody?: Record<string, unknown>;
  beforeSubmit?: () => void | Promise<void>; modelRef?: string }): Promise<never> {
  if (isCharacterImageTaskContext(input.beforeSubmit)) {
    if (input.resultField !== 'images') throw new Error('角色目的地只接受图片结果');
    const { queryCharacterImageTasks } = await import('../../characterImageTaskRecovery');
    return executeCharacterImageTask(input.beforeSubmit, { recovery: { kind: 'general-async' },
      mediaDownloadAccess: { providerConfigId: input.providerConfigId, origin: new URL(input.baseUrl).origin, auth: { type: 'bearer' } },
      execute: async (beforePost, received) => {
        await beforePost();
        const response = await corsSafeFetch(`${input.baseUrl.replace(/\/+$/, '')}/images/generations`, {
          method: 'POST', headers: { Authorization: `Bearer ${input.apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(input.requestBody ?? { model: input.modelName, prompt: input.prompt, n: 1 }), signal: input.signal,
        });
        if (!response.ok) {
          let failure: unknown;
          try { failure = await response.json(); } catch { /* 固定 HTTP 分类，不保留正文。 */ }
          throw new HttpResponseError(response.status, `通用媒体提交失败（HTTP ${response.status}）`, classifyHttpResponseFailure(response.status, failure));
        }
        const payload: unknown = await response.json(), taskIds = nativeGeneralTaskIds(payload);
        for (const taskId of taskIds) await received(taskId);
        if (!taskIds.length) {
          const urls = nativeGeneralTaskUrls(payload, 'images');
          if (!urls.length) throwIfDefinitiveModelResponseFailure(payload, response.status, undefined, input.apiKey);
          return urls.map((url) => ({ url }));
        }
        return queryCharacterImageTasks({ kind: 'general-async', connectionId: input.providerConfigId, providerBase: input.baseUrl },
          taskIds.map((taskId) => ({ taskId })), '', input.signal, input.apiKey);
      } });
  }
  if (!input.nodeId || !input.modelRef || !isNativeVideoSubmissionGuard(input.beforeSubmit)) throw new Error('通用媒体缺少原画布受信提交入口');
  const context = contextFor(), category = categoryFor(input.resultField), selected = resolveGeneralModelConnection(input.modelRef);
  if (!selected || selected.model.executionProfile || selected.model.modelId !== input.modelName || selected.providerConfigId !== input.providerConfigId
    || selected.model.category !== category || normalizeNativeMediaProviderBase(selected.baseUrl) !== normalizeNativeMediaProviderBase(input.baseUrl)
    || selected.apiKey !== input.apiKey) throw new Error('原通用模型与实际提交连接不一致');
  const body = structuredClone(input.requestBody ?? { model: input.modelName, prompt: input.prompt, n: 1 });
  await input.beforeSubmit?.(); input.signal?.throwIfAborted();
  const preparation = await useAppStore.getState().beginNativeMediaSubmissionPreparation(context);
  try {
  input.signal?.throwIfAborted();
  const baseline = await captureNativeVideoSubmissionBaseline(context, input.nodeId, undefined, 'media-input-v3', { preparedReferences: true, preparation });
  const protocolDigest = await digest(input.modelName, input.resultField);
  let record = await prepareNativeMediaTask({ context, operationId: crypto.randomUUID(), nodeId: input.nodeId, category,
    providerConfigId: input.providerConfigId, providerBase: input.baseUrl, modelRef: input.modelRef, protocolDigest,
    recovery: { kind: 'general-protocol', serverId: NATIVE_GENERAL_ASYNC_KIND, modelId: input.modelName, digest: protocolDigest,
      expectedCount: Number.isSafeInteger(body.n) && Number(body.n) > 0 && Number(body.n) <= 128 ? Number(body.n) : 1 },
    fingerprintScheme: 'media-input-v3', requestFingerprint: await sha256BytesHex(new TextEncoder().encode(projectModelSourceToken(body))),
    sourceCanvasRevision: baseline.canvasRevision, inputFingerprint: baseline.inputFingerprint, submissionKind: 'async' });
  let sent = false, retained = false, acknowledged = false;
  try {
    await input.beforeSubmit?.(); await assertNativeVideoSubmissionInput(record, context); await assertNativeMediaPrepared(record, { preparation });
    if (originalConnection(record).apiKey !== input.apiKey) throw new Error('原通用媒体连接已变化');
    record = await recordNativeMediaSubmission(record, record.lease, { unknown: true });
    input.signal?.throwIfAborted(); preparation.assertCurrent(); sent = true; preparation.release();
    const resource = input.resultField === 'audios' ? 'audio' : input.resultField;
    const response = await corsSafeFetch(`${input.baseUrl.replace(/\/+$/, '')}/${resource}/generations`, {
      method: 'POST', headers: { Authorization: `Bearer ${input.apiKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: input.signal,
    });
    if (!response.ok) {
      let failure: unknown; try { failure = await response.json(); } catch { /* 只保存固定HTTP分类，不带回正文。 */ }
      throw new HttpResponseError(response.status, `通用媒体提交失败（HTTP ${response.status}）`, classifyHttpResponseFailure(response.status, failure));
    }
    const payload: unknown = await response.json(), taskIds = nativeGeneralTaskIds(payload);
    if (taskIds.length) {
      if (input.apiKey && taskIds.some((id) => id.includes(input.apiKey))) throw new Error('提交响应任务身份包含凭据，不能保存或重投');
      record = await recordNativeMediaSubmission(record, record.lease, { taskId: taskIds[0], pollContext: { taskIds } }); acknowledged = true;
      await resumeNativeGeneralAsyncTask(record.operationId, input.signal);
    } else {
      const urls = nativeGeneralTaskUrls(payload, input.resultField);
      if (!urls.length) { throwIfDefinitiveModelResponseFailure(payload, response.status, undefined, input.apiKey); throw new Error('原通用响应没有任务或完整产物'); }
      // 无远端ID的已返回产物先保留原根，切集／取消只暂停后续视图投递。
      record = await retainUrls(record, urls.map((url, ordinal) => ({ url, ordinal })), input.baseUrl, { inlineSubmission: true }); retained = true;
      input.signal?.throwIfAborted();
      if (!isProjectExpectedContextCurrent(context, useAppStore.getState(), { checkCanvasRevision: false })) throw receiptError(record);
      await deliver(record, input.signal);
    }
    throw receiptError(record, true);
  } catch (error) {
    if (error instanceof Error && error.name === 'NativeMediaTaskDelivered') throw error;
    if (!retained && !acknowledged) {
      record = await recordNativeMediaSubmission(record, record.lease,
        !sent || getHttpResponseError(error)?.definitiveFailure ? { notStarted: true } : { unknown: true }).catch(() => record);
    }
    const latest = (await listNativeMediaTasks(record.ownerProjectId, { canvasId: record.canvasId, operationId: record.operationId })).find((row) => row.operationId === record.operationId);
    if (latest?.status === 'delivered') throw receiptError(latest, true);
    // 只有已登记原 ID 后的查询错误可以参与续查判定。原因仅在内存中传递，不拼到提示或回执里。
    if (acknowledged && latest?.category === 'video' && latest.remoteTaskId && latest.remoteTaskId === record.remoteTaskId) {
      if (latest.status === 'failed') throw new PollTaskFailedError('原通用媒体任务已确认失败，回执保留', { cause: error });
      if (latest.status === 'submitted') throw receiptError(latest, false, error);
    }
    if (latest?.status === 'failed') throw new Error('原通用媒体任务已确认失败，回执保留', { cause: error });
    throw receiptError(record);
  }
  } finally { preparation.release(); }
}
export async function resumeNativeGeneralAsyncTask(operationId: string, signal?: AbortSignal): Promise<void> {
  const context = contextFor();
  let record = (await listNativeMediaTasks(context.projectId, { canvasId: context.canvasId, operationId, signal })).find((row) => row.operationId === operationId);
  if (!record || record.recovery?.kind !== 'general-protocol' || record.recovery.serverId !== NATIVE_GENERAL_ASYNC_KIND) throw new Error('没有此原通用异步操作');
  contextFor(record);
  if (record.status === 'delivered' || nativeMediaLocalOutputs(record).length) return deliver(record, signal);
  const field = fieldFor(record.category), selected = originalConnection(record);
  if (record.recovery.digest !== record.protocolDigest || record.protocolDigest !== await digest(selected.model.modelId, field)) throw new Error('原通用任务合同摘要已变化');
  const taskIds = record.pollContext?.taskIds;
  if (!Array.isArray(taskIds) || !taskIds.length || taskIds.length > 128 || taskIds[0] !== record.remoteTaskId || taskIds.some((id) => !validId(id))) throw new Error('原通用任务集合未知，不能重新提交');
  record = await claimNativeMediaRecovery(operationId, context);
  const controller = new AbortController(), abort = () => controller.abort(); signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) controller.abort();
  const unsubscribe = useAppStore.subscribe(() => { if (!isProjectExpectedContextCurrent(context, useAppStore.getState(), { checkCanvasRevision: false })) controller.abort(); });
  const current = () => { controller.signal.throwIfAborted(); if (!isProjectExpectedContextCurrent(context, useAppStore.getState(), { checkCanvasRevision: false })) throw new Error('原通用任务画布已切换'); };
  try {
    const candidates: GeneralCandidate[] = []; let failedTasks = 0;
    for (const taskId of taskIds as string[]) {
      current();
      let values: string[];
      try {
        values = await queryCompatibleMediaTask(selected.apiKey, selected.baseUrl, taskId, field, {
          maxDuration: VIDEO_POLL_MAX_DURATION_MS, signal: controller.signal,
        });
      } catch (error) {
        if (error instanceof PollTaskFailedError) { failedTasks++; continue; }
        throw error;
      }
      if (candidates.length + values.length > MAX_NATIVE_MEDIA_OUTPUTS) throw new Error('原任务完整候选超过上限，未截断交付');
      candidates.push(...values.map((url, ordinal) => ({ url, taskId, ordinal })));
    }
    current(); if (!await isNativeMediaLeaseCurrent(record)) throw new Error('原通用任务已由另一窗口续查');
    if (!candidates.length && failedTasks === taskIds.length) { await failNativeMediaTask(record); throw new Error('原通用任务均已确认失败，完整原ID回执保留'); }
    record = await retainUrls(record, candidates, selected.baseUrl, { signal: controller.signal, assertCurrent: current, completion: { taskCount: taskIds.length, failedTasks } });
    current(); await deliver(record, controller.signal);
  } catch (error) {
    if (error instanceof PollTaskFailedError && taskIds.length === 1) await failNativeMediaTask(record).catch(() => undefined);
    throw error;
  } finally { unsubscribe(); signal?.removeEventListener('abort', abort); controller.abort(); }
}
