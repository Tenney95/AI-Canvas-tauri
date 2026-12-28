/**
 * agentRoundExecutor — 执行 Agent 模型轮次、工具调用与结果回传。
 */
import { RESPONSES_OUTPUT } from '../ai/responsesApiProtocol';
import { ChatRequestBudgetError } from '../ai/chatApiProtocol';
import { estimateTokens } from './tokenEstimate';
/**
 * 执行 Agent 的单个模型轮次，串联上下文、流式响应、工具提案与执行结果。
 * 任务预算、审批等待和步骤快照在此轮次边界内统一更新。
 */
import { isMcpGlobalToolContext } from '../mcp/mcpSettingsScope';
import { isGeneralAssistantScope, isGeneralAssistantToolContext } from './assistantScope';
import { useAppStore, type AppState } from '../../store/useAppStore';
import { seriesOwnerId } from '../../store/store.utils';
import { configValuesEqual } from '../configPatch';
import { isWorkbenchAgentTaskInScope, isWorkbenchTeamTaskInScope } from '../episodeWorkspaceScope';
import { getPreparedProviderCatalogApproval, MAX_PROVIDER_MODEL_SELECTION, validateProviderModelSelection } from './providerModelCatalogService';
import {
  streamAssistantReply,
  resolveAssistantModel,
  type AssistantModelMessage,
} from '../ai/assistantStream';
import type {
  AgentMode,
  AgentApprovalInputRequest,
  ProviderModelChoice,
  AgentApprovalResolution,
  AgentStep,
  AgentTask,
  AgentTaskBudget,
  AgentTaskStatus,
  AgentToolDisplaySnapshot,
  AgentToolDisplayValue,
  AgentDispatchRecord,
} from '../../types/agent';
import { AGENT_TERMINAL_STATUSES } from '../../types/agent';
import type {
  AssistantStreamEvent,
  FinishReason,
  ProposedToolCall,
  ToolResultSummary,
} from '../../types/chat';
import type { McpContent } from '../../types/mcp';
import {
  buildAssistantFunctionTools,
  getAgentTool,
  prepareAgentToolCall,
  type AgentToolContext,
  type AgentToolEffect,
  type AgentToolExecutionResult,
  type PreparedAgentToolCall,
} from './toolRegistry';
import { evaluateAgentToolPolicy, type AgentPolicyDecision } from './policyEngine';
import { usesProjectVideoDefaults } from './mediaVideoDefaults';
import {
  estimateModelMessagesTokens,
  resolveAssistantContextSpec,
} from './contextManager';
import {
  AGENT_LIFETIME_BUDGET_PAUSE_REASON,
  evaluateAgentLifetimeUsage,
  isAgentTaskBudgetLimited,
} from './agentBudgetService';
import { drainAgentInterjections, type AgentInterjection } from './agentInterjection';
import { buildAssistantToolGuidance } from './agentPromptGuidance';
import { addAgentTaskMetrics, appendAgentEvent } from './agentJournal';
import {
  findSucceededDuplicateWrite,
  fingerprintToolInput,
  isAgentNativeNodeId,
  unmaterializedToolDispatches,
} from './agentCheckpointService';
import { emitAgentLifecycleEvent } from './agentLifecycle';
import { createSkillReadBudget } from './skillReadService';
import { AgentDurabilityError, beginAgentDispatch, digestAgentDispatchInput, recordAgentNativeNodeOperation, settleAgentDispatch } from './agentDurabilityService';
import { AGENT_RESULT_PAGE_CHARS, AGENT_RESULT_PREVIEW_CHARS, assertProjectSettingsDelivery, captureAgentResult, captureProjectSettingsOrigin } from './agentResultService';
import { assertAgentProjectContext, captureAgentProjectScope, isAssistantNativeCanvasContext } from './agentProjectContext';
import { isProjectExpectedContextCurrent, ProjectExecutionContextError } from '../projectExecutionContext';
import { digestEpisodeDeliveryItem, getEpisodeDeliveryState, isEpisodeDeliveryTopic, matchesEpisodeRepairInput, reviewAgentCompletion } from './agentCompletionReview';
import { matchesCanvasNodeSnapshot } from './canvasNodeVersion';

// 每次 runAgentLoop 都创建自己的 messages 数组；恢复候选跨只读轮次保留，
// 不包含当前执行段新完成的步骤，也不写入 Store/IndexedDB。数组释放后自动回收。
const checkpointReplayCandidates = new WeakMap<AssistantModelMessage[], Set<string>>();
const toolGuidanceMessages = new WeakMap<AssistantModelMessage[], AssistantModelMessage>();

export interface AgentRoundCallbacks {
  onTextDelta?: (delta: string) => void;
  onTextReset?: () => void;
  onDeliveryDraft?: (draft: string) => void;
  onReasoningDelta?: (delta: string) => void;
  onComplete?: (fullText: string) => void;
  onToolResult?: (result: ToolResultSummary) => void;
  onApprovalRequired?: (step: AgentStep) => void;
  onError?: (error: string) => void;
}

/** 只在当前执行段使用。重启后不能凭上次模型的分集清单重新写入。 */
export interface AgentDeliveryRun {
  userUpdates: string[];
  pendingUpdates?: AgentInterjection[];
  splitCallIds: Set<string>;
  splitDenied?: boolean;
  repairing?: boolean;
  repairReads?: Set<string>;
  baselineStepCount?: number;
  repairGuidance?: AssistantModelMessage;
  mixedDraft?: string;
}

export interface AgentRoundOptions {
  taskId: string;
  deliveryRun?: AgentDeliveryRun;
  /** 执行段入口冻结的legacy scope，不能在上下文读取/轮次之间重新捕获。 */
  projectScope?: AgentTask['projectScope'];
  /** 当前执行段指定的文本模型，不持久化到任务。 */
  modelId?: string;
  signal: AbortSignal;
  messages: AssistantModelMessage[];
  fullText: string;
  totalToolResultChars: number;
  callbacks?: AgentRoundCallbacks;
  transitionTask: (
    taskId: string,
    nextStatus: AgentTaskStatus,
    partial?: Partial<AgentTask>,
  ) => AgentTask;
  waitForApproval: (
    approvalId: string,
    signal: AbortSignal,
  ) => Promise<AgentApprovalResolution>;
}

export interface AgentRoundResult {
  outcome: 'continue' | 'completed' | 'paused';
  fullText: string;
  totalToolResultChars: number;
}

interface CanvasWriteBaseline {
  revision: number;
  historyIndex: number;
  nodes: AppState['nodes'];
}

function matchesCanvasWriteBaseline(baseline: CanvasWriteBaseline, state: AppState): boolean {
  return baseline.revision === state.getCurrentRevision() && baseline.historyIndex === state.historyIndex
    && (baseline.nodes === state.nodes || (baseline.nodes.length === state.nodes.length
      && baseline.nodes.every((node, index) => matchesCanvasNodeSnapshot(node, state.nodes[index]))));
}

export interface ExecutedToolCall {
  summary: ToolResultSummary;
  /** 工具已明确返回时的真实effect结论，与交付是否成功分开。 */
  effectOutcome?: 'success' | 'error';
  modelContent: string;
  mcpContent?: McpContent[];
  /** 瞬时结果交付失败，不改变工具已执行的真实状态或持久化审计。 */
  mcpResultError?: boolean;
  /** 仅供串行编排使用；固定在工具返回时，不吸收后续回调造成的画布变化。 */
  canvasAfter?: CanvasWriteBaseline;
  episodeCompletion?: { stepId: string; canvas: NonNullable<AgentToolExecutionResult['episodeDeliveryCanvas']>;
    receipt: NonNullable<AgentToolExecutionResult['episodeDelivery']> };
}

const MCP_TEXT_RESULT_MAX_BYTES = 512 * 1024;

function preserveMcpToolContent(
  result: AgentToolExecutionResult,
  context: AgentToolContext,
  effect: AgentToolEffect,
): Pick<ExecutedToolCall, 'mcpContent' | 'mcpResultError'> {
  if (context.conversationId !== `mcp-control-${context.projectId}` || result.mcpContent?.length) {
    return { mcpContent: result.mcpContent };
  }
  const content: McpContent[] = [{ type: 'text', text: result.modelContent }];
  if (result.truncated) {
    content.push({ type: 'text', text: JSON.stringify({
      truncated: true,
      message: '工具自身仅返回部分结果，请使用其筛选、分页或续读参数继续读取。',
    }) });
  }
  if (new TextEncoder().encode(JSON.stringify(content)).byteLength <= MCP_TEXT_RESULT_MAX_BYTES) {
    return { mcpContent: content };
  }
  const writeSucceeded = result.status === 'success' && effect !== 'read';
  return {
    mcpResultError: effect === 'read',
    mcpContent: [{ type: 'text', text: JSON.stringify({
      code: 'MCP_RESULT_TOO_LARGE',
      operationStatus: result.status,
      effect,
      resultOmitted: true,
      truncated: true,
      retryable: false,
      message: writeSucceeded
        ? '操作已执行成功，但结果超过 512 KiB 交付预算，详情已省略。请用只读查询核实，不要重复提交写入。'
        : '工具已执行，但结果超过 512 KiB 交付预算，详情已省略。请缩小筛选范围或使用分页、续读参数读取。',
    }) }],
  };
}

function isAgentExecutionInactive(taskId: string, signal: AbortSignal): boolean {
  const task = useAppStore.getState().agentTasks.find((item) => item.id === taskId);
  return signal.aborted || !task || task.status === 'paused' || AGENT_TERMINAL_STATUSES.has(task.status);
}

export function assertAgentTaskActive(taskId: string, signal: AbortSignal): void {
  // 区分真实取消与任务缺失，便于识别开发热更新时的状态引用不同步。
  if (signal.aborted) throw new DOMException('Agent 任务已取消（执行信号已中止）', 'AbortError');
  const task = useAppStore.getState().agentTasks.find((item) => item.id === taskId);
  if (!task) throw new DOMException('Agent 任务记录不存在，无法继续执行', 'AbortError');
  if (task.status === 'paused' || AGENT_TERMINAL_STATUSES.has(task.status)) {
    throw new DOMException(`Agent 任务不再运行（状态：${task.status}）`, 'AbortError');
  }
}

/** policyMode 只由受信的本地调用入口传入，不能来自工具参数。 */
export function resolveAgentExecutionMode(task: AgentTask, policyMode?: AgentMode): AgentMode {
  return policyMode ?? useAppStore.getState().conversations.find(
    (conversation) => conversation.id === task.conversationId,
  )?.agentMode ?? task.mode;
}

export function getTask(taskId: string): AgentTask {
  const task = useAppStore.getState().agentTasks.find((item) => item.id === taskId);
  if (!task) throw new Error(`未找到 Agent 任务: ${taskId}`);
  return task;
}

export function updateTaskSnapshot(
  taskId: string,
  updater: (task: AgentTask) => AgentTask,
): AgentTask {
  const next = updater(getTask(taskId));
  useAppStore.getState().upsertAgentTask({ ...next, id: taskId, updatedAt: Date.now() });
  return next;
}

export function appendStep(taskId: string, step: AgentStep): AgentStep {
  updateTaskSnapshot(taskId, (task) => ({
    ...task,
    steps: [...task.steps, step],
    currentStepId: step.id,
  }));
  return step;
}

