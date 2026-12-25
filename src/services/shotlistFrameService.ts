/** 有界、可取消的补空镜操作；完成图片留在画布上，旧镜头不会被异步覆盖。 */
import type { Node } from '@xyflow/react';
import type { BaseNodeData } from '../types';
import type { ShotRow } from '../types/shotlist';
import { buildShotFramePrompt } from '../types/shotlist';
import { useAppStore } from '../store/useAppStore';
import { generateId } from '../store/store.utils';
import { findMediaModelOption } from './ai/modelCatalog';
import { executeGeneration } from './generationService';
import { nativeMediaOutputArtifactId } from './ai/nativeMedia/nativeMediaCollectionCanvas';
import { completeCanvasDerivation, isCanvasDerivationFresh, isCanvasDerivationTargetCurrent, registerCanvasDerivation } from './canvasDerivationGuard';
import { getShotlist, type ShotlistScope } from './shotlistService';
import { buildGenerationCameraPrompt, resolveCinematography } from '../utils/cinematography';
import { getNativeMediaNodeRecovery, getPendingTasksForProject, resumeMediaNodeTask, resumeNativeMediaFromNode } from './pollManager';

export const MAX_SHOTLIST_FRAME_BATCH = 12;
const activeBatches = new Set<string>();

function frameRequestFingerprint(data?: BaseNodeData): string {
  return JSON.stringify([data?.prompt, data?.model, data?.provider, data?.workflowId,
    data?.workflowInputs, data?.imageSize, data?.aspectRatio, data?.cameraSettings]);
}

/** 下游可能不能及时中止；停止本地等待后不再消费其迟到结果。 */
function waitForFrameOperation<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new DOMException('补图已取消', 'AbortError'));
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => { cleanup(); reject(new DOMException('补图已取消', 'AbortError')); };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      operation().then((value) => { cleanup(); resolve(value); }, (error: unknown) => { cleanup(); reject(error); });
    } catch (error) { cleanup(); reject(error); }
  });
}

export interface ShotFrameResult {
  rowId: string;
  nodeId?: string;
  status: 'success' | 'skipped' | 'error' | 'cancelled' | 'stale';
}

export interface ShotFrameBatchInput extends ShotlistScope {
  nodeId: string;
  rowIds: string[];
  modelRef: string;
  /** 仅 UI 单镜编辑器提供的提示词覆盖。 */
  prompts?: Record<string, string>;
  /** 保留单镜「换画面」入口；批量与 Agent 补空镜不启用。 */
  replaceExisting?: boolean;
  signal?: AbortSignal;
  onProgress?: (completed: number, total: number, rowId?: string) => void;
}

