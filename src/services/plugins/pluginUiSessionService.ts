/**
 * 主窗口内插件 UI 会话 Broker。
 *
 * iframe 与专用原生 Channel 使用不同的来源验证，共用同一个资源/effect/写回权威。
 */
import { convertFileSrc, isTauri } from '@tauri-apps/api/core';
import { isLocalMediaUrl as isLocalReference } from '../../utils/mediaUrl';
import { getLocale, type Locale } from '../../i18n';
import type { NodeType } from '../../types';
import { WSAGENT_IMAGE_PORT } from '../../types/wsagentShared';
import type {
  InstalledPlugin,
  PluginInvocationResources,
  PluginJsonValue,
  PluginNodeToolManifest,
  PluginUiReply,
  PluginUiRequestKind,
  PluginUiWindowBinding,
  PluginVideoReplicaJobSummary,
} from '../../types/plugin';
import { useAppStore } from '../../store/useAppStore';
import { resolveAppearanceMode } from '../appearance/appearanceRuntime';
import { resolvePluginDependencies } from './pluginDependencyService';
import { createPluginLifecycleScope } from './pluginLifecycleScope';
import {
  completeCanvasDerivation,
  isCanvasDerivationFresh,
  isCanvasDerivationTargetCurrent,
  registerCanvasDerivation,
  type CanvasDerivationGuard,
} from '../canvasDerivationGuard';
import { buildPluginModelCatalog, collectDeclaredModelCategories } from './pluginModelCatalog';
import { pluginMediaDestination, pluginModelChoices } from './pluginMediaDestination';
import { assertPluginCompatibility, PLUGIN_HOST } from './pluginHost';
import {
  collectTrustedNodeMediaReferences,
  executeNodePluginTool,
  executePluginUiHostEffect,
  parsePluginVideoReplicaEffect,
} from './pluginRuntime';
import {
  clearPluginInvocationResources,
  mintPluginInvocationResources,
  type PluginResourceReadContext,
} from './pluginResourceService';
import { executeWsagentPluginEffect, getWsagentPluginNode, isWsagentPluginEffect, isWsagentPluginTool } from './pluginWsagentSharedImages';
import { bindUiSliceGenerationTarget, executePluginUiSlice, isUiSliceEffect, openPluginUiSliceSession, UI_SLICE_PLUGIN_ID, UI_SLICE_TOOL_ID, type UiSliceSessionState } from './pluginUiSliceService';
import type { UiSliceImageCandidate } from './pluginUiSliceImageTask';

const MESSAGE_CHANNEL = 'ai-canvas-plugin-ui-v1';
const MAX_UI_EFFECTS = PLUGIN_HOST.limits.ui.ordinary;
const MAX_UI_RANGE_READS = PLUGIN_HOST.limits.ui.resourceRangeRead;
const MAX_UI_RANGE_BYTES = PLUGIN_HOST.limits.ui.resourceRangeBytes;
const MAX_UI_MEDIA_EFFECTS = PLUGIN_HOST.limits.ui.media;
const MAX_UI_EXPORT_EFFECTS = PLUGIN_HOST.limits.ui.resourceWrite;
const MAX_UI_SESSIONS = 4;
const MAX_UI_REQUESTS = PLUGIN_HOST.limits.ui.total;
const MAX_UI_NETWORK_EFFECTS = PLUGIN_HOST.limits.ui.network;
const MAX_REPLICA_JOB_QUERIES = 2048;
const MIN_REPLICA_JOB_QUERY_INTERVAL_MS = 250;
// 两个有限秒数相加也必须能安全转换为浏览器定时器的毫秒数。
const UI_SLICE_WAIT_DEFAULTS = { hostSeconds: 180, modelSeconds: 300, replySeconds: 30, maxSeconds: 1_073_741 };
export const MAX_UI_SLICE_CROP_GENERATIONS = 2048;
const MAX_UI_SETTINGS_EFFECTS = PLUGIN_HOST.limits.ui.settings;
const MAX_REQUEST_ID_LENGTH = 64;
const MAX_KIND_LENGTH = 32;
const MAX_JSON_DEPTH = 8;
const MAX_JSON_KEYS = 128;
const MAX_JSON_ARRAY = 256;
const MAX_JSON_STRING = 256_000;
const FORBIDDEN_NODE_INPUT_FIELDS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'filePath',
  'relativePath',
  'directorCaptureFilePaths',
]);

interface PluginUiRequestEnvelope {
  channel: typeof MESSAGE_CHANNEL;
  direction: 'request';
  sessionId: string;
  requestId: string;
  kind: string;
  payload: unknown;
}

interface PluginUiSession {
  lifecycle: ReturnType<typeof createPluginLifecycleScope>;
  sessionId: string;
  surface: 'tool-dialog';
  pluginId: string;
  sourceDigest: string;
  revisionDigest: string;
  dependencyFingerprint: string;
  uiDigest: string;
  tool: PluginNodeToolManifest;
  nodeId: string;
  projectId: string;
  parameters: Record<string, PluginJsonValue>;
  resources: PluginInvocationResources;
  guard: CanvasDerivationGuard;
  frameWindow?: Window;
  transport: 'frame' | 'native';
  ready: boolean;
  submitting: boolean;
  completed: boolean;
  unsubscribe?: () => void;
  effectBudget: number;
  rangeReadBudget?: number;
  rangeReadBytes?: number;
  playbackReadFailures?: number;
  mediaEffectBudget?: number;
  exportEffectBudget?: number;
  networkEffectBudget?: number;
  settingsEffectBudget?: number;
  mentionEffectBudget?: number;
  requestCount: number;
  requestInFlight: boolean;
  /** 后台任务观察会话不再拥有原 UI 的文件 grant 或画布写入租约。 */
  replicaJobId?: string;
  replicaJobLookupPending?: boolean;
  replicaJobQueryCount?: number;
  lastReplicaJobQueryAt?: number;
  effectAbortController?: AbortController;
  uiSlice?: UiSliceSessionState;
  uiSliceCropGenerations?: number;
  uiSliceReviewSequence?: number;
  sliceCandidates?: Map<string, UiSliceImageCandidate>;
  trustedMediaReferences: Set<string>;
  onClose: () => void;
  onRestart?: () => void;
  restartRequested?: boolean;
}

