/**
 * AI 执行层共享类型，覆盖生成参数、模型协议、轮询映射以及各媒体结果结构。
 */
import type { CodexTextScope } from '../services/ai/codexTextModel';

export interface AIGenerateParams {
  prompt: string;
  model: string;      // model value (e.g. 'ppio/qwen/qwen3.5-397b-a17b')
  provider: string;   // provider id (e.g. 'ppio')
  /** 关联的节点 ID（用于中断恢复） */
  nodeId?: string;
  /** 仅供本次 Codex 文字任务使用。指定节点只绑定上下文，不会追加未选中的连线素材。 */
  codexScope?: CodexTextScope;
  /** 可选取消信号，仅用于当前调用，不持久化。 */
  signal?: AbortSignal;
  /** 追加到消息末尾的图片；文本/VLM 请求统一转换为受限 Base64 data URL。 */
  imageUrls?: string[];
  /** 本地 ComfyUI 文本工作流；不走普通文本厂商鉴权。 */
  workflowId?: string;
  workflowInputs?: Record<string, string>;
}

export interface TextGenerationResult {
  text: string;
  /** 调用方完成文本回填及历史保存后，再确认交付。 */
  comfyTaskId?: string;
}

export type ImageOutputFormat = 'png' | 'gif' | 'svg';

/** 原图输出参数；GIF选项与精灵动画节点的帧数分开。 */
export interface ImageOutputParameters {
  imageOutputFormat?: ImageOutputFormat;
  imageFrameCount?: number;
  imageFrameDurationMs?: number;
  imageTransparent?: boolean;
}

export interface ImageParameterRange {
  min: number;
  max: number;
  step?: number;
  default: number;
}

export interface AIImageGenParams extends AIGenerateParams, ImageOutputParameters {
  imagePromptResolution?: { original: string; replacement: string };
  /** 仅供完整交付多候选的图片节点／对话入口使用，不写入厂商请求。 */
  collectCandidates?: boolean;
  /** 角色工作台只使用显式选择的素材，交付到角色任务。 */
  characterWorkbench?: 'project' | 'global';
  /** 角色局部编辑使用透明 PNG 蒙版，仅向明确支持的 multipart 合同传递。 */
  characterPaintMask?: string;
  workflowApiTaskContext?: import('./workflowApi').CloudWorkflowTaskContext;
  runninghubModelParameters?: Record<string, string>;
  runninghubTaskContext?: import('./runninghub').RunningHubTaskContext;
  imageSize?: string;     // '1K' | '2K' | '4K'
  imageQuality?: string;  // 厂商声明的生成质量，与分辨率独立
  imageBackground?: string; // 厂商声明的图片背景；空字符串显式使用接口默认
  aspectRatio?: string;   // '1:1' | '16:9' | '9:16' | ...
  image_urls?: string[];  // 参考图片 URL（从 @图片节点 引用中提取）
}

export type ProtocolJsonValue =
  | string
  | number
  | boolean
  | null
  | ProtocolJsonValue[]
  | { [key: string]: ProtocolJsonValue };

export type ModelProtocolHttpMethod = 'GET' | 'POST';

export type ModelProtocolBodyEncoding = 'json' | 'form-urlencoded' | 'multipart';

export type ModelProtocolResponseType = 'json' | 'text' | 'binary';

export type ModelProtocolAuthType = 'bearer' | 'header' | 'query' | 'none';

export interface ModelProtocolAuthConfig {
  type: ModelProtocolAuthType;
  /** header/query 模式使用的字段名；密钥值只在运行时注入。 */
  name?: string;
  /** 可选值前缀，例如 `Token `；Bearer 默认使用 `Bearer `。 */
  prefix?: string;
}

export interface ModelProtocolRequestTemplate {
  method: ModelProtocolHttpMethod;
  /** 只允许相对于连接 baseUrl 的同源路径。 */
  path: string;
  /** append 默认拼接到 baseUrl；origin 从同源根路径发起。 */
  pathMode?: 'append' | 'origin';
  /** 受控静态请求头；禁止覆盖鉴权、来源、Cookie 和传输层字段。 */
  headers?: Record<string, string>;
  query?: Record<string, ProtocolJsonValue>;
  /** 请求体编码，缺省为 JSON。multipart 文件只接受受控的 data URL 声明。 */
  bodyEncoding?: ModelProtocolBodyEncoding;
  /** 序列化后的真实请求体字节上限；只在发送前校验，不包含请求头。 */
  maxBodyBytes?: number;
  body?: ProtocolJsonValue;
}

