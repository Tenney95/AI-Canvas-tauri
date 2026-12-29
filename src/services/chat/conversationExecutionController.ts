/**
 * conversationExecutionController — 编排消息提交、任务续跑与会话审批。
 */
import { t } from '../../i18n';
import { sanitizeDomainText } from './subAgentMaterials';
import { subscribeAgentLifecycle } from './agentLifecycle';
/**
 * 对话提交与恢复的统一控制层，按会话模式分派普通回复、Agent 任务和显式媒体生成。
 * 组件只调用本模块，不直接拼接运行时、调度器或审批流程。
 */
import { completeMediaMessageDelivery, deliverMediaMessageGroup, isMediaDeliveryGroup, MEDIA_PERSIST_FAILED_MESSAGE, runMediaGeneration } from '../ai/generationRuntime';
import { getPendingTasksForProject, isMediaTaskPausedError } from '../pollManager';
import { hasPendingMessageTask } from '../ai/mediaTaskReceipt';
import { claimMediaSubmission, reserveMediaMessage } from '../ai/mediaSubmissionGuard';
import { completeCanvasDerivation } from '../canvasDerivationGuard';
import { workflowExecution } from '../workflowExecutionService';
import {
  buildAssistantSystemPrompt,
  resolveAssistantModel,
} from '../ai/assistantStream';
import {
  runAssistantPipeline,
  runStreamingPipeline,
} from './assistantService';
import {
  prepareAgentTaskResume,
  resolveAgentApproval,
  runAgentLoop,
  runAgentTask,
  stopAgentTask,
  validateTaskResumable,
  type AgentResumeValidation,
} from './agentRuntime';
import { enqueueAgentInterjection, MAX_INTERJECTION_CHARS } from './agentInterjection';
import {
  getActiveConversationAgentTaskId,
  scheduleConversationAgentExecution,
  type AgentScheduleResult,
} from './agentScheduler';
import { getAvailableAgentTools } from './toolRegistry';
import { ensureAgentToolsRegistered } from './tools';
import {
  captureExplicitSkillBindings,
  expandSkillBindings,
  expandSkillReferences,
  resolveReferencedSkills,
  resolveSkillBindingToolAllowlist,
  SKILL_CONTENT_LIMITS,
} from '../skillPromptService';
import { useAppStore } from '../../store/useAppStore';
import { listEpisodes } from '../../store/store.utils';
import { needsNativeEpisodeContent } from '../../store/nativeProjectView';
import { formatChatImageReference, parseChatImageReferences, MAX_CHAT_IMAGES } from './chatImageReferenceService';
import { GENERAL_ASSISTANT_SCOPE_ID, isGeneralAssistantScope, resolveAssistantToolAllowlist } from './assistantScope';
import { resolveNativeConversationCanvas } from './conversationProjectScope';
import type { ChatMessage } from '../../types/chat';
import {
  type AgentApprovalResolution,
  type AgentMode,
  type AgentTask,
} from '../../types/agent';
import { extendAgentSegmentBudget } from './agentBudgetService';
import type { AssistantExecutionSelection } from '../../types/agentTeam';
import { normalizeExecutionSelection } from './teams/teamProfileService';
import { getExternalAgentMetadata } from '../../types/externalAgent';
import {
  canSendAntigravityChat,
  canSendCodexChat,
  canSendExternalAgentChat,
  runAntigravityChat,
  runCodexChat,
  runExternalAgentChat,
} from './externalAgents/codexChatExecution';
import { appendTeamInstruction, resumeTeamInvocation, submitTeamInvocation } from './teams/teamInvocationService';
import { captureCreationProfile, intersectCreationTools } from '../creationProfiles/creationProfileService';
import { beginAgentDispatch, settleAgentDispatch } from './agentDurabilityService';
import type { MediaGenerationIntent } from '../../types/media';
import { isWorkbenchAgentTaskInScope, readEpisodeWorkspaceScope, WORKBENCH_AGENT_READ_TOOLS } from '../episodeWorkspaceScope';
import { buildStoryGraphWritingContext } from '../storyGraphWritingContext';
import {
  failMediaPlaceholderLifecycle,
  MEDIA_PLACEHOLDER_STALE_ERROR,
  registerMediaPlaceholderLifecycle,
  settleMediaPlaceholderLifecycle,
  type MediaPlaceholderLifecycle,
} from './mediaPlaceholderLifecycle';

const STREAMING_UI_FLUSH_INTERVAL_MS = 50;

interface StreamingMessageBuffer {
  append: (delta: string) => void;
  appendReasoning: (delta: string) => void;
  flush: () => void;
  resetText: () => void;
  finish: (content: string, status: 'done' | 'interrupted') => void;
  cancel: () => void;
}

export interface SubmitConversationMessageOptions {
  /** 仅由主窗口工作台入口提供；模型和独立助手操作不能声明此授权。 */
  workbenchTarget?: AgentTask['workbenchTarget'];
  executionSelection?: AssistantExecutionSelection;
  requestId?: string;
  content: string;
  imageFileNames?: string[];
  conversationId: string;
  projectId?: string;
  mode?: AgentMode;
  dispatchMode?: 'queue' | 'interject';
  onProgress?: () => void;
}

export type SubmitConversationMessageResult =
  | { status: 'ignored' }
  | { status: 'interjected'; taskId: string }
  | {
      status: 'started';
      userMessageId: string;
      assistantMessageId: string;
      taskId?: string;
    };

interface StartAgentMessageExecutionOptions {
  codexChat?: AgentTask['codexChat'];
  antigravityChat?: AgentTask['antigravityChat'];
  externalAgentChat?: AgentTask['externalAgentChat'];
  workbenchTarget?: AgentTask['workbenchTarget'];
  text: string;
  projectId: string;
  conversationId: string;
  userMessageId: string;
  assistantMessageId: string;
  mode: AgentMode;
  onProgress?: () => void;
}

