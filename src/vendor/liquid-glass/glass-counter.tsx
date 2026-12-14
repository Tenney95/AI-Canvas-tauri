// Adapted from Liquid Glass, glass-counter.tsx (MIT). See SOURCE.md and LICENSE.
// Original drum and landing motion credited upstream to Jakub Antalik's
// https://transitions.dev/detail.html?t=spinning-counter.
import { useLayoutEffect, useRef } from 'react'

const REEL = {
  /** Milliseconds a drum takes for one number. */
  stepDur: 130,
  /** Milliseconds between one column starting and the next. */
  stagger: 90,
  ease: [0.35, -0.02, 0.43, 1] as const,
  /** The neighbours of the digit in the middle: how small, how far (em), how dim. */
  sideScale: 0.7,
  sideOffset: 0.52,
  sideOpacity: 0.17,
  /** The digit in the middle while the drum turns: its size and its blur (em). */
  centerScale: 0.9,
  centerBlur: 0.042,
  /** The target pulling back before it lands: how long, how small, how far up (em). */
  anticDur: 100,
  anticScale: 0.94,
  anticLift: 0.125,
  /** The spring it lands on, and how far past its size it goes. */
  landDur: 740,
  landPeak: 1.03,
}
/** The neighbours' blur in px at a font size: max(0.067em, 0.171em - 2.1px). */
const sideBlur = (em: number) => Math.max(0.067 * em, 0.171 * em - 2.1)

const STEP = (50 * Math.PI) / 180 // drum angle between two digits
const ENTER_MS = 120 // rest to rolling
const FADE_END = 1.8 // steps from the middle where a digit is gone
const LAND_AT = 0.6 // steps from the middle where the target starts landing
const ARRIVE_AT = 0.29 // share of the spring where it reaches the middle
const CLEAR_MS = 200 // blur + neighbours clearing at the start of the spring

type Tokens = { offset: number; sideBlur: number; centerBlur: number; anticLift: number }
type Look = { angle: number; scale: number; back: number }
type Land = { scale: number; lift: number; opacity: number; arrive: number }
type Column = {
  cells: HTMLElement[]
  /** The digit it is going to, and where the drum is now (a digit and a fraction). */
  digit: number
  pos: number
  from: number
  /** Numbers to turn through, and which way (1: upcoming digits come down from above). */
  total: number
  dir: number
  start: number
  /** Went on from a drum that was already turning: no wait, no easing in, a steady speed. */
  carried: boolean
  landAt?: number
  landFrom?: Look
  done: boolean
}

function bezier([x1, y1, x2, y2]: readonly [number, number, number, number]) {
  const at = (a: number, b: number, t: number) => 3 * a * t * (1 - t) * (1 - t) + 3 * b * t * t * (1 - t) + t * t * t
  return (x: number) => {
    if (x <= 0) return 0
    if (x >= 1) return 1
    let lo = 0
    let hi = 1
    let t = x
    for (let i = 0; i < 20; i++) {
      if (at(x1, x2, t) < x) lo = t
      else hi = t
      t = (lo + hi) / 2
    }
    return at(y1, y2, t)
  }
}
const ease = bezier(REEL.ease)
function smooth(x: number) {
  x = Math.max(0, Math.min(1, x))
  return x * x * (3 - 2 * x)
}
// Damped wave: starts at 1, crosses 0, swings negative (the bounce), ends at 0.
function wave(s: number) {
  return s >= 1 ? 0 : Math.exp(-3 * s) * Math.cos(3 * Math.PI * s) * (1 - s)
}
const WAVE_TROUGH = (() => {
  let low = 0
  for (let i = 1; i < 400; i++) low = Math.min(low, wave(i / 400))
  return -low
})()

const isDigit = (ch: string) => ch >= '0' && ch <= '9'

