import type { Edge, Node as RFNode } from '@xyflow/react';
import {
  formatShotRowBrief,
  isShotRowBlank,
  type BaseNodeData,
  type ShotRow,
} from '../../types';
import {
  clampCanvasReviewRounds,
  normalizeCanvasAgentData,
  type CanvasAgentData,
} from '../../types/canvasAgent';

export interface CanvasAgentReviewLoop {
  /** 触发打回的审稿节点 ID */
  reviewerId: string;
  /** 被打回重写的上游创作节点 ID */
  targetId: string;
  /** 从 reviewerId 指回 targetId 的连线 ID */
  edgeId: string;
  /** 本条回环允许的最大修订轮次 */
  maxRounds: number;
  /** 从 targetId 到 reviewerId 之间（含两端）需要重跑的节点集合 */
  cycleNodeIds: string[];
}

export interface CanvasAgentExecutionPlan {
  /** 按拓扑分层排列的可并发执行批次 */
  layers: string[][];
  /** 纳入本次调度的全部 ai-agent 节点 ID */
  orderedNodeIds: string[];
  /** 前向数据边（排除审稿回环边） */
  forwardEdges: Edge[];
  /** 识别出的有限轮次审稿回环 */
  reviewLoops: CanvasAgentReviewLoop[];
}

export function isCanvasAgentNode(node: RFNode<BaseNodeData> | undefined): boolean {
  return !!node && (node.type === 'ai-agent' || node.data?.type === 'ai-agent');
}

export function readCanvasAgentNodeData(node: RFNode<BaseNodeData>): CanvasAgentData {
  return normalizeCanvasAgentData(node.data?.canvasAgent);
}

/**
 * 构建画布 Agent 协作拓扑计划：
 * - 从 startNodeId 沿前向连线可达的所有 ai-agent 节点组成执行子图（或按 scopeNodeIds 限定）
 * - 当 isReviewer === true 的节点连回上游祖先 ai-agent 时，识别为受控「审稿回环边」
 * - 遇到非审稿节点的任意环路时明确报错，防止死循环
 */
export function buildCanvasAgentExecutionPlan(
  nodes: readonly RFNode<BaseNodeData>[],
  edges: readonly Edge[],
  options: { startNodeId?: string; scopeNodeIds?: ReadonlySet<string> } = {},
): CanvasAgentExecutionPlan {
  const agentNodes = new Map<string, { node: RFNode<BaseNodeData>; agent: CanvasAgentData }>();
  for (const node of nodes) {
    if (!isCanvasAgentNode(node)) continue;
    if (options.scopeNodeIds && !options.scopeNodeIds.has(node.id)) continue;
    agentNodes.set(node.id, { node, agent: readCanvasAgentNodeData(node) });
  }

  if (options.startNodeId && !agentNodes.has(options.startNodeId)) {
    throw new Error('起始 Agent 节点不存在');
  }

  const allAgentEdges = edges.filter(
    (edge) => edge.source !== edge.target && agentNodes.has(edge.source) && agentNodes.has(edge.target),
  );

  // 如果指定了起点，先按全部 Agent 边收集可达子图
  let activeIds: Set<string>;
  if (options.startNodeId) {
    activeIds = new Set<string>([options.startNodeId]);
    const queue = [options.startNodeId];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const edge of allAgentEdges) {
        if (edge.source === current && !activeIds.has(edge.target)) {
          activeIds.add(edge.target);
          queue.push(edge.target);
        }
      }
    }
  } else {
    activeIds = new Set(agentNodes.keys());
  }

  const scopedEdges = allAgentEdges.filter(
    (edge) => activeIds.has(edge.source) && activeIds.has(edge.target),
  );

  // 识别审稿回环边：仅当 source 节点开启 isReviewer，且 target 节点能通过其他边到达 source（形成闭环）
  const reviewLoopEdgeIds = new Set<string>();
  const reviewLoops: CanvasAgentReviewLoop[] = [];

  const canReachWithout = (from: string, to: string, excludedEdgeId: string): boolean => {
    const visited = new Set<string>([from]);
    const queue = [from];
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (current === to) return true;
      for (const edge of scopedEdges) {
        if (edge.id === excludedEdgeId || reviewLoopEdgeIds.has(edge.id)) continue;
        if (edge.source === current && !visited.has(edge.target)) {
          visited.add(edge.target);
          queue.push(edge.target);
        }
      }
    }
    return false;
  };

  for (const edge of scopedEdges) {
    const sourceEntry = agentNodes.get(edge.source);
    if (!sourceEntry?.agent.isReviewer) continue;
    if (canReachWithout(edge.target, edge.source, edge.id)) {
      reviewLoopEdgeIds.add(edge.id);
      reviewLoops.push({
        reviewerId: edge.source,
        targetId: edge.target,
        edgeId: edge.id,
        maxRounds: clampCanvasReviewRounds(sourceEntry.agent.maxReviewRounds),
        cycleNodeIds: [],
      });
    }
  }

  const forwardEdges = scopedEdges.filter((edge) => !reviewLoopEdgeIds.has(edge.id));

  // 对 forwardEdges 做 Kahn 拓扑分层；若仍有环，说明存在非审稿节点的非法循环
  const inDegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const id of activeIds) {
    inDegree.set(id, 0);
    outgoing.set(id, []);
  }
  for (const edge of forwardEdges) {
    inDegree.set(edge.target, (inDegree.get(edge.target) ?? 0) + 1);
    outgoing.get(edge.source)!.push(edge.target);
  }

  const layers: string[][] = [];
  const orderedNodeIds: string[] = [];
  let frontier = [...activeIds].filter((id) => (inDegree.get(id) ?? 0) === 0);

  while (frontier.length > 0) {
    // 同一层按画布坐标从左到右、从上到下排序，确保调度顺序稳定可预期
    frontier.sort((a, b) => {
      const posA = agentNodes.get(a)!.node.position;
      const posB = agentNodes.get(b)!.node.position;
      return posA.x - posB.x || posA.y - posB.y || a.localeCompare(b);
    });
    layers.push(frontier);
    orderedNodeIds.push(...frontier);

    const nextFrontier: string[] = [];
    for (const id of frontier) {
      for (const nextId of outgoing.get(id) ?? []) {
        const nextDeg = (inDegree.get(nextId) ?? 1) - 1;
        inDegree.set(nextId, nextDeg);
        if (nextDeg === 0) nextFrontier.push(nextId);
      }
    }
    frontier = nextFrontier;
  }

  if (orderedNodeIds.length !== activeIds.size) {
    throw new Error('检测到非审稿节点的循环连线，请开启回指节点的「审稿回环」开关或断开环路后再运行');
  }

  // 计算每条审稿回环需要重跑的中间子图（所有既从 target 可达、又能到达 reviewer 的节点）
  const forwardReachable = (start: string): Set<string> => {
    const visited = new Set<string>([start]);
    const queue = [start];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const next of outgoing.get(cur) ?? []) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    return visited;
  };

  const incoming = new Map<string, string[]>();
  for (const id of activeIds) incoming.set(id, []);
  for (const edge of forwardEdges) incoming.get(edge.target)!.push(edge.source);

  const backwardReachable = (end: string): Set<string> => {
    const visited = new Set<string>([end]);
    const queue = [end];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const prev of incoming.get(cur) ?? []) {
        if (!visited.has(prev)) {
          visited.add(prev);
          queue.push(prev);
        }
      }
    }
    return visited;
  };

  for (const loop of reviewLoops) {
    const fromTarget = forwardReachable(loop.targetId);
    const toReviewer = backwardReachable(loop.reviewerId);
    loop.cycleNodeIds = orderedNodeIds.filter((id) => fromTarget.has(id) && toReviewer.has(id));
  }

  return {
    layers,
    orderedNodeIds,
    forwardEdges,
    reviewLoops,
  };
}

