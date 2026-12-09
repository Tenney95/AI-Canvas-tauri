import type { ChatApiProtocol } from '../../types';
import type { MediaReference } from '../../types/aiTypes';
import { useAppStore } from '../../store/useAppStore';
import { isLocalMediaUrl, isRemoteMediaUrl, localMediaUrlToPath } from '../../utils/mediaUrl';
import {
  assertMediaDataUrlWithinLimitAsync, createMediaDataUrlBudget, getAssetUrlFromPath, isMediaDataUrl,
  isTauriEnv, MediaDataUrlTooLargeError, MediaDataUrlTotalTooLargeError,
} from '../fileService';
import { openMediaFileReader, type MediaFileReader } from '../fs/mediaRead';
import { resolveMediaReferenceUrl } from '../uploadService';
import { readBinaryModelProtocolResult } from './modelProtocolHttp';
import { readAudioVideoFile } from './modelProtocolMediaFiles';
import { resolveProviderCatalogId } from './providerPolicies';
import { assertVolcengineTosEndpoint } from './providers/volcengineTosUpload';

export const GEMINI_INLINE_VIDEO_REQUEST_LIMIT = 20_000_000;
const GEMINI_VIDEO_BYTES = 14_000_000;
const ARK_VIDEO_BYTES = 50_000_000;

const GEMINI_VIDEO_MODELS = new Set([
  'gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-3-flash-preview', 'gemini-3.1-pro-preview',
  'gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.8-flash',
]);
const ARK_VIDEO_MODELS = new Set(['doubao-seed-2-0-lite-260428', 'doubao-seed-2-0-mini-260428']);
const GEMINI_VIDEO_MIME_TYPES = new Set([
  'video/mp4', 'video/mpeg', 'video/mov', 'video/avi', 'video/x-flv', 'video/mpg', 'video/webm', 'video/wmv', 'video/3gpp',
]);
const GEMINI_VIDEO_MIME_ALIASES: ReadonlyMap<string, string> = new Map([
  ['video/quicktime', 'video/mov'], ['video/x-msvideo', 'video/avi'], ['video/x-ms-wmv', 'video/wmv'],
]);

export class TextVideoInputError extends Error {
  readonly name = 'TextVideoInputError';

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

type NativeTextVideoInput = 'gemini' | 'ark';

export function resolveNativeTextVideoInput({ protocol, providerCatalogId, modelId, baseUrl }: {
  protocol: ChatApiProtocol; providerCatalogId: string; modelId: string; baseUrl: string;
}): NativeTextVideoInput | undefined {
  const model = modelId.trim().replace(/^models\//i, '').toLowerCase();
  try {
    if (protocol === 'gemini-native' && GEMINI_VIDEO_MODELS.has(model)) {
      const endpoint = new URL(baseUrl);
      if (['http:', 'https:'].includes(endpoint.protocol) && !endpoint.username && !endpoint.password
        && !endpoint.search && !endpoint.hash && !/(^|\/)openai(\/|$)/i.test(endpoint.pathname)) return 'gemini';
    }
    if (providerCatalogId === 'volcengine' && protocol === 'openai-compatible' && ARK_VIDEO_MODELS.has(model)) {
      assertVolcengineTosEndpoint(baseUrl);
      return 'ark';
    }
  } catch {
    // An incompatible connection can still use the visual frame path.
  }
  return undefined;
}

function assertVideoSourceSize(bytes: number, maxBytes: number): void {
  if (bytes <= 0) throw new TextVideoInputError('参考视频内容为空，请更换视频');
  if (bytes > maxBytes) throw new TextVideoInputError(`参考视频超过 ${maxBytes / 1_000_000} MB，请压缩视频后重试`);
}

async function readLocalGeminiVideo(reader: MediaFileReader, signal: AbortSignal): Promise<string> {
  const { mimeType, totalBytes } = reader.metadata;
  assertVideoSourceSize(totalBytes, GEMINI_VIDEO_BYTES);
  let offset = 0;
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      const bytes = await reader.read(offset, signal);
      controller.enqueue(bytes);
      offset += bytes.byteLength;
      if (offset === totalBytes) controller.close();
    },
  });
  const response = new Response(stream, { headers: { 'content-type': mimeType, 'content-length': String(totalBytes) } });
  return await readBinaryModelProtocolResult(response, undefined, signal, { maxBytes: GEMINI_VIDEO_BYTES, usedBytes: 0 });
}

