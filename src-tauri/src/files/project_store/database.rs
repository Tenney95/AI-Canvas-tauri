//! 项目目录内 `.aicanvas/project.db` 的 SQLite Schema v1、行级画布增量读写与原子事务引擎。

use super::error::{
    new_prefixed_uuid, now_millis, valid_prefixed_uuid, validate_project_kind,
    validate_project_name, ProjectStoreError, StoreResult,
};
use super::manifest::{ensure_plain_dir_chain, ensure_plain_file, meta_dir, DB_FILE_NAME};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use serde::{de::IgnoredAny, Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
};

pub(crate) const DB_SCHEMA_VERSION: i64 = 1;
pub(crate) const MAX_BATCH_OPS: usize = 5_000;
pub(crate) const MAX_ROW_PAYLOAD_BYTES: usize = 32 * 1024 * 1024;
const DEFAULT_PAGE_LIMIT: i64 = 500;
const MAX_PAGE_LIMIT: i64 = 5_000;
const MAX_EXCHANGE_PAGE_ROWS: usize = 1_000;
const MAX_EXCHANGE_PAGE_BYTES: usize = 40 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum JournalPolicy {
    Wal,
    Delete,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMetaSnapshot {
    pub project_id: String,
    pub schema_version: i64,
    pub change_revision: i64,
    pub epoch: i64,
    pub app_version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub migrated_from_idb_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_backup_at: Option<u64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitReceipt {
    pub project_id: String,
    pub change_revision: i64,
    pub project_epoch: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub canvas_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub canvas_epoch: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub canvas_revision: Option<i64>,
    /// SQLite 已提交，只有根目录的轻量清单尚未同步。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub manifest_sync_pending: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RekeyResult {
    pub project_id: String,
    pub name: String,
    pub kind: String,
    pub updated_at: u64,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChatMessageCursor {
    sequence: i64,
    id: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OutputHistoryCursor {
    timestamp: i64,
    id: String,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub enum ProjectReadQuery {
    Meta,
    ProjectOverview,
    ProjectContent,
    EpisodeContent {
        #[serde(rename = "episodeId")]
        episode_id: String,
    },
    CanvasMeta {
        #[serde(rename = "canvasId")]
        canvas_id: String,
    },
    CanvasFull {
        #[serde(rename = "canvasId")]
        canvas_id: String,
    },
    MediaCanvasInputs {
        #[serde(rename = "canvasId")]
        canvas_id: String,
        #[serde(rename = "nodeId")]
        node_id: String,
        #[serde(default, rename = "nodeIds")]
        node_ids: Vec<String>,
        #[serde(default, rename = "includeIncoming")]
        include_incoming: bool,
    },
    RetiredIds,
    ExchangeQuery {
        #[serde(rename = "recordKey")]
        record_key: Option<String>,
        #[serde(rename = "pageAfter")]
        page_after: Option<String>,
        kind: Option<String>,
        status: Option<String>,
        #[serde(rename = "canvasId")]
        canvas_id: Option<String>,
        #[serde(rename = "nodeId")]
        node_id: Option<String>,
        #[serde(rename = "conversationId")]
        conversation_id: Option<String>,
        #[serde(rename = "messageId")]
        message_id: Option<String>,
        prefix: Option<String>,
    },
    TransferJournalQuery {
        #[serde(rename = "operationId")]
        operation_id: Option<String>,
        kind: Option<String>,
        mode: Option<String>,
        phase: Option<String>,
    },
    ChatMediaSnapshot {
        #[serde(rename = "conversationId")]
        conversation_id: String,
        #[serde(rename = "messageIds")]
        message_ids: Vec<String>,
    },
    ChatConversations {
        #[serde(rename = "scopeId")]
        scope_id: Option<String>,
        #[serde(rename = "includeDeleted", default)]
        include_deleted: bool,
    },
    ChatMessages {
        #[serde(rename = "conversationId")]
        conversation_id: String,
        #[serde(rename = "afterSequence")]
        after_sequence: Option<i64>,
        limit: Option<i64>,
    },
    ChatMessagePage {
        #[serde(rename = "conversationId")]
        conversation_id: String,
        before: Option<ChatMessageCursor>,
        #[serde(default)]
        offset: i64,
        limit: i64,
    },
    AgentTasks {
        #[serde(rename = "scopeId")]
        scope_id: Option<String>,
        #[serde(rename = "conversationId")]
        conversation_id: Option<String>,
        status: Option<String>,
    },
    ProjectMemories {
        #[serde(rename = "conversationId")]
        conversation_id: Option<String>,
    },
    VideoEditorProjects {
        #[serde(rename = "canvasId")]
        canvas_id: Option<String>,
        #[serde(rename = "nodeId")]
        node_id: Option<String>,
    },
    OutputHistory {
        #[serde(rename = "canvasId")]
        canvas_id: Option<String>,
        #[serde(rename = "nodeId")]
        node_id: Option<String>,
        #[serde(rename = "beforeTimestamp")]
        before_timestamp: Option<i64>,
        limit: Option<i64>,
    },
    OutputHistoryPage {
        #[serde(rename = "canvasId")]
        canvas_id: String,
        #[serde(rename = "nodeId")]
        node_id: Option<String>,
        before: Option<OutputHistoryCursor>,
        limit: i64,
    },
    OutputHistoryCount {
        #[serde(rename = "canvasId")]
        canvas_id: String,
    },
    VisualDescriptions {
        fingerprint: Option<String>,
    },
    ProjectAssets {
        #[serde(rename = "rootRef")]
        root_ref: Option<String>,
        #[serde(rename = "relativePath")]
        relative_path: Option<String>,
        fingerprint: Option<String>,
    },
    ProjectKv {
        key: Option<String>,
        category: Option<String>,
        prefix: Option<String>,
    },
    FullCapture,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExpectedCanvasCondition {
    pub canvas_id: String,
    pub expected_epoch: i64,
    pub expected_revision: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ManifestSyncHint {
    #[serde(default)]
    pub finish_materialization: bool,
    pub name: String,
    pub kind: String,
    pub updated_at: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KeyedJsonRow {
    pub id: String,
    pub payload_json: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectCommitBatch {
    #[serde(default)]
    pub expected_change_revision: Option<i64>,
    #[serde(default)]
    pub expected_project_epoch: Option<i64>,
    #[serde(default)]
    pub expected_canvas: Option<ExpectedCanvasCondition>,
    #[serde(default)]
    pub require_no_pending_transfer: bool,
    #[serde(default)]
    pub image_move_nonce: Option<String>,
    #[serde(default)]
    pub bump_change_revision: bool,
    #[serde(default)]
    pub update_manifest: Option<ManifestSyncHint>,
    pub operations: Vec<ProjectWriteOp>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub enum ProjectWriteOp {
    PutProjectRoot {
        name: String,
        kind: String,
        #[serde(rename = "createdAt")]
        created_at: i64,
        #[serde(rename = "updatedAt")]
        updated_at: i64,
        epoch: i64,
        #[serde(rename = "dataFolder")]
        data_folder: String,
        #[serde(rename = "storageRootRef")]
        storage_root_ref: String,
        #[serde(rename = "storageBindingsJson")]
        storage_bindings_json: String,
        #[serde(rename = "defaultSettingsJson")]
        default_settings_json: Option<String>,
        #[serde(rename = "lastOpenedCanvasId")]
        last_opened_canvas_id: Option<String>,
    },
    PutProjectContent {
        #[serde(rename = "originalWorkJson")]
        original_work_json: Option<String>,
        script: Option<String>,
        #[serde(rename = "storyGraphJson")]
        story_graph_json: Option<String>,
        #[serde(rename = "dramaAssetsJson")]
        drama_assets_json: Option<String>,
        #[serde(rename = "standaloneCreativeJson")]
        standalone_creative_json: Option<String>,
        #[serde(rename = "revSource")]
        rev_source: i64,
        #[serde(rename = "revScript")]
        rev_script: i64,
        #[serde(rename = "revStoryGraph")]
        rev_story_graph: i64,
        #[serde(rename = "revAssets")]
        rev_assets: i64,
    },
    PutEpisode {
        id: String,
        #[serde(rename = "canvasId")]
        canvas_id: String,
        name: String,
        #[serde(rename = "orderRank")]
        order_rank: i64,
        #[serde(rename = "displayNo")]
        display_no: Option<i64>,
        #[serde(rename = "createdAt")]
        created_at: i64,
        #[serde(rename = "updatedAt")]
        updated_at: i64,
        epoch: i64,
        revision: i64,
        #[serde(rename = "settingsPolicyJson")]
        settings_policy_json: String,
        #[serde(rename = "creationProfileJson")]
        creation_profile_json: Option<String>,
        #[serde(rename = "teamProfileOverrideJson")]
        team_profile_override_json: Option<String>,
    },
    DeleteEpisode {
        id: String,
    },
    PutEpisodeContent {
        #[serde(rename = "episodeId")]
        episode_id: String,
        outline: Option<String>,
        script: Option<String>,
        #[serde(rename = "scriptFileJson")]
        script_file_json: Option<String>,
        #[serde(rename = "creativeJson")]
        creative_json: Option<String>,
        #[serde(rename = "assetRosterJson")]
        asset_roster_json: Option<String>,
        revision: i64,
        #[serde(rename = "storageRootRef")]
        storage_root_ref: String,
    },
    DeleteEpisodeContent {
        #[serde(rename = "episodeId")]
        episode_id: String,
    },
    PutCanvasMeta {
        id: String,
        #[serde(rename = "episodeId")]
        episode_id: Option<String>,
        #[serde(rename = "storageRootRef")]
        storage_root_ref: String,
        epoch: i64,
        revision: i64,
        #[serde(rename = "revisionScope")]
        revision_scope: String,
        #[serde(rename = "nodeOrderJson")]
        node_order_json: Option<String>,
        #[serde(rename = "edgeOrderJson")]
        edge_order_json: Option<String>,
        #[serde(rename = "groupOrderJson")]
        group_order_json: Option<String>,
    },
    DeleteCanvas {
        id: String,
    },
    /// 600+ 节点大画布核心增量保存原语：仅更新变更节点/连线/分组，亦支持 replaceAll 整图重写。
    PatchCanvasGraph {
        #[serde(rename = "canvasId")]
        canvas_id: String,
        #[serde(rename = "nextEpoch")]
        next_epoch: Option<i64>,
        #[serde(rename = "nextRevision")]
        next_revision: i64,
        #[serde(rename = "nodeOrderJson")]
        node_order_json: Option<String>,
        #[serde(rename = "edgeOrderJson")]
        edge_order_json: Option<String>,
        #[serde(rename = "groupOrderJson")]
        group_order_json: Option<String>,
        #[serde(rename = "upsertedNodes", default)]
        upserted_nodes: Vec<KeyedJsonRow>,
        #[serde(rename = "deletedNodeIds", default)]
        deleted_node_ids: Vec<String>,
        #[serde(rename = "upsertedEdges", default)]
        upserted_edges: Vec<KeyedJsonRow>,
        #[serde(rename = "deletedEdgeIds", default)]
        deleted_edge_ids: Vec<String>,
        #[serde(rename = "upsertedGroups", default)]
        upserted_groups: Vec<KeyedJsonRow>,
        #[serde(rename = "deletedGroupIds", default)]
        deleted_group_ids: Vec<String>,
        #[serde(rename = "replaceAll", default)]
        replace_all: bool,
    },
    PutRetiredId {
        id: String,
        #[serde(rename = "payloadJson")]
        payload_json: String,
    },
    DeleteRetiredId {
        id: String,
    },
    PutExchangeRecord {
        #[serde(rename = "recordKey")]
        record_key: String,
        kind: String,
        #[serde(rename = "canvasId")]
        canvas_id: Option<String>,
        #[serde(rename = "nodeId")]
        node_id: Option<String>,
        status: Option<String>,
        #[serde(rename = "conversationId")]
        conversation_id: Option<String>,
        #[serde(rename = "messageId")]
        message_id: Option<String>,
        #[serde(rename = "payloadJson")]
        payload_json: String,
    },
    DeleteExchangeRecord {
        #[serde(rename = "recordKey")]
        record_key: String,
    },
    PutTransferJournal {
        #[serde(rename = "operationId")]
        operation_id: String,
        kind: String,
        mode: Option<String>,
        phase: Option<String>,
        #[serde(rename = "payloadJson")]
        payload_json: String,
    },
    DeleteTransferJournal {
        #[serde(rename = "operationId")]
        operation_id: String,
    },
    PutChatConversation {
        id: String,
        #[serde(rename = "scopeId")]
        scope_id: String,
        #[serde(rename = "updatedAt")]
        updated_at: i64,
        #[serde(rename = "deletedAt")]
        deleted_at: Option<i64>,
        pinned: bool,
        #[serde(rename = "payloadJson")]
        payload_json: String,
    },
    DeleteChatConversation {
        id: String,
    },
    PutChatMessage {
        id: String,
        #[serde(rename = "conversationId")]
        conversation_id: String,
        sequence: i64,
        #[serde(rename = "requestId")]
        request_id: Option<String>,
        #[serde(rename = "payloadJson")]
        payload_json: String,
    },
    DeleteChatMessagesByConversation {
        #[serde(rename = "conversationId")]
        conversation_id: String,
    },
    PutAgentTask {
        id: String,
        #[serde(rename = "scopeId")]
        scope_id: String,
        #[serde(rename = "conversationId")]
        conversation_id: String,
        status: String,
        #[serde(rename = "updatedAt")]
        updated_at: i64,
        #[serde(rename = "payloadJson")]
        payload_json: String,
    },
    DeleteAgentTask {
        id: String,
    },
    PutProjectMemory {
        id: String,
        #[serde(rename = "updatedAt")]
        updated_at: i64,
        #[serde(rename = "conversationId")]
        conversation_id: Option<String>,
        #[serde(rename = "payloadJson")]
        payload_json: String,
    },
    DeleteProjectMemory {
        id: String,
    },
    PutVideoEditorProject {
        id: String,
        #[serde(rename = "canvasId")]
        canvas_id: String,
        #[serde(rename = "nodeId")]
        node_id: Option<String>,
        #[serde(rename = "updatedAt")]
        updated_at: i64,
        #[serde(rename = "payloadJson")]
        payload_json: String,
    },
    DeleteVideoEditorProject {
        id: String,
    },
    PutOutputHistory {
        id: String,
        #[serde(rename = "canvasId")]
        canvas_id: String,
        #[serde(rename = "nodeId")]
        node_id: Option<String>,
        timestamp: i64,
        #[serde(rename = "payloadJson")]
        payload_json: String,
    },
    DeleteOutputHistory {
        id: String,
    },
    PutVisualDescription {
        id: String,
        fingerprint: String,
        #[serde(rename = "updatedAt")]
        updated_at: i64,
        #[serde(rename = "payloadJson")]
        payload_json: String,
    },
    DeleteVisualDescription {
        id: String,
    },
    PutProjectAsset {
        #[serde(rename = "assetId")]
        asset_id: String,
        #[serde(rename = "rootRef")]
        root_ref: String,
        #[serde(rename = "relativePath")]
        relative_path: String,
        fingerprint: Option<String>,
        #[serde(rename = "metaJson")]
        meta_json: String,
    },
    DeleteProjectAsset {
        #[serde(rename = "assetId")]
        asset_id: String,
    },
    PutProjectKv {
        key: String,
        category: String,
        #[serde(rename = "payloadJson")]
        payload_json: String,
    },
    DeleteProjectKv {
        key: String,
    },
}

const SCHEMA_V1_DDL: &str = r#"
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS project_root (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    epoch INTEGER NOT NULL,
    data_folder TEXT NOT NULL,
    storage_root_ref TEXT NOT NULL,
    storage_bindings_json TEXT NOT NULL,
    default_settings_json TEXT,
    last_opened_canvas_id TEXT
);

CREATE TABLE IF NOT EXISTS project_content (
    project_id TEXT PRIMARY KEY,
    original_work_json TEXT,
    script TEXT,
    story_graph_json TEXT,
    drama_assets_json TEXT,
    standalone_creative_json TEXT,
    rev_source INTEGER NOT NULL DEFAULT 0,
    rev_script INTEGER NOT NULL DEFAULT 0,
    rev_story_graph INTEGER NOT NULL DEFAULT 0,
    rev_assets INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS episodes (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    canvas_id TEXT NOT NULL,
    name TEXT NOT NULL,
    order_rank INTEGER NOT NULL,
    display_no INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    epoch INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    settings_policy_json TEXT NOT NULL,
    creation_profile_json TEXT,
    team_profile_override_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_episodes_order_rank ON episodes(order_rank);

CREATE TABLE IF NOT EXISTS episode_contents (
    episode_id TEXT PRIMARY KEY,
    outline TEXT,
    script TEXT,
    script_file_json TEXT,
    creative_json TEXT,
    asset_roster_json TEXT,
    revision INTEGER NOT NULL DEFAULT 0,
    storage_root_ref TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS canvases (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    episode_id TEXT,
    storage_root_ref TEXT NOT NULL,
    epoch INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 0,
    revision_scope TEXT NOT NULL DEFAULT 'project',
    node_order_json TEXT NOT NULL DEFAULT '[]',
    edge_order_json TEXT NOT NULL DEFAULT '[]',
    group_order_json TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_canvases_episode ON canvases(episode_id);

CREATE TABLE IF NOT EXISTS canvas_nodes (
    canvas_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (canvas_id, node_id),
    FOREIGN KEY (canvas_id) REFERENCES canvases(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS canvas_edges (
    canvas_id TEXT NOT NULL,
    edge_id TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (canvas_id, edge_id),
    FOREIGN KEY (canvas_id) REFERENCES canvases(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS canvas_groups (
    canvas_id TEXT NOT NULL,
    group_id TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (canvas_id, group_id),
    FOREIGN KEY (canvas_id) REFERENCES canvases(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS retired_ids (
    id TEXT PRIMARY KEY,
    payload_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS exchange_records (
    record_key TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    canvas_id TEXT,
    node_id TEXT,
    status TEXT,
    conversation_id TEXT,
    message_id TEXT,
    payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_exchange_kind_status_canvas ON exchange_records(kind, status, canvas_id);
CREATE INDEX IF NOT EXISTS idx_exchange_kind_canvas_node ON exchange_records(kind, canvas_id, node_id);
CREATE INDEX IF NOT EXISTS idx_exchange_kind_msg ON exchange_records(kind, canvas_id, conversation_id, message_id);

CREATE TABLE IF NOT EXISTS transfer_journal (
    operation_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    mode TEXT,
    phase TEXT,
    payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_transfer_kind_mode_phase ON transfer_journal(kind, mode, phase);

CREATE TABLE IF NOT EXISTS chat_conversations (
    id TEXT PRIMARY KEY,
    scope_id TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER,
    pinned INTEGER NOT NULL DEFAULT 0,
    payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_conv_scope_updated ON chat_conversations(scope_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_chat_conv_deleted ON chat_conversations(deleted_at);

CREATE TABLE IF NOT EXISTS chat_messages (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    request_id TEXT,
    payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_msg_conv_seq ON chat_messages(conversation_id, sequence);
CREATE INDEX IF NOT EXISTS idx_chat_msg_request ON chat_messages(request_id);

CREATE TABLE IF NOT EXISTS agent_tasks (
    id TEXT PRIMARY KEY,
    scope_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    status TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_tasks_scope_updated ON agent_tasks(scope_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_agent_tasks_conv_updated ON agent_tasks(conversation_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_agent_tasks_status ON agent_tasks(status);

CREATE TABLE IF NOT EXISTS project_memories (
    id TEXT PRIMARY KEY,
    updated_at INTEGER NOT NULL,
    conversation_id TEXT,
    payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_project_memories_updated ON project_memories(updated_at);
CREATE INDEX IF NOT EXISTS idx_project_memories_conv ON project_memories(conversation_id);

CREATE TABLE IF NOT EXISTS video_editor_projects (
    id TEXT PRIMARY KEY,
    canvas_id TEXT NOT NULL,
    node_id TEXT,
    updated_at INTEGER NOT NULL,
    payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_video_editor_canvas_updated ON video_editor_projects(canvas_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_video_editor_node ON video_editor_projects(node_id);

CREATE TABLE IF NOT EXISTS output_history (
    id TEXT PRIMARY KEY,
    canvas_id TEXT NOT NULL,
    node_id TEXT,
    timestamp INTEGER NOT NULL,
    payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_output_history_canvas_ts ON output_history(canvas_id, timestamp, id);
CREATE INDEX IF NOT EXISTS idx_output_history_node ON output_history(node_id);

CREATE TABLE IF NOT EXISTS visual_descriptions (
    id TEXT PRIMARY KEY,
    fingerprint TEXT NOT NULL UNIQUE,
    updated_at INTEGER NOT NULL,
    payload_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS project_assets (
    asset_id TEXT PRIMARY KEY,
    root_ref TEXT NOT NULL,
    relative_path TEXT NOT NULL,
    fingerprint TEXT,
    meta_json TEXT NOT NULL,
    UNIQUE (root_ref, relative_path)
);
CREATE INDEX IF NOT EXISTS idx_project_assets_fingerprint ON project_assets(fingerprint);

CREATE TABLE IF NOT EXISTS project_kv (
    key TEXT PRIMARY KEY,
    category TEXT NOT NULL,
    payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_project_kv_category ON project_kv(category);
"#;

pub(crate) fn is_network_share_path(path: &Path) -> bool {
    #[cfg(windows)]
    {
        let text = path.to_string_lossy();
        text.starts_with(r"\\") || text.starts_with("//")
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        false
    }
}

#[allow(dead_code)]
pub(crate) fn db_file_path(project_root: &Path) -> PathBuf {
    project_root
        .join(super::manifest::META_DIR_NAME)
        .join(DB_FILE_NAME)
}

/// 核验主库与潜在 SQLite 边车文件均为普通文件，防止符号链接跨出项目目录。
pub(crate) fn ensure_plain_db_files(meta_directory: &Path) -> StoreResult<()> {
    for suffix in ["", "-wal", "-shm", "-journal"] {
        let candidate = meta_directory.join(format!("{DB_FILE_NAME}{suffix}"));
        match fs::symlink_metadata(&candidate) {
            Ok(_) => {
                ensure_plain_file(&candidate)?;
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(ProjectStoreError::from_io(&error, "校验工程库文件属性失败"));
            }
        }
    }
    Ok(())
}

pub(crate) fn open_connection(
    project_root: &Path,
    create: bool,
) -> StoreResult<(Connection, JournalPolicy)> {
    ensure_plain_dir_chain(project_root)?;
    let meta = meta_dir(project_root, create)?;
    ensure_plain_db_files(&meta)?;
    let path = meta.join(DB_FILE_NAME);
    if !create && fs::symlink_metadata(&path).is_err() {
        return Err(ProjectStoreError::directory_unavailable(
            "项目目录缺少 .aicanvas/project.db",
        ));
    }
    let mut flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    if create {
        flags |= OpenFlags::SQLITE_OPEN_CREATE;
    }
    let conn = Connection::open_with_flags(&path, flags)
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "打开项目工程库失败"))?;
    let policy = configure_connection(&conn, is_network_share_path(project_root))?;
    Ok((conn, policy))
}

pub(crate) fn open_readonly_connection(project_root: &Path) -> StoreResult<Connection> {
    ensure_plain_dir_chain(project_root)?;
    let meta = meta_dir(project_root, false)?;
    ensure_plain_db_files(&meta)?;
    let path = meta.join(DB_FILE_NAME);
    ensure_plain_file(&path)?;
    let conn = Connection::open_with_flags(
        &path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|error| ProjectStoreError::from_sqlite(&error, "只读打开项目工程库失败"))?;
    conn.execute_batch("PRAGMA busy_timeout = 3000; PRAGMA query_only = ON;")
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "配置只读工程库失败"))?;
    Ok(conn)
}

fn configure_connection(conn: &Connection, network_share: bool) -> StoreResult<JournalPolicy> {
    conn.execute_batch(
        "PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA temp_store = MEMORY;",
    )
    .map_err(|error| ProjectStoreError::from_sqlite(&error, "初始化工程库参数失败"))?;
    if !network_share {
        if let Ok(mode) = conn.query_row("PRAGMA journal_mode = WAL", [], |row| {
            row.get::<_, String>(0)
        }) {
            if mode.eq_ignore_ascii_case("wal") {
                conn.execute_batch("PRAGMA synchronous = FULL;")
                    .map_err(|error| ProjectStoreError::from_sqlite(&error, "设置 WAL 持久级失败"))?;
                return Ok(JournalPolicy::Wal);
            }
        }
    }
    conn.execute_batch("PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL;")
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "设置 DELETE 日志模式失败"))?;
    Ok(JournalPolicy::Delete)
}

pub(crate) fn quick_check(conn: &Connection) -> StoreResult<()> {
    let status: String = conn
        .query_row("PRAGMA quick_check(1)", [], |row| row.get(0))
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "工程库健康检查失败"))?;
    if status != "ok" {
        return Err(ProjectStoreError::corrupt(
            "项目工程库未通过快速健康检查",
            None,
        ));
    }
    Ok(())
}

/// 闲置时把 WAL 帧刷回主库并截断 `-wal` 为 0 字节，降低云盘同步冲突。
pub(crate) fn checkpoint_wal_truncate(conn: &Connection, policy: JournalPolicy) {
    if policy == JournalPolicy::Wal {
        let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    }
}

/// 切换项目或关闭应用前强制收敛并切回 `DELETE` 模式，确保关闭后目录零 `-wal/-shm` 边车。
pub(crate) fn checkpoint_and_switch_delete(conn: &Connection, policy: JournalPolicy) {
    if policy == JournalPolicy::Wal {
        let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;");
    }
}

pub(crate) fn initialize_new_database(
    conn: &mut Connection,
    project_id: &str,
    name: &str,
    kind: &str,
    canvas_id: Option<&str>,
    storage_root_ref: &str,
    data_folder: &str,
    now: u64,
    app_version: &str,
) -> StoreResult<()> {
    if !valid_prefixed_uuid(project_id, "p2") || !valid_prefixed_uuid(storage_root_ref, "r2") {
        return Err(ProjectStoreError::invalid_input("新建项目身份标识无效"));
    }
    let clean_name = validate_project_name(name)?;
    let clean_kind = validate_project_kind(kind)?;
    if let Some(cid) = canvas_id {
        if !valid_prefixed_uuid(cid, "c2") {
            return Err(ProjectStoreError::invalid_input("新建画布身份标识无效"));
        }
    }
    let now_i64 = now as i64;
    let bindings_json = serde_json::to_string(&serde_json::json!([{
        "rootRef": storage_root_ref,
        "folderName": data_folder,
        "sourceRecordIds": [],
        "source": "project-managed"
    }]))
    .map_err(|_| ProjectStoreError::internal("序列化初始存储绑定失败"))?;

    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "开启建库事务失败"))?;
    tx.execute_batch(SCHEMA_V1_DDL)
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "创建工程库表结构失败"))?;

    for (key, value) in [
        ("schema_version", DB_SCHEMA_VERSION.to_string()),
        ("project_id", project_id.to_string()),
        ("change_revision", "0".to_string()),
        ("epoch", "1".to_string()),
        ("app_version", app_version.to_string()),
    ] {
        tx.execute(
            "INSERT OR REPLACE INTO meta(key, value) VALUES (?1, ?2)",
            params![key, value],
        )
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "写入工程元数据失败"))?;
    }

    tx.execute(
        "INSERT INTO project_root(id, name, kind, created_at, updated_at, epoch, data_folder, storage_root_ref, storage_bindings_json, default_settings_json, last_opened_canvas_id)
         VALUES (?1, ?2, ?3, ?4, ?4, 1, ?5, ?6, ?7, NULL, ?8)",
        params![
            project_id,
            clean_name,
            clean_kind,
            now_i64,
            data_folder,
            storage_root_ref,
            bindings_json,
            canvas_id
        ],
    )
    .map_err(|error| ProjectStoreError::from_sqlite(&error, "写入项目根记录失败"))?;

    tx.execute(
        "INSERT INTO project_content(project_id, rev_source, rev_script, rev_story_graph, rev_assets)
         VALUES (?1, 0, 0, 0, 0)",
        params![project_id],
    )
    .map_err(|error| ProjectStoreError::from_sqlite(&error, "写入项目内容记录失败"))?;

    if let Some(cid) = canvas_id {
        tx.execute(
            "INSERT INTO canvases(id, project_id, episode_id, storage_root_ref, epoch, revision, revision_scope, node_order_json, edge_order_json, group_order_json)
             VALUES (?1, ?2, NULL, ?3, 1, 0, 'project', '[]', '[]', '[]')",
            params![cid, project_id, storage_root_ref],
        )
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "写入默认画布失败"))?;
    }

    tx.commit()
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "提交建库事务失败"))?;
    Ok(())
}

pub(crate) fn read_meta(conn: &Connection) -> StoreResult<ProjectMetaSnapshot> {
    let mut stmt = conn
        .prepare("SELECT key, value FROM meta")
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "读取工程元数据失败"))?;
    let mut map = HashMap::<String, String>::new();
    let rows = stmt
        .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "遍历工程元数据失败"))?;
    for entry in rows {
        let (k, v) =
            entry.map_err(|error| ProjectStoreError::from_sqlite(&error, "解析工程元数据失败"))?;
        map.insert(k, v);
    }
    let project_id = map
        .remove("project_id")
        .filter(|id| valid_prefixed_uuid(id, "p2"))
        .ok_or_else(|| ProjectStoreError::corrupt("工程库缺少有效的 project_id", None))?;
    let schema_version = map
        .get("schema_version")
        .and_then(|v| v.parse::<i64>().ok())
        .ok_or_else(|| ProjectStoreError::corrupt("工程库缺少有效的 schema_version", None))?;
    if schema_version != DB_SCHEMA_VERSION {
        return Err(ProjectStoreError::invalid_input(
            "工程库 schema 版本不受支持，请升级应用",
        ));
    }
    let change_revision = map
        .get("change_revision")
        .and_then(|v| v.parse::<i64>().ok())
        .filter(|v| *v >= 0)
        .ok_or_else(|| ProjectStoreError::corrupt("工程库 change_revision 无效", None))?;
    let epoch = map
        .get("epoch")
        .and_then(|v| v.parse::<i64>().ok())
        .filter(|v| *v >= 0)
        .unwrap_or(0);
    let app_version = map.remove("app_version").unwrap_or_default();
    let migrated_from_idb_at = map
        .get("migrated_from_idb_at")
        .and_then(|v| v.parse::<u64>().ok());
    let last_backup_at = map
        .get("last_backup_at")
        .and_then(|v| v.parse::<u64>().ok());

    Ok(ProjectMetaSnapshot {
        project_id,
        schema_version,
        change_revision,
        epoch,
        app_version,
        migrated_from_idb_at,
        last_backup_at,
    })
}

pub(crate) fn update_last_backup_at(conn: &Connection, timestamp: u64) -> StoreResult<()> {
    conn.execute(
        "INSERT OR REPLACE INTO meta(key, value) VALUES ('last_backup_at', ?1)",
        params![timestamp.to_string()],
    )
    .map_err(|error| ProjectStoreError::from_sqlite(&error, "记录备份时间失败"))?;
    Ok(())
}

pub(crate) fn mark_migrated_from_idb(conn: &Connection, timestamp: u64) -> StoreResult<()> {
    conn.execute(
        "INSERT OR REPLACE INTO meta(key, value) VALUES ('migrated_from_idb_at', ?1)",
        params![timestamp.to_string()],
    )
    .map_err(|error| ProjectStoreError::from_sqlite(&error, "记录升级时间失败"))?;
    Ok(())
}

/// 零堆树分配验证 JSON 语法与大小上限。
fn validate_json_text(raw: &str, field: &str) -> StoreResult<()> {
    if raw.is_empty() || raw.len() > MAX_ROW_PAYLOAD_BYTES {
        return Err(ProjectStoreError::invalid_input(format!(
            "{field} 为空或超过体积上限"
        )));
    }
    serde_json::from_str::<IgnoredAny>(raw)
        .map_err(|_| ProjectStoreError::invalid_input(format!("{field} 不是有效 JSON")))?;
    Ok(())
}

fn validate_optional_json(raw: Option<&str>, field: &str) -> StoreResult<()> {
    if let Some(value) = raw {
        validate_json_text(value, field)?;
    }
    Ok(())
}

fn validate_id_string(id: &str, field: &str) -> StoreResult<()> {
    if id.is_empty() || id.len() > 256 || id.chars().any(char::is_control) {
        return Err(ProjectStoreError::invalid_input(format!("{field} 标识无效")));
    }
    Ok(())
}

fn validate_relative_asset_path(path: &str) -> StoreResult<()> {
    if path.is_empty()
        || path.len() > 1024
        || path.contains('\\')
        || path.contains(':')
        || path.chars().any(char::is_control)
        || path
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return Err(ProjectStoreError::invalid_input(
            "素材索引必须使用合法可移植相对路径",
        ));
    }
    Ok(())
}

/// 将已校验的 JSON 元素列表直接拼装为 JSON 数组字节流，避免 600 节点二次 parse/stringify。
fn append_raw_json_array(out: &mut Vec<u8>, items: &[String]) {
    out.push(b'[');
    for (index, item) in items.iter().enumerate() {
        if index > 0 {
            out.push(b',');
        }
        out.extend_from_slice(item.as_bytes());
    }
    out.push(b']');
}

fn append_json_string(out: &mut Vec<u8>, value: &str) -> StoreResult<()> {
    let encoded = serde_json::to_vec(value)
        .map_err(|_| ProjectStoreError::internal("编码 JSON 字符串失败"))?;
    out.extend_from_slice(&encoded);
    Ok(())
}

fn append_optional_json_string(out: &mut Vec<u8>, value: Option<&str>) -> StoreResult<()> {
    match value {
        Some(text) => append_json_string(out, text),
        None => {
            out.extend_from_slice(b"null");
            Ok(())
        }
    }
}

fn append_optional_raw_json(out: &mut Vec<u8>, value: Option<&str>) {
    match value {
        Some(raw) => out.extend_from_slice(raw.as_bytes()),
        None => out.extend_from_slice(b"null"),
    }
}

fn order_raw_rows(order_json: &str, mut rows: HashMap<String, String>) -> Vec<String> {
    let order = serde_json::from_str::<Vec<String>>(order_json).unwrap_or_default();
    let mut ordered = Vec::with_capacity(rows.len());
    for id in order {
        if let Some(payload) = rows.remove(&id) {
            ordered.push(payload);
        }
    }
    if !rows.is_empty() {
        let mut remaining: Vec<(String, String)> = rows.into_iter().collect();
        remaining.sort_by(|a, b| a.0.cmp(&b.0));
        for (_, payload) in remaining {
            ordered.push(payload);
        }
    }
    ordered
}

fn append_canvas_full_json(conn: &Connection, canvas_id: &str, out: &mut Vec<u8>) -> StoreResult<bool> {
    let meta_row: Option<(String, Option<String>, String, i64, i64, String, String, String, String)> = conn
        .query_row(
            "SELECT project_id, episode_id, storage_root_ref, epoch, revision, revision_scope, node_order_json, edge_order_json, group_order_json
             FROM canvases WHERE id = ?1",
            params![canvas_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                    row.get(7)?,
                    row.get(8)?,
                ))
            },
        )
        .optional()
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "读取画布元信息失败"))?;

    let Some((
        project_id,
        episode_id,
        storage_root_ref,
        epoch,
        revision,
        revision_scope,
        node_order_json,
        edge_order_json,
        group_order_json,
    )) = meta_row
    else {
        return Ok(false);
    };

    let mut nodes_map = HashMap::<String, String>::new();
    {
        let mut stmt = conn
            .prepare_cached("SELECT node_id, payload_json FROM canvas_nodes WHERE canvas_id = ?1")
            .map_err(|error| ProjectStoreError::from_sqlite(&error, "读取画布节点失败"))?;
        let rows = stmt
            .query_map(params![canvas_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|error| ProjectStoreError::from_sqlite(&error, "遍历画布节点失败"))?;
        for entry in rows {
            let (id, payload) =
                entry.map_err(|error| ProjectStoreError::from_sqlite(&error, "解析画布节点失败"))?;
            nodes_map.insert(id, payload);
        }
    }

    let mut edges_map = HashMap::<String, String>::new();
    {
        let mut stmt = conn
            .prepare_cached("SELECT edge_id, payload_json FROM canvas_edges WHERE canvas_id = ?1")
            .map_err(|error| ProjectStoreError::from_sqlite(&error, "读取画布连线失败"))?;
        let rows = stmt
            .query_map(params![canvas_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|error| ProjectStoreError::from_sqlite(&error, "遍历画布连线失败"))?;
        for entry in rows {
            let (id, payload) =
                entry.map_err(|error| ProjectStoreError::from_sqlite(&error, "解析画布连线失败"))?;
            edges_map.insert(id, payload);
        }
    }

    let mut groups_map = HashMap::<String, String>::new();
    {
        let mut stmt = conn
            .prepare_cached("SELECT group_id, payload_json FROM canvas_groups WHERE canvas_id = ?1")
            .map_err(|error| ProjectStoreError::from_sqlite(&error, "读取画布分组失败"))?;
        let rows = stmt
            .query_map(params![canvas_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|error| ProjectStoreError::from_sqlite(&error, "遍历画布分组失败"))?;
        for entry in rows {
            let (id, payload) =
                entry.map_err(|error| ProjectStoreError::from_sqlite(&error, "解析画布分组失败"))?;
            groups_map.insert(id, payload);
        }
    }

    let ordered_nodes = order_raw_rows(&node_order_json, nodes_map);
    let ordered_edges = order_raw_rows(&edge_order_json, edges_map);
    let ordered_groups = order_raw_rows(&group_order_json, groups_map);

    out.extend_from_slice(b"{\"id\":");
    append_json_string(out, canvas_id)?;
    out.extend_from_slice(b",\"projectId\":");
    append_json_string(out, &project_id)?;
    out.extend_from_slice(b",\"episodeId\":");
    append_optional_json_string(out, episode_id.as_deref())?;
    out.extend_from_slice(b",\"storageRootRef\":");
    append_json_string(out, &storage_root_ref)?;
    out.extend_from_slice(format!(",\"epoch\":{epoch},\"revision\":{revision},\"revisionScope\":").as_bytes());
    append_json_string(out, &revision_scope)?;
    out.extend_from_slice(b",\"nodes\":");
    append_raw_json_array(out, &ordered_nodes);
    out.extend_from_slice(b",\"edges\":");
    append_raw_json_array(out, &ordered_edges);
    out.extend_from_slice(b",\"groups\":");
    append_raw_json_array(out, &ordered_groups);
    out.push(b'}');
    Ok(true)
}

fn append_project_root_json(conn: &Connection, out: &mut Vec<u8>) -> StoreResult<bool> {
    let row: Option<(
        String,
        String,
        String,
        i64,
        i64,
        i64,
        String,
        String,
        String,
        Option<String>,
        Option<String>,
    )> = conn
        .query_row(
            "SELECT id, name, kind, created_at, updated_at, epoch, data_folder, storage_root_ref, storage_bindings_json, default_settings_json, last_opened_canvas_id
             FROM project_root LIMIT 1",
            [],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                    r.get(8)?,
                    r.get(9)?,
                    r.get(10)?,
                ))
            },
        )
        .optional()
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "读取项目根记录失败"))?;

    let Some((
        id,
        name,
        kind,
        created_at,
        updated_at,
        epoch,
        data_folder,
        storage_root_ref,
        storage_bindings_json,
        default_settings_json,
        last_opened_canvas_id,
    )) = row
    else {
        return Ok(false);
    };

    out.extend_from_slice(b"{\"id\":");
    append_json_string(out, &id)?;
    out.extend_from_slice(b",\"name\":");
    append_json_string(out, &name)?;
    out.extend_from_slice(b",\"kind\":");
    append_json_string(out, &kind)?;
    out.extend_from_slice(
        format!(",\"createdAt\":{created_at},\"updatedAt\":{updated_at},\"epoch\":{epoch},\"dataFolder\":")
            .as_bytes(),
    );
    append_json_string(out, &data_folder)?;
    out.extend_from_slice(b",\"storageRootRef\":");
    append_json_string(out, &storage_root_ref)?;
    out.extend_from_slice(b",\"storageBindings\":");
    out.extend_from_slice(storage_bindings_json.as_bytes());
    if let Some(settings) = default_settings_json {
        out.extend_from_slice(b",\"defaultSettings\":");
        out.extend_from_slice(settings.as_bytes());
    }
    if let Some(last_canvas) = last_opened_canvas_id {
        out.extend_from_slice(b",\"lastOpenedCanvasId\":");
        append_json_string(out, &last_canvas)?;
    }
    out.push(b'}');
    Ok(true)
}

fn append_project_content_json(conn: &Connection, out: &mut Vec<u8>) -> StoreResult<bool> {
    let row: Option<(
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        i64,
        i64,
        i64,
        i64,
    )> = conn
        .query_row(
            "SELECT project_id, original_work_json, script, story_graph_json, drama_assets_json, standalone_creative_json, rev_source, rev_script, rev_story_graph, rev_assets
             FROM project_content LIMIT 1",
            [],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                    r.get(8)?,
                    r.get(9)?,
                ))
            },
        )
        .optional()
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "读取项目内容失败"))?;

    let Some((
        project_id,
        original_work_json,
        script,
        story_graph_json,
        drama_assets_json,
        standalone_creative_json,
        rev_source,
        rev_script,
        rev_story_graph,
        rev_assets,
    )) = row
    else {
        return Ok(false);
    };

    out.extend_from_slice(b"{\"projectId\":");
    append_json_string(out, &project_id)?;
    if let Some(raw) = original_work_json {
        out.extend_from_slice(b",\"originalWork\":");
        out.extend_from_slice(raw.as_bytes());
    }
    if let Some(text) = script {
        out.extend_from_slice(b",\"script\":");
        append_json_string(out, &text)?;
    }
    if let Some(raw) = story_graph_json {
        out.extend_from_slice(b",\"storyGraph\":");
        out.extend_from_slice(raw.as_bytes());
    }
    if let Some(raw) = drama_assets_json {
        out.extend_from_slice(b",\"dramaAssets\":");
        out.extend_from_slice(raw.as_bytes());
    }
    if let Some(raw) = standalone_creative_json {
        out.extend_from_slice(b",\"standaloneCreative\":");
        out.extend_from_slice(raw.as_bytes());
    }
    out.extend_from_slice(
        format!(
            ",\"revisions\":{{\"source\":{rev_source},\"script\":{rev_script},\"storyGraph\":{rev_story_graph},\"assets\":{rev_assets}}}}}"
        )
        .as_bytes(),
    );
    Ok(true)
}

fn append_episodes_array_json(conn: &Connection, out: &mut Vec<u8>) -> StoreResult<()> {
    let mut stmt = conn
        .prepare_cached(
            "SELECT id, project_id, canvas_id, name, order_rank, display_no, created_at, updated_at, epoch, revision, settings_policy_json, creation_profile_json, team_profile_override_json
             FROM episodes ORDER BY order_rank ASC, id ASC",
        )
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "读取分集列表失败"))?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, i64>(4)?,
                r.get::<_, Option<i64>>(5)?,
                r.get::<_, i64>(6)?,
                r.get::<_, i64>(7)?,
                r.get::<_, i64>(8)?,
                r.get::<_, i64>(9)?,
                r.get::<_, String>(10)?,
                r.get::<_, Option<String>>(11)?,
                r.get::<_, Option<String>>(12)?,
            ))
        })
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "遍历分集列表失败"))?;
    out.push(b'[');
    let mut first = true;
    for entry in rows {
        let (
            id,
            project_id,
            canvas_id,
            name,
            order_rank,
            display_no,
            created_at,
            updated_at,
            epoch,
            revision,
            settings_policy_json,
            creation_profile_json,
            team_profile_override_json,
        ) = entry.map_err(|error| ProjectStoreError::from_sqlite(&error, "解析分集记录失败"))?;
        if !first {
            out.push(b',');
        }
        first = false;
        out.extend_from_slice(b"{\"id\":");
        append_json_string(out, &id)?;
        out.extend_from_slice(b",\"projectId\":");
        append_json_string(out, &project_id)?;
        out.extend_from_slice(b",\"canvasId\":");
        append_json_string(out, &canvas_id)?;
        out.extend_from_slice(b",\"name\":");
        append_json_string(out, &name)?;
        out.extend_from_slice(format!(",\"orderRank\":{order_rank}").as_bytes());
        if let Some(no) = display_no {
            out.extend_from_slice(format!(",\"displayNo\":{no}").as_bytes());
        }
        out.extend_from_slice(
            format!(",\"createdAt\":{created_at},\"updatedAt\":{updated_at},\"epoch\":{epoch},\"revision\":{revision},\"settingsPolicy\":")
                .as_bytes(),
        );
        out.extend_from_slice(settings_policy_json.as_bytes());
        if let Some(raw) = creation_profile_json {
            out.extend_from_slice(b",\"creationProfile\":");
            out.extend_from_slice(raw.as_bytes());
        }
        if let Some(raw) = team_profile_override_json {
            out.extend_from_slice(b",\"teamProfileOverride\":");
            out.extend_from_slice(raw.as_bytes());
        }
        out.push(b'}');
    }
    out.push(b']');
    Ok(())
}

