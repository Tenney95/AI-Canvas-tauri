/**
 * projectStore/folderProjectRepository — 自包含文件夹项目（`.aicanvas/project.db`）的完整领域仓储适配器。
 *
 * 性能与一致性设计：
 * - 画布保存走 `captureCanvasGraphPatch` 行级增量提交（600 节点改 1 节点只传 ~2 KB）；
 * - 封面读写直连 Rust `project_store_write_cover` / `project_store_read_cover`（本机缓存优先，零外盘 IO）；
 * - 启动目录优先读取本机私有注册表 + 本机轻量成员摘要缓存，绝不因离线盘卡死启动页；
 * - 打开项目时经 `open-registered` 激活单活动常驻连接，离开回启动页时显式 `projectStoreClose` 释放句柄与 WAL。
 */
import type {
  CanvasDocument,
  CanvasPreview,
  EpisodeContent,
  EpisodeRecord,
  EpisodeSettingsPolicy,
  ProjectContent,
  ProjectRecord,
  StandaloneCreativeContent,
} from '../../types/project';
import type { ProjectSettings } from '../../types';
import type { CreationProfileSelection } from '../../types/creationProfile';
import type { AgentTeamProfile } from '../../types/agentTeam';
import type { ProjectModelTransferExchange } from '../../types/projectModelTransfer';
import {
  decodeCoverDataUrl,
  encodeCoverBytesToDataUrl,
  projectStoreClose,
  projectStoreCommit,
  projectStoreCreate,
  projectStoreRead,
  projectStoreReadCover,
  projectStoreRegisterOpen,
  projectStoreUnregister,
  projectStoreWriteCover,
} from './client';
import { reconcileOpeningTransferGuard, serializeProjectTransfers } from './transferGuard';
import { assertFolderImageProjection, retryFolderImageMove } from './namedImageMove';
import type { NativeImageMovePermit } from '../indexedDb/nativeProject/projectRepository';
import { captureCanvasGraphPatch } from './canvasDiff';
import {
  beginFolderActivation,
  ensureFolderRegistryLoaded,
  forgetFolderRegistryEntry,
  getActiveFolderProjectId,
  getConnectedFolderProjectId,
  getRegisteredFolderEntries,
  getRegisteredFolderEntry,
  isFolderStoreEnabled,
  isRegisteredFolderProject,
  refreshFolderRegistryCache,
  registerFolderProjectMembers,
  rememberFolderRegistryEntry,
  setActiveFolderProjectId,
} from './registryCache';
import type {
  CandidateInput,
  CreateProjectStoreInput,
  OpenedProjectResult,
  ProjectMetaSnapshot,
  ProjectWriteOp,
  RegistryEntry,
  RegisterOpenMode,
} from './types';
import { withProjectTextModel } from '../projectModelSettings';
import { hasControlCharacters } from '../../utils/controlCharacters';
import { nativeChatImagePaths } from '../../utils/chatImageReference';
import { readNativeProjectExchange } from '../indexedDb/projectModelTransferRepository';

export interface FolderCanvasMeta {
  id: string;
  projectId: string;
  episodeId: string | null;
  storageRootRef: string;
  epoch: number;
  revision: number;
  revisionScope: 'project' | 'global';
}

export interface FolderProjectOverview {
  meta: ProjectMetaSnapshot;
  project: ProjectRecord | null;
  episodes: EpisodeRecord[];
  canvases: FolderCanvasMeta[];
}

export interface FolderProjectFullCapture {
  meta: ProjectMetaSnapshot;
  project: ProjectRecord | null;
  content: ProjectContent | null;
  episodes: EpisodeRecord[];
  episodeContents: EpisodeContent[];
  canvases: CanvasDocument[];
}

export interface FolderProjectIdentities {
  project: ProjectRecord;
  episodeIds: string[];
  canvasIds: string[];
  episodes: EpisodeRecord[];
}

export interface FolderProjectSelection {
  project: ProjectRecord;
  episodes: EpisodeRecord[];
  episode: EpisodeRecord | null;
  canvas: CanvasDocument | null;
  changeRevision: number;
  context: {
    projectId: string;
    projectEpoch: number;
    episodeId: string | null;
    canvasId: string | null;
    canvasEpoch: number | null;
    canvasRevision: number | null;
  };
}

export interface FolderProjectAggregate {
  project: ProjectRecord;
  content: ProjectContent;
  canvas: CanvasDocument | null;
  episodes: EpisodeRecord[];
  episodeContents: EpisodeContent[];
  canvases: CanvasDocument[];
}

const OVERVIEW_CACHE_KEY = 'ai-canvas:folder-project-overviews-v1';
const REMOVED_FOLDER_PREFIX = 'ai-canvas:removed-folder-v1:';

/** 只屏蔽旧库中的同 ID 副本。重新打开的目录仍由原生登记表决定是否显示。 */
export function isRemovedFolderProject(projectId: string): boolean {
  try { return localStorage.getItem(REMOVED_FOLDER_PREFIX + projectId) === '1'; }
  catch { return false; }
}

interface CachedOverviewSummary {
  project: ProjectRecord;
  episodes: EpisodeRecord[];
  canvasIds: string[];
  /** 恢复旧备份后，登记信息可能仍指向恢复前的版本。只记下已和正文核对过的差异。 */
  staleRegistry?: Pick<RegistryEntry, 'name' | 'kind' | 'updatedAt'>;
}

