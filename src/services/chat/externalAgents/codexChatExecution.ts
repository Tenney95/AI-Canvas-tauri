import { t } from '../../../i18n';
import { useAppStore } from '../../../store/useAppStore';
import type { AgentDispatchRecord, AgentTask } from '../../../types/agent';
import type {
  AntigravityChatSelection, CodexChatSelection, ExternalAgentChatSelection,
} from '../../../types/agentTeam';
import {
  ANTIGRAVITY_EXTERNAL_PROVIDER_ID, CODEX_EXTERNAL_PROVIDER_ID,
  getExternalAgentMetadata, isGenericExternalAgentProviderId,
  supportsCodexModel, supportsExternalAgentModel,
} from '../../../types/externalAgent';
import { getConversationMessages } from '../../indexedDbService';
import { beginAgentDispatch, settleAgentDispatch } from '../agentDurabilityService';
import { assertAgentProjectContext } from '../agentProjectContext';
import { isGeneralAssistantScope } from '../assistantScope';
import { isConversationInProjectScope } from '../conversationProjectScope';
import { executeAntigravityAcp } from './antigravityAcpAdapter';
import { executeCodexAppServer, ExternalAgentExecutionError } from './codexAppServerAdapter';
import { executeGenericExternalAgent } from './externalAgentAdapter';
import {
  getAntigravityAgentStatus, getExternalAgentStatus, getGenericExternalAgentStatus,
} from './externalAgentRegistry';

interface ChatStream {
  append: (delta: string) => void;
  finish: (text: string, status: 'done' | 'interrupted') => void;
  cancel: () => void;
}

/** 独立窗口只能请求使用主窗口当前会话中已经选定的模型和执行器身份。 */
export function canSendCodexChat(projectId: string, conversationId: string, selection: CodexChatSelection): boolean {
  const state = useAppStore.getState();
  const conversation = state.conversations.find((item) => item.id === conversationId && !item.deletedAt);
  const binding = conversation?.executionSelection;
  return !!conversation && !conversation.workbenchTarget && binding?.kind === 'codex'
    && !!selection.modelId && !!selection.executionFingerprint && binding.modelId === selection.modelId
    && binding.effort === selection.effort && binding.executionFingerprint === selection.executionFingerprint
    && (isGeneralAssistantScope(projectId) ? conversation.projectId === projectId
      : state.currentProjectId === projectId && state.projectLoadStatus === 'ready'
        && isConversationInProjectScope(state.projects, projectId, conversation.projectId));
}

// 清空对话保留 conversationId。首条消息用于区分清空前后的历史，分页时只取最早一条。
async function firstMessageId(conversationId: string): Promise<string> {
  const state = useAppStore.getState();
  const conversation = state.conversations.find((item) => item.id === conversationId);
  const visible = state.messages.filter((message) => message.conversationId === conversationId);
  let id: string | undefined = visible[0]?.id;
  if (conversation && conversation.messageCount > visible.length) {
    const { total } = await getConversationMessages(conversationId, 0, 0);
    const page = await getConversationMessages(conversationId, total - 1, 1);
    id = page.total === total ? page.messages[0]?.id : undefined;
  }
  if (!id || !/^[a-zA-Z0-9_.:-]{1,200}$/.test(id)) throw new Error('CODEX_HISTORY_CHANGED');
  return id;
}

async function verifyConnection(binding: CodexChatSelection): Promise<void> {
  const status = await getExternalAgentStatus();
  if (!status.available) throw new ExternalAgentExecutionError(status.errorCode ?? 'CODEX_NOT_AVAILABLE', true);
  if (status.executionFingerprint !== binding.executionFingerprint) throw new Error('CODEX_IDENTITY_CHANGED');
  if (!supportsCodexModel(status.models, binding.modelId, binding.effort)) throw new Error('CODEX_SELECTION_CHANGED');
}