export async function generateShotlistFrames(input: ShotFrameBatchInput): Promise<ShotFrameResult[]> {
  const { state, node: sheet, rows } = getShotlist(input, input.nodeId);
  if (!input.rowIds.length || input.rowIds.length > MAX_SHOTLIST_FRAME_BATCH
    || new Set(input.rowIds).size !== input.rowIds.length) throw new Error(`每次请选择 1 到 ${MAX_SHOTLIST_FRAME_BATCH} 个不同镜头`);
  const key = JSON.stringify([input.projectId, input.nodeId]);
  if (activeBatches.has(key)) throw new Error('这张分镜表正在补图，请等待完成或取消');
  if (input.signal?.aborted) return input.rowIds.map((rowId) => ({ rowId, status: 'cancelled' }));
  const model = findMediaModelOption(input.modelRef, state.config.generalModels ?? [], state.config, state.workflows);
  if (!model || model.mediaKind !== 'image') throw new Error('请选择已配置的图片模型');
  const selected = input.rowIds.map((rowId) => {
    const row = rows.find((item) => item.id === rowId);
    if (!row) throw new Error('镜头已删除，请重新选择');
    return row;
  });
  const results: ShotFrameResult[] = [];
  const settings = state.projects.find((project) => project.id === input.projectId)?.settings;
  const photographyFingerprint = JSON.stringify(sheet.data.shotlistCinematography);
  const pending = state.projectExecutionContext?.modelGeneration === 1
    ? [] : getPendingTasksForProject(input.projectId).filter((item) => !item.terminalFailure);
  const connected = new Set(state.edges.filter((edge) => edge.target === sheet.id).map((edge) => edge.source));
  const targets = selected.flatMap((row) => {
    const basePrompt = (input.prompts?.[row.id] ?? buildShotFramePrompt({ ...row, cinematography: undefined })).trim();
    if ((row.frame && !input.replaceExisting) || !basePrompt) {
      results.push({ rowId: row.id, status: 'skipped' });
      return [];
    }
    const photography = buildGenerationCameraPrompt(undefined, resolveCinematography(sheet.data.shotlistCinematography, row.cinematography));
    const prompt = photography ? `${basePrompt}\n摄影设定：${photography}` : basePrompt;
    const rowIndex = rows.findIndex((item) => item.id === row.id);
    const label = `${sheet.data.label || '分镜表'} 镜${row.shotNo}`;
    // 即使失败后用户修改了提示词，也不能绕过同一镜头尚未确认的提交。
    const previous = state.nodes.filter((item) => {
      if (item.type !== 'ai-image' || item.id === row.frame?.nodeId) return false;
      const marker = item.data.shotlistFrameTarget;
      return marker ? marker.sheetId === sheet.id && marker.rowId === row.id
        : connected.has(item.id) && item.data.label === label && item.data.prompt === prompt;
    }).map((item) => ({
      image: item, receipt: pending.find((task) => task.nodeId === item.id),
      native: getNativeMediaNodeRecovery(item.id, state),
    }));
    const outstanding = previous.filter((item) => item.receipt || item.native || item.image.data.mediaTaskState);
    const prior = outstanding[0] ?? previous.find((item) => item.image.data.shotlistFrameTarget
      && item.image.data.imageUrl && item.image.data.prompt === prompt && item.image.data.model === model.value);
    if (prior && (outstanding.length > 1 || !connected.has(prior.image.id) || prior.image.data.prompt !== prompt
      || prior.image.data.model !== model.value || prior.image.data.provider !== model.provider
      || prior.image.data.workflowId !== model.workflowId || prior.image.data.status === 'loading'
      || prior.image.data.mediaTaskState === 'submit_unknown' || prior.receipt?.mediaSubmissionUncertain
      || prior.receipt && (!prior.receipt.submitted || !prior.receipt.taskId || prior.receipt.mediaRecoveryState === 'submit_unknown'))) {
      results.push({ rowId: row.id, nodeId: prior.image.id, status: 'error' });
      return [];
    }
    const image: Node<BaseNodeData> = prior?.image ?? {
      id: `node-${generateId()}`, type: 'ai-image', parentId: sheet.parentId,
      position: { x: sheet.position.x - 360, y: sheet.position.y + rowIndex * 210 },
      data: {
        type: 'ai-image', label, role: 'generator', batchCount: 1,
        shotlistFrameTarget: { sheetId: sheet.id, rowId: row.id },
        ...(!settings?.generation?.imageSize ? { imageSize: '2K' } : {}),
        ...(!settings?.generation?.imageAspectRatio ? { aspectRatio: '16:9' } : {}),
        status: 'idle', prompt, model: model.value, provider: model.provider,
        ...(model.workflowId ? { workflowId: model.workflowId } : {}),
        nodeWidth: 280, nodeHeight: 180,
      },
    };
    return [{ row, image, prior, fingerprint: JSON.stringify(row) }];
  });
  if (!targets.length) return results;

  activeBatches.add(key);
  const controller = new AbortController();
  const cancel = () => {
    controller.abort();
    // 项目离开前同步结束本批占位状态，避免保存下一次打开仍显示生成中。
    const current = useAppStore.getState();
    if (current.currentProjectId !== input.projectId) return;
    for (const { image } of targets) {
      const node = current.nodes.find((item) => item.id === image.id);
      if (node?.data.status === 'loading') current.updateNodeDataTransient(image.id, { status: 'idle' });
    }
  };
  input.signal?.addEventListener('abort', cancel, { once: true });
  let guard: ReturnType<typeof registerCanvasDerivation> = null;
  try {
    const created = targets.filter(({ prior }) => !prior);
    if (created.length) {
      state.addNodesWithEdges(created.map((target) => target.image), created.map(({ image }) => ({
        id: generateId(), source: image.id, target: sheet.id, sourceHandle: 'right', targetHandle: 'left',
      })));
      state.incrementRevision();
    } else state.commitToHistory();
    const requestSnapshots = new Map(targets.map(({ image }) => [image.id,
      frameRequestFingerprint(useAppStore.getState().nodes.find((node) => node.id === image.id)?.data)]));
    guard = registerCanvasDerivation(useAppStore.getState(), sheet.id, { onCancel: cancel });
    if (!guard) throw new Error('分镜上下文已失效');
    const fresh = () => {
      const current = useAppStore.getState();
      return !!guard && isCanvasDerivationFresh(guard, current)
        && JSON.stringify(current.nodes.find((node) => node.id === sheet.id)?.data.shotlistCinematography) === photographyFingerprint;
    };
    for (const target of targets) {
      const { row, image, fingerprint, prior } = target;
      if (controller.signal.aborted || !fresh()) {
        results.push({ rowId: row.id, nodeId: image.id, status: controller.signal.aborted ? 'cancelled' : 'stale' });
        continue;
      }
      const current = useAppStore.getState();
      const latestRow = current.nodes.find((item) => item.id === sheet.id)?.data.shotlistRows?.find((item) => item.id === row.id);
      const imageData = current.nodes.find((item) => item.id === image.id)?.data;
      const requestFingerprint = requestSnapshots.get(image.id);
      if (!imageData || frameRequestFingerprint(imageData) !== requestFingerprint || JSON.stringify(latestRow) !== fingerprint) {
        results.push({ rowId: row.id, nodeId: image.id, status: 'stale' });
        continue;
      }
      const imageUnchanged = () => {
        const data = useAppStore.getState().nodes.find((item) => item.id === image.id)?.data;
        return !!data && frameRequestFingerprint(data) === requestFingerprint;
      };
      input.onProgress?.(results.length, selected.length, row.id);
      const signal = controller.signal;
      const assertFresh = () => {
        signal.throwIfAborted();
        if (!fresh() || !imageUnchanged()) throw new Error('分镜补图输入已变化');
      };
      const acceptNativeCommit = (operationId: string, revision: number) => {
        const latest = useAppStore.getState();
        const data = latest.nodes.find((item) => item.id === image.id)?.data;
        if (signal.aborted || !guard || !isCanvasDerivationTargetCurrent(guard, latest)
          || revision !== guard.baseRevision + 1 || revision !== latest.getCurrentRevision()
          || data?.artifactId !== nativeMediaOutputArtifactId(operationId, 0) || data.status !== 'success') return;
        completeCanvasDerivation(guard);
        guard = registerCanvasDerivation(latest, sheet.id, { onCancel: cancel });
      };
      try {
        assertFresh();
        await waitForFrameOperation(async () => {
          if (prior?.receipt) await resumeMediaNodeTask(image.id, signal, prior.receipt);
          else if (prior?.native) {
            await resumeNativeMediaFromNode(image.id, prior.native, undefined, undefined, signal);
            acceptNativeCommit(prior.native, useAppStore.getState().getCurrentRevision());
          } else if (!prior) {
            const result = await executeGeneration(image.id, undefined, undefined, undefined, { signal, assertFresh },
              { history: 'transient', silent: true, onNativeResultCommitted: acceptNativeCommit });
            if (!result.success) throw new Error(result.message || '补图未完成');
          }
        }, signal);
        assertFresh();
        const latest = useAppStore.getState();
        const completed = latest.nodes.find((item) => item.id === image.id)?.data;
        if (!completed?.imageUrl || completed.status !== 'success' || completed.mediaTaskState) throw new Error('补图仍待交付');
        const latestRows = latest.nodes.find((item) => item.id === sheet.id)?.data.shotlistRows ?? [];
        const canBind = JSON.stringify(latestRows.find((item) => item.id === row.id)) === fingerprint
          && latest.edges.some((edge) => edge.source === image.id && edge.target === sheet.id);
        if (canBind) {
          const frame: NonNullable<ShotRow['frame']> = {
            nodeId: image.id, kind: 'image', url: completed.imageUrl, filePath: completed.filePath,
          };
          latest.updateNodeDataTransient(sheet.id, {
            shotlistRows: latestRows.map((item) => item.id === row.id ? { ...item, frame } : item),
          });
          latest.updateNodeDataTransient(image.id, { shotlistFrameTarget: undefined });
        }
        results.push({ rowId: row.id, nodeId: image.id, status: canBind ? 'success' : 'stale' });
      } catch {
        results.push({ rowId: row.id, nodeId: image.id, status: signal.aborted ? 'cancelled'
          : !fresh() || !imageUnchanged() ? 'stale' : 'error' });
      } finally {
        // 参数编辑不启动新生成（各入口拒绝 loading 节点）；本批占位节点仍需结束旧请求状态。
        if (useAppStore.getState().currentProjectId === input.projectId
          && useAppStore.getState().nodes.find((item) => item.id === image.id)?.data.status === 'loading') {
          useAppStore.getState().updateNodeDataTransient(image.id, { status: 'idle' });
        }
        input.onProgress?.(results.length, selected.length);
      }
    }
    if (fresh()) useAppStore.getState().incrementRevision();
    return results;
  } finally {
    if (guard) completeCanvasDerivation(guard);
    input.signal?.removeEventListener('abort', cancel);
    activeBatches.delete(key);
  }
}