/** 本机轻量目录成员缓存（仅存 ID/名称/时间，不存节点正文），确保离线盘启动 0 外部 IO。 */
function loadLocalOverviewCache(): Record<string, CachedOverviewSummary> {
  if (typeof localStorage === 'undefined') return {};
  try {
    const raw = localStorage.getItem(OVERVIEW_CACHE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed as Record<string, CachedOverviewSummary> : {};
  } catch {
    return {};
  }
}

function saveLocalOverviewSummary(projectId: string, summary: CachedOverviewSummary): void {
  if (typeof localStorage === 'undefined') return;
  try {
    const all = loadLocalOverviewCache();
    all[projectId] = summary;
    localStorage.setItem(OVERVIEW_CACHE_KEY, JSON.stringify(all));
  } catch {
    // 缓存不可写不影响权威项目库。
  }
}

export function deleteLocalOverviewSummary(projectId: string): void {
  if (typeof localStorage === 'undefined') return;
  try {
    const all = loadLocalOverviewCache();
    if (projectId in all) {
      delete all[projectId];
      localStorage.setItem(OVERVIEW_CACHE_KEY, JSON.stringify(all));
    }
  } catch {
    // ignore
  }
}

/** 记住当前活动画布上次成功提交的文档快照，用于下次保存计算行级增量。 */
const lastPersistedCanvasByKey = new Map<string, CanvasDocument>();

export function rememberPersistedFolderCanvas(projectId: string, canvas: CanvasDocument | null): void {
  if (!canvas) return;
  // 读取、媒体回填和剧集转换均可能把同一份文档交给外部继续编辑。
  lastPersistedCanvasByKey.set(`${projectId}:${canvas.id}`, structuredClone(canvas));
}

/** 自动保存只取返回值的版本。外部实际读取图数据时再提供独立、可修改的副本。 */
function savedCanvasResult(snapshot: CanvasDocument): CanvasDocument {
  let nodes: unknown[] | undefined, edges: unknown[] | undefined, groups: unknown[] | undefined;
  return {
    ...snapshot,
    get nodes() { return nodes ??= structuredClone(snapshot.nodes); },
    set nodes(value) { nodes = value; },
    get edges() { return edges ??= structuredClone(snapshot.edges); },
    set edges(value) { edges = value; },
    get groups() { return groups ??= structuredClone(snapshot.groups); },
    set groups(value) { groups = value; },
  };
}

export function clearPersistedFolderCanvasCache(projectId?: string): void {
  if (!projectId) {
    lastPersistedCanvasByKey.clear();
    return;
  }
  const prefix = `${projectId}:`;
  for (const key of lastPersistedCanvasByKey.keys()) {
    if (key.startsWith(prefix)) lastPersistedCanvasByKey.delete(key);
  }
}

function cacheOverviewMembers(overview: FolderProjectOverview): void {
  if (!overview.project) return;
  const project = overview.project;
  const entry = getRegisteredFolderEntry(project.id);
  const canvasIds = overview.canvases.map((c) => c.id);
  const episodeIds = overview.episodes.map((e) => e.id);
  registerFolderProjectMembers(project.id, [...episodeIds, ...canvasIds]);
  saveLocalOverviewSummary(project.id, {
    project,
    episodes: overview.episodes,
    canvasIds,
    ...(entry && (entry.updatedAt > project.updatedAt || entry.name !== project.name || entry.kind !== project.kind)
      ? { staleRegistry: { name: entry.name, kind: entry.kind, updatedAt: entry.updatedAt } } : {}),
  });
}

export function projectRootToWriteOp(project: ProjectRecord): ProjectWriteOp {
  return {
    op: 'putProjectRoot',
    name: project.name,
    kind: project.kind,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
    epoch: project.epoch,
    dataFolder: project.dataFolder,
    storageRootRef: project.storageRootRef,
    storageBindingsJson: JSON.stringify(project.storageBindings),
    defaultSettingsJson: project.defaultSettings ? JSON.stringify(project.defaultSettings) : null,
    lastOpenedCanvasId: project.lastOpenedCanvasId ?? null,
  };
}

function projectContentToWriteOp(content: ProjectContent): ProjectWriteOp {
  return {
    op: 'putProjectContent',
    originalWorkJson: content.originalWork ? JSON.stringify(content.originalWork) : null,
    script: content.script ?? null,
    storyGraphJson: content.storyGraph ? JSON.stringify(content.storyGraph) : null,
    dramaAssetsJson: content.dramaAssets ? JSON.stringify(content.dramaAssets) : null,
    standaloneCreativeJson: content.standaloneCreative ? JSON.stringify(content.standaloneCreative) : null,
    revSource: content.revisions.source,
    revScript: content.revisions.script,
    revStoryGraph: content.revisions.storyGraph,
    revAssets: content.revisions.assets,
  };
}

function episodeToWriteOp(episode: EpisodeRecord): ProjectWriteOp {
  return {
    op: 'putEpisode',
    id: episode.id,
    canvasId: episode.canvasId,
    name: episode.name,
    orderRank: episode.orderRank,
    displayNo: episode.displayNo ?? null,
    createdAt: episode.createdAt,
    updatedAt: episode.updatedAt,
    epoch: episode.epoch,
    revision: episode.revision,
    settingsPolicyJson: JSON.stringify(episode.settingsPolicy),
    creationProfileJson: episode.creationProfile ? JSON.stringify(episode.creationProfile) : null,
    teamProfileOverrideJson: episode.teamProfileOverride ? JSON.stringify(episode.teamProfileOverride) : null,
  };
}

function episodeContentToWriteOp(content: EpisodeContent): ProjectWriteOp {
  return {
    op: 'putEpisodeContent',
    episodeId: content.episodeId,
    outline: content.outline ?? null,
    script: content.script ?? null,
    scriptFileJson: content.scriptFile ? JSON.stringify(content.scriptFile) : null,
    creativeJson: content.creative ? JSON.stringify(content.creative) : null,
    assetRosterJson: content.assetRoster ? JSON.stringify(content.assetRoster) : null,
    revision: content.revision,
    storageRootRef: content.storageRootRef,
  };
}

function canvasMetaToWriteOp(canvas: CanvasDocument): ProjectWriteOp {
  return {
    op: 'putCanvasMeta',
    id: canvas.id,
    episodeId: canvas.episodeId,
    storageRootRef: canvas.storageRootRef,
    epoch: canvas.epoch,
    revision: canvas.revision,
    revisionScope: canvas.revisionScope,
    nodeOrderJson: JSON.stringify((canvas.nodes as Array<{ id: string }>).map((n) => n.id)),
    edgeOrderJson: JSON.stringify((canvas.edges as Array<{ id: string }>).map((e) => e.id)),
    groupOrderJson: JSON.stringify((canvas.groups as Array<{ id: string }>).map((g) => g.id)),
  };
}

function nextRevision(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value >= Number.MAX_SAFE_INTEGER) {
    throw new Error('新项目仓储不可用：revision-overflow');
  }
  return value + 1;
}

function sanitizeName(name: string): string {
  const clean = name.trim();
  if (!clean || clean.length > 256 || hasControlCharacters(name)) {
    throw new Error('新项目仓储不可用：invalid-name');
  }
  return clean;
}

// ============================================
// 生命周期：新建 / 打开 / 关闭 / 移除
// ============================================

export async function createFolderProject(
  input: CreateProjectStoreInput,
): Promise<{ opened: OpenedProjectResult; overview: FolderProjectOverview }> {
  const opened = await projectStoreCreate(input);
  rememberFolderRegistryEntry(opened.entry, false);
  setActiveFolderProjectId(opened.entry.projectId);
  const overview = await projectStoreRead<FolderProjectOverview>(
    opened.entry.projectId,
    { op: 'projectOverview' },
    { binary: false },
  );
  cacheOverviewMembers(overview);
  return { opened, overview };
}

export async function openExternalFolderProject(input: {
  candidate: CandidateInput;
  mode: Exclude<RegisterOpenMode, 'open-registered' | 'upgrade-legacy-native'>;
  initName?: string;
}): Promise<{ opened: OpenedProjectResult; overview: FolderProjectOverview }> {
  const opened = await projectStoreRegisterOpen({
    candidate: input.candidate,
    mode: input.mode,
    ...(input.initName ? { initName: input.initName } : {}),
  });
  rememberFolderRegistryEntry(opened.entry, Boolean(opened.manifest.cover));
  const owner = opened.entry.projectId;
  const publish = beginFolderActivation(owner);
  return serializeProjectTransfers(owner, async () => {
    const overview = await projectStoreRead<FolderProjectOverview>(owner, { op: 'projectOverview' }, { binary: false });
    await reconcileOpeningTransferGuard(owner, overview);
    cacheOverviewMembers(overview);
    if (!publish()) throw new Error('项目传输锁核验期间已切换项目');
    return { opened, overview };
  });
}

/** 激活已登记目录项目的单活动常驻会话（若已是当前活动项目则零开销复用）。 */
export async function activateRegisteredFolderProject(
  projectId: string,
  assertCurrent?: () => void,
): Promise<OpenedProjectResult> {
  await ensureFolderRegistryLoaded();
  return serializeProjectTransfers(projectId, async () => {
    // 恢复原工程时，等待传输的这段时间内可能已有新导航接管。
    assertCurrent?.();
    const opened = await projectStoreRegisterOpen({ projectId, mode: 'open-registered' });
    if (opened.entry.projectId !== projectId) throw new Error('登记项目身份已变化');
    rememberFolderRegistryEntry(opened.entry, Boolean(opened.manifest.cover));
    const publish = beginFolderActivation(projectId);
    await reconcileOpeningTransferGuard(projectId);
    if (!publish()) throw new Error('项目传输锁核验期间已切换项目');
    return opened;
  });
}

/** 切回启动页或切向非目录项目时，主动释放当前 SQLite 连接与目录独占锁（收敛 WAL 零边车）。 */
export async function closeActiveFolderProject(projectId?: string): Promise<void> {
  if (!isFolderStoreEnabled()) return;
  const active = getConnectedFolderProjectId();
  if (!active && !projectId) return;
  await projectStoreClose(projectId);
  if ((!projectId || active === projectId) && getConnectedFolderProjectId() === active) {
    clearPersistedFolderCanvasCache(active ?? undefined);
    setActiveFolderProjectId(null);
  }
}

