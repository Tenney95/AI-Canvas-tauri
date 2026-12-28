/**
 * chatHistoryService — 对话历史持久化服务
 * 封装会话与消息的 CRUD，提供缓存分页、垃圾回收和迁移
 */
import {
  putChatConversation,
  getProjectConversations,
  putChatMessageWithSequence,
  getConversationMessages,
  deleteConversationMessages,
  type ChatConversationRecord,
  type ChatMessageRecord,
} from '../indexedDbService';
import type {
  ChatConversation,
  ChatMessage,
  ChatMessageStatus,
  CommandIntent,
  CommandResult,
} from '../../types/chat';
import type {
  CanvasMaterializationStatus,
  MediaGenerationResult,
  MediaGenerationStatus,
} from '../../types/media';
import { isTransientMediaUrl, persistMediaUrlToProjectData } from '../fileService';
import { normalizeExecutionSelection, normalizeTeamProfile } from './teams/teamProfileService';
import { restoreCreationProfileSelection } from '../creationProfiles/creationProfileManifest';
import { normalizeConversationWorkbenchTarget } from './workbenchConversationScope';
import { safeExchangePath } from '../projectTransfer/projectExchangeDomain';
import { readNativeArchiveChatMedia } from '../projectTransfer/projectArchiveChatMedia';
import { configValuesEqual } from '../configPatch';
import { openDB, STORE_CHAT_MESSAGES, STORE_CHAT_CONVERSATIONS, STORE_METADATA } from '../indexedDb/schema';
import type { NativeMediaTaskRecord } from '../indexedDb/nativeMediaTaskRepository';
import { nativeImageBatchResults, nativeImageBatchSettled, nativeImageBatchSummary } from '../ai/nativeMedia/nativeImageBatch';
import { nativeMediaLocalOutputs } from '../ai/nativeMedia/nativeMediaCollection';
import { doesNativeExecutionOwnConversation, isRegisteredNativeConversationAlias } from './conversationProjectScope';
import { folderMessageOwner, nativeMediaSlotKey, runFolderMediaMessages, type MediaMessageStore } from './folderMediaMessages';

const isNativeArtifact = (artifact: MediaGenerationResult | undefined) => !!artifact
  && /^native-media-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}(?:-[1-9][0-9]{0,5})?$/.test(artifact.id);

// ============================================
// Type converters
// ============================================

export function toConversationRecord(c: ChatConversation): ChatConversationRecord {
  return { ...c, workbenchTarget: normalizeConversationWorkbenchTarget(c.workbenchTarget, c.projectId) };
}

/** persistence 是后加的字段，旧记录按有无 filePath 推断，避免历史消息误报未保存。 */
function fromMediaResultRecord(value: unknown): MediaGenerationResult | undefined {
  if (!value) return undefined;
  const artifact = value as MediaGenerationResult;
  if (artifact.persistence) return artifact;
  return { ...artifact, persistence: artifact.filePath ? 'saved' : 'skipped' };
}

