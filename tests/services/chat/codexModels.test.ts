import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../../src/store/useAppStore';
import type { ExternalAgentRequest } from '../../../src/types/externalAgent';
import { resetAgentSchedulerForTests } from '../../../src/services/chat/agentScheduler';
import { loadProjectConversations } from '../../../src/services/chat/chatHistoryService';
import { createDetachedChatSyncController, executeManagedChatOperation, handleDetachedChatAction } from '../../../src/services/chat/detachedChatSyncController';
import { beginChatWindowSession, endChatWindowSession, type ChatStateSync } from '../../../src/services/chat/chatWindowService';
import { normalizeExecutionSelection } from '../../../src/services/chat/teams/teamProfileService';
import { executeCodexAppServer } from '../../../src/services/chat/externalAgents/codexAppServerAdapter';
import {
  getExternalAgentCatalog, getExternalAgentStatus, readExternalAgentCatalog, subscribeExternalAgentCatalog, updateCodexAccount,
} from '../../../src/services/chat/externalAgents/externalAgentRegistry';

const bridge = vi.hoisted(() => ({ invoke: vi.fn(), save: vi.fn(), load: vi.fn() }));
vi.mock('@tauri-apps/api/core', async (original) => ({
  ...await original<typeof import('@tauri-apps/api/core')>(),
  invoke: bridge.invoke, Channel: class { onmessage?: (event: unknown) => void },
}));
vi.mock('../../../src/services/fs/core', async (original) => ({
  ...await original<typeof import('../../../src/services/fs/core')>(),
  isTauriEnv: () => true,
}));
vi.mock('../../../src/services/indexedDbService', async (original) => ({
  ...await original<typeof import('../../../src/services/indexedDbService')>(),
  putChatConversation: bridge.save, getProjectConversations: bridge.load,
}));
vi.mock('../../../src/services/chat/agentTaskService', async (original) => ({
  ...await original<typeof import('../../../src/services/chat/agentTaskService')>(),
  saveAgentTask: vi.fn(async () => undefined),
}));
vi.mock('../../../src/services/chat/chatHistoryService', async (original) => ({
  ...await original<typeof import('../../../src/services/chat/chatHistoryService')>(),
  persistMessage: vi.fn(async () => undefined),
}));

const projectId = 'project-1';
const conversationId = 'conv-models';
const executionFingerprint = 'a'.repeat(64);
const legacy = { kind: 'codex', modelId: 'local-a', executionFingerprint } as const;
const first = { ...legacy, effort: 'deep_2' };
const second = { ...legacy, modelId: 'local-b', effort: 'xhigh' };
const state = useAppStore.getState;
const requests = () => bridge.invoke.mock.calls.filter(([command]) => command === 'codex_runtime_start')
  .map(([, args]) => args.request as ExternalAgentRequest);
const select = (selection: typeof legacy | typeof second) => handleDetachedChatAction({
  type: 'set_execution_selection', scopeId: projectId, conversationId, selection,
}, vi.fn());
const send = (content: string, executionSelection: typeof legacy | typeof second) => handleDetachedChatAction({
  type: 'send_message', conversationId, content, executionSelection,
}, vi.fn());
const assistant = () => state().messages.at(-1);
const status = () => ({ available: true, authMode: 'chatgpt', executionFingerprint, accountLabel: 'private',
  models: [
    { id: first.modelId, name: 'Local A', reasoningEfforts: ['low', 'deep_2'], defaultReasoningEffort: 'low', isDefault: true },
    { id: second.modelId, name: 'Local B', reasoningEfforts: ['xhigh'], defaultReasoningEffort: 'xhigh', isDefault: false },
  ],
});