export async function unregisterFolderProject(projectId: string, options?: { hideLegacyCopy?: boolean }): Promise<boolean> {
  if (!isFolderStoreEnabled()) return false;
  const mark = options?.hideLegacyCopy && !isRemovedFolderProject(projectId);
  const key = REMOVED_FOLDER_PREFIX + projectId;
  // 先确保本机能记住选择，原生注销失败时回滚本次标记。保留旧库正文和先前标记。
  if (mark) localStorage.setItem(key, '1');
  let removed: boolean;
  try {
    removed = await projectStoreUnregister(projectId);
  } catch (error) {
    if (mark) localStorage.removeItem(key);
    throw error;
  }
  forgetFolderRegistryEntry(projectId);
  deleteLocalOverviewSummary(projectId);
  clearPersistedFolderCanvasCache(projectId);
  return removed;
}

// ============================================
// 目录列表（启动 0 外部磁盘 IO）
// ============================================

/**
 * 列出所有已登记的 FolderV1 项目目录项：
 * 仅读本机 `$APPDATA/project-registry` 与本机轻量成员缓存，绝不触发外接盘 / NAS 同步 I/O。
 */
export async function listFolderProjectIdentities(): Promise<FolderProjectIdentities[]> {
  if (!isFolderStoreEnabled()) return [];
  await refreshFolderRegistryCache();
  const entries = getRegisteredFolderEntries();
  if (!entries.length) return [];

  const cachedOverviews = loadLocalOverviewCache();
  const results: FolderProjectIdentities[] = [];

  for (const entry of entries) {
    const cached = cachedOverviews[entry.projectId];
    if (cached && cached.project?.id === entry.projectId) {
      const stale = cached.staleRegistry;
      const useOverview = stale && stale.updatedAt === entry.updatedAt && stale.name === entry.name && stale.kind === entry.kind;
      const mergedProject: ProjectRecord = useOverview ? { ...cached.project } : {
        ...cached.project,
        name: entry.name,
        kind: entry.kind,
        updatedAt: Math.max(cached.project.updatedAt, entry.updatedAt),
      };
      const episodes = [...(cached.episodes ?? [])].sort((a, b) => a.orderRank - b.orderRank);
      const canvasIds = cached.canvasIds ?? [];
      registerFolderProjectMembers(entry.projectId, [...episodes.map((e) => e.id), ...canvasIds]);
      results.push({
        project: mergedProject,
        episodes,
        episodeIds: episodes.map((e) => e.id),
        canvasIds,
      });
      continue;
    }

    // 本机尚无缓存时（如首次登记外部目录），尽量轻量读一次 overview；若目录当前脱机则优雅降级为占位卡片，不阻塞启动页。
    try {
      const overview = await projectStoreRead<FolderProjectOverview>(
        entry.projectId,
        { op: 'projectOverview' },
        { binary: false },
      );
      if (getRegisteredFolderEntry(entry.projectId)?.rootPath !== entry.rootPath) continue;
      if (overview.project) {
        cacheOverviewMembers(overview);
        const episodes = [...overview.episodes].sort((a, b) => a.orderRank - b.orderRank);
        results.push({
          project: overview.project,
          episodes,
          episodeIds: episodes.map((e) => e.id),
          canvasIds: overview.canvases.map((c) => c.id),
        });
        continue;
      }
    } catch {
      // 外部盘离线或不可访问：回退至注册表轻量占位项（不抛出、不阻塞其他项目）。
    }

    const rootRef = `r2-${entry.projectId.slice(3)}`;
    const dataFolder = `project-${entry.projectId}`;
    const placeholderCanvasId = entry.kind === 'standalone' ? `c2-${entry.projectId.slice(3)}` : null;
    const stubProject: ProjectRecord = {
      id: entry.projectId,
      name: entry.name,
      kind: entry.kind,
      createdAt: entry.updatedAt,
      updatedAt: entry.updatedAt,
      epoch: 1,
      dataFolder,
      storageRootRef: rootRef,
      storageBindings: [{ rootRef, folderName: dataFolder, sourceRecordIds: [], source: 'project-managed' }],
      ...(placeholderCanvasId ? { lastOpenedCanvasId: placeholderCanvasId } : {}),
    };
    const canvasIds = placeholderCanvasId ? [placeholderCanvasId] : [];
    registerFolderProjectMembers(entry.projectId, canvasIds);
    results.push({
      project: stubProject,
      episodes: [],
      episodeIds: [],
      canvasIds,
    });
  }

  // 缓存缺失时上面的异步读取可能跨过一次注销，失败回退的占位项也要复核。
  return results.filter(({ project }) => isRegisteredFolderProject(project.id));
}

// ============================================
// 读取接口（对齐 nativeProjectRepository 合同）
// ============================================

export async function readFolderProjectOverview(
  projectId: string,
): Promise<FolderProjectOverview | null> {
  await ensureFolderRegistryLoaded();
  if (!isRegisteredFolderProject(projectId)) return null;
  const overview = await projectStoreRead<FolderProjectOverview>(
    projectId,
    { op: 'projectOverview' },
    { binary: false },
  );
  if (overview.project) cacheOverviewMembers(overview);
  return overview;
}

export async function readFolderProjectSelection(
  projectId: string,
  requestedCanvasId?: string,
): Promise<FolderProjectSelection | null> {
  await ensureFolderRegistryLoaded();
  if (!isRegisteredFolderProject(projectId)) return null;

  // 若目标不是当前活动项目，激活单活动会话（保证独占锁与常驻 WAL 连接就绪）。
  if (getActiveFolderProjectId() !== projectId) {
    await activateRegisteredFolderProject(projectId);
  }

  const overview = await projectStoreRead<FolderProjectOverview>(
    projectId,
    { op: 'projectOverview' },
    { binary: false },
  );
  if (!overview.project) return null;
  cacheOverviewMembers(overview);

  const project = overview.project;
  const ordered = [...overview.episodes].sort((a, b) => a.orderRank - b.orderRank);
  const canvasIds = new Set(overview.canvases.map((c) => c.id));
  const effectiveRequested = requestedCanvasId && canvasIds.has(requestedCanvasId)
    ? requestedCanvasId
    : undefined;
  const targetCanvasId = effectiveRequested
    ?? (project.lastOpenedCanvasId && canvasIds.has(project.lastOpenedCanvasId) ? project.lastOpenedCanvasId : undefined)
    ?? (project.kind === 'standalone' ? overview.canvases[0]?.id : ordered[0]?.canvasId);

  const canvas = targetCanvasId
    ? await projectStoreRead<CanvasDocument | null>(
        projectId,
        { op: 'canvasFull', canvasId: targetCanvasId },
        { binary: true },
      )
    : null;
  rememberPersistedFolderCanvas(projectId, canvas);

  const episode = canvas && project.kind === 'series'
    ? ordered.find((item) => item.canvasId === canvas.id) ?? null
    : null;

  return {
    project,
    episodes: ordered,
    episode,
    canvas,
    changeRevision: overview.meta.changeRevision,
    context: {
      projectId,
      projectEpoch: project.epoch,
      episodeId: episode?.id ?? null,
      canvasId: canvas?.id ?? null,
      canvasEpoch: canvas?.epoch ?? null,
      canvasRevision: canvas?.revision ?? null,
    },
  };
}

export async function readFolderProjectContent(
  projectId: string,
): Promise<{ project: ProjectRecord; content: ProjectContent; changeRevision: number } | null> {
  await ensureFolderRegistryLoaded();
  if (!isRegisteredFolderProject(projectId)) return null;
  const [overview, content] = await Promise.all([
    projectStoreRead<FolderProjectOverview>(projectId, { op: 'projectOverview' }, { binary: false }),
    projectStoreRead<ProjectContent | null>(projectId, { op: 'projectContent' }, { binary: false }),
  ]);
  if (!overview.project || !content) return null;
  return {
    project: overview.project,
    content,
    changeRevision: overview.meta.changeRevision,
  };
}

export async function readFolderEpisodeContent(
  projectId: string,
  episodeId: string,
): Promise<{
  project: ProjectRecord;
  episode: EpisodeRecord;
  content: EpisodeContent;
  changeRevision: number;
} | null> {
  await ensureFolderRegistryLoaded();
  if (!isRegisteredFolderProject(projectId)) return null;
  const [overview, content] = await Promise.all([
    projectStoreRead<FolderProjectOverview>(projectId, { op: 'projectOverview' }, { binary: false }),
    projectStoreRead<EpisodeContent | null>(projectId, { op: 'episodeContent', episodeId }, { binary: false }),
  ]);
  if (!overview.project || !content) return null;
  const episode = overview.episodes.find((e) => e.id === episodeId);
  if (!episode) return null;
  return {
    project: overview.project,
    episode,
    content,
    changeRevision: overview.meta.changeRevision,
  };
}

