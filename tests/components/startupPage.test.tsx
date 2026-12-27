/**
 * startupPage — 回归测试：project startup page。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NativeProjectViewItem } from '../../src/store/nativeProjectView';
import type { AppState } from '../../src/store/useAppStore';
import type { ProjectRootProbeStatus } from '../../src/services/projectStore/types';

interface Element { type: unknown; props: Record<string, unknown> & { children?: unknown } }
const driver = vi.hoisted(() => ({
  state: {} as AppState,
  flush: vi.fn<(id: string) => Promise<boolean>>(),
  folder: null as { projectId: string; rootPath: string } | null,
  probe: vi.fn<() => Promise<ProjectRootProbeStatus[]>>(),
  values: [] as unknown[], index: 0,
  effects: [] as Array<() => void | (() => void)>,
  nativeWindow: null as null | {
    isFocused: () => Promise<boolean>;
    onFocusChanged: (listener: (event: { payload: boolean }) => unknown) => Promise<() => void>;
  },
  nativeShortcuts: new Map<string, (event: { state?: string }) => void>(),
  rejectNativeResourceSearch: false,
}));

vi.mock('react', async () => ({
  ...await vi.importActual<typeof import('react')>('react'),
  useState: <T,>(initial: T | (() => T)) => {
    const index = driver.index++;
    if (!(index in driver.values)) driver.values[index] = typeof initial === 'function' ? (initial as () => T)() : initial;
    return [driver.values[index], (next: T | ((value: T) => T)) => {
      driver.values[index] = typeof next === 'function' ? (next as (value: T) => T)(driver.values[index] as T) : next;
    }];
  },
  useMemo: <T,>(factory: () => T) => factory(),
  useRef: <T,>(value: T) => ({ current: value }),
  useEffect: (effect: () => void | (() => void)) => { driver.effects.push(effect); },
  useLayoutEffect: (effect: () => void | (() => void)) => { driver.effects.push(effect); },
}));
vi.mock('zustand/react/shallow', () => ({ useShallow: <T,>(selector: T) => selector }));
vi.mock('react-dom', () => ({ createPortal: (children: unknown) => children }));
vi.mock('framer-motion', () => ({ motion: { div: 'div', button: 'motion-button' } }));
vi.mock('../../src/store/useAppStore', () => ({
  useAppStore: Object.assign((selector: (state: AppState) => unknown) => selector(driver.state), {
    getState: () => driver.state,
    setState: (patch: Partial<AppState>) => { Object.assign(driver.state, patch); },
  }),
}));
vi.mock('../../src/i18n', () => {
  const translate = (text: string, vars?: Record<string, string | number>) => (
    text.replace(/\{(\w+)\}/g, (_, key: string) => String(vars?.[key] ?? key))
  );
  return { t: translate, useT: () => translate };
});
vi.mock('../../src/components/shared/ModalOverlay', () => ({ default: 'modal-overlay' }));
vi.mock('../../src/components/shared/PopupCloseButton', () => ({ default: 'close-button' }));
vi.mock('../../src/components/shared/Select', () => ({ default: 'select-control' }));
vi.mock('../../src/components/assets/RecentAssetsSection', () => ({ default: 'recent-assets-section' }));
vi.mock('../../src/services/fileService', () => ({}));
vi.mock('../../src/services/projectStore/registryCache', async (original) => ({
  ...await original<typeof import('../../src/services/projectStore/registryCache')>(),
  getRegisteredFolderEntry: (id: string) => driver.folder?.projectId === id ? driver.folder : undefined,
  isRegisteredFolderProject: (id: string) => driver.folder?.projectId === id,
  probeFolderProjectRoots: driver.probe,
}));
vi.mock('../../src/hooks/useAutoSave', () => ({ flushPendingAutoSave: driver.flush }));
vi.mock('../../src/utils/assetSearchWindow', () => ({ openAssetSearchWindow: vi.fn() }));
vi.mock('../../src/utils/nodeAnimations', () => ({ playNodeExit: vi.fn() }));
vi.mock('../../src/services/pollManager', () => ({ cancelNodePolling: vi.fn() }));
vi.mock('../../src/services/canvasPointerService', () => ({ getCanvasPointerPosition: vi.fn() }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => {
  if (driver.nativeWindow) return driver.nativeWindow;
  throw new Error('Web test');
} }));
vi.mock('@tauri-apps/plugin-global-shortcut', () => ({
  register: vi.fn(async (key: string, callback: (event: { state?: string }) => void) => {
    if (key === 'Ctrl+Shift+Space' && driver.rejectNativeResourceSearch) throw new Error('Shortcut unavailable');
    driver.nativeShortcuts.set(key, callback);
  }),
  unregister: vi.fn(async (key: string) => { driver.nativeShortcuts.delete(key); }),
  unregisterAll: vi.fn(async () => { driver.nativeShortcuts.clear(); }),
}));

import ProjectLibraryModal from '../../src/components/ProjectLibraryModal';
import ProjectDirectoryRulesHint from '../../src/components/shared/ProjectDirectoryRulesHint';
import * as projectStoreClient from '../../src/services/projectStore/client';
import { rememberOpenedSeriesEpisode } from '../../src/store/store.utils';
import Header from '../../src/components/Header';
import { useKeyboardShortcuts } from '../../src/hooks/useKeyboardShortcuts';
import { openAssetSearchWindow } from '../../src/utils/assetSearchWindow';

const onClose = vi.fn();
function render(page = true, isOpen = true) {
  driver.index = 0;
  driver.effects = [];
  return ProjectLibraryModal({ isOpen, onClose, presentation: page ? 'page' : 'modal' }) as Element;
}
function findAll(tree: unknown, predicate: (element: Element) => boolean): Element[] {
  if (Array.isArray(tree)) return tree.flatMap((element) => findAll(element, predicate));
  if (!tree || typeof tree !== 'object' || !('props' in tree)) return [];
  const element = tree as Element;
  return [...(predicate(element) ? [element] : []), ...findAll(element.props.children, predicate)];
}
function find(tree: Element, predicate: (element: Element) => boolean) {
  const element = findAll(tree, predicate)[0];
  expect(element).toBeDefined();
  return element;
}
function buttonWithLabel(label: string) {
  const text = (value: unknown): string => {
    if (Array.isArray(value)) return value.map(text).join('');
    if (typeof value === 'string') return value;
    if (value && typeof value === 'object' && 'props' in value) return text((value as Element).props.children);
    return '';
  };
  return (element: Element) => element.type === 'button'
    && (text(element.props.children) === label || element.props['aria-label'] === label);
}
function button(tree: Element, label: string) {
  return find(tree, buttonWithLabel(label));
}
async function click(element: Element) {
  await (element.props.onClick as () => unknown)();
}
function openMore(name: string, page = true) {
  const trigger = button(render(page), `更多操作 ${name}`);
  expect(trigger.props['aria-haspopup']).toBe('menu');
  (trigger.props.onClick as (event: unknown) => void)({
    currentTarget: { getBoundingClientRect: () => ({ right: 982, top: 605, bottom: 634 }), focus: vi.fn() },
  });
  return find(render(page), (element) => element.props.role === 'menu');
}
beforeEach(() => {
  vi.clearAllMocks();
  driver.values = [];
  driver.effects = [];
  driver.nativeWindow = null;
  driver.folder = null;
  driver.probe.mockReset();
  driver.nativeShortcuts.clear();
  driver.rejectNativeResourceSearch = false;
  driver.state = {
    projects: [{ id: 'p1', name: '示例项目', createdAt: 1, updatedAt: 2 }],
    currentProjectId: null, projectLoadStatus: 'ready', isCreatingProject: false,
    projectWorkspaceView: 'canvas',
    scriptWorkbenchOpenProjectId: null,
    setProjectWorkspaceView: vi.fn(), requestScriptWorkbenchOpen: vi.fn(),
    isReturningToStartPage: false, switchingProjectName: null,
    returnToStartPage: vi.fn(async () => true),
    createProject: vi.fn(async () => undefined),
    switchProject: vi.fn(async () => undefined),
    importProject: vi.fn(async () => undefined),
    exportProject: vi.fn(async () => true),
    setSettingsOpen: vi.fn(), showToast: vi.fn(), initFromDb: vi.fn(async () => undefined),
    selectedNodeIds: [], clipboard: { nodes: [{ id: 'copied' }], groups: [], projectId: 'p1' },
    addNode: vi.fn(), pasteNodes: vi.fn(), undo: vi.fn(), redo: vi.fn(),
    deleteSelectedCanvasElements: vi.fn(), saveCurrentProject: vi.fn(),
  } as unknown as AppState;
});

describe('project startup page', () => {
  describe('导出项目包', () => {
    async function requestExport() {
      vi.stubGlobal('window', { innerWidth: 1000, innerHeight: 700 });
      vi.stubGlobal('document', { body: {} });
      try {
        await click(find(openMore('示例项目'), (item) => item.props.label === '导出项目包'));
      } finally {
        vi.unstubAllGlobals();
      }
    }

    it.each(['p1', 'ep1'])('先等当前画布 %s 的自动保存结束，再导出整个项目', async (id) => {
      if (id !== 'p1') driver.state.projects.push({ id, parentId: 'p1', name: '第一集', createdAt: 1, updatedAt: 2 });
      driver.state.currentProjectId = id;
      let finish!: (success: boolean) => void;
      const saved = new Promise<boolean>((resolve) => { finish = resolve; });
      driver.flush.mockReturnValueOnce(saved);
      await requestExport();
      expect(driver.flush).toHaveBeenCalledWith(id);
      expect(driver.state.exportProject).not.toHaveBeenCalled();
      finish(true);
      await saved;
      expect(driver.state.exportProject).toHaveBeenCalledExactlyOnceWith('p1');
    });

    it.each(['保存失败', '画布切换'])('%s 时取消这次导出', async (scenario) => {
      driver.state.currentProjectId = 'p1';
      driver.flush.mockImplementationOnce(async () => {
        if (scenario === '画布切换') driver.state.currentProjectId = 'p2';
        return scenario === '画布切换';
      });
      await requestExport();
      expect(driver.state.exportProject).not.toHaveBeenCalled();
      expect(driver.state.showToast).toHaveBeenCalledWith('项目保存失败，已取消导出', 'error');
    });

    it.each([null, 'p2'])('非活动项目直接导出，当前画布为 %s', async (id) => {
      if (id) driver.state.projects.push({ id, name: '另一个项目', createdAt: 1, updatedAt: 2 });
      driver.state.currentProjectId = id;
      await requestExport();
      expect(driver.flush).not.toHaveBeenCalled();
      expect(driver.state.exportProject).toHaveBeenCalledExactlyOnceWith('p1');
    });
  });

  it('shows the project list as a page with settings and no modal close button', () => {
    const tree = render();
    expect(tree.type).toBe('section');
    expect(tree.props['aria-label']).toBe('启动页');
    expect(findAll(tree, (element) => element.type === 'modal-overlay' || element.type === 'close-button')).toHaveLength(0);
    expect(findAll(tree, (element) => element.props['data-project-library-card'] !== undefined)).toHaveLength(1);
    expect(button(tree, '设置')).toBeDefined();
    (tree.props.onKeyDown as (event: unknown) => void)({ key: 'Escape', defaultPrevented: false });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('opens settings without selecting a project', async () => {
    const tree = render();
    const settings = find(tree, (element) => element.type === 'button'
      && Array.isArray(element.props.children) && element.props.children.includes('设置'));
    await click(settings);
    expect(driver.state.setSettingsOpen).toHaveBeenCalledWith(true);
    expect(driver.state.currentProjectId).toBeNull();
  });

  it('macOS 端启动页隐藏应用名称与图标，非 macOS 端保留显示', () => {
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' });
    let tree = render();
    expect(findAll(tree, (element) => element.props?.children === 'AI Canvas')).toHaveLength(0);
    expect(button(tree, '设置')).toBeDefined();

    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' });
    tree = render();
    expect(findAll(tree, (element) => element.props?.children === 'AI Canvas')).toHaveLength(1);
    expect(button(tree, '设置')).toBeDefined();
    vi.unstubAllGlobals();
  });

  it('进入资源库整页时隐藏启动页，返回后保留项目搜索条件', () => {
    let tree = render();
    const search = find(tree, (element) => element.type === 'input' && element.props.placeholder === '搜索项目');
    (search.props.onChange as (event: unknown) => void)({ target: { value: '示例' } });
    driver.state = { ...driver.state, assetsPanelOpen: true, assetsPanelMode: 'page' };
    tree = render();
    expect(tree.props.hidden).toBe(true);
    driver.state = { ...driver.state, assetsPanelOpen: false, assetsPanelMode: 'modal' };
    tree = render();
    expect(tree.props.hidden).toBe(false);
    expect(find(tree, (element) => element.type === 'input' && element.props.placeholder === '搜索项目').props.value).toBe('示例');
    expect(driver.state.currentProjectId).toBeNull();
  });

  it('waits for project loading and closes only after the selected project is ready', async () => {
    let finish: ((id: string) => void) | undefined;
    driver.state.switchProject = vi.fn(() => new Promise<string | undefined>((resolve) => { finish = resolve; }));
    const pending = click(button(render(), '打开项目 示例项目'));
    expect(onClose).not.toHaveBeenCalled();
    expect(button(render(), '打开项目 示例项目').props.disabled).toBe(true);
    driver.state.currentProjectId = 'p1';
    finish?.('p1');
    await pending;
    expect(onClose).toHaveBeenCalledOnce();
    expect(driver.state.switchProject).toHaveBeenCalledWith('p1', { captureSnapshot: false });
  });

  it.each(['missing', 'exception'])('stays on the list when opening fails: %s', async (failure) => {
    if (failure === 'exception') driver.state.switchProject = vi.fn(async () => { throw new Error('private detail'); });
    await click(button(render(), '打开项目 示例项目'));
    expect(onClose).not.toHaveBeenCalled();
    expect(driver.state.currentProjectId).toBeNull();
    expect(button(render(), '打开项目 示例项目').props.disabled).toBe(false);
    if (failure === 'exception') expect(driver.state.showToast).toHaveBeenCalledWith('项目打开失败，请重试', 'error');
  });

  it('creates a project only after an explicit name submission', async () => {
    driver.state.createProject = vi.fn(async () => { driver.state.currentProjectId = 'created'; return 'created'; });
    await click(button(render(), '新建项目'));
    let tree = render();
    const input = find(tree, (element) => element.type === 'input' && element.props.placeholder === '输入项目名称');
    (input.props.onChange as (event: unknown) => void)({ target: { value: '新作品' } });
    tree = render();
    await (find(tree, (element) => element.type === 'form').props.onSubmit as (event: unknown) => Promise<void>)({ preventDefault: vi.fn() });
    expect(driver.state.createProject).toHaveBeenCalledWith('新作品');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('新建项目不常驻目录规则，仅选到无效目录时提示原因并保留已有选择', async () => {
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
    const pick = vi.spyOn(projectStoreClient, 'projectStorePickDirectory')
      .mockResolvedValueOnce({ candidateId: 'work', displayName: '作品', path: 'D:/作品', isFile: false, fileKind: 'directory' })
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce({ code: 'invalidPath', message: '不能将磁盘根目录作为项目目录' });
    try {
      await click(button(render(), '新建项目'));
      expect(findAll(render(), (element) => element.type === ProjectDirectoryRulesHint)).toHaveLength(0);
      await click(button(render(), '更换'));
      await click(button(render(), '更换'));
      expect(driver.state.showToast).not.toHaveBeenCalled();
      await click(button(render(), '更换'));
      expect(driver.state.showToast).toHaveBeenCalledExactlyOnceWith('不能将磁盘根目录作为项目目录', 'error');
      expect(find(render(), (element) => element.props.title === 'D:/作品').props.children).toBe('作品');
    } finally {
      pick.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('keeps the page after cancelled import and closes after successful import', async () => {
    await click(find(render(), (element) => element.type === 'button'
      && Array.isArray(element.props.children) && element.props.children.includes('打开 / 导入')));
    expect(onClose).not.toHaveBeenCalled();
    const cancelled = find(render(), (element) => typeof element.props.onImported === 'function');
    (cancelled.props.onClose as () => void)();
    expect(onClose).not.toHaveBeenCalled();
    expect(findAll(render(), (element) => typeof element.props.onImported === 'function')).toHaveLength(0);
    await click(find(render(), (element) => element.type === 'button'
      && Array.isArray(element.props.children) && element.props.children.includes('打开 / 导入')));
    (find(render(), (element) => typeof element.props.onImported === 'function').props.onImported as () => void)();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('读取旧项目列表失败时可以重试，也可以直接新建项目', async () => {
    driver.state.projectLoadStatus = 'error';
    driver.state.projects = [];
    driver.state.createProject = vi.fn(async () => 'new-project');
    const tree = render();
    await click(button(tree, '重试'));
    expect(driver.state.initFromDb).toHaveBeenCalledOnce();

    const create = button(render(), '新建项目');
    expect(create.props.disabled).toBeFalsy();
    await click(create);
    const input = find(render(), (element) => element.type === 'input' && element.props.placeholder === '输入项目名称');
    (input.props.onChange as (event: unknown) => void)({ target: { value: '新作品' } });
    const form = find(render(), (element) => element.type === 'form');
    await (form.props.onSubmit as (event: unknown) => Promise<void>)({ preventDefault: vi.fn() });
    expect(driver.state.createProject).toHaveBeenCalledWith('新作品');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it.each([
    ['p1', 'ready'],
    ['default', 'error'],
  ] as const)('只有一张默认画布卡片时，更多按钮和右键菜单都能确认删除（%s）', async (id, status) => {
    driver.state.projects = [{ id, name: '默认画布', createdAt: 1, updatedAt: 2 }];
    driver.state.projectLoadStatus = status;
    driver.state.deleteProject = vi.fn(async () => undefined);
    vi.stubGlobal('window', { innerWidth: 1000, innerHeight: 700 });
    vi.stubGlobal('document', { body: {} });
    try {
      const trash = find(openMore('默认画布'), (element) => element.props.label === '删除项目');
      expect(trash.props.disabled).toBeFalsy();
      await click(trash);
      const dialog = find(render(), (element) => element.props.role === 'alertdialog');
      expect(driver.state.deleteProject).not.toHaveBeenCalled();
      if (id === 'default') {
        expect(find(dialog, (element) => element.props.id === 'delete-project-description').props.children)
          .toBe('这张卡片是加载项目列表时显示的占位项。确认后会从当前列表移除，本地项目和素材都会保留。');
      }
      await click(button(dialog, '取消'));
      expect(driver.state.deleteProject).not.toHaveBeenCalled();
      expect(findAll(render(), (element) => element.props.role === 'alertdialog')).toHaveLength(0);

      const card = find(render(), (element) => typeof element.props.onContextMenu === 'function'
        && typeof element.props.className === 'string' && element.props.className.startsWith('group '));
      (card.props.onContextMenu as (event: unknown) => void)({ preventDefault: vi.fn(), clientX: 10, clientY: 20 });
      const menu = find(render(), (element) => element.props.role === 'menu');
      expect(menu.props['data-placement']).toBeUndefined();
      expect(menu.props.className).not.toContain('ui-menu--right');
      const menuDelete = find(menu, (element) => element.props.label === '删除项目');
      expect(menuDelete.props.disabled).toBeFalsy();
      await click(menuDelete);
      expect(driver.state.deleteProject).not.toHaveBeenCalled();
      await click(button(render(), '确认删除'));
      expect(driver.state.deleteProject).toHaveBeenCalledOnce();
      expect(driver.state.deleteProject).toHaveBeenCalledWith(id);
    } finally { vi.unstubAllGlobals(); }
  });

  it('目录项目确认从列表移除只撤销登记，不走删除参数', async () => {
    vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke: vi.fn() }, innerWidth: 1000, innerHeight: 700 });
    vi.stubGlobal('document', { body: {} });
    const owner = 'p2-11111111-1111-4111-8111-111111111111';
    driver.folder = { projectId: owner, rootPath: '/offline' };
    try {
      const project: NativeProjectViewItem = { ...driver.state.projects[0], nativeView: { projectId: owner, episodeId: null, canvasId: 'p1' } };
      driver.state.projects = [project];
      driver.state.deleteProject = vi.fn(async () => undefined);
      await click(find(openMore('示例项目'), (element) => element.props.label === '从列表移除'));
      expect(driver.state.deleteProject).not.toHaveBeenCalled();
      await click(button(render(), '确认移除'));
      expect(driver.state.deleteProject).toHaveBeenCalledExactlyOnceWith('p1', { unregisterOnly: true });
    } finally {
      driver.folder = null;
      vi.unstubAllGlobals();
    }
  });

  it('桌面整项目取消时不变更，单次确认后只删除选中项目并请求回收目录和清理恢复点', async () => {
    vi.stubGlobal('window', { __TAURI__: {}, innerWidth: 1000, innerHeight: 700 });
    vi.stubGlobal('document', { body: {} });
    try {
      const project: NativeProjectViewItem = { ...driver.state.projects[0], nativeView: { projectId: 'p1', episodeId: null, canvasId: null } };
      const other: NativeProjectViewItem = { ...project, id: 'p2', name: '另一个项目', nativeView: { projectId: 'p2', episodeId: null, canvasId: null } };
      driver.state.projects = [project, other];
      driver.state.deleteProject = vi.fn(async () => undefined);
      await click(find(openMore('另一个项目'), (element) => element.props.label === '删除项目'));
      expect(driver.state.deleteProject).not.toHaveBeenCalled();
      await click(button(render(), '取消'));
      expect(driver.state.deleteProject).not.toHaveBeenCalled();
      await click(find(openMore('示例项目'), (element) => element.props.label === '删除项目'));
      expect(driver.state.deleteProject).not.toHaveBeenCalled();
      await click(button(render(), '删除'));
      expect(driver.state.deleteProject).toHaveBeenCalledExactlyOnceWith('p1', { recycleMedia: true, includeRecoveryPoints: true });
    } finally { vi.unstubAllGlobals(); }
  });

  describe('目录项目的列表移除', () => {
    const registration = { projectId: 'owner', rootPath: '/media/移动盘/示例项目' };
    beforeEach(() => {
      driver.folder = { ...registration };
      const card: NativeProjectViewItem = { ...driver.state.projects[0], snapshot: 'preview',
        nativeView: { projectId: registration.projectId, episodeId: null, canvasId: 'p1' } };
      driver.state.projects = [card];
      driver.state.deleteProject = vi.fn(async () => undefined);
    });

    async function probe(status: ProjectRootProbeStatus['status'], page = true) {
      vi.stubGlobal('window', { __TAURI__: {}, __TAURI_INTERNALS__: {}, innerWidth: 1000, innerHeight: 700 });
      vi.stubGlobal('document', { body: {} });
      driver.probe.mockResolvedValue([{ projectId: registration.projectId, status }]);
      render(page);
      // 只触发目录探测，不挂载原生拖放监听。
      const cleanup = driver.effects[3]();
      await Promise.resolve();
      cleanup?.();
      expect(driver.probe).toHaveBeenCalled();
    }

    it('清单在线但实际打开报损坏时，先提示确认，取消不恢复', async () => {
      try {
        await probe('online');
        driver.state.recoverFolderProjectBackup = vi.fn(async () => true);
        vi.mocked(driver.state.switchProject).mockRejectedValueOnce({ code: 'corrupt', message: '库损坏' });
        await click(button(render(), '打开项目 示例项目'));
        expect(driver.state.switchProject).toHaveBeenCalledExactlyOnceWith('p1', {
          captureSnapshot: false, throwOnFolderOpenError: true,
        });
        const dialog = find(render(), (element) => element.props['aria-labelledby'] === 'corrupt-project-title');
        expect(button(dialog, '从备份恢复并打开')).toBeDefined();
        await click(button(dialog, '取消'));
        expect(driver.state.recoverFolderProjectBackup).not.toHaveBeenCalled();
        expect(driver.state.showToast).not.toHaveBeenCalled();
      } finally { vi.unstubAllGlobals(); }
    });

    it.each(['corrupt', 'offline'] as const)('%s 恢复在线后立即按新探测结果打开', async (status) => {
      try {
        await probe(status);
        driver.state.recoverFolderProjectBackup = vi.fn(async () => true);
        await click(button(render(), '打开项目 示例项目'));
        expect(driver.state.switchProject).not.toHaveBeenCalled();
        driver.probe.mockClear().mockResolvedValue([{ projectId: registration.projectId, status: 'online' }]);
        await click(button(render(), status === 'corrupt' ? '从备份恢复并打开' : '重新检测'));
        expect(driver.state.recoverFolderProjectBackup).toHaveBeenCalledTimes(status === 'corrupt' ? 1 : 0);
        expect(driver.probe).toHaveBeenCalledOnce();
        expect(driver.state.switchProject).toHaveBeenCalledExactlyOnceWith('p1', {
          captureSnapshot: false, throwOnFolderOpenError: true,
        });
        expect(findAll(render(), (element) => element.props.role === 'alertdialog')).toHaveLength(0);
      } finally { vi.unstubAllGlobals(); }
    });

    it('无本地摘要时按恢复后的真实画布打开，不复用占位卡片 ID', async () => {
      try {
        await probe('corrupt');
        driver.state.recoverFolderProjectBackup = vi.fn(async () => {
          const restored: NativeProjectViewItem = { ...driver.state.projects[0], id: 'real-canvas',
            nativeView: { projectId: registration.projectId, episodeId: null, canvasId: 'real-canvas' } };
          driver.state.projects = [restored];
          return true;
        });
        await click(button(render(), '打开项目 示例项目'));
        driver.probe.mockResolvedValue([{ projectId: registration.projectId, status: 'online' }]);
        await click(button(render(), '从备份恢复并打开'));
        expect(driver.state.switchProject).toHaveBeenCalledExactlyOnceWith('real-canvas', {
          captureSnapshot: false, throwOnFolderOpenError: true,
        });
      } finally { vi.unstubAllGlobals(); }
    });

    it.each(['offline', 'timeout', 'mismatch'] as const)('%s 卡片只提供移除和重新定位，确认后仍传原登记', async (status) => {
      try {
        await probe(status);
        const menu = openMore('示例项目');
        expect(findAll(menu, (element) => element.props.label === '删除项目')).toHaveLength(0);
        expect(findAll(menu, (element) => element.props.label === '重新定位文件夹')).toHaveLength(1);
        await click(find(menu, (element) => element.props.label === '从列表移除'));
        expect(driver.state.deleteProject).not.toHaveBeenCalled();
        await click(button(render(), '取消'));
        expect(driver.state.deleteProject).not.toHaveBeenCalled();
        await click(find(openMore('示例项目'), (element) => element.props.label === '从列表移除'));
        driver.folder = { ...registration, rootPath: '/new/location' };
        const dialog = find(render(), (element) => element.props.role === 'alertdialog');
        expect(findAll(dialog, (element) => element.props.children === registration.rootPath)).toHaveLength(1);
        await click(button(dialog, '确认移除'));
        expect(driver.state.deleteProject).toHaveBeenCalledExactlyOnceWith('p1', { unregisterOnly: true, recycleMedia: false, offlineRegistration: registration });
      } finally { vi.unstubAllGlobals(); }
    });

    it('启动时上次画布已脱机且没有活动项目，仍允许确认移除登记', async () => {
      try {
        driver.state.projectLoadStatus = 'error';
        await probe('offline');
        const menu = openMore('示例项目');
        expect(findAll(menu, (element) => element.props.label === '删除项目')).toHaveLength(0);
        const remove = find(menu, (element) => element.props.label === '从列表移除');
        expect(remove.props.disabled).toBeFalsy();
        await click(remove);
        const confirm = button(render(), '确认移除');
        expect(confirm.props.disabled).toBeFalsy();
        await click(confirm);
        expect(driver.state.deleteProject).toHaveBeenCalledExactlyOnceWith('p1', { unregisterOnly: true, recycleMedia: false, offlineRegistration: registration });
      } finally { vi.unstubAllGlobals(); }
    });

    it('启动失败时仍禁止在线项目移除或物理删除', async () => {
      try {
        driver.state.projectLoadStatus = 'error';
        await probe('online');
        const menu = openMore('示例项目');
        expect(find(menu, (element) => element.props.label === '从列表移除').props.disabled).toBe(true);
        expect(find(menu, (element) => element.props.label === '删除项目').props.disabled).toBe(true);
      } finally { vi.unstubAllGlobals(); }
    });

    it('弹窗从脱机提示移除时要再确认，只传提示中显示的路径', async () => {
      try {
        await probe('offline', false);
        await click(button(render(false), '打开项目 示例项目'));
        driver.folder = { ...registration, rootPath: '/changed' };
        await click(button(render(false), '从列表移除'));
        expect(driver.state.deleteProject).not.toHaveBeenCalled();
        await click(button(render(false), '确认移除'));
        expect(driver.state.deleteProject).toHaveBeenCalledExactlyOnceWith('p1', { unregisterOnly: true, recycleMedia: false, offlineRegistration: registration });
      } finally { vi.unstubAllGlobals(); }
    });

    it.each(['online', 'corrupt'] as const)('%s 保留原有的列表移除与明确物理删除选项', async (status) => {
      try {
        await probe(status);
        const menu = openMore('示例项目');
        expect(findAll(menu, (element) => element.props.label === '删除项目')).toHaveLength(1);
        await click(find(menu, (element) => element.props.label === '从列表移除'));
        await click(button(render(), '确认移除'));
        expect(driver.state.deleteProject).toHaveBeenCalledExactlyOnceWith('p1', { unregisterOnly: true });
      } finally { vi.unstubAllGlobals(); }
    });

    it('物理删除确认期间探测为脱机，不提交原回收请求', async () => {
      try {
        await probe('online');
        await click(find(openMore('示例项目'), (element) => element.props.label === '删除项目'));
        await probe('offline');
        await click(button(render(), '删除'));
        expect(driver.state.deleteProject).not.toHaveBeenCalled();
      } finally { vi.unstubAllGlobals(); }
    });
  });

  it('桌面项目库统一提供打开 / 导入入口，并且不再提供回收遗留目录入口', () => {
    vi.stubGlobal('window', { __TAURI__: {} });
    try {
      for (const tree of [render(), render(false)]) {
        expect(findAll(tree, buttonWithLabel('打开 / 导入'))).toHaveLength(1);
        expect(findAll(tree, buttonWithLabel('关联 NovelWriter'))).toHaveLength(0);
        expect(findAll(tree, buttonWithLabel('回收遗留目录'))).toHaveLength(0);
      }
    } finally { vi.unstubAllGlobals(); }
  });

  it('lets users select another project when the last canvas failed but the list is available', async () => {
    driver.state.projectLoadStatus = 'error';
    driver.state.switchProject = vi.fn(async () => {
      driver.state.currentProjectId = 'p1';
      driver.state.projectLoadStatus = 'ready';
      return 'p1';
    });
    await click(button(render(), '打开项目 示例项目'));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('keeps the existing project management modal for canvas sessions', () => {
    const tree = render(false);
    expect(tree.type).toBe('modal-overlay');
    expect(findAll(tree, (element) => element.type === 'close-button')).toHaveLength(1);
    (tree.props.onClose as () => void)();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('keeps the current episode when reopening its series from the canvas modal', async () => {
    driver.state.projects = [
      { id: 'series', name: '剧集', createdAt: 1, updatedAt: 1 },
      { id: 'ep1', name: '第一集', parentId: 'series', episodeNo: 1, createdAt: 1, updatedAt: 1 },
      { id: 'ep2', name: '第二集', parentId: 'series', episodeNo: 2, createdAt: 1, updatedAt: 1 },
    ];
    driver.state.currentProjectId = 'ep2';
    await click(button(render(false), '打开项目 剧集'));
    expect(onClose).toHaveBeenCalledOnce();
    expect(driver.state.switchProject).not.toHaveBeenCalled();
    expect(driver.state.currentProjectId).toBe('ep2');
  });

  const series = { id: 'series', name: '剧集', createdAt: 1, updatedAt: 1 };
  const first = { ...series, id: 'ep1', name: '第一集', parentId: series.id, episodeNo: 1, snapshot: 'first-cover' };
  const second = { ...first, id: 'ep2', name: '第二集', episodeNo: 2, snapshot: 'second-cover' };

  it('skips episode preference reads while the project list is hidden', () => {
    driver.state.projects = [series, first, second];
    const read = vi.spyOn(localStorage, 'getItem');
    try {
      render(false, false);
      driver.state = { ...driver.state, assetsPanelOpen: true, assetsPanelMode: 'page' };
      render();
      expect(read).not.toHaveBeenCalledWith('ai-canvas.last-episode.v1:' + series.id);
    } finally { read.mockRestore(); }
  });

  it.each([true, false])('opens the remembered episode and shows its cover (startup page: %s)', async (page) => {
    driver.state.projects = [series, first, second];
    rememberOpenedSeriesEpisode(second);
    driver.state.switchProject = vi.fn(async (id) => { driver.state.currentProjectId = id; return id; });
    const tree = render(page);
    expect(find(tree, (element) => element.props.snapshot === second.snapshot)).toBeDefined();
    await click(button(tree, '打开项目 剧集'));
    expect(driver.state.switchProject).toHaveBeenCalledWith(second.id, { captureSnapshot: !page });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it.each(['deleted', 'moved', 'unavailable'])('falls back to the first remaining episode: %s', async (reason) => {
    rememberOpenedSeriesEpisode(second);
    driver.state.projects = [series, first];
    if (reason === 'moved') driver.state.projects.push({ ...second, parentId: 'another-series' });
    if (reason === 'unavailable') driver.state.projects.push(second);
    const read = reason === 'unavailable' ? vi.spyOn(localStorage, 'getItem').mockImplementation(() => { throw new Error(); }) : undefined;
    try {
      await click(button(render(), '打开项目 剧集'));
      expect(driver.state.switchProject).toHaveBeenCalledWith(first.id, { captureSnapshot: false });
    } finally { read?.mockRestore(); }
  });

  it.each(['ready', 'readonly', 'error'] as const)('opens the workbench only for a writable, confirmed episode: %s', async (status) => {
    vi.stubGlobal('window', { innerWidth: 1000, innerHeight: 700 });
    vi.stubGlobal('document', { body: {} });
    try {
      driver.state.projects = [series, first, second];
      rememberOpenedSeriesEpisode(second);
      driver.state.switchProject = vi.fn(async (id) => {
        driver.state.currentProjectId = id;
        driver.state.projectLoadStatus = status;
        return status === 'error' ? undefined : id;
      });
      const card = find(render(), (element) => typeof element.props.onContextMenu === 'function'
        && typeof element.props.className === 'string' && element.props.className.startsWith('group '));
      (card.props.onContextMenu as (event: unknown) => void)({ preventDefault: vi.fn(), clientX: 10, clientY: 20 });
      await click(find(render(), (element) => element.props.label === '打开剧本创作工作台'));
      expect(driver.state.switchProject).toHaveBeenCalledWith(second.id, { captureSnapshot: false });
      if (status === 'ready') expect(driver.state.requestScriptWorkbenchOpen).toHaveBeenCalledWith(second.id);
      else expect(driver.state.requestScriptWorkbenchOpen).not.toHaveBeenCalled();
      expect(onClose).toHaveBeenCalledTimes(status === 'error' ? 0 : 1);
    } finally { vi.unstubAllGlobals(); }
  });
});

describe('启动页资源区', () => {
  it('只在启动页项目列表下方显示资源区，项目管理弹窗保持原有范围', () => {
    const main = find(render(), (element) => element.type === 'main');
    const children = main.props.children as Element[];
    expect(children.at(-1)?.type).toBe(Symbol.for('react.suspense'));
    expect(findAll(render(false), (element) => element.type === Symbol.for('react.suspense'))).toHaveLength(0);
  });
  it('多个项目默认先展示最近更新的项目，顶部新建打开同一表单', async () => {
    driver.state.projects = [...driver.state.projects, { id: 'later', name: '昨天', createdAt: 2, updatedAt: 3 }];
    const page = render();
    expect(findAll(page, buttonWithLabel('新建项目'))).toHaveLength(0);
    expect(find(page, (element) => !!element.props['data-project-library-card']).props['aria-label']).toBe('打开项目 昨天');
    await click(button(page, '新建'));
    const form = find(render(), (element) => element.type === 'form');
    expect(find(form, (element) => element.type === 'input').props.className).toContain('ui-input');
    expect(button(form, '创建').props.className).toContain('ui-btn--primary');
    await click(button(form, '取消'));
    expect(findAll(render(), (element) => element.type === 'form')).toHaveLength(0);
  });

  it('更多菜单保留长标题和原操作，封面仅预览，不打开项目', async () => {
    vi.stubGlobal('window', { innerWidth: 1000, innerHeight: 700 });
    vi.stubGlobal('document', { body: {} });
    try {
      const name = '项目长标题_' + '封面'.repeat(20);
      const snapshot = 'data:image/png;base64,AAAA';
      driver.state.projects = [{ ...driver.state.projects[0], name, snapshot }];
      const page = render();
      expect(find(page, (element) => element.props['data-tooltip'] === name).type).toBe('button');
      const menu = openMore(name);
      expect(menu.props.style).toMatchObject({ top: 'auto', bottom: 700 - 605 + 8 });
      expect(menu.props['data-placement']).toBe('above');
      expect(menu.props.className).toContain('ui-menu--right');
      expect(findAll(menu, (item) => !!item.props.label).map((item) => item.props.label))
        .toEqual(expect.arrayContaining(['打开项目', '打开剧本创作工作台', '打开项目文件夹', '重命名', '创建副本', '导出项目包', '导入更新恢复点', '删除项目']));
      await click(find(menu, (item) => item.props.label === '查看项目封面'));
      const preview = find(render(), (element) => element.type === 'modal-overlay');
      expect(find(preview, (element) => element.type === 'img').props.src).toBe(snapshot);
      (preview.props.onClose as () => void)();
      expect(findAll(render(), (element) => element.type === 'modal-overlay')).toHaveLength(0);
      expect(driver.state.switchProject).not.toHaveBeenCalled();
      expect(driver.state.projects[0].snapshot).toBe(snapshot);
    } finally { vi.unstubAllGlobals(); }
  });

  it('Shift+F10 打开同一个项目菜单，无快照不显示放大，Esc 返回触发项', () => {
    vi.stubGlobal('window', { innerWidth: 1000, innerHeight: 700 });
    vi.stubGlobal('document', { body: {} });
    try {
      const card = find(render(), (element) => typeof element.props.onContextMenu === 'function' && typeof element.props.onKeyDown === 'function');
      const target = { getBoundingClientRect: () => ({ right: 630, top: 101, bottom: 128 }), focus: vi.fn() };
      (card.props.onKeyDown as (event: unknown) => void)({ key: 'F10', shiftKey: true, target, preventDefault: vi.fn(), stopPropagation: vi.fn() });
      const page = render();
      const menu = find(page, (element) => element.props.role === 'menu');
      expect(menu.props['data-placement']).toBe('below');
      expect(menu.props.className).toContain('ui-menu--right');
      expect(findAll(menu, (element) => element.props.label === '查看项目封面')).toHaveLength(0);
      const items = [{ focus: vi.fn() }, { focus: vi.fn() }];
      const currentTarget = { querySelectorAll: vi.fn(() => items) };
      (menu.props.onKeyDown as (event: unknown) => void)({ key: 'End', currentTarget, preventDefault: vi.fn(), stopPropagation: vi.fn() });
      expect(currentTarget.querySelectorAll).toHaveBeenCalledWith('button:not(:disabled)');
      expect(items[1].focus).toHaveBeenCalledOnce();
      (page.props.onKeyDown as (event: unknown) => void)({ key: 'Escape' });
      expect(findAll(render(), (element) => element.props.role === 'menu')).toHaveLength(0);
      expect(target.focus).toHaveBeenCalledOnce();
    } finally { vi.unstubAllGlobals(); }
  });

  it('新建项目仍是首张卡片，资源区不改变项目排序和搜索', () => {
    const grid = find(render(), (element) => typeof element.props.className === 'string'
      && element.props.className.includes('grid gap-3'));
    const first = (grid.props.children as Element[])[0];
    expect(first.type).toBe('button');
    expect(button(first, '新建项目')).toBe(first);
    expect(findAll(render(), buttonWithLabel('新建'))).toHaveLength(0);
    expect(grid.props.className).toContain('startup-card-grid');
  });
});

describe('header startup page entry', () => {
  it('exposes an accessible logo button which calls the return action', async () => {
    await click(button(Header() as Element, '返回启动页'));
    expect(driver.state.returnToStartPage).toHaveBeenCalledOnce();
  });

  it.each(['returning', 'creating', 'switching'])('disables the logo while %s', (busy) => {
    driver.state.isReturningToStartPage = busy === 'returning';
    driver.state.isCreatingProject = busy === 'creating';
    driver.state.switchingProjectName = busy === 'switching' ? '另一个项目' : null;
    const label = busy === 'returning' ? '正在返回启动页' : '返回启动页';
    expect(button(Header() as Element, label).props.disabled).toBe(true);
  });
});

describe('startup page keyboard boundary', () => {
  it('剧本整页接管保存与编辑按键，切回画布后恢复画布保存', async () => {
    driver.state.currentProjectId = 'p1';
    driver.state.projectWorkspaceView = 'script';
    let keydown: ((event: unknown) => Promise<void>) | undefined;
    const dispatchEvent = vi.fn((_event: Event) => true);
    vi.stubGlobal('window', { dispatchEvent });
    vi.stubGlobal('document', {
      body: {}, documentElement: {}, querySelector: () => null,
      addEventListener: (_: string, handler: typeof keydown) => { keydown = handler; },
      removeEventListener: vi.fn(),
    });
    driver.effects = [];
    useKeyboardShortcuts();
    const cleanup = driver.effects[0]();
    const target = { tagName: 'DIV', closest: () => null };
    try {
      for (const modifiers of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
        const event = { target, key: 's', ...modifiers, preventDefault: vi.fn(), stopPropagation: vi.fn() };
        await keydown?.(event);
        expect(event.preventDefault).toHaveBeenCalledOnce();
        expect(event.stopPropagation).toHaveBeenCalledOnce();
      }
      expect(dispatchEvent).toHaveBeenCalledTimes(3);
      expect(dispatchEvent.mock.calls.every(([event]) => event.type === 'script-workbench-save')).toBe(true);
      for (const key of [
        { key: 'Delete' }, { key: '1', code: 'Digit1' }, { key: 'v', ctrlKey: true },
        { key: 'z', ctrlKey: true }, { key: 'z', ctrlKey: true, shiftKey: true },
      ]) {
        const event = { target, ...key, preventDefault: vi.fn(), stopPropagation: vi.fn() };
        await keydown?.(event);
        expect(event.preventDefault).not.toHaveBeenCalled();
        expect(event.stopPropagation).not.toHaveBeenCalled();
      }
      expect(driver.state.addNode).not.toHaveBeenCalled();
      expect(driver.state.pasteNodes).not.toHaveBeenCalled();
      expect(driver.state.deleteSelectedCanvasElements).not.toHaveBeenCalled();
      expect(driver.state.undo).not.toHaveBeenCalled();
      expect(driver.state.redo).not.toHaveBeenCalled();
      expect(driver.state.saveCurrentProject).not.toHaveBeenCalled();

      driver.state.projectWorkspaceView = 'canvas';
      await keydown?.({ target, key: 's', ctrlKey: true, preventDefault: vi.fn(), stopPropagation: vi.fn() });
      expect(driver.state.saveCurrentProject).toHaveBeenCalledOnce();
      expect(dispatchEvent).toHaveBeenCalledTimes(3);
    } finally {
      cleanup?.();
      vi.unstubAllGlobals();
    }
  });

  it('原生保存快捷键读取当前页态，不误存画布并忽略松键回调', async () => {
    driver.state.currentProjectId = 'p1';
    driver.state.projectWorkspaceView = 'script';
    driver.nativeWindow = { isFocused: async () => true, onFocusChanged: async () => () => {} };
    const dispatchEvent = vi.fn((_event: Event) => true);
    vi.stubGlobal('window', { dispatchEvent });
    vi.stubGlobal('document', { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    driver.effects = [];
    useKeyboardShortcuts();
    const cleanup = driver.effects[0]();
    try {
      await vi.waitFor(() => expect(driver.nativeShortcuts.has('Alt+S')).toBe(true));
      driver.nativeShortcuts.get('CommandOrControl+S')?.({ state: 'Pressed' });
      expect(dispatchEvent).toHaveBeenCalledOnce();
      expect(dispatchEvent.mock.calls[0][0].type).toBe('script-workbench-save');
      expect(driver.state.saveCurrentProject).not.toHaveBeenCalled();
      driver.nativeShortcuts.get('Alt+S')?.({ state: 'Released' });
      expect(dispatchEvent).toHaveBeenCalledOnce();
      driver.state.projectWorkspaceView = 'canvas';
      driver.nativeShortcuts.get('Alt+S')?.({ state: 'Pressed' });
      expect(driver.state.saveCurrentProject).toHaveBeenCalledOnce();
      expect(dispatchEvent).toHaveBeenCalledOnce();
    } finally {
      cleanup?.();
      vi.unstubAllGlobals();
    }
  });

  it('原生资源搜索只响应主窗口内的按下事件，Alt+Space 仍可在失焦时使用', async () => {
    let focused = true;
    let blockingDialog = false;
    let keydown: ((event: unknown) => Promise<void>) | undefined;
    let focusChanged: ((event: { payload: boolean }) => unknown) | undefined;
    const isFocused = vi.fn(async () => focused);
    driver.nativeWindow = {
      isFocused,
      onFocusChanged: async (listener) => { focusChanged = listener; return () => {}; },
    };
    vi.stubGlobal('document', {
      activeElement: { closest: () => null },
      querySelector: () => (blockingDialog ? {} : null),
      addEventListener: (_: string, listener: typeof keydown) => { keydown = listener; },
      removeEventListener: vi.fn(),
    });
    useKeyboardShortcuts();
    const cleanup = driver.effects[0]();
    try {
      await vi.waitFor(() => expect(driver.nativeShortcuts.has('Ctrl+Shift+Space')).toBe(true));
      const onSearch = driver.nativeShortcuts.get('Ctrl+Shift+Space')!;
      onSearch({ state: 'Pressed' });
      await vi.waitFor(() => expect(openAssetSearchWindow).toHaveBeenCalledOnce());

      onSearch({ state: 'Released' });
      await keydown?.({
        target: { tagName: 'DIV', closest: () => null }, key: ' ', code: 'Space', ctrlKey: true, shiftKey: true,
        preventDefault: vi.fn(), stopPropagation: vi.fn(),
      });
      expect(openAssetSearchWindow).toHaveBeenCalledOnce();

      blockingDialog = true;
      onSearch({ state: 'Pressed' });
      await Promise.resolve();
      expect(openAssetSearchWindow).toHaveBeenCalledOnce();
      blockingDialog = false;

      // The native focus query may report blur before the listener runs.
      focused = false;
      onSearch({ state: 'Pressed' });
      await Promise.resolve();
      expect(openAssetSearchWindow).toHaveBeenCalledOnce();
      await focusChanged?.({ payload: false });
      expect(driver.nativeShortcuts.has('Ctrl+Shift+Space')).toBe(false);
      onSearch({ state: 'Pressed' });
      expect(openAssetSearchWindow).toHaveBeenCalledOnce();
      driver.nativeShortcuts.get('Alt+Space')?.({ state: 'Pressed' });
      expect(openAssetSearchWindow).toHaveBeenCalledTimes(2);
    } finally {
      cleanup?.();
      vi.unstubAllGlobals();
    }
  });

  it('系统无法注册 Ctrl+Shift+Space 时保留 keydown 回退', async () => {
    driver.rejectNativeResourceSearch = true;
    driver.nativeWindow = { isFocused: async () => true, onFocusChanged: async () => () => {} };
    let keydown: ((event: unknown) => Promise<void>) | undefined;
    vi.stubGlobal('document', {
      querySelector: () => null,
      addEventListener: (_: string, listener: typeof keydown) => { keydown = listener; },
      removeEventListener: vi.fn(),
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    useKeyboardShortcuts();
    const cleanup = driver.effects[0]();
    try {
      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('[shortcut] 注册失败: Ctrl+Shift+Space', expect.any(Error)));
      await keydown?.({
        target: { tagName: 'DIV', closest: () => null }, key: ' ', code: 'Space', ctrlKey: true, shiftKey: true,
        preventDefault: vi.fn(), stopPropagation: vi.fn(),
      });
      expect(openAssetSearchWindow).toHaveBeenCalledOnce();
    } finally {
      cleanup?.();
      warn.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it.each([null, 'p1'])('lets the active dialog own keyboard input in project %s', async (projectId) => {
    driver.state.currentProjectId = projectId;
    let keydown: ((event: unknown) => Promise<void>) | undefined;
    vi.stubGlobal('document', {
      body: {}, documentElement: {}, querySelector: () => ({}),
      addEventListener: (_: string, handler: typeof keydown) => { keydown = handler; },
      removeEventListener: vi.fn(),
    });
    driver.effects = [];
    useKeyboardShortcuts();
    const cleanup = driver.effects[0]();
    const target = { tagName: 'BUTTON', closest: () => null };
    try {
      for (const key of ['Escape', 'Tab', ' ', 'Delete', '1', 'z']) {
        const event = { target, key, code: key === ' ' ? 'Space' : 'Digit1', ctrlKey: key === 'z',
          preventDefault: vi.fn(), stopPropagation: vi.fn() };
        await keydown?.(event);
        expect(event.preventDefault).not.toHaveBeenCalled();
        expect(event.stopPropagation).not.toHaveBeenCalled();
      }
      expect(driver.state.setSettingsOpen).not.toHaveBeenCalled();
      expect(driver.state.addNode).not.toHaveBeenCalled();
      expect(driver.state.undo).not.toHaveBeenCalled();
      await keydown?.({ target, key: 's', ctrlKey: true, preventDefault: vi.fn(), stopPropagation: vi.fn() });
      expect(driver.state.saveCurrentProject).toHaveBeenCalledOnce();
    } finally {
      cleanup?.();
      vi.unstubAllGlobals();
    }
  });

  it('does not create, paste, or undo nodes before opening a project', async () => {
    let keydown: ((event: unknown) => Promise<void>) | undefined;
    vi.stubGlobal('document', {
      body: {}, documentElement: {}, querySelector: () => null,
      addEventListener: (_: string, handler: typeof keydown) => { keydown = handler; },
      removeEventListener: vi.fn(),
    });
    driver.effects = [];
    useKeyboardShortcuts();
    const cleanup = driver.effects[0]();
    const target = { tagName: 'DIV', closest: () => null };
    for (const key of [
      { key: '1', code: 'Digit1' },
      { key: 'v', code: 'KeyV', ctrlKey: true },
      { key: 'z', code: 'KeyZ', ctrlKey: true },
    ]) {
      await keydown?.({ target, preventDefault: vi.fn(), stopPropagation: vi.fn(), ...key });
    }
    expect(driver.state.addNode).not.toHaveBeenCalled();
    expect(driver.state.pasteNodes).not.toHaveBeenCalled();
    expect(driver.state.undo).not.toHaveBeenCalled();
    cleanup?.();
    vi.unstubAllGlobals();
  });
});
