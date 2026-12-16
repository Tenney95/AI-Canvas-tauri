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
const BARS = '.app-header, .footer-toolbar, .sidebar-floating, .canvas-drawing-toolbar';
const CTX_MENUS = '.canvas-ctx-menu';
// A node's toolbar shows on hover or selection. Only the first few get glass: a box selection
// of fifty nodes keeps the rest of its toolbars in CSS.
const NODE_BAR = '.node-floating-toolbar';
const MAX_NODE_BARS = 3;
const PANELS = `${BARS}, ${CTX_MENUS}, ${NODE_BAR}`;
// Modals and toasts wear the kit's GlassDialog / GlassToast frosted surface.
// Following upstream GlassDialog, controls inside modals stay crisp CSS capsules instead of
// stacking WebGL glass on top of WebGL glass (only segmented/tab track lenses stay active).
const DIALOGS = '[role="dialog"].ui-dialog-surface';
const TOASTS = '.app-toast, .assets-toast';
const SHEETS = `${DIALOGS}, ${TOASTS}`;
const NO_INNER_GLASS = `${PANELS}, ${TOASTS}`;
// Keep the workbench's top actions together, including its four pressed-state panel toggles.
const WORKBENCH_HEADER = '#script-workbench-page header[data-tauri-drag-region]';
const WORKBENCH_TOGGLES = `${WORKBENCH_HEADER} > [role="group"] > .ui-icon-btn`;
const WORKBENCH_ACTIONS = `${WORKBENCH_HEADER} > .ui-btn, ${WORKBENCH_TOGGLES}`;
const WORKFLOW_SELECT = '.wf-panel [data-liquid-select]';
const REFERENCE = 'span:is(.ui-reference-chip, .prompt-chip):not(.prompt-chip-wf)';
const DRAG_REFERENCE = `.prompt-chip-drag-preview > ${REFERENCE}`;
const PRIORITY = `${METAL}, [data-liquid-select], ${TRACK_ITEM}, .ui-btn-group, .settings-mode-btn`;
const CONTROLS = `${SHEETS}, ${PANELS}, ${PRIORITY}, ${WORKBENCH_ACTIONS}, .ui-btn, .settings-save-btn, ${REFERENCE}`;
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
// Keep the clear button's refraction in both states. Colour the glass itself when the panel is open.
const ACTIVE_TOGGLE_GLASS = {
  material: 'clear',
  optics: { ...CLEAR_OPTICS, tintColor: 'color-mix(in srgb, var(--brand) 24%, var(--theme-surface))' },
} satisfies GlassLayerProps;
const CONTROL_OPTICS: GlassOptics = {
  shadow: 0.45, shadowSoftness: 0.8, light: 1, rim: 1, inner: 0.85, reflection: 0.9, caustic: 0.5, mirror: 0,
};
const LENS_OPTICS: GlassOptics = {
  ...CONTROL_OPTICS, saturation: 1.1, dispersion: 0,
};
// Upstream GlassCard + GlassMenu frosted optics (glass-card.tsx / glass-popup.tsx):
// radial rim bend pulls backdrop colours inward along the very edge (`bendCurve: 12`,
// `bendDepth: 0.7`), zero dispersion and zero 3D bevel shading (`light: 0`) keep the face
// calm and readable, while Gaussian frost + 1.5x saturation melt detailed canvas images into
// smooth luminous colour clouds behind floating bars and icons.
const PANEL_OPTICS: GlassOptics = {
  bendMode: 'radial', bendDepth: 0.7, bendCurve: 12, refraction: 0.9, saturation: 1.5,
  frostMix: 0.91, frostEdge: 1.1, dispersion: 0, magnify: 0, light: 0, cursorLight: false, shadow: 0,
  borderColor: '#ffffff', borderAlpha: 0.72, borderWidth: 0.95,
  outlineColor: '#000000', outlineAlpha: 0.08, outlineWidth: 0.35,
  dark: { tint: 0.6, borderColor: '#ffffff', borderAlpha: 0.45, outlineColor: '#000000', outlineAlpha: 0.17 },
};
// Canvas context menus carry dense text rows over arbitrary images: match upstream
// GlassMenu / GlassDialog frost (`blur: 10.25`) with slightly higher tint so every label
// stays crisp while keeping the luminous radial glass rim.
const MENU_OPTICS: GlassOptics = {
  ...PANEL_OPTICS,
  refraction: 1, frostMix: 0.92, frostEdge: 1.15,
  dark: { tint: 0.62, borderColor: '#ffffff', borderAlpha: 0.48, outlineColor: '#000000', outlineAlpha: 0.17 },
};
// Upstream GlassDialog & GlassToast optics (glass-dialog.tsx / glass-toast.tsx):
// 10.25 px Gaussian frost with 11% sharp radial rim bend, 1.5x saturation, no dispersion/bevel
// shading (`light: 0`), plus crisp double-hairline rim so the frosted pane reads cleanly over
// both bright canvases and dark backdrops once modal scrims are excluded (`data-glass-skip`).
const SHEET_OPTICS: GlassOptics = {
  bendMode: 'radial', bendDepth: 0.7, bendCurve: 12, refraction: 1, saturation: 1.5,
  frostMix: 0.89, frostEdge: 1.15, dispersion: 0, magnify: 0, light: 0, cursorLight: false, shadow: 0,
  borderColor: '#ffffff', borderAlpha: 0.78, borderWidth: 0.95,
  outlineColor: '#000000', outlineAlpha: 0.08, outlineWidth: 0.4,
  dark: { tintColor: '#0c0c12', tint: 0.62, borderColor: '#ffffff', borderAlpha: 0.52, outlineColor: '#000000', outlineAlpha: 0.2 },
};
const TOAST_SLACK = { x: 96, y: 240, fixedWidth: true };
const PANEL_EXCEPT = '[data-liquid-surface], [data-glass-popup], [data-glass-skip], .modal-overlay-backdrop, .appearance-modal-backdrop, .preset-modal-overlay, [contenteditable], input, textarea';
const CONTROL_EXCEPT = '[data-liquid-surface], [contenteditable], input, textarea, canvas, video';
type Kind = 'dialog' | 'toast' | 'panel' | 'menu' | 'metal' | 'segment' | 'group' | 'tinted' | 'reference' | 'dragReference' | 'clear';
function kindOf(host: HTMLElement): Kind {
  if (host.matches(REFERENCE)) return host.matches(DRAG_REFERENCE) ? 'dragReference' : 'reference';
  if (host.matches(DIALOGS)) return 'dialog';
  if (host.matches(TOASTS)) return 'toast';
  if (host.matches(CTX_MENUS)) return 'menu';
  if (host.matches(PANELS)) return 'panel';
  if (host.matches(METAL)) return 'metal';
  if (host.matches('.ui-segmented__item')) return 'segment';
  if (host.matches('.ui-btn-group')) return 'group';
  return host.matches(TINTED) ? 'tinted' : 'clear';
}
const MATERIALS = {
  dialog: { tint: 0.68, blur: 10.25, optics: SHEET_OPTICS, swell: false, pull: false, except: PANEL_EXCEPT },
  toast: { tint: 0.64, blur: 10.25, optics: SHEET_OPTICS, swell: false, pull: false, slack: TOAST_SLACK, except: PANEL_EXCEPT },
  panel: { tint: 0.64, blur: 8.5, optics: PANEL_OPTICS, swell: false, pull: false, except: PANEL_EXCEPT },
  menu: { tint: 0.68, blur: 10.25, optics: MENU_OPTICS, swell: false, pull: false, except: PANEL_EXCEPT },
  metal: { tint: 0.38, optics: LENS_OPTICS, backdrop: '.ui-ai-input, .react-flow__node', pull: false },
  segment: { tint: 0.7, optics: LENS_OPTICS, swell: false, backdrop: '.ui-segmented' },
  group: { optics: CLEAR_OPTICS, swell: false, pull: false },
  tinted: { material: 'tinted' as const, optics: CONTROL_OPTICS },
  reference: { material: 'tinted', optics: CONTROL_OPTICS, pull: false },
  // Like a pressed slider, let the backdrop through. Never refract the floating copy or its caret.
  dragReference: {
    material: 'clear', tint: 0, optics: LENS_OPTICS, pull: false,
    except: `${CONTROL_EXCEPT}, .prompt-chip-drag-preview, .prompt-chip-drop-caret`,
  },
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
 * Loading the same URL with `new Image() + crossOrigin` collides with WebView2/Chromium's no-CORS
 * image cache from the page's own `<img>`, failing CORS. Read via `fetch` into a same-origin Blob
 * and decode into a 512 px offscreen canvas instead. Remote images are never fetched again.
 */
const COPY_EDGE = 512;
const COPY_LIMIT = 32;
type LocalCopy = { canvas: HTMLCanvasElement | null; failed: boolean; waiting: Set<() => void> };
const copies = new Map<string, LocalCopy>();
function drawScaledCopy(source: CanvasImageSource, width: number, height: number): HTMLCanvasElement | null {
  if (!(width > 0 && height > 0)) return null;
  const k = Math.min(1, COPY_EDGE / Math.max(width, height, 1));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * k));
  canvas.height = Math.max(1, Math.round(height * k));
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    ctx.getImageData(0, 0, 1, 1);
    return canvas;
  } catch {
    return null;
  }
}
async function loadLocalCopy(src: string): Promise<HTMLCanvasElement | null> {
  try {
    let response: Response;
    try {
      response = await fetch(src, { mode: 'cors', cache: 'no-store' });
    } catch {
      response = await fetch(src);
    }
    if (!response.ok) return null;
    const blob = await response.blob();
    if (typeof createImageBitmap === 'function') {
      const bitmap = await createImageBitmap(blob);
      try {
        return drawScaledCopy(bitmap, bitmap.width, bitmap.height);
      } finally {
        bitmap.close();
      }
    }
    const objectUrl = URL.createObjectURL(blob);
    try {
      return await new Promise<HTMLCanvasElement | null>((resolve) => {
        const image = new Image();
        image.decoding = 'async';
        image.onload = () => resolve(drawScaledCopy(image, image.naturalWidth, image.naturalHeight));
        image.onerror = () => resolve(null);
        image.src = objectUrl;
      });
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  } catch {
    return null;
  }
}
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
  const settle = (canvas: HTMLCanvasElement | null) => {
    copy.canvas = canvas;
    copy.failed = !canvas;
    const waiting = [...copy.waiting];
    copy.waiting.clear();
    if (canvas) waiting.forEach(notify => notify());
  };
  void loadLocalCopy(src).then(settle);
  return null;
}
type Track = { host: HTMLElement; key: string };
type Surface = {
  track?: Track; id: number; host: HTMLElement; layer: HTMLElement | null; panel: HTMLElement | null; kind?: Kind;
  /** A panel is shaded as tall as its shorter side. */
  rest?: number;
};
const restOf = (host: HTMLElement, kind: Kind) => (kind === 'panel' || kind === 'menu' ? Math.min(host.offsetWidth, host.offsetHeight) : undefined);