export interface PluginUiFrameSession {
  sessionId: string;
  src: string;
  attach: (frameWindow: Window | null) => void;
  updateTheme: (theme: 'dark' | 'light') => void;
  updateLocale: (locale: Locale) => void;
  dispose: () => void;
}

const sessions = new Map<string, PluginUiSession>();
let listenerInstalled = false;

function normalizeDigest(value: string | undefined, label: string): string {
  const digest = value?.trim().toLowerCase().replace(/^sha256-/, '');
  if (!digest || !/^[a-f0-9]{64}$/u.test(digest)) throw new Error(`${label}缺失或无效`);
  return digest;
}

function normalizeJson(value: unknown, depth = 0): PluginJsonValue | undefined {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return undefined;
  }
  if (depth > MAX_JSON_DEPTH) throw new Error(`插件界面数据嵌套深度不能超过 ${MAX_JSON_DEPTH} 层`);
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') {
    if (isLocalReference(value)) return undefined;
    if (value.length > MAX_JSON_STRING) throw new Error(`插件界面数据字符串不能超过 ${MAX_JSON_STRING} 个字符`);
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_JSON_ARRAY) throw new Error(`插件界面数据数组不能超过 ${MAX_JSON_ARRAY} 项`);
    return value
      .map((item) => normalizeJson(item, depth + 1))
      .filter((item): item is PluginJsonValue => item !== undefined);
  }
  if (typeof value === 'object') {
    const output: Record<string, PluginJsonValue> = {};
    const entries = Object.entries(value);
    if (entries.length > MAX_JSON_KEYS) throw new Error(`插件界面数据对象不能超过 ${MAX_JSON_KEYS} 个键`);
    for (const [key, item] of entries) {
      if (FORBIDDEN_NODE_INPUT_FIELDS.has(key)) continue;
      const normalized = normalizeJson(item, depth + 1);
      if (normalized !== undefined) output[key] = normalized;
    }
    return output;
  }
  return undefined;
}

function safeNodeData(
  tool: PluginNodeToolManifest,
  nodeData: Record<string, unknown>,
): Record<string, PluginJsonValue> {
  const data: Record<string, PluginJsonValue> = {};
  for (const field of tool.inputFields) {
    if (FORBIDDEN_NODE_INPUT_FIELDS.has(field)) continue;
    const normalized = normalizeJson(nodeData[field]);
    if (normalized !== undefined) data[field] = normalized;
  }
  return data;
}

function resolveLivePlugin(session: PluginUiSession, checkCanvas = true): InstalledPlugin {
  if (sessions.get(session.sessionId) !== session) throw new Error('插件界面会话已关闭');
  const state = useAppStore.getState();
  const plugin = state.installedPlugins.find((item) => item.id === session.pluginId);
  if (!plugin?.enabled) throw new Error('插件已停用或卸载');
  assertPluginCompatibility(plugin.manifest);
  if (plugin.sourceDigest !== session.sourceDigest || plugin.revisionDigest !== session.revisionDigest) {
    throw new Error('插件 revision 已变化');
  }
  const dependencies = resolvePluginDependencies(state.installedPlugins, session.pluginId);
  if (!dependencies.ready || dependencies.fingerprint !== session.dependencyFingerprint) throw new Error('插件依赖已变化');
  if (normalizeDigest(plugin.uiDigest ?? plugin.manifest.ui?.integrity, '插件界面摘要') !== session.uiDigest) {
    throw new Error('插件界面已更新');
  }
  if (state.currentProjectId !== session.projectId || !state.nodes.some((node) => node.id === session.nodeId)
    || !isCanvasDerivationTargetCurrent(session.guard, state)
    || (checkCanvas && !isCanvasDerivationFresh(session.guard, state))) {
    throw new Error('画布或项目已变化，插件界面会话已失效');
  }
  return plugin;
}

function modelCatalog(plugin: InstalledPlugin, tool: PluginNodeToolManifest) {
  if (!plugin.manifest.permissions.includes('models.read')) return [];
  const state = useAppStore.getState();
  return pluginModelChoices(buildPluginModelCatalog(state.config, collectDeclaredModelCategories(tool.dialog?.fields ?? [])),
    state.projectExecutionContext?.modelGeneration === 1, pluginMediaDestination(plugin, tool));
}

function availableTool(plugin: InstalledPlugin, session: PluginUiSession) {
  return {
    pluginId: plugin.id,
    pluginName: plugin.manifest.name,
    runtime: plugin.manifest.runtime,
    source: plugin.source,
    sourceDigest: plugin.sourceDigest,
    revisionDigest: plugin.revisionDigest,
    tool: session.tool,
    permissions: plugin.manifest.permissions,
  };
}

function resourceReadContext(session: PluginUiSession, plugin: InstalledPlugin): PluginResourceReadContext {
  return {
    pluginId: plugin.id,
    sourceDigest: session.sourceDigest,
    revisionDigest: session.revisionDigest,
    invocationId: session.sessionId,
    projectId: session.projectId,
    nodeId: session.nodeId,
    baseRevision: session.guard.baseRevision,
    expectedContext: session.guard.expectedContext,
    getState: useAppStore.getState,
    permissions: plugin.manifest.permissions,
    state: useAppStore.getState(),
  };
}

function replicaJobIdentity(session: PluginUiSession) {
  return {
    projectId: session.projectId, pluginId: session.pluginId, nodeId: session.nodeId,
    expectedContext: session.guard.expectedContext,
    sourceDigest: session.sourceDigest, revisionDigest: session.revisionDigest,
  };
}

function supportsReplicaJobs(plugin: InstalledPlugin): boolean {
  return plugin.manifest.apiVersion === 2 && plugin.manifest.runtime === 'python'
    && plugin.manifest.requiredCapabilities?.includes('video.replicaPipeline') === true;
}

function updateReplicaJobParameter(session: PluginUiSession, summary: PluginVideoReplicaJobSummary): void {
  if (session.replicaJobId && summary.jobId !== session.replicaJobId) throw new Error('复刻任务摘要与当前观察任务不匹配');
  if (Object.entries(replicaJobIdentity(session)).some(([key, value]) => key !== 'expectedContext'
    && summary[key as keyof PluginVideoReplicaJobSummary] !== value)) {
    throw new Error('复刻任务不属于当前插件界面会话');
  }
  const normalized = normalizeJson(summary);
  if (!normalized || typeof normalized !== 'object' || Array.isArray(normalized)) throw new Error('复刻任务摘要无效');
  session.parameters = { ...session.parameters, replicaJob: normalized };
}

