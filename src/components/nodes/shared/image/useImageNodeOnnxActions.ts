/** 图片节点的本地超分与主体识别，共用模型准备和结果写回流程。 */
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { convertFileSrc } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type { BaseNodeData } from '../../../../types';
import { generateId, useAppStore } from '../../../../store/useAppStore';
import { getCanvasNodeById } from '../../../../utils/canvasRenderProjection';
import { cancelCanvasDerivation, completeCanvasDerivation, isCanvasDerivationFresh,
  isCanvasDerivationTargetCurrent, registerCanvasDerivation } from '../../../../services/canvasDerivationGuard';
import { checkModelExists, imageUpscale, subjectMatting } from '../../../../services/onnxService';
import { buildNodeFileName, resolveProjectOutputPath } from '../../../../services/fileService';
import { useModelDownload } from '../../../../hooks/useModelDownload';
import { computeImageNodeDimensions } from './imageUtils';

const actions = {
  upscale: {
    model: 'realesrgan-x4.onnx', suffix: '高清', fallbackName: 'upscaled', loading: 'ONNX 超分处理中...',
    missingSource: '该图片没有本地文件，无法超分', missingProject: '请先在已保存项目中使用高清超分',
    missingOutput: '无法在项目目录中创建超分结果', downloaded: '模型下载完成，开始超分...', failure: 'ONNX 超分失败',
  },
  matting: {
    model: 'rmbg-1.4.onnx', suffix: '主体', fallbackName: 'subject', loading: 'AI 识别主体中...',
    missingSource: '该图片没有本地文件，无法识别主体', missingProject: '请先在已保存项目中使用主体识别',
    missingOutput: '无法在项目目录中创建主体识别结果', downloaded: '模型下载完成，开始识别主体...', failure: '主体识别失败',
  },
} as const;
type Action = keyof typeof actions;
const sourceFields = ['type', 'assetId', 'filePath', 'imageUrl', 'sourceUrl', 'thumbnailUrl', 'mediaVersion'] as const;
const canvasFields = ['nodes', 'currentProjectId', 'projects', 'projectExecutionContext', 'canvasRevision',
  'globalCanvasRevision', 'projectLoadStatus', 'switchingProjectName', 'isCreatingProject', 'isReturningToStartPage'] as const;

interface ImageNodeOnnxActionsOptions {
  id: string;
  data: BaseNodeData;
  nodeWidth: number;
  updateNodeDataTransient: (id: string, data: Partial<BaseNodeData>) => void;
}

type SourceStatus = Pick<BaseNodeData, 'status' | 'output' | 'error' | 'generationStartedAt'>;
interface RunningActions {
  active: Set<Action>;
  settled: SourceStatus;
  startedAt: number;
  taskState: BaseNodeData['mediaTaskState'];
  taskStage: BaseNodeData['mediaTaskStage'];
}

function ownsLoading(group: RunningActions, data: BaseNodeData) {
  return data.status === 'loading' && data.generationStartedAt === group.startedAt
    && data.mediaTaskState === group.taskState && data.mediaTaskStage === group.taskStage
    && [...group.active].some((other) => actions[other].loading === data.output);
}

function getErrorMessage(error: unknown, fallback: string): string {
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && 'message' in error) return String(error.message);
  return fallback;
}

