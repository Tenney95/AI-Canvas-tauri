import { readArchiveInBackground } from './archiveReadClient';
import { materializeNativeArchiveAssetMetadata } from './nativeArchiveAssetMetadata';
/** 新项目包新副本导入；未完成的操作保留原暂存与 journal。 */
import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { exists, mkdir, readDir } from '@tauri-apps/plugin-fs';
import { t } from '../../i18n';
import * as files from '../fileService';
import { sha256BytesHex } from '../mediaDataUrl';
import { projectModelSourceToken } from '../projectModelComparisonMaterial';
import { importProjectModelArchiveHistory, materializeProjectModelArchiveBusiness, readProjectModelArchive } from './projectModelArchiveService';
import { createBoundProjectModelArchiveImportPort } from './projectModelArchiveNativePort';
import { serializeProjectArchiveV4 } from './projectArchiveV4';
import { buildProjectExchangeBundleV2, createProjectExchangeRevisionV2 } from './projectExchangeV2Format';
import { assertNativeArchiveHistoryCommitted, commitNativeArchiveHistory } from '../indexedDb/nativeArchiveHistoryCommit';
import { advanceNativeProjectImport, commitNativeProjectImport, isNativeCanvasId, isNativeProjectId, NATIVE_PENDING_IMPORT_PHASES, openNativeProjectDatabase,
  prepareNativeProjectImport, readNativeProjectContent, readNativeProjectImport, summarizeNativePendingNewImports, transact, TRANSFER,
  type NativeProjectImportJournal } from '../indexedDb/nativeProjectRepository';
import type { ProjectModelTransferExchange, ProjectModelTransferHistoryRow } from '../../types/projectModelTransfer';
import { safeExchangePath, type ArchiveAssetDigest } from './projectExchangeDomain';
import type { ProjectImportResult } from './projectTransferTypes';
import { withPreparedProjectImportRead, type PreparedProjectImport, type ProjectImportOptions } from './projectImportService';
import type { ValidatedProjectArchiveV4 } from '../../types/projectArchiveV4';
import { isPathInsideDir, trashPathKey } from '../fs/undoTrashJournal';
import { assertPlainArchiveSource, cleanupVerifiedArchiveSource, frozenArchiveSourceAssets, nativeImportSourceName } from './nativeArchiveSourceCleanup';
import { NativeProjectImportPausedError, type NativeProjectImportTransfer } from './nativeProjectImportTransfer';
import { projectStoreCreate, projectStoreList, projectStorePickDirectory } from '../projectStore/client';
import { isFolderStoreEnabled } from '../projectStore/registryCache';
import { upgradeImportedProjectToFolder } from '../projectStore/legacyNativeUpgrade';
import type { CandidateInput, RegistryEntry } from '../projectStore/types';

const digest = (value: unknown) => sha256BytesHex(new TextEncoder().encode(projectModelSourceToken(value)));
const importSourceCleanups = new Map<string, Promise<void>>();
const importRuns: Map<string, Promise<ProjectImportResult>> = import.meta.hot?.data.nativeProjectImportRuns ?? new Map();
if (import.meta.hot) import.meta.hot.data.nativeProjectImportRuns = importRuns;

type PendingImportPhase = typeof NATIVE_PENDING_IMPORT_PHASES[number];
export interface PendingNativeProjectImport {
  operationId: string;
  projectId: string;
  projectName: string;
  phase: PendingImportPhase;
  updatedAt: number;
}

function sameImportIdentity(row: NativeProjectImportJournal | null | undefined, operationId: unknown): row is NativeProjectImportJournal {
  return !!row && typeof operationId === 'string' && /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(operationId)
    && row.id === operationId && row.operationId === operationId
    && row.schemaVersion === 1 && row.generation === 1 && row.sessionId === 'native-project' && row.kind === 'project-model-import'
    && row.mode === 'import-new' && row.expected === null && isNativeProjectId(row.projectId)
    && (row.targetParentSelected === undefined || row.targetParentSelected === true)
    && row.targetProjectId === row.projectId && row.next?.project?.id === row.projectId
    && Number.isSafeInteger(row.sequence) && row.sequence >= 0;
}