function buildColumns(el: HTMLElement, str: string) {
  el.replaceChildren()
  const cols: Column[] = []
  for (const ch of str) {
    if (!isDigit(ch)) {
      const sep = document.createElement('span')
      sep.className = 't-reel-sep'
      sep.textContent = ch
      el.appendChild(sep)
      continue
    }
    const col = document.createElement('span')
    col.className = 't-reel-col'
    const cells: HTMLElement[] = []
    // At most four digits are visible within FADE_END of the centre.
    for (let i = 0; i < 4; i++) {
      const cell = document.createElement('span')
      cell.className = 't-reel-digit'
      col.appendChild(cell)
      cells.push(cell)
    }
    el.appendChild(col)
    cols.push({ cells, digit: +ch, pos: +ch, from: +ch, total: 0, dir: 1, start: 0, carried: false, done: true })
  }
  return cols
}
function rest(col: Column, digit: number) {
  col.pos = digit
  col.cells.forEach((cell, i) => {
    if (i === 1) cell.textContent = String(digit)
    cell.style.transform = 'none'
    cell.style.filter = 'none'
    cell.style.zIndex = ''
    cell.style.opacity = i === 1 ? '1' : '0'
  })
}
function look(dist: number, middle: number): Look {
  const angle = Math.min(dist * STEP, Math.PI / 2)
  // 1 in the middle, 0 at one step away, below 0 further back.
  const face = (Math.cos(angle) - Math.cos(STEP)) / (1 - Math.cos(STEP))
  return {
    angle,
    scale: REEL.sideScale + (middle - REEL.sideScale) * face,
    back: dist <= 1 ? 1 + (REEL.sideOpacity - 1) * dist : REEL.sideOpacity * (1 - (dist - 1) / (FADE_END - 1)),
  }
}
function place(col: Column, pos: number, spread: number, middle: number, o: Tokens, land: Land | null) {
  const radius = o.offset / Math.sin(STEP)
  col.cells.forEach((cell, i) => {
    const index = Math.floor(pos) + i - 1
    const d = (index % 10 + 10) % 10
    const p = index - pos
    const dist = Math.abs(p)
    if (dist >= FADE_END) {
      cell.style.opacity = '0'
      return
    }
    if (cell.textContent !== String(d)) cell.textContent = String(d)
    const l = look(dist, middle)
    // Upcoming digits sit above the middle, so the drum turns downward.
    let y = (p < 0 ? 1 : -1) * radius * Math.sin(l.angle)
    const blur = (o.centerBlur + (o.sideBlur - o.centerBlur) * Math.min(dist, 1)) * spread
    const away = Math.max(0, Math.min(1, (dist - 0.3) / 0.5))
    let opacity = l.back * (1 - (1 - spread) * away)
    let scale = l.scale
    let z = 100 - Math.round(dist * 10)
    if (land && d === col.digit) {
      y = y * land.arrive + land.lift
      scale = land.scale
      opacity = land.opacity
      z = 200
    }
    cell.style.transform = `translateY(${y.toFixed(2)}px) scale(${scale.toFixed(4)})`
    cell.style.filter = blur > 0.01 ? `blur(${blur.toFixed(2)}px)` : 'none'
    cell.style.opacity = opacity.toFixed(3)
    cell.style.zIndex = String(z)
  })
}

/** One frame of one column at `t`. Says whether it is still going. */
function step(c: Column, t: number, o: Tokens) {
  if (c.done) return false
  const local = t - c.start
  if (local <= 0) return true
  // Time per number is fixed, so a longer roll takes longer.
  const share = c.total > 0 ? local / (c.total * REEL.stepDur) : 1
  const left = c.total * (1 - (c.carried ? Math.min(1, share) : ease(share)))
  const pos = c.from + c.dir * (c.total - left)
  c.pos = pos
  const enter = c.carried ? 1 : Math.min(1, local / ENTER_MS)
  if (c.landAt === undefined && left < LAND_AT) c.landAt = t
  const since = c.landAt === undefined ? -1 : t - c.landAt
  if (since >= REEL.anticDur + REEL.landDur) {
    rest(c, c.digit)
    c.done = true
    return false
  }
  const middle = 1 + (REEL.centerScale - 1) * enter
  let spread = enter
  let land: Land | null = null
  if (since >= 0) {
    // Start from how the target looks right now, so nothing jumps.
    if (!c.landFrom) c.landFrom = look(left, middle)
    const arrive = 1 - smooth(since / (REEL.anticDur + REEL.landDur * ARRIVE_AT))
    if (since < REEL.anticDur) {
      // Anticipation: eases to anticScale, pulling back against the roll.
      const a = smooth(since / REEL.anticDur)
      land = {
        scale: c.landFrom.scale + (REEL.anticScale - c.landFrom.scale) * a,
        lift: -o.anticLift * a,
        opacity: c.landFrom.back + (1 - c.landFrom.back) * a,
        arrive,
      }
    } else {
      // Spring: snaps into the middle, past 100%, then settles.
      const sp = since - REEL.anticDur
      const sn = sp / REEL.landDur
      const w = wave(sn)
      land = {
        scale: sn < 1 / 6 ? 1 + (REEL.anticScale - 1) * w : 1 - ((REEL.landPeak - 1) * w) / WAVE_TROUGH,
        lift: -o.anticLift * w,
        opacity: 1,
        arrive,
      }
      spread = 1 - Math.min(1, sp / CLEAR_MS)
    }
  }
  place(c, pos, spread, middle, o, land)
  return true
}

