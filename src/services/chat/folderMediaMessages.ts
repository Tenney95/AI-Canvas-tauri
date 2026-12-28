/** 目录会话按项目版本提交原消息、候选、消息槽及投影收据。冲突只重算未提交的本地操作。 */
import type { ChatConversationRecord, ChatMessageRecord } from '../indexedDb/chatConversationRepository';
import { openDB, STORE_METADATA } from '../indexedDb/schema';
import { mediaUpgradeForScope } from '../projectStore/mediaMigration';
import { projectStoreCommit, projectStoreRead } from '../projectStore/client';
import { writeConversationInOrder } from '../projectStore/folderDomainRepository';
import type { FolderProjectOverview } from '../projectStore/folderProjectRepository';
import { ensureFolderRegistryLoaded, getActiveFolderProjectId, isFolderStoreEnabled, isRegisteredFolderProject,
  rememberFolderConversationOwner, resolveFolderOwnerByConversation, resolveFolderProjectOwner } from '../projectStore/registryCache';
import type { ChatMediaSnapshot, ProjectMetaSnapshot, ProjectWriteOp } from '../projectStore/types';
import { isRegisteredNativeConversationAlias } from './conversationProjectScope';

export const nativeMediaSlotKey = (messageId: string) => `native-media-message-slot:${encodeURIComponent(messageId)}`;
const category = 'native-media-message';

export interface MediaMessageStore {
  conversation?: ChatConversationRecord;
  messages: (ChatMessageRecord | undefined)[];
  getMetadata(key: string): Promise<unknown>;
  addMetadata(row: { id: string; kind: string; [field: string]: unknown }): void;
  putMessage(row: ChatMessageRecord, insertOnly?: boolean): void;
  putConversation(row: ChatConversationRecord): void;
}

export interface FolderMediaMessages extends MediaMessageStore {
  maxSequence: number;
  messageCount: number;
  projectEpoch: number;
  canvases: FolderProjectOverview['canvases'];
}

export async function folderMessageOwner(scope: string, conversationId: string) {
  if (!isFolderStoreEnabled()) return null;
  await ensureFolderRegistryLoaded();
  const upgrade = mediaUpgradeForScope(scope);
  if (upgrade) await upgrade;
  const owner = resolveFolderProjectOwner(scope);
  const known = resolveFolderOwnerByConversation(conversationId);
  if (known && ((owner && owner !== known) || scope.startsWith('p2-') && known !== scope)) throw new Error('原生消息持久归属冲突');
  return owner ?? known;
}

// 槽的逻辑 ID 沿用 IDB；URI 编码会把合法消息 ID 展开到超过 SQLite 接口的 256 字节上限。
async function metadataKey(id: string): Promise<string> {
  if (id.length <= 256) return id;
  const { sha256Hex } = await import('../fs/projectFiles');
  return 'native-media-message-sha256:' + await sha256Hex(new TextEncoder().encode(id));
}

