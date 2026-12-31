import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Edge, Node as RFNode } from '@xyflow/react';
import type { BaseNodeData } from '../../src/types';
import {
  createDefaultCanvasAgentData,
  parseReviewerVerdict,
  resolveCanvasAgentPlatform,
} from '../../src/types/canvasAgent';
import {
  buildCanvasAgentExecutionPlan,
  collectCanvasAgentUpstreamContext,
} from '../../src/services/canvasAgent/canvasAgentGraph';
import {
  clearCanvasAgentEphemeralState,
  getCanvasAgentEphemeralSnapshot,
} from '../../src/services/canvasAgent/canvasAgentHandoffStore';

const mocks = vi.hoisted(() => ({
  streamAssistantReply: vi.fn(),
  resolveAssistantModel: vi.fn(),
  executeExternalAgent: vi.fn(),
  getExternalAgentStatusByProvider: vi.fn(),
  storeState: {
    currentProjectId: 'proj-agent-1' as string | null,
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
  getExternalAgentCatalogSnapshot: () => [],
}));

import { runCanvasAgentWorkflow, stopCanvasAgentNode } from '../../src/services/canvasAgent/canvasAgentRuntime';

function makeAgentNode(
  id: string,
  x: number,
  overrides: Partial<ReturnType<typeof createDefaultCanvasAgentData>> = {},
  extraData: Partial<BaseNodeData> = {},
): RFNode<BaseNodeData> {
  const canvasAgent = createDefaultCanvasAgentData(overrides.roleKind ?? 'general', overrides);
  return {
    id,
    type: 'ai-agent',
    position: { x, y: 100 },
    data: {
      label: extraData.label ?? canvasAgent.roleTitle,
      type: 'ai-agent',
      role: 'generator',
      status: 'idle',
      output: '',
      canvasAgent,
      ...extraData,
    },
  };
}

function makeEdge(id: string, source: string, target: string): Edge {
  return { id, source, target, sourceHandle: 'right', targetHandle: 'left' };
}

beforeEach(() => {
  vi.clearAllMocks();
  clearCanvasAgentEphemeralState();
  mocks.storeState.currentProjectId = 'proj-agent-1';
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
  mocks.getExternalAgentStatusByProvider.mockResolvedValue({
    available: true,
    executionFingerprint: 'fp-claude-1',
    models: [{ id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' }],
  });
});

afterEach(() => {
  clearCanvasAgentEphemeralState();
});

describe('canvasAgent types & graph analyzer', () => {
  it('resolves mascot platforms for external CLIs and built-in model families', () => {
    expect(resolveCanvasAgentPlatform({ kind: 'external-agent', providerId: 'claude-code', modelId: 'claude-sonnet' })).toBe('claude-code');
    expect(resolveCanvasAgentPlatform({ kind: 'external-agent', providerId: 'doubao-acp', modelId: 'doubao-pro' })).toBe('doubao-acp');
    expect(resolveCanvasAgentPlatform({ kind: 'external-agent', providerId: 'workbuddy-acp', modelId: 'default' })).toBe('workbuddy-acp');
    expect(resolveCanvasAgentPlatform({ kind: 'text-model', modelId: 'deepseek/deepseek-chat' })).toBe('deepseek');
    expect(resolveCanvasAgentPlatform({ kind: 'text-model', modelId: 'google/gemini-2.5-pro' })).toBe('antigravity-acp');
    expect(resolveCanvasAgentPlatform(undefined)).toBe('ai-canvas');
  });

  it('parses reviewer PASS and REVISE verdicts reliably', () => {
    expect(parseReviewerVerdict('VERDICT: REVISE\n节奏偏慢，需精简开场').verdict).toBe('revise');
    expect(parseReviewerVerdict('VERDICT: PASS\n结构完整，可直接进入分镜').verdict).toBe('pass');
    expect(parseReviewerVerdict('结论：打回\n缺少镜头情绪').verdict).toBe('revise');
  });

  it('builds layered parallel plan and detects bounded reviewer back-edges', () => {
    const lead = makeAgentNode('a-lead', 0, { roleKind: 'architect', isLead: true });
    const writer = makeAgentNode('a-writer', 300, { roleKind: 'writer' });
    const director = makeAgentNode('a-director', 300, { roleKind: 'director' });
    const reviewer = makeAgentNode('a-review', 600, { roleKind: 'reviewer', isReviewer: true, maxReviewRounds: 3 });

    const plan = buildCanvasAgentExecutionPlan(
      [lead, writer, director, reviewer],
      [
        makeEdge('e1', 'a-lead', 'a-writer'),
        makeEdge('e2', 'a-lead', 'a-director'),
        makeEdge('e3', 'a-writer', 'a-review'),
        makeEdge('e4', 'a-director', 'a-review'),
        makeEdge('e-back', 'a-review', 'a-writer'),
      ],
      { startNodeId: 'a-lead' },
    );

    expect(plan.layers).toEqual([['a-lead'], ['a-writer', 'a-director'], ['a-review']]);
    expect(plan.reviewLoops).toHaveLength(1);
    expect(plan.reviewLoops[0]).toMatchObject({
      edgeId: 'e-back',
      reviewerId: 'a-review',
      targetId: 'a-writer',
      maxRounds: 3,
      cycleNodeIds: ['a-writer', 'a-review'],
    });
  });

  it('rejects non-reviewer cyclic edges cleanly', () => {
    const a = makeAgentNode('a1', 0, { roleKind: 'writer' });
    const b = makeAgentNode('a2', 300, { roleKind: 'director' });
    expect(() => buildCanvasAgentExecutionPlan(
      [a, b],
      [makeEdge('e1', 'a1', 'a2'), makeEdge('e2', 'a2', 'a1')],
      { startNodeId: 'a1' },
    )).toThrow('循环连线');
  });

  it('collects upstream context from text, agent, and review feedback', () => {
    const brief: RFNode<BaseNodeData> = {
      id: 'txt-1',
      type: 'ai-text',
      position: { x: 0, y: 0 },
      data: { label: '故事大纲', type: 'ai-text', output: '雨夜霓虹街角重逢' },
    };
    const writer = makeAgentNode('a-writer', 300, { roleKind: 'writer' });
    const { contextText, upstreamAgentEdges } = collectCanvasAgentUpstreamContext(
      'a-writer',
      [brief, writer],
      [makeEdge('e1', 'txt-1', 'a-writer')],
      { reviewFeedback: { reviewerLabel: '审稿人', round: 1, feedback: '请强化情绪对比' } },
    );

    expect(upstreamAgentEdges).toHaveLength(0);
    expect(contextText).toContain('故事大纲');
    expect(contextText).toContain('雨夜霓虹街角重逢');
    expect(contextText).toContain('第 1 轮审稿打回意见（来自 审稿人）');
    expect(contextText).toContain('请强化情绪对比');
  });
});

describe('canvasAgentRuntime workflow execution', () => {
  it('runs external CLI -> text model chain with bounded REVISE -> PASS loop and emits handoffs', async () => {
    const writer = makeAgentNode('n-writer', 0, {
      roleKind: 'writer',
      executionTarget: { kind: 'external-agent', providerId: 'claude-code', modelId: 'claude-sonnet-4-5' },
    }, { label: '编剧' });
    const reviewer = makeAgentNode('n-review', 360, {
      roleKind: 'reviewer',
      isReviewer: true,
      maxReviewRounds: 2,
      executionTarget: { kind: 'text-model', modelId: 'deepseek/deepseek-chat' },
    }, { label: '审稿人' });

    mocks.storeState.nodes = [writer, reviewer];
    mocks.storeState.edges = [
      makeEdge('e-fwd', 'n-writer', 'n-review'),
      makeEdge('e-rev', 'n-review', 'n-writer'),
    ];

    let writerCall = 0;
    mocks.executeExternalAgent.mockImplementation(async ({ onProgress }) => {
      writerCall += 1;
      const text = writerCall === 1 ? '初稿内容：雨夜开场' : '修订稿：雨夜霓虹特写与人物对视';
      onProgress?.({ invocationId: 'inv', delta: text, phase: 'running', elapsedMs: 10, outputChars: text.length });
      return { text, usageKnown: false };
    });

    let reviewCall = 0;
    mocks.streamAssistantReply.mockImplementation(async ({ userMessage }) => {
      reviewCall += 1;
      if (reviewCall === 1) {
        expect(userMessage).toContain('初稿内容');
        return 'VERDICT: REVISE\n请增加特写镜头细节';
      }
      expect(userMessage).toContain('修订稿');
      return 'VERDICT: PASS\n细节饱满，审稿通过';
    });

    const summary = await runCanvasAgentWorkflow('n-writer', { mode: 'chain' });

    expect(summary.cancelled).toBe(false);
    expect(summary.callsUsed).toBe(4);
    expect(writerCall).toBe(2);
    expect(reviewCall).toBe(2);
    expect(mocks.storeState.commitToHistory).toHaveBeenCalledTimes(1);

    const finalReviewer = mocks.storeState.nodes.find((n) => n.id === 'n-review');
    expect(finalReviewer?.data.canvasAgent?.lastVerdict).toBe('pass');
    expect(finalReviewer?.data.canvasAgent?.runStatus).toBe('approved');
    expect(getCanvasAgentEphemeralSnapshot().handoffs.length).toBeGreaterThan(0);
  });

  it('stops gracefully when cancelled mid-flight without leaving nodes stuck loading', async () => {
    const node = makeAgentNode('n-slow', 0, { roleKind: 'general' });
    mocks.storeState.nodes = [node];
    mocks.storeState.edges = [];

    mocks.streamAssistantReply.mockImplementation(({ signal }: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        reject(new DOMException('Aborted', 'AbortError'));
      }, { once: true });
    }));

    const promise = runCanvasAgentWorkflow('n-slow', { mode: 'single' });
    await Promise.resolve();
    stopCanvasAgentNode('n-slow');

    const result = await promise;
    expect(result.cancelled).toBe(true);
    expect(mocks.storeState.nodes[0].data.status).toBe('idle');
    expect(mocks.storeState.nodes[0].data.canvasAgent?.runStatus).toBe('idle');
  });

  it('enforces maxCalls budget cap', async () => {
    const a = makeAgentNode('n-a', 0);
    const b = makeAgentNode('n-b', 300);
    mocks.storeState.nodes = [a, b];
    mocks.storeState.edges = [makeEdge('e1', 'n-a', 'n-b')];
    mocks.streamAssistantReply.mockResolvedValue('完成输出');

    await expect(runCanvasAgentWorkflow('n-a', { mode: 'chain', maxCalls: 1 }))
      .rejects.toThrow('预算上限');
  });
});