/** 新建导入以操作日志为准，预建目录不能证明导入已完成。 */
export async function listPendingNativeProjectImports(signal?: AbortSignal): Promise<PendingNativeProjectImport[]> {
  const database = await openNativeProjectDatabase(false, { signal });
  if (!database) return [];
  try {
    const rows = await transact(database, 'readonly', { signal }, (tx) =>
      summarizeNativePendingNewImports<PendingNativeProjectImport>(tx, (row, phase) => {
        if (!sameImportIdentity(row, row.operationId) || !Number.isSafeInteger(row.updatedAt) || row.updatedAt < 0) return;
        return { operationId: row.operationId, projectId: row.projectId, phase, updatedAt: row.updatedAt,
          projectName: typeof row.next.project.name === 'string' ? row.next.project.name.slice(0, 256) : '' };
      }), [TRANSFER]);
    return rows.sort((a, b) => b.updatedAt - a.updatedAt || (a.operationId < b.operationId ? -1 : 1));
  } finally { database.close(); }
}

/** 只清理由已提交的新建导入回执证明的暂存。任何核对失败继续保留。 */
function cleanupFinalizedImportSource(operation: NativeProjectImportJournal, scannedBase?: string): Promise<void> {
  const { operationId, projectId, sourceRef, mediaPublicationRef, sourceFiles } = operation;
  if (operation.schemaVersion !== 1 || operation.sessionId !== 'native-project' || operation.generation !== 1
    || operation.kind !== 'project-model-import' || operation.mode !== 'import-new' || operation.phase !== 'finalized'
    || !sourceRef || nativeImportSourceName.exec(sourceRef)?.[1] !== operationId || operation.id !== operationId
    || operation.targetProjectId !== projectId || operation.next?.project?.id !== projectId || operation.expected !== null
    || operation.committedToken !== operationId || mediaPublicationRef !== `media_v1_${operationId}` || !Array.isArray(sourceFiles)) return Promise.resolve();
  const previous = importSourceCleanups.get(operationId);
  if (previous) return previous;
  const task = (async () => {
    const base = await files.getBaseDir();
    if (!base || scannedBase !== undefined && scannedBase !== base) return;
    const directory = files.joinPath(base, sourceRef);
    if (!await exists(directory)) return;
    await assertPlainArchiveSource(base, true);
    if (!await readNativeProjectContent(projectId)) return;
    const root = await invoke<string>('resolve_native_project_media_root', { projectId });
    if (!root || trashPathKey(directory) === trashPathKey(root) || isPathInsideDir(directory, root) || isPathInsideDir(root, directory)) return;
    await assertNativeArchiveHistoryCommitted(operation);
    await createBoundProjectModelArchiveImportPort(projectId, sourceRef).verifyMediaPublication(operation, mediaPublicationRef);
    await cleanupVerifiedArchiveSource(base, sourceRef, frozenArchiveSourceAssets(sourceFiles));
  })().catch(() => { /* 已导入作品仍可使用；保留材料供下次核对。 */ }).finally(() => importSourceCleanups.delete(operationId));
  importSourceCleanups.set(operationId, task);
  return task;
}

/** 主窗口启动后的低优先级补清理，也处理退出时未完成的清理。 */
export async function cleanupFinalizedNativeProjectImportSources(): Promise<void> {
  if (!files.isTauriEnv()) return;
  try {
    const base = await files.getBaseDir();
    if (!base || !await exists(base)) return;
    await assertPlainArchiveSource(base, true);
    for (const entry of await readDir(base)) {
      const operationId = entry.isDirectory && !entry.isSymlink ? nativeImportSourceName.exec(entry.name)?.[1] : undefined;
      if (!operationId) continue;
      const operation = await readNativeProjectImport(operationId).catch(() => undefined);
      if (operation) await cleanupFinalizedImportSource(operation, base);
    }
    const { cleanupFinalizedNativeProjectUpdateSources } = await import('../nativeProjectUpdateMedia');
    await cleanupFinalizedNativeProjectUpdateSources(base);
  } catch { /* 数据根暂不可用时，不影响启动。 */ }
}

