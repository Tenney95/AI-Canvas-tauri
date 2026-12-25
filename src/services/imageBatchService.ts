/**
 * 图片节点批量生成生命周期：先在源节点右侧创建加载节点，再把批量结果逐一回填。
 */
import type { Node } from '@xyflow/react';
import type { BaseNodeData } from '../types';
import type { BatchImageResult, ImageGenerationResult, ImageOutputParameters, MediaTaskReceipt } from '../types/aiTypes';
import { pickImageOutputParameters } from './ai/imageOutputParameters';
import type { MediaGenerationResult } from '../types/media';
import { MAX_IMAGE_BATCH_COUNT, MAX_IMAGE_LAYER_COUNT } from '../types/aiTypes';
import { generateId } from '../store/store.utils';
import { useAppStore } from '../store/useAppStore';
import type { PersistedProjectMedia } from './fileService';
import { mediaOutputStamp, sameMediaReceipt } from './ai/mediaTaskReceipt';
import { persistMediaResult } from './ai/mediaResultPersistence';
import { savedWorkflowMedia } from './workflowExecutionService';
import { runBatchTasks } from './ai/batchUtils';
import { getPerformanceModeBudget } from './performanceModeRuntime';
import { completeComfyNodeTask, completeMediaNodeTask, getPendingTasksForProject, isMediaTargetAvailable,
  pauseMediaTask, updatePendingTask } from './pollManager';
import { getNodeHistoryEntries } from './indexedDbService';
import { BATCH_NODE_GAP, BATCH_COLUMNS_RIGHT_OF_SOURCE } from './imageBatchLayout';

interface ApplyImageBatchParams extends ImageOutputParameters {
  model?: string;
  provider?: string;
  silent?: boolean;
  isCurrent?: () => boolean;
  signal?: AbortSignal;
  /** 对话消息持久化后再确认同一个远端作业。 */
  deferTaskCompletion?: boolean;
  /** 宿主批次已提交历史时，内部候选节点只做 transient 写入。 */
  commitHistory?: boolean;
  /** 已落盘的对话产物，不再次下载；failed 项保持待交付。 */
  artifacts?: readonly MediaGenerationResult[];
  nodeId: string;
  /** 提交请求前创建的目标节点；恢复旧任务时可缺省，由 batchGroupId 自动找回。 */
  targetNodeIds?: string[];
  batch: BatchImageResult;
  projectId: string | null | undefined;
  prompt: string;
  imageSize: string;
  imageQuality?: string;
  imageBackground?: string;
  aspectRatio: string;
}

interface PrepareImageBatchParams {
  commitHistory?: boolean;
  nodeId: string;
  count: number;
  projectId: string | null | undefined;
  /** 恢复时按输出序号保留已有槽位；空字符串表示需要补建的槽位。 */
  existingNodeIds?: string[];
  /** 固定多候选作业不能沿用外层串行批次的作业分组。 */
  batchGroupId?: string;
  /** 串行作业预留每次返回的候选槽位宽度，内层候选仍使用紧凑布局。 */
  slotStride?: number;
  sequential?: boolean;
}

export interface PreparedImageBatchNodes {
  nodeIds: string[];
  batchGroupId: string;
}

interface SavedBatchItem {
  index: number;
  result: ImageGenerationResult;
  persisted: PersistedProjectMedia;
}

const MISSING_BATCH_RESULT_ERROR = '批量生成未返回结果';

/** 每个远端作业的第 index 个产物，首次交付与续存使用相同身份。 */
export function imageBatchArtifactId(receipt: MediaTaskReceipt, index: number): string {
  // 重新生成会把旧任务重挂到恢复节点；attemptId 不变，nodeId 会变化。
  return `image-output:${[receipt.projectId, receipt.attemptId ? `attempt:${receipt.attemptId}` : `node:${receipt.nodeId}`,
    receipt.taskId, String(index)]
    .map(encodeURIComponent).join(':')}`;
}

