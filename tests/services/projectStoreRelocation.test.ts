import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppState } from '../../src/store/useAppStore';
import type { ProjectNavigationContext } from '../../src/store/store.projects';
import { createProjectNavigationActions } from '../../src/store/projects/projectNavigationActions';
import { projectNativeCatalogEntry } from '../../src/store/nativeProjectView';
import * as registry from '../../src/services/projectStore/registryCache';
import * as client from '../../src/services/projectStore/client';
import { ProjectStoreClientError } from '../../src/services/projectStore/types';
import { unregisterFolderProject } from '../../src/services/projectStore/folderProjectRepository';
import { hideLegacyFolderFallback, readNativeProjectCapture, retireLegacyNativeIdbCopyIfPresent } from '../../src/services/indexedDb/nativeProjectRepository';
import { deleteProjectAuxiliaryDomainData } from '../../src/services/indexedDbService';

vi.mock('../../src/services/projectStore/client', () => ({
  projectStoreRelocate: vi.fn(), projectStoreProbeRoots: vi.fn(), projectStoreList: vi.fn(),
  projectStoreInspectCandidate: vi.fn(), projectStoreRollbackRelocation: vi.fn(), projectStoreRecoverBackup: vi.fn(),
}));
vi.mock('../../src/services/projectStore/folderProjectRepository', () => ({
  clearPersistedFolderCanvasCache: vi.fn(), deleteLocalOverviewSummary: vi.fn(),
  activateRegisteredFolderProject: vi.fn(), readFolderProjectOverview: vi.fn(), unregisterFolderProject: vi.fn(),
}));
vi.mock('../../src/services/projectStore/transferGuard', () => ({
  serializeProjectTransfers: (_id: string, work: () => Promise<unknown>) => work(),
}));
vi.mock('../../src/services/fileService', () => ({ registerNativeProjectFolders: vi.fn() }));
vi.mock('../../src/services/canvasDerivationGuard', () => ({ cancelProjectCanvasDerivations: vi.fn() }));
vi.mock('../../src/i18n', () => ({ t: (s: string) => s }));
vi.mock('../../src/services/chat/agentTaskControl', () => ({}));
vi.mock('../../src/services/scriptWorkbenchAppClose', () => ({}));
vi.mock('../../src/services/pollManager', () => ({}));
vi.mock('../../src/services/indexedDbService', () => ({ deleteProjectAuxiliaryDomainData: vi.fn() }));
vi.mock('../../src/services/indexedDb/nativeProjectRepository', () => ({
  hideLegacyFolderFallback: vi.fn(), readNativeProjectCapture: vi.fn(), retireLegacyNativeIdbCopyIfPresent: vi.fn(),
}));
vi.mock('../../src/services/projectStore/legacyNativeUpgrade', () => ({}));
vi.mock('../../src/services/projectTransfer/nativeProjectImportService', () => ({}));
vi.mock('../../src/services/projectModelRouter', () => ({}));
vi.mock('../../src/services/chat/assistantScope', () => ({}));
vi.mock('../../src/services/webviewRecoveryService', () => ({}));

const owner = 'p2-11111111-1111-4111-8111-111111111111';
const canvas = 'c2-22222222-2222-4222-8222-222222222222';
const candidate = { candidateId: 'desktop-picker' };
const entry = { projectId: owner, rootPath: '/new', name: '项目', kind: 'series', origin: 'external',
  updatedAt: 2, lastOpenedAt: 2, storageFormat: 'folder-v1', rollbackId: 'restore' } as const;