function observeReplicaJob(session: PluginUiSession, summary: PluginVideoReplicaJobSummary): void {
  if (typeof summary.jobId !== 'string' || !/^video-replica-[a-zA-Z0-9-]{1,80}$/u.test(summary.jobId)) throw new Error('复刻任务 ID 无效');
  updateReplicaJobParameter(session, summary);
  session.replicaJobId = summary.jobId;
  session.replicaJobLookupPending = false;
  clearPluginInvocationResources(session.sessionId);
  session.resources = { self: [], incoming: [], inputs: {}, package: [], derived: [] };
  session.trustedMediaReferences.clear();
  completeCanvasDerivation(session.guard);
}

function postResponse(
  session: PluginUiSession,
  requestId: string,
  result: { ok: boolean; value?: unknown; error?: string },
): void {
  session.frameWindow?.postMessage({
    channel: MESSAGE_CHANNEL,
    direction: 'response',
    sessionId: session.sessionId,
    requestId,
    ...result,
  }, '*');
}

function closeSession(sessionId: string, notify: boolean, restart = false): void {
  const session = sessions.get(sessionId);
  if (!session) return;
  sessions.delete(sessionId);
  void session.lifecycle.dispose().catch(() => undefined);
  if (notify) queueMicrotask(restart && session.onRestart ? session.onRestart : session.onClose);
}

function parseRequest(data: unknown): PluginUiRequestEnvelope | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const raw = data as Record<string, unknown>;
  if (raw.channel !== MESSAGE_CHANNEL || raw.direction !== 'request') return null;
  if (typeof raw.sessionId !== 'string' || raw.sessionId.length > 64) return null;
  if (typeof raw.requestId !== 'string' || raw.requestId.length > MAX_REQUEST_ID_LENGTH) return null;
  if (typeof raw.kind !== 'string' || raw.kind.length > MAX_KIND_LENGTH) return null;
  return raw as unknown as PluginUiRequestEnvelope;
}

async function handleRequest(event: MessageEvent): Promise<void> {
  const request = parseRequest(event.data);
  if (!request) return;
  const session = sessions.get(request.sessionId);
  if (!session || session.transport !== 'frame' || !session.frameWindow || event.source !== session.frameWindow) return;
  const reply = await dispatchRequest(session, request);
  if (sessions.get(session.sessionId) !== session) return;
  postResponse(session, request.requestId, reply);
  finishRequest(session);
}

function finishRequest(session: PluginUiSession): void {
  if (session.completed) closeSession(session.sessionId, true, session.restartRequested === true);
}

function readUiSliceWait(value: unknown) {
  if (value === undefined) return UI_SLICE_WAIT_DEFAULTS;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('切图等待设置无效');
  const record = value as Record<string, unknown>;
  const seconds = (key: string) => {
    const number = record[key];
    if (typeof number !== 'number' || !Number.isInteger(number) || number < 0 || number > UI_SLICE_WAIT_DEFAULTS.maxSeconds) {
      throw new Error(`切图等待时间必须为 0 至 ${UI_SLICE_WAIT_DEFAULTS.maxSeconds} 秒的整数`);
    }
    return number;
  };
  return { hostSeconds: seconds('hostSeconds'), modelSeconds: seconds('modelSeconds'), replySeconds: seconds('replySeconds') };
}

class UiSliceOperationTimeout extends Error {}

function pauseUiSliceCropQueue(error: string) {
  return { ok: true as const, value: { type: 'model.generate', ok: false, error, uiSliceQueuePaused: true } };
}

async function waitForUiSliceOperation<T>(
  operation: Promise<T>, controller: AbortController, seconds: number, label: string,
): Promise<T> {
  const { signal } = controller;
  let rejectOnAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    rejectOnAbort = () => reject(signal.reason);
    if (signal.aborted) rejectOnAbort();
    else signal.addEventListener('abort', rejectOnAbort, { once: true });
  });
  const timer = seconds === 0 ? undefined : setTimeout(() => {
    controller.abort(new UiSliceOperationTimeout(`${label}在 ${seconds} 秒内未完成，已停止等待。`));
  }, seconds * 1_000);
  try {
    return await Promise.race([aborted, operation]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', rejectOnAbort);
  }
}

export function getUiSliceReviewSequence(pluginId: string, toolId: string, payload: Record<string, unknown> | undefined): number | undefined {
  if (pluginId !== UI_SLICE_PLUGIN_ID || toolId !== UI_SLICE_TOOL_ID || !payload) return undefined;
  const { type, uiSliceCrop, uiSliceReviewSequence: sequence } = payload;
  const review = (type === 'model.generate' && uiSliceCrop !== true) || type === 'image.uiSlice.inspect' || type === 'image.uiSlice.ocr';
  return review && typeof sequence === 'number' && Number.isSafeInteger(sequence) && sequence > 0 ? sequence : undefined;
}

