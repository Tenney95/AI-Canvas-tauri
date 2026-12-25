/**
 * MCP bridge、工具描述和调用结果的跨前后端协议类型。
 */
import type { AgentToolSchema } from '../services/chat/agentToolSchemas';
import type { AgentToolEffect } from '../services/chat/toolRegistry';
import type { ProjectExpectedContext } from './project';

export type McpTransport = 'stdio' | 'streamable-http';
export type McpToolExposure = 'compact' | 'full';

export interface McpToolSearchInput {
  query?: string;
  category?: string;
  limit?: number;
  offset?: number;
  detail?: 'summary' | 'schema';
}

export interface McpToolDescribeInput {
  names: string[];
}

export interface McpToolCallEnvelope {
  schemaVersion?: 2;
  name: string;
  arguments: Record<string, unknown>;
  expectedProjectId?: string;
  expectedRevision?: number;
  operationKey?: string;
  expectedContext?: ProjectExpectedContext;
}

export interface McpToolCatalogEntry {
  name: string;
  title: string;
  description: string;
  descriptionTruncated?: boolean;
  category: string;
  effect: AgentToolEffect;
  /** 只描述调用条件，不授予权限，也不自动读取或代填上下文。 */
  context: {
    accepts: ProjectExpectedContext['kind'][];
    requiredForV2: boolean;
    readFirst?: 'project_list' | 'app_get_state' | 'episode_read' | 'canvas_query';
    requiresEpisodeContentRevision?: boolean;
    supportsOperationKey: boolean;
  };
  inputSchema?: AgentToolSchema;
}

export interface McpToolCatalogResult {
  tools: McpToolCatalogEntry[];
  total: number;
  /** 仅搜索结果页返回；无参数类别导航与 describe 不分页。 */
  returned?: number;
  hasMore?: boolean;
  nextOffset?: number;
  categories?: Array<{ id: string; title: string; count: number }>;
  hint?: string;
}

export interface McpBridgeSessionInfo {
  sessionId: string;
  port: number;
  transport: McpTransport;
  bindAddress: '127.0.0.1' | '0.0.0.0';
  endpointPath?: '/mcp';
  adapterPath?: string;
}

export interface McpBridgeRequestEvent {
  sessionId: string;
  /** 空值仅供原生 requests/cancel 单向生命周期通知；外部请求入口始终拒绝空 ID。 */
  requestId: string;
  method: 'tools/list' | 'tools/call' | 'requests/cancel';
  params: Record<string, unknown>;
}

export interface McpBridgeResponseInput {
  sessionId: string;
  requestId: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

export interface McpToolDescriptor {
  name: string;
  title?: string;
  description: string;
  inputSchema: AgentToolSchema;
  annotations?: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
}

export type McpContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: 'image/jpeg' | 'image/png' | 'image/webp' };

export interface McpToolCallResult {
  isError: boolean;
  summary: string;
  content: McpContent[];
}