export type ModelProtocolPollBackoff = 'fixed' | 'linear' | 'exponential';

export interface ModelProtocolPollRetryConfig {
  /** 仅状态查询可重试的 HTTP 状态码。 */
  httpStatuses?: number[];
  /** 连续查询错误最多重试次数，默认 3。 */
  maxRetries?: number;
  backoff?: ModelProtocolPollBackoff;
  /** 本地退避上限；遵循 Retry-After 时不提前重查，仍受总等待预算约束。 */
  maxDelayMs?: number;
  /** 是否遵循响应中的 Retry-After，默认 true。 */
  honorRetryAfter?: boolean;
  /** 是否重试瞬时网络错误，默认 true。 */
  retryNetworkErrors?: boolean;
}

export interface ModelProtocolResultConfig {
  urlPath?: string;
  textPath?: string;
  base64Path?: string;
  mimeType?: string;
  /** 对 Base64 原始媒体执行受控容器封装。 */
  base64Transform?: {
    type: 'pcm-s16le-to-wav';
    sampleRate: number;
    channels?: number;
  };
  /** 使用当前协议鉴权下载同源 URL，并将结果归一化为 data URL。 */
  fetchUrl?: boolean;
  /** 异步任务完成后按提交任务 ID 读取二进制结果；与响应字段映射互斥。 */
  download?: Pick<ModelProtocolRequestTemplate, 'path' | 'pathMode' | 'headers' | 'query'> & {
    method: 'GET';
  };
}

export interface ModelProtocolResponseConfig {
  type: ModelProtocolResponseType;
  /** 异步提交响应中的任务 ID 路径。 */
  taskIdPath?: string;
  result?: ModelProtocolResultConfig;
  errorPath?: string;
}

export interface ModelProtocolPollResponseConfig {
  statusPath: string;
  successValues: string[];
  failureValues: string[];
  result: ModelProtocolResultConfig;
  errorPath?: string;
  progressPath?: string;
}

/** version 1 兼容输入；不再作为新协议的写入格式。 */
export interface LegacyModelProtocolPollTemplate extends ModelProtocolRequestTemplate {
  statusPath: string;
  successValues: string[];
  failureValues: string[];
  resultUrlPath?: string;
  resultTextPath?: string;
  resultBase64Path?: string;
  resultMimeType?: string;
  errorPath?: string;
  progressPath?: string;
  intervalMs?: number;
  maxAttempts?: number;
  maxDurationMs?: number;
  retry?: ModelProtocolPollRetryConfig;
}

export interface ModelProtocolPollTemplate extends ModelProtocolRequestTemplate {
  response: ModelProtocolPollResponseConfig;
  magiGateway?: boolean;
  intervalMs?: number;
  maxAttempts?: number;
  maxDurationMs?: number;
  retry?: ModelProtocolPollRetryConfig;
}

export interface ModelExecutionProtocolV1 {
  version: 1;
  mode: 'sync' | 'async';
  /** 缺省为 Bearer，保持旧配置兼容。 */
  auth?: ModelProtocolAuthConfig;
  /** 对话助手仅接受显式声明的 OpenAI SSE 兼容流。 */
  streamFormat?: 'openai-sse';
  submit: ModelProtocolRequestTemplate;
  /** 同步响应类型，缺省为 JSON；异步协议固定使用 JSON。 */
  responseType?: ModelProtocolResponseType;
  /** 同步协议的结果 URL 路径。 */
  resultUrlPath?: string;
  /** 同步文本协议的结果文本路径。 */
  resultTextPath?: string;
  /** 同步 JSON 响应中的 Base64 媒体路径。 */
  resultBase64Path?: string;
  /** Base64 结果或无 Content-Type 二进制响应使用的 MIME 类型。 */
  resultMimeType?: string;
  /** 提交响应或 HTTP 错误响应中的错误详情路径。 */
  errorPath?: string;
  /** 异步协议用于记录远端任务身份的提交响应路径。 */
  taskIdPath?: string;
  poll?: LegacyModelProtocolPollTemplate;
}

