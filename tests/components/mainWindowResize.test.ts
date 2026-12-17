import { readdirSync, readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const app = readFileSync(new URL('../../src/App.tsx', import.meta.url), 'utf8');
const css = readFileSync(new URL('../../src/styles/base.css', import.meta.url), 'utf8');

describe('Windows 无边框主窗缩放', () => {
  it('仅 Windows 主窗切换移动和缩放入口，其他窗口保留原分派', () => {
    const source = readFileSync(new URL('../../src-tauri/vendor/tauri/src/window/mod.rs', import.meta.url), 'utf8');
    const move = source.slice(source.indexOf('pub fn start_dragging('), source.indexOf('pub fn start_resize_dragging('));
    const resize = source.slice(source.indexOf('pub fn start_resize_dragging('), source.indexOf('pub fn set_overlay_icon('));
    for (const method of [move, resize]) {
      expect(method).toMatch(/#\[cfg\(windows\)\]\s+if self\.label\(\) == "main"/);
    }
    expect(move).toContain('return windows_drag::start(self, None)');
    expect(resize).toContain('return windows_drag::start(self, Some(direction))');
    expect(move).toContain('dispatcher.start_dragging()');
    expect(resize).toMatch(/dispatcher\s*\.start_resize_dragging\(direction\)/);
  });

  it('顶栏连续按下无需等前一次松开，双击仍最大化，按钮和右键不触发移动', () => {
    const script = readFileSync(new URL('../../src-tauri/vendor/tauri/src/window/scripts/drag.js', import.meta.url), 'utf8');
    const commands: string[] = [];
    const events = new EventTarget();
    class Element {
      readonly tagName: string;
      readonly drag?: string;
      constructor(tagName: string, drag?: string) { this.tagName = tagName; this.drag = drag; }
      getAttribute(key: string) { return key === 'data-tauri-drag-region' ? this.drag ?? null : null; }
      hasAttribute(key: string) { return this.getAttribute(key) !== null; }
    }
    runInNewContext(script, {
      document: events, HTMLElement: Element, __TEMPLATE_os_name__: 'windows',
      window: { __TAURI_INTERNALS__: { invoke: (command: string) => commands.push(command) } },
    });
    const bar = new Element('DIV', 'true');
    function press(detail: number, button = 0, path = [bar]) {
      const event = Object.assign(new Event('mousedown', { cancelable: true }), { detail, button, composedPath: () => path });
      events.dispatchEvent(event);
      return event.defaultPrevented;
    }
    expect(press(1)).toBe(true);
    expect(press(1)).toBe(true);
    expect(press(2)).toBe(true);
    expect(press(1, 2)).toBe(false);
    expect(press(1, 0, [new Element('BUTTON'), new Element('HEADER', 'deep')])).toBe(false);
    expect(commands).toEqual([
      'plugin:window|start_dragging', 'plugin:window|start_dragging', 'plugin:window|internal_toggle_maximize',
    ]);
  });

  it('只向本地 Windows 主窗授权原生缩放', () => {
    const directory = new URL('../../src-tauri/capabilities/', import.meta.url);
    const permission = 'core:window:allow-start-resize-dragging';
    const grants = readdirSync(directory)
      .filter(name => name.endsWith('.json'))
      .map(name => JSON.parse(readFileSync(new URL(name, directory), 'utf8')))
      .filter(cap => cap.permissions.some((p: string | { identifier: string }) =>
        (typeof p === 'string' ? p : p.identifier) === permission));
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({
      identifier: 'main-window-resize', platforms: ['windows'], windows: ['main'], permissions: [permission],
    });
    expect(grants[0].local).not.toBe(false);
    expect(grants[0].remote).toBeUndefined();
    expect(grants[0].webviews).toBeUndefined();
  });

  it('八个方向只响应主鼠标左键按下，不在鼠标移动时发送缩放命令', () => {
    const handles = app.slice(app.indexOf('const resizeDirections'), app.indexOf('export default function App'));
    for (const direction of ['North', 'South', 'East', 'West', 'NorthEast', 'NorthWest', 'SouthEast', 'SouthWest']) {
      expect(handles).toContain(`'${direction}'`);
    }
    expect(handles).toContain('onPointerDown=');
    expect(handles).toContain("!event.isPrimary || event.pointerType !== 'mouse' || event.button !== 0");
    expect(handles).toContain('handle.startResizeDragging(direction)');
    expect(handles).not.toMatch(/pointermove|mousemove/i);
    expect(handles).toContain("win.label !== 'main'");
    expect(handles).toContain('win.isFullscreen()');
    expect(handles).toContain('document.fullscreenElement');
  });

  it('命中层独立于玻璃和裁切内容，悬浮侧栏保留真实窗口左沿', () => {
    expect(app).toContain("isTauri && !isMaximized && document.documentElement.dataset.os === 'windows' && <MainWindowResizeHandles");
    expect(app.indexOf('<MainWindowResizeHandles')).toBeLessThan(app.indexOf('app-shell__content'));
    expect(css).toContain('--resize-edge: max(5px, var(--app-shell-inset))');
    expect(css).toMatch(/\[data-resize-direction\$="West"\]::after\s*\{\s*position: fixed;/);
    for (const cursor of ['ns-resize', 'ew-resize', 'nwse-resize', 'nesw-resize']) {
      expect(css).toContain(`cursor: ${cursor}`);
    }
  });
});
