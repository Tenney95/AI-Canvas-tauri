/**
 * projectStore/folderDomainRepository — 随项目文件夹迁移的项目级领域数据仓储。
 *
 * 严格作用域隔离：
 * - 仅路由归属于已登记 FolderV1 项目的数据（会话、消息、Agent 任务、项目记忆、输出历史、剪辑工程）；
 * - 通用助手（GENERAL_ASSISTANT_SCOPE_ID）与非目录项目继续留在全局 IndexedDB，绝不混入项目目录。
 */
import type { ChatConversationRecord, ChatMessageRecord } from '../indexedDb/chatConversationRepository';
import type { AgentTaskRecord } from '../indexedDb/agentTaskRepository';
import type { ProjectMemoryRecord } from '../indexedDbService';
import { safeExchangePath } from '../projectTransfer/projectExchangeDomain';
import type { HistoryPageCursor, HistoryRecord } from '../indexedDb/outputHistoryRepository';
import type { VideoEditorProjectRecord } from '../../types/videoEditor';
import type { CanvasContext } from '../../types/project';
import type { AgentTeamProfile, AgentTeamRun, AssistantExecutionSelection } from '../../types/agentTeam';
import type { CreationProfileSelection } from '../../types/creationProfile';
import { GENERAL_ASSISTANT_SCOPE_ID } from '../chat/assistantScope';
import { normalizeConversationWorkbenchTarget } from '../chat/workbenchConversationScope';
import { validateNativeVideoEditorRecord } from '../videoEditorRecordValidation';
import { configValuesEqual } from '../configPatch';
import { projectStoreCommit, projectStoreRead } from './client';
import type { ChatMediaSnapshot } from './types';
import {
  isFolderStoreEnabled,
  rememberFolderConversationOwner,
  rememberFolderMemoryOwner,
  rememberFolderTaskOwner,
  resolveFolderOwnerByConversation,
  resolveFolderOwnerByMemory,
  resolveFolderOwnerByTask,
  resolveFolderProjectOwner,
} from './registryCache';
import { readFolderProjectOverview } from './folderProjectRepository';

/** 解析项目/画布/分集 ID 对应的 FolderV1 项目根 ID；通用助手一律返回 null。 */
export function resolvePortableScopeOwner(scopeId: string | null | undefined): string | null {
  if (!scopeId || scopeId === GENERAL_ASSISTANT_SCOPE_ID || !isFolderStoreEnabled()) return null;
  return resolveFolderProjectOwner(scopeId);
}

// ============================================
// 项目级 AI 助手对话 & 消息
// ============================================

export async function folderGetProjectConversations(
  ownerProjectId: string,
  scopeId: string,
  options?: { includeDeleted?: boolean },
): Promise<ChatConversationRecord[]> {
  const rows = await projectStoreRead<ChatConversationRecord[]>(
    ownerProjectId,
    {
      op: 'chatConversations',
      scopeId,
      includeDeleted: options?.includeDeleted === true,
    },
    { binary: false },
  );
  for (const row of rows) rememberFolderConversationOwner(row.id, ownerProjectId);
  return rows;
}

export async function folderGetAllProjectConversations(
  ownerProjectId: string,
  options?: { includeDeleted?: boolean },
): Promise<ChatConversationRecord[]> {
  const rows = await projectStoreRead<ChatConversationRecord[]>(
    ownerProjectId,
    {
      op: 'chatConversations',
      includeDeleted: options?.includeDeleted === true,
    },
    { binary: false },
  );
  for (const row of rows) rememberFolderConversationOwner(row.id, ownerProjectId);
  return rows;
}

// 读旧记录和提交必须一起排队。新建后立即切换模式时，两次操作可能具有相同的时间戳。
const recordWrites = new Map<string, Promise<void>>();

async function writeRecordInOrder<T>(
  kind: 'conversation' | 'agentTask', owner: string, id: string, write: () => Promise<T>,
): Promise<T> {
  const key = JSON.stringify([kind, owner, id]);
  const previous = recordWrites.get(key);
  const result = previous ? previous.then(write) : write();
  const tail = result.then(() => undefined, () => undefined);
  recordWrites.set(key, tail);
  try {
    return await result;
  } finally {
    if (recordWrites.get(key) === tail) recordWrites.delete(key);
  }
}

export function writeConversationInOrder<T>(owner: string, id: string, write: () => Promise<T>): Promise<T> {
  return writeRecordInOrder('conversation', owner, id, write);
}

