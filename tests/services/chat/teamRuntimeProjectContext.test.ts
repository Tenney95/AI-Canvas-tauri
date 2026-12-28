import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentTeamProfile, AgentTeamRun, TeamArtifactReference, TeamGraphDefinition, TeamReaderConfig } from '../../../src/types/agentTeam';
import type { TeamModelResult } from '../../../src/services/chat/teams/teamModelExecutor';

const model = vi.hoisted(() => ({ execute: vi.fn(), fingerprint: vi.fn(), saveArtifact: vi.fn(), readArtifact: vi.fn() }));
vi.mock('../../../src/services/chat/teams/teamModelExecutor', async (original) => ({
  ...await original<typeof import('../../../src/services/chat/teams/teamModelExecutor')>(), executeTeamModel: model.execute,
  fingerprintTeamModel: model.fingerprint }));
vi.mock('../../../src/services/chat/agentTaskService', async (original) => ({
  ...await original<typeof import('../../../src/services/chat/agentTaskService')>(), saveAgentTask: vi.fn(async () => {}) }));
vi.mock('../../../src/services/indexedDbService', async (original) => ({
  ...await original<typeof import('../../../src/services/indexedDbService')>(), updateTeamRunCAS: vi.fn(async () => {}) }));
vi.mock('../../../src/services/chat/teams/teamArtifactService', () => ({
  readTeamArtifactText: model.readArtifact,
  hashTeamText: vi.fn(async () => 'a'.repeat(64)), saveTeamArtifact: model.saveArtifact }));
vi.mock('../../../src/services/chat/contextManager', async (original) => ({
  ...await original<typeof import('../../../src/services/chat/contextManager')>(), resolveAssistantContextSpec: () => ({ inputBudget: 100000 }) }));

import { useAppStore } from '../../../src/store/useAppStore';
import { captureAgentProjectScope } from '../../../src/services/chat/agentProjectContext';
import { createDefaultTeamProfile } from '../../../src/services/chat/teams/teamProfileService';
import { amendTeamRun, captureTeamModelFingerprints, executeTeamRun, prepareTeamRun } from '../../../src/services/chat/teams/teamRuntime';
import { createTemplateTeamGraph } from '../../../src/services/chat/teams/teamGraphService';
import { unmaterializedTeamDispatches } from '../../../src/services/chat/agentDurabilityService';
import { TeamModelReturnedError } from '../../../src/services/chat/teams/teamModelExecutor';

const artifact = (id: string, stageId?: string): TeamArtifactReference => ({ id, kind: stageId ? 'outline' : 'input',
  label: id, relativePath: `agent-teams/run/${id}.json`, sha256: 'a'.repeat(64), bytes: 1, createdAt: 1,
  stageId, roleId: stageId ? 'architect' : undefined, parentArtifactIds: [] });

function arrangeTeam(): string {
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({ currentProjectId: 'episode-a', projectLoadStatus: 'ready', switchingProjectName: null,
    projects: [{ id: 'series', name: '剧集', createdAt: 1, updatedAt: 1 },
      { id: 'episode-a', parentId: 'series', name: '画布 A', createdAt: 1, updatedAt: 1 },
      { id: 'episode-b', parentId: 'series', name: '工作台 B', createdAt: 1, updatedAt: 1 },
      { id: 'other', name: '其他项目', createdAt: 1, updatedAt: 1 }] });
  const graph: TeamGraphDefinition = { version: 1, finalTaskId: 'structure', nodes: [
    { id: 'structure', roleId: 'architect', title: '结构', kind: 'outline', dependsOn: [] }] };
  const profile = { ...createDefaultTeamProfile('model'), graph };
  const task = useAppStore.getState().createAgentTask({ taskId: 'team-context-run', executionKind: 'team', projectId: 'episode-b',
    conversationId: 'conv-team', userMessageId: 'user-team', mode: 'autonomous', goal: '整理本集' });
  const teamRun: AgentTeamRun = { version: 2, revision: 1, boardRevision: 0, id: task.id, graph, templateId: 'outline',
    source: 'script-workbench', target: { kind: 'episode', seriesId: 'series', episodeId: 'episode-b', field: 'outline',
      expectedHash: 'a'.repeat(64), label: '本集' }, profile, inputArtifact: artifact('input'),
    modelFingerprints: { architect: 'a'.repeat(64), writer: '', continuity: '', dialogue: '', director: '', storyboard: '', editor: '' },
    stages: [{ id: 'structure', roleId: 'architect', title: '结构', modelId: 'model', modelFingerprint: 'a'.repeat(64),
      executionTarget: { kind: 'text-model', modelId: 'model' }, taskRevision: 0, status: 'pending', attempts: 0, usageKnown: false }],
    artifacts: [], callsUsed: 0, budgetTokensUsed: 0, usageKnown: false, usageReportedCalls: 0, unknownUsageCalls: 0, createdAt: 1 };
  useAppStore.getState().updateAgentTask(task.id, { status: 'running', teamRun,
    projectScope: captureAgentProjectScope(useAppStore.getState(), { ...task, teamRun }) });
  return task.id;
}

