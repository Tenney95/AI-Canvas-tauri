/** 真实设置组件和重试交互，目录选择、升级和设置保存均使用隔离替身。 */
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHostRenderer, node, nodes, text, type HostNode } from './reactHostRenderer';
import type { BatchUpgradeSummary } from '../../src/services/projectStore/legacyNativeUpgrade';

const io = vi.hoisted(() => ({
  upgrade: vi.fn(), pick: vi.fn(), updateConfig: vi.fn(), saveConfig: vi.fn(), refreshProjectCatalog: vi.fn(), showToast: vi.fn(),
}));
vi.mock('../../src/store/useAppStore', () => {
  const state = { ...io, config: { baseDataDir: 'D:/旧目录' }, currentProjectId: null };
  return { useAppStore: Object.assign(<T,>(selector: (value: typeof state) => T) => selector(state), { getState: () => state }) };
});
vi.mock('../../src/i18n', () => {
  const t = (key: string, args?: Record<string, string>) => key.replace(/\{(\w+)\}/g, (_, name) => args?.[name] ?? '');
  return { t, useT: () => t };
});
vi.mock('../../src/services/fileService', () => ({
  getAppExecutableDir: async () => null, getDefaultBaseDir: async () => null, isTauriEnv: () => true,
  PROJECT_DISK_CHANGED_EVENT: 'test-disk-change',
}));
vi.mock('../../src/services/director/directorBlenderRuntimeService', () => ({ detectDirectorBlenderInstallation: async () => null }));
vi.mock('../../src/services/projectStore/client', () => ({ projectStorePickDirectory: io.pick }));
vi.mock('../../src/services/projectStore/legacyNativeUpgrade', () => ({ upgradeAllLegacyNativeProjectsToFolder: io.upgrade }));

import FileAppSettings from '../../src/components/settings/FileAppSettings';

const renderer = createHostRenderer();
let container: HostNode;
let root: ReturnType<typeof renderer.createRoot>;
const migrate = '选择新目录并迁出升级';
function summary(failed: string[], upgraded = 0, reason = '目录不可用'): BatchUpgradeSummary {
  return {
    total: failed.length + upgraded, upgraded, alreadyUpgraded: 0, failed, hasRestrictedFailure: false,
    failedDetails: failed.map(projectId => ({ projectId, name: `项目${projectId}`, reason, restrictedPath: false })),
  };
}
async function click(label: string) {
  const button = nodes(container).find(item => item.type === 'button' && (text(item) === label || item.props['aria-label'] === label));
  expect(button, label).toBeDefined();
  expect(button!.props.disabled).not.toBe(true);
  await act(async () => { await (button!.props.onClick as () => Promise<void>)(); });
}
beforeEach(async () => {
  vi.resetAllMocks();
  io.pick.mockResolvedValue({ candidateId: 'new-root', path: 'D:/作品', displayName: '作品' });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  container = node('root');
  root = renderer.createRoot(container);
  await act(async () => { renderer.updateContainer(<FileAppSettings active />, root, null); });
});
afterEach(async () => {
  await act(async () => { renderer.updateContainer(null, root, null); });
  vi.unstubAllGlobals();
});

it('原位升级展示全部失败项，单项重试只更新该行，保留未重试项目', async () => {
  io.upgrade.mockResolvedValueOnce(summary(['1', '2', '3', '4', '5', '6'], 1))
    .mockResolvedValueOnce(summary(['6'], 0, '磁盘已满')).mockResolvedValueOnce(summary([], 1));
  await click('一键全部落盘');
  expect(nodes(container).filter(item => item.type === 'li' && text(item).includes('重试'))).toHaveLength(6);
  await click('重试升级「项目6」');
  expect(io.upgrade).toHaveBeenLastCalledWith({ projectId: '6' });
  expect(text(container)).toContain('磁盘已满');
  await click('重试升级「项目6」');
  expect(text(container)).not.toContain('项目6');
  expect(text(container)).toContain('项目5');
  expect(text(container)).toContain('本次升级 2 个，已升级 0 个，未完成 5 个。');
  expect(io.updateConfig).not.toHaveBeenCalled();
});

it('迁出重试复用原选择，全部解决且刷新成功才切换保存根目录', async () => {
  io.upgrade.mockResolvedValueOnce(summary(['1', '2'], 1)).mockResolvedValue(summary([], 1));
  await click(migrate);
  expect(text(container)).toContain('全部升级成功后，保存根目录才会切换到「作品」。');
  await click('重试升级「项目2」');
  expect(io.upgrade).toHaveBeenLastCalledWith({ projectId: '2', targetParentCandidate: { candidateId: 'new-root' } });
  expect(io.updateConfig).not.toHaveBeenCalled();
  expect(io.saveConfig).not.toHaveBeenCalled();
  await click('重试升级「项目1」');
  expect(io.pick).toHaveBeenCalledOnce();
  expect(io.refreshProjectCatalog).toHaveBeenCalledTimes(3);
  expect(io.updateConfig).toHaveBeenCalledExactlyOnceWith({ baseDataDir: 'D:/作品' });
  expect(io.saveConfig).toHaveBeenCalledOnce();
  expect(io.showToast).toHaveBeenLastCalledWith(expect.stringContaining('已升级 3 个旧项目'), 'success');
});

it('枚举异常显示脱敏原因，保留上次失败项，空的单项重试结果也不能切换根目录', async () => {
  io.upgrade.mockResolvedValueOnce(summary(['1'])).mockRejectedValueOnce(new Error('无法枚举 D:/private/project'))
    .mockResolvedValueOnce(summary([]));
  await click(migrate);
  await click('重试升级「项目1」');
  const alert = nodes(container).find(item => item.props.role === 'alert')!;
  expect(text(alert)).toContain('无法枚举');
  expect(text(alert)).not.toContain('private');
  await click('重试升级「项目1」');
  expect(text(container)).toContain('无法确认重试结果');
  expect(text(container)).toContain('项目1');
  expect(io.updateConfig).not.toHaveBeenCalled();
  expect(io.saveConfig).not.toHaveBeenCalled();
});

it('刷新项目列表异常时停止切换根目录', async () => {
  io.upgrade.mockResolvedValueOnce(summary([], 1));
  io.refreshProjectCatalog.mockRejectedValueOnce(new Error('目录读取中断'));
  await click(migrate);
  expect(text(container)).toContain('刷新项目列表失败');
  expect(io.updateConfig).not.toHaveBeenCalled();
  expect(io.showToast).toHaveBeenLastCalledWith(expect.stringContaining('目录读取中断'), 'error');
});

it('保存异常时明确区分升级已完成和设置未确认', async () => {
  io.upgrade.mockResolvedValueOnce(summary([], 1));
  io.saveConfig.mockRejectedValueOnce(new Error('配置写入失败'));
  await click(migrate);
  expect(text(container)).toContain('项目升级已完成，请检查保存根目录设置');
  expect(io.showToast).toHaveBeenLastCalledWith(expect.stringContaining('配置写入失败'), 'error');
});