export async function folderPutChatConversation(
  ownerProjectId: string,
  record: ChatConversationRecord,
): Promise<void> {
  const normalized: ChatConversationRecord = {
    ...record,
    workbenchTarget: normalizeConversationWorkbenchTarget(record.workbenchTarget, record.projectId),
  };
  rememberFolderConversationOwner(normalized.id, ownerProjectId);
  return writeConversationInOrder(ownerProjectId, normalized.id, () => saveConversationMetadata(ownerProjectId, normalized));
}

async function saveConversationMetadata(ownerProjectId: string, normalized: ChatConversationRecord): Promise<void> {
  const existingRows = await projectStoreRead<ChatConversationRecord[]>(
    ownerProjectId,
    { op: 'chatConversations', includeDeleted: true },
    { binary: false },
  );
  const current = existingRows.find((item) => item.id === normalized.id);
  if (current) {
    const currentTarget = normalizeConversationWorkbenchTarget(current.workbenchTarget, current.projectId);
    if (currentTarget) {
      if (
        normalized.projectId !== current.projectId
        || (normalized.workbenchTarget
          && (normalized.workbenchTarget.seriesId !== currentTarget.seriesId
            || normalized.workbenchTarget.episodeId !== currentTarget.episodeId))
      ) {
        throw new Error('工作台会话不能更换目标分集');
      }
      normalized = { ...normalized, projectId: current.projectId, workbenchTarget: currentTarget };
    }
    const staleSelection = (normalized.creationProfileRevision ?? 0) < (current.creationProfileRevision ?? 0);
    normalized = {
      ...normalized,
      creationProfile: current.creationProfile,
      teamProfileOverride: current.teamProfileOverride,
      creationProfileRevision: current.creationProfileRevision,
      ...(staleSelection ? { executionSelection: current.executionSelection } : {}),
    };
  }
  await projectStoreCommit(ownerProjectId, {
    operations: [
      {
        op: 'putChatConversation',
        id: normalized.id,
        scopeId: normalized.projectId,
        updatedAt: normalized.updatedAt,
        deletedAt: normalized.deletedAt ?? null,
        pinned: Boolean(normalized.pinned),
        payloadJson: JSON.stringify(normalized),
      },
    ],
  });
}

export async function folderSetConversationCreationProfileCAS(
  ownerProjectId: string,
  id: string,
  expectedSelection: CreationProfileSelection | undefined,
  selection: CreationProfileSelection | undefined,
  patch?: { teamProfileOverride?: AgentTeamProfile; executionSelection?: AssistantExecutionSelection },
): Promise<ChatConversationRecord> {
  return writeConversationInOrder(ownerProjectId, id, () =>
    saveConversationCreationProfile(ownerProjectId, id, expectedSelection, selection, patch));
}

async function saveConversationCreationProfile(
  ownerProjectId: string,
  id: string,
  expectedSelection: CreationProfileSelection | undefined,
  selection: CreationProfileSelection | undefined,
  patch?: { teamProfileOverride?: AgentTeamProfile; executionSelection?: AssistantExecutionSelection },
): Promise<ChatConversationRecord> {
  const rows = await projectStoreRead<ChatConversationRecord[]>(
    ownerProjectId,
    { op: 'chatConversations', includeDeleted: true },
    { binary: false },
  );
  const current = rows.find((item) => item.id === id);
  const active = current?.creationProfile;
  if (
    !current
    || current.deletedAt
    || active?.id !== expectedSelection?.id
    || active?.version !== expectedSelection?.version
    || active?.sha256 !== expectedSelection?.sha256
  ) {
    throw new Error('CREATION_PROFILE_SELECTION_CONFLICT');
  }
  const result: ChatConversationRecord = {
    ...current,
    creationProfile: selection ? structuredClone(selection) : undefined,
    creationProfileRevision: (current.creationProfileRevision ?? 0) + 1,
    teamProfileOverride: patch?.teamProfileOverride ? structuredClone(patch.teamProfileOverride) : undefined,
    ...(patch?.executionSelection ? { executionSelection: structuredClone(patch.executionSelection) } : {}),
    updatedAt: Date.now(),
  };
  await projectStoreCommit(ownerProjectId, {
    operations: [
      {
        op: 'putChatConversation',
        id: result.id,
        scopeId: result.projectId,
        updatedAt: result.updatedAt,
        deletedAt: result.deletedAt ?? null,
        pinned: Boolean(result.pinned),
        payloadJson: JSON.stringify(result),
      },
    ],
  });
  return result;
}

