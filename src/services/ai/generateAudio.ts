/**
 * ai/generateAudio — 音频生成入口
 */
import { collectAudioSpeechReferences, resolveAudioSpeechWorkflow, stripAudioSpeechReferences } from './audioSpeechSettings';
import { resolveNodeReferences } from '../nodeReferenceService';
import { loadGlobalDramaAssetsForPrompt } from '../dramaAssetPrompt';
import { useAppStore } from '../../store/useAppStore';
import { executeWorkflowApiMedia } from '../workflowApi/workflowApiAdapter';
import { parseWorkflowApiFields } from '../workflowApi/workflowApiConfig';
import { isRunningHubWorkflow, getCloudWorkflowPersistedOutput } from '../workflowExecutionService';
import { executeRunningHubWorkflow } from './providers/runninghubWorkflow';
import { splitRunningHubPrompt } from './providers/runninghubWorkflowInputs';
import { executeComfyUIAudioGenerate } from '../comfyWorkflow/comfyWorkflowService';
import {
  createMediaDataUrlBudget,
  isTauriEnv,
  persistMediaUrlToProjectData,
  saveBinaryToProjectData,
} from '../fileService';
import { resolveMediaReferenceUrl } from '../uploadService';
import type { AIAudioGenParams, AudioGenerationResult, MediaReference } from '../../types/aiTypes';
import type { MediaPersistenceStatus } from '../../types/media';
import { resolveGeneralModel, resolveGeneralModelConnection } from './helpers';
import { isNativeVideoSubmissionGuard } from './nativeMedia/nativeVideoSubmission';
import { resolveProviderCatalogId } from './providerPolicies';
import { isVolcengineSeedAudioModel } from './providers/volcengineAudio';
import {
  collectConnectedReferenceMedia,
  getMediaReferenceUrl,
  getMediaReferenceUrls,
  mergeMediaReferences,
  warnIfTooManyReferences,
} from './connectedReferenceMedia';
import { collectPromptNodeMediaUrls, resolvePromptWithMediaRefs } from './promptResolver';
import { compileVideoReferencePrompt } from './referencePrompt';
import { getRunningHubModel } from './providers/runninghubModelManifest';
import { executeGeneralAsyncTask } from './apimartGen';
import { retainCompletedMediaResults, runConfiguredModelProtocol } from './modelProtocolRuntime';
import { createMediaDownloadAccess } from './mediaDownloadAccess';
import { mediaProviderRegistry } from './mediaProviderRegistry';
import { mapAudioParameters } from './audioParameterMappings';
import { libapiAudioVariables, usesLibapiModelProtocol } from './providers/libapiModelManifest';
import { minimaxAudioVariables, resolveMinimaxBaseUrl, resolveMinimaxExecutionProfile, usesMinimaxModelProtocol } from './providers/minimaxModelManifest';
import { prepareNextRouterAudio, usesNextRouterAudioProtocol } from './providers/nextRouterAudio';

export interface PersistedAudioGenerationResult {
  mediaUrl: string;
  outputUrl: string;
  sourceUrl?: string;
  filePath?: string;
  /** 落盘状态；failed 表示音频已生成但 mediaUrl 仍是临时地址。 */
  persistence: MediaPersistenceStatus;
  persistError?: string;
}

export const AUDIO_PERSIST_FAILED_MESSAGE = '音频未能写入项目目录，当前是临时地址';

const NEXT_ROUTER_AUDIO_FORMATS: Record<string, AudioGenerationResult['format']> = {
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/ogg': 'opus', 'audio/opus': 'opus', 'audio/aac': 'aac',
  'audio/flac': 'flac', 'audio/x-flac': 'flac', 'audio/wav': 'wav', 'audio/x-wav': 'wav',
};

