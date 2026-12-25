/** canvas_run_nodes — MCP/Agent 取消与生成输入租约的委派边界。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Node } from '@xyflow/react';
import type { BaseNodeData } from '../../../src/types';
import type { GenerationLease, GenerationOptions, GenerationResult } from '../../../src/services/generationService';
import { useAppStore } from '../../../src/store/useAppStore';
import { registerCanvasAgentTools } from '../../../src/services/chat/tools/canvasTools';
import { clearAgentToolRegistryForTests, getAgentTool, prepareAgentToolCall, type AgentToolContext } from '../../../src/services/chat/toolRegistry';
import { evaluateAgentToolPolicy } from '../../../src/services/chat/policyEngine';
import * as operationProgress from '../../../src/services/mcp/mcpOperationService';
import { DEFAULT_AGENT_TASK_BUDGET, type AgentTask, type McpOperationUpdate } from '../../../src/types/agent';

const generate = vi.hoisted(() => vi.fn<(
  nodeId: string, overridePrompt?: string, postProcess?: unknown, passData?: BaseNodeData, lease?: GenerationLease, options?: GenerationOptions,
) => Promise<GenerationResult>>());
vi.mock('../../../src/services/generationService', async (original) => ({
  ...await original<typeof import('../../../src/services/generationService')>(), executeGeneration: generate,
}));

function node(id: string): Node<BaseNodeData> {
  return { id, type: 'ai-image', position: { x: 0, y: 0 }, data: {
    type: 'ai-image', label: id, prompt: `生成 ${id}`, status: 'idle',
  } };
}

function context(signal: AbortSignal): AgentToolContext {
  return { taskId: 'mcp-task', projectId: 'p', conversationId: 'mcp-control-p', mode: 'autonomous',
    baseRevision: useAppStore.getState().getCurrentRevision(), signal };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  clearAgentToolRegistryForTests();
  generate.mockReset().mockResolvedValue({ success: true });
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({ currentProjectId: 'p', projectLoadStatus: 'ready', nodes: [node('first'), node('second')], edges: [],
    showToast: vi.fn(), recordOutputHistory: vi.fn() });
  registerCanvasAgentTools();
});
afterEach(() => vi.restoreAllMocks());

function keyedTask() {
  const task: AgentTask = { id: 'mcp-task', projectId: 'p', conversationId: 'mcp-control-p', userMessageId: 'request-message',
    mode: 'autonomous', goal: '运行节点', status: 'running', steps: [], modelRounds: 0, toolCallCount: 1,
    budget: { ...DEFAULT_AGENT_TASK_BUDGET }, createdAt: 1, updatedAt: 1,
    mcpOperation: { version: 1, bindingId: 'operation-binding', projectId: 'p', keyDigest: 'a'.repeat(64), inputDigest: 'b'.repeat(64),
      toolId: 'canvas_run_nodes', effect: 'media_generation', phase: 'running', sequence: 1, createdAt: 1, updatedAt: 1 } };
  useAppStore.setState({ agentTasks: [task] });
  return vi.spyOn(operationProgress, 'recordMcpOperationProgress').mockImplementation(async (taskId, change) => {
    const current = useAppStore.getState().agentTasks.find((item) => item.id === taskId)!;
    useAppStore.getState().applyPersistedMcpOperation(taskId, { ...current.mcpOperation!, ...change,
      sequence: current.mcpOperation!.sequence + 1, updatedAt: Date.now() });
  });
}

function assistantRun(mode: AgentTask['mode'] = 'collaborative', selected = ['first']) {
  const projectScope = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'native-assistant',
    projectId: 'owner', projectEpoch: 1, canvasId: 'p', episodeId: null, canvasEpoch: 1, canvasRevision: 0 } as const;
  const task: AgentTask = { id: 'local-task', projectId: 'p', conversationId: 'ordinary-chat', projectScope,
    mode, goal: '运行所选节点', nativeRunSelectedNodeIds: selected, userMessageId: 'original',
    status: 'running', steps: [], modelRounds: 1, toolCallCount: 0, budget: { ...DEFAULT_AGENT_TASK_BUDGET }, createdAt: 1, updatedAt: 1 };
  useAppStore.setState((state) => ({ agentTasks: [task], projectExecutionContext: projectScope, selectedNodeIds: selected,
    nodes: state.nodes.map((item) => ({ ...item, data: { ...item.data, provider: 'general', model: 'general/image-a' } })),
    config: { ...state.config, providers: { 'test-connection': { name: '模型接口', baseUrl: 'https://unit.test/v1', apiKey: '' } },
      generalModels: ['image-a', 'image-b'].map((id) => ({ id, name: id, modelId: id, category: 'image' as const, providerConfigId: 'test-connection' })) },
    normalizeNativeMediaGenerationInputs: vi.fn(async () => ({ targetPatch: {}, nodePatches: new Map() })) }));
  const recordNativeNodeOperation = vi.fn(async (_nodeId: string, _operationId: string) => {});
  const ctx: AgentToolContext = { ...context(new AbortController().signal), taskId: task.id, conversationId: task.conversationId,
    mode, projectScope, recordNativeNodeOperation };
  const prepare = (input: Record<string, unknown> = { selected: true }) =>
    prepareAgentToolCall({ callId: 'call', toolId: 'canvas_run_nodes', input }, ctx);
  return { ctx, prepare, recordNativeNodeOperation };
}

describe('ordinary assistant selected media nodes', () => {
  it.each(['collaborative', 'autonomous'] as const)('uses the fixed %s policy and original node receipt', async (mode) => {
    const { ctx, prepare, recordNativeNodeOperation } = assistantRun(mode);
    const proposal = prepare();
    if (!proposal.ok) throw new Error(proposal.result.summary);
    const { definition, input } = proposal.prepared;
    expect(input).toEqual({ nodeIds: ['first'] });
    expect(evaluateAgentToolPolicy(definition, input, ctx).outcome).toBe(mode === 'collaborative' ? 'require_approval' : 'allow');
    expect(definition.buildInputDisplay?.(input, ctx)).toMatchObject({ fields: [{ label: 'first（first）', value: 'image-a（general/image-a）' }] });
    generate.mockImplementationOnce(async (id, _p, _post, _d, lease, options) => {
      await lease!.assertFresh();
      await options!.onNativeOperationPrepared!(id, 'original-operation');
      options!.onNativeResultCommitted!('original-operation', 1);
      return { success: true };
    });
    const result = await definition.execute(ctx, input);
    expect(result.status).toBe('success');
    expect(JSON.parse(result.modelContent).items).toEqual([{ nodeId: 'first', status: 'succeeded' }]);
    expect(recordNativeNodeOperation).toHaveBeenCalledWith('first', 'original-operation');
  });

  it('rejects explicit targets outside the selection, later agent selections, and tasks without the initial selection', () => {
    const { prepare } = assistantRun();
    expect(prepare({ nodeIds: [] }).ok).toBe(false);
    expect(prepare({ displayIds: [] }).ok).toBe(false);
    expect(prepare({ nodeIds: ['first', 'second'] }).ok).toBe(false);
    useAppStore.setState({ selectedNodeIds: ['second'] });
    expect(prepare().ok).toBe(false);
    useAppStore.setState((state) => ({ selectedNodeIds: ['first'], agentTasks: state.agentTasks.map((task) => ({ ...task, nativeRunSelectedNodeIds: undefined })) }));
    expect(prepare().ok).toBe(false);
    expect(generate).not.toHaveBeenCalled();
  });

  it.each(['selection', 'model', 'connected source', 'provider', 'new instruction'] as const)('rejects a changed %s after approval', async (change) => {
    const { ctx, prepare } = assistantRun();
    useAppStore.setState({ edges: [{ id: 'reference', source: 'second', target: 'first' }] });
    const proposal = prepare();
    if (!proposal.ok) throw new Error(proposal.result.summary);
    const state = useAppStore.getState();
    if (change === 'selection') useAppStore.setState({ selectedNodeIds: ['second'] });
    if (change === 'model') state.updateNodeDataTransient('first', { model: 'general/image-b' });
    if (change === 'connected source') state.updateNodeDataTransient('second', { imageUrl: 'changed-image' });
    if (change === 'provider') useAppStore.setState({ config: { ...state.config, providers: {} } });
    if (change === 'new instruction') useAppStore.setState({ messages: [{ id: 'pause', conversationId: ctx.conversationId,
      agentTaskId: ctx.taskId, role: 'user', content: '先别运行', status: 'done', timestamp: 2 }] });
    const { definition, input } = proposal.prepared;
    expect(evaluateAgentToolPolicy(definition, input, ctx).outcome).toBe('deny');
    await expect(definition.execute(ctx, input)).rejects.toThrow();
    expect(generate).not.toHaveBeenCalled();
  });

  it('uses the most recent explicit model from this task and conversation', () => {
    const { ctx, prepare } = assistantRun();
    const instruction = { id: 'change-model', conversationId: ctx.conversationId, agentTaskId: ctx.taskId,
      role: 'user' as const, content: '@model{general/image-b}', status: 'done' as const, timestamp: 2 };
    useAppStore.setState({ messages: [instruction] });
    expect(prepare().ok).toBe(false);
    useAppStore.setState({ messages: [{ ...instruction, agentTaskId: 'other-task' }] });
    expect(prepare().ok).toBe(true);
    useAppStore.setState({ messages: [{ ...instruction, conversationId: 'other-chat' }] });
    expect(prepare().ok).toBe(true);
  });

  it('requires host binding even with a valid proposal', async () => {
    const { ctx, prepare } = assistantRun();
    const proposal = prepare();
    if (!proposal.ok) throw new Error(proposal.result.summary);
    await expect(proposal.prepared.definition.execute({ ...ctx, recordNativeNodeOperation: undefined }, proposal.prepared.input))
      .rejects.toThrow('原生回执绑定');
    expect(generate).not.toHaveBeenCalled();
  });

  it('checks connected inputs before a sequential image batch can be approved', () => {
    const { prepare } = assistantRun();
    useAppStore.getState().updateNodeDataTransient('first', { batchCount: 2 });
    expect(prepare().ok).toBe(true);
    useAppStore.setState({ edges: [{ id: 'reference', source: 'second', target: 'first' }] });
    expect(prepare().ok).toBe(false);
    useAppStore.getState().updateNodeDataTransient('first', { batchCount: 1 });
    expect(prepare().ok).toBe(true);
    expect(generate).not.toHaveBeenCalled();
  });

  it.each(['unconfirmed success', 'wrong receipt', 'original pending', 'partial batch'] as const)('stops the batch on %s', async (outcome) => {
    const { ctx, prepare } = assistantRun('autonomous', ['first', 'second']);
    const proposal = prepare();
    if (!proposal.ok) throw new Error(proposal.result.summary);
    generate.mockImplementation(async (id, _p, _post, _d, _lease, options) => {
      if (outcome === 'unconfirmed success') return { success: true };
      await options!.onNativeOperationPrepared!(id, id);
      if (outcome === 'wrong receipt') {
        options!.onNativeResultCommitted!('another-operation', 1);
        return { success: true };
      }
      if (outcome === 'partial batch' && id === 'first') {
        options!.onNativeResultCommitted!(id, 1);
        return { success: true };
      }
      return { success: false, recovery: { state: 'unknown', nativeOperationId: id } };
    });
    const result = await proposal.prepared.definition.execute(ctx, proposal.prepared.input);
    expect(result).toMatchObject({ status: 'error', retryable: false, errorCode: 'CANVAS_NODE_RESULT_UNCONFIRMED' });
    expect(JSON.parse(result.modelContent).items.map((item: { status: string }) => item.status)).toEqual(
      outcome === 'partial batch' ? ['succeeded', 'unknown'] : ['unknown', 'not_started']);
    expect(generate.mock.calls).toHaveLength(outcome === 'partial batch' ? 2 : 1);
  });
});

describe('keyed canvas_run_nodes progress', () => {
  it('records a pending native result as unconfirmed', async () => {
    const progress = keyedTask();
    generate.mockResolvedValueOnce({ success: false, recovery: { state: 'delivery_pending', nativeOperationId: 'native-1' } });
    const result = await getAgentTool('canvas_run_nodes')!.execute(context(new AbortController().signal), { nodeIds: ['first'] });
    const items = [{ nodeId: 'first', status: 'unknown', errorCode: 'CANVAS_NODE_RESULT_UNCONFIRMED' }];
    expect(JSON.parse(result.modelContent).items).toEqual(items);
    expect(progress).toHaveBeenLastCalledWith('mcp-task', expect.objectContaining({ items }));
  });

  it('native failure classification never reads or modifies a damaged legacy queue', async () => {
    keyedTask();
    useAppStore.setState({ projectExecutionContext: { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'new',
      projectId: 'owner', projectEpoch: 1, canvasId: 'p', episodeId: null, canvasEpoch: 1, canvasRevision: 0 },
      normalizeNativeMediaGenerationInputs: vi.fn(async () => ({ targetPatch: {}, nodePatches: new Map() })) });
    generate.mockResolvedValueOnce({ success: false, message: '明确拒绝' });
    localStorage.setItem('ai_canvas_pending_tasks', '{invalid-json');
    try {
      const result = await getAgentTool('canvas_run_nodes')!.execute(context(new AbortController().signal), { nodeIds: ['first'] });
      expect(JSON.parse(result.modelContent).items).toEqual([
        { nodeId: 'first', status: 'failed', errorCode: 'CANVAS_NODE_GENERATION_FAILED' },
      ]);
      expect(generate).toHaveBeenCalledOnce();
      expect(localStorage.getItem('ai_canvas_pending_tasks')).toBe('{invalid-json');
    } finally { localStorage.removeItem('ai_canvas_pending_tasks'); }
  });

  it('stops a native run when the same canvas reopens with another runtime epoch', async () => {
    keyedTask();
    const nativeContext = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'first-open',
      projectId: 'owner', projectEpoch: 1, canvasId: 'p', episodeId: null, canvasEpoch: 1, canvasRevision: 0 } as const;
    useAppStore.setState({ projectExecutionContext: nativeContext,
      normalizeNativeMediaGenerationInputs: vi.fn(async () => ({ targetPatch: {}, nodePatches: new Map() })) });
    generate.mockImplementationOnce(async (_nodeId, _prompt, _postProcess, _data, lease) => {
      useAppStore.setState({ projectExecutionContext: { ...nativeContext, runtimeEpoch: 'reopened' } });
      expect(() => lease!.assertFresh()).toThrow('已变化');
      return { success: false };
    });

    const result = await getAgentTool('canvas_run_nodes')!.execute(context(new AbortController().signal), { nodeIds: ['first', 'second'] });
    const payload = JSON.parse(result.modelContent);
    expect(result).toMatchObject({ status: 'error', errorCode: 'CANVAS_RUN_INTERRUPTED' });
    expect(payload.items).toEqual([
      { nodeId: 'first', status: 'unknown', errorCode: 'CANVAS_NODE_RESULT_UNCONFIRMED' }, { nodeId: 'second', status: 'not_started' },
    ]);
    expect(payload).not.toHaveProperty('revision');
    expect(generate).toHaveBeenCalledOnce();
  });

  it('retains completed, interrupted and unstarted nodes after cancellation without submitting the rest', async () => {
    const progress = keyedTask();
    useAppStore.setState((state) => ({ nodes: [...state.nodes, node('third')] }));
    const controller = new AbortController();
    const second = deferred<GenerationResult>();
    generate.mockImplementation(async (nodeId) => nodeId === 'second' ? second.promise : { success: true });
    const pending = getAgentTool('canvas_run_nodes')!.execute(context(controller.signal), { nodeIds: ['first', 'second', 'third'] });
    await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(2));
    controller.abort();
    second.resolve({ success: false, message: '本地跟踪已停止' });
    const result = await pending;
    expect(result).toMatchObject({ status: 'error', errorCode: 'CANVAS_RUN_INTERRUPTED' });
    expect(JSON.parse(result.modelContent).items).toEqual([
      { nodeId: 'first', status: 'succeeded' },
      { nodeId: 'second', status: 'unknown', errorCode: 'CANVAS_NODE_RESULT_UNCONFIRMED' },
      { nodeId: 'third', status: 'not_started' },
    ]);
    expect(progress).toHaveBeenLastCalledWith('mcp-task', expect.objectContaining({ phase: 'partial' }));
    expect(useAppStore.getState().agentTasks[0].mcpOperation?.items).toEqual(JSON.parse(result.modelContent).items);
    expect(generate.mock.calls.map(([nodeId]) => nodeId)).toEqual(['first', 'second']);
  });

  it.each(['persist-failed', 'prompt-changed'] as const)('does not call a node after its started journal %s', async (change) => {
    const progress = keyedTask();
    progress.mockImplementation(async (_taskId, update) => {
      if (!update.items?.some((item) => item.status === 'started')) return;
      if (change === 'persist-failed') throw new Error('receipt unavailable');
      useAppStore.getState().updateNodeDataTransient('first', { prompt: 'new-user-draft' });
    });
    const result = await getAgentTool('canvas_run_nodes')!.execute(context(new AbortController().signal), { nodeIds: ['first', 'second'] });
    expect(result).toMatchObject({ status: 'error', errorCode: 'CANVAS_RUN_INTERRUPTED' });
    expect(generate).not.toHaveBeenCalled();
    expect(JSON.parse(result.modelContent).items).toEqual([
      { nodeId: 'first', status: 'failed', errorCode: 'CANVAS_NODE_NOT_STARTED' }, { nodeId: 'second', status: 'not_started' },
    ]);
  });

  it('stops after a completed node when journaling its result fails, preserving the local completed result', async () => {
    const progress = keyedTask();
    const mirror = progress.getMockImplementation()!;
    let failed = false;
    progress.mockImplementation(async (taskId, update: McpOperationUpdate) => {
      if (!failed && update.items?.[0]?.status === 'succeeded') { failed = true; throw new Error('receipt unavailable'); }
      await mirror(taskId, update);
    });
    const result = await getAgentTool('canvas_run_nodes')!.execute(context(new AbortController().signal), { nodeIds: ['first', 'second'] });
    expect(result).toMatchObject({ status: 'error', errorCode: 'CANVAS_RUN_INTERRUPTED' });
    expect(JSON.parse(result.modelContent).items).toEqual([{ nodeId: 'first', status: 'succeeded' }, { nodeId: 'second', status: 'not_started' }]);
    expect(useAppStore.getState().agentTasks[0].mcpOperation?.revisionAfter).toBe(JSON.parse(result.modelContent).revision);
    expect(generate).toHaveBeenCalledOnce();
  });

  it('keeps the old project identity and omits the new project revision after switching projects', async () => {
    keyedTask();
    const response = deferred<GenerationResult>();
    generate.mockReturnValueOnce(response.promise);
    const pending = getAgentTool('canvas_run_nodes')!.execute(context(new AbortController().signal), { nodeIds: ['first', 'second'] });
    await vi.waitFor(() => expect(generate).toHaveBeenCalledOnce());
    useAppStore.setState({ currentProjectId: 'other-project', canvasRevision: 999 });
    response.resolve({ success: false });
    const result = await pending;
    expect(JSON.parse(result.modelContent)).toMatchObject({ projectId: 'p' });
    expect(JSON.parse(result.modelContent)).not.toHaveProperty('revision');
    expect(generate).toHaveBeenCalledOnce();
  });

  it('reports an invalidated paid lease as unknown even when the signal remains active and no recovery task exists', async () => {
    keyedTask();
    const controller = new AbortController();
    generate.mockImplementation(async (nodeId, _prompt, _process, _data, lease) => {
      useAppStore.getState().updateNodeDataTransient(nodeId, { prompt: 'new-user-draft' });
      try { await lease!.assertFresh(); } catch { /* delegate reports its cancelled execution */ }
      return { success: false, message: '任务已取消' };
    });
    const result = await getAgentTool('canvas_run_nodes')!.execute(context(controller.signal), { nodeIds: ['first', 'second'] });
    expect(controller.signal.aborted).toBe(false);
    expect(JSON.parse(result.modelContent).items).toEqual([
      { nodeId: 'first', status: 'unknown', errorCode: 'CANVAS_NODE_RESULT_UNCONFIRMED' }, { nodeId: 'second', status: 'not_started' },
    ]);
    expect(generate).toHaveBeenCalledOnce();
  });

  it('records the completed result revision before a post-result journal wait can be cancelled', async () => {
    const progress = keyedTask();
    const mirror = progress.getMockImplementation()!;
    const controller = new AbortController();
    const initialRevision = useAppStore.getState().getCurrentRevision();
    progress.mockImplementation(async (taskId, update) => {
      if (update.items?.[0]?.status === 'succeeded' && update.phase === undefined) {
        expect(useAppStore.getState().getCurrentRevision()).toBe(initialRevision + 1);
        expect(update.revisionAfter).toBe(initialRevision + 1);
        controller.abort();
      }
      await mirror(taskId, update);
    });
    const result = await getAgentTool('canvas_run_nodes')!.execute(context(controller.signal), { nodeIds: ['first', 'second'] });
    expect(result).toMatchObject({ status: 'error', errorCode: 'CANVAS_RUN_INTERRUPTED' });
    expect(JSON.parse(result.modelContent)).toMatchObject({ revision: initialRevision + 1,
      items: [{ nodeId: 'first', status: 'succeeded' }, { nodeId: 'second', status: 'not_started' }] });
    expect(useAppStore.getState().agentTasks[0].mcpOperation?.revisionAfter).toBe(initialRevision + 1);
    expect(generate).toHaveBeenCalledOnce();
  });

  it('does not journal ordinary no-key Agent generation', async () => {
    const progress = vi.spyOn(operationProgress, 'recordMcpOperationProgress');
    expect((await getAgentTool('canvas_run_nodes')!.execute(context(new AbortController().signal), { nodeIds: ['first', 'second'] })).status).toBe('success');
    expect(progress).not.toHaveBeenCalled();
  });
});