export function updateStep(
  taskId: string,
  stepId: string,
  partial: Partial<AgentStep>,
): AgentStep | undefined {
  let changed: AgentStep | undefined;
  updateTaskSnapshot(taskId, (task) => ({
    ...task,
    steps: task.steps.map((step) => {
      if (step.id !== stepId) return step;
      changed = { ...step, ...partial, id: step.id, updatedAt: Date.now() };
      return changed;
    }),
  }));
  return changed;
}

export function createStepId(taskId: string, index: number): string {
  return `${taskId}-step-${index}-${Math.random().toString(36).slice(2, 6)}`;
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    }, { once: true });
  });
}

/**
 * 持久化摘要脱敏：移除密钥、凭据和本地绝对路径，并截断长度。
 * 导出供安全断言复用，保证密钥/路径不会进入任务摘要或日志。
 */
export function sanitizePersistentSummary(value: string): string {
  return value
    .replace(/\b(?:sk|key|token)-[A-Za-z0-9_-]{12,}\b/gi, '[已脱敏密钥]')
    .replace(/\b(?:api[_-]?key|authorization|token)\s*[:=]\s*\S+/gi, '[已脱敏凭据]')
    .replace(/[A-Za-z]:\\(?:[^\\\r\n]+\\)*[^\\\r\n]*/g, '[本地路径]')
    .replace(/\/(?:Users|home)\/[^\s"'`]+/g, '[本地路径]')
    .slice(0, 1_000);
}

function sanitizeDisplayValue(value: AgentToolDisplayValue): AgentToolDisplayValue {
  return typeof value === 'string' ? sanitizePersistentSummary(value) : value;
}

/** 对工具提供的展示快照做统一脱敏和数量收敛。 */
export function sanitizeToolDisplay(
  display: AgentToolDisplaySnapshot | undefined,
): AgentToolDisplaySnapshot | undefined {
  if (!display) return undefined;
  const sanitized: AgentToolDisplaySnapshot = {
    fields: display.fields?.slice(0, 24).map((field) => ({
      label: sanitizePersistentSummary(field.label).slice(0, 80),
      value: sanitizeDisplayValue(field.value),
      source: field.source,
    })),
    references: display.references?.slice(0, 20).map((reference) => ({
      kind: reference.kind,
      id: sanitizePersistentSummary(reference.id).slice(0, 160),
      label: sanitizePersistentSummary(reference.label).slice(0, 160),
      mediaKind: reference.mediaKind,
    })),
    entities: display.entities?.slice(0, 20).map((entity) => ({
      id: entity.id ? sanitizePersistentSummary(entity.id).slice(0, 160) : undefined,
      title: sanitizePersistentSummary(entity.title).slice(0, 160),
      subtitle: entity.subtitle
        ? sanitizePersistentSummary(entity.subtitle).slice(0, 240)
        : undefined,
      preview: entity.preview
        ? sanitizePersistentSummary(entity.preview).slice(0, 1_000)
        : undefined,
      fields: entity.fields?.slice(0, 16).map((field) => ({
        label: sanitizePersistentSummary(field.label).slice(0, 80),
        value: sanitizeDisplayValue(field.value),
        source: field.source,
      })),
    })),
    changes: display.changes?.slice(0, 80).map((change) => ({
      targetId: sanitizePersistentSummary(change.targetId).slice(0, 160),
      targetLabel: change.targetLabel
        ? sanitizePersistentSummary(change.targetLabel).slice(0, 160)
        : undefined,
      field: sanitizePersistentSummary(change.field).slice(0, 80),
      before: change.before === undefined ? undefined : sanitizeDisplayValue(change.before),
      after: change.after === undefined ? undefined : sanitizeDisplayValue(change.after),
    })),
    note: display.note ? sanitizePersistentSummary(display.note) : undefined,
  };
  if (!sanitized.fields?.length) delete sanitized.fields;
  if (!sanitized.references?.length) delete sanitized.references;
  if (!sanitized.entities?.length) delete sanitized.entities;
  if (!sanitized.changes?.length) delete sanitized.changes;
  if (!sanitized.note) delete sanitized.note;
  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

export function buildToolInputDisplay(
  prepared: PreparedAgentToolCall,
  context: Omit<AgentToolContext, 'signal'>,
): AgentToolDisplaySnapshot | undefined {
  if (!prepared.definition.buildInputDisplay) return undefined;
  try {
    return sanitizeToolDisplay(prepared.definition.buildInputDisplay(
      prepared.input,
      context,
    ));
  } catch (error) {
    console.warn('[AgentToolDisplay] 参数详情构建失败:', error);
    return undefined;
  }
}

function toolResultDisplay(result: AgentToolExecutionResult, call: NonNullable<AgentStep['toolCall']>) {
  const receiptDisplay = call.nativeNodeOperations?.length ? call.resultDisplay : undefined;
  if (!receiptDisplay) return sanitizeToolDisplay(result.display);
  if (!result.display) return receiptDisplay;
  return sanitizeToolDisplay({ ...result.display, entities: [...(receiptDisplay.entities ?? []), ...(result.display.entities ?? [])] });
}

/**
 * 一个工具调用允许的自动重试次数。
 * 只有只读工具在瞬时错误时重试；付费媒体、画布写入、文件写入和永久删除永不自动重试。
 */
export function maxAutoRetriesForEffect(
  effect: AgentToolEffect,
  budget: AgentTaskBudget,
): number {
  return effect === 'read' ? budget.maxReadRetries : 0;
}

function rejectPreparedToolCall(
  taskId: string,
  call: ProposedToolCall,
  prepared: PreparedAgentToolCall,
  step: AgentStep,
  errorCode: string,
  reason: string,
  startedAt = Date.now(),
  retryCount = 0,
): ExecutedToolCall {
  const message = sanitizePersistentSummary(reason);
  const currentStep = getTask(taskId).steps.find((item) => item.id === step.id) ?? step;
  updateStep(taskId, step.id, {
    status: 'failed',
    errorCode,
    errorMessage: message,
    toolCall: {
      ...currentStep.toolCall!,
      finishedAt: Date.now(),
      retryCount,
      errorCode,
      resultSummary: message,
    },
  });
  appendAgentEvent(taskId, 'tool_end', {
    toolId: call.toolId,
    callId: call.callId,
    effect: prepared.definition.effect,
    status: 'failed',
    errorCode,
    durationMs: Date.now() - startedAt,
    retryCount,
  });
  emitAgentLifecycleEvent({
    type: 'tool.execution',
    taskId,
    toolId: call.toolId,
    phase: 'end',
    status: 'failed',
    durationMs: Date.now() - startedAt,
    errorCode,
  });
  return {
    summary: { callId: call.callId, toolId: call.toolId, status: 'denied', summary: message, truncated: false },
    modelContent: message,
  };
}

export async function executePreparedToolCall(
  taskId: string,
  call: ProposedToolCall,
  prepared: PreparedAgentToolCall,
  context: AgentToolContext,
  step: AgentStep,
  policyMode?: AgentMode,
  checkpointReplayStepIds?: ReadonlySet<string>,
  recheckDelivery?: () => void,
  writeBaseline?: CanvasWriteBaseline,
): Promise<ExecutedToolCall> {
  assertAgentTaskActive(taskId, context.signal);
  const startedAt = Date.now();
  const maxRetries = maxAutoRetriesForEffect(
    prepared.definition.effect,
    getTask(taskId).budget,
  );
  let retryCount = 0;
  let checkpointBefore: { historyIndex: number; revision: number } | undefined;

  while (true) {
    let dispatch: AgentDispatchRecord | undefined;
    let returnedResult: AgentToolExecutionResult | undefined;
    // 审批等待、前序读取和重试退避期间，停止/降级/撤权都必须即时生效。
    assertAgentTaskActive(taskId, context.signal);
    const currentTask = getTask(taskId);
    const executionContext: AgentToolContext = { ...context, mode: resolveAgentExecutionMode(currentTask, policyMode) };
    delete executionContext.recordNativeNodeOperation;
    try { assertAgentProjectContext(useAppStore.getState(), executionContext); }
    catch {
      return rejectPreparedToolCall(taskId, call, prepared, step, 'CONTEXT_REFRESH_REQUIRED',
        '项目/分集/画布身份或代际已变化，未执行旧工具请求', startedAt, retryCount);
    }
    const policy = evaluateAgentToolPolicy(prepared.definition, prepared.input, executionContext);
    const currentStep = currentTask.steps.find((item) => item.id === step.id);
    const globalScopeActive = (isMcpGlobalToolContext(executionContext, prepared.definition.id)
      && isMcpGlobalToolContext(currentTask, prepared.definition.id))
      || (isGeneralAssistantToolContext(executionContext, prepared.definition.id)
        && isGeneralAssistantToolContext(currentTask, prepared.definition.id)
        && currentTask.conversationId === context.conversationId);
    const workbenchScopeActive = prepared.definition.effect === 'file_write'
      && currentTask.projectId === context.projectId && currentTask.conversationId === context.conversationId
      && isWorkbenchTeamTaskInScope(useAppStore.getState(), currentTask, prepared.definition.id);
    const workbenchAgentScopeActive = prepared.definition.effect === 'read'
      && currentTask.projectId === context.projectId && currentTask.conversationId === context.conversationId
      && isWorkbenchAgentTaskInScope(useAppStore.getState(), currentTask, prepared.definition.id);
    const reverifyReason = currentTask.workbenchTarget && !workbenchAgentScopeActive
      ? '工作台目标、会话或只读工具范围已失效，已取消该工具执行'
      : !globalScopeActive && !workbenchScopeActive && !workbenchAgentScopeActive
      && useAppStore.getState().currentProjectId !== context.projectId
      ? '目标项目已切换，已取消该工具执行'
      : policy.outcome === 'deny'
        ? policy.reason
        : policy.outcome === 'require_approval' && currentStep?.approval?.status !== 'approved'
          ? '当前模式要求用户确认，请重新提出该操作'
          : undefined;
    if (reverifyReason) {
      return rejectPreparedToolCall(taskId, call, prepared, step, 'AGENT_TOOL_REVERIFY_FAILED', reverifyReason, startedAt, retryCount);
    }
    // 复用也必须等到实际执行边界才判断，不能在同轮前序写入尚未执行时提前认定成功。
    if (retryCount === 0 && prepared.definition.effect !== 'read') {
      const inputFingerprint = fingerprintToolInput(call.toolId, prepared.input);
      updateStep(taskId, step.id, {
        toolCall: { ...(currentStep?.toolCall ?? step.toolCall!), inputFingerprint },
      });
      const state = useAppStore.getState();
      const duplicate = findSucceededDuplicateWrite(getTask(taskId), call.toolId, inputFingerprint, {
        callId: call.callId,
        excludeStepId: step.id,
        projectId: state.currentProjectId,
        historyIndex: state.historyIndex,
        revision: state.getCurrentRevision(),
        checkpointReplayStepIds,
      });
      if (duplicate) {
        const summary = `已复用先前成功结果：${sanitizePersistentSummary(
          duplicate.outputSummary || duplicate.toolCall?.resultSummary || '该请求已成功执行',
        )}`;
        updateStep(taskId, step.id, {
          status: 'succeeded',
          outputSummary: summary,
          toolCall: {
            ...(currentStep?.toolCall ?? step.toolCall!),
            inputFingerprint,
            finishedAt: Date.now(),
            resultSummary: summary,
            resultDisplay: sanitizeToolDisplay(duplicate.toolCall?.resultDisplay),
          },
        });
        return {
          summary: { callId: call.callId, toolId: call.toolId, status: 'success', summary, truncated: false },
          modelContent: summary,
        };
      }
    }
    if (retryCount === 0) {
      checkpointBefore = prepared.definition.effect === 'canvas_write' && !globalScopeActive
        ? { historyIndex: useAppStore.getState().historyIndex, revision: useAppStore.getState().getCurrentRevision() }
        : undefined;
      appendAgentEvent(taskId, 'tool_start', { toolId: call.toolId, callId: call.callId, effect: prepared.definition.effect });
      emitAgentLifecycleEvent({ type: 'tool.execution', taskId, toolId: call.toolId, phase: 'start' });
    }
    try {
      assertAgentTaskActive(taskId, context.signal);
      const inputDigest = await digestAgentDispatchInput(call.toolId, prepared.input);
      const revalidate = (checkRevision = true) => {
        assertAgentTaskActive(taskId, context.signal);
        assertAgentProjectContext(useAppStore.getState(), executionContext, { checkRevision });
        recheckDelivery?.();
        const live = getTask(taskId);
        if (getAgentTool(call.toolId) !== prepared.definition
          || (live.toolAllowlist !== undefined && !live.toolAllowlist.includes(call.toolId))) {
          throw new Error('保存执行记录期间工具已变更或被撤权，未执行工具');
        }
        executionContext.mode = resolveAgentExecutionMode(live, policyMode);
        const freshPolicy = evaluateAgentToolPolicy(prepared.definition, prepared.input, executionContext);
        const liveStep = live.steps.find((item) => item.id === step.id);
        if (freshPolicy.outcome === 'deny'
          || (freshPolicy.outcome === 'require_approval' && liveStep?.approval?.status !== 'approved')) {
          throw new Error('保存执行记录期间权限已变化，未执行工具');
        }
        const liveWorkbenchAgentScope = prepared.definition.effect === 'read'
          && live.projectId === context.projectId && live.conversationId === context.conversationId
          && isWorkbenchAgentTaskInScope(useAppStore.getState(), live, call.toolId);
        if (live.workbenchTarget && !liveWorkbenchAgentScope) {
          throw new Error('保存执行记录期间工作台目标或只读工具范围已失效，未执行工具');
        }
        if (!globalScopeActive && !workbenchScopeActive && !liveWorkbenchAgentScope
          && useAppStore.getState().currentProjectId !== context.projectId) {
          throw new Error('保存执行记录期间项目已切换，未执行工具');
        }
        if (prepared.definition.effect === 'canvas_write' && context.baseRevision !== undefined
          && useAppStore.getState().getCurrentRevision() !== context.baseRevision) {
          throw new Error('保存执行记录期间画布已变化，未执行工具');
        }
        if (checkRevision && writeBaseline && !matchesCanvasWriteBaseline(writeBaseline, useAppStore.getState())) {
          throw new Error('保存执行记录期间画布已变化，未执行工具');
        }
      };
      dispatch = await beginAgentDispatch({
        taskId, kind: 'tool', toolId: call.toolId, stepId: step.id,
        effect: prepared.definition.effect, inputDigest, signal: context.signal, revalidate,
      });
      if (call.toolId === 'canvas_run_nodes' && prepared.definition.effect === 'media_generation'
        && isAssistantNativeCanvasContext(executionContext) && !currentTask.mcpOperation
        && !currentTask.workbenchTarget && !isAgentTaskBudgetLimited(currentTask)) {
        const dispatchId = dispatch.id;
        executionContext.recordNativeNodeOperation = async (nodeId, operationId) => {
          // 拆批本身会修改画布版本。节点输入和租约由原生准备流程单独复核。
          revalidate(false);
          await recordAgentNativeNodeOperation({ taskId, stepId: step.id, callId: call.callId, dispatchId,
            nodeId, operationId, signal: context.signal });
          revalidate(false);
        };
      }
      const settingsOrigin = call.toolId === 'project_update_settings' && prepared.definition.effect === 'config_write'
        && executionContext.mcpSessionId ? captureProjectSettingsOrigin() : undefined;
      const result = await prepared.definition.execute(executionContext, prepared.input);
      // 普通节点编辑可能既不增加 revision 也不增加撤销位置，须保留工具刚返回的节点快照。
      const stateAfterExecution = useAppStore.getState();
      const canvasAfter = result.status === 'success' && stateAfterExecution.currentProjectId === context.projectId
        && (prepared.definition.effect === 'canvas_write' || prepared.definition.effect === 'media_generation')
        ? { revision: stateAfterExecution.getCurrentRevision(), historyIndex: stateAfterExecution.historyIndex, nodes: stateAfterExecution.nodes }
        : undefined;
      if (executionContext.recordNativeNodeOperation) {
        const live = getTask(taskId);
        if (live.pausedReason === 'durability_failed' && live.status === 'paused') throw new AgentDurabilityError();
        if (result.status === 'error' && result.errorCode === 'CANVAS_NODE_RESULT_UNCONFIRMED') {
          // 一批节点可能只提交了前几项；用原生回执核实后再允许任务继续。
          throw Object.assign(new Error(result.summary), { code: result.errorCode });
        }
      }
      // 只读结果没有外部副作用；取消后不能写入完成步骤或交付迟到正文。
      if (prepared.definition.effect === 'read') assertAgentTaskActive(taskId, context.signal);
      returnedResult = result;
      const status = result.status === 'success' ? 'succeeded' : 'failed';
      const persistentSummary = sanitizePersistentSummary(result.summary);
      const currentToolCall = getTask(taskId).steps.find((item) => item.id === step.id)?.toolCall
        ?? step.toolCall!;
      const episodeDelivery = call.toolId === 'series_split_episodes' && result.episodeDelivery
        ? { episodeDelivery: result.episodeDelivery } : {};
      // 最小成功步骤与真实执行结论同一快照落盘；大结果保存、切集或交付失败不能留下可重投窗口。
      await settleAgentDispatch(taskId, dispatch, status, { toolStep: {
        id: step.id, status, outputSummary: persistentSummary, errorCode: result.errorCode,
        toolCall: { ...currentToolCall, ...episodeDelivery, callId: call.callId, toolId: call.toolId, effect: prepared.definition.effect,
          retryCount, finishedAt: Date.now(), resultSummary: persistentSummary, errorCode: result.errorCode },
      } });
      if (prepared.definition.effect === 'read') assertAgentTaskActive(taskId, context.signal);
      // 导航/结构工具有意改变上下文；其后下一次工具仍按原意图复核，不自动改绑。
      const changesContext = /^(?:project_(?:create|open|switch|delete|rename)|episode_(?:move|delete)|series_split_episodes)$/.test(call.toolId);
      const projectSettingsDelivery = settingsOrigin && result.status === 'success' && result.projectSettingsDeliveryCanvas
        ? { ...settingsOrigin, saved: result.projectSettingsDeliveryCanvas } : undefined;
      const assertDeliveryContext = () => {
        if (projectSettingsDelivery) {
          assertAgentTaskActive(taskId, context.signal);
          assertProjectSettingsDelivery(executionContext, projectSettingsDelivery);
        } else {
          assertAgentProjectContext(useAppStore.getState(), executionContext, { checkRevision: false });
        }
      };
      if (!changesContext) assertDeliveryContext();
      const taskAfterExecution = getTask(taskId);
      if (taskAfterExecution.workbenchTarget
        && !isWorkbenchAgentTaskInScope(useAppStore.getState(), taskAfterExecution, call.toolId)) {
        throw new Error('工具响应期间工作台目标或会话已失效，未接纳该结果');
      }
      if (result.status === 'error' && result.retryable && retryCount < maxRetries) {
        assertAgentTaskActive(taskId, context.signal);
        retryCount += 1;
        addAgentTaskMetrics(taskId, { retryCount: 1 });
        updateStep(taskId, step.id, {
          status: 'running',
          toolCall: {
            ...step.toolCall!,
            retryCount,
            errorCode: result.errorCode,
            resultSummary: sanitizePersistentSummary(result.summary),
          },
        });
        await abortableDelay(250 * (2 ** (retryCount - 1)), context.signal);
        continue;
      }

      const persistResult = prepared.definition.resultPolicy?.storage === 'project'
        && result.resultPolicy?.storage !== 'memory' && !result.resultPolicy?.authorize
        && (result.resultPolicy?.source ?? prepared.definition.resultPolicy.source) === 'project-derived';
      const authorizeResult = () => {
        try {
          assertDeliveryContext();
          const live = getTask(taskId);
          const fresh = { ...executionContext, mode: resolveAgentExecutionMode(live, policyMode) };
          return getAgentTool(call.toolId) === prepared.definition
            && (!live.workbenchTarget || isWorkbenchAgentTaskInScope(useAppStore.getState(), live, call.toolId))
            && (live.toolAllowlist === undefined || live.toolAllowlist.includes(call.toolId))
            && prepared.definition.isAvailable?.(fresh) !== false
            // 短写入回执可能消费一次性草稿；大结果仍需原工具授权，才允许缓存或回读。
            && (prepared.definition.effect !== 'read' && result.modelContent.length <= AGENT_RESULT_PREVIEW_CHARS
              || prepared.definition.authorize?.(fresh, prepared.input)?.allowed !== false)
            && result.resultPolicy?.authorize?.() !== false;
        } catch { return false; }
      };
      if (call.toolId === 'agent_result_read' && !authorizeResult()) throw new Error('结果读取授权已撤销，未交付结果');
      const captured = call.toolId === 'agent_result_read'
        ? { modelContent: result.modelContent, reference: undefined, truncated: result.truncated ?? false }
        : await captureAgentResult({ scope: context, toolId: call.toolId, text: result.modelContent, navigationContextChange: changesContext,
          projectSettingsDelivery,
          policy: { ...prepared.definition.resultPolicy, ...result.resultPolicy,
            storage: persistResult ? 'project' : 'memory', authorize: authorizeResult } });
      if (!changesContext) assertDeliveryContext();
      const canvasCheckpoint = checkpointBefore && canvasAfter
        && (
          checkpointBefore.historyIndex !== canvasAfter.historyIndex
          || checkpointBefore.revision !== canvasAfter.revision
        )
        ? {
            historyIndexBefore: checkpointBefore.historyIndex,
            historyIndexAfter: canvasAfter.historyIndex,
            revisionBefore: checkpointBefore.revision,
            revisionAfter: canvasAfter.revision,
            ...((context.executionContext ?? context.projectScope)?.modelGeneration
              ? { runtimeEpoch: (context.executionContext ?? context.projectScope)?.runtimeEpoch } : {}),
          }
        : undefined;
      updateStep(taskId, step.id, {
        status,
        outputSummary: persistentSummary,
        errorCode: result.errorCode,
        toolCall: {
          ...currentToolCall,
          ...episodeDelivery,
          retryCount,
          finishedAt: Date.now(),
          resultSummary: persistentSummary,
          resultDisplay: toolResultDisplay(result, currentToolCall),
          errorCode: result.errorCode,
          canvasCheckpoint,
          resultReference: captured.reference,
        },
      });
      const durationMs = Date.now() - startedAt;
      addAgentTaskMetrics(taskId, { toolDurationMs: durationMs });
      appendAgentEvent(taskId, 'tool_end', {
        toolId: call.toolId,
        callId: call.callId,
        effect: prepared.definition.effect,
        status,
        errorCode: result.errorCode,
        durationMs,
        retryCount,
      });
      emitAgentLifecycleEvent({
        type: 'tool.execution',
        taskId,
        toolId: call.toolId,
        phase: 'end',
        status,
        durationMs,
        errorCode: result.errorCode,
      });
      if (canvasCheckpoint) {
        appendAgentEvent(taskId, 'canvas_checkpoint', {
          toolId: call.toolId,
          callId: call.callId,
          ...canvasCheckpoint,
        });
      }
      // 完成事件的订阅者也可能切换工程，回传前作最后一次核对。
      if (projectSettingsDelivery) assertDeliveryContext();
      const modelContent = captured.modelContent;
      return {
        summary: {
          callId: call.callId,
          toolId: call.toolId,
          status: result.status,
          summary: persistentSummary,
          truncated: (result.truncated ?? false) || captured.truncated,
          sources: result.sources,
          resultReference: captured.reference,
        },
        modelContent,
        ...preserveMcpToolContent(result, context, prepared.definition.effect),
        canvasAfter,
        ...(call.toolId === 'series_split_episodes' && result.episodeDelivery && result.episodeDeliveryCanvas
          ? { episodeCompletion: { stepId: step.id, canvas: result.episodeDeliveryCanvas, receipt: result.episodeDelivery } } : {}),
      };
    } catch (error) {
      if (error instanceof AgentDurabilityError) throw error;
      if (returnedResult && dispatch) {
        // 工具已明确返回，交付/保存引用失败不降为unknown，也不重试原effect。
        await settleAgentDispatch(taskId, dispatch, returnedResult.status === 'success' ? 'succeeded' : 'failed');
        if (prepared.definition.effect === 'read' && isAgentExecutionInactive(taskId, context.signal)) {
          assertAgentTaskActive(taskId, context.signal);
        }
        const errorCode = error instanceof ProjectExecutionContextError ? error.code : 'AGENT_RESULT_DELIVERY_FAILED';
        const message = '工具已返回，执行事实保留在原任务；上下文变化或结果交付失败，已暂停且不会自动重投';
        const liveCall = getTask(taskId).steps.find((item) => item.id === step.id)?.toolCall ?? step.toolCall!;
        const status = returnedResult.status === 'success' ? 'succeeded' : 'failed';
        updateStep(taskId, step.id, { status, outputSummary: sanitizePersistentSummary(returnedResult.summary),
          errorCode, errorMessage: message, toolCall: { ...liveCall, retryCount, finishedAt: Date.now(), errorCode,
            resultSummary: sanitizePersistentSummary(returnedResult.summary), resultDisplay: toolResultDisplay(returnedResult, liveCall) } });
        addAgentTaskMetrics(taskId, { toolDurationMs: Date.now() - startedAt });
        appendAgentEvent(taskId, 'tool_end', { toolId: call.toolId, callId: call.callId,
          effect: prepared.definition.effect, status, errorCode, durationMs: Date.now() - startedAt, retryCount });
        if (!isAgentExecutionInactive(taskId, context.signal)) useAppStore.getState().updateAgentTask(taskId, {
          status: 'paused', pausedReason: 'result_delivery_context_changed', errorCode, errorMessage: message,
        });
        return { summary: { callId: call.callId, toolId: call.toolId, status: 'error', summary: message, errorCode, truncated: false },
          modelContent: message, effectOutcome: returnedResult.status };
      }
      if (dispatch) await settleAgentDispatch(taskId, dispatch, prepared.definition.effect === 'read' ? 'failed' : 'unknown');
      if (isAgentExecutionInactive(taskId, context.signal)) {
        emitAgentLifecycleEvent({
          type: 'tool.execution',
          taskId,
          toolId: call.toolId,
          phase: 'end',
          status: 'stopped',
          durationMs: Date.now() - startedAt,
          errorCode: 'AGENT_STOPPED',
        });
        throw new DOMException('Agent 任务已取消或不再运行', 'AbortError');
      }
      const transient = /network|fetch failed|网络|超时|timeout|(?:HTTP|状态码)[^\d]*(?:408|429|5\d\d)/i.test(error instanceof Error ? error.message : '');
      if (prepared.definition.effect === 'read' && transient && retryCount < maxRetries) {
        retryCount += 1;
        addAgentTaskMetrics(taskId, { retryCount: 1 });
        const retryMessage = sanitizePersistentSummary(
          error instanceof Error ? error.message : '只读工具执行失败',
        );
        updateStep(taskId, step.id, {
          toolCall: {
            ...step.toolCall!,
            retryCount,
            errorCode: 'AGENT_TOOL_EXCEPTION',
            resultSummary: retryMessage,
          },
        });
        await abortableDelay(250 * (2 ** (retryCount - 1)), context.signal);
        continue;
      }

      const message = sanitizePersistentSummary(
        error instanceof Error ? error.message : '工具执行失败',
      );
      const liveCall = getTask(taskId).steps.find((item) => item.id === step.id)?.toolCall ?? step.toolCall!;
      const nativeUnconfirmed = executionContext.recordNativeNodeOperation && error instanceof Error
        && 'code' in error && error.code === 'CANVAS_NODE_RESULT_UNCONFIRMED';
      const errorCode = nativeUnconfirmed ? 'CANVAS_NODE_RESULT_UNCONFIRMED' : 'AGENT_TOOL_EXCEPTION';
      updateStep(taskId, step.id, {
        status: 'failed',
        errorCode,
        errorMessage: message,
        toolCall: {
          ...liveCall,
          retryCount,
          finishedAt: Date.now(),
          errorCode,
          resultSummary: message,
        },
      });
      const durationMs = Date.now() - startedAt;
      addAgentTaskMetrics(taskId, { toolDurationMs: durationMs });
      appendAgentEvent(taskId, 'tool_end', {
        toolId: call.toolId,
        callId: call.callId,
        effect: prepared.definition.effect,
        status: 'failed',
        errorCode,
        durationMs,
        retryCount,
      });
      emitAgentLifecycleEvent({
        type: 'tool.execution',
        taskId,
        toolId: call.toolId,
        phase: 'end',
        status: 'failed',
        durationMs,
        errorCode,
      });
      if (dispatch && prepared.definition.effect !== 'read') {
        useAppStore.getState().updateAgentTask(taskId, {
          status: 'paused', pausedReason: nativeUnconfirmed ? 'delivery_unconfirmed' : 'tool_outcome_unknown', errorCode: 'TOOL_OUTCOME_UNKNOWN',
          errorMessage: nativeUnconfirmed ? `${message}。请按步骤中的原生操作回执核实本批结果。`
            : '工具已进入调用但结果未知，请先核实原操作；不会自动重投',
        });
        throw error;
      }
      return {
        summary: { callId: call.callId, toolId: call.toolId, status: 'error', summary: message, truncated: false },
        modelContent: message,
      };
    }
  }
}

async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const failures: unknown[] = [];
  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      try {
        while (cursor < items.length && failures.length === 0) {
          const index = cursor++;
          await worker(items[index]);
        }
      } catch (error) {
        // 停止领取新任务，等已经开始的读取收尾，再把第一个异常交回运行时。
        failures.push(error);
      }
    },
  );
  await Promise.all(workers);
  if (failures.length) throw failures[0];
}