export async function readFolderProjectAggregate(
  projectId: string,
): Promise<FolderProjectAggregate | null> {
  await ensureFolderRegistryLoaded();
  if (!isRegisteredFolderProject(projectId)) return null;
  const full = await projectStoreRead<FolderProjectFullCapture>(
    projectId,
    { op: 'fullCapture' },
    { binary: true },
  );
  if (!full.project || !full.content) return null;
  const ordered = [...full.episodes].sort((a, b) => a.orderRank - b.orderRank);
  const selectedId = full.project.lastOpenedCanvasId
    ?? (full.project.kind === 'standalone' ? full.canvases[0]?.id : ordered[0]?.canvasId);
  const canvas = full.canvases.find((c) => c.id === selectedId) ?? null;
  return {
    project: full.project,
    content: full.content,
    canvas,
    episodes: ordered,
    episodeContents: full.episodeContents,
    canvases: full.canvases,
  };
}

export async function readFolderProjectCapture(projectId: string): Promise<{
  aggregate: FolderProjectAggregate;
  changeRevision: number;
  exchange: ProjectModelTransferExchange | null;
  includesHistory: false;
} | null> {
  await ensureFolderRegistryLoaded();
  if (!isRegisteredFolderProject(projectId)) return null;
  const [full, exchangeRows] = await Promise.all([
    projectStoreRead<FolderProjectFullCapture>(projectId, { op: 'fullCapture' }, { binary: true }),
    projectStoreRead<Array<{ projectId?: string; exchange?: ProjectModelTransferExchange }>>(
      projectId,
      { op: 'exchangeQuery', recordKey: projectId },
      { binary: false },
    ),
  ]);
  if (!full.project || !full.content) return null;
  const ordered = [...full.episodes].sort((a, b) => a.orderRank - b.orderRank);
  const selectedId = full.project.lastOpenedCanvasId
    ?? (full.project.kind === 'standalone' ? full.canvases[0]?.id : ordered[0]?.canvasId);
  const aggregate: FolderProjectAggregate = {
    project: full.project,
    content: full.content,
    canvas: full.canvases.find((c) => c.id === selectedId) ?? null,
    episodes: ordered,
    episodeContents: full.episodeContents,
    canvases: full.canvases,
  };
  return {
    aggregate,
    changeRevision: full.meta.changeRevision,
    exchange: exchangeRows[0]?.exchange ?? null,
    includesHistory: false,
  };
}

export async function listFolderRetiredIds(
  projectId: string,
  kind?: 'canvas' | 'episode',
): Promise<string[]> {
  await ensureFolderRegistryLoaded();
  if (!isRegisteredFolderProject(projectId)) return [];
  const rows = await projectStoreRead<Array<{ id: string; kind?: string }>>(
    projectId,
    { op: 'retiredIds' },
    { binary: false },
  );
  return rows
    .filter((row) => !kind || row.kind === kind)
    .map((row) => row.id);
}

export async function readFolderProjectChatImagePaths(
  projectId: string,
): Promise<Map<string, string> | null> {
  await ensureFolderRegistryLoaded();
  if (!isRegisteredFolderProject(projectId)) return null;
  const [overview, exchangeRows] = await Promise.all([
    projectStoreRead<FolderProjectOverview>(projectId, { op: 'projectOverview' }, { binary: false }),
    projectStoreRead<Array<{ projectId?: string; exchange?: ProjectModelTransferExchange }>>(
      projectId,
      { op: 'exchangeQuery', recordKey: projectId },
      { binary: false },
    ),
  ]);
  if (!overview.project) return null;
  const exchange = readNativeProjectExchange(exchangeRows[0]?.exchange ?? null);
  return nativeChatImagePaths(overview.project.storageRootRef, exchange);
}

export async function readFolderOutputHistoryTarget(
  ownerProjectId: string,
  canvasId: string,
): Promise<{
  project: Pick<ProjectRecord, 'id' | 'epoch' | 'storageRootRef' | 'storageBindings'>;
  canvas: Pick<CanvasDocument, 'id' | 'epoch' | 'episodeId' | 'storageRootRef'>;
} | null> {
  const overview = await readFolderProjectOverview(ownerProjectId);
  if (!overview?.project) return null;
  const canvas = overview.canvases.find((item) => item.id === canvasId);
  if (!canvas) return null;
  return {
    project: {
      id: overview.project.id,
      epoch: overview.project.epoch,
      storageRootRef: overview.project.storageRootRef,
      storageBindings: overview.project.storageBindings,
    },
    canvas: {
      id: canvas.id,
      epoch: canvas.epoch,
      episodeId: canvas.episodeId,
      storageRootRef: canvas.storageRootRef,
    },
  };
}

// ============================================
// 写入接口（行级增量画布提交 + 原子事务）
// ============================================

async function ensureActiveForWrite(projectId: string): Promise<void> {
  if (getActiveFolderProjectId() !== projectId) {
    await activateRegisteredFolderProject(projectId);
  }
}

