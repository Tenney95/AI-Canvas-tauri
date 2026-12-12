/**
 * canvasEdgeStrokeLayer — 回归测试：viewport Canvas edge strokes。
 */
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanvasSharedEdgeModel } from '../../src/types/canvasEdges';

interface Effect {
  deps?: readonly unknown[];
  cleanup?: () => void;
}

const driver = vi.hoisted(() => ({
  refs: [] as Array<{ current: unknown }>,
  effects: [] as Effect[],
  pending: [] as Array<() => void>,
  refIndex: 0,
  effectIndex: 0,
  frames: new Map<number, FrameRequestCallback>(),
  nextFrame: 0,
  paths: [] as string[],
  observers: [] as Array<{ callback: () => void; observe: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }>,
  useStoreApi: vi.fn(),
}));

vi.mock('@xyflow/react', () => ({ useStoreApi: driver.useStoreApi }));

vi.mock('react', async () => ({
  ...await vi.importActual<typeof import('react')>('react'),
  memo: <T,>(component: T) => component,
  useRef: (initial: unknown) => {
    const index = driver.refIndex++;
    driver.refs[index] ??= { current: initial };
    return driver.refs[index];
  },
  useLayoutEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => {
    const index = driver.effectIndex++;
    const previous = driver.effects[index];
    if (previous && deps && deps.length === previous.deps?.length
      && deps.every((dep, i) => Object.is(dep, previous.deps?.[i]))) return;
    driver.pending.push(() => {
      previous?.cleanup?.();
      driver.effects[index] = { deps, cleanup: effect() ?? undefined };
    });
  },
}));

import CanvasEdgeStrokeLayer from '../../src/components/canvas/CanvasEdgeStrokeLayer';
import CanvasMiniMapNodeLayer from '../../src/components/canvas/CanvasMiniMapNodeLayer';

interface ElementTree {
  type: unknown;
  props: Record<string, unknown> & { children?: unknown; ref?: { current: unknown } };
}

function elements(tree: unknown, type: string): ElementTree[] {
  if (Array.isArray(tree)) return tree.flatMap((child) => elements(child, type));
  if (!tree || typeof tree !== 'object' || !('props' in tree)) return [];
  const element = tree as ElementTree;
  return [...(element.type === type ? [element] : []), ...elements(element.props.children, type)];
}

function edge(id = 'ab', path = 'M0 0 C100 0 100 80 200 80', selected = false): CanvasSharedEdgeModel {
  return { edge: { id, source: 'a', target: 'b', selected }, path: [path, 100, 40, 100, 40] } as CanvasSharedEdgeModel;
}

function flushFrames() {
  const callbacks = [...driver.frames.values()];
  driver.frames.clear();
  callbacks.forEach((callback) => callback(0));
}