export function prepareApprovalInput(
  prepared: PreparedAgentToolCall,
  taskGoal: string,
  mode: AgentMode = 'collaborative',
): {
  prepared: PreparedAgentToolCall;
  inputRequest?: AgentApprovalInputRequest;
} {
  // 中转站接入：把候选模型交给审批卡渲染成勾选列表，选择结果随确认回传
  if (prepared.definition.id === 'provider_models_select') {
    const catalogRequest = getPreparedProviderCatalogApproval(prepared.input);
    if (catalogRequest) return { prepared, inputRequest: catalogRequest };
    const options = (prepared.input as { models?: ProviderModelChoice[] }).models ?? [];
    return options.length > 0
      ? { prepared, inputRequest: { kind: 'provider_models', options: structuredClone(options), maxSelection: MAX_PROVIDER_MODEL_SELECTION } }
      : { prepared };
  }

  if (
    prepared.definition.id !== 'media_generate'
    || prepared.definition.effect !== 'media_generation'
  ) {
    return { prepared };
  }

  const input = prepared.input as Record<string, unknown>;
  const mentionedModelRef = /@model\{([^|}\s]+)/i.exec(taskGoal)?.[1]?.trim();
  if (mentionedModelRef) {
    return {
      prepared: input.modelRef
        ? prepared
        : {
            ...prepared,
            input: { ...input, modelRef: mentionedModelRef },
          },
    };
  }
  const mediaKind = input.kind;
  if (mediaKind !== 'image' && mediaKind !== 'video' && mediaKind !== 'audio') {
    return { prepared };
  }

  // C/MCP 无审批卡：保留 Registry 已解析的默认/自动路由模型，继续交给 Policy 校验。
  if (mode === 'autonomous') return { prepared };

  const inputWithoutModel = { ...input };
  delete inputWithoutModel.modelRef;
  return {
    prepared: { ...prepared, input: inputWithoutModel },
    inputRequest: {
      kind: 'media_model',
      mediaKind,
      ...(mediaKind === 'audio' && (input.audioPurpose === 'music' || input.audioPurpose === 'speech')
        ? { audioPurpose: input.audioPurpose } : {}),
    },
  };
}