async function normalizeMessageMediaRecord(record: ChatMessageRecord): Promise<ChatMessageRecord> {
  const artifact = fromMediaResultRecord(record.mediaResult);
  if (isNativeArtifact(artifact)) {
    // 新库回执由原画布/消息守卫在内存投影；普通消息库只保留受控相对引用。
    let relative = '';
    try { if (artifact!.sourceUrl) relative = safeExchangePath(artifact!.sourceUrl); } catch { /* 不把绝对地址或未知引用落盘。 */ }
    if (artifact!.url === relative && artifact!.sourceUrl === relative && !artifact!.filePath) return record;
    return { ...record, mediaResult: { ...artifact!, url: relative, sourceUrl: relative, filePath: undefined } };
  }
  if (!artifact || (!isTransientMediaUrl(artifact.url) && !isTransientMediaUrl(artifact.sourceUrl))) {
    return record;
  }

  const source = isTransientMediaUrl(artifact.sourceUrl) ? artifact.sourceUrl : artifact.url;
  try {
    const persisted = await persistMediaUrlToProjectData(
      source!,
      record.projectId,
      `ai-${artifact.kind}`,
      `对话${artifact.kind}-${artifact.id}`,
    );
    return {
      ...record,
      mediaResult: {
        ...artifact,
        url: persisted.mediaUrl,
        sourceUrl: persisted.sourceUrl,
        filePath: persisted.filePath,
        persistence: 'saved',
        persistError: undefined,
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : '内嵌媒体未能迁移到项目目录';
    console.warn('[对话历史] 内嵌媒体迁移失败，已清除持久化正文', {
      projectId: record.projectId,
      messageId: record.id,
      error,
    });
    return {
      ...record,
      mediaResult: {
        ...artifact,
        url: isTransientMediaUrl(artifact.url) ? '' : artifact.url,
        sourceUrl: isTransientMediaUrl(artifact.sourceUrl) ? undefined : artifact.sourceUrl,
        persistence: 'failed',
        persistError: message,
      },
    };
  }
}

function fromConversationRecord(r: ChatConversationRecord): ChatConversation {
  return {
    ...r,
    title: r.title?.trim() ? r.title : '新对话',
    workbenchTarget: normalizeConversationWorkbenchTarget(r.workbenchTarget, r.projectId),
    agentMode: r.agentMode ?? 'collaborative',
    executionSelection: normalizeExecutionSelection(r.executionSelection),
    creationProfile: restoreCreationProfileSelection(r.creationProfile),
    creationProfileRevision: Number.isSafeInteger(r.creationProfileRevision) && (r.creationProfileRevision ?? -1) >= 0 ? r.creationProfileRevision : 0,
    teamProfileOverride: r.teamProfileOverride ? normalizeTeamProfile(r.teamProfileOverride) : undefined,
  };
}

export function toMessageRecord(
  m: ChatMessage,
  projectId: string,
  conversationId: string,
  sequence: number,
): ChatMessageRecord {
  return {
    id: m.id,
    projectId,
    conversationId,
    sequence,
    role: m.role,
    content: m.content,
    status: m.status,
    requestId: m.requestId,
    agentTaskId: m.agentTaskId,
    modelId: m.modelId,
    createdAt: m.timestamp,
    updatedAt: Date.now(),
    finishReason: m.finishReason,
    commands: m.commands,
    executionResults: m.executionResults,
    mediaStatus: m.mediaStatus,
    mediaError: m.mediaError,
    mediaResult: m.mediaResult,
    canvasStatus: m.canvasStatus,
    canvasNodeId: m.canvasNodeId,
    canvasError: m.canvasError,
    sources: m.sources,
  };
}

function fromMessageRecord(r: ChatMessageRecord): ChatMessage {
  const archiveMedia = readNativeArchiveChatMedia(r);
  return {
    id: r.id,
    conversationId: r.conversationId,
    role: r.role as 'user' | 'assistant' | 'system',
    content: r.content,
    timestamp: r.createdAt,
    status: r.status as ChatMessageStatus,
    requestId: r.requestId,
    agentTaskId: r.agentTaskId,
    modelId: r.modelId,
    finishReason: r.finishReason as ChatMessage['finishReason'],
    commands: r.commands as CommandIntent[] | undefined,
    executionResults: r.executionResults as CommandResult[] | undefined,
    mediaStatus: r.mediaStatus as MediaGenerationStatus | undefined,
    mediaError: r.mediaError,
    mediaResult: fromMediaResultRecord(r.mediaResult),
    ...(archiveMedia ? { archiveMedia } : {}),
    canvasStatus: r.canvasStatus as CanvasMaterializationStatus | undefined,
    canvasNodeId: r.canvasNodeId,
    canvasError: r.canvasError,
    sources: r.sources as ChatMessage['sources'],
  };
}

// ============================================
// Conversation API
// ============================================

/** 保存 / 更新会话 */
export async function saveConversation(conversation: ChatConversation): Promise<void> {
  await putChatConversation(toConversationRecord(conversation));
}

/** 获取项目的全部会话（不含回收站） */
export async function loadProjectConversations(projectId: string, compatibleIds: readonly string[] = []): Promise<ChatConversation[]> {
  const records = (await Promise.all([projectId, ...compatibleIds].map((id) => getProjectConversations(id)))).flat();
  return records
    .map(fromConversationRecord)
    .sort((a, b) => {
      // 置顶优先
      if (a.pinned && !b.pinned) return -1;
      if (!a.pinned && b.pinned) return 1;
      // 按 updatedAt 降序
      return b.updatedAt - a.updatedAt;
    });
}

/** 软删除：移入回收站 */
export async function softDeleteConversation(
  conversation: ChatConversation,
): Promise<ChatConversation> {
  const updated: ChatConversation = {
    ...conversation,
    deletedAt: Date.now(),
    updatedAt: Date.now(),
  };
  await saveConversation(updated);
  return updated;
}

// ============================================
// Message API
// ============================================

type NativeMessageWriter = MediaMessageStore & {
  stats(): Promise<{ maxSequence: number; messageCount: number }>;
  projectEpoch?: number;
  ownsScope?(id: string): boolean;
};

/** 同一套消息槽与候选规则，目录按版本提交，旧库保留严格 IDB 事务。 */
async function runNativeMessageWrite<T>(scope: string, conversationId: string, messageIds: string[],
  work: (tx: NativeMessageWriter) => Promise<T>, isCurrent?: () => boolean): Promise<T> {
  const owner = await folderMessageOwner(scope, conversationId);
  if (owner) return runFolderMediaMessages(owner, conversationId, messageIds, tx => work({
    ...tx,
    ownsScope: id => id === owner || tx.canvases.some(canvas => canvas.id === id),
    stats: async () => ({ maxSequence: tx.maxSequence, messageCount: tx.messageCount }),
  }), isCurrent);

  const db = await openDB();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction([STORE_CHAT_CONVERSATIONS, STORE_CHAT_MESSAGES, STORE_METADATA], 'readwrite', { durability: 'strict' });
    if (tx.durability !== 'strict') { tx.abort(); reject(new Error('原生消息需要耐久存储')); return; }
    const messages = tx.objectStore(STORE_CHAT_MESSAGES), conversations = tx.objectStore(STORE_CHAT_CONVERSATIONS);
    const metadata = tx.objectStore(STORE_METADATA);
    let result: T, failure: unknown;
    const run = async () => {
      const [conversation, stored] = await Promise.all([
        readProjectionRow(conversations.get(conversationId)) as Promise<ChatConversationRecord | undefined>,
        Promise.all(messageIds.map(id => readProjectionRow(messages.get(id)) as Promise<ChatMessageRecord | undefined>)),
      ]);
      return work({
        conversation, messages: stored,
        getMetadata: key => readProjectionRow(metadata.get(key)),
        addMetadata(row) { metadata.add(row); },
        putMessage(row, insertOnly) { if (insertOnly) messages.add(row); else messages.put(row); },
        putConversation(row) { conversations.put(row); },
        async stats() {
          const range = IDBKeyRange.bound([conversationId, 0], [conversationId, Infinity]);
          const index = messages.index('conversationId_sequence');
          const [cursor, messageCount] = await Promise.all([
            readProjectionRow(index.openKeyCursor(range, 'prev')), readProjectionRow(index.count(range)),
          ]);
          return { maxSequence: cursor ? (cursor.key as [string, number])[1] : -1, messageCount };
        },
      });
    };
    void run().then((value) => { result = value; }, (error: unknown) => { failure = error; try { tx.abort(); } catch { reject(error); } });
    tx.oncomplete = () => resolve(result);
    tx.onabort = tx.onerror = () => reject(failure ?? tx.error ?? new Error('原生消息持久化失败'));
  });
}