beforeEach(() => {
  resetAgentSchedulerForTests();
  bridge.invoke.mockReset().mockImplementation(async (command: string, args?: { request?: ExternalAgentRequest }) => {
    if (command === 'codex_runtime_status') return status();
    if (command === 'codex_runtime_start') return { text: args?.request?.userPrompt, usageKnown: false };
    throw new Error('unexpected IPC');
  });
  bridge.save.mockReset().mockResolvedValue(undefined);
  bridge.load.mockReset().mockImplementation(async () => [bridge.save.mock.calls.at(-1)?.[0]]);
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({
    currentProjectId: projectId, projectLoadStatus: 'ready',
    projects: [{ id: projectId, name: 'Codex', createdAt: 1, updatedAt: 1 }],
    activeConversationId: conversationId,
    conversations: [{ id: conversationId, projectId, title: 'Codex', titleSource: 'auto',
      pinned: false, archived: false, agentMode: 'collaborative', createdAt: 1, updatedAt: 1, messageCount: 0,
      executionSelection: legacy }],
    messages: [], agentTasks: [],
  });
});

describe('Codex 模型和推理强度', () => {
  const load = () => executeManagedChatOperation({ kind: 'refresh_external_agents', preferCache: true }, projectId, conversationId);
  const connect = async () => {
    bridge.invoke.mockResolvedValueOnce({ ...status(), models: [] });
    await updateCodexAccount('login');
    bridge.invoke.mockClear();
  };

  it('主窗与独立助手首次加载合并请求，目录就绪后复用，发送前仍查实时状态', async () => {
    await connect();
    const [firstRead, otherWindow] = await Promise.all([load(), load()]);
    expect(firstRead).toMatchObject([{ executionFingerprint, models: status().models }]);
    expect(otherWindow).toEqual(firstRead);
    expect(otherWindow).not.toBe(firstRead);
    await expect(load()).resolves.toEqual(firstRead);
    expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith('codex_runtime_status');
    await getExternalAgentStatus();
    expect(bridge.invoke).toHaveBeenCalledTimes(2);
    await expect(executeManagedChatOperation({ kind: 'refresh_external_agents', preferCache: 'true' } as never, projectId))
      .rejects.toThrow('参数无效');
    expect(bridge.invoke).toHaveBeenCalledTimes(2);
  });

  it('切换账号通知当前面板，旧查询不能覆盖新身份的目录', async () => {
    await connect();
    let finish!: (value: unknown) => void;
    bridge.invoke.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const old = load();
    const listener = vi.fn();
    const unsubscribe = subscribeExternalAgentCatalog(listener);
    const changed = { ...status(), executionFingerprint: 'b'.repeat(64), models: [{ id: 'new', name: 'new' }] };
    try {
      bridge.invoke.mockResolvedValueOnce(changed);
      await updateCodexAccount('login');
      expect(listener).toHaveBeenCalledOnce();
      finish(status());
      await expect(old).resolves.toMatchObject([{ executionFingerprint: changed.executionFingerprint, models: changed.models }]);
      expect(listener).toHaveBeenCalledOnce();
      expect(readExternalAgentCatalog()[0].models).toEqual(changed.models);
    } finally {
      unsubscribe();
    }
  });

  it('设置中连接或断开会主动推送脱敏目录到已打开的独立助手，关闭后停止推送', async () => {
    await connect();
    useAppStore.setState({ chatPanelDetached: true });
    const session = beginChatWindowSession();
    const frames: ChatStateSync[] = [];
    const controller = createDetachedChatSyncController({ enabled: true, syncIntervalMs: 0,
      emitSync: async (frame) => { frames.push(frame); }, initListener: async () => () => {} });
    try {
      await controller.start();
      const name = process.env.AI_CANVAS_VERIFY_NONCE ?? 'Local A';
      const connected = status();
      connected.models[0].name = name;
      bridge.invoke.mockResolvedValueOnce(connected);
      await updateCodexAccount('login');
      const latest = () => {
        const frame = frames.at(-1);
        return frame?.type === 'patch' ? frame.patch.fields.externalAgents : undefined;
      };
      expect(latest()?.[0].models[0].name).toBe(name);
      expect(latest()?.[0]).not.toHaveProperty('accountLabel');
      if (/^M\d+$/.test(name)) process.stdout.write(`Detached Codex model: ${latest()?.[0].models[0].name}\n`);
      bridge.invoke.mockResolvedValueOnce({ ...status(), available: false, executionFingerprint: null, models: [] });
      await updateCodexAccount('disconnect');
      expect(latest()?.[0]).toMatchObject({ available: false, executionFingerprint: null, models: [] });
      controller.dispose();
      const stopped = frames.length;
      await connect();
      expect(frames).toHaveLength(stopped);
    } finally {
      controller.dispose();
      endChatWindowSession(session);
    }
  });

  it('超时后允许重试，迟到的结果不得覆盖重试成功的目录', async () => {
    await connect();
    vi.useFakeTimers();
    try {
      let finish!: (value: unknown) => void;
      bridge.invoke.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
      const expired = expect(load()).rejects.toThrow('CODEX_MODEL_CATALOG_TIMEOUT');
      await vi.advanceTimersByTimeAsync(25_000);
      await expired;
      bridge.invoke.mockRejectedValueOnce(new Error('offline'));
      await expect(load()).rejects.toThrow('offline');
      await expect(load()).resolves.toMatchObject([{ models: status().models }]);
      finish({ ...status(), models: [] });
      await vi.advanceTimersByTimeAsync(0);
      expect(readExternalAgentCatalog()[0].models).toEqual(status().models);
      expect(bridge.invoke).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('仅主动刷新调用模型探测，快照只保留公开元数据和可用缓存，不共享数组', async () => {
    await getExternalAgentCatalog();
    expect(bridge.invoke).toHaveBeenCalledWith('codex_runtime_status');
    const source = status();
    const modelCatalogError = 'CODEX_MODEL_CATALOG_UNAVAILABLE';
    Object.assign(source.models[0], { privateData: 'private' });
    bridge.invoke.mockResolvedValueOnce({ ...source, modelCatalogError });
    const catalog = await executeManagedChatOperation({ kind: 'refresh_external_agents' }, projectId, conversationId);
    expect(bridge.invoke).toHaveBeenLastCalledWith('codex_runtime_status', { refreshModels: true });
    expect(catalog).toMatchObject([{ available: true, models: status().models, modelCatalogError }]);
    expect(JSON.stringify(catalog)).not.toContain('private');
    source.models[0].reasoningEfforts.push('extra');
    readExternalAgentCatalog()[0].models[0].reasoningEfforts?.push('extra');
    expect(readExternalAgentCatalog()[0].models).toEqual(status().models);
  });

  it('目录刷新期间项目变化时拒绝回传旧请求', async () => {
    bridge.invoke.mockImplementationOnce(async () => {
      useAppStore.setState({ currentProjectId: 'other' });
      return status();
    });
    await expect(executeManagedChatOperation({ kind: 'refresh_external_agents' }, projectId, conversationId))
      .rejects.toThrow('项目已变化');
  });

  it('兼容旧绑定，保留合法新档位，损坏的档位不能悄悄转换为默认值', () => {
    expect(normalizeExecutionSelection(legacy)).toEqual(legacy);
    expect(normalizeExecutionSelection({ ...first, accountLabel: 'private' })).toEqual(first);
    for (const effort of ['', 'HIGH', 'high ', 'bad/effort', 'x'.repeat(33), {}, null]) {
      expect(normalizeExecutionSelection({ ...first, effort })).toEqual({ kind: 'codex', modelId: '', executionFingerprint: '' });
    }
  });

  it('独立窗口经主窗口保存、重载、发到 IPC，切模型和档位后沿用同一会话首消息', async () => {
    const nonce = process.env.AI_CANVAS_VERIFY_NONCE?.match(/^[a-f0-9]{32}$/)?.[0] ?? crypto.randomUUID();
    select(first);
    const conversations = await loadProjectConversations(projectId);
    expect(conversations[0].executionSelection).toEqual(first);
    useAppStore.setState({ conversations });
    send(nonce, first);
    await vi.waitFor(() => expect(assistant()).toMatchObject({ role: 'assistant', content: nonce, status: 'done' }));
    const chatSessionId = state().messages[0].id;
    expect(state().agentTasks[0].codexChat).toEqual(first);
    select(second);
    send(nonce + '-next', second);
    await vi.waitFor(() => expect(assistant()).toMatchObject({ content: nonce + '-next', status: 'done' }));
    const scope = { directChat: true, conversationId, projectId, expectedFingerprint: executionFingerprint, chatSessionId };
    expect(requests()).toMatchObject([
      { ...scope, modelId: first.modelId, effort: first.effort, userPrompt: nonce },
      { ...scope, modelId: second.modelId, effort: second.effort, userPrompt: nonce + '-next' },
    ]);
    console.info('Codex model IPC → assistant', nonce, assistant()?.content, requests().map(({ modelId, effort }) => [modelId, effort]));
  });

  it('旧选择不补写档位，交由对应模型使用默认值', async () => {
    send('旧绑定', legacy);
    await vi.waitFor(() => expect(assistant()).toMatchObject({ status: 'done' }));
    expect(requests()).toHaveLength(1);
    expect(requests()[0].effort).toBeUndefined();
  });

  it('独立窗口过期的档位与当前选择不匹配，不入队也不调用', () => {
    select(first);
    send('过期选择', { ...first, effort: 'low' });
    expect(state().messages).toHaveLength(0);
    expect(requests()).toHaveLength(0);
  });

  it('档位只属于另一个模型时，预检失败，不创建外部调用回执', async () => {
    const stale = { ...first, effort: second.effort };
    select(stale);
    send('过期档位', stale);
    await vi.waitFor(() => expect(assistant()).toMatchObject({ status: 'error' }));
    expect(requests()).toHaveLength(0);
    expect(state().agentTasks[0].dispatches ?? []).toHaveLength(0);
  });

  it('适配器在发起 IPC 前再次核对模型和推理强度', async () => {
    await expect(executeCodexAppServer({
      providerId: 'codex-app-server', projectId, conversationId, expectedFingerprint: executionFingerprint,
      modelId: second.modelId, effort: first.effort, directChat: true, chatSessionId: 'msg',
      invocationId: 'inv', taskId: 'task', stageId: 'chat', runRevision: 1,
      systemPrompt: '', userPrompt: '无效档位', maxOutputChars: 2000, signal: new AbortController().signal,
    })).rejects.toMatchObject({ code: 'CODEX_EFFORT_UNSUPPORTED', knownNotStarted: true });
    expect(requests()).toHaveLength(0);
  });

  it('不把目录中的诊断正文或非标识符档位发送给独立窗口', async () => {
    const source = status();
    source.models[0].reasoningEfforts.push('sensitive data');
    bridge.invoke.mockResolvedValueOnce({ ...source, modelCatalogError: 'sensitive path', accountLabel: 'sensitive account' });
    const catalog = await getExternalAgentCatalog();
    expect(JSON.stringify(catalog)).not.toContain('sensitive');
  });

  it.each(['CODEX_MODEL_UNSUPPORTED', 'CODEX_EFFORT_UNSUPPORTED', 'CODEX_MODEL_CATALOG_UNAVAILABLE'])(
    '原生预检 %s 的无回执错误不重投，若已有提交证据则保留不确定状态', async (code) => {
      const run = () => executeCodexAppServer({
        providerId: 'codex-app-server', projectId, conversationId, expectedFingerprint: executionFingerprint,
        modelId: first.modelId, effort: first.effort, directChat: true, chatSessionId: 'msg',
        invocationId: 'inv', taskId: 'task', stageId: 'chat', runRevision: 1,
        systemPrompt: '', userPrompt: '预检', maxOutputChars: 2000, signal: new AbortController().signal,
      });
      bridge.invoke.mockResolvedValueOnce(status()).mockRejectedValueOnce(code)
        .mockResolvedValueOnce({ invocationId: 'inv', status: 'unknown' });
      await expect(run()).rejects.toMatchObject({ code, knownNotStarted: true });
      expect(requests()).toHaveLength(1);
      bridge.invoke.mockResolvedValueOnce(status()).mockRejectedValueOnce(code)
        .mockResolvedValueOnce({ invocationId: 'inv', status: 'failed', turnSubmitted: true, errorCode: code });
      await expect(run()).rejects.toMatchObject({ code, knownNotStarted: false });
      expect(requests()).toHaveLength(2);
    });
});
