/** RunningHub 标准模型 Adapter。固定 manifest 选路；工作流协议仍由 runninghubWorkflow 执行。 */
import { useAppStore } from '../../../store/useAppStore';
import type { AIImageGenParams, AIVideoGenParams, AIAudioGenParams, MediaReferenceRole, MediaTaskReceipt } from '../../../types/aiTypes';
import type { RunningHubConnection, RunningHubMediaKind, RunningHubOutput } from '../../../types/runninghub';
import type { MediaProviderAdapter } from '../mediaProviderRegistry';
import { getMediaReferenceUrls } from '../connectedReferenceMedia';
import { corsSafeFetch } from '../httpTransport';
import { classifyHttpResponseFailure, getHttpResponseError, HttpResponseError } from '../httpUtils';
import { throwIfDefinitiveModelResponseFailure } from '../modelProtocolHttp';
import { pollTask, redactPollNetworkError } from '../../pollTask';
import { runningHubConnection } from '../../workflowExecutionService';
import { runningHubSiteId } from '../../runninghubSiteCredentials';
import { registerCanvasDerivation, isCanvasDerivationFresh, completeCanvasDerivation } from '../../canvasDerivationGuard';
import { registerNodePolling, cleanupNodePolling, getPendingTasksForProject, getVideoEditorTransitionAnchor, getPluginMediaAnchor, savePendingTask, updatePendingTask, removeFailedMediaTask } from '../../pollManager';
import { uploadRunningHubMedia } from './runninghubClient';
import { assertMediaQueryIdentity, imageResultPositions, sameMediaReceipt, withMediaReceipt, type MediaOutputs } from '../mediaTaskReceipt';
import { saveRunningHubOutputs, RunningHubTaskFailed, type RunningHubReferences } from './runninghubWorkflow';
import { getRunningHubModel, isLegacyRunningHubModel, parseRunningHubModelParameter, runningHubFrameRole, type RunningHubModelDefinition, type RunningHubModelValue } from './runninghubModelManifest';
import { parseRunningHubModelOutputs, readRunningHubModelStatus } from './runninghubModelResult';
import { mapImageDimensions } from '../../aiDimensions';
import { isNativeWorkflowExecution, nativeWorkflowDigest } from '../nativeMedia/nativeWorkflowExecution';
import { isSafeNativeProtocolTaskId } from '../nativeMedia/nativeProtocolContext';
export type { RunningHubConnection } from '../../../types/runninghub';
export { parseRunningHubModelOutputs } from './runninghubModelResult';

