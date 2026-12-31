import {
  EXTERNAL_AGENT_METADATA,
  isExternalAgentProviderId,
  type ExternalAgentProviderId,
} from './externalAgent';
import type { TeamExecutionTarget } from './agentTeam';

export type CanvasAgentMode = 'creative' | 'workspace';

export type CanvasAgentRoleKind =
  | 'general'
  | 'architect'
  | 'writer'
  | 'reviewer'
  | 'director'
  | 'coder'
  | 'custom';

export type CanvasAgentRunStatus =
  | 'idle'
  | 'queued'
  | 'thinking'
  | 'streaming'
  | 'handoff'
  | 'approved'
  | 'revising'
  | 'error';

export type CanvasAgentLeadPolicy = 'plan' | 'confirm' | 'auto';

export type CanvasAgentVerdict = 'pass' | 'revise';

export type CanvasAgentMascotPlatform =
  | ExternalAgentProviderId
  | 'deepseek'
  | 'minimax'
  | 'qwen'
  | 'ai-canvas';

export type CanvasAgentMascotPose =
  | 'idle'
  | 'queued'
  | 'thinking'
  | 'streaming'
  | 'handoff'
  | 'receiving'
  | 'approved'
  | 'revising'
  | 'summoning'
  | 'error';

export interface CanvasAgentHistoryEntry {
  id: string;
  timestamp: number;
  round: number;
  direction: 'in' | 'out';
  peerNodeId?: string;
  peerLabel?: string;
  verdict?: CanvasAgentVerdict;
  summary: string;
  outputExcerpt: string;
}

/**
 * 画布 Agent 节点可持久化数据契约。
 * 不得包含 API Key、令牌、本机绝对路径、工作区句柄或运行时 AbortController。
 */
export interface CanvasAgentData {
  version: 1;
  roleKind: CanvasAgentRoleKind;
  roleTitle: string;
  systemPrompt: string;
  taskPrompt?: string;
  executionTarget?: TeamExecutionTarget;
  effort?: string;
  mode: CanvasAgentMode;
  /** 阶段 2：支持 1 个或多个主 Agent 动态创建/修改托管子 Agent 与连线 */
  isLead?: boolean;
  leadPolicy?: CanvasAgentLeadPolicy;
  managedByLeadId?: string;
  /** 是否作为审稿节点；当其输出连回上游祖先 Agent 时自动识别为有限轮次审稿回环 */
  isReviewer?: boolean;
  maxReviewRounds?: number;
  /** 阶段 3 工作区模式：可选白名单相对路径文件（最多 6 项，不含绝对路径或 ..） */
  workspaceRelativeFiles?: string[];
  /** 阶段 3 工作区模式：对支持的外部 CLI（Claude Code / Codex）是否在隔离 Git Worktree 中执行 */
  workspaceUseWorktree?: boolean;
  runStatus?: CanvasAgentRunStatus;
  lastVerdict?: CanvasAgentVerdict;
  lastHandoffNote?: string;
  lastRound?: number;
  lastRunAt?: number;
  history?: CanvasAgentHistoryEntry[];
}

export interface CanvasAgentRolePreset {
  kind: CanvasAgentRoleKind;
  label: string;
  roleTitle: string;
  systemPrompt: string;
  isReviewer?: boolean;
  isLead?: boolean;
}

export const CANVAS_AGENT_DEFAULT_MAX_CALLS = 12;
export const CANVAS_AGENT_HARD_MAX_CALLS = 40;
export const CANVAS_AGENT_DEFAULT_REVIEW_ROUNDS = 2;
export const CANVAS_AGENT_HARD_MAX_REVIEW_ROUNDS = 5;
export const CANVAS_AGENT_MAX_OUTPUT_CHARS = 32_000;
export const CANVAS_AGENT_MAX_HISTORY_ENTRIES = 20;
export const CANVAS_AGENT_LEAD_MAX_CREATE_PER_PROPOSAL = 8;
export const CANVAS_AGENT_LEAD_MAX_OPS_PER_PROPOSAL = 16;
export const CANVAS_AGENT_LEAD_MAX_MANAGED_NODES = 20;