export async function saveFolderProjectView(draft: {
  projectId: string;
  expectedProjectEpoch: number;
  canvasId: string;
  episodeId: string | null;
  expectedCanvasEpoch: number;
  expectedCanvasRevision: number;
  document: Pick<CanvasDocument, 'nodes' | 'edges' | 'groups'>;
  shared?: {
    expectedRevisions: Partial<ProjectContent['revisions']>;
    patch: Partial<Pick<ProjectContent, 'originalWork' | 'script' | 'storyGraph' | 'dramaAssets'>>;
  };
  episode?: {
    expectedEpisodeRevision: number;
    expectedContentRevision: number;
    patch: Partial<Pick<EpisodeContent, 'outline' | 'script' | 'scriptFile' | 'creative' | 'assetRoster'>>;
  };
  now?: number;
  allowReconnect?: boolean;
  imageMove?: NativeImageMovePermit;
}): Promise<{
  canvas: CanvasDocument;
  content: ProjectContent | null;
  episodeContent: EpisodeContent | null;
  changeRevision: number;
  manifestSyncPending?: boolean;
}> {
  // 首次等待前固定所有入参。基线不匹配时按完整图生成补丁，仍须通过下方版本校验和提交 CAS。
  const { document: graph, ...options } = draft;
  const input = structuredClone(options);
  const now = input.now ?? Date.now();
  const cacheKey = `${input.projectId}:${input.canvasId}`;
  const cached = lastPersistedCanvasByKey.get(cacheKey);
  const previous = cached && cached.projectId === input.projectId && cached.id === input.canvasId
    && cached.episodeId === input.episodeId && cached.epoch === input.expectedCanvasEpoch
    && cached.revision === input.expectedCanvasRevision ? cached : null;
  const { document, patch } = captureCanvasGraphPatch({
    canvasId: input.canvasId, nextEpoch: input.expectedCanvasEpoch,
    nextRevision: nextRevision(input.expectedCanvasRevision), previous, next: graph,
  });
  if (input.imageMove) {
    if (getActiveFolderProjectId() !== input.projectId) throw new Error('project-named-image-relocation-pending');
  } else {
    await ensureActiveForWrite(input.projectId);
    const retry = retryFolderImageMove(input.projectId);
    if (retry) await retry;
  }

  const overview = await projectStoreRead<FolderProjectOverview>(
    input.projectId,
    { op: 'projectOverview' },
    { binary: false },
  );
  if (!overview.project) throw new Error('新项目仓储不可用：project-not-found');
  const project = overview.project;
  if (project.epoch !== input.expectedProjectEpoch) {
    throw new Error('新项目仓储不可用：project-version-conflict');
  }
  const canvasMeta = overview.canvases.find((c) => c.id === input.canvasId);
  if (
    !canvasMeta
    || canvasMeta.episodeId !== input.episodeId
    || canvasMeta.epoch !== input.expectedCanvasEpoch
    || canvasMeta.revision !== input.expectedCanvasRevision
  ) {
    throw new Error('新项目仓储不可用：canvas-version-conflict');
  }

  const operations: ProjectWriteOp[] = [patch];

  let nextContent: ProjectContent | null = null;
  if (input.shared) {
    const currentContent = await projectStoreRead<ProjectContent | null>(
      input.projectId,
      { op: 'projectContent' },
      { binary: false },
    );
    if (!currentContent) throw new Error('新项目仓储不可用：incomplete-project');
    const fields = {
      originalWork: 'source',
      script: 'script',
      storyGraph: 'storyGraph',
      dramaAssets: 'assets',
    } as const;
    const revisions = { ...currentContent.revisions };
    for (const key of Object.keys(input.shared.patch) as Array<keyof typeof fields>) {
      const domain = fields[key];
      const expected = input.shared.expectedRevisions[domain];
      if (!Number.isSafeInteger(expected) || expected !== revisions[domain]) {
        throw new Error('新项目仓储不可用：content-version-conflict');
      }
      revisions[domain] = nextRevision(revisions[domain]);
    }
    nextContent = { ...currentContent, ...input.shared.patch, revisions };
    operations.push(projectContentToWriteOp(nextContent));
  }

  let nextEpisodeContent: EpisodeContent | null = null;
  if (input.episode && input.episodeId) {
    const ep = overview.episodes.find((e) => e.id === input.episodeId);
    const body = await projectStoreRead<EpisodeContent | null>(
      input.projectId,
      { op: 'episodeContent', episodeId: input.episodeId },
      { binary: false },
    );
    if (
      !ep
      || !body
      || ep.revision !== input.episode.expectedEpisodeRevision
      || body.revision !== input.episode.expectedContentRevision
    ) {
      throw new Error('新项目仓储不可用：episode-version-conflict');
    }
    nextEpisodeContent = { ...body, ...input.episode.patch, revision: nextRevision(body.revision) };
    operations.push(episodeContentToWriteOp(nextEpisodeContent));
  }

  const updatedProject: ProjectRecord = {
    ...project,
    updatedAt: now,
    lastOpenedCanvasId: input.canvasId,
  };
  operations.push(projectRootToWriteOp(updatedProject));

  if (input.imageMove) {
    assertFolderImageProjection(input.projectId, input.canvasId, input.imageMove, overview.meta.changeRevision);
  }
  const receipt = await projectStoreCommit(
    input.projectId,
    {
      expectedProjectEpoch: input.expectedProjectEpoch,
      ...(input.imageMove ? { imageMoveNonce: input.imageMove.nonce, expectedChangeRevision: overview.meta.changeRevision } : {}),
      expectedCanvas: {
        canvasId: input.canvasId,
        expectedEpoch: input.expectedCanvasEpoch,
        expectedRevision: input.expectedCanvasRevision,
      },
      bumpChangeRevision: true,
      updateManifest: {
        name: updatedProject.name,
        kind: updatedProject.kind,
        updatedAt: now,
      },
      operations,
    },
    { allowReconnect: input.allowReconnect === true },
  );

  if (receipt.manifestSyncPending && (receipt.projectId !== input.projectId || receipt.projectEpoch !== input.expectedProjectEpoch
    || receipt.canvasId !== input.canvasId || receipt.canvasEpoch !== input.expectedCanvasEpoch || receipt.canvasRevision !== patch.nextRevision)) {
    throw new Error('新项目仓储不可用：canvas-version-conflict');
  }
  const savedCanvas: CanvasDocument = {
    id: canvasMeta.id,
    projectId: input.projectId,
    episodeId: canvasMeta.episodeId,
    storageRootRef: canvasMeta.storageRootRef,
    nodes: document.nodes,
    edges: document.edges,
    groups: document.groups,
    epoch: canvasMeta.epoch,
    revision: patch.nextRevision,
    revisionScope: canvasMeta.revisionScope,
  };
  lastPersistedCanvasByKey.set(cacheKey, savedCanvas);
  const regEntry = getRegisteredFolderEntry(input.projectId);
  if (regEntry) {
    rememberFolderRegistryEntry({ ...regEntry, updatedAt: now });
  }
  saveLocalOverviewSummary(input.projectId, {
    project: updatedProject,
    episodes: overview.episodes,
    canvasIds: overview.canvases.map((c) => c.id),
  });

  return {
    canvas: savedCanvasResult(savedCanvas),
    ...(receipt.manifestSyncPending ? { manifestSyncPending: true } : {}),
    content: nextContent,
    episodeContent: nextEpisodeContent,
    changeRevision: receipt.changeRevision,
  };
}

export async function saveFolderProjectContent(input: {
  projectId: string;
  expectedProjectEpoch: number;
  expectedRevisions: Partial<ProjectContent['revisions']>;
  patch: Partial<Pick<ProjectContent, 'originalWork' | 'script' | 'storyGraph' | 'dramaAssets'>>;
  now?: number;
}): Promise<{ content: ProjectContent; changeRevision: number }> {
  await ensureActiveForWrite(input.projectId);
  const now = input.now ?? Date.now();
  const current = await readFolderProjectContent(input.projectId);
  if (!current) throw new Error('新项目仓储不可用：project-not-found');
  if (current.project.epoch !== input.expectedProjectEpoch) {
    throw new Error('新项目仓储不可用：project-version-conflict');
  }
  const fields = {
    originalWork: 'source',
    script: 'script',
    storyGraph: 'storyGraph',
    dramaAssets: 'assets',
  } as const;
  const revisions = { ...current.content.revisions };
  for (const key of Object.keys(input.patch) as Array<keyof typeof fields>) {
    const domain = fields[key];
    const expected = input.expectedRevisions[domain];
    if (!Number.isSafeInteger(expected) || expected !== revisions[domain]) {
      throw new Error('新项目仓储不可用：content-version-conflict');
    }
    revisions[domain] = nextRevision(revisions[domain]);
  }
  const nextContent: ProjectContent = { ...current.content, ...input.patch, revisions };
  const updatedProject: ProjectRecord = { ...current.project, updatedAt: now };

  const receipt = await projectStoreCommit(input.projectId, {
    expectedProjectEpoch: input.expectedProjectEpoch,
    bumpChangeRevision: true,
    updateManifest: { name: updatedProject.name, kind: updatedProject.kind, updatedAt: now },
    operations: [projectRootToWriteOp(updatedProject), projectContentToWriteOp(nextContent)],
  });
  return { content: nextContent, changeRevision: receipt.changeRevision };
}

export async function updateFolderProjectMetadata(input: {
  projectId: string;
  expectedProjectEpoch: number;
  name?: string;
  defaultSettings?: ProjectSettings;
  now?: number;
}): Promise<FolderProjectAggregate> {
  await ensureActiveForWrite(input.projectId);
  const now = input.now ?? Date.now();
  const aggregate = await readFolderProjectAggregate(input.projectId);
  if (!aggregate) throw new Error('新项目仓储不可用：project-not-found');
  if (aggregate.project.epoch !== input.expectedProjectEpoch) {
    throw new Error('新项目仓储不可用：project-version-conflict');
  }
  const cleanName = input.name === undefined ? aggregate.project.name : sanitizeName(input.name);
  const updatedProject: ProjectRecord = {
    ...aggregate.project,
    name: cleanName,
    ...(input.defaultSettings !== undefined ? { defaultSettings: input.defaultSettings } : {}),
    epoch: nextRevision(aggregate.project.epoch),
    updatedAt: now,
  };
  await projectStoreCommit(input.projectId, {
    expectedProjectEpoch: input.expectedProjectEpoch,
    bumpChangeRevision: true,
    updateManifest: { name: updatedProject.name, kind: updatedProject.kind, updatedAt: now },
    operations: [projectRootToWriteOp(updatedProject)],
  });
  const regEntry = getRegisteredFolderEntry(input.projectId);
  if (regEntry) {
    rememberFolderRegistryEntry({ ...regEntry, name: updatedProject.name, updatedAt: now });
  }
  saveLocalOverviewSummary(input.projectId, {
    project: updatedProject,
    episodes: aggregate.episodes,
    canvasIds: aggregate.canvases.map((c) => c.id),
  });
  return { ...aggregate, project: updatedProject };
}

