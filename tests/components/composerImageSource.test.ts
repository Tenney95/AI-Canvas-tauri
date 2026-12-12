import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadComposerImageSource } from '../../src/components/nodes/shared/image/composer/composerImageSource';

// Exercise the actual encoded-header parser and blob URL lifecycle without allocating an 8K surface.
function png(width: number, height: number) {
  const bytes = new Uint8Array(24);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
  const header = new DataView(bytes.buffer);
  header.setUint32(16, width);
  header.setUint32(20, height);
  return new Blob([bytes], { type: 'image/png' });
}

const sources = new Set<string>();
const nonce = process.env.CANVAS_TEST_NONCE ?? crypto.randomUUID();
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const url of sources) URL.revokeObjectURL(url);
  sources.clear();
});

function fixture(width: number, height: number) {
  const source = new Blob([png(width, height), nonce], { type: 'image/png' });
  const src = URL.createObjectURL(source);
  sources.add(src);
  const order: string[] = [];
  const beforeDecode = vi.fn(() => { order.push('budget'); });
  const close = vi.fn();
  const resize = vi.fn(async (_blob: Blob, options: ImageBitmapOptions) => {
    order.push('resize');
    return { width: options.resizeWidth, height: options.resizeHeight, close };
  });
  const drawImage = vi.fn();
  const canvas = {
    width: 0, height: 0,
    getContext: vi.fn(() => ({ drawImage })),
    toBlob: vi.fn((callback: BlobCallback, type: string) => {
      expect(type).toBe('image/png');
      callback(png(canvas.width, canvas.height));
    }),
  };
  const decode = vi.fn(async () => { order.push('decode'); });
  vi.stubGlobal('createImageBitmap', resize);
  vi.stubGlobal('document', { createElement: () => canvas });
  vi.stubGlobal('Image', class { src = ''; decode = decode; });
  return { source, src, order, beforeDecode, resize, close, drawImage, canvas, decode };
}

describe('composer image sources', () => {
  it.each([
    [8192, 8192, 2048, 2048],
    [10880, 6120, 2048, 1152],
    [2816, 22528, 256, 2048],
  ])('opens %i×%i as a %i×%i PNG working copy', async (w, h, width, height) => {
    const input = fixture(w, h);
    const result = await loadComposerImageSource(input.src, input.beforeDecode);
    sources.add(result.src);
    expect(result.src).not.toBe(input.src);
    expect(result).toMatchObject({ originalSize: { width: w, height: h } });
    expect(input.order).toEqual(['budget', 'resize', 'decode']);
    expect(input.beforeDecode).toHaveBeenCalledWith({ width, height });
    expect(input.resize).toHaveBeenCalledWith(expect.any(Blob), expect.objectContaining({
      resizeWidth: width, resizeHeight: height, resizeQuality: 'high',
    }));
    expect(input.close).toHaveBeenCalledOnce();
    expect(input.drawImage).toHaveBeenCalledOnce();
    expect(input.canvas.getContext).toHaveBeenCalledWith('2d', { alpha: true });
    expect((await fetch(result.src)).headers.get('content-type')).toBe('image/png');
    expect(await (await fetch(result.src)).arrayBuffer()).toEqual(await png(width, height).arrayBuffer());
    expect(await (await fetch(input.src)).arrayBuffer()).toEqual(await input.source.arrayBuffer());
    const received = await input.resize.mock.calls[0][0].slice(24).text();
    expect(received).toBe(nonce);
    if (process.env.CANVAS_TEST_NONCE) console.log('AC-1 composer-source', received, w, h, width, height);
  });

  it('preserves the URL of an ordinary image and decodes only once', async () => {
    const input = fixture(1440, 960);
    const result = await loadComposerImageSource(input.src, input.beforeDecode);
    expect(result.src).toBe(input.src);
    expect(result).not.toHaveProperty('originalSize');
    expect(input.beforeDecode).toHaveBeenCalledWith({ width: 1440, height: 960 });
    expect(input.order).toEqual(['budget', 'decode']);
    expect(input.resize).not.toHaveBeenCalled();
  });

  it.each([[8192, 8193], [22529, 256], [65535, 65535]])('rejects %i×%i before allocating', async (w, h) => {
    const input = fixture(w, h);
    await expect(loadComposerImageSource(input.src, input.beforeDecode)).rejects.toThrow(RangeError);
    expect(input.order).toEqual([]);
  });

  it.each([1024, 8192])('honors a rejected aggregate budget at %i before decoding', async (edge) => {
    const input = fixture(edge, edge);
    const blocked = new RangeError('aggregate');
    const beforeDecode = vi.fn(() => { throw blocked; });
    await expect(loadComposerImageSource(input.src, beforeDecode)).rejects.toBe(blocked);
    expect(beforeDecode).toHaveBeenCalledOnce();
    expect(input.order).toEqual([]);
  });

  it('releases the bitmap and the working URL if display decoding fails', async () => {
    const input = fixture(8192, 8192);
    input.decode.mockRejectedValueOnce(new Error('invalid image'));
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    await expect(loadComposerImageSource(input.src, input.beforeDecode)).rejects.toThrow();
    expect(input.close).toHaveBeenCalledOnce();
    expect(revoke).toHaveBeenCalledOnce();
    expect(revoke).not.toHaveBeenCalledWith(input.src);
  });

  it('does not fall back to decoding an 8K original if resize is unavailable', async () => {
    const input = fixture(8192, 8192);
    vi.stubGlobal('createImageBitmap', undefined);
    await expect(loadComposerImageSource(input.src, input.beforeDecode)).rejects.toThrow(RangeError);
    expect(input.order).toEqual([]);
  });

  it('rejects an oversized encoded source before reading its body', async () => {
    const input = fixture(8192, 8192);
    const response = new Response(input.source, { headers: { 'Content-Length': String(128 * 1024 * 1024 + 1) } });
    const read = vi.spyOn(response, 'blob');
    vi.stubGlobal('fetch', vi.fn(async () => response));
    await expect(loadComposerImageSource(input.src, input.beforeDecode)).rejects.toThrow(RangeError);
    expect(read).not.toHaveBeenCalled();
    expect(input.order).toEqual([]);
  });

  it('closes a bitmap if the browser ignores resize options', async () => {
    const input = fixture(8192, 8192);
    input.resize.mockResolvedValueOnce({ width: 8192, height: 8192, close: input.close });
    await expect(loadComposerImageSource(input.src, input.beforeDecode)).rejects.toThrow(RangeError);
    expect(input.close).toHaveBeenCalledOnce();
    expect(input.drawImage).not.toHaveBeenCalled();
    expect(input.decode).not.toHaveBeenCalled();
  });
});
