/**
 * Provider model catalog — built-in provider metadata and model-list adapters.
 * Local manifests use shared provider data where available; callers can supply
 * presentation fallbacks for legacy catalogs without coupling this service to UI.
 */
import {
  APIMART_BASE_URL,
  BOCHA_SEARCH_BASE_URL,
  CCCAPI_BASE_URL,
  EXA_SEARCH_BASE_URL,
  GRSAI_BASE_URL,
  LIBAPI_BASE_URL,
  RUNNINGHUB_MODEL_BASE_URL,
  TAVILY_BASE_URL,
  TOAPIS_BASE_URL,
  VOLCENGINE_BASE_URL,
  ZHIPU_SEARCH_BASE_URL,
} from '../../constants/api';
import type {
  ApiProviderConfig,
  AppConfig,
  ChatApiProtocol,
  GeneralModelCategory,
  ProviderCatalogAdapter,
  ProviderModelSelection,
  WebSearchProviderId,
} from '../../types';
import type { ImageModelCapability, ImageOutputFormat, ImageParameterRange, ModelExecutionProfile, NormalizedModelExecutionProtocol, VideoModelCapability } from '../../types/aiTypes';
import { corsSafeFetch } from './httpTransport';
import { baseUrlCandidates, normalizeMagpieBaseUrl } from './providerBaseUrl';
import { assertMagpieMediaSelection, getProviderPolicy, readPositiveTokenCount, resolveProviderCatalogId, type ProviderPolicy } from './providerPolicies';
import { APIMART_OMNI_MODELS, APIMART_UPDATED_VIDEO_MODELS, isLegacyApimartOmni } from './apimartVideoModels';
import { getChatApiHeaders, normalizeGeminiModelId, resolveChatApiProtocol } from './chatApiProtocol';
import { XAI_BASE_URL, XAI_MODEL_MANIFEST } from './providers/xaiModelManifest';
import { IMAGINEART_BASE_URL, IMAGINEART_MODEL_MANIFEST } from './providers/imagineartModelManifest';
import { MARTLLM_BASE_URL, MARTLLM_MODEL_MANIFEST } from './providers/martllmModelManifest';
import { REPLICATE_BASE_URL, REPLICATE_MODEL_MANIFEST } from './providers/replicateModelManifest';
import { GRSAI_ADDED_MODELS, GRSAI_RETIRED_CANDIDATES } from './grsaiModels';
import { DREAMINA_IMAGE_MODELS, DREAMINA_VIDEO_MODELS } from './dreaminaModels';
import { MUSE_BASE_URL, MUSE_MODEL_MANIFEST } from './museModels';
import { matchToapisCatalog, resolveToapisImageModelContract, TOAPIS_MODEL_MANIFEST } from './providers/toapisModelManifest';
import { LIBAPI_MODEL_MANIFEST, matchLibapiCatalog, resolveLibapiModelId } from './providers/libapiModelManifest';
import { RELAYON_BASE_URL, RELAYON_MODEL_MANIFEST, matchRelayonCatalog, resolveRelayonImageModelContract } from './providers/relayonModelManifest';
import { AIGCSI_BASE_URL, AIGCSI_MODEL_MANIFEST, matchAigcsiCatalog, normalizeAigcsiCatalogItems } from './providers/aigcsiModelManifest';
import { MINIMAX_BASE_URL, MINIMAX_MODEL_MANIFEST } from './providers/minimaxModelManifest';
import { METASO_BASE_URL, METASO_EXTERNAL_URL, METASO_MODEL_MANIFEST } from './providers/metasoModelManifest';
import { NEXT_ROUTER_BASE_URL, NEXT_ROUTER_MODEL_MANIFEST } from './providers/nextRouterModelManifest';
import { resolveNextRouterImageContract } from './providers/nextRouterImage';
import { createH3QuickAdaptTemplate } from './h3ModelCapabilities';
import { SAND_CONNECTIONS, sandModelManifest, sandSite } from './providers/sandVideoContract';
import { MAGI_VIDEO_GATEWAYS, magiGatewayManifest, magiGatewayProtocol, magiVideoGateway } from './providers/magiVideoGateways';
import { MODEL3D_PROVIDERS } from './model3d/catalog';
import { BEATAPI_ADDED_MODELS } from './providers/beatapiModelManifest';
import { assertImageModelCapability, isModelProtocolPresetId } from './modelCapabilityValidation';
import { parseModelExecutionProtocol, validateModelExecutionProtocol } from './modelProtocolValidation';
import { comparableProtocol } from './modelProtocol';
import { CCC_BANANA_MODEL_IDS, filterCccGroupModels } from './cccProviderGroups';
import { CCC_VIDEO_MODEL_MANIFEST } from './providers/cccVideoModelManifest';
import { filterRelayonGroupPricing } from './relayonProviderGroups';
import { getImageCapabilityTemplate, type ImageCapabilityTemplateId } from './modelCapabilityTemplates';
import {
  GOOGLE_GEMINI_BASE_URL,
  GOOGLE_MODEL_MANIFEST,
} from './providers/googleModelManifest';
import {
  SORA2U_BASE_URL,
  SORA2U_MODEL_MANIFEST,
  SORA2U_REQUEST_QUERY,
} from './providers/sora2uModelManifest';

export type ProviderAuthType = 'api-key' | 'oauth' | 'browser-session';
export type ProviderCredentialKey = 'apiKey' | 'baseUrl';

export interface ProviderCredentialField {
  key: ProviderCredentialKey;
  label: string;
  required: boolean;
  secret?: boolean;
  placeholder?: string;
}

export interface ProviderDefinition {
  id: string;
  /** UI、Store 和执行入口复用的轻量接线策略，不进入用户配置。 */
  policy: Readonly<ProviderPolicy>;
  name: string;
  description: string;
  badgeText: string;
  authType: ProviderAuthType;
  catalogAdapter: ProviderCatalogAdapter;
  defaultBaseUrl?: string;
  modelsPath?: string;
  allowCustomBaseUrl?: boolean;
  /** 用户主动打开的注册、获取 Key 或充值页面；不得用作 API Base URL。 */
  externalUrl?: string;
  /** 无生成副作用的连接验证路径。 */
  connectionTestPath?: string;
  /** 该厂商 API 请求必须携带的固定查询参数。 */
  requestQuery?: Readonly<Record<string, string>>;
  /** 暂时不向用户暴露的模型 ID；保留底层协议，便于后续恢复。 */
  hiddenModelIds?: readonly string[];
  /** 下架的内置厂商仅为已保存的连接提供历史查询信息。 */
  retired?: true;
  credentials: ProviderCredentialField[];
  /** 内置厂商随应用发布的模型及声明式执行协议。 */
  models?: readonly ProviderModelSelection[];
  /** web-search connections provide Agent capabilities and do not expose models. */
  kind?: 'model' | 'web-search' | 'workflow-api' | 'model3d';
}

export interface ProviderCatalogResult {
  models: ProviderModelSelection[];
  source: 'remote' | 'local-manifest' | 'local-fallback';
  warning?: string;
  catalogUpdatedAt?: number;
  /** 实际拉通的接口地址；与用户填的不同（如补了 /v1）时调用方应回写。 */
  resolvedBaseUrl?: string;
}

export interface FetchProviderCatalogOptions {
  providerId: string;
  config: ApiProviderConfig;
  fallbackModels?: ProviderModelSelection[];
  signal?: AbortSignal;
}

const API_KEY_FIELD: ProviderCredentialField = {
  key: 'apiKey',
  label: 'API Key',
  required: true,
  secret: true,
};

export const VOLCENGINE_SEED_AUDIO_MODEL_ID = 'doubao-seed-audio-1-5-261128';
export const VOLCENGINE_ADDED_MODELS: readonly ProviderModelSelection[] = [
  { id: 'doubao-seedream-5-5-261028', name: 'Seedream 5.5', category: 'image', provider: 'volcengine',
    description: '文生图和多参考图编辑，支持 1K/1.5K/2K 与最多 10 张参考图' },
  { id: VOLCENGINE_SEED_AUDIO_MODEL_ID, name: 'Seed Audio 1.5', category: 'audio', provider: 'volcengine',
    description: '根据提示词和参考素材生成对白、环境音、音效与配乐' },
];
const VOLCENGINE_CANDIDATE_WARNING = '已补充火山方舟官方模型候选，未验证当前 API Key 的调用权限。请在方舟开通对应模型。';

// Kling 新版 API（非旧版 model_name / AK-SK JWT 接口）。
// https://www.klingai.com/document-api/api/image/4-0/image-generation
export const KLING_BASE_URL = 'https://api-singapore.klingai.com';
function klingImageProtocol(series: false | 10 | 'selected' | 'auto'): NormalizedModelExecutionProtocol {
  return {
    version: 2, mode: 'async', auth: { type: 'bearer' },
    submit: { method: 'POST', path: '/image-generation/kling-4.0', pathMode: 'origin', bodyEncoding: 'json', maxBodyBytes: 65 * 1024 * 1024,
      body: {
        contents: [{ type: 'prompt', text: '{{prompt}}' },
          ...Array.from({ length: 10 }, (_, index) => ({
            $whenPresent: `{{imageUrls.${index}}}`,
            $value: { type: 'refer_image', url: `{{imageUrls.${index}}}`, id: `image${index + 1}` },
          }))],
        settings: { result_type: series ? 'series' : 'single',
          ...(series ? { series_amount: series === 'selected' ? '{{n}}' : series } : { n: '{{n}}' }),
          resolution: '{{imageSize}}', aspect_ratio: '{{aspectRatio}}' },
      } },
    response: { type: 'json', taskIdPath: 'data.id', errorPath: 'message' },
    poll: { method: 'GET', path: '/tasks', pathMode: 'origin', query: { task_ids: '{{submit.data.id}}' },
      response: { statusPath: 'data.0.status', successValues: ['succeeded'], failureValues: ['failed'],
        errorPath: 'data.0.message', result: { urlPath: 'data.0.outputs.*.url' } },
      intervalMs: 5000, maxDurationMs: 7_200_000,
      retry: { maxRetries: 5, backoff: 'exponential', maxDelayMs: 60_000, honorRetryAfter: true, retryNetworkErrors: true } },
  };
}

export const KLING_IMAGE_MODEL_MANIFEST: readonly ProviderModelSelection[] = ([false, 10] as const).map((series): ProviderModelSelection => ({
  id: series ? 'kling-image-4.0-series' : 'kling-image-4.0',
  name: series ? 'Kling Image 4.0 · 10 张组图' : 'Kling Image 4.0',
  provider: 'kling', category: 'image', inputModalities: ['text', 'image'],
  imageReferenceRequestMode: 'generation-json-image-data-urls',
  imageCapability: { promptMaxCharacters: 50_000, promptMaxNonAsciiCharacters: 21_000,
    resolutions: ['2k', '4k', '8k'], defaultResolution: '2k',
    ratios: ['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3', '21:9', 'auto'], defaultRatio: 'auto',
    supportsBatch: !series, maxBatchCount: series ? 1 : 9,
    supportsImageReference: true, maxImageReferences: 10, supportsDataUrlReference: true },
  executionProfile: { preset: 'custom', protocol: klingImageProtocol(series) },
}));

function klingOperation(submit: NormalizedModelExecutionProtocol['submit']): ModelExecutionProfile {
  return { preset: 'custom', protocol: { ...klingImageProtocol(false), submit } };
}

type KlingWebpageReference = 'style_refer_image' | 'subject_refer_image';
type KlingCatalogModel = ProviderModelSelection & {
  acceptsProjectStyleImage?: boolean;
  videoFrameMode?: 'single' | 'keyframes';
};
function klingLongImageModel(length?: 'short' | 'medium' | 'long', roles: readonly KlingWebpageReference[] = []): KlingCatalogModel {
  const references = length ? ['refer_image', 'refer_image', 'refer_image'] : roles;
  const minimum = length ? 1 : roles.length;
  const webpageLabel = roles.length === 2 ? '风格图 + 主体图' : roles[0] === 'style_refer_image'
    ? '风格图' : roles[0] === 'subject_refer_image' ? '主体图' : '纯文本';
  const suffix = length ?? (roles.length === 2 ? 'webpage-style-subject' : roles[0] === 'style_refer_image'
    ? 'webpage-style' : roles[0] === 'subject_refer_image' ? 'webpage-subject' : 'webpage');
  return {
    id: `kling-long-image-4.0-${suffix}`,
    name: `Kling 4.0 长图 · ${length ? `电商 ${length}` : `网页设计（${webpageLabel}）`}`,
    provider: 'kling', category: 'image', inputModalities: references.length ? ['text', 'image'] : ['text'],
    acceptsProjectStyleImage: roles[0] === 'style_refer_image',
    ...(references.length ? { imageReferenceRequestMode: 'generation-json-image-data-urls' as const } : {}),
    imageCapability: { promptMaxCharacters: 166_000, promptMaxNonAsciiCharacters: 71_000,
      resolutions: ['1k', '2k'], defaultResolution: '1k', supportsBatch: false, maxBatchCount: 1,
      supportsImageReference: references.length > 0, minImageReferences: minimum, maxImageReferences: references.length,
      supportsDataUrlReference: references.length > 0 },
    executionProfile: klingOperation({ method: 'POST', pathMode: 'origin', path: '/long-image-generation/kling-4.0',
      bodyEncoding: 'json', maxBodyBytes: 65 * 1024 * 1024,
      body: { contents: [{ type: 'prompt', text: '{{prompt}}' }, ...references.map((type, i) => ({
        $whenPresent: `{{imageUrls.${i}}}`, $value: { type, url: `{{imageUrls.${i}}}`, id: `image${i + 1}` },
      }))], settings: { skill: length ? 'ecommerce' : 'webpage', ...(length ? { length } : {}), resolution: '{{imageSize}}' } },
    }),
  };
}