beforeEach(() => {
  model.execute.mockReset();
  model.fingerprint.mockReset().mockResolvedValue('a'.repeat(64));
  model.readArtifact.mockReset().mockResolvedValue(JSON.stringify({ version: 1, prompt: '整理本集', materials: '' }));
  model.saveArtifact.mockReset().mockImplementation(async (input: { kind: string; stageId: string; assertCurrent?: () => void }) => {
    input.assertCurrent?.(); return artifact(`${input.kind}-result`, input.stageId);
  });
});

async function arrangeReaderRun(templateId: 'outline' | 'script', voteCount: number): Promise<string> {
  const taskId = arrangeTeam();
  const task = useAppStore.getState().agentTasks.find((item) => item.id === taskId)!;
  const bodies = new Map<string, string>();
  model.saveArtifact.mockImplementation(async (input: { kind: TeamArtifactReference['kind']; label: string; text: string;
    stageId?: string; roleId?: TeamArtifactReference['roleId']; parentArtifactIds?: string[]; assertCurrent?: () => void }) => {
    input.assertCurrent?.();
    const id = `${input.kind}-${input.stageId ?? 'source'}`;
    bodies.set(id, input.text);
    return { ...artifact(id), kind: input.kind, label: input.label, stageId: input.stageId, roleId: input.roleId,
      parentArtifactIds: input.parentArtifactIds ?? [] } satisfies TeamArtifactReference;
  });
  model.readArtifact.mockImplementation(async (_projectId, reference: TeamArtifactReference) => {
    const text = bodies.get(reference.id);
    if (text === undefined) throw new Error('Missing artifact source');
    return text;
  });
  const readers = Array.from({ length: voteCount }, (_, index): TeamReaderConfig => ({
    id: `r${index}`, type: index === 0 ? 'causality' : 'continuity', scope: 'outline', modelId: `reader-model-${index}`,
  }));
  const graph: TeamGraphDefinition = templateId === 'outline' ? task.teamRun!.graph! : {
    version: 1, finalTaskId: 'draft', nodes: [{ id: 'draft', roleId: 'writer', title: '主笔', kind: 'draft', dependsOn: [] }],
  };
  const teamRun = await prepareTeamRun({ taskId, projectId: task.projectId, conversationId: task.conversationId,
    profile: { ...task.teamRun!.profile, graph, readers }, templateId, prompt: '整理本集', originalText: '原稿',
    context: { source: 'script-workbench', target: { ...task.teamRun!.target!, field: templateId === 'outline' ? 'outline' : 'script' } },
    ...(templateId === 'script' ? { outlineForReaders: '保存时已确认的集纲' } : {}),
  });
  useAppStore.getState().updateAgentTask(taskId, { teamRun });
  return taskId;
}

