/**
 * Chat Slice — 对话助手状态管理
 * 管理聊天面板开关、会话列表、消息流、操作日志和 revision 计数
 */
import { MCP_SETTINGS_CONVERSATION_ID } from '../services/mcp/mcpSettingsScope';
import { GENERAL_ASSISTANT_SCOPE_ID } from '../services/chat/assistantScope';
import type { StateCreator } from 'zustand';
import type { AppState } from './useAppStore';
import type {
  ChatConversation,
  ChatImageReference,
  ChatMessage,
  ChatPanelView,
  OperationLog,
} from '../types/chat';
import { AGENT_TERMINAL_STATUSES } from '../types/agent';
import { clearConversationFileGrants } from '../services/chat/fileGrantService';
import { stopConversationAgentTasks } from '../services/chat/agentTaskControl';
import { cancelPendingTeamInvocations } from '../services/chat/teams/teamInvocationService';
import * as chatHistoryService from '../services/chat/chatHistoryService';
import { isConversationInProjectScope, refreshRetiredConversationCanvasIds, resolveConversationProjectScope } from '../services/chat/conversationProjectScope';
import type { AgentTeamProfile, AssistantExecutionSelection } from '../types/agentTeam';
import type { CreationProfileSelection } from '../types/creationProfile';
import { setConversationCreationProfileCAS } from '../services/indexedDbService';
import { captureCreationProfile } from '../services/creationProfiles/creationProfileService';
import { normalizeTeamProfile } from '../services/chat/teams/teamProfileService';
import { normalizeCreationProfileSelection } from '../services/creationProfiles/creationProfileManifest';
import { createConversationBranch, sanitizeConversationBranchText } from '../services/chat/conversationBranchService';
import { normalizeConversationWorkbenchTarget } from '../services/chat/workbenchConversationScope';
import { readEpisodeWorkspaceScope } from '../services/episodeWorkspaceScope';
import { configValuesEqual } from '../services/configPatch';
import { t } from '../i18n';
import { getMainChatWindowSessionId } from '../services/chat/chatWindowService';

// ============================================
// 常量
// ============================================

/** 批量操作默认上限 */
export const BATCH_NODE_LIMIT = 50;
/** 画布 revision 初始值 */
const INITIAL_REVISION = 0;
/** 流式消息持续输出时的持久化节流间隔。 */
const STREAMING_MESSAGE_PERSIST_INTERVAL_MS = 500;
const ACTIVE_CONVERSATION_STORAGE_PREFIX = 'ai-canvas.chat.active-conversation';
function getActiveConversationStorageKey(projectId: string): string {
  return `${ACTIVE_CONVERSATION_STORAGE_PREFIX}:${projectId}`;
}

function readPersistedActiveConversation(projectId: string): string | null {
  try {
    return globalThis.localStorage?.getItem(getActiveConversationStorageKey(projectId)) ?? null;
  } catch {
    return null;
  }
}

function persistActiveConversation(projectId: string, conversationId: string): void {
  try {
    globalThis.localStorage?.setItem(
      getActiveConversationStorageKey(projectId),
      conversationId,
    );
  } catch {
    // localStorage 不可用时退化为本次运行内的 Store 状态。
  }
}

function clearPersistedActiveConversation(projectId: string, conversationId: string): void {
  try {
    const key = getActiveConversationStorageKey(projectId);
    if (globalThis.localStorage?.getItem(key) === conversationId) {
      globalThis.localStorage.removeItem(key);
    }
  } catch {
    // 清理失败不影响会话删除流程。
  }
}

// ============================================
// Slice interface
// ============================================

interface ChatDraftOptions {
  planConversationTitle?: string;
}

interface ChatHistoryPage {
  conversationId: string;
  oldest: { sequence: number; id: string };
  remaining: number;
  messages: ChatMessage[];
  loading: boolean;
}

export interface ChatSlice {
  // ── 面板状态 ──
  chatOpen: boolean;
  /** 聊天面板是否处于独立窗口模式 */
  chatPanelDetached: boolean;
  /** 从应用其他入口请求预填到聊天输入框的一次性草稿。 */
  chatComposerDraft: string | null;
  /** 输入框当前草稿，内嵌浮窗与独立窗口切换时接力用。 */
  chatComposerLiveDraft: string;
  /** 只在运行期间保存，换窗口和换会话都从这里接续。 */
  chatComposerDrafts: Record<string, string>;
  chatImageDrafts: Record<string, ChatImageReference[]>;
  addChatImageDraft: (conversationId: string, image: ChatImageReference) => void;
  removeChatImageDrafts: (conversationId: string, fileNames: string[]) => void;
  chatPanelView: ChatPanelView;

  // ── 会话状态 ──
  conversations: ChatConversation[];
  activeConversationId: string | null;

  // ── 消息状态 ──
  messages: ChatMessage[];
  /** 单独保留用户向前翻看的消息，模型继续使用原有的运行窗口。 */
  chatHistoryPage: ChatHistoryPage | null;
  loadOlderConversationMessages: (conversationId: string) => Promise<void>;
  /** 当前活动的 AI 请求 AbortController */
  activeRequestAbort: AbortController | null;
  /** 消息输入队列（同一会话内排队） */
  messageQueue: string[];

  // ── 操作日志 ──
  operationLogs: OperationLog[];

  // ── Revision 计数 ──
  /** 当前项目画布 revision，每次写操作 +1 */
  canvasRevision: number;
  /** 全局 revision 计数（revisionScope === 'global' 的项目使用） */
  globalCanvasRevision: number;

  // ── Panel Actions ──
  openChat: () => void;
  openChatWithDraft: (draft: string, options?: ChatDraftOptions) => void;
  clearChatComposerDraft: () => void;
  closeChat: () => void;
  toggleChat: () => void;
  setChatPanelDetached: (detached: boolean) => void;
  /** 旧会话已离开当前列表时，仅经宿主核验的 owner 可保存其交接草稿，不切换当前输入。 */
  setChatComposerLiveDraft: (draft: string, conversationId?: string | null, verifiedConversationOwner?: string) => boolean;
  setChatPanelView: (view: ChatPanelView) => void;