const klingVideoTextModel: ProviderModelSelection = {
  id: 'kling-video-4.0-text', name: 'Kling Video 4.0 · 文生视频', provider: 'kling', category: 'video', inputModalities: ['text'],
  videoCapability: { promptMaxCharacters: 26_000, promptMaxNonAsciiCharacters: 11_000, operations: ['text-to-video'],
    resolutions: ['720p', '1080p'], defaultResolution: '1080p', ratios: ['21:9', '16:9', '9:16', '1:1', '4:3', '3:4'],
    defaultRatio: '16:9', durations: Array.from({ length: 28 }, (_, i) => i + 3), minDuration: 3, maxDuration: 30,
    defaultDuration: 10, maxImageReferences: 0, maxVideoReferences: 0, maxAudioReferences: 0,
    inputConstraints: { promptMinCharacters: 1 } },
  executionProfile: klingOperation({ method: 'POST', pathMode: 'origin', path: '/text-to-video/kling-4.0',
    body: { prompt: '{{prompt}}', settings: { resolution: '{{resolution}}', duration: '{{duration}}', aspect_ratio: '{{aspectRatio}}' } },
  }),
};

const klingVideoKeyframeModel: KlingCatalogModel = {
  ...klingVideoTextModel, id: 'kling-video-4.0-keyframes', name: 'Kling Video 4.0 · 多关键帧', inputModalities: ['text', 'image'],
  videoFrameMode: 'keyframes',
  videoCapability: { ...klingVideoTextModel.videoCapability, operations: ['image-to-video'],
    ratios: ['auto'], defaultRatio: 'auto', requiresReference: true, maxImageReferences: 10, allowFrameAndReferenceMix: true },
  executionProfile: klingOperation({ method: 'POST', pathMode: 'origin', path: '/image-to-video/kling-4.0',
    bodyEncoding: 'json', maxBodyBytes: 65 * 1024 * 1024,
    body: { contents: [{ type: 'prompt', text: '{{prompt}}' }, ...Array.from({ length: 10 }, (_, i) => ({
      $whenPresent: `{{imageWithRoles.${i}}}`, $value: `{{imageWithRoles.${i}}}`,
    }))], settings: { resolution: '{{resolution}}', duration: '{{duration}}' } },
  }),
};

// https://klingai.com/document-api/api/video/4-0-flash/text-to-video.md
// https://klingai.com/document-api/api/video/4-0-flash/image-to-video.md
const klingFlashVideoLimits = {
  resolutions: ['720p'], defaultResolution: '720p',
  durations: Array.from({ length: 18 }, (_, i) => i + 3), minDuration: 3, maxDuration: 20,
};
const klingFlashTextModel: KlingCatalogModel = {
  ...klingVideoTextModel,
  id: 'kling-video-4.0-flash-text', name: 'Kling Video 4.0 Flash · 文生视频',
  videoCapability: { ...klingVideoTextModel.videoCapability, ...klingFlashVideoLimits },
  executionProfile: klingOperation({ method: 'POST', pathMode: 'origin', path: '/text-to-video/kling-4.0-flash',
    body: { prompt: '{{prompt}}', settings: { resolution: '{{resolution}}', duration: '{{duration}}', aspect_ratio: '{{aspectRatio}}' } },
  }),
};
const klingFlashFirstFrameModel: KlingCatalogModel = {
  ...klingVideoKeyframeModel,
  id: 'kling-video-4.0-flash-first-frame', name: 'Kling Video 4.0 Flash · 首帧生视频', videoFrameMode: 'single',
  videoCapability: { ...klingVideoKeyframeModel.videoCapability, ...klingFlashVideoLimits,
    maxImageReferences: 1, allowFrameAndReferenceMix: false },
  executionProfile: klingOperation({ method: 'POST', pathMode: 'origin', path: '/image-to-video/kling-4.0-flash',
    bodyEncoding: 'json', maxBodyBytes: 65 * 1024 * 1024,
    body: { contents: [{ type: 'prompt', text: '{{prompt}}' }, '{{imageWithRoles.0}}'],
      settings: { resolution: '{{resolution}}', duration: '{{duration}}' } },
  }),
};

export const KLING_VIDEO_MODEL_MANIFEST: readonly KlingCatalogModel[] = [
  klingVideoTextModel, klingVideoKeyframeModel, klingFlashTextModel, klingFlashFirstFrameModel,
];

const KLING_SELECTED_SERIES: ProviderModelSelection = {
  ...KLING_IMAGE_MODEL_MANIFEST[0], id: 'kling-image-4.0-series-selected', name: 'Kling Image 4.0 · 2–10 张组图',
  imageCapability: { ...KLING_IMAGE_MODEL_MANIFEST[0].imageCapability, minBatchCount: 2, maxBatchCount: 10 },
  executionProfile: { preset: 'custom', protocol: klingImageProtocol('selected') },
};

export const KLING_AUTO_SERIES_ID = 'kling-image-4.0-series-auto';
export const KLING_AUTO_SERIES_OUTPUTS = Object.freeze({ min: 2, max: 10 });
const klingAutoSeries: ProviderModelSelection = {
  ...KLING_IMAGE_MODEL_MANIFEST[1], id: KLING_AUTO_SERIES_ID, name: 'Kling Image 4.0 · 自动组图（2–10 张）',
  imageCapability: { ...KLING_IMAGE_MODEL_MANIFEST[1].imageCapability, outputCountRange: KLING_AUTO_SERIES_OUTPUTS },
  executionProfile: { preset: 'custom', protocol: klingImageProtocol('auto') },
};

const KLING_MODELS: KlingCatalogModel[] = [...KLING_IMAGE_MODEL_MANIFEST, KLING_SELECTED_SERIES, klingAutoSeries, klingLongImageModel('short'),
  klingLongImageModel('medium'), klingLongImageModel('long'), klingLongImageModel(),
  klingLongImageModel(undefined, ['style_refer_image']), klingLongImageModel(undefined, ['subject_refer_image']),
  klingLongImageModel(undefined, ['style_refer_image', 'subject_refer_image']), ...KLING_VIDEO_MODEL_MANIFEST];
const klingComparison = { ignorePollSchedule: true };
const klingContracts = new Map(KLING_MODELS.map((model) => [model.id, {
  model, key: comparableProtocol(model.executionProfile, klingComparison),
}]));

export function resolveKlingModelContract(modelId: string, profile?: ModelExecutionProfile): KlingCatalogModel | undefined {
  const known = klingContracts.get(modelId);
  if (!known?.key || profile?.preset !== 'custom') return undefined;
  return comparableProtocol(profile, klingComparison) === known.key ? known.model : undefined;
}

export function usesKlingImageProtocol(modelId: string, profile?: ModelExecutionProfile): boolean {
  return resolveKlingModelContract(modelId, profile)?.category === 'image';
}

// CCC 的 Gemini 渠道沿用 generateContent；鉴权用中转 Key，不复用 Google 直连协议。
// https://github.com/Wei-Shaw/sub2api/blob/main/backend/internal/server/routes/gateway.go
function cccGeminiImageProtocol(supportsImageSize: boolean, acceptsReferences = true): NormalizedModelExecutionProtocol {
  return {
    version: 2, mode: 'sync', auth: { type: 'bearer' },
    submit: {
      method: 'POST', path: '/v1beta/models/{{model}}:generateContent', pathMode: 'origin',
      body: {
        contents: [{ role: 'user', parts: acceptsReferences ? '{{googleImageParts}}' : [{ text: '{{prompt}}' }] }],
        generationConfig: {
          responseModalities: ['TEXT', 'IMAGE'],
          imageConfig: {
            aspectRatio: '{{aspectRatio}}',
            ...(supportsImageSize ? { imageSize: '{{imageSize}}' } : {}),
          },
        },
      },
    },
    response: {
      type: 'json', errorPath: 'error.message',
      result: { base64Path: 'candidates.*.content.parts.*.inlineData.data', mimeType: 'image/png' },
    },
  };
}

/**
 * 未填写 API Key 时展示的目录；填写后仍以远端 /models 为准。
 * 模型 ID 取自 CCC 模型广场和渠道页（2026-10-02），保留厂商的大小写与别名。
 * inputModalities 只在与按 ID 猜模态的兜底规则不一致时才显式声明，
 * 避免把 gpt-4 / o3-mini 这类纯文本模型误判成能吃图。
 */
const CCC_BANANA_TEMPLATES: Record<string, ImageCapabilityTemplateId> = {
  'gemini-3-pro-image-preview': 'nano-banana-pro', 'gemini-3-pro-image': 'nano-banana-pro',
  'nano-banana-pro': 'nano-banana-pro', 'Nano-Banana-pro': 'nano-banana-pro',
  'gemini-3.1-flash-image': 'nano-banana-2', 'nano-banana2': 'nano-banana-2',
  'Nano-Banana-2': 'nano-banana-2', 'Nano-Banana-2.1': 'nano-banana-2.1',
  'Nano-Banana-3': 'nano-banana',
};

function cccGptImageOptions() {
  return getImageCapabilityTemplate('gpt-image-2.5', {
    resolutions: undefined, defaultResolution: undefined, ratios: undefined, defaultRatio: undefined,
    supportsBatch: undefined, maxBatchCount: undefined, supportsImageReference: undefined,
    maxImageReferences: undefined, supportsDataUrlReference: undefined,
  });
}

