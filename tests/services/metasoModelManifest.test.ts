import { describe, expect, it } from 'vitest';
import type { MediaReference } from '../../src/types/aiTypes';
import {
  assertMetasoBaseUrl,
  assertMetasoVideoInput,
  metasoVideoVariables,
  METASO_BASE_URL,
  METASO_EXTERNAL_URL,
  METASO_H3_IMAGE,
  METASO_H3_VIDEO,
  METASO_HAPPYWAN,
  METASO_IMAGE_REQUEST_BODY_LIMIT,
  METASO_MODEL_MANIFEST,
} from '../../src/services/ai/providers/metasoModelManifest';
import { buildModelProtocolRequest, validateModelExecutionProtocol } from '../../src/services/ai/modelProtocol';
import { assertModelCapabilityProtocol } from '../../src/services/ai/modelCapabilityValidation';
import { assertVideoModelCapability, resolveCanonicalVideoRequest } from '../../src/services/ai/videoRequestResolver';
import { buildCanonicalVideoProtocolVariables } from '../../src/services/ai/generateVideo';

function metasoModel(id: string) {
  const model = METASO_MODEL_MANIFEST.find((item) => item.id === id);
  if (!model?.executionProfile?.protocol) throw new Error(`missing fixture: ${id}`);
  return { ...model, protocol: model.executionProfile.protocol };
}

function ref(kind: MediaReference['kind'], index: number, role: MediaReference['role'] = 'reference'): MediaReference {
  return { kind, role, origin: 'connection', url: `https://media.example/${kind}-${index}` };
}

function video(
  modelId: string,
  references: MediaReference[] = [],
  output: { seedanceResolution?: string; seedanceDuration?: number; seedanceRatio?: string; generateAudio?: boolean } = {},
) {
  return resolveCanonicalVideoRequest({ provider: 'general', model: modelId, prompt: '水面掠过一只纸船', ...output },
    { references, capability: metasoModel(modelId).videoCapability });
}

