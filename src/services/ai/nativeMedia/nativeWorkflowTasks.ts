/** 新项目工作流始终续取原任务；适配器提供真实提交，回执、查询与完整产物交付由此统一。 */
import { useAppStore, type AppState } from '../../../store/useAppStore';
import { isCharacterImageTaskContext } from '../../characterImageTaskContext';
import type { MediaKind, NativeMediaLocalOutput, NativeMediaSubmissionPreparation } from '../../../types/media';
import type { CloudWorkflowOutput } from '../../../types/workflowApi';
import type { NativeMediaTaskRecord } from '../../indexedDb/nativeMediaTaskRepository';
import { prepareNativeMediaTask, claimNativeMediaRecovery, isNativeMediaLeaseCurrent, listNativeMediaTasks, normalizeNativeMediaProviderBase, recordNativeMediaSubmission } from '../../indexedDb/nativeMediaTaskRepository';
import { captureLegacyCanvasContext, isProjectExpectedContextCurrent } from '../../projectExecutionContext';
import { captureNativeVideoSubmissionBaseline, assertNativeVideoSubmissionInput, isNativeVideoSubmissionGuard } from './nativeVideoSubmission';
import { nativeWorkflowDigest } from './nativeWorkflowExecution';
import { createNativeWorkflowReceipt, beginNativeWorkflowSubmission, retainNativeWorkflowSubmission, sealNativeWorkflowSubmissions,
  isNativeWorkflowReceiptFor, readNativeWorkflowReceipt, retainNativeWorkflowTaskOutputs, retainNativeWorkflowSyncOutputs,
  nativeWorkflowSummary, DYNAMIC_COMFY_WORKFLOW_MODEL_REF,
  type NativeWorkflowDescriptor, type NativeWorkflowReceipt, type NativeWorkflowTask } from '../../indexedDb/nativeWorkflowRepository';
import { retainNativeMediaOutputs } from '../../indexedDb/nativeMediaCollectionRepository';
import { isSavedComfyVideo, nativeMediaLocalOutputs } from './nativeMediaCollection';
import { NativeMediaResultMissingError, readNativeMediaLocalResult } from './nativeMediaLocalResult';
import { persistNativeMediaResult } from './nativeMediaResultPersistence';
import { PollTaskFailedError } from '../../pollTask';
import { getHttpResponseError } from '../httpUtils';
import { createMediaDownloadAccess } from '../mediaDownloadAccess';
import { isSafeNativeProtocolTaskId, validateNativeProtocolContext } from './nativeProtocolContext';
import { COMFY_AUDIO_OUTPUT_KINDS, findComfyOutputFile, findComfyOutputFiles, buildComfyFileUrl, type ComfyOutputFile, type ComfyOutputs } from '../../comfyWorkflow/comfyOutputs';
import { maybeAutoReleaseComfyMemory } from '../../comfyWorkflow/comfyMemory';
import { withComfyQueryTimeout } from '../../comfyWorkflow/comfyQuery';
import { ComfyExecutionFailedError, getComfyRecoverableQueryMessage } from '../../comfyWorkflow/comfyPolling';
import type { WorkflowDefinition } from '../../../types';
import type { MediaDownloadAccess } from '../../../types/aiTypes';
import type { CanvasContext } from '../../../types/project';

export { listNativeWorkflowRetainedOutputs } from '../../indexedDb/nativeWorkflowRepository';
export { nativeWorkflowDigest, isNativeWorkflowExecution } from './nativeWorkflowExecution';
export const isNativeWorkflowTask = (record: NativeMediaTaskRecord) => record.recovery?.kind === 'workflow';
function pending(record: NativeMediaTaskRecord, queryError?: unknown): Error {
  const { operationId, localResults, remoteTaskId, status } = record;
  const cloudVideo = record.category === 'video' && record.providerConfigId !== 'comfyui';
  const queryMessage = cloudVideo ? undefined : getComfyRecoverableQueryMessage(queryError);
  const error = new Error(`${queryMessage ? `${queryMessage} ` : ''}工作流原操作 ${operationId} 已保留，请在原画布继续查询；提交未知不会重新生成。`,
    cloudVideo && queryError !== undefined ? { cause: queryError } : undefined);
  error.name = 'NativeMediaTaskPending';
  return Object.assign(error, { nativeOperationId: operationId, localResultAvailable: !!localResults?.length,
    remoteTaskKnown: status === 'submitted' && !!remoteTaskId });
}
function delivered(operationId: string): never {
  const error = new Error('原工作流全部已确认产物已保存并交付'); error.name = 'NativeMediaTaskDelivered';
  Object.assign(error, { nativeOperationId: operationId }); throw error;
}
function releaseTerminalComfyMemory(baseUrl: string): void {
  const policy = useAppStore.getState().config.comfyMemoryPolicy;
  if (policy && policy !== 'smart') {
    void withComfyQueryTimeout((signal) => maybeAutoReleaseComfyMemory(baseUrl, policy, signal)).catch(() => {});
  }
}
async function currentRecord(projectId: string, operationId: string): Promise<NativeMediaTaskRecord> {
  const record = (await listNativeMediaTasks(projectId, { operationId })).find((item) => item.operationId === operationId);
  if (!record) throw new Error('原工作流回执不存在，未重新生成'); return record;
}

