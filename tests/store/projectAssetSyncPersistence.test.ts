/**
 * projectAssetSyncPersistence — 回归测试：共享资产应用与项目保存屏障（原生单轨）。
 */
import { createStore } from 'zustand/vanilla';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppState } from '../../src/store/useAppStore';
import type { DramaAssetLibrary } from '../../src/types/dramaAssets';
import type { SharedAssetSyncCommitInput } from '../../src/services/indexedDb/sharedAssetSyncRepository';
import type { ProjectSaveData } from '../../src/services/storageService';
import type { NativeProjectAggregate } from '../../src/services/indexedDb/nativeProjectRepository';

const PROJECT_ID = 'p2-11111111-1111-4111-8111-111111111111';
const CANVAS_ID = 'c2-22222222-2222-4222-8222-222222222222';
const ROOT_REF = 'r2-33333333-3333-4333-8333-333333333333';

const mocks = vi.hoisted(() => ({
  saveNative: vi.fn(),
  createNative: vi.fn(),
  readContent: vi.fn(),
  prepareSync: vi.fn(),
  finalizeSync: vi.fn(),
  readWriteBlock: vi.fn(),
  serializeProjectRecord: vi.fn(),
  applySharedAssetSyncCommit: vi.fn(),
  captureSources: vi.fn(),
  aggregate: null as NativeProjectAggregate | null,
}));

vi.mock('../../src/services/fileService', () => ({
  isTauriEnv: () => false,
  setBaseDataDir: vi.fn(),
  syncAuthorizedDirectories: vi.fn(),
  registerNativeProjectFolders: vi.fn(),
  syncNativeAssetSearchRoots: vi.fn(async () => undefined),
  flushUndoTrashDirs: vi.fn(async () => undefined),
}));
vi.mock('../../src/services/storageService', () => ({
  serializeProjectRecord: mocks.serializeProjectRecord,
  restoreProjectRecord: async (record: unknown) => record,
}));
vi.mock('../../src/services/indexedDb/sharedAssetSyncRepository', () => ({
  applySharedAssetSyncCommit: mocks.applySharedAssetSyncCommit,
}));
vi.mock('../../src/services/indexedDb/nativeSharedAssetSources', () => ({
  captureNativeSharedAssetSources: mocks.captureSources,
}));
vi.mock('../../src/services/indexedDb/nativeSharedAssetSyncRepository', () => ({
  prepareNativeSharedAssetSync: mocks.prepareSync,
  finalizeNativeSharedAssetSync: mocks.finalizeSync,
}));
vi.mock('../../src/services/indexedDb/nativeProjectRepository', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/services/indexedDb/nativeProjectRepository')>(),
  createNativeProject: mocks.createNative,
  saveNativeProjectView: mocks.saveNative,
  readNativeProjectContent: mocks.readContent,
  readNativeProjectWriteBlock: mocks.readWriteBlock,
}));
vi.mock('../../src/services/projectModelRouter', () => ({
  listProjectCatalog: async () => mocks.aggregate ? [{
    dataModel: 'native' as const,
    project: mocks.aggregate.project,
    episodes: [],
    episodeIds: [],
    canvasIds: [CANVAS_ID],
  }] : [],
  resolveProjectModel: async () => mocks.aggregate
    ? { dataModel: 'native' as const, target: 'project' as const, aggregate: mocks.aggregate }
    : { dataModel: 'missing' as const },
}));
vi.mock('../../src/services/nativeProjectNavigation', () => ({
  readNativeProjectView: async () => {
    const aggregate = mocks.aggregate;
    if (!aggregate) return null;
    const { project, canvas, content } = aggregate;
    return {
      selection: {
        project, canvas, episodes: [], episode: null, changeRevision: 0,
        context: {
          projectId: project.id, projectEpoch: project.epoch, episodeId: null,
          canvasId: canvas!.id, canvasEpoch: canvas!.epoch, canvasRevision: canvas!.revision,
        },
      },
      content,
      episodeContent: null,
    };
  },
}));
vi.mock('../../src/services/projectSnapshotService', () => ({ captureCurrentCanvasSnapshot: vi.fn() }));
vi.mock('../../src/services/pollManager', () => ({ resumePendingTasks: vi.fn(), clearProjectTasks: vi.fn(), cancelNodePolling: vi.fn() }));
// 本用例独立组装 project slice，不应初始化全局 Store 或其他 slice。
vi.mock('../../src/store/useAppStore', () => ({ useAppStore: { getState: vi.fn() } }));

import { createProjectSlice } from '../../src/store/store.projects';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
const library = (): DramaAssetLibrary => ({ version: 2, characters: [], scenes: [], props: [] });