function normalizeProtocolAudioResult(url: string, nextRouter = false): AudioGenerationResult {
  const match = /^data:(audio\/[^;,]+);base64,([a-z\d+/=\s]+)$/i.exec(url);
  if (!match) return { url };
  let bytes: Uint8Array;
  try {
    const binary = atob(match[2].replace(/\s/g, ''));
    bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    throw new Error('音频模型返回的 Base64 数据无效');
  }
  const mime = match[1].toLowerCase();
  const format = nextRouter ? NEXT_ROUTER_AUDIO_FORMATS[mime] : mime === 'audio/wav' ? 'wav' : undefined;
  return { url, bytes, ...(format ? { format } : {}) };
}

async function resolveGeneralAudioReferenceUrls(
  references: readonly MediaReference[],
  provider: string | undefined,
  signal?: AbortSignal,
): Promise<string[]> {
  const budget = createMediaDataUrlBudget('本次音频模型参考媒体');
  const results: string[] = [];
  const audioReferences = references.filter((reference) => reference.kind === 'audio');
  for (const reference of audioReferences) {
    if (signal?.aborted) throw signal.reason ?? new DOMException('请求已取消', 'AbortError');
    const url = getMediaReferenceUrl(reference);
    // 方舟参考音频统一经当前连接的 TOS；其他通用协议沿用已有 data URL 传输。
    results.push(await resolveMediaReferenceUrl(url, {
      ...(provider ? { provider } : {}),
      mode: provider ? 'publicUrl' : 'dataUrl', kind: 'audio', signal, dataUrlBudget: budget,
    }));
  }
  return results;
}

function buildSafeAudioFileName(label: string, format: string): string {
  const printableLabel = Array.from(label, (character) =>
    character.charCodeAt(0) < 32 ? '_' : character,
  ).join('');
  const safeLabel = printableLabel
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim()
    .slice(0, 80) || '生成音频';
  return `${safeLabel}.${format}`;
}

/**
 * 把同步 TTS 二进制或异步远程音频统一保存为节点可持久化的结果。
 * 落盘失败不会抛出（取消除外），但会如实记在 persistence/persistError 上：调用方必须区分
 * 「生成成功」和「已保存到项目」，否则临时地址失效后产物就打不开了。
 */
export async function persistAudioGenerationResult(
  result: AudioGenerationResult,
  projectId: string | null | undefined,
  label: string,
  signal?: AbortSignal,
): Promise<PersistedAudioGenerationResult> {
  signal?.throwIfAborted();
  const cloud = getCloudWorkflowPersistedOutput(result.workflowApiOutputs ?? result.runninghubOutputs, result.url);
  if (cloud) return cloud;
  const shouldPersist = !!projectId && isTauriEnv();
  let saved: { filePath?: string; assetUrl?: string; sourceUrl?: string } | null = null;
  let persistError: string | undefined;
  if (shouldPersist) {
    try {
      saved = result.bytes
        ? await saveBinaryToProjectData(
            result.bytes,
            projectId!,
            buildSafeAudioFileName(label, result.format || 'wav'),
          )
        : await persistMediaUrlToProjectData(result.url, projectId!, 'ai-audio', label,
          result.mediaDownloadAccess || signal ? { ...(result.mediaDownloadAccess ? { mediaDownloadAccess: result.mediaDownloadAccess } : {}),
            ...(signal ? { signal } : {}) } : undefined);
      if (!saved?.filePath) persistError = AUDIO_PERSIST_FAILED_MESSAGE;
    } catch (error) {
      if (signal?.aborted) throw error;
      persistError = error instanceof Error ? error.message : AUDIO_PERSIST_FAILED_MESSAGE;
    }
  }
  // 二进制写入开始后无法撤销；只阻止取消后的交付，不删除已写入的项目文件。
  signal?.throwIfAborted();

  const mediaUrl = saved?.assetUrl || result.url;
  // 只有落盘成功才回收 blob，失败时保留它，用户仍能在本次会话里重试保存
  if (saved?.filePath && result.url.startsWith('blob:')) URL.revokeObjectURL(result.url);
  return {
    mediaUrl,
    // 落盘成功后来源要改指项目文件，否则节点会把临时地址一起持久化
    outputUrl: result.bytes ? mediaUrl : (saved?.sourceUrl ?? result.url),
    sourceUrl: result.bytes ? undefined : (saved?.sourceUrl ?? result.url),
    filePath: saved?.filePath,
    persistence: saved?.filePath ? 'saved' : shouldPersist ? 'failed' : 'skipped',
    persistError,
  };
}

