/** 新作品更新与恢复：冻结来源、独立备份、文件发布和事务 journal。 */
import { readArchiveInBackground } from './projectTransfer/archiveReadClient';
import type { ProjectArchiveOutputHistoryV4, ProjectArchiveVideoEditorV4, ProjectExchangeSnapshotV2, ValidatedProjectArchiveV4 } from '../types/projectArchiveV4';
import type { ProjectModelTransferCapture, ProjectModelTransferExchange, ProjectModelTransferImportJournal } from '../types/projectModelTransfer';
import type { ProjectMergePlanV2, ProjectMergeSideV2 } from './projectTransfer/projectMergeV2Service';
import { buildProjectMergePlanV2, resolveProjectMergeV2 } from './projectTransfer/projectMergeV2Service';
import { captureNativeProjectArchive } from './projectTransfer/nativeProjectArchiveService';
import { createBoundProjectModelArchiveExportPort } from './projectTransfer/projectModelArchiveNativePort';
import { importProjectModelArchiveHistory, materializeProjectModelArchiveBusiness, prepareProjectModelArchiveCapture } from './projectTransfer/projectModelArchiveService';
import { commitNativeArchiveHistory, pendingNativeArchiveOutputs } from './indexedDb/nativeArchiveHistoryCommit';
import { assertSelectedOutputHistoryFiles } from './projectTransfer/projectOutputHistoryArchive';
import { projectArchivePayloadFromSnapshotV2, readProjectArchiveV4Files, serializeProjectArchiveV4 } from './projectTransfer/projectArchiveV4';
import { buildProjectExchangeBundleV2, createProjectExchangeRevisionV2, findProjectExchangeBaseV2 } from './projectTransfer/projectExchangeV2Format';
import { deriveLegacyProjectionProofFromRevisions } from './projectTransfer/projectExchangeV2Domain';
import { listNativeContentRecoveryPoints, replaceNativeContentWithRecovery } from './indexedDb/nativeProjectRepository';
import { NATIVE_EDITOR_CHOICE_KEY, nativeEditorChoiceRequired, resolveNativeEditorUpdate } from './videoEditorArchive';
import { cleanupFinalizedNativeProjectUpdateSource, createNativeUpdateBackup, withNativeRestorePoint, nativeUpdateInventory,
  verifyNativeRestoreAssets, verifyNativeUpdateBackup, withStagedNativeUpdateSource } from './nativeProjectUpdateMedia';
import { createBoundProjectModelArchiveImportPort } from './projectTransfer/projectModelArchiveNativePort';
import { configValuesEqual } from './configPatch';
import { sha256BytesHex } from './mediaDataUrl';
import { projectModelSourceToken } from './projectModelComparisonMaterial';
import { invoke } from '@tauri-apps/api/core';
import { preserveNativeUpdateFields } from './nativeProjectUpdatePreservation';
import { pinNativeHistoricalEditorMedia } from './nativeProjectHistoricalEditorMedia';
import { materializeNativeRawRecovery, referencedNativeRecoveryAssets } from './nativeProjectRawRecovery';
import { materializeNativeArchiveAssetMetadata } from './projectTransfer/nativeArchiveAssetMetadata';
import { allocateNativeRecoveryAssets, applyNativeGlobalRecoveryFiles } from './nativeProjectAssetRecovery';
import { materializeNativeArchiveGlobalAssets, verifyNativeGlobalRecoverySources, type NativeGlobalRecoveryFile } from './projectTransfer/nativeProjectArchiveService';
import { prepareNativeMissingAssetBackup, verifyNativeMissingAssetBackups } from './nativeMissingAssetBackup';
import { rebindRetiredNativeSnapshot } from './nativeProjectIdentityRebind';
import { NativeProjectImportPausedError, type NativeProjectImportTransfer } from './projectTransfer/nativeProjectImportTransfer';
import { prepareNativeProjectUpdate, readNativeProjectUpdate, advanceNativeProjectUpdate, commitNativeProjectUpdate, listNativeRetiredIdentityIds,
  type NativeProjectUpdateJournal } from './indexedDb/nativeProjectRepository';

export interface NativeProjectUpdatePreview {
  operationId: string;
  globalFiles?: readonly NativeGlobalRecoveryFile[];
  sourceDirectory?: string;
  editorChoiceRequired: boolean;
  alreadyApplied: boolean;
  pendingOutputs: ProjectArchiveOutputHistoryV4[];
  source: ValidatedProjectArchiveV4;
  expected: ProjectModelTransferCapture;
  plan: ProjectMergePlanV2;
  localExchange: ProjectModelTransferExchange;
}

