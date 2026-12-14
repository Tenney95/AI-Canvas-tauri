import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { isTauriAssetUrl } from '../../utils/mediaUrl';
import { setGlassStandIn } from '../../vendor/liquid-glass/dom-snapshot';
import { getGlassEngine } from '../../vendor/liquid-glass/engine';
import { GlassLayer, type GlassLayerProps, type GlassOptics } from '../../vendor/liquid-glass/glass-layer';
import { GlassLens } from '../../vendor/liquid-glass/glass-lens';
import { GlassSelectSurface } from '../../vendor/liquid-glass/glass-popup';
import LiquidGlassControls from './LiquidGlassControls';

// Only foreground controls need a lens. Dense forms and structural panels share the CSS material.
const MAX_SURFACES = 14;
const TRACK_ITEM = '.ui-tabs__item, .ui-segmented__item';
const METAL = '[data-liquid-metal]:not(.ui-model-pill__avatar > *), .ui-ai-input__submit';
// Bars and menus that float over the canvas have nodes, images and edges to bend: they are clear
// glass. Their own controls stay CSS-only, so glass never stacks on glass.
const BARS = '.app-header, .footer-toolbar, .sidebar-floating, .canvas-drawing-toolbar, .canvas-ctx-menu';
// A node's toolbar shows on hover or selection. Only the first few get glass: a box selection
// of fifty nodes keeps the rest of its toolbars in CSS.
const NODE_BAR = '.node-floating-toolbar';
const MAX_NODE_BARS = 3;
const PANELS = `${BARS}, ${NODE_BAR}`;
// Modals and toasts wear the kit's GlassDialog / GlassToast frosted surface.
// Dialogs keep glass on their inner buttons and selects; toasts keep their icon buttons plain.
const DIALOGS = '[role="dialog"].ui-dialog-surface';
const TOASTS = '.app-toast, .assets-toast';
const SHEETS = `${DIALOGS}, ${TOASTS}`;
const NO_INNER_GLASS = `${PANELS}, ${TOASTS}`;
const PRIORITY = `${METAL}, [data-liquid-select], ${TRACK_ITEM}, .ui-btn-group, .settings-mode-btn`;
const CONTROLS = `${SHEETS}, ${PANELS}, ${PRIORITY}, .ui-btn, .settings-save-btn`;
const STATIC = [
  '.ui-btn-group > .ui-btn', '.ui-btn--link', '.ui-btn--ghost', '.ui-menu__item',
  '[role="option"]', '[role="menuitem"]', '[aria-disabled="true"]', ':disabled',
  '.settings-mode-btn:not([aria-pressed="true"])', '.ui-video-player__control',
].join(', ');