/**
 * GroupNode 升级为可选「Agent 协作组」时的持久化配置（存于 group 节点的 data.agentGroup）。
 * 缺失或 enabled=false 时保持普通分组文件夹外观与行为不变。
 */
export interface CanvasAgentGroupConfig {
  version: 1;
  enabled: boolean;
  sharedGoal?: string;
  maxCalls?: number;
}

export type CanvasAgentLeadOp =
  | {
    op: 'create_agent';
    refId: string;
    label: string;
    roleKind: CanvasAgentRoleKind;
    roleTitle: string;
    systemPrompt: string;
    taskPrompt?: string;
    executionTarget?: TeamExecutionTarget;
    isReviewer?: boolean;
    maxReviewRounds?: number;
  }
  | {
    op: 'update_agent';
    nodeId: string;
    label?: string;
    roleTitle?: string;
    systemPrompt?: string;
    taskPrompt?: string;
    executionTarget?: TeamExecutionTarget;
    isReviewer?: boolean;
    maxReviewRounds?: number;
  }
  | {
    op: 'connect';
    sourceRef: string;
    targetRef: string;
  }
  | {
    op: 'disconnect';
    sourceNodeId: string;
    targetNodeId: string;
  }
  | {
    op: 'set_review_loop';
    reviewerRef: string;
    targetRef: string;
    maxReviewRounds: number;
  };

export interface CanvasAgentGhostNodePreview {
  refId: string;
  label: string;
  roleTitle: string;
  platform: CanvasAgentMascotPlatform;
  isReviewer: boolean;
  position: { x: number; y: number };
  relativePosition: { x: number; y: number };
  width: number;
  height: number;
}

export interface CanvasAgentGhostEdgePreview {
  id: string;
  sourceRef: string;
  targetRef: string;
  isReviewLoop: boolean;
}

/** 仅驻留内存的主 Agent 改图提案，不进入持久化或历史快照，直到用户显式应用或 Auto 模式落地。 */
export interface CanvasAgentLeadProposal {
  id: string;
  projectId: string;
  leadNodeId: string;
  leadLabel: string;
  leadPlatform: CanvasAgentMascotPlatform;
  policy: CanvasAgentLeadPolicy;
  parentGroupId?: string;
  summary: string;
  dispatch: boolean;
  ops: CanvasAgentLeadOp[];
  blockedReasons: string[];
  ghostNodes: CanvasAgentGhostNodePreview[];
  ghostEdges: CanvasAgentGhostEdgePreview[];
  createdAt: number;
}

export const CANVAS_AGENT_ROLE_PRESETS: readonly CanvasAgentRolePreset[] = Object.freeze([
  {
    kind: 'general',
    label: '协作助手',
    roleTitle: '协作助手',
    systemPrompt: '你是一位高效的多智能体协作成员。请结合上游传递的材料与当前任务要求，输出清晰、可直接交付给下游节点使用的结构化内容。',
  },
  {
    kind: 'architect',
    label: '主策划 / 架构师',
    roleTitle: '主策划',
    isLead: true,
    systemPrompt: '你负责拆解复杂目标、明确结构与约束、统筹各环节衔接。请输出目标拆解、关键步骤、边界条件和给下游执行者的清晰任务说明。',
  },
  {
    kind: 'writer',
    label: '创意撰稿人',
    roleTitle: '编剧 / 文案',
    systemPrompt: '你负责根据上游设定与修改意见撰写高质量正文、脚本或提示词。若收到审稿打回意见，请逐条回应并输出完整修订稿。',
  },
  {
    kind: 'reviewer',
    label: '质量审稿人',
    roleTitle: '审稿人',
    isReviewer: true,
    systemPrompt: '你是严格的质量把关审稿人。请审查上游输出是否满足目标、逻辑连贯且无明显遗漏。回复第一行必须写「VERDICT: PASS」或「VERDICT: REVISE」，随后用简洁条目列出通过理由或具体修改建议。',
  },
  {
    kind: 'director',
    label: '视觉导演 / 分镜师',
    roleTitle: '视觉导演',
    systemPrompt: '你负责把文字内容转化为画面语言、景别构图、光线氛围与可直接用于图像或视频节点的精准视觉提示词。',
  },
  {
    kind: 'coder',
    label: '技术实现 / 审阅',
    roleTitle: '技术专家',
    systemPrompt: '你负责分析技术方案、梳理接口契约、审阅边界条件与潜在缺陷，输出清晰可执行的实现要点或问题清单。',
  },
]);

