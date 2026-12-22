import { describe, expect, it } from 'vitest';
import { mixCinemaAudio } from '../../../src/services/director/cinema/audio';
import { cinemaExample } from '../../../src/services/director/cinema/blueprints';

function rms(samples: Float32Array, start: number, end: number) {
  const segment = samples.subarray(Math.round(start * 48000), Math.round(end * 48000));
  return Math.sqrt(segment.reduce((sum, v) => sum + v * v, 0) / segment.length);
}

describe('AI 电影动画 · 程序声音', () => {
  it('fits a stereo mix to exactly 288 frames with a timed gate hit, headroom and fades', async () => {
    const mix = await mixCinemaAudio(cinemaExample(), new AbortController().signal);
    expect([mix.sampleRate, mix.length, mix.channels.length]).toEqual([48000, 576000, 2]);
    const [left, right] = mix.channels;
    for (const channel of mix.channels) {
      expect(channel.length).toBe(mix.length);
      expect(channel.every((x) => Number.isFinite(x) && Math.abs(x) < 0.85)).toBe(true);
      expect(Math.abs(channel[0]) + Math.abs(channel.at(-1)!)).toBeLessThan(0.000001);
      expect(rms(channel, 0, 12)).toBeGreaterThan(0.03);
      expect(rms(channel, 8.63, 8.89)).toBeGreaterThan(rms(channel, 8.24, 8.5));
    }
    expect(rms(left.map((x, i) => x - right[i]), 0, 12)).toBeGreaterThan(0.005);
  });

  it('rounds up the last partial frame without reading past the motion samples', async () => {
    const scene = { ...cinemaExample('rail'), duration: 5.021 };
    const signal = new AbortController().signal;
    const first = await mixCinemaAudio(scene, signal);
    const second = await mixCinemaAudio(scene, signal);
    expect(first.length).toBe(121 * 2000);
    expect(first.channels[1].every((x, i) => x === second.channels[1][i])).toBe(true);
    expect(rms(first.channels[0], 1, 4)).toBeGreaterThan(0.03);
    const flight = await mixCinemaAudio({ ...cinemaExample(), duration: scene.duration }, signal);
    expect(rms(first.channels[0].map((x, i) => x - flight.channels[0][i]), 1, 4)).toBeGreaterThan(0.02);
  });

  it('interrupts long mixes before and during synthesis', async () => {
    const before = new AbortController();
    before.abort();
    await expect(mixCinemaAudio(cinemaExample(), before.signal)).rejects.toMatchObject({ name: 'AbortError' });
    const during = new AbortController();
    const mix = mixCinemaAudio(cinemaExample(), during.signal);
    during.abort();
    await expect(mix).rejects.toMatchObject({ name: 'AbortError' });
  });
});
