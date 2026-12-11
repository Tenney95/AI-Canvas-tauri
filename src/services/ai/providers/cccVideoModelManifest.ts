import type { ProviderModelSelection } from '../../../types';
import type { MediaReference, ModelExecutionProfile, NormalizedModelExecutionProtocol } from '../../../types/aiTypes';
import { isRemoteMediaUrl } from '../../../utils/mediaUrl';
import type { ModelProtocolVariables } from '../modelProtocolTypes';

export const CCC_VIDEO_H3_MODEL_ID = 'MiniMax-H3';
export const CCC_VIDEO_MODEL_IDS = [
  'seedance-2.5',
  'seedance-2.0-mini',
  'seedance-2.0-fast',
  'seedance-2.0',
  CCC_VIDEO_H3_MODEL_ID,
  'happywan',
] as const;

const VIDEO_GENERATIONS_PATH = '/videos/generations';
const VIDEO_STATUS_PATH = '/videos/{{submit.request_id}}';

// CCC 视频分组通过秘塔的 Sub2API Grok 通道转发。
function cccVideoProtocol(withReferences: boolean): NormalizedModelExecutionProtocol {
  return {
    version: 2,
    mode: 'async',
    auth: { type: 'bearer' },
    submit: {
      method: 'POST',
      path: VIDEO_GENERATIONS_PATH,
      body: {
        model: '{{model}}', prompt: '{{prompt}}', duration: '{{duration}}',
        aspect_ratio: '{{aspectRatio}}', resolution: '{{seedanceResolution}}',
        ...(withReferences ? {
          image: '{{inlineReferences.firstFrame}}',
          last_frame: '{{inlineReferences.lastFrame}}',
          reference_images: '{{inlineReferences.images}}',
          metaso_reference_videos: '{{referenceVideoUrls}}',
          metaso_reference_audios: '{{referenceAudioUrls}}',
        } : {}),
      },
    },
    response: { type: 'json', taskIdPath: 'request_id', errorPath: 'error.message' },
    poll: {
      method: 'GET', path: VIDEO_STATUS_PATH,
      response: {
        statusPath: 'status', successValues: ['done'], failureValues: ['failed', 'expired'],
        errorPath: 'error.message', result: { urlPath: 'video.url', mimeType: 'video/mp4' },
      },
      intervalMs: 10_000, maxDurationMs: 3_600_000,
      retry: { httpStatuses: [408, 429, 500, 502, 503, 504], maxRetries: 3, retryNetworkErrors: true, honorRetryAfter: true },
    },
  };
}

export const CCC_VIDEO_MODEL_MANIFEST: readonly ProviderModelSelection[] = CCC_VIDEO_MODEL_IDS.map((id): ProviderModelSelection => {
  const h3 = id === CCC_VIDEO_H3_MODEL_ID;
  const hd = id !== 'seedance-2.0-mini' && id !== 'seedance-2.0-fast';
  return {
    id, name: id, provider: 'cccapi', category: 'video', inputModalities: h3 ? ['text', 'image'] : ['text'],
    description: h3 ? 'CCC 视频分组，支持公网参考素材，720p 档输出 768P' : 'CCC 视频分组，文生视频',
    videoCapability: {
      operations: h3 ? ['text-to-video', 'image-to-video', 'video-to-video'] : ['text-to-video'],
      resolutions: hd ? ['480p', '720p', '1080p'] : ['480p', '720p'], defaultResolution: '720p',
      ratios: ['16:9', '9:16'], defaultRatio: '16:9',
      minDuration: 4, maxDuration: 15, defaultDuration: 4,
      durations: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
      supportsKeyframes: h3, allowFrameAndReferenceMix: h3,
      maxImageReferences: h3 ? 9 : 0, maxVideoReferences: h3 ? 3 : 0, maxAudioReferences: h3 ? 3 : 0,
      ...(h3 ? { supportsStandaloneAudio: false } : {}),
      inputConstraints: {
        promptMinCharacters: 1,
        ...(h3 ? {
          referenceVideo: { totalDurationSeconds: { max: 15 } },
          referenceAudio: { totalDurationSeconds: { max: 15 } },
        } : {}),
      },
    },
    executionProfile: { preset: 'custom', protocol: cccVideoProtocol(h3) },
  };
});

export function usesCccVideoProtocol(modelId: string, profile: ModelExecutionProfile | undefined): boolean {
  const protocol = profile?.preset === 'custom' ? profile.protocol : undefined;
  return CCC_VIDEO_MODEL_IDS.some((id) => id === modelId)
    && protocol?.version === 2 && protocol.submit.path === VIDEO_GENERATIONS_PATH
    && protocol.response.taskIdPath === 'request_id' && protocol.poll?.path === VIDEO_STATUS_PATH;
}

export function assertCccVideoReferences(references: readonly MediaReference[]): void {
  const frameRoles = new Set<MediaReference['role']>();
  for (const { kind, role, url } of references) {
    if (role === 'first_frame' || role === 'last_frame') {
      if (kind !== 'image' || frameRoles.has(role)) throw new Error('CCC MiniMax-H3 的首帧和尾帧各只能使用一张图片');
      frameRoles.add(role);
    }
    const source = isRemoteMediaUrl(url) ? new URL(url) : undefined;
    if (source?.protocol !== 'https:' || source.username || source.password || source.hash
      || /(^|\.)(localhost|local)\.?$/i.test(source.hostname) || /^(127\.|\[::1\]$)/.test(source.hostname)) {
      throw new Error('CCC 视频参考素材须使用可公开访问的 HTTPS 地址');
    }
  }
}

export function cccH3VideoVariables(variables: ModelProtocolVariables): ModelProtocolVariables {
  const { firstImage, lastImage, referenceImageUrls } = variables;
  return {
    ...variables,
    inlineReferences: {
      ...(typeof firstImage === 'string' ? { firstFrame: { url: firstImage } } : {}),
      ...(typeof lastImage === 'string' ? { lastFrame: { url: lastImage } } : {}),
      ...(Array.isArray(referenceImageUrls) && referenceImageUrls.length > 0
        ? { images: referenceImageUrls.map((url) => ({ url })) } : {}),
    },
  };
}
