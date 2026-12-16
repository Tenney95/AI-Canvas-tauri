import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { PLAIN_GLASS_SCOPE } from '../../services/appearance/liquidGlassMode';
import { getGlassEngine } from '../../vendor/liquid-glass/engine';
import { drawTrack, roundRect, scaleOptics } from '../../vendor/liquid-glass/controls/draw';
import { PRESS, pressedLens, saturate, sliderOptics, stepSpring, type Spring } from '../../vendor/liquid-glass/controls/physics';
import type { GlassTokens } from '../../vendor/liquid-glass/controls/tokens';
import { useGlassCanvas } from '../../vendor/liquid-glass/controls/useGlassCanvas';

const MAX_CONTROLS = 24;
const CONTROL_SELECTOR = [
  '.ui-switch',
  'input.ui-checkbox',
  'input.ui-radio',
  'input[type="range"]:not([data-native-range])',
].join(', ');

/** Resolve a CSS custom property on `el` to an rgb() string usable in Canvas2D, or fallback. */
function resolveCssColor(el: Element, prop: string, fallback: string): string {
  const raw = getComputedStyle(el).getPropertyValue(prop).trim();
  if (!raw) return fallback;
  const rgba = getGlassEngine()?.resolveColor(raw);
  if (!rgba || rgba[3] < 0.02) return fallback;
  return `rgb(${Math.round(rgba[0] * 255)} ${Math.round(rgba[1] * 255)} ${Math.round(rgba[2] * 255)} / ${rgba[3].toFixed(3)})`;
}

// ── Switch (upstream Switch.tsx physics & proportions) ────────────────────────────────────────────

const SW_TRACK_H = 60;
const SW_KNOB_H = 51;
const SW_PAD = (SW_TRACK_H - SW_KNOB_H) / 2;
const SW_MARGIN = { x: 60, top: 50, bottom: 130 };
const SW_LENS_SCALE = 1.55;
const SW_REFRACTION = 26;
const SW_BOUNCE = 0.3;
const SW_FLICK = { speed: 0.11, window: 80 };

function isSwitchOn(host: HTMLElement, trigger: HTMLElement) {
  return trigger.getAttribute('aria-checked') === 'true'
    || host.getAttribute('aria-checked') === 'true'
    || host.classList.contains('is-on');
}

function isSwitchDisabled(host: HTMLElement, trigger: HTMLElement) {
  return trigger.matches(':disabled, [aria-disabled="true"]')
    || host.matches(':disabled, [aria-disabled="true"]');
}