export interface ModelExecutionProtocolV2 {
  version: 2;
  mode: 'sync' | 'async';
  /** 缺省为 Bearer，保持旧配置兼容。 */
  auth?: ModelProtocolAuthConfig;
  /** 对话助手仅接受显式声明的 OpenAI SSE 兼容流。 */
  streamFormat?: 'openai-sse';
  submit: ModelProtocolRequestTemplate;
  response: ModelProtocolResponseConfig;
  poll?: ModelProtocolPollTemplate;
}

export type ModelExecutionProtocol = ModelExecutionProtocolV1 | ModelExecutionProtocolV2;

/** parser、编辑器与执行器统一使用的规范协议。 */
export type NormalizedModelExecutionProtocol = ModelExecutionProtocolV2;

export type ModelProtocolPresetId = 'openai-chat' | 'openai-responses' | 'anthropic-chat' | 'gemini-chat' | 'openai-image' | 'openai-gpt-image' | 'gpt-image-gateway-json' | 'google-image-native' | 'xai-image-native' | 'agnes-video' | 'custom' | 'plugin';

export interface ModelExecutionProfile {
  preset: ModelProtocolPresetId;
  /** preset=custom 时保存用户声明的协议。 */
  protocol?: ModelExecutionProtocol;
  /** preset=plugin 时仅保存稳定身份；适配器声明必须读取原生活动 revision。 */
  plugin?: { pluginId: string; presetId: string };
}

/** 声明式数值范围；边界默认包含，可按厂商规则改为严格大于 / 小于。 */
export interface NumericInputConstraint {
  min?: number;
  max?: number;
  minExclusive?: boolean;
  maxExclusive?: boolean;
}

/** 参考视频的本地提交前校验规则。 */
export interface ReferenceVideoInputConstraints {
  width?: NumericInputConstraint;
  durationSeconds?: NumericInputConstraint;
  /** 所有参考视频时长之和的约束。 */
  totalDurationSeconds?: NumericInputConstraint;
}

/** 参考音频的本地提交前校验规则。 */
export interface ReferenceAudioInputConstraints {
  durationSeconds?: NumericInputConstraint;
  /** 所有参考音频时长之和的约束。 */
  totalDurationSeconds?: NumericInputConstraint;
}

/** 按视频操作或参考素材形态覆盖参数能力，避免把一个全局默认套给所有任务。 */
export interface VideoParameterCapabilityOverride {
  /** 当前输入模式或操作允许的分辨率子集。 */
  resolutions?: string[];
  /** 当前输入模式允许的比例；缺省时继承模型级 ratios。 */
  ratios?: string[];
  /** 指定分辨率下的完整比例列表，未列出的档位继续使用 ratios。 */
  ratiosByResolution?: Record<string, string[]>;
  /** 当前输入模式未指定比例时的默认值；缺省时继承模型级 defaultRatio。 */
  defaultRatio?: string;
  /** 当前输入模式是否必须最终得到一个比例。 */
  requiresRatio?: boolean;
  /** 输出比例由首帧决定，不发送用户选择的比例。 */
  ratioFromFirstFrame?: boolean;
  /** 当前任务是否只允许模型自动决定时长。 */
  automaticDurationOnly?: boolean;
}

export type VideoInputModeCapability = VideoParameterCapabilityOverride;

/**
 * 视频模型输入约束。仅声明的字段生效，适用于内置厂商和用户配置的通用接口。
 * 这些规则在付费任务提交前执行，不参与请求模板变量映射。
 */
export interface VideoInputConstraints {
  /** 去除首尾空白后的提示词最少字符数。 */
  promptMinCharacters?: number;
  /** 所有 Base64 data URL 解码后的合计字节上限。 */
  maxBase64DecodedBytes?: number;
  referenceVideo?: ReferenceVideoInputConstraints;
  referenceAudio?: ReferenceAudioInputConstraints;
}

/**
 * 视频生成模型的能力声明，用于在参数面板与生成入口里按模型约束
 * 时长 / 分辨率 / 比例 / 参考素材等，替代「全局 2~15s + 通用分辨率」的兜底。
 * 字段语义与内置 Seedance 能力表（apimartVideoModels）对齐，便于同一套 UI 消费。
 */
