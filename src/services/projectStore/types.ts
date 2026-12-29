/**
 * projectStore/types — Rust 原生目录工程库（`project.aicproj` + `.aicanvas/project.db`）的共享类型与结构化错误定义。
 */
import type { ChatConversationRecord, ChatMessageRecord } from '../indexedDb/chatConversationRepository';

export type ProjectStoreErrorCode =
  | 'directoryUnavailable'
  | 'diskFull'
  | 'readOnly'
  | 'busyLocked'
  | 'versionConflict'
  | 'corrupt'
  | 'permissionDenied'
  | 'invalidPath'
  | 'invalidInput'
  | 'notFound'
  | 'cloneConflict'
  | 'alreadyExists'
  | 'ioError'
  | 'internal';

export interface ProjectStoreErrorPayload {
  code: ProjectStoreErrorCode;
  message: string;
  recoverable: boolean;
  backupTimestamp?: number;
}

export class ProjectStoreClientError extends Error {
  readonly code: ProjectStoreErrorCode;
  readonly recoverable: boolean;
  readonly backupTimestamp?: number;

  constructor(payload: ProjectStoreErrorPayload, options?: { cause?: unknown }) {
    super(payload.message, options);
    this.name = 'ProjectStoreClientError';
    this.code = payload.code;
    this.recoverable = payload.recoverable;
    this.backupTimestamp = payload.backupTimestamp;
  }
}

const VALID_ERROR_CODES = new Set<string>([
  'directoryUnavailable',
  'diskFull',
  'readOnly',
  'busyLocked',
  'versionConflict',
  'corrupt',
  'permissionDenied',
  'invalidPath',
  'invalidInput',
  'notFound',
  'cloneConflict',
  'alreadyExists',
  'ioError',
  'internal',
]);

export function isProjectStoreError(error: unknown): error is ProjectStoreClientError {
  return error instanceof ProjectStoreClientError;
}

/** 将 Tauri invoke 抛出的结构化对象或 JSON 字符串统一包装为 ProjectStoreClientError。 */
export function parseProjectStoreError(error: unknown): ProjectStoreClientError | null {
  if (error instanceof ProjectStoreClientError) return error;
  let raw: unknown = error instanceof Error ? error.message : error;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        raw = JSON.parse(trimmed);
      } catch {
        return null;
      }
    }
  }
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.code === 'string'
    && VALID_ERROR_CODES.has(record.code)
    && typeof record.message === 'string'
  ) {
    return new ProjectStoreClientError(
      {
        code: record.code as ProjectStoreErrorCode,
        message: record.message,
        recoverable: Boolean(record.recoverable),
        backupTimestamp: typeof record.backupTimestamp === 'number' ? record.backupTimestamp : undefined,
      },
      { cause: error },
    );
  }
  return null;
}

export type ProjectOrigin = 'managed' | 'external';
export type ProjectStorageFormat = 'folder-v1' | 'legacy-native-v11';

export interface RegistryEntry {
  materializing?: boolean;
  projectId: string;
  rootPath: string;
  origin: ProjectOrigin;
  storageFormat: ProjectStorageFormat;
  name: string;
  kind: 'standalone' | 'series';
  updatedAt: number;
  lastOpenedAt: number;
}

export interface RegisteredProjectSummary extends RegistryEntry {
  hasCachedCover: boolean;
}

export type ProjectRootOnlineStatus = 'online' | 'offline' | 'timeout' | 'mismatch' | 'corrupt';

export interface ProjectRootProbeStatus {
  projectId: string;
  status: ProjectRootOnlineStatus;
  name?: string;
  kind?: 'standalone' | 'series';
  updatedAt?: number;
}

export interface BackupEntry {
  fileName: string;
  createdAt: number;
  bytes: number;
}

export interface ProjectManifest {
  materializing?: boolean;
  format: 'ai-canvas-project';
  schemaVersion: number;
  projectId: string;
  name: string;
  kind: 'standalone' | 'series';
  db: string;
  cover?: string;
  updatedAt: number;
}

export interface PickedCandidate {
  candidateId: string;
  path: string;
  displayName: string;
  isFile: boolean;
  fileKind: 'directory' | 'project-manifest' | 'project-archive';
}

export interface CandidateInput {
  candidateId?: string;
  droppedPath?: string;
}

export type CandidateInspection =
  | {
      kind: 'valid-existing';
      projectId: string;
      name: string;
      projectKind: 'standalone' | 'series';
      rootPath: string;
      alreadyRegistered: boolean;
    }
  | {
      kind: 'clone-conflict';
      projectId: string;
      name: string;
      projectKind: 'standalone' | 'series';
      candidateRootPath: string;
      registeredRootPath: string;
      registeredRootExists: boolean;
    }
  | {
      kind: 'legacy-native-v11';
      projectId: string;
      rootPath: string;
    }
  | {
      kind: 'corrupt-project';
      projectId: string;
      name: string;
      rootPath: string;
      backups: BackupEntry[];
    }
  | {
      kind: 'plain-folder';
      rootPath: string;
      entryCount: number;
    };

