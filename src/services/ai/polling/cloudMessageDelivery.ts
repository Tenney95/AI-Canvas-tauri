/** 旧云任务的对话交付。只认原会话的空占位或原任务结果，持久化完成后才允许确认。 */
import type { ChatMessage } from '../../../types/chat';
import type { CloudWorkflowOutput } from '../../../types/workflowApi';
import { useAppStore } from '../../../store/useAppStore';
import { persistMessage } from '../../chat/chatHistoryService';
import { mediaOutputStamp, receiptForTask, sameMediaReceipt } from '../mediaTaskReceipt';
import { getPendingTasksForProject, type PendingTask } from './pendingTaskLedger';

function resultId(task: PendingTask) {
  return `${task.workflowApiMessage ? 'workflow-api' : 'runninghub'}-${task.taskId}`;
}

export function cloudMessageTarget(task: PendingTask): ChatMessage | undefined {
  const context = task.workflowApiMessage ?? task.runninghubMessage;
  const state = useAppStore.getState();
  if (!context || context.projectId !== task.projectId || state.currentProjectId !== task.projectId) return;
  const message = state.messages.find((item) => item.id === context.messageId && item.conversationId === context.conversationId);
  if (!message || message.role !== 'assistant') return;
  const result = message.mediaResult;
  if (result && !(result.taskReceipt ? sameMediaReceipt(result.taskReceipt, task)
    : result.id === resultId(task) && !task.attemptId)) return;
  if (context.deliveryMode !== 'chat' && message.canvasNodeId && message.canvasNodeId !== task.nodeId) return;
  return message;
}

export async function deliverCloudMessage(
  task: PendingTask, outputs: CloudWorkflowOutput[], isCurrent: () => boolean,
): Promise<boolean> {
  const context = task.workflowApiMessage ?? task.runninghubMessage;
  if (!context) return true;
  const original = cloudMessageTarget(task);
  const first = outputs[0];
  if (!original || !first || !isCurrent()) return false;
  const nodeStillDelivered = () => {
    if (context.deliveryMode === 'chat') return true;
    const node = useAppStore.getState().nodes.find((item) => item.id === task.nodeId);
    const current = getPendingTasksForProject(task.projectId).find((item) => sameMediaReceipt(item, task));
    const expected = current?.deliveredNodeStamp ?? current?.imageBatchSlots?.[0]?.stamp;
    return !!node && !!expected && expected === mediaOutputStamp(node.data);
  };
  if (!nodeStillDelivered()) return false;
  const previous = original.mediaResult;
  const patch: Partial<ChatMessage> = {
    mediaStatus: 'succeeded', mediaError: undefined,
    mediaResult: { id: previous?.id ?? resultId(task), kind: first.kind, deliveryMode: context.deliveryMode,
      url: first.url, sourceUrl: first.sourceUrl ?? first.url, filePath: first.filePath, persistence: first.filePath ? 'saved' : 'skipped',
      prompt: previous?.prompt ?? '', createdAt: previous?.createdAt ?? Date.now(), taskReceipt: receiptForTask(task),
      ...(task.workflowApiMessage ? {
        modelId: `workflow-api/${task.workflowApi?.workflowId ?? ''}`, provider: 'workflow-api',
        workflowApiTaskId: task.taskId, workflowApiOutputs: outputs,
      } : {
        modelId: task.runninghubModelId ?? `runninghubwf/${task.runninghubWorkflowId ?? ''}`,
        provider: task.taskType === 'runninghub-model' ? 'runninghub' : 'runninghubwf', runninghubOutputs: outputs,
      }) },
    ...(context.deliveryMode !== 'chat'
      ? { canvasStatus: 'created', canvasNodeId: task.nodeId, canvasError: undefined }
      : original.canvasNodeId === task.nodeId ? { canvasStatus: 'none', canvasNodeId: undefined, canvasError: undefined } : {}),
  };
  await persistMessage({ ...original, ...patch }, task.projectId, context.conversationId);
  const current = cloudMessageTarget(task);
  if (!current || current.mediaResult !== previous || !isCurrent() || !nodeStillDelivered()) return false;
  useAppStore.getState().updateMessage(context.messageId, patch, { persistence: 'manual' });
  return isCurrent() && cloudMessageTarget(task)?.mediaResult === patch.mediaResult;
}
