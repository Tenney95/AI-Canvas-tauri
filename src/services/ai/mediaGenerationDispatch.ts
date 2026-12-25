/**
 * 图片、视频和音频的工作流与厂商分发。调用方负责准备提示词和有序引用，
 * adapter 独占提交、轮询与原生任务登记，失败后不切换通道。
 */
import type { WorkflowDefinition } from '../../types';
import type { AIAudioGenParams, AIImageGenParams, AIVideoGenParams, AudioGenerationResult, BatchImageResult, MediaReference } from '../../types/aiTypes';
import type { MediaKind } from '../../types/media';
import { executeWorkflowApiMedia } from '../workflowApi/workflowApiAdapter';
import { parseWorkflowApiFields } from '../workflowApi/workflowApiConfig';
import { getMediaReferenceUrls } from './connectedReferenceMedia';
import {
  mediaProviderRegistry, type AudioProviderRequest, type ImageProviderRequest, type VideoProviderRequest, type VideoProviderResult,
} from './mediaProviderRegistry';
import { executeRunningHubWorkflow } from './providers/runninghubWorkflow';

type CloudRoute =
  | { adapter: 'workflow-api'; id: string; manifest: WorkflowDefinition['workflowApi'] }
  | { adapter: 'runninghub'; id: string };

/** 只在指定了工作流的分支选择。未声明 adapter 的旧工作流仍由本地 ComfyUI 接收。 */
export function resolveCloudMediaRoute(
  kind: MediaKind, provider: string, workflow: WorkflowDefinition | undefined,
): CloudRoute | undefined {
  const adapter = workflow?.adapterType;
  if (adapter !== undefined && !['runninghub', 'comfyui', 'workflow-api'].includes(adapter)
    || provider === 'runninghubwf' && adapter !== undefined && adapter !== 'runninghub') {
    throw new Error('工作流定义缺失或执行类型不支持');
  }
  if (workflow && adapter === 'workflow-api') return { adapter, id: workflow.id, manifest: workflow.workflowApi };
  // 兼容各入口原有的缺失定义及不支持类型提示。
  if (kind === 'video' && provider === 'workflow-api') {
    throw new Error('工作流定义缺失或执行类型不支持');
  }
  if (provider === 'workflow-api') throw new Error('请先配置并选择工作流 API');
  return workflow && adapter === 'runninghub' ? { adapter, id: workflow.id } : undefined;
}

type WorkflowRequest = {
  route: CloudRoute;
  prompt: string;
  rawWorkflowPrompt: string;
  references: readonly MediaReference[];
  signal?: AbortSignal;
  beforeSubmit?: () => void | Promise<void>;
} & (
  | { kind: 'image'; params: AIImageGenParams; imageUrls: string[] }
  | { kind: 'video'; params: AIVideoGenParams }
  | { kind: 'audio'; params: AIAudioGenParams }
);

export async function dispatchCloudMedia(request: WorkflowRequest) {
  const { route, params, prompt, rawWorkflowPrompt, signal, beforeSubmit } = request;
  const references = {
    image: request.kind === 'image' ? request.imageUrls : getMediaReferenceUrls(request.references, 'image', 'local'),
    video: getMediaReferenceUrls(request.references, 'video', 'local'),
    audio: getMediaReferenceUrls(request.references, 'audio', 'local'),
  };
  if (route.adapter === 'workflow-api') {
    const inputs = { ...parseWorkflowApiFields(params.workflowInputs, route.manifest) };
    // 只有旧视频模板允许节点字段覆盖表单。v2 以 manifest 声明为准。
    if (request.kind === 'video' && route.manifest?.version !== 2) {
      const { seedanceDuration, seedanceResolution, seedanceRatio } = request.params;
      if (seedanceDuration !== undefined) inputs.duration = seedanceDuration;
      if (seedanceResolution !== undefined) inputs.resolution = seedanceResolution;
      if (seedanceRatio !== undefined) inputs.ratio = seedanceRatio;
    }
    return executeWorkflowApiMedia({
      workflowId: route.id, nodeId: params.nodeId, taskContext: params.workflowApiTaskContext,
      prompt, inputs, references, beforeSubmit,
    }, signal);
  }
  const outputs = await executeRunningHubWorkflow({
    ...params, workflowId: route.id, rawWorkflowPrompt, prompt, kind: request.kind, references,
  }, signal, beforeSubmit);
  return { url: outputs[0].url, runninghubOutputs: outputs, ...(outputs.taskReceipt ? { taskReceipt: outputs.taskReceipt } : {}) };
}

/**
 * 按入口选定的厂商延迟构造请求。适配器 ID 与用户配置的连接 ID 可以不同。
 * 只在未命中注册能力时返回 undefined，允许调用方继续处理声明式协议或专属模型。
 * 命中后总是返回 Promise，即使 adapter 异常返回空值也不能再尝试其他付费通道。
 */
export function dispatchRegisteredMedia(kind: 'image', provider: string, prepare: () => ImageProviderRequest): Promise<BatchImageResult> | undefined;
export function dispatchRegisteredMedia(kind: 'video', provider: string, prepare: () => VideoProviderRequest): Promise<VideoProviderResult> | undefined;
export function dispatchRegisteredMedia(kind: 'audio', provider: string, prepare: () => AudioProviderRequest): Promise<AudioGenerationResult> | undefined;
export function dispatchRegisteredMedia(...[kind, provider, prepare]:
  | ['image', string, () => ImageProviderRequest]
  | ['video', string, () => VideoProviderRequest]
  | ['audio', string, () => AudioProviderRequest]
) {
  if (provider === 'workflow-api') throw new Error('请先配置并选择工作流 API');
  switch (kind) {
    case 'image': {
      const adapter = mediaProviderRegistry.getImageAdapter(provider);
      return adapter && Promise.resolve(adapter.generateImage(prepare()));
    }
    case 'video': {
      const adapter = mediaProviderRegistry.getVideoAdapter(provider);
      return adapter && Promise.resolve(adapter.generateVideo(prepare()));
    }
    case 'audio': {
      const adapter = mediaProviderRegistry.getAudioAdapter(provider);
      return adapter && Promise.resolve(adapter.generateAudio(prepare()));
    }
  }
}
