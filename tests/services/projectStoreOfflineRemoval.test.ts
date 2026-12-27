import { webcrypto } from 'node:crypto';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createNativeProject, listNativeProjectIdentities, listNativeProjects,
} from '../../src/services/indexedDb/nativeProjectRepository';
import * as registry from '../../src/services/projectStore/registryCache';
import * as client from '../../src/services/projectStore/client';
import { listFolderProjectIdentities } from '../../src/services/projectStore/folderProjectRepository';
import { createProjectNavigationActions } from '../../src/store/projects/projectNavigationActions';
import type { ProjectNavigationContext } from '../../src/store/store.projects';
import type { AppState } from '../../src/store/useAppStore';

vi.mock('../../src/i18n', () => ({ t: (text: string) => text }));
vi.mock('../../src/services/fileService', () => ({ isTauriEnv: () => true }));
vi.mock('../../src/services/pollManager', () => ({}));
vi.mock('../../src/services/scriptWorkbenchAppClose', () => ({}));
vi.mock('../../src/services/chat/agentTaskControl', () => ({}));
vi.mock('../../src/services/canvasDerivationGuard', () => ({}));
vi.mock('../../src/services/indexedDbService', () => ({}));
vi.mock('../../src/services/projectStore/legacyNativeUpgrade', () => ({}));
vi.mock('../../src/services/projectTransfer/nativeProjectImportService', () => ({}));
vi.mock('../../src/services/projectModelRouter', () => ({}));
vi.mock('../../src/services/webviewRecoveryService', () => ({}));

const projectId = 'p2-11111111-1111-4111-8111-111111111111';
const canvas = 'c2-22222222-2222-4222-8222-222222222222';
const other = 'p2-33333333-3333-4333-8333-333333333333';
const overviewKey = 'ai-canvas:folder-project-overviews-v1';
const values = new Map<string, string>();
const unregister = vi.fn(async () => true);
let factory: IDBFactory;

beforeEach(() => {
  factory = new IDBFactory();
  vi.stubGlobal('crypto', webcrypto);
  vi.stubGlobal('indexedDB', factory);
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  values.clear();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  unregister.mockClear();
});
afterEach(() => {
  registry.forgetFolderRegistryEntry(projectId);
  registry.setActiveFolderProjectId(null);
  vi.unstubAllGlobals();
});

async function fixture(status = 'offline', rootPath = '/Volumes/项目/已移走', series = false) {
  const entry = { projectId, rootPath, name: '目录项目', kind: series ? 'series' : 'standalone',
    origin: 'external', updatedAt: 2, lastOpenedAt: 2, storageFormat: 'folder-v1', hasCachedCover: false };
  let registered = true;
  const invoke = vi.fn(async (command: string, args?: { projectId?: string }) => {
    if (command === 'project_store_list') return registered ? [entry] : [];
    if (command === 'project_store_probe_roots') return [{ projectId, status }];
    if (command === 'project_store_unregister' && args?.projectId === projectId) {
      const removed = await unregister();
      registered = false;
      return removed;
    }
    throw new Error('校验项目目录链失败');
  });
  vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke } });
  await registry.refreshFolderRegistryCache();
  await registry.probeFolderProjectRoots([projectId]);
  registry.registerFolderProjectMembers(projectId, [canvas]);
  values.set(overviewKey, JSON.stringify({ [projectId]: {}, [other]: {} }));
  invoke.mockClear();
  const state = {
    currentProjectId: null, projectLoadStatus: 'ready', switchingProjectName: null, showToast: vi.fn(),
    projects: [
      ...(series ? [{ id: projectId, nativeView: { projectId, episodeId: null } }] : []),
      { id: canvas, nativeView: { projectId, episodeId: series ? 'episode' : null } },
      { id: other, nativeView: { projectId: other, episodeId: null } },
    ],
  } as unknown as AppState;
  const locks = new Set<string>();
  const loadProjectCatalog = vi.fn(async () => ({ projects: state.projects, native: [] }));
  const context = {
    loadProjectCatalog,
    nativeBinding: (item?: { nativeView?: unknown }) => item?.nativeView, nativeRuntime: new WeakMap(),
    beginProjectSwitch: () => 0, getProjectSwitchSequence: () => 0,
    isNativeProjectReadyForDelivery: () => !locks.size, projectImportsApplying: locks,
  } as unknown as ProjectNavigationContext;
  const set = (patch: Partial<AppState> | ((state: AppState) => Partial<AppState>)) => {
    Object.assign(state, typeof patch === 'function' ? patch(state) : patch);
  };
  const actions = createProjectNavigationActions(set, () => state,
    {} as Parameters<typeof createProjectNavigationActions>[2], context);
  const remove = (id = series ? projectId : canvas) => actions.deleteProject(id, {
    recycleMedia: false, offlineRegistration: { projectId, rootPath },
  });
  return { invoke, state, locks, remove, restore: () => { registered = true; },
    refresh: actions.refreshProjectCatalog, loadProjectCatalog };
}

