/** Amam 主站已核对合同（基础 2026-11-04；Image 2.6 补充 2026-11-05）：https://aigc-si.com/docs。真实生成尚待桌面验收。 */
import type { ProviderModelSelection } from '../../../types';
import type { ImageModelCapability, ModelExecutionProfile, NormalizedModelExecutionProtocol, VideoModelCapability } from '../../../types/aiTypes';
import { comparableProtocol } from '../modelProtocol';
import { getImageCapabilityTemplate, getVideoCapabilityTemplate } from '../modelCapabilityTemplates';
import type { ModelProtocolVariables } from '../modelProtocolTypes';

export const AIGCSI_BASE_URL = 'https://aigc-si.com/v1';
const RATIOS = ['1:1', '16:9', '9:16', '4:3', '3:4'];
const WIDE_RATIOS = [...RATIOS, '1:4', '1:8', '4:1', '8:1'];
const BANANA_RATIOS = [...WIDE_RATIOS, '2:3', '3:2', '4:5', '5:4', '21:9'];
const SEEDANCE_RATIOS = [...RATIOS, '21:9'];
const MEDIA_POLL_LIMIT_MS = 2 * 60 * 60 * 1000;

const IMAGE_CAPABILITY_TEMPLATES = {
  'image-2.6-flare': 'gpt-image-2.6',
  'image-2.6-sunburst': 'gpt-image-2.6',
  'image-2.5-flare': 'gpt-image-2.5',
  'image-2.5-sunburst': 'gpt-image-2.5',
  'image-2': 'gpt-image-2',
  'image-2-原生': 'gpt-image-2',
  '香蕉-pro': 'nano-banana-pro',
  '香蕉-2': 'nano-banana-2',
  '香蕉2.1': 'nano-banana-2.1',
} as const;

const VIDEO_CAPABILITY_TEMPLATES = {
  'seedance2.5-15': 'seedance-2.5',
  'seedance2.5-12': 'seedance-2.5',
  'seedance2.5-max-1': 'seedance-2.5',
  'seedance2.5-14': 'seedance-2.5',
  'seedance2.5-13': 'seedance-2.5',
  'seedance2.0-930-1': 'seedance-2.0',
  'seedance2.0-15': 'seedance-2.0',
  'seedance2.0-7': 'seedance-2.0',
  'minimax-h3-5': 'minimax-h3',
} as const;

function imageProtocol(edit: boolean): NormalizedModelExecutionProtocol {
  return {
    version: 2, mode: 'async', auth: { type: 'bearer' },
    submit: { method: 'POST', path: edit ? '/images/edits/async' : '/images/generations/async', bodyEncoding: 'json',
      body: { model: '{{model}}', prompt: '{{prompt}}', resolution: '{{imageSize}}',
        aspect_ratio: '{{aspectRatio}}', n: '{{n}}', response_format: 'url',
        ...(edit ? { images: '{{imageUrls}}' } : {}) } },
    response: { type: 'json', taskIdPath: 'id', errorPath: 'detail' },
    poll: { method: 'GET', path: '/image-jobs/{{submit.id}}', intervalMs: 5000, maxDurationMs: MEDIA_POLL_LIMIT_MS,
      response: { statusPath: 'status', successValues: ['completed'], failureValues: ['failed', 'timeout'],
        errorPath: 'error.message', result: { urlPath: 'result.data.*.url' } } },
  };
}