fn append_episode_content_json(
    conn: &Connection,
    episode_id: &str,
    out: &mut Vec<u8>,
) -> StoreResult<bool> {
    let row: Option<(
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        i64,
        String,
    )> = conn
        .query_row(
            "SELECT outline, script, script_file_json, creative_json, asset_roster_json, revision, storage_root_ref
             FROM episode_contents WHERE episode_id = ?1",
            params![episode_id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                ))
            },
        )
        .optional()
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "读取分集内容失败"))?;

    let Some((outline, script, script_file_json, creative_json, asset_roster_json, revision, storage_root_ref)) =
        row
    else {
        return Ok(false);
    };

    out.extend_from_slice(b"{\"episodeId\":");
    append_json_string(out, episode_id)?;
    if let Some(text) = outline {
        out.extend_from_slice(b",\"outline\":");
        append_json_string(out, &text)?;
    }
    if let Some(text) = script {
        out.extend_from_slice(b",\"script\":");
        append_json_string(out, &text)?;
    }
    if let Some(raw) = script_file_json {
        out.extend_from_slice(b",\"scriptFile\":");
        out.extend_from_slice(raw.as_bytes());
    }
    if let Some(raw) = creative_json {
        out.extend_from_slice(b",\"creative\":");
        out.extend_from_slice(raw.as_bytes());
    }
    if let Some(raw) = asset_roster_json {
        out.extend_from_slice(b",\"assetRoster\":");
        out.extend_from_slice(raw.as_bytes());
    }
    out.extend_from_slice(format!(",\"revision\":{revision},\"storageRootRef\":").as_bytes());
    append_json_string(out, &storage_root_ref)?;
    out.push(b'}');
    Ok(true)
}