async function finalizeNativeImport(operation: NativeProjectImportJournal): Promise<NativeProjectImportJournal> {
  if (operation.phase === 'db_committed') {
    if (operation.committedToken !== operation.operationId) throw new Error('原导入提交回执无效');
    // 目录落盘失败时保留 db_committed，续接无需重新发布素材或重投历史。
    if (isFolderStoreEnabled() || operation.targetParentSelected) await upgradeImportedProjectToFolder(operation);
    operation = await advanceNativeProjectImport(operation.operationId, operation.sequence, 'finalized');
  }
  if (operation.phase !== 'finalized') throw new Error('原导入状态无效，请保留操作材料');
  void cleanupFinalizedImportSource(operation);
  return operation;
}

/** 预建根只登记到原生仓储。前端路由由收尾时的目录完整性校验接管。 */
async function ensureSelectedImportFolder(operation: NativeProjectImportJournal, candidate?: CandidateInput, signal?: AbortSignal) {
  if (!isFolderStoreEnabled()) throw new Error('自选目录导入需要桌面客户端，请保留原操作');
  const { projectId, next: { project, canvases } } = operation;
  const canvas = project.kind === 'standalone' ? canvases[0] : undefined;
  if (project.kind === 'standalone' && (!canvas || canvases.length !== 1 || !isNativeCanvasId(canvas.id)
    || canvas.projectId !== projectId || canvas.episodeId !== null)) {
    throw new Error('导入的独立画布身份不符，请保留原操作');
  }
  const checkRegistration = (entry: RegistryEntry) => {
    if (entry.projectId !== projectId || entry.kind !== project.kind || entry.origin !== 'external' || entry.storageFormat !== 'folder-v1') {
      throw new Error('自选导入目录登记与原操作不符，请保留原操作');
    }
  };
  const existing = (await projectStoreList()).find(entry => entry.projectId === projectId);
  signal?.throwIfAborted();
  if (existing) return checkRegistration(existing);
  if (operation.phase !== 'prepared') throw new Error('原自选导入目录登记缺失，请核对后续接');

  // 同一预览直接沿用冻结的选择。只有从「继续原导入」恢复且尚未建根时才重新选择。
  if (!candidate) {
    const picked = await projectStorePickDirectory(t('选择导入存放目录'));
    signal?.throwIfAborted();
    if (!picked) throw new Error('已取消选择导入存放目录，原操作已保留');
    candidate = { candidateId: picked.candidateId };
  }
  const opened = await projectStoreCreate({ name: project.name, kind: project.kind, projectId, materializing: true,
    parentCandidate: candidate, ...(canvas ? { canvasId: canvas.id } : {}) });
  checkRegistration(opened.entry);
  if ((opened.initialCanvasId ?? undefined) !== canvas?.id) throw new Error('自选导入目录的初始画布身份不符，请保留原操作');
  signal?.throwIfAborted();
}

