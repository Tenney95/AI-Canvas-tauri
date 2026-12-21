/** GRSAI 已核验的目录与厂商合同，不沿用同名模型的其它网关协议。 */
import type { ProviderModelSelection } from '../../types';
import type { ImageModelCapability, NormalizedModelExecutionProtocol, VideoGenerationReferenceInput, VideoModelCapability } from '../../types/aiTypes';
import { getImageCapabilityTemplate, type ImageCapabilityTemplateId } from './modelCapabilityTemplates';
import { getGrsaiH3Capability, GRSAI_H3_PROTOCOL } from './h3ModelCapabilities';
import { getImageSizePresets } from './modelSizeProfiles';

export { GRSAI_H3_PROTOCOL };

export const GRSAI_NANO_RATIOS = ['auto', '1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '5:4', '4:5', '21:9'];
export const GRSAI_GPT_RATIOS = [...GRSAI_NANO_RATIOS, '9:21', '2:1', '1:2'];
const NANO_RESOLUTIONS: Record<string, string[]> = {
  'nano-banana-3': ['1K', '2K', '4K'],
  'nano-banana-2.1': ['1K', '2K', '4K'],
  'nano-banana-2': ['1K', '2K', '4K'], 'nano-banana-pro': ['1K', '2K', '4K'],
  'nano-banana-2-lite': ['1K'], 'nano-banana-fast': ['1K'],
  'nano-banana-2-cl': ['1K'], 'nano-banana-pro-cl': ['1K'],
  'nano-banana-2-2k-cl': ['2K'], 'nano-banana-2-4k-cl': ['4K'],
  'nano-banana-pro-4k-vip': ['4K'], 'nano-banana-pro-vip': ['1K', '2K'],
};
const GPT_RESOLUTIONS: Record<string, string[]> = {
  'gpt-image-2': ['1K'], 'gpt-image-2.5': ['1K'], 'gpt-image-2.6': ['1K'],
  'gpt-image-2-vip': ['1K', '2K', '4K'],
  'gpt-image-2.5-flare': ['1K', '2K', '4K'], 'gpt-image-2.5-sunburst': ['1K', '2K', '4K'],
  'gpt-image-2.6-flare': ['1K', '2K', '4K'], 'gpt-image-2.6-sunburst': ['1K', '2K', '4K'],
};
// https://qmy27nhsd9.apifox.cn/452409160e0.md：质量与输出分辨率是独立合同。
const GPT_QUALITIES: Record<string, string[]> = {
  'gpt-image-2': ['auto'], 'gpt-image-2.5': ['auto'], 'gpt-image-2.6': ['auto'], 'gpt-image-2-vip': ['medium'],
  'gpt-image-2.5-flare': ['low', 'medium', 'high'],
  'gpt-image-2.5-sunburst': ['low', 'medium', 'high', 'xhigh', 'max'],
  'gpt-image-2.6-flare': ['low', 'medium', 'high'],
  'gpt-image-2.6-sunburst': ['low', 'medium', 'high'],
};

const IMAGE_TEMPLATE_IDS: Record<string, ImageCapabilityTemplateId> = {
  'nano-banana-2.1': 'nano-banana-2.1', 'nano-banana-2': 'nano-banana-2',
  'nano-banana-2-lite': 'nano-banana-2', 'nano-banana-2-cl': 'nano-banana-2',
  'nano-banana-2-2k-cl': 'nano-banana-2', 'nano-banana-2-4k-cl': 'nano-banana-2',
  'nano-banana-pro': 'nano-banana-pro', 'nano-banana-pro-cl': 'nano-banana-pro',
  'nano-banana-pro-4k-vip': 'nano-banana-pro', 'nano-banana-pro-vip': 'nano-banana-pro',
  'gpt-image-2': 'gpt-image-2', 'gpt-image-2-vip': 'gpt-image-2',
  'gpt-image-2.5': 'gpt-image-2.5', 'gpt-image-2.6': 'gpt-image-2.6',
  'gpt-image-2.5-flare': 'gpt-image-2.5', 'gpt-image-2.5-sunburst': 'gpt-image-2.5',
  'gpt-image-2.6-flare': 'gpt-image-2.6', 'gpt-image-2.6-sunburst': 'gpt-image-2.6',
};

export function getGrsaiImageCapability(model: string): ImageModelCapability | undefined {
  const id = model.replace(/^grsai\//, '');
  const resolutions = NANO_RESOLUTIONS[id] ?? GPT_RESOLUTIONS[id];
  if (!resolutions) return undefined;
  const channel: ImageModelCapability = {
    resolutions, defaultResolution: resolutions[0],
    ...(GPT_QUALITIES[id] ? { qualities: [...GPT_QUALITIES[id]],
      defaultQuality: id === 'gpt-image-2' || id === 'gpt-image-2.5' || id === 'gpt-image-2.6' ? 'auto' : 'medium' } : {}),
    ...(id === 'gpt-image-2-vip' || id === 'gpt-image-2.5-flare' || id === 'gpt-image-2.5-sunburst'
      ? { backgrounds: ['transparent'] } : {}),
    ...(id === 'gpt-image-2.6-flare' || id === 'gpt-image-2.6-sunburst'
      ? { outputFormats: ['png', 'gif'], defaultOutputFormat: 'png' } : {}),
    // 2.6 当前仅确认官方 1024x1024 / auto 示例，不继承 2.5 的比例及透明能力。
    ratios: id === 'gpt-image-2.6' ? ['1:1'] : GPT_RESOLUTIONS[id] ? GRSAI_GPT_RATIOS
      : id.startsWith('nano-banana-2') && id !== 'nano-banana-2-lite'
        ? [...GRSAI_NANO_RATIOS, '1:4', '4:1', '1:8', '8:1'] : GRSAI_NANO_RATIOS,
    defaultRatio: '1:1', supportsBatch: false,
    supportsImageReference: true, supportsDataUrlReference: true,
    // 本地 Base64 图片入口的预算；不是服务商公布的上限。
    maxImageReferences: 6,
  };
  if (GPT_RESOLUTIONS[id]) {
    const source = getImageSizePresets(id === 'gpt-image-2' || id === 'gpt-image-2.5' ? 'grsai-gpt-base' : 'grsai-gpt');
    channel.dimensionPresets = Object.fromEntries(resolutions.map((resolution) => [resolution,
      Object.fromEntries((channel.ratios ?? []).filter((ratio) => source[resolution]?.[ratio])
        .map((ratio) => [ratio, source[resolution][ratio]])),
    ]));
  }
  const template = IMAGE_TEMPLATE_IDS[id];
  return template ? getImageCapabilityTemplate(template, {
    maxBatchCount: undefined, qualities: undefined, defaultQuality: undefined,
    backgrounds: undefined, defaultBackground: undefined, ...channel,
  }) : structuredClone(channel);
}

const GRSAI_REFERENCE_VIDEO_DEFAULTS = {
  operations: ['text-to-video', 'image-to-video', 'video-to-video'],
  defaultResolution: '720p',
  ratios: ['16:9', '9:16', '21:9', '4:3', '1:1', '3:4'],
  defaultRatio: '16:9',
  defaultDuration: 5,
  supportsStandaloneAudio: true,
  supportsKeyframes: true,
} satisfies VideoModelCapability;

// https://qmy27nhsd9.apifox.cn/531060669e0.md
// https://qmy27nhsd9.apifox.cn/523334530e0.md
const GRSAI_WAN_DEFAULTS = {
  ...GRSAI_REFERENCE_VIDEO_DEFAULTS,
  ratios: [...GRSAI_REFERENCE_VIDEO_DEFAULTS.ratios, 'adaptive'],
  resolutions: ['480p', '720p', '1080p'], supportsAudio: true,
} satisfies VideoModelCapability;

const GRSAI_REFERENCE_VIDEO_CAPABILITIES = {
  'happywan': {
    ...GRSAI_WAN_DEFAULTS,
    minDuration: 2, maxDuration: 45, allowFrameAndReferenceMix: false,
    maxImageReferences: 50, maxAudioReferences: 10, maxVideoReferences: 10,
    inputConstraints: {
      referenceVideo: { totalDurationSeconds: { max: 45 } },
      referenceAudio: { totalDurationSeconds: { max: 45 } },
    },
  },
  'wan-3.0': {
    ...GRSAI_WAN_DEFAULTS,
    minDuration: 2, maxDuration: 30,
    maxImageReferences: 10, maxAudioReferences: 5, maxVideoReferences: 5,
    inputConstraints: {
      referenceVideo: { totalDurationSeconds: { max: 15 } },
      referenceAudio: { durationSeconds: { max: 15 } },
    },
  },
  'agnes-video-2.5': {
    ...GRSAI_REFERENCE_VIDEO_DEFAULTS,
    resolutions: ['720p', '1080p', '2k'],
    minDuration: 4, maxDuration: 12,
    maxImageReferences: 5, maxAudioReferences: 3,
  },
} satisfies Record<string, VideoModelCapability>;

function isGrsaiReferenceVideoModel(id?: string): id is keyof typeof GRSAI_REFERENCE_VIDEO_CAPABILITIES {
  return id !== undefined && Object.prototype.hasOwnProperty.call(GRSAI_REFERENCE_VIDEO_CAPABILITIES, id);
}

export function getGrsaiVideoCapability(model?: string, resolution?: string): VideoModelCapability | undefined {
  const id = model?.replace(/^grsai\//, '');
  if (isGrsaiReferenceVideoModel(id)) return structuredClone(GRSAI_REFERENCE_VIDEO_CAPABILITIES[id]);
  return id === 'minimax-h3' ? getGrsaiH3Capability(resolution) : undefined;
}

export function assertGrsaiH3References(input: VideoGenerationReferenceInput): void {
  if (input.videoUrls.length || input.operation === 'video-to-video') throw new Error('GRSAI H3 不支持参考视频');
  if (input.references?.some((ref) => ref.role === 'first_frame' || ref.role === 'last_frame')) {
    throw new Error('GRSAI H3 不支持专用首尾帧，请将图片设为普通参考图');
  }
  if (input.imageUrls.length > 9 || input.audioUrls.length > 3) throw new Error('GRSAI H3 最多支持 9 张参考图和 3 段参考音频');
}

export function resolveGrsaiVideoOutput(
  model: string,
  capability: VideoModelCapability,
  output: { resolution?: string | null; ratio?: string | null; duration?: number },
) {
  const isH3 = model === 'minimax-h3';
  const label = isH3 ? 'GRSAI H3' : `GRSAI ${model}`;
  const resolution = output.resolution?.toLowerCase() ?? capability.defaultResolution!;
  if (!capability.resolutions!.includes(resolution)) throw new Error(`${label} 分辨率仅支持 ${capability.resolutions!.join(' / ')}`);
  const ratio = output.ratio ?? capability.defaultRatio!;
  if (!capability.ratios!.includes(ratio)) throw new Error(`${label} 比例仅支持 ${capability.ratios!.join(' / ')}`);
  const duration = output.duration ?? capability.defaultDuration!;
  if (!Number.isInteger(duration) || duration < capability.minDuration! || duration > capability.maxDuration!) {
    throw new Error(`${label} ${resolution} 时长仅支持 ${capability.minDuration}–${capability.maxDuration} 秒`);
  }
  return { resolution, duration, aspectRatio: isH3 ? ratio === '9:16' ? 'portrait' : 'landscape' : ratio };
}

const GRSAI_REFERENCE_VIDEO_PROTOCOL: NormalizedModelExecutionProtocol = {
  ...GRSAI_H3_PROTOCOL,
  submit: {
    ...GRSAI_H3_PROTOCOL.submit,
    body: {
      model: '{{model}}', prompt: '{{prompt}}', aspectRatio: '{{aspectRatio}}',
      resolution: '{{resolution}}', duration: '{{duration}}', images: '{{imageUrls}}',
      audios: '{{audioUrls}}', videos: '{{videoUrls}}', firstFrame: '{{firstImage}}',
      lastFrame: '{{lastImage}}', audio: '{{generateAudio}}', replyType: 'async',
    },
  },
};

export function getGrsaiVideoProtocol(model?: string): NormalizedModelExecutionProtocol | undefined {
  const id = model?.replace(/^grsai\//, '');
  if (id === 'minimax-h3') return GRSAI_H3_PROTOCOL;
  return isGrsaiReferenceVideoModel(id) ? GRSAI_REFERENCE_VIDEO_PROTOCOL : undefined;
}

// https://grsai.ai/zh/announcements 2026-12-14，仅过滤新候选，不改已保存选择。
export const GRSAI_RETIRED_CANDIDATES = new Set(['gpt-5.6-terra', 'gpt-6.1-terra']);

export const GRSAI_ADDED_MODELS: readonly ProviderModelSelection[] = [
  ...[
    ['gpt-6.3-astra', 'GPT-6.3 Astra'],
    ['gpt-6.2-astra', 'GPT-6.2 Astra'], ['gpt-6.2-sol', 'GPT-6.2 Sol'],
    ['gpt-6.1-sol', 'GPT-6.1 Sol'], ['gpt-6-astra', 'GPT-6 Astra'], ['gpt-5.6-sol', 'GPT-5.6 Sol'],
    ['gemini-3.5-flash-lite', 'Gemini 3.5 Flash Lite'], ['gemini-3.7-flash', 'Gemini 3.7 Flash'], ['gemini-3.8-flash', 'Gemini 3.8 Flash'],
  ].map(([id, name]): ProviderModelSelection => ({ id, name, provider: 'grsai', category: 'text',
    description: 'GRSAI OpenAI 兼容对话模型', executionProfile: { preset: 'openai-chat' } })),
  ...[
    ['nano-banana-3', 'Nano Banana 3', '图片生成与编辑，支持 1K/2K/4K'],
    ['nano-banana-2.1', 'Nano Banana 2.1', '新一代图片生成与编辑，支持 1K/2K/4K'],
    ['gpt-image-2.5', 'GPT Image 2.5', '图片生成与编辑，仅支持 1K'],
    ['gpt-image-2.6', 'GPT Image 2.6', '1K 基础款；当前仅开放已确认的正方形与 auto 质量'],
    ['gpt-image-2.6-flare', 'GPT Image 2.6 Flare', '默认 PNG，可选 GIF，支持 1K/2K/4K'],
    ['gpt-image-2.6-sunburst', 'GPT Image 2.6 Sunburst', '默认 PNG，可选 GIF，支持 1K/2K/4K'],
    ['gpt-image-2.5-flare', 'GPT Image 2.5 Flare', '支持 1K/2K/4K'],
    ['gpt-image-2.5-sunburst', 'GPT Image 2.5 Sunburst', '支持 1K/2K/4K'],
  ].map(([id, name, description]): ProviderModelSelection => ({ id, name, description, provider: 'grsai', category: 'image' })),
  { id: 'minimax-h3', name: 'MiniMax H3', provider: 'grsai', category: 'video',
    description: '1–15 秒，1080p 最长 10 秒；最多 9 张参考图、3 段参考音频',
    videoCapability: getGrsaiVideoCapability('minimax-h3') },
  { id: 'happywan', name: 'HappyWan', provider: 'grsai', category: 'video',
    description: '2–45 秒，支持首尾帧或最多 50 张参考图、10 段视频与 10 段音频',
    videoCapability: getGrsaiVideoCapability('happywan') },
  { id: 'wan-3.0', name: 'Wan 3.0', provider: 'grsai', category: 'video',
    description: '2–30 秒，支持 480p／720p／1080p、首尾帧及图像、音频、视频参考',
    videoCapability: getGrsaiVideoCapability('wan-3.0') },
  { id: 'agnes-video-2.5', name: 'Agnes Video 2.5', provider: 'grsai', category: 'video',
    description: '4–12 秒，支持 720p／1080p／2K、首尾帧及图像、音频、视频参考',
    videoCapability: getGrsaiVideoCapability('agnes-video-2.5') },
];