export interface VideoModelCapability {
  /** 最终提交提示词的 Unicode 码点上限；未声明时不猜测。 */
  promptMaxCharacters?: number;
  /** 与总上限共同计算 ASCII／非 ASCII 加权预算。 */
  promptMaxNonAsciiCharacters?: number;
  /** 支持的生成操作；缺省仅用于兼容旧配置，不代表模型自动支持全部操作。 */
  operations?: VideoGenerationOperation[];
  /** 是否至少需要一份图片、视频或音频参考素材。 */
  requiresReference?: boolean;
  /** 可选分辨率档位，如 ['480p', '720p', '1080p']。 */
  resolutions?: string[];
  /** 未指定分辨率时的默认值。 */
  defaultResolution?: string;
  /** 可选宽高比，如 ['16:9', '9:16', '1:1', 'adaptive']。 */
  ratios?: string[];
  /** 未指定比例时的默认值。 */
  defaultRatio?: string;
  /** 按 text/keyframe/reference/mixed 输入形态覆盖比例约束与默认值。 */
  inputModeCapabilities?: Partial<Record<VideoGenerationInputMode, VideoInputModeCapability>>;
  /** 按 text-to-video/image-to-video/video-to-video 操作覆盖参数约束。 */
  operationCapabilities?: Partial<Record<VideoGenerationOperation, VideoParameterCapabilityOverride>>;
  /** 可选帧率档位，如 [16, 24, 30]。 */
  frameRates?: number[];
  /** 未指定帧率时的默认值。 */
  defaultFrameRate?: number;
  /**
   * 只允许这几个时长（秒）。文档写「仅支持 10 或 15 秒」这类离散取值时用它，
   * min/max 表达不了中间不可取（10~15 会放过 12，接口仍会 400）。
   */
  durations?: number[];
  /** 时长下限（秒）。 */
  minDuration?: number;
  /** 时长上限（秒）。 */
  maxDuration?: number;
  /** 未指定时长时的默认值（秒）。 */
  defaultDuration?: number;
  /** 模型自动决定时长时提交给接口的哨兵值，例如 Seedance 2.5 的 -1。 */
  automaticDurationValue?: number;
  /** 是否支持生成音频（有声视频）。 */
  supportsAudio?: boolean;
  /** 是否支持纯音频参考（无图/视频）。 */
  supportsStandaloneAudio?: boolean;
  supportsKeyframes?: boolean;
  /**
   * 是否允许首/尾帧角色与普通图片、视频或音频参考同时出现。
   * 缺省保持旧配置兼容；明确为 false 时由提交前 resolver 拒绝混用。
   */
  allowFrameAndReferenceMix?: boolean;
  /** 参考图数量上限。 */
  maxImageReferences?: number;
  /** 参考视频数量上限。 */
  maxVideoReferences?: number;
  /** 参考音频数量上限。 */
  maxAudioReferences?: number;
  /** 参考视频与音频共用的数量上限；未声明时只检查各自上限。 */
  maxVideoAudioReferences?: number;
  /** 付费请求提交前执行的输入校验规则。 */
  inputConstraints?: VideoInputConstraints;
}

/**
 * 图片生成模型的能力声明，用于按模型约束分辨率 / 比例 / 批量数量 / 参考图等，
 * 替代「全局 2K + 1:1」的兜底。字段语义与内置 APIMart 生图能力表对齐，
 * 便于同一套参数面板与生成入口消费。
 */
/** Output count chosen by the upstream service for one operation. */
export interface ImageOutputCountRange { min: number; max: number }