function imageModel(id: string, name: string, ratios = RATIOS, resolutions = ['1K', '2K', '4K'], maxImageReferences = 6): ProviderModelSelection {
  const templateId = IMAGE_CAPABILITY_TEMPLATES[id as keyof typeof IMAGE_CAPABILITY_TEMPLATES];
  const channelCapability: ImageModelCapability = {
    resolutions: [...resolutions], ratios: [...ratios], supportsBatch: true, maxBatchCount: 4,
    maxImageReferences,
  };
  const imageCapability = templateId ? getImageCapabilityTemplate(templateId, {
    defaultResolution: undefined, defaultRatio: undefined, qualities: undefined, defaultQuality: undefined,
    backgrounds: undefined,
    ...(templateId === 'gpt-image-2.6' ? { supportsDataUrlReference: true } : {}),
    ...channelCapability,
  }) : { supportsImageReference: true, supportsDataUrlReference: true, ...channelCapability };
  return { id, name, provider: 'aigc-si', category: 'image', inputModalities: ['text', 'image'],
    imageCapability,
    // 配置声明完整的参考图映射；无参考图时生成入口选择文生图临时协议。
    executionProfile: { preset: 'custom', protocol: imageProtocol(true) } };
}

function videoModel(
  id: string, name: string, maxImageReferences: number, maxVideoReferences: number, maxAudioReferences: number,
  output: Pick<VideoModelCapability, 'resolutions' | 'defaultResolution' | 'ratios' | 'durations' | 'minDuration' | 'maxDuration' | 'defaultDuration'>,
  textOnly = false,
): ProviderModelSelection {
  const isMuse = id === 'muse-video-1';
  const templateId = VIDEO_CAPABILITY_TEMPLATES[id as keyof typeof VIDEO_CAPABILITY_TEMPLATES];
  const channelCapability: VideoModelCapability = {
    operations: ['text-to-video', ...(textOnly ? [] : ['image-to-video' as const]), ...(maxVideoReferences ? ['video-to-video' as const] : [])],
    ratios: ['16:9', '9:16'], defaultRatio: '16:9', resolutions: ['720p'], defaultResolution: '720p',
    minDuration: 5, defaultDuration: 5, ...output,
    maxImageReferences, maxVideoReferences, maxAudioReferences, allowFrameAndReferenceMix: false,
    ...(textOnly ? { supportsKeyframes: false } : {}),
  };
  const videoCapability = templateId ? getVideoCapabilityTemplate(templateId, {
    // 平台只确认普通参考模式，不继承官方音轨开关、首尾帧或输入素材约束。
    supportsAudio: undefined, supportsStandaloneAudio: undefined, automaticDurationValue: undefined,
    inputModeCapabilities: undefined, operationCapabilities: undefined, inputConstraints: undefined,
    ...channelCapability,
  }) : channelCapability;
  const protocol: NormalizedModelExecutionProtocol = {
    version: 2, mode: 'async', auth: { type: 'bearer' },
    submit: { method: 'POST', path: '/videos', bodyEncoding: 'json', body: {
      model: '{{model}}', prompt: '{{prompt}}', seconds: '{{durationText}}',
      resolution: '{{resolution}}', aspect_ratio: '{{aspectRatio}}',
      ...(textOnly ? {} : { reference_images: '{{referenceImageUrls}}', ...(isMuse ? {} : { reference_mode: 'asset' }) }),
      ...(maxVideoReferences ? { reference_videos: '{{referenceVideoUrls}}' } : {}),
      ...(maxAudioReferences ? { reference_audios: '{{referenceAudioUrls}}' } : {}),
    } },
    response: { type: 'json', taskIdPath: 'id', errorPath: 'detail' },
    poll: { method: 'GET', path: '/videos/{{submit.id}}', intervalMs: 5000, maxDurationMs: MEDIA_POLL_LIMIT_MS,
      response: { statusPath: 'status', successValues: ['completed'], failureValues: ['failed'], errorPath: 'error.message',
        result: { download: { method: 'GET', path: '/videos/{{submit.id}}/content' }, mimeType: 'video/mp4' } } },
  };
  return { id, name, provider: 'aigc-si', category: 'video',
    inputModalities: textOnly ? ['text'] : ['text', 'image'],
    videoCapability,
    executionProfile: { preset: 'custom', protocol } };
}