fn append_canvas_metas_json(conn: &Connection, out: &mut Vec<u8>) -> StoreResult<()> {
    let mut stmt = conn
        .prepare_cached(
            "SELECT id, project_id, episode_id, storage_root_ref, epoch, revision, revision_scope
             FROM canvases ORDER BY id ASC",
        )
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "读取画布摘要失败"))?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, i64>(4)?,
                r.get::<_, i64>(5)?,
                r.get::<_, String>(6)?,
            ))
        })
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "遍历画布摘要失败"))?;
    out.push(b'[');
    let mut first = true;
    for entry in rows {
        let (id, project_id, episode_id, storage_root_ref, epoch, revision, revision_scope) =
            entry.map_err(|error| ProjectStoreError::from_sqlite(&error, "解析画布摘要失败"))?;
        if !first {
            out.push(b',');
        }
        first = false;
        out.extend_from_slice(b"{\"id\":");
        append_json_string(out, &id)?;
        out.extend_from_slice(b",\"projectId\":");
        append_json_string(out, &project_id)?;
        out.extend_from_slice(b",\"episodeId\":");
        append_optional_json_string(out, episode_id.as_deref())?;
        out.extend_from_slice(b",\"storageRootRef\":");
        append_json_string(out, &storage_root_ref)?;
        out.extend_from_slice(
            format!(",\"epoch\":{epoch},\"revision\":{revision},\"revisionScope\":").as_bytes(),
        );
        append_json_string(out, &revision_scope)?;
        out.push(b'}');
    }
    out.push(b']');
    Ok(())
}

/// 一次快照同时核对会话、消息主键和分配序号的基线，不受历史分页上限影响。
fn chat_media_snapshot(
    conn: &Connection,
    conversation_id: &str,
    message_ids: &[String],
) -> StoreResult<Vec<u8>> {
    validate_id_string(conversation_id, "conversationId")?;
    if message_ids.len() > 512 {
        return Err(ProjectStoreError::invalid_input("媒体消息查询数量超过上限"));
    }
    // 非活动项目在核对登记身份时已开启只读事务，避免嵌套开启第二个事务。
    let _snapshot = conn
        .is_autocommit()
        .then(|| conn.unchecked_transaction())
        .transpose()
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "读取媒体对话快照失败"))?;
    let revision = read_meta(conn)?.change_revision;
    let invalid = || ProjectStoreError::corrupt("媒体对话记录与持久身份不一致", None);
    let conversation: Option<(String, Option<i64>, String)> = conn
        .query_row(
            "SELECT scope_id, deleted_at, payload_json FROM chat_conversations WHERE id = ?1",
            params![conversation_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "读取媒体会话失败"))?;
    let conversation = match conversation {
        Some((scope, deleted, payload)) => {
            let record: serde_json::Value =
                serde_json::from_str(&payload).map_err(|_| invalid())?;
            if record["id"] != conversation_id
                || record["projectId"] != scope
                || record["deletedAt"].as_i64() != deleted
            {
                return Err(invalid());
            }
            record
        }
        None => serde_json::Value::Null,
    };
    let (max_sequence, count): (i64, i64) = conn.query_row(
        "SELECT COALESCE(MAX(sequence), -1), COUNT(*) FROM chat_messages WHERE conversation_id = ?1",
        params![conversation_id], |row| Ok((row.get(0)?, row.get(1)?)),
    ).map_err(|error| ProjectStoreError::from_sqlite(&error, "读取媒体对话序号失败"))?;
    let mut out = serde_json::to_vec(&serde_json::json!({
        "conversation": conversation, "maxSequence": max_sequence, "messageCount": count,
        "changeRevision": revision,
    }))
    .map_err(|_| invalid())?;
    out.pop();
    out.extend_from_slice(b",\"messages\":[");
    // 按主键跨会话读取，让调用方能拒绝同一 ID 已属于其它会话的写入。
    let mut stmt = conn
        .prepare_cached(
            "SELECT conversation_id, sequence, payload_json FROM chat_messages WHERE id = ?1",
        )
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "准备查询媒体消息失败"))?;
    let mut first = true;
    for id in message_ids {
        validate_id_string(id, "messageId")?;
        let row: Option<(String, i64, String)> = stmt
            .query_row(params![id], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })
            .optional()
            .map_err(|error| ProjectStoreError::from_sqlite(&error, "读取媒体消息失败"))?;
        if let Some((owner, sequence, payload)) = row {
            if out.len() + payload.len() + 3 > super::transport::MAX_IPC_PAYLOAD_BYTES {
                return Err(ProjectStoreError::invalid_input("媒体消息内容超过传输上限"));
            }
            let record: serde_json::Value =
                serde_json::from_str(&payload).map_err(|_| invalid())?;
            if record["id"] != *id
                || record["conversationId"] != owner
                || record["sequence"] != sequence
            {
                return Err(invalid());
            }
            if !first {
                out.push(b',');
            }
            first = false;
            out.extend_from_slice(payload.as_bytes());
        }
    }
    out.extend_from_slice(b"]}");
    Ok(out)
}

