/**
 * canvasNodeLodBoundary — 回归测试：canvas whole-node LOD boundary。
 */
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import type { NodeProps } from '@xyflow/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BaseNodeData } from '../../src/types';
import { CanvasNodeLodContext } from '../../src/hooks/useCanvasNodeLod';
import { createCanvasNodeLodRuntime } from '../../src/services/canvasNodeLodRuntime';

const state = vi.hoisted(() => ({ currentProjectId: 'project', activeNodeId: null as string | null, selectedNodeIds: [] as string[] }));
vi.mock('../../src/store/useAppStore', () => ({ useAppStore: (selector: (s: typeof state) => unknown) => selector(state) }));
vi.mock('../../src/components/nodes/shared/CanvasNodeLodPreview', () => ({
  default: ({ width, height, video }: { width: number; height: number; video: boolean }) => (
    <div data-preview={video ? 'video' : 'image'} style={{ width, height }} />
  ),
}));
import CanvasNodeLodBoundary from '../../src/components/nodes/shared/CanvasNodeLodBoundary';

const data: BaseNodeData = { type: 'ai-image', label: 'Image', imageUrl: 'asset://image.png', nodeWidth: 280, nodeHeight: 210 };
const node = { id: 'node', positionAbsoluteX: 100, positionAbsoluteY: 200, selected: false, dragging: false } as NodeProps;
const mounted = vi.fn();
function HeavyNode() { mounted(); return <div data-heavy="mounted" />; }
function render(patch: Partial<BaseNodeData> = {}, props: Partial<NodeProps> = {}, zoom = 0.12, video = false) {
  return renderToStaticMarkup(
    <CanvasNodeLodContext.Provider value={createCanvasNodeLodRuntime(zoom)}>
      <CanvasNodeLodBoundary node={{ ...node, ...props }} data={{ ...data, ...patch }} video={video}>
        <HeavyNode />
      </CanvasNodeLodBoundary>
    </CanvasNodeLodContext.Provider>,
  );
}
beforeEach(() => { mounted.mockClear(); state.selectedNodeIds = []; state.activeNodeId = null; });

describe('canvas whole-node LOD boundary', () => {
  it.each(['source-image', 'ai-image', 'source-video', 'ai-video'] as const)(
    'AC-1 shows original pixels at the upper right of %s with or without selection', (type) => {
      const video = type.endsWith('video');
      const patch = { type, imageWidth: 2400, imageHeight: 1600, videoWidth: 1080, videoHeight: 1920,
        videoUrl: video ? 'clip.mp4' : undefined, thumbnailUrl: 'small.jpg' };
      for (const selected of [false, true]) {
        const html = render(patch, { selected }, 1, video);
        expect(html).toContain(video ? '1080 × 1920' : '2400 × 1600');
        expect(html).toContain('right-2');
        expect(html).toContain('top-2');
        expect(html).not.toContain('280 × 210');
      }
    },
  );

  it('AC-2 omits missing media and invalid metadata, then picks up the real dimensions', () => {
    for (const invalid of [undefined, 0, -1, 2.5, Number.NaN, Infinity]) {
      expect(render({ imageWidth: invalid, imageHeight: 800 })).not.toContain(' × ');
      expect(render({ videoUrl: 'v', videoWidth: 720, videoHeight: invalid }, {}, 1, true)).not.toContain(' × ');
    }
    expect(render({ imageUrl: undefined, imageWidth: 1200, imageHeight: 800 })).not.toContain(' × ');
    expect(render({ videoWidth: 1280, videoHeight: 720 }, {}, 1, true)).not.toContain(' × ');
    expect(render({ videoUrl: 'v', videoWidth: 1280, videoHeight: 720 }, {}, 1, true)).toContain('1280 × 720');
  });

  it('AC-3 keeps a non-interactive white label on a translucent dark background', () => {
    const html = render({ imageWidth: 1920, imageHeight: 1080 }, {}, 1);
    expect(html).toContain('text-white');
    expect(html).toContain('bg-[var(--black-alpha-60)]');
    expect(html).toContain('font-mono');
    expect(html).toContain('pointer-events-none');
    const css = readFileSync(new URL('../../src/styles/base.css', import.meta.url), 'utf8');
    const alpha = Number(css.match(/--black-alpha-60:\s*rgba\(0,\s*0,\s*0,\s*([\d.]+)\)/)?.[1]);
    // 纯白画面是最弱对比。用 sRGB 合成后的相对亮度核对两端。
    for (const frame of [0, 1]) {
      const channel = frame * (1 - alpha);
      const luminance = channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      const contrast = 1.05 / (luminance + 0.05);
      expect(contrast).toBeGreaterThanOrEqual(4.5);
      if (process.env.RESOLUTION_NONCE) console.info('AC-3', { frame, contrast });
    }
  });

  it('AC-4 retains the same label in a lightweight thumbnail without mounting the full node', () => {
    const html = render({ imageWidth: 4032, imageHeight: 3024 });
    expect(html).toContain('4032 × 3024');
    expect(mounted).not.toHaveBeenCalled();
  });

  it('omits the complete business subtree at far zoom while retaining exact media dimensions', () => {
    const html = render();
    expect(mounted).not.toHaveBeenCalled();
    expect(html).toContain('data-canvas-node-detail="lite"');
    expect(html).toContain('width:280px;height:210px');
    expect(render({ videoUrl: 'asset://video.mp4', nodeHeight: 158 }, {}, 0.12, true)).toContain('data-preview="video"');
  });
  it.each([
    { status: 'loading' as const }, { status: 'error' as const }, { error: 'Failed' },
    { mattingMask: 'mask' }, { annotation: 'layer' }, { annotationLayer: { version: 1 } as BaseNodeData['annotationLayer'] },
    { imageUrl: undefined }, { nodeWidth: undefined }, { nodeHeight: 0 }, { nodeWidth: Number.NaN },
  ])('keeps unsafe-to-simplify data full: %j', (patch) => {
    expect(render(patch)).toContain('data-heavy="mounted"');
  });
  it('keeps selected, dragging, focused and actively edited nodes full at far zoom', () => {
    expect(render({}, { selected: true })).toContain('data-heavy');
    expect(render({}, { dragging: true })).toContain('data-heavy');
    state.activeNodeId = 'node';
    expect(render()).toContain('data-heavy');
    state.activeNodeId = null;
    state.selectedNodeIds = ['node'];
    expect(render()).toContain('data-heavy');
  });
  it('renders normal detail on a fresh ordinary-zoom canvas without a recovery delay', () => {
    expect(render({}, {}, 0.35)).toContain('data-heavy="mounted"');
    expect(mounted).toHaveBeenCalledTimes(1);
  });
});