export function getCanvasAgentRolePreset(kind: CanvasAgentRoleKind): CanvasAgentRolePreset {
  return CANVAS_AGENT_ROLE_PRESETS.find((item) => item.kind === kind) ?? CANVAS_AGENT_ROLE_PRESETS[0];
}

export function createDefaultCanvasAgentData(
  roleKind: CanvasAgentRoleKind = 'general',
  overrides: Partial<CanvasAgentData> = {},
): CanvasAgentData {
  const preset = getCanvasAgentRolePreset(roleKind);
  return {
    version: 1,
    roleKind,
    roleTitle: preset.roleTitle,
    systemPrompt: preset.systemPrompt,
    taskPrompt: '',
    mode: 'creative',
    isLead: preset.isLead ?? false,
    leadPolicy: 'confirm',
    isReviewer: preset.isReviewer ?? false,
    maxReviewRounds: CANVAS_AGENT_DEFAULT_REVIEW_ROUNDS,
    runStatus: 'idle',
    history: [],
    ...overrides,
  };
}

export function clampCanvasReviewRounds(value?: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return CANVAS_AGENT_DEFAULT_REVIEW_ROUNDS;
  return Math.max(1, Math.min(CANVAS_AGENT_HARD_MAX_REVIEW_ROUNDS, Math.round(value)));
}

export function clampCanvasAgentMaxCalls(value?: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return CANVAS_AGENT_DEFAULT_MAX_CALLS;
  return Math.max(1, Math.min(CANVAS_AGENT_HARD_MAX_CALLS, Math.round(value)));
}

export function createDefaultCanvasAgentGroupConfig(
  overrides: Partial<CanvasAgentGroupConfig> = {},
): CanvasAgentGroupConfig {
  return {
    version: 1,
    enabled: true,
    sharedGoal: '',
    maxCalls: CANVAS_AGENT_DEFAULT_MAX_CALLS,
    ...overrides,
  };
}

export function normalizeCanvasAgentGroupConfig(raw: unknown): CanvasAgentGroupConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const data = raw as Partial<CanvasAgentGroupConfig>;
  return {
    version: 1,
    enabled: Boolean(data.enabled),
    ...(typeof data.sharedGoal === 'string' ? { sharedGoal: data.sharedGoal.slice(0, 1200) } : {}),
    maxCalls: clampCanvasAgentMaxCalls(data.maxCalls),
  };
}