function GlassSwitchOverlay({ host, trigger }: { host: HTMLElement; trigger: HTMLElement }) {
  const [size, setSize] = useState(() => ({
    w: host.offsetWidth || 38,
    h: host.offsetHeight || 22,
  }));

  const unit = Math.max(size.h, 14) / SW_TRACK_H;
  const trackW = Math.max(size.w / unit, 96);
  const knobW = Math.min(81, trackW * 0.59);
  const travel = Math.max(6, trackW - knobW - SW_PAD * 2);

  const sim = useRef({
    on: isSwitchOn(host, trigger),
    pos: { x: isSwitchOn(host, trigger) ? 1 : 0, v: 0 } as Spring,
    press: { x: 0, v: 0 } as Spring,
    pressed: false,
    dragPos: null as number | null,
  });

  const { canvasRef, invalidate } = useGlassCanvas({
    width: (trackW + SW_MARGIN.x * 2) * unit,
    height: (SW_TRACK_H + SW_MARGIN.top + SW_MARGIN.bottom) * unit,
    unit,
    cursorLight: true,
    step(dt, reduced) {
      const s = sim.current;
      const target = s.dragPos ?? (s.on ? 1 : 0);
      if (reduced) {
        s.pos = { x: target, v: 0 };
        s.press = { x: s.pressed ? 1 : 0, v: 0 };
        return false;
      }
      const travelling = s.dragPos === null && Math.abs(s.pos.x - target) > 0.08;
      const a = s.dragPos !== null
        ? stepSpring(s.pos, target, 40, 1, dt)
        : stepSpring(s.pos, target, 15, 1 - SW_BOUNCE, dt);
      const b = stepSpring(s.press, s.pressed || travelling ? 1 : 0, PRESS.omega, PRESS.zeta, dt);
      return a || b;
    },
    draw(bg, _fg, tokens) {
      const s = sim.current;
      const accent = resolveCssColor(host, '--lg-focus', tokens.accent);
      drawTrack(bg, {
        x: SW_MARGIN.x * unit,
        y: (SW_MARGIN.top + SW_TRACK_H / 2) * unit,
        length: trackW * unit,
        height: SW_TRACK_H * unit,
        fillEnd: (SW_MARGIN.x + trackW) * unit,
        track: tokens.track,
        accent,
        fillOpacity: saturate(s.pos.x),
      });
      const k = (SW_KNOB_H * SW_LENS_SCALE) / 120;
      const o = { ...scaleOptics(sliderOptics, k), refraction: SW_REFRACTION, cornerRadius: 999 };
      const lens = pressedLens(
        s.press.x,
        { w: knobW, h: SW_KNOB_H },
        { w: knobW * SW_LENS_SCALE, h: SW_KNOB_H * SW_LENS_SCALE },
        1,
        o,
      );
      return {
        ...lens,
        x: SW_MARGIN.x + SW_PAD + knobW / 2 + s.pos.x * travel,
        y: SW_MARGIN.top + SW_TRACK_H / 2,
        stretchX: 1,
        stretchY: 1,
        shiftX: 0,
        frostCenter: '#ffffff',
        frostEdge: '#e9ebef',
      };
    },
  });

  useEffect(() => {
    const syncState = () => {
      const next = isSwitchOn(host, trigger);
      if (sim.current.on !== next) {
        sim.current.on = next;
        invalidate();
      }
    };
    syncState();
    const mo = new MutationObserver(syncState);
    mo.observe(trigger, { attributes: true, attributeFilter: ['aria-checked', 'class', 'disabled', 'aria-disabled'] });
    if (host !== trigger) {
      mo.observe(host, { attributes: true, attributeFilter: ['aria-checked', 'class'] });
    }
    const ro = new ResizeObserver(() => {
      const w = host.offsetWidth;
      const h = host.offsetHeight;
      if (w > 0 && h > 0) setSize(prev => (prev.w === w && prev.h === h ? prev : { w, h }));
    });
    ro.observe(host);

    type DragState = {
      id: number;
      startX: number;
      startPos: number;
      moved: boolean;
      trail: { x: number; t: number }[];
    };
    let drag: DragState | null = null;
    let suppressNextClick = false;
    let suppressTimer = 0;

    const clearSuppress = () => {
      suppressNextClick = false;
      clearTimeout(suppressTimer);
    };
    const localX = (e: PointerEvent) => e.clientX - host.getBoundingClientRect().left;

    const onDown = (e: PointerEvent) => {
      if (isSwitchDisabled(host, trigger) || e.button !== 0 || drag) return;
      sim.current.pressed = true;
      const x = localX(e);
      drag = { id: e.pointerId, startX: x, startPos: isSwitchOn(host, trigger) ? 1 : 0, moved: false, trail: [{ x, t: e.timeStamp }] };
      try { trigger.setPointerCapture(e.pointerId); } catch { /* synthetic event */ }
      invalidate();
    };
    const onMove = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.id) return;
      const x = localX(e);
      drag.trail.push({ x, t: e.timeStamp });
      const cutoff = e.timeStamp - SW_FLICK.window;
      while (drag.trail.length > 2 && drag.trail[1].t < cutoff) drag.trail.shift();
      const dx = x - drag.startX;
      if (Math.abs(dx) > 4) {
        drag.moved = true;
        const span = Math.max(8, travel * unit);
        sim.current.dragPos = saturate(drag.startPos + dx / span);
        invalidate();
      }
    };
    const onUp = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.id) return;
      const d = drag;
      drag = null;
      const moved = d.moved;
      const lastPos = sim.current.dragPos ?? d.startPos;
      sim.current.pressed = false;
      sim.current.dragPos = null;
      if (moved && e.type === 'pointerup') {
        const first = d.trail[0];
        const last = d.trail[d.trail.length - 1];
        const dt = Math.max(1, last.t - first.t);
        const speed = (last.x - first.x) / dt;
        const want = Math.abs(speed) >= SW_FLICK.speed ? speed > 0 : lastPos >= 0.5;
        const current = isSwitchOn(host, trigger);
        if (want === current) {
          suppressNextClick = true;
          suppressTimer = window.setTimeout(clearSuppress, 60);
        } else {
          const rect = trigger.getBoundingClientRect();
          const inside = e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom;
          if (!inside) trigger.click();
        }
      }
      invalidate();
    };
    const onClickCapture = (e: MouseEvent) => {
      if (!suppressNextClick) return;
      clearSuppress();
      e.preventDefault();
      e.stopImmediatePropagation();
    };

    trigger.addEventListener('pointerdown', onDown);
    trigger.addEventListener('pointermove', onMove);
    trigger.addEventListener('pointerup', onUp);
    trigger.addEventListener('pointercancel', onUp);
    trigger.addEventListener('click', onClickCapture, true);
    return () => {
      clearSuppress();
      mo.disconnect();
      ro.disconnect();
      trigger.removeEventListener('pointerdown', onDown);
      trigger.removeEventListener('pointermove', onMove);
      trigger.removeEventListener('pointerup', onUp);
      trigger.removeEventListener('pointercancel', onUp);
      trigger.removeEventListener('click', onClickCapture, true);
    };
  }, [host, trigger, travel, unit, invalidate]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="ui-glass-control-canvas"
      style={{
        left: -SW_MARGIN.x * unit,
        top: -SW_MARGIN.top * unit,
        width: (trackW + SW_MARGIN.x * 2) * unit,
        height: (SW_TRACK_H + SW_MARGIN.top + SW_MARGIN.bottom) * unit,
      }}
    />
  );
}