function chatError(error: unknown, notStarted: boolean): string {
  const code = error instanceof ExternalAgentExecutionError ? error.code : undefined;
  const reason = code === 'CODEX_USAGE_LIMIT' ? t('ChatGPT 套餐或 API 用量已达上限')
    : code === 'CODEX_OAUTH_NETWORK' ? t('无法连接 ChatGPT，请检查网络后重试。')
    : code === 'CODEX_ACCOUNT_REQUIRED' || code?.startsWith('CODEX_OAUTH_')
      ? t('请在设置里的「外部 Agent」重新授权 ChatGPT') : '';
  if (notStarted) return reason || t('请刷新 Codex 连接并重新选择模型');
  return [reason, t('请先核实 Codex 上次请求，再发送新消息')].filter(Boolean).join(' ');
}

/** 只发送用户本轮文字。上下文由原生按执行器、项目、对话和首消息隔离。 */
export async function runCodexChat(task: AgentTask, messageId: string, signal: AbortSignal, stream: ChatStream) {
  const { id: taskId, projectId, conversationId, codexChat } = task;
  const revalidate = () => {
    signal.throwIfAborted();
    const state = useAppStore.getState();
    const live = state.agentTasks.find((item) => item.id === taskId);
    if (!codexChat || !live || live.status !== 'running' || live.executionKind !== 'codex'
      || live.projectId !== projectId || live.conversationId !== conversationId
      || !canSendCodexChat(projectId, conversationId, codexChat)) throw new Error('CODEX_CONTEXT_CHANGED');
    assertAgentProjectContext(state, task, { checkRevision: false });
  };
  let record: AgentDispatchRecord | undefined;
  let completed = false;
  try {
    if (!codexChat) throw new Error('CODEX_IDENTITY_CHANGED');
    revalidate();
    await verifyConnection(codexChat);
    const chatSessionId = await firstMessageId(conversationId);
    revalidate();
    record = await beginAgentDispatch({ taskId, kind: 'model', signal, revalidate });
    const result = await executeCodexAppServer({
      providerId: CODEX_EXTERNAL_PROVIDER_ID, directChat: true, chatSessionId, projectId, conversationId, taskId,
      invocationId: 'chat-' + crypto.randomUUID(), stageId: 'chat', runRevision: 1,
      expectedFingerprint: codexChat.executionFingerprint, modelId: codexChat.modelId,
      ...(codexChat.effort !== undefined ? { effort: codexChat.effort } : {}),
      systemPrompt: '', userPrompt: task.goal, maxOutputChars: 64000, signal,
      onProgress: ({ delta }) => {
        if (!delta || completed || signal.aborted) return;
        revalidate();
        stream.append(delta);
      },
    });
    completed = true;
    await settleAgentDispatch(taskId, record, 'succeeded');
    await verifyConnection(codexChat);
    revalidate();
    stream.finish(result.text, 'done');
    return 'completed' as const;
  } catch (error) {
    stream.cancel();
    const notStarted = !record || (error instanceof ExternalAgentExecutionError && error.knownNotStarted);
    if (record && !completed) {
      await settleAgentDispatch(taskId, record, notStarted ? 'failed' : 'unknown');
    }
    const state = useAppStore.getState();
    const message = state.messages.find((item) => item.id === messageId
      && item.conversationId === conversationId && item.agentTaskId === taskId);
    if (message) {
      const reason = signal.aborted ? t('Codex 已停止') : chatError(error, notStarted);
      state.updateMessage(messageId, { status: signal.aborted ? 'interrupted' : 'error',
        content: signal.aborted && message.content ? message.content : reason, responseError: reason,
        activity: undefined, activityStartedAt: undefined });
    }
    return 'failed' as const;
  } finally {
    stream.cancel();
  }
}