export async function saveFolderProjectTextModel(input: {
  projectId: string;
  expectedProjectEpoch: number;
  expectedModelId?: string;
  modelId?: string;
  now?: number;
}): Promise<{ project: ProjectRecord; changeRevision: number }> {
  await ensureActiveForWrite(input.projectId);
  const now = input.now ?? Date.now();
  const overview = await readFolderProjectOverview(input.projectId);
  if (!overview?.project) throw new Error('新项目仓储不可用：project-not-found');
  const before = overview.project;
  if (
    before.epoch !== input.expectedProjectEpoch
    || before.defaultSettings?.defaultModels?.text !== input.expectedModelId
  ) {
    throw new Error('新项目仓储不可用：project-version-conflict');
  }
  if (input.expectedModelId === input.modelId) {
    return { project: before, changeRevision: overview.meta.changeRevision };
  }
  const updatedProject: ProjectRecord = {
    ...before,
    defaultSettings: withProjectTextModel(before.defaultSettings, input.modelId),
    updatedAt: now,
  };
  const receipt = await projectStoreCommit(input.projectId, {
    expectedProjectEpoch: input.expectedProjectEpoch,
    bumpChangeRevision: true,
    updateManifest: { name: updatedProject.name, kind: updatedProject.kind, updatedAt: now },
    operations: [projectRootToWriteOp(updatedProject)],
  });
  saveLocalOverviewSummary(input.projectId, {
    project: updatedProject,
    episodes: overview.episodes,
    canvasIds: overview.canvases.map((c) => c.id),
  });
  return { project: updatedProject, changeRevision: receipt.changeRevision };
}

export async function updateFolderEpisodeMetadata(input: {
  projectId: string;
  expectedProjectEpoch: number;
  episodeId: string;
  expectedEpisodeRevision: number;
  name?: string;
  settingsPolicy?: EpisodeSettingsPolicy;
  now?: number;
}): Promise<FolderProjectAggregate> {
  await ensureActiveForWrite(input.projectId);
  const now = input.now ?? Date.now();
  const aggregate = await readFolderProjectAggregate(input.projectId);
  if (!aggregate) throw new Error('新项目仓储不可用：project-not-found');
  if (aggregate.project.epoch !== input.expectedProjectEpoch) {
    throw new Error('新项目仓储不可用：project-version-conflict');
  }
  const episode = aggregate.episodes.find((e) => e.id === input.episodeId);
  if (!episode || episode.revision !== input.expectedEpisodeRevision) {
    throw new Error('新项目仓储不可用：episode-version-conflict');
  }
  const updatedEpisode: EpisodeRecord = {
    ...episode,
    ...(input.name !== undefined ? { name: sanitizeName(input.name) } : {}),
    ...(input.settingsPolicy !== undefined ? { settingsPolicy: input.settingsPolicy } : {}),
    revision: nextRevision(episode.revision),
    updatedAt: now,
  };
  const updatedProject: ProjectRecord = { ...aggregate.project, updatedAt: now };
  await projectStoreCommit(input.projectId, {
    expectedProjectEpoch: input.expectedProjectEpoch,
    bumpChangeRevision: true,
    updateManifest: { name: updatedProject.name, kind: updatedProject.kind, updatedAt: now },
    operations: [projectRootToWriteOp(updatedProject), episodeToWriteOp(updatedEpisode)],
  });
  const nextEpisodes = aggregate.episodes.map((e) => (e.id === updatedEpisode.id ? updatedEpisode : e));
  saveLocalOverviewSummary(input.projectId, {
    project: updatedProject,
    episodes: nextEpisodes,
    canvasIds: aggregate.canvases.map((c) => c.id),
  });
  return { ...aggregate, project: updatedProject, episodes: nextEpisodes };
}

export async function updateFolderEpisodeComposite(input: {
  projectId: string;
  expectedProjectEpoch: number;
  episodeId: string;
  expectedCanvasId: string;
  expectedEpisodeRevision: number;
  expectedContentRevision: number;
  contentPatch?: Partial<Pick<EpisodeContent, 'outline' | 'script' | 'scriptFile' | 'creative' | 'assetRoster'>>;
  creationProfile?: CreationProfileSelection | null;
  teamProfileOverride?: AgentTeamProfile | null;
  now?: number;
}): Promise<{ episode: EpisodeRecord; content: EpisodeContent }> {
  await ensureActiveForWrite(input.projectId);
  const now = input.now ?? Date.now();
  const loaded = await readFolderEpisodeContent(input.projectId, input.episodeId);
  if (!loaded) throw new Error('新项目仓储不可用：project-not-found');
  if (loaded.project.epoch !== input.expectedProjectEpoch) {
    throw new Error('新项目仓储不可用：project-version-conflict');
  }
  if (
    loaded.episode.canvasId !== input.expectedCanvasId
    || loaded.episode.revision !== input.expectedEpisodeRevision
    || loaded.content.revision !== input.expectedContentRevision
  ) {
    throw new Error('新项目仓储不可用：episode-version-conflict');
  }
  const updateMetadata = input.creationProfile !== undefined || input.teamProfileOverride !== undefined;
  const nextEpisode: EpisodeRecord = {
    ...loaded.episode,
    ...(updateMetadata ? { revision: nextRevision(loaded.episode.revision), updatedAt: now } : {}),
  };
  if (input.creationProfile === null) delete nextEpisode.creationProfile;
  else if (input.creationProfile !== undefined) nextEpisode.creationProfile = input.creationProfile;
  if (input.teamProfileOverride === null) delete nextEpisode.teamProfileOverride;
  else if (input.teamProfileOverride !== undefined) nextEpisode.teamProfileOverride = input.teamProfileOverride;

  const hasContentPatch = Object.keys(input.contentPatch ?? {}).length > 0;
  const nextContent: EpisodeContent = hasContentPatch
    ? { ...loaded.content, ...input.contentPatch, revision: nextRevision(loaded.content.revision) }
    : loaded.content;
  const updatedProject: ProjectRecord = { ...loaded.project, updatedAt: now };

  const operations: ProjectWriteOp[] = [projectRootToWriteOp(updatedProject)];
  if (updateMetadata) operations.push(episodeToWriteOp(nextEpisode));
  if (hasContentPatch) operations.push(episodeContentToWriteOp(nextContent));

  await projectStoreCommit(input.projectId, {
    expectedProjectEpoch: input.expectedProjectEpoch,
    bumpChangeRevision: true,
    updateManifest: { name: updatedProject.name, kind: updatedProject.kind, updatedAt: now },
    operations,
  });
  return { episode: nextEpisode, content: nextContent };
}

export async function saveFolderEpisodeContent(input: {
  projectId: string;
  expectedProjectEpoch: number;
  episodeId: string;
  expectedCanvasId: string;
  expectedEpisodeRevision: number;
  expectedContentRevision: number;
  patch: Partial<Pick<EpisodeContent, 'outline' | 'script' | 'scriptFile' | 'creative' | 'assetRoster'>>;
  now?: number;
}): Promise<EpisodeContent> {
  const result = await updateFolderEpisodeComposite({
    projectId: input.projectId,
    expectedProjectEpoch: input.expectedProjectEpoch,
    episodeId: input.episodeId,
    expectedCanvasId: input.expectedCanvasId,
    expectedEpisodeRevision: input.expectedEpisodeRevision,
    expectedContentRevision: input.expectedContentRevision,
    contentPatch: input.patch,
    now: input.now,
  });
  return result.content;
}

