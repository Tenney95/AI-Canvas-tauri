/**
 * agentRoundExecutor — 回归测试：provider approval round parity。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_AGENT_TASK_METRICS, type AgentApprovalResolution, type AgentMode, type AgentTask } from '../../../src/types/agent';
import type { AssistantModelMessage, StreamingCallOptions } from '../../../src/services/ai/assistantStream';
import type { ProposedToolCall, ToolResultSummary } from '../../../src/types/chat';
import * as taskService from '../../../src/services/chat/agentTaskService';
import * as resultService from '../../../src/services/chat/agentResultService';
import * as durabilityService from '../../../src/services/chat/agentDurabilityService';
import { executeRegisteredAgentToolCall } from '../../../src/services/chat/agentToolExecution';
import { MCP_GLOBAL_TOOL_NAMES, MCP_SETTINGS_CONVERSATION_ID, MCP_SETTINGS_SCOPE_ID, MCP_SETTINGS_TOOL_NAMES } from '../../../src/services/mcp/mcpSettingsScope';
import { buildChatApiRequest, ChatRequestBudgetError, type ChatApiMessage } from '../../../src/services/ai/chatApiProtocol';

const streamAssistantReplyMock = vi.hoisted(() => vi.fn());
const resolveAssistantModelMock = vi.hoisted(() => vi.fn<
  (projectId?: string | null, modelId?: string) => { supportsTools?: boolean } | null
>(() => ({ supportsTools: true })));
const executeGenerationMock = vi.hoisted(() => vi.fn(async () => ({ success: true })));

vi.mock('../../../src/services/generationService', () => ({ executeGeneration: executeGenerationMock }));

vi.mock('../../../src/services/ai/assistantStream', () => ({
  streamAssistantReply: streamAssistantReplyMock,
  resolveAssistantModel: resolveAssistantModelMock,
}));

vi.mock('../../../src/services/chat/contextManager', () => ({
  ContextBudgetError: class ContextBudgetError extends Error {
    readonly code = 'CONTEXT_ERROR';
  },
  assembleAgentContext: vi.fn(async () => ({
    messages: [{ role: 'user', content: 'update canvas' }],
    usage: {},
  })),
  estimateModelMessagesTokens: vi.fn(() => 1),
  resolveAssistantContextSpec: vi.fn(() => ({ inputBudget: 100_000 })),
}));

import { executeAgentRound, prepareApprovalInput, resolveApprovalSelection, type AgentDeliveryRun, type AgentRoundCallbacks } from '../../../src/services/chat/agentRoundExecutor';
import { transitionAgentTask } from '../../../src/services/chat/agentRuntime';
import { registerCanvasAgentTools } from '../../../src/services/chat/tools/canvasTools';
import { registerMediaAgentTools } from '../../../src/services/chat/tools/mediaTools';
import { registerSeriesAgentTools } from '../../../src/services/chat/tools/seriesTools';
import {
  clearAgentToolRegistryForTests,
  getAgentTool,
  registerAgentTool,
  prepareAgentToolCall,
} from '../../../src/services/chat/toolRegistry';
import { useAppStore } from '../../../src/store/useAppStore';
import { registerProviderConfigAgentTools } from '../../../src/services/chat/tools/providerConfigTools';
import { clearProviderModelCatalogsForTests, clearProviderModelCatalogsForTask, createProviderModelCatalog } from '../../../src/services/chat/providerModelCatalogService';
import { subscribeAgentLifecycle, type AgentLifecycleEvent } from '../../../src/services/chat/agentLifecycle';
import { closeAgentInterjectionBuffer, enqueueAgentInterjection, openAgentInterjectionBuffer } from '../../../src/services/chat/agentInterjection';

afterEach(() => { clearProviderModelCatalogsForTests(); vi.restoreAllMocks(); });

describe('provider approval round parity', () => {
  function arrangeSelection(catalog = false) {
    registerProviderConfigAgentTools();
    const options = Array.from({ length: catalog ? 1000 : 20 }, (_, index) => ({ id: `m-${index}`, name: `Model ${index}`, category: 'text' as const }));
    const input = catalog ? { catalogId: createProviderModelCatalog({ taskId: 'task-round', projectId: 'project-1', conversationId: 'conversation-1' }, options).catalogId } : { models: options };
    arrangeCalls([{ callId: 'choice', toolId: 'provider_models_select', input }]);
    return vi.spyOn(getAgentTool('provider_models_select')!, 'execute');
  }
  it.each([false, true])('returns only approved choices without media-only metadata (catalog %s)', async (catalog) => {
    const execute = arrangeSelection(catalog);
    const chosen = catalog ? 'm-999' : 'm-19';
    const onResult = vi.fn();
    await runRound(undefined, { onToolResult: onResult }, async () => ({ approved: true, inputValues: { selectedModelIds: [chosen] } }));
    expect(execute).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ selectedIds: [chosen] }));
    expect(onResult).toHaveBeenCalledWith(expect.objectContaining({ status: 'success' }));
    expect(useAppStore.getState().agentTasks[0].steps[0].approval?.inputRequest).not.toHaveProperty('selectedModelRef');
  });
  it.each([[], ['fake'], ['m-0', 'm-0'], Array.from({ length: 17 }, (_, index) => `m-${index}`)].map((ids) => ({ ids })))('rejects invalid choices before execute: $ids', async ({ ids }) => {
    const execute = arrangeSelection();
    const onResult = vi.fn();
    await runRound(undefined, { onToolResult: onResult }, async () => ({ approved: true, inputValues: { selectedModelIds: ids } }));
    expect(execute).not.toHaveBeenCalled();
    expect(onResult).toHaveBeenCalledWith(expect.objectContaining({ status: 'denied' }));
  });
  it('rejects expired catalogs before invoking the tool', async () => {
    const execute = arrangeSelection(true);
    const onResult = vi.fn();
    await runRound(undefined, { onToolResult: onResult }, async () => {
      clearProviderModelCatalogsForTask('task-round');
      return { approved: true, inputValues: { selectedModelIds: ['m-999'] } };
    });
    expect(execute).not.toHaveBeenCalled();
    expect(onResult).toHaveBeenCalledWith(expect.objectContaining({ summary: expect.stringContaining('失效') }));
  });

  it.each(['music', 'speech'] as const)('passes only the requested %s purpose to the audio model picker', (audioPurpose) => {
    const execute = arrangeMedia('audio');
    const context = { taskId: 'task-round', projectId: 'project-1', conversationId: 'conversation-1', mode: 'collaborative' as const };
    const call = { callId: 'choose-audio', toolId: 'media_generate', input: {
      kind: 'audio', audioPurpose, prompt: 'private prompt', deliveryMode: 'chat',
    } };
    const result = prepareAgentToolCall(call, context);
    if (!result.ok) throw new Error('media preparation failed');
    const approval = prepareApprovalInput(result.prepared, 'generate', 'collaborative');
    expect(approval.inputRequest).toEqual({ kind: 'media_model', mediaKind: 'audio', audioPurpose });
    expect(approval.prepared.input).not.toHaveProperty('modelRef');
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([undefined, '', 42, { model: 'x' }])('rejects missing or malformed media selections: %j', (value) => {
    const execute = arrangeMedia();
    const context = { taskId: 'task-round', projectId: 'project-1', conversationId: 'conversation-1', mode: 'collaborative' as const };
    const call = { callId: 'media-choice', toolId: 'media_generate', input: { kind: 'image', prompt: 'a cat', deliveryMode: 'chat' } };
    const prepared = prepareAgentToolCall(call, context);
    if (!prepared.ok) throw new Error('media preparation failed');
    const approval = prepareApprovalInput(prepared.prepared, 'generate', 'collaborative');
    const selected = resolveApprovalSelection(call, approval.prepared, approval.inputRequest,
      { approved: true, inputValues: { modelRef: value } } as AgentApprovalResolution, context);
    expect(selected.error?.status).toBe('denied');
    expect(selected.error?.summary).toContain('必须选择');
    expect(execute).not.toHaveBeenCalled();
  });

  it('rejects a registry definition replaced while the user was choosing', () => {
    registerProviderConfigAgentTools();
    const context = { taskId: 'task-round', projectId: 'project-1', conversationId: 'conversation-1', mode: 'autonomous' as const };
    const call = { callId: 'changed', toolId: 'provider_models_select', input: { models: [{ id: 'm', name: 'M', category: 'text' }] } };
    const result = prepareAgentToolCall(call, context);
    if (!result.ok) throw new Error('provider preparation failed');
    const approval = prepareApprovalInput(result.prepared, 'select');
    clearAgentToolRegistryForTests();
    registerProviderConfigAgentTools();
    const selected = resolveApprovalSelection(call, approval.prepared, approval.inputRequest,
      { approved: true, inputValues: { selectedModelIds: ['m'] } }, context);
    expect(selected.error?.summary).toContain('工具定义已变化');
  });
});

function createTask(): AgentTask {
  return {
    id: 'task-round',
    projectId: 'project-1',
    conversationId: 'conversation-1',
    userMessageId: 'message-1',
    mode: 'autonomous',
    goal: 'update canvas',
    status: 'queued',
    steps: [],
    modelRounds: 0,
    toolCallCount: 0,
    budget: {
      maxModelRounds: 4,
      maxToolCalls: 4,
      maxParallelReadTools: 1,
      maxReadRetries: 3,
    },
    createdAt: 1,
    updatedAt: 1,
  };
}

beforeEach(() => {
  clearAgentToolRegistryForTests();
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({
    currentProjectId: 'project-1',
    projectLoadStatus: 'ready',
    projects: [{ id: 'project-1', name: '项目', createdAt: 1, updatedAt: 1 }],
    activeConversationId: 'conversation-1',
    conversations: [{
      id: 'conversation-1',
      projectId: 'project-1',
      title: 'Round test',
      titleSource: 'auto',
      pinned: false,
      archived: false,
      agentMode: 'autonomous',
      createdAt: 1,
      updatedAt: 1,
      messageCount: 0,
    }],
    agentTasks: [createTask()],
  });
  streamAssistantReplyMock.mockReset();
  resolveAssistantModelMock.mockReset().mockReturnValue({ supportsTools: true });
  executeGenerationMock.mockClear();
});

function arrangeCanvas() {
  useAppStore.setState({
    nodes: ['a', 'b'].map((id, index) => ({
      id,
      type: 'ai-text',
      position: { x: index * 400, y: 0 },
      data: { type: 'ai-text', label: id, status: 'idle', prompt: 'initial', role: 'generator' },
    })),
    edges: [],
  });
  registerCanvasAgentTools();
}

function arrangeCalls(calls: ProposedToolCall[], duringStream?: () => void) {
  streamAssistantReplyMock.mockImplementation(async ({ onEvent }) => {
    duringStream?.();
    calls.forEach((call) => onEvent({ type: 'tool.call.final', call }));
  });
}

it('pauses with a settled local failure when the assembled request cannot fit', async () => {
  streamAssistantReplyMock.mockRejectedValueOnce(new ChatRequestBudgetError('装配后的请求超过本轮输入预算'));
  await expect(runRound()).resolves.toMatchObject({ outcome: 'paused' });
  expect(useAppStore.getState().agentTasks[0]).toMatchObject({
    status: 'paused', pausedReason: 'context_budget_exhausted', errorCode: 'CONTEXT_BUDGET_EXHAUSTED',
    dispatches: [expect.objectContaining({ kind: 'model', phase: 'settled', outcome: 'failed' })],
  });
  expect(executeGenerationMock).not.toHaveBeenCalled();
});

it('does not call the model when the execution persistence barrier fails', async () => {
  const saving = vi.spyOn(taskService, 'saveAgentTask').mockRejectedValue(new Error('injected storage failure'));
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    arrangeCalls([]);
    await expect(runRound()).rejects.toMatchObject({ code: 'AGENT_DURABILITY_FAILED' });
    expect(streamAssistantReplyMock).not.toHaveBeenCalled();
    expect(useAppStore.getState().agentTasks[0].status).toBe('paused');
    await Promise.resolve();
  } finally { saving.mockRestore(); warning.mockRestore(); }
});

it.each(['saved', 'other-tool', 'failed', 'wrong-effect', 'no-session', 'other-chat', 'after-capture', 'after-event'])(
  'limits native settings delivery to the successful MCP call and its own saved version (%s)', async (scenario) => {
    const before = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'before',
      projectId: 'owner', projectEpoch: 2, canvasId: 'project-1', episodeId: null, canvasEpoch: 1, canvasRevision: 0 } as const;
    const saved = { ...before, runtimeEpoch: 'after', projectEpoch: 3 };
    const task = { ...createTask(), projectScope: before, status: 'running' as const,
      conversationId: scenario === 'other-chat' ? 'conversation-1' : 'mcp-control-project-1' };
    useAppStore.setState({ agentTasks: [task], projectExecutionContext: before });
    const id = scenario === 'other-tool' ? 'project_other_settings' : 'project_update_settings';
    const execute = vi.fn(async () => {
      useAppStore.setState({ projectExecutionContext: saved });
      return { status: scenario === 'failed' ? 'error' as const : 'success' as const, summary: '设置回执',
        modelContent: '仅限本次请求的设置内容', projectSettingsDeliveryCanvas: saved };
    });
    registerAgentTool({ id, title: '设置', description: '设置', effect: scenario === 'wrong-effect' ? 'file_write' : 'config_write',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false }, execute });
    const advance = () => useAppStore.setState({ projectExecutionContext: { ...saved, runtimeEpoch: 'again' } });
    const capture = resultService.captureAgentResult;
    if (scenario === 'after-capture') vi.spyOn(resultService, 'captureAgentResult').mockImplementation(async (request) => {
      const result = await capture(request);
      advance();
      return result;
    });
    const unsubscribe = subscribeAgentLifecycle((event) => {
      if (scenario === 'after-event' && event.type === 'tool.execution' && event.phase === 'end') advance();
    });
    try {
      const result = await executeRegisteredAgentToolCall({ taskId: task.id, call: { callId: 'settings', toolId: id, input: {} },
        mcpSessionId: scenario === 'no-session' ? undefined : 'session', policyMode: 'autonomous',
        signal: new AbortController().signal, transitionTask: transitionAgentTask, waitForApproval: async () => ({ approved: true }) });
      expect(execute).toHaveBeenCalledOnce();
      const live = useAppStore.getState().agentTasks[0];
      expect(live.projectScope).toEqual(before);
      expect(live.dispatches).toMatchObject([{ phase: 'settled', outcome: scenario === 'failed' ? 'failed' : 'succeeded' }]);
      if (scenario === 'saved') {
        expect(result.summary.status).toBe('success');
        expect(result.mcpContent).toEqual([{ type: 'text', text: '仅限本次请求的设置内容' }]);
      } else {
        expect(result.summary.status).toBe('error');
        expect(result.mcpContent).toBeUndefined();
        expect(result.modelContent).not.toContain('仅限本次请求的设置内容');
        expect(live.status).toBe('paused');
      }
    } finally { unsubscribe(); }
  },
);

it.each(['success', 'error'] as const)('先耐久保存真实%s步骤，再进入大结果交付；交付失败不改写effect结论', async (returnedStatus) => {
  const execute = vi.fn(async () => ({ status: returnedStatus, summary: '原工具执行结论', modelContent: '大结果'.repeat(4000) }));
  registerAgentTool({ id: 'paid_result_boundary', title: '生成', description: '生成', effect: 'media_generation',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }, execute });
  const durableSnapshots: AgentTask[] = [];
  const capture = vi.spyOn(resultService, 'captureAgentResult').mockImplementation(async () => {
    const snapshot = await taskService.loadAgentTask('task-round');
    if (!snapshot) throw new Error('工具结算尚未落盘');
    durableSnapshots.push(snapshot);
    throw new Error('模拟成功结算后进程中断或交付失败');
  });
  const call = { callId: 'original-paid-call', toolId: 'paid_result_boundary', input: {} };
  const result = await executeRegisteredAgentToolCall({ taskId: 'task-round', call,
    signal: new AbortController().signal, transitionTask: transitionAgentTask, waitForApproval: async () => ({ approved: true }) });
  const terminalStatus = returnedStatus === 'success' ? 'succeeded' : 'failed';
  expect(durableSnapshots[0]).toMatchObject({ toolCallCount: 1,
    steps: [{ status: terminalStatus, outputSummary: '原工具执行结论',
      toolCall: { callId: call.callId, resultSummary: '原工具执行结论', finishedAt: expect.any(Number) } }],
    dispatches: [{ phase: 'settled', outcome: terminalStatus }],
  });
  expect(result).toMatchObject({ effectOutcome: returnedStatus, summary: { status: 'error', errorCode: 'AGENT_RESULT_DELIVERY_FAILED' } });
  expect(useAppStore.getState().agentTasks[0]).toMatchObject({ status: 'paused', steps: [{ status: terminalStatus }],
    dispatches: [{ phase: 'settled', outcome: terminalStatus }] });
  expect(execute).toHaveBeenCalledOnce();
  if (returnedStatus === 'success') {
    // 只恢复结算落盘时的快照，丢弃进程中其后全部交付更新，重放原call仍不能重新付费。
    const interrupted = durableSnapshots[0];
    useAppStore.setState({ agentTasks: [{ ...interrupted, status: 'running' }] });
    capture.mockRestore();
    const replay = await executeRegisteredAgentToolCall({ taskId: 'task-round', call,
      signal: new AbortController().signal, transitionTask: transitionAgentTask, waitForApproval: async () => ({ approved: true }) });
    expect(replay.summary).toMatchObject({ status: 'success', summary: expect.stringContaining('复用先前成功结果') });
    expect(execute).toHaveBeenCalledOnce();
    expect(useAppStore.getState().agentTasks[0].dispatches).toEqual(interrupted.dispatches);
  }
});

it('旧只读成功回执和本轮retryable错误不阻止只读重试', async () => {
  const execute = vi.fn()
    .mockResolvedValueOnce({ status: 'error', summary: '网络超时', modelContent: 'retry', retryable: true })
    .mockResolvedValueOnce({ status: 'success', summary: '读取完成', modelContent: 'done' });
  registerAgentTool({ id: 'read_retry_boundary', title: '读取', description: '读取', effect: 'read',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }, execute });
  useAppStore.getState().updateAgentTask('task-round', { dispatches: [{ id: 'old-read', kind: 'tool',
    toolId: 'read_retry_boundary', effect: 'read', stepId: 'missing-old-step', phase: 'settled', outcome: 'succeeded', preparedAt: 1 }] });
  const result = await executeRegisteredAgentToolCall({ taskId: 'task-round',
    call: { callId: 'read-again', toolId: 'read_retry_boundary', input: {} }, signal: new AbortController().signal,
    transitionTask: transitionAgentTask, waitForApproval: async () => ({ approved: true }) });
  expect(result.summary.status).toBe('success');
  expect(execute).toHaveBeenCalledTimes(2);
  expect(useAppStore.getState().agentTasks[0].steps[0]).toMatchObject({ status: 'succeeded', toolCall: { retryCount: 1 } });
  expect(useAppStore.getState().agentTasks[0].dispatches?.slice(-2).map((item) => item.outcome)).toEqual(['failed', 'succeeded']);
});

it('最小工具结算保存失败时暂停，不启动后续付费调用', async () => {
  const execute = vi.fn(async () => ({ status: 'success' as const, summary: '已生成', modelContent: 'done' }));
  registerAgentTool({ id: 'settlement_failure_boundary', title: '生成', description: '生成', effect: 'media_generation',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }, execute });
  const save = taskService.saveAgentTask;
  vi.spyOn(taskService, 'saveAgentTask').mockImplementation(async (task) => {
    if (task.dispatches?.some((item) => item.kind === 'tool' && item.phase === 'settled')) throw new Error('结算存储失败');
    await save(task);
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  arrangeCalls([{ callId: 'first-paid', toolId: 'settlement_failure_boundary', input: {} },
    { callId: 'next-paid', toolId: 'settlement_failure_boundary', input: {} }]);
  await expect(runRound()).rejects.toMatchObject({ code: 'AGENT_DURABILITY_FAILED' });
  expect(execute).toHaveBeenCalledOnce();
  expect(useAppStore.getState().agentTasks[0]).toMatchObject({ status: 'paused', pausedReason: 'durability_failed' });
});

it.each([false, true])('executes application settings without a project only under the closed allowlist (invalid %s)', async (invalid) => {
  const execute = vi.fn(async () => ({ status: 'success' as const, summary: 'preview', modelContent: 'preview' }));
  registerAgentTool({ id: 'provider_config_preview', title: 'Preview', description: 'Preview', effect: 'read',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }, execute });
  useAppStore.setState({ currentProjectId: null, agentTasks: [{ ...createTask(),
    projectId: MCP_SETTINGS_SCOPE_ID, conversationId: MCP_SETTINGS_CONVERSATION_ID,
    toolAllowlist: [...MCP_SETTINGS_TOOL_NAMES, ...(invalid ? ['canvas_update'] : [])],
  }] });
  const result = await executeRegisteredAgentToolCall({ taskId: 'task-round',
    call: { callId: 'preview', toolId: 'provider_config_preview', input: {} }, signal: new AbortController().signal,
    transitionTask: transitionAgentTask, waitForApproval: async () => ({ approved: true }),
  });
  expect(result.summary.status).toBe(invalid ? 'denied' : 'success');
  expect(execute).toHaveBeenCalledTimes(invalid ? 0 : 1);
});

it.each(['valid', 'wrong-conversation', 'extra-tool', 'no-allowlist'])('guards project navigation outside a canvas context (%s)', async (variant) => {
  const execute = vi.fn(async () => {
    useAppStore.setState({ currentProjectId: 'opened-project', historyIndex: 2 });
    return { status: 'success' as const, summary: 'opened', modelContent: 'opened' };
  });
  registerAgentTool({ id: 'project_open', title: 'Open', description: 'Open', effect: 'canvas_write',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }, execute });
  useAppStore.setState({ currentProjectId: null, agentTasks: [{ ...createTask(), projectId: MCP_SETTINGS_SCOPE_ID,
    conversationId: variant === 'wrong-conversation' ? 'forged' : MCP_SETTINGS_CONVERSATION_ID,
    toolAllowlist: variant === 'no-allowlist' ? undefined : [...MCP_GLOBAL_TOOL_NAMES, ...(variant === 'extra-tool' ? ['canvas_update'] : [])],
  }] });
  const result = await executeRegisteredAgentToolCall({ taskId: 'task-round',
    call: { callId: 'project-open', toolId: 'project_open', input: {} }, signal: new AbortController().signal,
    transitionTask: transitionAgentTask, waitForApproval: async () => ({ approved: true }),
  });
  expect(result.summary.status).toBe(variant === 'valid' ? 'success' : 'denied');
  expect(execute).toHaveBeenCalledTimes(variant === 'valid' ? 1 : 0);
  expect(useAppStore.getState().agentTasks[0].steps[0]?.toolCall?.canvasCheckpoint).toBeUndefined();
});

function runRound(
  controller = new AbortController(),
  callbacks: AgentRoundCallbacks = {},
  waitForApproval: () => Promise<AgentApprovalResolution> = async () => ({ approved: true }),
) {
  return executeAgentRound({
    taskId: 'task-round',
    signal: controller.signal,
    messages: [{ role: 'user', content: 'update canvas' }],
    fullText: '',
    totalToolResultChars: 0,
    callbacks,
    transitionTask: transitionAgentTask,
    waitForApproval,
  });
}

describe('新画布生成的助手调用身份', () => {
  it.each(['success', 'unknown'] as const)('真实子节点回执在 %s 结算后仍属于原调用', async (outcome) => {
    const state = useAppStore.getState();
    const projectScope = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'active-canvas',
      projectId: 'owner', projectEpoch: 1, canvasId: 'project-1', episodeId: null, canvasEpoch: 1,
      canvasRevision: state.getCurrentRevision() } as const;
    useAppStore.setState({ projectExecutionContext: projectScope });
    state.updateAgentTask('task-round', { projectScope });
    const operationId = crypto.randomUUID();
    let lateRecord: ((nodeId: string, operationId: string) => Promise<void>) | undefined;
    registerAgentTool({ id: 'canvas_run_nodes', title: '运行节点', description: '运行所选节点', effect: 'media_generation',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      execute: async ({ recordNativeNodeOperation }) => {
        if (!recordNativeNodeOperation) throw new Error('缺少当前助手调用的回执入口');
        lateRecord = recordNativeNodeOperation;
        await recordNativeNodeOperation('actual-replica', operationId);
        if (outcome === 'unknown') throw new Error('厂商结果未知');
        return { status: 'success', summary: '已生成', modelContent: '已生成' };
      } });
    arrangeCalls([{ toolId: 'canvas_run_nodes', callId: 'original-call', input: {} }]);
    if (outcome === 'unknown') await expect(runRound()).rejects.toThrow('厂商结果未知');
    else expect((await runRound()).outcome).toBe('continue');
    const task = useAppStore.getState().agentTasks[0];
    expect(task.steps[0].toolCall).toMatchObject({
      callId: 'original-call', nativeNodeOperations: [{ nodeId: 'actual-replica', operationId }],
    });
    const dispatch = task.dispatches?.find((entry) => entry.stepId === task.steps[0].id);
    expect(dispatch?.phase).toBe(outcome === 'unknown' ? 'outcome_unknown' : 'settled');
    await expect(lateRecord!('other-node', crypto.randomUUID())).rejects.toThrow();
    expect(useAppStore.getState().agentTasks[0].steps[0].toolCall?.nativeNodeOperations).toHaveLength(1);
  });
});

describe('分集任务收尾核验', () => {
  const episodes = [{ title: '重逢', outline: '两人在车站相遇' }, { title: '离别', outline: '列车驶出站台' }];
  const split = (callId: string, items = episodes): ProposedToolCall => ({
    callId, toolId: 'series_split_episodes', input: { episodes: items },
  });

  function arrangeDelivery(goal = '请在当前项目实际创建两个分集画布', mode: AgentMode = 'autonomous') {
    registerSeriesAgentTools();
    useAppStore.getState().updateAgentTask('task-round', { goal, mode, status: 'running' });
    useAppStore.getState().updateConversation('conversation-1', { agentMode: mode });
    // 每次只落地第一项，可以用真实分集工具同时覆盖完整与部分成功的回执。
    const addEpisodes = vi.fn(async (entries: Array<{ name?: string; outline?: string }>) => {
      const id = `episode-${entries[0].name}`;
      useAppStore.setState((state) => ({ projects: [...state.projects, { id, name: entries[0].name ?? id,
        episodeOutline: entries[0].outline, parentId: 'project-1', createdAt: 1, updatedAt: 1 }] }));
      return [id];
    });
    useAppStore.setState({ addEpisodes });
    const messages: AssistantModelMessage[] = [{ role: 'user', content: goal }];
    const deliveryRun: AgentDeliveryRun = { userUpdates: [], splitCallIds: new Set() };
    const onComplete = vi.fn(), onTextReset = vi.fn(), onDeliveryDraft = vi.fn<(draft: string) => void>();
    const waitForApproval = vi.fn(async () => ({ approved: true }));
    const signal = new AbortController().signal;
    let fullText = '', totalToolResultChars = 0;
    async function round(reply: string | ProposedToolCall, review?: { kind: 'answer' | 'episodes' | 'mixed'; expectedCount?: number },
      duringReview?: () => void) {
      streamAssistantReplyMock.mockImplementationOnce(async ({ onEvent }: StreamingCallOptions) => {
        if (typeof reply === 'string') onEvent({ type: 'text.delta', delta: reply });
        else onEvent({ type: 'tool.call.final', call: reply });
        onEvent({ type: 'done', finishReason: 'stop' });
      });
      if (review) streamAssistantReplyMock.mockImplementationOnce(async ({ tools, onEvent }: StreamingCallOptions) => {
        expect(tools).toEqual([]);
        duringReview?.();
        onEvent({ type: 'text.delta', delta: JSON.stringify(review) });
        onEvent({ type: 'done', finishReason: 'stop' });
      });
      const result = await executeAgentRound({ taskId: 'task-round', messages, signal, deliveryRun, fullText,
        totalToolResultChars, callbacks: { onComplete, onTextReset, onDeliveryDraft }, transitionTask: transitionAgentTask, waitForApproval });
      fullText = result.fullText;
      totalToolResultChars = result.totalToolResultChars;
      return result;
    }
    return { round, addEpisodes, onComplete, onTextReset, onDeliveryDraft, waitForApproval };
  }

  it.each(['direct', 'repair', 'mixed', 'correction', 'extra-refresh', 'removed-during-review'] as const)(
    '新画布建集后的只读收尾：%s', async (scenario) => {
      const { round, addEpisodes, onComplete } = arrangeDelivery(
        scenario === 'mixed' ? '请创建两集并另写一份宣传方案' : '请创建两集分集画布',
        scenario === 'repair' ? 'collaborative' : 'autonomous',
      );
      const state = useAppStore.getState();
      const original = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'original',
        projectId: 'series-owner', projectEpoch: 4, canvasId: 'project-1', episodeId: 'current-episode',
        canvasEpoch: 1, canvasRevision: state.getCurrentRevision() } as const;
      const active = { ...state.projects[0], parentId: original.projectId,
        nativeView: { projectId: original.projectId, episodeId: original.episodeId, canvasId: original.canvasId } };
      useAppStore.setState({ projects: [{ ...state.projects[0], id: original.projectId }, active], projectExecutionContext: original });
      state.updateAgentTask('task-round', { projectScope: original });
      addEpisodes.mockImplementationOnce(async (entries) => {
        useAppStore.setState({ projectExecutionContext: null, switchingProjectName: '正在更新分集' });
        const created = entries.map(({ name }, i) => ({ id: `new-${i}`, name: name!, parentId: original.projectId, createdAt: 1, updatedAt: 1 }));
        const next = { ...original, projectEpoch: original.projectEpoch + entries.length, runtimeEpoch: 'published' };
        useAppStore.setState((live) => ({ projects: [...live.projects, ...created], projectExecutionContext: next }));
        if (scenario === 'extra-refresh') useAppStore.setState({ projectExecutionContext: { ...next, runtimeEpoch: 'opened-again' } });
        useAppStore.setState({ switchingProjectName: null });
        if (scenario === 'correction') enqueueAgentInterjection('task-round', '先等等，我还需要修改宣传方案');
        return created.map(({ id }) => id);
      });
      const decision = { kind: scenario === 'mixed' ? 'mixed' as const : 'episodes' as const, expectedCount: 2 };
      openAgentInterjectionBuffer('task-round');
      try {
        if (scenario === 'repair') expect((await round('我接下来创建', decision)).outcome).toBe('continue');
        const result = await round(split('native-split'), scenario === 'repair' || scenario === 'extra-refresh' || scenario === 'correction'
          ? undefined : decision, scenario === 'removed-during-review' ? () => {
          useAppStore.setState((live) => ({ projects: live.projects.filter((project) => project.id !== 'new-0') }));
        } : undefined);
        if (scenario === 'direct' || scenario === 'repair') {
          expect(result).toMatchObject({ outcome: 'completed', fullText: expect.stringContaining('2 个分集') });
          expect(onComplete).toHaveBeenCalledOnce();
          expect(streamAssistantReplyMock).toHaveBeenCalledTimes(scenario === 'repair' ? 3 : 2);
        } else {
          expect(result.outcome).toBe(scenario === 'extra-refresh' ? 'continue' : 'paused');
          if (scenario === 'removed-during-review') expect(result.fullText).toContain('1 个分集');
          expect(onComplete).not.toHaveBeenCalled();
        }
        expect(addEpisodes).toHaveBeenCalledOnce();
        expect(useAppStore.getState().agentTasks[0].projectScope).toEqual(original);
      } finally { closeAgentInterjectionBuffer('task-round'); }
    },
  );

  it.each(['collaborative', 'autonomous'] as const)('在 %s 按原策略补做，使用实际创建回执结束', async (mode) => {
    const { round, addEpisodes, onComplete, onTextReset, waitForApproval } = arrangeDelivery('请帮我创建一个分集画布', mode);
    expect(await round('已经完成了', { kind: 'episodes', expectedCount: 1 })).toMatchObject({ outcome: 'continue', fullText: '' });
    expect(onTextReset).toHaveBeenCalledOnce();
    expect(onComplete).not.toHaveBeenCalled();
    expect(addEpisodes).not.toHaveBeenCalled();
    expect((await round(split('create-one', [episodes[0]]))).outcome).toBe('continue');
    expect(waitForApproval).toHaveBeenCalledTimes(mode === 'collaborative' ? 1 : 0);
    expect(addEpisodes).toHaveBeenCalledOnce();
    const final = await round('模型声称创建了九十集');
    expect(final.outcome).toBe('completed');
    expect(onComplete).toHaveBeenCalledWith(expect.stringContaining('1 个分集'));
    expect(final.fullText).not.toMatch(/九十|已经完成了/u);
    expect(streamAssistantReplyMock).toHaveBeenCalledTimes(4);
  });

  it('分集咨询保留原回复，没有创建或补做', async () => {
    const { round, addEpisodes, onComplete, onTextReset } = arrangeDelivery('怎样写分集大纲？只给建议');
    const advice = '每集先明确角色目标，再围绕一次选择推进剧情。';
    expect(await round(advice, { kind: 'answer' })).toMatchObject({ outcome: 'completed', fullText: advice });
    expect(onComplete).toHaveBeenCalledWith(advice);
    expect(onTextReset).not.toHaveBeenCalled();
    expect(addEpisodes).not.toHaveBeenCalled();
  });

  it('建集并另给文字建议时只补做一次建集，将前后两份草稿留给用户核实', async () => {
    const { round, addEpisodes, onComplete, onDeliveryDraft } = arrangeDelivery('请创建一个分集，并在回复中给出本集大纲和修改建议');
    const firstDraft = '我会建好分集。\n\n大纲：末班车到站时，两位主角第一次相遇。';
    const latestDraft = '修改建议：让车门合拢的声音打断对白。';
    expect(await round(firstDraft, { kind: 'mixed', expectedCount: 1 })).toMatchObject({ outcome: 'continue', fullText: '' });
    expect(addEpisodes).not.toHaveBeenCalled();
    expect((await round(split('mixed-repair', [episodes[0]]))).outcome).toBe('continue');
    const repair = streamAssistantReplyMock.mock.lastCall![0] as StreamingCallOptions;
    const repairWrites = repair.tools?.map((tool) => tool.function.name).filter((name) => getAgentTool(name)?.effect !== 'read');
    expect(repairWrites).toEqual(['series_split_episodes']);
    expect(addEpisodes).toHaveBeenCalledOnce();
    const final = await round(latestDraft);
    expect(final.outcome).toBe('paused');
    expect(useAppStore.getState().agentTasks[0]).toMatchObject({
      status: 'paused', pausedReason: 'delivery_unconfirmed', errorMessage: expect.stringContaining('1 个分集'),
    });
    const draft = onDeliveryDraft.mock.lastCall?.[0];
    expect(draft).toContain(firstDraft);
    expect(draft).toContain(latestDraft);
    expect(onComplete).not.toHaveBeenCalled();
    expect(streamAssistantReplyMock).toHaveBeenCalledTimes(4);
  });

  it('Plan 的创建请求只返回规划，不发起补做核验', async () => {
    const { round, addEpisodes, waitForApproval } = arrangeDelivery(undefined, 'plan');
    const plan = '建议先确定两集的主线，再拆分每集大纲。';
    expect(await round(plan)).toMatchObject({ outcome: 'completed', fullText: plan });
    expect(streamAssistantReplyMock).toHaveBeenCalledOnce();
    expect(waitForApproval).not.toHaveBeenCalled();
    expect(addEpisodes).not.toHaveBeenCalled();
  });

  it.each(['仅剩余项', '重复首项'] as const)('部分创建后校验原清单，补做提案为%s', async (variant) => {
    const { round, addEpisodes, onComplete } = arrangeDelivery();
    expect((await round(split('split-both'))).outcome).toBe('continue');
    expect((await round('两集都完成了', { kind: 'episodes', expectedCount: 2 })).outcome).toBe('continue');
    const valid = variant === '仅剩余项';
    const attempt = await round(split('repair', [episodes[valid ? 1 : 0]]));
    const final = attempt.outcome === 'continue' ? await round('两集都完成了') : attempt;
    expect(addEpisodes).toHaveBeenCalledTimes(valid ? 2 : 1);
    if (valid) {
      expect(addEpisodes).toHaveBeenLastCalledWith([{ name: '离别', outline: '列车驶出站台' }]);
      expect(final.outcome).toBe('completed');
      expect(onComplete).toHaveBeenCalledWith(expect.stringContaining('2 个分集'));
    } else {
      expect(final.outcome).toBe('paused');
      expect(onComplete).not.toHaveBeenCalled();
    }
  });

  it('模型还没回复完成就重提整批时，只保留第一次实际创建的分集', async () => {
    const { round, addEpisodes, onComplete } = arrangeDelivery();
    expect((await round(split('first-batch'))).outcome).toBe('continue');
    const second = await round(split('same-batch-new-call'));
    expect(second.outcome).toBe('paused');
    expect(addEpisodes).toHaveBeenCalledOnce();
    expect(useAppStore.getState().projects.filter((item) => item.parentId === 'project-1').map((item) => item.name)).toEqual(['重逢']);
    expect(onComplete).not.toHaveBeenCalled();
    expect(streamAssistantReplyMock).toHaveBeenCalledTimes(2);
  });

  it('恢复持久化的部分回执后，不能把新模型提出的尾项当作原执行段的补做授权', async () => {
    const { round, addEpisodes } = arrangeDelivery();
    await round(split('before-restart'));
    const saved = structuredClone(useAppStore.getState().agentTasks[0]);
    expect(saved.steps[0].toolCall?.episodeDelivery?.createdIds).toEqual(['episode-重逢']);
    useAppStore.setState({ agentTasks: [{ ...saved, status: 'running', resumeCount: 1 }] });
    arrangeCalls([split('after-restart', [episodes[1]])]);
    const resumed = await executeAgentRound({
      taskId: saved.id, signal: new AbortController().signal, messages: [{ role: 'user', content: saved.goal }],
      fullText: '', totalToolResultChars: 0, deliveryRun: { userUpdates: [], splitCallIds: new Set() },
      transitionTask: transitionAgentTask, waitForApproval: async () => ({ approved: true }),
    });
    expect(resumed.outcome).toBe('paused');
    expect(useAppStore.getState().agentTasks[0]).toMatchObject({ pausedReason: 'delivery_unconfirmed',
      errorMessage: expect.stringContaining('1 个分集') });
    expect(addEpisodes).toHaveBeenCalledOnce();
  });

  it('补做读取材料后收到“只给建议”，按新要求收尾并撤下原先的补写指令', async () => {
    const { round, addEpisodes, onComplete } = arrangeDelivery();
    const correction = '先别创建分集，只说这样拆是否合适。';
    openAgentInterjectionBuffer('task-round');
    try {
      const read = vi.fn(async () => {
        enqueueAgentInterjection('task-round', correction);
        return { status: 'success' as const, summary: '已读材料', modelContent: '两人相遇后离别。' };
      });
      registerAgentTool({ id: 'read_selected_material', title: '读取材料', description: '读取材料', effect: 'read',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false }, execute: read });
      await round('我会建好分集', { kind: 'episodes', expectedCount: 2 });
      expect((await round({ callId: 'read', toolId: 'read_selected_material', input: {} })).outcome).toBe('continue');
      const advice = '相遇和离别各有一次决定，适合作为两集的收尾。';
      expect(await round(advice, { kind: 'answer' })).toMatchObject({ outcome: 'completed', fullText: advice });
      expect(read).toHaveBeenCalledOnce();
      const review = streamAssistantReplyMock.mock.lastCall?.[0] as StreamingCallOptions;
      expect(JSON.parse(review.userMessage)).toMatchObject({ userUpdates: [correction] });
      const answer = streamAssistantReplyMock.mock.calls.at(-2)?.[0] as StreamingCallOptions;
      expect(answer.messages?.some((message) => message.role === 'system' && String(message.content).includes('尚无实际创建回执'))).toBe(false);
      expect(addEpisodes).not.toHaveBeenCalled();
      expect(onComplete).toHaveBeenCalledWith(advice);
    } finally {
      closeAgentInterjectionBuffer('task-round');
    }
  });

  it.each(['首次提案', '补做提案'] as const)('%s等待审批时用户取消建集，通过原审批也不会开始写入', async (proposal) => {
    const { round, addEpisodes, onComplete, waitForApproval } = arrangeDelivery('请创建一个分集', 'collaborative');
    const correction = '取消创建分集，只在回复里给建议。';
    openAgentInterjectionBuffer('task-round');
    try {
      if (proposal === '补做提案') {
        expect((await round('我来创建', { kind: 'episodes', expectedCount: 1 })).outcome).toBe('continue');
      }
      waitForApproval.mockImplementationOnce(async () => {
        expect(useAppStore.getState().agentTasks[0].status).toBe('waiting_approval');
        enqueueAgentInterjection('task-round', correction);
        return { approved: true };
      });
      expect((await round(split('stale-approval', [episodes[0]]))).outcome).toBe('continue');
      expect(waitForApproval).toHaveBeenCalledOnce();
      expect(addEpisodes).not.toHaveBeenCalled();
      const advice = '建议从两位主角上车前的选择开始写。';
      expect(await round(advice, { kind: 'answer' })).toMatchObject({ outcome: 'completed', fullText: advice });
      expect(onComplete).toHaveBeenCalledWith(advice);
      expect(addEpisodes).not.toHaveBeenCalled();
    } finally {
      closeAgentInterjectionBuffer('task-round');
    }
  });

  it.each(['用户拒绝', '原写入结果未知', '补做仍只承诺'] as const)('%s时暂停并保留已确认的数量', async (boundary) => {
    const { round, addEpisodes, onComplete, waitForApproval } = arrangeDelivery(undefined, 'collaborative');
    if (boundary === '用户拒绝') {
      waitForApproval.mockResolvedValueOnce({ approved: false });
      await round(split('denied'));
    } else if (boundary === '原写入结果未知') {
      useAppStore.getState().updateAgentTask('task-round', { dispatches: [{
        id: 'unknown', kind: 'tool', toolId: 'series_split_episodes', effect: 'canvas_write', preparedAt: 1, phase: 'outcome_unknown',
      }] });
    }
    const result = await round('我会创建两集', { kind: 'episodes', expectedCount: 2 });
    const final = boundary === '补做仍只承诺' ? await round('已经完成') : result;
    expect(final.outcome).toBe('paused');
    expect(useAppStore.getState().agentTasks[0]).toMatchObject({
      pausedReason: 'delivery_unconfirmed', errorCode: 'AGENT_DELIVERY_UNCONFIRMED', errorMessage: expect.stringContaining('0 个分集'),
    });
    expect(onComplete).not.toHaveBeenCalled();
    expect(addEpisodes).not.toHaveBeenCalled();
  });
});

it('ordinary tasks keep all tool receipts after exceeding former cumulative and segment limits', async () => {
  const execute = vi.fn(async () => ({ status: 'success' as const, summary: '读取完成', modelContent: 'done' }));
  registerAgentTool({ id: 'read_past_old_budget', title: '读取', description: '读取', effect: 'read',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }, execute });
  useAppStore.getState().updateAgentTask('task-round', {
    modelRounds: 60, toolCallCount: 120, resumeCount: 8,
    metrics: { ...DEFAULT_AGENT_TASK_METRICS, inputTokens: 1_500_000, outputTokens: 1 },
  });
  arrangeCalls([{ callId: 'read-a', toolId: 'read_past_old_budget', input: {} },
    { callId: 'read-b', toolId: 'read_past_old_budget', input: {} }]);
  const messages: AssistantModelMessage[] = [{ role: 'user', content: '继续完成当前任务' }];
  const result = await executeAgentRound({
    taskId: 'task-round', signal: new AbortController().signal, messages,
    fullText: '', totalToolResultChars: 200_000,
    transitionTask: transitionAgentTask, waitForApproval: async () => ({ approved: true }),
  });

  expect(result.outcome).toBe('continue');
  expect(result.totalToolResultChars).toBe(200_008);
  expect(execute).toHaveBeenCalledTimes(2);
  expect(messages.filter((message) => message.role === 'tool')).toEqual([
    expect.objectContaining({ tool_call_id: 'read-a' }),
    expect.objectContaining({ tool_call_id: 'read-b' }),
  ]);
  expect(useAppStore.getState().agentTasks[0]).toMatchObject({ modelRounds: 61, toolCallCount: 122, resumeCount: 8 });
});

it('keeps the configured model-round budget for readonly child tasks', async () => {
  useAppStore.getState().updateAgentTask('task-round', { parentTaskId: 'parent-1', modelRounds: 4 });

  expect((await runRound()).outcome).toBe('paused');
  expect(streamAssistantReplyMock).not.toHaveBeenCalled();
  expect(useAppStore.getState().agentTasks[0].pausedReason).toBe('model_round_budget_exhausted');
});

it('delivers a bounded receipt for every result in a large tool batch', async () => {
  vi.spyOn(resultService, 'captureAgentResult').mockResolvedValue({ modelContent: 'x'.repeat(12_000), truncated: false });
  registerAgentTool({ id: 'large_batch_read', title: '读取结果', description: '读取结果', effect: 'read',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    execute: async () => ({ status: 'success' as const, summary: '读取完成', modelContent: 'x'.repeat(12_000) }),
  });
  const calls = Array.from({ length: 20 }, (_, index) => ({ callId: `page-${index}`, toolId: 'large_batch_read', input: {} }));
  arrangeCalls(calls);
  const messages: AssistantModelMessage[] = [{ role: 'user', content: '按页读取' }];
  const result = await executeAgentRound({
    taskId: 'task-round', signal: new AbortController().signal, messages,
    fullText: '', totalToolResultChars: 200_000,
    transitionTask: transitionAgentTask, waitForApproval: async () => ({ approved: true }),
  });

  expect(result.outcome).toBe('continue');
  const receipts = messages.filter((message) => message.role === 'tool');
  expect(receipts).toHaveLength(calls.length);
  const contents = receipts.map((message) => {
    if (typeof message.content !== 'string') throw new Error('Tool receipt must contain serialized text');
    return JSON.parse(message.content);
  });
  expect(contents.every((value: { truncated: boolean }) => value.truncated)).toBe(true);
  expect(contents.reduce((total: number, value: { result: string }) => total + value.result.length, 0)).toBe(200_000);
  expect(result.totalToolResultChars).toBe(400_000);
});

it('preserves a full serialized result page and its next cursor beyond the preview limit', async () => {
  const page = { resultId: 'result-00000000-0000-0000-0000-000000000001',
    offset: 0, nextOffset: 12_000, totalChars: 24_000, text: '\\'.repeat(12_000), eof: false, untrusted: true };
  const pageContent = JSON.stringify(page);
  registerAgentTool({ id: 'agent_result_read', title: '读取结果', description: '读取结果', effect: 'read',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    execute: async () => ({ status: 'success' as const, summary: '已读取 0-12000 字', modelContent: pageContent, truncated: true }),
  });
  arrangeCalls([{ callId: 'read-full-page', toolId: 'agent_result_read', input: {} }]);
  const messages: AssistantModelMessage[] = [{ role: 'user', content: '继续读取结果' }];
  const result = await executeAgentRound({
    taskId: 'task-round', signal: new AbortController().signal, messages,
    fullText: '', totalToolResultChars: 200_000,
    transitionTask: transitionAgentTask, waitForApproval: async () => ({ approved: true }),
  });

  expect(result.outcome).toBe('continue');
  const receipt = messages.find((message) => message.role === 'tool');
  expect(receipt).toBeDefined();
  if (typeof receipt!.content !== 'string') throw new Error('Tool receipt must contain serialized text');
  const content = JSON.parse(receipt!.content).result;
  expect(content.length).toBeGreaterThan(12_000);
  expect(JSON.parse(content)).toEqual(page);
  expect(result.totalToolResultChars).toBe(200_000 + pageContent.length);
});

it('replays ordered Responses reasoning and function output across Agent rounds without persisting opaque context', async () => {
  const execute = vi.fn(async () => ({ status: 'success' as const, summary: '已读取', modelContent: '{"nodes":2}' }));
  registerAgentTool({ id: 'responses_read', title: 'Read', description: 'Read', effect: 'read',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }, execute });
  const output = [
    { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'opaque-round-context' },
    { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', phase: 'commentary',
      content: [{ type: 'output_text', text: '先读取', annotations: [] }] },
    { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'responses_read', arguments: '{}', status: 'completed' },
  ];
  streamAssistantReplyMock.mockImplementationOnce(async ({ onEvent }) => {
    onEvent({ type: 'text.delta', delta: '先读取' });
    onEvent({ type: 'responses.context', output });
    onEvent({ type: 'tool.call.final', call: { callId: 'call_1', toolId: 'responses_read', input: {} } });
    onEvent({ type: 'done', finishReason: 'stop' });
  });
  const messages: ChatApiMessage[] = [{ role: 'user', content: '读取画布' }];
  const controller = new AbortController();
  const params = { taskId: 'task-round', signal: controller.signal, messages, fullText: '', totalToolResultChars: 0,
    callbacks: {}, transitionTask: transitionAgentTask, waitForApproval: async () => ({ approved: true }) };
  await expect(executeAgentRound(params)).resolves.toMatchObject({ outcome: 'continue' });
  expect(execute).toHaveBeenCalledOnce();
  expect(JSON.stringify(useAppStore.getState().agentTasks)).not.toContain('opaque-round-context');
  expect(JSON.stringify(messages)).not.toContain('opaque-round-context');
  streamAssistantReplyMock.mockImplementationOnce(async ({ messages: nextMessages, onEvent }) => {
    const request = buildChatApiRequest({ protocol: 'openai-responses', apiKey: 'fixture',
      baseUrl: 'https://gateway.example/v1', model: 'configured-model', stream: true, messages: nextMessages });
    const body = JSON.parse(String(request.init.body));
    const reasoningIndex = body.input.findIndex((item: { type: string }) => item.type === 'reasoning');
    expect(body.input.slice(reasoningIndex, reasoningIndex + output.length)).toEqual(output);
    expect(body.input[reasoningIndex + output.length]).toMatchObject({ type: 'function_call_output', call_id: 'call_1' });
    onEvent({ type: 'text.delta', delta: '读取完成' });
    onEvent({ type: 'done', finishReason: 'stop' });
  });
  await expect(executeAgentRound(params)).resolves.toMatchObject({ outcome: 'completed' });
});

it.each(['plan', 'collaborative', 'autonomous'] as const)('Muse %s rounds complete ordinary answers with no offered or executed tools', async (mode) => {
  const actualStream = await vi.importActual<typeof import('../../../src/services/ai/assistantStream')>(
    '../../../src/services/ai/assistantStream',
  );
  resolveAssistantModelMock.mockImplementation(actualStream.resolveAssistantModel);
  useAppStore.setState((state) => ({ config: { ...state.config, assistantModelId: 'muse/muse-chat',
    generalModels: [], providers: { muse: { name: 'Muse', apiKey: '', catalogId: 'muse', selectedModels: [
      { id: 'muse-chat', name: 'Muse 问答', category: 'text', provider: 'muse', inputModalities: ['text', 'image'] },
    ] } },
  }, conversations: state.conversations.map((conversation) => ({ ...conversation, agentMode: mode })),
  agentTasks: state.agentTasks.map((task) => ({ ...task, mode })) }));
  expect(actualStream.resolveAssistantModel('project-1')).toMatchObject({ supportsTools: false, transport: 'muse-webview' });
  const execute = vi.fn(async () => ({ status: 'success' as const, summary: '读取完成', modelContent: '读取完成' }));
  registerAgentTool({ id: 'muse_read_boundary', title: '读取', description: '读取', effect: 'read',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }, execute });
  streamAssistantReplyMock.mockImplementation(async ({ tools, messages, onEvent }) => {
    expect(tools).toEqual([]);
    expect(messages).toEqual(expect.arrayContaining([expect.objectContaining({ role: 'system',
      content: expect.stringContaining('不能调用应用工具') })]));
    onEvent({ type: 'text.delta', delta: '普通问答回复' });
    onEvent({ type: 'done', finishReason: 'stop' });
    return '普通问答回复';
  });
  const onComplete = vi.fn();
  await expect(runRound(undefined, { onComplete })).resolves.toMatchObject({ outcome: 'completed', fullText: '普通问答回复' });
  expect(onComplete).toHaveBeenCalledWith('普通问答回复');
  expect(execute).not.toHaveBeenCalled();
  expect(useAppStore.getState().agentTasks[0].toolCallCount).toBe(0);
  expect(streamAssistantReplyMock).toHaveBeenCalledOnce();
});

function arrangeRead(beforeReturn: () => void | Promise<void>) {
  registerAgentTool({
    id: 'round_read_boundary',
    title: 'Read boundary',
    description: 'Read boundary',
    effect: 'read',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    execute: async () => {
      await beforeReturn();
      return { status: 'success', summary: 'read complete', modelContent: 'read complete' };
    },
  });
}

function nodePrompt(id: string) {
  return useAppStore.getState().nodes.find((node) => node.id === id)?.data.prompt;
}

function arrangeMedia(kind: 'image' | 'video' | 'audio' = 'image') {
  registerMediaAgentTools();
  useAppStore.setState((state) => ({
    config: {
      ...state.config,
      providers: { ...state.config.providers, audit: { name: 'Audit', baseUrl: 'https://example.invalid', apiKey: 'test-only-key' } },
      generalModels: [
        { id: `audit-${kind}`, name: 'Default', modelId: 'media-a', category: kind, providerConfigId: 'audit' },
        { id: 'audit-style', name: 'Style', description: 'cinematic', modelId: 'media-b', category: kind, providerConfigId: 'audit' },
      ],
    },
    projects: [{
      id: 'project-1', name: 'Audit', createdAt: 1, updatedAt: 1,
      settings: { defaultModels: { [kind]: `general/audit-${kind}` } },
    }],
  }));
  // 复用真实 schema、默认值解析和 authorize，只替换最终付费调用。
  return vi.spyOn(getAgentTool('media_generate')!, 'execute').mockResolvedValue({
    status: 'success', summary: 'generated', modelContent: 'generated',
  });
}

describe('agent round executor', () => {
  it.each([
    { entry: 'round', approved: true }, { entry: 'round', approved: false },
    { entry: 'registered', approved: true }, { entry: 'registered', approved: false },
  ] as const)('保留 $entry 入口的审批步骤、指纹与事件，批准=$approved', async ({ entry, approved }) => {
    const execute = vi.fn(async () => ({ status: 'success' as const, summary: 'done', modelContent: 'done' }));
    registerAgentTool<{ query: string }>({
      id: 'approval_parity', title: 'Approval parity', description: 'Approval parity', effect: 'file_write',
      inputSchema: { type: 'object', required: ['query'], additionalProperties: false, properties: { query: { type: 'string' } } },
      summarizeInput: ({ query }) => query,
      buildInputDisplay: ({ query }) => ({ fields: [{ label: '查询', value: query }] }), execute,
    });
    useAppStore.getState().updateConversation('conversation-1', { agentMode: 'collaborative' });
    transitionAgentTask('task-round', 'planning');
    const call = { callId: 'approval-call', toolId: 'approval_parity', input: { query: 'token-abcdefghijklmnop' } };
    const lifecycle = vi.fn<(event: Readonly<AgentLifecycleEvent>) => void>();
    const dispose = subscribeAgentLifecycle(lifecycle);
    const waitForApproval = vi.fn(async (approvalId: string) => {
      const task = useAppStore.getState().agentTasks[0], step = task.steps[0];
      expect(task.status).toBe('waiting_approval');
      expect(step).toMatchObject({ kind: 'approval', status: 'waiting_approval', approval: { id: approvalId, status: 'pending' } });
      expect(step.createdAt).toBe(step.updatedAt);
      expect(step.toolCall?.startedAt).toBe(step.createdAt);
      expect(step.toolCall?.inputSummary).toBe('[已脱敏密钥]');
      if (entry === 'round') expect(step.toolCall?.inputFingerprint).toEqual(expect.any(String));
      else expect(step.toolCall).not.toHaveProperty('inputFingerprint');
      return { approved };
    });
    try {
      if (entry === 'round') {
        arrangeCalls([call]);
        await runRound(undefined, {}, () => waitForApproval(useAppStore.getState().agentTasks[0].steps[0].approval!.id));
      } else await executeRegisteredAgentToolCall({ taskId: 'task-round', call, signal: new AbortController().signal,
        transitionTask: transitionAgentTask, waitForApproval });
      const task = useAppStore.getState().agentTasks[0], step = task.steps[0];
      expect(execute).toHaveBeenCalledTimes(approved ? 1 : 0);
      expect(waitForApproval).toHaveBeenCalledOnce();
      expect(task.metrics).toMatchObject({ policyAllowed: 0, policyDenied: 0, approvalCount: 1 });
      expect(step).toMatchObject({ status: approved ? 'succeeded' : 'skipped',
        approval: { status: approved ? 'approved' : 'rejected', resolvedAt: expect.any(Number) },
        toolCall: { inputDisplay: { fields: [{ label: '查询', value: '[已脱敏密钥]' }] } } });
      expect(task.events?.filter((event) => event.type === 'policy_decision' || event.type === 'approval_resolved')
        .map((event) => event.type)).toEqual(['policy_decision', 'approval_resolved']);
      expect(lifecycle.mock.calls.map(([event]) => event).filter((event) => event.type === 'approval.resolved'))
        .toEqual([expect.objectContaining({ taskId: task.id, approvalId: step.approval!.id, approved })]);
    } finally { dispose(); }
  });

  it.each([false, true])('pauses a truncated response without completing or executing tools (tools %s)', async (withTools) => {
    arrangeCanvas();
    const execute = vi.spyOn(getAgentTool('canvas_update_nodes')!, 'execute');
    streamAssistantReplyMock.mockImplementation(async ({ onEvent }) => {
      onEvent({ type: 'text.delta', delta: '还没说完的回答' });
      if (withTools) onEvent({ type: 'tool.call.final', call: {
        callId: 'truncated-write', toolId: 'canvas_update_nodes', input: { nodeIds: ['b'], prompt: 'must not execute' },
      } });
      onEvent({ type: 'done', finishReason: 'length' });
    });
    const onComplete = vi.fn();
    const waitForApproval = vi.fn();
    const result = await runRound(undefined, { onComplete }, waitForApproval);
    expect(result).toMatchObject({ outcome: 'paused', fullText: '还没说完的回答' });
    expect(execute).not.toHaveBeenCalled();
    expect(waitForApproval).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
    expect(nodePrompt('b')).toBe('initial');
    expect(useAppStore.getState().agentTasks[0]).toMatchObject({
      status: 'paused', pausedReason: 'model_output_truncated', errorCode: 'MODEL_OUTPUT_TRUNCATED', toolCallCount: 0,
    });
  });

  it.each(['canceled', 'error'] as const)('does not execute proposals after a %s terminal event', async (finishReason) => {
    arrangeCanvas();
    const execute = vi.spyOn(getAgentTool('canvas_update_nodes')!, 'execute');
    streamAssistantReplyMock.mockImplementation(async ({ onEvent }) => {
      onEvent({ type: 'tool.call.final', call: {
        callId: 'failed-write', toolId: 'canvas_update_nodes', input: { nodeIds: ['b'], prompt: 'must not execute' },
      } });
      onEvent({ type: 'done', finishReason });
    });
    const onComplete = vi.fn();
    await expect(runRound(undefined, { onComplete })).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
  });

  it.each(['paused', 'stopped'] as const)('does not execute queued writes after a task is %s during a read', async (status) => {
    arrangeCanvas();
    const controller = new AbortController();
    arrangeRead(() => {
      controller.abort();
      transitionAgentTask('task-round', status);
    });
    arrangeCalls([
      { callId: 'read-stop', toolId: 'round_read_boundary', input: {} },
      { callId: 'write-after-stop', toolId: 'canvas_update_nodes', input: { nodeIds: ['b'], prompt: 'too late' } },
    ]);

    await expect(runRound(controller)).rejects.toMatchObject({ name: 'AbortError' });
    expect(nodePrompt('b')).toBe('initial');
    expect(useAppStore.getState().agentTasks[0].status).toBe(status);
  });

  it('checks task state even when its caller has not aborted the signal', async () => {
    arrangeCanvas();
    arrangeRead(() => { transitionAgentTask('task-round', 'paused'); });
    arrangeCalls([
      { callId: 'read-pause', toolId: 'round_read_boundary', input: {} },
      { callId: 'write-after-pause', toolId: 'canvas_update_nodes', input: { nodeIds: ['b'], prompt: 'too late' } },
    ]);
    await expect(runRound()).rejects.toMatchObject({ name: 'AbortError' });
    expect(nodePrompt('b')).toBe('initial');
  });

  it.each(['plan', 'collaborative'] satisfies AgentMode[])('rechecks %s mode before executing queued writes', async (mode) => {
    arrangeCanvas();
    arrangeRead(() => useAppStore.getState().updateConversation('conversation-1', { agentMode: mode }));
    arrangeCalls([
      { callId: 'read-mode', toolId: 'round_read_boundary', input: {} },
      { callId: 'write-mode', toolId: 'canvas_update_nodes', input: { nodeIds: ['b'], prompt: 'not authorized' } },
    ]);
    const results: ToolResultSummary[] = [];
    await runRound(undefined, { onToolResult: (result) => results.push(result) });
    expect(nodePrompt('b')).toBe('initial');
    expect(results.at(-1)?.status).toBe('denied');
  });

  it('runs adjacent reads concurrently and lets a later read see the proposed write', async () => {
    arrangeCanvas();
    const task = useAppStore.getState().agentTasks[0];
    useAppStore.getState().updateAgentTask(task.id, { budget: { ...task.budget, maxParallelReadTools: 2 } });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const observed: Array<ReturnType<typeof nodePrompt>> = [];
    arrangeRead(async () => {
      observed.push(nodePrompt('a'));
      await gate;
    });
    arrangeCalls([
      { callId: 'before-1', toolId: 'round_read_boundary', input: {} },
      { callId: 'before-2', toolId: 'round_read_boundary', input: {} },
      { callId: 'write', toolId: 'canvas_update_nodes', input: { nodeIds: ['a'], prompt: 'updated' } },
      { callId: 'after', toolId: 'round_read_boundary', input: {} },
    ]);
    const round = runRound();
    try {
      await vi.waitFor(() => expect(observed).toHaveLength(2));
      expect(nodePrompt('a')).toBe('initial');
    } finally {
      release();
      await round;
    }
    expect(observed).toEqual(['initial', 'initial', 'updated']);
  });

  it('drains running reads and skips queued calls after a round-level error', async () => {
    arrangeCanvas();
    const task = useAppStore.getState().agentTasks[0];
    useAppStore.getState().updateAgentTask(task.id, { budget: { ...task.budget, maxParallelReadTools: 2 } });
    let finishFirst!: () => void;
    let finishSecond!: () => void;
    const first = new Promise<void>((resolve) => { finishFirst = resolve; });
    const second = new Promise<void>((resolve) => { finishSecond = resolve; });
    const read = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
      .mockReturnValueOnce(first).mockReturnValueOnce(second);
    arrangeRead(read);
    arrangeCalls([
      { callId: 'first', toolId: 'round_read_boundary', input: {} },
      { callId: 'second', toolId: 'round_read_boundary', input: {} },
      { callId: 'queued', toolId: 'round_read_boundary', input: {} },
      { callId: 'write', toolId: 'canvas_update_nodes', input: { nodeIds: ['a'], prompt: 'too late' } },
    ]);
    const failure = new Error('injected round callback failure');
    const onToolResult = vi.fn().mockImplementationOnce(() => { throw failure; });
    const onRejected = vi.fn();
    const round = runRound(undefined, { onToolResult }).catch(onRejected);
    try {
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
      finishFirst();
      await vi.waitFor(() => expect(onToolResult).toHaveBeenCalledOnce());
      expect(onRejected).not.toHaveBeenCalled();
    } finally {
      finishFirst();
      finishSecond();
      await round;
    }
    expect(onRejected).toHaveBeenCalledWith(failure);
    expect(onToolResult).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledTimes(2);
    expect(nodePrompt('a')).toBe('initial');
  });

  it('rejects the entire stale write batch without overwriting a user edit', async () => {
    arrangeCanvas();
    arrangeCalls([
      { callId: 'stale-a', toolId: 'canvas_update_nodes', input: { nodeIds: ['a'], prompt: 'stale A' } },
      { callId: 'stale-b', toolId: 'canvas_update_nodes', input: { nodeIds: ['b'], prompt: 'stale B' } },
    ], () => {
      useAppStore.getState().updateNodesDataBatch(['b'], { prompt: 'user B' });
      useAppStore.getState().incrementRevision();
    });
    await runRound();
    expect(nodePrompt('a')).toBe('initial');
    expect(nodePrompt('b')).toBe('user B');
    expect(useAppStore.getState().agentTasks[0].steps.map((step) => step.status))
      .toEqual(['failed', 'failed']);
  });

  it('does not absorb an edit made after one write returns into the next write baseline', async () => {
    arrangeCanvas();
    arrangeCalls([
      { callId: 'write-a', toolId: 'canvas_update_nodes', input: { nodeIds: ['a'], prompt: 'agent A' } },
      { callId: 'write-b', toolId: 'canvas_update_nodes', input: { nodeIds: ['b'], prompt: 'stale B' } },
    ]);
    await runRound(undefined, { onToolResult: (result) => {
      if (result.callId === 'write-a') {
        useAppStore.getState().updateNodesDataBatch(['b'], { prompt: 'user B' });
        useAppStore.getState().incrementRevision();
      }
    } });
    expect(nodePrompt('a')).toBe('agent A');
    expect(nodePrompt('b')).toBe('user B');
  });

  it.each([false, true])('keeps edits made during settlement outside the next write baseline (revision changes: %s)', async (bumpRevision) => {
    arrangeCanvas();
    arrangeCalls([
      { callId: 'write-a', toolId: 'canvas_update_nodes', input: { nodeIds: ['a'], prompt: 'agent A' } },
      { callId: 'write-b', toolId: 'canvas_update_nodes', input: { nodeIds: ['b'], prompt: 'stale B' } },
    ]);
    let expectedCheckpoint: { revisionAfter: number; historyIndexAfter: number } | undefined;
    const settle = durabilityService.settleAgentDispatch;
    vi.spyOn(durabilityService, 'settleAgentDispatch').mockImplementation(async (...args) => {
      if (args[3]?.toolStep?.toolCall?.callId === 'write-a') {
        await Promise.resolve();
        const state = useAppStore.getState();
        expectedCheckpoint = { revisionAfter: state.getCurrentRevision(), historyIndexAfter: state.historyIndex };
        state.updateNodesDataBatch(['b'], { prompt: 'user B' });
        if (bumpRevision) state.incrementRevision();
      }
      await settle(...args);
    });
    await runRound();
    expect(nodePrompt('a')).toBe('agent A');
    expect(nodePrompt('b')).toBe('user B');
    const [first, second] = useAppStore.getState().agentTasks[0].steps;
    expect(expectedCheckpoint).toBeDefined();
    expect(first.toolCall?.canvasCheckpoint).toMatchObject(expectedCheckpoint!);
    expect(second.errorCode).toBe('AGENT_CANVAS_REVISION_CHANGED');
  });

  it('cancels dependent writes after a preceding write fails without automatically retrying it', async () => {
    arrangeCanvas();
    const execute = vi.fn(async () => ({ status: 'error' as const, retryable: true, summary: 'write failed', modelContent: 'write failed' }));
    const read = vi.fn();
    arrangeRead(read);
    registerAgentTool({
      id: 'failed_write', title: 'Failed write', description: 'Failed write', effect: 'canvas_write',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false }, execute,
    });
    arrangeCalls([
      { callId: 'fail', toolId: 'failed_write', input: {} },
      { callId: 'inspect', toolId: 'round_read_boundary', input: {} },
      { callId: 'dependent', toolId: 'canvas_update_nodes', input: { nodeIds: ['b'], prompt: 'depends on failed write' } },
    ]);
    await runRound();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledOnce();
    expect(execute.mock.invocationCallOrder[0]).toBeLessThan(read.mock.invocationCallOrder[0]);
    expect(nodePrompt('b')).toBe('initial');
    expect(useAppStore.getState().agentTasks[0].steps.at(-1)?.errorCode).toBe('AGENT_WRITE_BATCH_ABORTED');
  });

  it('does not treat external canvas changes during a successful file operation as its own writes', async () => {
    arrangeCanvas();
    registerAgentTool({
      id: 'file_wait', title: 'File wait', description: 'File wait', effect: 'file_write',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => {
        useAppStore.getState().updateNodesDataBatch(['b'], { prompt: 'user B' });
        useAppStore.getState().incrementRevision();
        return { status: 'success', summary: 'file saved', modelContent: 'file saved' };
      },
    });
    arrangeCalls([
      { callId: 'file', toolId: 'file_wait', input: {} },
      { callId: 'stale-after-file', toolId: 'canvas_update_nodes', input: { nodeIds: ['b'], prompt: 'stale' } },
    ]);
    await runRound();
    expect(nodePrompt('b')).toBe('user B');
  });

  it('does not start the model for an already stopped task', async () => {
    transitionAgentTask('task-round', 'stopped');
    await expect(runRound()).rejects.toMatchObject({ name: 'AbortError' });
    expect(streamAssistantReplyMock).not.toHaveBeenCalled();
  });

  it('does not report a late model response as completed after cancellation', async () => {
    const controller = new AbortController();
    arrangeCalls([], () => controller.abort());
    const onComplete = vi.fn();
    await expect(runRound(controller, { onComplete })).rejects.toMatchObject({ name: 'AbortError' });
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('really regenerates the same node after its prompt changes within the task', async () => {
    arrangeCanvas();
    arrangeCalls([{ callId: 'generate-1', toolId: 'canvas_run_nodes', input: { nodeIds: ['b'] } }]);
    await runRound();
    arrangeCalls([{ callId: 'change-prompt', toolId: 'canvas_update_nodes', input: { nodeIds: ['b'], prompt: 'new prompt' } }]);
    await runRound();
    arrangeCalls([{ callId: 'generate-2', toolId: 'canvas_run_nodes', input: { nodeIds: ['b'] } }]);
    await runRound();
    expect(executeGenerationMock).toHaveBeenCalledTimes(2);
    expect(useAppStore.getState().agentTasks[0].steps.at(-1)?.outputSummary).not.toContain('复用');
  });

  it('distinguishes replay of one generation request from a new request with identical parameters', async () => {
    arrangeCanvas();
    arrangeCalls([{ callId: 'generation-original', toolId: 'canvas_run_nodes', input: { nodeIds: ['b'] } }]);
    await runRound();
    await runRound();
    expect(executeGenerationMock).toHaveBeenCalledTimes(1);
    arrangeCalls([{ callId: 'generation-new', toolId: 'canvas_run_nodes', input: { nodeIds: ['b'] } }]);
    await runRound();
    expect(executeGenerationMock).toHaveBeenCalledTimes(2);
  });

  it('allows two intentional relative moves with identical parameters', async () => {
    arrangeCanvas();
    arrangeCalls([{ callId: 'move-1', toolId: 'canvas_update_nodes', input: { nodeIds: ['b'], dx: 40 } }]);
    await runRound();
    arrangeCalls([{ callId: 'move-2', toolId: 'canvas_update_nodes', input: { nodeIds: ['b'], dx: 40 } }]);
    await runRound();
    expect(useAppStore.getState().nodes.find((node) => node.id === 'b')?.position.x).toBe(480);
  });

  it.each(['image', 'video', 'audio'] as const)('preserves a valid project default %s model in autonomous mode', async (kind) => {
    const execute = arrangeMedia(kind);
    arrangeCalls([{
      callId: 'media-default', toolId: 'media_generate',
      input: { kind, prompt: 'a cat', deliveryMode: 'chat', ...(kind === 'audio' ? { audioPurpose: 'music' } : {}) },
    }]);
    await runRound();
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ mode: 'autonomous' }), expect.objectContaining({ modelRef: `general/audit-${kind}` }));
  });

  it('preserves the actual autonomous model-routing result', async () => {
    const execute = arrangeMedia();
    useAppStore.setState((state) => ({
      projects: state.projects.map((project) => ({ ...project, settings: { ...project.settings, modelAutoRouting: true } })),
    }));
    arrangeCalls([{ callId: 'media-route', toolId: 'media_generate', input: { kind: 'image', prompt: 'cinematic', deliveryMode: 'chat' } }]);
    await runRound();
    expect(execute).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ modelRef: 'general/audit-style' }));
  });

  it.each(['selected', 'rejected', 'empty', 'unavailable'] as const)('rechecks the native model after approval: %s', async (choice) => {
    const execute = arrangeMedia();
    const state = useAppStore.getState();
    state.updateConversation('conversation-1', { agentMode: 'collaborative' });
    const projectScope = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'active-canvas',
      projectId: 'owner', projectEpoch: 1, canvasId: 'project-1', episodeId: null, canvasEpoch: 1,
      canvasRevision: state.getCurrentRevision() } as const;
    useAppStore.setState({ projectExecutionContext: projectScope });
    state.updateAgentTask('task-round', { projectScope });
    arrangeCalls([{ callId: 'choose-native', toolId: 'media_generate',
      input: { kind: 'image', prompt: 'a cat', deliveryMode: 'chat' } }]);
    const waitForApproval = vi.fn(async () => {
      expect(execute).not.toHaveBeenCalled();
      return { approved: choice !== 'rejected',
        inputValues: { modelRef: choice === 'empty' ? '' : choice === 'unavailable' ? 'general/missing' : 'general/audit-style' } };
    });
    const onApprovalRequired = vi.fn();
    await runRound(undefined, { onApprovalRequired }, waitForApproval);
    expect(onApprovalRequired).toHaveBeenCalledWith(expect.objectContaining({
      approval: expect.objectContaining({ inputRequest: { kind: 'media_model', mediaKind: 'image' } }),
    }));
    expect(waitForApproval).toHaveBeenCalledTimes(1);
    if (choice === 'selected') {
      expect(execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ mode: 'collaborative' }),
        expect.objectContaining({ modelRef: 'general/audit-style' }));
    } else expect(execute).not.toHaveBeenCalled();
  });

  it('still requires the user to choose a media model in collaborative mode', async () => {
    const execute = arrangeMedia();
    useAppStore.getState().updateConversation('conversation-1', { agentMode: 'collaborative' });
    arrangeCalls([{ callId: 'media-approval', toolId: 'media_generate', input: { kind: 'image', prompt: 'a cat', deliveryMode: 'chat' } }]);
    const waitForApproval = vi.fn(async () => ({ approved: true, inputValues: { modelRef: 'general/audit-style' } }));
    const onApprovalRequired = vi.fn();
    await runRound(undefined, { onApprovalRequired }, waitForApproval);
    expect(onApprovalRequired).toHaveBeenCalledWith(expect.objectContaining({
      approval: expect.objectContaining({ inputRequest: { kind: 'media_model', mediaKind: 'image' } }),
    }));
    expect(waitForApproval).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ mode: 'collaborative' }), expect.objectContaining({ modelRef: 'general/audit-style' }));
  });

  it.each([
    { entry: 'round', fields: {} },
    { entry: 'round', fields: { aspectRatio: '16:9', duration: 7 } },
    { entry: 'registered', fields: { resolution: '720p', generateAudio: false } },
  ])('omits only inherited video fields when approving a custom model via $entry with $fields', async ({ entry, fields }) => {
    const execute = arrangeMedia('video');
    useAppStore.getState().updateConversation('conversation-1', { agentMode: 'collaborative' });
    useAppStore.setState((state) => ({
      projects: state.projects.map((project) => ({ ...project, settings: {
        generation: { videoAspectRatio: '16:9', videoResolution: '1080p', videoDuration: 10 },
      } })),
    }));
    const input = { kind: 'video', prompt: 'a cat', deliveryMode: 'chat', ...fields };
    const call = { callId: 'video-approval', toolId: 'media_generate', input };
    const modelRef = 'general/audit-style';
    const waitForApproval = vi.fn(async () => ({ approved: true, inputValues: { modelRef } }));
    if (entry === 'round') {
      arrangeCalls([call]);
      await runRound(undefined, {}, waitForApproval);
    } else {
      transitionAgentTask('task-round', 'planning');
      await executeRegisteredAgentToolCall({ taskId: 'task-round', call, signal: new AbortController().signal,
        transitionTask: transitionAgentTask, waitForApproval });
    }
    expect(waitForApproval).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ mode: 'collaborative' }), { ...input, modelRef });
  });

  it('keeps the approved built-in video defaults even if project preferences change during approval', async () => {
    const execute = arrangeMedia('video');
    useAppStore.getState().updateConversation('conversation-1', { agentMode: 'collaborative' });
    useAppStore.setState((state) => ({
      config: { ...state.config, providers: { ...state.config.providers,
        volcengine: { name: 'Volcengine', apiKey: 'test-only-key', baseUrl: 'https://example.invalid' },
      } },
      projects: state.projects.map((project) => ({ ...project, settings: {
        generation: { videoAspectRatio: '16:9', videoResolution: '720p', videoDuration: 10 },
      } })),
    }));
    const input = { kind: 'video', prompt: 'a cat', deliveryMode: 'chat' };
    const modelRef = 'volcengine/doubao-seedance-2-5-260628';
    arrangeCalls([{ callId: 'video-builtin', toolId: 'media_generate', input }]);
    await runRound(undefined, {}, async () => {
      useAppStore.setState((state) => ({
        projects: state.projects.map((project) => ({ ...project, settings: {
          generation: { videoAspectRatio: '9:16', videoResolution: '480p', videoDuration: 5 },
        } })),
      }));
      return { approved: true, inputValues: { modelRef } };
    });
    expect(execute).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      ...input, modelRef, aspectRatio: '16:9', resolution: '720p', duration: 10,
    });
  });

  it('does not replace an unavailable default model with an arbitrary model', async () => {
    const execute = arrangeMedia();
    useAppStore.setState((state) => ({ projects: state.projects.map((project) => ({
      ...project, settings: { defaultModels: { image: 'general/missing' } },
    })) }));
    arrangeCalls([{ callId: 'media-missing', toolId: 'media_generate', input: { kind: 'image', prompt: 'a cat', deliveryMode: 'chat' } }]);
    const onToolResult = vi.fn();
    await runRound(undefined, { onToolResult });
    expect(execute).not.toHaveBeenCalled();
    expect(onToolResult).toHaveBeenCalledWith(expect.objectContaining({ status: 'denied' }));
  });

  it.each(['image', 'video', 'audio'] as const)('uses the user mention before the project %s default when the tool omits modelRef', async (kind) => {
    const execute = arrangeMedia(kind);
    useAppStore.getState().updateAgentTask('task-round', { goal: 'Generate @model{general/audit-style|Style}' });
    arrangeCalls([{
      callId: 'media-mentioned', toolId: 'media_generate',
      input: { kind, prompt: 'a cat', deliveryMode: 'chat', ...(kind === 'audio' ? { audioPurpose: 'speech' } : {}) },
    }]);
    await runRound();
    expect(execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ mode: 'autonomous' }),
      expect.objectContaining({ modelRef: 'general/audit-style', kind }));
  });

  it('does not auto-route an omitted modelRef away from the explicit model mention', async () => {
    const execute = arrangeMedia();
    useAppStore.getState().updateAgentTask('task-round', { goal: '@model{general/audit-image|Default} cinematic' });
    useAppStore.setState((state) => ({
      projects: state.projects.map((project) => ({ ...project, settings: { modelAutoRouting: true } })),
    }));
    arrangeCalls([{ callId: 'media-ranked', toolId: 'media_generate', input: { kind: 'image', prompt: 'cinematic', deliveryMode: 'chat' } }]);
    await runRound();
    expect(execute).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ modelRef: 'general/audit-image' }));
  });

  it('keeps collaborative approval for the mentioned model without asking for a replacement', async () => {
    const execute = arrangeMedia('video');
    useAppStore.getState().updateConversation('conversation-1', { agentMode: 'collaborative' });
    useAppStore.getState().updateAgentTask('task-round', { goal: 'Generate @model{general/audit-style|Style}' });
    arrangeCalls([{ callId: 'media-approval', toolId: 'media_generate', input: { kind: 'video', prompt: 'a cat', deliveryMode: 'chat' } }]);
    const waitForApproval = vi.fn(async () => ({ approved: true }));
    await runRound(undefined, {}, waitForApproval);
    expect(waitForApproval).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ mode: 'collaborative' }),
      expect.objectContaining({ modelRef: 'general/audit-style' }));
  });

  it('resolves a mentioned custom video model before applying any built-in dimensions', () => {
    arrangeMedia('video');
    useAppStore.getState().updateAgentTask('task-round', { goal: 'Generate @model{general/audit-style|Style}' });
    useAppStore.setState((state) => ({
      projects: state.projects.map((project) => ({ ...project, settings: {
        generation: { videoAspectRatio: '16:9', videoResolution: '1080p', videoDuration: 10 },
      } })),
    }));
    const result = prepareAgentToolCall({
      callId: 'custom-video', toolId: 'media_generate', input: { kind: 'video', prompt: 'a cat', deliveryMode: 'chat' },
    }, { taskId: 'task-round', projectId: 'project-1', conversationId: 'conversation-1', mode: 'autonomous' });
    expect(result.ok && result.prepared.input).toEqual({
      kind: 'video', prompt: 'a cat', deliveryMode: 'chat', modelRef: 'general/audit-style',
    });
  });

  it.each(['projectId', 'conversationId', 'taskId'] as const)('does not borrow a mention from another %s', (key) => {
    arrangeMedia();
    useAppStore.getState().updateAgentTask('task-round', { goal: 'Generate @model{general/audit-style|Style}' });
    const context = { taskId: 'task-round', projectId: 'project-1', conversationId: 'conversation-1', mode: 'autonomous' as const };
    const result = prepareAgentToolCall({
      callId: 'media-scope', toolId: 'media_generate', input: { kind: 'image', prompt: 'a cat', deliveryMode: 'chat' },
    }, { ...context, [key]: 'another' });
    expect(result.ok && result.prepared.input).toEqual({
      kind: 'image', prompt: 'a cat', deliveryMode: 'chat', ...(key === 'projectId' ? {} : { modelRef: 'general/audit-image' }),
    });
  });

  it('rejects a model that conflicts with the explicit model mention', async () => {
    const execute = arrangeMedia();
    useAppStore.getState().updateAgentTask('task-round', { goal: 'Generate @model{general/audit-style|Style}' });
    arrangeCalls([{
      callId: 'media-mismatch', toolId: 'media_generate',
      input: { kind: 'image', prompt: 'a cat', deliveryMode: 'chat', modelRef: 'general/audit-image' },
    }]);
    await runRound();
    expect(execute).not.toHaveBeenCalled();
  });

  it('runs one model round and returns a terminal response without owning the loop', async () => {
    streamAssistantReplyMock.mockImplementation(async ({ onEvent }) => {
      onEvent({ type: 'text.delta', delta: 'round complete' });
      onEvent({ type: 'usage', inputTokens: 7, outputTokens: 3 });
    });
    const onComplete = vi.fn();

    const result = await executeAgentRound({
      taskId: 'task-round',
      signal: new AbortController().signal,
      messages: [{ role: 'user', content: 'update canvas' }],
      fullText: '',
      totalToolResultChars: 0,
      callbacks: { onComplete },
      transitionTask: transitionAgentTask,
      waitForApproval: vi.fn(),
    });

    expect(result).toEqual({
      outcome: 'completed',
      fullText: 'round complete',
      totalToolResultChars: 0,
    });
    expect(onComplete).toHaveBeenCalledWith('round complete');
    expect(useAppStore.getState().agentTasks[0]).toMatchObject({
      status: 'planning',
      modelRounds: 1,
      metrics: { inputTokens: 7, outputTokens: 3 },
    });
  });

  it('persists the same structured displays for model-proposed tools', async () => {
    registerAgentTool<{ nodeId: string }>({
      id: 'round_display_test',
      title: 'Round display',
      description: 'Round display',
      effect: 'read',
      inputSchema: {
        type: 'object',
        required: ['nodeId'],
        additionalProperties: false,
        properties: { nodeId: { type: 'string', minLength: 1 } },
      },
      buildInputDisplay: (input) => ({
        fields: [{ label: '节点', value: input.nodeId }],
      }),
      execute: async () => ({
        status: 'success',
        summary: 'done',
        modelContent: 'done',
        display: { fields: [{ label: '状态', value: '完成' }] },
      }),
    });
    streamAssistantReplyMock.mockImplementation(async ({ onEvent }) => {
      onEvent({
        type: 'tool.call.final',
        call: {
          callId: 'call-round-display',
          toolId: 'round_display_test',
          input: { nodeId: 'node-1' },
        },
      });
    });

    const result = await executeAgentRound({
      taskId: 'task-round',
      signal: new AbortController().signal,
      messages: [{ role: 'user', content: 'update canvas' }],
      fullText: '',
      totalToolResultChars: 0,
      callbacks: {},
      transitionTask: transitionAgentTask,
      waitForApproval: vi.fn(),
    });

    expect(result.outcome).toBe('continue');
    expect(useAppStore.getState().agentTasks[0].steps[0].toolCall).toMatchObject({
      inputDisplay: { fields: [{ label: '节点', value: 'node-1' }] },
      resultDisplay: { fields: [{ label: '状态', value: '完成' }] },
    });
  });

  it('advances the write baseline so later writes in one round are not self-invalidated', async () => {
    const seen: Array<{ base?: number; current: number }> = [];
    registerAgentTool<{ index: number }>({
      id: 'round_write_test',
      title: 'Round write',
      description: 'Round write',
      effect: 'canvas_write',
      inputSchema: {
        type: 'object',
        required: ['index'],
        additionalProperties: false,
        properties: { index: { type: 'integer' } },
      },
      execute: async (context) => {
        seen.push({
          base: context.baseRevision,
          current: useAppStore.getState().getCurrentRevision(),
        });
        useAppStore.getState().incrementRevision();
        return { status: 'success', summary: 'done', modelContent: 'done' };
      },
    });
    streamAssistantReplyMock.mockImplementation(async ({ onEvent }) => {
      onEvent({
        type: 'tool.call.final',
        call: { callId: 'call-write-1', toolId: 'round_write_test', input: { index: 1 } },
      });
      onEvent({
        type: 'tool.call.final',
        call: { callId: 'call-write-2', toolId: 'round_write_test', input: { index: 2 } },
      });
    });

    await executeAgentRound({
      taskId: 'task-round',
      signal: new AbortController().signal,
      messages: [{ role: 'user', content: 'update canvas' }],
      fullText: '',
      totalToolResultChars: 0,
      callbacks: {},
      transitionTask: transitionAgentTask,
      waitForApproval: vi.fn(async () => ({ approved: true })),
    });

    expect(seen).toHaveLength(2);
    for (const entry of seen) expect(entry.base).toBe(entry.current);
    expect(seen[1].current).toBe(seen[0].current + 1);
  });
});