export interface CreateProjectStoreInput {
  materializing?: boolean;
  name: string;
  kind?: 'standalone' | 'series';
  parentCandidate?: CandidateInput;
  projectId?: string;
  canvasId?: string;
}

export type RegisterOpenMode =
  | 'open'
  | 'open-registered'
  | 'clone-new-id'
  | 'relocate-existing'
  | 'init-plain-folder'
  | 'upgrade-legacy-native'
  | 'migrate-legacy-native';

export interface RegisterOpenInput {
  resumeMaterialization?: boolean;
  candidate?: CandidateInput;
  projectId?: string;
  mode: RegisterOpenMode;
  initName?: string;
  initKind?: 'standalone' | 'series';
  initStorageRootRef?: string;
}

export interface OpenedProjectResult {
  entry: RegistryEntry;
  manifest: ProjectManifest;
  initialCanvasId?: string;
}

export interface ProjectMetaSnapshot {
  projectId: string;
  schemaVersion: number;
  changeRevision: number;
  epoch: number;
  appVersion: string;
  migratedFromIdbAt?: number;
  lastBackupAt?: number;
}

export interface CommitReceipt {
  manifestSyncPending?: boolean;
  projectId: string;
  changeRevision: number;
  projectEpoch: number;
  canvasId?: string;
  canvasEpoch?: number;
  canvasRevision?: number;
}

export interface ExpectedCanvasCondition {
  canvasId: string;
  expectedEpoch: number;
  expectedRevision: number;
}

export interface ManifestSyncHint {
  finishMaterialization?: boolean;
  name: string;
  kind: 'standalone' | 'series';
  updatedAt: number;
}

export interface KeyedJsonRow {
  id: string;
  payloadJson: string;
}

export interface ChatMediaSnapshot {
  conversation: ChatConversationRecord | null;
  /** 按消息 ID 跨会话查找，保留原归属供调用方识别同 ID 冲突。 */
  messages: ChatMessageRecord[];
  maxSequence: number;
  messageCount: number;
  changeRevision: number;
}

export type ProjectReadQuery =
  | { op: 'meta' }
  | { op: 'projectOverview' }
  | { op: 'projectContent' }
  | { op: 'episodeContent'; episodeId: string }
  | { op: 'canvasMeta'; canvasId: string }
  | { op: 'canvasFull'; canvasId: string }
  | { op: 'mediaCanvasInputs'; canvasId: string; nodeId: string; nodeIds?: string[]; includeIncoming?: boolean }
  | { op: 'retiredIds' }
  | {
      op: 'exchangeQuery';
      recordKey?: string;
      /** 传空串取首批，后续传上批末项的 recordKey。省略时维持原有全量读取。 */
      pageAfter?: string;
      kind?: string;
      status?: string;
      canvasId?: string;
      nodeId?: string;
      conversationId?: string;
      messageId?: string;
      prefix?: string;
    }
  | {
      op: 'transferJournalQuery';
      operationId?: string;
      kind?: string;
      mode?: string;
      phase?: string;
    }
  | { op: 'chatConversations'; scopeId?: string; includeDeleted?: boolean }
  | { op: 'chatMediaSnapshot'; conversationId: string; messageIds: string[] }
  | { op: 'chatMessages'; conversationId: string; afterSequence?: number; limit?: number }
  | {
      op: 'chatMessagePage';
      conversationId: string;
      before?: Pick<ChatMessageRecord, 'sequence' | 'id'>;
      offset: number;
      limit: number;
    }
  | { op: 'agentTasks'; scopeId?: string; conversationId?: string; status?: string }
  | { op: 'projectMemories'; conversationId?: string }
  | { op: 'videoEditorProjects'; canvasId?: string; nodeId?: string }
  | {
      op: 'outputHistory';
      canvasId?: string;
      nodeId?: string;
      beforeTimestamp?: number;
      limit?: number;
    }
  | { op: 'outputHistoryPage'; canvasId: string; nodeId?: string; before?: { timestamp: number; id: string }; limit: number }
  | { op: 'outputHistoryCount'; canvasId: string }
  | { op: 'visualDescriptions'; fingerprint?: string }
  | { op: 'projectAssets'; rootRef?: string; relativePath?: string; fingerprint?: string }
  | { op: 'projectKv'; key?: string; category?: string; prefix?: string }
  | { op: 'fullCapture' };