async function finishImport(
  operation: NativeProjectImportJournal,
  transfer?: NativeProjectImportTransfer,
  targetParentCandidate?: CandidateInput,
): Promise<NativeProjectImportJournal> {
  const signal = transfer?.signal;
  signal?.throwIfAborted();
  if (operation.phase === 'db_committed' || operation.phase === 'finalized') return finalizeNativeImport(operation);
  if (operation.phase !== 'prepared' && operation.phase !== 'media_publishing' && operation.phase !== 'media_ready') {
    throw new Error('原导入状态无效，请保留操作材料');
  }
  if (!operation.sourceRef || nativeImportSourceName.exec(operation.sourceRef)?.[1] !== operation.operationId) {
    throw new Error('原导入的隔离来源缺失或身份不符，请保留操作材料');
  }
  if (operation.targetParentSelected) await ensureSelectedImportFolder(operation, targetParentCandidate, signal);
  const port = createBoundProjectModelArchiveImportPort(operation.projectId, operation.sourceRef, transfer);
  if (operation.phase === 'prepared') {
    // claim 在原生登记已存在时校验并复用；未知目录不会被接管。
    await invoke('claim_native_project_media_root', { projectId: operation.projectId, projectName: operation.next.project.name });
    for (const root of operation.next.project.storageBindings) if (root.rootRef !== operation.next.project.storageRootRef) {
      try { await invoke('resolve_native_project_media_subroot', { projectId: operation.projectId, rootRef: root.rootRef, create: false }); }
      catch { await invoke('resolve_native_project_media_subroot', { projectId: operation.projectId, rootRef: root.rootRef, create: true }); }
    }
    signal?.throwIfAborted();
    operation = await advanceNativeProjectImport(operation.operationId, operation.sequence, 'media_publishing');
  }
  let verifiedReference: string | undefined;
  if (operation.phase === 'media_publishing') {
    // 原生发布返回前已核对完整目的素材，只在本次调用内复用该证据。
    verifiedReference = await port.publishMedia(operation);
    signal?.throwIfAborted();
    operation = await advanceNativeProjectImport(operation.operationId, operation.sequence, 'media_ready', verifiedReference);
  }
  if (operation.phase === 'media_ready') {
    if (verifiedReference === undefined || verifiedReference !== operation.mediaPublicationRef) {
      await port.verifyMediaPublication(operation, operation.mediaPublicationRef!);
    }
    signal?.throwIfAborted();
    await commitNativeArchiveHistory(operation);
    operation = await commitNativeProjectImport(operation.operationId, operation.sequence);
  }
  return finalizeNativeImport(operation);
}

function result(operation: NativeProjectImportJournal): ProjectImportResult {
  const project = operation.next.project;
  return { projectId: project.id, projectName: project.name, createdAt: project.createdAt, updatedAt: project.updatedAt,
    dataFolder: project.dataFolder, settings: project.defaultSettings, episodes: [], warnings: [], assetCount: operation.media.length,
    missingAssetCount: 0, conversationCount: operation.history.filter((item) => item.kind === 'conversation').length,
    memoryCount: operation.history.filter((item) => item.kind === 'memory').length };
}

function runImport(
  operationId: string,
  load: () => Promise<NativeProjectImportJournal>,
  transfer?: NativeProjectImportTransfer,
  targetParentCandidate?: CandidateInput,
): Promise<ProjectImportResult> {
  const existing = importRuns.get(operationId);
  if (existing) return existing;
  const pending = Promise.resolve().then(async () => {
    transfer?.signal?.throwIfAborted();
    return result(await finishImport(await load(), transfer, targetParentCandidate));
  }).finally(() => importRuns.delete(operationId));
  importRuns.set(operationId, pending);
  return pending;
}

