import { readArchiveInBackground } from './archiveReadClient';
import { listNamedImagePlacements } from '../indexedDb/mediaRelocations';
import { PROJECT_ARCHIVE_ASSETS_DIRECTORY, projectArchiveAssetSuffix } from '../../utils/projectArchivePaths';
import { nativeGlobalAssetReferenceRows } from '../nativeGlobalAssetReferences';
import { nativeMediaLocalOutputs } from '../ai/nativeMedia/nativeMediaCollection';
import { nativeMediaOutputArtifactId } from '../ai/nativeMedia/nativeMediaCollectionCanvas';
import { nativeGeneratedMediaTrashState } from '../fs/trash';
import { isNativePlacedImagePath, readNativeRootMediaProof } from '../ai/nativeMedia/nativeMediaContentPath';
import { createNativeMediaDisplayResolver, isNativeMediaResultArtifact, isNativePlacedImageArtifact, nativeRootImageRenamePatch } from '../ai/nativeMedia/nativeMediaDisplay';
import type { BaseNodeData } from '../../types';
import { hasControlCharacters } from '../../utils/controlCharacters';
import { localMediaUrlToPath } from '../../utils/mediaUrl';
/** 新项目归档入口；旧项目继续使用 projectTransferService 的原路径。 */
import { chooseProjectArchiveDestination, type ProjectArchiveDestination } from './projectArchiveDestination';
import { invoke } from '@tauri-apps/api/core';
import { mkdir, remove, exists, readDir } from '@tauri-apps/plugin-fs';
import { configValuesEqual } from '../configPatch';
import { copyLocalFileStreamed, getBaseDir, isTauriEnv, joinPath, sanitizeFileName } from '../fileService';
import { sha256BytesHex } from '../mediaDataUrl';
import { projectModelSourceToken } from '../projectModelComparisonMaterial';
import { archiveSourceIndex } from './archiveSourceIndex';
import { prepareProjectModelArchiveCapture, type ProjectModelArchiveAsset } from './projectModelArchiveService';
import { createBoundProjectModelArchiveExportPort } from './projectModelArchiveNativePort';
import { readProjectArchiveV4Files, serializeProjectArchiveV4 } from './projectArchiveV4';
import { PROJECT_EXCHANGE_LIMITS } from './projectExchangeFormat';
import { withEpisodeEditorWrite } from '../episodeEditorSessionService';
import { openDB, STORE_CHAT_CONVERSATIONS, STORE_CHAT_MESSAGES, STORE_PROJECT_MEMORIES, STORE_HISTORY, STORE_METADATA } from '../indexedDb/schema';
import { getAssetIndexById } from '../indexedDbService';
import { getGlobalFilesDir } from '../fs/assetLibrary';
import { getRelativeAssetPath } from '../fs/assetIndex';
import { safeExchangePath, type ArchiveAssetDigest } from './projectExchangeDomain';
import { abandonNativeProjectExport, advanceNativeProjectExport, listNativeRetiredCanvasIds, prepareNativeProjectExport,
  readNativeProjectCapture, readNativeProjectExport } from '../indexedDb/nativeProjectRepository';
import { assertFolderExportAvailable, usesFolderExports } from '../projectStore/folderExportRepository';
import { projectStoreRead } from '../projectStore/client';
import type { ProjectModelTransferCapture, ProjectModelTransferHistoryRow } from '../../types/projectModelTransfer';
import type { ProjectExportResult, ProjectImportResult } from './projectTransferTypes';
import type { VideoEditorProjectRecord } from '../../types/videoEditor';
import type { NativeMediaTaskRecord } from '../indexedDb/nativeMediaTaskRepository';
import { readNativeOutputHistory } from '../indexedDb/nativeOutputHistory';
import { syncNativeOutputHistory } from '../ai/nativeMedia/nativeOutputHistorySync';

const req = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error ?? new Error('项目历史读取失败'));
});

type HistoryRow = ProjectModelTransferHistoryRow['value'];

function checkedHistory(rows: ProjectModelTransferHistoryRow[]) {
  if (rows.length > PROJECT_EXCHANGE_LIMITS.values || new TextEncoder().encode(projectModelSourceToken(rows)).byteLength > PROJECT_EXCHANGE_LIMITS.bundleBytes) {
    throw new Error('项目历史超过归档上限，未截断导出');
  }
  return rows;
}

/** 同时间戳的批次可能跨页。整组留到下一页读取，不能跳过边界处的同毫秒产物。 */
async function readFolderHistory(projectId: string, canvasIds: string[]): Promise<ProjectModelTransferHistoryRow[]> {
  const scopes = new Set([projectId, ...canvasIds]);
  const [conversations, memories] = await Promise.all([
    projectStoreRead<HistoryRow[]>(projectId, { op: 'chatConversations' }),
    projectStoreRead<HistoryRow[]>(projectId, { op: 'projectMemories' }),
  ]);
  const rows: ProjectModelTransferHistoryRow[] = [];
  function append(kind: ProjectModelTransferHistoryRow['kind'], value: HistoryRow) {
    if (!scopes.has(value.projectId)) throw new Error('历史记录归属异常，未导出项目');
    rows.push({ kind, value, sourceNamespace: `native:${projectId}`, archiveOriginId: '' });
    if (rows.length > PROJECT_EXCHANGE_LIMITS.values) throw new Error('项目历史超过归档上限，未截断导出');
  }
  // 升级前的 sourceToken 按 IndexedDB 的项目、时间和主键顺序生成，接续时保持一致。
  const order = new Map([...scopes].map((scope, index) => [scope, index]));
  const byTime = (field: 'updatedAt' | 'timestamp') => (left: HistoryRow, right: HistoryRow) =>
    (order.get(left.projectId) ?? -1) - (order.get(right.projectId) ?? -1)
    || Number(left[field]) - Number(right[field]) || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
  const active = conversations.filter((row) => !row.deletedAt).sort(byTime('updatedAt'));
  for (const item of active) append('conversation', item);
  const limit = 5000;
  for (const conversation of active) {
    let afterSequence = -1;
    for (;;) {
      const page = await projectStoreRead<Array<HistoryRow & { sequence: number }>>(projectId,
        { op: 'chatMessages', conversationId: conversation.id, afterSequence, limit });
      for (const message of page) {
        if (message.conversationId !== conversation.id || message.projectId !== conversation.projectId
          || !Number.isSafeInteger(message.sequence) || message.sequence <= afterSequence) throw new Error('会话消息归属或顺序异常，未导出项目');
        append('message', message);
        afterSequence = message.sequence;
      }
      if (page.length < limit) break;
    }
  }
  for (const item of memories.sort(byTime('updatedAt'))) append('memory', item);
  for (const canvasId of new Set(canvasIds)) {
    const outputs: HistoryRow[] = [];
    let beforeTimestamp: number | undefined;
    for (;;) {
      const page: Array<HistoryRow & { timestamp: number }> = await projectStoreRead(projectId,
        { op: 'outputHistory', canvasId, beforeTimestamp, limit });
      const boundary = page.length === limit ? page[page.length - 1].timestamp : undefined;
      for (const output of page) {
        if (output.projectId !== canvasId || !Number.isSafeInteger(output.timestamp)) throw new Error('输出历史归属异常，未导出项目');
        if (output.timestamp !== boundary) outputs.push(output);
      }
      if (boundary === undefined) break;
      if (page[0].timestamp === boundary || (beforeTimestamp !== undefined && boundary + 1 >= beforeTimestamp)) {
        throw new Error('同一时刻输出历史超过归档分页上限，未截断导出');
      }
      beforeTimestamp = boundary + 1;
    }
    for (const item of outputs.sort(byTime('timestamp'))) append('output', item);
  }
  return checkedHistory(rows);
}

