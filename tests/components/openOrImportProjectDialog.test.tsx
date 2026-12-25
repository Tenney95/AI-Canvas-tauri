/** 用真实的弹窗、React 生命周期和项目卡片导航，仅替换桌面命令与 Store。 */
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHostRenderer, node, nodes, text, type HostNode } from './reactHostRenderer';

const io = vi.hoisted(() => ({
  pick: vi.fn(), file: vi.fn(), inspect: vi.fn(), pending: vi.fn(), upgrade: vi.fn(),
  refreshProjectCatalog: vi.fn(), switchProject: vi.fn(), openExternalFolderProject: vi.fn(), recoverFolderProjectBackup: vi.fn(),
  onClose: vi.fn(), onOpened: vi.fn(), onArchive: vi.fn(),
  projects: [] as { id: string; parentId?: string; nativeView: { projectId: string; episodeId?: string; orderRank?: number } }[],
}));
vi.mock('../../src/store/useAppStore', () => ({
  useAppStore: Object.assign(<T,>(selector: (state: typeof io) => T) => selector(io), { getState: () => io }),
}));
vi.mock('../../src/services/projectStore/client', () => ({
  projectStoreInspectCandidate: io.inspect, projectStorePickDirectory: io.pick, projectStorePickFile: io.file,
}));
vi.mock('../../src/services/indexedDb/nativeProject/projectRepository', () => ({ readPendingNewImportProjectIds: io.pending }));
vi.mock('../../src/services/projectStore/legacyNativeUpgrade', () => ({ upgradeLegacyNativeProjectToFolder: io.upgrade }));
vi.mock('@tauri-apps/api/webview', () => ({ getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }) }));
vi.mock('../../src/components/shared/ModalOverlay', () => ({ default: ({ children }: { children: ReactNode }) => <section>{children}</section> }));
vi.mock('../../src/i18n', () => {
  const t = (key: string) => key;
  return { useT: () => t };
});

import OpenOrImportProjectDialog from '../../src/components/projectImport/OpenOrImportProjectDialog';

const renderer = createHostRenderer();
let container: HostNode;
let root: ReturnType<typeof renderer.createRoot>;
const projectId = 'p2-11111111-1111-4111-8111-111111111111';
const canvasId = 'c2-22222222-2222-4222-8222-222222222222';
const rootPath = 'D:/无限画布/作品/作品-11111111';
const openFolder = '打开项目文件夹';
const upgrade = '原地升级并打开';
async function mount(initialDroppedPath?: string) {
  await act(async () => {
    renderer.updateContainer(<OpenOrImportProjectDialog onClose={io.onClose} onOpened={io.onOpened}
      initialDroppedPath={initialDroppedPath} onSwitchToArchiveImport={io.onArchive} />, root, null);
  });
}
async function click(label: string) {
  const button = nodes(container).find(item => item.type === 'button' && text(item).startsWith(label));
  expect(button, label).toBeDefined();
  expect(button!.props.disabled).not.toBe(true);
  await act(async () => { (button!.props.onClick as () => void)(); });
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
  io.projects = [];
  io.pick.mockResolvedValue({ candidateId: 'chosen', path: rootPath });
  io.inspect.mockResolvedValue({ kind: 'legacy-native-v11', projectId, rootPath });
  io.pending.mockResolvedValue(new Set());
  io.upgrade.mockResolvedValue(true);
  io.refreshProjectCatalog.mockImplementation(async () => { io.projects = [{ id: canvasId, nativeView: { projectId } }]; });
  io.switchProject.mockResolvedValue(canvasId);
  container = node('root');
  root = renderer.createRoot(container);
});
afterEach(async () => {
  await act(async () => { renderer.updateContainer(null, root, null); });
  vi.unstubAllGlobals();
});

it.each([0, 662])('仅对已选的非空普通目录解释空白项目与升级的区别，条目数 %d', async entryCount => {
  io.inspect.mockResolvedValueOnce({ kind: 'plain-folder', rootPath, entryCount });
  await mount(rootPath);
  expect(text(container).includes('初始化只会新建空白项目')).toBe(entryCount > 0);
  expect(io.openExternalFolderProject).not.toHaveBeenCalled();
  expect(io.upgrade).not.toHaveBeenCalled();
});

