import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import ComposerSidePanel from '../../src/components/nodes/shared/image/composer/ComposerSidePanel';
import { type ComposerApi, useComposer } from '../../src/components/nodes/shared/image/composer/useComposer';
import { DEFAULT_ADJUSTMENTS, type ImageLayer } from '../../src/types/composerTypes';
import { loadSafeImage } from '../../src/components/nodes/shared/image/imageUtils';
import { loadComposerImageSource } from '../../src/components/nodes/shared/image/composer/composerImageSource';

vi.mock('../../src/components/nodes/shared/image/imageUtils', () => ({ loadSafeImage: vi.fn() }));
vi.mock('../../src/components/nodes/shared/image/composer/composerImageSource', () => ({ loadComposerImageSource: vi.fn() }));

vi.mock('../../src/store/useAppStore', () => ({
  generateId: () => crypto.randomUUID(),
  useAppStore: (selector: (value: object) => unknown) => selector({ nodes: [], edges: [] }),
}));
vi.mock('../../src/i18n', () => ({
  useT: () => (key: string) => key,
  t: (key: string, values?: Record<string, unknown>) => key.replace('{index}', String(values?.index)).replace('{name}', String(values?.name)),
}));

const nonce = process.env.CANVAS_TEST_NONCE ?? crypto.randomUUID();
const source: ImageLayer = {
  id: 'source', name: nonce, type: 'image', src: 'blob:input', image: {} as HTMLImageElement,
  width: 2048, height: 1024, x: 60, y: 54, scaleX: -0.5, scaleY: 0.7, rotation: 22,
  opacity: 1, visible: true, locked: false, blendMode: 'source-over', adjustments: { ...DEFAULT_ADJUSTMENTS },
};

function panel(enabled: boolean, selected: ImageLayer | null = source) {
  const onDecompose = vi.fn();
  function Panel() {
    const composer = useComposer();
    const props = {
      connections: enabled ? [{ id: 'google-1', name: 'Studio' }] : [],
      splittingLayerId: null, onDecompose,
    };
    return <ComposerSidePanel {...props} nodeId="node" collapsed={false} animateIn={false}
      composer={{ ...composer, layers: [source], selectedLayer: selected, selectedId: selected?.id ?? null }}
      onToggleCollapsed={vi.fn()} onMatteSubject={vi.fn()} mattingLayerId={null}
      onAlign={vi.fn()} onFitLayer={vi.fn()} />;
  }
  const html = renderToStaticMarkup(<Panel />);
  expect(onDecompose).not.toHaveBeenCalled();
  return html;
}

describe('多图编辑分层入口', () => {
  it('只在选中图片时显示分层，打开不提交', () => {
    const html = panel(true);
    expect(html.includes('识别主体（抠图）')).toBe(true);
    expect(html.includes('AI 分层')).toBe(true);
    expect(html.indexOf('AI 分层')).toBeLessThan(html.indexOf('变换'));
    for (const key of ['1K', '2K', 'Studio', '开始分层', nonce]) expect(html).toContain(key);
    expect(panel(true, null)).not.toContain('AI 分层');
    if (process.env.CANVAS_TEST_NONCE) console.info('AC-2 panel', html.includes(nonce) && nonce);
  });

  it('连接未启用时提供引导，保留原有抠图', () => {
    const html = panel(false);
    expect(html.includes('请先启用 Google 官方分层编辑模型')).toBe(true);
    expect(html).not.toContain('开始分层');
    expect(html).toContain('识别主体（抠图）');
  });
});

// The editor exposes synchronous refs for its drag handlers and snapshot history.
// Exercise those same handlers outside the renderer, without a browser or a provider.
function makeComposer() {
  let api!: ComposerApi;
  function Host() {
    api = useComposer();
    return null;
  }
  renderToStaticMarkup(<Host />);
  api.layersRef.current = [source, { ...source, id: 'sibling' }];
  api.setSelectedId(source.id);
  return api;
}

function decoded(width: number, height: number) {
  return { naturalWidth: width, naturalHeight: height } as HTMLImageElement;
}

function mockParts(badUrl?: string) {
  vi.mocked(loadSafeImage).mockImplementation(async (url, options) => {
    const width = url === badUrl ? 900 : 1024;
    options?.beforeDecode?.({ width, height: 512 });
    return decoded(width, 512);
  });
}