/** 一次旧库只读事务覆盖项目根、活动与墓碑画布的阅读历史。 */
async function readHistory(projectId: string, canvasIds: string[]): Promise<ProjectModelTransferHistoryRow[]> {
  if (await usesFolderExports(projectId)) return readFolderHistory(projectId, canvasIds);
  const database = await openDB();
  const owners = [...new Set([projectId, ...canvasIds])];
  return new Promise((resolve, reject) => {
    const tx = database.transaction([STORE_CHAT_CONVERSATIONS, STORE_CHAT_MESSAGES, STORE_PROJECT_MEMORIES, STORE_HISTORY, STORE_METADATA], 'readonly');
    let result: ProjectModelTransferHistoryRow[] | undefined, failure: unknown;
    const read = async () => {
      const range = (id: string) => IDBKeyRange.bound([id, 0], [id, Infinity]);
      const [conversations, memories, outputs] = await Promise.all([
        Promise.all(owners.map((id) => req(tx.objectStore(STORE_CHAT_CONVERSATIONS).index('projectId_updatedAt').getAll(range(id))))),
        Promise.all(owners.map((id) => req(tx.objectStore(STORE_PROJECT_MEMORIES).index('projectId_updatedAt').getAll(range(id))))),
        Promise.all(canvasIds.map((id) => req(tx.objectStore(STORE_HISTORY).index('projectId_timestamp_id')
          .getAll(IDBKeyRange.bound([id, -Infinity], [id, Infinity, []]))))),
      ]);
      const active = conversations.flat().filter((row) => !row.deletedAt) as Array<{ id: string; projectId: string; [field: string]: unknown }>;
      const messages = (await Promise.all(active.map((row) => req(tx.objectStore(STORE_CHAT_MESSAGES).index('conversationId_sequence')
        .getAll(IDBKeyRange.bound([row.id, 0], [row.id, Infinity])))))).flat() as Array<{ id: string; projectId: string; conversationId: string; [field: string]: unknown }>;
      const byConversation = new Map(active.map((row) => [row.id, row.projectId]));
      if (messages.some((row) => !byConversation.has(row.conversationId) || byConversation.get(row.conversationId) !== row.projectId)) {
        throw new Error('会话消息归属异常，未导出项目');
      }
      const make = (kind: ProjectModelTransferHistoryRow['kind'], value: ProjectModelTransferHistoryRow['value']): ProjectModelTransferHistoryRow =>
        ({ kind, sourceNamespace: `native:${projectId}`, archiveOriginId: '', value });
      const readableOutputs: ProjectModelTransferHistoryRow['value'][] = [];
      for (const value of outputs.flat() as ProjectModelTransferHistoryRow['value'][]) {
        if (await req(tx.objectStore(STORE_METADATA).getKey(`forgotten-missing-history:${encodeURIComponent(value.id)}`)) === undefined) readableOutputs.push(value);
      }
      const rows = [...active.map((value) => make('conversation', value)), ...messages.map((value) => make('message', value)),
        ...memories.flat().map((value) => make('memory', value)), ...readableOutputs.map((value) => make('output', value))];
      return checkedHistory(rows);
    };
    void read().then((value) => { result = value; }, (error: unknown) => { failure = error; try { tx.abort(); } catch { reject(error); } });
    tx.oncomplete = () => result ? resolve(result) : reject(failure ?? new Error('项目历史捕获失败'));
    tx.onabort = () => reject(failure ?? tx.error ?? new Error('项目历史捕获失败'));
  });
}

type ArchiveMediaResult = NonNullable<ProjectModelTransferCapture['nativeMediaResults']>[number];

/** 仅导出产物文件闭包；未交付/已结束跟踪的同步文件也保留，不导出任务执行权。 */
export function nativeMediaResultsForArchive(records: readonly NativeMediaTaskRecord[], canvasIds: ReadonlySet<string>,
  rootMedia?: Set<ArchiveMediaResult>): ArchiveMediaResult[] {
  return records.filter((record) => canvasIds.has(record.canvasId)).flatMap((record) => {
    const cached = nativeMediaLocalOutputs(record);
    const outputs = cached.length ? cached : record.status === 'delivered' && record.resultRelativePath
      ? [{ relativePath: record.resultRelativePath, category: record.category }] : [];
    return outputs.map((file, ordinal) => {
      const result: ArchiveMediaResult = { operationId: record.operationId, ...(record.apimartImageBatch || record.localResults ? { ordinal } : {}),
        canvasId: record.canvasId, relativePath: file.relativePath, category: file.category, providerConfigId: record.providerConfigId, createdAt: record.createdAt,
        ...(record.origin ? { origin: record.origin } : {}), ...(record.resultRootRef ? { storageRootRef: record.resultRootRef } : {}),
        ...(record.status === 'delivered' ? { delivered: true as const } : {}),
        ...('bytes' in file && typeof file.bytes === 'number' && 'sha256' in file && typeof file.sha256 === 'string'
          ? { bytes: file.bytes, sha256: file.sha256 } : {}) };
      if ('storage' in file && (file.storage === 'project-root-image-v1' || file.storage === 'project-root-video-v1')) rootMedia?.add(result);
      return result;
    });
  }).sort((left, right) => left.operationId.localeCompare(right.operationId) || (left.ordinal ?? 0) - (right.ordinal ?? 0));
}

