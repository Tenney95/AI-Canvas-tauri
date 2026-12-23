/**
 * ai/generateVideo — 视频生成入口
 */
import { isLocalMediaUrl, isRemoteMediaUrl, localMediaUrlToPath } from '../../utils/mediaUrl';
import { resolveComfyRefmodMentionInputs } from '../../utils/comfyRefmodMention';
import { videoInputData, videoInputFingerprint } from '../videoBatchPlanning';
import { assertNativeBuiltinVideoPrepared, assertNativeVideoSubmissionInput, isNativeVideoSubmissionGuard, prepareNativeBuiltinVideoTask, registerNativeVideoSubmissionGuard, retainNativeVideoSubmissionFailure, type NativeMediaSubmissionPreparation } from './nativeMedia/nativeVideoSubmission';
import type { NativeVideoImageReference } from './nativeMedia/nativeVideoImageReference';
import { continueNativeMediaTask, createNativeMediaPendingError } from './nativeMedia/nativeMediaTaskContinuation';
import { isSafeNativeProtocolTaskId } from './nativeMedia/nativeProtocolContext';
import { useAppStore } from '../../store/useAppStore';
import { captureLegacyCanvasContext, isProjectExpectedContextCurrent } from '../projectExecutionContext';
import { recordNativeMediaSubmission, type NativeMediaTaskRecord } from '../indexedDb/nativeMediaTaskRepository';
import { isRunningHubWorkflow } from '../workflowExecutionService';
import { runningHubParameterKey, workflowInputNodes } from '../runninghubWorkflowService';
import { executeRunningHubWorkflow } from './providers/runninghubWorkflow';
import { splitRunningHubPrompt, resolveRunningHubInputRouting } from './providers/runninghubWorkflowInputs';
import { getRunningHubModel, parseRunningHubModelParameter, runningHubFrameRole } from './providers/runninghubModelManifest';
import { executeWorkflowApi } from '../workflowApi/workflowApiAdapter';
import { parseWorkflowApiFields } from '../workflowApi/workflowApiConfig';
import { getPendingTasksForProject } from '../pollManager';
import { DEFAULT_BASE_URLS } from '../../constants/api';
import { resolveNodeReferencesAsync } from '../nodeReferenceService';
import { expandShotlistRowMentions } from '../shotlistPromptService';
import { hasScriptImageReference, referencedScripts } from './scriptImageReferences';
import { generateDreaminaVideo } from '../dreaminaService';
import { executeComfyUIVideoGenerate } from '../comfyWorkflow/comfyWorkflowService';
import type { BaseNodeData } from '../../types';
import type {
  AIVideoGenParams,
  NormalizedModelExecutionProtocol,
  MediaReference,
  MediaReferenceKind,
  MediaReferenceRole,
  VideoReferenceItem,
  VideoGenerationOperation,
  VideoGenerationReferenceInput,
  VideoModelCapability,
  MediaTaskReceipt,
  MediaDownloadAccess,
} from '../../types/aiTypes';
import { extractModelName, resolveGeneralModel, resolveGeneralModelConnection } from './helpers';
import { getProviderPolicy, resolveProviderCatalogId } from './providerPolicies';
import { resolvePromptWithMediaRefs } from './promptResolver';
import { compileVideoReferencePrompt } from './referencePrompt';
import { appendMinimaxH3VisualText, detectMinimaxH3PromptMode, type MinimaxH3PromptMode } from './minimaxH3Prompt';
import {
  collectConnectedReferenceMedia,
  getMediaReferenceUrl,
  getMediaReferenceUrls,
  mergeMediaReferences,
  warnIfTooManyReferences,
} from './connectedReferenceMedia';
import { getApimartSeedanceCapability, type ApimartSeedanceCapability } from './apimartVideoModels';
import { pollVolcengineVideoTask } from './providers/volcengineVideoQuery';
import { redactVolcengineError } from './providers/volcengineError';
import { runConfiguredModelProtocol } from './modelProtocolRuntime';
import { hasProtocolMediaFileFields, prepareProtocolMediaFileRequest } from './modelProtocolMediaFiles';
import { PREPARED_MULTIPART_FILES } from './modelProtocolTemplate';
import {
  usesGrsaiH3Protocol,
  normalizeFrames8n1,
  resolveModelExecutionProfile,
  type ModelProtocolVariables,
} from './modelProtocol';
import { mediaProviderRegistry } from './mediaProviderRegistry';
import {
  normalizeVideoFps,
  resolveVideoDurationSeconds,
  videoFramesFromDuration,
} from '../aiDimensions';
import { savePendingTask, updatePendingTask, removePendingTask, registerNodePolling, cleanupNodePolling, pauseMediaTask, VIDEO_POLL_MAX_DURATION_MS } from '../pollManager';
import { corsSafeFetch } from './httpTransport';
import { IMAGE_GENERATION_DATA_URL_BUDGET, resolveImageDataUrlArray, resolveImageUrlArray } from './imageUtils';
import { mapSequentially, resolveImageUrlsSequentially } from './referenceMediaPreparation';
import { resolveMediaReferenceUrl, uploadMetasoVideoReference } from '../uploadService';
import { getRelayonVideoFileKinds, relayonVideoVariables, usesRelayonModelProtocol } from './providers/relayonModelManifest';
import { assertCccVideoReferenceCapability, CCC_VIDEO_REFERENCE_ORIGIN, prepareRelayonVideoUpload } from './providers/relayonVideoUpload';
import { isRelayonOfficialBaseUrl } from './relayonProviderGroups';
import {
  createMediaDataUrlBudget,
  getAssetUrlFromPath,
  isMediaDataUrl,
  MEDIA_DATA_URL_TOTAL_MAX_BYTES,
  readFileToDataUrl,
  type MediaDataUrlBudget,
} from '../fileService';
import { mapVideoParameters } from './videoParameterMappings';
import {
  getVolcengineSeedanceCapability,
  isVolcengineSeedance25Model,
} from './volcengineVideoModels';
import { getDreaminaVideoCapability } from './dreaminaModels';
import { assertGrsaiH3References, getGrsaiVideoCapability, resolveGrsaiVideoOutput } from './grsaiModels';
import { getGrsaiH3Capability } from './h3ModelCapabilities';
import { assertVideoInputConstraints } from './videoInputValidation';
import { resolveKlingModelContract, resolveTianheVideoExecutionProfile, usesTianheVideoProtocol } from './providerCatalogService';
import { klingKeyframeVariables, orderKlingFrames, resolveKlingInlineReferences } from './providers/klingImageResponse';
import {
  resolveCanonicalVideoInputMode,
  resolveCanonicalVideoOperation,
  resolveCanonicalVideoRequest,
  resolveVideoSubmissionControls,
  toResolvedVideoCompatibilityValues,
  type CanonicalVideoRequest,
} from './videoRequestResolver';
import { getAsset } from './providers/volcengineAssetLibrary';
import { readAppSecret } from '../providerSecretService';
import { quoteVolcengineVideo } from '../billing/volcenginePricing';
import { createBillingRun, updateBillingRun } from '../billing/volcengineBillingService';
import { assertToapisVideoInput, toapisVideoVariables } from './providers/toapisModelManifest';
import { assertLibapiVideoInput, libapiVideoVariables, usesLibapiModelProtocol } from './providers/libapiModelManifest';
import { aigcsiVideoVariables, usesAigcsiModelProtocol } from './providers/aigcsiModelManifest';
import { resolveConfiguredVideoCapability, resolveVideoModelCapability } from './videoModelCapabilityResolver';
import { assertSandOrigin, assertSandReferenceLayout, mergeSandReferences, sandProfile, sandVariables, sandSite } from './providers/sandVideoContract';
import { assertSandReferenceSources, prepareBeatApiReferences, prepareSandAssets } from './providers/sandAssetUpload';
import { assertMagiGatewayOrigin, compileMagiGatewayRequest, magiVideoGateway } from './providers/magiVideoGateways';
import { assertBeatapiBuiltInBaseUrl, assertBeatapiVideoInput, beatapiVideoVariables } from './providers/beatapiModelManifest';
import { assertNextRouterInlineImage } from './providers/nextRouterImage';
import { nextRouterVideoProfile, nextRouterVideoVariables, usesNextRouterVideoProtocol } from './providers/nextRouterVideoManifest';
import { assertImagineArtFrames, assertImagineArtImageUrls, imagineArtResolution } from './providers/imagineartModelManifest';
import { assertReplicateVideoInput, replicateVideoVariables } from './providers/replicateModelManifest';
import { minimaxVideoVariables, resolveMinimaxBaseUrl, resolveMinimaxExecutionProfile, usesMinimaxModelProtocol } from './providers/minimaxModelManifest';
import { assertMetasoBaseUrl, assertMetasoVideoInput, METASO_H3_VIDEO, METASO_HAPPYWAN, METASO_MODEL_MANIFEST, metasoVideoVariables } from './providers/metasoModelManifest';
import { assertCccLocalVideoReferences, assertCccVideoReferences, cccH3VideoVariables, usesCccMetasoV2Model, CCC_VIDEO_H3_MODEL_ID, usesCccVideoProtocol } from './providers/cccVideoModelManifest';

export { compileVideoReferencePrompt } from './referencePrompt';

export function resolveVideoGenerationOperation(
  imageUrls: readonly string[],
  videoUrls: readonly string[],
): VideoGenerationOperation {
  if (videoUrls.length > 0) return 'video-to-video';
  if (imageUrls.length > 0) return 'image-to-video';
  return 'text-to-video';
}

/** 视频节点上手动挑选的参考帧 / 参考角色；没挑就返回空数组，沿用连线顺序。 */
export function resolveVideoNodeReferences(nodeId: string | undefined): VideoReferenceItem[] {
  if (!nodeId) return [];
  const node = useAppStore.getState().nodes.find((item) => item.id === nodeId);
  return (node?.data as BaseNodeData | undefined)?.videoReferences ?? [];
}

function toMediaReferences(items: readonly VideoReferenceItem[], provider?: string): MediaReference[] {
  return items.map((item) => {
    // 方舟绑定同时保留普通角色预览图；切换到其他厂商时自动回退到普通图片，
    // 避免把只对方舟有效的 asset:// 地址发送给其他 Provider。
    const useVolcengineAsset = provider === 'volcengine' || !item.provider || !item.assetId;
    const url = !useVolcengineAsset && item.previewUrl ? item.previewUrl : item.url;
    return {
      kind: item.mediaKind ?? 'image',
      url,
      origin: 'connection' as const,
    // 方舟虚拟人像始终是角色参考，不能被旧节点数据中的帧角色字段带入首/尾帧语义。
      role: item.provider === 'volcengine' && item.kind === 'volcengine-asset'
      ? item.mediaKind === 'audio' ? 'reference_audio' as const : item.mediaKind === 'video' ? 'reference' as const : 'reference' as const
      : item.role,
      sourceNodeId: item.sourceNodeId,
      provider: useVolcengineAsset ? item.provider : undefined,
      assetId: useVolcengineAsset ? item.assetId : undefined,
      assetGroupId: useVolcengineAsset ? item.assetGroupId : undefined,
      projectName: useVolcengineAsset ? item.projectName : undefined,
    };
  });
}

function hasManualFrameRoles(items: readonly { role: string }[]): boolean {
  return items.some((item) => item.role === 'first_frame' || item.role === 'last_frame');
}

/** 提示词点名了参考角色时附上「图N = 角色名」，否则模型不知道该照着哪张参考图画谁。 */
export function annotateCharacterReferences(
  prompt: string,
  items: readonly VideoReferenceItem[],
  imageUrls: readonly string[],
  imageLabel: (ordinal: number) => string = (ordinal) => `图${ordinal}`,
): string {
  const notes = items.flatMap((item) => {
    if (item.kind !== 'character' || !item.label) return [];
    const name = mentionedCharacterName(prompt, item.label);
    const index = imageUrls.indexOf(item.url);
    return name && index >= 0 ? [`${imageLabel(index + 1)} 是${name}`] : [];
  });
  return notes.length > 0 ? `${prompt}\n\n（角色参考：${notes.join('，')}）` : prompt;
}

/** 角色库里常带前缀（如「女主·林夏」），提示词多半只写其中一段 */
function mentionedCharacterName(prompt: string, label: string): string | undefined {
  if (prompt.includes(label)) return label;
  return label
    .split(/[·・：:|/\\\s-]+/)
    .filter((part) => part.length >= 2)
    .find((part) => prompt.includes(part));
}

function annotateVolcengineCharacterBindings(
  prompt: string,
  nodeItems: readonly VideoReferenceItem[],
  references: readonly MediaReference[],
  referenceLabel?: (kind: MediaReferenceKind, ordinal: number) => string,
): string {
  const notes = nodeItems
    .filter((item) => item.provider === 'volcengine' && item.kind === 'character' && item.mediaKind !== 'audio' && item.assetId)
    .flatMap((character) => {
      const voice = nodeItems.find((item) => item.id === `${character.id}:voice` && item.mediaKind === 'audio');
      if (!voice) return [];
      const imageReference = references.find((reference) => reference.assetId === character.assetId);
      const audioReference = references.find((reference) => reference.assetId === voice.assetId);
      if (!imageReference || !audioReference) return [];
      const imageIndex = references.filter((reference) => reference.kind === 'image').indexOf(imageReference) + 1;
      const audioIndex = references.filter((reference) => reference.kind === 'audio').indexOf(audioReference) + 1;
      const imageLabel = referenceLabel?.('image', imageIndex) ?? `图片${imageIndex}`;
      const audioLabel = referenceLabel?.('audio', audioIndex) ?? `音频${audioIndex}`;
      return imageIndex > 0 && audioIndex > 0 ? [`${imageLabel}中的角色使用${audioLabel}的声音，并保持口型与音频同步`] : [];
    });
  return notes.length > 0 ? `${prompt}\n\n（角色绑定：${[...new Set(notes)].join('；')}。）` : prompt;
}