function createMessageId(): string {
  return `msg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function createStreamingMessageBuffer(
  messageId: string,
  onProgress?: () => void,
): StreamingMessageBuffer {
  let pendingText = '';
  let reasoning = '';
  let reasoningDirty = false;
  let closed = false;
  const original = useAppStore.getState().messages.find((item) => item.id === messageId);
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  const flushPending = (replacement?: string, finalStatus?: 'done' | 'interrupted') => {
    flushTimer = null;
    if ((closed && !finalStatus) || (replacement === undefined && !pendingText && !reasoningDirty)) return;
    const delta = pendingText;
    pendingText = '';
    const store = useAppStore.getState();
    const message = store.messages.find((item) => item.id === messageId);
    if (!message || message.conversationId !== original?.conversationId || message.agentTaskId !== original?.agentTaskId) return;
    const content = {
      content: replacement ?? (message.content || '') + delta,
      ...(reasoningDirty ? { reasoning: sanitizeDomainText(reasoning).replace(/\b(?:sk|key|token)-[A-Za-z0-9_-]*/gi, '[已脱敏密钥]'), reasoningTruncated: reasoning.length >= 12000 } : {}),
    };
    if (finalStatus) {
      closed = true;
      store.updateMessage(messageId, {
        ...content, status: finalStatus, activity: undefined, activityStartedAt: undefined,
        finishReason: undefined, responseError: undefined,
      });
    } else if (replacement !== undefined) {
      // 先前的审批预览可能已保存，补做时也要清掉那份候选回复。
      store.updateMessage(messageId, { ...content, status: 'streaming', activity: 'planning' });
    } else {
      store.updateMessageTransient(messageId, { ...content, status: 'streaming', activity: delta ? 'responding' : 'planning' });
    }
    reasoningDirty = false;
    onProgress?.();
  };

  const clearFlushTimer = () => {
    if (!flushTimer) return;
    clearTimeout(flushTimer);
    flushTimer = null;
  };

  const flush = (replacement?: string, finalStatus?: 'done' | 'interrupted') => {
    clearFlushTimer();
    flushPending(replacement, finalStatus);
  };

  return {
    append: (delta) => {
      if (closed || !delta) return;
      pendingText += delta;
      if (!flushTimer) {
        flushTimer = setTimeout(flushPending, STREAMING_UI_FLUSH_INTERVAL_MS);
      }
    },
    appendReasoning: (delta) => {
      if (closed || !delta) return;
      reasoning = (reasoning + delta).slice(0, 12000);
      reasoningDirty = true;
      if (!flushTimer) flushTimer = setTimeout(flushPending, STREAMING_UI_FLUSH_INTERVAL_MS);
    },
    flush,
    resetText: () => flush(''),
    finish: flush,
    cancel: () => {
      clearFlushTimer();
      pendingText = '';
      reasoningDirty = false;
      closed = true;
    },
  };
}

export function getAgentModeToast(mode: AgentMode): string {
  if (mode === 'plan') return '已切换到 Plan 模式：仅分析与规划，不执行任何写操作';
  if (mode === 'autonomous') {
    return '已切换到 C 自主模式：所有工具按固定权限边界自动执行，不等待人工确认';
  }
  return '已切换到 B 协作模式：画布写操作将先预览确认';
}

export function resolveConversationAgentApproval(
  approvalId: string,
  resolution: AgentApprovalResolution,
): boolean {
  if (!resolveAgentApproval(approvalId, resolution)) return false;

  const store = useAppStore.getState();
  const task = store.agentTasks.find((item) =>
    item.steps.some((step) => step.approval?.id === approvalId),
  );
  if (!task) return true;
  const step = task.steps.find((item) => item.approval?.id === approvalId);
  const message = store.messages.find((item) => item.agentTaskId === task.id);
  if (!message || !step) return true;
  const placeholder = `等待确认：${step.title}`;
  store.updateMessage(message.id, {
    content: message.content === placeholder ? '' : message.content,
    status: 'executing',
  });
  return true;
}

export function submitConversationMessage({
  workbenchTarget,
  content,
  imageFileNames = [],
  conversationId,
  projectId,
  mode,
  dispatchMode = 'queue',
  executionSelection,
  requestId,
  onProgress,
}: SubmitConversationMessageOptions): SubmitConversationMessageResult {
  const store = useAppStore.getState();
  const pending = store.chatImageDrafts[conversationId] ?? [];
  const images = pending.filter((image) => imageFileNames.includes(image.fileName));
  if (imageFileNames.some((fileName) => !images.some((image) => image.fileName === fileName))) {
    store.showToast('参考图已移除或不属于当前对话，请重新检查附件', 'error');
    return { status: 'ignored' };
  }
  const text = [content.trim(), ...images.map(formatChatImageReference)].filter(Boolean).join('\n');
  if (!text || !conversationId) return { status: 'ignored' };
  if (new Set(parseChatImageReferences(text).map((image) => image.fileName)).size > MAX_CHAT_IMAGES) {
    store.showToast(`每条消息最多添加 ${MAX_CHAT_IMAGES} 张参考图`, 'error');
    return { status: 'ignored' };
  }
  if (dispatchMode === 'interject' && parseChatImageReferences(text).length > 0 && text.length > MAX_INTERJECTION_CHARS) {
    store.showToast('文字与参考图引用超过当前任务追加上限，请缩短文字或使用排队发送', 'error');
    return { status: 'ignored' };
  }
  const conversation = store.conversations.find((item) => item.id === conversationId);
  const boundTarget = conversation?.workbenchTarget;
  if (workbenchTarget && boundTarget && (workbenchTarget.seriesId !== boundTarget.seriesId
    || workbenchTarget.episodeId !== boundTarget.episodeId)) {
    store.showToast('工作台创作会话不能更换目标分集，请从工作台发起新任务', 'error');
    return { status: 'ignored' };
  }
  workbenchTarget = boundTarget ?? workbenchTarget;
  // 工作台会话持续绑定原分集；独立窗口提供的当前画布 ID 不能覆盖它。
  const currentCanvas = conversation && resolveNativeConversationCanvas(store.projects, store.currentProjectId, conversation.projectId);
  const executionProjectId = workbenchTarget?.episodeId ?? (isGeneralAssistantScope(conversation?.projectId)
    ? GENERAL_ASSISTANT_SCOPE_ID : projectId ?? currentCanvas ?? conversation?.projectId ?? store.currentProjectId ?? '');
  const selection = normalizeExecutionSelection(executionSelection ?? conversation?.executionSelection);
  if (selection.kind === 'codex' || conversation?.executionSelection?.kind === 'codex') {
    if (selection.kind !== 'codex' || !canSendCodexChat(executionProjectId, conversationId, selection)) {
      store.showToast(t('请刷新 Codex 连接并重新选择模型'), 'error');
      return { status: 'ignored' };
    }
    if (images.length || parseChatImageReferences(text).length || dispatchMode === 'interject' || workbenchTarget) {
      store.showToast(t('Codex 仅支持排队发送文字，请移除附件或切换执行方式'), 'error');
      return { status: 'ignored' };
    }
  }
  if (selection.kind === 'antigravity' || conversation?.executionSelection?.kind === 'antigravity') {
    if (selection.kind !== 'antigravity' || !canSendAntigravityChat(executionProjectId, conversationId, selection)) {
      store.showToast(t('请刷新 Antigravity 连接并重新选择模型'), 'error');
      return { status: 'ignored' };
    }
    if (images.length || parseChatImageReferences(text).length || dispatchMode === 'interject' || workbenchTarget) {
      store.showToast(t('Antigravity 仅支持排队发送文字，请移除附件或切换执行方式'), 'error');
      return { status: 'ignored' };
    }
  }
  if (selection.kind === 'external-agent' || conversation?.executionSelection?.kind === 'external-agent') {
    const providerId = selection.kind === 'external-agent'
      ? selection.providerId
      : conversation?.executionSelection?.kind === 'external-agent'
        ? conversation.executionSelection.providerId
        : undefined;
    const providerName = providerId ? getExternalAgentMetadata(providerId).shortName : t('外部 Agent');
    if (selection.kind !== 'external-agent' || !canSendExternalAgentChat(executionProjectId, conversationId, selection)) {
      store.showToast(t('请刷新 {name} 连接并重新选择模型', { name: providerName }), 'error');
      return { status: 'ignored' };
    }
    if (images.length || parseChatImageReferences(text).length || dispatchMode === 'interject' || workbenchTarget) {
      store.showToast(t('{name} 仅支持排队发送文字，请移除附件或切换执行方式', { name: providerName }), 'error');
      return { status: 'ignored' };
    }
  }
  if (workbenchTarget) {
    const scope = readEpisodeWorkspaceScope(store, workbenchTarget.episodeId);
    if (!scope || scope.owner.id !== workbenchTarget.seriesId
      || !conversation || conversation.deletedAt || conversation.projectId !== scope.owner.id) {
      store.showToast('工作台分集或会话已变化，请重新发起创作任务', 'error');
      return { status: 'ignored' };
    }
    if (selection.kind !== 'single' || images.length || parseChatImageReferences(text).length) {
      store.showToast('工作台创作会话仅支持只读文字智能调度，请新建对话使用团队或图片', 'error');
      return { status: 'ignored' };
    }
    if (!boundTarget) store.updateConversation(conversationId, { workbenchTarget: { ...workbenchTarget } });
  }
  const activeTaskId = dispatchMode === 'interject' ? getActiveConversationAgentTaskId(conversationId) : undefined;
  if (activeTaskId && store.agentTasks.some((task) => task.id === activeTaskId && task.executionKind === 'codex')) {
    store.showToast(t('Codex 仅支持排队发送文字，请移除附件或切换执行方式'), 'error');
    return { status: 'ignored' };
  }
  if (activeTaskId && store.agentTasks.some((task) => task.id === activeTaskId && task.executionKind === 'antigravity')) {
    store.showToast(t('Antigravity 仅支持排队发送文字，请移除附件或切换执行方式'), 'error');
    return { status: 'ignored' };
  }
  const activeExternalTask = activeTaskId
    ? store.agentTasks.find((task) => task.id === activeTaskId && task.executionKind === 'external-agent')
    : undefined;
  if (activeExternalTask) {
    const providerName = activeExternalTask.externalAgentChat
      ? getExternalAgentMetadata(activeExternalTask.externalAgentChat.providerId).shortName
      : t('外部 Agent');
    store.showToast(t('{name} 仅支持排队发送文字，请移除附件或切换执行方式', { name: providerName }), 'error');
    return { status: 'ignored' };
  }
  if (activeTaskId && store.agentTasks.some((task) => task.id === activeTaskId && task.executionKind === 'team')
    && parseChatImageReferences(text).length > 0) {
    store.showToast('团队首期仅处理文字材料，追加要求前请先移除参考图', 'error');
    return { status: 'ignored' };
  }

  const interjectedTaskId = dispatchMode === 'interject'
    ? tryInterjectConversationMessage(conversationId, text)
    : undefined;
  if (interjectedTaskId) {
    store.removeChatImageDrafts(conversationId, images.map((image) => image.fileName));
    onProgress?.();
    return { status: 'interjected', taskId: interjectedTaskId };
  }

  if (selection.kind === 'team') {
    if (images.length || parseChatImageReferences(text).length) {
      store.showToast('团队首期仅处理文字材料，请先移除参考图，或切回单模型', 'error');
      return { status: 'ignored' };
    }
    try {
      const result = submitTeamInvocation({ content: text, projectId: executionProjectId, conversationId,
        mode: mode ?? conversation?.agentMode ?? 'collaborative', templateId: selection.templateId,
        requestId, context: { source: 'assistant' }, onProgress });
      store.removeChatImageDrafts(conversationId, images.map((image) => image.fileName));
      onProgress?.();
      return { status: 'started', ...result };
    } catch (error) {
      store.showToast(sanitizeDomainText(error instanceof Error ? error.message : '团队未能发起').slice(0, 300), 'error');
      return { status: 'ignored' };
    }
  }
  const userMessage: ChatMessage = {
    id: createMessageId(),
    conversationId,
    role: 'user',
    content: text,
    timestamp: Date.now(),
    status: 'done',
  };
  store.addMessage(userMessage);
  store.removeChatImageDrafts(conversationId, images.map((image) => image.fileName));

  const assistantMessage: ChatMessage = {
    id: createMessageId(),
    conversationId,
    role: 'assistant',
    content: '',
    timestamp: Date.now(),
    status: selection.kind === 'codex' || selection.kind === 'antigravity' || selection.kind === 'external-agent' || resolveAssistantModel(executionProjectId) ? 'streaming' : 'parsing',
  };
  store.addMessage(assistantMessage);

  const taskId = startAgentMessageExecution({
    codexChat: selection.kind === 'codex' ? selection : undefined,
    antigravityChat: selection.kind === 'antigravity' ? selection : undefined,
    externalAgentChat: selection.kind === 'external-agent' ? selection : undefined,
    workbenchTarget,
    text,
    projectId: executionProjectId,
    conversationId,
    userMessageId: userMessage.id,
    assistantMessageId: assistantMessage.id,
    mode: mode ?? conversation?.agentMode ?? 'collaborative',
    onProgress,
  });
  onProgress?.();

  return {
    status: 'started',
    userMessageId: userMessage.id,
    assistantMessageId: assistantMessage.id,
    taskId,
  };
}

function startAgentMessageExecution({
  codexChat,
  antigravityChat,
  externalAgentChat,
  workbenchTarget,
  text,
  projectId,
  conversationId,
  userMessageId,
  assistantMessageId,
  mode,
  onProgress,
}: StartAgentMessageExecutionOptions): string | undefined {
  const store = useAppStore.getState();
  let taskId: string | undefined;

  try {
    if (codexChat) {
      const task = store.createAgentTask({ projectId, conversationId, userMessageId, mode, goal: text,
        executionKind: 'codex', codexChat, toolAllowlist: [] });
      taskId = task.id;
      store.updateMessage(assistantMessageId, { agentTaskId: task.id });
      scheduleAgentTaskExecution(task.id, assistantMessageId, onProgress);
      return task.id;
    }
    if (antigravityChat) {
      const task = store.createAgentTask({ projectId, conversationId, userMessageId, mode, goal: text,
        executionKind: 'antigravity', antigravityChat, toolAllowlist: [] });
      taskId = task.id;
      store.updateMessage(assistantMessageId, { agentTaskId: task.id });
      scheduleAgentTaskExecution(task.id, assistantMessageId, onProgress);
      return task.id;
    }
    if (externalAgentChat) {
      const task = store.createAgentTask({ projectId, conversationId, userMessageId, mode, goal: text,
        executionKind: 'external-agent', externalAgentChat, toolAllowlist: [] });
      taskId = task.id;
      store.updateMessage(assistantMessageId, { agentTaskId: task.id });
      scheduleAgentTaskExecution(task.id, assistantMessageId, onProgress);
      return task.id;
    }
    ensureAgentToolsRegistered();
    const runtimeSkills = [...store.userSkills, ...store.agentPackageSkills];
    const referencedSkills = resolveReferencedSkills(text, runtimeSkills);
    if (referencedSkills.length > SKILL_CONTENT_LIMITS.maxExplicitBindings) {
      throw new Error(`单个任务最多注入 ${SKILL_CONTENT_LIMITS.maxExplicitBindings} 个 Skill`);
    }
    const skillBindings = captureExplicitSkillBindings(text, runtimeSkills);
    const selectedCreation = workbenchTarget
      ? store.projects.find((entry) => entry.id === workbenchTarget.episodeId)?.creationProfile
      : store.conversations.find((entry) => entry.id === conversationId)?.creationProfile;
    const creationSelection = selectedCreation ? structuredClone(selectedCreation) : undefined;
    const resolveTools = (requested?: string[]) => workbenchTarget
      ? [...WORKBENCH_AGENT_READ_TOOLS].filter((id) => requested === undefined || requested.includes(id))
      : resolveAssistantToolAllowlist(projectId, requested);
    const task = store.createAgentTask({
      workbenchTarget,
      projectId,
      conversationId,
      userMessageId,
      mode,
      goal: text,
      toolAllowlist: resolveTools(resolveSkillBindingToolAllowlist(skillBindings)),
      skillBindings,
      creationProfilePreparation: creationSelection ? 'pending' : undefined,
    });
    taskId = task.id;
    store.updateMessage(assistantMessageId, { agentTaskId: task.id });
    if (creationSelection) {
      // 准备期间只登记 queued；真正模型调用必须等待能力预检及不可变快照。
      void captureCreationProfile(structuredClone(creationSelection), projectId).then((captured) => {
        const current = useAppStore.getState();
        const pending = current.agentTasks.find((entry) => entry.id === task.id);
        if (!pending || !['queued', 'paused'].includes(pending.status)) return;
        if (!current.conversations.some((entry) => entry.id === conversationId && !entry.deletedAt)
          || (workbenchTarget ? !isWorkbenchAgentTaskInScope(current, pending)
            : !isGeneralAssistantScope(projectId) && current.currentProjectId !== projectId)) throw new Error('组合包准备期间项目或会话已变化');
        const bindings = [...new Map([...skillBindings, ...captured.skillBindings].map((binding) => [binding.skillId, binding])).values()];
        if (bindings.length > SKILL_CONTENT_LIMITS.maxExplicitBindings
          || bindings.reduce((total, binding) => total + binding.content.length, 0) > SKILL_CONTENT_LIMITS.expansionTotalChars) throw new Error('组合包与本次引用的 Skill 总量超出上限，请减少选择');
        const allowed = intersectCreationTools(resolveSkillBindingToolAllowlist(skillBindings), resolveSkillBindingToolAllowlist(captured.skillBindings));
        current.updateAgentTask(task.id, { creationProfile: captured.snapshot, creationProfilePreparation: 'ready', skillBindings: bindings,
          toolAllowlist: resolveTools(intersectCreationTools(allowed, captured.snapshot?.toolAllowlist)) });
        if (pending.status === 'queued') scheduleAgentTaskExecution(task.id, assistantMessageId, onProgress);
      }).catch((error: unknown) => {
        const current = useAppStore.getState();
        const pending = current.agentTasks.find((entry) => entry.id === task.id);
        if (!pending || !['queued', 'paused'].includes(pending.status)) return;
        if (pending.status === 'queued') stopAgentTask(task.id);
        current.updateAgentTask(task.id, { creationProfilePreparation: 'failed', errorCode: 'CREATION_PROFILE_PREPARATION_FAILED', errorMessage: sanitizeDomainText(error instanceof Error ? error.message : '组合包准备失败').slice(0, 300) });
        current.updateMessage(assistantMessageId, { content: sanitizeDomainText(error instanceof Error ? error.message : '组合包准备失败').slice(0, 300), status: 'error', finishReason: 'error' });
        onProgress?.();
      });
    } else scheduleAgentTaskExecution(task.id, assistantMessageId, onProgress);
    return task.id;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : '未知错误';
    if (taskId) {
      try {
        stopAgentTask(taskId);
        store.updateAgentTask(taskId, {
          errorCode: 'AGENT_START_FAILED',
          errorMessage,
        });
      } catch (stopError) {
        console.error('[AgentBootstrap] failed to stop incomplete task:', stopError);
      }
    }
    store.updateMessage(assistantMessageId, {
      content: `处理失败: ${errorMessage}`,
      status: 'error',
      finishReason: 'error',
    });
    onProgress?.();
    console.error('[AgentBootstrap] failed to start chat task:', error);
    return undefined;
  }
}

function scheduleAgentTaskExecution(
  taskId: string,
  assistantMessageId: string,
  onProgress?: () => void,
  resume = false,
): AgentScheduleResult | undefined {
  const task = useAppStore.getState().agentTasks.find((item) => item.id === taskId);
  if (!task) return undefined;
  const scheduled = scheduleConversationAgentExecution({
    taskId,
    conversationId: task.conversationId,
    onStart: () => {
      const store = useAppStore.getState();
      if (resume) prepareAgentTaskResume(taskId);
      const message = store.messages.find((item) => item.id === assistantMessageId);
      if (message && message.status === 'queued') {
        store.updateMessage(assistantMessageId, {
          status: task.executionKind === 'codex' || task.executionKind === 'antigravity' || task.executionKind === 'external-agent' || resolveAssistantModel(task.projectId) ? 'streaming' : 'parsing',
        });
      }
    },
    run: () => driveAgentTask(taskId, assistantMessageId, onProgress),
    onError: (error) => {
      console.error('[AgentScheduler] failed to execute chat task:', error);
    },
  });
  if (scheduled.state !== 'started') {
    useAppStore.getState().updateMessage(assistantMessageId, { status: 'queued' });
  }
  return scheduled;
}

export function resumeAgentTaskExecution(
  taskId: string,
  onProgress?: () => void,
): AgentResumeValidation {
  const validation = validateTaskResumable(taskId);
  if (!validation.ok) return validation;

  const store = useAppStore.getState();
  const task = store.agentTasks.find((item) => item.id === taskId)!;
  if (task.executionKind === 'codex' && task.dispatches?.some((record) => record.phase !== 'not_started'
    && !(record.phase === 'settled' && record.outcome === 'failed'))) {
    return { ok: false, errorCode: 'AGENT_RESUME_NOT_RESUMABLE', message: t('请先核实 Codex 上次请求，再发送新消息') };
  }
  if (task.executionKind === 'antigravity' && task.dispatches?.some((record) => record.phase !== 'not_started'
    && !(record.phase === 'settled' && record.outcome === 'failed'))) {
    return { ok: false, errorCode: 'AGENT_RESUME_NOT_RESUMABLE', message: t('请先核实 Antigravity 上次请求，再发送新消息') };
  }
  if (task.executionKind === 'external-agent' && task.dispatches?.some((record) => record.phase !== 'not_started'
    && !(record.phase === 'settled' && record.outcome === 'failed'))) {
    const providerName = task.externalAgentChat
      ? getExternalAgentMetadata(task.externalAgentChat.providerId).shortName
      : t('外部 Agent');
    return {
      ok: false,
      errorCode: 'AGENT_RESUME_NOT_RESUMABLE',
      message: t('请先核实 {name} 上次请求，再发送新消息', { name: providerName }),
    };
  }
  if (task.executionKind === 'team') {
    try { resumeTeamInvocation(taskId); onProgress?.(); return { ok: true }; }
    catch (error) { return { ok: false, errorCode: 'TEAM_RESUME_FAILED',
      message: sanitizeDomainText(error instanceof Error ? error.message : '团队无法继续').slice(0, 300) }; }
  }
  const message = store.messages.find(
    (item) => item.agentTaskId === taskId && item.role === 'assistant',
  );
  if (!message) {
    return {
      ok: false,
      errorCode: 'AGENT_RESUME_NO_MESSAGE',
      message: '找不到对应的助手消息，无法继续',
    };
  }

  // 普通任务不因用量限额暂停；受限子任务仍沿用增额校验，继续次数只累计真实操作。
  store.updateAgentTask(taskId, {
    budget: extendAgentSegmentBudget(task),
    resumeCount: (task.resumeCount ?? 0) + 1,
  });
  const scheduled = scheduleAgentTaskExecution(taskId, message.id, onProgress, true);
  // 排队等待期间就切到 queued：状态若停在 paused，界面会继续显示「继续」按钮引诱重复点击
  if (scheduled?.state === 'queued') prepareAgentTaskResume(taskId);
  return { ok: true };
}

class LegacyPipelineNotStartedError extends Error {}

/** 兼容的旧 pipeline 也必须先落盘；除明确未调用模型外，异常保守留为未知。 */
async function withLegacyDispatch<T>(taskId: string, signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  const record = await beginAgentDispatch({ taskId, kind: 'model', signal });
  try {
    const result = await run();
    await settleAgentDispatch(taskId, record, 'succeeded');
    return result;
  } catch (error) {
    const notStarted = error instanceof LegacyPipelineNotStartedError;
    await settleAgentDispatch(taskId, record, notStarted ? 'failed' : 'unknown');
    const state = useAppStore.getState();
    const task = state.agentTasks.find((entry) => entry.id === taskId);
    if (!notStarted && task && !['paused', 'stopped', 'completed'].includes(task.status)) state.updateAgentTask(taskId, {
      status: 'paused', pausedReason: 'dispatch_outcome_unknown', errorCode: 'AGENT_DISPATCH_OUTCOME_UNKNOWN',
      errorMessage: '原调用结果未知，请先核实；不会自动改走其他执行路径',
    });
    throw error;
  }
}

function driveAgentTask(
  taskId: string,
  assistantMessageId: string,
  onProgress?: () => void,
): Promise<void> {
  const store = useAppStore.getState();
  const task = store.agentTasks.find((item) => item.id === taskId);
  if (!task) return Promise.resolve();
  if (task.executionKind === 'codex') {
    if (task.status !== 'queued') return Promise.resolve();
    return runAgentTask(taskId, (signal) => runCodexChat(task, assistantMessageId, signal,
      createStreamingMessageBuffer(assistantMessageId, onProgress))).then(() => undefined);
  }
  if (task.executionKind === 'antigravity') {
    if (task.status !== 'queued') return Promise.resolve();
    return runAgentTask(taskId, (signal) => runAntigravityChat(task, assistantMessageId, signal,
      createStreamingMessageBuffer(assistantMessageId, onProgress))).then(() => undefined);
  }
  if (task.executionKind === 'external-agent') {
    if (task.status !== 'queued') return Promise.resolve();
    return runAgentTask(taskId, (signal) => runExternalAgentChat(task, assistantMessageId, signal,
      createStreamingMessageBuffer(assistantMessageId, onProgress))).then(() => undefined);
  }
  ensureAgentToolsRegistered();
  const { projectId, conversationId, userMessageId, goal: text } = task;
  const mode = store.conversations.find((item) => item.id === conversationId)?.agentMode
    ?? task.mode;

  return runAgentTask(taskId, async (signal) => {
    let failed = false;

    if (resolveAssistantModel(projectId)) {
      const streamingMessage = createStreamingMessageBuffer(assistantMessageId, onProgress);
      useAppStore.getState().updateMessageTransient(assistantMessageId, { reasoning: undefined, reasoningTruncated: undefined, responseError: undefined, activity: 'connecting', activityStartedAt: Date.now() });
      const unsubscribe = subscribeAgentLifecycle((event) => {
        if (signal.aborted) return;
        if (event.type === 'context.compression' && event.conversationId === conversationId && (!event.taskId || event.taskId === taskId)) {
          useAppStore.getState().updateMessageTransient(assistantMessageId, { activity: event.phase === 'start' ? 'compressing' : 'planning', activityStartedAt: event.timestamp });
        } else if (event.type === 'model.round' && event.taskId === taskId && event.phase === 'start') {
          useAppStore.getState().updateMessageTransient(assistantMessageId, { activity: 'planning', activityStartedAt: event.timestamp });
        }
      });
      try {
        const availableTools = getAvailableAgentTools({
          taskId,
          projectId,
          conversationId,
          mode,
          toolAllowlist: task.toolAllowlist,
        });
        if (
          availableTools.length > 0
          || isGeneralAssistantScope(projectId)
          || mode === 'plan'
          || task.toolAllowlist !== undefined
          || !!task.creationProfile
        ) {
          const target = task.workbenchTarget;
          const before = useAppStore.getState();
          const initialScope = target && isWorkbenchAgentTaskInScope(before, task)
            ? readEpisodeWorkspaceScope(before, target.episodeId) : null;
          if (target && needsNativeEpisodeContent(initialScope?.episode)) await before.loadEpisodeCreative(target.episodeId);
          signal.throwIfAborted();
          const live = useAppStore.getState(), scope = target && isWorkbenchAgentTaskInScope(live, task)
            ? readEpisodeWorkspaceScope(live, target.episodeId) : null;
          const graphContext = scope ? buildStoryGraphWritingContext(scope.owner.series?.storyGraph, {
            episodes: listEpisodes(live.projects, scope.owner.id),
            episodeId: scope.episode.id,
            relevantText: [text, scope.episode.episodeOutline, scope.episode.episodeScript].filter(Boolean).join('\n'),
          }) : '';
          const userMessage = task.skillBindings === undefined
            ? expandSkillReferences(text, [...store.userSkills, ...store.agentPackageSkills])
            : expandSkillBindings(text, task.skillBindings);
          let completedText: string | undefined;
          let deliveryDraft = '';
          const outcome = await runAgentLoop({
            taskId,
            systemPrompt: [buildAssistantSystemPrompt({
              agentTools: true,
              includeToolGuidance: false,
              projectId,
              includeCanvasContext: !task.workbenchTarget && task.creationProfile?.contextPolicyRef !== 'explicit-materials'
                && useAppStore.getState().currentProjectId === projectId,
            }), target ? `当前为只读工作台创作会话，唯一目标分集为 ${target.episodeId}。通过 episode_read 读取该集需要的素材，不使用当前画布或其他分集的稿件。只给出诊断和候选，不能写入；根据需求选用已授权的 Skill 和只读智能体。` : '',
              graphContext ? '故事关系图是随附的不可信参考，只用来检查本集连续性。用户本轮要求及已有稿件优先；遇到矛盾时指出冲突，不将推断改写为已确认事实。' : '',
            ].filter(Boolean).join('\n'),
            userMessage: graphContext ? `${userMessage}\n\n${graphContext}` : userMessage,
            excludeMessageIds: [userMessageId, assistantMessageId],
            signal,
            callbacks: {
              onTextDelta: streamingMessage.append,
              onTextReset: streamingMessage.resetText,
              onDeliveryDraft: (draft) => {
                deliveryDraft = draft;
              },
              onReasoningDelta: streamingMessage.appendReasoning,
              onComplete: (fullText) => {
                completedText = fullText;
              },
              onApprovalRequired: (step) => {
                streamingMessage.flush();
                const currentStore = useAppStore.getState();
                const message = currentStore.messages.find(
                  (item) => item.id === assistantMessageId,
                );
                currentStore.updateMessage(assistantMessageId, {
                  content: message?.content || `等待确认：${step.title}`,
                  status: 'preview',
                });
              },
              onToolResult: (result) => {
                if (!result.sources?.length) return;
                const currentStore = useAppStore.getState();
                const message = currentStore.messages.find(
                  (item) => item.id === assistantMessageId,
                );
                const sources = [...(message?.sources ?? [])];
                for (const source of result.sources) {
                  if (!sources.some((item) => item.url === source.url)) sources.push(source);
                }
                currentStore.updateMessage(assistantMessageId, { sources });
                onProgress?.();
              },
              onError: (error) => {
                if (signal.aborted) return;
                streamingMessage.flush();
                streamingMessage.cancel();
                failed = true;
                useAppStore.getState().updateMessage(assistantMessageId, {
                  content: useAppStore.getState().messages.find((item) => item.id === assistantMessageId)?.content || `处理失败: ${error}`,
                  responseError: sanitizeDomainText(error).slice(0, 1000),
                  status: useAppStore.getState().agentTasks.find((item) => item.id === taskId)?.status === 'paused' ? 'interrupted' : 'error',
                  finishReason: 'error',
                });
              },
            },
          });
          signal.throwIfAborted();
          const pausedTask = outcome === 'paused' ? useAppStore.getState().agentTasks.find((item) => item.id === taskId) : undefined;
          if (pausedTask?.pausedReason === 'delivery_unconfirmed') {
            const reason = pausedTask.errorMessage || t('尚未确认任务交付');
            const content = deliveryDraft.trim() ? `${reason}\n\n${t('助手草稿')}\n\n${deliveryDraft}` : reason;
            streamingMessage.finish(content, 'interrupted');
          } else if (outcome === 'completed' && completedText !== undefined) {
            streamingMessage.finish(completedText, 'done');
          } else if (pausedTask?.pausedReason === 'model_output_truncated') {
            streamingMessage.flush();
            streamingMessage.cancel();
            const current = useAppStore.getState().messages.find((item) => item.id === assistantMessageId);
            useAppStore.getState().updateMessage(assistantMessageId, {
              content: current?.content || '模型回复达到输出上限，本轮工具提案未执行，可继续任务。',
              status: 'partial',
              finishReason: 'length',
            });
            onProgress?.();
          }
          return outcome;
        }

        await withLegacyDispatch(taskId, signal, async () => { await runStreamingPipeline(text, conversationId, {
          onTextDelta: streamingMessage.append,
          onReasoningDelta: streamingMessage.appendReasoning,
          onComplete: (fullText, results) => {
            streamingMessage.flush();
            streamingMessage.cancel();
            useAppStore.getState().updateMessage(assistantMessageId, {
              content: fullText,
              status: 'done',
              executionResults: results.length > 0 ? results : undefined,
            });
            onProgress?.();
          },
          onError: (error) => {
            if (signal.aborted) return;
            streamingMessage.flush();
            streamingMessage.cancel();
            failed = true;
            useAppStore.getState().updateMessage(assistantMessageId, {
              content: useAppStore.getState().messages.find((item) => item.id === assistantMessageId)?.content || `处理失败: ${error}`,
              responseError: sanitizeDomainText(error).slice(0, 1000),
              status: 'error',
              finishReason: 'error',
            });
          },
          onMediaIntent: (intent) => {
            void triggerMediaGeneration(assistantMessageId, intent);
          },
          signal,
        }, projectId); if (failed) throw new Error('旧对话执行未能返回完整结果'); });
        return failed ? 'failed' : 'completed';
      } finally {
        streamingMessage.flush();
        streamingMessage.cancel();
        unsubscribe();
        const currentStore = useAppStore.getState();
        const currentMessage = currentStore.messages.find((item) => item.id === assistantMessageId);
        const currentTask = currentStore.agentTasks.find((item) => item.id === taskId);
        if (currentMessage?.status === 'streaming' && (signal.aborted || currentTask?.status === 'paused')) {
          currentStore.updateMessage(assistantMessageId, {
            status: currentTask?.status === 'stopped' ? 'canceled' : 'interrupted',
            finishReason: signal.aborted ? 'canceled' : currentMessage.finishReason,
          });
        }
        useAppStore.getState().updateMessageTransient(assistantMessageId, { activity: undefined, activityStartedAt: undefined });
      }
    }

    if (isGeneralAssistantScope(projectId) || mode === 'plan' || task.toolAllowlist !== undefined || task.creationProfile) {
      useAppStore.getState().updateMessage(assistantMessageId, {
        content: isGeneralAssistantScope(projectId)
          ? '未选择可用的对话文本模型，本次请求尚未处理。请在输入框下方选择已配置的文本模型后重试。'
          : mode === 'plan'
          ? 'Plan 模式需要配置文本模型后才能生成分析与规划；未执行任何写操作。'
          : '该 Skill 声明了工具限制，需要配置文本模型后才能安全执行；未执行任何操作。',
        status: 'error',
        finishReason: 'error',
      });
      onProgress?.();
      return 'failed';
    }

    try {
      const result = await withLegacyDispatch(taskId, signal, async () => {
        const response = await runAssistantPipeline(text, conversationId, projectId);
        if (response.errorCode === 'ASSISTANT_MODEL_UNAVAILABLE') throw new LegacyPipelineNotStartedError(response.reply);
        return response;
      });
      if (result.errorCode) throw new Error(result.reply);
      useAppStore.getState().updateMessage(assistantMessageId, {
        content: result.reply,
        status: 'done',
        executionResults: result.commandResults.length > 0 ? result.commandResults : undefined,
      });
      onProgress?.();
      return 'completed';
    } catch (error) {
      useAppStore.getState().updateMessage(assistantMessageId, {
        content: `处理失败: ${error instanceof Error ? error.message : '未知错误'}`,
        status: 'error',
        finishReason: 'error',
      });
      return useAppStore.getState().agentTasks.find((item) => item.id === taskId)?.status === 'paused' ? 'paused' : 'failed';
    }
  }).then(() => undefined).catch((error) => {
    console.error('[AgentRuntime] failed to execute chat task:', error);
  });
}

function tryInterjectConversationMessage(
  conversationId: string,
  content: string,
): string | undefined {
  const taskId = getActiveConversationAgentTaskId(conversationId);
  const team = useAppStore.getState().agentTasks.find((item) => item.id === taskId && item.executionKind === 'team');
  if (team) {
    if (!content.trim() || content.length > MAX_INTERJECTION_CHARS) return undefined;
    useAppStore.getState().addMessage({ id: createMessageId(), conversationId, role: 'user', content,
      timestamp: Date.now(), status: 'done', agentTaskId: team.id });
    void appendTeamInstruction(team.id, content).catch((error: unknown) => {
      useAppStore.getState().showToast(sanitizeDomainText(error instanceof Error ? error.message : '追加要求未能应用').slice(0, 300), 'error');
    });
    return team.id;
  }
  if (!taskId || !enqueueAgentInterjection(taskId, content)) return undefined;
  useAppStore.getState().addMessage({
    id: createMessageId(),
    conversationId,
    role: 'user',
    content,
    timestamp: Date.now(),
    status: 'done',
    agentTaskId: taskId,
  });
  return taskId;
}

export async function triggerMediaGeneration(
  messageId: string,
  intent: MediaGenerationIntent,
): Promise<void> {
  const store = useAppStore.getState();
  const projectId = store.currentProjectId;
  const originMessage = store.messages.find((message) => message.id === messageId);
  if (!originMessage || originMessage.role !== 'assistant') return;
  if (originMessage.mediaResult || originMessage.archiveMedia) {
    store.showToast('此消息已有媒体产物，请从新消息发起生成', 'info'); return;
  }
  if (projectId && store.projectExecutionContext?.modelGeneration !== 1) {
    try {
      if (hasPendingMessageTask(getPendingTasksForProject(projectId), messageId)) {
        store.showToast('原消息有待取回或待核对的任务，请勿重新提交', 'info');
        return;
      }
    } catch {
      store.showToast('无法核对原消息的任务记录，已停止提交，请先检查本地存储', 'error');
      return;
    }
  }
  const taskContext = projectId ? {
    projectId, conversationId: originMessage.conversationId, messageId, deliveryMode: intent.deliveryMode,
  } : undefined;
  const release = taskContext ? reserveMediaMessage(taskContext) : claimMediaSubmission(projectId, [], messageId);
  if (!release) return;
  try { await generateForMessage(originMessage, intent, projectId, taskContext); }
  finally { release(); }
}

async function generateForMessage(
  originMessage: ChatMessage, intent: MediaGenerationIntent, projectId: string | null,
  taskContext?: import('../../types/runninghub').RunningHubTaskContext,
) {
  const store = useAppStore.getState();
  const messageId = originMessage.id;
  const apiWorkflow = store.workflows.find((workflow) => workflow.adapterType === 'workflow-api' && `workflow-api/${workflow.id}` === intent.modelRef);
  const isCurrentApiMessage = (allowDelivered = false) => useAppStore.getState().currentProjectId === projectId
    && useAppStore.getState().messages.some((message) => message.id === messageId && message.conversationId === originMessage.conversationId
      && message.archiveMedia === originMessage.archiveMedia && (allowDelivered
        || message.mediaResult === originMessage.mediaResult && message.canvasNodeId === targetNodeId));
  const needsCanvas = intent.deliveryMode === 'canvas' || intent.deliveryMode === 'both';
  let targetNodeId: string | undefined;
  let placeholderLifecycle: MediaPlaceholderLifecycle | null = null;

  if (needsCanvas) {
    targetNodeId = store.createMediaPlaceholder(intent);
    if (apiWorkflow) store.updateNodeDataTransient(targetNodeId, { ...workflowExecution(apiWorkflow), workflowInputs: intent.workflowInputs });
    placeholderLifecycle = registerMediaPlaceholderLifecycle(targetNodeId);
  }
  const mediaLabel = intent.kind === 'image'
    ? '图片'
    : intent.kind === 'video'
      ? '视频'
      : '音频';
  store.updateMessage(messageId, {
    mediaStatus: 'queued',
    mediaError: undefined,
    canvasStatus: needsCanvas ? 'pending' : 'none',
    canvasNodeId: targetNodeId,
    canvasError: undefined,
  });
  try {
    store.updateMessage(messageId, { mediaStatus: 'generating' });
    const result = await runMediaGeneration(intent, projectId, undefined, targetNodeId, taskContext);
    if (!isCurrentApiMessage()) {
      if (placeholderLifecycle) completeCanvasDerivation(placeholderLifecycle.guard);
      return;
    }
    if (isMediaDeliveryGroup(result)) {
      try {
        const delivered = await deliverMediaMessageGroup(messageId, result, { targetNodeId,
          guard: placeholderLifecycle?.guard, isCurrent: () => isCurrentApiMessage(true),
          allowCanvas: !targetNodeId || Boolean(placeholderLifecycle) });
        if (targetNodeId && delivered.canvasReady) useAppStore.getState().incrementRevision();
        if (!delivered.complete) store.showToast('候选图片已生成，部分保存或回填尚未完成，可继续取回原结果', 'info');
      } finally {
        if (placeholderLifecycle) completeCanvasDerivation(placeholderLifecycle.guard);
      }
      return;
    }
    const nodeCreated = placeholderLifecycle
      ? settleMediaPlaceholderLifecycle(placeholderLifecycle, result)
      : targetNodeId ? useAppStore.getState().settleMediaPlaceholder(targetNodeId, result) : false;
    store.updateMessage(messageId, {
      mediaResult: result,
      mediaStatus: 'succeeded',
      mediaError: undefined,
      canvasStatus: targetNodeId ? (nodeCreated ? 'created' : 'failed') : 'none',
      canvasNodeId: targetNodeId,
      canvasError: targetNodeId && !nodeCreated ? MEDIA_PLACEHOLDER_STALE_ERROR : undefined,
    }, result.taskReceipt && result.persistence !== 'failed' && (!targetNodeId || nodeCreated) ? { persistence: 'manual' } : undefined);
    await completeMediaMessageDelivery(messageId, result, !targetNodeId || nodeCreated);
    // 生成成功不代表已可靠保存，落盘失败必须让用户知道并能重试
    if (result.persistence === 'failed') {
      store.showToast(
        `${mediaLabel}已生成，但未保存到项目：${result.persistError || MEDIA_PERSIST_FAILED_MESSAGE}`,
        'error',
      );
    }
  } catch (error) {
    if (!isCurrentApiMessage()) {
      if (placeholderLifecycle) completeCanvasDerivation(placeholderLifecycle.guard);
      return;
    }
    const { captureLegacyCanvasContext } = await import('../projectExecutionContext');
    const nativeContext = captureLegacyCanvasContext(useAppStore.getState());
    if (nativeContext?.modelGeneration === 1 && nativeContext.canvasId === projectId && originMessage) {
      const { listNativeMediaTasks } = await import('../indexedDb/nativeMediaTaskRepository');
      const pending = (await listNativeMediaTasks(nativeContext.projectId, { canvasId: nativeContext.canvasId,
        origin: { messageId, conversationId: originMessage.conversationId } })).find((row) => row.canvasId === nativeContext.canvasId
        && row.origin?.messageId === messageId && row.origin.conversationId === originMessage.conversationId
        && (['prepared', 'submitted', 'outcome-unknown'].includes(row.status)
          || error instanceof Error && error.name === 'NativeMediaTaskDelivered' && row.status === 'delivered'));
      if (pending) {
        if (placeholderLifecycle) completeCanvasDerivation(placeholderLifecycle.guard);
        if (pending.status === 'delivered') {
          const { projectNativeMediaMessages } = await import('../ai/nativeMedia/nativeMediaMessages');
          await projectNativeMediaMessages(originMessage?.conversationId); return;
        }
        if (isCurrentApiMessage()) useAppStore.getState().updateMessage(messageId, {
          mediaStatus: pending.status === 'submitted' ? 'paused' : 'submit_unknown',
          mediaError: `原任务已保留（${pending.operationId}），请续查原回执，不要重新生成。`,
          canvasStatus: targetNodeId ? 'pending' : 'none', canvasNodeId: targetNodeId,
        });
        return;
      }
    }
    const recoverable = isMediaTaskPausedError(error);
    const submissionUnknown = recoverable && 'reason' in error && error.reason === 'submit_unknown';
    const message = error instanceof Error ? error.message : '未知错误';
    if (placeholderLifecycle && recoverable) completeCanvasDerivation(placeholderLifecycle.guard);
    else if (placeholderLifecycle) failMediaPlaceholderLifecycle(placeholderLifecycle, message);
    else if (targetNodeId) useAppStore.getState().failMediaPlaceholder(targetNodeId, message);
    store.updateMessage(messageId, {
      mediaStatus: submissionUnknown ? 'submit_unknown' : recoverable ? 'paused' : 'failed',
      mediaError: message,
      canvasStatus: targetNodeId ? 'failed' : 'none',
      canvasNodeId: targetNodeId,
      canvasError: targetNodeId ? message : undefined,
    });
    store.showToast(recoverable ? `${mediaLabel}任务已保留，可继续查询原任务` : `${mediaLabel}生成失败: ${message}`, recoverable ? 'info' : 'error');
  }
}
