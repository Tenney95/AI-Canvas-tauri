import type { RunningHubTaskContext } from '../../types/runninghub';

/** 在第一次 await 前占用目的地。区别于轮询标记，嵌套的协议调用不再重复领取。 */
const activeTargets = new Set<string>();

export function claimMediaSubmission(
  projectId: string | null | undefined, nodeIds: readonly string[], messageId?: string,
): (() => void) | undefined {
  const keys = nodeIds.map((id) => JSON.stringify([projectId, 'node', id]));
  if (messageId) keys.push(JSON.stringify([projectId, 'message', messageId]));
  if (keys.some((key) => activeTargets.has(key))) return;
  for (const key of keys) activeTargets.add(key);
  return () => { for (const key of keys) activeTargets.delete(key); };
}

// 消息在创建占位节点前占用，直到本地消息落盘才释放。内层生成器只能接手原调用一次。
const messageReservations = new WeakMap<RunningHubTaskContext, string>();

export function reserveMediaMessage(context: RunningHubTaskContext) {
  const release = claimMediaSubmission(context.projectId, [], context.messageId);
  if (!release) return;
  messageReservations.set(context, JSON.stringify([context.projectId, context.conversationId, context.messageId]));
  return () => { messageReservations.delete(context); release(); };
}

export function claimMediaGeneration(
  projectId: string | null | undefined, nodeId?: string, context?: RunningHubTaskContext,
) {
  const reserved = context && messageReservations.get(context)
    === JSON.stringify([projectId, context.conversationId, context.messageId]);
  if (reserved) messageReservations.delete(context);
  return claimMediaSubmission(projectId, nodeId ? [nodeId] : [], reserved ? undefined : context?.messageId);
}

/** 只记录一次提交所占用的有序槽位。逐项提交的批次有各自的回执，不共用槽位。 */
const batchTargets = new Map<string, readonly string[]>();

export function claimImageBatchSubmission(projectId: string | null | undefined, nodeIds: readonly string[]) {
  const key = JSON.stringify([projectId, nodeIds[0]]);
  if (!nodeIds.length || batchTargets.has(key)) return;
  const release = claimMediaSubmission(projectId, nodeIds.slice(1));
  if (!release) return;
  batchTargets.set(key, [...nodeIds]);
  return () => { batchTargets.delete(key); release(); };
}

export function imageBatchSubmissionTargets(projectId: string, nodeId: string) {
  return batchTargets.get(JSON.stringify([projectId, nodeId]));
}

export function isMediaSubmissionActive(projectId: string, nodeId: string): boolean {
  return activeTargets.has(JSON.stringify([projectId, 'node', nodeId]));
}