function assignVideoReferenceRoles(references: readonly MediaReference[]): MediaReference[] {
  // 只有用户明确挑选的参考帧才保留首/尾帧语义，并按 首帧 → 参考图 → 尾帧 重排。
  if (hasManualFrameRoles(references)) {
    const rank = (role: MediaReferenceRole) => (role === 'first_frame' ? 0 : role === 'last_frame' ? 2 : 1);
    return references
      .map((reference) => ({
        ...reference,
        role: reference.kind === 'audio' ? ('reference_audio' as const) : reference.role,
      }))
      .sort((a, b) => rank(a.role) - rank(b.role));
  }
  // 连线图片和普通 @ 图片默认都是参考图，不能再按图片顺序偷偷推断首尾帧。
  return references.map((reference) => {
    if (reference.kind === 'audio') return { ...reference, role: 'reference_audio' };
    return { ...reference, role: 'reference' };
  });
}

async function resolveGeneralProtocolMediaUrls(
  references: readonly MediaReference[],
  kind: 'video' | 'audio',
  budget: MediaDataUrlBudget,
  signal?: AbortSignal,
  publicUrlProvider?: string,
  inlineProvider?: string,
): Promise<string[]> {
  const urls = references.filter((reference) => reference.kind === kind).map(getMediaReferenceUrl);
  // 同类参考不能拆到文件与 URL 两套数组而丢失编号顺序；有本地文件时整类统一成文件。
  const requestFiles = inlineProvider && urls.some((url) => !isRemoteMediaUrl(url));
  return mapSequentially(urls, async (url) => {
    if (requestFiles && isRemoteMediaUrl(url)) {
      const dataUrl = await readFileToDataUrl(url, { kind, dataUrlBudget: budget, signal });
      if (!dataUrl) throw new Error(`无法读取万象参考${kind === 'video' ? '视频' : '音频'}，同类本地与远程素材须统一转为文件后提交`);
      return dataUrl;
    }
    // 仅要求公网素材的厂商使用所属连接上传；其他通用协议继续沿用 data URL。
    return resolveMediaReferenceUrl(url, {
      mode: publicUrlProvider ? 'publicUrl' : 'dataUrl', provider: publicUrlProvider ?? inlineProvider, kind, signal, dataUrlBudget: budget,
    });
  }, signal);
}

async function prepareCustomVideoFiles(
  protocol: NormalizedModelExecutionProtocol,
  preflight: CanonicalVideoRequest,
  connectionId: string,
  dataUrlBudget: MediaDataUrlBudget,
  signal?: AbortSignal,
) {
  const inputs = buildCanonicalVideoProtocolVariables(preflight);
  // 普通协议把本地图片上传为 URL，本地音视频内联。先按同样的顺序分配别名，避免跳过文件后索引前移。
  const ordered = [...preflight.references.images, ...preflight.references.videos, ...preflight.references.audios];
  const urlSources = ordered.filter((ref) => ref.kind === 'image' || isRemoteMediaUrl(getMediaReferenceUrl(ref)));
  const inlineSources = ordered.filter((ref) => ref.kind !== 'image' && !isRemoteMediaUrl(getMediaReferenceUrl(ref)));
  const prepared = await prepareProtocolMediaFileRequest(protocol, {
    ...inputs, referenceUrls: urlSources.map((ref) => ref.url), inlineReferences: inlineSources.map((ref) => ref.url),
  }, { signal, budget: dataUrlBudget });
  const ordinaryUrls = new Map<string, string>();
  const references = await mapSequentially(preflight.references.all, async (ref) => {
    let url = ref.url;
    if (!prepared.fileOnlySources.has(url)) {
      const source = getMediaReferenceUrl(ref);
      const inline = ref.kind !== 'image' && !isRemoteMediaUrl(source) ? prepared.filesBySource.get(ref.url) : undefined;
      url = ordinaryUrls.get(ref.url) ?? inline ?? await resolveMediaReferenceUrl(source, {
        kind: ref.kind, provider: connectionId, mode: ref.kind === 'image' ? 'publicUrl' : 'dataUrl',
        signal, dataUrlBudget,
      });
      ordinaryUrls.set(ref.url, url);
    }
    return { ...ref, url, sourceUrl: url };
  }, signal);
  const values = (refs: MediaReference[]) => refs.length ? refs.map((ref) => ordinaryUrls.get(ref.url) ?? ref.url) : undefined;
  const variables: ModelProtocolVariables = {
    referenceUrls: values(urlSources), inlineReferences: values(inlineSources),
    [PREPARED_MULTIPART_FILES]: prepared.variables[PREPARED_MULTIPART_FILES],
  };
  const validationUrls = (refs: MediaReference[]) => refs.map((ref) =>
    prepared.filesBySource.get(ref.url) ?? ordinaryUrls.get(ref.url) ?? ref.url);
  return {
    references, variables,
    validation: {
      imageUrls: validationUrls(preflight.references.images),
      videoUrls: validationUrls(preflight.references.videos),
      audioUrls: validationUrls(preflight.references.audios),
    },
  };
}

function replaceReferenceUrls(
  references: readonly MediaReference[],
  urls: { image: readonly string[]; video: readonly string[]; audio: readonly string[] },
): MediaReference[] {
  const indexes = { image: 0, video: 0, audio: 0 };
  return references.map((reference) => {
    const index = indexes[reference.kind]++;
    const url = urls[reference.kind][index];
    if (!url) throw new Error(`参考${reference.kind}素材转换后数量不一致，请重新连接素材后重试`);
    return { ...reference, url, sourceUrl: url };
  });
}

async function resolveVideoReferenceInput(
  rawPrompt: string,
  nodeId: string | undefined,
  /** 调用方直接给定的参考媒体；排在最前，保证首/尾帧角色按调用方的顺序分配 */
  explicitReferences: readonly MediaReference[] = [],
  options: { promptFirst?: boolean; preserveDeclaredRoles?: boolean; sortKeyframes?: boolean; klingFrameMode?: 'single' | 'keyframes'; target?: 'remote' | 'local'; apimartModel?: string; frameFields?: boolean; legacyPrompt?: string; provider?: string; suppressWarning?: boolean; preferLocalMedia?: boolean; matchPromptImages?: boolean; roleAwareReferences?: boolean; cccH3?: boolean; metadataOnly?: boolean; signal?: AbortSignal } = {},
): Promise<VideoGenerationReferenceInput> {
  const cameraSettings = useAppStore.getState().nodes.find((node) => node.id === nodeId)?.data.cameraSettings;
  const promptInput = await resolvePromptWithMediaRefs(rawPrompt, {
    preserveBindings: !options.metadataOnly, includeScriptImages: true,
    preferLocalMedia: options.provider === 'volcengine' || options.preferLocalMedia, cameraSettings,
    metadataOnly: options.metadataOnly, signal: options.signal,
  });
  options.signal?.throwIfAborted();
  const connected = collectConnectedReferenceMedia(nodeId);
  const nodeItems = resolveVideoNodeReferences(nodeId);
  // 连线和 @ 可能分别指向同一节点的远端原图和本地副本。先按节点归一，再按角色去重。
  const canonicalReference = (reference: MediaReference): MediaReference => {
    if ((!options.matchPromptImages && options.provider !== 'runninghub') || reference.kind !== 'image' || !reference.sourceNodeId) return reference;
    const local = promptInput.references.find((candidate) => candidate.kind === 'image'
      && candidate.sourceNodeId === reference.sourceNodeId
      && (candidate.sourceUrl === reference.url
        || useAppStore.getState().nodes.find((node) => node.id === candidate.sourceNodeId)?.data.imageUrl === reference.url));
    return local ? { ...reference, url: local.url } : reference;
  };
  const localizeReference = async (reference: MediaReference): Promise<MediaReference> => {
    // 显式 data/asset/blob（包括裁剪或标注结果）拥有优先权，不能退回原文件。
    if (reference.provider === 'volcengine' || !isRemoteMediaUrl(reference.url)) return reference;
    const source = reference.sourceNodeId ? useAppStore.getState().nodes.find((node) => node.id === reference.sourceNodeId)?.data : undefined;
    const sourceUrl = reference.kind === 'image' ? source?.imageUrl : reference.kind === 'video' ? source?.videoUrl : source?.audioUrl;
    const matchesNode = !!sourceUrl && (reference.url === sourceUrl || reference.url === source?.sourceUrl);
    const resolved = reference.sourceNodeId && matchesNode ? promptInput.references.find((candidate) =>
      candidate.kind === reference.kind && candidate.sourceNodeId === reference.sourceNodeId && isLocalMediaUrl(candidate.url)) : undefined;
    if (resolved) return { ...reference, url: resolved.url };
    const filePath = reference.filePath || (matchesNode ? source?.filePath : undefined);
    return typeof filePath === 'string' && filePath ? { ...reference, url: await getAssetUrlFromPath(filePath) } : reference;
  };
  const groups = [explicitReferences.map(canonicalReference), toMediaReferences(nodeItems, options.provider).map(canonicalReference),
    promptInput.references, connected.references.map(canonicalReference)];
  const [explicit, fromNode, fromPrompt, fromConnections] = options.provider === 'volcengine' || options.preferLocalMedia
    ? await Promise.all(groups.map((group) => Promise.all(group.map(localizeReference)))) : groups;
  options.signal?.throwIfAborted();
  const regularReferences = options.roleAwareReferences
    ? mergeSandReferences([...explicit, ...fromNode, ...fromPrompt, ...fromConnections].map((reference) =>
      ({ ...reference, url: getMediaReferenceUrl(reference) })))
    : mergeMediaReferences(
    // 节点上手动挑的参考帧/参考角色排在连线与提示词引用之前，重复的图按它们的角色去重
    mergeMediaReferences(explicit, fromNode),
    mergeMediaReferences(fromPrompt, fromConnections),
  );
  const collectedReferences = options.promptFirst
    ? mergeMediaReferences(promptInput.references, regularReferences) : regularReferences;
  // 先按最终传参顺序排好首尾帧，后面的图片编号和角色说明才能对上。
  const orderedReferences = options.sortKeyframes && hasManualFrameRoles(collectedReferences)
    ? assignVideoReferenceRoles(collectedReferences) : collectedReferences;
  // 普通 reference 图片不能被偷偷改成 first_frame；内置 Provider 也只接受用户
  // 明确指定的首/尾帧角色，连线与 @ 图片默认保持普通参考语义。
  let references = options.preserveDeclaredRoles || options.promptFirst
    ? orderedReferences.map((reference) => reference.kind === 'audio'
      ? { ...reference, role: 'reference_audio' as const }
      : reference)
    : assignVideoReferenceRoles(orderedReferences);
  if (options.klingFrameMode === 'keyframes') {
    const frames = references.filter((reference) => reference.kind === 'image');
    if (frames.length) references = [...orderKlingFrames(frames).map(({ image }) => image),
      ...references.filter((reference) => reference.kind !== 'image')];
  }
  if (options.cccH3) {
    // Grok 兼容接口按首帧、普通参考图、尾帧分配 H3 编号。
    references = [
      ...references.filter(({ role }) => role === 'first_frame'),
      ...references.filter(({ role }) => role !== 'first_frame' && role !== 'last_frame'),
      ...references.filter(({ role }) => role === 'last_frame'),
    ];
  }
  const imageUrls = getMediaReferenceUrls(references, 'image');
  const videoUrls = getMediaReferenceUrls(references, 'video');
  const audioUrls = getMediaReferenceUrls(references, 'audio');
  // 带角色数组先发送首尾帧再发送参考图；独立帧字段不占参考图数组编号。
  const apimartCapability = options.apimartModel ? getApimartSeedanceCapability(options.apimartModel) : undefined;
  const explicitFrames = hasManualFrameRoles([...explicitReferences, ...nodeItems]);
  const imageLayout = explicitFrames && (options.frameFields || apimartCapability?.frameFields) ? 'frame-fields'
    : explicitFrames && apimartCapability?.imageWithRoles ? 'frames-first' : undefined;
  const hasCharacterBindings = promptInput.segments?.some((segment) => typeof segment !== 'string' && segment.character);
  const imageLabel = options.klingFrameMode === 'single' ? () => '首帧图片'
    : options.klingFrameMode === 'keyframes' ? (index: number) => `@frame_${index}` : undefined;
  const h3References = !options.metadataOnly && !options.klingFrameMode
    && (options.cccH3 || detectMinimaxH3PromptMode(rawPrompt) === 'ref2va');
  const referenceLabel = h3References ? (kind: MediaReferenceKind, index: number) =>
    `<${kind === 'image' ? 'Picture' : kind === 'video' ? 'Video' : 'Audio'} ${index}>` : undefined;
  const compiledPrompt = options.legacyPrompt !== undefined && !h3References && !hasCharacterBindings && !promptInput.scriptImagesExpanded
    ? options.legacyPrompt
    : compileVideoReferencePrompt(promptInput, references, {
      target: options.target, imageLayout, imageLabel, referenceLabel,
      appendCharacterNotes: h3References ? appendMinimaxH3VisualText : undefined,
    });
  const isFrame = (reference: MediaReference) => reference.role === 'first_frame' || reference.role === 'last_frame';
  const noteReferences = imageLayout === 'frame-fields' ? references.filter((reference) => !isFrame(reference))
    : imageLayout === 'frames-first' ? [...references.filter(isFrame), ...references.filter((reference) => !isFrame(reference))] : references;
  if (!options.suppressWarning) warnIfTooManyReferences({
    image: imageUrls.length,
    video: videoUrls.length,
    audio: audioUrls.length,
  });
  const annotatedPrompt = annotateVolcengineCharacterBindings(
    annotateCharacterReferences(compiledPrompt, nodeItems, getMediaReferenceUrls(noteReferences, 'image', options.target),
      referenceLabel ? (index) => referenceLabel('image', index) : undefined),
    nodeItems, references, referenceLabel,
  );
  return {
    prompt: h3References && annotatedPrompt !== compiledPrompt
      ? appendMinimaxH3VisualText(compiledPrompt, annotatedPrompt.slice(compiledPrompt.length)) ?? annotatedPrompt
      : annotatedPrompt,
    imageUrls,
    videoUrls,
    audioUrls,
    operation: resolveVideoGenerationOperation(imageUrls, videoUrls),
    references,
  };
}