async function arrange() {
  const initialLibrary = library();
  const project = {
    id: PROJECT_ID, name: '项目', kind: 'standalone' as const, epoch: 1, createdAt: 1, updatedAt: 1,
    dataFolder: 'owner', storageRootRef: ROOT_REF, lastOpenedCanvasId: CANVAS_ID,
    storageBindings: [{ rootRef: ROOT_REF, folderName: 'owner', sourceRecordIds: [], source: 'project-managed' as const }],
  };
  const canvas = {
    id: CANVAS_ID, projectId: PROJECT_ID, episodeId: null, storageRootRef: ROOT_REF,
    nodes: [], edges: [], groups: [], epoch: 1, revision: 0, revisionScope: 'project' as const,
  };
  mocks.aggregate = {
    project, canvas, canvases: [canvas], episodes: [], episodeContents: [],
    content: { projectId: PROJECT_ID, dramaAssets: initialLibrary, revisions: { source: 0, script: 0, storyGraph: 0, assets: 0 } },
  };
  const store = createStore<AppState>()((...args) => ({
    ...createProjectSlice(...args),
    projects: [{
      id: CANVAS_ID, name: '项目', createdAt: 1, updatedAt: 1,
      nativeView: { projectId: PROJECT_ID, canvasId: CANVAS_ID, episodeId: null },
    }],
    currentProjectId: null, projectName: '', projectLoadStatus: 'ready', projectInitialized: true,
    canvasRevision: 0, globalCanvasRevision: 0,
    nodes: [], edges: [], groups: [], dramaAssets: initialLibrary, showToast: vi.fn(),
    repairNativeWorkConversationsOnFirstOpen: vi.fn(async () => undefined),
    syncAllDramaAssetImagesFromNodes: vi.fn(),
    loadConversationsForProject: vi.fn(async () => undefined),
    repairInterruptedForProject: vi.fn(async () => undefined),
    loadAgentTasksForProject: vi.fn(async () => undefined),
    loadProjectMemoriesForProject: vi.fn(async () => undefined),
  } as unknown as AppState));
  await store.getState().switchProject(CANVAS_ID);
  expect(store.getState().currentProjectId).toBe(CANVAS_ID);
  return store;
}

function commit(): SharedAssetSyncCommitInput {
  const binding = { ownerId: PROJECT_ID, connectionId: 'connection', connectionRevision: 'c1', libraryId: 'library', sharedProjectId: 'shared' };
  return {
    ownerId: PROJECT_ID, operationId: 'operation', mappings: [],
    operation: {
      ...binding, id: 'pending', operationId: 'operation', sharedAssetId: 'asset', kind: 'file', direction: 'download',
      mappingId: 'mapping', revisionId: 'r2', phase: 'applying', createdAt: 1, updatedAt: 1,
    },
  };
}

function holdApply() {
  const entered = deferred<SharedAssetSyncCommitInput>();
  const release = deferred<void>();
  mocks.applySharedAssetSyncCommit.mockImplementation(async (input: SharedAssetSyncCommitInput) => {
    entered.resolve(input);
    await release.promise;
    input.assertCurrent?.();
    return { alreadyApplied: false };
  });
  return { entered, release };
}

beforeEach(() => {
  vi.stubGlobal('window', { dispatchEvent: vi.fn() });
  vi.stubGlobal('CustomEvent', class TestCustomEvent { type: string; constructor(type: string) { this.type = type; } });
  for (const mock of Object.values(mocks)) if (typeof mock === 'function') mock.mockReset();
  mocks.aggregate = null;
  mocks.serializeProjectRecord.mockImplementation(async (record: ProjectSaveData) => record);
  mocks.captureSources.mockResolvedValue([]);
  mocks.readWriteBlock.mockResolvedValue(null);
  mocks.readContent.mockImplementation(async () => {
    if (!mocks.aggregate) return null;
    return {
      project: mocks.aggregate.project,
      content: structuredClone(mocks.aggregate.content),
      changeRevision: mocks.aggregate.canvas!.revision,
    };
  });
  mocks.saveNative.mockImplementation(async (input: {
    document: { nodes: unknown[]; edges: unknown[]; groups: unknown[] };
    shared?: { patch?: { dramaAssets?: DramaAssetLibrary } };
  }) => {
    const agg = mocks.aggregate!;
    const canvas = { ...agg.canvas!, ...input.document, revision: agg.canvas!.revision + 1 };
    const nextAssets = input.shared?.patch?.dramaAssets;
    const content = nextAssets
      ? { ...agg.content, dramaAssets: structuredClone(nextAssets), revisions: { ...agg.content.revisions, assets: agg.content.revisions.assets + 1 } }
      : agg.content;
    mocks.aggregate = { ...agg, canvas, canvases: [canvas], content };
    return { canvas, content, episodeContent: null, changeRevision: canvas.revision };
  });
  mocks.prepareSync.mockImplementation(async (input: { nextLibrary?: DramaAssetLibrary }) => ({
    kind: 'native-shared-sync', memberIds: [PROJECT_ID, CANVAS_ID], nextLibrary: input.nextLibrary,
  }));
  mocks.finalizeSync.mockImplementation(async (journal: { nextLibrary?: DramaAssetLibrary }) => {
    if (journal.nextLibrary && mocks.aggregate) {
      mocks.aggregate = {
        ...mocks.aggregate,
        content: {
          ...mocks.aggregate.content,
          dramaAssets: structuredClone(journal.nextLibrary),
          revisions: { ...mocks.aggregate.content.revisions, assets: mocks.aggregate.content.revisions.assets + 1 },
        },
      };
    }
    return journal;
  });
});

