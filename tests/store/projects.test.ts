/**
 * projects — 回归测试：项目启动、保存屏障、切换与启动页导航（原生单轨）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { sha256BytesHex } from '../../src/services/mediaDataUrl';
import { episodeTeamSourceSnapshot } from '../../src/services/seriesCreativeService';
import { registerNativeProjectFolders as registerNativeProjectFoldersInCore } from '../../src/services/fs/core';
import { ProjectImportCommittedError } from '../../src/services/projectTransfer/projectImportOutcome';
import type { PreparedProjectImport } from '../../src/services/projectTransfer/projectImportService';
import type { CanvasProject } from '../../src/types';
import type { ProjectCatalogEntry, ResolvedProjectModel } from '../../src/services/projectModelRouter';
import type { NativeProjectAggregate } from '../../src/services/indexedDb/nativeProjectRepository';
import * as nativeRepository from '../../src/services/indexedDb/nativeProjectRepository';
import { rememberOpenedSeriesEpisode, resolveOpenTargetId, resolveProjectCardTargetId } from '../../src/store/store.utils';
import { useAppStore } from '../../src/store/useAppStore';
import { createProjectSlice, subscribeManualProjectSaveSuccess, waitForPendingProjectSaves } from '../../src/store/store.projects';
import { createOrRefreshHotStore } from '../../src/store/store.hotReload';
import type { AppState } from '../../src/store/useAppStore';
import { registerProjectSwitchTests, registerStartupNavigationTests } from './projects/navigation';

const fileMocks = vi.hoisted(() => ({
  isTauriEnv: vi.fn(() => false),
  deleteProjectDataDir: vi.fn(async () => undefined),
  flushUndoTrashDirs: vi.fn(async () => undefined),
  ensureProjectDataDir: vi.fn(async () => 'project-dir'),
  registerProjectFolder: vi.fn(),
  registerProjectFolders: vi.fn(),
  registerNativeProjectFolders: vi.fn((_bindings: ReadonlyArray<{ id: string; projectId: string }>) => {}),
  syncNativeAssetSearchRoots: vi.fn(async () => undefined),
  claimNativeProjectDataDir: vi.fn(async () => 'native-project-dir'),
  getAssetUrlFromPath: vi.fn(async (path: string) => `asset://${path}`),
}));

const nativeMocks = vi.hoisted(() => ({
  projects: new Map<string, NativeProjectAggregate>(),
  listCatalog: vi.fn(),
  create: vi.fn(),
  save: vi.fn(),
  savePreview: vi.fn(),
  readView: vi.fn(),
  readEpisode: vi.fn(),
  readCapture: vi.fn(),
  updateMetadata: vi.fn(),
  updateEpisodeComposite: vi.fn(),
  deleteProject: vi.fn(),
  deleteEpisode: vi.fn(),
  listPendingTransfers: vi.fn(),
}));

function catalogFromMap(): ProjectCatalogEntry[] {
  return [...nativeMocks.projects.values()].map(({ project, episodes, canvases }): ProjectCatalogEntry => ({
    dataModel: 'native',
    project,
    episodes,
    episodeIds: episodes.map((episode) => episode.id),
    canvasIds: canvases.map((canvas) => canvas.id),
  }));
}

function defaultReadView(projectId: string, canvasId?: string) {
  const aggregate = nativeMocks.projects.get(projectId);
  if (!aggregate) return null;
  const { project, episodes, content } = aggregate;
  const canvas = canvasId ? aggregate.canvases.find((item) => item.id === canvasId) ?? null : aggregate.canvas;
  const episode = episodes.find((item) => item.id === canvas?.episodeId) ?? null;
  const episodeContent = aggregate.episodeContents.find((item) => item.episodeId === episode?.id) ?? null;
  return {
    selection: {
      project, canvas, episodes, episode, changeRevision: canvas?.revision ?? 0,
      context: {
        projectId, projectEpoch: project.epoch, episodeId: episode?.id ?? null,
        canvasId: canvas?.id ?? null, canvasEpoch: canvas?.epoch ?? null, canvasRevision: canvas?.revision ?? null,
      },
    },
    content,
    episodeContent,
  };
}

vi.mock('../../src/services/projectModelRouter', () => ({
  listProjectCatalog: async (): Promise<ProjectCatalogEntry[]> => nativeMocks.listCatalog(),
  resolveProjectModel: async (id: string): Promise<ResolvedProjectModel> => {
    const aggregate = nativeMocks.projects.get(id);
    if (aggregate) return { dataModel: 'native', target: 'project', aggregate };
    for (const item of nativeMocks.projects.values()) {
      if (item.canvases.some((c) => c.id === id) || item.episodes.some((e) => e.id === id)) {
        return { dataModel: 'native', target: 'canvas', aggregate: item };
      }
    }
    return { dataModel: 'missing' };
  },
}));
vi.mock('../../src/services/indexedDb/nativeProjectRepository', async () => ({
  ...await vi.importActual<typeof import('../../src/services/indexedDb/nativeProjectRepository')>('../../src/services/indexedDb/nativeProjectRepository'),
  createNativeProject: nativeMocks.create,
  saveNativeProjectView: nativeMocks.save,
  saveNativeCanvasPreview: nativeMocks.savePreview,
  readNativeEpisodeContent: nativeMocks.readEpisode,
  readNativeProjectCapture: nativeMocks.readCapture,
  updateNativeProjectMetadata: nativeMocks.updateMetadata,
  updateNativeEpisodeComposite: nativeMocks.updateEpisodeComposite,
  deleteNativeProject: nativeMocks.deleteProject,
  deleteNativeEpisode: nativeMocks.deleteEpisode,
  listNativeProjectPendingTransfers: nativeMocks.listPendingTransfers,
}));
vi.mock('../../src/services/nativeProjectNavigation', () => ({
  readNativeProjectView: (projectId: string, canvasId?: string) => nativeMocks.readView(projectId, canvasId),
}));
vi.mock('../../src/services/storageService', async () => ({
  ...await vi.importActual<typeof import('../../src/services/storageService')>('../../src/services/storageService'),
  serializeProjectRecord: async (record: unknown) => record,
  restoreProjectRecord: async (record: unknown) => record,
}));
const pollMocks = vi.hoisted(() => ({
  resumePendingTasks: vi.fn(async () => undefined),
  stopPollingForDeletedProjects: vi.fn(),
  getPendingTasksForProject: vi.fn(() => []),
}));
const importMocks = vi.hoisted(() => ({ prepare: vi.fn(), preview: vi.fn(), apply: vi.fn(), restore: vi.fn(), resume: vi.fn() }));
vi.mock('../../src/services/projectTransfer/projectImportService', () => ({
  prepareProjectImport: importMocks.prepare,
  previewProjectImport: importMocks.preview,
  applyProjectImport: importMocks.apply,
  restoreProjectImportRecovery: importMocks.restore,
  resumeProjectImportOperation: importMocks.resume,
  withPreparedProjectImportRead: async <T,>(_session: unknown, work: () => Promise<T>) => work(),
  nativeImportPreview: (sessionId: string, targetId: string, nativeUpdate: unknown) => ({
    sessionId,
    targetId,
    nativeUpdate,
  }),
}));
vi.mock('../../src/services/nativeProjectUpdateService', () => ({
  previewNativeProjectUpdate: importMocks.preview,
  applyNativeProjectUpdate: importMocks.apply,
  restoreNativeContentRecovery: importMocks.restore,
  resumeNativeProjectUpdate: importMocks.resume,
}));
const snapshotMocks = vi.hoisted(() => ({
  captureCurrentCanvasSnapshot: vi.fn(async () => null as string | null),
}));
const metadataMocks = vi.hoisted(() => ({
  getLastActiveProjectId: vi.fn(async () => null as string | null),
  setLastActiveProjectId: vi.fn(async () => undefined),
  deleteProjectAuxiliaryDomainData: vi.fn(async () => undefined),
}));
const recoveryMock = vi.hoisted(() => vi.fn(async () => false));
const assetSyncMocks = vi.hoisted(() => ({ applySharedAssetSyncCommit: vi.fn() }));

vi.mock('../../src/services/fileService', () => ({
  ...fileMocks,
  setBaseDataDir: vi.fn(),
  syncAuthorizedDirectories: vi.fn(async () => undefined),
}));
vi.mock('../../src/services/pollManager', () => ({
  cancelNodePolling: vi.fn(),
  clearProjectTasks: vi.fn(),
  resumePendingTasks: pollMocks.resumePendingTasks,
  stopPollingForDeletedProjects: pollMocks.stopPollingForDeletedProjects,
  getPendingTasksForProject: pollMocks.getPendingTasksForProject,
}));
vi.mock('../../src/services/projectSnapshotService', () => snapshotMocks);
vi.mock('../../src/services/webviewRecoveryService', () => ({ isWebviewRecovery: recoveryMock }));
vi.mock('../../src/services/indexedDb/sharedAssetSyncRepository', async () => ({
  ...await vi.importActual<typeof import('../../src/services/indexedDb/sharedAssetSyncRepository')>('../../src/services/indexedDb/sharedAssetSyncRepository'),
  ...assetSyncMocks,
}));
vi.mock('../../src/services/indexedDbService', async () => {
  const actual = await vi.importActual<typeof import('../../src/services/indexedDbService')>(
    '../../src/services/indexedDbService',
  );
  return { ...actual, ...metadataMocks };
});

function makeIdentity(prefix: string, seed: number): string {
  const hex = seed.toString(16).padStart(12, '0');
  return `${prefix}-${hex.slice(0, 8)}-${hex.slice(8, 12)}-4111-8111-${hex}`;
}

export function seedNativeStandalone(
  seed: number,
  name: string,
  options: { nodes?: unknown[]; updatedAt?: number; settings?: NativeProjectAggregate['project']['defaultSettings']; snapshot?: string } = {},
) {
  const projectId = makeIdentity('p2', seed);
  const canvasId = makeIdentity('c2', seed);
  const rootRef = makeIdentity('r2', seed);
  const now = options.updatedAt ?? seed;
  const project: NativeProjectAggregate['project'] = {
    id: projectId, name, kind: 'standalone', epoch: 1, createdAt: 1, updatedAt: now,
    dataFolder: `project-${seed}`, storageRootRef: rootRef, lastOpenedCanvasId: canvasId,
    ...(options.settings ? { defaultSettings: options.settings } : {}),
    storageBindings: [{ rootRef, folderName: `project-${seed}`, sourceRecordIds: [], source: 'project-managed' }],
  };
  const canvas: NonNullable<NativeProjectAggregate['canvas']> = {
    id: canvasId, projectId, episodeId: null, storageRootRef: rootRef,
    nodes: options.nodes ?? [], edges: [], groups: [],
    epoch: 1, revision: 0, revisionScope: 'project',
    ...(options.snapshot ? { preview: options.snapshot } : {}),
  };
  const aggregate: NativeProjectAggregate = {
    project, canvas, canvases: [canvas], episodes: [], episodeContents: [],
    content: { projectId, revisions: { source: 0, script: 0, storyGraph: 0, assets: 0 } },
  };
  nativeMocks.projects.set(projectId, aggregate);
  return { projectId, canvasId, rootRef, aggregate };
}

export function seedNativeSeries(
  seed: number,
  name: string,
  episodeCount: number,
) {
  const projectId = makeIdentity('p2', seed);
  const rootRef = makeIdentity('r2', seed);
  const episodes: NativeProjectAggregate['episodes'] = Array.from({ length: episodeCount }, (_, orderRank) => ({
    id: makeIdentity('e2', seed * 100 + orderRank + 1),
    projectId,
    canvasId: makeIdentity('c2', seed * 100 + orderRank + 1),
    name: `第 ${orderRank + 1} 集`,
    orderRank,
    createdAt: 1,
    updatedAt: 1,
    epoch: 1,
    revision: 0,
    settingsPolicy: { mode: 'inherit' as const, overrides: {} },
  }));
  const canvases: NativeProjectAggregate['canvases'] = episodes.map((ep) => ({
    id: ep.canvasId, projectId, episodeId: ep.id, storageRootRef: rootRef,
    nodes: [], edges: [], groups: [], epoch: 1, revision: 0, revisionScope: 'project' as const,
  }));
  const episodeContents: NativeProjectAggregate['episodeContents'] = episodes.map((ep, idx) => ({
    episodeId: ep.id, revision: 0, storageRootRef: rootRef,
    outline: `大纲 ${idx + 1}`, script: `正文 ${idx + 1}`,
  }));
  const project: NativeProjectAggregate['project'] = {
    id: projectId, name, kind: 'series', epoch: 1, createdAt: 1, updatedAt: 1,
    dataFolder: `series-${seed}`, storageRootRef: rootRef,
    lastOpenedCanvasId: episodes[0]?.canvasId,
    storageBindings: [{ rootRef, folderName: `series-${seed}`, sourceRecordIds: [], source: 'project-managed' }],
  };
  const aggregate: NativeProjectAggregate = {
    project, canvas: canvases[0] ?? null, canvases, episodes, episodeContents,
    content: { projectId, revisions: { source: 0, script: 0, storyGraph: 0, assets: 0 } },
  };
  nativeMocks.projects.set(projectId, aggregate);
  return { projectId, rootRef, episodes, canvases, episodeContents, aggregate };
}

function stubInitializationActions(store = useAppStore) {
  store.setState({
    loadConfig: vi.fn(async () => undefined),
    loadWorkflows: vi.fn(async () => undefined),
    loadPresets: vi.fn(async () => undefined),
    loadSkills: vi.fn(async () => undefined),
    loadSubAgentProfiles: vi.fn(async () => undefined),
    loadCustomStyles: vi.fn(async () => undefined),
    loadToolbarLayouts: vi.fn(async () => undefined),
    loadPlugins: vi.fn(async () => undefined),
    loadAppearanceThemes: vi.fn(async () => undefined),
    loadConversationsForProject: vi.fn(async () => undefined),
    repairInterruptedForProject: vi.fn(async () => undefined),
    loadAgentTasksForProject: vi.fn(async () => undefined),
    loadProjectMemoriesForProject: vi.fn(async () => undefined),
    repairInterruptedAgentTasksForProject: vi.fn(async () => []),
    repairNativeWorkConversationsOnFirstOpen: vi.fn(async () => undefined),
    removeProjectAgentTasks: vi.fn(),
    removeProjectMemories: vi.fn(),
  });
}

async function openNativeStandalone(
  seed: number,
  name: string,
  options: { nodes?: unknown[]; settings?: NativeProjectAggregate['project']['defaultSettings']; snapshot?: string } = {},
) {
  stubInitializationActions();
  const seeded = seedNativeStandalone(seed, name, options);
  const current = useAppStore.getState();
  if (!current.projects.some((item) => item.id === seeded.canvasId)) {
    useAppStore.setState({
      projects: [
        ...current.projects,
        {
          id: seeded.canvasId, name, createdAt: 1, updatedAt: seeded.aggregate.project.updatedAt,
          ...(options.snapshot ? { snapshot: options.snapshot } : {}),
          ...(options.settings ? { settings: options.settings } : {}),
          nativeView: { projectId: seeded.projectId, canvasId: seeded.canvasId, episodeId: null },
        } as CanvasProject,
      ],
    });
  }
  const opened = await useAppStore.getState().switchProject(seeded.canvasId);
  expect(opened).toBe(seeded.canvasId);
  return seeded;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.stubGlobal('crypto', webcrypto);
  vi.stubGlobal('window', { dispatchEvent: vi.fn() });
  vi.stubGlobal('CustomEvent', class TestCustomEvent {
    type: string;
    constructor(type: string) { this.type = type; }
  });
  localStorage.clear();
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({ currentProjectId: null, projects: [], projectLoadStatus: 'ready' });
  stubInitializationActions();
  nativeMocks.projects.clear();
  nativeMocks.listCatalog.mockReset().mockImplementation(async () => catalogFromMap());
  nativeMocks.readView.mockReset().mockImplementation(async (projectId: string, canvasId?: string) => defaultReadView(projectId, canvasId));
  nativeMocks.readEpisode.mockReset();
  nativeMocks.listPendingTransfers.mockReset().mockResolvedValue([]);
  nativeMocks.readCapture.mockReset().mockImplementation(async (projectId: string) => {
    const aggregate = nativeMocks.projects.get(projectId);
    return aggregate ? { aggregate: structuredClone(aggregate), changeRevision: aggregate.canvas?.revision ?? 0, exchange: null, includesHistory: false } : null;
  });
  nativeMocks.create.mockReset().mockImplementation(async ({ projectId, canvasId, name }: { projectId: string; canvasId: string; name: string }) => {
    const now = Date.now(), rootRef = `r2-${projectId.slice(3)}`, dataFolder = `project-${projectId}`;
    const project = {
      id: projectId, name, kind: 'standalone' as const, epoch: 1, createdAt: now, updatedAt: now,
      dataFolder, storageRootRef: rootRef, lastOpenedCanvasId: canvasId,
      storageBindings: [{ rootRef, folderName: dataFolder, sourceRecordIds: [], source: 'project-managed' as const }],
    };
    const canvas = {
      id: canvasId, projectId, episodeId: null, storageRootRef: rootRef, nodes: [], edges: [], groups: [],
      epoch: 1, revision: 0, revisionScope: 'project' as const,
    };
    const aggregate: NativeProjectAggregate = {
      project, canvas, canvases: [canvas], episodes: [], episodeContents: [],
      content: { projectId, revisions: { source: 0, script: 0, storyGraph: 0, assets: 0 } },
    };
    nativeMocks.projects.set(projectId, aggregate);
    return aggregate;
  });
  nativeMocks.save.mockReset().mockImplementation(async (input: {
    projectId: string; canvasId: string; expectedCanvasRevision: number;
    document: { nodes: unknown[]; edges: unknown[]; groups: unknown[] };
  }) => {
    const aggregate = nativeMocks.projects.get(input.projectId);
    const target = aggregate?.canvases.find((c) => c.id === input.canvasId);
    if (!aggregate || !target || target.revision !== input.expectedCanvasRevision) throw new Error('canvas-version-conflict');
    const updatedCanvas = { ...target, ...input.document, revision: target.revision + 1 };
    const canvases = aggregate.canvases.map((c) => c.id === input.canvasId ? updatedCanvas : c);
    const updated = { ...aggregate, canvas: aggregate.canvas?.id === input.canvasId ? updatedCanvas : aggregate.canvas, canvases };
    nativeMocks.projects.set(input.projectId, updated);
    return { canvas: updatedCanvas, content: null, episodeContent: null, changeRevision: updatedCanvas.revision };
  });
  nativeMocks.savePreview.mockReset().mockImplementation(async (input: { projectId: string; canvasId: string; snapshot?: string }) => {
    const aggregate = nativeMocks.projects.get(input.projectId);
    return Boolean(aggregate);
  });
  nativeMocks.updateMetadata.mockReset().mockImplementation(async (input: { projectId: string; name?: string; defaultSettings?: NativeProjectAggregate['project']['defaultSettings'] }) => {
    const aggregate = nativeMocks.projects.get(input.projectId);
    if (!aggregate) throw new Error('missing');
    const project = {
      ...aggregate.project,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.defaultSettings !== undefined ? { defaultSettings: input.defaultSettings } : {}),
      updatedAt: Date.now(),
    };
    nativeMocks.projects.set(input.projectId, { ...aggregate, project });
    return { project, changeRevision: (aggregate.canvas?.revision ?? 0) + 1 };
  });
  nativeMocks.updateEpisodeComposite.mockReset().mockImplementation(async (input: {
    projectId: string; episodeId: string;
    contentPatch?: Partial<NativeProjectAggregate['episodeContents'][number]>;
    creationProfile?: NativeProjectAggregate['episodes'][number]['creationProfile'] | null;
    teamProfileOverride?: NativeProjectAggregate['episodes'][number]['teamProfileOverride'] | null;
  }) => {
    const aggregate = nativeMocks.projects.get(input.projectId);
    if (!aggregate) throw new Error('missing');
    const ep = aggregate.episodes.find((item) => item.id === input.episodeId)!;
    const body = aggregate.episodeContents.find((item) => item.episodeId === input.episodeId)!;
    const nextEp = {
      ...ep,
      revision: ep.revision + 1,
      ...('creationProfile' in input ? { creationProfile: input.creationProfile ?? undefined } : {}),
      ...('teamProfileOverride' in input ? { teamProfileOverride: input.teamProfileOverride ?? undefined } : {}),
    };
    const nextBody = { ...body, ...(input.contentPatch ?? {}), revision: body.revision + 1 };
    nativeMocks.projects.set(input.projectId, {
      ...aggregate,
      episodes: aggregate.episodes.map((item) => item.id === input.episodeId ? nextEp : item),
      episodeContents: aggregate.episodeContents.map((item) => item.episodeId === input.episodeId ? nextBody : item),
    });
    return { episode: nextEp, content: nextBody, changeRevision: nextBody.revision };
  });
  nativeMocks.deleteProject.mockReset().mockImplementation(async (input: { projectId: string }) => {
    nativeMocks.projects.delete(input.projectId);
  });
  nativeMocks.deleteEpisode.mockReset().mockImplementation(async (input: { projectId: string; episodeId: string; expectedCanvasId: string }) => {
    const aggregate = nativeMocks.projects.get(input.projectId);
    if (!aggregate) throw new Error('missing');
    nativeMocks.projects.set(input.projectId, {
      ...aggregate,
      episodes: aggregate.episodes.filter((item) => item.id !== input.episodeId),
      canvases: aggregate.canvases.filter((item) => item.id !== input.expectedCanvasId),
      episodeContents: aggregate.episodeContents.filter((item) => item.episodeId !== input.episodeId),
    });
  });

  fileMocks.isTauriEnv.mockReset().mockReturnValue(false);
  fileMocks.registerNativeProjectFolders.mockReset().mockImplementation(registerNativeProjectFoldersInCore);
  fileMocks.claimNativeProjectDataDir.mockClear();
  fileMocks.deleteProjectDataDir.mockClear();
  pollMocks.resumePendingTasks.mockClear();
  pollMocks.stopPollingForDeletedProjects.mockClear();
  snapshotMocks.captureCurrentCanvasSnapshot.mockReset().mockResolvedValue(null);
  metadataMocks.getLastActiveProjectId.mockReset().mockResolvedValue(null);
  metadataMocks.setLastActiveProjectId.mockClear();
  metadataMocks.deleteProjectAuxiliaryDomainData.mockClear();
  recoveryMock.mockReset().mockResolvedValue(false);
  assetSyncMocks.applySharedAssetSyncCommit.mockReset();
  Object.values(importMocks).forEach((mock) => mock.mockReset());
});

describe('项目提交后交接保护', () => {
  it.each(['committed', 'unknown'] as const)('导入返回 %s 时保留 error，不能把旧画布恢复 ready', async (outcome) => {
    const series = seedNativeSeries(91, '整部剧', 1);
    const epCanvasId = series.episodes[0].canvasId;
    await useAppStore.getState().initFromDb();
    await useAppStore.getState().switchProject(epCanvasId);
    const session = { id: 'session', nativeSource: {} } as unknown as PreparedProjectImport;
    importMocks.preview.mockResolvedValue({
      operationId: 'import-operation',
      expected: { aggregate: series.aggregate },
    });
    importMocks.apply.mockImplementationOnce(async () => {
      // 模拟底层已提交或状态未知导致无法核实原版本。
      nativeMocks.readCapture.mockRejectedValueOnce(new Error('回执丢失'));
      throw new ProjectImportCommittedError('import-operation', series.projectId, outcome, new Error('回执丢失'));
    });
    useAppStore.setState({ saveCurrentProjectSilent: vi.fn(async () => epCanvasId), showToast: vi.fn() });
    const returnedPreview = await useAppStore.getState().previewProjectImport(session, series.projectId);
    await expect(useAppStore.getState().importProject(session, returnedPreview)).rejects.toThrow('项目更新结果无法确认');
    expect(useAppStore.getState().projectLoadStatus).toBe('error');
    expect(nativeMocks.save).not.toHaveBeenCalled();
  });

  it('恢复操作已提交但交接失败时不解锁旧稿为 ready', async () => {
    const seeded = await openNativeStandalone(92, '作品');
    importMocks.restore.mockImplementationOnce(async () => {
      nativeMocks.readCapture.mockRejectedValueOnce(new Error('回执丢失'));
      throw new ProjectImportCommittedError('restore-operation', seeded.projectId, 'committed', new Error('回执丢失'));
    });
    useAppStore.setState({ saveCurrentProjectSilent: vi.fn(async () => seeded.canvasId) });
    await expect(useAppStore.getState().restoreProjectImport(seeded.projectId, 'recovery')).rejects.toThrow('项目更新结果无法确认');
    expect(useAppStore.getState().projectLoadStatus).toBe('error');
    expect(nativeMocks.save).not.toHaveBeenCalled();
  });
});

function refreshProjectInitializer() {
  const fresh = createProjectSlice(useAppStore.setState, useAppStore.getState, useAppStore);
  useAppStore.setState({ projectInitialized: fresh.projectInitialized, initFromDb: fresh.initFromDb });
  return fresh.initFromDb;
}

describe('project bootstrap lifetime', () => {
  it('keeps a newly created canvas when an earlier startup finishes late', async () => {
    seedNativeStandalone(1, 'Stored');
    let finishDetection!: (recovering: boolean) => void;
    recoveryMock.mockImplementationOnce(() => new Promise<boolean>((resolve) => { finishDetection = resolve; }));
    const initializing = useAppStore.getState().initFromDb();
    await vi.advanceTimersByTimeAsync(0);
    expect(recoveryMock).toHaveBeenCalledOnce();
    const creating = useAppStore.getState().createProject('新建画布');
    await vi.advanceTimersByTimeAsync(100);
    const canvasId = await creating;
    expect(canvasId).toBeDefined();
    const nodes = [{ id: 'later-edit', type: 'ai-text' as const, position: { x: 0, y: 0 }, data: { type: 'ai-text' as const, label: '保留' } }];
    useAppStore.setState({ nodes });
    finishDetection(false);
    await initializing;
    expect(useAppStore.getState()).toMatchObject({ currentProjectId: canvasId, projectName: '新建画布', projectLoadStatus: 'ready', projectInitialized: true });
    expect(useAppStore.getState().nodes).toBe(nodes);
    await useAppStore.getState().initFromDb();
    expect(useAppStore.getState().nodes).toBe(nodes);
  });

  it('waits for native recovery detection before reopening the last project', async () => {
    const stored = seedNativeStandalone(1, 'Stored');
    useAppStore.setState((state) => ({ config: { ...state.config, startupView: 'last-project' } }));
    let finishDetection!: (recovering: boolean) => void;
    recoveryMock.mockImplementationOnce(() => new Promise<boolean>((resolve) => { finishDetection = resolve; }));
    const initializing = useAppStore.getState().initFromDb();
    await vi.advanceTimersByTimeAsync(0);
    expect(recoveryMock).toHaveBeenCalledOnce();
    expect(nativeMocks.readView).not.toHaveBeenCalled();
    expect(useAppStore.getState().projectLoadStatus).toBe('loading');
    finishDetection(true);
    await initializing;
    expect(useAppStore.getState()).toMatchObject({ currentProjectId: null, projectLoadStatus: 'ready', nodes: [] });
    expect(useAppStore.getState().projects.map((p) => p.id)).toEqual([stored.canvasId]);
    expect(nativeMocks.readView).not.toHaveBeenCalled();
    expect(nativeMocks.save).not.toHaveBeenCalled();
  });

  it('consumes native recovery detection even when the startup preference is the project list', async () => {
    seedNativeStandalone(1, 'Stored');
    recoveryMock.mockResolvedValueOnce(true);
    await useAppStore.getState().initFromDb();
    expect(recoveryMock).toHaveBeenCalledOnce();
    expect(useAppStore.getState().currentProjectId).toBeNull();
    expect(nativeMocks.readView).not.toHaveBeenCalled();
  });

  it('shares an in-flight bootstrap across an action refresh using the same store API', async () => {
    seedNativeStandalone(1, 'Stored');
    let release!: () => void;
    const loadConfig = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    useAppStore.setState({ loadConfig });
    const originalAction = useAppStore.getState().initFromDb;
    const first = originalAction();
    const refreshedAction = refreshProjectInitializer();
    expect(refreshedAction).not.toBe(originalAction);
    const second = refreshedAction();
    expect(second).toBe(first);
    await Promise.resolve();
    expect(loadConfig).toHaveBeenCalledOnce();
    expect(nativeMocks.listCatalog).not.toHaveBeenCalled();
    release();
    await Promise.all([first, second]);
    expect(nativeMocks.listCatalog).toHaveBeenCalledOnce();
    expect(useAppStore.getState().projectInitialized).toBe(true);
  });

  it('keeps the open project and unsaved canvas after a completed bootstrap is called again', async () => {
    const stored = seedNativeStandalone(1, 'Stored');
    await useAppStore.getState().initFromDb();
    useAppStore.setState({
      currentProjectId: stored.canvasId, projectName: 'Unsaved name',
      nodes: [{ id: 'unsaved-node', type: 'ai-text', position: { x: 12, y: 34 }, data: { type: 'ai-text', label: 'Unsaved draft', status: 'loading' } }],
    });
    const live = useAppStore.getState();
    await refreshProjectInitializer()();
    expect(useAppStore.getState()).toMatchObject({
      currentProjectId: stored.canvasId, projectName: 'Unsaved name', projectLoadStatus: 'ready', projectInitialized: true,
    });
    expect(useAppStore.getState().nodes).toBe(live.nodes);
    expect(nativeMocks.listCatalog).toHaveBeenCalledOnce();
    expect(nativeMocks.save).not.toHaveBeenCalled();
  });

  it('seeds the first hot patch from an already ready store without a bootstrap flag', async () => {
    const stored = seedNativeStandalone(1, 'Live');
    useAppStore.setState({
      currentProjectId: stored.canvasId, projectName: 'Live',
      projects: [{ id: stored.canvasId, name: 'Live', createdAt: 1, updatedAt: 1 }],
      nodes: [{ id: 'draft', type: 'ai-text', position: { x: 0, y: 0 }, data: { type: 'ai-text', label: 'Live' } }],
    });
    const partial: Partial<AppState> = { ...useAppStore.getState() };
    delete partial.projectInitialized;
    useAppStore.setState(partial as AppState, true);
    const nodes = useAppStore.getState().nodes;
    await refreshProjectInitializer()();
    expect(useAppStore.getState().projectInitialized).toBe(true);
    expect(useAppStore.getState().currentProjectId).toBe(stored.canvasId);
    expect(useAppStore.getState().nodes).toBe(nodes);
    expect(nativeMocks.listCatalog).not.toHaveBeenCalled();
  });

  it('allows a failed bootstrap to retry after the action has been refreshed', async () => {
    seedNativeStandalone(1, 'Stored');
    nativeMocks.listCatalog.mockRejectedValueOnce(new Error('list temporarily unavailable'));
    await useAppStore.getState().initFromDb();
    expect(useAppStore.getState()).toMatchObject({ projectInitialized: false, projectLoadStatus: 'error' });
    await refreshProjectInitializer()();
    expect(nativeMocks.listCatalog).toHaveBeenCalledTimes(2);
    expect(useAppStore.getState()).toMatchObject({ projectInitialized: true, projectLoadStatus: 'ready', currentProjectId: null });
  });

  it('does not mark a failed last-project canvas load as initialized', async () => {
    const stored = seedNativeStandalone(1, 'Stored');
    useAppStore.setState((state) => ({ config: { ...state.config, startupView: 'last-project' } }));
    nativeMocks.readView.mockResolvedValueOnce(null);
    await useAppStore.getState().initFromDb();
    expect(useAppStore.getState()).toMatchObject({ projectInitialized: false, projectLoadStatus: 'error' });
    await useAppStore.getState().initFromDb();
    expect(nativeMocks.readView).toHaveBeenCalledTimes(2);
    expect(useAppStore.getState()).toMatchObject({ projectInitialized: true, projectLoadStatus: 'ready', currentProjectId: stored.canvasId });
  });

  it('浏览器在空库中恢复上次画布时可创建默认项目', async () => {
    useAppStore.setState((state) => ({ config: { ...state.config, startupView: 'last-project' } }));
    await useAppStore.getState().initFromDb();
    expect(fileMocks.claimNativeProjectDataDir).not.toHaveBeenCalled();
    expect(nativeMocks.create).toHaveBeenCalledOnce();
    expect(useAppStore.getState()).toMatchObject({
      currentProjectId: nativeMocks.create.mock.calls[0]![0].canvasId,
      projectName: '默认画布', projectLoadStatus: 'ready', projectInitialized: true,
    });
  });

  it.each(['project-library', 'last-project'] as const)('a cold store still initializes with startup preference %s', async (startupView) => {
    const stored = seedNativeStandalone(1, 'Stored');
    const cold = createOrRefreshHotStore<AppState>((set, get, api) => ({
      ...useAppStore.getInitialState(), ...createProjectSlice(set, get, api),
    }));
    stubInitializationActions(cold);
    cold.setState((state) => ({ projectLoadStatus: 'ready', config: { ...state.config, startupView } }));
    expect(cold.getState().projectInitialized).toBe(false);
    await cold.getState().initFromDb();
    expect(cold.getState().projectInitialized).toBe(true);
    expect(cold.getState().currentProjectId).toBe(startupView === 'last-project' ? stored.canvasId : null);
    expect(nativeMocks.listCatalog).toHaveBeenCalledOnce();
  });

  it('initial-state reset clears completion for a new session on the same store API', async () => {
    seedNativeStandalone(1, 'Stored');
    await useAppStore.getState().initFromDb();
    expect(useAppStore.getState().projectInitialized).toBe(true);
    useAppStore.setState(useAppStore.getInitialState(), true);
    stubInitializationActions();
    expect(useAppStore.getState().projectInitialized).toBe(false);
    await useAppStore.getState().initFromDb();
    expect(nativeMocks.listCatalog).toHaveBeenCalledTimes(2);
    expect(useAppStore.getState().projectInitialized).toBe(true);
  });

  it('keeps a project persisted during cancellation discoverable without switching the startup page', async () => {
    let finishSave: (() => void) | undefined;
    let markSaveStarted: (() => void) | undefined;
    const saveStarted = new Promise<void>((resolve) => { markSaveStarted = resolve; });
    const create = nativeMocks.create.getMockImplementation()!;
    nativeMocks.create.mockImplementationOnce(async (input) => {
      markSaveStarted?.();
      await new Promise<void>((resolve) => { finishSave = resolve; });
      return create(input);
    });
    useAppStore.setState({ currentProjectId: null, projects: [] });
    const controller = new AbortController();
    const creating = useAppStore.getState().createProject('Cancelled', { signal: controller.signal });
    await saveStarted;
    controller.abort();
    const { canvasId } = nativeMocks.create.mock.calls[0]![0];
    finishSave?.();
    await expect(creating).resolves.toBeUndefined();
    expect(useAppStore.getState()).toMatchObject({
      currentProjectId: null, isCreatingProject: false,
      projects: [{ id: canvasId, name: 'Cancelled' }],
    });
    expect(metadataMocks.setLastActiveProjectId).not.toHaveBeenCalled();
  });

  it('saves the current project and persists the new project before switching', async () => {
    const old = await openNativeStandalone(10, 'Old project');
    let resolveNewProjectSave: (() => void) | undefined;
    let markNewProjectSaveStarted: (() => void) | undefined;
    const newProjectSaveStarted = new Promise<void>((resolve) => { markNewProjectSaveStarted = resolve; });
    const create = nativeMocks.create.getMockImplementation()!;
    nativeMocks.create.mockImplementationOnce(async (input) => {
      markNewProjectSaveStarted?.();
      await new Promise<void>((resolve) => { resolveNewProjectSave = resolve; });
      return create(input);
    });
    useAppStore.setState({
      nodes: [{ id: 'unsaved-node', type: 'ai-text', position: { x: 0, y: 0 }, data: { label: 'Unsaved node', type: 'ai-text' } }],
    });

    const creating = useAppStore.getState().createProject('New project');
    await newProjectSaveStarted;

    expect(nativeMocks.save).toHaveBeenCalledTimes(1);
    expect(nativeMocks.save.mock.calls[0]?.[0]).toMatchObject({
      canvasId: old.canvasId,
      document: expect.objectContaining({ nodes: [expect.objectContaining({ id: 'unsaved-node' })] }),
    });
    expect(useAppStore.getState().currentProjectId).toBe(old.canvasId);

    const newProjectId = nativeMocks.create.mock.calls[0]![0].canvasId;
    resolveNewProjectSave?.();
    await expect(creating).resolves.toBe(newProjectId);
    expect(useAppStore.getState()).toMatchObject({
      currentProjectId: newProjectId, projectName: 'New project', nodes: [], edges: [], groups: [],
    });
  });

  it('keeps the current canvas when saving it before creation fails', async () => {
    const old = await openNativeStandalone(11, 'Old project');
    const showToast = vi.fn();
    nativeMocks.save.mockRejectedValueOnce(new Error('disk full'));
    useAppStore.setState({
      nodes: [{ id: 'unsaved-node', type: 'ai-text', position: { x: 0, y: 0 }, data: { label: 'Unsaved node', type: 'ai-text' } }],
      showToast,
    });

    await expect(useAppStore.getState().createProject('New project')).resolves.toBeUndefined();
    expect(nativeMocks.save).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState()).toMatchObject({ currentProjectId: old.canvasId, projectName: 'Old project' });
    expect(useAppStore.getState().nodes.map((node) => node.id)).toEqual(['unsaved-node']);
    expect(showToast).toHaveBeenCalledWith('当前项目保存失败，已取消新建项目', 'error');
  });

  it.each(['桌面', '浏览器'])('%s新建作品写入新仓储，保存后切换再打开仍保留画布', async (platform) => {
    const tauri = platform === '桌面';
    const other = seedNativeStandalone(12, '其他作品');
    useAppStore.setState({
      projects: [{ id: other.canvasId, name: '其他作品', createdAt: 1, updatedAt: 1, nativeView: { projectId: other.projectId, canvasId: other.canvasId, episodeId: null } } as CanvasProject],
      currentProjectId: null,
    });
    fileMocks.isTauriEnv.mockReturnValueOnce(tauri);
    const canvasId = await useAppStore.getState().createProject('新作品');
    expect(canvasId).toMatch(/^c2-/);
    expect(nativeMocks.create).toHaveBeenCalledOnce();
    const projectId = nativeMocks.create.mock.calls[0]![0].projectId;
    if (tauri) expect(fileMocks.claimNativeProjectDataDir).toHaveBeenCalledWith(projectId, '新作品');
    useAppStore.setState({ nodes: [{ id: 'node', type: 'ai-text', position: { x: 0, y: 0 }, data: { label: '保留内容', type: 'ai-text' } }] });
    expect(await useAppStore.getState().saveCurrentProjectSilent()).toBe(canvasId);
    expect(await useAppStore.getState().switchProject(other.canvasId)).toBe(other.canvasId);
    expect(await useAppStore.getState().switchProject(canvasId!)).toBe(canvasId);
    expect(useAppStore.getState().nodes.map((node) => node.id)).toEqual(['node']);
  });

  it('新建项目失败时提示具体阶段和脱敏原因，不吞掉底层错误', async () => {
    const showToast = vi.fn();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      useAppStore.setState({ projects: [], currentProjectId: null, showToast });
      nativeMocks.create.mockRejectedValueOnce(new Error('创建项目文件夹失败：没有目录或文件访问权限'));
      await expect(useAppStore.getState().createProject('权限受限项目')).resolves.toBeUndefined();
      expect(showToast).toHaveBeenLastCalledWith(
        '新建项目失败（创建项目目录与工程库）：创建项目文件夹失败：没有目录或文件访问权限，已保留已有数据',
        'error',
      );

      nativeMocks.readView.mockRejectedValueOnce(new Error('文件正被其他程序占用，请稍后重试'));
      await expect(useAppStore.getState().createProject('打开失败项目')).resolves.toBeUndefined();
      expect(showToast).toHaveBeenLastCalledWith(
        '新建项目失败（打开新建画布）：文件正被其他程序占用，请稍后重试，已保留已有数据',
        'error',
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('零集新剧集可以打开项目根，不会创建空画布或删除作品', async () => {
    const series = seedNativeSeries(13, '零集剧集', 0);
    series.aggregate.content.script = '保留正文';
    series.aggregate.content.revisions.script = 1;
    useAppStore.setState({ config: { ...useAppStore.getState().config, startupView: 'last-project' } });
    await useAppStore.getState().initFromDb();
    expect(useAppStore.getState()).toMatchObject({
      currentProjectId: series.projectId, projectLoadStatus: 'ready',
      projectExecutionContext: { kind: 'project', projectId: series.projectId }, nodes: [], edges: [], groups: [],
    });
    expect(useAppStore.getState().projects[0].series?.script).toBe('保留正文');
    expect(nativeMocks.create).not.toHaveBeenCalled();
  });

  it('只等待当前集正文，工作台可以独立重试其他分集', async () => {
    const series = seedNativeSeries(14, '多集作品', 2);
    const [first, second] = series.episodes;
    const secondBody = { project: series.aggregate.project, episode: second, content: series.episodeContents[1], changeRevision: 0 };
    let finishEpisodeRead!: (value: typeof secondBody) => void;
    nativeMocks.readEpisode.mockRejectedValueOnce(new Error('第二集暂时无法读取')).mockImplementationOnce(
      () => new Promise<typeof secondBody>((resolve) => { finishEpisodeRead = resolve; }),
    );
    useAppStore.setState({ config: { ...useAppStore.getState().config, startupView: 'last-project' } });

    await useAppStore.getState().initFromDb();
    expect(useAppStore.getState()).toMatchObject({ currentProjectId: first.canvasId, projectLoadStatus: 'ready' });
    expect(useAppStore.getState().projects.find((item) => item.id === first.canvasId)?.episodeScript).toBe('正文 1');
    expect(nativeMocks.readEpisode).not.toHaveBeenCalled();
    await expect(useAppStore.getState().loadEpisodeCreative(second.canvasId)).rejects.toThrow('暂时无法读取');
    const pending = useAppStore.getState().loadEpisodeCreative(second.canvasId);
    useAppStore.setState((state) => ({ projects: state.projects.map((item) => item.id === second.canvasId
      ? { ...item, snapshot: 'preview-received-while-loading' } : item) }));
    finishEpisodeRead(secondBody);
    await expect(pending).resolves.toMatchObject({ episodeScript: '正文 2', snapshot: 'preview-received-while-loading' });
    expect(nativeMocks.readEpisode).toHaveBeenLastCalledWith(series.projectId, second.id);

    nativeMocks.listPendingTransfers.mockResolvedValueOnce([
      { kind: 'update', operationId: 'recording-readonly', phase: 'prepared', updatedAt: 1 },
    ]);
    useAppStore.setState({ saveCurrentProject: vi.fn(async () => first.canvasId) });
    expect(await useAppStore.getState().switchProject(second.canvasId)).toBe(second.canvasId);
    const state = useAppStore.getState();
    expect(state.projectLoadStatus).toBe('readonly');
    expect(resolveProjectCardTargetId(state.projects, series.projectId)).toBe(second.canvasId);
    expect(localStorage.getItem('ai-canvas.last-episode.v1:' + series.projectId)).toBe(second.id);
    expect(resolveOpenTargetId(state.projects, series.projectId)).toBe(first.canvasId);
  });
});

describe('pending project save commit barrier', () => {
  async function openSaveProject(seed = 20) {
    const opened = await openNativeStandalone(seed, '保存项目', {
      nodes: [{ id: 'text', type: 'ai-text', position: { x: 0, y: 0 }, data: { type: 'ai-text', label: '正文', output: '原正文' } }],
    });
    return opened;
  }

  it('does not start a save or a snapshot when there is no pending IO', async () => {
    const { canvasId } = await openSaveProject();
    expect(await waitForPendingProjectSaves(canvasId)).toBe(true);
    expect(nativeMocks.save).not.toHaveBeenCalled();
    expect(snapshotMocks.captureCurrentCanvasSnapshot).not.toHaveBeenCalled();
  });

  it.each(['saveCurrentProject', 'saveCurrentProjectSilent'] as const)('waits for the complete %s operation', async (action) => {
    const { canvasId } = await openSaveProject();
    const defaultSave = nativeMocks.save.getMockImplementation()!;
    let finish!: () => void;
    nativeMocks.save.mockImplementationOnce(async (input) => {
      await new Promise<void>((resolve) => { finish = resolve; });
      return defaultSave(input);
    });
    useAppStore.getState().updateNodeDataTransient('text', { output: '变更 1' });
    const saving = useAppStore.getState()[action]();
    let settled = false;
    const barrier = waitForPendingProjectSaves(canvasId).then((saved) => { settled = true; return saved; });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    finish();
    expect(await saving).toBe(canvasId);
    expect(await barrier).toBe(true);
  });

  it('also waits for a newer save added while the original commit is pending', async () => {
    const { canvasId } = await openSaveProject();
    const defaultSave = nativeMocks.save.getMockImplementation()!;
    const releases: Array<() => void> = [];
    nativeMocks.save.mockImplementation(async (input) => {
      await new Promise<void>((resolve) => { releases.push(resolve); });
      return defaultSave(input);
    });
    useAppStore.getState().updateNodeDataTransient('text', { output: '第一次编辑' });
    const first = useAppStore.getState().saveCurrentProjectSilent();
    let settled = false;
    const barrier = waitForPendingProjectSaves(canvasId).then((saved) => { settled = true; return saved; });
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    useAppStore.getState().updateNodeDataTransient('text', { output: '后来新增的正文' });
    const second = useAppStore.getState().saveCurrentProjectSilent();
    releases[0]();
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    expect(settled).toBe(false);
    releases[1]();
    expect(await Promise.all([first, second, barrier])).toEqual([canvasId, canvasId, true]);
  });

  it.each(['saveCurrentProject', 'saveCurrentProjectSilent'] as const)('reports failed %s only after error classification has finished', async (action) => {
    const { canvasId } = await openSaveProject();
    let finishEstimate!: (estimate: { usage: number; quota: number }) => void;
    vi.stubGlobal('navigator', { storage: { estimate: vi.fn(() => new Promise((resolve) => { finishEstimate = resolve; })) } });
    nativeMocks.save.mockRejectedValueOnce(new DOMException('quota exhausted', 'QuotaExceededError'));
    useAppStore.getState().updateNodeDataTransient('text', { output: '变更' });
    const saving = useAppStore.getState()[action]();
    let settled = false;
    const barrier = waitForPendingProjectSaves(canvasId).then((saved) => { settled = true; return saved; });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      expect(useAppStore.getState().autoSaveFailure).toBeNull();
      finishEstimate({ usage: 1, quota: 1 });
      expect(await saving).toBeUndefined();
      expect(await barrier).toBe(false);
      expect(useAppStore.getState().autoSaveFailure?.kind).toBe('quota');
    } finally { vi.unstubAllGlobals(); }
  });

  it.each(['saveCurrentProject', 'saveCurrentProjectSilent'] as const)('does not let a late classified %s failure replace a newer manual success', async (action) => {
    const { canvasId } = await openSaveProject();
    const showToast = vi.fn(), manualSuccess = vi.fn();
    useAppStore.setState({ showToast });
    const unsubscribe = subscribeManualProjectSaveSuccess(manualSuccess);
    let finishEstimate!: (estimate: { usage: number; quota: number }) => void;
    const estimate = vi.fn(() => new Promise<{ usage: number; quota: number }>((resolve) => { finishEstimate = resolve; }));
    vi.stubGlobal('navigator', { storage: { estimate } });
    nativeMocks.save.mockRejectedValueOnce(new DOMException('old quota error', 'QuotaExceededError'));
    useAppStore.getState().updateNodeDataTransient('text', { output: '变更' });
    const oldSaving = useAppStore.getState()[action]();
    let barrierSettled = false;
    const barrier = waitForPendingProjectSaves(canvasId).then((saved) => { barrierSettled = true; return saved; });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(estimate).toHaveBeenCalledOnce();
      expect(barrierSettled).toBe(false);
      expect(await useAppStore.getState().saveCurrentProject()).toBe(canvasId);
      const savedProjects = useAppStore.getState().projects;
      expect(manualSuccess).toHaveBeenCalledExactlyOnceWith(canvasId);
      expect(useAppStore.getState().autoSaveFailure).toBeNull();
      finishEstimate({ usage: 1, quota: 1 });
      expect(await oldSaving).toBeUndefined();
      expect(await barrier).toBe(false);
      expect(useAppStore.getState().autoSaveFailure).toBeNull();
      expect(useAppStore.getState().projects).toBe(savedProjects);
      expect(showToast).toHaveBeenCalledExactlyOnceWith('项目已保存');
    } finally { unsubscribe(); vi.unstubAllGlobals(); }
  });

  it.each(['saveCurrentProject', 'saveCurrentProjectSilent'] as const)('does not let an older successful %s clear a newer failure', async (action) => {
    const { canvasId } = await openSaveProject();
    const defaultSave = nativeMocks.save.getMockImplementation()!;
    const manualSuccess = vi.fn(), showToast = vi.fn();
    useAppStore.setState({ showToast });
    const unsubscribe = subscribeManualProjectSaveSuccess(manualSuccess);
    let newerSaving: Promise<string | undefined> | undefined;
    let newerFailure: AppState['autoSaveFailure'] = null;
    nativeMocks.save.mockImplementationOnce(async (input) => {
      const result = await defaultSave(input);
      useAppStore.setState({ projectLoadStatus: 'error' });
      newerSaving = useAppStore.getState().saveCurrentProjectSilent();
      newerFailure = useAppStore.getState().autoSaveFailure;
      return result;
    });
    useAppStore.getState().updateNodeDataTransient('text', { output: '变更' });
    try {
      expect(await useAppStore.getState()[action]()).toBe(canvasId);
      expect(await newerSaving).toBeUndefined();
      expect(newerFailure!).toMatchObject({ kind: 'load-error', count: 1 });
      expect(useAppStore.getState().autoSaveFailure).toBe(newerFailure!);
      expect(manualSuccess).not.toHaveBeenCalled();
    } finally { unsubscribe(); }
  });
});

const projectNavigationFixture = {
  fileMocks,
  nativeMocks,
  pollMocks,
  snapshotMocks,
  metadataMocks,
  stubInitializationActions,
  seedNativeStandalone,
  seedNativeSeries,
  openNativeStandalone,
};
export type ProjectNavigationFixture = typeof projectNavigationFixture;

describe('project switching', () => {
  registerProjectSwitchTests(projectNavigationFixture);

  it('指定分集、独立画布和零集剧集保留各自目标，本机偏好不可写时仍能读取原记录', () => {
    const owner = { id: 'series', name: '剧集', createdAt: 1, updatedAt: 1 };
    const first = { ...owner, id: 'first', parentId: owner.id, episodeNo: 1 };
    const second = { ...first, id: 'second', episodeNo: 2 };
    const standalone = { ...owner, id: 'standalone-canvas', nativeView: { projectId: 'standalone', canvasId: 'standalone-canvas', episodeId: null } };
    rememberOpenedSeriesEpisode(second);
    const write = vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => { throw new Error(); });
    try {
      rememberOpenedSeriesEpisode(first);
      const projects = [owner, first, second, standalone];
      expect(resolveProjectCardTargetId(projects, owner.id)).toBe(second.id);
      expect(resolveProjectCardTargetId(projects, first.id)).toBe(first.id);
      expect(resolveProjectCardTargetId(projects, standalone.id)).toBe(standalone.id);
      expect(resolveProjectCardTargetId([owner], owner.id)).toBe(owner.id);
    } finally { write.mockRestore(); }
  });
});

describe('returning to the startup page', () => {
  registerStartupNavigationTests(projectNavigationFixture);
});

describe('episode creative conditional writes', () => {
  async function openNativeEpisodeSeries() {
    const series = seedNativeSeries(60, '剧集', 2);
    const ep1 = series.episodes[0], ep2 = series.episodes[1];
    series.episodeContents[0].outline = '原大纲';
    series.episodeContents[0].script = '原稿';
    await useAppStore.getState().initFromDb();
    await useAppStore.getState().switchProject(ep1.canvasId);
    return { series, ep1, ep2 };
  }

  it('clears the old team override when a new creation profile is selected', async () => {
    const { ep1 } = await openNativeEpisodeSeries();
    const override = {
      version: 1 as const, name: '旧覆盖',
      roles: { architect: 'a', writer: 'b', continuity: 'c', dialogue: 'd', director: 'f', storyboard: 'g', editor: 'e' },
      maxCalls: 8, maxTotalTokens: 240000, maxOutputChars: 16000,
    };
    useAppStore.setState({
      projects: useAppStore.getState().projects.map((p) => p.id === ep1.canvasId ? { ...p, teamProfileOverride: override } : p),
    });
    const selection = { id: 'creation', version: '1.0.0', sha256: 'a'.repeat(64) };
    expect(await useAppStore.getState().updateEpisodeCreative(ep1.canvasId, { creationProfile: selection })).toBe(true);
    const episode = useAppStore.getState().projects.find((p) => p.id === ep1.canvasId)!;
    expect(episode.creationProfile).toEqual(selection);
    expect(episode.teamProfileOverride).toBeUndefined();
  });

  it('rejects a queued episode edit based on an older MCP content revision before writing', async () => {
    const { series, ep1 } = await openNativeEpisodeSeries();
    const revision = series.episodeContents[0].revision;
    expect(await useAppStore.getState().updateEpisodeCreative(ep1.canvasId, { outline: '已保存的新大纲' },
      { expectedContentRevision: revision })).toBe(true);
    expect(await useAppStore.getState().updateEpisodeCreative(ep1.canvasId, { outline: '过期大纲' },
      { expectedContentRevision: revision })).toBe(false);
    expect(nativeMocks.updateEpisodeComposite).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().projects.find((item) => item.id === ep1.canvasId)?.episodeOutline).toBe('已保存的新大纲');
  });

  it('rejects a stale team candidate without writing or changing another field', async () => {
    const { series, ep1 } = await openNativeEpisodeSeries();
    const expectedHash = await sha256BytesHex(new TextEncoder().encode('较早的稿件'));
    expect(await useAppStore.getState().updateEpisodeCreative(ep1.canvasId, { script: '候选' }, {
      expected: {
        kind: 'episode', seriesId: series.projectId, episodeId: ep1.canvasId,
        field: 'script', expectedHash, label: '第一集正文',
      },
    })).toBe(false);
    expect(nativeMocks.updateEpisodeComposite).not.toHaveBeenCalled();
    expect(useAppStore.getState().projects.find((item) => item.id === ep1.canvasId))
      .toMatchObject({ episodeScript: '原稿', episodeOutline: '原大纲' });
  });

  it('rejects applying a script based on an outline that changed after capture', async () => {
    const { series, ep1 } = await openNativeEpisodeSeries();
    const episode = useAppStore.getState().projects.find((item) => item.id === ep1.canvasId)!;
    const [expectedHash, sourceHash] = await Promise.all([
      sha256BytesHex(new TextEncoder().encode('原稿')),
      sha256BytesHex(new TextEncoder().encode(episodeTeamSourceSnapshot(episode, 'script'))),
    ]);
    series.episodeContents[0].outline = '用户重新设计的大纲';
    expect(await useAppStore.getState().updateEpisodeCreative(ep1.canvasId, { script: '按旧大纲写的正文' }, {
      expected: {
        kind: 'episode', seriesId: series.projectId, episodeId: ep1.canvasId,
        field: 'script', expectedHash, sourceHash, label: '第一集正文',
      },
    })).toBe(false);
    expect(nativeMocks.updateEpisodeComposite).not.toHaveBeenCalled();
  });

  it('only an explicit host option permits conditional saving a non-canvas episode in the loaded series', async () => {
    const { series, ep1, ep2 } = await openNativeEpisodeSeries();
    await useAppStore.getState().switchProject(ep2.canvasId);
    const expected = {
      kind: 'episode' as const, seriesId: series.projectId, episodeId: ep1.canvasId,
      field: 'script' as const, expectedHash: await sha256BytesHex(new TextEncoder().encode('原稿')), label: '第一集正文',
    };
    expect(await useAppStore.getState().updateEpisodeCreative(ep1.canvasId, { script: '候选' }, { expected })).toBe(false);
    expect(await useAppStore.getState().updateEpisodeCreative(ep1.canvasId, { script: '候选' }, { expected, allowSameSeries: true })).toBe(true);
    expect(useAppStore.getState().currentProjectId).toBe(ep2.canvasId);
    expect(nativeMocks.updateEpisodeComposite).toHaveBeenCalledWith(expect.objectContaining({
      episodeId: ep1.id, contentPatch: expect.objectContaining({ script: '候选' }),
    }));
  });
});

// Keep import referenced so vitest module mocks stay aligned.
void nativeRepository;
