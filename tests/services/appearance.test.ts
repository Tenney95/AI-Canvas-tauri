/**
 * appearance — 回归测试：appearance themes。
 */
import { describe, expect, it, vi } from 'vitest';
import { APPEARANCE_CANVAS_PANEL_IDS, createBuiltinAppearanceThemes, normalizeAppearanceTheme } from '../../src/services/appearance/appearanceDefaults';
import { migrateLegacyAppearance } from '../../src/services/appearance/appearanceMigration';
import { applyAppearanceTheme, resolveAppearancePanelBackground, resolveAppearanceTheme, resolveWindowFrame, setAppearancePanelLinked, updateAppearancePanelBackground } from '../../src/services/appearance/appearanceRuntime';
import type { AppConfig } from '../../src/types';

const BACKGROUND_IMAGE = {
  kind: 'image' as const,
  imageFit: 'fill' as const,
  imageDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2WQAAAAASUVORK5CYII=',
};

const SVG_BACKGROUND_IMAGE = {
  ...BACKGROUND_IMAGE,
  imageDataUrl: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxIDEiPjxyZWN0IHdpZHRoPSIxIiBoZWlnaHQ9IjEiIGZpbGw9InJlZCIvPjwvc3ZnPg==',
};

function mountThemeRoot() {
  const values = new Map<string, string>();
  const dataset: Record<string, string> = {};
  const root = {
    dataset,
    setAttribute: vi.fn((name: string, value: string) => {
      if (name === 'data-theme') dataset.theme = value;
      if (name === 'data-appearance-id') dataset.appearanceId = value;
    }),
    style: {
      getPropertyValue: (name: string) => values.get(name) ?? '',
      setProperty: vi.fn((name: string, value: string) => values.set(name, value)),
      removeProperty: (name: string) => values.delete(name),
    },
  };
  const getAnimations = vi.fn<() => unknown[]>(() => []);
  vi.stubGlobal('document', { documentElement: root, timeline: { currentTime: 20 }, getAnimations });
  return { root, values, getAnimations };
}

const glassPreset = (mode: 'dark' | 'light', enabled = true) => normalizeAppearanceTheme({
  id: `standard-${mode}`, mode, ui: { liquidGlassEnabled: enabled },
});

describe('appearance theme changes', () => {
  it('only writes changed inline tokens, including custom edits and externally reset values', () => {
    const { root, values } = mountThemeRoot();
    const theme = glassPreset('dark');
    applyAppearanceTheme(theme);
    const opacity = values.get('--appearance-glass-opacity');
    expect(opacity).toBe(String(theme.ui.glassOpacity));
    root.style.setProperty.mockClear();
    root.setAttribute.mockClear();
    Object.freeze(root.dataset); // 再次应用同一主题不应触发监听根属性的玻璃引擎。
    applyAppearanceTheme(theme);
    expect(root.style.setProperty).not.toHaveBeenCalled();
    expect(root.setAttribute).not.toHaveBeenCalled();

    values.delete('--appearance-glass-opacity');
    applyAppearanceTheme({ ...theme, ui: { ...theme.ui, background: '#125724' } });
    expect(values.get('--theme-bg')).toBe('#125724');
    expect(values.get('--appearance-glass-opacity')).toBe(opacity);
    expect(root.style.setProperty).not.toHaveBeenCalledWith('--brand', expect.anything());
  });

  it('settles only new color transitions once after layout, coalesces quick switches and cancels when disabled', () => {
    const { root, getAnimations } = mountThemeRoot();
    const frames: (() => void)[] = [];
    const disconnect = vi.fn();
    const observe = vi.fn();
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { frames.push(callback); }
      observe = observe;
      disconnect = disconnect;
    });
    class Transition {
      transitionProperty: string;
      startTime = 20;
      finish = vi.fn();
      constructor(property: string) { this.transitionProperty = property; }
    }
    vi.stubGlobal('CSSTransition', Transition);
    const colors = ['color', 'background-color', 'border-top-color', 'box-shadow', 'fill', 'stroke'].map(name => new Transition(name));
    // Reading timing after finish() can flush styles once per transition.
    Object.defineProperty(colors.at(-1), 'startTime', { get: () => {
      expect(colors[0].finish).not.toHaveBeenCalled();
      return 20;
    } });
    const others = [
      new Transition('transform'), new Transition('opacity'),
      Object.assign(new Transition('color'), { startTime: 10 }),
      Object.assign(new Transition('color'), { playState: 'paused' }),
      { transitionProperty: 'color', finish: vi.fn() },
    ];
    getAnimations.mockReturnValue([...colors, ...others]);

    applyAppearanceTheme(glassPreset('dark'));
    applyAppearanceTheme(glassPreset('dark'));
    expect(observe).not.toHaveBeenCalled();
    applyAppearanceTheme(glassPreset('light'));
    applyAppearanceTheme(glassPreset('dark'));
    expect(observe).toHaveBeenCalledExactlyOnceWith(root);
    expect(getAnimations).not.toHaveBeenCalled();
    frames[0]();
    expect(disconnect).toHaveBeenCalledTimes(1);
    for (const item of colors) expect(item.finish).toHaveBeenCalledTimes(1);
    for (const item of others) expect(item.finish).not.toHaveBeenCalled();

    applyAppearanceTheme(glassPreset('light'));
    applyAppearanceTheme(glassPreset('light', false));
    expect(disconnect).toHaveBeenCalledTimes(2);
    frames[1]();
    applyAppearanceTheme(glassPreset('dark', false));
    expect(observe).toHaveBeenCalledTimes(2);
    expect(getAnimations).toHaveBeenCalledTimes(1);
  });

  it('applies themes without animation APIs and safely skips server rendering', () => {
    vi.stubGlobal('document', undefined);
    applyAppearanceTheme(glassPreset('light'));
    vi.stubGlobal('document', { documentElement: null });
    applyAppearanceTheme(glassPreset('dark'));
    const { root, getAnimations } = mountThemeRoot();
    vi.stubGlobal('ResizeObserver', undefined);
    applyAppearanceTheme(glassPreset('dark'));
    applyAppearanceTheme(glassPreset('light'));
    expect(root.dataset.theme).toBe('light');
    expect(getAnimations).not.toHaveBeenCalled();
  });
});