const CCCAPI_MODEL_MANIFEST: readonly ProviderModelSelection[] = [
  ...[
    'gpt-6', 'claude-sonnet-5-5',
    'DeepSeek-V4.1-Flash', 'GLM-5.3-Flash', 'Qwen3.8-Flash', 'mI MiMo-V2.5', 'Hy3',
    'claude-3-5-haiku', 'claude-3-5-sonnet', 'claude-3-7-sonnet',
    'claude-haiku-4-5', 'claude-haiku-4.5',
    'claude-sonnet-4', 'claude-sonnet-4-5', 'claude-sonnet-4.5',
    'claude-sonnet-4-6', 'claude-sonnet-4.6', 'claude-sonnet-5',
    'claude-opus-4', 'claude-opus-4-1', 'claude-opus-4-5',
    'claude-opus-4-6', 'claude-opus-4.6', 'claude-opus-4-7', 'claude-opus-4-8',
    'claude-opus-5', 'claude-fable-5',
    'gemini-2.0-flash', 'gemini-2.0-flash-lite', 'gemini-2.5-pro',
    'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-3-flash',
    'gemini-3.1-flash-lite', 'gemini-3.1-pro-high', 'gemini-3.1-pro-low',
    'gemini-3.5-flash', 'gemini-3.5-flash-lite',
    'grok-3-mini', 'grok-3-mini-fast', 'grok-code-fast', 'grok-code-fast-1',
    'grok-4.3', 'grok-4.5', 'grok-4.5-latest', 'grok-4.20-multi-agent',
    'grok-4.20-0309-reasoning', 'grok-4.20-0309-non-reasoning',
    'grok-build', 'grok-build-0.1',
  ].map((id): ProviderModelSelection => ({
    id, name: id, category: 'text', provider: 'cccapi',
    description: 'CCC 中转文本模型，使用共享 OpenAI 对话协议',
    executionProfile: { preset: 'openai-chat' },
    // 目录没有声明视觉能力时，先按文本输入接入。
    inputModalities: ['text'],
  })),
  { id: 'gpt-5.6', name: 'GPT-5.6', category: 'text', provider: 'cccapi', description: 'GPT-5.6 通用文本与多模态模型' },
  { id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol', category: 'text', provider: 'cccapi', description: 'GPT-5.6 Sol 文本与多模态模型' },
  { id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna', category: 'text', provider: 'cccapi', description: 'GPT-5.6 Luna 文本与多模态模型' },
  { id: 'gpt-5.6-terra', name: 'GPT-5.6 Terra', category: 'text', provider: 'cccapi', description: 'GPT-5.6 Terra 文本与多模态模型' },
  { id: 'gpt-5.5', name: 'GPT-5.5', category: 'text', provider: 'cccapi', description: 'GPT-5.5 通用文本与多模态模型' },
  { id: 'gpt-5.4', name: 'GPT-5.4', category: 'text', provider: 'cccapi', description: 'GPT-5.4 通用文本与多模态模型' },
  { id: 'gpt-5.4-mini', name: 'GPT-5.4 mini', category: 'text', provider: 'cccapi', description: 'GPT-5.4 mini 轻量文本与多模态模型' },
  { id: 'gpt-5.3-codex-spark', name: 'GPT-5.3 Codex Spark', category: 'text', provider: 'cccapi', description: 'GPT-5.3 Codex Spark 编码模型' },
  { id: 'gpt-5.2', name: 'GPT-5.2', category: 'text', provider: 'cccapi', description: 'GPT-5.2 通用文本与多模态模型' },
  { id: 'gpt-5.2-pro', name: 'GPT-5.2 Pro', category: 'text', provider: 'cccapi', description: 'GPT-5.2 Pro 高能力文本与多模态模型' },
  { id: 'gpt-5', name: 'GPT-5', category: 'text', provider: 'cccapi', description: 'GPT-5 通用文本与多模态模型' },
  { id: 'o4-mini', name: 'o4-mini', category: 'text', provider: 'cccapi', description: 'o4-mini 轻量推理模型，支持多模态输入' },
  { id: 'o3', name: 'o3', category: 'text', provider: 'cccapi', description: 'o3 强推理模型，支持多模态输入' },
  { id: 'o3-mini', name: 'o3-mini', category: 'text', provider: 'cccapi', description: 'o3-mini 轻量推理模型', inputModalities: ['text'] },
  { id: 'gpt-4.1', name: 'GPT-4.1', category: 'text', provider: 'cccapi', description: 'GPT-4.1 通用文本与多模态模型' },
  { id: 'gpt-4.1-mini', name: 'GPT-4.1 mini', category: 'text', provider: 'cccapi', description: 'GPT-4.1 mini 轻量文本与多模态模型' },
  { id: 'gpt-4.1-nano', name: 'GPT-4.1 nano', category: 'text', provider: 'cccapi', description: 'GPT-4.1 nano 极轻量文本与多模态模型' },
  { id: 'gpt-4o', name: 'GPT-4o', category: 'text', provider: 'cccapi', description: 'GPT-4o 通用文本与多模态模型' },
  {
    id: 'gpt-4o-mini',
    name: 'GPT-4o mini',
    category: 'text',
    provider: 'cccapi',
    description: 'OpenAI 兼容文本与多模态模型',
    inputModalities: ['text', 'image'],
  },
  { id: 'gpt-4-turbo', name: 'GPT-4 Turbo', category: 'text', provider: 'cccapi', description: 'GPT-4 Turbo 通用文本与多模态模型' },
  { id: 'gpt-4', name: 'GPT-4', category: 'text', provider: 'cccapi', description: 'GPT-4 通用文本模型', inputModalities: ['text'] },
  { id: 'codex-auto-review', name: 'Codex Auto Review', category: 'text', provider: 'cccapi', description: 'Codex 自动代码评审模型' },
  {
    id: 'gpt-image-2.5', name: 'GPT Image 2.5', category: 'image', provider: 'cccapi',
    description: 'OpenAI 兼容图片生成与编辑模型', imageReferenceRequestMode: 'edits-multipart',
  },
  {
    id: 'gpt-image-2.6', name: 'GPT Image 2.6', category: 'image', provider: 'cccapi',
    description: '在 CCC生图白嫖、CCC生图稳定和 GPT-Pro 分组开放，实际分辨率由渠道决定',
    imageReferenceRequestMode: 'edits-multipart',
  },
  ...[
    'gemini-3-pro-image-preview', 'gemini-3-pro-image', 'gemini-3.1-flash-image',
    'gemini-2.5-flash-image', 'nano-banana2', 'nano-banana-pro',
    // 当前模型广场写法；旧别名保留兼容，实际请求始终保留 Key 目录中的 ID。
    ...CCC_BANANA_MODEL_IDS,
  ].map((id): ProviderModelSelection => ({
    id, name: id, category: 'image', provider: 'cccapi',
    description: 'CCC Gemini 原生文生图与参考编辑，参考图片通过 inlineData 完整发送',
    inputModalities: ['text', 'image'],
    // 同一原生合同的旧 Pro／3.x 别名沿用现行香蕉档位，不退回通用旧表的单项 1K。
    ...(CCC_BANANA_TEMPLATES[id] ? { imageCapability: getImageCapabilityTemplate(CCC_BANANA_TEMPLATES[id], {
      resolutions: ['1K', '2K', '4K'],
      ratios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '4:5', '5:4', '21:9'],
      supportsBatch: undefined, maxBatchCount: undefined, supportsImageReference: undefined,
      maxImageReferences: undefined, supportsDataUrlReference: undefined,
    }) } : {}),
    executionProfile: { preset: 'custom', protocol: cccGeminiImageProtocol(id !== 'gemini-2.5-flash-image') },
  })),
  {
    id: 'gpt-image-2.5-flare',
    name: 'GPT Image 2.5 Flare',
    category: 'image',
    provider: 'cccapi',
    description: '速度优先的轻量图片模型，支持文生图与图片编辑',
    imageReferenceRequestMode: 'edits-multipart',
    imageCapability: cccGptImageOptions(),
  },
  {
    id: 'gpt-image-2.5-sunburst',
    name: 'GPT Image 2.5 Sunburst',
    category: 'image',
    provider: 'cccapi',
    description: '质量优先的高画质图片模型，支持文生图与图片编辑',
    imageReferenceRequestMode: 'edits-multipart',
    imageCapability: cccGptImageOptions(),
  },
  {
    id: 'gpt-image-2',
    name: 'GPT Image 2',
    category: 'image',
    provider: 'cccapi',
    description: 'OpenAI 兼容图片生成模型',
    imageReferenceRequestMode: 'edits-multipart',
  },
  { id: 'gpt-image-1', name: 'GPT Image 1', category: 'image', provider: 'cccapi', description: 'OpenAI 兼容图片生成模型（上一代）' },
  ...CCC_VIDEO_MODEL_MANIFEST,
];

const SORA2U_HIDDEN_MODEL_IDS = [
  'seedance-2.5',
  'seedance-2.5-character',
  'seedance-2.5-character-mono',
] as const;
const SORA2U_HIDDEN_MODEL_ID_SET = new Set<string>(SORA2U_HIDDEN_MODEL_IDS);

const TIANHE_H3_IDS = ['MiniMax-H3-Ref2VA', 'MiniMax-H3-FL2VA'] as const;
const TIANHE_H3_ID_SET = new Set<string>(TIANHE_H3_IDS);
const TIANHE_H3_DURATION_BOUNDS = { minDuration: 4, maxDuration: 15 };
const TIANHE_H3_FRAME_RATIOS = ['16:9', '9:16', '21:9', '4:3', '1:1', '3:4'];
const TIANHE_H3_POLL_SCHEDULE = { intervalMs: 10_000, maxDurationMs: 1_200_000 };
const TIANHE_H3_LEGACY_TEMPLATE = createH3QuickAdaptTemplate('h3-standard', 'minimax');
const TIANHE_H3_LEGACY_PROFILE = TIANHE_H3_LEGACY_TEMPLATE.executionProfile;
Object.assign(TIANHE_H3_LEGACY_PROFILE.protocol!.poll!, TIANHE_H3_POLL_SCHEDULE);

const createTianheH3JsonProfile = (seconds: '{{duration}}' | '{{durationText}}') => ({
  preset: 'custom',
  protocol: {
    version: 2,
    mode: 'async',
    auth: { type: 'bearer' },
    submit: {
      method: 'POST', path: '/v1/videos', pathMode: 'origin', bodyEncoding: 'json',
      maxBodyBytes: TIANHE_H3_LEGACY_PROFILE.protocol!.submit.maxBodyBytes,
      body: {
        model: '{{model}}',
        prompt: '{{prompt}}',
        seconds,
        size: '{{seedanceResolution}}',
        metadata: { ratio: '{{aspectRatio}}', content: '{{seedanceContent}}' },
      },
    },
    response: { type: 'json', taskIdPath: 'id', errorPath: 'error.message' },
    poll: {
      method: 'GET', path: '/v1/videos/{{submit.id}}', pathMode: 'origin',
      ...TIANHE_H3_POLL_SCHEDULE,
      response: {
        statusPath: 'status', successValues: ['completed'], failureValues: ['failed', 'cancelled'],
        errorPath: 'error.message', progressPath: 'progress',
        result: {
          download: { method: 'GET', path: '/v1/videos/{{submit.id}}/content', pathMode: 'origin' },
          mimeType: 'video/mp4',
        },
      },
    },
  },
}) satisfies ModelExecutionProfile;
const TIANHE_H3_JSON_PROFILE = createTianheH3JsonProfile('{{durationText}}');
const TIANHE_H3_PROFILE: ModelExecutionProfile = {
  preset: 'custom',
  protocol: {
    ...TIANHE_H3_JSON_PROFILE.protocol,
    submit: {
      method: 'POST', path: '/v1/videos', pathMode: 'origin', bodyEncoding: 'multipart',
      body: {
        model: '{{model}}', prompt: '{{prompt}}', seconds: '{{durationText}}',
        short_edge: 768, fps: 24, aspect_ratio: '{{aspectRatio}}',
        extra_params: '{{parameters.tianhe.options}}',
        image_reference: [{ $whenPresent: '{{parameters.tianhe.urls}}', $value: '{{imageUrls}}' }],
        video_reference: [{ $whenPresent: '{{parameters.tianhe.urls}}', $value: '{{videoUrls}}' }],
        input_references: [
          { $whenPresent: '{{parameters.tianhe.files}}', $value: { $file: '{{imageUrls}}', filename: 'reference.png' } },
          { $whenPresent: '{{parameters.tianhe.files}}', $value: { $file: '{{videoUrls}}', filename: 'reference.mp4' } },
        ],
      },
    },
  },
};
const TIANHE_H3_FRAME_PROFILE: ModelExecutionProfile = {
  ...TIANHE_H3_PROFILE,
  protocol: {
    ...TIANHE_H3_PROFILE.protocol!,
    submit: {
      ...TIANHE_H3_PROFILE.protocol!.submit,
      body: {
        model: '{{model}}', prompt: '{{prompt}}', seconds: '{{durationText}}', resolution: '768p', aspect_ratio: '{{aspectRatio}}',
        first_frame: { $file: '{{firstImage}}' }, last_frame: { $file: '{{lastImage}}' },
      },
    },
  },
};
const tianheCurrentProfile = (modelId: string) => modelId === 'MiniMax-H3-FL2VA' ? TIANHE_H3_FRAME_PROFILE : TIANHE_H3_PROFILE;
const tianheKnownProfiles = (modelId: string) => [
  ...(modelId === 'MiniMax-H3-FL2VA' ? [TIANHE_H3_FRAME_PROFILE] : []),
  TIANHE_H3_PROFILE, TIANHE_H3_JSON_PROFILE, createTianheH3JsonProfile('{{duration}}'), TIANHE_H3_LEGACY_PROFILE,
].map((profile) => ({ profile, key: comparableProtocol(profile) }));

export function usesTianheVideoProtocol(modelId: string, profile: ModelExecutionProfile | undefined): boolean {
  const key = TIANHE_H3_ID_SET.has(modelId) ? comparableProtocol(profile) : undefined;
  return key !== undefined && key === comparableProtocol(tianheCurrentProfile(modelId));
}

export function resolveTianheVideoExecutionProfile(modelId: string, profile: ModelExecutionProfile | undefined): ModelExecutionProfile | undefined {
  const key = TIANHE_H3_ID_SET.has(modelId) ? comparableProtocol(profile) : undefined;
  const current = tianheCurrentProfile(modelId);
  const saved = key ? tianheKnownProfiles(modelId).find((candidate) => candidate.key === key) : undefined;
  return saved && saved.profile !== current ? structuredClone(current) : profile;
}

/** 旧回执按原协议查任务，用户手改的协议只用当前保存的版本匹配。 */
export function getTianheVideoRecoveryProfiles(modelId: string, profile: ModelExecutionProfile | undefined): ModelExecutionProfile[] {
  if (!profile) return [];
  const key = TIANHE_H3_ID_SET.has(modelId) ? comparableProtocol(profile) : undefined;
  const known = tianheKnownProfiles(modelId);
  if (!key || !known.some((candidate) => candidate.key === key)) return [profile];
  return [profile, ...known
    .filter((candidate) => candidate.key !== key)
    .map((candidate) => structuredClone(candidate.profile))];
}

/** 将已保存的内置整秒档位恢复为时长范围，以便复用滑杆。 */
export function resolveTianheVideoCapability(
  modelId: string,
  profile: ModelExecutionProfile | undefined,
  capability: VideoModelCapability | undefined,
): VideoModelCapability | undefined {
  const { minDuration, maxDuration } = TIANHE_H3_DURATION_BOUNDS;
  if (!TIANHE_H3_ID_SET.has(modelId) || capability?.minDuration !== minDuration
    || (capability.maxDuration !== 6 && capability.maxDuration !== maxDuration)
    || capability.durations?.length !== capability.maxDuration - minDuration + 1
    || !capability.durations.every((seconds, index) => seconds === minDuration + index)) return capability;
  const key = comparableProtocol(profile);
  if (!key || !tianheKnownProfiles(modelId).some((candidate) => candidate.key === key)) return capability;
  return { ...capability, ...TIANHE_H3_DURATION_BOUNDS, durations: undefined };
}

function tianheH3Model(id: typeof TIANHE_H3_IDS[number]): ProviderModelSelection {
  const capability = structuredClone(TIANHE_H3_LEGACY_TEMPLATE.capability);
  const referenceModel = id === 'MiniMax-H3-Ref2VA';
  const modes = capability.inputModeCapabilities!;
  const input: VideoModelCapability = referenceModel ? {
    operations: ['image-to-video', 'video-to-video'], requiresReference: true, supportsKeyframes: false,
    maxImageReferences: capability.maxImageReferences, maxVideoReferences: capability.maxVideoReferences,
    inputConstraints: { referenceVideo: capability.inputConstraints?.referenceVideo },
    inputModeCapabilities: { reference: modes.reference }, defaultRatio: 'adaptive',
  } : {
    operations: ['text-to-video', 'image-to-video'], supportsKeyframes: true, allowFrameAndReferenceMix: false,
    maxImageReferences: 2, maxVideoReferences: 0,
    inputModeCapabilities: { text: { ...modes.text, ratios: TIANHE_H3_FRAME_RATIOS },
      keyframe: { ...modes.keyframe, ratios: TIANHE_H3_FRAME_RATIOS, defaultRatio: '16:9' } },
    defaultRatio: '16:9',
  };
  const { minDuration, maxDuration } = TIANHE_H3_DURATION_BOUNDS;
  const durationLabel = `${minDuration}–${maxDuration} 秒`;
  return {
    id, name: id, provider: 'tianhe', category: 'video', inputModalities: ['text', 'image'],
    description: referenceModel ? `参考图或参考视频生成有声视频，${durationLabel}`
      : `提示词、首帧或尾帧生成有声视频，768p，${durationLabel}`,
    videoCapability: {
      ...input, supportsStandaloneAudio: false, maxAudioReferences: 0,
      minDuration, maxDuration, defaultDuration: referenceModel ? 5 : 4,
      resolutions: ['768P'], defaultResolution: '768P', ratios: referenceModel ? capability.ratios : TIANHE_H3_FRAME_RATIOS,
      inputConstraints: { ...input.inputConstraints, promptMinCharacters: 1, maxBase64DecodedBytes: 48 * 1024 * 1024 },
    },
    executionProfile: structuredClone(tianheCurrentProfile(id)),
  };
}

export const WEB_SEARCH_PROVIDER_IDS: readonly WebSearchProviderId[] = [
  'tavily',
  'bocha',
  'zhipu-search',
  'exa',
];

const BUILT_IN_PROVIDER_ENTRIES: Omit<ProviderDefinition, 'policy'>[] = [
  ...MODEL3D_PROVIDERS.map((provider): Omit<ProviderDefinition, 'policy'> => ({
    ...provider, kind: 'model3d', authType: 'api-key', catalogAdapter: 'local-manifest',
    allowCustomBaseUrl: false, credentials: [API_KEY_FIELD],
  })),
  {
    id: 'kling', name: 'Kling', description: 'Kling 官方 API，支持图片、长图与视频', badgeText: 'KL',
    authType: 'api-key', catalogAdapter: 'local-manifest', defaultBaseUrl: KLING_BASE_URL,
    allowCustomBaseUrl: true, externalUrl: 'https://www.klingai.com/document-api/guides/get-started/overview',
    credentials: [API_KEY_FIELD, { key: 'baseUrl', label: '接口地址', required: false, placeholder: KLING_BASE_URL }],
    models: KLING_MODELS,
  },
  {
    id: 'replicate', name: 'Replicate', description: 'Replicate 官方 Prediction API', badgeText: 'RP',
    authType: 'api-key', catalogAdapter: 'local-manifest', defaultBaseUrl: REPLICATE_BASE_URL,
    allowCustomBaseUrl: false, externalUrl: 'https://replicate.com/docs/reference/http',
    connectionTestPath: '/v1/account',
    credentials: [API_KEY_FIELD], models: REPLICATE_MODEL_MANIFEST,
  },
  {
    id: 'workflow-api', name: '工作流 API', kind: 'workflow-api',
    description: '自定义平台、工作流路径、输入参数与结果映射', badgeText: 'WF',
    authType: 'api-key', catalogAdapter: 'local-manifest',
    credentials: [{ ...API_KEY_FIELD, label: 'API Key / Token', required: false, placeholder: '填写平台提供的密钥' },
      { key: 'baseUrl', label: '接口地址', required: true, placeholder: 'https://api.example.com' }],
  },
  {
    id: 'apimart',
    name: 'APIMart',
    description: '模型覆盖全面，价格适中。注册需使用境外网络，日常生成在国内网络环境下即可使用。',
    badgeText: 'AM',
    authType: 'api-key',
    catalogAdapter: 'openai-compatible',
    defaultBaseUrl: APIMART_BASE_URL,
    modelsPath: '/models',
    // Context-IR 返回提示词文本，Regeneration 需要源任务 ID；两者不能作为普通视频模型新接入。
    hiddenModelIds: ['MiniMax-H3-Context-IR', 'MiniMax-H3-Regeneration'],
    allowCustomBaseUrl: false,
    credentials: [
      API_KEY_FIELD,
      { key: 'baseUrl', label: '接口地址', required: false, placeholder: APIMART_BASE_URL },
    ],
  },
  {
    id: 'cccapi',
    name: 'CCC API',
    description: '群内大佬自建自用中转！平价对接，纯公益不赚一分钱✅，稳定、速度快、出图质量高',
    badgeText: 'CCC',
    authType: 'api-key',
    catalogAdapter: 'openai-compatible',
    defaultBaseUrl: CCCAPI_BASE_URL,
    modelsPath: '/models',
    allowCustomBaseUrl: false,
    externalUrl: 'https://cccapi.cn/register?aff=F9JX9AZRDCB8',
    credentials: [
      { ...API_KEY_FIELD, placeholder: 'sk-...' },
    ],
    models: CCCAPI_MODEL_MANIFEST,
  },
  {
    id: 'toapis', name: 'ToAPIs',
    description: '国内站与国际站共用账号和 API Key，按所选站点拉取可用模型。',
    badgeText: 'T', authType: 'api-key', catalogAdapter: 'openai-compatible',
    defaultBaseUrl: TOAPIS_BASE_URL, modelsPath: '/models', allowCustomBaseUrl: false,
    requestQuery: { type: 'all' },
    externalUrl: 'https://toapis.cn/login?aff=SnMr',
    credentials: [{ ...API_KEY_FIELD, placeholder: 'sk-...' }], models: TOAPIS_MODEL_MANIFEST,
  },
  {
    id: 'libapi', name: 'LibAPI',
    description: '文本、图片、视频与音频模型，按官方目录配置调用参数。',
    badgeText: 'LIB', authType: 'api-key', catalogAdapter: 'openai-compatible',
    defaultBaseUrl: LIBAPI_BASE_URL, modelsPath: '/models', allowCustomBaseUrl: false,
    externalUrl: 'https://libapi.cc/signup?ref=HVM4YNC85BR8R97K',
    credentials: [{ ...API_KEY_FIELD, placeholder: '填写 LibAPI API Key' }],
    models: LIBAPI_MODEL_MANIFEST,
  },
  {
    id: 'relayonapi', name: '万象 API（RelayOnAPI）',
    description: '群内大佬自用中转，Seedance 2.5 视频生成价格实惠，适合日常创作。',
    badgeText: 'RA', authType: 'api-key', catalogAdapter: 'openai-compatible',
    defaultBaseUrl: RELAYON_BASE_URL, modelsPath: '/models', allowCustomBaseUrl: false,
    externalUrl: 'https://relayonapi.com/sign-up?aff=Ei6o',
    credentials: [{ ...API_KEY_FIELD, placeholder: '填写 RelayOnAPI API Key' }],
    models: RELAYON_MODEL_MANIFEST,
  },
  {
    id: 'aigc-si', name: 'Amam（AIGC SI）',
    description: 'Muse 视频生成每秒 2 分，快速稳定，轻松创作。价格以平台为准。',
    badgeText: 'AM', authType: 'api-key', catalogAdapter: 'openai-compatible',
    defaultBaseUrl: AIGCSI_BASE_URL, modelsPath: '/models', allowCustomBaseUrl: false,
    externalUrl: 'https://aigc-si.com/?ref=OAXZHWXT',
    credentials: [{ ...API_KEY_FIELD, placeholder: '填写 Amam API Key' }], models: AIGCSI_MODEL_MANIFEST,
  },
  {
    id: 'minimax', name: 'MiniMax 官方', badgeText: 'MM', authType: 'api-key', catalogAdapter: 'local-manifest',
    description: '支持 H3 视频、H3 Image 图片和 Speech 2.8 语音。本地参考素材上传到当前官方连接，国内与国际连接分别配置密钥。',
    defaultBaseUrl: MINIMAX_BASE_URL, allowCustomBaseUrl: true, externalUrl: 'https://platform.minimax.cn',
    credentials: [{ ...API_KEY_FIELD, placeholder: '填写 MiniMax 官方 API Key' },
      { key: 'baseUrl', label: '接口地址', required: false, placeholder: MINIMAX_BASE_URL }],
    models: MINIMAX_MODEL_MANIFEST,
  },
  {
    id: 'metaso', name: '秘塔 Metaso', badgeText: 'MS', authType: 'api-key', catalogAdapter: 'local-manifest',
    description: '提供 MiniMax H3、Seedance 视频及 MiniMax H3 Image，使用同一秘塔 API Key。',
    defaultBaseUrl: METASO_BASE_URL, allowCustomBaseUrl: false, externalUrl: METASO_EXTERNAL_URL,
    credentials: [API_KEY_FIELD], models: METASO_MODEL_MANIFEST,
  },
  {
    id: 'next-router', name: 'Next Router', badgeText: 'NR', authType: 'api-key', catalogAdapter: 'local-manifest',
    description: '通过 Next Router Credits API 站使用文本、图片、视频和音频模型。',
    defaultBaseUrl: NEXT_ROUTER_BASE_URL, allowCustomBaseUrl: false, connectionTestPath: '/v1/models',
    externalUrl: 'https://credits.next-router.org/guide/quickstart',
    credentials: [API_KEY_FIELD], models: NEXT_ROUTER_MODEL_MANIFEST,
  },
  {
    id: 'tianhe', name: '天河-大连融合算力平台', badgeText: 'TH', authType: 'api-key', catalogAdapter: 'local-manifest',
    description: '提供 Qwen、GLM、DeepSeek 文本对话和 MiniMax H3 视频生成。',
    defaultBaseUrl: 'https://hcc-chat.shuzhisuanwang.com/v1/', allowCustomBaseUrl: false,
    externalUrl: 'https://hcc.shuzhisuanwang.com/console/overview', credentials: [API_KEY_FIELD],
    models: [
      ...TIANHE_H3_IDS.map(tianheH3Model),
      ...['Qwen3.8-27B', 'GLM-5.3', 'deepseek-ai/DeepSeek-V4.1-Flash'].map((id): ProviderModelSelection => ({
        id, name: id, provider: 'tianhe', category: 'text',
        inputModalities: id === 'GLM-5.3' ? ['text', 'image'] : ['text'],
        executionProfile: { preset: 'openai-chat' },
      })),
    ],
  },
  ...SAND_CONNECTIONS.map((site): Omit<ProviderDefinition, 'policy'> => ({
    id: site.id, name: site.name, badgeText: 'SA', authType: 'api-key', catalogAdapter: 'local-manifest',
    description: 'MAGI-2 官方视频生成，使用本站点的 Sand AI API Key。',
    defaultBaseUrl: site.origin, allowCustomBaseUrl: false, externalUrl: site.docs,
    credentials: [{ ...API_KEY_FIELD, placeholder: '填写本站点的 Sand AI API Key' }],
    models: sandModelManifest(site.id),
  })),
  ...MAGI_VIDEO_GATEWAYS.map((gateway): Omit<ProviderDefinition, 'policy'> => ({
    id: gateway.id, name: gateway.name, badgeText: gateway.badgeText,
    authType: 'api-key', catalogAdapter: 'local-manifest',
    description: gateway.id === 'beatapi' ? '图片与视频生成，支持多种模型和参考素材。'
      : '视频生成，按当前平台的接口与账户计费。',
    defaultBaseUrl: gateway.origin, allowCustomBaseUrl: false, externalUrl: gateway.docs,
    credentials: [{ ...API_KEY_FIELD, placeholder: gateway.keyHint }],
    models: gateway.id === 'beatapi' ? [...magiGatewayManifest(gateway), ...BEATAPI_ADDED_MODELS] : magiGatewayManifest(gateway),
  })),
  {
    id: 'xai',
    name: 'xAI / Grok 官方',
    description: 'Grok 官方文本、图片与视频模型',
    badgeText: 'xAI',
    authType: 'api-key',
    catalogAdapter: 'local-manifest',
    defaultBaseUrl: XAI_BASE_URL,
    credentials: [
      { ...API_KEY_FIELD, placeholder: 'xai-...' },
    ],
    models: XAI_MODEL_MANIFEST,
  },
  {
    id: 'imagineart',
    name: 'ImagineArt',
    description: 'ImagineArt 官方图片与视频模型，使用自己的 API Key 按量计费',
    badgeText: 'IA',
    authType: 'api-key',
    catalogAdapter: 'local-manifest',
    defaultBaseUrl: IMAGINEART_BASE_URL,
    allowCustomBaseUrl: false,
    externalUrl: 'https://platform.imagine.art/docs',
    credentials: [
      { ...API_KEY_FIELD, placeholder: '填写 ImagineArt API Key' },
    ],
    models: IMAGINEART_MODEL_MANIFEST,
  },
  {
    id: 'martllm',
    name: 'MartLLM',
    description: 'Nano Banana 2、Seedream 4.5 图片与 HappyWan 视频，一个 API Key 按量计费',
    badgeText: 'ML',
    authType: 'api-key',
    catalogAdapter: 'local-manifest',
    defaultBaseUrl: MARTLLM_BASE_URL,
    allowCustomBaseUrl: false,
    externalUrl: 'https://martllm.com/docs/media?ref=agent:ai-canvas-tauri',
    credentials: [
      { ...API_KEY_FIELD, placeholder: 'mart_...' },
    ],
    models: MARTLLM_MODEL_MANIFEST,
  },
  {
    id: 'google',
    name: 'Google Gemini 官方',
    description: 'Gemini 文本、Nano Banana 图片、Omni/Veo 视频与 TTS',
    badgeText: 'G',
    authType: 'api-key',
    catalogAdapter: 'local-manifest',
    defaultBaseUrl: GOOGLE_GEMINI_BASE_URL,
    credentials: [
      { ...API_KEY_FIELD, placeholder: 'Google AI Studio API Key' },
    ],
    models: GOOGLE_MODEL_MANIFEST,
  },
  {
    id: 'sora2u',
    retired: true,
    name: 'Sora2U',
    description: 'Seedance 全模态视频与 Gemini/Kontext 图片模型',
    badgeText: 'S2U',
    authType: 'api-key',
    catalogAdapter: 'openai-compatible',
    defaultBaseUrl: SORA2U_BASE_URL,
    allowCustomBaseUrl: false,
    requestQuery: SORA2U_REQUEST_QUERY,
    hiddenModelIds: SORA2U_HIDDEN_MODEL_IDS,
    credentials: [
      { ...API_KEY_FIELD, placeholder: 'sk_sora_...' },
    ],
    models: SORA2U_MODEL_MANIFEST.filter((model) => !SORA2U_HIDDEN_MODEL_ID_SET.has(model.id)),
  },
  {
    id: 'volcengine',
    name: '火山方舟',
    description: '火山引擎方舟模型服务',
    badgeText: 'V',
    authType: 'api-key',
    catalogAdapter: 'openai-compatible',
    defaultBaseUrl: VOLCENGINE_BASE_URL,
    modelsPath: '/models',
    allowCustomBaseUrl: false,
    credentials: [
      API_KEY_FIELD,
      { key: 'baseUrl', label: '接口地址', required: false, placeholder: VOLCENGINE_BASE_URL },
    ],
    models: VOLCENGINE_ADDED_MODELS,
  },
  {
    id: 'runninghub-model',
    name: 'RunningHub',
    description: 'RunningHub 标准模型 API 与工作流',
    badgeText: 'RH',
    authType: 'api-key',
    catalogAdapter: 'local-manifest',
    defaultBaseUrl: RUNNINGHUB_MODEL_BASE_URL,
    credentials: [{
      ...API_KEY_FIELD,
      label: '企业级-共享 API Key',
      placeholder: '用于 RunningHub 标准模型 API',
    }],
  },
  {
    id: 'grsai',
    name: 'GRSAI',
    description: '图像、视频与多模态文本模型服务',
    badgeText: 'GR',
    authType: 'api-key',
    catalogAdapter: 'local-manifest',
    defaultBaseUrl: GRSAI_BASE_URL,
    allowCustomBaseUrl: false,
    models: GRSAI_ADDED_MODELS,
    credentials: [
      API_KEY_FIELD,
      { key: 'baseUrl', label: '接口地址', required: false, placeholder: GRSAI_BASE_URL },
    ],
  },
  {
    id: 'dreamina',
    name: '即梦',
    description: '通过官方 OAuth 登录使用即梦模型',
    badgeText: 'JM',
    authType: 'oauth',
    catalogAdapter: 'local-manifest',
    models: [
      ...DREAMINA_IMAGE_MODELS.map((model) => ({
        id: model.version, name: model.label, description: model.description,
        provider: 'dreamina', category: 'image' as const,
      })),
      ...DREAMINA_VIDEO_MODELS.map((model) => ({
        id: model.version, name: model.label, description: model.description,
        provider: 'dreamina', category: 'video' as const,
      })),
    ],
    credentials: [],
  },
  {
    id: 'muse',
    name: 'Muse',
    description: '在桌面应用中登录 Muse，使用文本与看图对话、图片和视频生成',
    badgeText: 'MU',
    authType: 'browser-session',
    catalogAdapter: 'local-manifest',
    defaultBaseUrl: MUSE_BASE_URL,
    externalUrl: MUSE_BASE_URL,
    allowCustomBaseUrl: false,
    models: MUSE_MODEL_MANIFEST,
    credentials: [],
  },
  {
    id: 'tavily',
    name: 'Tavily',
    description: '面向 AI Agent 的搜索与来源服务',
    badgeText: 'TV',
    authType: 'api-key',
    catalogAdapter: 'local-manifest',
    defaultBaseUrl: TAVILY_BASE_URL,
    credentials: [{ ...API_KEY_FIELD, placeholder: 'tvly-...' }],
    kind: 'web-search',
  },
  {
    id: 'bocha',
    name: '博查 Web Search',
    description: '国内网络环境友好的结构化搜索服务',
    badgeText: 'BC',
    authType: 'api-key',
    catalogAdapter: 'local-manifest',
    defaultBaseUrl: BOCHA_SEARCH_BASE_URL,
    credentials: [{ ...API_KEY_FIELD, placeholder: 'sk-...' }],
    kind: 'web-search',
  },
  {
    id: 'zhipu-search',
    name: '智谱联网搜索',
    description: '智谱开放平台提供的 Web Search API',
    badgeText: 'ZP',
    authType: 'api-key',
    catalogAdapter: 'local-manifest',
    defaultBaseUrl: ZHIPU_SEARCH_BASE_URL,
    credentials: [{ ...API_KEY_FIELD, placeholder: '智谱 API Key' }],
    kind: 'web-search',
  },
  {
    id: 'exa',
    name: 'Exa',
    description: '支持语义检索与网页摘要的搜索服务',
    badgeText: 'EX',
    authType: 'api-key',
    catalogAdapter: 'local-manifest',
    defaultBaseUrl: EXA_SEARCH_BASE_URL,
    credentials: [{ ...API_KEY_FIELD, placeholder: 'Exa API Key' }],
    kind: 'web-search',
  },
  {
    id: 'magpie', name: 'Magpie', description: '使用自己的 Magpie 网关发现已启用模型及其目录长度',
    badgeText: 'MP', authType: 'api-key', catalogAdapter: 'openai-compatible', modelsPath: '/models',
    allowCustomBaseUrl: true, requestQuery: { kind: 'all' },
    credentials: [API_KEY_FIELD, { key: 'baseUrl', label: '接口地址', required: true }],
  },
  {
    id: 'custom-openai',
    name: '自定义接口',
    description: 'OpenAI 兼容接口；非标准接口用模型的调用协议单独声明',
    badgeText: 'API',
    authType: 'api-key',
    catalogAdapter: 'openai-compatible',
    modelsPath: '/models',
    allowCustomBaseUrl: true,
    credentials: [
      API_KEY_FIELD,
      { key: 'baseUrl', label: '接口地址', required: true },
    ],
  },
];

const BUILT_IN_PROVIDER_DEFINITIONS: ProviderDefinition[] = BUILT_IN_PROVIDER_ENTRIES.map((definition) => ({
  ...definition,
  policy: getProviderPolicy(definition.id),
}));

export function isProviderModelVisible(catalogId: string | undefined, modelId: string): boolean {
  if (!catalogId) return true;
  if (catalogId === 'apimart') {
    if (isLegacyApimartOmni(modelId)) return false;
    const normalized = modelId.trim().toLowerCase();
    if (normalized === 'minimax-h3-context-ir' || normalized === 'minimax-h3-regeneration') {
      return false;
    }
  }
  const definition = BUILT_IN_PROVIDER_DEFINITIONS.find((item) => item.id === catalogId);
  if (definition?.policy.fixedModelCatalog && !definition.models?.some((model) => model.id === modelId)) return false;
  return !definition?.retired && !definition?.hiddenModelIds?.includes(modelId);
}

const PROVIDER_DEFINITION_MAP = new Map(
  BUILT_IN_PROVIDER_DEFINITIONS.map((definition) => [definition.id, definition]),
);
const AVAILABLE_PROVIDER_DEFINITIONS = BUILT_IN_PROVIDER_DEFINITIONS.filter((definition) => !definition.retired);

export function isRetiredProviderConnection(providerId: string, config?: Pick<ApiProviderConfig, 'catalogId'>): boolean {
  return PROVIDER_DEFINITION_MAP.get(resolveProviderCatalogId(providerId, config))?.retired === true;
}

/**
 * 落库的目录缓存上限。catalogModels 只是「下次打开对话框免去重新拉取」的缓存，
 * 而中转站 /models 常返回上千个模型，全量存进 config 会跟着每次 saveConfig
 * 重新序列化一遍。已勾选的模型是真配置，一个都不能丢，超出部分才截断。
 */
export const MAX_CACHED_CATALOG_MODELS = 300;

export function capCatalogModels(
  models: ProviderModelSelection[],
  selectedIds: ReadonlySet<string>,
): ProviderModelSelection[] {
  if (models.length <= MAX_CACHED_CATALOG_MODELS) return models;
  const selected = models.filter((model) => selectedIds.has(model.id));
  const remaining = MAX_CACHED_CATALOG_MODELS - selected.length;
  if (remaining <= 0) return selected;
  return [...selected, ...models.filter((model) => !selectedIds.has(model.id)).slice(0, remaining)];
}

export function getProviderDefinitions(): readonly ProviderDefinition[] {
  return AVAILABLE_PROVIDER_DEFINITIONS;
}

export function isWebSearchProviderId(value: string | undefined): value is WebSearchProviderId {
  return WEB_SEARCH_PROVIDER_IDS.includes(value as WebSearchProviderId);
}

export function getWebSearchProviderDefinitions(): readonly ProviderDefinition[] {
  return BUILT_IN_PROVIDER_DEFINITIONS.filter((definition) => definition.kind === 'web-search');
}

export function resolveWebSearchProviderId(
  config: Pick<AppConfig, 'providers' | 'webSearchProviderId'>,
): WebSearchProviderId | undefined {
  const configured = (providerId: WebSearchProviderId) =>
    Boolean(config.providers[providerId]?.apiKey?.trim());
  if (isWebSearchProviderId(config.webSearchProviderId) && configured(config.webSearchProviderId)) {
    return config.webSearchProviderId;
  }
  if (configured('tavily')) return 'tavily';
  return WEB_SEARCH_PROVIDER_IDS.find(configured);
}

/**
 * 分组厂商、自定义接口与工作流允许多条连接，各自使用独立的凭据身份。
 */
export function createConnectionId(providerId: string): string {
  if (!['custom-openai', 'workflow-api', 'cccapi', 'relayonapi', 'magpie'].includes(providerId)) return providerId;
  const suffix = globalThis.crypto?.randomUUID?.().slice(0, 8)
    ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
  return `${providerId === 'custom-openai' ? 'custom' : providerId}-${suffix}`;
}

/** 只补已知 CCC 的缺省／旧 Images 预设及完整旧内置模板，不覆盖用户改写的协议。 */
export function resolveCccGeminiImageExecutionProfile(
  modelId: string,
  profile?: ModelExecutionProfile,
): ModelExecutionProfile | undefined {
  if (!/^(?:gemini-.*image|nano-banana)/i.test(modelId)) return profile;
  const known = CCCAPI_MODEL_MANIFEST.find((item) => item.category === 'image'
    && item.id.toLowerCase() === modelId.toLowerCase() && item.executionProfile?.preset === 'custom');
  const legacyNative = profile?.preset === 'custom' && known
    && Object.keys(profile).every((key) => key === 'preset' || key === 'protocol')
    && comparableProtocol(profile) === comparableProtocol({ preset: 'custom',
      protocol: cccGeminiImageProtocol(known.id.toLowerCase() !== 'gemini-2.5-flash-image', false) });
  if (profile && (!['openai-image', 'openai-gpt-image'].includes(profile.preset)
    || profile.protocol !== undefined
    || Object.keys(profile).some((key) => key !== 'preset' && key !== 'protocol')) && !legacyNative) return profile;
  return known?.executionProfile ? structuredClone(known.executionProfile) : profile;
}

export function getProviderDefinition(
  providerId: string,
  config?: Pick<ApiProviderConfig, 'catalogId'>,
): ProviderDefinition | undefined {
  const definition = PROVIDER_DEFINITION_MAP.get(resolveProviderCatalogId(providerId, config));
  return definition?.retired && !config ? undefined : definition;
}

/** 设置与导入只校验有效合同的临时副本；保存的用户协议和能力声明保持原样。 */
export function resolveProviderImageModelForValidation(
  definition: ProviderDefinition | undefined,
  model: ProviderModelSelection,
): ProviderModelSelection {
  const profile = model.executionProfile;
  // 即使原协议不会执行，也不能用厂商合同掩盖不安全路径、非法变量或未知预设。
  if (profile) {
    if (!isModelProtocolPresetId(profile.preset)) throw new Error('executionProfile.preset：调用协议预设不受当前应用支持');
    if (profile.preset === 'custom') {
      const errors = validateModelExecutionProtocol(profile.protocol);
      if (errors.length) throw new Error(errors[0]);
    }
  }
  if (definition?.id === 'magpie') assertMagpieMediaSelection(model);
  if (definition?.policy.fixedModelCatalog
    && !definition.models?.some((item) => item.id === model.id && item.category === model.category)) {
    throw new Error(`模型“${model.name}”的型号或分类与 ${definition.name} 内置目录不一致，请刷新模型列表`);
  }
  const gateway = model.category === 'video' ? magiVideoGateway(definition?.id, model.id) : undefined;
  if (gateway && profile?.preset === 'custom' && profile.protocol) {
    const protocol = parseModelExecutionProtocol(profile.protocol);
    const expected = parseModelExecutionProtocol(magiGatewayProtocol(gateway, 'text-to-video', model.id));
    // The exact built-in profile gets its controllable fields from the typed gateway body builder.
    if (JSON.stringify(protocol) === JSON.stringify(expected)) {
      return { ...model, executionProfile: undefined };
    }
  }
  if (model.category !== 'image') return model;
  if (model.imageCapability) assertImageModelCapability(model.imageCapability);
  if (definition?.id === 'next-router') {
    const contract = resolveNextRouterImageContract(model.id, profile, model.imageCapability);
    return contract ? { ...model, executionProfile: contract.executionProfile, imageCapability: contract.imageCapability } : model;
  }
  if (definition?.id === 'cccapi' && definition.models?.some((item) => item.id === model.id
    && item.category === 'image' && item.imageReferenceRequestMode === 'edits-multipart')) {
    return { ...model, executionProfile: undefined };
  }
  if (definition?.id === 'cccapi') {
    return { ...model, executionProfile: resolveCccGeminiImageExecutionProfile(model.id, profile) };
  }
  if (definition?.id === 'toapis') {
    return { ...model, ...resolveToapisImageModelContract(model.id, profile, model.imageCapability) };
  }
  if (definition?.id === 'relayonapi') {
    return { ...model, ...resolveRelayonImageModelContract(model.id, profile, model.imageCapability) };
  }
  return model;
}

function inferModelCategory(modelId: string): GeneralModelCategory {
  const id = modelId.toLowerCase();
  if (/tts|speech|audio|music|voice|whisper|transcri/.test(id)) return 'audio';
  if (/minimax[-\s_.]?h3[-\s_.]?image/.test(id)) return 'image';
  if (/image|seedream|imagen|flux|banana|midjourney|recraft|dall-e/.test(id) && !/video/.test(id)) return 'image';
  // 普通 minimax-h3 及其视频 Context-IR / Regeneration 变体按视频识别；
  // 中转站/自定义目录可能返回 MiniMax_H3、MiniMax H3 等写法，统一按分隔符变体识别。
  if (/video|seedance|sora|veo|kling|hailuo|wan\d|skyreels|vidu|minimax[-\s_.]?h3/.test(id)) return 'video';
  if (/image|seedream|imagen|flux|banana|midjourney|recraft|dall-e/.test(id)) return 'image';
  return 'text';
}

function readCatalogItems(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return [];
  const record = payload as Record<string, unknown>;
  if (Array.isArray(record.data)) return record.data;
  if (Array.isArray(record.models)) return record.models;
  return [];
}

function readStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item): item is string => typeof item === 'string' && item.trim() !== '');
  return items.length > 0 ? items : undefined;
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