/** v1–v4 项目包均转换为全新 p2/e2/c2 身份，不写入旧项目表。 */
async function importSource(sourceValue: ValidatedProjectArchiveV4, originalDirectory: string,
  options: Pick<ProjectImportOptions, 'appendChat' | 'appendMemories' | 'independent' | 'targetParentCandidate'> & NativeProjectImportTransfer,
  onOperation?: (id: string) => void): Promise<ProjectImportResult> {
  options.signal?.throwIfAborted();
  const entries = await serializeProjectArchiveV4(sourceValue.payload, sourceValue.manifest, sourceValue.assets);
  let source = await readArchiveInBackground(Object.fromEntries(entries.map((entry) => [entry.path, entry.content])), sourceValue.assets);
  // 旧包只有全局本机索引而未携带文件时不能跨机器恢复；避免无提示丢失。
  const shared = source.payload.contents.project.data.dramaAssets as { scenes?: Array<{ imageAssetId?: unknown; referenceImages?: Array<{ assetSource?: unknown }> }>;
    props?: Array<{ imageAssetId?: unknown; referenceImages?: Array<{ assetSource?: unknown }> }> } | undefined;
  for (const asset of [...(shared?.scenes ?? []), ...(shared?.props ?? [])]) {
    if (asset.imageAssetId || asset.referenceImages?.some((reference) => reference.assetSource === 'global')) {
      throw new Error('项目包引用了未随包携带的全局素材，无法完整导入');
    }
  }
  if (options.independent) {
    const snapshot = { ...source.snapshot, lineageId: crypto.randomUUID() };
    const head = await createProjectExchangeRevisionV2(snapshot);
    const exchange = await buildProjectExchangeBundleV2({ packageId: crypto.randomUUID(), head });
    const payload = { ...source.payload, exchange: { ...exchange, files: source.payload.exchange.files } };
    const converted = await serializeProjectArchiveV4(payload, { packageId: exchange.packageId, exportedAt: source.manifest.exportedAt }, source.assets);
    source = await readArchiveInBackground(Object.fromEntries(converted.map((entry) => [entry.path, entry.content])), source.assets);
  }
  const operationId = crypto.randomUUID(), projectId = `p2-${crypto.randomUUID()}`, sourceRef = `native-import-${operationId}`;
  const base = await files.getBaseDir(); if (!base) throw new Error('无法准备隔离导入目录');
  const directory = files.joinPath(base, sourceRef);
  let stageCreated = false, registering = false;
  const operation = await (async () => {
    await mkdir(directory);
    stageCreated = true;
    const report = source.assets.length ? options.onNativeProgress : undefined;
    const totalBytes = report ? source.assets.reduce((sum, asset) => sum + asset.bytes, 0) : 0;
    let copiedBytes = 0;
    const reportCopy = (bytes: number) => report?.({ phase: 'copy', percent: totalBytes ? Math.min(100, Math.round(bytes * 100 / totalBytes)) : 0 });
    reportCopy(0);
    try {
      for (const asset of source.assets) {
        options.signal?.throwIfAborted();
        const segments = safeExchangePath(asset.path).split('/');
        if (segments.length > 1) await mkdir(files.joinPath(directory, ...segments.slice(0, -1)), { recursive: true });
        await files.copyLocalFileStreamed(files.joinPath(originalDirectory, ...segments), files.joinPath(directory, ...segments), {
          signal: options.signal,
          onProgress: report ? ({ transferredBytes }) => reportCopy(copiedBytes + Math.min(asset.bytes, transferredBytes)) : undefined,
        });
        copiedBytes += asset.bytes;
        reportCopy(copiedBytes);
      }
    } catch (error) {
      if (error === '文件传输已取消') options.signal?.throwIfAborted();
      throw error;
    } finally {
      report?.({ phase: 'idle' });
    }
    options.signal?.throwIfAborted();
    const port = createBoundProjectModelArchiveImportPort(projectId, sourceRef);
    const staged = await port.captureImportSource!(source);
    options.signal?.throwIfAborted();
    const allocateId = (kind: 'episode' | 'canvas' | 'storage-root') => `${kind === 'episode' ? 'e2' : kind === 'canvas' ? 'c2' : 'r2'}-${crypto.randomUUID()}`;
    const material = await materializeProjectModelArchiveBusiness(source.payload, source.snapshot, null, projectId, operationId,
      undefined, { allocateId, folderName: `project-${projectId}` });
    for (const scope of source.payload.history?.scopes ?? []) if (scope.retired
      && !material.identities.some((item) => item.kind === 'canvas' && item.sourceId === scope.canvasId)) {
      material.identities.push({ kind: 'canvas', sourceId: scope.canvasId, localId: allocateId('canvas') });
    }
    for (const record of source.payload.videoEditor?.retiredRecords ?? []) {
      if (!source.snapshot.historicalTargets.some((item) => item.kind === 'canvas' && item.state === 'retired'
        && item.projectId === source.snapshot.rootProjectId && item.id === record.projectId)) throw new Error('历史剪辑缺少原画布墓碑');
      if (!material.identities.some((item) => item.kind === 'canvas' && item.sourceId === record.projectId)) {
        material.identities.push({ kind: 'canvas', sourceId: record.projectId, localId: allocateId('canvas') });
      }
    }
    const exchange: ProjectModelTransferExchange = { lineageId: source.snapshot.lineageId, localHead: source.payload.exchange.head,
      stateVersion: 1, bundle: source.payload.exchange, identities: material.identities, fileBindings: material.fileBindings, published: [] };
    const editorArchive = await import('../videoEditorArchive');
    const editorRecords = editorArchive.materializeArchiveVideoEditorProjects(source.payload.videoEditor, material.identities, material.fileBindings);
    const retiredEditorRecords = editorArchive.materializeArchiveRetiredVideoEditorProjects(source.payload.videoEditor, material.identities, material.fileBindings);
    const assetRecords = materializeNativeArchiveAssetMetadata({ aggregate: material.aggregate, editors: editorRecords,
      identities: material.identities, bindings: material.fileBindings, selected: source.snapshot, source: source.snapshot,
      metadata: source.payload.assetMetadata });
    const defaultCanvasId = material.aggregate.project.kind === 'standalone' ? material.aggregate.canvases[0]?.id : undefined;
    const history: ProjectModelTransferHistoryRow[] = await importProjectModelArchiveHistory(source, projectId, source.snapshot.lineageId, null,
      { appendChat: options.appendChat, appendMemories: options.appendMemories }, { identities: material.identities, episodes: material.aggregate.episodes, defaultCanvasId, fileBindings: material.fileBindings });
    const packageDigest = await digest([source.manifest, source.payload.exchange]), intentDigest = await digest([packageDigest, projectId, operationId]);
    options.signal?.throwIfAborted();
    registering = true;
    return prepareNativeProjectImport({ operationId, mode: 'import-new', packageDigest, intentDigest,
      ...(options.targetParentCandidate ? { targetParentSelected: true } : {}),
      sourceLineageId: source.snapshot.lineageId, targetProjectId: projectId, expected: null, next: material.aggregate, exchange,
      idMap: material.identities, history, media: material.media, editorRecords, retiredEditorRecords, assetRecords, sourceRef, sourceFiles: staged.sourceFiles ?? [] });
  })().catch(async (error) => {
    if (registering) {
      // 提交回执丢失时先查原 journal；连查询也失败则保留原操作身份。
      let existing: NativeProjectImportJournal | null;
      try { existing = await readNativeProjectImport(operationId); }
      catch (cause) { onOperation?.(operationId); throw new Error(`导入准备结果未知，原操作 ${operationId} 已保留，请先核对`, { cause }); }
      if (existing) { onOperation?.(operationId); throw new Error(`导入准备已保存，原操作 ${operationId} 可续接`, { cause: error }); }
    }
    if (stageCreated) await cleanupVerifiedArchiveSource(base, sourceRef, source.assets).catch(() => undefined);
    throw error;
  });
  onOperation?.(operationId);
  try { return await runImport(operationId, () => Promise.resolve(operation), options, options.targetParentCandidate); }
  catch (error) {
    if (options.signal?.aborted && error === options.signal.reason) throw new NativeProjectImportPausedError(operationId, error);
    throw new Error(`导入未完成，原操作 ${operationId} 已保留；${error instanceof Error ? error.message : '请核对后续接'}`, { cause: error });
  }
}

