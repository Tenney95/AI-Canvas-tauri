/** 首次等待和恢复查询共享火山只读状态协议，不触发生成提交。 */
import { beforeEach, expect, it, vi } from 'vitest';
const http = vi.hoisted(() => vi.fn());
vi.mock('../../src/services/ai/httpTransport', () => ({ corsSafeFetch: http }));
import { pollVolcengineVideoTask } from '../../src/services/ai/providers/volcengineVideoQuery';
import { PollTaskFailedError, PollTimeoutError } from '../../src/services/pollTask';
const options = { apiKey: 'test', baseUrl: 'https://example.com/api/v3', taskId: 'task-1', maxDuration: 10000 };
beforeEach(() => { http.mockReset(); });

it('成功解析视频和用量，只查询原任务', async () => {
  http.mockResolvedValue(new Response(JSON.stringify({ status: 'succeeded', content: { video_url: 'https://example.com/video.mp4' }, usage: { completion_tokens: 7 } })));
  const onFailed = vi.fn();
  await expect(pollVolcengineVideoTask({ ...options, onFailed })).resolves.toEqual({ url: 'https://example.com/video.mp4', completionTokens: 7 });
  expect(http).toHaveBeenCalledOnce();
  expect(http.mock.calls[0][0]).toBe('https://example.com/api/v3/contents/generations/tasks/task-1');
  expect(http.mock.calls[0][1].method).toBeUndefined();
  expect(http.mock.calls[0][2]).toEqual({ sensitive: true });
  expect(onFailed).not.toHaveBeenCalled();
});

it.each(['failed', 'cancelled'])('远端 %s 回传终态给原有账本处理', async (status) => {
  http.mockResolvedValue(new Response(JSON.stringify({ status, error: { message: 'remote failure' } })));
  const onFailed = vi.fn();
  await expect(pollVolcengineVideoTask({ ...options, onFailed })).rejects.toThrow('任务失败: remote failure');
  expect(onFailed).toHaveBeenCalledWith(status);
});

it('远端 expired 是终态，按失败回传并停止查询', async () => {
  http.mockImplementation(async () => new Response(JSON.stringify({ id: 'task-1', status: 'expired' })));
  const onFailed = vi.fn();
  const error = await pollVolcengineVideoTask({ ...options, maxDuration: 1000, onFailed }).catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(PollTaskFailedError);
  expect(error).toMatchObject({ message: '任务失败: 方舟任务已过期，没有生成视频' });
  expect(onFailed).toHaveBeenCalledExactlyOnceWith('failed');
  expect(http).toHaveBeenCalledOnce();
});

it('恢复轮询的失败消息在离开查询模块前移除签名链接与 Ark Key', async () => {
  const url = 'https://private-bucket.tos-cn-beijing.ivolces.com/ref.mp4?X-Tos-Credential=fixtureAK&X-Tos-Signature=fixtureSignature';
  http.mockResolvedValue(new Response(JSON.stringify({ status: 'failed',
    error: { message: `Download failed ${url} ${encodeURIComponent(url)} ${options.apiKey} Request id: video-1` },
  })));
  const onFailed = vi.fn();
  const error = await pollVolcengineVideoTask({ ...options, onFailed }).catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(PollTaskFailedError);
  expect(error).toMatchObject({ message: '任务失败: Download failed [REDACTED] [REDACTED] [REDACTED] Request id: video-1' });
  expect(onFailed).toHaveBeenCalledWith('failed');
  expect(http).toHaveBeenCalledOnce();
});

it.each(['transport', 'json'] as const)('恢复轮询的 %s 异常也不向上带出签名链接', async (stage) => {
  const url = 'https://private-bucket.tos-cn-beijing.ivolces.com/ref.mp4?X-Tos-Signature=fixtureSignature';
  const failure = stage === 'transport' ? new TypeError(`Fetch failed ${url}`) : new SyntaxError(`Invalid JSON ${encodeURIComponent(url)}`);
  if (stage === 'transport') http.mockRejectedValue(failure);
  else http.mockResolvedValue({ ok: true, status: 200, json: async () => { throw failure; } });
  const onFailed = vi.fn();
  const error = await pollVolcengineVideoTask({ ...options, onFailed }).catch((reason: unknown) => reason);
  expect(error).toMatchObject({ name: failure.name, message: stage === 'transport' ? 'Fetch failed [REDACTED]' : 'Invalid JSON [REDACTED]' });
  expect(onFailed).not.toHaveBeenCalled();
  expect(http).toHaveBeenCalledOnce();
});

it.each([408, 504])('HTTP %s 属于查询超时，不冒充远端失败或重投', async (status) => {
  http.mockResolvedValue(new Response('', { status }));
  const onFailed = vi.fn();
  await expect(pollVolcengineVideoTask({ ...options, onFailed })).rejects.toBeInstanceOf(PollTimeoutError);
  expect(onFailed).not.toHaveBeenCalled();
  expect(http).toHaveBeenCalledOnce();
});

it('缺少视频地址的成功响应仍拒绝交付', async () => {
  http.mockResolvedValue(new Response(JSON.stringify({ status: 'succeeded' })));
  await expect(pollVolcengineVideoTask({ ...options, onFailed: vi.fn() })).rejects.toThrow('未返回视频地址');
});

it('已取消的查询不发出网络请求', async () => {
  await expect(pollVolcengineVideoTask({ ...options, onFailed: vi.fn(), signal: AbortSignal.abort() })).rejects.toThrow();
  expect(http).not.toHaveBeenCalled();
});

it('查询中的取消异常仍保留 AbortError 身份', async () => {
  const aborted = new DOMException('Request aborted', 'AbortError');
  http.mockRejectedValue(aborted);
  await expect(pollVolcengineVideoTask({ ...options, onFailed: vi.fn() })).rejects.toBe(aborted);
  expect(http).toHaveBeenCalledOnce();
});

it('鉴权失败立即结束查询，没有远端失败回调或自动重试', async () => {
  http.mockResolvedValue(new Response('', { status: 401 }));
  const onFailed = vi.fn();
  await expect(pollVolcengineVideoTask({ ...options, onFailed })).rejects.toThrow('HTTP 401');
  expect(http).toHaveBeenCalledOnce();
  expect(onFailed).not.toHaveBeenCalled();
});

it('缺少用量时保留 undefined，不伪造精确账单', async () => {
  http.mockResolvedValue(new Response(JSON.stringify({ status: 'succeeded', content: { video_url: 'https://example.com/video.mp4' } })));
  await expect(pollVolcengineVideoTask({ ...options, onFailed: vi.fn() })).resolves.toEqual({ url: 'https://example.com/video.mp4', completionTokens: undefined });
});
