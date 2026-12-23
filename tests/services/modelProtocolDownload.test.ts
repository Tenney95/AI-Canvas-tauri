/**
 * modelProtocolDownload — 回归测试：declarative task result download。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelExecutionProtocolV2, ResolvedModelProtocolPoll } from '../../src/types/aiTypes';
import { singleTaskVideoAlternates } from '../../src/services/ai/modelProtocolPoll';
import {
  executeModelProtocol,
  parseModelExecutionProtocol,
  pollResolvedModelProtocol,
  submitModelProtocol,
} from '../../src/services/ai/modelProtocol';

const json = (value: unknown) => new Response(JSON.stringify(value), {
  headers: { 'Content-Type': 'application/json' },
});
const video = () => new Response(new Uint8Array([1, 2, 3]), {
  headers: { 'Content-Type': 'video/mp4' },
});
const fixture = (): ModelExecutionProtocolV2 => ({
  version: 2,
  mode: 'async',
  submit: { method: 'POST', path: '/videos', body: { model: '{{model}}', prompt: '{{prompt}}' } },
  response: { type: 'json', taskIdPath: 'id' },
  poll: {
    method: 'GET', path: '/videos/{{submit.id}}',
    response: {
      statusPath: 'status', successValues: ['completed'], failureValues: ['failed'],
      result: {
        mimeType: 'video/mp4',
        download: { method: 'GET', path: '/videos/{{submit.id}}/content', headers: { Accept: 'video/mp4' } },
      },
    },
  },
});
const options = () => ({
  protocol: fixture(), baseUrl: 'https://gateway.example/v1', apiKey: 'connection-secret',
  variables: { model: 'custom-video', prompt: 'private prompt' },
});

const runtime = vi.hoisted(() => ({ desktop: false }));
vi.mock('../../src/services/fs/core', async (original) => ({
  ...await original<typeof import('../../src/services/fs/core')>(),
  isTauriEnv: () => runtime.desktop,
}));

beforeEach(() => { vi.unstubAllGlobals(); runtime.desktop = false; });

describe('official relay single-result and fallback handling', () => {
  const taskId = 'original-task';
  const base = 'https://toapis.com/v1';
  const toapis = (): ResolvedModelProtocolPoll => ({
    method: 'GET', url: `${base}/videos/generations/${taskId}`, auth: { type: 'bearer' },
    statusPath: 'status', successValues: ['completed'], failureValues: ['failed', 'cancelled'],
    resultUrlPath: 'result.data.*.url', resultMimeType: 'video/mp4', intervalMs: 1, maxAttempts: 1,
  });

  it('never lends a single queried item alternate to a multi-task delivery', () => {
    const result = { videoDownloadAlternates: [{ primary: 'https://cdn.example/common.mp4', alternate: 'https://files.toapis.com/first.mp4' }] };
    expect(singleTaskVideoAlternates(1, result)).toEqual(result.videoDownloadAlternates);
    expect(singleTaskVideoAlternates(2, result)).toBeUndefined();
  });

  it('keeps backup and primary paired; ignores poster, foreign and wrong-row backup URLs', async () => {
    const main = 'https://cdn.example/main.mp4';
    const secondary = 'https://cdn.example/second.mp4';
    const backup = 'https://files.toapis.com/backup.mp4?signature=fixture';
    const network = vi.fn().mockResolvedValueOnce(json({ id: taskId, status: 'completed', result: { type: 'video', data: [
      { url: main, fallback_url: backup, fallback_last_frame_url: 'https://files.toapis.com/poster.png' },
      { url: secondary, fallback_url: 'https://files.toapis.com.example/foreign.mp4' },
      { fallback_url: 'https://files.toapis.com/unpaired.mp4' },
    ] } }));
    vi.stubGlobal('fetch', network);
    await expect(pollResolvedModelProtocol(toapis(), 'fixture-key', undefined, base, undefined, undefined, taskId, 'toapis'))
      .resolves.toEqual({ urls: [main, secondary], videoDownloadAlternates: [{ primary: main, alternate: backup }] });
    expect(network).toHaveBeenCalledExactlyOnceWith(toapis().url, expect.objectContaining({ method: 'GET' }));
  });

  it.each(['completed', 'failed'])('rejects wrong ToAPIs ID before classifying %s', async (status) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(json({ id: 'foreign-task', status, result: { data: [{ url: 'https://cdn.example/wrong.mp4' }] } })));
    await expect(pollResolvedModelProtocol(toapis(), 'fixture-key', undefined, base, undefined, undefined, taskId, 'toapis'))
      .rejects.toThrow('未确认原任务 ID');
  });

  it('reuses an old official RelayOn URL-only receipt without flattening aliases into extra results', async () => {
    const relayon = 'https://relayonapi.com/v1';
    const main = 'https://cdn.example/primary.mp4';
    const network = vi.fn().mockResolvedValueOnce(json({ status: 'completed', video_url: main, content: { video_url: 'https://cdn.example/alias.mp4' } }));
    vi.stubGlobal('fetch', network);
    const poll = { ...toapis(), url: `${relayon}/videos/${taskId}`, resultUrlPath: 'url', failureValues: ['failed'] };
    await expect(pollResolvedModelProtocol(poll, 'fixture-key', undefined, relayon, undefined, undefined, taskId, 'relayonapi'))
      .resolves.toEqual({ urls: [main] });
    expect(network).toHaveBeenCalledExactlyOnceWith(poll.url, expect.objectContaining({ method: 'GET' }));
  });

  it('fails closed if old RelayOn explicitly echoes another task ID', async () => {
    const relayon = 'https://relayonapi.com/v1';
    const poll = { ...toapis(), url: `${relayon}/videos/${taskId}`, resultUrlPath: 'url', failureValues: ['failed'] };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(json({ id: taskId, task_id: 'foreign-task', status: 'completed',
      video_url: 'https://cdn.example/wrong.mp4' })));
    await expect(pollResolvedModelProtocol(poll, 'fixture-key', undefined, relayon, undefined, undefined, taskId, 'relayonapi'))
      .rejects.toThrow('与原任务 ID 不一致');
  });
});

describe('desktop protected video streaming handoff', () => {
  const taskId = 'original-task-2';
  const buildPoll = (base: string): ResolvedModelProtocolPoll => ({
    method: 'GET', url: `${base}/videos/${taskId}`, auth: { type: 'bearer' },
    statusPath: 'status', successValues: ['completed'], failureValues: ['failed'], errorPath: 'error.message',
    resultMimeType: 'video/mp4', resultDownload: { url: `${base}/videos/${taskId}/content` },
    intervalMs: 1, maxAttempts: 2,
  });

  const relayBase = 'https://api.relayonapi.com/v1';
  const direct = 'https://cdn.example/movie.mp4?sig=a%2Fb%2Bc&expires=123';
  const relayPoll = (): ResolvedModelProtocolPoll => ({
    ...buildPoll(relayBase), resultUrlFallbackPaths: ['url', 'video_url', 'content.video_url'],
  });
  const queryRelay = (poll: ResolvedModelProtocolPoll) =>
    pollResolvedModelProtocol(poll, 'fixture+key', undefined, relayBase, undefined, undefined, taskId, 'relayonapi');

  it.each([
    { url: direct, video_url: 'https://cdn.example/other.mp4' },
    { url: 'not-a-url', video_url: direct },
    { video_url: ['invalid', direct, 'https://cdn.example/other.mp4'] },
    { content: { video_url: direct } },
    { url: relayPoll().resultDownload!.url, content: { video_url: direct } },
  ])('pairs one signed link with the same RelayOn content request %#', async (result) => {
    runtime.desktop = true;
    const poll = relayPoll();
    const primary = poll.resultDownload!.url;
    const network = vi.fn().mockResolvedValueOnce(json({ status: 'completed', task_id: taskId, site_task_id: 'site', ...result }));
    vi.stubGlobal('fetch', network);
    await expect(queryRelay(poll)).resolves.toEqual({ urls: [primary], videoDownloadAlternates: [{ primary, alternate: direct }] });
    expect(network).toHaveBeenCalledTimes(1);
  });

  it.each(['completed', 'failed'])('rejects a mismatched RelayOn download task before handling %s', async (status) => {
    runtime.desktop = true;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(json({ status, id: taskId, task_id: 'foreign', url: direct })));
    await expect(queryRelay(relayPoll())).rejects.toThrow('与原任务 ID 不一致');
  });

  it.each(['http://cdn.example/v.mp4', 'https://user:pass@cdn.example/v.mp4',
    'https://cdn.example/v.mp4?key=fixture%2Bkey', relayBase + '/videos/other/content', '//cdn.example/v.mp4',
  ])('does not use an unsafe RelayOn alternate %#', async (url) => {
    runtime.desktop = true;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(json({ status: 'completed', url })));
    const poll = relayPoll();
    await expect(queryRelay(poll)).resolves.toEqual({ urls: [poll.resultDownload!.url] });
  });

  it('lets a built-in RelayOn direct-link task use its own content endpoint only when no usable link exists', async () => {
    runtime.desktop = true;
    const poll = { ...relayPoll(), resultDownload: undefined, resultUrlPath: 'url' };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(json({ status: 'completed', content: { video_url: direct } }))
      .mockResolvedValueOnce(json({ status: 'completed', video_url: [direct, 'https://cdn.example/other.mp4'] }))
      .mockResolvedValueOnce(json({ status: 'completed' })).mockResolvedValueOnce(json({ status: 'completed' })));
    await expect(queryRelay(poll)).resolves.toEqual({ urls: [direct] });
    await expect(queryRelay(poll)).resolves.toEqual({ urls: [direct] });
    await expect(queryRelay(poll)).resolves.toEqual({ urls: [poll.url + '/content'] });
    await expect(queryRelay({ ...poll, resultUrlFallbackPaths: undefined })).rejects.toThrow('未返回配置的结果');
  });

  it.each([
    ['relayonapi', 'https://api.relayonapi.com/v1'],
    ['relayonapi', 'https://relayonapi.com/v1'],
    ['aigc-si', 'https://aigc-si.com/v1'],
    ['tianhe', 'https://hcc-chat.shuzhisuanwang.com/v1'],
  ])('hands the completed %s task at %s to the native writer without buffering bytes', async (catalog, base) => {
    runtime.desktop = true;
    const poll = buildPoll(base);
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ id: taskId, status: 'completed' }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(pollResolvedModelProtocol(poll, 'connection-secret', undefined, base, undefined, undefined, taskId, catalog))
      .resolves.toEqual({ urls: [poll.resultDownload!.url] });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(poll.url, expect.objectContaining({
      method: 'GET', headers: { Authorization: 'Bearer connection-secret' },
    }));
  });

  it.each(['web', 'no-opt-in', 'wrong-site', 'wrong-task', 'custom-header', 'signed-download'] as const)(
    'keeps the bounded route for %s', async (scenario) => {
      runtime.desktop = scenario !== 'web';
      const base = scenario === 'wrong-site' ? 'https://gateway.example/v1' : 'https://api.relayonapi.com/v1';
      const poll = buildPoll(base);
      if (scenario === 'custom-header') poll.resultDownload!.headers = { Accept: 'video/mp4' };
      if (scenario === 'signed-download') poll.resultDownload!.url += '?signature=sample';
      const fetchMock = vi.fn().mockResolvedValueOnce(json({ status: 'completed' }))
        .mockResolvedValueOnce(new Response(new Uint8Array([1]), { headers: { 'Content-Length': String(64 * 1024 * 1024 + 1) } }));
      vi.stubGlobal('fetch', fetchMock);
      await expect(pollResolvedModelProtocol(poll, 'connection-secret', undefined, base, undefined, undefined,
        scenario === 'wrong-task' ? 'another-task' : taskId, scenario === 'no-opt-in' ? undefined : 'relayonapi'))
        .rejects.toThrow('64 MiB');
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([poll.url, poll.resultDownload!.url]);
    },
  );
});

describe('declarative task result download', () => {
  it.each(['download', 'fetch-url'] as const)('redacts credentials from a failed %s result without re-submitting generation', async (mode) => {
    const config = options();
    config.apiKey = 'fixture+download/private';
    if (mode === 'fetch-url') {
      config.protocol.poll!.response.result = { mimeType: 'video/mp4', urlPath: 'url', fetchUrl: true };
    }
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ id: 'original-task' }))
      .mockResolvedValueOnce(json({ status: 'completed', url: 'https://gateway.example/v1/content' }))
      .mockResolvedValueOnce(new Response(`Invalid key ${config.apiKey}; encoded=${encodeURIComponent(config.apiKey)}`, { status: 403 }));
    vi.stubGlobal('fetch', fetchMock);
    const error = await executeModelProtocol(config).catch((reason: unknown) => reason);
    expect(error).toMatchObject({ name: 'ModelProtocolHttpError', status: 403 });
    expect((error as Error).message).toContain('模型结果下载失败');
    expect((error as Error).message).toContain('[REDACTED]');
    expect((error as Error).message).not.toContain(config.apiKey);
    expect((error as Error).message).not.toContain(encodeURIComponent(config.apiKey));
    expect((error as Error).stack).not.toContain(config.apiKey);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('downloads binary content after successful polling without requiring a result URL', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ id: 'video-1' }))
      .mockResolvedValueOnce(json({ status: 'completed' })).mockResolvedValueOnce(video());
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    const result = await executeModelProtocol({ ...options(), signal: controller.signal });
    expect(result).toEqual({ urls: ['data:video/mp4;base64,AQID'], taskId: 'video-1' });
    expect(fetchMock).toHaveBeenNthCalledWith(3, 'https://gateway.example/v1/videos/video-1/content',
      expect.objectContaining({ method: 'GET', signal: expect.any(AbortSignal),
        headers: { Accept: 'video/mp4', Authorization: 'Bearer connection-secret' } }));
    expect(fetchMock.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(1);
  });

  it('resumes the captured download request with the current connection key and no submit payload', async () => {
    const config = options();
    config.protocol.auth = { type: 'query', name: 'key' };
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ id: 'video-2', unrelated: 'untrusted full response' }))
      .mockResolvedValueOnce(json({ status: 'completed' })).mockResolvedValueOnce(video());
    vi.stubGlobal('fetch', fetchMock);
    const submitted = await submitModelProtocol(config);
    const snapshot = JSON.stringify(submitted.poll);
    expect(snapshot).not.toContain('connection-secret');
    expect(snapshot).not.toContain('private prompt');
    expect(snapshot).not.toContain('untrusted full response');
    const result = await pollResolvedModelProtocol(JSON.parse(snapshot), 'rotated-key', undefined, config.baseUrl);
    expect(result.urls).toEqual(['data:video/mp4;base64,AQID']);
    expect(fetchMock).toHaveBeenNthCalledWith(3, 'https://gateway.example/v1/videos/video-2/content?key=rotated-key',
      expect.objectContaining({ headers: { Accept: 'video/mp4' } }));
  });

  it.each([
    ['absolute path', { path: 'https://other.example/content' }],
    ['network path', { path: '//other.example/content' }],
    ['write method', { method: 'POST' }],
    ['fixed task', { path: '/videos/fixed/content' }],
    ['auth override', { headers: { Authorization: 'Bearer injected' } }],
    ['request body', { body: { task: '{{submit.id}}' } }],
    ['unknown variable', { path: '/videos/{{apiKey}}/{{submit.id}}/content' }],
  ])('rejects unsafe download configuration: %s', async (_label, patch) => {
    const config = options();
    Object.assign(config.protocol.poll!.response.result.download!, patch);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(executeModelProtocol(config)).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('requires download and response result mappings to be separate alternatives', () => {
    const protocol = fixture();
    protocol.poll!.response.result.urlPath = 'url';
    expect(() => parseModelExecutionProtocol(protocol)).toThrow('不能同时');
    protocol.mode = 'sync';
    protocol.response.result = protocol.poll!.response.result;
    expect(() => parseModelExecutionProtocol(protocol)).toThrow('仅支持异步');
  });

  it.each(['origin', 'headers', 'header shape', 'header value'] as const)('rechecks a restored download request: %s', async (field) => {
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ id: 'video-3' }));
    vi.stubGlobal('fetch', fetchMock);
    const submitted = await submitModelProtocol(options());
    const poll = submitted.poll!;
    if (field === 'origin') poll.resultDownload!.url = 'https://other.example/content';
    else if (field === 'headers') poll.resultDownload!.headers = { Authorization: 'Bearer injected' };
    else if (field === 'header shape') Object.assign(poll.resultDownload!, { headers: [] });
    else Object.assign(poll.resultDownload!, { headers: { Accept: 123 } });
    fetchMock.mockClear();
    await expect(pollResolvedModelProtocol(poll, 'secret', undefined, options().baseUrl)).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports download failure without retrying the paid submission', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ id: 'video-4' }))
      .mockResolvedValueOnce(json({ status: 'completed' }))
      .mockResolvedValueOnce(new Response('unavailable', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(executeModelProtocol(options())).rejects.toThrow('模型结果下载失败');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does not download a failed task or start a download after cancellation', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ id: 'video-5' }))
      .mockResolvedValueOnce(json({ status: 'failed' }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(executeModelProtocol(options())).rejects.toThrow('模型任务失败');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const controller = new AbortController();
    fetchMock.mockReset().mockResolvedValueOnce(json({ id: 'video-6' }))
      .mockImplementationOnce(async () => { controller.abort(); return json({ status: 'completed' }); });
    await expect(executeModelProtocol({ ...options(), signal: controller.signal })).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not deliver content when cancelled while reading the download', async () => {
    const controller = new AbortController();
    const response = video();
    const reader = response.body!.getReader();
    vi.spyOn(response.body!, 'getReader').mockReturnValue(reader);
    vi.spyOn(reader, 'read').mockImplementationOnce(async () => {
      controller.abort();
      return { done: false, value: new Uint8Array([1, 2, 3]) };
    });
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ id: 'video-7' }))
      .mockResolvedValueOnce(json({ status: 'completed' })).mockResolvedValueOnce(response);
    vi.stubGlobal('fetch', fetchMock);
    await expect(executeModelProtocol({ ...options(), signal: controller.signal })).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('bounds a stalled binary result read and cancels only that download request', async () => {
    vi.useFakeTimers();
    try {
      let downloadSignal!: AbortSignal;
      const fetchMock = vi.fn().mockResolvedValueOnce(json({ id: 'stalled-binary' }))
        .mockResolvedValueOnce(json({ status: 'completed' }))
        .mockImplementationOnce(async (_url, init) => {
          downloadSignal = init.signal;
          const response = video();
          const reader = response.body!.getReader();
          vi.spyOn(response.body!, 'getReader').mockReturnValue(reader);
          vi.spyOn(reader, 'read').mockReturnValue(new Promise<ReadableStreamReadResult<Uint8Array<ArrayBuffer>>>(() => {}));
          return response;
        });
      vi.stubGlobal('fetch', fetchMock);
      const pending = executeModelProtocol(options());
      const rejected = expect(pending).rejects.toMatchObject({ name: 'PollTimeoutError' });
      await vi.advanceTimersByTimeAsync(120_000);
      await rejected;
      expect(downloadSignal.aborted).toBe(true);
      expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally { vi.useRealTimers(); }
  });
});
