/**
 * runninghubWorkflow — 执行 RunningHub 工作流并解析、保存产物。
 */
import { useAppStore } from '../../../store/useAppStore';
import type { MediaTaskReceipt } from '../../../types/aiTypes';
import { sameMediaReceipt, withMediaReceipt, type MediaOutputs, assertMediaQueryIdentity } from '../mediaTaskReceipt';
import type { RunningHubConnection, RunningHubMediaKind, RunningHubOutput, RunningHubWorkflowManifest } from '../../../types/runninghub';
import { resolveRunningHubParameters, runningHubFieldValue, runningHubParameterKey, validateRunningHubManifest, isRecord } from '../../runninghubWorkflowService';
import { runningHubConnection, isRunningHubWorkflow, saveCloudWorkflowOutputs, getCloudWorkflowPersistedOutput } from '../../workflowExecutionService';
import { runningHubSiteId } from '../../runninghubSiteCredentials';
import { runningHubRequest, uploadRunningHubMedia, RunningHubRequestError } from './runninghubClient';
import { RUNNINGHUB_AUDIO_OUTPUT_TYPE } from './runninghubModelResult';
import { pollTask, PollTaskFailedError } from '../../pollTask';
import { cancelNodePolling, cleanupNodePolling, completeMediaNodeTask, getPendingTasksForProject, registerNodePolling, removeFailedMediaTask, removePendingTask, savePendingTask, updatePendingTask } from '../../pollManager';
import { completeCanvasDerivation, isCanvasDerivationFresh, registerCanvasDerivation } from '../../canvasDerivationGuard';
import { resolveRunningHubInputRouting, splitRunningHubPrompt, type RunningHubInputRouting } from './runninghubWorkflowInputs';
import { resolveWorkflowSeed } from '../../workflowSeed';
import { isNativeWorkflowExecution, nativeWorkflowDigest } from '../nativeMedia/nativeWorkflowExecution';

export class RunningHubTaskFailed extends PollTaskFailedError {
  override name = 'Error';
}
export type RunningHubReferences = Partial<Record<RunningHubMediaKind, string[]>>;

/** 云适配器已保存全部产物，调用方直接使用保存结果，避免再次下载 asset URL。 */
export function getRunningHubPersistedOutput(outputs: RunningHubOutput[] | undefined, url: string) {
  return getCloudWorkflowPersistedOutput(outputs, url);
}

export async function saveRunningHubOutputs(outputs: RunningHubOutput[], projectId: string | null, label: string,
  isCurrent: () => boolean, options?: import('../../workflowExecutionService').CloudDeliveryOptions): Promise<RunningHubOutput[]> {
  return saveCloudWorkflowOutputs(outputs, projectId, label, isCurrent, 'RunningHub', options);
}