type CatalogPromptLimits = Pick<ImageModelCapability, 'promptMaxCharacters' | 'promptMaxNonAsciiCharacters'>;
type CatalogVideoTiming = Pick<VideoModelCapability, 'durations' | 'minDuration' | 'maxDuration' | 'defaultDuration'>;

function readCatalogPromptLimits(record: Record<string, unknown>): CatalogPromptLimits {
  const maximum = readPositiveTokenCount(record.promptMaxCharacters ?? record.prompt_max_characters ?? record.max_prompt_chars);
  const rawNonAscii = record.promptMaxNonAsciiCharacters ?? record.prompt_max_non_ascii_characters;
  const nonAscii = readPositiveTokenCount(rawNonAscii);
  if (maximum === undefined || (rawNonAscii !== undefined && (nonAscii === undefined || nonAscii > maximum))) return {};
  return { promptMaxCharacters: maximum, ...(nonAscii === undefined ? {} : { promptMaxNonAsciiCharacters: nonAscii }) };
}

function isPositiveSeconds(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isWithinDurationRange(seconds: number, min?: number, max?: number): boolean {
  return (min === undefined || seconds >= min) && (max === undefined || seconds <= max);
}

function readCatalogVideoTiming(record: Record<string, unknown>): CatalogVideoTiming {
  const range = readRecord(record.duration_range ?? record.durationRange);
  const rawMin = record.minDuration ?? record.min_duration ?? range?.min;
  const rawMax = record.maxDuration ?? record.max_duration ?? range?.max;
  const rawDefault = record.default_duration ?? record.defaultDuration;
  const rawDurations = record.durations;
  if ((rawMin !== undefined && !isPositiveSeconds(rawMin)) || (rawMax !== undefined && !isPositiveSeconds(rawMax))
    || (rawDefault !== undefined && !isPositiveSeconds(rawDefault)) || (rawDurations !== undefined
      && (!Array.isArray(rawDurations) || !rawDurations.length || !rawDurations.every(isPositiveSeconds)))) return {};
  const durations = rawDurations === undefined ? undefined : [...new Set<number>(rawDurations as number[])].sort((a, b) => a - b);
  const minDuration = rawMin ?? durations?.[0];
  const maxDuration = rawMax ?? durations?.at(-1);
  if ((minDuration !== undefined && maxDuration !== undefined && minDuration > maxDuration)
    || durations?.some((seconds) => !isWithinDurationRange(seconds, minDuration, maxDuration))
    || (rawDefault !== undefined && (!isWithinDurationRange(rawDefault, minDuration, maxDuration)
      || (durations && !durations.includes(rawDefault))))) return {};
  return { durations, minDuration, maxDuration, defaultDuration: rawDefault };
}

function mergeCatalogVideoTiming(remote: CatalogVideoTiming, fallback: CatalogVideoTiming): CatalogVideoTiming {
  if (remote.durations === undefined && remote.minDuration === undefined && remote.maxDuration === undefined
    && remote.defaultDuration === undefined) return {};
  const minDuration = remote.minDuration ?? fallback.minDuration;
  const maxDuration = remote.maxDuration ?? fallback.maxDuration;
  if (minDuration !== undefined && maxDuration !== undefined && minDuration > maxDuration) return {};
  // 只有显式的远端档位才能替换原档位。区间单独更新时按原档位收窄。
  const durations = remote.durations ?? fallback.durations?.filter((seconds) => isWithinDurationRange(seconds, minDuration, maxDuration));
  if (fallback.durations?.length && durations?.length === 0) return {};
  const isSupported = (seconds: number) => isWithinDurationRange(seconds, minDuration, maxDuration)
    && (!durations?.length || durations.includes(seconds));
  if (remote.defaultDuration !== undefined && !isSupported(remote.defaultDuration)) return {};
  const previousDefault = fallback.defaultDuration;
  return { durations, minDuration, maxDuration, defaultDuration: remote.defaultDuration
    ?? (previousDefault !== undefined && isSupported(previousDefault) ? previousDefault : undefined) };
}

function mergeCatalogPromptLimits(remote: CatalogPromptLimits, fallback: CatalogPromptLimits): CatalogPromptLimits {
  const maximum = remote.promptMaxCharacters;
  if (maximum === undefined) return {};
  const nonAscii = remote.promptMaxNonAsciiCharacters ?? fallback.promptMaxNonAsciiCharacters;
  return { promptMaxCharacters: maximum, promptMaxNonAsciiCharacters: nonAscii === undefined ? undefined : Math.min(nonAscii, maximum) };
}

function definedCatalogFields<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as Partial<T>;
}

