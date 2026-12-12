import { createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import CanvasToolbar from '../../src/components/canvas/CanvasToolbar';
import ConnectionMenu from '../../src/components/canvas/ConnectionMenu';
import { syncPerformanceModeRuntime } from '../../src/services/performanceModeRuntime';
import { playNodeExit, trackNodeExitPreparation, waitForPendingNodeExits } from '../../src/utils/nodeAnimations';

vi.mock('../../src/components/canvas/CanvasZoomControl', () => ({ default: () => null }));

afterEach(() => {
  syncPerformanceModeRuntime(false);
  vi.unstubAllGlobals();
});

describe('canvas controls and motion', () => {
  it.each([true, false])('reflects the grid state on its UI Kit button (%s)', (showGrid) => {
    const noop = vi.fn();
    const html = renderToStaticMarkup(
      <CanvasToolbar showGrid={showGrid} edgeDisplayMode="curved" onToggleGrid={noop} onToggleLine={noop}
        mode="auto" disabled={false} minZoom={0.1} maxZoom={2} onAutoFit={noop}
        onZoomChange={noop} onStepZoom={noop} onToggleLock={noop} />,
    );
    expect(html).toContain(`aria-pressed="${showGrid}"`);
    expect(html.match(/class="ui-icon-btn /g)).toHaveLength(2);
    expect(html.includes('is-active')).toBe(showGrid);
  });

  it('keeps the drop point as the origin when the menu shifts at a viewport edge', () => {
    vi.stubGlobal('window', Object.assign(new EventTarget(), { innerWidth: 1000, innerHeight: 700 }));
    const props = {
      position: { x: 990, y: 680 }, sourceNodeType: 'ai-text', direction: 'output' as const,
      sourceNode: undefined, menuRef: createRef<HTMLDivElement>(), onSelect: vi.fn(),
      connectionMenuMap: { 'ai-text': [{ type: 'ai-image' as const, label: '生成图像' }] },
    };
    const html = renderToStaticMarkup(<ConnectionMenu {...props} visible />);
    expect(html).toContain('transform-origin:clamp(0px, 258px, 100%) clamp(0px, 338px, 100%)');
    expect(html).toContain('ui-menu__item');
    expect(html).toContain('生成图像');
    expect(html).not.toContain('anim-btn');
    expect(renderToStaticMarkup(<ConnectionMenu {...props} visible={false} />)).toBe('');
  });

  it('skips only the visual exit in performance mode and still waits for pending imports', async () => {
    const add = vi.fn();
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
    vi.stubGlobal('document', { querySelector: () => ({
      querySelector: () => ({ classList: { add, remove: vi.fn() } }),
    }) });
    syncPerformanceModeRuntime(true);
    let finish!: () => void;
    trackNodeExitPreparation(new Promise<void>((resolve) => { finish = resolve; }));
    const settled = vi.fn();
    const waiting = waitForPendingNodeExits().then(settled);
    try {
      await playNodeExit(['visible-node']);
      expect(add).not.toHaveBeenCalled();
      expect(settled).not.toHaveBeenCalled();
    } finally {
      finish();
      await waiting;
    }
    expect(settled).toHaveBeenCalledTimes(1);
  });
});
