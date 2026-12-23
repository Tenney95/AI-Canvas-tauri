/** 项目归档与更新的共享契约及可移植脱敏器；不打开数据库，不依赖旧项目表。 */
import type { CanvasProject } from '../../types';
import type { ProjectExchangeEntityKind, ProjectExchangeValue } from '../../types/projectExchange';
import type { ChatConversationRecord, ChatMessageRecord, ProjectMemoryRecord } from '../indexedDbService';
import type { ProjectSaveData } from '../storageService';
import { normalizeProjectSeriesInfo } from '../indexedDb/projectSummary';
import { normalizeConversationWorkbenchTarget } from '../chat/workbenchConversationScope';
import { safeExchangePath } from './projectExchangeDomain';

export const PROJECT_ARCHIVE_EXTENSION = 'aicanvas';

export interface ProjectArchiveManifest {
  formatVersion: number;
  appVersion?: string;
  exportedAt: number;
  projectId: string;
  projectName: string;
  episodeCount?: number;
}

export interface ProjectArchiveChatPayload {
  conversations: ChatConversationRecord[];
  messages: ChatMessageRecord[];
  memories: ProjectMemoryRecord[];
}

export interface ProjectExportResult {
  filePath: string;
  assetCount: number;
  archiveBytes: number;
  episodeCount: number;
  operationId?: string;
}

export interface ProjectImportResult {
  projectId: string;
  projectName: string;
  createdAt: number;
  updatedAt: number;
  dataFolder: string;
  settings?: ProjectSaveData['settings'];
  snapshot?: string;
  series?: ProjectSaveData['series'];
  /** 已恢复的分集摘要，不把完整画布放进 Store 项目列表。 */
  episodes: CanvasProject[];
  warnings: string[];
  assetCount: number;
  /** 项目记录里引用、但归档内没有对应文件的素材数量。 */
  missingAssetCount: number;
  conversationCount: number;
  memoryCount: number;
}

export type ProjectMergeSide = 'local' | 'incoming';

export interface ProjectMergeChange {
  id: string;
  entityKey: string;
  kind: ProjectExchangeEntityKind;
  scopeId: string;
  label: string;
  field: string;
  base?: ProjectExchangeValue;
  local?: ProjectExchangeValue;
  incoming?: ProjectExchangeValue;
  conflict: boolean;
  automatic?: ProjectMergeSide;
  merged?: ProjectExchangeValue;
}

export interface ProjectMergePlan {
  changes: ProjectMergeChange[];
  alreadyApplied: boolean;
}

const privateFields = new Set([
  'filepath', 'imagefilepath', 'directorcapturefilepaths', 'taskid', 'agenttaskid',
  'apikey', 'apikeyref', 'accesskeyid', 'secretaccesskey', 'sessiontoken', 'token', 'accesstoken', 'refreshtoken',
  'password', 'authorization', 'abortcontroller', 'volcenginebinding', 'polltaskid', 'requestid',
  'videotaskstate', 'mediataskstate', 'mediataskstage', 'runninghubstage', 'workflowapistage', 'generationstartedat',
]);

