import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_AGENT_TASK_BUDGET, type AgentStep, type AgentTask } from '../../../src/types/agent';
import type { StreamingCallOptions } from '../../../src/services/ai/assistantStream';
import { digestEpisodeDeliveryItem, getEpisodeDeliveryState, isEpisodeDeliveryTopic, matchesEpisodeRepairInput,
  reviewAgentCompletion } from '../../../src/services/chat/agentCompletionReview';

const fixture = vi.hoisted(() => ({
  tasks: [] as AgentTask[], save: vi.fn(), stream: vi.fn<(options: StreamingCallOptions) => Promise<string>>(),
  currentProjectId: 'project',
}));
vi.mock('../../../src/services/ai/assistantStream', () => ({ streamAssistantReply: fixture.stream }));
vi.mock('../../../src/services/chat/agentTaskService', () => ({ saveAgentTask: fixture.save }));
vi.mock('../../../src/store/useAppStore', () => ({ useAppStore: { getState: () => ({
  agentTasks: fixture.tasks, conversations: [], currentProjectId: fixture.currentProjectId,
  projectLoadStatus: 'ready', projects: [{ id: 'project' }],
  updateAgentTask: (id: string, patch: Partial<AgentTask>) => Object.assign(fixture.tasks.find((task) => task.id === id)!, patch),
  upsertAgentTask: (task: AgentTask) => { fixture.tasks[0] = task; },
}) } }));

beforeEach(() => {
  fixture.currentProjectId = 'project';
  fixture.tasks = [{ id: 'task', projectId: 'project', conversationId: 'conv', userMessageId: 'user',
    mode: 'collaborative', goal: '把它拆成三集', status: 'running', steps: [], modelRounds: 1, toolCallCount: 0,
    budget: { ...DEFAULT_AGENT_TASK_BUDGET }, createdAt: 1, updatedAt: 1 }];
  fixture.save.mockReset().mockResolvedValue(undefined);
  fixture.stream.mockReset();
});

function options() {
  return { taskId: 'task', projectId: 'project', goal: fixture.tasks[0].goal,
    resolvedModel: { selectionId: 'same-model', supportsTools: true } as NonNullable<StreamingCallOptions['resolvedModel']>,
    interjections: [] as string[], candidate: '我会创建分集。', signal: new AbortController().signal, assertCurrent: vi.fn(),
    evidence: { createdCount: 0, pendingCount: 0, blocked: false } };
}

function respond(text: string) {
  fixture.stream.mockImplementation(async ({ onEvent }) => {
    onEvent({ type: 'usage', inputTokens: 17, outputTokens: 3 });
    onEvent({ type: 'text.delta', delta: text });
    onEvent({ type: 'done', finishReason: 'stop' });
    return text;
  });
}

