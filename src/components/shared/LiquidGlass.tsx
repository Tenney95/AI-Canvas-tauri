import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { getGlassEngine } from '../../vendor/liquid-glass/engine';
import { GlassLayer, type GlassOptics } from '../../vendor/liquid-glass/glass-layer';
import { GlassLens } from '../../vendor/liquid-glass/glass-lens';
import { GlassSelectSurface } from '../../vendor/liquid-glass/glass-popup';

// React Flow may host thousands of controls. Keep a bounded number of live surfaces per window.
const MAX_SURFACES = 36;
const PRIORITY = '[data-liquid-metal], .ui-ai-input__submit, [data-liquid-select]';
const CARDS = '.ui-card, .ui-stat, .ui-ai-input, .app-toast, .startup-card, .startup-create-card, .settings-section-card, .settings-sub-card, .ui-dialog-surface';
const CONTROLS = [
  PRIORITY, CARDS, '.ui-btn', '.ui-icon-btn', '.ui-close-btn', '.ui-tabs__item', '.ui-segmented__item',
  '.ui-input-group', '.ui-stepper', '.ui-chip', '.ui-btn-group', '.ui-dropdown > button', '.prompt-btn', '.ui-ai-input__icon-btn',
  '.sidebar-btn-v3', '.ftb-btn', '.settings-save-btn', '.settings-mode-btn', '.settings-theme-pill',
  '.composer-icon-btn', '.video-editor-btn', '.img-pill-btn', '.toolbar-edit-btn', '.ui-model-pill', '.ui-file-upload', '.ui-dropzone', '.ui-badge', '.ui-tag',
].join(', ');
const STATIC = '.ui-btn-group > .ui-btn, .ui-btn--link, .ui-menu__item, [role="option"], [role="menuitem"], input, textarea, select';
// GlassCard, GlassToast and GlassInput use different lenses. Keep their registry defaults.
const CARD_OPTICS: GlassOptics = {
  bendMode: 'radial', borderAlpha: 0, borderWidth: 0.95, outlineAlpha: 0, outlineWidth: 0.1,
  frostMix: 1, frostEdge: 1, saturation: 1.5, refraction: 1, bendDepth: 0.7, bendCurve: 12,
  dispersion: 0, magnify: 0, light: 0, cursorLight: false, shadow: 0,
  dark: { tint: 0.62, borderColor: 'white', borderAlpha: 0.45, outlineColor: 'black', outlineAlpha: 0.17 },
};
const POPUP_OPTICS: GlassOptics = {
  ...CARD_OPTICS, borderColor: 'black', borderAlpha: 0.08, borderWidth: 0.3,
  frostMix: 0.89, frostEdge: 1.15, dark: { borderColor: 'white', borderAlpha: 0.79 },
};
const INPUT_OPTICS: GlassOptics = {
  outlineAlpha: 0.13, outlineWidth: 0.85, inner: 0.25, reflection: 0.25, caustic: 0.25, rim: 0.75,
  mirror: 0.25, saturation: 2, shadow: 1.74, shadowSoftness: 4.17, shadowOffset: 1.82, shadowFlush: true,
};

function materialFor(host: HTMLElement) {
  if (host.matches('.app-toast, .ui-dialog-surface')) return { tint: 0.6, blur: 10.25, swell: false, optics: POPUP_OPTICS };
  if (host.matches(CARDS)) return { tint: 0.85, blur: 3, swell: false, optics: CARD_OPTICS };
  if (host.matches('.ui-input-group, .ui-stepper')) return { tint: 0.74, blur: 3.5, swell: false, optics: INPUT_OPTICS };
  return {};
}
const TRACK_ITEM = '.ui-tabs__item, .ui-segmented__item';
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
    const candidates = [...visible].filter(host => {
      if (!host.isConnected || host.matches(STATIC) || host.closest('[contenteditable="true"], [data-glass-skip]')) return false;
      if (host.matches(TRACK_ITEM) && !host.classList.contains('is-active')) return false;
      // Large layout panels use the stylesheet. A viewport-sized backdrop per panel is too costly.
      if (host.matches(CARDS) && (host.offsetWidth > 1000 || host.offsetHeight > 520)) return false;
      return !host.matches(':empty') && !host.matches(':disabled') && host.offsetWidth > 0 && host.offsetHeight > 0;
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
      if (record.type === 'attributes') {
        if (visible.has(record.target as HTMLElement)) schedule();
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
  observer.observe(document.body, { subtree: true, childList: true, attributeFilter: ['aria-expanded', 'aria-selected', 'aria-pressed', 'disabled'] });
  return () => {
    observer.disconnect();
    viewport.disconnect();
    cancelAnimationFrame(frame);
    active.forEach(release);
  };
}

function GlassSurfaces() {
  const [surfaces, setSurfaces] = useState<Surface[]>([]);
  useEffect(() => observeControls(setSurfaces), []);
  return surfaces.flatMap(({ id, host, layer, panel, track }) => {
    if (!layer) return <GlassSelectSurface key={id} trigger={host} panel={panel} />;
    const glass = createPortal(
      <GlassLayer trigger="[data-liquid-surface]" pull={false} {...materialFor(host)}
        backdrop=".ui-ai-input, .glass-panel, .startup-card-grid, .react-flow__node, section[id^='sg-'], [role='dialog']"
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
