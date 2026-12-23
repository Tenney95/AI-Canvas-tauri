/** Model-level declarative protocol runtime with resumable async polling. */
import { useAppStore } from '../../store/useAppStore';
import { isCharacterImageTaskContext } from '../characterImageTaskContext';
import type { GeneralModelCategory, GeneralModelConfig, NodeType } from '../../types';
import type { ImageOutputCountRange, MediaDownloadAccess, MediaProtocolUrls, MediaTaskReceipt, ProtocolJsonValue, VideoModelCapability } from '../../types/aiTypes';
import {
  cleanupNodePolling,
  captureVideoTaskGeneration,
  getPendingTasksForProject,
  pauseMediaTask,
  MEDIA_POLL_MAX_DURATION_MS,
  registerMediaNodeOperation,
  registerNodePolling,
  removeFailedMediaTask,
  savePendingTask,
  updatePendingTask,
} from '../pollManager';
import {
  collectModelProtocolForEachVariables,
  collectModelProtocolTemplatePaths,
  MODEL_PROTOCOL_MAX_FOR_EACH_ITEMS,
  pollResolvedModelProtocol,
  prepareRelayonVideoSubmission,
  resolveModelExecutionProfile,
  submitModelProtocol,
  type ModelProtocolVariables,
} from './modelProtocol';
import { isRecord, visitTemplateStrings } from './modelProtocolShared';
import { renderTemplate } from './modelProtocolTemplate';
import { getMediaGenerationCategory } from '../../utils/nodeGeneration';
import { getHttpResponseError, type HttpResponseError } from './httpUtils';
import { PollTaskFailedError, isPollTimeoutError } from '../pollTask';
import { REFERENCE_PROTOCOL_VARIABLES } from './modelProtocolVariables';
import { readModelProtocolPathValues } from './modelProtocolResponse';
import { readGoogleImagePartsReferenceUrls } from './imageModelTemplates';
import { assertImageOutputCount, assertModelProtocolResult, isImageOutputCountRange } from './modelCapabilityValidation';
import { getProviderPolicy, resolveProviderCatalogId } from './providerPolicies';
import { getProviderDefinition } from './providerCatalogService';
import { RELAYON_VIDEO_RESULT_URL_PATHS, usesRelayonModelProtocol, resolveRelayonVideoExecutionProfile } from './providers/relayonModelManifest';
import { nextRouterPollOptions } from './providers/nextRouterVideoManifest';
import { normalizeRelayonVideoSubmitResponse } from './providers/relayonTaskIdentity';
import { withVideoDownloadAlternates } from './modelProtocolPoll';
import { CCC_VIDEO_REFERENCE_ORIGIN, type PreparedRelayonVideoUpload } from './providers/relayonVideoUpload';
import { assertCccMetasoV2Receipt, cccMetasoV2Protocol, usesCccMetasoV2Model, CCC_METASO_V2_SERVER,
  CCC_VIDEO_H3_MODEL_ID, CCC_VIDEO_MODEL_MANIFEST, CCC_METASO_REFERENCES_SERVER, cccReferenceContent, prepareCccMetasoV2Request,
  readCccMetasoV2Capability, readCccMetasoV2OriginalOperation, usesCccVideoProtocol } from './providers/cccVideoModelManifest';
import { isRelayonOfficialBaseUrl, resolveRelayonImageBaseUrl } from './relayonProviderGroups';
import { createMediaDownloadAccess, sanitizeMediaResultUrls } from './mediaDownloadAccess';
import { assertMinimaxQueryResponse, assertMinimaxResponse, getMinimaxErrorCodeMessage, getMinimaxMediaAccessHint,
  resolveMinimaxBaseUrl, usesMinimaxImageModelProtocol, usesMinimaxModelProtocol } from './providers/minimaxModelManifest';
import { ModelProtocolHttpError } from './modelProtocolHttp';
import { relayLayerMode } from './imageLayerModels';
import { validateBuiltInImageResponse } from './imageRequestContracts';
import { resolveKlingModelContract } from './providerCatalogService';
import { assertKlingImageResponse } from './providers/klingImageResponse';
import { captureLegacyCanvasContext, isProjectExpectedContextCurrent } from '../projectExecutionContext';
import { assertNativeVideoSubmissionInput, captureNativeVideoSubmissionBaseline, isNativeVideoSubmissionGuard, type NativeMediaSubmissionPreparation } from './nativeMedia/nativeVideoSubmission';
import { assertNativeMediaPrepared, assertNativeMediaResultRetention, prepareNativeMediaTask, recordNativeMediaSubmission, type NativeMediaTaskRecord } from '../indexedDb/nativeMediaTaskRepository';
import { captureNativeQueryContractId, nativeQueryCredentialProof } from './nativeMedia/nativeProtocolRecovery';
import {
  nativeProtocolTaskDigest, nativeProtocolQueryDigest, nativeProtocolQueryPaths, captureNativeProtocolContext,
  isSafeNativeProtocolTaskId, nativeMediaProtocolRequestDigest,
} from './nativeMedia/nativeModelProtocolTask';
import { retainNativeMediaOutputs } from '../indexedDb/nativeMediaCollectionRepository';
import { projectModelSourceToken } from '../projectModelComparisonMaterial';
import { sha256BytesHex } from '../mediaDataUrl';
import { persistNativeMediaResult } from './nativeMedia/nativeMediaResultPersistence';
import { prepareNativeSyncDownload, saveNativeSyncDownload } from './nativeMedia/nativeSyncMediaDownload';
import { continueNativeMediaTask, createNativeMediaPendingError } from './nativeMedia/nativeMediaTaskContinuation';
import { redactVolcengineError, redactVolcengineErrorText } from './providers/volcengineError';
import { assertSandOrigin, sandSite } from './providers/sandVideoContract';
import { assertMagiGatewayOrigin, magiVideoGateway } from './providers/magiVideoGateways';

import type { CanonicalVideoRequest } from './videoRequestResolver';

interface RunConfiguredModelProtocolOptions {
  cccMetasoV2?: CanonicalVideoRequest;
  model: GeneralModelConfig;
  variables: ModelProtocolVariables;
  /** 仅由图片入口完整匹配内置万象协议后启用，新提交不沿旧网页代理。 */
  useRelayonImageApi?: boolean;
  relayonUpload?: PreparedRelayonVideoUpload;
  nodeId?: string;
  category: Exclude<GeneralModelCategory, 'text'>;
  signal?: AbortSignal;
  /** 图片单作业固定候选数量；只影响交付恢复，不写进请求变量 n。 */
  expectedImageOutputs?: number;
  imageOutputCountRange?: ImageOutputCountRange;
  beforeSubmit?: () => void | Promise<void>;
  assertConnectionCurrent?: () => void;
}