/** 采集接入指定 Agent 节点的全部上游材料（文本、Markdown、分镜、媒体摘要与其他 Agent 输出） */
export function collectCanvasAgentUpstreamContext(
  targetNodeId: string,
  nodes: readonly RFNode<BaseNodeData>[],
  edges: readonly Edge[],
  options: {
    excludeEdgeIds?: ReadonlySet<string>;
    reviewFeedback?: { reviewerLabel: string; round: number; feedback: string };
  } = {},
): { contextText: string; upstreamAgentEdges: Edge[] } {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const incomingEdges = edges.filter(
    (edge) => edge.target === targetNodeId && !options.excludeEdgeIds?.has(edge.id),
  );
  const sections: string[] = [];
  const upstreamAgentEdges: Edge[] = [];

  for (const edge of incomingEdges) {
    const source = byId.get(edge.source);
    if (!source) continue;
    const label = source.data?.label || source.id;
    const nodeType = source.type || source.data?.type;

    if (isCanvasAgentNode(source)) {
      upstreamAgentEdges.push(edge);
      const agent = readCanvasAgentNodeData(source);
      const output = typeof source.data?.output === 'string' ? source.data.output.trim() : '';
      if (output) {
        const verdictTag = agent.isReviewer && agent.lastVerdict
          ? ` [${agent.lastVerdict === 'pass' ? '审稿通过' : '打回修改'}]`
          : '';
        sections.push(`### 上游智能体：${label}（${agent.roleTitle}）${verdictTag}\n${output}`);
      }
      continue;
    }

    if (nodeType === 'ai-text' || nodeType === 'source-text' || nodeType === 'ai-markdown' || nodeType === 'comment') {
      const output = typeof source.data?.output === 'string' ? source.data.output.trim() : '';
      const prompt = typeof source.data?.prompt === 'string' ? source.data.prompt.trim() : '';
      const body = output || prompt;
      if (body) sections.push(`### 上游文本：${label}\n${body}`);
      continue;
    }

    if (nodeType === 'ai-shotlist' && Array.isArray(source.data?.shotlistRows)) {
      const rows = (source.data.shotlistRows as ShotRow[])
        .filter((row) => !isShotRowBlank(row))
        .slice(0, 30)
        .map((row) => formatShotRowBrief(row));
      if (rows.length > 0) {
        sections.push(`### 上游分镜表：${label}\n${rows.join('\n')}`);
      }
      continue;
    }

    if (
      nodeType === 'ai-image' || nodeType === 'source-image'
      || nodeType === 'ai-video' || nodeType === 'source-video'
      || nodeType === 'ai-audio' || nodeType === 'source-audio'
      || nodeType === 'ai-director'
    ) {
      const prompt = typeof source.data?.prompt === 'string' ? source.data.prompt.trim() : '';
      const annotation = typeof source.data?.annotation === 'string' ? source.data.annotation.trim() : '';
      const details = [prompt && `提示词：${prompt}`, annotation && `标注：${annotation}`]
        .filter(Boolean)
        .join('\n');
      sections.push(`### 上游素材节点：${label}（${nodeType}）\n${details || '（已连接媒体素材，当前按文字描述参与协作）'}`);
    }
  }

  if (options.reviewFeedback) {
    sections.push(
      `### 第 ${options.reviewFeedback.round} 轮审稿打回意见（来自 ${options.reviewFeedback.reviewerLabel}）\n`
      + `${options.reviewFeedback.feedback}\n\n请重点针对以上审稿意见逐项修订，输出完整的更新版本。`,
    );
  }

  return {
    contextText: sections.join('\n\n---\n\n'),
    upstreamAgentEdges,
  };
}