// ── Checkbox & Radio (upstream Checkbox.tsx useGlassCap) ──────────────────────────────────────────

const CAP_BOX = 100;
const CAP_MARGIN = { x: 40, top: 40, bottom: 120 };
const CAP_OVERHANG = 1.2;
const CAP_REST_BEND = 0.55;
const CAP_SWELL = 1.22;

function drawCheckMark(ctx: CanvasRenderingContext2D, progress: number, cx: number, cy: number, b: number, stroke: string) {
  if (progress <= 0.02) return;
  const pts = [
    [-0.27, 0.02],
    [-0.08, 0.2],
    [0.29, -0.2],
  ].map(([px, py]) => [cx + px * b, cy + py * b]);
  const l1 = Math.hypot(pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]);
  const l2 = Math.hypot(pts[2][0] - pts[1][0], pts[2][1] - pts[1][1]);
  const total = l1 + l2;
  const drawn = total * progress;
  ctx.save();
  ctx.strokeStyle = stroke;
  ctx.lineWidth = Math.max(1.5, b * 0.13);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  if (drawn <= l1) {
    const t = drawn / Math.max(l1, 1e-4);
    ctx.lineTo(pts[0][0] + (pts[1][0] - pts[0][0]) * t, pts[0][1] + (pts[1][1] - pts[0][1]) * t);
  } else {
    ctx.lineTo(pts[1][0], pts[1][1]);
    const t = Math.min(1, (drawn - l1) / Math.max(l2, 1e-4));
    ctx.lineTo(pts[1][0] + (pts[2][0] - pts[1][0]) * t, pts[1][1] + (pts[2][1] - pts[1][1]) * t);
  }
  ctx.stroke();
  ctx.restore();
}