function editorFilesMatch(records: ProjectArchiveVideoEditorV4['records'], source: ProjectExchangeSnapshotV2,
  selected: ProjectExchangeSnapshotV2): boolean {
  if (!records.length) return true;
  const files = (snapshot: ProjectExchangeSnapshotV2) => new Map(readProjectArchiveV4Files(snapshot).map((file) => [file.id, file]));
  const originals = files(source), retained = files(selected);
  const originalMedia = new Map(source.media.map((item) => [item.id, item])), retainedMedia = new Map(selected.media.map((item) => [item.id, item]));
  for (const record of records) for (const track of record.tracks) for (const clip of track.clips) if (clip.relativePath) {
    const id = clip.relativePath.slice('exchange-file:'.length);
    const original = originals.get(id), target = retained.get(id);
    if (!original || !target || original.rootRef !== target.rootRef) return false;
    const before = originalMedia.get(original.mediaId), after = retainedMedia.get(target.mediaId);
    if (!before || !after || before.bytes !== after.bytes || before.sha256 !== after.sha256) return false;
  }
  return true;
}

/** 历史剪辑只读保留；未导入过的历史附件不能静默遗漏。 */
function assertRetiredEditorKnown(incoming: ProjectArchiveVideoEditorV4 | undefined, local: ProjectArchiveVideoEditorV4 | undefined,
  incomingSnapshot: ProjectExchangeSnapshotV2, localSnapshot: ProjectExchangeSnapshotV2): void {
  for (const record of incoming?.retiredRecords ?? []) {
    const matches = (local?.retiredRecords ?? []).filter((item) => item.id === record.id);
    if (matches.length !== 1 || !configValuesEqual(matches[0], record)) {
      throw new Error('项目包包含尚未纳入本机的历史剪辑工程，当前更新不能安全合并，请先导入为新项目');
    }
  }
  if (!editorFilesMatch(incoming?.retiredRecords ?? [], incomingSnapshot, localSnapshot)) throw new Error('历史剪辑素材与本机版本不一致，未更新项目');
}

/** 预览只接受有明确共同来源的包；已提交的协作头不因预览改变。 */
export async function previewNativeProjectUpdate(source: ValidatedProjectArchiveV4, projectId: string, sourceDirectory?: string): Promise<NativeProjectUpdatePreview> {
  const entries = await serializeProjectArchiveV4(source.payload, source.manifest, source.assets);
  source = await readArchiveInBackground(Object.fromEntries(entries.map((entry) => [entry.path, entry.content])), source.assets);
  const { value: expected } = await captureNativeProjectArchive(projectId);
  if (!expected.exchange || expected.exchange.lineageId !== source.snapshot.lineageId) throw new Error('项目缺少可证明的共同来源，请导入为新项目');
  const operationId = crypto.randomUUID(), globalFiles: NativeGlobalRecoveryFile[] = [];
  const portable = await materializeNativeArchiveGlobalAssets(expected, operationId, { files: globalFiles, preview: true });
  const port = createBoundProjectModelArchiveExportPort(projectId, '');
  const assets = await port.inspectAssets(portable, globalFiles);
  const prepared = await prepareProjectModelArchiveCapture(portable, assets);
  assertRetiredEditorKnown(source.payload.videoEditor, prepared.payload.videoEditor, source.snapshot, prepared.snapshot);
  const pendingOutputs = await pendingNativeArchiveOutputs(expected.aggregate, source.snapshot.lineageId,
    source.payload.history?.payload.outputs ?? [], prepared.payload.history?.payload.outputs ?? []);
  const latest = await captureNativeProjectArchive(projectId);
  if (latest.value.sourceToken !== expected.sourceToken) throw new Error('项目在预览期间发生变化，请重试');
  const graph = [...expected.exchange.bundle.revisions, ...source.payload.exchange.revisions];
  const base = await findProjectExchangeBaseV2(expected.exchange.localHead, source.payload.exchange.head, graph,
    [...expected.exchange.bundle.ancestors, ...source.payload.exchange.ancestors],
    [...(expected.exchange.bundle.historyBoundary ?? []), ...(source.payload.exchange.historyBoundary ?? [])]);
  if (base.status !== 'found') throw new Error('缺少完整共同版本，请导入为新项目');
  const baseProof = base.revision.canonicalVersion === 1 ? await deriveLegacyProjectionProofFromRevisions(base.revision, graph) : undefined;
  const received = base.revision.canonicalVersion === source.payload.exchange.head.canonicalVersion
    && base.revision.revisionId === source.payload.exchange.head.revisionId;
  // 正文已接收时，就算附件有新内容，也只给后续合并提供本机正文。
  const plan = await buildProjectMergePlanV2(base.revision.snapshot, prepared.snapshot, received ? prepared.snapshot : source.snapshot, { base: baseProof });
  const localEditors = prepared.payload.videoEditor, incomingEditors = source.payload.videoEditor;
  let editorChoiceRequired = nativeEditorChoiceRequired(localEditors, incomingEditors);
  if (received) {
    const records = incomingEditors?.records ?? [];
    const localRecords = new Map(localEditors?.records.map((record) => [record.id, record]));
    editorChoiceRequired = records.some((record) => !configValuesEqual(localRecords.get(record.id), record))
      || !editorFilesMatch(records, source.snapshot, prepared.snapshot);
  }
  return { source, sourceDirectory, expected, plan, localExchange: prepared.exchange, operationId, globalFiles, pendingOutputs, editorChoiceRequired,
    alreadyApplied: received && !editorChoiceRequired && !pendingOutputs.length };
}

