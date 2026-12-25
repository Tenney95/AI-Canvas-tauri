/** 回执只含身份。查询、暂停、交付与历史重下需要指向同一次提交。 */
import type { BaseNodeData } from '../../types';
import type { MediaTaskReceipt } from '../../types/aiTypes';

export function receiptForTask<T extends MediaTaskReceipt>(task: T): MediaTaskReceipt {
  return { projectId: task.projectId, nodeId: task.nodeId, taskId: task.taskId, attemptId: task.attemptId };
}

function sameAttempt(left: MediaTaskReceipt, right: MediaTaskReceipt): boolean {
  return left.projectId === right.projectId && left.taskId === right.taskId && left.attemptId === right.attemptId;
}

export function sameMediaReceipt(left: MediaTaskReceipt | undefined, right: MediaTaskReceipt | undefined): boolean {
  return !!left && !!right && left.nodeId === right.nodeId && sameAttempt(left, right);
}

/** APIMart 和通用异步协议兼容顶层、对象和数组包装。保留批次顺序，别名只查一次。 */
export function mediaSubmissionIds(payload: unknown, secret?: string): string[] {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return [];
  const { data } = payload as Record<string, unknown>;
  const ids = new Set<string>();
  const items = Array.isArray(data) ? data : [data];
  for (const item of [...items, payload]) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const values = [record.task_id, record.taskId].filter((value) => value !== null && value !== undefined && value !== '');
    if (values.length === 2 && String(values[0]) !== String(values[1])) throw new Error('同一回执的任务号不一致，请核对原提交');
    for (const value of values) {
      const id = Number.isSafeInteger(value) ? String(value) : value;
      if (typeof id !== 'string' || !id.trim() || id.length > 512 || (secret?.trim() && id.includes(secret.trim()))
        || Array.from(id).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) {
        throw new Error('任务 ID 无效，请核对原提交');
      }
      ids.add(id);
      if (ids.size > 128) throw new Error('原任务数量异常，请核对原提交');
    }
  }
  return [...ids];
}

/** 旧接口可以省略任务号。若显式回传，必须先核验身份，再读取成功或失败状态。 */
export function assertMediaQueryIdentity(payload: unknown, expected: string, scope: 'all' | 'envelope' = 'all'): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
  const data = (payload as Record<string, unknown>).data;
  const nested = Array.isArray(data) ? scope === 'all' ? data : [] : [data];
  for (const record of [payload, ...nested]) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
    for (const key of ['task_id', 'taskId']) {
      if (!Object.hasOwn(record, key)) continue;
      const id = (record as Record<string, unknown>)[key];
      if (id !== expected && !(Number.isSafeInteger(id) && String(id) === expected)) {
        throw new Error('查询响应与原任务 ID 不一致，任务已保留，请继续查询原任务');
      }
    }
  }
}

export function hasPendingMessageTask(tasks: readonly import('./polling/pendingTaskLedger').PendingTask[], messageId: string): boolean {
  return tasks.some((task) => !task.terminalFailure && [task.mediaContext, task.runninghubMessage, task.workflowApiMessage]
    .some((context) => context?.messageId === messageId));
}

/** 仅查询候选消息时允许历史节点，且必须是该作业自己登记过的节点。 */
export function matchesMessageTaskReceipt(
  receipt: MediaTaskReceipt | undefined,
  task: MediaTaskReceipt & { expectedImageOutputs?: number; imageOutputNodeIds?: readonly string[] },
): boolean {
  if (!receipt || !sameAttempt(receipt, task)) return false;
  return receipt.nodeId === task.nodeId || Boolean((task.expectedImageOutputs ?? 1) > 1
    && Array.isArray(task.imageOutputNodeIds) && task.imageOutputNodeIds.includes(receipt.nodeId));
}

/** 只判断原输出是否被替换，不用作授权。队列不需要保存路径、签名参数或原图本身。 */
export function mediaOutputStamp(data: Partial<BaseNodeData>): string {
  const fields = [data.artifactId, data.assetId, data.relativePath, data.filePath,
    data.imageUrl, data.audioUrl, data.videoUrl, data.sourceUrl, data.output];
  if (!fields.some(Boolean)) return 'empty';
  let a = 2166136261, b = 5381;
  for (const field of fields) {
    const value = typeof field === 'string' ? field : '';
    for (let index = 0; index < value.length; index++) {
      a = Math.imul(a ^ value.charCodeAt(index), 16777619);
      b = Math.imul(b, 33) ^ value.charCodeAt(index);
    }
    a = Math.imul(a ^ value.length, 16777619);
    b = Math.imul(b, 33) ^ value.length;
  }
  return `${(a >>> 0).toString(16)}-${(b >>> 0).toString(16)}`;
}

/** 数组仍按旧格式交给节点、插件和工作流。原回执只随本次调用返回，不混入产物清单。 */
export type MediaOutputs<T> = T[] & { readonly taskReceipt?: MediaTaskReceipt; readonly outputIndexes?: number[] };
export function withMediaReceipt<T>(outputs: T[], receipt?: MediaTaskReceipt, outputIndexes?: number[]): MediaOutputs<T> {
  if (receipt) Object.defineProperty(outputs, 'taskReceipt', { value: receiptForTask(receipt) });
  if (outputIndexes) Object.defineProperty(outputs, 'outputIndexes', { value: [...outputIndexes] });
  return outputs;
}

/** 本机生成的结果标识不能用于远程查询，已写入节点的历史补偿仍可独立完成。 */
export function isUnavailableLocalResult(task: import('./polling/pendingTaskLedger').PendingTask): boolean {
  return task.taskType === 'custom-protocol' && task.submitted && !!task.taskId?.startsWith('result-')
    && !task.protocolPoll && !task.protocolPolls?.length && !task.stagedMediaResults && !task.resultUrls?.length
    && !task.mediaHistoryPending;
}

/** 只允许取回同批已经登记的 ID 或已暂存的同步图片。未知子请求仍禁止重新提交。 */
export function canRetrieveKnownImages(task: import('./polling/pendingTaskLedger').PendingTask): boolean {
  return task.nodeType === 'ai-image' && (task.batchCount ?? 1) > 1 && task.mediaSubmissionUncertain === true
    && task.submitted && !!task.taskId && !task.terminalFailure && !task.mediaContext?.messageId
    && (task.taskType === 'apimart' && !!task.taskIds?.includes(task.taskId)
      || task.taskType === 'custom-protocol' && !task.protocolPoll && !task.protocolPolls?.length
        && !!(task.stagedMediaResults || task.resultUrls?.length));
}

/** 只有独立任务与结果能一一对应时才恢复空位。单个任务返回多张时沿用厂商顺序。 */
export function imageResultPositions(
  results: readonly { count: number; index: number }[], requested: number,
): { outputIndexes?: number[] } {
  if (results.length > requested || results.some(({ count }) => count !== 1)) return {};
  const indexes = results.map(({ index }) => index);
  if (!indexes.some((index, i) => index !== i)) return {};
  if (indexes.some((index, i) => !Number.isInteger(index) || index < 0 || index >= requested
    || i > 0 && index <= indexes[i - 1])) throw new Error('图片任务位置不一致，已保留原回执');
  return { outputIndexes: indexes };
}
