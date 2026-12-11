/** 项目包预览与更新编排。会话仅驻留内存，任何预览都不写已有项目。 */
import { invoke, convertFileSrc } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { exists } from '@tauri-apps/plugin-fs';
import * as files from '../fileService';
import { readArchiveProject, readArchiveChat, readArchiveEpisodes, restoreProjectArchive,
  type ProjectArchiveManifest, type ProjectArchiveChatPayload, type ProjectImportResult } from './projectTransferService';
import type { ProjectSaveData } from '../storageService';
import type { ValidatedProjectArchiveV4 } from '../../types/projectArchiveV4';
import type { ProjectExchangeBundle, ProjectExchangeIdentity, ProjectExchangeRevision, ProjectExchangeState } from '../../types/projectExchange';
import { materializeExchangeSnapshot, safeExchangePath, exchangeEqual, type ArchiveAssetDigest, type ExchangeCapture } from './projectExchangeDomain';
import { createProjectExchangeRevision, parseProjectExchangeBundle, findProjectExchangeBase, verifyProjectExchangeRevision,
  verifyProjectExchangeHeader } from './projectExchangeFormat';
import { loadProjectExchangeGraph, loadProjectExchangeState, parseProjectExchangeState } from '../indexedDb/projectExchangeRepository';
import { beginProjectImportOperation, advanceProjectImportOperation, savePreparedProjectImportOperation, commitProjectImport, readProjectImportOperation, readProjectImportScope, getProjectImportRecovery,
  type ProjectImportCommit, type ProjectImportHistoryRow } from '../indexedDb/projectImportRepository';
import { resolveProjectMerge, type ProjectMergePlan, type ProjectMergeSide } from './projectMergeService';
import { compareProjectSnapshots, captureProjectSnapshot } from './projectMergeWorkerClient';
import { configValuesEqual } from '../configPatch';
import { sha256BytesHex } from '../mediaDataUrl';
import { toProjectSummaryRecord } from '../indexedDb/projectSummary';
import { normalizeStoryGraph } from '../storyGraphService';
import { selectArchiveImportPaths } from './projectArchiveValidation';
import { indexArchiveItemsBy } from './projectArchiveAssetMetadata';
import { normalizeConversationWorkbenchTarget } from '../chat/workbenchConversationScope';
import { openDB } from '../indexedDb/schema';
import { assertLegacyProjectWritesAllowed } from '../indexedDb/legacyProjectWriteGuard';
import { throwProjectImportCommitFailure } from './projectImportOutcome';
import { resumeProjectImportOperation, verifyPreparedProjectImportMedia } from './projectImportResumeService';
import { assertLegacyProjectArchiveRoots } from './projectArchiveRoots';
import type { NativeProjectImportTransfer } from './nativeProjectImportTransfer';
import { PROJECT_ARCHIVE_ASSETS_DIRECTORY } from '../../utils/projectArchivePaths';
export { resumeProjectImportOperation };

/** 接收端重建本机令牌；可交换语义不含该令牌，旧候选还受 exchangeEpoch 约束。 */
function restoreImportedGraphRevisions(records: ProjectSaveData[], before: readonly ProjectSaveData[]): ProjectSaveData[] {
  return records.map((record) => {
    if (!record.series?.storyGraph) return record;
    const previous = before.find((item) => item.id === record.id)?.series?.storyGraph?.revision ?? 0;
    if (!Number.isSafeInteger(previous) || previous >= Number.MAX_SAFE_INTEGER) throw new Error('故事图本机版本已超出范围');
    return { ...record, series: { ...record.series,
      storyGraph: normalizeStoryGraph({ ...record.series.storyGraph, revision: previous + 1 }) } };
  });
}