function mergeBundle(current: ProjectModelTransferExchange, source: ProjectModelTransferExchange['bundle'],
  head: Awaited<ReturnType<typeof createProjectExchangeRevisionV2>>) {
  return buildProjectExchangeBundleV2({ packageId: crypto.randomUUID(), head, sources: [current.bundle, source] });
}

const digest = (value: unknown) => sha256BytesHex(new TextEncoder().encode(projectModelSourceToken(value)));
type UnstagedNativeProjectUpdate = Omit<Parameters<typeof prepareNativeProjectUpdate>[0], 'sourceRef' | 'sourceFiles'>;
const updateAttempts = new WeakMap<NativeProjectUpdatePreview, { intent: string; input: UnstagedNativeProjectUpdate }>();
const updateRuns: Map<string, Promise<void>> = import.meta.hot?.data.nativeProjectUpdateRuns ?? new Map();
if (import.meta.hot) import.meta.hot.data.nativeProjectUpdateRuns = updateRuns;

/** 同一操作的重试等上次登记及收尾完成后，再读取原 journal。 */
async function runNativeUpdate(operationId: string, work: () => Promise<void>): Promise<void> {
  const previous = updateRuns.get(operationId);
  const current = (previous ?? Promise.resolve()).catch(() => undefined).then(work);
  updateRuns.set(operationId, current);
  try { await current; }
  finally { if (updateRuns.get(operationId) === current) updateRuns.delete(operationId); }
}

async function assertOriginalUpdate(operation: NativeProjectUpdateJournal): Promise<void> {
  await verifyNativeUpdateBackup(operation.projectId, operation.backup);
  const current = await captureNativeProjectArchive(operation.projectId);
  if (current.value.sourceToken !== operation.expected.sourceToken || current.changeRevision !== operation.expected.sessionRevision) {
    throw new Error('项目或历史在更新期间变化，原操作已保留');
  }
  const missing = operation.recoveryState?.missingFiles ?? [];
  if (missing.length) await verifyNativeMissingAssetBackups(operation.expected, await listNativeContentRecoveryPoints(operation.projectId), missing, operation.operationId);
  const currentOnly = operation.recoveryState?.currentFilesOnly ?? false;
  const port = createBoundProjectModelArchiveExportPort(operation.projectId, '', missing, currentOnly, operation.oldAssets);
  const globals = operation.recoveryState?.globalFiles ?? [];
  await verifyNativeGlobalRecoverySources(operation.expected, globals);
  const currentAssets = nativeUpdateInventory(await port.inspectAssets(applyNativeGlobalRecoveryFiles(operation.expected, globals)));
  if (!configValuesEqual(currentAssets, operation.oldAssets)) throw new Error('项目素材在更新期间变化，原操作已保留');
  if (operation.mode === 'restore-content') {
    const point = (await listNativeContentRecoveryPoints(operation.projectId)).find((item) => item.operationId === operation.restoreRecoveryId);
    if (!point || !operation.restoreAssets) throw new Error('原恢复点已变化，未恢复项目');
    await verifyNativeRestoreAssets(operation.projectId, point, operation.expected, operation.restoreAssets);
  }
}

/** 按 journal 中冻结的身份、素材和备份续接；不会重新合并或分配 ID。 */
async function finalizeNativeUpdate(operation: NativeProjectUpdateJournal): Promise<NativeProjectUpdateJournal> {
  if (operation.phase === 'db_committed') {
    await commitNativeArchiveHistory(operation);
    operation = await advanceNativeProjectUpdate(operation.operationId, operation.sequence, 'finalized');
  }
  if (operation.phase !== 'finalized') throw new Error('原更新阶段无效，未确认提交');
  void cleanupFinalizedNativeProjectUpdateSource(operation);
  return operation;
}

