/**
 * appearanceRuntime — 解析外观配置并将主题变量应用到窗口。
 */
import type { AppearanceBackgroundImage, AppearanceCanvasPanelId, AppearanceMode, AppearancePanelBackground, AppearanceTheme, AppearanceWindowFrame } from '../../types';
import { APPEARANCE_CANVAS_PANEL_IDS, DEFAULT_FRAME_REFRACTION, getBuiltinAppearanceTheme, normalizeAppearanceBackgroundImage, normalizeAppearanceTheme, normalizeWindowFrame } from './appearanceDefaults';
import { applyLiquidGlassMode } from './liquidGlassMode';
import { resolveThemeImageSource } from '../fs/themeAssets';

// 每次启动默认开启，手动关闭在本次会话内有效。只有主窗满足折射条件时才启动采样。
type FrameSamplingStatus = 'off' | 'on' | 'unavailable';
let samplingStatus: FrameSamplingStatus = 'on';
const samplingListeners = new Set<() => void>();

export const windowFrameSampling = {
  getSnapshot: (): FrameSamplingStatus => samplingStatus,
  subscribe(listener: () => void) {
    samplingListeners.add(listener);
    return () => { samplingListeners.delete(listener); };
  },
  set(status: FrameSamplingStatus) {
    if (samplingStatus === status) return;
    samplingStatus = status;
    samplingListeners.forEach(listener => listener());
  },
};

export function resolveAppearanceMode(mode: AppearanceMode | undefined): 'dark' | 'light' {
  if (mode === 'dark' || mode === 'light') return mode;
  if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: light)').matches) return 'light';
  return 'dark';
}
/** Resolve the complete built-in snapshot used by the system mode. */
export function resolveAppearanceTheme(theme: AppearanceTheme): AppearanceTheme {
  const normalized = normalizeAppearanceTheme(theme);
  if (normalized.mode === 'system' && (normalized.id === 'standard-dark' || normalized.id === 'standard-light')) {
    const systemTheme = getBuiltinAppearanceTheme(`standard-${resolveAppearanceMode('system')}`);
    const { ui: originalUi, edge: originalEdge } = getBuiltinAppearanceTheme(normalized.id);
    const edge = { ...systemTheme.edge, animationEnabled: normalized.edge.animationEnabled };
    for (const key of ['selectedColor', 'flowColor'] as const) {
      if (normalized.edge[key] !== originalEdge[key]) edge[key] = normalized.edge[key];
    }
    const customUi: Partial<Pick<AppearanceTheme['ui'], 'card' | 'hover' | 'border'>> = {};
    for (const key of ['card', 'hover', 'border'] as const) {
      if (normalized.ui[key] !== originalUi[key]) customUi[key] = normalized.ui[key];
    }
    return {
      ...systemTheme,
      edge,
      ui: { ...systemTheme.ui, ...customUi, button: normalized.ui.button, surfaceImage: normalized.ui.surfaceImage, canvasPanels: normalized.ui.canvasPanels,
        inputBackground: normalized.ui.inputBackground,
        windowFrame: normalized.ui.windowFrame,
        liquidGlassEnabled: normalized.ui.liquidGlassEnabled,
        glassOpacity: normalized.ui.glassOpacity, glassBlur: normalized.ui.glassBlur },
      node: { ...systemTheme.node, backgroundImage: normalized.node.backgroundImage },
      canvas: normalized.canvas.kind === 'image' ? normalized.canvas : systemTheme.canvas,
    };
  }
  return normalized;
}

/** 跟随界面时只在显示时解析材质，避免将当前界面开关固化到外框预设。 */
export function resolveWindowFrameMaterial(theme: AppearanceTheme): NonNullable<AppearanceWindowFrame['material']> {
  const material = theme.ui.windowFrame?.material;
  if (material === 'frosted' || material === 'liquid') return material;
  return theme.ui.liquidGlassEnabled ? 'liquid' : 'frosted';
}

export function resolveWindowFrame(theme: AppearanceTheme): AppearanceWindowFrame {
  return {
    color: '#FFFFFF',
    opacity: resolveAppearanceMode(theme.mode) === 'light' ? 0.26 : 0.2,
    blur: 12,
    width: 5,
    radius: 16,
    ...normalizeWindowFrame(theme.ui.windowFrame),
  };
}