/** 用户停止等待后，以原回执和确证的远端终态释放节点，保留未知提交和已经完成的产物。 */
export async function cancelNativeWorkflowNodeTask(context: CanvasContext, nodeId: string, operationId?: string, reason?: 'node-deleted') {
  // 删除时调用方持有原画布的节点运行槽。切换项目后只处理这份回执，不操作新画布。
  const deleting = reason === 'node-deleted';
  const assertCurrent = () => {
    if (!deleting && !isProjectExpectedContextCurrent(context, useAppStore.getState(), { checkCanvasRevision: false })) {
      throw new DOMException('原画布已切换', 'AbortError');
    }
  };
  const records = await listNativeMediaTasks(context.projectId, { canvasId: context.canvasId, nodeIds: new Set([nodeId]), operationId,
    statuses: ['prepared', 'submitted', 'outcome-unknown'] });
  assertCurrent();
  const original = records.find((row) => row.projectEpoch === context.projectEpoch && row.canvasEpoch === context.canvasEpoch
    && row.episodeId === context.episodeId && row.origin?.deliveryMode !== 'chat');
  if (deleting && (original?.providerConfigId !== 'comfyui' || original.recovery?.kind !== 'workflow')) return;
  if (!original || original.recovery?.kind !== 'workflow') return original;
  let record = original;
  let receipt = await readNativeWorkflowReceipt(record);
  assertCurrent();
  if (!receipt) {
    if (record.status !== 'prepared') return record;
    await recordNativeMediaSubmission(record, record.lease, { notStarted: true });
    return;
  }
  if (deleting && receipt.descriptor.adapter !== 'comfyui') return;
  if (!isNativeWorkflowReceiptFor(receipt, record)) return record;
  if (record.localResult || record.localResults?.length || receipt.syncOutputs) return deleting ? undefined : record;
  if (receipt.submissions.some((slot) => slot.state === 'prepared')) {
    ({ record, receipt } = await sealNativeWorkflowSubmissions(record, context));
    if (record.status === 'failed') return;
  }

  if (deleting && record.status === 'submitted'
    && !receipt.tasks.some((task) => task.state === 'submitted' && !task.comfyOutputFiles)) return;
  const { descriptor } = receipt;
  try { await assertWorkflowContract(descriptor); } catch { return record; }
  let cancelTask: (taskId: string) => Promise<boolean>;
  if (descriptor.adapter === 'comfyui') {
    const { cancelComfyPrompt } = await import('../../comfyWorkflow/comfyWorkflowService');
    cancelTask = (taskId) => /^[A-Za-z0-9_-]{1,160}$/.test(taskId)
      ? cancelComfyPrompt(descriptor.providerBase, taskId, true) : Promise.resolve(false);
  } else if (descriptor.adapter === 'runninghub-workflow') {
    const [{ cancelRunningHubWorkflowTask }, { runningHubConnection }, { runningHubSiteId }] = await Promise.all([
      import('../providers/runninghubWorkflow'), import('../../workflowExecutionService'), import('../../runninghubSiteCredentials'),
    ]);
    const connection = runningHubConnection(useAppStore.getState().config.providers, 'runninghub', runningHubSiteId(descriptor.providerBase));
    if (normalizeNativeMediaProviderBase(connection.baseUrl) !== descriptor.providerBase) return record;
    cancelTask = async (taskId) => /^\d{1,30}$/.test(taskId) && await cancelRunningHubWorkflowTask(connection, taskId) === 'ended';
  } else return record;

  let unconfirmed = record.status === 'outcome-unknown';
  for (const task of receipt.tasks) {
    if (task.state === 'completed' || task.comfyOutputFiles) continue;
    assertCurrent();
    if (deleting && !await isNativeMediaLeaseCurrent(record)) return record;
    if (task.state === 'failed' || await cancelTask(task.taskId).catch(() => false)) {
      assertCurrent();
      ({ record } = await retainNativeWorkflowTaskOutputs(record, task.taskId, { failed: true }));
    } else unconfirmed = true;
  }
  if (deleting) return unconfirmed ? record : undefined;
  return record.status === 'failed' ? undefined : record;
}
type RetainedWorkflowOutput = { file: NativeMediaLocalOutput; missing: boolean };
async function saveOutputs(record: NativeMediaTaskRecord, outputs: readonly CloudWorkflowOutput[], signal?: AbortSignal,
  assertCurrent?: () => void, mediaDownloadAccess?: MediaDownloadAccess, taskId?: string,
  retained?: readonly RetainedWorkflowOutput[]): Promise<NativeMediaLocalOutput[]> {
  if (!outputs.length || outputs.length > 128) throw new Error('原工作流产物集合为空或超过上限，未截断交付');
  const files: NativeMediaLocalOutput[] = [];
  // 回执把首个匹配类型的产物置顶。还原原序号后只补取已确认缺失的文件。
  const previous = retained?.slice();
  if (previous) {
    const first = outputs.findIndex((output) => output.kind === record.category);
    if (first < 0 || previous.length !== outputs.length) throw new Error('原工作流候选集合已变化');
    const [primary] = previous.splice(0, 1);
    previous.splice(first, 0, primary);
    if (previous.some(({ file }, i) => file.category !== outputs[i].kind)) throw new Error('原工作流候选顺序已变化');
  }
  // 同步返回的字节须先归入原根；其余查询可取消并按原taskID重查，不向另一集投递。
  for (const output of outputs) {
    if (taskId) { signal?.throwIfAborted(); assertCurrent?.(); }
    const kept = previous?.[files.length];
    if (kept && !kept.missing) { files.push(kept.file); continue; }
    const label = output.kind === 'image' ? record.namedRootImageLabel : output.kind === 'video' ? record.namedRootVideoLabel : undefined;
    const video = output.kind === 'video' && record.providerConfigId !== 'comfyui';
    const assertStorageCurrent = video && taskId ? async () => {
      assertCurrent?.();
      if (!await isNativeMediaLeaseCurrent(record)) throw new Error('原工作流视频任务已变化，原回执保留');
      assertCurrent?.();
    } : assertCurrent;
    const retryVideoDownload = video && !taskId ? { signal, assertCurrent } : video;
    files.push(await persistNativeMediaResult(output.url, record.canvasId, { category: output.kind, namedRootVideo: record.namedRootVideo,
      candidate: { record, taskId, ordinal: files.length },
      namedRootImage: Boolean(record.namedRootImageLabel), label: label || '原工作流产物', missingFileMessage: '原工作流产物尚未完整保存，可继续查询原任务',
      ...(output.kind === 'video' ? { retryVideoDownload } : {}),
      ...(taskId ? { signal, assertCurrent: assertStorageCurrent } : {}), mediaDownloadAccess }));
  }
  const first = files.findIndex((file) => file.category === record.category);
  if (first < 0) throw new Error('原工作流没有请求类型的产物');
  return first === 0 ? files : [files[first], ...files.filter((_, index) => index !== first)];
}