// Neutral controls are clear glass, as the kit's Button and Select are: a dark (or white) body
// with a bright rim that bends whatever lies under its edge. A control painted in its own colour
// (primary, danger, a selected state) keeps that colour as tinted glass with the same light.
const TINTED = '.ui-btn--primary, .ui-btn--danger, .is-active, .is-selected, [aria-pressed="true"], .settings-save-btn';
const CLEAR_OPTICS: GlassOptics = { shadow: 0.6, mirror: 0.6 };
const CONTROL_OPTICS: GlassOptics = {
  shadow: 0.45, shadowSoftness: 0.8, light: 1, rim: 1, inner: 0.85, reflection: 0.9, caustic: 0.5, mirror: 0,
};
const LENS_OPTICS: GlassOptics = {
  ...CONTROL_OPTICS, saturation: 1.1, dispersion: 0,
};
// GlassCard's frosted glass (glass-card.tsx upstream): 1.5x saturation, with a lighter tint and
// frost so the canvas reads through, and a soft rim light for the liquid edge. The rim bends along
// the edge as on a button, shaded for the bar's shorter side (`restHeight`): a tall sidebar keeps
// the thin rim of a short bar. The CSS floating shadow stays. Dark glass draws a white hairline.
const PANEL_OPTICS: GlassOptics = {
  refraction: 1, saturation: 1.5,
  frostMix: 1, frostEdge: 1.2, dispersion: 0.2, light: 0.7, rim: 0.9, inner: 0.4, reflection: 0.5, caustic: 0.2,
  cursorLight: false, shadow: 0,
  borderColor: '#000000', borderAlpha: 0, borderWidth: 0.95, outlineColor: '#000000', outlineAlpha: 0, outlineWidth: 0.1,
  dark: { tint: 0.48, borderColor: '#ffffff', borderAlpha: 0.28, outlineAlpha: 0.17 },
};
// Upstream GlassDialog & GlassToast optics (glass-dialog.tsx / glass-toast.tsx): 60% tint, 10.25 px
// frost with 11% sharp bend showing through, 1.5x saturation, radial rim bend and a 0.3 px hairline.
const SHEET_OPTICS: GlassOptics = {
  bendMode: 'radial', bendDepth: 0.7, bendCurve: 12, refraction: 1, saturation: 1.5,
  frostMix: 0.89, frostEdge: 1.15, dispersion: 0, magnify: 0, light: 0, cursorLight: false, shadow: 0,
  borderColor: '#000000', borderAlpha: 0.08, borderWidth: 0.3,
  dark: { tintColor: '#000000', borderColor: '#ffffff', borderAlpha: 0.79 },
};
const TOAST_SLACK = { x: 96, y: 240, fixedWidth: true };
const PANEL_EXCEPT = '[data-liquid-surface], [data-glass-popup], [data-glass-skip], [contenteditable], input, textarea';
const CONTROL_EXCEPT = '[data-liquid-surface], [contenteditable], input, textarea, canvas, video';
type Kind = 'dialog' | 'toast' | 'panel' | 'metal' | 'segment' | 'group' | 'tinted' | 'clear';
function kindOf(host: HTMLElement): Kind {
  if (host.matches(DIALOGS)) return 'dialog';
  if (host.matches(TOASTS)) return 'toast';
  if (host.matches(PANELS)) return 'panel';
  if (host.matches(METAL)) return 'metal';
  if (host.matches('.ui-segmented__item')) return 'segment';
  if (host.matches('.ui-btn-group')) return 'group';
  return host.matches(TINTED) ? 'tinted' : 'clear';
}
const MATERIALS = {
  dialog: { tint: 0.6, blur: 10.25, optics: SHEET_OPTICS, swell: false, pull: false, except: PANEL_EXCEPT },
  toast: { tint: 0.6, blur: 10.25, optics: SHEET_OPTICS, swell: false, pull: false, slack: TOAST_SLACK, except: PANEL_EXCEPT },
  panel: { tint: 0.62, blur: 2, optics: PANEL_OPTICS, swell: false, pull: false, except: PANEL_EXCEPT },
  metal: { tint: 0.38, optics: LENS_OPTICS, backdrop: '.ui-ai-input, .react-flow__node', pull: false },
  segment: { tint: 0.7, optics: LENS_OPTICS, swell: false, backdrop: '.ui-segmented' },
  group: { optics: CLEAR_OPTICS, swell: false, pull: false },
  tinted: { material: 'tinted' as const, optics: CONTROL_OPTICS },
  clear: { optics: CLEAR_OPTICS },
} satisfies Record<Kind, GlassLayerProps>;
/** A panel with the user's own picture keeps it: clear glass cannot show its own background. */
const hasPicture = (host: HTMLElement) => getComputedStyle(host).getPropertyValue('--canvas-panel-image').includes('url(');
/** A scrolling menu or toolbar would carry the glass away with its content. */
const scrolls = (host: HTMLElement) => host.scrollHeight > host.clientHeight + 1 || host.scrollWidth > host.clientWidth + 1;
const canHoldPanel = (host: HTMLElement) => host.offsetWidth > 0 && host.offsetHeight > 0 && !hasPicture(host) && !scrolls(host)
  && (!host.matches(NODE_BAR) || getComputedStyle(host).visibility === 'visible');
const canHoldSheet = (host: HTMLElement) => host.offsetWidth > 0 && host.offsetHeight > 0
  && (!host.matches(DIALOGS) || !hasPicture(host));

