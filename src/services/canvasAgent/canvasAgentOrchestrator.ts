/**
 * canvasAgentOrchestrator — 主 Agent 动态编排协议解析、宿主安全护栏、防重叠自动布局与原子落盘。
 *
 * 严格遵循宿主单边安全边界：
 * - 禁止提权（主 Agent 不可将任何节点设为 isLead: true）
 * - 禁止扩权（主 Agent 不可自动开启 mode: 'workspace'）
 * - 禁止越界（不可修改其他主 Agent 或作用域外的画布节点与连线）
 * - 所有落盘只触发一次 commitToHistory()，确保 Ctrl+Z 整批可撤回。
 */
import type { Edge, Node as RFNode } from '@xyflow/react';
import type { BaseNodeData } from '../../types';
import {
  CANVAS_AGENT_LEAD_MAX_CREATE_PER_PROPOSAL,
  CANVAS_AGENT_LEAD_MAX_MANAGED_NODES,
  CANVAS_AGENT_LEAD_MAX_OPS_PER_PROPOSAL,
  clampCanvasReviewRounds,
  createDefaultCanvasAgentData,
  getCanvasAgentRolePreset,
  normalizeCanvasAgentData,
  resolveCanvasAgentPlatform,
  type CanvasAgentGhostEdgePreview,
  type CanvasAgentGhostNodePreview,
  type CanvasAgentLeadOp,
  type CanvasAgentLeadProposal,
  type CanvasAgentRoleKind,
} from '../../types/canvasAgent';
import type { TeamExecutionTarget } from '../../types/agentTeam';
import {
  isExternalAgentProviderId,
  type ExternalAgentDescriptor,
} from '../../types/externalAgent';
import { useAppStore } from '../../store/useAppStore';
import { generateId } from '../../store/store.utils';
import { getNodeBounds, getNodeSize } from '../../utils/nodeBounds';
import { createUiNodeData } from '../uiNodeCreationData';
import { getExternalAgentCatalogSnapshot } from '../chat/externalAgents/externalAgentService';
import { isCanvasAgentNode, readCanvasAgentNodeData } from './canvasAgentGraph';
import {
  emitCanvasAgentHandoff,
  removeCanvasAgentLeadProposal,
  showCanvasAgentBubble,
} from './canvasAgentHandoffStore';

const NEW_AGENT_WIDTH = 320;
const NEW_AGENT_HEIGHT = 224;
const COL_GAP = 380;
const ROW_GAP = 264;
const VALID_ROLE_KINDS = new Set<CanvasAgentRoleKind>([
  'general', 'architect', 'writer', 'reviewer', 'director', 'coder', 'custom',
]);

export interface LeadProposalParseResult {
  displayOutput: string;
  proposal: CanvasAgentLeadProposal | null;
}

export interface LeadProposalApplyResult {
  createdNodeIds: string[];
  updatedNodeIds: string[];
  entryDispatchNodeIds: string[];
  addedEdgeCount: number;
  removedEdgeCount: number;
}

/** 计算某个主 Agent 当前有权修改的托管节点集合（绝不包含自身或其他主 Agent）。 */
export function collectLeadManagedNodeIds(
  leadNode: RFNode<BaseNodeData>,
  nodes: readonly RFNode<BaseNodeData>[],
): Set<string> {
  const managed = new Set<string>();
  for (const node of nodes) {
    if (node.id === leadNode.id || !isCanvasAgentNode(node)) continue;
    const agent = readCanvasAgentNodeData(node);
    if (agent.isLead) continue;
    if (agent.managedByLeadId === leadNode.id) {
      managed.add(node.id);
    } else if (leadNode.parentId && node.parentId === leadNode.parentId && !agent.managedByLeadId) {
      managed.add(node.id);
    }
  }
  return managed;
}