async function dispatchRequest(
  session: PluginUiSession,
  request: { kind: string; payload: unknown },
): Promise<PluginUiReply> {
  if (!session.ready || session.completed || sessions.get(session.sessionId) !== session) {
    return { ok: false, error: '插件界面会话不可用' };
  }
  const effectPayload = request.kind === 'effect' && request.payload && typeof request.payload === 'object' && !Array.isArray(request.payload)
    ? request.payload as Record<string, unknown> : undefined;
  const effectType = effectPayload?.type;
  const modelInput = effectType === 'model.generate' ? effectPayload : undefined;
  const cropGeneration = modelInput?.uiSliceCrop === true;
  const sliceCropRequest = cropGeneration && session.pluginId === UI_SLICE_PLUGIN_ID && session.tool.id === UI_SLICE_TOOL_ID;
  const reviewSequence = getUiSliceReviewSequence(session.pluginId, session.tool.id, effectPayload);
  if (reviewSequence !== undefined && reviewSequence <= (session.uiSliceReviewSequence ?? 0)) {
    return { ok: false, error: '切图识别请求已处理' };
  }
  const replicaObservation = !!session.replicaJobId && request.kind === 'effect'
    && (effectType === 'video.replicaJob.status' || effectType === 'video.replicaJob.cancel' || effectType === 'video.replicaJob.restart');
  const playbackRead = request.kind === 'effect' && effectType === 'video.readPlayback';
  if (playbackRead && (session.playbackReadFailures ?? 0) >= 4) return { ok: false, error: '播放预览读取已失效，请重新打开插件' };
  const ordinaryRequest = request.kind !== 'close' && !replicaObservation && !playbackRead && !sliceCropRequest && reviewSequence === undefined;
  if (ordinaryRequest && session.requestCount >= MAX_UI_REQUESTS) {
    return { ok: false, error: '插件界面请求次数已达上限' };
  }
  const exclusive = request.kind === 'effect'
    || request.kind === 'set-parameters'
    || request.kind === 'submit';
  if (exclusive && session.requestInFlight) {
    const error = '插件界面已有操作正在执行';
    return sliceCropRequest ? pauseUiSliceCropQueue(error) : { ok: false, error };
  }
  if (ordinaryRequest) session.requestCount += 1;
  if (exclusive) session.requestInFlight = true;
  let draining: Promise<unknown> | undefined;
  const waitForSlice = async <T>(operation: Promise<T>, controller: AbortController, seconds: number, label: string) => {
    try {
      return await waitForUiSliceOperation(operation, controller, seconds, label);
    } finally {
      if (controller.signal.aborted) draining = operation;
    }
  };
  try {
    const plugin = resolveLivePlugin(session, !session.replicaJobId);
    const uiSliceTool = plugin.id === UI_SLICE_PLUGIN_ID && session.tool.id === UI_SLICE_TOOL_ID
      && plugin.manifest.requiredCapabilities?.includes('image.uiSlice');
    if (reviewSequence !== undefined) {
      if (!uiSliceTool) throw new Error('当前插件工具不能使用切图能力');
      session.uiSliceReviewSequence = reviewSequence;
    }
    if (session.replicaJobId && (request.kind === 'set-parameters' || request.kind === 'submit'
      || (request.kind === 'effect' && !replicaObservation))) {
      throw new Error('当前界面仅观察已启动任务；不能执行普通操作或再次提交');
    }
    switch (request.kind) {
      case 'context': {
        if (session.replicaJobId) {
          const { getPluginVideoReplicaJob } = await import('./pluginVideoReplicaJobService');
          const summary = await getPluginVideoReplicaJob(replicaJobIdentity(session), session.replicaJobId);
          resolveLivePlugin(session, false);
          updateReplicaJobParameter(session, summary);
        }
        const state = useAppStore.getState();
        const node = state.nodes.find((item) => item.id === session.nodeId);
        if (!node) throw new Error('源节点已不存在');
        const data = safeNodeData(session.tool, node.data);
        const appliedTheme = typeof document === 'undefined' ? undefined : document.documentElement.dataset.theme;
        return {
          ok: true,
          value: {
            host: uiSliceTool ? {
              ...PLUGIN_HOST, uiSliceWait: UI_SLICE_WAIT_DEFAULTS, uiSliceDraft: true,
              uiSliceRetainsSnapshots: true, uiSliceTextWorkpack: true, uiSliceGenerationHistory: true,
              uiSliceLocalOcr: isTauri() && typeof navigator !== 'undefined' && /^win/i.test(navigator.platform),
              uiSliceSelectionPlacement: true,
              uiSliceCropGenerationLimit: MAX_UI_SLICE_CROP_GENERATIONS, uiSliceOriginalImages: true, uiSliceUnlimitedReview: true,
            } : PLUGIN_HOST,
            surface: session.surface,
            theme: appliedTheme === 'light' || appliedTheme === 'dark' ? appliedTheme
              : resolveAppearanceMode(state.appearancePreview?.mode ?? state.config.appearance?.mode ?? state.config.theme),
            locale: getLocale(),
            node: { id: session.nodeId, type: node.data.type as NodeType, data },
            models: modelCatalog(plugin, session.tool),
            parameters: session.parameters,
            resources: session.resources,
          },
        };
      }
      case 'effect': {
        let cropModels;
        if (cropGeneration) {
          if (!uiSliceTool) throw new Error('当前插件工具不能使用切图生图');
          const used = session.uiSliceCropGenerations ?? 0;
          if (used >= MAX_UI_SLICE_CROP_GENERATIONS) throw new Error('切图生图次数已达上限，请重新打开插件');
          session.uiSliceCropGenerations = used + 1;
          cropModels = modelCatalog(plugin, session.tool).filter((model) => model.category === 'image');
          const refs = modelInput?.imageUrls;
          if (!cropModels.some((model) => model.id === modelInput?.modelId)
            || modelInput?.resourceIds !== undefined || !Array.isArray(refs) || refs.length !== 1
            || typeof refs[0] !== 'string' || refs[0].length > MAX_JSON_STRING
            || !/^data:image\/(?:png|webp);base64,[A-Za-z0-9+/]+=*$/u.test(refs[0])) {
            throw new Error('切图生图需要当前插件的一张内联裁片和可用的生图模型');
          }
        }
        const waits = uiSliceTool && (isUiSliceEffect(effectType) || effectType === 'model.generate')
          ? readUiSliceWait((request.payload as Record<string, unknown>).uiSliceWait) : undefined;
        if (isUiSliceEffect(effectType)) {
          if (!waits) {
            throw new Error('当前插件工具不能使用切图能力');
          }
          if (reviewSequence === undefined) {
            const limit = effectType === 'image.uiSlice.publish' ? MAX_UI_EXPORT_EFFECTS : MAX_UI_EFFECTS;
            const budget = effectType === 'image.uiSlice.publish' ? 'exportEffectBudget' : 'mediaEffectBudget';
            if ((session[budget] ?? 0) >= limit) throw new Error('本次切图操作达到上限，请重新打开插件');
            session[budget] = (session[budget] ?? 0) + 1;
          }
          const controller = new AbortController();
          session.effectAbortController = controller;
          try {
            const operation = executePluginUiSlice({
              type: effectType, payload: request.payload, resources: session.resources,
              context: resourceReadContext(session, plugin), signal: controller.signal,
              state: session.uiSlice ??= {}, candidates: session.sliceCandidates, assertFresh: () => { resolveLivePlugin(session); },
            });
            const value = await waitForSlice(operation, controller, waits.hostSeconds, '切图操作');
            return { ok: true, value: { type: effectType, ok: true, value: normalizeJson(value) } };
          } finally {
            if (session.effectAbortController === controller) session.effectAbortController = undefined;
          }
        }
        if (isWsagentPluginEffect(effectType)) {
          const target = useAppStore.getState().nodes.find((node) => node.id === session.nodeId);
          if (!target || !getWsagentPluginNode(plugin, session.tool.id, target.data)) throw new Error('共享素材操作只对 WSAGENT 互联节点开放');
          const controller = new AbortController();
          session.effectAbortController = controller;
          const inserting = effectType === 'wsagent.sharedImages.insert';
          if (inserting) session.submitting = true;
          try {
            const value = await executeWsagentPluginEffect({
              type: effectType, payload: request.payload, resources: session.resources,
              context: resourceReadContext(session, plugin), signal: controller.signal,
              assertFresh: () => { resolveLivePlugin(session); },
            });
            // 成功插入与普通提交一样推进画布 revision，并结束本次界面会话。
            resolveLivePlugin(session, !inserting);
            if (inserting) {
              session.completed = true;
              useAppStore.getState().showToast('共享图片已插入画布');
            }
            return { ok: true, value: { type: effectType, ok: true, value: normalizeJson(value) } };
          } finally {
            if (inserting) session.submitting = false;
            if (session.effectAbortController === controller) session.effectAbortController = undefined;
          }
        }
        if (effectType === 'video.replicaJob.start' || effectType === 'video.replicaJob.status' || effectType === 'video.replicaJob.cancel' || effectType === 'video.replicaJob.restart') {
          if (!supportsReplicaJobs(plugin)) throw new Error('插件未声明完整视频任务能力');
          const effect = parsePluginVideoReplicaEffect(request.payload);
          const service = await import('./pluginVideoReplicaJobService');
          resolveLivePlugin(session, !session.replicaJobId);
          if (effect.type === 'video.replicaJob.start') {
            const controller = new AbortController();
            session.effectAbortController = controller;
            const summary = await service.startPluginVideoReplicaJob({
              ...replicaJobIdentity(session), tool: availableTool(plugin, session),
              resources: session.resources, resourceReadContext: resourceReadContext(session, plugin), signal: controller.signal,
              uiParameters: session.parameters,
            }, effect).finally(() => {
              if (session.effectAbortController === controller) session.effectAbortController = undefined;
            });
            resolveLivePlugin(session);
            if ('jobId' in summary) observeReplicaJob(session, summary);
            return { ok: true, value: { type: effect.type, ok: true, value: summary } };
          }
          if (!session.replicaJobId || effect.jobId !== session.replicaJobId) throw new Error('只能查询或取消当前界面绑定的复刻任务');
          if (effect.type === 'video.replicaJob.restart') {
            if (!session.onRestart) throw new Error('当前入口不支持重新开始，请关闭后重新打开插件');
            const summary = await service.getPluginVideoReplicaJob(replicaJobIdentity(session), effect.jobId);
            resolveLivePlugin(session, false);
            if (!['succeeded', 'failed', 'cancelled'].includes(summary.status)) {
              throw new Error('任务尚未确认结束，请先查询已有提交状态；不能重新开始');
            }
            updateReplicaJobParameter(session, summary);
            // 先回复，再由入口撤销旧会话并重建窗口绑定；不在旧 binding 上重新授权或付费重投。
            session.restartRequested = true;
            session.completed = true;
            return { ok: true, value: { type: effect.type, ok: true, value: summary } };
          }
          if ((session.replicaJobQueryCount ?? 0) >= MAX_REPLICA_JOB_QUERIES) throw new Error('复刻任务查询达到 2048 次上限，请重新打开插件');
          const now = Date.now();
          if (effect.type === 'video.replicaJob.status' && session.lastReplicaJobQueryAt !== undefined
            && now - session.lastReplicaJobQueryAt < MIN_REPLICA_JOB_QUERY_INTERVAL_MS) {
            throw new Error('复刻任务查询间隔不能小于 250 毫秒');
          }
          session.replicaJobQueryCount = (session.replicaJobQueryCount ?? 0) + 1;
          if (effect.type === 'video.replicaJob.status') session.lastReplicaJobQueryAt = now;
          const summary = effect.type === 'video.replicaJob.cancel'
            ? await service.cancelPluginVideoReplicaJob(replicaJobIdentity(session), effect.jobId)
            : await service.getPluginVideoReplicaJob(replicaJobIdentity(session), effect.jobId);
          resolveLivePlugin(session, false);
          updateReplicaJobParameter(session, summary);
          return { ok: true, value: { type: effect.type, ok: true, value: summary } };
        }
        if (playbackRead) {
          // Broker 只接受当前会话预览的下一块；不放宽普通资源读取与其他 effect 额度。
        } else if (effectType === 'prompt.mentions') {
          if ((session.mentionEffectBudget ?? 0) >= PLUGIN_HOST.limits.ui.promptMentions) throw new Error('本次会话引用查询达到 96 次上限，请重新打开插件');
          session.mentionEffectBudget = (session.mentionEffectBudget ?? 0) + 1;
        } else if (effectType === 'network.request') {
          if ((session.networkEffectBudget ?? 0) >= MAX_UI_NETWORK_EFFECTS) throw new Error('本次会话网络请求达到 16 次上限');
          session.networkEffectBudget = (session.networkEffectBudget ?? 0) + 1;
        } else if (effectType === 'settings.get' || effectType === 'settings.set' || effectType === 'settings.delete') {
          if ((session.settingsEffectBudget ?? 0) >= MAX_UI_SETTINGS_EFFECTS) throw new Error('本次会话设置操作达到 64 次上限');
          session.settingsEffectBudget = (session.settingsEffectBudget ?? 0) + 1;
        } else if (effectType === 'resource.readRange') {
          const length = (request.payload as Record<string, unknown>).length;
          if (typeof length !== 'number' || !Number.isSafeInteger(length) || length <= 0 || length > 256 * 1024) {
            throw new Error('资源单次读取必须为 1–256 KiB 范围内的整数字节数');
          }
          if ((session.rangeReadBudget ?? 0) >= MAX_UI_RANGE_READS
            || (session.rangeReadBytes ?? 0) + length > MAX_UI_RANGE_BYTES) {
            throw new Error('本次会话分段读取达到 96 次或 16 MiB 上限');
          }
          // 按请求量预留额度，失败也计数；不占用模型调用额度，不改变资源授权校验。
          session.rangeReadBudget = (session.rangeReadBudget ?? 0) + 1;
          session.rangeReadBytes = (session.rangeReadBytes ?? 0) + length;
        } else if (effectType === 'video.extractFrames' || effectType === 'video.detectShots' || effectType === 'video.inspectFrame' || effectType === 'video.preparePlayback'
          || effectType === 'image.lineArt') {
          if ((session.mediaEffectBudget ?? 0) >= MAX_UI_MEDIA_EFFECTS) throw new Error('本地媒体操作达到 96 次上限，请重新打开插件');
          session.mediaEffectBudget = (session.mediaEffectBudget ?? 0) + 1;
        } else if (effectType === 'resource.export' || effectType === 'resource.createText') {
          if ((session.exportEffectBudget ?? 0) >= MAX_UI_EXPORT_EFFECTS) throw new Error('本次会话导出达到 12 次上限');
          session.exportEffectBudget = (session.exportEffectBudget ?? 0) + 1;
        } else if (!cropGeneration && reviewSequence === undefined) {
          if (session.effectBudget >= MAX_UI_EFFECTS) throw new Error(`宿主操作不能超过 ${MAX_UI_EFFECTS} 次`);
          session.effectBudget += 1;
        }
        const controller = new AbortController();
        session.effectAbortController = controller;
        try {
          let sliceImage;
          const readContext = resourceReadContext(session, plugin);
          if (modelInput?.uiSliceSelection !== undefined) {
            const snapshot = session.uiSlice?.snapshot;
            if (!uiSliceTool || !snapshot || modelInput.uiSliceSourceSha256 !== snapshot.sourceSha256
              || typeof modelInput.uiSliceDescription !== 'string' || !modelInput.uiSliceDescription.trim()
              || modelInput.uiSliceDescription.length > 8192 || typeof modelInput.uiSliceSelection !== 'string' || !modelInput.uiSliceSelection
              || modelInput.uiSliceSelection.length > 8192 || !cropGeneration && (!Array.isArray(modelInput.resourceIds)
                || modelInput.resourceIds.length !== 1 || modelInput.resourceIds[0] !== session.resources.self[0]?.resourceId
                || modelInput.imageUrls !== undefined)) throw new Error('切图来源或选区无效');
            const selection = JSON.parse(modelInput.uiSliceSelection);
            if (!selection || typeof selection !== 'object' || Array.isArray(selection)
              || (cropGeneration ? !selection.label || !Number.isSafeInteger(selection.index) || !selection.rect || !Array.isArray(selection.rings)
                : !selection.name || !selection.reason)) throw new Error('切图缺少选区或待补项信息');
            sliceImage = { sourceSha256: snapshot.sourceSha256, sourceWidth: snapshot.width, sourceHeight: snapshot.height,
              description: modelInput.uiSliceDescription, selection: modelInput.uiSliceSelection,
              previousId: typeof modelInput.uiSlicePreviousId === 'string' ? modelInput.uiSlicePreviousId : undefined,
              ...(modelInput.uiSlicePlacement === undefined ? {} : { target: bindUiSliceGenerationTarget(readContext, session.resources,
                snapshot, selection, modelInput.uiSlicePlacement, modelInput.uiSliceAssumeSrgb, cropGeneration) }),
              candidates: session.sliceCandidates ??= new Map() };
          }
          const operation = executePluginUiHostEffect({
            pluginId: plugin.id,
            toolId: session.tool.id,
            projectId: session.projectId,
            title: session.tool.title,
            permissions: plugin.manifest.permissions,
            nodeId: session.nodeId,
            effect: request.payload,
            sliceImage,
            models: cropModels ?? modelCatalog(plugin, session.tool),
            trustedMediaReferences: session.trustedMediaReferences,
            resources: session.resources,
            resourceReadContext: readContext,
            signal: controller.signal,
          });
          const result = await (waits && effectType === 'model.generate'
            ? waitForSlice(operation, controller, waits.modelSeconds, '模型调用')
            : operation);
          resolveLivePlugin(session);
          if (playbackRead && !result.ok) session.playbackReadFailures = (session.playbackReadFailures ?? 0) + 1;
          return { ok: true, value: result };
        } finally {
          if (session.effectAbortController === controller) session.effectAbortController = undefined;
        }
      }
      case 'set-parameters': {
        const patch = normalizeJson(request.payload);
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('参数更新必须是对象');
        session.parameters = normalizeJson({ ...session.parameters, ...patch }) as Record<string, PluginJsonValue>;
        return { ok: true, value: true };
      }
      case 'submit': {
        const record = request.payload && typeof request.payload === 'object' && !Array.isArray(request.payload)
          ? request.payload as Record<string, unknown> : {};
        const submitted = record.data;
        let waits: ReturnType<typeof readUiSliceWait> | undefined = uiSliceTool ? UI_SLICE_WAIT_DEFAULTS : undefined;
        if (submitted !== undefined) {
          if (!submitted || typeof submitted !== 'object' || Array.isArray(submitted)) {
            throw new Error('提交参数必须是对象');
          }
          const data = normalizeJson(submitted) as Record<string, PluginJsonValue>;
          if (uiSliceTool) {
            waits = readUiSliceWait(data.uiSliceWait);
            delete data.uiSliceWait;
          }
          session.parameters = normalizeJson({ ...session.parameters, ...data }) as Record<string, PluginJsonValue>;
        }
        const controller = new AbortController();
        session.effectAbortController = controller;
        session.submitting = true;
        const candidateId = session.parameters.uiSliceCandidateId;
        const sliceCandidate = uiSliceTool && typeof candidateId === 'string' ? session.sliceCandidates?.get(candidateId) : undefined;
        if (uiSliceTool && (session.tool.output.fields.includes('uiSliceSource') || candidateId !== undefined || session.sliceCandidates?.size) && !sliceCandidate) {
          throw new Error('请从本窗口选择已生成的完整候选');
        }
        const operation = executeNodePluginTool(
          availableTool(plugin, session),
          session.nodeId,
          session.parameters,
          {
            invocationId: session.sessionId,
            guard: session.guard,
            sliceCandidate,
            resources: session.resources,
            trustedMediaReferences: session.trustedMediaReferences,
            signal: controller.signal,
          },
        );
        await (waits ? waitForSlice(operation, controller, waits.hostSeconds, '添加到画布') : operation);
        // 工具自身已在提交前检查 guard；成功写回会推进 revision，不能把自己的提交误判为过期。
        resolveLivePlugin(session, false);
        session.completed = true;
        return { ok: true, value: true };
      }
      case 'close': {
        session.completed = true;
        return { ok: true, value: true };
      }
      case 'toast': {
        const payload = normalizeJson(request.payload);
        const record = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
        const message = typeof record.message === 'string' ? record.message.slice(0, 240) : '';
        useAppStore.getState().showToast(message, record.type === 'error' ? 'error' : 'success');
        return { ok: true, value: true };
      }
      default:
        throw new Error(`未知请求: ${request.kind}`);
    }
  } catch (error) {
    if (sliceCropRequest && error instanceof UiSliceOperationTimeout) return pauseUiSliceCropQueue(error.message);
    if (playbackRead) session.playbackReadFailures = (session.playbackReadFailures ?? 0) + 1;
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    const settle = () => {
      if (exclusive) session.requestInFlight = false;
      if (request.kind === 'submit') {
        session.submitting = false;
        session.effectAbortController = undefined;
      }
      if (!session.completed) {
        try { resolveLivePlugin(session, !session.submitting && !session.replicaJobId); } catch { closeSession(session.sessionId, true); }
      }
    };
    if (draining) void draining.then(settle, settle);
    else settle();
  }
}