export async function buildRunningHubInputs(
  connection: RunningHubConnection,
  manifest: RunningHubWorkflowManifest,
  prompt: string,
  inputs: Record<string, string> = {},
  references: RunningHubReferences = {},
  signal?: AbortSignal,
  routing?: RunningHubInputRouting,
) {
  validateRunningHubManifest(manifest);
  const parameters = resolveRunningHubParameters(manifest.parameters);
  const mapped = new Set(parameters.map(runningHubParameterKey));
  if (Object.keys(inputs).some((key) => !mapped.has(key))) throw new Error('工作流参数已变化，请重新选择工作流并检查参数');
  // 提交前检查本轮输入；导入示例只用于普通参数，不代替提示词或未选择的素材。
  const values = parameters.map((field) => {
    const key = runningHubParameterKey(field);
    const binding = routing?.bindings.get(key);
    const type = field.source === 'value' ? (!field.sourceExplicit ? field.inputType : undefined) : field.source;
    if (field.source === 'value' && (!binding || !type)
      && !(type && routing?.nodeMode && routing.defaults?.[type] === key && !routing.mentionedTypes.has(type))) {
      const value = resolveWorkflowSeed({ ...field, name: field.fieldName, label: `C#${field.nodeId} · ${field.label}` }, inputs[key]);
      return { field, value: runningHubFieldValue(field, value === undefined ? undefined : String(value)), mediaSource: undefined };
    }
    if (binding) return { field, ...binding };
    if (!type) throw new Error('工作流输入类型不支持');
    const suppress = routing?.mentionedTypes.has(type)
      || (routing?.nodeMode && routing.defaults?.[type] !== key);
    if (suppress) return { field, value: '', mediaSource: undefined };
    if (type === 'prompt') {
      if (field.required && !prompt.trim()) throw new Error(`请填写${field.label}`);
      return { field, value: prompt, mediaSource: undefined };
    }
    const mediaSource = routing?.nodeMode
      ? references[type]?.[0]
      : references[type]?.[field.referenceIndex ?? 0];
    if (routing?.nodeMode && (references[type]?.length ?? 0) > 1) throw new Error(`默认 ${type} 输入只能接收一份素材，请用 @ 分别指定输入节点`);
    if (field.required && !mediaSource) throw new Error(`请提供${field.label}对应的参考素材`);
    return { field, value: '', mediaSource };
  });
  for (const { field, value, mediaSource } of values) {
    if (field.required && !mediaSource && (value === '' || (field.source !== 'value' && typeof value === 'string' && !value.trim()))) {
      throw new Error(`请填写${field.label}`);
    }
  }
  const uploaded = new Map<string, Awaited<ReturnType<typeof uploadRunningHubMedia>>>();
  const result = [];
  for (const { field, value, mediaSource } of values) {
    signal?.throwIfAborted();
    let fieldValue = value;
    if (field.source !== 'value' && field.source !== 'prompt' && mediaSource) {
      const cacheKey = `${field.source}:${mediaSource}`;
      let upload = uploaded.get(cacheKey);
      if (!upload) { upload = await uploadRunningHubMedia(connection, mediaSource, field.source, signal); uploaded.set(cacheKey, upload); }
      fieldValue = field.mediaFormat === 'url' ? upload.url : upload.filename;
    }
    if (field.required && fieldValue === '') throw new Error(`请填写${field.label}`);
    result.push({ nodeId: field.nodeId, fieldName: field.fieldName, fieldValue });
  }
  return result;
}

export function parseRunningHubOutputs(payload: unknown, kind: RunningHubMediaKind, outputNodeIds: string[] = []): RunningHubOutput[] {
  if (!Array.isArray(payload)) throw new Error('RunningHub 任务结果格式无效');
  const result: RunningHubOutput[] = [];
  for (const item of payload) {
    if (!isRecord(item) || typeof item.fileUrl !== 'string' || typeof item.fileType !== 'string') continue;
    let url: URL;
    try { url = new URL(item.fileUrl); } catch { continue; }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) continue;
    const type = item.fileType.toLowerCase().replace(/^\./, '');
    const mediaKind = /^(?:image|png|jpg|jpeg|webp|gif|avif|bmp)$/.test(type) ? 'image'
      : /^(?:video|mp4|webm|mov|mkv)$/.test(type) ? 'video'
        : RUNNINGHUB_AUDIO_OUTPUT_TYPE.test(type) ? 'audio' : undefined;
    const nodeId = typeof item.nodeId === 'string' ? item.nodeId : typeof item.nodeId === 'number' && Number.isSafeInteger(item.nodeId) ? String(item.nodeId) : undefined;
    if (mediaKind !== kind || (outputNodeIds.length && (!nodeId || !outputNodeIds.includes(nodeId)))) continue;
    result.push({ url: url.toString(), kind, nodeId });
  }
  if (!result.length) throw new Error('RunningHub 已完成，但未找到所选类型/输出节点的产物，请检查工作流输出设置');
  return result;
}

