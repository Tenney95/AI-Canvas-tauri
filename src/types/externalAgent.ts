/** 外部执行器公开合同；不包含安装路径、凭据、进程或原始协议日志。 */
export const CODEX_EXTERNAL_PROVIDER_ID = 'codex-app-server' as const;
export const CODEX_EXTERNAL_SECRET_KEY = 'external-agent/codex';
export const ANTIGRAVITY_EXTERNAL_PROVIDER_ID = 'antigravity-acp' as const;
export const ANTIGRAVITY_EXTERNAL_SECRET_KEY = 'external-agent/antigravity';
export const CLAUDE_CODE_EXTERNAL_PROVIDER_ID = 'claude-code' as const;
export const OPENCODE_EXTERNAL_PROVIDER_ID = 'opencode-acp' as const;
export const CURSOR_EXTERNAL_PROVIDER_ID = 'cursor-acp' as const;
export const COPILOT_EXTERNAL_PROVIDER_ID = 'copilot-acp' as const;
export const KIMI_EXTERNAL_PROVIDER_ID = 'kimi-acp' as const;
export const CLINE_EXTERNAL_PROVIDER_ID = 'cline-acp' as const;
export const WORKBUDDY_EXTERNAL_PROVIDER_ID = 'workbuddy-acp' as const;
export const DOUBAO_EXTERNAL_PROVIDER_ID = 'doubao-acp' as const;

export type GenericExternalAgentProviderId =
  | typeof CLAUDE_CODE_EXTERNAL_PROVIDER_ID
  | typeof OPENCODE_EXTERNAL_PROVIDER_ID
  | typeof CURSOR_EXTERNAL_PROVIDER_ID
  | typeof COPILOT_EXTERNAL_PROVIDER_ID
  | typeof KIMI_EXTERNAL_PROVIDER_ID
  | typeof CLINE_EXTERNAL_PROVIDER_ID
  | typeof WORKBUDDY_EXTERNAL_PROVIDER_ID
  | typeof DOUBAO_EXTERNAL_PROVIDER_ID;

export type ExternalAgentProviderId =
  | typeof CODEX_EXTERNAL_PROVIDER_ID
  | typeof ANTIGRAVITY_EXTERNAL_PROVIDER_ID
  | GenericExternalAgentProviderId;

export type ExternalAgentAuthMode = 'apiKey' | 'chatgpt' | 'google' | 'cli';

export type ExternalAgentProtocol = 'app-server' | 'acp' | 'stream-json';

export interface ExternalAgentMetadata {
  id: ExternalAgentProviderId;
  name: string;
  shortName: string;
  badgeText: string;
  protocol: ExternalAgentProtocol;
  protocolLabel: string;
  command: string;
  authKind: 'oauth-or-key' | 'cli';
  installCommand?: string;
  loginCommand?: string;
  altLoginCommand?: string;
  loginHint?: string;
  docsUrl: string;
  usageUrl?: string;
}