describe('分集交付复核', () => {
  it.each(['拆成六集', '不要创建分集', '怎么写 6 集大纲？', 'three episodes', 'ep. 2', '全６話', '에피소드 3개'])(
    '只根据主题进入核验，保留原文给语义判定：%s', (text) => {
      expect(isEpisodeDeliveryTopic(text, [], '')).toBe(true);
      expect(isEpisodeDeliveryTopic('前一轮的话题', [text], '')).toBe(true);
    });
  it('不把普通聊天送去核验', () => {
    expect(isEpisodeDeliveryTopic('改一下节点颜色', [], '已调整')).toBe(false);
  });
  it('领取一次独立调用，同一个模型不带工具、视觉材料、凭据或长篇草稿', async () => {
    respond('{"kind":"answer"}');
    const input = options();
    input.interjections.push('先只讨论大纲，token=private-value');
    input.candidate = '前'.repeat(500) + '不应重发的素材正文' + '后'.repeat(500);
    const first = reviewAgentCompletion(input);
    await expect(reviewAgentCompletion(input)).resolves.toEqual({ kind: 'blocked' });
    await expect(first).resolves.toEqual({ kind: 'answer' });
    expect(fixture.stream).toHaveBeenCalledOnce();
    const request = fixture.stream.mock.calls[0][0];
    expect(request).toMatchObject({ resolvedModel: input.resolvedModel, signal: input.signal,
      tools: [], trackAbort: false, resolveVisualReferences: false, sensitive: true });
    expect(JSON.parse(request.userMessage)).toMatchObject({ userRequest: input.goal,
      userUpdates: ['先只讨论大纲，[已脱敏凭据]'], receiptCounts: { created: 0, pending: 0, blocked: false } });
    expect(request.userMessage).not.toContain('不应重发的素材正文');
    expect(fixture.tasks[0]).toMatchObject({ modelRounds: 2, metrics: { inputTokens: 17, outputTokens: 3 },
      dispatches: [{ kind: 'model', phase: 'settled', outcome: 'succeeded' }] });
    expect(JSON.stringify(fixture.tasks[0])).not.toContain('private-value');
  });
  it.each(['{"kind":"episodes","expectedCount":0}', '{"kind":"episodes","expectedCount":61}',
    '{"kind":"episodes","tool":"series_split_episodes"}', '{"kind":"answer","expectedCount":2}', '{"kind":"mixed","expectedCount":2.5}',
    '{"kind":"mixed","expectedCount":2,"result":"done"}', '请直接创建'])(
    '拒绝范围外或不是固定合同的结果：%s', async (reply) => {
      respond(reply);
      await expect(reviewAgentCompletion(options())).resolves.toEqual({ kind: 'blocked' });
      expect(fixture.tasks[0].dispatches?.[0].outcome).toBe('failed');
    });
  it.each([undefined, 2])('混合请求保留用户明确给出的集数 %s，分集回执不能替代文本成果', async (count) => {
    fixture.tasks[0].goal = count === undefined ? '实际创建分集，并把修改建议发给我' : '实际创建两集，并把每集的大纲与修改建议发给我';
    const decision = count === undefined ? { kind: 'mixed' } : { kind: 'mixed', expectedCount: count };
    respond(JSON.stringify(decision));
    await expect(reviewAgentCompletion(options())).resolves.toEqual(decision);
    const prompt = fixture.stream.mock.calls[0][0].systemPrompt;
    expect(prompt).toContain('另一份文字成果或另一项操作');
    expect(prompt).toContain('创建时写入每集大纲');
  });
  it('等待核验前如果项目已经切换，既不调用模型也不计费', async () => {
    fixture.currentProjectId = 'other-project';
    await expect(reviewAgentCompletion(options())).rejects.toMatchObject({ code: 'CONTEXT_REFRESH_REQUIRED' });
    expect(fixture.tasks[0].modelRounds).toBe(1);
    expect(fixture.stream).not.toHaveBeenCalled();
    expect(fixture.save).not.toHaveBeenCalled();
  });
  it.each([false, true])('可以交付长文本答案，截断的用户要求不能启动补写（创建=%s）', async (create) => {
    fixture.tasks[0].goal = '剧本资料'.repeat(3000);
    respond(create ? '{"kind":"episodes","expectedCount":3}' : '{"kind":"answer"}');
    await expect(reviewAgentCompletion(options())).resolves.toEqual({ kind: create ? 'blocked' : 'answer' });
    expect(JSON.parse(fixture.stream.mock.calls[0][0].userMessage)).toMatchObject({ requestClipped: true });
  });
  it.each(['episodes', 'mixed'])('%s 已有拒绝或未知结果时，模型判定不能开启补写', async (kind) => {
    const input = options();
    input.evidence.blocked = true;
    respond(JSON.stringify({ kind, expectedCount: 3 }));
    await expect(reviewAgentCompletion(input)).resolves.toEqual({ kind: 'blocked' });
  });
  it.each(['episodes', 'mixed'])('%s 脱敏抹去用户原话时，留在短文本里的创建要求也不能启动补写', async (kind) => {
    const input = options();
    input.interjections.push('先看 /Users/me/private，不要真的创建');
    respond(JSON.stringify({ kind, expectedCount: 3 }));
    await expect(reviewAgentCompletion(input)).resolves.toEqual({ kind: 'blocked' });
    const request = fixture.stream.mock.calls[0][0];
    expect(JSON.parse(request.userMessage).requestClipped).toBe(true);
    expect(request.userMessage).not.toContain('/Users/me/private');
  });
  it('复核输入放不进原模型的窗口时不启动调用', async () => {
    const input = options();
    input.resolvedModel.contextSpec = { contextWindow: 128, outputBudget: 96, source: 'declared' };
    await expect(reviewAgentCompletion(input)).resolves.toEqual({ kind: 'blocked' });
    expect(fixture.tasks[0].modelRounds).toBe(1);
    expect(fixture.save).not.toHaveBeenCalled();
    expect(fixture.stream).not.toHaveBeenCalled();
  });
  it('保留正常结构化数量，Plan 在发出核验前退出', async () => {
    fixture.tasks[0].mode = 'plan';
    await expect(reviewAgentCompletion(options())).resolves.toEqual({ kind: 'blocked' });
    expect(fixture.stream).not.toHaveBeenCalled();
    fixture.tasks[0].mode = 'autonomous';
    respond('{"kind":"episodes","expectedCount":3}');
    await expect(reviewAgentCompletion(options())).resolves.toEqual({ kind: 'episodes', expectedCount: 3 });
  });
  it('落盘失败不请求模型', async () => {
    fixture.save.mockRejectedValueOnce(new Error('写盘失败'));
    await expect(reviewAgentCompletion(options())).rejects.toMatchObject({ code: 'AGENT_DURABILITY_FAILED' });
    expect(fixture.stream).not.toHaveBeenCalled();
  });
  it('落盘期间改成 Plan，会在请求发出前停止核验', async () => {
    fixture.save.mockImplementationOnce(async () => { fixture.tasks[0].mode = 'plan'; });
    await expect(reviewAgentCompletion(options())).resolves.toEqual({ kind: 'blocked' });
    expect(fixture.tasks[0]).toMatchObject({ modelRounds: 1, dispatches: [{ phase: 'not_started' }] });
    expect(fixture.stream).not.toHaveBeenCalled();
  });
  it.each(['episodes', 'mixed'])('%s 在核验结算期间切换 Plan，不能交付来迟的补写许可', async (kind) => {
    fixture.save.mockImplementation(async (task: AgentTask) => {
      if (task.dispatches?.some((dispatch) => dispatch.phase === 'settled')) fixture.tasks[0].mode = 'plan';
    });
    respond(JSON.stringify({ kind, expectedCount: 3 }));
    await expect(reviewAgentCompletion(options())).resolves.toEqual({ kind: 'blocked' });
    expect(fixture.stream).toHaveBeenCalledOnce();
  });
  it('核验返回前检查取消，不能交付来迟的分类', async () => {
    const controller = new AbortController();
    fixture.stream.mockImplementation(async ({ onEvent }) => {
      onEvent({ type: 'text.delta', delta: '{"kind":"episodes"}' });
      onEvent({ type: 'done', finishReason: 'stop' });
      controller.abort();
      return '';
    });
    await expect(reviewAgentCompletion({ ...options(), signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('分集持久回执', () => {
  const items = [{ title: '首集', outline: '相遇' }, { outline: '追寻' }, { outline: '重逢' }];
  function step(itemDigests: string[], createdIds: string[]): AgentStep {
    return { id: 'step', taskId: 'task', index: 0, kind: 'tool', title: '创建分集', status: 'succeeded', createdAt: 1, updatedAt: 1,
      toolCall: { toolId: 'series_split_episodes', callId: 'call', effect: 'canvas_write', retryCount: 0,
        episodeDelivery: { ownerId: 'owner', itemDigests, createdIds } } };
  }
  it('接受原清单的未提交尾项，并按当前目录核实每个已提交 ID', async () => {
    const hashes = await Promise.all(items.map(digestEpisodeDeliveryItem));
    const partial = step(hashes, ['a']);
    const live = new Set(['a', 'b', 'c']);
    const state = getEpisodeDeliveryState([partial], 'owner', live);
    expect(state).toEqual({ hasReceipt: true, createdCount: 1, pendingDigests: hashes.slice(1), blocked: false });
    expect(await matchesEpisodeRepairInput({ episodes: items.slice(1) }, state.pendingDigests)).toBe(true);
    expect(await matchesEpisodeRepairInput({ episodes: items }, state.pendingDigests)).toBe(false);
    expect(await matchesEpisodeRepairInput({ episodes: [items[2], items[1]] }, state.pendingDigests)).toBe(false);
    expect(getEpisodeDeliveryState([partial, step(hashes.slice(1), ['b', 'c'])], 'owner', live))
      .toEqual({ hasReceipt: true, createdCount: 3, pendingDigests: [], blocked: false });
    expect(getEpisodeDeliveryState([partial, step(hashes.slice(1), ['a', 'b'])], 'owner', live).blocked).toBe(true);
    expect(getEpisodeDeliveryState([partial], 'other-owner', live).blocked).toBe(true);
    expect(getEpisodeDeliveryState([partial], 'owner', new Set()).blocked).toBe(true);
    expect(getEpisodeDeliveryState([{ ...partial, status: 'skipped' }], 'owner', live).blocked).toBe(true);
  });
});