async function finishNativeUpdate(initial: NativeProjectUpdateJournal, assertCurrent?: () => void,
  transfer?: NativeProjectImportTransfer): Promise<NativeProjectUpdateJournal> {
  let operation = initial;
  if (operation.phase === 'finalized' || operation.phase === 'db_committed') return finalizeNativeUpdate(operation);
  if (operation.phase === 'aborted') throw new Error('原更新已撤销，备份和已发布素材仍保留');
  if (!operation.sourceRef) throw new Error('原更新的隔离来源缺失，请保留操作材料');
  const assertCurrentBeforeCommit = () => {
    transfer?.signal?.throwIfAborted();
    assertCurrent?.();
  };
  const port = createBoundProjectModelArchiveImportPort(operation.projectId, operation.sourceRef, transfer);
  await assertOriginalUpdate(operation); assertCurrentBeforeCommit();
  if (operation.phase === 'prepared') {
    for (const root of operation.next.project.storageBindings) if (root.rootRef !== operation.next.project.storageRootRef) {
      try { await invoke('resolve_native_project_media_subroot', { projectId: operation.projectId, rootRef: root.rootRef, create: false }); }
      catch { await invoke('resolve_native_project_media_subroot', { projectId: operation.projectId, rootRef: root.rootRef, create: true }); }
    }
    await assertOriginalUpdate(operation); assertCurrentBeforeCommit();
    operation = await advanceNativeProjectUpdate(operation.operationId, operation.sequence, 'media_publishing');
  }
  if (operation.phase === 'media_publishing') {
    const reference = await port.publishMedia(operation as ProjectModelTransferImportJournal);
    transfer?.signal?.throwIfAborted();
    await port.verifyMediaPublication(operation as ProjectModelTransferImportJournal, reference);
    await assertOriginalUpdate(operation); assertCurrentBeforeCommit();
    operation = await advanceNativeProjectUpdate(operation.operationId, operation.sequence, 'media_ready', reference);
  }
  if (operation.phase === 'media_ready') {
    await port.verifyMediaPublication(operation as ProjectModelTransferImportJournal, operation.mediaPublicationRef!);
    await assertOriginalUpdate(operation); assertCurrentBeforeCommit();
    operation = await commitNativeProjectUpdate(operation.operationId, operation.sequence);
  }
  return finalizeNativeUpdate(operation);
}

/** 各事务的副作用可能已提交，失败时必须保留原操作而不是生成新的 ID。 */
export function resumeNativeProjectUpdate(operationId: string, assertCurrent?: () => void): Promise<void> {
  return runNativeUpdate(operationId, async () => {
    const operation = await readNativeProjectUpdate(operationId);
    if (!operation) throw new Error('原更新操作不存在；请核对项目，不要直接重投');
    await finishNativeUpdate(operation, assertCurrent);
  });
}