type ArchiveAggregate = ProjectModelTransferCapture['aggregate'];
type RootImageReference = { relativePath: unknown; artifactId?: string; bytes?: number; sha256?: string };
type VerifiedRootImageRename = { path: string; bytes: number; sha256: string };
type RootImageRenames = ReadonlyMap<string, VerifiedRootImageRename>;
const rootImageKey = (relativePath: string, bytes: number, sha256: string) => JSON.stringify([relativePath, bytes, sha256]);

/** 只修正本次归档的文件引用，原始生成回执和已冻结的版本保持原样。 */
async function projectArchiveRootMediaPaths(project: ArchiveAggregate['project'], canvases: ArchiveAggregate['canvases'],
  rootMedia: ReadonlySet<ArchiveMediaResult>, history: ProjectModelTransferHistoryRow[]) {
  const rootRef = project.storageRootRef;
  const display = createNativeMediaDisplayResolver(project);
  const renames = new Map<string, VerifiedRootImageRename>();
  let root: Promise<{ directory: string; names: Set<string> } | undefined> | undefined;
  const getRoot = () => root ??= (async () => {
    const directory = await display.directory(rootRef);
    return { directory, names: new Set((await readDir(directory)).map((entry) => entry.name)) };
  })().catch(() => undefined);
  let placements: ReturnType<typeof listNamedImagePlacements> | undefined;
  const readPlacements = () => placements ??= listNamedImagePlacements(project.id);
  const claimed = async (file: RootImageReference, other?: string) => (await readPlacements()).some((entry) =>
    (!file.artifactId || file.artifactId === entry.artifactId) && entry.rootRef === rootRef && entry.bytes === file.bytes && entry.sha256 === file.sha256
    && typeof file.relativePath === 'string' && entry.paths.includes(file.relativePath) && (!other || entry.paths.includes(other)));
  const missingName = async (relativePath: unknown) => isNativePlacedImagePath(relativePath)
    && (await getRoot())?.names.has(relativePath) === false;
  const renamed = async (bound: unknown, file: RootImageReference) => {
    const { relativePath, bytes, sha256 } = file;
    if (bound !== rootRef || !isNativePlacedImagePath(relativePath) || bytes === undefined || sha256 === undefined
      || !(await missingName(relativePath) || await claimed(file))) return;
    const result = await display.rootImage(rootRef, { relativePath, artifactId: file.artifactId, bytes, sha256 }).catch(() => undefined);
    if (!result || result.relativePath === relativePath) return;
    renames.set(rootImageKey(relativePath, bytes, sha256), { path: result.relativePath, bytes, sha256 });
    return result;
  };
  const rewriteNode = async (value: Record<string, unknown>, relativePath: string, currentPath: string) => {
    const binding = await getRoot();
    const matches = (field: unknown) => {
      if (typeof field !== 'string') return false;
      const localPath = binding && getRelativeAssetPath(localMediaUrlToPath(field) ?? field, binding.directory);
      return [field, localPath].some((path) => path === relativePath || path === currentPath);
    };
    const result: Record<string, unknown> = { ...value, relativePath: currentPath };
    for (const field of ['imageUrl', 'output', 'sourceUrl', 'thumbnailUrl']) if (matches(value[field])) result[field] = currentPath;
    if (matches(value.filePath)) delete result.filePath;
    return result;
  };

  for (const file of rootMedia) {
    const directory = file.category === 'video' ? await display.directory(rootRef) : (await getRoot())?.directory;
    const artifact = nativeMediaOutputArtifactId(file.operationId, file.ordinal ?? 0);
    if (directory && file.bytes && file.sha256 !== undefined && isNativeMediaResultArtifact(artifact)
      && (file.storageRootRef ?? rootRef) === rootRef
      && await nativeGeneratedMediaTrashState(project.id, rootRef, directory,
        artifact, file.relativePath, { bytes: file.bytes, sha256: file.sha256 })) {
      if (file.category === 'video') throw new Error('此项目还有已移入项目回收站的生成视频。请在生成历史中恢复原文件后再导出。');
      throw new Error('此项目还有已移入项目回收站的生成图片。请在生成历史中恢复原文件后再导出。');
    }
    if (file.category === 'video') continue;
    const current = await renamed(file.storageRootRef ?? rootRef, file);
    if (current) file.relativePath = current.relativePath;
  }
  const projectedCanvases = [];
  for (const canvas of canvases) {
    let changed = false;
    const nodes = [];
    for (const node of canvas.nodes) {
      const entry = node as { data?: Record<string, unknown> } | null;
      const data = entry?.data, proof = readNativeRootMediaProof(data?.nativeRootImage);
      const relativePath = data?.relativePath;
      const current = data && proof && isNativePlacedImageArtifact(data.artifactId) && typeof relativePath === 'string'
        ? await renamed(data.storageRootRef ?? canvas.storageRootRef, { relativePath, artifactId: data.artifactId, ...proof }) : undefined;
      if (!current || !data || typeof relativePath !== 'string') { nodes.push(node); continue; }
      const next = await rewriteNode(data, relativePath, current.relativePath);
      const { label, displayLabel } = nativeRootImageRenamePatch(data as unknown as BaseNodeData, current);
      next.fileName = current.relativePath.split('/').at(-1);
      if (label !== undefined) next.label = label;
      if (displayLabel !== undefined) next.displayLabel = displayLabel;
      nodes.push({ ...entry, data: next });
      changed = true;
    }
    projectedCanvases.push(changed ? { ...canvas, nodes } : canvas);
  }

  type OutputHistoryProof = Awaited<ReturnType<typeof readNativeOutputHistory>>[number];
  const proofs = new Map<string, Map<string, OutputHistoryProof>>();
  const projectedHistory = [];
  for (const row of history) {
    const { id, projectId, relativePath, storageRootRef } = row.value;
    if (row.kind !== 'output' || !id.startsWith('hist-native-') || storageRootRef !== rootRef
      || typeof relativePath !== 'string') { projectedHistory.push(row); continue; }
    let entries = proofs.get(projectId);
    if (!entries) {
      const outputs = await readNativeOutputHistory(projectId).catch(() => []);
      entries = new Map(outputs.filter((entry) => entry.storage === 'project-root-image-v1' && entry.rootRef === rootRef)
        .map((entry) => [entry.entry.id, entry]));
      proofs.set(projectId, entries);
    }
    const proof = entries.get(id);
    const current = proof && (proof.relativePath === relativePath || await claimed(proof, relativePath))
      ? await renamed(proof.rootRef, { ...proof, relativePath }) : undefined;
    if (!current) { projectedHistory.push(row); continue; }
    const value: ProjectModelTransferHistoryRow['value'] = { ...row.value,
      relativePath: current.relativePath, output: current.relativePath, mediaUrl: current.relativePath };
    delete value.filePath;
    projectedHistory.push({ ...row, value });
  }
  return { canvases: projectedCanvases, history: projectedHistory, renames };
}