export interface PreparedProjectImport {
  id: string; stagingProjectId: string; stagingFolder: string; archivePath: string; directory: string;
  manifest: ProjectArchiveManifest; records: ProjectSaveData[]; chat: Array<ProjectArchiveChatPayload | null>;
  assets: ArchiveAssetDigest[]; bundle: ProjectExchangeBundle | null; sourceState: ProjectExchangeState | null; disposed: boolean;
  /** 已校验的新结构来源；旧包不能投影时仍允许使用原有旧项目更新流程。 */
  nativeSource: ValidatedProjectArchiveV4 | null;
  nativeSourceError?: string;
}
export interface ProjectImportPreview {
  sessionId: string; targetId: string; expectedRecords: ProjectSaveData[]; expectedState: ProjectExchangeState | null;
  local: ExchangeCapture; incoming: ExchangeCapture; plan: ProjectMergePlan; baseStatus: string; localDirectory: string;
  incomingHead: ProjectExchangeRevision | null; localHead: ProjectExchangeRevision | null;
  nativeUpdate?: import('../nativeProjectUpdateService').NativeProjectUpdatePreview;
}
/** V2 差异只投影显示字段；应用时仍使用原始 V2 计划。 */
export function nativeImportPreview(sessionId: string, targetId: string,
  nativeUpdate: import('../nativeProjectUpdateService').NativeProjectUpdatePreview): ProjectImportPreview {
  const changes = nativeUpdate.plan.changes.map((change) => ({ ...change,
    kind: change.kind === 'episode' || change.kind === 'canvas' ? 'project' as const : change.kind,
    label: change.entityKey }));
  return { sessionId, targetId, expectedRecords: [], expectedState: null,
    local: null as unknown as ExchangeCapture, incoming: null as unknown as ExchangeCapture,
    plan: { ...nativeUpdate.plan, changes, alreadyApplied: nativeUpdate.alreadyApplied } as unknown as ProjectMergePlan,
    baseStatus: 'found', localDirectory: '', incomingHead: null, localHead: null, nativeUpdate };
}
export interface ProjectImportOptions extends NativeProjectImportTransfer {
  appendChat: boolean; appendMemories: boolean; independent?: boolean;
  onTransfer?: (operationId: string) => void;
}
const sessions = new Map<string, PreparedProjectImport>();
const cleanedSessions = new WeakSet<PreparedProjectImport>();
const sessionCleanups = new WeakMap<PreparedProjectImport, Promise<void>>();
interface ImportIntent { intent: string; preview: ProjectImportPreview | null }
const importAttempts = new WeakMap<PreparedProjectImport, ImportIntent & { result: Promise<ProjectImportResult> }>();
type ImportCounts = Pick<ProjectImportResult, 'assetCount' | 'conversationCount' | 'memoryCount'>;
const frozenUpdates = new WeakMap<PreparedProjectImport, ImportIntent & { operationId: string; counts: ImportCounts }>();
const recoveryCopyIds = new WeakMap<ProjectImportPreview, string>();
const successfulImportSessions = new WeakSet<PreparedProjectImport>();
const sessionControllers = new WeakMap<PreparedProjectImport, AbortController>();
const sessionReaders = new WeakMap<PreparedProjectImport, Set<Promise<void>>>();
/** 改绑文件位置后保留旧路径墓碑，防止仍在磁盘的旧原稿被下次扫描当成新附件。 */
function remapImportIdentities(current: readonly ProjectExchangeIdentity[], updates: readonly ProjectExchangeIdentity[],
  previousPaths: readonly ProjectExchangeIdentity[] = current): ProjectExchangeIdentity[] {
  const identities = [...new Map([...current, ...updates].map((identity) => [JSON.stringify([identity.kind, identity.scopeId, identity.id]), identity])).values()];
  const filePathKey = (identity: ProjectExchangeIdentity) => JSON.stringify([identity.scopeId, identity.localId]);
  const filePaths = new Set(identities.filter((identity) => identity.kind === 'file').map(filePathKey));
  for (const previous of previousPaths) {
    if (previous.kind !== 'file') continue;
    const key = filePathKey(previous);
    if (filePaths.has(key)) continue;
    filePaths.add(key);
    identities.push({ kind: 'file', scopeId: previous.scopeId, id: crypto.randomUUID(), localId: previous.localId });
  }
  return identities;
}
function requireSession(session: PreparedProjectImport) {
  if (session.disposed || sessions.get(session.id) !== session) throw new Error('项目包预览已关闭，请重新选择');
}
/** 读取预览暂存期间禁止清理；关闭先撤销会话，待现有读取退出后再清理。 */
export async function withPreparedProjectImportRead<T>(session: PreparedProjectImport, work: () => Promise<T>): Promise<T> {
  requireSession(session);
  const readers = sessionReaders.get(session) ?? new Set<Promise<void>>();
  sessionReaders.set(session, readers);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  readers.add(pending);
  try { return await work(); }
  finally {
    readers.delete(pending);
    if (!readers.size && sessionReaders.get(session) === readers) sessionReaders.delete(session);
    release();
  }
}
export async function closePreparedProjectImport(session: PreparedProjectImport): Promise<void> {
  if (cleanedSessions.has(session)) return;
  session.disposed = true; sessions.delete(session.id);
  sessionControllers.get(session)?.abort();
  await Promise.all([...(sessionReaders.get(session) ?? [])]);
  // journal 已冻结原暂存引用；pending/失败/未知提交都不能因关闭预览丢掉恢复来源。
  if ((importAttempts.has(session) || frozenUpdates.has(session)) && !successfulImportSessions.has(session)) return;
  let pending = sessionCleanups.get(session);
  if (!pending) {
    pending = files.deleteProjectDataDir(session.stagingProjectId, { throwOnError: true }).then(() => { cleanedSessions.add(session); });
    sessionCleanups.set(session, pending);
  }
  try { await pending; }
  finally { if (sessionCleanups.get(session) === pending) sessionCleanups.delete(session); }
}
/** 导入入口与导出发布前共用同一份收件校验，输入是已序列化 JSON 和真实素材清单。 */
export async function readProjectArchiveContents({ texts, assets }: { texts: Record<string, string>; assets: ArchiveAssetDigest[] }):
  Promise<Pick<PreparedProjectImport, 'manifest' | 'records' | 'chat' | 'assets' | 'bundle' | 'sourceState'>> {
  const manifest = JSON.parse(texts['manifest.json'] ?? 'null') as ProjectArchiveManifest;
  if (!manifest || !Number.isSafeInteger(manifest.formatVersion) || manifest.formatVersion < 1 || manifest.formatVersion > 3) throw new Error('项目包版本无效或需要升级应用');
  const owner = readArchiveProject(JSON.parse(texts['project.json'] ?? 'null'), '项目记录');
  if (manifest.projectId !== owner.id) throw new Error('项目包清单与项目身份不一致');
  const episodes = readArchiveEpisodes(texts['episodes.json'], manifest, owner);
  const bundle = manifest.formatVersion === 3 ? await parseProjectExchangeBundle(texts['exchange.json']) : null;
  if (!Array.isArray(assets)) throw new Error('原生归档组件需要重新编译，请重启桌面开发服务');
  let sourceState: ProjectExchangeState | null = null;
  if (bundle) {
    const head = bundle.revisions.find((revision) => revision.revisionId === bundle.headRevisionId)!;
    sourceState = parseProjectExchangeState(JSON.parse(texts['exchange-state.json'] ?? 'null'));
    if (sourceState.ownerId !== owner.id || sourceState.lineageId !== bundle.lineageId || sourceState.headRevisionId !== bundle.headRevisionId
      || sourceState.rootProjectId !== head.snapshot.rootProjectId) throw new Error('项目包来源映射不一致');
    const mediaById = indexArchiveItemsBy(head.snapshot.media, (item) => item.id);
    const assetsByPath = indexArchiveItemsBy(assets, (item) => safeExchangePath(item.path));
    for (const file of bundle.files) {
      const descriptor = mediaById.get(file.mediaId)!;
      const actual = assetsByPath.get(file.archivePath.slice(7));
      if (!actual || actual.bytes !== descriptor.bytes || actual.sha256 !== descriptor.sha256) throw new Error('项目包素材校验失败，未修改本机项目');
    }
    const captured = await captureProjectSnapshot([owner, ...episodes.map((item) => item.project)], assets, sourceState, head.snapshot);
    if (!exchangeEqual(captured.snapshot, head.snapshot)) throw new Error('项目包业务记录与协作快照不一致');
  }
  return { manifest, records: [owner, ...episodes.map((item) => item.project)],
    chat: [readArchiveChat(JSON.parse(texts['chat.json'] ?? 'null')), ...episodes.map((item) => item.chat)], assets, bundle, sourceState };
}
export async function prepareProjectImport(): Promise<PreparedProjectImport | null> {
  if (!files.isTauriEnv()) throw new Error('项目导入仅在桌面版可用');
  const archivePath = await open({ multiple: false, title: '选择项目包', filters: [{ name: 'AI Canvas 项目包', extensions: ['aicanvas'] }] });
  if (typeof archivePath !== 'string' || !archivePath) return null;
  return prepareProjectImportSource({ archivePath });
}