describe('团队读者判定与交付', () => {
  it('实际执行所有读者后依严格多数发布通过的最终大纲', async () => {
    const taskId = await arrangeReaderRun('outline', 3);
    model.execute.mockImplementation(async ({ stageId, userPrompt }: { stageId: string; userPrompt: string }) => {
      if (stageId.startsWith('reader-')) {
        expect(userPrompt).toContain('最终大纲');
        expect(useAppStore.getState().agentTasks.find((item) => item.id === taskId)?.teamRun?.resultArtifactId).toBeUndefined();
      }
      const text = stageId === 'structure' ? '最终大纲' : stageId === 'reader-r2' ? 'false' : 'true';
      return { text, usageKnown: true, inputTokens: 10, outputTokens: 1 };
    });

    await expect(executeTeamRun(taskId, new AbortController().signal)).resolves.toBe('completed');
    const run = useAppStore.getState().agentTasks.find((item) => item.id === taskId)!.teamRun!;
    expect(run.resultArtifactId).toBe('outline-structure');
    expect(run.callsUsed).toBe(4);
    expect(run.stages.filter((stage) => stage.roleId === 'reader').map((stage) => stage.readerVerdict)).toEqual([true, true, false]);
    expect(model.saveArtifact.mock.calls.filter(([input]) => input.kind === 'reader-verdict').map(([input]) => input.parentArtifactIds))
      .toEqual(Array.from({ length: 3 }, () => ['input-source', 'outline-structure']));
  });

  it.each([
    { output: 'false', errorCode: 'TEAM_READER_REJECTED', status: 'completed' },
    { output: '不通过。另有解释', errorCode: 'TEAM_PAUSED', status: 'failed' },
  ])('在主笔前处理最后一票 $output，保留已完成的独立判定', async ({ output, errorCode, status }) => {
    const taskId = await arrangeReaderRun('script', 2);
    model.execute.mockImplementation(async ({ stageId, userPrompt }: { stageId: string; userPrompt: string }) => {
      expect(userPrompt).toContain('保存时已确认的集纲');
      return { text: stageId === 'reader-r0' ? 'true' : output, usageKnown: true, inputTokens: 10, outputTokens: 1 };
    });

    await expect(executeTeamRun(taskId, new AbortController().signal)).resolves.toBe('paused');
    const task = useAppStore.getState().agentTasks.find((item) => item.id === taskId)!;
    expect(task.errorCode).toBe(errorCode);
    expect(task.teamRun?.resultArtifactId).toBeUndefined();
    expect(task.teamRun?.stages).toMatchObject([{ id: 'draft', status: 'pending' },
      { id: 'reader-r0', status: 'completed', readerVerdict: true }, { id: 'reader-r1', status }]);
    expect(model.execute.mock.calls.map(([input]) => input.stageId).sort()).toEqual(['reader-r0', 'reader-r1']);
    if (output === 'false') {
      await expect(executeTeamRun(taskId, new AbortController().signal)).resolves.toBe('paused');
      expect(model.execute).toHaveBeenCalledTimes(2);
    }
  });
});