function emptyImageOutput(): Partial<BaseNodeData> {
  return {
    imageUrl: undefined,
    sourceUrl: undefined,
    filePath: undefined,
    assetId: undefined,
    relativePath: undefined,
    artifactId: undefined,
    fileName: undefined,
    mattingMask: undefined,
    annotation: undefined,
    thumbnailUrl: undefined,
    output: undefined,
    imageWidth: undefined,
    imageHeight: undefined,
    imageLayer: undefined,
  };
}

/**
 * 数量包含源节点：选择 4 时保留源节点，并在其右侧立即创建 3 个加载节点。
 */
export function prepareImageBatchNodes(params: PrepareImageBatchParams): PreparedImageBatchNodes {
  return prepareOutputNodes(params, MAX_IMAGE_BATCH_COUNT);
}

function prepareOutputNodes({
  commitHistory = true,
  nodeId,
  count,
  projectId,
  existingNodeIds,
  batchGroupId: requestedGroupId,
  slotStride = 1,
  sequential = false,
}: PrepareImageBatchParams, limit: number): PreparedImageBatchNodes {
  const store = useAppStore.getState();
  const sourceNode = store.nodes.find((node) => node.id === nodeId) as Node<BaseNodeData> | undefined;
  if (!sourceNode) throw new Error('生成节点不存在');
  if (store.currentProjectId !== projectId) throw new Error('任务已被取消');

  const requestedCount = Math.min(limit, Math.max(1, Math.floor(count)));
  const batchGroupId = requestedGroupId || (existingNodeIds && sourceNode.data.batchGroupId) || `image-batch-${generateId()}`;
  const outerBatch = sequential ? { sequentialImageBatchId: batchGroupId } : {};
  const liveIds = new Set(store.nodes.map((node) => node.id));
  const nodeIds = Array.from({ length: requestedCount }, (_, index) => index === 0 ? nodeId
    : existingNodeIds?.[index] && liveIds.has(existingNodeIds[index]) ? existingNodeIds[index] : '');
  const nodeWidth = (sourceNode.data.nodeWidth as number) || 280;
  const nodeHeight = (sourceNode.data.nodeHeight as number) || 280;
  const additionalNodes = nodeIds.flatMap((existingId, outputIndex) => {
    if (existingId) return [];
    const index = outputIndex - 1;
    const column = index % BATCH_COLUMNS_RIGHT_OF_SOURCE;
    const row = Math.floor(index / BATCH_COLUMNS_RIGHT_OF_SOURCE);
    const id = `node-${generateId()}`;
    nodeIds[outputIndex] = id;
    return [{
      id,
      type: 'ai-image',
      position: {
        x: sourceNode.position.x + (column + 1) * (nodeWidth + BATCH_NODE_GAP) * slotStride,
        y: sourceNode.position.y + row * (nodeHeight + BATCH_NODE_GAP),
      },
      data: {
        ...sourceNode.data,
        ...emptyImageOutput(),
        label: `${sourceNode.data.label} ${index + 2}`,
        type: 'ai-image',
        batchCount: 1,
        batchGroupId,
        ...outerBatch,
        status: 'loading',
        error: undefined,
      },
    } as Node<BaseNodeData>];
  });

  if (commitHistory) store.commitToHistory();
  store.updateNodeDataTransient(nodeId, {
    batchGroupId,
    ...outerBatch,
    ...(!existingNodeIds ? { status: 'loading' } : {}),
    error: undefined,
  });
  if (existingNodeIds) nodeIds.slice(1).filter((id) => liveIds.has(id)).forEach((id) => {
    store.updateNodeDataTransient(id, { batchGroupId });
  });
  store.addNodesTransient(additionalNodes);

  return {
    nodeIds,
    batchGroupId,
  };
}

/** 把同一次批量请求仍在等待的节点统一收敛为失败状态。 */
export function failImageBatchNodes(
  nodeIds: string[],
  error: string,
  projectId: string | null | undefined,
): void {
  const store = useAppStore.getState();
  if (store.currentProjectId !== projectId) return;
  const liveNodes = new Map(store.nodes.map((node) => [node.id, node]));
  nodeIds.forEach((nodeId) => {
    if (liveNodes.get(nodeId)?.data.status === 'loading') {
      store.updateNodeDataTransient(nodeId, { status: 'error', error });
    }
  });
}