export async function captureNativeProjectArchive(projectId: string, options: { followRootImageRenames?: boolean } = {}):
  Promise<{ value: ProjectModelTransferCapture; changeRevision: number; editorRecords: VideoEditorProjectRecord[]; renames?: RootImageRenames }> {
  const before = await readNativeProjectCapture(projectId);
  if (!before) throw new Error('项目不存在');
  // 剪辑写入推进 changeRevision；前后围栏避免检查后漏掉并发写入。
  const { listNativeVideoEditorProjectsForProject } = await import('../indexedDb/nativeVideoEditorRepository');
  const allEditors = await listNativeVideoEditorProjectsForProject(projectId);
  const retired = await listNativeRetiredCanvasIds(projectId);
  // outbox先按原画布投影，再冻结旧库历史；这里只处理新项目，不迁移旧项目。
  for (const canvasId of [...before.aggregate.canvases.map((canvas) => canvas.id), ...retired]) await syncNativeOutputHistory(canvasId);
  const activeCanvasIds = new Set(before.aggregate.canvases.map((canvas) => canvas.id));
  const retiredCanvasIds = new Set(retired);
  if (allEditors.some((record) => !activeCanvasIds.has(record.projectId) && !retiredCanvasIds.has(record.projectId))) {
    throw new Error('剪辑工程缺少对应的活动画布或墓碑');
  }
  const editorRecords = allEditors.filter((record) => activeCanvasIds.has(record.projectId));
  const retiredEditorRecords = allEditors.filter((record) => retiredCanvasIds.has(record.projectId));
  const { listNativeMediaTasks } = await import('../indexedDb/nativeMediaTaskRepository');
  const mediaRecords = await listNativeMediaTasks(projectId), mediaCanvases = new Set([...activeCanvasIds, ...retiredCanvasIds]);
  const rootMedia = options.followRootImageRenames ? new Set<ArchiveMediaResult>() : undefined;
  const nativeMediaResults = nativeMediaResultsForArchive(mediaRecords, mediaCanvases, rootMedia);
  const { listNativeWorkflowRetainedOutputs } = await import('../ai/nativeMedia/nativeWorkflowTasks');
  const { listNativeBuiltinImageRetainedOutputs } = await import('../ai/nativeMedia/nativeBuiltinImageTask');
  const retainedOutputs = [...await listNativeWorkflowRetainedOutputs(projectId), ...await listNativeBuiltinImageRetainedOutputs(projectId)];
  for (const output of retainedOutputs) {
    const original = mediaRecords.find((row) => row.operationId === output.operationId && row.canvasId === output.canvasId);
    if (!original || !mediaCanvases.has(output.canvasId)) throw new Error('已保留工作流产物缺少原画布或任务身份');
    // sidecar保留服务商顺序，主结果集合可能按请求类别前置；文件闭包不将同一字节引用重复分配身份。
    if (nativeMediaResults.some((file) => file.operationId === output.operationId && file.relativePath === output.relativePath && file.category === output.category)) continue;
    const namedRoot = output.storage === 'project-root-image-v1' || output.storage === 'project-root-video-v1';
    const retained: ArchiveMediaResult = { operationId: output.operationId, ordinal: output.ordinal, canvasId: output.canvasId,
      relativePath: output.relativePath, category: output.category, providerConfigId: original.providerConfigId, createdAt: original.createdAt,
      ...(namedRoot ? { bytes: output.bytes, sha256: output.sha256 } : {}),
      ...(original.origin ? { origin: original.origin } : {}), ...(original.resultRootRef ? { storageRootRef: original.resultRootRef } : {}) };
    if (namedRoot) rootMedia?.add(retained);
    nativeMediaResults.push(retained);
  }
  const { readNativeAssetsForProject } = await import('../indexedDb/nativeAssetRepository');
  const { listNativeEditorMediaArtifactsForProject } = await import('../indexedDb/nativeEditorMediaTaskRepository');
  const nativeEditorMediaArtifacts = await listNativeEditorMediaArtifactsForProject(projectId);
  const assetMetadata = (await readNativeAssetsForProject(projectId)).map((record) => ({
    assetId: record.assetId, rootRef: record.rootRef, path: record.relativePath, ownerId: record.ownerId,
    bytes: record.bytes, sha256: record.sha256, ...(record.tags ? { tags: record.tags } : {}),
    ...(record.images ? { images: record.images } : {}),
  })).sort((left, right) => left.assetId.localeCompare(right.assetId));
  const previousHistory = await readHistory(projectId, [...before.aggregate.canvases.map((item) => item.id), ...retired]);
  // 更新和恢复的捕获仍按数据库中的原始材料比较，仅新归档及其校验使用已核实的当前文件名。
  const projection = rootMedia && await projectArchiveRootMediaPaths(before.aggregate.project, before.aggregate.canvases, rootMedia, previousHistory);
  const canvases = projection?.canvases ?? before.aggregate.canvases, history = projection?.history ?? previousHistory;
  nativeMediaResults.sort((left, right) => left.operationId.localeCompare(right.operationId) || (left.ordinal ?? 0) - (right.ordinal ?? 0)
    || left.relativePath.localeCompare(right.relativePath));
  const after = await readNativeProjectCapture(projectId);
  if (!after || before.changeRevision !== after.changeRevision || !configValuesEqual(before.exchange, after.exchange)) throw new Error('项目在捕获期间变化，请重试');
  const aggregate = { ...before.aggregate, canvases, previews: [], bindings: retired.map((id) => ({ namespace: 'legacy-canvas' as const,
    legacyId: id, projectId, canvasId: id, storageRootRef: before.aggregate.project.storageRootRef, sourceEpoch: 0, retired: true as const })) };
  // 已发布导出和待续接更新沿用原快照指纹，卡片展示证据只用于验证本次归档的文件映射。
  const mediaSourceIdentity = nativeMediaResults.map(({ storageRootRef: _root, delivered: _delivered, bytes: _bytes, sha256: _sha256, ...identity }) => identity);
  const sourceToken = await sha256BytesHex(new TextEncoder().encode(projectModelSourceToken({ aggregate, history,
    ...(editorRecords.length ? { editorRecords } : {}),
    ...(retiredEditorRecords.length ? { retiredEditorRecords } : {}),
    ...(mediaSourceIdentity.length ? { nativeMediaResults: mediaSourceIdentity } : {}),
    ...(nativeEditorMediaArtifacts.length ? { nativeEditorMediaArtifacts } : {}),
    ...(assetMetadata.length ? { assetMetadata } : {}), exchange: before.exchange })));
  return { changeRevision: before.changeRevision, editorRecords, ...(projection?.renames.size ? { renames: projection.renames } : {}),
    value: { schemaVersion: 1, generation: 1, sessionId: 'native-project',
    sessionRevision: before.changeRevision, aggregate, exchange: before.exchange, historyBindings: [], history, editorRecords,
    retiredEditorRecords, nativeMediaResults, nativeEditorMediaArtifacts, assetMetadata, sourceToken, includesHistory: true } };
}