function ensureListener(): void {
  if (listenerInstalled) return;
  listenerInstalled = true;
  window.addEventListener('message', (event) => void handleRequest(event));
}

interface CreatePluginUiSessionOptions {
  plugin: InstalledPlugin;
  tool: PluginNodeToolManifest;
  nodeId: string;
  exportName: string;
  parameters?: Record<string, PluginJsonValue>;
  onClose: () => void;
  onRestart?: () => void;
  /** 只允许宿主重开入口请求；插件初始参数不能伪造此标记。 */
  startNewReplica?: boolean;
}

async function createSession(
  options: CreatePluginUiSessionOptions,
  transport: PluginUiSession['transport'],
): Promise<{ session: PluginUiSession; globalExport: string }> {
  if (sessions.size >= MAX_UI_SESSIONS) throw new Error(`同时最多打开 ${MAX_UI_SESSIONS} 个插件界面`);
  const state = useAppStore.getState();
  const plugin = state.installedPlugins.find((item) => item.id === options.plugin.id);
  if (!plugin?.enabled) throw new Error('插件已停用或卸载');
  if (!resolvePluginDependencies(state.installedPlugins, plugin.id).ready) throw new Error('插件必需依赖不可用');
  const sourceDigest = normalizeDigest(plugin.sourceDigest, '插件源码摘要');
  const revisionDigest = normalizeDigest(plugin.revisionDigest, '插件 revision 摘要');
  if (normalizeDigest(options.plugin.sourceDigest, '插件源码摘要') !== sourceDigest
    || normalizeDigest(options.plugin.revisionDigest, '插件 revision 摘要') !== revisionDigest) {
    throw new Error('插件 revision 已变化');
  }
  const tool = plugin.manifest.contributes.nodeTools.find((item) => item.id === options.tool.id);
  if (!tool || tool.dialog?.ui !== options.exportName || !plugin.manifest.permissions.includes('ui.custom')) {
    throw new Error('插件工具界面声明不匹配');
  }
  const ui = plugin.manifest.ui;
  if (!ui) throw new Error('插件没有声明自定义界面');
  const globalExport = ui.exports[options.exportName];
  if (!globalExport) throw new Error(`插件未导出组件: ${options.exportName}`);
  const uiDigest = normalizeDigest(plugin.uiDigest ?? ui.integrity, '插件界面摘要');
  const projectId = state.currentProjectId;
  if (!projectId) throw new Error('当前项目不存在');
  const sessionId = crypto.randomUUID();
  const guard = registerCanvasDerivation(state, options.nodeId, {
    onCancel: () => closeSession(sessionId, true),
  });
  if (!guard) throw new Error('无法创建插件界面保护');
  try {
    const parameters = normalizeJson(options.parameters ?? {});
    if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) {
      throw new Error('插件界面初始参数无效');
    }
    // 此字段只能由宿主绑定的任务摘要注入，不能采信调用方传来的观察身份。
    delete parameters.replicaJob;
    delete parameters.replicaLastJob;
    delete parameters.replicaRestart;
    const targetNode = state.nodes.find((node) => node.id === options.nodeId);
    if (!targetNode || !tool.nodeTypes.includes(targetNode.data.type as NodeType)) throw new Error('插件目标节点无效');
    const wsagentTool = isWsagentPluginTool(plugin.id, tool.id);
    const wsagentNode = wsagentTool ? getWsagentPluginNode(plugin, tool.id, targetNode.data) : undefined;
    if (wsagentTool && !wsagentNode) throw new Error('WSAGENT 互联节点声明不匹配');
    const session: PluginUiSession = {
      lifecycle: createPluginLifecycleScope(),
      sessionId, surface: 'tool-dialog', pluginId: plugin.id, sourceDigest, revisionDigest, uiDigest,
      dependencyFingerprint: resolvePluginDependencies(state.installedPlugins, plugin.id).fingerprint,
      tool, nodeId: options.nodeId, projectId, parameters, guard, transport,
      resources: { self: [], incoming: [], inputs: {}, package: [], derived: [] },
      ready: false, submitting: false, completed: false,
      effectBudget: 0, requestCount: 0, requestInFlight: false,
      trustedMediaReferences: collectTrustedNodeMediaReferences(
        targetNode.data.type as NodeType, safeNodeData(tool, targetNode.data),
      ),
      onClose: options.onClose,
      onRestart: options.onRestart,
    };
    let nativeSliceSession: ReturnType<typeof openPluginUiSliceSession> | undefined;
    const uiSliceTool = plugin.id === UI_SLICE_PLUGIN_ID && tool.id === UI_SLICE_TOOL_ID
      && plugin.manifest.requiredCapabilities?.includes('image.uiSlice');
    if (uiSliceTool) {
      session.lifecycle.defer(async () => { await (await nativeSliceSession)?.(); });
    }
    session.lifecycle.defer(() => completeCanvasDerivation(session.guard));
    session.lifecycle.defer(() => clearPluginInvocationResources(session.sessionId));
    session.lifecycle.defer(() => session.sliceCandidates?.clear());
    session.lifecycle.defer(() => session.effectAbortController?.abort());
    session.lifecycle.defer(() => { session.unsubscribe?.(); });
    // 在异步 mint 前占用配额并监听失效，避免关闭/切项目后再注册一个迟到会话。
    sessions.set(sessionId, session);
    session.unsubscribe = useAppStore.subscribe(() => {
      try {
        // 提交中的普通 revision 变更由执行链每轮/写回前的 guard 检查负责。
        resolveLivePlugin(session, !session.submitting && !session.completed && !session.replicaJobId && !session.replicaJobLookupPending);
      } catch { closeSession(sessionId, true); }
    });
    if (supportsReplicaJobs(plugin)) {
      // 尚未 ready，不允许 effect；查找期间只保持版本/项目/节点身份，找到任务后完成旧 guard。
      session.replicaJobLookupPending = true;
      const { findPluginVideoReplicaJob, getPluginVideoReplicaJobUiParameters } = await import('./pluginVideoReplicaJobService');
      const summary = await findPluginVideoReplicaJob(replicaJobIdentity(session));
      resolveLivePlugin(session, false);
      if (summary) {
        const restored = await getPluginVideoReplicaJobUiParameters(replicaJobIdentity(session), summary.jobId);
        resolveLivePlugin(session, false);
        session.parameters = { ...session.parameters, ...normalizeJson(restored) as Record<string, PluginJsonValue> };
        if (['queued', 'preparing', 'generating', 'composing', 'paused', 'unknown'].includes(summary.status)) {
          observeReplicaJob(session, summary);
          session.ready = true;
          return { session, globalExport };
        }
        updateReplicaJobParameter(session, summary);
        session.parameters.replicaLastJob = session.parameters.replicaJob;
        delete session.parameters.replicaJob;
        if (options.startNewReplica) session.parameters.replicaRestart = true;
      }
      session.replicaJobLookupPending = false;
      resolveLivePlugin(session);
    }
    session.resources = await mintPluginInvocationResources({
      pluginId: plugin.id,
      sourceDigest,
      revisionDigest,
      invocationId: sessionId,
      projectId,
      nodeId: options.nodeId,
      baseRevision: guard.baseRevision,
      expectedContext: guard.expectedContext,
      getState: useAppStore.getState,
      access: wsagentNode
        ? wsagentNode.resourceAccess?.incoming && tool.resourceAccess?.incoming
          && wsagentNode.resourceAccess.portIds?.includes(WSAGENT_IMAGE_PORT) && plugin.manifest.permissions.includes('files.connected.read')
          ? { incoming: true, portIds: [WSAGENT_IMAGE_PORT] } : undefined
        : tool.resourceAccess,
      inputPorts: wsagentNode?.inputs,
      packageResources: plugin.manifest.resources,
      state,
    });
    resolveLivePlugin(session);
    if (uiSliceTool) {
      nativeSliceSession = openPluginUiSliceSession({ pluginId: session.pluginId, sourceDigest,
        revisionDigest, invocationId: sessionId }, transport === 'native');
      await nativeSliceSession;
      resolveLivePlugin(session);
    }
    session.ready = true;
    return { session, globalExport };
  } catch (error) {
    closeSession(sessionId, false);
    // mint 可能在撤销之后才返回，必须再清理一次新增的 grant。
    clearPluginInvocationResources(sessionId);
    completeCanvasDerivation(guard);
    throw error;
  }
}

