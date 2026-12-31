import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Edge, Node as RFNode } from '@xyflow/react';
import type { BaseNodeData } from '../../src/types';
import {
  createDefaultCanvasAgentData,
  normalizeCanvasAgentData,
} from '../../src/types/canvasAgent';
import { clearCanvasAgentEphemeralState } from '../../src/services/canvasAgent/canvasAgentHandoffStore';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  isTauri: true,
  streamAssistantReply: vi.fn(),
  resolveAssistantModel: vi.fn(),
  executeExternalAgent: vi.fn(),
  getExternalAgentStatusByProvider: vi.fn(),
  storeState: {
    currentProjectId: 'proj-ws-1' as string | null,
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

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke,
}));

vi.mock('../../src/services/fs/core', () => ({
  isTauriEnv: () => mocks.isTauri,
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

import {
  cleanupCanvasAgentNodeWorktree,
  getActiveCanvasAgentWorkspaceGrant,
  getCanvasAgentNodeWorktree,
  grantCanvasAgentWorkspace,
  resetCanvasAgentWorkspaceMemory,
  revokeCanvasAgentWorkspace,
  supportsIsolatedWorktreeWrite,
} from '../../src/services/canvasAgent/canvasAgentWorkspaceService';
import { runCanvasAgentWorkflow } from '../../src/services/canvasAgent/canvasAgentRuntime';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isTauri = true;
  clearCanvasAgentEphemeralState();
  resetCanvasAgentWorkspaceMemory();
  mocks.storeState.currentProjectId = 'proj-ws-1';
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
    executionFingerprint: 'fp-claude-ws',
    models: [{ id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' }],
  });
});

afterEach(() => {
  clearCanvasAgentEphemeralState();
  resetCanvasAgentWorkspaceMemory();
});

describe('canvasAgentWorkspaceService security & lifecycle', () => {
  it('sanitizes workspaceRelativeFiles against traversal and absolute paths', () => {
    const normalized = normalizeCanvasAgentData({
      mode: 'workspace',
      workspaceRelativeFiles: [
        'src/App.tsx',
        '../secret.txt',
        '/etc/passwd',
        'C:\\Windows\\win.ini',
        'src\\components\\Canvas.tsx',
      ],
    });
    expect(normalized.workspaceRelativeFiles).toEqual([
      'src/App.tsx',
      'src/components/Canvas.tsx',
    ]);
  });

  it('allows isolated worktree write ONLY for Claude Code and Codex', () => {
    expect(supportsIsolatedWorktreeWrite({ kind: 'external-agent', providerId: 'claude-code', modelId: 'm' })).toBe(true);
    expect(supportsIsolatedWorktreeWrite({ kind: 'external-agent', providerId: 'codex-app-server', modelId: 'm' })).toBe(true);
    expect(supportsIsolatedWorktreeWrite({ kind: 'external-agent', providerId: 'antigravity-acp', modelId: 'm' })).toBe(false);
    expect(supportsIsolatedWorktreeWrite({ kind: 'external-agent', providerId: 'doubao-acp', modelId: 'm' })).toBe(false);
    expect(supportsIsolatedWorktreeWrite({ kind: 'text-model', modelId: 'deepseek/deepseek-chat' })).toBe(false);
    expect(supportsIsolatedWorktreeWrite(undefined)).toBe(false);
  });

  it('maps Rust path_policy rejection codes to readable messages', async () => {
    mocks.invoke.mockRejectedValueOnce('WORKSPACE_PRIVATE_DIR_REJECTED');
    await expect(grantCanvasAgentWorkspace('proj-ws-1', true)).rejects.toThrow('私有安全目录');

    mocks.invoke.mockRejectedValueOnce('WORKSPACE_SYSTEM_DIR_REJECTED');
    await expect(grantCanvasAgentWorkspace('proj-ws-1', false)).rejects.toThrow('系统目录');
  });

  it('runs Claude Code in isolated Git worktree and hands real git diff to downstream reviewer', async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'canvas_agent_workspace_grant') {
        return {
          grantId: 'cws-abc123',
          projectId: 'proj-ws-1',
          displayName: 'my-repo',
          isGitRepo: true,
          branch: 'main',
          allowWorktreeWrite: true,
          worktrees: [],
        };
      }
      if (cmd === 'canvas_agent_workspace_worktree_prepare') {
        return {
          worktreeId: 'wt-001',
          branchName: 'ai-canvas/agent-001',
          nodeId: 'coder-1',
        };
      }
      if (cmd === 'canvas_agent_workspace_snapshot') {
        const calledAfterEdit = mocks.executeExternalAgent.mock.calls.length > 0;
        return {
          displayName: 'my-repo',
          isGitRepo: true,
          branch: 'ai-canvas/agent-001',
          treeLines: ['src/', 'src/App.tsx'],
          fileExcerpts: [{ relativePath: 'src/App.tsx', content: 'export const app = 1;', truncated: false }],
          gitStatus: calledAfterEdit ? ' M src/App.tsx' : '',
          gitDiffStat: calledAfterEdit ? ' src/App.tsx | 2 +-' : '',
          gitDiffExcerpt: calledAfterEdit ? '+export const app = 2;' : '',
          changedFileCount: calledAfterEdit ? 1 : 0,
        };
      }
      if (cmd === 'canvas_agent_workspace_worktree_cleanup' || cmd === 'canvas_agent_workspace_revoke') {
        return true;
      }
      return null;
    });

    await grantCanvasAgentWorkspace('proj-ws-1', true);
    expect(getActiveCanvasAgentWorkspaceGrant('proj-ws-1')?.displayName).toBe('my-repo');

    const coder: RFNode<BaseNodeData> = {
      id: 'coder-1',
      type: 'ai-agent',
      position: { x: 0, y: 0 },
      data: {
        label: 'Claude 工程师',
        type: 'ai-agent',
        role: 'generator',
        status: 'idle',
        canvasAgent: createDefaultCanvasAgentData('coder', {
          mode: 'workspace',
          workspaceRelativeFiles: ['src/App.tsx'],
          workspaceUseWorktree: true,
          executionTarget: { kind: 'external-agent', providerId: 'claude-code', modelId: 'claude-sonnet-4-5' },
        }),
      },
    };
    const reviewer: RFNode<BaseNodeData> = {
      id: 'review-1',
      type: 'ai-agent',
      position: { x: 400, y: 0 },
      data: {
        label: '代码审阅',
        type: 'ai-agent',
        role: 'generator',
        status: 'idle',
        canvasAgent: createDefaultCanvasAgentData('reviewer', {
          mode: 'creative',
          isReviewer: true,
        }),
      },
    };
    mocks.storeState.nodes = [coder, reviewer];
    mocks.storeState.edges = [{ id: 'e1', source: 'coder-1', target: 'review-1' }];

    mocks.executeExternalAgent.mockResolvedValue({
      text: '已更新 App.tsx 返回值。',
      usageKnown: false,
    });
    let reviewerInput = '';
    mocks.streamAssistantReply.mockImplementation(async ({ userMessage }: { userMessage: string }) => {
      reviewerInput = userMessage;
      return 'VERDICT: PASS\n变更清晰，未引入回归';
    });

    await runCanvasAgentWorkflow('coder-1', { mode: 'chain' });

    // Claude Code 收到的是透明内存 grantId + worktreeId（绝不含绝对路径）
    expect(mocks.executeExternalAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceGrantId: 'cws-abc123',
        workspaceWorktreeId: 'wt-001',
      }),
    );
    expect(getCanvasAgentNodeWorktree('coder-1')?.branchName).toBe('ai-canvas/agent-001');
    // 下游审阅节点收到了真实提取的隔离 Worktree diff 摘要
    expect(reviewerInput).toContain('隔离 Worktree 代码变更摘要');
    expect(reviewerInput).toContain('+export const app = 2;');

    // 清理 worktree 与吊销授权
    await cleanupCanvasAgentNodeWorktree('proj-ws-1', 'coder-1');
    expect(getCanvasAgentNodeWorktree('coder-1')).toBeUndefined();
    await revokeCanvasAgentWorkspace('proj-ws-1');
    expect(getActiveCanvasAgentWorkspaceGrant('proj-ws-1')).toBeUndefined();
  });

  it('fails closed when workspace node runs without an active session grant', async () => {
    const coder: RFNode<BaseNodeData> = {
      id: 'coder-no-grant',
      type: 'ai-agent',
      position: { x: 0, y: 0 },
      data: {
        label: '无授权节点',
        type: 'ai-agent',
        role: 'generator',
        status: 'idle',
        canvasAgent: createDefaultCanvasAgentData('coder', { mode: 'workspace' }),
      },
    };
    mocks.storeState.nodes = [coder];
    await expect(runCanvasAgentWorkflow('coder-no-grant', { mode: 'single' }))
      .rejects.toThrow('授权本地工作区目录');
  });
});
