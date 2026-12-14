/**
 * canvasImagePreviewCache — 回归测试：canvas image preview cache。
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { CanvasImagePreviewLease } from '../../src/components/nodes/shared/image/canvasImagePreviewCache';

const dimensions = vi.hoisted(() => ({ width: 4096, height: 2048 }));
const disk = vi.hoisted(() => ({ prepare: vi.fn() }));
const native = vi.hoisted(() => ({ matches: vi.fn<(source: string | undefined) => boolean>(() => false), read: vi.fn() }));
vi.mock('../../src/services/comfyWorkflow/comfyImageSource', () => ({ shouldLoadNativeComfyImage: native.matches, readNativeComfyImageBlob: native.read }));
vi.mock('../../src/services/fs/thumbnailCache', () => ({ prepareProjectThumbnail: disk.prepare }));
vi.mock('../../src/services/rasterImageDimensions', () => ({
  readRasterImageDimensions: vi.fn(async () => ({ ...dimensions })),
}));

type Acquire = typeof import('../../src/components/nodes/shared/image/canvasImagePreviewCache').acquireCanvasImagePreview;
let acquire: Acquire;
let acquireCached: typeof import('../../src/components/nodes/shared/image/canvasImagePreviewCache').acquireCachedCanvasImagePreview;
let mode: typeof import('../../src/services/performanceModeRuntime');
let interacting = false;
let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
let headMock: ReturnType<typeof vi.fn<typeof fetch>>;
let bitmapMock: ReturnType<typeof vi.fn<typeof createImageBitmap>>;
let createUrl: MockInstance;
let revokeUrl: MockInstance;
let warnMock: MockInstance;
let hasDrawingContext: boolean;
let encodedPreview: Blob | null;
let canvases: Array<{ width: number; height: number; getContext: ReturnType<typeof vi.fn>; toBlob: ReturnType<typeof vi.fn> }>;

function png(animated = false): Blob {
  const header = [137, 80, 78, 71, 13, 10, 26, 10];
  const chunk = (kind: string, payload: number[]) => [
    0, 0, 0, payload.length, ...[...kind].map((char) => char.charCodeAt(0)), ...payload, 0, 0, 0, 0,
  ];
  return new Blob([new Uint8Array([
    ...header, ...chunk('IHDR', Array<number>(13).fill(0)),
    ...(animated ? chunk('acTL', [0, 0, 0, 2, 0, 0, 0, 0]) : []),
    ...chunk('IDAT', [0]),
  ])], { type: 'image/png' });
}

function webp(animated: boolean): Blob {
  const bytes = new Uint8Array(30);
  for (const [offset, value] of [[0, 'RIFF'], [8, 'WEBP'], [12, 'VP8X']] as const) {
    bytes.set([...value].map((char) => char.charCodeAt(0)), offset);
  }
  bytes[20] = animated ? 2 : 0;
  return new Blob([bytes], { type: 'image/webp' });
}

function request(source = 'asset://localhost/image.png', maxEdge = 512) {
  const controller = new AbortController();
  return { controller, promise: acquire(source, maxEdge, controller.signal) };
}

async function flush(): Promise<void> {
  for (let index = 0; index < 6; index++) await vi.advanceTimersByTimeAsync(1);
}

async function flushUntilDecode(): Promise<void> {
  // Native Response(Blob) streaming can finish after a fake-timer tick.
  for (let index = 0; index < 200 && bitmapMock.mock.calls.length === 0; index++) {
    await vi.advanceTimersByTimeAsync(1);
  }
  expect(bitmapMock).toHaveBeenCalledOnce();
}

async function streamedPreviewSource(): Promise<Response> {
  const image = png();
  const bytes = new Uint8Array(await image.arrayBuffer());
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  }), { headers: { 'content-type': image.type } });
}

async function lease(source = 'asset://localhost/image.png', maxEdge = 512): Promise<CanvasImagePreviewLease> {
  const item = request(source, maxEdge);
  await flush();
  const result = await item.promise;
  expect(result).not.toBeNull();
  return result!;
}

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  interacting = false;
  dimensions.width = 4096;
  dimensions.height = 2048;
  disk.prepare.mockReset().mockResolvedValue(null);
  native.matches.mockReset().mockReturnValue(false);
  native.read.mockReset();
  canvases = [];
  hasDrawingContext = true;
  encodedPreview = new Blob(['preview'], { type: 'image/webp' });
  fetchMock = vi.fn<typeof fetch>(async () => new Response(png()));
  headMock = vi.fn<typeof fetch>(async () => new Response(null, { headers: { 'content-length': '100' } }));
  bitmapMock = vi.fn<typeof createImageBitmap>(async () => ({ close: vi.fn() }) as unknown as ImageBitmap);
  vi.stubGlobal('fetch', (source: RequestInfo | URL, options?: RequestInit) => (
    options?.method === 'HEAD' ? headMock(source, options) : fetchMock(source, options)
  ));
  vi.stubGlobal('createImageBitmap', bitmapMock);
  vi.stubGlobal('document', {
    documentElement: { classList: { contains: () => interacting } },
    createElement: () => {
      const canvas = {
        width: 0, height: 0,
        getContext: vi.fn(() => hasDrawingContext ? { drawImage: vi.fn() } : null),
        toBlob: vi.fn((callback: BlobCallback) => callback(encodedPreview)),
      };
      canvases.push(canvas);
      return canvas;
    },
  });
  let sequence = 0;
  createUrl = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:preview-${++sequence}`);
  revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
  warnMock = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  mode = await import('../../src/services/performanceModeRuntime');
  const cache = await import('../../src/components/nodes/shared/image/canvasImagePreviewCache');
  acquire = cache.acquireCanvasImagePreview;
  acquireCached = cache.acquireCachedCanvasImagePreview;
});

afterEach(() => {
  mode.syncPerformanceModeRuntime(false);
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('canvas image preview cache', () => {
  it.each(['small', 'animated'])('keeps a native Comfy %s image on a blob URL instead of decoding the original HTTP source', async (kind) => {
    const source = 'http://127.0.0.1:8188/view?filename=result.png&type=output';
    native.matches.mockImplementation((value) => value === source);
    const blob = png(kind === 'animated');
    native.read.mockResolvedValue(blob);
    if (kind === 'small') { dimensions.width = 128; dimensions.height = 64; }
    const preview = await lease(source);
    expect(native.read).toHaveBeenCalledExactlyOnceWith(source, expect.any(AbortSignal));
    expect(preview.src).not.toBe(source);
    expect(createUrl).toHaveBeenCalledExactlyOnceWith(blob);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(bitmapMock).not.toHaveBeenCalled();
    preview.release();
  });
  it('does not retry a rejected native Comfy read through browser fetch or a raw image URL', async () => {
    native.matches.mockReturnValue(true);
    native.read.mockRejectedValue(new Error('HTTP 403'));
    const item = request('http://127.0.0.1:8188/view?filename=blocked.png');
    await flush();
    expect(await item.promise).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(bitmapMock).not.toHaveBeenCalled();
    expect(createUrl).not.toHaveBeenCalled();
  });
  it('counts retained native encoded bytes against the idle image budget even for a small image', async () => {
    mode.syncPerformanceModeRuntime(true);
    native.matches.mockReturnValue(true);
    dimensions.width = 16; dimensions.height = 16;
    const blob = new Blob([png(), new Uint8Array(9 * 1024 * 1024)], { type: 'image/png' });
    native.read.mockResolvedValue(blob);
    const preview = await lease('http://127.0.0.1:8188/view?filename=small-with-metadata.png');
    expect(revokeUrl).not.toHaveBeenCalled();
    preview.release();
    expect(revokeUrl).toHaveBeenCalledExactlyOnceWith(preview.src);
  });
  it('scales large images when WebKit rejects an explicit from-image orientation', async () => {
    dimensions.width = 1672;
    dimensions.height = 941;
    const close = vi.fn();
    bitmapMock.mockImplementationOnce(async (...args: unknown[]) => {
      const options = args[1] as ImageBitmapOptions | undefined;
      if (options?.imageOrientation === 'from-image') throw new TypeError('Unsupported image orientation');
      return { close } as unknown as ImageBitmap;
    });
    const preview = await lease('asset://localhost/large.png', 1024);
    expect(preview.src).toMatch(/^blob:/);
    expect(canvases[0].getContext.mock.results[0].value.drawImage).toHaveBeenCalledWith(
      expect.any(Object), 0, 0, 1024, 576,
    );
    expect(close).toHaveBeenCalledOnce();
    preview.release();
  });

  it('reports decode errors safely and continues with the next queued image', async () => {
    const source = 'https://example.test/private.png?token=secret';
    bitmapMock.mockRejectedValueOnce(new TypeError(`Cannot decode ${source} from /Users/private/image.png`));
    const failed = request(source);
    const next = request('asset://localhost/next.png');
    await flush();
    expect(await failed.promise).toBeNull();
    expect(warnMock).toHaveBeenCalledExactlyOnceWith('[CanvasImagePreviewCache] 图片预览生成失败', {
      stage: 'decode', errorType: 'TypeError', maxEdge: 512,
    });
    const preview = await next.promise;
    expect(preview?.src).toMatch(/^blob:/);
    expect(createUrl).toHaveBeenCalledOnce();
    preview?.release();
  });

  it.each(['draw', 'encode'] as const)('reports an empty %s result and releases graphics', async (stage) => {
    const close = vi.fn();
    bitmapMock.mockResolvedValueOnce({ close } as unknown as ImageBitmap);
    if (stage === 'draw') hasDrawingContext = false;
    else encodedPreview = null;
    const failed = request();
    await flush();
    expect(await failed.promise).toBeNull();
    expect(warnMock).toHaveBeenCalledExactlyOnceWith('[CanvasImagePreviewCache] 图片预览生成失败', {
      stage, errorType: 'Error', maxEdge: 512,
    });
    expect(close).toHaveBeenCalledOnce();
    expect(canvases[0]).toMatchObject({ width: 1, height: 1 });
    expect(createUrl).not.toHaveBeenCalled();
  });

  it('uses and persists a PNG fallback when WebP encoding is unavailable', async () => {
    encodedPreview = png();
    const persist = vi.fn(async () => undefined);
    disk.prepare.mockResolvedValue({ cached: null, persist });
    const preview = await lease();
    expect(canvases[0].toBlob).toHaveBeenCalledWith(expect.any(Function), 'image/webp', 0.85);
    expect(createUrl).toHaveBeenCalledExactlyOnceWith(encodedPreview);
    expect(persist).toHaveBeenCalledExactlyOnceWith(encodedPreview);
    expect(warnMock).not.toHaveBeenCalled();
    preview.release();
  });

  it.each(['mac', 'performance'])('requests the native preview first on %s without touching the full grid', async (platform) => {
    if (platform === 'mac') {
      vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
      vi.stubGlobal('navigator', { platform: 'MacIntel' });
    } else mode.syncPerformanceModeRuntime(true);
    dimensions.width = 1920;
    dimensions.height = 1088;
    const source = 'asset://localhost/grid.png';
    const cached = { blob: png(), width: 512, height: 290 };
    disk.prepare.mockImplementation(async (_project, _source, _edge, _signal, generate) =>
      ({ cached: generate ? cached : null, persist: vi.fn() }));
    const pending = acquire(source, 512, new AbortController().signal, 'project-grid');
    await flush();
    const preview = await pending;
    expect(disk.prepare).toHaveBeenCalledExactlyOnceWith('project-grid', source, 512, expect.any(AbortSignal), true);
    expect(preview?.src).toMatch(/^blob:/);
    expect(createUrl).toHaveBeenCalledExactlyOnceWith(cached.blob);
    expect(headMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(bitmapMock).not.toHaveBeenCalled();
    expect(canvases).toHaveLength(0);
    preview?.release();
  });

  it.each(['small', 'APNG', 'animated WebP'])('keeps the bounded %s source when native derivation declines', async (kind) => {
    mode.syncPerformanceModeRuntime(true);
    if (kind === 'small') dimensions.width = dimensions.height = 128;
    const source = 'asset://localhost/unchanged.png';
    const blob = kind === 'animated WebP' ? webp(true) : png(kind === 'APNG');
    fetchMock.mockImplementation(async () => new Response(blob));
    disk.prepare.mockResolvedValue({ cached: null, persist: vi.fn() });
    const pending = acquire(source, 512, new AbortController().signal, 'project-a');
    await flush();
    const preview = await pending;
    expect(preview?.src).toBe(source);
    expect(disk.prepare).toHaveBeenCalledExactlyOnceWith('project-a', source, 512, expect.any(AbortSignal), true);
    expect(bitmapMock).not.toHaveBeenCalled();
    preview?.release();
  });

  it('does not repeat a failed native attempt or decode a 9984px original on a constrained desktop', async () => {
    mode.syncPerformanceModeRuntime(true);
    dimensions.width = 9984;
    dimensions.height = 6144;
    fetchMock.mockImplementation(streamedPreviewSource);
    const pending = acquire('asset://localhost/wide.jpg', 512, new AbortController().signal, 'project-wide');
    await flush();
    expect(await pending).toBeNull();
    expect(disk.prepare).toHaveBeenCalledOnce();
    expect(bitmapMock).not.toHaveBeenCalled();
    expect(createUrl).not.toHaveBeenCalled();
  });

  it.each(['encoded size', 'pixel count'])('uses a native thumbnail when the local original exceeds the %s budget', async (kind) => {
    const source = 'asset://localhost/upscaled.png';
    if (kind === 'encoded size') {
      headMock.mockResolvedValue(new Response(null, { headers: { 'content-length': String(33 * 1024 * 1024) } }));
    } else {
      dimensions.width = 8192;
      dimensions.height = 4608;
      fetchMock.mockImplementation(streamedPreviewSource);
    }
    const cached = { blob: png(), width: 512, height: 288 };
    disk.prepare.mockResolvedValueOnce(null).mockResolvedValueOnce({ cached, persist: vi.fn() });
    const pending = acquire(source, 512, new AbortController().signal, 'project-upscale');
    await flush();
    const preview = await pending;

    expect(preview?.src).toMatch(/^blob:/);
    expect(disk.prepare).toHaveBeenNthCalledWith(1, 'project-upscale', source, 512, expect.any(AbortSignal));
    expect(disk.prepare).toHaveBeenNthCalledWith(2, 'project-upscale', source, 512, expect.any(AbortSignal), true);
    expect(createUrl).toHaveBeenCalledExactlyOnceWith(cached.blob);
    expect(bitmapMock).not.toHaveBeenCalled();
    expect(warnMock).not.toHaveBeenCalled();
    if (kind === 'encoded size') expect(fetchMock).not.toHaveBeenCalled();
    preview?.release();
  });

  it('acquires only ready project and source-matching previews during interaction without starting work', async () => {
    const abort = new AbortController();
    const ready = acquire('asset://localhost/image.png?_refresh=1', 256, abort.signal, 'project-a');
    await flush();
    const original = await ready;
    expect(original).not.toBeNull();
    original!.release();
    interacting = true;
    const cached = acquireCached('asset://localhost/image.png?_refresh=1', 512, abort.signal, 'project-a');
    expect(cached).toMatchObject({ src: original!.src, maxEdge: 256 });
    expect(acquireCached('asset://localhost/image.png?_refresh=1', 512, abort.signal, 'project-b')).toBeNull();
    expect(acquireCached('asset://localhost/image.png?_refresh=2', 512, abort.signal, 'project-a')).toBeNull();
    expect(acquireCached('asset://localhost/uncached.png', 256, abort.signal, 'project-a')).toBeNull();
    await vi.advanceTimersByTimeAsync(30_001);
    expect(revokeUrl).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledOnce();
    cached!.release();
    cached!.release();
    await vi.advanceTimersByTimeAsync(30_001);
    expect(revokeUrl).toHaveBeenCalledExactlyOnceWith(original!.src);
  });

  it('bounds total queue waiting when an earlier non-cancellable decode never completes', async () => {
    let resolveBitmap!: (bitmap: ImageBitmap) => void;
    const close = vi.fn();
    bitmapMock.mockImplementationOnce(() => new Promise((resolve) => { resolveBitmap = resolve; }));
    const stalled = request('asset://localhost/stalled.png');
    const queued = request('asset://localhost/queued.png');
    await flush();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await stalled.promise).toBeNull();
    expect(await queued.promise).toBeNull();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(bitmapMock).toHaveBeenCalledOnce();
    // 旧槽继续占用；下一次请求不得越过它启动新的不可取消解码。
    const later = request('asset://localhost/later.png');
    await flush();
    expect(fetchMock).toHaveBeenCalledOnce();
    resolveBitmap({ close } as unknown as ImageBitmap);
    await flush();
    expect(close).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await later.promise).not.toBeNull();
    later.controller.abort();
  });

  it('tightens only idle memory on a mode switch while preserving active and reusable recent previews', async () => {
    dimensions.height = 4096;
    const active = await lease('asset://localhost/live.png', 1024);
    const idle: CanvasImagePreviewLease[] = [];
    for (let index = 0; index < 3; index++) {
      const item = await lease(`asset://localhost/idle-${index}.png`, 1024);
      idle.push(item); item.release();
    }
    expect(revokeUrl).not.toHaveBeenCalled();
    mode.syncPerformanceModeRuntime(true);
    expect(revokeUrl).toHaveBeenCalledExactlyOnceWith(idle[0].src);
    expect(revokeUrl).not.toHaveBeenCalledWith(active.src);
    const recent = await lease('asset://localhost/idle-2.png', 1024);
    expect(recent.src).toBe(idle[2].src);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    recent.release(); active.release();
  });

  it('bounds small idle entries in performance mode without shortening the return-to-viewport grace period', async () => {
    mode.syncPerformanceModeRuntime(true);
    const active = await lease('asset://localhost/active-small.png', 64);
    const idle: CanvasImagePreviewLease[] = [];
    for (let index = 0; index < 33; index++) {
      const item = await lease(`asset://localhost/small-${index}.png`, 64);
      idle.push(item); item.release();
    }
    expect(revokeUrl).toHaveBeenCalledExactlyOnceWith(idle[0].src);
    expect(revokeUrl).not.toHaveBeenCalledWith(active.src);
    await vi.advanceTimersByTimeAsync(20_000);
    const recent = await lease('asset://localhost/small-32.png', 64);
    expect(recent.src).toBe(idle[32].src);
    expect(fetchMock).toHaveBeenCalledTimes(34);
    recent.release(); active.release();
  });

  it('shows previews and continues deriving while a background disk write is pending', async () => {
    let finishWrite!: () => void;
    const writing = new Promise<void>((resolve) => { finishWrite = resolve; });
    const persist = vi.fn(() => writing);
    disk.prepare.mockResolvedValue({ cached: null, persist });
    const first = await lease('asset://localhost/one.png');
    expect(first.src).toMatch(/^blob:/);
    const second = await lease('asset://localhost/two.png');
    expect(bitmapMock).toHaveBeenCalledTimes(2);
    expect(second.src).toMatch(/^blob:/);
    finishWrite();
    first.release();
    second.release();
  });

  it('reuses the project disk copy after memory eviction without reading or decoding the original', async () => {
    let saved: Blob | undefined;
    const persist = vi.fn(async (blob: Blob) => { saved = blob; });
    disk.prepare.mockImplementation(async () => ({
      cached: saved ? { blob: saved, width: 512, height: 256 } : null, persist,
    }));
    const firstRequest = acquire('asset://localhost/image.png', 512, new AbortController().signal, 'project-a');
    await flush();
    const first = await firstRequest;
    expect(persist).toHaveBeenCalledOnce();
    first?.release();
    await vi.advanceTimersByTimeAsync(30_001);
    expect(revokeUrl).toHaveBeenCalledWith(first?.src);
    const nextRequest = acquire('asset://localhost/image.png', 512, new AbortController().signal, 'project-a');
    await flush();
    const next = await nextRequest;
    expect(next).not.toBeNull();
    expect(next?.src).not.toBe(first?.src);
    expect(disk.prepare).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(bitmapMock).toHaveBeenCalledOnce();
    expect(persist).toHaveBeenCalledOnce();
    next?.release();
  });

  it('keeps requests for different projects separate even when they display the same source', async () => {
    const a = acquire('asset://localhost/shared.png', 256, new AbortController().signal, 'project-a');
    const b = acquire('asset://localhost/shared.png', 256, new AbortController().signal, 'project-b');
    await flush();
    expect(disk.prepare).toHaveBeenCalledWith('project-a', 'asset://localhost/shared.png', 256, expect.any(AbortSignal));
    expect(disk.prepare).toHaveBeenCalledWith('project-b', 'asset://localhost/shared.png', 256, expect.any(AbortSignal));
    expect((await a)?.src).not.toBe((await b)?.src);
    (await a)?.release();
    (await b)?.release();
  });

  it('waits for the project disk lookup before touching the original on every remount', async () => {
    for (let mount = 0; mount < 2; mount++) {
      let finish!: (result: unknown) => void;
      disk.prepare.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
      const settled = vi.fn();
      const pending = acquire('asset://localhost/image.png', 512, new AbortController().signal, 'project-a').then((value) => {
        settled(value);
        return value;
      });
      await flush();
      expect(settled).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(bitmapMock).not.toHaveBeenCalled();
      finish({ cached: { blob: png(), width: 512, height: 256 }, persist: vi.fn() });
      await flush();
      const preview = await pending;
      expect(preview?.src).toMatch(/^blob:/);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(bitmapMock).not.toHaveBeenCalled();
      preview?.release();
      await vi.advanceTimersByTimeAsync(30_001);
    }
    expect(disk.prepare).toHaveBeenCalledTimes(2);
  });

  it('discards a late disk hit after cancellation without allocating a preview URL', async () => {
    let finish!: (result: unknown) => void;
    disk.prepare.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const controller = new AbortController();
    const pending = acquire('asset://localhost/image.png', 512, controller.signal, 'project-a');
    await flush();
    controller.abort();
    finish({ cached: { blob: png(), width: 512, height: 256 }, persist: vi.fn() });
    await flush();
    expect(await pending).toBeNull();
    expect(createUrl).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shares one derivation and keeps the preview alive until every lease is released', async () => {
    const first = request();
    const second = request();
    await flush();
    const a = await first.promise;
    const b = await second.promise;
    expect(a?.src).toBe(b?.src);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(bitmapMock).toHaveBeenCalledWith(expect.any(Blob), expect.objectContaining({ resizeWidth: 512, resizeHeight: 256 }));
    first.controller.abort();
    a?.release();
    await vi.advanceTimersByTimeAsync(30_001);
    expect(revokeUrl).not.toHaveBeenCalled();
    b?.release();
    b?.release();
    await vi.advanceTimersByTimeAsync(30_001);
    expect(revokeUrl).toHaveBeenCalledExactlyOnceWith(a?.src);
  });

  it('reuses an idle preview when a node returns to the viewport', async () => {
    const first = await lease();
    first.release();
    const second = await lease();
    expect(second.src).toBe(first.src);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    second.release();
  });

  it('pauses queued work during interaction and starts one derivation at a time', async () => {
    fetchMock.mockImplementation(streamedPreviewSource);
    interacting = true;
    let resolveBitmap!: (bitmap: ImageBitmap) => void;
    bitmapMock.mockImplementationOnce(() => new Promise((resolve) => { resolveBitmap = resolve; }));
    const first = request('asset://localhost/one.png');
    const second = request('asset://localhost/two.png');
    await vi.advanceTimersByTimeAsync(240);
    expect(fetchMock).not.toHaveBeenCalled();
    interacting = false;
    await vi.advanceTimersByTimeAsync(80);
    await flushUntilDecode();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    resolveBitmap({ close: vi.fn() } as unknown as ImageBitmap);
    await vi.advanceTimersByTimeAsync(100);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    (await first.promise)?.release();
    (await second.promise)?.release();
  });

  it('drops cancelled queued work without reading its source', async () => {
    interacting = true;
    const item = request();
    item.controller.abort();
    expect(await item.promise).toBeNull();
    interacting = false;
    await vi.advanceTimersByTimeAsync(100);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('closes late decoded bitmaps after cancellation and delivers no stale URL', async () => {
    fetchMock.mockImplementation(streamedPreviewSource);
    let resolveBitmap!: (bitmap: ImageBitmap) => void;
    const close = vi.fn();
    bitmapMock.mockImplementationOnce(() => new Promise((resolve) => { resolveBitmap = resolve; }));
    const item = request();
    await flushUntilDecode();
    item.controller.abort();
    expect(await item.promise).toBeNull();
    const signal = fetchMock.mock.calls[0][1]?.signal;
    expect(signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(10_001);
    expect(warnMock).not.toHaveBeenCalled();
    resolveBitmap({ close } as unknown as ImageBitmap);
    await flush();
    expect(close).toHaveBeenCalledOnce();
    expect(createUrl).not.toHaveBeenCalled();
    expect(warnMock).not.toHaveBeenCalled();
  });

  it('does not abort shared work when only one waiting consumer cancels', async () => {
    const first = request();
    const second = request();
    first.controller.abort();
    await flush();
    expect(await first.promise).toBeNull();
    expect(await second.promise).not.toBeNull();
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(false);
    second.controller.abort();
  });

  it('times out a stalled remote fetch and starts the next queued image', async () => {
    fetchMock.mockImplementationOnce((_source, options) => new Promise((_resolve, reject) => {
      options?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    }));
    const stalled = request('https://example.test/stalled.png');
    const next = request('asset://localhost/next.png');
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    await flush();
    expect(await stalled.promise).toBeNull();
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await next.promise).not.toBeNull();
    next.controller.abort();
  });

  it('falls back on decode timeout while closing the late bitmap before starting another decode', async () => {
    let resolveBitmap!: (bitmap: ImageBitmap) => void;
    const close = vi.fn();
    bitmapMock.mockImplementationOnce(() => new Promise((resolve) => { resolveBitmap = resolve; }));
    const stalled = request();
    const next = request('asset://localhost/next.png');
    await flush();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await stalled.promise).toBeNull();
    expect(warnMock).toHaveBeenCalledExactlyOnceWith('[CanvasImagePreviewCache] 图片预览生成失败', {
      stage: 'decode', errorType: 'TimeoutError', maxEdge: 512,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(createUrl).not.toHaveBeenCalled();
    resolveBitmap({ close } as unknown as ImageBitmap);
    await flush();
    expect(close).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(createUrl).toHaveBeenCalledTimes(1);
    (await next.promise)?.release();
  });

  it('cleans up a late encoding callback after timeout without creating a preview URL', async () => {
    let finishEncode!: BlobCallback;
    const close = vi.fn();
    bitmapMock.mockResolvedValueOnce({ close } as unknown as ImageBitmap);
    const canvas = {
      width: 0, height: 0, getContext: () => ({ drawImage: vi.fn() }),
      toBlob: (callback: BlobCallback) => { finishEncode = callback; },
    };
    vi.stubGlobal('document', {
      documentElement: { classList: { contains: () => false } },
      createElement: () => canvas,
    });
    const item = request();
    await flush();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await item.promise).toBeNull();
    finishEncode(new Blob(['late preview']));
    await flush();
    expect(close).toHaveBeenCalledOnce();
    expect(canvas).toMatchObject({ width: 1, height: 1 });
    expect(createUrl).not.toHaveBeenCalled();
  });

  it('keys by full source revision and size and preserves the refresh query in fetch', async () => {
    const first = await lease('http://asset.localhost/test.png?_refresh=1', 256);
    const second = await lease('http://asset.localhost/test.png?_refresh=2', 256);
    const third = await lease('http://asset.localhost/test.png?_refresh=2', 512);
    expect(new Set([first.src, second.src, third.src]).size).toBe(3);
    expect(fetchMock).toHaveBeenNthCalledWith(2, 'http://asset.localhost/test.png?_refresh=2', expect.any(Object));
    first.release(); second.release(); third.release();
  });

  it.each([
    ['GIF', () => new Blob(['GIF89a'], { type: 'image/gif' })],
    ['SVG', () => new Blob(['<svg width="4000" height="2000"/>'], { type: 'image/svg+xml' })],
    ['APNG', () => png(true)],
    ['animated WebP', () => webp(true)],
  ])('keeps %s on the original source without creating a static thumbnail', async (_, source) => {
    fetchMock.mockImplementation(async () => new Response(source()));
    const item = request();
    await flush();
    const result = await item.promise;
    expect(result?.src).toBe('asset://localhost/image.png');
    result?.release();
    expect(bitmapMock).not.toHaveBeenCalled();
  });

  it.each([
    ['JPEG', () => new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])])],
    ['static WebP', () => webp(false)],
  ])('accepts %s based on actual bytes', async (_, source) => {
    fetchMock.mockImplementation(async () => new Response(source()));
    (await lease()).release();
  });

  it('validates small images and rejects over-budget source dimensions before decode', async () => {
    dimensions.width = 200;
    dimensions.height = 100;
    const small = request();
    await flush();
    const safe = await small.promise;
    expect(safe?.src).toBe('asset://localhost/image.png');
    safe?.release();
    dimensions.width = 10_000;
    const huge = request('asset://localhost/huge.png');
    await flush();
    expect(await huge.promise).toBeNull();
    expect(bitmapMock).not.toHaveBeenCalled();
  });

  it('does not decode unknown dimensions and does not revoke a caller-owned original URL', async () => {
    const { readRasterImageDimensions } = await import('../../src/services/rasterImageDimensions');
    vi.mocked(readRasterImageDimensions).mockResolvedValueOnce(null);
    const unknown = request('blob:unknown');
    await flush();
    expect(await unknown.promise).toBeNull();
    dimensions.width = 200; dimensions.height = 100;
    const small = await lease('blob:caller-owned');
    expect(small.src).toBe('blob:caller-owned');
    small.release();
    await vi.advanceTimersByTimeAsync(30_001);
    expect(revokeUrl).not.toHaveBeenCalledWith('blob:caller-owned');
    expect(bitmapMock).not.toHaveBeenCalled();
  });

  it('retries a later acquisition after CORS/read failure and releases temporary graphics on encode failure', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('CORS'));
    const failed = request();
    await flush();
    expect(await failed.promise).toBeNull();
    const close = vi.fn();
    bitmapMock.mockResolvedValueOnce({ close } as unknown as ImageBitmap);
    vi.stubGlobal('document', {
      documentElement: { classList: { contains: () => false } },
      createElement: () => {
        const canvas = {
          width: 0, height: 0, getContext: vi.fn(() => ({ drawImage: vi.fn() })),
          toBlob: vi.fn(() => { throw new Error('encode failed'); }),
        };
        canvases.push(canvas);
        return canvas;
      },
    });
    const retry = request();
    await flush();
    expect(await retry.promise).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledOnce();
    expect(canvases[0]).toMatchObject({ width: 1, height: 1 });
    expect(createUrl).not.toHaveBeenCalled();
  });

  it('bounds declared and streamed encoded bytes before image decode', async () => {
    fetchMock.mockResolvedValueOnce(new Response(png(), { headers: { 'content-length': String(33 * 1024 * 1024) } }));
    const declared = request();
    await flush();
    expect(await declared.promise).toBeNull();
    const cancel = vi.fn();
    fetchMock.mockResolvedValueOnce(new Response(new ReadableStream({
      start: (controller) => controller.enqueue(new Uint8Array(32 * 1024 * 1024 + 1)),
      cancel,
    })));
    const streamed = request();
    await flush();
    expect(await streamed.promise).toBeNull();
    expect(cancel).toHaveBeenCalledOnce();
    expect(bitmapMock).not.toHaveBeenCalled();
  });

  it('rejects oversized local files with HEAD before the asset protocol reads their full bodies', async () => {
    headMock.mockResolvedValueOnce(new Response(null, { headers: { 'content-length': String(33 * 1024 * 1024) } }));
    const item = request();
    await flush();
    expect(await item.promise).toBeNull();
    expect(headMock).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(bitmapMock).not.toHaveBeenCalled();
  });

  it('evicts idle RGBA memory beyond 32 MiB while keeping live leases', async () => {
    dimensions.height = 4096;
    const active = await lease('asset://localhost/live.png', 1024);
    const released: CanvasImagePreviewLease[] = [];
    for (let index = 0; index < 9; index++) {
      const item = await lease(`asset://localhost/${index}.png`, 1024);
      released.push(item);
      item.release();
    }
    expect(revokeUrl).toHaveBeenCalledWith(released[0].src);
    expect(revokeUrl).not.toHaveBeenCalledWith(active.src);
    active.release();
  });

  it('evicts more than 128 idle entries independently of byte size', async () => {
    const released: CanvasImagePreviewLease[] = [];
    for (let index = 0; index < 129; index++) {
      const item = await lease(`asset://localhost/${index}.png`, 64);
      released.push(item);
      item.release();
    }
    expect(revokeUrl).toHaveBeenCalledExactlyOnceWith(released[0].src);
  });

  it('rejects raw paths, invalid sizes and pre-cancelled work without network access', async () => {
    const controller = new AbortController();
    expect(await acquire('G:/private/image.png', 512, controller.signal)).toBeNull();
    expect(await acquire('asset://localhost/a.png', Number.NaN, controller.signal)).toBeNull();
    controller.abort();
    expect(await acquire('asset://localhost/a.png', 512, controller.signal)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