/** 仅由受信调用方传入已校验包与隔离副本；仍重新核验正文和素材字节。 */
export async function importNativeProjectArchiveCopy(source: ValidatedProjectArchiveV4, directory: string): Promise<ProjectImportResult> {
  return importSource(source, directory, { appendChat: true, appendMemories: true, independent: true });
}

/** 使用用户已经预览过的正文和素材，复制并核验独立暂存，不重新打开原路径。 */
const attempts = new WeakMap<PreparedProjectImport, { intent: string; operationId?: string; pending?: Promise<ProjectImportResult> }>();
export async function importNativeProjectArchiveFromSession(session: PreparedProjectImport, options: ProjectImportOptions): Promise<ProjectImportResult> {
  if (!files.isTauriEnv() || session.disposed) throw new Error('项目包预览已关闭');
  if (!session.nativeSource) throw new Error('项目包缺少有效的 v4 结构材料');
  const intent = JSON.stringify([
    options.appendChat,
    options.appendMemories,
    !!options.independent,
    options.targetParentCandidate?.candidateId ?? options.targetParentCandidate?.droppedPath ?? '',
  ]);
  let attempt = attempts.get(session);
  if (attempt && attempt.intent !== intent) throw new Error('原导入操作已冻结选项，请先恢复原操作');
  if (attempt?.pending) return attempt.pending;
  if (!attempt) { attempt = { intent }; attempts.set(session, attempt); }
  const current = attempt;
  const operationId = current.operationId;
  const pending = operationId ? resumeNativeProjectImport(operationId, options.signal, options.onNativeProgress, options.targetParentCandidate).catch((error) => {
    if (options.signal?.aborted && error === options.signal.reason) {
      throw new NativeProjectImportPausedError(operationId, error);
    }
    throw error;
  })
    : withPreparedProjectImportRead(session, () => importSource(session.nativeSource!, session.directory,
      options, (id) => { current.operationId = id; }));
  current.pending = pending;
  try { return await pending; }
  catch (error) { if (!current.operationId) attempts.delete(session); throw error; }
  finally { current.pending = undefined; }
}