async function assertCurrent(expected: ProjectModelTransferCapture): Promise<void> {
  const latest = await captureNativeProjectArchive(expected.aggregate.project.id, { followRootImageRenames: true });
  if (latest.value.sourceToken !== expected.sourceToken || latest.changeRevision !== expected.sessionRevision) throw new Error('项目或历史在导出期间变化，请重试');
}

/** 只改本次归档快照；全局字节先以原生受控复制物化到独立目录。 */
export interface NativeGlobalRecoveryFile { assetId: string; rootRef: string; path: string; bytes: number; sha256: string }
/** 原文件定位仅用于本次复制，不能进入归档正文或恢复回执。 */
export type NativeArchiveCopySource = ProjectModelArchiveAsset & { localAbsolutePath: string; referenceDigest?: string };
type GlobalArchiveMaterialOptions = { files: NativeGlobalRecoveryFile[] }
  & ({ preview?: false } | { preview: true; copySources?: NativeArchiveCopySource[] });
export async function verifyNativeGlobalRecoverySources(capture: ProjectModelTransferCapture, files: readonly NativeGlobalRecoveryFile[]): Promise<void> {
  if (!files.length) return;
  const root = await getGlobalFilesDir(); if (!root) throw new Error('原全局素材目录不可用，未更新项目');
  const references = nativeGlobalAssetReferenceRows(capture);
  for (const file of files) {
    const index = await getAssetIndexById(file.assetId);
    const relative = index && getRelativeAssetPath(index.path, root);
    if (!index || index.source !== 'global' || index.status !== 'online' || !relative
      || !references.some((row) => (typeof row.imageAssetId === 'string' && row.imageAssetId ? row.imageAssetId
        : typeof row.assetId === 'string' && row.assetId ? row.assetId : undefined) === file.assetId)) throw new Error('原全局素材身份或目录已变化，原操作保留');
    const actual = await invoke<ArchiveAssetDigest[]>('inspect_project_archive_assets', { assetsDir: root, selectedPaths: [safeExchangePath(relative)] });
    if (actual.length !== 1 || actual[0].path !== relative || actual[0].bytes !== file.bytes || actual[0].sha256 !== file.sha256) throw new Error('原全局素材字节已变化，未更新项目');
  }
}
export async function materializeNativeArchiveGlobalAssets(capture: ProjectModelTransferCapture, operationId: string,
  recovery?: GlobalArchiveMaterialOptions): Promise<ProjectModelTransferCapture> {
  const portable = structuredClone(capture), references: Array<{ row: Record<string, unknown>; id: string }> = [];
  const indexes = new Map<string, Awaited<ReturnType<typeof getAssetIndexById>>>();
  for (const record of nativeGlobalAssetReferenceRows(portable)) {
    if (record.assetSource === 'project' && (typeof record.relativePath === 'string' || typeof record.imageRelativePath === 'string')) continue;
    const candidate = typeof record.imageAssetId === 'string' && record.imageAssetId ? record.imageAssetId
      : typeof record.assetId === 'string' && record.assetId ? record.assetId : undefined;
    if (!candidate) throw new Error('全局素材缺少身份，无法完整导出');
    if (!indexes.has(candidate)) indexes.set(candidate, await getAssetIndexById(candidate));
    const index = indexes.get(candidate);
    if (!index && (record.assetSource === 'global' || record.imageAssetId)) throw new Error('全局素材索引缺失，无法完整导出');
    if (index?.source === 'global') references.push({ row: record, id: candidate });
  }
  if (!references.length) return portable;
  const globalRoot = await getGlobalFilesDir();
  if (!globalRoot) throw new Error('全局素材目录不可用');
  const sources = new Map<string, string>();
  for (const { id } of references) {
    const index = indexes.get(id);
    if (!index || index.status !== 'online' || index.source !== 'global') throw new Error('全局素材离线，无法完整导出');
    const relative = getRelativeAssetPath(index.path, globalRoot);
    if (!relative) throw new Error('全局素材不属于受权目录，无法导出');
    sources.set(id, safeExchangePath(relative));
  }
  const paths = [...new Set(sources.values())];
  const scanned = await invoke<ArchiveAssetDigest[]>('inspect_project_archive_assets', { assetsDir: globalRoot, selectedPaths: paths });
  const scannedByPath = new Map(scanned.map((item) => [item.path, item]));
  const firstId = new Map<string, string>();
  for (const [id, path] of sources) {
    const previous = firstId.get(path);
    if (previous === undefined || id < previous) firstId.set(path, id);
  }
  if (scanned.length !== paths.length || paths.some((path) => !scannedByPath.has(path))) throw new Error('全局素材缺失，无法完整导出');
  const publicationId = `global-${operationId}`, destination = new Map<string, string>();
  const assets = await Promise.all(paths.map(async (path) => {
    const source = scannedByPath.get(path)!;
    const suffix = path.split('.').pop()?.toLowerCase() ?? 'bin', ext = /^[a-z0-9]{1,16}$/.test(suffix) ? suffix : 'bin';
    const sourceId = firstId.get(path)!;
    const name = `global-${await sha256BytesHex(new TextEncoder().encode(sourceId))}.${ext}`;
    destination.set(path, `${PROJECT_ARCHIVE_ASSETS_DIRECTORY}/${publicationId}/${name}`);
    return { path, sourceRootRef: 'global', destinationPath: name, bytes: source.bytes, sha256: source.sha256 };
  }));
  let copied: ArchiveAssetDigest[];
  if (recovery?.preview) {
    const { copySources } = recovery;
    // 预览只投影将来会用的相对路径，摘要取自已核对的原全局素材，不在项目根创建副本。
    copied = assets.map((asset) => {
      const projected = { path: destination.get(asset.path)!, bytes: asset.bytes, sha256: asset.sha256 };
      copySources?.push({ ...projected, rootRef: portable.aggregate.project.storageRootRef,
        localAbsolutePath: joinPath(globalRoot, asset.path) });
      return projected;
    });
  } else {
    const projectDir = await invoke<string>('resolve_native_project_media_root', { projectId: capture.aggregate.project.id });
    const publicationDirectory = `${projectDir.replace(/[\\/]+$/, '')}/${PROJECT_ARCHIVE_ASSETS_DIRECTORY}/${publicationId}`;
    if (!await exists(publicationDirectory)) {
      try { await invoke('publish_project_import_assets', { stagingDir: globalRoot, projectDir, operationId: publicationId,
        sourceRoots: [{ rootRef: 'global', directory: globalRoot }], assets }); }
      catch (error) { if (!await exists(publicationDirectory)) throw error; }
    }
    // 同操作只能核验原副本，不能覆盖；完整集合也须相同，不能复用部分或换过来源的目录。
    const published = await invoke<ArchiveAssetDigest[]>('inspect_project_archive_assets', { assetsDir: publicationDirectory });
    if (published.length !== assets.length || assets.some((asset) => !published.some((file) => file.path === asset.destinationPath
      && file.bytes === asset.bytes && file.sha256 === asset.sha256))) throw new Error('原全局素材发布内容与本轮冻结清单不一致，未覆盖原副本');
    copied = await invoke<ArchiveAssetDigest[]>('inspect_project_archive_assets', { assetsDir: projectDir,
      selectedPaths: assets.map((item) => destination.get(item.path)!) });
    if (copied.length !== assets.length || assets.some((item) => !copied.some((found) => found.path === destination.get(item.path)
      && found.bytes === item.bytes && found.sha256 === item.sha256))) throw new Error('全局素材副本校验失败，未导出');
  }
  const logicalRoot = portable.exchange?.identities.find((item) => item.kind === 'storage-root'
    && item.localId === portable.aggregate.project.storageRootRef)?.sourceId;
  if (portable.exchange && logicalRoot) for (const asset of assets) {
    const filename = asset.destinationPath.replace(/\.[^.]+$/, '');
    const previous = portable.exchange.fileBindings.filter((item) => item.rootRef === logicalRoot
      && /^global-[a-f0-9-]{36}\//.test(projectArchiveAssetSuffix(item.localRelativePath) ?? '')
      && item.localRelativePath.split('/').at(-1)?.replace(/\.[^.]+$/, '') === filename);
    if (previous.length > 1) throw new Error('全局素材的旧身份映射不唯一');
    if (previous[0]) previous[0].localRelativePath = destination.get(asset.path)!;
  }
  const copiedByPath = new Map(copied.map((item) => [item.path, item]));
  for (const { row, id } of references) {
    const path = destination.get(sources.get(id)!);
    if (!path) throw new Error('全局素材映射缺失');
    if (recovery) {
      const source = copiedByPath.get(path)!;
      if (!recovery.files.some((item) => item.assetId === id)) recovery.files.push({ assetId: id,
        rootRef: portable.aggregate.project.storageRootRef, path, bytes: source.bytes, sha256: source.sha256 });
      row.assetSource = 'project';
      if (row.imageAssetId) row.imageRelativePath = path;
    } else {
      delete row.assetSource; delete row.assetId; delete row.imageAssetId; delete row.imageRelativePath;
    }
    delete row.filePath; delete row.imageUrl; delete row.audioUrl; delete row.videoUrl; delete row.url; delete row.output; delete row.imageNodeId; delete row.sourceNodeId;
    row.storageRootRef = portable.aggregate.project.storageRootRef; row.relativePath = path;
  }
  return portable;
}