/** 兼容目录发布的调用值，固定已确认规格；首尾帧及参考素材暂不开放。 */
function documentedTextVideo(id: string, name: string, resolutions: string[], ratios: string[], minDuration: number,
  maxDuration: number, defaultDuration = 5): ProviderModelSelection {
  return videoModel(id, name, 0, 0, 0, { resolutions, defaultResolution: resolutions[0],
    ratios, minDuration, maxDuration, defaultDuration }, true);
}

/** 只取当前文档已明确的普通图片和视频；MJ、多协议图片池及未知型号不按名字推断合同。 */
export const AIGCSI_MODEL_MANIFEST: readonly ProviderModelSelection[] = [
  videoModel('muse-video-1', 'Muse Video', 4, 0, 0,
    { ratios: ['16:9', '9:16', '1:1'], durations: [5, 6, 8, 10], minDuration: 5, maxDuration: 10 }),
  videoModel('seedance2.5-15', 'Seedance 2.5 · 人脸限制渠道', 30, 0, 10, {}),
  videoModel('seedance2.5-12', 'Seedance 2.5 · 渠道十八', 30, 10, 10, {}),
  videoModel('seedance2.5-max-1', 'Seedance 2.5 Max', 30, 10, 10, {}),
  videoModel('seedance2.5-14', 'Seedance 2.5 · 按条计费渠道', 30, 10, 10, {}),
  videoModel('seedance2.5-13', 'Seedance 2.5 · 豆包原生渠道', 30, 10, 10, {}),
  videoModel('seedance2.0-930-1', 'Seedance 2.0 · 9图3视频', 9, 3, 0, {}),
  videoModel('seedance2.0-15', 'Seedance 2.0 · 9图3音频', 9, 0, 3, {}),
  videoModel('seedance2.0-7', 'Seedance 2.0 · 渠道八', 9, 3, 3,
    { resolutions: ['480p', '720p', '1080p', '4K'], defaultResolution: '480p', durations: [15], minDuration: 15, maxDuration: 15, defaultDuration: 15 }),
  videoModel('minimax-h3-5', 'MiniMax H3 · 默认渠道', 9, 3, 3,
    { resolutions: ['768p', '2K'], defaultResolution: '768p', minDuration: 4, maxDuration: 15, defaultDuration: 4 }),
  // 2.6 的 quality 独立于 resolution；枚举尚不完整，省略字段使用平台默认 auto。
  imageModel('image-2.6-flare', 'Image 2.6 Flare'),
  imageModel('image-2.6-sunburst', 'Image 2.6 Sunburst'),
  imageModel('image-2.5-flare', 'Image 2.5 Flare'),
  imageModel('image-2.5-sunburst', 'Image 2.5 Sunburst'),
  imageModel('image-2', 'Image 2'),
  imageModel('image-2-原生', 'Image 2 原生'),
  imageModel('香蕉-pro', '香蕉 Pro'),
  imageModel('香蕉-2', '香蕉 2', WIDE_RATIOS),
  imageModel('香蕉2.1', '香蕉 2.1', [...WIDE_RATIOS, '2:3', '3:2', '4:5', '5:4', '21:9'], ['1K']),
  imageModel('香蕉', '香蕉'),
  imageModel('香蕉-v2', '香蕉 V2', WIDE_RATIOS),
  imageModel('香蕉3', '香蕉 3', BANANA_RATIOS, ['1K', '2K', '4K', '8K'], 14),
  { id: 'seedream-5-pro', name: 'Seedream 5 Pro', provider: 'aigc-si', category: 'image', inputModalities: ['text'],
    imageCapability: { resolutions: ['1K', '2K'], ratios: [...RATIOS, '3:2', '2:3', '21:9', '5:4', '4:5'],
      supportsBatch: false, maxBatchCount: 1, supportsImageReference: false, maxImageReferences: 0, supportsDataUrlReference: false },
    executionProfile: { preset: 'custom', protocol: imageProtocol(false) } },
  documentedTextVideo('gemini-omni-1.2-flash-1', 'Gemini Omni 1.2 Flash', ['360p', '720p', '1080p', '4K'], ['16:9', '9:16', '1:1'], 3, 15, 10),
  documentedTextVideo('gemini-omni-1.1-flash-1', 'Gemini Omni 1.1 Flash', ['360p', '720p', '1080p', '4K'], ['16:9', '9:16', '1:1'], 3, 10, 10),
  documentedTextVideo('seedance2.5-25', 'Seedance 2.5 · 25', ['720p'], SEEDANCE_RATIOS, 5, 30),
  documentedTextVideo('seedance2.5-20', 'Seedance 2.5 · 20', ['480p', '720p', '1080p'], SEEDANCE_RATIOS, 4, 30),
  documentedTextVideo('seedance-2.5-tk', 'Seedance 2.5 TK', ['720p', '480p'], SEEDANCE_RATIOS, 5, 30),
  documentedTextVideo('seedance-2.0-mini-19', 'Seedance 2.0 Mini · 19', ['720p'], SEEDANCE_RATIOS, 4, 15),
  documentedTextVideo('seedance2.5-17', 'Seedance 2.5 · 17', ['720p', '1080p', '4K'], SEEDANCE_RATIOS, 4, 30),
  documentedTextVideo('seedance2.5-16', 'Seedance 2.5 · 16', ['720p'], SEEDANCE_RATIOS, 5, 30),
];