/** Read-only preflight: resolve real inputs without uploading or submitting a task. */
export async function hasVideoReferenceContent(params: AIVideoGenParams): Promise<boolean> {
  const state = useAppStore.getState();
  const options = { durationSeconds: params.seedanceDuration, cameraSettings: state.nodes.find((node) => node.id === params.nodeId)?.data.cameraSettings };
  const expandedInputs = params.workflowInputs && Object.fromEntries(Object.entries(params.workflowInputs)
    .map(([key, value]) => [key, expandShotlistRowMentions(value, state.nodes, options)]));
  const input = resolveComfyRefmodMentionInputs({
    prompt: expandShotlistRowMentions(params.prompt, state.nodes, options),
    workflowInputs: expandedInputs,
    manual: params.comfyRefmods,
  });
  // RefMod is a deliberate character reference even when no image is attached.
  if (input.comfyRefmods.length) return true;
  const workflow = state.workflows.find((item) => item.id === params.workflowId);
  const referencePrompt = workflow?.adapterType === 'runninghub' ? splitRunningHubPrompt(input.prompt).prompt : input.prompt;
  const referenceInput = await resolveVideoReferenceInput(referencePrompt, params.nodeId, params.referenceMedia ?? [], {
    provider: params.provider, target: 'local', preserveDeclaredRoles: true, suppressWarning: true,
  });
  if (referenceInput.references?.length) return true;

  // ComfyUI explicit media slots are resolved separately from the main prompt.
  // RH 的定向素材不混入正文，单独检查其已声明的输入槽。
  if (workflow?.adapterType === 'runninghub') {
    const routing = await resolveRunningHubInputRouting(workflow, input.prompt, input.workflowInputs);
    return [...routing.bindings.values()].some((binding) => !!binding.mediaSource);
  }
  if (!workflow || (workflow.adapterType && workflow.adapterType !== 'comfyui')) return false;
  for (const io of workflow.ioNodes ?? []) {
    if (!['image', 'video', 'audio'].includes(io.type)) continue;
    const raw = input.workflowInputs?.[io.nodeId];
    if (raw === undefined || !raw.trim()) continue;
    const media = await resolveVideoReferenceInput(raw, undefined, [], {
      target: 'local', preserveDeclaredRoles: true, suppressWarning: true, provider: params.provider,
    });
    if (media.references?.length) return true;
    const url = (await resolveNodeReferencesAsync(raw)).trim();
    if (isLocalMediaUrl(url) || isRemoteMediaUrl(url)) return true;
  }
  return false;
}

interface VideoPromptPolishReference {
  kind: MediaReferenceKind;
  role: 'first_frame' | 'last_frame' | `reference_${MediaReferenceKind}`;
  index: number;
}

export interface VideoPromptPolishInput {
  mode: MinimaxH3PromptMode;
  durationSeconds?: number;
  references: VideoPromptPolishReference[];
  refmodCount: number;
}

