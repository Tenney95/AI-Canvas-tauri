/** 视频续存只重试尚未交付字节的取件，目录探测和文件发布各自独立。 */
import type { FileTransferOptions } from '../fileService';
import type { MediaDownloadRequest } from './mediaDownloadAccess';

type RecoveryGuard = Pick<FileTransferOptions, 'signal' | 'assertCurrent'>;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : typeof error === 'string' ? error : '';
}

async function beforeRetry({ signal, assertCurrent }: RecoveryGuard): Promise<void> {
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal?.reason); };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, 250);
    signal?.addEventListener('abort', abort, { once: true });
  });
  signal?.throwIfAborted();
  await assertCurrent?.();
  signal?.throwIfAborted();
}

/** 仅包住目录定位。即使它发生在下载或发布之后，也不重复先前的传输。 */
export async function readVideoResultDirectory(
  read: () => Promise<string | null> | string, options: Pick<FileTransferOptions, 'signal' | 'assertCurrent' | 'retryVideoDownload'> = {},
): Promise<string | null> {
  try { return await read(); }
  catch (error) {
    if (error instanceof Error && error.name === 'AbortError'
      || !/^(?:存储探测繁忙|(?:自定义)?存储目录响应超时|文件任务队列已满)/.test(messageOf(error))) throw error;
    await beforeRetry(typeof options.retryVideoDownload === 'object' ? options.retryVideoDownload : options);
    return read();
  }
}

/** 只认 transfer.rs 在发布前返回的错误。通用 IPC 超时无法证明目标未写入。 */
export async function nextVideoDownloadRequest(
  error: unknown, url: string, original: MediaDownloadRequest, options: FileTransferOptions = {},
): Promise<MediaDownloadRequest> {
  const message = messageOf(error);
  const status = Number(/^(?:下载请求失败:\s*)?HTTP\s+(\d{3})\b/i.exec(message)?.[1]);
  const network = /^(?:读取传输数据失败:\s*)?媒体下载(?:等待超时|连接失败)/.test(message);
  const invalid = /^(?:视频下载返回空文件|下载结果不是有效视频|下载返回不完整的分段内容)/.test(message);
  const access = options.mediaDownloadAccess;
  let alternate: string | undefined;
  const httpError = status >= 400 && status <= 599 && ![401, 403, 407].includes(status);
  if (access && (network || httpError || invalid)) {
    const { getVideoDownloadAlternate, isRelayonVideoContentUrl } = await import('./modelProtocolPoll');
    // 万象 /content 可能以 HTTP 200 返回非视频正文，其它接口不猜测正文错误的性质。
    if (!invalid || isRelayonVideoContentUrl(url, access.origin)) alternate = getVideoDownloadAlternate(access, url);
  }
  if (!alternate) {
    if (!network && ![408, 429, 500, 502, 503, 504].includes(status) && !message.startsWith('文件任务队列已满')) throw error;
    await beforeRetry(options);
  }
  options.signal?.throwIfAborted();
  if (access && original.downloadAccess) {
    const { resolveMediaDownloadRequest } = await import('./mediaDownloadAccess');
    const current = await resolveMediaDownloadRequest(url, access);
    if (current.url !== original.url || JSON.stringify(current.downloadAccess) !== JSON.stringify(original.downloadAccess)) {
      throw new Error('原媒体连接或接口地址已变化，请检查原连接配置');
    }
  }
  // 优先取同任务的备用链接，绝不向外站转交原连接的凭据。
  return alternate ? { url: alternate } : original;
}
