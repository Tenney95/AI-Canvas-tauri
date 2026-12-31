/**
 * episodeAssetRoster — 回归测试：本集资产清单格式。
 */
import { createStore } from 'zustand/vanilla';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppState } from '../../src/store/useAppStore';
import { webcrypto } from 'node:crypto';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { useAppStore } from '../../src/store/useAppStore';
import { createProjectSlice } from '../../src/store/store.projects';
import { createHistorySlice } from '../../src/store/store.history';
import { projectNativeCatalogEntry } from '../../src/store/nativeProjectView';
import * as repository from '../../src/services/indexedDb/nativeProjectRepository';
import {
  emptyEpisodeAssetRoster,
  EPISODE_ASSET_LIMITS,
  episodeScriptFingerprint,
  normalizeEpisodeAssetRoster,
  type EpisodeAssetEntry,
} from '../../src/types/episodeAssets';
import { toProjectSummaryRecord } from '../../src/services/indexedDb/projectSummary';

vi.mock('../../src/services/fs/core', async original => ({
  ...await original<typeof import('../../src/services/fs/core')>(),
  getProjectDataDir: async () => '/fixture/native',
}));
vi.mock('../../src/services/fileService', async original => ({
  ...await original<typeof import('../../src/services/fileService')>(),
  registerProjectFolders: vi.fn(), registerNativeProjectFolders: vi.fn(), syncNativeAssetSearchRoots: vi.fn(async () => {}),
  flushUndoTrashDirs: vi.fn(async () => {}),
}));
vi.mock('../../src/services/projectModelRouter', async original => ({
  ...await original<typeof import('../../src/services/projectModelRouter')>(),
  listProjectCatalog: async () => (await repository.listNativeProjectIdentities()).map(entry => ({ dataModel: 'native', ...entry })),
}));
vi.mock('../../src/services/indexedDbService', async original => ({
  ...await original<typeof import('../../src/services/indexedDbService')>(),
  setLastActiveProjectId: vi.fn(async () => {}),
}));
vi.mock('../../src/services/pollManager', async original => ({
  ...await original<typeof import('../../src/services/pollManager')>(),
  resumePendingTasks: vi.fn(async () => {}), getPendingTasksForProject: () => [],
}));

const entry = (patch: Partial<EpisodeAssetEntry> = {}): EpisodeAssetEntry => ({
  id: 'entry-1', kind: 'character', name: '林夏', summary: '本集登上末班车',
  visualNotes: '蓝色外套', notes: '本集需要车票', createdAt: 1, updatedAt: 1, ...patch,
});
const roster = () => ({ ...emptyEpisodeAssetRoster(), characters: [entry()] });