/**
 * 保存单条消息。
 * sequence 在写入事务内分配：已存在的消息保留原序号（更新不重排），
 * 新消息取当前最大序号 +1（并发落盘不重复）。
 */
export async function persistMessage(
  message: ChatMessage,
  projectId: string,
  conversationId: string,
): Promise<void> {
  if (message.archiveMedia) return;
  const record = await normalizeMessageMediaRecord(toMessageRecord(message, projectId, conversationId, 0));
  await persistMessageRecord(record);
}

/** 规范化写回只更新仍存在的同一份媒体字段，保留并发更新的正文及消息元数据。 */
async function persistMessageRecord(incoming: ChatMessageRecord, normalizedFrom?: ChatMessageRecord): Promise<void> {
  const { conversationId } = incoming;
  // 前缀只选择持久化实现；投递授权仍由新库原回执、持久scope和文件校验决定。
  if (isNativeArtifact(incoming.mediaResult as MediaGenerationResult | undefined) || /^(?:p2|c2)-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(incoming.projectId)) {
    await runNativeMessageWrite(incoming.projectId, conversationId, [incoming.id], async tx => {
      const { conversation, messages: [previous] } = tx;
      const slot = await tx.getMetadata(nativeMediaSlotKey(incoming.id)) as {
        kind?: string; state?: string; projectId?: string; conversationId?: string; artifactId?: string;
      } | undefined;
      if (!conversation || conversation.deletedAt) return;
      // 后台调用携带的是执行画布 ID。消息始终使用会话原本的持久归属。
      const projectId = conversation.projectId;
      if (!(tx.ownsScope?.(incoming.projectId) && tx.ownsScope(projectId))
        && !doesNativeExecutionOwnConversation(incoming.projectId, projectId)) throw new Error('原生消息持久归属冲突');
      const record = { ...incoming, projectId };
      if (slot && (slot.kind !== 'native-media-message-slot-v1' || slot.projectId !== projectId || slot.conversationId !== conversationId
        || !['committed', 'suppressed'].includes(slot.state ?? ''))) throw new Error('原生媒体消息槽归属冲突');
      // 投影收据确认过的消息被删除后，任何迟到快照都不能重新创建。
      if (slot?.state === 'suppressed' || !previous && (normalizedFrom || slot || isNativeArtifact(record.mediaResult as MediaGenerationResult | undefined))) return;
      if (normalizedFrom && previous && !configValuesEqual(previous.mediaResult, normalizedFrom.mediaResult)) return;
      let next = normalizedFrom && previous ? { ...previous, mediaResult: record.mediaResult } : { ...previous, ...record };
      if (previous) {
        if (previous.projectId !== projectId || previous.conversationId !== conversationId || !Number.isSafeInteger(previous.sequence) || previous.sequence < 0
          || !Number.isSafeInteger(previous.updatedAt) || previous.updatedAt < 0) throw new Error('原生消息持久归属冲突');
        if (readNativeArchiveChatMedia(previous)) return;
        const oldArtifact = previous.mediaResult as MediaGenerationResult | undefined;
        const incomingArtifact = record.mediaResult as MediaGenerationResult | undefined;
        if (slot && (!oldArtifact || oldArtifact.id !== slot.artifactId)) return;
        if ((slot || isNativeArtifact(oldArtifact)) && !incomingArtifact) {
          next = { ...next, mediaResult: previous.mediaResult, mediaStatus: previous.mediaStatus, mediaError: previous.mediaError,
            canvasStatus: previous.canvasStatus, canvasNodeId: previous.canvasNodeId, canvasError: previous.canvasError };
        } else if (slot && incomingArtifact?.id !== slot.artifactId) throw new Error('原生媒体消息槽已被占用');
        next.sequence = previous.sequence; next.createdAt = previous.createdAt;
        const stable = (row: ChatMessageRecord) => { const { sequence: _sequence, updatedAt: _updatedAt, ...value } = row; return value; };
        if (configValuesEqual(stable(previous), stable(next))) return;
        next.updatedAt = Math.max(previous.updatedAt, next.updatedAt);
      } else {
        next.sequence = (await tx.stats()).maxSequence + 1;
        if (!Number.isSafeInteger(next.sequence)) throw new Error('原生消息序号超出范围');
      }
      tx.putMessage(next);
    });
    return;
  }
  await putChatMessageWithSequence(incoming);
}

