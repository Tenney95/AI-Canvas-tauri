/**
 * workflowExecutionService — 统一云工作流的执行分流与产物保存入口。
 */
import type { ApiProviderConfig, BaseNodeData, NodeType, WorkflowDefinition } from '../types';
import type { RunningHubConnectionId, RunningHubSiteId } from '../types/runninghub';
import type { MediaDownloadAccess, MediaTaskReceipt } from '../types/aiTypes';
import type { CloudWorkflowOutput } from '../types/workflowApi';
import { resolveWorkflowApiInputValues } from './workflowApi/autodlWorkflowManifest';
import { resolveRunningHubCredential } from './runninghubSiteCredentials';

export interface CloudDeliveryOptions {
  signal?: AbortSignal;
  receipt?: MediaTaskReceipt;
  mediaDownloadAccess?: MediaDownloadAccess;
}

/** 两个云 adapter 共用保存及新鲜度检查；具体端点、上传、查询不在这里。 */
export async function saveCloudWorkflowOutputs(
  outputs: CloudWorkflowOutput[], projectId: string | null, label: string,
  isCurrent: () => boolean, providerLabel: string, options: CloudDeliveryOptions = {},
): Promise<CloudWorkflowOutput[]> {
  const [{ persistMediaResult }, { isTauriEnv }] = await Promise.all([import('./ai/mediaResultPersistence'), import('./fileService')]);
  const saved: CloudWorkflowOutput[] = [];
  if (options.receipt && projectId !== options.receipt.projectId) throw new Error('原任务和保存项目不一致');
  const { cloudOutputCheckpoint } = await import('./ai/cloudOutputCheckpoint');
  const checkpoint = await cloudOutputCheckpoint(options.receipt);
  const assertCurrent = () => {
    options.signal?.throwIfAborted();
    if (!isCurrent()) throw new Error('画布已变化，任务已保留，请继续查询');
  };
  for (const [index, output] of outputs.entries()) {
    assertCurrent();
    const existing = await checkpoint?.restore(index, output).catch(() => undefined);
    assertCurrent();
    if (existing) { saved.push(existing); continue; }
    const result = projectId
      ? await persistMediaResult({ url: output.url, mediaDownloadAccess: options.mediaDownloadAccess }, {
        projectId, nodeType: `ai-${output.kind}`, label, remoteVideo: { assertCurrent },
        ...(options.signal ? { transfer: { signal: options.signal, assertCurrent } } : {}),
      })
      : { mediaUrl: output.url, sourceUrl: output.url, filePath: undefined };
    assertCurrent();
    if (projectId && isTauriEnv() && !result.filePath) throw new Error(`${providerLabel} 生成已完成，但产物保存失败，可继续查询重试保存`);
    const completed = { ...output, url: result.mediaUrl, sourceUrl: result.sourceUrl, filePath: result.filePath };
    await checkpoint?.save(index, output, completed).catch(() => undefined);
    assertCurrent();
    saved.push(completed);
  }
  await checkpoint?.seal(outputs).catch(() => undefined);
  assertCurrent();
  return saved;
}

export function getCloudWorkflowPersistedOutput(outputs: CloudWorkflowOutput[] | undefined, url: string) {
  const output = outputs?.find((item) => item.url === url);
  if (!output) return undefined;
  return { mediaUrl: output.url, assetUrl: output.url, sourceUrl: output.sourceUrl ?? output.url,
    outputUrl: output.sourceUrl ?? output.url, filePath: output.filePath,
    persistence: output.filePath ? 'saved' as const : 'skipped' as const, persistError: undefined };
}

/** 只在本次输出集合内按完整地址匹配，不能跨项目或跨任务按 URL 缓存。 */
export function savedWorkflowMedia(result: {
  url: string;
  workflowApiOutputs?: CloudWorkflowOutput[];
  runninghubOutputs?: CloudWorkflowOutput[];
}) {
  return getCloudWorkflowPersistedOutput(result.workflowApiOutputs ?? result.runninghubOutputs, result.url);
}

export function isRunningHubWorkflow(workflow?: WorkflowDefinition): boolean {
  return workflow?.adapterType === 'runninghub';
}

export function isWorkflowApi(workflow?: WorkflowDefinition): boolean {
  return workflow?.adapterType === 'workflow-api';
}