/** 归档导出前的可移植清洗；剔除运行期任务、鉴权字段与不可移植的本机绝对路径。 */
export function sanitizeArchiveProjectRecord<T>(record: T): T {
  let normalizedRecord = record;
  if (normalizedRecord && typeof normalizedRecord === 'object' && !Array.isArray(normalizedRecord)) {
    const obj = normalizedRecord as Record<string, unknown>;
    if (obj.series !== undefined) {
      normalizedRecord = { ...obj, series: normalizeProjectSeriesInfo(obj.series) } as T;
    }
    const nextObj = normalizedRecord as Record<string, unknown>;
    if (nextObj.parentId && (nextObj.series as { storyGraph?: unknown } | undefined)?.storyGraph) {
      throw new Error('分集归档不能持有所属剧集的故事图');
    }
  }
  let count = 0;
  const isVolcengineAssetReferenceUrl = (owner: Record<string, unknown> | undefined, field: string, value: string): boolean => (
    field === 'url'
    && owner?.kind === 'volcengine-asset'
    && owner?.provider === 'volcengine'
    && /^asset:\/\/(?!localhost(?:[/:]|$))[^/?#\s]+$/i.test(value)
  );
  const visit = (value: unknown, key = '', depth = 0, owner?: Record<string, unknown>): unknown => {
    if (++count > 1_000_000 || depth > 32) throw new Error('项目记录嵌套或数量超过上限');
    if (typeof value === 'string') {
      if (['relativePath', 'imageRelativePath', 'mattingMaskRelativePath', 'annotationRelativePath', 'directorCaptureRelativePaths'].includes(key)) {
        if (value) safeExchangePath(value);
      } else if (/(?:paths?|directory|folder)$/i.test(key) && /^(?:[a-z]:[\\/]|\\\\|\/)/i.test(value)) {
        throw new Error('项目包包含不安全的本机路径');
      }
      if (['url', 'imageUrl', 'videoUrl', 'audioUrl', 'output', 'thumbnailUrl', 'sourceUrl', 'directorCaptureUrls', 'mattingMask', 'annotation'].includes(key)
        && !isVolcengineAssetReferenceUrl(owner, key, value)
        && /^(?:file:|asset:|blob:|https?:\/\/(?:asset\.localhost|tauri\.localhost)|[a-z]:[\\/]|\\\\)/i.test(value)) return undefined;
      if (key === 'status' && ['loading', 'generating', 'running', 'pending', 'polling'].includes(value)) return 'idle';
      return value;
    }
    if (Array.isArray(value)) return value.map((item) => visit(item, key, depth + 1, owner)).filter((item) => item !== undefined);
    if (!value || typeof value !== 'object') return value;
    const obj = value as Record<string, unknown>;
    return Object.fromEntries(Object.entries(obj).flatMap(([field, item]) => {
      const normalized = field.replace(/[_-]/g, '').toLowerCase();
      if (['proto', 'prototype', 'constructor'].includes(normalized)) throw new Error('项目记录包含无效对象字段');
      if (privateFields.has(normalized)) return [];
      const next = visit(item, field, depth + 1, obj);
      return next === undefined ? [] : [[field, next]];
    }));
  };
  return visit(normalizedRecord) as T;
}

/** 历史只携带可阅读文本和来源关联，工具参数、文件授权、模型配置不进入归档。 */
export function portableArchiveChat(payload: ProjectArchiveChatPayload): ProjectArchiveChatPayload {
  const text = (value: unknown, fallback = '') => typeof value === 'string' ? value : fallback;
  const timestamp = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : 0;
  const identity = (value: unknown): string => {
    if (typeof value !== 'string' || !value || value.length > 256) throw new Error('项目包历史记录身份无效');
    return value;
  };
  const origin = (value: { archiveOriginId?: string }) => value.archiveOriginId && /^[a-f0-9]{64}$/.test(value.archiveOriginId)
    ? { archiveOriginId: value.archiveOriginId } : {};
  const seen = (rows: Array<{ id: string }>) => {
    if (rows.length > 100_000 || new Set(rows.map((row) => identity(row?.id))).size !== rows.length) throw new Error('项目包历史记录重复或超限');
  };
  seen(payload.conversations); seen(payload.messages); seen(payload.memories);
  const counts = new Map<string, number>();
  for (const message of payload.messages) counts.set(message.conversationId, (counts.get(message.conversationId) ?? 0) + 1);
  return {
    conversations: payload.conversations.map((row) => ({
      id: row.id, ...origin(row), projectId: text(row.projectId),
      workbenchTarget: normalizeConversationWorkbenchTarget(row.workbenchTarget, text(row.projectId)),
      title: text(row.title), titleSource: row.titleSource === 'user' ? 'user' : 'auto', pinned: false,
      archived: row.archived === true, agentMode: 'plan', messageCount: counts.get(row.id) ?? 0,
      createdAt: timestamp(row.createdAt), updatedAt: timestamp(row.updatedAt),
    })),
    messages: payload.messages.map((row) => ({
      id: row.id, ...origin(row), projectId: text(row.projectId),
      conversationId: identity(row.conversationId), sequence: Number.isSafeInteger(row.sequence) && row.sequence >= 0 ? row.sequence : 0,
      role: row.role === 'user' ? 'user' : 'assistant', content: text(row.content), status: 'done',
      createdAt: timestamp(row.createdAt), updatedAt: timestamp(row.updatedAt),
    })),
    memories: payload.memories.map((row) => ({
      id: row.id, ...origin(row), projectId: text(row.projectId),
      kind: ['fact', 'decision', 'preference', 'constraint'].includes(row.kind) ? row.kind : 'fact', content: text(row.content),
      enabled: row.enabled === true, source: {
        conversationId: text(row.source?.conversationId),
        messageId: typeof row.source?.messageId === 'string' ? row.source.messageId : undefined,
        unavailable: row.source?.unavailable === true,
      },
      createdAt: timestamp(row.createdAt), updatedAt: timestamp(row.updatedAt),
    })),
  };
}
