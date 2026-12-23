// Liquid Glass popup motion, shared by the WebGL and ordinary UI Kit surfaces.
// This module has no renderer, DOM access or side effects.
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t
export const clamp = (v: number, a = 0, b = 1) => Math.max(a, Math.min(b, v))
export const smooth = (a: number, b: number, v: number) => {
  const t = clamp((v - a) / (b - a))
  return t * t * (3 - 2 * t)
}

/** Damped spring. `omega` = speed (rad/s), `zeta` = damping ratio (< 1 bounces). Returns true while moving. */
export type Spring = { x: number; v: number }
export function stepSpring(s: Spring, target: number, { omega, zeta }: { omega: number; zeta: number }, dt: number) {
  const d = s.x - target
  if (zeta > 0.9995) {
    const b = s.v + omega * d
    const e = Math.exp(-omega * dt)
    s.x = target + (d + b * dt) * e
    s.v = (s.v - omega * b * dt) * e
  } else {
    const wd = omega * Math.sqrt(1 - zeta * zeta)
    const b = (s.v + zeta * omega * d) / wd
    const e = Math.exp(-zeta * omega * dt)
    const cos = Math.cos(wd * dt)
    const sin = Math.sin(wd * dt)
    const x = (d * cos + b * sin) * e
    s.x = target + x
    s.v = e * wd * (b * cos - d * sin) - zeta * omega * x
  }
  // Thresholds scale with the target so pixel springs do not idle on an invisible tail.
  const scale = Math.max(1, Math.abs(target))
  const settled = Math.abs(s.x - target) < 5e-4 * scale && Math.abs(s.v) < 0.005 * scale
  if (settled) {
    s.x = target
    s.v = 0
  }
  return !settled
}

/** What `quick` plays the motions at. Popups: × their pace. Menu: its spring times (seconds). */
export const QUICK = {
  /** The stretch (Select, Dropdown Menu): 2.12 × as fast opening (in place by 250 ms), 1.12 × closing (gone by 200 ms). */
  stretch: { open: 2.12, close: 1.12 },
  /** The morph (Popover, Dropdown Menu `over`): the way down included, in place by 250 ms; back in by 200 ms. */
  morph: { open: 3.4, close: 2.08 },
  /** The growing menu (Menu): MENU.open and MENU.close in place of Glass HQ's 0.42 and 0.32. */
  menu: { open: 0.4, close: 0.27 },
}

/**
 * The gooey popup: a surface (a list, a menu, a popover) that swells out of its anchor as one
 * body of glass, holds on by a neck that thins and snaps, and plays the same motion backwards to
 * close. Used by GlassPopup (`glass-popup.tsx`). These values are the look: do not tune them casually.
 */
export const GOOEY = {
  /** How heavy the two halves are. Heavier glass is thrown less by a jolt and swings back slower. */
  weight: 6,
  /** The panel opening: speed, and damping (below 1 it overshoots as it lands). */
  openSpeed: 11,
  openDamping: 1,
  /** Closing replays the opening backwards, at closeSpeed / openSpeed × its pace (equal = the same pace). */
  closeSpeed: 26,
  /** The panel lets go of the trigger once it is this far open (0–1). */
  detachAt: 0.1,
  /** How fast the neck thins once it lets go (lower = a slower snap). */
  snapSpeed: 5.6,
  /** Bridge softness in px at full strength, and how far the panel leans back towards the trigger. */
  neckSoftness: 50,
  neckPull: 11,
  /** The jolt when the neck snaps: its strength, how fast it swings, how soon it dies out (higher = sooner). */
  kick: 6,
  recoilSpeed: 4,
  recoilDamping: 1,
  /** How far each half is thrown by a jolt, and how far the trigger sags while attached (px). */
  triggerJolt: 0,
  panelJolt: 0,
  triggerSag: 6,
  /** The list: how far open the panel is when the first option appears (0–1), the delay between options and each one's fade (seconds). */
  itemsAt: 0.85,
  itemsGap: 0.06,
  itemsFade: 0.22,
  /**
   * Small controls only: a single icon, or a label of about five letters (up to roughly twice as
   * wide as they are tall). The bridge is as wide as the whole control there, so it gets its own
   * softness in px (in place of neckSoftness), a fade of that softness towards the control's far
   * edge (0–1, and how far in it recovers, × the height) and a neck no thinner than this × the
   * height, at first and once it has gathered. Wider controls keep the values above.
   */
  smallNeckSoftness: 14,
  smallEdgeFade: 1,
  smallEdgeReach: 0.5,
  smallNeck: 0.6,
  smallNeckWide: 1.2,
}