  // ── Conversation Actions ──
  setConversations: (conversations: ChatConversation[]) => void;
  addConversation: (conversation: ChatConversation) => void;
  updateConversation: (id: string, partial: Partial<ChatConversation>) => void;
  setConversationCreationProfile: (id: string, selection: CreationProfileSelection | undefined,
    patch?: { teamProfileOverride?: AgentTeamProfile; executionSelection?: AssistantExecutionSelection }) => Promise<void>;
  branchConversation: (conversationId: string, messageId: string) => Promise<string>;
  setConversationMcpServer: (id: string, serverId: string, enabled: boolean) => void;
  removeConversation: (id: string) => void;
  setActiveConversation: (id: string | null) => void;
  /** 在当前项目创建空会话 */
  createConversation: (projectId: string, title?: string, agentMode?: ChatConversation['agentMode'], activate?: boolean) => string;

  // ── 持久化 Actions ──
  /** 从 IndexedDB 加载当前项目的全部会话 */
  loadConversationsForProject: (projectId: string) => Promise<void>;
  /** 从 IndexedDB 加载指定会话的消息（替换当前 messages） */
  loadConversationMessages: (conversationId: string) => Promise<void>;
  /** 修复启动时遗留的中断消息 */
  repairInterruptedForProject: (projectId: string) => Promise<void>;
  repairNativeWorkConversationsOnFirstOpen: (projectId: string) => Promise<void>;

  // ── Message Actions ──
  setMessages: (messages: ChatMessage[], historyConversationId?: string) => void;
  /** 媒体交付服务需要等待持久化回执时，由它负责写入，避免后台重复写入。 */
  addMessage: (message: ChatMessage, options?: { persistence: 'manual' }) => void;
  updateMessage: (id: string, partial: Partial<ChatMessage>, options?: { persistence: 'manual' }) => void;
  /** 更新流式展示状态，并按固定间隔持久化最新快照。 */
  updateMessageTransient: (id: string, partial: Partial<ChatMessage>) => void;
  /** 导航前只等待原项目的对话写入，无在途写入时保持同步。 */
  waitForPendingChatWrites: (projectId: string | null) => Promise<boolean> | undefined;
  clearMessages: () => void;
  /** 设置活动 AbortController */
  setActiveRequestAbort: (ctrl: AbortController | null) => void;
  /** 消息队列入队 */
  enqueueMessage: (text: string) => void;
  /** 消息队列出队 */
  dequeueMessage: () => string | undefined;
  /** 清空消息队列 */
  clearMessageQueue: () => void;

  // ── Operation Log Actions ──
  addOperationLog: (log: OperationLog) => void;
  updateOperationLog: (id: string, partial: Partial<OperationLog>) => void;
  clearOperationLogs: () => void;

  // ── Revision Actions ──
  /** 画布写操作后调用，递增 revision */
  incrementRevision: () => number;
  /** 获取当前项目对应的 revision（根据 revisionScope） */
  getCurrentRevision: () => number;
  /** 设置 revision（项目切换/加载时使用） */
  setCanvasRevision: (rev: number) => void;
  setGlobalCanvasRevision: (rev: number) => void;
}

// ============================================
// 对话更新不阻塞界面，离开项目时才等待本作品已提交的写入。
// ============================================

function messagePreview(content: string): string {
  const safe = sanitizeConversationBranchText(content.replace(/\bBearer\s+\S+/gi, '[已脱敏凭据]'));
  return safe.length > 60 ? safe.slice(0, 60) + '…' : safe;
}

function completedPreview(message: ChatMessage): string | undefined {
  switch (message.status) {
    case 'done':
    case 'partial':
    case 'interrupted':
    case 'error':
    case 'canceled':
      return messagePreview(message.content);
    default:
      return undefined;
  }
}

function latestPreviewUpdate(state: AppState, message: ChatMessage): ChatConversation | undefined {
  const conversation = state.conversations.find((item) => item.id === message.conversationId);
  if (!conversation || conversation.deletedAt || conversation.lastMessageAt !== message.timestamp) return;
  // 用户消息和助手占位可能同毫秒创建，最后一条以列表中的消息 ID 为准。
  if (state.messages.findLast((item) => item.conversationId === message.conversationId)?.id !== message.id) return;
  const preview = completedPreview(message);
  if (preview === undefined || preview === conversation.lastMessagePreview) return;
  return { ...conversation, lastMessagePreview: preview };
}

function retainBackgroundTaskMessages(state: AppState, targetConversationId?: string): ChatMessage[] {
  const activeConversationIds = new Set(
    state.agentTasks
      .filter((task) => !AGENT_TERMINAL_STATUSES.has(task.status))
      .map((task) => task.conversationId),
  );
  return state.messages.filter((message) =>
    message.conversationId !== targetConversationId
    && activeConversationIds.has(message.conversationId),
  );
}

function isConversationInCurrentChatScope(state: AppState, conversation: ChatConversation): boolean {
  return conversation.id === MCP_SETTINGS_CONVERSATION_ID || isConversationInProjectScope(state.projects,
    state.currentProjectId ?? GENERAL_ASSISTANT_SCOPE_ID, conversation.projectId);
}

function resolveMessageProjectId(state: AppState, conversationId: string): string | null {
  return state.conversations.find((conversation) => conversation.id === conversationId)?.projectId
    ?? state.agentTasks.find((task) => task.conversationId === conversationId)?.projectId
    ?? state.currentProjectId;
}

