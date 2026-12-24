import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../src/store/useAppStore';
import WebPreviewNode from '../../src/components/nodes/WebPreviewNode';
import { createUiNodeData } from '../../src/services/uiNodeCreationData';
import { offlinePath } from '../../src/services/webPreview/policy';
import type { WebPreview } from '../../src/types/webPreview';

// Render the client view with the live Zustand snapshot, including the selected project.
vi.mock('../../src/store/useAppStore', async (original) => {
  const app = await original<typeof import('../../src/store/useAppStore')>();
  return { ...app, useAppStore: Object.assign(
    <T,>(select: (s: ReturnType<typeof app.useAppStore.getState>) => T) => select(app.useAppStore.getState()),
    app.useAppStore,
  ) };
});
afterEach(() => useAppStore.setState(useAppStore.getInitialState(), true));

function render(webPreview?: WebPreview) {
  useAppStore.setState({ currentProjectId: 'archive' });
  const data = { ...createUiNodeData('web-preview', '原始资料'), webPreview };
  return renderToStaticMarkup(<WebPreviewNode id="web" data={data} />);
}

describe('Web preview node', () => {
  it('offers two input methods and no active frame', () => {
    const html = render();
    expect(html).toContain('公开 HTTPS 网址');
    expect(html).toContain('选择离线网页目录');
    expect(html).not.toContain('<iframe');
  });

  it('requires a click to activate a restored website and preserves the external alternative', () => {
    const html = render({ kind: 'website', url: 'https://example.org/' });
    expect(html).toContain('启动预览');
    expect(html).toContain('在浏览器打开');
    expect(html).toContain('若网站禁止嵌入');
    expect(html).not.toContain('<iframe');
  });

  it('shows file information without starting a session or exposing the native bundle location', () => {
    const sha256 = 'a'.repeat(64);
    const html = render({ kind: 'offline', title: '汽车技术史', count: 113,
      file: { relativePath: offlinePath(sha256), sha256, bytes: 1048576 } });
    expect(html).toContain('汽车技术史');
    expect(html).toContain('113 个文件');
    expect(html).toContain('启动预览');
    expect(html).not.toContain(sha256);
    expect(html).not.toContain('在浏览器打开');
    expect(html).not.toContain('<iframe');
  });

  it('returns to setup on an unsafe imported address without rendering its contents', () => {
    const html = render({ kind: 'website', url: 'https://localhost/private' });
    expect(html).toContain('网页来源无效');
    expect(html).not.toContain('localhost');
    expect(html).not.toContain('启动预览');
  });
});