const PASS_LAYERS = '.react-flow__nodes, .react-flow__edges, .react-flow__viewport-portal, .canvas-shared-edge-layer, .canvas-edge-stroke-layer';

function dispatchMeasure(targets: HTMLElement[], stale = false) {
  for (const el of targets) {
    el.dispatchEvent(stale ? new CustomEvent('glass-measure', { detail: { stale: true } }) : new Event('glass-measure'));
  }
}

/**
 * Still glass over a moving canvas: a pan, a zoom or a dragged node changes what lies behind the
 * floating bars and shifts the CSS zoom of controls inside nodes. Ask each affected surface to
 * measure again (`glass-measure`); the glass repaints its picture at most every 120 ms while the
 * canvas moves (less often on a large canvas), and forces a crisp refresh once it rests.
 * A node selected or its toolbar shown calls `onNodeState`.
 */
function watchCanvas(targets: () => HTMLElement[], onNodeState: () => void) {
  let viewport: Element | null = null;
  let nodes: Element | null = null;
  let passed: Element[] = [];
  let culled: Element[] = [];
  let frame = 0;
  let rest = 0;
  let last = 0;
  const poke = (stale = false) => {
    if (!stale) frame = 0;
    last = performance.now();
    dispatchMeasure(targets(), stale);
  };
  const syncMarkers = () => {
    if (!viewport) return;
    const nextPassed: Element[] = [viewport, ...viewport.querySelectorAll(PASS_LAYERS)];
    for (const el of passed) if (!nextPassed.includes(el)) el.removeAttribute('data-glass-pass');
    for (const el of nextPassed) el.setAttribute('data-glass-pass', '');
    passed = nextPassed;
    const nextCulled = [...viewport.querySelectorAll('.react-flow__nodes')];
    for (const el of culled) if (!nextCulled.includes(el)) el.removeAttribute('data-glass-cull');
    for (const el of nextCulled) el.setAttribute('data-glass-cull', '');
    culled = nextCulled;
  };
  const moved = (records: MutationRecord[]) => {
    let move = false;
    let state = false;
    for (const { type, target, attributeName } of records) {
      if (type === 'childList') {
        if (target === viewport) syncMarkers();
        if (target === nodes || target.parentNode === nodes) move = true;
      } else if (attributeName === 'class') {
        // A node's own box (selected) or its toolbar shell (shown), or a preview image revealing once decoded.
        if (target.parentNode === nodes || (target as Element).classList?.contains('node-toolbar-shell')) state = true;
        if (target instanceof HTMLImageElement) move = true;
      } else if (target === viewport || target === nodes || target.parentNode === nodes) move = true;
    }
    if (state) onNodeState();
    if (!move) return;
    const count = nodes?.childElementCount ?? 0;
    const gap = count > 300 ? 280 : count > 120 ? 180 : 0;
    if (performance.now() - last >= gap) frame ||= requestAnimationFrame(() => poke(false));
    clearTimeout(rest);
    rest = window.setTimeout(() => poke(true), 160);
  };
  const observer = new MutationObserver(moved);
  const uncull = () => {
    passed.forEach(el => el.removeAttribute('data-glass-pass'));
    culled.forEach(el => el.removeAttribute('data-glass-cull'));
    passed = [];
    culled = [];
  };
  return {
    attach() {
      const next = document.querySelector('.react-flow__viewport');
      if (next === viewport) {
        if (viewport && (!nodes || !nodes.isConnected)) {
          nodes = viewport.querySelector('.react-flow__nodes');
          if (nodes) observer.observe(nodes, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] });
          syncMarkers();
        }
        return;
      }
      observer.disconnect();
      uncull();
      viewport = next;
      if (!next) return;
      observer.observe(next, { childList: true, attributes: true, attributeFilter: ['style'] });
      nodes = next.querySelector('.react-flow__nodes');
      if (nodes) observer.observe(nodes, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] });
      // Canvas containers have 0×0 or transformed boxes with overflow:visible children (data-glass-pass),
      // while .react-flow__nodes still culls off-screen nodes before reading computed styles (data-glass-cull).
      syncMarkers();
      clearTimeout(rest);
      rest = window.setTimeout(() => poke(true), 0);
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

