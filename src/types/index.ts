/**
 * types 全局类型定义 — 定义 NodeType、BaseNodeData、CanvasProject、AppConfig、ModelOption、WorkflowDefinition 等核心类型
 */
import type { AudioOutputFormat, AudioSpeechSettings, AudioTtsVoice, ModelExecutionProfile, ImageModelCapability, VideoModelCapability, VideoReferenceItem } from './aiTypes';
import type { AudioGenerationPurpose } from './media';
import type { ImageAnnotationLayer } from '@tenney95/xiaoluo-image-editor';
import type { CanvasNoteData } from './canvasNote';
import type { Model3DState, ModelSnapshot } from './model3d';
import type { WebPreview } from './webPreview';
import type { CinemaReference } from './directorCinema';
import type { DirectorPrevisReference } from './directorPrevis';
import type { CinematographySettings } from './cinematography';
import type {
  DirectorResultManifestReference,
  DirectorRuntimeKind,
  DirectorSceneReference,
} from './directorScene';
import type { ShotlistColumnKey, ShotRow, ShotlistScriptSource, ShotlistProductionSource } from './shotlist';
import type { Locale } from '../i18n';
import type { McpToolExposure } from './mcp';
import type { McpClientConnection } from './mcpClient';
import type { AnimationFrameEdit, AnimationProcessing, AnimationSheet } from './animation';
import type { AiAppReference } from './aiApp';
import type { ComfyRefmodAsset, ComfyRefmodSelection } from './comfyRefmod';
import type { EpisodeAssetRoster } from './episodeAssets';
import type { AgentTeamProfile } from './agentTeam';
import type { CreationProfile, CreationProfileSelection } from './creationProfile';
import type { WsagentProjectMediaSelections } from './wsagentShared';
import type { CanvasAgentData, CanvasAgentGroupConfig } from './canvasAgent';

export type {
  CanvasAgentData,
  CanvasAgentGhostEdgePreview,
  CanvasAgentGhostNodePreview,
  CanvasAgentGroupConfig,
  CanvasAgentHistoryEntry,
  CanvasAgentLeadOp,
  CanvasAgentLeadPolicy,
  CanvasAgentLeadProposal,
  CanvasAgentMascotPlatform,
  CanvasAgentMascotPose,
  CanvasAgentMode,
  CanvasAgentRoleKind,
  CanvasAgentRolePreset,
  CanvasAgentRunStatus,
  CanvasAgentVerdict,
} from './canvasAgent';
export {
  CANVAS_AGENT_DEFAULT_MAX_CALLS,
  CANVAS_AGENT_DEFAULT_REVIEW_ROUNDS,
  CANVAS_AGENT_HARD_MAX_CALLS,
  CANVAS_AGENT_HARD_MAX_REVIEW_ROUNDS,
  CANVAS_AGENT_ROLE_PRESETS,
  createDefaultCanvasAgentData,
  createDefaultCanvasAgentGroupConfig,
  normalizeCanvasAgentData,
  normalizeCanvasAgentGroupConfig,
  resolveCanvasAgentPlatform,
} from './canvasAgent';

export type {
  CanvasDrawingTool,
  CanvasNoteArrowhead,
  CanvasNoteCrop,
  CanvasNoteData,
  CanvasNoteFontFamily,
  CanvasNoteFontSize,
  CanvasNoteKind,
  CanvasNoteLayerDirection,
  CanvasNoteLineType,
  CanvasNotePatch,
  CanvasNotePoint,
  CanvasNoteRoughness,
  CanvasNoteRoundness,
  CanvasNoteStrokeStyle,
  CanvasNoteStrokeWidth,
  CanvasNoteStyle,
  CanvasNoteTextAlign,
} from './canvasNote';
export { createCanvasNoteData, DEFAULT_CANVAS_NOTE_STYLE, isCanvasNoteKind } from './canvasNote';

export type {
  DirectorBlendProjectArtifact,
  DirectorCamera,
  DirectorCameraInterpolation,
  DirectorCameraKeyframe,
  DirectorCoordinateSystem,
  DirectorEnvironment,
  DirectorFrameImageArtifact,
  DirectorProjectFileReference,
  DirectorReferenceVideoArtifact,
  DirectorResultArtifact,
  DirectorResultManifest,
  DirectorResultManifestReference,
  DirectorResultProducer,
  DirectorRuntimeKind,
  DirectorScene,
  DirectorSceneEntity,
  DirectorSceneParent,
  DirectorSceneReference,
  DirectorShot,
  DirectorTimeline,
  DirectorTransform,
  DirectorVector3,
  DirectorWorldColor,
} from './directorScene';

export type { ShotFrameBinding, ShotVideoBinding, ShotFrameCandidate, ShotlistColumnKey, ShotRow } from './shotlist';
export {
  buildShotFramePrompt,
  buildShotPlaceholderText,
  collectShotFrameCandidates,
  formatShotRowBrief,
  computeShotlistDuration,
  createShotRow,
  DEFAULT_SHOT_DURATION,
  isShotRowBlank,
  isShotRowTextOnly,
  readShotFrameSource,
  resolveShotDuration,
  resolveShotlistColumns,
  resolveShotTransitionKind,
  SHOT_CAMERA_OPTIONS,
  SHOT_SIZE_OPTIONS,
  SHOT_TRANSITION_OPTIONS,
  SHOTLIST_COLUMN_LABELS,
  SHOTLIST_COLUMN_ORDER,
  SHOTLIST_DEFAULT_COLUMNS,
  SHOTLIST_FRAME_SOURCE_TYPES,
  SHOTLIST_OPTIONAL_COLUMNS,
  SHOTLIST_PINNED_COLUMNS,
  SHOTLIST_TRANSITION_DURATION,
} from './shotlist';

export type {
  AnnotationPoint,
  ArrowImageAnnotation,
  BaseImageAnnotation,
  BrushImageAnnotation,
  ImageAnnotation,
  ImageAnnotationLayer,
  ImageAnnotationTool,
  ImageAnnotationType,
  MarkerImageAnnotation,
  RectangleImageAnnotation,
  TextImageAnnotation,
} from '@tenney95/xiaoluo-image-editor';

// 节点类型定义
export type NodeType =
  | 'ai-text'
  | 'ai-image'
  | 'ai-video'
  | 'ai-audio'
  | 'ai-animation'
  | 'ai-panorama'
  | 'ai-markdown'
  | 'ai-storyboard'
  | 'ai-shotlist'
  | 'ai-director'
  | 'ai-3d'
  | 'web-preview'
  | 'ai-app'
  | 'ai-agent'
  | 'source-image'
  | 'source-video'
  | 'source-audio'
  | 'source-text'
  | 'plugin-node'
  | 'canvas-note'
  | 'comment';

// 内置图像预设可请求的生成后处理流程
export type ImagePostProcess = 'character-8-direction-grid';

export type AnimationAction = 'idle' | 'walk' | 'run' | 'jump' | 'attack' | 'hit' | 'custom';
export type AnimationPreviewMode = 'playing' | 'sheet';
export type CameraLens = '15mm' | '24mm' | '35mm' | '50mm' | '85mm' | '200mm' | 'macro' | 'fisheye';
export type CameraShutterEffect = 'freeze' | 'natural' | 'motion' | 'light-trails';
export type CameraAperture = 'f/1.4' | 'f/2' | 'f/2.8' | 'f/4' | 'f/5.6' | 'f/8' | 'f/11' | 'f/16';
export type CameraExposureTime = '1/2000s' | '1/1000s' | '1/500s' | '1/250s' | '1/125s' | '1/60s' | '1/30s' | '1/8s' | '1/2s' | '1s' | '5s';

export interface CameraGenerationSettings {
  cinematography?: CinematographySettings; // 视频摄影设定；缺省跟随引用镜头，null 明确自动
  lens?: CameraLens;
  shutterEffect?: CameraShutterEffect;
  aperture?: CameraAperture;
  exposureTime?: CameraExposureTime;
}

export const ANIMATION_ACTION_LABELS: Record<AnimationAction, string> = {
  idle: '待机',
  walk: '行走',
  run: '奔跑',
  jump: '跳跃',
  attack: '攻击',
  hit: '受击',
  custom: '自定义',
};