/**
 * Generated images on the canvas are local files served by Tauri's asset protocol, another origin
 * to the page: the snapshot may not read them and the glass would show only the canvas colour.
 * The protocol answers with CORS for the window, so a second, CORS-mode load of the same local
 * file is readable. It is shrunk to 512 px (the glass frosts it anyway) and the full image is
 * dropped. Remote images are never fetched again.
 */
const COPY_EDGE = 512;
const COPY_LIMIT = 32;
type LocalCopy = { canvas: HTMLCanvasElement | null; failed: boolean; waiting: Set<() => void> };
const copies = new Map<string, LocalCopy>();
function localCopy(src: string, onStale?: () => void): HTMLCanvasElement | null {
  if (!isTauriAssetUrl(src)) return null;
  const known = copies.get(src);
  if (known) {
    copies.delete(src);
    copies.set(src, known);
    if (!known.canvas && !known.failed && onStale) known.waiting.add(onStale);
    return known.canvas;
  }
  const copy: LocalCopy = { canvas: null, failed: false, waiting: new Set(onStale ? [onStale] : []) };
  copies.set(src, copy);
  for (const key of copies.keys()) {
    if (copies.size <= COPY_LIMIT) break;
    copies.delete(key);
  }
  const image = new Image();
  image.crossOrigin = 'anonymous';
  image.decoding = 'async';
  const settle = (canvas: HTMLCanvasElement | null) => {
    copy.canvas = canvas;
    copy.failed = !canvas;
    const waiting = [...copy.waiting];
    copy.waiting.clear();
    if (canvas) waiting.forEach(notify => notify());
  };
  image.onload = () => {
    const k = Math.min(1, COPY_EDGE / Math.max(image.naturalWidth, image.naturalHeight, 1));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * k));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * k));
    try {
      const ctx = canvas.getContext('2d');
      ctx?.drawImage(image, 0, 0, canvas.width, canvas.height);
      ctx?.getImageData(0, 0, 1, 1);
      settle(ctx ? canvas : null);
    } catch {
      settle(null);
    }
  };
  image.onerror = () => settle(null);
  image.src = src;
  return null;
}
type Track = { host: HTMLElement; key: string };
type Surface = {
  track?: Track; id: number; host: HTMLElement; layer: HTMLElement | null; panel: HTMLElement | null; kind?: Kind;
  /** A panel is shaded as tall as its shorter side. */
  rest?: number;
};
const restOf = (host: HTMLElement, kind: Kind) => (kind === 'panel' ? Math.min(host.offsetWidth, host.offsetHeight) : undefined);

/**
 * Still glass over a moving canvas: a pan, a zoom or a dragged node changes what lies behind the
 * floating bars without telling the glass. Ask each bar to measure again (`glass-measure`); the
 * glass repaints its picture at most every 120 ms while the canvas moves (less often on a large
 * canvas), and once after it rests. A node selected or its toolbar shown calls `onNodeState`.
 */