describe('appearance themes', () => {
  it('only opts into liquid glass with an explicit boolean and keeps it through system theme changes', () => {
    for (const preset of createBuiltinAppearanceThemes()) expect(preset.ui.liquidGlassEnabled).toBe(false);
    for (const value of [undefined, null, false, 1, 'true', 'false', {}, []]) {
      expect(normalizeAppearanceTheme({ ui: { liquidGlassEnabled: value } }).ui.liquidGlassEnabled).toBe(false);
    }
    const root = { dataset: {}, setAttribute: vi.fn(), style: { setProperty: vi.fn(), removeProperty: vi.fn() } } as unknown as HTMLElement;
    vi.stubGlobal('document', { documentElement: root });
    vi.stubGlobal('window', { matchMedia: () => ({ matches: true }) });
    const theme = normalizeAppearanceTheme({ id: 'standard-dark', mode: 'system', ui: { liquidGlassEnabled: true } });
    const restored = normalizeAppearanceTheme(JSON.parse(JSON.stringify(theme)));
    expect(resolveAppearanceTheme(restored).ui.liquidGlassEnabled).toBe(true);
    applyAppearanceTheme(restored);
    expect(root.dataset.liquidGlass).toBe('on');
    applyAppearanceTheme(normalizeAppearanceTheme({ mode: 'light' }));
    expect(root.dataset.liquidGlass).toBe('off');
  });

  it.each([
    { liquidGlassEnabled: false, material: undefined, expected: 'frosted' },
    { liquidGlassEnabled: true, material: undefined, expected: 'liquid' },
    { liquidGlassEnabled: false, material: 'liquid', expected: 'liquid' },
    { liquidGlassEnabled: true, material: 'frosted', expected: 'frosted' },
  ])('resolves frame material $material with UI glass $liquidGlassEnabled', ({ liquidGlassEnabled, material, expected }) => {
    const { root } = mountThemeRoot();
    let light = false;
    vi.stubGlobal('window', { matchMedia: () => ({ matches: light }) });
    try {
      const frame = { ...(material ? { material } : {}), width: 9, refractionStrength: 42 };
      const theme = normalizeAppearanceTheme({
        id: 'standard-dark', mode: 'system', ui: { liquidGlassEnabled, windowFrame: frame },
      });
      const restored = normalizeAppearanceTheme(JSON.parse(JSON.stringify(theme)));
      for (const systemLight of [false, true]) {
        light = systemLight;
        applyAppearanceTheme(restored);
        expect(root.dataset.liquidGlass).toBe(liquidGlassEnabled ? 'on' : 'off');
        expect(root.dataset.windowFrameMaterial).toBe(expected);
        expect(resolveAppearanceTheme(restored).ui.windowFrame).toStrictEqual(frame);
      }
      const follow = normalizeAppearanceTheme({
        ...restored, ui: { ...restored.ui, windowFrame: { ...restored.ui.windowFrame, material: undefined } },
      });
      expect(follow.ui.windowFrame).toStrictEqual({ width: 9, refractionStrength: 42 });
      applyAppearanceTheme(follow);
      expect(root.dataset.windowFrameMaterial).toBe(liquidGlassEnabled ? 'liquid' : 'frosted');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('ignores invalid frame materials without enabling refraction or losing valid settings', () => {
    for (const material of [true, 1, 'LIQUID', 'default', null]) {
      const theme = normalizeAppearanceTheme({ ui: { windowFrame: { material, width: 8 } } });
      expect(theme.ui.windowFrame).toStrictEqual({ width: 8 });
    }
  });

  it('keeps only valid window frame overrides, independently of panel glass settings', () => {
    const normalize = (windowFrame: unknown) => normalizeAppearanceTheme({ ui: { windowFrame } }).ui.windowFrame;
    for (const value of [null, false, [], {}, { blur: NaN, width: Infinity, radius: null, opacity: '0.5' }]) {
      expect(normalize(value)).toBeUndefined();
    }
    for (const color of ['#123', '123456', '#123456ff', 'rgb(1,2,3)', '#AB12CD; color: red', 'url(https://example.com)']) {
      expect(normalize({ color, radius: 0 })).toStrictEqual({ radius: 0 });
    }
    const source = { color: '#4A8bcD', opacity: 2, blur: -3, width: 0, radius: 99, unknown: true };
    const frame = normalize(source);
    expect(frame).toStrictEqual({ color: '#4A8bcD', opacity: 1, blur: 0, width: 1, radius: 32 });
    expect(normalize({ opacity: -1, blur: 100, width: 22, radius: -1 }))
      .toStrictEqual({ opacity: 0, blur: 48, width: 16, radius: 0 });
    expect(source.width).toBe(0);
  });

  it.each(['standard-dark', 'standard-light'])('inherits the system frame opacity with partial %s edits', (id) => {
    let light = false;
    vi.stubGlobal('window', { matchMedia: () => ({ matches: light }) });
    try {
      const theme = normalizeAppearanceTheme({ id, mode: 'system', ui: { windowFrame: { width: 9 } } });
      for (const systemLight of [false, true]) {
        light = systemLight;
        const resolved = resolveAppearanceTheme(theme);
        expect(resolved.ui.windowFrame).toStrictEqual({ width: 9 });
        expect(resolveWindowFrame(resolved)).toStrictEqual({
          color: '#FFFFFF', opacity: light ? 0.26 : 0.2, blur: 12, width: 9, radius: 16,
        });
      }
      expect(theme.ui.windowFrame).toStrictEqual({ width: 9 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('only persists valid frame optics and keeps the chosen strength in direct mode', () => {
    const read = (windowFrame: unknown) => normalizeAppearanceTheme({ ui: { windowFrame } }).ui.windowFrame;
    const input = { refractionMode: 'direct', refractionStrength: 73, scene: 'icons', position: { x: 7, y: 12 } };
    expect(read(JSON.parse(JSON.stringify(input)))).toStrictEqual({ refractionMode: 'direct', refractionStrength: 73 });
    expect(read({ refractionMode: 'other', refractionStrength: Infinity })).toBeUndefined();
    expect(read({ width: 7, refractionStrength: '85' })).toStrictEqual({ width: 7 });
    expect(read({ refractionStrength: -1 })).toStrictEqual({ refractionStrength: 0 });
    expect(read({ refractionMode: 'refract', refractionStrength: 160 })).toStrictEqual({
      refractionMode: 'refract', refractionStrength: 140,
    });
  });

  it('syncs frame highlights without changing the selected frame tint or blur', () => {
    const { values } = mountThemeRoot();
    try {
      const apply = (refractionMode: 'direct' | 'refract', refractionStrength: number) => {
        const theme = glassPreset('dark');
        theme.ui.windowFrame = { refractionMode, refractionStrength, opacity: 0.4, blur: 18 };
        applyAppearanceTheme(theme);
        expect(values.get('--window-glass-opacity')).toBe('0.4');
        expect(values.get('--window-glass-blur')).toBe('18px');
        return Number(values.get('--window-glass-reflection'));
      };
      expect(apply('direct', 73)).toBe(0);
      expect(apply('refract', 0)).toBe(0);
      expect(apply('refract', 140)).toBeCloseTo(140 / 85);
      applyAppearanceTheme(glassPreset('light'));
      expect(values.get('--window-glass-reflection')).toBe('1');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('applies the frame separately from panel glass and resets every property on a preset change', () => {
    const values = new Map<string, string>();
    const root = {
      dataset: {}, setAttribute: vi.fn(),
      style: {
        setProperty: (key: string, value: string) => values.set(key, value),
        removeProperty: (key: string) => values.delete(key),
      },
    };
    vi.stubGlobal('document', { documentElement: root });
    try {
      const frameValues = () => ['rgb', 'opacity', 'blur', 'width', 'radius'].map((key) => values.get(`--window-glass-${key}`));
      const custom = normalizeAppearanceTheme({ ui: {
        glassOpacity: 0.7, glassBlur: 18,
        windowFrame: { color: '#1267AF', opacity: 0, blur: 0, width: 16, radius: 0 },
      } });
      applyAppearanceTheme(custom);
      expect(frameValues()).toEqual(['18 103 175', '0', '0px', '16px', '0px']);
      expect(values.get('--appearance-glass-opacity')).toBe('0.7');
      expect(values.get('--appearance-glass-blur')).toBe('18px');
      applyAppearanceTheme(normalizeAppearanceTheme({ mode: 'light' }));
      expect(frameValues()).toEqual(['255 255 255', '0.26', '12px', '5px', '16px']);
      applyAppearanceTheme(normalizeAppearanceTheme({ mode: 'dark' }));
      expect(frameValues()).toEqual(['255 255 255', '0.2', '12px', '5px', '16px']);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('fills old input backgrounds with auto while preserving editable colors and transparent values', () => {
    for (const inputBackground of [undefined, null, 0, {}, '', 'url(https://example.com/image.png)']) {
      expect(normalizeAppearanceTheme({ ui: { inputBackground } }).ui.inputBackground).toBe('auto');
    }
    for (const inputBackground of ['auto', '#', '#1', '123456', '#123456', 'transparent', 'rgba(0, 0, 0, 0)']) {
      const theme = normalizeAppearanceTheme({ ui: { inputBackground } });
      expect(theme.ui.inputBackground).toBe(inputBackground);
      expect(normalizeAppearanceTheme(JSON.parse(JSON.stringify(theme))).ui.inputBackground).toBe(inputBackground);
    }
  });

  it.each(['dark', 'light'] as const)('applies custom and transparent input backgrounds and restores automatic defaults in %s mode', (mode) => {
    const values = new Map<string, string>();
    const root = {
      dataset: {},
      setAttribute: vi.fn(),
      style: {
        setProperty: (name: string, value: string) => values.set(name, value),
        removeProperty: (name: string) => values.delete(name),
      },
    } as unknown as HTMLElement;
    vi.stubGlobal('document', { documentElement: root });
    try {
      const base = createBuiltinAppearanceThemes().find((theme) => theme.mode === mode)!;
      for (const inputBackground of ['#123456', 'transparent', 'rgba(0, 0, 0, 0)', 'auto']) {
        applyAppearanceTheme({ ...base, ui: { ...base.ui, inputBackground } });
        const expected = inputBackground === 'auto' ? mode === 'light' ? '#FFFFFF' : 'rgba(0, 0, 0, 0.25)'
          : inputBackground === 'rgba(0, 0, 0, 0)' ? 'transparent' : inputBackground;
        expect(values.get('--theme-input-bg')).toBe(expected);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('updates the edge animation switch independently of the static highlight and system palette', () => {
    const root = { dataset: {}, setAttribute: vi.fn(), style: { setProperty: vi.fn(), removeProperty: vi.fn() } } as unknown as HTMLElement;
    vi.stubGlobal('document', { documentElement: root });
    vi.stubGlobal('window', { matchMedia: () => ({ matches: true }) });
    try {
      const theme = normalizeAppearanceTheme({ id: 'standard-dark', mode: 'system',
        edge: { flowColor: '#2678ab', selectedColor: '#3654a6', animationEnabled: false } });
      applyAppearanceTheme(theme);
      expect(root.dataset.edgeAnimation).toBe('off');
      expect(root.style.setProperty).toHaveBeenCalledWith('--appearance-edge-selected', '#3654a6');
      expect(root.style.setProperty).toHaveBeenCalledWith('--appearance-edge-flow', '#2678ab');
      applyAppearanceTheme({ ...theme, edge: { ...theme.edge, animationEnabled: true } });
      expect(root.dataset.edgeAnimation).toBe('on');
      applyAppearanceTheme({ ...theme, motion: { ...theme.motion, enabled: false },
        edge: { ...theme.edge, animationEnabled: true } });
      expect(root.dataset.edgeAnimation).toBe('off');
      applyAppearanceTheme({ ...theme, edge: { ...theme.edge, flowColor: 'transparent', animationEnabled: true } });
      expect(root.dataset.edgeAnimation).toBe('off');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps custom input backgrounds when the system palette changes', () => {
    let light = false;
    vi.stubGlobal('window', { matchMedia: () => ({ matches: light }) });
    try {
      const theme = normalizeAppearanceTheme({ id: 'standard-dark', mode: 'system', ui: { inputBackground: '#123456' } });
      expect(resolveAppearanceTheme(theme).ui.inputBackground).toBe('#123456');
      light = true;
      expect(resolveAppearanceTheme(theme).ui.inputBackground).toBe('#123456');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(['standard-dark', 'standard-light'])('keeps only customized component colors while %s follows the system palette', (id) => {
    let light = false;
    vi.stubGlobal('window', { matchMedia: () => ({ matches: light }) });
    try {
      const fields = ['card', 'hover', 'border'] as const;
      for (const customField of fields) {
        const theme = normalizeAppearanceTheme({ id, mode: 'system', ui: { [customField]: '#123456' } });
        for (const systemLight of [false, true]) {
          light = systemLight;
          const resolved = resolveAppearanceTheme(theme);
          const systemUi = createBuiltinAppearanceThemes().find((item) => item.id === `standard-${light ? 'light' : 'dark'}`)!.ui;
          for (const field of fields) {
            expect(resolved.ui[field]).toBe(field === customField ? '#123456' : systemUi[field]);
          }
          expect(resolved.ui.inputBackground).toBe('auto');
        }
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(['standard-dark', 'standard-light'])('keeps edits to %s while untouched colors follow the system', (id) => {
    let light = false;
    const { root, values } = mountThemeRoot();
    vi.stubGlobal('window', { matchMedia: () => ({ matches: light }) });
    try {
      const theme = normalizeAppearanceTheme({
        id, mode: 'system',
        ui: { accent: '#3d2479', surface: '#4917ab' },
        canvas: { kind: 'frosted-glass', gridVisible: false, gridColor: '#524365' },
        node: { radius: 21, borderWidth: 2.5, selectedBorder: '#532951' },
        edge: { color: '#236581', previewColor: '#467531' },
        handle: { size: 53, hoverColor: '#237768' },
        motion: { enabled: false },
      });
      const before = structuredClone(theme);
      for (const systemLight of [false, true]) {
        light = systemLight;
        const palette = createBuiltinAppearanceThemes().find((item) => item.mode === (light ? 'light' : 'dark'))!;
        const resolved = resolveAppearanceTheme(theme);
        expect(resolved.ui).toMatchObject({ accent: '#3d2479', surface: '#4917ab', text: palette.ui.text });
        expect(resolved.canvas).toMatchObject({ gridVisible: false, color: palette.canvas.color });
        expect(resolved.node).toMatchObject({ background: palette.node.background, selectedBorder: '#532951' });
        expect(resolved.edge.selectedColor).toBe(palette.edge.selectedColor);
        expect(resolved.handle.color).toBe(palette.handle.color);
        applyAppearanceTheme(theme);
        expect(root.dataset).toMatchObject({ theme: palette.mode, appearanceCanvas: 'frosted-glass', appearanceMotion: 'reduced', edgeAnimation: 'off' });
        expect(values.get('--brand')).toBe('#3d2479');
        expect(values.get('--canvas-grid-color')).toBe('#524365');
        expect(values.get('--appearance-node-radius')).toBe('21px');
        expect(values.get('--appearance-node-border-width')).toBe('2.5px');
        expect(values.get('--appearance-edge-color')).toBe('#236581');
        expect(values.get('--appearance-edge-preview')).toBe('#467531');
        expect(values.get('--appearance-handle-size')).toBe('53px');
        expect(values.get('--appearance-handle-hover')).toBe('#237768');
      }
      expect(theme).toEqual(before);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps a custom solid canvas, handle image and the full canvas image snapshot in system mode', () => {
    vi.stubGlobal('window', { matchMedia: () => ({ matches: true }) });
    try {
      const theme = normalizeAppearanceTheme({
        id: 'standard-dark', mode: 'system',
        canvas: { color: '#526594' },
        handle: { ...BACKGROUND_IMAGE, opacity: 0.4 },
      });
      const resolved = resolveAppearanceTheme(theme);
      expect(resolved.canvas).toMatchObject({ kind: 'color', color: '#526594' });
      expect(resolved.handle).toMatchObject({ ...BACKGROUND_IMAGE, opacity: 0.4 });
      const image = normalizeAppearanceTheme({ ...theme, canvas: BACKGROUND_IMAGE });
      expect(resolveAppearanceTheme(image).canvas).toEqual(image.canvas);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('restores neutral canvas image adjustments for older snapshots', () => {
    const theme = normalizeAppearanceTheme({ canvas: { kind: 'image', imageDataUrl: BACKGROUND_IMAGE.imageDataUrl, imageOpacity: 0.4 } });
    expect(theme.canvas).toMatchObject({
      imageOpacity: 0.4,
      imageBlur: 0,
      imageBrightness: 1,
      imageContrast: 1,
      imageSaturation: 1,
      imageOverlayColor: '#000000',
      imageOverlayOpacity: 0,
    });
  });

  it('bounds canvas image adjustments and rejects malformed imported values', () => {
    const theme = normalizeAppearanceTheme({ canvas: {
      imageOpacity: 3, imageBlur: 99, imageBrightness: -1, imageContrast: 4,
      imageSaturation: 0, imageOverlayColor: 'url(https://example.com/image.png)', imageOverlayOpacity: -2,
    } });
    expect(theme.canvas).toMatchObject({
      imageOpacity: 1, imageBlur: 40, imageBrightness: 0, imageContrast: 2,
      imageSaturation: 0, imageOverlayColor: '#000000', imageOverlayOpacity: 0,
    });
    const malformed = normalizeAppearanceTheme({ canvas: {
      imageOpacity: NaN, imageBlur: Infinity, imageBrightness: '0.8', imageContrast: null,
      imageSaturation: {}, imageOverlayColor: null, imageOverlayOpacity: NaN,
    } });
    expect(malformed.canvas).toEqual(createBuiltinAppearanceThemes()[0].canvas);
  });

  it('preserves canvas image adjustments through snapshot serialization', () => {
    const theme = normalizeAppearanceTheme({ canvas: {
      kind: 'image', imageDataUrl: BACKGROUND_IMAGE.imageDataUrl, imageFit: 'contain', imagePosition: 'right bottom',
      imageOpacity: 0.65, imageBlur: 16, imageBrightness: 0.8, imageContrast: 1.2,
      imageSaturation: 0.7, imageOverlayColor: '#123456', imageOverlayOpacity: 0.35,
    } });
    expect(normalizeAppearanceTheme(JSON.parse(JSON.stringify(theme))).canvas).toEqual(theme.canvas);
  });

  it.each(APPEARANCE_CANVAS_PANEL_IDS)('links the four panel backgrounds and isolates %s until relinked', (id) => {
    const base = normalizeAppearanceTheme({ ui: { surfaceImage: BACKGROUND_IMAGE } });
    expect(base.ui.canvasPanels.overrides).toEqual({});
    const linked = updateAppearancePanelBackground(base, 'projectBar', { background: '#123456', opacity: 0.35, blur: 12 });
    expect(linked.ui.surface).toBe(base.ui.surface);
    for (const panel of APPEARANCE_CANVAS_PANEL_IDS) expect(resolveAppearancePanelBackground(linked, panel).background).toBe('#123456');

    const detached = setAppearancePanelLinked(linked, id, false);
    expect(resolveAppearancePanelBackground(detached, id)).toEqual(resolveAppearancePanelBackground(linked, id));
    expect(detached.ui.canvasPanels.overrides[id]?.backgroundImage).not.toBe(linked.ui.canvasPanels.shared?.backgroundImage);
    expect(linked.ui.canvasPanels.overrides[id]).toBeUndefined();
    const independent = updateAppearancePanelBackground(detached, id, { background: '#654321', backgroundImage: undefined, opacity: 0, blur: 0 });
    const other = APPEARANCE_CANVAS_PANEL_IDS.find((panel) => panel !== id)!;
    const changed = updateAppearancePanelBackground(independent, other, { background: '#aabbcc', opacity: 1, blur: 48 });
    const restored = normalizeAppearanceTheme(JSON.parse(JSON.stringify(changed)));
    expect(resolveAppearancePanelBackground(restored, id)).toEqual({ background: '#654321', backgroundImage: undefined, opacity: 0, blur: 0 });
    for (const panel of APPEARANCE_CANVAS_PANEL_IDS.filter((panel) => panel !== id)) {
      expect(resolveAppearancePanelBackground(restored, panel).background).toBe('#aabbcc');
      expect(resolveAppearancePanelBackground(restored, panel).opacity).toBe(1);
      expect(resolveAppearancePanelBackground(restored, panel).blur).toBe(48);
    }
    const relinked = setAppearancePanelLinked(restored, id, true);
    expect(relinked.ui.canvasPanels.overrides[id]).toBeUndefined();
    expect(resolveAppearancePanelBackground(relinked, id).background).toBe('#aabbcc');
    expect(resolveAppearancePanelBackground(relinked, id).opacity).toBe(1);
    expect(resolveAppearancePanelBackground(relinked, id).blur).toBe(48);
  });

  it('keeps linked panels on the system palette until customized and preserves detached backgrounds', () => {
    let light = false;
    vi.stubGlobal('window', { matchMedia: () => ({ matches: light }) });
    try {
      const base = normalizeAppearanceTheme({ id: 'standard-dark', mode: 'system' });
      const detached = setAppearancePanelLinked(base, 'sidebar', false);
      light = true;
      const resolved = resolveAppearanceTheme(detached);
      expect(resolveAppearancePanelBackground(resolved, 'sidebar').background).toBe('#14141c');
      expect(resolveAppearancePanelBackground(resolved, 'projectBar').background).toBe('#FFFFFF');
      const edited = resolveAppearanceTheme(updateAppearancePanelBackground(detached, 'projectBar', { background: '#abcdef' }));
      expect(resolveAppearancePanelBackground(edited, 'drawingToolbar').background).toBe('#abcdef');
      expect(resolveAppearancePanelBackground(edited, 'sidebar').background).toBe('#14141c');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('bounds imported panel overrides to known regions, safe colors, and theme images', () => {
    const theme = normalizeAppearanceTheme({ ui: { canvasPanels: {
      shared: { background: '#112233' },
      overrides: {
        sidebar: { background: 'url(https://example.com/image.png)', opacity: -2, blur: 999, backgroundImage: { ...BACKGROUND_IMAGE, imageDataUrl: 'https://example.com/image.png' } },
        projectBar: [], unknownPanel: { background: '#445566' },
      },
    } } });
    expect(Object.keys(theme.ui.canvasPanels.overrides)).toEqual(['sidebar']);
    expect(theme.ui.canvasPanels.overrides.sidebar?.background).toBe('#14141c');
    expect(theme.ui.canvasPanels.overrides.sidebar?.backgroundImage?.imageDataUrl).toBeUndefined();
    expect(theme.ui.canvasPanels.overrides.sidebar?.opacity).toBe(0);
    expect(theme.ui.canvasPanels.overrides.sidebar?.blur).toBe(48);
  });

  it.each(['dark', 'light'] as const)('preserves floating glass with linked and detached backgrounds in %s mode', (mode) => {
    const values = new Map<string, string>();
    values.set('--glass-bevel-border', 'linear-gradient(#ffffff, #000000)');
    vi.stubGlobal('document', { documentElement: {
      dataset: {}, setAttribute: vi.fn(),
      style: { setProperty: (name: string, value: string) => values.set(name, value), removeProperty: (name: string) => values.delete(name) },
    } });
    try {
      const base = createBuiltinAppearanceThemes().find((theme) => theme.mode === mode)!;
      const opacity = mode === 'light' ? 70 : 60;
      const linked = updateAppearancePanelBackground(base, 'projectBar', { background: '#123456' });
      const detached = setAppearancePanelLinked(linked, 'sidebar', false);
      const edited = updateAppearancePanelBackground(detached, 'sidebar', { background: '#654321', backgroundImage: BACKGROUND_IMAGE, opacity: 0, blur: 0 });
      applyAppearanceTheme(edited);
      for (const id of APPEARANCE_CANVAS_PANEL_IDS.filter((id) => id !== 'sidebar')) {
        expect(values.get(`--appearance-panel-${id}-bg`)).toBe('#123456');
        expect(values.get(`--appearance-panel-${id}-opacity`)).toBe(String(opacity / 100));
        expect(values.get(`--appearance-panel-${id}-blur`)).toBe('24px');
      }
      expect(values.get('--appearance-panel-sidebar-bg')).toBe('#654321');
      expect(values.get('--appearance-panel-sidebar-opacity')).toBe('0');
      expect(values.get('--appearance-panel-sidebar-blur')).toBe('0px');
      expect(values.get('--appearance-panel-sidebar-image')).toContain('data:image/png');
      expect(values.has('--glass-bevel-border')).toBe(false);
      expect(values.get('--floating-surface-bg')).toBe(`color-mix(in srgb, ${base.ui.surface} ${opacity}%, transparent)`);
      applyAppearanceTheme({ ...edited, ui: { ...edited.ui, glassOpacity: 0, glassBlur: 0 } });
      expect(values.get('--appearance-glass-opacity')).toBe('0');
      expect(values.get('--appearance-glass-blur')).toBe('0px');
      applyAppearanceTheme(base);
      expect(values.get('--appearance-panel-sidebar-bg')).toBe(base.ui.surface);
      expect(values.get('--appearance-panel-sidebar-opacity')).toBe(String(opacity / 100));
      expect(values.get('--appearance-panel-sidebar-blur')).toBe('24px');
      expect(values.get('--appearance-panel-sidebar-image')).toBe('none');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('rejects non-finite material values and bounds global glass controls', () => {
    const theme = normalizeAppearanceTheme({ ui: {
      glassOpacity: 2, glassBlur: -5,
      canvasPanels: { shared: { background: '#112233', opacity: NaN, blur: Infinity } },
    } });
    expect(theme.ui.glassOpacity).toBe(1);
    expect(theme.ui.glassBlur).toBe(0);
    expect(theme.ui.canvasPanels.shared?.opacity).toBeUndefined();
    expect(theme.ui.canvasPanels.shared?.blur).toBeUndefined();
  });

  it.each(['https://example.com/image.png', 'file:///private/image.png', 'data:text/html;base64,PHN2Zy8+', 'data:image/png;base64,abc") ; color:red'])('rejects background source %s without changing its color fallback', (imageDataUrl) => {
    const theme = normalizeAppearanceTheme({
      ui: { surfaceImage: { ...BACKGROUND_IMAGE, imageDataUrl }, button: { normal: { background: '#123456', backgroundImage: { ...BACKGROUND_IMAGE, imageDataUrl } } } },
      node: { background: '#345678', backgroundImage: { ...BACKGROUND_IMAGE, imageDataUrl } },
    });
    expect(theme.ui.surfaceImage?.imageDataUrl).toBeUndefined();
    expect(theme.ui.button.normal.backgroundImage?.imageDataUrl).toBeUndefined();
    expect(theme.node.backgroundImage?.imageDataUrl).toBeUndefined();
    expect(theme.ui.button.normal.background).toBe('#123456');
    expect(theme.node.background).toBe('#345678');
  });

  it('keeps background images when the system palette changes', () => {
    vi.stubGlobal('window', { matchMedia: () => ({ matches: true }) });
    try {
      const theme = normalizeAppearanceTheme({
        id: 'standard-dark', mode: 'system',
        ui: { glassOpacity: 0, glassBlur: 0, surfaceImage: BACKGROUND_IMAGE, button: { normal: { backgroundImage: BACKGROUND_IMAGE } } },
        node: { backgroundImage: BACKGROUND_IMAGE },
        canvas: { kind: 'image', imageDataUrl: BACKGROUND_IMAGE.imageDataUrl, imageFit: 'fill' },
      });
      const resolved = resolveAppearanceTheme(theme);
      expect(resolved.mode).toBe('light');
      expect(resolved.ui.surface).toBe('#FFFFFF');
      expect(resolved.ui.surfaceImage).toEqual(BACKGROUND_IMAGE);
      expect(resolved.ui.glassOpacity).toBe(0);
      expect(resolved.ui.glassBlur).toBe(0);
      expect(resolved.node.backgroundImage).toEqual(BACKGROUND_IMAGE);
      expect(resolved.ui.button.normal.backgroundImage).toEqual(BACKGROUND_IMAGE);
      expect(resolved.canvas).toMatchObject({ kind: 'image', imageDataUrl: BACKGROUND_IMAGE.imageDataUrl, imageFit: 'fill' });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    { format: 'PNG', image: BACKGROUND_IMAGE },
    { format: 'SVG', image: SVG_BACKGROUND_IMAGE },
  ])('inherits hover images, allows color overrides, and clears images on preset reset ($format)', ({ image }) => {
    const values = new Map<string, string>();
    vi.stubGlobal('document', { documentElement: {
      dataset: {}, setAttribute: vi.fn(),
      style: { setProperty: (name: string, value: string) => values.set(name, value), removeProperty: (name: string) => values.delete(name) },
    } });
    try {
      const base = createBuiltinAppearanceThemes()[0];
      const theme = normalizeAppearanceTheme({
        ...base,
        ui: { ...base.ui, surfaceImage: image, button: {
          ...base.ui.button,
          normal: { ...base.ui.button.normal, backgroundImage: image },
          primary: { ...base.ui.button.primary, backgroundImage: image },
        } },
        node: { ...base.node, backgroundImage: image },
      });
      applyAppearanceTheme(theme);
      for (const token of ['--button-bg', '--button-hover-bg', '--button-secondary-bg', '--button-primary-bg', '--button-primary-hover-bg', '--appearance-node-background', '--appearance-surface-image']) {
        expect(values.get(token)).toContain(image.imageDataUrl);
        expect(values.get(token)).toContain('/ 100% 100% no-repeat');
      }
      theme.ui.button.normal.hoverBackgroundImage = { kind: 'color', imageFit: 'cover' };
      applyAppearanceTheme(theme);
      expect(values.get('--button-hover-bg')).toBe('var(--white-alpha-08)');
      expect(values.get('--button-bg')).toContain(image.imageDataUrl);
      applyAppearanceTheme(base);
      expect(values.get('--appearance-surface-image')).toBe('none');
      expect([...values.values()].some((value) => value.includes('data:image'))).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('retains embedded SVG backgrounds in a serialized preset', () => {
    const theme = normalizeAppearanceTheme({
      ui: { surfaceImage: SVG_BACKGROUND_IMAGE, button: { primary: { backgroundImage: SVG_BACKGROUND_IMAGE } } },
      node: { backgroundImage: SVG_BACKGROUND_IMAGE },
    });
    const restored = normalizeAppearanceTheme(JSON.parse(JSON.stringify(theme)));
    expect(restored.ui.surfaceImage).toEqual(SVG_BACKGROUND_IMAGE);
    expect(restored.ui.button.primary.backgroundImage).toEqual(SVG_BACKGROUND_IMAGE);
    expect(restored.node.backgroundImage).toEqual(SVG_BACKGROUND_IMAGE);
  });

  it('uses short runtime URLs for large images, reuses them, and releases them after reset', () => {
    const values = new Map<string, string>();
    const createObjectURL = vi.fn((_blob: Blob) => 'blob:appearance-large-image');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL });
    vi.stubGlobal('document', { documentElement: {
      dataset: {}, setAttribute: vi.fn(),
      style: { setProperty: (name: string, value: string) => values.set(name, value), removeProperty: (name: string) => values.delete(name) },
    } });
    try {
      // 超过 Chromium 2MiB 变量限制的编码；关注显示 URL 与持久化数据的边界。
      const image = { ...BACKGROUND_IMAGE, imageDataUrl: `data:image/png;base64,${'AAAA'.repeat(550 * 1024)}` };
      const base = createBuiltinAppearanceThemes()[1];
      const theme = normalizeAppearanceTheme({
        ...base,
        ui: { ...base.ui, surfaceImage: image, button: { ...base.ui.button, normal: { ...base.ui.button.normal, backgroundImage: image } } },
        node: { ...base.node, backgroundImage: image },
      });
      applyAppearanceTheme(theme);
      for (const token of ['--button-bg', '--button-hover-bg', '--button-secondary-bg', '--appearance-node-background', '--appearance-surface-image']) {
        expect(values.get(token)).toContain('blob:appearance-large-image');
        expect(values.get(token)!.length).toBeLessThan(1024);
      }
      expect(createObjectURL).toHaveBeenCalledOnce();
      expect(createObjectURL.mock.calls[0][0]).toMatchObject({ type: 'image/png', size: 550 * 1024 * 3 });
      expect(theme.node.backgroundImage?.imageDataUrl).toBe(image.imageDataUrl);
      expect(theme.ui.surfaceImage?.imageDataUrl).toBe(image.imageDataUrl);
      theme.node.backgroundImage!.imageFit = 'contain';
      applyAppearanceTheme(theme);
      expect(values.get('--appearance-node-background')).toContain('/ contain no-repeat');
      expect(createObjectURL).toHaveBeenCalledOnce();
      expect(revokeObjectURL).not.toHaveBeenCalled();
      applyAppearanceTheme(base);
      expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:appearance-large-image');
      expect([...values.values()].some((value) => value.includes('blob:'))).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('ships complete snapshots for every built-in preset', () => {
    const themes = createBuiltinAppearanceThemes();
    expect(themes.map((theme) => theme.id)).toEqual([
      'standard-dark', 'standard-light', 'solar-system', 'frosted-warm-light',
    ]);
    for (const theme of themes) {
      expect(theme.ui).toBeDefined();
      expect(theme.canvas).toBeDefined();
      expect(theme.node).toBeDefined();
      expect(theme.edge).toBeDefined();
      expect(theme.handle).toBeDefined();
      expect(theme.motion).toBeDefined();
    }
    expect(themes.find((theme) => theme.id === 'solar-system')?.node.background).toBe('#14141c');
    const dark = themes.find((theme) => theme.id === 'standard-dark');
    expect(dark?.ui).toEqual(expect.objectContaining({
      surface: '#14141c',
      accent: '#6366f1',
      card: '#1a1a26',
    }));
    expect(dark?.canvas).toEqual(expect.objectContaining({
      kind: 'color',
      color: '#0a0a0f',
      gridColor: '#585868',
    }));
    expect(dark?.node).toEqual(expect.objectContaining({
      background: '#14141c',
      border: '#2a2a3a',
      borderWidth: 0,
      radius: 12,
      selectedBorder: '#6366f1',
    }));
    expect(dark?.edge).toEqual(expect.objectContaining({
      color: '#33334a',
      flowColor: '#818cf8',
    }));
    expect(dark?.handle).toEqual(expect.objectContaining({
      kind: 'color',
      color: '#6366f1',
      hoverColor: '#818cf8',
    }));
    const light = themes.find((theme) => theme.id === 'standard-light');
    expect(light?.canvas).toEqual(expect.objectContaining({ kind: 'color', color: '#F4F6FB', gridColor: '#B1B1B7' }));
    expect(light?.ui).toEqual(expect.objectContaining({ text: '#33364D', textSecondary: '#6E7488', border: '#E4E8F2' }));
    expect(light?.edge.color).toBe('#B1B1B7');
  });

  it.each(['minimal', 'nebula'] as const)('保留旧版 %s 画布，未被新版默认配色或性能模式覆盖', (canvasBackground) => {
    for (const performanceMode of [false, true]) {
      const config: AppConfig = { providers: {}, theme: 'system', canvasBackground, performanceMode };
      const theme = migrateLegacyAppearance(config);
      expect(theme.mode).toBe('system');
      expect(theme.canvas.kind).toBe(canvasBackground);
      expect(normalizeAppearanceTheme(theme).canvas.kind).toBe(canvasBackground);
    }
  });

  it('maps legacy canvas settings into one complete appearance snapshot', () => {
    const config = {
      providers: {},
      theme: 'light',
      canvasBackground: 'custom',
      customBackgroundUrl: 'data:image/png;base64,fixture',
      customBackgroundOpacity: 0.4,
    } as AppConfig;
    const theme = migrateLegacyAppearance(config);
    expect(theme.mode).toBe('light');
    expect(theme.canvas.kind).toBe('image');
    expect(theme.canvas.imageDataUrl).toContain('data:image/png');
    expect(theme.canvas.imageOpacity).toBe(0.4);
    expect(theme.node).toBeDefined();
    expect(theme.edge).toBeDefined();
    expect(theme.handle).toBeDefined();
  });

  it('fills missing sections in older persisted snapshots', () => {
    const theme = normalizeAppearanceTheme({ id: 'old-custom', name: '旧主题', mode: 'dark', ui: { accent: '#ff00aa' } });
    expect(theme.id).toBe('old-custom');
    expect(theme.ui.accent).toBe('#ff00aa');
    expect(theme.motion.enabled).toBe(true);
    expect(theme.canvas.gridVisible).toBe(true);
    expect(theme.edge.color).toBeDefined();
    expect(theme.handle.size).toBe(40);
    expect(theme.handle.kind).toBe('color');
  });

  it('infers image handle mode for older themes that only stored the image data', () => {
    const theme = normalizeAppearanceTheme({
      id: 'old-image-handle',
      handle: { imageDataUrl: 'data:image/png;base64,fixture' },
    });
    expect(theme.handle.kind).toBe('image');
  });

  it('fills old button snapshots, retains partial overrides, and bounds imported dimensions', () => {
    const old = normalizeAppearanceTheme({ id: 'old-button-theme', ui: { accent: '#c24172' } });
    expect(old.ui.button).toEqual({
      radius: 7, borderWidth: 1,
      normal: { background: 'auto', hoverBackground: 'auto', text: 'auto', border: 'auto' },
      primary: { background: 'auto', hoverBackground: 'auto', text: 'auto', border: 'auto' },
    });
    const partial = normalizeAppearanceTheme({ ui: { button: { radius: -3, borderWidth: 99, primary: { background: '#c24172', text: null } } } });
    expect(partial.ui.button.radius).toBe(0);
    expect(partial.ui.button.borderWidth).toBe(3);
    expect(partial.ui.button.primary.background).toBe('#c24172');
    expect(partial.ui.button.primary.text).toBe('auto');
    expect(partial.ui.button.normal.background).toBe('auto');
    const malformed = normalizeAppearanceTheme({ ui: { button: { radius: NaN, borderWidth: Infinity, normal: [] } } });
    expect(malformed.ui.button).toEqual(old.ui.button);
  });

  it('keeps explicit button settings while the system mode resolves the built-in palette', () => {
    vi.stubGlobal('window', { matchMedia: () => ({ matches: true }) });
    try {
      const theme = normalizeAppearanceTheme({ id: 'standard-dark', mode: 'system', ui: { button: { radius: 0, primary: { background: '#c24172' } } } });
      const resolved = resolveAppearanceTheme(theme);
      expect(resolved.mode).toBe('light');
      expect(resolved.ui.surface).toBe('#FFFFFF');
      expect(resolved.ui.button.radius).toBe(0);
      expect(resolved.ui.button.primary.background).toBe('#c24172');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('preserves valid custom colors while normalizing the surrounding snapshot', () => {
    const theme = normalizeAppearanceTheme({
      id: 'custom-colors',
      mode: 'dark',
      ui: {
        accent: '#ffffff',
        accentStrong: '#ffffff',
        surface: '#141414',
        card: '#171717',
        hover: '#262626',
        border: '#363636',
      },
      canvas: { kind: 'color', color: '#141414', gridColor: '#474747' },
      node: { background: '#262626', border: '#363636', selectedBorder: '#a8a8a8' },
      edge: { color: '#86909C', flowColor: '#6bb6fb', previewColor: '#86909C' },
    });

    expect(theme.ui).toEqual(expect.objectContaining({
      accent: '#ffffff',
      accentStrong: '#ffffff',
      surface: '#141414',
      card: '#171717',
      hover: '#262626',
      border: '#363636',
    }));
    expect(theme.canvas).toEqual(expect.objectContaining({ color: '#141414', gridColor: '#474747' }));
    expect(theme.node).toEqual(expect.objectContaining({ background: '#262626', border: '#363636', selectedBorder: '#a8a8a8' }));
    expect(theme.edge).toEqual(expect.objectContaining({ color: '#86909C', flowColor: '#6bb6fb', previewColor: '#86909C' }));
  });

  it('derives every brand alpha token from the active accent color', () => {
    const values = new Map<string, string>();
    const root = {
      dataset: {},
      setAttribute: vi.fn(),
      style: {
        setProperty: (name: string, value: string) => values.set(name, value),
        removeProperty: (name: string) => values.delete(name),
      },
    } as unknown as HTMLElement;
    vi.stubGlobal('document', { documentElement: root });

    try {
      const base = createBuiltinAppearanceThemes()[0];
      applyAppearanceTheme({ ...base, ui: { ...base.ui, accent: '#c24172' } });

      for (const opacity of [4, 5, 8, 10, 12, 15, 20, 25, 30, 40, 50, 80]) {
        const token = `--brand-alpha-${String(opacity).padStart(2, '0')}`;
        expect(values.get(token)).toBe(`color-mix(in srgb, #c24172 ${opacity}%, transparent)`);
      }
      expect(values.get('--tw-indigo-500')).toBe('194 65 114');
      expect(values.get('--white-alpha-10')).toBe('color-mix(in srgb, #ffffff 10%, transparent)');
      expect(values.get('--black-alpha-50')).toBe('rgba(0, 0, 0, 0.5)');
      expect(values.get('--theme-bg')).toBe('#0a0a0f');
      expect(values.get('--theme-surface')).toBe('#14141c');
      expect(values.get('--glass-panel-bg')).toBe('#14141c');
      expect(values.get('--theme-card')).toBe('#1a1a26');
      expect(values.get('--theme-hover')).toBe('#252535');
      expect(values.get('--theme-border')).toBe('#2a2a3a');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(['dark', 'light'] as const)('derives status backgrounds from custom colors in %s mode', (mode) => {
    const values = new Map<string, string>();
    const root = {
      dataset: {},
      setAttribute: vi.fn(),
      style: {
        setProperty: (name: string, value: string) => values.set(name, value),
        removeProperty: (name: string) => values.delete(name),
      },
    } as unknown as HTMLElement;
    vi.stubGlobal('document', { documentElement: root });

    try {
      const base = createBuiltinAppearanceThemes().find((theme) => theme.mode === mode)!;
      const colors = { success: '#168a63', info: '#2874b8', warning: '#b86418', danger: '#cc3256' };
      applyAppearanceTheme({ ...base, ui: { ...base.ui, ...colors } });

      for (const [status, color] of Object.entries(colors)) {
        const opacity = mode === 'dark' ? 15 : status === 'warning' ? 22 : status === 'danger' ? 18 : 20;
        expect(values.get(`--${status}`)).toBe(color);
        expect(values.get(`--${status}-bg`)).toBe(`color-mix(in srgb, ${color} ${opacity}%, transparent)`);
      }
      expect(values.get('--danger-pale')).toBe(mode === 'dark' ? '#dd788f' : '#a72947');

      applyAppearanceTheme(base);
      expect(values.get('--danger-bg')).toBe(`color-mix(in srgb, ${base.ui.danger} ${mode === 'dark' ? 15 : 18}%, transparent)`);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(['dark', 'light'] as const)('applies custom buttons and restores automatic tokens in %s mode', (mode) => {
    const values = new Map<string, string>();
    const root = {
      dataset: {},
      setAttribute: vi.fn(),
      style: {
        setProperty: (name: string, value: string) => values.set(name, value),
        removeProperty: (name: string) => values.delete(name),
      },
    } as unknown as HTMLElement;
    vi.stubGlobal('document', { documentElement: root });
    try {
      const base = createBuiltinAppearanceThemes().find((theme) => theme.mode === mode)!;
      const custom = normalizeAppearanceTheme({
        ...base,
        ui: { ...base.ui, button: {
          radius: 0, borderWidth: 0,
          normal: { background: '#123456', hoverBackground: '#234567', text: '#ddeeff', border: 'none' },
          primary: { background: '#ffffff', hoverBackground: '#eeeeee', text: 'auto', border: '#765432' },
        } },
      });
      applyAppearanceTheme(custom);
      expect(values.get('--button-bg')).toBe('#123456');
      expect(values.get('--button-secondary-bg')).toBe('#123456');
      expect(values.get('--button-hover-bg')).toBe('#234567');
      expect(values.get('--button-text')).toBe('#ddeeff');
      expect(values.get('--button-border')).toBe('transparent');
      expect(values.get('--button-primary-bg')).toBe('#ffffff');
      expect(values.get('--button-primary-hover-bg')).toBe('#eeeeee');
      expect(values.get('--button-primary-text')).toBe('#111827');
      expect(values.get('--button-primary-border')).toBe('#765432');
      for (const token of ['--button-radius', '--button-radius-sm', '--button-radius-lg', '--button-border-width']) {
        expect(values.get(token)).toBe('0px');
      }
      applyAppearanceTheme(base);
      expect(values.get('--button-bg')).toBe('var(--white-alpha-04)');
      expect(values.get('--button-secondary-bg')).toBe('var(--theme-surface)');
      expect(values.get('--button-primary-bg')).toBe('var(--brand)');
      expect(values.get('--button-primary-hover-bg')).toBe('var(--brand-hover)');
      expect(values.get('--button-radius')).toBe('7px');
      expect(values.get('--button-radius-sm')).toBe('6px');
      expect(values.get('--button-radius-lg')).toBe('12px');
      expect(values.get('--button-border-width')).toBe('1px');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps the solar preset neutral and restores its translucent panels', () => {
    const values = new Map<string, string>();
    const root = {
      dataset: {},
      setAttribute: vi.fn(),
      style: {
        setProperty: (name: string, value: string) => values.set(name, value),
        removeProperty: (name: string) => values.delete(name),
      },
    } as unknown as HTMLElement;
    vi.stubGlobal('document', { documentElement: root });

    try {
      const solar = createBuiltinAppearanceThemes().find((theme) => theme.id === 'solar-system')!;
      applyAppearanceTheme(solar);
      expect(values.get('--theme-surface')).toBe('#14141c');
      expect(values.get('--theme-card')).toBe('#1a1a26');
      expect(values.get('--theme-hover')).toBe('#252535');
      expect(values.get('--theme-border')).toBe('#2a2a3a');
      expect(values.get('--glass-panel-bg')).toBe('color-mix(in srgb, #14141c 77%, transparent)');
      expect(values.get('--brand')).toBe('#6366f1');
      expect(values.get('--node-image')).toBeUndefined();
      applyAppearanceTheme({ ...solar, ui: { ...solar.ui, surface: '#ffffff', card: '#f4f4f4' } });
      expect(values.get('--glass-panel-bg')).toBe('#ffffff');
      expect(values.get('--glass-bg-node')).toBe('#f4f4f4');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('correctly maps "transparent" / "none" / "无" border and background colors to transparent in CSS variables', () => {
    const values = new Map<string, string>();
    const root = {
      dataset: {},
      setAttribute: vi.fn(),
      style: {
        setProperty: (name: string, value: string) => values.set(name, value),
        removeProperty: (name: string) => values.delete(name),
      },
    } as unknown as HTMLElement;
    vi.stubGlobal('document', { documentElement: root });

    try {
      const base = createBuiltinAppearanceThemes()[0];
      applyAppearanceTheme({
        ...base,
        node: {
          ...base.node,
          background: 'transparent',
          border: 'none',
          selectedBorder: '无',
        },
        canvas: {
          ...base.canvas,
          gridColor: 'transparent',
        },
      });

      expect(values.get('--appearance-node-background')).toBe('transparent');
      expect(values.get('--appearance-node-border')).toBe('transparent');
      expect(values.get('--appearance-node-selected-border')).toBe('transparent');
      expect(values.get('--canvas-grid-color')).toBe('transparent');
      expect(values.get('--appearance-node-radius')).toBe(`${base.node.radius}px`);
      expect(values.get('--appearance-node-radius-inner')).toBe(`${Math.max(0, base.node.radius - 4)}px`);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
