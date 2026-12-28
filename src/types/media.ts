/** 媒体生成与图片编辑领域类型。 */
import type { AudioOutputFormat, AudioTtsVoice } from './aiTypes';
import type { CanvasContext } from './project';

/** 扩图编辑器确认的画幅、模型和工作流参数。 */
export interface OutpaintSettings {
  size: string;
  width: number;
  height: number;
  model: string;
  provider: string;
  prompt: string;
  workflowId?: string;
  workflowInputs?: Record<string, string>;
}

/** 结果节点保留的独立扩图垫图；生成回填不能替换该输入身份。 */
export interface OutpaintInput {
  url?: string;
  assetId?: string;
  relativePath?: string;
  storageRootRef?: string;
  width: number;
  height: number;
}

/** 只在内存中持有同一保存队列的位置，不得放入媒体回执或其它持久化对象。 */
export interface NativeMediaSubmissionPreparation {
  readonly context: CanvasContext;
  readonly canvasRevision: number;
  assertCurrent(): void;
  release(): void;
}

export type MediaKind = 'image' | 'video' | 'audio';

export type AudioGenerationPurpose = 'music' | 'speech';

export type MediaDeliveryMode = 'chat' | 'canvas' | 'both';
/** 新媒体回执只保存原目的地身份与可选音频用途，不保存请求正文或凭据。 */
export interface NativeMediaOrigin {
  conversationId: string;
  messageId: string;
  agentTaskId?: string;
  modelId?: string;
  audioPurpose?: AudioGenerationPurpose;
  deliveryMode: MediaDeliveryMode;
}

export type NativeMediaLocalResultStorage = 'project-root-video-v1' | 'project-root-image-v1';

export interface NativeMediaLocalResult {
  relativePath: string;
  bytes: number;
  sha256: string;
  /** 画布生成的图片与视频可在项目主根保留节点命名，回执继续核对其原始字节。 */
  storage?: NativeMediaLocalResultStorage;
}
/** 完整的原作业产物集合；序号是投递身份，不能用请求数量截断。 */
export interface NativeMediaLocalOutput extends NativeMediaLocalResult {
  category: MediaKind;
  musicTrackFile?: NativeAudioContentFile;
}
export interface NativeAudioContentFile extends NativeMediaLocalResult { mimeType: 'application/json' }
export interface NativeMusicTrackMetadata { musicTitle: string; musicLyrics: string; musicClipId: string }
/** 已归档对话素材的本地文件绑定，只用于展示。 */
export interface NativeArchiveChatMedia extends NativeMediaLocalResult {
  fileId: string;
  storageRootRef: string;
  kind: MediaKind;
  audioPurpose?: 'speech' | 'music';
}
export interface NativeMediaCompletion {
  taskCount: number; failedTasks: number;
  failedSubmissions?: number; unknownSubmissions?: number; notStartedSubmissions?: number;
}
/** 不可变查询合同身份；分阶段提交意图由对应原生 sidecar 单独保留。 */
export interface NativeMediaRecoveryBinding {
  kind: 'general-protocol' | 'workflow' | 'builtin-audio' | 'builtin-image' | 'builtin-video';
  workflowId?: string;
  modelId?: string;
  serverId?: string;
  digest?: string;
  expectedCount?: number;
  imageOutputCountRange?: import('./aiTypes').ImageOutputCountRange;
  credentialProof?: string;
}
export interface NativeApimartImageBatch {
  version: 1;
  requestedCount: number;
  submissions: Array<{ id: string; state: 'prepared' | 'unknown' | 'submitted' | 'not-started' | 'failed'; taskIds: string[] }>;
  tasks: Array<{ taskId: string; state: 'submitted' | 'completed' | 'failed'; results?: NativeMediaLocalResult[] }>;
  uncertainAcknowledged?: true;
}

/** 用户显式选择或审批前锁定的媒体参数；不包含提示词、素材和凭据。 */
export interface MediaGenerationParameters {
  aspectRatio?: string;
  resolution?: string;
  duration?: number;
  imageQuality?: string;
  imageBackground?: string;
  imageOutputFormat?: import('./aiTypes').ImageOutputFormat;
  imageFrameCount?: number;
  imageFrameDurationMs?: number;
  imageTransparent?: boolean;
  videoFps?: number;
  generateAudio?: boolean;
}