function drawRadioDot(ctx: CanvasRenderingContext2D, progress: number, cx: number, cy: number, b: number, fill: string) {
  if (progress <= 0.02) return;
  ctx.save();
  ctx.fillStyle = fill;
  ctx.beginPath();
  ctx.arc(cx, cy, b * 0.22 * progress, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function GlassCapOverlay({ input, label, radio }: { input: HTMLInputElement; label: HTMLElement; radio: boolean }) {
  const [box, setBox] = useState(() => {
    const w = parseFloat(getComputedStyle(label, '::before').width);
    return Number.isFinite(w) && w >= 12 ? w : 16;
  });
  const unit = box / CAP_BOX;
  const radius = radio ? CAP_BOX / 2 : 30;
  const sim = useRef({
    on: input.checked,
    pressed: false,
    fill: { x: input.checked ? 1 : 0, v: 0 } as Spring,
    press: { x: 0, v: 0 } as Spring,
  });

  const width = (CAP_BOX + CAP_MARGIN.x * 2) * unit;
  const height = (CAP_BOX + CAP_MARGIN.top + CAP_MARGIN.bottom) * unit;

  const { canvasRef, invalidate } = useGlassCanvas({
    width,
    height,
    unit,
    cursorLight: true,
    step(dt, reduced) {
      const s = sim.current;
      if (reduced) {
        s.fill = { x: s.on ? 1 : 0, v: 0 };
        s.press = { x: s.pressed ? 1 : 0, v: 0 };
        return false;
      }
      const a = stepSpring(s.fill, s.on ? 1 : 0, 18, 1, dt);
      const b = stepSpring(s.press, s.pressed ? 1 : 0, PRESS.omega, PRESS.zeta, dt);
      return a || b;
    },
    draw(bg, _fg, tokens: GlassTokens) {
      const s = sim.current;
      const x = CAP_MARGIN.x * unit;
      const y = CAP_MARGIN.top * unit;
      const r = (radius / CAP_BOX) * box;
      roundRect(bg, x, y, box, box, r);
      bg.fillStyle = tokens.well;
      bg.fill();
      const p = saturate(s.fill.x);
      if (p > 0) {
        const accent = resolveCssColor(label, '--lg-focus', tokens.accent);
        const contrast = resolveCssColor(label, '--brand-contrast', '#ffffff');
        bg.save();
        bg.globalAlpha = p;
        roundRect(bg, x, y, box, box, r);
        bg.fillStyle = accent;
        bg.fill();
        if (radio) drawRadioDot(bg, p, x + box / 2, y + box / 2, box, contrast);
        else drawCheckMark(bg, p, x + box / 2, y + box / 2, box, contrast);
        bg.restore();
      }
      const scaled = scaleOptics(sliderOptics, (CAP_BOX * CAP_OVERHANG * CAP_SWELL) / 120);
      const o = { ...scaled, restRefraction: scaled.refraction * CAP_REST_BEND, cornerRadius: radius * CAP_OVERHANG * CAP_SWELL };
      const lens = pressedLens(
        s.press.x,
        { w: CAP_BOX * CAP_OVERHANG, h: CAP_BOX * CAP_OVERHANG },
        { w: CAP_BOX * CAP_OVERHANG * CAP_SWELL, h: CAP_BOX * CAP_OVERHANG * CAP_SWELL },
        0,
        o,
      );
      lens.radius = radius * (lens.hy / (CAP_BOX / 2));
      return { ...lens, x: CAP_MARGIN.x + CAP_BOX / 2, y: CAP_MARGIN.top + CAP_BOX / 2, stretchX: 1, stretchY: 1, shiftX: 0 };
    },
  });

  useEffect(() => {
    const sync = () => {
      const next = input.checked;
      if (sim.current.on !== next) {
        sim.current.on = next;
        invalidate();
      }
    };
    sync();
    const onDown = (e: PointerEvent) => {
      if (input.disabled || e.button !== 0) return;
      sim.current.pressed = true;
      invalidate();
    };
    const onUp = () => {
      if (!sim.current.pressed) return;
      sim.current.pressed = false;
      invalidate();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== ' ' || input.disabled) return;
      sim.current.pressed = true;
      invalidate();
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key !== ' ') return;
      sim.current.pressed = false;
      sync();
      invalidate();
    };
    // Checking another radio in the same group unchecks this one without firing change on it.
    const onDocumentChange = (e: Event) => {
      if (e.target instanceof HTMLInputElement && e.target.type === 'radio' && e.target.name === input.name) sync();
    };
    const mo = new MutationObserver(sync);
    mo.observe(input, { attributes: true, attributeFilter: ['checked', 'disabled'] });
    const ro = new ResizeObserver(() => {
      const w = parseFloat(getComputedStyle(label, '::before').width);
      if (Number.isFinite(w) && w >= 12) setBox(prev => (prev === w ? prev : w));
    });
    ro.observe(label);

    input.addEventListener('change', sync);
    input.addEventListener('keydown', onKeyDown);
    input.addEventListener('keyup', onKeyUp);
    label.addEventListener('pointerdown', onDown);
    window.addEventListener('pointerup', onUp, { passive: true });
    window.addEventListener('pointercancel', onUp, { passive: true });
    if (radio) document.addEventListener('change', onDocumentChange, true);
    return () => {
      mo.disconnect();
      ro.disconnect();
      input.removeEventListener('change', sync);
      input.removeEventListener('keydown', onKeyDown);
      input.removeEventListener('keyup', onKeyUp);
      label.removeEventListener('pointerdown', onDown);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      if (radio) document.removeEventListener('change', onDocumentChange, true);
    };
  }, [input, label, radio, invalidate]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="ui-glass-control-canvas"
      style={{
        left: -CAP_MARGIN.x * unit,
        top: -CAP_MARGIN.top * unit,
        width,
        height,
      }}
    />
  );
}

