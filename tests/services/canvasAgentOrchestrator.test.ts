import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Edge, Node as RFNode } from '@xyflow/react';
import type { BaseNodeData } from '../../src/types';
import {
  createDefaultCanvasAgentData,
  createDefaultCanvasAgentGroupConfig,
} from '../../src/types/canvasAgent';
import {
  clearCanvasAgentEphemeralState,
  getCanvasAgentEphemeralSnapshot,
  upsertCanvasAgentLeadProposal,
} from '../../src/services/canvasAgent/canvasAgentHandoffStore';
import {
  applyCanvasAgentLeadProposal,
  buildLeadOrchestrationPrompt,
  extractLeadOpsBlock,
  parseAndValidateLeadProposal,
} from '../../src/services/canvasAgent/canvasAgentOrchestrator';

const mocks = vi.hoisted(() => ({
  streamAssistantReply: vi.fn(),
  resolveAssistantModel: vi.fn(),
  executeExternalAgent: vi.fn(),
  getExternalAgentStatusByProvider: vi.fn(),
  storeState: {
    currentProjectId: 'proj-lead-1' as string | null,
    canvasRevision: 1,
    getCurrentRevision: () => mocks.storeState.canvasRevision,
    nodes: [] as RFNode<BaseNodeData>[],
    edges: [] as Edge[],
    commitToHistory: vi.fn(),
    showToast: vi.fn(),
    updateNodeDataTransient: vi.fn((nodeId: string, patch: Partial<BaseNodeData>) => {
      mocks.storeState.nodes = mocks.storeState.nodes.map((node) => (
        node.id === nodeId ? { ...node, data: { ...node.data, ...patch } } : node
      ));
    }),
    applyCanvasAgentMutations: vi.fn((mutation: {
      createdNodes?: RFNode<BaseNodeData>[];
      updatedNodes?: Array<{ id: string; patch: Partial<BaseNodeData> }>;
      addedEdges?: Edge[];
      removedEdgeIds?: string[];
      groupResize?: { groupId: string; width: number; height: number };
    }) => {
      mocks.storeState.commitToHistory();
      let nextNodes = [...mocks.storeState.nodes, ...(mutation.createdNodes ?? [])];
      const patchMap = new Map((mutation.updatedNodes ?? []).map((u) => [u.id, u.patch]));
      nextNodes = nextNodes.map((node) => {
        let next = node;
        const patch = patchMap.get(node.id);
        if (patch) next = { ...next, data: { ...next.data, ...patch } };
        if (mutation.groupResize && node.id === mutation.groupResize.groupId) {
          next = {
            ...next,
            style: { ...next.style, width: mutation.groupResize.width, height: mutation.groupResize.height },
          };
        }
        return next;
      });
      const removed = new Set(mutation.removedEdgeIds ?? []);
      const surviving = mocks.storeState.edges.filter((edge) => !removed.has(edge.id));
      mocks.storeState.nodes = nextNodes;
      mocks.storeState.edges = [...surviving, ...(mutation.addedEdges ?? [])];
    }),
  },
}));

vi.mock('../../src/store/useAppStore', () => ({
  useAppStore: {
    getState: () => mocks.storeState,
  },
}));

vi.mock('../../src/services/ai/assistantStream', () => ({
  streamAssistantReply: mocks.streamAssistantReply,
  resolveAssistantModel: mocks.resolveAssistantModel,
}));