const MODEL_BY_ID = new Map(AIGCSI_MODEL_MANIFEST.map((model) => [model.id, model]));

/** 普通目录的 api_model 才是推荐调用值；缺失时仅按明确的具体 id 匹配。 */
export function normalizeAigcsiCatalogItems(items: readonly unknown[]): unknown[] {
  return items.flatMap<unknown>((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return typeof item === 'string' ? [item] : [];
    const record = item as Record<string, unknown>;
    if (record.enabled === false) return [];
    const id = typeof record.api_model === 'string' && record.api_model.trim() ? record.api_model.trim() : record.id;
    return [{ ...record, id }];
  });
}

export function matchAigcsiCatalog(models: readonly ProviderModelSelection[]): ProviderModelSelection[] {
  const seen = new Set<string>();
  return models.flatMap((remote) => {
    const known = MODEL_BY_ID.get(remote.id);
    if (!known || seen.has(remote.id)) return [];
    seen.add(remote.id);
    return [{ ...structuredClone(known), provider: remote.provider }];
  });
}

/** 只有完整内置协议才做站点参数转换；用户修改过的协议沿用其声明。 */
export function usesAigcsiModelProtocol(modelId: string, profile: ModelExecutionProfile | undefined): boolean {
  const known = MODEL_BY_ID.get(modelId);
  const actual = comparableProtocol(profile);
  return Boolean(known && actual && (actual === comparableProtocol(known.executionProfile)
    || (known.category === 'image' && actual === comparableProtocol({ preset: 'custom', protocol: imageProtocol(false) }))));
}

export function aigcsiImageExecutionProfile(referenceCount: number): ModelExecutionProfile {
  return { preset: 'custom', protocol: imageProtocol(referenceCount > 0) };
}

/** 本批只开放普通参考模式，避免将首尾帧角色静默降为普通图片。 */
export function aigcsiVideoVariables(variables: ModelProtocolVariables, modelId?: string): ModelProtocolVariables {
  const operations = modelId ? MODEL_BY_ID.get(modelId)?.videoCapability?.operations : undefined;
  if (operations?.length === 1 && operations[0] === 'text-to-video'
    && [variables.referenceImageUrls, variables.referenceVideoUrls, variables.referenceAudioUrls]
      .some((references) => Array.isArray(references) && references.length > 0)) {
    throw new Error('Amam 当前型号仅开放文生视频，请断开参考素材后再提交');
  }
  if (variables.firstImage || variables.lastImage || variables.videoInputMode === 'keyframe' || variables.videoInputMode === 'mixed') {
    throw new Error('Amam 当前接入仅支持普通参考素材；尚未确认该型号的首尾帧模式，请改用普通参考图');
  }
  return variables;
}