function normalizeGeminiVideoDataUrl(data: string | null): string {
  if (!data) throw new TextVideoInputError('无法读取参考视频，请重新导入视频');
  const header = /^data:(video\/[a-z0-9.+-]+);base64,/i.exec(data);
  if (!header || header[0].length === data.length) throw new TextVideoInputError('无法读取参考视频，请重新导入视频');
  const observedMime = header[1].toLowerCase();
  const mime = GEMINI_VIDEO_MIME_ALIASES.get(observedMime) ?? observedMime;
  if (!GEMINI_VIDEO_MIME_TYPES.has(mime)) throw new TextVideoInputError('Gemini 不支持此视频格式，请改用 MP4 或 WebM 视频');
  return mime === observedMime ? data : `data:${mime};base64,${data.slice(header[0].length)}`;
}

export async function prepareNativeTextVideoInput(
  kind: NativeTextVideoInput,
  reference: MediaReference,
  { providerConfigId, baseUrl, signal }: { providerConfigId: string; baseUrl: string; signal: AbortSignal },
): Promise<string> {
  signal.throwIfAborted();
  const url = reference.url.trim();
  const path = isTauriEnv() ? reference.filePath?.trim() || localMediaUrlToPath(url) : undefined;
  if (reference.kind !== 'video' || (!path && !isLocalMediaUrl(url) && !isRemoteMediaUrl(url))) {
    throw new TextVideoInputError('无法读取参考视频，请重新导入视频');
  }
  try {
    if (isRemoteMediaUrl(url) && !path) {
      const source = new URL(url);
      if (source.username || source.password) throw new TextVideoInputError('参考视频地址不能包含登录凭据');
    }
    if (kind === 'gemini') {
      if (!path) {
        const budget = createMediaDataUrlBudget('Gemini 参考视频', GEMINI_VIDEO_BYTES);
        return normalizeGeminiVideoDataUrl(await readAudioVideoFile(url, 'video', budget, signal));
      }
      const reader = await openMediaFileReader(path, signal);
      try { return normalizeGeminiVideoDataUrl(await readLocalGeminiVideo(reader, signal)); }
      finally { await reader.close(); }
    }

    let uploadSource = url;
    if (path) {
      const reader = await openMediaFileReader(path, signal);
      try { assertVideoSourceSize(reader.metadata.totalBytes, ARK_VIDEO_BYTES); }
      finally { await reader.close(); }
      uploadSource = await getAssetUrlFromPath(path);
    } else if (isMediaDataUrl(url)) {
      assertVideoSourceSize(await assertMediaDataUrlWithinLimitAsync(url, 'video', undefined, signal), ARK_VIDEO_BYTES);
    }
    signal.throwIfAborted();
    const connection = useAppStore.getState().config.providers[providerConfigId];
    assertVolcengineTosEndpoint(baseUrl);
    assertVolcengineTosEndpoint(connection?.baseUrl);
    if (!connection || resolveProviderCatalogId(providerConfigId, connection) !== 'volcengine') {
      throw new TextVideoInputError('火山方舟视频连接已变更，请重新选择模型');
    }
    return await resolveMediaReferenceUrl(uploadSource, { provider: providerConfigId, kind: 'video', signal });
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof TextVideoInputError) throw error;
    if (error instanceof Error && error.name === 'AbortError') throw error;
    if (kind === 'gemini' && (error instanceof MediaDataUrlTooLargeError || error instanceof MediaDataUrlTotalTooLargeError
      || error instanceof Error && /超过(?:下载预算| 64 MiB)/.test(error.message))) {
      throw new TextVideoInputError('Gemini 内联参考视频超过 14 MB，请压缩视频后重试');
    }
    // Only user-actionable summaries cross the media request boundary. Provider errors can contain source URLs.
    throw new TextVideoInputError(kind === 'ark'
      ? '火山方舟参考视频处理失败，请检查视频文件及北京私有 TOS 配置'
      : '无法读取参考视频，请检查视频文件或重新导入');
  }
}