/** Shared by model rounds and single-tool/MCP execution; only user-returned fields are injected. */
export function resolveApprovalSelection(
  call: ProposedToolCall,
  prepared: PreparedAgentToolCall,
  inputRequest: AgentApprovalInputRequest | undefined,
  resolution: AgentApprovalResolution,
  context: Omit<AgentToolContext, 'signal'>,
): { call: ProposedToolCall; prepared: PreparedAgentToolCall; inputRequest?: AgentApprovalInputRequest; error?: ToolResultSummary } {
  const original = { call, prepared, inputRequest };
  const deny = (summary: string) => ({ ...original, error: {
    callId: call.callId, toolId: call.toolId, status: 'denied' as const,
    summary: sanitizePersistentSummary(summary), truncated: false,
  } });
  if (!resolution.approved || !inputRequest) return original;
  if (context.mode === 'plan') {
    const policy = evaluateAgentToolPolicy(prepared.definition, prepared.input, context);
    if (policy.outcome === 'deny') return deny(policy.reason);
  }
  let selectedInput: Record<string, unknown>;
  let request = inputRequest;
  try {
    if (inputRequest.kind === 'provider_models') {
      const ids = resolution.inputValues?.selectedModelIds;
      if (resolution.inputValues?.modelRef !== undefined) return deny('厂商模型勾选不能使用媒体 modelRef');
      if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string')) return deny('厂商模型选择必须是模型 ID 数组');
      if (inputRequest.catalog && inputRequest.catalog.expiresAt <= Date.now()) return deny('模型目录已失效，请重新读取目录');
      if (ids.length > (inputRequest.maxSelection ?? MAX_PROVIDER_MODEL_SELECTION)) return deny('选择数量超过本次审批上限');
      validateProviderModelSelection(inputRequest.options, ids);
      selectedInput = { ...(prepared.input as Record<string, unknown>), selectedIds: [...ids] };
    } else if (inputRequest.kind === 'media_model') {
      if (resolution.inputValues?.selectedModelIds !== undefined) return deny('媒体模型选择不能使用厂商模型 ID 列表');
      const value = resolution.inputValues?.modelRef;
      if (typeof value !== 'string' || !value.trim()) return deny('确认生成前必须选择一个可用模型');
      const modelRef = value.trim();
      selectedInput = { ...(prepared.input as Record<string, unknown>), modelRef };
      if (inputRequest.mediaKind === 'video' && !usesProjectVideoDefaults(modelRef, useAppStore.getState())) {
        // 只看原提案是否带有字段。显式值始终沿用审批时已校验的快照。
        for (const key of ['aspectRatio', 'resolution', 'duration']) {
          if (!call.input || typeof call.input !== 'object' || !Object.hasOwn(call.input, key)) delete selectedInput[key];
        }
      }
      request = { ...inputRequest, selectedModelRef: modelRef };
    } else {
      return deny('不支持的审批输入类型，请重新提出操作');
    }
    const resolvedCall = { ...call, input: selectedInput };
    // Registry re-resolves catalog leases/defaults and validates the resulting local schema.
    const selected = prepareAgentToolCall(resolvedCall, context);
    if (!selected.ok) return deny(selected.result.summary);
    if (selected.prepared.definition !== prepared.definition) return deny('工具定义已变化，请重新提出操作并确认');
    const authorization = selected.prepared.definition.authorize?.(context, selected.prepared.input);
    if (authorization && !authorization.allowed) return deny(authorization.reason || '所选模型当前不可用');
    return { call: resolvedCall, prepared: selected.prepared, inputRequest: request };
  } catch (error) {
    return deny(error instanceof Error ? error.message : '审批选择校验失败');
  }
}