async function makeUpdateInput(preview: NativeProjectUpdatePreview, choices: Readonly<Record<string, ProjectMergeSideV2>>,
  mode: 'update-existing' | 'restore-content', assertCurrent?: () => void, confirmedDropIds?: readonly string[]): Promise<UnstagedNativeProjectUpdate> {
  const expected = preview.expected, projectId = expected.aggregate.project.id;
  const current = await captureNativeProjectArchive(projectId);
  if (current.value.sourceToken !== expected.sourceToken || !expected.exchange) throw new Error('项目或历史已变化，请重新预览');
  const selected = mode === 'restore-content' ? preview.source.snapshot : resolveProjectMergeV2(preview.plan, choices);
  if (mode === 'update-existing' && preview.pendingOutputs.length) {
    assertSelectedOutputHistoryFiles(preview.source, preview.pendingOutputs, readProjectArchiveV4Files(selected), selected.media);
  }
  const retired = await listNativeRetiredIdentityIds(projectId);
  // 恢复被删除分集时分配全新逻辑身份，保留原身份的墓碑与历史回执。
  const rebound = rebindRetiredNativeSnapshot(selected, preview.localExchange, retired, preview.source.payload.videoEditor);
  const snapshot = pinNativeHistoricalEditorMedia({ selected: rebound.snapshot, local: preview.plan.local,
    localExchange: preview.localExchange, expected });
  const operationId = preview.operationId;
  await verifyNativeGlobalRecoverySources(expected, preview.globalFiles ?? []);
  const material = await materializeProjectModelArchiveBusiness(projectArchivePayloadFromSnapshotV2(snapshot), snapshot,
    expected, projectId, operationId, { exchange: preview.localExchange, snapshot: preview.plan.local },
    { allocateId: (kind) => `${kind === 'episode' ? 'e2' : kind === 'canvas' ? 'c2' : 'r2'}-${crypto.randomUUID()}`,
      folderName: expected.aggregate.project.dataFolder });
  if (mode === 'update-existing') {
    preserveNativeUpdateFields(expected, material.aggregate, preview.plan.local, snapshot, preview.localExchange, { confirmedDropIds });
  }
  const choice = mode === 'restore-content' ? 'incoming' : preview.editorChoiceRequired ? choices[NATIVE_EDITOR_CHOICE_KEY] : undefined;
  if (choice === 'incoming' && !editorFilesMatch(preview.source.payload.videoEditor?.records ?? [], preview.source.snapshot, selected)) {
    throw new Error('剪辑工程引用的素材与所选文件版本不一致，请保留对应素材或导入为新项目');
  }
  const editorRecords = resolveNativeEditorUpdate({ required: mode === 'restore-content' || preview.editorChoiceRequired,
    choice, currentRecords: expected.editorRecords ?? [], incoming: rebound.editor,
    identityMappings: material.identities, fileBindings: material.fileBindings,
    originalCanvasIds: expected.aggregate.canvases.map((item) => item.id),
    targetCanvasIds: material.aggregate.canvases.map((item) => item.id) });
  const parents = [preview.localExchange.localHead, preview.source.payload.exchange.head];
  const head = await createProjectExchangeRevisionV2(snapshot, [...new Map(parents.map((item) => [`${item.canonicalVersion}:${item.revisionId}`, item])).values()]);
  const bundle = await mergeBundle(preview.localExchange, preview.source.payload.exchange, head);
  const exchange: ProjectModelTransferExchange = { lineageId: snapshot.lineageId, localHead: bundle.head, bundle,
    identities: material.identities, fileBindings: material.fileBindings, stateVersion: expected.exchange.stateVersion + 1,
    published: expected.exchange.published };
  assertCurrent?.();
  const { backup, oldAssets, assetSnapshots, recoveryState } = await createNativeUpdateBackup(expected, operationId);
  if (!configValuesEqual(preview.globalFiles ?? [], recoveryState.globalFiles)) throw new Error('预览后全局素材变化，请重新对比');
  const assetRecords = materializeNativeArchiveAssetMetadata({ aggregate: material.aggregate, editors: editorRecords,
    identities: material.identities, bindings: material.fileBindings, selected: snapshot, source: preview.source.snapshot,
    metadata: preview.source.payload.assetMetadata, local: assetSnapshots });
  await verifyNativeUpdateBackup(projectId, backup); assertCurrent?.();
  const latest = await captureNativeProjectArchive(projectId);
  if (latest.value.sourceToken !== expected.sourceToken) throw new Error('备份后项目或历史发生变化，未更新');
  const packageDigest = await digest([preview.source.manifest, preview.source.payload.exchange]);
  const intentDigest = await digest([packageDigest, expected.sourceToken, mode, choices]);
  // 内容恢复保留今日历史；更新仅追加来源可证的输出快照，不恢复任务或租约。
  const history = mode === 'restore-content' ? [] : await importProjectModelArchiveHistory(preview.source, projectId,
    snapshot.lineageId, expected, { appendChat: false, appendMemories: false }, { identities: material.identities,
      episodes: material.aggregate.episodes, defaultCanvasId: material.aggregate.project.kind === 'standalone' ? material.aggregate.canvases[0]?.id : undefined,
      fileBindings: material.fileBindings, outputOrigins: new Set(preview.pendingOutputs.map((row) => row.archiveOriginId)) });
  assertCurrent?.();
  return { operationId, mode, packageDigest, intentDigest, sourceLineageId: snapshot.lineageId, targetProjectId: projectId,
    expected, next: { ...material.aggregate, bindings: [], previews: [] }, exchange, idMap: material.identities,
    history, media: material.media, editorRecords, backup, oldAssets, oldAssetSnapshots: assetSnapshots, recoveryState, assetRecords };
}

/** 预览选择、独立备份、隔离来源及原生发布通过 journal 构成同一可恢复操作。 */
export function applyNativeProjectUpdate(preview: NativeProjectUpdatePreview, choices: Readonly<Record<string, ProjectMergeSideV2>>,
  assertCurrent?: () => void, transfer?: NativeProjectImportTransfer): Promise<void> {
  return runNativeUpdate(preview.operationId, () => applyNativeProjectUpdateInOperation(preview, choices, assertCurrent, transfer));
}