export const ANIMATION_FRAME_GRIDS: Record<6 | 8 | 10 | 12 | 16 | 20, { cols: number; rows: number }> = {
  6: { cols: 3, rows: 2 },
  8: { cols: 4, rows: 2 },
  10: { cols: 5, rows: 2 },
  12: { cols: 4, rows: 3 },
  16: { cols: 4, rows: 4 },
  20: { cols: 5, rows: 4 },
};

/** 可以拖进宫格空格的节点类型（角色库参考图落在画布上是 source-image） */
export const STORYBOARD_CELL_SOURCE_TYPES = ['ai-image', 'source-image'];

// 宫格分镜：被拖入某格的图片覆盖
export interface StoryboardCellOverride {
  url: string;         // 展示用 asset/data URL
  filePath?: string;   // 本地文件路径（复用被拖入节点的落盘文件）
  assetId?: string;    // 稳定资产身份，不随文件移动或重命名变化
  relativePath?: string; // 项目目录内的相对路径（持久化优先）
}

export type CharacterLibraryNodeLink = {
  scope: 'project' | 'global';
  characterId: string;
} & ({
  referenceImageId: string;
  actionId?: never;
  mediaId?: never;
} | {
  referenceImageId?: never;
  actionId: string;
  mediaId: string;
});

/** 视频拉片插件写入图片节点的结构化结果；不包含本地路径或调用级 resourceId。 */
export interface VideoFrameAnalysisData {
  sourceVideoNodeId: string;
  sourceVideoName?: string;
  shotId?: string;
  inPoint?: number;
  outPoint?: number;
  sampleRole?: 'start' | 'middle' | 'end' | 'custom';
  reviewStatus?: 'unreviewed' | 'reviewed' | 'edited';
  overrideFields?: string[];
  aiOriginal?: Record<string, string | number | null>;
  requestedTime: number;
  actualTime: number;
  frameDuration?: number;
  approximateFrame?: number;
  shotSize?: string;
  camera?: string;
  content?: string;
  dialogue?: string;
  audio?: string;
  transition?: string;
  duration?: number;
  note?: string;
  confidence?: number | null;
}

