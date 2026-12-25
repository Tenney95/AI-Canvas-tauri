/** 插件只能领用本轮宿主产物。凭据、原文件路径、回执和下载地址留在主窗口。 */
import { useAppStore } from '../../store/useAppStore';
import type { AudioGenerationResult, ImageGenerationResult, MediaTaskReceipt } from '../../types/aiTypes';
import type { PluginJsonValue } from '../../types/plugin';
import type { MediaKind } from '../../types/media';
import { PLUGIN_MEDIA_TARGET_HINT } from './pluginMediaDestination';
import { claimMediaSubmission } from '../ai/mediaSubmissionGuard';
import { sameMediaReceipt } from '../ai/mediaTaskReceipt';
import { sha256BytesHex } from '../mediaDataUrl';
import { bindMediaTaskContext, completeMediaNodeTask, getPendingTasksForProject, pauseMediaTask,
  readPluginMediaResult, removeFailedMediaTask } from '../pollManager';
import { saveCloudWorkflowOutputs } from '../workflowExecutionService';

type Output = Pick<AudioGenerationResult, 'url' | 'workflowApiOutputs' | 'runninghubOutputs' | 'mediaDownloadAccess' | 'taskReceipt'
  | 'bytes' | 'title' | 'lyrics' | 'format'> & Pick<ImageGenerationResult, 'additionalResults' | 'expectedOutputCount'>;

const aliases = new WeakMap<Set<string>, Map<string, string>>();
const referenceBase = 'asset://localhost/plugin-result/';

function expose(scope: Set<string>, url: string) {
  const refs = aliases.get(scope) ?? new Map<string, string>();
  aliases.set(scope, refs);
  const ref = referenceBase + crypto.randomUUID();
  refs.set(ref, url);
  return ref;
}

/** 只在原会话内解析完整引用。不能拼接路径、参数或将其他调用的引用当作输入。 */
export function pluginMediaUrl(scope: Set<string>, value: string): string {
  if (!value.startsWith(referenceBase)) return value;
  const result = aliases.get(scope)?.get(value);
  if (!result) throw new Error('插件媒体引用已失效');
  return result;
}

export function resolvePluginMediaFields<T extends Record<string, PluginJsonValue>>(scope: Set<string>, values: T): T {
  if (!aliases.has(scope)) return values;
  const result = { ...values };
  for (const key of ['imageUrl', 'videoUrl', 'audioUrl', 'sourceUrl', 'thumbnailUrl', 'output']) {
    const value = values[key];
    if (typeof value === 'string' && value.startsWith(referenceBase)) Object.assign(result, { [key]: pluginMediaUrl(scope, value) });
  }
  return result;
}

function digest(data: unknown) {
  return sha256BytesHex(new TextEncoder().encode(JSON.stringify(data)));
}

interface PluginMediaRequest {
  projectId: string;
  nodeId: string;
  pluginId: string;
  toolId?: string;
  revisionDigest: string;
  sourceDigest: string;
  kind: MediaKind;
  request: unknown;
  scope: Set<string>;
  signal?: AbortSignal;
  assertFresh: () => void;
  execute: (trackingId: string, beforeSubmit: () => void) => Promise<Output>;
}