async function applyNativeProjectUpdateInOperation(preview: NativeProjectUpdatePreview, choices: Readonly<Record<string, ProjectMergeSideV2>>,
  assertCurrent?: () => void, transfer?: NativeProjectImportTransfer): Promise<void> {
  transfer?.signal?.throwIfAborted();
  const { operationId, source, sourceDirectory } = preview;
  const projectId = preview.expected.aggregate.project.id;
  const intent = JSON.stringify(Object.entries(choices).sort(([a], [b]) => a.localeCompare(b)));
  const existing = await readNativeProjectUpdate(operationId);
  if (existing) {
    const expectedIntent = await digest([existing.packageDigest, preview.expected.sourceToken, 'update-existing', choices]);
    if (existing.mode !== 'update-existing' || existing.projectId !== projectId || existing.intentDigest !== expectedIntent) {
      throw new Error('原更新操作已冻结其他选择，请先核对');
    }
    try { await finishNativeUpdate(existing, assertCurrent, transfer); }
    catch (error) {
      if (transfer?.signal?.aborted && error === transfer.signal.reason) {
        throw new NativeProjectImportPausedError(operationId, error);
      }
      throw error;
    }
    return;
  }
  if (preview.alreadyApplied) return;
  if (!sourceDirectory) throw new Error('项目包隔离来源不可用，请重新预览');
  let attempt = updateAttempts.get(preview);
  if (attempt && attempt.intent !== intent) throw new Error('原更新操作已冻结选择，请先核对');
  if (!attempt) {
    transfer?.onNativeProgress?.({ phase: 'backup' });
    try {
      const input = await makeUpdateInput(preview, choices, 'update-existing', assertCurrent, transfer?.confirmedDropIds);
      attempt = { intent, input }; updateAttempts.set(preview, attempt);
    } finally { transfer?.onNativeProgress?.({ phase: 'idle' }); }
  }
  const { input } = attempt;
  assertCurrent?.();
  await withStagedNativeUpdateSource(source, sourceDirectory, { projectId, operationId, mode: 'update-existing' }, async (staged) => {
    assertCurrent?.();
    await finishNativeUpdate(await prepareNativeProjectUpdate({ ...input, ...staged }), assertCurrent, transfer);
  }, transfer);
}

/** 恢复读取原生备份，重新发布原素材并以新 journal 保存恢复前内容。 */
export function restoreNativeContentRecovery(projectId: string, recoveryId: string, operationId: string, assertCurrent?: () => void): Promise<void> {
  return runNativeUpdate(operationId, () => restoreNativeContentRecoveryInOperation(projectId, recoveryId, operationId, assertCurrent));
}