function parseVideoCapability(
  record: Record<string, unknown>,
  category: GeneralModelCategory,
): ProviderModelSelection['videoCapability'] {
  if (category !== 'video') return undefined;
  record = readRecord(record.videoCapability ?? record.video_capability) ?? record;
  const referenceLimits = readRecord(record.reference_limits ?? record.referenceLimits);
  const maxVideoAudioReferences = readFiniteNumber(referenceLimits?.videoAudioCombined);
  const capability: NonNullable<ProviderModelSelection['videoCapability']> = {
    ...readCatalogPromptLimits(record),
    ...readCatalogVideoTiming(record),
    operations: readStringArray(record.operations) as NonNullable<ProviderModelSelection['videoCapability']>['operations'],
    ratios: readStringArray(record.ratios ?? record.aspect_ratios ?? record.aspectRatios),
    defaultRatio: typeof (record.defaultRatio ?? record.default_aspect_ratio ?? record.defaultAspectRatio) === 'string'
      ? String(record.defaultRatio ?? record.default_aspect_ratio ?? record.defaultAspectRatio)
      : undefined,
    resolutions: readStringArray(record.resolutions),
    defaultResolution: typeof (record.default_resolution ?? record.defaultResolution) === 'string'
      ? String(record.default_resolution ?? record.defaultResolution)
      : undefined,
    maxImageReferences: readFiniteNumber(record.maxImageReferences ?? referenceLimits?.image),
    maxVideoReferences: readFiniteNumber(record.maxVideoReferences ?? referenceLimits?.video),
    maxAudioReferences: readFiniteNumber(record.maxAudioReferences ?? referenceLimits?.audio),
    ...(maxVideoAudioReferences !== undefined ? { maxVideoAudioReferences } : {}),
    supportsStandaloneAudio: typeof record.supportsStandaloneAudio === 'boolean' ? record.supportsStandaloneAudio
      : record.supports_audio === true ? true : undefined,
    requiresReference: typeof record.requiresReference === 'boolean' ? record.requiresReference
      : record.supports_text_only === false ? true : undefined,
  };
  return Object.values(capability).some((value) => value !== undefined) ? capability : undefined;
}

