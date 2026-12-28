import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentTask } from '../../../src/types/agent';
import type { CanvasContext } from '../../../src/types/project';
const fixture = vi.hoisted(() => ({
  tasks: [] as AgentTask[], canvas: undefined as CanvasContext | undefined, write: vi.fn(), read: vi.fn(),
  nativeView: undefined as { projectId: string; canvasId: string; episodeId: string; episodeRevision: number; episodeContentRevision: number } | undefined,
}));
vi.mock('../../../src/store/useAppStore', () => ({ useAppStore: { getState: () => ({ agentTasks: fixture.tasks,
  projectExecutionContext: fixture.canvas,
  currentProjectId: 'project', projectLoadStatus: 'ready', getCurrentRevision: () => 0,
  projects: [{ id: 'project', nativeView: fixture.nativeView, name: '测试项目', createdAt: 1, updatedAt: 1 }], conversations: [] }) } }));
vi.mock('../../../src/services/fs/projectFiles', () => ({
  writeImmutableProjectFile: fixture.write, readVerifiedProjectFile: fixture.read,
  sha256Hex: vi.fn(async () => 'a'.repeat(64)),
}));
import { captureAgentResult, captureProjectSettingsOrigin, clearAgentResults, readAgentResult, AGENT_RESULT_TTL_MS } from '../../../src/services/chat/agentResultService';
import { clearAgentToolRegistryForTests, registerAgentTool } from '../../../src/services/chat/toolRegistry';
const scope = { taskId: 'task', projectId: 'project', conversationId: 'conversation' };

beforeEach(() => {
  vi.restoreAllMocks(); clearAgentResults({});
  clearAgentToolRegistryForTests();
  registerAgentTool({ id: 'series_get_state', title: '剧集', description: '读取剧集', effect: 'read',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    resultPolicy: { storage: 'project', source: 'project-derived' },
    authorize: (context) => ({ allowed: context.projectId === 'project' }),
    execute: async () => ({ status: 'success', summary: 'unused', modelContent: 'unused' }) });
  fixture.write.mockReset().mockResolvedValue({}); fixture.read.mockReset();
  fixture.canvas = undefined;
  fixture.nativeView = undefined;
  fixture.tasks = [{ id: scope.taskId, projectId: scope.projectId, conversationId: scope.conversationId, mode: 'plan', steps: [] } as unknown as AgentTask];
});

