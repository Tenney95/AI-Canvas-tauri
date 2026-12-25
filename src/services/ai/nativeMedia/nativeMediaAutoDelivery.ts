/** 原画布就绪时优先交付本机缓存，再按持久回执续取可核验的原任务。 */
import { useAppStore } from '../../../store/useAppStore';
import type { CanvasContext } from '../../../types/project';
import type { NativeMediaTaskRecord } from '../../indexedDb/nativeMediaTaskRepository';
import { ACTIVE_NATIVE_MEDIA_STATES, claimNativeMediaRecovery, listNativeMediaTasks,
  readAvailableNativeMediaTask } from '../../indexedDb/nativeMediaTaskRepository';
import { isSavedComfyVideo, nativeMediaLocalOutputs } from './nativeMediaCollection';
import { nativeImageBatchSettled } from './nativeImageBatch';
import { readNativeMediaLocalResult } from './nativeMediaLocalResult';
import { captureLegacyCanvasContext, isProjectExpectedContextCurrent } from '../../projectExecutionContext';
import { localMediaUrlToPath } from '../../../utils/mediaUrl';
import { describeNativeMediaRecovery, readNativeMediaRecoverySummary } from './nativeMediaRecoverySummary';
import { nativeMediaOutputArtifactId } from './nativeMediaCollectionCanvas';

const deliveries = new Map<string, Promise<boolean>>();
const autoDeliveryStates = [...ACTIVE_NATIVE_MEDIA_STATES, 'failed'] as const;
type BoundQuery = (record: NativeMediaTaskRecord, context: CanvasContext, signal: AbortSignal) => Promise<boolean>;
type OriginalQuery = 'ccc' | 'retained-comfy-video' | 'protocol-auto';
type ShowPausedProtocol = (record: NativeMediaTaskRecord, context: CanvasContext, saving: boolean, error?: unknown) => void;
interface DeliveryQueue {
  repeat: boolean;
  nodes: Set<string> | null;
  allowOriginalCccTaskQuery: boolean;
  queryProtocol?: BoundQuery;
  promise: Promise<void>;
  readingLocal: boolean;
  localWaiters: Set<() => void>;
}
const queues = new Map<string, DeliveryQueue>();
export interface NativeMediaAutoDeliveryOptions {
  nodeId?: string;
  isNodeBusy?: (canvasId: string, nodeId: string) => boolean;
  allowOriginalCccTaskQuery?: boolean;
  queryProtocol?: BoundQuery;
  showPausedProtocol?: ShowPausedProtocol;
  onDelivered?: (context: CanvasContext, nodeId: string, operationId: string) => void;
}
function sameCanvas(record: NativeMediaTaskRecord, context: CanvasContext): boolean {
  return record.ownerProjectId === context.projectId && record.canvasId === context.canvasId && record.episodeId === context.episodeId
    && record.projectEpoch === context.projectEpoch && record.canvasEpoch === context.canvasEpoch;
}
function current(context: CanvasContext, signal?: AbortSignal): void {
  signal?.throwIfAborted();
  if (!isProjectExpectedContextCurrent(context, useAppStore.getState(), { checkCanvasRevision: false })) throw new Error('原画布已变化，本机产物保留');
}
function completeLocalSet(record: NativeMediaTaskRecord): boolean {
  return !!record.localResults?.length || record.submissionKind === 'sync' && !!record.localResult
    || !!record.apimartImageBatch && nativeImageBatchSettled(record.apimartImageBatch) && nativeMediaLocalOutputs(record).length > 0;
}

function hasSavedProviderVideo(record: NativeMediaTaskRecord): boolean {
  return record.category === 'video' && record.providerConfigId !== 'comfyui'
    && record.status === 'submitted' && completeLocalSet(record);
}

function isComfyVideoWorkflow(record: NativeMediaTaskRecord): boolean {
  return record.status === 'submitted' && record.category === 'video' && record.providerConfigId === 'comfyui'
    && record.recovery?.kind === 'workflow' && !record.targetNodeType && record.origin?.deliveryMode !== 'chat';
}

