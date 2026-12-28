/**
 * uiScaleRuntime — 回归测试：界面缩放规范化、档位步进与原生同步。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
  mocks.invoke.mockImplementation(async (_command: string, args?: { scale?: number }) => args?.scale ?? 1);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('uiScaleRuntime', () => {
  it('normalizes, formats, and steps UI scale presets within bounds', async () => {
    const runtime = await import('../../src/services/uiScaleRuntime');
    expect(runtime.normalizeUiScale(undefined)).toBe(1);
    expect(runtime.normalizeUiScale(Number.NaN)).toBe(1);
    expect(runtime.normalizeUiScale(0.5)).toBe(0.8);
    expect(runtime.normalizeUiScale(2)).toBe(1.5);
    expect(runtime.normalizeUiScale(1.104)).toBe(1.1);
    expect(runtime.formatUiScalePercent(1.25)).toBe('125%');

    expect(runtime.stepUiScale(1, 1)).toBe(1.1);
    expect(runtime.stepUiScale(1.1, 1)).toBe(1.25);
    expect(runtime.stepUiScale(1.25, 1)).toBe(1.5);
    expect(runtime.stepUiScale(1.5, 1)).toBe(1.5);
    expect(runtime.stepUiScale(1, -1)).toBe(0.9);
    expect(runtime.stepUiScale(0.9, -1)).toBe(0.8);
    expect(runtime.stepUiScale(0.8, -1)).toBe(0.8);
  });

  it('syncs once on startup even for 100%, deduplicates repeats, and notifies subscribers', async () => {
    const runtime = await import('../../src/services/uiScaleRuntime');
    const listener = vi.fn();
    const unsubscribe = runtime.subscribeUiScale(listener);

    await expect(runtime.syncUiScale(undefined)).resolves.toBe(1);
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    expect(mocks.invoke).toHaveBeenLastCalledWith('set_app_ui_scale', { scale: 1 });
    expect(listener).toHaveBeenCalledWith(1);

    await expect(runtime.syncUiScale(1)).resolves.toBe(1);
    expect(mocks.invoke).toHaveBeenCalledTimes(1);

    await expect(runtime.syncUiScale(1.25)).resolves.toBe(1.25);
    expect(mocks.invoke).toHaveBeenCalledTimes(2);
    expect(mocks.invoke).toHaveBeenLastCalledWith('set_app_ui_scale', { scale: 1.25 });
    expect(runtime.getAppliedUiScale()).toBe(1.25);
    expect(listener).toHaveBeenLastCalledWith(1.25);

    unsubscribe();
    await runtime.syncUiScale(1.5);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('快速切回上个档位时仍下发最终比例，忽略中间档位的迟到响应', async () => {
    const runtime = await import('../../src/services/uiScaleRuntime');
    await runtime.syncUiScale(1);
    const listener = vi.fn();
    const unsubscribe = runtime.subscribeUiScale(listener);
    let finish!: (scale: number) => void;
    mocks.invoke.mockImplementationOnce(() => new Promise<number>((resolve) => { finish = resolve; }));
    const pending = runtime.syncUiScale(1.25);
    await runtime.syncUiScale(1);
    finish(1.25);
    await pending;

    expect(mocks.invoke).toHaveBeenCalledTimes(3);
    expect(mocks.invoke).toHaveBeenLastCalledWith('set_app_ui_scale', { scale: 1 });
    expect(runtime.getAppliedUiScale()).toBe(1);
    expect(listener.mock.calls).toEqual([[1]]);
    await runtime.syncUiScale(1);
    expect(mocks.invoke).toHaveBeenCalledTimes(3);
    unsubscribe();
  });

  it('ignores out-of-order responses and allows retry after native failure', async () => {
    const runtime = await import('../../src/services/uiScaleRuntime');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let resolveFirst!: (value: number) => void;
      mocks.invoke
        .mockImplementationOnce(() => new Promise<number>((resolve) => { resolveFirst = resolve; }))
        .mockResolvedValueOnce(1.5);

      const first = runtime.syncUiScale(1.25);
      const second = runtime.syncUiScale(1.5);
      await expect(second).resolves.toBe(1.5);
      resolveFirst(1.25);
      await expect(first).resolves.toBe(1.5);
      expect(runtime.getAppliedUiScale()).toBe(1.5);

      mocks.invoke.mockRejectedValueOnce(new Error('transient'));
      await expect(runtime.syncUiScale(1.1)).resolves.toBe(1.5);
      expect(runtime.getAppliedUiScale()).toBe(1.5);

      mocks.invoke.mockResolvedValueOnce(1.1);
      await expect(runtime.syncUiScale(1.1)).resolves.toBe(1.1);
      expect(runtime.getAppliedUiScale()).toBe(1.1);
    } finally {
      warn.mockRestore();
    }
  });

  it('stays at 100% without invoking native commands outside Tauri', async () => {
    vi.stubGlobal('window', {});
    const runtime = await import('../../src/services/uiScaleRuntime');
    expect(runtime.isUiScaleSupported()).toBe(false);
    await expect(runtime.syncUiScale(1.25)).resolves.toBe(1);
    expect(runtime.getAppliedUiScale()).toBe(1);
    expect(mocks.invoke).not.toHaveBeenCalled();
  });
});
