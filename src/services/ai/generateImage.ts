/**
 * ai/generateImage — 图片生成入口
 *
 * 按 provider 分流到对应 adapter：
 *   dreamina   → dreaminaService（CLI 本地化图片，不走图床上传）
 *   apimart    → Media Provider Registry → APIMart adapter
 *   general    → providers/standardImage（通用模型，OpenAI 兼容）
 *   volcengine → providers/volcengineImage（Seedream 专属请求格式）
 *   runninghub → Media Provider Registry → RunningHub adapter
 *   localllm   → 已废弃，引导迁移到通用模型
 *   其他       → providers/standardImage（标准 OpenAI 兼容）
 *
 * 公共前置处理（prompt 解析、图床上传、空值校验）统一在此完成。
 */
import { useAppStore } from '../../store/useAppStore';
import { resolveDualFaceSheetPrompt } from '../../components/nodes/shared/slashCommands';
import { isLocalMediaUrl, isRemoteMediaUrl } from '../../utils/mediaUrl';
import { klingImageReferenceValue, resolveKlingInlineReferences } from './providers/klingImageResponse';
import { t } from '../../i18n';
import { getEnabledProjectStyleReferenceUrl } from '../projectSettingsService';
import { DEFAULT_BASE_URLS } from '../../constants/api';
import { mapImageDimensions } from '../aiDimensions';
import { generateDreaminaImage } from '../dreaminaService';
import { executeComfyUIGenerate } from '../comfyWorkflow/comfyWorkflowService';
import { isRunningHubWorkflow } from '../workflowExecutionService';
import { executeRunningHubWorkflow } from './providers/runninghubWorkflow';
import { splitRunningHubPrompt } from './providers/runninghubWorkflowInputs';
import { executeWorkflowApiMedia } from '../workflowApi/workflowApiAdapter';
import { parseWorkflowApiFields } from '../workflowApi/workflowApiConfig';
import { collectConnectedReferenceMedia, getMediaReferenceUrls, mergeMediaReferences } from './connectedReferenceMedia';
import type { AIImageGenParams, BatchImageResult, ImageGenerationResult, MediaReference, NormalizedModelExecutionProtocol, ModelExecutionProfile } from '../../types/aiTypes';
import type { AppConfig, GeneralModelConfig, ImageReferenceRequestMode } from '../../types';
import { MAX_IMAGE_BATCH_COUNT } from '../../types/aiTypes';
import { assertProviderAvailableForSubmission, extractModelName, resolveGeneralModel, resolveGeneralModelConnection } from './helpers';
import { collectPromptNodeMediaUrls, resolvePromptWithImageRefs, resolvePromptWithMediaRefs, type PromptMediaSegment } from './promptResolver';
import { warnIfTooManyReferences } from './connectedReferenceMedia';
import { IMAGE_GENERATION_DATA_URL_BUDGET, resolveImageDataUrlArray, resolveImageUrlArray } from './imageUtils';
import { generateImageStandardBatch } from './providers/standardImage';
import { generateVolcengineImagesBatch, resolveVolcengineImageReferences } from './providers/volcengineImage';
import { retainCompletedMediaResults, runConfiguredModelProtocol } from './modelProtocolRuntime';
import { createMediaDownloadAccess } from './mediaDownloadAccess';
import { mediaProviderRegistry } from './mediaProviderRegistry';
import { executeModelProtocol, modelProtocolUsesVariable, resolveModelExecutionProfile } from './modelProtocol';
import { hasProtocolMediaFileFields, prepareProtocolMediaFileRequest } from './modelProtocolMediaFiles';
import type { ModelProtocolVariables } from './modelProtocolTypes';
import { assertConfiguredImageReferences, assertModelCapabilityProtocol, resolveConfiguredImageParameters, resolveConfiguredImageBackground, resolveConfiguredImageQuality } from './modelCapabilityValidation';
import { getProviderDefinition, resolveCccGeminiImageExecutionProfile, resolveKlingModelContract } from './providerCatalogService';
import { getProviderPolicy } from './providerPolicies';
import { resolveBuiltInImageRequestContract, validateBuiltInImageResponse } from './imageRequestContracts';
import { buildGoogleImageParts, resolveImageTemplateDimensions } from './imageModelTemplates';
import { GOOGLE_NANO_BANANA_3_LAYER_MODE } from './providers/googleModelManifest';
import { enabledRelayLayer, relayLayerMode, relayLayerModel } from './imageLayerModels';
import { prepareBeatApiReferences } from './providers/sandAssetUpload';
import { assertBeatapiBuiltInBaseUrl, assertBeatapiImageReferences } from './providers/beatapiModelManifest';
import { assertImagineArtImageUrls } from './providers/imagineartModelManifest';
import { assertNextRouterInlineImage, nextRouterImageProfile, nextRouterImageSizeVariables, resolveNextRouterImageContract } from './providers/nextRouterImage';
import { assertToapisImageInput, resolveToapisImageModelContract, toapisImageReferences } from './providers/toapisModelManifest';
import { assertLibapiImageInput, libapiImageExecutionProfile, libapiImageVariables, usesLibapiModelProtocol } from './providers/libapiModelManifest';
import { RELAYON_IMAGE_REFERENCE_LIMIT, relayonImageVariables, resolveRelayonImageExecutionProfile, resolveRelayonImageModelContract, usesRelayonImageFileUpload, usesRelayonModelProtocol } from './providers/relayonModelManifest';
import { resolveRelayonImageBaseUrl } from './relayonProviderGroups';
import { aigcsiImageExecutionProfile, usesAigcsiModelProtocol } from './providers/aigcsiModelManifest';
import {
  assertMetasoBaseUrl, METASO_H3_IMAGE, METASO_IMAGE_PROMPT_LIMIT, METASO_IMAGE_REFERENCE_LIMIT,
  METASO_IMAGE_REQUEST_BODY_LIMIT,
} from './providers/metasoModelManifest';
import { imageSizeRequiresFixedRatio, resolveImageOutputsPerJob, resolveImageExecutionCapability } from './mediaModelCapabilities';
import { DREAMINA_IMAGE_RATIOS } from './dreaminaModels';
import { compileVideoReferencePrompt } from './referencePrompt';
import { isNativeVideoSubmissionGuard } from './nativeMedia/nativeVideoSubmission';
import { isNativeCharacterImageSubmissionGuard, runNativeCharacterImageTask } from '../nativeCharacterImageTask';
import { isCharacterImageTaskContext } from '../characterImageTaskContext';
import { uploadMinimaxImageReference, resolveMediaReferenceUrl } from '../uploadService';
import { createMediaDataUrlBudget } from '../fileService';
import { parseRasterImageDimensions } from '../rasterImageDimensions';
import { assertImageOutputInput, resolveConfiguredImageOutput, resolveImageOutputCapability } from './imageOutputParameters';
import { isOpenAIPaintMaskContract } from './characterImageMask';
import { assertImagePromptLength, imagePromptCharacterCount, imagePromptCharacterLimit, ImagePromptOverflowError } from './imagePromptLimits';
import {
  MINIMAX_IMAGE_PROMPT_LIMIT, MINIMAX_IMAGE_REFERENCE_LIMIT, resolveMinimaxBaseUrl,
  resolveMinimaxImageExecutionProfile, usesMinimaxImageModelProtocol,
} from './providers/minimaxModelManifest';
import { mapReferenceImagesInOrder } from './referenceImageUpload';

const RELAYON_FILE_IMAGE_BUDGET = {
  maxImages: RELAYON_IMAGE_REFERENCE_LIMIT,
  maxImageBytes: 20 * 1024 * 1024,
  maxTotalBytes: 48 * 1024 * 1024,
};

function hasReferenceImageFile(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  if ('$file' in value && modelProtocolUsesVariable(JSON.stringify(value.$file) ?? '', 'imageUrls')) {
    return true;
  }
  return Object.values(value).some(hasReferenceImageFile);
}