export async function submitNativeWorkflowTask(input: {
  nodeId?: string; descriptor: NativeWorkflowDescriptor; requestMaterial: unknown; count?: number; synchronous?: boolean;
  signal?: AbortSignal; beforeSubmit?: () => void | Promise<void>;
  mediaDownloadAccess?: MediaDownloadAccess;
  /** 只在当前调用内过滤服务商错误回显；不进入回执或请求摘要。 */
  secretValues?: readonly string[];
  submit: (index: number, signal: AbortSignal | undefined, received: (taskId: string, recoveryContext?: Record<string, unknown>) => Promise<void>) => Promise<{
    taskId?: string; outputs?: CloudWorkflowOutput[]; recoveryContext?: Record<string, unknown> }>;
  isDefinitiveFailure?: (error: unknown) => boolean;
}): Promise<never> {
  if (isCharacterImageTaskContext(input.beforeSubmit)) {
    const { executeCharacterWorkflow } = await import('../../characterImageTaskRecovery');
    return executeCharacterWorkflow(input.beforeSubmit, input);
  }
  const context = captureLegacyCanvasContext(useAppStore.getState());
  if (!context || context.modelGeneration !== 1 || !input.nodeId || !isNativeVideoSubmissionGuard(input.beforeSubmit)) throw new Error('工作流缺少原生画布提交守卫，未提交生成');
  const descriptor = structuredClone(input.descriptor), count = input.count ?? 1;
  if (descriptor.dynamic && (count !== 1 || input.synchronous)) throw new Error('动态 ComfyUI 工作流只支持单次异步提交');
  descriptor.providerBase = normalizeNativeMediaProviderBase(descriptor.providerBase);
  await assertWorkflowContract(descriptor);
  await input.beforeSubmit?.(); input.signal?.throwIfAborted();
  let preparation: NativeMediaSubmissionPreparation | undefined = await useAppStore.getState().beginNativeMediaSubmissionPreparation(context);
  try {
  const baseline = await captureNativeVideoSubmissionBaseline(context, input.nodeId, undefined, 'media-input-v3', { preparedReferences: true, preparation });
  let record = await prepareNativeMediaTask({ context, operationId: crypto.randomUUID(), nodeId: input.nodeId,
    providerConfigId: descriptor.connectionId, providerBase: descriptor.providerBase, category: descriptor.category,
    submissionKind: input.synchronous ? 'sync' : 'async', fingerprintScheme: 'media-input-v3',
    modelRef: descriptor.dynamic ? DYNAMIC_COMFY_WORKFLOW_MODEL_REF : `workflow/${descriptor.workflowId ?? descriptor.modelId ?? descriptor.adapter}`,
    protocolDigest: descriptor.digest, requestFingerprint: await nativeWorkflowDigest(input.requestMaterial), inputFingerprint: baseline.inputFingerprint,
    sourceCanvasRevision: baseline.canvasRevision, recovery: { kind: 'workflow', workflowId: descriptor.workflowId,
      modelId: descriptor.modelId, serverId: descriptor.serverId, digest: descriptor.digest, expectedCount: count } });
  let receipt: NativeWorkflowReceipt;
  try { receipt = await createNativeWorkflowReceipt(record, descriptor, count); }
  catch (error) {
    await recordNativeMediaSubmission(record, record.lease, { notStarted: true }).catch(() => undefined);
    throw error;
  }
  const submissionLease = record.lease;
  let firstError: unknown;
  for (const [index, slot] of receipt.submissions.entries()) {
    let sent = false;
    try {
      // 每个真实 POST 独占短准备窗口；前一请求的网络等待期间自动保存可以继续。
      preparation ??= await useAppStore.getState().beginNativeMediaSubmissionPreparation(context);
      preparation.assertCurrent();
      input.signal?.throwIfAborted(); await input.beforeSubmit?.(); await assertNativeVideoSubmissionInput(record, context); await assertWorkflowContract(descriptor);
      ({ record, receipt } = await beginNativeWorkflowSubmission(record, slot.id, { preparation }));
      input.signal?.throwIfAborted(); await input.beforeSubmit?.(); await assertNativeVideoSubmissionInput(record, context); await assertWorkflowContract(descriptor);
      const received = async (taskId: string, recoveryContext?: Record<string, unknown>) => {
        const currentKey = useAppStore.getState().config.providers[descriptor.connectionId]?.apiKey ?? '';
        if (!isSafeNativeProtocolTaskId(taskId, [...(input.secretValues ?? []), currentKey])) throw new Error('原工作流未返回可安全保存的任务身份，请在平台核对');
        if (recoveryContext) validateNativeProtocolContext(recoveryContext);
        ({ record, receipt } = await retainNativeWorkflowSubmission(record, slot.id, { taskId, recoveryContext }));
      };
      // 合同、输入与耐久意图的异步核验后，再核对原始守卫，防止切集窗口落在最后一次 await 中。
      await input.beforeSubmit?.(); input.signal?.throwIfAborted();
      preparation.assertCurrent(); preparation.release(); preparation = undefined;
      sent = true;
      const result = await input.submit(index, input.signal, received);
      if (result.taskId && receipt.submissions[index].state !== 'submitted') await received(result.taskId, result.recoveryContext);
      if (input.synchronous) {
        if (result.taskId || !result.outputs?.length) throw new Error('同步工作流未返回完整产物，不伪造远端任务 ID');
        const files = await saveOutputs(record, result.outputs, input.signal, () => {
          if (!isProjectExpectedContextCurrent(context, useAppStore.getState(), { checkCanvasRevision: false })) {
            throw new Error('原画布已切换，原工作流回执及产物保留');
          }
        }, input.mediaDownloadAccess);
        ({ record, receipt } = await retainNativeWorkflowSyncOutputs(record, slot.id, files));
        record = await retainNativeMediaOutputs(record, files);
      } else if (!result.taskId) throw new Error('工作流未返回原任务 ID，请到平台核对');
    } catch (error) {
      firstError = error;
      const knownId = error instanceof Error && (error as Error & { nativeTaskId?: unknown }).nativeTaskId;
      if (isSafeNativeProtocolTaskId(knownId, [...(input.secretValues ?? []), useAppStore.getState().config.providers[descriptor.connectionId]?.apiKey ?? ''])
        && receipt.submissions[index].state === 'unknown') {
        ({ record, receipt } = await retainNativeWorkflowSubmission(record, slot.id, { taskId: knownId }));
      } else if (!sent || input.isDefinitiveFailure?.(error) || getHttpResponseError(error)?.definitiveFailure === true) {
        ({ record, receipt } = await retainNativeWorkflowSubmission(record, slot.id, sent ? { failed: true } : { notStarted: true }).catch(() => ({ record, receipt })));
      }
      break;
    } finally {
      preparation?.release(); preparation = undefined;
    }
  }
  if (record.status === 'delivered') return delivered(record.operationId);
  if (record.status === 'reviewed' || record.lease !== submissionLease) throw pending(record);
  if (record.status !== 'submitted' || !input.synchronous) {
    ({ record, receipt } = await sealNativeWorkflowSubmissions(record, context));
  }
  if (record.status === 'failed') throw firstError ?? new Error('工作流提交均已明确失败，原回执保留');
  if (record.status !== 'outcome-unknown') {
    try { await resumeNativeWorkflowTask(record.operationId, input.signal); }
    catch (error) { firstError = error; }
    record = await currentRecord(record.ownerProjectId, record.operationId);
    if (record.status === 'delivered') return delivered(record.operationId);
    if (record.status === 'failed') throw firstError ?? new Error('原工作流任务均已失败');
  }
  throw pending(record, firstError);
  } finally { preparation?.release(); }
}