const NODE_TYPE_BY_CATEGORY: Record<Exclude<GeneralModelCategory, 'text'>, NodeType> = {
  image: 'ai-image',
  video: 'ai-video',
  audio: 'ai-audio',
};

const REFERENCE_MEDIA_GROUPS = [
  {
    kind: '参考图',
    example: '"images": "{{imageUrls}}"',
    variables: ['seedanceContent', 'imageWithRoles', 'firstImage', 'lastImage', 'referenceImageUrls', 'imageUrls', 'googleImageParts'],
  },
  {
    kind: '参考视频',
    example: '"video_urls": "{{videoUrls}}"',
    variables: ['seedanceContent', 'videoUrls', 'referenceVideoUrl', 'referenceVideoUrls'],
  },
  {
    kind: '参考音频',
    example: '"audio_urls": "{{audioUrls}}"',
    variables: ['seedanceContent', 'audioUrls', 'audioUrl', 'referenceAudioUrls'],
  },
] as const;

const REFERENCE_DELIVERY_HINTS: Record<string, { kind: string; example: string }> = {
  firstImage: { kind: '首帧', example: '"first_frame": "{{firstImage}}"' },
  lastImage: { kind: '尾帧', example: '"last_frame": "{{lastImage}}"' },
  referenceImageUrls: { kind: '普通参考图', example: '"images": "{{referenceImageUrls}}"' },
  referenceVideoUrls: { kind: '参考视频', example: '"video_urls": "{{referenceVideoUrls}}"' },
  referenceAudioUrls: { kind: '参考音频', example: '"audio_urls": "{{referenceAudioUrls}}"' },
};

const GENERIC_REFERENCE_ALIAS_ROOTS = new Set([
  'seedanceContent', 'imageWithRoles', 'referenceUrls', 'inlineReferences', 'googleImageParts',
]);

interface ReferenceDeliveryRule {
  name: string;
  roots: readonly string[];
}

const CANONICAL_REFERENCE_DELIVERY_RULES: readonly ReferenceDeliveryRule[] = [
  {
    name: 'firstImage',
    roots: ['firstImage', 'seedanceContent', 'imageWithRoles', 'imageUrls', 'referenceUrls', 'inlineReferences'],
  },
  {
    name: 'lastImage',
    roots: ['lastImage', 'seedanceContent', 'imageWithRoles', 'imageUrls', 'referenceUrls', 'inlineReferences'],
  },
  {
    name: 'referenceImageUrls',
    roots: ['referenceImageUrls', 'seedanceContent', 'imageWithRoles', 'imageUrls', 'referenceUrls', 'inlineReferences'],
  },
  {
    name: 'referenceVideoUrls',
    roots: ['referenceVideoUrls', 'referenceVideoUrl', 'seedanceContent', 'videoUrls', 'referenceUrls', 'inlineReferences'],
  },
  {
    name: 'referenceAudioUrls',
    roots: ['referenceAudioUrls', 'audioUrl', 'seedanceContent', 'audioUrls', 'referenceUrls', 'inlineReferences'],
  },
];

interface TemplateTransportUsage {
  root: string;
  values: string[];
}

function readBatchCount(value: ProtocolJsonValue | undefined): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(1, Math.floor(value))
    : 1;
}

function readReferenceStrings(value: unknown): string[] {
  if (typeof value === 'string') return value.trim() ? [value] : [];
  if (Array.isArray(value)) return value.flatMap(readReferenceStrings);
  if (!isRecord(value)) return [];
  if (typeof value.url === 'string' && value.url.trim()) return [value.url];
  return Object.values(value).flatMap(readReferenceStrings);
}

function referenceTransportValue(name: string, value: unknown): unknown {
  if (name === 'googleImageParts') return readGoogleImagePartsReferenceUrls(value);
  if (name !== 'seedanceContent' || !Array.isArray(value)) return value;
  // 类型、角色和提示词不是素材；保持原下标，让子路径与真实请求使用同一索引。
  return value.map((item) => {
    if (!isRecord(item)) return undefined;
    const field = item.type;
    return field === 'image_url' || field === 'video_url' || field === 'audio_url'
      ? { [field]: item[field] }
      : undefined;
  });
}

function readProtocolReferenceStrings(name: string, value: unknown): string[] {
  return readReferenceStrings(referenceTransportValue(name, value));
}

function containsAllValues(available: readonly string[], expected: readonly string[]): boolean {
  const counts = new Map<string, number>();
  available.forEach((value) => counts.set(value, (counts.get(value) ?? 0) + 1));
  for (const value of expected) {
    const count = counts.get(value) ?? 0;
    if (count <= 0) return false;
    counts.set(value, count - 1);
  }
  return true;
}

function extractSubmitValue(protocolSource: string): unknown {
  try {
    const parsed = JSON.parse(protocolSource) as unknown;
    if (isRecord(parsed) && Object.hasOwn(parsed, 'submit')) return parsed.submit;
    return parsed;
  } catch {
    return protocolSource;
  }
}

function collectTemplateTransportUsages(
  protocolSource: string,
  variables: ModelProtocolVariables,
): TemplateTransportUsage[] {
  const usages: TemplateTransportUsage[] = [];
  const onTransport = (template: string, context: Record<string, unknown>) => {
    for (const path of collectModelProtocolTemplatePaths(template)) {
      const root = path.split('.')[0];
      if (!REFERENCE_PROTOCOL_VARIABLES.includes(root)) continue;
      const source = referenceTransportValue(root, context[root]);
      const resolved = path === root ? [source] : readModelProtocolPathValues({ [root]: source }, path);
      const values = resolved.flatMap(readReferenceStrings);
      if (values.length) usages.push({ root, values });
    }
  };
  const submit = extractSubmitValue(protocolSource);
  const request = isRecord(submit) && ('method' in submit || 'body' in submit) ? submit : undefined;
  if (request) visitTemplateStrings([request.path, request.query, request.headers], (value) => onTransport(value, variables));
  const body = request ? request.body : submit;
  if (body !== undefined && request?.method !== 'GET') {
    // 让渲染器决定哪些分支和文件真正进入请求，条件本身不算发送了素材。
    renderTemplate(body as ProtocolJsonValue, variables, {
      conditionalDirectives: true, multipart: request?.bodyEncoding === 'multipart' ? 'body' : undefined, onTransport,
    });
  }
  return usages;
}

