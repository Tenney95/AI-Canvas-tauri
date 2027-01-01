import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ReactFlowProvider } from '@xyflow/react';
import { Box3, InstancedBufferGeometry, Mesh, Vector3 } from 'three';
import {
  createDefaultCanvasAgentData,
  type CanvasAgentMascotPlatform,
} from '../../src/types/canvasAgent';
import {
  clearCanvasAgentEphemeralState,
  emitCanvasAgentHandoff,
  showCanvasAgentBubble,
  upsertCanvasAgentLeadProposal,
} from '../../src/services/canvasAgent/canvasAgentHandoffStore';
import PlatformMascot from '../../src/components/shared/mascot/platformMascots';
import { createPlatformModel } from '../../src/components/shared/mascot/platformMascotScene';
import AgentNode from '../../src/components/nodes/AgentNode';
import CanvasAgentHandoffLayer from '../../src/components/canvas/CanvasAgentHandoffLayer';
import LeadProposalOverlay from '../../src/components/canvas/LeadProposalOverlay';

vi.mock('../../src/store/useAppStore', () => {
  const state = {
    currentProjectId: 'proj-test',
    nodes: [
      {
        id: 'agent-1',
        type: 'ai-agent',
        position: { x: 0, y: 0 },
        data: { label: '主策划', type: 'ai-agent', nodeWidth: 320, nodeHeight: 224 },
      },
      {
        id: 'agent-2',
        type: 'ai-agent',
        position: { x: 420, y: 0 },
        data: { label: '编剧', type: 'ai-agent', nodeWidth: 320, nodeHeight: 224 },
      },
    ],
    edges: [
      { id: 'edge-1', source: 'agent-1', target: 'agent-2', sourceHandle: 'right', targetHandle: 'left' },
    ],
    selectedNodeIds: [],
    updateNodeData: vi.fn(),
    updateNodeDataTransient: vi.fn(),
    commitToHistory: vi.fn(),
    showToast: vi.fn(),
  };
  const useAppStore = Object.assign(
    <T,>(selector: (s: typeof state) => T): T => selector(state),
    { getState: () => state },
  );
  return { useAppStore };
});

afterEach(() => {
  clearCanvasAgentEphemeralState();
});

const ALL_PLATFORMS: readonly CanvasAgentMascotPlatform[] = [
  'codex-app-server',
  'antigravity-acp',
  'claude-code',
  'opencode-acp',
  'cursor-acp',
  'copilot-acp',
  'kimi-acp',
  'cline-acp',
  'workbuddy-acp',
  'doubao-acp',
  'deepseek',
  'minimax',
  'qwen',
  'ai-canvas',
];