export async function queryRunningHubWorkflow(
  connection: RunningHubConnection,
  taskId: string,
  kind: RunningHubMediaKind,
  outputNodeIds: string[] = [],
  signal?: AbortSignal,
  onStatus?: (status: string) => void,
): Promise<RunningHubOutput[]> {
  return pollTask({
    signal, interval: 3000, maxDuration: 2 * 60 * 60 * 1000,
    timeoutMsg: 'RunningHub 查询超时，任务已保留，可继续查询',
    onFetchError: kind === 'video' ? 'retry-native-network' : 'throw',
    fetchState: async (querySignal) => {
      const result = await runningHubRequest(connection, '/task/openapi/status', { taskId }, querySignal);
      assertMediaQueryIdentity(result, taskId);
      const status = typeof result.data === 'string' ? result.data.toUpperCase() : '';
      if (['FAILED', 'CANCELED', 'CANCELLED'].includes(status)) throw new RunningHubTaskFailed(`RunningHub 任务${status === 'FAILED' ? '执行失败' : '已取消'}`);
      if (['QUEUED', 'RUNNING'].includes(status)) { onStatus?.(status === 'QUEUED' ? '排队中' : '生成中'); return null; }
      if (status !== 'SUCCESS') throw new Error('RunningHub 返回未知任务状态，任务已保留');
      onStatus?.('读取产物');
      const output = await runningHubRequest(connection, '/task/openapi/outputs', { taskId }, querySignal);
      assertMediaQueryIdentity(output, taskId);
      return parseRunningHubOutputs(output.data, kind, outputNodeIds);
    },
    isComplete: (outputs) => outputs,
  });
}

