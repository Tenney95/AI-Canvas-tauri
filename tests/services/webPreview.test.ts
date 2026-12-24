import { readFileSync, readdirSync } from 'node:fs';
import { buildWebBundle, inspectPageFolder } from '../../src/services/webPreview/bundle';
import { offlinePath, PAGE_LIMITS, publicPage, webSource } from '../../src/services/webPreview/policy';
import { describe, expect, it } from 'vitest';
import { createUiNodeData } from '../../src/services/uiNodeCreationData';

describe('网页预览入口', () => {
  it('starts as an inactive source with room for an interactive page', () => {
    const web = createUiNodeData('web-preview', '网页预览');
    expect(web).toMatchObject({ role: 'source', status: 'idle', nodeWidth: 800, nodeHeight: 520 });
    expect(web).not.toHaveProperty('webPreview');
    expect(createUiNodeData('ai-director', '3D 导演台')).toMatchObject({ role: 'source', nodeWidth: 320, nodeHeight: 240 });
  });
});

function pick(relative: string, content = 'snippet') {
  return Object.assign(new File([content], relative.split('/').at(-1)!), { webkitRelativePath: relative });
}

describe('portable web resources', () => {
  it('discards private files and dev dependencies before reading, and creates a repeatable package', async () => {
    const files = ['V8/index.html', 'V8/img/图.jpg', 'V8/style.css', 'V8/app.mjs', 'V8/data.json',
      'V8/package.json', 'V8/credentials.json', 'V8/.git/config', 'V8/node_modules/x/main.js',
      'V8/.env.production', 'V8/secret.key.json', 'V8/x.exe', 'V8/README.txt', 'V8/.config/x.html'].map((p) => pick(p));
    const page = inspectPageFolder(files);
    expect(page.entries.map((e) => e.path)).toEqual(['app.mjs', 'data.json', 'img/图.jpg', 'index.html', 'style.css']);
    expect(page.skipped).toBe(9);
    const controller = new AbortController();
    const bytes = await buildWebBundle(page, controller.signal);
    expect(await buildWebBundle(inspectPageFolder(files.reverse()), controller.signal)).toEqual(bytes);
    const index = new DataView(bytes.buffer).getUint32(8, true);
    expect(JSON.parse(new TextDecoder().decode(bytes.slice(12, index + 12)))).toEqual(
      page.entries.map(({ file, path }) => ({ path, bytes: file.size })));
    expect(bytes.length).toBe(12 + index + page.bytes);
    controller.abort();
    await expect(buildWebBundle(page, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('rejects escaped paths, collisions, differing roots and oversized data', () => {
    const index = pick('x/index.html');
    for (const path of ['x/../hi.html', 'x//hi.html', 'x/C:/hi.html', 'x/.'.concat('./private.json'),
      'x/INDEX.html', 'y/other.js', 'x/sub\\hi.js']) {
      expect(() => inspectPageFolder([index, pick(path)])).toThrow();
    }
    expect(() => inspectPageFolder([pick('x/index.html', '')])).toThrow('index.html');
    expect(() => inspectPageFolder([pick('x/src/index.html')])).toThrow('index.html');
    expect(() => inspectPageFolder([index, Object.defineProperty(pick('x/x.mp4'), 'size', { value: PAGE_LIMITS.bytes })])).toThrow('64 MB');
  });

  it('accepts only a verified project identity, including an archive relocation', () => {
    const sha256 = 'f'.repeat(64);
    const page = { kind: 'offline', count: 1, title: 'V8', file: { relativePath: offlinePath(sha256), sha256, bytes: 1234 } };
    expect(webSource(page)).toEqual(page);
    function relocate(relativePath: string) {
      return webSource({ ...page, file: { ...page.file, relativePath } });
    }
    expect(relocate('archive-assets/uuid/' + page.file.relativePath)).toBeTruthy();
    expect(relocate('archive-assets/../' + page.file.relativePath)).toBeNull();
    expect(relocate('secrets/' + page.file.relativePath)).toBeNull();
    expect(relocate(offlinePath('a'.repeat(64)))).toBeNull();
    expect(webSource({ ...page, count: 0 })).toBeNull();
    expect(webSource({ ...page, file: { ...page.file, bytes: 1e12 } })).toBeNull();
  });

  it('rejects non-HTTPS, local hosts and credentials without invoking a proxy', () => {
    for (const bad of ['http://example.com', 'https://localhost', 'https://a.localhost.',
      'https://169.254.1.4', 'https://0x7f000001', 'https://[::1]', 'https://[::ffff:127.0.0.1]',
      'https://192.168.1.1', 'https://host.lan', 'https://a.internal/', 'https://printer',
      'https://user:pw@example.com', 'https://example.com?X-Amz-Signature=hidden',
      'https://example.com/?access_token=hidden', 'https://example.com#token=hidden', 'https://example.com/#token%3Dhidden',
      'https://example.com:1234', 'javascript:void(0)', 'file:///index.html', 'data:text/html,x', 'blob:https://a.b/x']) {
      expect(publicPage(bad), bad).toBeNull();
      expect(webSource({ kind: 'website', url: bad }), bad).toBeNull();
    }
    expect(publicPage('  https://EXAMPLE.com?a=1#chapter-2 ')).toBe('https://example.com/?a=1#chapter-2');
    expect(publicPage('https://example.com/#/home')).toBe('https://example.com/#/home');
  });

  it('grants the session command to the local main window only and retains the original frame sources', () => {
    const directory = new URL('../../src-tauri/', import.meta.url);
    const read = (name: string) => readFileSync(new URL(name, directory), 'utf-8');
    const names = (dir: string, value: string) => readdirSync(new URL(dir, directory))
      .filter((name) => read(dir + name).includes(value));
    expect(names('capabilities/', 'allow-web-preview-session')).toEqual(['web-preview.json']);
    expect(names('permissions/', '"web_preview_session"')).toEqual(['web-preview.toml']);
    const acl = JSON.parse(read('capabilities/web-preview.json'));
    expect(acl).toMatchObject({ local: true, windows: ['main'], permissions: ['allow-web-preview-session'] });
    expect(acl.remote).toBeUndefined();
    expect(acl.webviews).toBeUndefined();
    const csp: string = JSON.parse(read('tauri.conf.json')).app.security.csp;
    expect(csp.split(';').map((s) => s.trim()).filter((s) => s.startsWith('frame-src'))).toEqual([
      "frame-src 'self' blob: https: http://canvas-preview.localhost canvas-preview:",
    ]);
    const rust = read('src/web_preview.rs');
    expect(rust).toContain('ensure_trusted_caller(&webview)?');
    expect(rust).toContain('webview.label() != "main"');
  });
});