const original = { ...entry, rootPath: '/old', hasCachedCover: false };
function fixture(active = true) {
  const state = {
    currentProjectId: active ? canvas : null, projectLoadStatus: 'ready', projectExecutionContext: { projectId: owner },
    projects: [{ id: owner, nativeView: { projectId: owner, episodeId: null } },
      { id: canvas, nativeView: { projectId: owner, episodeId: 'e2-1' } }],
    agentTasks: [], nodes: [], edges: [], groups: [], dramaAssets: {},
    refreshProjectCatalog: vi.fn(async () => {}), showToast: vi.fn(), hasUnsavedNativeProjectWriteBlock: () => false,
    loadConversationsForProject: vi.fn(async () => {}), loadAgentTasksForProject: vi.fn(async () => {}),
    loadProjectMemoriesForProject: vi.fn(async () => {}), repairInterruptedForProject: vi.fn(async () => {}),
  };
  let seq = 0;
  const get = () => state as unknown as AppState;
  const set = (patch: Partial<AppState> | ((current: AppState) => Partial<AppState>)) => {
    Object.assign(state, typeof patch === 'function' ? patch(get()) : patch);
  };
  const context = {
    nativeBinding: (item?: { nativeView?: unknown }) => item?.nativeView, nativeRuntime: new WeakMap(),
    beginProjectSwitch: () => ++seq, getProjectSwitchSequence: () => seq,
    isNativeProjectReadyForDelivery: vi.fn(() => true), projectImportsApplying: new Set(),
    hasMediaImportBlockingNavigation: () => false, waitForProjectSaveQueue: async () => {},
    clearProjectSnapshot: vi.fn(), rememberActiveProject: vi.fn(), nativeKnownIds: new Set(),
    loadProjectCatalog: vi.fn(async () => ({ project: { id: owner }, canvasIds: [canvas] })),
    activateNativeProject: vi.fn(async (...args: unknown[]) => { state.projectLoadStatus = 'ready'; return String(args[3]); }),
  };
  const actions = createProjectNavigationActions(set as Parameters<typeof createProjectNavigationActions>[0], get,
    {} as Parameters<typeof createProjectNavigationActions>[2], context as unknown as ProjectNavigationContext);
  Object.assign(state, actions, { refreshProjectCatalog: vi.fn(async () => {}) });
  return { state, actions, context, get };
}

function closedProject(kind: 'standalone' | 'series' = 'standalone') {
  const { state, context, actions, get } = fixture(false);
  const fresh = 'c2-33333333-3333-4333-8333-333333333333';
  const project = { id: owner, name: entry.name, kind, createdAt: 1, updatedAt: 2, epoch: 1,
    dataFolder: owner, storageRootRef: owner, storageBindings: [] };
  const episodes = kind === 'series' ? [canvas, fresh].map((canvasId, i) => ({
    id: `e2-${i}`, projectId: owner, canvasId, name: `分集 ${i}`, orderRank: 2 - i, createdAt: 1, updatedAt: 2,
    epoch: 1, revision: 1, settingsPolicy: { mode: 'inherit' as const, overrides: {} },
  })) : [];
  const catalog = { dataModel: 'native' as const, project, episodes,
    episodeIds: episodes.map((item) => item.id), canvasIds: episodes.length ? [canvas, fresh] : [fresh] };
  const other = projectNativeCatalogEntry({ ...catalog, project: { ...project, id: 'p2-other', kind: 'standalone' },
    episodes: [], episodeIds: [], canvasIds: ['c2-other'] });
  const current = get();
  current.projects = projectNativeCatalogEntry(episodes.length ? catalog : { ...catalog, canvasIds: [canvas] });
  current.saveCurrentProject = vi.fn(async () => undefined);
  const switched = vi.spyOn(current, 'switchProject');
  state.refreshProjectCatalog.mockImplementation(async () => {
    current.projects = [...other, ...projectNativeCatalogEntry(catalog).reverse()];
  });
  context.loadProjectCatalog.mockResolvedValue(catalog);
  vi.mocked(client.projectStoreInspectCandidate).mockResolvedValue({
    kind: 'clone-conflict', projectId: owner, name: entry.name, projectKind: kind,
    candidateRootPath: '/new', registeredRootPath: '/old', registeredRootExists: false,
  });
  vi.mocked(client.projectStoreRelocate).mockResolvedValue({ ...entry, kind });
  const open = () => actions.openExternalFolderProject({ mode: 'relocate-existing', candidate });
  return { state, context, current, switched, open, fresh };
}