export function resolveAppearancePanelBackground(theme: AppearanceTheme, id: AppearanceCanvasPanelId): AppearancePanelBackground & { opacity: number; blur: number } {
  const panel = theme.ui.canvasPanels.overrides[id] ?? theme.ui.canvasPanels.shared
    ?? { background: theme.ui.surface, backgroundImage: theme.ui.surfaceImage };
  return {
    ...panel,
    opacity: panel.opacity ?? (resolveAppearanceMode(theme.mode) === 'light' ? 0.7 : 0.6),
    blur: panel.blur ?? Math.min(48, theme.ui.glassBlur * 1.5),
  };
}

export function setAppearancePanelLinked(theme: AppearanceTheme, id: AppearanceCanvasPanelId, linked: boolean): AppearanceTheme {
  const overrides = { ...theme.ui.canvasPanels.overrides };
  if (linked) delete overrides[id];
  else if (!overrides[id]) overrides[id] = structuredClone(resolveAppearancePanelBackground(resolveAppearanceTheme(theme), id));
  return { ...theme, ui: { ...theme.ui, canvasPanels: { ...theme.ui.canvasPanels, overrides } } };
}

export function updateAppearancePanelBackground(theme: AppearanceTheme, id: AppearanceCanvasPanelId, patch: Partial<AppearancePanelBackground>): AppearanceTheme {
  const panels = theme.ui.canvasPanels;
  const next = { ...resolveAppearancePanelBackground(resolveAppearanceTheme(theme), id), ...patch };
  const canvasPanels = panels.overrides[id]
    ? { ...panels, overrides: { ...panels.overrides, [id]: next } }
    : { ...panels, shared: next };
  return { ...theme, ui: { ...theme.ui, canvasPanels } };
}

export function isTransparentColor(val: string | undefined | null): boolean {
  if (!val) return false;
  const lower = val.trim().toLowerCase();
  return (
    lower === 'transparent' ||
    lower === 'none' ||
    lower === '无' ||
    lower === 'rgba(0, 0, 0, 0)' ||
    lower === 'rgba(0,0,0,0)'
  );
}

function setVar(root: HTMLElement, name: string, value: string | number): void {
  // 只比较当前窗口的内联令牌，避免强制计算样式，也能恢复外部清除的自定义值。
  const next = String(value);
  if (root.style.getPropertyValue?.(name) !== next) root.style.setProperty(name, next);
}

const pendingThemeFrames = new WeakMap<HTMLElement, ResizeObserver>();
const THEME_COLORS = /^(?:color|.+-color|fill|stroke|box-shadow|text-shadow)$/;

function settleThemeColors(root: HTMLElement, changed: boolean, enabled: boolean): void {
  const pending = pendingThemeFrames.get(root);
  if (!enabled) {
    pending?.disconnect();
    pendingThemeFrames.delete(root);
    return;
  }
  if (!changed || pending || typeof ResizeObserver !== 'function'
    || typeof CSSTransition !== 'function' || typeof document.getAnimations !== 'function') return;

  // 沿用 Liquid Glass 文档页的首帧处理：布局后、绘制前再取动画，避免同步布局和第二次全页样式重算。
  const startedAt = document.timeline?.currentTime;
  const observer = new ResizeObserver(() => {
    if (pendingThemeFrames.get(root) !== observer) return;
    observer.disconnect();
    pendingThemeFrames.delete(root);
    // 读写分开。finish() 之后再读取下一条过渡的时间会逐项触发样式重算。
    const transitions: CSSTransition[] = [];
    for (const animation of document.getAnimations()) {
      if (!(animation instanceof CSSTransition) || !THEME_COLORS.test(animation.transitionProperty)) continue;
      // 切换前已在播放的过渡、暂停的动画和位移动画保持原状。
      if (typeof startedAt === 'number' && typeof animation.startTime === 'number' && animation.startTime < startedAt) continue;
      if (animation.playState === 'paused' || animation.playbackRate === 0) continue;
      transitions.push(animation);
    }
    for (const transition of transitions) transition.finish();
  });
  pendingThemeFrames.set(root, observer);
  observer.observe(root);
}