function pathPoints(source: string) {
  const values = source.match(/[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/gi)?.map(Number) ?? [];
  return Array.from({ length: values.length / 2 }, (_, index) => ({ x: values[index * 2], y: values[index * 2 + 1] }));
}

function fixture(initialModels = [edge()]) {
  const strokes: Array<{ path: Path2D; color: string; width: number }> = [];
  const writeStrokeStyle = vi.fn();
  let strokeStyle = '';
  const ctx = {
    setTransform: vi.fn(), clearRect: vi.fn(),
    stroke: vi.fn((path: Path2D): void => { strokes.push({ path, color: ctx.strokeStyle, width: ctx.lineWidth }); }),
    get strokeStyle() { return strokeStyle; },
    set strokeStyle(value: string) { strokeStyle = value; writeStrokeStyle(value); },
    lineWidth: 0, globalAlpha: 1, lineCap: '', lineJoin: '',
  };
  const viewport = { style: { transform: 'matrix(1,0,0,1,0,0)' } };
  const normal = {};
  const selected = {};
  const media = { addEventListener: vi.fn(), removeEventListener: vi.fn() };
  const view = {
    devicePixelRatio: 2,
    requestAnimationFrame: vi.fn((callback: FrameRequestCallback) => {
      const id = ++driver.nextFrame;
      driver.frames.set(id, callback);
      return id;
    }),
    cancelAnimationFrame: vi.fn((id: number) => { driver.frames.delete(id); }),
    getComputedStyle: vi.fn((probe: unknown) => ({
      stroke: probe === selected ? 'rgb(200, 100, 255)' : 'rgb(60, 70, 80)',
      strokeWidth: probe === selected ? '2' : '1.5', opacity: '1',
    })),
    matchMedia: vi.fn(() => media), addEventListener: vi.fn(), removeEventListener: vi.fn(),
  };
  const canvas = {
    width: 0, height: 0, style: { width: '', height: '', transform: '' },
    dataset: {} as Record<string, string>,
    closest: vi.fn(() => viewport),
    ownerDocument: { defaultView: view, documentElement: {} },
    getContext: vi.fn(() => ctx), addEventListener: vi.fn(), removeEventListener: vi.fn(),
  };
  const state = { width: 400, height: 300, transform: [0, 0, 1] };
  const listeners = new Set<(next: typeof state) => void>();
  const unsubscribe = vi.fn();
  const store = {
    getState: () => state,
    subscribe: vi.fn((listener: (next: typeof state) => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); unsubscribe(); };
    }),
  };
  const onUnavailable = vi.fn();
  const render = (models = initialModels): ReactNode => {
    driver.refIndex = driver.effectIndex = 0;
    const tree = CanvasEdgeStrokeLayer({
      models, store: store as unknown as Parameters<typeof CanvasEdgeStrokeLayer>[0]['store'], zIndex: 0, onUnavailable,
    });
    elements(tree, 'canvas')[0].props.ref!.current = canvas;
    const probes = elements(tree, 'path');
    probes[0].props.ref!.current = normal;
    probes[1].props.ref!.current = selected;
    driver.pending.splice(0).forEach((effect) => effect());
    return tree;
  };
  const notify = () => listeners.forEach((listener) => listener(state));
  const move = (x: number, y: number, zoom: number) => {
    state.transform = [x, y, zoom];
    notify();
    viewport.style.transform = `matrix(${zoom},0,0,${zoom},${x},${y})`;
    driver.observers[0].callback();
    flushFrames();
  };
  return { ctx, strokes, writeStrokeStyle, canvas, viewport, normal, selected, state, view, media, store, listeners, unsubscribe, render, notify, move, onUnavailable };
}

beforeEach(() => {
  driver.refs = []; driver.effects = []; driver.pending = [];
  driver.refIndex = driver.effectIndex = driver.nextFrame = 0;
  driver.frames.clear(); driver.paths = []; driver.observers = [];
  vi.stubGlobal('Path2D', class {
    constructor(source: string) { driver.paths.push(source); }
  });
  vi.stubGlobal('DOMMatrixReadOnly', class {
    a = 1; b = 0; c = 0; d = 1; e = 0; f = 0; is2D = true;
    constructor(value?: string) {
      if (!value) return;
      [this.a, this.b, this.c, this.d, this.e, this.f] = value.slice(7, -1).split(',').map(Number);
    }
  });
  vi.stubGlobal('MutationObserver', class {
    observe = vi.fn(); disconnect = vi.fn();
    readonly callback: () => void;
    constructor(callback: () => void) { this.callback = callback; driver.observers.push(this); }
  });
});

afterEach(() => {
  driver.effects.forEach(({ cleanup }) => cleanup?.());
  vi.unstubAllGlobals();
});

