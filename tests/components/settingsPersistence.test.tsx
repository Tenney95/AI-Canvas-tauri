/**
 * settingsPersistence — 回归测试：settings persistence consumers。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppState } from '../../src/store/useAppStore';

type Element = { type: unknown; props: Record<string, unknown> };
const driver = vi.hoisted(() => ({
  slots: [] as unknown[], cursor: 0, state: {} as AppState,
  save: vi.fn(), load: vi.fn(), ask: vi.fn(), toast: vi.fn(), close: vi.fn(),
  readOrdinary: vi.fn(), saveOrdinary: vi.fn(), pick: vi.fn(),
  applyPerformance: vi.fn(), openNative: vi.fn(), openEditor: vi.fn(),
}));
// 真实组件事件及可重渲染状态；窗口监听、媒体加载等挂载副作用由各自测试覆盖。
vi.mock('react', async () => ({
  ...await vi.importActual<typeof import('react')>('react'),
  useState: <T,>(initial: T | (() => T)) => {
    const i = driver.cursor++;
    if (!(i in driver.slots)) driver.slots[i] = typeof initial === 'function' ? (initial as () => T)() : initial;
    return [driver.slots[i], (next: T | ((old: T) => T)) => {
      driver.slots[i] = typeof next === 'function' ? (next as (old: T) => T)(driver.slots[i] as T) : next;
    }];
  },
  useRef: <T,>(initial: T) => {
    const i = driver.cursor++;
    driver.slots[i] ??= { current: initial };
    return driver.slots[i];
  },
  useEffect: () => {}, useMemo: <T,>(fn: () => T) => fn(),
  useCallback: <T,>(fn: T) => fn, useDeferredValue: <T,>(v: T) => v,
}));
vi.mock('zustand/react/shallow', () => ({ useShallow: <T,>(s: T) => s }));
vi.mock('../../src/store/useAppStore', () => ({
  useAppStore: Object.assign((s: (state: AppState) => unknown) => s(driver.state), { getState: () => driver.state }),
}));
vi.mock('../../src/i18n', () => ({ t: (s: string) => s, useT: () => (s: string) => s, getLocale: () => 'zh-CN', LOCALES: [], LOCALE_LABELS: {}, setLocale: vi.fn() }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ ask: driver.ask }));
vi.mock('@tauri-apps/plugin-shell', () => ({ open: driver.openNative }));
vi.mock('../../src/services/videoEditorService', () => ({ openVideoEditorBlank: driver.openEditor }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('../../src/services/nativePerformanceModeService', () => ({
  applyNativePerformanceMode: driver.applyPerformance,
  isNativePerformanceModeSupported: () => true,
}));
vi.mock('@iconify/react', () => ({ Icon: 'icon' }));
vi.mock('framer-motion', () => ({ motion: { div: 'div', button: 'button' }, AnimatePresence: 'presence' }));
vi.mock('../../src/components/shared/ModalOverlay', () => ({ default: 'modal' }));
vi.mock('../../src/components/shared/AnimatedButton', () => ({ default: 'button' }));
vi.mock('../../src/components/shared/PopupCloseButton', () => ({ default: 'button' }));
vi.mock('../../src/components/settings/ApiKeySettings', () => ({ default: 'api-settings' }));
vi.mock('../../src/components/settings/StorageHealthCenter', () => ({ default: 'storage-health' }));
vi.mock('../../src/components/settings/DirectorDeskStorageManager', () => ({ default: 'director-storage' }));
vi.mock('../../src/components/settings/McpControlSettings', () => ({ default: 'mcp-settings' }));
vi.mock('../../src/components/settings/SettingsNavigation', () => ({ default: 'settings-nav' }));
vi.mock('../../src/components/settings/ShortcutSettings', () => ({ default: 'shortcut-settings' }));
vi.mock('../../src/components/settings/ComfyUISettings', () => ({ default: 'comfyui-settings' }));
vi.mock('../../src/components/settings/FileAppSettings', () => ({ default: 'file-settings' }));
vi.mock('../../src/components/settings/PluginSettings', () => ({ default: 'plugin-settings' }));
vi.mock('../../src/services/fileService', () => ({
  loadConfigWithoutSecrets: driver.readOrdinary, saveConfig: driver.saveOrdinary, pickAssetFolder: driver.pick,
  loadProjectsList: async () => [], listGlobalFiles: async () => [], listExternalFolderFiles: async () => [],
  listProjectFiles: async () => [], registerProjectFolders: vi.fn(), registerNativeProjectFolders: vi.fn(), activateNativeAssetSearchContext: vi.fn(),
  setBaseDataDir: vi.fn(), syncAuthorizedDirectories: async () => {},
  revealFileInFolder: vi.fn(), addAssetFilesToGlobal: vi.fn(), CATEGORY_LABELS: {},
}));
vi.mock('../../src/services/indexedDbService', () => ({ getAllAssetMeta: async () => [] }));
vi.mock('../../src/services/projectModelRouter', () => ({ listProjectCatalog: async () => [] }));
vi.mock('../../src/utils/assetDrag', () => ({ startAssetDrag: vi.fn(), prepareDragIcon: vi.fn() }));
vi.mock('../../src/components/shared/AssetThumb', () => ({ default: 'asset-thumb' }));

import SettingsPanel from '../../src/components/SettingsPanel';
import CanvasRadialMenu from '../../src/components/canvas/CanvasRadialMenu';
import AssetSearchWindow from '../../src/components/AssetSearchWindow';
import AssetAddMenu from '../../src/components/assets/AssetAddMenu';

let tree: unknown;
let assetMenuTree: unknown;
let component: () => unknown;
function render() {
  driver.cursor = 0;
  tree = component();
  const menu = all(tree, (element) => element.type === AssetAddMenu)[0];
  assetMenuTree = menu && AssetAddMenu(menu.props as unknown as Parameters<typeof AssetAddMenu>[0]);
}
function all(root: unknown, predicate: (e: Element) => boolean): Element[] {
  if (Array.isArray(root)) return root.flatMap((v) => all(v, predicate));
  if (!root || typeof root !== 'object' || !('props' in root)) return [];
  const e = root as Element;
  return [...(predicate(e) ? [e] : []), ...all(e.props.children, predicate)];
}
function text(root: unknown): string {
  if (typeof root === 'string' || typeof root === 'number') return String(root);
  if (Array.isArray(root)) return root.map(text).join('');
  return root && typeof root === 'object' && 'props' in root ? text((root as Element).props.children) : '';
}
function button(label: string): Element {
  const found = all([tree, assetMenuTree], (e) => e.type === 'button' && (e.props['aria-label'] === label || text(e.props.children).trim() === label))[0];
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}
async function click(e: Element) {
  await (e.props.onClick as () => unknown)();
  await new Promise<void>((resolve) => setImmediate(resolve));
  render();
}
beforeEach(() => {
  vi.clearAllMocks(); driver.slots = [];
  driver.save.mockReset().mockResolvedValue(undefined);
  driver.applyPerformance.mockReset().mockResolvedValue(undefined);
  driver.saveOrdinary.mockReset().mockResolvedValue([]);
  driver.ask.mockReset().mockResolvedValue(false);
  driver.readOrdinary.mockReset().mockResolvedValue({ providers: {}, theme: 'dark', assetFolders: [] });
  driver.pick.mockReset().mockResolvedValue('fixture-folder');
  driver.state = {
    settingsOpen: true, config: { providers: {}, theme: 'dark' }, configHydrated: true,
    configSaveStatus: 'idle', configSaveError: null, configSecretReadErrors: [], configDirty: false,
    saveConfig: driver.save, loadConfig: driver.load, showToast: driver.toast,
    setSettingsOpen: driver.close, updateConfig: vi.fn(),
  } as unknown as AppState;
  vi.stubGlobal('window', { innerWidth: 1280, innerHeight: 800 });
  vi.stubGlobal('document', { documentElement: { setAttribute: vi.fn(), toggleAttribute: vi.fn() } });
});
afterEach(() => vi.unstubAllGlobals());

describe('settings persistence consumers', () => {
  it.each(['dark', 'light'] as const)('defaults automatic mentions on and saves the toggle in the %s theme', async (theme) => {
    component = SettingsPanel;
    driver.state.config.theme = theme;
    const toggle = () => all(tree, (e) => e.type === 'button' && e.props['aria-labelledby'] === 'auto-mention-on-connect-label')[0];
    render();
    expect(text(tree)).toContain('连线后自动 @ 素材');
    expect(toggle().props['aria-checked']).toBe(true);
    await click(toggle());
    expect(driver.state.updateConfig).toHaveBeenCalledWith({ autoMentionOnConnect: false });
    expect(driver.save).toHaveBeenCalledOnce();
    driver.state.config.autoMentionOnConnect = false;
    render();
    expect(toggle().props['aria-checked']).toBe(false);
    await click(toggle());
    expect(driver.state.updateConfig).toHaveBeenLastCalledWith({ autoMentionOnConnect: true });
    expect(driver.save).toHaveBeenCalledTimes(2);
  });

  it('uses the save-and-restart service and disables the switch while it is pending', async () => {
    component = SettingsPanel;
    let resolve!: () => void;
    driver.applyPerformance.mockImplementationOnce(() => new Promise<void>((done) => { resolve = done; }));
    const performanceButton = () => all(tree, (e) => e.type === 'button' && 'aria-pressed' in e.props && text(e.props.children).includes('性能模式'))[0];
    render();
    expect(text(tree)).toContain('保存并自动重启');
    await click(performanceButton());
    expect(driver.applyPerformance).toHaveBeenCalledWith(true);
    expect(performanceButton().props.disabled).toBe(true);
    resolve(); await new Promise<void>((done) => setImmediate(done)); render();
    expect(performanceButton().props.disabled).toBe(false);
    expect(driver.state.updateConfig).not.toHaveBeenCalled();
  });

  it('exposes reapply after failure without requiring the user to toggle the mode off', async () => {
    component = SettingsPanel; driver.state.config.performanceMode = true;
    driver.applyPerformance.mockRejectedValueOnce(new Error('设置尚未保存，已取消自动重启'));
    render(); await click(button('重新应用'));
    expect(driver.toast).toHaveBeenCalledWith('设置尚未保存，已取消自动重启', 'error');
    expect(button('重新应用').props.disabled).toBe(false);
    await click(button('重新应用'));
    expect(driver.applyPerformance).toHaveBeenNthCalledWith(2, true);
  });

  it('shows failed settings and exposes a retry without reporting success', async () => {
    component = SettingsPanel;
    driver.state.configSaveStatus = 'error'; driver.state.configSaveError = '保存失败';
    driver.save.mockRejectedValueOnce(new Error('fixture'));
    render(); await click(button('重试保存'));
    expect(text(tree)).toContain('保存失败');
    expect(driver.toast).not.toHaveBeenCalled();
    await click(button('重试保存'));
    expect(driver.save).toHaveBeenCalledTimes(2);
  });

  it('requires confirmation before reloading conflicted unsaved settings', async () => {
    component = SettingsPanel;
    driver.state.configSaveStatus = 'conflict'; driver.state.configDirty = true;
    render(); await click(button('重新加载'));
    expect(driver.load).not.toHaveBeenCalled();
    driver.ask.mockResolvedValueOnce(true); driver.load.mockResolvedValueOnce(undefined);
    await click(button('重新加载'));
    expect(driver.load).toHaveBeenCalledOnce();
  });

  it('only exposes reload after the initial configuration read failed', () => {
    component = SettingsPanel;
    driver.state.configHydrated = false; driver.state.configSaveStatus = 'error';
    render(); expect(button('重新加载')).toBeDefined();
    expect(all(tree, (e) => e.type === 'button' && text(e.props.children) === '重试保存')).toHaveLength(0);
  });

  it.each(['light', 'dark'] as const)('resolves the system video editor theme at radial activation (%s)', async (mode) => {
    driver.state.currentProjectId = 'canvas-a';
    driver.state.config.theme = 'system';
    driver.openEditor.mockResolvedValue(undefined);
    component = () => CanvasRadialMenu({ position: { x: 400, y: 300 }, onClose: driver.close });
    render();
    window.matchMedia = vi.fn().mockReturnValue({ matches: mode === 'light' });
    await click(button('视频编辑器'));
    await vi.waitFor(() => expect(driver.openEditor).toHaveBeenCalledExactlyOnceWith({
      projectId: 'canvas-a', theme: mode,
    }));
  });

  describe('radial custom URL', () => {
    const url = 'https://example.test/canvas?layer=2#view';
    const openBrowser = vi.fn();

    beforeEach(() => {
      driver.openNative.mockReset().mockRejectedValue(new Error('Browser only'));
      openBrowser.mockReset().mockReturnValue(null);
      window.open = openBrowser;
      driver.state.config.canvasQuickActions = [{ id: 'link', kind: 'custom-url', label: '网页', url: `  ${url}  ` }];
      component = () => CanvasRadialMenu({ position: { x: 400, y: 300 }, onClose: driver.close });
    });

    it('accepts a null window handle when noopener opens the page', async () => {
      render(); await click(button('网页'));
      await vi.waitFor(() => expect(openBrowser).toHaveBeenCalledWith(url, '_blank', 'noopener,noreferrer'));
      expect(openBrowser).toHaveBeenCalledOnce();
      expect(driver.toast).not.toHaveBeenCalled();
    });

    it('does not open a second tab after native success', async () => {
      driver.openNative.mockResolvedValueOnce(undefined);
      render(); await click(button('网页'));
      await vi.waitFor(() => expect(driver.openNative).toHaveBeenCalledWith(url));
      expect(openBrowser).not.toHaveBeenCalled();
      expect(driver.toast).not.toHaveBeenCalled();
    });

    it('reports a browser exception without exposing its message', async () => {
      openBrowser.mockImplementationOnce(() => { throw new Error('fixture-private'); });
      render(); await click(button('网页'));
      await vi.waitFor(() => expect(driver.toast).toHaveBeenCalledWith('无法打开网页', 'error'));
    });

    it('rejects non-web protocols before calling either opener', async () => {
      driver.state.config.canvasQuickActions![0].url = 'ftp://example.test/file';
      render(); await click(button('网页'));
      await vi.waitFor(() => expect(driver.toast).toHaveBeenCalledWith('仅支持 http/https 网页地址', 'error'));
      expect(driver.openNative).not.toHaveBeenCalled();
      expect(openBrowser).not.toHaveBeenCalled();
    });
  });

  it('keeps radial edits open after failure and closes only on successful retry', async () => {
    component = () => CanvasRadialMenu({ position: { x: 400, y: 300 }, onClose: driver.close });
    render(); await click(button('自定义圆环快捷方式'));
    driver.save.mockRejectedValueOnce(new Error('fixture'));
    await click(button('保存设置'));
    expect(all(tree, (e) => e.props.role === 'dialog')).toHaveLength(1);
    expect(driver.close).not.toHaveBeenCalled(); expect(driver.toast).not.toHaveBeenCalled();
    await click(button('保存设置'));
    expect(driver.close).toHaveBeenCalledOnce(); expect(driver.toast).toHaveBeenCalledWith('画布圆环快捷方式已保存');
  });

  it('submits only the selected asset folder and preserves it for a retry with a fresh baseline', async () => {
    component = AssetSearchWindow; render(); await click(button('添加'));
    driver.saveOrdinary.mockRejectedValueOnce(new Error('fixture-private'));
    await click(button('📁 添加文件夹'));
    expect(text(tree)).toContain('文件夹设置保存失败'); expect(text(tree)).not.toContain('fixture-private');
    driver.readOrdinary.mockResolvedValue({ providers: {}, theme: 'light', assetFolders: ['other-folder'] });
    await click(button('重试保存'));
    expect(driver.pick).toHaveBeenCalledOnce();
    expect(driver.saveOrdinary.mock.calls[1][1]).toEqual({
      baseline: { providers: {}, theme: 'light', assetFolders: ['other-folder'] },
      changes: [{ path: ['assetFolders'], before: ['other-folder'], after: ['other-folder', 'fixture-folder'] }],
    });
    expect(text(tree)).not.toContain('文件夹设置保存失败');
  });
});