async function prepareCustomImageFileVariables(
  protocol: NormalizedModelExecutionProtocol,
  variables: ModelProtocolVariables,
  sources: string[],
  connectionId: string,
  signal?: AbortSignal,
): Promise<ModelProtocolVariables> {
  // 本地图片可由连接图床生成 HTTPS 链接；纯 HTTP 的旧地址沿用 imageUrls，不占 referenceUrls 的位置。
  const urlCandidates = sources.filter((url) => !isRemoteMediaUrl(url) || /^https:\/\//i.test(url));
  const prepared = await prepareProtocolMediaFileRequest(protocol, {
    ...variables, referenceUrls: urlCandidates.length ? urlCandidates : undefined,
  }, { signal });
  const ordinary = sources.filter((url) => !prepared.fileOnlySources.has(url));
  const resolved = await resolveImageUrlArray(ordinary, connectionId, signal);
  const resolvedUrls = new Map(ordinary.map((url, index) => [url, resolved[index]]));
  const imageUrls = sources.map((url) => resolvedUrls.get(url) ?? url);
  const referenceUrls = urlCandidates.flatMap((url) => {
    const resolvedUrl = resolvedUrls.get(url);
    // 仅文件字段用到的素材保留原位置，让后续 URL 的下标和条件判断与准备时一致。
    if (resolvedUrl === undefined) return [url];
    return /^https:\/\//i.test(resolvedUrl) && isRemoteMediaUrl(resolvedUrl) ? [resolvedUrl] : [];
  });
  return { ...prepared.variables, imageUrls, inlineReferences: undefined,
    referenceUrls: referenceUrls.length ? referenceUrls : undefined };
}

export async function generateImage(
  params: AIImageGenParams,
  signal?: AbortSignal,
  beforeSubmit?: () => void | Promise<void>,
): Promise<ImageGenerationResult> {
  if (useAppStore.getState().projectExecutionContext?.modelGeneration !== 1 && !params.collectCandidates && !params.workflowId
    && resolveImageOutputsPerJob(params.model, params.provider, useAppStore.getState().config) > 1) {
    throw new Error('所选模型一次返回多张候选图，请在图片节点或对话中生成');
  }
  const minCount = params.workflowId ? 1 : resolveImageExecutionCapability(params.model, params.provider,
    useAppStore.getState().config)?.minBatchCount ?? 1;
  const batch = await generateImagesBatch(params, minCount, signal, beforeSubmit);
  const result = batch.results[0];
  if (!result) throw new Error('图片生成返回结果为空');
  return { ...result,
    ...(batch.taskReceipt ? { taskReceipt: batch.taskReceipt } : {}),
    ...((batch.expectedOutputCount ?? 1) > 1 ? {
      expectedOutputCount: batch.expectedOutputCount ?? minCount,
      ...(batch.results.length > 1 ? { additionalResults: batch.results.slice(1) } : {}),
    } : {}),
  };
}

function singleResult(result: ImageGenerationResult): BatchImageResult {
  return { requestedCount: 1, results: [result], failedCount: 0,
    ...(result.mediaDownloadAccess ? { mediaDownloadAccess: result.mediaDownloadAccess } : {}) };
}

function retainStandardImageDelivery(batch: BatchImageResult, connectionId: string, baseUrl: string, nodeId: string | undefined, projectId: string | null): BatchImageResult {
  // 仅用于下方实际采用 Bearer 的标准图片执行器，不推断其他厂商鉴权。
  const access = createMediaDownloadAccess(connectionId, baseUrl, { type: 'bearer' });
  const urls = retainCompletedMediaResults(batch.results.map((result) => result.url), access, nodeId, 'image', batch.requestedCount, batch.taskReceipt, projectId);
  return { ...batch, mediaDownloadAccess: access,
    ...(urls.taskReceipt ? { taskReceipt: urls.taskReceipt, allTasksSettled: batch.allTasksSettled ?? true } : {}),
    results: batch.results.map((result) => ({ ...result, mediaDownloadAccess: access,
      ...(urls.taskReceipt ? { taskReceipt: urls.taskReceipt } : {}) })) };
}

function mergeImageUrls(primary: string[], extra: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const url of [...primary, ...extra]) {
    const u = (url || '').trim();
    if (!u || seen.has(u)) continue;
    seen.add(u);
    out.push(u);
  }
  return out;
}

async function resolveMetasoImageReferences(urls: string[], prompt: string, signal?: AbortSignal): Promise<string[]> {
  if (urls.length > METASO_IMAGE_REFERENCE_LIMIT) {
    throw new Error(`秘塔 MiniMax-H3-Image 最多支持 ${METASO_IMAGE_REFERENCE_LIMIT} 张参考图`);
  }
  if (!urls.length) return [];
  const isHosted = urls.map((url) => {
    if (/^https?:\/\//i.test(url)) {
      const parsed = new URL(url);
      if (!parsed.username && !parsed.password) return isRemoteMediaUrl(url);
    } else if (isLocalMediaUrl(url)) return false;
    throw new Error('秘塔参考图须为本机图片或无账号密码的 HTTP(S) 公网图片');
  });
  // 预留固定字段、数组与 Data URL 前缀，按 Base64 4/3 开销限制本机转换的用量。
  const encoder = new TextEncoder();
  const metadataBytes = 4096 + encoder.encode(JSON.stringify(prompt)).byteLength;
  const hostedBytes = urls.reduce((sum, url, index) =>
    sum + (isHosted[index] ? encoder.encode(JSON.stringify(url)).byteLength : 0), 0);
  const inlineBudget = Math.floor((METASO_IMAGE_REQUEST_BODY_LIMIT - metadataBytes - hostedBytes) / 4) * 3;
  if (inlineBudget < 0) throw new Error('秘塔生图请求体不能超过 64 MiB');
  const localImages = await resolveImageDataUrlArray(urls.filter((_, index) => !isHosted[index]), signal, {
    maxImageBytes: 30 * 1024 * 1024,
    maxTotalBytes: inlineBudget,
  });
  let encodedBytes = 0;
  for (const image of localImages) {
    const prefix = /^data:image\/(?:png|jpe?g|webp);base64,/i.exec(image)?.[0];
    const body = prefix ? image.slice(prefix.length) : '';
    if (!body || /[^a-z\d+/=]/i.test(body)) throw new Error('秘塔本机参考图须为 PNG、JPEG 或 WebP 图片');
    // 只解码约 1 MiB 的文件头检查常见图片尺寸，复杂文件仍由秘塔服务端校验。
    const headerBase64Length = 4 * Math.ceil(1024 * 1024 / 3);
    const header = Uint8Array.from(atob(body.slice(0, headerBase64Length)), (character) => character.charCodeAt(0));
    const dimensions = parseRasterImageDimensions(header);
    if (dimensions) {
      const { width, height } = dimensions;
      if (Math.min(width, height) < 256 || Math.max(width, height) > 5760 || width / height < 0.4 || width / height > 2.5) {
        throw new Error('秘塔参考图的宽高须为 256–5760 像素，宽高比须为 0.4–2.5');
      }
    }
    encodedBytes += image.length;
  }
  if (metadataBytes + hostedBytes + encodedBytes > METASO_IMAGE_REQUEST_BODY_LIMIT) {
    throw new Error('秘塔生图请求体不能超过 64 MiB');
  }
  let localIndex = 0;
  return urls.map((url, index) => isHosted[index] ? url : localImages[localIndex++]);
}

/**
 * 参考图前缀说明。
 * styleAsFirst=true 时图片1 为项目风格母图（只迁风格）；其余为内容参考。
 */
function enrichPromptWithReferenceHints(
  prompt: string,
  totalRefCount: number,
  styleAsFirst: boolean,
  aspectRatio: string,
  imageLabel: (ordinal: number) => string = (ordinal) => `图片${ordinal}`,
): string {
  if (totalRefCount <= 0) return prompt;
  const lines: string[] = [];
  if (styleAsFirst) {
    lines.push(
      `【项目风格母图】${imageLabel(1)} 为当前项目统一风格参考。`,
      '请严格遵循其画风、色彩、材质、光影与整体气质；不要复制母图中的具体人物、场景或构图，只迁移视觉风格。',
    );
    if (totalRefCount > 1) {
      lines.push(
        `【内容参考图】${imageLabel(2)}…${imageLabel(totalRefCount)} 为角色/场景等内容参考，请保持主体与设定一致，风格仍服从母图。`,
      );
    }
  } else {
    lines.push(
      `【参考图输入】本次请求附带 ${totalRefCount} 张参考图（按顺序为 ${imageLabel(1)}…${imageLabel(totalRefCount)}）。`,
      '请依据参考图和本轮提示词进行图生/参考编辑，保持需要延续的主体、风格与细节。',
    );
  }
  lines.push('', prompt);
  const ratio = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(aspectRatio);
  if (ratio && Number(ratio[1]) > 0 && Number(ratio[2]) > 0) {
    const orientation = Number(ratio[1]) > Number(ratio[2]) ? '横屏'
      : Number(ratio[1]) < Number(ratio[2]) ? '竖屏' : '正方形';
    lines.push('', `【输出画幅】本次界面选择为 ${aspectRatio}（${orientation}，宽:高），以此作为最终输出比例。请按目标画幅重新构图，不继承参考图或旧图的宽高比。`);
  }
  return lines.join('\n');
}

const klingImageLabel = (ordinal: number) => `@image${ordinal}`;
const metasoImageLabel = (ordinal: number) => `<Picture ${ordinal}>`;

function renderOrderedImageMentions(segments: PromptMediaSegment[], imageUrls: readonly string[],
  imageLabel: (ordinal: number) => string): string {
  return segments.map((segment) => {
    if (typeof segment === 'string') return segment;
    // 素材转换保留此处顺序，编号与请求中的图片位置一致。
    const index = imageUrls.indexOf(segment.reference.url.trim());
    if (index < 0) throw new Error('引用素材未进入图片请求，请重新选择素材');
    const label = imageLabel(index + 1);
    const name = segment.character?.name.replace(/[\r\n\t]+/g, ' ').trim();
    return name ? `${name}〔${label}〕` : label;
  }).join('');
}

/** 当前项目启用的风格母图 URL */
function getProjectStyleMasterUrl(): string | null {
  const { currentProjectId, projects } = useAppStore.getState();
  const project = projects.find((p) => p.id === currentProjectId);
  return getEnabledProjectStyleReferenceUrl(project?.settings);
}

