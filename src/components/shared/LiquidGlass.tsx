import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { getGlassEngine } from '../../vendor/liquid-glass/engine';
import { GlassLayer, type GlassOptics } from '../../vendor/liquid-glass/glass-layer';
import { GlassLens } from '../../vendor/liquid-glass/glass-lens';
import { GlassSelectSurface } from '../../vendor/liquid-glass/glass-popup';

// Only foreground controls need a lens. Dense forms and structural panels share the CSS material.
const MAX_SURFACES = 12;
const TRACK_ITEM = '.ui-tabs__item, .ui-segmented__item';
const METAL = '[data-liquid-metal]:not(.ui-model-pill__avatar > *), .ui-ai-input__submit';
const PRIORITY = `${METAL}, [data-liquid-select], ${TRACK_ITEM}, .ui-btn-group, .settings-mode-btn`;
const CONTROLS = `${PRIORITY}, .ui-btn, .settings-save-btn`;
const STATIC = [
  '.ui-btn-group > .ui-btn', '.ui-btn--link', '.ui-btn--ghost', '.ui-menu__item',
  '[role="option"]', '[role="menuitem"]', '[aria-disabled="true"]', ':disabled',
  '.settings-mode-btn:not([aria-pressed="true"])', '.ui-video-player__control',
].join(', ');

// Use the control's own tint on a solid surface. Only the travelling selection
// and standalone metal accents refract the content immediately behind them.
const CONTROL_OPTICS: GlassOptics = {
  shadow: 0, light: 0.56, rim: 0.45, inner: 0.34, reflection: 0.38, caustic: 0.16, mirror: 0,
};
const LENS_OPTICS: GlassOptics = {
  ...CONTROL_OPTICS, rim: 0.65, reflection: 0.55, saturation: 1.1, dispersion: 0,
};
function materialFor(host: HTMLElement) {
  if (host.matches(METAL)) return { tint: 0.38, optics: LENS_OPTICS, backdrop: '.ui-ai-input, .react-flow__node' };
  if (host.matches('.ui-segmented__item')) return { tint: 0.7, optics: LENS_OPTICS, swell: false, backdrop: '.ui-segmented' };
  return { material: 'tinted' as const, optics: CONTROL_OPTICS, swell: !host.matches('.ui-btn-group') };
}
type Track = { host: HTMLElement; key: string };
type Surface = { track?: Track; id: number; host: HTMLElement; layer: HTMLElement | null; panel: HTMLElement | null };

function release({ host, layer, panel }: Surface) {
  if (layer) {
    layer.remove();
    delete host.dataset.liquidSurface;
  } else {
    delete host.dataset.glassHost;
    panel?.removeAttribute('data-glass-popup');
  }
}

