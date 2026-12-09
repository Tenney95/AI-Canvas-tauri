/**
 * uploadServiceMemory — 回归测试：uploadService 内存上传治理。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GlobalImageHostingConfig } from '../../src/types/imageHosting';

const hostingUrl = 'https://uploads.example/reference';
const configuredHosting: GlobalImageHostingConfig = {
  provider: 'custom',
  configs: { custom: {
    enabled: true, uploadUrl: hostingUrl, fileField: 'file', responseUrlPath: 'files[0].url', auth: 'none',
  } },
};

type HostingProxyEvent =
  | { event: 'meta'; status: number; headers: [string, string][] }
  | { event: 'chunk'; body: string }
  | { event: 'done' };

const mocks = vi.hoisted(() => ({
  getState: vi.fn<() => { config: { providers: object; imageHosting?: GlobalImageHostingConfig } }>(),
  assertMediaDataUrlSize: vi.fn((bytes: number, kind: string) => {
    const limits: Record<string, number> = {
      image: 32 * 1024 * 1024,
      video: 64 * 1024 * 1024,
      audio: 32 * 1024 * 1024,
      other: 8 * 1024 * 1024,
    };
    if (bytes > limits[kind]) throw new Error('超过内存转换上限');
  }),
  assertMediaDataUrlWithinLimit: vi.fn(),
  bytePartsToBase64Async: vi.fn(async (parts: readonly Uint8Array[]) => Buffer.concat(
    parts.map((part) => Buffer.from(part.buffer, part.byteOffset, part.byteLength)),
  ).toString('base64')),
  consumeMediaDataUrlBudget: vi.fn(),
  invoke: vi.fn(),
  lstat: vi.fn(),
  fingerprintAssetImage: vi.fn(),
}));

vi.mock('../../src/store/useAppStore', () => ({
  useAppStore: {
    getState: () => ({ config: { imageHosting: configuredHosting, ...mocks.getState().config } }),
  },
}));
vi.mock('../../src/services/fs/core', () => ({
  bytePartsToBase64Async: mocks.bytePartsToBase64Async,
  isTauriEnv: () => true,
  // 本地素材走 Tauri asset protocol 读取，上传前会先把路径换成可 fetch 的 URL。
  getAssetUrlFromPath: async (path: string) => `asset://${path}`,
}));
vi.mock('../../src/services/fileService', () => ({
  assertMediaDataUrlSize: mocks.assertMediaDataUrlSize,
  assertMediaDataUrlWithinLimit: mocks.assertMediaDataUrlWithinLimit,
  assertMediaDataUrlWithinLimitAsync: async (
    dataUrl: string,
    kind: string,
    label?: string,
  ) => {
    mocks.assertMediaDataUrlWithinLimit(dataUrl, kind, label);
    return 3;
  },
  consumeMediaDataUrlBudgetBytes: mocks.consumeMediaDataUrlBudget,
  consumeMediaDataUrlBudget: mocks.consumeMediaDataUrlBudget,
  isMediaDataUrl: (value: string) => /^data:/i.test(value),
  readFileToDataUrl: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({
  Channel: class { onmessage?: (event: HostingProxyEvent) => void },
  invoke: async (command: string, args: { onEvent?: { onmessage?: (event: HostingProxyEvent) => void } }) => {
    const response = await mocks.invoke(command, args) as { status: number; body: string };
    if (command !== 'proxy_stream_fetch' || !args.onEvent) return response;
    const channel = args.onEvent;
    channel.onmessage?.({ event: 'meta', status: response.status, headers: [['content-type', 'application/json']] });
    channel.onmessage?.({ event: 'chunk', body: response.body });
    channel.onmessage?.({ event: 'done' });
  },
}));
vi.mock('@tauri-apps/plugin-fs', () => ({ lstat: mocks.lstat }));
vi.mock('../../src/services/fs/assetImageMetadata', () => ({ fingerprintAssetImage: mocks.fingerprintAssetImage }));

import {
  UPLOAD_TIMEOUT_MS,
  resolveMediaReferenceUrl,
  uploadToRemote,
} from '../../src/services/uploadService';
import { resolveImageUrlsSequentially } from '../../src/services/ai/referenceMediaPreparation';

function responseFor(blob: Blob): Response {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'Content-Type': blob.type || 'application/octet-stream' }),
    blob: async () => blob,
  } as Response;
}

describe('uploadService 内存上传治理', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getState.mockReturnValue({ config: { providers: {} } });
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
    mocks.lstat.mockRejectedValue(new Error('文件指纹不可用'));
    mocks.fingerprintAssetImage.mockReset();
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('Blob 超过媒体预算时不进入 multipart 和 Tauri IPC', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => responseFor({
      size: 32 * 1024 * 1024 + 1,
      type: 'image/png',
    } as Blob)));

    await expect(uploadToRemote('asset://localhost/large.png', '', 'image'))
      .rejects.toThrow('超过内存转换上限');
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it.each([
    { name: '没有配置', imageHosting: undefined },
    { name: '旧全局 Uguu', imageHosting: { provider: 'uguu', configs: {} } as const },
  ])('$name 时需要公网链接的本地素材在缓存和上传前报错', async ({ imageHosting }) => {
    mocks.getState.mockReturnValue({ config: { providers: {}, imageHosting } });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const readCache = vi.spyOn(localStorage, 'getItem');

    await expect(uploadToRemote('asset://localhost/no-hosting.png')).rejects.toThrow(/选择|配置/);
    expect(readCache).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it('同路径同大小的素材替换后重新上传，不复用旧内容', async () => {
    const firstDigest = '065e63ae4aaf470d85613fb7e8b57882290868d83020c3f39db0ff73c4d1b292';
    const secondDigest = '372e37ee7c3728ee626af872eb870d91f408eeca8a6997470aa840226fc0c612';
    let source = new Uint8Array([1, 2, 3]);
    let digest = firstDigest;
    mocks.lstat.mockResolvedValue({ size: 3, isFile: true, isSymlink: false });
    mocks.fingerprintAssetImage.mockImplementation(async () => ({ digest, bytes: 3 }));
    const fetchMock = vi.fn(async () => responseFor(new Blob([source], { type: 'image/png' })));
    vi.stubGlobal('fetch', fetchMock);
    let uploads = 0;
    mocks.invoke.mockImplementation(async () => ({ status: 200,
      body: btoa(JSON.stringify({ success: true, files: [{ url: `https://cdn.example/source-version-${++uploads}` }] })),
    }));
    const url = 'asset://localhost/source-version.png';
    const provider = 'versioned-source';
    expect(await uploadToRemote(url, provider)).toBe('https://cdn.example/source-version-1');
    expect(await uploadToRemote(url, provider)).toBe('https://cdn.example/source-version-1');
    source = new Uint8Array([4, 5, 6]);
    digest = secondDigest;
    expect(await uploadToRemote(url, provider)).toBe('https://cdn.example/source-version-2');
    expect(uploads).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const saved = localStorage.getItem('canvas-upload-cache-v4') ?? '';
    expect(saved).not.toContain(url);
    expect(saved).not.toContain('/source-version.png');
  });

  it('排队后实际读到的字节与身份不一致时，在上传前失败', async () => {
    mocks.lstat.mockResolvedValue({ size: 3, isFile: true, isSymlink: false });
    mocks.fingerprintAssetImage.mockResolvedValue({
      digest: '065e63ae4aaf470d85613fb7e8b57882290868d83020c3f39db0ff73c4d1b292', bytes: 3,
    });
    vi.stubGlobal('fetch', vi.fn(async () => responseFor(new Blob([new Uint8Array([4, 5, 6])], { type: 'image/png' }))));
    await expect(uploadToRemote('asset://localhost/changed-while-queued.png', 'changed-source'))
      .rejects.toThrow('参考素材在读取期间发生变化');
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it('无法核实文件内容时不沿用路径缓存，仍使用原有读取权限', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => responseFor(new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }))));
    let uploads = 0;
    mocks.invoke.mockImplementation(async () => ({ status: 200,
      body: btoa(JSON.stringify({ success: true, files: [{ url: `https://cdn.example/unverified-${++uploads}` }] })),
    }));
    const url = 'asset://localhost/unverified-source.png';
    expect(await uploadToRemote(url, 'unverified-source')).toBe('https://cdn.example/unverified-1');
    expect(await uploadToRemote(url, 'unverified-source')).toBe('https://cdn.example/unverified-2');
    expect(localStorage.getItem('canvas-upload-cache-v4')).toBeNull();
  });

  it('不同本地素材也按单并发上传，避免 multipart Base64 峰值叠加', async () => {
    let releasePreparation: () => void = () => undefined;
    const preparationGate = new Promise<void>((resolve) => { releasePreparation = resolve; });
    // 明确让后调用的 B 先完成身份准备，回归 CI 曾出现的合法入队顺序。
    mocks.lstat.mockImplementation(async (path: string) => {
      if (path.endsWith('queue-a.png')) await preparationGate;
      throw new Error('文件指纹不可用');
    });
    const fileBytes = new Uint8Array([1, 2, 3, 4, 5]);
    const fetchMock = vi.fn(async () => responseFor(new Blob([fileBytes], {
      type: 'image/png',
    })));
    vi.stubGlobal('fetch', fetchMock);

    let releaseFirst: () => void = () => undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let invocation = 0;
    let activeUploads = 0;
    let maxActiveUploads = 0;
    mocks.invoke.mockImplementation(async () => {
      const uploadIndex = ++invocation;
      activeUploads += 1;
      maxActiveUploads = Math.max(maxActiveUploads, activeUploads);
      try {
        if (uploadIndex === 1) await firstGate;
        return {
          status: 200,
          body: btoa(JSON.stringify({
            success: true,
            files: [{ url: `https://cdn.example/${uploadIndex}.png` }],
          })),
        };
      } finally {
        activeUploads -= 1;
      }
    });

    const first = uploadToRemote('asset://localhost/queue-a.png');
    const second = uploadToRemote('asset://localhost/queue-b.png');
    await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(mocks.lstat).toHaveBeenCalledTimes(2));
    const firstPreparation = mocks.lstat.mock.results[
      mocks.lstat.mock.calls.findIndex(([path]) => String(path).endsWith('queue-a.png'))
    ].value;
    releasePreparation();
    await expect(firstPreparation).rejects.toThrow('文件指纹不可用');
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    releaseFirst();
    // 指纹准备异步完成，不约束 A/B 谁先入队；两次上传结果与单并发边界都必须保留。
    const results = await Promise.all([first, second]);
    expect(results.toSorted()).toEqual([
      'https://cdn.example/1.png',
      'https://cdn.example/2.png',
    ]);
    expect(maxActiveUploads).toBe(1);
    expect(mocks.invoke).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstBody = mocks.invoke.mock.calls[0]?.[1]?.req?.body as string;
    expect(() => atob(firstBody)).not.toThrow();
    expect(atob(firstBody)).toContain('Content-Disposition: form-data; name="file"');
    expect(atob(firstBody)).toContain(String.fromCharCode(...fileBytes));
  });

  it.each([
    ['audio', 'wav', 'audio/wav', '/uploads/audios?retention_days=3'],
    ['video', 'mp4', 'video/mp4', '/uploads/videos?retention_days=3'],
    ['image', 'png', 'image/png', '/uploads/images'],
  ] as const)('APIMart %s 本地素材经当前连接 multipart 上传', async (kind, extension, mime, endpoint) => {
    vi.stubGlobal('window', undefined);
    const baseUrl = 'https://api.apib.ai/v1';
    const source = `asset://localhost/素材.${extension}`;
    const result = `https://cdn.example/apimart/reference.${extension}`;
    const bytes = Uint8Array.of(11, 42, 95);
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(responseFor(new Blob([bytes], { type: mime })))
      .mockResolvedValueOnce(Response.json({ url: result }));
    mocks.getState.mockReturnValue({ config: { providers: { apimart: { apiKey: 'fixture-current-key', baseUrl: `${baseUrl}/` } } } });
    vi.stubGlobal('fetch', fetchMock);

    await expect(resolveMediaReferenceUrl(source, { provider: 'apimart', kind })).resolves.toBe(result);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [target, request] = fetchMock.mock.calls[1];
    expect(target).toBe(`${baseUrl}${endpoint}`);
    expect(request?.method).toBe('POST');
    expect(new Headers(request?.headers).get('Authorization')).toBe('Bearer fixture-current-key');
    expect(request?.body).toBeInstanceOf(FormData);
    const file = (request?.body as FormData).get('file');
    if (!(file instanceof File)) throw new Error('Expected the reference file multipart part');
    expect(file.name.endsWith(`.${extension}`)).toBe(true);
    expect(file.type).toBe(mime);
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
  });

  it.each([
    ['audio', 15 * 1024 * 1024, 'audio/wav'],
    ['video', 50 * 1024 * 1024, 'video/mp4'],
  ] as const)('APIMart %s 超过接口文件上限时在上传请求前拒绝', async (kind, limit, mime) => {
    vi.stubGlobal('window', undefined);
    const source = `asset://localhost/${kind}-large`;
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(responseFor({ size: limit + 1, type: mime } as Blob));
    mocks.getState.mockReturnValue({ config: { providers: { apimart: { apiKey: 'fixture-current-key' } } } });
    vi.stubGlobal('fetch', fetchMock);

    await expect(resolveMediaReferenceUrl(source, { provider: 'apimart', kind })).rejects.toThrow(/超过|最大|上限/);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([source]);
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it('APIMart 音频额度不足时停止并脱敏，已公开的素材直链仍原样交给生成接口', async () => {
    vi.stubGlobal('window', undefined);
    const source = 'asset://localhost/额度测试.wav';
    const apiKey = 'fixture-private-audio-key';
    const publicUrl = 'https://cdn.example/reference.wav?clip=123';
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(responseFor(new Blob([Uint8Array.of(2, 7)], { type: 'audio/wav' })))
      .mockResolvedValueOnce(Response.json({ error: { message: `quota exhausted ${apiKey}` } }, { status: 429 }));
    mocks.getState.mockReturnValue({ config: { providers: { apimart: { apiKey } } } });
    vi.stubGlobal('fetch', fetchMock);

    await expect(resolveMediaReferenceUrl(publicUrl, { provider: 'apimart', kind: 'audio' })).resolves.toBe(publicUrl);
    expect(fetchMock).not.toHaveBeenCalled();
    const error = await resolveMediaReferenceUrl(source, { provider: 'apimart', kind: 'audio' }).catch((error: unknown) => error);
    expect(error).toMatchObject({ message: expect.stringContaining('429') });
    expect((error as Error).message).not.toContain(apiKey);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([source, 'https://api.apib.ai/v1/uploads/audios?retention_days=3']);
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it('剪辑台按首尾顺序内联天河转场帧，同名自定义连接仍使用配置的托管方式', async () => {
    const firstFrame = 'data:image/webp;base64,Zmlyc3Q=';
    const lastFrame = 'data:image/webp;base64,bGFzdA==';
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    mocks.getState.mockReturnValue({ config: { providers: {
      'editor-tianhe': { catalogId: 'tianhe', imageHosting: { enabled: true, uploadUrl: 'https://unused.example/upload' } },
      tianhe: { catalogId: 'custom-openai' },
    } } });
    await expect(resolveImageUrlsSequentially([firstFrame, lastFrame], 'editor-tianhe'))
      .resolves.toEqual([firstFrame, lastFrame]);
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();

    const hosted = 'https://cdn.example/editor-custom-frame.webp';
    mocks.invoke.mockResolvedValueOnce({ status: 200, body: btoa(JSON.stringify({ success: true, files: [{ url: hosted }] })) });
    await expect(resolveImageUrlsSequentially([firstFrame], 'tianhe')).resolves.toEqual([hosted]);
    expect(mocks.invoke).toHaveBeenCalledWith('proxy_stream_fetch', expect.objectContaining({ req: expect.objectContaining({ url: hostingUrl }) }));
  });

  it('Data URL scheme 大小写不能绕过预算和 publicUrl 上传', async () => {
    mocks.invoke.mockResolvedValue({
      status: 200,
      body: btoa(JSON.stringify({
        success: true,
        files: [{ url: 'https://cdn.example/uppercase.png' }],
      })),
    });

    await expect(resolveMediaReferenceUrl('DATA:image/png;base64,AQID', {
      kind: 'image',
      mode: 'publicUrl',
    })).resolves.toBe('https://cdn.example/uppercase.png');
    expect(mocks.assertMediaDataUrlWithinLimit).toHaveBeenCalledWith(
      'DATA:image/png;base64,AQID',
      'image',
      '图片参考',
    );
    expect(mocks.invoke).toHaveBeenCalledWith('proxy_stream_fetch', expect.any(Object));
  });

  it('Data URL 超长 header 在生成缓存键和 multipart 前被拒绝', async () => {
    mocks.assertMediaDataUrlWithinLimit.mockImplementationOnce(() => {
      throw new Error('Data URL 元数据长度超限');
    });

    await expect(uploadToRemote(`data:image/png;name=${'x'.repeat(5000)},AQID`))
      .rejects.toThrow('Data URL 元数据长度超限');
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it('大 Data URL 缓存指纹扫描会让出事件循环并响应取消', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('取消缓存指纹', 'AbortError')), 0);
    const task = uploadToRemote(
      `data:image/png;base64,${'A'.repeat(2 * 1024 * 1024)}`,
      '',
      'image',
      controller.signal,
    );

    await expect(task).rejects.toMatchObject({ name: 'AbortError' });
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(mocks.bytePartsToBase64Async).not.toHaveBeenCalled();
  });

  it('同源并发调用只上传一次并共享结果', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => responseFor(new Blob([new Uint8Array([4, 5, 6])], {
      type: 'image/png',
    }))));
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command !== 'proxy_stream_fetch') return true;
      await gate;
      return {
        status: 200,
        body: btoa(JSON.stringify({ success: true, files: [{ url: 'https://cdn.example/shared.png' }] })),
      };
    });

    const first = uploadToRemote('data:image/png;base64,AQIE');
    const second = uploadToRemote('data:image/png;base64,AQIE');
    await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledTimes(1));
    release();
    await expect(Promise.all([first, second])).resolves.toEqual([
      'https://cdn.example/shared.png',
      'https://cdn.example/shared.png',
    ]);
    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'proxy_stream_fetch')).toHaveLength(1);
  });

  it('同源并发中单个消费者取消不会中止其他消费者', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => responseFor(new Blob([new Uint8Array([4, 5, 7])], {
      type: 'image/png',
    }))));
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command !== 'proxy_stream_fetch') return true;
      await gate;
      return {
        status: 200,
        body: btoa(JSON.stringify({
          success: true,
          files: [{ url: 'https://cdn.example/still-shared.png' }],
        })),
      };
    });

    const controller = new AbortController();
    const cancelled = uploadToRemote(
      'data:image/png;base64,BAUH', '', 'image', controller.signal,
    );
    const survivor = uploadToRemote('data:image/png;base64,BAUH');
    await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledTimes(1));
    controller.abort(new DOMException('取消单个等待者', 'AbortError'));
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });

    release();
    await expect(survivor).resolves.toBe('https://cdn.example/still-shared.png');
    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'proxy_stream_fetch')).toHaveLength(1);
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'cancel_proxy_fetch')).toBe(false);
  });

  it('失败上传会释放串行队列，后续素材仍可继续', async () => {
    const fetchMock = vi.fn(async () => responseFor(new Blob([new Uint8Array([7, 8, 9])], {
      type: 'image/png',
    })));
    vi.stubGlobal('fetch', fetchMock);
    let releaseFailure: () => void = () => undefined;
    const failureGate = new Promise<void>((resolve) => { releaseFailure = resolve; });
    let proxyCalls = 0;
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command !== 'proxy_stream_fetch') return true;
      proxyCalls += 1;
      if (proxyCalls === 1) {
        await failureGate;
        throw new Error('模拟上传失败');
      }
      return {
        status: 200,
        body: btoa(JSON.stringify({ success: true, files: [{ url: 'https://cdn.example/recovered.png' }] })),
      };
    });

    const failed = uploadToRemote('asset://localhost/failing-source.png');
    const failedOutcome = expect(failed).rejects.toMatchObject({
      message: expect.stringContaining('自定义图床上传失败'),
      cause: expect.objectContaining({ message: '模拟上传失败' }),
    });
    // 身份摘要异步完成，不假设调用顺序即入队顺序；先确认失败项实际占用队列。
    await vi.waitFor(() => expect(proxyCalls).toBe(1));
    const recovered = uploadToRemote('asset://localhost/recovered-source.png');
    const recoveredOutcome = expect(recovered).resolves.toBe('https://cdn.example/recovered.png');
    await vi.waitFor(() => expect(mocks.lstat).toHaveBeenCalledTimes(2));
    expect(proxyCalls).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    releaseFailure();
    await Promise.all([failedOutcome, recoveredOutcome]);
    expect(proxyCalls).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('缓存隔离 provider/kind，且旧 32 位碰撞 payload 不会串用结果', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => responseFor(new Blob([new Uint8Array([10, 11, 12])], {
      type: 'image/png',
    }))));
    let proxyCalls = 0;
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command !== 'proxy_stream_fetch') return true;
      proxyCalls += 1;
      return {
        status: 200,
        body: btoa(JSON.stringify({
          success: true,
          files: [{ url: `https://cdn.example/cache-${proxyCalls}` }],
        })),
      };
    });

    const source = 'asset://localhost/provider-scope.png';
    await uploadToRemote(source, '', 'image');
    await uploadToRemote(source, 'cache-provider', 'image');
    await uploadToRemote('data:image/png;base64,s3HmNtbb234r', '', 'image');
    await uploadToRemote('data:image/png;base64,XAOgGXpSiMuF', '', 'image');
    expect(proxyCalls).toBe(4);
  });

  it('方舟缺少 TOS 配置时不沿用公共图床缓存，也不回退上传', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => responseFor(new Blob([new Uint8Array([10, 11, 12])], {
      type: 'image/png',
    }))));
    mocks.invoke.mockResolvedValue({ status: 200, body: btoa(JSON.stringify({
      success: true, files: [{ url: 'https://cdn.example/public-cache' }],
    })) });
    const source = 'asset://localhost/tos-cache-scope.png';
    await expect(uploadToRemote(source, '', 'image')).resolves.toBe('https://cdn.example/public-cache');
    mocks.invoke.mockClear();
    await expect(uploadToRemote(source, 'volcengine', 'image')).rejects.toThrow('配置北京私有 TOS');
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it.each(['image', 'video', 'audio'] as const)('万象的本地 %s 在读取、连接图床与全局托管选择前拒绝独立上传', async (kind) => {
    mocks.getState.mockReturnValue({ config: { providers: { 'own-relayon': {
      catalogId: 'relayonapi', imageHosting: { enabled: true, uploadUrl: 'https://unused.example/upload' },
    } } } });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(uploadToRemote('http://asset.localhost/reference.bin', 'own-relayon', kind))
      .rejects.toThrow('万象本地参考素材须随模型请求提交文件');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.lstat).not.toHaveBeenCalled();
    expect(mocks.fingerprintAssetImage).not.toHaveBeenCalled();
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it.each(['relayonapi', 'cccapi', 'sora2u', 'grsai', 'aigc-si'])('连接改为 %s 后不复用旧公共上传结果，也不读取原素材', async (catalogId) => {
    const provider = `changed-to-${catalogId}`;
    const source = 'data:image/png;base64,AQID';
    mocks.getState.mockReturnValue({ config: { providers: { [provider]: { catalogId: 'custom-openai' } } } });
    const fetchMock = vi.fn(async () => responseFor(new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' })));
    vi.stubGlobal('fetch', fetchMock);
    mocks.invoke.mockResolvedValue({ status: 200, body: btoa(JSON.stringify({
      success: true, files: [{ url: 'https://cdn.example/before-relayon' }],
    })) });
    await expect(uploadToRemote(source, provider)).resolves.toBe('https://cdn.example/before-relayon');
    expect(localStorage.getItem('canvas-upload-cache-v4')).not.toBeNull();
    fetchMock.mockClear(); mocks.invoke.mockClear();
    mocks.getState.mockReturnValue({ config: { providers: { [provider]: { catalogId } } } });
    await expect(uploadToRemote(source, provider)).rejects.toThrow(/不会改传(?:全局)?图床/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it.each(['cccapi', 'sora2u', 'grsai', 'aigc-si'].flatMap((catalogId) =>
    (['image', 'video', 'audio'] as const).map((kind) => ({ catalogId, kind }))))('$catalogId 的本地 $kind 不使用连接图床，公网 URL 保留', async ({ catalogId, kind }) => {
    const provider = `own-${catalogId}-${kind}`;
    mocks.getState.mockReturnValue({ config: { providers: { [provider]: {
      catalogId, imageHosting: { enabled: true, uploadUrl: 'https://unused.example/upload' },
    } } } });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(uploadToRemote('blob:local-reference', provider, kind)).rejects.toThrow('不会改传图床');
    const remote = `https://cdn.example/public-${kind}`;
    await expect(uploadToRemote(remote, provider, kind)).resolves.toBe(remote);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.lstat).not.toHaveBeenCalled();
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it('万象的公网地址与显式内联模式保留，取消仍返回 AbortError', async () => {
    mocks.getState.mockReturnValue({ config: { providers: { 'own-relayon': { catalogId: 'relayonapi' } } } });
    const remote = 'https://cdn.example/public-reference.mp4';
    await expect(uploadToRemote(remote, 'own-relayon', 'video')).resolves.toBe(remote);
    const inline = 'data:audio/mpeg;base64,AQID';
    await expect(resolveMediaReferenceUrl(inline, { provider: 'own-relayon', kind: 'audio', mode: 'dataUrl' })).resolves.toBe(inline);
    const controller = new AbortController();
    controller.abort(new DOMException('用户取消', 'AbortError'));
    await expect(uploadToRemote('asset://localhost/cancel.png', 'own-relayon', 'image', controller.signal))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it.each(['apimart', 'cccapi', 'toapis', 'libapi', 'relayonapi', 'aigc-si', 'sora2u', 'grsai'])('名称恰好为 %s 的自定义连接仍可使用全局托管', async (provider) => {
    mocks.getState.mockReturnValue({ config: { providers: { [provider]: { catalogId: 'custom-openai' } } } });
    vi.stubGlobal('fetch', vi.fn(async () => responseFor(new Blob([new Uint8Array([4, 5, 6])], { type: 'image/png' }))));
    mocks.invoke.mockResolvedValue({ status: 200, body: btoa(JSON.stringify({
      success: true, files: [{ url: 'https://cdn.example/custom-same-name' }],
    })) });
    await expect(uploadToRemote('data:image/png;base64,BAUG', provider)).resolves.toBe('https://cdn.example/custom-same-name');
    expect(mocks.invoke).toHaveBeenCalledWith('proxy_stream_fetch', expect.objectContaining({ req: expect.objectContaining({ url: hostingUrl }) }));
  });

  it('外部取消会调用 cancel_proxy_fetch 真正停止原生上传', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => responseFor(new Blob([new Uint8Array([13, 14, 15])], {
      type: 'image/png',
    }))));
    let rejectProxy: (reason: unknown) => void = () => undefined;
    mocks.invoke.mockImplementation((command: string) => {
      if (command === 'cancel_proxy_fetch') {
        rejectProxy(new Error('请求已取消'));
        return Promise.resolve(true);
      }
      return new Promise((_, reject) => { rejectProxy = reject; });
    });
    const controller = new AbortController();
    const task = uploadToRemote(
      'asset://localhost/cancel-source.png', '', 'image', controller.signal,
    );
    await vi.waitFor(() => expect(
      mocks.invoke.mock.calls.some(([command]) => command === 'proxy_stream_fetch'),
    ).toBe(true));
    controller.abort(new DOMException('用户取消', 'AbortError'));

    await expect(task).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith(
      'cancel_proxy_fetch',
      expect.objectContaining({ requestId: expect.stringMatching(/^proxy-/) }),
    ));
  });

  it('multipart 读取完成后若已取消，不再执行 Base64 编码或原生请求', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => responseFor(new Blob([new Uint8Array([21, 22, 23])], {
      type: 'image/png',
    }))));
    let finishRead: (result: ReadableStreamReadResult<Uint8Array>) => void = () => undefined;
    const readSpy = vi.spyOn(ReadableStreamDefaultReader.prototype, 'read').mockImplementationOnce(
      () => new Promise<ReadableStreamReadResult<Uint8Array>>((resolve) => { finishRead = resolve; }),
    );
    const controller = new AbortController();
    try {
      const task = uploadToRemote(
        'asset://localhost/cancel-before-encoding.png', '', 'image', controller.signal,
      );
      await vi.waitFor(() => expect(readSpy).toHaveBeenCalledOnce());
      controller.abort(new DOMException('取消 multipart', 'AbortError'));
      await expect(task).rejects.toMatchObject({ name: 'AbortError' });
      finishRead({ value: new Uint8Array([21, 22, 23]), done: false });
      for (let index = 0; index < 4; index += 1) await Promise.resolve();
      expect(mocks.bytePartsToBase64Async).not.toHaveBeenCalled();
      expect(mocks.invoke).not.toHaveBeenCalledWith('proxy_stream_fetch', expect.anything());
    } finally {
      readSpy.mockRestore();
    }
  });

  it('120 秒超时会中止原生代理并允许后续素材上传', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async () => responseFor(new Blob([new Uint8Array([16, 17, 18])], {
      type: 'image/png',
    }))));
    let keepProxyPending = true;
    let rejectProxy: (reason: unknown) => void = () => undefined;
    mocks.invoke.mockImplementation((command: string) => {
      if (command === 'cancel_proxy_fetch') {
        rejectProxy(new Error('原生请求已取消'));
        return Promise.resolve(true);
      }
      if (keepProxyPending) return new Promise((_, reject) => { rejectProxy = reject; });
      return Promise.resolve({
        status: 200,
        body: btoa(JSON.stringify({
          success: true,
          files: [{ url: 'https://cdn.example/after-timeout.png' }],
        })),
      });
    });
    const task = uploadToRemote('asset://localhost/timeout-source.png');
    const timeoutRejection = expect(task).rejects.toThrow('媒体上传等待超过 120 秒');
    // Blob／multipart 准备还要经过真实异步任务，不能靠固定微任务次数判断请求已启动。
    await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('proxy_stream_fetch', expect.anything()));
    await vi.advanceTimersByTimeAsync(UPLOAD_TIMEOUT_MS);
    await timeoutRejection;
    expect(mocks.invoke).toHaveBeenCalledWith(
      'cancel_proxy_fetch',
      expect.objectContaining({ requestId: expect.stringMatching(/^proxy-/) }),
    );
    await vi.advanceTimersByTimeAsync(0);
    keepProxyPending = false;
    await expect(uploadToRemote('asset://localhost/after-timeout.png'))
      .resolves.toBe('https://cdn.example/after-timeout.png');
  });

  it('本机素材读取未结算时保持受控隔离，不会提前启动下一个大上传', async () => {
    vi.useFakeTimers();
    const loaded = responseFor(new Blob([new Uint8Array([31, 32, 33])], {
      type: 'image/png',
    }));
    let rejectStuckRead: (reason: unknown) => void = () => undefined;
    const fetchMock = vi.fn<typeof fetch>()
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectStuckRead = reject; }))
      .mockResolvedValue(loaded);
    vi.stubGlobal('fetch', fetchMock);
    mocks.invoke.mockResolvedValue({ status: 200, body: btoa(JSON.stringify({
      success: true, files: [{ url: 'https://cdn.example/after-isolation.png' }],
    })) });

    const stuck = uploadToRemote('asset://localhost/stuck-native.png');
    const stuckRejection = expect(stuck).rejects.toThrow('媒体上传等待超过 120 秒');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(UPLOAD_TIMEOUT_MS);
    await stuckRejection;

    const isolated = uploadToRemote('asset://localhost/must-not-overlap.png');
    await expect(isolated).rejects.toThrow('已隔离新上传');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mocks.invoke).not.toHaveBeenCalled();

    rejectStuckRead(new Error('模拟素材读取最终结算'));
    await vi.advanceTimersByTimeAsync(0);
    await expect(uploadToRemote('asset://localhost/after-isolation.png'))
      .resolves.toBe('https://cdn.example/after-isolation.png');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
  });
});
