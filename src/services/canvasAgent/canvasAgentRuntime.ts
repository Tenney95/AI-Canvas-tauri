import type { Edge } from '@xyflow/react';
import { useAppStore } from '../../store/useAppStore';
import type { BaseNodeData } from '../../types';
import {
  CANVAS_AGENT_DEFAULT_MAX_CALLS,
  CANVAS_AGENT_HARD_MAX_CALLS,
  CANVAS_AGENT_MAX_HISTORY_ENTRIES,
  CANVAS_AGENT_MAX_OUTPUT_CHARS,
  clampCanvasAgentMaxCalls,
  normalizeCanvasAgentData,
  normalizeCanvasAgentGroupConfig,
  parseReviewerVerdict,
  resolveCanvasAgentPlatform,
  summarizeHandoffText,
  type CanvasAgentData,
  type CanvasAgentHistoryEntry,
  type CanvasAgentLeadProposal,
  type CanvasAgentRunStatus,
  type CanvasAgentVerdict,
} from '../../types/canvasAgent';
import {
  getExternalAgentMetadata,
  supportsExternalAgentModel,
} from '../../types/externalAgent';
import { readMotionLevel } from '../../utils/motion';
import { resolveAssistantModel, streamAssistantReply } from '../ai/assistantStream';
import {
  completeCanvasDerivation,
  isCanvasDerivationTargetCurrent,
  registerCanvasDerivation,
  type CanvasDerivationGuard,
} from '../canvasDerivationGuard';
import {
  executeExternalAgent,
  getExternalAgentStatusByProvider,
} from '../chat/externalAgents/externalAgentService';
import {
  buildCanvasAgentExecutionPlan,
  collectCanvasAgentUpstreamContext,
  isCanvasAgentNode,
  readCanvasAgentNodeData,
  type CanvasAgentReviewLoop,
} from './canvasAgentGraph';
import {
  cancelCanvasAgentRunsForNode,
  emitCanvasAgentHandoff,
  getCanvasAgentLeadProposal,
  registerCanvasAgentRun,
  showCanvasAgentBubble,
  unregisterCanvasAgentRun,
  upsertCanvasAgentLeadProposal,
} from './canvasAgentHandoffStore';
import {
  applyCanvasAgentLeadProposal,
  buildLeadOrchestrationPrompt,
  parseAndValidateLeadProposal,
  type LeadProposalApplyResult,
} from './canvasAgentOrchestrator';
import {
  fetchCanvasAgentWorkspaceSnapshot,
  formatWorkspaceDiffHandoff,
  formatWorkspaceSnapshotForPrompt,
  getActiveCanvasAgentWorkspaceGrant,
  prepareCanvasAgentNodeWorktree,
  supportsIsolatedWorktreeWrite,
} from './canvasAgentWorkspaceService';

export interface CanvasAgentRunOptions {
  /** 单节点执行或从起点沿拓扑链路执行 */
  mode?: 'single' | 'chain';
  /** 可选限定协作组/选区内的节点集合 */
  scopeNodeIds?: ReadonlySet<string>;
  /** 本次运行允许的最多模型调用次数 */
  maxCalls?: number;
  /** 内部防递归深度：限制 Auto 主 Agent 自动编排后再次自动派单的最大层级 */
  orchestrationDepth?: number;
}

export interface CanvasAgentRunSummary {
  runId: string;
  completedNodeIds: string[];
  callsUsed: number;
  stoppedByBudget: boolean;
  cancelled: boolean;
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError'
    || (error instanceof Error && error.name === 'AbortError');
}

function safeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const cleaned = raw.trim();
  if (!cleaned) return '智能体执行失败，请检查模型或外部 CLI 连接状态';
  return cleaned.length > 180 ? `${cleaned.slice(0, 179)}…` : cleaned;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function patchCanvasAgentNode(
  nodeId: string,
  guard: CanvasDerivationGuard,
  patch: Partial<BaseNodeData>,
  agentPatch?: Partial<CanvasAgentData>,
): boolean {
  const state = useAppStore.getState();
  if (!isCanvasDerivationTargetCurrent(guard, state)) return false;
  const node = state.nodes.find((item) => item.id === nodeId);
  if (!node || !isCanvasAgentNode(node)) return false;
  const currentAgent = normalizeCanvasAgentData(node.data.canvasAgent);
  const nextAgent = agentPatch ? { ...currentAgent, ...agentPatch } : currentAgent;
  state.updateNodeDataTransient(nodeId, {
    ...patch,
    canvasAgent: nextAgent,
  });
  return true;
}