/** 只记录已计算的策略；模式刷新与授权仍由各执行入口负责。 */
export function recordToolPolicyDecision(
  taskId: string, call: ProposedToolCall, effect: AgentToolEffect, policy: AgentPolicyDecision,
): void {
  appendAgentEvent(taskId, 'policy_decision', {
    toolId: call.toolId, callId: call.callId, effect, decision: policy.outcome,
  });
  emitAgentLifecycleEvent({ type: 'policy.decision', taskId, toolId: call.toolId, effect, outcome: policy.outcome });
  addAgentTaskMetrics(taskId, policy.outcome === 'deny' ? { policyDenied: 1 } : {
    policyAllowed: policy.outcome === 'allow' ? 1 : 0,
    approvalCount: policy.outcome === 'require_approval' ? 1 : 0,
  });
}

export function createAgentToolStep(
  taskId: string, call: ProposedToolCall, prepared: PreparedAgentToolCall,
  context: Omit<AgentToolContext, 'signal'>, policy: Exclude<AgentPolicyDecision, { outcome: 'deny' }>,
  inputRequest?: AgentApprovalInputRequest,
): AgentStep {
  const now = Date.now();
  const index = getTask(taskId).steps.length;
  const id = createStepId(taskId, index);
  return {
    id, taskId, index,
    kind: policy.outcome === 'require_approval' ? 'approval' : 'tool',
    title: prepared.definition.title,
    status: policy.outcome === 'require_approval' ? 'waiting_approval' : 'running',
    createdAt: now,
    updatedAt: now,
    toolCall: {
      callId: call.callId, toolId: call.toolId,
      inputSummary: sanitizePersistentSummary(prepared.definition.summarizeInput
        ? prepared.definition.summarizeInput(prepared.input) : '参数已通过本地 schema 校验').slice(0, 500),
      inputDisplay: buildToolInputDisplay(prepared, context),
      retryCount: 0,
      startedAt: now,
      effect: prepared.definition.effect,
    },
    ...(policy.outcome === 'require_approval' ? { approval: {
      id: `${id}-approval`, kind: policy.approvalKind, status: 'pending' as const,
      summary: policy.reason, requestedAt: now, inputRequest,
    } } : {}),
  };
}

export function updateAgentToolApprovalStep(
  taskId: string, call: ProposedToolCall, stepId: string, approvalId: string, resolution: AgentApprovalResolution,
  selection: ReturnType<typeof resolveApprovalSelection>, context: Omit<AgentToolContext, 'signal'>,
): void {
  const { prepared, error: approvalError } = selection;
  const canExecute = resolution.approved && !approvalError;
  appendAgentEvent(taskId, 'approval_resolved', {
    toolId: call.toolId, callId: call.callId, approved: resolution.approved,
  });
  emitAgentLifecycleEvent({ type: 'approval.resolved', taskId, approvalId, approved: resolution.approved });
  const resolvedAt = Date.now();
  updateTaskSnapshot(taskId, (current) => ({
    ...current,
    steps: current.steps.map((item) => item.id === stepId ? {
      ...item,
      status: canExecute ? 'running' : resolution.approved ? 'failed' : 'skipped',
      updatedAt: resolvedAt,
      errorCode: approvalError ? 'AGENT_APPROVAL_INPUT_INVALID' : item.errorCode,
      errorMessage: approvalError?.summary,
      toolCall: canExecute && item.toolCall ? {
        ...item.toolCall,
        inputSummary: sanitizePersistentSummary(prepared.definition.summarizeInput
          ? prepared.definition.summarizeInput(prepared.input)
          : item.toolCall.inputSummary || '参数已通过本地 schema 校验').slice(0, 500),
        inputDisplay: buildToolInputDisplay(prepared, context),
      } : item.toolCall,
      approval: item.approval ? {
        ...item.approval,
        status: resolution.approved ? 'approved' : 'rejected',
        resolvedAt,
        inputRequest: selection.inputRequest,
      } : undefined,
    } : item),
  }));
}

const EPISODE_SPLIT_TOOL = 'series_split_episodes';

function episodeProgress(task: AgentTask, run: AgentDeliveryRun, beforeStepId?: string) {
  const state = useAppStore.getState();
  const ownerId = seriesOwnerId(state.projects, task.projectId);
  const ids = new Set(state.projects.filter((project) => project.parentId === ownerId).map((episode) => episode.id));
  const boundary = beforeStepId ? task.steps.findIndex((step) => step.id === beforeStepId) : task.steps.length;
  const steps = task.steps.slice(0, Math.max(0, boundary));
  const prior = steps.filter((step) => step.toolCall?.toolId === EPISODE_SPLIT_TOOL);
  const progress = getEpisodeDeliveryState(steps, ownerId, ids);
  const unknownWrite = task.dispatches?.some((dispatch) => dispatch.kind === 'tool' && dispatch.effect !== 'read'
    && (!beforeStepId || beforeStepId !== dispatch.stepId)
    && (dispatch.phase === 'dispatched' || dispatch.phase === 'outcome_unknown' || dispatch.materializationBlocked || !!dispatch.recovery));
  const sinceUpdate = run.baselineStepCount ? getEpisodeDeliveryState(steps.slice(run.baselineStepCount), ownerId, ids) : progress;
  return { ...progress, prior, sinceUpdate, blocked: progress.blocked || boundary < 0 || !!unknownWrite || !!run.splitDenied
    || unmaterializedToolDispatches(task).length > 0
    || !state.projects.some((project) => project.id === task.projectId)
    || state.currentProjectId !== task.projectId || state.projectLoadStatus !== 'ready' };
}

/** 部分写入只能补原清单的尾项，恢复后的旧请求或结果未知的写入不能重投。 */
async function canSubmitEpisodeBatch(task: AgentTask, run: AgentDeliveryRun, input: unknown, ignoreStepId?: string) {
  const progress = episodeProgress(task, run, ignoreStepId);
  const { prior } = progress;
  if (progress.blocked || prior.some((step) => !run.splitCallIds.has(step.toolCall!.callId))) return false;
  if (!input || typeof input !== 'object' || !('episodes' in input) || !Array.isArray(input.episodes)) return false;
  const expected = task.completionReview?.expectedCount;
  if (run.repairing && ((progress.hasReceipt && !progress.pendingDigests.length)
    || (expected !== undefined && progress.sinceUpdate.createdCount + input.episodes.length !== expected))) return false;
  if (progress.pendingDigests.length) return matchesEpisodeRepairInput(input, progress.pendingDigests);
  if (!prior.length) return true;
  const created = new Set(prior.flatMap((step) => step.toolCall!.episodeDelivery!.itemDigests));
  // 此处的 input 已通过分集工具本地 schema；不同批次仍可按提案顺序创建。
  const digests = await Promise.all(input.episodes.map(digestEpisodeDeliveryItem));
  return digests.every((digest) => !created.has(digest));
}