export interface ImageModelCapability {
  outputCountRange?: ImageOutputCountRange;
  /** 最终提交提示词的 Unicode 码点上限，优先于模型名回退。 */
  promptMaxCharacters?: number;
  /** 非 ASCII 独立预算；与上述上限按 ASCII/max + 非ASCII/nonAsciiMax <= 1 混合计数。 */
  promptMaxNonAsciiCharacters?: number;
  /** 只显示并提交厂商明确声明的原文件格式。 */
  outputFormats?: ImageOutputFormat[];
  defaultOutputFormat?: ImageOutputFormat;
  /** 这些格式只支持文生，或仅支持方图；限制在上传前校验。 */
  textOnlyOutputFormats?: ImageOutputFormat[];
  squareOnlyOutputFormats?: ImageOutputFormat[];
  gifFrameCount?: ImageParameterRange;
  gifFrameDurationMs?: ImageParameterRange;
  supportsGifTransparency?: boolean;
  /** 可选分辨率档位，如 ['1K', '2K', '4K'] 或 ['1MP', '2MP']。 */
  resolutions?: string[];
  /** 未指定分辨率时的默认值。 */
  defaultResolution?: string;
  /** 厂商明确支持的生成质量，如 ['auto', 'low', 'medium', 'high']；未声明时不发送。 */
  qualities?: string[];
  /** 未指定生成质量时的默认值，必须属于 qualities。 */
  defaultQuality?: string;
  /** 厂商明确支持的背景模式；未声明时不发送 background。 */
  backgrounds?: string[];
  /** 未指定背景模式时的默认值；缺省沿用接口默认，必须属于 backgrounds。 */
  defaultBackground?: string;
  /** 可选宽高比，如 ['1:1', '16:9', '9:16', 'auto']。 */
  ratios?: string[];
  /** 未指定比例时的默认值。 */
  defaultRatio?: string;
  /** 是否支持批量生成（n > 1）。不支持时生成入口应把数量钳制为 1。 */
  supportsBatch?: boolean;
  /** 单次批量数量上限（supportsBatch 为 true 时生效）。 */
  minBatchCount?: number;
  maxBatchCount?: number;
  /** 是否支持图生图 / 参考图（image_urls）。false 时传入参考图应报错而非静默丢弃。 */
  supportsImageReference?: boolean;
  /** 参考图数量上限（supportsImageReference 为 true 时生效）。 */
  maxImageReferences?: number;
  /** 参考图是否支持 Base64 data URI（false 表示仅支持公网 URL）。 */
  minImageReferences?: number;
  supportsDataUrlReference?: boolean;
  /** 分辨率字段名（不同模型可能用 resolution / 无此字段 / 其他）。 */
  resolutionField?: string;
  /** 是否在请求体中输出分辨率字段（部分模型如 Imagen 4.0 / Grok 无 resolution）。 */
  hasResolutionField?: boolean;
  /** 显式尺寸映射：分辨率 → 比例 → [宽, 高]；用于要求精确像素的图片接口。 */
  dimensionPresets?: Record<string, Record<string, readonly [number, number]>>;
}

/**
 * 音频生成模型的能力声明，用于按模型约束音色 / 输出格式 / 参考音频等。
 * 这是运行期厂商合同，不写入用户模型持久化结构；未声明的控件不代表平台支持。
 */
export interface AudioModelCapability {
  /** 能力类型：speech = 语音合成（TTS），music = 音乐生成（Flow Music）。 */
  kind: 'speech' | 'music';
  /** 支持的音色列表（仅 speech 生效）。 */
  voices?: string[];
  /** 预置音色选择，或用户已存在的平台音色 ID；后者不等于上传音频自动克隆。 */
  voiceInput?: 'select' | 'id';
  defaultVoice?: string;
  formats?: AudioOutputFormat[];
  defaultFormat?: AudioOutputFormat;
  speed?: { min: number; max: number; step?: number; options?: number[]; default?: number };
  /** 明确声明普通音乐生成能接收哪些现有控件。 */
  musicControls?: {
    title?: boolean;
    lyrics?: boolean;
    bpm?: boolean;
    duration?: boolean;
    autoGenerateLyrics?: boolean;
    /** 旧节点若仍开启分步写词，允许用户关闭并重新使用自己的歌词。 */
    allowDisableLegacyAutoLyrics?: boolean;
    /** 部分音乐模型只有自定义歌词模式才接受标题和时长。 */
    titleAndDurationRequireLyrics?: boolean;
    titleMaxLength?: number;
    durationRange?: { min: number; max: number };
  };
  /** 是否支持音色参考（连入的音频作为音色克隆）。当前 APIMart 两类均不支持。 */
  supportsVoiceReference?: boolean;
}

/** 异步任务提交后解析出的轮询描述；不包含 API Key。 */
export interface ResolvedModelProtocolPoll {
  magiGateway?: boolean;
  method: ModelProtocolHttpMethod;
  url: string;
  /** 原提交运行时的隐私标记，恢复查询时继续禁止记录请求；不含素材或凭据。 */
  sensitive?: boolean;
  /** 只保存鉴权方式，不保存密钥。 */
  auth?: ModelProtocolAuthConfig;
  headers?: Record<string, string>;
  bodyEncoding?: Exclude<ModelProtocolBodyEncoding, 'multipart'>;
  body?: ProtocolJsonValue;
  statusPath: string;
  successValues: string[];
  failureValues: string[];
  resultUrlPath?: string;
  /** 厂商适配器追加的明确结果路径；仅在内部任务描述中保存，不属于可编辑协议。 */
  resultUrlFallbackPaths?: string[];
  resultTextPath?: string;
  resultBase64Path?: string;
  resultMimeType?: string;
  resultBase64Transform?: ModelProtocolResultConfig['base64Transform'];
  resultFetchUrl?: boolean;
  /** 已绑定本次任务的下载请求，不包含 API Key 或完整提交响应。 */
  resultDownload?: { url: string; headers?: Record<string, string> };
  errorPath?: string;
  progressPath?: string;
  intervalMs: number;
  maxAttempts?: number;
  maxDurationMs?: number;
  retry?: ModelProtocolPollRetryConfig;
}