// 节点数据接口
export interface BaseNodeData {
  /** 节点上的取用选择只记录 WSAGENT 素材身份。 */
  wsagentMediaSelection?: WsagentProjectMediaSelections;
  label: string;
  type: NodeType;
  aiApp?: AiAppReference;
  displayId?: number;         // 节点展示编号（#10, #11, ...）
  role?: 'generator' | 'source'; // 节点角色：生成器（有AI对话框） vs 源节点（上传/粘贴内容）
  fileName?: string;           // 上传的文件名（源节点使用）
  prompt?: string;           // 提示词
  output?: string;            // 输出结果（文本/URL等）
  status?: 'idle' | 'loading' | 'success' | 'error';
  /** 本轮图片／视频生成开始时间；视频暂停和续查沿用，不逐秒写入，交付或明确结束时清理。 */
  generationStartedAt?: number;
  /** 已提交的视频任务暂停本地查询，仍可续查或提交新的生成。 */
  videoTaskState?: 'paused';
  /** 已提交的图片／音频／视频只续取原任务；无 ID 时不能承诺可查询。 */
  mediaTaskState?: 'paused' | 'submit_unknown' | 'delivery_pending';
  mediaTaskStage?: 'submitting' | 'querying' | 'saving';
  model?: string;             // 模型 ID；空字符串表示主动清除，不回填偏好或项目默认模型
  provider?: string;          // 选择的供应商 ID（如 apimart）
  workflowId?: string;        // 选择的工作流 ID
  workflowInputs?: Record<string, string>; // 本地 IO 或云工作流 nodeId/fieldName 赋值
  comfyRefmods?: ComfyRefmodSelection[]; // 本地 H3 参考包与已有加载槽位的绑定
  comfyH3MemoryPreset?: import('./comfyLaunch').ComfyH3MemoryOverride; // 本节点覆盖 H3 低显存预设；缺省跟随常用设置
  comfyH3MemoryApplied?: import('./comfyLaunch').ComfyH3MemoryApplication; // 上次真实提交的 H3 优化回执
  runninghubOutputs?: import('./runninghub').RunningHubOutput[];
  runninghubModelParameters?: Record<string, string>;
  runninghubStage?: string;
  workflowApiOutputs?: import('./workflowApi').CloudWorkflowOutput[];
  workflowApiStage?: string;
  imageUrl?: string;          // 生成的图片 URL（Tauri: asset://localhost/..., 浏览器: data:...）
  videoUrl?: string;          // 生成的视频 URL
  /** Successful video inputs digest for detecting results that need regeneration. */
  videoBatchFingerprint?: string;
  /** Canvas presentation title, independent of media archival filenames. */
  displayLabel?: string;
  audioUrl?: string;          // 生成的音频 URL
  sourceUrl?: string;         // 原始远程生成 URL（下载到本地前保留）
  filePath?: string;          // 本地文件路径（项目 data 目录下，重建 asset URL 用）
  assetId?: string;           // 稳定资产身份；filePath 仅表示当前位置
  relativePath?: string;      // 项目目录内相对路径，保存时优先于绝对路径
  artifactId?: string;        // 对话媒体 Artifact ID（聊天与节点共享同一产物）
  nativeRootVideo?: { bytes: number; sha256: string }; // 与原生生成节点的根目录视频绑定
  nativeRootImage?: { bytes: number; sha256: string }; // 与原生生成节点的根目录图片绑定
  thumbnailUrl?: string;      // 缩略图（应与 imageUrl 同步；全屏/预览统一读 resolveNodeImageDisplaySrc）
  /** 每次生成成功写入的单调版本号，用于绕过 WebView 图片缓存 */
  mediaVersion?: number;
  /** 由短剧资产一键创建的图像节点：反查绑定 */
  dramaAssetId?: string;
  dramaAssetKind?: import('./dramaAssets').DramaAssetKind;
  /** 角色参考图与当前项目节点的反向关联；全局角色本身不保存项目节点 ID。 */
  characterLibraryLinks?: CharacterLibraryNodeLink[];
  /** 仅表示该节点当前由角色库收纳隐藏，节点与连线仍保留在项目数据中。 */
  hiddenByCharacterLibrary?: boolean;
  /** 分组节点：折叠为文件夹卡片，组内节点与其连线暂不渲染 */
  groupCollapsed?: boolean;
  /** 分组节点：折叠前的尺寸，展开时还原 */
  groupExpandedSize?: { width: number; height: number };
  /** 开合分组造成的水平展示偏移；历史位置比较时扣除，不是用户拖动。 */
  groupLayoutOffsetX?: number;
  /** 开合分组造成的垂直展示偏移，与水平偏移共用历史及持久化语义。 */
  groupLayoutOffsetY?: number;
  /** 开合的可逆让位；横向保持旧记录兼容，纵向按高度差分相应用。 */
  groupCollapseLayout?: {
    deltaX: number; nodeIds: string[]; parentId?: string; expandedNodeIds?: string[];
    vertical?: { deltaY: number; nodeIds: string[]; expandedNodeIds?: string[] };
  };
  mattingMask?: string;       // 遮罩编辑器蒙版数据（data URL，独立于图片存储）
  mattingMaskRelativePath?: string; // 遮罩文件在项目素材根内的相对路径
  mattingMaskStorageRootRef?: string; // 遮罩文件所属素材根（缺省跟随节点/画布根）
  outpaintInput?: import('./media').OutpaintInput; // 扩图垫图独立于结果图片保存，重试仍使用原输入
  annotation?: string;        // 旧版标注数据（data URL，透明 PNG；仅用于兼容读取）
  annotationRelativePath?: string; // 旧版位图标注在项目素材根内的相对路径
  annotationStorageRootRef?: string; // 旧版位图标注所属素材根（缺省跟随节点/画布根）
  annotationLayer?: ImageAnnotationLayer; // 可编辑矢量标注层，独立于原图存储
  imageWidth?: number;        // 生成图片实际宽度
  imageHeight?: number;       // 生成图片实际高度
  videoWidth?: number;        // 视频原始宽度（用于节点等比布局）
  videoHeight?: number;       // 视频原始高度（用于节点等比布局）
  videoDuration?: number;     // 视频时长（秒）
  nodeWidth?: number;         // 画布节点当前宽度
  nodeHeight?: number;        // 画布节点当前高度
  imageSize?: string;         // 分辨率选择：'1K' | '2K' | '4K'
  imageQuality?: string;      // 厂商声明的生成质量，与分辨率独立
  imageBackground?: string;   // 厂商声明的图片背景；空字符串显式使用接口默认
  imageOutputFormat?: import('./aiTypes').ImageOutputFormat;
  imageFrameCount?: number;
  imageFrameDurationMs?: number;
  imageTransparent?: boolean;
  aspectRatio?: string;       // 图片比例：'1:1' | '16:9' | ...
  batchCount?: number;        // 单次批量生成图片数量，默认 1
  batchGroupId?: string;      // 同一次批量生成的结果分组 ID
  sequentialImageBatchId?: string; // 外层逐张作业分组，交付单次作业的候选时保留
  /** Back-to-front layer ordinal and total for an image decomposition batch. */
  imageLayer?: { index: number; count: number };
  cameraSettings?: CameraGenerationSettings; // 生图/生视频摄影参数；字段缺省时由模型自动决定
  videoResolution?: number;   // 视频分辨率：832 | 1024 | 1280 | 1440
  videoFps?: number;          // 视频帧率：16 | 24 | 30
  videoFrames?: number;       // 视频生成帧数（时长）
  animationAction?: AnimationAction; // 角色逐帧动画动作
  animationFrames?: 6 | 8 | 10 | 12 | 16 | 20; // Sprite Sheet 总帧数
  animationPreviewMode?: AnimationPreviewMode; // 动图预览 / 静态排布
  animationFps?: number;      // 预览播放帧率（1-24），默认 8
  animationLoop?: boolean;    // 预览循环播放，false 时播到末帧停住，默认 true
  animationSheet?: AnimationSheet; // 当前原图的格数快照，独立于下次生成的帧数
  animationProcessing?: AnimationProcessing;
  animationEdits?: AnimationFrameEdit[]; // 按播放顺序排列，保留禁用项以便恢复
  seedanceResolution?: string;// Seedance 分辨率：'480p' | '720p' | '1080p' | '4k'
  seedanceRatio?: string;     // Seedance 宽高比：'16:9' | '4:3' | '1:1' | '3:4' | '9:16' | '21:9' | 'adaptive'
  seedanceDuration?: number;  // Seedance 时长（整数秒）：2-15
  generateAudio?: boolean;    // 生成有声视频（Seedance 2.0 / 1.5 pro）
  videoReferences?: VideoReferenceItem[]; // 手动挑选的参考帧 / 参考角色；不选则沿用连线顺序
  audioVoice?: AudioTtsVoice; // TTS 音色
  audioSpeechSettings?: AudioSpeechSettings;
  audioFormat?: AudioOutputFormat; // TTS 输出格式
  audioSpeed?: number;        // TTS 播放速度：0.25-4
  audioPurpose?: AudioGenerationPurpose; // 当前音频模型用途
  musicTitle?: string;        // Flow Music 标题
  musicLyrics?: string;       // Flow Music 歌词
  musicClipId?: string;       // Flow Music 产物标识
  musicBpm?: number;          // Flow Music BPM
  musicDuration?: number;     // Flow Music 时长：1-240 秒
  autoGenerateLyrics?: boolean; // 是否先调用歌词生成接口
  style?: string;               // 画风 ID（如 'realistic'、'anime'）
  error?: string;             // 错误信息
  // ── 宫格分镜（ai-storyboard）──
  storyboardCols?: number;              // 列数
  storyboardRows?: number;              // 行数
  storyboardRowPositions?: number[];    // 自定义横线位置百分比（有序，不含 0/100），非均匀裁切时使用
  storyboardColPositions?: number[];    // 自定义竖线位置百分比（有序，不含 0/100），非均匀裁切时使用
  storyboardExtracted?: boolean[];      // 各格是否已被拖出提取（行优先），已提取的格显示空占位
  storyboardOverrides?: (StoryboardCellOverride | null)[]; // 各格被拖入的图片（覆盖源图裁片显示）
  // ── 分镜表（ai-shotlist）──
  /** 未完成的补图绑定。镜头回填成功即移除，旧项目仍可按原连线查找待续任务。 */
  shotlistFrameTarget?: { sheetId: string; rowId: string };
  shotlistRows?: ShotRow[];                 // 逐行镜头
  shotlistCinematography?: CinematographySettings; // 整表摄影默认；镜头逐项覆盖
  shotlistColumns?: ShotlistColumnKey[];    // 当前显示的列（常驻列恒在其中）
  shotlistColumnWidths?: Partial<Record<ShotlistColumnKey, number>>; // 自定义列宽（px），普通与全屏共用
  shotlistColumnRatios?: Partial<Record<ShotlistColumnKey, number>>; // 弹性列的相对权重；兼容旧像素列宽，镜号 48px、时长 84px 固定
  shotlistScriptSource?: ShotlistScriptSource;
  shotlistProductionSource?: ShotlistProductionSource;
  frameAnalysis?: VideoFrameAnalysisData;   // 视频拉片抽帧及画面分析结果
  // ── 3D 导演台（ai-director）──
  directorRuntimeKind?: DirectorRuntimeKind; // 缺失=lightweight-web；未知运行时必须失败关闭
  directorInstanceId?: string;           // 导演台 localStorage 隔离实例 ID
  directorStatus?: 'idle' | 'open' | 'ready';
  directorCaptureUrls?: string[];        // 从导演台同步的截图 URL 列表
  directorCaptureFilePaths?: string[];   // 对应本地路径
  directorCaptureRelativePaths?: string[]; // 可迁移的项目内截图身份；加载时投影本机路径和 URL
  directorScene?: DirectorSceneReference; // 结构化 Director Scene 的不可变项目文件引用
  directorCinemaScene?: CinemaReference; // 独立电影工程，保存相机、运动轨迹与可编辑造型
  model3dInstanceId?: string;
  model3d?: Model3DState;
  model3dSnapshot?: ModelSnapshot;
  webPreview?: WebPreview;
  directorCinemaPrompt?: string;
  directorCinemaModel?: string;
  directorCinemaProvider?: string;
  directorPrevisScene?: DirectorPrevisReference; // AI 镜头预演；独立合同，不覆盖 Blender Scene
  directorPrevisPrompt?: string;
  directorPrevisModel?: string;
  directorPrevisProvider?: string;
  directorResultManifest?: DirectorResultManifestReference; // 当前结果清单的不可变项目文件引用
  /** 轻量笔记/绘图元素。与 AI 生成节点数据语义隔离。 */
  note?: CanvasNoteData;
  /** 画布多智能体协作节点数据（不包含凭据、本机绝对路径或运行时控制器）。 */
  canvasAgent?: CanvasAgentData;
  /** GroupNode 可选「Agent 协作组」编排配置（缺失时保持普通分组表现）。 */
  agentGroup?: CanvasAgentGroupConfig;
  [key: string]: unknown;
}

// ── AI 输出历史记录 ──
/** 输出历史的共享筛选条件；空值表示不限。 */
export interface HistoryQuery {
  nodeType?: string;
  search?: string;
}

export interface OutputHistoryEntry {
  id: string;                    // 唯一 ID
  projectId: string;             // 所属项目 ID
  nodeId: string;                // 来源节点 ID
  nodeLabel: string;             // 来源节点名称
  timestamp: number;             // 生成时间戳
  prompt: string;                // 原始提示词
  output: string;                // 输出内容（文本 or URL）
  nodeType: NodeType;            // 节点类型
  model: string;                 // 模型 ID
  provider: string;              // 供应商 ID
  status: 'success' | 'error' | 'download_pending' | 'abandoned'; // 生成与交付结果
  /** 只关联原任务，不在历史中复制下载地址、查询协议或凭据。 */
  recoveryTask?: import('./aiTypes').MediaTaskReceipt;
  error?: string;                // 错误信息
  mediaUrl?: string;             // 媒体资源 URL（imageUrl/videoUrl/audioUrl）
  filePath?: string;             // 本地文件路径
  /** 新项目历史的可移植媒体身份；展示路径由本机项目绑定解析。 */
  relativePath?: string;
  storageRootRef?: string;
  params?: Record<string, unknown>; // 生成参数快照
}