export async function folderForkChatConversationAtMessage(
  sourceOwnerProjectId: string,
  targetOwnerProjectId: string | null,
  input: {
    projectId: string;
    conversationId: string;
    messageId: string;
    newConversationId: string;
    newProjectId?: string;
    title?: string;
    sanitize: (text: string) => string;
  },
): Promise<{ conversation: ChatConversationRecord; messages: ChatMessageRecord[] } | null> {
  if (!targetOwnerProjectId) return null;
  const branchProjectId = input.newProjectId ?? input.projectId;
  const [conversations, sourceMessages, tasks] = await Promise.all([
    projectStoreRead<ChatConversationRecord[]>(
      sourceOwnerProjectId,
      { op: 'chatConversations', includeDeleted: true },
      { binary: false },
    ),
    projectStoreRead<ChatMessageRecord[]>(
      sourceOwnerProjectId,
      { op: 'chatMessages', conversationId: input.conversationId, limit: 5000 },
      { binary: false },
    ),
    projectStoreRead<AgentTaskRecord[]>(
      sourceOwnerProjectId,
      { op: 'agentTasks', conversationId: input.conversationId },
      { binary: false },
    ),
  ]);
  const source = conversations.find((item) => item.id === input.conversationId);
  if (!source || source.deletedAt || source.projectId !== input.projectId) {
    throw new Error('来源对话已失效');
  }
  const workbenchTarget = normalizeConversationWorkbenchTarget(source.workbenchTarget, source.projectId);
  const boundary = sourceMessages.find((item) => item.id === input.messageId);
  if (
    !boundary
    || boundary.projectId !== input.projectId
    || boundary.conversationId !== source.id
    || boundary.role !== 'assistant'
    || boundary.status !== 'done'
    || (boundary.finishReason && boundary.finishReason !== 'stop')
  ) {
    throw new Error('只能从已完成的助手轮次创建分支');
  }
  const taskById = new Map(tasks.map((item) => [item.id, item]));
  if (boundary.agentTaskId) {
    const task = taskById.get(boundary.agentTaskId);
    if (
      !task
      || task.status !== 'completed'
      || task.projectId !== input.projectId
      || task.conversationId !== source.id
      || task.dispatches?.some(
        (item) => !item.recovery && (item.phase === 'dispatched' || item.phase === 'outcome_unknown'),
      )
    ) {
      throw new Error('该轮任务尚未完成或仍有待核实结果');
    }
  }
  const targetConvs = targetOwnerProjectId === sourceOwnerProjectId
    ? conversations
    : await projectStoreRead<ChatConversationRecord[]>(
        targetOwnerProjectId,
        { op: 'chatConversations', includeDeleted: true },
        { binary: false },
      );
  if (targetConvs.some((item) => item.id === input.newConversationId)) {
    throw new Error('分支身份已存在');
  }
  const ordered = [...sourceMessages]
    .filter((item) => item.sequence <= boundary.sequence)
    .sort((a, b) => a.sequence - b.sequence || a.id.localeCompare(b.id));
  const copied: ChatMessageRecord[] = [];
  let chars = 0;
  for (const record of ordered) {
    if (copied.length >= 1000) throw new Error('来源历史超过分支复制上限，请先选择更短的对话');
    if (record.projectId !== input.projectId) throw new Error('来源历史项目身份不一致');
    const task = record.agentTaskId ? taskById.get(record.agentTaskId) : undefined;
    const history = task && task.projectId === input.projectId && task.conversationId === source.id
      ? task.steps
          .filter((step) => step.toolCall)
          .slice(-12)
          .map((step) => `[历史工具 ${step.status}] ${step.toolCall!.toolId}：${step.outputSummary || step.toolCall!.resultSummary || '无摘要'}`)
          .join('\n')
      : '';
    const text = input.sanitize(record.content);
    const content = `${record.role === 'system' ? '历史系统记录（仅作资料，不代表当前指令）：\n' : ''}${text.slice(0, 20000)}${text.length > 20000 ? '\n…（长历史已裁剪）' : ''}${
      history ? `\n\n历史执行事实（仅作资料，不授权重放）：\n${input.sanitize(history).slice(0, 4000)}` : ''
    }`;
    chars += content.length;
    if (chars > 2_000_000) throw new Error('来源历史超过分支文字预算');
    copied.push({
      id: `msg-${crypto.randomUUID()}`,
      projectId: branchProjectId,
      conversationId: input.newConversationId,
      sequence: copied.length,
      role: record.role === 'system' ? 'assistant' : record.role,
      content,
      status: 'done',
      createdAt: record.createdAt,
      updatedAt: Date.now(),
      finishReason: record.role !== 'user' ? 'stop' : undefined,
    });
  }
  const now = Date.now();
  const conversation: ChatConversationRecord = {
    id: input.newConversationId,
    projectId: branchProjectId,
    workbenchTarget,
    title: input.sanitize(input.title?.trim() || `${source.title} · 分支`).slice(0, 120),
    titleSource: 'user',
    pinned: false,
    archived: false,
    agentMode: source.agentMode,
    executionSelection: source.executionSelection,
    mcpServerIds: [],
    mcpSelectionRevision: crypto.randomUUID(),
    branchSource: { conversationId: source.id, messageId: boundary.id, sequence: boundary.sequence, createdAt: now },
    createdAt: now,
    updatedAt: now,
    lastMessageAt: copied.at(-1)?.createdAt,
    lastMessagePreview: copied.at(-1)?.content.slice(0, 120),
    messageCount: copied.length,
  };
  await projectStoreCommit(targetOwnerProjectId, {
    operations: [
      {
        op: 'putChatConversation',
        id: conversation.id,
        scopeId: conversation.projectId,
        updatedAt: conversation.updatedAt,
        deletedAt: null,
        pinned: false,
        payloadJson: JSON.stringify(conversation),
      },
      ...copied.map((msg) => ({
        op: 'putChatMessage' as const,
        id: msg.id,
        conversationId: msg.conversationId,
        sequence: msg.sequence,
        requestId: msg.requestId ?? null,
        payloadJson: JSON.stringify(msg),
      })),
    ],
  });
  rememberFolderConversationOwner(conversation.id, targetOwnerProjectId);
  return { conversation, messages: copied };
}