export function prepareDroppedProjectImport(archivePath: string): Promise<PreparedProjectImport> {
  return prepareProjectImportSource({ archivePath });
}

export function prepareNovelWriterProjectImport(requestId: string): Promise<PreparedProjectImport> {
  return prepareProjectImportSource({ requestId });
}

async function prepareProjectImportSource(input: { archivePath: string } | { requestId: string }): Promise<PreparedProjectImport> {
  const stagingProjectId = crypto.randomUUID(), stagingFolder = files.buildProjectFolderName('导入预览', stagingProjectId);
  files.registerProjectFolder(stagingProjectId, stagingFolder);
  try {
    const directory = await files.ensureProjectDataDir(stagingProjectId); if (!directory) throw new Error('无法准备导入目录');
    type UnpackedArchive = { texts: Record<string, string>; assets: ArchiveAssetDigest[] };
    const unpacked = 'requestId' in input
      ? await invoke<UnpackedArchive>('novelwriter_sync_unpack', { requestId: input.requestId, assetsDir: directory })
      : await invoke<UnpackedArchive>('unpack_project_archive', { archivePath: input.archivePath, assetsDir: directory });
    const manifest = JSON.parse(unpacked.texts['manifest.json'] ?? 'null') as ProjectArchiveManifest | null;
    const isV4 = manifest?.formatVersion === 4;
    if ('requestId' in input && !isV4) throw new Error('请选择 NovelWriter 导出的 v4 项目包。');
    const contents = isV4 ? null : await readProjectArchiveContents(unpacked);
    let nativeSource: ValidatedProjectArchiveV4 | null = null, nativeSourceError: string | undefined;
    try {
      nativeSource = await (await import('./projectModelArchiveService')).readProjectModelArchive(unpacked.texts, unpacked.assets);
    } catch (error) {
      if (isV4) throw error;
      // 新模型额外校验失败不能改变旧包更新既有旧项目的行为。
      nativeSourceError = '该旧项目包无法转换为新结构，可继续用于更新旧项目';
    }
    if (isV4 && !nativeSource) throw new Error('项目包校验失败');
    const source = contents ?? { manifest: nativeSource!.manifest, records: [], chat: [], assets: nativeSource!.assets, bundle: null, sourceState: null };
    const session: PreparedProjectImport = { id: crypto.randomUUID(), stagingProjectId, stagingFolder,
      archivePath: 'archivePath' in input ? input.archivePath : '', directory,
      ...source, nativeSource, ...(nativeSourceError ? { nativeSourceError } : {}), disposed: false };
    sessions.set(session.id, session); return session;
  } catch (error) { await files.deleteProjectDataDir(stagingProjectId, { throwOnError: true }).catch(() => undefined); throw error; }
}

export async function prepareExchangeExportMaterial(records: ProjectSaveData[], assets: ArchiveAssetDigest[], directory?: string,
  source?: import('../indexedDb/projectArchiveRepository').LegacyProjectArchiveCapture): Promise<{
    bundle: ProjectExchangeBundle; checkpoint: import('../indexedDb/projectExchangeRepository').ProjectExchangeCheckpointInput;
  }> {
  await assertLegacyProjectWritesAllowed(await openDB());
  const ownerId = records[0].id, previous = source ? (source.state ? parseProjectExchangeState(source.state) : null) : await loadProjectExchangeState(ownerId);
  const graph = source ? {
    revisions: await Promise.all(source.graph.filter((row) => row.snapshot).map((row) => verifyProjectExchangeRevision(row))),
    ancestors: await Promise.all(source.graph.filter((row) => !row.snapshot).map((row) => verifyProjectExchangeHeader(row))),
  } : previous ? await loadProjectExchangeGraph(previous.lineageId) : { revisions: [], ancestors: [] };
  const oldHead = graph.revisions.find((revision) => revision.revisionId === previous?.headRevisionId);
  const captured = await captureProjectSnapshot(records, assets, previous, oldHead?.snapshot, directory);
  let head = await createProjectExchangeRevision(captured.snapshot, previous ? [previous.headRevisionId] : []);
  if (oldHead?.contentDigest === head.contentDigest) head = oldHead;
  const sorted = (items: ProjectSaveData[]) => [...items].sort((a, b) => a.id.localeCompare(b.id));
  if (!configValuesEqual(sorted(records), sorted(await readProjectImportScope(ownerId)))) throw new Error('项目在导出准备期间发生变化，请重新导出');
  const state: ProjectExchangeState = { ownerId, lineageId: captured.snapshot.lineageId, rootProjectId: captured.snapshot.rootProjectId,
    headRevisionId: head.revisionId, stateVersion: (previous?.stateVersion ?? 0) + 1, identities: captured.identities };
  const revisions = [...graph.revisions.filter((revision) => revision.revisionId !== head.revisionId), head];
  const filesByMediaId = indexArchiveItemsBy(head.snapshot.entities.filter((entity) => entity.kind === 'file'), (entity) => entity.data.mediaId as string);
  const bundle = await parseProjectExchangeBundle({ format: 'ai-canvas-project-exchange', version: 1, packageId: crypto.randomUUID(),
    lineageId: state.lineageId, headRevisionId: head.revisionId, revisions, ancestors: graph.ancestors,
    files: head.snapshot.media.map((descriptor) => {
      const entity = filesByMediaId.get(descriptor.id)!;
      return { mediaId: descriptor.id, archivePath: `assets/${captured.files.get(entity.id)!}` };
    }) });
  // 准备材料不推进已发布状态；原生发布回执核实后才登记 checkpoint。
  return { bundle, checkpoint: { expectedState: previous, state, revisions: [head] } };
}

/** 保留旧纯准备 API；调用者不能把返回 bundle 当作已发布回执。 */
export async function prepareExchangeExport(records: ProjectSaveData[], assets: ArchiveAssetDigest[], directory?: string): Promise<ProjectExchangeBundle> {
  return (await prepareExchangeExportMaterial(records, assets, directory)).bundle;
}