/** 单集创作要点；只描述写作结构。 */
export interface EpisodeCreativeInfo {
  /** 本集要完成的叙事任务。 */
  task?: string;
  /** 对立双方、争夺目标与失败代价。 */
  coreConflict?: string;
  /** 开场几秒内建立的冲突或悬念。 */
  openingHook?: string;
  /** 本集的关键反转或情绪爆点。 */
  reversal?: string;
  /** 结尾未完成动作、揭露或关系反转。 */
  endingHook?: string;
  /** 按发生顺序排列的主要情节点。 */
  beats?: string[];
  /** 目标时长（秒），仅用于创作统计提示。 */
  targetDurationSec?: number;
  /** 原著章节、页码或段落范围。 */
  sourceRange?: string;
}

/** 项目数据目录内的可移植 TXT 文件引用；不保存本机绝对路径。 */
export interface ProjectTextFileReference {
  fileName: string;
  relativePath: string;
  digest?: string;
  /** 生成此稿件时按分集名称清洗后的目标文件名；与唯一后缀无关。 */
  sourceName?: string;
}

export interface CanvasProject {
  /** 归档更新后提升；旧窗口/旧保存快照不能跨此代际写回。 */
  exchangeEpoch?: number;
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  /** 最近一次离开/切换时捕获的画布 WebP 快照（Data URL）。 */
  snapshot?: string;
  /** 本地媒体文件夹名（形如「项目名-短ID」）。创建时确定后保持稳定，旧项目可能缺失（回退到 id）。 */
  dataFolder?: string;
  /** Store revision 计数模式：project=项目独立计数（默认），global=全局计数 */
  revisionScope?: 'project' | 'global';
  /** 项目级创作基线；旧项目缺失时沿用应用与节点默认值。 */
  settings?: ProjectSettings;
  /**
   * 分集项目所属的剧集项目 id。有值 = 这是一集，画布独立、角色库与素材目录跟随父项目；
   * 无值 = 普通单画布项目，或已拥有分集的剧集项目本身。
   */
  parentId?: string;
  /** 分集序号，从 1 开始；仅分集项目有。 */
  episodeNo?: number;
  /** 本集大纲；仅分集项目有。旧项目继续兼容此字段。 */
  episodeOutline?: string;
  /** 本集完整剧本正文；与大纲分开保存。 */
  episodeScript?: string;
  /** 与本集剧本正文一起保存的 TXT 稿件引用。 */
  episodeScriptFile?: ProjectTextFileReference;
  /** 本集结构化创作要点。 */
  episodeCreative?: EpisodeCreativeInfo;
  /** 本集人物/道具提取清单；与整部剧共享的正式创作资产库分开保存。 */
  episodeAssetRoster?: EpisodeAssetRoster;
  creationProfile?: CreationProfileSelection;
  /** 当前分集对组合包团队默认值的显式覆盖。 */
  teamProfileOverride?: AgentTeamProfile;
  /** 剧集级原著与剧本；仅剧集项目有。 */
  series?: ProjectSeriesInfo;
}

/** 原著文件引用：正文存在项目数据目录里，记录只留定位信息。 */
export interface ProjectOriginalWork {
  fileName: string;
  /** 相对项目数据目录的路径 */
  relativePath: string;
  addedAt: number;
}

/** 剧集项目的原著与剧本，全部分集共享。 */
export interface ProjectSeriesInfo {
  originalWork?: ProjectOriginalWork;
  /** 全剧剧本正文 */
  script?: string;
  /** 整部剧共享的故事资料图；与主画布节点及撤销历史分开。 */
  storyGraph?: import('./storyGraph').StoryGraph;
}

export type ProjectModelKind = 'text' | 'image' | 'video' | 'audio';

/** 项目级风格母图：生图时自动作为风格参考注入，无需每次 @ */
export interface ProjectStyleReference {
  /** 项目 data 目录下的本地路径 */
  filePath?: string;
  /** 展示/生成用 URL（asset:// 或 data:） */
  imageUrl?: string;
  /** 文件名（展示用） */
  fileName?: string;
  /**
   * 是否启用自动注入。
   * 有 imageUrl 时默认 true；关闭后仅保留母图文件，不参与生成。
   */
  enabled?: boolean;
}

export interface ProjectVisualStyleSettings {
  styleId?: string;
  styleName?: string;
  /** 保存选择时的提示词快照，避免自定义画风被删除后项目失去基线。 */
  prompt?: string;
  locked?: boolean;
  /** 上传的风格母图（卡通/电影截图等），整项目图像生成自动跟随 */
  styleReference?: ProjectStyleReference;
}

export interface ProjectGenerationDefaults {
  imageAspectRatio?: string;
  imageSize?: string;
  /** 视频画面比例：'16:9' 横屏、'9:16' 竖屏等；应用到节点的 seedanceRatio。 */
  videoAspectRatio?: string;
  videoResolution?: '480p' | '720p' | '1080p' | '4k';
  videoDuration?: number;
}

export interface ProjectSettings {
  visualStyle?: ProjectVisualStyleSettings;
  /** @deprecated 旧项目的全类型提示词后缀；编辑保存后迁移到 promptSuffixes。 */
  promptSuffix?: string;
  promptSuffixes?: Partial<Record<ProjectModelKind, string>>;
  defaultModels?: Partial<Record<ProjectModelKind, string>>;
  /** 专门用于图片理解/描述的文本模型；必须声明 image 输入能力。 */
  visionModelId?: string;
  /** 允许 Agent 在未显式 @model 时依据能力和用户描述选择媒体模型。 */
  modelAutoRouting?: boolean;
  generation?: ProjectGenerationDefaults;
}

// API 配置
export type GeneralModelCategory = 'text' | 'image' | 'audio' | 'video';

/** 连接级文本/对话 API 协议；缺省保持 OpenAI Chat Completions 兼容。 */
export type ChatApiProtocol =
  | 'openai-compatible'
  | 'openai-responses'
  | 'anthropic-compatible'
  | 'gemini-native';

export type ImageReferenceRequestMode =
  | 'generation-json-image-urls'
  | 'generation-json-image-data-urls'
  | 'edits-multipart';

export type ProviderCatalogAdapter = 'openai-compatible' | 'local-manifest';

export type WebSearchProviderId = 'tavily' | 'bocha' | 'zhipu-search' | 'exa';

/** 用户在厂商目录中明确启用的模型，不包含凭据。 */
export interface ProviderModelSelection {
  id: string;
  name: string;
  category: GeneralModelCategory;
  provider: string;
  description?: string;
  /** 用户已手动编辑用途说明，刷新厂商目录时不覆盖。 */
  descriptionManual?: boolean;
  /** 可验证的输入模态；自然语言描述不能替代该能力声明。 */
  inputModalities?: Array<'text' | 'image'>;
  /** 用户已手动确认输入模态，刷新厂商目录时不覆盖。 */
  inputModalitiesManual?: boolean;
  /** 分类是否由用户手动指定；为 true 时重新拉取目录或合并模型不再覆盖该分类。 */
  categoryManual?: boolean;
  /**
   * 文本模型的上下文窗口（token）。缺省时按模型 ID 猜目录，猜不中退回保守默认值，
   * 中转站的自定义命名基本都猜不中，声明出来助手才不会过早压缩上下文。
   */
  contextWindow?: number;
  /** 当前连接目录声明的文本预算，与手动 contextWindow 分开保存。 */
  catalogTextLimits?: {
    source: 'magpie';
    contextWindow?: number;
    maxOutputTokens?: number;
  };
  /** 自定义媒体模型的提交、轮询与结果解析规则。 */
  executionProfile?: ModelExecutionProfile;
  /** 图片模型存在参考图时使用的请求协议；缺省保持 generations JSON 兼容方式。 */
  imageReferenceRequestMode?: ImageReferenceRequestMode;
  /** 视频模型的参数能力声明（时长/分辨率/比例/参考素材等），缺省走通用兜底。 */
  videoCapability?: VideoModelCapability;
  /** 图片模型的参数能力；未声明字段不代表已确认支持。 */
  imageCapability?: ImageModelCapability;
}