type NativeMessageProjectionReceipt = { binding?: unknown; state?: string; ownerId?: string };
const readProjectionRow = <T>(request: IDBRequest<T>) => new Promise<T>((done, fail) => {
  request.onsuccess = () => done(request.result); request.onerror = () => fail(request.error);
});

function nativeMediaMessageBatchBinding(record: NativeMediaTaskRecord) {
  const origin = record.origin;
  if (!origin || record.status !== 'delivered' || !record.apimartImageBatch && !record.localResults
    || record.apimartImageBatch && !nativeImageBatchSettled(record.apimartImageBatch)
    || !/^[a-f0-9]{64}$/.test(record.deliveryDigest ?? '')) throw new Error('原媒体作业尚未完成，未投影消息');
  // 既有APIMart收据不追加category字段，保留其不可变binding字节语义。
  const files = record.apimartImageBatch ? nativeImageBatchResults(record) : nativeMediaLocalOutputs(record);
  const outputs = files.map((file, ordinal) => ({ ...file,
    artifactId: `native-media-${record.operationId}${ordinal ? `-${ordinal}` : ''}`,
    messageId: ordinal ? `media-output-native-media-${record.operationId}-${ordinal}` : origin.messageId,
  }));
  const binding = { operationId: record.operationId, ownerProjectId: record.ownerProjectId, canvasId: record.canvasId,
    episodeId: record.episodeId, projectEpoch: record.projectEpoch, canvasEpoch: record.canvasEpoch,
    origin, deliveryDigest: record.deliveryDigest, outputs };
  const receiptId = `native-media-message-projection:${record.operationId}`;
  const belongsToProject = (ownerId: string) => ownerId === record.ownerProjectId || ownerId === record.canvasId
    || isRegisteredNativeConversationAlias(record.ownerProjectId, ownerId);
  return { files, outputs, binding, origin, receiptId, belongsToProject };
}

