import { useLayoutEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react';
import { PLAIN_GLASS_SCOPE } from '../../services/appearance/liquidGlassMode';
import {
  GOOEY, HOVER_SCALE, LIST_OUT, PRESS_SCALE, PULL, QUICK, REWIND_RATE, SETTLE, SPRINGS,
  clamp, groupedStep, maxTriggerScale, rewindFrame, rewindStart, smooth, stepPullSprings, stepSpring,
  stepStretch, stretchPanel, stretchPull, type StretchFrame, type TriggerPull,
} from '../../vendor/liquid-glass/popup-motion';

let reduced: MediaQueryList | undefined;

export function selectMotionAllowed() {
  const { dataset } = document.documentElement;
  reduced ??= window.matchMedia?.('(prefers-reduced-motion: reduce)');
  return dataset.appearanceMotion !== 'reduced' && dataset.performanceMode === undefined
    && !reduced?.matches;
}

/** As in GlassSwap, animate a visual copy and leave the accessible label intact. */
export function animateSelectLabel(label: HTMLElement) {
  const text = label.textContent;
  if (!text || text.length > 48 || label.childElementCount || !selectMotionAllowed()) return;
  const overlay = document.createElement('span');
  overlay.className = 'ui-select__swap';
  overlay.setAttribute('aria-hidden', 'true');
  Array.from(text).forEach((char, index) => {
    const letter = document.createElement('span');
    letter.dataset.char = char;
    letter.style.animationDelay = `${index * 10}ms`;
    overlay.append(letter);
  });
  label.append(overlay);
  const timer = window.setTimeout(() => overlay.remove(), 260 + text.length * 10);
  return () => {
    window.clearTimeout(timer);
    overlay.remove();
  };
}

/** Only created on pointer interaction. Never move the positioning anchor. */
export function createTriggerMotion(button: HTMLButtonElement, anchor: HTMLElement, initiallyOpen: boolean) {
  const grow = { x: 1, v: 0 };
  const pull: TriggerPull = { x: { x: 0, v: 0 }, y: { x: 0, v: 0 }, driftX: 0, driftY: 0, by: null };
  let visible = initiallyOpen;
  let raf = 0;
  let last = 0;
  let greet = 0;
  let held: AbortController | undefined;

  function rest() {
    cancelAnimationFrame(raf);
    raf = last = greet = grow.v = 0;
    grow.x = 1;
    pull.x.x = pull.x.v = pull.y.x = pull.y.v = pull.driftX = pull.driftY = 0;
    pull.by = null;
    held?.abort();
    held = undefined;
    button.style.removeProperty('--select-translate');
    button.style.removeProperty('--select-scale');
  }
  function center() {
    const r = anchor.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }
  function tick(now: number) {
    if (visible || !selectMotionAllowed()) return rest();
    const dt = last ? clamp((now - last) / 1000, 0, 1 / 30) : 1 / 60;
    const w = Math.max(button.offsetWidth, 1);
    const h = Math.max(button.offsetHeight, 1);
    const hover = greet > now || button.matches(':hover');
    const target = pull.by ? PRESS_SCALE : hover ? HOVER_SCALE : 1;
    const growing = stepSpring(grow, Math.min(target, maxTriggerScale(w)), SPRINGS.press, dt);
    const { sx, sy, moving } = stepPullSprings(pull, w, h, pull.by ? center() : null, dt);
    button.style.setProperty('--select-translate', `${pull.x.x}px ${pull.y.x}px`);
    button.style.setProperty('--select-scale', `${grow.x * sx} ${grow.x * sy}`);
    last = now;
    if (moving || growing || greet > now) raf = requestAnimationFrame(tick);
    else if (!hover) rest();
    else raf = last = 0;
  }
  function wake() {
    if (!visible && !raf && selectMotionAllowed()) raf = requestAnimationFrame(tick);
  }
  function press(e: PointerEvent) {
    if (visible || e.button !== 0 || !PULL.on || !selectMotionAllowed()) return;
    const { x, y } = center();
    const by = { id: e.pointerId, x: e.clientX, y: e.clientY, nowX: e.clientX, nowY: e.clientY,
      cx: x, cy: y, lastX: x, lastY: y, size: Math.max(button.offsetWidth, button.offsetHeight) };
    pull.by = by;
    held?.abort();
    held = new AbortController();
    const options = { capture: true, signal: held.signal };
    const release = (event: Event) => {
      if ('pointerId' in event && event.pointerId !== by.id) return;
      held?.abort();
      pull.by = null;
      wake();
    };
    window.addEventListener('pointermove', event => {
      if (event.pointerId !== by.id) return;
      by.nowX = event.clientX;
      by.nowY = event.clientY;
    }, options);
    window.addEventListener('pointercancel', release, options);
    window.addEventListener('pointerup', release, options);
    // An input losing focus on pointerdown isn't a window blur.
    window.addEventListener('blur', release, { signal: held.signal });
    wake();
  }
  return {
    wake,
    press,
    toggle(next: boolean, keyboard: boolean) {
      if (visible === next) return;
      visible = next;
      rest();
      if (!next && !keyboard) {
        greet = performance.now() + SETTLE * 1000;
        wake();
      }
    },
    dispose: rest,
  };
}

function usesGlass(el: HTMLElement) {
  return document.documentElement.dataset.liquidGlass === 'on' && !el.closest(PLAIN_GLASS_SCOPE);
}

/** The model menu can outlive the open state of its owner during the return trip. */
export function useModelTriggerMotion(disabled: boolean, label?: string) {
  const labelRef = useRef<HTMLSpanElement>(null);
  const previous = useRef(label);
  useLayoutEffect(() => {
    const changed = previous.current !== label;
    previous.current = label;
    const el = labelRef.current;
    if (!changed || !el || usesGlass(el)) return;
    return animateSelectLabel(el);
  }, [label]);
  const motion = useRef<{ keyboard: boolean; trigger?: ReturnType<typeof createTriggerMotion> }>({ keyboard: false });
  useLayoutEffect(() => {
    const state = motion.current;
    return () => {
      state.trigger?.dispose();
      state.trigger = undefined;
    };
  }, [disabled]);
  function pointer(button: HTMLButtonElement) {
    if (disabled || button.getAttribute('aria-expanded') === 'true' || !selectMotionAllowed()) return;
    if (usesGlass(button)) return;
    return motion.current.trigger ??= createTriggerMotion(button, button.parentElement ?? button, false);
  }
  return {
    motion,
    labelRef,
    handlers: {
      onPointerEnter: (event: ReactPointerEvent<HTMLButtonElement>) => pointer(event.currentTarget)?.wake(),
      onPointerLeave: () => motion.current.trigger?.wake(),
      onPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => {
        motion.current.keyboard = false;
        pointer(event.currentTarget)?.press(event.nativeEvent);
      },
      onKeyDownCapture: () => { motion.current.keyboard = true; },
    },
  };
}

// Draw the near edge in trigger-relative coordinates. A single contour avoids
// a horizontal seam where the bridge meets the menu. Mirror it for upward menus.
function outline(panel: ReturnType<typeof stretchPanel>, anchorX: number, anchorY: number,
  cx: number, cy: number, triggerWidth: number) {
  const { hx, hy, r, k, neck } = panel.blob;
  const left = cx - hx;
  const right = cx + hx;
  const top = cy - hy;
  const bottom = cy + hy;
  const strength = smooth(0, k, k - 2 * Math.max(0, top - anchorY));
  const span = Math.min(neck.w, triggerWidth * 0.46, hx - r) * strength;
  const x = clamp(anchorX, left + r + span, right - r - span);
  let d = `M${left + r} ${top}`;
  if (panel.joined && span > 0 && top > anchorY) {
    const edge = anchorY - 1;
    const throat = span * 0.62;
    const mid = (edge + top) / 2;
    d += ` H${x - span} C${x - throat} ${top} ${x - throat} ${mid} ${x - span} ${edge}`
      + ` H${x + span} C${x + throat} ${mid} ${x + throat} ${top} ${x + span} ${top}`;
  }
  const arc = `A${r} ${r} 0 0 1`;
  return d + ` H${right - r} ${arc} ${right} ${top + r} V${bottom - r} ${arc} ${right - r} ${bottom}`
    + ` H${left + r} ${arc} ${left} ${bottom - r} V${top + r} ${arc} ${left + r} ${top}Z`;
}

/** Ordinary paint only. The list keeps its final layout, focus and scroll offset throughout. */
export function createSelectMotion(anchor: HTMLElement, menu: HTMLElement, path: SVGPathElement,
  onExit: () => void, modelAnchor?: () => DOMRect) {
  const open = { x: 0, v: 0 };
  const bridge = { x: 0, v: 0 };
  const recoil = { x: 0, v: 0 };
  const flags = { pushed: false, wasJoined: false, snapped: false };
  const frames: StretchFrame[] = [{ t: 0, open: 0, bridge: 0, rc: 0, reveal: 0, snapped: false }];
  const trigger = modelAnchor ? anchor : anchor.firstElementChild as HTMLElement;
  const radius = parseFloat(getComputedStyle(menu).borderTopLeftRadius) || 0;
  const slots = modelAnchor
    ? Math.min(3, menu.querySelectorAll('[role=menuitem], [data-glass-item]').length)
    : Math.min(7, menu.querySelectorAll('[role=option]').length);
  const shown = slots * GOOEY.itemsGap + GOOEY.itemsFade;
  let joined = false;
  let reveal = 0;
  let out = 0;
  let time = 0;
  let last = 0;
  let raf = 0;
  let opening = false;

  function clear() {
    cancelAnimationFrame(raf);
    delete menu.dataset.selectMoving;
    trigger.style.removeProperty('--select-pull');
    trigger.style.removeProperty('--select-squeeze');
  }

  function paint(c: DOMRect) {
    const a = modelAnchor ? modelAnchor() : anchor.getBoundingClientRect();
    if (!a.width || !a.height || !c.width || !c.height) return;
    const dir = c.top < a.top ? -1 : 1;
    const b = clamp(bridge.x, 0, 1.1);
    const rc = Math.round(recoil.x * 128) / 128;
    const pull = stretchPull(open.x, b, rc);
    const body = { cx: a.left + a.width / 2, cy: a.top + a.height / 2 + dir * pull.sag, hy: a.height / 2 + pull.dy };
    const scale = c.width / menu.offsetWidth;
    const sag = dir * pull.sag * anchor.offsetHeight / a.height;
    const panel = stretchPanel(a, c, body, dir, open.x, b, rc, radius * scale, !!modelAnchor);
    joined = panel.joined;
    const { x, y, hx, hy, r } = panel.blob;
    const cx = body.cx + x - c.left;
    const cy = body.cy + y - c.top;
    const origin = dir < 0 ? c.height : 0;
    const anchorY = dir * (body.cy - c.top - origin) + body.hy;
    path.setAttribute('transform', `scale(${1 / scale}) translate(0 ${origin}) scale(1 ${dir})`);
    path.setAttribute('d', outline(panel, body.cx - c.left, anchorY, cx, dir * (cy - origin), a.width));
    const px = (v: number) => `${v / scale}px`;
    menu.style.setProperty('--select-bounds', [cy - hy, c.width - cx - hx, c.height - cy - hy, cx - hx].map(px).join(' '));
    menu.style.setProperty('--select-radius', px(r));
    menu.style.setProperty('--select-shadow', String(panel.out));
    menu.style.setProperty('--glass-items', reveal.toFixed(3));
    menu.style.setProperty('--glass-out', out.toFixed(3));
    trigger.style.setProperty('--select-pull', `0 ${sag}px`);
    trigger.style.setProperty('--select-squeeze', `${1 + 2 * pull.dx / a.width} ${1 + 2 * pull.dy / a.height}`);
  }

  function tick(now: number) {
    const bounds = menu.getBoundingClientRect();
    const delta = (last ? clamp((now - last) / 1000, 0, 1 / 30) : 1 / 60)
      * (opening ? QUICK.stretch.open : QUICK.stretch.close);
    const dt = modelAnchor ? groupedStep(delta, opening, open.x, bounds.height) : delta;
    last = now;
    if (!selectMotionAllowed()) {
      clear();
      if (!opening) onExit();
      return;
    }
    if (opening) {
      stepStretch(open, bridge, recoil, flags, 1, true, joined, dt);
      time += dt;
      if (open.x > GOOEY.itemsAt) reveal += dt;
      out = 1;
      frames.push({ t: time, open: open.x, bridge: bridge.x, rc: recoil.x, reveal, snapped: flags.snapped });
      if (reveal >= shown && open.x >= 0.995 && bridge.x <= 0.02) {
        clear();
        return;
      }
    } else {
      time -= dt * REWIND_RATE;
      if (time <= 0) {
        clear();
        onExit();
        return;
      }
      const frame = rewindFrame(frames, time, open, bridge, recoil);
      reveal = frame.reveal;
      flags.snapped = frame.f0.snapped;
      flags.wasJoined = joined;
      out = Math.max(0, out - dt / LIST_OUT);
    }
    paint(bounds);
    raf = requestAnimationFrame(tick);
  }

  menu.style.setProperty('--glass-gap', String(GOOEY.itemsGap));
  menu.style.setProperty('--glass-fade', String(GOOEY.itemsFade));
  return {
    play(expanded: boolean) {
      cancelAnimationFrame(raf);
      if (expanded) {
        // Reopening during rewind must resume at the current shape.
        while (frames.length > 1 && frames[frames.length - 1].t > time) frames.pop();
        flags.pushed = open.x > 0.02;
      } else {
        time = rewindStart(frames, slots);
      }
      opening = expanded;
      last = 0;
      menu.dataset.selectMoving = '';
      tick(performance.now());
    },
    dispose: clear,
  };
}