/** 旧包只按仍保留的源 ID 人工对照；从不据此宣称找到了共同版本。 */
export async function previewProjectImport(session: PreparedProjectImport, targetId: string, confirmedBase?: PreparedProjectImport): Promise<ProjectImportPreview> {
  requireSession(session);
  if (session.manifest.formatVersion === 4 || confirmedBase?.manifest.formatVersion === 4) throw new Error('新结构项目包暂不支持更新已有项目');
  const expectedRecords = await readProjectImportScope(targetId), expectedState = await loadProjectExchangeState(targetId);
  files.registerProjectFolders(expectedRecords);
  const directory = await files.ensureProjectDataDir(targetId); if (!directory) throw new Error('无法读取目标项目素材');
  await assertLegacyProjectArchiveRoots(expectedRecords, directory);
  const localGraph = expectedState ? await loadProjectExchangeGraph(expectedState.lineageId) : { revisions: [], ancestors: [] };
  const localSnapshot = localGraph.revisions.find((item) => item.revisionId === expectedState?.headRevisionId)?.snapshot;
  if (expectedState && !localSnapshot) throw new Error('本机协作版本缺少完整快照，请使用原始项目包恢复');
  const assets = await invoke<ArchiveAssetDigest[]>('inspect_project_archive_assets', { assetsDir: directory,
    includeImportPaths: selectArchiveImportPaths(expectedRecords, expectedState, localSnapshot, directory) });
  let incomingHead: ProjectExchangeRevision | null = null, localHead: ProjectExchangeRevision | null = null, baseStatus = 'manual';
  let local = await captureProjectSnapshot(expectedRecords, assets, expectedState, localSnapshot, directory);
  let incoming: ExchangeCapture;
  let base = null;
  if (session.bundle) {
    incomingHead = session.bundle.revisions.find((revision) => revision.revisionId === session.bundle!.headRevisionId)!;
    if (!expectedState || expectedState.lineageId !== session.bundle.lineageId || expectedState.rootProjectId !== incomingHead.snapshot.rootProjectId) {
      throw new Error('该项目与项目包没有相同的协作来源。旧项目请先用原始导出包导入建立来源，或作为新项目导入。');
    }
    const graph = await loadProjectExchangeGraph(expectedState.lineageId);
    const full = new Map([...graph.revisions, ...session.bundle.revisions].map((revision) => [revision.revisionId, revision]));
    const headers = new Map([...graph.ancestors, ...session.bundle.ancestors].filter((item) => !full.has(item.revisionId)).map((item) => [item.revisionId, item]));
    const match = await findProjectExchangeBase(expectedState.headRevisionId, incomingHead.revisionId, [...full.values()], [...headers.values()]);
    baseStatus = match.status; if (match.status === 'found') base = match.revision.snapshot;
    const bundleFiles = indexArchiveItemsBy(session.bundle.files, (file) => file.mediaId);
    incoming = { snapshot: incomingHead.snapshot, identities: [], files: new Map(incomingHead.snapshot.entities.filter((item) => item.kind === 'file')
      .map((item) => [item.id, bundleFiles.get(item.data.mediaId as string)!.archivePath.slice(7)])) };
    const oldHead = full.get(expectedState.headRevisionId);
    localHead = await createProjectExchangeRevision(local.snapshot, [expectedState.headRevisionId]);
    if (oldHead?.contentDigest === localHead.contentDigest) localHead = oldHead;
  } else {
    // 对齐 owner，分集只有源 ID 仍相同时才配对；其余分集都是明确新增/删除候选。
    const adjusted = session.records.map((record, index) => ({ ...record, id: index === 0 ? targetId : record.id, parentId: index === 0 ? undefined : targetId }));
    const temporary: ProjectExchangeState = { ownerId: targetId, lineageId: local.snapshot.lineageId, rootProjectId: local.snapshot.rootProjectId,
      stateVersion: 1, headRevisionId: '0'.repeat(64), identities: local.identities.filter((item) => item.kind === 'project') };
    incoming = await captureProjectSnapshot(adjusted, session.assets, temporary);
    // 相同旧包文件路径只作为人工对照键，不能自动判断删除。
    const localFiles = new Map(local.identities.filter((item) => item.kind === 'file').map((item) => [item.localId, item.id]));
    const adjustedState = { ...temporary, identities: [...temporary.identities, ...incoming.identities.filter((item) => item.kind === 'file').map((item) => ({ ...item, id: localFiles.get(item.localId) ?? item.id }))] };
    incoming = await captureProjectSnapshot(adjusted, session.assets, adjustedState);
    // 手工对比没有可证明的共同版本；没有本机来源时，应用后仅建立本机无父修订。
    local = { ...local, snapshot: { ...local.snapshot, lineageId: incoming.snapshot.lineageId } };
    if (confirmedBase) {
      requireSession(confirmedBase);
      const baseRecords = confirmedBase.records.map((record, index) => ({ ...record,
        id: index === 0 ? targetId : record.id, parentId: index === 0 ? undefined : targetId }));
      // 来源由用户确认；只对齐明确保留的 ID，不按名称/序号猜配分集或资产。
      const mappings = new Map([...incoming.identities, ...local.identities].map((item) => [JSON.stringify([item.kind, item.scopeId, item.localId]), item]));
      const baseState = { ...temporary, identities: [...mappings.values()] };
      base = (await captureProjectSnapshot(baseRecords, confirmedBase.assets, baseState)).snapshot;
      baseStatus = 'externalConfirmed';
    }
  }
  const plan = await compareProjectSnapshots(base, local.snapshot, incoming.snapshot);
  if (session.bundle && expectedState) {
    const graph = await loadProjectExchangeGraph(expectedState.lineageId);
    const full = new Map([...graph.revisions, ...session.bundle.revisions].map((item) => [item.revisionId, item]));
    const headers = [...graph.ancestors, ...session.bundle.ancestors].filter((item) => !full.has(item.revisionId));
    const match = await findProjectExchangeBase(expectedState.headRevisionId, incomingHead!.revisionId, [...full.values()], [...new Map(headers.map((item) => [item.revisionId, item])).values()]);
    plan.alreadyApplied = match.status === 'found' && match.revision.revisionId === incomingHead!.revisionId;
  }
  return { sessionId: session.id, targetId, expectedRecords, expectedState, local, incoming, plan, baseStatus, incomingHead, localHead, localDirectory: directory };
}

