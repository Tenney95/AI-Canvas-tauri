import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExternalAgentExecutionInput } from '../../../src/types/externalAgent';
const bridge = vi.hoisted(() => ({ invoke: vi.fn(), status: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: bridge.invoke, Channel: class { onmessage?: (event: unknown) => void } }));
vi.mock('../../../src/services/chat/externalAgents/externalAgentRegistry', () => ({
  getAntigravityAgentStatus: bridge.status,
  getExternalAgentStatus: vi.fn(),
}));
import { executeAntigravityAcp } from '../../../src/services/chat/externalAgents/antigravityAcpAdapter';

function request(
  signal = new AbortController().signal,
  overrides: Partial<ExternalAgentExecutionInput> = {},
): ExternalAgentExecutionInput {
  return {
    providerId: 'antigravity-acp',
    invocationId: 'ag-invoke-1',
    projectId: 'p',
    conversationId: 'c',
    taskId: 't',
    stageId: 's',
    runRevision: 1,
    modelId: 'gemini-3-pro',
    expectedFingerprint: 'a'.repeat(64),
    systemPrompt: 'structure',
    userPrompt: 'materials',
    maxOutputChars: 2000,
    signal,
    ...overrides,
  };
}

beforeEach(() => {
  bridge.invoke.mockReset();
  bridge.status.mockReset();
  bridge.status.mockResolvedValue({
    available: true,
    executionFingerprint: 'a'.repeat(64),
    models: [{ id: 'gemini-3-pro', name: 'Gemini 3 Pro', reasoningEfforts: ['Low', 'High'], defaultReasoningEffort: 'Low' }],
  });
});

describe('Antigravity ACP 有界适配器', () => {
  it('身份变化时阻止外部调用而非自动切换模型', async () => {
    bridge.status.mockResolvedValue({
      available: true,
      executionFingerprint: 'b'.repeat(64),
      models: [{ id: 'gemini-3-pro', name: 'Gemini 3 Pro' }],
    });
    await expect(executeAntigravityAcp(request())).rejects.toMatchObject({
      code: 'ANTIGRAVITY_IDENTITY_CHANGED',
      knownNotStarted: true,
    });
    expect(bridge.invoke).not.toHaveBeenCalled();
  });

  it('思考档位不受支持时在启动前拒绝调用', async () => {
    await expect(executeAntigravityAcp(request(undefined, { effort: 'Ultra' }))).rejects.toMatchObject({
      code: 'ANTIGRAVITY_EFFORT_UNSUPPORTED',
      knownNotStarted: true,
    });
    expect(bridge.invoke).not.toHaveBeenCalled();
  });

  it('IPC 丢失只回查原 invocation，读取完成回执而不重投模型', async () => {
    bridge.invoke.mockImplementation(async (command: string) => {
      if (command === 'antigravity_runtime_start') throw new Error('IPC disconnected');
      return { invocationId: 'ag-invoke-1', status: 'completed', result: { text: '建议', usageKnown: false } };
    });
    expect(await executeAntigravityAcp(request())).toEqual({ text: '建议', usageKnown: false });
    expect(bridge.invoke.mock.calls.map(([command]) => command)).toEqual([
      'antigravity_runtime_start',
      'antigravity_runtime_collect',
    ]);
  });

  it('未知结果不视作未执行，返回脱敏错误且不重投', async () => {
    bridge.invoke.mockImplementation(async (command: string) => {
      if (command === 'antigravity_runtime_start') throw new Error('secret token must not leak');
      return { status: 'running', invocationId: 'ag-invoke-1' };
    });
    await expect(executeAntigravityAcp(request())).rejects.toMatchObject({
      code: 'ANTIGRAVITY_RESULT_UNKNOWN',
      message: 'ANTIGRAVITY_RESULT_UNKNOWN',
      knownNotStarted: false,
    });
    expect(bridge.invoke.mock.calls.filter(([command]) => command === 'antigravity_runtime_start')).toHaveLength(1);
  });

  it('取消关联原 invocation，并拒绝迟到的正文', async () => {
    const controller = new AbortController();
    bridge.invoke.mockImplementation(async (command: string) => {
      if (command === 'antigravity_runtime_start') {
        controller.abort();
        return { text: '迟到', usageKnown: false };
      }
      return true;
    });
    await expect(executeAntigravityAcp(request(controller.signal))).rejects.toMatchObject({ name: 'AbortError' });
    expect(bridge.invoke).toHaveBeenCalledWith('antigravity_runtime_cancel', { invocationId: 'ag-invoke-1' });
  });

  it('结果超限时拒绝返回，不将截断内容误标为成功', async () => {
    bridge.invoke.mockResolvedValue({ text: 'x'.repeat(2001), usageKnown: false });
    await expect(executeAntigravityAcp(request())).rejects.toMatchObject({ code: 'ANTIGRAVITY_RESULT_INVALID' });
  });

  it('只有明确未提交的终态回执才标记 knownNotStarted', async () => {
    bridge.invoke.mockImplementation(async (command: string) => {
      if (command === 'antigravity_runtime_start') throw 'ANTIGRAVITY_HOST_REQUEST_REJECTED';
      return {
        invocationId: 'ag-invoke-1',
        status: 'failed',
        turnSubmitted: false,
        errorCode: 'ANTIGRAVITY_HOST_REQUEST_REJECTED',
      };
    });
    await expect(executeAntigravityAcp(request())).rejects.toMatchObject({
      code: 'ANTIGRAVITY_HOST_REQUEST_REJECTED',
      knownNotStarted: true,
    });
    expect(bridge.invoke.mock.calls.filter(([command]) => command === 'antigravity_runtime_start')).toHaveLength(1);
  });

  it('已提交或缺少回执都不能按错误码推断未启动', async () => {
    bridge.invoke.mockImplementation(async (command: string) => {
      if (command === 'antigravity_runtime_start') throw 'ANTIGRAVITY_TOOL_EVENT_REJECTED';
      return {
        invocationId: 'ag-invoke-1',
        status: 'failed',
        turnSubmitted: true,
        errorCode: 'ANTIGRAVITY_TOOL_EVENT_REJECTED',
      };
    });
    await expect(executeAntigravityAcp(request())).rejects.toMatchObject({
      code: 'ANTIGRAVITY_TOOL_EVENT_REJECTED',
      knownNotStarted: false,
    });
    bridge.invoke.mockImplementation(async () => { throw 'ANTIGRAVITY_HOST_REQUEST_REJECTED'; });
    await expect(executeAntigravityAcp(request())).rejects.toMatchObject({
      code: 'ANTIGRAVITY_HOST_REQUEST_REJECTED',
      knownNotStarted: false,
    });
  });
});