export interface ApiProviderConfig {
  name: string;
  /**
   * 运行期明文凭据，只存在于内存。持久化时由 providerSecretService 摘进 Rust 侧的
   * 凭据存储（Renderer 不可直读），数据库里只留 apiKeyRef，不再写入明文。
   */
  apiKey: string;
  /** 凭据在凭据存储中的条目名；由持久化层维护，业务代码不要直接读写。 */
  apiKeyRef?: string;
  /** RunningHub 当前入口使用独立站点凭据记录；此入口的 apiKey 仅为内存派生值。 */
  runninghubSiteCredentials?: boolean;
  baseUrl?: string;
  /** 文本/对话请求协议；旧配置缺失时按 openai-compatible 处理。 */
  chatApiProtocol?: ChatApiProtocol;
  /** 兼容只接受首条 system 的文本模型，缺省关闭，仅在组装请求时合并。 */
  mergeSystemMessages?: boolean;
  /** 需要公网图片链接时，使用此连接自己的图床。 */
  imageHosting?: import('./imageHosting').ImageHostingConfig;
  /** 火山官方连接的私有北京 TOS 参考素材上传，仅保存 AK/SK bundle 引用。 */
  tosUpload?: import('./volcengineTos').VolcengineTosConfig;
  /** @deprecated 仅用于读取此前连接级图片协议；编辑连接时复制到已选模型。 */
  imageProtocolDefault?: ModelExecutionProfile;
  /** @deprecated 仅用于读取此前连接级参考图模式。 */
  imageReferenceRequestModeDefault?: ImageReferenceRequestMode;
  /** 内置目录定义 ID；自定义连接的配置 key 与目录定义 ID 不同。 */
  catalogId?: string;
  /** CCC 控制台中该 Key 对应的分组名称；仅作连接标识，不随请求发送。 */
  cccGroup?: string;
  /** 万象控制台中该 Key 对应的分组名称；仅作连接标识，不随请求发送。 */
  relayonGroup?: string;
  /** undefined 表示旧配置尚未选择；空数组表示用户明确未启用任何模型。 */
  selectedModels?: ProviderModelSelection[];
  /** 最近一次拉取并保存在本地的完整模型目录，不包含凭据。 */
  catalogModels?: ProviderModelSelection[];
  /** undefined 表示旧配置全部可见；空数组表示从所有节点模型列表隐藏该厂商。 */
  visibleModelCategories?: GeneralModelCategory[];
  catalogUpdatedAt?: number;
  assetLibrary?: import('./volcengineAssetLibrary').VolcengineAssetLibraryConfig;
}

// 即梦/Dreamina OAuth 登录态（登录态由官方 dreamina_cli 持久化，此处仅镜像用于 UI）
export interface DreaminaAuthData {
  loggedIn: boolean;
  username?: string;          // 账户昵称
  credit?: string;            // 额度余额文本
  loginTs?: number;           // 登录时间戳
  cookie?: string;            // 遗留字段（旧 cookie 方案），已弃用且不再持久化（属凭据）
}

// 即梦 OAuth 登录运行态（对应 Rust LoginRuntime 快照）
export interface DreaminaRuntime {
  active: boolean;
  phase: string;              // idle/preparing/starting/oauth_ready/polling/success/failed
  message: string;
  error: string;
  verificationUrl: string;    // 授权链接
  userCode: string;           // 验证码
  loggedIn: boolean;
  username: string;
  credit: string;
  downloadedBytes?: number;
  downloadTotalBytes?: number;
}

/** 画布背景主题 */
export type CanvasBackground =
  | 'default'
  | 'solar-system'
  | 'minimal'
  | 'nebula'
  | 'off-white'
  | 'frosted-glass'
  | 'custom';

/** 外观模式；system 根据操作系统深浅色偏好解析为 dark 或 light。 */
export type AppearanceMode = 'dark' | 'light' | 'system';

export type AppearanceCanvasKind = CanvasBackground | 'color' | 'image';

/** 底色保留为颜色令牌，图片独立叠加，切回纯色时恢复原配色。 */
export interface AppearanceBackgroundImage {
  kind: 'color' | 'image';
  /** 桌面端为 theme-asset:摘要.扩展名；兼容旧版内嵌 Data URL，字段名保留以兼容旧预设。 */
  imageDataUrl?: string;
  imageFit: 'cover' | 'contain' | 'fill';
}

/** auto 表示跟随当前主题，其他值为用户自定义颜色。 */
export interface AppearanceButtonColors {
  background: string;
  hoverBackground: string;
  backgroundImage?: AppearanceBackgroundImage;
  /** 未单独配置时沿用普通状态的背景图片。 */
  hoverBackgroundImage?: AppearanceBackgroundImage;
  text: string;
  border: string;
}

export interface AppearanceButtonTokens {
  radius: number;
  borderWidth: number;
  normal: AppearanceButtonColors;
  primary: AppearanceButtonColors;
}

export type AppearanceCanvasPanelId = 'projectBar' | 'sidebar' | 'drawingToolbar' | 'viewportToolbar';

export interface AppearancePanelBackground {
  background: string;
  backgroundImage?: AppearanceBackgroundImage;
  /** 背景层不透明度（0–1），不影响文字与控件；缺省沿用明暗主题厚度。 */
  opacity?: number;
  /** 背后画布的模糊半径（px），0 为关闭；缺省沿用主题玻璃参数。 */
  blur?: number;
}

/** 未配置 shared 时继承窗口背景；没有独立覆盖的区域保持关联。 */
export interface AppearanceCanvasPanels {
  shared?: AppearancePanelBackground;
  overrides: Partial<Record<AppearanceCanvasPanelId, AppearancePanelBackground>>;
}

/** 主窗口玻璃外框。opacity 为 0–1 的不透明度，模糊、宽度与圆角以 px 为单位。 */
export interface AppearanceWindowFrame {
  /** 未指定时跟随界面的液体玻璃开关。 */
  material?: 'frosted' | 'liquid';
  color: string;
  opacity: number;
  blur: number;
  width: number;
  radius: number;
  /** 自绘预览与 Windows 主窗共用折射模式，桌面实时采样开关独立于预设。 */
  refractionMode?: 'direct' | 'refract';
  /** 百分比。直透时保留上次的强度。 */
  refractionStrength?: number;
}

export interface AppearanceUiTokens {
  background: string;
  surface: string;
  surfaceImage?: AppearanceBackgroundImage;
  canvasPanels: AppearanceCanvasPanels;
  card: string;
  hover: string;
  border: string;
  /** auto 沿用明暗主题的默认输入底色。 */
  inputBackground: string;
  text: string;
  textSecondary: string;
  textMuted: string;
  accent: string;
  accentStrong: string;
  accentSoft: string;
  focus: string;
  success: string;
  warning: string;
  danger: string;
  info: string;
  radius: number;
  shadowOpacity: number;
  /** 控制界面组件，并作为外框未单独设置材质时的默认值。 */
  liquidGlassEnabled: boolean;
  glassOpacity: number;
  glassBlur: number;
  /** 只存手动设置的字段，其余沿用当前明暗模式的外框默认值。 */
  windowFrame?: Partial<AppearanceWindowFrame>;
  scrollbar: string;
  scrollbarHover: string;
  button: AppearanceButtonTokens;
}

export interface AppearanceCanvasConfig {
  kind: AppearanceCanvasKind;
  color: string;
  /** 固定 theme 目录相对引用；旧版 Data URL 在桌面端加载时迁移。 */
  imageDataUrl?: string;
  imageFit: 'cover' | 'contain' | 'fill';
  imagePosition: string;
  imageOpacity: number;
  /** 只作用于画布背景图片，不影响网格、节点或面板。 */
  imageBlur: number;
  imageBrightness: number;
  imageContrast: number;
  imageSaturation: number;
  imageOverlayColor: string;
  imageOverlayOpacity: number;
  gridVisible: boolean;
  gridColor: string;
  gridSize: number;
}

export interface AppearanceNodeConfig {
  background: string;
  backgroundImage?: AppearanceBackgroundImage;
  backgroundOpacity: number;
  border: string;
  borderWidth: number;
  radius: number;
  shadow: string;
  headerBackground: string;
  selectedBorder: string;
  selectedGlow: string;
  text: string;
  handleColor: string;
}

export interface AppearanceEdgeConfig {
  color: string;
  width: number;
  selectedColor: string;
  selectedWidth: number;
  flowColor: string;
  previewColor: string;
  animationEnabled: boolean;
}

export interface AppearanceHandleConfig {
  /** 手柄视觉来源：纯色或上传图片。 */
  kind: 'color' | 'image';
  color: string;
  hoverColor: string;
  size: number;
  /** 固定 theme 目录相对引用；旧版 Data URL 在桌面端加载时迁移。 */
  imageDataUrl?: string;
  imageFit: 'contain' | 'cover' | 'fill';
  opacity: number;
}