type CounterProps = { value: number; text: string; paused?: boolean }

type CounterState = {
  text: string
  value: number
  cols: Column[] | null
  raf: number
  tokens?: Tokens
  media?: MediaQueryList
}

// Keep the application's exact formatting. Align digit columns about the
// decimal point, even across changes such as 9.5 → 10 or −1 → −0.5.
function integerLength(text: string) {
  return text.split('.')[0].replace(/\D/g, '').length
}

function motionAllowed(media: MediaQueryList | undefined) {
  return !media?.matches && !document.hidden &&
    !document.documentElement.matches('[data-performance-mode], [data-appearance-motion="reduced"]')
}

function clearReel(el: HTMLSpanElement | null, s: CounterState) {
  if (s.raf) cancelAnimationFrame(s.raf)
  if (s.cols) el?.replaceChildren()
  s.cols = null
  s.raf = 0
  s.tokens = undefined
  s.media = undefined
}

/** Decorative overlay only. The host retains its accessible text or native input. */
export default function GlassCounterReel({ value, text, paused }: CounterProps) {
  const reel = useRef<HTMLSpanElement>(null)
  const state = useRef<CounterState>({ text, value, cols: null, raf: 0 })

  useLayoutEffect(() => {
    const el = reel.current
    if (!el) return
    const s = state.current
    const previous = s.text
    const dir = Math.abs(value) < Math.abs(s.value) ? -1 : 1
    s.text = text
    s.value = value
    if (!paused && previous === text) return
    if (paused || !Number.isFinite(value) || !/^[+-]?\d+(?:\.\d+)?$/.test(text)) {
      clearReel(el, s)
      return
    }
    const media = s.media ??= window.matchMedia?.('(prefers-reduced-motion: reduce), (prefers-reduced-transparency: reduce), (forced-colors: active)')
    if (!motionAllowed(media)) {
      clearReel(el, s)
      return
    }

    // Measure at the start of a roll only. Retargeting a moving drum should
    // never force layout on each pointermove or wheel event.
    if (!s.tokens) {
      const input = el.previousElementSibling
      if (!el.getClientRects().length || (input?.tagName === 'INPUT' && input.scrollWidth > input.clientWidth)) {
        clearReel(el, s)
        return
      }
      const em = parseFloat(getComputedStyle(el).fontSize) || 16
      s.tokens = { offset: REEL.sideOffset * em, sideBlur: sideBlur(em), centerBlur: REEL.centerBlur * em, anticLift: REEL.anticLift * em }
    }
    if (s.raf) cancelAnimationFrame(s.raf)
    const o = s.tokens
    const before = s.cols
    const oldDigits = previous.replace(/\D/g, '')
    const digits = text.replace(/\D/g, '')
    const shift = integerLength(previous) - integerLength(text)
    // During a scrub reuse all cells until the formatted shape changes.
    const cols = before && previous.replace(/\d/g, '#') === text.replace(/\d/g, '#')
      ? before : buildColumns(el, text)
    s.cols = cols
    const now = performance.now()
    cols.forEach((c, i) => {
      const was = before?.[i + shift]
      const digit = Number(digits[i])
      if (was && was.digit === digit) {
        if (c !== was) {
          Object.assign(c, was, { cells: c.cells })
          if (c.done || c.start >= now) rest(c, c.pos)
          else step(c, now, o)
        }
        return
      }
      c.digit = digit
      c.carried = !!was && !was.done
      c.from = was && c.carried ? ((was.pos % 10) + 10) % 10 : Number(oldDigits[i + shift] ?? 0)
      c.landAt = undefined
      c.landFrom = undefined
      c.dir = dir
      c.total = (((c.digit - c.from) * dir) % 10 + 10) % 10
      // A drum caught a hair past its digit goes back to it, not all the way round.
      if (c.carried && c.total > 9.5) {
        c.dir = -dir
        c.total = 10 - c.total
      }
      c.start = c.carried ? now : now + i * REEL.stagger
      c.done = !c.carried && c.from === c.digit
      if (c.carried) step(c, now + 0.01, o)
      else rest(c, c.from)
    })

    const tick = () => {
      const t = performance.now()
      let running = false
      if (motionAllowed(media)) {
        for (const c of cols) if (step(c, t, o)) running = true
      }
      if (running) s.raf = requestAnimationFrame(tick)
      else clearReel(el, s)
    }
    tick()
  }, [text, value, paused])

  useLayoutEffect(() => {
    const s = state.current
    const el = reel.current
    return () => clearReel(el, s)
  }, [])

  return <span ref={reel} data-liquid-counter="" aria-hidden="true" />
}