export async function convertFolderProjectToSeries(input: {
  projectId: string;
  expectedProjectEpoch: number;
  expectedCanvasId: string;
  expectedCanvasEpoch: number;
  expectedCanvasRevision: number;
  expectedStandaloneRevision: number;
  episodeId?: string;
  name: string;
  appendEpisode?: { name: string; outline?: string; episodeId?: string; canvasId?: string; displayNo?: number };
  now?: number;
}): Promise<FolderProjectAggregate> {
  await ensureActiveForWrite(input.projectId);
  const now = input.now ?? Date.now();
  const aggregate = await readFolderProjectAggregate(input.projectId);
  if (!aggregate || aggregate.project.kind !== 'standalone' || !aggregate.canvas) {
    throw new Error('新项目仓储不可用：canvas-version-conflict');
  }
  const canvas = aggregate.canvas;
  if (
    aggregate.project.epoch !== input.expectedProjectEpoch
    || canvas.id !== input.expectedCanvasId
    || canvas.epoch !== input.expectedCanvasEpoch
    || canvas.revision !== input.expectedCanvasRevision
    || (aggregate.content.standaloneCreative?.revision ?? 0) !== input.expectedStandaloneRevision
  ) {
    throw new Error('新项目仓储不可用：canvas-version-conflict');
  }

  const episodeId = input.episodeId ?? `e2-${crypto.randomUUID()}`;
  const { standaloneCreative, ...restContent } = aggregate.content;
  const standalone: StandaloneCreativeContent = standaloneCreative ?? {
    revision: 0,
    storageRootRef: aggregate.project.storageRootRef,
  };
  const { creationProfile, teamProfileOverride, ...creative } = standalone;
  const firstEpisode: EpisodeRecord = {
    id: episodeId,
    projectId: input.projectId,
    canvasId: canvas.id,
    name: sanitizeName(input.name),
    orderRank: 0,
    createdAt: now,
    updatedAt: now,
    epoch: 1,
    revision: 0,
    settingsPolicy: { mode: 'inherit', overrides: {} },
    ...(creationProfile ? { creationProfile } : {}),
    ...(teamProfileOverride ? { teamProfileOverride } : {}),
  };
  const firstBody: EpisodeContent = { ...creative, episodeId };
  const updatedCanvas: CanvasDocument = {
    ...canvas,
    episodeId,
    epoch: nextRevision(canvas.epoch),
  };
  const updatedProject: ProjectRecord = {
    ...aggregate.project,
    kind: 'series',
    epoch: nextRevision(aggregate.project.epoch),
    updatedAt: now,
  };

  const operations: ProjectWriteOp[] = [
    projectRootToWriteOp(updatedProject),
    projectContentToWriteOp(restContent),
    canvasMetaToWriteOp(updatedCanvas),
    episodeToWriteOp(firstEpisode),
    episodeContentToWriteOp(firstBody),
  ];
  const episodes = [firstEpisode];
  const episodeContents = [firstBody];
  const canvases = [updatedCanvas];

  if (input.appendEpisode) {
    const secondEpId = input.appendEpisode.episodeId ?? `e2-${crypto.randomUUID()}`;
    const secondCanvasId = input.appendEpisode.canvasId ?? `c2-${crypto.randomUUID()}`;
    const secondEpisode: EpisodeRecord = {
      id: secondEpId,
      projectId: input.projectId,
      canvasId: secondCanvasId,
      name: sanitizeName(input.appendEpisode.name),
      orderRank: 1,
      ...(input.appendEpisode.displayNo !== undefined ? { displayNo: input.appendEpisode.displayNo } : {}),
      createdAt: now,
      updatedAt: now,
      epoch: 1,
      revision: 0,
      settingsPolicy: { mode: 'inherit', overrides: {} },
    };
    const secondBody: EpisodeContent = {
      episodeId: secondEpId,
      revision: 0,
      storageRootRef: updatedProject.storageRootRef,
      ...(input.appendEpisode.outline?.trim() ? { outline: input.appendEpisode.outline.trim() } : {}),
    };
    const secondCanvas: CanvasDocument = {
      id: secondCanvasId,
      projectId: input.projectId,
      episodeId: secondEpId,
      storageRootRef: updatedProject.storageRootRef,
      nodes: [],
      edges: [],
      groups: [],
      epoch: 1,
      revision: 0,
      revisionScope: 'project',
    };
    operations.push(
      episodeToWriteOp(secondEpisode),
      episodeContentToWriteOp(secondBody),
      canvasMetaToWriteOp(secondCanvas),
    );
    episodes.push(secondEpisode);
    episodeContents.push(secondBody);
    canvases.push(secondCanvas);
  }

  await projectStoreCommit(input.projectId, {
    expectedProjectEpoch: input.expectedProjectEpoch,
    bumpChangeRevision: true,
    updateManifest: { name: updatedProject.name, kind: 'series', updatedAt: now },
    operations,
  });

  rememberPersistedFolderCanvas(input.projectId, updatedCanvas);
  const regEntry = getRegisteredFolderEntry(input.projectId);
  if (regEntry) {
    rememberFolderRegistryEntry({ ...regEntry, kind: 'series', updatedAt: now });
  }
  registerFolderProjectMembers(input.projectId, [
    ...episodes.map((e) => e.id),
    ...canvases.map((c) => c.id),
  ]);
  saveLocalOverviewSummary(input.projectId, {
    project: updatedProject,
    episodes,
    canvasIds: canvases.map((c) => c.id),
  });

  return {
    project: updatedProject,
    content: restContent,
    canvas: updatedCanvas,
    episodes,
    episodeContents,
    canvases,
  };
}

export async function createFolderEpisode(input: {
  projectId: string;
  expectedProjectEpoch: number;
  name: string;
  outline?: string;
  episodeId?: string;
  canvasId?: string;
  displayNo?: number;
  now?: number;
}): Promise<FolderProjectAggregate> {
  await ensureActiveForWrite(input.projectId);
  const now = input.now ?? Date.now();
  const aggregate = await readFolderProjectAggregate(input.projectId);
  if (!aggregate || aggregate.project.kind !== 'series') {
    throw new Error('新项目仓储不可用：not-series');
  }
  if (aggregate.project.epoch !== input.expectedProjectEpoch) {
    throw new Error('新项目仓储不可用：project-version-conflict');
  }
  const rank = aggregate.episodes.length
    ? nextRevision(aggregate.episodes.reduce((max, e) => Math.max(max, e.orderRank), 0))
    : 0;
  const episodeId = input.episodeId ?? `e2-${crypto.randomUUID()}`;
  const canvasId = input.canvasId ?? `c2-${crypto.randomUUID()}`;
  const episode: EpisodeRecord = {
    id: episodeId,
    projectId: input.projectId,
    canvasId,
    name: sanitizeName(input.name),
    orderRank: rank,
    ...(input.displayNo !== undefined ? { displayNo: input.displayNo } : {}),
    createdAt: now,
    updatedAt: now,
    epoch: 1,
    revision: 0,
    settingsPolicy: { mode: 'inherit', overrides: {} },
  };
  const body: EpisodeContent = {
    episodeId,
    revision: 0,
    storageRootRef: aggregate.project.storageRootRef,
    ...(input.outline?.trim() ? { outline: input.outline.trim() } : {}),
  };
  const canvas: CanvasDocument = {
    id: canvasId,
    projectId: input.projectId,
    episodeId,
    storageRootRef: aggregate.project.storageRootRef,
    nodes: [],
    edges: [],
    groups: [],
    epoch: 1,
    revision: 0,
    revisionScope: 'project',
  };
  const updatedProject: ProjectRecord = {
    ...aggregate.project,
    epoch: nextRevision(aggregate.project.epoch),
    updatedAt: now,
    lastOpenedCanvasId: aggregate.project.lastOpenedCanvasId ?? canvasId,
  };
  await projectStoreCommit(input.projectId, {
    expectedProjectEpoch: input.expectedProjectEpoch,
    bumpChangeRevision: true,
    updateManifest: { name: updatedProject.name, kind: 'series', updatedAt: now },
    operations: [
      projectRootToWriteOp(updatedProject),
      episodeToWriteOp(episode),
      episodeContentToWriteOp(body),
      canvasMetaToWriteOp(canvas),
    ],
  });
  const episodes = [...aggregate.episodes, episode];
  const canvases = [...aggregate.canvases, canvas];
  registerFolderProjectMembers(input.projectId, [episodeId, canvasId]);
  saveLocalOverviewSummary(input.projectId, {
    project: updatedProject,
    episodes,
    canvasIds: canvases.map((c) => c.id),
  });
  return {
    ...aggregate,
    project: updatedProject,
    episodes,
    episodeContents: [...aggregate.episodeContents, body],
    canvases,
  };
}