export interface AppearanceMotionConfig {
  enabled: boolean;
  scale: number;
}

/** 可导入、可导出的完整外观快照。内置预设只读，编辑后生成自定义副本。 */
export interface AppearanceTheme {
  schemaVersion: 1;
  id: string;
  name: string;
  builtin: boolean;
  mode: AppearanceMode;
  ui: AppearanceUiTokens;
  canvas: AppearanceCanvasConfig;
  node: AppearanceNodeConfig;
  edge: AppearanceEdgeConfig;
  handle: AppearanceHandleConfig;
  motion: AppearanceMotionConfig;
  createdAt: number;
  updatedAt: number;
}

/** 独立 UI Kit 窗口的 UI 令牌及主题图片相对引用，不携带画布图片、绝对路径或应用配置。 */
export type AppearanceUiSnapshot = Pick<AppearanceTheme, 'id' | 'name' | 'mode' | 'ui'>;

/** 画布交互模式：default = Figma 风格（左键框选 / 右键·中键平移 / 滚轮缩放）；classic = 传统（左键平移 / Shift+拖动框选 / 滚轮纵横平移 / Ctrl+滚轮缩放） */
export type InteractionMode = 'default' | 'classic';

/** 节点顶部工具栏显示方式 */
export type NodeToolbarMode = 'icons' | 'icons-and-text';

/** 软件启动后优先展示的视图。 */
export type StartupView = 'last-project' | 'project-library';

/** 主窗口可固定的宽高比 */
export type WindowAspectRatio = '16:9' | '16:10' | '4:3';

/** 吉祥物在可拖动视口中的相对位置，x/y 均为 0-1。 */
export interface MascotPosition {
  x: number;
  y: number;
}

/** 画布空白处长按圆环可触发的快捷动作。 */
export type CanvasQuickActionKind =
  | 'comfyui'
  | 'workflows'
  | 'assets'
  | 'settings'
  | 'projects'
  | 'video-editor'
  | 'action-library'
  | 'fit-view'
  | 'custom-url'
  | 'disabled';

export interface CanvasQuickAction {
  id: string;
  kind: CanvasQuickActionKind;
  /** 自定义网页或需要覆盖默认文案时使用。 */
  label?: string;
  /** 仅 custom-url 动作使用，执行前仍会校验 http/https 协议。 */
  url?: string;
}

export type PromptSubmitShortcut = 'enter' | 'shift-enter' | 'ctrl-enter' | 'alt-enter';
export type CanvasViewportMode = 'auto' | 'manual' | 'locked';

export type AssetSortBy = 'name' | 'createdAt' | 'modifiedAt' | 'size' | 'usedAt';
export type AssetSortOrder = 'asc' | 'desc';

export interface AppConfig {
  providers: Record<string, ApiProviderConfig>;
  /** 无连接专用上传接口时可使用用户已配置的公共图床。仅保存凭据引用。 */
  imageHosting?: import('./imageHosting').GlobalImageHostingConfig;
  /** 当前用于 Agent 联网搜索的厂商；旧配置未设置时优先沿用 Tavily。 */
  webSearchProviderId?: WebSearchProviderId;
  theme: AppearanceMode;
  /** 当前完整外观快照；旧版本仅有 theme/canvasBackground 时由迁移层补齐。 */
  appearance?: AppearanceTheme;
  language?: Locale; // 界面语言，未设置时跟随系统
  canvasBackground?: CanvasBackground; // 画布背景主题
  defaultDarkBackgroundShade?: number; // 默认暗色背景灰度，0-58；未设置时为 20
  offWhiteBackgroundColor?: string; // 米白浅色背景颜色；未设置时沿用原有 #F4F6FB
  interactionMode?: InteractionMode; // 画布交互模式，默认 'default'
  canvasViewportMode?: CanvasViewportMode; // 自动适配窗口 / 手动 / 锁定比例，默认 auto
  canvasViewportZoom?: number; // 手动或锁定模式的全局比例，受自定义范围约束
  canvasViewportMinZoom?: number; // 画布最小比例，默认 0.1；常规设置按百分比输入
  canvasViewportMaxZoom?: number; // 画布最大比例，默认 5；允许与最小比例相同
  nodeToolbarMode?: NodeToolbarMode; // 节点顶部工具栏显示方式，默认 'icons'
  nodeLabelVisible?: boolean; // 是否显示节点顶部标题标签，默认 true
  canvasNoteToolbarVisible?: boolean; // 是否显示画布笔记工具栏，默认 true
  autoMentionOnConnect?: boolean; // 连线后自动在生成节点提示词中 @ 上游素材，默认 true
  promptSubmitShortcut?: PromptSubmitShortcut; // 节点与助手输入框共用的发送快捷键，未设置时为 Shift+Enter
  canvasHistoryPinned?: boolean; // 操作记录浮层是否锁定常显（默认悬浮才显示）
  outputHistoryPinned?: boolean; // 输出历史面板是否固定常驻（固定后跳转节点不关闭面板）
  canvasQuickActions?: CanvasQuickAction[]; // 画布空白处长按圆环，最多 6 个槽位
  startupView?: StartupView; // 软件启动后打开上次画布或项目列表，默认 'project-library'
  windowAspectRatio?: WindowAspectRatio; // 窗口尺寸预设所用比例，默认 '16:9'
  windowAspectLocked?: boolean; // 拖拽缩放窗口时是否固定为上面的比例，默认 false
  windowSize?: { width: number; height: number }; // 上次退出时的窗口逻辑尺寸，启动时恢复
  uiScale?: number; // 应用界面缩放比例（0.8–1.5），默认 1（100%）
  customCursor?: boolean; // 是否启用内置鼠标指针样式，默认 true
  customBackgroundUrl?: string;  // 自定义背景图片 data URL
  customBackgroundIsDark?: boolean; // 自定义背景是否为深色（自动识别）
  customBackgroundOpacity?: number; // 自定义背景透明度 0-1，默认 0.3
  comfyUIUrl?: string;        // ComfyUI 默认服务地址（工作流没绑定服务端时用它）
  comfyServers?: ComfyServer[]; // 额外的 ComfyUI 服务端，供工作流按需绑定
  comfyRefmodAssets?: ComfyRefmodAsset[]; // 参考包目录元数据，不复制模型文件
  comfyUIPath?: string;       // ComfyUI 安装目录路径
  comfyMemoryPolicy?: ComfyMemoryPolicy; // 本地服务任务结束后的资源策略，默认保留智能缓存
  dreaminaAuth?: DreaminaAuthData; // 即梦登录态
  baseDataDir?: string;       // 用户自定义文件保存根目录，保存结构为 {baseDataDir}/{projectId}/**
  volcengineBillingPath?: string; // 火山方舟账本数据库所在目录；文件名固定为 volcengine-usage.sqlite
  generalModels?: GeneralModelConfig[]; // 用户自建通用模型
  sidebarFloating?: boolean;  // 侧边栏是否悬浮显示（半隐于窗口边缘），默认 false
  windowGlassFrame?: boolean; // 是否显示主窗口玻璃外框，默认 true
  performanceMode?: boolean; // 性能模式：关闭高开销视觉效果与装饰动画，默认 false
  /** @deprecated 仅用于读取早期图形兼容模式配置，加载后迁移到 performanceMode。 */
  graphicsCompatibilityMode?: boolean;
  titlebarFloating?: boolean; // 标题栏是否悬浮显示（macOS 红绿灯内移并带毛玻璃胶囊），默认 true
  mascotVisible?: boolean;   // 是否显示吉祥物，默认 false
  mascotPosition?: MascotPosition; // 吉祥物相对视口位置，未设置时使用右下角默认位置
  assetFolders?: string[];    // 资产管理中登记的外部本地文件夹路径（引用不拷贝）
  assetWaterfallColumns?: number; // 资产管理瀑布流列数，默认 3，范围 2-6
  assetSortBy?: AssetSortBy; // 资产文件排序字段，默认 name
  assetSortOrder?: AssetSortOrder; // 资产文件排序方向，默认 asc
  creativeAssetSortBy?: 'name' | 'createdAt' | 'updatedAt';
  creativeAssetSortOrder?: AssetSortOrder;
  photoshopPath?: string;    // Photoshop 安装路径，自动检测失败时手动配置
  jianyingPath?: string;     // 剪映专业版安装路径，自动检测失败时手动配置
  premierePath?: string;     // Adobe Premiere Pro 安装路径，自动检测失败时手动配置
  assistantModelId?: string;  // 助手模型 ID：generalModels 中的 text 模型 id
  /** 用户配置的团队角色模型引用；不含连接地址或凭据。 */
  agentTeamProfile?: AgentTeamProfile;
  creationProfiles?: CreationProfile[];
  assistantImageModelId?: string;  // 助手生图模型 ID：generalModels 中的 image 模型 id
  assistantVideoModelId?: string;  // 助手生视频模型 ID：generalModels 中的 video 模型 id
  cloudParseEnabled?: boolean; // 是否启用云端解析，默认 true；关闭后助手仅使用本地规则
  mcpAutoStart?: boolean;     // 启动软件时自动开启 MCP 本地控制会话，默认 false
  mcpClientConnections?: McpClientConnection[]; // 外部服务；无认证明文
  mcpPort?: number;           // MCP 固定端口，默认 27149；1024-65535 可自定义，0 为显式随机模式
  mcpTransport?: 'stdio' | 'streamable-http'; // 默认 stdio；HTTP 模式监听 0.0.0.0
  mcpToolExposure?: McpToolExposure; // 默认 compact；full 兼容客户端原生工具发现
}