export type ProjectWriteOp =
  | {
      op: 'putProjectRoot';
      name: string;
      kind: 'standalone' | 'series';
      createdAt: number;
      updatedAt: number;
      epoch: number;
      dataFolder: string;
      storageRootRef: string;
      storageBindingsJson: string;
      defaultSettingsJson?: string | null;
      lastOpenedCanvasId?: string | null;
    }
  | {
      op: 'putProjectContent';
      originalWorkJson?: string | null;
      script?: string | null;
      storyGraphJson?: string | null;
      dramaAssetsJson?: string | null;
      standaloneCreativeJson?: string | null;
      revSource: number;
      revScript: number;
      revStoryGraph: number;
      revAssets: number;
    }
  | {
      op: 'putEpisode';
      id: string;
      canvasId: string;
      name: string;
      orderRank: number;
      displayNo?: number | null;
      createdAt: number;
      updatedAt: number;
      epoch: number;
      revision: number;
      settingsPolicyJson: string;
      creationProfileJson?: string | null;
      teamProfileOverrideJson?: string | null;
    }
  | { op: 'deleteEpisode'; id: string }
  | {
      op: 'putEpisodeContent';
      episodeId: string;
      outline?: string | null;
      script?: string | null;
      scriptFileJson?: string | null;
      creativeJson?: string | null;
      assetRosterJson?: string | null;
      revision: number;
      storageRootRef: string;
    }
  | { op: 'deleteEpisodeContent'; episodeId: string }
  | {
      op: 'putCanvasMeta';
      id: string;
      episodeId?: string | null;
      storageRootRef: string;
      epoch: number;
      revision: number;
      revisionScope: string;
      nodeOrderJson?: string | null;
      edgeOrderJson?: string | null;
      groupOrderJson?: string | null;
    }
  | { op: 'deleteCanvas'; id: string }
  | {
      op: 'patchCanvasGraph';
      canvasId: string;
      nextEpoch?: number | null;
      nextRevision: number;
      nodeOrderJson?: string | null;
      edgeOrderJson?: string | null;
      groupOrderJson?: string | null;
      upsertedNodes?: KeyedJsonRow[];
      deletedNodeIds?: string[];
      upsertedEdges?: KeyedJsonRow[];
      deletedEdgeIds?: string[];
      upsertedGroups?: KeyedJsonRow[];
      deletedGroupIds?: string[];
      replaceAll?: boolean;
    }
  | { op: 'putRetiredId'; id: string; payloadJson: string }
  | { op: 'deleteRetiredId'; id: string }
  | {
      op: 'putExchangeRecord';
      recordKey: string;
      kind: string;
      canvasId?: string | null;
      nodeId?: string | null;
      status?: string | null;
      conversationId?: string | null;
      messageId?: string | null;
      payloadJson: string;
    }
  | { op: 'deleteExchangeRecord'; recordKey: string }
  | {
      op: 'putTransferJournal';
      operationId: string;
      kind: string;
      mode?: string | null;
      phase?: string | null;
      payloadJson: string;
    }
  | { op: 'deleteTransferJournal'; operationId: string }
  | {
      op: 'putChatConversation';
      id: string;
      scopeId: string;
      updatedAt: number;
      deletedAt?: number | null;
      pinned: boolean;
      payloadJson: string;
    }
  | { op: 'deleteChatConversation'; id: string }
  | {
      op: 'putChatMessage';
      id: string;
      conversationId: string;
      sequence: number;
      requestId?: string | null;
      payloadJson: string;
    }
  | { op: 'deleteChatMessagesByConversation'; conversationId: string }
  | {
      op: 'putAgentTask';
      id: string;
      scopeId: string;
      conversationId: string;
      status: string;
      updatedAt: number;
      payloadJson: string;
    }
  | { op: 'deleteAgentTask'; id: string }
  | {
      op: 'putProjectMemory';
      id: string;
      updatedAt: number;
      conversationId?: string | null;
      payloadJson: string;
    }
  | { op: 'deleteProjectMemory'; id: string }
  | {
      op: 'putVideoEditorProject';
      id: string;
      canvasId: string;
      nodeId?: string | null;
      updatedAt: number;
      payloadJson: string;
    }
  | { op: 'deleteVideoEditorProject'; id: string }
  | {
      op: 'putOutputHistory';
      id: string;
      canvasId: string;
      nodeId?: string | null;
      timestamp: number;
      payloadJson: string;
    }
  | { op: 'deleteOutputHistory'; id: string }
  | {
      op: 'putVisualDescription';
      id: string;
      fingerprint: string;
      updatedAt: number;
      payloadJson: string;
    }
  | { op: 'deleteVisualDescription'; id: string }
  | {
      op: 'putProjectAsset';
      assetId: string;
      rootRef: string;
      relativePath: string;
      fingerprint?: string | null;
      metaJson: string;
    }
  | { op: 'deleteProjectAsset'; assetId: string }
  | { op: 'putProjectKv'; key: string; category: string; payloadJson: string }
  | { op: 'deleteProjectKv'; key: string };

export interface ProjectCommitBatch {
  expectedChangeRevision?: number;
  expectedProjectEpoch?: number;
  expectedCanvas?: ExpectedCanvasCondition;
  requireNoPendingTransfer?: boolean;
  bumpChangeRevision?: boolean;
  updateManifest?: ManifestSyncHint;
  operations: ProjectWriteOp[];
}
