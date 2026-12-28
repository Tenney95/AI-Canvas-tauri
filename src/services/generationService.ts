/**
 * generationService — 独立于对话框的节点生成执行器
 *
 * 供 Toolbar 快捷指令直接调用，也供 AINodeDialog 复用。
 */
import { ANIMATION_FRAME_GRIDS } from '../types';
import { t } from '../i18n';
import { pickImageOutputParameters, resolveConfiguredImageOutput } from './ai/imageOutputParameters';
import { buildAnimationSpritePrompt, resolveAnimationSheetAspectRatio } from './ai/animationPrompt';
import { animationProcessing, animationResultPatch } from './animationService';
import { matchesTextGenerationTarget, resolveGenerationSelection } from './generationInput';
import type { AppConfig, BaseNodeData, ImagePostProcess } from '../types';
import type { GenerationRecovery, MediaTaskReceipt, TextGenerationResult } from '../types/aiTypes';
import { imageJobCount, unresolvedImageSiblings } from './ai/imageBatchSafety';
import { generateText, generateTextResult, generateImage, generateImagesBatch, generateVideo, generateAudio, buildPanoramaPrompt } from './aiService';
import { isCodexTextRef } from './ai/codexTextModel';
import { persistAudioGenerationResult } from './ai/generateAudio';
import { TextVideoInputError } from './ai/textVideoInput';
import { MediaPersistenceError, moveToTrash, type PersistedProjectMedia } from './fileService';
import {
  applyImageBatchResults,
  failImageBatchNodes,
  prepareImageBatchNodes,
} from './imageBatchService';
import { derivedNodePlacement, generateId } from '../store/store.utils';
import { useAppStore, type AppState } from '../store/useAppStore';
import {
  parseProjectModelRef,
  resolveProjectGenerationPrompt,
} from './projectSettingsService';
import { postProcessDramaExtractOutput, prepareDramaExtractPrompt } from './dramaAssetExtract';
import {
  attachScriptReferenceReport, loadScriptReferenceGlobalAssets, readScriptReferenceReport, requestsScriptReferenceReport,
} from './scriptReferenceService';
import { convertFileSrc } from '@tauri-apps/api/core';
import { resolveVideoSubmissionControls } from './ai/videoRequestResolver';
import { resolveMetasoNodeVideoResolution } from './ai/providers/metasoModelManifest';
import { generateShotlistRows } from './shotlistService';
import { recordMediaNodeHistory } from './ai/mediaNodeHistory';
import { persistMediaResult } from './ai/mediaResultPersistence';
import { savedWorkflowMedia } from './workflowExecutionService';
import { registerCanvasDerivation, isCanvasDerivationFresh, completeCanvasDerivation } from './canvasDerivationGuard';
import { videoInputFingerprint, videoInputFingerprintMaterial } from './videoBatchPlanning';
import { registerNativeVideoSubmissionGuard } from './ai/nativeMedia/nativeVideoSubmission';
import { bindNativeMediaOperationObserver, readNativeMediaOperationObserver, readNativeMediaOrigin, type NativeMediaOperationObserver } from './ai/nativeMedia/nativeMediaOrigin';
import { claimImageBatchSubmission, claimMediaSubmission } from './ai/mediaSubmissionGuard';
import { mediaOutputStamp } from './ai/mediaTaskReceipt';
import { isMediaOperationActive } from './ai/polling/pendingTaskLedger';
import { nativeMediaInputMaterial } from './ai/nativeMedia/nativeMediaInput';
import { nativeMediaOutputArtifactId } from './ai/nativeMedia/nativeMediaCollectionCanvas';
import { beginComfyNodeDelivery, cancelNodePolling, cleanupNodePolling, completeComfyNodeTask, completeMediaNodeTask, getPendingTasksForProject, pauseComfyNodeDelivery, pauseMediaNodeTask, pauseMediaTask, prepareMediaNodeGeneration, registerMediaNodeOperation, registerNodePolling, isMediaTaskPausedError, refreshNativeMediaNodeRecovery } from './pollManager';
import { isNativeMediaNodeBusy, recordVideoSaveDiagnostic, scheduleLegacyVideoResume, trackNativeMediaNodeRun, type PendingTask } from './pollManager';
import { PollTaskFailedError } from './pollTask';
import { isProjectExpectedContextCurrent } from './projectExecutionContext';
import { getGenerationNodeType, getMediaGenerationCategory, resolveGenerationNodeData } from '../utils/nodeGeneration';
import { hasScriptImageReference } from './ai/scriptImageReferences';
import { applyGenerationCameraPrompt } from './shotlistPromptService';
import { resolveImageOutputsPerJob, resolveImageParameterCapability } from './ai/mediaModelCapabilities';
import { resolveCharacterDirection } from './ai/characterDirection';
import { resolveConfiguredImageBackground, resolveConfiguredImageQuality } from './ai/modelCapabilityValidation';
import { historyMediaTaskReceipt, isHistoryMediaDownloadFailure, isHistoryMediaDownloadPending, sameHistoryMediaTask } from './historyMediaRecovery';
import { configValuesEqual } from './configPatch';

export interface GenerationResult {
  success: boolean;
  message?: string;
  imageOutputCount?: number;
  /** 已交付部分结果，批量执行必须暂停依赖而非把这次交付当作完整成功。 */
  partial?: true;
  recovery?: GenerationRecovery;
}

const DIRECTION_IMAGE_FIELDS = ['filePath', 'imageUrl', 'sourceUrl', 'thumbnailUrl', 'relativePath',
  'storageRootRef', 'artifactId', 'assetId', 'mediaVersion', 'mattingMask', 'annotation', 'annotationLayer'] as const;

function sameDirectionImage(first: BaseNodeData, second: BaseNodeData): boolean {
  return DIRECTION_IMAGE_FIELDS.every((field) => configValuesEqual(first[field], second[field]));
}

async function addCharacterDirectionGrid(
  nodeId: string,
  original: { filePath?: string } | { nativeOperationId: string },
  ownsGeneration: (state: AppState) => boolean,
  notify: AppState['showToast'],
  requireAlpha: boolean,
): Promise<void> {
  const state = useAppStore.getState();
  if (!ownsGeneration(state)) return;
  const source = state.nodes.find((node) => node.id === nodeId);
  const filePath = source?.data.filePath;
  const failed = () => notify(t('原图已生成，8 向宫格处理失败'), 'error');
  if (!source || source.data.status !== 'success' || !filePath
    || ('nativeOperationId' in original
      ? !source.data.relativePath || source.data.artifactId !== nativeMediaOutputArtifactId(original.nativeOperationId, 0)
      : filePath !== original.filePath)) {
    failed();
    return;
  }
  // 原生交付会推进画布 revision，宫格从已交付的产物重新登记派生。
  const guard = registerCanvasDerivation(state, nodeId);
  if (!guard) return;
  const currentSource = () => {
    const current = useAppStore.getState();
    const node = current.nodes.find((item) => item.id === nodeId);
    return ownsGeneration(current) && isCanvasDerivationFresh(guard, current)
      && node && node.type === source.type && node.data.status === 'success'
      && sameDirectionImage(node.data, source.data) ? { current, node } : undefined;
  };
  let unusedPath: string | undefined;
  try {
    const { createCharacterDirectionGrid } = await import('./onnxService');
    if (!currentSource()) return;
    const grid = requireAlpha ? await createCharacterDirectionGrid(filePath, true) : await createCharacterDirectionGrid(filePath);
    unusedPath = grid.grid_path;
    const target = currentSource();
    if (!target) return;
    target.current.addNode({
      id: `node-${generateId()}`,
      type: 'ai-storyboard',
      ...derivedNodePlacement(target.node, 60),
      data: { label: `${target.node.data.label} 8向宫格`, type: 'ai-storyboard', role: 'source', status: 'success',
        imageUrl: convertFileSrc(grid.grid_path), filePath: grid.grid_path, imageWidth: grid.grid_size, imageHeight: grid.grid_size,
        storyboardRows: 3, storyboardCols: 3, nodeWidth: 360, nodeHeight: 360 },
    });
    unusedPath = undefined;
    notify(t('角色 8 向宫格已生成'));
  } catch {
    if (currentSource()) failed();
  } finally {
    completeCanvasDerivation(guard);
    if (unusedPath) await moveToTrash(unusedPath, { throwOnError: true }).catch(() => undefined);
  }
}

function mediaRecovery(error: Error, receipt?: MediaTaskReceipt): GenerationRecovery {
  const reason = 'reason' in error ? error.reason : undefined;
  return {
    state: reason === 'submit_unknown' ? 'unknown' : reason === 'delivery_pending' ? 'delivery_pending' : 'paused',
    ...(receipt ? { receipt } : {}),
  };
}

function pendingVideoRecovery(projectId: string, nodeId: string): { task: PendingTask; recovery: GenerationRecovery } | undefined {
  const task = getPendingTasksForProject(projectId).find((row) => row.nodeId === nodeId && !row.terminalFailure
    && (row.runninghubRecoveryState || row.workflowApi?.state));
  if (!task) return undefined;
  const unknown = !task.submitted || !task.taskId || task.runninghubSubmissionUncertain || task.mediaSubmissionUncertain
    || task.runninghubRecoveryState === 'submit_unknown' || task.workflowApi?.state === 'submit_unknown';
  return { task, recovery: { state: unknown ? 'unknown' : isHistoryMediaDownloadPending(task) ? 'delivery_pending' : 'paused',
    receipt: historyMediaTaskReceipt(task) } };
}

/** 全片复刻等宿主任务的执行租约；不持久化到节点或项目。 */
export interface GenerationLease {
  signal?: AbortSignal;
  assertFresh: () => void | Promise<void>;
}

/** 宿主批量调度共用执行器，但由外层管理一次历史和汇总提示。 */
export interface GenerationOptions {
  /** 节点弹窗中已明确确认重做的原回执，不转交批次子作业。 */
  confirmedRestart?: MediaTaskReceipt;
  /** Only the main-window director input can submit a movie. */
  directorCinema?: 'node-dialog';
  imagePromptResolution?: { original: string; replacement: string };
  comfyH3ExpectedSettings?: string;
  history?: 'transient';
  silent?: boolean;
  /** 每个真实节点的原生回执都要先关联到宿主任务，再提交生成。 */
  onNativeOperationPrepared?: NativeMediaOperationObserver;
  onNativeResultCommitted?: (operationId: string, revision: number) => void;
}