vi.mock('../../src/services/chat/externalAgents/externalAgentService', () => ({
  executeExternalAgent: mocks.executeExternalAgent,
  getExternalAgentStatusByProvider: mocks.getExternalAgentStatusByProvider,
  getExternalAgentCatalogSnapshot: () => [
    {
      id: 'claude-code',
      name: 'Claude Code',
      available: true,
      executionFingerprint: 'fp-cc',
      capabilities: {
        oneShot: true, cancel: true, progress: true, text: true, structuredResult: true,
        resume: false, fork: false, inheritsParentContext: false, hostTools: false,
      },
      models: [{ id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', isDefault: true }],
    },
  ],
}));

import {
  runCanvasAgentGroupWorkflow,
  runCanvasAgentWorkflow,
} from '../../src/services/canvasAgent/canvasAgentRuntime';

function makeAgent(
  id: string,
  x: number,
  y: number,
  overrides: Partial<ReturnType<typeof createDefaultCanvasAgentData>> = {},
  extra: Partial<RFNode<BaseNodeData>> = {},
): RFNode<BaseNodeData> {
  const canvasAgent = createDefaultCanvasAgentData(overrides.roleKind ?? 'general', overrides);
  return {
    id,
    type: 'ai-agent',
    position: { x, y },
    ...extra,
    data: {
      label: canvasAgent.roleTitle,
      type: 'ai-agent',
      role: 'generator',
      status: 'idle',
      output: '',
      nodeWidth: 320,
      nodeHeight: 224,
      canvasAgent,
      ...(extra.data ?? {}),
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  clearCanvasAgentEphemeralState();
  mocks.storeState.currentProjectId = 'proj-lead-1';
  mocks.storeState.canvasRevision = 1;
  mocks.storeState.nodes = [];
  mocks.storeState.edges = [];
  mocks.resolveAssistantModel.mockReturnValue({
    selectionId: 'deepseek/deepseek-chat',
    providerConfigId: 'deepseek',
    baseUrl: 'https://example.test',
    apiKey: '',
    modelName: 'deepseek-chat',
    protocol: { streamFormat: 'openai-sse' },
    chatApiProtocol: 'openai-compatible',
    usesChatApiProtocol: true,
    supportsVision: false,
  });
});

afterEach(() => {
  clearCanvasAgentEphemeralState();
});

describe('canvasAgentOrchestrator guardrails & layout', () => {
  it('blocks privilege escalation (isLead), workspace escalation, and out-of-scope mutations', () => {
    const leadA = makeAgent('lead-a', 0, 100, { isLead: true, leadPolicy: 'confirm', roleTitle: '主策划 A' });
    const leadB = makeAgent('lead-b', 0, 500, { isLead: true, leadPolicy: 'confirm', roleTitle: '主策划 B' });
    const workerOfB = makeAgent('worker-b', 400, 500, { managedByLeadId: 'lead-b', roleTitle: 'B 的编剧' });
    const unmanaged = makeAgent('free-node', 400, 900, { roleTitle: '独立节点' });
    const workerOfA = makeAgent('worker-a', 400, 100, { managedByLeadId: 'lead-a', roleTitle: 'A 的文案' });

    const rawText = [
      '我来编排团队：',
      '```canvas-agent-ops',
      JSON.stringify({
        summary: '尝试创建并调整成员',
        ops: [
          {
            op: 'create_agent',
            refId: 'w1',
            label: '新编剧',
            roleKind: 'architect',
            isLead: true,
            mode: 'workspace',
            platform: 'claude-code',
          },
          { op: 'update_agent', nodeId: 'lead-b', taskPrompt: '越权修改另一个主 Agent' },
          { op: 'update_agent', nodeId: 'worker-b', taskPrompt: '越权修改 B 的托管节点' },
          { op: 'update_agent', nodeId: 'free-node', taskPrompt: '越权修改独立节点' },
          { op: 'update_agent', nodeId: 'worker-a', taskPrompt: '合法更新自己托管的节点', isLead: true },
          { op: 'connect', sourceRef: 'SELF', targetRef: 'w1' },
          { op: 'connect', sourceRef: 'SELF', targetRef: 'free-node' },
        ],
      }),
      '```',
    ].join('\n');

    const { displayOutput, proposal } = parseAndValidateLeadProposal({
      projectId: 'proj-lead-1',
      leadNode: leadA,
      text: rawText,
      nodes: [leadA, leadB, workerOfB, unmanaged, workerOfA],
      edges: [],
    });

    expect(displayOutput).toBe('我来编排团队：');
    expect(proposal).not.toBeNull();
    // 合法保留：create_agent(降权为非Lead/creative)、update_agent(worker-a)、connect(SELF->w1)
    expect(proposal!.ops).toHaveLength(3);
    const created = proposal!.ops[0];
    expect(created.op).toBe('create_agent');
    if (created.op === 'create_agent') {
      expect(created.roleKind).toBe('general'); // architect 不会隐式提权
      expect(created.executionTarget).toEqual({
        kind: 'external-agent',
        providerId: 'claude-code',
        modelId: 'claude-sonnet-4-5',
      });
    }
    // 安全拦截原因必须透明记录
    expect(proposal!.blockedReasons.some((r) => r.includes('不可将新建节点设为新的主 Agent'))).toBe(true);
    expect(proposal!.blockedReasons.some((r) => r.includes('本地工作区权限'))).toBe(true);
    expect(proposal!.blockedReasons.some((r) => r.includes('lead-b'))).toBe(true);
    expect(proposal!.blockedReasons.some((r) => r.includes('worker-b'))).toBe(true);
    expect(proposal!.blockedReasons.some((r) => r.includes('free-node'))).toBe(true);
  });

  it('supports multiple Lead Agents with independent simultaneous pending proposals', () => {
    const leadA = makeAgent('lead-a', 0, 0, { isLead: true, leadPolicy: 'confirm' });
    const leadB = makeAgent('lead-b', 0, 400, { isLead: true, leadPolicy: 'plan' });

    const propA = parseAndValidateLeadProposal({
      projectId: 'proj-lead-1',
      leadNode: leadA,
      text: '```canvas-agent-ops\n{"summary":"A组方案","ops":[{"op":"create_agent","refId":"a1","label":"A编剧"}]}\n```',
      nodes: [leadA, leadB],
      edges: [],
    }).proposal!;

    const propB = parseAndValidateLeadProposal({
      projectId: 'proj-lead-1',
      leadNode: leadB,
      text: '```canvas-agent-ops\n{"summary":"B组方案","ops":[{"op":"create_agent","refId":"b1","label":"B导演"}]}\n```',
      nodes: [leadA, leadB],
      edges: [],
    }).proposal!;

    upsertCanvasAgentLeadProposal(propA);
    upsertCanvasAgentLeadProposal(propB);

    const active = getCanvasAgentEphemeralSnapshot().proposals;
    expect(active).toHaveLength(2);
    expect(active.map((p) => p.leadNodeId)).toEqual(['lead-a', 'lead-b']);
  });

  it('applies proposal atomically inside a GroupNode, resizes group, wires review loop, and binds managedByLeadId', () => {
    const group: RFNode<BaseNodeData> = {
      id: 'group-1',
      type: 'group',
      position: { x: 100, y: 100 },
      style: { width: 420, height: 320 },
      data: {
        label: '短剧创作组',
        type: 'ai-agent',
        groupId: 'group-1',
        color: '#6366f1',
        agentGroup: createDefaultCanvasAgentGroupConfig({ sharedGoal: '赛博朋克短剧' }),
      },
    };
    const lead = makeAgent('lead-1', 24, 48, { isLead: true, leadPolicy: 'confirm' }, { parentId: 'group-1' });
    mocks.storeState.nodes = [group, lead];
    mocks.storeState.edges = [];

    const text = [
      '已规划编剧与审稿节点。',
      '```canvas-agent-ops',
      JSON.stringify({
        summary: '搭建编剧+审稿闭环',
        dispatch: true,
        ops: [
          { op: 'create_agent', refId: 'writer', label: '编剧', roleKind: 'writer' },
          { op: 'create_agent', refId: 'reviewer', label: '审稿', roleKind: 'reviewer', isReviewer: true, maxReviewRounds: 9 },
          { op: 'connect', sourceRef: 'SELF', targetRef: 'writer' },
          { op: 'connect', sourceRef: 'writer', targetRef: 'reviewer' },
          { op: 'set_review_loop', reviewerRef: 'reviewer', targetRef: 'writer', maxReviewRounds: 9 },
        ],
      }),
      '```',
    ].join('\n');

    const { proposal } = parseAndValidateLeadProposal({
      projectId: 'proj-lead-1',
      leadNode: lead,
      text,
      nodes: mocks.storeState.nodes,
      edges: mocks.storeState.edges,
    });
    expect(proposal).not.toBeNull();
    upsertCanvasAgentLeadProposal(proposal!);

    const result = applyCanvasAgentLeadProposal(proposal!);
    expect(result.createdNodeIds).toHaveLength(2);
    expect(result.addedEdgeCount).toBe(3);
    expect(mocks.storeState.applyCanvasAgentMutations).toHaveBeenCalledTimes(1);
    expect(mocks.storeState.commitToHistory).toHaveBeenCalledTimes(1);

    const createdNodes = mocks.storeState.nodes.filter((n) => result.createdNodeIds.includes(n.id));
    expect(createdNodes).toHaveLength(2);
    for (const node of createdNodes) {
      expect(node.parentId).toBe('group-1');
      expect(node.data.canvasAgent?.isLead).toBe(false);
      expect(node.data.canvasAgent?.managedByLeadId).toBe('lead-1');
    }
    const reviewerNode = createdNodes.find((n) => n.data.label === '审稿');
    expect(reviewerNode?.data.canvasAgent?.maxReviewRounds).toBe(5); // 硬上限截断为 5

    // 分组容器自动扩充避免新建成员被裁切
    const updatedGroup = mocks.storeState.nodes.find((n) => n.id === 'group-1');
    expect(Number(updatedGroup?.style?.width)).toBeGreaterThan(420);
    expect(getCanvasAgentEphemeralSnapshot().proposals).toHaveLength(0);
  });

  it('builds orchestration prompt and strips ops block cleanly', () => {
    const lead = makeAgent('lead-1', 0, 0, { isLead: true });
    const prompt = buildLeadOrchestrationPrompt(lead, [lead], []);
    expect(prompt).toContain('canvas-agent-ops');
    expect(prompt).toContain('claude-code');
    const extracted = extractLeadOpsBlock('正文方案\n```canvas-agent-ops\n{"ops":[]}\n```');
    expect(extracted.displayOutput).toBe('正文方案');
    expect(extracted.rawJson).toBe('{"ops":[]}');
  });
});

describe('Lead runtime policies & Agent Group workflow', () => {
  it('queues pending proposal under confirm policy without mutating canvas', async () => {
    const lead = makeAgent('lead-1', 0, 0, { isLead: true, leadPolicy: 'confirm' });
    mocks.storeState.nodes = [lead];
    mocks.storeState.edges = [];

    mocks.streamAssistantReply.mockResolvedValue([
      '建议新增一位编剧负责正文。',
      '```canvas-agent-ops',
      '{"summary":"新增编剧","ops":[{"op":"create_agent","refId":"w","label":"编剧","roleKind":"writer"},{"op":"connect","sourceRef":"SELF","targetRef":"w"}]}',
      '```',
    ].join('\n'));

    await runCanvasAgentWorkflow('lead-1', { mode: 'single' });

    expect(mocks.storeState.nodes).toHaveLength(1);
    expect(mocks.storeState.nodes[0].data.output).toBe('建议新增一位编剧负责正文。');
    expect(getCanvasAgentEphemeralSnapshot().proposals).toHaveLength(1);
    expect(getCanvasAgentEphemeralSnapshot().proposals[0].leadNodeId).toBe('lead-1');
  });

  it('auto-applies and dispatches newly spawned worker under auto policy', async () => {
    const lead = makeAgent('lead-auto', 0, 0, { isLead: true, leadPolicy: 'auto' });
    mocks.storeState.nodes = [lead];
    mocks.storeState.edges = [];

    let callNum = 0;
    mocks.streamAssistantReply.mockImplementation(async () => {
      callNum += 1;
      if (callNum === 1) {
        return [
          '自动创建并派单给视觉导演。',
          '```canvas-agent-ops',
          '{"summary":"自动建导演","dispatch":true,"ops":[{"op":"create_agent","refId":"dir","label":"视觉导演","roleKind":"director"},{"op":"connect","sourceRef":"SELF","targetRef":"dir"}]}',
          '```',
        ].join('\n');
      }
      return '赛博朋克雨夜特写镜头提示词已完成';
    });

    const summary = await runCanvasAgentWorkflow('lead-auto', { mode: 'single' });

    expect(summary.callsUsed).toBe(2);
    expect(mocks.storeState.nodes).toHaveLength(2);
    const createdDirector = mocks.storeState.nodes.find((n) => n.id !== 'lead-auto');
    expect(createdDirector?.data.output).toBe('赛博朋克雨夜特写镜头提示词已完成');
  });

  it('runs GroupNode Agent team workflow and injects sharedGroupGoal into members', async () => {
    const group: RFNode<BaseNodeData> = {
      id: 'grp-team',
      type: 'group',
      position: { x: 0, y: 0 },
      data: {
        label: '分镜协作组',
        type: 'ai-agent',
        groupId: 'grp-team',
        color: '#6366f1',
        agentGroup: createDefaultCanvasAgentGroupConfig({
          enabled: true,
          sharedGoal: '保持胶片颗粒感与冷暖对比',
          maxCalls: 6,
        }),
      },
    };
    const a = makeAgent('m1', 20, 50, { roleKind: 'writer' }, { parentId: 'grp-team' });
    const b = makeAgent('m2', 380, 50, { roleKind: 'director' }, { parentId: 'grp-team' });
    mocks.storeState.nodes = [group, a, b];
    mocks.storeState.edges = [{ id: 'e1', source: 'm1', target: 'm2' }];

    const receivedPrompts: string[] = [];
    mocks.streamAssistantReply.mockImplementation(async ({ userMessage }: { userMessage: string }) => {
      receivedPrompts.push(userMessage);
      return '组内成员输出完成';
    });

    const summary = await runCanvasAgentGroupWorkflow('grp-team');
    expect(summary.callsUsed).toBe(2);
    expect(receivedPrompts).toHaveLength(2);
    expect(receivedPrompts[0]).toContain('保持胶片颗粒感与冷暖对比');
    expect(receivedPrompts[1]).toContain('保持胶片颗粒感与冷暖对比');
  });
});