export interface MediaGenerationIntent extends MediaGenerationParameters {
  kind: MediaKind;
  prompt: string;
  /** GeneralModelConfig.id 或供应商模型 value。 */
  modelRef?: string;
  deliveryMode: MediaDeliveryMode;
  /** 音频生成时用于区分音乐与语音，底层仍复用音频节点执行能力。 */
  audioPurpose?: AudioGenerationPurpose;
  /** 音色 ID、格式和速度由所选音频模型在提交前校验。 */
  audioVoice?: AudioTtsVoice;
  audioFormat?: AudioOutputFormat;
  audioSpeed?: number;
  musicTitle?: string;
  musicLyrics?: string;
  /** 云工作流按节点/字段映射的本轮参数。 */
  workflowInputs?: Record<string, string>;
  runninghubModelParameters?: Record<string, string>;
}

export type MediaGenerationStatus =
  | 'queued'
  | 'generating'
  | 'paused'
  | 'submit_unknown'
  | 'succeeded'
  | 'failed';

export type CanvasMaterializationStatus =
  | 'none'
  | 'pending'
  | 'created'
  | 'failed';

/**
 * 产物落盘状态，与「生成成功」严格区分：
 * - saved：已写入项目数据目录，url 指向本地文件；
 * - skipped：无项目或非桌面端，本就不该落盘；
 * - failed：生成已完成但没能保存，url 仍是签名地址或 blob 等临时地址，重启后可能失效。
 */
export type MediaPersistenceStatus = 'saved' | 'skipped' | 'failed';

export interface MediaGenerationResult {
  parameters?: MediaGenerationParameters;
  /** 异步生成的交付回执；只有保存及目标回填成功后才能确认。 */
  taskReceipt?: import('./aiTypes').MediaTaskReceipt;
  workflowApiOutputs?: import('./workflowApi').CloudWorkflowOutput[];
  workflowApiTaskId?: string;
  runninghubOutputs?: import('./runninghub').RunningHubOutput[];
  id: string;
  kind: MediaKind;
  deliveryMode: MediaDeliveryMode;
  /** 优先为项目本地 asset URL；Web 模式或落盘失败时为 sourceUrl。 */
  url: string;
  sourceUrl: string;
  filePath?: string;
  /** 落盘状态；failed 时 url 是临时地址，需要提示用户重试保存。 */
  persistence: MediaPersistenceStatus;
  /** persistence 为 failed 时的原因。 */
  persistError?: string;
  prompt: string;
  modelId: string;
  provider: string;
  width?: number;
  height?: number;
  audioPurpose?: AudioGenerationPurpose;
  createdAt: number;
}

/** 仅在本轮交付中携带同一作业的其他候选；拆成独立消息后才持久化。 */
export interface MediaGenerationDelivery extends MediaGenerationResult {
  additionalResults?: MediaGenerationResult[];
  expectedOutputCount?: number;
}

export interface ResolvedMediaModel {
  configId: string;
  requestModel: string;
  provider: string;
  audioPurpose?: AudioGenerationPurpose;
  /** 选中的是 ComfyUI 工作流时带上，生成入口据此走本地工作流 */
  workflowId?: string;
}
/** 角色图片任务只保存原查询身份；提交正文与运行时对象不进入回执。 */
export type CharacterVisualGenerationParameters = Pick<import('./aiTypes').AIImageGenParams,
  'aspectRatio' | 'imageSize' | 'imageQuality' | 'imageBackground' | 'imageOutputFormat'
  | 'imageFrameCount' | 'imageFrameDurationMs' | 'imageTransparent' | 'workflowInputs' | 'runninghubModelParameters'>;

export interface CharacterImageTaskRecovery {
  version: 1;
  kind: 'builtin' | 'apimart' | 'general-async' | 'workflow' | 'protocol';
  connectionId: string;
  providerBase: string;
  modelRef: string;
  configurationDigest: string;
  expectedCount: number;
  imageOutputCountRange?: import('./aiTypes').ImageOutputCountRange;
  tasks: Array<{ taskId: string; recoveryContext?: Record<string, unknown> }>;
  builtinMode?: 'standard' | 'protocol' | 'volcengine' | 'ccc' | 'dreamina';
  workflow?: import('../services/indexedDb/nativeWorkflowRepository').NativeWorkflowDescriptor;
  query?: {
    modelId: string;
    digest: string;
    serverId?: string;
    credentialProof?: string;
  };
  mediaDownloadAccess?: import('./aiTypes').MediaDownloadAccess;
}