export async function executeRunningHubWorkflow(params: {
  workflowId: string; prompt: string; kind: RunningHubMediaKind; nodeId?: string;
  rawWorkflowPrompt?: string;
  workflowInputs?: Record<string, string>; references?: RunningHubReferences;
  beforeSubmit?: () => void | Promise<void>;
  runninghubTaskContext?: import('../../../types/runninghub').RunningHubTaskContext;
}, externalSignal?: AbortSignal, beforeSubmit?: () => void | Promise<void>): Promise<MediaOutputs<RunningHubOutput>> {
  if (beforeSubmit) params = { ...params, beforeSubmit };
  const store = useAppStore.getState();
  const nativeMode = isNativeWorkflowExecution(params.beforeSubmit);
  const workflow = store.workflows.find((item) => item.id === params.workflowId);
  if (!isRunningHubWorkflow(workflow) || !workflow?.runninghub) throw new Error('未找到 RunningHub 工作流，请重新导入');
  const manifest = workflow.runninghub;
  validateRunningHubManifest(manifest);
  if (workflow.category !== `ai-${params.kind}`) throw new Error('工作流输出类型与生成节点不一致');
  const connection = runningHubConnection(store.config.providers, manifest.connectionId);
  const context = params.runninghubTaskContext;
  const projectId = context?.projectId ?? store.currentProjectId;
  const nodeId = params.nodeId;
  const nativeChat = nativeMode && context?.deliveryMode === 'chat';
  const trackingId = nodeId ?? (context ? `runninghub-message-${context.messageId}` : undefined);
  if (!nativeMode && trackingId && projectId && getPendingTasksForProject(projectId).some((task) => task.nodeId === trackingId && task.taskType === 'runninghub-workflow')) throw new Error('已有 RunningHub 任务，请先继续查询或确认远端任务结束');
  const nodeSignal = trackingId ? registerNodePolling(trackingId, externalSignal) : undefined;
  const signal = nodeSignal ?? externalSignal;
  const guard = nodeId && !nativeChat ? registerCanvasDerivation(store, nodeId) : null;
  let receipt: MediaTaskReceipt | undefined;
  const fresh = () => !signal?.aborted && (!receipt || getPendingTasksForProject(receipt.projectId).some((task) => sameMediaReceipt(task, receipt)))
    && (!nodeId || nativeChat || (!!guard && isCanvasDerivationFresh(guard, useAppStore.getState())))
    && (!context || (useAppStore.getState().currentProjectId === context.projectId && useAppStore.getState().messages.some((message) => message.id === context.messageId && message.conversationId === context.conversationId)));
  const stage = (runninghubStage: string) => { if (nodeId && !nativeChat && fresh()) useAppStore.getState().updateNodeDataTransient(nodeId, { runninghubStage }); };
  let taskId = '';
  let submitting = false;
  try {
    stage('上传素材');
    if (!fresh()) throw new Error('当前项目或对话已变化，未提交任务');
    const routing = await resolveRunningHubInputRouting(workflow, params.rawWorkflowPrompt ?? params.prompt, params.workflowInputs, signal);
    if (!fresh()) throw new Error('当前项目或对话已变化，未提交任务');
    const cleanPrompt = splitRunningHubPrompt(params.prompt).prompt;
    const nodeInfoList = await buildRunningHubInputs(connection, manifest, cleanPrompt, params.workflowInputs, params.references, signal, routing);
    if (params.beforeSubmit) await params.beforeSubmit();
    if (!fresh()) throw new Error('画布已变化，请重新生成');
    stage('提交任务');
    if (nativeMode) {
      const { submitNativeWorkflowTask } = await import('../nativeMedia/nativeWorkflowTasks');
      return await submitNativeWorkflowTask({ nodeId: trackingId, signal, beforeSubmit: params.beforeSubmit, secretValues: [connection.apiKey],
      descriptor: { adapter: 'runninghub-workflow', workflowId: workflow.id, connectionId: manifest.connectionId,
        providerBase: connection.baseUrl, category: params.kind, outputNodeIds: manifest.outputNodeIds,
        digest: await nativeWorkflowDigest(['runninghub-workflow-v1', workflow.id, manifest, params.kind]) },
      requestMaterial: { manifest, nodeInfoList }, isDefinitiveFailure: (error) => error instanceof RunningHubRequestError
        && (error.code !== undefined || error.httpStatus >= 400 && error.httpStatus < 500 && ![408, 429].includes(error.httpStatus)),
      submit: async (_index, requestSignal) => {
        const response = await runningHubRequest(connection, manifest.kind === 'app' ? '/task/openapi/ai-app/run' : '/task/openapi/create', {
          [manifest.kind === 'app' ? 'webappId' : 'workflowId']: manifest.remoteId, nodeInfoList,
          ...(manifest.instanceType && manifest.instanceType !== 'default' ? { instanceType: manifest.instanceType } : {}),
          ...(manifest.kind === 'workflow' ? { addMetadata: false, usePersonalQueue: manifest.usePersonalQueue ?? false } : {}),
        }, requestSignal);
        const data = isRecord(response.data) ? response.data : {};
        if (typeof data.taskId !== 'string' || !/^\d{1,30}$/.test(data.taskId)) throw new Error('RunningHub 未返回有效任务 ID，请核对原平台');
        return { taskId: data.taskId };
      } });
    }
    if (trackingId && projectId) receipt = savePendingTask({ nodeId: trackingId, projectId, nodeType: workflow.category, provider: 'runninghubwf', providerConfigId: manifest.connectionId, taskType: 'runninghub-workflow', taskId: '', submitted: false, runninghubSite: runningHubSiteId(connection.baseUrl), runninghubRecoveryState: 'submit_unknown', runninghubOutputNodeIds: manifest.outputNodeIds, runninghubWorkflowId: workflow.id, runninghubMessage: context });
    submitting = true;
    const response = await runningHubRequest(connection, manifest.kind === 'app' ? '/task/openapi/ai-app/run' : '/task/openapi/create', {
      [manifest.kind === 'app' ? 'webappId' : 'workflowId']: manifest.remoteId,
      nodeInfoList,
      ...(manifest.instanceType && manifest.instanceType !== 'default' ? { instanceType: manifest.instanceType } : {}),
      ...(manifest.kind === 'workflow' ? { addMetadata: false, usePersonalQueue: manifest.usePersonalQueue ?? false } : {}),
    }, signal);
    const data = isRecord(response.data) ? response.data : {};
    if (typeof data.taskId !== 'string' || !/^\d{1,30}$/.test(data.taskId)) throw new Error('RunningHub 未返回有效任务 ID，请到平台确认提交状态');
    taskId = data.taskId;
    if (receipt) {
      const updated = updatePendingTask(receipt.nodeId, { taskId, submitted: true, runninghubRecoveryState: 'disconnected' },
        receipt.taskId, receipt.attemptId, receipt.projectId);
      if (!updated) throw new Error('原 RunningHub 回执已变化，已停止查询');
      receipt = updated;
    }
    const outputs = await queryRunningHubWorkflow(connection, taskId, params.kind, manifest.outputNodeIds, signal, stage);
    if (!fresh()) throw new Error('画布已变化，RunningHub 产物已保留，请继续查询');
    if (receipt) updatePendingTask(receipt.nodeId, { runninghubRecoveryState: 'save_pending' }, taskId, receipt.attemptId, receipt.projectId);
    stage('保存产物');
    const saved = await saveRunningHubOutputs(outputs, projectId, workflow.name, fresh, { signal, receipt });
    if (nodeId) {
      useAppStore.getState().updateNodeDataTransient(nodeId, { runninghubOutputs: saved, runninghubStage: '保存产物' });
    }
    return withMediaReceipt(saved, receipt);
  } catch (error) {
    if (nativeMode) throw error;
    if (receipt && (error instanceof RunningHubTaskFailed || (submitting && !taskId && error instanceof RunningHubRequestError && error.httpStatus < 500 && ![408, 429].includes(error.httpStatus)))) removeFailedMediaTask(receipt);
    if (nodeId && fresh()) stage(taskId ? '任务已保留，可继续查询' : submitting ? '提交状态待确认' : '未提交');
    else if (nodeId && useAppStore.getState().currentProjectId === projectId && useAppStore.getState().nodes.some((item) => item.id === nodeId) && getPendingTasksForProject(projectId ?? '').some((item) => sameMediaReceipt(item, receipt))) {
      useAppStore.getState().updateNodeDataTransient(nodeId, { status: 'error', error: '查询已停止，任务已保留，可继续查询' });
    }
    if (!nodeId && context && taskId && !(error instanceof RunningHubTaskFailed)) throw new Error(`RunningHub 任务 ${taskId} 已保留，重新打开项目时继续查询。`, { cause: error });
    throw error;
  } finally {
    if (guard) completeCanvasDerivation(guard);
    if (trackingId) cleanupNodePolling(trackingId, nodeSignal);
  }
}