function messagesFromNativeMediaProjection(batch: ReturnType<typeof nativeMediaMessageBatchBinding>, receipt: NativeMessageProjectionReceipt,
  conversation: ChatConversationRecord | undefined, rows: readonly (ChatMessageRecord | undefined)[]): ChatMessage[] {
  if (!configValuesEqual(receipt.binding, batch.binding) || !['committed', 'suppressed'].includes(receipt.state ?? '')) throw new Error('图片消息投影收据冲突');
  if (!conversation || conversation.deletedAt || !batch.belongsToProject(conversation.projectId) || receipt.state === 'suppressed') return [];
  if (receipt.ownerId !== conversation.projectId) throw new Error('原候选会话归属已变化');
  const outputByMessageId = new Map(batch.outputs.map((output) => [output.messageId, output]));
  return rows.filter((row): row is ChatMessageRecord => {
    const output = row && outputByMessageId.get(row.id);
    const artifact = row?.mediaResult as MediaGenerationResult | undefined;
    return !!row && !!output && row.role === 'assistant' && row.conversationId === batch.origin.conversationId
      && row.projectId === conversation.projectId && row.agentTaskId === batch.origin.agentTaskId
      && artifact?.id === output.artifactId && artifact.sourceUrl === output.relativePath;
  }).map(fromMessageRecord);
}