/// 按画布和节点主键取生成输入，仅依赖连线的指纹需要有序入边和源节点。
fn read_media_canvas_inputs(
    conn: &Connection,
    canvas_id: &str,
    node_id: &str,
    node_ids: &[String],
    include_incoming: bool,
) -> StoreResult<Vec<u8>> {
    validate_id_string(canvas_id, "canvasId")?;
    validate_id_string(node_id, "nodeId")?;
    if node_ids.len() > 512 {
        return Err(ProjectStoreError::invalid_input("媒体输入查询数量超过上限"));
    }
    let mut ids = std::collections::BTreeSet::from([node_id.to_owned()]);
    for id in node_ids {
        validate_id_string(id, "nodeId")?;
        ids.insert(id.clone());
    }
    let read_error = |error| ProjectStoreError::from_sqlite(&error, "读取媒体输入失败");
    let _snapshot = conn
        .is_autocommit()
        .then(|| conn.unchecked_transaction())
        .transpose()
        .map_err(read_error)?;
    let meta: Option<(i64, i64, String)> = conn
        .query_row(
            "SELECT epoch, revision, CASE WHEN ?2 THEN edge_order_json ELSE '[]' END
             FROM canvases WHERE id = ?1",
            params![canvas_id, include_incoming],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(read_error)?;
    let Some((epoch, revision, order)) = meta else {
        return Ok(b"null".to_vec());
    };
    let mut edges = HashMap::new();
    if include_incoming {
        let mut stmt = conn.prepare_cached(
            "SELECT edge_id, payload_json, json_extract(payload_json, '$.source')
             FROM canvas_edges WHERE canvas_id = ?1 AND json_extract(payload_json, '$.target') = ?2",
        ).map_err(read_error)?;
        let mut rows = stmt
            .query(params![canvas_id, node_id])
            .map_err(read_error)?;
        while let Some(row) = rows.next().map_err(read_error)? {
            edges.insert(
                row.get(0).map_err(read_error)?,
                row.get(1).map_err(read_error)?,
            );
            ids.insert(row.get(2).map_err(read_error)?);
        }
    }
    let mut out = format!(r#"{{"epoch":{epoch},"revision":{revision},"nodes":["#).into_bytes();
    let mut stmt = conn
        .prepare_cached(
            "SELECT payload_json, json_extract(payload_json, '$.id')
         FROM canvas_nodes WHERE canvas_id = ?1 AND node_id = ?2",
        )
        .map_err(read_error)?;
    let mut first = true;
    for id in ids {
        let row: Option<(String, String)> = stmt
            .query_row(params![canvas_id, id], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()
            .map_err(read_error)?;
        if let Some((payload, key)) = row {
            if key != id {
                return Err(ProjectStoreError::corrupt("媒体节点与持久身份不一致", None));
            }
            if !first {
                out.push(b',');
            }
            first = false;
            out.extend_from_slice(payload.as_bytes());
        }
    }
    out.extend_from_slice(br#"],"edges":"#);
    append_raw_json_array(&mut out, &order_raw_rows(&order, edges));
    out.push(b'}');
    Ok(out)
}

/// 直接从 SQLite 借用每行的 payload_json，避免把整页正文复制到中间数组。
fn append_page_rows(out: &mut Vec<u8>, mut rows: rusqlite::Rows<'_>) -> StoreResult<()> {
    let read_error = |error| ProjectStoreError::from_sqlite(&error, "读取分页记录失败");
    out.push(b'[');
    let mut first = true;
    while let Some(row) = rows.next().map_err(read_error)? {
        let rusqlite::types::ValueRef::Text(payload) = row.get_ref(0).map_err(read_error)? else {
            return Err(ProjectStoreError::corrupt("分页记录格式无效", None));
        };
        if !first {
            out.push(b',');
        }
        if out.len() + payload.len() + 2 > super::transport::MAX_IPC_PAYLOAD_BYTES {
            return Err(ProjectStoreError::invalid_input("分页结果超过传输上限"));
        }
        out.extend_from_slice(payload);
        first = false;
    }
    out.push(b']');
    Ok(())
}

fn chat_message_page(
    conn: &Connection,
    conversation_id: &str,
    before: Option<&ChatMessageCursor>,
    offset: i64,
    limit: i64,
) -> StoreResult<Vec<u8>> {
    validate_id_string(conversation_id, "conversationId")?;
    if let Some(cursor) = before {
        validate_id_string(&cursor.id, "before.id")?;
    }
    // 只读项目可能已有事务。总数和正文必须来自同一快照。
    let _snapshot = conn
        .is_autocommit()
        .then(|| conn.unchecked_transaction())
        .transpose()
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "读取会话分页快照失败"))?;
    let sequence = before.map_or(i64::MAX, |cursor| cursor.sequence);
    let id = before.map(|cursor| cursor.id.as_str());
    // 旧消息可同序号，复合边界与 IndexedDB 倒序游标保持一致。
    let total: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM chat_messages
             WHERE conversation_id = ?1 AND sequence BETWEEN 0 AND ?2
               AND (sequence < ?2 OR ?3 IS NULL OR id < ?3)",
            params![conversation_id, sequence, id],
            |row| row.get(0),
        )
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "统计会话消息失败"))?;
    let mut out = format!(r#"{{"total":{total},"messages":"#).into_bytes();
    if limit <= 0 || offset >= total {
        out.extend_from_slice(b"[]}");
        return Ok(out);
    }
    let mut stmt = conn
        .prepare_cached(
            "SELECT payload_json FROM chat_messages
             WHERE conversation_id = ?1 AND sequence BETWEEN 0 AND ?2
               AND (sequence < ?2 OR ?3 IS NULL OR id < ?3)
             ORDER BY sequence DESC, id DESC LIMIT ?4 OFFSET ?5",
        )
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "准备会话分页失败"))?;
    let rows = stmt
        .query(params![
            conversation_id,
            sequence,
            id,
            limit.min(MAX_PAGE_LIMIT),
            offset.max(0)
        ])
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "查询会话分页失败"))?;
    append_page_rows(&mut out, rows)?;
    out.push(b'}');
    Ok(out)
}

/// 统一读取入口，直接组装 UTF-8 JSON 字节流，跳过 Rust 侧大对象反序列化。
pub(crate) fn execute_read_query(
    conn: &Connection,
    query: &ProjectReadQuery,
) -> StoreResult<Vec<u8>> {
    let mut out = Vec::with_capacity(4096);
    match query {
        ProjectReadQuery::Meta => {
            let meta = read_meta(conn)?;
            return serde_json::to_vec(&meta)
                .map_err(|_| ProjectStoreError::internal("序列化元数据失败"));
        }
        ProjectReadQuery::ProjectOverview => {
            let meta = read_meta(conn)?;
            let meta_bytes = serde_json::to_vec(&meta)
                .map_err(|_| ProjectStoreError::internal("序列化元数据失败"))?;
            out.extend_from_slice(b"{\"meta\":");
            out.extend_from_slice(&meta_bytes);
            out.extend_from_slice(b",\"project\":");
            if !append_project_root_json(conn, &mut out)? {
                out.extend_from_slice(b"null");
            }
            out.extend_from_slice(b",\"episodes\":");
            append_episodes_array_json(conn, &mut out)?;
            out.extend_from_slice(b",\"canvases\":");
            append_canvas_metas_json(conn, &mut out)?;
            out.push(b'}');
        }
        ProjectReadQuery::ProjectContent => {
            if !append_project_content_json(conn, &mut out)? {
                out.extend_from_slice(b"null");
            }
        }
        ProjectReadQuery::EpisodeContent { episode_id } => {
            validate_id_string(episode_id, "episodeId")?;
            if !append_episode_content_json(conn, episode_id, &mut out)? {
                out.extend_from_slice(b"null");
            }
        }
        ProjectReadQuery::CanvasMeta { canvas_id } => {
            validate_id_string(canvas_id, "canvasId")?;
            let row: Option<(String, Option<String>, String, i64, i64, String)> = conn
                .query_row(
                    "SELECT project_id, episode_id, storage_root_ref, epoch, revision, revision_scope FROM canvases WHERE id = ?1",
                    params![canvas_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
                )
                .optional()
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "读取画布元数据失败"))?;
            match row {
                Some((project_id, episode_id, storage_root_ref, epoch, revision, revision_scope)) => {
                    out.extend_from_slice(b"{\"id\":");
                    append_json_string(&mut out, canvas_id)?;
                    out.extend_from_slice(b",\"projectId\":");
                    append_json_string(&mut out, &project_id)?;
                    out.extend_from_slice(b",\"episodeId\":");
                    append_optional_json_string(&mut out, episode_id.as_deref())?;
                    out.extend_from_slice(b",\"storageRootRef\":");
                    append_json_string(&mut out, &storage_root_ref)?;
                    out.extend_from_slice(
                        format!(",\"epoch\":{epoch},\"revision\":{revision},\"revisionScope\":")
                            .as_bytes(),
                    );
                    append_json_string(&mut out, &revision_scope)?;
                    out.push(b'}');
                }
                None => out.extend_from_slice(b"null"),
            }
        }
        ProjectReadQuery::CanvasFull { canvas_id } => {
            validate_id_string(canvas_id, "canvasId")?;
            if !append_canvas_full_json(conn, canvas_id, &mut out)? {
                out.extend_from_slice(b"null");
            }
        }
        ProjectReadQuery::MediaCanvasInputs {
            canvas_id,
            node_id,
            node_ids,
            include_incoming,
        } => return read_media_canvas_inputs(conn, canvas_id, node_id, node_ids, *include_incoming),
        ProjectReadQuery::RetiredIds => {
            let mut stmt = conn
                .prepare_cached("SELECT payload_json FROM retired_ids ORDER BY id ASC")
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "读取退役身份失败"))?;
            let items: Vec<String> = stmt
                .query_map([], |r| r.get(0))
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "遍历退役身份失败"))?
                .collect::<Result<_, _>>()
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "解析退役身份失败"))?;
            append_raw_json_array(&mut out, &items);
        }
        ProjectReadQuery::ExchangeQuery {
            record_key,
            page_after,
            kind,
            status,
            canvas_id,
            node_id,
            conversation_id,
            message_id,
            prefix,
        } => {
            let mut items = Vec::new();
            if let Some(key) = record_key {
                if let Some(payload) = conn
                    .query_row(
                        "SELECT payload_json FROM exchange_records WHERE record_key = ?1
                         AND (?2 IS NULL OR record_key > ?2)",
                        params![key, page_after],
                        |r| r.get::<_, String>(0),
                    )
                    .optional()
                    .map_err(|error| ProjectStoreError::from_sqlite(&error, "读取交换记录失败"))?
                {
                    items.push(payload);
                }
            } else {
                let mut stmt = conn
                    .prepare_cached(
                        "SELECT record_key, payload_json FROM exchange_records
                         WHERE (?1 IS NULL OR kind = ?1)
                           AND (?2 IS NULL OR status = ?2)
                           AND (?3 IS NULL OR canvas_id = ?3)
                           AND (?4 IS NULL OR node_id = ?4)
                           AND (?5 IS NULL OR conversation_id = ?5)
                           AND (?6 IS NULL OR message_id = ?6)
                           AND record_key >= COALESCE(?7, '')
                           AND (?7 IS NULL OR record_key > ?7)
                         ORDER BY record_key ASC",
                    )
                    .map_err(|error| ProjectStoreError::from_sqlite(&error, "查询交换记录失败"))?;
                let rows = stmt
                    .query_map(
                        params![
                            kind,
                            status,
                            canvas_id,
                            node_id,
                            conversation_id,
                            message_id,
                            page_after
                        ],
                        |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                    )
                    .map_err(|error| ProjectStoreError::from_sqlite(&error, "遍历交换记录失败"))?;
                let mut page_bytes = 2; // JSON 数组的括号
                for entry in rows {
                    let (key, payload) = entry.map_err(|error| {
                        ProjectStoreError::from_sqlite(&error, "解析交换记录失败")
                    })?;
                    if let Some(pref) = prefix {
                        if !key.starts_with(pref.as_str()) {
                            continue;
                        }
                    }
                    if page_after.is_some() {
                        page_bytes += payload.len() + usize::from(!items.is_empty());
                        if !items.is_empty() && page_bytes > MAX_EXCHANGE_PAGE_BYTES {
                            break;
                        }
                    }
                    items.push(payload);
                    if page_after.is_some() && items.len() >= MAX_EXCHANGE_PAGE_ROWS {
                        break;
                    }
                }
            }
            append_raw_json_array(&mut out, &items);
        }
        ProjectReadQuery::TransferJournalQuery {
            operation_id,
            kind,
            mode,
            phase,
        } => {
            let mut items = Vec::new();
            if let Some(op_id) = operation_id {
                if let Some(payload) = conn
                    .query_row(
                        "SELECT payload_json FROM transfer_journal WHERE operation_id = ?1",
                        params![op_id],
                        |r| r.get::<_, String>(0),
                    )
                    .optional()
                    .map_err(|error| ProjectStoreError::from_sqlite(&error, "读取传输日志失败"))?
                {
                    items.push(payload);
                }
            } else {
                let mut stmt = conn
                    .prepare_cached(
                        "SELECT payload_json FROM transfer_journal
                         WHERE (?1 IS NULL OR kind = ?1)
                           AND (?2 IS NULL OR mode = ?2)
                           AND (?3 IS NULL OR phase = ?3)
                         ORDER BY operation_id ASC",
                    )
                    .map_err(|error| ProjectStoreError::from_sqlite(&error, "查询传输日志失败"))?;
                let rows = stmt
                    .query_map(params![kind, mode, phase], |r| r.get::<_, String>(0))
                    .map_err(|error| ProjectStoreError::from_sqlite(&error, "遍历传输日志失败"))?;
                for entry in rows {
                    items.push(
                        entry.map_err(|error| {
                            ProjectStoreError::from_sqlite(&error, "解析传输日志失败")
                        })?,
                    );
                }
            }
            append_raw_json_array(&mut out, &items);
        }
        ProjectReadQuery::ChatMediaSnapshot {
            conversation_id,
            message_ids,
        } => return chat_media_snapshot(conn, conversation_id, message_ids),
        ProjectReadQuery::ChatConversations {
            scope_id,
            include_deleted,
        } => {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT payload_json FROM chat_conversations
                     WHERE (?1 IS NULL OR scope_id = ?1)
                       AND (?2 = 1 OR deleted_at IS NULL)
                     ORDER BY pinned DESC, updated_at DESC",
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "查询项目会话失败"))?;
            let items: Vec<String> = stmt
                .query_map(params![scope_id, i64::from(*include_deleted)], |r| r.get(0))
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "遍历项目会话失败"))?
                .collect::<Result<_, _>>()
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "解析项目会话失败"))?;
            append_raw_json_array(&mut out, &items);
        }
        ProjectReadQuery::ChatMessages {
            conversation_id,
            after_sequence,
            limit,
        } => {
            validate_id_string(conversation_id, "conversationId")?;
            let capped = limit
                .unwrap_or(DEFAULT_PAGE_LIMIT)
                .clamp(1, MAX_PAGE_LIMIT);
            let after = after_sequence.unwrap_or(-1);
            let mut stmt = conn
                .prepare_cached(
                    "SELECT payload_json FROM chat_messages
                     WHERE conversation_id = ?1 AND sequence > ?2
                     ORDER BY sequence ASC
                     LIMIT ?3",
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "查询会话消息失败"))?;
            let items: Vec<String> = stmt
                .query_map(params![conversation_id, after, capped], |r| r.get(0))
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "遍历会话消息失败"))?
                .collect::<Result<_, _>>()
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "解析会话消息失败"))?;
            append_raw_json_array(&mut out, &items);
        }
        ProjectReadQuery::ChatMessagePage {
            conversation_id,
            before,
            offset,
            limit,
        } => return chat_message_page(conn, conversation_id, before.as_ref(), *offset, *limit),
        ProjectReadQuery::AgentTasks {
            scope_id,
            conversation_id,
            status,
        } => {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT payload_json FROM agent_tasks
                     WHERE (?1 IS NULL OR scope_id = ?1)
                       AND (?2 IS NULL OR conversation_id = ?2)
                       AND (?3 IS NULL OR status = ?3)
                     ORDER BY updated_at DESC",
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "查询助手任务失败"))?;
            let items: Vec<String> = stmt
                .query_map(params![scope_id, conversation_id, status], |r| r.get(0))
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "遍历助手任务失败"))?
                .collect::<Result<_, _>>()
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "解析助手任务失败"))?;
            append_raw_json_array(&mut out, &items);
        }
        ProjectReadQuery::ProjectMemories { conversation_id } => {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT payload_json FROM project_memories
                     WHERE (?1 IS NULL OR conversation_id = ?1)
                     ORDER BY updated_at DESC",
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "查询项目记忆失败"))?;
            let items: Vec<String> = stmt
                .query_map(params![conversation_id], |r| r.get(0))
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "遍历项目记忆失败"))?
                .collect::<Result<_, _>>()
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "解析项目记忆失败"))?;
            append_raw_json_array(&mut out, &items);
        }
        ProjectReadQuery::VideoEditorProjects { canvas_id, node_id } => {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT payload_json FROM video_editor_projects
                     WHERE (?1 IS NULL OR canvas_id = ?1)
                       AND (?2 IS NULL OR node_id = ?2)
                     ORDER BY updated_at DESC",
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "查询剪辑工程失败"))?;
            let items: Vec<String> = stmt
                .query_map(params![canvas_id, node_id], |r| r.get(0))
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "遍历剪辑工程失败"))?
                .collect::<Result<_, _>>()
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "解析剪辑工程失败"))?;
            append_raw_json_array(&mut out, &items);
        }
        ProjectReadQuery::OutputHistory {
            canvas_id,
            node_id,
            before_timestamp,
            limit,
        } => {
            let capped = limit
                .unwrap_or(DEFAULT_PAGE_LIMIT)
                .clamp(1, MAX_PAGE_LIMIT);
            let mut stmt = conn
                .prepare_cached(
                    "SELECT payload_json FROM output_history
                     WHERE (?1 IS NULL OR canvas_id = ?1)
                       AND (?2 IS NULL OR node_id = ?2)
                       AND (?3 IS NULL OR timestamp < ?3)
                     ORDER BY timestamp DESC, id DESC
                     LIMIT ?4",
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "查询输出历史失败"))?;
            let items: Vec<String> = stmt
                .query_map(params![canvas_id, node_id, before_timestamp, capped], |r| {
                    r.get(0)
                })
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "遍历输出历史失败"))?
                .collect::<Result<_, _>>()
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "解析输出历史失败"))?;
            append_raw_json_array(&mut out, &items);
        }
        ProjectReadQuery::OutputHistoryPage {
            canvas_id,
            node_id,
            before,
            limit,
        } => {
            validate_id_string(canvas_id, "canvasId")?;
            if let Some(cursor) = before {
                validate_id_string(&cursor.id, "before.id")?;
            }
            // 使用等值条件定位画布或节点，时间相同的记录继续按主键翻页。
            let sql = if let Some(node) = node_id {
                validate_id_string(node, "nodeId")?;
                "SELECT payload_json FROM output_history
                 WHERE node_id = ?5 AND canvas_id = ?1 AND timestamp <= ?2
                   AND (timestamp < ?2 OR ?3 IS NULL OR id < ?3)
                 ORDER BY timestamp DESC, id DESC LIMIT ?4"
            } else {
                "SELECT payload_json FROM output_history
                 WHERE canvas_id = ?1 AND timestamp <= ?2
                   AND (timestamp < ?2 OR ?3 IS NULL OR id < ?3)
                 ORDER BY timestamp DESC, id DESC LIMIT ?4"
            };
            let timestamp = before.as_ref().map_or(i64::MAX, |cursor| cursor.timestamp);
            let id = before.as_ref().map(|cursor| cursor.id.as_str());
            let size = (*limit).clamp(0, MAX_PAGE_LIMIT);
            let mut stmt = conn
                .prepare_cached(sql)
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "准备输出历史分页失败"))?;
            let rows = match node_id {
                Some(node) => stmt.query(params![canvas_id, timestamp, id, size, node]),
                None => stmt.query(params![canvas_id, timestamp, id, size]),
            }
            .map_err(|error| ProjectStoreError::from_sqlite(&error, "查询输出历史分页失败"))?;
            append_page_rows(&mut out, rows)?;
        }
        ProjectReadQuery::OutputHistoryCount { canvas_id } => {
            validate_id_string(canvas_id, "canvasId")?;
            let total: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM output_history WHERE canvas_id = ?1",
                    params![canvas_id],
                    |row| row.get(0),
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "统计输出历史失败"))?;
            return Ok(total.to_string().into_bytes());
        }
        ProjectReadQuery::VisualDescriptions { fingerprint } => {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT payload_json FROM visual_descriptions
                     WHERE (?1 IS NULL OR fingerprint = ?1)
                     ORDER BY updated_at DESC",
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "查询视觉描述失败"))?;
            let items: Vec<String> = stmt
                .query_map(params![fingerprint], |r| r.get(0))
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "遍历视觉描述失败"))?
                .collect::<Result<_, _>>()
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "解析视觉描述失败"))?;
            append_raw_json_array(&mut out, &items);
        }
        ProjectReadQuery::ProjectAssets {
            root_ref,
            relative_path,
            fingerprint,
        } => {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT asset_id, root_ref, relative_path, fingerprint, meta_json FROM project_assets
                     WHERE (?1 IS NULL OR root_ref = ?1)
                       AND (?2 IS NULL OR relative_path = ?2)
                       AND (?3 IS NULL OR fingerprint = ?3)
                     ORDER BY relative_path ASC",
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "查询项目素材索引失败"))?;
            let rows = stmt
                .query_map(params![root_ref, relative_path, fingerprint], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, Option<String>>(3)?,
                        r.get::<_, String>(4)?,
                    ))
                })
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "遍历项目素材索引失败"))?;
            out.push(b'[');
            let mut first = true;
            for entry in rows {
                let (asset_id, r_ref, rel_path, fp, meta_json) = entry.map_err(|error| {
                    ProjectStoreError::from_sqlite(&error, "解析项目素材索引失败")
                })?;
                if !first {
                    out.push(b',');
                }
                first = false;
                out.extend_from_slice(b"{\"assetId\":");
                append_json_string(&mut out, &asset_id)?;
                out.extend_from_slice(b",\"rootRef\":");
                append_json_string(&mut out, &r_ref)?;
                out.extend_from_slice(b",\"relativePath\":");
                append_json_string(&mut out, &rel_path)?;
                out.extend_from_slice(b",\"fingerprint\":");
                append_optional_json_string(&mut out, fp.as_deref())?;
                out.extend_from_slice(b",\"meta\":");
                append_optional_raw_json(&mut out, Some(&meta_json));
                out.push(b'}');
            }
            out.push(b']');
        }
        ProjectReadQuery::ProjectKv {
            key,
            category,
            prefix,
        } => {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT key, category, payload_json FROM project_kv
                     WHERE (?1 IS NULL OR key = ?1)
                       AND (?2 IS NULL OR category = ?2)
                     ORDER BY key ASC",
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "查询项目键值数据失败"))?;
            let rows = stmt
                .query_map(params![key, category], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                    ))
                })
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "遍历项目键值数据失败"))?;
            out.push(b'[');
            let mut first = true;
            for entry in rows {
                let (k, cat, payload) = entry.map_err(|error| {
                    ProjectStoreError::from_sqlite(&error, "解析项目键值数据失败")
                })?;
                if let Some(pref) = prefix {
                    if !k.starts_with(pref.as_str()) {
                        continue;
                    }
                }
                if !first {
                    out.push(b',');
                }
                first = false;
                out.extend_from_slice(b"{\"key\":");
                append_json_string(&mut out, &k)?;
                out.extend_from_slice(b",\"category\":");
                append_json_string(&mut out, &cat)?;
                out.extend_from_slice(b",\"payload\":");
                out.extend_from_slice(payload.as_bytes());
                out.push(b'}');
            }
            out.push(b']');
        }
        ProjectReadQuery::FullCapture => {
            let meta = read_meta(conn)?;
            let meta_bytes = serde_json::to_vec(&meta)
                .map_err(|_| ProjectStoreError::internal("序列化元数据失败"))?;
            out.extend_from_slice(b"{\"meta\":");
            out.extend_from_slice(&meta_bytes);
            out.extend_from_slice(b",\"project\":");
            if !append_project_root_json(conn, &mut out)? {
                out.extend_from_slice(b"null");
            }
            out.extend_from_slice(b",\"content\":");
            if !append_project_content_json(conn, &mut out)? {
                out.extend_from_slice(b"null");
            }
            out.extend_from_slice(b",\"episodes\":");
            append_episodes_array_json(conn, &mut out)?;

            let episode_ids: Vec<String> = {
                let mut stmt = conn
                    .prepare_cached("SELECT episode_id FROM episode_contents ORDER BY episode_id ASC")
                    .map_err(|error| ProjectStoreError::from_sqlite(&error, "读取分集内容主键失败"))?;
                let collected = stmt
                    .query_map([], |r| r.get(0))
                    .map_err(|error| ProjectStoreError::from_sqlite(&error, "遍历分集内容主键失败"))?
                    .collect::<Result<_, _>>()
                    .map_err(|error| ProjectStoreError::from_sqlite(&error, "解析分集内容主键失败"))?;
                collected
            };
            out.extend_from_slice(b",\"episodeContents\":[");
            let mut first = true;
            for eid in &episode_ids {
                if !first {
                    out.push(b',');
                }
                first = false;
                let _ = append_episode_content_json(conn, eid, &mut out)?;
            }
            out.push(b']');

            let canvas_ids: Vec<String> = {
                let mut stmt = conn
                    .prepare_cached("SELECT id FROM canvases ORDER BY id ASC")
                    .map_err(|error| ProjectStoreError::from_sqlite(&error, "读取画布主键失败"))?;
                let collected = stmt
                    .query_map([], |r| r.get(0))
                    .map_err(|error| ProjectStoreError::from_sqlite(&error, "遍历画布主键失败"))?
                    .collect::<Result<_, _>>()
                    .map_err(|error| ProjectStoreError::from_sqlite(&error, "解析画布主键失败"))?;
                collected
            };
            out.extend_from_slice(b",\"canvases\":[");
            let mut first = true;
            for cid in &canvas_ids {
                if !first {
                    out.push(b',');
                }
                first = false;
                let _ = append_canvas_full_json(conn, cid, &mut out)?;
            }
            out.push(b']');
            out.push(b'}');
        }
    }
    Ok(out)
}

