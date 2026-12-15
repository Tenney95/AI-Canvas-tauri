import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizeAppearanceTheme } from '../../src/services/appearance/appearanceDefaults';
import { windowFrameSampling } from '../../src/services/appearance/appearanceRuntime';

describe('window frame sampling preference', () => {
  afterEach(() => { windowFrameSampling.set('on'); });

  it('defaults on and only notifies active listeners on actual changes', () => {
    expect(windowFrameSampling.getSnapshot()).toBe('on');
    const listener = vi.fn(windowFrameSampling.getSnapshot);
    const unsubscribe = windowFrameSampling.subscribe(listener);
    try {
      windowFrameSampling.set('off');
      windowFrameSampling.set('off');
      windowFrameSampling.set('unavailable');
      windowFrameSampling.set('on');
      windowFrameSampling.set('off');
    } finally {
      unsubscribe();
    }
    windowFrameSampling.set('on');
    expect(listener.mock.results.map(result => result.value)).toEqual(['off', 'unavailable', 'on', 'off']);
  });

  it('keeps an explicit opt-out across theme changes and out of exported settings', () => {
    windowFrameSampling.set('off');
    const windowFrame = { refractionStrength: 74, sampling: 'on', windowFrameSampling: true };
    const theme = normalizeAppearanceTheme({ ui: { liquidGlassEnabled: true, windowFrame } });
    expect(windowFrameSampling.getSnapshot()).toBe('off');
    expect(normalizeAppearanceTheme(theme).ui.windowFrame).toStrictEqual({ refractionStrength: 74 });
    expect(windowFrameSampling.getSnapshot()).toBe('off');
  });
});