/** 只为已校验的本地文件生成预览地址；不加载包内任意网络 URL。 */
export function projectImportMediaPreview(session: PreparedProjectImport, preview: ProjectImportPreview, side: 'local' | 'incoming', value: unknown): { url: string; kind: string } | null {
  if (preview.nativeUpdate || value === undefined) return null;
  const capture = side === 'local' ? preview.local : preview.incoming;
  const token = JSON.stringify(value).match(/exchange-file:([A-Za-z0-9_-]+)/)?.[1];
  const entity = token ? capture.snapshot.entities.find((item) => item.kind === 'file' && item.id === token)
    : capture.snapshot.entities.find((item) => item.kind === 'file' && typeof value === 'object' && value !== null && 'mediaId' in value && item.data.mediaId === value.mediaId);
  const descriptor = capture.snapshot.media.find((item) => item.id === entity?.data.mediaId);
  const path = entity ? capture.files.get(entity.id) : undefined;
  if (!path || !descriptor || !['image', 'video', 'audio'].includes(descriptor.kind)) return null;
  return { url: convertFileSrc(files.joinPath(side === 'local' ? preview.localDirectory : session.directory, safeExchangePath(path))), kind: descriptor.kind };
}

async function historyRows(session: PreparedProjectImport, records: ProjectSaveData[], options: ProjectImportOptions,
  identities: ProjectExchangeState['identities']): Promise<ProjectImportHistoryRow[]> {
  if (!options.appendChat && !options.appendMemories) return [];
  const rows: ProjectImportHistoryRow[] = [], namespace = session.bundle?.lineageId ?? session.manifest.projectId;
  const origin = async (kind: string, source: { id: string }) => {
    const stored = (source as { archiveOriginId?: unknown }).archiveOriginId;
    return typeof stored === 'string' && /^[a-f0-9]{64}$/.test(stored) ? stored
      : sha256BytesHex(new TextEncoder().encode(JSON.stringify([namespace, kind, source.id])));
  };
  const stable = async (kind: string, source: { id: string }, projectId: string) => 'exchange-' + await sha256BytesHex(new TextEncoder().encode(JSON.stringify([projectId, kind, await origin(kind, source)])));
  const retained = new Set(records.map((record) => record.id));
  const projectMap = new Map(session.records.map((record, index) => {
    const logical = session.sourceState?.identities.find((item) => item.kind === 'project' && item.localId === record.id)?.id;
    const local = index === 0 ? records[0].id : identities.find((item) => item.kind === 'project' && item.id === (logical ?? record.id))?.localId;
    return [record.id, local && retained.has(local) ? local : undefined];
  }));
  const conversations = new Map<string, string>(), messages = new Map<string, string>(), messageConversations = new Map<string, string>();
  // 先为整部剧建立来源映射，项目记忆可能引用另一个分集的会话。
  for (const [index, payload] of session.chat.entries()) {
    const projectId = projectMap.get(session.records[index].id); if (!payload || !projectId) continue;
    const localConversations = new Set(payload.conversations.map((conversation) => conversation.id));
    for (const conversation of payload.conversations) {
      if (conversations.has(conversation.id)) throw new Error('项目包中的会话 ID 重复');
      conversations.set(conversation.id, await stable('conversation', conversation, projectId));
    }
    for (const message of payload.messages) {
      if (!localConversations.has(message.conversationId)) continue;
      if (messages.has(message.id)) throw new Error('项目包中的消息 ID 重复');
      messages.set(message.id, await stable('message', message, projectId));
      messageConversations.set(message.id, message.conversationId);
    }
  }
  for (const [index, payload] of session.chat.entries()) {
    if (!payload) continue;
    const projectId = projectMap.get(session.records[index].id); if (!projectId) continue;
    const localConversations = new Set(payload.conversations.map((conversation) => conversation.id));
    if (options.appendChat) {
      for (const conversation of payload.conversations) {
        const sourceTarget = normalizeConversationWorkbenchTarget(conversation.workbenchTarget, conversation.projectId);
        let workbenchTarget: typeof sourceTarget;
        if (sourceTarget) {
          const seriesId = projectMap.get(sourceTarget.seriesId), episodeId = projectMap.get(sourceTarget.episodeId);
          if (!seriesId || !episodeId || seriesId !== projectId
            || records.find((record) => record.id === episodeId)?.parentId !== seriesId) {
            throw new Error('工作台历史的目标分集未保留在导入项目中，无法恢复只读绑定');
          }
          workbenchTarget = { seriesId, episodeId };
        }
        rows.push({ store: 'chatConversations', value: {
          id: conversations.get(conversation.id)!, archiveOriginId: await origin('conversation', conversation), projectId, title: conversation.title, titleSource: conversation.titleSource,
          workbenchTarget,
          pinned: false, archived: conversation.archived === true, agentMode: 'plan', createdAt: conversation.createdAt,
          updatedAt: conversation.updatedAt, messageCount: payload.messages.filter((message) => message.conversationId === conversation.id).length } });
      }
      for (const message of payload.messages) {
        if (!localConversations.has(message.conversationId)) continue;
        rows.push({ store: 'chatMessages', value: { id: messages.get(message.id)!, archiveOriginId: await origin('message', message), projectId, conversationId: conversations.get(message.conversationId)!,
          sequence: message.sequence, role: message.role, content: message.content, status: 'done', createdAt: message.createdAt, updatedAt: message.updatedAt } });
      }
    }
    if (options.appendMemories) for (const memory of payload.memories) {
      const sourceConversationId = memory.source?.conversationId ?? '', sourceMessageId = memory.source?.messageId ?? '';
      const conversationId = options.appendChat ? conversations.get(sourceConversationId) : undefined;
      rows.push({ store: 'projectMemories', value: {
        id: await stable('memory', memory, projectId), archiveOriginId: await origin('memory', memory), projectId, kind: memory.kind, content: memory.content,
        enabled: memory.enabled === true, createdAt: memory.createdAt, updatedAt: memory.updatedAt, source: {
          conversationId: conversationId ?? '',
          messageId: conversationId && messageConversations.get(sourceMessageId) === sourceConversationId ? messages.get(sourceMessageId) : undefined,
          unavailable: memory.source?.unavailable === true || !conversationId } } });
    }
  }
  return rows;
}

