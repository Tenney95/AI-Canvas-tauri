/** Default parameters for the Canvas halo and catch-light. */

export interface GlowConfig {
  // ── runtime ───────────────────────────────────────────────────────────
  /** Overall halo group opacity multiplier. */
  haloOpMul: number;
  /** Catch-light group intensity multiplier (clamped to 1 after multiply). */
  extraIntensity: number;
  /** Glow opacity at a fully-lit perimeter point. */
  peakOp: number;
  /** Glow opacity at a dark perimeter point. */
  baseOp: number;
  /** Perpendicular inset of the halo from the ring, in CSS px at 1×. */
  inset: number;
  /** Extra outward offset for the catch-light, in CSS px at 1×. */
  extraOutward: number;
  /** Random wander amplitude along the perimeter, at the 140×40 reference. */
  wanderRange: number;
  /** Per-frame lerp toward the wander target. */
  wanderLerp: number;
  /** Per-frame lerp of opacity toward its luminance-driven target. */
  fadeRate: number;
  /** Luminance below which the glow sits at `baseOp`. */
  lumLo: number;
  /** Luminance above which the glow reaches `peakOp`. */
  lumHi: number;
  /** Minimum time at a hotspot before a brighter rival can steal it. */
  minDwellMs: number;
  /** Appear duration, ms. A relocation is a full fade-out at the old spot
   *  then a full fade-in at the new one — the glow never slides. */
  relocFadeMs: number;
  /** Disappear duration, ms. Slower than the appear so a hotspot lingers. */
  relocFadeOutMs: number;
  /** Point-mode (masked text/glyph) intensity multiplier. The mask discards
   *  most of the halo's blur, so what survives inside the strokes needs a
   *  boost to read at all. */
  pointGain: number;

  // ── sprite geometry ───────────────────────────────────────────────────
  /** Half-length of the halo stroke path, at the reference pill. */
  haloHalfLen: number;
  /** Half-length of the catch-light stroke path, at the reference pill. */
  extraHalfLen: number;
  haloStrokeXl: number;
  haloStrokeLg: number;
  haloStrokeMd: number;
  haloStrokeSm: number;
  haloBlurXl: number;
  haloBlurLg: number;
  haloBlurMd: number;
  haloBlurSm: number;
  haloOpXl: number;
  haloOpLg: number;
  haloOpMd: number;
  haloOpSm: number;
  extraStrokeOuter: number;
  extraStrokeCore: number;
  extraBlurOuter: number;
  extraBlurCore: number;
  /** Radius of the radial mask that fades the catch-light's ends. */
  extraFadeR: number;
  extraOpOuter: number;
}

// The `/ 3` values were `EXTRA_SCALE = 1 / 3` applied to the original
// constants (4.0, 2.0, 2.0, 1.35, 13.0, 9.13952).
export const GLOW_DEFAULTS: Readonly<GlowConfig> = Object.freeze({
  haloOpMul: 2.0,
  extraIntensity: 3.51,
  peakOp: 0.85,
  baseOp: 0.34,
  inset: 1.5,
  extraOutward: 1.0,
  wanderRange: 15,
  wanderLerp: 0.0075,
  fadeRate: 0.00875,
  lumLo: 0.08,
  lumHi: 0.32,
  minDwellMs: 1500,
  relocFadeMs: 300,
  relocFadeOutMs: 450,
  pointGain: 2.5,

  haloHalfLen: 7.8,
  extraHalfLen: 9.13952 / 3,
  haloStrokeXl: 26.4,
  haloStrokeLg: 15.6,
  haloStrokeMd: 7.2,
  haloStrokeSm: 3.0,
  haloBlurXl: 8.4,
  haloBlurLg: 4.8,
  haloBlurMd: 2.1,
  haloBlurSm: 0.9,
  haloOpXl: 0.385,
  haloOpLg: 0.595,
  haloOpMd: 0.70,
  haloOpSm: 0.70,
  extraStrokeOuter: 4.0 / 3,
  extraStrokeCore: 2.0 / 3,
  extraBlurOuter: 2.0 / 3,
  extraBlurCore: 1.35 / 3,
  extraFadeR: 13.0 / 3,
  extraOpOuter: 0.85,
});

export const GLOW = GLOW_DEFAULTS;