describe('目录缓存与备份恢复', () => {
  it.each(['目录项目', '恢复前的名称'])('重复加载保留备份中的真实身份，登记名称为 %s', async (name) => {
    const { invoke } = await fixture('online');
    const project = { id: projectId, name, kind: 'standalone', updatedAt: 1 };
    const read = vi.spyOn(client, 'projectStoreRead').mockResolvedValue({
      project, episodes: [], canvases: [{ id: canvas }],
    });
    try {
      const [first] = await listFolderProjectIdentities();
      expect(first.project).toEqual(project);
      expect(await listFolderProjectIdentities()).toEqual([first]);
      expect(read).toHaveBeenCalledOnce();
      expect(values.get(overviewKey)).not.toContain('/Volumes/');

      const next = { ...registry.getRegisteredFolderEntry(projectId)!, updatedAt: 3, name: '随后更新' };
      invoke.mockResolvedValueOnce([next]);
      const [changed] = await listFolderProjectIdentities();
      expect(changed.project).toEqual({ ...project, updatedAt: 3, name: '随后更新' });
      expect(read).toHaveBeenCalledOnce();
    } finally {
      read.mockRestore();
    }
  });

  it('旧版摘要仍采用后续登记信息，无须读取离线工程库', async () => {
    const { invoke } = await fixture();
    values.set(overviewKey, JSON.stringify({
      [projectId]: { project: { id: projectId, name: '旧名称', kind: 'series', updatedAt: 1 }, episodes: [], canvasIds: [canvas] },
    }));
    const [cached] = await listFolderProjectIdentities();
    expect(cached.project).toMatchObject({ name: '目录项目', kind: 'standalone', updatedAt: 2 });
    expect(invoke.mock.calls.map(([cmd]) => cmd)).toEqual(['project_store_list']);
  });
});