const TUNE = GOOEY
/** The bridge forms fast; once the thread has broken, what is left of the tension lets go at once. */
const ATTACH = { omega: 28, zeta: 1 }
const LET_GO = { omega: 16, zeta: 1 }
/** How far through the opening the near edge has crossed the gap, and the list shows. */
const NEAR_EDGE = 0.3
/** A grouped menu holds on a little longer while the shoulders round out. */
const GROUP_NEAR_EDGE = 0.45
export const DESIGN_HEIGHT = 120

export function groupedStep(dt: number, opening: boolean, progress: number, height = DESIGN_HEIGHT) {
  // Give a tall menu time to emerge over the same physical distance as
  // a short Select. Ease back to the normal tempo before the items arrive.
  const pace = Math.min(1, Math.sqrt(DESIGN_HEIGHT / (height || DESIGN_HEIGHT)))
  dt *= lerp(pace, 1, smooth(GROUP_NEAR_EDGE, TUNE.itemsAt, progress))
  // A single 30 Hz frame at quick tempo can skip detachAt altogether.
  // Bound the spring step while forming the neck, including on a short list.
  if (opening && progress < TUNE.detachAt) dt = Math.min(dt, 1 / 30)
  return dt
}
export const LIST_OUT = 0.07
export const REWIND_RATE = TUNE.closeSpeed / Math.max(TUNE.openSpeed, 0.1)

type Rect = Pick<DOMRect, 'top' | 'left' | 'bottom' | 'width' | 'height'>
type Body = { cx: number; cy: number; hy: number }
type Tension = { pushed: boolean; wasJoined: boolean; snapped: boolean }

export function stretchPull(progress: number, b: number, rc: number) {
  const hold = b * smooth(0, 0.6, clamp(progress))
  return {
    sag: TUNE.triggerSag * hold - TUNE.triggerJolt * rc,
    dx: -1.5 * hold + 3.2 * rc,
    dy: hold - 2 * rc,
  }
}

/** Both renderers use the same near edge, shoulders and bridge break point. */
export function stretchPanel(a: Rect, c: Rect, body: Body, dir: number, progress: number,
  b: number, rc: number, panelRadius: number, grouped = false) {
  const y = clamp(progress, -0.04, 1.08)
  const t = clamp(y)
  const edge = dir < 0 ? a.top : a.bottom
  const panelNear = dir < 0 ? c.bottom : c.top
  const panelFar = dir < 0 ? c.top : c.bottom
  // The panel starts inside the trigger. Its near edge crosses the gap first and leans back
  // towards the trigger while the bridge holds; a jolt throws it the other way.
  // (A panel still inside the trigger has nowhere to be thrown.)
  const jolt = dir * TUNE.panelJolt * rc * smooth(0, 0.35, t)
  const near = lerp(edge - dir * 6, panelNear - dir * TUNE.neckPull * b, smooth(0, grouped ? GROUP_NEAR_EDGE : NEAR_EDGE, t)) + jolt
  const far = lerp(edge - dir, panelFar, y) + jolt * 0.5
  // Grow straight out of the trigger first. Only the extra width and offset
  // of a grouped menu lag behind, on the same spring in both directions.
  const spread = grouped ? y * smooth(NEAR_EDGE, 1 - NEAR_EDGE, t) : y
  const seed = grouped ? a.width * lerp(0.3, 0.5, smooth(0, 1 - NEAR_EDGE, t)) : a.width * 0.3
  const hx = lerp(seed, c.width / 2, spread) * (1 - 0.012 * rc)
  const hy = Math.max(Math.abs(far - near) / 2, 0.5)
  const out = smooth(0, 48, dir * (far - edge))
  // The softness follows how far the panel sticks out: at full strength a panel still inside
  // the trigger would swell it, and with none the two bodies would meet in a visible crease.
  // How small the control is: 1 for a single icon or about five letters (up to twice as wide
  // as it is tall), 0 from 2.4 times as wide (seven letters).
  const small = 1 - smooth(2, 2.4, a.width / a.height)
  const k = Math.max(lerp(TUNE.neckSoftness, TUNE.smallNeckSoftness, small) * b * smooth(0, 90, dir * (far - edge)), 0.05)
  // Two facing edges stay bridged while the softness is over twice the gap between them.
  const joined = k > 2 * Math.max(dir * (near - (body.cy + dir * body.hy)), 0)
  const blob = {
    x: lerp(body.cx, c.left + c.width / 2, clamp(spread)) - body.cx,
    y: (near + far) / 2 - body.cy,
    hx,
    hy,
    // Still attached, the panel is rounder: surface tension lets go as the neck does.
    r: Math.min(lerp(panelRadius, panelRadius * 1.8, b), hx, hy),
    k,
    // The bridge spans the whole trigger at first and gathers into a neck at its middle. On a
    // small control a neck that narrow would stand out as a ridge: there it is no thinner
    // than the control's height allows, and the softness fades towards its far edge.
    neck: { x: 0, w: Math.max(a.width * lerp(0.2, 0.6, clamp(b)), small * a.height * lerp(TUNE.smallNeck, TUNE.smallNeckWide, clamp(b))) },
    fade: { amount: clamp(TUNE.smallEdgeFade) * small, reach: TUNE.smallEdgeReach },
  }
  return { out, joined, blob }
}