/** 只水化当前页中已经提交的原消息，缺失或已删除的消息不会补写。 */
export async function loadNativeMediaMessageProjection(record: NativeMediaTaskRecord,
  loadedIds?: ReadonlySet<string>): Promise<ChatMessage[] | undefined> {
  const batch = nativeMediaMessageBatchBinding(record);
  const owner = await folderMessageOwner(record.ownerProjectId, batch.origin.conversationId);
  if (owner) {
    if (owner !== record.ownerProjectId) throw new Error('原生消息持久归属冲突');
    const ids = batch.outputs.filter(output => !loadedIds || loadedIds.has(output.messageId)).map(output => output.messageId);
    return runFolderMediaMessages(owner, batch.origin.conversationId, ids, async tx => {
      const receipt = await tx.getMetadata(batch.receiptId) as NativeMessageProjectionReceipt | undefined;
      return receipt && messagesFromNativeMediaProjection(batch, receipt, tx.conversation, tx.messages);
    }, undefined, true);
  }
  const db = await openDB();
  const tx = db.transaction([STORE_CHAT_MESSAGES, STORE_CHAT_CONVERSATIONS, STORE_METADATA], 'readonly');
  const receipt = await readProjectionRow(tx.objectStore(STORE_METADATA).get(batch.receiptId)) as NativeMessageProjectionReceipt | undefined;
  if (!receipt) return undefined;
  const [conversation, rows] = await Promise.all([
    readProjectionRow(tx.objectStore(STORE_CHAT_CONVERSATIONS).get(batch.origin.conversationId)) as Promise<ChatConversationRecord | undefined>,
    Promise.all(batch.outputs.filter((output) => !loadedIds || loadedIds.has(output.messageId)).map((output) =>
      readProjectionRow(tx.objectStore(STORE_CHAT_MESSAGES).get(output.messageId)) as Promise<ChatMessageRecord | undefined>)),
  ]);
  return messagesFromNativeMediaProjection(batch, receipt, conversation, rows);
}