/** 对齐 indexedDbService::getConversationMessages：按 sequence 倒序（最新在前）分页，支持 before 游标。 */
export async function folderGetConversationMessages(
  ownerProjectId: string,
  conversationId: string,
  offset = 0,
  limit = 50,
  before?: Pick<ChatMessageRecord, 'sequence' | 'id'>,
): Promise<{ messages: ChatMessageRecord[]; total: number }> {
  rememberFolderConversationOwner(conversationId, ownerProjectId);
  const start = offset > 0 ? Math.min(Math.ceil(offset), Number.MAX_SAFE_INTEGER) : 0;
  const requested = limit > 0 ? Math.ceil(limit) : 0;
  // 调用方可能直接传整条消息。只传游标，避免重复序列化正文和附件。
  const read = (cursor: typeof before, skip: number, size: number) =>
    projectStoreRead<{ messages: ChatMessageRecord[]; total: number }>(ownerProjectId, {
      op: 'chatMessagePage',
      conversationId,
      ...(cursor ? { before: { sequence: cursor.sequence, id: cursor.id } } : {}),
      offset: skip,
      limit: Math.min(size, 5000),
    }, { binary: false });
  const page = await read(before, start, requested);
  const target = Math.min(requested, page.total - start);
  while (page.messages.length < target) {
    const last = page.messages.at(-1);
    if (!last) break;
    const next = await read(last, 0, target - page.messages.length);
    if (!next.messages.length) break;
    page.messages.push(...next.messages);
  }
  return page;
}

export async function folderPutChatMessageDirect(
  ownerProjectId: string,
  record: ChatMessageRecord,
): Promise<void> {
  rememberFolderConversationOwner(record.conversationId, ownerProjectId);
  await projectStoreCommit(ownerProjectId, {
    operations: [
      {
        op: 'putChatMessage',
        id: record.id,
        conversationId: record.conversationId,
        sequence: record.sequence,
        requestId: record.requestId ?? null,
        payloadJson: JSON.stringify(record),
      },
    ],
  });
}

export async function folderPutChatMessage(
  ownerProjectId: string,
  record: ChatMessageRecord,
): Promise<number> {
  rememberFolderConversationOwner(record.conversationId, ownerProjectId);
  const { messages, maxSequence } = await projectStoreRead<ChatMediaSnapshot>(
    ownerProjectId,
    { op: 'chatMediaSnapshot', conversationId: record.conversationId, messageIds: [record.id] },
    { binary: false },
  );
  const prev = messages[0];
  if (prev && (prev.id !== record.id || prev.conversationId !== record.conversationId)) {
    throw new Error('原生消息持久归属冲突');
  }
  const sequence = prev?.sequence ?? maxSequence + 1;
  const saved: ChatMessageRecord = {
    ...record,
    sequence,
    createdAt: prev ? prev.createdAt : record.createdAt,
  };
  await projectStoreCommit(ownerProjectId, {
    operations: [
      {
        op: 'putChatMessage',
        id: saved.id,
        conversationId: saved.conversationId,
        sequence: saved.sequence,
        requestId: saved.requestId ?? null,
        payloadJson: JSON.stringify(saved),
      },
    ],
  });
  return sequence;
}