export function stepStretch(open: Spring, bridge: Spring, recoil: Spring, flags: Tension,
  goal: number, live: boolean, joined: boolean, dt: number) {
  const weight = Math.max(TUNE.weight, 0.1)
  const kick = TUNE.kick / weight
  const m1 = stepSpring(open, goal, goal ? { omega: TUNE.openSpeed, zeta: TUNE.openDamping } : { omega: TUNE.closeSpeed, zeta: 0.7 }, dt)
  const attached = live && (goal ? open.x < TUNE.detachAt : true)
  const m2 = stepSpring(bridge, attached ? 1 : 0, attached || !goal ? ATTACH : flags.snapped ? LET_GO : { omega: TUNE.snapSpeed, zeta: 1 }, dt)
  // Jolts: the panel pushing out, the neck snapping, the panel bumping back in.
  if (goal && !flags.pushed && open.x > 0.02) {
    flags.pushed = true
    recoil.v += kick * 0.5
  }
  if (!goal) flags.pushed = flags.snapped = false
  if (flags.wasJoined && !joined && goal && !flags.snapped) {
    flags.snapped = true
    recoil.v += kick
  }
  if (!flags.wasJoined && joined && !goal) recoil.v += kick * 0.5
  flags.wasJoined = joined
  let m3 = stepSpring(recoil, 0, { omega: TUNE.recoilSpeed / Math.sqrt(weight), zeta: Math.min(TUNE.recoilDamping, 0.999) }, dt)
  // The jolt dies out slowly: for its last seconds it moves the glass by less than a
  // fiftieth of a pixel. That is rest, and the loop may stop.
  if (m3 && Math.abs(recoil.x) < 0.006 && Math.abs(recoil.v) < 0.02) {
    recoil.x = recoil.v = 0
    m3 = false
  }
  return m1 || m2 || m3
}

export type StretchFrame = { t: number; open: number; bridge: number; rc: number; reveal: number; snapped: boolean }

/** Ignore the settled tail, then interpolate the recorded opening in reverse. */
export function rewindStart<F extends StretchFrame>(frames: F[], slots: number, rested?: (frame: F) => boolean) {
  const shown = slots * TUNE.itemsGap + TUNE.itemsFade
  const atRest = rested ?? ((f: F) => f.open >= 0.995 && f.bridge <= 0.02 && f.reveal >= shown)
  let i = frames.length - 1
  while (i > 0 && atRest(frames[i])) i--
  return frames[Math.min(i + 1, frames.length - 1)].t
}

