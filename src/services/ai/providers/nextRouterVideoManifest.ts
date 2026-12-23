/** Next Router API 站的专属视频合同，路径和参数按 NextLabs OpenAPI 各型号的 schema。 */
import type { ProviderModelSelection } from '../../../types';
import type { ModelExecutionProfile, NormalizedModelExecutionProtocol, ProtocolJsonValue, VideoModelCapability } from '../../../types/aiTypes';
import { isLocalMediaUrl } from '../../../utils/mediaUrl';
import { comparableProtocol } from '../modelProtocol';
import type { ModelProtocolVariables } from '../modelProtocolTypes';
import type { CanonicalVideoRequest } from '../videoRequestResolver';
import { sandPublicUrl } from './sandVideoContract';

const FLOW = 'flow-omni-1.2-flash';
const GROK = 'grok-imagine-video-1.5';
const MUSE = 'muse-video-2.0';
const KLING = 'kling-4.5-preview';
const HAPPY = 'happywan-prime';
const SEEDANCE_PATH = '/seedance/api/v3/contents/generations/tasks';
const RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'];
const imageOnly = { maxVideoReferences: 0, maxAudioReferences: 0 };
const frameRatio = { keyframe: { ratioFromFirstFrame: true } };
const model = '{{model}}', prompt = '{{prompt}}', duration = '{{duration}}';
const ratio = '{{aspectRatio}}', resolution = '{{resolution}}', audio = '{{generateAudio}}';
const frameFields = [
  { $whenPresent: '{{firstImage}}', $value: { type: 'first_frame', url: '{{firstImage}}' } },
  { $whenPresent: '{{lastImage}}', $value: { type: 'last_frame', url: '{{lastImage}}' } },
];
const mediaKinds = ['image', 'video', 'audio'] as const;
const referenceUrls = { image: '{{referenceImageUrls}}', video: '{{referenceVideoUrls}}', audio: '{{referenceAudioUrls}}' };

interface TaskContract {
  path: string;
  body: ProtocolJsonValue;
  headers?: Record<string, string>;
  taskId?: string;
  queryPath?: string;
  status?: string;
  success?: string;
  failed: string[];
  error?: string;
  result: string;
}

function video(id: string, name: string, description: string, capability: VideoModelCapability, task: TaskContract): ProviderModelSelection {
  const taskId = task.taskId ?? 'id';
  const query = `${task.queryPath ?? task.path}/{{submit.${taskId}}}`;
  const protocol: NormalizedModelExecutionProtocol = {
    version: 2, mode: 'async', auth: { type: 'bearer' },
    submit: { method: 'POST', pathMode: 'origin', path: task.path, bodyEncoding: 'json', body: task.body,
      ...(task.headers ? { headers: task.headers } : {}) },
    response: { type: 'json', taskIdPath: taskId, errorPath: 'error.message' },
    poll: {
      method: 'GET', pathMode: 'origin', path: query, intervalMs: 8_000, maxDurationMs: 3_600_000,
      response: {
        statusPath: task.status ?? 'status', successValues: [task.success ?? 'succeeded'], failureValues: task.failed,
        errorPath: task.error ?? 'error.message',
        result: task.result === 'download'
          ? { mimeType: 'video/mp4', download: { method: 'GET', pathMode: 'origin', path: query + '/content' } }
          : { urlPath: task.result },
      },
    },
  };
  return {
    id, name, description, category: 'video', provider: 'next-router', inputModalities: ['text', 'image'],
    executionProfile: { preset: 'custom', protocol },
    videoCapability: {
      operations: capability.maxVideoReferences === 0 ? ['text-to-video', 'image-to-video']
        : ['text-to-video', 'image-to-video', 'video-to-video'],
      ratios: [...RATIOS], defaultRatio: '16:9', defaultDuration: 5, allowFrameAndReferenceMix: false,
      supportsKeyframes: true, supportsAudio: false, ...structuredClone(capability),
    },
  };
}

function seedance(version: '2.5' | '2.0') {
  const latest = version === '2.5';
  return video(latest ? 'doubao-seedance-2-5-260628' : 'doubao-seedance-2-0-260128', 'Seedance ' + version,
    '支持首尾帧或图像、视频、音频多参考。参考素材须为公网 HTTPS 地址。', {
      resolutions: ['480p', '720p'], defaultResolution: '720p', ratios: [...RATIOS, 'adaptive'],
      inputModeCapabilities: latest ? frameRatio : { keyframe: { defaultRatio: 'adaptive' } },
      minDuration: 4, maxDuration: latest ? 30 : 15, supportsAudio: true,
      maxImageReferences: 9, maxVideoReferences: 1, maxAudioReferences: 1,
      inputConstraints: { referenceVideo: { durationSeconds: { max: 15 } } },
    }, {
      path: SEEDANCE_PATH, body: { model, content: '{{seedanceContent}}', ratio, resolution, duration, generate_audio: audio },
      failed: ['failed', 'expired', 'cancelled'], result: 'content.video_url',
    });
}