async function matchesNativeWorkflowDigest(descriptor: NativeWorkflowDescriptor, workflow: WorkflowDefinition | undefined): Promise<boolean> {
  if (descriptor.adapter === 'runninghub-model') {
    const { getRunningHubModel } = await import('../providers/runninghubModelManifest');
    const definition = getRunningHubModel(descriptor.modelId);
    return !!definition && descriptor.digest === await nativeWorkflowDigest(['runninghub-model-v1', definition, descriptor.category]);
  }
  if (!workflow) return false;
  const material = descriptor.adapter === 'comfyui' ? ['comfyui-native-media-v1', workflow.id, workflow.fileContent, workflow.serverId, descriptor.category]
    : descriptor.adapter === 'runninghub-workflow' ? ['runninghub-workflow-v1', workflow.id, workflow.runninghub, descriptor.category]
      : ['workflow-api-v1', workflow.id, workflow.workflowApi];
  return descriptor.digest === await nativeWorkflowDigest(material);
}

async function resolveOriginalRunningHubConnection(descriptor: NativeWorkflowDescriptor,
  state: Pick<AppState, 'config'>, invalidConnection: string) {
  const { runningHubConnection } = await import('../../workflowExecutionService');
  const { runningHubSiteId } = await import('../../runninghubSiteCredentials');
  const { connectionId, providerBase } = descriptor;
  if (connectionId !== 'runninghub' && connectionId !== 'runninghub-model') throw new Error(invalidConnection);
  return runningHubConnection(state.config.providers, connectionId, runningHubSiteId(providerBase));
}