export async function reorderFolderEpisodes(input: {
  projectId: string;
  expectedProjectEpoch: number;
  expectedEpisodes: Array<{ id: string; revision: number }>;
  orderedEpisodeIds: string[];
  now?: number;
}): Promise<EpisodeRecord[]> {
  await ensureActiveForWrite(input.projectId);
  const now = input.now ?? Date.now();
  const overview = await readFolderProjectOverview(input.projectId);
  if (!overview?.project || overview.project.kind !== 'series') {
    throw new Error('新项目仓储不可用：episode-version-conflict');
  }
  if (overview.project.epoch !== input.expectedProjectEpoch) {
    throw new Error('新项目仓储不可用：project-version-conflict');
  }
  const expectedMap = new Map(input.expectedEpisodes.map((item) => [item.id, item.revision]));
  if (
    expectedMap.size !== overview.episodes.length
    || input.orderedEpisodeIds.length !== overview.episodes.length
    || overview.episodes.some((ep) => expectedMap.get(ep.id) !== ep.revision)
  ) {
    throw new Error('新项目仓储不可用：episode-version-conflict');
  }
  const byId = new Map(overview.episodes.map((ep) => [ep.id, ep]));
  const updatedEpisodes: EpisodeRecord[] = input.orderedEpisodeIds.map((id, rank) => {
    const existing = byId.get(id);
    if (!existing) throw new Error('新项目仓储不可用：invalid-order');
    return { ...existing, orderRank: rank, revision: nextRevision(existing.revision), updatedAt: now };
  });
  const updatedProject: ProjectRecord = {
    ...overview.project,
    epoch: nextRevision(overview.project.epoch),
    updatedAt: now,
  };
  await projectStoreCommit(input.projectId, {
    expectedProjectEpoch: input.expectedProjectEpoch,
    bumpChangeRevision: true,
    updateManifest: { name: updatedProject.name, kind: 'series', updatedAt: now },
    operations: [projectRootToWriteOp(updatedProject), ...updatedEpisodes.map(episodeToWriteOp)],
  });
  saveLocalOverviewSummary(input.projectId, {
    project: updatedProject,
    episodes: updatedEpisodes,
    canvasIds: overview.canvases.map((c) => c.id),
  });
  return updatedEpisodes;
}

export async function deleteFolderEpisode(input: {
  projectId: string;
  expectedProjectEpoch: number;
  episodeId: string;
  expectedCanvasId: string;
  expectedEpisodeRevision: number;
  expectedContentRevision: number;
  expectedCanvasEpoch: number;
  expectedCanvasRevision: number;
  now?: number;
}): Promise<FolderProjectAggregate> {
  await ensureActiveForWrite(input.projectId);
  const now = input.now ?? Date.now();
  const aggregate = await readFolderProjectAggregate(input.projectId);
  if (!aggregate || aggregate.project.kind !== 'series') {
    throw new Error('新项目仓储不可用：episode-version-conflict');
  }
  const episode = aggregate.episodes.find((e) => e.id === input.episodeId);
  const body = aggregate.episodeContents.find((c) => c.episodeId === input.episodeId);
  const canvas = aggregate.canvases.find((c) => c.id === input.expectedCanvasId);
  if (
    aggregate.project.epoch !== input.expectedProjectEpoch
    || !episode
    || !body
    || !canvas
    || episode.canvasId !== canvas.id
    || episode.revision !== input.expectedEpisodeRevision
    || body.revision !== input.expectedContentRevision
    || canvas.epoch !== input.expectedCanvasEpoch
    || canvas.revision !== input.expectedCanvasRevision
  ) {
    throw new Error('新项目仓储不可用：episode-version-conflict');
  }
  const remainingEpisodes = aggregate.episodes.filter((e) => e.id !== episode.id);
  const remainingCanvases = aggregate.canvases.filter((c) => c.id !== canvas.id);
  const remainingBodies = aggregate.episodeContents.filter((c) => c.episodeId !== episode.id);
  const { lastOpenedCanvasId, ...withoutSel } = aggregate.project;
  const nextSelection = lastOpenedCanvasId && lastOpenedCanvasId !== canvas.id
    ? lastOpenedCanvasId
    : remainingEpisodes[0]?.canvasId;
  const updatedProject: ProjectRecord = {
    ...withoutSel,
    ...(nextSelection ? { lastOpenedCanvasId: nextSelection } : {}),
    epoch: nextRevision(aggregate.project.epoch),
    updatedAt: now,
  };
  await projectStoreCommit(input.projectId, {
    expectedProjectEpoch: input.expectedProjectEpoch,
    bumpChangeRevision: true,
    updateManifest: { name: updatedProject.name, kind: 'series', updatedAt: now },
    operations: [
      projectRootToWriteOp(updatedProject),
      { op: 'deleteEpisode', id: episode.id },
      { op: 'deleteEpisodeContent', episodeId: episode.id },
      { op: 'deleteCanvas', id: canvas.id },
      {
        op: 'putRetiredId',
        id: episode.id,
        payloadJson: JSON.stringify({ id: episode.id, projectId: input.projectId, kind: 'episode', deletedAt: now }),
      },
      {
        op: 'putRetiredId',
        id: canvas.id,
        payloadJson: JSON.stringify({ id: canvas.id, projectId: input.projectId, kind: 'canvas', deletedAt: now }),
      },
    ],
  });
  lastPersistedCanvasByKey.delete(`${input.projectId}:${canvas.id}`);
  saveLocalOverviewSummary(input.projectId, {
    project: updatedProject,
    episodes: remainingEpisodes,
    canvasIds: remainingCanvases.map((c) => c.id),
  });
  return {
    ...aggregate,
    project: updatedProject,
    episodes: remainingEpisodes,
    episodeContents: remainingBodies,
    canvases: remainingCanvases,
    canvas: remainingCanvases.find((c) => c.id === nextSelection) ?? null,
  };
}

// ============================================
// 封面读写（本机缓存优先，零外部盘 I/O）
// ============================================

export async function saveFolderCanvasPreview(input: {
  projectId: string;
  canvasId: string;
  snapshot?: string;
}): Promise<void> {
  if (!isFolderStoreEnabled() || !isRegisteredFolderProject(input.projectId)) return;
  if (!input.snapshot) return;
  const decoded = decodeCoverDataUrl(input.snapshot);
  if (!decoded) return;
  // 同时刷新项目主封面（启动页高速缓存）与分集画布封面
  await projectStoreWriteCover(input.projectId, decoded.bytes);
  await projectStoreWriteCover(input.projectId, decoded.bytes, input.canvasId).catch(() => undefined);
  const reg = getRegisteredFolderEntry(input.projectId);
  if (reg) rememberFolderRegistryEntry(reg, true);
}

export async function readFolderCanvasPreviews(
  targets: readonly { projectId: string; canvasId: string }[],
): Promise<Map<string, CanvasPreview>> {
  const result = new Map<string, CanvasPreview>();
  if (!isFolderStoreEnabled() || !targets.length) return result;
  await ensureFolderRegistryLoaded();
  await Promise.all(
    targets.map(async ({ projectId, canvasId }) => {
      if (!isRegisteredFolderProject(projectId)) return;
      try {
        // 先读本机缓存主封面（零外部盘 IO）；如针对指定分集则读取画布封面。
        const bytes = await projectStoreReadCover(projectId);
        if (!bytes) return;
        const dataUrl = encodeCoverBytesToDataUrl(bytes);
        if (dataUrl) {
          result.set(canvasId, { canvasId, snapshot: dataUrl, updatedAt: Date.now() });
        }
      } catch {
        // 封面缺失或损坏不阻断项目列表加载。
      }
    }),
  );
  return result;
}