/** 仅由具有原凭据证明的版本化查询合同进入自动网络恢复。 */
export function hasBoundProtocolTask(record: NativeMediaTaskRecord): boolean {
  return record.status === 'submitted' && record.submissionKind === 'async' && !!record.remoteTaskId
    && record.recovery?.kind === 'general-protocol' && !!record.recovery.serverId && !!record.recovery.credentialProof
    && record.recovery.serverId !== 'general-async-v1' && !record.apimartImageBatch && record.providerConfigId !== 'comfyui'
    && record.origin?.deliveryMode !== 'chat';
}
/** 已停止的本机等待只投影状态；不据此改写远端结论、查询或重新提交。 */
export async function projectNativeMediaStoppedState(operationId: string, context: CanvasContext,
  options: Pick<NativeMediaAutoDeliveryOptions, 'isNodeBusy' | 'showPausedProtocol'> & { isCurrent?: () => boolean; error?: unknown } = {}): Promise<boolean> {
  current(context);
  const record = await readAvailableNativeMediaTask(context.projectId, context.canvasId, operationId);
  current(context);
  if (!record || !sameCanvas(record, context) || record.origin?.deliveryMode === 'chat'
    || options.isNodeBusy?.(record.canvasId, record.nodeId)
    || options.isCurrent?.() === false) return false;
  const target = useAppStore.getState().nodes.find((node) => node.id === record.nodeId);
  if (!target) return false;
  const known = record.status === 'submitted' && !!record.remoteTaskId && record.recovery?.kind === 'general-protocol'
    && (!!options.showPausedProtocol || !hasBoundProtocolTask(record));
  const canShowRecovery = !!options.showPausedProtocol && (known && hasBoundProtocolTask(record) || hasSavedProviderVideo(record));
  if (target.data.status !== 'loading' && !(canShowRecovery && target.data.status === 'idle')) return false;
  const failed = record.status === 'failed';
  if (!failed && !known && !canShowRecovery) {
    if (!['prepared', 'outcome-unknown'].includes(record.status) || record.remoteTaskId || completeLocalSet(record)) return false;
    const recovery = await readNativeMediaRecoverySummary(record);
    current(context);
    if (recovery.canResume || recovery.cachedOnly || recovery.resultCount || recovery.taskCount) return false;
  }
  // 仅清除失效等待，不交付产物；输入或参考已改不能让旧计时继续，交付路径仍须核验输入指纹。
  // 异步读取期间可能产生后续尝试；最终写回前再次核对原回执和节点运行所有权。
  const actual = await readAvailableNativeMediaTask(context.projectId, context.canvasId, operationId);
  current(context);
  if (!actual || actual.revision !== record.revision || actual.lease !== record.lease || actual.status !== record.status
    || options.isNodeBusy?.(actual.canvasId, actual.nodeId)
    || options.isCurrent?.() === false) return false;
  const state = useAppStore.getState(), node = state.nodes.find((item) => item.id === actual.nodeId);
  if (!node || node.type !== target.type || node.data !== target.data) return false;
  if (canShowRecovery) {
    options.showPausedProtocol?.(actual, context, completeLocalSet(actual), options.error);
    return true;
  }
  const failedMessage = actual.category === 'video' && actual.providerConfigId !== 'comfyui'
    ? '生成失败' : '原媒体任务已失败，可修改后重新生成。';
  state.updateNodeDataTransient(actual.nodeId, { status: 'error',
    error: failed ? failedMessage : known ? '原任务已保留，旧回执缺少可验证的查询身份，请到对应平台核对。'
      : '提交结果未确认，已停止等待；请先到服务商核对，原任务已保留，应用不会自动重新生成。',
    mediaTaskState: failed || known ? undefined : 'submit_unknown', mediaTaskStage: undefined, videoTaskState: undefined });
  return true;
}
const productFields = ['imageUrl', 'videoUrl', 'audioUrl', 'output', 'sourceUrl', 'thumbnailUrl', 'relativePath', 'filePath', 'assetId', 'artifactId', 'storageRootRef', 'mattingMask', 'annotation', 'annotationLayer'] as const;
/** success 产物属于用户当前选择；只有本回执同一原文件才可视为已展示的同一结果。 */
async function protectedSuccess(record: NativeMediaTaskRecord): Promise<boolean> {
  if (record.origin?.deliveryMode === 'chat') return false;
  const data = useAppStore.getState().nodes.find((node) => node.id === record.nodeId)?.data;
  if (!data || data.status !== 'success' || ![data.imageUrl, data.videoUrl, data.audioUrl, data.output, data.filePath].some((value) => typeof value === 'string' && value)) return false;
  if (data.artifactId !== `native-media-${record.operationId}` || !completeLocalSet(record)
    || data.relativePath !== record.resultRelativePath) return true;
  const { getProjectDataDir, getRelativeAssetPath } = await import('../../fileService');
  const root = await getProjectDataDir(record.canvasId); if (!root) return true;
  return ['imageUrl', 'videoUrl', 'audioUrl', 'output', 'sourceUrl', 'thumbnailUrl', 'filePath'].some((field) => {
    const value = data[field as keyof typeof data];
    if (typeof value !== 'string' || !value) return false;
    const path = localMediaUrlToPath(value) ?? (field === 'filePath' ? value : undefined);
    return (path ? getRelativeAssetPath(path, root) : value) !== record.resultRelativePath;
  });
}

