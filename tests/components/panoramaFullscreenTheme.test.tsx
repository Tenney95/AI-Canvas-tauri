import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppearanceMode } from '../../src/types';
import XiaoLuoPanoramaFullscreen from '../../src/components/nodes/panorama/XiaoLuoPanoramaFullscreen';

const driver = vi.hoisted(() => ({
  server: false,
  subscribe: undefined as undefined | ((notify: () => void) => () => void),
}));
vi.mock('react', async (load) => ({
  ...await load<typeof import('react')>(),
  useSyncExternalStore(subscribe: typeof driver.subscribe, current: () => string, server: () => string) {
    driver.subscribe = subscribe;
    return driver.server ? server() : current();
  },
}));
vi.mock('../../src/i18n', () => ({ useT: () => (key: string) => key }));
vi.mock('../../src/components/nodes/panorama/internal/PanoramaViewer', () => ({
  PanoramaViewer: ({ theme }: { theme: string }) => <div data-theme={theme} />,
}));

function render(theme: AppearanceMode) {
  return renderToStaticMarkup(
    <XiaoLuoPanoramaFullscreen imageUrl="blob:panorama" theme={theme} onClose={vi.fn()} onCapture={vi.fn()} />,
  );
}

afterEach(() => {
  driver.server = false;
  driver.subscribe = undefined;
  vi.unstubAllGlobals();
});

describe('panorama fullscreen appearance', () => {
  it('reads the current system preference and releases its subscription on close', () => {
    const media = { matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() };
    vi.stubGlobal('window', { matchMedia: () => media });
    expect(render('system')).toContain('data-theme="light"');
    const notify = vi.fn();
    const release = driver.subscribe!(notify);
    expect(media.addEventListener).toHaveBeenCalledWith('change', notify);
    media.matches = false;
    expect(render('system')).toContain('data-theme="dark"');
    release();
    expect(media.removeEventListener).toHaveBeenCalledWith('change', notify);
  });

  it('keeps explicit appearance choices independent of the display', () => {
    vi.stubGlobal('window', { matchMedia: () => ({ matches: true }) });
    expect(render('dark')).toContain('data-theme="dark"');
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
    expect(render('light')).toContain('data-theme="light"');
  });

  it('uses a stable server snapshot before the client preference is available', () => {
    driver.server = true;
    expect(render('system')).toContain('data-theme="dark"');
  });
});
