/** 已保存的单个画布媒体只在节点、输出历史都交付之后结算。 */
import type { BaseNodeData, OutputHistoryEntry } from '../../types';
import type { MediaTaskReceipt } from '../../types/aiTypes';
import { useAppStore } from '../../store/useAppStore';
import { advanceMediaReceipt } from './legacyMediaSubmission';
import { mediaOutputStamp } from './mediaTaskReceipt';
import type { PendingTask } from './polling/pendingTaskLedger';

type HistoryEntry = Omit<OutputHistoryEntry, 'id' | 'projectId'>;

export function savedHistoryMedia(task: PendingTask, data: BaseNodeData) {
  if (!task.mediaHistoryPending || !task.deliveredNodeStamp || task.deliveredNodeStamp !== mediaOutputStamp(data)) return;
  const mediaUrl = task.nodeType === 'ai-video' ? data.videoUrl : task.nodeType === 'ai-audio' ? data.audioUrl : data.imageUrl;
  if (mediaUrl) return { mediaUrl, sourceUrl: data.sourceUrl || mediaUrl, filePath: data.filePath,
    width: data.imageWidth, height: data.imageHeight };
}

export async function recordMediaNodeHistory(entry: HistoryEntry, receipt?: MediaTaskReceipt): Promise<void> {
  const store = useAppStore.getState();
  const nodeId = entry.nodeId;
  if (!receipt) {
    if (entry.nodeType === 'ai-video') await store.recordOutputHistory(nodeId, entry, true);
    else await store.recordOutputHistory(nodeId, entry);
    return;
  }

  const currentOutput = () => {
    const state = useAppStore.getState();
    const data = state.nodes.find((node) => node.id === nodeId)?.data;
    if (!data || state.currentProjectId !== receipt.projectId || receipt.nodeId !== nodeId
      || !entry.mediaUrl || ![data.imageUrl, data.audioUrl, data.videoUrl].includes(entry.mediaUrl)) {
      throw new Error('原媒体节点已变化，原任务已保留');
    }
    return mediaOutputStamp(data);
  };
  const deliveredNodeStamp = currentOutput();
  advanceMediaReceipt(receipt, { deliveredNodeStamp, mediaHistoryPending: true });
  await store.recordOutputHistory(nodeId, entry, true, receipt);
  if (deliveredNodeStamp !== currentOutput()) throw new Error('媒体已被替换，原任务已保留');
  advanceMediaReceipt(receipt, { mediaHistoryPending: undefined });
}