/** 默认只消费本机文件；远端查询必须由原画布协调器明确启用。 */
export function deliverNativeMediaCachedResult(operationId: string, context: CanvasContext, signal?: AbortSignal,
  isNodeBusy?: (canvasId: string, nodeId: string) => boolean, query?: OriginalQuery, showPaused?: ShowPausedProtocol): Promise<boolean> {
  const key = `${context.projectId}/${context.canvasId}/${context.runtimeEpoch}/${operationId}`;
  const existing = deliveries.get(key); if (existing) return existing;
  const externalSignal = signal, controller = new AbortController(), abort = () => controller.abort();
  externalSignal?.addEventListener('abort', abort, { once: true }); if (externalSignal?.aborted) controller.abort();
  signal = controller.signal;
  let unsubscribe = () => {};
  let committing: { artifactId: string; relativePath: string; rootRef?: string } | undefined;
  let restoreSaving: (() => void) | undefined;
  const work = (async () => {
    current(context, signal);
    let record = await readAvailableNativeMediaTask(context.projectId, context.canvasId, operationId, { signal });
    current(context, signal);
    if (!record || !sameCanvas(record, context) || !ACTIVE_NATIVE_MEDIA_STATES.includes(record.status)) return false;
    if (isNodeBusy?.(record.canvasId, record.nodeId)) return false;
    const targetId = record.nodeId, target = useAppStore.getState().nodes.find((node) => node.id === targetId);
    const targetData = target?.data;
    const products = targetData ? productFields.map((field) => targetData[field]) : undefined;
    const chatOnly = record.origin?.deliveryMode === 'chat';
    // 已冻结的本机成片和原图可以交付给原节点；需要继续查询的任务仍核对原输入。
    const targetType = record.targetNodeType ?? `ai-${record.category}`;
    const adoptSavedImage = record.status === 'submitted' && record.category === 'image' && !chatOnly
      && !record.syncDownload && completeLocalSet(record) && ['ai-image', 'ai-animation', 'ai-panorama'].includes(targetType);
    const savedVideo = isSavedComfyVideo(record);
    const resumeComfyFiles = !completeLocalSet(record) && isComfyVideoWorkflow(record) && query === 'retained-comfy-video';
    const comfyVideo = savedVideo || resumeComfyFiles;
    if ((adoptSavedImage || comfyVideo) && (target?.type !== targetType || targetData?.type !== targetType || targetData.role === 'source')) return false;
    const original = record;
    const markSaving = () => {
      current(context, signal);
      if (isNodeBusy?.(context.canvasId, targetId)) throw new DOMException('原节点正在处理', 'AbortError');
      useAppStore.getState().updateNodeDataTransient(targetId, { status: 'loading', mediaTaskState: undefined, mediaTaskStage: 'saving' });
      restoreSaving = () => {
        const state = useAppStore.getState(), live = state.nodes.find((node) => node.id === targetId);
        if (!controller.signal.aborted && !isNodeBusy?.(context.canvasId, targetId) && live?.data.status === 'loading' && live.data.mediaTaskStage === 'saving') {
          if (showPaused) showPaused(original, context, true);
          else state.updateNodeDataTransient(targetId, { status: 'idle', mediaTaskStage: undefined, mediaTaskState: 'delivery_pending' });
        }
      };
    };
    unsubscribe = useAppStore.subscribe(() => {
      const state = useAppStore.getState(), live = state.nodes.find((node) => node.id === targetId);
      if (!isProjectExpectedContextCurrent(context, state, { checkCanvasRevision: false })) { controller.abort(); return; }
      if (comfyVideo && isNodeBusy?.(context.canvasId, targetId)) { controller.abort(); return; }
      if (!chatOnly && (!live || !target || live.type !== target.type || live.data.role !== targetData?.role
        || ((adoptSavedImage || comfyVideo) && live.data.status === 'success' && targetData?.status !== 'success')
        || productFields.some((field, ordinal) => live.data[field] !== products?.[ordinal]))) {
        // Store在IDB complete内同步发布的本op原文件是本次成功，不作为用户替换而取消。
        if (committing && live?.data.status === 'success' && live.data.artifactId === committing.artifactId
          && live.data.relativePath === committing.relativePath && (!committing.rootRef || live.data.storageRootRef === committing.rootRef)) {
          unsubscribe(); unsubscribe = () => {}; return;
        }
        controller.abort();
      }
    });
    if (await protectedSuccess(record)) return false;
    current(context, signal);
    if (resumeComfyFiles) {
      const { resumeNativeWorkflowTask } = await import('./nativeWorkflowTasks');
      await resumeNativeWorkflowTask(operationId, signal, { expected: record, onSaving: markSaving,
        onCommitting: (ready, relativePath) => { committing = { artifactId: `native-media-${ready.operationId}`, relativePath, rootRef: ready.resultRootRef }; } });
      restoreSaving = undefined;
      return true;
    }
    if (!chatOnly && !adoptSavedImage && !savedVideo) {
      if (!useAppStore.getState().nodes.some((node) => node.id === targetId)) return false;
      const { assertNativeVideoSubmissionInput } = await import('./nativeVideoSubmission');
      current(context, signal);
      await assertNativeVideoSubmissionInput(record, context);
      current(context, signal);
    }
    if (record.status === 'outcome-unknown' || !completeLocalSet(record)) {
      const { retainNativeBuiltinImageCachedOutputs, retainNativeBuiltinImageOriginalTaskOutputs } = await import('./nativeBuiltinImageTask');
      let retained = await retainNativeBuiltinImageCachedOutputs(record, signal);
      current(context, signal);
      if (!retained && query === 'ccc') retained = await retainNativeBuiltinImageOriginalTaskOutputs(record, signal);
      current(context, signal);
      if (!retained && query === 'protocol-auto' && hasBoundProtocolTask(record)) {
        const { resumeNativeVolcengineTask } = await import('./nativeVolcengineRecovery');
        current(context, signal);
        useAppStore.getState().updateNodeDataTransient(record.nodeId, { status: 'loading', error: undefined,
          mediaTaskState: undefined, mediaTaskStage: 'querying', videoTaskState: undefined });
        await resumeNativeVolcengineTask(operationId, signal, {
          expectedSubmission: { lease: record.lease, revision: record.revision },
          // 画布就绪队列串行，短查避免生成中的任务长时间占住后续本机交付。
          maxQueryDurationMs: 15_000,
          beforeCanvasCommit: (ready, relativePath) => {
            committing = { artifactId: `native-media-${ready.operationId}`, relativePath, rootRef: ready.resultRootRef };
          },
        });
        return true;
      }
      if (!retained) return false; record = retained;
    }
    if (record.status !== 'submitted' || !completeLocalSet(record)) return false;
    const expectedSubmission = { lease: record.lease, revision: record.revision };
    const claim = () => claimNativeMediaRecovery(operationId, context, { signal, expectedSubmission });
    let claimed: NativeMediaTaskRecord | undefined;
    if (savedVideo) {
      claimed = await claim();
      markSaving();
    }
    const files = nativeMediaLocalOutputs(record);
    for (const file of files) {
      current(context, signal);
      if (file.category === 'video' && record.providerConfigId !== 'comfyui') {
        await readNativeMediaLocalResult(record.canvasId, file, { retryVideoDownload: true, signal, assertCurrent: () => current(context, signal) });
      } else await readNativeMediaLocalResult(record.canvasId, file);
    }
    current(context, signal);
    if (isNodeBusy?.(record.canvasId, record.nodeId)) return false;
    if (record.origin?.deliveryMode !== 'chat' && !useAppStore.getState().nodes.some((node) => node.id === record.nodeId)) return false;
    claimed ??= await claim();
    current(context, signal);
    if (isNodeBusy?.(claimed.canvasId, claimed.nodeId)) return false;
    if (claimed.origin?.deliveryMode === 'chat') {
      const { commitNativeMediaMessageDelivery } = await import('../../indexedDb/nativeMediaDelivery');
      current(context, signal);
      await commitNativeMediaMessageDelivery(claimed, files[0].relativePath, { signal });
    } else {
      committing = { artifactId: `native-media-${claimed.operationId}`, relativePath: files[0].relativePath, rootRef: claimed.resultRootRef };
      await useAppStore.getState().commitNativeMediaResult(claimed, files[0].relativePath, context, signal,
        adoptSavedImage ? 'adopt-saved-image' : savedVideo ? 'adopt-saved-comfy-video' : undefined);
      restoreSaving = undefined;
    }
    // 聊天视图投影失败不把已经提交的原回执误报为未交付。
    try { const { projectNativeMediaMessages } = await import('./nativeMediaMessages'); await projectNativeMediaMessages(); }
    catch { /* 完成回执和画布已提交，后续打开原对话再水化展示。 */ }
    return true;
  })().finally(() => {
    restoreSaving?.();
    unsubscribe(); externalSignal?.removeEventListener('abort', abort); controller.abort();
    if (deliveries.get(key) === work) deliveries.delete(key);
  });
  deliveries.set(key, work); return work;
}

