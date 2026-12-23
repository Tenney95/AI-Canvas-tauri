import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppState } from '../../src/store/useAppStore';
import type { ProjectNavigationContext } from '../../src/store/store.projects';
import { createProjectNavigationActions } from '../../src/store/projects/projectNavigationActions';
import * as registry from '../../src/services/projectStore/registryCache';
import * as client from '../../src/services/projectStore/client';

vi.mock('../../src/services/projectStore/client', () => ({
  projectStoreRelocate: vi.fn(), projectStoreProbeRoots: vi.fn(), projectStoreList: vi.fn(),
  projectStoreInspectCandidate: vi.fn(), projectStoreRollbackRelocation: vi.fn(),
}));
vi.mock('../../src/services/projectStore/folderProjectRepository', () => ({
  clearPersistedFolderCanvasCache: vi.fn(), deleteLocalOverviewSummary: vi.fn(),
  activateRegisteredFolderProject: vi.fn(), readFolderProjectOverview: vi.fn(),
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
vi.mock('../../src/services/indexedDbService', () => ({}));
vi.mock('../../src/services/indexedDb/nativeProjectRepository', () => ({}));
vi.mock('../../src/services/projectStore/legacyNativeUpgrade', () => ({}));
vi.mock('../../src/services/projectTransfer/nativeProjectImportService', () => ({}));
vi.mock('../../src/services/projectModelRouter', () => ({}));
vi.mock('../../src/store/store.utils', () => ({}));
vi.mock('../../src/store/nativeProjectView', () => ({}));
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
    projects: [{ id: owner, nativeView: { projectId: owner } }, { id: canvas, nativeView: { projectId: owner } }],
    agentTasks: [], nodes: [], edges: [], groups: [], dramaAssets: {},
    refreshProjectCatalog: vi.fn(async () => {}), showToast: vi.fn(), hasUnsavedNativeProjectWriteBlock: () => false,
    loadConversationsForProject: vi.fn(async () => {}), loadAgentTasksForProject: vi.fn(async () => {}),
    loadProjectMemoriesForProject: vi.fn(async () => {}), repairInterruptedForProject: vi.fn(async () => {}),
  };
  let seq = 0;
  const set = (v: Partial<AppState>) => { Object.assign(state, v); };
  const get = () => state as unknown as AppState;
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
  return { state, actions, context };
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