/** 应用批次数预算；单次请求仍由具体模型能力约束，组图产物也需完整容纳。 */
export const MAX_IMAGE_BATCH_COUNT = 16;
/** 单次拆层可交付的图层数，与普通批量生成次数分开计算。 */
export const MAX_IMAGE_LAYER_COUNT = 30;

/** 已提交任务的交付身份；不包含凭据、请求正文或素材路径。 */
export interface MediaTaskReceipt {
  projectId: string;
  nodeId: string;
  taskId: string;
  attemptId?: string;
}

export interface GenerationRecovery {
  state: 'unknown' | 'paused' | 'delivery_pending';
  receipt?: MediaTaskReceipt;
  nativeOperationId?: string;
}

/** 结果下载仅持久化非密钥描述，密钥在实际下载时读取。 */
export interface MediaDownloadAccess {
  providerConfigId: string;
  origin: string;
  auth?: ModelProtocolAuthConfig;
  validateImageContainer?: true;
}

export interface MediaTaskContext {
  projectId: string;
  conversationId?: string;
  messageId?: string;
  deliveryMode?: 'node' | 'message' | 'node+message';
  canvasNodeId?: string;
  modelId?: string;
  /** 插件宿主专用恢复身份。只保留目标节点和非敏感请求摘要，不授予画布写入权限。 */
  pluginDelivery?: { anchorNodeId: string; requestId: string; pluginId?: string; toolId?: string };
  /** 剪辑转场使用独立跟踪 ID；锚点只供用户主动取回，不是画布写入授权。 */
  editorTransition?: {
    anchorNodeId: string;
    requestId: string;
    /** 项目数据根目录内的实际文件名，不保存本机绝对路径。 */
    fileName?: string;
    delivered?: true;
  };
  /** 原任务恢复与回填所需的媒体参数，不包含提示词或素材。 */
  parameters?: import('./media').MediaGenerationParameters;
}

/** 保留既有数组调用约定，同时携带当次任务回执，禁止事后读取另一轮身份。 */
export type MediaProtocolUrls = string[] & { taskReceipt?: MediaTaskReceipt; mediaDownloadAccess?: MediaDownloadAccess };

export interface ImageGenerationResult {
  url: string;
  /** 同一次作业额外返回的候选；仅本轮传递，不递归嵌套或当作新的生成请求。 */
  additionalResults?: ImageGenerationResult[];
  /** 本作业期望交付的图片总数，与提交 n 和用户选择的作业次数分开。 */
  expectedOutputCount?: number;
  mediaDownloadAccess?: MediaDownloadAccess;
  taskReceipt?: MediaTaskReceipt;
  /** 本地 ComfyUI 已完成但尚待画布交付的任务身份，仅完成同一任务时清理。 */
  comfyTaskId?: string;
  workflowApiOutputs?: import('./workflowApi').CloudWorkflowOutput[];
  workflowApiTaskId?: string;
  runninghubOutputs?: import('./runninghub').RunningHubOutput[];
  width: number;
  height: number;
}

export interface BatchImageResult {
  /** Returned images are a back-to-front stack rather than alternative candidates. */
  layeredImageOutput?: boolean;
  mediaDownloadAccess?: MediaDownloadAccess;
  taskReceipt?: MediaTaskReceipt;
  /** 所有远端任务均已成功或明确失败；不包括提交未知或查询中断。 */
  allTasksSettled?: boolean;
  requestedCount: number;
  /** 固定多候选作业的图片交付总数；未声明时沿用 requestedCount。 */
  expectedOutputCount?: number;
  results: ImageGenerationResult[];
  /** 独立子任务有缺口时，逐项指向原始零基位置。单任务多候选按返回次序。 */
  outputIndexes?: number[];
  failedCount: number;
}