export const EXTERNAL_AGENT_METADATA: readonly ExternalAgentMetadata[] = Object.freeze([
  {
    id: CODEX_EXTERNAL_PROVIDER_ID,
    name: 'Codex App Server',
    shortName: 'Codex',
    badgeText: 'CX',
    protocol: 'app-server',
    protocolLabel: 'App Server',
    command: 'codex',
    authKind: 'oauth-or-key',
    installCommand: 'npm i -g @openai/codex',
    loginCommand: 'codex login',
    docsUrl: 'https://github.com/openai/codex',
    usageUrl: 'https://chatgpt.com/settings/usage',
  },
  {
    id: ANTIGRAVITY_EXTERNAL_PROVIDER_ID,
    name: 'Antigravity ACP',
    shortName: 'Antigravity',
    badgeText: 'AG',
    protocol: 'acp',
    protocolLabel: 'ACP',
    command: 'agy',
    authKind: 'oauth-or-key',
    docsUrl: 'https://antigravity.google/docs/getting-started',
    usageUrl: 'https://antigravity.google/docs/plans',
  },
  {
    id: CLAUDE_CODE_EXTERNAL_PROVIDER_ID,
    name: 'Claude Code',
    shortName: 'Claude Code',
    badgeText: 'CC',
    protocol: 'stream-json',
    protocolLabel: 'Stream JSON',
    command: 'claude',
    authKind: 'cli',
    installCommand: 'npm i -g @anthropic-ai/claude-code',
    loginCommand: 'claude auth login',
    docsUrl: 'https://docs.anthropic.com/en/docs/claude-code/overview',
  },
  {
    id: OPENCODE_EXTERNAL_PROVIDER_ID,
    name: 'OpenCode',
    shortName: 'OpenCode',
    badgeText: 'OC',
    protocol: 'acp',
    protocolLabel: 'ACP',
    command: 'opencode',
    authKind: 'cli',
    installCommand: 'npm i -g opencode-ai',
    loginCommand: 'opencode auth login',
    docsUrl: 'https://opencode.ai/docs',
  },
  {
    id: CURSOR_EXTERNAL_PROVIDER_ID,
    name: 'Cursor CLI',
    shortName: 'Cursor CLI',
    badgeText: 'CR',
    protocol: 'acp',
    protocolLabel: 'ACP',
    command: 'cursor-agent',
    authKind: 'cli',
    installCommand: 'curl https://cursor.com/install -fsS | bash',
    loginCommand: 'cursor-agent login',
    docsUrl: 'https://docs.cursor.com/cli',
  },
  {
    id: COPILOT_EXTERNAL_PROVIDER_ID,
    name: 'GitHub Copilot CLI',
    shortName: 'Copilot CLI',
    badgeText: 'CP',
    protocol: 'acp',
    protocolLabel: 'ACP',
    command: 'copilot',
    authKind: 'cli',
    installCommand: 'npm i -g @github/copilot',
    loginCommand: 'copilot login',
    docsUrl: 'https://docs.github.com/copilot/concepts/agents/about-copilot-cli',
  },
  {
    id: KIMI_EXTERNAL_PROVIDER_ID,
    name: 'Kimi Code CLI',
    shortName: 'Kimi CLI',
    badgeText: 'KM',
    protocol: 'acp',
    protocolLabel: 'ACP',
    command: 'kimi',
    authKind: 'cli',
    installCommand: 'npm i -g @moonshot-ai/kimi-code',
    loginCommand: 'kimi login',
    docsUrl: 'https://www.kimi.com/coding',
  },
  {
    id: CLINE_EXTERNAL_PROVIDER_ID,
    name: 'Cline',
    shortName: 'Cline',
    badgeText: 'CL',
    protocol: 'acp',
    protocolLabel: 'ACP',
    command: 'cline',
    authKind: 'cli',
    installCommand: 'npm i -g cline',
    loginCommand: 'cline auth',
    docsUrl: 'https://docs.cline.bot',
  },
  {
    id: WORKBUDDY_EXTERNAL_PROVIDER_ID,
    name: 'WorkBuddy / CodeBuddy',
    shortName: 'WorkBuddy',
    badgeText: 'WB',
    protocol: 'acp',
    protocolLabel: 'ACP',
    command: 'codebuddy',
    authKind: 'cli',
    installCommand: 'npm i -g @tencent-ai/codebuddy-code',
    loginCommand: 'codebuddy',
    docsUrl: 'https://cnb.cool/codebuddy/codebuddy-code',
  },
  {
    id: DOUBAO_EXTERNAL_PROVIDER_ID,
    name: '豆包 CLI',
    shortName: '豆包',
    badgeText: 'DB',
    protocol: 'acp',
    protocolLabel: 'ACP',
    command: 'doubao',
    authKind: 'cli',
    installCommand: 'npm i -g @bytedance/doubao-cli',
    loginCommand: 'doubao login',
    altLoginCommand: 'doubao login --qr=png',
    loginHint: 'Windows 10 自带终端（旧版 PowerShell / CMD）会错位渲染字符二维码导致无法扫码，请改用 Windows Terminal 或 VS Code 终端运行，或使用图片二维码命令。',
    docsUrl: 'https://www.doubao.com',
  },
]);

export const EXTERNAL_AGENT_PROVIDER_IDS: readonly ExternalAgentProviderId[] = Object.freeze(
  EXTERNAL_AGENT_METADATA.map((item) => item.id),
);

export const GENERIC_EXTERNAL_AGENT_PROVIDER_IDS: readonly GenericExternalAgentProviderId[] = Object.freeze(
  EXTERNAL_AGENT_METADATA
    .filter((item): item is ExternalAgentMetadata & { id: GenericExternalAgentProviderId } => item.authKind === 'cli')
    .map((item) => item.id),
);

const METADATA_BY_ID = new Map<ExternalAgentProviderId, ExternalAgentMetadata>(
  EXTERNAL_AGENT_METADATA.map((item) => [item.id, item]),
);

export function isExternalAgentProviderId(value: unknown): value is ExternalAgentProviderId {
  return typeof value === 'string' && METADATA_BY_ID.has(value as ExternalAgentProviderId);
}

export function isGenericExternalAgentProviderId(value: unknown): value is GenericExternalAgentProviderId {
  return typeof value === 'string'
    && (GENERIC_EXTERNAL_AGENT_PROVIDER_IDS as readonly string[]).includes(value);
}

export function getExternalAgentMetadata(providerId: ExternalAgentProviderId): ExternalAgentMetadata {
  return METADATA_BY_ID.get(providerId) ?? EXTERNAL_AGENT_METADATA[0];
}

export function isValidExternalAgentModelId(value: unknown): value is string {
  return typeof value === 'string'
    && /^[a-zA-Z0-9_.:/ ()+-]{1,128}$/.test(value)
    && !value.includes('..')
    && value.trim().length > 0;
}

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

/** Antigravity ACP 及其他 ACP / CLI 的思考档位可包含大小写字母（如 Low / High / Extra / xhigh）。 */
export function isAntigravityEffort(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/.test(value);
}

export function isExternalAgentEffort(providerId: ExternalAgentProviderId, value: unknown): value is string {
  return providerId === CODEX_EXTERNAL_PROVIDER_ID ? isCodexEffort(value) : isAntigravityEffort(value);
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
  /** 仅驻留内存的画布本地工作区授权 ID（绝不持久化，仅用于经原生确认的隔离 worktree 写入）。 */
  workspaceGrantId?: string;
  /** 与 workspaceGrantId 配套的托管隔离 Git worktree ID。 */
  workspaceWorktreeId?: string;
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