function isRuleDelivered(
  rule: ReferenceDeliveryRule,
  expected: readonly string[],
  usages: readonly TemplateTransportUsage[],
): boolean {
  return containsAllValues(usages.flatMap((usage) => rule.roots.includes(usage.root) ? usage.values : []), expected);
}

function fallbackDeliveryRule(name: string): ReferenceDeliveryRule {
  if (name === 'imageUrls') {
    return {
      name,
      roots: ['imageUrls', 'imageWithRoles', 'referenceUrls', 'inlineReferences', 'googleImageParts'],
    };
  }
  if (name === 'videoUrls' || name === 'referenceVideoUrl') {
    return {
      name,
      roots: ['videoUrls', 'referenceVideoUrl', 'referenceVideoUrls', 'referenceUrls', 'inlineReferences'],
    };
  }
  if (name === 'audioUrls' || name === 'audioUrl') {
    return {
      name,
      roots: ['audioUrls', 'audioUrl', 'referenceAudioUrls', 'referenceUrls', 'inlineReferences'],
    };
  }
  return { name, roots: [name] };
}

/**
 * 连线带了参考素材、但该模型的调用协议里一个参考字段都没有。
 * 中转站文档常常只给纯文生图 / 文生视频示例，导入后参考素材无处可去。
 */
export function findUnusedReferenceVariables(
  protocolSource: string,
  variables: ModelProtocolVariables,
  options: { frameAliases?: boolean } = {},
): string[] {
  const provided = REFERENCE_PROTOCOL_VARIABLES
    .map((name) => ({ name, values: readProtocolReferenceStrings(name, variables[name]) }))
    .filter((item) => item.values.length > 0);
  if (provided.length === 0) return [];

  const usages = collectTemplateTransportUsages(protocolSource, variables);
  const canonical = CANONICAL_REFERENCE_DELIVERY_RULES
    .filter((rule) => !options.frameAliases || !['firstImage', 'lastImage'].includes(rule.name))
    .map((rule) => options.frameAliases && rule.name === 'referenceImageUrls'
      ? { ...rule, roots: [...rule.roots, 'firstImage', 'lastImage'] } : rule)
    .map((rule) => ({ rule, values: readReferenceStrings(variables[rule.name]) }))
    .filter((item) => item.values.length > 0);
  const canonicalValues = canonical.flatMap((item) => item.values);
  const typedProvidedValues = provided
    .filter((item) => !GENERIC_REFERENCE_ALIAS_ROOTS.has(item.name))
    .flatMap((item) => item.values);
  const unused = canonical
    .filter(({ rule, values }) => !isRuleDelivered(rule, values, usages))
    .map(({ rule }) => rule.name);

  // Runtime 同时提供多组兼容别名。只要别名没有带来 canonical 五类之外的新 URL，
  // 就不重复报错；旧图片/音频入口只提供别名时仍按实际值检查。
  for (const item of provided) {
    if (CANONICAL_REFERENCE_DELIVERY_RULES.some((rule) => rule.name === item.name)) continue;
    if (containsAllValues(canonicalValues, item.values)) continue;
    if (GENERIC_REFERENCE_ALIAS_ROOTS.has(item.name)
      && containsAllValues(typedProvidedValues, item.values)) continue;
    const rule = fallbackDeliveryRule(item.name);
    if (!isRuleDelivered(rule, item.values, usages)) unused.push(item.name);
  }

  return [...new Set(unused)];
}

/**
 * 参考素材接不住就直接失败，不能放行。
 *
 * 放行的后果不是「参考图被忽略」这么轻：提示词里的 `@` 引用已经被替换成
 * 「图片1」这类占位，请求体里却一张图都没有，上游会回一句
 * `prompt declares reference index 1 but request contains 0 images`，
 * 用户完全看不出是本地协议缺字段。
 */
function assertReferenceMediaDeliverable(
  modelName: string,
  protocolSource: string,
  variables: ModelProtocolVariables,
): void {
  const unused = findUnusedReferenceVariables(protocolSource, variables);
  if (unused.length === 0) return;
  const exactHints = unused.flatMap((name) => (
    REFERENCE_DELIVERY_HINTS[name] ? [REFERENCE_DELIVERY_HINTS[name]] : []
  ));
  const hints = exactHints.length > 0
    ? exactHints
    : REFERENCE_MEDIA_GROUPS.filter((group) => (
        group.variables.some((variable) => unused.includes(variable))
      ));
  const effective = hints.length > 0
    ? hints
    : [{ kind: '参考素材', example: '"references": "{{referenceUrls}}"' }];
  throw new Error(
    [
      `模型“${modelName}”的调用协议里没有完整接收${effective.map((hint) => hint.kind).join(' / ')}的字段，`
        + '连线或提示词里引用的素材无法完整发送。',
      `请在该模型的「请求体 JSON」里按接口文档补上对应字段（例如 ${effective.map((hint) => hint.example).join('、')}），`
        + '或断开这些参考素材的连线。',
    ].join('\n'),
  );
}

export function findModelProtocolForEachCapabilityConflicts(
  protocol: unknown,
  capability: VideoModelCapability | undefined,
): string[] {
  if (!capability) return [];
  const expanded = new Set(collectModelProtocolForEachVariables(protocol));
  const limits: Array<{
    variable: string;
    field: keyof Pick<VideoModelCapability,
      'maxImageReferences' | 'maxVideoReferences' | 'maxAudioReferences'>;
  }> = [
    { variable: 'referenceImageUrls', field: 'maxImageReferences' },
    { variable: 'referenceVideoUrls', field: 'maxVideoReferences' },
    { variable: 'referenceAudioUrls', field: 'maxAudioReferences' },
  ];
  return limits.flatMap(({ variable, field }) => {
    const maximum = capability[field];
    if (!expanded.has(variable) || maximum === undefined
      || maximum <= MODEL_PROTOCOL_MAX_FOR_EACH_ITEMS) return [];
    return [
      `模型能力 ${field}=${maximum} 超过调用协议 $forEach 的单数组安全上限 `
        + `${MODEL_PROTOCOL_MAX_FOR_EACH_ITEMS}；请降低能力上限，或改用整数组字段 {{${variable}}}`,
    ];
  });
}