function mergeMessage(
  messages: ChatMessage[],
  id: string,
  partial: Partial<ChatMessage>,
): { messages: ChatMessage[]; changed: ChatMessage } | null {
  const index = messages.findIndex((message) => message.id === id);
  if (index < 0) return null;
  const changed = { ...messages[index], ...partial };
  const updated = [...messages];
  updated[index] = changed;
  return { messages: updated, changed };
}

// ============================================
// Slice implementation
// ============================================

export const createChatSlice: StateCreator<AppState, [], [], ChatSlice> = (set, get, api) => {
  const scheduledMessagePersistTimers = new Map<string, ReturnType<typeof setTimeout>>();

  type ChatWriteBatch = { pending: Set<Promise<void>>; failed: boolean };
  const chatWrites = new Map<string, ChatWriteBatch>();

  function trackChatWrite(projectId: string, operation: Promise<unknown>, warning: string): void {
    const batch = chatWrites.get(projectId) ?? { pending: new Set<Promise<void>>(), failed: false };
    chatWrites.set(projectId, batch);
    const write = operation.then(() => undefined, (error) => {
      batch.failed = true;
      console.warn(warning, error);
    });
    batch.pending.add(write);
    void write.then(() => {
      batch.pending.delete(write);
      if (!batch.pending.size) chatWrites.delete(projectId);
    });
  }

  function persistConv(c: ChatConversation) {
    trackChatWrite(c.projectId, chatHistoryService.saveConversation(c), '[chat.persist] 会话保存失败:');
  }

  function persistMsg(m: ChatMessage, projectId: string) {
    trackChatWrite(projectId, chatHistoryService.persistMessage(m, projectId, m.conversationId), '[chat.persist] 消息保存失败:');
  }

  function cancelScheduledMessagePersist(id: string): void {
    const timer = scheduledMessagePersistTimers.get(id);
    if (!timer) return;
    clearTimeout(timer);
    scheduledMessagePersistTimers.delete(id);
  }

  function persistMessageFromState(state: AppState, id: string): void {
    const message = state.messages.find((item) => item.id === id);
    if (!message) return;
    const projectId = resolveMessageProjectId(state, message.conversationId);
    if (projectId) persistMsg(message, projectId);
  }

  function scheduleMessagePersist(id: string): void {
    if (scheduledMessagePersistTimers.has(id)) return;
    const timer = setTimeout(() => {
      scheduledMessagePersistTimers.delete(id);
      persistMessageFromState(get(), id);
    }, STREAMING_MESSAGE_PERSIST_INTERVAL_MS);
    scheduledMessagePersistTimers.set(id, timer);
  }

  /** 只冲刷一次当前节流快照，等待期间的终态写入也要完成，不等待后台模型结束。 */
  function waitForPendingChatWrites(projectId: string | null): Promise<boolean> | undefined {
    if (!projectId || (!chatWrites.size && !scheduledMessagePersistTimers.size)) return;
    const state = get();
    if (state.currentProjectId !== projectId) return;
    const { projectIds } = resolveConversationProjectScope(state.projects, projectId);
    projectIds.add(projectId);
    if (scheduledMessagePersistTimers.size) {
      for (const message of state.messages) {
        if (!scheduledMessagePersistTimers.has(message.id)) continue;
        const owner = resolveMessageProjectId(state, message.conversationId);
        if (!owner || !projectIds.has(owner)) continue;
        cancelScheduledMessagePersist(message.id);
        persistMsg(message, owner);
      }
    }
    const batches = () => [...projectIds].map((id) => chatWrites.get(id)).filter((batch) => batch !== undefined);
    const drain = async (pending: ChatWriteBatch[]): Promise<boolean> => {
      while (pending.length) {
        await Promise.all(pending.flatMap((batch) => [...batch.pending]));
        if (pending.some((batch) => batch.failed)) return false;
        pending = batches();
      }
      return true;
    };
    const pending = batches();
    if (pending.length) return drain(pending);
  }

  let conversationLoadSequence = 0;
  let messageLoadSequence = 0;
  const nativeWorkChatRepairs = new Map<string, Promise<void>>();
  const removedConversationIds = new Set<string>();
  type DraftRequest = { draft: string; options?: ChatDraftOptions; state: AppState; revision: number; invalidated: boolean };
  let draftHandoff: { latest: DraftRequest; sessionId: string | undefined } | null = null;
  const sameDraftContext = (request: DraftRequest, current: AppState): boolean => {
    const expected = request.state;
    const before = expected.conversations.find((conversation) => conversation.id === expected.activeConversationId);
    const after = current.conversations.find((conversation) => conversation.id === current.activeConversationId);
    return current.currentProjectId === expected.currentProjectId && current.activeConversationId === expected.activeConversationId
      && current.chatPanelDetached === expected.chatPanelDetached && current.getCurrentRevision() === request.revision
      && current.projectLoadStatus === expected.projectLoadStatus && current.switchingProjectName === expected.switchingProjectName
      && current.isCreatingProject === expected.isCreatingProject && current.isReturningToStartPage === expected.isReturningToStartPage
      && configValuesEqual(current.projectExecutionContext, expected.projectExecutionContext)
      && !!before === !!after && before?.projectId === after?.projectId && !after?.deletedAt
      && configValuesEqual(before?.workbenchTarget, after?.workbenchTarget);
  };
  const applyDraft = (draft: string, options?: ChatDraftOptions) => {
    const state = get();
    if (options?.planConversationTitle && state.currentProjectId) {
      state.createConversation(state.currentProjectId, options.planConversationTitle, 'plan');
    } else if (state.conversations.find((conversation) => conversation.id === state.activeConversationId)?.workbenchTarget) {
      state.createConversation(state.currentProjectId ?? GENERAL_ASSISTANT_SCOPE_ID);
    }
    set({
      chatOpen: true,
      chatPanelDetached: false,
      chatComposerDraft: draft,
      ...(options?.planConversationTitle ? { chatPanelView: 'chat' as const } : {}),
      settingsOpen: false,
      assetsPanelOpen: false,
      characterLibraryOpen: false,
      historyPanelOpen: false,
      dramaAssetsPanelOpen: false,
    });
  };
  return ({
  // ── 面板初始状态 ──
  chatOpen: false,
  chatPanelDetached: false,
  chatComposerDraft: null,
  chatComposerLiveDraft: '',
  chatComposerDrafts: {},
  chatImageDrafts: {},
  addChatImageDraft: (conversationId, image) => set((state) => ({
    chatImageDrafts: { ...state.chatImageDrafts, [conversationId]: [
      ...(state.chatImageDrafts[conversationId] ?? []).filter((item) => item.fileName !== image.fileName), image,
    ] },
  })),
  removeChatImageDrafts: (conversationId, fileNames) => set((state) => ({
    chatImageDrafts: { ...state.chatImageDrafts,
      [conversationId]: (state.chatImageDrafts[conversationId] ?? []).filter((item) => !fileNames.includes(item.fileName)) },
  })),
  chatPanelView: 'chat',

  // ── 会话初始状态 ──
  conversations: [],
  activeConversationId: null,

  // ── 消息初始状态 ──
  messages: [],
  chatHistoryPage: null,
  activeRequestAbort: null,
  messageQueue: [],

  // ── 操作日志初始状态 ──
  operationLogs: [],

  // ── Revision 初始状态 ──
  canvasRevision: INITIAL_REVISION,
  globalCanvasRevision: INITIAL_REVISION,

  // ==========================================
  // Panel Actions
  // ==========================================

  openChat: () => set({
    chatOpen: true,
    settingsOpen: false,
    assetsPanelOpen: false,
    characterLibraryOpen: false,
    historyPanelOpen: false,
    dramaAssetsPanelOpen: false,
  }),
  openChatWithDraft: (draft, options) => {
    const state = get();
    if (!state.chatPanelDetached) {
      if (draftHandoff) draftHandoff.latest.invalidated = true;
      applyDraft(draft, options);
      return;
    }
    const request: DraftRequest = { draft, options, state, revision: state.getCurrentRevision(), invalidated: false };
    // 同一次正式关窗只保留最后请求；不能为连续点击重复交接或提前显示内嵌助手。
    if (draftHandoff) { draftHandoff.latest = request; return; }
    const handoff = { latest: request, sessionId: getMainChatWindowSessionId() };
    draftHandoff = handoff;
    const unsubscribe = api.subscribe((current) => {
      if (!sameDraftContext(handoff.latest, current)) handoff.latest.invalidated = true;
    });
    void (async () => {
      try {
        const { emitCloseChatWindow } = await import('../services/chat/chatWindowService');
        const sessionIdBeforeClose = getMainChatWindowSessionId();
        if (sessionIdBeforeClose && sessionIdBeforeClose !== handoff.sessionId) {
          get().showToast(t('项目或会话已变化，未填入助手草稿'), 'info');
          return;
        }
        await emitCloseChatWindow(handoff.sessionId);
        const latest = handoff.latest;
        const sessionId = getMainChatWindowSessionId();
        if ((sessionId && sessionId !== handoff.sessionId) || latest.invalidated || !sameDraftContext(latest, get())) {
          get().showToast(t('项目或会话已变化，未填入助手草稿'), 'info');
          return;
        }
        applyDraft(latest.draft, latest.options);
      } catch {
        get().showToast(t('独立窗口尚未完成草稿交接，未打开内嵌助手'), 'error');
      } finally {
        unsubscribe();
        if (draftHandoff === handoff) draftHandoff = null;
      }
    })();
  },
  clearChatComposerDraft: () => set({ chatComposerDraft: null }),
  closeChat: () => set({ chatOpen: false }),
  toggleChat: () => set((s) => (s.chatOpen
    ? { chatOpen: false }
    : {
        chatOpen: true,
        settingsOpen: false,
        assetsPanelOpen: false,
        characterLibraryOpen: false,
        historyPanelOpen: false,
        dramaAssetsPanelOpen: false,
      })),
  setChatPanelDetached: (detached) => set({ chatPanelDetached: detached }),

  setChatComposerLiveDraft: (draft, conversationId = get().activeConversationId, verifiedConversationOwner) => {
    let accepted = false;
    set((state) => {
      if (conversationId && removedConversationIds.has(conversationId)) return {};
      if (!conversationId) {
        if (verifiedConversationOwner !== undefined) return {};
        accepted = true;
        return { chatComposerLiveDraft: draft };
      }
      const conversation = state.conversations.find((conversation) => conversation.id === conversationId);
      if (verifiedConversationOwner !== undefined
        && (!verifiedConversationOwner || conversation && (conversation.deletedAt || conversation.projectId !== verifiedConversationOwner))) return {};
      if (!conversation && !verifiedConversationOwner) return {};
      const drafts = { ...state.chatComposerDrafts };
      if (draft) drafts[conversationId] = draft;
      else delete drafts[conversationId];
      accepted = true;
      return {
        chatComposerDrafts: drafts,
        chatComposerLiveDraft: conversation && conversationId === state.activeConversationId ? draft : state.chatComposerLiveDraft,
      };
    });
    return accepted;
  },
  setChatPanelView: (view) => set({ chatPanelView: view }),

  // ==========================================
  // Conversation Actions
  // ==========================================

  setConversations: (conversations) => set({ conversations: conversations.map((conversation) => ({ ...conversation,
    workbenchTarget: normalizeConversationWorkbenchTarget(conversation.workbenchTarget, conversation.projectId),
  })) }),
  setConversationMcpServer: (id, serverId, enabled) => {
    const state = get();
    const conversation = state.conversations.find((item) => item.id === id && !item.deletedAt && item.id.startsWith('conv-'));
    const connection = state.config.mcpClientConnections?.find((item) => item.id === serverId && item.enabled);
    if (!conversation || id !== state.activeConversationId || !isConversationInCurrentChatScope(state, conversation)
      || (enabled && (!connection || Object.keys(connection.tools).length === 0))) return;
    const selected = new Set(conversation.mcpServerIds ?? []);
    if (enabled) selected.add(serverId); else selected.delete(serverId);
    state.updateConversation(id, { mcpServerIds: [...selected], mcpSelectionRevision: crypto.randomUUID() });
  },

  addConversation: (conversation) => {
    const normalized = { ...conversation,
      workbenchTarget: normalizeConversationWorkbenchTarget(conversation.workbenchTarget, conversation.projectId) };
    set((s) => ({ conversations: [...s.conversations, normalized] }));
    persistConv(normalized);
  },

  updateConversation: (id, partial) =>
    set((s) => {
      const updated = s.conversations.map((c) => {
        if (c.id !== id) return c;
        const currentTarget = normalizeConversationWorkbenchTarget(c.workbenchTarget, c.projectId);
        const requestedTarget = normalizeConversationWorkbenchTarget(partial.workbenchTarget, c.projectId);
        if (currentTarget && requestedTarget && (currentTarget.seriesId !== requestedTarget.seriesId
          || currentTarget.episodeId !== requestedTarget.episodeId)) throw new Error('工作台会话不能更换目标分集');
        if (!currentTarget && requestedTarget) {
          const scope = readEpisodeWorkspaceScope(s, requestedTarget.episodeId);
          if (c.deletedAt || !scope || scope.owner.id !== requestedTarget.seriesId) throw new Error('工作台分集范围已变化');
        }
        return { ...c, ...partial, id: c.id, projectId: c.projectId,
          workbenchTarget: currentTarget ?? requestedTarget, updatedAt: Date.now() };
      });
      const changed = updated.find((c) => c.id === id);
      if (changed) persistConv(changed);
      return { conversations: updated };
    }),

  setConversationCreationProfile: async (id, selection, patch) => {
    const state = get();
    const conversation = state.conversations.find((entry) => entry.id === id);
    if (!conversation || conversation.deletedAt || !isConversationInCurrentChatScope(state, conversation)) throw new Error('会话已变化，请重新选择组合包');
    const normalized = normalizeCreationProfileSelection(selection);
    if (selection !== undefined && !normalized) throw new Error('组合包选择无效');
    const captured = await captureCreationProfile(normalized, state.currentProjectId ?? conversation.projectId);
    const latest = get();
    const currentConversation = latest.conversations.find((entry) => entry.id === id && !entry.deletedAt);
    if (latest.currentProjectId !== state.currentProjectId || !currentConversation
      || !isConversationInCurrentChatScope(latest, currentConversation)) throw new Error('组合包准备期间项目或会话已变化');
    const profileOverride = patch?.teamProfileOverride ? normalizeTeamProfile(patch.teamProfileOverride) : undefined;
    const executionSelection = patch?.executionSelection ?? (captured.profile?.teamTemplateId
      ? { kind: 'team' as const, templateId: captured.profile.teamTemplateId } : undefined);
    const saved = await setConversationCreationProfileCAS(id, conversation.creationProfile, normalized,
      { teamProfileOverride: profileOverride, executionSelection });
    set((current) => ({ conversations: current.conversations.map((entry) => entry.id === id ? { ...entry,
      creationProfile: saved.creationProfile, creationProfileRevision: saved.creationProfileRevision,
      teamProfileOverride: saved.teamProfileOverride, executionSelection: saved.executionSelection,
      updatedAt: Math.max(entry.updatedAt, saved.updatedAt),
    } : entry) }));
  },

  branchConversation: async (conversationId, messageId) => {
    const source = get().conversations.find((entry) => entry.id === conversationId);
    if (!source || !isConversationInCurrentChatScope(get(), source)) throw new Error('来源会话已变化');
    const branch = await createConversationBranch({ projectId: source.projectId, conversationId, messageId });
    if (isConversationInCurrentChatScope(get(), branch.conversation)) {
      set((state) => ({ conversations: [...state.conversations, branch.conversation], messages: [...state.messages, ...branch.messages] }));
      get().setActiveConversation(branch.conversation.id);
    }
    return branch.conversation.id;
  },

  removeConversation: (id) => {
    removedConversationIds.add(id);
    clearConversationFileGrants(id);
    cancelPendingTeamInvocations(id);
    // 停止该会话仍在后台运行的 Agent 任务，避免删除后继续产生副作用
    stopConversationAgentTasks(id);
    // 删除来源对话不删除已确认记忆，只标记来源不可用
    get().markConversationMemorySourceUnavailable(id);
    const removedConversation = get().conversations.find((conversation) => conversation.id === id);
    if (removedConversation) {
      clearPersistedActiveConversation(removedConversation.projectId, id);
      const scope = resolveConversationProjectScope(get().projects, get().currentProjectId ?? GENERAL_ASSISTANT_SCOPE_ID);
      if (scope.projectIds.has(removedConversation.projectId)) clearPersistedActiveConversation(scope.ownerId, id);
    }
    set((s) => {
      const conv = s.conversations.find((c) => c.id === id);
      if (conv) {
        trackChatWrite(conv.projectId, chatHistoryService.softDeleteConversation(conv), '[chat] 软删除会话失败:');
      }
      return {
        conversations: s.conversations.filter((c) => c.id !== id),
        ...(s.chatHistoryPage?.conversationId === id ? { chatHistoryPage: null } : {}),
        chatComposerDrafts: Object.fromEntries(Object.entries(s.chatComposerDrafts).filter(([key]) => key !== id)),
        chatImageDrafts: Object.fromEntries(Object.entries(s.chatImageDrafts).filter(([key]) => key !== id)),
        chatComposerLiveDraft: s.activeConversationId === id ? '' : s.chatComposerLiveDraft,
        activeConversationId:
          s.activeConversationId === id ? null : s.activeConversationId,
      };
    });
  },

  setActiveConversation: (id) => {
    if (id) {
      const state = get();
      const conversation = state.conversations.find((item) => item.id === id);
      if (!conversation || !isConversationInCurrentChatScope(state, conversation)) return;
      const ownerId = conversation.id === MCP_SETTINGS_CONVERSATION_ID ? conversation.projectId
        : resolveConversationProjectScope(state.projects, state.currentProjectId ?? GENERAL_ASSISTANT_SCOPE_ID).ownerId;
      persistActiveConversation(ownerId, id);
    }
    const changed = get().activeConversationId !== id;
    if (changed) messageLoadSequence++;
    set({ activeConversationId: id, ...(changed ? { chatHistoryPage: null } : {}), chatComposerLiveDraft: id ? get().chatComposerDrafts[id] ?? '' : '' });
  },

  createConversation: (projectId, title, agentMode = 'collaborative', activate = true) => {
    const { ownerId } = resolveConversationProjectScope(get().projects, projectId);
    const id = `conv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const now = Date.now();
    const conversation: ChatConversation = {
      id,
      projectId: ownerId,
      title: title || '新对话',
      titleSource: title ? 'user' : 'auto',
      pinned: false,
      archived: false,
      agentMode,
      createdAt: now,
      updatedAt: now,
      messageCount: 0,
    };
    if (activate) messageLoadSequence++;
    set((s) => ({
      conversations: [...s.conversations, conversation],
      ...(activate ? { activeConversationId: id, chatComposerLiveDraft: '', chatHistoryPage: null } : {}),
    }));
    if (activate) persistActiveConversation(ownerId, id);
    persistConv(conversation);
    return id;
  },

  // ==========================================
  // 持久化 Actions
  // ==========================================

  loadConversationsForProject: async (projectId) => {
    if ((get().currentProjectId ?? GENERAL_ASSISTANT_SCOPE_ID) !== projectId) return;
    const sequence = ++conversationLoadSequence;
    messageLoadSequence++;
    const scope = resolveConversationProjectScope(get().projects, projectId);
    const isCurrent = () => sequence === conversationLoadSequence
      && (get().currentProjectId ?? GENERAL_ASSISTANT_SCOPE_ID) === projectId
      && resolveConversationProjectScope(get().projects, projectId).ownerId === scope.ownerId;
    // 先切换展示作用域，再读取历史；慢读取或失败都不能把旧项目继续当作活动对话。
    set((state) => {
      const conversations = state.conversations.filter((conversation) => scope.projectIds.has(conversation.projectId)
        || conversation.id === MCP_SETTINGS_CONVERSATION_ID);
      const activeId = conversations.find((conversation) => conversation.id === state.activeConversationId)?.id ?? null;
      return {
        conversations,
        activeConversationId: activeId,
        chatHistoryPage: null,
        chatComposerLiveDraft: activeId ? state.chatComposerLiveDraft
          : projectId === GENERAL_ASSISTANT_SCOPE_ID && !state.activeConversationId ? state.chatComposerLiveDraft : '',
        messages: [
          ...retainBackgroundTaskMessages(state, activeId ?? undefined),
          ...state.messages.filter((message) => message.conversationId === activeId),
        ],
        operationLogs: [],
      };
    });
    try {
      if (scope.nativeProjectId) await refreshRetiredConversationCanvasIds(scope.nativeProjectId).catch(() => undefined);
      if (!isCurrent()) return;
      const { ownerId, projectIds } = resolveConversationProjectScope(get().projects, projectId);
      const persistedConversations = projectIds.size > 1
        ? await chatHistoryService.loadProjectConversations(ownerId, [...projectIds].filter((id) => id !== ownerId))
        : await chatHistoryService.loadProjectConversations(ownerId);
      if (!isCurrent()) return;
      const currentScope = resolveConversationProjectScope(get().projects, projectId);
      // 列表加载期间用户可能已新建或编辑会话，内存中的最新记录优先。
      const projectConversations = [...new Map([
        ...persistedConversations,
        ...get().conversations,
      ].filter((conversation) => currentScope.projectIds.has(conversation.projectId)
        && !removedConversationIds.has(conversation.id)).map((conversation) => [conversation.id, conversation])).values()];
      const settingsConversations = get().conversations.filter((conversation) => conversation.id === MCP_SETTINGS_CONVERSATION_ID);
      const conversations = [...settingsConversations, ...projectConversations];
      const savedSelection = [...currentScope.projectIds].map((id) => readPersistedActiveConversation(id))
        .map((id) => projectConversations.find((conversation) => conversation.id === id)).find(Boolean);
      const settingsActive = get().activeConversationId === MCP_SETTINGS_CONVERSATION_ID;
      const hasUnboundDraft = projectId === GENERAL_ASSISTANT_SCOPE_ID
        && !get().activeConversationId && !!get().chatComposerLiveDraft;
      const restoredConversation = hasUnboundDraft ? undefined : ((settingsActive ? settingsConversations[0] : undefined)
        ?? projectConversations.find((conversation) => conversation.id === get().activeConversationId)
        ?? savedSelection ?? projectConversations[0]);
      set((state) => ({
        conversations,
        activeConversationId: restoredConversation?.id ?? null,
        chatComposerLiveDraft: restoredConversation ? state.chatComposerDrafts[restoredConversation.id] ?? ''
          : projectId === GENERAL_ASSISTANT_SCOPE_ID ? state.chatComposerLiveDraft : '',
        messages: [
          ...retainBackgroundTaskMessages(state, restoredConversation?.id),
          ...state.messages.filter((message) => message.conversationId === restoredConversation?.id),
        ],
        operationLogs: [],
      }));
      if (restoredConversation) {
        if (!settingsActive) persistActiveConversation(ownerId, restoredConversation.id);
        await get().loadConversationMessages(restoredConversation.id);
      }
    } catch (e) {
      console.warn('[chat] 加载会话列表失败:', e);
    }
  },

  loadConversationMessages: async (conversationId) => {
    try {
      if (get().activeConversationId !== conversationId) return;
      const request = ++messageLoadSequence;
      const projectId = get().currentProjectId;
      const { messages, total, oldest } = await chatHistoryService.loadMessages(conversationId, 0, 200);
      // 只保留当前展示的 conversationId 的消息（时序上切换后仍然可能收到旧异步结果）
      const current = get();
      const conversation = current.conversations.find((item) => item.id === conversationId);
      if (request !== messageLoadSequence || current.currentProjectId !== projectId
        || current.activeConversationId !== conversationId || !conversation
        || !isConversationInCurrentChatScope(current, conversation)) return;
      // 旧版本只在修改模式等设置时保存统计。首次读取以全量计数为准，避开并发新消息。
      const last = messages.at(-1);
      let restored: ChatConversation | undefined;
      if (last?.conversationId === conversationId && !conversation.deletedAt && total >= conversation.messageCount
        && last.timestamp >= (conversation.lastMessageAt ?? 0)
        && !current.messages.some((item) => item.conversationId === conversationId)) {
        const preview = completedPreview(last);
        if (total > conversation.messageCount || (!conversation.lastMessagePreview && preview)) {
          restored = { ...conversation, messageCount: total, lastMessageAt: last.timestamp,
            lastMessagePreview: preview ?? conversation.lastMessagePreview, updatedAt: Math.max(conversation.updatedAt, last.timestamp) };
        }
      }
      if (restored) persistConv(restored);
      set((state) => ({
        ...(restored ? { conversations: state.conversations.map((item) => item === conversation ? restored : item) } : {}),
        chatHistoryPage: oldest && total > messages.length
          ? { conversationId, oldest, remaining: total - messages.length, messages: [], loading: false } : null,
        messages: [
          ...retainBackgroundTaskMessages(state, conversationId),
          ...[...new Map([
            ...messages,
            ...state.messages.filter((message) => message.conversationId === conversationId),
          ].map((message) => [message.id, message])).values()].sort((a, b) => a.timestamp - b.timestamp),
        ],
      }));
      const { projectNativeMediaMessages } = await import('../services/ai/nativeMedia/nativeMediaMessages');
      await projectNativeMediaMessages(conversationId);
    } catch (e) {
      console.warn('[chat] 加载消息失败:', e);
    }
  },

  loadOlderConversationMessages: async (conversationId) => {
    const state = get();
    const page = state.chatHistoryPage;
    const conversation = state.conversations.find((item) => item.id === conversationId && !item.deletedAt);
    if (!page || page.conversationId !== conversationId || state.activeConversationId !== conversationId
      || !page.remaining || page.loading || !conversation || !isConversationInCurrentChatScope(state, conversation)) return;
    const pending = { ...page, loading: true };
    set({ chatHistoryPage: pending });
    const isCurrent = () => {
      const latest = get();
      const live = latest.chatHistoryPage;
      return !!live && live.oldest === pending.oldest && live.loading
        && latest.activeConversationId === conversationId && latest.currentProjectId === state.currentProjectId;
    };
    try {
      const { messages, total, oldest } = await chatHistoryService.loadMessages(conversationId, 0, 60, page.oldest);
      if (!isCurrent()) return;
      set((latest) => {
        const loaded = new Set([...latest.messages, ...latest.chatHistoryPage!.messages].map((item) => item.id));
        return { chatHistoryPage: { conversationId, oldest: oldest ?? page.oldest, loading: false,
          remaining: oldest ? Math.max(0, total - messages.length) : 0,
          messages: [...messages.filter((item) => !loaded.has(item.id)), ...latest.chatHistoryPage!.messages] } };
      });
      if (messages.some((message) => message.archiveMedia || message.mediaResult)) {
        const { projectNativeMediaMessages } = await import('../services/ai/nativeMedia/nativeMediaMessages');
        await projectNativeMediaMessages(conversationId, messages);
      }
    } catch (error) {
      if (isCurrent()) {
        set((latest) => ({ chatHistoryPage: { ...latest.chatHistoryPage!, loading: false } }));
        get().showToast(error instanceof Error ? error.message : t('操作失败'), 'error');
      }
    }
  },

  repairInterruptedForProject: async (projectId) => {
    try {
      const affectedIds = await chatHistoryService.repairInterruptedMessages(projectId);
      if (affectedIds.length > 0) {
        console.log('[chat] 已修复中断消息，涉及会话:', affectedIds);
      }
    } catch (e) {
      console.warn('[chat] 修复中断消息失败:', e);
    }
  },

  repairNativeWorkConversationsOnFirstOpen: (projectId) => {
    // 首次激活前补查作品归属的消息。之后切集时可能有同一作品的后台流，不重复修复。
    let repair = nativeWorkChatRepairs.get(projectId);
    if (!repair) {
      repair = get().repairInterruptedForProject(projectId);
      nativeWorkChatRepairs.set(projectId, repair);
    }
    return repair;
  },

  // ==========================================
  // Message Actions
  // ==========================================

  waitForPendingChatWrites,

  setMessages: (messages, historyConversationId) => {
    if (!historyConversationId) { set({ messages }); return; }
    set((state) => state.activeConversationId === historyConversationId && state.chatHistoryPage?.conversationId === historyConversationId
      ? { chatHistoryPage: { ...state.chatHistoryPage, messages } } : state);
  },

  addMessage: (message, options) => {
    set((s) => {
      const convId = message.conversationId;
      const conversations = convId
        ? s.conversations.map((c) =>
            c.id === convId
              ? {
                  ...c,
                  messageCount: c.messageCount + 1,
                  lastMessageAt: message.timestamp,
                  lastMessagePreview: messagePreview(message.content),
                  updatedAt: Date.now(),
                }
              : c,
          )
        : s.conversations;
      return {
        messages: [...s.messages, message],
        conversations,
      };
    });
    if (options?.persistence === 'manual') return;
    const state = get();
    const conversation = state.conversations.find((item) => item.id === message.conversationId);
    if (conversation && !conversation.deletedAt) persistConv(conversation);
    const projectId = conversation?.projectId ?? resolveMessageProjectId(state, message.conversationId);
    if (projectId) persistMsg(message, projectId);
  },

  updateMessage: (id, partial, options) => {
    cancelScheduledMessagePersist(id);
    let changed: ChatMessage | undefined;
    let summary: ChatConversation | undefined;
    set((s) => {
      const result = mergeMessage(s.messages, id, partial);
      if (!result && s.chatHistoryPage) {
        const older = mergeMessage(s.chatHistoryPage.messages, id, partial);
        if (older) {
          changed = older.changed;
          return { chatHistoryPage: { ...s.chatHistoryPage, messages: older.messages } };
        }
      }
      if (!result) return s;
      changed = result.changed;
      if (options?.persistence !== 'manual' && (partial.status !== undefined || partial.content !== undefined)) {
        const updated = latestPreviewUpdate(s, changed);
        if (updated) {
          summary = updated;
          return { messages: result.messages, conversations: s.conversations.map((item) => item.id === updated.id ? updated : item) };
        }
      }
      return { messages: result.messages };
    });
    if (summary) persistConv(summary);
    if (changed && options?.persistence !== 'manual') {
      const projectId = resolveMessageProjectId(get(), changed.conversationId);
      if (projectId) persistMsg(changed, projectId);
    }
  },

  updateMessageTransient: (id, partial) => {
    let changed = false;
    set((s) => {
      const result = mergeMessage(s.messages, id, partial);
      if (!result) return s;
      changed = true;
      return { messages: result.messages };
    });
    if (changed) scheduleMessagePersist(id);
  },

  clearMessages: () => {
    messageLoadSequence++;
    const convId = get().activeConversationId;
    if (convId) {
      cancelPendingTeamInvocations(convId);
      stopConversationAgentTasks(convId);
    }
    set((s) => {
      if (convId) {
        const clearing = chatHistoryService.clearConversationMessages(convId);
        const projectId = resolveMessageProjectId(s, convId);
        if (projectId) trackChatWrite(projectId, clearing, '[chat] 清空消息失败:');
        else void clearing.catch((e) => console.warn('[chat] 清空消息失败:', e));
      }
      const conversations = convId
        ? s.conversations.map((c) =>
            c.id === convId
              ? { ...c, messageCount: 0, lastMessageAt: undefined, lastMessagePreview: undefined, updatedAt: Date.now() }
              : c,
          )
        : s.conversations;
      return { messages: [], conversations, chatHistoryPage: null };
    });
    const cleared = convId && get().conversations.find((item) => item.id === convId);
    if (cleared && !cleared.deletedAt) persistConv(cleared);
  },

  setActiveRequestAbort: (ctrl) => set({ activeRequestAbort: ctrl }),

  enqueueMessage: (text) =>
    set((s) => ({ messageQueue: [...s.messageQueue, text] })),

  dequeueMessage: () => {
    const state = get();
    if (state.messageQueue.length === 0) return undefined;
    const [head, ...tail] = state.messageQueue;
    set({ messageQueue: tail });
    return head;
  },

  clearMessageQueue: () => set({ messageQueue: [] }),

  // ==========================================
  // Operation Log Actions
  // ==========================================

  addOperationLog: (log) =>
    set((s) => ({ operationLogs: [...s.operationLogs, log] })),

  updateOperationLog: (id, partial) =>
    set((s) => ({
      operationLogs: s.operationLogs.map((l) =>
        l.id === id ? { ...l, ...partial } : l,
      ),
    })),

  clearOperationLogs: () => set({ operationLogs: [] }),

  // ==========================================
  // Revision Actions
  // ==========================================

  incrementRevision: () => {
    const state = get();
    const nextCanvas = state.canvasRevision + 1;
    const nextGlobal = state.globalCanvasRevision + 1;
    const context = state.projectExecutionContext;
    const project = state.projects.find((item) => item.id === state.currentProjectId);
    set({
      canvasRevision: nextCanvas,
      globalCanvasRevision: nextGlobal,
      ...(context?.kind === 'canvas' && context.canvasId === state.currentProjectId
        ? { projectExecutionContext: { ...context, canvasRevision: project?.revisionScope === 'global' ? nextGlobal : nextCanvas } }
        : {}),
    });
    return nextCanvas;
  },

  getCurrentRevision: () => {
    const state = get();
    const project = state.projects.find((p: { id: string }) => p.id === state.currentProjectId);
    if (project?.revisionScope === 'global') {
      return state.globalCanvasRevision;
    }
    return state.canvasRevision;
  },

  setCanvasRevision: (rev) => set((state) => {
    const context = state.projectExecutionContext;
    const project = state.projects.find((item) => item.id === state.currentProjectId);
    return { canvasRevision: rev, ...(context?.kind === 'canvas' && context.canvasId === state.currentProjectId
      && project?.revisionScope !== 'global' ? { projectExecutionContext: { ...context, canvasRevision: rev } } : {}) };
  }),
  setGlobalCanvasRevision: (rev) => set((state) => {
    const context = state.projectExecutionContext;
    const project = state.projects.find((item) => item.id === state.currentProjectId);
    return { globalCanvasRevision: rev, ...(context?.kind === 'canvas' && context.canvasId === state.currentProjectId
      && project?.revisionScope === 'global' ? { projectExecutionContext: { ...context, canvasRevision: rev } } : {}) };
  }),
  });
};