/** 已归档文件保持逻辑身份，只改本次原生端口读取的本机路径。 */
async function rebindArchiveRootImages(capture: ProjectModelTransferCapture, renames?: RootImageRenames): Promise<void> {
  const exchange = capture.exchange;
  if (!exchange || !renames?.size) return;
  const root = exchange.identities.find((identity) => identity.kind === 'storage-root'
    && identity.localId === capture.aggregate.project.storageRootRef)?.sourceId;
  const head = exchange.bundle.revisions.find((revision) => revision.canonicalVersion === exchange.localHead.canonicalVersion
    && revision.revisionId === exchange.localHead.revisionId);
  if (!root || head?.canonicalVersion !== 2) return;
  const files = new Map(readProjectArchiveV4Files(head.snapshot).filter((file) => file.rootRef === root).map((file) => [file.id, file]));
  const media = new Map(head.snapshot.media.map((item) => [item.id, item]));
  const digestKey = (proof: { bytes: number; sha256: string }) => JSON.stringify([proof.bytes, proof.sha256]);
  const digestCounts = new Map<string, number>(), destinations = new Map<string, Set<string>>();
  for (const file of files.values()) {
    const proof = media.get(file.mediaId);
    if (proof) { const key = digestKey(proof); digestCounts.set(key, (digestCounts.get(key) ?? 0) + 1); }
  }
  for (const rename of renames.values()) {
    const key = digestKey(rename), paths = destinations.get(key) ?? new Set<string>();
    paths.add(rename.path); destinations.set(key, paths);
  }
  const display = createNativeMediaDisplayResolver(capture.aggregate.project);
  const pathKey = (path: string) => path.normalize('NFC').toLowerCase();
  const bindings = exchange.fileBindings.filter((binding) => binding.rootRef === root);
  const occupied = new Map(bindings.map((binding) => [pathKey(binding.localRelativePath), binding.id]));
  for (const binding of bindings) {
    if (!isNativePlacedImagePath(binding.localRelativePath)) continue;
    const file = files.get(binding.id);
    const proof = file && file.relativePath === binding.relativePath && media.get(file.mediaId);
    if (!proof) continue;
    let next = renames.get(rootImageKey(binding.localRelativePath, proof.bytes, proof.sha256))?.path;
    const logicalPath = renames.get(rootImageKey(binding.relativePath, proof.bytes, proof.sha256))?.path;
    const key = digestKey(proof), paths = destinations.get(key);
    // 首次归档可能已使用第二个文件名。只有冻结版本和当前改名结果各自唯一时，才能核验这个中间路径。
    const candidate = logicalPath ?? (paths?.size === 1 && digestCounts.get(key) === 1 ? [...paths][0] : undefined);
    if (!next && candidate) {
      const current = await display.rootImage(capture.aggregate.project.storageRootRef,
        { relativePath: binding.localRelativePath, bytes: proof.bytes, sha256: proof.sha256 }).catch(() => undefined);
      if (current?.relativePath === candidate) next = candidate;
    }
    if (!next) continue;
    const owner = occupied.get(pathKey(next));
    if (owner && owner !== binding.id) continue;
    binding.localRelativePath = next;
    occupied.set(pathKey(next), binding.id);
  }
}