type Metadata = { id: string; kind: string; projectId?: string; conversationId?: string; binding?: { ownerProjectId?: string } };
async function readMetadata(owner: string, id: string, migrated: boolean) {
  const key = await metadataKey(id);
  const rows = await projectStoreRead<Array<{ key: string; category: string; payload: Metadata }>>(owner, { op: 'projectKv', key });
  if (rows.length) {
    const [row] = rows;
    if (rows.length !== 1 || row.key !== key || row.category !== category || row.payload?.id !== id) {
      throw new Error('原生消息收据身份冲突');
    }
    return row.payload;
  }
  if (!migrated) return;
  // 已升级的旧项目保留原消息槽，避免把用户曾删除的产物作为新消息补写。
  const db = await openDB();
  const prior = await new Promise<Metadata | undefined>((resolve, reject) => {
    const request = db.transaction(STORE_METADATA).objectStore(STORE_METADATA).get(id);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  if (!prior || prior.id !== id) return;
  return prior.binding?.ownerProjectId === owner || prior.projectId === owner
    || prior.projectId && (resolveFolderProjectOwner(prior.projectId) === owner || isRegisteredNativeConversationAlias(owner, prior.projectId)) ? prior : undefined;
}

const queues = new Map<string, Promise<void>>();
export async function runFolderMediaMessages<T>(owner: string, conversationId: string, messageIds: string[],
  work: (tx: FolderMediaMessages) => T | Promise<T>, isCurrent: () => boolean = () => true, readonly = false): Promise<T> {
  if (readonly) return transact(owner, conversationId, messageIds, work, isCurrent, true);
  // 对话的并发落盘共用项目 changeRevision，按接收顺序排队，避免流式更新相互覆盖。
  const previous = queues.get(owner) ?? Promise.resolve();
  // 同一会话的摘要写入也会推进版本，读取消息快照到提交期间须共用会话队列。
  const current = previous.then(() => writeConversationInOrder(owner, conversationId,
    () => transact(owner, conversationId, messageIds, work, isCurrent, false)));
  const tail = current.then(() => {}, () => {});
  queues.set(owner, tail);
  try { return await current; }
  finally { if (queues.get(owner) === tail) queues.delete(owner); }
}

async function transact<T>(owner: string, conversationId: string, messageIds: string[],
  work: (tx: FolderMediaMessages) => T | Promise<T>, isCurrent: () => boolean, readonly: boolean): Promise<T> {
  const check = () => {
    if (!isCurrent() || !isRegisteredFolderProject(owner) || !readonly && getActiveFolderProjectId() !== owner) {
      throw new Error('原画布已切换，图片回执保留');
    }
  };
  let initialEpoch: number | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    check();
    const { project, meta, canvases } = await projectStoreRead<FolderProjectOverview>(owner, { op: 'projectOverview' });
    if (project?.id !== owner || meta.projectId !== owner || !Number.isSafeInteger(project.epoch)
      || !Number.isSafeInteger(meta.changeRevision) || initialEpoch !== undefined && initialEpoch !== project.epoch) {
      throw new Error('原生消息持久归属冲突');
    }
    initialEpoch = project.epoch;
    const snapshot = await projectStoreRead<ChatMediaSnapshot>(owner, { op: 'chatMediaSnapshot', conversationId, messageIds });
    if (snapshot.changeRevision !== meta.changeRevision) continue;
    const { conversation, messages, maxSequence, messageCount } = snapshot;
    const stored = new Map(messages.map((row) => [row.id, row]));
    if (conversation && conversation.id !== conversationId || stored.size !== messages.length
      || messages.some((row) => !messageIds.includes(row.id)) || !Number.isSafeInteger(maxSequence) || maxSequence < -1
      || !Number.isSafeInteger(messageCount) || messageCount < 0) throw new Error('原生消息快照无效');
    const operations: ProjectWriteOp[] = [];
    const added = new Set<string>();
    const getMetadata = (key: string) => readMetadata(owner, key, !!meta.migratedFromIdbAt);
    check();
    const result = await work({
      conversation: conversation ?? undefined, messages: messageIds.map(id => stored.get(id)),
      maxSequence, messageCount, projectEpoch: project.epoch, canvases, getMetadata,
      putMessage(row, insertOnly) {
        if (!messageIds.includes(row.id) || row.conversationId !== conversationId || insertOnly && stored.has(row.id)
          || !Number.isSafeInteger(row.sequence) || row.sequence < 0) throw new Error('原生消息持久归属冲突');
        operations.push({ op: 'putChatMessage', id: row.id, conversationId, sequence: row.sequence,
          requestId: row.requestId ?? null, payloadJson: JSON.stringify(row) });
      },
      putConversation(row) {
        if (row.id !== conversationId) throw new Error('原生消息持久归属冲突');
        operations.push({ op: 'putChatConversation', id: row.id, scopeId: row.projectId, updatedAt: row.updatedAt,
          deletedAt: row.deletedAt ?? null, pinned: Boolean(row.pinned), payloadJson: JSON.stringify(row) });
      },
      addMetadata(row) {
        if (added.has(row.id)) throw new Error('原生媒体消息槽已被占用');
        added.add(row.id);
        operations.push({ op: 'putProjectKv', key: row.id, category, payloadJson: JSON.stringify(row) });
      },
    });
    if (readonly && operations.length) throw new Error('只读消息快照不能写入');
    const conflicts = await Promise.all([...added].map(getMetadata));
    for (const op of operations) if (op.op === 'putProjectKv') op.key = await metadataKey(op.key);
    check();
    if (readonly || conflicts.some(Boolean)) {
      const latest = await projectStoreRead<ProjectMetaSnapshot>(owner, { op: 'meta' });
      if (latest.projectId !== owner || latest.epoch !== meta.epoch || latest.changeRevision !== snapshot.changeRevision) continue;
      if (conflicts.some(Boolean)) throw new Error('原生媒体消息槽已被占用');
      return result;
    }
    try {
      const receipt = await projectStoreCommit(owner, { expectedProjectEpoch: project.epoch,
        expectedChangeRevision: snapshot.changeRevision, bumpChangeRevision: operations.length > 0, operations });
      if (receipt.projectId !== owner || receipt.projectEpoch !== project.epoch || receipt.changeRevision !== snapshot.changeRevision + Number(!!operations.length)) {
        throw new Error('原生消息提交回执不一致');
      }
    } catch (error) {
      if (attempt < 2 && error instanceof Error && 'code' in error && error.code === 'versionConflict') continue;
      throw error;
    }
    if (conversation || operations.length) rememberFolderConversationOwner(conversationId, owner);
    return result;
  }
  throw new Error('原生消息在保存期间变化');
}
