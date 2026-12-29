/**
 * AINodeDialog AI 生成弹窗 — 点击节点后弹出的浮动面板，包含 Prompt 输入、模型选择、参数配置、生成按钮
 */
import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '@iconify/react';
// 生成中的流光边框：仅在生成时按需加载
const BorderBeam = lazy(() => import('../../vendor/generation-effects/border-beam/src').then((m) => ({ default: m.BorderBeam })));
const PromptPolishPanel = lazy(() => import('./shared/PromptPolishPanel'));
const QuickPromptPolish = lazy(() => import('./shared/PromptPolishPanel').then((module) => ({ default: module.QuickPromptPolish })));
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../../store/useAppStore';
import { readMotionLevel } from '../../utils/motion';
import { receiptForTask, sameMediaReceipt } from '../../services/ai/mediaTaskReceipt';
import { confirmAction } from '../../services/confirmDialog';
import type { BaseNodeData, ImagePostProcess, ModelOption } from '../../types';
import { generateShotlistRows } from '../../services/shotlistService';
import type { TextGenerationResult } from '../../types/aiTypes';
import { generateText, generateTextResult } from '../../services/aiService';
import { matchesTextGenerationTarget } from '../../services/generationInput';
import { isCodexTextRef } from '../../services/ai/codexTextModel';
import { useNodeModelParameterActions } from './useNodeModelParameterActions';
import PromptPanel from './shared/PromptPanel';
import VolcengineCostEstimate from './shared/VolcengineCostEstimate';
import ModalOverlay from '../shared/ModalOverlay';
import PopupCloseButton from '../shared/PopupCloseButton';
import LazyLoadBoundary from '../shared/LazyLoadBoundary';
import ResourceVideoPreview from '../shared/ResourceVideoPreview';
import ViewportImage from '../shared/ViewportImage';
import ViewportAudio from '../shared/ViewportAudio';
import { useResourceVideoPreview } from '../../hooks/useResourceVideoPreview';
const VolcengineBillingSettings = lazy(() => import('../settings/VolcengineBillingSettings'));
import type { MentionEditorHandle } from './shared/MentionEditor';
import ConnectedNodesPreview from './shared/ConnectedNodesPreview';
import { findMediaModelOption } from '../../services/ai/modelCatalog';
import {
  CANVAS_PAN_DURATION_MS,
  requestCanvasPanBy,
} from '../../services/canvasViewportService';
import {
  getImageNodeDimensionsForAspectRatio,
  parseProjectModelRef,
  resolveProjectGenerationPrompt,
} from '../../services/projectSettingsService';
import { resolveAudioParameterCapability, resolveImageParameterCapability } from '../../services/ai/mediaModelCapabilities';
import { DREAMINA_IMAGE_RATIOS, getDreaminaImageModel } from '../../services/ai/dreaminaModels';
import { resolveMetasoNodeVideoResolution } from '../../services/ai/providers/metasoModelManifest';
import { pickImageOutputParameters, resolveImageOutputCapability } from '../../services/ai/imageOutputParameters';
import { cancelComfyUINodeTask } from '../../services/comfyWorkflow/comfyWorkflowService';
import { COMFY_OUTPUT_UNAVAILABLE_MESSAGE, getComfyQueryAuthorizationMessage } from '../../services/comfyWorkflow/comfyPolling';
import { beginComfyNodeDelivery, cleanupNodePolling, completeComfyNodeTask, getPendingTasksForProject, isComfyNodeDeliveryActive, isMediaTaskPausedError, pauseComfyNodeDelivery, prepareMediaNodeGeneration, registerMediaNodeOperation, registerNodePolling, resumeComfyUINodeTask, resumeRunningHubNodeTask, subscribeComfyDeliveries, updatePendingTask, discardMediaTask } from '../../services/pollManager';
import { cancelNativeWorkflowOnNode, clearNativeMediaNodeRecovery, getNativeMediaNodeRecovery, getNativeVideoRecoveryDiagnostic, refreshNativeMediaNodeRecovery } from '../../services/pollManager';
import { isVideoAutoResuming, subscribeVideoAutoResume } from '../../services/ai/polling/videoAutoResume';
import MediaTaskStatus from './shared/MediaTaskStatus';
import { formatVideoRecoveryHint } from './shared/videoRecoveryHint';
import { isCloudWorkflow, workflowExecution } from '../../services/workflowExecutionService';
import { splitRunningHubPrompt } from '../../services/ai/providers/runninghubWorkflowInputs';
import { stopWorkflowApiNodeTask } from '../../services/workflowApi/workflowApiAdapter';
import WorkflowApiTaskStatus from './shared/WorkflowApiTaskStatus';
import { cancelRunningHubNodeTask } from '../../services/ai/providers/runninghubWorkflow';
import { completeCanvasDerivation, isCanvasDerivationFresh, registerCanvasDerivation } from '../../services/canvasDerivationGuard';
import { useT } from '../../i18n';
import { historyMediaTaskReceipt } from '../../services/historyMediaRecovery';
import { mergeAppendedNodeMentions } from '../../utils/promptConnectionMentions';
import { resolveGenerationNodeData } from '../../utils/nodeGeneration';
import { cancelImageBatchGeneration, isImageBatchGenerating, subscribeImageBatches } from '../../services/generationService';
import { isProjectExpectedContextCurrent } from '../../services/projectExecutionContext';
import { postProcessDramaExtractOutput, prepareDramaExtractPrompt } from '../../services/dramaAssetExtract';
import {
  attachScriptReferenceReport, loadScriptReferenceGlobalAssets, readScriptReferenceReport, requestsScriptReferenceReport,
} from '../../services/scriptReferenceService';
import {
  readPromptPolishPreferences,
  savePromptPolishPreferences,
  type PromptPolishPreferences,
} from '../../services/promptPolishService';

const DIALOG_VIEWPORT_MARGIN = 16;