export const NEXT_ROUTER_VIDEO_MODELS: readonly ProviderModelSelection[] = [
  seedance('2.5'), seedance('2.0'),
  video(FLOW, 'Gemini Omni 1.2 Flash', '单首帧支持本机图片或公网 HTTPS 地址。平台实际生成时长可能与请求不同。', {
    ...imageOnly, ratios: ['16:9', '9:16'], resolutions: ['720p', '360p'], defaultResolution: '720p',
    minDuration: 3, maxDuration: 15, maxImageReferences: 1,
  }, {
    path: '/v1/videos', body: { model, prompt, size: '{{size}}', seconds: '{{durationText}}', input_reference: '{{firstImage}}' },
    success: 'completed', failed: ['failed', 'cancelled', 'expired'], result: 'download',
  }),
  video(GROK, 'Grok Imagine Video 1.5', '支持首帧或普通参考图，参考图须为公网 HTTPS 地址。', {
    ...imageOnly, ratios: ['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3'], resolutions: ['480p', '720p'],
    defaultResolution: '480p', minDuration: 1, maxDuration: 15, defaultDuration: 6, maxImageReferences: 7,
  }, {
    path: '/v1/videos/generations', taskId: 'request_id', queryPath: '/v1/videos',
    body: { model, prompt, duration, resolution, aspect_ratio: ratio },
    success: 'done', failed: ['failed', 'expired'], result: 'video.url',
  }),
  video(HAPPY, 'HappyWan Prime', '支持首尾帧或图像、视频、音频多参考。参考素材须为公网 HTTPS 地址。', {
    resolutions: ['480P', '720P', '1080P'], defaultResolution: '720P', minDuration: 2, maxDuration: 45,
    ratios: [...RATIOS, 'adaptive'],
    inputModeCapabilities: { text: { ratios: [...RATIOS] }, reference: { ratios: [...RATIOS] }, keyframe: { defaultRatio: 'adaptive' } },
    supportsAudio: true, maxImageReferences: 50, maxVideoReferences: 10, maxAudioReferences: 10,
  }, {
    path: '/ali/api/v1/services/aigc/video-generation/video-synthesis', headers: { 'X-DashScope-Async': 'enable' },
    body: { model, input: { prompt }, parameters: { reference_task_type: 'auto', resolution, ratio, duration, audio } },
    taskId: 'output.task_id', queryPath: '/ali/api/v1/tasks', status: 'output.task_status', success: 'SUCCEEDED',
    failed: ['FAILED', 'CANCELED', 'UNKNOWN'], result: 'output.video_url', error: 'output.message',
  }),
  video('MiniMax-H3', 'MiniMax H3', '支持公网 HTTPS 首尾帧或多参考。参考视频、参考音频分别合计最多 15 秒。', {
    resolutions: ['768P'], defaultResolution: '768P', minDuration: 4, maxDuration: 15, defaultDuration: 6,
    ratios: [...RATIOS, 'adaptive'],
    inputModeCapabilities: { text: { ratios: [...RATIOS] }, keyframe: { defaultRatio: 'adaptive' }, reference: { defaultRatio: 'adaptive' } },
    supportsStandaloneAudio: true, maxImageReferences: 6, maxVideoReferences: 3, maxAudioReferences: 3,
    inputConstraints: { referenceVideo: { totalDurationSeconds: { max: 15 } }, referenceAudio: { totalDurationSeconds: { max: 15 } } },
  }, {
    path: '/hailuo/v2/video_generation', body: { model, content: '{{seedanceContent}}', resolution, duration, ratio },
    taskId: 'task_id', queryPath: '/hailuo/v2/query/video_generation', status: 'task.status', failed: ['failed'],
    result: 'task.content.url', error: 'task.error.message',
  }),
  video(KLING, 'Kling 4.5 Preview', '支持公网 HTTPS 首帧或首尾帧。请将图片指定为首帧或尾帧。', {
    ...imageOnly, ratios: ['adaptive', ...RATIOS], defaultRatio: 'adaptive', resolutions: ['480p', '1080p'],
    defaultResolution: '480p', minDuration: 3, maxDuration: 45, maxImageReferences: 2, inputModeCapabilities: frameRatio,
  }, {
    path: '/klingapi/text-to-video/' + KLING, body: { prompt, settings: { aspect_ratio: ratio, resolution, duration } },
    taskId: 'data.task_id', queryPath: '/klingapi/tasks', status: 'data.status', success: 'SUCCESS',
    failed: ['FAILURE'], result: 'data.url', error: 'data.fail_reason',
  }),
  video(MUSE, 'Muse Video 2.0', '支持最多 4 张本机图片或公网 HTTPS 参考图。', {
    ...imageOnly, minDuration: 4, maxDuration: 30, defaultDuration: 4, supportsKeyframes: false, maxImageReferences: 4,
  }, {
    path: '/v1/videos', body: { model, prompt, aspect_ratio: ratio, seconds: duration, reference_images: '{{referenceImageUrls}}' },
    success: 'completed', failed: ['failed', 'cancelled', 'expired'], result: 'video_url',
  }),
  video('magi-2', 'MAGI-2', '支持公网 HTTPS 参考图 10 张、视频 5 段、音频 5 段。', {
    resolutions: ['1080p'], defaultResolution: '1080p', minDuration: 4, maxDuration: 30, supportsAudio: true,
    supportsKeyframes: false, maxImageReferences: 10, maxVideoReferences: 5, maxAudioReferences: 5, promptMaxCharacters: 15_000,
  }, {
    path: '/miga/v2/generations', body: { model, aspectRatio: ratio, duration, generateAudio: audio,
      parts: [{ type: 'text', text: prompt }, ...mediaKinds.map((kind) => ({
        $forEach: referenceUrls[kind], $value: { type: 'reference_' + kind, [kind]: { url: referenceUrls[kind] } },
      }))] },
    failed: ['failed', 'canceled'], result: 'output.videoUrl',
  }),
];