/** 只等待释放操作时已排队的本机投递。统计不启动补存、远端查询或生成，也不采用旧节点上的成功图。 */
export async function readSettledBatchDelivery(context: CanvasContext, nodeId: string, operationId: string) {
  const queue = queues.get(`${context.projectId}/${context.canvasId}/${context.runtimeEpoch}`);
  if (queue && (queue.readingLocal || queue.repeat)) {
    await new Promise<void>((resolve) => queue.localWaiters.add(resolve));
  }
  current(context);
  const record = await readAvailableNativeMediaTask(context.projectId, context.canvasId, operationId);
  current(context);
  if (!record || record.operationId !== operationId || !sameCanvas(record, context) || record.nodeId !== nodeId
    || record.status !== 'delivered' || record.origin?.deliveryMode === 'chat') return;
  const state = useAppStore.getState();
  const target = state.nodes.find((node) => node.id === nodeId)?.data;
  if (target?.status !== 'success' || target.artifactId !== nativeMediaOutputArtifactId(operationId, 0)) return;
  return { partial: describeNativeMediaRecovery(record).partial, revision: state.getCurrentRevision() };
}

/** 事件驱动、同画布串行；Store普通更新不会触发扫描，忙节点只等真实释放事件再试。 */
export function resumeNativeMediaLocalResults(canvasId: string, options: NativeMediaAutoDeliveryOptions = {}): Promise<void> {
  const context = captureLegacyCanvasContext(useAppStore.getState());
  if (!context || context.modelGeneration !== 1 || context.canvasId !== canvasId) return Promise.resolve();
  const key = `${context.projectId}/${canvasId}/${context.runtimeEpoch}`;
  const existing = queues.get(key);
  if (existing) {
    existing.repeat = true;
    existing.allowOriginalCccTaskQuery ||= options.allowOriginalCccTaskQuery === true;
    existing.queryProtocol ??= options.queryProtocol;
    if (!options.nodeId) existing.nodes = null; else existing.nodes?.add(options.nodeId);
    return existing.promise;
  }
  const queue: DeliveryQueue = { repeat: false, nodes: options.nodeId ? new Set([options.nodeId]) : null,
    allowOriginalCccTaskQuery: options.allowOriginalCccTaskQuery === true, queryProtocol: options.queryProtocol,
    readingLocal: true, localWaiters: new Set(), promise: Promise.resolve() };
  const finishLocal = () => {
    for (const resolve of queue.localWaiters) resolve();
    queue.localWaiters.clear();
  };
  const controller = new AbortController();
  const unsubscribe = useAppStore.subscribe(() => { if (!isProjectExpectedContextCurrent(context, useAppStore.getState(), { checkCanvasRevision: false })) controller.abort(); });
  const attemptedProtocols = new Set<string>();
  const attemptedComfyVideos = new Set<string>();
  const deliverCached = async (record: NativeMediaTaskRecord, query?: OriginalQuery) => {
    let deliveryError: unknown;
    const delivered = await deliverNativeMediaCachedResult(record.operationId, context, controller.signal, options.isNodeBusy, query, options.showPausedProtocol)
      .catch((error) => { deliveryError = error; return false; });
    if (delivered) options.onDelivered?.(context, record.nodeId, record.operationId);
    else if (hasSavedProviderVideo(record)) await projectStopped(record, deliveryError);
    return delivered;
  };
  const projectStopped = (record: NativeMediaTaskRecord, error?: unknown) => {
    const status = useAppStore.getState().nodes.find((node) => node.id === record.nodeId)?.data.status;
    return status === 'loading' || status === 'idle' && (hasBoundProtocolTask(record) || hasSavedProviderVideo(record))
      ? projectNativeMediaStoppedState(record.operationId, context, { ...options, error }).catch(() => false) : Promise.resolve(false);
  };
  queue.promise = (async () => {
    do {
      queue.repeat = false;
      queue.readingLocal = true;
      const nodes = queue.nodes; queue.nodes = new Set();
      current(context, controller.signal);
      const records = await listNativeMediaTasks(context.projectId, { canvasId, statuses: autoDeliveryStates,
        nodeIds: nodes ?? undefined, signal: controller.signal });
      const originalQueries: NativeMediaTaskRecord[] = [];
      for (const record of records) {
        current(context, controller.signal);
        if (!sameCanvas(record, context) || nodes && !nodes.has(record.nodeId)
          || options.isNodeBusy?.(canvasId, record.nodeId)) continue;
        if (!ACTIVE_NATIVE_MEDIA_STATES.includes(record.status)) {
          if (record.status === 'failed') await projectStopped(record);
          continue;
        }
        if (isComfyVideoWorkflow(record) && !completeLocalSet(record)) {
          if (!attemptedComfyVideos.has(record.operationId)) originalQueries.push(record);
          continue;
        }
        if (isSavedComfyVideo(record)) {
          if (attemptedComfyVideos.has(record.operationId)) continue;
          attemptedComfyVideos.add(record.operationId);
          await deliverCached(record);
          continue;
        }
        // 优先全部本机缓存，慢的服务商查询不能挡住同画布已有结果。
        // 已有完整本机视频时，验件或回填失败也不能再排队查询、下载同一份产物。
        if (await deliverCached(record) || hasSavedProviderVideo(record)) continue;
        if (record.category === 'image' && completeLocalSet(record)) {
          await projectStopped(record);
          continue;
        }
        if (record.recovery?.kind === 'general-protocol') {
          // 在同画布的其他查询结束前，已知任务也提供手动续查入口。
          await projectStopped(record);
          if (queue.queryProtocol && hasBoundProtocolTask(record) && !attemptedProtocols.has(record.operationId)) originalQueries.push(record);
        } else if (queue.allowOriginalCccTaskQuery && record.status === 'submitted' && record.remoteTaskId) originalQueries.push(record);
        else await projectStopped(record);
      }
      queue.readingLocal = false;
      if (!queue.repeat) finishLocal();
      for (const [ordinal, query] of originalQueries.entries()) {
        current(context, controller.signal);
        if (queue.repeat) {
          // 先处理新就绪缓存，再继续未查询的原任务；不能被另一节点的释放事件丢掉。
          for (const remaining of originalQueries.slice(ordinal)) queue.nodes?.add(remaining.nodeId);
          break;
        }
        let queryError: unknown;
        if (query.recovery?.kind === 'general-protocol') {
          if (options.isNodeBusy?.(canvasId, query.nodeId)) continue;
          attemptedProtocols.add(query.operationId);
          await queue.queryProtocol?.(query, context, controller.signal).catch((error) => { queryError = error; });
        } else if (isComfyVideoWorkflow(query)) {
          if (completeLocalSet(query)) continue;
          attemptedComfyVideos.add(query.operationId);
          if (await deliverCached(query, 'retained-comfy-video')) continue;
        } else if (await deliverCached(query, 'ccc')) continue;
        await projectStopped(query, queryError);
      }
    } while (queue.repeat && !controller.signal.aborted);
  })().finally(() => { finishLocal(); unsubscribe(); controller.abort(); if (queues.get(key) === queue) queues.delete(key); });
  queues.set(key, queue); return queue.promise;
}