/** 仅保留本进程内的提交身份，避免旧任务清理或覆盖同节点的新请求。 */
const videoSubmissionOwners = new Map<string, symbol>();

interface SequentialImageBatch {
  projectId: string | null;
  expectedRevision: number;
  nodeIds: string[];
  remainingNodeIds: Set<string>;
  controller: AbortController;
  currentNodeId?: string;
}

const imageBatchOwners = new Map<string, SequentialImageBatch>();
const imageBatchLeases = new WeakMap<GenerationLease, SequentialImageBatch>();
const imageBatchListeners = new Set<() => void>();
const notifyImageBatches = () => imageBatchListeners.forEach((listener) => listener());

export function subscribeImageBatches(listener: () => void): () => void {
  imageBatchListeners.add(listener);
  return () => { imageBatchListeners.delete(listener); };
}

export function usesSequentialImageBatch(
  provider: string | undefined, model: string | undefined, config: AppConfig, workflowId?: string,
): boolean {
  if (workflowId) return false;
  if (resolveImageOutputsPerJob(model ?? '', provider ?? '', config) > 1) return true;
  if (provider !== 'general') return false;
  const capability = resolveImageParameterCapability(model, provider, config);
  return capability?.supportsBatch === false || capability?.maxBatchCount === 1;
}

export function resolveSequentialImageBatch(nodeId: string, data: BaseNodeData,
  state: Pick<AppState, 'projectExecutionContext' | 'config' | 'edges'>, provider: string, model: string, workflowId?: string,
): { count: number; assistantInputIssue?: string } {
  const count = imageJobCount(data);
  if (getGenerationNodeType(data.type) !== 'ai-image' || count === 1) return { count: 0 };
  const native = state.projectExecutionContext?.modelGeneration === 1;
  const nativeSplit = native && !workflowId && !['apimart', 'runninghub'].includes(provider);
  if (!nativeSplit && !usesSequentialImageBatch(provider, model, state.config, workflowId)) return { count: 0 };
  // 子节点不复制输入连线，原始图片节点还会在第一张交付时替换自身素材。
  if (native && (data.type === 'source-image' || state.edges?.some((edge) => edge.target === nodeId))) {
    return { count, assistantInputIssue: '逐张生成无法为每个子节点保留原素材或输入连线，请将节点生成数量设为 1 后再运行' };
  }
  return { count };
}

function currentImageBatch(nodeId: string): SequentialImageBatch | undefined {
  const owner = imageBatchOwners.get(nodeId);
  return owner?.projectId === useAppStore.getState().currentProjectId ? owner : undefined;
}

export function isImageBatchGenerating(nodeId: string): boolean {
  return Boolean(currentImageBatch(nodeId));
}

function settleUnstartedImages(owner: SequentialImageBatch): void {
  const state = useAppStore.getState();
  if (state.currentProjectId !== owner.projectId) return;
  for (const nodeId of owner.remainingNodeIds) {
    if (state.nodes.find((node) => node.id === nodeId)?.data.status === 'loading') {
      state.updateNodeDataTransient(nodeId, { status: 'idle', error: undefined });
    }
  }
}

function imageBatchInputSignature(data: BaseNodeData): string {
  const imageOutput = pickImageOutputParameters(data);
  return JSON.stringify([
    data.type, data.prompt, data.provider, data.model, data.workflowId, data.workflowInputs,
    data.imageSize, data.imageQuality, data.imageBackground, data.aspectRatio,
    data.cameraSettings, data.runninghubModelParameters, data.batchCount,
    ...(data.outpaintInput ? [data.outpaintInput] : []),
    ...(Object.keys(imageOutput).length ? [['imageOutput', imageOutput]] : []),
  ]);
}

/** 只停止本地串行提交和当前请求；已提交的身份保留，后续节点不再提交。 */
export function cancelImageBatchGeneration(nodeId: string): boolean {
  const owner = currentImageBatch(nodeId);
  if (!owner) return false;
  if (!owner.controller.signal.aborted) {
    owner.controller.abort();
    if (owner.currentNodeId) {
      pauseMediaNodeTask(owner.currentNodeId);
      cancelNodePolling(owner.currentNodeId, true);
    }
    settleUnstartedImages(owner);
    notifyImageBatches();
  }
  return true;
}