/** 独立窗口只能请求使用主窗口当前会话中已经选定的 Antigravity 模型和执行器身份。 */
export function canSendAntigravityChat(projectId: string, conversationId: string, selection: AntigravityChatSelection): boolean {
  const state = useAppStore.getState();
  const conversation = state.conversations.find((item) => item.id === conversationId && !item.deletedAt);
  const binding = conversation?.executionSelection;
  return !!conversation && !conversation.workbenchTarget && binding?.kind === 'antigravity'
    && !!selection.modelId && !!selection.executionFingerprint && binding.modelId === selection.modelId
    && binding.effort === selection.effort && binding.executionFingerprint === selection.executionFingerprint
    && (isGeneralAssistantScope(projectId) ? conversation.projectId === projectId
      : state.currentProjectId === projectId && state.projectLoadStatus === 'ready'
        && isConversationInProjectScope(state.projects, projectId, conversation.projectId));
}

async function verifyAntigravityConnection(binding: AntigravityChatSelection): Promise<void> {
  const status = await getAntigravityAgentStatus();
  if (!status.available) throw new ExternalAgentExecutionError(status.errorCode ?? 'ANTIGRAVITY_NOT_AVAILABLE', true);
  if (status.executionFingerprint !== binding.executionFingerprint) throw new Error('ANTIGRAVITY_IDENTITY_CHANGED');
  if (!supportsExternalAgentModel(ANTIGRAVITY_EXTERNAL_PROVIDER_ID, status.models, binding.modelId, binding.effort)) {
    throw new Error('ANTIGRAVITY_SELECTION_CHANGED');
  }
}

function antigravityChatError(error: unknown, notStarted: boolean): string {
  const code = error instanceof ExternalAgentExecutionError ? error.code : undefined;
  const reason = code === 'ANTIGRAVITY_USAGE_LIMIT' ? t('Google 账号套餐或 API 用量已达上限')
    : code === 'ANTIGRAVITY_CHAT_SESSION_LOST' ? t('Antigravity 原对话会话已失效，请新建对话后重试。')
    : code === 'ANTIGRAVITY_ACCOUNT_REQUIRED' || code === 'ANTIGRAVITY_AUTH_FAILED' || code?.startsWith('ANTIGRAVITY_OAUTH_')
      ? t('请在设置里的「外部 Agent」重新授权 Google 或检查 API 凭据') : '';
  if (notStarted) return reason || t('请刷新 Antigravity 连接并重新选择模型');
  return [reason, t('请先核实 Antigravity 上次请求，再发送新消息')].filter(Boolean).join(' ');
}