// Undo snapshots and drag copies clone the editor's light DOM. Keep all renderer
// state in a non-clonable shadow tree and leave the original text and images slotted.
function referenceRoot(host: HTMLElement) {
  if (host.shadowRoot) return host.shadowRoot;
  const root = host.attachShadow({ mode: 'open' });
  root.append(document.createElement('slot'));
  return root;
}

function release({ host, layer, panel, kind }: Surface) {
  if (layer) {
    layer.remove();
    if (kind !== 'reference') delete host.dataset.liquidSurface;
  } else {
    delete host.dataset.glassHost;
    // The popup's effect cleanup can run a frame after React removes its canvas.
    if (host.matches(WORKFLOW_SELECT)) delete host.dataset.glassReady;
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
  let refreshFrame = 0;
  const allMeasureTargets = () => [...active.values()].flatMap(({ host, layer, track }) => (track ? [] : [layer ?? host]));
  const canvasTargets = () => [...active.values()].flatMap(({ host, layer, kind, track }) => {
    if (track) return [];
    if (layer && (kind === 'panel' || kind === 'menu' || kind === 'dialog' || kind === 'toast')) return [layer];
    return host.closest('.react-flow__viewport') ? [layer ?? host] : [];
  });
  const refreshAll = () => {
    refreshFrame ||= requestAnimationFrame(() => {
      refreshFrame = 0;
      dispatchMeasure(allMeasureTargets(), true);
    });
  };
  const canvas = watchCanvas(canvasTargets, () => schedule());
  // Node toolbars show under CSS :hover: a pointer that enters another node re-checks them.
  let hoveredNode: Element | null = null;
  let hoveredControl: HTMLElement | null = null;
  const onPointerOver = (event: PointerEvent) => {
    const target = event.target instanceof Element ? event.target : null;
    const control = target?.closest<HTMLElement>(`${REFERENCE}, ${WORKFLOW_SELECT}`) ?? null;
    const node = target?.closest('.react-flow__node') ?? null;
    if (node === hoveredNode && control === hoveredControl) return;
    hoveredNode = node;
    hoveredControl = control;
    schedule();
  };
  const onFocusChange = (event: FocusEvent) => {
    if (event.target instanceof Element && event.target.matches(WORKFLOW_SELECT)) schedule();
  };
  document.addEventListener('pointerover', onPointerOver, { capture: true, passive: true });
  document.addEventListener('focusin', onFocusChange, true);
  document.addEventListener('focusout', onFocusChange, true);

  function sync() {
    frame = 0;
    selectionWatcher.disconnect();
    dialogWatcher.disconnect();
    const editing = new Set<HTMLElement>();
    const candidates = [...visible].filter(host => {
      // The canvas stays mounted behind the workbench. IntersectionObserver still reports its boxes.
      if (!host.isConnected || host.matches(STATIC)
        || host.closest('[data-glass-skip], .app-canvas-viewport[aria-hidden="true"]')) return false;
      // Only the dragged chip itself, never references inside a cloned workflow field.
      if (host.closest('.prompt-chip-drag-preview')) return host.matches(DRAG_REFERENCE);
      if (host.closest('[contenteditable="true"]')) {
        if (!host.matches(REFERENCE) || host.contentEditable !== 'false') return false;
        editing.add(host);
      }
      if (host.matches(SHEETS)) return canHoldSheet(host);
      if (host.matches(PANELS)) return canHoldPanel(host);
      if (host.parentElement?.closest(NO_INNER_GLASS)) return false;
      if (!host.matches(TRACK_ITEM) && host.parentElement?.closest(DIALOGS)) return false;
      if (host.matches(TRACK_ITEM)) {
        // Some segmented controls express selection only through their class.
        // Watch just the visible items, never every class mutation on the canvas.
        selectionWatcher.observe(host, { attributeFilter: ['class'] });
        if (!host.classList.contains('is-active')) return false;
      }
      return !host.matches(':empty') && host.offsetWidth > 0 && host.offsetHeight > 0;
    });
    const rank = (host: HTMLElement) => {
      if (host.matches(DRAG_REFERENCE)) return 9;
      if (host.matches(SHEETS)) return 8;
      // A model list stays connected during the reverse stretch, after aria-expanded resets.
      if (host.matches('[data-liquid-select][aria-haspopup="menu"]')
        && (host.getAttribute('aria-expanded') === 'true' || active.get(host)?.panel?.isConnected)) return 7;
      // Canvas bars still intersect behind the workflow panel. Keep its visible selects
      // ahead of them and retain the popup lens through the closing animation.
      if (host.matches(WORKFLOW_SELECT)) {
        if (host.getAttribute('aria-expanded') === 'true' || active.get(host)?.panel?.isConnected) return 7;
        return host === hoveredControl || host === document.activeElement ? 6 : 5;
      }
      return host.matches(`${BARS}, ${CTX_MENUS}`) ? 4 : host.matches(NODE_BAR) ? 3
        : host.matches('[data-liquid-select][aria-expanded="true"]') ? 2
        : host === hoveredControl || host.matches(WORKBENCH_ACTIONS) ? 1.5
        : host.matches(PRIORITY) ? 1 : editing.has(host) ? 0.5 : host.matches(REFERENCE) ? -1 : 0;
    };
    const ranked = candidates.map(host => ({ host, priority: rank(host) }));
    ranked.sort((a, b) => b.priority - a.priority);
    let nodeBars = 0;
    const selected = new Set<HTMLElement>();
    for (const { host } of ranked) {
      if (host.matches(NODE_BAR) && ++nodeBars > MAX_NODE_BARS) continue;
      selected.add(host);
      if (selected.size === MAX_SURFACES) break;
    }
    let changed = false;
    let overlayClosed = false;
    for (const [host, surface] of active) {
      if (!selected.has(host)) {
        if (surface.kind === 'dialog' || surface.kind === 'toast' || surface.kind === 'panel' || surface.kind === 'menu') overlayClosed = true;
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
        // The disposable drag copy is outside the editor. Its layer can expose readiness to CSS.
        const container = kind === 'reference' ? referenceRoot(host) : host;
        if (current?.layer) {
          if (current.layer.parentNode !== container) container.append(current.layer);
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
        if (kind === 'reference') layer.part.add('liquid-reference');
        else host.dataset.liquidSurface = '';
        container.append(layer);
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
    if (canvasTargets().length) canvas.attach();
    else canvas.detach();
    if (overlayClosed) refreshAll();
    if (changed) update([...active.values()]);
  }
  const schedule = () => { frame ||= requestAnimationFrame(sync); };
  const selectionWatcher = new MutationObserver(schedule);
  let dialogFrame = 0;
  let dialogRest = 0;
  const pokeDialogs = (stale = false) => {
    if (!stale) dialogFrame = 0;
    const targets: HTMLElement[] = [];
    for (const surface of active.values()) {
      if (surface.kind === 'dialog' && surface.layer) targets.push(surface.layer);
    }
    dispatchMeasure(targets, stale);
  };
  const dialogWatcher = new MutationObserver(() => {
    dialogFrame ||= requestAnimationFrame(() => pokeDialogs(false));
    clearTimeout(dialogRest);
    dialogRest = window.setTimeout(() => pokeDialogs(true), 160);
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
    // The fixed preview is already under the pointer. Don't wait for an intersection round trip.
    if (host.matches(DRAG_REFERENCE)) {
      visible.add(host);
      schedule();
    }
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
        if (node.matches('[role="dialog"], .fixed, [data-liquid-menu]') || node.querySelector('[role="dialog"]')) refreshAll();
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
    document.removeEventListener('focusin', onFocusChange, true);
    document.removeEventListener('focusout', onFocusChange, true);
    cancelAnimationFrame(frame);
    cancelAnimationFrame(refreshFrame);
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
    const sx = box.offsetWidth > 1 && Math.abs(br.width - box.offsetWidth) > 1 ? br.width / box.offsetWidth : 1;
    const sy = box.offsetHeight > 1 && Math.abs(br.height - box.offsetHeight) > 1 ? br.height / box.offsetHeight : 1;
    const localW = tr.width / sx;
    const localH = tr.height / sy;

    const overlay = document.createElement('span');
    overlay.className = 'ui-glass-swap';
    overlay.setAttribute('aria-hidden', 'true');
    overlay.dataset.glassSwap = '';
    const clipped = localW > box.offsetWidth + 1;
    overlay.style.left = clipped ? '0px' : `${(tr.left - br.left) / sx}px`;
    overlay.style.top = `${(tr.top - br.top) / sy}px`;
    overlay.style.width = clipped ? '100%' : `${Math.ceil(localW) + 2}px`;
    overlay.style.height = `${Math.ceil(localH)}px`;
    overlay.style.lineHeight = `${Math.ceil(localH)}px`;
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
        const material = kind === 'tinted' && host.matches(WORKBENCH_TOGGLES) ? ACTIVE_TOGGLE_GLASS : MATERIALS[kind];
        return createPortal(
          <GlassLayer
            trigger={kind === 'reference' ? host : '[data-liquid-surface]'}
            dragPreview={kind === 'dragReference' ? host.parentElement ?? undefined : undefined}
            except={CONTROL_EXCEPT} restHeight={rest} {...material}
          />,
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
  // A hot update can keep the old observer and its control selectors alive. Rebuild only the glass layers.
  return enabled ? <GlassSurfaces key={import.meta.env.DEV ? import.meta.url : undefined} /> : null;
}
