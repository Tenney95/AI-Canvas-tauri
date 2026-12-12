import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBuiltinAppearanceTheme } from '../../src/services/appearance/appearanceDefaults';
import { applyAppearanceTheme } from '../../src/services/appearance/appearanceRuntime';
import type { AppearanceTheme } from '../../src/types';

function readColors(theme: AppearanceTheme) {
  const styles = new Map<string, string>();
  vi.stubGlobal('document', {
    documentElement: {
      dataset: {},
      setAttribute: vi.fn(),
      style: {
        setProperty: (name: string, value: string) => styles.set(name, value),
        removeProperty: (name: string) => styles.delete(name),
      },
    },
  });
  applyAppearanceTheme(theme);
  return (token: string) => {
    const value = styles.get(token);
    expect(value, token).toBeDefined();
    return value!;
  };
}

function luminance(hex: string) {
  const channels = [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255);
  const [r, g, b] = channels.map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function expectReadable(foreground: string, background: string) {
  const a = luminance(foreground);
  const b = luminance(background);
  expect((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05), `${foreground} on ${background}`).toBeGreaterThanOrEqual(4.5);
}

function composite(base: string, tint: string, opacity: number) {
  return '#' + [1, 3, 5].map((offset) => {
    const channel = (value: string) => Number.parseInt(value.slice(offset, offset + 2), 16);
    return Math.round(channel(base) * (1 - opacity) + channel(tint) * opacity).toString(16).padStart(2, '0');
  }).join('');
}

describe('UI Kit appearance readability', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it.each(['standard-dark', 'standard-light', 'solar-system', 'frosted-warm-light'])(
    'keeps default captions and secondary text legible on %s surfaces', (id) => {
      const theme = getBuiltinAppearanceTheme(id);
      const { background, surface, card, hover } = theme.ui;
      const color = readColors(theme);
      for (const base of [background, surface, card, hover]) {
        expectReadable(color('--theme-text-secondary'), base);
        expectReadable(color('--theme-text-muted'), base);
      }
      expect(color('--theme-text-muted')).not.toBe(color('--theme-text-secondary'));
      theme.ui.textMuted = '#909090';
      theme.ui.textSecondary = '#888889';
      const custom = readColors(theme);
      expect(custom('--theme-text-muted')).toBe(theme.ui.textMuted);
      expect(custom('--theme-text-secondary')).toBe(theme.ui.textSecondary);
    },
  );

  it.each(['standard-dark', 'standard-light'])('keeps primary actions readable without changing text on hover in %s', (id) => {
    const theme = getBuiltinAppearanceTheme(id);
    const color = readColors(theme);
    const ink = color('--button-primary-text');
    expectReadable(ink, color('--ui-primary-bg'));
    expectReadable(color('--brand-contrast'), color('--ui-brand-fill'));
    expect(color('--button-primary-hover-text')).toBe(ink);
    expectReadable(ink, color('--ui-primary-hover-bg'));
    expect(color('--ui-primary-hover-bg')).not.toBe(color('--ui-primary-bg'));
    expect(color('--brand')).toBe(theme.ui.accent);
  });

  it.each([
    ['standard-dark', 'standard-dark'],
    ['standard-dark', 'standard-light'],
    ['standard-light', 'standard-light'],
    ['standard-light', 'standard-dark'],
  ])('keeps selected models and status text legible on %s with %s accents', (baseId, paletteId) => {
    const theme = getBuiltinAppearanceTheme(baseId);
    const { accent, accentStrong, accentSoft, success, info, warning, danger } = getBuiltinAppearanceTheme(paletteId).ui;
    const palette = { success, info, warning, danger };
    const color = readColors({ ...theme, ui: { ...theme.ui, ...palette, accent, accentStrong, accentSoft } });
    expectReadable(color('--ui-selected-foreground'), composite(theme.ui.surface, accent, 0.10));
    for (const [tone, tint] of Object.entries(palette)) {
      const alpha = theme.mode === 'dark' ? 0.15 : tone === 'danger' ? 0.18 : tone === 'warning' ? 0.22 : 0.20;
      for (const surface of [theme.ui.surface, theme.ui.card, theme.ui.background]) {
        expectReadable(color(`--ui-${tone}-foreground`), composite(surface, tint, alpha));
      }
      expect(color(`--${tone}`)).toBe(tint);
    }
  });

  it('leaves explicit colors untouched and switches automatic text only when the two custom fills require it', () => {
    const theme = getBuiltinAppearanceTheme('standard-dark');
    const primary = theme.ui.button.primary;
    primary.background = '#ffffff';
    primary.hoverBackground = '#010203';
    const auto = readColors(theme);
    expectReadable(auto('--button-primary-text'), primary.background);
    expectReadable(auto('--button-primary-hover-text'), primary.hoverBackground);
    primary.text = '#665544';
    const custom = readColors(theme);
    expect(custom('--ui-primary-bg')).toBe(primary.background);
    expect(custom('--ui-primary-hover-bg')).toBe(primary.hoverBackground);
    expect(custom('--button-primary-text')).toBe(primary.text);
    expect(custom('--button-primary-hover-text')).toBe(primary.text);
  });

  it('keeps custom images and their hover fallback on the original theme layers', () => {
    const theme = getBuiltinAppearanceTheme('standard-light');
    theme.ui.button.primary.backgroundImage = {
      kind: 'image', imageFit: 'cover', imageDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
    };
    const color = readColors(theme);
    expect(color('--button-primary-bg')).toContain('data:image/png');
    expect(color('--button-primary-hover-bg')).toContain('data:image/png');
    expect(color('--ui-primary-bg')).toBe('var(--button-primary-bg)');
    expect(color('--ui-primary-hover-bg')).toBe('var(--button-primary-hover-bg)');
  });
});