/** 恢复点的媒体也复制到独立路径，之后编辑原文件不会改掉恢复点字节。 */
async function freezeRecovery(capture: ExchangeCapture, records: ProjectSaveData[], directory: string, options: Pick<ProjectImportOptions, 'signal' | 'onTransfer'> = {},
  preview?: ProjectImportPreview) {
  const previous = preview && recoveryCopyIds.get(preview);
  const operationId = previous ?? crypto.randomUUID(), paths = new Map<string, string>();
  const publication = `${PROJECT_ARCHIVE_ASSETS_DIRECTORY}/${operationId}`;
  if (preview) recoveryCopyIds.set(preview, operationId);
  const mediaById = indexArchiveItemsBy(capture.snapshot.media, (item) => item.id);
  const assets = capture.snapshot.entities.filter((item) => item.kind === 'file').map((entity) => {
    const descriptor = mediaById.get(entity.data.mediaId as string)!;
    const path = capture.files.get(entity.id)!;
    const destinationPath = `${entity.id}/${safeExchangePath(String(entity.data.name ?? path.split('/').pop()))}`;
    paths.set(entity.id, `${publication}/${destinationPath}`);
    return { path, destinationPath, bytes: descriptor.bytes, sha256: descriptor.sha256 };
  });
  const frozen = assets.map((asset) => ({ path: `${publication}/${asset.destinationPath}`, bytes: asset.bytes, sha256: asset.sha256 }));
  options.signal?.throwIfAborted();
  if (previous && await exists(files.joinPath(directory, publication))) {
    await verifyPreparedProjectImportMedia(directory, frozen);
  } else {
    options.onTransfer?.(operationId);
    await invoke('publish_project_import_assets', { stagingDir: directory, projectDir: directory, operationId, assets });
  }
  options.signal?.throwIfAborted();
  const identities = capture.identities.map((identity) => identity.kind === 'file' && paths.has(identity.id) ? { ...identity, localId: paths.get(identity.id)! } : { ...identity });
  return { records: materializeExchangeSnapshot(capture.snapshot, identities, records, records[0].dataFolder ?? records[0].id, paths), identities,
    assets: frozen };
}

function importResult(records: ProjectSaveData[], counts: ImportCounts): ProjectImportResult {
  const record = records[0];
  return { projectId: record.id, projectName: record.name, createdAt: record.createdAt, updatedAt: record.updatedAt,
    dataFolder: record.dataFolder ?? record.id, settings: record.settings, series: record.series,
    episodes: records.slice(1).map((item) => toProjectSummaryRecord(item)!), warnings: [], missingAssetCount: 0, ...counts };
}

export function applyProjectImport(session: PreparedProjectImport, preview: ProjectImportPreview | null,
  choices: Readonly<Record<string, ProjectMergeSide>>, options: ProjectImportOptions, assertCurrent?: () => void): Promise<ProjectImportResult> {
  requireSession(session);
  if (session.manifest.formatVersion === 4) return Promise.reject(new Error('新结构项目包不能通过旧项目更新入口应用'));
  const intent = JSON.stringify([Object.keys(choices).sort().map((key) => [key, choices[key]]),
    options.appendChat, options.appendMemories, options.independent]);
  const previous = importAttempts.get(session);
  const frozen = frozenUpdates.get(session);
  const accepted = previous ?? frozen;
  if (accepted && (accepted.preview !== preview || accepted.intent !== intent)) return Promise.reject(new Error('该预览已有提交尝试，请先核对原操作并重新预览'));
  if (previous) return previous.result;
  const controller = new AbortController(); sessionControllers.set(session, controller);
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  const run = async () => {
    try {
      let imported: ProjectImportResult;
      if (frozen) {
        const restored = await resumeProjectImportOperation(frozen.operationId, { signal, assertCurrent, onTransfer: options.onTransfer });
        imported = importResult(restored.records, frozen.counts);
      } else {
        imported = await applyPreparedProjectImport(session, preview, structuredClone(choices), { ...options, signal }, assertCurrent,
          preview ? (operationId, counts) => frozenUpdates.set(session, { intent, preview, operationId, counts }) : undefined);
      }
      successfulImportSessions.add(session);
      return imported;
    } catch (error) {
      if (preview) importAttempts.delete(session);
      throw error;
    }
  };
  const result = preview ? withPreparedProjectImportRead(session, run) : run();
  importAttempts.set(session, { intent, preview, result });
  return result;
}