export async function cancelRunningHubNodeTask(nodeId: string): Promise<'cancelled' | 'local-stopped'> {
  const store = useAppStore.getState();
  const task = store.currentProjectId ? getPendingTasksForProject(store.currentProjectId).find((item) => item.nodeId === nodeId && ['runninghub-workflow', 'runninghub-model'].includes(item.taskType)) : undefined;
  cancelNodePolling(nodeId, true);
  if (!task || task.taskType === 'runninghub-model') return 'local-stopped';
  if (!task.taskId) throw new Error('提交状态未知，请先到 RunningHub 平台确认任务');
  updatePendingTask(nodeId, { runninghubRecoveryState: 'cancel_pending' }, task.taskId, task.attemptId, task.projectId);
  const connection = runningHubConnection(store.config.providers, task.providerConfigId === 'runninghub-model' ? 'runninghub-model' : 'runninghub', task.runninghubSite);
  const status = await cancelRunningHubWorkflowTask(connection, task.taskId);
  if (status === 'ended') {
    removePendingTask(nodeId, task.taskId, task.attemptId, task.projectId); return 'cancelled';
  }
  if (status === 'completed') {
    updatePendingTask(nodeId, { runninghubRecoveryState: 'save_pending' }, task.taskId, task.attemptId, task.projectId);
    throw new Error('任务已完成，请继续查询并保存产物');
  }
  throw new Error('RunningHub 已接受取消请求，但尚未确认任务结束，请继续查询或稍后再次终止');
}

export async function cancelRunningHubWorkflowTask(connection: RunningHubConnection, taskId: string): Promise<'ended' | 'completed' | 'pending'> {
  await runningHubRequest(connection, '/task/openapi/cancel', { taskId });
  const status = await runningHubRequest(connection, '/task/openapi/status', { taskId });
  assertMediaQueryIdentity(status, taskId);
  const value = String(status.data).toUpperCase();
  if (['FAILED', 'CANCELED', 'CANCELLED'].includes(value)) return 'ended';
  return value === 'SUCCESS' ? 'completed' : 'pending';
}

/** 仅在调用方已完成保存与回填后结束恢复记录；失败时保留任务供保存重试。 */
export function completeRunningHubNodeTask(nodeId: string, expected?: MediaTaskReceipt): void {
  const store = useAppStore.getState();
  const task = store.currentProjectId ? getPendingTasksForProject(store.currentProjectId).find((item) => item.nodeId === nodeId && ['runninghub-workflow', 'runninghub-model'].includes(item.taskType)) : undefined;
  if (task?.runninghubRecoveryState === 'save_pending' && !task.runninghubSubmissionUncertain && sameMediaReceipt(task, expected)) {
    completeMediaNodeTask(task);
  }
}