function resolveButtonColor(color: string, fallback: string): string {
  return color === 'auto' ? fallback : isTransparentColor(color) ? 'transparent' : color;
}

const runtimeImageUrls = new WeakMap<HTMLElement, Map<string, string>>();
// Chromium 的 CSS 变量上限为 2MiB；提前将大图转为短 URL，留出变量组合的余量。
const INLINE_IMAGE_LIMIT = 1024 * 1024;

function createRuntimeImageResolver(root: HTMLElement) {
  let urls = runtimeImageUrls.get(root);
  if (!urls) {
    urls = new Map<string, string>();
    runtimeImageUrls.set(root, urls);
  }
  const cache = urls;
  const used = new Set<string>();
  return {
    resolve(dataUrl: string): string | undefined {
      if (dataUrl.length <= INLINE_IMAGE_LIMIT) return resolveThemeImageSource(dataUrl);
      const cached = cache.get(dataUrl);
      if (cached) {
        used.add(dataUrl);
        return cached;
      }
      const match = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/]+={0,2})$/i.exec(dataUrl);
      if (!match || typeof URL.createObjectURL !== 'function') return undefined;
      try {
        const binary = atob(match[2]);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
        const url = URL.createObjectURL(new Blob([bytes], { type: match[1] }));
        cache.set(dataUrl, url);
        used.add(dataUrl);
        return url;
      } catch {
        return undefined;
      }
    },
    releaseUnused() {
      for (const [dataUrl, url] of cache) {
        if (used.has(dataUrl)) continue;
        URL.revokeObjectURL(url);
        cache.delete(dataUrl);
      }
    },
  };
}

function appearanceImageLayer(
  image: AppearanceBackgroundImage | undefined,
  resolveImageUrl: (dataUrl: string) => string | undefined = resolveThemeImageSource,
): string {
  const safe = normalizeAppearanceBackgroundImage(image);
  if (safe?.kind !== 'image' || !safe.imageDataUrl) return 'none';
  const imageUrl = resolveImageUrl(safe.imageDataUrl);
  if (!imageUrl) return 'none';
  const size = safe.imageFit === 'fill' ? '100% 100%' : safe.imageFit;
  return `url("${imageUrl}") center / ${size} no-repeat`;
}

/** 图片只替换底色的视觉来源，不改变文字、边框、子控件或交互透明度。 */
export function resolveAppearanceBackground(
  color: string,
  image?: AppearanceBackgroundImage,
  resolveImageUrl?: (dataUrl: string) => string | undefined,
): string {
  const layer = appearanceImageLayer(image, resolveImageUrl);
  return layer === 'none' ? color : `${layer}, linear-gradient(${color}, ${color})`;
}

function brandAlphaVars(accent: string): Record<string, string> {
  return Object.fromEntries([4, 5, 8, 10, 12, 15, 20, 25, 30, 40, 50, 80].map((opacity) => [
    `--brand-alpha-${String(opacity).padStart(2, '0')}`,
    `color-mix(in srgb, ${accent} ${opacity}%, transparent)`,
  ]));
}

/**
 * Alpha tokens are used by shared settings and panel styles. Keep their base
 * color aligned with the active appearance instead of leaving them tied to
 * the original dark/light defaults in base.css.
 */
function themeAlphaVars(text: string, mode: 'dark' | 'light'): Record<string, string> {
  const overlayBase = mode === 'dark' ? '#ffffff' : text;
  const whiteAlphas = [3, 4, 5, 6, 8, 10, 12, 15].map((opacity) => [
    `--white-alpha-${String(opacity).padStart(2, '0')}`,
    `color-mix(in srgb, ${overlayBase} ${opacity}%, transparent)`,
  ] as const);
  const blackAlphas = [30, 40, 50, 60].map((opacity) => [
    `--black-alpha-${opacity}`,
    `rgba(0, 0, 0, ${opacity / 100})`,
  ] as const);
  return Object.fromEntries([...whiteAlphas, ...blackAlphas]);
}