export function normalizeCanvasAgentData(raw: unknown): CanvasAgentData {
  if (!raw || typeof raw !== 'object') return createDefaultCanvasAgentData();
  const data = raw as Partial<CanvasAgentData>;
  const roleKind: CanvasAgentRoleKind =
    data.roleKind && ['general', 'architect', 'writer', 'reviewer', 'director', 'coder', 'custom'].includes(data.roleKind)
      ? data.roleKind
      : 'general';
  const preset = getCanvasAgentRolePreset(roleKind);
  const mode: CanvasAgentMode = data.mode === 'workspace' ? 'workspace' : 'creative';
  const leadPolicy: CanvasAgentLeadPolicy =
    data.leadPolicy === 'plan' || data.leadPolicy === 'auto' ? data.leadPolicy : 'confirm';
  let executionTarget: TeamExecutionTarget | undefined;
  if (data.executionTarget && typeof data.executionTarget === 'object') {
    if (
      data.executionTarget.kind === 'external-agent'
      && isExternalAgentProviderId(data.executionTarget.providerId)
      && typeof data.executionTarget.modelId === 'string'
      && data.executionTarget.modelId.trim()
    ) {
      executionTarget = {
        kind: 'external-agent',
        providerId: data.executionTarget.providerId,
        modelId: data.executionTarget.modelId.trim(),
      };
    } else if (
      data.executionTarget.kind === 'text-model'
      && typeof data.executionTarget.modelId === 'string'
      && data.executionTarget.modelId.trim()
    ) {
      executionTarget = {
        kind: 'text-model',
        modelId: data.executionTarget.modelId.trim(),
      };
    }
  }
  const history = Array.isArray(data.history)
    ? data.history
      .filter((item): item is CanvasAgentHistoryEntry =>
        !!item && typeof item === 'object'
        && typeof item.id === 'string'
        && typeof item.timestamp === 'number'
        && typeof item.summary === 'string',
      )
      .slice(-CANVAS_AGENT_MAX_HISTORY_ENTRIES)
    : [];
  const rawStatus = data.runStatus;
  const workspaceRelativeFiles = Array.isArray(data.workspaceRelativeFiles)
    ? data.workspaceRelativeFiles
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim().replace(/\\/g, '/'))
      .filter((item) => item.length > 0 && item.length <= 240 && !item.startsWith('/') && !item.includes('..') && !/^[a-zA-Z]:/.test(item))
      .slice(0, 6)
    : undefined;
  // 持久化恢复时，运行中状态由调用方按需重置；此处只做类型白名单校验。
  const runStatus: CanvasAgentRunStatus =
    rawStatus && ['idle', 'queued', 'thinking', 'streaming', 'handoff', 'approved', 'revising', 'error'].includes(rawStatus)
      ? rawStatus
      : 'idle';
  return {
    version: 1,
    roleKind,
    roleTitle: typeof data.roleTitle === 'string' && data.roleTitle.trim() ? data.roleTitle.trim().slice(0, 48) : preset.roleTitle,
    systemPrompt: typeof data.systemPrompt === 'string' ? data.systemPrompt : preset.systemPrompt,
    taskPrompt: typeof data.taskPrompt === 'string' ? data.taskPrompt : '',
    ...(executionTarget ? { executionTarget } : {}),
    ...(typeof data.effort === 'string' && data.effort.trim() ? { effort: data.effort.trim() } : {}),
    mode,
    isLead: Boolean(data.isLead),
    leadPolicy,
    ...(typeof data.managedByLeadId === 'string' && data.managedByLeadId.trim() ? { managedByLeadId: data.managedByLeadId.trim() } : {}),
    isReviewer: Boolean(data.isReviewer),
    maxReviewRounds: clampCanvasReviewRounds(data.maxReviewRounds),
    ...(workspaceRelativeFiles && workspaceRelativeFiles.length > 0 ? { workspaceRelativeFiles } : {}),
    ...(typeof data.workspaceUseWorktree === 'boolean' ? { workspaceUseWorktree: data.workspaceUseWorktree } : {}),
    runStatus,
    ...(data.lastVerdict === 'pass' || data.lastVerdict === 'revise' ? { lastVerdict: data.lastVerdict } : {}),
    ...(typeof data.lastHandoffNote === 'string' && data.lastHandoffNote.trim() ? { lastHandoffNote: data.lastHandoffNote.trim().slice(0, 120) } : {}),
    ...(typeof data.lastRound === 'number' && Number.isFinite(data.lastRound) ? { lastRound: Math.max(0, Math.round(data.lastRound)) } : {}),
    ...(typeof data.lastRunAt === 'number' && Number.isFinite(data.lastRunAt) ? { lastRunAt: data.lastRunAt } : {}),
    history,
  };
}