describe('project relocation', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke: vi.fn() } });
    registry.rememberFolderRegistryEntry(original);
    registry.setActiveFolderProjectId(owner);
    vi.mocked(client.projectStoreRelocate).mockResolvedValue(entry);
    vi.mocked(client.projectStoreProbeRoots).mockResolvedValue([{ projectId: owner, status: 'online' }]);
  });
  afterEach(() => { registry.forgetFolderRegistryEntry(owner); vi.unstubAllGlobals(); });
  describe('从列表移除', () => {
    beforeEach(() => {
      registry.setActiveFolderProjectId(null);
      vi.mocked(unregisterFolderProject).mockReset().mockResolvedValue(true);
      vi.mocked(hideLegacyFolderFallback).mockReset().mockResolvedValue(undefined);
    });
    it('脱机时不读工程库，不清理旧副本、任务及项目域数据', async () => {
      const { actions, state, context } = fixture(false);
      state.projectLoadStatus = 'error';
      await actions.deleteProject(owner, { unregisterOnly: true });
      expect(hideLegacyFolderFallback).toHaveBeenCalledWith(owner);
      expect(unregisterFolderProject).toHaveBeenCalledWith(owner);
      expect(readNativeProjectCapture).not.toHaveBeenCalled();
      expect(retireLegacyNativeIdbCopyIfPresent).not.toHaveBeenCalled();
      expect(deleteProjectAuxiliaryDomainData).not.toHaveBeenCalled();
      expect(state.projects).toEqual([]);
      expect(context.projectImportsApplying.size).toBe(0);
    });
    it('拒绝单集，从当前项目返回失败或有任务时保留全部登记', async () => {
      const { actions, get, context, state } = fixture();
      const leave = vi.fn(async () => false);
      get().returnToStartPage = leave;
      await actions.deleteProject(canvas, { unregisterOnly: true });
      expect(leave).not.toHaveBeenCalled();
      await actions.deleteProject(owner, { unregisterOnly: true });
      expect(leave).toHaveBeenCalledOnce();
      context.isNativeProjectReadyForDelivery.mockReturnValue(false);
      await actions.deleteProject(owner, { unregisterOnly: true });
      expect(leave).toHaveBeenCalledOnce();
      expect(hideLegacyFolderFallback).not.toHaveBeenCalled();
      expect(unregisterFolderProject).not.toHaveBeenCalled();
      expect(state.projects).toHaveLength(2);
    });
    it('隐藏标记写入失败时不注销，原生注销失败保留卡片且允许重试', async () => {
      const { actions, state, context } = fixture(false);
      vi.mocked(hideLegacyFolderFallback).mockRejectedValueOnce(new Error('数据库不可用'));
      await actions.deleteProject(owner, { unregisterOnly: true });
      expect(unregisterFolderProject).not.toHaveBeenCalled();
      vi.mocked(unregisterFolderProject).mockRejectedValueOnce(new Error('注册表写入失败'));
      await actions.deleteProject(owner, { unregisterOnly: true });
      expect(state.projects).toHaveLength(2);
      expect(context.projectImportsApplying.size).toBe(0);
      await actions.deleteProject(owner, { unregisterOnly: true });
      expect(state.projects).toEqual([]);
    });
  });
  describe('恢复工程库备份', () => {
    const backup = { fileName: 'snapshot.db', createdAt: 1, bytes: 100 };
    beforeEach(() => {
      registry.setActiveFolderProjectId(null);
      vi.mocked(client.projectStoreRecoverBackup).mockReset().mockResolvedValue(backup);
    });
    it.each(['corrupt', 'directoryUnavailable'] as const)('只向项目库传递打开目标时的 %s 错误', async (code) => {
      const { current, context, state } = closedProject();
      const error = new ProjectStoreClientError({ code, message: '目标工程库不可用', recoverable: true });
      context.activateNativeProject.mockRejectedValue(error);
      await expect(current.switchProject(canvas, { throwOnFolderOpenError: true })).rejects.toBe(error);
      expect(state.showToast).not.toHaveBeenCalled();
      expect(current.switchingProjectName).toBeNull();
      expect(await current.switchProject(canvas)).toBeUndefined();
      expect(state.showToast).toHaveBeenCalledExactlyOnceWith(error.message, 'error');
    });
    it('保存源画布失败时不提示恢复目标工程库', async () => {
      const { current, context, state } = closedProject();
      const error = new ProjectStoreClientError({ code: 'corrupt', message: '源画布保存失败', recoverable: true });
      vi.mocked(current.saveCurrentProject).mockRejectedValueOnce(error);
      expect(await current.switchProject(canvas, { throwOnFolderOpenError: true })).toBeUndefined();
      expect(context.activateNativeProject).not.toHaveBeenCalled();
      expect(state.showToast).toHaveBeenCalledWith(error.message, 'error');
    });
    it('已撤销的打开请求不再弹出恢复提示', async () => {
      const { current, context, state } = closedProject();
      const controller = new AbortController();
      context.activateNativeProject.mockImplementationOnce(async () => {
        controller.abort();
        throw new ProjectStoreClientError({ code: 'corrupt', message: '库损坏', recoverable: true });
      });
      expect(await current.switchProject(canvas, { signal: controller.signal, throwOnFolderOpenError: true })).toBeUndefined();
      expect(context.activateNativeProject).toHaveBeenCalledOnce();
      expect(state.showToast).not.toHaveBeenCalled();
      expect(current.switchingProjectName).toBeNull();
    });
    it('打开窗口绑定所选目录和快照，失败保留原登记并释放占用，项目库仍可按 ID 恢复', async () => {
      const { actions, context, state } = fixture(false);
      vi.mocked(client.projectStoreRecoverBackup).mockRejectedValueOnce(new Error('目录不匹配'));
      expect(await actions.recoverFolderProjectBackup(owner, backup.fileName, candidate)).toBe(false);
      expect(client.projectStoreRecoverBackup).toHaveBeenCalledWith(owner, backup.fileName, candidate);
      expect(state.showToast).toHaveBeenCalledWith('目录不匹配', 'error');
      expect(state.refreshProjectCatalog).not.toHaveBeenCalled();
      expect(registry.getRegisteredFolderEntry(owner)?.rootPath).toBe('/old');
      expect(context.projectImportsApplying.size).toBe(0);
      expect(await actions.recoverFolderProjectBackup(owner)).toBe(true);
      expect(client.projectStoreRecoverBackup).toHaveBeenLastCalledWith(owner, undefined, undefined);
      expect(state.refreshProjectCatalog).toHaveBeenCalledTimes(1);
      expect(context.projectImportsApplying.size).toBe(0);
    });
    it('正在编辑任一分集时拒绝回滚整部剧，已有连接也不得被关闭', async () => {
      const { actions, state } = fixture();
      expect(await actions.recoverFolderProjectBackup(owner)).toBe(false);
      expect(state.currentProjectId).toBe(canvas);
      registry.setActiveFolderProjectId(owner);
      expect(await fixture(false).actions.recoverFolderProjectBackup(owner, backup.fileName, candidate)).toBe(false);
      expect(client.projectStoreRecoverBackup).not.toHaveBeenCalled();
    });
    it('目标项目或当前项目有草稿或任务时不恢复', async () => {
      const { actions, context } = fixture(false);
      context.isNativeProjectReadyForDelivery.mockReturnValue(false);
      expect(await actions.recoverFolderProjectBackup(owner)).toBe(false);
      const active = fixture();
      active.context.isNativeProjectReadyForDelivery.mockReturnValueOnce(true).mockReturnValueOnce(false);
      expect(await active.actions.recoverFolderProjectBackup('p2-other', backup.fileName, candidate)).toBe(false);
      expect(client.projectStoreRecoverBackup).not.toHaveBeenCalled();
    });
    it('恢复期间阻止同项目重复操作，视图改变后不再自动打开', async () => {
      const { actions, context } = fixture(false);
      let complete!: (result: typeof backup) => void;
      vi.mocked(client.projectStoreRecoverBackup).mockReturnValueOnce(new Promise((resolve) => { complete = resolve; }));
      const pending = actions.recoverFolderProjectBackup(owner, backup.fileName, candidate);
      expect(context.projectImportsApplying.has(canvas)).toBe(true);
      expect(await actions.recoverFolderProjectBackup(owner)).toBe(false);
      context.beginProjectSwitch();
      complete(backup);
      expect(await pending).toBe(false);
      expect(client.projectStoreRecoverBackup).toHaveBeenCalledTimes(1);
      expect(context.projectImportsApplying.size).toBe(0);
    });
  });
  it('重新加载当前分集并恢复项目域面板', async () => {
    const { actions, context, state } = fixture();
    expect(await actions.relocateFolderProject(owner, candidate)).toBe(true);
    expect(context.activateNativeProject.mock.calls[0]?.at(3)).toBe(canvas);
    expect(state.loadConversationsForProject).toHaveBeenCalledWith(canvas);
    expect(state.loadProjectMemoriesForProject).toHaveBeenCalledWith(owner);
    expect(registry.getRegisteredFolderEntry(owner)?.rootPath).toBe('/new');
    expect(context.projectImportsApplying.size).toBe(0);
  });
  it('打开同 ID 文件夹按搬家重绑时复用同一校验，保留分集', async () => {
    const { actions, context } = fixture();
    vi.mocked(client.projectStoreInspectCandidate).mockResolvedValue({
      kind: 'clone-conflict', projectId: owner, name: '项目', projectKind: 'series',
      candidateRootPath: '/new', registeredRootPath: '/old', registeredRootExists: true,
    });
    expect(await actions.openExternalFolderProject({ mode: 'relocate-existing', candidate })).toBe(canvas);
    expect(client.projectStoreRelocate).toHaveBeenCalledWith(owner, candidate);
    expect(context.activateNativeProject).toHaveBeenCalledTimes(1);
  });
  describe('关闭后打开同 ID 文件夹并重绑', () => {
    beforeEach(() => { vi.useFakeTimers(); registry.setActiveFolderProjectId(null); });
    afterEach(() => { vi.useRealTimers(); });
    it('按归属找到刷新后的普通项目画布，跳过同名项目及旧画布', async () => {
      const { current, context, switched, open, fresh } = closedProject();
      expect(current.projects.map((row) => row.id)).toEqual([canvas]);
      expect(await open()).toBe(fresh);
      expect(switched).toHaveBeenCalledWith(fresh);
      expect(context.rememberActiveProject).toHaveBeenCalledWith(fresh);
      expect(current.loadProjectMemoriesForProject).toHaveBeenCalledWith(owner);
    });
    it('剧集仍从顶层项目按分集顺序进入第一集', async () => {
      const { switched, open, fresh } = closedProject('series');
      expect(await open()).toBe(fresh);
      expect(switched).toHaveBeenCalledWith(owner);
    });
    it('刷新后缺少所属导航项时明确报错，不切换同名项目', async () => {
      const { state, current, switched, open } = closedProject();
      state.refreshProjectCatalog.mockImplementation(async () => {
        current.projects = current.projects.map((row) => ({ ...row, nativeView: { projectId: 'p2-other' } }));
      });
      await expect(open()).rejects.toThrow('项目已登记，但目录刷新失败，请重试');
      expect(switched).not.toHaveBeenCalled();
    });
    it('目录刷新时用户已切到其他项目，不抢回画布', async () => {
      const { state, current, switched, open } = closedProject();
      state.refreshProjectCatalog.mockImplementation(async () => { current.currentProjectId = 'c2-other'; });
      expect(await open()).toBeUndefined();
      expect(switched).not.toHaveBeenCalled();
    });
    it('重绑失败不切换，保留原登记', async () => {
      const { switched, open } = closedProject();
      vi.mocked(client.projectStoreRelocate).mockRejectedValueOnce(new Error('offline'));
      expect(await open()).toBeUndefined();
      expect(switched).not.toHaveBeenCalled();
      expect(registry.getRegisteredFolderEntry(owner)?.rootPath).toBe('/old');
    });
    it('重绑后的画布加载失败不返回已打开', async () => {
      const { context, state, open } = closedProject();
      context.activateNativeProject.mockRejectedValueOnce(new Error('invalid view'));
      expect(await open()).toBeUndefined();
      expect(state.showToast).toHaveBeenCalledWith('invalid view', 'error');
      expect(registry.getRegisteredFolderEntry(owner)?.rootPath).toBe('/new');
    });
  });
  it('文件正在发布时禁止移动，项目切换时也拒绝新发布', async () => {
    const { actions } = fixture();
    registry.registerFolderProjectMembers(owner, [canvas]);
    await registry.withFolderMediaPublication(canvas, async () => {
      expect(await actions.relocateFolderProject(owner, candidate)).toBe(false);
      expect(client.projectStoreRelocate).not.toHaveBeenCalled();
    });
    const release = registry.beginFolderRelocation(owner);
    expect(release).toBeTypeOf('function');
    try {
      await expect(registry.withFolderMediaPublication(canvas, async () => true)).rejects.toThrow('目录已变化');
    } finally { release?.(); }
  });
  it('回退也失败时保留当前草稿并禁止以旧画布覆盖新目录', async () => {
    const { actions, context, state } = fixture();
    const nodes = state.nodes;
    context.activateNativeProject.mockRejectedValueOnce(new Error('invalid view'));
    vi.mocked(client.projectStoreRollbackRelocation).mockRejectedValueOnce(new Error('offline'));
    expect(await actions.relocateFolderProject(owner, candidate)).toBe(false);
    expect(state.nodes).toBe(nodes);
    expect(state.projectLoadStatus).toBe('error');
    expect(state.projectExecutionContext).toBeNull();
    expect(context.projectImportsApplying.size).toBe(0);
  });
  it('存在草稿或任务时不发起改址', async () => {
    const { actions, context } = fixture();
    context.isNativeProjectReadyForDelivery.mockReturnValue(false);
    expect(await actions.relocateFolderProject(owner, candidate)).toBe(false);
    expect(client.projectStoreRelocate).not.toHaveBeenCalled();
  });
  it('检查失败不丢失编辑上下文', async () => {
    const { actions, state } = fixture();
    const before = state.projectExecutionContext;
    vi.mocked(client.projectStoreRelocate).mockRejectedValueOnce(new Error('read-only'));
    expect(await actions.relocateFolderProject(owner, candidate)).toBe(false);
    expect(state.projectExecutionContext).toBe(before);
    expect(state.projectLoadStatus).toBe('ready');
    expect(registry.getRegisteredFolderEntry(owner)?.rootPath).toBe('/old');
  });
  it('新目录重载失败回到原目录并保留画布', async () => {
    const { actions, context, state } = fixture();
    context.activateNativeProject.mockRejectedValueOnce(new Error('invalid view'));
    registry.rememberFolderConversationOwner('chat', owner);
    registry.rememberFolderTaskOwner('task', owner);
    registry.rememberFolderMemoryOwner('memory', owner);
    vi.mocked(client.projectStoreRollbackRelocation).mockResolvedValue(original);
    expect(await actions.relocateFolderProject(owner, candidate)).toBe(false);
    expect(client.projectStoreRollbackRelocation).toHaveBeenCalledWith(owner, 'restore');
    expect(registry.resolveFolderProjectOwner(canvas)).toBe(owner);
    expect(registry.resolveFolderOwnerByConversation('chat')).toBe(owner);
    expect(registry.resolveFolderOwnerByTask('task')).toBe(owner);
    expect(registry.resolveFolderOwnerByMemory('memory')).toBe(owner);
    expect(registry.getRegisteredFolderEntry(owner)?.rootPath).toBe('/old');
    expect(state.projectLoadStatus).toBe('ready');
  });
  it('非活动项目只重绑，旧列表晚到不能覆盖新地址', async () => {
    const { actions, context } = fixture(false);
    registry.setActiveFolderProjectId('unrelated');
    let resolve!: (rows: typeof original[]) => void;
    vi.mocked(client.projectStoreList).mockReturnValueOnce(new Promise(r => { resolve = r; }));
    const pending = registry.refreshFolderRegistryCache();
    expect(await actions.relocateFolderProject(owner, candidate)).toBe(true);
    resolve([original]);
    await pending;
    expect(registry.getRegisteredFolderEntry(owner)?.rootPath).toBe('/new');
    expect(context.activateNativeProject).not.toHaveBeenCalled();
    expect(registry.getActiveFolderProjectId()).toBe('unrelated');
    registry.setActiveFolderProjectId(null);
  });
});