it('旧项目只在确认后升级用户选择的目录，刷新后按独立项目的画布 ID 导航', async () => {
  await mount();
  await click(openFolder);
  expect(io.inspect).toHaveBeenCalledExactlyOnceWith({ candidateId: 'chosen' });
  expect(text(container)).toContain('检测到旧版桌面项目目录');
  expect(text(container)).not.toContain('在此文件夹初始化新项目');
  expect(io.upgrade).not.toHaveBeenCalled();
  await click(upgrade);
  expect(io.upgrade).toHaveBeenCalledExactlyOnceWith(projectId, { candidateId: 'chosen' });
  expect(io.refreshProjectCatalog).toHaveBeenCalledOnce();
  expect(io.switchProject).toHaveBeenCalledExactlyOnceWith(canvasId);
  expect(io.onOpened).toHaveBeenCalledOnce();
  expect(io.openExternalFolderProject).not.toHaveBeenCalled();
});

it('拖入旧项目沿用原候选，剧集项目按最近打开的分集定位', async () => {
  vi.stubGlobal('localStorage', { getItem: () => 'episode-b' });
  io.refreshProjectCatalog.mockImplementationOnce(async () => {
    io.projects = [
      { id: 'first', parentId: projectId, nativeView: { projectId, episodeId: 'episode-a', orderRank: 1 } },
      { id: projectId, nativeView: { projectId } },
      { id: canvasId, parentId: projectId, nativeView: { projectId, episodeId: 'episode-b', orderRank: 2 } },
    ];
  });
  await mount(rootPath);
  expect(io.inspect).toHaveBeenCalledExactlyOnceWith({ droppedPath: rootPath });
  await click(upgrade);
  expect(io.upgrade).toHaveBeenCalledExactlyOnceWith(projectId, { droppedPath: rootPath });
  expect(io.switchProject).toHaveBeenCalledExactlyOnceWith(canvasId);
  expect(io.onOpened).toHaveBeenCalledOnce();
});

it.each(['valid-existing', 'legacy-native-v11', 'clone-conflict', 'corrupt-project'])(
  '未完成导入的 %s 目录只提示继续原操作，重选后可正常打开其他项目', async kind => {
    io.pending.mockResolvedValue(new Set([projectId]));
    io.inspect.mockResolvedValueOnce({ kind, projectId, rootPath, backups: [] })
      .mockResolvedValueOnce({ kind: 'valid-existing', projectId: 'other', projectKind: 'standalone', name: '其他项目', rootPath: 'D:/其他' });
    io.openExternalFolderProject.mockResolvedValue('other-canvas');
    await mount();
    await click(openFolder);
    expect(text(container)).toContain('这个项目尚未完成导入，请先继续原导入操作');
    expect(text(container)).not.toMatch(/原地打开项目|原地升级并打开|从备份恢复并打开|作为独立副本打开/);
    expect(io.onOpened).not.toHaveBeenCalled();
    expect(io.openExternalFolderProject).not.toHaveBeenCalled();
    io.pick.mockResolvedValueOnce({ candidateId: 'other' });
    await click(openFolder);
    expect(text(container)).not.toContain('尚未完成导入');
    await click('原地打开项目');
    expect(io.openExternalFolderProject).toHaveBeenCalledExactlyOnceWith({ candidate: { candidateId: 'other' }, mode: 'open' });
    expect(io.onOpened).toHaveBeenCalledOnce();
  },
);

it('升级失败、刷新缺少项目或导航失败时保留弹窗允许重试', async () => {
  io.upgrade.mockResolvedValueOnce(false);
  io.refreshProjectCatalog.mockResolvedValueOnce(undefined);
  io.switchProject.mockResolvedValueOnce(undefined);
  await mount();
  await click(openFolder);
  await click(upgrade);
  expect(text(container)).toContain('无法将该旧目录原地升级');
  expect(io.refreshProjectCatalog).not.toHaveBeenCalled();
  await click(upgrade);
  expect(text(container)).toContain('项目已登记，但目录刷新失败');
  expect(io.switchProject).not.toHaveBeenCalled();
  await click(upgrade);
  expect(text(container)).toContain('升级并打开项目失败');
  expect(io.onOpened).not.toHaveBeenCalled();
  await click(upgrade);
  expect(io.onOpened).toHaveBeenCalledOnce();
});

it('选中项目包直接交给导入向导，不走目录升级', async () => {
  const path = 'D:/作品.aicanvas';
  io.file.mockResolvedValue({ fileKind: 'project-archive', path });
  await mount();
  await click('打开工程文件 / 导入项目包');
  expect(io.onArchive).toHaveBeenCalledExactlyOnceWith(path);
  expect(io.inspect).not.toHaveBeenCalled();
  expect(io.pending).not.toHaveBeenCalled();
});