function resolveBatchTargetNodeIds(
  sourceNode: Node<BaseNodeData>,
  requestedCount: number,
  explicitNodeIds?: string[],
): string[] {
  if (explicitNodeIds?.length) return explicitNodeIds.slice(0, requestedCount);

  const groupId = sourceNode.data.batchGroupId;
  if (groupId) {
    const state = useAppStore.getState();
    const groupedNodeIds = [
      sourceNode.id,
      ...state.nodes
        .filter((node) => node.id !== sourceNode.id && node.data.batchGroupId === groupId)
        .map((node) => node.id),
    ];
    return groupedNodeIds.slice(0, requestedCount);
  }

  return [];
}

/** Save and materialize a batch while keeping node placement and history consistent. */
export async function applyImageBatchResults({
  model,
  provider,
  silent = false,
  nodeId,
  targetNodeIds,
  batch,
  projectId,
  prompt,
  imageSize,
  imageQuality,
  imageBackground,
  imageOutputFormat,
  imageFrameCount,
  imageFrameDurationMs,
  imageTransparent,
  aspectRatio,
  isCurrent,
  signal,
  deferTaskCompletion = false,
  commitHistory = true,
  artifacts,
}: ApplyImageBatchParams): Promise<boolean> {
  signal?.throwIfAborted();
  if (isCurrent && !isCurrent()) throw new Error('画布已变化，批量产物已保留');
  if (batch.results.length === 0) throw new Error('批量图片生成未返回可用结果');

  const initialStore = useAppStore.getState();
  if (initialStore.currentProjectId !== projectId) throw new Error('任务已被取消');
  const sourceNode = initialStore.nodes.find((node) => node.id === nodeId) as Node<BaseNodeData> | undefined;
  if (!sourceNode) throw new Error('生成节点不存在');
  const sourceData = sourceNode.data;
  const outputCount = Math.max(batch.expectedOutputCount ?? batch.requestedCount, batch.results.length);
  const resultSlots = batch.outputIndexes ?? batch.results.map((_, index) => index);
  if (resultSlots.length !== batch.results.length || resultSlots.some((slot, i) =>
    !Number.isInteger(slot) || slot < 0 || slot >= outputCount || (i > 0 && slot <= resultSlots[i - 1]))) {
    throw new Error('批量图片与原任务位置不匹配，未覆盖画布');
  }
  const bySlot = new Map(resultSlots.map((slot, i) => [slot, { result: batch.results[i], artifact: artifacts?.[i] }]));
  const fixedCandidates = Boolean(batch.expectedOutputCount);
  const batchReceipt = batch.taskReceipt ?? batch.results.find((result) => result.taskReceipt)?.taskReceipt;
  const fixedReceipt = fixedCandidates ? batchReceipt : undefined;
  const tasks = projectId && batchReceipt ? getPendingTasksForProject(projectId) : [];
  const pending = tasks.find((task) => sameMediaReceipt(batchReceipt, task));
  if (pending && pending.nodeId === nodeId && !isMediaTargetAvailable(pending, sourceData)) {
    throw new Error('原节点已被其他结果占用，批量产物已保留');
  }
  const ownsBatch = pending && pending.nodeId === nodeId
    && batch.results.every((item) => !item.taskReceipt || sameMediaReceipt(item.taskReceipt, pending));
  const artifactIds = Array.from({ length: outputCount }, (_, index) => {
    const item = bySlot.get(index);
    const receipt = item?.result.taskReceipt ?? batch.taskReceipt ?? fixedReceipt;
    return item?.artifact?.id ?? (receipt ? imageBatchArtifactId(receipt, index) : undefined);
  });
  const outputGroupId = batch.layeredImageOutput ? `image-layers:${artifactIds[0] ?? generateId()}`
    : fixedCandidates ? `image-candidates:${artifactIds[0] ?? nodeId}` : undefined;
  const slots = ownsBatch ? pending.imageBatchSlots : undefined;
  const previousTargetIds = slots?.map((slot) => slot.nodeId) ?? (fixedCandidates
    ? targetNodeIds ?? [] : resolveBatchTargetNodeIds(sourceNode, outputCount, targetNodeIds));
  let resolvedTargetNodeIds = Array.from({ length: outputCount }, (_, index) => {
    if (!index) return nodeId;
    const matching = artifactIds[index] && !slots ? initialStore.nodes.find((node) =>
      node.id !== nodeId && node.data.artifactId === artifactIds[index]) : undefined;
    const candidate = matching || initialStore.nodes.find((node) => node.id === previousTargetIds[index]);
    if (!candidate || candidate.id === nodeId || candidate.data.type !== 'ai-image'
      || tasks.some((task) => task.nodeId === candidate.id && !sameMediaReceipt(task, pending))) return '';
    if (slots && (candidate.data.batchGroupId !== sourceData.batchGroupId
      || mediaOutputStamp(candidate.data) !== slots[index]?.stamp)) return '';
    if (mediaOutputStamp(candidate.data) !== 'empty' && (!artifactIds[index] || candidate.data.artifactId !== artifactIds[index])) return '';
    return candidate.id;
  });
  resolvedTargetNodeIds = resolvedTargetNodeIds.map((id, index, ids) => id && ids.indexOf(id) !== index ? '' : id);
  if (resolvedTargetNodeIds.some((id) => !id)) {
    const limit = batch.layeredImageOutput ? MAX_IMAGE_LAYER_COUNT : MAX_IMAGE_BATCH_COUNT;
    resolvedTargetNodeIds = prepareOutputNodes({ nodeId, count: outputCount, projectId,
      commitHistory, existingNodeIds: resolvedTargetNodeIds, ...(outputGroupId ? { batchGroupId: outputGroupId } : {}) }, limit).nodeIds;
  }
  const reusable = new Map<number, PersistedProjectMedia>();
  const beforeSaving = useAppStore.getState();
  if (outputGroupId) resolvedTargetNodeIds.forEach((id) => {
    beforeSaving.updateNodeDataTransient(id, { batchGroupId: outputGroupId });
  });
  artifactIds.forEach((artifactId, index) => {
    if (!artifactId) return;
    const node = beforeSaving.nodes.find((item) => item.id === resolvedTargetNodeIds[index]);
    const matches = node?.data.artifactId === artifactId;
    if (matches && node?.data.imageUrl) {
      reusable.set(index, { mediaUrl: node.data.imageUrl, sourceUrl: node.data.sourceUrl || node.data.imageUrl,
        filePath: node.data.filePath, width: node.data.imageWidth, height: node.data.imageHeight });
    }
    // 已存在的旧图在新图落盘前保留。空占位可先绑定产物身份，便于重开时定位。
    if (node && mediaOutputStamp(node.data) === 'empty') beforeSaving.updateNodeDataTransient(node.id, { artifactId });
  });
  if (batch.results.some((result) => result.taskReceipt)) initialStore.updateNodeDataTransient(nodeId, { mediaTaskStage: 'saving' });

  // 只有仍属于本次交付的槽位才可回写。下载期间用户可以删除、换图或另开作业。
  const prepared = useAppStore.getState();
  const initialSlots = resolvedTargetNodeIds.map((id) => {
    const data = prepared.nodes.find((node) => node.id === id)?.data;
    return data && { stamp: mediaOutputStamp(data), groupId: data.batchGroupId };
  });
  const writeSlots = (delivered?: ReadonlySet<number>) => {
    if (!pending || !ownsBatch) return;
    const state = useAppStore.getState();
    const imageBatchSlots = resolvedTargetNodeIds.map((id, index) => ({
      nodeId: id,
      stamp: delivered?.has(index)
        ? mediaOutputStamp(state.nodes.find((node) => node.id === id)?.data ?? {})
        : initialSlots[index]?.stamp ?? 'empty',
    }));
    if (!updatePendingTask(pending.nodeId, { imageBatchSlots }, pending.taskId, pending.attemptId, pending.projectId)) {
      throw new Error('批量任务身份已变化，未覆盖当前内容');
    }
  };
  writeSlots();
  let firstSaveError: unknown;
  // 与画布准备图片共用并发预算，降低多张生成图同时下载、落盘时的峰值。模型提交不受影响。
  const saveConcurrency = getPerformanceModeBudget().display.maxPreparing;
  const savedBatch = await runBatchTasks(batch.results.length, saveConcurrency, async (resultIndex): Promise<SavedBatchItem> => {
    signal?.throwIfAborted();
    const index = resultSlots[resultIndex];
    const result = batch.results[resultIndex];
    try {
      const artifact = artifacts?.[resultIndex];
      if (artifact?.persistence === 'failed') throw new Error(artifact.persistError || '图片已生成，但尚未保存到项目');
      const persisted = reusable.get(index) ?? (artifact ? { mediaUrl: artifact.url, sourceUrl: artifact.sourceUrl,
        filePath: artifact.filePath, width: artifact.width, height: artifact.height } : undefined)
        ?? savedWorkflowMedia(result) ?? await persistMediaResult(result, {
          projectId, nodeType: 'ai-image', label: `${sourceData.label}-${index + 1}`,
          transfer: signal ? { signal } : undefined,
        });
      signal?.throwIfAborted();
      return { index, result, persisted };
    } catch (error) {
      firstSaveError ??= error;
      throw error;
    }
  });

  signal?.throwIfAborted();
  const store = useAppStore.getState();
  if (isCurrent && !isCurrent()) throw new Error('画布已变化，批量产物已保留');
  const liveSource = store.nodes.find((node) => node.id === nodeId) as Node<BaseNodeData> | undefined;
  if (!liveSource || store.currentProjectId !== projectId) throw new Error('任务已被取消');

  const items = savedBatch.results;
  const liveNodeIds = new Set(resolvedTargetNodeIds.filter((id, index) => {
    const data = store.nodes.find((node) => node.id === id)?.data;
    const slot = initialSlots[index];
    return data && slot && data.batchGroupId === slot.groupId && mediaOutputStamp(data) === slot.stamp;
  }));
  const deliveredIndexes = new Set<number>();
  items.forEach((item) => {
    const targetNodeId = resolvedTargetNodeIds[item.index];
    if (!targetNodeId || !liveNodeIds.has(targetNodeId)) return;
    store.updateNodeDataTransient(targetNodeId, {
      imageUrl: item.persisted.mediaUrl,
      sourceUrl: item.persisted.sourceUrl,
      filePath: item.persisted.filePath,
      assetId: undefined,
      relativePath: undefined,
      artifactId: artifactIds[item.index],
      fileName: undefined,
      mattingMask: undefined,
      annotation: undefined,
      thumbnailUrl: item.persisted.mediaUrl,
      output: item.persisted.sourceUrl,
      status: 'success',
      error: undefined,
      ...(batch.layeredImageOutput && item.index > 0 ? { label: `${sourceData.label} · 图层 ${item.index + 1}` } : {}),
      imageLayer: batch.layeredImageOutput ? { index: item.index, count: outputCount } : undefined,
      imageWidth: item.persisted.width ?? item.result.width,
      imageHeight: item.persisted.height ?? item.result.height,
    });
    store.syncDramaAssetImageFromNode?.(targetNodeId, item.persisted.mediaUrl);
    deliveredIndexes.add(item.index);
  });

  writeSlots(deliveredIndexes);
  resolvedTargetNodeIds.forEach((targetNodeId, index) => {
    if (!deliveredIndexes.has(index) && liveNodeIds.has(targetNodeId)) {
      store.updateNodeDataTransient(targetNodeId, {
        status: 'error',
        error: bySlot.has(index) ? '图片已生成，但未能保存到项目；请继续保存原结果'
          : batch.allTasksSettled ? '上游任务已结束，该图片生成失败或未返回结果' : MISSING_BATCH_RESULT_ERROR,
        ...(batch.allTasksSettled && !bySlot.has(index) ? { mediaTaskState: undefined, mediaTaskStage: undefined } : {}),
      });
    }
  });

  const deliveredStamps = new Map(Array.from(deliveredIndexes, (index) => {
    const target = useAppStore.getState().nodes.find((node) => node.id === resolvedTargetNodeIds[index]);
    return [index, target && mediaOutputStamp(target.data)] as const;
  }));
  const histories = await Promise.allSettled(items.map((item) => {
    const index = item.index;
    const targetNodeId = resolvedTargetNodeIds[index];
    if (!targetNodeId || !liveNodeIds.has(targetNodeId)) return Promise.resolve();
    const artifactId = artifactIds[index];
    return (async () => {
      if (artifactId && projectId) {
        const previous = await getNodeHistoryEntries(projectId, targetNodeId);
        if (previous.some((entry) => entry.status === 'success' && entry.params?.imageOutputId === artifactId)) return;
      }
      signal?.throwIfAborted();
      const current = useAppStore.getState();
      if (current.currentProjectId !== projectId || (isCurrent && !isCurrent())
        || !current.nodes.some((node) => node.id === targetNodeId && (!artifactId || node.data.artifactId === artifactId))) {
        throw new Error('画布已变化，批量产物已保留');
      }
      const entry = {
        nodeId: targetNodeId,
        nodeLabel: index === 0 ? sourceData.label : `${sourceData.label} ${index + 1}`,
        timestamp: Date.now(),
        prompt,
        output: item.persisted.sourceUrl,
        nodeType: 'ai-image' as const,
        model: model ?? sourceData.model ?? '',
        provider: provider ?? sourceData.provider ?? '',
        status: 'success' as const,
        mediaUrl: item.persisted.mediaUrl,
        filePath: item.persisted.filePath,
        params: { imageSize, imageQuality, imageBackground,
          ...pickImageOutputParameters({ imageOutputFormat, imageFrameCount, imageFrameDurationMs, imageTransparent }),
          aspectRatio, batchCount: outputCount, batchIndex: index + 1,
          ...(artifactId ? { imageOutputId: artifactId } : {}) },
      };
      if (artifactId) await store.recordOutputHistory(targetNodeId, entry, true);
      else await store.recordOutputHistory(targetNodeId, entry);
    })();
  }));

  signal?.throwIfAborted();
  const failedHistory = histories.find((result) => result.status === 'rejected');
  if (failedHistory) throw failedHistory.reason;
  const final = useAppStore.getState();
  const changed = Array.from(deliveredStamps).some(([index, stamp]) => {
    const node = final.nodes.find((item) => item.id === resolvedTargetNodeIds[index]);
    return !node || !stamp || node.data.batchGroupId !== initialSlots[index]?.groupId || mediaOutputStamp(node.data) !== stamp;
  });
  if (changed || final.currentProjectId !== projectId || (isCurrent && !isCurrent())) {
    throw new Error('画布已变化，批量产物已保留');
  }
  // 聚合任务的任一产物仍待保存或回填时，不能用一张成功图清掉整批远端身份。
  const remoteComplete = batch.allTasksSettled === true
    || (batch.failedCount === 0 && batch.results.length >= batch.requestedCount);
  const deliveryComplete = remoteComplete && savedBatch.failedCount === 0
    && deliveredIndexes.size === batch.results.length
    && (batch.expectedOutputCount === undefined || deliveredIndexes.size >= batch.expectedOutputCount);
  const receipts = new Map(batch.results.flatMap((result) => result.taskReceipt
    ? [[imageBatchArtifactId(result.taskReceipt, 0), result.taskReceipt] as const] : []));
  if (batch.taskReceipt) receipts.set(imageBatchArtifactId(batch.taskReceipt, 0), batch.taskReceipt);
  for (const receipt of receipts.values()) {
    if (deliveryComplete && !deferTaskCompletion) completeMediaNodeTask(receipt);
    else if (!deliveryComplete) pauseMediaTask(receipt, firstSaveError, 'delivery_pending');
  }
  if (deliveryComplete && !deferTaskCompletion) for (const result of batch.results) {
    if (result.comfyTaskId) completeComfyNodeTask(nodeId, result.comfyTaskId);
  }

  const failedCount = Math.max(batch.failedCount, outputCount - deliveredIndexes.size);
  if (!silent) store.showToast(
    failedCount > 0
      ? `批量生成完成：成功 ${items.length}/${outputCount} 张`
      : `批量生成完成：共 ${items.length} 张`,
    failedCount > 0 ? 'error' : 'success',
  );
  return deliveryComplete;
}