describe('minimap Canvas bitmap', () => {
  it('skips the node scan on drag class changes and redraws on a theme change', () => {
    const f = fixture();
    const readNodes = vi.fn(() => []);
    const state = { get nodes() { return readNodes(); } };
    driver.useStoreApi.mockReturnValue({ getState: () => state, subscribe: () => () => {} });
    vi.stubGlobal('requestAnimationFrame', f.view.requestAnimationFrame);
    vi.stubGlobal('cancelAnimationFrame', f.view.cancelAnimationFrame);
    const tree = CanvasMiniMapNodeLayer({
      width: 180, height: 120,
      geometry: { getViewportRevision: () => state, getNodeDimensions: vi.fn(), nodeHasDimensions: vi.fn() },
    });
    elements(tree, 'canvas')[0].props.ref!.current = {
      ...f.canvas, getContext: () => ({ roundRect: vi.fn() }),
    };
    elements(tree, 'rect')[0].props.ref!.current = {};
    elements(tree, 'foreignObject')[0].props.ref!.current = {};
    driver.pending.splice(0).forEach((effect) => effect());
    expect(readNodes).toHaveBeenCalledOnce();

    const appearance = driver.observers[0];
    const [target, options] = appearance.observe.mock.calls[0];
    expect(target).toBe(f.canvas.ownerDocument.documentElement);
    const publish = (name: string) => {
      if (options.attributeFilter.includes(name)) appearance.callback();
      flushFrames();
    };
    publish('class');
    expect(readNodes).toHaveBeenCalledOnce();
    publish('data-theme');
    expect(readNodes).toHaveBeenCalledTimes(2);
  });
});