function buildAgentUserPrompt(
  agent: CanvasAgentData,
  upstreamContext: string,
  sharedGroupGoal?: string,
): string {
  const parts: string[] = [];
  if (sharedGroupGoal?.trim()) {
    parts.push(`所属 Agent 协作组共同目标：\n${sharedGroupGoal.trim()}`);
  }
  if (upstreamContext.trim()) {
    parts.push(`以下是上游节点传递的协作材料：\n\n${upstreamContext.trim()}`);
  }
  if (agent.taskPrompt?.trim()) {
    parts.push(`当前节点任务要求：\n${agent.taskPrompt.trim()}`);
  }
  if (parts.length === 0) {
    parts.push('请结合你的角色定位，输出清晰、可直接交给下游节点继续推进的初步方案。');
  }
  return parts.join('\n\n');
}

function buildAgentSystemPrompt(agent: CanvasAgentData): string {
  const base = agent.systemPrompt.trim() || `你是「${agent.roleTitle}」。`;
  if (!agent.isReviewer) return base;
  if (/VERDICT\s*:/i.test(base)) return base;
  return `${base}\n\n【审稿格式约定】回复第一行必须严格输出「VERDICT: PASS」或「VERDICT: REVISE」，换行后再给出简明审稿理由或具体修改清单。`;
}

async function invokeSingleAgentModel(input: {
  runId: string;
  projectId: string;
  nodeId: string;
  round: number;
  agent: CanvasAgentData;
  systemPrompt: string;
  userPrompt: string;
  workspaceGrantId?: string;
  workspaceWorktreeId?: string;
  signal: AbortSignal;
  onDelta: (accumulated: string) => void;
}): Promise<string> {
  const {
    runId, projectId, nodeId, round, agent, systemPrompt, userPrompt,
    workspaceGrantId, workspaceWorktreeId, signal, onDelta,
  } = input;
  const target = agent.executionTarget;
  let accumulated = '';
  let lastEmit = 0;

  const pushDelta = (delta: string) => {
    if (!delta || signal.aborted) return;
    accumulated += delta;
    if (accumulated.length > CANVAS_AGENT_MAX_OUTPUT_CHARS) {
      accumulated = accumulated.slice(0, CANVAS_AGENT_MAX_OUTPUT_CHARS);
    }
    const now = Date.now();
    if (now - lastEmit >= 80) {
      lastEmit = now;
      onDelta(accumulated);
    }
  };

  if (target?.kind === 'external-agent') {
    const status = await getExternalAgentStatusByProvider(target.providerId);
    signal.throwIfAborted();
    if (!status.available || !status.executionFingerprint) {
      const meta = getExternalAgentMetadata(target.providerId);
      throw new Error(`外部执行器 ${meta.shortName} 未就绪，请先在「设置 → 外部 Agent」中完成登记与启用`);
    }
    if (!supportsExternalAgentModel(target.providerId, status.models, target.modelId, agent.effort)) {
      const meta = getExternalAgentMetadata(target.providerId);
      throw new Error(`${meta.shortName} 当前模型配置不可用，请打开节点重新选择模型`);
    }
    const result = await executeExternalAgent({
      providerId: target.providerId,
      invocationId: `canvas-${runId}-${nodeId}-${round}-${crypto.randomUUID().slice(0, 8)}`,
      projectId,
      conversationId: `canvas-agent-${runId}`,
      taskId: runId,
      stageId: `${nodeId}-r${round}`,
      runRevision: round,
      expectedFingerprint: status.executionFingerprint,
      modelId: target.modelId,
      ...(agent.effort ? { effort: agent.effort } : {}),
      systemPrompt,
      userPrompt,
      maxOutputChars: CANVAS_AGENT_MAX_OUTPUT_CHARS,
      ...(workspaceGrantId && workspaceWorktreeId ? { workspaceGrantId, workspaceWorktreeId } : {}),
      signal,
      onProgress: ({ delta }) => {
        if (delta) pushDelta(delta);
      },
    });
    return result.text;
  }

  const explicitModelId = target?.kind === 'text-model' ? target.modelId : undefined;
  const resolved = resolveAssistantModel(projectId, explicitModelId);
  if (!resolved) {
    throw new Error(explicitModelId
      ? '所选文本模型当前不可用，请在节点配置中重新选择模型'
      : '未检测到可用的默认文本模型，请先在节点中选择外部 CLI 或在「设置 → API Key」配置文本模型');
  }

  const finalText = await streamAssistantReply({
    projectId,
    modelId: explicitModelId,
    resolvedModel: resolved,
    systemPrompt,
    userMessage: userPrompt,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    tools: [],
    resolveVisualReferences: false,
    trackAbort: false,
    signal,
    onEvent: (event) => {
      if (event.type === 'text.delta') pushDelta(event.delta);
    },
  });
  if (!finalText.trim()) {
    throw new Error('模型未返回有效文本内容');
  }
  return finalText.slice(0, CANVAS_AGENT_MAX_OUTPUT_CHARS);
}