class RunningHubModelRequestError extends HttpResponseError {
  constructor(status: number, definitiveFailure = classifyHttpResponseFailure(status, undefined), message = `RunningHub 模型请求失败（HTTP ${status}）`) {
    super(status, message, definitiveFailure);
  }
}
function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
async function modelRequest(connection: RunningHubConnection, endpoint: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
  if (endpoint !== 'query' && getRunningHubModel(endpoint)?.id !== endpoint) throw new Error('未配置该 RunningHub 模型的执行合同');
  const activeSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000);
  let response: Response;
  try {
    response = await corsSafeFetch(`${connection.baseUrl}/openapi/v2/${endpoint}`, {
      method: 'POST', headers: { Authorization: `Bearer ${connection.apiKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: activeSignal,
    });
  } catch (error) {
    const message = activeSignal.aborted ? 'RunningHub 模型查询已停止或超时，任务保留' : 'RunningHub 模型连接中断，任务保留，请勿重复提交';
    throw redactPollNetworkError(endpoint === 'query' && !activeSignal.aborted ? error : undefined, message);
  }
  if (!response.ok) {
    const errorText = await response.text().catch(() => '');
    let payload: unknown;
    if (errorText.length <= 1_500_000) {
      try { payload = JSON.parse(errorText); } catch { /* 固定错误文案不暴露上游正文。 */ }
    }
    throw new RunningHubModelRequestError(response.status, classifyHttpResponseFailure(response.status, payload));
  }
  const text = await response.text();
  if (text.length > 1_500_000) throw new Error('RunningHub 模型响应超过大小限制');
  let parsed: unknown;
  try { parsed = JSON.parse(text.replace(/("taskId"\s*:\s*)(\d{16,})(?=\s*[,}])/g, '$1"$2"')); }
  catch { throw new Error('RunningHub 模型返回无效 JSON'); }
  if (!record(parsed)) throw new Error('RunningHub 模型返回格式无效');
  if (parsed.code !== undefined && parsed.code !== 0 && parsed.code !== 200) {
    throw new RunningHubModelRequestError(response.status,
      typeof parsed.code === 'number' && Number.isFinite(parsed.code), 'RunningHub 模型请求未成功，请核对账户或任务状态');
  }
  const result = record(parsed.data) ? parsed.data : parsed;
  if (endpoint === 'query') {
    const sameTask = (value: unknown) => (typeof value === 'string' && value === body.taskId)
      || (typeof value === 'number' && Number.isSafeInteger(value) && String(value) === body.taskId);
    if (!sameTask(result.taskId) || (result !== parsed && parsed.taskId !== undefined && !sameTask(parsed.taskId))) {
      throw new Error('RunningHub 查询响应未确认原任务 ID，任务已保留，请继续查询原任务');
    }
  }
  if (endpoint !== 'query' && !result.taskId) {
    throwIfDefinitiveModelResponseFailure(parsed, response.status, undefined, connection.apiKey);
  }
  return result;
}

/** 编辑等独立宿主在自己的耐久提交边界后复用固定模型端点；不注册画布任务或派发结果。 */
export async function submitPreparedRunningHubModel(connection: RunningHubConnection, definitionId: string,
  body: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
  if (getRunningHubModel(definitionId)?.id !== definitionId) throw new Error('原 RunningHub 模型合同不匹配');
  const response = await modelRequest(connection, definitionId, body, signal);
  if (typeof response.taskId !== 'string' || !/^\d{1,30}$/.test(response.taskId)
    || !isSafeNativeProtocolTaskId(response.taskId, [connection.apiKey])) throw new Error('RunningHub 未返回可安全保存的原任务身份，请到平台核对');
  return response.taskId;
}

function mediaSource(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('参考素材必须来自媒体引用或有效 URL'); }
  if (!['http:', 'https:', 'data:', 'blob:', 'asset:'].includes(url.protocol) || url.username || url.password) throw new Error('不支持的参考素材地址');
  return value;
}

type RunningHubRoleAwareReferences = RunningHubReferences & {
  /** 与 image 数组同序；缺失项按普通参考图处理。 */
  imageRoles?: MediaReferenceRole[];
};

/** 普通素材选择同系列已登记的参考操作，只有显式首尾帧才保留帧操作。 */
function resolveRunningHubVideoOperation(
  model: RunningHubModelDefinition,
  parameters: Record<string, string>,
  references: RunningHubRoleAwareReferences,
): RunningHubModelDefinition {
  if (model.kind !== 'video' || model.operation !== 'image-to-video') return model;
  const frameFields = model.parameters.filter((field) => runningHubFrameRole(field));
  if (!frameFields.length) return model;
  const explicitFrame = references.image?.some((_, index) => (
    references.imageRoles?.[index] === 'first_frame' || references.imageRoles?.[index] === 'last_frame'
  )) || frameFields.some((field) => parameters[field.name]?.trim());
  if (explicitFrame) return model;
  const hasReferences = (['image', 'video', 'audio'] as const).some((kind) => references[kind]?.length)
    || model.parameters.some((field) => field.mediaKind && parameters[field.name]?.trim());
  const family = model.id.endsWith('/image-to-video') ? model.id.slice(0, -'/image-to-video'.length) : undefined;
  const operations = hasReferences ? ['multimodal-video', 'reference-to-video'] : ['text-to-video'];
  for (const operation of operations) {
    const candidate = family ? getRunningHubModel(`${family}/${operation}`) : undefined;
    if (candidate?.kind === 'video' && candidate.operation === (hasReferences ? 'reference-to-video' : 'text-to-video')) return candidate;
  }
  throw new Error(hasReferences
    ? '当前模型不支持普通参考素材，请选择参考图或多模态视频模型；如需首尾帧，请在参数设置中明确指定'
    : '当前模型需要显式设置首尾帧，请在参数设置中指定，或选择文生视频模型');
}

function runningHubReferenceSelection(
  model: RunningHubModelDefinition,
  field: RunningHubModelDefinition['parameters'][number],
  references: RunningHubRoleAwareReferences,
): Array<{ value: string; index: number }> {
  const sources = references[field.binding as RunningHubMediaKind] ?? [];
  if (model.kind !== 'video' || field.binding !== 'image') {
    return sources.map((value, index) => ({ value, index }));
  }
  const frameRole = runningHubFrameRole(field);
  return sources.flatMap((value, index) => {
    const role = references.imageRoles?.[index] ?? 'reference';
    const accepted = frameRole
      ? role === frameRole
      : role !== 'first_frame' && role !== 'last_frame';
    return accepted ? [{ value, index }] : [];
  });
}

/** 先完成类型/数量校验，再上传；显式参数优先，空字符串表示不使用该可选字段。 */
export async function buildRunningHubModelRequest(
  connection: RunningHubConnection, model: RunningHubModelDefinition, prompt: string,
  parameters: Record<string, string> = {}, references: RunningHubRoleAwareReferences = {}, signal?: AbortSignal,
): Promise<Record<string, RunningHubModelValue>> {
  const names = new Set(model.parameters.map((field) => field.name));
  if (Object.keys(parameters).some((name) => !names.has(name))) throw new Error('模型参数已变化，请重新选择模型并检查参数');
  const body: Record<string, RunningHubModelValue> = {};
  const consumed: Record<RunningHubMediaKind, Set<number>> = { image: new Set(), video: new Set(), audio: new Set() };
  for (const field of model.parameters) {
    let raw = parameters[field.name];
    if (raw === undefined && field.binding === 'prompt') raw = prompt;
    // 参数框显式指定的帧可以来自同一条连线，不重复计为普通参考图。
    if (model.kind === 'video' && runningHubFrameRole(field) && raw?.trim()) {
      references.image?.forEach((url, index) => {
        if (url.trim() === raw.trim()) consumed.image.add(index);
      });
    }
    if (field.binding && field.binding !== 'prompt') {
      const sources = runningHubReferenceSelection(model, field, references).filter(({ value }) =>
        field.name !== 'imageUrls' || !model.id.startsWith('vivix/w1.2')
        || (value.trim() !== parameters.firstImageUrl?.trim() && value.trim() !== parameters.lastImageUrl?.trim()));
      if (field.schema.type === 'array') {
        if (raw === undefined && sources.length) raw = JSON.stringify(sources.map((source) => source.value));
        sources.forEach((source) => consumed[field.binding as RunningHubMediaKind].add(source.index));
      } else {
        const source = runningHubFrameRole(field)
          ? sources[0]
          : sources[field.referenceIndex ?? 0];
        if (source) {
          if (raw === undefined) raw = source.value;
          consumed[field.binding].add(source.index);
        }
      }
    }
    const value = parseRunningHubModelParameter(field, raw);
    if (value !== undefined) {
      if (field.mediaKind) (Array.isArray(value) ? value : [value]).forEach((url) => mediaSource(String(url)));
      body[field.name] = value;
    }
  }
  for (const kind of ['image', 'video', 'audio'] as const) {
    if ((references[kind] ?? []).some((_, index) => !consumed[kind].has(index))) throw new Error(`此操作未使用全部${{ image: '图片', video: '视频', audio: '音频' }[kind]}参考，请检查所选操作及素材数量`);
  }
  // 标准模型的流式/内联 Base64 产物不能冒充统一 URL 异步合同。
  if (body.stream === true || body.enable_base64_output === true) throw new Error('当前节点使用异步 URL 结果，请关闭流式和 Base64 输出');
  if (/^alibaba\/happywan-(?:standard|prime)\//.test(model.id)) {
    if (model.operation === 'image-to-video' && !body.firstFrameUrl && !body.lastFrameUrl) {
      throw new Error('HappyWan 图生视频需要至少一张首帧或尾帧图片');
    }
    if (model.operation === 'reference-to-video') {
      const hasVideo = Array.isArray(body.videoUrls) && body.videoUrls.length > 0;
      const hasMedia = [body.imageUrls, body.videoUrls, body.audioUrls].some((value) => Array.isArray(value) && value.length > 0);
      if (!hasMedia) throw new Error('HappyWan 参考生视频需要至少一份参考素材');
      if ((body.referenceTaskType === 'edit' || body.referenceTaskType === 'extend') && !hasVideo) {
        throw new Error('HappyWan 编辑或续写需要参考视频');
      }
    }
  }
  const hasMedia = [body.imageUrls, body.videoUrls, body.audioUrls].some((value) => Array.isArray(value) && value.length > 0);
  if (model.id === 'sand-ai/magi-2/reference-to-video' && !hasMedia) {
    throw new Error('MAGI-2 参考生视频需要至少一份参考素材');
  }
  if (model.id.startsWith('vivix/w1.2') && (body.firstImageUrl || body.lastImageUrl) && hasMedia) {
    throw new Error('Vivix 首尾帧与普通参考素材不能混用');
  }
  if (model.id.startsWith('minimax/h3-image') && typeof body.size === 'string' && body.size !== 'auto') {
    const match = /^(\d+)x(\d+)$/.exec(body.size);
    const width = Number(match?.[1]);
    const height = Number(match?.[2]);
    if (!match || width * height < 655360 || width * height > 20_000_000 || width / height < 1 / 3 || width / height > 3) {
      throw new Error('MiniMax H3 Image 尺寸需为 auto 或宽x高，总像素 655360–20000000，宽高比在 1:3–3:1 内');
    }
  }
  if (model.id === 'kling-v4/omni-video') {
    const count = [body.imageUrls, body.videoUrl].reduce<number>((sum, value) => sum + (Array.isArray(value) ? value.length : 0), 0);
    if (count > 15) throw new Error('可灵 4.0 全能视频最多接收 15 份参考素材');
  }
  if (model.id.includes('doubao-seed-audio')
    && (body.image_url || body.imageUrl)
    && (body.audio_url || (Array.isArray(body.audioUrls) && body.audioUrls.length > 0))) {
    throw new Error('豆包音频的图片参考与音频参考不能同时使用');
  }
  if (/^(?:seedream-v5\.5|dola-Seedream-5\.5)\//.test(model.id)) {
    if (body.outputFormat === 'jpeg' && body.background === 'transparent') {
      throw new Error('Seedream 5.5 的透明背景需要 PNG 输出');
    }
    if (body.resolution === undefined && (body.width !== undefined || body.height !== undefined)) {
      const { width = 1024, height = 1024 } = body;
      if (typeof width !== 'number' || typeof height !== 'number' || width * height < 921600 || width * height > 8294400
        || width / height < 1 / 16 || width / height > 16) {
        throw new Error('Seedream 5.5 自定义尺寸需为 921600–8294400 像素，宽高比在 1:16–16:1 内');
      }
    }
  }
  if (model.id.includes('qwen-image-3') && typeof body.size === 'string') {
    const match = /^(\d+)\*(\d+)$/.exec(body.size);
    if (!match || Number(match[1]) * Number(match[2]) < 512 * 512 || Number(match[1]) * Number(match[2]) > 2048 * 2048) throw new Error('Qwen Image 3 尺寸需为宽*高，总像素在 512²–2048² 内');
  }
  const uploads = new Map<string, string>();
  for (const field of model.parameters) {
    if (!field.mediaKind || body[field.name] === undefined) continue;
    const value = body[field.name];
    const urls = Array.isArray(value) ? value : [String(value)];
    const remote: string[] = [];
    for (const url of urls) {
      signal?.throwIfAborted();
      const key = `${field.mediaKind}:${url}`;
      let uploaded = uploads.get(key);
      if (!uploaded) { uploaded = (await uploadRunningHubMedia(connection, url, field.mediaKind, signal)).url; uploads.set(key, uploaded); }
      remote.push(uploaded);
    }
    body[field.name] = Array.isArray(value) ? remote : remote[0];
  }
  return body;
}

export async function queryRunningHubModel(connection: RunningHubConnection, taskIds: string[], kind: RunningHubMediaKind, signal?: AbortSignal, onStatus?: (stage: string) => void): Promise<MediaOutputs<RunningHubOutput>> {
  const outputs: RunningHubOutput[] = [];
  const positions: { count: number; index: number }[] = [];
  for (const [index, taskId] of [...new Set(taskIds)].entries()) {
    try {
      const result = await pollTask<Record<string, unknown>, RunningHubOutput[]>({
        signal, interval: 3000, maxDuration: 2 * 60 * 60 * 1000, timeoutMsg: 'RunningHub 查询超时，任务已保留，可继续查询',
        onFetchError: kind === 'video' ? 'retry-native-network' : 'throw',
        fetchState: (querySignal) => modelRequest(connection, 'query', { taskId }, querySignal),
        isComplete: (task) => {
          assertMediaQueryIdentity(task, taskId);
          const status = readRunningHubModelStatus(task.status);
          if (status === 'FAILED') throw new RunningHubTaskFailed('RunningHub 模型任务失败或已取消');
          if (status === 'SUCCESS') return parseRunningHubModelOutputs(task.results, kind);
          if (!['QUEUED', 'RUNNING'].includes(status)) throw new Error('RunningHub 返回未知状态，任务已保留');
          onStatus?.(status === 'QUEUED' ? '排队中' : '生成中'); return null;
        },
      });
      positions.push({ count: result.length, index });
      outputs.push(...result);
    } catch (error) { if (!(error instanceof RunningHubTaskFailed)) throw error; }
  }
  if (!outputs.length) throw new RunningHubTaskFailed('RunningHub 模型任务失败或已取消');
  return withMediaReceipt(outputs, undefined, kind === 'image' ? imageResultPositions(positions, taskIds.length).outputIndexes : undefined);
}

type ModelParams = AIImageGenParams | AIVideoGenParams | AIAudioGenParams;
export async function executeRunningHubModel(params: ModelParams, kind: RunningHubMediaKind, prompt: string, references: RunningHubRoleAwareReferences, count = 1, externalSignal?: AbortSignal, connectionOverride?: RunningHubConnection, beforeSubmit?: () => void | Promise<void>): Promise<MediaOutputs<RunningHubOutput>> {
  const store = useAppStore.getState();
  const nativeMode = isNativeWorkflowExecution(beforeSubmit);
  const explicitImage = getRunningHubModel(params.model, true)?.parameters.some((field) => field.binding === 'image' && params.runninghubModelParameters?.[field.name]?.trim());
  let definition = getRunningHubModel(params.model, !!references.image?.length || explicitImage);
  if (!definition || definition.kind !== kind) throw new Error('RunningHub 模型或输出类型不匹配');
  if (!Number.isInteger(count) || count < 1 || count > 16 || (kind !== 'image' && count !== 1)) throw new Error('不支持的 RunningHub 生成数量');
  const connection = connectionOverride ?? runningHubConnection(store.config.providers, 'runninghub-model');
  const context = params.runninghubTaskContext;
  const projectId = context?.projectId ?? store.currentProjectId;
  const nodeId = params.nodeId;
  const nativeChat = nativeMode && context?.deliveryMode === 'chat';
  const editorAnchor = getVideoEditorTransitionAnchor(nodeId);
  const pluginAnchor = getPluginMediaAnchor(nodeId);
  const trackingId = nodeId ?? (context ? `runninghub-message-${context.messageId}` : undefined);
  if (!nativeMode && trackingId && projectId && getPendingTasksForProject(projectId).some((task) => task.nodeId === trackingId)) throw new Error('已有 RunningHub 任务，请先继续查询或确认远端任务结束');
  const nodeSignal = trackingId ? registerNodePolling(trackingId, externalSignal) : undefined;
  const signal = nodeSignal ?? externalSignal;
  const guard = nodeId && !nativeChat ? registerCanvasDerivation(store, editorAnchor ?? pluginAnchor ?? nodeId) : null;
  const fresh = () => !signal?.aborted && (!receipt || getPendingTasksForProject(receipt.projectId).some((task) => sameMediaReceipt(task, receipt)))
    && (!nodeId || nativeChat || (!!guard && isCanvasDerivationFresh(guard, useAppStore.getState())))
    && (!context || (useAppStore.getState().currentProjectId === context.projectId && useAppStore.getState().messages.some((message) => message.id === context.messageId && message.conversationId === context.conversationId)));
  const stage = (runninghubStage: string) => { if (nodeId && !nativeChat && !editorAnchor && !pluginAnchor && fresh()) useAppStore.getState().updateNodeDataTransient(nodeId, { runninghubStage }); };
  const taskIds: string[] = [];
  let receipt: MediaTaskReceipt | undefined;
  let submitting = false;
  try {
    if (!fresh()) throw new Error('项目或节点已变化，未提交任务');
    let parameters = params.runninghubModelParameters ?? {};
    stage('检查参数与上传素材');
    const operation = resolveRunningHubVideoOperation(definition, parameters, references);
    if (operation !== definition) {
      const unusedFrameFields = new Set(definition.parameters.filter((field) => runningHubFrameRole(field)).map((field) => field.name));
      parameters = Object.fromEntries(Object.entries(parameters).filter(([name, value]) => !unusedFrameFields.has(name) || value.trim()));
      definition = operation;
    }
    // 旧组合模型继续接受既有比例/分辨率；新增操作由各自表单明确设置。
    if (isLegacyRunningHubModel(params.model) && kind === 'image') {
      const image = params as AIImageGenParams;
      parameters = { ...parameters };
      for (const [name, value] of Object.entries({ aspectRatio: image.aspectRatio, resolution: image.imageSize?.toLowerCase() })) {
        const field = definition.parameters.find((item) => item.name === name);
        if (field && value && parameters[name] === undefined && (!field.schema.enum || field.schema.enum.includes(value))) parameters[name] = value;
      }
    }
    const body = await buildRunningHubModelRequest(connection, definition, prompt, parameters, references, signal);
    if (count > 1 && ['n', 'imageNum', 'numImages', 'maxImages'].some((key) => Number(body[key]) > 1)) throw new Error('请仅使用一处数量设置：节点批量数量或模型产物数量');
    if (beforeSubmit) await beforeSubmit();
    if (!fresh()) throw new Error('画布已变化，未提交任务');
    if (nativeMode) {
      const { submitNativeWorkflowTask } = await import('../nativeMedia/nativeWorkflowTasks');
      const selected = definition;
      return await submitNativeWorkflowTask({ nodeId: trackingId, signal, beforeSubmit, count, secretValues: [connection.apiKey],
        descriptor: { adapter: 'runninghub-model', modelId: selected.id, connectionId: 'runninghub-model', providerBase: connection.baseUrl,
          category: kind, digest: await nativeWorkflowDigest(['runninghub-model-v1', selected, kind]) }, requestMaterial: body,
        submit: async (_index, requestSignal) => {
          const response = await modelRequest(connection, selected.id, body, requestSignal);
          if (typeof response.taskId !== 'string' || !/^\d{1,30}$/.test(response.taskId)) throw new Error('RunningHub 未返回有效任务 ID，请核对原平台');
          return { taskId: response.taskId };
        } });
    }
    if (trackingId && projectId) receipt = savePendingTask({ nodeId: trackingId, projectId, nodeType: store.nodes.find((node) => node.id === nodeId)?.data.type ?? `ai-${kind}`, provider: 'runninghub', providerConfigId: 'runninghub-model', taskType: 'runninghub-model', taskId: '', taskIds: [], submitted: false, runninghubSite: runningHubSiteId(connection.baseUrl), runninghubRecoveryState: 'submit_unknown', runninghubModelId: params.model, runninghubMessage: context, batchCount: count });
    for (let index = 0; index < count; index++) {
      signal?.throwIfAborted();
      stage(count > 1 ? `提交任务 ${index + 1}/${count}` : '提交任务');
      await beforeSubmit?.(); signal?.throwIfAborted();
      if (!fresh()) throw new Error('画布已变化，未继续提交任务');
      submitting = true;
      if (receipt && !updatePendingTask(receipt.nodeId, { runninghubRecoveryState: 'submit_unknown', runninghubSubmissionUncertain: true },
        receipt.taskId, receipt.attemptId, receipt.projectId)) throw new Error('原 RunningHub 回执已变化，未继续提交');
      const response = await modelRequest(connection, definition.id, body, signal);
      if (typeof response.taskId !== 'string' || !/^\d{1,30}$/.test(response.taskId)) throw new Error('RunningHub 未返回有效任务 ID，请到平台确认提交状态');
      if (taskIds.includes(response.taskId)) throw new Error('RunningHub 返回了重复任务号，请核对原批次，未继续提交');
      taskIds.push(response.taskId);
      submitting = false;
      if (receipt) {
        const current = updatePendingTask(receipt.nodeId, { taskId: taskIds[0], taskIds: [...taskIds], submitted: true,
          runninghubRecoveryState: 'disconnected', runninghubSubmissionUncertain: false }, receipt.taskId, receipt.attemptId, receipt.projectId);
        if (!current) throw new Error('原 RunningHub 回执已变化，已停止批次');
        receipt = current;
      }
    }
    const outputs = await queryRunningHubModel(connection, taskIds, kind, signal, stage);
    // 转场结果由宿主统一耐久保存和交付；查询成功后不再用旧锚点租约丢弃原付费结果。
    if (editorAnchor) return outputs;
    if (!fresh()) throw new Error('画布或对话已变化，任务已保留');
    if (receipt) updatePendingTask(receipt.nodeId, { runninghubRecoveryState: 'save_pending' }, receipt.taskId, receipt.attemptId, receipt.projectId);
    stage('保存产物');
    const saved = await saveRunningHubOutputs(outputs, projectId, definition.label, fresh, { signal, receipt });
    if (nodeId && !pluginAnchor && fresh()) useAppStore.getState().updateNodeDataTransient(nodeId, { runninghubOutputs: saved });
    return withMediaReceipt(saved, receipt, outputs.outputIndexes);
  } catch (error) {
    if (nativeMode) throw error;
    const certainRejection = getHttpResponseError(error)?.definitiveFailure === true;
    const terminalFailure = error instanceof RunningHubTaskFailed && !submitting && taskIds.length === count;
    if (trackingId) {
      if ((!taskIds.length && (certainRejection || !submitting)) || terminalFailure) {
        if (receipt) removeFailedMediaTask(receipt);
      } else if (receipt && submitting) updatePendingTask(trackingId, {
        runninghubRecoveryState: certainRejection ? 'disconnected' : 'submit_unknown', runninghubSubmissionUncertain: !certainRejection,
      }, receipt.taskId, receipt.attemptId, receipt.projectId);
    }
    if (nodeId && fresh()) stage((!taskIds.length && certainRejection) || terminalFailure
      ? '生成失败' : taskIds.length || submitting ? '任务已保留，可继续查询' : '任务未提交');
    if (!nodeId && context && taskIds.length) throw new Error(`RunningHub 任务 ${taskIds.join('、')} 已保留，重新打开项目时继续查询。`, { cause: error });
    throw error;
  } finally {
    if (guard) completeCanvasDerivation(guard);
    if (trackingId) cleanupNodePolling(trackingId, nodeSignal);
  }
}

export const runninghubMediaProviderAdapter: MediaProviderAdapter = {
  providerId: 'runninghub', capabilities: ['image', 'video', 'audio'],
  generateImage: async ({ params, prompt, imageUrls, referenceMedia, requestedCount, signal, beforeSubmit }) => {
    const outputs = await executeRunningHubModel(params, 'image', prompt, {
      image: imageUrls, video: referenceMedia ? getMediaReferenceUrls(referenceMedia, 'video', 'local') : undefined,
      audio: referenceMedia ? getMediaReferenceUrls(referenceMedia, 'audio', 'local') : undefined,
    }, requestedCount, signal, undefined, beforeSubmit);
    const dimensions = mapImageDimensions(params.imageSize ?? '2K', params.aspectRatio ?? '1:1');
    const identity = outputs.taskReceipt ? { taskReceipt: outputs.taskReceipt } : {};
    return { requestedCount, ...identity, ...(outputs.outputIndexes ? { outputIndexes: outputs.outputIndexes } : {}),
      allTasksSettled: true, failedCount: Math.max(0, requestedCount - outputs.length),
      results: outputs.map((output) => ({ url: output.url, ...identity, ...dimensions, runninghubOutputs: outputs })) };
  },
  generateVideo: async ({ params, resolveReferenceInput, signal, beforeSubmit }) => {
    const input = await resolveReferenceInput();
    const references = input.references ?? [];
    const imageReferences = references.filter((reference) => reference.kind === 'image');
    const outputs = await executeRunningHubModel(params, 'video', input.prompt, {
      image: references.length ? imageReferences.map((reference) => reference.url) : input.imageUrls,
      imageRoles: references.length ? imageReferences.map((reference) => reference.role) : undefined,
      video: references.length ? getMediaReferenceUrls(references, 'video', 'local') : input.videoUrls,
      audio: references.length ? getMediaReferenceUrls(references, 'audio', 'local') : input.audioUrls,
    }, 1, signal, undefined, beforeSubmit);
    return { url: outputs[0].url, runninghubOutputs: outputs, ...(outputs.taskReceipt ? { taskReceipt: outputs.taskReceipt } : {}) };
  },
  generateAudio: async ({ params, prompt, referenceAudioUrls, referenceMedia, signal, beforeSubmit }) => {
    const outputs = await executeRunningHubModel(params, 'audio', prompt, referenceMedia ? {
      image: getMediaReferenceUrls(referenceMedia, 'image', 'local'), video: getMediaReferenceUrls(referenceMedia, 'video', 'local'), audio: getMediaReferenceUrls(referenceMedia, 'audio', 'local'),
    } : { audio: referenceAudioUrls }, 1, signal, undefined, beforeSubmit);
    return { url: outputs[0].url, runninghubOutputs: outputs, ...(outputs.taskReceipt ? { taskReceipt: outputs.taskReceipt } : {}) };
  },
};