export async function assertWorkflowContract(descriptor: NativeWorkflowDescriptor): Promise<void> {
  if (descriptor.dynamic) {
    if (descriptor.adapter !== 'comfyui' || descriptor.connectionId !== 'comfyui' || descriptor.workflowId !== undefined
      || descriptor.modelId !== undefined || descriptor.outputNodeIds !== undefined) throw new Error('动态 ComfyUI 工作流合同无效');
    const { resolveComfyServerSelection } = await import('../../comfyWorkflow/comfyServers');
    // 动态工作流提交后只按原服务器和任务 ID 续查，无需保存生成请求。
    const { baseUrl } = resolveComfyServerSelection(descriptor.serverId);
    if (normalizeNativeMediaProviderBase(baseUrl) !== descriptor.providerBase) throw new Error('原 ComfyUI 服务器地址已变化，原任务保留');
    return;
  }
  const state = useAppStore.getState(), workflow = descriptor.workflowId ? state.workflows.find((item) => item.id === descriptor.workflowId) : undefined;
  if (descriptor.adapter === 'muse-webview') {
    const { MUSE_BASE_URL, MUSE_IMAGE_MODEL, MUSE_VIDEO_MODEL } = await import('../museModels');
    const connection = state.config.providers.muse;
    if (!connection || (connection.catalogId ?? 'muse') !== 'muse' || descriptor.connectionId !== 'muse'
      || !['image', 'video'].includes(descriptor.category) || descriptor.providerBase !== MUSE_BASE_URL
      || descriptor.modelId !== (descriptor.category === 'image' ? MUSE_IMAGE_MODEL : MUSE_VIDEO_MODEL)
      || descriptor.digest !== await nativeWorkflowDigest(['muse-webview-v1', descriptor.category, descriptor.modelId])) {
      throw new Error('原 Muse 连接或生成合同已变化，未提交或重发任务');
    }
    return;
  }
  const isRunningHubModel = descriptor.adapter === 'runninghub-model';
  if (!isRunningHubModel && !workflow) throw new Error('原工作流已移除，未提交生成');
  if (!await matchesNativeWorkflowDigest(descriptor, workflow)) {
    throw new Error(isRunningHubModel ? '原模型合同已变化，未提交生成' : '原工作流合同已变化，未提交生成');
  }
  let base: string;
  if (descriptor.adapter === 'comfyui') { const { comfyBaseUrlFor } = await import('../../comfyWorkflow/comfyServers'); base = comfyBaseUrlFor(descriptor.workflowId); }
  else if (descriptor.adapter === 'workflow-api') {
    const { workflowApiConnection } = await import('../../workflowApi/workflowApiAdapter'); base = workflowApiConnection(state.config.providers[descriptor.connectionId], workflow?.workflowApi || undefined).baseUrl;
  } else {
    base = (await resolveOriginalRunningHubConnection(descriptor, state, '原连接身份不匹配')).baseUrl;
  }
  if (normalizeNativeMediaProviderBase(base) !== descriptor.providerBase) throw new Error('原工作流服务地址已变化，未提交生成');
}