describe('viewport Canvas edge strokes', () => {
  it('anchors the padded backing to the same world coordinates as the hit paths', () => {
    const f = fixture([edge('ab', 'M0 1000 C100 1000 100 1080 200 1080')]);
    f.viewport.style.transform = 'matrix(0.25,0,0,0.25,100,-200)';
    f.render();
    flushFrames();
    expect([f.canvas.width, f.canvas.height]).toEqual([1248, 1048]);
    expect(f.canvas.style).toMatchObject({ width: '624px', height: '524px', transform: 'matrix(4,0,0,4,-848,352)' });
    expect(f.ctx.setTransform).toHaveBeenLastCalledWith(0.5, 0, 0, 0.5, 424, -176);
    expect(f.ctx.stroke).toHaveBeenCalled();
    expect(f.onUnavailable).not.toHaveBeenCalled();
  });

  it('reuses the actual bitmap for a covered pan and recenters against the committed transform', () => {
    const f = fixture();
    f.render(); flushFrames();
    f.ctx.stroke.mockClear(); f.ctx.clearRect.mockClear(); f.view.requestAnimationFrame.mockClear();
    const anchor = f.canvas.style.transform;
    f.state.transform = [-140, -10, 1];
    f.notify(); f.notify();
    driver.observers[0].callback(); driver.observers[0].callback();
    expect(driver.frames.size).toBe(0);
    expect(f.view.requestAnimationFrame).not.toHaveBeenCalled();
    // The committed DOM transform intentionally lags the Store publication.
    f.viewport.style.transform = 'matrix(1,0,0,1,30,-20)';
    driver.observers[0].callback();
    flushFrames();
    expect(f.canvas.style.transform).toBe(anchor);
    expect(f.ctx.clearRect).not.toHaveBeenCalled();
    expect(f.ctx.stroke).not.toHaveBeenCalled();
    expect(driver.paths).toHaveLength(1);
    expect(f.canvas.dataset.edgeRasterCount).toBe('1');
    f.viewport.style.transform = 'matrix(1,0,0,1,-140,-10)';
    driver.observers[0].callback();
    expect(f.ctx.setTransform).toHaveBeenLastCalledWith(2, 0, 0, 2, -56, 204);
    expect(f.ctx.stroke).toHaveBeenCalledOnce();
    flushFrames();
    expect(f.canvas.dataset.edgeRasterCount).toBe('2');
  });

  it('coalesces recentering near the gutter and reuses the resize frame callback', () => {
    const layer = fixture();
    layer.render(); flushFrames();
    const initialCallback = layer.view.requestAnimationFrame.mock.calls[0][0];
    layer.view.requestAnimationFrame.mockClear();
    layer.viewport.style.transform = 'matrix(1,0,0,1,100,0)';
    driver.observers[0].callback(); driver.observers[0].callback();
    expect(driver.frames.size).toBe(1);
    expect(layer.canvas.dataset.edgeRasterCount).toBe('1');
    expect(layer.view.requestAnimationFrame).toHaveBeenCalledExactlyOnceWith(initialCallback);
    flushFrames();
    expect(layer.canvas.dataset.edgeRasterCount).toBe('2');
  });

  it('caps ordinary and selected screen widths only above 100% and restores the original scale', () => {
    const f = fixture([edge(), edge('selected', undefined, true)]);
    f.render(); flushFrames();
    for (const [zoom, normalWidth, selectedWidth] of [
      [0.5, 0.75, 1], [1, 1.5, 2], [1.01, 1.5, 2], [2.14, 1.5, 2], [5, 1.5, 2], [1, 1.5, 2], [0.5, 0.75, 1],
    ]) {
      f.strokes.length = 0;
      f.move(0, 0, zoom);
      expect(f.strokes).toHaveLength(2);
      expect(f.strokes[0].width * zoom).toBeCloseTo(normalWidth);
      expect(f.strokes[1].width * zoom).toBeCloseTo(selectedWidth);
      expect(f.strokes[1].color).toBe('rgb(200, 100, 255)');
    }
    expect(f.view.getComputedStyle).toHaveBeenCalledTimes(2);
  });

  it('uses the committed zoom with custom translucent strokes and fractional DPR', () => {
    const f = fixture();
    f.view.devicePixelRatio = 1.5;
    f.view.getComputedStyle.mockReturnValue({ stroke: 'rgba(60, 70, 80, 0.5)', strokeWidth: '3.5', opacity: '0.4' });
    f.viewport.style.transform = 'matrix(2.14,0,0,2.14,0,0)';
    f.render(); flushFrames();
    expect(f.ctx.lineWidth * 2.14).toBeCloseTo(3.5);
    expect(f.ctx.globalAlpha).toBe(0.4);
    expect(f.ctx.strokeStyle).toBe('rgba(60, 70, 80, 0.5)');
    expect(f.ctx.lineCap).toBe('round');
    expect(f.ctx.lineJoin).toBe('round');
    f.move(0, 0, 1);
    expect(f.ctx.lineCap).toBe('butt');
    expect(f.ctx.lineJoin).toBe('miter');
    expect(f.ctx.lineWidth).toBe(3.5);
  });

  it('repaints the full incident edge even without animation, without making it selected', () => {
    const original = edge();
    const other = edge('other');
    const related = { ...original, edge: { ...original.edge, type: 'selected-node-flow',
      data: { selectedNodeFlowAnimated: false } } };
    const f = fixture([original, other]);
    f.render(); flushFrames();
    f.move(0, 0, 2.14);
    const path = f.strokes.at(-2)!.path;
    f.render([related, other]); flushFrames();
    expect(f.strokes.at(-2)).toMatchObject({ color: 'rgb(200, 100, 255)', path });
    expect(f.strokes.at(-2)!.width * 2.14).toBeCloseTo(1.5);
    expect(f.strokes.at(-1)!.color).toBe('rgb(60, 70, 80)');
    f.render([{ ...related, edge: { ...related.edge, selected: true } }, other]); flushFrames();
    expect(f.strokes.at(-2)!.width * 2.14).toBeCloseTo(2);
    f.render([related, other]); flushFrames();
    f.render([original, other]); flushFrames();
    expect(f.strokes.at(-2)!.color).toBe('rgb(60, 70, 80)');
    expect(f.strokes.at(-2)!.path).toBe(path);
    expect(f.view.getComputedStyle).toHaveBeenCalledTimes(2);
  });

  it('sets paint state only on style changes without reordering strokes', () => {
    const layer = fixture([edge('one'), edge('two'), edge('selected', undefined, true), edge('three')]);
    layer.render(); flushFrames();
    const ordinary = 'rgb(60, 70, 80)';
    const selected = 'rgb(200, 100, 255)';
    expect(layer.writeStrokeStyle.mock.calls).toEqual([[ordinary], [selected], [ordinary]]);
    expect(layer.strokes.map(({ color, width }) => [color, width])).toEqual([
      [ordinary, 1.5], [ordinary, 1.5], [selected, 2], [ordinary, 1.5],
    ]);
  });

  it.each([0.1, 0.45, 0.85, 1.2, 5])('sends only nearby cubic geometry to Path2D at zoom %s', (zoom) => {
    const source = 'M-100000,0 C-50000,5 50000,-5 100000,0';
    const f = fixture([edge('long', source)]);
    f.viewport.style.transform = `matrix(${zoom},0,0,${zoom},200,150)`;
    f.render(); flushFrames();
    expect(f.onUnavailable).not.toHaveBeenCalled();
    expect(f.canvas.dataset).toMatchObject({ edgeDrawn: '1', edgeCulled: '0', edgeClipFallbacks: '0' });
    expect(driver.paths).toHaveLength(1);
    const clipped = driver.paths[0];
    expect(clipped).not.toBe(source);
    expect(clipped).toContain('C');
    expect(clipped).not.toContain('L');
    const points = pathPoints(clipped);
    // Original endpoints are far offscreen, but the middle must remain drawn.
    expect(-100000 * zoom + 200).toBeLessThan(0);
    expect(100000 * zoom + 200).toBeGreaterThan(f.state.width);
    const margin = 128 + 4 * zoom + 1;
    for (const point of points) {
      expect(point.x * zoom + 200).toBeGreaterThanOrEqual(-margin);
      expect(point.x * zoom + 200).toBeLessThanOrEqual(f.state.width + margin);
      expect(point.y * zoom + 150).toBeGreaterThanOrEqual(-margin);
      expect(point.y * zoom + 150).toBeLessThanOrEqual(f.state.height + margin);
    }
    expect(f.ctx.stroke).toHaveBeenCalled();
  });

  it('culls a curve whose control bbox overlaps the viewport but whose actual curve misses it', () => {
    const f = fixture([edge('outside', 'M-10000,10000 C-10000,-10000 10000,-10000 10000,10000')]);
    f.viewport.style.transform = 'matrix(1,0,0,1,200,150)';
    f.render(); flushFrames();
    expect(driver.paths).toHaveLength(0);
    expect(f.ctx.stroke).not.toHaveBeenCalled();
    expect(f.canvas.dataset).toMatchObject({ edgeDrawn: '0', edgeCulled: '1', edgeClipFallbacks: '0' });
    expect(f.onUnavailable).not.toHaveBeenCalled();
  });

  it('reuses the overscan window for small pans and recrops for large pans and magnification', () => {
    const f = fixture([edge('long', 'M-100000,0 C-50000,5 50000,-5 100000,0')]);
    f.viewport.style.transform = 'matrix(1,0,0,1,200,150)';
    f.render(); flushFrames();
    expect(driver.paths).toHaveLength(1);
    const initial = driver.paths[0];
    f.move(240, 150, 1);
    expect(driver.paths).toEqual([initial]);
    f.move(-800, 150, 1);
    expect(driver.paths).toHaveLength(2);
    expect(driver.paths[1]).not.toBe(initial);
    // Keep the view centered around world x=1000 while magnifying it.
    f.move(-4800, 150, 5);
    expect(driver.paths).toHaveLength(3);
    const points = pathPoints(driver.paths[2]);
    const xs = points.map(({ x }) => x * 5 - 4800);
    const margin = 128 + 4 * 5 + 1;
    expect(Math.min(...xs)).toBeGreaterThanOrEqual(-margin);
    expect(Math.max(...xs)).toBeLessThanOrEqual(f.state.width + margin);
    expect(f.canvas.dataset.edgeClipFallbacks).toBe('0');
    expect(f.onUnavailable).not.toHaveBeenCalled();
  });

  it('draws a previously offscreen edge before painting a viewport jump', () => {
    const f = fixture([edge('incoming', 'M720 40 L800 60')]);
    f.render(); flushFrames();
    expect(f.canvas.dataset.edgeDrawn).toBe('0');
    f.viewport.style.transform = 'matrix(1,0,0,1,-600,0)';
    driver.observers[0].callback();
    expect(f.canvas.dataset.edgeDrawn).toBe('1');
    expect(f.ctx.stroke).toHaveBeenCalledOnce();
    expect(f.canvas.dataset.edgeRasterCount).toBe('2');
  });

  it('strokes a translucent edge only once even when clipping yields multiple visible subpaths', () => {
    const f = fixture([edge('overlap', 'M-100000,0 C300000,0 -300000,0 100000,0')]);
    f.viewport.style.transform = 'matrix(1,0,0,1,200,150)';
    f.view.getComputedStyle.mockReturnValue({ stroke: 'rgba(60, 70, 80, 0.5)', strokeWidth: '1.5', opacity: '0.4' });
    f.render(); flushFrames();
    expect(driver.paths).toHaveLength(1);
    expect(driver.paths[0].match(/M/g)).toHaveLength(3);
    expect(driver.paths[0].match(/C/g)).toHaveLength(3);
    f.ctx.stroke.mockClear();
    driver.observers[1].callback(); flushFrames();
    expect(f.ctx.stroke).toHaveBeenCalledOnce();
    expect(f.ctx.globalAlpha).toBe(0.4);
    expect(f.ctx.strokeStyle).toBe('rgba(60, 70, 80, 0.5)');
    expect(f.canvas.dataset.edgeDrawn).toBe('1');
    expect(f.onUnavailable).not.toHaveBeenCalled();
  });

  it.each([1, 1.5, 2])('bounds curve input across a continuous 10%%–500%% sweep at DPR %s', (ratio) => {
    const f = fixture([edge('long', 'M-100000,0 C-50000,5 50000,-5 100000,0')]);
    f.view.devicePixelRatio = ratio;
    f.viewport.style.transform = 'matrix(0.1,0,0,0.1,200,150)';
    f.render(); flushFrames();
    for (let step = 10; step <= 500; step++) {
      const zoom = step / 100;
      f.move(200, 150, zoom);
      const source = driver.paths.at(-1)!;
      const xs = pathPoints(source).map(({ x }) => x * zoom + 200);
      expect(source).toContain('C');
      expect(source).not.toContain('L');
      expect(Math.max(...xs) - Math.min(...xs)).toBeLessThanOrEqual((f.state.width + 256) * 1.5 + 1);
      expect(f.canvas.dataset).toMatchObject({ edgeDrawn: '1', edgeClipFallbacks: '0' });
    }
    expect([f.canvas.width, f.canvas.height]).toEqual([Math.ceil(624 * ratio), Math.ceil(524 * ratio)]);
    expect(f.onUnavailable).not.toHaveBeenCalled();
  });

  it('changes selection styling without rebuilding paths and invalidates only moved paths', () => {
    const original = edge();
    const f = fixture([original, edge('cd', 'M10 20 L30 40')]);
    f.render(); flushFrames();
    expect(driver.paths).toHaveLength(2);
    f.render([{ ...original, edge: { ...original.edge, selected: true } }, edge('cd', 'M10 20 L30 40')]);
    flushFrames();
    expect(driver.paths).toHaveLength(2);
    // The first selected edge is drawn before the ordinary second edge.
    expect(f.ctx.stroke.mock.calls.at(-2)?.[0]).toBe(f.ctx.stroke.mock.calls[0][0]);
    expect(f.strokes.at(-2)).toMatchObject({ color: 'rgb(200, 100, 255)', width: 2 });
    expect(f.strokes.at(-1)).toMatchObject({ color: 'rgb(60, 70, 80)', width: 1.5 });
    f.render([edge('ab', 'M1 0 C100 0 100 80 200 80')]);
    flushFrames();
    expect(driver.paths).toHaveLength(3);
    f.render([edge('cd', 'M10 20 L30 40')]);
    flushFrames();
    expect(driver.paths).toHaveLength(4);
  });

  it('keeps an equivalent model group cached and repaints when its order changes', () => {
    const first = edge();
    const second = edge('cd', 'M1 1 L40 10');
    const f = fixture([first, second]);
    f.render(); flushFrames();
    f.render([first, second]); flushFrames();
    f.render([{ ...first, interactive: !first.interactive }, second]); flushFrames();
    expect(f.canvas.dataset.edgeRasterCount).toBe('1');
    f.render([second, first]); flushFrames();
    expect(f.canvas.dataset.edgeRasterCount).toBe('2');
    expect(f.ctx.stroke.mock.calls.at(-2)?.[0]).toBe(f.ctx.stroke.mock.calls[1][0]);
  });

  it('redraws on resize, zoom or DPR change even for an unchanged model group', () => {
    const f = fixture();
    f.render(); flushFrames();
    f.state.width = 401;
    f.notify(); flushFrames();
    expect(f.canvas.dataset.edgeRasterCount).toBe('2');
    f.move(0, 0, 1.5);
    expect(f.canvas.dataset.edgeRasterCount).toBe('3');
    f.view.devicePixelRatio = 1.25;
    const ratioChanged = f.media.addEventListener.mock.calls[0][1];
    ratioChanged(); flushFrames();
    expect(f.canvas.dataset.edgeRasterCount).toBe('4');
    // Fractional DPR requires independent horizontal/vertical scales after integer allocation.
    expect(f.canvas.width).toBe(782);
    const sx = 782 / 625;
    expect(f.ctx.setTransform).toHaveBeenLastCalledWith(1.5 * sx, 0, 0, 1.5 * 1.25, 112 * sx, 112 * 1.25);
    expect(f.onUnavailable).not.toHaveBeenCalled();
  });

  it('uses a sharp viewport-only bitmap when overscan would exceed the memory cap', () => {
    const f = fixture();
    f.state.width = 1920; f.state.height = 1080;
    f.render(); flushFrames();
    expect([f.canvas.width, f.canvas.height]).toEqual([3840, 2160]);
    f.move(1, 0, 1);
    expect(f.canvas.dataset.edgeRasterCount).toBe('2');
    expect(f.onUnavailable).not.toHaveBeenCalled();
  });

  it('preserves viewport resolution above the overscan cap and resumes reuse after resizing', () => {
    const f = fixture();
    f.state.width = 1920; f.state.height = 1080; f.view.devicePixelRatio = 3;
    f.render(); flushFrames();
    expect([f.canvas.width, f.canvas.height]).toEqual([5760, 3240]);
    f.state.width = 400; f.state.height = 300;
    f.notify(); flushFrames();
    expect([f.canvas.width, f.canvas.height]).toEqual([1872, 1572]);
    f.move(20, 0, 1);
    expect(f.canvas.dataset.edgeRasterCount).toBe('2');
    expect(f.onUnavailable).not.toHaveBeenCalled();
  });

  it('ignores drag class changes and refreshes appearance styles while preserving the path cache', () => {
    const f = fixture();
    f.render(); flushFrames();
    f.view.getComputedStyle.mockClear();
    const appearance = driver.observers[1];
    expect(appearance.observe).toHaveBeenCalledWith(f.canvas.ownerDocument.documentElement, {
      attributes: true, attributeFilter: ['style', 'data-theme', 'data-appearance-id'],
    });
    f.view.getComputedStyle.mockReturnValue({ stroke: 'rgb(20, 30, 40)', strokeWidth: '3', opacity: '1' });
    appearance.callback(); appearance.callback();
    flushFrames();
    expect(f.view.getComputedStyle).toHaveBeenCalledTimes(2);
    expect(f.strokes.at(-1)).toMatchObject({ color: 'rgb(20, 30, 40)', width: 3 });
    expect(driver.paths).toHaveLength(1);
  });

  it('cancels queued work and disconnects all live subscriptions on unmount', () => {
    const f = fixture();
    f.render(); flushFrames();
    f.state.width++; f.notify();
    expect(driver.frames.size).toBe(1);
    driver.effects.forEach(({ cleanup }) => cleanup?.());
    driver.effects = [];
    expect(driver.frames.size).toBe(0);
    expect(f.view.cancelAnimationFrame).toHaveBeenCalledOnce();
    expect(f.unsubscribe).toHaveBeenCalledOnce();
    expect(f.listeners.size).toBe(0);
    expect(driver.observers.every(({ disconnect }) => disconnect.mock.calls.length === 1)).toBe(true);
    expect(f.media.removeEventListener).toHaveBeenCalled();
    expect([f.canvas.width, f.canvas.height]).toEqual([0, 0]);
  });

  it('requests SVG fallback once when drawing fails and stops scheduling', () => {
    const f = fixture();
    f.ctx.stroke.mockImplementation(() => { throw new Error('context failure'); });
    f.render(); flushFrames();
    expect(f.onUnavailable).toHaveBeenCalledOnce();
    f.state.width++; f.notify();
    driver.observers[0].callback();
    expect(driver.frames.size).toBe(0);
  });
});