async function restoreNativeContentRecoveryInOperation(projectId: string, recoveryId: string, operationId: string, assertCurrent?: () => void): Promise<void> {
  const existing = await readNativeProjectUpdate(operationId);
  if (existing) { if (existing.mode !== 'restore-content' || existing.projectId !== projectId || existing.restoreRecoveryId !== recoveryId) throw new Error('恢复操作身份冲突');
    await finishNativeUpdate(existing, assertCurrent); return; }
  const point = (await listNativeContentRecoveryPoints(projectId)).find((item) => item.operationId === recoveryId);
  const { value: expected } = await captureNativeProjectArchive(projectId);
  if (!point?.exchange || !expected.exchange || point.exchange.lineageId !== expected.exchange.lineageId) throw new Error('恢复点来源不可用');
  const expectedExchange = expected.exchange;
  if (!point.backup) {
    if (expected.editorRecords?.length || (await createBoundProjectModelArchiveExportPort(projectId, '').inspectAssets(expected)).length) {
      throw new Error('旧恢复点没有独立素材备份，不能安全恢复');
    }
    const recovered = await prepareProjectModelArchiveCapture({ ...expected, aggregate: point.aggregate, exchange: point.exchange,
      includesHistory: false, history: [], historyBindings: [] }, []);
    const head = await createProjectExchangeRevisionV2(recovered.snapshot, [expected.exchange.localHead]);
    const bundle = await mergeBundle(expected.exchange, recovered.exchange.bundle, head);
    const exchange: ProjectModelTransferExchange = { ...expected.exchange, localHead: bundle.head, bundle,
      stateVersion: expected.exchange.stateVersion + 1 };
    assertCurrent?.();
    await replaceNativeContentWithRecovery({ operationId, expected, next: { ...point.aggregate, bindings: [], previews: [] }, exchange });
    return;
  }
  const retired = await listNativeRetiredIdentityIds(projectId);
  return withNativeRestorePoint(projectId, point, expected, async ({ source, directory, prepared: previous, reusableAssets: existingAssets }) => {
    // 老恢复点未冻结的标签/图片信息不能从今日索引补造为历史事实；原文件可复用时保留原ID。
    const assetSnapshots = point.assetSnapshots ?? [];
    // 带索引的恢复素材始终发布到新目录，旧路径及索引留给原历史，不与新身份争用同一路径。
    const indexedPaths = new Set(assetSnapshots.map((asset) => JSON.stringify([asset.rootRef, asset.path])));
    const reusableAssets = existingAssets.filter((asset) => !indexedPaths.has(JSON.stringify([asset.rootRef, asset.path])));
    const missingFiles = await prepareNativeMissingAssetBackup(expected, point, source, directory, operationId);
    await verifyNativeMissingAssetBackups(expected, [point], missingFiles, operationId);
    const portable = await materializeNativeArchiveGlobalAssets(expected, operationId, { files: [] });
    const localRead = createBoundProjectModelArchiveExportPort(projectId, '', missingFiles, true);
    const localAssets = await localRead.inspectAssets(portable);
    const local = await prepareProjectModelArchiveCapture(portable, localAssets);
    assertRetiredEditorKnown(source.payload.videoEditor, local.payload.videoEditor, source.snapshot, local.snapshot);
    const identities = [...local.exchange.identities];
    for (const identity of previous.exchange.identities) {
      const sourceMatch = identities.find((item) => item.kind === identity.kind && item.sourceId === identity.sourceId);
      const localMatch = identities.find((item) => item.kind === identity.kind && item.localId === identity.localId);
      if (sourceMatch && !configValuesEqual(sourceMatch, identity) || localMatch && !configValuesEqual(localMatch, identity)) {
        throw new Error('恢复点的协作身份与当前作品冲突，未恢复');
      }
      if (!sourceMatch) identities.push(identity);
    }
    // 协作身份必须全新，旧 sourceId 和本机墓碑继续保留供审计。
    const rebound = rebindRetiredNativeSnapshot(source.snapshot, local.exchange, retired, source.payload.videoEditor);
    const snapshot = pinNativeHistoricalEditorMedia({ selected: rebound.snapshot, local: local.snapshot,
      localExchange: local.exchange, expected });
    const sourceFiles = readProjectArchiveV4Files(source.snapshot);
    const reusableKeys = new Set(reusableAssets.map((item) => JSON.stringify([item.rootRef, item.path])));
    const missingIds = new Set<string>();
    for (const asset of point.oldAssets ?? []) {
      if (reusableKeys.has(JSON.stringify([asset.rootRef, asset.path]))) continue;
      const roots = previous.exchange.identities.filter((item) => item.kind === 'storage-root' && item.localId === asset.rootRef);
      const matches = previous.exchange.fileBindings.filter((item) => roots.length === 1 && item.rootRef === roots[0].sourceId && item.localRelativePath === asset.path);
      if (matches.length !== 1) throw new Error('缺失恢复素材没有唯一原文件身份');
      missingIds.add(matches[0].id);
    }
    // 未复用原文件不得继承旧路径；发布器将其从原备份写入本操作的新目录。
    const fileBindings = previous.exchange.fileBindings.filter((item) => !missingIds.has(item.id));
    for (const binding of local.exchange.fileBindings) if (!missingIds.has(binding.id) && !fileBindings.some((item) => item.id === binding.id)) fileBindings.push(binding);
    const available = { ...previous.exchange, identities, fileBindings };
    const material = await materializeProjectModelArchiveBusiness(projectArchivePayloadFromSnapshotV2(snapshot), snapshot,
      expected, projectId, operationId, { exchange: available, snapshot },
      { allocateId: (kind) => `${kind === 'episode' ? 'e2' : kind === 'canvas' ? 'c2' : 'r2'}-${crypto.randomUUID()}`,
        folderName: expected.aggregate.project.dataFolder });
    const mapIdentity = (kind: 'episode' | 'canvas', from: string) => {
      const previousMappings = previous.exchange.identities.filter((item) => item.kind === kind && item.localId === from);
      if (previousMappings.length !== 1) throw new Error('恢复点缺少原身份映射');
      const oldSource = previousMappings[0].sourceId;
      const changes = rebound.rebindings.filter((item) => item.kind === kind && item.from === oldSource);
      if (changes.length > 1) throw new Error('恢复身份映射重复');
      const targetSource = changes[0]?.to ?? oldSource;
      const targetMappings = material.identities.filter((item) => item.kind === kind && item.sourceId === targetSource);
      if (targetMappings.length !== 1) throw new Error('恢复目标身份缺失');
      return { from, to: targetMappings[0].localId };
    };
    // 仓储以恢复点的根为先，再追加当前新增根，保持原先身份与顺序。
    const roots = structuredClone(point.aggregate.project.storageBindings);
    for (const binding of expected.aggregate.project.storageBindings) {
      const existing = roots.find((item) => item.rootRef === binding.rootRef);
      if (existing && !configValuesEqual(existing, binding)) throw new Error('恢复素材根绑定已变化');
      if (!existing) roots.push(structuredClone(binding));
    }
    if (material.aggregate.project.storageBindings.some((item) => !roots.some((root) => configValuesEqual(root, item)))) {
      throw new Error('恢复素材根不属于原恢复点或当前作品');
    }
    material.aggregate.project.storageBindings = roots;
    const episodeIds = point.aggregate.episodes.map((item) => mapIdentity('episode', item.id));
    const canvasIds = point.aggregate.canvases.map((item) => mapIdentity('canvas', item.id));
    // 同一文件 ID、根与摘要必须一致；缺失或变化的文件只能从备份发布到新路径。
    const files = (point.oldAssets ?? []).map((asset) => {
      const roots = previous.exchange.identities.filter((item) => item.kind === 'storage-root' && item.localId === asset.rootRef);
      if (roots.length !== 1) throw new Error('恢复素材根身份无效');
      const candidates = previous.exchange.fileBindings.filter((item) => item.rootRef === roots[0].sourceId && item.localRelativePath === asset.path);
      if (candidates.length !== 1) throw new Error('恢复素材缺少唯一原文件绑定');
      const old = candidates[0];
      const sourceFile = sourceFiles.find((item) => item.id === old.id && item.rootRef === old.rootRef && item.relativePath === old.relativePath);
      const descriptor = source.snapshot.media.find((item) => item.id === sourceFile?.mediaId);
      const targets = material.fileBindings.filter((item) => item.id === old.id && item.rootRef === old.rootRef
        && item.relativePath === old.relativePath);
      if (!descriptor || descriptor.bytes !== asset.bytes || descriptor.sha256 !== asset.sha256 || targets.length !== 1) {
        throw new Error('恢复素材的原身份、路径或摘要不一致，未恢复');
      }
      const targetPath = targets[0].localRelativePath;
      const reusable = reusableKeys.has(JSON.stringify([asset.rootRef, asset.path]));
      const publications = material.media.filter((item) => item.rootRef === asset.rootRef && item.relativePath === targetPath
        && item.bytes === asset.bytes && item.sha256 === asset.sha256);
      if (reusable ? targetPath !== asset.path || publications.length !== 0 : targetPath === asset.path || publications.length !== 1) {
        throw new Error('恢复素材的复用或发布状态不一致，未恢复');
      }
      return { rootRef: asset.rootRef, from: asset.path, to: targetPath };
    });
    const recoveredAssets = allocateNativeRecoveryAssets(projectId, point.aggregate.project.storageRootRef, assetSnapshots, files, canvasIds,
      point.aggregate.bindings.filter((binding) => binding.retired && binding.canvasId).map((binding) => binding.canvasId!));
    const rawRecovery = { recoveryId, episodeIds, canvasIds, files, rebindings: rebound.rebindings, assets: recoveredAssets.mappings, assetSnapshots };
    const raw = materializeNativeRawRecovery({ original: point.aggregate, target: material.aggregate,
      episodeIds, canvasIds, files, editors: point.editorRecords ?? [],
      assets: referencedNativeRecoveryAssets(point.aggregate, point.editorRecords ?? [], recoveredAssets.mappings), knownAssets: recoveredAssets.mappings });
    const parents = [local.exchange.localHead, source.payload.exchange.head];
    const head = await createProjectExchangeRevisionV2(snapshot,
      [...new Map(parents.map((item) => [`${item.canonicalVersion}:${item.revisionId}`, item])).values()]);
    const bundle = await mergeBundle(local.exchange, source.payload.exchange, head);
    const exchange: ProjectModelTransferExchange = { lineageId: source.snapshot.lineageId, localHead: bundle.head, bundle,
      identities: material.identities, fileBindings: material.fileBindings, stateVersion: expectedExchange.stateVersion + 1,
      published: expectedExchange.published };
    const next = raw.aggregate;
    assertCurrent?.();
    const { backup, oldAssets, assetSnapshots: oldAssetSnapshots, recoveryState } = await createNativeUpdateBackup(expected, operationId, missingFiles, true);
    await verifyNativeRestoreAssets(projectId, point, expected, reusableAssets); assertCurrent?.();
    const packageDigest = await digest([source.manifest, source.payload.exchange]);
    const intentDigest = await digest([packageDigest, expected.sourceToken, 'restore-content', recoveryId]);
    assertCurrent?.();
    const input: UnstagedNativeProjectUpdate = { operationId, mode: 'restore-content', packageDigest, intentDigest,
      sourceLineageId: source.snapshot.lineageId, targetProjectId: projectId, expected, next, exchange,
      idMap: material.identities, history: [], media: material.media, editorRecords: raw.editors, backup, oldAssets,
      restoreRecoveryId: recoveryId, restoreAssets: structuredClone(reusableAssets), rawRecovery, oldAssetSnapshots,
      assetRecords: recoveredAssets.records, recoveryState };
    await withStagedNativeUpdateSource(source, directory, { projectId, operationId, mode: 'restore-content' }, async (staged) => {
      assertCurrent?.();
      await finishNativeUpdate(await prepareNativeProjectUpdate({ ...input, ...staged }), assertCurrent);
    });
  });
}