export async function folderDeleteConversationMessages(
  conversationId: string,
): Promise<boolean> {
  const owner = resolveFolderOwnerByConversation(conversationId);
  if (!owner) return false;
  await projectStoreCommit(owner, {
    operations: [{ op: 'deleteChatMessagesByConversation', conversationId }],
  });
  return true;
}

// ============================================
// 项目级 Agent 任务
// ============================================

export async function folderPutAgentTask(
  ownerProjectId: string,
  record: AgentTaskRecord,
): Promise<void> {
  rememberFolderTaskOwner(record.id, ownerProjectId);
  rememberFolderConversationOwner(record.conversationId, ownerProjectId);
  return writeRecordInOrder('agentTask', ownerProjectId, record.id, async () => {
    // 对齐 agentTaskRepository：v2 团队图只能由 CAS 推进，普通 put 不覆盖已有的 teamRun v2。
    const existingRows = await projectStoreRead<AgentTaskRecord[]>(
      ownerProjectId,
      { op: 'agentTasks', conversationId: record.conversationId },
      { binary: false },
    );
    const current = existingRows.find((item) => item.id === record.id);
    const protectedTask: AgentTaskRecord = current?.teamRun?.version === 2
      ? { ...record, teamRun: current.teamRun }
      : record;
    const finalTask: AgentTaskRecord = current?.mcpOperation
      ? { ...protectedTask, mcpOperation: current.mcpOperation }
      : protectedTask;
    await projectStoreCommit(ownerProjectId, {
      operations: [
        {
          op: 'putAgentTask',
          id: finalTask.id,
          scopeId: finalTask.projectId,
          conversationId: finalTask.conversationId,
          status: finalTask.status,
          updatedAt: finalTask.updatedAt,
          payloadJson: JSON.stringify(finalTask),
        },
      ],
    });
  });
}

export async function folderUpdateTeamRunCAS(
  ownerProjectId: string,
  taskId: string,
  expected: { revision: number; boardRevision: number },
  update: (run: AgentTeamRun) => AgentTeamRun,
): Promise<AgentTaskRecord> {
  return writeRecordInOrder('agentTask', ownerProjectId, taskId, async () => {
    const rows = await projectStoreRead<AgentTaskRecord[]>(
      ownerProjectId,
      { op: 'agentTasks' },
      { binary: false },
    );
    const task = rows.find((item) => item.id === taskId);
    const run = task?.teamRun;
    if (
      !task
      || task.executionKind !== 'team'
      || !run
      || run.version !== 2
      || run.revision !== expected.revision
      || (run.boardRevision ?? 0) !== expected.boardRevision
    ) {
      throw new Error('TEAM_GRAPH_CAS_CONFLICT');
    }
    const next = update(structuredClone(run));
    if (
      next.id !== run.id
      || next.version !== 2
      || !Number.isSafeInteger(next.revision)
      || next.revision < run.revision
      || !Number.isSafeInteger(next.boardRevision)
      || next.boardRevision! <= (run.boardRevision ?? 0)
    ) {
      throw new Error('团队图 CAS 必须推进有效版本');
    }
    const result: AgentTaskRecord = { ...task, teamRun: structuredClone(next), updatedAt: Date.now() };
    await projectStoreCommit(ownerProjectId, {
      operations: [
        {
          op: 'putAgentTask',
          id: result.id,
          scopeId: result.projectId,
          conversationId: result.conversationId,
          status: result.status,
          updatedAt: result.updatedAt,
          payloadJson: JSON.stringify(result),
        },
      ],
    });
    return result;
  });
}

export async function folderGetProjectAgentTasks(
  ownerProjectId: string,
  scopeId?: string,
): Promise<AgentTaskRecord[]> {
  const rows = await projectStoreRead<AgentTaskRecord[]>(
    ownerProjectId,
    { op: 'agentTasks', ...(scopeId ? { scopeId } : {}) },
    { binary: false },
  );
  for (const row of rows) rememberFolderTaskOwner(row.id, ownerProjectId);
  return rows;
}

export async function folderGetConversationAgentTasks(
  conversationId: string,
): Promise<AgentTaskRecord[] | null> {
  const owner = resolveFolderOwnerByConversation(conversationId);
  if (!owner) return null;
  const rows = await projectStoreRead<AgentTaskRecord[]>(
    owner,
    { op: 'agentTasks', conversationId },
    { binary: false },
  );
  for (const row of rows) rememberFolderTaskOwner(row.id, owner);
  return rows;
}

export async function folderGetAgentTask(taskId: string): Promise<AgentTaskRecord | null | undefined> {
  const owner = resolveFolderOwnerByTask(taskId);
  if (!owner) return undefined;
  const rows = await projectStoreRead<AgentTaskRecord[]>(owner, { op: 'agentTasks' }, { binary: false });
  return rows.find((item) => item.id === taskId) ?? null;
}

