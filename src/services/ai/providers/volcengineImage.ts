/**
 * ai/providers/volcengineImage — 火山方舟 Seedream 图片生成
 *
 * 与标准 OpenAI 兼容流程的差异：
 *  - 使用 normalizeSeedreamSize 归一化画质到模型支持的尺寸
 *  - 请求体含 sequential_image_generation / watermark 等专属字段
 *  - 参考图通过 image 字段传递（非 image_urls）
 */
import { parseResponseError, buildAuthHeaders, getHttpResponseError, HttpResponseError } from '../httpUtils';
import { extractModelName, normalizeSeedreamSize, parseGeneralImageResponse, parseGeneralImageResponses } from '../helpers';
import { mapImageDimensions } from '../../aiDimensions';
import { getImageCapability } from '../mediaModelCapabilities';
import { runLegacyImageJobs } from '../legacyMediaSubmission';
import { createMediaDownloadAccess } from '../mediaDownloadAccess';
import { runBatchTasks } from '../batchUtils';
import type { BatchImageResult } from '../../../types/aiTypes';
import { corsSafeFetch } from '../httpTransport';
import { mapImageParameters } from '../imageParameterMappings';
import { quoteVolcengineImage } from '../../billing/volcenginePricing';
import { createBillingRun, updateBillingRun } from '../../billing/volcengineBillingService';
import { isNativeVideoSubmissionGuard } from '../nativeMedia/nativeVideoSubmission';
import { isCharacterImageTaskContext } from '../../characterImageTaskContext';
import { throwIfDefinitiveModelResponseFailure } from '../modelProtocolHttp';
import { redactVolcengineError } from './volcengineError';
import type { ApiProviderConfig } from '../../../types';
import { isLocalMediaUrl, isRemoteMediaUrl } from '../../../utils/mediaUrl';
import { createMediaDataUrlBudget, MediaDataUrlTotalTooLargeError, readFileToDataUrl } from '../../fileService';
import { normalizePublicWebUrl } from '../../chat/webAccessGrantService';
import { IMAGE_GENERATION_DATA_URL_BUDGET, resolveImageUrlArray } from '../imageUtils';
import { assertVolcengineTosEndpoint } from './volcengineTosUpload';

const SEEDREAM_INLINE_BYTES = 30_000_000;

// 与原生 TOS 的文件头检查对齐，另支持 Seedream 的 BMP。仅解码前 12 字节，不信任扩展名。
function seedreamFormat(prefix: string): string | undefined {
  if (prefix.startsWith('\x89PNG\r\n\x1a\n')) return 'png';
  if (prefix.startsWith('\xff\xd8\xff')) return 'jpeg';
  if (prefix.startsWith('GIF87a') || prefix.startsWith('GIF89a')) return 'gif';
  if (prefix.startsWith('II*\0') || prefix.startsWith('MM\0*')) return 'tiff';
  if (prefix.startsWith('RIFF') && prefix.slice(8) === 'WEBP') return 'webp';
  if (prefix.startsWith('BM')) return 'bmp';
  if (prefix.slice(4, 8) === 'ftyp') {
    const brand = prefix.slice(8);
    if (['heic', 'heix', 'hevc', 'hevx'].includes(brand)) return 'heic';
    if (['mif1', 'msf1', 'heim', 'heis'].includes(brand)) return 'heif';
  }
}

function seedreamDataUrl(data: string, label: string): string {
  const header = /^data:(?:image\/[\w.+-]+|application\/octet-stream);base64,/i.exec(data);
  if (!header) throw new Error(`${label} 需要 Base64 图片`);
  const encoded = data.slice(header[0].length).replace(/[\t-\r ]/g, '');
  let prefix: string;
  try {
    prefix = atob(encoded.slice(0, 16));
  } catch (cause) {
    throw new Error(`${label} 的 Base64 编码无效`, { cause });
  }
  const format = seedreamFormat(prefix);
  if (!format) throw new Error(`${label} 格式无效或不受 Seedream 支持，请转换为 PNG 或 JPEG`);
  return `data:image/${format};base64,${encoded}`;
}