/** 只发送用户本轮文字。上下文由原生按执行器、项目、对话和首消息隔离。 */
export async function runAntigravityChat(task: AgentTask, messageId: string, signal: AbortSignal, stream: ChatStream) {
  const { id: taskId, projectId, conversationId, antigravityChat } = task;
  const revalidate = () => {
    signal.throwIfAborted();
    const state = useAppStore.getState();
    const live = state.agentTasks.find((item) => item.id === taskId);
    if (!antigravityChat || !live || live.status !== 'running' || live.executionKind !== 'antigravity'
      || live.projectId !== projectId || live.conversationId !== conversationId
      || !canSendAntigravityChat(projectId, conversationId, antigravityChat)) throw new Error('ANTIGRAVITY_CONTEXT_CHANGED');
    assertAgentProjectContext(state, task, { checkRevision: false });
  };
  let record: AgentDispatchRecord | undefined;
  let completed = false;
  try {
    if (!antigravityChat) throw new Error('ANTIGRAVITY_IDENTITY_CHANGED');
    revalidate();
    await verifyAntigravityConnection(antigravityChat);
    const chatSessionId = await firstMessageId(conversationId);
    revalidate();
    record = await beginAgentDispatch({ taskId, kind: 'model', signal, revalidate });
    const result = await executeAntigravityAcp({
      providerId: ANTIGRAVITY_EXTERNAL_PROVIDER_ID, directChat: true, chatSessionId, projectId, conversationId, taskId,
      invocationId: 'chat-' + crypto.randomUUID(), stageId: 'chat', runRevision: 1,
      expectedFingerprint: antigravityChat.executionFingerprint, modelId: antigravityChat.modelId,
      ...(antigravityChat.effort !== undefined ? { effort: antigravityChat.effort } : {}),
      systemPrompt: '', userPrompt: task.goal, maxOutputChars: 64000, signal,
      onProgress: ({ delta }) => {
        if (!delta || completed || signal.aborted) return;
        revalidate();
        stream.append(delta);
      },
    });
    completed = true;
    await settleAgentDispatch(taskId, record, 'succeeded');
    await verifyAntigravityConnection(antigravityChat);
    revalidate();
    stream.finish(result.text, 'done');
    return 'completed' as const;
  } catch (error) {
    stream.cancel();
    const notStarted = !record || (error instanceof ExternalAgentExecutionError && error.knownNotStarted);
    if (record && !completed) {
      await settleAgentDispatch(taskId, record, notStarted ? 'failed' : 'unknown');
    }
    const state = useAppStore.getState();
    const message = state.messages.find((item) => item.id === messageId
      && item.conversationId === conversationId && item.agentTaskId === taskId);
    if (message) {
      const reason = signal.aborted ? t('Antigravity 已停止') : antigravityChatError(error, notStarted);
      state.updateMessage(messageId, {
        status: signal.aborted ? 'interrupted' : 'error',
        content: signal.aborted && message.content ? message.content : reason, responseError: reason,
        activity: undefined, activityStartedAt: undefined,
      });
    }
    return 'failed' as const;
  } finally {
    stream.cancel();
  }
}

/** 独立窗口只能请求使用主窗口当前会话中已经选定的外部执行器模型与身份。 */
export function canSendExternalAgentChat(
  projectId: string,
  conversationId: string,
  selection: ExternalAgentChatSelection,
): boolean {
  const state = useAppStore.getState();
  const conversation = state.conversations.find((item) => item.id === conversationId && !item.deletedAt);
  const binding = conversation?.executionSelection;
  return !!conversation && !conversation.workbenchTarget && binding?.kind === 'external-agent'
    && isGenericExternalAgentProviderId(selection.providerId)
    && binding.providerId === selection.providerId
    && !!selection.modelId && !!selection.executionFingerprint
    && binding.modelId === selection.modelId
    && binding.effort === selection.effort
    && binding.executionFingerprint === selection.executionFingerprint
    && (isGeneralAssistantScope(projectId) ? conversation.projectId === projectId
      : state.currentProjectId === projectId && state.projectLoadStatus === 'ready'
        && isConversationInProjectScope(state.projects, projectId, conversation.projectId));
}

async function verifyGenericExternalConnection(binding: ExternalAgentChatSelection): Promise<void> {
  const status = await getGenericExternalAgentStatus(binding.providerId);
  if (!status.available) {
    throw new ExternalAgentExecutionError(status.errorCode ?? 'EXTERNAL_AGENT_NOT_AVAILABLE', true);
  }
  if (status.executionFingerprint !== binding.executionFingerprint) {
    throw new Error('EXTERNAL_AGENT_IDENTITY_CHANGED');
  }
  if (!supportsExternalAgentModel(binding.providerId, status.models, binding.modelId, binding.effort)) {
    throw new Error('EXTERNAL_AGENT_SELECTION_CHANGED');
  }
}

function genericExternalChatError(providerName: string, error: unknown, notStarted: boolean): string {
  const code = error instanceof ExternalAgentExecutionError ? error.code : undefined;
  const reason = code === 'EXTERNAL_AGENT_USAGE_LIMIT' ? t('{name} 用量或配额已达上限', { name: providerName })
    : code === 'EXTERNAL_AGENT_CHAT_SESSION_LOST' ? t('{name} 原对话会话已失效，请新建对话后重试。', { name: providerName })
    : code === 'EXTERNAL_AGENT_AUTH_REQUIRED' || code === 'EXTERNAL_AGENT_AUTH_FAILED'
      ? t('请先在终端完成 {name} 登录后重试', { name: providerName }) : '';
  if (notStarted) return reason || t('请刷新 {name} 连接并重新选择模型', { name: providerName });
  return [reason, t('请先核实 {name} 上次请求，再发送新消息', { name: providerName })].filter(Boolean).join(' ');
}