function parseImageCapability(record: Record<string, unknown>, category: GeneralModelCategory): ProviderModelSelection['imageCapability'] {
  if (category !== 'image') return undefined;
  const declared = readRecord(record.imageCapability ?? record.image_capability) ?? record;
  const limit = readRecord(declared.reference_limits ?? declared.referenceLimits);
  const boolean = (value: unknown) => typeof value === 'boolean' ? value : undefined;
  const outputFormats = (value: unknown) => readStringArray(value) as ImageOutputFormat[] | undefined;
  const range = (value: unknown): ImageParameterRange | undefined => {
    const item = readRecord(value);
    return item ? { min: readFiniteNumber(item.min) ?? NaN, max: readFiniteNumber(item.max) ?? NaN,
      default: readFiniteNumber(item.default) ?? NaN,
      ...(item.step !== undefined ? { step: readFiniteNumber(item.step) ?? NaN } : {}) } : undefined;
  };
  const capability: NonNullable<ProviderModelSelection['imageCapability']> = {
    ...readCatalogPromptLimits(declared),
    outputFormats: outputFormats(declared.outputFormats ?? declared.output_formats),
    defaultOutputFormat: (declared.defaultOutputFormat ?? declared.default_output_format) as ImageOutputFormat | undefined,
    textOnlyOutputFormats: outputFormats(declared.textOnlyOutputFormats ?? declared.text_only_output_formats),
    squareOnlyOutputFormats: outputFormats(declared.squareOnlyOutputFormats ?? declared.square_only_output_formats),
    gifFrameCount: range(declared.gifFrameCount ?? declared.gif_frame_count),
    gifFrameDurationMs: range(declared.gifFrameDurationMs ?? declared.gif_frame_duration_ms),
    supportsGifTransparency: boolean(declared.supportsGifTransparency ?? declared.supports_gif_transparency),
    resolutions: readStringArray(declared.resolutions),
    defaultResolution: typeof (declared.defaultResolution ?? declared.default_resolution) === 'string'
      ? String(declared.defaultResolution ?? declared.default_resolution) : undefined,
    qualities: readStringArray(declared.qualities),
    defaultQuality: typeof (declared.defaultQuality ?? declared.default_quality) === 'string'
      ? String(declared.defaultQuality ?? declared.default_quality) : undefined,
    backgrounds: readStringArray(declared.backgrounds),
    defaultBackground: typeof (declared.defaultBackground ?? declared.default_background) === 'string'
      ? String(declared.defaultBackground ?? declared.default_background) : undefined,
    ratios: readStringArray(declared.ratios ?? declared.aspect_ratios ?? declared.aspectRatios),
    defaultRatio: typeof (declared.defaultRatio ?? declared.default_aspect_ratio) === 'string'
      ? String(declared.defaultRatio ?? declared.default_aspect_ratio) : undefined,
    supportsBatch: boolean(declared.supportsBatch ?? declared.supports_batch),
    minBatchCount: readFiniteNumber(declared.minBatchCount ?? declared.min_batch_count),
    minImageReferences: readFiniteNumber(declared.minImageReferences ?? declared.min_image_references),
    maxBatchCount: readFiniteNumber(declared.maxBatchCount ?? declared.max_batch_count),
    supportsImageReference: boolean(declared.supportsImageReference ?? declared.supports_image_reference),
    maxImageReferences: readFiniteNumber(declared.maxImageReferences ?? limit?.image),
    supportsDataUrlReference: boolean(declared.supportsDataUrlReference ?? declared.supports_data_url_reference),
  };
  return Object.values(capability).some((value) => value !== undefined) ? capability : undefined;
}