describe('脱机目录只移除本机登记', () => {
  it.each([
    ['offline', 'D:\\项目\\已删除', false],
    ['timeout', '\\\\nas\\项目\\移走', true],
    ['mismatch', '/mnt/data/项目', false],
    ['offline', '/Volumes/移动盘/项目', true],
  ] as const)('%s %s 不读取项目或回收素材', async (status, path, series) => {
    const { state, invoke, remove, locks } = await fixture(status, path, series);
    state.currentProjectId = other;
    registry.setActiveFolderProjectId(other);
    await remove();
    expect(invoke.mock.calls.map(([cmd]) => cmd)).toEqual(['project_store_unregister']);
    expect(state.projects.map(({ id }) => id)).toEqual([other]);
    expect(state.currentProjectId).toBe(other);
    expect(registry.getActiveFolderProjectId()).toBe(other);
    expect(registry.resolveFolderProjectOwner(canvas)).toBeNull();
    expect(registry.getCachedProbeStatus(projectId)).toBeUndefined();
    expect(JSON.parse(values.get(overviewKey)!)).toEqual({ [other]: {} });
    expect(JSON.stringify([...values])).not.toContain('目录项目');
    expect(JSON.stringify([...values])).not.toContain(path.split(/[/\\]/).at(-1));
    expect(locks.size).toBe(0);
  });

  it('保留原库，只屏蔽已移除的副本，重新登记目录后目录优先', async () => {
    await createNativeProject({ projectId, name: '旧副本', kind: 'series' }, { factory });
    await createNativeProject({ projectId: other, name: '未迁移', kind: 'series' }, { factory });
    const { remove, restore } = await fixture('offline', '/old', true);
    await remove();
    expect((await listNativeProjects()).map(p => p.name)).toEqual(['未迁移']);
    expect((await listNativeProjectIdentities()).map(item => item.project.name)).toEqual(['未迁移']);
    expect((await listNativeProjects({ factory })).map(p => p.name)).toContain('旧副本');
    restore();
    expect((await listNativeProjectIdentities()).map(item => item.project.name)).toEqual(['目录项目', '未迁移']);
  });

  it('原生拒绝后保留登记、缓存并释放锁，允许重试', async () => {
    const { remove, state, locks } = await fixture();
    const before = [...values];
    unregister.mockRejectedValueOnce(new Error('registry unavailable'));
    await remove();
    expect(state.showToast).toHaveBeenCalledWith('未能从列表移除项目，请重试', 'error');
    expect(state.projects).toHaveLength(2);
    expect(registry.resolveFolderProjectOwner(canvas)).toBe(projectId);
    expect([...values]).toEqual(before);
    expect(locks.size).toBe(0);
    await remove();
    expect(state.projects).toHaveLength(1);
  });

  it('分集、当前项目、导航中、迁移中或登记已变化时拒绝移除', async () => {
    const { remove, state, invoke } = await fixture('offline', '/old', true);
    await remove(canvas);
    state.currentProjectId = canvas;
    await remove();
    state.currentProjectId = null;
    state.switchingProjectName = '打开中';
    await remove();
    state.switchingProjectName = null;
    const release = registry.beginFolderRelocation(projectId)!;
    try { await remove(); } finally { release(); }
    registry.replaceFolderLocation({ ...registry.getRegisteredFolderEntry(projectId)!, rootPath: '/new' });
    await remove();
    expect(invoke).not.toHaveBeenCalled();
    expect(state.projects).toHaveLength(3);
    expect(registry.getRegisteredFolderEntry(projectId)?.rootPath).toBe('/new');
  });

  it('迟到的旧列表与探测结果不能恢复移除的登记', async () => {
    const { invoke, remove } = await fixture();
    const old = registry.getRegisteredFolderEntry(projectId)!;
    let resume!: () => void;
    const pending = new Promise<void>(resolve => { resume = resolve; });
    invoke.mockImplementationOnce(async () => { await pending; return [old]; })
      .mockImplementationOnce(async () => { await pending; return [{ projectId, status: 'online' }]; });
    const refresh = registry.refreshFolderRegistryCache();
    const probe = registry.probeFolderProjectRoots([projectId]);
    try { await remove(); } finally { resume(); }
    await Promise.all([refresh, probe]);
    expect(registry.getRegisteredFolderEntry(projectId)).toBeUndefined();
    expect(registry.getCachedProbeStatus(projectId)).toBeUndefined();
  });

  it('自动打开失败后仍能移除最后一个脱机项目', async () => {
    const { state, remove } = await fixture();
    state.projects = state.projects.slice(0, 1);
    state.projectLoadStatus = 'error';
    await remove();
    expect(state.projects).toEqual([]);
    expect(state.projectLoadStatus).toBe('ready');
  });

  it('移除后才失败的目录读取不能补回占位卡片', async () => {
    const { invoke, remove } = await fixture();
    const entry = registry.getRegisteredFolderEntry(projectId)!;
    let fail!: () => void;
    invoke.mockResolvedValueOnce([entry]).mockImplementationOnce(() => new Promise((_, reject) => {
      fail = () => reject(new Error('离线'));
    }));
    const pending = listNativeProjectIdentities();
    await vi.waitFor(() => expect(fail).toBeTypeOf('function'));
    try { await remove(); } finally { fail(); }
    expect(await pending).toEqual([]);
  });

  it('刷新结果在注销后返回时，不覆盖当前列表', async () => {
    const { state, remove, refresh, loadProjectCatalog } = await fixture();
    const projects = [...state.projects];
    let finish!: () => void;
    loadProjectCatalog.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ projects, native: [] });
    }));
    const pending = refresh();
    try { await remove(); } finally { finish(); }
    await pending;
    expect(state.projects.map(p => p.id)).toEqual([other]);
  });
});