// ── Range Slider (upstream RangeSlider.tsx physics) ───────────────────────────────────────────────

const SL_TRACK = 14;
const SL_REST = { w: 72, h: 42 };
const SL_LENS = { w: 124, h: 82 };
const SL_OPTICS = { ...scaleOptics(sliderOptics, SL_LENS.h / 120), refraction: 28 };
const SL_MARGIN = { x: 100, top: 80, bottom: 130 };
const SL_TRACK_PX = 5;

function readRangeFraction(input: HTMLInputElement): number {
  const min = Number.isFinite(Number(input.min)) && input.min !== '' ? Number(input.min) : 0;
  const max = Number.isFinite(Number(input.max)) && input.max !== '' ? Number(input.max) : 100;
  const val = Number(input.value);
  if (!Number.isFinite(val) || max <= min) return 0;
  return saturate((val - min) / (max - min));
}

function GlassSliderOverlay({ input, slot }: { input: HTMLInputElement; slot: HTMLElement }) {
  const [rect, setRect] = useState(() => ({
    left: input.offsetLeft,
    top: input.offsetTop,
    w: input.offsetWidth || 160,
    h: input.offsetHeight || 16,
  }));

  useLayoutEffect(() => {
    slot.style.setProperty('left', `${rect.left}px`);
    slot.style.setProperty('top', `${rect.top}px`);
    slot.style.setProperty('width', `${rect.w}px`);
    slot.style.setProperty('height', `${rect.h}px`);
  }, [slot, rect]);

  const unit = SL_TRACK_PX / SL_TRACK;
  const areaW = Math.max(rect.w, 32);
  const length = areaW / unit;
  const edge = SL_REST.w / 2;

  const sim = useRef({
    fraction: readRangeFraction(input),
    value: { x: readRangeFraction(input), v: 0 } as Spring,
    press: { x: 0, v: 0 } as Spring,
    pressed: false,
    stretch: 0,
  });

  const { canvasRef, invalidate } = useGlassCanvas({
    width: areaW + SL_MARGIN.x * 2 * unit,
    height: (SL_MARGIN.top + SL_MARGIN.bottom) * unit,
    unit,
    cursorLight: true,
    step(dt, reduced) {
      const s = sim.current;
      const target = s.fraction;
      const pressTarget = s.pressed ? 1 : 0;
      if (reduced) {
        s.value = { x: target, v: 0 };
        s.press = { x: pressTarget, v: 0 };
        s.stretch = 0;
        return false;
      }
      const moving = stepSpring(s.value, target, 24, 1, dt);
      const speed = s.value.v * length;
      const stretch = Math.max(-0.04, Math.min(0.04, speed * 3e-5 * 1.4));
      s.stretch += (stretch - s.stretch) * Math.min(1, dt * 18);
      const pressing = stepSpring(s.press, pressTarget, PRESS.omega, PRESS.zeta, dt);
      return moving || pressing || Math.abs(s.stretch) > 1e-4;
    },
    draw(bg, _fg, tokens, theme) {
      const s = sim.current;
      const accent = resolveCssColor(input, '--range-fill-color', resolveCssColor(input, '--lg-focus', tokens.accent));
      const travel = Math.max(0, length - edge * 2);
      const cx = edge + s.value.x * travel;
      drawTrack(bg, {
        x: SL_MARGIN.x * unit,
        y: SL_MARGIN.top * unit,
        length: areaW,
        height: SL_TRACK * unit,
        fillEnd: (SL_MARGIN.x + cx) * unit,
        track: tokens.track,
        accent,
      });
      const lens = pressedLens(s.press.x, SL_REST, SL_LENS, 1, SL_OPTICS);
      return {
        ...lens,
        shadowOpacity: Math.max(lens.shadowOpacity, theme === 'light' ? 0.16 : 0.08),
        x: SL_MARGIN.x + cx,
        y: SL_MARGIN.top,
        stretchX: 1 + Math.abs(s.stretch),
        stretchY: 1 - Math.abs(s.stretch) * 0.45,
        shiftX: s.stretch * -60,
        frostCenter: '#ffffff',
        frostEdge: theme === 'light' ? '#d4d8e1' : '#e9ebef',
      };
    },
  });

  useEffect(() => {
    const syncValue = () => {
      const next = readRangeFraction(input);
      if (Math.abs(sim.current.fraction - next) > 1e-5) {
        sim.current.fraction = next;
        invalidate();
      }
    };
    const syncRect = () => {
      slot.setAttribute('data-disabled', input.disabled ? '' : 'false');
      const left = input.offsetLeft;
      const top = input.offsetTop;
      const w = input.offsetWidth;
      const h = input.offsetHeight;
      if (w > 0 && h > 0) {
        setRect(prev => (prev.left === left && prev.top === top && prev.w === w && prev.h === h ? prev : { left, top, w, h }));
      }
    };
    syncValue();
    syncRect();

    const onDown = (e: PointerEvent) => {
      if (input.disabled || e.button !== 0) return;
      sim.current.pressed = true;
      syncValue();
      invalidate();
    };
    const onUp = () => {
      if (!sim.current.pressed) return;
      sim.current.pressed = false;
      syncValue();
      invalidate();
    };
    const onInput = () => {
      syncValue();
    };

    const mo = new MutationObserver(() => {
      syncValue();
      syncRect();
    });
    mo.observe(input, { attributes: true, attributeFilter: ['value', 'min', 'max', 'style', 'disabled'] });
    const ro = new ResizeObserver(syncRect);
    ro.observe(input);
    if (input.parentElement) ro.observe(input.parentElement);

    input.addEventListener('pointerdown', onDown);
    input.addEventListener('input', onInput);
    input.addEventListener('change', onInput);
    window.addEventListener('pointerup', onUp, { passive: true });
    window.addEventListener('pointercancel', onUp, { passive: true });
    return () => {
      mo.disconnect();
      ro.disconnect();
      input.removeEventListener('pointerdown', onDown);
      input.removeEventListener('input', onInput);
      input.removeEventListener('change', onInput);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [input, slot, invalidate]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="ui-glass-control-canvas"
      style={{
        left: -SL_MARGIN.x * unit,
        top: rect.h / 2 - SL_MARGIN.top * unit,
        width: areaW + SL_MARGIN.x * 2 * unit,
        height: (SL_MARGIN.top + SL_MARGIN.bottom) * unit,
      }}
    />
  );
}

// ── Scrollbar · reuse the range slider's press spring on the captured thumb only ──────────────────

type ScrollbarDrag = { thumb: HTMLElement; pressed: boolean };

function GlassScrollbarLens({ thumb, pressed }: ScrollbarDrag) {
  const vertical = thumb.classList.contains('ui-scrollbar__thumb--vertical');
  const press = useRef<Spring>({ x: 0, v: 0 });
  const [size, setSize] = useState(() => ({ width: thumb.offsetWidth, height: thumb.offsetHeight }));
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (width > 0 && height > 0) setSize({ width, height });
    });
    observer.observe(thumb);
    return () => observer.disconnect();
  }, [thumb]);

  // The hit strip stays fixed. Anchor the outside rim and expand into the scrollport.
  const length = vertical ? size.height : size.width;
  const hit = (vertical ? size.width : size.height) || 8;
  const margin = hit;
  const thickness = hit * 1.5;
  const unit = thickness / SL_LENS.h;
  const width = (vertical ? thickness : length) + margin * 2;
  const height = (vertical ? length : thickness) + margin * 2;
  const { canvasRef } = useGlassCanvas({
    width, height, unit, cursorLight: true,
    step(dt, reduced) {
      if (reduced) {
        press.current = { x: pressed ? 1 : 0, v: 0 };
        return false;
      }
      return stepSpring(press.current, pressed ? 1 : 0, PRESS.omega, PRESS.zeta, dt);
    },
    draw(_bg, _fg, tokens) {
      const lens = pressedLens(
        press.current.x,
        { w: length / unit, h: hit * 0.625 / unit },
        { w: (length + hit / 2) / unit, h: SL_LENS.h },
        1, SL_OPTICS,
      );
      const hx = vertical ? lens.hy : lens.hx;
      const hy = vertical ? lens.hx : lens.hy;
      const x = vertical ? (width - margin) / unit - hx : width / (2 * unit);
      const y = vertical ? height / (2 * unit) : (height - margin) / unit - hy;
      return {
        ...lens, x, y, hx, hy, stretchX: 1, stretchY: 1, shiftX: 0,
        frostCenter: tokens.textMuted, frostEdge: tokens.textMuted,
      };
    },
  });

  return <canvas ref={canvasRef} aria-hidden="true" className="ui-glass-control-canvas ui-scrollbar-lens"
    style={{ width, height, right: -margin, bottom: -margin }} />;
}