function parseCatalogItem(
  item: unknown,
  providerId: string,
  protocol: ChatApiProtocol,
  catalogId: string,
): ProviderModelSelection | null {
  if (typeof item === 'string') {
    const id = item.trim();
    return id ? { id, name: id, category: catalogId === 'magpie' ? 'text' : inferModelCategory(id), provider: providerId,
      ...(catalogId === 'magpie' ? { catalogTextLimits: undefined } : {}) } : null;
  }
  if (!item || typeof item !== 'object') return null;

  const record = item as Record<string, unknown>;
  const rawId = record.id ?? record.model ?? record.model_id
    ?? (protocol === 'gemini-native' ? record.name : undefined);
  if (typeof rawId !== 'string' || !rawId.trim()) return null;
  const id = protocol === 'gemini-native'
    ? normalizeGeminiModelId(rawId)
    : rawId.trim();
  const rawName = protocol === 'gemini-native'
    ? record.display_name ?? record.displayName
    : record.name ?? record.display_name ?? record.displayName;
  const name = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : id;
  const isMagpie = catalogId === 'magpie';
  const declaredCategory = isMagpie ? record.kind ?? 'text' : record.category ?? record.type ?? record.modality;
  if (isMagpie && !['text', 'image', 'video', 'audio'].includes(String(declaredCategory))) return null;
  const category: GeneralModelCategory = ['text', 'image', 'video', 'audio'].includes(String(declaredCategory))
    ? declaredCategory as GeneralModelCategory : inferModelCategory(id);
  const declaredInputs = isMagpie ? readStringArray(readRecord(record.modalities)?.input) : undefined;
  const supportsImageInput = record.supports_image === true || record.supportsImage === true || declaredInputs?.includes('image');
  const inputModalities = declaredInputs
    ? declaredInputs.filter((item): item is 'text' | 'image' => item === 'text' || item === 'image')
    : supportsImageInput ? ['text', 'image'] as const : undefined;
  const catalogTextLimits = isMagpie && category === 'text' ? readMagpieTextLimits(record) : undefined;
  return {
    id,
    name,
    category,
    provider: providerId,
    inputModalities: inputModalities ? [...inputModalities] : undefined,
    ...(isMagpie ? { catalogTextLimits } : {}),
    // Magpie 目录声明模型与模态，媒体参数仍由网关操作合同或用户配置决定。
    videoCapability: isMagpie ? undefined : parseVideoCapability(record, category),
    imageCapability: isMagpie ? undefined : parseImageCapability(record, category),
  };
}

function readMagpieTextLimits(record: Record<string, unknown>): ProviderModelSelection['catalogTextLimits'] {
  const aliases = [record.context_window, record.context_length, record.max_input_tokens]
    .filter((value) => value !== undefined);
  const candidate = readPositiveTokenCount(aliases[0]);
  const contextWindow = candidate !== undefined && aliases.every((value) => value === candidate) ? candidate : undefined;
  const output = readPositiveTokenCount(record.max_output_tokens);
  const maxOutputTokens = output !== undefined && (contextWindow === undefined || output < contextWindow) ? output : undefined;
  return contextWindow === undefined && maxOutputTokens === undefined ? undefined : {
    source: 'magpie', contextWindow, maxOutputTokens,
  };
}

function normalizeModels(
  models: ProviderModelSelection[],
  providerId: string,
): ProviderModelSelection[] {
  const unique = new Map<string, ProviderModelSelection>();
  for (const model of models) {
    const id = model.id.trim();
    if (!id || unique.has(id)) continue;
    unique.set(id, {
      ...model,
      id,
      name: model.name.trim() || id,
      provider: providerId,
    });
  }
  return [...unique.values()].sort((left, right) =>
    left.name.localeCompare(right.name, 'zh-CN', { sensitivity: 'base' }),
  );
}

function mergeRemoteCatalogMetadata(
  remoteModels: ProviderModelSelection[],
  fallbackModels: ProviderModelSelection[],
  catalogId?: string,
): ProviderModelSelection[] {
  const fallbackById = new Map(fallbackModels.map((model) => [model.id, model]));
  const cccFallbackById = catalogId === 'cccapi'
    ? new Map(fallbackModels.filter((model) => model.category === 'image'
      && /^(?:gemini-.*image|nano-banana)/i.test(model.id))
      .map((model) => [model.id.toLowerCase(), model])) : undefined;
  return remoteModels.map((remote) => {
    const fallback = fallbackById.get(remote.id) ?? cccFallbackById?.get(remote.id.toLowerCase());
    if (!fallback) return remote;
    // 类别不同的目录项不能借用本地能力与执行映射。已有内置合同优先保留原类别。
    if (remote.category !== fallback.category) {
      return fallback.executionProfile ? { ...fallback, provider: remote.provider } : remote;
    }
    // CCC 目录决定当前 Key 可用的模型，视频档位由已核实的通道合同提供。
    const cccVideoCapability = catalogId === 'cccapi' && remote.category === 'video'
      ? CCC_VIDEO_MODEL_MANIFEST.find(({ id }) => id === remote.id)?.videoCapability : undefined;
    return {
      ...fallback,
      ...remote,
      description: remote.description ?? fallback.description,
      inputModalities: remote.inputModalities ?? fallback.inputModalities,
      executionProfile: remote.executionProfile ?? fallback.executionProfile,
      imageReferenceRequestMode: remote.imageReferenceRequestMode
        ?? fallback.imageReferenceRequestMode,
      imageCapability: remote.imageCapability || fallback.imageCapability
        ? { ...fallback.imageCapability, ...definedCatalogFields(remote.imageCapability ?? {}),
          ...mergeCatalogPromptLimits(remote.imageCapability ?? {}, fallback.imageCapability ?? {}) }
        : undefined,
      videoCapability: cccVideoCapability ?? (remote.videoCapability || fallback.videoCapability
        ? mergeCatalogVideoCapability(remote.videoCapability ?? {}, fallback.videoCapability ?? {})
        : undefined),
    };
  });
}

function mergeCatalogVideoCapability(remote: VideoModelCapability, fallback: VideoModelCapability): VideoModelCapability {
  const { durations, minDuration, maxDuration, defaultDuration, ...metadata } = remote;
  return { ...fallback, ...definedCatalogFields(metadata),
    ...mergeCatalogPromptLimits(remote, fallback),
    ...mergeCatalogVideoTiming({ durations, minDuration, maxDuration, defaultDuration }, fallback) };
}

// 这些是界面版本选择 ID；执行时仍提交主模型 + version，不能绕过当前 Key 的目录。
const APIMART_MUSIC_VERSION_PARENTS: Readonly<Record<string, string>> = {
  'flowmusic-lyria-3.5': 'flowmusic',
  'suno-v6': 'suno',
  'suno-v6-wild': 'suno',
  'suno-v6-mini': 'suno',
};

const APIMART_BANANA_3_IDS = new Set(['gemini-nano-banana-3', 'gemini-nano-banana-3-ext']);

function expandApimartCatalog(
  models: ProviderModelSelection[],
  fallbackModels: ProviderModelSelection[],
  providerId: string,
): ProviderModelSelection[] {
  const availableIds = new Set(models.map((model) => model.id));
  const bananaCandidates = new Map(fallbackModels
    .filter((model) => model.category === 'image' && APIMART_BANANA_3_IDS.has(model.id))
    .map((model) => [model.id, model]));
  return [
    ...models.map((remote) => {
      const banana = bananaCandidates.get(remote.id);
      if (banana) return { ...remote, category: banana.category, name: banana.name };
      const known = [...APIMART_OMNI_MODELS, ...APIMART_UPDATED_VIDEO_MODELS]
        .find((model) => model.id === remote.id);
      if (known) return { ...remote, ...known, provider: providerId };
      return remote.id === 'suno' ? { ...remote, category: 'audio' as const } : remote;
    }),
    ...APIMART_OMNI_MODELS.filter((model) => fallbackModels.some((item) => item.id === model.id)
      && !availableIds.has(model.id)).map((model) => ({ ...model, provider: providerId })),
    ...[...bananaCandidates.values()].filter((model) => !availableIds.has(model.id)),
    ...fallbackModels.filter((model) => {
      const parent = APIMART_MUSIC_VERSION_PARENTS[model.id];
      return parent && availableIds.has(parent) && !availableIds.has(model.id);
    }),
  ];
}