export async function executeAgentRound({
  taskId,
  deliveryRun,
  projectScope,
  modelId,
  signal,
  messages,
  fullText,
  totalToolResultChars,
  callbacks = {},
  transitionTask,
  waitForApproval,
}: AgentRoundOptions): Promise<AgentRoundResult> {
  assertAgentTaskActive(taskId, signal);
  const initialTask = getTask(taskId);
  if (initialTask.workbenchTarget && !isWorkbenchAgentTaskInScope(useAppStore.getState(), initialTask)) {
    throw new Error('工作台目标或会话已失效，请返回所属剧集后继续');
  }
  const contextBase = {
    taskId,
    projectId: initialTask.projectId,
    conversationId: initialTask.conversationId,
    mode: initialTask.mode,
    toolAllowlist: initialTask.toolAllowlist,
    executionContext: initialTask.executionContext,
    projectScope: projectScope ?? initialTask.projectScope ?? captureAgentProjectScope(useAppStore.getState(), initialTask),
  };
  assertAgentProjectContext(useAppStore.getState(), contextBase);

  // 模型流式返回和逐个工具审批都可能耗时较久，其间用户可能下调模式；
  // 每次策略判定前重新读取当前会话模式，确保降级（如切到 B / Plan）立即生效。
  const readCurrentMode = () => resolveAgentExecutionMode(getTask(taskId));
  const roundContext: Omit<AgentToolContext, 'signal'> = {
    ...contextBase,
    mode: readCurrentMode(),
    baseRevision: useAppStore.getState().getCurrentRevision(),

  };
  let checkpointReplayStepIds = checkpointReplayCandidates.get(messages);
  if (!checkpointReplayStepIds) {
    const task = getTask(taskId);
    const historyContext = task.executionContext ?? task.projectScope;
    const historyProven = !!historyContext && historyContext.kind === 'canvas'
      && isProjectExpectedContextCurrent(historyContext, useAppStore.getState(), { checkCanvasRevision: false });
    checkpointReplayStepIds = new Set(historyProven && (task.resumeCount ?? 0) > 0
      ? task.steps.filter((step) => step.status === 'succeeded').map((step) => step.id)
      : []);
    checkpointReplayCandidates.set(messages, checkpointReplayStepIds);
  }
  const replayStepIds = checkpointReplayStepIds;
  const applyInterjections = (previousReply?: AssistantModelMessage): boolean => {
    const interjections = [...(deliveryRun?.pendingUpdates?.splice(0) ?? []), ...drainAgentInterjections(taskId)];
    if (interjections.length === 0) return false;
    // 新要求不是恢复重放；前一轮回复也要带给模型，才能理解用户在修改什么。
    replayStepIds.clear();
    if (deliveryRun) {
      const live = getTask(taskId);
      deliveryRun.baselineStepCount = live.steps.length;
      const guidanceIndex = deliveryRun.repairGuidance ? messages.indexOf(deliveryRun.repairGuidance) : -1;
      if (guidanceIndex >= 0) messages.splice(guidanceIndex, 1);
      deliveryRun.repairGuidance = undefined;
      deliveryRun.repairReads = undefined;
      if (deliveryRun.mixedDraft !== undefined) callbacks.onDeliveryDraft?.('');
      deliveryRun.mixedDraft = undefined;
      deliveryRun.repairing = false;
      if (live.completionReview) useAppStore.getState().updateAgentTask(taskId, { completionReview: undefined });
    }
    if (previousReply) messages.push(previousReply);
    for (const interjection of interjections) {
      deliveryRun?.userUpdates.push(interjection.text);
      addAgentTaskMetrics(taskId, { interjectionCount: 1 });
      appendAgentEvent(taskId, 'interjection_applied', { interjectionId: interjection.id });
      messages.push({
        role: 'user',
        content: [
          '用户在任务执行期间补充了以下要求。请结合当前进度处理，不要重放已成功的同一请求；新的修改或重新生成按当前要求执行：',
          interjection.text,
        ].join('\n'),
      });
    }
    return true;
  };
  const wasRepairing = deliveryRun?.repairing;
  if (applyInterjections() && wasRepairing) {
    callbacks.onTextReset?.();
    fullText = '';
  }
  const updateCount = deliveryRun?.userUpdates.length;
  const task = getTask(taskId);

  // 终身上限先于单段预算判定：累计 token 没有单段计数器，只能在这里逐轮复核
  const lifetime = evaluateAgentLifetimeUsage(task);
  if (lifetime.exceeded) {
    transitionTask(taskId, 'paused', {
      pausedReason: AGENT_LIFETIME_BUDGET_PAUSE_REASON,
      errorCode: lifetime.errorCode,
    });
    callbacks.onError?.(lifetime.message ?? '任务已达终身预算上限，任务已暂停');
    return { outcome: 'paused', fullText, totalToolResultChars };
  }

  if (isAgentTaskBudgetLimited(task) && task.modelRounds >= task.budget.maxModelRounds) {
    transitionTask(taskId, 'paused', { pausedReason: 'model_round_budget_exhausted' });
    callbacks.onError?.('已达到模型规划轮次上限，任务已暂停');
    return { outcome: 'paused', fullText, totalToolResultChars };
  }

  const resolvedModel = resolveAssistantModel(task.projectId, modelId);
  const contextSpec = resolvedModel?.contextSpec;
  const inputBudget = contextSpec ? contextSpec.contextWindow - contextSpec.outputBudget
    : resolveAssistantContextSpec(task.projectId, modelId).inputBudget;
  const supportsTools = resolvedModel?.supportsTools !== false;
  let tools = supportsTools ? buildAssistantFunctionTools(roundContext) : [];
  // 任务自己选中的节点不能扩大这次付费操作的范围。第一次模型调用的持久化屏障也保存这份选区。
  if (task.nativeRunSelectedNodeIds === undefined && task.modelRounds === 0 && !(task.resumeCount || task.steps.length)
    && !task.workbenchTarget && !task.mcpOperation && !isAgentTaskBudgetLimited(task) && isAssistantNativeCanvasContext(roundContext)
    && tools.some((tool) => tool.function.name === 'canvas_run_nodes')) {
    useAppStore.getState().updateAgentTask(taskId, { nativeRunSelectedNodeIds: useAppStore.getState().selectedNodeIds.filter(isAgentNativeNodeId) });
  }
  const splitAvailable = tools.some((tool) => tool.function.name === EPISODE_SPLIT_TOOL);
  const eligibleForReview = !!deliveryRun && !task.workbenchTarget && !isAgentTaskBudgetLimited(task)
    && !isGeneralAssistantScope(task.projectId) && !task.conversationId.startsWith('mcp-control-');
  const repairing = eligibleForReview && task.completionReview?.state === 'repair' && deliveryRun.repairing;
  const pauseDelivery = (message: string): AgentRoundResult => {
    const review = getTask(taskId).completionReview;
    transitionTask(taskId, 'paused', {
      pausedReason: 'delivery_unconfirmed', errorCode: 'AGENT_DELIVERY_UNCONFIRMED', errorMessage: message,
      completionReview: { ...review, state: 'blocked' },
    });
    callbacks.onTextReset?.();
    return { outcome: 'paused', fullText: message, totalToolResultChars };
  };
  const completeEpisodes = (count: number): AgentRoundResult => {
    const text = `已在项目中创建 ${count} 个分集画布，已按本次回执逐项核对。`;
    useAppStore.getState().updateAgentTask(taskId, { completionReview: {
      state: 'answer', expectedCount: count, baselineStepCount: deliveryRun?.baselineStepCount,
    } });
    callbacks.onComplete?.(text);
    return { outcome: 'completed', fullText: text, totalToolResultChars };
  };
  if (eligibleForReview && task.completionReview && task.completionReview.state !== 'answer' && !repairing) {
    const progress = episodeProgress(task, deliveryRun);
    return pauseDelivery(`当前可核实已创建 ${progress.createdCount} 个分集。上次交付核验已结束或被中断，请核对项目后对剩余工作发起新请求。`);
  }
  if (repairing) {
    if (!splitAvailable || readCurrentMode() === 'plan') {
      return pauseDelivery(`当前可核实已创建 ${episodeProgress(task, deliveryRun).createdCount} 个分集。当前会话已无法创建分集，补做已停止。`);
    }
    tools = tools.filter((tool) => tool.function.name === EPISODE_SPLIT_TOOL || getAgentTool(tool.function.name)?.effect === 'read');
    roundContext.toolAllowlist = tools.map((tool) => tool.function.name);
  }
  const toolGuidance = supportsTools
    ? buildAssistantToolGuidance(tools.map((tool) => tool.function.name), roundContext.mode, inputBudget)
    : '当前文本模型仅提供文本或图片问答，不能调用应用工具。请直接回答，不能宣称已读取文件、操作画布或执行工具；需要操作时说明此能力限制。';
  let guidanceMessage = toolGuidanceMessages.get(messages);
  if (!guidanceMessage) {
    guidanceMessage = { role: 'system', content: toolGuidance };
    toolGuidanceMessages.set(messages, guidanceMessage);
    messages.unshift(guidanceMessage);
  } else {
    guidanceMessage.content = toolGuidance;
  }

  // 每轮请求前按当前模型上限复核（工具 Observation 会持续增大上下文；模型可能中途切换）
  if (estimateModelMessagesTokens(messages) > inputBudget) {
    transitionTask(taskId, 'paused', {
      pausedReason: 'context_budget_exhausted',
      errorCode: 'CONTEXT_BUDGET_EXHAUSTED',
    });
    callbacks.onError?.('任务上下文已接近模型上限，任务已暂停');
    return { outcome: 'paused', fullText, totalToolResultChars };
  }

  transitionTask(taskId, 'planning');
  updateTaskSnapshot(taskId, (current) => ({
    ...current,
    modelRounds: current.modelRounds + 1,
  }));

  const proposedCalls: ProposedToolCall[] = [];
  let responsesOutput: Array<Record<string, unknown>> = [];
  let roundText = '';
  const completion: { reason: FinishReason } = { reason: 'stop' };
  let streamError: string | undefined;
  let streamErrorCode: string | undefined;
  const modelStartedAt = Date.now();
  let modelDispatch: AgentDispatchRecord | undefined;
  let modelReturned = false;
  let requestBudgetError: ChatRequestBudgetError | undefined;
  let roundInputTokens = 0;
  let roundOutputTokens = 0;
  appendAgentEvent(taskId, 'model_round_start');
  emitAgentLifecycleEvent({
    type: 'model.round',
    taskId,
    phase: 'start',
    round: task.modelRounds + 1,
  });
  try {
    modelDispatch = await beginAgentDispatch({ taskId, kind: 'model', signal,
      revalidate: () => {
        assertAgentTaskActive(taskId, signal);
        assertAgentProjectContext(useAppStore.getState(), contextBase);
        const live = getTask(taskId);
        if (live.workbenchTarget && !isWorkbenchAgentTaskInScope(useAppStore.getState(), live)) {
          throw new Error('保存执行记录期间工作台目标或会话已失效，未调用模型');
        }
      } });
    await streamAssistantReply({
      systemPrompt: '',
      userMessage: '',
      messages,
      projectId: task.projectId,
      modelId,
      resolvedModel,
      tools,
      sensitive: !!task.workbenchTarget,
      resolveVisualReferences: !task.workbenchTarget && !(task.parentTaskId && isGeneralAssistantScope(task.projectId)),
      signal,
      onEvent: (event: AssistantStreamEvent) => {
        if (event.type === 'text.delta') {
          roundText += event.delta;
          fullText += event.delta;
          callbacks.onTextDelta?.(event.delta);
        } else if (event.type === 'reasoning.delta') {
          callbacks.onReasoningDelta?.(event.delta);
        } else if (event.type === 'responses.context') {
          responsesOutput = event.output;
        } else if (event.type === 'tool.call.final') {
          if (!supportsTools) throw new Error('当前文本模型未开放工具调用，未执行其工具提案');
          proposedCalls.push(event.call);
        } else if (event.type === 'done') {
          completion.reason = event.finishReason;
        } else if (event.type === 'error') {
          streamError = event.message;
          streamErrorCode = event.code;
          callbacks.onError?.(event.message);
        } else if (event.type === 'usage') {
          roundInputTokens += event.inputTokens ?? 0;
          roundOutputTokens += event.outputTokens ?? 0;
        }
      },
    });
    modelReturned = true;
  } catch (error) {
    if (!(error instanceof ChatRequestBudgetError)) throw error;
    requestBudgetError = error;
  } finally {
    const durationMs = Date.now() - modelStartedAt;
    addAgentTaskMetrics(taskId, {
      inputTokens: roundInputTokens,
      outputTokens: roundOutputTokens,
      modelDurationMs: durationMs,
    });
    appendAgentEvent(taskId, 'model_round_end', {
      inputTokens: roundInputTokens,
      outputTokens: roundOutputTokens,
      durationMs,
    });
    emitAgentLifecycleEvent({
      type: 'model.round',
      taskId,
      phase: 'end',
      round: task.modelRounds + 1,
      inputTokens: roundInputTokens,
      outputTokens: roundOutputTokens,
      durationMs,
    });
    if (modelDispatch) await settleAgentDispatch(taskId, modelDispatch,
      requestBudgetError ? 'failed'
        : !modelReturned || completion.reason === 'canceled' ? 'unknown'
          : streamError || completion.reason === 'error' ? 'failed' : 'succeeded');
  }

  assertAgentTaskActive(taskId, signal);
  const completedRoundTask = getTask(taskId);
  assertAgentProjectContext(useAppStore.getState(), contextBase, { checkRevision: false });
  if (completedRoundTask.workbenchTarget && !isWorkbenchAgentTaskInScope(useAppStore.getState(), completedRoundTask)) {
    throw new Error('模型响应期间工作台目标或会话已失效，未继续处理结果');
  }
  if (requestBudgetError) {
    transitionTask(taskId, 'paused', {
      pausedReason: 'context_budget_exhausted',
      errorCode: requestBudgetError.code,
    });
    callbacks.onError?.(requestBudgetError.message);
    return { outcome: 'paused', fullText, totalToolResultChars };
  }
  if (completion.reason === 'canceled') throw new DOMException('模型请求已取消', 'AbortError');
  if (streamError || completion.reason === 'error') throw Object.assign(new Error(streamError || '模型请求失败'), { code: streamErrorCode });
  if (completion.reason === 'length') {
    // 截断时即使参数碰巧能解析，也不能认为整轮工具提案已经完整。
    transitionTask(taskId, 'paused', {
      pausedReason: 'model_output_truncated',
      errorCode: 'MODEL_OUTPUT_TRUNCATED',
      errorMessage: '模型回复达到输出上限，任务已暂停；本轮工具提案未执行，可继续任务或调整模型输出上限。',
    });
    return { outcome: 'paused', fullText, totalToolResultChars };
  }
  if (proposedCalls.length && (repairing || (eligibleForReview && splitAvailable && proposedCalls.some((call) => call.toolId === EPISODE_SPLIT_TOOL)))
    && applyInterjections({ role: 'assistant', content: roundText })) {
    callbacks.onTextReset?.();
    return { outcome: 'continue', fullText: '', totalToolResultChars };
  }
  if (proposedCalls.length === 0) {
    // 流式回复期间可能有新要求，结束前再取一次，避免关闭缓冲时漏掉。
    if (applyInterjections({ role: 'assistant', content: roundText })) {
      if (roundText) {
        fullText += '\n\n';
        callbacks.onTextDelta?.('\n\n');
      }
      return { outcome: 'continue', fullText, totalToolResultChars };
    }
    const splitWasAttempted = completedRoundTask.steps.some((step) => step.toolCall?.toolId === EPISODE_SPLIT_TOOL)
      || completedRoundTask.dispatches?.some((record) => record.toolId === EPISODE_SPLIT_TOOL)
      || !!deliveryRun?.splitDenied;
    const splitStillAllowed = readCurrentMode() !== 'plan'
      && (completedRoundTask.toolAllowlist === undefined || completedRoundTask.toolAllowlist.includes(EPISODE_SPLIT_TOOL));
    if (eligibleForReview && deliveryRun && (splitWasAttempted || repairing)
      && (!splitStillAllowed || !splitAvailable || !resolvedModel)) {
      const progress = episodeProgress(completedRoundTask, deliveryRun);
      return pauseDelivery(`当前可核实已创建 ${progress.createdCount} 个分集。当前会话无法继续执行分集操作，请核对项目。`);
    }
    const previousAnswer = task.completionReview?.state === 'answer' ? task.completionReview : undefined;
    if (eligibleForReview && deliveryRun && resolvedModel && splitAvailable && splitStillAllowed
      && (!previousAnswer || previousAnswer.expectedCount !== undefined || splitWasAttempted)
      && (repairing || splitWasAttempted || isEpisodeDeliveryTopic(task.goal, deliveryRun.userUpdates, roundText))) {
      let progress = episodeProgress(getTask(taskId), deliveryRun);
      const decision = repairing || previousAnswer?.expectedCount !== undefined
        ? { kind: deliveryRun.mixedDraft !== undefined ? 'mixed' as const : 'episodes' as const, expectedCount: task.completionReview?.expectedCount }
        : await reviewAgentCompletion({
          taskId, projectId: task.projectId, resolvedModel, goal: task.goal, interjections: deliveryRun.userUpdates,
          candidate: roundText, evidence: { createdCount: progress.createdCount, pendingCount: progress.pendingDigests.length, blocked: progress.blocked },
          signal, assertCurrent: () => {
            assertAgentTaskActive(taskId, signal);
            assertAgentProjectContext(useAppStore.getState(), contextBase, { checkRevision: false });
          },
        });
      assertAgentTaskActive(taskId, signal);
      if (applyInterjections({ role: 'assistant', content: roundText })) {
        callbacks.onTextReset?.();
        return { outcome: 'continue', fullText: '', totalToolResultChars };
      }
      progress = episodeProgress(getTask(taskId), deliveryRun);
      const count = progress.createdCount;
      if (decision.kind === 'mixed') {
        const prior = deliveryRun.mixedDraft;
        deliveryRun.mixedDraft = prior && fullText && fullText !== prior ? `${prior}\n\n${fullText}` : fullText || prior || '';
        callbacks.onDeliveryDraft?.(deliveryRun.mixedDraft);
      }
      if (decision.kind === 'blocked' || (decision.kind === 'answer' && splitWasAttempted && !deliveryRun.userUpdates.length
        && (progress.blocked || progress.pendingDigests.length))) {
        return pauseDelivery(`当前可核实已创建 ${count} 个分集。未能确认用户要求或交付状态，请核对目标和项目中的分集。`);
      }
      if (decision.kind === 'episodes' || decision.kind === 'mixed') {
        const expected = decision.expectedCount;
        const scope = expected === undefined ? '' : `，目标为 ${expected} 个`;
        const current = progress.sinceUpdate;
        if (!progress.blocked && current.hasReceipt && !progress.pendingDigests.length && (expected === undefined || expected === current.createdCount)) {
          if (decision.kind === 'mixed') {
            return pauseDelivery(`已核实创建 ${current.createdCount} 个分集。请求还包含其他交付内容，请结合助手草稿与任务记录核实。`);
          }
          return completeEpisodes(current.createdCount);
        } else {
          const missing = progress.pendingDigests.length;
          const lastSplit = getTask(taskId).steps.filter((step) => step.toolCall?.toolId === EPISODE_SPLIT_TOOL).at(-1)?.toolCall;
          const intact = !lastSplit || missing > 0 && deliveryRun.splitCallIds.has(lastSplit.callId)
            && (expected === undefined || count + missing === expected);
          if (repairing || progress.blocked || !intact || count !== current.createdCount
            || readCurrentMode() === 'plan' || (task.resumeCount ?? 0) > 0) {
            return pauseDelivery(`当前可核实已创建 ${count} 个分集${scope}。剩余工作未能核实交付，请检查分集和操作记录后继续。`);
          }
          deliveryRun.repairing = true;
          useAppStore.getState().updateAgentTask(taskId, { completionReview: { state: 'repair', expectedCount: expected, baselineStepCount: deliveryRun.baselineStepCount } });
          deliveryRun.repairGuidance = {
            role: 'system',
            content: missing
              ? `宿主核实原清单的前 ${count} 项已创建，后 ${missing} 项尚未创建。只提交原清单剩余的完整尾项，逐字保留标题和大纲。成功项不得再次提交。`
              : `用户明确要求在当前项目创建分集，尚无实际创建回执${scope}。先读所需材料，再按原请求调用 series_split_episodes。保留用户要求的文字成果，缺少材料或授权时说明阻碍。`,
          };
          messages.push({ role: 'assistant', content: roundText }, deliveryRun.repairGuidance);
          callbacks.onTextReset?.();
          return { outcome: 'continue', fullText: '', totalToolResultChars };
        }
      }
      if (decision.kind === 'answer') useAppStore.getState().updateAgentTask(taskId, { completionReview: { state: 'answer' } });
    }
    callbacks.onComplete?.(fullText);
    return { outcome: 'completed', fullText, totalToolResultChars };
  }

  const currentTask = getTask(taskId);
  if (isAgentTaskBudgetLimited(currentTask)
    && currentTask.toolCallCount + proposedCalls.length > currentTask.budget.maxToolCalls) {
    transitionTask(taskId, 'paused', { pausedReason: 'tool_call_budget_exhausted' });
    callbacks.onError?.('已达到工具调用上限，任务已暂停');
    return { outcome: 'paused', fullText, totalToolResultChars };
  }
  updateTaskSnapshot(taskId, (current) => ({
    ...current,
    toolCallCount: current.toolCallCount + proposedCalls.length,
  }));
  const splitProposed = proposedCalls.some((call) => call.toolId === EPISODE_SPLIT_TOOL);
  if (eligibleForReview && splitProposed && splitAvailable && deliveryRun
    && new Set(proposedCalls.map((call) => call.callId)).size !== proposedCalls.length) {
    return pauseDelivery(`当前可核实已创建 ${episodeProgress(currentTask, deliveryRun).createdCount} 个分集。本轮调用标识重复，未提交这批操作。`);
  }
  if (repairing) {
    if (proposedCalls.some((call) => !roundContext.toolAllowlist?.includes(call.toolId))) {
      return pauseDelivery(`当前可核实已创建 ${episodeProgress(currentTask, deliveryRun).createdCount} 个分集。补做提案超出本次范围，未执行这批操作。`);
    }
    const reads = deliveryRun.repairReads ??= new Set();
    const fingerprints = proposedCalls.filter((call) => call.toolId !== EPISODE_SPLIT_TOOL).map((call) => fingerprintToolInput(call.toolId, call.input));
    if (!splitProposed && fingerprints.every((key) => reads.has(key))) {
      return pauseDelivery(`当前可核实已创建 ${episodeProgress(currentTask, deliveryRun).createdCount} 个分集。补做没有取得新的分集回执，请核对原始材料及工具记录。`);
    }
    fingerprints.forEach((key) => reads.add(key));
  }
  if (eligibleForReview && deliveryRun && splitAvailable && splitProposed) {
    // 先核整轮，避免刚为前序操作建好审批步骤，才发现分集提案不成立。
    for (const call of proposedCalls.filter((item) => item.toolId === EPISODE_SPLIT_TOOL)) {
      const proposed = prepareAgentToolCall(call, roundContext);
      if (proposed.ok && !await canSubmitEpisodeBatch(currentTask, deliveryRun, proposed.prepared.input)) {
        return pauseDelivery(`当前可核实已创建 ${episodeProgress(currentTask, deliveryRun).createdCount} 个分集。本次提案与可确认的剩余分集不符，已停止提交。请核对分集与原操作记录。`);
      }
    }
  }

  messages.push({
    role: 'assistant',
    content: roundText,
    ...(responsesOutput.length ? { [RESPONSES_OUTPUT]: responsesOutput } : {}),
    tool_calls: proposedCalls.map((call) => ({
      id: call.callId,
      type: 'function',
      function: {
        name: call.toolId,
        arguments: JSON.stringify(call.input),
      },
    })),
  });

  // Measure after the assistant proposal; parallel reads reserve from the same pool.
  roundContext.skillReadBudget = createSkillReadBudget(Math.max(0,
    inputBudget - estimateModelMessagesTokens(messages) - estimateTokens(JSON.stringify(tools)) - Math.max(256, Math.min(2048, Math.floor(inputBudget * 0.08)))));
  const results = new Map<string, ExecutedToolCall>();
  const allowedCalls: Array<{
    call: ProposedToolCall;
    prepared: PreparedAgentToolCall;
    step: AgentStep;
    context: AgentToolContext;
  }> = [];

  for (const call of proposedCalls) {
    assertAgentTaskActive(taskId, signal);
    // 逐个工具判定前刷新模式：前一个工具的审批等待期间用户下调模式也应生效。
    roundContext.mode = readCurrentMode();
    appendAgentEvent(taskId, 'tool_proposed', {
      toolId: call.toolId,
      callId: call.callId,
    });
    const preparedResult = prepareAgentToolCall(call, roundContext);
    if (!preparedResult.ok) {
      results.set(call.callId, {
        summary: preparedResult.result,
        modelContent: preparedResult.result.summary,
      });
      callbacks.onToolResult?.(preparedResult.result);
      continue;
    }

    const approvalInput = prepareApprovalInput(
      preparedResult.prepared,
      getTask(taskId).goal,
      roundContext.mode,
    );
    let prepared = approvalInput.prepared;
    let resolvedCall = call;
    const policy = evaluateAgentToolPolicy(
      prepared.definition,
      prepared.input,
      roundContext,
    );
    recordToolPolicyDecision(taskId, call, prepared.definition.effect, policy);
    if (policy.outcome === 'deny') {
      const denied: ToolResultSummary = {
        callId: call.callId,
        toolId: call.toolId,
        status: 'denied',
        summary: policy.reason,
        truncated: false,
      };
      results.set(call.callId, { summary: denied, modelContent: policy.reason });
      callbacks.onToolResult?.(denied);
      continue;
    }
    const step = createAgentToolStep(taskId, call, prepared, roundContext, policy, approvalInput.inputRequest);
    step.toolCall!.inputFingerprint = fingerprintToolInput(call.toolId, prepared.input);
    appendStep(taskId, step);

    if (policy.outcome === 'require_approval') {
      transitionTask(taskId, 'waiting_approval');
      callbacks.onApprovalRequired?.(step);
      const approvalId = step.approval!.id;
      const resolution = await waitForApproval(approvalId, signal);
      assertAgentTaskActive(taskId, signal);
      roundContext.mode = resolveAgentExecutionMode(getTask(taskId));
      const selection = resolveApprovalSelection(call, prepared, approvalInput.inputRequest, resolution, roundContext);
      const approvalError = selection.error;
      resolvedCall = selection.call;
      prepared = selection.prepared;
      updateAgentToolApprovalStep(taskId, call, step.id, approvalId, resolution, selection, roundContext);
      if (!resolution.approved) {
        const denied: ToolResultSummary = {
          callId: call.callId,
          toolId: call.toolId,
          status: 'denied',
          summary: '用户拒绝了本次操作',
          truncated: false,
        };
        results.set(call.callId, {
          summary: denied,
          modelContent: denied.summary,
        });
        callbacks.onToolResult?.(denied);
        transitionTask(taskId, 'running');
        continue;
      }
      if (approvalError) {
        results.set(call.callId, {
          summary: approvalError,
          modelContent: approvalError.summary,
        });
        callbacks.onToolResult?.(approvalError);
        transitionTask(taskId, 'running');
        continue;
      }
      transitionTask(taskId, 'running');
    }

    allowedCalls.push({
      call: resolvedCall,
      prepared,
      step,
      context: { ...roundContext, signal },
    });
  }

  assertAgentTaskActive(taskId, signal);
  if (allowedCalls.length > 0) transitionTask(taskId, 'waiting_tool');
  // 只接纳工具成功返回时记录的画布基线，保留结算过程中发生的外部修改。
  let writeBaseline: CanvasWriteBaseline | undefined;
  let writeBatchFailed = false;
  let index = 0;
  while (index < allowedCalls.length) {
    assertAgentTaskActive(taskId, signal);
    const item = allowedCalls[index];
    const writeBaseRevision = writeBaseline?.revision ?? roundContext.baseRevision;
    if (item.prepared.definition.effect === 'read') {
      // 连续的读取可以一起跑。遇到写入先收齐这组结果，写完才开始下一组。
      const start = index;
      while (index < allowedCalls.length && allowedCalls[index].prepared.definition.effect === 'read') index++;
      const reads = allowedCalls.slice(start, index);
      await runWithConcurrency(reads, getTask(taskId).budget.maxParallelReadTools, async (read) => {
        const result = await executePreparedToolCall(taskId, read.call, read.prepared,
          { ...read.context, baseRevision: writeBaseRevision }, read.step);
        results.set(read.call.callId, result);
        callbacks.onToolResult?.(result.summary);
      });
      continue;
    }

    index++;
    const state = useAppStore.getState();
    const revisionChanged = writeBaseline ? !matchesCanvasWriteBaseline(writeBaseline, state)
      : state.getCurrentRevision() !== writeBaseRevision;
    const splitRun = eligibleForReview && item.call.toolId === EPISODE_SPLIT_TOOL ? deliveryRun : undefined;
    const batchMismatch = splitRun && !await canSubmitEpisodeBatch(getTask(taskId), splitRun, item.prepared.input, item.step.id);
    let result: ExecutedToolCall;
    if (batchMismatch || writeBatchFailed || revisionChanged) {
      const code = batchMismatch ? 'AGENT_DELIVERY_UNCONFIRMED'
        : revisionChanged ? 'AGENT_CANVAS_REVISION_CHANGED' : 'AGENT_WRITE_BATCH_ABORTED';
      const reason = batchMismatch ? '分集回执或原清单已变化，未提交本次操作'
        : revisionChanged ? '画布已变更，本轮剩余写操作已取消，请先重新读取画布再规划'
          : '本轮前序写操作未成功，剩余写操作已取消，请根据实际结果重新规划';
      result = rejectPreparedToolCall(taskId, item.call, item.prepared, item.step, code, reason);
    } else {
      try {
        result = await executePreparedToolCall(
          taskId, item.call, item.prepared,
          { ...item.context, baseRevision: writeBaseRevision },
          item.step,
          undefined,
          checkpointReplayStepIds,
          splitRun ? () => {
            const pending = drainAgentInterjections(taskId);
            if (pending.length) (splitRun.pendingUpdates ??= []).push(...pending);
            if (splitRun.pendingUpdates?.length || updateCount !== splitRun.userUpdates.length) {
              throw new Error('用户已补充要求，本次旧的分集提案未提交');
            }
            if (episodeProgress(getTask(taskId), splitRun, item.step.id).blocked) {
              throw new Error('原分集的回执已失效，未提交本次操作');
            }
          } : undefined,
          writeBaseline,
        );
      } catch (error) {
        const paused = getTask(taskId);
        if (!signal.aborted && item.call.toolId === 'canvas_run_nodes' && paused.status === 'paused'
          && paused.pausedReason === 'delivery_unconfirmed') {
          callbacks.onTextReset?.();
          return { outcome: 'paused', fullText: paused.errorMessage ?? '', totalToolResultChars };
        }
        throw error;
      }
    }
    if (result.summary.status === 'success') {
      if (result.canvasAfter) {
        writeBaseline = result.canvasAfter;
      }
      if (splitRun) {
        const receipt = getTask(taskId).steps.find((step) => step.id === item.step.id)?.toolCall?.episodeDelivery;
        if (receipt) {
          splitRun.splitCallIds.add(item.call.callId);
          splitRun.repairReads?.clear();
        } else {
          splitRun.splitDenied = true;
        }
      }
    } else {
      writeBatchFailed = true;
    }
    results.set(item.call.callId, result);
    callbacks.onToolResult?.(result.summary);
  }

  assertAgentTaskActive(taskId, signal);
  // 每轮结果有界并为每个已执行调用保留回执；跨轮累计量仅作统计，不再耗尽后暂停。
  const maxResultChars = Math.min(AGENT_RESULT_PAGE_CHARS, Math.floor(200_000 / Math.max(1, results.size)));
  for (const call of proposedCalls) {
    const result = results.get(call.callId);
    if (!result) continue;
    if (eligibleForReview && splitAvailable && deliveryRun && call.toolId === EPISODE_SPLIT_TOOL && result.summary.status !== 'success') {
      deliveryRun.splitDenied = true;
    }
    // 结果回读已在原服务按页和任务限制；保留完整 JSON，不能截断正文后仍返回跳过内容的 nextOffset。
    const modelContent = call.toolId === 'agent_result_read'
      ? result.modelContent
      : result.modelContent.slice(0, maxResultChars);
    totalToolResultChars += modelContent.length;
    messages.push({
      role: 'tool',
      tool_call_id: call.callId,
      content: JSON.stringify({
        status: result.summary.status,
        summary: result.summary.summary,
        result: modelContent,
        ...(result.summary.resultReference ? { resultId: result.summary.resultReference.id } : {}),
        truncated: result.summary.truncated || modelContent.length < result.modelContent.length,
      }),
    });
  }

  const lastCall = proposedCalls.at(-1);
  const proof = lastCall?.toolId === EPISODE_SPLIT_TOOL ? results.get(lastCall.callId)?.episodeCompletion : undefined;
  if (proof && deliveryRun && eligibleForReview && resolvedModel && splitAvailable) {
    // 建集会更新原画布的 epoch。只用这次返回的快照验收，不把它交给下一轮工具。
    const assertReceipt = () => {
      assertAgentTaskActive(taskId, signal);
      const state = useAppStore.getState(), live = getTask(taskId);
      const step = live.steps.find((item) => item.id === proof.stepId);
      if (state.projectLoadStatus !== 'ready' || state.currentProjectId !== task.projectId
        || !isProjectExpectedContextCurrent(proof.canvas, state) || state.switchingProjectName || state.isCreatingProject || state.isReturningToStartPage
        || readCurrentMode() === 'plan' || (live.toolAllowlist && !live.toolAllowlist.includes(EPISODE_SPLIT_TOOL))
        || step?.status !== 'succeeded' || step.taskId !== taskId || step.toolCall?.toolId !== EPISODE_SPLIT_TOOL
        || step.toolCall.callId !== lastCall?.callId || step.toolCall.effect !== 'canvas_write' || proof.receipt.ownerId !== proof.canvas.projectId
        || !configValuesEqual(step.toolCall.episodeDelivery, proof.receipt)
        || !live.dispatches?.some((item) => item.stepId === step.id && item.toolId === EPISODE_SPLIT_TOOL
          && item.phase === 'settled' && item.outcome === 'succeeded' && !item.recovery && !item.materializationBlocked)) {
        throw new ProjectExecutionContextError();
      }
    };
    assertReceipt();
    const progress = episodeProgress(getTask(taskId), deliveryRun);
    const count = progress.sinceUpdate.createdCount;
    const pause = (verified: number) => pauseDelivery(`当前可核实已创建 ${verified} 个分集。剩余要求尚未核实，请核对原剧集和任务记录。`);
    if (applyInterjections() || progress.blocked || !progress.sinceUpdate.hasReceipt || progress.pendingDigests.length
      || proposedCalls.some((call) => results.get(call.callId)?.summary.status !== 'success')) return pause(progress.createdCount);
    const decision = repairing
      ? { kind: deliveryRun.mixedDraft === undefined ? 'episodes' : 'mixed', expectedCount: task.completionReview?.expectedCount }
      : await reviewAgentCompletion({ taskId, projectId: task.projectId, resolvedModel, goal: task.goal,
        interjections: deliveryRun.userUpdates, candidate: roundText,
        evidence: { createdCount: count, pendingCount: 0, blocked: false }, signal, assertCurrent: assertReceipt });
    assertReceipt();
    const latest = episodeProgress(getTask(taskId), deliveryRun);
    if (applyInterjections()) return pause(latest.createdCount);
    if (decision.kind === 'mixed' && deliveryRun.mixedDraft === undefined && fullText) callbacks.onDeliveryDraft?.(fullText);
    if (latest.blocked || !latest.sinceUpdate.hasReceipt || latest.pendingDigests.length || latest.sinceUpdate.createdCount !== count
      || decision.kind !== 'episodes' || decision.expectedCount !== undefined && decision.expectedCount !== count) return pause(latest.createdCount);
    return completeEpisodes(count);
  }
  return { outcome: 'continue', fullText, totalToolResultChars };
}