/**
 * 执行画布 Agent（单节点或沿拓扑链路含受控审稿回环）。
 * 写回前统一经过 projectId 与 canvasDerivationGuard 校验，结束时只提交一次历史记录。
 */
export async function runCanvasAgentWorkflow(
  startNodeId: string,
  options: CanvasAgentRunOptions = {},
): Promise<CanvasAgentRunSummary> {
  const mode = options.mode ?? 'chain';
  const initialState = useAppStore.getState();
  const startNode = initialState.nodes.find((item) => item.id === startNodeId);
  if (!startNode || !isCanvasAgentNode(startNode)) {
    throw new Error('目标 Agent 节点不存在');
  }
  const plan = mode === 'single'
    ? {
      layers: [[startNodeId]],
      orderedNodeIds: [startNodeId],
      forwardEdges: [] as Edge[],
      reviewLoops: [] as CanvasAgentReviewLoop[],
    }
    : buildCanvasAgentExecutionPlan(initialState.nodes, initialState.edges, {
      startNodeId,
      scopeNodeIds: options.scopeNodeIds,
    });

  return executeCanvasAgentPlan(plan, startNodeId, options);
}

/**
 * 执行整个 Agent 协作组（GroupNode）内的全部 ai-agent 成员，按组内拓扑分层与审稿回环调度。
 */
export async function runCanvasAgentGroupWorkflow(
  groupId: string,
  options: Omit<CanvasAgentRunOptions, 'mode' | 'scopeNodeIds'> = {},
): Promise<CanvasAgentRunSummary> {
  const initialState = useAppStore.getState();
  const groupNode = initialState.nodes.find((node) => node.id === groupId && node.type === 'group');
  if (!groupNode) {
    throw new Error('目标协作组不存在');
  }
  const memberIds = initialState.nodes
    .filter((node) => node.parentId === groupId && isCanvasAgentNode(node))
    .map((node) => node.id);
  if (memberIds.length === 0) {
    throw new Error('当前分组内暂无可运行的智能体节点');
  }
  const groupConfig = normalizeCanvasAgentGroupConfig(groupNode.data.agentGroup);
  const maxCalls = options.maxCalls ?? clampCanvasAgentMaxCalls(groupConfig?.maxCalls);
  const plan = buildCanvasAgentExecutionPlan(initialState.nodes, initialState.edges, {
    scopeNodeIds: new Set(memberIds),
  });
  return executeCanvasAgentPlan(plan, plan.orderedNodeIds[0] ?? memberIds[0], {
    ...options,
    mode: 'chain',
    scopeNodeIds: new Set(memberIds),
    maxCalls,
  });
}

export function stopCanvasAgentGroup(groupId: string): void {
  const state = useAppStore.getState();
  for (const node of state.nodes) {
    if (node.parentId === groupId && isCanvasAgentNode(node)) {
      cancelCanvasAgentRunsForNode(node.id);
    }
  }
}