describe('团队项目租约与真实调用回执', () => {
  function writerOverrides() {
    const graph = createTemplateTeamGraph('script');
    graph.nodes.find(node => node.id === 'revision')!.modelId = 'revision-model';
    const profile = { ...createDefaultTeamProfile('default-model'), graph };
    model.fingerprint.mockImplementation(async (_projectId, id) =>
      (id === 'revision-model' ? 'b' : 'a').repeat(64));
    return { taskId: 'team-prepare', projectId: 'project', conversationId: 'conv',
      templateId: 'script' as const, profile, prompt: '整理本集' };
  }

  it('修订单独选模型时，提交期间只改修订连接也会在保存材料之前停止', async () => {
    const input = writerOverrides();
    const snapshot = await captureTeamModelFingerprints(input.projectId, input.profile, input.templateId);
    model.fingerprint.mockResolvedValue('a'.repeat(64));
    await expect(prepareTeamRun({ ...input, modelFingerprints: snapshot })).rejects.toThrow('团队模型配置发生变化');
    expect(model.saveArtifact).not.toHaveBeenCalled();
    expect(model.execute).not.toHaveBeenCalled();
  });

  it.each(['default-model', 'revision-model'])('保存材料期间 %s 的连接变化不能被当作已确认的模型', async (changed) => {
    const input = writerOverrides();
    model.saveArtifact.mockImplementationOnce(async () => {
      model.fingerprint.mockImplementation(async (_projectId, id) =>
        (id === changed ? 'c' : id === 'revision-model' ? 'b' : 'a').repeat(64));
      return artifact('input');
    });
    await expect(prepareTeamRun(input)).rejects.toThrow('团队模型配置发生变化');
    expect(model.execute).not.toHaveBeenCalled();
  });

  it('起草和修订各自冻结模型，补充任务时复核修订连接且旧角色记录保持不变', async () => {
    const taskId = arrangeTeam();
    const input = writerOverrides();
    const teamRun = await prepareTeamRun({ ...input, taskId, projectId: 'episode-b', conversationId: 'conv-team' });
    expect(teamRun.stages.find(stage => stage.id === 'draft')?.modelFingerprint).toBe('a'.repeat(64));
    expect(teamRun.stages.find(stage => stage.id === 'revision')?.modelFingerprint).toBe('b'.repeat(64));
    expect(teamRun.modelFingerprints).toEqual({ ...createDefaultTeamProfile('a'.repeat(64)).roles, architect: '' });
    useAppStore.getState().updateAgentTask(taskId, { teamRun, status: 'paused' });
    model.fingerprint.mockResolvedValue('a'.repeat(64));
    await expect(amendTeamRun(taskId, '保留第二场')).rejects.toThrow('团队成员模型配置已变化');
    expect(model.saveArtifact).toHaveBeenCalledTimes(1);
    expect(model.execute).not.toHaveBeenCalled();
  });

  it('旧任务仅复核冻结成员，不按新模板要求导演与分镜模型', async () => {
    const roles = { architect: 'model', writer: 'model', continuity: 'model', dialogue: 'model', editor: 'model' };
    const profile = { ...createDefaultTeamProfile(), roles } as unknown as AgentTeamProfile;
    const frozen = (['writer', 'continuity', 'dialogue', 'editor', 'writer'] as const).map((roleId) => ({ roleId }));
    const fingerprints = await captureTeamModelFingerprints('project', profile, 'script', frozen);
    expect(model.fingerprint).toHaveBeenCalledTimes(4);
    expect(fingerprints).toEqual({ architect: '', writer: 'a'.repeat(64), continuity: 'a'.repeat(64),
      dialogue: 'a'.repeat(64), director: '', storyboard: '', editor: 'a'.repeat(64) });
    expect(profile.roles).not.toHaveProperty('director');
    expect(profile.roles).not.toHaveProperty('storyboard');
    await expect(captureTeamModelFingerprints('project', profile, 'script')).rejects.toThrow('选择文本模型');
  });

  it('旧任务没有 scope 时整段执行只捕获一次，等待读取后不从新 epoch 取得付费权限', async () => {
    const taskId = arrangeTeam();
    useAppStore.getState().updateAgentTask(taskId, { projectScope: undefined });
    let enter!: () => void;
    let finish!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    model.readArtifact.mockImplementationOnce(async () => { enter(); await gate; return JSON.stringify({ version: 1, prompt: '原请求', materials: '' }); });
    const executing = executeTeamRun(taskId, new AbortController().signal);
    await entered;
    useAppStore.setState((state) => ({ projects: state.projects.map((project) => project.id === 'episode-b' ? { ...project, exchangeEpoch: 1 } : project) }));
    finish();
    await expect(executing).resolves.toBe('paused');
    expect(model.execute).not.toHaveBeenCalled();
    expect(useAppStore.getState().agentTasks.find((item) => item.id === taskId)?.teamRun?.callsUsed).toBe(0);
  });

  it.each([
    { inputTokens: 7, outputTokens: 3 }, { inputTokens: 0, outputTokens: 0 },
    { inputTokens: 7, outputTokens: undefined }, { inputTokens: undefined, outputTokens: 3 },
  ])('仅收到用量时结算已知字段，保持结果待核实且不重投 %#', async ({ inputTokens, outputTokens }) => {
    const taskId = arrangeTeam();
    const live = () => useAppStore.getState().agentTasks.find((item) => item.id === taskId)!;
    const usageKnown = inputTokens !== undefined && outputTokens !== undefined;
    let reservation = 0;
    model.execute.mockImplementationOnce(async () => {
      reservation = live().teamRun!.budgetTokensUsed;
      throw new TeamModelReturnedError('未返回正文', { text: '', inputTokens, outputTokens, usageKnown }, undefined);
    });
    await expect(executeTeamRun(taskId, new AbortController().signal)).resolves.toBe('paused');
    expect(reservation).toBeGreaterThan(10);
    const task = live();
    expect(task.dispatches?.[0]?.phase).toBe('outcome_unknown');
    expect(task.dispatches?.[0]?.outcome).toBeUndefined();
    expect(task.dispatches?.[0]?.materializationBlocked).toBeUndefined();
    expect(task.teamRun).toMatchObject({ callsUsed: 1, usageKnown, budgetTokensUsed: usageKnown ? inputTokens + outputTokens : reservation,
      usageReportedCalls: usageKnown ? 1 : 0, unknownUsageCalls: usageKnown ? 0 : 1 });
    expect(task.teamRun?.inputTokens).toBe(inputTokens);
    expect(task.teamRun?.outputTokens).toBe(outputTokens);
    expect(task.teamRun?.stages[0]).toMatchObject({ status: 'failed', usageKnown, inputTokens, outputTokens });
    expect(task.metrics).toMatchObject({ inputTokens: inputTokens ?? 0, outputTokens: outputTokens ?? 0 });
    expect(model.saveArtifact).not.toHaveBeenCalled();
    await expect(executeTeamRun(taskId, new AbortController().signal)).resolves.toBe('paused');
    expect(model.execute).toHaveBeenCalledTimes(1);
    expect(live().teamRun?.budgetTokensUsed).toBe(task.teamRun?.budgetTokensUsed);
  });

  it('完整返回后本地长度/取消复核失败仍结算已知失败与实际用量，不自动修正重试', async () => {
    const taskId = arrangeTeam();
    model.execute.mockRejectedValueOnce(new TeamModelReturnedError('输出未完成', {
      text: '部分正文', usageKnown: true, inputTokens: 10, outputTokens: 20 }, false));
    await expect(executeTeamRun(taskId, new AbortController().signal)).resolves.toBe('paused');
    const task = useAppStore.getState().agentTasks.find((item) => item.id === taskId)!;
    expect(task.teamRun).toMatchObject({ callsUsed: 1, budgetTokensUsed: 30, usageReportedCalls: 1, unknownUsageCalls: 0 });
    expect(task.dispatches?.[0]).toMatchObject({ phase: 'settled', outcome: 'failed', materializationBlocked: true });
    expect(unmaterializedTeamDispatches(task)).toHaveLength(1);
    expect(model.execute).toHaveBeenCalledTimes(1);
    expect(model.saveArtifact).not.toHaveBeenCalled();
    await expect(executeTeamRun(taskId, new AbortController().signal)).resolves.toBe('paused');
    expect(model.execute).toHaveBeenCalledTimes(1);
  });
  it('画布 A 的同剧工作台 B 使用 Episode scope，可执行原团队且预算只累计一次', async () => {
    const taskId = arrangeTeam();
    model.execute.mockResolvedValue({ text: '本集候选', usageKnown: true, inputTokens: 10, outputTokens: 20 });
    await expect(executeTeamRun(taskId, new AbortController().signal)).resolves.toBe('completed');
    const task = useAppStore.getState().agentTasks.find((item) => item.id === taskId)!;
    expect(task.projectScope).toMatchObject({ kind: 'episode', episodeId: 'episode-b' });
    expect(task.teamRun).toMatchObject({ callsUsed: 1, budgetTokensUsed: 30, usageReportedCalls: 1, unknownUsageCalls: 0 });
    expect(useAppStore.getState().currentProjectId).toBe('episode-a');
    expect(model.execute).toHaveBeenCalledTimes(1);
  });

  it.each(['switch', 'epoch'] as const)('模型返回后发生 %s，保留实际用量/settled 回执，拒绝旧产物和普通继续重投', async (boundary) => {
    const taskId = arrangeTeam();
    let enter!: () => void;
    let finish!: (result: TeamModelResult) => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    model.execute.mockImplementationOnce(() => new Promise<TeamModelResult>((resolve) => { finish = resolve; enter(); }));
    const executing = executeTeamRun(taskId, new AbortController().signal);
    await entered;
    const projects = useAppStore.getState().projects;
    if (boundary === 'switch') useAppStore.setState({ currentProjectId: 'other' });
    else useAppStore.setState({ projects: projects.map((project) => project.id === 'episode-b' ? { ...project, exchangeEpoch: 1 } : project) });
    finish({ text: '迟到旧候选', usageKnown: true, inputTokens: 10, outputTokens: 20 });
    await expect(executing).resolves.toBe('paused');
    const task = useAppStore.getState().agentTasks.find((item) => item.id === taskId)!;
    expect(task.teamRun).toMatchObject({ callsUsed: 1, budgetTokensUsed: 30, usageReportedCalls: 1, unknownUsageCalls: 0 });
    expect(task.dispatches?.[0]).toMatchObject({ phase: 'settled', outcome: 'succeeded' });
    expect(unmaterializedTeamDispatches(task)).toHaveLength(1);
    expect(model.saveArtifact).not.toHaveBeenCalled();
    useAppStore.setState({ currentProjectId: 'episode-a', projects });
    await expect(executeTeamRun(taskId, new AbortController().signal)).resolves.toBe('paused');
    expect(model.execute).toHaveBeenCalledTimes(1);
  });
});
