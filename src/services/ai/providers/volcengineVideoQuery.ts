/** 火山视频首次等待与任务恢复共用的只读查询协议，不提交或重投生成任务。 */
import { pollTask, PollTimeoutError } from '../../pollTask';
import { corsSafeFetch } from '../httpTransport';
import { redactVolcengineError, redactVolcengineErrorText } from './volcengineError';

export function pollVolcengineVideoTask(options: {
  apiKey: string;
  baseUrl: string;
  taskId: string;
  signal?: AbortSignal;
  maxDuration: number;
  onFailed: (status: 'failed' | 'cancelled') => void;
}): Promise<{ url: string; completionTokens?: number }> {
  const { apiKey, baseUrl, taskId, signal, maxDuration, onFailed } = options;
  return pollTask<Record<string, unknown>, { url: string; completionTokens?: number }>({
    fetchState: async (querySignal) => {
      try {
        const response = await corsSafeFetch(`${baseUrl}/contents/generations/tasks/${taskId}`, {
          headers: { Authorization: `Bearer ${apiKey}` }, signal: querySignal,
        }, { sensitive: true });
        if ([408, 504].includes(response.status)) throw new PollTimeoutError();
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return await response.json() as Record<string, unknown>;
      } catch (error) { throw redactVolcengineError(error, apiKey); }
    },
    isComplete: (raw) => {
      if (raw.status !== 'succeeded') return null;
      const content = raw.content as Record<string, unknown> | undefined;
      const url = content?.video_url as string | undefined;
      const usage = raw.usage as Record<string, unknown> | undefined;
      if (!url) throw new Error('任务完成但未返回视频地址');
      return { url, completionTokens: typeof usage?.completion_tokens === 'number' ? usage.completion_tokens : undefined };
    },
    isFailed: (raw) => {
      // expired 是方舟的终态：任务超过 execution_expires_after 后已被终止，再查也不会出片。
      const expired = raw.status === 'expired';
      if (raw.status !== 'failed' && raw.status !== 'cancelled' && !expired) return null;
      onFailed(raw.status === 'cancelled' ? 'cancelled' : 'failed');
      const error = raw.error as { message?: string } | undefined;
      const reason = error?.message || (expired ? '方舟任务已过期，没有生成视频' : raw.status);
      return redactVolcengineErrorText(`任务失败: ${reason}`, apiKey);
    },
    interval: 3000, maxDuration, onFetchError: 'throw', signal,
  });
}