describe('分层写入和撤销', () => {
  const urls = [nonce + '-background', nonce + '-subject', nonce + '-title'];
  it.each([3, 6])('原位插入 %i 层，保持上下邻居、翻转和旋转，撤销只需一次', async (count) => {
    mockParts();
    const api = makeComposer();
    const original = api.layersRef.current;
    const images = Array.from({ length: count }, (_, index) => nonce + '-' + index);
    expect(await api.insertRegisteredLayers(source, images, () => true)).toBe(true);
    const inserted = api.layersRef.current;
    expect(inserted[0]).toEqual({ ...source, visible: false });
    expect(inserted.at(-1)).toBe(original[1]);
    const parts = inserted.slice(1, -1) as ImageLayer[];
    expect(parts.map((layer) => layer.src)).toEqual(images);
    expect(parts[0].name).toBe('背景图层');
    expect(parts.at(-1)?.name).toBe('图层 ' + count);
    for (const layer of parts) {
      expect(layer).toMatchObject({ scaleX: -1, scaleY: 1.4, x: 60, y: 54, rotation: 22, visible: true });
    }
    api.undo();
    expect(api.layersRef.current).toEqual(original);
    api.redo();
    expect(api.layersRef.current).toEqual(inserted);
    api.updateLayer(parts[1].id, { visible: false, x: 10 });
    api.reorderLayer(parts[1].id, 'top');
    expect(api.layersRef.current.at(-1)).toMatchObject({ id: parts[1].id, visible: false, x: 10 });
    if (process.env.CANVAS_TEST_NONCE) console.info('AC-3 top layer', (api.layersRef.current.at(-1) as ImageLayer).src);
  });

  it('缺层、尺寸不一或预算超限时不插入部分结果', async () => {
    const api = makeComposer();
    const original = api.layersRef.current;
    mockParts(urls[2]);
    await expect(api.insertRegisteredLayers(source, urls.slice(1), () => true)).rejects.toThrow('分层结果不完整');
    await expect(api.insertRegisteredLayers(source, urls, () => true)).rejects.toThrow('图层尺寸不一致');
    vi.mocked(loadSafeImage).mockImplementation(async (_, options) => {
      options?.beforeDecode?.({ width: 6000, height: 5000 });
      return decoded(6000, 5000);
    });
    await expect(api.insertRegisteredLayers(source, urls, () => true)).rejects.toThrow(RangeError);
    expect(api.layersRef.current).toBe(original);
    if (process.env.CANVAS_TEST_NONCE) console.info('AC-4 unchanged', api.layersRef.current[0].name);
  });

  it('编辑中替换源图、切项目或解码中重置均不回写过期数据', async () => {
    const api = makeComposer();
    const original = api.layersRef.current;
    expect(await api.insertRegisteredLayers(source, urls, () => false)).toBe(false);
    expect(api.layersRef.current).toBe(original);
    api.updateLayer(source.id, { rotation: 80 });
    expect(await api.insertRegisteredLayers(source, urls, () => true)).toBe(false);
    expect(api.layersRef.current[0].rotation).toBe(80);
    api.undo();
    vi.mocked(loadSafeImage).mockImplementationOnce(async () => {
      api.reset();
      return decoded(1024, 512);
    });
    expect(await api.insertRegisteredLayers(source, urls, () => true)).toBe(false);
    expect(api.layersRef.current).toEqual([]);
  });

  it('普通导入仍居中缩放，抠图原位替换可撤销，重开完整图层保持像素比例', async () => {
    const api = makeComposer();
    mockParts();
    vi.mocked(loadComposerImageSource).mockResolvedValueOnce({ image: decoded(2048, 1024), src: source.src });
    await api.addImageLayer(source.src, '底图');
    const base = api.layersRef.current.at(-1)!;
    expect(base).toMatchObject({ x: 512, y: 512, scaleX: 0.45, scaleY: 0.45, name: '底图' });
    await api.replaceImageLayer(base.id, 'asset://matte.png');
    expect(api.layersRef.current.at(-1)).toMatchObject({ id: base.id, src: 'asset://matte.png', scaleX: 0.45 });
    api.undo();
    expect(api.layersRef.current.at(-1)).toBe(base);
    api.reset();
    for (const url of urls) await api.addImageLayer(url, url, undefined, false);
    expect(loadComposerImageSource).toHaveBeenCalledOnce();
    expect(api.layersRef.current.map((part) => part.scaleX)).toEqual([1, 1, 1]);
  });

  it('关闭后丢弃仍在解码的副本并释放临时地址', async () => {
    const api = makeComposer();
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    vi.mocked(loadComposerImageSource).mockImplementationOnce(async () => {
      api.reset();
      return { image: decoded(2048, 2048), src: 'blob:late' };
    });
    await expect(api.addImageLayer(source.src)).rejects.toThrow('编辑器已关闭');
    expect(api.layersRef.current).toEqual([]);
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:late');
  });

  it('工作副本由编辑器管理，关闭时只释放副本', async () => {
    const api = makeComposer();
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    vi.mocked(loadComposerImageSource).mockResolvedValue({
      image: decoded(2048, 1152), src: 'blob:copy', originalSize: { width: 10880, height: 6120 },
    });
    const copy = await api.addImageLayer(source.src, '底图', (image) => {
      api.updateCanvas({ width: image.naturalWidth, height: image.naturalHeight }, null);
    });
    expect(copy).toEqual({ width: 2048, height: 1152 });
    expect(api.layersRef.current.at(-1)).toMatchObject({ src: 'blob:copy', name: '底图（工作副本）', scaleX: 1, scaleY: 1 });
    expect(revoke).not.toHaveBeenCalled();
    api.reset();
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:copy');
  });
});