/** 通用外部 CLI 直聊：只发送用户本轮文字，上下文由原生按执行器、项目、对话和首消息隔离。 */
export async function runExternalAgentChat(
  task: AgentTask,
  messageId: string,
  signal: AbortSignal,
  stream: ChatStream,
) {
  const { id: taskId, projectId, conversationId, externalAgentChat } = task;
  const providerName = externalAgentChat ? getExternalAgentMetadata(externalAgentChat.providerId).shortName : t('外部 Agent');
  const revalidate = () => {
    signal.throwIfAborted();
    const state = useAppStore.getState();
    const live = state.agentTasks.find((item) => item.id === taskId);
    if (!externalAgentChat || !live || live.status !== 'running' || live.executionKind !== 'external-agent'
      || live.projectId !== projectId || live.conversationId !== conversationId
      || !canSendExternalAgentChat(projectId, conversationId, externalAgentChat)) {
      throw new Error('EXTERNAL_AGENT_CONTEXT_CHANGED');
    }
    assertAgentProjectContext(state, task, { checkRevision: false });
  };
  let record: AgentDispatchRecord | undefined;
  let completed = false;
  try {
    if (!externalAgentChat) throw new Error('EXTERNAL_AGENT_IDENTITY_CHANGED');
    revalidate();
    await verifyGenericExternalConnection(externalAgentChat);
    const chatSessionId = await firstMessageId(conversationId);
    revalidate();
    record = await beginAgentDispatch({ taskId, kind: 'model', signal, revalidate });
    const result = await executeGenericExternalAgent({
      providerId: externalAgentChat.providerId,
      directChat: true,
      chatSessionId,
      projectId,
      conversationId,
      taskId,
      invocationId: 'chat-' + crypto.randomUUID(),
      stageId: 'chat',
      runRevision: 1,
      expectedFingerprint: externalAgentChat.executionFingerprint,
      modelId: externalAgentChat.modelId,
      ...(externalAgentChat.effort !== undefined ? { effort: externalAgentChat.effort } : {}),
      systemPrompt: '',
      userPrompt: task.goal,
      maxOutputChars: 64000,
      signal,
      onProgress: ({ delta }) => {
        if (!delta || completed || signal.aborted) return;
        revalidate();
        stream.append(delta);
      },
    });
    completed = true;
    await settleAgentDispatch(taskId, record, 'succeeded');
    await verifyGenericExternalConnection(externalAgentChat);
    revalidate();
    stream.finish(result.text, 'done');
    return 'completed' as const;
  } catch (error) {
    stream.cancel();
    const notStarted = !record || (error instanceof ExternalAgentExecutionError && error.knownNotStarted);
    if (record && !completed) {
      await settleAgentDispatch(taskId, record, notStarted ? 'failed' : 'unknown');
    }
    const state = useAppStore.getState();
    const message = state.messages.find((item) => item.id === messageId
      && item.conversationId === conversationId && item.agentTaskId === taskId);
    if (message) {
      const reason = signal.aborted
        ? t('{name} 已停止', { name: providerName })
        : genericExternalChatError(providerName, error, notStarted);
      state.updateMessage(messageId, {
        status: signal.aborted ? 'interrupted' : 'error',
        content: signal.aborted && message.content ? message.content : reason,
        responseError: reason,
        activity: undefined,
        activityStartedAt: undefined,
      });
    }
    return 'failed' as const;
  } finally {
    stream.cancel();
  }
}
