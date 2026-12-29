import type { ExternalAgentProviderId, GenericExternalAgentProviderId } from './externalAgent';

/** 多模型团队的可持久化合同。正文只存在于不可变项目产物文件中。 */
export type TeamTemplateId = 'outline' | 'script' | 'review' | 'general';
export type TeamRoleId = 'architect' | 'writer' | 'continuity' | 'dialogue' | 'director' | 'storyboard' | 'editor';
export type TeamStageRoleId = TeamRoleId | 'reader';
export type TeamReaderType = 'causality' | 'motivation' | 'continuity' | 'pacing' | 'audience';
export type TeamReaderScope = 'outline' | 'key-scenes';

export interface TeamReaderConfig {
  id: string;
  type: TeamReaderType;
  scope: TeamReaderScope;
  modelId: string;
}

export type TeamExecutionTarget =
  | { kind: 'text-model'; modelId: string }
  | { kind: 'external-agent'; providerId: ExternalAgentProviderId; modelId: string };

export interface TeamGraphNode {
  id: string;
  roleId: TeamRoleId;
  title: string;
  kind: 'outline' | 'draft' | 'review' | 'decision' | 'revision';
  dependsOn: string[];
  /** 明确指定所审/所写正文，必须是依赖祖先，不读取其他分支的全部材料。 */
  sourceTaskId?: string;
  /** 覆盖该角色的文本模型；外部执行器沿角色显式绑定。 */
  modelId?: string;
}

export interface TeamGraphDefinition {
  version: 1;
  nodes: TeamGraphNode[];
  finalTaskId: string;
}

/** 只保留模型、推理强度和不可逆的执行器身份摘要。旧会话缺少档位时使用模型默认值。 */
export interface CodexChatSelection {
  kind: 'codex';
  modelId: string;
  effort?: string;
  executionFingerprint: string;
}

/** Antigravity ACP 直聊绑定；仅保留模型、思考等级和执行器身份摘要。 */
export interface AntigravityChatSelection {
  kind: 'antigravity';
  modelId: string;
  effort?: string;
  executionFingerprint: string;
}

/** 通用外部 CLI 直聊绑定；仅保留执行器 ID、模型、思考等级和执行器身份摘要。 */
export interface ExternalAgentChatSelection {
  kind: 'external-agent';
  providerId: GenericExternalAgentProviderId;
  modelId: string;
  effort?: string;
  executionFingerprint: string;
}

export type AssistantExecutionSelection =
  | { kind: 'single' }
  | CodexChatSelection
  | AntigravityChatSelection
  | ExternalAgentChatSelection
  | { kind: 'team'; templateId: TeamTemplateId };

export interface AgentTeamProfile {
  version: 1;
  name: string;
  roles: Record<TeamRoleId, string>;
  roleExecutors?: Partial<Record<TeamRoleId, TeamExecutionTarget>>;
  readers?: TeamReaderConfig[];
  graph?: TeamGraphDefinition;
  maxCalls: number;
  /** 含未知 usage 时的保守预算估算，不代表官方账单上限。 */
  maxTotalTokens: number;
  maxOutputChars: number;
}

export interface TeamEpisodeTarget {
  kind: 'episode';
  seriesId: string;
  episodeId: string;
  field: 'outline' | 'script';
  expectedHash: string;
  /** 非目标正文与创作设定的快照摘要，避免基于旧上游结构应用。 */
  sourceHash?: string;
  label: string;
}

export interface TeamInvocationContext {
  source: 'assistant' | 'script-workbench';
  target?: TeamEpisodeTarget;
}

export type TeamArtifactKind = 'input' | 'outline' | 'draft' | 'review' | 'decision' | 'revision' | 'original' | 'reader-verdict';

export interface TeamArtifactReference {
  id: string;
  kind: TeamArtifactKind;
  label: string;
  relativePath: string;
  sha256: string;
  bytes: number;
  createdAt: number;
  stageId?: string;
  roleId?: TeamStageRoleId;
  parentArtifactIds: string[];
}

export interface ReviewFinding {
  id: string;
  severity: 'critical' | 'major' | 'minor';
  location: string;
  evidence: string;
  constraint: string;
  suggestion: string;
}

export interface TeamReviewReport {
  version: 1;
  artifactId: string;
  artifactHash: string;
  findings: ReviewFinding[];
}

export interface ReviewDecision {
  findingId: string;
  action: 'accept' | 'reject' | 'clarify';
  reason: string;
}

export interface TeamDecisionReport {
  version: 1;
  decisions: ReviewDecision[];
  summary: string;
}

export interface TeamStageRun {
  id: string;
  roleId: TeamStageRoleId;
  title: string;
  status: 'pending' | 'running' | 'completed' | 'failed';
  modelId: string;
  executionTarget?: TeamExecutionTarget;
  modelFingerprint?: string;
  taskRevision?: number;
  attemptId?: string;
  attempts: number;
  artifactId?: string;
  reader?: TeamReaderConfig;
  readerVerdict?: boolean;
  errorMessage?: string;
  inputTokens?: number;
  outputTokens?: number;
  usageKnown: boolean;
  startedAt?: number;
  completedAt?: number;
}

export interface TeamApplicationReceipt {
  status: 'pending' | 'applied' | 'restore-pending' | 'restored';
  artifactId: string;
  originalArtifactId: string;
  targetHashBefore: string;
  targetHashAfter: string;
  appliedAt: number;
  restoredAt?: number;
}

export interface AgentTeamRun {
  version: 1 | 2;
  /** 同任务追加要求时递增，使旧执行段的迟到结果失效。 */
  revision: number;
  graph?: TeamGraphDefinition;
  boardRevision?: number;
  id: string;
  templateId: TeamTemplateId;
  source: TeamInvocationContext['source'];
  target?: TeamEpisodeTarget;
  profile: AgentTeamProfile;
  inputArtifact: TeamArtifactReference;
  /** 非敏感模型执行身份的摘要；不包含实际地址、配置或凭据。 */
  modelFingerprints: Record<TeamRoleId, string>;
  stages: TeamStageRun[];
  artifacts: TeamArtifactReference[];
  callsUsed: number;
  budgetTokensUsed: number;
  inputTokens?: number;
  outputTokens?: number;
  usageKnown: boolean;
  resultArtifactId?: string;
  usageReportedCalls: number;
  unknownUsageCalls: number;
  application?: TeamApplicationReceipt;
  createdAt: number;
}