describe('canvas_run_nodes 生成租约', () => {
  it('把取消信号传给正在运行的节点，并停止提交后续节点', async () => {
    const controller = new AbortController();
    const response = deferred<GenerationResult>();
    generate.mockReturnValueOnce(response.promise);
    const pending = getAgentTool('canvas_run_nodes')!.execute(context(controller.signal), { nodeIds: ['first', 'second'] });
    const settled = pending.catch(() => undefined);
    await vi.waitFor(() => expect(generate).toHaveBeenCalledOnce());
    const lease = generate.mock.calls[0][4];
    expect(lease?.signal).toBe(controller.signal);
    controller.abort();
    expect(lease?.signal?.aborted).toBe(true);
    response.resolve({ success: false, message: '任务已取消' });
    await settled;
    expect(generate).toHaveBeenCalledOnce();
  });

  it.each(['project', 'prompt', 'model', 'workflowInputs'] as const)('%s 变化使原节点租约失效', async (change) => {
    const controller = new AbortController();
    const response = deferred<GenerationResult>();
    generate.mockReturnValueOnce(response.promise);
    const pending = getAgentTool('canvas_run_nodes')!.execute(context(controller.signal), { nodeIds: ['first'] });
    const settled = pending.catch(() => undefined);
    await vi.waitFor(() => expect(generate).toHaveBeenCalledOnce());
    const lease = generate.mock.calls[0][4];
    expect(lease).toBeDefined();
    if (change === 'project') useAppStore.setState({ currentProjectId: 'other' });
    else useAppStore.setState((state) => ({ nodes: state.nodes.map((entry) => entry.id !== 'first' ? entry : {
      ...entry, data: { ...entry.data, [change]: change === 'workflowInputs' ? { prompt: '新输入' } : '新输入' },
    }) }));
    await expect(Promise.resolve().then(() => lease!.assertFresh())).rejects.toThrow();
    response.resolve({ success: false, message: '任务已取消' });
    await settled;
  });

  it('生成的状态更新及前一个节点自身增加 revision 不使后续节点租约失效', async () => {
    const controller = new AbortController();
    generate.mockImplementation(async (nodeId, _prompt, _postProcess, _data, lease) => {
      expect(lease).toBeDefined();
      await lease!.assertFresh();
      useAppStore.getState().updateNodeDataTransient(nodeId, { status: 'loading', mediaTaskStage: 'querying' });
      await lease!.assertFresh();
      useAppStore.getState().updateNodeDataTransient(nodeId, { imageUrl: `saved-${nodeId}.png`, status: 'success' });
      return { success: true };
    });
    const result = await getAgentTool('canvas_run_nodes')!.execute(context(controller.signal), { nodeIds: ['first', 'second'] });
    expect(generate.mock.calls.map(([nodeId]) => nodeId)).toEqual(['first', 'second']);
    expect(JSON.parse(result.modelContent).results.map((entry: { status: string }) => entry.status)).toEqual(['success', 'success']);
  });

  it('等待期间后续节点的原始输入变化时不提交该节点', async () => {
    const controller = new AbortController();
    const response = deferred<GenerationResult>();
    generate.mockReturnValueOnce(response.promise);
    const pending = getAgentTool('canvas_run_nodes')!.execute(context(controller.signal), { nodeIds: ['first', 'second'] });
    const settled = pending.catch(() => undefined);
    await vi.waitFor(() => expect(generate).toHaveBeenCalledOnce());
    useAppStore.getState().updateNodeDataTransient('second', { prompt: '改为新任务' });
    response.resolve({ success: true });
    await settled;
    expect(generate).toHaveBeenCalledOnce();
  });
});