describe('有界工具结果', () => {
  it('设置写入的新版本只用于本次有界回执，不续用旧任务或建立结果引用', async () => {
    const original: CanvasContext = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'before',
      projectId: 'owner', projectEpoch: 2, canvasId: 'project', episodeId: null, canvasEpoch: 1, canvasRevision: 3 };
    const saved = { ...original, runtimeEpoch: 'after', projectEpoch: 3 };
    fixture.canvas = saved;
    const context = { ...scope, conversationId: 'mcp-control-project', projectScope: original, mcpSessionId: 'session',
      mode: 'autonomous' as const, signal: new AbortController().signal };
    Object.assign(fixture.tasks[0], { conversationId: context.conversationId, projectScope: original, status: 'running', mode: context.mode });
    const request = { scope: context, toolId: 'project_update_settings', text: '设'.repeat(8000),
      policy: { storage: 'project' as const, source: 'project-derived' as const, authorize: () => true },
      projectSettingsDelivery: { before: original, saved } };
    const captured = await captureAgentResult(request);
    expect(captured.truncated).toBe(true);
    expect(captured.reference).toBeUndefined();
    expect(captured.modelContent.length).toBeLessThanOrEqual(6000);
    expect(captured.modelContent).not.toContain('resultId');
    expect(fixture.tasks[0].projectScope).toEqual(original);
    await expect(captureAgentResult({ ...request, toolId: 'file_read_text' })).rejects.toThrow();
    await expect(captureAgentResult({ ...request, projectSettingsDelivery: undefined })).rejects.toThrow();
    await expect(captureAgentResult({ ...request, policy: { ...request.policy, authorize: () => false } })).rejects.toThrow();
    for (const change of [{ runtimeEpoch: 'again' }, { projectId: 'other' }, { episodeId: 'ep' }, { canvasId: 'other' },
      { canvasEpoch: 2 }, { canvasRevision: 4 }, { projectEpoch: 4 }]) {
      fixture.canvas = { ...saved, ...change };
      await expect(captureAgentResult(request)).rejects.toThrow();
      if (!('runtimeEpoch' in change)) await expect(captureAgentResult({ ...request,
        projectSettingsDelivery: { before: original, saved: fixture.canvas } })).rejects.toThrow();
    }
    expect(fixture.write).not.toHaveBeenCalled();
    expect(fixture.read).not.toHaveBeenCalled();
  });

  it('分集回执核对保存前的调用条件和保存后的活动分集、正文与画布', async () => {
    const before: CanvasContext = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'before',
      projectId: 'owner', projectEpoch: 2, canvasId: 'project', episodeId: 'ep', canvasEpoch: 1, canvasRevision: 3 };
    fixture.canvas = before;
    expect(captureProjectSettingsOrigin()).toBeUndefined();
    const view = { projectId: 'owner', canvasId: 'project', episodeId: 'ep', episodeRevision: 4, episodeContentRevision: 6 };
    fixture.nativeView = view;
    const origin = captureProjectSettingsOrigin()!;
    expect(origin.episode?.episodeContentRevision).toBe(6);
    const saved = { ...before, runtimeEpoch: 'after' };
    const after = { ...view, episodeRevision: 5 };
    fixture.canvas = saved;
    fixture.nativeView = after;
    const context = { ...scope, conversationId: 'mcp-control-project', projectScope: origin.episode!, mcpSessionId: 'session',
      mode: 'autonomous' as const, signal: new AbortController().signal };
    Object.assign(fixture.tasks[0], { conversationId: context.conversationId, projectScope: context.projectScope,
      status: 'running', mode: context.mode });
    const request = { scope: context, toolId: 'project_update_settings', text: '本次设置',
      policy: { storage: 'memory' as const, source: 'project-derived' as const, authorize: () => true },
      projectSettingsDelivery: { ...origin, saved } };
    expect(await captureAgentResult(request)).toEqual({ modelContent: '本次设置', truncated: false });
    for (const change of [{ episodeRevision: 6 }, { episodeContentRevision: 7 }, { episodeId: 'other' }, { projectId: 'other' }]) {
      fixture.nativeView = { ...after, ...change };
      await expect(captureAgentResult(request)).rejects.toThrow();
    }
    fixture.nativeView = after;
    for (const change of [{ episodeRevision: 3 }, { episodeContentRevision: 5 }, { runtimeEpoch: 'other' }, { episodeId: 'other' }]) {
      const projectScope = { ...origin.episode!, ...change };
      fixture.tasks[0].projectScope = projectScope;
      const stale = { ...context, projectScope };
      await expect(captureAgentResult({ ...request, scope: stale })).rejects.toThrow();
    }
    expect(fixture.write).not.toHaveBeenCalled();
  });

  it('网页/文件只在内存保存，分段回读仍须原授权', async () => {
    let authorized = true;
    const text = '甲'.repeat(9000) + '乙'.repeat(9000);
    const captured = await captureAgentResult({ scope, toolId: 'file_read_text', text,
      policy: { storage: 'memory', source: 'local-file', authorize: () => authorized } });
    expect(captured.modelContent.length).toBeLessThan(7000);
    expect(fixture.write).not.toHaveBeenCalled();
    expect((await readAgentResult(scope, captured.reference!.id, 9000, 5)).text).toBe('乙'.repeat(5));
    authorized = false;
    await expect(readAgentResult(scope, captured.reference!.id)).rejects.toThrow('授权已撤销');
  });

  it('拒绝跨会话读取，TTL过期不能假装恢复正文', async () => {
    const captured = await captureAgentResult({ scope, toolId: 'web_extract', text: '甲'.repeat(9000) });
    await expect(readAgentResult({ ...scope, conversationId: 'other' }, captured.reference!.id)).rejects.toThrow('不属于');
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + AGENT_RESULT_TTL_MS + 1);
    await expect(readAgentResult(scope, captured.reference!.id)).rejects.toThrow('过期');
  });
  it('pausing and continuing the same task does not widen or discard its bounded memory snapshot', async () => {
    const captured = await captureAgentResult({ scope, toolId: 'canvas_query', text: '甲'.repeat(9000) });
    fixture.tasks[0].status = 'paused';
    expect((await readAgentResult(scope, captured.reference!.id, 0, 3)).text).toBe('甲甲甲');
    fixture.tasks[0].status = 'running';
    expect((await readAgentResult(scope, captured.reference!.id, 3, 3)).nextOffset).toBe(6);
    clearAgentResults({ taskId: scope.taskId });
    await expect(readAgentResult(scope, captured.reference!.id)).rejects.toThrow('过期');
  });

  it('只有显式项目派生结果落盘，失败时不回退完整 inline', async () => {
    await expect(captureAgentResult({ scope, toolId: 'web_extract', text: '甲'.repeat(9000),
      policy: { storage: 'project', source: 'web' } })).rejects.toThrow('项目派生');
    fixture.write.mockRejectedValueOnce(new Error('disk unavailable'));
    const captured = await captureAgentResult({ scope, toolId: 'series_get_state', text: '甲'.repeat(9000),
      policy: { storage: 'project', source: 'project-derived' } });
    expect(captured.reference).toBeUndefined(); expect(captured.modelContent.length).toBeLessThan(7000);
    expect(captured.modelContent).toContain('保存失败');
  });

  it.each([false, true])('项目结果恢复兼容旧位置（旧位置=%s）', async (legacy) => {
    const captured = await captureAgentResult({ scope, toolId: 'series_get_state', text: '甲'.repeat(9000),
      policy: { storage: 'project', source: 'project-derived' } });
    const { data } = fixture.write.mock.calls[0][0] as { data: Uint8Array };
    const projectFile = captured.reference!.projectFile!;
    const workspacePrefix = '.agent-workspace/';
    expect(projectFile.relativePath).toMatch(/^\.agent-workspace\/agent-results\/task\//);
    const reference = { ...captured.reference!, projectFile: legacy
      ? { ...projectFile, relativePath: projectFile.relativePath.slice(workspacePrefix.length) } : projectFile };
    fixture.tasks[0].steps = [{ id: 'step', taskId: 'task', index: 0, kind: 'tool', title: '读取', status: 'succeeded',
      createdAt: 1, updatedAt: 1, toolCall: { callId: 'read', toolId: 'series_get_state', retryCount: 0, resultReference: reference } }];
    clearAgentResults({ taskId: scope.taskId }); fixture.read.mockResolvedValue(data);
    expect((await readAgentResult(scope, reference.id, 100, 3)).text).toBe('甲甲甲');
    expect(fixture.read).toHaveBeenCalledWith(expect.objectContaining({ reference: reference.projectFile }));
  });
});