describe('共享资产应用与项目保存屏障', () => {
  it('等待旧保存结束，屏障内的新保存重新捕获已提交的库', async () => {
    const store = await arrange();
    const oldSave = deferred<unknown>();
    const defaultSave = mocks.saveNative.getMockImplementation()!;
    mocks.saveNative.mockImplementationOnce(async (input) => {
      await oldSave.promise;
      return defaultSave(input);
    });
    const first = store.getState().saveCurrentProjectSilent();
    await vi.waitFor(() => expect(mocks.saveNative).toHaveBeenCalledTimes(1));
    const expected = store.getState().dramaAssets;
    const next = { ...expected, lastViewedAt: 2 };
    const apply = holdApply();
    const downloading = store.getState().commitSharedAssetSyncDownload({
      ownerId: PROJECT_ID, originProjectId: CANVAS_ID,
      expectedLibrary: expected, nextLibrary: next, commit: commit(),
    });
    const queued = store.getState().saveCurrentProjectSilent();
    expect(mocks.applySharedAssetSyncCommit).not.toHaveBeenCalled();
    expect(mocks.saveNative).toHaveBeenCalledTimes(1);
    oldSave.resolve(undefined);
    await first;
    await apply.entered.promise;
    expect(mocks.saveNative).toHaveBeenCalledTimes(1);
    expect(store.getState().dramaAssets).toBe(expected);
    apply.release.resolve();
    await downloading;
    await queued;
    expect(store.getState().dramaAssets).toBe(next);
  });

  it('应用期间本地库被编辑时中止事务，随后保存本地编辑而非下载快照', async () => {
    const store = await arrange();
    const expected = store.getState().dramaAssets;
    const next = { ...expected, lastViewedAt: 2 };
    const apply = holdApply();
    const downloading = store.getState().commitSharedAssetSyncDownload({
      ownerId: PROJECT_ID, originProjectId: CANVAS_ID,
      expectedLibrary: expected, nextLibrary: next, commit: commit(),
    });
    const rejected = expect(downloading).rejects.toThrow();
    const input = await apply.entered.promise;
    const edited = { ...expected, lastViewedAt: 3 };
    store.setState({ dramaAssets: edited });
    expect(input.signal?.aborted).toBe(true);
    apply.release.resolve();
    await rejected;
    store.setState({ projectLoadStatus: 'ready' });
    await store.getState().saveCurrentProjectSilent();
    expect(store.getState().dramaAssets).toBe(edited);
    expect(mocks.saveNative).toHaveBeenLastCalledWith(
      expect.objectContaining({ shared: expect.objectContaining({ patch: expect.objectContaining({ dramaAssets: edited }) }) }),
      expect.anything(),
    );
  });

  it('切走后再切回也不接受旧应用结果，且释放保存屏障', async () => {
    const store = await arrange();
    const expected = store.getState().dramaAssets;
    const apply = holdApply();
    const downloading = store.getState().commitSharedAssetSyncDownload({
      ownerId: PROJECT_ID, originProjectId: CANVAS_ID,
      expectedLibrary: expected, nextLibrary: { ...expected, lastViewedAt: 2 }, commit: commit(),
    });
    const rejected = expect(downloading).rejects.toThrow();
    const input = await apply.entered.promise;
    store.setState({ currentProjectId: 'another' });
    store.setState({ currentProjectId: CANVAS_ID });
    expect(input.signal?.aborted).toBe(true);
    apply.release.resolve();
    await rejected;
    store.setState({ projectLoadStatus: 'ready' });
    await expect(store.getState().saveCurrentProjectSilent()).resolves.toBe(CANVAS_ID);
    expect(store.getState().dramaAssets).toBe(expected);
  });

  it('已应用操作只返回幂等结果，不再投影恢复请求中的旧快照', async () => {
    const store = await arrange();
    const current = store.getState().dramaAssets;
    mocks.applySharedAssetSyncCommit.mockResolvedValueOnce({ alreadyApplied: true });
    await expect(store.getState().commitSharedAssetSyncDownload({
      ownerId: PROJECT_ID, originProjectId: CANVAS_ID,
      expectedLibrary: current, nextLibrary: { ...current, lastViewedAt: 0 }, commit: commit(),
    })).resolves.toEqual({ alreadyApplied: true });
    expect(store.getState().dramaAssets).toBe(current);
  });
});