/** 同步返回结果也保留交付身份，已有异步回执仍使用原任务。 */
export function retainCompletedMediaResults(
  urls: string[], access: MediaDownloadAccess, nodeId: string | undefined,
  category: 'image' | 'video' | 'audio', batchCount = 1, existingReceipt?: MediaTaskReceipt,
  projectId?: string | null,
): MediaProtocolUrls {
  let receipt = existingReceipt;
  const store = useAppStore.getState();
  const deliveryProjectId = projectId === undefined ? store.currentProjectId : projectId;
  const resultUrls = sanitizeMediaResultUrls(urls, store.config.providers[access.providerConfigId]?.apiKey);
  if (!receipt && resultUrls && nodeId && deliveryProjectId) {
    receipt = savePendingTask({ nodeId, projectId: deliveryProjectId,
      nodeType: NODE_TYPE_BY_CATEGORY[category], provider: 'general', providerConfigId: access.providerConfigId,
      taskType: 'custom-protocol', taskId: `result-${crypto.randomUUID()}`, submitted: true,
      resultUrls, mediaDownloadAccess: access, mediaRecoveryState: 'delivery_pending', batchCount,
      ...(category === 'video' ? { videoGeneration: captureVideoTaskGeneration(nodeId) } : {}),
    });
  } else if (receipt) {
    updatePendingTask(receipt.nodeId, { mediaDownloadAccess: access }, receipt.taskId, receipt.attemptId);
  }
  return Object.assign(urls, { mediaDownloadAccess: access, ...(receipt ? { taskReceipt: receipt } : {}) });
}

/** 原生回执确认未受理后，只显示受控原因，不带回上游正文、凭据或地址。 */
function nativeMinimaxRejection(error: HttpResponseError): ModelProtocolHttpError {
  const codeMatch = /\((\d{4,5})\)\s*$|（业务码 (\d{4,5})）：/.exec(error.message);
  const code = Number(codeMatch?.[1] ?? codeMatch?.[2]);
  const knownCodeMessage = getMinimaxErrorCodeMessage(code);
  const defaultCode = ({ 400: 2013, 401: 1004, 402: 1008, 429: 1002 } as Record<number, number>)[error.status];
  const reason = getMinimaxMediaAccessHint(error.message) ?? knownCodeMessage
    ?? getMinimaxErrorCodeMessage(defaultCode)
    ?? (error.status === 403 ? '请检查当前 API Key 的模型调用权限'
      : error.status === 422 ? '请检查提示词和参考素材是否符合模型要求'
        : '平台已明确拒绝请求，请核对当前连接与模型参数');
  const status = [error.status !== 200 ? `HTTP ${error.status}` : '', knownCodeMessage ? `业务码 ${code}` : ''].filter(Boolean);
  return new ModelProtocolHttpError(error.status, `MiniMax 请求失败${status.length ? `（${status.join('，')}）` : ''}：${reason}`,
    error instanceof ModelProtocolHttpError ? error.retryAfterMs : undefined, true);
}

// 通用 URL 解析会跳过空值。拆层要求每一项都可用，否则后续图层的序号会错位。
function assertLayerEntries(payload: unknown, path: string) {
  const entries = readModelProtocolPathValues(payload, path);
  const urls = new Set<string>();
  for (const entry of entries) {
    const [raw] = readModelProtocolPathValues(entry, 'url');
    const values = Array.isArray(raw) ? raw : [raw];
    if (!values.length) throw new Error('分层结果不完整，请在画布中查看原任务');
    for (const value of values) {
      if (typeof value !== 'string' || !value.trim() || urls.has(value.trim())) {
        throw new Error('分层结果不完整，请在画布中查看原任务');
      }
      urls.add(value.trim());
    }
  }
}