function characterImageConnection(model: string, provider: string, config: AppConfig) {
  const general = provider === 'general'
    ? config.generalModels?.find((item) => item.id === model.replace(/^general\//, '') && item.category === 'image') : undefined;
  if (provider === 'general' && !general) return;
  const connectionId = general?.providerConfigId ?? provider;
  const connection = config.providers[connectionId];
  const definition = getProviderDefinition(connectionId, connection);
  const modelName = general?.modelId ?? extractModelName(model, provider);
  const baseUrl = connection?.baseUrl?.trim() || definition?.defaultBaseUrl || DEFAULT_BASE_URLS[provider];
  if (!connection?.apiKey?.trim() || !baseUrl) return;
  const selected = connection.selectedModels?.find((item) => item.id === modelName && item.category === 'image');
  const catalog = definition?.models?.find((item) => item.id === modelName && item.category === 'image');
  const legacyCustomConnection = general && definition?.id === 'custom-openai' ? connection : undefined;
  const profile = general?.executionProfile
    ?? (legacyCustomConnection ? selected?.executionProfile ?? legacyCustomConnection.imageProtocolDefault : undefined);
  const referenceMode = general?.imageReferenceRequestMode ?? selected?.imageReferenceRequestMode
    ?? legacyCustomConnection?.imageReferenceRequestModeDefault ?? catalog?.imageReferenceRequestMode;
  return { general, definition, modelName, baseUrl, profile, referenceMode };
}

function characterImageReferenceMode(route: NonNullable<ReturnType<typeof characterImageConnection>>): ImageReferenceRequestMode | undefined {
  if (route.referenceMode) return route.referenceMode;
  if (!route.general || route.definition?.id !== 'custom-openai') return undefined;
  // 旧的同名 GPT Image 2 自定义连接可在工作台尝试标准图片编辑合同。
  if (route.modelName === 'gpt-image-2' || route.modelName === 'gpt-image-2-2026-04-21'
    || isOpenAIPaintMaskContract(route.baseUrl, route.modelName)) return 'edits-multipart';
  return undefined;
}

export function characterImageChannel(model: string, provider: string, config: AppConfig): 'standard' | 'midjourney' {
  const route = characterImageConnection(model, provider, config);
  if (route?.definition?.id === 'relayonapi' && resolveImageOutputsPerJob(model, provider, config) === 4) return 'midjourney';
  return 'standard';
}

export function supportsCharacterPaintMask(model: string, provider: string, config: AppConfig): boolean {
  const route = characterImageConnection(model, provider, config);
  if (!route?.general || route.definition?.id !== 'custom-openai' || !isOpenAIPaintMaskContract(route.baseUrl, route.modelName)) return false;
  return (!route.profile || route.profile.preset === 'openai-image' || route.profile.preset === 'openai-gpt-image')
    && characterImageReferenceMode(route) === 'edits-multipart';
}

/** 从当前真实连接重建候选查询合同；恢复记录本身不能提供请求路径或请求体。 */
export function characterImageRecoveryProtocols(modelId: string, connectionId: string, modelRef?: string): NormalizedModelExecutionProtocol[] {
  const config = useAppStore.getState().config, connection = config.providers[connectionId];
  if (!connection) return [];
  const definition = getProviderDefinition(connectionId, connection);
  const selected = connection.selectedModels?.find((item) => item.id === modelId && item.category === 'image');
  const catalog = definition?.models?.find((item) => item.id === modelId && item.category === 'image');
  const generals = config.generalModels?.filter((item) => item.providerConfigId === connectionId && item.modelId === modelId && item.category === 'image'
    && (!modelRef?.startsWith('general/') || `general/${item.id}` === modelRef)) ?? [];
  const sources = modelRef?.startsWith('general/') && generals.some((item) => item.executionProfile)
    ? generals.map((item) => item.executionProfile)
    : [selected?.executionProfile, catalog?.executionProfile, connection.imageProtocolDefault, undefined];
  const profiles: Array<ModelExecutionProfile | undefined> = [...sources];
  const add = (resolve: () => ModelExecutionProfile | undefined) => {
    try { profiles.push(resolve()); } catch { /* 不适用于当前型号的候选不能替换原查询合同。 */ }
  };
  for (const source of sources) {
    if (definition?.id === 'cccapi') add(() => resolveCccGeminiImageExecutionProfile(modelId, source));
    if (definition?.id === 'toapis') add(() => resolveToapisImageModelContract(modelId, source, selected?.imageCapability)?.executionProfile);
    if (definition?.id === 'relayonapi') {
      for (const count of [0, 1]) add(() => resolveRelayonImageExecutionProfile(modelId,
        resolveRelayonImageModelContract(modelId, source, selected?.imageCapability)?.executionProfile ?? source, count));
    }
    if (definition?.id === 'libapi' && usesLibapiModelProtocol(modelId, source)) {
      for (const count of [0, 1]) add(() => libapiImageExecutionProfile(modelId, count));
    }
    if (definition?.id === 'aigc-si' && usesAigcsiModelProtocol(modelId, source)) {
      for (const count of [0, 1]) add(() => aigcsiImageExecutionProfile(count));
    }
  }
  return profiles.flatMap((profile) => {
    try { const protocol = resolveModelExecutionProfile(profile); return protocol?.mode === 'async' ? [protocol] : []; }
    catch { return []; }
  });
}

/** 模型能力约束与图片节点一致；角色任务目的地由受信执行上下文校验。 */
export function supportsCharacterImageModel(
  model: string, provider: string, config: AppConfig = useAppStore.getState().config, referenceCount = 0,
): boolean {
  const capability = resolveImageExecutionCapability(model, provider, config);
  if (referenceCount > 0 && (capability?.supportsImageReference === false
    || (capability?.maxImageReferences !== undefined && referenceCount > capability.maxImageReferences))) return false;
  return characterImageChannel(model, provider, config) !== 'midjourney' || referenceCount <= 1;
}

export async function inspectImagePromptLength(
  params: AIImageGenParams, inputCharacters = imagePromptCharacterCount(params.prompt), signal?: AbortSignal,
): Promise<ImagePromptOverflowError | undefined> {
  signal?.throwIfAborted();
  if (params.workflowId) return;
  const generalModel = params.provider === 'general' ? resolveGeneralModel(params.model) : undefined;
  const modelId = generalModel?.modelId ?? extractModelName(params.model, params.provider);
  const connectionId = generalModel?.providerConfigId ?? params.provider;
  const state = useAppStore.getState();
  const definition = getProviderDefinition(connectionId, state.config.providers[connectionId]);
  const limit = definition?.id === 'metaso' && modelId === METASO_H3_IMAGE ? METASO_IMAGE_PROMPT_LIMIT
    : imagePromptCharacterLimit(modelId, generalModel?.executionProfile?.preset, definition?.id,
    resolveImageExecutionCapability(params.model, params.provider, state.config));
  if (limit === undefined && definition?.id !== 'minimax') return;
  const prepared = await runImageBatch(params, 1, signal, undefined, true);
  signal?.throwIfAborted();
  if (prepared.limit !== undefined && imagePromptCharacterCount(prepared.prompt) > prepared.limit) {
    return new ImagePromptOverflowError(prepared.modelName, prepared.prompt, prepared.limit, inputCharacters);
  }
}

export async function generateImagesBatch(
  params: AIImageGenParams,
  count: number,
  signal?: AbortSignal,
  beforeSubmit?: () => void | Promise<void>,
): Promise<BatchImageResult> {
  return runImageBatch(params, count, signal, beforeSubmit);
}

interface PreparedImagePrompt {
  prompt: string;
  modelName: string;
  limit: number | undefined;
}

async function runImageBatch(params: AIImageGenParams, count: number, signal: AbortSignal | undefined,
  beforeSubmit: (() => void | Promise<void>) | undefined, inspectOnly: true): Promise<PreparedImagePrompt>;
async function runImageBatch(params: AIImageGenParams, count: number, signal?: AbortSignal,
  beforeSubmit?: () => void | Promise<void>, inspectOnly?: false): Promise<BatchImageResult>;
async function runImageBatch(
  params: AIImageGenParams, count: number, signal?: AbortSignal,
  beforeSubmit?: () => void | Promise<void>, inspectOnly = false,
): Promise<BatchImageResult | PreparedImagePrompt> {
  const requestedCount = Math.min(MAX_IMAGE_BATCH_COUNT, Math.max(1, Math.floor(count)));
  const { model, provider } = params;

  const characterWorkbench = params.characterWorkbench;
  const characterContext = isCharacterImageTaskContext(beforeSubmit);
  const standaloneCandidate = characterContext && !characterWorkbench && !params.nodeId;
  const characterGuard = isNativeCharacterImageSubmissionGuard(beforeSubmit) ? beforeSubmit : undefined;
  if (characterWorkbench && (!characterContext || params.nodeId)) {
    throw new Error('角色图片生成缺少受信角色任务目的地');
  }
  if (!inspectOnly && useAppStore.getState().projectExecutionContext?.modelGeneration === 1 && characterWorkbench !== 'global') {
    if (!isNativeVideoSubmissionGuard(beforeSubmit) && !(characterWorkbench && characterContext) && !standaloneCandidate) {
      throw new Error('此原生图片模型或批量合同没有可耐久续查的完整回执，未提交请求');
    }
  }
  let rawPrompt = params.prompt;
  const rawWorkflowPrompt = rawPrompt;
  let imageSize = params.imageSize ?? '2K';
  let aspectRatio = params.aspectRatio ?? '1:1';

  const generalModel = provider === 'general' ? resolveGeneralModel(model) : undefined;
  if (provider === 'general' && !generalModel) {
    throw new Error('未找到该通用模型配置\n请在「设置 → API Key」中检查');
  }
  const state = useAppStore.getState();
  const config = state.config;
  const connectionId = generalModel?.providerConfigId ?? provider;
  const providerConfig = config.providers[connectionId];
  if (!params.workflowId) assertProviderAvailableForSubmission(connectionId, providerConfig);
  const characterRoute = characterWorkbench || standaloneCandidate ? characterImageConnection(model, provider, config) : undefined;
  const characterMidjourney = !!characterWorkbench && characterImageChannel(model, provider, config) === 'midjourney';
  if (params.characterPaintMask && (!characterRoute || !supportsCharacterPaintMask(model, provider, config)
    || params.image_urls?.length !== 1 || params.workflowId)) {
    throw new Error('所选连接不支持画笔蒙版，或未选择一张有效底图');
  }
  if (characterMidjourney && requestedCount !== 1) throw new Error('角色工作台每次提交一个 Midjourney 作业');
  const submissionProjectId = state.currentProjectId;
  const modelName = generalModel?.modelId ?? extractModelName(model, provider);
  const providerDefinition = getProviderDefinition(connectionId, providerConfig);
  const relay = !params.workflowId && !generalModel ? relayLayerMode(modelName) : undefined;
  if (relay && (!enabledRelayLayer(relay, providerDefinition?.id, providerConfig)
    || !params.nodeId || requestedCount !== 1 || characterContext || characterWorkbench)) {
    throw new Error(t('分层连接或型号不可用，请重新选择'));
  }
  const relayModel = relay && relayLayerModel(relay);
  const assertRelayCurrent = () => {
    if (useAppStore.getState().config.providers[connectionId] !== providerConfig) throw new Error(t('分层连接或型号不可用，请重新选择'));
  };
  if (!params.workflowId && providerDefinition?.id === 'beatapi') {
    assertBeatapiBuiltInBaseUrl(modelName, providerConfig?.baseUrl || providerDefinition.defaultBaseUrl);
  }
  const usesGoogleLayers = !params.workflowId && providerDefinition?.id === 'google' && modelName === GOOGLE_NANO_BANANA_3_LAYER_MODE;
  const isLibapi = !params.workflowId && providerDefinition?.id === 'libapi';
  const isVolcengine = !params.workflowId && providerDefinition?.id === 'volcengine';
  const referencesUseRequestFiles = !params.workflowId
    && getProviderPolicy(providerDefinition?.id).referenceTransport === 'request-files';
  if (providerDefinition?.id === 'cccapi' && !providerConfig?.apiKey?.trim()) {
    const group = providerConfig?.cccGroup ? `「${providerConfig.cccGroup}」分组` : '连接';
    throw new Error(`未配置 CCC API ${group}的 API Key\n请在「设置 → API Key」中配置对应连接`);
  }
  const catalogModel = providerDefinition?.models?.find((item) => item.id === modelName);
  const selectedModel = providerConfig?.selectedModels?.find((item) => item.id === modelName);
  const usesMetasoImage = !params.workflowId && providerDefinition?.id === 'metaso' && modelName === METASO_H3_IMAGE;
  const assertMetasoConnection = () => {
    if (useAppStore.getState().config.providers[connectionId] !== providerConfig) {
      throw new Error('秘塔连接在准备参考图期间已变化，请重新生成');
    }
    assertMetasoBaseUrl(providerConfig?.baseUrl);
  };
  if (usesMetasoImage) {
    assertMetasoConnection();
    if (!inspectOnly && !providerConfig?.apiKey?.trim()) throw new Error('请在「设置 → API Key」中填写秘塔 API Key');
  }
  const isMinimaxImage = !params.workflowId && providerDefinition?.id === 'minimax' && catalogModel?.category === 'image';
  const minimaxProfile = isMinimaxImage ? resolveMinimaxImageExecutionProfile(modelName,
    generalModel?.executionProfile ?? selectedModel?.executionProfile, 1) : undefined;
  const toapisContract = providerDefinition?.id === 'toapis' && !params.workflowId
    ? resolveToapisImageModelContract(modelName, generalModel?.executionProfile, generalModel?.imageCapability)
    : undefined;
  const relayonContract = providerDefinition?.id === 'relayonapi' && !params.workflowId
    ? resolveRelayonImageModelContract(modelName, generalModel?.executionProfile ?? selectedModel?.executionProfile,
      generalModel?.imageCapability ?? selectedModel?.imageCapability)
    : undefined;
  const nextRouterContract = !params.workflowId && providerDefinition?.id === 'next-router'
    ? resolveNextRouterImageContract(modelName, generalModel?.executionProfile ?? selectedModel?.executionProfile,
      generalModel?.imageCapability ?? selectedModel?.imageCapability)
    : undefined;
  const isCccImage = !params.workflowId && providerDefinition?.id === 'cccapi';
  const isKlingImage = !params.workflowId && providerDefinition?.id === 'kling';
  const cccExecutionProfile = isCccImage ? resolveCccGeminiImageExecutionProfile(
    modelName, generalModel?.executionProfile ?? selectedModel?.executionProfile,
  ) : undefined;
  const effectiveProfile = relayModel?.executionProfile ?? (usesMetasoImage ? catalogModel?.executionProfile : undefined)
    ?? cccExecutionProfile ?? minimaxProfile ?? toapisContract?.executionProfile
    ?? relayonContract?.executionProfile ?? nextRouterContract?.executionProfile ?? characterRoute?.profile ?? generalModel?.executionProfile
    ?? (isKlingImage ? selectedModel?.executionProfile ?? catalogModel?.executionProfile : undefined);
  if (isCccImage && /^(?:gemini-.*image|nano-banana)/i.test(modelName)
    && (!effectiveProfile || effectiveProfile.preset === 'openai-image' || effectiveProfile.preset === 'openai-gpt-image')) {
    throw new Error('此 CCC Gemini／香蕉图片型号尚未适配原生调用协议，请配置该模型的调用协议后再试');
  }
  // 直连节点仍绑定原连接；只为已配置协议构造本轮执行描述，不写入或迁移用户配置。
  const declarativeModel: GeneralModelConfig | undefined = generalModel ?? (relayModel || nextRouterContract || isCccImage || isKlingImage && effectiveProfile
    || !params.workflowId && providerDefinition?.id === 'relayonapi' && effectiveProfile
    || (isMinimaxImage || usesMetasoImage) && effectiveProfile ? {
    id: modelName, modelId: modelName, name: selectedModel?.name ?? catalogModel?.name ?? modelName,
    category: 'image', providerConfigId: connectionId,
  } : undefined);
  const parameterCapability = params.workflowId ? undefined : usesMetasoImage ? catalogModel?.imageCapability
    : resolveImageExecutionCapability(model, provider, config);
  const imageOutput = resolveConfiguredImageOutput(parameterCapability, params);
  const outputCapability = resolveImageOutputCapability(parameterCapability, imageOutput.imageOutputFormat);
  const klingContract = isKlingImage ? resolveKlingModelContract(modelName, effectiveProfile) : undefined;
  const styleMasterUrl = characterWorkbench || standaloneCandidate || usesGoogleLayers || relay || klingContract?.acceptsProjectStyleImage === false ? null : getProjectStyleMasterUrl();
  // 先拒绝调用参数、连线及风格母图；@图片沿用原解析器，汇总后在上传/POST前再次校验。
  const textOnlyFormat = imageOutput.imageOutputFormat && parameterCapability?.textOnlyOutputFormats?.includes(imageOutput.imageOutputFormat);
  const hasAdditionalImage = textOnlyFormat && (styleMasterUrl
    || collectConnectedReferenceMedia(params.nodeId).references.some((reference) => reference.kind === 'image'));
  assertImageOutputInput(parameterCapability, imageOutput, { aspectRatio: params.aspectRatio,
    imageCount: (params.image_urls?.length ?? 0) + (hasAdditionalImage ? 1 : 0), hasMask: Boolean(params.characterPaintMask) });
  const imageQuality = resolveConfiguredImageQuality(parameterCapability, params.imageQuality);
  const imageBackground = resolveConfiguredImageBackground(parameterCapability, params.imageBackground);
  if (!params.workflowId && provider === 'dreamina' && params.aspectRatio !== undefined
    && !DREAMINA_IMAGE_RATIOS.some((ratio) => ratio === params.aspectRatio)) {
    throw new Error(`即梦图片模型不支持比例 ${params.aspectRatio}，可选：${DREAMINA_IMAGE_RATIOS.join('、')}`);
  }
  // 已确认的内置合同优先，未知模型、自定义连接与工作流保持自己的协议。
  const builtInContract = params.workflowId ? undefined
    : resolveBuiltInImageRequestContract(providerDefinition, modelName, imageSize, aspectRatio, imageQuality, imageBackground, {
      profile: effectiveProfile,
      referenceMode: generalModel?.imageReferenceRequestMode ?? selectedModel?.imageReferenceRequestMode,
      imageOutputFormat: imageOutput.imageOutputFormat,
    });
  const standardContract = builtInContract?.kind === 'standard' ? builtInContract : undefined;
  const usesConfiguredCapabilities = !builtInContract || standardContract?.useConfiguredCapabilities === true;
  const declaredCapability = !params.workflowId && usesConfiguredCapabilities
    ? usesMetasoImage ? catalogModel?.imageCapability
    : toapisContract?.imageCapability ?? relayonContract?.imageCapability ?? nextRouterContract?.imageCapability ?? generalModel?.imageCapability
      ?? (isCccImage ? selectedModel?.imageCapability : undefined) : undefined;
  const configuredCapability = !params.workflowId && usesConfiguredCapabilities ? outputCapability ?? declaredCapability : undefined;
  if (usesConfiguredCapabilities && generalModel) {
    // 显式声明仍接受完整协议校验；目录派生的布局/选项不冒充用户对全部协议字段的承诺。
    assertModelCapabilityProtocol({ id: generalModel.modelId, name: generalModel.name, category: 'image',
      provider: connectionId, executionProfile: effectiveProfile,
      imageReferenceRequestMode: generalModel.imageReferenceRequestMode, imageCapability: declaredCapability });
  }
  if (configuredCapability && (relay || generalModel || nextRouterContract || isMinimaxImage || isKlingImage || usesMetasoImage)) {
    ({ imageSize, aspectRatio } = resolveConfiguredImageParameters(configuredCapability,
      { imageSize: params.imageSize, aspectRatio: params.aspectRatio, imageQuality, imageBackground, count: inspectOnly ? configuredCapability.minBatchCount ?? 1 : requestedCount }));
    if (aspectRatio === 'auto' && nextRouterContract?.autoRatioResolution
      && imageSizeRequiresFixedRatio(nextRouterContract.autoRatioResolution, imageSize)) {
      aspectRatio = '1:1';
    }
  }
  const executionProfile = builtInContract ? undefined : effectiveProfile;
  const usesMinimaxImageProtocol = isMinimaxImage && usesMinimaxImageModelProtocol(modelName, executionProfile);
  if (usesMinimaxImageProtocol) resolveMinimaxBaseUrl(providerConfig?.baseUrl);
  const usesLibapiProtocol = isLibapi && usesLibapiModelProtocol(modelName, executionProfile);
  const usesRelayonProtocol = providerDefinition?.id === 'relayonapi'
    && usesRelayonModelProtocol(modelName, executionProfile);
  const usesRelayonImageFiles = providerDefinition?.id === 'relayonapi'
    && usesRelayonImageFileUpload(modelName, executionProfile);
  const outputsPerJob = !params.workflowId
    ? resolveImageOutputsPerJob(model, provider, config) : 1;
  const usesKlingProtocol = klingContract?.category === 'image';
  const imageOutputCountRange = klingContract?.imageCapability?.outputCountRange ?? configuredCapability?.outputCountRange;
  const usesAigcsiProtocol = providerDefinition?.id === 'aigc-si'
    && usesAigcsiModelProtocol(modelName, executionProfile);
  const usesStandardImageRequest = !executionProfile
    || executionProfile.preset === 'openai-image'
    || executionProfile.preset === 'openai-gpt-image';
  const imageReferenceRequestMode = standardContract ? standardContract.imageReferenceRequestMode
    : builtInContract ? undefined
    : characterRoute && usesStandardImageRequest ? characterImageReferenceMode(characterRoute)
    : generalModel?.imageReferenceRequestMode
      ?? (executionProfile?.preset === 'custom' && !usesRelayonProtocol ? undefined
        : selectedModel?.imageReferenceRequestMode
          ?? catalogModel?.imageReferenceRequestMode);
  const customProtocol = executionProfile?.preset === 'custom'
    ? resolveModelExecutionProfile(executionProfile)
    : undefined;
  const usesGoogleImageParts = !!customProtocol && modelProtocolUsesVariable(JSON.stringify(customProtocol.submit), 'googleImageParts');
  const usesCustomInlineReferences = !!customProtocol && modelProtocolUsesVariable(JSON.stringify(customProtocol.submit), 'inlineReferences');
  const usesImageDataUrls = !params.workflowId
    && (relay?.channel === 'grsai' || provider === 'muse' || characterMidjourney || usesKlingProtocol || usesGoogleImageParts || usesCustomInlineReferences || usesAigcsiProtocol || usesRelayonProtocol || builtInContract?.kind === 'protocol' && builtInContract.referenceInput === 'data-url'
      || imageReferenceRequestMode === 'generation-json-image-data-urls');
  const usesImageMultipart = !params.workflowId
    && usesStandardImageRequest
    && imageReferenceRequestMode === 'edits-multipart';
  const usesCustomImageFiles = customProtocol?.submit.bodyEncoding === 'multipart'
    && hasReferenceImageFile(customProtocol.submit.body);
  const customFileProtocol = generalModel && !params.workflowId && (!providerDefinition || providerDefinition.id === 'custom-openai')
    && customProtocol && hasProtocolMediaFileFields(customProtocol) ? customProtocol : undefined;

  const selectedWorkflow = params.workflowId ? useAppStore.getState().workflows.find((item) => item.id === params.workflowId) : undefined;
  const isComfyWorkflow = Boolean(params.workflowId && (!selectedWorkflow?.adapterType || selectedWorkflow.adapterType === 'comfyui'));
  const isRunningHub = params.workflowId ? isRunningHubWorkflow(selectedWorkflow) : provider === 'runninghub';
  if (isRunningHubWorkflow(selectedWorkflow)) rawPrompt = splitRunningHubPrompt(rawWorkflowPrompt).prompt;
  const cameraSettings = useAppStore.getState().nodes.find((node) => node.id === params.nodeId)?.data.cameraSettings;
  const comfyMedia = isComfyWorkflow
    ? await resolvePromptWithMediaRefs(rawPrompt, { cameraSettings, signal, includeScriptImages: true }) : undefined;
  const runninghubMedia = isRunningHub && !standaloneCandidate
    ? await resolvePromptWithMediaRefs(rawPrompt, { preserveBindings: true, cameraSettings, signal, includeScriptImages: true }) : undefined;
  const localMedia = runninghubMedia ?? comfyMedia;
  const { prompt: resolvedPrompt, imageUrls, segments: imageSegments } = characterWorkbench || standaloneCandidate
    ? { prompt: rawPrompt, imageUrls: [], segments: undefined }
    : localMedia
    ? { prompt: localMedia.prompt, imageUrls: getMediaReferenceUrls(localMedia.references, 'image', 'local'), segments: undefined }
    : await resolvePromptWithImageRefs(rawPrompt, {
      preferLocalImages: !!relay || usesImageMultipart || usesCustomImageFiles || usesImageDataUrls || usesMetasoImage || nextRouterContract?.inlineLocalImages
        || isVolcengine || referencesUseRequestFiles || providerDefinition?.id === 'toapis' || isLibapi || !!providerConfig?.imageHosting?.enabled,
      preserveBindings: usesKlingProtocol || usesMetasoImage, cameraSettings, signal, includeScriptImages: true,
    });
  if (signal?.aborted) throw new DOMException('请求已取消', 'AbortError');

  // 仅归一同一节点的来源别名；裸 URL 或其他节点仍可能明确需要未标注的原图。
  const canonicalImageReference = (reference: MediaReference): MediaReference => {
    if (reference.kind !== 'image' || !reference.sourceNodeId) return reference;
    const local = runninghubMedia?.references.find((candidate) => candidate.kind === 'image'
      && candidate.sourceNodeId === reference.sourceNodeId
      && (candidate.sourceUrl === reference.url
        || useAppStore.getState().nodes.find((node) => node.id === candidate.sourceNodeId)?.data.imageUrl === reference.url));
    return local ? { ...reference, url: local.url } : reference;
  };
  // 合并调用方传入的 image_urls 与从 prompt 中解析出的 imageUrls
  let contentImageUrls = isComfyWorkflow
    ? mergeImageUrls(imageUrls, params.image_urls ?? [])
    : mergeImageUrls(params.image_urls ?? [], imageUrls);

  // 项目风格母图：自动插到最前，无需用户每次 @
  let allImageUrls = contentImageUrls;
  let styleAsFirst = false;
  if (styleMasterUrl && !isComfyWorkflow && (klingContract?.acceptsProjectStyleImage !== true
    || contentImageUrls.length < (klingContract.imageCapability?.maxImageReferences ?? 0))) {
    contentImageUrls = contentImageUrls.filter((u) => u !== styleMasterUrl);
    allImageUrls = mergeImageUrls([styleMasterUrl], contentImageUrls);
    styleAsFirst = true;
  }
  if (!params.workflowId && providerDefinition?.id === 'beatapi') assertBeatapiImageReferences(modelName, allImageUrls);

  const referenceMedia = runninghubMedia ? mergeMediaReferences(
    allImageUrls.map((url): MediaReference => ({ kind: 'image', url, origin: 'connection', role: 'reference' })),
    mergeMediaReferences(runninghubMedia.references, collectConnectedReferenceMedia(params.nodeId).references.map(canonicalImageReference)),
  ) : undefined;
  if (referenceMedia) allImageUrls = getMediaReferenceUrls(referenceMedia, 'image', 'local');
  const styleImageCount = styleAsFirst ? 1 : 0;
  const hasContentImages = allImageUrls.length > styleImageCount;
  const imageLabel = usesKlingProtocol ? klingImageLabel : usesMetasoImage ? metasoImageLabel : undefined;
  const boundPrompt = imageLabel && imageSegments ? renderOrderedImageMentions(imageSegments, allImageUrls, imageLabel) : resolvedPrompt;
  let prompt = characterWorkbench || standaloneCandidate ? resolvedPrompt : enrichPromptWithReferenceHints(
    runninghubMedia && referenceMedia ? compileVideoReferencePrompt(runninghubMedia, referenceMedia, { target: 'local' }) : boundPrompt,
    allImageUrls.length,
    styleAsFirst,
    aspectRatio,
    imageLabel,
  );
  if (!params.workflowId) prompt = resolveDualFaceSheetPrompt(prompt, hasContentImages);
  if (relay) {
    prompt = 'Decompose the input into separate full-size PNG layers, background first, then transparent foregrounds in stacking order. '
      + 'Preserve the original positions. Return individual images, not a collage.\n' + boundPrompt;
  }
  if (usesMinimaxImageProtocol || usesMetasoImage) prompt = prompt.trim();
  let limit = usesMinimaxImageProtocol ? MINIMAX_IMAGE_PROMPT_LIMIT
    : usesMetasoImage ? METASO_IMAGE_PROMPT_LIMIT
    : params.workflowId ? undefined : imagePromptCharacterLimit(modelName, executionProfile?.preset,
    providerDefinition?.id, parameterCapability, prompt);
  if (inspectOnly) return { prompt, modelName, limit };
  if (!params.workflowId) {
    if (limit !== undefined && params.imagePromptResolution) {
      if (params.imagePromptResolution.original !== prompt) throw new Error(t('画布或生成输入已变化，请重新生成'));
      prompt = usesMinimaxImageProtocol || usesMetasoImage ? params.imagePromptResolution.replacement.trim() : params.imagePromptResolution.replacement;
      if (!usesMinimaxImageProtocol && !usesMetasoImage) {
        limit = imagePromptCharacterLimit(modelName, executionProfile?.preset, providerDefinition?.id, parameterCapability, prompt);
      }
    }
    assertImagePromptLength(modelName, prompt, limit, imagePromptCharacterCount(params.prompt));
  }
  // 原生图片按显式模型能力校验，不用通用“多数模型前 10 项”的提示猜测其上限。
  if (!usesGoogleImageParts && !usesMinimaxImageProtocol) warnIfTooManyReferences({ image: allImageUrls.length });

  // Dreamina：CLI 端本地化图片，不走图床上传
  if (provider === 'dreamina') {
    if (!prompt.trim()) throw new Error('提示词不能为空');
    if (requestedCount > 1) throw new Error('即梦暂不支持批量生成，请将数量设为 1');
    return singleResult(await generateDreaminaImage({ prompt, model, imageSize, aspectRatio, imageUrls: allImageUrls, nodeId: params.nodeId, beforeSubmit }, signal));
  }


  // ComfyUI 工作流执行路径：参考图由 ComfyUI 自己的 /upload 收，不必先过图床
  if (params.workflowId) {
    if (requestedCount > 1) throw new Error('工作流暂不支持批量生成，请将数量设为 1');
    const workflow = useAppStore.getState().workflows.find((item) => item.id === params.workflowId);
    if (provider === 'workflow-api' && workflow?.adapterType !== 'workflow-api') throw new Error('请先配置并选择工作流 API');
    if (workflow?.adapterType === 'workflow-api') {
      const refs = mergeMediaReferences(collectPromptNodeMediaUrls(rawPrompt).references, collectConnectedReferenceMedia(params.nodeId).references);
      const workflowImages = mergeImageUrls(allImageUrls, getMediaReferenceUrls(refs, 'image', 'local'));
      const result = await executeWorkflowApiMedia({ workflowId: workflow.id, nodeId: params.nodeId, taskContext: params.workflowApiTaskContext,
        prompt: resolveDualFaceSheetPrompt(prompt, workflowImages.length > styleImageCount),
        inputs: parseWorkflowApiFields(params.workflowInputs, workflow.workflowApi), references: {
          image: workflowImages,
          video: getMediaReferenceUrls(refs, 'video', 'local'), audio: getMediaReferenceUrls(refs, 'audio', 'local'),
        }, beforeSubmit }, signal);
      return singleResult({ ...result, ...mapImageDimensions(imageSize, aspectRatio) });
    }
    if (isRunningHubWorkflow(workflow)) {
      const refs = referenceMedia ?? [];
      const outputs = await executeRunningHubWorkflow({ ...params, workflowId: params.workflowId, rawWorkflowPrompt,
        prompt: resolveDualFaceSheetPrompt(prompt, hasContentImages), kind: 'image', references: {
        image: allImageUrls,
        video: getMediaReferenceUrls(refs, 'video', 'local'), audio: getMediaReferenceUrls(refs, 'audio', 'local'),
      } }, signal, beforeSubmit);
      return singleResult({ url: outputs[0].url, runninghubOutputs: outputs, ...mapImageDimensions(imageSize, aspectRatio) });
    }
    const connected = collectConnectedReferenceMedia(params.nodeId).references;
    const refs = mergeMediaReferences(comfyMedia?.references ?? [], connected);
    let images = mergeImageUrls(allImageUrls, getMediaReferenceUrls(connected, 'image', 'local'));
    const comfyPrompt = resolveDualFaceSheetPrompt(resolvedPrompt, images.length > 0);
    if (styleMasterUrl) images = mergeImageUrls(images, [styleMasterUrl]);
    const styleHint = styleMasterUrl ? `\n【项目风格母图】图片${images.indexOf(styleMasterUrl) + 1} 只用于风格、色彩和光影参考。` : '';
    const submittedPrompt = enrichPromptWithReferenceHints(comfyPrompt, images.length, false, aspectRatio) + styleHint;
    return singleResult(await executeComfyUIGenerate({ ...params, prompt: submittedPrompt }, signal, images, {
      videoUrls: getMediaReferenceUrls(refs, 'video', 'local'), audioUrls: getMediaReferenceUrls(refs, 'audio', 'local'),
    }, beforeSubmit));
  }
  if (provider === 'runninghubwf') throw new Error('请先在工作流管理中导入并配置该 RunningHub 工作流');
  if (provider === 'workflow-api') throw new Error('请先配置并选择工作流 API');

  // comfyui 从不注册在 providers 里，落到下面的 default 分支只会误报「未配置 API Key」
  if (provider === 'comfyui') {
    throw new Error('未选择 ComfyUI 工作流\n请在模型选择器中导入并选择工作流');
  }


  // 参考图传输格式由模型显式配置或已确认的厂商目录决定。
  assertImageOutputInput(parameterCapability, imageOutput, { aspectRatio, imageCount: allImageUrls.length,
    hasMask: Boolean(params.characterPaintMask) });
  if (configuredCapability) assertConfiguredImageReferences(configuredCapability, allImageUrls.length);
  const nextRouterProfile = nextRouterContract ? nextRouterImageProfile(modelName, allImageUrls) : undefined;
  const imagineArt = providerDefinition?.id === 'imagineart';
  if (imagineArt) assertImagineArtImageUrls(modelName, allImageUrls, 'source');
  const maxImageReferences = standardContract?.maxImageReferences;
  if (maxImageReferences !== undefined && allImageUrls.length > maxImageReferences) {
    throw new Error(`CCC GPT Image 2.6 最多支持 ${maxImageReferences} 张参考图`);
  }
  if (providerDefinition?.id === 'toapis') assertToapisImageInput(modelName, allImageUrls.length, requestedCount);
  if (usesLibapiProtocol) assertLibapiImageInput(modelName, allImageUrls.length, requestedCount);
  const libapiExecutionProfile = usesLibapiProtocol ? libapiImageExecutionProfile(modelName, allImageUrls.length) : undefined;
  const minimaxImageExecutionProfile = usesMinimaxImageProtocol
    ? resolveMinimaxImageExecutionProfile(modelName, executionProfile, allImageUrls.length) : undefined;
  const relayonExecutionProfile = usesRelayonProtocol
    ? resolveRelayonImageExecutionProfile(modelName, executionProfile, allImageUrls.length, imageBackground, imageOutput) : undefined;
  const aigcsiExecutionProfile = usesAigcsiProtocol ? aigcsiImageExecutionProfile(allImageUrls.length) : undefined;
  // multipart 直接读取原始参考图，避免本地图片先上传图床再下载回来的额外网络依赖。
  if (relay?.channel === 'beatapi') {
    const prepared = await prepareBeatApiReferences(allImageUrls.map((url) => ({
      kind: 'image', url, origin: 'connection', role: 'reference',
    })), providerConfig.apiKey, assertRelayCurrent, signal);
    allImageUrls = prepared.map(({ url }) => url);
    assertBeatapiImageReferences(relay.base, allImageUrls);
  } else if (usesMetasoImage) {
    if (!prompt) throw new Error('提示词不能为空');
    assertMetasoConnection();
    allImageUrls = await resolveMetasoImageReferences(allImageUrls, prompt, signal);
    assertMetasoConnection();
  } else if (usesMinimaxImageProtocol) {
    if (!prompt) throw new Error('提示词不能为空');
    if (allImageUrls.length > MINIMAX_IMAGE_REFERENCE_LIMIT) {
      throw new Error(`MiniMax 图片最多支持 ${MINIMAX_IMAGE_REFERENCE_LIMIT} 张参考图`);
    }
    const assertOriginalConnection = () => {
      if (useAppStore.getState().config.providers[connectionId] !== providerConfig) {
        throw new Error('MiniMax 官方连接在准备参考图期间已变化，请重新生成');
      }
    };
    allImageUrls = await mapReferenceImagesInOrder(allImageUrls, (url) => {
      assertOriginalConnection();
      return uploadMinimaxImageReference(url, connectionId, signal);
    }, signal);
    assertOriginalConnection();
  } else if (usesKlingProtocol) {
    if (!prompt.trim()) throw new Error('提示词不能为空');
    allImageUrls = await resolveKlingInlineReferences(allImageUrls, signal);
  } else if (nextRouterContract?.inlineLocalImages) {
    const dataUrlBudget = createMediaDataUrlBudget('本次生图参考图', IMAGE_GENERATION_DATA_URL_BUDGET.maxTotalBytes);
    allImageUrls = await mapReferenceImagesInOrder(allImageUrls, async (url) => {
      if (!isLocalMediaUrl(url)) return url;
      const image = await resolveMediaReferenceUrl(url, {
        kind: 'image', provider: connectionId, mode: 'dataUrl', signal, dataUrlBudget,
      });
      assertNextRouterInlineImage(image);
      return image;
    }, signal);
  } else if (isVolcengine && provider === 'volcengine') {
    allImageUrls = await resolveVolcengineImageReferences(allImageUrls, providerConfig, signal);
  } else allImageUrls = isVolcengine ? await resolveImageUrlArray(allImageUrls, connectionId, signal)
    : provider === 'runninghub' || usesImageMultipart || (customFileProtocol && !usesImageDataUrls) ? allImageUrls
    : usesImageDataUrls || usesCustomImageFiles
    ? await resolveImageDataUrlArray(allImageUrls, signal, usesRelayonImageFiles ? RELAYON_FILE_IMAGE_BUDGET
      : relay || customFileProtocol || usesGoogleImageParts || usesCustomInlineReferences || characterWorkbench || referencesUseRequestFiles && usesCustomImageFiles ? IMAGE_GENERATION_DATA_URL_BUDGET : undefined)
    : await resolveImageUrlArray(allImageUrls, connectionId, signal);
  if (signal?.aborted) throw new DOMException('请求已取消', 'AbortError');
  if (imagineArt) assertImagineArtImageUrls(modelName, allImageUrls, 'request');

  if (!prompt.trim() && provider !== 'runninghub') throw new Error('提示词不能为空');

  if (characterMidjourney) {
    const protocol = resolveModelExecutionProfile(relayonExecutionProfile);
    const baseUrl = resolveRelayonImageBaseUrl(providerConfig?.baseUrl?.trim() || providerDefinition?.defaultBaseUrl || '');
    const apiKey = providerConfig?.apiKey;
    if (!protocol || protocol.mode !== 'sync' || outputsPerJob !== 4 || !baseUrl || !apiKey) {
      throw new Error('原 Midjourney 通道未配置完整的同步图片协议');
    }
    const dimensions = resolveImageTemplateDimensions(outputCapability ?? configuredCapability, imageSize, aspectRatio);
    const variables = relayonImageVariables(modelName, { model: modelName, prompt, imageSize, aspectRatio,
      n: 1, batchCount: 1, imageUrls: allImageUrls, size: `${dimensions.width}x${dimensions.height}` });
    const mediaDownloadAccess = createMediaDownloadAccess(connectionId, baseUrl, protocol.auth);
    const execute = async (markSubmitted?: () => void | Promise<void>) => (await executeModelProtocol({
      apiKey, baseUrl, protocol, variables, signal, beforeSubmit: markSubmitted, sensitive: true,
    })).urls ?? [];
    if (characterContext) {
      const { executeCharacterProtocol } = await import('../characterImageTaskRecovery');
      return executeCharacterProtocol(beforeSubmit, { apiKey, baseUrl, protocol, variables, signal,
        expectedCount: outputsPerJob, mediaDownloadAccess });
    }
    if (characterGuard) {
      const batch = await runNativeCharacterImageTask({ guard: characterGuard, modelRef: model, connectionId,
        requestMaterial: [protocol, variables], dimensions, expectedCount: outputsPerJob, signal, mediaDownloadAccess, execute });
      return { ...batch, requestedCount, expectedOutputCount: outputsPerJob };
    }
    const urls = await execute(beforeSubmit);
    if (!urls.length) throw new Error('Midjourney 未返回可保存的候选图片');
    return { requestedCount, expectedOutputCount: outputsPerJob, mediaDownloadAccess, allTasksSettled: true,
      results: urls.map((url) => ({ url, ...dimensions })), failedCount: Math.max(0, outputsPerJob - urls.length) };
  }

  if (builtInContract?.kind === 'protocol') {
    const apiKey = providerConfig?.apiKey || '';
    const baseUrl = providerConfig?.baseUrl?.trim() || providerDefinition?.defaultBaseUrl || '';
    if (!apiKey) throw new Error(`未配置 ${providerDefinition?.name} 的 API Key\n请在「设置 → API Key」中配置`);
    const body = builtInContract.protocol.submit.body;
    const gifDownloadAccess = body && typeof body === 'object' && 'outputFormat' in body && body.outputFormat === 'gif'
      ? createMediaDownloadAccess(connectionId, baseUrl, builtInContract.protocol.auth, { validateImageContainer: true })
      : undefined;
    if (characterGuard) {
      return await runNativeCharacterImageTask({ guard: characterGuard, modelRef: model, connectionId,
        requestMaterial: [builtInContract.protocol, modelName, prompt, imageQuality, imageBackground, allImageUrls],
        dimensions: builtInContract.dimensions, expectedCount: requestedCount, signal,
        mediaDownloadAccess: gifDownloadAccess ?? createMediaDownloadAccess(connectionId, baseUrl, builtInContract.protocol.auth),
        execute: async (beforePost) => {
          const result = await executeModelProtocol({ apiKey, baseUrl, protocol: builtInContract.protocol,
            variables: { model: modelName, prompt, imageQuality, imageBackground, imageUrls: allImageUrls },
            validateResponse: validateBuiltInImageResponse, signal, beforeSubmit: beforePost, sensitive: true });
          return result.urls ?? [];
        } });
    }
    if (characterContext || state.projectExecutionContext?.modelGeneration === 1 && !characterWorkbench) {
      const { runNativeBuiltinImageTask } = await import('./nativeMedia/nativeBuiltinImageTask');
      return await runNativeBuiltinImageTask({ nodeId: params.nodeId, mode: 'protocol', modelId: modelName, connectionId, baseUrl,
        secrets: [apiKey],
        expectedCount: requestedCount, modelRef: generalModel ? `general/${generalModel.id}` : `${connectionId}/${modelName}`,
        requestMaterial: [builtInContract.protocol, modelName, prompt, imageQuality, imageBackground, allImageUrls], signal, beforeSubmit,
        mediaDownloadAccess: gifDownloadAccess ?? createMediaDownloadAccess(connectionId, baseUrl, builtInContract.protocol.auth),
        execute: async (beforePost) => {
          await beforePost();
          const result = await executeModelProtocol({ apiKey, baseUrl, protocol: builtInContract.protocol,
            variables: { model: modelName, prompt, imageQuality, imageBackground, imageUrls: allImageUrls }, validateResponse: validateBuiltInImageResponse, signal });
          return { urls: result.urls };
        } });
    }
    const results: ImageGenerationResult[] = [];
    // 此合同一次只生成一张；顺序执行用户请求的数量，失败即停止，禁止重放提交。
    for (let index = 0; index < requestedCount; index += 1) {
      signal?.throwIfAborted();
      try {
        const result = await executeModelProtocol({
          apiKey, baseUrl, protocol: builtInContract.protocol,
          variables: { model: modelName, prompt, imageQuality, imageBackground, imageUrls: allImageUrls },
          validateResponse: validateBuiltInImageResponse,
          signal,
          ...(characterWorkbench ? { beforeSubmit, sensitive: true } : {}),
        });
        signal?.throwIfAborted();
        const url = result.urls?.[0];
        if (!url) throw new Error('图片生成返回结果为空');
        results.push({ url, ...builtInContract.dimensions, ...(gifDownloadAccess ? { mediaDownloadAccess: gifDownloadAccess } : {}) });
      } catch (error) {
        if (signal?.aborted || (error instanceof Error && error.name === 'AbortError') || !results.length) throw error;
        break;
      }
    }
    const mediaDownloadAccess = gifDownloadAccess ?? (characterWorkbench
      ? createMediaDownloadAccess(connectionId, baseUrl, builtInContract.protocol.auth) : undefined);
    return { requestedCount, results, failedCount: requestedCount - results.length,
      ...(mediaDownloadAccess ? { mediaDownloadAccess } : {}) };
  }

  const registeredAdapter = relay ? undefined : mediaProviderRegistry.getImageAdapter(provider);
  if (registeredAdapter) {
    return registeredAdapter.generateImage({
      params: { ...params, ...imageOutput, imageSize, aspectRatio, imageQuality, imageBackground },
      prompt,
      imageUrls: allImageUrls,
      referenceMedia,
      requestedCount,
      signal,
      beforeSubmit,
    });
  }

  // 通用模型与已适配直连节点共用声明式执行，不能因 provider 形态丢失协议或额外候选。
  if (declarativeModel && executionProfile) {
    const gm = declarativeModel;
    const dimensions = resolveImageTemplateDimensions(outputCapability ?? configuredCapability, imageSize, aspectRatio);
    const hasExplicitStandardRequestMode = allImageUrls.length > 0
      && imageReferenceRequestMode !== undefined
      && usesStandardImageRequest;
    if (!hasExplicitStandardRequestMode) {
      const pixels = `${dimensions.width}x${dimensions.height}`;
      const variables = {
        model: gm.modelId,
        prompt,
        ...(nextRouterContract ? nextRouterImageSizeVariables(modelName, imageSize, aspectRatio, pixels) : { imageSize, size: pixels }),
        imageQuality,
        imageBackground,
        ...imageOutput,
        aspectRatio,
        width: dimensions.width,
        height: dimensions.height,
        n: requestedCount,
        batchCount: requestedCount,
        imageUrls: nextRouterContract && !allImageUrls.length ? undefined
          : usesMinimaxImageProtocol || usesMetasoImage ? allImageUrls.map((image_url) => ({ image_url }))
          : usesKlingProtocol ? allImageUrls.map(klingImageReferenceValue)
          : providerDefinition?.id === 'toapis' ? toapisImageReferences(modelName, allImageUrls) : allImageUrls,
        referenceUrls: allImageUrls.some((url) => isRemoteMediaUrl(url) && /^https:\/\//i.test(url))
          ? allImageUrls.filter((url) => isRemoteMediaUrl(url) && /^https:\/\//i.test(url)) : undefined,
        inlineReferences: !usesKlingProtocol && allImageUrls.some((url) => /^data:image\//i.test(url))
          ? allImageUrls.filter((url) => /^data:image\//i.test(url)) : undefined,
        ...(usesGoogleImageParts
          ? { googleImageParts: buildGoogleImageParts(prompt, allImageUrls) } : {}),
      };
      const urls = await runConfiguredModelProtocol({
        model: { ...gm,
          executionProfile: nextRouterProfile ?? minimaxImageExecutionProfile ?? libapiExecutionProfile ?? relayonExecutionProfile ?? aigcsiExecutionProfile ?? executionProfile,
          imageCapability: configuredCapability },
        category: 'image',
        nodeId: params.nodeId,
        signal,
        beforeSubmit,
        ...(usesMetasoImage ? { assertConnectionCurrent: assertMetasoConnection } : {}),
        ...(relay ? { assertConnectionCurrent: assertRelayCurrent } : {}),
        ...(outputsPerJob > 1 && !imageOutputCountRange ? { expectedImageOutputs: outputsPerJob } : {}),
        imageOutputCountRange,
        ...(usesRelayonProtocol ? { useRelayonImageApi: true } : {}),
        variables: usesLibapiProtocol ? libapiImageVariables(modelName, variables)
          : usesRelayonProtocol ? relayonImageVariables(modelName, variables)
            : customFileProtocol && !usesImageDataUrls
              ? await prepareCustomImageFileVariables(customFileProtocol, variables, allImageUrls, connectionId, signal)
              : variables,
      });
      const results = (imageOutputCountRange || outputsPerJob > 1 ? urls : urls.slice(0, requestedCount)).map((url) => ({ url, ...dimensions,
        ...(urls.taskReceipt ? { taskReceipt: urls.taskReceipt } : {}),
        ...(urls.mediaDownloadAccess ? { mediaDownloadAccess: urls.mediaDownloadAccess } : {}) }));
      if (results.length === 0) throw new Error('图片生成返回结果为空');
      return {
        requestedCount,
        ...(usesGoogleLayers || relay ? { layeredImageOutput: true } : {}),
        ...(imageOutputCountRange ? { expectedOutputCount: results.length }
          : outputsPerJob > 1 ? { expectedOutputCount: outputsPerJob } : {}),
        results,
        failedCount: imageOutputCountRange ? 0 : Math.max(0, requestedCount * outputsPerJob - results.length),
        ...(urls.mediaDownloadAccess ? { mediaDownloadAccess: urls.mediaDownloadAccess } : {}),
        ...(urls.taskReceipt ? { taskReceipt: urls.taskReceipt, allTasksSettled: true } : {}),
      };
    }
  }

  // 尚未迁移的 Provider 继续走兼容分支。
  switch (provider) {
    case 'general': {
      if (!generalModel) {
        throw new Error('未找到该通用模型配置\n请在「设置 → API Key」中检查');
      }
      const gm = generalModel;
      const connection = resolveGeneralModelConnection(model);
      if (!connection) throw new Error(`通用模型 "${gm.name}" 的连接配置不存在`);
      if (!connection.baseUrl) throw new Error(`通用模型 "${gm.name}" 未配置接口地址`);
      const dimensions = resolveImageTemplateDimensions(parameterCapability ?? configuredCapability, imageSize, aspectRatio);
      const batch = await generateImageStandardBatch({
        apiKey: connection.apiKey,
        baseUrl: connection.baseUrl,
        modelName: gm.modelId,
        prompt,
        promptMaxCharacters: limit,
        dimensions,
        imageQuality,
        imageBackground,
        imageUrls: allImageUrls,
        imageReferenceRequestMode,
        ...(params.characterPaintMask ? { characterPaintMask: params.characterPaintMask } : {}),
        providerConfigId: connection.providerConfigId, nodeId: params.nodeId, modelRef: `general/${gm.id}`, beforeSubmit,
        ...(characterWorkbench && !characterGuard ? { characterStandalone: true } : {}),
        ...(providerDefinition?.id === 'cccapi' ? { asyncTaskProvider: 'cccapi' as const,
          providerConfigId: connection.providerConfigId, nodeId: params.nodeId } : {}),
      }, requestedCount, signal);
      return characterWorkbench ? batch : retainStandardImageDelivery(batch, connection.providerConfigId, connection.baseUrl, params.nodeId, submissionProjectId);
    }

    case 'volcengine': {
      const pc = config.providers.volcengine;
      const apiKey = pc?.apiKey || '';
      if (!apiKey) throw new Error('未配置 火山方舟 的 API Key\n请在「设置 → API Key」中配置');
      const baseUrl = (pc?.baseUrl || DEFAULT_BASE_URLS.volcengine || '').replace(/\/+$/, '');
      if (!baseUrl) throw new Error('未配置 火山方舟 的服务地址\n请在「设置 → API Key」中添加');
      return generateVolcengineImagesBatch({
        apiKey,
        baseUrl,
        model,
        provider,
        prompt,
        imageSize,
        aspectRatio,
        imageUrls: allImageUrls,
        nodeId: params.nodeId,
        beforeSubmit,
      }, requestedCount, signal);
    }

    case 'localllm':
      // 已合并到通用模型，保留兼容旧数据
      throw new Error('本地大模型已迁移到「通用模型」，请重新选择模型\n请在「设置 → API Key」中添加通用模型');

    default: {
      // 标准 OpenAI 兼容 provider（ppio / siliconflow / openai 等）
      const pc = config.providers[provider];
      const apiKey = pc?.apiKey || '';
      if (!apiKey) throw new Error(`未配置 ${provider} 的 API Key\n请在「设置 → API Key」中配置`);
      const baseUrl = (pc?.baseUrl || DEFAULT_BASE_URLS[provider] || '').replace(/\/+$/, '');
      if (!baseUrl) throw new Error(`未配置 ${provider} 的服务地址\n请在「设置 → API Key」中添加`);
      const modelName = extractModelName(model, provider);
      const dimensions = mapImageDimensions(imageSize, aspectRatio);
      const batch = await generateImageStandardBatch({
        apiKey,
        baseUrl,
        modelName,
        prompt,
        promptMaxCharacters: limit,
        dimensions,
        imageQuality,
        imageBackground,
        imageUrls: allImageUrls,
        imageReferenceRequestMode,
        providerConfigId: provider, nodeId: params.nodeId, modelRef: `${provider}/${modelName}`, beforeSubmit,
        ...(characterWorkbench && !characterGuard ? { characterStandalone: true } : {}),
        ...(providerDefinition?.id === 'cccapi' ? { asyncTaskProvider: 'cccapi' as const,
          providerConfigId: provider, nodeId: params.nodeId } : {}),
      }, requestedCount, signal);
      return characterWorkbench ? batch : retainStandardImageDelivery(batch, provider, baseUrl, params.nodeId, submissionProjectId);
    }
  }
}