export function rewindFrame<F extends StretchFrame>(frames: F[], time: number, open: Spring, bridge: Spring, recoil: Spring) {
  let j = frames.length - 2
  while (j > 0 && frames[j].t > time) j--
  const f0 = frames[j]
  const f1 = frames[j + 1]
  const u = clamp((time - f0.t) / Math.max(f1.t - f0.t, 1e-4))
  open.x = lerp(f0.open, f1.open, u)
  bridge.x = lerp(f0.bridge, f1.bridge, u)
  recoil.x = lerp(f0.rc, f1.rc, u)
  open.v = bridge.v = recoil.v = 0
  return { f0, f1, u, reveal: lerp(f0.reveal, f1.reveal, u) }
}

/** Every spring the kit uses. Hover width/height bounce out of phase: the glass wobbles like a drop. */
export const SPRINGS = {
  press: { omega: 16, zeta: 0.6 },
  hoverX: { omega: 17, zeta: 0.42 },
  hoverY: { omega: 12, zeta: 0.34 },
  /** A droplet separating from the body: slow, one small overshoot. */
  dropletOut: { omega: 5, zeta: 0.72 },
  /** The droplet melting back in (pointer leaves or presses). */
  dropletIn: { omega: 13, zeta: 0.7 },
  /** A row of droplets budding off (BUD): the body pulling back, a droplet on its way out, and all of it going back in. */
  budBody: { omega: 9, zeta: 0.6 },
  budOut: { omega: 10.8, zeta: 0.75 },
  budIn: { omega: 31.46, zeta: 1 },
  /** A lens sliding to the newly selected option. */
  slide: { omega: 14, zeta: 0.75 },
  /** A dragged lens following the finger. */
  drag: { omega: 40, zeta: 0.999 },
} as const

/**
 * Glass that a held pointer pulls after itself: press it, drag away, and it follows a little way
 * through a rubber band, stretches along the pull and thins across it, then swings back like gel
 * when let go. It is for buttons: the engine does it for glass whose view says `pull: true`
 * (GlassLayer does, so Button, Action Button and Button Group; `pull={false}` there keeps one in
 * its place), the innermost one under the press, by moving and stretching its host (CSS
 * `translate` and `scale`, content included). The control of a surface that opens (GlassPopup:
 * Select, Dropdown Menu, Popover, Menu) is a button too while it is shut, and opens when the press
 * is let go on it. No other glass is pulled, and `on: false` here turns it off everywhere. The motion and its numbers are those of Glass HQ's liquid-glass 0.0.2 (MIT,
 * https://github.com/Glass-HQ/liquid-glass). Read on every frame: do not tune them casually.
 */
export const PULL = {
  on: true,
  /**
   * Glass whose longer side is at most this (px) is small: it follows the pointer from the point
   * it was pressed at. Larger glass moves only once the pointer is past its edge, by how far past.
   */
  smallUntil: 72,
  /** The furthest the pull moves small glass, px: `smallReach + smallReachPerPx × its longer side`. */
  smallReach: 4,
  smallReachPerPx: 0.15,
  /** The same for larger glass, `reachMax` at most. */
  reach: 3,
  reachPerPx: 0.04,
  reachMax: 10,
  /** How fast the band stiffens: 0.55 is a scroll view's. */
  resistance: 0.55,
  /** Following the pointer takes `follow + followPerPx × the longer side` seconds, without bounce (larger glass is heavier). */
  follow: 0.18,
  followPerPx: 5e-4,
  /** Let go: back to rest in about `release` seconds, overshooting like gel (`releaseBounce`: 0 = none, towards 1 = more). */
  release: 0.5,
  releaseBounce: 0.42,
  /**
   * The stretch along one axis: `stretch × the pull ÷ the glass's size that way`, plus
   * `stretchPerSpeed ×` the pull's own speed and `stretchPerDrift ×` the speed the glass's place
   * on the page moves at (px/s). Small glass stretches by `smallStretchMax` at most, larger by
   * `stretchMax`. Across, the glass thins by the square root of the stretch.
   */
  stretch: 0.5,
  stretchPerSpeed: 7e-5,
  stretchPerDrift: 5e-5,
  smallStretchMax: 0.2,
  stretchMax: 0.12,
  /** The drift speed is smoothed in at this rate while held, and dies out at `driftOut` (per second). */
  driftIn: 12,
  driftOut: 10,
}