describe('秘塔内置模型合同', () => {
  it('注册官方开发页的六个视频和一个图像模型，每个协议均可校验', () => {
    expect(METASO_EXTERNAL_URL).toBe('https://metaso.cn/minimax-h3/?s=tauri');
    expect(METASO_MODEL_MANIFEST.map(({ id, category }) => [id, category])).toEqual([
      ['MiniMax-H3', 'video'], ['seedance-2.0-mini', 'video'], ['seedance-2.0-fast', 'video'],
      ['seedance-2.0', 'video'], ['seedance-2.5', 'video'], ['happywan', 'video'], ['MiniMax-H3-Image', 'image'],
    ]);
    for (const model of METASO_MODEL_MANIFEST) {
      expect(model.provider).toBe('metaso');
      expect(() => assertModelCapabilityProtocol(model), model.id).not.toThrow();
      if (model.videoCapability) expect(() => assertVideoModelCapability(model.videoCapability), model.id).not.toThrow();
      expect(validateModelExecutionProtocol(model.executionProfile?.protocol), model.id).toEqual([]);
    }
  });

  it('秘塔内置连接只接受官方 API 地址', () => {
    expect(assertMetasoBaseUrl(METASO_BASE_URL)).toBe(METASO_BASE_URL);
    expect(assertMetasoBaseUrl(`${METASO_BASE_URL}/`)).toBe(METASO_BASE_URL);
    for (const url of [undefined, METASO_EXTERNAL_URL, 'https://metaso.cn.example/api/minimax', `${METASO_BASE_URL}?redirect=1`]) {
      expect(() => assertMetasoBaseUrl(url)).toThrow('官方 API 地址');
    }
  });

  it.each([
    ['seedance-2.0-mini', ['480p', '720p'], 15, 9, 3],
    ['seedance-2.0-fast', ['480p', '720p'], 15, 9, 3],
    ['seedance-2.0', ['480p', '720p', '1080p', '4k'], 15, 9, 3],
    ['seedance-2.5', ['480p', '720p', '1080p'], 30, 30, 10],
  ] as const)('%s 采用秘塔实际分辨率、整秒时长及每类素材上限', (model, resolutions, maxDuration, maxImages, maxClips) => {
    const capability = metasoModel(model).videoCapability;
    expect(capability).toMatchObject({ resolutions, minDuration: 4, maxDuration, maxImageReferences: maxImages,
      maxVideoReferences: maxClips, maxAudioReferences: maxClips, allowFrameAndReferenceMix: false });
    expect(capability?.automaticDurationValue).toBeUndefined();
    expect(capability?.inputConstraints?.referenceVideo?.totalDurationSeconds).toEqual({ max: maxDuration });
  });

  it('只限制 H3 的 2K 时长，480p、512p、768P 和 1080p 可到 30 秒', () => {
    for (const resolution of ['480p', '512p', '768P', '1080p']) {
      expect(() => assertMetasoVideoInput(video(METASO_H3_VIDEO, [], { seedanceResolution: resolution, seedanceDuration: 30 })), resolution)
        .not.toThrow();
    }
    expect(() => assertMetasoVideoInput(video(METASO_H3_VIDEO, [], { seedanceResolution: '2K', seedanceDuration: 16 })))
      .toThrow('4–15 秒的整数');
    expect(() => assertMetasoVideoInput(video('seedance-2.5', [], { seedanceDuration: 4.5 }))).toThrow();
  });

  it('编译 Seedance 首尾帧为自适应比例，发送文件角色及精确分辨率并查询原任务', () => {
    const reference = ref('image', 1, 'first_frame');
    const request = video('seedance-2.0', [reference], { seedanceResolution: '4k', seedanceRatio: '4:3' });
    assertMetasoVideoInput(request);
    const variables = metasoVideoVariables(request, buildCanonicalVideoProtocolVariables(request));
    const { protocol } = metasoModel(request.modelId);
    const built = buildModelProtocolRequest({ apiKey: 'fixture', baseUrl: METASO_BASE_URL, protocol, variables });
    expect(built.url).toBe('https://metaso.cn/api/minimax/v2/video_generation');
    expect(built.renderedBody).toEqual({
      model: 'seedance-2.0', content: [{ type: 'text', text: request.prompt },
        { type: 'image_url', image_url: { url: reference.url }, role: 'first_frame' }],
      resolution: '4k', duration: 4, ratio: 'adaptive',
    });
    expect(protocol).toMatchObject({ response: { taskIdPath: 'task_id' }, poll: {
      path: '/v2/query/video_generation/{{submit.task_id}}', response: { statusPath: 'task.status',
        successValues: ['succeeded'], errorPath: 'task.error.message', result: { urlPath: 'task.content.url' } },
    } });
    const textual = video('seedance-2.0', [], { seedanceRatio: 'adaptive' });
    expect(metasoVideoVariables(textual, {}).aspectRatio).toBe('16:9');
  });

  it('H3 可混合首尾帧和参考图，Seedance 拒绝混合与仅尾帧', () => {
    const last = ref('image', 2, 'last_frame');
    const mixed = [ref('image', 1, 'first_frame'), last, ref('image', 3)];
    expect(() => assertMetasoVideoInput(video(METASO_H3_VIDEO, mixed))).not.toThrow();
    expect(() => assertMetasoVideoInput(video(METASO_H3_VIDEO, [...mixed, ref('video', 4)]))).toThrow('不能与参考视频混用');
    expect(() => video('seedance-2.5', mixed)).toThrow('不允许首/尾帧');
    expect(() => assertMetasoVideoInput(video('seedance-2.5', [last]))).toThrow('尾帧须与首帧配对');
  });

  it('HappyWan 遵循秘塔自己的整秒范围、固定首尾帧比例和嵌套音频控制', () => {
    const last = ref('image', 2, 'last_frame');
    const request = video(METASO_HAPPYWAN, [last], { seedanceDuration: 2, seedanceRatio: '4:3',
      seedanceResolution: '1080p', generateAudio: false });
    expect(() => assertMetasoVideoInput(request)).not.toThrow();
    const variables = metasoVideoVariables(request, buildCanonicalVideoProtocolVariables(request));
    const { protocol, videoCapability } = metasoModel(METASO_HAPPYWAN);
    expect(videoCapability).toMatchObject({ maxDuration: 45, maxImageReferences: 50, maxVideoReferences: 10, maxAudioReferences: 10 });
    const { renderedBody, url } = buildModelProtocolRequest({ apiKey: 'fixture', baseUrl: METASO_BASE_URL, protocol, variables });
    expect(url).toBe('https://metaso.cn/api/minimax/v2/video_generation');
    expect(renderedBody).toEqual({
      model: 'happywan', content: [{ type: 'text', text: request.prompt },
        { type: 'image_url', role: 'last_frame', image_url: { url: last.url } }],
      resolution: '1080p', duration: 2, ratio: '4:3', model_parameters: { generate_audio: false },
    });
    expect(protocol).toMatchObject({ poll: { path: '/v2/query/video_generation/{{submit.task_id}}' } });
    expect(() => assertMetasoVideoInput(video(METASO_HAPPYWAN, [ref('audio', 1)], { seedanceDuration: 45 }))).not.toThrow();
    expect(() => assertMetasoVideoInput(video(METASO_HAPPYWAN, [], { seedanceDuration: 2.5 }))).toThrow();
    expect(() => video(METASO_HAPPYWAN, [last, ref('audio', 1)])).toThrow('不允许首/尾帧');
  });

  it('H3 Image 使用文档像素表、PNG、单任务单图和独立图片查询路径', () => {
    const { imageCapability, protocol } = metasoModel(METASO_H3_IMAGE);
    expect(imageCapability).toMatchObject({ resolutions: ['1K', '2K', '4K'], supportsBatch: false,
      supportsDataUrlReference: true, maxImageReferences: 3, promptMaxCharacters: 2000,
      outputFormats: ['png'], defaultOutputFormat: 'png' });
    expect(imageCapability?.dimensionPresets?.['2K']).toMatchObject({ '21:9': [3136, 1344], '9:16': [1536, 2720] });
    expect(imageCapability?.dimensionPresets?.['4K']['1:3']).toEqual([2368, 7104]);
    expect(protocol).toMatchObject({ submit: { maxBodyBytes: METASO_IMAGE_REQUEST_BODY_LIMIT },
      response: { taskIdPath: 'task_id' }, poll: { path: '/v2/query/image_generation/{{submit.task_id}}',
        response: { statusPath: 'task.status', errorPath: 'task.error_message', result: { urlPath: 'task.content.url' } } } });
    const images = [{ image_url: 'https://cdn.example/reference.png' }];
    const built = buildModelProtocolRequest({ baseUrl: METASO_BASE_URL, apiKey: 'fixture', protocol,
      variables: { model: METASO_H3_IMAGE, prompt: '水彩纸船', size: '3136x1344', imageUrls: images } });
    expect(built.url).toBe('https://metaso.cn/api/minimax/v2/image_generation');
    expect(built.renderedBody).toEqual({ model: METASO_H3_IMAGE, prompt: '水彩纸船', size: '3136x1344', images, output_format: 'png' });
  });
});