export type VideoGenerationOperation =
  | 'text-to-video'
  | 'image-to-video'
  | 'video-to-video';

/**
 * Provider-neutral input shape derived from reference roles.
 *
 * This is intentionally separate from operation: an image-to-video request may
 * use first/last keyframes or ordinary reference images, and some providers use
 * different transport values for those two cases.
 */
export type VideoGenerationInputMode =
  | 'text'
  | 'keyframe'
  | 'reference'
  | 'mixed';

export type MediaReferenceKind = 'image' | 'video' | 'audio';

export type MediaReferenceOrigin = 'prompt' | 'connection';

export type MediaReferenceRole =
  | 'reference'
  | 'first_frame'
  | 'last_frame'
  | 'reference_audio';

/** 视频节点上手动挑选的参考图：参考帧（首/中/尾）或参考角色，来源可以是连线节点或角色库。 */
export interface VideoReferenceItem {
  /** 连线节点用节点 ID，角色库用 `character:<角色 ID>`，方舟素材用 `volcengine-asset:<Asset ID>`。 */
  id: string;
  /** 请求实际使用的媒体地址；方舟素材固定为 `asset://<Asset ID>`。 */
  url: string;
  /** 仅用于界面缩略图，不能代替 url 参与生成请求。 */
  previewUrl?: string;
  label?: string;
  /** frame = 参考帧；character = 参考角色；volcengine-asset = 方舟虚拟人像库素材。 */
  kind: 'frame' | 'character' | 'volcengine-asset';
  role: MediaReferenceRole;
  mediaKind?: MediaReferenceKind;
  sourceNodeId?: string;
  provider?: 'volcengine';
  assetId?: string;
  assetGroupId?: string;
  assetGroupName?: string;
  projectName?: string;
  status?: string;
}

/**
 * 画布生成入口统一使用的参考媒体描述。
 * url 用于本地展示或本地工作流；远端模型优先使用仍然可访问的 sourceUrl。
 */
export interface MediaReference {
  kind: MediaReferenceKind;
  url: string;
  origin: MediaReferenceOrigin;
  role: MediaReferenceRole;
  sourceNodeId?: string;
  filePath?: string;
  sourceUrl?: string;
  provider?: 'volcengine';
  assetId?: string;
  assetGroupId?: string;
  projectName?: string;
}

export interface VideoGenerationReferenceInput {
  prompt: string;
  imageUrls: string[];
  videoUrls: string[];
  audioUrls: string[];
  operation: VideoGenerationOperation;
  /** 新入口始终提供；可选仅用于兼容已有 Provider adapter 和测试夹具。 */
  references?: MediaReference[];
}

export interface AIVideoGenParams {
  comfyH3MemoryPreset?: import('./comfyLaunch').ComfyH3MemoryOverride;
  /** 批次预检捕获的有效 H3 策略摘要，提交前复核。 */
  comfyH3ExpectedSettings?: string;
  /** 仅本地 ComfyUI 使用，绑定目标服务器的 RefMod 相对文件引用。 */
  comfyRefmods?: import('./comfyRefmod').ComfyRefmodSelection[];
  workflowApiTaskContext?: import('./workflowApi').CloudWorkflowTaskContext;
  runninghubModelParameters?: Record<string, string>;
  runninghubTaskContext?: import('./runninghub').RunningHubTaskContext;
  prompt: string;
  model: string;
  provider: string;
  // ── ComfyUI / RunningHub 参数 ──
  videoResolution?: number;  // 视频分辨率 (e.g. 832)
  videoFps?: number;         // 帧率 (e.g. 24)
  videoFrames?: number;      // 帧数 (e.g. 77)
  // ── 火山方舟 Seedance 参数 ──
  /** Seedance 分辨率: '480p' | '720p' | '1080p' | '4k' */
  seedanceResolution?: string;
  /** Seedance 宽高比: '16:9' | '4:3' | '1:1' | '3:4' | '9:16' | '21:9' | 'adaptive' */
  seedanceRatio?: string;
  /** Seedance 时长（整数秒）: 2-15 */
  seedanceDuration?: number;
  /** 是否生成有声视频（仅 Seedance 2.0 / 1.5 pro） */
  generateAudio?: boolean;
  // ── 通用 ──
  workflowId?: string;       // ComfyUI 工作流 ID
  workflowInputs?: Record<string, string>; // IO 节点赋值映射
  /** 关联的节点 ID（用于中断恢复） */
  nodeId?: string;
  /**
   * 调用方直接给定的参考媒体，排在提示词引用与连线引用之前。
   * 供画布之外的入口使用，例如剪辑窗口按首/尾帧生成 AI 转场。
   */
  referenceMedia?: MediaReference[];
}