export function usesNextRouterVideoProtocol(id: string, profile?: ModelExecutionProfile): boolean {
  const known = NEXT_ROUTER_VIDEO_MODELS.find((entry) => entry.id === id);
  if (!known) return false;
  const key = comparableProtocol(profile);
  return !!key && key === comparableProtocol(known.executionProfile);
}

export function supportsNextRouterInlineImages(id: string): boolean {
  return id === FLOW || id === MUSE;
}

/** 可灵的单段结果有两种回包，首次轮询和恢复使用相同的备用字段。 */
export function nextRouterPollOptions(catalogId: string | undefined, modelId: string | undefined) {
  return catalogId === 'next-router' && modelId === KLING ? { resultUrlFallbackPaths: ['data.outputs.0.url'] } : {};
}

/** 仅在内置合同匹配后调整提交副本，保留原始查询合同用于任务恢复。 */
export function nextRouterVideoProfile(request: CanonicalVideoRequest, profile: ModelExecutionProfile): ModelExecutionProfile {
  const { modelId, references, output } = request;
  const { images, all } = references;
  const first = images.filter((item) => item.role === 'first_frame').length;
  const last = images.filter((item) => item.role === 'last_frame').length;
  const hasFrame = first > 0 || last > 0;
  if (!Number.isInteger(output.durationSeconds)) throw new Error('Next Router 视频时长须为整秒');
  if (last && !first && modelId !== HAPPY && modelId !== 'MiniMax-H3') throw new Error('请先指定首帧再使用尾帧');
  if (first > 1 || last > 1) throw new Error('首帧和尾帧各只能使用一张图片');
  if (last && (modelId === FLOW || modelId === GROK)) throw new Error('当前模型不支持尾帧');
  if ((modelId === KLING || modelId === FLOW) && images.length && !first) throw new Error('请将参考图指定为首帧');
  if (!request.prompt.trim() && (!hasFrame || (modelId !== HAPPY && !modelId.startsWith('doubao-seedance-')))) {
    throw new Error('Next Router 当前视频模式需要提示词');
  }
  if (modelId === 'MiniMax-H3' && references.audios.length === all.length && all.length && output.aspectRatio === 'adaptive') {
    throw new Error('MiniMax H3 仅使用参考音频时请选择固定比例');
  }
  for (const { url, kind } of all) {
    if (kind === 'image' && supportsNextRouterInlineImages(modelId) && isLocalMediaUrl(url)) continue;
    if (!sandPublicUrl(url)) throw new Error('Next Router 当前视频模式需要公开 HTTPS 参考素材，不会上传到公共图床');
  }
  const protocol = profile.protocol;
  if (!protocol || !all.length) return profile;
  const submit = { ...protocol.submit };
  if (modelId === KLING) {
    submit.path = '/klingapi/image-to-video/' + KLING;
    submit.body = { settings: { resolution, duration }, contents: [{ type: 'prompt', text: prompt }, ...frameFields] };
  } else if (modelId === GROK) {
    submit.body = { model, prompt, duration, resolution, aspect_ratio: ratio, ...(first ? { image: { url: '{{firstImage}}' } }
      : { reference_images: [{ $forEach: '{{referenceImageUrls}}', $value: { url: '{{referenceImageUrls}}' } }] }) };
  } else if (modelId === HAPPY) {
    const media = hasFrame ? frameFields : mediaKinds.map((kind) => ({
      $forEach: referenceUrls[kind], $value: { type: 'reference_' + kind, url: referenceUrls[kind] },
    }));
    submit.body = { model, input: { prompt, media }, parameters: { reference_task_type: hasFrame ? 'auto' : 'reference', resolution, ratio, duration, audio } };
  } else return profile;
  return { ...profile, protocol: { ...protocol, submit } };
}

export function nextRouterVideoVariables(request: CanonicalVideoRequest, variables: ModelProtocolVariables): ModelProtocolVariables {
  if (request.modelId === FLOW) {
    const dimensions = request.output.resolutionPreset === '360p' ? [640, 360] : [1280, 720];
    if (request.output.aspectRatio === '9:16') dimensions.reverse();
    return { ...variables, size: dimensions.join('x') };
  }
  if (!request.prompt.trim() && Array.isArray(variables.seedanceContent)) {
    return { ...variables, prompt: undefined, seedanceContent: variables.seedanceContent.slice(1) };
  }
  return variables;
}