/// 单事务原子提交入口，支持全项目 revision CAS、画布 revision/epoch CAS 与 600 节点行级增量。
pub(crate) fn commit_batch(
    conn: &mut Connection,
    project_id: &str,
    batch: ProjectCommitBatch,
) -> StoreResult<CommitReceipt> {
    commit_checked_batch(conn, project_id, batch, CommitMode::Regular)
}

enum CommitMode {
    Regular,
    Materializing,
    LateReceipt,
}

pub(super) fn commit_session_batch(
    conn: &mut Connection,
    project_id: &str,
    batch: ProjectCommitBatch,
    materializing: bool,
) -> StoreResult<CommitReceipt> {
    let mode = if materializing { CommitMode::Materializing } else { CommitMode::Regular };
    commit_checked_batch(conn, project_id, batch, mode)
}

pub(crate) fn commit_late_media_receipt(
    conn: &mut Connection,
    project_id: &str,
    batch: ProjectCommitBatch,
) -> StoreResult<CommitReceipt> {
    commit_checked_batch(conn, project_id, batch, CommitMode::LateReceipt)
}

/// 迟到结果只能补记原任务。不能凭任意 IPC 载荷在非活动目录创建记录或更换租约。
fn invalid_receipt() -> ProjectStoreError {
    ProjectStoreError::permission_denied("仅允许补记原项目中已有的媒体任务回执")
}

fn receipt_row(conn: &Connection, key: &str, kind: &str) -> StoreResult<serde_json::Value> {
    let payload = conn
        .query_row(
            "SELECT payload_json FROM exchange_records WHERE record_key = ?1 AND kind = ?2",
            params![key, kind],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "读取原媒体回执失败"))?
        .ok_or_else(invalid_receipt)?;
    let row: serde_json::Value = serde_json::from_str(&payload).map_err(|_| invalid_receipt())?;
    if row["projectId"] != key || row["kind"] != kind {
        return Err(invalid_receipt());
    }
    Ok(row)
}

fn receipt_uuid(value: &serde_json::Value) -> StoreResult<&str> {
    value
        .as_str()
        .filter(|v| valid_prefixed_uuid(&format!("id-{v}"), "id"))
        .ok_or_else(invalid_receipt)
}

fn check_receipt_parent(
    conn: &Connection,
    kind: &str,
    row: &serde_json::Value,
    operation: &str,
) -> StoreResult<()> {
    let parent = receipt_row(
        conn,
        &format!("media-task:{operation}"),
        "native-media-task-v1",
    )?;
    receipt_uuid(&parent["lease"])?;
    let scope = if kind == "native-builtin-image-v1" {
        &row["binding"]
    } else {
        row
    };
    if [
        "ownerProjectId",
        "projectEpoch",
        "operationId",
        "canvasId",
        "canvasEpoch",
        "episodeId",
    ]
    .iter()
    .any(|&key| scope[key] != parent[key])
    {
        return Err(invalid_receipt());
    }
    let recovery = &parent["recovery"];
    let matches_parent = match kind {
        "native-builtin-image-v1" => {
            matches!(
                recovery["kind"].as_str(),
                Some("builtin-image" | "builtin-video")
            ) && [
                "nodeId",
                "category",
                "targetNodeType",
                "resultRootRef",
                "namedRootImageLabel",
                "providerConfigId",
                "providerBase",
                "recovery",
            ]
            .iter()
            .all(|&key| scope[key] == parent[key])
        }
        "native-workflow-v1" => {
            let descriptor = &row["descriptor"];
            recovery["kind"] == "workflow"
                && row["nodeId"] == parent["nodeId"]
                && descriptor["connectionId"] == parent["providerConfigId"]
                && descriptor["providerBase"] == parent["providerBase"]
                && descriptor["category"] == parent["category"]
                && ["digest", "workflowId", "modelId", "serverId"]
                    .iter()
                    .all(|&key| descriptor[key] == recovery[key])
        }
        "native-apimart-music-v1" => {
            recovery["kind"] == "builtin-audio"
                && parent["providerConfigId"] == "apimart"
                && parent["submissionKind"] == "async"
                && row["inputFile"]["sha256"] == parent["requestFingerprint"]
        }
        _ => false,
    };
    if !matches_parent {
        return Err(invalid_receipt());
    }
    Ok(())
}

/// 多槽提交收到首个结果后父状态会暂时回到 prepared；只能保留尚未发送的原槽位。
fn partial_media_ack(previous: &serde_json::Value, next: &serde_json::Value) -> StoreResult<bool> {
    let previous = previous.get("apimartImageBatch").unwrap_or(previous);
    let next = next.get("apimartImageBatch").unwrap_or(next);
    let (old, new) = match (previous.get("submissions"), next.get("submissions")) {
        (None, None) => return Ok(false),
        (Some(serde_json::Value::Array(old)), Some(serde_json::Value::Array(new)))
            if old.len() == new.len() =>
        {
            (old, new)
        }
        _ => return Err(invalid_receipt()),
    };
    let mut acknowledged = false;
    let mut still_prepared = false;
    for (before, after) in old.iter().zip(new) {
        let old_state = before["state"].as_str().ok_or_else(invalid_receipt)?;
        let new_state = after["state"].as_str().ok_or_else(invalid_receipt)?;
        let old_tasks = before["taskIds"].as_array().ok_or_else(invalid_receipt)?;
        let tasks = after["taskIds"].as_array().ok_or_else(invalid_receipt)?;
        if before["id"] != after["id"]
            || (new_state == "prepared" && old_state != "prepared")
            || (new_state == "unknown" && old_state != "unknown")
            || (!old_tasks.is_empty() && old_tasks != tasks)
            || (old_tasks.is_empty() && !tasks.is_empty() && old_state != "unknown")
        {
            return Err(invalid_receipt());
        }
        still_prepared |= new_state == "prepared";
        acknowledged |= old_state == "unknown"
            && match new_state {
                "submitted" => {
                    !tasks.is_empty()
                        && tasks
                            .iter()
                            .all(|task| task.as_str().is_some_and(|id| !id.is_empty()))
                }
                "failed" | "not-started" => tasks.is_empty(),
                _ => false,
            };
    }
    Ok(still_prepared && acknowledged)
}

fn check_media_receipt_batch(
    conn: &Connection,
    project_id: &str,
    epoch: i64,
    batch: &ProjectCommitBatch,
) -> StoreResult<()> {
    if batch.expected_project_epoch != Some(epoch)
        || batch.expected_change_revision.is_none()
        || !batch.bump_change_revision
        || batch.update_manifest.is_some()
        || batch.operations.is_empty()
    {
        return Err(invalid_receipt());
    }
    let mut keys = std::collections::HashSet::new();
    let mut partial = std::collections::HashSet::new();
    let mut rechecked = std::collections::HashSet::new();
    for op in &batch.operations {
        let ProjectWriteOp::PutExchangeRecord {
            record_key,
            kind,
            canvas_id,
            node_id,
            status,
            conversation_id,
            message_id,
            payload_json,
        } = op
        else {
            return Err(invalid_receipt());
        };
        if !keys.insert(record_key) || payload_json.len() > MAX_ROW_PAYLOAD_BYTES {
            return Err(invalid_receipt());
        }
        let previous = receipt_row(conn, record_key, kind)?;
        let next: serde_json::Value =
            serde_json::from_str(payload_json).map_err(|_| invalid_receipt())?;
        let scope = if kind == "native-builtin-image-v1" {
            &next["binding"]
        } else {
            &next
        };
        let operation = receipt_uuid(&scope["operationId"])?;
        let (prefix, mutable): (&str, &[&str]) = match kind.as_str() {
            "native-media-task-v1" => (
                "media-task",
                &[
                    "remoteTaskId",
                    "pollContext",
                    "submissionKind",
                    "syncDownload",
                    "localResult",
                    "localResults",
                    "completion",
                    "resultRelativePath",
                    "apimartImageBatch",
                    "lateImageTaskIds",
                ],
            ),
            "native-editor-media-v1" => (
                "editor-task",
                &[
                    "remoteTaskId",
                    "pollContext",
                    "localResults",
                    "completion",
                    "resultPath",
                    "resultDuration",
                ],
            ),
            "native-character-image-v1" => ("character-image-task", &["outputs", "recovery"]),
            "native-workflow-v1" => (
                "workflow-task",
                &["submissions", "tasks", "syncOutputs", "lateTaskIds"],
            ),
            "native-builtin-image-v1" => {
                ("builtin-image-task", &["tasks", "state", "inlineOutputs"])
            }
            "native-apimart-music-v1" => ("apimart-music", &["music", "lyrics"]),
            _ => return Err(invalid_receipt()),
        };
        let expected_key = if prefix == "character-image-task" {
            format!("{prefix}:{project_id}:{operation}")
        } else {
            format!("{prefix}:{operation}")
        };
        let origin = &next["origin"];
        if record_key != &expected_key
            || scope["ownerProjectId"] != project_id
            || scope["projectEpoch"] != epoch
            || canvas_id.as_deref() != scope["canvasId"].as_str()
            || node_id.as_deref()
                != scope["nodeId"]
                    .as_str()
                    .or_else(|| scope["anchorNodeId"].as_str())
            || conversation_id.as_deref() != origin["conversationId"].as_str()
            || message_id.as_deref() != origin["messageId"].as_str()
            || status.as_deref() != next["status"].as_str()
        {
            return Err(invalid_receipt());
        }
        // 除结果、时间和状态以外，租约、输入、绑定和所有未知字段均保持不变。
        let mut fields = previous
            .as_object()
            .ok_or_else(invalid_receipt)?
            .keys()
            .chain(next.as_object().ok_or_else(invalid_receipt)?.keys());
        if fields.any(|name| {
            !matches!(name.as_str(), "revision" | "updatedAt" | "status")
                && !mutable.contains(&name.as_str())
                && previous.get(name) != next.get(name)
        }) {
            return Err(invalid_receipt());
        }
        let revision = previous["revision"].as_u64().ok_or_else(invalid_receipt)?;
        if revision >= 9_007_199_254_740_991
            || (next != previous && next["revision"] != revision + 1)
        {
            return Err(ProjectStoreError::version_conflict("媒体回执版本已变化"));
        }
        if matches!(prefix, "media-task" | "editor-task") {
            receipt_uuid(&next["lease"])?;
        }
        if matches!(prefix, "editor-task" | "apimart-music") {
            receipt_uuid(&next["submissionLease"])?;
        }
        if matches!(
            prefix,
            "workflow-task" | "builtin-image-task" | "apimart-music"
        ) {
            check_receipt_parent(conn, kind, &next, operation)?;
        }
        if matches!(
            prefix,
            "media-task" | "editor-task" | "character-image-task"
        ) {
            let old = previous["status"].as_str().ok_or_else(invalid_receipt)?;
            let new = next["status"].as_str().ok_or_else(invalid_receipt)?;
            if old == "outcome-unknown" && new == "prepared" && prefix == "media-task" {
                rechecked.insert(operation.to_owned());
            } else if old != new
                && (matches!(old, "reviewed" | "delivered" | "failed" | "completed")
                    || !(matches!(new, "submitted" | "outcome-unknown" | "failed")
                        || prefix == "character-image-task" && new == "completed"))
            {
                return Err(invalid_receipt());
            }
        } else if previous.get("status") != next.get("status") {
            return Err(invalid_receipt());
        }
        for stage in ["music", "lyrics"] {
            if previous[stage]["submissionId"] != next[stage]["submissionId"]
                || previous[stage].get("taskId").is_some()
                    && previous[stage]["taskId"] != next[stage]["taskId"]
            {
                return Err(invalid_receipt());
            }
        }
        if previous.get("remoteTaskId").is_some()
            && previous["remoteTaskId"] != next["remoteTaskId"]
            && previous.get("apimartImageBatch").is_none()
        {
            return Err(invalid_receipt());
        }
        if partial_media_ack(&previous, &next)? {
            partial.insert(operation.to_owned());
        }
    }
    if !rechecked.is_subset(&partial) {
        return Err(invalid_receipt());
    }
    Ok(())
}

