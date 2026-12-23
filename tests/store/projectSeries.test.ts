/**
 * 剧集/分集（原生单轨）：分集画布各自独立，角色库与素材目录整部剧共用一份。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { IDBFactory } from 'fake-indexeddb';
import { normalizeDramaAssetLibrary, type DramaAssetLibrary } from '../../src/types/dramaAssets';
import type { ProjectOriginalWork } from '../../src/types';
import type { EpisodeScriptFileWriteOptions } from '../../src/services/episodeScriptFileService';
import { createEmptyStoryGraph } from '../../src/services/storyGraphService';
import {
  listNativeProjectIdentities,
  readNativeProjectCapture,
} from '../../src/services/indexedDb/nativeProjectRepository';
import type { ProjectCatalogEntry } from '../../src/services/projectModelRouter';

const scriptFileMocks = vi.hoisted(() => ({ prepare: vi.fn() }));
vi.mock('../../src/services/episodeScriptFileService', () => ({
  prepareEpisodeScriptFileWrite: scriptFileMocks.prepare,
}));
vi.mock('../../src/services/fileService', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/services/fileService')>(),
  isTauriEnv: () => false,
  setBaseDataDir: vi.fn(),
  syncAuthorizedDirectories: vi.fn(async () => undefined),
  registerProjectFolders: vi.fn(),
  registerNativeProjectFolders: vi.fn(),
  syncNativeAssetSearchRoots: vi.fn(async () => undefined),
  flushUndoTrashDirs: vi.fn(async () => undefined),
}));
vi.mock('../../src/services/storageService', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/services/storageService')>(),
  serializeProjectRecord: vi.fn(async (record: unknown) => record),
  restoreProjectRecord: vi.fn(async (record: unknown) => record),
}));
vi.mock('../../src/services/projectModelRouter', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/services/projectModelRouter')>(),
  listProjectCatalog: async (): Promise<ProjectCatalogEntry[]> =>
    (await listNativeProjectIdentities()).map((entry) => ({ dataModel: 'native', ...entry })),
}));
vi.mock('../../src/services/pollManager', () => ({
  cancelNodePolling: vi.fn(),
  clearProjectTasks: vi.fn(),
  stopPollingForDeletedProjects: vi.fn(),
  resumePendingTasks: vi.fn(async () => undefined),
  getPendingTasksForProject: vi.fn(() => []),
}));
vi.mock('../../src/services/projectSnapshotService', () => ({
  captureCurrentCanvasSnapshot: vi.fn(async () => null),
}));

import { useAppStore } from '../../src/store/useAppStore';
import { listEpisodes, seriesOwnerId } from '../../src/store/store.utils';

function library(characterName: string): DramaAssetLibrary {
  return normalizeDramaAssetLibrary({
    version: 2,
    characters: [{
      id: `character-${characterName}`,
      kind: 'character',
      name: characterName,
      key: characterName,
      summary: '',
      visualNotes: '',
      identity: '',
      importance: 'main',
      confirmed: true,
      createdAt: 1,
      updatedAt: 1,
      source: 'manual',
    }],
    scenes: [],
    props: [],
  });
}

beforeEach(() => {
  Object.defineProperty(globalThis, 'indexedDB', {
    configurable: true,
    value: new IDBFactory(),
  });
  vi.stubGlobal('crypto', webcrypto);
  vi.stubGlobal('window', { dispatchEvent: vi.fn() });
  vi.stubGlobal('CustomEvent', class TestCustomEvent {
    type: string;
    constructor(type: string) { this.type = type; }
  });
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({
    currentProjectId: null,
    projects: [],
    projectLoadStatus: 'ready',
    showToast: vi.fn(),
    loadConversationsForProject: vi.fn(async () => undefined),
    repairInterruptedForProject: vi.fn(async () => undefined),
    loadAgentTasksForProject: vi.fn(async () => undefined),
    loadProjectMemoriesForProject: vi.fn(async () => undefined),
    repairNativeWorkConversationsOnFirstOpen: vi.fn(async () => undefined),
    removeProjectAgentTasks: vi.fn(),
    removeProjectMemories: vi.fn(),
  });
  scriptFileMocks.prepare.mockReset().mockResolvedValue(undefined);
});

async function createSeriesWithTwoEpisodes(name = '月球列车', dramaAssets?: DramaAssetLibrary) {
  const firstCanvasId = await useAppStore.getState().createProject(name);
  expect(firstCanvasId).toMatch(/^c2-/);
  if (dramaAssets) {
    useAppStore.setState({ dramaAssets });
    await useAppStore.getState().saveCurrentProjectSilent();
  }
  const secondCanvasId = await useAppStore.getState().addEpisode('第 2 集');
  expect(secondCanvasId).toMatch(/^c2-/);
  const ownerId = seriesOwnerId(useAppStore.getState().projects, secondCanvasId!);
  return { ownerId, firstCanvasId: firstCanvasId!, secondCanvasId: secondCanvasId! };
}

describe('新增分集与剧集转换', () => {
  it('把普通项目转成剧集：原画布成为第 1 集，角色库留在剧集共享域', async () => {
    const dramaAssets = library('林夏');
    const { ownerId, firstCanvasId, secondCanvasId } = await createSeriesWithTwoEpisodes('月球列车', dramaAssets);

    const state = useAppStore.getState();
    expect(ownerId).toMatch(/^p2-/);
    const episodes = listEpisodes(state.projects, ownerId);
    expect(episodes.map((ep) => ep.id)).toEqual([firstCanvasId, secondCanvasId]);
    expect(episodes.map((ep) => ep.episodeNo)).toEqual([1, 2]);
    expect(state.currentProjectId).toBe(secondCanvasId);
    expect(state.dramaAssets.characters.map((c) => c.name)).toEqual(['林夏']);

    const capture = await readNativeProjectCapture(ownerId);
    expect(capture?.aggregate.project.kind).toBe('series');
    expect(capture?.aggregate.episodes).toHaveLength(2);
    expect(capture?.aggregate.content.dramaAssets?.characters.map((c) => c.name)).toEqual(['林夏']);
  });

  it('批量新增分集：接着现有集号建，写入大纲，且不切走当前画布', async () => {
    const { ownerId, secondCanvasId } = await createSeriesWithTwoEpisodes();
    const ids = await useAppStore.getState().addEpisodes([
      { name: '通讯器', outline: '林夏听见十年前的自己' },
      { outline: '列车终于进站' },
    ]);

    const state = useAppStore.getState();
    expect(ids).toHaveLength(2);
    expect(state.currentProjectId).toBe(secondCanvasId);
    const episodes = listEpisodes(state.projects, ownerId);
    expect(episodes).toHaveLength(4);
    expect(episodes[2]).toMatchObject({ name: '通讯器', episodeNo: 3 });
    expect(episodes[3]).toMatchObject({ name: '第 4 集', episodeNo: 4 });
    const capture = await readNativeProjectCapture(ownerId);
    expect(capture?.aggregate.episodeContents.map((item) => item.outline)).toEqual(
      expect.arrayContaining(['林夏听见十年前的自己', '列车终于进站']),
    );
  });
});

describe('分集切换', () => {
  it('同一部剧内换集保留角色库，修改共享库后写回剧集；打开剧集根等价于打开第 1 集', async () => {
    const dramaAssets = library('林夏');
    const { ownerId, firstCanvasId, secondCanvasId } = await createSeriesWithTwoEpisodes('月球列车', dramaAssets);

    useAppStore.setState({
      nodes: [{
        id: 'ep2-node', type: 'ai-text', position: { x: 0, y: 0 },
        data: { label: 'ep2', type: 'ai-text' },
      }],
    });
    await useAppStore.getState().saveCurrentProjectSilent();

    await useAppStore.getState().switchProject(firstCanvasId);
    expect(useAppStore.getState().currentProjectId).toBe(firstCanvasId);
    expect(useAppStore.getState().nodes).toEqual([]);
    expect(useAppStore.getState().dramaAssets.characters.map((c) => c.name)).toEqual(['林夏']);
    expect(useAppStore.getState().loadProjectMemoriesForProject).toHaveBeenCalledWith(ownerId);

    // 修改共享库并保存
    const updatedLibrary = library('林夏与列车长');
    useAppStore.setState({ dramaAssets: updatedLibrary });
    await useAppStore.getState().saveCurrentProjectSilent();

    // 切回第 2 集：画布节点独立、共享库为最新
    await useAppStore.getState().switchProject(secondCanvasId);
    expect(useAppStore.getState().nodes.map((node) => node.id)).toEqual(['ep2-node']);
    expect(useAppStore.getState().dramaAssets.characters.map((c) => c.name)).toEqual(['林夏与列车长']);

    // 打开剧集根项目 -> 打开第一集
    await useAppStore.getState().switchProject(ownerId);
    expect(useAppStore.getState().currentProjectId).toBe(firstCanvasId);
  });
});

describe('原著 / 剧本 / 大纲 / 故事图 / 排序', () => {
  it('原著与剧本写在剧集上，本集大纲、正文与创作要点写在当前分集上', async () => {
    const { ownerId, secondCanvasId } = await createSeriesWithTwoEpisodes();
    const originalWork: ProjectOriginalWork = { fileName: '原著.txt', relativePath: '原著.txt', addedAt: 2 };

    await expect(useAppStore.getState().updateSeriesInfo({ originalWork })).resolves.toBe(true);
    await expect(useAppStore.getState().updateSeriesInfo({ script: '第一集：站台' })).resolves.toBe(true);
    await expect(useAppStore.getState().updateEpisodeOutline(secondCanvasId, '本集：等车')).resolves.toBe(true);
    await expect(useAppStore.getState().updateEpisodeCreative(secondCanvasId, {
      script: '2-1 车厢 内 夜\n林夏：这张票不该存在。',
      creative: {
        task: '让林夏决定登车',
        coreConflict: '真相与时间冲突',
        beats: ['收到车票', '决定登车'],
        targetDurationSec: 90,
      },
    })).resolves.toBe(true);

    const state = useAppStore.getState();
    const series = state.projects.find((item) => item.id === ownerId);
    expect(series?.series).toMatchObject({ originalWork, script: '第一集：站台' });
    const ep2 = state.projects.find((item) => item.id === secondCanvasId);
    expect(ep2).toMatchObject({
      episodeOutline: '本集：等车',
      episodeScript: '2-1 车厢 内 夜\n林夏：这张票不该存在。',
      episodeCreative: { task: '让林夏决定登车', targetDurationSec: 90 },
    });
  });

  it('作品剧本条件写入拒绝过期基线与错误项目，导航过渡期拒绝绑定原著', async () => {
    const { ownerId } = await createSeriesWithTwoEpisodes();
    await expect(useAppStore.getState().updateSeriesInfo({ script: '原剧本' })).resolves.toBe(true);
    const epoch = useAppStore.getState().projects.find((item) => item.id === ownerId)?.exchangeEpoch ?? 1;

    const expected = { expectedSeriesId: ownerId, expectedExchangeEpoch: epoch, expectedScript: '原剧本' };
    await expect(useAppStore.getState().updateSeriesInfo({ script: '第一份保存稿' }, expected)).resolves.toBe(true);
    await expect(useAppStore.getState().updateSeriesInfo({ script: '第二份过期稿' }, expected)).resolves.toBe(false);
    expect(useAppStore.getState().projects.find((item) => item.id === ownerId)?.series?.script).toBe('第一份保存稿');

    const original: ProjectOriginalWork = { fileName: '新原著.md', relativePath: 'original/new.md', addedAt: 2 };
    await expect(useAppStore.getState().updateSeriesInfo({ originalWork: original }, {
      expectedSeriesId: 'p2-99999999-9999-4999-8999-999999999999',
    })).resolves.toBe(false);

    useAppStore.setState({ projectLoadStatus: 'loading' });
    await expect(useAppStore.getState().updateSeriesInfo({ originalWork: original })).resolves.toBe(false);
    useAppStore.setState({ projectLoadStatus: 'ready' });
  });

  it('故事关系图条件写入只更新剧集内容而不写主画布历史，并发过期版本被拒绝', async () => {
    const { ownerId } = await createSeriesWithTwoEpisodes();
    const epoch = useAppStore.getState().projects.find((item) => item.id === ownerId)?.exchangeEpoch ?? 1;
    const historySpy = vi.fn();
    useAppStore.setState({ commitToHistory: historySpy });
    const beforeNodes = useAppStore.getState().nodes;
    const graphId = createEmptyStoryGraph('graph').id;

    const saved = await useAppStore.getState().updateStoryGraph(ownerId, {
      graphId,
      upsertNodes: [{
        id: 'event-1', kind: 'event', label: '登车', description: '', aliases: [],
        episodeIds: [], evidence: [], origin: 'manual', certainty: 'explicit',
      }],
    }, 0, { expectedExchangeEpoch: epoch });
    expect(saved.revision).toBe(1);
    expect(useAppStore.getState().projects.find((item) => item.id === ownerId)?.series?.storyGraph?.revision).toBe(1);
    expect(useAppStore.getState().nodes).toEqual(beforeNodes);
    expect(historySpy).not.toHaveBeenCalled();

    await expect(useAppStore.getState().updateStoryGraph(ownerId, { graphId }, 0, { expectedExchangeEpoch: epoch }))
      .rejects.toThrow();
    await expect(useAppStore.getState().updateStoryGraph('p2-missing', { graphId }, 0))
      .rejects.toThrow();
  });

  it('本集正文与 TXT 保存回执：保存绑定引用，TXT 外改冲突阻止入库', async () => {
    const { secondCanvasId } = await createSeriesWithTwoEpisodes();
    const scriptReference = { fileName: '第 2 集.txt', relativePath: 'manuscripts/第 2 集.txt', digest: 'a'.repeat(64), sourceName: '第 2 集.txt' };
    scriptFileMocks.prepare.mockImplementationOnce(async (options: EpisodeScriptFileWriteOptions) => {
      options.assertCurrent();
      return { reference: scriptReference, confirm: vi.fn(), rollback: vi.fn(async () => true) };
    });

    await expect(useAppStore.getState().updateEpisodeCreative(secondCanvasId, { script: '初稿正文' })).resolves.toBe(true);
    expect(useAppStore.getState().projects.find((item) => item.id === secondCanvasId)?.episodeScriptFile).toEqual(scriptReference);

    scriptFileMocks.prepare.mockRejectedValueOnce(new Error('本集 TXT 已被修改'));
    await expect(useAppStore.getState().updateEpisodeCreative(secondCanvasId, { script: '覆盖稿' })).resolves.toBe(false);
    expect(useAppStore.getState().projects.find((item) => item.id === secondCanvasId)?.episodeScript).toBe('初稿正文');
  });

  it('上下移动分集交换顺序，到达边界不再移动', async () => {
    const { ownerId, firstCanvasId, secondCanvasId } = await createSeriesWithTwoEpisodes();
    await expect(useAppStore.getState().moveEpisode(secondCanvasId, -1)).resolves.toBe(true);
    const reordered = listEpisodes(useAppStore.getState().projects, ownerId);
    expect(reordered.map((ep) => ep.id)).toEqual([secondCanvasId, firstCanvasId]);
    // 已经在第一位时不能继续上移
    await expect(useAppStore.getState().moveEpisode(secondCanvasId, -1)).resolves.toBe(false);
  });
});

describe('删除分集与整部剧', () => {
  it('删除单个分集后切换到保留分集；删除整剧清理全部分集并回到空画布', async () => {
    const { ownerId, firstCanvasId, secondCanvasId } = await createSeriesWithTwoEpisodes();
    expect(useAppStore.getState().currentProjectId).toBe(secondCanvasId);

    await useAppStore.getState().deleteProject(secondCanvasId);
    expect(useAppStore.getState().currentProjectId).toBe(firstCanvasId);
    expect(listEpisodes(useAppStore.getState().projects, ownerId).map((ep) => ep.id)).toEqual([firstCanvasId]);

    await useAppStore.getState().deleteProject(ownerId);
    expect(useAppStore.getState().projects).toEqual([]);
    expect(useAppStore.getState().currentProjectId).toBeNull();
    expect(await readNativeProjectCapture(ownerId)).toBeNull();
  });
});
