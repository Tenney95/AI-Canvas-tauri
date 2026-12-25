/** 外部执行器公开合同；不包含安装路径、凭据、进程或原始协议日志。 */
export const CODEX_EXTERNAL_PROVIDER_ID = 'codex-app-server' as const;
export const CODEX_EXTERNAL_SECRET_KEY = 'external-agent/codex';
export const ANTIGRAVITY_EXTERNAL_PROVIDER_ID = 'antigravity-acp' as const;
export const ANTIGRAVITY_EXTERNAL_SECRET_KEY = 'external-agent/antigravity';

export type ExternalAgentProviderId =
  | typeof CODEX_EXTERNAL_PROVIDER_ID
  | typeof ANTIGRAVITY_EXTERNAL_PROVIDER_ID;

export type ExternalAgentAuthMode = 'apiKey' | 'chatgpt' | 'google';

export interface ExternalAgentCapabilities {
  oneShot: true;
  cancel: true;
  progress: true;
  text: true;
  structuredResult: true;
  resume: false;
  fork: false;
  inheritsParentContext: false;
  hostTools: false;
}

export interface ExternalAgentModel {
  id: string;
  name: string;
  reasoningEfforts?: string[];
  defaultReasoningEffort?: string;
  isDefault?: boolean;
}

/** 与原生模型目录使用同一格式，不固定具体档位名称。 */
export function isCodexEffort(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(value);
}

/** Antigravity ACP 的 thought_level 选项值可包含大小写字母（如 Low / High / Extra / xhigh）。 */
export function isAntigravityEffort(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/.test(value);
}

export function isExternalAgentEffort(providerId: ExternalAgentProviderId, value: unknown): value is string {
  return providerId === ANTIGRAVITY_EXTERNAL_PROVIDER_ID ? isAntigravityEffort(value) : isCodexEffort(value);
}

export function supportsCodexModel(models: readonly ExternalAgentModel[], modelId: string, effort?: string): boolean {
  const model = models.find(({ id }) => id === modelId);
  return !!model && (effort === undefined || (isCodexEffort(effort) && model.reasoningEfforts?.includes(effort) === true));
}

export function supportsExternalAgentModel(
  providerId: ExternalAgentProviderId,
  models: readonly ExternalAgentModel[],
  modelId: string,
  effort?: string,
): boolean {
  const model = models.find(({ id }) => id === modelId);
  return !!model && (effort === undefined || (isExternalAgentEffort(providerId, effort) && model.reasoningEfforts?.includes(effort) === true));
}

export interface ExternalAgentStatus {
  providerId: ExternalAgentProviderId;
  authMode?: ExternalAgentAuthMode;
  accountLabel?: string | null;
  chatgptConnected?: boolean;
  accountConnected?: boolean;
  apiKeyConfigured?: boolean;
  revocationUnconfirmed?: boolean;
  registered: boolean;
  enabled: boolean;
  configured: boolean;
  compatible: boolean;
  available: boolean;
  version: string | null;
  executionFingerprint: string | null;
  activeRuns: number;
  capabilities: ExternalAgentCapabilities;
  models: ExternalAgentModel[];
  modelCatalogError?: string;
  errorCode?: string;
}

export interface ExternalAgentDescriptor {
  id: ExternalAgentProviderId;
  authMode?: ExternalAgentAuthMode;
  name: string;
  available: boolean;
  executionFingerprint: string | null;
  capabilities: ExternalAgentCapabilities;
  models: ExternalAgentModel[];
  modelCatalogError?: string;
  errorCode?: string;
}

export interface ExternalAgentProgress {
  invocationId: string;
  delta?: string;
  phase: 'preparing' | 'initializing' | 'checking' | 'running' | 'completed' | 'cancelled' | 'failed';
  elapsedMs: number;
  outputChars: number;
}

export interface ExternalAgentResult {
  text: string;
  inputTokens?: number;
  outputTokens?: number;
  usageKnown: boolean;
}

export interface ExternalAgentRequest {
  providerId: ExternalAgentProviderId;
  /** 直聊限定。清空本地消息后以新的首条消息隔离上下文，原生线程 ID 不经过前端。 */
  directChat?: boolean;
  chatSessionId?: string;
  invocationId: string;
  projectId: string;
  conversationId: string;
  taskId: string;
  stageId: string;
  runRevision: number;
  modelId: string;
  effort?: string;
  expectedFingerprint: string;
  systemPrompt: string;
  userPrompt: string;
  maxOutputChars: number;
  /** 当前阶段有结构化结果合同时才提供；原生限制 schema 体积。 */
  outputSchema?: Record<string, unknown>;
}

export interface ExternalAgentExecutionInput extends ExternalAgentRequest {
  signal: AbortSignal;
  onProgress?: (event: ExternalAgentProgress) => void;
}

export interface ExternalAgentCollection {
  invocationId: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown';
  /** 仅有原生登记记录时提供；true 只表示可能已发送，不证明远端受理。缺失不能当 false。 */
  turnSubmitted?: boolean;
  result?: ExternalAgentResult;
  errorCode?: string;
}