async function prepareNativeArchiveMaterial(capture: ProjectModelTransferCapture, operationId: string,
  port: ReturnType<typeof createBoundProjectModelArchiveExportPort>, renames?: RootImageRenames, copySources?: NativeArchiveCopySource[]) {
  const globalFiles: NativeGlobalRecoveryFile[] = [];
  const portable = await materializeNativeArchiveGlobalAssets(capture, operationId,
    copySources ? { files: globalFiles, preview: true, copySources } : { files: globalFiles });
  await rebindArchiveRootImages(portable, renames);
  const original = await port.inspectAssets(portable, copySources ? globalFiles : undefined);
  const { captureNativeArchiveAssetSnapshots, rebindNativeAssetReferenceFiles } = await import('../nativeProjectAssetRecovery');
  const captured = await captureNativeArchiveAssetSnapshots(portable, original, globalFiles, { allowImportedFileWithoutIndex: true });
  const { freezeNativeAssetImageReferences } = await import('../nativeAssetReferenceFiles');
  const frozen = await freezeNativeAssetImageReferences(capture.aggregate.project.id, operationId, captured, copySources);
  portable.assetMetadata = frozen.snapshots; rebindNativeAssetReferenceFiles(portable, frozen.referenceFiles);
  const assets = await port.inspectAssets(portable, copySources ? [...globalFiles, ...frozen.referenceFiles] : undefined);
  return { portable, assets };
}

const activeNativeExports: Set<string> = import.meta.hot?.data.activeNativeExports ?? new Set();
if (import.meta.hot) import.meta.hot.data.activeNativeExports = activeNativeExports;
const ARCHIVE_OUTPUT_OCCUPIED = 'project-archive-output-occupied';
class ArchiveOutputOccupiedError extends Error {}

/** 保存对话框选定后捕获完整材料，登记 journal，再使用原生回执发布。 */
export async function exportNativeProjectArchive(projectId: string): Promise<ProjectExportResult | null> {
  if (!isTauriEnv()) throw new Error('项目导出仅在桌面版可用');
  if (await usesFolderExports(projectId)) await assertFolderExportAvailable(projectId);
  const initial = await readNativeProjectCapture(projectId);
  if (!initial) throw new Error('项目不存在');
  const defaultPath = `${sanitizeFileName(initial.aggregate.project.name || '项目')}.aicanvas`;
  let destination = await chooseProjectArchiveDestination(defaultPath);
  while (destination) {
    try { return await exportToDestination(projectId, destination); }
    catch (error) {
      if (!(error instanceof ArchiveOutputOccupiedError)) throw error;
      // 此时旧操作已撤销，编辑锁已释放。重新确认后用新操作捕获当前项目。
      destination = await chooseProjectArchiveDestination(defaultPath, destination.outputPath);
    }
  }
  return null;
}

async function exportToDestination(projectId: string, destination: ProjectArchiveDestination): Promise<ProjectExportResult> {
  const source = await captureNativeProjectArchive(projectId, { followRootImageRenames: true });
  const owners = [...new Set([projectId, ...source.value.aggregate.episodes.map((item) => item.id),
    ...source.value.aggregate.canvases.map((item) => item.id)])].sort();
  const operationId = crypto.randomUUID(), port = createBoundProjectModelArchiveExportPort(projectId, destination);
  const lock = async (index: number): Promise<ProjectExportResult> => {
    if (index < owners.length) return withEpisodeEditorWrite(owners[index], () => lock(index + 1));
    const { portable, assets } = await prepareNativeArchiveMaterial(source.value, operationId, port, source.renames);
    const prepared = await prepareProjectModelArchiveCapture(portable, assets);
    const mediaById = new Map(prepared.snapshot.media.map((m) => [m.id, m]));
    const entries = await serializeProjectArchiveV4(prepared.payload, { packageId: prepared.exchange.bundle.packageId, exportedAt: Date.now() },
      prepared.exchange.bundle.files.map((file) => { const media = mediaById.get(file.mediaId)!;
        return { path: file.archivePath.slice(7), bytes: media.bytes, sha256: media.sha256 }; }));
    await assertCurrent(source.value);
    let operation = await prepareNativeProjectExport({ operationId, projectId, expectedChangeRevision: source.changeRevision,
      expectedExchange: source.value.exchange, exchange: prepared.exchange, includesHistory: true, sourceToken: source.value.sourceToken });
    operation = await advanceNativeProjectExport(operationId, operation.sequence, 'packing', undefined, { projectId });
    const receipt = await port.pack(operation, entries, portable, prepared.files, assets).catch(async (error: unknown) => {
      if (error !== ARCHIVE_OUTPUT_OCCUPIED && !(error instanceof Error && error.message === ARCHIVE_OUTPUT_OCCUPIED)) throw error;
      // 只有原生确认未写入目标时，才使用同一操作与序号解除待处理状态。
      await abandonNativeProjectExport(projectId, operationId, operation.sequence);
      throw new ArchiveOutputOccupiedError();
    });
    await port.verifyExportPublication(operation, receipt);
    operation = await advanceNativeProjectExport(operationId, operation.sequence, 'published', receipt, { projectId });
    await assertCurrent(source.value);
    await advanceNativeProjectExport(operationId, operation.sequence, 'registered', receipt, { projectId });
    return { filePath: destination.outputPath, assetCount: assets.length, archiveBytes: receipt.archiveBytes ?? 0,
      episodeCount: source.value.aggregate.episodes.length, operationId };
  };
  activeNativeExports.add(operationId);
  try { return await lock(0); }
  catch (error) {
    if (error instanceof ArchiveOutputOccupiedError) throw error;
    let operation: Awaited<ReturnType<typeof readNativeProjectExport>>;
    try { operation = await readNativeProjectExport(operationId, { projectId }); }
    catch (cause) { throw new Error(`导出结果未知，原操作 ${operationId} 已保留，请先核对`, { cause }); }
    if (operation) throw new Error(`导出未完成，原操作 ${operationId} 已保留；${error instanceof Error ? error.message : '请核对后续接'}`, { cause: error });
    throw error;
  } finally { activeNativeExports.delete(operationId); }
}

