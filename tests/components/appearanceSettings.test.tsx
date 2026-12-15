/**
 * appearanceSettings — 回归测试：appearance settings rendering。
 */
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AppState } from '../../src/store/useAppStore';
import { createBuiltinAppearanceThemes } from '../../src/services/appearance/appearanceDefaults';

const driver = vi.hoisted(() => ({ state: {} as AppState }));
vi.mock('../../src/store/useAppStore', () => ({
  useAppStore: (selector: (state: AppState) => unknown) => selector(driver.state),
}));
vi.mock('../../src/i18n', () => ({
  useT: () => (value: string, params?: Record<string, string | number>) => Object.entries(params ?? {})
    .reduce((text, [key, replacement]) => text.replaceAll(`{${key}}`, String(replacement)), value),
}));
vi.mock('../../src/services/fileService', () => ({ saveBinaryToLocalFile: vi.fn() }));
vi.mock('../../src/components/shared/ModalOverlay', () => ({ default: () => null }));

import { WindowFrameControls } from '../../src/components/settings/appearance/AppearanceSurfaceControls';
import AppearanceSettings from '../../src/components/settings/AppearanceSettings';

describe('appearance settings rendering', () => {
  it.each([false, true])('shows the liquid glass switch for the current preset (%s)', (enabled) => {
    const theme = createBuiltinAppearanceThemes()[0];
    theme.ui.liquidGlassEnabled = enabled;
    driver.state = {
      config: { providers: {}, appearance: theme },
      appearanceThemes: createBuiltinAppearanceThemes(),
    } as AppState;
    const markup = renderToStaticMarkup(<AppearanceSettings />);
    const toggle = markup.match(/<button[^>]*aria-label="液体玻璃效果"[^>]*>/g);
    expect(toggle).toHaveLength(1);
    expect(toggle?.[0]).toContain('role="switch"');
    expect(toggle?.[0]).toContain('aria-checked="' + enabled + '"');
  });

  it.each(createBuiltinAppearanceThemes())('opens the $name preset without a render error', (theme) => {
    driver.state = {
      config: { providers: {}, theme: theme.mode, appearance: theme },
      appearanceThemes: createBuiltinAppearanceThemes(),
    } as AppState;
    const markup = renderToStaticMarkup(<AppearanceSettings />);
    expect(markup).toContain('appearance-settings-view');
    expect(markup).toContain('connection-handles-settings');
    expect(markup).toContain('button-appearance-settings');
    const modes = markup.match(/<div role="group" aria-label="主题模式"[^>]*>([\s\S]*?)<\/div>/)?.[1];
    expect(modes?.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(modes?.match(/aria-pressed="false"/g)).toHaveLength(2);
    expect(modes).not.toMatch(/<svg[^>]*text-(?:brand|canvas-text-muted)/);
    expect(markup).toContain('恢复按钮默认');
    expect(markup).toContain('aria-label="普通按钮 · 背景恢复跟随主题" aria-pressed="true"');
    expect(markup).toContain('aria-label="主按钮 · 背景恢复跟随主题" aria-pressed="true"');
    for (const preset of createBuiltinAppearanceThemes()) {
      expect(markup).toContain(`aria-label="外观预设：${preset.name}" aria-pressed="${preset.id === theme.id}"`);
    }
  });

  it.each([true, false])('previews the preset grid state (%s) and uses contrast-aware label colors', (gridVisible) => {
    const theme = createBuiltinAppearanceThemes()[1];
    theme.mode = 'system';
    theme.canvas.gridVisible = gridVisible;
    driver.state = {
      config: { providers: {}, appearance: theme },
      appearanceThemes: [theme],
    } as AppState;
    const markup = renderToStaticMarkup(<AppearanceSettings />);
    expect(markup.includes('bg-dot-pattern-')).toBe(gridVisible);
    const badge = markup.match(/<span[^>]*>当前使用<\/span>/)?.[0];
    expect(badge).toContain('bg-[var(--ui-brand-fill)]');
    expect(badge).toContain('text-[var(--brand-contrast)]');
  });

  it.each([
    { windowGlassFrame: undefined, performanceMode: false, visible: true },
    { windowGlassFrame: true, performanceMode: false, visible: true },
    { windowGlassFrame: false, performanceMode: false, visible: false },
    { windowGlassFrame: true, performanceMode: true, visible: false },
  ])('shows the frame in the layout preview with preference $windowGlassFrame and performance mode $performanceMode',
    ({ windowGlassFrame, performanceMode, visible }) => {
      const theme = createBuiltinAppearanceThemes()[0];
      driver.state = {
        config: { providers: {}, appearance: theme, windowGlassFrame, performanceMode },
        appearanceThemes: createBuiltinAppearanceThemes(),
      } as AppState;
      const markup = renderToStaticMarkup(<AppearanceSettings />);
      const toggle = markup.match(/<button[^>]*aria-label="玻璃外框"[^>]*>/g);
      expect(toggle).toHaveLength(1);
      expect(toggle?.[0]).toContain('role="switch"');
      expect(toggle?.[0]).toContain(`aria-checked="${visible}"`);
      expect(toggle?.[0].includes('disabled=')).toBe(performanceMode);
      expect(markup.includes('appearance-layout__frame')).toBe(visible);
      expect(markup.includes('性能模式下已关闭玻璃外框')).toBe(performanceMode);
      expect(markup).toContain('appearance-frame-swatch');
      expect(markup).toContain('appearance-layout__canvas');
    });

  it('places the glass frame editor after the border swatch and bounds all four sliders', () => {
    const theme = createBuiltinAppearanceThemes()[0];
    driver.state = {
      config: { providers: {}, theme: theme.mode, appearance: theme },
      appearanceThemes: createBuiltinAppearanceThemes(),
    } as AppState;
    const layout = renderToStaticMarkup(<AppearanceSettings />);
    expect(layout.indexOf('玻璃外框')).toBeGreaterThan(layout.indexOf('组件边框'));
    const custom = { ...theme, ui: { ...theme.ui, windowFrame: {
      color: '#3a70be', opacity: 0.43, blur: 11, width: 12, radius: 0,
    } } };
    const markup = renderToStaticMarkup(<WindowFrameControls theme={custom} onChange={vi.fn()} />);
    expect(markup).toContain('恢复外框默认');
    expect(markup).toContain('value="#3a70be"');
    const ranges = markup.match(/<input[^>]*type="range"[^>]*>/g) ?? [];
    expect(ranges).toHaveLength(4);
    for (const [index, [min, max, value]] of [[0, 100, 57], [0, 48, 11], [1, 16, 12], [0, 32, 0]].entries()) {
      expect(ranges[index]).toContain(`min="${min}" max="${max}" step="1" value="${value}"`);
    }
  });

  it('offers a separate frame material even when the rest of the interface uses ordinary controls', () => {
    const theme = createBuiltinAppearanceThemes()[0];
    const render = () => renderToStaticMarkup(<WindowFrameControls theme={theme} onChange={vi.fn()} />);
    theme.ui.liquidGlassEnabled = false;
    expect(render()).toMatch(/<button[^>]+aria-pressed="true"[^>]*>跟随界面<\/button>/);
    theme.ui.windowFrame = { material: 'liquid', refractionStrength: 37 };
    const liquid = render();
    expect(liquid).toContain('aria-label="外框材质"');
    expect(liquid).toMatch(/<button[^>]+aria-pressed="true"[^>]*>液体玻璃<\/button>/);
    expect(liquid).toContain('左上角 4×');
    expect(liquid).toContain('min="0" max="140" step="1" value="37"');
    theme.ui.liquidGlassEnabled = true;
    theme.ui.windowFrame.material = 'frosted';
    const frosted = render();
    expect(frosted).toMatch(/<button[^>]+aria-pressed="true"[^>]*>普通磨砂<\/button>/);
    expect(frosted).toContain('appearance-frame-preview__shell');
    expect(frosted).not.toContain('折射强度');
    expect(frosted).not.toContain('appearance-frame-lens');
  });

  it('adds one refraction control and a local comparison only for Liquid Glass', () => {
    const theme = createBuiltinAppearanceThemes()[0];
    const render = () => renderToStaticMarkup(<WindowFrameControls theme={theme} onChange={vi.fn()} />);
    theme.ui.liquidGlassEnabled = true;
    const markup = render();
    expect(markup.match(/type="range"/g)).toHaveLength(5);
    expect(markup.match(/>外框宽度<\/label>/g)).toHaveLength(1);
    expect(markup).toContain('min="0" max="140" step="1" value="85"');
    expect(markup).toContain('左上角 4×');
    for (const text of ['光带', '图标', '线条', '直透', '折射']) expect(markup).toContain(`>${text}</button>`);
    theme.ui.windowFrame = { refractionMode: 'direct', refractionStrength: 39 };
    const direct = render();
    expect(direct).toMatch(/<button[^>]+aria-pressed="true"[^>]*>直透<\/button>/);
    expect(direct).toContain('min="0" max="140" step="1" value="39"');
    theme.ui.liquidGlassEnabled = false;
    expect(render()).not.toContain('折射强度');
    expect(render()).not.toContain('appearance-frame-lens');
  });

  it('keeps custom preset selection separate from rename and delete buttons', () => {
    const custom = { ...createBuiltinAppearanceThemes()[0], id: 'custom', name: '我的预设', builtin: false };
    driver.state = {
      config: { providers: {}, appearance: custom },
      appearanceThemes: [...createBuiltinAppearanceThemes(), custom],
    } as AppState;
    const markup = renderToStaticMarkup(<AppearanceSettings />);
    const selector = markup.match(/<button[^>]*aria-label="外观预设：我的预设"[^>]*>[\s\S]*?<\/button>/)?.[0];
    expect(selector).toBeDefined();
    expect(selector).toContain('aria-pressed="true"');
    expect(selector).not.toContain('删除预设');
    expect(selector?.match(/<button/g)).toHaveLength(1);
    expect(markup).toContain('title="重命名"');
    expect(markup).toContain('aria-label="删除预设"');
  });

  it('renders single node preview with real canvas nodes when available', () => {
    driver.state = {
      config: { providers: {}, theme: 'dark' },
      appearanceThemes: createBuiltinAppearanceThemes(),
      nodes: [
        {
          id: 'test-node-1',
          type: 'ai-image',
          data: { label: '我的自定义图片节点', prompt: '赛博朋克城市夜景', displayId: 42 },
          position: { x: 0, y: 0 },
        },
      ],
    } as unknown as AppState;

    const markup = renderToStaticMarkup(<AppearanceSettings />);
    expect(markup).toContain('我的自定义图片节点');
    expect(markup).toContain('#42');
  });

  it('renders fallback blank node templates when canvas is empty', () => {
    driver.state = {
      config: { providers: {}, theme: 'dark' },
      appearanceThemes: createBuiltinAppearanceThemes(),
      nodes: [],
    } as unknown as AppState;

    const markup = renderToStaticMarkup(<AppearanceSettings />);
    expect(markup).toContain('生成图像');
  });

  it('renders solar-system preset with dark background and solar planet in the card background', () => {
    driver.state = {
      config: { providers: {}, theme: 'dark' },
      appearanceThemes: createBuiltinAppearanceThemes(),
      nodes: [
        {
          id: 'test-node-1',
          type: 'ai-image',
          data: { label: '我的画布图片节点', prompt: '花园美景', displayId: 17 },
          position: { x: 0, y: 0 },
        },
      ],
    } as unknown as AppState;

    const markup = renderToStaticMarkup(<AppearanceSettings />);
    // Must NOT contain the old blue radial gradient
    expect(markup).not.toContain('rgba(99, 102, 241, 0.28)');
    // Must render the starry background
    expect(markup).toContain('solar-stars');
    // Must render a solar planet image in the background with planet alt name (like 地球, 木星, 土星, etc.)
    expect(markup).toMatch(/alt="(地球|木星|土星|火星|水星|金星|天王星|海王星)"/);
    // Node itself should preserve canvas node's actual label/displayId
    expect(markup).toContain('我的画布图片节点');
    expect(markup).toContain('#17');
  });
});