/** 描述式语音控制，独立于厂商原生音色 ID 和精确速度倍率。 */
export interface AudioSpeechSettings {
  voiceStyle?: 'male' | 'female' | 'shota' | 'loli' | 'girl' | 'boy';
  /** 0 很慢、1 偏慢、2 正常、3 偏快、4 很快。 */
  pace?: number;
  duration?: number;
  /** 按工作流保存用户覆盖值；没有覆盖的字段沿用工作流原值。 */
  qwen?: Record<string, Record<string, AudioSpeechParameterValue>>;
}

export type AudioSpeechParameterValue = string | number | boolean;

export interface QwenSpeechField {
  id: string;
  nodeId: string;
  key: string;
  label: string;
  group: string;
  value: AudioSpeechParameterValue;
  kind: 'text' | 'number' | 'boolean' | 'select';
  options?: string[];
  min?: number;
  max?: number;
  step?: number;
  integer?: boolean;
  hint?: string;
  virtual?: boolean;
}

export interface QwenSpeechControls {
  workflowId: string;
  mode: 'clone' | 'design' | 'reference-design';
  fields: QwenSpeechField[];
  designNodeId?: string;
  conversionNodeId?: string;
}

export interface AudioSpeechReference {
  key: string;
  label: string;
  url?: string;
  token?: string;
  edgeId?: string;
  inputId?: string;
}

export interface AudioSpeechWorkflowControls {
  encodeId: string;
  textNodeId: string;
  textKey: string;
  generatorId: string;
  referenceInputId?: string;
  duration?: number;
  qwen?: QwenSpeechControls;
}

export interface AIAudioGenParams {
  audioSpeechSettings?: AudioSpeechSettings;
  workflowApiTaskContext?: import('./workflowApi').CloudWorkflowTaskContext;
  runninghubModelParameters?: Record<string, string>;
  runninghubTaskContext?: import('./runninghub').RunningHubTaskContext;
  prompt: string;
  model: string;
  provider: string;
  /** TTS 音色。 */
  audioVoice?: AudioTtsVoice;
  /** TTS 输出格式。 */
  audioFormat?: AudioOutputFormat;
  /** TTS 播放速度，范围 0.25-4。 */
  audioSpeed?: number;
  /** Flow Music 标题。 */
  musicTitle?: string;
  /** Flow Music 歌词；为空时可只按风格提示词生成。 */
  musicLyrics?: string;
  /** Flow Music BPM，最小值 1。 */
  musicBpm?: number;
  /** Flow Music 时长，范围 1-240 秒。 */
  musicDuration?: number;
  /** 先调用 Flow Music 歌词接口，再把结果回填到音乐生成。 */
  autoGenerateLyrics?: boolean;
  workflowId?: string;       // ComfyUI 工作流 ID
  workflowInputs?: Record<string, string>; // IO 节点赋值映射
  /** 关联的节点 ID（用于中断恢复） */
  nodeId?: string;
}

/** 平台预置音色或用户已创建的音色 ID，由实际厂商合同校验。 */
export type AudioTtsVoice = string;

export type AudioOutputFormat = 'mp3' | 'wav' | 'opus' | 'aac' | 'flac' | 'pcm';

export interface AudioGenerationResult {
  url: string;
  mediaDownloadAccess?: MediaDownloadAccess;
  taskReceipt?: MediaTaskReceipt;
  /** 本地 ComfyUI 已完成但尚待画布交付的任务身份。 */
  comfyTaskId?: string;
  workflowApiOutputs?: import('./workflowApi').CloudWorkflowOutput[];
  workflowApiTaskId?: string;
  runninghubOutputs?: import('./runninghub').RunningHubOutput[];
  /** 同步二进制接口返回的运行时数据，只用于落盘，不得写入 Store 或 IndexedDB。 */
  bytes?: Uint8Array;
  format?: AudioOutputFormat;
  clipId?: string;
  title?: string;
  lyrics?: string;
}
