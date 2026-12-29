/** 目录工程对同一任务的普通保存与团队图更新必须按读取到提交的完整顺序执行。 */
import { beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_AGENT_TASK_BUDGET, type AgentTask } from '../../src/types/agent';
import type { AgentTeamRun } from '../../src/types/agentTeam';
import { createDefaultTeamProfile } from '../../src/services/chat/teams/teamProfileService';
import { folderPutAgentTask, folderUpdateTeamRunCAS } from '../../src/services/projectStore/folderDomainRepository';

const ipc = vi.hoisted(() => ({ read: vi.fn(), commit: vi.fn() }));
vi.mock('../../src/services/projectStore/client', async (original) => ({
  ...await original<typeof import('../../src/services/projectStore/client')>(),
  projectStoreRead: ipc.read, projectStoreCommit: ipc.commit,
}));
vi.mock('../../src/services/projectStore/registryCache', async (original) => ({
  ...await original<typeof import('../../src/services/projectStore/registryCache')>(),
  rememberFolderTaskOwner: vi.fn(), rememberFolderConversationOwner: vi.fn(),
}));

const expected = { revision: 1, boardRevision: 1 };
const next = (run: AgentTeamRun): AgentTeamRun => ({ ...run, boardRevision: 2, callsUsed: 1 });
const profile = createDefaultTeamProfile('model');
const initial: AgentTask = {
  id: 'task', executionKind: 'team', projectId: 'episode', conversationId: 'chat', userMessageId: 'message',
  mode: 'autonomous', goal: '大纲', status: 'running', steps: [], modelRounds: 0, toolCallCount: 0,
  budget: { ...DEFAULT_AGENT_TASK_BUDGET }, createdAt: 1, updatedAt: 1,
  teamRun: {
    version: 2, ...expected, id: 'task', templateId: 'outline', source: 'assistant', profile,
    inputArtifact: { id: 'input', kind: 'input', label: '大纲', relativePath: 'agent-teams/task/input.json',
      sha256: 'a'.repeat(64), bytes: 1, createdAt: 1, parentArtifactIds: [] },
    modelFingerprints: { ...profile.roles }, stages: [], artifacts: [], callsUsed: 0, budgetTokensUsed: 0,
    usageKnown: false, usageReportedCalls: 0, unknownUsageCalls: 0, createdAt: 1,
  },
};
const rows = new Map<string, AgentTask>();
type Batch = { operations: { id: string; payloadJson: string }[] };

function save(owner: string, batch: Batch) {
  const op = batch.operations[0];
  rows.set(owner + '/' + op.id, JSON.parse(op.payloadJson));
}

beforeEach(() => {
  rows.clear();
  rows.set('series/task', initial);
  ipc.read.mockReset().mockImplementation(async (owner: string) => {
    const current = rows.get(owner + '/task');
    return current ? [structuredClone(current)] : [];
  });
  ipc.commit.mockReset().mockImplementation(async (owner: string, batch: Batch) => save(owner, batch));
});

function holdFirstCommit() {
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  ipc.commit.mockImplementationOnce(async (owner: string, batch: Batch) => {
    entered();
    await gate;
    save(owner, batch);
  });
  return { started, release };
}

it.each(['普通保存', '团队更新'])('%s 先提交时另一种写入都须重读最新版本', async (first) => {
  const hold = holdFirstCommit();
  const put = () => folderPutAgentTask('series', { ...initial, status: 'paused' });
  const cas = () => folderUpdateTeamRunCAS('series', 'task', expected, next);
  const earlier = first === '普通保存' ? put() : cas();
  await hold.started;
  const later = first === '普通保存' ? cas() : put();
  try {
    expect(ipc.read).toHaveBeenCalledTimes(1);
  } finally {
    hold.release();
    await Promise.all([earlier, later]);
  }
  expect(rows.get('series/task')).toMatchObject({
    projectId: 'episode', conversationId: 'chat', status: 'paused',
    teamRun: { boardRevision: 2, callsUsed: 1 },
  });
  expect(ipc.commit).toHaveBeenCalledTimes(2);
});

it('相同版本的同时更新只有第一次可以调用更新回调', async () => {
  const update = vi.fn(next);
  const run = () => folderUpdateTeamRunCAS('series', 'task', expected, update);
  const results = await Promise.allSettled([run(), run()]);
  expect(results[0].status).toBe('fulfilled');
  expect(results[1]).toMatchObject({ status: 'rejected', reason: new Error('TEAM_GRAPH_CAS_CONFLICT') });
  expect(update).toHaveBeenCalledTimes(1);
  expect(ipc.commit).toHaveBeenCalledTimes(1);
});

it('失败保留原错误，随后按实存版本校验，删除后不再推进', async () => {
  ipc.commit.mockRejectedValueOnce(new Error('工程已关闭'));
  const failed = folderPutAgentTask('series', initial);
  const invalid = folderUpdateTeamRunCAS('series', 'task', expected, (run) => run);
  const valid = folderUpdateTeamRunCAS('series', 'task', expected, next);
  await expect(failed).rejects.toThrow('工程已关闭');
  await expect(invalid).rejects.toThrow('团队图 CAS 必须推进有效版本');
  await expect(valid).resolves.toMatchObject({ teamRun: { boardRevision: 2 } });
  rows.clear();
  await expect(folderUpdateTeamRunCAS('series', 'task', expected, next)).rejects.toThrow('TEAM_GRAPH_CAS_CONFLICT');
  expect(ipc.commit).toHaveBeenCalledTimes(2);
});

it('不同工程同名任务和同一工程的其他任务可独立写入', async () => {
  const hold = holdFirstCommit();
  const pending = folderUpdateTeamRunCAS('series', 'task', expected, next);
  await hold.started;
  try {
    await Promise.all([
      folderPutAgentTask('series', { ...initial, id: 'other' }),
      folderPutAgentTask('second', { ...initial, projectId: 'second' }),
    ]);
    expect(rows.has('series/other')).toBe(true);
    expect(rows.has('second/task')).toBe(true);
  } finally {
    hold.release();
    await pending;
  }
});