async function runSequentialImageBatch(
  nodeId: string, count: number, data: BaseNodeData, rawPrompt: string, parentLease?: GenerationLease, options?: GenerationOptions,
): Promise<GenerationResult> {
  const state = useAppStore.getState();
  const projectId = state.currentProjectId;
  let owner: SequentialImageBatch | undefined;
  let releaseChildren: (() => void) | undefined;
  let completed = 0;
  let deliveredImages = 0;
  try {
    // 与单次生成共用旧任务保护；创建新批次前不能覆盖原节点的恢复身份。
    prepareMediaNodeGeneration(nodeId, options?.confirmedRestart);
    const outputsPerJob = resolveImageOutputsPerJob(data.model ?? '', data.provider ?? '', state.config);
    const outputRange = resolveImageParameterCapability(data.model, data.provider, state.config)?.outputCountRange;
    const slotStride = outputRange?.max ?? outputsPerJob;
    const nodeIds = prepareImageBatchNodes({ nodeId, count, projectId, sequential: true, commitHistory: options?.history !== 'transient',
      ...(slotStride > 1 ? { slotStride } : {}) }).nodeIds;
    releaseChildren = claimMediaSubmission(projectId, nodeIds.filter((id) => id !== nodeId));
    if (!releaseChildren) throw new Error('此媒体节点已有活动调用，未重新提交');
    owner = { projectId, nodeIds, remainingNodeIds: new Set(nodeIds), controller: new AbortController(),
      expectedRevision: useAppStore.getState().getCurrentRevision() };
    const activeOwner = owner;
    const nativeContext = state.projectExecutionContext?.modelGeneration === 1 ? state.projectExecutionContext : undefined;
    const inputSignatures = new Map(useAppStore.getState().nodes.filter((node) => nodeIds.includes(node.id))
      .map((node) => [node.id, imageBatchInputSignature(node.data)]));
    for (const targetId of nodeIds) imageBatchOwners.set(targetId, activeOwner);
    notifyImageBatches();
    if (!options?.silent) state.showToast(outputRange
      ? `正在生成 ${count} 次作业，共 ${count * outputRange.min}–${count * outputRange.max} 张候选`
      : outputsPerJob > 1
      ? `正在生成 ${count} 次作业，共 ${count * outputsPerJob} 张候选` : `正在逐张生成 ${count} 张图片`);
    const signal = parentLease?.signal ? AbortSignal.any([parentLease.signal, activeOwner.controller.signal]) : activeOwner.controller.signal;
    for (const targetId of nodeIds) {
      const lease: GenerationLease = { signal, assertFresh: async () => {
        await parentLease?.assertFresh();
        const current = useAppStore.getState();
        const source = current.nodes.find((node) => node.id === nodeId);
        const target = current.nodes.find((node) => node.id === targetId);
        if (signal.aborted || current.currentProjectId !== projectId || current.getCurrentRevision() !== activeOwner.expectedRevision
          || nativeContext && !isProjectExpectedContextCurrent(nativeContext, current, { checkCanvasRevision: false })
          || !source || !target || imageBatchInputSignature(source.data) !== inputSignatures.get(nodeId)
          || imageBatchInputSignature(target.data) !== inputSignatures.get(targetId)) throw new Error('任务已取消');
      } };
      await lease.assertFresh();
      const target = useAppStore.getState().nodes.find((node) => node.id === targetId);
      if (!target) throw new Error('生成输入已变化，批次已停止');
      activeOwner.currentNodeId = targetId;
      activeOwner.remainingNodeIds.delete(targetId);
      imageBatchLeases.set(lease, activeOwner);
      let result: GenerationResult;
      try {
        result = await executeClaimedGeneration(targetId, rawPrompt, undefined, { ...data, label: target.data.label, batchCount: 1 }, lease, options);
      } finally { imageBatchLeases.delete(lease); }
      if (!result.success) return completed
        ? { ...result, partial: true, imageOutputCount: deliveredImages + (result.imageOutputCount ?? 0) }
        : result;
      activeOwner.currentNodeId = undefined;
      completed += 1;
      deliveredImages += result.imageOutputCount ?? outputsPerJob;
    }
    if (!options?.silent) state.showToast(outputsPerJob > 1
      ? `批量生成完成：${completed} 次作业，共 ${deliveredImages} 张候选` : `批量生成完成：共 ${completed} 张`);
    return { success: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : '批量生成已停止';
    if (!options?.silent && !owner?.controller.signal.aborted && !parentLease?.signal?.aborted) state.showToast(message, 'error');
    return { success: false, message };
  } finally {
    releaseChildren?.();
    if (owner) {
      settleUnstartedImages(owner);
      const current = useAppStore.getState();
      const currentNodeId = owner.currentNodeId;
      if (currentNodeId && current.currentProjectId === owner.projectId
        && current.nodes.find((node) => node.id === currentNodeId)?.data.status === 'loading') {
        // 尚未取得可恢复身份的同步请求也必须退出转圈；不伪造远端取消成功。
        current.updateNodeDataTransient(currentNodeId, { status: 'idle' });
      }
      for (const targetId of owner.nodeIds) if (imageBatchOwners.get(targetId) === owner) imageBatchOwners.delete(targetId);
      notifyImageBatches();
    }
  }
}

/**
 * 画布和节点弹窗共用的新生成入口，协调提交、保存、回填和输出历史。
 * 使用项目、节点及执行租约校验交付，原任务续查交给 resumeMediaNodeTask。
 */
export async function executeGeneration(
  nodeId: string,
  overridePrompt?: string,
  postProcess?: ImagePostProcess,
  /** 直接传入节点数据（避免读 store 的时序问题），不传则从 store 读 */
  passData?: BaseNodeData,
  lease?: GenerationLease,
  /** 批次预检捕获的 H3 策略摘要；适配器在本次执行解析策略后再次核对。 */
  batchOptions?: GenerationOptions,
): Promise<GenerationResult> {
  const state = useAppStore.getState();
  const data = passData ?? state.nodes.find((node) => node.id === nodeId)?.data;
  if (!getMediaGenerationCategory(data?.type)) {
    return executeClaimedGeneration(nodeId, overridePrompt, postProcess, passData, lease, batchOptions);
  }
  const release = claimMediaSubmission(state.currentProjectId, [nodeId]);
  if (!release) return { success: false, message: currentImageBatch(nodeId)
    ? '该节点所在图片批次仍在生成，请先停止或等待完成' : '此媒体节点已有活动调用，未重新提交' };
  try {
    return await executeClaimedGeneration(nodeId, overridePrompt, postProcess, passData, lease, batchOptions);
  } finally { release(); }
}

async function executeClaimedGeneration(
  nodeId: string, overridePrompt?: string, postProcess?: ImagePostProcess, passData?: BaseNodeData,
  lease?: GenerationLease, batchOptions?: GenerationOptions,
): Promise<GenerationResult> {
  const initialProject = useAppStore.getState().currentProjectId;
  let leaseValid = true;
  const assertLease = async () => {
    if (!lease) return;
    try {
      if (lease.signal?.aborted) throw new Error('任务已取消');
      await lease.assertFresh();
      if (lease.signal?.aborted) throw new Error('任务已取消');
    } catch {
      leaseValid = false;
      throw new Error('任务已取消');
    }
  };
  if (lease) {
    try { await assertLease(); } catch { return { success: false, message: '任务已取消' }; }
  }
  const beforeLoad = useAppStore.getState();
  if (beforeLoad.currentProjectId !== initialProject) return { success: false, message: '项目已变化，未提交生成' };
  const existingImageBatch = currentImageBatch(nodeId);
  if (existingImageBatch && (!lease || imageBatchLeases.get(lease) !== existingImageBatch)) {
    return { success: false, message: '该节点所在图片批次仍在生成，请先停止或等待完成' };
  }
  const sourceNode = beforeLoad.nodes.find((node) => node.id === nodeId);
  const inputBeforeLoad = passData ?? sourceNode?.data;
  if (inputBeforeLoad?.type === 'ai-director' && inputBeforeLoad.directorRuntimeKind === 'ai-cinema') {
    if (batchOptions?.directorCinema !== 'node-dialog' || lease || passData || beforeLoad.activeNodeId !== nodeId) {
      return { success: false, message: '请在主窗口的电影动画节点发起生成' };
    }
    const [cinema, { cinemaHost }] = await Promise.all([
      import('./director/cinema/generation'), import('./director/directorShotService'),
    ]);
    const live = useAppStore.getState();
    if (live.currentProjectId !== beforeLoad.currentProjectId || live.activeNodeId !== nodeId
      || live.nodes.find((node) => node.id === nodeId)?.data !== inputBeforeLoad) {
      return { success: false, message: '画布或生成输入已变化，未提交电影动画请求' };
    }
    const defaultText = live.projects.find((p) => p.id === live.currentProjectId)?.settings?.defaultModels?.text;
    try {
      await cinema.generateCinemaNode({
        nodeId, description: overridePrompt ?? inputBeforeLoad.directorCinemaPrompt ?? '',
        ...cinema.cinemaModel(inputBeforeLoad, defaultText), expected: inputBeforeLoad.directorCinemaScene,
      });
    } catch (error) {
      const cancelled = error instanceof Error && error.name === 'AbortError';
      const message = cancelled ? '电影动画生成已取消或画布发生变化，未写回结果' : cinema.cinemaError(error);
      if (!batchOptions.silent && useAppStore.getState().currentProjectId === live.currentProjectId) {
        live.showToast(t(message), cancelled ? 'info' : 'error');
      }
      return { success: false, message };
    }
    const after = useAppStore.getState();
    if (after.currentProjectId === live.currentProjectId && after.activeNodeId === nodeId) {
      cinemaHost.openIfMounted(inputBeforeLoad.directorInstanceId || nodeId);
    }
    return { success: true };
  }
  const promptBeforeLoad = overridePrompt ?? inputBeforeLoad?.prompt ?? '';
  const mediaKindBeforeLoad = getMediaGenerationCategory(inputBeforeLoad?.type);
  if (`${promptBeforeLoad}\n${JSON.stringify(inputBeforeLoad?.workflowInputs ?? {})}`.includes('@drama{global/')
    || ((mediaKindBeforeLoad === 'image' || mediaKindBeforeLoad === 'video')
      && hasScriptImageReference(promptBeforeLoad, beforeLoad.nodes, true))) {
    try {
      await beforeLoad.loadGlobalDramaAssets();
      await assertLease();
    } catch { return { success: false, message: '全局创作资产读取失败或任务已取消，未提交生成' }; }
    const latest = useAppStore.getState();
    if (latest.currentProjectId !== beforeLoad.currentProjectId || latest.nodes.find((node) => node.id === nodeId)?.data !== sourceNode?.data) {
      return { success: false, message: '项目或生成输入已变化，未提交生成' };
    }
  }
  const preparing = useAppStore.getState();
  const preparationTarget = preparing.nodes.find((node) => node.id === nodeId);
  const preparationData = resolveGenerationNodeData(passData ?? preparationTarget?.data);
  if (preparing.projectExecutionContext?.modelGeneration === 1 && preparationData
    && ['ai-image', 'ai-animation', 'ai-panorama', 'ai-video', 'ai-audio'].includes(preparationData.type)) {
    try {
      const { targetPatch: mediaPatch } = await preparing.normalizeNativeMediaGenerationInputs(nodeId, {
        ...preparationData, ...(overridePrompt === undefined ? {} : { prompt: overridePrompt }),
      });
      if (passData && preparationTarget) {
        const next = { ...passData };
        // 调用方的临时正文/参数保留；只有仍指向原 Store 素材的字段才能跟随身份规范化。
        for (const field of Object.keys(mediaPatch) as (keyof BaseNodeData)[]) {
          if (configValuesEqual(passData[field], preparationTarget.data[field])) next[field] = mediaPatch[field] as never;
        }
        passData = next;
      }
      await assertLease();
    } catch (error) {
      const message = error instanceof Error ? error.message : '参考素材身份准备失败，未提交生成';
      if (!batchOptions?.silent && useAppStore.getState().currentProjectId === preparing.currentProjectId) preparing.showToast(message, 'error');
      return { success: false, message };
    }
  }
  const store = useAppStore.getState();
  if (store.currentProjectId !== initialProject) return { success: false, message: '项目已变化，未提交生成' };
  const notify: typeof store.showToast = (...args) => { if (!batchOptions?.silent) store.showToast(...args); };
  const updateResult = batchOptions?.history === 'transient' ? store.updateNodeDataTransient : store.updateNodeData;
  const originalData = passData ?? store.nodes.find((n) => n.id === nodeId)?.data;
  const data = resolveGenerationNodeData(originalData);
  if (!data || !originalData) return { success: false, message: '节点不存在' };
  if (data.type === 'ai-image' && data.outpaintInput
    && (typeof data.outpaintInput.url !== 'string' || !data.outpaintInput.url.trim())) {
    const message = '扩图垫图不可用，请重新打开原图创建扩图';
    notify(message, 'error');
    return { success: false, message };
  }

  const nodeType = data?.type;
  const executionContext = store.projectExecutionContext;
  const nativeCanvas = executionContext?.kind === 'canvas' && executionContext.modelGeneration === 1 ? executionContext : undefined;
  const mediaSubmission = !!getMediaGenerationCategory(nodeType);
  const onPrepared = batchOptions?.onNativeOperationPrepared;
  if (onPrepared && (!nativeCanvas || !mediaSubmission || !store.nodes.some((node) => node.id === nodeId))) {
    return { success: false, message: '此节点缺少可关联的原生媒体回执，未提交生成' };
  }
  // 手动或 MCP 先开始时不能借用助手回执；助手先领取后，其他入口也要等它释放。
  if (nativeCanvas && (readNativeMediaOperationObserver(nativeCanvas.canvasId, nodeId)
    || onPrepared && (isMediaOperationActive(nativeCanvas.canvasId, nodeId) || readNativeMediaOrigin(nativeCanvas.canvasId, nodeId)))) {
    return { success: false, message: '此媒体节点已有活动调用，未重新提交' };
  }
  const rawPrompt = overridePrompt ?? (data?.prompt as string) ?? '';
  if (nodeType === 'ai-video' && store.projectExecutionContext?.modelGeneration === 1) {
    const original = store.nodes.find((node) => node.id === nodeId);
    if (!original || rawPrompt !== (original.data.prompt ?? '')
      || videoInputFingerprintMaterial({ ...original, data }, store) !== videoInputFingerprintMaterial(original, store)) {
      const message = '新项目视频任务需要先保存节点输入，临时覆盖不能安全恢复，未提交请求';
      notify(message, 'error');
      return { success: false, message };
    }
  }

  if (data.model === '' && !data.workflowId) {
    notify('请先在底部模型选择器中选择一个模型', 'error');
    return { success: false, message: '未选择模型' };
  }

  if (nodeType === 'ai-director') {
    if (data.directorRuntimeKind !== 'ai-threejs') {
      const message = '请切换到 AI 镜头预演后生成';
      notify(message, 'error');
      return { success: false, message };
    }
    const defaults = parseProjectModelRef(store.projects.find((project) => project.id === store.currentProjectId)?.settings?.defaultModels?.text);
    const selected = parseProjectModelRef(data.model || data.directorPrevisModel);
    const model = data.model || data.directorPrevisModel || defaults?.model || '';
    const provider = data.model ? data.provider || selected?.provider : data.directorPrevisModel
      ? data.directorPrevisProvider || selected?.provider : defaults?.provider;
    const description = overridePrompt ?? data.prompt ?? data.directorPrevisPrompt ?? '';
    const validation = !description.trim() || description.length > 12000 ? '请填写场景和运镜描述（最多 12000 字符）'
      : !model || !provider ? '请先选择文本模型；引用图片时请选择视觉模型' : undefined;
    if (validation) {
      notify(validation, 'error');
      return { success: false, message: validation };
    }
    try {
      const { generateDirectorPrevis } = await import('./director/directorPrevisService');
      const live = useAppStore.getState();
      if (live.currentProjectId !== store.currentProjectId
        || live.nodes.find((node) => node.id === nodeId)?.data !== store.nodes.find((node) => node.id === nodeId)?.data) {
        return { success: false, message: '画布或生成输入已变化，未提交预演请求' };
      }
      if (lease) await assertLease();
      await generateDirectorPrevis({ nodeId, description, model, provider: provider || '',
        ...(lease ? { signal: lease.signal } : {}) });
      notify('镜头预演已生成，可打开导演台查看');
      return { success: true };
    } catch (error) {
      const cancelled = error instanceof Error && error.name === 'AbortError';
      const message = cancelled ? '预演生成已取消或画布发生变化，未写回结果'
        : error instanceof TextVideoInputError ? error.message : '镜头预演生成失败，请检查描述、模型配置和引用素材';
      notify(t(message), cancelled ? 'info' : 'error');
      return { success: false, message };
    }
  }

  const { model: nodeModel, provider: nodeProvider, workflowId, cloudWorkflow,
    settings: projectSettings, error: inputError } = resolveGenerationSelection(data, store, rawPrompt);
  if (inputError || !nodeModel || !nodeProvider) {
    notify(inputError === '提示词为空' ? '请输入提示词' : '请先在底部模型选择器中选择一个模型', 'error');
    return { success: false, message: inputError ?? '未选择模型' };
  }
  if (nodeType === 'ai-image' && data.outpaintInput && !workflowId
    && resolveImageOutputsPerJob(nodeModel, nodeProvider, store.config) > 1) {
    const message = '扩图请选择单图输出模型';
    notify(message, 'error');
    return { success: false, message };
  }
  let effectivePrompt = resolveProjectGenerationPrompt({
    prompt: rawPrompt, data, settings: projectSettings, customStyles: store.customStyles,
  });
  if (nodeType === 'ai-image' && !existingImageBatch) {
    const liveData = store.nodes.find((node) => node.id === nodeId)?.data;
    if (liveData?.sequentialImageBatchId || liveData?.batchGroupId) {
      const retained = !nativeCanvas && store.currentProjectId
        ? new Set(getPendingTasksForProject(store.currentProjectId).filter((task) => !task.terminalFailure).map((task) => task.nodeId))
        : undefined;
      if (unresolvedImageSiblings(store.nodes, retained).has(nodeId)) {
        const message = t('本批次仍有待核对或待取回的任务，请先处理原任务，未重新生成');
        notify(message, 'error');
        return { success: false, message };
      }
    }
  }
  const batchPlan = resolveSequentialImageBatch(nodeId, originalData, store, nodeProvider, nodeModel, workflowId);
  if (batchPlan.count) {
    if (onPrepared && batchPlan.assistantInputIssue) return { success: false, message: batchPlan.assistantInputIssue };
    if (postProcess) {
      const message = resolveImageOutputsPerJob(nodeModel, nodeProvider, store.config) > 1
        ? '固定多候选模型暂不支持图片后处理，请选择单图模型' : '批量生成暂不支持图片后处理，请将数量设为 1';
      notify(message, 'error');
      return { success: false, message };
    }
    return runSequentialImageBatch(nodeId, batchPlan.count, { ...data, provider: nodeProvider, model: nodeModel, workflowId }, rawPrompt, lease, batchOptions);
  }
  if (nodeType === 'ai-image' || nodeType === 'ai-video') {
    try {
      const duration = nodeType === 'ai-video' ? resolveVideoSubmissionControls({ ...data, model: nodeModel, provider: nodeProvider, workflowId }).seedanceDuration : undefined;
      effectivePrompt = applyGenerationCameraPrompt(effectivePrompt, store.nodes, data.cameraSettings, duration);
    } catch (error) {
      const message = error instanceof Error ? error.message : '镜头引用无效';
      notify(message, 'error');
      return { success: false, message };
    }
  }

  const submittingProjectId = store.currentProjectId;
  const localComfyTask = !!workflowId && !cloudWorkflow;
  const nativeComfyVideoContext = nodeType === 'ai-video' && localComfyTask
    && executionContext?.kind === 'canvas' && executionContext.modelGeneration === 1 ? executionContext : undefined;
  if (mediaSubmission || localComfyTask) {
    try {
      if (!existingImageBatch && batchOptions?.confirmedRestart) prepareMediaNodeGeneration(nodeId, batchOptions.confirmedRestart);
      else prepareMediaNodeGeneration(nodeId);
    }
    catch (error) {
      const message = error instanceof Error ? error.message : '暂时无法保留旧任务，请稍后再生成';
      notify(message, 'error');
      return { success: false, message, ...(isMediaTaskPausedError(error) ? { recovery: mediaRecovery(error, error.taskReceipt) } : {}) };
    }
  }
  const runningHubTask = cloudWorkflow || nodeProvider === 'runninghub';
  const submissionKey = JSON.stringify([submittingProjectId, nodeId]);
  const nativeWorkflow = mediaSubmission && executionContext?.kind === 'canvas' && executionContext.modelGeneration === 1
    && (localComfyTask || runningHubTask) ? executionContext : undefined;
  if (nativeWorkflow && isNativeMediaNodeBusy(nativeWorkflow.canvasId, nodeId)) return { success: false, message: '任务正在处理' };
  const cancellation = nativeWorkflow ? new AbortController() : undefined;
  const generationSignal = cancellation ? (lease?.signal ? AbortSignal.any([cancellation.signal, lease.signal]) : cancellation.signal) : lease?.signal;
  let comfyTaskId: string | undefined;
  let comfyDeliveryError: unknown;
  let savingSignal: AbortSignal | undefined;
  const beginMediaSaving = () => savingSignal ??= registerNodePolling(nodeId, generationSignal);
  const plainText = nodeType === 'ai-text' && !runningHubTask && !localComfyTask;
  let pendingText = plainText;
  const guardedSubmission = mediaSubmission || runningHubTask || localComfyTask || plainText;
  let cloudGuard = guardedSubmission ? registerCanvasDerivation(store, nodeId) : null;
  const videoNode = useAppStore.getState().nodes.find((n) => n.id === nodeId);
  const videoFingerprint = nodeType === 'ai-video' && videoNode
    ? videoInputFingerprint({ ...videoNode, data: { ...data, prompt: rawPrompt } }, store) : undefined;
  const nativeVideoMaterial = nodeType === 'ai-video' && store.projectExecutionContext?.modelGeneration === 1 && videoNode
    ? videoInputFingerprintMaterial(videoNode, store) : undefined;
  const nativeMediaMaterial = ['ai-image', 'ai-audio', 'ai-animation', 'ai-panorama'].includes(nodeType) && store.projectExecutionContext?.modelGeneration === 1 && videoNode
    ? nativeMediaInputMaterial(videoNode, store, 'media-input-v3') : undefined;
  const directionReference = postProcess === 'character-8-direction-grid' ? videoNode?.data : undefined;
  let requireDirectionAlpha = false;
  const hasShotReference = nodeType === 'ai-video'
    && `${rawPrompt}\n${JSON.stringify(data.workflowInputs ?? {})}`.includes('/shot/');
  const hasProtectedVideoInputs = hasShotReference || (nodeType === 'ai-video'
    && (hasScriptImageReference(effectivePrompt, store.nodes) || Boolean(data.comfyRefmods?.length)
      || ['@refmod', '@drama{global/'].some((marker) => `${effectivePrompt}\n${JSON.stringify(data.workflowInputs ?? {})}`.includes(marker))));
  const videoOwner = nodeType === 'ai-video' ? Symbol(nodeId) : undefined;
  if (videoOwner) videoSubmissionOwners.set(submissionKey, videoOwner);
  const promptOverride = overridePrompt === undefined ? {} : { prompt: rawPrompt };
  const ownsGeneration = (state: AppState) => leaseValid && !generationSignal?.aborted && !savingSignal?.aborted
    && state.currentProjectId === submittingProjectId && endOperation?.isCurrent?.(mediaDelivered ? undefined : taskReceipt) !== false;
  const isStillCurrentSubmission = () => {
    const s = useAppStore.getState();
    const currentVideo = hasProtectedVideoInputs ? s.nodes.find((node) => node.id === nodeId) : undefined;
    return ownsGeneration(s) && s.nodes.some((n) => n.id === nodeId
      && (!pendingText || matchesTextGenerationTarget(videoNode?.data, n.data)))
      && (!guardedSubmission || (!!cloudGuard && isCanvasDerivationFresh(cloudGuard, s)))
      && (!videoOwner || videoSubmissionOwners.get(submissionKey) === videoOwner)
      && (!hasProtectedVideoInputs || (!!currentVideo
        && (overridePrompt === undefined || currentVideo.data.prompt === videoNode?.data.prompt)
        && videoInputFingerprint({ ...currentVideo, data: { ...currentVideo.data, ...promptOverride } }, s) === videoFingerprint));
  };

  // 文本和分镜也领取节点运行所有权，旧请求的取消收尾不能清掉新一轮的 loading。
  const endOperation = registerMediaNodeOperation(nodeId, true);
  const ownsNativeComfyVideo = () => nativeComfyVideoContext && !cancellation?.signal.aborted && endOperation.isCurrent?.() !== false
    && isProjectExpectedContextCurrent(nativeComfyVideoContext, useAppStore.getState(), { checkCanvasRevision: false });
  const nativeMediaGuard = nativeMediaMaterial === undefined ? undefined : registerNativeVideoSubmissionGuard(async () => {
    if (lease) await assertLease();
    const current = useAppStore.getState(), node = current.nodes.find((item) => item.id === nodeId);
    if (!isStillCurrentSubmission() || !node || nativeMediaInputMaterial(node, current, 'media-input-v3') !== nativeMediaMaterial
      || directionReference && !sameDirectionImage(directionReference, node.data)) throw new Error('原媒体输入已变化，未提交请求');
  });
  const originalOutput = videoNode && mediaOutputStamp(videoNode.data);
  const hasOriginalTarget = () => {
    const target = useAppStore.getState().nodes.find((node) => node.id === nodeId);
    return target && target.data.type === videoNode?.data.type && mediaOutputStamp(target.data) === originalOutput;
  };
  const assertLegacySubmission = async () => {
    if (lease) await assertLease();
    if (!isStillCurrentSubmission() || !hasOriginalTarget()) {
      throw new Error('原媒体目标或画布已变化，未提交请求');
    }
  };
  const mediaGuard = nativeMediaGuard ?? assertLegacySubmission;
  let releaseBatchChildren: (() => void) | undefined;
  let batchNodeIds: string[] | undefined;
  let taskReceipt: MediaTaskReceipt | undefined;
  let mediaDelivered = false;
  let videoExecutionStarted = false;
  let videoResultReceived = false;
  const confirmMediaDelivery = () => {
    if (taskReceipt) completeMediaNodeTask(taskReceipt);
    mediaDelivered = true;
  };

  const generationFinished = nativeWorkflow && trackNativeMediaNodeRun(nativeWorkflow.canvasId, nodeId, cancellation, localComfyTask);
  let releaseObserver: (() => void) | undefined;
  try {
    if (nativeCanvas && onPrepared) {
      releaseObserver = bindNativeMediaOperationObserver(nativeCanvas.canvasId, nodeId, async (actualNodeId, operationId) => {
        await assertLease();
        await onPrepared(actualNodeId, operationId);
        await assertLease();
      });
    }
    store.updateNodeDataTransient(nodeId, { status: 'loading', error: undefined, videoTaskState: undefined, mediaTaskState: undefined });
    if (nodeType === 'ai-image' || nodeType === 'ai-animation') {
      const isAnimation = nodeType === 'ai-animation';
      const imageSize = (data.imageSize as string) || '2K';
      const imageCapability = isAnimation || workflowId ? undefined : resolveImageParameterCapability(nodeModel, nodeProvider, store.config);
      const imageQuality = resolveConfiguredImageQuality(imageCapability, data.imageQuality);
      let requestedBackground = data.imageBackground;
      if (!isAnimation && postProcess === 'character-8-direction-grid') {
        const direction = resolveCharacterDirection({ model: nodeModel, provider: nodeProvider, config: store.config,
          capability: imageCapability, workflowId, imageBackground: requestedBackground });
        effectivePrompt = direction.applyPrompt(effectivePrompt);
        requireDirectionAlpha = direction.requireAlpha;
        requestedBackground = direction.imageBackground;
        // 长提示核对发生在本次预设选择之前，原文与用户确认的缩写要使用同一句背景约束。
        if (batchOptions?.imagePromptResolution) {
          const { original, replacement } = batchOptions.imagePromptResolution;
          batchOptions = { ...batchOptions, imagePromptResolution: {
            original: direction.applyPrompt(original), replacement: direction.applyPrompt(replacement),
          } };
        }
      }
      const imageBackground = resolveConfiguredImageBackground(imageCapability, requestedBackground);
      const requestBackground = requestedBackground === '' ? '' : imageBackground;
      const outputParams = requireDirectionAlpha
        ? (imageCapability?.outputFormats?.includes('png') ? { imageOutputFormat: 'png' as const } : {}) : data;
      const imageOutput = isAnimation ? {} : resolveConfiguredImageOutput(imageCapability, outputParams);
      const animationAction = data.animationAction ?? 'idle';
      const animationFrames = data.animationFrames ?? 8;
      const aspectRatio = isAnimation ? resolveAnimationSheetAspectRatio(animationFrames, nodeProvider)
        : (data.aspectRatio as string) || '1:1';
      const spriteProcessing = isAnimation ? animationProcessing({ ...data, animationSheet: undefined }) : undefined;
      if (isAnimation) effectivePrompt = buildAnimationSpritePrompt(effectivePrompt, animationAction, animationFrames, aspectRatio, spriteProcessing);
      const batchCount = cloudWorkflow || isAnimation ? 1 : imageJobCount(data);
      const outputsPerJob = workflowId || isAnimation ? 1 : resolveImageOutputsPerJob(nodeModel, nodeProvider, store.config);
      const outpaintReferences = data.outpaintInput?.url ? { image_urls: [data.outpaintInput.url] } : {};
      if (postProcess && (batchCount > 1 || outputsPerJob > 1)) throw new Error(outputsPerJob > 1
        ? '固定多候选模型暂不支持图片后处理，请选择单图模型' : '批量生成暂不支持图片后处理，请将数量设为 1');
      if (nativeMediaGuard) {
        await generateImagesBatch({ prompt: effectivePrompt, model: nodeModel, provider: nodeProvider,
          ...(batchOptions?.imagePromptResolution ? { imagePromptResolution: batchOptions.imagePromptResolution } : {}),
          imageSize, imageQuality, imageBackground: requestBackground, ...imageOutput, aspectRatio, nodeId,
          workflowId, workflowInputs: data.workflowInputs, runninghubModelParameters: data.runninghubModelParameters,
          ...outpaintReferences,
          ...(outputsPerJob > 1 ? { collectCandidates: true } : {}) },
        batchCount, generationSignal, nativeMediaGuard);
        throw new Error('原生图片生成缺少耐久原回执，未确认交付');
      }
      if (batchCount > 1 || outputsPerJob > 1) {
        const outputRange = imageCapability?.outputCountRange;
        const outputCount = outputRange ? batchCount : batchCount * outputsPerJob;
        const commitHistory = batchOptions?.history !== 'transient' && !(lease && imageBatchLeases.has(lease));
        batchNodeIds = prepareImageBatchNodes({
          nodeId,
          count: outputCount,
          commitHistory,
          projectId: submittingProjectId,
        }).nodeIds;
        releaseBatchChildren = claimImageBatchSubmission(submittingProjectId, batchNodeIds);
        if (!releaseBatchChildren) throw new Error('此批次包含正在生成的节点，未重新提交');
        if (cloudGuard) completeCanvasDerivation(cloudGuard);
        cloudGuard = guardedSubmission ? registerCanvasDerivation(useAppStore.getState(), nodeId) : null;
        notify(outputRange
          ? t('正在生成自动组图，每次返回 {min}–{max} 张候选', { min: outputRange.min, max: outputRange.max })
          : t('正在批量生成 {count} 张图片', { count: outputCount }));
        const imageOptions = {
          ...(batchOptions?.imagePromptResolution ? { imagePromptResolution: batchOptions.imagePromptResolution } : {}),
          prompt: effectivePrompt, model: nodeModel, provider: nodeProvider,
          imageSize, imageQuality, imageBackground: requestBackground, ...imageOutput, aspectRatio, nodeId,
          workflowId, workflowInputs: data.workflowInputs, runninghubModelParameters: data.runninghubModelParameters,
          ...outpaintReferences,
          ...(outputsPerJob > 1 ? { collectCandidates: true } : {}),
        };
        if (lease) await assertLease();
        const batch = await generateImagesBatch(imageOptions, batchCount, generationSignal, mediaGuard);
        taskReceipt = batch.taskReceipt ?? batch.results.find((result) => result.taskReceipt)?.taskReceipt;
        comfyTaskId = batch.results.find((result) => result.comfyTaskId)?.comfyTaskId;
        if (comfyTaskId) beginComfyNodeDelivery(nodeId, comfyTaskId);
        if (lease) await assertLease();
        if (!isStillCurrentSubmission()) return { success: false, message: '任务已取消' };
        if (!hasOriginalTarget()) return { success: false, message: '原节点输出已变化，未覆盖现有结果' };
        mediaDelivered = await applyImageBatchResults({
          nodeId,
          targetNodeIds: batchNodeIds,
          isCurrent: guardedSubmission ? isStillCurrentSubmission : undefined,
          signal: beginMediaSaving(),
          batch: outputsPerJob > 1 && !outputRange ? { ...batch, expectedOutputCount: batch.expectedOutputCount ?? outputCount } : batch,
          commitHistory,
          silent: batchOptions?.silent,
          model: nodeModel, provider: nodeProvider,
          projectId: submittingProjectId,
          prompt: batchOptions?.imagePromptResolution?.replacement ?? effectivePrompt,
          imageSize,
          imageQuality,
          imageBackground,
          ...imageOutput,
          aspectRatio,
        });
        const minimum = outputRange ? outputRange.min * batchCount : batch.expectedOutputCount ?? outputCount;
        if (mediaDelivered && (batch.failedCount > 0 || batch.results.length < minimum)) {
          return { success: false, partial: true, imageOutputCount: batch.results.length,
            message: t('已保存 {count} 张图片，另有 {missing} 张未返回，未自动补发', {
              count: batch.results.length, missing: Math.max(batch.failedCount || 0, minimum - batch.results.length),
            }) };
        }
        return mediaDelivered ? { success: true, ...(outputRange ? { imageOutputCount: batch.results.length } : {}) } : { success: false, message: taskReceipt
          ? '部分图片仍待保存或取回，原任务已保留' : '部分图片未能保存或生成，请核对已返回结果' };
      }
      const imageOptions = {
        ...(batchOptions?.imagePromptResolution ? { imagePromptResolution: batchOptions.imagePromptResolution } : {}),
        prompt: effectivePrompt, model: nodeModel, provider: nodeProvider,
        imageSize, imageQuality, imageBackground: requestBackground, ...imageOutput, aspectRatio, nodeId,
        workflowId, workflowInputs: data.workflowInputs, runninghubModelParameters: data.runninghubModelParameters,
        ...outpaintReferences,
      };
      if (lease) await assertLease();
      const result = await generateImage(imageOptions, generationSignal, mediaGuard);
      taskReceipt = result.taskReceipt;
      comfyTaskId = result.comfyTaskId;
      if (comfyTaskId) beginComfyNodeDelivery(nodeId, comfyTaskId);
      if (lease) await assertLease();
      if (!isStillCurrentSubmission()) return { success: false, message: '任务已取消' };

      if (taskReceipt) store.updateNodeDataTransient(nodeId, { mediaTaskStage: 'saving' });
      const signal = beginMediaSaving();
      const persisted: PersistedProjectMedia = savedWorkflowMedia(result) ?? await persistMediaResult(result, {
        projectId: submittingProjectId, nodeType: 'ai-image', label: data.label, transfer: { signal },
      });
      if (lease) await assertLease();
      if (!isStillCurrentSubmission() || !hasOriginalTarget()) return { success: false, message: '画布已变化，任务已保留' };
      const mediaUrl = persisted.mediaUrl;
      const applyImageData = lease && imageBatchLeases.has(lease) ? store.updateNodeDataTransient : updateResult;
      applyImageData(nodeId, {
        imageUrl: mediaUrl, sourceUrl: persisted.sourceUrl, filePath: persisted.filePath,
        thumbnailUrl: mediaUrl, output: persisted.sourceUrl, status: 'success',
        imageWidth: persisted.width ?? result.width, imageHeight: persisted.height ?? result.height,
        ...(isAnimation ? { aspectRatio, ...animationResultPatch(data) } : {}),
      });
      await recordMediaNodeHistory({
        nodeId, nodeLabel: data.label, timestamp: Date.now(), prompt: batchOptions?.imagePromptResolution?.replacement ?? effectivePrompt,
        output: persisted.sourceUrl, nodeType, model: nodeModel, provider: nodeProvider,
        status: 'success', mediaUrl, filePath: persisted.filePath,
        params: isAnimation ? { imageSize, aspectRatio, animationAction, animationFrames,
          grid: ANIMATION_FRAME_GRIDS[animationFrames], animationProcessing: spriteProcessing, animationPromptVersion: 1 }
          : { imageSize, imageQuality, imageBackground, ...imageOutput, aspectRatio },
      }, taskReceipt);
      confirmMediaDelivery();
      if (result.comfyTaskId && !taskReceipt) completeComfyNodeTask(nodeId, result.comfyTaskId);
      store.syncDramaAssetImageFromNode?.(nodeId, mediaUrl);

      if (postProcess === 'character-8-direction-grid' && persisted.filePath) {
        await addCharacterDirectionGrid(nodeId, { filePath: persisted.filePath }, ownsGeneration, notify, requireDirectionAlpha);
      } else {
        notify(isAnimation ? '帧动画生成完成' : '图片生成完成');
      }
    } else if (nodeType === 'ai-panorama') {
      const imageSize = (data.imageSize as string) || '2K';
      const aspectRatio = (data.aspectRatio as string) || '2:1';
      const imageOptions = {
        prompt: buildPanoramaPrompt(effectivePrompt), model: nodeModel, provider: nodeProvider,
        ...(batchOptions?.imagePromptResolution ? { imagePromptResolution: batchOptions.imagePromptResolution } : {}),
        imageSize, aspectRatio, nodeId,
        workflowId, workflowInputs: data.workflowInputs, runninghubModelParameters: data.runninghubModelParameters,
      };
      if (lease) await assertLease();
      const result = await generateImage(imageOptions, generationSignal, mediaGuard);
      taskReceipt = result.taskReceipt;
      comfyTaskId = result.comfyTaskId;
      if (comfyTaskId) beginComfyNodeDelivery(nodeId, comfyTaskId);
      if (lease) await assertLease();
      if (!isStillCurrentSubmission()) return { success: false, message: '任务已取消' };
      if (taskReceipt) store.updateNodeDataTransient(nodeId, { mediaTaskStage: 'saving' });
      const signal = beginMediaSaving();
      const persisted: PersistedProjectMedia = savedWorkflowMedia(result) ?? await persistMediaResult(result, {
        projectId: submittingProjectId, nodeType: 'ai-panorama', label: data.label, transfer: { signal },
      });
      if (lease) await assertLease();
      if (!isStillCurrentSubmission()) return { success: false, message: '画布已变化，任务已保留' };
      const mediaUrl = persisted.mediaUrl;
      if (!hasOriginalTarget()) return { success: false, message: '原节点输出已变化，未覆盖现有结果' };
      updateResult(nodeId, {
        imageUrl: mediaUrl, sourceUrl: persisted.sourceUrl, filePath: persisted.filePath,
        thumbnailUrl: mediaUrl, output: persisted.sourceUrl, status: 'success',
        imageWidth: result.width, imageHeight: result.height,
      });
      await recordMediaNodeHistory({
        nodeId, nodeLabel: data.label, timestamp: Date.now(), prompt: batchOptions?.imagePromptResolution?.replacement ?? effectivePrompt,
        output: persisted.sourceUrl, nodeType: 'ai-panorama', model: nodeModel, provider: nodeProvider,
        status: 'success', mediaUrl, filePath: persisted.filePath,
        params: { imageSize, aspectRatio },
      }, taskReceipt);
      confirmMediaDelivery();
      if (result.comfyTaskId && !taskReceipt) completeComfyNodeTask(nodeId, result.comfyTaskId);
      notify('全景图生成完成');
    } else if (nodeType === 'ai-video') {
      // Imported/legacy outputs may not have a history record. Preserve before replacing.
      if (data.videoUrl) {
        if (lease) await assertLease();
        await store.recordOutputHistory(nodeId, {
          nodeId, nodeLabel: `${data.label} · 替换前版本`, timestamp: Date.now(), prompt: '',
          output: data.sourceUrl || data.videoUrl, nodeType: 'ai-video', model: '',
          provider: '', status: 'success', mediaUrl: data.videoUrl, filePath: data.filePath,
        }, true);
        if (!isStillCurrentSubmission()) return { success: false, message: lease ? '任务已取消' : '画布已变化，尚未提交' };
      }
      const metasoResolution = nodeProvider === 'general' && !workflowId
        ? resolveMetasoNodeVideoResolution(nodeModel, store.config, data.seedanceResolution) : undefined;
      const {
        videoResolution,
        videoFps,
        videoFrames,
        seedanceResolution,
        seedanceRatio,
        seedanceDuration,
      } = resolveVideoSubmissionControls({
        model: nodeModel,
        provider: nodeProvider,
        workflowId,
        videoResolution: data.videoResolution as number | undefined,
        videoFps: data.videoFps as number | undefined,
        videoFrames: data.videoFrames as number | undefined,
        seedanceResolution: metasoResolution ?? data.seedanceResolution,
        seedanceRatio: data.seedanceRatio as string | undefined,
        seedanceDuration: data.seedanceDuration as number | undefined,
      });
      const genAudio = data.generateAudio as boolean | undefined;
      const videoOptions = {
        prompt: effectivePrompt, model: nodeModel, provider: nodeProvider,
        videoResolution, videoFps, videoFrames, seedanceResolution, seedanceRatio,
        seedanceDuration, generateAudio: genAudio, nodeId,
        workflowId, workflowInputs: data.workflowInputs, runninghubModelParameters: data.runninghubModelParameters,
        comfyRefmods: data.comfyRefmods,
        comfyH3MemoryPreset: data.comfyH3MemoryPreset,
        comfyH3ExpectedSettings: batchOptions?.comfyH3ExpectedSettings,
      };
      // 异步哈希/版本检查完成后再提交付费请求；撤销的租约不写失败历史。
      if (lease) {
        await assertLease();
        if (!isStillCurrentSubmission()) return { success: false, message: '任务已取消' };
      }
      const assertVideoSubmission = async () => {
        if (nativeVideoMaterial === undefined) await assertLegacySubmission();
        else if (lease) await assertLease();
        if (!isStillCurrentSubmission()) throw new Error('镜头或生成输入已变化，请重新生成');
        if (nativeVideoMaterial !== undefined) {
          const current = useAppStore.getState(), node = current.nodes.find((item) => item.id === nodeId);
          if (!node || nativeVideoMaterial !== videoInputFingerprintMaterial(node, current)) throw new Error('视频输入已变化，未提交请求');
        }
      };
      if (nativeVideoMaterial !== undefined) registerNativeVideoSubmissionGuard(assertVideoSubmission);
      videoExecutionStarted = true;
      const result = await generateVideo(videoOptions, generationSignal, assertVideoSubmission);
      videoResultReceived = true;
      taskReceipt = result.taskReceipt;
      if (lease) await assertLease();
      if (!isStillCurrentSubmission()) {
        if (taskReceipt) pauseMediaTask(taskReceipt, undefined, 'canvas_changed');
        return { success: false, message: '任务已取消', recovery: { state: taskReceipt ? 'delivery_pending' : 'unknown', receipt: taskReceipt } };
      }
      if (taskReceipt) store.updateNodeDataTransient(nodeId, { mediaTaskStage: 'saving' });
      const signal = beginMediaSaving();
      const saveVideo = () => persistMediaResult(result, {
        projectId: submittingProjectId, nodeType: 'ai-video', label: data.label, transfer: { signal },
        remoteVideo: localComfyTask ? undefined : { assertCurrent: assertVideoSubmission },
      });
      const persisted = savedWorkflowMedia(result) ?? await saveVideo().catch(async (error: unknown) => {
        if (!submittingProjectId || !localComfyTask || !taskReceipt || !isStillCurrentSubmission()
          || !(error instanceof MediaPersistenceError)) throw error;
        const transient = error.failureKind === 'network' || error.failureKind === 'timeout' || error.failureKind === 'http'
          && (error.httpStatus === 408 || error.httpStatus === 429 || (error.httpStatus ?? 0) >= 500);
        if (!transient) throw error;
        if (lease) await assertLease();
        const retained = getPendingTasksForProject(submittingProjectId).find((task) => sameHistoryMediaTask(task, taskReceipt));
        if (!isStillCurrentSubmission() || retained?.taskType !== 'comfyui' || !isHistoryMediaDownloadPending(retained)
          || !retained.comfyOutputFile || retained.mediaRecoveryState === 'query_paused') throw error;
        return saveVideo();
      });
      if (lease) await assertLease();
      if (!isStillCurrentSubmission()) {
        if (taskReceipt) pauseMediaTask(taskReceipt, undefined, 'canvas_changed');
        return { success: false, message: lease ? '任务已取消' : '画布已变化，任务已保留',
          recovery: { state: taskReceipt ? 'delivery_pending' : 'unknown', receipt: taskReceipt } };
      }
      if (lease) await assertLease();
      if (!isStillCurrentSubmission()) return { success: false, message: '任务已取消',
        recovery: { state: taskReceipt ? 'delivery_pending' : 'unknown', receipt: taskReceipt } };
      if (!hasOriginalTarget()) return { success: false, message: '原节点输出已变化，未覆盖现有结果' };
      updateResult(nodeId, {
        videoUrl: persisted.mediaUrl, sourceUrl: persisted.sourceUrl, filePath: persisted.filePath,
        thumbnailUrl: persisted.mediaUrl, output: persisted.sourceUrl, status: 'success', videoBatchFingerprint: videoFingerprint, videoTaskState: undefined,
      });
      await recordMediaNodeHistory({
        nodeId, nodeLabel: data.label, timestamp: Date.now(), prompt: effectivePrompt,
        output: persisted.sourceUrl, nodeType: 'ai-video', model: nodeModel, provider: nodeProvider,
        status: 'success', mediaUrl: persisted.mediaUrl, filePath: persisted.filePath,
        params: { videoResolution, videoFps, videoFrames, seedanceResolution, seedanceRatio, seedanceDuration, generateAudio: genAudio, cameraSettings: data.cameraSettings },
      }, taskReceipt);
      confirmMediaDelivery();
      notify('视频生成完成');
    } else if (nodeType === 'ai-audio') {
      const audioOptions = {
        prompt: effectivePrompt,
        model: nodeModel,
        provider: nodeProvider,
        audioSpeechSettings: data.audioSpeechSettings,
        audioVoice: data.audioVoice,
        audioFormat: data.audioFormat,
        audioSpeed: data.audioSpeed,
        musicTitle: data.musicTitle,
        musicLyrics: data.musicLyrics,
        musicBpm: data.musicBpm,
        musicDuration: data.musicDuration,
        autoGenerateLyrics: data.autoGenerateLyrics,
        nodeId,
        workflowId,
        workflowInputs: data.workflowInputs, runninghubModelParameters: data.runninghubModelParameters,
      };
      if (lease) await assertLease();
      const result = await generateAudio(audioOptions, generationSignal, mediaGuard);
      taskReceipt = result.taskReceipt;
      comfyTaskId = result.comfyTaskId;
      if (comfyTaskId) beginComfyNodeDelivery(nodeId, comfyTaskId);
      if (lease) await assertLease();
      if (!isStillCurrentSubmission()) {
        if (result.url.startsWith('blob:')) URL.revokeObjectURL(result.url);
        return { success: false, message: '任务已取消' };
      }
      if (taskReceipt) store.updateNodeDataTransient(nodeId, { mediaTaskStage: 'saving' });
      const persisted = await persistAudioGenerationResult(result, submittingProjectId, data.label, beginMediaSaving());
      if (lease) await assertLease();
      if (!isStillCurrentSubmission() || !hasOriginalTarget()) return { success: false, message: '画布已变化，任务已保留' };
      if (persisted.persistence === 'failed') throw new Error(t('音频已生成，但保存失败；请继续保存原结果'));
      updateResult(nodeId, {
        audioUrl: persisted.mediaUrl, sourceUrl: persisted.sourceUrl, filePath: persisted.filePath,
        thumbnailUrl: persisted.mediaUrl, output: persisted.outputUrl,
        musicClipId: result.clipId,
        ...(result.title ? { musicTitle: result.title } : {}),
        ...(result.lyrics ? { musicLyrics: result.lyrics } : {}),
        status: 'success',
      });
      await recordMediaNodeHistory({
        nodeId, nodeLabel: data.label, timestamp: Date.now(), prompt: effectivePrompt,
        output: persisted.outputUrl, nodeType: 'ai-audio', model: nodeModel, provider: nodeProvider,
        status: 'success', mediaUrl: persisted.mediaUrl, filePath: persisted.filePath,
        params: {
          audioSpeechSettings: data.audioSpeechSettings,
          audioVoice: data.audioVoice,
          audioFormat: data.audioFormat,
          audioSpeed: data.audioSpeed,
          musicTitle: result.title || data.musicTitle,
          musicBpm: data.musicBpm,
          musicDuration: data.musicDuration,
          autoGenerateLyrics: data.autoGenerateLyrics,
        },
      }, taskReceipt);
      confirmMediaDelivery();
      if (result.comfyTaskId && !taskReceipt) completeComfyNodeTask(nodeId, result.comfyTaskId);
      notify('音频生成完成');
    } else if (nodeType === 'ai-shotlist') {
      if (lease) {
        await assertLease();
        await generateShotlistRows(nodeId, effectivePrompt, nodeModel, nodeProvider, lease.signal);
      } else await generateShotlistRows(nodeId, effectivePrompt, nodeModel, nodeProvider);
    } else {
      const textSource = prepareDramaExtractPrompt(rawPrompt, data.output);
      if (textSource !== rawPrompt) effectivePrompt = resolveProjectGenerationPrompt({
        prompt: textSource, data, settings: projectSettings, customStyles: store.customStyles,
      });
      if (lease) await assertLease();
      const textParams = { prompt: effectivePrompt, model: nodeModel, provider: nodeProvider,
        ...(isCodexTextRef(nodeModel) ? { nodeId } : {}),
        ...(lease ? { signal: lease.signal } : {}) };
      const result: TextGenerationResult = localComfyTask
        ? await generateTextResult({ ...textParams, nodeId, workflowId, workflowInputs: data.workflowInputs })
        : { text: await generateText(textParams) };
      comfyTaskId = result.comfyTaskId;
      if (comfyTaskId) { beginMediaSaving(); beginComfyNodeDelivery(nodeId, comfyTaskId); }
      const textTask = comfyTaskId && submittingProjectId ? getPendingTasksForProject(submittingProjectId)
        .find((task) => task.nodeId === nodeId && task.taskId === comfyTaskId && task.taskType === 'comfyui') : undefined;
      const textReceipt = textTask ? historyMediaTaskReceipt(textTask) : undefined;
      if (lease) await assertLease();
      if (!isStillCurrentSubmission()) return { success: false, message: '任务已取消' };
      const processed = postProcessDramaExtractOutput(effectivePrompt, result.text);
      if (!processed.ok) throw new Error(processed.error);
      let output = processed.output;
      if (requestsScriptReferenceReport(effectivePrompt)) {
        const report = readScriptReferenceReport(output);
        const globalAssets = await loadScriptReferenceGlobalAssets(report);
        if (lease) await assertLease();
        if (!isStillCurrentSubmission()) return { success: false, message: '任务已取消' };
        output = attachScriptReferenceReport(report, effectivePrompt, useAppStore.getState(), globalAssets);
      }
      pendingText = false;
      updateResult(nodeId, { output, status: 'success' });
      if ((comfyTaskId || plainText) && cloudGuard) {
        completeCanvasDerivation(cloudGuard);
        cloudGuard = registerCanvasDerivation(useAppStore.getState(), nodeId);
      }
      const textHistory = {
        nodeId, nodeLabel: data.label, timestamp: Date.now(), prompt: effectivePrompt,
        output, nodeType: 'ai-text' as const, model: nodeModel, provider: nodeProvider, status: 'success' as const,
        ...(textReceipt ? { params: { comfyTextTaskId: textReceipt.taskId, comfyTextAttemptId: textReceipt.attemptId } } : {}),
      };
      if (comfyTaskId) await store.recordOutputHistory(nodeId, textHistory, true, textReceipt);
      else await store.recordOutputHistory(nodeId, textHistory);
      if (!isStillCurrentSubmission()) return { success: false, message: '画布已变化，任务已保留' };
      if (comfyTaskId) completeComfyNodeTask(nodeId, comfyTaskId);
      if (processed.kind) {
        if (processed.parsed) {
          store.mergeDramaExtract(processed.parsed, {
            sourceNodeId: nodeId,
            modelId: nodeModel,
          });
        }
        const kindLabel =
          processed.kind === 'character' ? '人物' : processed.kind === 'scene' ? '场景' : '道具';
        notify(`${kindLabel}简介已提取并入库 · 「资产管理 > 短剧资产」可查看`);
      }
    }
    return { success: true };
  } catch (err) {
    comfyDeliveryError = err;
    if (cancellation?.signal.aborted) return { success: false, message: '任务已取消' };
    if (err instanceof Error && err.name === 'NativeMediaTaskDelivered') {
      mediaDelivered = true;
      const batch = lease && imageBatchLeases.get(lease);
      const operationId = 'nativeOperationId' in err && typeof err.nativeOperationId === 'string' ? err.nativeOperationId : undefined;
      if (operationId && (batch || batchOptions?.onNativeResultCommitted)) {
        const state = useAppStore.getState();
        const target = state.nodes.find((node) => node.id === nodeId)?.data;
        if (ownsGeneration(state) && target?.status === 'success' && target.artifactId === nativeMediaOutputArtifactId(operationId, 0)) {
          const revision = state.getCurrentRevision();
          // 只接纳当前结果带来的一次修订，期间的编辑仍会阻止下一张提交。
          if (batch?.currentNodeId === nodeId && nativeMediaGuard && revision === batch.expectedRevision + 1) {
            batch.expectedRevision = revision;
          }
          batchOptions?.onNativeResultCommitted?.(operationId, revision);
        }
      }
      if ('partial' in err && err.partial === true) {
        const count = 'resultCount' in err && typeof err.resultCount === 'number' ? err.resultCount : 0;
        const missing = 'expectedCount' in err && typeof err.expectedCount === 'number' ? err.expectedCount - count : 0;
        const message = nodeType === 'ai-image' && missing > 0
          ? t('已保存 {count} 张图片，另有 {missing} 张未返回，未自动补发', { count, missing })
          : t('部分成功，已保存 {count} 个结果，未自动补发', { count });
        notify(message, 'error');
        return { success: false, partial: true, message, ...(nodeType === 'ai-image' ? { imageOutputCount: count } : {}) };
      }
      if (postProcess === 'character-8-direction-grid' && nodeType === 'ai-image' && executionContext?.kind === 'canvas') {
        const ownsDeliveredImage = (state: AppState) => ownsGeneration(state)
          && isProjectExpectedContextCurrent(executionContext, state, { checkCanvasRevision: false });
        if (operationId) {
          await addCharacterDirectionGrid(nodeId, { nativeOperationId: operationId }, ownsDeliveredImage, notify, requireDirectionAlpha);
        } else if (ownsDeliveredImage(useAppStore.getState())) {
          notify(t('原图已生成，8 向宫格处理失败'), 'error');
        }
      }
      return 'imageOutputCount' in err && typeof err.imageOutputCount === 'number' && err.imageOutputCount > 0
        ? { success: true, imageOutputCount: err.imageOutputCount } : { success: true };
    }
    const pausedError = isMediaTaskPausedError(err);
    if (err instanceof Error && (err.name === 'NativeVolcengineTaskPending' || err.name === 'NativeMediaTaskPending')) {
      const nativeOperationId = 'nativeOperationId' in err && typeof err.nativeOperationId === 'string' ? err.nativeOperationId : undefined;
      const state = 'localResultAvailable' in err && err.localResultAvailable === true ? 'delivery_pending'
        : 'remoteTaskKnown' in err && err.remoteTaskKnown === true ? 'paused' : 'unknown';
      if (mediaSubmission && executionContext?.kind === 'canvas' && executionContext.modelGeneration === 1 && nativeOperationId
        && (ownsGeneration(useAppStore.getState()) || ownsNativeComfyVideo())) {
        const recoverable = await refreshNativeMediaNodeRecovery(executionContext, nodeId, nativeOperationId,
          () => ownsGeneration(useAppStore.getState()) || !!ownsNativeComfyVideo(), err).catch(() => undefined);
        if (recoverable) return { success: false, message: err.message,
          recovery: { state: recoverable === 'submit_unknown' ? 'unknown' : recoverable, nativeOperationId } };
      }
      if (isStillCurrentSubmission() || ownsNativeComfyVideo()) {
        store.updateNodeDataTransient(nodeId, { status: 'idle', error: err.message, mediaTaskState: 'paused', mediaTaskStage: undefined });
        notify(err.message);
      }
      return { success: false, message: err.message, recovery: { state, ...(nativeOperationId ? { nativeOperationId } : {}) } };
    }
    const paused = !mediaDelivered && taskReceipt && !pausedError ? pauseMediaTask(taskReceipt, err, 'delivery_pending') : undefined;
    const expectedReceipt = taskReceipt ?? (pausedError ? err.taskReceipt : undefined);
    const retained = !mediaDelivered && submittingProjectId && (expectedReceipt || isHistoryMediaDownloadFailure(err))
      ? getPendingTasksForProject(submittingProjectId).find((task) => task.nodeId === nodeId && isHistoryMediaDownloadPending(task)
        && (!expectedReceipt || sameHistoryMediaTask(historyMediaTaskReceipt(task), expectedReceipt))) : undefined;
    if (retained) {
      const message = retained.mediaHistoryPending ? '文件已保存，历史记录待写入' : '生成已完成，待下载';
      const receipt = historyMediaTaskReceipt(retained);
      if (isStillCurrentSubmission()) {
        if (nodeType === 'ai-video' && (retained.taskType.startsWith('runninghub') || retained.taskType === 'workflow-api')) {
          recordVideoSaveDiagnostic(retained, err);
        }
        store.updateNodeDataTransient(nodeId, { status: retained.mediaHistoryPending ? 'success' : 'idle',
          error: undefined, mediaTaskState: 'delivery_pending',
          ...(nodeType === 'ai-video' && !localComfyTask ? { mediaTaskStage: undefined } : {}),
          ...(retained.taskType.startsWith('runninghub') ? { runninghubStage: message } : {}) });
        if (!retained.mediaHistoryPending) await store.recordOutputHistory(nodeId, {
          nodeId, nodeLabel: data.label, timestamp: Date.now(), prompt: batchOptions?.imagePromptResolution?.replacement ?? effectivePrompt,
          output: '', nodeType, model: nodeModel, provider: nodeProvider, status: 'download_pending',
          recoveryTask: receipt,
          error: isHistoryMediaDownloadFailure(err) && err instanceof Error ? err.message : '下载或保存尚未完成，可重新取回原结果',
        });
        notify(message);
      }
      return { success: false, message, recovery: { state: 'delivery_pending', receipt } };
    }
    if (pausedError) return { success: false, message: err.message, recovery: mediaRecovery(err, err.taskReceipt) };
    if (paused) {
      return { success: false, message: '结果保存暂未完成，任务已保留，可继续保存原结果',
        recovery: mediaRecovery(paused, taskReceipt) };
    }
    const workflowRecovery = nodeType === 'ai-video' && submittingProjectId && !mediaDelivered
      ? pendingVideoRecovery(submittingProjectId, nodeId) : undefined;
    if (workflowRecovery) {
      const { task, recovery } = workflowRecovery;
      if (isStillCurrentSubmission()) {
        store.updateNodeDataTransient(nodeId, { status: 'idle', mediaTaskStage: undefined,
          ...(!localComfyTask && task.nodeType === 'ai-video' && !task.runninghubMessage && !task.workflowApiMessage
            && (recovery.state === 'paused' || recovery.state === 'delivery_pending')
            ? { error: undefined, mediaTaskState: recovery.state } : {}),
        });
        if (!localComfyTask && recovery.state === 'paused' && task.nodeType === 'ai-video'
          && (task.runninghubRecoveryState === 'disconnected' || task.workflowApi?.state === 'disconnected')) {
          scheduleLegacyVideoResume(task, err);
        } else if (!localComfyTask && recovery.state === 'delivery_pending') {
          recordVideoSaveDiagnostic(task, err);
        }
      }
      return { success: false, message: '任务已保留', recovery };
    }
    if (videoResultReceived && !mediaDelivered && !isStillCurrentSubmission()) {
      return { success: false, message: '任务已取消', recovery: { state: taskReceipt ? 'delivery_pending' : 'unknown', receipt: taskReceipt } };
    }
    if (lease) {
      try { await assertLease(); } catch {
        return { success: false, message: '任务已取消', ...(videoExecutionStarted && !mediaDelivered ? { recovery: { state: 'unknown' as const } } : {}) };
      }
    }
    const videoFailed = nodeType === 'ai-video' && !localComfyTask
      && (err instanceof PollTaskFailedError || err instanceof Error && err.name === 'NativeMediaTaskFailed');
    const msg = videoFailed ? t('生成失败') : err instanceof Error ? err.message : (typeof err === 'string' && err.trim() ? err : '生成失败');
    const audioCancelled = nodeType === 'ai-audio'
      && (msg === '请求已取消' || (err instanceof DOMException && err.name === 'AbortError'));
    if (msg === '任务已被取消' || audioCancelled) return { success: false, message: '任务已取消',
      ...(nodeType === 'ai-video' ? { recovery: { state: 'unknown' as const } } : {}) };
    if (!isStillCurrentSubmission()) return { success: false, message: '任务已取消',
      ...(nodeType === 'ai-video' && !lease ? { recovery: { state: 'unknown' as const } } : {}) };
    if (batchNodeIds) failImageBatchNodes(batchNodeIds, msg, submittingProjectId);
    store.updateNodeDataTransient(nodeId, { status: 'error', error: msg,
      ...(videoFailed ? { mediaTaskState: undefined, mediaTaskStage: undefined, videoTaskState: undefined,
        runninghubStage: undefined, workflowApiStage: undefined } : {}) });
    store.recordOutputHistory(nodeId, {
      nodeId, nodeLabel: data.label, timestamp: Date.now(), prompt: batchOptions?.imagePromptResolution?.replacement ?? effectivePrompt,
      output: '', nodeType: nodeType as 'ai-text' | 'ai-image' | 'ai-video' | 'ai-audio' | 'ai-panorama',
      model: nodeModel, provider: nodeProvider, status: 'error', error: msg,
    });
    notify(msg, 'error');
    return { success: false, message: msg };
  } finally {
    releaseBatchChildren?.();
    releaseObserver?.();
    if (!mediaDelivered && taskReceipt) pauseMediaTask(taskReceipt, undefined, isStillCurrentSubmission() ? 'delivery_pending' : 'canvas_changed');
    if (comfyTaskId) pauseComfyNodeDelivery(nodeId, comfyTaskId, isStillCurrentSubmission, comfyDeliveryError);
    if (savingSignal) cleanupNodePolling(nodeId, savingSignal);
    const current = useAppStore.getState();
    const currentNode = current.nodes.find((node) => node.id === nodeId);
    if (!mediaDelivered && ownsNativeComfyVideo() && currentNode?.type === 'ai-video'
      && currentNode.data.role !== 'source' && currentNode.data.status === 'loading') {
      current.updateNodeDataTransient(nodeId, { status: 'idle', mediaTaskStage: undefined });
    }
    const leaseRevoked = Boolean(lease && (!leaseValid || lease.signal?.aborted));
    if ((leaseRevoked || (pendingText && currentNode?.data.type === videoNode?.data.type)) && endOperation.isCurrent?.()
      && current.currentProjectId === submittingProjectId && currentNode?.data.status === 'loading') {
      // 只结束本地等待；回执与已写文件继续保留，不能据此承诺远端任务已取消。
      current.updateNodeDataTransient(nodeId, { status: 'idle', error: undefined });
    }
    const currentVideo = hasProtectedVideoInputs ? current.nodes.find((node) => node.id === nodeId) : undefined;
    if (!leaseRevoked && !cancellation?.signal.aborted && videoOwner && videoSubmissionOwners.get(submissionKey) === videoOwner
      && current.currentProjectId === submittingProjectId && currentVideo?.data.status === 'loading'
      && (!cloudGuard || !isCanvasDerivationFresh(cloudGuard, current)
        || videoInputFingerprint({ ...currentVideo, data: { ...currentVideo.data, ...promptOverride } }, current) !== videoFingerprint)) {
      current.updateNodeDataTransient(nodeId, { status: 'error', error: '镜头或参考素材已变化，请核对后重新生成' });
    }
    if (videoOwner && videoSubmissionOwners.get(submissionKey) === videoOwner) videoSubmissionOwners.delete(submissionKey);
    if (cloudGuard) completeCanvasDerivation(cloudGuard);
    generationFinished?.();
    endOperation?.();
  }
}