/// 文件移动期间，只有携带同一份工作凭据的画布投影可以提交。
fn check_named_image_move(
    conn: &Connection, project_id: &str, batch: &ProjectCommitBatch,
) -> StoreResult<()> {
    let nonce = batch.image_move_nonce.as_deref();
    let mut patches = batch.operations.iter().filter_map(|op| match op {
        ProjectWriteOp::PatchCanvasGraph { canvas_id, .. } => Some(canvas_id.as_str()),
        _ => None,
    });
    let canvas = patches.next();
    if canvas.is_none() && nonce.is_none() {
        return Ok(());
    }
    let row: Option<String> = conn.query_row(
        "SELECT payload_json FROM project_kv WHERE key='media-transfer-guard-v1:' || ?1
            AND category='named-image-move'",
        [project_id], |row| row.get(0),
    ).optional().map_err(|e| ProjectStoreError::from_sqlite(&e, "读取图片移动凭据失败"))?;
    let conflict = || ProjectStoreError::version_conflict("图片移动状态已变化，请重新核对画布");
    let Some(json) = row else {
        return if nonce.is_none() { Ok(()) } else { Err(conflict()) };
    };
    let guard: serde_json::Value = serde_json::from_str(&json).map_err(|_| conflict())?;
    let expected = batch.expected_canvas.as_ref().ok_or_else(conflict)?;
    if nonce.is_none_or(str::is_empty)
        || batch.expected_change_revision.is_none()
        || canvas != Some(expected.canvas_id.as_str())
        || patches.next().is_some()
        || guard["version"] != 1 || guard["projectId"] != project_id
        || guard["placement"] != "working" || guard["canvasId"].as_str() != canvas
        || guard["nonce"].as_str() != nonce {
        return Err(conflict());
    }
    let root: String = conn.query_row("SELECT storage_root_ref FROM project_root WHERE id=?1",
        [project_id], |r| r.get(0)).map_err(|_| conflict())?;
    if guard["storageRootRef"] != root { return Err(conflict()); }
    Ok(())
}

const EXPORT_KEY_PREFIX: &str = "native-export-v1:";
const EXPORT_PENDING: &str = "native-export-pending";
const EXPORT_TERMINAL: &str = "native-export-terminal";

pub(crate) fn is_export_journal_batch(batch: &ProjectCommitBatch) -> bool {
    batch.operations.iter().any(|op| match op {
        ProjectWriteOp::PutProjectKv { key, category, .. } => {
            key.starts_with(EXPORT_KEY_PREFIX)
                || matches!(category.as_str(), EXPORT_PENDING | EXPORT_TERMINAL)
        }
        ProjectWriteOp::DeleteProjectKv { key } => key.starts_with(EXPORT_KEY_PREFIX),
        _ => false,
    })
}

fn invalid_export() -> ProjectStoreError {
    ProjectStoreError::invalid_input("invalid-export")
}

fn export_conflict() -> ProjectStoreError {
    ProjectStoreError::version_conflict("export-journal-conflict")
}

/// 由同一 IMMEDIATE 事务核验目录身份、旧状态及回执。调用方不能附带任意交换记录或其他写入。
fn check_export_journal(
    conn: &Connection,
    project_id: &str,
    current_rev: i64,
    batch: &ProjectCommitBatch,
) -> StoreResult<Option<ProjectWriteOp>> {
    use serde_json::{json, Value};
    let [ProjectWriteOp::PutProjectKv { key, category, payload_json }] = batch.operations.as_slice() else {
        return Err(invalid_export());
    };
    if batch.bump_change_revision || batch.expected_canvas.is_some()
        || batch.update_manifest.is_some() || batch.image_move_nonce.is_some()
    {
        return Err(invalid_export());
    }
    validate_json_text(payload_json, "export.payloadJson")?;
    let mut row: Value = serde_json::from_str(payload_json).map_err(|_| invalid_export())?;
    let operation = row["operationId"].as_str().ok_or_else(invalid_export)?;
    let phase = row["phase"].as_str().ok_or_else(invalid_export)?;
    let seq = row["sequence"].as_u64().ok_or_else(invalid_export)?;
    let digest = |value: &Value| value.as_str().is_some_and(|s| {
        s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    });
    let prefix = format!("{EXPORT_KEY_PREFIX}{project_id}:");
    let pending = matches!(phase, "prepared" | "packing" | "published");
    if operation.is_empty() || operation.len() > 128 || operation.starts_with('-')
        || !operation.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        || key != &format!("{prefix}{operation}")
        || category != if pending { EXPORT_PENDING } else { EXPORT_TERMINAL }
        || row["id"] != operation || row["projectId"] != project_id || row["targetProjectId"] != project_id
        || row["kind"] != "project-model-export" || row["schemaVersion"] != 1
        || row["sessionId"] != "native-project" || row["generation"] != 1
        || !row["createdAt"].is_u64() || !row["updatedAt"].is_u64()
        || !row["expectedChangeRevision"].is_u64() || !digest(&row["expectedToken"])
        || row.get("expectedExchange").is_none() || !row["includesHistory"].is_boolean()
    {
        return Err(invalid_export());
    }
    let root: String = conn.query_row(
        "SELECT storage_root_ref FROM project_root WHERE id = ?1", [project_id], |r| r.get(0),
    ).map_err(|_| invalid_export())?;
    let exchange = &row["exchange"];
    let identities = exchange["identities"].as_array().ok_or_else(invalid_export)?;
    if !identities.iter().any(|item| item["kind"] == "project" && item["localId"] == project_id)
        || !identities.iter().any(|item| item["kind"] == "storage-root" && item["localId"] == root)
        || !digest(&row["head"]["revisionId"]) || row["head"] != exchange["localHead"]
        || row["head"] != exchange["bundle"]["head"] || !exchange["published"].is_array()
    {
        return Err(invalid_export());
    }
    let previous: Option<(String, String)> = conn.query_row(
        "SELECT category, payload_json FROM project_kv WHERE key = ?1", [key], |r| Ok((r.get(0)?, r.get(1)?)),
    ).optional().map_err(|e| ProjectStoreError::from_sqlite(&e, "核对项目导出日志失败"))?;
    let adopting = previous.is_none() && row.get("legacyStorageRootRef").is_some();
    if let Some((old_category, payload)) = previous {
        let mut old: Value = serde_json::from_str(&payload).map_err(|_| invalid_export())?;
        let from = old["phase"].as_str().ok_or_else(invalid_export)?;
        if old_category != EXPORT_PENDING || old["sequence"].as_u64().and_then(|n| n.checked_add(1)) != Some(seq)
            || !matches!((from, phase), ("prepared", "packing" | "aborted")
                | ("packing", "published" | "aborted") | ("published", "registered" | "aborted"))
        {
            return Err(export_conflict());
        }
        for field in ["phase", "sequence", "updatedAt"] {
            old[field] = row[field].clone();
        }
        if phase == "published" {
            old["outputRef"] = row["outputRef"].clone();
            old["packageDigest"] = row["packageDigest"].clone();
        }
        if old != row {
            return Err(export_conflict());
        }
    } else if adopting {
        if row["legacyStorageRootRef"] != root || read_meta(conn)?.migrated_from_idb_at.is_none()
            || row["expectedChangeRevision"] != current_rev
            || !matches!((phase, seq), ("prepared", 0) | ("packing", 1) | ("published", 2))
        {
            return Err(export_conflict());
        }
    } else {
        if phase != "prepared" || seq != 0 {
            return Err(export_conflict());
        }
        let pending: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM project_kv WHERE category = ?1 AND instr(key, ?2) = 1)",
            params![EXPORT_PENDING, prefix], |r| r.get(0),
        ).map_err(|e| ProjectStoreError::from_sqlite(&e, "核对待处理导出操作失败"))?;
        if pending {
            return Err(ProjectStoreError::invalid_input("已有待处理的导出操作，请先核对或结束原操作"));
        }
    }
    if phase == "published" || phase == "registered" || (phase == "aborted" && seq == 3) {
        if !digest(&row["packageDigest"]) || !row["outputRef"].as_str().is_some_and(|s| {
            (8..=160).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        }) {
            return Err(invalid_export());
        }
    } else if row.get("packageDigest").is_some() || row.get("outputRef").is_some() {
        return Err(invalid_export());
    }
    if !adopting && matches!(phase, "prepared" | "packing" | "registered") {
        if (phase != "registered" && !batch.require_no_pending_transfer)
            || batch.expected_change_revision != Some(current_rev) || row["expectedChangeRevision"] != current_rev
        {
            return Err(export_conflict());
        }
        let payload: Option<String> = conn.query_row(
            "SELECT payload_json FROM exchange_records WHERE record_key = ?1", [project_id], |r| r.get(0),
        ).optional().map_err(|e| ProjectStoreError::from_sqlite(&e, "核对原项目交换状态失败"))?;
        let stored = match payload {
            None => Value::Null,
            Some(text) => {
                let mut value: Value = serde_json::from_str(&text).map_err(|_| invalid_export())?;
                if value["projectId"] != project_id || !value["exchange"].is_object() {
                    return Err(invalid_export());
                }
                value["exchange"].take()
            }
        };
        if stored != row["expectedExchange"]
            || stored["stateVersion"].as_u64().unwrap_or(0).checked_add(1) != exchange["stateVersion"].as_u64()
            || stored["published"].as_array().map_or(&[][..], Vec::as_slice) != exchange["published"].as_array().ok_or_else(invalid_export)?.as_slice()
            || (!stored.is_null() && stored["lineageId"] != exchange["lineageId"])
        {
            return Err(ProjectStoreError::version_conflict("project-version-conflict"));
        }
    }
    if phase != "registered" {
        return Ok(None);
    }
    // 登记只使用上一条已发布日志内冻结的交换数据和回执，不接收来自 IPC 的独立 exchange 写操作。
    let receipt = json!({
        "operationId": operation, "packageDigest": row["packageDigest"],
        "outputRef": row["outputRef"], "head": row["head"],
    });
    let mut exchange = row["exchange"].take();
    exchange["published"].as_array_mut().ok_or_else(invalid_export)?.push(receipt);
    Ok(Some(ProjectWriteOp::PutExchangeRecord {
        record_key: project_id.to_owned(),
        kind: "native-project-exchange".to_owned(),
        canvas_id: None,
        node_id: None,
        status: None,
        conversation_id: None,
        message_id: None,
        payload_json: json!({ "projectId": project_id, "exchange": exchange }).to_string(),
    }))
}

/// 完成记录只能接续同一项目、同一来源的升级。数据库已完成时可单独重试清单和登记同步。
fn materialization_already_complete(
    conn: &Connection,
    project_id: &str,
    batch: &ProjectCommitBatch,
) -> StoreResult<bool> {
    let invalid = || ProjectStoreError::invalid_input("发布项目需要核对工程版本和迁移完成记录");
    let conflict = || ProjectStoreError::version_conflict("原项目升级来源或完成状态已变化，已停止发布");
    let [ProjectWriteOp::PutProjectKv { key, category, payload_json }] = batch.operations.as_slice() else {
        return Err(invalid());
    };
    if key != "folder-materialization-v1" || category != "migration" || batch.expected_change_revision.is_none() {
        return Err(invalid());
    }
    let next: serde_json::Value = serde_json::from_str(payload_json).map_err(|_| invalid())?;
    let source = &next["source"];
    if next["projectId"] != project_id || next["complete"] != true
        || !(source.is_u64() || source.as_str().is_some_and(|value| !value.trim().is_empty()))
    {
        return Err(invalid());
    }
    let stored: String = conn.query_row(
        "SELECT payload_json FROM project_kv WHERE key = ?1 AND category = ?2",
        params![key, category], |row| row.get(0),
    ).optional()
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "读取原项目升级进度失败"))?
        .ok_or_else(conflict)?;
    let previous: serde_json::Value = serde_json::from_str(&stored).map_err(|_| conflict())?;
    if previous["projectId"] != project_id || &previous["source"] != source {
        return Err(conflict());
    }
    previous["complete"].as_bool().ok_or_else(conflict)
}

