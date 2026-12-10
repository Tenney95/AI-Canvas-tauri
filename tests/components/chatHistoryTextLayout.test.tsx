/**
 * 已完成纯文本回复的离屏占位，以及无法可靠测量时的原生布局回退。
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ChatMarkdown from '../../src/components/chat/ChatMarkdown';

const runtime = vi.hoisted(() => ({
  element: undefined as HTMLDivElement | undefined,
  effects: [] as Array<() => void | (() => void)>,
  prepare: vi.fn((text: string) => ({ text })),
  layout: vi.fn((_prepared: { text: string }, width: number, lineHeight: number) => ({
    height: (width < 400 ? 4 : 2) * lineHeight,
    lineCount: width < 400 ? 4 : 2,
  })),
}));

vi.mock('react', async (importOriginal) => ({
  ...await importOriginal<typeof import('react')>(),
  useRef: <T,>(initial: T) => ({ current: initial === null ? runtime.element : initial }),
  useEffect: (effect: () => void | (() => void)) => { runtime.effects.push(effect); },
  useLayoutEffect: (effect: () => void | (() => void)) => { runtime.effects.push(effect); },
}));
vi.mock('@chenglou/pretext', () => ({
  prepare: runtime.prepare,
  layout: runtime.layout,
  clearCache: vi.fn(),
  setLocale: vi.fn(),
}));
vi.mock('@iconify/react', () => ({ Icon: () => null }));
vi.mock('../../src/components/chat/ChatReferenceText', () => ({ default: ({ value }: { value: string }) => value }));
vi.mock('../../src/i18n', () => ({ getLocale: () => 'zh-CN', useT: () => (text: string) => text }));

const observers = new Map<Element, ResizeObserverCallback>();
const cleanup: Array<() => void> = [];
const plainText = '山风吹过山谷，镜头沿着石阶慢慢推进。'.repeat(36);

class TestResizeObserver {
  private readonly callback: ResizeObserverCallback;

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
  }

  observe(element: Element) {
    observers.set(element, this.callback);
  }

  unobserve(element: Element) {
    if (observers.get(element) === this.callback) observers.delete(element);
  }

  disconnect() {
    for (const [element, callback] of observers) {
      if (callback === this.callback) observers.delete(element);
    }
  }
}

function setupElement({ supported = true, height = 40 } = {}) {
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrameId = 0;
  const timers = new Map<number, { callback: () => void; at: number }>();
  let now = 0;
  let nextTimerId = 0;
  const style = { contentVisibility: '', containIntrinsicBlockSize: '' };
  const contentRect = { width: 520, height };
  const computed = {
    font: '400 13px Arial',
    fontFamily: 'Arial',
    fontStyle: 'normal',
    fontWeight: '400',
    fontSize: '13px',
    lineHeight: '20px',
    letterSpacing: 'normal',
    marginTop: '0px',
    marginBottom: '0px',
    marginBlockStart: '0px',
    marginBlockEnd: '0px',
  };
  const ownerDocument = Object.assign(new EventTarget(), {
    documentElement: { lang: 'zh-CN' },
    fonts: Object.assign(new EventTarget(), { status: 'loaded', check: () => true, ready: Promise.resolve() }),
    defaultView: {
      ResizeObserver: TestResizeObserver,
      CSS: { supports: () => supported },
      navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/149.0' },
      getComputedStyle: () => computed,
      requestAnimationFrame(callback: FrameRequestCallback) {
        const frameId = ++nextFrameId;
        frames.set(frameId, callback);
        return frameId;
      },
      cancelAnimationFrame(frameId: number) { frames.delete(frameId); },
      setTimeout(callback: () => void, delay: number) {
        const timerId = ++nextTimerId;
        timers.set(timerId, { callback, at: now + delay });
        return timerId;
      },
      clearTimeout(timerId?: number) { if (timerId !== undefined) timers.delete(timerId); },
    },
  });
  const paragraph = { getBoundingClientRect: () => contentRect };
  const element = {
    ownerDocument,
    firstElementChild: paragraph,
    children: [paragraph],
    querySelectorAll: () => [paragraph],
    isConnected: true,
    style,
    getBoundingClientRect: () => contentRect,
    get clientWidth() { return contentRect.width; },
    get clientHeight() { return contentRect.height; },
  } as unknown as HTMLDivElement;
  runtime.element = element;
  vi.stubGlobal('window', ownerDocument.defaultView);
  vi.stubGlobal('document', ownerDocument);
  vi.stubGlobal('navigator', ownerDocument.defaultView.navigator);
  vi.stubGlobal('CSS', ownerDocument.defaultView.CSS);
  vi.stubGlobal('ResizeObserver', TestResizeObserver);
  vi.stubGlobal('getComputedStyle', ownerDocument.defaultView.getComputedStyle);
  return {
    element,
    style,
    get pendingFrames() { return frames.size; },
    get pendingTimers() { return timers.size; },
    advanceTime(milliseconds: number) {
      now += milliseconds;
      for (const [timerId, timer] of timers) {
        if (timer.at > now) continue;
        timers.delete(timerId);
        timer.callback();
      }
    },
    flushFrame() {
      const callbacks = [...frames.values()];
      frames.clear();
      for (const callback of callbacks) callback(0);
    },
    resize(width: number, blockSize: number) {
      contentRect.width = width;
      contentRect.height = blockSize;
      const size = [{ inlineSize: width, blockSize }];
      const entry: ResizeObserverEntry = {
        target: element,
        contentRect: contentRect as DOMRectReadOnly,
        contentBoxSize: size,
        borderBoxSize: size,
        devicePixelContentBoxSize: size,
      };
      observers.get(element)?.([entry], {} as ResizeObserver);
    },
  };
}

function renderHistory(value: string, optimizeHistoryText: boolean) {
  // 用展开对象传递新属性，旧版组件可进入同一个观察行为断言。
  const props = { value, optimizeHistoryText };
  const html = renderToStaticMarkup(<ChatMarkdown {...props} />);
  for (const effect of runtime.effects.splice(0)) {
    const dispose = effect();
    if (dispose) cleanup.push(dispose);
  }
  return html;
}

beforeEach(() => {
  observers.clear();
  runtime.prepare.mockClear();
  runtime.layout.mockClear();
});

afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
  runtime.effects.length = 0;
  runtime.element = undefined;
});

describe('已完成的长篇纯文本消息', () => {
  it('保留正文并复用已预处理文字更新离屏高度', async () => {
    const body = setupElement();
    expect(renderHistory(plainText, true)).toContain(plainText);
    await vi.waitFor(() => expect(observers.has(body.element)).toBe(true));
    body.resize(520, 40);
    expect(body.style.contentVisibility).toBe('');
    expect(body.pendingFrames).toBe(1);
    body.flushFrame();
    expect(body.style.contentVisibility).toBe('auto');
    expect(body.style.containIntrinsicBlockSize).toBe('auto 40px');
    body.resize(420, 40);
    body.advanceTime(100);
    body.resize(320, 80);
    expect(body.pendingTimers).toBe(1);
    body.advanceTime(119);
    expect(runtime.layout).toHaveBeenCalledOnce();
    expect(body.pendingFrames).toBe(0);
    expect(body.style.containIntrinsicBlockSize).toBe('auto 40px');
    body.advanceTime(1);
    expect(body.pendingTimers).toBe(0);
    expect(body.pendingFrames).toBe(1);
    body.flushFrame();
    expect(body.style.containIntrinsicBlockSize).toBe('auto 80px');
    expect(runtime.prepare).toHaveBeenCalledOnce();
    expect(runtime.layout.mock.calls.map(([, width]) => width)).toEqual([520, 320]);
  });

  it.each([
    ['未选择优化的消息', plainText, false],
    ['短消息', '短消息', true],
    ['含格式文本的消息', '**重要** ' + plainText, true],
    ['含表格的消息', plainText + '\n\n| 镜头 | 内容 |\n|---|---|\n| 1 | 山谷 |', true],
  ])('%s继续用原生布局', async (_label, value, optIn) => {
    const body = setupElement();
    renderHistory(value, optIn);
    await vi.dynamicImportSettled();
    expect(observers.has(body.element)).toBe(false);
    expect(body.style.contentVisibility).toBe('');
    expect(runtime.prepare).not.toHaveBeenCalled();
  });

  it('测量和实际布局不一致时保留原生高度', async () => {
    const body = setupElement({ height: 240 });
    renderHistory(plainText, true);
    await vi.waitFor(() => expect(observers.has(body.element)).toBe(true));
    body.resize(520, 240);
    await vi.waitFor(() => expect(runtime.layout).toHaveBeenCalled());
    body.flushFrame();
    expect(body.style.contentVisibility).toBe('');
    expect(body.style.containIntrinsicBlockSize).toBe('');
  });

  it('Pretext 无法读取 Canvas 文字度量时继续使用原生布局', async () => {
    const body = setupElement();
    runtime.prepare.mockImplementationOnce(() => { throw new Error('Canvas text metrics unavailable'); });
    expect(renderHistory(plainText, true)).toContain(plainText);
    await vi.waitFor(() => expect(observers.has(body.element)).toBe(true));
    body.resize(520, 40);
    await vi.waitFor(() => expect(runtime.prepare).toHaveBeenCalledOnce());
    body.flushFrame();
    expect(body.style.contentVisibility).toBe('');
    expect(body.style.containIntrinsicBlockSize).toBe('');
  });

  it('卸载后取消尚未写入的离屏样式', async () => {
    const body = setupElement();
    renderHistory(plainText, true);
    await vi.waitFor(() => expect(observers.has(body.element)).toBe(true));
    body.resize(520, 40);
    expect(body.pendingFrames).toBe(1);
    const dispose = cleanup.pop();
    expect(dispose).toBeTypeOf('function');
    dispose?.();
    expect(observers.has(body.element)).toBe(false);
    expect(body.pendingFrames).toBe(0);
    body.flushFrame();
    expect(body.style.contentVisibility).toBe('');
    expect(body.style.containIntrinsicBlockSize).toBe('');
  });

  it('卸载后取消宽度稳定前尚未测量的更新', async () => {
    const body = setupElement();
    renderHistory(plainText, true);
    await vi.waitFor(() => expect(observers.has(body.element)).toBe(true));
    body.resize(520, 40);
    body.flushFrame();
    body.resize(320, 80);
    expect(body.pendingTimers).toBe(1);
    const dispose = cleanup.pop();
    expect(dispose).toBeTypeOf('function');
    dispose?.();
    expect(body.pendingTimers).toBe(0);
    body.advanceTime(120);
    expect(runtime.layout).toHaveBeenCalledOnce();
    expect(body.pendingFrames).toBe(0);
    expect(body.style.containIntrinsicBlockSize).toBe('');
  });

  it('浏览器缺少所需特性时不启用测量', () => {
    const body = setupElement({ supported: false });
    renderHistory(plainText, true);
    expect(observers.has(body.element)).toBe(false);
    expect(body.style.contentVisibility).toBe('');
    expect(runtime.prepare).not.toHaveBeenCalled();
  });
});