/** Seedream 的 image 接收 URL 或 Base64。按原图字节顺序分配预算，只有越界项走私有 TOS。 */
export async function resolveVolcengineImageReferences(
  urls: string[], connection: ApiProviderConfig, signal?: AbortSignal,
): Promise<string[]> {
  if (!urls.length) return urls;
  if (!connection?.apiKey?.trim()) throw new Error('未配置 火山方舟 的 API Key\n请在「设置 → API Key」中配置');
  assertVolcengineTosEndpoint(connection.baseUrl);
  const { useAppStore } = await import('../../../store/useAppStore');
  const assertCurrent = () => {
    signal?.throwIfAborted();
    if (useAppStore.getState().config.providers.volcengine !== connection) {
      throw new Error('火山方舟连接在准备参考图期间已变化，请重新生成');
    }
  };
  let remaining = IMAGE_GENERATION_DATA_URL_BUDGET.maxTotalBytes;
  const images: string[] = [];
  for (const [index, url] of urls.entries()) {
    assertCurrent();
    const label = `参考图 ${index + 1}`;
    if (isRemoteMediaUrl(url)) {
      const publicUrl = normalizePublicWebUrl(url);
      if (!publicUrl) throw new Error(`${label} 需要可访问的公网图片链接`);
      images.push(publicUrl);
      continue;
    }
    if (/^asset:\/\/(?!localhost$)[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/i.test(url)) {
      images.push(url);
      continue;
    }
    if (!isLocalMediaUrl(url)) throw new Error(`${label} 需要本地图片或公网图片链接`);
    const budget = createMediaDataUrlBudget(label, Math.min(SEEDREAM_INLINE_BYTES, remaining));
    let data: string | null;
    try {
      data = await readFileToDataUrl(url, { kind: 'image', label, signal, dataUrlBudget: budget });
    } catch (error) {
      assertCurrent();
      if (!(error instanceof MediaDataUrlTotalTooLargeError)) throw error;
      if (!connection.tosUpload?.bucket || !connection.tosUpload.credentialRef) {
        const reason = error.actualBytes > SEEDREAM_INLINE_BYTES ? '超过单张 30 MB 限制' : '超出本次 48 MiB 直传总量';
        throw new Error(`${label} ${reason}，请压缩图片、减少参考图或在火山方舟连接中配置北京私有 TOS Bucket 和 AK/SK`, { cause: error });
      }
      const [signed] = await resolveImageUrlArray([url], 'volcengine', signal);
      images.push(signed);
      continue;
    }
    if (!data || !budget.usedBytes) throw new Error(`${label} 读取失败或内容为空，请重新导入图片`);
    images.push(seedreamDataUrl(data, label));
    remaining -= budget.usedBytes;
  }
  assertCurrent();
  return images;
}

// 方舟教程中的 4.0／4.5／5.0 Lite 档位各自对齐总像素，不能按固定短边换算。
// https://docs.volcengine.com/docs/ark/image-generation-tutorial?lang=zh
const LEGACY_SEEDREAM_PIXEL_SIZES: Record<string, Record<string, readonly [number, number]>> = {
  '1K': { '1:1': [1024, 1024], '4:3': [1152, 864], '16:9': [1280, 720], '3:2': [1248, 832], '21:9': [1512, 648] },
  '2K': { '1:1': [2048, 2048], '4:3': [2304, 1728], '16:9': [2848, 1600], '3:2': [2496, 1664], '21:9': [3136, 1344] },
  '3K': { '1:1': [3072, 3072], '4:3': [3456, 2592], '16:9': [4096, 2304], '3:2': [3744, 2496], '21:9': [4704, 2016] },
  '4K': { '1:1': [4096, 4096], '4:3': [4704, 3520], '16:9': [5504, 3040], '3:2': [4992, 3328], '21:9': [6240, 2656] },
};

function legacySeedreamPixelSize(tier: string, ratio: string): readonly [number, number] | undefined {
  const row = LEGACY_SEEDREAM_PIXEL_SIZES[tier];
  const parts = /^(\d+):(\d+)$/.exec(ratio);
  if (!row || !parts) return undefined;
  const direct = row[ratio];
  if (direct) return direct;
  const [, width, height] = parts;
  const portrait = row[`${height}:${width}`];
  return portrait && [portrait[1], portrait[0]];
}

export interface VolcengineImageParams {
  apiKey: string;
  baseUrl: string;
  /** 原始 model value（含 provider/ 前缀） */
  model: string;
  /** provider id，用于 extractModelName */
  provider: string;
  prompt: string;
  imageSize: string;
  aspectRatio: string;
  imageUrls?: string[];
  nodeId?: string;
  beforeSubmit?: () => void | Promise<void>;
  collectCandidates?: boolean;
}

export async function generateVolcengineImage(
  params: VolcengineImageParams,
  signal?: AbortSignal,
): Promise<{ url: string; width: number; height: number; additionalResults?: Array<{ url: string; width: number; height: number }> }> {
  const { apiKey, baseUrl, model, provider, prompt, imageSize, aspectRatio, imageUrls = [] } = params;

  const modelName = extractModelName(model, provider);
  const seedreamSize = normalizeSeedreamSize(modelName, imageSize);
  const apiUrl = baseUrl.replace(/\/+$/, '') + '/images/generations';

  const capability = getImageCapability(modelName);
  const singleImageOnly = capability?.supportsBatch === false;
  const legacySeedream = ['doubao-seedream-4.0', 'doubao-seedream-4.5', 'doubao-seedream-5-0-lite'].includes(capability?.modelId ?? '');
  const adaptiveRatio = ['自适应', 'auto', 'adaptive'].includes(aspectRatio);
  const ratioForLayout = adaptiveRatio ? '1:1' : aspectRatio;
  const preset = capability?.dimensionPresets?.[seedreamSize]?.[ratioForLayout]
    ?? (legacySeedream ? legacySeedreamPixelSize(seedreamSize, ratioForLayout) : undefined);
  const dimensions = preset
    ? { width: preset[0], height: preset[1] }
    : mapImageDimensions(seedreamSize, ratioForLayout);
  // 固定画幅用像素值。自适应保留档位，让方舟根据提示词决定输出宽高。
  const requestSize = !adaptiveRatio && (preset || singleImageOnly)
    ? `${dimensions.width}x${dimensions.height}`
    : seedreamSize;

  const requestBody = mapImageParameters('volcengine', modelName, {
    model: modelName,
    prompt,
    imageSize: requestSize,
    referenceImageUrls: imageUrls,
  });
  if (singleImageOnly) {
    // Pro / Flash 不支持组图或流式字段，即使 disabled / false 也不发送。
    delete requestBody.stream;
  } else {
    requestBody.sequential_image_generation = 'disabled';
  }
  if (imageUrls.length > 0) {
    requestBody.image = imageUrls;
  }

  const quote = quoteVolcengineImage({ modelId: modelName, inputImageCount: imageUrls.length, outputCount: 1,
    width: adaptiveRatio ? undefined : dimensions.width, height: adaptiveRatio ? undefined : dimensions.height });
  let run = await createBillingRun({
    nodeId: params.nodeId, modelType: 'image', modelId: modelName, prompt,
    details: { imageSize: requestSize, aspectRatio, width: dimensions.width, height: dimensions.height, inputImageCount: imageUrls.length, outputCountRequested: 1 },
    quote,
  });

  let requestSent = false;
  try {
    await params.beforeSubmit?.(); signal?.throwIfAborted(); requestSent = true;
    const response = await corsSafeFetch(apiUrl, {
      method: 'POST', headers: buildAuthHeaders(apiKey), body: JSON.stringify(requestBody), signal,
    }, { sensitive: true });
    if (!response.ok) await parseResponseError(response, `图片生成失败 (${response.status})`);
    const json = await response.json();
    const imageUrl = parseGeneralImageResponse(json);
    if (!imageUrl) {
      throwIfDefinitiveModelResponseFailure(json, response.status, undefined, apiKey);
      throw new Error('图片生成返回结果为空');
    }
    const candidates = params.collectCandidates ? parseGeneralImageResponses(json) : [imageUrl];
    const completedQuote = params.collectCandidates ? quoteVolcengineImage({ modelId: modelName, inputImageCount: imageUrls.length,
      outputCount: candidates.length, width: adaptiveRatio ? undefined : dimensions.width, height: adaptiveRatio ? undefined : dimensions.height }) : quote;
    run = await updateBillingRun(run, {
      status: 'succeeded', finishedAt: Date.now(), calculatedMicros: completedQuote.amountMicros,
      amountConfidence: completedQuote.amountMicros === null ? 'unknown' : 'calculated',
      ...(params.collectCandidates ? { inputJson: JSON.stringify({ imageSize: requestSize, aspectRatio, width: dimensions.width, height: dimensions.height,
        inputImageCount: imageUrls.length, outputCountRequested: 1, outputCountSucceeded: candidates.length }) } : {}),
    });
    return { url: imageUrl, width: dimensions.width, height: dimensions.height,
      ...(params.collectCandidates ? { additionalResults: candidates.slice(1).map((url) => ({ url, ...dimensions })) } : {}) };
  } catch (error) {
    // 部分错误正文会回显请求的 image 字段，保留 HTTP 判定，避免把图片写回节点。
    const http = getHttpResponseError(error);
    const safeError = http && /data(?::|%3a)image(?:\/|%2f)/i.test(http.message)
      ? new HttpResponseError(http.status, `图片生成失败 (HTTP ${http.status})，请检查参考图的格式和大小`, http.definitiveFailure)
      : redactVolcengineError(error, apiKey);
    const explicitlyRejected = !requestSent || getHttpResponseError(safeError)?.definitiveFailure === true;
    await updateBillingRun(run, {
      status: explicitlyRejected ? 'failed' : 'unknown', finishedAt: Date.now(),
      calculatedMicros: explicitlyRejected ? 0 : null,
      amountConfidence: explicitlyRejected ? 'calculated' : 'unknown',
      errorMessage: safeError instanceof Error ? safeError.message.slice(0, 500) : '图片请求失败',
    });
    throw safeError;
  }
}

export async function generateVolcengineImagesBatch(
  params: VolcengineImageParams,
  count: number,
  signal?: AbortSignal,
): Promise<BatchImageResult> {
  const requestedCount = Math.max(1, Math.floor(count));
  const { useAppStore } = await import('../../../store/useAppStore');
  if (useAppStore.getState().projectExecutionContext?.modelGeneration === 1 || isNativeVideoSubmissionGuard(params.beforeSubmit) || isCharacterImageTaskContext(params.beforeSubmit)) {
    const { runNativeBuiltinImageTask } = await import('../nativeMedia/nativeBuiltinImageTask');
    return runNativeBuiltinImageTask({ nodeId: params.nodeId, mode: 'volcengine', modelId: extractModelName(params.model, params.provider),
      connectionId: params.provider, baseUrl: params.baseUrl, expectedCount: requestedCount,
      secrets: [params.apiKey],
      requestMaterial: [params.model, params.prompt, params.imageSize, params.aspectRatio, params.imageUrls], beforeSubmit: params.beforeSubmit, signal,
      mediaDownloadAccess: createMediaDownloadAccess(params.provider, params.baseUrl, { type: 'bearer' }),
      execute: async (beforePost) => {
        const result = await generateVolcengineImage({ ...params, beforeSubmit: beforePost, collectCandidates: true }, signal);
        return { urls: [result.url, ...(result.additionalResults ?? []).map((file) => file.url)] };
      } });
  }
  const projectId = useAppStore.getState().currentProjectId;
  if (projectId && params.nodeId) {
    return runLegacyImageJobs(projectId, params.nodeId, requestedCount,
      createMediaDownloadAccess(params.provider, params.baseUrl, { type: 'bearer' }),
      (beforePost) => generateVolcengineImage({ ...params, beforeSubmit: beforePost }, signal), signal, params.beforeSubmit);
  }
  // 单图保留原始 HTTP / 取消错误，不经过会丢失失败原因的批处理汇总。
  if (requestedCount === 1) {
    return { requestedCount, results: [await generateVolcengineImage(params, signal)], failedCount: 0 };
  }
  const errors: unknown[] = [];
  const settled = await runBatchTasks(
    requestedCount,
    3,
    async () => {
      try {
        return await generateVolcengineImage(params, signal);
      } catch (error) {
        errors.push(error);
        throw error;
      }
    },
  );
  if (settled.results.length === 0) {
    // 任一请求结果未知时保留该错误，不能用另一项的明确拒绝推断整批未生成。
    throw errors.find((error) => !getHttpResponseError(error)?.definitiveFailure)
      ?? errors[0] ?? new Error('火山方舟图片生成失败');
  }
  return { requestedCount, ...settled };
}