function hexToRgb(value: string): [number, number, number] | null {
  const match = value.trim().match(/^#([0-9a-f]{6})$/i);
  if (!match) return null;
  return [
    Number.parseInt(match[1].slice(0, 2), 16),
    Number.parseInt(match[1].slice(2, 4), 16),
    Number.parseInt(match[1].slice(4, 6), 16),
  ];
}

function relativeLuminance(value: string): number | null {
  const rgb = hexToRgb(value);
  if (!rgb) return null;
  const channels = rgb.map((channel) => {
    const normalized = channel / 255;
    return normalized <= 0.04045
      ? normalized / 12.92
      : ((normalized + 0.055) / 1.055) ** 2.4;
  });
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
}

export function contrastColor(value: string): string {
  return (relativeLuminance(value) ?? 0) > 0.58 ? '#111827' : '#ffffff';
}

function contrastRatio(a: number, b: number): number {
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/** 自定义纯色保持原样。两种背景允许时沿用同一个自动前景。 */
function readableButtonText(fill: string, preferred: string): string {
  const bg = relativeLuminance(fill);
  if (bg === null || contrastRatio(bg, relativeLuminance(preferred) ?? 1) >= 4.5) return preferred;
  if (contrastRatio(bg, 1) >= 4.5) return '#ffffff';
  return contrastRatio(bg, relativeLuminance('#111827')!) >= 4.5 ? '#111827' : '#000000';
}

function mixHex(value: string, target: string, targetWeight: number): string {
  const sourceRgb = hexToRgb(value);
  const targetRgb = hexToRgb(target);
  if (!sourceRgb || !targetRgb) return value;
  const weight = Math.max(0, Math.min(1, targetWeight));
  return `#${sourceRgb.map((channel, index) => Math.round(channel + (targetRgb[index] - channel) * weight).toString(16).padStart(2, '0')).join('')}`;
}

/** 只调整自动颜色，不改主题存储值、用户指定的颜色或图片。 */
function readableColor(color: string, against: string, minimum: number): string {
  const ink = relativeLuminance(against);
  const base = relativeLuminance(color);
  if (ink === null || base === null || contrastRatio(ink, base) >= minimum) return color;
  const target = ink > 0.18 ? '#000000' : '#ffffff';
  let low = 0;
  let high = 1;
  // 在 sRGB 中混入尽量少的黑或白，8 次二分足以分辨 8 位通道。
  for (let step = 0; step < 8; step++) {
    const weight = (low + high) / 2;
    if (contrastRatio(ink, relativeLuminance(mixHex(color, target, weight))!) >= minimum) high = weight;
    else low = weight;
  }
  return mixHex(color, target, high);
}

function primaryButtonVars(ui: AppearanceTheme['ui']): Record<string, string> {
  const { primary } = ui.button;
  const normal = resolveButtonColor(primary.background, ui.accent);
  const hover = resolveButtonColor(primary.hoverBackground, ui.accentStrong);
  const autoText = primary.text === 'auto';
  const image = primary.backgroundImage?.kind === 'image';
  const hoverImage = (primary.hoverBackgroundImage ?? primary.backgroundImage)?.kind === 'image';
  const autoNormal = primary.background === 'auto' && !image;
  const autoHover = primary.hoverBackground === 'auto' && !hoverImage;
  const preferred = contrastColor(normal);
  const text = resolveButtonColor(primary.text, autoNormal ? preferred : readableButtonText(normal, preferred));
  return {
    '--button-primary-text': text,
    '--button-primary-hover-text': autoText && !autoHover ? readableButtonText(hover, text) : text,
    '--ui-primary-bg': image ? 'var(--button-primary-bg)'
      : autoText && autoNormal ? readableColor(normal, text, 4.55) : normal,
    '--ui-primary-hover-bg': hoverImage ? 'var(--button-primary-hover-bg)'
      : autoText && autoHover ? readableColor(hover, text, 5.25) : hover,
  };
}

function applyAccentScale(root: HTMLElement, accent: string, mode: 'dark' | 'light'): void {
  const shades: Record<string, string> = mode === 'light'
    ? {
      '50': mixHex(accent, '#ffffff', 0.95),
      '100': mixHex(accent, '#ffffff', 0.82),
      '200': mixHex(accent, '#ffffff', 0.62),
      '300': mixHex(accent, '#000000', 0.18),
      '400': mixHex(accent, '#000000', 0.30),
      '500': accent,
      '600': mixHex(accent, '#000000', 0.42),
    }
    : {
      '50': mixHex(accent, '#ffffff', 0.92),
      '100': mixHex(accent, '#ffffff', 0.78),
      '200': mixHex(accent, '#ffffff', 0.55),
      '300': mixHex(accent, '#ffffff', 0.34),
      '400': mixHex(accent, '#ffffff', 0.18),
      '500': accent,
      '600': mixHex(accent, '#000000', 0.18),
    };
  for (const [shade, color] of Object.entries(shades)) {
    const rgb = hexToRgb(color);
    if (rgb) setVar(root, `--tw-indigo-${shade}`, rgb.join(' '));
  }
}

export function applyAppearanceTheme(theme: AppearanceTheme | null | undefined): void {
  if (typeof document === 'undefined' || !theme) return;
  theme = normalizeAppearanceTheme(theme);
  const root = document.documentElement;
  if (!root) return;
  const previousMode = root.dataset.theme;
  const mode = resolveAppearanceMode(theme.mode);
  const resolvedTheme = resolveAppearanceTheme(theme);
  const { ui, node, edge, handle } = resolvedTheme;
  const { button } = ui;
  const frame = resolveWindowFrame(resolvedTheme);
  // URL 仅属于当前窗口的显示运行时；原始数据仍随主题持久化及跨窗口同步。
  const imageUrls = createRuntimeImageResolver(root);
  const background = (color: string, image?: AppearanceBackgroundImage) => resolveAppearanceBackground(color, image, imageUrls.resolve);
  // 背景、面板、卡片和边框保持预设原值；主题色只用于选中态和强调控件。
  const themeBackground = isTransparentColor(ui.background) ? 'transparent' : ui.background;
  const themeSurface = isTransparentColor(ui.surface) ? 'transparent' : ui.surface;
  const themeCard = isTransparentColor(ui.card) ? 'transparent' : ui.card;
  const themeHover = isTransparentColor(ui.hover) ? 'transparent' : ui.hover;
  const themeBorder = isTransparentColor(ui.border) ? 'transparent' : ui.border;
  // 未改动的太阳系预设保留旧版玻璃层次；用户改动任一界面底色后，组件直接呈现配置值。
  const solarGlass = resolvedTheme.id === 'solar-system'
    && themeSurface.toLowerCase() === '#14141c'
    && themeCard.toLowerCase() === '#1a1a26'
    && themeHover.toLowerCase() === '#252535'
    && themeBorder.toLowerCase() === '#2a2a3a';
  const glassSurface = solarGlass
    ? `color-mix(in srgb, ${themeSurface} ${Math.round(ui.glassOpacity * 100)}%, transparent)`
    : themeSurface;
  // 悬浮工具栏沿用 base.css 的玻璃厚度，自定义颜色只替换色调。
  const floatingOpacity = mode === 'light' ? 70 : 60;

  if (previousMode !== mode) root.setAttribute('data-theme', mode);
  if (root.dataset.appearanceId !== theme.id) root.setAttribute('data-appearance-id', theme.id);
  if (root.dataset.appearanceCanvas !== resolvedTheme.canvas.kind) root.dataset.appearanceCanvas = resolvedTheme.canvas.kind;
  const frameMaterial = resolveWindowFrameMaterial(resolvedTheme);
  if (root.dataset.windowFrameMaterial !== frameMaterial) root.dataset.windowFrameMaterial = frameMaterial;
  applyLiquidGlassMode(root, ui.liquidGlassEnabled);
  const motion = resolvedTheme.motion.enabled ? 'enabled' : 'reduced';
  if (root.dataset.appearanceMotion !== motion) root.dataset.appearanceMotion = motion;
  // 系统模式可能替换整套配色，仍遵从当前预设的减少动效偏好。
  const edgeAnimation = theme.motion.enabled && edge.animationEnabled !== false && !isTransparentColor(edge.flowColor)
    ? 'on' : 'off';
  if (root.dataset.edgeAnimation !== edgeAnimation) root.dataset.edgeAnimation = edgeAnimation;

  // 内置悬停底色是常用表面中与辅助文字对比度最低的一档。
  const stock = getBuiltinAppearanceTheme(`standard-${mode}`).ui;
  const stockSurfaces = ui.background === stock.background && ui.surface === stock.surface
    && ui.card === stock.card && ui.hover === stock.hover;
  const vars: Record<string, string | number> = {
    '--theme-bg': themeBackground,
    '--theme-surface': themeSurface,
    '--theme-card': themeCard,
    '--theme-hover': themeHover,
    '--theme-border': themeBorder,
    '--theme-text': ui.text,
    '--theme-text-secondary': stockSurfaces && ui.textSecondary === stock.textSecondary
      ? readableColor(ui.textSecondary, ui.hover, 5.25) : ui.textSecondary,
    '--theme-text-muted': stockSurfaces && ui.textMuted === stock.textMuted
      ? readableColor(ui.textMuted, ui.hover, 4.55) : ui.textMuted,
    '--theme-input-bg': ui.inputBackground === 'auto'
      ? mode === 'light' ? '#FFFFFF' : 'rgba(0, 0, 0, 0.25)'
      : isTransparentColor(ui.inputBackground) ? 'transparent' : ui.inputBackground,
    '--theme-border-subtle': themeBorder === 'transparent' ? 'transparent' : `color-mix(in srgb, ${themeBorder} 58%, transparent)`,
    '--separator-color': themeBorder === 'transparent' ? 'transparent' : `color-mix(in srgb, ${themeBorder} 72%, transparent)`,
    '--border-subtle': themeBorder === 'transparent' ? 'transparent' : `color-mix(in srgb, ${themeBorder} 58%, transparent)`,
    '--border-secondary': themeBorder === 'transparent' ? 'transparent' : mixHex(themeBorder, ui.text, mode === 'light' ? 0.2 : 0.14),
    '--brand': ui.accent,
    '--brand-light': ui.accentStrong,
    '--brand-hover': ui.accentStrong,
    '--brand-pale': ui.accentSoft,
    '--brand-contrast': contrastColor(ui.accent),
    '--ui-brand-fill': readableColor(ui.accent, contrastColor(ui.accent), 4.55),
    '--button-radius': `${button.radius}px`,
    '--button-radius-sm': `${Math.round(button.radius * 6 / 7)}px`,
    '--button-radius-lg': `${Math.round(button.radius * 12 / 7)}px`,
    '--button-border-width': `${button.borderWidth}px`,
    '--button-bg': background(resolveButtonColor(button.normal.background, 'var(--white-alpha-04)'), button.normal.backgroundImage),
    '--button-hover-bg': background(resolveButtonColor(button.normal.hoverBackground, 'var(--white-alpha-08)'), button.normal.hoverBackgroundImage ?? button.normal.backgroundImage),
    '--button-text': resolveButtonColor(button.normal.text, 'var(--theme-text)'),
    '--button-border': resolveButtonColor(button.normal.border, 'var(--white-alpha-08)'),
    '--button-hover-border': resolveButtonColor(button.normal.border, 'var(--white-alpha-12)'),
    '--button-secondary-bg': background(resolveButtonColor(button.normal.background, 'var(--theme-surface)'), button.normal.backgroundImage),
    '--button-secondary-hover-bg': background(resolveButtonColor(button.normal.hoverBackground, 'var(--theme-hover)'), button.normal.hoverBackgroundImage ?? button.normal.backgroundImage),
    '--button-secondary-border': resolveButtonColor(button.normal.border, 'var(--theme-border)'),
    '--button-secondary-hover-border': resolveButtonColor(button.normal.border, 'var(--border-secondary)'),
    '--button-primary-bg': background(resolveButtonColor(button.primary.background, 'var(--brand)'), button.primary.backgroundImage),
    '--button-primary-hover-bg': background(resolveButtonColor(button.primary.hoverBackground, 'var(--brand-hover)'), button.primary.hoverBackgroundImage ?? button.primary.backgroundImage),
    ...primaryButtonVars(ui),
    '--button-primary-border': resolveButtonColor(button.primary.border, 'color-mix(in srgb, var(--brand) 80%, var(--theme-text))'),
    '--button-primary-hover-border': resolveButtonColor(button.primary.border, 'var(--brand-hover)'),
    ...brandAlphaVars(ui.accent),
    ...themeAlphaVars(ui.text, mode),
    '--border-focus': `color-mix(in srgb, ${ui.focus} 55%, transparent)`,
    // 细字优先跟随当前明暗底色。保留原语义色给图标、描边及半透明底色。
    '--ui-selected-foreground': ui.text,
    '--ui-success-foreground': mixHex(ui.success, ui.text, 0.6),
    '--ui-info-foreground': mixHex(ui.info, ui.text, 0.6),
    '--ui-warning-foreground': mixHex(ui.warning, ui.text, 0.6),
    '--ui-danger-foreground': mixHex(ui.danger, ui.text, 0.6),
    '--success': ui.success,
    '--success-light': ui.success,
    '--success-text': ui.success,
    '--success-bg': `color-mix(in srgb, ${ui.success} ${mode === 'light' ? 20 : 15}%, transparent)`,
    '--warning': ui.warning,
    '--warning-light': ui.warning,
    '--warning-bg': `color-mix(in srgb, ${ui.warning} ${mode === 'light' ? 22 : 15}%, transparent)`,
    '--danger': ui.danger,
    '--danger-light': ui.danger,
    '--danger-pale': mixHex(ui.danger, mode === 'light' ? '#000000' : '#ffffff', mode === 'light' ? 0.18 : 0.34),
    '--danger-bg': `color-mix(in srgb, ${ui.danger} ${mode === 'light' ? 18 : 15}%, transparent)`,
    '--info': ui.info,
    '--info-light': ui.info,
    '--info-bg': `color-mix(in srgb, ${ui.info} ${mode === 'light' ? 20 : 15}%, transparent)`,
    '--canvas-edge': isTransparentColor(edge.color) ? 'transparent' : edge.color,
    '--appearance-edge-color': isTransparentColor(edge.color) ? 'transparent' : edge.color,
    '--appearance-edge-selected': isTransparentColor(edge.selectedColor) ? 'transparent' : edge.selectedColor,
    '--appearance-edge-flow': isTransparentColor(edge.flowColor) ? 'transparent' : edge.flowColor,
    '--appearance-edge-preview': isTransparentColor(edge.previewColor) ? 'transparent' : edge.previewColor,
    '--appearance-edge-width': edge.width,
    '--appearance-edge-selected-width': edge.selectedWidth,
    '--appearance-node-background': background(isTransparentColor(node.background)
      ? 'transparent'
      : `color-mix(in srgb, ${node.background} ${Math.round(node.backgroundOpacity * 100)}%, transparent)`, node.backgroundImage),
    '--appearance-node-border': isTransparentColor(node.border) ? 'transparent' : node.border,
    '--appearance-node-header': isTransparentColor(node.headerBackground) ? 'transparent' : node.headerBackground,
    '--appearance-node-text': node.text,
    '--appearance-node-selected-border': isTransparentColor(node.selectedBorder) ? 'transparent' : node.selectedBorder,
    '--appearance-node-selected-glow': isTransparentColor(node.selectedGlow) ? 'transparent' : node.selectedGlow,
    '--appearance-node-radius': `${node.radius}px`,
    '--appearance-node-radius-inner': `${Math.max(0, node.radius - 4)}px`,
    '--appearance-node-border-width': `${node.borderWidth}px`,
    '--appearance-handle-color': isTransparentColor(handle.color) ? 'transparent' : handle.color,
    '--appearance-handle-hover': isTransparentColor(handle.hoverColor) ? 'transparent' : handle.hoverColor,
    '--appearance-handle-size': `${handle.size}px`,
    '--appearance-handle-opacity': handle.opacity,
    '--appearance-radius': `${ui.radius}px`,
    '--appearance-glass-opacity': ui.glassOpacity,
    '--appearance-glass-blur': `${ui.glassBlur}px`,
    '--window-glass-rgb': hexToRgb(frame.color)?.join(' ') ?? '255 255 255',
    '--window-glass-opacity': frame.opacity,
    '--window-glass-blur': `${frame.blur}px`,
    '--window-glass-width': `${frame.width}px`,
    '--window-glass-radius': `${frame.radius}px`,
    '--window-glass-reflection': frame.refractionMode === 'direct'
      ? 0 : (frame.refractionStrength ?? DEFAULT_FRAME_REFRACTION) / DEFAULT_FRAME_REFRACTION,
    '--glass-bg': glassSurface,
    '--glass-panel-bg': glassSurface,
    '--appearance-surface-image': appearanceImageLayer(ui.surfaceImage, imageUrls.resolve),
    '--glass-bg-light': solarGlass ? `color-mix(in srgb, ${themeSurface} 45%, transparent)` : themeSurface,
    '--glass-bg-node': solarGlass
      ? `color-mix(in srgb, ${themeCard} ${Math.round(ui.glassOpacity * 100)}%, transparent)`
      : themeCard,
    '--glass-bevel-bg': glassSurface,
    '--glass-ring': themeBorder,
    '--glass-ring-strong': `color-mix(in srgb, ${themeBorder} 70%, transparent)`,
    '--glass-blur-sm': `${Math.max(2, Math.round(ui.glassBlur * 0.4))}px`,
    '--glass-blur-md': `${ui.glassBlur}px`,
    '--glass-blur-lg': `${Math.round(ui.glassBlur * 1.5)}px`,
    '--scrollbar-thumb': ui.scrollbar,
    '--scrollbar-thumb-hover': ui.scrollbarHover,
    '--canvas-grid-color': isTransparentColor(resolvedTheme.canvas.gridColor) ? 'transparent' : resolvedTheme.canvas.gridColor,
    '--canvas-grid-size': `${resolvedTheme.canvas.gridSize}px`,
    '--floating-surface-bg': `color-mix(in srgb, ${themeSurface} ${floatingOpacity}%, transparent)`,
  };
  for (const id of APPEARANCE_CANVAS_PANEL_IDS) {
    const panel = resolveAppearancePanelBackground(resolvedTheme, id);
    const color = isTransparentColor(panel.background) ? 'transparent' : panel.background;
    vars[`--appearance-panel-${id}-bg`] = color;
    vars[`--appearance-panel-${id}-opacity`] = panel.opacity;
    vars[`--appearance-panel-${id}-blur`] = `${panel.blur}px`;
    vars[`--appearance-panel-${id}-image`] = appearanceImageLayer(panel.backgroundImage, imageUrls.resolve);
  }
  for (const [name, value] of Object.entries(vars)) setVar(root, name, value);
  // 恢复 base.css 的明暗高光渐变；不透明的 border-box 底层会盖住整块玻璃。
  root.style.removeProperty('--glass-bevel-border');
  applyAccentScale(root, ui.accent, mode);
  const handleImageUrl = handle.kind === 'image' && handle.imageDataUrl ? imageUrls.resolve(handle.imageDataUrl) : undefined;
  const useHandleImage = Boolean(handleImageUrl);
  setVar(root, '--appearance-handle-image', useHandleImage ? `url("${handleImageUrl}")` : 'none');
  setVar(root, '--appearance-handle-image-opacity', useHandleImage ? handle.opacity : 0);
  setVar(root, '--appearance-handle-image-fit', handle.imageFit === 'fill' ? '100% 100%' : handle.imageFit);

  // 保留图像、视频、音频等语义色；只有文本节点沿用主题强调色。
  setVar(root, '--node-text', ui.accent);
  setVar(root, '--node-text-light', ui.accentStrong);
  setVar(root, '--node-text-bg', `color-mix(in srgb, ${ui.accent} 15%, transparent)`);
  for (const prefix of ['image', 'video', 'audio', 'panorama', 'markdown']) {
    root.style.removeProperty(`--node-${prefix}`);
    root.style.removeProperty(`--node-${prefix}-light`);
    root.style.removeProperty(`--node-${prefix}-bg`);
  }
  // 所有变量更新后再撤销旧 URL，切换纯色或预设时释放不再使用的图片。
  imageUrls.releaseUnused();
  const modeChanged = (previousMode === 'dark' || previousMode === 'light') && previousMode !== mode;
  settleThemeColors(root, modeChanged, ui.liquidGlassEnabled);
}

export function installSystemAppearanceListener(onChange: () => void): () => void {
  const media = typeof window !== 'undefined' ? window.matchMedia?.('(prefers-color-scheme: light)') : undefined;
  if (!media) return () => {};
  if (media.addEventListener) {
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }
  media.addListener?.(onChange);
  return () => media.removeListener?.(onChange);
}
