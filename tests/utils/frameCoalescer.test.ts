/** frameCoalescer — 连续拖拽仅预览最新输入，取消和松手后不回放旧预览。 */
import { describe, expect, it, vi } from 'vitest';
import { createFrameCoalescer } from '../../src/utils/frameCoalescer';

function frames() {
  const callbacks = new Map<number, FrameRequestCallback>();
  let id = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callbacks.set(++id, callback); return id; });
  vi.stubGlobal('cancelAnimationFrame', (key: number) => callbacks.delete(key));
  return { callbacks, flush() { const batch = [...callbacks.values()]; callbacks.clear(); batch.forEach((callback) => callback(0)); } };
}

describe('drag preview frames', () => {
  it('coalesces a burst without delaying the next frame', () => {
    const clock = frames(), run = vi.fn();
    const preview = createFrameCoalescer(run);
    preview.schedule({ x: 1 }); preview.schedule({ x: 2 }); preview.schedule({ x: 3 });
    expect(clock.callbacks.size).toBe(1);
    expect(run).not.toHaveBeenCalled();
    clock.flush();
    expect(run).toHaveBeenCalledExactlyOnceWith({ x: 3 });
    preview.schedule({ x: 4 }); clock.flush();
    expect(run).toHaveBeenLastCalledWith({ x: 4 });
  });

  it('reuses the frame callback and preserves undefined and reentrant input', () => {
    const clock = frames();
    const run = vi.fn<(value: string | undefined) => void>();
    const preview = createFrameCoalescer(run);
    run.mockImplementationOnce(() => preview.schedule('next'));

    preview.schedule(undefined);
    const firstCallback = clock.callbacks.values().next().value;
    clock.flush();
    expect(run).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(clock.callbacks.size).toBe(1);
    expect(clock.callbacks.values().next().value).toBe(firstCallback);

    clock.flush();
    expect(run).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenLastCalledWith('next');
  });

  it('flushes the latest input immediately and leaves reentrant work for the next frame', () => {
    const clock = frames(), run = vi.fn<(value: string) => void>();
    const preview = createFrameCoalescer(run);
    run.mockImplementationOnce(() => preview.schedule('next gesture'));
    preview.schedule('old'); preview.schedule('last');

    preview.flush();
    expect(run).toHaveBeenCalledExactlyOnceWith('last');
    expect(clock.callbacks.size).toBe(1);
    clock.flush();
    preview.flush();
    expect(run.mock.calls).toEqual([['last'], ['next gesture']]);
  });

  it('drops queued work on stop, blur or project change, and accepts a new gesture', () => {
    const clock = frames(), run = vi.fn();
    const preview = createFrameCoalescer(run);
    preview.schedule('old'); preview.cancel(); clock.flush();
    expect(run).not.toHaveBeenCalled();
    preview.schedule('new'); clock.flush();
    expect(run).toHaveBeenCalledExactlyOnceWith('new');
    preview.cancel();
  });
});
