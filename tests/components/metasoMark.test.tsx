import { Writable } from 'node:stream';
import type { ReactElement } from 'react';
import { renderToPipeableStream, renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ProviderBadge from '../../src/components/shared/ProviderBadge';
import { MetasoMark } from '../../src/components/shared/MetasoMark';
import type { MetalFxProps } from '../../src/vendor/generation-effects/metal-fx/src';

const fixture = vi.hoisted(() => ({
  reducedMotion: false,
  mask: undefined as MetalFxProps['mask'],
}));
vi.mock('framer-motion', () => ({ useReducedMotion: () => fixture.reducedMotion }));
vi.mock('../../src/vendor/generation-effects/metal-fx/src', () => ({
  MetalFx: ({ preset, theme, children, paused = false, mask, strength, motionRate }: MetalFxProps) => {
    fixture.mask = mask;
    return <span data-effect={preset} data-theme={theme} data-paused={paused} data-mask={!!mask}
      data-strength={strength} data-rate={motionRate}>{children}</span>;
  },
  MetalText: ({ preset, theme, children, paused = false, motionRate }: {
    preset: string; theme: string; children: string; paused?: boolean; motionRate?: number;
  }) => <span data-effect={preset} data-theme={theme} data-paused={paused} data-rate={motionRate}>{children}</span>,
}));

const config = { catalogId: 'metaso', name: ' my connection ', apiKey: 'test-fixture' };
const mark = (size: number) => new RegExp(`<svg aria-hidden="true" focusable="false" width="${size}" height="${size}" viewBox="[^"]+">.*?<path d="M`);

function renderResolved(element: ReactElement): Promise<string> {
  return new Promise((resolve, reject) => {
    let markup = '';
    const target = new Writable({ write(chunk, _enc, next) { markup += String(chunk); next(); } });
    target.on('finish', () => resolve(markup));
    target.on('error', reject);
    const renderer = renderToPipeableStream(element, { onAllReady() { renderer.pipe(target); }, onError: reject });
  });
}

afterEach(() => { fixture.reducedMotion = false; fixture.mask = undefined; vi.unstubAllGlobals(); });

describe('Metaso provider mark', () => {
  it('shows the real path at settings-row, settings-picker, and model-list sizes without visible MS text', () => {
    const row = renderToStaticMarkup(<ProviderBadge providerId="metaso-user" config={config} size="large" />);
    const picker = renderToStaticMarkup(<MetasoMark size="large" />);
    const list = renderToStaticMarkup(<ProviderBadge providerId="metaso-user" config={config} size="small" />);
    expect(row).toMatch(mark(21));
    expect(picker).toMatch(mark(21));
    expect(list).toMatch(mark(13));
    expect(row + list).not.toMatch(/>MS</);
    expect(row).toContain('role="img"');
    expect(row).toContain('秘塔');
    const custom = renderToStaticMarkup(<ProviderBadge providerId="custom" config={{ ...config, catalogId: 'custom-openai' }} />);
    expect(custom).not.toContain('<svg');
    expect(custom).toContain('>MC<');
  });

  it.each([['dark', 'chromatic'], ['light', 'silver']] as const)('animates the %s liquid metal treatment on the selected mark', async (theme, preset) => {
    vi.stubGlobal('Path2D', class Path2D {});
    const html = await renderResolved(<ProviderBadge providerId="metaso" appearance="metal" theme={theme} />);
    expect(html).toContain(`data-effect="${preset}" data-theme="${theme}" data-paused="false" data-mask="true" data-strength="0.96" data-rate="0.84"`);
    expect(html).toMatch(mark(16));
  });

  it('animates other providers’ selected initials at the same slower rate, not the plain menu badge', async () => {
    const letterMark = await renderResolved(<ProviderBadge providerId="apimart" appearance="metal" theme="light" />);
    expect(letterMark).toContain('data-effect="silver" data-theme="light" data-paused="false" data-rate="0.84">AM<');
    expect(renderToStaticMarkup(<ProviderBadge providerId="apimart" size="small" />)).not.toContain('data-effect');
    fixture.reducedMotion = true;
    const reduced = await renderResolved(<ProviderBadge providerId="apimart" appearance="metal" />);
    expect(reduced).toContain('>AM<');
    expect(reduced).not.toContain('data-effect');
  });

  it('fills all four vector sections at once so destination-in cannot erase the metal', async () => {
    vi.stubGlobal('Path2D', class Path2D {
      readonly d: string;
      constructor(d: string) { this.d = d; }
    });
    await renderResolved(<ProviderBadge providerId="metaso" appearance="metal" />);
    const ctx = { save: vi.fn(), translate: vi.fn(), scale: vi.fn(), fill: vi.fn(), restore: vi.fn() };
    fixture.mask!(ctx as unknown as CanvasRenderingContext2D, 16, 16, 1);
    expect(ctx.fill).toHaveBeenCalledOnce();
    expect(ctx.fill.mock.calls[0][0].d.match(/M/g)).toHaveLength(4);
  });

  it('keeps just the readable SVG under reduced motion or without a vector mask implementation', async () => {
    vi.stubGlobal('Path2D', class Path2D {});
    fixture.reducedMotion = true;
    const reduced = await renderResolved(<ProviderBadge providerId="metaso" appearance="metal" />);
    fixture.reducedMotion = false;
    vi.stubGlobal('Path2D', undefined);
    const fallback = await renderResolved(<ProviderBadge providerId="metaso" appearance="metal" />);
    for (const html of [reduced, fallback]) {
      expect(html).toMatch(mark(16));
      expect(html).not.toContain('data-effect=');
    }
  });
});