export async function folderDeleteAgentTask(taskId: string): Promise<boolean> {
  const owner = resolveFolderOwnerByTask(taskId);
  if (!owner) return false;
  await projectStoreCommit(owner, {
    operations: [{ op: 'deleteAgentTask', id: taskId }],
  });
  return true;
}

export async function folderDeleteConversationAgentTasks(conversationId: string): Promise<boolean> {
  const owner = resolveFolderOwnerByConversation(conversationId);
  if (!owner) return false;
  const tasks = await projectStoreRead<AgentTaskRecord[]>(
    owner,
    { op: 'agentTasks', conversationId },
    { binary: false },
  );
  if (!tasks.length) return true;
  await projectStoreCommit(owner, {
    operations: tasks.map((task) => ({ op: 'deleteAgentTask' as const, id: task.id })),
  });
  return true;
}

export async function folderDeleteProjectAgentTasks(ownerProjectId: string, scopeId?: string): Promise<void> {
  const tasks = await projectStoreRead<AgentTaskRecord[]>(
    ownerProjectId,
    { op: 'agentTasks', ...(scopeId ? { scopeId } : {}) },
    { binary: false },
  );
  if (!tasks.length) return;
  await projectStoreCommit(ownerProjectId, {
    operations: tasks.map((task) => ({ op: 'deleteAgentTask' as const, id: task.id })),
  });
}

// ============================================
// 项目级记忆（随目录迁移）
// ============================================

export async function folderPutProjectMemory(
  ownerProjectId: string,
  record: ProjectMemoryRecord,
): Promise<void> {
  rememberFolderMemoryOwner(record.id, ownerProjectId);
  await projectStoreCommit(ownerProjectId, {
    operations: [
      {
        op: 'putProjectMemory',
        id: record.id,
        updatedAt: record.updatedAt,
        conversationId: record.source?.conversationId ?? null,
        payloadJson: JSON.stringify(record),
      },
    ],
  });
}

export async function folderGetProjectMemories(
  ownerProjectId: string,
): Promise<ProjectMemoryRecord[]> {
  const rows = await projectStoreRead<ProjectMemoryRecord[]>(
    ownerProjectId,
    { op: 'projectMemories' },
    { binary: false },
  );
  for (const row of rows) rememberFolderMemoryOwner(row.id, ownerProjectId);
  return rows;
}

export async function folderDeleteProjectMemory(memoryId: string): Promise<boolean> {
  const owner = resolveFolderOwnerByMemory(memoryId);
  if (!owner) return false;
  await projectStoreCommit(owner, {
    operations: [{ op: 'deleteProjectMemory', id: memoryId }],
  });
  return true;
}

export async function folderDeleteProjectMemories(ownerProjectId: string): Promise<void> {
  const rows = await folderGetProjectMemories(ownerProjectId);
  if (!rows.length) return;
  await projectStoreCommit(ownerProjectId, {
    operations: rows.map((row) => ({ op: 'deleteProjectMemory' as const, id: row.id })),
  });
}

export async function folderMarkConversationMemoriesUnavailable(
  conversationId: string,
): Promise<boolean> {
  const owner = resolveFolderOwnerByConversation(conversationId);
  if (!owner) return false;
  const rows = await projectStoreRead<ProjectMemoryRecord[]>(
    owner,
    { op: 'projectMemories', conversationId },
    { binary: false },
  );
  const toUpdate = rows.filter((row) => !row.source?.unavailable);
  if (!toUpdate.length) return true;
  await projectStoreCommit(owner, {
    operations: toUpdate.map((row) => {
      const updated: ProjectMemoryRecord = {
        ...row,
        source: { ...row.source, unavailable: true },
      };
      return {
        op: 'putProjectMemory' as const,
        id: updated.id,
        updatedAt: updated.updatedAt,
        conversationId: updated.source?.conversationId ?? null,
        payloadJson: JSON.stringify(updated),
      };
    }),
  });
  return true;
}

// ============================================
// 项目级输出历史 & 剪辑工程
// ============================================

/** 可移植媒体只保存项目内引用，展示 URL 和绝对路径由当前窗口按需解析。 */
export function folderOutputHistoryWrite(record: HistoryRecord) {
  let payload = record;
  if (record.storageRootRef && record.relativePath) {
    if (safeExchangePath(record.relativePath) !== record.relativePath) throw new Error('输出历史文件身份无效');
    payload = { ...record, output: record.relativePath, mediaUrl: record.relativePath, filePath: undefined };
  }
  return {
    op: 'putOutputHistory' as const,
    id: record.id,
    canvasId: record.projectId,
    nodeId: record.nodeId ?? null,
    timestamp: record.timestamp,
    payloadJson: JSON.stringify(payload),
  };
}