async function arrange() {
  const root = await repository.createNativeProject({ name: '末班车', kind: 'series' });
  const owner = root.project.id;
  const one = await repository.createNativeEpisode({ projectId: owner, expectedProjectEpoch: root.project.epoch,
    episodeId: `e2-${crypto.randomUUID()}`, canvasId: `c2-${crypto.randomUUID()}`, name: '第一集' });
  const two = await repository.createNativeEpisode({ projectId: owner, expectedProjectEpoch: one.project.epoch,
    episodeId: `e2-${crypto.randomUUID()}`, canvasId: `c2-${crypto.randomUUID()}`, name: '第二集' });
  const [first, second] = two.episodes;
  const projects = projectNativeCatalogEntry({ dataModel: 'native', project: two.project, episodes: two.episodes,
    episodeIds: two.episodes.map(item => item.id), canvasIds: two.canvases.map(item => item.id) });
  const store = createStore<AppState>()((set, get, api) => ({
    ...useAppStore.getInitialState(), ...createProjectSlice(set, get, api), ...createHistorySlice(set, get, api),
    projects, currentProjectId: null, projectLoadStatus: 'ready', projectInitialized: true,
    getCurrentRevision: () => get().canvasRevision,
    incrementRevision: () => {
      const state = get(), revision = state.canvasRevision + 1, context = state.projectExecutionContext;
      set({ canvasRevision: revision, globalCanvasRevision: state.globalCanvasRevision + 1,
        ...(context?.kind === 'canvas' ? { projectExecutionContext: { ...context, canvasRevision: revision } } : {}) });
      return revision;
    },
    showToast: vi.fn(), loadConversationsForProject: vi.fn(async () => {}), repairInterruptedForProject: vi.fn(async () => {}),
    repairNativeWorkConversationsOnFirstOpen: vi.fn(async () => {}),
    loadAgentTasksForProject: vi.fn(async () => {}), loadProjectMemoriesForProject: vi.fn(async () => {}),
    syncAllDramaAssetImagesFromNodes: vi.fn(), syncDramaAssetImageFromNode: vi.fn(),
  }));
  const opened = await store.getState().switchProject(first.canvasId);
  expect(opened, JSON.stringify(vi.mocked(store.getState().showToast).mock.calls)).toBe(first.canvasId);
  const capture = async () => {
    const saved = await repository.readNativeProjectCapture(owner);
    if (!saved) throw new Error('未读取到测试剧集');
    return saved.aggregate;
  };
  const save = vi.spyOn(repository, 'saveNativeEpisodeContent');
  return { store, owner, first, second, save, capture };
}

// 只挂起第一次原生写入。若调用在到达仓储之前已被拒绝，直接暴露门禁错误。
function pendingWrite() {
  let entered!: () => void;
  let reject!: (reason: Error) => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  return {
    write: () => new Promise<never>((_, fail) => { reject = fail; entered(); }),
    wait: (saving: Promise<boolean>) => Promise.race([started, saving.then(() => { throw new Error('未进入原生分集保存'); })]),
    fail: (error: Error) => reject(error),
  };
}