function useImageAction(kind: Action, { id, data, nodeWidth, updateNodeDataTransient }: ImageNodeOnnxActionsOptions,
  runningActionsRef: RefObject<RunningActions | null>) {
  const action = actions[kind];
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState(0);
  const [prompt, setPrompt] = useState(false);
  const { download, cancel: cancelDownload, isDownloading, progress: downloadProgress } = useModelDownload();
  const pending = useRef<{ cancel: () => void; confirm?: () => Promise<void> } | null>(null);

  const cancel = useCallback(() => pending.current?.cancel(), []);
  const confirm = useCallback(() => pending.current?.confirm?.(), []);
  useEffect(() => cancel, [id, cancel]);

  const start = useCallback(async () => {
    if (pending.current) return;
    const store = useAppStore.getState();
    const source = getCanvasNodeById(store.nodes, id);
    const matchesSource = (current?: BaseNodeData) => current && sourceFields.every((key) => current[key] === data[key]);
    if (!source || !matchesSource(source.data)) return;
    const filePath = source.data.filePath;
    const label = `${source.data.label || '图像'} ${action.suffix}`;
    if (!filePath) { store.showToast(action.missingSource, 'error'); return; }
    if (!store.currentProjectId || store.currentProjectId === 'default') { store.showToast(action.missingProject, 'error'); return; }

    let unlisten: UnlistenFn | undefined;
    let activity: RunningActions | null = null;
    let lastFreshData = source.data;
    const guard = registerCanvasDerivation(store, id, { onCancel: () => {
      cancelDownload();
      close();
    } });
    if (!guard) return;
    const request = { cancel: () => cancelCanvasDerivation(guard), confirm: undefined as (() => Promise<void>) | undefined };
    pending.current = request;

    function currentSource() {
      const state = useAppStore.getState();
      if (!guard || !isCanvasDerivationFresh(guard, state)) return;
      const current = getCanvasNodeById(state.nodes, id);
      if (current && matchesSource(current.data)) {
        lastFreshData = current.data;
        return current;
      }
    }

    // 两个动作各自推理，节点上的 loading 归仍在运行的动作；最后一个结束才恢复原输出。
    function settle(patch?: Partial<SourceStatus>) {
      if (!activity) return;
      const group = activity;
      activity = null;
      const state = useAppStore.getState();
      const current = getCanvasNodeById(state.nodes, id)?.data;
      const ownsStatus = current && current.output === action.loading && ownsLoading(group, current);
      group.active.delete(kind);
      if (patch) Object.assign(group.settled, patch);
      if (group.active.size === 0 && runningActionsRef.current === group) runningActionsRef.current = null;
      // 返回启动页会先锁住画布再保存，仍可在原节点上清掉自己的 loading。
      const leavingSource = state.currentProjectId === guard?.projectId && current === lastFreshData
        && (state.isReturningToStartPage || state.switchingProjectName != null);
      if (!guard || !leavingSource && !isCanvasDerivationTargetCurrent(guard, state)) return;
      if (!ownsStatus) return;
      const remaining = !leavingSource && [...group.active].at(-1);
      if (remaining) updateNodeDataTransient(id, { output: actions[remaining].loading });
      else {
        updateNodeDataTransient(id, matchesSource(current) ? group.settled : { status: 'idle', output: undefined, generationStartedAt: undefined });
        return true;
      }
    }

    function close() {
      if (pending.current !== request) return;
      pending.current = null;
      unsubscribe();
      unlisten?.();
      unlisten = undefined;
      if (guard) completeCanvasDerivation(guard);
      settle();
      setPrompt(false);
      setProgress(0);
      setRunning(false);
    }

    const unsubscribe = useAppStore.subscribe((next, previous) => {
      if (canvasFields.some((field) => next[field] !== previous[field]) && !currentSource()) request.cancel();
    });

    async function run(needsDownload: boolean) {
      request.confirm = undefined;
      setPrompt(false);
      let failure = needsDownload ? '模型下载失败' : action.failure;
      let settledSource: BaseNodeData | undefined;
      try {
        if (needsDownload) {
          if (!await download([action.model]) || !currentSource()) return;
          store.showToast(action.downloaded, 'success');
          failure = action.failure;
        }
        const current = currentSource();
        if (!current || !guard || !filePath) return;
        setRunning(true);
        const { status, output, error, generationStartedAt, mediaTaskState, mediaTaskStage } = current.data;
        const existing = runningActionsRef.current && ownsLoading(runningActionsRef.current, current.data) ? runningActionsRef.current : null;
        // 其他生成任务已占用节点状态时，只更新本动作的进度。
        if (existing || status !== 'loading') {
          activity = existing ?? { active: new Set<Action>(), settled: { status, output, error, generationStartedAt },
            startedAt: Date.now(), taskState: mediaTaskState, taskStage: mediaTaskStage };
          runningActionsRef.current = activity;
          activity.active.add(kind);
          updateNodeDataTransient(id, { status: 'loading', output: action.loading, generationStartedAt: activity.startedAt });
        }
        const taskId = `${kind}-${id}-${guard.operationId}`;
        if (kind === 'upscale') {
          unlisten = await listen<{ taskId: string; percent: number }>('image-upscale-progress', ({ payload }) => {
            if (payload.taskId === taskId && pending.current === request) setProgress(payload.percent);
          });
          if (!currentSource()) return;
        }
        const extension = kind === 'upscale' ? filePath.split('.').pop() || 'png' : 'png';
        const outputPath = await resolveProjectOutputPath(guard.projectId, buildNodeFileName(label, extension, action.fallbackName));
        if (!currentSource()) return;
        if (!outputPath) throw new Error(action.missingOutput);
        let path: string, message: string;
        if (kind === 'upscale') {
          const result = await imageUpscale(filePath, outputPath, action.model, taskId);
          path = result.output_path;
          message = `超分完成 ${result.input_size} → ${result.output_size}`;
        } else {
          const result = await subjectMatting(filePath, outputPath, action.model, taskId);
          path = result.subject_path;
          message = `主体识别完成，已创建新节点 (${result.input_size})`;
        }
        if (!currentSource()) return;
        const imageUrl = convertFileSrc(path);
        const dimensions = await computeImageNodeDimensions(imageUrl);
        if (!currentSource()) return;
        const settled = settle({ status: 'success', error: undefined });
        const latest = currentSource();
        if (!latest) return;
        if (settled) settledSource = latest.data;
        store.addNode({ id: `node-${generateId()}`, type: 'ai-image',
          position: { x: latest.position.x + nodeWidth + 40, y: latest.position.y },
          data: { label, type: 'ai-image', role: 'source', imageUrl, filePath: path, status: 'success', ...dimensions },
        });
        store.showToast(message);
      } catch (error) {
        const current = currentSource();
        if (current) {
          const message = getErrorMessage(error, failure);
          if (current.data === settledSource) updateNodeDataTransient(id, { status: 'error', error: message });
          else settle({ status: 'error', error: message });
          store.showToast(message, 'error');
        }
      } finally {
        // 取消时 listen 也可能尚未返回，这里接住它迟到的解绑函数。
        unlisten?.();
        unlisten = undefined;
        close();
      }
    }

    try {
      const installed = await checkModelExists(action.model);
      if (!currentSource()) { close(); return; }
      if (installed) await run(false);
      else {
        request.confirm = () => run(true);
        setPrompt(true);
      }
    } catch (error) {
      if (currentSource()) store.showToast(getErrorMessage(error, action.failure), 'error');
      close();
    }
  }, [action, cancelDownload, data, download, id, kind, nodeWidth, runningActionsRef, updateNodeDataTransient]);

  return { running, progress, prompt, start, confirm, cancel, isDownloading, downloadProgress };
}

export function useImageNodeOnnxActions(options: ImageNodeOnnxActionsOptions) {
  const shared = useRef<RunningActions | null>(null);
  const upscale = useImageAction('upscale', options, shared);
  const matting = useImageAction('matting', options, shared);
  return {
    isUpscaling: upscale.running, upscaleProgress: upscale.progress, downloadPrompt: upscale.prompt,
    isDownloadingModel: upscale.isDownloading, modelDownloadProgress: upscale.downloadProgress,
    handleUpscale: upscale.start, handleDownloadConfirm: upscale.confirm, handleDownloadCancel: upscale.cancel,
    isMattingRunning: matting.running, mattingDownloadPrompt: matting.prompt,
    isDownloadingMattingModel: matting.isDownloading, mattingDownloadProgress: matting.downloadProgress,
    handleSubjectMatting: matting.start, handleMattingDownloadConfirm: matting.confirm, handleMattingDownloadCancel: matting.cancel,
  };
}
