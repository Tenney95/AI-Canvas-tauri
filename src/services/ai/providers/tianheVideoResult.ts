import type { ResolvedModelProtocolPoll } from '../../../types/aiTypes';
import { redactModelProtocolErrorText } from '../modelProtocolHttp';
import { readModelProtocolUrls } from '../modelProtocolResponse';

const DIRECT_VIDEO_FIELDS = ['url', 'video_url', 'download_url'];
const VIDEO_RESULT_PATHS = [
  ...DIRECT_VIDEO_FIELDS.flatMap((field) => [field, `${field}.url`]),
  ...['data', 'video', 'result', 'output'].flatMap((field) => [
    ...DIRECT_VIDEO_FIELDS.map((key) => `${field}.${key}`), field,
  ]),
  'task.content.url', 'content.url', 'metadata.url', 'urls',
];

/** 只给天河已有的视频查询和同任务下载合同增加兼容，旧回执本身不需要迁移。 */
export function tianheVideoTaskIdFromPoll(poll: ResolvedModelProtocolPoll): string | undefined {
  const download = poll.resultDownload;
  if (!download || poll.method !== 'GET'
    || poll.statusPath !== 'status' || poll.errorPath !== 'error.message' || poll.progressPath !== 'progress'
    || poll.successValues.length !== 1 || poll.successValues[0] !== 'completed'
    || poll.failureValues.length !== 2 || poll.failureValues[0] !== 'failed' || poll.failureValues[1] !== 'cancelled'
    || (poll.auth?.type ?? 'bearer') !== 'bearer' || (poll.auth?.prefix ?? 'Bearer ') !== 'Bearer '
    || poll.body !== undefined || Object.keys(poll.headers ?? {}).length
    || poll.resultMimeType !== 'video/mp4' || download.url !== `${poll.url}/content`
    || Object.keys(download.headers ?? {}).length
    || poll.resultUrlPath || poll.resultUrlFallbackPaths?.length || poll.resultFetchUrl
    || poll.resultBase64Path || poll.resultTextPath) return;
  return /^https:\/\/hcc-chat\.shuzhisuanwang\.com\/v1\/videos\/([a-zA-Z0-9_-]{1,160})$/.exec(poll.url)?.[1];
}

export function readTianheVideoResultUrl(payload: unknown, queryUrl: string, apiKey: string): string | undefined {
  const query = new URL(queryUrl);
  // 先读中转节点使用的字段，再兼容旧回包中的链接位置。
  for (const path of VIDEO_RESULT_PATHS) {
    for (const candidate of readModelProtocolUrls(payload, path)) {
      const value = candidate.trim();
      const sitePath = value.startsWith('/') && !value.startsWith('//');
      if ((!sitePath && !/^https:\/\//i.test(value)) || value.length > 16_384 || value.includes('\\')) continue;
      if (redactModelProtocolErrorText(value, apiKey) !== value) continue;
      try {
        const url = new URL(value, query.origin);
        if (url.protocol !== 'https:' || url.username || url.password || (sitePath && url.origin !== query.origin)) continue;
        // 预签链接上的参数要保留，裸取件接口仍按原回执下载。
        if (url.origin === query.origin && url.pathname.startsWith('/v1/videos/')
          && (url.pathname !== `${query.pathname}/content` || !url.search)) continue;
        return sitePath ? url.href : value;
      } catch {
        // 无法解析的地址不影响按原回执下载。
      }
    }
  }
}