async function applyPreparedProjectImport(session: PreparedProjectImport, preview: ProjectImportPreview | null,
  choices: Readonly<Record<string, ProjectMergeSide>>, options: ProjectImportOptions, assertCurrent?: () => void,
  onFrozen?: (operationId: string, counts: ImportCounts) => void): Promise<ProjectImportResult> {
  requireSession(session);
  await assertLegacyProjectWritesAllowed(await openDB());
  if (!preview && !session.bundle) return restoreProjectArchive(session.archivePath, undefined, options, session);
  if (preview && preview.sessionId !== session.id) throw new Error('预览会话已变化');
  if (preview?.plan.alreadyApplied) throw new Error('该版本已经处理，未重复写入项目');
  const snapshot = preview ? resolveProjectMerge(preview.plan, choices) : session.bundle!.revisions.find((item) => item.revisionId === session.bundle!.headRevisionId)!.snapshot;
  const ownerId = preview?.targetId ?? crypto.randomUUID(), operationId = crypto.randomUUID();
  options.signal?.throwIfAborted(); options.onTransfer?.(operationId);
  const folder = preview?.expectedRecords[0].dataFolder ?? files.buildProjectFolderName(String(snapshot.entities.find((item) => item.kind === 'project' && item.id === snapshot.rootProjectId)?.data.name ?? '导入项目'), ownerId);
  files.registerProjectFolder(ownerId, folder);
  const targetDir = await files.ensureProjectDataDir(ownerId); if (!targetDir) throw new Error('无法准备目标素材目录');
  if (preview) await assertLegacyProjectArchiveRoots(preview.expectedRecords, targetDir);
  const paths = new Map<string, string>(), incomingAssets: Array<ArchiveAssetDigest & { destinationPath: string }> = [];
  const fileEntities = snapshot.entities.filter((item) => item.kind === 'file');
  const localFiles = indexArchiveItemsBy(preview?.local.snapshot.entities.filter((item) => item.kind === 'file') ?? [], (item) => item.id);
  const bundleFiles = indexArchiveItemsBy(session.bundle?.files ?? [], (file) => file.mediaId);
  const assetsByPath = indexArchiveItemsBy(session.assets, (asset) => asset.path);
  for (const entity of fileEntities) {
    const localEntity = localFiles.get(entity.id);
    if (localEntity && exchangeEqual(localEntity.data, entity.data)) { paths.set(entity.id, preview!.local.files.get(entity.id)!); continue; }
    const archivePath = bundleFiles.get(entity.data.mediaId as string)?.archivePath.slice(7) ?? preview?.incoming.files.get(entity.id);
    const digest = archivePath && assetsByPath.get(archivePath);
    if (!archivePath || !digest) throw new Error('对方素材不完整，不能应用更新');
    const destinationPath = `${entity.id}/${safeExchangePath(typeof entity.data.name === 'string' ? entity.data.name : archivePath.split('/').pop()!)}`;
    incomingAssets.push({ ...digest, destinationPath }); paths.set(entity.id, `${PROJECT_ARCHIVE_ASSETS_DIRECTORY}/${operationId}/${destinationPath}`);
  }
  if (preview && !configValuesEqual(preview.expectedRecords, await readProjectImportScope(ownerId))) throw new Error('项目在预览后发生变化，请重新对比');
  if (!preview) await beginProjectImportOperation(operationId, ownerId, session.stagingProjectId, session.stagingFolder);
  options.signal?.throwIfAborted();
  // 文件映射使用接收端的实际相对路径，同时保留被替换位置的本机墓碑。
  const identities = remapImportIdentities(
    structuredClone(preview?.local.identities ?? [{ kind: 'project' as const, scopeId: snapshot.rootProjectId, id: snapshot.rootProjectId, localId: ownerId }]),
    [...paths].map(([id, path]) => ({ kind: 'file' as const, scopeId: snapshot.rootProjectId, id, localId: path })),
  );
  const records = restoreImportedGraphRevisions(materializeExchangeSnapshot(snapshot, identities,
    preview?.expectedRecords ?? [], folder, paths), preview?.expectedRecords ?? []);
  const graph = preview?.expectedState ? await loadProjectExchangeGraph(preview.expectedState.lineageId) : { revisions: [], ancestors: [] };
  const revisions = new Map([...graph.revisions, ...(session.bundle?.revisions ?? [])].map((item) => [item.revisionId, item]));
  if (preview?.localHead) revisions.set(preview.localHead.revisionId, preview.localHead);
  let state: ProjectExchangeState | null = null;
  if (session.bundle) {
    const parents = [...new Set([preview?.localHead?.revisionId, session.bundle.headRevisionId].filter((id): id is string => !!id))];
    const head = preview ? await createProjectExchangeRevision(snapshot, parents) : revisions.get(session.bundle.headRevisionId)!;
    revisions.set(head.revisionId, head);
    state = { ownerId, lineageId: snapshot.lineageId, rootProjectId: snapshot.rootProjectId, headRevisionId: head.revisionId,
      stateVersion: (preview?.expectedState?.stateVersion ?? 0) + 1, identities };
    if (!preview && options.independent) {
      const fork = { ...snapshot, lineageId: crypto.randomUUID() }, revision = await createProjectExchangeRevision(fork);
      revisions.clear(); revisions.set(revision.revisionId, revision); state = { ...state, lineageId: fork.lineageId, headRevisionId: revision.revisionId };
    }
  } else if (preview?.expectedState) {
    const head = await createProjectExchangeRevision(snapshot, [preview.expectedState.headRevisionId]); revisions.set(head.revisionId, head);
    state = { ...preview.expectedState, headRevisionId: head.revisionId, stateVersion: preview.expectedState.stateVersion + 1, identities };
  } else {
    // 旧包手工更新也必须保存正式文件清单；无父修订不冒充远端共同来源。
    const head = await createProjectExchangeRevision(snapshot); revisions.set(head.revisionId, head);
    state = { ownerId, lineageId: snapshot.lineageId, rootProjectId: snapshot.rootProjectId,
      headRevisionId: head.revisionId, stateVersion: 1, identities };
  }
  const headers = new Map([...graph.ancestors, ...(session.bundle?.ancestors ?? [])].filter((item) => !revisions.has(item.revisionId) && item.lineageId === state?.lineageId).map((item) => [item.revisionId, item]));
  const history = await historyRows(session, records, options, identities);
  const recovery = preview ? await freezeRecovery(preview.local, preview.expectedRecords, targetDir, options, preview) : null;
  const commit: ProjectImportCommit = { operationId, expectedRecords: preview?.expectedRecords ?? [], records,
    expectedState: preview?.expectedState ?? null, state, revisions: [...revisions.values()], ancestors: [...headers.values()], history, label: '导入更新前',
    assertCurrent: () => { options.signal?.throwIfAborted(); assertCurrent?.(); }, signal: options.signal,
    recoveryRecords: recovery?.records, recoveryIdentities: recovery?.identities, recoveryAssets: recovery?.assets };
  const mediaById = indexArchiveItemsBy(snapshot.media, (item) => item.id);
  const required = fileEntities.map((entity) => {
    const media = mediaById.get(entity.data.mediaId as string)!;
    return { path: safeExchangePath(paths.get(entity.id)!), bytes: media.bytes, sha256: media.sha256 };
  });
  const counts = { assetCount: paths.size, conversationCount: history.filter((row) => row.store === 'chatConversations').length,
    memoryCount: history.filter((row) => row.store === 'projectMemories').length };
  commit.assertCurrent?.();
  await savePreparedProjectImportOperation(operationId, { commit, media: { mode: 'publish', targetFolder: folder,
    assets: incomingAssets, required: [...required, ...(recovery?.assets ?? [])], verified: true } },
    preview ? { stagingProjectId: session.stagingProjectId, stagingFolder: session.stagingFolder } : undefined);
  onFrozen?.(operationId, counts);
  options.signal?.throwIfAborted();
  await advanceProjectImportOperation(operationId, 'media_publishing');
  options.onTransfer?.(operationId);
  await invoke('publish_project_import_assets', { stagingDir: session.directory, projectDir: targetDir, operationId, assets: incomingAssets });
  await advanceProjectImportOperation(operationId, 'media_ready');
  options.signal?.throwIfAborted();
  await verifyPreparedProjectImportMedia(targetDir, [...required, ...(recovery?.assets ?? [])]);
  let committed = false;
  try {
    await commitProjectImport(commit);
    committed = true;
    files.registerProjectFolders(records); files.notifyProjectDiskChanged();
    await advanceProjectImportOperation(operationId, 'projected');
    await advanceProjectImportOperation(operationId, 'finalized');
  } catch (error) {
    return throwProjectImportCommitFailure(error, operationId, ownerId, committed, () => readProjectImportOperation(operationId));
  }
  return importResult(records, counts);
}