function GlassScrollbar() {
  const [drag, setDrag] = useState<ScrollbarDrag | null>(null);
  useEffect(() => {
    let captured: HTMLElement | null = null;
    let release = 0;
    const onDrag = (event: Event) => {
      const next = (event as CustomEvent<ScrollbarDrag>).detail;
      if (!next.pressed && captured !== next.thumb) return;
      window.clearTimeout(release);
      captured = next.pressed ? next.thumb : null;
      if (next.thumb.isConnected) {
        setDrag(next);
        // Bound the lifetime even if the renderer never produces a frame.
        if (!next.pressed) release = window.setTimeout(() => setDrag(null), 420);
      } else {
        setDrag(null);
      }
    };
    document.addEventListener('ui-scrollbar-drag', onDrag);
    return () => {
      document.removeEventListener('ui-scrollbar-drag', onDrag);
      window.clearTimeout(release);
    };
  }, []);
  return drag && createPortal(<GlassScrollbarLens {...drag} />, drag.thumb);
}

// ── Control Observer ──────────────────────────────────────────────────────────────────────────────

type ControlKind = 'switch' | 'checkbox' | 'radio' | 'slider';
type MountedControl = {
  id: number;
  kind: ControlKind;
  host: HTMLElement;
  target: HTMLElement;
  slot: HTMLElement;
  parent?: HTMLElement;
};