/** 为主 Agent 构造宿主编排协议说明（仅暴露可见作用域摘要与已就绪外部执行器简称，不含路径或凭据）。 */
export function buildLeadOrchestrationPrompt(
  leadNode: RFNode<BaseNodeData>,
  nodes: readonly RFNode<BaseNodeData>[],
  edges: readonly Edge[],
  externalCatalog: readonly ExternalAgentDescriptor[] = getExternalAgentCatalogSnapshot(),
): string {
  const managedIds = collectLeadManagedNodeIds(leadNode, nodes);
  const managedLines: string[] = [];
  for (const node of nodes) {
    if (!managedIds.has(node.id)) continue;
    const agent = readCanvasAgentNodeData(node);
    const flags = [agent.isReviewer ? '审稿节点' : null].filter(Boolean).join('/');
    managedLines.push(
      `- nodeId="${node.id}" | 名称="${node.data.label || agent.roleTitle}" | 角色="${agent.roleTitle}"${flags ? ` (${flags})` : ''}`,
    );
  }

  const scopedEdges = edges
    .filter((edge) => (edge.source === leadNode.id || managedIds.has(edge.source))
      && (edge.target === leadNode.id || managedIds.has(edge.target)))
    .map((edge) => `- ${edge.source} -> ${edge.target}`);

  const readyExternals = externalCatalog
    .filter((entry) => entry.available && entry.models.length > 0)
    .map((entry) => `${entry.id} (${entry.models.slice(0, 3).map((m) => m.id).join(', ')})`);

  return [
    '【主 Agent 动态编排协议】',
    '你是当前画布的主 Agent，可以按需提出新建/修改托管子 Agent 与连线的结构化提案。若当前任务无需调整画布结构，直接输出正文方案即可，不要输出代码块。',
    '需要调整画布时，先用自然语言简述编排思路，再在回复末尾附加一个 ```canvas-agent-ops JSON 代码块：',
    '```canvas-agent-ops',
    '{',
    '  "summary": "一句话说明本次编排意图",',
    '  "dispatch": true,',
    '  "ops": [',
    '    { "op": "create_agent", "refId": "writer", "label": "编剧", "roleKind": "writer", "roleTitle": "编剧", "systemPrompt": "...", "taskPrompt": "...", "platform": "claude-code", "isReviewer": false },',
    '    { "op": "create_agent", "refId": "reviewer", "label": "审稿人", "roleKind": "reviewer", "roleTitle": "审稿人", "systemPrompt": "...", "isReviewer": true, "maxReviewRounds": 2 },',
    '    { "op": "update_agent", "nodeId": "已有托管节点ID", "taskPrompt": "补充要求" },',
    '    { "op": "connect", "sourceRef": "SELF", "targetRef": "writer" },',
    '    { "op": "disconnect", "sourceNodeId": "源ID", "targetNodeId": "目标ID" },',
    '    { "op": "set_review_loop", "reviewerRef": "reviewer", "targetRef": "writer", "maxReviewRounds": 2 }',
    '  ]',
    '}',
    '```',
    '规则约束：',
    '- "SELF" 代表你自身节点；同一提案内新建节点通过唯一 refId 互连。',
    '- roleKind 仅支持 general | writer | reviewer | director | coder | custom。',
    '- 不可新建其他主 Agent，不可修改作用域之外的节点，单批最多新建 8 个节点。',
    `当前已托管节点（${managedLines.length} 个）：${managedLines.length ? `\n${managedLines.join('\n')}` : '无'}`,
    `当前作用域已有连线：${scopedEdges.length ? `\n${scopedEdges.join('\n')}` : '无'}`,
    `当前已就绪外部平台：${readyExternals.length ? readyExternals.join('；') : '无（将默认使用项目文本模型）'}`,
  ].join('\n');
}