export async function generateAudio(
  params: AIAudioGenParams,
  signal?: AbortSignal,
  beforeSubmit?: () => void | Promise<void>,
): Promise<AudioGenerationResult> {
  const { model, provider } = params;
  let rawPrompt = params.prompt;
  const rawWorkflowPrompt = rawPrompt;
  const state = useAppStore.getState();
  if (state.projectExecutionContext?.modelGeneration === 1) {
    if (!isNativeVideoSubmissionGuard(beforeSubmit)) throw new Error('此原生音频调用缺少原画布提交守卫，未提交请求');
  }
  if (!params.workflowId && isVolcengineSeedAudioModel(model, provider)) {
    const adapter = mediaProviderRegistry.getAudioAdapter('volcengine');
    if (!adapter) throw new Error('火山方舟音频适配器不可用');
    return adapter.generateAudio({ params, prompt: rawPrompt, referenceAudioUrls: [], signal, beforeSubmit });
  }
  const globalAssets = await loadGlobalDramaAssetsForPrompt(`${rawPrompt}\n${JSON.stringify(params.workflowInputs ?? {})}`, state);
  if (signal?.aborted) throw new DOMException('请求已取消', 'AbortError');
  if (useAppStore.getState().currentProjectId !== state.currentProjectId) throw new Error('项目已切换，请重新生成音频');
  const selectedWorkflow = params.workflowId ? state.workflows.find((item) => item.id === params.workflowId) : undefined;
  if (isRunningHubWorkflow(selectedWorkflow)) rawPrompt = splitRunningHubPrompt(rawWorkflowPrompt).prompt;
  if (resolveAudioSpeechWorkflow(selectedWorkflow)) {
    const invalid = collectAudioSpeechReferences(rawPrompt, params.nodeId, state.nodes, state.edges,
      state.dramaAssets, selectedWorkflow, params.workflowInputs, globalAssets).find((reference) => !reference.url);
    if (invalid) throw new Error(`参考语音已失效：${invalid.label}，请重新选择`);
  }

  const isRunningHub = params.workflowId ? isRunningHubWorkflow(selectedWorkflow) : provider === 'runninghub';
  const runninghubMedia = isRunningHub ? await resolvePromptWithMediaRefs(rawPrompt, { preserveBindings: true }) : undefined;
  // 参考音频通过独立媒体通道传递，不混入朗读正文。
  const mentionedMedia = runninghubMedia ?? collectPromptNodeMediaUrls(rawPrompt, globalAssets);
  const connectedMedia = collectConnectedReferenceMedia(params.nodeId);
  const connectedReferences = runninghubMedia ? connectedMedia.references.map((reference) => {
    const local = runninghubMedia.references.find((candidate) => candidate.kind === 'image' && reference.kind === 'image'
      && candidate.sourceNodeId === reference.sourceNodeId && candidate.sourceNodeId
      && state.nodes.find((node) => node.id === candidate.sourceNodeId)?.data.imageUrl === reference.url);
    return local ? { ...reference, url: local.url } : reference;
  }) : connectedMedia.references;
  const references = mergeMediaReferences(mentionedMedia.references, connectedReferences);
  // 只有明确的音乐合同使用素材编号；语音及未声明用途的工作流不能朗读素材标记或角色说明。
  const runninghubMusic = !params.workflowId && provider === 'runninghub' && getRunningHubModel(model)?.audioPurpose === 'music';
  const prompt = runninghubMedia ? runninghubMusic
    ? compileVideoReferencePrompt(runninghubMedia, references, { target: 'local' })
    : stripAudioSpeechReferences(runninghubMedia.segments?.filter((segment): segment is string => typeof segment === 'string').join('') ?? '', state.nodes)
    : resolveNodeReferences(stripAudioSpeechReferences(rawPrompt, state.nodes), globalAssets);
  const referenceAudioUrls = getMediaReferenceUrls(references, 'audio', runninghubMedia ? 'local' : 'remote');
  warnIfTooManyReferences({ audio: referenceAudioUrls.length });

  // ComfyUI 工作流执行路径：连线音频兜底填充工作流的 audio IO 节点
  if (params.workflowId) {
    const workflow = useAppStore.getState().workflows.find((item) => item.id === params.workflowId);
    if (provider === 'workflow-api' && workflow?.adapterType !== 'workflow-api') throw new Error('请先配置并选择工作流 API');
    if (workflow?.adapterType === 'workflow-api') {
      const result = await executeWorkflowApiMedia({ workflowId: workflow.id, nodeId: params.nodeId, taskContext: params.workflowApiTaskContext,
        prompt, inputs: parseWorkflowApiFields(params.workflowInputs, workflow.workflowApi), references: {
          image: getMediaReferenceUrls(references, 'image', 'local'), video: getMediaReferenceUrls(references, 'video', 'local'), audio: getMediaReferenceUrls(references, 'audio', 'local'),
        }, beforeSubmit }, signal);
      return { ...normalizeProtocolAudioResult(result.url), ...result };
    }
    if (isRunningHubWorkflow(workflow)) {
      const outputs = await executeRunningHubWorkflow({ ...params, workflowId: params.workflowId, rawWorkflowPrompt, prompt, kind: 'audio', references: {
        image: getMediaReferenceUrls(references, 'image', 'local'), video: getMediaReferenceUrls(references, 'video', 'local'), audio: getMediaReferenceUrls(references, 'audio', 'local'),
      } }, signal, beforeSubmit);
      return { ...normalizeProtocolAudioResult(outputs[0].url), runninghubOutputs: outputs };
    }
    const comfyReferences = mergeMediaReferences((await resolvePromptWithMediaRefs(rawPrompt)).references, connectedMedia.references);
    return executeComfyUIAudioGenerate(
      { ...params, prompt },
      signal,
      getMediaReferenceUrls(comfyReferences, 'audio', 'local'),
      { imageUrls: getMediaReferenceUrls(comfyReferences, 'image', 'local'), videoUrls: getMediaReferenceUrls(comfyReferences, 'video', 'local') },
      beforeSubmit,
    );
  }

  if (provider === 'workflow-api') throw new Error('请先配置并选择工作流 API');
  const registeredAdapter = mediaProviderRegistry.getAudioAdapter(provider);
  if (registeredAdapter) {
    return registeredAdapter.generateAudio({ params, prompt, referenceAudioUrls, referenceMedia: references, signal, beforeSubmit });
  }

  // ── 通用模型音频生成 ──
  if (provider === 'general') {
    let gm = resolveGeneralModel(model);
    if (!gm) throw new Error('未找到该通用模型配置\n请在「设置 → API Key」中检查');
    const connection = resolveGeneralModelConnection(model);
    if (!connection) throw new Error(`通用模型 "${gm.name}" 的连接配置不存在`);
    if (!connection.baseUrl) throw new Error(`通用模型 "${gm.name}" 未配置接口地址`);
    const catalogId = connection.definition?.id ?? resolveProviderCatalogId(connection.providerConfigId, connection.provider);
    if (catalogId === 'minimax') gm = { ...gm, executionProfile: resolveMinimaxExecutionProfile(gm.modelId, gm.executionProfile) };
    if (gm.executionProfile) {
      const isLibapi = catalogId === 'libapi';
      const usesLibapiProtocol = isLibapi && usesLibapiModelProtocol(gm.modelId, gm.executionProfile);
      const usesMinimaxProtocol = catalogId === 'minimax' && usesMinimaxModelProtocol(gm.modelId, gm.executionProfile);
      const usesNextRouter = catalogId === 'next-router' && usesNextRouterAudioProtocol(gm.modelId, gm.executionProfile);
      if (usesMinimaxProtocol) resolveMinimaxBaseUrl(connection.baseUrl);
      if (usesLibapiProtocol || usesMinimaxProtocol || usesNextRouter) {
        // 旧语音收集器只收视频／音频节点；完整解析还覆盖无连线图片、资产及角色素材引用。
        const hasReferences = references.length || (await resolvePromptWithMediaRefs(rawPrompt, { preserveBindings: true })).references.length;
        if (hasReferences) {
          if (usesNextRouter) throw new Error('Next Router 当前音频模型不接收参考素材，请移除引用和连线后再生成');
          if (usesMinimaxProtocol) throw new Error('MiniMax 当前语音合成不接收参考素材；请填写已有音色 ID，声音克隆需先在官方平台完成。本次尚未提交生成请求');
          throw new Error('LibAPI 当前语音与音乐生成不接受参考素材；声音克隆需先在平台创建音色 ID，再填写到语音参数。本次尚未提交生成请求');
        }
      }
      if (usesLibapiProtocol && params.autoGenerateLyrics) {
        throw new Error('LibAPI 音乐由模型直接生成歌词，请关闭「自动生成歌词」的单独步骤，或填写自定义歌词。本次尚未提交生成请求');
      }
      // 已核对合同先验证参数，避免无效音色或素材被上传后才发现请求不能执行。
      const variables = {
        model: gm.modelId,
        prompt,
        audioVoice: params.audioVoice,
        audioFormat: params.audioFormat,
        audioSpeed: params.audioSpeed,
        duration: params.musicDuration,
        musicTitle: params.musicTitle,
        musicLyrics: params.musicLyrics,
        musicBpm: params.musicBpm,
        n: 1,
        batchCount: 1,
      };
      const nextRouter = usesNextRouter
        ? prepareNextRouterAudio(gm.modelId, gm.executionProfile, variables, params.autoGenerateLyrics) : undefined;
      const effectiveVariables = usesLibapiProtocol ? libapiAudioVariables(gm.modelId, variables)
        : usesMinimaxProtocol ? minimaxAudioVariables(gm.modelId, variables) : nextRouter?.variables ?? variables;
      const referenceProvider = resolveProviderCatalogId(connection.providerConfigId, connection.provider) === 'volcengine'
        ? connection.providerConfigId : undefined;
      const protocolAudioUrls = await resolveGeneralAudioReferenceUrls(references, referenceProvider, signal);
      const urls = await runConfiguredModelProtocol({
        model: nextRouter ? { ...gm, executionProfile: nextRouter.profile } : gm,
        category: 'audio',
        nodeId: params.nodeId,
        signal,
        beforeSubmit,
        variables: {
          ...effectiveVariables,
          audioUrls: protocolAudioUrls,
          audioUrl: protocolAudioUrls[0],
          referenceAudioUrls: protocolAudioUrls,
        },
      });
      const url = urls[0];
      if (!url) throw new Error('音频生成完成但未返回结果');
      return { ...normalizeProtocolAudioResult(url, usesNextRouter), ...(urls.taskReceipt ? { taskReceipt: urls.taskReceipt } : {}),
        ...(urls.mediaDownloadAccess ? { mediaDownloadAccess: urls.mediaDownloadAccess } : {}) };
    }
    const result = await executeGeneralAsyncTask(
      connection.apiKey,
      connection.baseUrl,
      gm.modelId,
      prompt,
      'audios',
      connection.providerConfigId,
      params.nodeId,
      signal,
      mapAudioParameters('standard', gm.modelId, {
        model: gm.modelId,
        prompt,
        batchCount: 1,
      }),
      beforeSubmit,
      `general/${gm.id}`,
    );
    const access = createMediaDownloadAccess(connection.providerConfigId, connection.baseUrl, { type: 'bearer' });
    const urls = retainCompletedMediaResults([result.url], access, params.nodeId, 'audio', 1, result.taskReceipt, state.currentProjectId);
    return { ...result, mediaDownloadAccess: access, ...(urls.taskReceipt ? { taskReceipt: urls.taskReceipt } : {}) };
  }

  // 无 workflowId 时暂不支持直接调用 API，提示配置
  throw new Error('音频生成需要选择 ComfyUI 工作流\n请在模型选择器中导入并选择工作流');
}