export async function createPluginUiFrameSession(options: CreatePluginUiSessionOptions): Promise<PluginUiFrameSession> {
  ensureListener();
  const { session, globalExport } = await createSession(options, 'frame');
  const { sessionId, uiDigest, pluginId } = session;
  try {
    const bundleUrl = new URL(convertFileSrc(pluginId, 'plugin-ui'));
    bundleUrl.searchParams.set('digest', uiDigest);
    const bundle = bundleUrl.toString();
    const query = new URLSearchParams({ session: sessionId, export: globalExport, bundle });
    return {
      sessionId,
      src: `/plugin-ui-host.html?${query.toString()}`,
      attach: (frameWindow) => {
        const current = sessions.get(sessionId);
        if (current && frameWindow) current.frameWindow = frameWindow;
      },
      updateTheme: (theme) => {
        const current = sessions.get(sessionId);
        current?.frameWindow?.postMessage({
          channel: MESSAGE_CHANNEL,
          direction: 'event',
          sessionId,
          kind: 'theme',
          value: theme,
        }, '*');
      },
      dispose: () => closeSession(sessionId, false),
      updateLocale: (locale) => {
        const current = sessions.get(sessionId);
        current?.frameWindow?.postMessage({
          channel: MESSAGE_CHANNEL,
          direction: 'event',
          sessionId,
          kind: 'locale',
          value: locale,
        }, '*');
      },
    };
  } catch (error) {
    closeSession(sessionId, false);
    throw error;
  }
}

/** 仅交给主窗口窗口服务；不在 window、事件总线或持久化状态上暴露。 */
export async function createPluginUiNativeSession(options: CreatePluginUiSessionOptions) {
  const { session, globalExport } = await createSession(options, 'native');
  const binding: PluginUiWindowBinding = Object.freeze({
    sessionId: session.sessionId,
    identity: Object.freeze({
      pluginId: session.pluginId, sourceDigest: session.sourceDigest, revisionDigest: session.revisionDigest,
      uiDigest: session.uiDigest, toolId: session.tool.id,
    }),
    projectId: session.projectId, nodeId: session.nodeId, canvasRevision: session.guard.baseRevision,
    ...(session.guard.expectedContext ? { expectedContext: session.guard.expectedContext } : {}),
  });
  return {
    binding,
    globalExport,
    isActive: () => sessions.get(session.sessionId) === session,
    request: (kind: PluginUiRequestKind, payload: unknown) => dispatchRequest(session, { kind, payload }),
    finishRequest: () => finishRequest(session),
    dispose: () => closeSession(session.sessionId, false),
  };
}