/** 从模型输出中提取 ```canvas-agent-ops 代码块，并剥离原始 JSON 以保持卡片正文整洁。 */
export function extractLeadOpsBlock(text: string): { displayOutput: string; rawJson: string | null } {
  const fenceRegex = /```(?:canvas-agent-ops|json)\s*\r?\n([\s\S]*?)```/gi;
  let matchedBlock: RegExpExecArray | null = null;
  let candidate: RegExpExecArray | null;
  while ((candidate = fenceRegex.exec(text)) !== null) {
    const body = candidate[1]?.trim() ?? '';
    if (candidate[0].toLowerCase().startsWith('```canvas-agent-ops') || /"ops"\s*:\s*\[/.test(body)) {
      matchedBlock = candidate;
    }
  }
  if (!matchedBlock) return { displayOutput: text, rawJson: null };

  const rawJson = matchedBlock[1]?.trim() ?? '';
  const before = text.slice(0, matchedBlock.index).trimEnd();
  const after = text.slice(matchedBlock.index + matchedBlock[0].length).trimStart();
  const stripped = [before, after].filter(Boolean).join('\n\n').trim();
  return { displayOutput: stripped, rawJson };
}

function resolveSuggestedExecutionTarget(
  rawOp: Record<string, unknown>,
  externalCatalog: readonly ExternalAgentDescriptor[],
): TeamExecutionTarget | undefined {
  const rawPlatform = typeof rawOp.platform === 'string' ? rawOp.platform.trim() : '';
  const rawModel = typeof rawOp.modelId === 'string' ? rawOp.modelId.trim() : '';

  if (rawPlatform && isExternalAgentProviderId(rawPlatform)) {
    const descriptor = externalCatalog.find((entry) => entry.id === rawPlatform && entry.available);
    if (descriptor && descriptor.models.length > 0) {
      const matchedModel = rawModel
        ? descriptor.models.find((m) => m.id === rawModel)
        : descriptor.models.find((m) => m.isDefault) ?? descriptor.models[0];
      if (matchedModel) {
        return { kind: 'external-agent', providerId: rawPlatform, modelId: matchedModel.id };
      }
    }
    return undefined;
  }

  if (rawModel && rawModel.length <= 128 && !rawModel.includes('..')) {
    return { kind: 'text-model', modelId: rawModel };
  }
  return undefined;
}

function boxesOverlap(
  a: { left: number; top: number; right: number; bottom: number },
  b: { left: number; top: number; right: number; bottom: number },
  margin = 24,
): boolean {
  return !(
    a.right + margin <= b.left
    || a.left - margin >= b.right
    || a.bottom + margin <= b.top
    || a.top - margin >= b.bottom
  );
}

function computeGhostNodesLayout(
  leadNode: RFNode<BaseNodeData>,
  nodes: readonly RFNode<BaseNodeData>[],
  createOps: Extract<CanvasAgentLeadOp, { op: 'create_agent' }>[],
  ghostEdges: readonly CanvasAgentGhostEdgePreview[],
): CanvasAgentGhostNodePreview[] {
  if (createOps.length === 0) return [];

  const nodeMap = new Map(nodes.map((node) => [node.id, node]));
  const leadBounds = getNodeBounds(leadNode, nodeMap);
  const parentGroup = leadNode.parentId ? nodeMap.get(leadNode.parentId) : undefined;
  const parentBounds = parentGroup ? getNodeBounds(parentGroup, nodeMap) : null;

  // 基于新增连线做轻量 BFS 分列（默认都在主 Agent 右侧第 0 列，有串联边则向右顺延）
  const createdRefs = new Set(createOps.map((op) => op.refId));
  const depthMap = new Map<string, number>();
  for (const op of createOps) depthMap.set(op.refId, 0);

  for (let pass = 0; pass < createOps.length; pass++) {
    let changed = false;
    for (const edge of ghostEdges) {
      if (edge.isReviewLoop) continue;
      if (createdRefs.has(edge.sourceRef) && createdRefs.has(edge.targetRef)) {
        const nextDepth = (depthMap.get(edge.sourceRef) ?? 0) + 1;
        if (nextDepth > (depthMap.get(edge.targetRef) ?? 0)) {
          depthMap.set(edge.targetRef, nextDepth);
          changed = true;
        }
      }
    }
    if (!changed) break;
  }

  // 按列分组
  const columns = new Map<number, Extract<CanvasAgentLeadOp, { op: 'create_agent' }>[]>();
  for (const op of createOps) {
    const col = depthMap.get(op.refId) ?? 0;
    const list = columns.get(col) ?? [];
    list.push(op);
    columns.set(col, list);
  }

  // 收集当前画布上所有非分组节点边界，用于避让重叠
  const occupied = nodes
    .filter((node) => node.type !== 'group' && !node.hidden)
    .map((node) => getNodeBounds(node, nodeMap));

  const previews: CanvasAgentGhostNodePreview[] = [];
  const sortedCols = [...columns.keys()].sort((a, b) => a - b);

  for (const col of sortedCols) {
    const colOps = columns.get(col)!;
    const baseX = Math.round(leadBounds.right + 120 + col * COL_GAP);
    const totalColHeight = (colOps.length - 1) * ROW_GAP + NEW_AGENT_HEIGHT;
    const startY = Math.round(leadBounds.centerY - totalColHeight / 2);

    for (let rowIndex = 0; rowIndex < colOps.length; rowIndex++) {
      const op = colOps[rowIndex];
      let x = baseX;
      let y = startY + rowIndex * ROW_GAP;

      if (parentBounds) {
        x = Math.max(Math.round(parentBounds.left + 24), x);
        y = Math.max(Math.round(parentBounds.top + 48), y);
      }

      // 碰撞避让：若与已有节点或同批已放置虚影重叠，向下顺移
      let attempts = 0;
      while (attempts < 12) {
        const box = { left: x, top: y, right: x + NEW_AGENT_WIDTH, bottom: y + NEW_AGENT_HEIGHT };
        if (!occupied.some((other) => boxesOverlap(box, other))) break;
        y += ROW_GAP;
        attempts += 1;
      }

      const finalBox = { left: x, top: y, right: x + NEW_AGENT_WIDTH, bottom: y + NEW_AGENT_HEIGHT };
      occupied.push({
        x,
        y,
        width: NEW_AGENT_WIDTH,
        height: NEW_AGENT_HEIGHT,
        centerX: x + NEW_AGENT_WIDTH / 2,
        centerY: y + NEW_AGENT_HEIGHT / 2,
        ...finalBox,
      });

      const relativePosition = parentBounds
        ? {
          x: Math.max(24, Math.round(x - parentBounds.left)),
          y: Math.max(48, Math.round(y - parentBounds.top)),
        }
        : { x, y };

      previews.push({
        refId: op.refId,
        label: op.label,
        roleTitle: op.roleTitle,
        platform: resolveCanvasAgentPlatform(op.executionTarget),
        isReviewer: Boolean(op.isReviewer),
        position: { x, y },
        relativePosition,
        width: NEW_AGENT_WIDTH,
        height: NEW_AGENT_HEIGHT,
      });
    }
  }

  return previews;
}

/**
 * 解析并校验主 Agent 输出的结构化改图提案。
 * 所有安全红线在此强制执行，绝不信任模型原始字段。
 */
export function parseAndValidateLeadProposal(input: {
  projectId: string;
  leadNode: RFNode<BaseNodeData>;
  text: string;
  nodes: readonly RFNode<BaseNodeData>[];
  edges: readonly Edge[];
  externalCatalog?: readonly ExternalAgentDescriptor[];
}): LeadProposalParseResult {
  const { projectId, leadNode, text, nodes, edges } = input;
  const externalCatalog = input.externalCatalog ?? getExternalAgentCatalogSnapshot();
  const { displayOutput, rawJson } = extractLeadOpsBlock(text);
  if (!rawJson) return { displayOutput: text, proposal: null };

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { displayOutput: text, proposal: null };
  }
  if (!parsed || typeof parsed !== 'object') return { displayOutput: text, proposal: null };

  const record = parsed as Record<string, unknown>;
  const rawOps = Array.isArray(record.ops) ? record.ops : [];
  if (rawOps.length === 0) return { displayOutput: displayOutput || text, proposal: null };

  const leadAgent = readCanvasAgentNodeData(leadNode);
  const managedIds = collectLeadManagedNodeIds(leadNode, nodes);
  const existingNodeIds = new Set(nodes.map((node) => node.id));
  const upstreamReadableIds = new Set<string>([
    leadNode.id,
    ...edges.filter((edge) => edge.target === leadNode.id).map((edge) => edge.source),
  ]);
  const existingManagedCount = nodes.filter(
    (node) => isCanvasAgentNode(node) && readCanvasAgentNodeData(node).managedByLeadId === leadNode.id,
  ).length;

  const ops: CanvasAgentLeadOp[] = [];
  const blockedReasons: string[] = [];
  const createdRefs = new Set<string>();
  const createOps: Extract<CanvasAgentLeadOp, { op: 'create_agent' }>[] = [];
  const ghostEdges: CanvasAgentGhostEdgePreview[] = [];

  const pushBlocked = (reason: string) => {
    if (!blockedReasons.includes(reason)) blockedReasons.push(reason);
  };

  if (rawOps.length > CANVAS_AGENT_LEAD_MAX_OPS_PER_PROPOSAL) {
    pushBlocked(`操作总数超出单批上限（最多 ${CANVAS_AGENT_LEAD_MAX_OPS_PER_PROPOSAL} 项），多余项已截断`);
  }

  for (const item of rawOps.slice(0, CANVAS_AGENT_LEAD_MAX_OPS_PER_PROPOSAL)) {
    if (!item || typeof item !== 'object') continue;
    const rawOp = item as Record<string, unknown>;
    const opType = typeof rawOp.op === 'string' ? rawOp.op.trim() : '';

    if (opType === 'create_agent') {
      if (createOps.length >= CANVAS_AGENT_LEAD_MAX_CREATE_PER_PROPOSAL) {
        pushBlocked(`单批最多新建 ${CANVAS_AGENT_LEAD_MAX_CREATE_PER_PROPOSAL} 个智能体，已忽略超出项`);
        continue;
      }
      if (existingManagedCount + createOps.length >= CANVAS_AGENT_LEAD_MAX_MANAGED_NODES) {
        pushBlocked(`当前主 Agent 托管节点已达上限（${CANVAS_AGENT_LEAD_MAX_MANAGED_NODES} 个）`);
        continue;
      }
      if (rawOp.isLead === true) {
        pushBlocked('已拦截提权请求：主 Agent 不可将新建节点设为新的主 Agent');
      }
      if (rawOp.mode === 'workspace') {
        pushBlocked('已拦截越权请求：主 Agent 不可自动开启本地工作区权限');
      }

      const rawRefId = typeof rawOp.refId === 'string' ? rawOp.refId.trim() : '';
      const refId = rawRefId && rawRefId !== 'SELF' && !existingNodeIds.has(rawRefId) && !createdRefs.has(rawRefId)
        ? rawRefId.slice(0, 40)
        : `draft-${createOps.length + 1}`;
      const rawRoleKind = typeof rawOp.roleKind === 'string' && VALID_ROLE_KINDS.has(rawOp.roleKind as CanvasAgentRoleKind)
        ? (rawOp.roleKind as CanvasAgentRoleKind)
        : 'general';
      // 防止通过 roleKind='architect' 隐式开启 isLead
      const safeRoleKind: CanvasAgentRoleKind = rawRoleKind === 'architect' ? 'general' : rawRoleKind;
      const preset = getCanvasAgentRolePreset(safeRoleKind);
      const roleTitle = typeof rawOp.roleTitle === 'string' && rawOp.roleTitle.trim()
        ? rawOp.roleTitle.trim().slice(0, 48)
        : preset.roleTitle;
      const label = typeof rawOp.label === 'string' && rawOp.label.trim()
        ? rawOp.label.trim().slice(0, 48)
        : roleTitle;
      const systemPrompt = typeof rawOp.systemPrompt === 'string' && rawOp.systemPrompt.trim()
        ? rawOp.systemPrompt.trim().slice(0, 4000)
        : preset.systemPrompt;
      const taskPrompt = typeof rawOp.taskPrompt === 'string' ? rawOp.taskPrompt.trim().slice(0, 2000) : '';
      const executionTarget = resolveSuggestedExecutionTarget(rawOp, externalCatalog);
      const isReviewer = rawOp.isReviewer === true || safeRoleKind === 'reviewer';
      const maxReviewRounds = clampCanvasReviewRounds(
        typeof rawOp.maxReviewRounds === 'number' ? rawOp.maxReviewRounds : undefined,
      );

      const createOp: Extract<CanvasAgentLeadOp, { op: 'create_agent' }> = {
        op: 'create_agent',
        refId,
        label,
        roleKind: safeRoleKind,
        roleTitle,
        systemPrompt,
        ...(taskPrompt ? { taskPrompt } : {}),
        ...(executionTarget ? { executionTarget } : {}),
        isReviewer,
        maxReviewRounds,
      };
      createdRefs.add(refId);
      createOps.push(createOp);
      ops.push(createOp);
      continue;
    }

    if (opType === 'update_agent') {
      const nodeId = typeof rawOp.nodeId === 'string' ? rawOp.nodeId.trim() : '';
      if (!nodeId || !managedIds.has(nodeId)) {
        pushBlocked(`已拦截越权修改：节点 ${nodeId || '未知'} 不在当前主 Agent 托管范围内`);
        continue;
      }
      if (rawOp.isLead === true) {
        pushBlocked('已拦截提权请求：主 Agent 不可将托管节点提升为主 Agent');
      }
      if (rawOp.mode === 'workspace') {
        pushBlocked('已拦截越权请求：主 Agent 不可自动开启本地工作区权限');
      }
      const updateOp: Extract<CanvasAgentLeadOp, { op: 'update_agent' }> = {
        op: 'update_agent',
        nodeId,
        ...(typeof rawOp.label === 'string' && rawOp.label.trim() ? { label: rawOp.label.trim().slice(0, 48) } : {}),
        ...(typeof rawOp.roleTitle === 'string' && rawOp.roleTitle.trim() ? { roleTitle: rawOp.roleTitle.trim().slice(0, 48) } : {}),
        ...(typeof rawOp.systemPrompt === 'string' && rawOp.systemPrompt.trim() ? { systemPrompt: rawOp.systemPrompt.trim().slice(0, 4000) } : {}),
        ...(typeof rawOp.taskPrompt === 'string' ? { taskPrompt: rawOp.taskPrompt.trim().slice(0, 2000) } : {}),
        ...(typeof rawOp.isReviewer === 'boolean' ? { isReviewer: rawOp.isReviewer } : {}),
        ...(typeof rawOp.maxReviewRounds === 'number' ? { maxReviewRounds: clampCanvasReviewRounds(rawOp.maxReviewRounds) } : {}),
      };
      const targetExec = resolveSuggestedExecutionTarget(rawOp, externalCatalog);
      if (targetExec) updateOp.executionTarget = targetExec;
      ops.push(updateOp);
      continue;
    }

    if (opType === 'connect') {
      const rawSource = typeof rawOp.sourceRef === 'string' ? rawOp.sourceRef.trim() : '';
      const rawTarget = typeof rawOp.targetRef === 'string' ? rawOp.targetRef.trim() : '';
      const sourceRef = rawSource === 'SELF' ? leadNode.id : rawSource;
      const targetRef = rawTarget === 'SELF' ? leadNode.id : rawTarget;

      const sourceValid = createdRefs.has(sourceRef) || managedIds.has(sourceRef) || upstreamReadableIds.has(sourceRef);
      const targetValid = createdRefs.has(targetRef) || managedIds.has(targetRef);
      if (!sourceRef || !targetRef || sourceRef === targetRef || !sourceValid || !targetValid) {
        pushBlocked(`已拦截无效或越界连线：${rawSource || '?'} -> ${rawTarget || '?'}`);
        continue;
      }
      ops.push({ op: 'connect', sourceRef, targetRef });
      ghostEdges.push({
        id: `ghost-edge-${ghostEdges.length + 1}`,
        sourceRef,
        targetRef,
        isReviewLoop: false,
      });
      continue;
    }

    if (opType === 'disconnect') {
      const sourceNodeId = typeof rawOp.sourceNodeId === 'string' ? rawOp.sourceNodeId.trim() : '';
      const targetNodeId = typeof rawOp.targetNodeId === 'string' ? rawOp.targetNodeId.trim() : '';
      const inScope = (sourceNodeId === leadNode.id || managedIds.has(sourceNodeId))
        && (targetNodeId === leadNode.id || managedIds.has(targetNodeId));
      if (!inScope || !edges.some((e) => e.source === sourceNodeId && e.target === targetNodeId)) {
        pushBlocked(`已拦截越界或不存在的断线操作：${sourceNodeId || '?'} -> ${targetNodeId || '?'}`);
        continue;
      }
      ops.push({ op: 'disconnect', sourceNodeId, targetNodeId });
      continue;
    }

    if (opType === 'set_review_loop') {
      const reviewerRef = typeof rawOp.reviewerRef === 'string' ? rawOp.reviewerRef.trim() : '';
      const targetRef = typeof rawOp.targetRef === 'string' ? rawOp.targetRef.trim() : '';
      const validReviewer = createdRefs.has(reviewerRef) || managedIds.has(reviewerRef);
      const validTarget = createdRefs.has(targetRef) || managedIds.has(targetRef);
      if (!reviewerRef || !targetRef || reviewerRef === targetRef || !validReviewer || !validTarget) {
        pushBlocked(`已拦截越界审稿回环：${reviewerRef || '?'} -> ${targetRef || '?'}`);
        continue;
      }
      const maxReviewRounds = clampCanvasReviewRounds(
        typeof rawOp.maxReviewRounds === 'number' ? rawOp.maxReviewRounds : undefined,
      );
      ops.push({ op: 'set_review_loop', reviewerRef, targetRef, maxReviewRounds });
      ghostEdges.push({
        id: `ghost-loop-${ghostEdges.length + 1}`,
        sourceRef: reviewerRef,
        targetRef,
        isReviewLoop: true,
      });
    }
  }

  if (ops.length === 0 && blockedReasons.length === 0) {
    return { displayOutput: displayOutput || text, proposal: null };
  }

  const ghostNodes = computeGhostNodesLayout(leadNode, nodes, createOps, ghostEdges);
  const summary = typeof record.summary === 'string' && record.summary.trim()
    ? record.summary.trim().slice(0, 120)
    : `编排提案：新建 ${createOps.length} 个智能体，调整 ${ops.length - createOps.length} 项配置/连线`;

  const proposal: CanvasAgentLeadProposal = {
    id: `lead-prop-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    projectId,
    leadNodeId: leadNode.id,
    leadLabel: leadNode.data.label || leadAgent.roleTitle,
    leadPlatform: resolveCanvasAgentPlatform(leadAgent.executionTarget),
    policy: leadAgent.leadPolicy ?? 'confirm',
    ...(leadNode.parentId ? { parentGroupId: leadNode.parentId } : {}),
    summary,
    dispatch: record.dispatch !== false,
    ops,
    blockedReasons,
    ghostNodes,
    ghostEdges,
    createdAt: Date.now(),
  };

  return {
    displayOutput: displayOutput || summary,
    proposal,
  };
}

/**
 * 将已校验的主 Agent 提案原子落盘到当前画布（仅提交一次 commitToHistory）。
 * 落盘前再次复核 projectId、主 Agent 身份与全部托管作用域（防 TOCTOU）。
 */
export function applyCanvasAgentLeadProposal(
  proposal: CanvasAgentLeadProposal,
  options: { smoothLine?: boolean } = {},
): LeadProposalApplyResult {
  const state = useAppStore.getState();
  if (state.currentProjectId !== proposal.projectId) {
    removeCanvasAgentLeadProposal(proposal.id);
    throw new Error('当前项目已切换，该编排提案已失效');
  }
  const leadNode = state.nodes.find((node) => node.id === proposal.leadNodeId);
  if (!leadNode || !isCanvasAgentNode(leadNode) || !readCanvasAgentNodeData(leadNode).isLead) {
    removeCanvasAgentLeadProposal(proposal.id);
    throw new Error('原主 Agent 节点已移除或不再是主 Agent，无法应用提案');
  }

  const liveManagedIds = collectLeadManagedNodeIds(leadNode, state.nodes);
  const ghostByRef = new Map(proposal.ghostNodes.map((g) => [g.refId, g]));
  const refToRealId = new Map<string, string>();
  const createdNodes: RFNode<BaseNodeData>[] = [];
  const updatedById = new Map<string, Partial<BaseNodeData>>();
  const addedEdges: Edge[] = [];
  const removedEdgeIds: string[] = [];
  const edgeType = options.smoothLine ? 'smoothstep' : 'default';

  const parentGroupId = leadNode.parentId && state.nodes.some((n) => n.id === leadNode.parentId && n.type === 'group')
    ? leadNode.parentId
    : undefined;

  // 1. 构建新建节点（强制 isLead: false、mode: 'creative'、managedByLeadId: leadNode.id）
  for (const op of proposal.ops) {
    if (op.op !== 'create_agent') continue;
    const realId = `node-${generateId()}`;
    refToRealId.set(op.refId, realId);
    const ghost = ghostByRef.get(op.refId);
    const baseData = createUiNodeData('ai-agent', op.label, 'generator');
    const canvasAgent = createDefaultCanvasAgentData(op.roleKind, {
      roleTitle: op.roleTitle,
      systemPrompt: op.systemPrompt,
      taskPrompt: op.taskPrompt ?? '',
      executionTarget: op.executionTarget,
      mode: 'creative',
      isLead: false,
      managedByLeadId: leadNode.id,
      isReviewer: Boolean(op.isReviewer),
      maxReviewRounds: clampCanvasReviewRounds(op.maxReviewRounds),
      runStatus: 'idle',
    });
    createdNodes.push({
      id: realId,
      type: 'ai-agent',
      position: parentGroupId
        ? (ghost?.relativePosition ?? { x: 40, y: 60 })
        : (ghost?.position ?? { x: leadNode.position.x + 420, y: leadNode.position.y }),
      ...(parentGroupId ? { parentId: parentGroupId, extent: 'parent' as const } : {}),
      data: {
        ...baseData,
        label: op.label,
        canvasAgent,
      },
    });
  }

  const resolveRef = (ref: string): string | null => {
    if (ref === 'SELF' || ref === leadNode.id) return leadNode.id;
    if (refToRealId.has(ref)) return refToRealId.get(ref)!;
    if (state.nodes.some((node) => node.id === ref)) return ref;
    return null;
  };

  // 2. 应用更新、连线、断线与审稿回环
  for (const op of proposal.ops) {
    if (op.op === 'update_agent') {
      if (!liveManagedIds.has(op.nodeId)) continue;
      const existing = state.nodes.find((node) => node.id === op.nodeId);
      if (!existing || !isCanvasAgentNode(existing)) continue;
      const prevAgent = normalizeCanvasAgentData(existing.data.canvasAgent);
      const prevPatch = updatedById.get(op.nodeId);
      const baseAgent = prevPatch?.canvasAgent ? normalizeCanvasAgentData(prevPatch.canvasAgent) : prevAgent;
      updatedById.set(op.nodeId, {
        ...prevPatch,
        ...(op.label ? { label: op.label } : {}),
        canvasAgent: {
          ...baseAgent,
          ...(op.roleTitle ? { roleTitle: op.roleTitle } : {}),
          ...(op.systemPrompt ? { systemPrompt: op.systemPrompt } : {}),
          ...(op.taskPrompt !== undefined ? { taskPrompt: op.taskPrompt } : {}),
          ...(op.executionTarget ? { executionTarget: op.executionTarget } : {}),
          ...(op.isReviewer !== undefined ? { isReviewer: op.isReviewer } : {}),
          ...(op.maxReviewRounds !== undefined ? { maxReviewRounds: clampCanvasReviewRounds(op.maxReviewRounds) } : {}),
          isLead: false,
          mode: 'creative',
          managedByLeadId: leadNode.id,
        },
      });
    } else if (op.op === 'connect') {
      const source = resolveRef(op.sourceRef);
      const target = resolveRef(op.targetRef);
      if (!source || !target || source === target) continue;
      addedEdges.push({
        id: `edge-${generateId()}`,
        source,
        sourceHandle: 'right',
        target,
        targetHandle: 'left',
        type: edgeType,
      });
    } else if (op.op === 'disconnect') {
      const inScope = (op.sourceNodeId === leadNode.id || liveManagedIds.has(op.sourceNodeId))
        && (op.targetNodeId === leadNode.id || liveManagedIds.has(op.targetNodeId));
      if (!inScope) continue;
      for (const edge of state.edges) {
        if (edge.source === op.sourceNodeId && edge.target === op.targetNodeId) {
          removedEdgeIds.push(edge.id);
        }
      }
    } else if (op.op === 'set_review_loop') {
      const reviewerId = resolveRef(op.reviewerRef);
      const targetId = resolveRef(op.targetRef);
      if (!reviewerId || !targetId || reviewerId === targetId) continue;
      // 确保审稿节点开启 isReviewer 与轮次上限
      const createdReviewer = createdNodes.find((node) => node.id === reviewerId);
      if (createdReviewer && createdReviewer.data.canvasAgent) {
        createdReviewer.data.canvasAgent = {
          ...createdReviewer.data.canvasAgent,
          isReviewer: true,
          maxReviewRounds: clampCanvasReviewRounds(op.maxReviewRounds),
        };
      } else if (liveManagedIds.has(reviewerId)) {
        const existing = state.nodes.find((node) => node.id === reviewerId);
        if (existing && isCanvasAgentNode(existing)) {
          const prevPatch = updatedById.get(reviewerId);
          const baseAgent = prevPatch?.canvasAgent
            ? normalizeCanvasAgentData(prevPatch.canvasAgent)
            : normalizeCanvasAgentData(existing.data.canvasAgent);
          updatedById.set(reviewerId, {
            ...prevPatch,
            canvasAgent: {
              ...baseAgent,
              isReviewer: true,
              maxReviewRounds: clampCanvasReviewRounds(op.maxReviewRounds),
            },
          });
        }
      }
      addedEdges.push({
        id: `edge-${generateId()}`,
        source: reviewerId,
        sourceHandle: 'right',
        target: targetId,
        targetHandle: 'left',
        type: edgeType,
      });
    }
  }

  // 3. 若主 Agent 在协作组内，按新建成员的相对边界自动扩充容器尺寸避免裁切
  let groupResize: { groupId: string; width: number; height: number } | undefined;
  if (parentGroupId && createdNodes.length > 0) {
    const groupNode = state.nodes.find((node) => node.id === parentGroupId);
    if (groupNode) {
      const currentSize = getNodeSize(groupNode);
      let reqW = currentSize.width;
      let reqH = currentSize.height;
      for (const child of createdNodes) {
        reqW = Math.max(reqW, Math.round(child.position.x + NEW_AGENT_WIDTH + 32));
        reqH = Math.max(reqH, Math.round(child.position.y + NEW_AGENT_HEIGHT + 32));
      }
      if (reqW > currentSize.width || reqH > currentSize.height) {
        groupResize = { groupId: parentGroupId, width: reqW, height: reqH };
      }
    }
  }

  // 4. 一次性原子写回（只提交一次历史快照）
  state.applyCanvasAgentMutations({
    createdNodes,
    updatedNodes: [...updatedById.entries()].map(([id, patch]) => ({ id, patch })),
    addedEdges,
    removedEdgeIds,
    groupResize,
  });
  removeCanvasAgentLeadProposal(proposal.id);

  // 5. 触发主 Agent 召唤吉祥物反馈与新连线信使火花
  showCanvasAgentBubble({
    nodeId: leadNode.id,
    text: createdNodes.length > 0
      ? `已召唤 ${createdNodes.length} 位新成员加入协作`
      : '已更新协作连线与任务配置',
    tone: 'pass',
    pose: 'summoning',
    durationMs: 2600,
  });
  for (const edge of addedEdges) {
    if (edge.source === leadNode.id) {
      emitCanvasAgentHandoff({
        edgeId: edge.id,
        sourceNodeId: leadNode.id,
        targetNodeId: edge.target,
        platform: proposal.leadPlatform,
        label: '新任务已分配',
        durationMs: 680,
      });
    }
  }

  // 找出本次编排后应作为入口启动的托管节点（优先主 Agent 直接连出的新建/更新节点）
  const touchedIds = new Set([...createdNodes.map((n) => n.id), ...updatedById.keys()]);
  const directFromLead = addedEdges
    .filter((edge) => edge.source === leadNode.id && touchedIds.has(edge.target))
    .map((edge) => edge.target);
  const entryDispatchNodeIds = directFromLead.length > 0
    ? [...new Set(directFromLead)]
    : createdNodes.length > 0
      ? [createdNodes[0].id]
      : [...updatedById.keys()].slice(0, 1);

  return {
    createdNodeIds: createdNodes.map((n) => n.id),
    updatedNodeIds: [...updatedById.keys()],
    entryDispatchNodeIds,
    addedEdgeCount: addedEdges.length,
    removedEdgeCount: removedEdgeIds.length,
  };
}