function AINodeDialog() {
  const t = useT();
  const { activeNodeId, dialogPosition, closeNodeDialog, updateNodeData, updateNodeDataTransient, commitToHistory, recordOutputHistory, showToast, workflows, currentProjectId, nativeProject } = useAppStore(
    useShallow((s) => ({
      activeNodeId: s.activeNodeId,
      dialogPosition: s.dialogPosition,
      closeNodeDialog: s.closeNodeDialog,
      updateNodeData: s.updateNodeData,
      updateNodeDataTransient: s.updateNodeDataTransient,
      commitToHistory: s.commitToHistory,
      recordOutputHistory: s.recordOutputHistory,
      showToast: s.showToast,
      workflows: s.workflows,
      currentProjectId: s.currentProjectId,
      nativeProject: s.projectExecutionContext?.modelGeneration === 1,
    })),
  );

  const comfyDeliveryActive = useSyncExternalStore(subscribeComfyDeliveries,
    () => isComfyNodeDeliveryActive(currentProjectId, activeNodeId ?? undefined), () => false);

  // 仅订阅当前激活的节点（而非整个 nodes 数组），拖拽其他节点时不会触发本弹窗重渲染
  const node = useAppStore((s) => (s.activeNodeId ? s.nodes.find((n) => n.id === s.activeNodeId) : undefined));
  const performanceMode = useAppStore((s) => s.config.performanceMode === true);
  const nodeData = node?.data;
  const isCinema = nodeData?.type === 'ai-director' && nodeData.directorRuntimeKind === 'ai-cinema';
  const isPrevis = nodeData?.type === 'ai-director' && nodeData.directorRuntimeKind === 'ai-threejs';
  const directorInput = isPrevis || isCinema;
  const projectText = useAppStore((s) => directorInput
    ? s.projects.find((p) => p.id === s.currentProjectId)?.settings?.defaultModels?.text : undefined);
  const metasoResolution = useAppStore((s) => nodeData?.provider === 'general' && !nodeData.workflowId
    ? resolveMetasoNodeVideoResolution(nodeData.model, s.config, nodeData.seedanceResolution) : undefined);
  const data = useMemo(() => {
    const resolved = resolveGenerationNodeData(nodeData);
    if (isCinema && resolved) {
      const model = resolved.directorCinemaModel ?? projectText;
      return { ...resolved, prompt: resolved.directorCinemaPrompt ?? '', model, workflowId: undefined,
        provider: resolved.directorCinemaProvider || parseProjectModelRef(model)?.provider };
    }
    return resolved?.type === 'ai-video' && metasoResolution && resolved.seedanceResolution !== metasoResolution
      ? { ...resolved, seedanceResolution: metasoResolution } : resolved;
  }, [nodeData, metasoResolution, isCinema, projectText]);
  const cloudOutputs = data?.workflowApiOutputs ?? data?.runninghubOutputs;
  const cloudVideoPreview = useResourceVideoPreview(JSON.stringify([currentProjectId, activeNodeId]),
    (cloudOutputs ?? []).flatMap((output, index) => output.kind === 'video' ? [`${output.url}:${index}`] : []));
  const nodeType = data?.type;
  // 显式清空后 model 为 ''，与生成入口一样停止跟随工程默认值。
  const previsDefault = isPrevis && nodeData.model === undefined && !nodeData.directorPrevisModel
    ? parseProjectModelRef(projectText) : undefined;
  const directorDialogBlocked = (node?.type === 'ai-director' || nodeType === 'ai-director') && !directorInput;

  const panelRef = useRef<HTMLDivElement>(null);
  const insidePointerDownRef = useRef<PointerEvent | null>(null);
  const cancellingNodeIdsRef = useRef(new Set<string>());
  const [isExpanded, setIsExpanded] = useState(false);
  const [billingOpen, setBillingOpen] = useState(false);
  const [polishTarget, setPolishTarget] = useState<{ nodeId: string; projectId: string | null } | null>(null);
  const polishOpen = !isCinema && isExpanded && polishTarget?.nodeId === activeNodeId && polishTarget?.projectId === currentProjectId;
  const polishNodeType = node?.data.type;
  const polishScope = currentProjectId && polishNodeType ? JSON.stringify([currentProjectId, polishNodeType]) : null;
  const [savedPolish, setSavedPolish] = useState<{ scope: string; preferences: PromptPolishPreferences } | null>(null);
  const polishPreferences = useMemo(() => {
    if (!isExpanded || !currentProjectId || !polishNodeType) return null;
    return savedPolish?.scope === polishScope ? savedPolish.preferences : readPromptPolishPreferences(currentProjectId, polishNodeType);
  }, [isExpanded, currentProjectId, polishNodeType, polishScope, savedPolish]);
  const rememberPolish = (preferences: PromptPolishPreferences) => {
    if (currentProjectId && polishNodeType && polishScope
      && savePromptPolishPreferences(currentProjectId, polishNodeType, preferences)) {
      setSavedPolish({ scope: polishScope, preferences });
    }
  };
  const closePolish = useCallback(() => {
    setPolishTarget(null);
    requestAnimationFrame(() => panelRef.current?.querySelector<HTMLButtonElement>('.prompt-polish-button')?.focus());
  }, []);
  const [recoveryInput, setRecoveryInput] = useState({ identity: '', taskId: '', confirmed: false });

  // Render gating also covers an already-open dialog when the director runtime changes.
  useLayoutEffect(() => {
    if (activeNodeId && directorDialogBlocked) closeNodeDialog();
  }, [activeNodeId, directorDialogBlocked, closeNodeDialog]);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panel || !activeNodeId || isExpanded) return;

    let scheduledFrame = 0;
    let settleTimer = 0;
    let releaseTransitionFrame = 0;
    let adjustmentLocked = false;
    let disposed = false;
    let trackedNodeElement: HTMLElement | null = null;

    // 浮层与节点的纵向偏移：
    // - 节点无内容（空预览）时上移 20px，让浮层顶部覆盖在节点底边一点，符合"贴在节点下方"的紧凑观感；
    // - 节点已有图片/视频/音频等产物时改为下移 12px，避免浮层遮住刚生成的画面。
    const computeVerticalOffset = (nodeHasMedia: boolean) => (nodeHasMedia ? 12 : -20);

    const positionDialog = (anchor: { x: number; y: number }, nodeHasMedia: boolean) => {
      const offsetY = computeVerticalOffset(nodeHasMedia);
      panel.style.left = `${anchor.x}px`;
      panel.style.top = `${anchor.y + offsetY}px`;
    };

    const readNodeHasMedia = (): boolean => {
      if (!activeNodeId) return false;
      const latestData = useAppStore.getState().nodes.find((n) => n.id === activeNodeId)?.data as BaseNodeData | undefined;
      return !!(
        latestData?.imageUrl || latestData?.thumbnailUrl ||
        latestData?.videoUrl || latestData?.audioUrl
      );
    };

    const syncDialogToNode = () => {
      if (!trackedNodeElement?.isConnected) {
        trackedNodeElement = document.querySelector<HTMLElement>(
          `.react-flow__node[data-id="${activeNodeId}"]`,
        );
      }
      const nodeRect = trackedNodeElement?.getBoundingClientRect();
      if (!nodeRect) return null;

      const anchor = {
        x: nodeRect.left + nodeRect.width / 2,
        y: nodeRect.bottom,
      };
      positionDialog(anchor, readNodeHasMedia());
      return anchor;
    };

    const panCanvasWithDialog = (deltaX: number, deltaY: number, duration: number) => {
      cancelAnimationFrame(releaseTransitionFrame);
      panel.style.transition = 'none';
      const startAnchor = syncDialogToNode();
      if (!startAnchor) {
        adjustmentLocked = false;
        panel.style.removeProperty('transition');
        return;
      }

      requestCanvasPanBy({
        deltaX,
        deltaY,
        duration,
        onProgress: (progress) => {
          if (disposed) return;
          // 保留 transform 的居中和入场效果，平移期间不逐帧改写布局坐标。
          panel.style.translate = `${progress.deltaX}px ${progress.deltaY}px`;
        },
        onComplete: (progress) => {
          if (disposed) return;
          const finalAnchor = {
            x: startAnchor.x + progress.deltaX,
            y: startAnchor.y + progress.deltaY,
          };
          panel.style.removeProperty('translate');
          const state = useAppStore.getState();
          if (state.currentProjectId !== currentProjectId || state.activeNodeId !== activeNodeId) return;
          positionDialog(finalAnchor, readNodeHasMedia());
          state.openNodeDialog(activeNodeId, finalAnchor);
          releaseTransitionFrame = requestAnimationFrame(() => {
            panel.style.removeProperty('transition');
            adjustmentLocked = false;
            scheduleUpdate();
          });
        },
      });
    };

    const revealDialog = () => {
      if (adjustmentLocked) return;

      const panelRect = panel.getBoundingClientRect();
      const visualViewport = window.visualViewport;
      const appRect = document.querySelector<HTMLElement>('.app-box')?.getBoundingClientRect();
      const viewportLeft = visualViewport?.offsetLeft ?? 0;
      const viewportTop = visualViewport?.offsetTop ?? 0;
      const viewportRight = viewportLeft + (visualViewport?.width ?? window.innerWidth);
      const viewportBottom = viewportTop + (visualViewport?.height ?? window.innerHeight);
      const safeLeft = Math.max(viewportLeft, appRect?.left ?? viewportLeft) + DIALOG_VIEWPORT_MARGIN;
      const safeTop = Math.max(viewportTop, appRect?.top ?? viewportTop) + DIALOG_VIEWPORT_MARGIN;
      const safeRight = Math.min(viewportRight, appRect?.right ?? viewportRight) - DIALOG_VIEWPORT_MARGIN;
      const safeBottom = Math.min(viewportBottom, appRect?.bottom ?? viewportBottom) - DIALOG_VIEWPORT_MARGIN;
      const availableWidth = safeRight - safeLeft;
      const availableHeight = safeBottom - safeTop;
      let deltaX = 0;
      let deltaY = 0;

      if (panelRect.width <= availableWidth) {
        if (panelRect.left < safeLeft) deltaX = safeLeft - panelRect.left;
        else if (panelRect.right > safeRight) deltaX = safeRight - panelRect.right;
      }
      if (panelRect.height <= availableHeight) {
        if (panelRect.top < safeTop) deltaY = safeTop - panelRect.top;
        else if (panelRect.bottom > safeBottom) deltaY = safeBottom - panelRect.bottom;
      }

      if (Math.abs(deltaX) < 0.5 && Math.abs(deltaY) < 0.5) return;

      const duration = readMotionLevel() === 'full' ? CANVAS_PAN_DURATION_MS : 0;
      adjustmentLocked = true;
      panCanvasWithDialog(deltaX, deltaY, duration);
    };

    const scheduleUpdate = () => {
      cancelAnimationFrame(scheduledFrame);
      scheduledFrame = requestAnimationFrame(revealDialog);
    };
    const handleViewportResize = () => {
      // 视口偏好会在调整窗口结束后重新居中。合并连续 resize，待居中后再核对一次边界。
      window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(scheduleUpdate, CANVAS_PAN_DURATION_MS);
    };
    const observer = new ResizeObserver(scheduleUpdate);
    observer.observe(panel);
    const appBox = document.querySelector<HTMLElement>('.app-box');
    if (appBox) observer.observe(appBox);
    scheduleUpdate();
    if (readMotionLevel() === 'full') settleTimer = window.setTimeout(scheduleUpdate, CANVAS_PAN_DURATION_MS);
    window.addEventListener('resize', handleViewportResize);
    window.visualViewport?.addEventListener('resize', handleViewportResize);

    return () => {
      disposed = true;
      cancelAnimationFrame(scheduledFrame);
      cancelAnimationFrame(releaseTransitionFrame);
      window.clearTimeout(settleTimer);
      panel.style.removeProperty('translate');
      panel.style.removeProperty('transition');
      observer.disconnect();
      window.removeEventListener('resize', handleViewportResize);
      window.visualViewport?.removeEventListener('resize', handleViewportResize);
    };
  }, [activeNodeId, currentProjectId, isExpanded]);

  // 节点尺寸变化时，重新计算浮动面板位置，使其跟随节点平滑移动
  useEffect(() => {
    if (!activeNodeId || isExpanded) return;
    const el = document.querySelector(`.react-flow__node[data-id="${activeNodeId}"]`);
    if (!el) return;

    const observer = new ResizeObserver(() => {
      const rect = el.getBoundingClientRect();
      useAppStore.getState().openNodeDialog(activeNodeId, { x: rect.left + rect.width / 2, y: rect.bottom });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [activeNodeId, isExpanded]);
  const editorApiRef = useRef<MentionEditorHandle>(null);

  const continuousEditActiveRef = useRef(false);
  const finishContinuousEdit = useCallback(() => {
    if (!continuousEditActiveRef.current) return;
    commitToHistory();
    continuousEditActiveRef.current = false;
  }, [commitToHistory]);
  const updateContinuousNodeData = useCallback((patch: Partial<BaseNodeData>) => {
    if (!activeNodeId) return;
    if (!continuousEditActiveRef.current) {
      commitToHistory();
      continuousEditActiveRef.current = true;
    }
    updateNodeDataTransient(activeNodeId, patch);
  }, [activeNodeId, commitToHistory, updateNodeDataTransient]);
  const handleCloseNodeDialog = useCallback(() => {
    finishContinuousEdit();
    closeNodeDialog();
  }, [closeNodeDialog, finishContinuousEdit]);

  useEffect(() => () => finishContinuousEdit(), [activeNodeId, finishContinuousEdit]);

  useEffect(() => {
    if (!activeNodeId) return;
    let dismissTimer: ReturnType<typeof setTimeout> | undefined;
    const handlePointerDown = (event: PointerEvent) => {
      clearTimeout(dismissTimer);
      // 等 React 捕获阶段标记整个子树（包括 Portal），外部阻止冒泡也能收起。
      dismissTimer = setTimeout(() => {
        if (insidePointerDownRef.current !== event) handleCloseNodeDialog();
      }, 0);
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    return () => {
      clearTimeout(dismissTimer);
      document.removeEventListener('pointerdown', handlePointerDown, true);
    };
  }, [activeNodeId, handleCloseNodeDialog]);

  // Close on Escape
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // 先关闭产物视频预览，保留底层节点提示词面板。
        if (cloudVideoPreview.expandedId !== null) return;
        if (billingOpen) {
          setBillingOpen(false);
          return;
        }
        // 先让顶层 UI Kit 下拉处理 Escape，保留当前节点参数弹窗。
        if (document.querySelector('[data-ui-select-portal]')) return;
        if (document.querySelector('[data-mention-picker-open], [data-submit-menu-open]')) return;
        if (document.querySelector('[data-cloud-workflow-parameters]')) return;
        // 引用扇形和芯片预览先处理 Escape，再关闭节点对话框。
        if (document.querySelector('[data-reference-preview-open]')) return;
        e.stopPropagation();
        if (polishOpen) {
          closePolish();
          return;
        }
        if (isExpanded) {
          setIsExpanded(false);
        } else {
          handleCloseNodeDialog();
        }
      }
    };
    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  }, [billingOpen, cloudVideoPreview.expandedId, handleCloseNodeDialog, isExpanded, polishOpen, closePolish]);

  // All hooks must be called before any early return
  const onPromptChange = useCallback(
    (value: string, previousValue?: string) => {
      const state = useAppStore.getState();
      if (state.currentProjectId !== currentProjectId || state.activeNodeId !== activeNodeId) return;
      const current = state.nodes.find((item) => item.id === activeNodeId)?.data;
      if (!current) return;
      if (current.type === 'ai-director' && (current.directorRuntimeKind === 'ai-cinema') !== isCinema) return;
      if (isCinema) {
        const next = previousValue === undefined ? value
          : mergeAppendedNodeMentions(previousValue, value, current.directorCinemaPrompt ?? '');
        updateContinuousNodeData({ directorCinemaPrompt: next });
        return;
      }
      const nextValue = previousValue === undefined ? value
        : mergeAppendedNodeMentions(previousValue, value, current.prompt ?? '');
      const workflow = state.workflows.find((item) => item.id === current.workflowId);
      if (workflow?.adapterType === 'runninghub') {
        const inputs = { ...current.workflowInputs };
        // 草稿暂未闭合时也清除上一版芯片赋值，防止随后删掉整个芯片留下旧值。
        for (const field of (current.prompt ?? '').matchAll(/@wf\{([^|}]+)\|[^|}]+\|[^|}]+\}/g)) delete inputs[field[1]];
        try {
          const next = splitRunningHubPrompt(nextValue).assignments;
          for (const field of next) inputs[field.key] = field.value;
        } catch { /* 保留未闭合正文草稿；提交时会提示修正。 */ }
        updateNodeDataTransient(activeNodeId!, { prompt: nextValue, workflowInputs: Object.keys(inputs).length ? inputs : undefined });
        return;
      }
      if (isCloudWorkflow(workflow)) {
        updateNodeDataTransient(activeNodeId!, { prompt: nextValue }); return;
      }
      // Extract workflow IO node assignments from the prompt string
      // Format: @wf{ioNodeId|title|type}(value content)
      // ioNodeId can contain ":" (e.g. "57:27"), fields are pipe-separated to avoid ambiguity
      const workflowInputs: Record<string, string> = { ...current?.workflowInputs };
      const wfRegex = /@wf\{([^|]+)\|([^|]+)\|([^|}]+)\}\(([\s\S]*?)\)/g;
      // 芯片赋值随正文重建；下拉等面板直接写入的输入保留。
      for (const previous of (current?.prompt ?? '').matchAll(wfRegex)) {
        delete workflowInputs[previous[1]];
      }
      wfRegex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = wfRegex.exec(nextValue)) !== null) {
        const ioNodeId = match[1]; // Full ID (may contain ":")
        const valueText = match[4].replace(/\n$/, '');
        workflowInputs[ioNodeId] = valueText;
      }
      // 提示词及其芯片赋值实时保存，撤销由编辑器的临时历史负责。
      updateNodeDataTransient(activeNodeId!, { prompt: nextValue, workflowInputs: Object.keys(workflowInputs).length > 0 ? workflowInputs : undefined });
    },
    [activeNodeId, currentProjectId, isCinema, updateContinuousNodeData, updateNodeDataTransient]
  );

  // 调用选中模型生成（文本 or 图片）
  // overridePrompt: / 指令菜单直接触发时传入的整合后模板，不走 store → 对话框不闪烁
  const imageBatchGenerating = useSyncExternalStore(subscribeImageBatches,
    () => !!activeNodeId && isImageBatchGenerating(activeNodeId), () => false);
  const autoResumingVideo = useSyncExternalStore(subscribeVideoAutoResume,
    () => !!activeNodeId && nodeType === 'ai-video' && data?.mediaTaskState !== 'submit_unknown'
      && isVideoAutoResuming(currentProjectId, activeNodeId), () => false);

  const onSubmit = useCallback(async (overridePrompt?: string, postProcess?: ImagePostProcess) => {
    if (activeNodeId && cancellingNodeIdsRef.current.has(activeNodeId)) return;
    finishContinuousEdit();
    // 实时从 store 读取全部数据 — 避免闭包 data 为 undefined
    const store = useAppStore.getState();
    const latestNode = store.nodes.find((n) => n.id === activeNodeId);
    const latestData = resolveGenerationNodeData(latestNode?.data);
    if (!latestData) {
      showToast(t('节点不存在'), 'error');
      return;
    }
    if (activeNodeId && latestData.type === 'ai-video' && latestData.mediaTaskState !== 'submit_unknown'
      && isVideoAutoResuming(store.currentProjectId, activeNodeId)) {
      showToast(t('正在自动查询原任务'), 'info');
      return;
    }
    if (activeNodeId && store.projectExecutionContext?.modelGeneration === 1 && latestData.mediaTaskState && getNativeMediaNodeRecovery(activeNodeId, store)) {
      const state = latestData.mediaTaskState;
      showToast(state === 'submit_unknown' ? t('提交状态未知，请到对应平台核对；应用不会自动重新生成。')
        : latestData.type === 'ai-video' && latestData.provider !== 'comfyui'
          ? formatVideoRecoveryHint(t, { state, diagnostic: getNativeVideoRecoveryDiagnostic(activeNodeId, store) })
          : t('查询已暂停，任务已保留'), 'info');
      return;
    }
    const previous = latestData.type !== 'ai-director' && store.currentProjectId
      && (store.projectExecutionContext?.modelGeneration !== 1 || latestData.type === 'ai-text')
      ? getPendingTasksForProject(store.currentProjectId).find((task) => task.nodeId === activeNodeId) : undefined;
    if (previous?.taskType === 'comfyui' && previous.comfyRecoveryState === 'cancel_pending') {
      showToast(t('该节点还有未确认结束的 ComfyUI 任务，请先继续查询或终止任务'), 'error');
      return;
    }
    const confirmedRestart = previous?.submitted && previous.taskId && !previous.terminalFailure
      && !previous.mediaSubmissionUncertain && !previous.runninghubSubmissionUncertain
      && previous.mediaRecoveryState !== 'submit_unknown' && previous.runninghubRecoveryState !== 'submit_unknown'
      && previous.workflowApi?.state !== 'submit_unknown'
      && (previous.mediaRecoveryState || previous.videoRecoveryState === 'paused') ? receiptForTask(previous) : undefined;
    if (confirmedRestart) {
      if (!await confirmAction('原任务还没有交付。继续生成会发起新请求，可能再次收费。要保留原任务并开始新生成吗？', { okLabel: '继续生成' })) return;
      const current = useAppStore.getState();
      if (current.currentProjectId !== confirmedRestart.projectId || current.activeNodeId !== activeNodeId
        || current.nodes.find((node) => node.id === activeNodeId)?.data !== latestNode?.data
        || !getPendingTasksForProject(confirmedRestart.projectId).some((task) => sameMediaReceipt(confirmedRestart, task))) return;
    }
    if (['ai-image', 'ai-animation', 'ai-panorama'].includes(latestData.type)) {
      const originalProjectId = store.currentProjectId;
      const originalData = latestNode!.data;
      const { executeGenerationWithImagePromptChoice } = await import('../../services/imagePromptOverflowService');
      const current = useAppStore.getState();
      if (current.currentProjectId !== originalProjectId || current.activeNodeId !== latestNode!.id
        || current.nodes.find((node) => node.id === latestNode!.id)?.data !== originalData) return;
      if (confirmedRestart) await executeGenerationWithImagePromptChoice(latestNode!.id, overridePrompt, postProcess, undefined, confirmedRestart);
      else await executeGenerationWithImagePromptChoice(latestNode!.id, overridePrompt, postProcess);
      return;
    }
    if (latestData.type === 'ai-audio') {
      // 旧项目的弹窗须先显式选模型，避免缺少选择时使用项目的默认付费模型。
      if (store.projectExecutionContext?.modelGeneration !== 1 && (!latestData.model || !latestData.provider)) {
        const prompt = overridePrompt ?? latestData.prompt ?? '';
        const cloud = isCloudWorkflow(store.workflows.find((item) => item.id === latestData.workflowId));
        showToast(t(!prompt.trim() && !cloud && latestData.provider !== 'runninghub'
          ? '请输入提示词' : '请先在底部模型选择器中选择一个模型'), 'error');
        return;
      }
      const originalData = latestNode!.data;
      const originalProjectId = store.currentProjectId;
      const { executeGeneration } = await import('../../services/generationService');
      const live = useAppStore.getState();
      if (live.currentProjectId !== originalProjectId || live.activeNodeId !== latestNode!.id
        || live.nodes.find((item) => item.id === latestNode!.id)?.data !== originalData) return;
      if (confirmedRestart) await executeGeneration(latestNode!.id, overridePrompt, postProcess, undefined, undefined, { confirmedRestart });
      else await executeGeneration(latestNode!.id, overridePrompt, postProcess);
      return;
    }
    if (latestData.type === 'ai-director' || latestData.type === 'ai-video') {
      // 源视频的生成映射会创建新对象，异步加载后仍核对原始节点身份。
      const originalData = latestNode!.data;
      const originalProjectId = store.currentProjectId;
      const [{ executeGeneration }, referenceConfirmation] = await Promise.all([
        import('../../services/generationService'),
        latestData.type === 'ai-video' ? import('../../services/videoReferenceConfirmation') : Promise.resolve(null),
      ]);
      const live = useAppStore.getState();
      if (live.currentProjectId !== originalProjectId || live.activeNodeId !== latestNode!.id
        || live.nodes.find((item) => item.id === latestNode!.id)?.data !== originalData) return;
      if (referenceConfirmation) {
        try {
          if (!await referenceConfirmation.confirmVideoReferencesBeforeGeneration(latestNode!.id, overridePrompt)) return;
        } catch {
          showToast(t('参考素材检查失败，请检查引用后重试'), 'error');
          return;
        }
        const latest = useAppStore.getState();
        if (latest.currentProjectId !== originalProjectId || latest.activeNodeId !== latestNode!.id
          || latest.nodes.find((item) => item.id === latestNode!.id)?.data !== originalData) return;
      }
      if (latestData.type === 'ai-director' && latestData.directorRuntimeKind === 'ai-cinema') {
        await executeGeneration(latestNode!.id, overridePrompt, undefined, undefined, undefined, { directorCinema: 'node-dialog' });
      } else {
        if (confirmedRestart) await executeGeneration(latestNode!.id, overridePrompt, undefined, undefined, undefined, { confirmedRestart });
        else await executeGeneration(latestNode!.id, overridePrompt);
      }
      return;
    }
    const rawPrompt = overridePrompt ?? (latestData.prompt as string) ?? '';
    const cloudWorkflow = isCloudWorkflow(store.workflows.find((item) => item.id === latestData.workflowId));
    if (!rawPrompt.trim() && !cloudWorkflow && latestData.provider !== 'runninghub') {
      showToast(t('请输入提示词'), 'error');
      return;
    }
    const projectSettings = store.projects.find(
      (project) => project.id === currentProjectId,
    )?.settings;
    let effectivePrompt = resolveProjectGenerationPrompt({
      prompt: rawPrompt,
      data: latestData,
      settings: projectSettings,
      customStyles: store.customStyles,
    });
    const nodeModel = latestData?.model;
    const nodeProvider = latestData?.provider;
    const nodeLabel = latestData?.label ?? '';
    if (!nodeModel || !nodeProvider) {
      showToast(t('请先在底部模型选择器中选择一个模型'), 'error');
      return;
    }
    const submittingNodeId = activeNodeId!;
    const submittingProjectId = currentProjectId;
    const localComfyTask = !!latestData.workflowId && !cloudWorkflow;
    if (localComfyTask) {
      try {
        if (confirmedRestart) prepareMediaNodeGeneration(submittingNodeId, confirmedRestart);
        else prepareMediaNodeGeneration(submittingNodeId);
      }
      catch (error) { showToast(error instanceof Error ? error.message : t('暂时无法继续查询，请检查连接配置'), 'error'); return; }
    }
    let comfyTaskId: string | undefined;
    let comfyDeliveryError: unknown;
    let savingSignal: AbortSignal | undefined;
    const plainText = latestData.type === 'ai-text' && !cloudWorkflow && latestData.provider !== 'runninghub' && !localComfyTask;
    let pendingText = plainText;
    const guardedSubmission = cloudWorkflow || latestData.provider === 'runninghub' || localComfyTask || plainText;
    let cloudGuard = guardedSubmission ? registerCanvasDerivation(store, submittingNodeId) : null;
    const isStillCurrentSubmission = () => {
      const state = useAppStore.getState();
      return (
        state.currentProjectId === submittingProjectId
        && !savingSignal?.aborted
        && endOperation?.isCurrent?.() !== false
        && state.nodes.some((n) => n.id === submittingNodeId
          && (!pendingText || matchesTextGenerationTarget(latestNode?.data, n.data)))
        && (!guardedSubmission || (!!cloudGuard && isCanvasDerivationFresh(cloudGuard, state)))
      );
    };
    const endOperation = localComfyTask || plainText ? registerMediaNodeOperation(submittingNodeId, true) : undefined;
    updateNodeDataTransient(activeNodeId!, { status: 'loading', error: undefined, videoTaskState: undefined, mediaTaskState: undefined });
    try {
      if (latestData.type === 'ai-shotlist') {
        const rows = await generateShotlistRows(
          submittingNodeId, effectivePrompt, nodeModel, nodeProvider, undefined, { fromNodeDialog: true },
        );
        showToast(t('已生成 {count} 个镜头', { count: rows.length }));
      } else {
        const textSource = prepareDramaExtractPrompt(rawPrompt, latestData.output);
        if (textSource !== rawPrompt) effectivePrompt = resolveProjectGenerationPrompt({
          prompt: textSource, data: latestData, settings: projectSettings, customStyles: store.customStyles,
        });
        const textParams = {
          prompt: effectivePrompt,
          model: nodeModel,
          provider: nodeProvider,
          ...(isCodexTextRef(nodeModel) ? { nodeId: submittingNodeId } : {}),
        };
        const result: TextGenerationResult = localComfyTask
          ? await generateTextResult({ ...textParams, nodeId: submittingNodeId,
            workflowId: latestData.workflowId, workflowInputs: latestData.workflowInputs })
          : { text: await generateText(textParams) };
        comfyTaskId = result.comfyTaskId;
        if (comfyTaskId) {
          savingSignal = registerNodePolling(submittingNodeId);
          beginComfyNodeDelivery(submittingNodeId, comfyTaskId);
        }
        const textTask = comfyTaskId && submittingProjectId ? getPendingTasksForProject(submittingProjectId)
          .find((task) => task.nodeId === submittingNodeId && task.taskId === comfyTaskId && task.taskType === 'comfyui') : undefined;
        const textReceipt = textTask ? historyMediaTaskReceipt(textTask) : undefined;
        if (!isStillCurrentSubmission()) return;
        const processed = postProcessDramaExtractOutput(effectivePrompt, result.text);
        if (!processed.ok) throw new Error(processed.error);
        let output = processed.output;
        if (requestsScriptReferenceReport(effectivePrompt)) {
          const report = readScriptReferenceReport(output);
          const globalAssets = await loadScriptReferenceGlobalAssets(report);
          if (!isStillCurrentSubmission()) return;
          output = attachScriptReferenceReport(report, effectivePrompt, useAppStore.getState(), globalAssets);
        }
        pendingText = false;
        updateNodeData(activeNodeId!, { output, status: 'success' });
        if ((comfyTaskId || plainText) && cloudGuard) {
          completeCanvasDerivation(cloudGuard);
          cloudGuard = registerCanvasDerivation(useAppStore.getState(), submittingNodeId);
        }
        const textHistory = {
          nodeId: activeNodeId!,
          nodeLabel: nodeLabel,
          timestamp: Date.now(),
          prompt: effectivePrompt,
          output,
          nodeType: 'ai-text' as const,
          model: nodeModel,
          provider: nodeProvider,
          status: 'success' as const,
          ...(textReceipt ? { params: { comfyTextTaskId: textReceipt.taskId, comfyTextAttemptId: textReceipt.attemptId } } : {}),
        };
        if (comfyTaskId) await recordOutputHistory(activeNodeId!, textHistory, true, textReceipt);
        else await recordOutputHistory(activeNodeId!, textHistory);
        if (!isStillCurrentSubmission()) return;
        if (comfyTaskId) completeComfyNodeTask(submittingNodeId, comfyTaskId);
        if (processed.kind) {
          if (processed.parsed) {
            useAppStore.getState().mergeDramaExtract(processed.parsed, {
              sourceNodeId: activeNodeId!,
              modelId: nodeModel,
            });
          }
          const kindLabel =
            processed.kind === 'character' ? t('人物') : processed.kind === 'scene' ? t('场景') : t('道具');
          showToast(t('{kind}简介已提取并入库 · 「资产管理 > 短剧资产」可查看', { kind: kindLabel }));
        }
      }
    } catch (err) {
      comfyDeliveryError = err;
      if (isMediaTaskPausedError(err)) return;
      const msg = err instanceof Error ? err.message : (typeof err === 'string' && err.trim() ? err : t('生成失败'));
      if (
        (err instanceof DOMException && err.name === 'AbortError')
        || msg === '任务已被取消'
        || msg === '请求已取消'
      ) {
        return;
      }
      if (!isStillCurrentSubmission()) return;
      updateNodeDataTransient(activeNodeId!, { status: 'error', error: msg });
      recordOutputHistory(activeNodeId!, {
        nodeId: activeNodeId!,
        nodeLabel: nodeLabel,
        timestamp: Date.now(),
        prompt: effectivePrompt,
        output: '',
        nodeType: latestData.type,
        model: nodeModel,
        provider: nodeProvider,
        status: 'error',
        error: msg,
      });
      showToast(msg, 'error');
    } finally {
      if (comfyTaskId) pauseComfyNodeDelivery(submittingNodeId, comfyTaskId, isStillCurrentSubmission, comfyDeliveryError);
      if (savingSignal) cleanupNodePolling(submittingNodeId, savingSignal);
      if (pendingText && endOperation?.isCurrent?.() !== false) {
        const current = useAppStore.getState();
        const target = current.nodes.find((node) => node.id === submittingNodeId)?.data;
        if (current.currentProjectId === submittingProjectId && target?.status === 'loading' && target.type === latestNode?.data.type) {
          current.updateNodeDataTransient(submittingNodeId, { status: 'idle', error: undefined });
        }
      }
      if (cloudGuard) completeCanvasDerivation(cloudGuard);
      endOperation?.();
    }
  }, [activeNodeId, currentProjectId, finishContinuousEdit, updateNodeData, updateNodeDataTransient, recordOutputHistory, showToast, t]);

  const onCancelGeneration = useCallback(async () => {
    if (!activeNodeId || cancellingNodeIdsRef.current.has(activeNodeId)) return;
    const store = useAppStore.getState();
    if (store.currentProjectId !== currentProjectId) return;
    const nodeId = activeNodeId;
    if (cancelImageBatchGeneration(nodeId) || imageBatchGenerating) return;
    const node = store.nodes.find((item) => item.id === nodeId);
    if (node?.data.directorRuntimeKind === 'ai-cinema') {
      const { cancelCinemaGeneration } = await import('../../services/director/cinema/generation');
      if (useAppStore.getState().currentProjectId === currentProjectId) cancelCinemaGeneration(nodeId);
      return;
    }
    if (node?.data.directorRuntimeKind === 'ai-threejs') {
      const { cancelDirectorPrevisGeneration } = await import('../../services/director/directorPrevisService');
      cancelDirectorPrevisGeneration(nodeId);
      return;
    }
    const projectId = currentProjectId;
    const generationData = resolveGenerationNodeData(node?.data);
    const provider = generationData?.provider;
    const cloudVideo = generationData?.type === 'ai-video' && provider !== 'comfyui';
    const context = store.projectExecutionContext;
    const originalTaskId = projectId && (context?.modelGeneration !== 1 || generationData?.type === 'ai-text')
      ? getPendingTasksForProject(projectId).find((task) => task.nodeId === nodeId)?.taskId : undefined;
    if (context?.kind === 'canvas' && context.modelGeneration === 1 && originalTaskId === undefined
      && ['ai-video', 'ai-image', 'ai-audio', 'ai-animation', 'ai-panorama'].includes(generationData?.type ?? '')
      && ['comfyui', 'runninghubwf', 'runninghub', 'workflow-api'].includes(provider ?? '')) {
      const currentNode = () => {
        const live = useAppStore.getState();
        if (isProjectExpectedContextCurrent(context, live, { checkCanvasRevision: false })) return live.nodes.find((item) => item.id === nodeId);
      };
      cancellingNodeIdsRef.current.add(nodeId);
      try {
        const pending = await cancelNativeWorkflowOnNode(context, nodeId);
        const current = currentNode();
        if (!current) return;
        if (pending) {
          const state = await refreshNativeMediaNodeRecovery(context, nodeId, pending.operationId);
          if (!currentNode()) return;
          showToast(state === 'submit_unknown' ? t('提交状态未知，请到对应平台核对；应用不会自动重新生成。')
            : cloudVideo ? formatVideoRecoveryHint(t, { state, stopped: true, diagnostic: getNativeVideoRecoveryDiagnostic(nodeId) })
              : t('查询已暂停，任务已保留'), 'info');
        } else {
          clearNativeMediaNodeRecovery(context, nodeId);
          const { imageUrl, audioUrl, videoUrl, output } = current.data;
          updateNodeDataTransient(nodeId, { status: imageUrl || audioUrl || videoUrl || output ? 'success' : 'idle', error: undefined,
            mediaTaskState: undefined, mediaTaskStage: undefined, videoTaskState: undefined, runninghubStage: undefined, workflowApiStage: undefined });
          showToast(t('任务已取消'), 'info');
        }
      } catch {
        const current = currentNode();
        if (!current) return;
        updateNodeDataTransient(nodeId, { status: current.data.status === 'success' ? 'success' : 'idle', error: undefined, mediaTaskStage: undefined });
        showToast(t(cloudVideo ? '尚未确认远端任务是否已取消。请在服务商后台核对原任务，避免重复生成。' : '查询已暂停，任务已保留'), 'info');
      } finally {
        cancellingNodeIdsRef.current.delete(nodeId);
      }
      return;
    }
    if (provider === 'workflow-api') {
      stopWorkflowApiNodeTask(nodeId); return;
    }
    const cloud = ['runninghubwf', 'runninghub'].includes(provider ?? '');
    const isCurrent = () => useAppStore.getState().currentProjectId === projectId
      && useAppStore.getState().nodes.some((item) => item.id === nodeId)
      && (!projectId || !getPendingTasksForProject(projectId).some((task) => task.nodeId === nodeId && task.taskId !== originalTaskId));
    cancellingNodeIdsRef.current.add(nodeId);
    try {
      const cloudResult = cloud ? await cancelRunningHubNodeTask(nodeId) : undefined;
      const comfyResult = !cloud ? await cancelComfyUINodeTask(nodeId) : undefined;
      if (!isCurrent()) return;
      updateNodeDataTransient(nodeId, { status: 'idle', error: undefined });
      if (cloudVideo && cloudResult === 'local-stopped') {
        showToast(formatVideoRecoveryHint(t, { stopped: true }), 'info');
        return;
      }
      showToast(cloud ? (cloudResult === 'local-stopped' ? '已停止本地等待；已提交的任务仍在平台运行，可继续查询' : 'RunningHub 已确认任务结束')
        : comfyResult === 'local-stopped' ? t('已停止本地等待；ComfyUI 任务结束尚未确认，请核对原任务后继续查询') : t('已终止 ComfyUI 任务'));
    } catch (error) {
      if (!isCurrent()) return;
      if (cloud && cloudVideo) {
        const task = projectId ? getPendingTasksForProject(projectId).find((item) =>
          item.nodeId === nodeId && item.taskId === originalTaskId && item.taskType === 'runninghub-workflow') : undefined;
        const message = task && !task.taskId
          ? t('提交状态未知。请到 RunningHub 平台核对，补充任务 ID 后继续查询。')
          : task?.runninghubRecoveryState === 'save_pending'
            ? t('媒体已生成，保存或回填尚未完成；可继续取回原结果。')
            : t('尚未确认远端任务是否已取消。请在服务商后台核对原任务，避免重复生成。');
        updateNodeDataTransient(nodeId, { status: 'error', error: message });
        showToast(message, 'error');
        return;
      }
      const message = error instanceof Error ? error.message : t('无法终止 ComfyUI 任务');
      updateNodeDataTransient(nodeId, { status: 'error', error: cloud ? message : t('ComfyUI 取消尚未确认，任务已保留，可继续查询或再次终止') });
      showToast(t('取消尚未确认，任务已保留：{message}', { message }), 'error');
    } finally {
      cancellingNodeIdsRef.current.delete(nodeId);
    }
  }, [activeNodeId, currentProjectId, imageBatchGenerating, showToast, t, updateNodeDataTransient]);

  /**
   * 「直接输出」只对产物就是文字的节点成立：媒体节点没有模型就没有素材，
   * 分镜表的产物是表格行，把提示词原样倒进 output 也不会出现在表里。
   */
  const supportsPassThrough = nodeType !== 'ai-image'
    && nodeType !== 'ai-director'
    && nodeType !== 'ai-animation'
    && nodeType !== 'ai-video'
    && nodeType !== 'ai-audio'
    && nodeType !== 'ai-shotlist';

  // 直接将输入内容作为节点输出（跳过模型调用）
  const onPassThrough = useCallback(() => {
    const ld = useAppStore.getState().nodes.find((n) => n.id === activeNodeId)?.data as BaseNodeData | undefined;
    if (!ld?.prompt?.trim() || !ld?.type) return;
    updateNodeData(activeNodeId!, { output: ld.prompt, status: 'success' });
    recordOutputHistory(activeNodeId!, {
      nodeId: activeNodeId!,
      nodeLabel: ld.label,
      timestamp: Date.now(),
      prompt: ld.prompt,
      output: ld.prompt,
      nodeType: ld.type,
      model: ld.model || 'passthrough',
      provider: ld.provider || 'passthrough',
      status: 'success',
    });
  }, [activeNodeId, updateNodeData, recordOutputHistory]);

  const onModelSelect = useCallback(
    (model: ModelOption) => {
      const state = useAppStore.getState();
      const current = state.nodes.find((item) => item.id === activeNodeId)?.data;
      if (!activeNodeId || !current) return;
      if (current.type === 'ai-director' && current.directorRuntimeKind === 'ai-cinema') {
        updateNodeData(activeNodeId, { directorCinemaModel: model.value, directorCinemaProvider: model.provider });
        return;
      }
      const modelChanged = current.model !== model.value || current.provider !== model.provider || !!current.workflowId;
      const baseImageCapability = nodeType === 'ai-image' && modelChanged
        ? resolveImageParameterCapability(model.value, model.provider, state.config) : undefined;
      const outputFormat = baseImageCapability?.outputFormats?.find((format) => format === current.imageOutputFormat)
        ?? baseImageCapability?.defaultOutputFormat ?? baseImageCapability?.outputFormats?.[0];
      const imageCapability = resolveImageOutputCapability(baseImageCapability, outputFormat);
      const dreaminaImage = nodeType === 'ai-image' && modelChanged && model.provider === 'dreamina'
        ? getDreaminaImageModel(model.value) : undefined;
      const imageResolutions = dreaminaImage?.resolutions ?? imageCapability?.resolutions;
      const imageRatios = dreaminaImage ? DREAMINA_IMAGE_RATIOS : imageCapability?.ratios;
      const keepSupportedImageValue = (value: string | undefined, choices: readonly string[] | undefined, fallback?: string) => (
        value !== undefined && choices?.some((choice) => choice.toLowerCase() === value.toLowerCase()) ? value : fallback
      );
      const currentRatio = current.aspectRatio === '自适应' ? 'auto' : current.aspectRatio;
      const fallbackRatio = imageCapability?.defaultRatio ?? imageRatios?.[0];
      const imageRatio = currentRatio && imageRatios?.length
        && !imageRatios.some((ratio) => ratio.toLowerCase() === currentRatio.toLowerCase())
        ? fallbackRatio === 'auto' ? '自适应' : fallbackRatio : current.aspectRatio;
      const audioCapability = nodeType === 'ai-audio'
        ? resolveAudioParameterCapability(model.value, model.provider, state.config) : undefined;
      const nextMetasoResolution = nodeType === 'ai-video' && modelChanged && model.provider === 'general'
        ? resolveMetasoNodeVideoResolution(model.value, state.config, current.seedanceResolution) : undefined;
      const currentSpeed = current.audioSpeed;
      const validSpeed = audioCapability?.speed && typeof currentSpeed === 'number'
        && currentSpeed >= audioCapability.speed.min && currentSpeed <= audioCapability.speed.max
        && (!audioCapability.speed.options || audioCapability.speed.options.includes(currentSpeed));
      // 秘塔档位随模型一起写入，避免切换后按旧型号的分辨率估价。
      updateNodeData(activeNodeId!, {
        model: model.value,
        provider: model.provider,
        ...(nodeType === 'ai-director' ? { directorPrevisModel: model.value, directorPrevisProvider: model.provider } : {}),
        audioPurpose: audioCapability?.kind ?? model.audioPurpose,
        runninghubModelParameters: undefined, runninghubOutputs: undefined, runninghubStage: undefined,
        workflowId: undefined, workflowInputs: undefined, workflowApiOutputs: undefined, workflowApiStage: undefined,
        ...(modelChanged ? { comfyRefmods: undefined } : {}),
        ...(nextMetasoResolution ? { seedanceResolution: nextMetasoResolution } : {}),
        ...(nodeType === 'ai-image' && modelChanged ? {
          imageOutputFormat: outputFormat,
          imageFrameCount: outputFormat === 'gif' ? current.imageFrameCount : undefined,
          imageFrameDurationMs: outputFormat === 'gif' ? current.imageFrameDurationMs : undefined,
          imageTransparent: outputFormat === 'gif' ? current.imageTransparent : undefined,
          imageSize: imageResolutions?.length
            ? keepSupportedImageValue(current.imageSize, imageResolutions, imageCapability?.defaultResolution
              ?? imageResolutions.find((value) => value.toLowerCase() === '2k') ?? imageResolutions[0])
            : current.imageSize ?? imageCapability?.defaultResolution ?? '2K',
          imageQuality: keepSupportedImageValue(current.imageQuality, imageCapability?.qualities, imageCapability?.defaultQuality),
          imageBackground: imageCapability?.backgroundIsFixed && imageCapability.defaultBackground !== undefined
            ? imageCapability.defaultBackground : current.imageBackground === '' ? ''
              : keepSupportedImageValue(current.imageBackground, imageCapability?.backgrounds, imageCapability?.defaultBackground),
          ...(imageRatio !== current.aspectRatio && imageRatio ? { aspectRatio: imageRatio,
            ...(getImageNodeDimensionsForAspectRatio(imageRatio) ?? {}) } : {}),
        } : {}),
        ...(modelChanged && audioCapability ? {
          audioVoice: audioCapability.kind === 'speech' && (audioCapability.voiceInput === 'id'
            ? !!current.audioVoice?.trim() : audioCapability.voices?.includes(current.audioVoice ?? ''))
            ? current.audioVoice : undefined,
          audioFormat: current.audioFormat && audioCapability.formats?.includes(current.audioFormat) ? current.audioFormat : undefined,
          audioSpeed: validSpeed ? currentSpeed : undefined,
          audioSpeechSettings: undefined,
          musicTitle: audioCapability.musicControls?.title ? current.musicTitle : undefined,
          musicLyrics: audioCapability.musicControls?.lyrics ? current.musicLyrics : undefined,
          musicBpm: audioCapability.musicControls?.bpm ? current.musicBpm : undefined,
          musicDuration: audioCapability.musicControls?.duration ? current.musicDuration : undefined,
          autoGenerateLyrics: audioCapability.musicControls?.autoGenerateLyrics ? current.autoGenerateLyrics : undefined,
        } : {}),
        ...(model.provider === 'dreamina' ? { batchCount: 1 } : {}),
      });
    },
    [activeNodeId, nodeType, updateNodeData]
  );

  const onWorkflowSelect = useCallback(
    (workflowId: string | undefined) => {
      const state = useAppStore.getState();
      const workflow = state.workflows.find((item) => item.id === workflowId);
      const previousWorkflowId = state.nodes.find((item) => item.id === activeNodeId)?.data.workflowId;
      // 模型菜单选中后还会通知清空工作流；此时 onModelSelect 已完成清理，不能再重置参数。
      if (workflowId === undefined && previousWorkflowId === undefined) return;
      updateNodeData(activeNodeId!, {
        workflowId,
        ...(previousWorkflowId !== workflowId ? { comfyRefmods: undefined } : {}),
        workflowInputs: undefined, runninghubModelParameters: undefined, runninghubOutputs: undefined, runninghubStage: undefined,
        workflowApiOutputs: undefined, workflowApiStage: undefined,
        ...(nodeType === 'ai-image' ? { imageQuality: undefined, imageBackground: undefined,
          imageOutputFormat: undefined, imageFrameCount: undefined, imageFrameDurationMs: undefined, imageTransparent: undefined } : {}),
        ...(workflow ? { ...workflowExecution(workflow, previousWorkflowId), batchCount: 1, audioPurpose: undefined } : {}),
      });
    },
    [activeNodeId, nodeType, updateNodeData]
  );

  const onClearModel = useCallback(() => {
    if (!activeNodeId) return;
    if (isCinema) {
      updateNodeData(activeNodeId, { directorCinemaModel: '', directorCinemaProvider: undefined });
      return;
    }
    updateNodeData(activeNodeId, {
      model: '',
      provider: undefined,
      workflowId: undefined,
      workflowInputs: undefined,
      comfyRefmods: undefined,
      audioPurpose: undefined,
      runninghubModelParameters: undefined,
      runninghubOutputs: undefined,
      runninghubStage: undefined,
      workflowApiOutputs: undefined,
      workflowApiStage: undefined,
      ...(nodeType === 'ai-image' ? { imageQuality: undefined, imageBackground: undefined,
        imageOutputFormat: undefined, imageFrameCount: undefined, imageFrameDurationMs: undefined, imageTransparent: undefined } : {}),
      ...(nodeType === 'ai-director' ? { directorPrevisModel: '', directorPrevisProvider: undefined } : {}),
    });
  }, [activeNodeId, isCinema, nodeType, updateNodeData]);

  const {
    onChangeImageSize, onChangeImageQuality, onChangeImageBackground, onChangeImageOutputParameters,
    onChangeAspectRatio, onWorkflowInputsChange, onChangeBatchCount, onChangeCameraSettings,
    onChangeVideoResolution, onChangeVideoFps, onChangeSeedanceResolution, onChangeSeedanceRatio,
    onChangeSeedanceDuration, onChangeGenerateAudio, onChangeVideoReferences, onChangeAudioSpeechSettings,
    onRemoveAudioReference, onChangeAudioVoice, onChangeAudioFormat, onChangeAudioSpeed, onChangeMusicTitle,
    onChangeMusicLyrics, onChangeMusicBpm, onChangeMusicDuration, onChangeAutoGenerateLyrics, onStyleChange,
    onAnimationActionChange, onAnimationFramesChange,
  } = useNodeModelParameterActions({ activeNodeId, nodeType, updateNodeData, updateContinuousNodeData, finishContinuousEdit });

  // Early return must come after ALL hooks
  if (!activeNodeId || !node || !data || !nodeType || directorDialogBlocked) return null;

  const legacyTask = currentProjectId && (!nativeProject || data.type === 'ai-text')
    ? getPendingTasksForProject(currentProjectId).find((task) => task.nodeId === activeNodeId) : undefined;
  const recoverableComfyTask = !comfyDeliveryActive && legacyTask?.taskType === 'comfyui' && legacyTask.comfyRecoveryState
    && (data.status !== 'loading' || legacyTask.comfyRecoveryState === 'save_pending') ? legacyTask : undefined;
  const showMediaTaskStatus = data.status !== 'loading' && (data.mediaTaskState || data.videoTaskState === 'paused')
    && recoverableComfyTask?.comfyRecoveryState !== 'cancel_pending'
    && recoverableComfyTask?.comfyRecoveryState !== 'output_unavailable';
  const canRetryNativeCancellation = !autoResumingVideo && nativeProject
    && data.mediaTaskState === 'paused' && ['comfyui', 'runninghubwf'].includes(data.provider ?? '')
    && !!getNativeMediaNodeRecovery(activeNodeId);
  const cloudTask = legacyTask && ['runninghub-workflow', 'runninghub-model'].includes(legacyTask.taskType) ? legacyTask : undefined;
  const cloudIdentity = cloudTask ? JSON.stringify(receiptForTask(cloudTask)) : '';
  const workflowApiTask = legacyTask?.taskType === 'workflow-api' ? legacyTask : undefined;
  const showProviderTask = !autoResumingVideo && data.status !== 'loading';
  const generating = data.status === 'loading' || imageBatchGenerating || autoResumingVideo;

  const audioPurpose = data.audioPurpose
    ?? (data.model ? findMediaModelOption(data.model)?.audioPurpose : undefined);

  // 节点已有图片/视频/音频等产物时浮层下移，避免遮住画面；空节点保持原 -20px 覆盖
  const nodeHasMedia = !!(
    data.imageUrl || data.thumbnailUrl ||
    data.videoUrl || data.audioUrl
  );
  const dialogOffsetY = nodeHasMedia ? 12 : -20;

  const handleInsertMention = (mentionStr: string) => {
    // 优先在编辑器的「当前光标位置」插入引用芯片（点击 float 时编辑器焦点仍在）
    const m = mentionStr.match(/^@\{([^:]+):([^}]+)\}$/);
    if (m && editorApiRef.current) {
      editorApiRef.current.insertMentionAtCursor(m[1], m[2]);
      return;
    }
    // 兜底：编辑器未就绪或非节点引用 → 追加到末尾（读 store 实时 prompt，避免覆盖刚输入内容）
    const liveData = useAppStore.getState().nodes.find((n) => n.id === activeNodeId)?.data;
    const currentPrompt = (isCinema ? liveData?.directorCinemaPrompt : liveData?.prompt) ?? data.prompt ?? '';
    const newPrompt = currentPrompt ? `${currentPrompt} ${mentionStr}` : mentionStr;
    onPromptChange(newPrompt);
  };

  // 与导航栏脱离画布裁剪层，收放时保留同一编辑器子树。
  return createPortal(
    <div className="contents" onPointerDownCapture={(event) => { insidePointerDownRef.current = event.nativeEvent; }}>
      {isExpanded && (
        <button
          type="button"
          className="ai-dialog-expanded-backdrop"
          aria-label={t('还原')}
          onClick={() => { setPolishTarget(null); setIsExpanded(false); }}
        />
      )}

      <div
        ref={panelRef}
        className={`ui-ai-input ai-dialog-float${isExpanded ? ' is-expanded' : ''}${polishOpen ? ' is-polishing' : ''}`}
        role={isExpanded ? 'dialog' : undefined}
        aria-modal={isExpanded ? true : undefined}
        aria-label={isExpanded ? t('节点生成对话框') : undefined}
        style={isExpanded ? undefined : {
          left: dialogPosition ? `${dialogPosition.x}px` : '50%',
          top: dialogPosition ? `${dialogPosition.y + dialogOffsetY}px` : '50%',
          transform: dialogPosition ? 'translateX(-50%)' : 'translate(-50%, -50%)',
        }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        {!isExpanded && (
          <ConnectedNodesPreview
            key={`${currentProjectId}:${activeNodeId}`}
            nodeId={activeNodeId}
            onInsertMention={handleInsertMention}
            presentation="corner"
          />
        )}
        {data.status === 'loading' && !performanceMode && (
          <LazyLoadBoundary label={t('生成边框特效')} errorFallback={null}>
            <Suspense fallback={null}>
              <BorderBeam
                className="ai-dialog-beam"
                borderRadius={14}
                colorVariant="colorful"
                /* 长宽比大，角度匀速旋转在角落会加速；放慢一圈的时间让观感平顺些 */
                duration={5}
                strength={0.85}
                theme={typeof document !== 'undefined' && document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark'}
              >
                {null}
              </BorderBeam>
            </Suspense>
          </LazyLoadBoundary>
        )}
        <button
          type="button"
          className="ai-dialog-expand-btn"
          aria-label={isExpanded ? t('还原') : t('最大化')}
          aria-pressed={isExpanded}
          data-tooltip={isExpanded ? t('还原') : t('最大化')}
          onClick={(event) => {
            event.stopPropagation();
            setIsExpanded((current) => !current);
            setPolishTarget(null);
          }}
        >
          {isExpanded ? (
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
              <path d="M9 4v5H4M15 20v-5h5M4 9l5-5M20 15l-5 5" />
            </svg>
          ) : (
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
              <path d="M4 9V4h5M20 15v5h-5M9 4 4 9M15 20l5-5" />
            </svg>
          )}
        </button>
        <div className="ai-dialog-main">
          {isExpanded && (
            <div className="ai-dialog-preview-float is-expanded">
              <ConnectedNodesPreview
                nodeId={activeNodeId}
                onInsertMention={handleInsertMention}
                hoverEmphasis="expanded"
              />
            </div>
          )}
          {!autoResumingVideo && ['runninghubwf', 'runninghub'].includes(data.provider ?? '') && data.runninghubStage && <p role="status" className="px-3 py-1 text-xs text-canvas-text-secondary">RunningHub · {data.runninghubStage}</p>}
          {!autoResumingVideo && data.provider === 'workflow-api' && data.workflowApiStage && <p role="status" className="px-3 py-1 text-xs text-canvas-text-secondary">AutoDL · {data.workflowApiStage}</p>}
          {showProviderTask && workflowApiTask && <WorkflowApiTaskStatus key={JSON.stringify([receiptForTask(workflowApiTask), workflowApiTask.workflowApi?.attemptId])} task={workflowApiTask} />}
          {showMediaTaskStatus && (autoResumingVideo || nodeType !== 'ai-video' || (!cloudTask && !workflowApiTask)) && <div className="m-2"><MediaTaskStatus nodeId={activeNodeId}>
            {(recoverableComfyTask || canRetryNativeCancellation) && <button type="button" className="ui-btn ui-btn--sm ui-btn--danger" onClick={() => { void onCancelGeneration(); }}>{t('再次终止')}</button>}
          </MediaTaskStatus></div>}
          {showProviderTask && cloudTask && <div className="ui-card m-2 flex flex-col gap-2 p-3 text-xs">
            <p>{cloudTask.taskId ? <>{t('任务 {ids} 已保留，可以继续查询。', { ids: (cloudTask.taskIds?.length ? cloudTask.taskIds : [cloudTask.taskId]).join('、') })}{cloudTask.runninghubSubmissionUncertain && t('另有提交状态未知，请到平台核对后再清除恢复记录。')}</> : t('提交状态未知。请到 RunningHub 平台核对，补充任务 ID 后继续查询。')}</p>
            {cloudTask.nodeType === 'ai-video' && cloudTask.taskId && !cloudTask.runninghubSubmissionUncertain &&
              <p role="status">{cloudTask.runninghubRecoveryState === 'cancel_pending'
                ? t('尚未确认远端任务是否已取消。请在服务商后台核对原任务，避免重复生成。')
                : formatVideoRecoveryHint(t, { task: cloudTask })}</p>}
            {!cloudTask.taskId && <input aria-label={t('RunningHub 任务 ID')} className="ui-input w-full" value={recoveryInput.identity === cloudIdentity ? recoveryInput.taskId : ''} inputMode="numeric" onChange={(event) => setRecoveryInput({ identity: cloudIdentity, taskId: event.target.value, confirmed: false })} />}
            <div className="flex flex-wrap gap-2">
              <button type="button" className="ui-btn ui-btn--sm" onClick={() => {
                if (useAppStore.getState().currentProjectId !== cloudTask.projectId
                  || !getPendingTasksForProject(cloudTask.projectId).some((task) => sameMediaReceipt(task, cloudTask))) return;
                if (!cloudTask.taskId) {
                  if (recoveryInput.identity !== cloudIdentity || !/^\d{1,30}$/.test(recoveryInput.taskId.trim())) { showToast(t('请填写正确的任务 ID'), 'error'); return; }
                  if (!updatePendingTask(activeNodeId, { taskId: recoveryInput.taskId.trim(), taskIds: [recoveryInput.taskId.trim()],
                    submitted: true, runninghubRecoveryState: 'disconnected', runninghubSubmissionUncertain: false },
                  '', cloudTask.attemptId, cloudTask.projectId)) return;
                }
                void resumeRunningHubNodeTask(activeNodeId).catch((error: unknown) => {
                  if (cloudTask.nodeType !== 'ai-video') return showToast(error instanceof Error ? error.message : t('恢复查询失败'), 'error');
                  if (useAppStore.getState().currentProjectId !== cloudTask.projectId || isVideoAutoResuming(cloudTask.projectId, activeNodeId)) return;
                  const current = getPendingTasksForProject(cloudTask.projectId).find((task) => task.nodeId === activeNodeId
                    && task.attemptId === cloudTask.attemptId && task.taskId === (cloudTask.taskId || recoveryInput.taskId.trim()));
                  if (current) showToast(formatVideoRecoveryHint(t, { task: current, error }), 'error');
                });
              }}>{t('继续查询 / 保存')}</button>
              {cloudTask.taskId && <button type="button" className="ui-btn ui-btn--sm ui-btn--danger" onClick={() => { void onCancelGeneration(); }}>{t('请求远端取消')}</button>}
            </div>
            <details><summary className="cursor-pointer text-canvas-text-secondary">{t('在平台确认任务结束后解除限制')}</summary>
              <label className="my-2 flex gap-2"><input type="checkbox" checked={recoveryInput.identity === cloudIdentity && recoveryInput.confirmed} onChange={(event) => setRecoveryInput({ identity: cloudIdentity, taskId: '', confirmed: event.target.checked })} />{t('我已在平台确认任务未提交或已经结束')}</label>
              <button type="button" className="ui-btn ui-btn--sm" disabled={recoveryInput.identity !== cloudIdentity || !recoveryInput.confirmed} onClick={() => {
                if (!recoveryInput.confirmed || recoveryInput.identity !== cloudIdentity || !discardMediaTask(cloudTask)) return;
                updateNodeDataTransient(activeNodeId, { status: 'idle', error: undefined, runninghubStage: undefined });
                setRecoveryInput({ identity: '', taskId: '', confirmed: false });
              }}>{t('清除本地恢复记录')}</button>
            </details>
          </div>}
          {cloudOutputs && cloudOutputs.length > 1 && <details className="ui-card m-2 p-2 text-xs"><summary className="cursor-pointer">{t('全部产物 · {count}', { count: cloudOutputs.length })}</summary><div className="mt-2 flex max-h-72 flex-col gap-2 overflow-y-auto">{cloudOutputs.map((output, index) => <div key={`${output.url}:${index}`}>
            <p className="mb-1 text-canvas-text-secondary">{t('产物 {index}', { index: index + 1 })}{output.nodeId ? t(' · 节点 {id}', { id: output.nodeId }) : ''}</p>
            {output.kind === 'image' ? <ViewportImage className="max-h-48 max-w-full object-contain" src={output.url} alt={t('产物 {index}', { index: index + 1 })} /> : output.kind === 'video'
              ? <ResourceVideoPreview src={output.url} name={t('产物 {index}', { index: index + 1 })} className="max-h-48 w-full"
                  projectId={currentProjectId ?? undefined}
                  expanded={cloudVideoPreview.expandedId === `${output.url}:${index}`}
                  onExpandedChange={(expanded) => cloudVideoPreview.setExpanded(expanded ? `${output.url}:${index}` : null)} />
              : <ViewportAudio className="w-full" src={output.url} controls preload="metadata" />}
          </div>)}</div></details>}
          {recoverableComfyTask && !showMediaTaskStatus && (
            <div className="ui-alert ui-alert--warning mx-3 mb-2 flex-wrap" role="status">
              <span className="min-w-0 flex-1 text-xs">
                {recoverableComfyTask.comfyRecoveryState === 'cancel_pending'
                  ? t('ComfyUI 取消尚未确认，任务已保留')
                  : recoverableComfyTask.comfyRecoveryState === 'output_unavailable'
                    ? t(COMFY_OUTPUT_UNAVAILABLE_MESSAGE)
                    : recoverableComfyTask.comfyRecoveryState === 'save_pending'
                      ? t('ComfyUI 已完成，结果尚未保存或回填，任务已保留')
                      : t(getComfyQueryAuthorizationMessage(recoverableComfyTask.comfyQueryHttpStatus) ?? 'ComfyUI 查询中断，任务已保留')}
              </span>
              <div className="flex flex-wrap gap-2">
                <button type="button" className="ui-btn ui-btn--sm" onClick={() => {
                  void resumeComfyUINodeTask(activeNodeId).catch(() => showToast(t('继续查询失败，任务仍保留'), 'error'));
                }}>{recoverableComfyTask.comfyRecoveryState === 'save_pending' ? t('继续保存') : t('继续查询')}</button>
                <button type="button" className="ui-btn ui-btn--sm ui-btn--danger" onClick={() => { void onCancelGeneration(); }}>{t('再次终止')}</button>
              </div>
            </div>
          )}
          <PromptPanel
            onPolish={!isCinema && isExpanded ? () => {
              finishContinuousEdit();
              if (polishOpen) closePolish();
              else setPolishTarget({ nodeId: activeNodeId, projectId: currentProjectId });
            } : undefined}
            polishOpen={polishOpen}
            quickPolishAction={!isCinema && currentProjectId && polishPreferences && !polishOpen && (
              <Suspense fallback={null} key={JSON.stringify([polishScope, activeNodeId])}>
                <QuickPromptPolish projectId={currentProjectId} nodeId={activeNodeId} preferences={polishPreferences}
                  hasPrompt={Boolean(node?.data.prompt?.trim())} onStart={finishContinuousEdit} />
              </Suspense>
            )}
            editorRef={editorApiRef}
            nodeType={directorInput ? 'ai-text' : nodeType}
            sourceNodeType={nodeType}
            nodeId={activeNodeId}
            prompt={data.prompt ?? (isPrevis ? data.directorPrevisPrompt : undefined) ?? ''}
            placeholder={isCinema ? t('描述主体、场景和运镜，可按 @ 引用素材。生成 5–15 秒的电影动画。')
              : isPrevis ? t('按 @ 引用连线图片或完整分镜表，描述空间、人物走位和运镜；') : t('按 @ 引用素材；连线素材需 @ 后才会传给模型，仅连线不生效；\n描述想要生成的内容；\n/ 呼出指令；')}
            selectedModel={previsDefault?.model ?? data.model ?? (isPrevis ? data.directorPrevisModel : undefined)}
            selectedProvider={previsDefault?.provider || data.provider || (isPrevis ? data.directorPrevisProvider : undefined)}
            selectedWorkflowId={data.workflowId}
            costEstimate={<VolcengineCostEstimate data={data} onOpenRecords={() => setBillingOpen(true)} />}
            animationAction={data.animationAction ?? 'idle'}
            onAnimationActionChange={onAnimationActionChange}
            animationFrames={data.animationFrames ?? 8}
            onAnimationFramesChange={onAnimationFramesChange}
            canGenerate={(nodeType !== 'ai-director' || directorInput) && !generating && !recoverableComfyTask && !cloudTask && !workflowApiTask}
            isGenerating={generating}
            onCancelGeneration={imageBatchGenerating || directorInput || ['comfyui', 'runninghubwf', 'runninghub', 'workflow-api'].includes(data.provider ?? '') ? () => { void onCancelGeneration(); } : undefined}
            onChange={onPromptChange}
            onContinuousEditEnd={finishContinuousEdit}
            onSubmit={onSubmit}
            onModelSelect={onModelSelect}
            onClearModel={onClearModel}
            onWorkflowSelect={isCinema ? undefined : onWorkflowSelect}
            runninghubModelParameters={data.runninghubModelParameters}
            onRunninghubModelParametersChange={(runninghubModelParameters) => updateNodeData(activeNodeId, { runninghubModelParameters })}
            workflowInputs={data.workflowInputs}
            onWorkflowInputsChange={onWorkflowInputsChange}
            onPassThrough={supportsPassThrough ? onPassThrough : undefined}
            imageSize={(data.imageSize as string) || '2K'}
            imageQuality={data.imageQuality}
            imageBackground={data.imageBackground}
            imageOutputParameters={pickImageOutputParameters(data)}
            aspectRatio={(data.aspectRatio as string) || (nodeType === 'ai-panorama' ? '2:1' : '1:1')}
            onChangeImageSize={onChangeImageSize}
            onChangeImageQuality={onChangeImageQuality}
            onChangeImageBackground={onChangeImageBackground}
            onChangeImageOutputParameters={onChangeImageOutputParameters}
            onChangeAspectRatio={onChangeAspectRatio}
            batchCount={(data.batchCount as number) || 1}
            onChangeBatchCount={onChangeBatchCount}
            cameraSettings={data.cameraSettings}
            onChangeCameraSettings={onChangeCameraSettings}
            videoResolution={data.videoResolution as number | undefined}
            videoFps={data.videoFps as number | undefined}
            videoFrames={data.videoFrames as number | undefined}
            onChangeVideoResolution={onChangeVideoResolution}
            onChangeVideoFps={onChangeVideoFps}
            seedanceResolution={data.seedanceResolution as string | undefined}
            seedanceRatio={data.seedanceRatio as string | undefined}
            seedanceDuration={data.seedanceDuration as number | undefined}
            generateAudio={data.generateAudio as boolean | undefined}
            videoReferences={data.videoReferences}
            onChangeVideoReferences={onChangeVideoReferences}
            onChangeSeedanceResolution={onChangeSeedanceResolution}
            onChangeSeedanceRatio={onChangeSeedanceRatio}
            onChangeSeedanceDuration={onChangeSeedanceDuration}
            onChangeGenerateAudio={onChangeGenerateAudio}
            audioPurpose={audioPurpose}
            audioSpeechSettings={data.audioSpeechSettings}
            onChangeAudioSpeechSettings={onChangeAudioSpeechSettings}
            onRemoveAudioReference={onRemoveAudioReference}
            audioVoice={data.audioVoice}
            audioFormat={data.audioFormat}
            audioSpeed={data.audioSpeed}
            musicTitle={data.musicTitle ?? ''}
            musicLyrics={data.musicLyrics ?? ''}
            musicBpm={data.musicBpm}
            musicDuration={data.musicDuration ?? 60}
            autoGenerateLyrics={data.autoGenerateLyrics ?? false}
            onChangeAudioVoice={onChangeAudioVoice}
            onChangeAudioFormat={onChangeAudioFormat}
            onChangeAudioSpeed={onChangeAudioSpeed}
            onChangeMusicTitle={onChangeMusicTitle}
            onChangeMusicLyrics={onChangeMusicLyrics}
            onChangeMusicBpm={onChangeMusicBpm}
            onChangeMusicDuration={onChangeMusicDuration}
            onChangeAutoGenerateLyrics={onChangeAutoGenerateLyrics}
            workflows={isCinema ? undefined : workflows}
            selectedStyle={data.style as string | undefined}
            onStyleChange={onStyleChange}
          />
        </div>
        {polishOpen && (
          <Suspense fallback={<aside className="prompt-polish-panel" role="status">{t('正在打开润色…')}</aside>}>
            <PromptPolishPanel key={`${currentProjectId}:${activeNodeId}`} nodeId={activeNodeId} onClose={closePolish}
              preferences={polishPreferences} onRemember={rememberPolish} />
          </Suspense>
        )}
      </div>
      <ModalOverlay
        isOpen={billingOpen}
        onClose={() => setBillingOpen(false)}
        ariaLabel={t('火山方舟用量记录')}
        className="h-[min(860px,calc(100dvh-24px))] w-[min(1120px,calc(100vw-24px))]"
        zIndex={270}
        closeOnBackdrop={false}
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-canvas-border px-5 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <Icon icon="lucide:receipt-text" width="19" className="shrink-0 text-canvas-text-secondary" />
            <h2 className="truncate text-base font-semibold text-canvas-text">{t('火山方舟用量记录')}</h2>
          </div>
          <PopupCloseButton
            ariaLabel={t('关闭用量记录')}
            title={t('关闭')}
            onClick={() => setBillingOpen(false)}
          />
        </div>
        {billingOpen && <Suspense fallback={<div className="p-5 text-sm text-canvas-text-secondary">{t('正在加载用量记录…')}</div>}><VolcengineBillingSettings /></Suspense>}
      </ModalOverlay>
    </div>,
    document.body,
  );
}

export default memo(AINodeDialog);
