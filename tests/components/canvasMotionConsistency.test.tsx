import { readFileSync } from 'node:fs';
import { parse } from 'postcss';
import { createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ReactFlowProvider } from '@xyflow/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CanvasGrid } from '../../src/components/canvas/CanvasGuides';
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
  it('uses the live appearance grid color while keeping the legacy background fallback', () => {
    const renderGrid = (appearanceColor?: string) => {
      const props = { color: 'rgb(88 88 104)', appearanceColor };
      return renderToStaticMarkup(<ReactFlowProvider><CanvasGrid {...props} /></ReactFlowProvider>);
    };
    expect(renderGrid()).toContain('rgb(88 88 104)');
    expect(renderGrid()).not.toContain('--canvas-grid-color');
    expect(renderGrid('#585868')).toContain('var(--canvas-grid-color, #585868)');
    expect(renderGrid('transparent')).toContain('var(--canvas-grid-color, transparent)');
  });

  it.each([
    ['ui-kit-selection', /\.ui-switch[^,]*::after/, 'transform'],
    ['ui-kit-selection', /\.ui-tabs__indicator\[data-travel\]/, 'transform'],
    ['prompt', /\.(prompt-submit-wrap|image-batch-clip|image-batch-menu)\b/, 'transform'],
    ['mention-picker', /\.mention-(dropdown|picker)\b/, 'transform'],
    ['ui-kit-scrollbar', /\.ui-scrollbar__thumb.*::before/, 'transform'],
    ['sidebar', /\.sidebar-floating\b/, 'translate'],
    ['range-controls', /::-(webkit-slider-thumb|moz-range-thumb)/, 'transform'],
  ] as const)('keeps %s %s transitions off layout properties', (file, selector, movement) => {
    const source = readFileSync(new URL(`../../src/styles/${file}.css`, import.meta.url), 'utf8');
    const transitions: string[] = [];
    parse(source).walkRules(selector, (rule) => {
      rule.walkDecls(/^transition(-property)?$/, ({ value }) => { transitions.push(value); });
    });
    expect(transitions.some((value) => value.includes(movement))).toBe(true);
    for (const value of transitions) {
      expect(value).not.toMatch(/\b(all|width|height|left|top|right|bottom|inset)\b/);
    }
  });

  it('does not start a one-frame transition on immediate viewport and menu updates', () => {
    const source = readFileSync(new URL('../../src/styles/base.css', import.meta.url), 'utf8');
    const modes = new Set<string>();
    parse(source).walkRules((rule) => {
      const mode = rule.selector.startsWith('html[data-performance-mode] *') ? 'performance'
        : rule.parent?.type === 'atrule' && rule.parent.params === '(prefers-reduced-motion: reduce)' ? 'reduced' : null;
      if (!mode) return;
      rule.walkDecls('transition-duration', (decl) => {
        modes.add(mode);
        expect(decl.value).toBe('0s');
      });
    });
    expect(modes).toEqual(new Set(['performance', 'reduced']));
  });

  it.each(['visible', 'hidden', 'disabled'] as const)('reflects the grid state on its UI Kit button (%s)', (gridState) => {
    const noop = vi.fn();
    const html = renderToStaticMarkup(
      <CanvasToolbar gridState={gridState} edgeDisplayMode="curved" onToggleGrid={noop} onToggleLine={noop}
        mode="auto" disabled={false} minZoom={0.1} maxZoom={2} onAutoFit={noop}
        onZoomChange={noop} onStepZoom={noop} onToggleLock={noop} />,
    );
    const gridButton = html.match(/<button[^>]*aria-pressed="(?:true|false)"[^>]*>/)?.[0] ?? '';
    expect(gridButton).toContain(`aria-pressed="${gridState === 'visible'}"`);
    expect(html.match(/class="ui-icon-btn /g)).toHaveLength(2);
    expect(gridButton.includes('is-active')).toBe(gridState === 'visible');
    expect(gridButton.includes('disabled=')).toBe(gridState === 'disabled');
    if (gridState === 'disabled') expect(gridButton).toContain('data-tooltip="外观设置 → 画布背景 → 显示网格"');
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