/** Mount decoration only. Layout, refs, accessible names and event handlers stay on the original controls. */
function observeControls(update: (next: Surface[]) => void) {
  const tracked = new WeakSet<HTMLElement>();
  const visible = new Set<HTMLElement>();
  const tracks = new WeakMap<HTMLElement, Track>();
  const active = new Map<HTMLElement, Surface>();
  let nextId = 0;
  let frame = 0;

  function sync() {
    frame = 0;
    selectionWatcher.disconnect();
    const candidates = [...visible].filter(host => {
      if (!host.isConnected || host.matches(STATIC) || host.closest('[contenteditable="true"], [data-glass-skip]')) return false;
      if (host.matches(TRACK_ITEM)) {
        // Some segmented controls express selection only through their class.
        // Watch just the visible items, never every class mutation on the canvas.
        selectionWatcher.observe(host, { attributeFilter: ['class'] });
        if (!host.classList.contains('is-active')) return false;
      }
      return !host.matches(':empty') && host.offsetWidth > 0 && host.offsetHeight > 0;
    });
    // An open Select always gets a lens, even in a long form with dozens of visible fields.
    const rank = (host: HTMLElement) => host.matches('[data-liquid-select][aria-expanded="true"]') ? 2 : Number(host.matches(PRIORITY));
    candidates.sort((a, b) => rank(b) - rank(a));
    const selected = new Set(candidates.slice(0, MAX_SURFACES));
    let changed = false;
    for (const [host, surface] of active) {
      if (!selected.has(host)) {
        release(surface);
        active.delete(host);
        changed = true;
      }
    }
    for (const host of selected) {
      const current = active.get(host);
      const menuId = host.dataset.liquidSelect;
      if (menuId) {
        const panel = document.getElementById(menuId);
        if (current && current.panel === panel) continue;
        current?.panel?.removeAttribute('data-glass-popup');
        host.dataset.glassHost = '';
        if (panel) panel.dataset.glassPopup = '';
        active.set(host, { id: current?.id ?? ++nextId, host, panel, layer: null });
      } else {
        // React may replace a text-only button's children when its label changes.
        if (current?.layer) {
          if (current.layer.parentElement !== host) host.append(current.layer);
          continue;
        }
        const layer = document.createElement('span');
        layer.setAttribute('aria-hidden', 'true');
        layer.dataset.glassHost = '';
        layer.className = 'ui-liquid-layer';
        host.dataset.liquidSurface = '';
        host.append(layer);
        // Keep the lens mounted on the rail as the selected button changes.
        const rail = host.matches(TRACK_ITEM) ? host.parentElement : null;
        let track: Track | undefined;
        if (rail && rail.matches('.ui-tabs__content, .ui-segmented')) {
          layer.dataset.glassHighlight = '';
          track = tracks.get(rail) ?? { host: rail, key: `lens-${++nextId}` };
          tracks.set(rail, track);
        }
        active.set(host, { id: ++nextId, host, layer, panel: null, track });
      }
      changed = true;
    }
    if (changed) update([...active.values()]);
  }
  const schedule = () => { frame ||= requestAnimationFrame(sync); };
  const selectionWatcher = new MutationObserver(schedule);
  const viewport = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const host = entry.target as HTMLElement;
      if (entry.isIntersecting && host.isConnected) visible.add(host);
      else visible.delete(host);
    }
    schedule();
  });
  function track(host: HTMLElement) {
    if (tracked.has(host)) return;
    tracked.add(host);
    viewport.observe(host);
  }
  function untrack(host: HTMLElement) {
    if (!tracked.delete(host)) return;
    viewport.unobserve(host);
    if (visible.delete(host)) schedule();
  }
  function scan(root: Element) {
    if (root instanceof HTMLElement && root.matches(CONTROLS)) track(root);
    root.querySelectorAll<HTMLElement>(CONTROLS).forEach(track);
  }
  scan(document.body);
  const observer = new MutationObserver(records => {
    for (const record of records) {
      if ((record.target as Element).closest('[data-liquid-counter]')) continue;
      if (record.type === 'attributes') {
        // Saving a preset disables the fieldset, not each button inside it.
        if (visible.has(record.target as HTMLElement) || record.target instanceof HTMLFieldSetElement) schedule();
        continue;
      }
      for (const node of record.addedNodes) {
        if (!(node instanceof HTMLElement) || node.matches('canvas, .ui-liquid-layer')) continue;
        if (node.hasAttribute('data-liquid-menu')) schedule();
        scan(node);
      }
      for (const node of record.removedNodes) {
        if (!(node instanceof HTMLElement) || node.isConnected) continue;
        // Do not rescan all controls on unrelated text, canvas or media updates.
        if (node.matches('.ui-liquid-layer, [data-liquid-menu]')) schedule();
        untrack(node);
        if (node.childElementCount) node.querySelectorAll<HTMLElement>(CONTROLS).forEach(untrack);
      }
    }
  });
  observer.observe(document.body, { subtree: true, childList: true, attributeFilter: ['aria-expanded', 'aria-selected', 'aria-pressed', 'aria-disabled', 'disabled'] });
  return () => {
    observer.disconnect();
    viewport.disconnect();
    selectionWatcher.disconnect();
    cancelAnimationFrame(frame);
    active.forEach(release);
  };
}

function GlassSurfaces() {
  const [surfaces, setSurfaces] = useState<Surface[]>([]);
  useEffect(() => observeControls(setSurfaces), []);
  return surfaces.flatMap(({ id, host, layer, panel, track }) => {
    if (!layer) return <GlassSelectSurface key={id} trigger={host} panel={panel} />;
    // A single rail lens draws both label and count. The button layer only
    // supplies the inset and theme colour, and doubles as the fallback.
    if (track?.host.matches('.ui-tabs__content')) {
      return createPortal(<GlassLens value={id} contained />, track.host, track.key);
    }
    const glass = createPortal(
      <GlassLayer trigger="[data-liquid-surface]" pull={false} {...materialFor(host)}
        except="[data-liquid-surface], [contenteditable], input, textarea, canvas, video" />,
      layer, id,
    );
    return track ? [glass, createPortal(<GlassLens value={id} />, track.host, track.key)] : glass;
  });
}

export default function LiquidGlass() {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    const root = document.documentElement;
    const reduce = matchMedia('(prefers-reduced-motion: reduce), (prefers-reduced-transparency: reduce), (forced-colors: active)');
    const sync = () => {
      const allowed = !reduce.matches && !root.matches('[data-performance-mode], [data-appearance-motion="reduced"]');
      setEnabled(allowed && !!getGlassEngine());
    };
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributeFilter: ['data-performance-mode', 'data-appearance-motion'] });
    reduce.addEventListener('change', sync);
    sync();
    return () => {
      observer.disconnect();
      reduce.removeEventListener('change', sync);
    };
  }, []);
  return enabled ? <GlassSurfaces /> : null;
}
