import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { createStore } from 'zustand/vanilla';
import type { AppState } from '../../src/store/useAppStore';
import type { AppConfig, BaseNodeData } from '../../src/types';
import type { Node } from '@xyflow/react';
import type { CanvasContext } from '../../src/types/project';
// 应用由全局 Store 入口装配 slice；先按真实入口初始化，再构建下方独立事务夹具。
import { useAppStore } from '../../src/store/useAppStore';
import { createProjectSlice } from '../../src/store/store.projects';
import { createHistorySlice } from '../../src/store/store.history';
import { createNativeEpisode, createNativeProject, convertNativeProjectToSeries, listNativeProjectIdentities, readNativeProjectCapture, readNativeProjectSelection, saveNativeProjectView,
  EPISODE_CONTENTS, EXCHANGE, openNativeProjectDatabase, TRANSFER, transact, type NativeProjectAggregate } from '../../src/services/indexedDb/nativeProjectRepository';
import { prepareNativeMediaTask, recordNativeMediaSubmission, listNativeMediaTasks } from '../../src/services/indexedDb/nativeMediaTaskRepository';
import * as nativeDelivery from '../../src/services/indexedDb/nativeMediaDelivery';
import { readNativeOutputHistory } from '../../src/services/indexedDb/nativeOutputHistory';
import { sha256BytesHex } from '../../src/services/mediaDataUrl';
import { videoInputFingerprintMaterial } from '../../src/services/videoBatchPlanning';
import type { ProjectCatalogEntry } from '../../src/services/projectModelRouter';
import type { EpisodeRecord, ProjectRecord } from '../../src/types/project';
import { hydrateNativeProjectView, nativeEpisodeDisplayNumbers, projectNativeCatalogEntry } from '../../src/store/nativeProjectView';
import { registerNativeProjectFolders, syncNativeAssetSearchRoots } from '../../src/services/fileService';
import { listEpisodes, projectMemoryOwnerId, resolveOpenTargetId, seriesOwnerId } from '../../src/store/store.utils';
import { nativeCanvasMediaInputMaterial } from '../../src/services/ai/nativeMedia/nativeMediaInput';
import { retainNativeMediaOutputs } from '../../src/services/indexedDb/nativeMediaCollectionRepository';
import { restoreProjectRecord, serializeProjectRecord } from '../../src/services/storageService';
import { trackCanvasMediaImport } from '../../src/services/canvasDerivationGuard';

const nativeDisplayIo = vi.hoisted(() => ({ inspect: vi.fn(), assetUrl: vi.fn(), normalizeMedia: vi.fn(), readContent: vi.fn() }));
vi.mock('@tauri-apps/api/core', async (original) => ({ ...await original<typeof import('@tauri-apps/api/core')>(),
  invoke: async (command: string, input: unknown) => {
    if (command === 'inspect_project_archive_assets') return nativeDisplayIo.inspect(input);
    if (command === 'read_native_project_media') return nativeDisplayIo.readContent(input);
    throw new Error(`unexpected native fixture command: ${command}`);
  } }));
vi.mock('../../src/services/fs/generatedImageValidation', () => ({ verifyGeneratedImage: vi.fn(async () => {}) }));
vi.mock('../../src/services/fs/core', async (original) => ({ ...await original<typeof import('../../src/services/fs/core')>(),
  getProjectDataDir: vi.fn(async () => '/fixture/native'), getAssetUrlFromPath: nativeDisplayIo.assetUrl }));

// 仅替换本机 IO；Store action、串行保存队列与独立新库事务均使用真实实现。
vi.mock('../../src/services/fileService', async () => ({
  ...await vi.importActual<typeof import('../../src/services/fileService')>('../../src/services/fileService'),
  registerProjectFolders: vi.fn(), registerNativeProjectFolders: vi.fn(), syncNativeAssetSearchRoots: vi.fn(async () => {}),
  flushUndoTrashDirs: vi.fn(async () => {}),
}));
vi.mock('../../src/services/storageService', async () => ({
  ...await vi.importActual<typeof import('../../src/services/storageService')>('../../src/services/storageService'),
  normalizeProjectMediaNodes: nativeDisplayIo.normalizeMedia,
  serializeProjectRecord: vi.fn(async (record: import('../../src/services/storageService').ProjectSaveData) => ({ ...record,
    nodes: (record.nodes as Node<BaseNodeData>[]).map((node) => {
      if (!node.data.relativePath) return node;
      const data = { ...node.data };
      for (const key of ['imageUrl', 'videoUrl', 'audioUrl', 'output', 'sourceUrl', 'thumbnailUrl'] as const) {
        if (typeof data[key] === 'string' && data[key]) data[key] = data.relativePath;
      }
      delete data.filePath; return { ...node, data };
    }) })), restoreProjectRecord: vi.fn(async (record: unknown) => record),
}));
vi.mock('../../src/services/indexedDbService', async () => ({
  ...await vi.importActual<typeof import('../../src/services/indexedDbService')>('../../src/services/indexedDbService'),
  setLastActiveProjectId: vi.fn(async () => {}),
}));
vi.mock('../../src/services/projectModelRouter', async () => ({
  ...await vi.importActual<typeof import('../../src/services/projectModelRouter')>('../../src/services/projectModelRouter'),
  listProjectCatalog: async (): Promise<ProjectCatalogEntry[]> => (await listNativeProjectIdentities()).map((entry) => ({ dataModel: 'native', ...entry })),
}));
vi.mock('../../src/services/pollManager', async () => ({
  ...await vi.importActual<typeof import('../../src/services/pollManager')>('../../src/services/pollManager'),
  resumePendingTasks: vi.fn(async () => {}), getPendingTasksForProject: vi.fn(() => []),
}));

const root: ProjectRecord = { id: 'project', name: '作品', kind: 'series', createdAt: 1, updatedAt: 2, epoch: 1,
  dataFolder: 'folder', storageRootRef: 'root', storageBindings: [] };
const episode = (id: string, canvasId: string, orderRank: number): EpisodeRecord => ({ id, projectId: root.id, canvasId,
  name: id, orderRank, createdAt: 1, updatedAt: 2, epoch: 1, revision: 0,
  settingsPolicy: { mode: 'inherit' as const, overrides: {} } });

describe('新结构导航投影', () => {
  it('兼容缺省和重复集号，新增集号基于实际投影分配而不改已有记录', () => {
    const first = episode('episode-a', 'canvas-a', 0);
    const second = { ...episode('episode-b', 'canvas-b', 1), displayNo: 1 };
    const entry: Extract<ProjectCatalogEntry, { dataModel: 'native' }> = { dataModel: 'native', project: root,
      episodes: [second, first], episodeIds: [first.id, second.id], canvasIds: [first.canvasId, second.canvasId] };
    const view = projectNativeCatalogEntry(entry);
    expect(view.slice(1).map((item) => item.episodeNo)).toEqual([1, 2]);
    expect(nativeEpisodeDisplayNumbers([first, second])).toEqual([1, 2]);
    expect(nativeEpisodeDisplayNumbers([first, second]).reduce((max, number) => Math.max(max, number), 0) + 1).toBe(3);
    expect(first).not.toHaveProperty('displayNo');
    expect(second.displayNo).toBe(1);
    expect(nativeEpisodeDisplayNumbers([{ displayNo: 8 }, { displayNo: 1 }])).toEqual([8, 1]);
    expect(nativeEpisodeDisplayNumbers([{ displayNo: 1 }, {}, { displayNo: 2 }])).toEqual([1, 2, 3]);
    expect(nativeEpisodeDisplayNumbers([{}, { displayNo: 1 }, { displayNo: 2 }, { displayNo: 8 }])).toEqual([1, 3, 2, 8]);
    const reordered = projectNativeCatalogEntry({ ...entry, episodes: [{ ...first, orderRank: 1 }, { ...second, orderRank: 0 }] });
    expect(reordered.slice(1).map((item) => [item.id, item.episodeNo])).toEqual([['canvas-b', 1], ['canvas-a', 2]]);
    expect(nativeEpisodeDisplayNumbers([])).toEqual([]);
  });

  it('区分作品、分集和画布身份，并按分集顺序映射旧导航视图', () => {
    const entry: Extract<ProjectCatalogEntry, { dataModel: 'native' }> = { dataModel: 'native', project: root,
      episodes: [{ ...episode('episode-b', 'canvas-b', 1), displayNo: 1 }, { ...episode('episode-a', 'canvas-a', 0), displayNo: 8 }],
      episodeIds: ['episode-b', 'episode-a'], canvasIds: ['canvas-b', 'canvas-a'] };
    const view = projectNativeCatalogEntry(entry);
    expect(listEpisodes(view, root.id).map((item) => item.id)).toEqual(['canvas-a', 'canvas-b']);
    expect(resolveOpenTargetId(view, root.id)).toBe('canvas-a');
    expect(seriesOwnerId(view, 'canvas-a')).toBe(root.id);
    expect(view[1].episodeNo).toBe(8);
    expect(view[1].nativeView).toEqual({ projectId: root.id, episodeId: 'episode-a', canvasId: 'canvas-a', orderRank: 0, episodeRevision: 0 });
  });

  it('零集剧集只保留作品，不伪造画布或分集', () => {
    const view = projectNativeCatalogEntry({ dataModel: 'native', project: root, episodes: [], episodeIds: [], canvasIds: [] });
    expect(view).toHaveLength(1);
    expect(view[0].nativeView).toEqual({ projectId: root.id, episodeId: null, canvasId: null });
  });

  it('普通项目只投影真实主画布，关系缺失时停止', () => {
    const project = { ...root, kind: 'standalone' as const };
    const view = projectNativeCatalogEntry({ dataModel: 'native', project, episodes: [], episodeIds: [], canvasIds: ['canvas'] });
    expect(view[0]).toMatchObject({ id: 'canvas', nativeView: { projectId: root.id, episodeId: null, canvasId: 'canvas' } });
    expect(projectMemoryOwnerId(view, 'canvas')).toBe(root.id);
    expect(projectMemoryOwnerId([{ id: 'old', name: '旧项目', createdAt: 1, updatedAt: 1 }], 'old')).toBe('old');
    expect(() => projectNativeCatalogEntry({ dataModel: 'native', project, episodes: [], episodeIds: [], canvasIds: [] })).toThrow();
    expect(() => projectNativeCatalogEntry({ dataModel: 'native', project, episodes: [], episodeIds: ['orphan'], canvasIds: ['canvas'] })).toThrow();
  });

  it('只把已核验的共享正文和当前分集正文装入对应视图', () => {
    const current = episode('episode-a', 'canvas-a', 0);
    const entry: Extract<ProjectCatalogEntry, { dataModel: 'native' }> = { dataModel: 'native', project: root,
      episodes: [current], episodeIds: [current.id], canvasIds: [current.canvasId] };
    const canvas = { id: current.canvasId, projectId: root.id, episodeId: current.id, storageRootRef: 'root',
      nodes: [], edges: [], groups: [], epoch: 1, revision: 0, revisionScope: 'project' as const };
    const loaded = { selection: { project: root, episodes: [current], episode: current, canvas, changeRevision: 2,
      context: { projectId: root.id, projectEpoch: 1, episodeId: current.id, canvasId: canvas.id, canvasEpoch: 1, canvasRevision: 0 } },
      content: { projectId: root.id, script: '全剧正文', revisions: { source: 0, script: 1, storyGraph: 0, assets: 0 } },
      episodeContent: { episodeId: current.id, script: '本集正文', revision: 1, storageRootRef: 'root' } };
    const view = hydrateNativeProjectView(entry, loaded);
    expect(view[0].series?.script).toBe('全剧正文');
    expect(view[1].episodeScript).toBe('本集正文');
    expect(() => hydrateNativeProjectView(entry, { ...loaded, episodeContent: { ...loaded.episodeContent, episodeId: 'other' } })).toThrow();
    expect(() => hydrateNativeProjectView({ ...entry, project: { ...root, name: '已改名' } }, loaded)).toThrow();
  });
});

