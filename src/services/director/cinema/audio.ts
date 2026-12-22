/** Stereo score and Foley. All sample positions, including motion cues, share the movie clock. */
import type { CinemaScene } from '../../../types/directorCinema';
import { MIX_SAMPLE_RATE as rate, toAudioBuffers, type MixedAudio } from '../../videoAudioMixer';
import { sampleCinemaCamera, samplePosition } from './motion';
import { CINEMA_FPS } from './schema';

const tau = 2 * Math.PI;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
function smooth(v: number) {
  const n = clamp(v, 0, 1);
  return n * n * (3 - 2 * n);
}
const bell = (x: number) => Math.exp(-0.5 * x * x);
const strike = (t: number, attack: number, decay: number) => t > 0 ? smooth(t / attack) * Math.exp(-t / decay) : 0;

// Band-limited, slightly asymmetric harmonic cycles for the bowed and brass voices.
const cycle = 4096;
function instrument(horn: boolean) {
  const wave = new Float32Array(cycle);
  for (let h = 1; h <= 16; h++) {
    const amp = horn ? (h === 2 || h === 3 ? 1.6 : 1) * Math.exp(-h * h / 36) / h ** 1.22
      : (0.78 + 0.28 * Math.cos(1.12 * h)) / h ** 1.16;
    for (let i = 0; i < cycle; i++) wave[i] += amp * Math.sin(tau * i * h / cycle + h * h * 0.43);
  }
  return wave;
}
const strings = instrument(false), horns = instrument(true);

function scoreVoices(scene: CinemaScene, random: () => number) {
  const voices: Array<(t: number, seconds: number) => number> = [];
  const timbre = scene.score;
  const section = (notes: number[], start: number, rise: number, fall: number, end: number, horn = false) => {
    notes.forEach((note, i) => {
      const hz = 440 * 2 ** ((note - 69) / 12);
      const wave = horn ? horns : strings;
      const volume = (horn ? 0.019 : 0.026) / (1 + i * 0.58);
      const pitch = hz * cycle / rate;
      const vibrato = 4.9 + random() * 0.45;
      let p = (1 + random()) * cycle, q = (1 + random()) * cycle;
      voices.push((t, seconds) => {
        if (t < start || t >= end) return 0;
        const envelope = smooth((t - start) / rise) * smooth((end - t) / fall);
        const step = pitch * (1 + (horn ? 0.0013 : 0.0027) * Math.sin(tau * vibrato * seconds));
        p += step * 0.9979;
        q += step * 1.0021;
        const pair = wave[Math.floor(p) & (cycle - 1)] + wave[Math.floor(q) & (cycle - 1)];
        return pair * envelope * volume;
      });
    });
  };
  section([38, 45], -0.45, 2.5, 1.8, 11.8);
  section([53, 57], 0, 1.9, 1.56, 3.76);
  section([34, 50, 60], 2.08, 1.65, 1.1, 5.95);
  section([33, 52, 62], 4.36, 2.67, 0.54, 8.61);
  section([38, 50, 53, 64], 8.48, 0.77, 2.46, 12);
  if (timbre === 'swell') {
    section([41], 2.37, 1.6, 1.3, 5.98, true);
    section([45, 50], 4.91, 2.96, 0.36, 8.58, true);
    section([38, 57], 8.55, 0.67, 2.16, 11.85, true);
  }
  return voices;
}

function motion(scene: CinemaScene) {
  const leader = scene.actors[0];
  const hz = 120;
  let previous = 0;
  const path = Array.from({ length: Math.round(scene.duration * CINEMA_FPS) * (hz / CINEMA_FPS) + 2 }, (_, i) => {
    const t = Math.min(scene.duration, i / hz);
    const camera = sampleCinemaCamera(scene, t);
    const actor = samplePosition(leader.keyframes, t);
    const [x, y, z] = actor.position.map((n, k) => n - camera.position[k]);
    const [dx, , dz] = camera.target.map((n, k) => n - camera.position[k]);
    const distance = Math.hypot(x, y, z);
    const pan = clamp((z * dx - x * dz) / Math.max(0.01, distance * Math.hypot(dx, dz)), -0.88, 0.88);
    const speed = i ? clamp((distance - previous) * hz, -105, 105) : 0;
    previous = distance;
    return { pan, attenuation: Math.min(1, 3.75 / (1 + distance)), doppler: 343 / (343 + speed) };
  });
  return { hz, path };
}

// A two-pole colour filter, kept independent for every noise band and channel.
function noiseBand(random: () => number, lo: number, hi: number) {
  const a = 1 - Math.exp(-tau * lo / rate), b = 1 - Math.exp(-tau * hi / rate);
  const gain = Math.sqrt(6 / b);
  let low = 0, high = 0;
  return () => {
    high += b * (random() - high);
    low += a * (high - low);
    return (high - low) * gain;
  };
}