/** 一次追加所有候选并保存不可变投影收据；仅首次投影需要重新核对全部产物字节。 */
export async function projectNativeMediaMessageBatch(record: NativeMediaTaskRecord,
  canvasNodeIds: readonly (string | undefined)[], isCurrent: () => boolean): Promise<{ created: boolean; messages: ChatMessage[]; batchNote?: string }> {
  const batch = nativeMediaMessageBatchBinding(record);
  const { origin, files, outputs, binding, receiptId, belongsToProject } = batch;
  const { listNativeMediaTasks } = await import('../indexedDb/nativeMediaTaskRepository');
  const current = (await listNativeMediaTasks(record.ownerProjectId, { canvasId: record.canvasId, operationId: record.operationId })).find((row) => row.operationId === record.operationId);
  if (!current || !configValuesEqual(current, record)) throw new Error('原图片批次回执已变化，未投影消息');
  if (!files.length || files.length !== canvasNodeIds.length) throw new Error('图片候选集合不完整，未投影消息');
  const committed = await loadNativeMediaMessageProjection(record);
  if (!isCurrent()) throw new Error('原画布已切换，图片回执保留');
  if (committed) return { created: false, messages: committed };
  const categories = nativeMediaLocalOutputs(record).map((file) => file.category);
  const summary = nativeImageBatchSummary(record);
  if (record.apimartImageBatch && !summary) throw new Error('原图片批次缺少完整统计，未投影消息');
  // 后补的lateTaskCount仅用于回执列表；它不能改变已经冻结的候选消息或投影收据。
  const partialDelivery = summary && (summary.failedTasks > 0 || summary.failedSubmissions > 0 || summary.unknownSubmissions > 0 || summary.notStartedSubmissions > 0 || summary.candidateCount < summary.requestedCount);
  let partialNote = partialDelivery && summary ? `原批次部分完成：已保存 ${summary.candidateCount} 个候选，失败任务 ${summary.failedTasks} 个，失败提交 ${summary.failedSubmissions} 个，待核对提交 ${summary.unknownSubmissions} 个，未开始提交 ${summary.notStartedSubmissions} 个。` : '';
  if (!record.apimartImageBatch) {
    const workflow = record.recovery?.kind === 'workflow' && !record.completion ? await (await import('../indexedDb/nativeWorkflowRepository')).readNativeWorkflowSummary(record) : undefined;
    const failedTasks = record.completion?.failedTasks ?? workflow?.failedTasks ?? 0;
    const failedSubmissions = record.completion?.failedSubmissions ?? workflow?.failedSubmissions ?? 0;
    const unknownSubmissions = record.completion?.unknownSubmissions ?? workflow?.unknownSubmissions ?? 0;
    const notStartedSubmissions = record.completion?.notStartedSubmissions ?? workflow?.notStartedSubmissions ?? 0;
    const missing = Math.max(0, (record.recovery?.expectedCount ?? 0) - categories.filter((category) => category === record.category).length);
    if (failedTasks || failedSubmissions || unknownSubmissions || notStartedSubmissions || missing) {
      partialNote = `原媒体作业部分完成：已保存 ${files.length} 个产物，失败任务 ${failedTasks} 个，失败提交 ${failedSubmissions} 个，待核对提交 ${unknownSubmissions} 个，未开始提交 ${notStartedSubmissions} 个，缺少预期产物 ${missing} 个。`;
    }
  }
  const outputLabel = record.apimartImageBatch ? '候选图片' : '媒体产物';
  const { readNativeMediaLocalResult } = await import('../ai/nativeMedia/nativeMediaLocalResult');
  for (const file of files) { await readNativeMediaLocalResult(record.canvasId, file); if (!isCurrent()) throw new Error('原画布已切换，图片回执保留'); }
  return runNativeMessageWrite(record.ownerProjectId, origin.conversationId, outputs.map(output => output.messageId), async tx => {
    const { conversation, messages: stored } = tx;
    const receipt = await tx.getMetadata(receiptId) as NativeMessageProjectionReceipt | undefined;
    if (tx.projectEpoch !== undefined && tx.projectEpoch !== record.projectEpoch) throw new Error('原生消息持久归属冲突');
    if (!isCurrent()) throw new Error('原画布已切换，图片回执保留');
    if (receipt) return { created: false, messages: messagesFromNativeMediaProjection(batch, receipt, conversation, stored) };
    const root = stored[0];
    if (!conversation || conversation.deletedAt || !root) {
      for (const output of outputs) tx.addMetadata({ id: nativeMediaSlotKey(output.messageId), kind: 'native-media-message-slot-v1',
        state: 'suppressed', operationId: record.operationId, artifactId: output.artifactId,
        projectId: conversation?.projectId ?? record.ownerProjectId, conversationId: origin.conversationId });
      tx.addMetadata({ id: receiptId, kind: 'native-media-message-projection-v1', binding, state: 'suppressed', createdAt: Date.now() });
      return { created: false, messages: [] };
    }
    if (!belongsToProject(conversation.projectId) || root.projectId !== conversation.projectId
      || root.conversationId !== origin.conversationId || root.id !== origin.messageId || root.role !== 'assistant'
      || !Number.isSafeInteger(conversation.updatedAt) || conversation.updatedAt < 0
      || !Number.isSafeInteger(root.sequence) || root.sequence < 0 || !Number.isSafeInteger(root.updatedAt) || root.updatedAt < 0
      || root.agentTaskId !== origin.agentTaskId
      || root.mediaResult && (root.mediaResult as MediaGenerationResult).id !== outputs[0].artifactId
      || stored.slice(1).some(Boolean)) throw new Error('原图片消息槽或候选消息身份被占用，未覆盖');
    const { maxSequence, messageCount: count } = await tx.stats();
    let sequence = maxSequence;
    const projected: ChatMessageRecord[] = [];
    for (const [ordinal, output] of outputs.entries()) {
      if (!Number.isSafeInteger(sequence + 1) || !Number.isSafeInteger(record.updatedAt + ordinal)) throw new Error('图片消息序号超出范围');
      const canvasNodeId = origin.deliveryMode === 'chat' ? undefined : canvasNodeIds[ordinal];
      const patch = { mediaStatus: 'succeeded' as const, mediaError: undefined,
        canvasStatus: origin.deliveryMode === 'chat' ? 'none' as const : canvasNodeId ? 'created' as const : 'failed' as const,
        canvasNodeId, canvasError: origin.deliveryMode !== 'chat' && !canvasNodeId ? '原候选画布节点不可用，图片文件已保留' : undefined,
        mediaResult: { id: output.artifactId, kind: categories[ordinal], deliveryMode: origin.deliveryMode,
          ...(categories[ordinal] === 'audio' && origin.audioPurpose ? { audioPurpose: origin.audioPurpose } : {}),
          url: output.relativePath, sourceUrl: output.relativePath, persistence: 'saved' as const, prompt: '',
          modelId: origin.modelId ?? record.providerConfigId, provider: record.providerConfigId, createdAt: record.updatedAt } };
      const next: ChatMessageRecord = ordinal ? { id: output.messageId, projectId: conversation.projectId, conversationId: origin.conversationId,
        sequence: ++sequence, role: 'assistant', content: `${outputLabel} ${ordinal + 1}/${outputs.length}${partialNote ? `\n\n${partialNote}` : ''}`, status: 'done',
        createdAt: record.updatedAt + ordinal, updatedAt: record.updatedAt, agentTaskId: origin.agentTaskId, ...patch }
        : { ...root, ...patch, ...(partialNote ? { content: `${root.content}${root.content ? '\n\n' : ''}${partialNote}` } : {}), updatedAt: Math.max(root.updatedAt, record.updatedAt) };
      tx.putMessage(next, ordinal > 0);
      tx.addMetadata({ id: nativeMediaSlotKey(output.messageId), kind: 'native-media-message-slot-v1', state: 'committed',
        operationId: record.operationId, artifactId: output.artifactId, projectId: conversation.projectId, conversationId: origin.conversationId });
      projected.push(next);
    }
    const lastAt = record.updatedAt + outputs.length - 1;
    tx.putConversation({ ...conversation, messageCount: count + outputs.length - 1,
      updatedAt: Math.max(conversation.updatedAt, lastAt), lastMessageAt: Math.max(conversation.lastMessageAt ?? 0, lastAt),
      ...((conversation.lastMessageAt ?? 0) <= lastAt && outputs.length > 1 ? { lastMessagePreview: `${outputLabel} ${outputs.length}/${outputs.length}` } : {}) });
    tx.addMetadata({ id: receiptId, kind: 'native-media-message-projection-v1', binding, ownerId: conversation.projectId, state: 'committed', createdAt: Date.now() });
    return { created: true, messages: projected.map(fromMessageRecord), ...(partialNote ? { batchNote: partialNote } : {}) };
  }, isCurrent);
}