export async function importNativeProjectArchive(): Promise<ProjectImportResult | null> {
  if (!files.isTauriEnv()) throw new Error('项目导入仅在桌面版可用');
  const archivePath = await open({ multiple: false, title: '选择项目包', filters: [{ name: 'AI Canvas 项目包', extensions: ['aicanvas'] }] });
  if (typeof archivePath !== 'string' || !archivePath) return null;
  const previewId = `native-preview-${crypto.randomUUID()}`;
  files.registerProjectFolder(previewId, previewId);
  const directory = await files.ensureProjectDataDir(previewId, { throwOnError: true });
  if (!directory) throw new Error('无法准备项目包预览');
  try {
    const unpacked = await invoke<{ texts: Record<string, string>; assets: ArchiveAssetDigest[] }>('unpack_project_archive', { archivePath, assetsDir: directory });
    const source = await readProjectModelArchive(unpacked.texts, unpacked.assets);
    return await importSource(source, directory, { appendChat: true, appendMemories: true });
  } finally { await files.deleteProjectDataDir(previewId, { throwOnError: true }).catch(() => undefined); }
}

/** 按原 journal 和原隔离来源继续，不重新分配身份或覆盖已有作品。 */
export function resumeNativeProjectImport(operationId: string, signal?: AbortSignal,
  onNativeProgress?: NativeProjectImportTransfer['onNativeProgress'], targetParentCandidate?: CandidateInput): Promise<ProjectImportResult> {
  return runImport(operationId, async () => {
    const operation = await readNativeProjectImport(operationId);
    if (!sameImportIdentity(operation, operationId)) throw new Error('原导入操作不存在或身份不符');
    return operation;
  }, { signal, onNativeProgress }, targetParentCandidate);
}