export function isCloudWorkflow(workflow?: WorkflowDefinition): boolean {
  return isRunningHubWorkflow(workflow) || isWorkflowApi(workflow);
}

/** 快捷指令只复用完整的本地绑定，不从模型名推断工作流，也不复制上次的输入。 */
export function presetCloudWorkflowId(
  nodeType: NodeType,
  { model, provider, workflowId }: Pick<BaseNodeData, 'model' | 'provider' | 'workflowId'>,
  workflows: readonly WorkflowDefinition[],
): string | undefined {
  if (provider !== 'runninghubwf' && provider !== 'workflow-api') return undefined;
  if (!workflowId?.trim() || model !== `${provider}/${workflowId}`) return undefined;
  const workflow = workflows.find(({ id }) => id === workflowId);
  if (!workflow || workflow.category !== nodeType || nodeType === 'ai-text') return undefined;
  if (provider === 'runninghubwf') return isRunningHubWorkflow(workflow) && workflow.runninghub ? workflowId : undefined;
  return isWorkflowApi(workflow) && workflow.workflowApi ? workflowId : undefined;
}

export function workflowExecution(workflow: WorkflowDefinition, currentWorkflowId?: string) {
  const refmodReset = currentWorkflowId === workflow.id ? {} : { comfyRefmods: undefined };
  if (workflow.adapterType && !['comfyui', 'runninghub', 'workflow-api'].includes(workflow.adapterType)) {
    throw new Error('不支持的工作流执行类型');
  }
  if (isRunningHubWorkflow(workflow)) {
    if (!workflow.runninghub) throw new Error('RunningHub 工作流定义不完整，请重新导入');
    return { ...refmodReset, provider: 'runninghubwf', model: `runninghubwf/${workflow.id}`, workflowId: workflow.id };
  }
  if (isWorkflowApi(workflow)) {
    if (!workflow.workflowApi) throw new Error('工作流 API 定义不完整，请重新选择模板');
    if (workflow.workflowApi.version === 2) return { ...refmodReset, provider: 'workflow-api', model: `workflow-api/${workflow.id}`, workflowId: workflow.id,
      workflowInputs: {}, seedanceDuration: undefined, seedanceResolution: undefined, seedanceRatio: undefined,
      videoResolution: undefined, videoFps: undefined, videoFrames: undefined, generateAudio: undefined };
    const values = resolveWorkflowApiInputValues(workflow.workflowApi.defaults);
    return { ...refmodReset, provider: 'workflow-api', model: `workflow-api/${workflow.id}`, workflowId: workflow.id,
      seedanceDuration: values.duration, seedanceResolution: values.resolution, seedanceRatio: values.ratio,
      videoResolution: undefined, videoFps: undefined, videoFrames: undefined, generateAudio: undefined };
  }
  return { ...refmodReset, provider: 'comfyui', model: 'comfyui/workflow', workflowId: workflow.id };
}

export function mediaProviderConfigId(provider: string, workflow?: WorkflowDefinition): string {
  if (isWorkflowApi(workflow)) return workflow!.workflowApi?.connectionId || 'autodl-workflow';
  if (isRunningHubWorkflow(workflow)) return workflow!.runninghub?.connectionId || 'runninghub';
  if (provider === 'runninghub') return 'runninghub-model';
  if (provider === 'runninghubwf') return 'runninghub';
  return provider;
}

export function runningHubConnection(
  providers: Record<string, ApiProviderConfig>,
  connectionId: RunningHubConnectionId,
  taskSite?: RunningHubSiteId,
) {
  const config = resolveRunningHubCredential(providers, connectionId, taskSite);
  if (!config?.apiKey?.trim()) throw new Error(`请先配置 RunningHub ${connectionId === 'runninghub' ? '工作流' : '模型'} API Key`);
  const url = new URL(config.baseUrl || 'https://www.runninghub.cn');
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('RunningHub 接口地址无效');
  }
  // 连接设置的模型根路径不属于工作流 API 路径。
  url.pathname = url.pathname.replace(/\/openapi\/v2\/?$/, '').replace(/\/+$/, '');
  return { apiKey: config.apiKey.trim(), baseUrl: url.toString().replace(/\/+$/, '') };
}
