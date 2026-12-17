import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import DirectorDeskNode from '../../src/components/nodes/DirectorDeskNode';
import type { DirectorRuntimeKind } from '../../src/types';

vi.mock('@xyflow/react', async (original) => ({
  ...await original<typeof import('@xyflow/react')>(), Handle: () => null,
}));

vi.mock('../../src/components/nodes/shared/ResizeHandle', () => ({ default: () => null }));

function node(directorRuntimeKind?: DirectorRuntimeKind) {
  return renderToStaticMarkup(
    <DirectorDeskNode id="director-1" data={{ type: 'ai-director', label: '导演台', directorRuntimeKind }} />,
  );
}

describe('Sculta entry on the director node', () => {
  it('offers AI staging next to the Blender selector and retains the other actions', () => {
    const html = node('blender');
    expect(html).toContain('AI 搭景');
    expect(html).toContain('打开 Blender');
    expect(html).toContain('同步当前帧');
    expect(html).toContain('导出参考视频');
  });

  it('leaves legacy, lightweight and AI previs nodes alone', () => {
    expect(node()).not.toContain('AI 搭景');
    expect(node('lightweight-web')).not.toContain('AI 搭景');
    expect(node('ai-threejs')).not.toContain('AI 搭景');
  });
});