/**
 * 将执行器或模型标识映射为对应的吉祥物平台。
 * 支持全部 10 款外部 CLI 与主流内置模型家族，未命中时回落为 AI Canvas 原创圆球精灵。
 */
export function resolveCanvasAgentPlatform(target?: TeamExecutionTarget): CanvasAgentMascotPlatform {
  if (!target) return 'ai-canvas';
  if (target.kind === 'external-agent') return target.providerId;
  const id = target.modelId.toLowerCase();
  if (id.includes('claude') || id.includes('anthropic')) return 'claude-code';
  if (id.includes('gemini') || id.includes('google') || id.includes('antigravity')) return 'antigravity-acp';
  if (id.includes('openai') || id.includes('gpt-') || id.includes('/gpt') || id.includes('codex') || /\bo[134]\b/.test(id)) return 'codex-app-server';
  if (id.includes('kimi') || id.includes('moonshot')) return 'kimi-acp';
  if (id.includes('doubao') || id.includes('volcengine') || id.includes('ark') || id.includes('seed')) return 'doubao-acp';
  if (id.includes('deepseek')) return 'deepseek';
  if (id.includes('minimax')) return 'minimax';
  if (id.includes('qwen') || id.includes('dashscope')) return 'qwen';
  return 'ai-canvas';
}

export function getCanvasAgentPlatformDisplayName(platform: CanvasAgentMascotPlatform): string {
  const external = EXTERNAL_AGENT_METADATA.find((item) => item.id === platform);
  if (external) return external.shortName;
  switch (platform) {
    case 'deepseek': return 'DeepSeek';
    case 'minimax': return 'MiniMax';
    case 'qwen': return 'Qwen';
    default: return 'AI Canvas';
  }
}

export function parseReviewerVerdict(text: string): { verdict: CanvasAgentVerdict; summary: string } {
  const trimmed = text.trim();
  const firstLine = trimmed.split(/\r?\n/, 1)[0]?.trim() ?? '';
  if (/^VERDICT\s*:\s*REVISE\b/i.test(firstLine) || /^(?:判定|结论|审稿结论)\s*[：:]\s*(?:打回|修改|不通过|需要修改|REVISE)/i.test(firstLine)) {
    const rest = trimmed.slice(firstLine.length).trim();
    return { verdict: 'revise', summary: summarizeHandoffText(rest || '提出修改意见', '需修订') };
  }
  if (/^VERDICT\s*:\s*PASS\b/i.test(firstLine) || /^(?:判定|结论|审稿结论)\s*[：:]\s*(?:通过|合格|PASS)/i.test(firstLine)) {
    const rest = trimmed.slice(firstLine.length).trim();
    return { verdict: 'pass', summary: summarizeHandoffText(rest || '审稿通过', '审稿通过') };
  }
  // 兜底检查前 120 字符是否包含显式 VERDICT 标记
  const head = trimmed.slice(0, 120);
  if (/\bVERDICT\s*:\s*REVISE\b/i.test(head)) {
    return { verdict: 'revise', summary: summarizeHandoffText(trimmed, '需修订') };
  }
  return { verdict: 'pass', summary: summarizeHandoffText(trimmed, '审稿通过') };
}

export function summarizeHandoffText(text: string, fallback = '已完成交付'): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.replace(/^[#>*\-\d.\s`]+/, '').trim())
    .filter((line) => line.length > 0 && !/^VERDICT\s*:/i.test(line));
  const candidate = lines[0] ?? '';
  if (!candidate) return fallback;
  return candidate.length > 26 ? `${candidate.slice(0, 25)}…` : candidate;
}
