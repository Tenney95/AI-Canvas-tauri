import { describe, expect, it } from 'vitest';
import { frameProfile } from '../../src/components/settings/appearance/windowFrameOptics';

describe('self-drawn frame refraction', () => {
  it.each([0, 1, 8, 16, 32])('covers the entire 16 px band for radius %i', radius => {
    for (const d of [0, 0.25, 5, 15.75]) {
      const point = frameProfile(0, -40 + d, 110, 40, radius, 16);
      expect(point).not.toBeNull();
      expect(point?.dx).toBeCloseTo(0);
      expect(Number.isFinite(point?.dy)).toBe(true);
    }
    expect(frameProfile(0, -40.25, 110, 40, radius, 16)).toBeNull();
    expect(frameProfile(0, -23.75, 110, 40, radius, 16)).toBeNull();
  });

  it('starts at the seam without a jump and turns continuously around a corner', () => {
    const top = (d: number) => frameProfile(0, -40 + d, 110, 40, 24, 10);
    expect(top(0)?.dy).toBeCloseTo(0);
    expect(top(0.25)!.dy).toBeGreaterThan(-0.1);
    expect(top(5)!.dy).toBeLessThan(-1);
    expect(top(9.75)!.dy).toBeLessThan(top(5)!.dy);
    const q = 19 / Math.sqrt(2);
    const corner = frameProfile(-86 - q, -16 - q, 110, 40, 24, 10)!;
    expect(corner.dx).toBeCloseTo(corner.dy);
    expect(Math.hypot(corner.dx, corner.dy)).toBeCloseTo(-top(5)!.dy);
    expect(frameProfile(-110, -40, 110, 40, 24, 10)).toBeNull();
  });
});