fn commit_checked_batch(
    conn: &mut Connection,
    project_id: &str,
    mut batch: ProjectCommitBatch,
    mode: CommitMode,
) -> StoreResult<CommitReceipt> {
    if batch.operations.len() > MAX_BATCH_OPS {
        return Err(ProjectStoreError::invalid_input("单次提交操作数超过上限"));
    }
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "开启保存事务失败"))?;

    let stored_id: String = tx
        .query_row(
            "SELECT value FROM meta WHERE key = 'project_id'",
            [],
            |r| r.get(0),
        )
        .map_err(|_| ProjectStoreError::corrupt("工程库缺少项目身份", None))?;
    if stored_id != project_id {
        return Err(ProjectStoreError::version_conflict(
            "工程库项目身份与当前活动会话不一致",
        ));
    }

    let current_rev: i64 = tx
        .query_row(
            "SELECT value FROM meta WHERE key = 'change_revision'",
            [],
            |r| r.get::<_, String>(0),
        )
        .ok()
        .and_then(|v| v.parse::<i64>().ok())
        .ok_or_else(|| ProjectStoreError::corrupt("工程库缺少有效版本号", None))?;

    let mut current_epoch: i64 = tx
        .query_row("SELECT epoch FROM project_root WHERE id = ?1", params![project_id], |r| r.get(0))
        .optional()
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "核对项目代际失败"))?
        .unwrap_or(0);

    if let Some(expected) = batch.expected_change_revision {
        if current_rev != expected {
            return Err(ProjectStoreError::version_conflict(
                "项目内容已更新，当前保存基线已过期，已保留未保存内容",
            ));
        }
    }
    if let Some(expected) = batch.expected_project_epoch {
        if current_epoch != expected {
            return Err(ProjectStoreError::version_conflict(
                "项目代际已变化，已停止覆盖写回",
            ));
        }
    }
    if let Some(cond) = &batch.expected_canvas {
        validate_id_string(&cond.canvas_id, "canvasId")?;
        let found: Option<(i64, i64)> = tx
            .query_row(
                "SELECT epoch, revision FROM canvases WHERE id = ?1 AND project_id = ?2",
                params![cond.canvas_id, project_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|error| ProjectStoreError::from_sqlite(&error, "核对画布版本失败"))?;
        let Some((c_epoch, c_rev)) = found else {
            return Err(ProjectStoreError::version_conflict("目标画布不存在或已移除"));
        };
        if c_epoch != cond.expected_epoch || c_rev != cond.expected_revision {
            return Err(ProjectStoreError::version_conflict(
                "画布版本已变化，已保留当前编辑并阻止旧快照覆盖",
            ));
        }
    }

    // 准备任务和发送前的空批次都必须在同一个事务里检查，避免读锁与提交之间被抢占。
    check_named_image_move(&tx, project_id, &batch)?;
    if batch.require_no_pending_transfer {
        let pending: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM transfer_journal
                               WHERE phase IS NULL OR phase NOT IN ('finalized','aborted'))
                     OR EXISTS(SELECT 1 FROM project_kv WHERE key = 'media-transfer-guard-v1:' || ?1)",
                [project_id],
                |row| row.get(0),
            )
            .map_err(|error| ProjectStoreError::from_sqlite(&error, "核对媒体生成排他状态失败"))?;
        if pending {
            return Err(ProjectStoreError::invalid_input("project-update-pending"));
        }
    }
    if matches!(mode, CommitMode::LateReceipt) {
        check_media_receipt_batch(&tx, project_id, current_epoch, &batch)?;
    }
    if batch.update_manifest.as_ref().is_some_and(|hint| hint.finish_materialization) {
        if materialization_already_complete(&tx, project_id, &batch)? {
            batch.operations.clear();
            batch.bump_change_revision = false;
        } else if !matches!(mode, CommitMode::Materializing) || current_rev == 0 {
            return Err(ProjectStoreError::version_conflict("目标工程库不处于可发布的升级阶段"));
        }
    }
    if is_export_journal_batch(&batch) {
        if let Some(exchange) = check_export_journal(&tx, project_id, current_rev, &batch)? {
            batch.operations.push(exchange);
        }
    }

    let now = now_millis() as i64;
    let mut receipt_canvas_id: Option<String> = None;
    let mut receipt_canvas_epoch: Option<i64> = None;
    let mut receipt_canvas_revision: Option<i64> = None;

    // 旧调用方写聊天记录时未传 bump 标志。媒体事务必须能观察到并发新增、删除及内容变更。
    let mut bump_revision = batch.bump_change_revision;
    for op in batch.operations {
        bump_revision |= matches!(
            &op,
            ProjectWriteOp::PutChatConversation { .. }
                | ProjectWriteOp::DeleteChatConversation { .. }
                | ProjectWriteOp::PutChatMessage { .. }
                | ProjectWriteOp::DeleteChatMessagesByConversation { .. }
        );
        match op {
            ProjectWriteOp::PutProjectRoot {
                name,
                kind,
                created_at,
                updated_at,
                epoch,
                data_folder,
                storage_root_ref,
                storage_bindings_json,
                default_settings_json,
                last_opened_canvas_id,
            } => {
                let clean_name = validate_project_name(&name)?;
                let clean_kind = validate_project_kind(&kind)?;
                validate_json_text(&storage_bindings_json, "storageBindingsJson")?;
                validate_optional_json(default_settings_json.as_deref(), "defaultSettingsJson")?;
                tx.execute(
                    "INSERT OR REPLACE INTO project_root(id, name, kind, created_at, updated_at, epoch, data_folder, storage_root_ref, storage_bindings_json, default_settings_json, last_opened_canvas_id)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                    params![
                        project_id,
                        clean_name,
                        clean_kind,
                        created_at,
                        updated_at,
                        epoch,
                        data_folder,
                        storage_root_ref,
                        storage_bindings_json,
                        default_settings_json,
                        last_opened_canvas_id
                    ],
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "更新项目根记录失败"))?;
                tx.execute(
                    "INSERT OR REPLACE INTO meta(key, value) VALUES ('epoch', ?1)",
                    params![epoch.to_string()],
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "更新项目代际元数据失败"))?;
                current_epoch = epoch;
            }
            ProjectWriteOp::PutProjectContent {
                original_work_json,
                script,
                story_graph_json,
                drama_assets_json,
                standalone_creative_json,
                rev_source,
                rev_script,
                rev_story_graph,
                rev_assets,
            } => {
                validate_optional_json(original_work_json.as_deref(), "originalWorkJson")?;
                validate_optional_json(story_graph_json.as_deref(), "storyGraphJson")?;
                validate_optional_json(drama_assets_json.as_deref(), "dramaAssetsJson")?;
                validate_optional_json(standalone_creative_json.as_deref(), "standaloneCreativeJson")?;
                tx.execute(
                    "INSERT OR REPLACE INTO project_content(project_id, original_work_json, script, story_graph_json, drama_assets_json, standalone_creative_json, rev_source, rev_script, rev_story_graph, rev_assets)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                    params![
                        project_id,
                        original_work_json,
                        script,
                        story_graph_json,
                        drama_assets_json,
                        standalone_creative_json,
                        rev_source,
                        rev_script,
                        rev_story_graph,
                        rev_assets
                    ],
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "保存项目共享内容失败"))?;
            }
            ProjectWriteOp::PutEpisode {
                id,
                canvas_id,
                name,
                order_rank,
                display_no,
                created_at,
                updated_at,
                epoch,
                revision,
                settings_policy_json,
                creation_profile_json,
                team_profile_override_json,
            } => {
                validate_id_string(&id, "episodeId")?;
                validate_id_string(&canvas_id, "canvasId")?;
                let clean_name = validate_project_name(&name)?;
                validate_json_text(&settings_policy_json, "settingsPolicyJson")?;
                validate_optional_json(creation_profile_json.as_deref(), "creationProfileJson")?;
                validate_optional_json(team_profile_override_json.as_deref(), "teamProfileOverrideJson")?;
                tx.execute(
                    "INSERT OR REPLACE INTO episodes(id, project_id, canvas_id, name, order_rank, display_no, created_at, updated_at, epoch, revision, settings_policy_json, creation_profile_json, team_profile_override_json)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
                    params![
                        id,
                        project_id,
                        canvas_id,
                        clean_name,
                        order_rank,
                        display_no,
                        created_at,
                        updated_at,
                        epoch,
                        revision,
                        settings_policy_json,
                        creation_profile_json,
                        team_profile_override_json
                    ],
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "保存分集元数据失败"))?;
            }
            ProjectWriteOp::DeleteEpisode { id } => {
                validate_id_string(&id, "episodeId")?;
                tx.execute("DELETE FROM episodes WHERE id = ?1", params![id])
                    .map_err(|error| ProjectStoreError::from_sqlite(&error, "删除分集失败"))?;
            }
            ProjectWriteOp::PutEpisodeContent {
                episode_id,
                outline,
                script,
                script_file_json,
                creative_json,
                asset_roster_json,
                revision,
                storage_root_ref,
            } => {
                validate_id_string(&episode_id, "episodeId")?;
                validate_optional_json(script_file_json.as_deref(), "scriptFileJson")?;
                validate_optional_json(creative_json.as_deref(), "creativeJson")?;
                validate_optional_json(asset_roster_json.as_deref(), "assetRosterJson")?;
                tx.execute(
                    "INSERT OR REPLACE INTO episode_contents(episode_id, outline, script, script_file_json, creative_json, asset_roster_json, revision, storage_root_ref)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    params![
                        episode_id,
                        outline,
                        script,
                        script_file_json,
                        creative_json,
                        asset_roster_json,
                        revision,
                        storage_root_ref
                    ],
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "保存分集内容失败"))?;
            }
            ProjectWriteOp::DeleteEpisodeContent { episode_id } => {
                validate_id_string(&episode_id, "episodeId")?;
                tx.execute(
                    "DELETE FROM episode_contents WHERE episode_id = ?1",
                    params![episode_id],
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "删除分集内容失败"))?;
            }
            ProjectWriteOp::PutCanvasMeta {
                id,
                episode_id,
                storage_root_ref,
                epoch,
                revision,
                revision_scope,
                node_order_json,
                edge_order_json,
                group_order_json,
            } => {
                validate_id_string(&id, "canvasId")?;
                validate_optional_json(node_order_json.as_deref(), "nodeOrderJson")?;
                validate_optional_json(edge_order_json.as_deref(), "edgeOrderJson")?;
                validate_optional_json(group_order_json.as_deref(), "groupOrderJson")?;
                let existing: Option<(String, String, String)> = tx
                    .query_row(
                        "SELECT node_order_json, edge_order_json, group_order_json FROM canvases WHERE id = ?1",
                        params![id],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                    )
                    .optional()
                    .map_err(|error| ProjectStoreError::from_sqlite(&error, "读取旧画布顺序失败"))?;
                let (default_nodes, default_edges, default_groups) = existing
                    .unwrap_or_else(|| ("[]".to_string(), "[]".to_string(), "[]".to_string()));
                let n_order = node_order_json.unwrap_or(default_nodes);
                let e_order = edge_order_json.unwrap_or(default_edges);
                let g_order = group_order_json.unwrap_or(default_groups);
                tx.execute(
                    "INSERT INTO canvases(id, project_id, episode_id, storage_root_ref, epoch, revision, revision_scope, node_order_json, edge_order_json, group_order_json)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                     ON CONFLICT(id) DO UPDATE SET
                        episode_id = excluded.episode_id,
                        storage_root_ref = excluded.storage_root_ref,
                        epoch = excluded.epoch,
                        revision = excluded.revision,
                        revision_scope = excluded.revision_scope,
                        node_order_json = excluded.node_order_json,
                        edge_order_json = excluded.edge_order_json,
                        group_order_json = excluded.group_order_json",
                    params![
                        id,
                        project_id,
                        episode_id,
                        storage_root_ref,
                        epoch,
                        revision,
                        revision_scope,
                        n_order,
                        e_order,
                        g_order
                    ],
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "保存画布元数据失败"))?;
                receipt_canvas_id = Some(id);
                receipt_canvas_epoch = Some(epoch);
                receipt_canvas_revision = Some(revision);
            }
            ProjectWriteOp::DeleteCanvas { id } => {
                validate_id_string(&id, "canvasId")?;
                tx.execute(
                    "DELETE FROM canvases WHERE id = ?1 AND project_id = ?2",
                    params![id, project_id],
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "删除画布失败"))?;
            }
            ProjectWriteOp::PatchCanvasGraph {
                canvas_id,
                next_epoch,
                next_revision,
                node_order_json,
                edge_order_json,
                group_order_json,
                upserted_nodes,
                deleted_node_ids,
                upserted_edges,
                deleted_edge_ids,
                upserted_groups,
                deleted_group_ids,
                replace_all,
            } => {
                validate_id_string(&canvas_id, "canvasId")?;
                validate_optional_json(node_order_json.as_deref(), "nodeOrderJson")?;
                validate_optional_json(edge_order_json.as_deref(), "edgeOrderJson")?;
                validate_optional_json(group_order_json.as_deref(), "groupOrderJson")?;

                let current_canvas_epoch: i64 = tx
                    .query_row(
                        "SELECT epoch FROM canvases WHERE id = ?1 AND project_id = ?2",
                        params![canvas_id, project_id],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|error| ProjectStoreError::from_sqlite(&error, "查询目标画布失败"))?
                    .ok_or_else(|| ProjectStoreError::not_found("目标画布不存在"))?;
                let effective_epoch = next_epoch.unwrap_or(current_canvas_epoch);

                if replace_all {
                    tx.execute("DELETE FROM canvas_nodes WHERE canvas_id = ?1", params![canvas_id])
                        .map_err(|error| ProjectStoreError::from_sqlite(&error, "清空旧画布节点失败"))?;
                    tx.execute("DELETE FROM canvas_edges WHERE canvas_id = ?1", params![canvas_id])
                        .map_err(|error| ProjectStoreError::from_sqlite(&error, "清空旧画布连线失败"))?;
                    tx.execute("DELETE FROM canvas_groups WHERE canvas_id = ?1", params![canvas_id])
                        .map_err(|error| ProjectStoreError::from_sqlite(&error, "清空旧画布分组失败"))?;
                } else {
                    if !deleted_node_ids.is_empty() {
                        let mut stmt = tx
                            .prepare_cached("DELETE FROM canvas_nodes WHERE canvas_id = ?1 AND node_id = ?2")
                            .map_err(|error| ProjectStoreError::from_sqlite(&error, "准备删除节点语句失败"))?;
                        for node_id in &deleted_node_ids {
                            validate_id_string(node_id, "nodeId")?;
                            stmt.execute(params![canvas_id, node_id])
                                .map_err(|error| ProjectStoreError::from_sqlite(&error, "删除节点失败"))?;
                        }
                    }
                    if !deleted_edge_ids.is_empty() {
                        let mut stmt = tx
                            .prepare_cached("DELETE FROM canvas_edges WHERE canvas_id = ?1 AND edge_id = ?2")
                            .map_err(|error| ProjectStoreError::from_sqlite(&error, "准备删除连线语句失败"))?;
                        for edge_id in &deleted_edge_ids {
                            validate_id_string(edge_id, "edgeId")?;
                            stmt.execute(params![canvas_id, edge_id])
                                .map_err(|error| ProjectStoreError::from_sqlite(&error, "删除连线失败"))?;
                        }
                    }
                    if !deleted_group_ids.is_empty() {
                        let mut stmt = tx
                            .prepare_cached("DELETE FROM canvas_groups WHERE canvas_id = ?1 AND group_id = ?2")
                            .map_err(|error| ProjectStoreError::from_sqlite(&error, "准备删除分组语句失败"))?;
                        for group_id in &deleted_group_ids {
                            validate_id_string(group_id, "groupId")?;
                            stmt.execute(params![canvas_id, group_id])
                                .map_err(|error| ProjectStoreError::from_sqlite(&error, "删除分组失败"))?;
                        }
                    }
                }

                if !upserted_nodes.is_empty() {
                    let mut stmt = tx
                        .prepare_cached(
                            "INSERT OR REPLACE INTO canvas_nodes(canvas_id, node_id, payload_json, updated_at)
                             VALUES (?1, ?2, ?3, ?4)",
                        )
                        .map_err(|error| ProjectStoreError::from_sqlite(&error, "准备写入节点语句失败"))?;
                    for row in &upserted_nodes {
                        validate_id_string(&row.id, "nodeId")?;
                        validate_json_text(&row.payload_json, "node.payloadJson")?;
                        stmt.execute(params![canvas_id, row.id, row.payload_json, now])
                            .map_err(|error| ProjectStoreError::from_sqlite(&error, "写入画布节点失败"))?;
                    }
                }
                if !upserted_edges.is_empty() {
                    let mut stmt = tx
                        .prepare_cached(
                            "INSERT OR REPLACE INTO canvas_edges(canvas_id, edge_id, payload_json)
                             VALUES (?1, ?2, ?3)",
                        )
                        .map_err(|error| ProjectStoreError::from_sqlite(&error, "准备写入连线语句失败"))?;
                    for row in &upserted_edges {
                        validate_id_string(&row.id, "edgeId")?;
                        validate_json_text(&row.payload_json, "edge.payloadJson")?;
                        stmt.execute(params![canvas_id, row.id, row.payload_json])
                            .map_err(|error| ProjectStoreError::from_sqlite(&error, "写入画布连线失败"))?;
                    }
                }
                if !upserted_groups.is_empty() {
                    let mut stmt = tx
                        .prepare_cached(
                            "INSERT OR REPLACE INTO canvas_groups(canvas_id, group_id, payload_json)
                             VALUES (?1, ?2, ?3)",
                        )
                        .map_err(|error| ProjectStoreError::from_sqlite(&error, "准备写入分组语句失败"))?;
                    for row in &upserted_groups {
                        validate_id_string(&row.id, "groupId")?;
                        validate_json_text(&row.payload_json, "group.payloadJson")?;
                        stmt.execute(params![canvas_id, row.id, row.payload_json])
                            .map_err(|error| ProjectStoreError::from_sqlite(&error, "写入画布分组失败"))?;
                    }
                }

                tx.execute(
                    "UPDATE canvases SET
                        epoch = ?2,
                        revision = ?3,
                        node_order_json = COALESCE(?4, node_order_json),
                        edge_order_json = COALESCE(?5, edge_order_json),
                        group_order_json = COALESCE(?6, group_order_json)
                     WHERE id = ?1",
                    params![
                        canvas_id,
                        effective_epoch,
                        next_revision,
                        node_order_json,
                        edge_order_json,
                        group_order_json
                    ],
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "更新画布版本号失败"))?;

                receipt_canvas_id = Some(canvas_id);
                receipt_canvas_epoch = Some(effective_epoch);
                receipt_canvas_revision = Some(next_revision);
            }
            ProjectWriteOp::PutRetiredId { id, payload_json } => {
                validate_id_string(&id, "retiredId")?;
                validate_json_text(&payload_json, "retired.payloadJson")?;
                tx.execute(
                    "INSERT OR REPLACE INTO retired_ids(id, payload_json) VALUES (?1, ?2)",
                    params![id, payload_json],
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "写入退役身份失败"))?;
            }
            ProjectWriteOp::DeleteRetiredId { id } => {
                validate_id_string(&id, "retiredId")?;
                tx.execute("DELETE FROM retired_ids WHERE id = ?1", params![id])
                    .map_err(|error| ProjectStoreError::from_sqlite(&error, "删除退役身份失败"))?;
            }
            ProjectWriteOp::PutExchangeRecord {
                record_key,
                kind,
                canvas_id,
                node_id,
                status,
                conversation_id,
                message_id,
                payload_json,
            } => {
                validate_id_string(&record_key, "recordKey")?;
                validate_json_text(&payload_json, "exchange.payloadJson")?;
                tx.execute(
                    "INSERT OR REPLACE INTO exchange_records(record_key, kind, canvas_id, node_id, status, conversation_id, message_id, payload_json)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    params![
                        record_key,
                        kind,
                        canvas_id,
                        node_id,
                        status,
                        conversation_id,
                        message_id,
                        payload_json
                    ],
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "写入交换记录失败"))?;
            }
            ProjectWriteOp::DeleteExchangeRecord { record_key } => {
                validate_id_string(&record_key, "recordKey")?;
                tx.execute(
                    "DELETE FROM exchange_records WHERE record_key = ?1",
                    params![record_key],
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "删除交换记录失败"))?;
            }
            ProjectWriteOp::PutTransferJournal {
                operation_id,
                kind,
                mode,
                phase,
                payload_json,
            } => {
                validate_id_string(&operation_id, "operationId")?;
                validate_json_text(&payload_json, "transfer.payloadJson")?;
                tx.execute(
                    "INSERT OR REPLACE INTO transfer_journal(operation_id, kind, mode, phase, payload_json)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![operation_id, kind, mode, phase, payload_json],
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "写入传输日志失败"))?;
            }
            ProjectWriteOp::DeleteTransferJournal { operation_id } => {
                validate_id_string(&operation_id, "operationId")?;
                tx.execute(
                    "DELETE FROM transfer_journal WHERE operation_id = ?1",
                    params![operation_id],
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "删除传输日志失败"))?;
            }
            ProjectWriteOp::PutChatConversation {
                id,
                scope_id,
                updated_at,
                deleted_at,
                pinned,
                payload_json,
            } => {
                validate_id_string(&id, "conversationId")?;
                validate_id_string(&scope_id, "scopeId")?;
                validate_json_text(&payload_json, "chatConversation.payloadJson")?;
                tx.execute(
                    "INSERT OR REPLACE INTO chat_conversations(id, scope_id, updated_at, deleted_at, pinned, payload_json)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![id, scope_id, updated_at, deleted_at, i64::from(pinned), payload_json],
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "保存项目会话失败"))?;
            }
            ProjectWriteOp::DeleteChatConversation { id } => {
                validate_id_string(&id, "conversationId")?;
                tx.execute("DELETE FROM chat_conversations WHERE id = ?1", params![id])
                    .map_err(|error| ProjectStoreError::from_sqlite(&error, "删除项目会话失败"))?;
            }
            ProjectWriteOp::PutChatMessage {
                id,
                conversation_id,
                sequence,
                request_id,
                payload_json,
            } => {
                validate_id_string(&id, "messageId")?;
                validate_id_string(&conversation_id, "conversationId")?;
                validate_json_text(&payload_json, "chatMessage.payloadJson")?;
                tx.execute(
                    "INSERT OR REPLACE INTO chat_messages(id, conversation_id, sequence, request_id, payload_json)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![id, conversation_id, sequence, request_id, payload_json],
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "保存会话消息失败"))?;
            }
            ProjectWriteOp::DeleteChatMessagesByConversation { conversation_id } => {
                validate_id_string(&conversation_id, "conversationId")?;
                tx.execute(
                    "DELETE FROM chat_messages WHERE conversation_id = ?1",
                    params![conversation_id],
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "清理会话消息失败"))?;
            }
            ProjectWriteOp::PutAgentTask {
                id,
                scope_id,
                conversation_id,
                status,
                updated_at,
                payload_json,
            } => {
                validate_id_string(&id, "taskId")?;
                validate_id_string(&scope_id, "scopeId")?;
                validate_id_string(&conversation_id, "conversationId")?;
                validate_json_text(&payload_json, "agentTask.payloadJson")?;
                tx.execute(
                    "INSERT OR REPLACE INTO agent_tasks(id, scope_id, conversation_id, status, updated_at, payload_json)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![id, scope_id, conversation_id, status, updated_at, payload_json],
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "保存助手任务失败"))?;
            }
            ProjectWriteOp::DeleteAgentTask { id } => {
                validate_id_string(&id, "taskId")?;
                tx.execute("DELETE FROM agent_tasks WHERE id = ?1", params![id])
                    .map_err(|error| ProjectStoreError::from_sqlite(&error, "删除助手任务失败"))?;
            }
            ProjectWriteOp::PutProjectMemory {
                id,
                updated_at,
                conversation_id,
                payload_json,
            } => {
                validate_id_string(&id, "memoryId")?;
                validate_json_text(&payload_json, "projectMemory.payloadJson")?;
                tx.execute(
                    "INSERT OR REPLACE INTO project_memories(id, updated_at, conversation_id, payload_json)
                     VALUES (?1, ?2, ?3, ?4)",
                    params![id, updated_at, conversation_id, payload_json],
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "保存项目记忆失败"))?;
            }
            ProjectWriteOp::DeleteProjectMemory { id } => {
                validate_id_string(&id, "memoryId")?;
                tx.execute("DELETE FROM project_memories WHERE id = ?1", params![id])
                    .map_err(|error| ProjectStoreError::from_sqlite(&error, "删除项目记忆失败"))?;
            }
            ProjectWriteOp::PutVideoEditorProject {
                id,
                canvas_id,
                node_id,
                updated_at,
                payload_json,
            } => {
                validate_id_string(&id, "videoEditorId")?;
                validate_id_string(&canvas_id, "canvasId")?;
                validate_json_text(&payload_json, "videoEditor.payloadJson")?;
                tx.execute(
                    "INSERT OR REPLACE INTO video_editor_projects(id, canvas_id, node_id, updated_at, payload_json)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![id, canvas_id, node_id, updated_at, payload_json],
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "保存剪辑工程失败"))?;
            }
            ProjectWriteOp::DeleteVideoEditorProject { id } => {
                validate_id_string(&id, "videoEditorId")?;
                tx.execute(
                    "DELETE FROM video_editor_projects WHERE id = ?1",
                    params![id],
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "删除剪辑工程失败"))?;
            }
            ProjectWriteOp::PutOutputHistory {
                id,
                canvas_id,
                node_id,
                timestamp,
                payload_json,
            } => {
                validate_id_string(&id, "historyId")?;
                validate_id_string(&canvas_id, "canvasId")?;
                validate_json_text(&payload_json, "outputHistory.payloadJson")?;
                tx.execute(
                    "INSERT OR REPLACE INTO output_history(id, canvas_id, node_id, timestamp, payload_json)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![id, canvas_id, node_id, timestamp, payload_json],
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "保存输出历史失败"))?;
            }
            ProjectWriteOp::DeleteOutputHistory { id } => {
                validate_id_string(&id, "historyId")?;
                tx.execute("DELETE FROM output_history WHERE id = ?1", params![id])
                    .map_err(|error| ProjectStoreError::from_sqlite(&error, "删除输出历史失败"))?;
            }
            ProjectWriteOp::PutVisualDescription {
                id,
                fingerprint,
                updated_at,
                payload_json,
            } => {
                validate_id_string(&id, "visualDescriptionId")?;
                validate_id_string(&fingerprint, "fingerprint")?;
                validate_json_text(&payload_json, "visualDescription.payloadJson")?;
                tx.execute(
                    "INSERT OR REPLACE INTO visual_descriptions(id, fingerprint, updated_at, payload_json)
                     VALUES (?1, ?2, ?3, ?4)",
                    params![id, fingerprint, updated_at, payload_json],
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "保存视觉描述失败"))?;
            }
            ProjectWriteOp::DeleteVisualDescription { id } => {
                validate_id_string(&id, "visualDescriptionId")?;
                tx.execute(
                    "DELETE FROM visual_descriptions WHERE id = ?1",
                    params![id],
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "删除视觉描述失败"))?;
            }
            ProjectWriteOp::PutProjectAsset {
                asset_id,
                root_ref,
                relative_path,
                fingerprint,
                meta_json,
            } => {
                validate_id_string(&asset_id, "assetId")?;
                validate_id_string(&root_ref, "rootRef")?;
                validate_relative_asset_path(&relative_path)?;
                validate_json_text(&meta_json, "asset.metaJson")?;
                tx.execute(
                    "INSERT INTO project_assets(asset_id, root_ref, relative_path, fingerprint, meta_json)
                     VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT(asset_id) DO UPDATE SET
                        root_ref = excluded.root_ref,
                        relative_path = excluded.relative_path,
                        fingerprint = excluded.fingerprint,
                        meta_json = excluded.meta_json",
                    params![asset_id, root_ref, relative_path, fingerprint, meta_json],
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "保存项目素材索引失败"))?;
            }
            ProjectWriteOp::DeleteProjectAsset { asset_id } => {
                validate_id_string(&asset_id, "assetId")?;
                tx.execute(
                    "DELETE FROM project_assets WHERE asset_id = ?1",
                    params![asset_id],
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "删除项目素材索引失败"))?;
            }
            ProjectWriteOp::PutProjectKv {
                key,
                category,
                payload_json,
            } => {
                validate_id_string(&key, "kvKey")?;
                validate_id_string(&category, "kvCategory")?;
                validate_json_text(&payload_json, "kv.payloadJson")?;
                tx.execute(
                    "INSERT OR REPLACE INTO project_kv(key, category, payload_json) VALUES (?1, ?2, ?3)",
                    params![key, category, payload_json],
                )
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "保存项目扩展记录失败"))?;
            }
            ProjectWriteOp::DeleteProjectKv { key } => {
                validate_id_string(&key, "kvKey")?;
                tx.execute("DELETE FROM project_kv WHERE key = ?1", params![key])
                    .map_err(|error| ProjectStoreError::from_sqlite(&error, "删除项目扩展记录失败"))?;
            }
        }
    }

    let next_rev = if bump_revision {
        current_rev
            .checked_add(1)
            .ok_or_else(|| ProjectStoreError::internal("项目版本号溢出"))?
    } else {
        current_rev
    };
    if next_rev != current_rev {
        tx.execute(
            "INSERT OR REPLACE INTO meta(key, value) VALUES ('change_revision', ?1)",
            params![next_rev.to_string()],
        )
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "递增项目版本号失败"))?;
    }

    tx.commit()
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "提交项目保存事务失败"))?;

    Ok(CommitReceipt {
        project_id: project_id.to_string(),
        change_revision: next_rev,
        project_epoch: current_epoch,
        canvas_id: receipt_canvas_id,
        canvas_epoch: receipt_canvas_epoch,
        canvas_revision: receipt_canvas_revision,
        manifest_sync_pending: false,
    })
}