export async function runConfiguredModelProtocol(
  options: RunConfiguredModelProtocolOptions,
): Promise<MediaProtocolUrls> {
  const provider = useAppStore.getState().config.providers[options.model.providerConfigId];
  if (!provider) throw new Error(`模型“${options.model.name}”的连接配置不存在`);
  const catalogId = resolveProviderCatalogId(options.model.providerConfigId, provider);
  const sand = sandSite(catalogId, options.model.modelId);
  const gateway = magiVideoGateway(catalogId, options.model.modelId);
  const fixedMagi = sand || gateway;
  if (fixedMagi && (!options.assertConnectionCurrent || options.category !== 'video')) throw new Error('请通过 MAGI-2 视频入口调用当前连接');
  const usesVolcengineTos = getProviderPolicy(catalogId).upload === 'volcengine-tos';
  const usesRelayonProtocol = catalogId === 'relayonapi' && options.category === 'video'
    && usesRelayonModelProtocol(options.model.modelId, options.model.executionProfile);
  const cccMetasoV2 = catalogId === 'cccapi' && options.category === 'video'
    && usesCccMetasoV2Model(options.model.modelId) && usesCccVideoProtocol(options.model.modelId, options.model.executionProfile);
  if (cccMetasoV2 && (!options.cccMetasoV2 || options.cccMetasoV2.modelId !== options.model.modelId
    || options.relayonUpload || !options.assertConnectionCurrent || provider.cccGroup?.trim() !== '视频'
    || !provider.apiKey?.trim() || !isNativeVideoSubmissionGuard(options.beforeSubmit))) {
    throw new Error('CCC 秘塔原生视频需要官方视频分组和可恢复的原生项目节点；本次未提交');
  }
  const cccReferenceUpload = options.relayonUpload?.transport === 'ccc-h3';
  if (cccReferenceUpload && (catalogId !== 'cccapi' || options.category !== 'video'
    || options.model.modelId !== CCC_VIDEO_H3_MODEL_ID || provider.cccGroup?.trim() !== '视频'
    || !options.assertConnectionCurrent)) throw new Error('CCC H3 本地参考只支持当前官方视频分组连接');
  if (options.relayonUpload && !cccReferenceUpload && !usesRelayonProtocol) throw new Error('万象视频参考文件与当前模型协议不匹配');
  // 4k and reference requests use the negotiated contract. Older text-only tasks keep their original digest.
  const cccExtended = cccMetasoV2 && (!!options.cccMetasoV2?.references.all.length
    || options.cccMetasoV2?.output.resolutionPreset === '4k');
  const profile = cccMetasoV2 ? { preset: 'custom' as const, protocol: cccMetasoV2Protocol(options.model.modelId, cccExtended) } : usesRelayonProtocol
    ? resolveRelayonVideoExecutionProfile(options.model.modelId, options.model.executionProfile, options.variables, !!options.relayonUpload) : options.model.executionProfile;
  const protocol = resolveModelExecutionProfile(profile);
  if (!protocol) throw new Error(`模型“${options.model.name}”未配置调用协议`);
  if (cccReferenceUpload && projectModelSourceToken(protocol) !== projectModelSourceToken(resolveModelExecutionProfile(
    CCC_VIDEO_MODEL_MANIFEST.find((model) => model.id === CCC_VIDEO_H3_MODEL_ID)?.executionProfile))) {
    throw new Error('CCC H3 本地参考只支持当前内置调用协议');
  }
  const expansionConflicts = findModelProtocolForEachCapabilityConflicts(
    protocol,
    options.model.videoCapability,
  );
  if (expansionConflicts.length > 0) throw new Error(expansionConflicts[0]);
  const configuredBaseUrl = provider.baseUrl?.trim()
    || getProviderDefinition(options.model.providerConfigId, provider)?.defaultBaseUrl
    || '';
  const usesMinimaxImageProtocol = catalogId === 'minimax' && options.category === 'image'
    && usesMinimaxImageModelProtocol(options.model.modelId, profile);
  const baseUrl = sand ? assertSandOrigin(sand.id, configuredBaseUrl)
    : gateway ? assertMagiGatewayOrigin(gateway, configuredBaseUrl)
    : usesMinimaxImageProtocol ? resolveMinimaxBaseUrl(configuredBaseUrl)
    : catalogId === 'relayonapi' && options.category === 'image' && options.useRelayonImageApi
      ? resolveRelayonImageBaseUrl(configuredBaseUrl) : configuredBaseUrl;
  if (cccMetasoV2 && baseUrl !== CCC_VIDEO_REFERENCE_ORIGIN + '/v1') throw new Error('CCC 秘塔原生视频 仅支持官方视频分组地址；本次未提交');
  if (!baseUrl) throw new Error(`模型“${options.model.name}”未配置接口地址`);
  if (cccReferenceUpload && baseUrl.replace(/\/+$/, '') !== CCC_VIDEO_REFERENCE_ORIGIN + '/v1') {
    throw new Error('CCC H3 本地参考只支持官方接口地址');
  }
  if (options.relayonUpload && !cccReferenceUpload && !isRelayonOfficialBaseUrl(baseUrl)) throw new Error('万象文件上传地址与内置视频接口不匹配');
  const assertPrivatePoll = (value: unknown) => {
    const serialized = JSON.stringify(value);
    if (serialized && redactVolcengineErrorText(serialized) !== serialized) {
      throw new Error('火山轮询描述不能保存 TOS 签名素材链接，请将查询仅绑定任务 ID');
    }
  };
  if (usesVolcengineTos && protocol.poll) {
    // 轮询描述会持久化；在付费提交前拒绝直接引用签名素材的模板。
    assertPrivatePoll(protocol.poll);
    for (const path of collectModelProtocolTemplatePaths(JSON.stringify(protocol.poll))) {
      if (!path.startsWith('submit.')) assertPrivatePoll(readModelProtocolPathValues(options.variables, path));
    }
  }
  const range = options.imageOutputCountRange;
  if (range && (options.category !== 'image' || !isImageOutputCountRange(range) || readBatchCount(options.variables.n) !== 1)) {
    throw new Error('自动候选范围仅适用于单次生图作业');
  }
  if (isCharacterImageTaskContext(options.beforeSubmit)) {
    if (options.category !== 'image') throw new Error('角色目的地只接受图片结果');
    assertReferenceMediaDeliverable(options.model.name, JSON.stringify(protocol), options.variables);
    const { executeCharacterProtocol } = await import('../characterImageTaskRecovery');
    try {
      return await executeCharacterProtocol(options.beforeSubmit, { apiKey: provider.apiKey, baseUrl, protocol,
        variables: options.variables, expectedCount: options.expectedImageOutputs ?? readBatchCount(options.variables.n),
        imageOutputCountRange: range, signal: options.signal,
        mediaDownloadAccess: createMediaDownloadAccess(options.model.providerConfigId, baseUrl, protocol.auth) });
    } catch (error) {
      throw usesVolcengineTos ? redactVolcengineError(error, provider.apiKey) : error;
    }
  }
  const usesMinimaxProtocol = catalogId === 'minimax'
    && usesMinimaxModelProtocol(options.model.modelId, options.model.executionProfile);
  const usesKlingProtocol = catalogId === 'kling'
    && resolveKlingModelContract(options.model.modelId, options.model.executionProfile)?.category === options.category;
  // 新项目的同步与异步合同都必须携带原生提交守卫，避免付费后落入旧队列。
  const projectContext = useAppStore.getState().projectExecutionContext;
  const nativeContext = captureLegacyCanvasContext(useAppStore.getState());
  const nativeOperation = isNativeVideoSubmissionGuard(options.beforeSubmit) || !!projectContext && projectContext.modelGeneration > 0;
  if (cccReferenceUpload && (!nativeOperation || !isNativeVideoSubmissionGuard(options.beforeSubmit))) {
    throw new Error('CCC H3 本地参考需要原生任务回执，未提交请求');
  }
  if (nativeOperation && (!nativeContext || nativeContext.modelGeneration !== 1
    || !options.nodeId || !isNativeVideoSubmissionGuard(options.beforeSubmit))) throw new Error('此原生媒体目的地尚不能安全恢复，未提交请求');
  const layer = options.category === 'image' && range ? relayLayerMode(options.model.modelId) : undefined;
  const validateResponse = layer?.channel === 'grsai' && catalogId === 'grsai'
    ? (payload: unknown) => {
      validateBuiltInImageResponse(payload);
      assertLayerEntries(payload, 'results.*');
    } : usesMinimaxProtocol
    ? (payload: unknown) => assertMinimaxResponse(payload, options.category === 'audio')
    : usesKlingProtocol ? assertKlingImageResponse : cccMetasoV2 ? assertCccMetasoV2Receipt : undefined;
  const mediaDownloadAccess = createMediaDownloadAccess(options.model.providerConfigId, baseUrl, fixedMagi ? { type: 'none' } : protocol.auth);
  const cccOperationId = cccMetasoV2 ? crypto.randomUUID() : undefined;
  const variables = cccMetasoV2 ? await (async (): Promise<ModelProtocolVariables> => {
    const request = options.cccMetasoV2!;
    await options.beforeSubmit?.();
    options.assertConnectionCurrent?.();
    const capability = await readCccMetasoV2Capability(request.modelId, provider.apiKey || '', options.signal);
    options.assertConnectionCurrent?.();
    const { body } = prepareCccMetasoV2Request(request, capability);
    const seedanceContent = request.references.all.length ? await cccReferenceContent(request, options.signal) : body.content;
    options.assertConnectionCurrent?.();
    return { prompt: body.content[0].text, duration: body.duration,
      ...(cccExtended ? { seedanceContent } : {}),
      aspectRatio: body.ratio, seedanceResolution: body.resolution };
  })() : options.variables;
  assertReferenceMediaDeliverable(options.model.name, JSON.stringify(protocol), variables);

  const projectId = useAppStore.getState().currentProjectId;
  if (fixedMagi && (!options.nodeId || !projectId)) throw new Error('MAGI-2 需要可以保留原任务的项目，请从项目内生成');
  const sourceModel = useAppStore.getState().config.generalModels?.find((model) => model.id === options.model.id
    && model.providerConfigId === options.model.providerConfigId);
  const expectedOutputCount = options.category === 'image' && options.expectedImageOutputs !== undefined
    ? readBatchCount(options.expectedImageOutputs) : readBatchCount(options.variables.n);
  const fixedImageOutputs = !range && options.category === 'image' && options.expectedImageOutputs !== undefined && expectedOutputCount > 1
    ? { expectedImageOutputs: expectedOutputCount } : {};
  const imageOutputBounds = range ? { imageOutputCountRange: range } : {};
  const videoGeneration = options.category === 'video' ? captureVideoTaskGeneration(options.nodeId) : undefined;
  let receipt: MediaTaskReceipt | undefined;
  let nativeTask: NativeMediaTaskRecord | undefined, nativeRemoteId: string | undefined, nativeSent = false;
  let nativePreparation: NativeMediaSubmissionPreparation | undefined;
  const nodeSignal = options.nodeId ? registerNodePolling(options.nodeId, options.signal) : undefined;
  const signal = nodeSignal ?? options.signal;
  let releaseOperation: ReturnType<typeof registerMediaNodeOperation> | undefined;
  try {
    signal?.throwIfAborted();
    if (options.nodeId) releaseOperation = registerMediaNodeOperation(options.nodeId);
    const submitOptions = { apiKey: provider.apiKey || '', baseUrl, protocol, variables, signal, validateResponse,
      ...(cccOperationId ? { cccOperationId } : {}),
      ...(options.relayonUpload ? { relayonUpload: options.relayonUpload } : {}),
      ...(usesVolcengineTos || cccReferenceUpload || cccMetasoV2 ? { sensitive: true } : {}),
      ...(usesRelayonProtocol ? { normalizeSubmitResponse: normalizeRelayonVideoSubmitResponse } : {}),
      ...(nativeOperation && protocol.mode === 'async' ? { captureRecoveryContext: (payload: unknown) => captureNativeProtocolContext(protocol, payload, variables, [provider.apiKey || '']) } : {}),
      ...(gateway?.id === 'beatapi' || getProviderPolicy(catalogId).submitIdempotency ? { idempotencyKey: crypto.randomUUID() } : {}),
    };
    // 在请求完成构建后保存回执，同一请求体只构建一次。
    const beforeSend = async (): Promise<void> => {
      options.assertConnectionCurrent?.();
      if (nativeOperation) {
        if (protocol.mode === 'async') nativeProtocolQueryPaths(protocol);
        const scheme = 'media-input-v3' as const;
        const originNode = useAppStore.getState().nodes.find((node) => node.id === options.nodeId);
        if (originNode && getMediaGenerationCategory(originNode.data.type) !== options.category) throw new Error('原节点与媒体类型不一致');
        nativePreparation = await useAppStore.getState().beginNativeMediaSubmissionPreparation(nativeContext!);
        signal?.throwIfAborted();
        const baseline = await captureNativeVideoSubmissionBaseline(nativeContext!, options.nodeId!, undefined, scheme, { preparedReferences: true, preparation: nativePreparation });
        const queryDigest = await nativeProtocolQueryDigest(options.model.modelId, protocol);
        const serverId = cccExtended ? CCC_METASO_REFERENCES_SERVER : cccMetasoV2 ? CCC_METASO_V2_SERVER
          : protocol.mode === 'async' ? await captureNativeQueryContractId(catalogId, options.category, options.model.modelId, queryDigest) : undefined;
        if (fixedMagi && !serverId) throw new Error('MAGI-2 原生查询合同未登记，未提交请求');
        const operationId = cccOperationId ?? crypto.randomUUID();
        const credentialProof = serverId ? await nativeQueryCredentialProof(operationId, options.model.providerConfigId, provider.apiKey) : undefined;
        const requestFingerprint = options.relayonUpload && uploadRequest
          ? await options.relayonUpload.fingerprint(uploadRequest.renderedBody)
          : options.category === 'image' || (options.category === 'video' && profile?.preset === 'custom')
            ? await nativeMediaProtocolRequestDigest(variables, signal)
            : await sha256BytesHex(new TextEncoder().encode(projectModelSourceToken(options.variables)));
        nativeTask = await prepareNativeMediaTask({ context: nativeContext!, operationId, nodeId: options.nodeId!,
          providerConfigId: options.model.providerConfigId, providerBase: baseUrl,
          modelRef: sourceModel ? `general/${options.model.id}` : `${options.model.providerConfigId}/${options.model.modelId}`,
          recovery: { kind: 'general-protocol', modelId: options.model.modelId, digest: queryDigest, ...(serverId ? { serverId, credentialProof } : {}), expectedCount: expectedOutputCount, ...imageOutputBounds },
          protocolDigest: await nativeProtocolTaskDigest(options.model.modelId, protocol), category: options.category,
          fingerprintScheme: scheme,
          submissionKind: protocol.mode === 'sync' ? 'sync' : 'async',
          requestFingerprint,
          inputFingerprint: baseline.inputFingerprint, sourceCanvasRevision: baseline.canvasRevision });
        await assertNativeMediaPrepared(nativeTask, { preparation: nativePreparation });
        await options.beforeSubmit?.();
        await assertNativeVideoSubmissionInput(nativeTask, nativeContext!);
        const latest = useAppStore.getState().config;
        const currentModel = latest.generalModels?.find((model) => model.id === options.model.id);
        if (latest.providers[options.model.providerConfigId] !== provider || sourceModel && currentModel !== sourceModel) throw new Error('原模型连接在提交前已变化');
        await options.beforeSubmit?.();
        await assertNativeVideoSubmissionInput(nativeTask, nativeContext!);
        // 进程在收到远端 ID 前退出时，已有耐久记录会阻止将原请求当作未发送。
        nativeTask = await recordNativeMediaSubmission(nativeTask.operationId, nativeTask.lease, { unknown: true });
        const finalConfig = useAppStore.getState().config;
        if (finalConfig.providers[options.model.providerConfigId] !== provider || sourceModel && finalConfig.generalModels?.find((model) => model.id === options.model.id) !== sourceModel) throw new Error('原模型配置已变化');
        options.assertConnectionCurrent?.();
        signal?.throwIfAborted(); nativePreparation.assertCurrent(); nativeSent = true; nativePreparation.release();
      } else if ((protocol.mode === 'async' || usesMinimaxProtocol && options.category === 'audio') && options.nodeId && projectId) {
        const attemptId = fixedMagi ? crypto.randomUUID() : undefined;
        const credentialProof = attemptId
          ? await nativeQueryCredentialProof(attemptId, options.model.providerConfigId, provider.apiKey) : undefined;
        if (fixedMagi) await options.beforeSubmit?.();
        signal?.throwIfAborted();
        options.assertConnectionCurrent?.();
        receipt = savePendingTask({ nodeId: options.nodeId, projectId,
          nodeType: NODE_TYPE_BY_CATEGORY[options.category], provider: 'general', providerConfigId: options.model.providerConfigId,
          taskId: '', taskType: 'custom-protocol', submitted: false, videoGeneration,
          ...(attemptId ? { attemptId, credentialProof } : {}),
          mediaDownloadAccess,
          batchCount: expectedOutputCount, ...fixedImageOutputs, ...imageOutputBounds });
      }
    };
    const guardedOptions = { ...submitOptions, beforeSubmit: beforeSend };
    const uploadRequest = options.relayonUpload ? prepareRelayonVideoSubmission(guardedOptions) : undefined;
    const submitted = await (uploadRequest ? uploadRequest.submit() : submitModelProtocol(guardedOptions));
    if (nativeTask) {
      if (nativeTask.submissionKind === 'sync') {
        assertModelProtocolResult(options.category, submitted);
        if (!submitted.urls?.length || submitted.urls.length > 128) throw new Error('同步协议产物集合为空或超过安全上限，原操作保留供核对');
        assertImageOutputCount(range, submitted.urls.length);
        // 已付费返回的产物先保存到原持久根；当前窗口切集或取消不能把它丢弃。
        await assertNativeMediaResultRetention(nativeTask);
        nativeTask = await prepareNativeSyncDownload(nativeTask, submitted.urls, mediaDownloadAccess, provider.apiKey);
        if (nativeTask.syncDownload) {
          try { nativeTask = await saveNativeSyncDownload(nativeTask); }
          catch { throw createNativeMediaPendingError(nativeTask); }
        } else {
          const localResults = [];
          for (const url of submitted.urls) {
            localResults.push(await persistNativeMediaResult(url, nativeContext!.canvasId, { category: options.category,
              namedRootVideo: nativeTask.namedRootVideo, namedRootImage: Boolean(nativeTask.namedRootImageLabel),
              mediaDownloadAccess, label: nativeTask.namedRootImageLabel || nativeTask.namedRootVideoLabel || '原同步媒体',
              missingFileMessage: '同步媒体尚未保存到原项目目录' }));
          }
          await assertNativeMediaResultRetention(nativeTask);
          nativeTask = await retainNativeMediaOutputs(nativeTask, localResults);
        }
        if (signal?.aborted || !isProjectExpectedContextCurrent(nativeContext!, useAppStore.getState(), { checkCanvasRevision: false })) {
          throw createNativeMediaPendingError(nativeTask);
        }
        return await continueNativeMediaTask(nativeTask, signal);
      }
      nativeRemoteId = submitted.taskId;
      if (!nativeRemoteId || !submitted.poll) throw new Error('原调用没有返回可确认的远端任务 ID，请到平台核对');
      nativeTask = await recordNativeMediaSubmission(nativeTask.operationId, nativeTask.lease, { taskId: nativeRemoteId, pollContext: submitted.recoveryContext });
      return await continueNativeMediaTask(nativeTask, signal);
    }
    if (submitted.urls) {
      assertModelProtocolResult(options.category, submitted);
      assertImageOutputCount(range, submitted.urls.length);
      const outputIdentity = range ? { expectedImageOutputs: submitted.urls.length, ...imageOutputBounds } : fixedImageOutputs;
      const resultUrls = sanitizeMediaResultUrls(submitted.urls, provider.apiKey);
      // 同步接口已交付结果，不需要也不能重新提交生成来重试本地保存。
      if (resultUrls && options.nodeId && projectId) {
        const taskId = receipt?.taskId || `result-${crypto.randomUUID()}`;
        receipt = receipt ? updatePendingTask(receipt.nodeId, { taskId, submitted: true, resultUrls,
          mediaDownloadAccess, mediaRecoveryState: 'delivery_pending', ...outputIdentity }, receipt.taskId, receipt.attemptId)
          : savePendingTask({ nodeId: options.nodeId, projectId, nodeType: NODE_TYPE_BY_CATEGORY[options.category],
            provider: 'general', providerConfigId: options.model.providerConfigId, taskType: 'custom-protocol',
            taskId, submitted: true, resultUrls, mediaDownloadAccess, videoGeneration,
            mediaRecoveryState: 'delivery_pending', batchCount: expectedOutputCount, ...outputIdentity });
      }
      return Object.assign(submitted.urls, { mediaDownloadAccess, ...(receipt ? { taskReceipt: receipt } : {}) });
    }
    if (!submitted.poll || !submitted.taskId) throw new Error('异步调用协议未返回轮询配置');
    const poll = { ...submitted.poll, maxDurationMs: submitted.poll.maxDurationMs ?? MEDIA_POLL_MAX_DURATION_MS,
      ...(usesVolcengineTos ? { sensitive: true } : {}),
      ...nextRouterPollOptions(catalogId, options.model.modelId),
      ...(catalogId === 'relayonapi' && options.category === 'video'
        && usesRelayonModelProtocol(options.model.modelId, options.model.executionProfile)
        ? { resultUrlFallbackPaths: [...new Set(RELAYON_VIDEO_RESULT_URL_PATHS)] } : {}),
    };
    if (usesVolcengineTos) {
      // 上游也可能回显素材；只保留安全任务身份，签名输入不能随 resolved poll 落盘。
      assertPrivatePoll(submitted.taskId);
      if (receipt) receipt = updatePendingTask(receipt.nodeId, { taskId: submitted.taskId, submitted: true }, receipt.taskId, receipt.attemptId);
      assertPrivatePoll(poll);
    }
    if (receipt) receipt = updatePendingTask(receipt.nodeId, { taskId: submitted.taskId, protocolPoll: poll, submitted: true }, receipt.taskId, receipt.attemptId);

    // Old chat/transition adapters can serialize an unsaved result URL. Opt in only for an ordinary canvas receipt.
    const ordinaryVideoReceipt = receipt && projectId && options.category === 'video'
      && useAppStore.getState().nodes.some((node) => node.id === options.nodeId && node.type === 'ai-video')
      && getPendingTasksForProject(projectId).some((task) => task.nodeId === options.nodeId
        && task.taskId === submitted.taskId && task.attemptId === receipt?.attemptId && !task.mediaContext);
    const queryController = fixedMagi ? new AbortController() : undefined;
    const unsubscribe = queryController && useAppStore.subscribe(() => {
      try { options.assertConnectionCurrent?.(); }
      catch (error) { queryController.abort(error); }
    });
    const validatePoll = layer && layer.channel === catalogId ? (payload: unknown) => {
      const [status] = readModelProtocolPathValues(payload, poll.statusPath);
      if (poll.successValues.includes(String(status).trim().toLowerCase()) && poll.resultUrlPath?.endsWith('.url')) {
        assertLayerEntries(payload, poll.resultUrlPath.slice(0, -4));
      }
    } : usesMinimaxProtocol ? assertMinimaxQueryResponse : undefined;
    const result = await (async () => {
      try {
        options.assertConnectionCurrent?.();
        return await pollResolvedModelProtocol(poll, provider.apiKey || '',
          queryController && signal ? AbortSignal.any([signal, queryController.signal]) : queryController?.signal ?? signal,
          baseUrl, validatePoll, usesVolcengineTos, submitted.taskId,
          ordinaryVideoReceipt ? catalogId : undefined);
      } finally { unsubscribe?.(); }
    })();
    assertModelProtocolResult(options.category, result);
    if (!result.urls) throw new Error('媒体模型任务完成但未返回结果 URL');
    assertImageOutputCount(range, result.urls.length);
    if (receipt) updatePendingTask(receipt.nodeId, { mediaRecoveryState: 'delivery_pending',
      ...(range ? { expectedImageOutputs: result.urls.length } : {}) }, receipt.taskId, receipt.attemptId);
    // 每类媒体都在本地保存和目标回填后确认，数组携带当次身份而非读取最新节点任务。
    return Object.assign(result.urls, {
      mediaDownloadAccess: ordinaryVideoReceipt ? withVideoDownloadAlternates(mediaDownloadAccess, result.videoDownloadAlternates) : mediaDownloadAccess,
      ...(receipt ? { taskReceipt: receipt } : {}),
    });
  } catch (rawError) {
    const receivedId = rawError instanceof Error ? (rawError as Error & { nativeTaskId?: unknown }).nativeTaskId : undefined;
    const error = usesVolcengineTos ? redactVolcengineError(rawError, provider.apiKey) : rawError;
    if (error instanceof Error && ['NativeMediaTaskPending', 'NativeMediaTaskDelivered', 'NativeMediaTaskFailed'].includes(error.name)) throw error;
    const httpError = getHttpResponseError(error);
    if (nativeTask) {
      const prepared = nativeTask;
      if (!nativeRemoteId && isSafeNativeProtocolTaskId(receivedId, [provider.apiKey || ''])) nativeRemoteId = receivedId;
      let recovered = false;
      if (cccMetasoV2 && nativeSent && !nativeRemoteId && !httpError?.definitiveFailure && !signal?.aborted
        && prepared.status === 'outcome-unknown' && prepared.operationId === cccOperationId) {
        try {
          const current = () => {
            options.assertConnectionCurrent?.();
            signal?.throwIfAborted();
            if (useAppStore.getState().config.providers[options.model.providerConfigId] !== provider
              || !isProjectExpectedContextCurrent(nativeContext!, useAppStore.getState(), { checkCanvasRevision: false })) {
              throw new Error('原连接或画布已变化');
            }
          };
          current();
          const existing = await readCccMetasoV2OriginalOperation(prepared.operationId, provider.apiKey || '', signal);
          current();
          if (isSafeNativeProtocolTaskId(existing, [provider.apiKey || ''])) {
            nativeRemoteId = existing;
            recovered = true;
          }
        } catch { /* The durable unknown receipt stays intact. No re-POST. */ }
      }
      const retained = await recordNativeMediaSubmission(prepared.operationId, prepared.lease, nativeRemoteId ? { taskId: nativeRemoteId }
        : !nativeSent || httpError?.definitiveFailure ? { notStarted: true } : { unknown: true }).catch(() => prepared);
      if (recovered && retained.status === 'submitted' && retained.remoteTaskId === nativeRemoteId) {
        return await continueNativeMediaTask(retained, signal);
      }
      if (retained.status === 'failed' && (!nativeSent || httpError?.definitiveFailure)) {
        throw usesMinimaxProtocol && httpError?.definitiveFailure ? nativeMinimaxRejection(httpError) : error;
      }
      throw createNativeMediaPendingError(retained, error);
    }
    const hint = usesMinimaxProtocol && httpError ? getMinimaxMediaAccessHint(httpError.message) : undefined;
    const failure = hint && httpError ? new ModelProtocolHttpError(httpError.status, hint,
      httpError instanceof ModelProtocolHttpError ? httpError.retryAfterMs : undefined, httpError.definitiveFailure) : error;
    const rejected = !receipt?.taskId && getHttpResponseError(failure)?.definitiveFailure === true;
    if (receipt && !(failure instanceof PollTaskFailedError) && !rejected) {
      const paused = pauseMediaTask(receipt, failure, !receipt.taskId ? 'submit_unknown'
        : isPollTimeoutError(failure) ? 'query_timeout' : 'query_interrupted');
      if (paused) throw paused;
    }
    if (receipt && (failure instanceof PollTaskFailedError || rejected)) removeFailedMediaTask(receipt);
    throw failure;
  } finally {
    nativePreparation?.release();
    if (options.nodeId) cleanupNodePolling(options.nodeId, nodeSignal);
    releaseOperation?.();
  }
}