function watchCanvas(layers: () => HTMLElement[], onNodeState: () => void) {
  let viewport: Element | null = null;
  let nodes: Element | null = null;
  let culled: Element[] = [];
  let frame = 0;
  let rest = 0;
  let last = 0;
  const poke = () => {
    frame = 0;
    last = performance.now();
    for (const layer of layers()) layer.dispatchEvent(new Event('glass-measure'));
  };
  const moved = (records: MutationRecord[]) => {
    let move = false;
    let state = false;
    for (const { target, attributeName } of records) {
      if (attributeName === 'class') {
        // A node's own box (selected) or its toolbar shell (shown). Not a hover inside a node.
        if (target.parentNode === nodes || (target as Element).classList?.contains('node-toolbar-shell')) state = true;
      } else if (target === viewport || target === nodes || target.parentNode === nodes) move = true;
    }
    if (state) onNodeState();
    if (!move) return;
    const count = nodes?.childElementCount ?? 0;
    const gap = count > 300 ? 280 : count > 120 ? 180 : 0;
    if (performance.now() - last >= gap) frame ||= requestAnimationFrame(poke);
    clearTimeout(rest);
    rest = window.setTimeout(poke, 160);
  };
  const observer = new MutationObserver(moved);
  const uncull = () => {
    culled.forEach(el => el.removeAttribute('data-glass-cull'));
    culled = [];
  };
  return {
    attach() {
      const next = document.querySelector('.react-flow__viewport');
      if (next === viewport) return;
      observer.disconnect();
      uncull();
      viewport = next;
      if (!next) return;
      observer.observe(next, { attributes: true, attributeFilter: ['style'] });
      nodes = next.querySelector('.react-flow__nodes');
      if (nodes) observer.observe(nodes, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] });
      // Nodes and edges are measured before their style is read (see dom-snapshot).
      culled = [...next.querySelectorAll('.react-flow__nodes, .react-flow__edges')];
      culled.forEach(el => el.setAttribute('data-glass-cull', ''));
    },
    detach() {
      observer.disconnect();
      uncull();
      viewport = nodes = null;
      cancelAnimationFrame(frame);
      clearTimeout(rest);
      frame = 0;
    },
  };
}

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
  const panelLayers = () => [...active.values()].flatMap(({ layer, kind }) => (layer && kind === 'panel' ? [layer] : []));
  const canvas = watchCanvas(panelLayers, () => schedule());
  // Node toolbars show under CSS :hover: a pointer that enters another node re-checks them.
  let hoveredNode: Element | null = null;
  const onPointerOver = (event: PointerEvent) => {
    const node = event.target instanceof Element ? event.target.closest('.react-flow__node') : null;
    if (node === hoveredNode) return;
    hoveredNode = node;
    schedule();
  };
  document.addEventListener('pointerover', onPointerOver, { capture: true, passive: true });

  function sync() {
    frame = 0;
    selectionWatcher.disconnect();
    dialogWatcher.disconnect();
    const candidates = [...visible].filter(host => {
      if (!host.isConnected || host.matches(STATIC) || host.closest('[contenteditable="true"], [data-glass-skip]')) return false;
      if (host.matches(SHEETS)) return canHoldSheet(host);
      if (host.matches(PANELS)) return canHoldPanel(host);
      if (host.parentElement?.closest(NO_INNER_GLASS)) return false;
      if (host.matches(TRACK_ITEM)) {
        // Some segmented controls express selection only through their class.
        // Watch just the visible items, never every class mutation on the canvas.
        selectionWatcher.observe(host, { attributeFilter: ['class'] });
        if (!host.classList.contains('is-active')) return false;
      }
      return !host.matches(':empty') && host.offsetWidth > 0 && host.offsetHeight > 0;
    });
    // Dialogs, toasts and floating bars always win slots; open Selects follow right behind.
    const rank = (host: HTMLElement) => host.matches(SHEETS) ? 5 : host.matches(BARS) ? 4 : host.matches(NODE_BAR) ? 3
      : host.matches('[data-liquid-select][aria-expanded="true"]') ? 2 : Number(host.matches(PRIORITY));
    candidates.sort((a, b) => rank(b) - rank(a));
    let nodeBars = 0;
    const picked = candidates.filter(host => !host.matches(NODE_BAR) || ++nodeBars <= MAX_NODE_BARS);
    const selected = new Set(picked.slice(0, MAX_SURFACES));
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
        const kind = kindOf(host);
        if (current?.layer) {
          if (current.layer.parentElement !== host) host.append(current.layer);
          if (current.kind === kind) continue;
          // Primary <-> neutral: the same layer takes the other material.
          active.set(host, { ...current, kind, rest: restOf(host, kind) });
          changed = true;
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
        active.set(host, { id: ++nextId, host, layer, panel: null, track, kind, rest: restOf(host, kind) });
      }
      changed = true;
    }
    for (const [host, surface] of active) {
      if (surface.kind === 'dialog' && surface.layer) {
        dialogWatcher.observe(host, { attributes: true, attributeFilter: ['style'] });
      }
    }
    if (panelLayers().length) canvas.attach();
    else canvas.detach();
    if (changed) update([...active.values()]);
  }
  const schedule = () => { frame ||= requestAnimationFrame(sync); };
  const selectionWatcher = new MutationObserver(schedule);
  let dialogFrame = 0;
  let dialogRest = 0;
  const pokeDialogs = () => {
    dialogFrame = 0;
    for (const surface of active.values()) {
      if (surface.kind === 'dialog' && surface.layer) surface.layer.dispatchEvent(new Event('glass-measure'));
    }
  };
  const dialogWatcher = new MutationObserver(() => {
    dialogFrame ||= requestAnimationFrame(pokeDialogs);
    clearTimeout(dialogRest);
    dialogRest = window.setTimeout(pokeDialogs, 160);
  });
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
      if ((record.target as Element).closest('[data-liquid-counter], [data-glass-swap]')) continue;
      if (record.type === 'attributes') {
        // Saving a preset disables the fieldset, not each button inside it.
        if (visible.has(record.target as HTMLElement) || record.target instanceof HTMLFieldSetElement) schedule();
        continue;
      }
      for (const node of record.addedNodes) {
        if (!(node instanceof HTMLElement)) continue;
        if (node.matches('canvas, .ui-liquid-layer, .ui-glass-swap, .ui-glass-switch-slot, .ui-glass-cap-slot, .ui-glass-slider-slot')) continue;
        if (node.hasAttribute('data-liquid-menu')) schedule();
        scan(node);
      }
      for (const node of record.removedNodes) {
        if (!(node instanceof HTMLElement) || node.isConnected) continue;
        if (node.matches('.ui-glass-swap, .ui-glass-switch-slot, .ui-glass-cap-slot, .ui-glass-slider-slot')) continue;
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
    dialogWatcher.disconnect();
    canvas.detach();
    document.removeEventListener('pointerover', onPointerOver, { capture: true });
    cancelAnimationFrame(frame);
    cancelAnimationFrame(dialogFrame);
    clearTimeout(dialogRest);
    active.forEach(release);
  };
}

