import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PanelResizeHandle from '../../src/components/shared/PanelResizeHandle';
import { createHostRenderer, node } from './reactHostRenderer';

const presence = vi.hoisted(() => ({ current: true }));
vi.mock('framer-motion', () => ({ useIsPresent: () => presence.current }));

let unmount: (() => Promise<void>) | undefined;

afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  vi.unstubAllGlobals();
});

async function mount(edge: 'left' | 'right') {
  presence.current = true;
  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  const classes = new Set<string>();
  const view = new EventTarget();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('window', view);
  vi.stubGlobal('document', { body: { classList: {
    add: (name: string) => classes.add(name),
    remove: (name: string) => classes.delete(name),
    contains: (name: string) => classes.has(name),
  } } });
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++frameId, callback);
    return frameId;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  const flush = () => {
    const current = [...frames.values()];
    frames.clear();
    current.forEach((callback) => callback(0));
  };
  const handle = {
    parentElement: { getBoundingClientRect: vi.fn(() => ({ width: 460 })) },
    setPointerCapture: vi.fn(), hasPointerCapture: () => true, releasePointerCapture: vi.fn(),
  };
  const onResize = vi.fn();
  const renderer = createHostRenderer();
  const container = node('root');
  const root = renderer.createRoot(container);
  const render = async (resize = onResize) => {
    await act(async () => {
      renderer.updateContainer(<PanelResizeHandle edge={edge} minWidth={320} maxWidth={720} onResize={resize} />, root, null);
    });
  };
  unmount = async () => { await act(async () => { renderer.updateContainer(null, root, null); }); };
  await render();
  const fire = (name: string, clientX = 200, pointerId = 7, button = 0) => {
    const type = name.slice(2).toLowerCase();
    const handler = container.children[0].props[name] as (event: unknown) => void;
    handler({ type, clientX, button, pointerId, currentTarget: handle, stopPropagation: vi.fn(), preventDefault: vi.fn() });
  };
  return { fire, flush, render, onResize, frames, view, classes, handle };
}

describe('PanelResizeHandle', () => {
  it.each(['left', 'right'] as const)('coalesces moves on the %s edge and applies the release position', async (edge) => {
    const { fire, flush, onResize, frames, classes, handle } = await mount(edge);
    const sign = edge === 'right' ? 1 : -1;
    fire('onPointerDown', 200, 7, 2);
    expect(handle.setPointerCapture).not.toHaveBeenCalled();
    fire('onPointerDown');
    expect(classes.has('chat-panel-resizing')).toBe(true);
    fire('onPointerMove', 250, 8);
    fire('onPointerUp', 250, 8);
    expect(frames.size).toBe(0);
    for (let i = 1; i <= 96; i++) fire('onPointerMove', 200 + sign * i);
    expect(frames.size).toBe(1);
    expect(onResize).not.toHaveBeenCalled();
    flush();
    expect(onResize).toHaveBeenCalledExactlyOnceWith(556);
    fire('onPointerMove', 200 + sign * 96.3);
    flush();
    expect(onResize).toHaveBeenCalledOnce();
    fire('onPointerMove', 200 + sign * 800);
    flush();
    fire('onPointerMove', 200 - sign * 400);
    flush();
    fire('onPointerMove', 200 + sign * 23);
    fire('onPointerUp', 200 + sign * 25);
    expect(onResize.mock.calls).toEqual([[556], [720], [320], [485]]);
    expect(handle.parentElement.getBoundingClientRect).toHaveBeenCalledOnce();
    expect(frames.size).toBe(0);
    expect(classes.size).toBe(0);
    expect(handle.releasePointerCapture).toHaveBeenCalledExactlyOnceWith(7);
  });

  it.each(['onPointerCancel', 'onLostPointerCapture', 'blur', 'exit', 'unmount'])('discards pending work on %s', async (reason) => {
    const { fire, flush, render, onResize, view, frames, classes, handle } = await mount('left');
    fire('onPointerDown');
    fire('onPointerMove', 140);
    expect(frames.size).toBe(1);
    if (reason === 'blur') view.dispatchEvent(new Event('blur'));
    else if (reason === 'exit') { presence.current = false; await render(); }
    else if (reason === 'unmount') { await unmount!(); unmount = undefined; }
    else fire(reason);
    expect(frames.size).toBe(0);
    flush();
    expect(onResize).not.toHaveBeenCalled();
    expect(classes.size).toBe(0);
    expect(handle.releasePointerCapture).toHaveBeenCalledExactlyOnceWith(7);
  });

  it('delivers a pending width to the latest committed callback', async () => {
    const { fire, flush, render, onResize } = await mount('right');
    const next = vi.fn();
    fire('onPointerDown');
    fire('onPointerMove', 240);
    await render(next);
    flush();
    expect(onResize).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledExactlyOnceWith(500);
  });
});
