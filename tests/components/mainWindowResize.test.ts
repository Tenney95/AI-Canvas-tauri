import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const app = readFileSync(new URL('../../src/App.tsx', import.meta.url), 'utf8');
const css = readFileSync(new URL('../../src/styles/base.css', import.meta.url), 'utf8');

describe('Windows 无边框主窗缩放', () => {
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