export async function mixCinemaAudio(scene: CinemaScene, signal: AbortSignal): Promise<MixedAudio> {
  signal.throwIfAborted();
  const length = Math.round(scene.duration * CINEMA_FPS) * (rate / CINEMA_FPS);
  const left = new Float32Array(length), right = new Float32Array(length);
  const { seed, landscape, portal } = scene.environment;
  let rng = (seed ^ 0x4da71c95) || 1;
  const random = () => {
    rng ^= rng << 13; rng ^= rng >>> 17; rng ^= rng << 5;
    return rng / 2147483648;
  };
  const voices = scoreVoices(scene, random);
  const { hz, path } = motion(scene);
  const rail = landscape === 'snow' && scene.actors[0].parts.some((part) => part.id === 'cars');
  const engine = scene.actors[0].parts.some((part) => part.pieces.some((piece) => piece.finish === 'jet'));
  const rumble = noiseBand(random, 36, 136), rotor = noiseBand(random, 83, 340);
  const wind = noiseBand(random, 285, 1390), gust = noiseBand(random, 127, 730);
  const hiss = noiseBand(random, 1300, 6300), air = noiseBand(random, 870, 4510);
  const delay = Math.round(rate * 0.089), echo = Math.round(rate * 0.203);
  const notes = [146.832, 220, 293.665, 349.23, 220, 261.63, 196, 220];
  let phase = 0, peak = 0, trebleL = 0, trebleR = 0, lastYield = performance.now();
  for (let i = 0; i < length; i++) {
    if (i % 8192 === 0 && performance.now() - lastYield > 12) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      signal.throwIfAborted();
      lastYield = performance.now();
    }
    const seconds = i / rate, t = i * 12 / length;
    const index = Math.floor(seconds * hz), f = seconds * hz - index;
    const a = path[index], b = path[index + 1];
    const near = a.attenuation * (1 - f) + b.attenuation * f;
    const pan = a.pan * (1 - f) + b.pan * f;
    const pitch = a.doppler * (1 - f) + b.doppler * f;
    phase += tau / rate * pitch * (1 + 0.006 * Math.sin(31.8 * seconds));
    const env = landscape === 'space' ? 0.06 : landscape === 'snow' ? 0.39
      : 0.52 + 0.28 * bell((t - 5) / 0.63) - 0.19 * smooth((t - 5.2) / 2.18);
    const low = rumble(), mid = gust(), high = hiss();
    const bed = env * (0.019 * low + 0.012 * mid + 0.005 * high) * (1 + 0.2 * Math.sin(2.38 * t));
    const side = env * (0.0067 * wind() + 0.0032 * air());
    const track = 0.25 + 0.75 * Math.cos(phase * 21) ** 4;
    const rush = rail ? (0.024 * Math.sin(phase * 83) + 0.015 * mid * track + 0.011 * high) * (0.34 + 2 * near)
      : engine ? (0.04 * Math.sin(phase * 106) + 0.03 * Math.sin(phase * 161) + 0.017 * Math.sin(phase * 215.6)
        + 0.009 * Math.sin(phase * 428) + 0.056 * rotor() + 0.023 * mid + 0.012 * high) * near : 0;
    let music = 0;
    for (const voice of voices) music += voice(t, seconds);
    if (scene.score === 'pulse') {
      const beat = Math.floor(t * 2);
      const d = (t * 2 - beat) * length / (24 * rate);
      const tone = tau * notes[beat % notes.length] * d;
      music = music * 0.72 + 0.047 * (Math.sin(tone) + 0.25 * Math.sin(tone * 2)) * strike(d, 0.018, 0.18);
    } else if (scene.score === 'ambient') {
      music *= 0.66;
      music += 0.011 * Math.sin(tau * 440.7 * seconds) * bell((t - 6.3) / 2.43);
    }
    let contact = 0, duck = 1;
    if (portal) {
      const d = seconds - 8.61 * length / (12 * rate);
      const drum = tau * (36.708 * d + 4.29 * (1 - Math.exp(-Math.max(0, d) / 0.058)));
      const gather = smooth((t - 5.88) / 2.7) * smooth((8.73 - t) / 0.18);
      const chime = Math.sin(tau * 220 * seconds) + 0.85 * Math.sin(tau * 293.665 * seconds)
        + 0.53 * Math.sin(tau * 587.33 * seconds) + 0.33 * Math.sin(tau * 881.21 * seconds);
      contact = (0.177 * Math.sin(drum) + 0.055 * Math.sin(2 * drum)) * strike(d, 0.016, 0.84)
        + (0.069 * low + 0.052 * mid) * strike(d, 0.013, 0.36) + 0.025 * high * strike(d, 0.012, 0.09)
        + 0.019 * chime * (0.27 * gather + strike(d, 0.017, 1.51)) + 0.025 * low * gather ** 2;
      duck -= 0.58 * bell(d / 0.19);
    }
    // Cross-channel early reflections and a damped stereo tail, followed by a soft peak limiter.
    const dry = (music + bed) * duck + contact;
    const angle = (pan + 1) * Math.PI / 4;
    const width = side + 0.12 * music * Math.sin(1.34 * t);
    const fade = smooth(t / 0.24) * smooth((12 - t) / 1.12);
    trebleL += 0.32 * (0.22 * (right[i - delay] ?? 0) + 0.15 * (left[i - echo] ?? 0) - trebleL);
    trebleR += 0.32 * (0.22 * (left[i - delay - 331] ?? 0) + 0.15 * (right[i - echo - 791] ?? 0) - trebleR);
    left[i] = (dry + width + rush * Math.cos(angle) * duck + trebleL) * fade;
    right[i] = (dry - width + rush * Math.sin(angle) * duck + trebleR) * fade;
    peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
  }
  signal.throwIfAborted();
  const drive = 1.22 / Math.max(0.01, peak);
  for (let i = 0; i < length; i++) {
    left[i] = Math.tanh(left[i] * drive);
    right[i] = Math.tanh(right[i] * drive);
  }
  return { sampleRate: rate, length, channels: [left, right] };
}

export async function cinemaSoundtrack(scene: CinemaScene, signal: AbortSignal): Promise<AudioBuffer> {
  const mixed = await mixCinemaAudio(scene, signal);
  return toAudioBuffers(mixed, scene.duration + 1)[0];
}