describe('本集资产清单格式', () => {
  it('仅角色清单可携带生图提示词和人物设定，拒绝多余媒体与访问器', () => {
    const read = vi.fn(() => '不得读取');
    const character = { ...entry(), imagePrompt: '  林夏，蓝外套，全身照  ',
      relationships: [{ targetName: '顾安', relation: '同事', privateData: '过滤' }],
      referenceImages: [{ prompt: '参考图历史' }] };
    Object.defineProperty(character, 'voiceNotes', { get: read });
    const normalized = normalizeEpisodeAssetRoster({ ...roster(), characters: [character],
      props: [entry({ kind: 'prop', id: 'prop-1', imagePrompt: '忽略', wardrobeDefault: '忽略' })] });
    expect(normalized.characters[0].imagePrompt).toBe('林夏，蓝外套，全身照');
    expect(normalized.characters[0].relationships).toEqual([{ targetName: '顾安', relation: '同事' }]);
    expect(normalized.characters[0]).not.toHaveProperty('referenceImages');
    expect(normalized.characters[0]).not.toHaveProperty('voiceNotes');
    expect(read).not.toHaveBeenCalled();
    expect(normalized.props[0]).not.toHaveProperty('imagePrompt');
    expect(normalized.props[0]).not.toHaveProperty('wardrobeDefault');
  });

  it('旧项目和未知格式缺省为空，不共享可变数组', () => {
    expect(normalizeEpisodeAssetRoster(undefined)).toEqual(emptyEpisodeAssetRoster());
    expect(normalizeEpisodeAssetRoster({ version: 2, characters: [entry()] })).toEqual(emptyEpisodeAssetRoster());
    expect(emptyEpisodeAssetRoster().characters).not.toBe(emptyEpisodeAssetRoster().characters);
    expect(normalizeEpisodeAssetRoster(roster())).toEqual(roster());
    expect(normalizeEpisodeAssetRoster(roster())).not.toHaveProperty('scenes');
  });

  it('场景清单独立归一化，保留绑定与来源版本并拒绝跨类别重复 ID', () => {
    const normalized = normalizeEpisodeAssetRoster({
      ...roster(),
      scenes: [
        entry({ id: 'scene-entry', kind: 'scene', name: ' 末班车站台 ', boundDramaAssetId: 'scene-1',
          appearances: [' 第一场 ', '第一场'], identity: '人物专属字段', ownerName: '道具专属字段' }),
        entry({ kind: 'scene', name: '与角色重复的 ID' }),
        entry({ id: 'wrong-scene-kind', kind: 'prop' }),
      ],
      sourceFingerprints: { scene: episodeScriptFingerprint('第一场 站台 夜') },
    });
    expect(normalized.scenes).toEqual([expect.objectContaining({
      id: 'scene-entry', kind: 'scene', name: '末班车站台', boundDramaAssetId: 'scene-1', appearances: ['第一场'],
    })]);
    expect(normalized.scenes?.[0]).not.toHaveProperty('identity');
    expect(normalized.scenes?.[0]).not.toHaveProperty('ownerName');
    expect(normalized.sourceFingerprints?.scene).toBe(episodeScriptFingerprint('第一场 站台 夜'));
    expect(normalizeEpisodeAssetRoster(normalized)).toEqual(normalized);
  });

  it('只保留白名单文本和本剧业务 ID，去重 ID 并拒绝种类混用', () => {
    const normalized = normalizeEpisodeAssetRoster({
      ...roster(), revision: 3,
      characters: [
        { ...entry(), aliases: [' 夏夏 ', '夏夏', ''], boundDramaAssetId: 'character-1',
          assetId: 'machine-file', filePath: 'not-a-field', ownerName: '不是人物字段' },
        entry({ name: '重复 ID' }),
        entry({ id: 'wrong-kind', kind: 'prop' }),
        entry({ id: 'entry-2', boundDramaAssetId: 'global/character-1' }),
      ],
      props: [entry({ id: 'prop-entry', kind: 'prop', name: '车票', ownerName: '林夏', identity: '不是道具字段' })],
      arbitrary: { secret: 'discard' },
      sourceFingerprints: { character: episodeScriptFingerprint('林夏登车'), scene: 'discard' },
    });
    expect(normalized.revision).toBe(3);
    expect(normalized.characters).toHaveLength(2);
    expect(normalized.characters[0]).toMatchObject({ aliases: ['夏夏'], boundDramaAssetId: 'character-1' });
    expect(normalized.characters[0]).not.toHaveProperty('assetId');
    expect(normalized.characters[0]).not.toHaveProperty('filePath');
    expect(normalized.characters[0]).not.toHaveProperty('ownerName');
    expect(normalized.characters[1]).not.toHaveProperty('boundDramaAssetId');
    expect(normalized.props[0]).toMatchObject({ ownerName: '林夏' });
    expect(normalized.props[0]).not.toHaveProperty('identity');
    expect(normalized).not.toHaveProperty('arbitrary');
    expect(normalized.sourceFingerprints).toEqual({ character: episodeScriptFingerprint('林夏登车') });
  });

  it('限制条目和文本尺寸，拒绝非纯对象与访问器，归一化不修改原值', () => {
    let getterCalled = false;
    const accessor = { ...entry(), id: 'accessor' };
    Object.defineProperty(accessor, 'name', { get: () => { getterCalled = true; return '不应读取'; } });
    const inherited = Object.create(entry()) as EpisodeAssetEntry;
    const raw = {
      ...roster(), revision: -1,
      characters: [accessor, inherited, ...Array.from({ length: 400 }, (_, index) => entry({
        id: `entry-${index}`, name: '字'.repeat(300), notes: '注'.repeat(5000), createdAt: -1, updatedAt: Number.NaN,
      }))],
    };
    const normalized = normalizeEpisodeAssetRoster(raw);
    expect(getterCalled).toBe(false);
    expect(normalized.revision).toBe(0);
    expect(normalized.characters.length).toBeLessThanOrEqual(EPISODE_ASSET_LIMITS.entriesPerKind);
    expect(normalized.characters[0]).toMatchObject({ createdAt: 0, updatedAt: 0 });
    expect(normalized.characters[0].name).toHaveLength(EPISODE_ASSET_LIMITS.name);
    expect(normalized.characters[0].notes).toHaveLength(EPISODE_ASSET_LIMITS.notes);
    expect(raw.characters[2].name).toHaveLength(300);
    expect(normalizeEpisodeAssetRoster(Object.create(roster()))).toEqual(emptyEpisodeAssetRoster());
  });

  it('正文指纹稳定且精确区分内容变化', () => {
    expect(episodeScriptFingerprint('林夏：上车。')).toBe(episodeScriptFingerprint('林夏：上车。'));
    expect(episodeScriptFingerprint('林夏：上车。')).not.toBe(episodeScriptFingerprint('林夏：下车。'));
    expect(episodeScriptFingerprint('台词\r\n')).not.toBe(episodeScriptFingerprint('台词\n'));
  });

  it('分集摘要保留已归一化清单和绑定，顶层项目不持有本集清单', () => {
    const record = { id: 'episode', parentId: 'owner', name: '第一集', episodeAssetRoster: {
      ...roster(), characters: [entry({ boundDramaAssetId: 'character-1' })],
      scenes: [entry({ id: 'scene-entry', kind: 'scene', name: '站台', boundDramaAssetId: 'scene-1' })],
    } };
    const summary = toProjectSummaryRecord(record);
    expect(summary?.episodeAssetRoster?.characters[0].boundDramaAssetId).toBe('character-1');
    expect(summary?.episodeAssetRoster?.scenes?.[0].boundDramaAssetId).toBe('scene-1');
    expect(toProjectSummaryRecord({ ...record, parentId: undefined })).not.toHaveProperty('episodeAssetRoster');
  });
});

