import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import GlassCounter from '../../src/components/shared/GlassCounter';
import GlassCounterReel from '../../src/vendor/liquid-glass/glass-counter';

const hooks = vi.hoisted(() => ({
  refs: [] as { current: unknown }[],
  cursor: 0,
  effects: [] as Array<() => void | (() => void)>,
}));
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useRef: (initial: unknown) => hooks.refs[hooks.cursor++] ??= { current: initial },
  useLayoutEffect: (callback: () => void | (() => void), deps: unknown[]) => {
    if (deps.length || !hooks.refs[0].current) hooks.effects.push(callback);
  },
}));

class Span {
  children: Span[] = [];
  className = '';
  textContent = '';
  style: Record<string, string> = {};
  getClientRects = vi.fn(() => [{}]);
  appendChild(child: Span) { this.children.push(child); }
  replaceChildren() { this.children = []; }
}

let reel: Span;
let time: number;
let dispose: (() => void) | undefined;
const frames = new Map<number, () => void>();
const reduced = { matches: false };
const skipMotion = vi.fn(() => false);

function render(text: string, paused = false) {
  hooks.cursor = 0;
  GlassCounterReel({ value: Number(text), text, paused });
  hooks.refs[0].current = reel;
  for (const effect of hooks.effects.splice(0)) {
    const cleanup = effect();
    if (cleanup) dispose = cleanup;
  }
}

function advance(ms: number) {
  time += ms;
  const queued = [...frames.values()];
  frames.clear();
  queued.forEach(callback => callback());
}

beforeEach(() => {
  reel = new Span();
  hooks.refs = [];
  time = 0;
  let nextId = 0;
  reduced.matches = false;
  skipMotion.mockReturnValue(false);
  vi.stubGlobal('performance', { now: () => time });
  vi.stubGlobal('document', { createElement: () => new Span(), documentElement: { matches: skipMotion } });
  vi.stubGlobal('window', { matchMedia: () => reduced });
  vi.stubGlobal('getComputedStyle', vi.fn(() => ({ fontSize: '12px' })));
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => {
    frames.set(++nextId, callback);
    return nextId;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
});

afterEach(() => {
  dispose?.();
  frames.clear();
  vi.unstubAllGlobals();
});

describe('Liquid Glass 数字动效', () => {
  it('服务端直接输出格式化文本，保留小数精度', () => {
    expect(renderToStaticMarkup(<GlassCounter value={-1.5} text="-1.500" />)).toBe('-1.500');
    expect(frames.size).toBe(0);
  });

  it('只在变化时滚动，连续改向复用同一组数位与测量，结束后释放', () => {
    render('24');
    expect(reel.children).toHaveLength(0);
    expect(frames.size).toBe(0);
    render('25');
    const [tens, ones] = reel.children;
    advance(150);
    expect(tens.children[1].style.transform).toBe('none');
    expect(ones.children.some(cell => cell.style.transform.includes('translateY'))).toBe(true);
    expect(ones.children.some(cell => cell.style.filter.includes('blur'))).toBe(true);
    render('23');
    expect(frames.size).toBe(1);
    expect(reel.children[1]).toBe(ones);
    expect(getComputedStyle).toHaveBeenCalledTimes(1);
    expect(reel.getClientRects).toHaveBeenCalledTimes(1);
    advance(1500);
    advance(900);
    expect(frames.size).toBe(0);
    expect(reel.children).toHaveLength(0);
  });

  it('跨位时对齐负号、小数点及未变化的数位，编辑立即中止，卸载取消帧', () => {
    render('-9.50');
    render('-10.50');
    expect(reel.children[0].textContent).toBe('-');
    expect(reel.children[2].children[1].textContent).toBe('9');
    expect(reel.children[3].textContent).toBe('.');
    expect(reel.children[4].children[1].textContent).toBe('5');
    expect(reel.children[5].children[1].textContent).toBe('0');
    render('-10.50', true);
    expect(reel.children).toHaveLength(0);
    expect(frames.size).toBe(0);
    render('-10.50');
    expect(frames.size).toBe(0);
    render('-10.00');
    expect(frames.size).toBe(1);
    dispose?.();
    expect(frames.size).toBe(0);
  });

  it('减少动效或性能模式时直接显示真实值，途中切换也停止', () => {
    render('0');
    reduced.matches = true;
    render('1');
    expect(frames.size).toBe(0);
    reduced.matches = false;
    render('2');
    expect(frames.size).toBe(1);
    skipMotion.mockReturnValue(true);
    advance(16);
    expect(reel.children).toHaveLength(0);
    render('3');
    expect(frames.size).toBe(0);
  });
});
