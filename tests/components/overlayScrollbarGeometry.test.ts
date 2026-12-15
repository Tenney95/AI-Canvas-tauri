import { describe, expect, it } from 'vitest';
import {
  getScrollEdgeAxes,
  getScrollThumbGeometry,
  getScrollViewportBounds,
  hasScrollRange,
} from '../../src/components/shared/overlayScrollbarGeometry';

const viewport = { left: 20, top: 40, right: 320, bottom: 240, width: 300, height: 200 };
const both = { vertical: true, horizontal: true };
const neither = { vertical: false, horizontal: false };

describe('overlay scrollbar visibility', () => {
  it('ignores collapsed viewports and small overflows without discarding a real scroll range', () => {
    expect(hasScrollRange(0, 100)).toBe(false);
    expect(hasScrollRange(100, 99)).toBe(false);
    expect(hasScrollRange(100, 104)).toBe(false);
    expect(hasScrollRange(100, 105)).toBe(true);
  });

  it('only reveals available axes near their actual edges', () => {
    expect(getScrollEdgeAxes(viewport, both, 110, 100)).toEqual(neither);
    expect(getScrollEdgeAxes(viewport, both, 315, 100)).toEqual({ vertical: true, horizontal: false });
    expect(getScrollEdgeAxes(viewport, both, 110, 235)).toEqual({ vertical: false, horizontal: true });
    expect(getScrollEdgeAxes(viewport, both, 315, 235)).toEqual(both);
    expect(getScrollEdgeAxes(viewport, { vertical: true, horizontal: false }, 110, 235)).toEqual(neither);
    expect(getScrollEdgeAxes(viewport, both, 321, 235)).toEqual(neither);
  });

  it('uses scaled client bounds rather than the border box or a clipped ancestor edge', () => {
    const bounds = getScrollViewportBounds({
      offsetWidth: 204, offsetHeight: 104, clientWidth: 200, clientHeight: 100, clientLeft: 2, clientTop: 2,
      getBoundingClientRect: () => ({ left: 17, top: 36, width: 306, height: 208 }),
    } as HTMLElement);
    expect(bounds).toEqual(viewport);
    expect(getScrollEdgeAxes(bounds, both, 250, 100)).toEqual(neither);
    expect(getScrollEdgeAxes(bounds, both, 315, 100).vertical).toBe(true);
  });
});

describe('overlay scrollbar travel', () => {
  it.each([0, 8, 14])('keeps the same drag range with %i pixels reserved at the end', (gap) => {
    const at = (scroll: number) => getScrollThumbGeometry(300, 200, 800, scroll, gap, 16);
    const start = at(-10);
    expect(start.offset).toBe(16);
    expect(start.maxScroll).toBe(600);
    expect(at(300).offset).toBeCloseTo(start.offset + start.maxTravel / 2);
    const end = at(900);
    expect(end.offset).toBeCloseTo(start.offset + start.maxTravel);
    expect(end.offset + end.length).toBeCloseTo(300 - 16 - gap);
  });

  it('preserves travel on short tracks with oversized corners', () => {
    const thumb = getScrollThumbGeometry(24, 24, 240, 216, 14, 40);
    expect(thumb.maxTravel).toBeGreaterThan(0);
    expect(thumb.offset + thumb.length).toBeLessThan(24);
  });
});
