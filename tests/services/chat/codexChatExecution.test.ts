import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExternalAgentExecutionInput, ExternalAgentResult } from '../../../src/types/externalAgent';
import { useAppStore } from '../../../src/store/useAppStore';
import { submitConversationMessage, resumeAgentTaskExecution } from '../../../src/services/chat/conversationExecutionController';
import { handleDetachedChatAction } from '../../../src/services/chat/detachedChatSyncController';
import { stopAgentTask } from '../../../src/services/chat/agentTaskControl';
import { resetAgentSchedulerForTests } from '../../../src/services/chat/agentScheduler';
import { normalizeExecutionSelection } from '../../../src/services/chat/teams/teamProfileService';
import { ExternalAgentExecutionError } from '../../../src/services/chat/externalAgents/codexAppServerAdapter';

const host = vi.hoisted(() => ({
  execute: vi.fn<(input: ExternalAgentExecutionInput) => Promise<ExternalAgentResult>>(),
  status: vi.fn(),
}));
vi.mock('../../../src/services/chat/externalAgents/codexAppServerAdapter', async (original) => ({
  ...await original<typeof import('../../../src/services/chat/externalAgents/codexAppServerAdapter')>(),
  executeCodexAppServer: host.execute,
}));
vi.mock('../../../src/services/chat/externalAgents/externalAgentRegistry', async (original) => ({
  ...await original<typeof import('../../../src/services/chat/externalAgents/externalAgentRegistry')>(),
  getExternalAgentStatus: host.status,
}));
vi.mock('../../../src/services/chat/agentTaskService', async (original) => ({
  ...await original<typeof import('../../../src/services/chat/agentTaskService')>(),
  saveAgentTask: vi.fn(async () => undefined),
}));
vi.mock('../../../src/services/chat/chatHistoryService', async (original) => ({
  ...await original<typeof import('../../../src/services/chat/chatHistoryService')>(),
  persistMessage: vi.fn(async () => undefined),
}));

const selection = { kind: 'codex', modelId: 'codex-local', executionFingerprint: 'a'.repeat(64) } as const;
const projectId = 'project-1';
const conversationId = 'conv-codex';
const status = { available: true, authMode: 'chatgpt', executionFingerprint: selection.executionFingerprint,
  models: [{ id: selection.modelId, name: 'Local' }] };
const state = useAppStore.getState;
const send = (content: string) => submitConversationMessage({ projectId, conversationId, content, executionSelection: selection });
const last = () => state().messages.at(-1);
const idle = () => vi.waitFor(() => expect(state().agentTasks.every((task) =>
  ['completed', 'failed', 'paused', 'stopped'].includes(task.status))).toBe(true));
function pendingReply() {
  let finish!: (response: ExternalAgentResult) => void;
  host.execute.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  return (text: string) => finish({ text, usageKnown: false });
}

beforeEach(() => {
  resetAgentSchedulerForTests();
  host.execute.mockReset().mockImplementation(async (input) => ({ text: input.userPrompt, usageKnown: false }));
  host.status.mockReset().mockResolvedValue(status);
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({
    currentProjectId: projectId, projectLoadStatus: 'ready',
    projects: [{ id: projectId, name: 'Codex', createdAt: 1, updatedAt: 1 }],
    activeConversationId: conversationId,
    conversations: [{ id: conversationId, projectId, title: 'Codex', titleSource: 'auto',
      pinned: false, archived: false, agentMode: 'collaborative', createdAt: 1, updatedAt: 1, messageCount: 0,
      executionSelection: normalizeExecutionSelection(selection) }],
    messages: [], agentTasks: [],
  });
});