async function executeCanvasAgentPlan(
  plan: {
    layers: string[][];
    orderedNodeIds: string[];
    forwardEdges: Edge[];
    reviewLoops: CanvasAgentReviewLoop[];
  },
  anchorNodeId: string,
  options: CanvasAgentRunOptions = {},
): Promise<CanvasAgentRunSummary> {
  const maxCalls = Math.max(
    1,
    Math.min(CANVAS_AGENT_HARD_MAX_CALLS, Math.round(options.maxCalls ?? CANVAS_AGENT_DEFAULT_MAX_CALLS)),
  );
  const orchestrationDepth = options.orchestrationDepth ?? 0;
  const initialState = useAppStore.getState();
  const projectId = initialState.currentProjectId;
  if (!projectId) {
    throw new Error('请先打开项目再运行画布智能体');
  }

  // 若目标链路中已有运行中任务，先取消旧运行
  for (const nodeId of plan.orderedNodeIds) {
    cancelCanvasAgentRunsForNode(nodeId);
  }

  const runId = `cagent-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const controller = registerCanvasAgentRun(runId, projectId, plan.orderedNodeIds);
  const { signal } = controller;

  const guard = registerCanvasDerivation(initialState, anchorNodeId, {
    onCancel: () => controller.abort(),
  });
  if (!guard) {
    unregisterCanvasAgentRun(runId);
    throw new Error('当前画布上下文尚未就绪，请稍后重试');
  }

  const reviewLoopEdgeIds = new Set(plan.reviewLoops.map((item) => item.edgeId));
  const reviewLoopsByReviewer = new Map<string, CanvasAgentReviewLoop[]>();
  for (const loop of plan.reviewLoops) {
    const list = reviewLoopsByReviewer.get(loop.reviewerId) ?? [];
    list.push(loop);
    reviewLoopsByReviewer.set(loop.reviewerId, list);
  }

  const reviewRoundsUsed = new Map<string, number>();
  const pendingReviewFeedback = new Map<string, { reviewerLabel: string; round: number; feedback: string }>();
  const autoDispatchTargets: string[] = [];
  const completedNodeIds: string[] = [];
  let callsUsed = 0;
  let stoppedByBudget = false;
  let anyNodeMutated = false;

  const executeNode = async (
    nodeId: string,
    round: number,
  ): Promise<{ text: string; verdict?: CanvasAgentVerdict; summary: string; label: string }> => {
    signal.throwIfAborted();
    if (callsUsed >= maxCalls) {
      stoppedByBudget = true;
      throw new Error(`已达到本次协作调用预算上限（${maxCalls} 次），已停止后续派单`);
    }
    callsUsed += 1;

    const liveState = useAppStore.getState();
    if (!isCanvasDerivationTargetCurrent(guard, liveState)) {
      throw new DOMException('Canvas context changed', 'AbortError');
    }
    const liveNode = liveState.nodes.find((item) => item.id === nodeId);
    if (!liveNode || !isCanvasAgentNode(liveNode)) {
      throw new Error('协作期间目标节点已被移除');
    }

    const agent = readCanvasAgentNodeData(liveNode);
    const label = liveNode.data.label || agent.roleTitle;
    const feedback = pendingReviewFeedback.get(nodeId);
    const { contextText } = collectCanvasAgentUpstreamContext(nodeId, liveState.nodes, liveState.edges, {
      excludeEdgeIds: reviewLoopEdgeIds,
      reviewFeedback: feedback,
    });
    if (feedback) pendingReviewFeedback.delete(nodeId);

    const parentGroup = liveNode.parentId
      ? liveState.nodes.find((n) => n.id === liveNode.parentId && n.type === 'group')
      : undefined;
    const parentGroupConfig = parentGroup ? normalizeCanvasAgentGroupConfig(parentGroup.data.agentGroup) : undefined;
    const sharedGoal = parentGroupConfig?.enabled ? parentGroupConfig.sharedGoal : undefined;

    let systemPrompt = buildAgentSystemPrompt(agent);
    if (agent.isLead && round === 1) {
      systemPrompt = `${systemPrompt}\n\n${buildLeadOrchestrationPrompt(liveNode, liveState.nodes, liveState.edges)}`;
    }
    let userPrompt = buildAgentUserPrompt(agent, contextText, sharedGoal);

    // 阶段 3 本地工作区模式：核对内存授权、注入白名单代码快照，并按需为 Claude Code / Codex 准备隔离 Git Worktree
    let activeWorkspaceGrantId: string | undefined;
    let activeWorktreeId: string | undefined;
    if (agent.mode === 'workspace') {
      const grant = getActiveCanvasAgentWorkspaceGrant(projectId);
      if (!grant) {
        throw new Error('当前节点处于本地工作区模式，请先双击节点授权本地工作区目录');
      }
      const canUseWorktreeWrite = grant.allowWorktreeWrite
        && grant.isGitRepo
        && agent.workspaceUseWorktree !== false
        && supportsIsolatedWorktreeWrite(agent.executionTarget);
      let worktreeBranch: string | undefined;
      if (canUseWorktreeWrite) {
        const wt = await prepareCanvasAgentNodeWorktree(projectId, nodeId);
        signal.throwIfAborted();
        activeWorkspaceGrantId = grant.grantId;
        activeWorktreeId = wt.worktreeId;
        worktreeBranch = wt.branchName;
      }
      const preSnap = await fetchCanvasAgentWorkspaceSnapshot(projectId, {
        nodeId,
        worktreeId: activeWorktreeId,
        relativePaths: agent.workspaceRelativeFiles,
      });
      signal.throwIfAborted();
      const wsBlock = formatWorkspaceSnapshotForPrompt(preSnap, {
        worktreeBranch,
        writeEnabled: Boolean(activeWorktreeId),
      });
      userPrompt = `${wsBlock}\n\n${userPrompt}`;
    }

    patchCanvasAgentNode(
      nodeId,
      guard,
      { status: 'loading', error: undefined },
      { runStatus: 'thinking', lastRound: round },
    );

    let rawText = await invokeSingleAgentModel({
      runId,
      projectId,
      nodeId,
      round,
      agent,
      systemPrompt,
      userPrompt,
      workspaceGrantId: activeWorkspaceGrantId,
      workspaceWorktreeId: activeWorktreeId,
      signal,
      onDelta: (accumulated) => {
        patchCanvasAgentNode(
          nodeId,
          guard,
          { status: 'loading', output: accumulated },
          { runStatus: 'streaming' },
        );
      },
    });

    signal.throwIfAborted();

    // 隔离 worktree 写模式结束后，自动采集真实 git status/diff 附在输出尾部，供下游审阅 Agent 审查
    if (activeWorkspaceGrantId && activeWorktreeId) {
      const postSnap = await fetchCanvasAgentWorkspaceSnapshot(projectId, {
        nodeId,
        worktreeId: activeWorktreeId,
      }).catch(() => null);
      if (postSnap) {
        const diffBlock = formatWorkspaceDiffHandoff(postSnap);
        if (diffBlock) {
          rawText = `${rawText}${diffBlock}`.slice(0, CANVAS_AGENT_MAX_OUTPUT_CHARS);
        }
      }
    }

    let text = rawText;
    let leadProposal: CanvasAgentLeadProposal | null = null;
    if (agent.isLead && round === 1) {
      const latestForLead = useAppStore.getState();
      const latestLeadNode = latestForLead.nodes.find((n) => n.id === nodeId);
      if (latestLeadNode && isCanvasAgentNode(latestLeadNode)) {
        const parsed = parseAndValidateLeadProposal({
          projectId,
          leadNode: latestLeadNode,
          text: rawText,
          nodes: latestForLead.nodes,
          edges: latestForLead.edges,
        });
        text = parsed.displayOutput;
        leadProposal = parsed.proposal;
      }
    }

    let verdict: CanvasAgentVerdict | undefined;
    let summary: string;
    let nextRunStatus: CanvasAgentRunStatus;

    if (agent.isReviewer) {
      const parsed = parseReviewerVerdict(text);
      verdict = parsed.verdict;
      summary = parsed.summary;
      nextRunStatus = verdict === 'pass' ? 'approved' : 'revising';
    } else {
      summary = leadProposal?.summary || summarizeHandoffText(text, '已完成交付');
      nextRunStatus = 'idle';
    }

    const latestNode = useAppStore.getState().nodes.find((item) => item.id === nodeId);
    const latestAgent = latestNode ? readCanvasAgentNodeData(latestNode) : agent;
    const nextHistory: CanvasAgentHistoryEntry[] = [
      ...(latestAgent.history ?? []),
      {
        id: `hist-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        timestamp: Date.now(),
        round,
        direction: 'out' as const,
        ...(verdict ? { verdict } : {}),
        summary,
        outputExcerpt: text.trim().slice(0, 220),
      },
    ].slice(-CANVAS_AGENT_MAX_HISTORY_ENTRIES);

    const wrote = patchCanvasAgentNode(
      nodeId,
      guard,
      { status: 'success', output: text, error: undefined },
      {
        runStatus: nextRunStatus,
        ...(verdict ? { lastVerdict: verdict } : {}),
        lastHandoffNote: summary,
        lastRound: round,
        lastRunAt: Date.now(),
        history: nextHistory,
      },
    );
    if (wrote) {
      anyNodeMutated = true;
      completedNodeIds.push(nodeId);
    }

    // 处理主 Agent 的动态编排提案（Plan 虚影预览 / Confirm 待确认 / Auto 自动落地）
    if (leadProposal && isCanvasDerivationTargetCurrent(guard, useAppStore.getState())) {
      if (leadProposal.policy === 'auto' && leadProposal.ops.length > 0) {
        const applied = applyCanvasAgentLeadProposal(leadProposal);
        if (leadProposal.blockedReasons.length > 0) {
          useAppStore.getState().showToast(`主 Agent 编排已应用，并拦截 ${leadProposal.blockedReasons.length} 项越权请求`, 'info');
        }
        if (leadProposal.dispatch && orchestrationDepth < 1 && applied.entryDispatchNodeIds.length > 0) {
          autoDispatchTargets.push(...applied.entryDispatchNodeIds);
        }
      } else {
        upsertCanvasAgentLeadProposal(leadProposal);
        showCanvasAgentBubble({
          nodeId,
          text: leadProposal.policy === 'plan' ? '规划预览已就绪' : '已提出编排方案，请确认',
          tone: 'neutral',
          pose: 'summoning',
          durationMs: 3000,
        });
      }
    }

    return { text, verdict, summary, label };
  };

  const triggerHandoffAnimation = async (
    sourceNodeId: string,
    edgesToAnimate: readonly Edge[],
    summary: string,
    verdict?: CanvasAgentVerdict,
  ) => {
    const liveState = useAppStore.getState();
    const sourceNode = liveState.nodes.find((item) => item.id === sourceNodeId);
    if (!sourceNode || !isCanvasAgentNode(sourceNode)) return;
    const sourceAgent = readCanvasAgentNodeData(sourceNode);
    const platform = resolveCanvasAgentPlatform(sourceAgent.executionTarget);
    const tone = verdict === 'pass' ? 'pass' : verdict === 'revise' ? 'revise' : 'neutral';

    showCanvasAgentBubble({
      nodeId: sourceNodeId,
      text: verdict === 'revise' ? `退回修改：${summary}` : verdict === 'pass' ? `通过：${summary}` : summary,
      tone,
      pose: verdict === 'revise' ? 'revising' : verdict === 'pass' ? 'approved' : 'handoff',
      durationMs: 2500,
    });

    if (edgesToAnimate.length === 0) return;

    const motionLevel = readMotionLevel();
    const travelMs = motionLevel === 'full' ? 740 : 320;
    for (const edge of edgesToAnimate) {
      emitCanvasAgentHandoff({
        edgeId: edge.id,
        sourceNodeId,
        targetNodeId: edge.target,
        platform,
        verdict,
        label: summary,
        durationMs: travelMs,
      });
    }

    if (motionLevel === 'full') {
      await sleep(340, signal);
    }
    if (signal.aborted) return;

    for (const edge of edgesToAnimate) {
      showCanvasAgentBubble({
        nodeId: edge.target,
        text: verdict === 'revise' ? '收到修改意见，正在修订' : '收到消息，开始接棒',
        tone: verdict === 'revise' ? 'revise' : 'neutral',
        pose: 'receiving',
        durationMs: 1800,
      });
    }
  };

  try {
    // 将链路中待运行的下游节点标记为排队态
    const firstLayerSet = new Set(plan.layers[0] ?? []);
    for (const nodeId of plan.orderedNodeIds) {
      if (firstLayerSet.has(nodeId)) continue;
      patchCanvasAgentNode(nodeId, guard, { error: undefined }, { runStatus: 'queued' });
    }

    for (const layer of plan.layers) {
      signal.throwIfAborted();
      const layerResults = await Promise.all(
        layer.map(async (nodeId) => {
          const outcome = await executeNode(nodeId, 1);
          const loops = reviewLoopsByReviewer.get(nodeId) ?? [];
          let finalOutcome = outcome;

          // 若该审稿节点判定 REVISE 且配置了回环边，则在轮次上限内逐轮打回修订
          for (const loop of loops) {
            while (finalOutcome.verdict === 'revise') {
              const used = reviewRoundsUsed.get(loop.edgeId) ?? 0;
              if (used >= loop.maxRounds) {
                showCanvasAgentBubble({
                  nodeId,
                  text: `已达审稿上限（${loop.maxRounds} 轮），交由人工复核`,
                  tone: 'revise',
                  pose: 'revising',
                  durationMs: 3200,
                });
                break;
              }
              const nextRound = used + 1;
              reviewRoundsUsed.set(loop.edgeId, nextRound);

              const loopEdge = useAppStore.getState().edges.find((edge) => edge.id === loop.edgeId);
              if (loopEdge) {
                await triggerHandoffAnimation(nodeId, [loopEdge], finalOutcome.summary, 'revise');
              }
              pendingReviewFeedback.set(loop.targetId, {
                reviewerLabel: finalOutcome.label,
                round: nextRound,
                feedback: finalOutcome.text,
              });

              // 按拓扑顺序重跑闭环内的上游创作节点直至再次回到本审稿节点
              for (const cycleNodeId of loop.cycleNodeIds) {
                signal.throwIfAborted();
                const cycleOutcome = await executeNode(cycleNodeId, nextRound + 1);
                if (cycleNodeId === nodeId) {
                  finalOutcome = cycleOutcome;
                } else {
                  const nextEdges = plan.forwardEdges.filter(
                    (edge) => edge.source === cycleNodeId && loop.cycleNodeIds.includes(edge.target),
                  );
                  await triggerHandoffAnimation(cycleNodeId, nextEdges, cycleOutcome.summary, cycleOutcome.verdict);
                }
              }
            }
          }

          // 将最终结果沿前向边传递给下游 Agent 节点（触发吉祥物送信动效）
          const downstreamEdges = plan.forwardEdges.filter((edge) => edge.source === nodeId);
          await triggerHandoffAnimation(nodeId, downstreamEdges, finalOutcome.summary, finalOutcome.verdict);
          return finalOutcome;
        }),
      );
      void layerResults;
    }

    if (anyNodeMutated && isCanvasDerivationTargetCurrent(guard, useAppStore.getState())) {
      useAppStore.getState().commitToHistory();
    }

    // Auto 策略主 Agent 落盘并请求立即派单时，在剩余预算内自动启动新成员链路
    const remainingBudget = maxCalls - callsUsed;
    if (autoDispatchTargets.length > 0 && remainingBudget > 0 && orchestrationDepth < 1 && !signal.aborted) {
      const uniqueEntries = [...new Set(autoDispatchTargets)];
      for (const entryNodeId of uniqueEntries) {
        const subRemaining = maxCalls - callsUsed;
        if (subRemaining <= 0) break;
        const sub = await runCanvasAgentWorkflow(entryNodeId, {
          mode: 'chain',
          maxCalls: subRemaining,
          orchestrationDepth: orchestrationDepth + 1,
        });
        callsUsed += sub.callsUsed;
        completedNodeIds.push(...sub.completedNodeIds);
      }
    }

    return {
      runId,
      completedNodeIds,
      callsUsed,
      stoppedByBudget,
      cancelled: false,
    };
  } catch (error) {
    if (isAbortError(error) || signal.aborted) {
      for (const nodeId of plan.orderedNodeIds) {
        const liveNode = useAppStore.getState().nodes.find((item) => item.id === nodeId);
        if (!liveNode || !isCanvasAgentNode(liveNode)) continue;
        const status = liveNode.data.status;
        if (status === 'loading' || readCanvasAgentNodeData(liveNode).runStatus === 'queued') {
          patchCanvasAgentNode(nodeId, guard, { status: 'idle' }, { runStatus: 'idle' });
        }
      }
      if (anyNodeMutated && isCanvasDerivationTargetCurrent(guard, useAppStore.getState())) {
        useAppStore.getState().commitToHistory();
      }
      return {
        runId,
        completedNodeIds,
        callsUsed,
        stoppedByBudget,
        cancelled: true,
      };
    }

    const message = safeErrorMessage(error);
    // 清理尚未开始的排队节点，并在出错节点呈现错误气泡与状态
    for (const nodeId of plan.orderedNodeIds) {
      const liveNode = useAppStore.getState().nodes.find((item) => item.id === nodeId);
      if (!liveNode || !isCanvasAgentNode(liveNode)) continue;
      const agent = readCanvasAgentNodeData(liveNode);
      if (liveNode.data.status === 'loading' || agent.runStatus === 'thinking' || agent.runStatus === 'streaming') {
        patchCanvasAgentNode(nodeId, guard, { status: 'error', error: message }, { runStatus: 'error' });
        showCanvasAgentBubble({
          nodeId,
          text: '执行中断，请查看提示',
          tone: 'error',
          pose: 'error',
          durationMs: 3200,
        });
      } else if (agent.runStatus === 'queued') {
        patchCanvasAgentNode(nodeId, guard, { status: 'idle' }, { runStatus: 'idle' });
      }
    }
    if (anyNodeMutated && isCanvasDerivationTargetCurrent(guard, useAppStore.getState())) {
      useAppStore.getState().commitToHistory();
    }
    if (isCanvasDerivationTargetCurrent(guard, useAppStore.getState())) {
      useAppStore.getState().showToast(message, 'error');
    }
    throw error;
  } finally {
    unregisterCanvasAgentRun(runId);
    completeCanvasDerivation(guard);
  }
}