/** A rubber band: a short pull follows almost one to one, a long one nears `limit` and never reaches it. */
export function rubberBand(offset: number, limit: number, resistance = 0.55) {
  if (!(limit > 0)) return 0
  return Math.sign(offset) * limit * (1 - 1 / ((Math.abs(offset) * resistance) / limit + 1))
}

export type TriggerPull = {
  /** How far the glass has come after the pointer, each way (px). */
  x: Spring
  y: Spring
  /** The pointer that holds it: where it pressed, where it is, and where the glass rested then. */
  by: { id: number; x: number; y: number; nowX: number; nowY: number; cx: number; cy: number; lastX: number; lastY: number; size: number } | null
  /** How fast the glass's own place on the page moves while held (px/s, smoothed). */
  driftX: number
  driftY: number
}

/** Advance the same pointer spring for a plain trigger or a refracting host. */
export function stepPullSprings(s: TriggerPull, w: number, h: number, at: { x: number; y: number } | null, dt: number) {
  const size = Math.max(w, h)
  const small = size <= PULL.smallUntil
  let tx = 0
  let ty = 0
  const by = s.by
  if (by && at) {
    // Small glass: how far the pointer has gone since the press. Larger: how far past the edge it is.
    const dx = small ? by.nowX - by.x - (at.x - by.cx) : by.nowX - clamp(by.nowX, at.x - w / 2, at.x + w / 2)
    const dy = small ? by.nowY - by.y - (at.y - by.cy) : by.nowY - clamp(by.nowY, at.y - h / 2, at.y + h / 2)
    const limit = small ? PULL.smallReach + PULL.smallReachPerPx * size : Math.min(PULL.reachMax, PULL.reach + PULL.reachPerPx * size)
    tx = rubberBand(dx, limit, PULL.resistance)
    ty = rubberBand(dy, limit, PULL.resistance)
    if (dt > 0) {
      s.driftX += ((at.x - by.lastX) / dt - s.driftX) * Math.min(1, dt * PULL.driftIn)
      s.driftY += ((at.y - by.lastY) / dt - s.driftY) * Math.min(1, dt * PULL.driftIn)
    }
    by.lastX = at.x
    by.lastY = at.y
  } else {
    s.driftX = Math.abs(s.driftX) < 1 ? 0 : s.driftX * Math.exp(-dt * PULL.driftOut)
    s.driftY = Math.abs(s.driftY) < 1 ? 0 : s.driftY * Math.exp(-dt * PULL.driftOut)
  }
  const spring = by ? { omega: (2 * Math.PI) / (PULL.follow + PULL.followPerPx * by.size), zeta: 1 } : { omega: (2 * Math.PI) / PULL.release, zeta: 1 - PULL.releaseBounce }
  const mx = stepSpring(s.x, tx, spring, dt)
  const my = stepSpring(s.y, ty, spring, dt)
  const most = small ? PULL.smallStretchMax : PULL.stretchMax
  const along = (pull: Spring, length: number, drift: number) =>
    Math.min(most, (PULL.stretch * Math.abs(pull.x)) / length + PULL.stretchPerSpeed * Math.abs(pull.v) + PULL.stretchPerDrift * Math.abs(drift))
  const kx = along(s.x, w, s.driftX)
  const ky = along(s.y, h, s.driftY)
  const sx = (1 + kx) / Math.sqrt(1 + ky)
  const sy = (1 + ky) / Math.sqrt(1 + kx)
  const moving = !!by || mx || my || s.driftX !== 0 || s.driftY !== 0
  return { sx, sy, moving }
}

/** Closed, the control answers the pointer as GlassButton does (GlassLayer's own values). */
export const PRESS_SCALE = 1.08
export const HOVER_SCALE = 1.04
const MAX_GROW_PX = 6
/** Once the popup is back inside it, the control swells as if hovered for this long (seconds), then lets go. */
export const SETTLE = 0.16
export const maxTriggerScale = (width: number) => 1 + (2 * MAX_GROW_PX) / Math.max(width, 1)