// ── 通用模型配置 ──
export interface GeneralModelConfig {
  id: string;
  name: string;               // 名称
  modelId: string;            // 模型 ID
  category: GeneralModelCategory; // 模型种类
  contextWindow?: number;     // 文本模型上下文窗口（token）；未声明时按模型 ID 目录推断
  /** 配置连接的目录声明的输出上限；没有声明时由原协议决定默认输出。 */
  catalogMaxOutputTokens?: number;
  description?: string;       // 用户可编辑的模型用途说明，用于 Agent 路由参考
  inputModalities?: Array<'text' | 'image'>;
  /** 对应 config.providers 中的连接 ID，凭据和地址仅从该连接读取。 */
  providerConfigId: string;
  executionProfile?: ModelExecutionProfile;
  /** 图片模型存在参考图时使用的请求协议；缺省保持 generations JSON 兼容方式。 */
  imageReferenceRequestMode?: ImageReferenceRequestMode;
  /** 视频模型的参数能力声明（时长/分辨率/比例/参考素材等），缺省走通用兜底。 */
  videoCapability?: VideoModelCapability;
  /** 图片模型的参数能力；未声明字段不代表已确认支持。 */
  imageCapability?: ImageModelCapability;
}

export const GENERAL_MODEL_CATEGORY_LABELS: Record<GeneralModelCategory, string> = {
  text: '文本',
  image: '图片',
  audio: '音频',
  video: '视频',
};

/** GeneralModelCategory → 适用的节点类型映射 */
export const CATEGORY_TO_NODE_TYPES: Record<GeneralModelCategory, NodeType[]> = {
  text: ['ai-text'],
  image: ['ai-image', 'ai-animation'],
  video: ['ai-video'],
  audio: ['ai-audio'],
};

// 引用节点信息
export interface NodeReference {
  nodeId: string;
  nodeLabel: string;
  nodeType: NodeType;
  outputType: 'text' | 'image' | 'video' | 'audio';
}

// ============================================
// 模型/供应商定义 — 驱动节点底部模型选择器
// ============================================

export interface ModelOption {
  value: string;              // 模型唯一 ID
  provider: string;           // 归属供应商
  label: string;              // 展示名
  description?: string;       // 简介
  inputModalities?: Array<'text' | 'image'>; // 可验证的输入模态
  contextWindow?: number;     // 已选文本模型的上下文窗口，留空按模型 ID 推断
  assistantProtocolUnsupported?: true; // 仅用于助手目录，已选型号仍显示名称
  icon?: string;              // 图标路径或内置图标名
  iconType?: 'image' | 'badge';
  badgeText?: string;
  nodeTypes: NodeType[];      // 可用于哪些节点类型
  nbFamily?: string;          // RunningHub/GRSAI nanobanana 家族标识（可选）
  audioPurpose?: AudioGenerationPurpose; // 音频模型用途，避免音乐与语音混用
}

export interface ModelGroup {
  id: string;
  name: string;               // 供应商展示名
  description: string;
  icon?: string;
  iconType?: 'image' | 'badge';
  badgeText?: string;
  models: ModelOption[];
}

// ============================================
// 工作流定义 — ComfyUI workflow import
// ============================================

/** ComfyUI 任务结束后的资源策略；自动策略只对回环地址生效。 */
export type ComfyMemoryPolicy = 'smart' | 'unload-models' | 'free-memory';

/** 额外的 ComfyUI 服务端；图片 / 视频分开部署时，工作流各自绑定一台 */
export interface ComfyServer {
  id: string;
  name: string;
  url: string;
}

/** 工作流分类 — 对应各节点类型 */
export type WorkflowCategory = 'ai-text' | 'ai-image' | 'ai-video' | 'ai-audio';

/** 工作流中识别的输入/输出节点类型 */
export type WorkflowIONodeType = 'prompt' | 'image' | 'video' | 'audio';

/** 根据 ComfyUI 连线识别的提示词用途；缺省表示证据不足，不影响输入绑定。 */
export type WorkflowPromptRole = 'positive' | 'negative' | 'mixed';

/** 工作流中识别的输入/输出节点信息 */
export interface WorkflowIONode {
  nodeId: string;             // ComfyUI 节点 ID（如 "57:27"）
  title: string;              // 节点标题（来自 _meta.title 或 class_type）
  type: WorkflowIONodeType;   // 节点类型
}

/** 导入的 ComfyUI 工作流 */
export interface WorkflowDefinition {
  adapterType?: 'comfyui' | 'runninghub' | 'workflow-api';
  runninghub?: import('./runninghub').RunningHubWorkflowManifest;
  workflowApi?: import('./workflowApi').WorkflowApiManifest;
  id: string;
  name: string;               // 工作流名称
  category: WorkflowCategory; // 归属分类
  fileName: string;           // 原始文件名
  fileContent: string;        // JSON 字符串
  editableContent?: string;   // ComfyUI UI 工作流 JSON，用于保留节点布局后再次编辑
  ioNodes?: WorkflowIONode[]; // 识别出的输入/输出节点
  /** 各类型的默认 IO 节点（type → nodeId）；用户没 @ 该类型节点时，提示词框里的同类内容自动注入这里 */
  defaultNodes?: Partial<Record<WorkflowIONodeType, string>>;
  /** 绑定的 ComfyUI 服务端 id；为空或服务端已删除时回落到默认地址 */
  serverId?: string;
  createdAt: number;
  updatedAt?: number;
}

/** 按 NodeType 映射其所属工作流分类 */
export function getWorkflowCategory(nodeType: NodeType): WorkflowCategory | null {
  switch (nodeType) {
    case 'ai-text': return 'ai-text';
    case 'ai-image': return 'ai-image';
    case 'ai-video': return 'ai-video';
    case 'ai-audio': return 'ai-audio';
    default: return null;
  }
}

// ============================================
// 用户自定义预设 — 可编辑的提示词模板
// ============================================

export type PresetNodeType = 'ai-text' | 'ai-image' | 'ai-video' | 'ai-audio';

export const PRESET_NODE_TYPES: PresetNodeType[] = ['ai-text', 'ai-image', 'ai-video', 'ai-audio'];

export const PRESET_NODE_TYPE_LABELS: Record<PresetNodeType, string> = {
  'ai-text': '文本预设',
  'ai-image': '图像预设',
  'ai-video': '视频预设',
  'ai-audio': '音频预设',
};

// ============================================
// 节点类型统一视觉配置 — 图标、颜色、标签
// 所有组件引用此处，避免分散定义
// ============================================
export interface NodeTypeVisualConfig {
  icon: string;      // MDI 图标名（用于 @iconify/react <Icon>）
  color: string;     // Tailwind 文字颜色类，如 'text-indigo-400'
  bg: string;        // Tailwind 背景色类，如 'bg-indigo-500/15'
  label: string;     // 中文名称
}