function safeCatalogError(error: unknown): string {
  if (error instanceof DOMException && error.name === 'AbortError') return '模型列表拉取已取消';
  if (error instanceof Error && /^模型列表拉取失败 \(HTTP \d{3}\)$/.test(error.message)) {
    return error.message;
  }
  return '无法连接模型目录，请检查接口地址、网络和 API Key';
}

async function fetchCatalogResponse(
  url: string,
  apiKey: string,
  protocol: ChatApiProtocol,
  signal?: AbortSignal,
): Promise<Response> {
  const headers = apiKey ? getChatApiHeaders(protocol, apiKey, false) : undefined;
  return corsSafeFetch(url, { method: 'GET', headers, signal });
}

async function fetchCatalogAt(
  baseUrl: string,
  definition: ProviderDefinition,
  providerId: string,
  config: ApiProviderConfig,
  signal?: AbortSignal,
): Promise<ProviderModelSelection[]> {
  const url = new URL(`${baseUrl}${definition.modelsPath || '/models'}`);
  for (const [key, value] of Object.entries(definition.requestQuery ?? {})) {
    url.searchParams.set(key, value);
  }
  const protocol = definition.id === 'magpie' ? 'openai-compatible' : resolveChatApiProtocol(config.chatApiProtocol);
  const response = await fetchCatalogResponse(url.toString(), config.apiKey, protocol, signal);
  if (!response.ok) throw new Error(`模型列表拉取失败 (HTTP ${response.status})`);

  const payload: unknown = await response.json().catch(() => null);
  signal?.throwIfAborted();
  if (definition.id === 'magpie') {
    const page = readRecord(payload);
    if (!page || !Array.isArray(page.data) || page.has_more === true) throw new Error('模型列表拉取失败 (HTTP 200)');
    if (page.data.length === 0) return [];
  }
  const items = readCatalogItems(payload);
  const models = (definition.id === 'aigc-si' ? normalizeAigcsiCatalogItems(items) : items)
    .map((item) => parseCatalogItem(item, providerId, protocol, definition.id))
    .filter((item): item is ProviderModelSelection => (
      item !== null && isProviderModelVisible(definition.id, item.id)
    ));
  if (models.length === 0 || (definition.id === 'magpie'
    && (models.length !== items.length || new Set(models.map((model) => model.id)).size !== models.length))) {
    throw new Error('模型列表拉取失败 (HTTP 200)');
  }
  return normalizeModels(models, providerId);
}

async function fetchOpenAiCompatibleCatalog(
  definition: ProviderDefinition,
  providerId: string,
  config: ApiProviderConfig,
  signal?: AbortSignal,
): Promise<{ models: ProviderModelSelection[]; baseUrl: string }> {
  const candidates = definition.id === 'magpie'
    ? [normalizeMagpieBaseUrl(config.baseUrl)].filter(Boolean)
    : baseUrlCandidates(config.baseUrl || definition.defaultBaseUrl, resolveChatApiProtocol(config.chatApiProtocol));
  if (candidates.length === 0) throw new Error('请填写接口地址');

  let lastError: unknown;
  for (const baseUrl of candidates) {
    try {
      return {
        models: await fetchCatalogAt(baseUrl, definition, providerId, config, signal),
        baseUrl,
      };
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof DOMException && error.name === 'AbortError') throw error;
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('模型列表拉取失败');
}

/** 用公开逻辑目录筛选未退役型号；生成和文件权限仍以调用结果为准。 */
async function matchActiveLibapiCatalog(
  models: ProviderModelSelection[],
  baseUrl: string,
  signal?: AbortSignal,
): Promise<ProviderModelSelection[]> {
  const response = await corsSafeFetch(`${baseUrl}/logical-models`, { method: 'GET', credentials: 'omit', signal });
  if (!response.ok) throw new Error(`模型列表拉取失败 (HTTP ${response.status})`);
  const payload: unknown = await response.json().catch(() => null);
  const logicalModels = readCatalogItems(payload).flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const { id, public_id: publicId, deprecated } = item as Record<string, unknown>;
    if (typeof id !== 'string' || !id.trim()) return [];
    const internalId = id.trim();
    const knownId = resolveLibapiModelId(internalId)
      ?? (typeof publicId === 'string' ? resolveLibapiModelId(publicId.trim()) : undefined);
    return [{ id: knownId ?? internalId, deprecated: deprecated === true }];
  });
  if (logicalModels.length === 0) throw new Error('模型列表拉取失败 (HTTP 200)');
  const activeIds = new Set(logicalModels.filter((model) => !model.deprecated).map((model) => model.id));
  return matchLibapiCatalog(models.filter((model) => {
    const id = resolveLibapiModelId(model.id);
    return id !== undefined && activeIds.has(id);
  }));
}

/** 公开分组目录不携带 Key，只与当前 Key 的目录及已适配模型求交。 */
async function matchRelayonGroupCatalog(
  models: ProviderModelSelection[], group: string, signal?: AbortSignal,
): Promise<ProviderModelSelection[]> {
  const response = await corsSafeFetch('https://api.relayonapi.com/api/pricing', { method: 'GET', credentials: 'omit', signal });
  if (!response.ok) throw new Error(`模型列表拉取失败 (HTTP ${response.status})`);
  const payload: unknown = await response.json().catch(() => null);
  return filterRelayonGroupPricing(models, group, payload);
}

export async function fetchProviderModelCatalog(
  options: FetchProviderCatalogOptions,
): Promise<ProviderCatalogResult> {
  const { providerId, config, fallbackModels = [], signal } = options;
  if (signal?.aborted) throw new DOMException('模型列表拉取已取消', 'AbortError');
  const definition = getProviderDefinition(providerId, config);
  if (!definition) throw new Error('未知厂商目录');
  if (definition.retired) throw new Error('该内置厂商已下架');
  const volcengineCandidates = definition.id === 'volcengine'
    ? VOLCENGINE_ADDED_MODELS.map((model) => ({ ...model, provider: providerId })) : [];
  const normalizedFallback = normalizeModels([...volcengineCandidates, ...fallbackModels], providerId)
    .filter((model) => isProviderModelVisible(definition.id, model.id));

  if (definition.id === 'runninghub-model') {
    const { RUNNINGHUB_MODEL_MANIFEST, RUNNINGHUB_LEGACY_MODELS, getRunningHubModel, normalizeRunningHubModelId } = await import('./providers/runninghubModelManifest');
    const models = new Map<string, ProviderModelSelection>();
    for (const id of Object.keys(RUNNINGHUB_LEGACY_MODELS)) {
      const model = getRunningHubModel(id)!;
      models.set(id, { id, name: id, provider: 'runninghub', category: model.kind, description: '兼容已有选择；按图片引用自动切换生成或编辑' });
    }
    for (const model of normalizedFallback) {
      const id = normalizeRunningHubModelId(model.id);
      if (getRunningHubModel(id)) models.set(id, { ...model, id });
    }
    for (const model of RUNNINGHUB_MODEL_MANIFEST) models.set(model.id, {
      id: model.id, name: model.label, provider: 'runninghub', category: model.kind, description: model.id,
      inputModalities: [...new Set(model.parameters.flatMap((field) => field.binding === 'prompt' ? ['text' as const] : field.mediaKind === 'image' ? ['image' as const] : []))],
    });
    return { models: [...models.values()], source: 'local-manifest' };
  }
  if (definition.catalogAdapter === 'local-manifest') {
    // 这些厂商以随应用发布的目录为准，旧界面传来的候选不能盖过新型号。
    const unverifiedCatalog = definition.policy.fixedModelCatalog || sandSite(definition.id) || magiVideoGateway(definition.id)
      || ['minimax', 'metaso', 'tianhe', 'kling', 'replicate'].includes(definition.id);
    if (unverifiedCatalog || definition.id === 'dreamina' || definition.id === 'muse') {
      const models = [...(definition.models ?? [])];
      return { models: normalizeModels(definition.policy.fixedModelCatalog ? structuredClone(models) : models, providerId), source: 'local-manifest',
        ...(unverifiedCatalog ? { warning: '当前展示内置候选模型，未验证 API Key 或模型权限。' } : {}) };
    }
    return { models: definition.id === 'grsai'
      ? mergeRemoteCatalogMetadata(normalizedFallback.filter(({ id }) => !GRSAI_RETIRED_CANDIDATES.has(id.replace(/^grsai\//, ''))),
        [...GRSAI_ADDED_MODELS])
      : normalizedFallback, source: 'local-manifest' };
  }

  try {
    if (['libapi', 'relayonapi', 'aigc-si', 'magpie'].includes(definition.id) && !config.apiKey.trim()) throw new Error('请填写 API Key');
    const { models, baseUrl } = await fetchOpenAiCompatibleCatalog(
      definition,
      providerId,
      config,
      signal,
    );
    if (definition.id === 'magpie') return { models, source: 'remote', resolvedBaseUrl: baseUrl, catalogUpdatedAt: Date.now() };
    if (definition.id === 'libapi') {
      const matched = await matchActiveLibapiCatalog(models, baseUrl, signal);
      return {
        models: matched,
        source: 'remote',
        resolvedBaseUrl: baseUrl,
        ...(models.some((model) => !matched.some((known) => known.id === model.id))
          ? { warning: '已获取官方目录，仅展示未退役且已适配的文本、图片、视频与音频型号。' }
          : {}),
      };
    }
    if (definition.id === 'relayonapi') {
      const available = matchRelayonCatalog(models);
      const group = config.relayonGroup?.trim();
      const matched = group ? await matchRelayonGroupCatalog(available, group, signal) : available;
      return {
        models: matched, source: 'remote', resolvedBaseUrl: baseUrl,
        ...(group
          ? { warning: '已按当前 Key 的目录和公开分组目录筛选已适配型号；实际调用权限以平台为准。' }
          : matched.length < models.length
            ? { warning: '已获取当前 Key 的目录，仅展示已适配的文本、图片与视频型号；其他未适配型号暂不展示。' }
          : {}),
      };
    }
    if (definition.id === 'aigc-si') {
      const matched = matchAigcsiCatalog(models);
      return { models: matched, source: 'remote', resolvedBaseUrl: baseUrl,
        ...(matched.length < models.length ? { warning: '已获取当前 Key 的目录，仅展示已适配的图片与视频型号；MJ、原生图片跨协议池及未知型号暂不展示。' } : {}) };
    }
    const matchedToapis = definition.id === 'toapis' ? matchToapisCatalog(models) : undefined;
    const catalogModels = mergeRemoteCatalogMetadata(
      definition.id === 'apimart'
        ? expandApimartCatalog(models, normalizedFallback, providerId)
        : matchedToapis || models,
      normalizedFallback,
      definition.id,
    );
    if (definition.id === 'volcengine') {
      const byId = new Map(volcengineCandidates.map((model) => [model.id, model]));
      const remoteIds = new Set(catalogModels.map((model) => model.id));
      const missing = volcengineCandidates.filter((model) => !remoteIds.has(model.id));
      return {
        models: [...catalogModels.map((model) => {
          const candidate = byId.get(model.id);
          if (!candidate) return model;
          return model.category === candidate.category
            ? { ...candidate, ...model, name: candidate.name, executionProfile: undefined }
            : candidate;
        }), ...missing],
        source: 'remote',
        resolvedBaseUrl: baseUrl,
        ...(missing.length ? { warning: VOLCENGINE_CANDIDATE_WARNING } : {}),
      };
    }
    return {
      models: definition.id === 'cccapi' ? filterCccGroupModels(catalogModels, config.cccGroup) : catalogModels,
      source: 'remote',
      resolvedBaseUrl: baseUrl,
      ...(definition.id === 'apimart'
        && catalogModels.some(({ id }) => APIMART_BANANA_3_IDS.has(id) && !models.some((model) => model.id === id))
        ? { warning: '已拉取目录并保留内置 Nano Banana 3 候选；目录未列出的型号尚未验证当前 Key 的权限。' } : {}),
      ...(matchedToapis && models.some((model) => model.category !== 'text' && !matchedToapis.some((known) => known.id === model.id))
        ? { warning: '已获取当前站点目录，仅展示已适配的媒体型号及指定文本型号；尚无完整调用合同的型号暂不展示。' } : {}),
    };
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    const warning = safeCatalogError(error);
    // CCC 分组权限由 Key 决定，不能用全站目录伪装成该 Key 的可用模型。
    const fallback = definition.policy.catalog.fallback;
    if (fallback !== 'deny' && !(fallback === 'ungrouped-only' && config.cccGroup) && normalizedFallback.length > 0) {
      return { models: normalizedFallback, source: 'local-fallback',
        warning: definition.id === 'volcengine' ? `${warning}。${VOLCENGINE_CANDIDATE_WARNING}` : warning };
    }
    throw new Error(warning, { cause: error });
  }
}