export async function queryNativeWorkflowOriginal(descriptor: NativeWorkflowDescriptor, task: Pick<NativeWorkflowTask, 'taskId' | 'recoveryContext' | 'comfyOutputFiles'>,
  operationId: string, signal: AbortSignal, retainComfyFiles?: (files: ComfyOutputFile[]) => Promise<void>): Promise<CloudWorkflowOutput[]> {
  const state = useAppStore.getState();
  if (descriptor.adapter === 'muse-webview') {
    await assertWorkflowContract(descriptor);
    if (descriptor.category !== 'image' && descriptor.category !== 'video') throw new Error('原 Muse 任务类型无效');
    const { queryMuseTask } = await import('../../museService');
    return [{ kind: descriptor.category, url: await queryMuseTask(task.taskId, descriptor.category, signal) }];
  }
  const workflow = descriptor.workflowId ? state.workflows.find((item) => item.id === descriptor.workflowId) : undefined;
  if (descriptor.adapter === 'comfyui') {
    if (descriptor.category === 'video' && task.comfyOutputFiles?.length) {
      const { resolveComfyServerSelection } = await import('../../comfyWorkflow/comfyServers');
      if (normalizeNativeMediaProviderBase(resolveComfyServerSelection(descriptor.serverId).baseUrl) !== descriptor.providerBase) {
        throw new Error('原 ComfyUI 服务器地址已变化，原任务保留');
      }
    } else if (descriptor.dynamic) await assertWorkflowContract(descriptor);
    else {
      const { comfyBaseUrlFor } = await import('../../comfyWorkflow/comfyServers');
      if (!workflow || !await matchesNativeWorkflowDigest(descriptor, workflow)
        || normalizeNativeMediaProviderBase(comfyBaseUrlFor(workflow.id)) !== descriptor.providerBase) throw new Error('原 ComfyUI 工作流或服务已变化，原任务保留');
    }
    let files = task.comfyOutputFiles;
    if (!files) {
      const { pollComfyHistory } = await import('../../comfyWorkflow/comfyPolling');
      files = await pollComfyHistory(descriptor.providerBase, task.taskId, '原 ComfyUI 任务尚未取回', (outputs) => {
        if (!descriptor.dynamic) return nativeComfyOutputFiles(outputs, descriptor.category);
        const kinds = descriptor.category === 'audio' ? COMFY_AUDIO_OUTPUT_KINDS : [descriptor.category];
        const first = findComfyOutputFile(outputs, kinds);
        return first ? [first] : null;
      }, signal);
      await retainComfyFiles?.(files);
    }
    return files.map((file) => ({ url: buildComfyFileUrl(descriptor.providerBase, file), kind: descriptor.category }));
  }
  if (descriptor.adapter === 'runninghub-model' || descriptor.adapter === 'runninghub-workflow') {
    const connection = await resolveOriginalRunningHubConnection(descriptor, state, '原 RunningHub 连接身份无效');
    if (normalizeNativeMediaProviderBase(connection.baseUrl) !== descriptor.providerBase) throw new Error('原 RunningHub 站点已变化');
    if (descriptor.adapter === 'runninghub-model') {
      if (!await matchesNativeWorkflowDigest(descriptor, workflow)) throw new Error('原 RunningHub 模型合同已变化');
      const { queryRunningHubModel } = await import('../providers/runninghubMedia');
      return queryRunningHubModel(connection, [task.taskId], descriptor.category, signal);
    }
    if (!workflow?.runninghub || !await matchesNativeWorkflowDigest(descriptor, workflow)) throw new Error('原 RunningHub 工作流合同已变化');
    const { queryRunningHubWorkflow } = await import('../providers/runninghubWorkflow');
    return queryRunningHubWorkflow(connection, task.taskId, descriptor.category, descriptor.outputNodeIds, signal);
  }
  if (!workflow?.workflowApi || !await matchesNativeWorkflowDigest(descriptor, workflow)) throw new Error('原工作流 API 合同已变化');
  const manifest = workflow.workflowApi;
  const { workflowApiConnection, queryWorkflowApiTask } = await import('../../workflowApi/workflowApiAdapter');
  const connection = workflowApiConnection(state.config.providers[descriptor.connectionId], manifest);
  if (normalizeNativeMediaProviderBase(connection.baseUrl) !== descriptor.providerBase) throw new Error('原工作流 API 地址已变化');
  let poll: import('../../../types/aiTypes').ResolvedModelProtocolPoll | undefined;
  if (manifest.version === 2) {
    const { parseModelExecutionProtocol } = await import('../modelProtocol');
    const { resolvePoll } = await import('../modelProtocolPoll');
    const { resolveNativeProtocolContext } = await import('./nativeModelProtocolTask');
    const protocol = parseModelExecutionProtocol(manifest.protocol);
    if (!protocol.poll) throw new Error('原异步工作流查询合同缺失');
    poll = resolvePoll(connection.baseUrl, protocol.poll, protocol.auth, resolveNativeProtocolContext(protocol, task.taskId, task.recoveryContext));
  }
  return queryWorkflowApiTask(connection, task.taskId, { version: 1, adapter: manifest.adapter, attemptId: operationId,
    workflowId: workflow.id, remoteWorkflowId: manifest.workflowId, origin: new URL(connection.baseUrl).origin, state: 'disconnected',
    ...(manifest.version === 2 ? { manifest, poll } : {}) }, signal);
}
export function nativeComfyOutputFiles(outputs: ComfyOutputs, category: MediaKind): ComfyOutputFile[] | null {
  const files = findComfyOutputFiles(outputs, category === 'audio' ? COMFY_AUDIO_OUTPUT_KINDS : [category]);
  if (!files.length) return null;
  if (files.length > 128) throw new Error('ComfyUI 产物超过上限，未截断交付');
  return files;
}
async function workflowDownloadAccess(descriptor: NativeWorkflowDescriptor): Promise<MediaDownloadAccess | undefined> {
  if (descriptor.adapter === 'comfyui' || descriptor.adapter === 'muse-webview') return undefined;
  if (descriptor.adapter !== 'workflow-api') return createMediaDownloadAccess(descriptor.connectionId, descriptor.providerBase, { type: 'bearer' });
  const workflow = useAppStore.getState().workflows.find((item) => item.id === descriptor.workflowId);
  if (!workflow?.workflowApi) throw new Error('原工作流 API 下载合同缺失');
  const { parseModelExecutionProtocol } = await import('../modelProtocol');
  const auth = workflow.workflowApi.version === 2 ? parseModelExecutionProtocol(workflow.workflowApi.protocol).auth : { type: 'header' as const, name: 'Authorization', prefix: '' };
  return createMediaDownloadAccess(descriptor.connectionId, descriptor.providerBase, auth);
}
interface RetainedComfyVideoDelivery {
  expected: Pick<NativeMediaTaskRecord, 'lease' | 'revision'>;
  onSaving: () => void;
  onCommitting: (record: NativeMediaTaskRecord, path: string) => void;
}
export async function resumeNativeWorkflowTask(operationId: string, externalSignal?: AbortSignal,
  retainedVideo?: RetainedComfyVideoDelivery): Promise<void> {
  externalSignal?.throwIfAborted();
  const context = captureLegacyCanvasContext(useAppStore.getState());
  if (!context || context.modelGeneration !== 1) throw new Error('请返回原工作流画布');
  let record = await currentRecord(context.projectId, operationId), receipt = await readNativeWorkflowReceipt(record);
  externalSignal?.throwIfAborted();
  if (!receipt || !isNativeWorkflowTask(record) || record.canvasId !== context.canvasId) throw new Error('原工作流不属于当前画布');
  const comfyVideo = record.providerConfigId === 'comfyui' && record.category === 'video';
  if ((comfyVideo || receipt.descriptor.dynamic || record.modelRef === DYNAMIC_COMFY_WORKFLOW_MODEL_REF) && !isNativeWorkflowReceiptFor(receipt, record)) {
    throw new Error('原 ComfyUI 回执身份不一致，已保留原任务');
  }
  if (record.status === 'delivered') { const { projectNativeMediaMessages } = await import('./nativeMediaMessages'); await projectNativeMediaMessages(); return; }
  if (retainedVideo) {
    // 自动续存只接手身份仍吻合、已确认全部结果的原操作，绝不退回到查询或生成。
    if (record.status !== 'submitted' || record.lease !== retainedVideo.expected.lease || record.revision !== retainedVideo.expected.revision
      || !comfyVideo || receipt.descriptor.adapter !== 'comfyui'
      || record.origin?.deliveryMode === 'chat' || receipt.lateTaskIds?.length || !receipt.tasks.some((task) => task.state !== 'failed')
      || receipt.submissions.some((slot) => slot.state === 'prepared' || slot.state === 'unknown')
      || receipt.tasks.some((task) => task.state !== 'failed' && !task.outputs?.length && !task.comfyOutputFiles?.length)) throw pending(record);
  } else if (!record.localResults) {
    ({ record, receipt } = await sealNativeWorkflowSubmissions(record, context, { signal: externalSignal }));
    if (receipt.syncOutputs) record = await retainNativeMediaOutputs(record, receipt.syncOutputs);
  }
  if (record.status === 'failed') throw new Error('原工作流提交或任务均已明确失败，原回执保留');
  if (!['submitted', 'reviewed'].includes(record.status)) throw pending(record);
  record = await claimNativeMediaRecovery(operationId, context, { signal: externalSignal, expectedSubmission: retainedVideo?.expected });
  const controller = new AbortController(), abort = () => controller.abort();
  externalSignal?.addEventListener('abort', abort, { once: true }); if (externalSignal?.aborted) controller.abort();
  const assertCurrent = () => { controller.signal.throwIfAborted(); if (!isProjectExpectedContextCurrent(context, useAppStore.getState(), { checkCanvasRevision: false })) throw new Error('原画布已切换，原工作流回执及产物保留'); };
  const cloudVideo = record.category === 'video' && !comfyVideo;
  const readOutput = (file: NativeMediaLocalOutput) => cloudVideo
    ? readNativeMediaLocalResult(record.canvasId, file, { retryVideoDownload: true, signal: controller.signal, assertCurrent })
    : readNativeMediaLocalResult(record.canvasId, file);
  const unsubscribe = useAppStore.subscribe(() => { try { assertCurrent(); } catch { controller.abort(); } });
  const comfyVideoTaskIds = receipt.descriptor.adapter === 'comfyui' && record.category === 'video' && record.origin?.deliveryMode !== 'chat'
    ? new Set(receipt.tasks.map((task) => task.taskId)) : undefined;
  const markComfyVideoSaving = async () => {
    if (!comfyVideoTaskIds) return;
    if (!await isNativeMediaLeaseCurrent(record)) throw new Error('原 ComfyUI 视频任务已变化，原回执保留');
    assertCurrent();
    const store = useAppStore.getState();
    const node = store.nodes.find((item) => item.id === record.nodeId);
    if (node?.type !== 'ai-video' || node.data.role === 'source' || node.data.status !== 'loading') return;
    const progress = store.comfyNodeProgress[node.id];
    const sameCanvasProgress = progress?.projectId === record.canvasId ? progress : undefined;
    if (sameCanvasProgress && (!sameCanvasProgress.promptId || !comfyVideoTaskIds.has(sameCanvasProgress.promptId))) return;
    if (node.data.mediaTaskStage !== 'saving') store.updateNodeDataTransient(node.id, { mediaTaskStage: 'saving' });
    if (sameCanvasProgress) store.clearComfyNodeProgress(node.id, sameCanvasProgress.requestId);
  };
  try {
    assertCurrent();
    retainedVideo?.onSaving();
    if (!record.localResults) {
      for (const taskId of receipt.tasks.map((task) => task.taskId)) {
        assertCurrent(); const task = receipt.tasks.find((item) => item.taskId === taskId)!;
        if (task.state === 'failed') continue;
        let retained: RetainedWorkflowOutput[] | undefined;
        if (cloudVideo && task.outputs) {
          retained = task.outputs.map((file) => ({ file, missing: false }));
          for (const output of retained) {
            try { await readOutput(output.file); }
            catch (error) {
              assertCurrent();
              if (!(error instanceof NativeMediaResultMissingError)) throw error;
              output.missing = true;
            }
          }
          if (!retained.some((output) => output.missing)) continue;
        } else if (task.outputs) {
          try { for (const file of task.outputs) await readOutput(file); continue; }
          catch (error) { assertCurrent(); if (retainedVideo && !task.comfyOutputFiles?.length) throw error; }
        }
        try {
          const outputs = await queryNativeWorkflowOriginal(receipt.descriptor, task, receipt.operationId, controller.signal, async (comfyOutputFiles) => {
            ({ record, receipt } = await retainNativeWorkflowTaskOutputs(record, taskId, { comfyOutputFiles }));
            if (!controller.signal.aborted) releaseTerminalComfyMemory(receipt.descriptor.providerBase);
          });
          assertCurrent();
          await markComfyVideoSaving();
          const files = await saveOutputs(record, outputs, controller.signal, assertCurrent, await workflowDownloadAccess(receipt.descriptor), taskId, retained);
          if (task.outputs) {
            const signature = (values: NativeMediaLocalOutput[]) => values.map((file) => `${file.category}:${file.sha256}:${file.bytes}`).sort().join('|');
            if (signature(task.outputs) !== signature(files)) throw new Error('原平台返回了另一份候选集合，未替换已有本机产物');
            for (const file of task.outputs) await readOutput(file);
          } else ({ record, receipt } = await retainNativeWorkflowTaskOutputs(record, taskId, { outputs: files }));
        } catch (error) {
          if (!task.outputs && error instanceof PollTaskFailedError) {
            ({ record, receipt } = await retainNativeWorkflowTaskOutputs(record, taskId, { failed: true }));
            if (receipt.descriptor.adapter === 'comfyui' && !controller.signal.aborted && error instanceof ComfyExecutionFailedError) {
              releaseTerminalComfyMemory(receipt.descriptor.providerBase);
            }
            continue;
          }
          throw error;
        }
      }
      const files = receipt.tasks.flatMap((task) => task.outputs ?? []);
      if (!files.length && cloudVideo && record.status === 'failed') throw new PollTaskFailedError('原工作流任务均已明确失败，原回执保留');
      if (!files.length) throw new Error('原工作流任务均已明确失败，原回执保留');
      if (receipt.tasks.some((task) => task.state === 'submitted') || receipt.submissions.some((slot) => slot.state === 'unknown') && !receipt.uncertainAcknowledged) throw pending(record);
      const summary = nativeWorkflowSummary(receipt);
      record = await retainNativeMediaOutputs(record, files, { completion: { taskCount: receipt.tasks.length,
        failedTasks: summary.failedTasks, failedSubmissions: summary.failedSubmissions, unknownSubmissions: summary.unknownSubmissions,
        notStartedSubmissions: summary.notStartedSubmissions } });
    }
    await markComfyVideoSaving();
    const files = nativeMediaLocalOutputs(record); for (const file of files) await readOutput(file);
    assertCurrent();
    if (record.origin?.deliveryMode === 'chat') { const { commitNativeMediaMessageDelivery } = await import('../../indexedDb/nativeMediaDelivery'); await commitNativeMediaMessageDelivery(record, files[0].relativePath, { signal: controller.signal }); }
    else if (isSavedComfyVideo(record) && receipt.descriptor.adapter === 'comfyui') {
      retainedVideo?.onCommitting(record, files[0].relativePath);
      await useAppStore.getState().commitNativeMediaResult(record, files[0].relativePath, context, controller.signal, 'adopt-saved-comfy-video');
    } else await useAppStore.getState().commitNativeMediaResult(record, files[0].relativePath, context, controller.signal);
    const { projectNativeMediaMessages } = await import('./nativeMediaMessages'); await projectNativeMediaMessages().catch(() => {});
  } finally { unsubscribe(); externalSignal?.removeEventListener('abort', abort); controller.abort(); }
}