function canMountSlider(input: HTMLInputElement): boolean {
  if (input.offsetWidth < 32 || input.offsetHeight <= 0) return false;
  if (!input.parentElement || getComputedStyle(input.parentElement).display === 'contents') return false;
  if (input.className.includes('--range-track-background')) return false;
  if (getComputedStyle(input).getPropertyValue('--range-track-background').trim()) return false;
  return true;
}

function releaseControl(item: MountedControl) {
  item.slot.remove();
  if (item.kind === 'switch') {
    delete item.host.dataset.glassControlHost;
  } else if (item.kind === 'slider') {
    delete item.host.dataset.glassSliderHost;
    if (item.parent && !item.parent.querySelector('.ui-glass-slider-slot')) {
      delete item.parent.dataset.glassSliderWrap;
    }
  } else {
    delete item.target.dataset.glassCapHost;
  }
}

function observePhysicsControls(update: (next: MountedControl[]) => void) {
  const tracked = new WeakSet<HTMLElement>();
  const visible = new Set<HTMLElement>();
  const active = new Map<HTMLElement, MountedControl>();
  let nextId = 0;
  let frame = 0;

  function sync() {
    frame = 0;
    const candidates = [...visible].filter(host => {
      if (!host.isConnected || host.closest('[contenteditable="true"], [data-glass-skip]')) return false;
      if (host.matches('.ui-switch')) return host.offsetWidth > 0 && host.offsetHeight > 0;
      if (host instanceof HTMLInputElement && (host.classList.contains('ui-checkbox') || host.classList.contains('ui-radio'))) {
        const label = host.nextElementSibling;
        return label instanceof HTMLLabelElement && label.offsetWidth > 0 && label.offsetHeight > 0;
      }
      if (host instanceof HTMLInputElement && host.type === 'range') return canMountSlider(host);
      return false;
    });
    const selected = new Set(candidates.slice(0, MAX_CONTROLS));
    let changed = false;

    for (const [host, item] of active) {
      if (!selected.has(host) || !item.slot.isConnected) {
        releaseControl(item);
        active.delete(host);
        changed = true;
      }
    }

    for (const host of selected) {
      if (active.has(host)) continue;
      if (host.matches('.ui-switch')) {
        const trigger = host.closest<HTMLElement>('button[role="switch"]') ?? host;
        const slot = document.createElement('span');
        slot.setAttribute('aria-hidden', 'true');
        slot.className = 'ui-glass-switch-slot';
        host.dataset.glassControlHost = '';
        host.append(slot);
        active.set(host, { id: ++nextId, kind: 'switch', host, target: trigger, slot });
        changed = true;
      } else if (host instanceof HTMLInputElement && (host.classList.contains('ui-checkbox') || host.classList.contains('ui-radio'))) {
        const label = host.nextElementSibling as HTMLLabelElement;
        const slot = document.createElement('span');
        slot.setAttribute('aria-hidden', 'true');
        slot.className = 'ui-glass-cap-slot';
        label.dataset.glassCapHost = '';
        label.append(slot);
        active.set(host, {
          id: ++nextId,
          kind: host.classList.contains('ui-radio') ? 'radio' : 'checkbox',
          host,
          target: label,
          slot,
        });
        changed = true;
      } else if (host instanceof HTMLInputElement && host.type === 'range') {
        const parent = host.parentElement;
        if (!parent) continue;
        const slot = document.createElement('span');
        slot.setAttribute('aria-hidden', 'true');
        slot.className = 'ui-glass-slider-slot';
        parent.dataset.glassSliderWrap = '';
        host.dataset.glassSliderHost = '';
        parent.append(slot);
        active.set(host, { id: ++nextId, kind: 'slider', host, target: host, slot, parent });
        changed = true;
      }
    }
    if (changed) update([...active.values()]);
  }

  const schedule = () => { frame ||= requestAnimationFrame(sync); };
  const viewport = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const host = entry.target as HTMLElement;
      // Inputs for checkbox/radio are 1x1 visually hidden; observe their label when present.
      const owner = host.tagName === 'LABEL' && host.previousElementSibling instanceof HTMLInputElement
        && (host.previousElementSibling.classList.contains('ui-checkbox') || host.previousElementSibling.classList.contains('ui-radio'))
        ? host.previousElementSibling
        : host;
      if (entry.isIntersecting && owner.isConnected) visible.add(owner);
      else visible.delete(owner);
    }
    schedule();
  });

  function observeTarget(host: HTMLElement) {
    if (tracked.has(host) || host.closest(PLAIN_GLASS_SCOPE)) return;
    tracked.add(host);
    const visual = host instanceof HTMLInputElement
      && (host.classList.contains('ui-checkbox') || host.classList.contains('ui-radio'))
      && host.nextElementSibling instanceof HTMLLabelElement
      ? host.nextElementSibling
      : host;
    viewport.observe(visual);
  }

  function unobserveTarget(host: HTMLElement) {
    if (!tracked.delete(host)) return;
    viewport.unobserve(host);
    if (host.nextElementSibling instanceof HTMLLabelElement) viewport.unobserve(host.nextElementSibling);
    if (visible.delete(host)) schedule();
  }

  function scan(root: Element) {
    if (root instanceof HTMLElement && root.matches(CONTROL_SELECTOR)) observeTarget(root);
    root.querySelectorAll<HTMLElement>(CONTROL_SELECTOR).forEach(observeTarget);
  }

  scan(document.body);
  const observer = new MutationObserver(records => {
    for (const record of records) {
      if ((record.target as Element).closest('[data-liquid-counter], [data-glass-swap]')) continue;
      for (const node of record.addedNodes) {
        if (!(node instanceof HTMLElement)) continue;
        if (node.matches('canvas, .ui-liquid-layer, .ui-glass-switch-slot, .ui-glass-cap-slot, .ui-glass-slider-slot, .ui-glass-swap')) continue;
        scan(node);
      }
      for (const node of record.removedNodes) {
        if (!(node instanceof HTMLElement) || node.isConnected) continue;
        unobserveTarget(node);
        if (node.childElementCount) node.querySelectorAll<HTMLElement>(CONTROL_SELECTOR).forEach(unobserveTarget);
      }
    }
  });
  observer.observe(document.body, { subtree: true, childList: true });

  return () => {
    observer.disconnect();
    viewport.disconnect();
    cancelAnimationFrame(frame);
    active.forEach(releaseControl);
  };
}

/** Mounts official WebGL physics glass overlays onto visible Switch, Checkbox, Radio and Slider controls. */
function PhysicsControls() {
  const [controls, setControls] = useState<MountedControl[]>([]);
  useEffect(() => observePhysicsControls(setControls), []);
  return controls.map(({ id, kind, host, target, slot }) => {
    if (kind === 'switch') {
      return createPortal(<GlassSwitchOverlay host={host} trigger={target} />, slot, id);
    }
    if (kind === 'slider') {
      return createPortal(<GlassSliderOverlay input={host as HTMLInputElement} slot={slot} />, slot, id);
    }
    return createPortal(
      <GlassCapOverlay input={host as HTMLInputElement} label={target} radio={kind === 'radio'} />,
      slot,
      id,
    );
  });
}

export default function LiquidGlassControls() {
  return <><PhysicsControls /><GlassScrollbar /></>;
}