/** 恢复也是一次新的本机修订；不倒退写入代际，也不撤销已经处理的远端父链。 */
export async function restoreProjectImportRecovery(ownerId: string, recoveryId: string, assertCurrent?: () => void): Promise<void> {
  await assertLegacyProjectWritesAllowed(await openDB());
  const recovery = await getProjectImportRecovery(ownerId, recoveryId);
  if (!recovery) throw new Error('恢复点不存在');
  const expectedRecords = await readProjectImportScope(ownerId), expectedState = await loadProjectExchangeState(ownerId);
  files.registerProjectFolders(expectedRecords);
  // 恢复业务内容不回退本机目录定位；项目改名/迁移目录后，旧恢复点仍使用当前素材根。
  const restoredRecords = restoreImportedGraphRevisions(recovery.records.map((record) => ({
    ...record, dataFolder: expectedRecords[0].dataFolder ?? ownerId,
  })), expectedRecords);
  const directory = await files.ensureProjectDataDir(ownerId); if (!directory) throw new Error('无法读取项目素材');
  await assertLegacyProjectArchiveRoots(expectedRecords, directory);
  if (!recovery.assets && (recovery.identities ?? recovery.state?.identities ?? []).some((item) => item.kind === 'file')) {
    throw new Error('旧恢复点缺少素材校验信息，请使用原始项目包恢复');
  }
  const graph = expectedState ? await loadProjectExchangeGraph(expectedState.lineageId) : { revisions: [], ancestors: [] };
  const localSnapshot = graph.revisions.find((item) => item.revisionId === expectedState?.headRevisionId)?.snapshot;
  if (expectedState && !localSnapshot) throw new Error('本机协作版本缺少完整快照，请使用原始项目包恢复');
  const frozenAssets = await invoke<ArchiveAssetDigest[]>('inspect_project_archive_assets', { assetsDir: directory,
    selectedPaths: (recovery.assets ?? []).map((asset) => safeExchangePath(asset.path)) });
  const actual = new Map(frozenAssets.map((asset) => [asset.path, asset]));
  if (recovery.assets?.some((asset) => !configValuesEqual(asset, actual.get(asset.path)))) throw new Error('恢复点素材缺失或已被修改，未恢复项目');
  const assets = await invoke<ArchiveAssetDigest[]>('inspect_project_archive_assets', { assetsDir: directory,
    includeImportPaths: selectArchiveImportPaths(expectedRecords, expectedState, localSnapshot, directory) });
  const current = await captureProjectSnapshot(expectedRecords, assets, expectedState, localSnapshot, directory);
  const beforeRestore = await freezeRecovery(current, expectedRecords, directory);
  const mappings = recovery.identities ?? recovery.state?.identities ?? [];
  // 只恢复实际冻结的文件；身份映射还包含删除墓碑，不能据此复活原路径。
  const restoredAssets = (recovery.assets ?? []).map((asset) => actual.get(asset.path)!);
  const rootProjectId = expectedState?.rootProjectId ?? recovery.state?.rootProjectId
    ?? mappings.find((identity) => identity.kind === 'project' && identity.localId === ownerId)?.id ?? ownerId;
  const updates = [...mappings];
  for (const asset of restoredAssets) {
    if (updates.some((identity) => identity.kind === 'file' && identity.scopeId === rootProjectId && identity.localId === asset.path)) continue;
    const known = current.identities.find((identity) => identity.kind === 'file' && identity.scopeId === rootProjectId && identity.localId === asset.path);
    updates.push(known ?? { kind: 'file', scopeId: rootProjectId, id: crypto.randomUUID(), localId: asset.path });
  }
  // 首次恢复仅建立本机无父修订；占位头不进入父链，捕获只使用身份与来源范围。
  const captureState: ProjectExchangeState = expectedState ?? { ownerId, rootProjectId, lineageId: crypto.randomUUID(),
    headRevisionId: '0'.repeat(64), stateVersion: 0, identities: [] };
  const captured = await captureProjectSnapshot(restoredRecords, restoredAssets, { ...captureState,
    identities: remapImportIdentities(expectedState ? current.identities : [], updates, current.identities) }, undefined, directory);
  const head = await createProjectExchangeRevision(captured.snapshot, expectedState ? [expectedState.headRevisionId] : []);
  const revisions = [...graph.revisions, head], ancestors = graph.ancestors;
  const state: ProjectExchangeState = { ownerId, rootProjectId: captured.snapshot.rootProjectId, lineageId: captured.snapshot.lineageId,
    stateVersion: (expectedState?.stateVersion ?? 0) + 1, identities: captured.identities, headRevisionId: head.revisionId };
  assertCurrent?.();
  const operationId = crypto.randomUUID();
  await beginProjectImportOperation(operationId, ownerId, ownerId, expectedRecords[0].dataFolder ?? ownerId);
  await advanceProjectImportOperation(operationId, 'media_publishing');
  await advanceProjectImportOperation(operationId, 'media_ready');
  const commit: ProjectImportCommit = { operationId, expectedRecords, records: restoredRecords,
    expectedState, state, revisions, ancestors, history: [], label: '恢复操作前', assertCurrent,
    recoveryRecords: beforeRestore.records, recoveryIdentities: beforeRestore.identities, recoveryAssets: beforeRestore.assets };
  await savePreparedProjectImportOperation(operationId, { commit, media: { mode: 'already-ready',
    targetFolder: expectedRecords[0].dataFolder ?? ownerId, assets: [], required: [...restoredAssets, ...beforeRestore.assets], verified: true } });
  let committed = false;
  try {
    await commitProjectImport(commit);
    committed = true;
    files.notifyProjectDiskChanged();
    await advanceProjectImportOperation(operationId, 'projected');
    await advanceProjectImportOperation(operationId, 'finalized');
  } catch (error) {
    return throwProjectImportCommitFailure(error, operationId, ownerId, committed, () => readProjectImportOperation(operationId));
  }
}