/// 重签只替换完整身份。剪辑主键保留节点部分，回执键保留操作编号。
fn cloned_record_key(key: &str, ids: &HashMap<String, String>) -> Option<String> {
    if let Some(id) = ids.get(key) {
        return Some(id.clone());
    }
    if let Some((canvas, node)) = key.split_once("::") {
        return ids.get(canvas).map(|new| format!("{new}::{node}"));
    }
    let (prefix, rest) = key.split_once(':')?;
    let (scope, suffix) = rest.split_at(rest.find(':').unwrap_or(rest.len()));
    ids.get(scope).map(|new| format!("{prefix}:{new}{suffix}"))
}

/// 保留正文、文件路径和归档中的来源身份。交换记录只更新本机映射，不改已发布快照。
fn rekey_record_fields(value: &mut serde_json::Value, ids: &HashMap<String, String>) -> bool {
    let mut changed = false;
    match value {
        serde_json::Value::Object(fields) => {
            for (key, child) in fields {
                match key.as_str() {
                    "bundle" | "published" | "fileBindings" => {}
                    "projectId" | "ownerProjectId" | "seriesId" | "canvasId" | "episodeId"
                    | "scopeId" | "localId" | "editorId" | "sourceCanvasId" | "targetCanvasId" => {
                        if let Some(new) = child.as_str().and_then(|old| cloned_record_key(old, ids)) {
                            *child = serde_json::Value::String(new);
                            changed = true;
                        }
                    }
                    _ => changed |= rekey_record_fields(child, ids),
                }
            }
        }
        serde_json::Value::Array(items) => {
            for item in items {
                changed |= rekey_record_fields(item, ids);
            }
        }
        _ => {}
    }
    changed
}

/// 当用户手工拷贝整个项目目录并选择「作为独立副本原地打开」时，
/// 在克隆目录内原子重签全新 `p2/e2/c2` 身份（保持物理 `roots/<r2-...>` 子根不变），避免与原项目冲突。
pub(crate) fn rekey_cloned_project(
    conn: &mut Connection,
    expected_old_project_id: &str,
    now: u64,
) -> StoreResult<RekeyResult> {
    if !valid_prefixed_uuid(expected_old_project_id, "p2") {
        return Err(ProjectStoreError::invalid_input("原项目 ID 格式无效"));
    }
    let new_project_id = new_prefixed_uuid("p2")?;
    // 禁用外键级联以安全就地替换 canvases.id 与子表外键，事务结束后重新开启并核对。
    conn.execute_batch("PRAGMA foreign_keys = OFF;")
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "准备副本重签失败"))?;

    let outcome = (|| -> StoreResult<RekeyResult> {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|error| ProjectStoreError::from_sqlite(&error, "开启副本重签事务失败"))?;

        let stored_id: String = tx
            .query_row("SELECT value FROM meta WHERE key = 'project_id'", [], |r| r.get(0))
            .map_err(|_| ProjectStoreError::corrupt("工程库缺少项目身份", None))?;
        if stored_id != expected_old_project_id {
            return Err(ProjectStoreError::version_conflict("副本目录中的项目身份已变化"));
        }

        let (name, kind, last_opened, storage_bindings_json, primary_root): (
            String,
            String,
            Option<String>,
            String,
            String,
        ) = tx
            .query_row(
                "SELECT name, kind, last_opened_canvas_id, storage_bindings_json, storage_root_ref FROM project_root WHERE id = ?1",
                params![expected_old_project_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .map_err(|error| ProjectStoreError::from_sqlite(&error, "读取副本项目根记录失败"))?;

        let mut id_map = HashMap::<String, String>::new();
        id_map.insert(expected_old_project_id.to_string(), new_project_id.clone());

        let old_episodes: Vec<String> = {
            let mut stmt = tx
                .prepare("SELECT id FROM episodes")
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "读取副本分集失败"))?;
            let collected = stmt
                .query_map([], |r| r.get(0))
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "遍历副本分集失败"))?
                .collect::<Result<_, _>>()
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "解析副本分集失败"))?;
            collected
        };
        for eid in &old_episodes {
            id_map.insert(eid.clone(), new_prefixed_uuid("e2")?);
        }

        let old_canvases: Vec<String> = {
            let mut stmt = tx
                .prepare("SELECT id FROM canvases")
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "读取副本画布失败"))?;
            let collected = stmt
                .query_map([], |r| r.get(0))
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "遍历副本画布失败"))?
                .collect::<Result<_, _>>()
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "解析副本画布失败"))?;
            collected
        };
        for cid in &old_canvases {
            id_map.insert(cid.clone(), new_prefixed_uuid("c2")?);
        }

        let mapped_last = last_opened
            .as_deref()
            .and_then(|old| id_map.get(old).cloned())
            .or(last_opened);

        let data_folder = format!("project-{new_project_id}");
        let invalid_binding = || ProjectStoreError::corrupt("副本素材根绑定无效", None);
        let mut bindings: Vec<serde_json::Value> = serde_json::from_str(&storage_bindings_json)
            .map_err(|_| invalid_binding())?;
        let mut roots = std::collections::HashSet::new();
        for binding in &mut bindings {
            let root = binding["rootRef"].as_str()
                .filter(|id| valid_prefixed_uuid(id, "r2"))
                .ok_or_else(invalid_binding)?;
            if !roots.insert(root.to_owned()) {
                return Err(invalid_binding());
            }
            let folder = if root == primary_root {
                data_folder.clone()
            } else {
                format!("{data_folder}/roots/{root}")
            };
            binding["folderName"] = serde_json::Value::String(folder);
        }
        if !roots.contains(&primary_root) {
            return Err(invalid_binding());
        }
        let remapped_bindings = serde_json::to_string(&bindings).map_err(|_| invalid_binding())?;
        tx.execute(
            "UPDATE meta SET value = ?1 WHERE key = 'project_id'",
            params![new_project_id],
        )
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "更新副本元数据 ID 失败"))?;
        tx.execute(
            "UPDATE project_root SET id = ?1, updated_at = ?2, last_opened_canvas_id = ?3, storage_bindings_json = ?4, data_folder = ?5 WHERE id = ?6",
            params![
                new_project_id,
                now as i64,
                mapped_last,
                remapped_bindings,
                data_folder,
                expected_old_project_id
            ],
        )
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "更新副本根记录 ID 失败"))?;
        tx.execute(
            "UPDATE project_content SET project_id = ?1 WHERE project_id = ?2",
            params![new_project_id, expected_old_project_id],
        )
        .map_err(|error| ProjectStoreError::from_sqlite(&error, "更新副本内容 ID 失败"))?;

        for old_eid in &old_episodes {
            let new_eid = &id_map[old_eid];
            tx.execute(
                "UPDATE episodes SET id = ?1, project_id = ?2 WHERE id = ?3",
                params![new_eid, new_project_id, old_eid],
            )
            .map_err(|error| ProjectStoreError::from_sqlite(&error, "更新副本分集 ID 失败"))?;
            tx.execute(
                "UPDATE episode_contents SET episode_id = ?1 WHERE episode_id = ?2",
                params![new_eid, old_eid],
            )
            .map_err(|error| ProjectStoreError::from_sqlite(&error, "更新副本分集正文 ID 失败"))?;
            tx.execute(
                "UPDATE canvases SET episode_id = ?1 WHERE episode_id = ?2",
                params![new_eid, old_eid],
            )
            .map_err(|error| ProjectStoreError::from_sqlite(&error, "更新副本画布分集关联失败"))?;
        }

        for old_cid in &old_canvases {
            let new_cid = &id_map[old_cid];
            tx.execute(
                "UPDATE canvases SET id = ?1, project_id = ?2 WHERE id = ?3",
                params![new_cid, new_project_id, old_cid],
            )
            .map_err(|error| ProjectStoreError::from_sqlite(&error, "更新副本画布 ID 失败"))?;
            tx.execute(
                "UPDATE episodes SET canvas_id = ?1 WHERE canvas_id = ?2",
                params![new_cid, old_cid],
            )
            .map_err(|error| ProjectStoreError::from_sqlite(&error, "更新副本分集画布关联失败"))?;
            for table in [
                "canvas_nodes",
                "canvas_edges",
                "canvas_groups",
                "video_editor_projects",
                "output_history",
                "exchange_records",
            ] {
                let sql = format!("UPDATE {table} SET canvas_id = ?1 WHERE canvas_id = ?2");
                tx.execute(&sql, params![new_cid, old_cid]).map_err(|error| {
                    ProjectStoreError::from_sqlite(&error, "更新副本画布子表关联失败")
                })?;
            }
        }

        // 会话、任务、记忆与派生记录内部的 p2/e2/c2 标识同步切换到副本新身份。
        for (old_scope, new_scope) in &id_map {
            tx.execute(
                "UPDATE chat_conversations SET scope_id = ?1 WHERE scope_id = ?2",
                params![new_scope, old_scope],
            )
            .map_err(|error| ProjectStoreError::from_sqlite(&error, "更新副本会话归属失败"))?;
            tx.execute(
                "UPDATE agent_tasks SET scope_id = ?1 WHERE scope_id = ?2",
                params![new_scope, old_scope],
            )
            .map_err(|error| ProjectStoreError::from_sqlite(&error, "更新副本任务归属失败"))?;
        }

        for (table, pk_col) in [
            ("chat_conversations", "id"),
            ("chat_messages", "id"),
            ("agent_tasks", "id"),
            ("project_memories", "id"),
            ("retired_ids", "id"),
            ("video_editor_projects", "id"),
            ("output_history", "id"),
            ("exchange_records", "record_key"),
        ] {
            let select_sql = format!("SELECT {pk_col}, payload_json FROM {table}");
            let rows: Vec<(String, String)> = {
                let mut stmt = tx
                    .prepare(&select_sql)
                    .map_err(|error| ProjectStoreError::from_sqlite(&error, "读取副本记录载荷失败"))?;
                let collected = stmt
                    .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
                    .map_err(|error| ProjectStoreError::from_sqlite(&error, "遍历副本记录载荷失败"))?
                    .collect::<Result<_, _>>()
                    .map_err(|error| ProjectStoreError::from_sqlite(&error, "解析副本记录载荷失败"))?;
                collected
            };
            let update_sql = format!("UPDATE {table} SET payload_json = ?1, {pk_col} = ?2 WHERE {pk_col} = ?3");
            let mut update_stmt = tx
                .prepare(&update_sql)
                .map_err(|error| ProjectStoreError::from_sqlite(&error, "准备更新副本载荷失败"))?;
            for (pk, payload) in rows {
                let new_key = match table {
                    "video_editor_projects" | "exchange_records" | "output_history" => {
                        cloned_record_key(&pk, &id_map)
                    }
                    _ => None,
                };
                let mut row: serde_json::Value = serde_json::from_str(&payload)
                    .map_err(|_| ProjectStoreError::corrupt("副本记录载荷无法解析", None))?;
                let changed = rekey_record_fields(&mut row, &id_map);
                if let Some(key) = &new_key {
                    if row["id"].as_str() == Some(pk.as_str()) {
                        row["id"] = serde_json::Value::String(key.clone());
                    }
                }
                if changed || new_key.is_some() {
                    update_stmt
                        .execute(params![row.to_string(), new_key.as_ref().unwrap_or(&pk), pk])
                        .map_err(|error| ProjectStoreError::from_sqlite(&error, "更新副本记录载荷失败"))?;
                }
            }
        }

        // 清空可能携带原项目远端提交租约/待续操作的传输日志，避免副本误继原任务。
        tx.execute("DELETE FROM transfer_journal", [])
            .map_err(|error| ProjectStoreError::from_sqlite(&error, "清理副本旧传输日志失败"))?;

        tx.commit()
            .map_err(|error| ProjectStoreError::from_sqlite(&error, "提交副本重签事务失败"))?;

        Ok(RekeyResult {
            project_id: new_project_id,
            name,
            kind,
            updated_at: now,
        })
    })();

    let _ = conn.execute_batch("PRAGMA foreign_keys = ON;");
    outcome
}
