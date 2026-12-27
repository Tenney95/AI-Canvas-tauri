import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { createHostRenderer, node, nodes } from './reactHostRenderer';

const desktop = vi.hoisted(() => ({ getCurrentWindow: vi.fn() }));
vi.mock('@tauri-apps/api/window', () => desktop);
vi.mock('../../src/i18n', () => ({ useT: () => (key: string) => key }));
vi.mock('../../src/store/useAppStore', () => ({
  useAppStore: (select: (state: { config: object }) => unknown) => select({ config: {} }),
}));

const renderer = createHostRenderer();
let unmount: (() => Promise<void>) | undefined;

async function mountTitlebar(isFullscreen: () => Promise<boolean>, onResized: (check: () => void) => Promise<() => void>) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('window', { __TAURI__: {} });
  vi.stubGlobal('navigator', { userAgent: 'Macintosh' });
  desktop.getCurrentWindow.mockImplementation(() => ({ isFullscreen, onResized }));
  const { default: Titlebar } = await import('../../src/components/Titlebar');
  const container = node('root');
  const root = renderer.createRoot(container);
  unmount = async () => {
    unmount = undefined;
    await act(async () => { renderer.updateContainer(null, root, null); });
  };
  const render = async () => {
    await act(async () => { renderer.updateContainer(<Titlebar />, root, null); });
    await act(async () => { await vi.dynamicImportSettled(); });
  };
  await render();
  return { render, fullscreenButton: () => nodes(container).find(item => item.props['aria-label'] === '退出全屏') };
}

afterEach(async () => { await unmount?.(); });

it('标题栏重渲染时复用窗口订阅，查询失败后下一次尺寸变化仍能更新全屏状态', async () => {
  const read = vi.fn().mockRejectedValueOnce(new Error('窗口查询失败')).mockResolvedValue(true);
  const off = vi.fn();
  const listen = vi.fn(async (_check: () => void) => off);
  const view = await mountTitlebar(read, listen);
  expect(view.fullscreenButton()).toBeUndefined();
  await view.render();
  expect(listen).toHaveBeenCalledTimes(1);
  expect(off).not.toHaveBeenCalled();
  await act(async () => { listen.mock.calls[0][0](); });
  expect(read).toHaveBeenCalledTimes(2);
  expect(view.fullscreenButton()).toBeDefined();
  await unmount?.();
  expect(off).toHaveBeenCalledTimes(1);
});

it('窗口已销毁时处理迟到的订阅与退订失败，不再发起状态查询', async () => {
  const read = vi.fn().mockResolvedValue(false);
  const off = vi.fn().mockRejectedValue(new Error('窗口已销毁'));
  let resolve!: (dispose: () => void) => void;
  const pending = new Promise<() => void>((done) => { resolve = done; });
  const listen = vi.fn((_check: () => void) => pending);
  await mountTitlebar(read, listen);
  await unmount?.();
  await act(async () => {
    listen.mock.calls[0][0]();
    resolve(off);
  });
  expect(off).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(1);
});

it('尺寸订阅被拒绝时仍保留已经读取的全屏状态', async () => {
  const listen = vi.fn().mockRejectedValue(new Error('窗口订阅已失效'));
  const view = await mountTitlebar(async () => true, listen);
  expect(view.fullscreenButton()).toBeDefined();
  expect(listen).toHaveBeenCalledTimes(1);
});