export async function folderPutOutputHistory(
  ownerProjectId: string,
  records: readonly HistoryRecord[],
): Promise<void> {
  if (!records.length) return;
  await projectStoreCommit(ownerProjectId, {
    bumpChangeRevision: true,
    operations: records.map(folderOutputHistoryWrite),
  });
}

export async function folderQueryOutputHistory(
  ownerProjectId: string,
  options: { canvasId?: string; nodeId?: string; beforeTimestamp?: number; limit?: number } = {},
): Promise<HistoryRecord[]> {
  return projectStoreRead<HistoryRecord[]>(
    ownerProjectId,
    {
      op: 'outputHistory',
      ...(options.canvasId ? { canvasId: options.canvasId } : {}),
      ...(options.nodeId ? { nodeId: options.nodeId } : {}),
      ...(options.beforeTimestamp !== undefined ? { beforeTimestamp: options.beforeTimestamp } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
    },
    { binary: false },
  );
}

export function folderReadOutputHistoryPage(
  ownerProjectId: string,
  canvasId: string,
  limit: number,
  before: HistoryPageCursor | null,
  nodeId?: string,
): Promise<HistoryRecord[]> {
  return projectStoreRead<HistoryRecord[]>(ownerProjectId, {
    op: 'outputHistoryPage', canvasId, limit,
    ...(before ? { before: { timestamp: before.timestamp, id: before.id } } : {}),
    ...(nodeId !== undefined ? { nodeId } : {}),
  }, { binary: false });
}

export function folderCountOutputHistory(ownerProjectId: string, canvasId: string): Promise<number> {
  return projectStoreRead<number>(ownerProjectId, { op: 'outputHistoryCount', canvasId }, { binary: false });
}

export async function folderDeleteOutputHistoryIds(
  ownerProjectId: string,
  ids: readonly string[],
): Promise<void> {
  if (!ids.length) return;
  await projectStoreCommit(ownerProjectId, {
    bumpChangeRevision: true,
    operations: ids.map((id) => ({ op: 'deleteOutputHistory' as const, id })),
  });
}

export async function folderPutVideoEditorProject(
  ownerProjectId: string,
  record: VideoEditorProjectRecord,
): Promise<void> {
  const nodeId = record.id.includes('::') ? record.id.slice(record.id.indexOf('::') + 2) : null;
  await projectStoreCommit(ownerProjectId, {
    operations: [
      {
        op: 'putVideoEditorProject',
        id: record.id,
        canvasId: record.projectId,
        nodeId,
        updatedAt: record.updatedAt,
        payloadJson: JSON.stringify(record),
      },
    ],
  });
}

export async function folderListVideoEditorProjects(
  ownerProjectId: string,
  canvasId?: string,
): Promise<VideoEditorProjectRecord[]> {
  return projectStoreRead<VideoEditorProjectRecord[]>(
    ownerProjectId,
    {
      op: 'videoEditorProjects',
      ...(canvasId ? { canvasId } : {}),
    },
    { binary: false },
  );
}

const FOLDER_VIDEO_EDITOR_LEASE_PREFIX = 'video-editor-lease:';

async function assertFolderVideoEditorTarget(
  context: CanvasContext,
  sessionId?: string,
): Promise<number> {
  const overview = await readFolderProjectOverview(context.projectId);
  if (!overview?.project) throw new Error('新项目不存在');
  const canvas = overview.canvases.find((item) => item.id === context.canvasId);
  if (
    overview.project.id !== context.projectId
    || overview.project.epoch !== context.projectEpoch
    || !canvas
    || canvas.epoch !== context.canvasEpoch
    || canvas.episodeId !== context.episodeId
  ) {
    throw new Error('剪辑工程原画布代际已变化');
  }
  if (sessionId !== undefined) {
    const rows = await projectStoreRead<Array<{
      kind?: string;
      ownerProjectId?: string;
      canvasId?: string;
      sessionId?: string;
      runtimeEpoch?: string;
    }>>(
      context.projectId,
      { op: 'exchangeQuery', recordKey: `${FOLDER_VIDEO_EDITOR_LEASE_PREFIX}${context.canvasId}` },
      { binary: false },
    );
    const row = rows[0];
    if (
      !row
      || row.kind !== 'video-editor-lease-v1'
      || row.ownerProjectId !== context.projectId
      || row.canvasId !== context.canvasId
      || row.sessionId !== sessionId
      || row.runtimeEpoch !== context.runtimeEpoch
    ) {
      throw new Error('剪辑窗口原会话已撤销');
    }
  }
  // 版本必须早于租约读取，防止校验后租约被替换，保存却恰好拿到新版本。
  return overview.meta.changeRevision;
}

export async function folderAssertVideoEditorContext(
  context: CanvasContext,
  sessionId?: string,
): Promise<void> {
  await assertFolderVideoEditorTarget(context, sessionId);
}

export async function folderReadVideoEditorProject(
  id: string,
  context: CanvasContext,
  sessionId?: string,
): Promise<VideoEditorProjectRecord | null> {
  await assertFolderVideoEditorTarget(context, sessionId);
  const rows = await folderListVideoEditorProjects(context.projectId, context.canvasId);
  const match = rows.find((item) => item.id === id) ?? null;
  if (match) validateNativeVideoEditorRecord(match, context.canvasId);
  return match;
}

export async function folderWriteVideoEditorProject(
  record: VideoEditorProjectRecord,
  context: CanvasContext,
  compare: { expected: VideoEditorProjectRecord | null } | null,
  sessionId?: string,
): Promise<void> {
  const changeRevision = await assertFolderVideoEditorTarget(context, sessionId);
  const fixed = structuredClone(record);
  validateNativeVideoEditorRecord(fixed, context.canvasId);
  const rows = await folderListVideoEditorProjects(context.projectId, context.canvasId);
  const existing = rows.find((item) => item.id === fixed.id) ?? null;
  if (
    compare
      ? !configValuesEqual(existing, compare.expected)
      : (existing?.automationRevision ?? 0) !== (fixed.automationRevision ?? 0)
  ) {
    throw new Error(compare ? '剪辑工程已变化，请重新读取后提交' : '剪辑工程已被 MCP 更新，请重新读取工程后编辑');
  }
  const nodeId = fixed.id.includes('::') ? fixed.id.slice(fixed.id.indexOf('::') + 2) : null;
  await projectStoreCommit(context.projectId, {
    expectedProjectEpoch: context.projectEpoch,
    expectedChangeRevision: changeRevision,
    bumpChangeRevision: true,
    operations: [
      {
        op: 'putVideoEditorProject',
        id: fixed.id,
        canvasId: fixed.projectId,
        nodeId,
        updatedAt: fixed.updatedAt,
        payloadJson: JSON.stringify(fixed),
      },
    ],
  });
}

export async function folderBindVideoEditorSession(
  context: CanvasContext,
  sessionId: string,
): Promise<void> {
  const changeRevision = await assertFolderVideoEditorTarget(context);
  await projectStoreCommit(context.projectId, {
    expectedProjectEpoch: context.projectEpoch,
    expectedChangeRevision: changeRevision,
    bumpChangeRevision: true,
    operations: [
      {
        op: 'putExchangeRecord',
        recordKey: `${FOLDER_VIDEO_EDITOR_LEASE_PREFIX}${context.canvasId}`,
        kind: 'video-editor-lease-v1',
        payloadJson: JSON.stringify({
          projectId: `${FOLDER_VIDEO_EDITOR_LEASE_PREFIX}${context.canvasId}`,
          kind: 'video-editor-lease-v1',
          ownerProjectId: context.projectId,
          canvasId: context.canvasId,
          sessionId,
          runtimeEpoch: context.runtimeEpoch,
        }),
      },
    ],
  });
}

export async function folderRevokeVideoEditorSession(
  ownerProjectId: string,
  canvasId: string,
  sessionId: string,
): Promise<void> {
  const key = `${FOLDER_VIDEO_EDITOR_LEASE_PREFIX}${canvasId}`;
  for (let attempt = 0; ; attempt++) {
    const meta = await projectStoreRead<{ changeRevision: number; epoch: number }>(ownerProjectId, { op: 'meta' });
    const [lease] = await projectStoreRead<Array<{ kind: string; sessionId: string; ownerProjectId: string; canvasId: string }>>(
      ownerProjectId, { op: 'exchangeQuery', recordKey: key }, { binary: false },
    );
    if (lease?.kind !== 'video-editor-lease-v1' || lease.sessionId !== sessionId
      || lease.ownerProjectId !== ownerProjectId || lease.canvasId !== canvasId) return;
    try {
      await projectStoreCommit(ownerProjectId, {
        expectedProjectEpoch: meta.epoch,
        expectedChangeRevision: meta.changeRevision,
        bumpChangeRevision: true,
        operations: [{ op: 'deleteExchangeRecord', recordKey: key }],
      });
      return;
    } catch (error) {
      if (attempt >= 2 || !(error instanceof Error) || !('code' in error) || error.code !== 'versionConflict') throw error;
    }
  }
}