/** 确认原操作的原生文件；不会重新打包或覆盖。 */
export async function reconcileNativeProjectArchiveExport(operationId: string, projectId?: string): Promise<void> {
  let operation = await readNativeProjectExport(operationId, { projectId, adoptLegacy: true });
  if (!operation) throw new Error('导出操作不存在');
  if (operation.phase === 'registered') return;
  if (operation.phase !== 'packing' && operation.phase !== 'published') throw new Error('原导出尚未发布，请重新选择输出');
  const port = createBoundProjectModelArchiveExportPort(operation.projectId, '');
  const receipt = await port.recoverExportPublication(operation);
  if (operation.phase === 'packing') operation = await advanceNativeProjectExport(operationId, operation.sequence, 'published', receipt, { projectId: operation.projectId });
  const current = await captureNativeProjectArchive(operation.projectId, { followRootImageRenames: true });
  if (current.value.sourceToken !== operation.expectedToken || current.changeRevision !== operation.expectedChangeRevision) {
    throw new Error('原归档已发布，但项目或历史已变化，保留原回执待核对');
  }
  await advanceNativeProjectExport(operationId, operation.sequence, 'registered', receipt, { projectId: operation.projectId });
}

/** 按原项目和操作处理导出回执；结束登记保留磁盘上的原文件。 */
export async function settleNativeProjectArchiveExport(projectId: string, operationId: string, action: 'continue' | 'abandon'): Promise<void> {
  if (activeNativeExports.has(operationId)) throw new Error('原导出仍在运行，请稍后核对');
  const operation = await readNativeProjectExport(operationId, { projectId });
  if (!operation || operation.projectId !== projectId) throw new Error('原导出不属于当前项目');
  if (action === 'continue') return reconcileNativeProjectArchiveExport(operationId, projectId);
  await abandonNativeProjectExport(projectId, operationId, operation.sequence);
}

/** 复制使用独立来源和导入 journal，不修改源项目的协作 head。 */
export async function duplicateNativeProjectArchive(projectId: string, name: string): Promise<ProjectImportResult> {
  if (!isTauriEnv()) throw new Error('项目复制仅在桌面版可用');
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 256 || hasControlCharacters(name)) throw new Error('副本名称无效');
  const source = await captureNativeProjectArchive(projectId, { followRootImageRenames: true }), operationId = crypto.randomUUID();
  const owners = [...new Set([projectId, ...source.value.aggregate.episodes.map((item) => item.id),
    ...source.value.aggregate.canvases.map((item) => item.id)])].sort();
  const run = async (index: number): Promise<ProjectImportResult> => {
    if (index < owners.length) return withEpisodeEditorWrite(owners[index], () => run(index + 1));
    const port = createBoundProjectModelArchiveExportPort(projectId, '');
    const copySources: NativeArchiveCopySource[] = [];
    const { portable, assets } = await prepareNativeArchiveMaterial(source.value, operationId, port, source.renames, copySources);
    const sourcePaths = new Map(copySources.map((item) => [JSON.stringify([item.rootRef, item.path]), item]));
    const referenceDigests = new Map<string, string>();
    for (const item of copySources) if (item.referenceDigest) {
      const previous = referenceDigests.get(item.sha256);
      if (previous !== undefined && previous !== item.referenceDigest) throw new Error('项目副本的参考图摘要不一致');
      referenceDigests.set(item.sha256, item.referenceDigest);
    }
    portable.aggregate.project.name = name.trim();
    const prepared = await prepareProjectModelArchiveCapture(portable, assets, [], 'snapshot');
    const mediaById = new Map(prepared.snapshot.media.map((m) => [m.id, m]));
    const descriptors = prepared.exchange.bundle.files.map((file) => {
      const media = mediaById.get(file.mediaId);
      if (!media) throw new Error('项目副本缺少媒体描述');
      return { path: safeExchangePath(file.archivePath.slice(7)), bytes: media.bytes, sha256: media.sha256 };
    });
    const entries = await serializeProjectArchiveV4(prepared.payload, { packageId: prepared.exchange.bundle.packageId, exportedAt: Date.now() }, descriptors);
    const validated = await readArchiveInBackground(Object.fromEntries(entries.map((entry) => [entry.path, entry.content])), descriptors);
    await assertCurrent(source.value);
    const base = await getBaseDir(); if (!base) throw new Error('无法准备项目副本暂存目录');
    const directory = joinPath(base, `native-copy-${operationId}`);
    await mkdir(directory);
    try {
      const resolveSource = archiveSourceIndex(prepared.exchange, assets);
      const byMedia = new Map([...prepared.files].reverse().map((file) => [file.mediaId, file]));
      for (const file of prepared.exchange.bundle.files) {
        const logical = byMedia.get(file.mediaId);
        const asset = logical && resolveSource(logical);
        if (!asset) throw new Error('项目副本缺少可确认的素材来源');
        const projected = sourcePaths.get(JSON.stringify([asset.rootRef, asset.path]));
        if (projected && (projected.bytes !== asset.bytes || projected.sha256 !== asset.sha256)) throw new Error('项目副本素材与核验清单不一致');
        const original = asset.localAbsolutePath ?? projected?.localAbsolutePath;
        if (!original) throw new Error('项目副本缺少可确认的素材来源');
        const parts = safeExchangePath(file.archivePath.slice(7)).split('/');
        if (parts.length > 1) await mkdir(joinPath(directory, ...parts.slice(0, -1)), { recursive: true });
        const destination = joinPath(directory, ...parts);
        const copied = await copyLocalFileStreamed(original, destination);
        if (copied.totalBytes !== asset.bytes) throw new Error('项目副本素材大小已变化');
        const referenceDigest = referenceDigests.get(asset.sha256);
        if (referenceDigest) {
          const { fingerprintAssetImage } = await import('../fs/assetImageMetadata');
          const fingerprint = await fingerprintAssetImage(destination);
          if (fingerprint.digest !== referenceDigest || fingerprint.bytes !== asset.bytes) throw new Error('项目副本参考图与原元数据不一致');
        }
      }
      await assertCurrent(source.value);
      const { importNativeProjectArchiveCopy } = await import('./nativeProjectImportService');
      return await importNativeProjectArchiveCopy(validated, directory);
    } finally {
      // 真实导入会先复制并核验自己的独立来源；此目录只属于本次副本操作。
      await remove(directory, { recursive: true }).catch(() => undefined);
    }
  };
  return run(0);
}