export const NODE_TYPE_CONFIG: Record<string, NodeTypeVisualConfig> = {
  'ai-text':     { icon: 'mdi:text-box-outline',         color: 'text-indigo-400',  bg: 'bg-indigo-500/15',  label: '生成文本' },
  'ai-image':    { icon: 'mdi:image-outline',             color: 'text-green-400',   bg: 'bg-green-500/15',   label: '生成图像' },
  'ai-video':    { icon: 'mdi:video-outline',             color: 'text-blue-400',    bg: 'bg-blue-500/15',    label: '生成视频' },
  'ai-audio':    { icon: 'mdi:volume-high',               color: 'text-orange-400',  bg: 'bg-orange-500/15',  label: '生成音频' },
  'ai-animation': { icon: 'mdi:animation-play-outline',    color: 'text-fuchsia-400', bg: 'bg-fuchsia-500/15', label: '帧动画' },
  'ai-panorama': { icon: 'mdi:panorama',                  color: 'text-cyan-400',    bg: 'bg-cyan-500/15',    label: '生成360全景' },
  'ai-markdown': { icon: 'mdi:language-markdown-outline', color: 'text-purple-400',  bg: 'bg-purple-500/15',  label: 'Markdown' },
  'ai-storyboard': { icon: 'mdi:grid',                    color: 'text-pink-400',    bg: 'bg-pink-500/15',    label: '宫格分镜' },
  'ai-shotlist':   { icon: 'mdi:table-large',             color: 'text-amber-400',   bg: 'bg-amber-500/15',   label: '分镜表' },
  'ai-3d':         { icon: 'lucide:box',                  color: 'text-violet-400',  bg: 'bg-violet-500/15',  label: '3D 模型' },
  'web-preview':   { icon: 'mdi:web',                     color: 'text-sky-400',     bg: 'bg-sky-500/15',     label: '网页预览' },
  'ai-director':   { icon: 'mdi:video-3d',                color: 'text-violet-400',  bg: 'bg-violet-500/15',  label: '3D 导演台' },
  'ai-agent':      { icon: 'mdi:robot-outline',           color: 'text-indigo-400',  bg: 'bg-indigo-500/15',  label: '智能体' },
  'plugin-node':   { icon: 'mdi:puzzle-outline',          color: 'text-indigo-400',  bg: 'bg-indigo-500/15',  label: '插件节点' },
  'canvas-note':   { icon: 'mdi:draw',                    color: 'text-sky-400',     bg: 'bg-sky-500/15',     label: '画布笔记' },
};

/** 获取节点类型视觉配置，未匹配时返回灰色兜底 */
export function getNodeTypeConfig(kind: string): NodeTypeVisualConfig {
  return NODE_TYPE_CONFIG[kind] ?? { icon: 'mdi:help-circle-outline', color: 'text-gray-400', bg: 'bg-gray-500/15', label: kind };
}

export type PresetTriggerMode = 'direct' | 'insertPrompt';

export type UserPresetMode = 'basic' | 'advanced';

export type PresetParameterType = 'text' | 'textarea' | 'number' | 'select' | 'boolean';

export type PresetParameterValue = string | number | boolean;

export interface PresetParameterDefinition {
  id: string;
  key: string;
  label: string;
  type: PresetParameterType;
  required?: boolean;
  defaultValue?: PresetParameterValue;
  options?: string[];
}

export interface PresetSequenceStep {
  id: string;
  name: string;
  nodeType: PresetNodeType;
  promptTemplate: string;
  /** source 引用触发节点；previous 或缺省引用上一步，首步始终引用触发节点。 */
  referenceSource?: 'source' | 'previous';
  model?: string;
  provider?: string;
  /** 显式选择的工作流优先。沿用同类型模型时一并继承对应工作流，首步从触发节点继承。 */
  workflowId?: string;
  imageSize?: string;
  aspectRatio?: string;
}

export interface PresetAdvancedConfig {
  parameters: PresetParameterDefinition[];
  steps: PresetSequenceStep[];
  /** 缺省顺序执行；parallel 按参考依赖并发，仍等待依赖成功并在失败后停止启动新步骤。 */
  executionMode?: 'sequential' | 'parallel';
}

export interface PresetRunRequest {
  presetId: string;
  sourceNodeId: string;
}

export interface ReversePromptImageSource {
  sourceNodeId: string;
  imageUrl: string;
  label: string;
}

/** 关键帧属于同一个视频节点，多选图片则各自保留源节点身份。 */
export type ReversePromptRequest =
  | { kind: 'image'; sourceNodeId: string; imageUrls: string[] }
  | { kind: 'video'; sourceNodeId: string; videoUrl: string; imageUrls: string[] }
  | { kind: 'images'; sources: ReversePromptImageSource[] }
  | { kind: 'text'; sourceNodeId: string; text: string };

// ── 用户自定义画风 ──
export interface CustomStyle {
  id: string;
  nodeType: string;       // 'ai-image' | 'ai-panorama' | 'ai-video'
  name: string;           // 画风名称
  prompt: string;         // 画风提示词
  thumbnail?: string;     // base64 缩略图
  createdAt: number;
}

/** 快捷指令的一层逻辑分类，不对应磁盘目录。 */
export interface PresetFolder {
  id: string;
  nodeType: PresetNodeType;
  name: string;
}

export interface UserPreset {
  id: string;
  nodeType: PresetNodeType;
  name: string;
  description: string;
  promptTemplate: string;
  icon?: string;              // iconify icon name (e.g. 'mdi:star'), for Toolbar display
  thumbnail?: string;        // base64 data URL
  triggerMode: PresetTriggerMode;  // direct=替换全文, insertPrompt=追加到提示词
  /** 缺省或文件夹失效时展示在“未分组”。 */
  folderId?: string;
  // 可选：预设绑定的模型和尺寸，选择后生图时覆盖节点设置
  model?: string;
  provider?: string;
  imageSize?: string;
  aspectRatio?: string;
  /** 旧数据缺省时按 basic 读取。 */
  mode?: UserPresetMode;
  advanced?: PresetAdvancedConfig;
}

// ============================================
// 用户 Skill — 只读上传与调用，不提供内置编辑
// ============================================

export interface SkillManifest {
  name?: string;
  description?: string;
  whenToUse?: string;
  /** 缺省表示不额外限制；空数组表示该 Skill 不需要任何 Agent 工具。 */
  allowedTools?: string[];
  userInvocable?: boolean;
  disableModelInvocation?: boolean;
  version?: string;
}

export interface UserSkill {
  id: string;
  name: string;
  description: string;
  fileName: string;
  content: string;
  sourceType: 'file' | 'folder';
  storagePath?: string;
  /** 原生持久登记的只读来源；前端路径不作为该来源的授权依据。 */
  nativeSourceId?: string;
  entryFileName?: string;
  /** 从入口文件 frontmatter 解析的非执行型声明。 */
  manifest?: SkillManifest;
  createdAt: number;
}

// ============================================
// 节点分组
// ============================================

export interface NodeGroup {
  id: string;
  name: string;
  nodeIds: string[];
  color: string;
  createdAt: number;
}

/** 分组色板 — 循环分配 */
export const GROUP_COLOR_PALETTE = [
  '#6366f1',
  '#ec4899',
  '#10b981',
  '#f59e0b',
  '#3b82f6',
  '#ef4444',
  '#8b5cf6',
  '#06b6d4',
  '#14b8a6',
  '#f97316',
];

// ============================================
// Toolbar 自定义编辑 — 按钮 / Zone / 布局
// ============================================

/** Toolbar 按钮定义（注册表中每一项） */
export interface ToolbarButtonDef {
  key: string;              // 唯一标识，如 'copy', 'fullscreen', 'matting'
  label: string;            // tooltip 文本
  icon: string;             // iconify name (e.g. 'mdi:copy') 或 emoji
  defaultZone: string;      // 默认归属 Zone 名
  /** 是否有状态变体（如 copied 状态的图标），默认 false */
  hasState?: boolean;
  /** 子菜单项 key 列表（如宫格裁切有子菜单） */
  subKeys?: string[];
}

/** 一个 Zone 的布局 */
export interface ToolbarZoneLayout {
  id: string;
  name: string;
  buttonKeys: string[];
}

/** 单个节点类型的 Toolbar 布局 */
export interface ToolbarLayout {
  zones: ToolbarZoneLayout[];
  version: number;
}

/** 所有节点类型的 Toolbar 布局集合 */
export type ToolbarLayouts = Record<string, ToolbarLayout>;