describe('新项目 Store 媒体投递与自动保存串行', () => {
  const projectId = 'p2-11111111-1111-4111-8111-111111111111';
  const canvasA = 'c2-22222222-2222-4222-8222-222222222222', canvasB = 'c2-33333333-3333-4333-8333-333333333333';
  const episodeA = 'e2-44444444-4444-4444-8444-444444444444', episodeB = 'e2-55555555-5555-4555-8555-555555555555';
  const mediaPath = `media/${'a'.repeat(64)}.mp4`;
  const mediaUrl = `asset://localhost/fixture/native/${mediaPath}`;
  const sourceNode = (): Node<BaseNodeData> => ({ id: 'video-node', type: 'ai-video', position: { x: 0, y: 0 }, data: {
    type: 'ai-video', label: '原视频', provider: 'volcengine', model: 'volcengine/doubao-seedance-2-5', prompt: '保留原请求', status: 'loading',
  } });
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory()); vi.stubGlobal('IDBKeyRange', IDBKeyRange); vi.stubGlobal('crypto', webcrypto);
    vi.stubGlobal('window', { dispatchEvent: vi.fn() });
    vi.stubGlobal('CustomEvent', class { type: string; constructor(type: string) { this.type = type; } });
    // 画布打开后的展示定时器不参与此夹具；fake-indexeddb 仍用真实异步调度。
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    nativeDisplayIo.inspect.mockReset().mockImplementation(async ({ selectedPaths }: { selectedPaths: string[] }) => selectedPaths.map((path) => ({
      path, bytes: 10, sha256: /[a-f0-9]{64}/.exec(path)![0],
    })));
    nativeDisplayIo.assetUrl.mockReset().mockImplementation(async (path: string) => `asset://localhost${path}`);
    nativeDisplayIo.normalizeMedia.mockReset().mockImplementation(async (_projectId: string, nodes: Node<BaseNodeData>[]) => nodes);
  });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  function fixtureStore(aggregate: NativeProjectAggregate) {
    const entry: Extract<ProjectCatalogEntry, { dataModel: 'native' }> = { dataModel: 'native', project: aggregate.project,
      episodes: aggregate.episodes, episodeIds: aggregate.episodes.map((episode) => episode.id), canvasIds: aggregate.canvases.map((canvas) => canvas.id) };
    // 项目与历史 slice 使用真实 action；未参与本夹具的其他 slice 仅提供下方最小替身。
    return createStore<AppState>()((set, get, api) => ({
      ...createProjectSlice(set, get, api), ...createHistorySlice(set, get, api),
      currentProjectId: null, projectLoadStatus: 'ready', projectInitialized: true, projects: projectNativeCatalogEntry(entry),
      nodes: [], edges: [], groups: [], selectedNodeIds: [], globalCanvasRevision: 0, canvasRevision: 0,
      config: { providers: {}, generalModels: [] } as unknown as AppConfig, workflows: [], customStyles: [], agentTasks: [],
      getCurrentRevision: () => get().canvasRevision,
      incrementRevision: () => {
        const current = get(), revision = current.canvasRevision + 1, context = current.projectExecutionContext;
        set({ canvasRevision: revision, globalCanvasRevision: current.globalCanvasRevision + 1,
          ...(context?.kind === 'canvas' ? { projectExecutionContext: { ...context, canvasRevision: revision } } : {}) });
        return revision;
      },
      showToast: vi.fn(), loadConversationsForProject: vi.fn(async () => {}), repairInterruptedForProject: vi.fn(async () => {}),
      repairNativeWorkConversationsOnFirstOpen: vi.fn(async () => {}),
      loadAgentTasksForProject: vi.fn(async () => {}), loadProjectMemoriesForProject: vi.fn(async () => {}),
      syncAllDramaAssetImagesFromNodes: vi.fn(), syncDramaAssetImageFromNode: vi.fn(),
    } as unknown as AppState));
  }
  async function fixture(source: 'ai-video' | 'comfy-video' | 'ai-image' | 'ai-animation' | 'ai-panorama' | 'ai-audio' = 'ai-video', music = false, lastViewedAt?: number) {
    const comfy = source === 'comfy-video', sourceType = comfy ? 'ai-video' : source;
    const initial = await createNativeProject({ projectId, name: '隔离剧集', kind: 'series' });
    const first = await createNativeEpisode({ projectId, expectedProjectEpoch: initial.project.epoch, episodeId: episodeA, canvasId: canvasA, name: '第一集' });
    const aggregate = await createNativeEpisode({ projectId, expectedProjectEpoch: first.project.epoch, episodeId: episodeB, canvasId: canvasB, name: '第二集' });
    await saveNativeProjectView({ projectId, expectedProjectEpoch: aggregate.project.epoch, canvasId: canvasA, episodeId: episodeA,
      expectedCanvasEpoch: 1, expectedCanvasRevision: 0, document: { nodes: [{ ...sourceNode(), type: sourceType, data: { ...sourceNode().data, type: sourceType,
        ...(music ? { provider: 'apimart', model: 'apimart/flowmusic', musicTitle: '上一首', musicLyrics: '旧歌词', musicClipId: 'old-clip' } : {}),
        ...(comfy ? { provider: 'comfyui', model: 'workflow/fixture', workflowId: 'fixture' } : {}) } }], edges: [], groups: [] } });
    const store = fixtureStore(aggregate);
    expect(await store.getState().switchProject(canvasA)).toBe(canvasA);
    const context = store.getState().projectExecutionContext;
    if (context?.kind !== 'canvas') throw new Error('fixture canvas unavailable');
    if (lastViewedAt !== undefined) {
      store.setState(({ dramaAssets }) => ({ dramaAssets: { ...dramaAssets, lastViewedAt } }));
      expect(await store.getState().saveCurrentProjectSilent()).toBe(canvasA);
    }
    const saved = await readNativeProjectCapture(projectId);
    const document = saved?.aggregate.canvases.find((canvas) => canvas.id === canvasA);
    if (!document) throw new Error('fixture document unavailable');
    const state = store.getState();
    const fingerprint = await sha256BytesHex(new TextEncoder().encode(
      nativeCanvasMediaInputMaterial(state.nodes[0], state, sourceType === 'ai-video' && !comfy ? 'video-input-v1' : 'media-input-v3'),
    ));
    const category = sourceType === 'ai-audio' ? 'audio' : sourceType === 'ai-video' ? 'video' : 'image';
    const prepared = await prepareNativeMediaTask({ context, operationId: crypto.randomUUID(), nodeId: 'video-node', providerConfigId: comfy ? 'comfyui' : music ? 'apimart' : 'volcengine',
      providerBase: 'https://provider.example/api/v3', category, sourceCanvasRevision: document.revision, inputFingerprint: fingerprint,
      ...(sourceType !== 'ai-video' ? { fingerprintScheme: 'media-input-v3', modelRef: music ? 'apimart/flowmusic' : 'volcengine/fixture',
        protocolDigest: 'b'.repeat(64), requestFingerprint: 'c'.repeat(64) } : {}),
      ...(comfy ? { submissionKind: 'async', fingerprintScheme: 'media-input-v3', modelRef: 'workflow/fixture',
        recovery: { kind: 'workflow', workflowId: 'fixture', digest: 'b'.repeat(64) },
        protocolDigest: 'b'.repeat(64), requestFingerprint: 'c'.repeat(64) } as const : {}),
      ...(music ? { submissionKind: 'async', recovery: { kind: 'builtin-audio', modelId: 'flowmusic', digest: 'b'.repeat(64) } } as const : {}) });
    const receipt = await recordNativeMediaSubmission(prepared.operationId, prepared.lease, { taskId: 'original-paid-task' });
    const originalHistory = { nodes: [], edges: [], groups: [] };
    const agent = { id: 'agent-active', projectId: canvasA, status: 'running' } as AppState['agentTasks'][number];
    store.setState({ history: [originalHistory], historyIndex: 0, agentTasks: [agent] });
    return { store, receipt, context: context as CanvasContext, originalHistory, agent };
  }

  async function putPendingUpdate(operationId: string, phase: 'media_publishing' | 'db_committed') {
    const database = (await openNativeProjectDatabase(false, {}))!;
    try {
      await transact(database, 'readwrite', {}, (tx) => new Promise<void>((resolve, reject) => {
        const write = tx.objectStore(TRANSFER).add({ id: operationId, projectId, targetProjectId: projectId, operationId,
          kind: 'project-model-import', mode: 'update-existing', phase, sequence: 1, updatedAt: 1 });
        write.onsuccess = () => resolve(); write.onerror = () => reject(write.error);
      }), [TRANSFER]);
    } finally { database.close(); }
  }

  async function lastCanvasFixture(folder = true) {
    const initial = await createNativeProject({ projectId, name: '复核导航', kind: 'series' });
    const first = await createNativeEpisode({ projectId, expectedProjectEpoch: initial.project.epoch,
      episodeId: episodeA, canvasId: canvasA, name: '第一集' });
    const aggregate = await createNativeEpisode({ projectId, expectedProjectEpoch: first.project.epoch,
      episodeId: episodeB, canvasId: canvasB, name: '第二集' });
    const store = fixtureStore(aggregate);
    const navigation = await import('../../src/services/nativeProjectNavigation');
    const loaded = (await navigation.readNativeProjectView(projectId, canvasB))!;
    const { selection } = loaded;
    selection.project = { ...selection.project, lastOpenedCanvasId: canvasA };
    const entry = { dataModel: 'native' as const, project: { ...selection.project, lastOpenedCanvasId: canvasB },
      episodes: structuredClone(selection.episodes), episodeIds: [episodeA, episodeB], canvasIds: [canvasA, canvasB] };
    const overview = {
      project: structuredClone(selection.project), episodes: structuredClone(selection.episodes).reverse(),
      canvases: structuredClone(aggregate.canvases).reverse(),
      meta: { projectId, changeRevision: selection.changeRevision, epoch: selection.project.epoch, schemaVersion: 2, appVersion: 'fixture' },
    };
    vi.spyOn(await import('../../src/services/projectModelRouter'), 'listProjectCatalog').mockResolvedValue([entry]);
    vi.spyOn(await import('../../src/services/projectStore/registryCache'), 'isRegisteredFolderProject')
      .mockImplementation((id) => folder && id === projectId);
    vi.spyOn(await import('../../src/services/indexedDb/nativeProjectRepository'), 'listNativeProjectPendingTransfers').mockResolvedValue([]);
    vi.spyOn(await import('../../src/services/projectStore/folderMediaRelocations'), 'projectFolderRelocations').mockResolvedValue(false);
    const read = vi.spyOn(navigation, 'readNativeProjectView').mockResolvedValue(loaded);
    const check = vi.spyOn(await import('../../src/services/projectStore/folderProjectRepository'), 'readFolderProjectOverview')
      .mockResolvedValue(overview);
    return { store, entry, overview, read, check };
  }

  it.each(['中断', '已接管', '成功'] as const)('从首页打开目录工程时只释放本次中断的连接（%s）', async (result) => {
    const { store, overview, check } = await lastCanvasFixture();
    const registry = await import('../../src/services/projectStore/registryCache');
    const repository = await import('../../src/services/projectStore/folderProjectRepository');
    vi.spyOn(registry, 'isFolderStoreEnabled').mockReturnValue(true);
    const close = vi.spyOn(repository, 'closeActiveFolderProject').mockResolvedValue();
    const restore = vi.spyOn(repository, 'activateRegisteredFolderProject');
    const controller = new AbortController();
    check.mockImplementationOnce(async () => {
      registry.setActiveFolderProjectId(result === '已接管' ? '其他工程' : projectId);
      if (result !== '成功') controller.abort();
      return overview;
    });
    try {
      await expect(store.getState().switchProject(canvasB, { signal: controller.signal }))
        .resolves.toBe(result === '成功' ? canvasB : undefined);
      expect(check).toHaveBeenCalledOnce();
      expect(restore).not.toHaveBeenCalled();
      if (result === '中断') expect(close).toHaveBeenCalledExactlyOnceWith(projectId);
      else expect(close).not.toHaveBeenCalled();
      expect(store.getState().currentProjectId).toBe(result === '成功' ? canvasB : null);
    } finally { registry.setActiveFolderProjectId(null); }
  });

  it('目录仅上次画布不同，复核目标作品一次后仍打开指定分集', async () => {
    const { store, entry, read, check } = await lastCanvasFixture();
    await expect(store.getState().switchProject(canvasB)).resolves.toBe(canvasB);
    expect(check).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledWith(projectId);
    expect(read).toHaveBeenCalledTimes(1);
    expect(entry.project.lastOpenedCanvasId).toBe(canvasB);
    expect(store.getState().projectExecutionContext).toMatchObject({ projectId, episodeId: episodeB, canvasId: canvasB });
  });

  it.each(['一致', '非目录', '工程字段', '过期画布越界', '分集变化'] as const)('上次画布复核不额外读取%s的目录', async (condition) => {
    const { store, entry, check } = await lastCanvasFixture(condition !== '非目录');
    if (condition === '一致') entry.project.lastOpenedCanvasId = canvasA;
    if (condition === '工程字段') entry.project.epoch++;
    if (condition === '过期画布越界') entry.project.lastOpenedCanvasId = '不属于本剧';
    if (condition === '分集变化') entry.episodes[0].name = '其他集名';
    await expect(store.getState().switchProject(canvasB)).resolves.toBe(condition === '一致' ? canvasB : undefined);
    expect(check).not.toHaveBeenCalled();
  });

  it.each(['取消切换', '缺失', '版本', '作品身份', '作品设置', '上次画布', '分集', '当前集归属', '其它集归属', '画布版本', '成员缺失', '成员重复'] as const)(
    '上次画布复核中遇到%s时保持原视图', async (change) => {
      const { store, check, overview } = await lastCanvasFixture();
      const controller = new AbortController();
      const canvas = overview.canvases.find((item) => item.id === canvasB)!;
      const other = overview.canvases.find((item) => item.id === canvasA)!;
      if (change === '取消切换') check.mockImplementationOnce(async () => { controller.abort(); return overview; });
      if (change === '缺失') check.mockResolvedValueOnce(null);
      if (change === '版本') overview.meta.changeRevision++;
      if (change === '作品身份') overview.meta.projectId = '其他作品';
      if (change === '作品设置') overview.project.name = '作品名已改';
      if (change === '上次画布') overview.project.lastOpenedCanvasId = canvasB;
      if (change === '分集') overview.episodes[0].name = '分集名已改';
      if (change === '当前集归属') canvas.episodeId = episodeA;
      if (change === '其它集归属') other.projectId = '其他作品';
      if (change === '画布版本') canvas.revision++;
      if (change === '成员缺失') overview.canvases = [canvas];
      if (change === '成员重复') overview.canvases = [canvas, canvas];
      await expect(store.getState().switchProject(canvasB, { signal: controller.signal })).resolves.toBeUndefined();
      expect(check).toHaveBeenCalledTimes(1);
      expect(store.getState().currentProjectId).toBeNull();
      expect(store.getState().loadConversationsForProject).not.toHaveBeenCalled();
    },
  );

  it('换集只构建目标作品的列表，同时重新核对其他作品的素材目录', async () => {
    const { store } = await fixture();
    const other = await createNativeProject({ name: '其他作品' });
    const projectList = vi.spyOn(await import('../../src/store/nativeProjectView'), 'projectNativeCatalogEntry');
    vi.mocked(registerNativeProjectFolders).mockClear();
    vi.mocked(syncNativeAssetSearchRoots).mockClear();

    await expect(store.getState().switchProject(canvasB)).resolves.toBe(canvasB);
    expect(new Set(projectList.mock.calls.map(([entry]) => entry.project.id))).toEqual(new Set([projectId]));
    expect(registerNativeProjectFolders).toHaveBeenCalledWith(expect.arrayContaining([
      { id: other.project.id, projectId: other.project.id },
    ]));
    expect(syncNativeAssetSearchRoots).toHaveBeenCalledWith(expect.arrayContaining([projectId, other.project.id]));
  });

  it('重开待收尾作品时进入只读，干净画布可以切换且不会发起保存', async () => {
    const initial = await createNativeProject({ projectId, canvasId: canvasA, name: '待收尾' });
    const other = await createNativeProject({ canvasId: canvasB, name: '其他作品' });
    await putPendingUpdate(crypto.randomUUID(), 'db_committed');
    const store = fixtureStore(initial);
    await store.getState().refreshProjectCatalog();
    expect(await store.getState().switchProject(canvasA)).toBe(canvasA);
    expect(store.getState()).toMatchObject({ projectLoadStatus: 'readonly', projectExecutionContext: null,
      nativeProjectWriteBlock: { projectId, phase: 'db_committed' } });
    expect(store.getState().hasUnsavedNativeProjectWriteBlock()).toBe(false);
    await expect(store.getState().saveCurrentProjectSilent()).resolves.toBeUndefined();
    expect(store.getState().autoSaveFailure).toBeNull();
    expect(await store.getState().switchProject(canvasB)).toBe(other.canvas!.id);
    expect(store.getState()).toMatchObject({ projectLoadStatus: 'ready', nativeProjectWriteBlock: null });
    expect((await readNativeProjectCapture(projectId))?.changeRevision).toBe(0);
  });

  it('首次遇到持久更新守卫时保留未保存编辑，撤销原操作后才重新开放写入', async () => {
    const initial = await createNativeProject({ projectId, canvasId: canvasA, name: '待处理' });
    await createNativeProject({ canvasId: canvasB, name: '其他作品' });
    const store = fixtureStore(initial);
    await store.getState().refreshProjectCatalog();
    expect(await store.getState().switchProject(canvasA)).toBe(canvasA);
    const draft = { ...sourceNode(), data: { ...sourceNode().data, status: 'idle' as const, label: '未保存编辑' } };
    store.setState({ nodes: [draft] });
    const operationId = crypto.randomUUID();
    await putPendingUpdate(operationId, 'media_publishing');
    await expect(store.getState().saveCurrentProjectSilent()).resolves.toBeUndefined();
    expect(store.getState()).toMatchObject({ projectLoadStatus: 'readonly', nativeProjectWriteBlock: { operationId } });
    expect(store.getState().hasUnsavedNativeProjectWriteBlock()).toBe(true);
    await expect(store.getState().switchProject(canvasB)).resolves.toBeUndefined();
    await expect(store.getState().settleProjectTransfer(projectId, operationId, 'continue')).rejects.toThrow('未保存');
    expect(store.getState().nodes).toEqual([draft]);
    await store.getState().settleProjectTransfer(projectId, operationId, 'abandon');
    expect(store.getState()).toMatchObject({ projectLoadStatus: 'ready', nativeProjectWriteBlock: null, nodes: [draft] });
    await expect(store.getState().saveCurrentProjectSilent()).resolves.toBe(canvasA);
    expect((await readNativeProjectCapture(projectId))?.aggregate.canvas?.nodes).toEqual([draft]);
  });

  it('素材尚未回填时保留当前画布，回填后切换会保存素材关联', async () => {
    const initial = await createNativeProject({ projectId, canvasId: canvasA, name: '当前作品' });
    await createNativeProject({ canvasId: canvasB, name: '其他作品' });
    const store = fixtureStore(initial);
    await store.getState().refreshProjectCatalog();
    expect(await store.getState().switchProject(canvasA)).toBe(canvasA);
    const placeholder = sourceNode();
    store.setState({ nodes: [placeholder] });
    let complete!: () => void;
    const pending = trackCanvasMediaImport(canvasA, new Promise<void>((resolve) => { complete = resolve; }), placeholder.id);
    try {
      await expect(store.getState().switchProject(canvasB)).resolves.toBeUndefined();
      await expect(store.getState().createProject('新项目')).resolves.toBeUndefined();
      await expect(store.getState().returnToStartPage()).resolves.toBe(false);
      expect(store.getState().currentProjectId).toBe(canvasA);
      expect((await readNativeProjectCapture(projectId))?.aggregate.canvas?.nodes).toEqual([]);
      store.setState({ nodes: [{ ...placeholder, data: { ...placeholder.data, status: 'success', videoUrl: 'clip.mp4', relativePath: 'clip.mp4' } }] });
    } finally { complete(); await pending; }
    await expect(store.getState().switchProject(canvasB)).resolves.toBe(canvasB);
    expect((await readNativeProjectCapture(projectId))?.aggregate.canvas?.nodes).toMatchObject([
      { id: placeholder.id, data: { status: 'success', videoUrl: 'clip.mp4', relativePath: 'clip.mp4' } },
    ]);
  });

  it('有在途媒体任务时仍能保存普通项目剧本和助手文本模型，保留原任务租约', async () => {
    const initial = await createNativeProject({ projectId, canvasId: canvasA, name: '当前作品' });
    const { canvas } = await saveNativeProjectView({ projectId, expectedProjectEpoch: initial.project.epoch, canvasId: canvasA,
      episodeId: null, expectedCanvasEpoch: initial.canvas!.epoch, expectedCanvasRevision: initial.canvas!.revision,
      document: { nodes: [sourceNode()], edges: [], groups: [] } });
    const store = fixtureStore(initial);
    expect(await store.getState().switchProject(canvasA)).toBe(canvasA);
    const { projectExecutionContext: context, nodes } = store.getState();
    if (context?.kind !== 'canvas') throw new Error('fixture canvas unavailable');
    const inputFingerprint = await sha256BytesHex(new TextEncoder().encode(videoInputFingerprintMaterial(nodes[0], store.getState())));
    const pending = await prepareNativeMediaTask({ context, operationId: crypto.randomUUID(), nodeId: 'video-node', providerConfigId: 'volcengine',
      providerBase: 'https://provider.example/api/v3', category: 'video', sourceCanvasRevision: canvas.revision, inputFingerprint });
    const receipt = await recordNativeMediaSubmission(pending.operationId, pending.lease, { taskId: 'original-paid-task' });
    await expect(store.getState().updateSeriesInfo({ script: '粘贴的全剧正文' }, { expectedSeriesId: canvasA, expectedScript: '' })).resolves.toBe(true);
    await expect(store.getState().updateProjectSettings({ defaultModels: { text: 'general/writer' } })).resolves.toBe(true);
    await expect(store.getState().updateSeriesInfo({ script: '过期草稿' }, { expectedSeriesId: canvasA, expectedScript: '' })).resolves.toBe(false);

    expect(store.getState().projectExecutionContext).toBe(context);
    expect(store.getState().nodes).toBe(nodes);
    const persisted = (await readNativeProjectCapture(projectId))!.aggregate;
    expect(persisted.project).toMatchObject({ kind: 'standalone', epoch: initial.project.epoch, defaultSettings: { defaultModels: { text: 'general/writer' } } });
    expect(persisted.canvas).toEqual(canvas);
    expect(persisted.content.script).toBe('粘贴的全剧正文');
    expect(await listNativeMediaTasks(projectId)).toContainEqual(receipt);
    await expect(convertNativeProjectToSeries({ projectId, expectedProjectEpoch: persisted.project.epoch,
      expectedCanvasId: canvasA, expectedCanvasEpoch: canvas.epoch, expectedCanvasRevision: canvas.revision,
      expectedStandaloneRevision: 0, episodeId: episodeA, name: '第一集' })).rejects.toThrow('project-media-task-pending');

    const reopened = fixtureStore(persisted);
    expect(await reopened.getState().switchProject(canvasA)).toBe(canvasA);
    expect(reopened.getState().projects.find((item) => item.id === canvasA)?.series?.script).toBe('粘贴的全剧正文');
  });

  it.each(['standalone', 'existing-conflict'] as const)('Store 实际新增分集处理 %s 集号并保留原数据', async (scenario) => {
    const initial = await createNativeProject({ projectId, canvasId: canvasA, name: '隔离作品' });
    let aggregate = initial;
    if (scenario === 'existing-conflict') {
      const converted = await convertNativeProjectToSeries({ projectId, expectedProjectEpoch: initial.project.epoch,
        expectedCanvasId: canvasA, expectedCanvasEpoch: initial.canvas!.epoch, expectedCanvasRevision: initial.canvas!.revision,
        expectedStandaloneRevision: 0, episodeId: episodeA, name: '原首集' });
      aggregate = await createNativeEpisode({ projectId, expectedProjectEpoch: converted.project.epoch,
        episodeId: episodeB, canvasId: canvasB, displayNo: 1, name: '历史重复号' });
    }
    const store = fixtureStore(aggregate);
    expect(await store.getState().switchProject(canvasA)).toBe(canvasA);
    const added = await store.getState().addEpisodes([{ name: '新分集', outline: ' 新分集大纲 ' },
      { name: '次项失败', outline: 42 as unknown as string }, { name: '不再提交', outline: '尚未创建' }]);
    expect(added).toHaveLength(1);
    const persisted = (await readNativeProjectCapture(projectId))!.aggregate;
    const first = persisted.episodes.find((episode) => episode.canvasId === canvasA)!;
    const created = persisted.episodes.find((episode) => episode.canvasId === added[0])!;
    expect(persisted.episodes.map((episode) => episode.name)).not.toContain('次项失败');
    expect(persisted.episodes.map((episode) => episode.name)).not.toContain('不再提交');
    expect(persisted.episodeContents.find((body) => body.episodeId === created.id)).toMatchObject({ revision: 0, outline: '新分集大纲' });
    expect(first.displayNo).toBeUndefined();
    expect(created.displayNo).toBe(scenario === 'standalone' ? 2 : 3);
    if (scenario === 'existing-conflict') expect(persisted.episodes.find((episode) => episode.id === episodeB)?.displayNo).toBe(1);
    const view = store.getState().projects.filter((item) => item.parentId === projectId);
    expect(view.find((item) => item.id === canvasA)?.episodeNo).toBe(1);
    expect(view.find((item) => item.id === added[0])?.episodeNo).toBe(scenario === 'standalone' ? 2 : 3);
  });

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => { resolve = done; });
    return { promise, resolve };
  }

  it.each(['切集', '新增', '重排', '作品改名', '删除他集'] as const)('%s 准备重载时的迟到编辑仍留在原画布且可以保存', async (operation) => {
    const initial = await createNativeProject({ projectId, name: '隔离剧集', kind: 'series' });
    const first = await createNativeEpisode({ projectId, expectedProjectEpoch: initial.project.epoch, episodeId: episodeA, canvasId: canvasA, name: '第一集' });
    const aggregate = await createNativeEpisode({ projectId, expectedProjectEpoch: first.project.epoch, episodeId: episodeB, canvasId: canvasB, name: '第二集' });
    const store = fixtureStore(aggregate);
    await expect(store.getState().switchProject(canvasA)).resolves.toBe(canvasA);
    const entered = deferred<void>(), release = deferred<void>();
    vi.mocked(restoreProjectRecord).mockImplementationOnce(async (record) => {
      entered.resolve();
      await release.promise;
      return record;
    });
    const actions = store.getState();
    const operations = {
      切集: () => actions.switchProject(canvasB),
      新增: () => actions.addEpisodes([{ name: '新集' }]),
      重排: () => actions.moveEpisode(canvasA, 1),
      作品改名: () => actions.renameProject(projectId, '作品新名称'),
      删除他集: () => actions.deleteProject(canvasB),
    };
    const task = operations[operation]();
    await entered.promise;
    const lateNode = { ...sourceNode(), data: { ...sourceNode().data, prompt: '等待期间的新编辑' } };
    store.setState({ nodes: [lateNode] });
    release.resolve();
    const result = await task;
    if (operation === '切集' || operation === '删除他集') expect(result).toBeUndefined();
    else if (operation === '新增') expect(result).toHaveLength(1);
    else expect(result).toBe(true);

    expect(store.getState()).toMatchObject({ currentProjectId: canvasA, nodes: [lateNode], switchingProjectName: null, projectLoadStatus: 'ready' });
    await expect(store.getState().saveCurrentProjectSilent()).resolves.toBe(canvasA);
    const persisted = (await readNativeProjectCapture(projectId))!.aggregate;
    expect(persisted.canvases.find((canvas) => canvas.id === canvasA)?.nodes).toEqual([lateNode]);
    expect(persisted.canvases.find((canvas) => canvas.id === canvasB)?.nodes).toEqual(operation === '删除他集' ? undefined : []);
    if (operation === '作品改名') expect(persisted.project.name).toBe('作品新名称');
    if (operation === '切集') await expect(store.getState().switchProject(canvasB)).resolves.toBe(canvasB);
  });

  it.each(['分集改名', '删除他集', '删除当前集', '删除整项目'] as const)('%s 核对前置保存实际提交的画布版本', async (operation) => {
    const initial = await createNativeProject({ projectId, name: '隔离剧集', kind: 'series' });
    const first = await createNativeEpisode({ projectId, expectedProjectEpoch: initial.project.epoch, episodeId: episodeA, canvasId: canvasA, name: '第一集' });
    const aggregate = await createNativeEpisode({ projectId, expectedProjectEpoch: first.project.epoch, episodeId: episodeB, canvasId: canvasB, name: '第二集' });
    const store = fixtureStore(aggregate);
    await expect(store.getState().switchProject(canvasA)).resolves.toBe(canvasA);
    const entered = deferred<void>(), release = deferred<void>();
    vi.mocked(serializeProjectRecord).mockImplementationOnce(async (record) => { entered.resolve(); await release.promise; return record; });
    const actions = store.getState();
    const deleteTargets = { 删除他集: canvasB, 删除当前集: canvasA, 删除整项目: projectId };
    const task = operation === '分集改名' ? actions.renameProject(canvasA, '本集新名称')
      : actions.deleteProject(deleteTargets[operation]);
    await entered.promise;
    const lateNode = { ...sourceNode(), data: { ...sourceNode().data, prompt: '保存期间的新编辑' } };
    store.setState({ nodes: [lateNode] });
    release.resolve();
    await task;

    expect(store.getState()).toMatchObject({ currentProjectId: canvasA, nodes: [lateNode], switchingProjectName: null, projectLoadStatus: 'ready' });
    await expect(store.getState().saveCurrentProjectSilent()).resolves.toBe(canvasA);
    const persisted = (await readNativeProjectCapture(projectId))!.aggregate;
    expect(persisted.canvases.find((canvas) => canvas.id === canvasA)?.nodes).toEqual([lateNode]);
    expect(persisted.episodes.find((episode) => episode.id === episodeA)?.name).toBe(operation === '分集改名' ? '本集新名称' : '第一集');
    expect(persisted.canvases.some((canvas) => canvas.id === canvasB)).toBe(operation !== '删除他集');
  });

  function pauseBeforeDatabaseCommit() {
    const gate = deferred<void>(), entered = deferred<AbortSignal>();
    const actual = nativeDelivery.commitNativeMediaDelivery;
    vi.spyOn(nativeDelivery, 'commitNativeMediaDelivery').mockImplementation(async (input, options) => {
      if (!options?.signal) throw new Error('fixture expects cancellable delivery');
      entered.resolve(options.signal); await gate.promise;
      return actual(input, options);
    });
    return { gate, entered };
  }
  function pauseAfterDatabaseCommit() {
    const gate = deferred<void>(), entered = deferred<void>();
    const actual = nativeDelivery.commitNativeMediaDelivery;
    vi.spyOn(nativeDelivery, 'commitNativeMediaDelivery').mockImplementation(async (input, options) => {
      const result = await actual(input, options);
      entered.resolve(undefined); await gate.promise;
      return result;
    });
    return { gate, entered };
  }

  it('生成前只规范化目标与本轮引用，回补媒体身份但保留运行态、标签、位置与历史', async () => {
    const { store, context } = await fixture('ai-image');
    const target = { ...store.getState().nodes[0], data: { ...store.getState().nodes[0].data,
      prompt: '@{source:参考图}', imageUrl: 'asset://localhost/fixture/native/old.png', filePath: '/fixture/native/old.png',
      outpaintInput: { url: 'data:image/png;base64,cGFk', width: 1024, height: 768 } } };
    const source: Node<BaseNodeData> = { id: 'source', type: 'ai-image', position: { x: 20, y: 30 }, data: {
      type: 'ai-image', label: '参考图', status: 'success', imageUrl: 'asset://localhost/fixture/native/ref.png', filePath: '/fixture/native/ref.png',
    } };
    const unrelated: Node<BaseNodeData> = { ...source, id: 'unrelated' };
    store.setState({ nodes: [target, source, unrelated], edges: [{ id: 'reference', source: source.id, target: target.id }] });
    const { history, historyIndex } = store.getState();
    const gate = deferred<Node<BaseNodeData>[]>(); nativeDisplayIo.normalizeMedia.mockReturnValueOnce(gate.promise);
    const preparing = store.getState().normalizeNativeMediaGenerationInputs(target.id);
    expect(nativeDisplayIo.normalizeMedia).toHaveBeenCalledWith(context.canvasId, [target, source]);
    store.setState({ nodes: store.getState().nodes.map((node) => node.id === target.id ? {
      ...node, selected: true, position: { x: 35, y: 45 }, data: { ...node.data, label: '准备期间的新标签', status: 'idle' },
    } : node) });
    gate.resolve([target, source].map((node) => ({ ...node, data: { ...node.data,
      assetId: `asset-${node.id}`, relativePath: node.id === source.id ? 'ref.png' : 'old.png',
      ...(node.id === target.id ? { outpaintInput: { ...target.data.outpaintInput,
        url: 'asset://localhost/fixture/native/padding.png', assetId: 'padding', relativePath: 'padding.png' } } : {}),
    } })));
    const { targetPatch, nodePatches } = await preparing;
    expect(store.getState().nodes[0]).toMatchObject({ selected: true, position: { x: 35, y: 45 }, data: {
      label: '准备期间的新标签', status: 'idle', prompt: target.data.prompt, assetId: `asset-${target.id}`, relativePath: 'old.png',
    } });
    expect(store.getState().nodes[1].data).toMatchObject({ assetId: 'asset-source', relativePath: 'ref.png', imageUrl: source.data.imageUrl });
    expect(store.getState().nodes[2]).toBe(unrelated);
    expect(store.getState().nodes[0].data.outpaintInput).toEqual({
      url: 'asset://localhost/fixture/native/padding.png', assetId: 'padding', relativePath: 'padding.png', width: 1024, height: 768,
    });
    expect(targetPatch.outpaintInput).toEqual(store.getState().nodes[0].data.outpaintInput);
    expect(nodePatches.get(target.id)?.outpaintInput).toEqual(targetPatch.outpaintInput);
    expect(store.getState().history).toBe(history); expect(store.getState().historyIndex).toBe(historyIndex);
    expect((await listNativeMediaTasks(projectId))[0].status).toBe('submitted');
  });

  it.each(['prompt', 'media', 'outpaint', 'source-media', 'source-input', 'switch', 'revision'] as const)('身份规范化期间%s变化时不覆盖真实编辑或回写另一画布', async (change) => {
    const { store } = await fixture('ai-image');
    const target = { ...store.getState().nodes[0], data: { ...store.getState().nodes[0].data,
      prompt: '@{source:参考图}', imageUrl: 'asset://localhost/fixture/native/original.png', filePath: '/fixture/native/original.png' } };
    const source: Node<BaseNodeData> = { id: 'source', type: 'ai-image', position: { x: 20, y: 30 }, data: {
      type: 'ai-image', label: '参考图', imageUrl: 'asset://localhost/fixture/native/source.png', filePath: '/fixture/native/source.png',
    } };
    store.setState({ nodes: [target, source], edges: [{ id: 'reference', source: source.id, target: target.id }] });
    const gate = deferred<Node<BaseNodeData>[]>(); nativeDisplayIo.normalizeMedia.mockReturnValueOnce(gate.promise);
    const pending = store.getState().normalizeNativeMediaGenerationInputs(target.id);
    if (change === 'prompt' || change === 'media' || change === 'outpaint') store.setState({ nodes: [{ ...target, data: { ...target.data,
      ...(change === 'prompt' ? { prompt: '用户的新提示词' } : change === 'media' ? { imageUrl: 'asset://localhost/fixture/native/replaced.png' }
        : { outpaintInput: { url: 'data:image/png;base64,bmV3', width: 2048, height: 1024 } }),
    } }, source] });
    else if (change === 'source-media' || change === 'source-input') store.setState({ nodes: [target, { ...source, data: { ...source.data,
      ...(change === 'source-media' ? { imageUrl: 'asset://localhost/fixture/native/replaced-ref.png' } : { workflowInputs: { changed: '用户修改' } }),
    } }] });
    else if (change === 'switch') store.setState({ currentProjectId: canvasB });
    else store.getState().incrementRevision();
    const latestNodes = store.getState().nodes;
    gate.resolve([{ ...target, data: { ...target.data, assetId: 'asset-prepared', relativePath: 'original.png' } }]);
    await expect(pending).rejects.toThrow(/变化/);
    expect(store.getState().nodes).toBe(latestNodes);
    expect(store.getState().nodes[0].data.assetId).toBeUndefined();
  });

  it('媒体短准备占用既有保存队列，同输入自动保存等待POST前释放且每次准备独立推进版本', async () => {
    const { store, context } = await fixture();
    const before = (await readNativeProjectCapture(projectId))!.aggregate.canvases.find((item) => item.id === canvasA)!;
    const preparation = await store.getState().beginNativeMediaSubmissionPreparation(context);
    expect(preparation.canvasRevision).toBe(before.revision + 1); preparation.assertCurrent();
    let completed = false;
    const queuedSave = store.getState().saveCurrentProjectSilent().then((id) => { completed = true; return id; });
    const held = (await readNativeProjectCapture(projectId))!.aggregate.canvases.find((item) => item.id === canvasA)!;
    expect(held.revision).toBe(preparation.canvasRevision); expect(completed).toBe(false);
    preparation.release(); preparation.release();
    expect(await queuedSave).toBe(canvasA); expect(() => preparation.assertCurrent()).toThrow('已释放');
    const after = (await readNativeProjectCapture(projectId))!.aggregate.canvases.find((item) => item.id === canvasA)!;
    expect(after.revision).toBe(preparation.canvasRevision + 1);
    const second = await store.getState().beginNativeMediaSubmissionPreparation(context);
    try { expect(second.canvasRevision).toBe(after.revision + 1); second.assertCurrent(); }
    finally { second.release(); }
    expect(store.getState().nodes).toEqual(before.nodes);
  });

  it('准备屏障不放宽原输入或runtime守卫，异常后释放仍允许原保存队列继续', async () => {
    const { store, receipt, context } = await fixture();
    const preparation = await store.getState().beginNativeMediaSubmissionPreparation(context);
    const { assertNativeVideoSubmissionInput } = await import('../../src/services/ai/nativeMedia/nativeVideoSubmission');
    vi.spyOn(useAppStore, 'getState').mockImplementation(() => store.getState());
    const original = store.getState().nodes;
    try {
      store.setState({ nodes: original.map((node) => ({ ...node, data: { ...node.data, prompt: '准备期间的新输入' } })) });
      await expect(assertNativeVideoSubmissionInput(receipt, context)).rejects.toThrow('输入');
      store.setState({ projectExecutionContext: { ...context, runtimeEpoch: 'other-runtime' } });
      expect(() => preparation.assertCurrent()).toThrow('上下文');
    } finally {
      store.setState({ nodes: original, projectExecutionContext: context }); preparation.release();
    }
    expect(await store.getState().saveCurrentProjectSilent()).toBe(canvasA);
  });

  it('活动 Agent 和 loading 视频可以交付，保留运行上下文和既有历史，只追加一次快照', async () => {
    const { store, receipt, context, originalHistory, agent } = await fixture();
    const revision = store.getState().getCurrentRevision();
    await store.getState().commitNativeMediaResult(receipt, mediaPath, context);
    const state = store.getState();
    expect(state.projectExecutionContext).toMatchObject({ runtimeEpoch: context.runtimeEpoch, canvasId: canvasA, episodeId: episodeA, projectEpoch: context.projectEpoch });
    expect(state.getCurrentRevision()).toBe(revision + 1);
    expect(state.agentTasks).toEqual([agent]); expect(state.agentTasks[0]).toBe(agent);
    expect(state.history).toHaveLength(2); expect(state.history[0]).toBe(originalHistory); expect(state.historyIndex).toBe(1);
    expect(state.nodes[0].data).toMatchObject({ status: 'success', relativePath: mediaPath, videoUrl: mediaUrl });
    expect((await listNativeMediaTasks(projectId))[0]).toMatchObject({ status: 'delivered', remoteTaskId: 'original-paid-task', resultRelativePath: mediaPath });
  });

  it('第二集正文缺失时，第一集的节点、原任务回执和原始生成记录仍能一起落库', async () => {
    const { store, receipt, context } = await fixture();
    const db = (await openNativeProjectDatabase(false, {}))!;
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(EPISODE_CONTENTS, 'readwrite');
        tx.objectStore(EPISODE_CONTENTS).delete(episodeB);
        tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error);
      });
    } finally { db.close(); }

    await store.getState().commitNativeMediaResult(receipt, mediaPath, context);
    expect(store.getState().nodes[0].data).toMatchObject({ status: 'success', videoUrl: mediaUrl });
    const saved = await readNativeProjectSelection(projectId, canvasA);
    expect(saved?.canvas?.nodes).toMatchObject([{ id: receipt.nodeId, data: { status: 'success', videoUrl: mediaPath } }]);
    expect(await listNativeMediaTasks(projectId)).toMatchObject([{ status: 'delivered', remoteTaskId: receipt.remoteTaskId, resultRelativePath: mediaPath }]);
    expect(await readNativeOutputHistory(canvasA)).toMatchObject([{ entry: {
      nodeId: receipt.nodeId, projectId: canvasA, prompt: '保留原请求', output: mediaPath,
    } }]);
    expect(await readNativeOutputHistory(canvasB)).toEqual([]);
  });

  it.each(['ai-image', 'ai-video', 'ai-audio', 'ai-animation', 'ai-panorama'] as const)('%s的完整混合候选即使通用恢复隐藏展示字段，也按本回执原根SHA回填所有结果', async (sourceType) => {
    const { store, receipt, context } = await fixture(sourceType);
    const categories = [receipt.category, ...(['image', 'video', 'audio'] as const).filter((kind) => kind !== receipt.category)];
    const files = categories.map((category, ordinal) => {
      const sha256 = String.fromCharCode(100 + ordinal).repeat(64);
      return { category, relativePath: category === 'image' ? `imports/retained-${sha256}/${sha256}.png` : `media/${sha256}.${category === 'video' ? 'mp4' : 'wav'}`, bytes: 10, sha256 };
    });
    const retained = await retainNativeMediaOutputs(receipt, files);
    const storage = await import('../../src/services/storageService');
    vi.mocked(storage.restoreProjectRecord).mockImplementationOnce(async (record) => ({ ...record,
      nodes: (record.nodes as Node<BaseNodeData>[]).map((node) => ({ ...node, data: { ...node.data,
        imageUrl: undefined, videoUrl: undefined, audioUrl: undefined, output: undefined, sourceUrl: undefined, thumbnailUrl: undefined,
        __nativeUnavailableMediaFields: ['imageUrl', 'videoUrl', 'audioUrl', 'output'] } })) }));
    await store.getState().commitNativeMediaResult(retained, files[0].relativePath, context);
    const displayed = store.getState().nodes;
    expect(displayed).toHaveLength(files.length);
    for (const [ordinal, file] of files.entries()) {
      const node = displayed[ordinal], mediaKey = file.category === 'image' ? 'imageUrl' : file.category === 'video' ? 'videoUrl' : 'audioUrl';
      expect(node.data).toMatchObject({ status: 'success', relativePath: file.relativePath, [mediaKey]: `asset://localhost/fixture/native/${file.relativePath}`,
        output: `asset://localhost/fixture/native/${file.relativePath}`, filePath: `/fixture/native/${file.relativePath}` });
      expect(node.data.__nativeUnavailableMediaFields).toBeUndefined();
    }
    const saved = (await readNativeProjectCapture(projectId))!.aggregate.canvases.find((canvas) => canvas.id === canvasA)!;
    for (const [ordinal, file] of files.entries()) expect((saved.nodes[ordinal] as Node<BaseNodeData>).data).toMatchObject({ relativePath: file.relativePath, output: file.relativePath });
    expect((await listNativeMediaTasks(projectId))[0]).toMatchObject({ status: 'delivered', localResults: files });
  });

  it.each(['progress', 'prompt', 'replace', 'move'] as const)('图片交付只容许其他节点的进度变化 %s', async change => {
    const { store, context, receipt } = await fixture('ai-image');
    const sha256 = 'd'.repeat(64);
    const file = { category: 'image' as const, relativePath: `media/${sha256}.png`, sha256, bytes: 10 };
    const retained = await retainNativeMediaOutputs(receipt, [file]);
    const other = { ...sourceNode(), id: 'neighbor' };
    store.setState(({ nodes }) => ({ nodes: [...nodes, other] }));
    const paused = pauseBeforeDatabaseCommit();
    const delivery = store.getState().commitNativeMediaResult(retained, file.relativePath, context);
    await Promise.race([paused.entered.promise, delivery.then(() => { throw new Error('expected pending delivery'); })]);
    store.setState(({ nodes }) => ({ nodes: nodes.map(node => {
      if (node.id !== other.id) return node;
      if (change === 'move') return { ...node, position: { x: 456, y: 321 } };
      return { ...node, data: { ...node.data, ...(change === 'progress' ? { mediaTaskStage: 'saving' as const }
        : change === 'replace' ? { imageUrl: 'other.png' } : { prompt: '另一个节点的新输入' }) } };
    }) }));
    paused.gate.resolve(undefined);
    if (change === 'progress') {
      await delivery;
      expect(store.getState().nodes).toMatchObject([{ data: { status: 'success' } }, { data: { mediaTaskStage: 'saving' } }]);
      expect((await listNativeMediaTasks(projectId))[0].status).toBe('delivered');
    } else {
      await expect(delivery).rejects.toThrow();
      expect((await listNativeMediaTasks(projectId))[0]).toMatchObject({ status: 'submitted', localResults: [file] });
    }
  });

  it.each(['fit', 'portrait', 'manual', 'replace', 'prompt', 'known-size'] as const)(
    '音频交付期间相邻视频首次读到尺寸，只放行同一视频的自动适配 %s', async change => {
      const { store, context, receipt } = await fixture('ai-audio');
      const sha256 = 'd'.repeat(64);
      const file = { category: 'audio' as const, relativePath: `media/${sha256}.wav`, sha256, bytes: 10 };
      const retained = await retainNativeMediaOutputs(receipt, [file]);
      const other = { ...sourceNode(), id: 'neighbor', data: { ...sourceNode().data,
        status: 'success' as const, videoUrl: mediaUrl, relativePath: mediaPath, nodeWidth: 280, nodeHeight: 180, generationStartedAt: 100,
        ...(change === 'known-size' ? { videoWidth: 640, videoHeight: 480 } : {}) } };
      store.setState(({ nodes }) => ({ nodes: [...nodes, other] }));
      const paused = pauseBeforeDatabaseCommit();
      const delivery = store.getState().commitNativeMediaResult(retained, file.relativePath, context);
      await Promise.race([paused.entered.promise, delivery.then(() => { throw new Error('expected pending delivery'); })]);
      const size = change === 'portrait'
        ? { videoWidth: 720, videoHeight: 1280, nodeWidth: 280, nodeHeight: 498 }
        : { videoWidth: 1280, videoHeight: 720, nodeWidth: change === 'manual' ? 400 : 320, nodeHeight: 180 };
      store.setState(({ nodes }) => ({ nodes: nodes.map(node => node.id !== other.id ? node : {
        ...node, data: { ...node.data, ...size, generationStartedAt: undefined,
          ...(change === 'replace' ? { videoUrl: 'other.mp4' } : change === 'prompt' ? { prompt: '修改视频输入' } : {}) },
      }) }));
      // React Flow 在预览按比例适配后单独上报一次测量值。
      const measured = { width: size.nodeWidth, height: size.nodeHeight };
      store.setState(({ nodes }) => ({ nodes: nodes.map(node => node.id === other.id ? { ...node, measured } : node) }));
      paused.gate.resolve(undefined);
      if (change === 'fit' || change === 'portrait') {
        await delivery;
        expect(store.getState().nodes).toMatchObject([
          { data: { status: 'success', relativePath: file.relativePath } },
          { measured, data: { ...size, videoUrl: mediaUrl, generationStartedAt: undefined } },
        ]);
        expect((await listNativeMediaTasks(projectId))[0].status).toBe('delivered');
      } else {
        await expect(delivery).rejects.toThrow();
        expect((await listNativeMediaTasks(projectId))[0]).toMatchObject({ status: 'submitted', localResults: [file] });
      }
    },
  );

  it('图片提交后和回填期间查看素材库，原图片仍会回到原节点', async () => {
    const { store, context, receipt } = await fixture('ai-image', false, 10);
    const sha256 = 'd'.repeat(64);
    const file = { category: 'image' as const, relativePath: `media/${sha256}.png`, sha256, bytes: 10 };
    const retained = await retainNativeMediaOutputs(receipt, [file]);
    store.setState(({ dramaAssets }) => ({ dramaAssets: { ...dramaAssets, lastViewedAt: 20 } }));
    const paused = pauseBeforeDatabaseCommit();
    const delivery = store.getState().commitNativeMediaResult(retained, file.relativePath, context);
    await Promise.race([paused.entered.promise, delivery.then(() => { throw new Error('fixture expected paused commit'); })]);
    store.setState(({ dramaAssets }) => ({ dramaAssets: { ...dramaAssets, lastViewedAt: 30 } }));
    paused.gate.resolve(undefined);
    await delivery;
    expect(store.getState().dramaAssets.lastViewedAt).toBe(30);
    expect(store.getState().nodes[0]).toMatchObject({ id: receipt.nodeId, data: { status: 'success', relativePath: file.relativePath } });
    expect((await readNativeProjectSelection(projectId, canvasA))?.canvas?.nodes).toMatchObject([
      { id: receipt.nodeId, data: { status: 'success', imageUrl: file.relativePath } },
    ]);
    expect((await listNativeMediaTasks(projectId))[0]).toMatchObject({ operationId: receipt.operationId, status: 'delivered' });
  });

  it('提示词修改后请求保存原图，保留缓存及回执，不覆盖新输入', async () => {
    const { store, context, receipt } = await fixture('ai-image');
    const sha256 = 'd'.repeat(64);
    const file = { category: 'image' as const, relativePath: `media/${sha256}.png`, sha256, bytes: 10 };
    const retained = await retainNativeMediaOutputs(receipt, [file]);
    store.setState(({ nodes }) => ({ nodes: nodes.map((node) => ({ ...node, data: { ...node.data, prompt: '下一次生成的提示词' } })) }));
    await expect(store.getState().commitNativeMediaResult(retained, file.relativePath, context))
      .rejects.toMatchObject({ name: 'NativeMediaInputChanged' });
    expect(store.getState().nodes[0].data.prompt).toBe('下一次生成的提示词');
    expect(store.getState().nodes[0].data.imageUrl).toBeUndefined();
    expect((await listNativeMediaTasks(projectId))[0]).toMatchObject({ operationId: receipt.operationId, status: 'submitted', localResults: [file] });
  });

  it.each([true, false])('手动采用整组本机原图，按输入是否变化（%s）记录原始生成资料', async (changed) => {
    const { store, context, receipt } = await fixture('ai-image');
    const files = (['image', 'image', 'audio'] as const).map((category, ordinal) => {
      const sha256 = String.fromCharCode(97 + ordinal).repeat(64);
      return { category, relativePath: `media/${sha256}.${category === 'image' ? 'png' : 'wav'}`, sha256, bytes: 10 };
    });
    const retained = await retainNativeMediaOutputs(receipt, files);
    const prompt = changed ? '下一张图使用 @drama{new-character}' : '保留原请求';
    const reference: Node<BaseNodeData> = { id: 'current-image-reference', type: 'source-image', position: { x: 20, y: 30 },
      data: { type: 'source-image', role: 'source', label: '现在的参考图', relativePath: 'media/current-reference.png' } };
    const edges = changed ? [{ id: 'current-image-link', source: reference.id, target: receipt.nodeId }] : [];
    if (changed) store.setState(({ nodes }) => ({
      nodes: [...nodes.map((node) => ({ ...node, data: { ...node.data, prompt, imageQuality: 'high' } })), reference], edges,
    }));
    await store.getState().commitNativeMediaResult(retained, files[0].relativePath, context, undefined, 'adopt-saved-image');
    const expected = files.map((file) => ({ data: {
      ...(file.category === 'image' ? { prompt, ...(changed ? { imageQuality: 'high' } : {}) } : { type: 'source-audio' }),
      relativePath: file.relativePath, status: 'success',
    } }));
    const primary = { id: receipt.nodeId, ...expected[0] };
    const referenceShape = { id: reference.id, data: { relativePath: reference.data.relativePath } };
    const expectedNodes = [primary, ...(changed ? [referenceShape] : []), ...expected.slice(1)];
    const savedCanvas = (await readNativeProjectSelection(projectId, canvasA))?.canvas;
    expect(store.getState().nodes).toMatchObject(expectedNodes);
    expect(savedCanvas?.nodes).toMatchObject(expectedNodes);
    expect(store.getState().edges).toEqual(edges);
    expect(savedCanvas?.edges).toEqual(edges);
    const history = await readNativeOutputHistory(canvasA);
    expect(history).toHaveLength(files.length);
    for (const { entry } of history) {
      expect(entry.prompt).toBe(changed ? '' : prompt);
      expect(entry.params?.originalInputUnavailable).toBe(changed ? true : undefined);
      expect(entry.params?.imageQuality).toBeUndefined();
    }
    expect(await listNativeMediaTasks(projectId)).toMatchObject([{ status: 'delivered', inputFingerprint: receipt.inputFingerprint }]);
    expect(store.getState().history).toHaveLength(2);
  });

  it('手动采用拒绝没有本机产物的旧任务及与回执不符的主图', async () => {
    const { store, context, receipt } = await fixture('ai-image');
    const sha256 = 'd'.repeat(64);
    const file = { category: 'image' as const, relativePath: `media/${sha256}.png`, sha256, bytes: 10 };
    await expect(store.getState().commitNativeMediaResult(receipt, file.relativePath, context, undefined, 'adopt-saved-image')).rejects.toThrow();
    const retained = await retainNativeMediaOutputs(receipt, [file]);
    await expect(store.getState().commitNativeMediaResult(retained, `media/${'e'.repeat(64)}.png`, context, undefined, 'adopt-saved-image')).rejects.toThrow();
    expect(await listNativeMediaTasks(projectId)).toMatchObject([{ status: 'submitted', localResults: [file] }]);
    expect(await readNativeOutputHistory(canvasA)).toEqual([]);
  });

  it.each(['progress', 'replacement', 'other-edit'] as const)('ComfyUI 本机视频在交付期间处理 %s，保留当前输入和其他节点', async (change) => {
    const { store, context, receipt } = await fixture('comfy-video');
    const file = { category: 'video' as const, relativePath: mediaPath, bytes: 10, sha256: 'a'.repeat(64) };
    const retained = await retainNativeMediaOutputs(receipt, [file]);
    const other = { ...sourceNode(), id: 'other-comfy-task' };
    store.setState(({ nodes }) => ({ nodes: [
      { ...nodes[0], data: { ...nodes[0].data, prompt: '下一轮的提示词' } }, other,
    ] }));
    const paused = pauseBeforeDatabaseCommit();
    const delivery = store.getState().commitNativeMediaResult(retained, mediaPath, context, undefined, 'adopt-saved-comfy-video');
    await Promise.race([paused.entered.promise, delivery.then(() => { throw new Error('expected pending delivery'); })]);
    store.setState(({ nodes }) => ({ nodes: nodes.map((node) => {
      if (change === 'replacement') return node.id === receipt.nodeId ? { ...node, data: { ...node.data, videoUrl: 'replacement.mp4' } } : node;
      return node.id === other.id ? { ...node, data: { ...node.data,
        ...(change === 'progress' ? { mediaTaskStage: 'saving' as const } : { prompt: '另一个镜头的新输入' }) } } : node;
    }) }));
    paused.gate.resolve(undefined);
    if (change === 'progress') {
      await delivery;
      expect(store.getState().nodes).toMatchObject([
        { data: { prompt: '下一轮的提示词', status: 'success', videoUrl: mediaUrl } },
        { data: { mediaTaskStage: 'saving' } },
      ]);
      expect(await listNativeMediaTasks(projectId)).toMatchObject([{ operationId: receipt.operationId, status: 'delivered' }]);
      expect(await readNativeOutputHistory(canvasA)).toMatchObject([{ entry: { prompt: '', params: { originalInputUnavailable: true } } }]);
    } else {
      await expect(delivery).rejects.toThrow();
      expect(await listNativeMediaTasks(projectId)).toMatchObject([{ operationId: receipt.operationId, status: 'submitted', localResults: [file] }]);
      expect(await readNativeOutputHistory(canvasA)).toEqual([]);
    }
  });

  it('同节点已切换到其他成片或已有更新回执，旧 ComfyUI 视频无法覆盖', async () => {
    const { store, context, receipt } = await fixture('comfy-video');
    const file = { category: 'video' as const, relativePath: mediaPath, bytes: 10, sha256: 'a'.repeat(64) };
    const retained = await retainNativeMediaOutputs(receipt, [file]);
    const nodes = store.getState().nodes;
    store.setState({ nodes: nodes.map((node) => ({ ...node, data: { ...node.data, status: 'success', videoUrl: 'user-choice.mp4' } })) });
    const save = () => store.getState().commitNativeMediaResult(retained, mediaPath, context, undefined, 'adopt-saved-comfy-video');
    await expect(save()).rejects.toThrow('原视频节点或本机成片已变化');
    expect(store.getState().nodes[0].data.videoUrl).toBe('user-choice.mp4');
    store.setState({ nodes });
    const paused = pauseBeforeDatabaseCommit();
    const delivery = save();
    await Promise.race([paused.entered.promise, delivery.then(() => { throw new Error('expected pending delivery'); })]);
    // 模拟旧版本留下两轮记录；新回执在领取租约和最终投递之间出现。
    const laterId = crypto.randomUUID(), db = (await openNativeProjectDatabase(false, {}))!;
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(EXCHANGE, 'readwrite');
        tx.objectStore(EXCHANGE).put({ ...receipt, operationId: laterId,
          projectId: receipt.projectId.replace(receipt.operationId, laterId), sourceCanvasRevision: receipt.sourceCanvasRevision + 1 });
        tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error);
      });
    } finally { db.close(); }
    paused.gate.resolve(undefined);
    await expect(delivery).rejects.toThrow('原媒体任务已变化');
    expect(await readNativeOutputHistory(canvasA)).toEqual([]);
    expect(await listNativeMediaTasks(projectId)).toEqual(expect.arrayContaining([
      expect.objectContaining({ operationId: receipt.operationId, status: 'submitted', localResults: [file] }),
      expect.objectContaining({ operationId: laterId, status: 'submitted' }),
    ]));
  });

  it('混合媒体回执不能当作一批 ComfyUI 视频自动采用', async () => {
    const { store, context, receipt } = await fixture('comfy-video');
    const sha256 = 'b'.repeat(64);
    const retained = await retainNativeMediaOutputs(receipt, [
      { category: 'video', relativePath: mediaPath, bytes: 10, sha256: 'a'.repeat(64) },
      { category: 'image', relativePath: `media/${sha256}.png`, bytes: 10, sha256 },
    ]);
    await expect(store.getState().commitNativeMediaResult(retained, mediaPath, context, undefined, 'adopt-saved-comfy-video'))
      .rejects.toThrow('原视频节点或本机成片已变化');
    expect(await readNativeOutputHistory(canvasA)).toEqual([]);
  });

  it('普通服务商已保存本机视频可经 adopt-saved-video 回填，且保护已有成片与非视频集合', async () => {
    const { store, context, receipt } = await fixture('ai-video');
    const file = { category: 'video' as const, relativePath: mediaPath, bytes: 10, sha256: 'a'.repeat(64) };
    const retained = await retainNativeMediaOutputs(receipt, [file]);
    // 模拟重启后输入/资产变化导致指纹不匹配，自动交付仍拒绝但显式采用允许回填并标记 originalInputUnavailable
    store.setState(({ nodes }) => ({ nodes: nodes.map((node) => ({ ...node, data: { ...node.data, prompt: '等待期间改过提示词' } })) }));
    await expect(store.getState().commitNativeMediaResult(retained, mediaPath, context))
      .rejects.toMatchObject({ name: 'NativeMediaInputChanged' });
    // 已切换为其他成片时拒绝覆盖
    const changedNodes = store.getState().nodes;
    store.setState({ nodes: changedNodes.map((node) => ({ ...node, data: { ...node.data, status: 'success', videoUrl: 'other-choice.mp4' } })) });
    await expect(store.getState().commitNativeMediaResult(retained, mediaPath, context, undefined, 'adopt-saved-video'))
      .rejects.toThrow('原视频节点或本机成片已变化');
    // 节点仍空时显式采用成功回填，并标记 originalInputUnavailable
    store.setState({ nodes: changedNodes });
    await store.getState().commitNativeMediaResult(retained, mediaPath, context, undefined, 'adopt-saved-video');
    expect(store.getState().nodes[0]).toMatchObject({ id: receipt.nodeId, data: {
      prompt: '等待期间改过提示词', status: 'success', videoUrl: mediaUrl, relativePath: mediaPath,
    } });
    expect(await listNativeMediaTasks(projectId)).toMatchObject([{ operationId: receipt.operationId, status: 'delivered' }]);
    expect(await readNativeOutputHistory(canvasA)).toMatchObject([{ entry: { prompt: '', params: { originalInputUnavailable: true } } }]);
  });

  it('点击采用后等待画布保存期间又编辑节点时，原图仍保留待回填', async () => {
    const { store, context, receipt } = await fixture('ai-image');
    const sha256 = 'd'.repeat(64);
    const file = { category: 'image' as const, relativePath: `media/${sha256}.png`, sha256, bytes: 10 };
    const retained = await retainNativeMediaOutputs(receipt, [file]);
    const gate = deferred<void>(), entered = deferred<void>();
    const save = store.getState().saveCurrentProjectSilent;
    store.setState({ saveCurrentProjectSilent: async () => {
      entered.resolve(undefined); await gate.promise; return save();
    } });
    const delivery = store.getState().commitNativeMediaResult(retained, file.relativePath, context, undefined, 'adopt-saved-image');
    await Promise.race([entered.promise, delivery.then(() => { throw new Error('fixture expected pending save'); })]);
    store.setState(({ nodes }) => ({ nodes: nodes.map((node) => ({ ...node, data: { ...node.data, prompt: '点击后再次编辑' } })) }));
    const failed = expect(delivery).rejects.toMatchObject({ name: 'NativeMediaInputChanged' });
    gate.resolve(undefined); await failed;
    expect(store.getState().nodes[0].data.imageUrl).toBeUndefined();
    expect((await readNativeProjectSelection(projectId, canvasA))?.canvas?.nodes).toMatchObject([{ data: { prompt: '点击后再次编辑' } }]);
    expect(await listNativeMediaTasks(projectId)).toMatchObject([{ status: 'submitted', localResults: [file] }]);
    expect(await readNativeOutputHistory(canvasA)).toEqual([]);
  });

  it('回写新图片只恢复本轮节点，跳过同画布已有的视频', async () => {
    const { store, context, receipt } = await fixture('ai-image');
    const oldVideo = { ...sourceNode(), id: 'old-video', data: { ...sourceNode().data, status: 'success' as const,
      artifactId: `native-media-${crypto.randomUUID()}`, relativePath: mediaPath, videoUrl: mediaUrl } };
    store.setState(({ nodes }) => ({ nodes: [...nodes, oldVideo] }));
    const sha256 = 'b'.repeat(64);
    const file = { category: 'image' as const, relativePath: `media/${sha256}.png`, sha256, bytes: 10 };
    const retained = await retainNativeMediaOutputs(receipt, [file]);
    vi.mocked(restoreProjectRecord).mockClear();
    await store.getState().commitNativeMediaResult(retained, file.relativePath, context);
    expect(vi.mocked(restoreProjectRecord).mock.calls.map(([record]) => (record.nodes as Node[]).map((node) => node.id)))
      .toEqual([[receipt.nodeId]]);
    expect(store.getState().nodes.find((node) => node.id === oldVideo.id)).toBe(oldVideo);
    const selection = await readNativeProjectSelection(projectId, canvasA);
    expect(selection?.canvas?.nodes).toMatchObject([{ id: receipt.nodeId, data: { relativePath: file.relativePath } },
      { id: oldVideo.id, data: { relativePath: mediaPath, videoUrl: mediaPath } }]);
  });

  it('APIMart 缓存交付按音轨读取原资料，校验失败保留回执，重试后节点及落盘内容一致', async () => {
    const { store, context, receipt } = await fixture('ai-audio', true);
    const tracks = [
      { musicTitle: '', musicLyrics: '', musicClipId: '' },
      { musicTitle: '第二首', musicLyrics: '第二首的歌词', musicClipId: 'clip-2' },
    ];
    const content = new Map<string, Uint8Array>();
    const files = await Promise.all(tracks.map(async (track, ordinal) => {
      const data = new TextEncoder().encode(JSON.stringify(track));
      const hash = await sha256BytesHex(data);
      const musicTrackFile = { relativePath: `media/${hash}.json`, bytes: data.length, sha256: hash, mimeType: 'application/json' as const };
      content.set(musicTrackFile.relativePath, data);
      const sha256 = (ordinal ? 'b' : 'a').repeat(64);
      return { category: 'audio' as const, relativePath: `media/${sha256}.wav`, sha256, bytes: 10, musicTrackFile };
    }));
    const retained = await retainNativeMediaOutputs(receipt, files);
    nativeDisplayIo.readContent.mockResolvedValueOnce([0]);
    await expect(store.getState().commitNativeMediaResult(retained, files[0].relativePath, context)).rejects.toThrow('内容文件已变化');
    expect((await listNativeMediaTasks(projectId))[0].status).toBe('submitted');
    nativeDisplayIo.readContent.mockImplementation(({ reference }) => content.get(reference.relativePath));
    await store.getState().commitNativeMediaResult(retained, files[0].relativePath, context);
    const expected = tracks.map((track, index) => ({ data: { ...track, relativePath: files[index].relativePath } }));
    expect(store.getState().nodes).toMatchObject(expected);
    expect((await readNativeProjectSelection(projectId, canvasA))?.canvas?.nodes).toMatchObject(expected);
  });

  it.each(['sha', 'url'] as const)('本机候选%s证据失败时不把空白展示提交为delivered', async (failure) => {
    const { store, receipt, context } = await fixture('ai-image');
    const file = { category: 'image' as const, relativePath: `media/${'d'.repeat(64)}.png`, sha256: 'd'.repeat(64), bytes: 10 };
    const retained = await retainNativeMediaOutputs(receipt, [file]);
    if (failure === 'sha') nativeDisplayIo.inspect.mockResolvedValue([{ path: file.relativePath, bytes: 10, sha256: 'e'.repeat(64) }]);
    else nativeDisplayIo.assetUrl.mockResolvedValue('https://example.invalid/unrelated.png');
    await expect(store.getState().commitNativeMediaResult(retained, file.relativePath, context)).rejects.toThrow('展示');
    expect(store.getState().nodes[0].data.status).toBe('loading');
    expect((await listNativeMediaTasks(projectId))[0]).toMatchObject({ status: 'submitted', localResults: [file] });
    const saved = (await readNativeProjectCapture(projectId))!.aggregate.canvases.find((canvas) => canvas.id === canvasA)!;
    expect((saved.nodes[0] as Node<BaseNodeData>).data.imageUrl).toBeUndefined();
  });

  it('交付等待期间编辑画布会中止事务，保留新编辑和原付费回执', async () => {
    const { store, receipt, context, originalHistory } = await fixture();
    const paused = pauseBeforeDatabaseCommit();
    const delivery = store.getState().commitNativeMediaResult(receipt, mediaPath, context);
    const signal = await Promise.race([paused.entered.promise, delivery.then(() => { throw new Error('fixture expected paused commit'); })]);
    store.setState((state) => ({ nodes: state.nodes.map((node) => ({ ...node, position: { x: 200, y: 100 } })) }));
    expect(signal.aborted).toBe(true);
    const failed = expect(delivery).rejects.toThrow(); paused.gate.resolve(undefined); await failed;
    expect(store.getState().nodes[0].position).toEqual({ x: 200, y: 100 });
    expect(store.getState().history).toEqual([originalHistory]);
    expect((await listNativeMediaTasks(projectId))[0].status).toBe('submitted');
    const canvas = (await readNativeProjectCapture(projectId))!.aggregate.canvases.find((item) => item.id === canvasA)!;
    expect((canvas.nodes[0] as Node<BaseNodeData>).data.videoUrl).toBeUndefined();
  });

  it('交付期间切到另一集会撤销原结果写入，另一集不接收原视频', async () => {
    const { store, receipt, context } = await fixture();
    const paused = pauseBeforeDatabaseCommit();
    const delivery = store.getState().commitNativeMediaResult(receipt, mediaPath, context);
    const signal = await Promise.race([paused.entered.promise, delivery.then(() => { throw new Error('fixture expected paused commit'); })]);
    const switching = store.getState().switchProject(canvasB);
    expect(signal.aborted).toBe(true);
    const failed = expect(delivery).rejects.toThrow(); paused.gate.resolve(undefined); await failed;
    expect(await switching).toBe(canvasB);
    expect(store.getState().currentProjectId).toBe(canvasB); expect(store.getState().nodes).toEqual([]);
    const aggregate = (await readNativeProjectCapture(projectId))!.aggregate;
    expect(aggregate.canvases.find((canvas) => canvas.id === canvasB)!.nodes).toEqual([]);
    expect((aggregate.canvases.find((canvas) => canvas.id === canvasA)!.nodes[0] as Node<BaseNodeData>).data.videoUrl).toBeUndefined();
    expect((await listNativeMediaTasks(projectId))[0].status).toBe('submitted');
  });

  it('媒体交付之后排队的旧自动保存重取最新视图，不覆盖已完成视频和回执', async () => {
    const { store, receipt, context } = await fixture();
    const paused = pauseBeforeDatabaseCommit();
    const delivery = store.getState().commitNativeMediaResult(receipt, mediaPath, context);
    await Promise.race([paused.entered.promise, delivery.then(() => { throw new Error('fixture expected paused commit'); })]);
    // 此调用同步捕获的是 loading 节点；它在 runtime.tail 上排在媒体事务之后。
    const queuedSave = store.getState().saveCurrentProjectSilent();
    expect(store.getState().nodes[0].data.status).toBe('loading');
    paused.gate.resolve(undefined); await delivery; expect(await queuedSave).toBe(canvasA);
    const canvas = (await readNativeProjectCapture(projectId))!.aggregate.canvases.find((item) => item.id === canvasA)!;
    expect((canvas.nodes[0] as Node<BaseNodeData>).data).toMatchObject({ status: 'success', relativePath: mediaPath, videoUrl: mediaPath });
    expect(store.getState().nodes[0].data.status).toBe('success');
    expect(store.getState().projectExecutionContext?.runtimeEpoch).toBe(context.runtimeEpoch);
    expect(store.getState().history).toHaveLength(2);
    expect((await listNativeMediaTasks(projectId))[0]).toMatchObject({ status: 'delivered', remoteTaskId: 'original-paid-task' });
  });

  it('事务已提交而调用尚未返回时的新编辑不会被迟到投影覆盖，排队保存保留结果和编辑', async () => {
    const { store, receipt, context } = await fixture();
    const paused = pauseAfterDatabaseCommit();
    const delivery = store.getState().commitNativeMediaResult(receipt, mediaPath, context);
    await Promise.race([paused.entered.promise, delivery.then(() => { throw new Error('fixture expected committed continuation gap'); })]);
    expect(store.getState().nodes[0].data).toMatchObject({ status: 'success', videoUrl: mediaUrl });
    expect((await listNativeMediaTasks(projectId))[0].status).toBe('delivered');
    store.setState((state) => ({ nodes: state.nodes.map((node) => ({ ...node, position: { x: 320, y: 240 },
      data: { ...node.data, prompt: '提交后的新编辑' } })) }));
    const queuedSave = store.getState().saveCurrentProjectSilent();
    paused.gate.resolve(undefined); await delivery; expect(await queuedSave).toBe(canvasA);
    const current = store.getState().nodes[0];
    expect(current.position).toEqual({ x: 320, y: 240 });
    expect(current.data).toMatchObject({ prompt: '提交后的新编辑', status: 'success', videoUrl: mediaUrl });
    const saved = (await readNativeProjectCapture(projectId))!.aggregate.canvases.find((item) => item.id === canvasA)!.nodes[0] as Node<BaseNodeData>;
    expect(saved.position).toEqual(current.position);
    expect(saved.data).toMatchObject({ prompt: '提交后的新编辑', status: 'success', videoUrl: mediaPath, relativePath: mediaPath });
    expect(saved.data).not.toHaveProperty('filePath');
    expect(store.getState().history).toHaveLength(2);
  });

  it('complete事件同一轮中已发生的编辑按字段合并，已排队的旧视图保存重取提交结果', async () => {
    const { store, receipt, context } = await fixture();
    const actual = nativeDelivery.commitNativeMediaDelivery;
    let queuedSave: ReturnType<AppState['saveCurrentProjectSilent']> | undefined;
    vi.spyOn(nativeDelivery, 'commitNativeMediaDelivery').mockImplementation((input, options) => actual(input, {
      ...options, onCommitted: (result) => {
        store.setState((state) => ({ nodes: state.nodes.map((node) => ({ ...node, position: { x: 90, y: 70 },
          data: { ...node.data, prompt: 'complete时的新编辑' } })) }));
        // 先排队旧loading视图，再由complete回调推进代次并合并结果。
        queuedSave = store.getState().saveCurrentProjectSilent();
        options?.onCommitted?.(result);
      },
    }));
    await store.getState().commitNativeMediaResult(receipt, mediaPath, context);
    expect(await queuedSave).toBe(canvasA);
    expect(store.getState().nodes[0].position).toEqual({ x: 90, y: 70 });
    expect(store.getState().nodes[0].data).toMatchObject({ prompt: 'complete时的新编辑', status: 'success', videoUrl: mediaUrl });
    const saved = (await readNativeProjectCapture(projectId))!.aggregate.canvases.find((item) => item.id === canvasA)!.nodes[0] as Node<BaseNodeData>;
    expect(saved.data).toMatchObject({ prompt: 'complete时的新编辑', status: 'success', videoUrl: mediaPath });
  });

  it('已提交后的等待间隙删除节点或切集不会被投递continuation复活或跨集写入', async () => {
    const { store, receipt, context } = await fixture();
    const paused = pauseAfterDatabaseCommit();
    const delivery = store.getState().commitNativeMediaResult(receipt, mediaPath, context);
    await Promise.race([paused.entered.promise, delivery.then(() => { throw new Error('fixture expected committed continuation gap'); })]);
    store.setState({ nodes: [] });
    const switching = store.getState().switchProject(canvasB);
    paused.gate.resolve(undefined); await delivery;
    expect(await switching).toBe(canvasB);
    expect(store.getState().currentProjectId).toBe(canvasB); expect(store.getState().nodes).toEqual([]);
    const aggregate = (await readNativeProjectCapture(projectId))!.aggregate;
    expect(aggregate.canvases.find((canvas) => canvas.id === canvasA)!.nodes).toEqual([]);
    expect(aggregate.canvases.find((canvas) => canvas.id === canvasB)!.nodes).toEqual([]);
    expect((await listNativeMediaTasks(projectId))[0]).toMatchObject({ status: 'delivered', resultRelativePath: mediaPath });
  });

  it('重复原回执交付不倒退保存基线或重复历史，随后普通保存仍能成功', async () => {
    const { store, receipt, context, originalHistory } = await fixture();
    const commits = vi.spyOn(nativeDelivery, 'commitNativeMediaDelivery');
    await store.getState().commitNativeMediaResult(receipt, mediaPath, context);
    const history = store.getState().history, revision = store.getState().getCurrentRevision();
    await store.getState().commitNativeMediaResult(receipt, mediaPath, context);
    expect(commits).toHaveBeenCalledTimes(2);
    expect(await commits.mock.results[1].value).toMatchObject({ alreadyCommitted: true });
    expect(store.getState().history).toBe(history); expect(store.getState().history).toHaveLength(2);
    expect(store.getState().history[0]).toBe(originalHistory); expect(store.getState().getCurrentRevision()).toBe(revision);
    expect(store.getState().projectExecutionContext?.runtimeEpoch).toBe(context.runtimeEpoch);
    // 第二次交付的前置保存已推进真实canvas revision；幂等回执不能把runtime回退到首次commit的revision。
    expect(await store.getState().saveCurrentProjectSilent()).toBe(canvasA);
    const canvas = (await readNativeProjectCapture(projectId))!.aggregate.canvases.find((item) => item.id === canvasA)!;
    expect((canvas.nodes[0] as Node<BaseNodeData>).data).toMatchObject({ status: 'success', relativePath: mediaPath, videoUrl: mediaPath });
    expect((await listNativeMediaTasks(projectId))[0]).toMatchObject({ status: 'delivered', remoteTaskId: 'original-paid-task' });
  });
});
