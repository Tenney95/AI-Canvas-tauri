/**
 * 定义图片、视频和音频 Provider Adapter 契约，并按能力注册和解析媒体执行适配器。
 */
import type {
  AIAudioGenParams,
  AIImageGenParams,
  AIVideoGenParams,
  AudioGenerationResult,
  BatchImageResult,
  MediaDownloadAccess,
  MediaReference,
  MediaTaskReceipt,
  VideoGenerationReferenceInput,
} from '../../types/aiTypes';
import type { MediaKind } from '../../types/media';
import type { RunningHubOutput } from '../../types/runninghub';
import { apimartMediaProviderAdapter } from './providers/apimartMedia';
import { runninghubMediaProviderAdapter } from './providers/runninghubMedia';
import { grsaiMediaProviderAdapter } from './providers/grsaiMedia';
import { museMediaProviderAdapter } from './providers/museMedia';
import { volcengineAudioProviderAdapter } from './providers/volcengineAudio';

export type MediaProviderCapability = MediaKind;

interface MediaProviderRequest<Params> {
  params: Params;
  prompt: string;
  signal?: AbortSignal;
  /** 参考素材准备完成后、实际付费提交前复核宿主输入与执行租约。 */
  beforeSubmit?: () => void | Promise<void>;
}

export interface ImageProviderRequest extends MediaProviderRequest<AIImageGenParams> {
  imageUrls: string[];
  referenceMedia?: MediaReference[];
  requestedCount: number;
}

export interface VideoProviderRequest extends MediaProviderRequest<AIVideoGenParams> {
  resolveReferenceInput: () => Promise<VideoGenerationReferenceInput>;
}

export interface AudioProviderRequest extends MediaProviderRequest<AIAudioGenParams> {
  /** 连入该节点的音频（角色库绑定的声音走这条线）；能吃音色参考的 adapter 自行映射 */
  referenceAudioUrls: string[];
  referenceMedia?: MediaReference[];
}

export interface VideoProviderResult {
  url: string;
  taskReceipt?: MediaTaskReceipt;
  mediaDownloadAccess?: MediaDownloadAccess;
  runninghubOutputs?: RunningHubOutput[];
}

export interface MediaProviderAdapter {
  providerId: string;
  capabilities: readonly MediaProviderCapability[];
  generateImage?: (request: ImageProviderRequest) => Promise<BatchImageResult>;
  generateVideo?: (request: VideoProviderRequest) => Promise<VideoProviderResult>;
  generateAudio?: (request: AudioProviderRequest) => Promise<AudioGenerationResult>;
}

export type ImageMediaProviderAdapter = MediaProviderAdapter & Required<
  Pick<MediaProviderAdapter, 'generateImage'>
>;
export type VideoMediaProviderAdapter = MediaProviderAdapter & Required<
  Pick<MediaProviderAdapter, 'generateVideo'>
>;
export type AudioMediaProviderAdapter = MediaProviderAdapter & Required<
  Pick<MediaProviderAdapter, 'generateAudio'>
>;

const HANDLER_BY_CAPABILITY = {
  image: 'generateImage',
  video: 'generateVideo',
  audio: 'generateAudio',
} as const satisfies Record<MediaProviderCapability, keyof MediaProviderAdapter>;

function validateAdapter(adapter: MediaProviderAdapter): void {
  if (!adapter.providerId.trim()) throw new Error('媒体 Provider ID 不能为空');
  const capabilities = new Set(adapter.capabilities);
  if (capabilities.size !== adapter.capabilities.length) {
    throw new Error(`媒体 Provider "${adapter.providerId}" 存在重复 capability`);
  }
  for (const capability of Object.keys(HANDLER_BY_CAPABILITY) as MediaProviderCapability[]) {
    const hasHandler = typeof adapter[HANDLER_BY_CAPABILITY[capability]] === 'function';
    if (capabilities.has(capability) !== hasHandler) {
      throw new Error(
        `媒体 Provider "${adapter.providerId}" 的 ${capability} capability 与 handler 不一致`,
      );
    }
  }
}

export class MediaProviderRegistry {
  private readonly adapters = new Map<string, MediaProviderAdapter>();

  constructor(adapters: readonly MediaProviderAdapter[] = []) {
    for (const adapter of adapters) this.register(adapter);
  }

  register(adapter: MediaProviderAdapter): () => void {
    validateAdapter(adapter);
    if (this.adapters.has(adapter.providerId)) {
      throw new Error(`媒体 Provider "${adapter.providerId}" 已注册`);
    }
    this.adapters.set(adapter.providerId, adapter);
    return () => {
      if (this.adapters.get(adapter.providerId) === adapter) {
        this.adapters.delete(adapter.providerId);
      }
    };
  }

  supports(providerId: string, capability: MediaProviderCapability): boolean {
    return this.adapters.get(providerId)?.capabilities.includes(capability) === true;
  }

  getImageAdapter(providerId: string): ImageMediaProviderAdapter | undefined {
    const adapter = this.adapters.get(providerId);
    return adapter?.generateImage ? adapter as ImageMediaProviderAdapter : undefined;
  }

  getVideoAdapter(providerId: string): VideoMediaProviderAdapter | undefined {
    const adapter = this.adapters.get(providerId);
    return adapter?.generateVideo ? adapter as VideoMediaProviderAdapter : undefined;
  }

  getAudioAdapter(providerId: string): AudioMediaProviderAdapter | undefined {
    const adapter = this.adapters.get(providerId);
    return adapter?.generateAudio ? adapter as AudioMediaProviderAdapter : undefined;
  }
}

export const mediaProviderRegistry = new MediaProviderRegistry([
  apimartMediaProviderAdapter,
  runninghubMediaProviderAdapter,
  grsaiMediaProviderAdapter,
  museMediaProviderAdapter,
  volcengineAudioProviderAdapter,
]);
