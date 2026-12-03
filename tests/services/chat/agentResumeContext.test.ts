import { describe, expect, it } from 'vitest';
import { DEFAULT_AGENT_TASK_BUDGET, type AgentTask } from '../../../src/types/agent';
import type { ChatMessage } from '../../../src/types/chat';
import type { CanvasContext } from '../../../src/types/project';
import type { ProjectExecutionContextState } from '../../../src/types/projectExecutionContext';
import { nativeAgentResumeContext } from '../../../src/services/chat/agentResumeContext';
import { buildAgentResumeContext, findSucceededDuplicateWrite, getResumedAgentUserUpdates } from '../../../src/services/chat/agentCheckpointService';

const context: CanvasContext = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'old-run',
  projectId: 'p', projectEpoch: 2, episodeId: 'e', canvasId: 'c', canvasEpoch: 4, canvasRevision: 8 };
const state = (): ProjectExecutionContextState => ({ currentProjectId: 'c', projectLoadStatus: 'ready',
  getCurrentRevision: () => 8, projectExecutionContext: { ...context, runtimeEpoch: 'new-run' } });
const task = (): AgentTask => ({ id: 'task', projectId: 'c', projectScope: context, resumeCount: 2, modelRounds: 5,
  conversationId: 'conversation', userMessageId: 'message', mode: 'autonomous', goal: '继续', status: 'paused',
  budget: { ...DEFAULT_AGENT_TASK_BUDGET }, createdAt: 1, updatedAt: 1,
  toolCallCount: 7, steps: [], dispatches: [{ id: 'original-dispatch', kind: 'model', phase: 'settled', preparedAt: 1, outcome: 'succeeded' }] });

describe('显式继续新项目 Agent 任务', () => {
  it('按消息顺序恢复同任务的用户插话并排除原目标和其他消息', () => {
    const original = task();
    const message: ChatMessage = { id: 'update-1', conversationId: original.conversationId, agentTaskId: original.id,
      role: 'user', content: '接下来只写文字', status: 'done', timestamp: 3 };
    const messages: ChatMessage[] = [
      { ...message, id: 'update-2', content: '改为给出两条建议', timestamp: 4 },
      { ...message, id: original.userMessageId, content: '创建分集', timestamp: 1 },
      { ...message, id: 'unrelated', agentTaskId: 'other-task' },
      { ...message, id: 'another-conversation', conversationId: 'other-chat' },
      { ...message, id: 'assistant', role: 'assistant' },
      message,
    ];
    expect(getResumedAgentUserUpdates(original, messages).map((entry) => entry.id)).toEqual(['update-1', 'update-2']);
    expect(getResumedAgentUserUpdates({ ...original, resumeCount: 0 }, messages)).toEqual([]);
  });

  it('只绑定新运行租约，不改变原身份/计数/回执，也不修改原对象', () => {
    const original = task(), before = structuredClone(original);
    expect(nativeAgentResumeContext(state(), original)).toEqual({ projectScope: { ...context, runtimeEpoch: 'new-run' } });
    expect(original).toEqual(before);
  });
  it('拒绝其他分集、退役后新身份和持久代际变化', () => {
    for (const change of [{ canvasId: 'other' }, { episodeId: 'other' }, { projectEpoch: 3 }, { canvasEpoch: 5 }]) {
      expect(() => nativeAgentResumeContext({ ...state(), projectExecutionContext: { ...context, ...change, runtimeEpoch: 'new-run' } }, task())).toThrow();
    }
  });
  it('普通 scope 可在原画布修改后继续，显式请求的原 revision 仍需满足', () => {
    const current = { ...state(), projectExecutionContext: { ...context, canvasRevision: 9, runtimeEpoch: 'new-run' } };
    expect(nativeAgentResumeContext(current, task()).projectScope?.runtimeEpoch).toBe('new-run');
    expect(() => nativeAgentResumeContext(current, { ...task(), executionContext: context })).toThrow();
  });
  it('重绑定后不能凭数值碰巧相同的旧历史检查点复用新请求', () => {
    const original = task();
    original.projectScope = { ...context, runtimeEpoch: 'new-run' };
    original.steps = [{ id: 'step', taskId: 'task', index: 0, kind: 'tool', title: '写入', status: 'succeeded', createdAt: 1, updatedAt: 1,
      toolCall: { toolId: 'canvas_update_nodes', callId: 'old-call', retryCount: 0,
      effect: 'canvas_write', inputFingerprint: 'fingerprint', canvasCheckpoint: { runtimeEpoch: 'old-run',
        revisionBefore: 7, revisionAfter: 8, historyIndexBefore: 0, historyIndexAfter: 1 } } }];
    expect(findSucceededDuplicateWrite(original, 'canvas_update_nodes', 'fingerprint', { callId: 'new-call',
      projectId: 'c', historyIndex: 1, revision: 8, checkpointReplayStepIds: new Set(['step']) })).toBeUndefined();
  });

  it('恢复时按原任务每个真实节点和操作 ID 查验，包括中断时还未结算的步骤', () => {
    const original = task();
    const prepared = { nodeId: 'node-one', operationId: crypto.randomUUID() };
    const replica = { nodeId: 'replica-two', operationId: crypto.randomUUID() };
    const first = { id: 'source-step', taskId: original.id, index: 0, kind: 'tool' as const,
      title: '运行节点', status: 'pending' as const, createdAt: 1, updatedAt: 1, toolCall: { callId: 'source-call',
        toolId: 'canvas_run_nodes', effect: 'media_generation' as const, retryCount: 0, nativeNodeOperations: [prepared, replica] } };
    const foreign = { nodeId: prepared.nodeId, operationId: crypto.randomUUID() };
    original.steps = [first, { ...first, id: 'another-step', taskId: 'another-task',
      toolCall: { ...first.toolCall, callId: 'another-call', nativeNodeOperations: [foreign] } }];
    const message = buildAgentResumeContext(original);
    expect(message).toContain(JSON.stringify({ step: 1, ...prepared }));
    expect(message).toContain(JSON.stringify({ step: 1, ...replica }));
    expect(message).not.toContain(foreign.operationId);
    expect(message).toContain('media_pending_tasks');
    expect(message).toContain('media_resume_task');
    expect(message).toContain('canResume=true');
    expect(buildAgentResumeContext({ ...original, conversationId: 'mcp-control-c' })).not.toContain(prepared.operationId);
    expect(buildAgentResumeContext({ ...original, steps: [{ ...first, toolCall: { ...first.toolCall, nativeNodeOperations: undefined } }] }))
      .not.toContain('media_pending_tasks');
  });
});