describe('PlatformMascot & AgentNode rendering', () => {
  it.each(ALL_PLATFORMS)('keeps the SVG fallback for %s during server rendering', (platform) => {
    const html = renderToStaticMarkup(
      <PlatformMascot platform={platform} pose="thinking" isLead={platform === 'claude-code'} />,
    );
    expect(html).toContain(`data-mascot-platform="${platform}"`);
    expect(html).toContain('data-mascot-pose="thinking"');
    expect(html).toContain('<svg');
    expect(html).not.toContain('<canvas');
    if (platform === 'claude-code') {
      expect(html).toContain('agent-mascot__crown');
    }
  });

  it.each(ALL_PLATFORMS)('为 %s 创建有厚度的模型，AI Canvas 复用实例化毛束', (platform) => {
    const model = createPlatformModel({
      platform, pose: 'idle', isLead: false, dark: false, accent: '#10a37f', gold: '#f59e0b',
    });
    try {
      model.poseAt(1, 0.6, 0.4, 0);
      const bounds = new Box3().setFromObject(model.root).getSize(new Vector3());
      expect(bounds.x).toBeGreaterThan(1);
      expect(bounds.y).toBeGreaterThan(1);
      expect(bounds.z).toBeGreaterThan(0.5);
      const coats: InstancedBufferGeometry[] = [];
      model.root.traverse((child) => {
        if (child instanceof Mesh && child.geometry instanceof InstancedBufferGeometry) {
          coats.push(child.geometry);
        }
      });
      expect(coats).toHaveLength(platform === 'ai-canvas' ? 1 : 0);
      if (platform === 'ai-canvas') expect(coats[0].getAttribute('root').count).toBeGreaterThan(1000);
    } finally {
      model.dispose();
    }
  });

  it('renders AgentNode with platform mascot, Lead/Reviewer pills, output, and fleeting bubble', () => {
    showCanvasAgentBubble({
      nodeId: 'agent-1',
      text: '初稿完成，交给你了',
      tone: 'pass',
      pose: 'handoff',
    });

    const data = {
      label: 'Claude 策划',
      type: 'ai-agent' as const,
      role: 'generator' as const,
      status: 'success' as const,
      output: '三幕式结构大纲已完成。',
      nodeWidth: 320,
      nodeHeight: 224,
      canvasAgent: createDefaultCanvasAgentData('architect', {
        isLead: true,
        isReviewer: true,
        executionTarget: {
          kind: 'external-agent',
          providerId: 'claude-code',
          modelId: 'claude-sonnet-4-5',
        },
        runStatus: 'approved',
        lastRound: 1,
      }),
    };

    const html = renderToStaticMarkup(
      <ReactFlowProvider>
        <AgentNode id="agent-1" data={data} selected={false} />
      </ReactFlowProvider>,
    );

    expect(html).toContain('data-mascot-platform="claude-code"');
    expect(html).toContain('agent-mascot__crown');
    expect(html).toContain('Claude Code');
    expect(html).toContain('三幕式结构大纲已完成。');
    expect(html).toContain('初稿完成，交给你了');
    expect(html).toContain('审稿');
  });

  it('renders nothing in CanvasAgentHandoffLayer when idle, and renders courier pill when handoff is active', () => {
    const idleHtml = renderToStaticMarkup(
      <ReactFlowProvider>
        <CanvasAgentHandoffLayer />
      </ReactFlowProvider>,
    );
    expect(idleHtml).toBe('');

    emitCanvasAgentHandoff({
      edgeId: 'edge-1',
      sourceNodeId: 'agent-1',
      targetNodeId: 'agent-2',
      platform: 'doubao-acp',
      label: '分镜方案已送达',
      verdict: 'pass',
    });

    const activeHtml = renderToStaticMarkup(
      <ReactFlowProvider>
        <CanvasAgentHandoffLayer />
      </ReactFlowProvider>,
    );
    expect(activeHtml).toContain('canvas-agent-handoff-layer');
    expect(activeHtml).toContain('data-mascot-platform="doubao-acp"');
    expect(activeHtml).toContain('分镜方案已送达');
  });

  it('renders nothing in LeadProposalOverlay when idle, and renders ghost nodes + approval bar when pending', () => {
    const idleHtml = renderToStaticMarkup(
      <ReactFlowProvider>
        <LeadProposalOverlay />
      </ReactFlowProvider>,
    );
    expect(idleHtml).toBe('');

    upsertCanvasAgentLeadProposal({
      id: 'prop-1',
      projectId: 'proj-test',
      leadNodeId: 'agent-1',
      leadLabel: '主策划',
      leadPlatform: 'claude-code',
      policy: 'confirm',
      summary: '新增视觉导演与审稿闭环',
      dispatch: true,
      ops: [
        {
          op: 'create_agent',
          refId: 'dir-1',
          label: '视觉导演',
          roleKind: 'director',
          roleTitle: '视觉导演',
          systemPrompt: '输出镜头提示词',
        },
      ],
      blockedReasons: ['已拦截提权请求：主 Agent 不可将新建节点设为新的主 Agent'],
      ghostNodes: [
        {
          refId: 'dir-1',
          label: '视觉导演',
          roleTitle: '视觉导演',
          platform: 'antigravity-acp',
          isReviewer: false,
          position: { x: 460, y: 0 },
          relativePosition: { x: 460, y: 0 },
          width: 320,
          height: 224,
        },
      ],
      ghostEdges: [
        { id: 'ge-1', sourceRef: 'agent-1', targetRef: 'dir-1', isReviewLoop: false },
      ],
      createdAt: Date.now(),
    });

    const activeHtml = renderToStaticMarkup(
      <ReactFlowProvider>
        <LeadProposalOverlay />
      </ReactFlowProvider>,
    );
    expect(activeHtml).toContain('lead-proposal-ghost-layer');
    expect(activeHtml).toContain('lead-ghost-node');
    expect(activeHtml).toContain('视觉导演');
    expect(activeHtml).toContain('应用并启动');
    expect(activeHtml).toContain('仅应用到画布');
    expect(activeHtml).toContain('已拦截提权请求');
  });
});