/**
 * Upstream GlassSwap effect (glass-layer.tsx): when a button or select trigger's label changes
 * (e.g. Copy -> Copied, switching models), animate the new text in letter by letter out of a
 * blur and darkness without mutating React's own Text nodes.
 */
const SWAP_HOST = 'button.ui-btn, button[data-liquid-select], .sg-demo > button.rounded-b-lg';
const SWAP_IGNORE = '[data-liquid-counter], [data-glass-swap], [data-glass-skip], input, textarea, code, pre, svg';

function observeTextSwaps() {
  const seen = new WeakMap<HTMLElement, string>();
  const activeTimers = new Map<HTMLElement, number>();

  const clearSwap = (box: HTMLElement) => {
    const timer = activeTimers.get(box);
    if (timer !== undefined) {
      clearTimeout(timer);
      activeTimers.delete(box);
    }
    box.querySelectorAll(':scope > .ui-glass-swap').forEach(el => el.remove());
    delete box.dataset.glassSwapping;
    box.style.removeProperty('--lg-swap-ink');
  };

  const playSwap = (box: HTMLElement, textNode: Text, next: string) => {
    if (!box.isConnected || !textNode.isConnected) return;
    if (box.offsetWidth <= 0 || box.offsetHeight <= 0) return;
    const prevInk = box.style.getPropertyValue('--lg-swap-ink') || getComputedStyle(box).color;
    clearSwap(box);
    const range = document.createRange();
    range.selectNodeContents(textNode);
    const tr = range.getBoundingClientRect();
    const br = box.getBoundingClientRect();
    if (tr.width < 1 || tr.height < 1) return;

    const overlay = document.createElement('span');
    overlay.className = 'ui-glass-swap';
    overlay.setAttribute('aria-hidden', 'true');
    overlay.dataset.glassSwap = '';
    const clipped = tr.width > br.width + 1;
    overlay.style.left = clipped ? '0px' : `${tr.left - br.left}px`;
    overlay.style.top = `${tr.top - br.top}px`;
    overlay.style.width = clipped ? '100%' : `${Math.ceil(tr.width) + 2}px`;
    overlay.style.height = `${Math.ceil(tr.height)}px`;
    overlay.style.lineHeight = `${Math.ceil(tr.height)}px`;
    if (clipped) {
      overlay.style.overflow = 'hidden';
      overlay.style.textOverflow = 'ellipsis';
    }

    const chars = Array.from(next);
    chars.forEach((ch, index) => {
      const span = document.createElement('span');
      span.dataset.glassLetter = '';
      span.style.setProperty('--glass-c', String(index));
      span.textContent = ch === ' ' ? '\u00A0' : ch;
      overlay.append(span);
    });

    box.style.setProperty('--lg-swap-ink', prevInk);
    box.dataset.glassSwapping = '';
    box.append(overlay);
    const duration = 420 + Math.min(chars.length, 32) * 10 + 60;
    activeTimers.set(box, window.setTimeout(() => clearSwap(box), duration));
  };

  const seed = (root: Element) => {
    const hosts = root.matches(SWAP_HOST) ? [root] : [...root.querySelectorAll(SWAP_HOST)];
    for (const host of hosts) {
      const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node) {
        const box = node.parentElement;
        const text = node.textContent?.trim() ?? '';
        if (box && text && !box.closest(SWAP_IGNORE)) seen.set(box, text);
        node = walker.nextNode();
      }
    }
  };
  seed(document.body);

  const observer = new MutationObserver(records => {
    const queued = new Map<HTMLElement, { node: Text; text: string }>();
    for (const record of records) {
      if (record.type === 'characterData' && record.target instanceof Text) {
        const box = record.target.parentElement;
        if (!box || box.closest(SWAP_IGNORE) || !box.closest(SWAP_HOST)) continue;
        const next = record.target.data.trim();
        const prev = seen.get(box) ?? record.oldValue?.trim() ?? '';
        seen.set(box, next);
        if (prev && next && prev !== next && next.length <= 48) {
          queued.set(box, { node: record.target, text: next });
        }
      } else if (record.type === 'childList' && record.target instanceof HTMLElement) {
        const box = record.target;
        if (box.closest(SWAP_IGNORE) || !box.closest(SWAP_HOST)) continue;
        let textNode: Text | null = null;
        for (const added of record.addedNodes) {
          if (added instanceof Text && added.data.trim()) {
            textNode = added;
            break;
          }
        }
        if (!textNode) {
          for (const added of record.addedNodes) {
            if (added instanceof HTMLElement && !added.matches('.ui-glass-swap, .ui-liquid-layer, canvas')) seed(added);
          }
          continue;
        }
        const next = textNode.data.trim();
        const prev = seen.get(box) ?? '';
        seen.set(box, next);
        if (prev && next && prev !== next && next.length <= 48) {
          queued.set(box, { node: textNode, text: next });
        }
      }
    }
    for (const [box, { node, text }] of queued) playSwap(box, node, text);
  });

  observer.observe(document.body, {
    subtree: true,
    childList: true,
    characterData: true,
    characterDataOldValue: true,
  });

  return () => {
    observer.disconnect();
    for (const box of [...activeTimers.keys()]) clearSwap(box);
  };
}

function GlassSurfaces() {
  const [surfaces, setSurfaces] = useState<Surface[]>([]);
  useEffect(() => observeControls(setSurfaces), []);
  useEffect(() => observeTextSwaps(), []);
  useEffect(() => {
    setGlassStandIn(localCopy);
    return () => {
      setGlassStandIn(null);
      copies.clear();
    };
  }, []);
  return (
    <>
      {surfaces.flatMap(({ id, host, layer, panel, track, kind = 'clear', rest }) => {
        if (!layer) return <GlassSelectSurface key={id} trigger={host} panel={panel} />;
        // A selected tab or segment is a flat pill at rest, as in the kit's Tabs: the button layer is
        // only its highlight (colour and inset), and the rail's lens turns to glass while it travels.
        if (track) {
          return createPortal(<GlassLens value={id} contained={track.host.matches('.ui-tabs__content')} />, track.host, track.key);
        }
        return createPortal(
          <GlassLayer trigger="[data-liquid-surface]" except={CONTROL_EXCEPT} restHeight={rest} {...MATERIALS[kind]} />,
          layer, id,
        );
      })}
      <LiquidGlassControls />
    </>
  );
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
