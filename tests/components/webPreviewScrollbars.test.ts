import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bindWebPreviewScrollbars } from '../../src/components/nodes/webPreviewScrollbars';

const source = (name: string) => readFileSync(new URL('../../' + name, import.meta.url), 'utf8');

describe('网页预览的画布滚动条', () => {
  it('binds both sources at the shared frame and preserves the opaque sandbox', () => {
    const frame = source('src/components/nodes/WebPreviewNode.tsx').match(/<iframe\b[\s\S]+?\/>/)?.[0];
    expect(frame).toContain('sandbox="allow-scripts"');
    expect(frame).toContain('referrerPolicy="no-referrer"');
    expect(frame).toContain('inert={!interactive}');
    expect(frame).toContain('ref={bindWebPreviewScrollbars}');
  });

  it('installs the same UI Kit rules for online and offline navigation without a new command', () => {
    const native = source('src-tauri/src/web_preview.rs');
    const entry = source('src-tauri/src/lib.rs');
    expect(entry.includes('.plugin(web_preview::scrollbar_plugin())')).toBe(true);
    const register = entry.indexOf('_app.handle().plugin(web_preview::scrollbar_plugin())?;');
    expect(register).toBeGreaterThan(-1);
    expect(register).toBeLessThan(entry.indexOf('native_rendering::create_main_window('));
    expect(native.includes('.js_init_script_on_all_frames(')).toBe(true);
    expect(native.includes('include_str!("../../src/styles/ui-kit-scrollbar.css")')).toBe(true);
    expect(source('src/styles/ui-kit.css')).toContain("@import './ui-kit-scrollbar.css';");
    expect(source('src-tauri/src/web_preview_scrollbars.js')).not.toMatch(/__TAURI|\.invoke\(|\.postMessage\(|\bfetch\(/);
  });
});

describe('the isolated preview handshake', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('sends only visual preferences, follows zoom and navigation and cleans up on detach', () => {
    const view = new EventTarget();
    const motion = Object.assign(new EventTarget(), { matches: false });
    const postMessage = vi.fn();
    const disconnect = vi.fn();
    const root = { dataset: { appearanceMotion: 'enabled' } };
    const viewport = {};
    let width = 400;
    const frame = Object.assign(view, {
      contentWindow: { postMessage }, offsetWidth: 800,
      getBoundingClientRect: () => ({ width }), closest: () => viewport,
    }) as unknown as HTMLIFrameElement;
    let notify!: (entries: { target: object }[]) => void;
    let paint!: () => void;
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {}, matchMedia: () => motion });
    vi.stubGlobal('document', { documentElement: root });
    vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: (name: string) => ' ' + name }));
    vi.stubGlobal('MutationObserver', class {
      constructor(listener: typeof notify) { notify = listener; }
      observe = vi.fn();
      disconnect = disconnect;
    });
    vi.stubGlobal('requestAnimationFrame', (callback: () => void) => { paint = callback; return 42; });
    const cancel = vi.fn();
    vi.stubGlobal('cancelAnimationFrame', cancel);
    const release = bindWebPreviewScrollbars(frame);
    expect(postMessage).toHaveBeenCalledWith({
      type: 'ai-canvas:preview-scrollbars', scale: 0.5, reduced: false,
      thumb: '--scrollbar-thumb', hover: '--scrollbar-thumb-hover', active: '--scrollbar-thumb-active',
      fast: '--dur-fast', base: '--transition-base', smooth: '--transition-smooth',
    }, '*');
    notify([{ target: viewport }]);
    paint();
    expect(postMessage).toHaveBeenCalledTimes(1);
    width = 1000;
    notify([{ target: viewport }]);
    paint();
    expect(postMessage.mock.lastCall?.[0].scale).toBe(1.25);
    root.dataset.appearanceMotion = 'reduced';
    notify([{ target: root }]);
    paint();
    expect(postMessage.mock.lastCall?.[0].reduced).toBe(true);
    view.dispatchEvent(new Event('load'));
    expect(postMessage).toHaveBeenCalledTimes(4);
    notify([{ target: root }]);
    release?.();
    expect(disconnect).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledWith(42);
    motion.dispatchEvent(new Event('change'));
    view.dispatchEvent(new Event('load'));
    expect(postMessage).toHaveBeenCalledTimes(4);
  });

  it('does not touch the host, blocked documents, nested frames or forged messages', () => {
    const install = source('src-tauri/src/web_preview_scrollbars.js');
    const listen = vi.fn();
    const top = { addEventListener: listen };
    const child = { addEventListener: listen };
    function run(window: object, parent: object, protocol: string) {
      runInNewContext('(' + install + ')("")', { window, parent, top, location: { protocol } });
    }
    run(top, top, 'https:');
    run(child, {}, 'https:');
    run(child, top, 'chrome-error:');
    run(child, top, 'http:');
    expect(listen).not.toHaveBeenCalled();
    run(child, top, 'https:');
    run(child, top, 'canvas-preview:');
    expect(listen).toHaveBeenCalledTimes(2);
    for (const [event, handler] of listen.mock.calls) {
      expect(event).toBe('message');
      const data = { type: 'ai-canvas:preview-scrollbars', scale: 1 };
      // No document is supplied. Even trying to access it would fail the test.
      handler({ source: top, data, isTrusted: false });
      handler({ source: child, data, isTrusted: true });
      handler({ source: top, data: { type: 'other' }, isTrusted: true });
      handler({ source: top, data: { ...data, scale: NaN }, isTrusted: true });
    }
  });
});