/** 只返回润色所需的时长和媒体顺序。文件、链接、角色 ID 和连接配置都留在本地。 */
export async function resolveVideoPromptPolishInput(
  params: AIVideoGenParams,
  signal?: AbortSignal,
): Promise<VideoPromptPolishInput> {
  const state = useAppStore.getState();
  const controls = resolveVideoSubmissionControls(params);
  const cameraSettings = state.nodes.find((node) => node.id === params.nodeId)?.data.cameraSettings;
  const shotOptions = { durationSeconds: controls.seedanceDuration, cameraSettings };
  const workflow = state.workflows.find((item) => item.id === params.workflowId);
  const input = resolveComfyRefmodMentionInputs({
    prompt: expandShotlistRowMentions(params.prompt, state.nodes, shotOptions),
    workflowInputs: params.workflowInputs && Object.fromEntries(Object.entries(params.workflowInputs)
      .map(([key, value]) => [key, expandShotlistRowMentions(value, state.nodes, shotOptions)])),
    manual: params.comfyRefmods,
  });
  const runningHub = isRunningHubWorkflow(workflow) ? splitRunningHubPrompt(input.prompt) : undefined;
  const model = params.provider === 'general' ? state.config.generalModels?.find((item) =>
    item.id === params.model.replace(/^general\//, '')) : undefined;
  const catalogId = model ? resolveProviderCatalogId(model.providerConfigId, state.config.providers[model.providerConfigId])
    : params.provider;
  const metaso = catalogId === 'metaso' && !!model;
  const cccH3 = catalogId === 'cccapi' && model?.modelId === CCC_VIDEO_H3_MODEL_ID
    && usesCccVideoProtocol(model.modelId, model.executionProfile);
  const tianheFrames = catalogId === 'tianhe' && model?.modelId === 'MiniMax-H3-FL2VA';
  const transport = getProviderPolicy(catalogId).referenceTransport;
  const cccNative = catalogId === 'cccapi' && model && usesCccMetasoV2Model(model.modelId) && usesCccVideoProtocol(model.modelId, model.executionProfile);
  const nextRouter = catalogId === 'next-router' && !!model && usesNextRouterVideoProtocol(model.modelId, model.executionProfile);
  const preferLocalMedia = metaso || !!cccNative || transport === 'inline-data' || transport === 'request-files';
  const target = workflow || preferLocalMedia || params.provider === 'runninghub' ? 'local' : 'remote';
  const collected = await resolveVideoReferenceInput(runningHub?.prompt ?? input.prompt, params.nodeId, params.referenceMedia, {
    provider: runningHub ? 'runninghub' : params.provider,
    promptFirst: !!params.workflowId && (!workflow?.adapterType || workflow.adapterType === 'comfyui'),
    preserveDeclaredRoles: true, sortKeyframes: catalogId === 'libapi', roleAwareReferences: metaso || tianheFrames || cccH3 || nextRouter, cccH3,
    preferLocalMedia, matchPromptImages: nextRouter, target, metadataOnly: true, suppressWarning: true, signal,
  });

  // 工作流的显式媒体槽独立于正文和自动参考输入，优先按实际槽位识别。
  const fieldValues = new Map(Object.entries(input.workflowInputs ?? {}));
  for (const assignment of runningHub?.assignments ?? []) fieldValues.set(assignment.key, assignment.value);
  const workflowReferences: MediaReference[] = [];
  for (const { nodeId, type } of workflowInputNodes(workflow)) {
    if (type !== 'image' && type !== 'video' && type !== 'audio') continue;
    const value = fieldValues.get(nodeId)?.trim();
    if (!value) continue;
    const ref = runningHub ? (await resolvePromptWithMediaRefs(value, { metadataOnly: true, signal })).references
      .find((item) => item.kind === type) : undefined;
    const url = ref?.url ?? (await resolveNodeReferencesAsync(value)).trim();
    signal?.throwIfAborted();
    if (ref || isLocalMediaUrl(url) || isRemoteMediaUrl(url)) {
      workflowReferences.push({ kind: type, url, origin: 'prompt', role: type === 'audio' ? 'reference_audio' : 'reference' });
    }
  }
  const resolved = collected.references ?? [];
  const runningHubModel = !workflow && params.provider === 'runninghub'
    ? getRunningHubModel(params.model, resolved.some(({ kind }) => kind === 'image')) : undefined;
  for (const field of runningHubModel?.parameters ?? []) {
    const kind = field.mediaKind;
    const raw = params.runninghubModelParameters?.[field.name]?.trim();
    if (!kind || !raw) continue;
    const value = parseRunningHubModelParameter(field, raw);
    for (const url of Array.isArray(value) ? value : typeof value === 'string' ? [value] : []) {
      if (isLocalMediaUrl(url) || isRemoteMediaUrl(url)) workflowReferences.push({ kind, url, origin: 'prompt',
        role: runningHubFrameRole(field) ?? (kind === 'audio' ? 'reference_audio' : 'reference') });
    }
  }
  const references = workflowReferences.length ? mergeSandReferences([...workflowReferences, ...resolved]) : resolved;
  const media = {
    images: references.filter(({ kind }) => kind === 'image'),
    videos: references.filter(({ kind }) => kind === 'video'),
    audios: references.filter(({ kind }) => kind === 'audio'),
  };
  const inputMode = resolveCanonicalVideoInputMode(media);
  const refmodCount = input.comfyRefmods.length;
  if (inputMode === 'mixed' || (inputMode === 'keyframe' && refmodCount > 0)) {
    throw new Error('H3 润色请单独选择首尾帧或普通参考素材');
  }
  const firstFrames = media.images.filter(({ role }) => role === 'first_frame');
  const lastFrames = media.images.filter(({ role }) => role === 'last_frame');
  if (firstFrames.length > 1 || lastFrames.length > 1) throw new Error('H3 润色最多使用一张首帧和一张尾帧');
  const mode: MinimaxH3PromptMode = inputMode === 'reference' || refmodCount > 0 ? 'ref2va'
    : firstFrames.length ? lastFrames.length ? 'fl2va' : 'i2va'
      : lastFrames.length ? 'l2va' : 't2va';

  const modelRef = params.model.includes('/') ? params.model : `${params.provider}/${params.model}`;
  const capability = workflow ? undefined : resolveVideoModelCapability(modelRef, state.config, controls.seedanceResolution);
  const operation = resolveCanonicalVideoOperation(media);
  const automaticDurationOnly = capability?.inputModeCapabilities?.[inputMode]?.automaticDurationOnly === true
    || capability?.operationCapabilities?.[operation]?.automaticDurationOnly === true;
  const apiManifest = workflow?.adapterType === 'workflow-api' ? workflow.workflowApi : undefined;
  const apiDuration = apiManifest?.version === 2 && apiManifest.parameters.duration
    ? fieldValues.get('workflow::duration') ?? fieldValues.get('duration')
      ?? apiManifest.parameters.duration.default : undefined;
  const hubDurations = workflow?.runninghub?.parameters.filter((field) => field.source === 'value'
    && field.type === 'number' && field.fieldName === 'duration');
  const hubDuration = hubDurations?.length === 1
    ? fieldValues.get(runningHubParameterKey(hubDurations[0])) ?? hubDurations[0].defaultValue : undefined;
  const hubModelDurationField = runningHubModel?.parameters.find((field) => field.name === 'duration' || field.hint === 'duration');
  const hubModelDuration = hubModelDurationField
    ? parseRunningHubModelParameter(hubModelDurationField, params.runninghubModelParameters?.[hubModelDurationField.name]) : undefined;
  const routedDuration = apiManifest?.version === 2 ? apiDuration : hubDuration ?? hubModelDuration;
  const hasRoutedDuration = typeof routedDuration === 'number' || (typeof routedDuration === 'string' && routedDuration.trim() !== '');
  const canResolveDuration = apiManifest?.version !== 2 && (params.seedanceDuration !== undefined || params.videoFrames !== undefined
    || capability?.defaultDuration !== undefined || capability?.automaticDurationValue !== undefined);
  const duration = hasRoutedDuration ? Number(routedDuration) : canResolveDuration ? resolveCanonicalVideoRequest({
    model: params.model, provider: params.provider, prompt: '', seedanceDuration: controls.seedanceDuration,
    videoFps: controls.videoFps, videoFrames: controls.videoFrames,
  }, {
    references,
    // 润色需要复用时长合同。提示词长度、分辨率等完整提交校验仍由生成入口负责。
    capability: capability && {
      minDuration: capability.minDuration, maxDuration: capability.maxDuration, durations: capability.durations,
      defaultDuration: capability.defaultDuration, automaticDurationValue: capability.automaticDurationValue,
      defaultFrameRate: capability.defaultFrameRate, frameRates: capability.frameRates,
      inputModeCapabilities: automaticDurationOnly ? { [inputMode]: { automaticDurationOnly } } : undefined,
    },
  }).output.durationSeconds : undefined;

  const seen = new Set<string>();
  const ordinal = { image: 0, video: 0, audio: 0 };
  const ordered = mode === 'fl2va' ? [...firstFrames, ...lastFrames] : references;
  return {
    mode,
    durationSeconds: duration !== undefined && Number.isFinite(duration) && duration > 0 ? duration : undefined,
    refmodCount,
    references: ordered.flatMap((reference): VideoPromptPolishReference[] => {
      const { kind, role } = reference;
      const isFrame = kind === 'image' && (role === 'first_frame' || role === 'last_frame');
      const url = target === 'local' ? reference.url : getMediaReferenceUrl(reference);
      const key = `${kind}:${isFrame ? role : ''}:${url.trim()}`;
      if (seen.has(key)) return [];
      seen.add(key);
      return [{ kind, role: isFrame ? role : `reference_${kind}`, index: ++ordinal[kind] }];
    }),
  };
}

function assertVideoOperationSupported(
  referenceInput: VideoGenerationReferenceInput,
  target: string,
): void {
  if (referenceInput.operation === 'video-to-video') {
    throw new Error(`${target} 暂不支持视频到视频生成，请选择支持该能力的模型`);
  }
}

/**
 * 按模型声明的参考素材上限拦截，超了直接报错而不是让接口返回一句看不懂的 400。
 * 上限缺省表示该模型没声明，保持原有的「不拦截、只提醒」行为。
 */
export function assertVideoReferenceLimits(
  referenceInput: VideoGenerationReferenceInput,
  capability: VideoModelCapability | ApimartSeedanceCapability | undefined,
  modelName: string,
): void {
  if (!capability) return;
  if (
    'requiresReference' in capability
    && capability.requiresReference
    && referenceInput.imageUrls.length === 0
    && referenceInput.videoUrls.length === 0
    && referenceInput.audioUrls.length === 0
  ) {
    throw new Error(`模型 "${modelName}" 至少需要一份参考素材`);
  }
  const limits = [
    { kind: '参考图', count: referenceInput.imageUrls.length, max: capability.maxImageReferences },
    { kind: '参考视频', count: referenceInput.videoUrls.length, max: capability.maxVideoReferences },
    { kind: '参考音频', count: referenceInput.audioUrls.length, max: capability.maxAudioReferences },
  ];
  for (const { kind, count, max } of limits) {
    if (max === undefined || count <= max) continue;
    throw new Error(max === 0
      ? `模型 "${modelName}" 不支持${kind}，请断开多余的连线`
      : `模型 "${modelName}" 最多支持 ${max} 个${kind}，当前有 ${count} 个，请断开多余的连线`);
  }
}

function referencesFromLegacyInput(
  referenceInput: VideoGenerationReferenceInput,
): MediaReference[] {
  if (referenceInput.references?.length) return referenceInput.references;
  const imageReferences = referenceInput.imageUrls.map((url) => ({
    kind: 'image' as const,
    url,
    origin: 'connection' as const,
    // 旧调用方没有角色数组时只能按普通参考图处理；首尾帧必须由调用方明确声明。
    role: 'reference' as const,
  }));
  return [
    ...imageReferences,
    ...referenceInput.videoUrls.map((url) => ({
      kind: 'video' as const,
      url,
      origin: 'connection' as const,
      role: 'reference' as const,
    })),
    ...referenceInput.audioUrls.map((url) => ({
      kind: 'audio' as const,
      url,
      origin: 'connection' as const,
      role: 'reference_audio' as const,
    })),
  ];
}

/** 旧调用入口保留；内部先统一解析为 provider-neutral canonical request。 */
export function buildGeneralVideoProtocolVariables(
  modelId: string,
  params: AIVideoGenParams,
  referenceInput: VideoGenerationReferenceInput,
  videoCapability?: VideoModelCapability,
): ModelProtocolVariables {
  const canonical = resolveCanonicalVideoRequest({
    ...params,
    model: modelId,
    prompt: referenceInput.prompt,
  }, {
    references: referencesFromLegacyInput(referenceInput),
    capability: videoCapability,
  });
  return buildCanonicalVideoProtocolVariables(canonical);
}

export function buildCanonicalVideoProtocolVariables(
  request: CanonicalVideoRequest,
): ModelProtocolVariables {
  const compatibility = toResolvedVideoCompatibilityValues(request);
  const aspectRatio = compatibility.aspectRatio;
  const width = compatibility.width;
  const height = compatibility.height;
  const size = width !== undefined && height !== undefined ? `${width}x${height}` : undefined;
  const videoResolution = width !== undefined && height !== undefined
    ? Math.max(width, height)
    : undefined;
  const fps = request.sources.requestedFrameRate === 'compatibility-default'
    ? undefined
    : compatibility.requestedFrameRate;
  const duration = request.sources.durationSeconds === 'compatibility-default'
    ? undefined
    : compatibility.durationSeconds;
  const frames = request.output.frameCount ?? (
    duration !== undefined && fps !== undefined ? compatibility.frameCount : undefined
  );
  const firstImage = request.references.images
    .find((reference) => reference.role === 'first_frame')?.url;
  const lastImage = request.references.images
    .find((reference) => reference.role === 'last_frame')?.url;
  const imageUrls = compatibility.imageUrls.length > 0 ? compatibility.imageUrls : undefined;
  const referenceImageUrlsValue = request.references.images
    .filter((reference) => reference.role === 'reference')
    .map((reference) => reference.url);
  const referenceImageUrls = referenceImageUrlsValue.length > 0
    ? referenceImageUrlsValue
    : undefined;
  const videoUrls = compatibility.videoUrls.length > 0 ? compatibility.videoUrls : undefined;
  const audioUrls = compatibility.audioUrls.length > 0 ? compatibility.audioUrls : undefined;
  // 带角色的参考图数组（[{ url, role }]），供协议模板按 image_with_roles 语义引用：
  // 首/尾帧保留原角色，其余参考图按 Seedance 约定写 reference_image；
  // 为空时置 undefined，让模板省略该字段而不是发出空数组。
  const roleImages = request.references.images
    .map((reference) => ({
      url: reference.url,
      role: reference.role === 'first_frame' || reference.role === 'last_frame'
        ? reference.role
        : 'reference_image',
    }));
  const imageWithRoles = roleImages.length > 0 ? roleImages : undefined;
  const seedanceContent = [
    { type: 'text', text: request.prompt },
    ...request.references.images.map((reference) => ({
      type: 'image_url',
      image_url: { url: reference.url },
      role: reference.role === 'first_frame' || reference.role === 'last_frame'
        ? reference.role
        : 'reference_image',
    })),
    ...request.references.videos.map((reference) => ({
      type: 'video_url',
      video_url: { url: reference.url },
      role: 'reference_video',
    })),
    ...request.references.audios.map((reference) => ({
      type: 'audio_url',
      audio_url: { url: reference.url },
      role: 'reference_audio',
    })),
  ];
  const combinedReferences = [
    ...compatibility.imageUrls,
    ...compatibility.videoUrls,
    ...compatibility.audioUrls,
  ];
  const referenceUrls = combinedReferences.filter(isRemoteMediaUrl);
  const inlineReferences = combinedReferences.filter((url) => url.startsWith('data:'));

  return {
    model: request.modelId,
    prompt: request.prompt,
    size,
    aspectRatio,
    width,
    height,
    frames,
    frames8n1: frames === undefined ? undefined : normalizeFrames8n1(frames),
    fps,
    duration,
    durationText: duration === undefined ? undefined : String(duration),
    resolution: compatibility.resolutionPreset,
    videoResolution,
    videoFrames: frames,
    videoFps: fps,
    seedanceResolution: compatibility.resolutionPreset,
    seedanceRatio: aspectRatio,
    seedanceDuration: duration,
    generateAudio: compatibility.generateAudio,
    disableAudio: request.output.audio.policy === 'mute' ? true : undefined,
    videoOperation: request.operation,
    videoInputMode: request.inputMode,
    imageUrls,
    firstImage,
    lastImage,
    imageWithRoles,
    seedanceContent,
    referenceImageUrls,
    videoUrls,
    referenceVideoUrl: videoUrls?.[0],
    referenceVideoUrls: videoUrls,
    audioUrls,
    audioUrl: audioUrls?.[0],
    referenceAudioUrls: audioUrls,
    referenceUrls: referenceUrls.length > 0 ? referenceUrls : undefined,
    inlineReferences: inlineReferences.length > 0 ? inlineReferences : undefined,
    n: compatibility.candidateCount,
    batchCount: compatibility.candidateCount,
  };
}

/** H3 用索引区分首尾帧，普通参考按图片和视频各自的顺序交付。 */
export function tianheVideoVariables(request: CanonicalVideoRequest, variables: ModelProtocolVariables): ModelProtocolVariables {
  if (request.modelId === 'MiniMax-H3-FL2VA') {
    if (variables.lastImage && !variables.firstImage) throw new Error('天河 FL2VA 使用尾帧时必须同时提供首帧');
    return { ...variables, aspectRatio: variables.aspectRatio && variables.aspectRatio !== 'adaptive' ? variables.aspectRatio : '16:9' };
  }
  const keyframes = [
    { url: variables.firstImage, index: 0 },
    { url: variables.lastImage, index: -1 },
  ].flatMap(({ url, index }) => typeof url === 'string' ? [{ url, index }] : []);
  const images = keyframes.length ? keyframes.map(({ url }) => url) : request.references.images.map(({ url }) => url);
  const videos = request.references.videos.map(({ url }) => url);
  const media = [...images, ...videos];
  const files = media.some(isMediaDataUrl);
  if (files && !media.every(isMediaDataUrl)) throw new Error('天河 H3 混合引用需要将所有素材准备为文件后才能提交');
  const task = request.modelId === 'MiniMax-H3-Ref2VA' ? 'ref2va' : keyframes.length ? 'fl2va' : 't2va';
  const imageUrls = files ? images : images.map((image_url) => ({ image_url }));
  const videoUrls = files ? videos : videos.map((video_url) => ({ video_url }));
  return {
    ...variables,
    aspectRatio: variables.aspectRatio ?? (task === 't2va' ? '16:9' : 'adaptive'),
    imageUrls: imageUrls.length ? imageUrls : undefined,
    videoUrls: videoUrls.length ? videoUrls : undefined,
    parameters: {
      tianhe: {
        ...(files ? { files: true } : { urls: true }),
        options: { task, ...(keyframes.length ? { frame_indices: keyframes.map(({ index }) => index) } : {}) },
      },
    },
  };
}

export async function generateVideo(
  params: AIVideoGenParams,
  signal?: AbortSignal,
  /** 宿主任务在素材准备完成后、实际提交前复核运行时租约。 */
  beforeSubmit?: () => void | Promise<void>,
): Promise<{ url: string; taskReceipt?: MediaTaskReceipt; mediaDownloadAccess?: MediaDownloadAccess; comfyTaskId?: string; runninghubOutputs?: import('../../types/runninghub').RunningHubOutput[];
  workflowApiOutputs?: import('../../types/workflowApi').CloudWorkflowOutput[]; workflowApiTaskId?: string }> {
  if (useAppStore.getState().projectExecutionContext?.modelGeneration === 1
    && !isNativeVideoSubmissionGuard(beforeSubmit)) {
    throw new Error('请从原画布视频节点发起任务，无法验证输入时不提交');
  }
  signal?.throwIfAborted();
  const grsaiCapability = params.provider === 'grsai' ? getGrsaiVideoCapability(params.model, params.seedanceResolution) : undefined;
  const grsaiFrameFields = grsaiCapability?.supportsKeyframes === true;
  // 内置 Provider 与本地工作流暂时保持旧归一化；通用模型交给 capability-aware
  // canonical resolver，避免在读到模型的 30 秒能力前先被全局 15 秒上限截断。
  if (params.provider !== 'workflow-api' && (!['general', 'runninghub'].includes(params.provider) || params.workflowId)) {
    const videoFps = normalizeVideoFps(params.videoFps);
    const volcengineCapability = params.provider === 'volcengine'
      ? getVolcengineSeedanceCapability(params.model)
      : undefined;
    const maxDuration = grsaiFrameFields ? grsaiCapability.maxDuration : volcengineCapability?.maxDuration;
    const preservesAutomaticDuration = volcengineCapability?.automaticDurationValue !== undefined
      && (params.seedanceDuration === volcengineCapability.automaticDurationValue
        || (params.seedanceDuration === undefined && params.videoFrames === undefined));
    // 新 GRSAI 合同在适配器校验用户指定的精确时长；仅旧帧数需要提前换算。
    const preservesGrsaiDuration = grsaiFrameFields && (params.seedanceDuration !== undefined || params.videoFrames === undefined);
    const seedanceDuration = preservesAutomaticDuration || preservesGrsaiDuration
      ? params.seedanceDuration
      : resolveVideoDurationSeconds(params.seedanceDuration, params.videoFrames, videoFps, maxDuration);
    params = {
      ...params,
      videoFps,
      seedanceDuration,
      videoFrames: seedanceDuration === undefined || seedanceDuration < 0
        ? params.videoFrames
        : videoFramesFromDuration(seedanceDuration, videoFps, maxDuration),
    };
  }
  const { model, provider } = params;
  // 镜头行与所有 IO 文本先展开，再统一提取本地模型引用，避免 token 进入媒体上传或其他厂商。
  const cameraState = useAppStore.getState();
  const shotOptions = { durationSeconds: params.seedanceDuration, cameraSettings: cameraState.nodes.find((node) => node.id === params.nodeId)?.data.cameraSettings };
  const expandedPrompt = expandShotlistRowMentions(params.prompt, cameraState.nodes, shotOptions);
  const expandedInputs = params.workflowInputs && Object.fromEntries(Object.entries(params.workflowInputs)
    .map(([key, value]) => [key, typeof value === 'string'
      ? expandShotlistRowMentions(value, cameraState.nodes, shotOptions) : value]));
  const refmodInputs = resolveComfyRefmodMentionInputs({ prompt: expandedPrompt, workflowInputs: expandedInputs, manual: params.comfyRefmods });
  let rawPrompt = refmodInputs.prompt;
  const rawWorkflowPrompt = rawPrompt;
  if (isRunningHubWorkflow(useAppStore.getState().workflows.find((workflow) => workflow.id === params.workflowId))) {
    rawPrompt = splitRunningHubPrompt(rawWorkflowPrompt).prompt;
  }
  params = { ...params, prompt: rawPrompt,
    ...(expandedInputs ? { workflowInputs: refmodInputs.workflowInputs } : {}),
    ...(refmodInputs.comfyRefmods.length ? { comfyRefmods: refmodInputs.comfyRefmods } : {}),
  };
  if (`${rawPrompt}\n${JSON.stringify(params.workflowInputs ?? {})}`.includes('@drama{global/')
    || hasScriptImageReference(rawPrompt, cameraState.nodes, true)) {
    const owner = useAppStore.getState();
    await owner.loadGlobalDramaAssets();
    if (signal?.aborted) throw new DOMException('请求已取消', 'AbortError');
    if (useAppStore.getState().currentProjectId !== owner.currentProjectId) throw new Error('项目已切换，请重新生成视频');
  }
  if (params.comfyRefmods?.length) {
    const captured = useAppStore.getState();
    const workflow = captured.workflows.find((item) => item.id === params.workflowId);
    if (!workflow || (workflow.adapterType && workflow.adapterType !== 'comfyui')) {
      throw new Error('RefMod 仅能用于本地 ComfyUI 工作流，请切换工作流或移除 RefMod');
    }
    if (params.comfyRefmods.some((ref) => ref.workflowId !== undefined && ref.workflowId !== workflow.id)) {
      throw new Error('ComfyUI 角色引用属于其他工作流，请删除后重新 @ 选择');
    }
    const capturedNodeId = params.nodeId;
    const capturedNode = captured.nodes.find((node) => node.id === capturedNodeId);
    const projectId = captured.currentProjectId;
    if (!capturedNode || capturedNode.type !== 'ai-video' || capturedNode.data.role === 'source' || !projectId
      || videoInputData(capturedNode, captured).workflowId !== params.workflowId) {
      throw new Error('ComfyUI 角色引用需要项目中的视频生成节点，请先选择本地视频工作流');
    }
    const revision = captured.getCurrentRevision();
    const fingerprint = videoInputFingerprint(capturedNode, captured);
    const previousBeforeSubmit = beforeSubmit;
    beforeSubmit = async () => {
      await previousBeforeSubmit?.();
      const current = useAppStore.getState();
      const node = current.nodes.find((item) => item.id === capturedNodeId);
      if (current.currentProjectId !== projectId || current.getCurrentRevision() !== revision || !node
        || node.type !== 'ai-video' || node.data.role === 'source'
        || videoInputFingerprint(node, current) !== fingerprint) {
        throw new Error('项目、视频节点或角色引用已变化，请重新生成');
      }
    };
    if (isNativeVideoSubmissionGuard(previousBeforeSubmit)) registerNativeVideoSubmissionGuard(beforeSubmit);
  }
  // 解析 @{nodeId:label} 引用为对应节点的实际输出内容
  const scriptHasMentions = referencedScripts(rawPrompt, cameraState.nodes)
    .some((script) => script.hasGeneratedSupplement || script.mentions.length);
  const prompt = scriptHasMentions ? rawPrompt : await resolveNodeReferencesAsync(rawPrompt);
  signal?.throwIfAborted();

  // ComfyUI 工作流执行路径：连线音频兜底填充工作流的 audio IO 节点（唇形同步等）
  if (params.workflowId) {
    const workflow = useAppStore.getState().workflows.find((item) => item.id === params.workflowId);
    const runninghubWorkflow = isRunningHubWorkflow(workflow);
    const referenceInput = await resolveVideoReferenceInput(rawPrompt, params.nodeId, params.referenceMedia ?? [], {
      signal, promptFirst: !workflow?.adapterType || workflow.adapterType === 'comfyui',
      preserveDeclaredRoles: provider === 'workflow-api' || runninghubWorkflow, target: 'local',
      provider: runninghubWorkflow ? 'runninghub' : provider,
      legacyPrompt: workflow?.adapterType === 'workflow-api' || runninghubWorkflow ? undefined : prompt,
    });
    const references = referenceInput.references ?? [];
    const videoUrls = getMediaReferenceUrls(references, 'video', 'local');
    if (workflow?.adapterType === 'workflow-api') {
      const outputs = await executeWorkflowApi({ workflowId: params.workflowId, nodeId: params.nodeId, beforeSubmit,
        taskContext: params.workflowApiTaskContext, prompt: referenceInput.prompt, inputs: {
          ...parseWorkflowApiFields(params.workflowInputs, workflow.workflowApi),
          ...(workflow.workflowApi?.version === 2 || params.seedanceDuration === undefined ? {} : { duration: params.seedanceDuration }),
          ...(workflow.workflowApi?.version === 2 || params.seedanceResolution === undefined ? {} : { resolution: params.seedanceResolution }),
          ...(workflow.workflowApi?.version === 2 || params.seedanceRatio === undefined ? {} : { ratio: params.seedanceRatio }),
        }, references: {
          image: getMediaReferenceUrls(references, 'image', 'local'), video: videoUrls,
          audio: getMediaReferenceUrls(references, 'audio', 'local'),
        } }, signal);
      const projectId = params.workflowApiTaskContext?.projectId ?? useAppStore.getState().currentProjectId;
      const trackingId = params.nodeId ?? `workflow-api-message-${params.workflowApiTaskContext?.messageId}`;
      const task = projectId ? getPendingTasksForProject(projectId).find((item) => item.nodeId === trackingId && item.taskType === 'workflow-api') : undefined;
      return { url: outputs[0].url, workflowApiOutputs: outputs, workflowApiTaskId: task?.taskId };
    }
    if (provider === 'workflow-api' || (workflow?.adapterType && !['comfyui', 'runninghub'].includes(workflow.adapterType))) throw new Error('工作流定义缺失或执行类型不支持');
    if (isRunningHubWorkflow(workflow)) {
      const outputs = await executeRunningHubWorkflow({ ...params, workflowId: params.workflowId, rawWorkflowPrompt, beforeSubmit, prompt: referenceInput.prompt, kind: 'video', references: {
        image: getMediaReferenceUrls(references, 'image', 'local'), video: videoUrls, audio: getMediaReferenceUrls(references, 'audio', 'local'),
      } }, signal);
      return { url: outputs[0].url, runninghubOutputs: outputs };
    }
    const comfyArgs = [
      { ...params, prompt: referenceInput.prompt },
      signal,
      getMediaReferenceUrls(references, 'audio', 'local'),
      {
        imageUrls: getMediaReferenceUrls(references, 'image', 'local'),
        videoUrls,
      },
    ] as const;
    return beforeSubmit
      ? executeComfyUIVideoGenerate(...comfyArgs, beforeSubmit)
      : executeComfyUIVideoGenerate(...comfyArgs);
  }

  if (provider === 'workflow-api') throw new Error('请先配置并选择工作流 API');
  const registeredAdapter = mediaProviderRegistry.getVideoAdapter(provider);
  if (registeredAdapter) {
    return registeredAdapter.generateVideo({
      params,
      prompt,
      resolveReferenceInput: async () => {
        return resolveVideoReferenceInput(rawPrompt, params.nodeId, params.referenceMedia ?? [], {
          signal, target: provider === 'runninghub' || provider === 'muse' ? 'local' : 'remote',
          preserveDeclaredRoles: provider === 'runninghub' || provider === 'muse',
          provider,
          apimartModel: provider === 'apimart' ? extractModelName(model, provider) : undefined,
          frameFields: grsaiFrameFields,
          preferLocalMedia: grsaiFrameFields,
          roleAwareReferences: grsaiFrameFields || provider === 'runninghub',
        });
      },
      signal,
      beforeSubmit,
    });
  }

  // 即梦视频：按参考素材自动路由文生、图生、首尾帧或全模态 CLI 子命令
  if (provider === 'dreamina') {
    const referenceInput = await resolveVideoReferenceInput(rawPrompt, params.nodeId, params.referenceMedia ?? [], { provider, signal });
    const dreaminaPrompt = referenceInput.prompt;
    if (!dreaminaPrompt.trim()) throw new Error('提示词不能为空');
    const capability = getDreaminaVideoCapability(model);
    assertVideoReferenceLimits(referenceInput, capability, '即梦当前视频模型');
    return generateDreaminaVideo({
      beforeSubmit,
      prompt: dreaminaPrompt,
      model,
      references: referenceInput.references ?? [],
      nodeId: params.nodeId,
      ratio: params.seedanceRatio,
      duration: params.seedanceDuration,
      resolution: params.seedanceResolution,
    }, signal);
  }

  // ── 火山方舟 Seedance 视频生成 ──
  if (provider === 'volcengine') {
    const config = useAppStore.getState().config;
    const providerConfig = config.providers.volcengine;
    const apiKey = providerConfig?.apiKey || '';
    if (!apiKey) {
      throw new Error('未配置 火山方舟 的 API Key\n请在「设置 → API Key」中配置');
    }
    const baseUrl = (providerConfig?.baseUrl || DEFAULT_BASE_URLS.volcengine || '').replace(/\/+$/, '');
    if (!baseUrl) {
      throw new Error('未配置 火山方舟 的服务地址\n请在「设置 → API Key」中添加');
    }
    const modelName = extractModelName(model, provider);
    const referenceInput = await resolveVideoReferenceInput(rawPrompt, params.nodeId, params.referenceMedia ?? [], { provider, signal, target: 'local' });
    const assetReferences = (referenceInput.references ?? []).filter((reference) => reference.provider === 'volcengine');
    const isSeedance25 = isVolcengineSeedance25Model(modelName);
    const capability = getVolcengineSeedanceCapability(modelName);
    if (assetReferences.length > 0 && !capability) {
      throw new Error('火山方舟虚拟人像库素材仅支持 Seedance 2.0 和 Seedance 2.5 模型');
    }
    const projectName = providerConfig?.assetLibrary?.projectName?.trim() || 'default';
    const invalidProjectReference = assetReferences.find((reference) => reference.projectName !== projectName);
    if (invalidProjectReference) {
      throw new Error(`方舟素材“${invalidProjectReference.assetId || '未知素材'}”属于项目 ${invalidProjectReference.projectName || '未知'}，当前连接项目为 ${projectName}`);
    }
    if (assetReferences.length > 0) {
      const library = providerConfig?.assetLibrary;
      if (!library?.enabled) throw new Error('请先在火山方舟编辑连接中启用虚拟人像库');
      const secretName = (value: string | undefined, fallback: string) => value?.startsWith('secret:') ? value.slice(7) : value || fallback;
      const [accessKeyId, secretAccessKey] = await Promise.all([
        readAppSecret(secretName(library.accessKeyIdRef, 'provider/volcengine/asset-library/access-key')),
        readAppSecret(secretName(library.secretAccessKeyRef, 'provider/volcengine/asset-library/secret-key')),
      ]);
      if (!accessKeyId || !secretAccessKey) throw new Error('请先保存虚拟人像库 AK/SK');
      const assetOptions = { accessKeyId, secretAccessKey, projectName, region: library.region || 'cn-beijing', baseUrl: library.apiBaseUrl, signal };
      for (const reference of assetReferences) {
        if (!reference.assetId) throw new Error('方舟虚拟人像素材缺少 Asset ID，请重新选择');
        const detail = await getAsset(assetOptions, reference.assetId);
        if (detail.status !== 'Active') throw new Error(`方舟素材“${detail.name || reference.assetId}”当前状态为 ${detail.status}，仅 Active 素材可用于生成`);
      }
    }
    if (capability) {
      assertVideoReferenceLimits(referenceInput, capability, '火山方舟当前视频模型');
    }
    if (!isSeedance25) {
      assertVideoOperationSupported(referenceInput, '火山方舟当前视频接口');
    }
    const resolvedPrompt = referenceInput.prompt;
    const requestReferences = (referenceInput.references ?? [])
      .filter((reference) => isSeedance25 || reference.kind !== 'video');
    if (!resolvedPrompt.trim() && requestReferences.length === 0) {
      throw new Error('提示词不能为空');
    }
    const preserveFrameRoles = hasManualFrameRoles([
      ...(params.referenceMedia ?? []),
      ...resolveVideoNodeReferences(params.nodeId),
    ]);
    const remoteReferences = await mapSequentially(requestReferences, async (reference) => {
      if (reference.provider === 'volcengine') {
        if (!reference.assetId || reference.url !== `asset://${reference.assetId}`) {
          throw new Error('方舟虚拟人像素材引用无效，请从素材库重新选择');
        }
        return reference;
      }
      const sourceUrl = getMediaReferenceUrl(reference);
      const url = reference.kind === 'image'
        ? (await resolveImageUrlArray([sourceUrl], 'volcengine', signal))[0]
        : await resolveMediaReferenceUrl(sourceUrl, {
          provider: 'volcengine',
          kind: reference.kind,
          mode: 'publicUrl',
          signal,
        });
      return { ...reference, url };
    }, signal);
    return generateVolcengineVideo(
      apiKey,
      baseUrl,
      modelName,
      resolvedPrompt,
      remoteReferences,
      preserveFrameRoles,
      params,
      signal,
      beforeSubmit,
      undefined,
    );
  }

  // ── 通用模型视频生成 ──
  if (provider === 'general') {
    let gm = resolveGeneralModel(model);
    if (!gm) throw new Error('未找到该通用模型配置\n请在「设置 → API Key」中检查');
    const connection = resolveGeneralModelConnection(model);
    if (!connection) throw new Error(`通用模型 "${gm.name}" 的连接配置不存在`);
    if (!connection.baseUrl) throw new Error(`通用模型 "${gm.name}" 未配置接口地址`);
    const catalogId = connection.definition?.id ?? resolveProviderCatalogId(connection.providerConfigId, connection.provider);
    if (catalogId === 'beatapi') assertBeatapiBuiltInBaseUrl(gm.modelId, connection.baseUrl);
    const sand = sandSite(catalogId, gm.modelId);
    const gateway = magiVideoGateway(catalogId, gm.modelId);
    if (sand || gateway) {
      const origin = sand ? assertSandOrigin(catalogId, connection.baseUrl) : assertMagiGatewayOrigin(gateway!, connection.baseUrl);
      const executionProfile = sand ? sandProfile(catalogId, gm.modelId) : gm.executionProfile;
      const capability = resolveConfiguredVideoCapability(catalogId, gm.modelId, executionProfile, gm.videoCapability);
      const sourceModel = gm;
      const projectId = useAppStore.getState().currentProjectId;
      if (!projectId || !params.nodeId) throw new Error('MAGI-2 需要可以保留原任务的项目，请从项目内生成');
      const assertCurrent = () => {
        signal?.throwIfAborted();
        const current = useAppStore.getState();
        if (current.currentProjectId !== projectId) throw new Error('MAGI-2 原项目已切换');
        if (current.config.providers[connection.providerConfigId] !== connection.provider
          || !current.config.generalModels?.includes(sourceModel)) throw new Error('MAGI-2 原模型或连接已变化');
      };
      const references = await resolveVideoReferenceInput(rawPrompt, params.nodeId, params.referenceMedia ?? [],
        { signal, preserveDeclaredRoles: true, provider, target: 'local', preferLocalMedia: true, roleAwareReferences: true });
      const input = (references.references ?? referencesFromLegacyInput(references)).map((reference) =>
        ({ ...reference, url: getMediaReferenceUrl(reference) }));
      const request = resolveCanonicalVideoRequest({ ...params, model: gm.modelId, prompt: references.prompt },
        { references: input, capability });
      let compiled = gateway && gateway.id !== 'beatapi' ? compileMagiGatewayRequest(gateway, request) : undefined;
      if (sand) {
        assertSandReferenceLayout(request.prompt, request.references.all, sand.variant);
        assertSandReferenceSources(request.references.all);
      }
      if (gateway?.id === 'beatapi') assertSandReferenceLayout(request.prompt, request.references.all, 'ark');
      await assertVideoInputConstraints(references, capability, gm.name, { signal });
      await beforeSubmit?.();
      assertCurrent();
      if (gateway?.id === 'beatapi') {
        const uploaded = await prepareBeatApiReferences(request.references.all, connection.apiKey, assertCurrent, signal);
        const canonical = resolveCanonicalVideoRequest({ ...params, model: gm.modelId, prompt: references.prompt },
          { references: uploaded, capability });
        compiled = compileMagiGatewayRequest(gateway, canonical);
      }
      const variables = compiled?.variables ?? sandVariables(request, sand!.variant,
        await prepareSandAssets(request.references.all, origin, connection.apiKey, assertCurrent, signal));
      assertCurrent();
      const urls = await runConfiguredModelProtocol({
        model: { ...gm, executionProfile: compiled?.executionProfile ?? executionProfile },
        category: 'video', nodeId: params.nodeId, signal, beforeSubmit, variables, assertConnectionCurrent: assertCurrent,
      });
      if (!urls[0]) throw new Error('MAGI-2 未返回原任务的视频结果');
      return { url: urls[0], taskReceipt: urls.taskReceipt, mediaDownloadAccess: urls.mediaDownloadAccess };
    }
    if (catalogId === 'minimax') gm = { ...gm, executionProfile: resolveMinimaxExecutionProfile(gm.modelId, gm.executionProfile) };
    if (catalogId === 'tianhe') gm = { ...gm, executionProfile: resolveTianheVideoExecutionProfile(gm.modelId, gm.executionProfile) };
    const usesMinimaxProtocol = catalogId === 'minimax' && usesMinimaxModelProtocol(gm.modelId, gm.executionProfile);
    const usesTianheProtocol = catalogId === 'tianhe' && usesTianheVideoProtocol(gm.modelId, gm.executionProfile);
    const usesMetasoProtocol = catalogId === 'metaso'
      && METASO_MODEL_MANIFEST.some((entry) => entry.category === 'video' && entry.id === connection.model.modelId);
    const usesMetasoH3 = usesMetasoProtocol && gm.modelId === METASO_H3_VIDEO;
    const usesMetasoHappyWan = usesMetasoProtocol && gm.modelId === METASO_HAPPYWAN;
    const usesMetasoSeedanceMini = usesMetasoProtocol && gm.modelId === 'seedance-2.0-mini';
    const usesCccProtocol = catalogId === 'cccapi' && usesCccVideoProtocol(gm.modelId, gm.executionProfile);
    const cccH3 = usesCccProtocol && gm.modelId === CCC_VIDEO_H3_MODEL_ID;
    const cccNative = usesCccProtocol && usesCccMetasoV2Model(gm.modelId);
    const supportsMetasoLocalReference = ({ kind, role }: MediaReference) => usesMetasoH3
      || (usesMetasoSeedanceMini && ((kind === 'image' && role === 'reference') || kind === 'audio'));
    if (usesMinimaxProtocol) resolveMinimaxBaseUrl(connection.baseUrl);
    if (usesCccProtocol && !connection.apiKey.trim()) throw new Error('请填写当前 CCC 视频分组的 API Key');
    if (usesMetasoProtocol) {
      assertMetasoBaseUrl(connection.baseUrl);
      if (!connection.apiKey.trim()) throw new Error('请填写当前秘塔连接的 API Key');
    }
    const assertMetasoConnectionCurrent = () => {
      if (useAppStore.getState().config.providers[connection.providerConfigId] !== connection.provider
        || resolveGeneralModel(model) !== gm) throw new Error('秘塔模型或连接配置已变化，请重新发起生成');
    };
    const tianheFrameModel = catalogId === 'tianhe' && gm.modelId === 'MiniMax-H3-FL2VA';
    const isToapis = catalogId === 'toapis';
    const isLibapi = catalogId === 'libapi';
    const usesRelayonProtocol = catalogId === 'relayonapi' && usesRelayonModelProtocol(gm.modelId, gm.executionProfile);
    const usesRelayonUpload = usesRelayonProtocol && isRelayonOfficialBaseUrl(connection.baseUrl);
    const klingContract = catalogId === 'kling' ? resolveKlingModelContract(gm.modelId, gm.executionProfile) : undefined;
    const klingFrameMode = klingContract?.videoFrameMode;
    const usesAigcsiProtocol = catalogId === 'aigc-si' && usesAigcsiModelProtocol(gm.modelId, gm.executionProfile);
    const policy = getProviderPolicy(catalogId);
    const usesNextRouter = catalogId === 'next-router' && usesNextRouterVideoProtocol(gm.modelId, gm.executionProfile);
    // Next Router 只内联本机图片，不能将带本地副本的 HTTPS 音视频一并改成文件。
    const inlineReferences = policy.referenceTransport === 'inline-data' || usesNextRouter;
    const publicUrlProvider = policy.upload || (usesRelayonProtocol && policy.referenceTransport === 'public-url')
      ? connection.providerConfigId : undefined;
    const usesLibapiProtocol = isLibapi && usesLibapiModelProtocol(gm.modelId, gm.executionProfile);
    const videoCapability = resolveConfiguredVideoCapability(catalogId, gm.modelId, gm.executionProfile, gm.videoCapability ?? klingContract?.videoCapability);
    const fileCandidate = gm.executionProfile?.preset === 'custom' && (!connection.definition || catalogId === 'custom-openai')
      ? gm.executionProfile.protocol : undefined;
    const usesGrsaiH3 = usesGrsaiH3Protocol(fileCandidate);
    const imagineArt = catalogId === 'imagineart';
    const preserveFrameUrls = imagineArt || catalogId === 'replicate' || catalogId === 'beatapi' || usesNextRouter;
    const customFiles = fileCandidate?.submit?.bodyEncoding === 'multipart' && hasProtocolMediaFileFields(fileCandidate);
    const referenceInput = await resolveVideoReferenceInput(
      rawPrompt,
      params.nodeId,
      params.referenceMedia ?? [],
      { signal, preserveDeclaredRoles: true, sortKeyframes: usesLibapiProtocol, matchPromptImages: usesNextRouter,
        roleAwareReferences: tianheFrameModel || usesMetasoProtocol || cccH3 || preserveFrameUrls, cccH3, klingFrameMode, provider,
        ...(usesMetasoH3 || cccNative || policy.referenceTransport === 'inline-data' || policy.referenceTransport === 'request-files' || klingFrameMode || customFiles
          ? { target: 'local', preferLocalMedia: true } : {}) },
    );
    if (usesGrsaiH3) assertGrsaiH3References(referenceInput);
    const canonicalParams = {
      ...params,
      model: gm.modelId,
      prompt: referenceInput.prompt,
      ...(imagineArt ? { seedanceResolution: imagineArtResolution(gm.modelId, params.seedanceResolution) } : {}),
      ...((usesMetasoProtocol || usesGrsaiH3 || usesNextRouter) && params.seedanceResolution ? {
        seedanceResolution: videoCapability?.resolutions?.find((resolution) =>
          resolution.toLowerCase() === params.seedanceResolution?.toLowerCase()) ?? params.seedanceResolution,
      } : {}),
    };
    const originalReferences = referenceInput.references ?? referencesFromLegacyInput(referenceInput);
    if (catalogId === 'replicate') assertReplicateVideoInput(gm.modelId, originalReferences, referenceInput.prompt, params.seedanceDuration);
    // 所有能力和组合错误都必须在素材上传或付费提交前失败。
    if (imagineArt) {
      assertImagineArtFrames(gm.modelId, originalReferences);
      assertImagineArtImageUrls(gm.modelId, referenceInput.imageUrls, 'source');
    }
    const preflight = resolveCanonicalVideoRequest(canonicalParams, {
      references: originalReferences,
      capability: videoCapability,
    });
    const grsaiOutput = usesGrsaiH3 ? resolveGrsaiVideoOutput('minimax-h3',
      getGrsaiH3Capability(preflight.output.resolutionPreset ?? undefined), {
        resolution: preflight.output.resolutionPreset, ratio: preflight.output.aspectRatio, duration: preflight.output.durationSeconds,
      }) : undefined;
    if (cccNative) {
      assertCccLocalVideoReferences(preflight.references.all);
      await assertVideoInputConstraints(referenceInput, videoCapability, gm.name, { signal });
      const urls = await runConfiguredModelProtocol({
        model: gm, category: 'video', nodeId: params.nodeId, beforeSubmit, signal,
        variables: {}, cccMetasoV2: preflight,
        assertConnectionCurrent: () => {
          signal?.throwIfAborted();
          if (useAppStore.getState().config.providers[connection.providerConfigId] !== connection.provider
            || resolveGeneralModel(model) !== gm) throw new Error('CCC 秘塔原生视频 原模型或连接已变化，未提交请求');
        },
      });
      const url = urls[0];
      if (!url) throw new Error('原 CCC 秘塔原生视频 任务未交付视频');
      return { url, ...(urls.taskReceipt ? { taskReceipt: urls.taskReceipt } : {}),
        ...(urls.mediaDownloadAccess ? { mediaDownloadAccess: urls.mediaDownloadAccess } : {}) };
    }
    const cccLocalReferences = cccH3
      ? preflight.references.all.filter((ref) => !!localMediaUrlToPath(ref.url)) : [];
    const cccLocalSet = new Set(cccLocalReferences);
    const cccCanvas = cccLocalReferences.length ? captureLegacyCanvasContext(useAppStore.getState()) : null;
    const cccState = useAppStore.getState();
    const cccProject = cccState.currentProjectId;
    const cccNode = cccLocalReferences.length && params.nodeId ? cccState.nodes.find((node) => node.id === params.nodeId) : undefined;
    const cccFingerprint = cccNode ? videoInputFingerprint(cccNode, cccState) : undefined;
    const assertCccConnectionCurrent = () => {
      signal?.throwIfAborted();
      const current = useAppStore.getState();
      if (current.config.providers[connection.providerConfigId] !== connection.provider || resolveGeneralModel(model) !== gm
        || current.currentProjectId !== cccProject
        || !cccCanvas || !isProjectExpectedContextCurrent(cccCanvas, current)
        || !cccNode || !cccProject || !current.nodes.some((node) => node.id === cccNode.id && node.type === 'ai-video'
          && node.data.role !== 'source' && videoInputFingerprint(node, current) === cccFingerprint)) {
        throw new Error('CCC H3 原画布、节点或连接已变化，请重新发起生成');
      }
    };
    if (usesCccProtocol) {
      if (!cccH3 && preflight.references.all.length) throw new Error('该 CCC 视频模型当前仅支持文生视频');
      if (!cccLocalReferences.length) {
        assertCccVideoReferences(preflight.references.all);
      } else {
        if (cccCanvas?.modelGeneration !== 1 || !isNativeVideoSubmissionGuard(beforeSubmit)) {
          throw new Error('CCC H3 本地参考需要从新项目的原画布视频节点发起；旧项目可使用公网 HTTPS 素材');
        }
        if (connection.provider.cccGroup?.trim() !== '视频'
          || connection.baseUrl.trim().replace(/\/+$/, '') !== CCC_VIDEO_REFERENCE_ORIGIN + '/v1') {
          throw new Error('CCC H3 本地参考仅支持官方「视频」分组连接');
        }
        const { all, images, videos } = preflight.references;
        const frames = images.filter((ref) => ref.role === 'first_frame' || ref.role === 'last_frame');
        if (all.length > 12 || frames.length && videos.length) {
          throw new Error('CCC H3 本地参考最多 12 项，首帧或尾帧不能与参考视频混用');
        }
        if (new Set(frames.map((ref) => ref.role)).size !== frames.length
          || new Set(cccLocalReferences.map((ref) => ref.kind + ':' + ref.url)).size !== cccLocalReferences.length) {
          throw new Error('CCC H3 首尾帧各只能设置一个位置，且同一个本地文件只能使用一次');
        }
        assertCccVideoReferences(all.filter((ref) => !cccLocalSet.has(ref)));
        assertCccConnectionCurrent();
        await assertVideoInputConstraints(referenceInput, videoCapability, gm.name, { signal });
        assertCccConnectionCurrent();
        await beforeSubmit?.();
        assertCccConnectionCurrent();
        await assertCccVideoReferenceCapability(connection.apiKey, signal);
        assertCccConnectionCurrent();
      }
    }
    if (tianheFrameModel) {
      const frames = preflight.references.all;
      if (frames.some(({ kind, role }) => kind !== 'image' || (role !== 'first_frame' && role !== 'last_frame'))) {
        throw new Error('天河 FL2VA 只接收首帧或尾帧图片，请设置图片角色，或改用 Ref2VA 引用普通素材');
      }
      if (new Set(frames.map(({ role }) => role)).size < frames.length) {
        throw new Error('天河 FL2VA 的首帧和尾帧各只能设置一张图片');
      }
      if (usesTianheProtocol && frames.some(({ role }) => role === 'last_frame') && !frames.some(({ role }) => role === 'first_frame')) {
        throw new Error('天河 FL2VA 使用尾帧时必须同时提供首帧');
      }
    }
    if (klingFrameMode === 'single' && preflight.references.images[0]?.role === 'last_frame') {
      throw new Error('Kling 4.0 Flash 仅支持首帧，请将尾帧改为首帧或切换到多关键帧模型');
    }
    if (isToapis) assertToapisVideoInput(preflight);
    if (usesLibapiProtocol) assertLibapiVideoInput(preflight);
    if (usesAigcsiProtocol) aigcsiVideoVariables(buildCanonicalVideoProtocolVariables(preflight), gm.modelId);
    if (usesRelayonProtocol) {
      // 先检查素材角色与组合，避免上传完成后才发现内置合同接不住首尾帧。
      relayonVideoVariables(gm.modelId, buildCanonicalVideoProtocolVariables(preflight));
      const fileKinds = getRelayonVideoFileKinds(gm.modelId, gm.executionProfile);
      for (const reference of originalReferences) {
        const url = getMediaReferenceUrl(reference);
        if (usesRelayonUpload && isRemoteMediaUrl(url) && !/^https:\/\//i.test(url)) {
          throw new Error('万象视频远程参考素材需要可公开访问的 HTTPS 地址');
        }
        if (!isRemoteMediaUrl(url) && !fileKinds.includes(reference.kind)) {
          const label = reference.kind === 'image' ? '图片' : reference.kind === 'video' ? '视频' : '音频';
          throw new Error(`万象模型“${gm.modelId}”尚未公开${label}文件直传合同，请使用可公开访问的 HTTPS 素材地址；不会回退到图床`);
        }
      }
    }
    if (usesMinimaxProtocol) {
      minimaxVideoVariables(preflight, buildCanonicalVideoProtocolVariables(preflight));
    }
    if (catalogId === 'beatapi') assertBeatapiVideoInput(preflight);
    if (usesNextRouter && gm.executionProfile) {
      gm = { ...gm, executionProfile: nextRouterVideoProfile(preflight, gm.executionProfile) };
    }
    if (usesMetasoProtocol) {
      assertMetasoVideoInput(preflight);
      for (const reference of originalReferences) {
        if ([reference.url, reference.sourceUrl].some((value) => /^mm_file:/i.test(value?.trim() ?? ''))) {
          throw new Error('秘塔私有文件引用只用于当前连接的上传结果，请重新导入素材');
        }
        const source = getMediaReferenceUrl(reference);
        if ((supportsMetasoLocalReference(reference) || usesMetasoHappyWan && reference.kind === 'image')
          && isLocalMediaUrl(source)) continue;
        const url = isRemoteMediaUrl(source) ? new URL(source) : undefined;
        if (url?.protocol !== 'https:' || url.username || url.password) {
          throw new Error(usesMetasoH3 ? '秘塔 H3 参考素材须为本机文件或可公开访问的 HTTPS 地址'
            : usesMetasoHappyWan ? '秘塔 HappyWan 支持本机参考图，参考视频和音频须为可公开访问的 HTTPS 地址'
              : '秘塔 Seedance 参考素材须为可公开访问的 HTTPS 地址');
        }
      }
      const videoConstraints = videoCapability?.inputConstraints?.referenceVideo;
      const totalDuration = videoConstraints?.totalDurationSeconds;
      // 单个 H3 视频可达 15.5 秒，多段参考视频的总时长上限为 15 秒。
      const validationCapability = usesMetasoH3 && preflight.references.videos.length > 1 ? {
        ...videoCapability,
        inputConstraints: { ...videoCapability?.inputConstraints, referenceVideo: {
          ...videoConstraints, totalDurationSeconds: { ...totalDuration, max: Math.min(totalDuration?.max ?? 15, 15) },
        } },
      } : videoCapability;
      await assertVideoInputConstraints(referenceInput, validationCapability, gm.name, { signal });
    }
    if (policy.upload === 'minimax') {
      if (originalReferences.some((reference) => /^mm_file:/i.test(reference.url))) {
        throw new Error('MiniMax 私有文件引用只用于当前连接的上传结果，请重新引用本地素材后生成');
      }
      if (originalReferences.some((reference) => isRemoteMediaUrl(getMediaReferenceUrl(reference))
        && !/^https:\/\//i.test(getMediaReferenceUrl(reference)))) {
        throw new Error('MiniMax 公网参考素材必须使用 HTTPS 地址，或重新导入本地素材直传官方');
      }
      // 私有文件 ID 无法由浏览器探测；在官方上传之前校验原素材，后续只替换传输地址。
      await assertVideoInputConstraints(referenceInput, videoCapability, gm.name, { signal });
    }
    const protocol = resolveModelExecutionProfile(gm.executionProfile);
    if (protocol) {
      const relayonUpload = cccLocalReferences.length
        ? await prepareRelayonVideoUpload(cccLocalReferences, signal, CCC_VIDEO_REFERENCE_ORIGIN)
        : usesRelayonUpload ? await prepareRelayonVideoUpload(originalReferences, signal) : undefined;
      try {
        const inlineLimit = inlineReferences ? videoCapability?.inputConstraints?.maxBase64DecodedBytes : undefined;
        const totalLimit = usesNextRouter ? IMAGE_GENERATION_DATA_URL_BUDGET.maxTotalBytes : MEDIA_DATA_URL_TOTAL_MAX_BYTES;
        const dataUrlBudget = createMediaDataUrlBudget('本次视频模型参考媒体', Math.min(totalLimit, inlineLimit ?? totalLimit));
        let remoteReferences: MediaReference[];
        let multipartVariables: ModelProtocolVariables | undefined;
        let fileValidationUrls: Pick<VideoGenerationReferenceInput, 'imageUrls' | 'videoUrls' | 'audioUrls'> | undefined;
        if (usesCccProtocol) {
          if (cccLocalReferences.length) {
            if (!relayonUpload || relayonUpload.references.length !== cccLocalReferences.length) {
              throw new Error('CCC H3 未能完整准备原本地参考文件');
            }
            assertCccConnectionCurrent();
            const prepared = new Map(cccLocalReferences.map((ref, index) => [ref, relayonUpload.references[index]]));
            remoteReferences = preflight.references.all.map((ref) => prepared.get(ref) ?? ref);
          } else remoteReferences = preflight.references.all;
        } else if (usesMetasoProtocol) {
          remoteReferences = await mapSequentially(originalReferences, async (reference) => {
            assertMetasoConnectionCurrent();
            const source = getMediaReferenceUrl(reference);
            if (usesMetasoHappyWan && reference.kind === 'image' && isLocalMediaUrl(source)) {
              const url = await readFileToDataUrl(source, { kind: 'image', signal, dataUrlBudget });
              if (!url || !/^data:image\//i.test(url)) throw new Error('无法读取秘塔 HappyWan 的本机参考图，请重新导入');
              return { ...reference, url, sourceUrl: url };
            }
            const url = supportsMetasoLocalReference(reference) && isLocalMediaUrl(source)
              ? await uploadMetasoVideoReference(source, connection.providerConfigId, reference.kind, signal,
                usesMetasoSeedanceMini ? 'seedance-mini' : 'h3')
              : source;
            return { ...reference, url, sourceUrl: url };
          }, signal);
        } else if (relayonUpload) {
          remoteReferences = relayonUpload.references;
          // 时长、宽高等模型要求仍由原素材校验，文件标记只用于提交。
          fileValidationUrls = referenceInput;
        } else if (customFiles) {
          const prepared = await prepareCustomVideoFiles(protocol, preflight, connection.providerConfigId, dataUrlBudget, signal);
          remoteReferences = prepared.references;
          multipartVariables = prepared.variables;
          fileValidationUrls = prepared.validation;
        } else if (inlineReferences) {
          // H3 一次请求只用一种参考素材传输。含本地文件时，把同组的公网引用也读成文件。
          const useTianheFiles = usesTianheProtocol && (tianheFrameModel || preflight.references.all.some(({ url }) => !isRemoteMediaUrl(url)));
          remoteReferences = await mapSequentially(preflight.references.all, async (reference) => {
            if (useTianheFiles && isRemoteMediaUrl(reference.url)) {
              const dataUrl = await readFileToDataUrl(reference.url, { kind: reference.kind, signal, dataUrlBudget });
              if (!dataUrl || !isMediaDataUrl(dataUrl)) throw new Error('天河 H3 无法读取混合引用中的公网素材，请重新导入后再生成');
              return { ...reference, url: dataUrl, sourceUrl: dataUrl };
            }
            const url = await resolveMediaReferenceUrl(reference.url, {
              kind: reference.kind, provider: connection.providerConfigId, mode: 'dataUrl', signal, dataUrlBudget,
            });
            if (usesNextRouter && reference.kind === 'image' && isLocalMediaUrl(reference.url)) assertNextRouterInlineImage(url);
            return { ...reference, url, sourceUrl: url };
          }, signal);
        } else {
          const remoteImageUrls = klingFrameMode
            ? await resolveKlingInlineReferences(getMediaReferenceUrls(originalReferences, 'image', 'local'), signal)
            : usesRelayonProtocol
            ? referenceInput.imageUrls.some((url) => !isRemoteMediaUrl(url))
              ? await resolveImageDataUrlArray(referenceInput.imageUrls, signal, IMAGE_GENERATION_DATA_URL_BUDGET)
              : referenceInput.imageUrls
            : await resolveImageUrlsSequentially(referenceInput.imageUrls, connection.providerConfigId, signal);
          const videoUrls = await resolveGeneralProtocolMediaUrls(
            originalReferences, 'video', dataUrlBudget, signal, publicUrlProvider, usesRelayonProtocol ? connection.providerConfigId : undefined,
          );
          const audioUrls = await resolveGeneralProtocolMediaUrls(
            originalReferences, 'audio', dataUrlBudget, signal, publicUrlProvider, usesRelayonProtocol ? connection.providerConfigId : undefined,
          );
          remoteReferences = replaceReferenceUrls(originalReferences, {
            // 上传列表按地址去重，同一张图仍可分别作为首帧和尾帧。
            image: preserveFrameUrls ? preflight.references.images.map(({ url }) =>
              remoteImageUrls[referenceInput.imageUrls.indexOf(url)]) : remoteImageUrls,
            video: videoUrls,
            audio: audioUrls,
          });
        }
        if (!relayonUpload && usesRelayonProtocol && remoteReferences.some((reference) => !/^https:\/\//i.test(reference.url)
          && !reference.url.toLowerCase().startsWith(`data:${reference.kind}/`))) {
          throw new Error('万象视频参考素材必须是可访问的 HTTPS 地址或对应类型的本地文件；不会回退到图床');
        }
        const canonicalRequest = resolveCanonicalVideoRequest(canonicalParams, {
          references: remoteReferences,
          capability: videoCapability,
        });
        const compatibility = toResolvedVideoCompatibilityValues(canonicalRequest);
        if (imagineArt) assertImagineArtImageUrls(gm.modelId, compatibility.imageUrls, 'request');
        const resolvedReferenceInput = {
          prompt: canonicalRequest.prompt,
          operation: canonicalRequest.operation,
          references: remoteReferences,
          imageUrls: compatibility.imageUrls,
          videoUrls: compatibility.videoUrls,
          audioUrls: compatibility.audioUrls,
        };
        if (policy.upload !== 'minimax' && !usesMetasoProtocol && !cccLocalReferences.length) {
          const validationInput = fileValidationUrls ? { ...resolvedReferenceInput, ...fileValidationUrls } : resolvedReferenceInput;
          await assertVideoInputConstraints(validationInput, videoCapability, gm.name, { signal });
        }
        if (signal?.aborted) throw signal.reason ?? new DOMException('请求已取消', 'AbortError');
        if (beforeSubmit) await beforeSubmit();
        if (signal?.aborted) throw signal.reason ?? new DOMException('请求已取消', 'AbortError');
        if (usesMetasoProtocol) assertMetasoConnectionCurrent();
        const canonicalVariables = buildCanonicalVideoProtocolVariables(canonicalRequest);
        const urls = await runConfiguredModelProtocol({
          model: gm,
          category: 'video',
          nodeId: params.nodeId,
          signal,
          beforeSubmit,
          relayonUpload,
          ...(usesMetasoProtocol ? { assertConnectionCurrent: assertMetasoConnectionCurrent }
            : cccLocalReferences.length ? { assertConnectionCurrent: assertCccConnectionCurrent } : {}),
          variables: klingFrameMode ? klingKeyframeVariables(canonicalVariables, klingFrameMode)
            : isToapis ? toapisVideoVariables(canonicalRequest, canonicalVariables)
            : usesLibapiProtocol ? libapiVideoVariables(canonicalRequest, canonicalVariables)
            : usesRelayonProtocol ? relayonVideoVariables(gm.modelId, canonicalVariables)
            : usesAigcsiProtocol ? aigcsiVideoVariables(canonicalVariables, gm.modelId)
            : usesMinimaxProtocol ? minimaxVideoVariables(canonicalRequest, canonicalVariables)
            : usesTianheProtocol ? tianheVideoVariables(canonicalRequest, canonicalVariables)
            : usesMetasoProtocol ? metasoVideoVariables(canonicalRequest, canonicalVariables)
            : grsaiOutput ? { ...canonicalVariables, ...grsaiOutput }
            : cccH3 ? cccH3VideoVariables(canonicalVariables)
            : catalogId === 'beatapi' ? beatapiVideoVariables(canonicalRequest, canonicalVariables)
            : usesNextRouter ? nextRouterVideoVariables(canonicalRequest, canonicalVariables)
            : catalogId === 'replicate' ? replicateVideoVariables(gm.modelId, canonicalVariables)
            : multipartVariables ? { ...canonicalVariables, ...multipartVariables } : canonicalVariables,
        });
        const url = urls[0];
        if (!url) throw new Error('视频生成完成但未返回结果');
        return { url, ...(urls.taskReceipt ? { taskReceipt: urls.taskReceipt } : {}),
          ...(urls.mediaDownloadAccess ? { mediaDownloadAccess: urls.mediaDownloadAccess } : {}) };
      } finally {
        await relayonUpload?.release();
      }
    }
    const connectionName = connection.provider.name.trim() || connection.providerConfigId;
    const preset = gm.executionProfile?.preset;
    const textPreset = preset === 'openai-responses'
      ? 'OpenAI Responses'
      : preset === 'anthropic-chat'
        ? 'Anthropic Messages'
        : preset === 'gemini-chat' ? 'Google Gemini generateContent' : undefined;
    const reason = textPreset
      ? `“协议预设”误选为文本对话协议“${textPreset}”，不能用于视频生成。`
      : '尚未配置“模型调用协议”；仅添加模型或填写参数能力不会生成调用协议。';
    throw new Error([
      textPreset ? '视频生成已拦截：调用协议类型不适用。' : '视频生成已拦截：模型调用协议未配置。',
      `连接：${connectionName}`,
      `模型：${gm.name}（模型 ID：${gm.modelId}）`,
      `原因：${reason}`,
      `修改位置：设置 → API Key → 编辑“${connectionName}” → 启用模型 → 此模型右侧“调用协议”（滑杆图标）。`,
      '处理：选择“高级自定义 JSON”，按渠道文档配置提交请求和结果解析；异步接口还需配置任务 ID 与轮询。也可在“视频参数能力”中应用匹配渠道的模板。',
      '最后点击“保存更改”，再重试生成。本次尚未提交视频生成请求。',
    ].join('\n'));
  }

  // 无 workflowId 时暂不支持直接调用 API，提示配置
  throw new Error('视频生成需要选择 ComfyUI 工作流\n请在模型选择器中导入并选择工作流');
}

/** 火山方舟 Seedance 视频生成 — 异步提交 + 轮询 */
async function generateVolcengineVideo(
  apiKey: string,
  baseUrl: string,
  modelName: string,
  prompt: string,
  references: readonly MediaReference[],
  preserveFrameRoles: boolean,
  params: AIVideoGenParams,
  externalSignal?: AbortSignal,
  beforeSubmit?: () => void | Promise<void>,
  nativeImageReference?: NativeVideoImageReference,
): Promise<{ url: string; taskReceipt?: MediaTaskReceipt }> {
  const nodeId = params.nodeId;
  let billingRun: Awaited<ReturnType<typeof createBillingRun>> = null;
  let receipt: MediaTaskReceipt | undefined;
  let requestSent = false;
  let remoteFailed = false;
  let remoteCancelled = false;
  let nativeTask: NativeMediaTaskRecord | undefined;
  let nativePreparation: NativeMediaSubmissionPreparation | undefined;
  let nativeRemoteId: string | undefined;
  const nativeContext = captureLegacyCanvasContext(useAppStore.getState());
  const nodeSignal = nodeId ? registerNodePolling(nodeId, externalSignal) : undefined;
  const signal = nodeSignal ?? externalSignal;

  try {
    // 权威上下文尚未就绪时不能把新项目意外当作旧画布提交。
    if (useAppStore.getState().projectExecutionContext !== undefined && !nativeContext) {
      throw new Error('当前画布尚未就绪，未提交视频任务');
    }
    // 新画布先写入独立耐久账本；旧画布仍沿用原有队列。
    if (nativeContext?.modelGeneration === 1 || isNativeVideoSubmissionGuard(beforeSubmit)) {
      await beforeSubmit?.();
      if (nativeContext?.modelGeneration !== 1) throw new Error('原生视频画布已切换，未提交请求');
      if (!nodeId) throw new Error('新项目视频任务需要原画布节点，未提交请求');
      if (!isProjectExpectedContextCurrent(nativeContext, useAppStore.getState(), { checkCanvasRevision: false })) throw new Error('原画布已切换，未提交视频任务');
    } else if (nodeId) {
      const projectId = useAppStore.getState().currentProjectId;
      if (projectId) {
        receipt = savePendingTask({
          nodeId,
          projectId,
          nodeType: 'ai-video',
          provider: 'volcengine',
          providerConfigId: 'volcengine',
          taskId: '',
          taskType: 'volcengine',
          submitted: false,
        });
      }
    }

    const requestBody = buildVolcengineVideoRequestBody(
      modelName,
      prompt,
      references,
      preserveFrameRoles,
      params,
    );
    if (nativeContext?.modelGeneration === 1 || isNativeVideoSubmissionGuard(beforeSubmit)) {
      await beforeSubmit?.();
      if (nativeContext?.modelGeneration !== 1) throw new Error('原生视频画布已切换，未提交请求');
      nativePreparation = await useAppStore.getState().beginNativeMediaSubmissionPreparation(nativeContext);
      signal?.throwIfAborted();
      nativeTask = await prepareNativeBuiltinVideoTask(nativeContext, nodeId!, nativePreparation, {
        providerConfigId: 'volcengine', providerBase: baseUrl, modelId: modelName, requestMaterial: requestBody, imageReference: nativeImageReference,
      });
    }
    const durationSeconds = Number(requestBody.duration ?? -1);
    const resolution = String(requestBody.resolution ?? '720p');
    const ratio = String(requestBody.ratio ?? '16:9');
    const hasInputVideo = references.some((item) => item.kind === 'video');
    const quote = quoteVolcengineVideo({
      modelId: modelName, durationSeconds, resolution, ratio,
      fps: params.videoFps, inputVideoSeconds: hasInputVideo ? 1 : undefined,
    });
    billingRun = await createBillingRun({
      nodeId, modelType: 'video', modelId: modelName, prompt,
      details: {
        referenceType: hasInputVideo ? 'video-reference'
          : references.some((item) => item.role === 'first_frame' || item.role === 'last_frame') ? 'frame-reference'
            : references.length ? 'multimodal-reference' : 'text-to-video',
        referenceCount: references.length,
        durationSeconds, resolution, ratio, fps: params.videoFps ?? null,
      }, quote,
    });

    // 提交任务
    const apiUrl = `${baseUrl}/contents/generations/tasks`;
    if (signal?.aborted) throw signal.reason ?? new DOMException('请求已取消', 'AbortError');
    if (beforeSubmit) await beforeSubmit();
    if (signal?.aborted) throw signal.reason ?? new DOMException('请求已取消', 'AbortError');
    if (nativeTask) {
      const context = await assertNativeBuiltinVideoPrepared(nativeTask, nativeContext, nativePreparation);
      await beforeSubmit?.();
      await assertNativeVideoSubmissionInput(nativeTask, context);
      signal?.throwIfAborted();
    }
    nativePreparation?.assertCurrent(); requestSent = true; nativePreparation?.release();
    const submitResp = await corsSafeFetch(apiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify(requestBody),
      signal,
    }, { sensitive: true });

    if (!submitResp.ok) {
      remoteFailed = submitResp.status < 500 && ![408, 429].includes(submitResp.status);
      const errBody = await submitResp.text().catch(() => '');
      let errorMsg = `提交失败 (${submitResp.status})`;
      try {
        const err = JSON.parse(errBody);
        errorMsg = err.error?.message || errorMsg;
      } catch {
        if (errBody) errorMsg += `: ${errBody.slice(0, 200)}`;
      }
      throw new Error(errorMsg);
    }

    const submitResult = await submitResp.json() as { id?: string };
    const taskId = submitResult.id;
    if (!taskId) {
      throw new Error('火山方舟视频生成提交失败: 未返回任务 ID');
    }

    if (nativeTask) {
      if (!isSafeNativeProtocolTaskId(taskId, [apiKey])) throw new Error('原视频任务身份包含不安全字段，原提交已保留供核对');
      nativeRemoteId = taskId;
      await recordNativeMediaSubmission(nativeTask, nativeTask.lease, { taskId });
      billingRun = await updateBillingRun(billingRun, { status: 'running', taskId });
      return await continueNativeMediaTask(nativeTask, signal);
    }

    // 回填 taskId
    if (nodeId) {
      receipt = updatePendingTask(nodeId, { taskId, submitted: true }, receipt?.taskId, receipt?.attemptId) ?? receipt;
    }
    billingRun = await updateBillingRun(billingRun, { status: 'running', taskId });

    // 轮询
    const completed = await pollVolcengineVideoTask({
      apiKey, baseUrl, taskId, signal, maxDuration: VIDEO_POLL_MAX_DURATION_MS,
      onFailed: (status) => {
        remoteFailed = true;
        remoteCancelled = status === 'cancelled';
      },
    });

    const measured = completed.completionTokens === undefined ? null : quoteVolcengineVideo({
      modelId: modelName, durationSeconds, resolution, ratio,
      inputVideoSeconds: hasInputVideo ? 1 : undefined,
      completionTokens: completed.completionTokens,
    }).amountMicros;
    billingRun = await updateBillingRun(billingRun, {
      status: 'succeeded', finishedAt: Date.now(), calculatedMicros: measured,
      amountConfidence: measured === null ? 'unknown' : 'usage',
      inputJson: JSON.stringify({ ...JSON.parse(billingRun?.inputJson || '{}'), completionTokens: completed.completionTokens ?? null }),
    });
    if (receipt) receipt = updatePendingTask(receipt.nodeId, { mediaRecoveryState: 'delivery_pending' }, receipt.taskId, receipt.attemptId) ?? receipt;
    return { url: completed.url, ...(receipt ? { taskReceipt: receipt } : {}) };

  } catch (error) {
    if (error instanceof Error && ['NativeMediaTaskPending', 'NativeMediaTaskDelivered', 'NativeMediaTaskFailed'].includes(error.name)) throw error;
    const safeError = redactVolcengineError(error, apiKey);
    let retainedNativeTask = nativeTask;
    if (nativeTask) {
      retainedNativeTask = await retainNativeVideoSubmissionFailure(nativeTask, nativeRemoteId, !requestSent || remoteFailed);
    }
    await updateBillingRun(billingRun, {
      status: remoteCancelled ? 'cancelled' : remoteFailed || !requestSent ? 'failed' : 'unknown', finishedAt: Date.now(),
      ...(nativeRemoteId ? { taskId: nativeRemoteId } : {}),
      calculatedMicros: remoteFailed || !requestSent ? 0 : null,
      amountConfidence: remoteFailed || !requestSent ? 'calculated' : 'unknown',
      errorMessage: safeError instanceof Error ? safeError.message.slice(0, 500) : '视频请求失败',
    });
    if (retainedNativeTask && requestSent && !remoteFailed) {
      throw createNativeMediaPendingError(retainedNativeTask, safeError);
    }
    if (receipt) {
      if (remoteFailed || !requestSent) {
        removePendingTask(receipt.nodeId, receipt.taskId, receipt.attemptId);
      } else {
        const paused = pauseMediaTask(receipt, safeError, receipt.taskId ? undefined : 'submit_unknown');
        if (paused) throw paused;
      }
    }
    throw safeError;
  } finally {
    nativePreparation?.release();
    if (nodeId) cleanupNodePolling(nodeId, nodeSignal);
  }
}

export function buildVolcengineVideoContent(
  prompt: string,
  references: readonly MediaReference[],
  preserveFrameRoles: boolean,
): Array<Record<string, unknown>> {
  const content: Array<Record<string, unknown>> = [];
  if (prompt.trim()) {
    content.push({ type: 'text', text: prompt.trim() });
  }
  references.forEach((reference) => {
    if (reference.kind === 'image') {
      const frameRole = preserveFrameRoles
        && (reference.role === 'first_frame' || reference.role === 'last_frame')
        ? reference.role
        : undefined;
      content.push({
        type: 'image_url',
        image_url: { url: reference.url },
        role: frameRole ?? 'reference_image',
      });
      return;
    }
    if (reference.kind === 'video') {
      content.push({
        type: 'video_url',
        video_url: { url: reference.url },
        role: 'reference_video',
      });
      return;
    }
    content.push({
      type: 'audio_url',
      audio_url: { url: reference.url },
      role: 'reference_audio',
    });
  });
  return content;
}

type VolcengineVideoRequestParams = Pick<
  AIVideoGenParams,
  'seedanceResolution' | 'seedanceRatio' | 'seedanceDuration' | 'generateAudio'
>;

export function buildVolcengineVideoRequestBody(
  modelName: string,
  prompt: string,
  references: readonly MediaReference[],
  preserveFrameRoles: boolean,
  params: VolcengineVideoRequestParams,
): Record<string, unknown> {
  const isSeedance25 = isVolcengineSeedance25Model(modelName);
  const capability = getVolcengineSeedanceCapability(modelName);
  const hasFrame = preserveFrameRoles && references.some((reference) => (
    reference.kind === 'image'
    && (reference.role === 'first_frame' || reference.role === 'last_frame')
  ));
  const hasReferenceVideo = references.some((reference) => reference.kind === 'video');
  const hasOmniReference = references.some((reference) => (
    reference.kind !== 'image'
    || !preserveFrameRoles
    || (reference.role !== 'first_frame' && reference.role !== 'last_frame')
  ));

  const ratio = isSeedance25 && (hasFrame || hasReferenceVideo)
    ? 'adaptive'
    : params.seedanceRatio || capability?.defaultRatio || '16:9';
  const duration = isSeedance25 && hasReferenceVideo
    ? capability?.automaticDurationValue ?? -1
    : params.seedanceDuration
      ?? capability?.defaultDuration
      ?? capability?.automaticDurationValue
      ?? 5;
  const resolution = params.seedanceResolution || capability?.defaultResolution || '720p';
  const requestBody = mapVideoParameters('volcengine', modelName, {
    model: modelName,
    aspectRatio: ratio,
    duration,
    resolution,
  });
  requestBody.content = buildVolcengineVideoContent(prompt, references, preserveFrameRoles);
  requestBody.watermark = false;
  if (params.generateAudio) {
    requestBody.generate_audio = true;
  }
  if (isSeedance25 && hasOmniReference) {
    requestBody.omni_reference_task_type = 'auto';
  }
  return requestBody;
}