describe('本集资产清单持久化门禁', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    vi.stubGlobal('crypto', webcrypto);
    vi.stubGlobal('window', { dispatchEvent: vi.fn() });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('保存到准确分集并递增版本，正式剧集资产库保持分离', async () => {
    const { store, owner, first, second, save, capture } = await arrange();
    const dramaAssets = { ...store.getState().dramaAssets, lastViewedAt: 10 };
    store.setState({ dramaAssets });
    await expect(store.getState().updateEpisodeAssetRoster(first.canvasId, roster(), 0)).resolves.toBe(true);
    const saved = await capture();
    const body = saved.episodeContents.find(item => item.episodeId === first.id);
    expect(body?.assetRoster).toMatchObject({ revision: 1, characters: [entry()] });
    expect(body).not.toHaveProperty('dramaAssets');
    expect(saved.content).toMatchObject({ projectId: owner, dramaAssets });
    expect(saved.episodeContents.find(item => item.episodeId === second.id)?.assetRoster).toBeUndefined();
    expect(store.getState().projects.find(item => item.id === second.canvasId)?.episodeAssetRoster).toBeUndefined();
    await expect(store.getState().updateEpisodeAssetRoster(first.canvasId, roster(), 0)).resolves.toBe(false);
    expect(store.getState().showToast).toHaveBeenCalledWith('分集素材清单已变化', 'error');
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('切到同剧另一集、加载中、导航中或失去父项目时都拒绝旧写入', async () => {
    const { store, owner, first, second, save, capture } = await arrange();
    const update = () => store.getState().updateEpisodeAssetRoster(first.canvasId, roster(), 0);
    store.setState({ currentProjectId: second.canvasId });
    await expect(update()).resolves.toBe(false);
    store.setState({ currentProjectId: first.canvasId, projectLoadStatus: 'loading' });
    await expect(update()).resolves.toBe(false);
    store.setState({ projectLoadStatus: 'ready', switchingProjectName: '第二集' });
    await expect(update()).resolves.toBe(false);
    store.setState(state => ({ switchingProjectName: null, projects: state.projects.filter(item => item.id !== owner) }));
    await expect(update()).resolves.toBe(false);
    expect(save).not.toHaveBeenCalled();
    expect((await capture()).episodeContents.every(item => !item.assetRoster)).toBe(true);
  });

  it('保存失败只撤回本次清单，保留期间修改的正文', async () => {
    const { store, first, save, capture } = await arrange();
    const pending = pendingWrite();
    save.mockImplementationOnce(pending.write);
    const saving = store.getState().updateEpisodeAssetRoster(first.canvasId, roster(), 0);
    await pending.wait(saving);
    store.setState(state => ({ projects: state.projects.map(project => project.id === first.canvasId
      ? { ...project, episodeScript: '后来修改的剧本' } : project) }));
    pending.fail(new Error('模拟保存失败'));
    await expect(saving).resolves.toBe(false);
    const latest = store.getState().projects.find(project => project.id === first.canvasId);
    expect(latest?.episodeScript).toBe('后来修改的剧本');
    expect(latest?.episodeAssetRoster).toBeUndefined();
    expect((await capture()).episodeContents.find(item => item.episodeId === first.id)?.assetRoster).toBeUndefined();
    expect(store.getState().showToast).toHaveBeenCalledWith('模拟保存失败', 'error');
  });

  it('清单按分集串行保存，旧保存失败后再接受下一份明确版本', async () => {
    const { store, first, save, capture } = await arrange();
    const pending = pendingWrite();
    save.mockImplementationOnce(pending.write);
    const oldSave = store.getState().updateEpisodeAssetRoster(first.canvasId, roster(), 0);
    await pending.wait(oldSave);
    const newer = { ...roster(), characters: [entry({ notes: '后来确认的新备注' })] };
    const nextSave = store.getState().updateEpisodeAssetRoster(first.canvasId, newer, 0);
    expect(save).toHaveBeenCalledTimes(1);
    pending.fail(new Error('旧保存失败'));
    await expect(oldSave).resolves.toBe(false);
    await expect(nextSave).resolves.toBe(true);
    expect(save).toHaveBeenCalledTimes(2);
    const expected = { revision: 1, characters: [expect.objectContaining({ notes: '后来确认的新备注' })] };
    expect(store.getState().projects.find(project => project.id === first.canvasId)?.episodeAssetRoster).toMatchObject(expected);
    expect((await capture()).episodeContents.find(item => item.episodeId === first.id)?.assetRoster).toMatchObject(expected);
    expect(store.getState().showToast).toHaveBeenCalledWith('旧保存失败', 'error');
  });

  it('先前正文保存失败不能连带撤销后来已经接受的清单', async () => {
    const { store, first, save, capture } = await arrange();
    const pending = pendingWrite();
    vi.spyOn(repository, 'updateNativeEpisodeComposite').mockImplementationOnce(pending.write);
    const savingText = store.getState().updateEpisodeCreative(first.canvasId, { script: '尚未保存的正文' });
    await pending.wait(savingText);
    const savingRoster = store.getState().updateEpisodeAssetRoster(first.canvasId, roster(), 0);
    expect(save).not.toHaveBeenCalled();
    pending.fail(new Error('正文保存失败'));
    await expect(savingText).resolves.toBe(false);
    await expect(savingRoster).resolves.toBe(true);
    expect(store.getState().projects.find(project => project.id === first.canvasId)?.episodeAssetRoster?.revision).toBe(1);
    expect((await capture()).episodeContents.find(item => item.episodeId === first.id)?.assetRoster?.revision).toBe(1);
    expect(store.getState().showToast).toHaveBeenCalledWith('正文保存失败', 'error');
  });
});