/** 按分页加载消息（倒序：最新的先返回） */
export async function loadMessages(
  conversationId: string,
  offset: number = 0,
  limit: number = 50,
  before?: Pick<ChatMessageRecord, 'sequence' | 'id'>,
): Promise<{ messages: ChatMessage[]; total: number; oldest?: Pick<ChatMessageRecord, 'sequence' | 'id'> }> {
  const result = await getConversationMessages(conversationId, offset, limit, before);
  const oldest = result.messages.at(-1);
  const records = await Promise.all(result.messages.map(normalizeMessageMediaRecord));
  await Promise.all(records.map((record, index) => (
    record === result.messages[index] ? Promise.resolve() : persistMessageRecord(record, result.messages[index])
  )));
  return {
    messages: records.map(fromMessageRecord).reverse(), // 反转回正序
    total: result.total,
    ...(oldest ? { oldest: { sequence: oldest.sequence, id: oldest.id } } : {}),
  };
}

/** 清空指定会话的全部消息 */
export async function clearConversationMessages(conversationId: string): Promise<void> {
  await deleteConversationMessages(conversationId);
}

// ============================================
// 修复遗留 streaming 消息
// ============================================

/**
 * 启动时将遗留的 streaming / parsing / executing 消息恢复为 interrupted。
 * 返回修复的会话 ID 列表。
 */
export async function repairInterruptedMessages(
  projectId: string,
): Promise<string[]> {
  const conversations = await loadProjectConversations(projectId);
  const affectedConvIds: string[] = [];

  for (const conv of conversations) {
    let repaired = false;
    const { messages } = await loadMessages(conv.id, 0, 50);
    for (const msg of messages) {
      if (
        msg.status === 'streaming' ||
        msg.status === 'parsing' ||
        msg.status === 'executing' ||
        msg.status === 'queued'
      ) {
        const updated: ChatMessage = {
          ...msg,
          status: 'interrupted',
          finishReason: 'error',
        };
        await persistMessage(updated, projectId, conv.id);
        repaired = true;
      }
    }
    if (repaired) affectedConvIds.push(conv.id);
  }

  return affectedConvIds;
}