export function stopCanvasAgentNode(nodeId: string): void {
  cancelCanvasAgentRunsForNode(nodeId);
}

/**
 * 从 UI 浮层确认应用一份待处理的主 Agent 编排提案，并按需立即启动新建/调整后的协作链路。
 */
export async function confirmCanvasAgentLeadProposal(
  proposalId: string,
  options: { dispatch?: boolean; smoothLine?: boolean } = {},
): Promise<LeadProposalApplyResult | null> {
  const proposal = getCanvasAgentLeadProposal(proposalId);
  if (!proposal) return null;
  const result = applyCanvasAgentLeadProposal(proposal, { smoothLine: options.smoothLine });
  const shouldDispatch = options.dispatch ?? proposal.dispatch;
  if (shouldDispatch && result.entryDispatchNodeIds.length > 0) {
    for (const entryNodeId of result.entryDispatchNodeIds) {
      await runCanvasAgentWorkflow(entryNodeId, { mode: 'chain', orchestrationDepth: 1 });
    }
  }
  return result;
}

/** 根据执行器返回单行展示名，用于节点卡片与交接提示。 */
export function describeCanvasAgentTarget(agent: CanvasAgentData): {
  platformLabel: string;
  modelLabel: string;
} {
  const target = agent.executionTarget;
  if (!target) {
    return { platformLabel: 'AI Canvas', modelLabel: '跟随项目默认文本模型' };
  }
  if (target.kind === 'external-agent') {
    const meta = getExternalAgentMetadata(target.providerId);
    return { platformLabel: meta.shortName, modelLabel: target.modelId };
  }
  const slash = target.modelId.indexOf('/');
  if (slash > 0) {
    return {
      platformLabel: target.modelId.slice(0, slash),
      modelLabel: target.modelId.slice(slash + 1),
    };
  }
  return { platformLabel: '文本模型', modelLabel: target.modelId };
}