export async function deliverPluginModelMedia(input: PluginMediaRequest): Promise<PluginJsonValue> {
  const { projectId, nodeId, pluginId, kind, signal, scope } = input;
  const assertCurrent = () => {
    input.assertFresh();
    const state = useAppStore.getState();
    if (state.currentProjectId !== projectId || state.projectExecutionContext?.modelGeneration === 1) {
      throw new Error(PLUGIN_MEDIA_TARGET_HINT);
    }
  };
  assertCurrent();
  const release = claimMediaSubmission(projectId, [nodeId]);
  if (!release) throw new Error('该节点仍有媒体操作，未重复提交');
  let receipt: MediaTaskReceipt | undefined;
  let unbind: (() => void) | undefined;
  try {
    const trackingId = 'plugin-media-' + await digest([projectId, pluginId, input.toolId, nodeId]);
    const requestId = await digest([input.sourceDigest, input.revisionDigest, kind, input.request]);
    assertCurrent();
    if (useAppStore.getState().nodes.some((node) => node.id === trackingId)) throw new Error('插件目标与画布节点冲突');
    const pending = () => getPendingTasksForProject(projectId).find((item) => item.nodeId === trackingId);
    const previous = pending();
    if (previous?.terminalFailure) removeFailedMediaTask(previous);
    const retained = pending();
    if (retained && (retained.mediaContext?.pluginDelivery?.requestId !== requestId
      || retained.mediaContext.pluginDelivery.anchorNodeId !== nodeId || retained.nodeType !== `ai-${kind}`)) {
      throw new Error('原插件任务未交付，请先用原设置取回或核对原任务，未重新提交');
    }
    unbind = bindMediaTaskContext(trackingId, { projectId, pluginDelivery: { anchorNodeId: nodeId, requestId, pluginId, toolId: input.toolId } },
      (current) => { receipt = current; });
    const check = () => {
      assertCurrent();
      if (receipt && !sameMediaReceipt(pending(), receipt)) throw new Error('插件任务已变化，未交付');
    };
    let result: Output;
    if (retained) {
      receipt = retained;
      const { urls, mediaDownloadAccess } = await readPluginMediaResult(receipt, requestId, signal);
      result = { url: urls[0], mediaDownloadAccess, expectedOutputCount: retained.expectedImageOutputs, additionalResults: urls.slice(1).map((url) => ({ url, width: 0, height: 0 })) };
    } else {
      result = await input.execute(trackingId, check);
      if (result.taskReceipt) {
        if (result.taskReceipt.nodeId !== trackingId || result.taskReceipt.projectId !== projectId
          || receipt && !sameMediaReceipt(receipt, result.taskReceipt)) throw new Error('插件结果身份不匹配');
        receipt = result.taskReceipt;
      }
    }
    check();
    const cloud = result.workflowApiOutputs ?? result.runninghubOutputs;
    const sources = [result, ...result.additionalResults ?? []];
    if (!result.url || (result.expectedOutputCount ?? 1) > (cloud?.length ?? sources.length)) {
      throw new Error('插件模型返回的候选不完整，未自动补发');
    }
    let saved: string[];
    if (cloud?.length) saved = cloud.map((output) => output.url);
    else if (kind === 'audio' && result.bytes) {
      const { persistAudioGenerationResult } = await import('../ai/generateAudio');
      const audio = await persistAudioGenerationResult(result, projectId, '插件音频', signal);
      if (audio.persistence === 'failed') throw new Error('音频保存失败');
      saved = [audio.mediaUrl];
    } else {
      const outputs = await saveCloudWorkflowOutputs(sources.map(({ url }) => ({ url, kind })), projectId,
        '插件媒体', () => { check(); return true; }, '插件', { signal, receipt, mediaDownloadAccess: result.mediaDownloadAccess });
      saved = outputs.map((output) => output.url);
    }
    check();
    const [url, ...additionalUrls] = saved.map((item) => expose(scope, item));
    if (receipt) {
      completeMediaNodeTask(receipt);
      if (pending()) throw new Error('原插件任务尚未确认交付');
    }
    return { url, ...(additionalUrls.length ? { additionalUrls } : {}),
      ...(kind === 'audio' ? { title: result.title ?? null, lyrics: result.lyrics ?? null } : {}) };
  } catch (cause) {
    if (receipt) pauseMediaTask(receipt, cause, receipt.taskId ? 'delivery_pending' : 'submit_unknown');
    assertCurrent();
    throw new Error(receipt ? '插件生成尚未交付，请按原设置继续取回。提交状态未知时请先到平台核对。' : '插件媒体调用失败，请检查模型和输入', { cause });
  } finally {
    unbind?.();
    release();
  }
}