describe('Codex 直聊', () => {
  it('独立窗口经主窗口发送，只传当前回合，流式输出，清空后不复用旧历史', async () => {
    expect(state().conversations[0].executionSelection).toEqual(selection);
    const reply = pendingReply();
    const nonce = crypto.randomUUID();
    handleDetachedChatAction({ type: 'send_message', conversationId, content: nonce, executionSelection: selection }, vi.fn());
    await vi.waitFor(() => expect(host.execute).toHaveBeenCalledOnce());
    const request = host.execute.mock.calls[0][0];
    const chatSessionId = state().messages[0].id;
    expect(request).toMatchObject({ directChat: true, chatSessionId, conversationId, projectId, userPrompt: nonce,
      expectedFingerprint: selection.executionFingerprint, modelId: selection.modelId });
    expect(state().agentTasks[0]).toMatchObject({ executionKind: 'codex', toolAllowlist: [] });
    request.onProgress?.({ invocationId: request.invocationId, phase: 'running', elapsedMs: 1, outputChars: 2, delta: '收到' });
    await vi.waitFor(() => expect(last()).toMatchObject({ content: '收到', status: 'streaming' }));
    reply(nonce);
    await idle();
    expect(last()).toMatchObject({ content: nonce, status: 'done' });
    console.info('Codex mock IPC -> assistant', nonce, last()?.content);
    send('再来一次');
    await idle();
    expect(host.execute.mock.calls[1][0]).toMatchObject({ userPrompt: '再来一次', conversationId, chatSessionId });
    state().clearMessages();
    send('新话题');
    await idle();
    expect(host.execute.mock.calls[2][0].chatSessionId).not.toBe(chatSessionId);
    expect(host.execute.mock.calls[2][0].chatSessionId).toBe(state().messages[0].id);
  });

  it('拒绝过时的独立窗口、外项目、附件和损坏的模型绑定，不转交普通模型', () => {
    expect(state().conversations[0].executionSelection).toEqual(selection);
    for (const change of [{ projectId: 'project-2' }, { executionSelection: { kind: 'single' } as const },
      { executionSelection: { ...selection, executionFingerprint: 'b'.repeat(64) } },
      { executionSelection: { ...selection, executionFingerprint: '' } }]) {
      expect(submitConversationMessage({ conversationId, projectId, content: 'hello', ...change }).status).toBe('ignored');
    }
    expect(send('@image{chat-ref-00000000-0000-4000-8000-000000000000.png|a}')).toEqual({ status: 'ignored' });
    expect(state().messages).toHaveLength(0);
    expect(host.execute).not.toHaveBeenCalled();
  });

  it('同会话串行排队，账号切换后不向新身份转发排队消息或接收旧回复', async () => {
    expect(state().conversations[0].executionSelection).toEqual(selection);
    const reply = pendingReply();
    send('第一句');
    await vi.waitFor(() => expect(host.execute).toHaveBeenCalledOnce());
    send('第二句');
    expect(last()?.status).toBe('queued');
    host.status.mockResolvedValue({ ...status, executionFingerprint: 'b'.repeat(64) });
    reply('旧身份内容');
    await idle();
    expect(host.execute).toHaveBeenCalledOnce();
    expect(state().messages.some((item) => item.content.includes('旧身份内容'))).toBe(false);
    expect(last()?.status).toBe('error');
  });

  it('停止后信号中断，迟到结果不能回填', async () => {
    expect(state().conversations[0].executionSelection).toEqual(selection);
    const reply = pendingReply();
    send('暂停测试');
    await vi.waitFor(() => expect(host.execute).toHaveBeenCalledOnce());
    const request = host.execute.mock.calls[0][0];
    stopAgentTask(request.taskId);
    expect(request.signal.aborted).toBe(true);
    reply('较晚到达');
    await vi.waitFor(() => expect(last()?.status).toBe('interrupted'));
    expect(last()?.content).not.toContain('较晚到达');
  });

  it('调用结果未知时保留原回执，不重投、不切换到其他执行器', async () => {
    expect(state().conversations[0].executionSelection).toEqual(selection);
    host.execute.mockRejectedValueOnce(new ExternalAgentExecutionError('CODEX_RESULT_UNKNOWN'));
    send('不要重投');
    await idle();
    const task = state().agentTasks[0];
    expect(task.dispatches?.at(-1)?.phase).toBe('outcome_unknown');
    expect(resumeAgentTaskExecution(task.id).ok).toBe(false);
    expect(host.execute).toHaveBeenCalledOnce();
  });

  it.each([
    ['CODEX_OAUTH_EXPIRED', '请在设置里的「外部 Agent」重新授权 ChatGPT'],
    ['CODEX_ACCOUNT_REQUIRED', '请在设置里的「外部 Agent」重新授权 ChatGPT'],
    ['CODEX_USAGE_LIMIT', 'ChatGPT 套餐或 API 用量已达上限'],
  ])('说明 %s 的处理方式，阻止自动重投', async (code, reason) => {
    expect(state().conversations[0].executionSelection).toEqual(selection);
    host.execute.mockRejectedValueOnce(new ExternalAgentExecutionError(code, code !== 'CODEX_USAGE_LIMIT'));
    send('连接失败');
    await idle();
    expect(last()?.responseError).toContain(reason);
    expect(host.execute).toHaveBeenCalledOnce();
    if (code === 'CODEX_USAGE_LIMIT') {
      expect(state().agentTasks[0].dispatches?.at(-1)?.phase).toBe('outcome_unknown');
      expect(last()?.responseError).toContain('核实');
    }
  });
});
