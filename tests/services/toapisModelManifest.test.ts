/**
 * toapisModelManifest — 回归测试：ToAPIs 已核对的渠道合同。
 */
import { describe, expect, it } from 'vitest';
import { TOAPIS_MODEL_MANIFEST, TOAPIS_TEXT_MODEL_IDS, assertToapisImageInput, assertToapisVideoInput,
  matchToapisCatalog, resolveToapisImageModelContract, toapisImageReferences, toapisVideoVariables } from '../../src/services/ai/providers/toapisModelManifest';
import { assertConfiguredImageReferences, assertModelCapabilityProtocol, resolveConfiguredImageBackground,
  resolveConfiguredImageParameters, resolveConfiguredImageQuality } from '../../src/services/ai/modelCapabilityValidation';
import { buildModelProtocolRequest, previewModelProtocolResponse, validateModelExecutionProtocol } from '../../src/services/ai/modelProtocol';
import { findUnusedReferenceVariables } from '../../src/services/ai/modelProtocolRuntime';
import { buildCanonicalVideoProtocolVariables } from '../../src/services/ai/generateVideo';
import { assertVideoModelCapability, resolveCanonicalVideoRequest } from '../../src/services/ai/videoRequestResolver';
import type { MediaReference, ModelProtocolRequestTemplate, ProtocolJsonValue } from '../../src/types/aiTypes';

function model(id: string) {
  const value = TOAPIS_MODEL_MANIFEST.find((item) => item.id === id);
  if (!value?.executionProfile) throw new Error(`missing fixture: ${id}`);
  return value;
}
function video(id: string, references: MediaReference[], duration?: number) {
  return resolveCanonicalVideoRequest({ model: id, provider: 'general', prompt: '图片1参考造型，视频1参考运动', seedanceDuration: duration }, {
    capability: model(id).videoCapability, references,
  });
}
function ref(kind: MediaReference['kind'], number: number, role: MediaReference['role'] = 'reference'): MediaReference {
  return { kind, role, origin: 'connection', url: `https://cdn.example/${kind}-${number}` };
}

describe('ToAPIs 已核对的渠道合同', () => {

  it('账号清单只返回本站已适配的文本与媒体型号', () => {
    const ids = ['gpt-6.3-astra', 'gpt-6.3-astra-official', 'grok-image', 'seedance-2-6', 'unknown'];
    const selected = matchToapisCatalog(ids.map((id) => ({ id, name: id, provider: 'site', category: 'text' as const })));
    expect(selected.map(({ id }) => id)).toEqual(ids.slice(0, 4));
    expect(selected.map(({ category }) => category)).toEqual(['text', 'text', 'image', 'video']);
    expect(selected.every(({ provider }) => provider === 'site')).toBe(true);
  });

  it.each([
    ['muse-image-2', '2K', 10, { size: '1:1' }], ['grok-image', '1k', 5, { aspect_ratio: '1:1' }],
  ] as const)('%s 只发一个结果，保留参考图列表和精确尺寸字段', (id, imageSize, limit, ratio) => {
    const imageUrls = [ref('image', 1).url];
    const built = buildModelProtocolRequest({ baseUrl: 'https://api.toapis.cn/v1', apiKey: 'fixture',
      protocol: model(id).executionProfile!.protocol!,
      variables: { model: id, prompt: '图片', aspectRatio: '1:1', imageSize, imageUrls, imageQuality: 'medium', n: 1 } });
    expect(built.url).toBe('https://api.toapis.cn/v1/images/generations');
    expect(built.renderedBody).toEqual({ model: id, prompt: '图片', resolution: imageSize, n: 1, image_urls: imageUrls, ...ratio });
    expect(() => assertConfiguredImageReferences(model(id).imageCapability!, limit + 1)).toThrow();
  });

  it('各视频渠道分开发送首尾帧、普通参考与音频', () => {
    const first = ref('image', 1, 'first_frame');
    const last = ref('image', 2, 'last_frame');
    const image = ref('image', 3);
    const audio = ref('audio', 1);
    const clip = ref('video', 1);
    const build = (id: string, references: MediaReference[]) => {
      const request = video(id, references);
      assertToapisVideoInput(request);
      const protocol = model(id).executionProfile!.protocol!;
      const variables = toapisVideoVariables(request, buildCanonicalVideoProtocolVariables(request));
      expect(findUnusedReferenceVariables(JSON.stringify(protocol), variables), id).toEqual([]);
      const built = buildModelProtocolRequest({ baseUrl: 'https://api.toapis.com/v1', apiKey: 'fixture', protocol, variables });
      expect(built.url).toBe('https://api.toapis.com/v1/videos/generations');
      expect(built.renderedBody).toMatchObject({ model: id });
      return built.renderedBody;
    };
    expect(build('seedance-2-6', [audio])).toMatchObject({
      resolution: '720p', duration: 5, audio_with_roles: [{ url: audio.url, role: 'reference_audio' }],
    });
    expect(build('seedance-2-6', [first])).toMatchObject({ aspect_ratio: 'adaptive' });
    expect(build('seedance-2-ext', [image])).toMatchObject({ reference_images: [image.url], resolution: '720p' });
    expect(build('wan3.0-video-prime', [image])).not.toHaveProperty('image_with_roles');
    expect(build('wan3.0-video-prime', [image])).toMatchObject({ reference_images: [image.url] });
    const kling = build('kling-4.5-preview', [first, last]);
    expect(kling).toMatchObject({ resolution: '1080p', duration: 5, image_with_roles: [
      { url: first.url, role: 'first_frame' }, { url: last.url, role: 'last_frame' },
    ] });
    expect(kling).not.toHaveProperty('aspect_ratio');
    expect(build('grok-imagine-video-1.5-official', [first])).toMatchObject({ image: first.url, duration: 8 });
    expect(build('grok-imagine-video-official', [image])).toMatchObject({ reference_images: [image.url] });
    expect(build('grok-imagine-video-official', [first, image])).toMatchObject({
      image: first.url, reference_images: [image.url],
    });
    expect(build('muse-video-2', [first, last])).toMatchObject({ first_frame_image: first.url, last_frame_image: last.url, duration: 10 });
    expect(build('pixverse-v7', [first])).not.toHaveProperty('aspect_ratio');
    expect(build('pixverse-v7', [image, clip, audio])).toMatchObject({
      image_references: [{ url: image.url }], video_references: [{ url: clip.url }], audio_references: [{ url: audio.url }],
    });
    expect(() => build('grok-imagine-video-1.5-official', [])).toThrow();
    expect(() => build('kling-4.5-preview', [image])).toThrow();
    expect(() => build('seedance-2-ext', [first])).toThrow();
    expect(() => build('pixverse-v7', [first, image])).toThrow();
    expect(() => build('pixverse-v7', [audio])).toThrow();
    const references = Array.from({ length: 8 }, (_, index) => ref('image', index + 3));
    expect(build('muse-video-2', [first, last, ...references])).toMatchObject({
      image_urls: references.map(({ url }) => url),
    });
    expect(() => build('muse-video-2', [first, last, ...references, clip])).toThrow('10');
  });

  it('Kling 4.0 保留尾帧并省略关键帧比例，Flash 不接受尾帧或 1080p', () => {
    const tail = ref('image', 1, 'last_frame');
    const request = video('kling-4.0', [tail]);
    expect(() => assertToapisVideoInput(request)).not.toThrow();
    const { renderedBody } = buildModelProtocolRequest({ baseUrl: 'https://api.toapis.com/v1', apiKey: 'fixture',
      variables: toapisVideoVariables(request, buildCanonicalVideoProtocolVariables(request)),
      protocol: model('kling-4.0').executionProfile!.protocol! });
    expect(renderedBody).toMatchObject({ image_with_roles: [{ url: tail.url, role: 'last_frame' }] });
    expect(renderedBody).not.toHaveProperty('aspect_ratio');
    expect(renderedBody).not.toHaveProperty('image_urls');
    expect(() => assertToapisVideoInput(video('kling-4.0-flash', [tail]))).toThrow('尾帧');
    expect(model('kling-4.0-flash').videoCapability?.resolutions).toEqual(['720p']);
  });

  it('H3 Image 与 Grok Image 2.0 使用 ToAPIs 各自的档位和字段', () => {
    const variables = { prompt: 'test', model: '', aspectRatio: '16:9', imageSize: '4K', imageQuality: 'medium', n: 3 };
    const build = (id: string, override = {}) => buildModelProtocolRequest({ baseUrl: 'https://api.toapis.com/v1', apiKey: 'fixture',
      variables: { ...variables, ...override, model: id }, protocol: model(id).executionProfile!.protocol! }).renderedBody;
    expect(build('minimax-h3-image')).toEqual({ model: 'minimax-h3-image', prompt: 'test', n: 3, resolution: '4K', aspect_ratio: '16:9' });
    expect(build('grok-image-2.0', { imageSize: '1k' })).toEqual({
      model: 'grok-image-2.0', prompt: 'test', n: 1, resolution: '1k', aspect_ratio: '16:9', quality: 'medium',
    });
  });

  it('可灵 4.0 标准图支持批量，网页长图只提交文档支持的字段', () => {
    const options = { baseUrl: 'https://api.toapis.com/v1', apiKey: 'fixture' };
    const variables = { model: 'kling-image-4.0', prompt: 'Illustration',
      aspectRatio: '21:9', n: 3, imageSize: '4K', imageUrls: ['https://cdn.example/reference.png'] };
    const regular = buildModelProtocolRequest({ ...options, variables, protocol: model(variables.model).executionProfile!.protocol! });
    expect(regular.renderedBody).toEqual({ model: 'kling-image-4.0', prompt: 'Illustration', n: 3,
      aspect_ratio: '21:9', resolution: '4K', image_urls: variables.imageUrls });
    const longer = buildModelProtocolRequest({ ...options, variables: { ...variables, model: 'kling-image-4.0-long', imageSize: '1K' },
      protocol: model('kling-image-4.0-long').executionProfile!.protocol! });
    expect(longer.renderedBody).toEqual({ model: 'kling-image-4.0-long', prompt: 'Illustration', n: 1, skill: 'webpage', resolution: '1K' });
  });

  it('MAGI-2 按实际素材明确区分文生、首尾帧和多模态模式', () => {
    const first = ref('image', 1, 'first_frame');
    const last = ref('image', 2, 'last_frame');
    const ordinary = ref('image', 3);
    const audio = ref('audio', 4);
    const submit = (references: MediaReference[]) => {
      const request = video('magi-2', references, 5);
      assertToapisVideoInput(request);
      return buildModelProtocolRequest({ baseUrl: 'https://api.toapis.com/v1', apiKey: 'fixture',
        variables: toapisVideoVariables(request, buildCanonicalVideoProtocolVariables(request)),
        protocol: model('magi-2').executionProfile!.protocol! }).renderedBody;
    };
    expect(submit([])).toMatchObject({ video_generation_mode: 'text_to_video' });
    expect(submit([first, last])).toMatchObject({ video_generation_mode: 'first_frame_image_to_video',
      image_urls: [first.url], last_frame_url: last.url });
    expect(submit([ordinary, audio])).toMatchObject({ video_generation_mode: 'reference_to_video',
      image_urls: [ordinary.url], audio_urls: [audio.url] });
  });

  it.each(['happywan', 'happywan-prime'])('%s 保留单尾帧、比例、音频及独立查询端点', (id) => {
    const tail = ref('image', 1, 'last_frame');
    const request = video(id, [tail], 45);
    expect(() => assertToapisVideoInput(request)).not.toThrow();
    const protocol = model(id).executionProfile!.protocol!;
    const variables = toapisVideoVariables(request, buildCanonicalVideoProtocolVariables(request));
    const built = buildModelProtocolRequest({ baseUrl: 'https://api.toapis.com/v1', apiKey: 'fixture', protocol, variables });
    expect(built.url).toBe('https://api.toapis.com/v1/videos/generations');
    expect(built.renderedBody).toMatchObject({ model: id, ratio: 'adaptive', duration: 45, reference_task_type: 'auto',
      resolution: '720p', image_with_roles: [{ url: tail.url, role: 'last_frame' }] });
    expect(built.renderedBody).not.toHaveProperty('aspect_ratio');
    expect(protocol.poll?.path).toBe('/videos/generations/{{submit.id}}');
  });

  it.each(['gemini-nano-banana-3', 'gemini-nano-banana-3-official'])('%s 使用所选渠道独立的清晰度字段', (id) => {
    const value = model(id);
    expect(value.imageCapability?.resolutions).toEqual(['1K', '2K', '4K', '8K']);
    const protocol = value.executionProfile!.protocol!;
    const imageUrls = toapisImageReferences(id, ['https://cdn.example/reference.png']);
    const request = buildModelProtocolRequest({ baseUrl: 'https://api.toapis.com/v1', apiKey: 'fixture',
      protocol, variables: { model: id, prompt: 'photo', imageSize: '8K', aspectRatio: '1:4', imageUrls } });
    expect(request.url).toBe('https://api.toapis.com/v1/images/generations');
    expect(request.renderedBody).toEqual({ model: id, prompt: 'photo', size: '1:4', n: 1, image_urls: imageUrls,
      ...(id.endsWith('-official') ? { quality: '8K' } : { metadata: { resolution: '8K' } }) });
    expect(protocol.poll?.path).toBe('/images/generations/{{submit.id}}');
  });

  it('保留原有文本顺序并同步官方普通对话候选，以远端实际返回的精确 ID 决定可用性', () => {
    expect(TOAPIS_TEXT_MODEL_IDS.slice(0, 9)).toEqual(['gemini-3.8-flash', 'gemini-4-argon', 'qwen3.8-flash', 'deepseek-v4.1-flash',
      'gpt-6.1-sol', 'grok-4.7', 'qwen3.8-27b', 'claude-opus-5-5', 'glm-5.3-flash']);
    expect(new Set(TOAPIS_TEXT_MODEL_IDS).size).toBe(110);
    const result = matchToapisCatalog(['gpt-6.1-sol', 'gpt-5.6-sol', 'gpt-6.2-sol', 'gemini-4-carbon',
      'gpt-5.3-codex-official', 'MiniMax-H3', 'suno', 'unknown-video'].map((id) => ({
      id, name: id, provider: 'toapis-user', category: 'text',
    })));
    expect(result.map((item) => [item.id, item.category])).toEqual([
      ['gpt-6.1-sol', 'text'], ['gpt-5.6-sol', 'text'], ['gpt-6.2-sol', 'text'], ['gemini-4-carbon', 'text'],
      ['MiniMax-H3', 'video'], ['suno', 'audio'],
    ]);
    expect(result.every((item) => item.provider === 'toapis-user')).toBe(true);
    expect(result.find((item) => item.id === 'qwen3.8-27b')).toBeUndefined();
  });

  it('按 ToAPIs 渠道合同声明标准 GPT 2.6、H3、Seedance Flash 和 Omni 1.2', () => {
    expect(model('gpt-image-2.6-flare').imageCapability).toMatchObject({ qualities: ['high'], maxImageReferences: 10 });
    expect(model('gpt-image-2.6-sunburst').executionProfile?.protocol?.submit.body).toMatchObject({
      reference_images: '{{imageUrls}}', quality: 'high',
    });
    expect(model('doubao-seedream-5-5').executionProfile?.protocol?.submit.body).toMatchObject({
      aspect_ratio: '{{aspectRatio}}', resolution: '{{imageSize}}',
    });
    for (const id of ['MiniMax-H3-Highspeed', 'MiniMax-H3-Lite']) {
      expect(model(id).videoCapability).toMatchObject({ resolutions: ['480P', '768P'], minDuration: 4, maxDuration: 15 });
      expect(model(id).executionProfile?.protocol?.submit.body).toMatchObject({ image_with_roles: '{{imageWithRoles}}' });
    }
    expect(model('seedance-2-5-flash').videoCapability).toMatchObject({
      resolutions: ['480p', '720p'], maxImageReferences: 10, maxVideoReferences: 5, maxAudioReferences: 5,
    });
    expect(model('gemini-omni-1.2-flash-preview').executionProfile?.protocol).toMatchObject({
      submit: { path: '/videos/generations', body: { first_image_url: '{{firstImage}}', last_image_url: '{{lastImage}}' } },
      poll: { path: '/videos/generations/{{submit.id}}', response: { result: { urlPath: 'result.data.*.url' } } },
    });
  });

  it('每个内置媒体合同都可解析，动态选项必须有请求映射，不混入官方音频开关', () => {
    for (const item of TOAPIS_MODEL_MANIFEST) {
      if (item.videoCapability) expect(() => assertVideoModelCapability(item.videoCapability!), item.id).not.toThrow();
      expect(() => assertModelCapabilityProtocol(item), item.id).not.toThrow();
      const protocol = item.executionProfile?.protocol;
      if (protocol) expect(validateModelExecutionProtocol(protocol), item.id).toEqual([]);
    }
    expect(model('MiniMax-H3').videoCapability?.supportsAudio).toBeUndefined();
    expect(model('MiniMax-H3-Max').videoCapability).toMatchObject({ resolutions: ['480P', '768P'], minDuration: 5 });
    expect(model('gemini-3.1-flash-image-official').imageCapability?.resolutions).not.toContain('0.5K');
  });

  it('共用型号基线后仍保留每个 Seedance/H3 SKU 的渠道范围，不增加官方默认能力', () => {
    const ratios = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9', 'adaptive'];
    for (const id of ['seedance-2', 'seedance-2-fast', 'seedance-2-mini', 'seedance-2-5', 'MiniMax-H3', 'MiniMax-H3-Max']) {
      const capability = model(id).videoCapability!;
      expect(capability.ratios, id).toEqual(ratios);
      expect(capability.inputModeCapabilities, id).toEqual({
        text: { ratios: ratios.filter((ratio) => ratio !== 'adaptive'), defaultRatio: '16:9' },
        keyframe: { ratios: ['adaptive'], defaultRatio: 'adaptive' },
      });
      expect(capability.operationCapabilities, id).toBeUndefined();
      expect(capability.inputConstraints, id).toBeUndefined();
      expect(capability.defaultRatio, id).toBe('16:9');
    }
    expect(model('seedance-2').videoCapability?.resolutions).toEqual(['480p', '720p', '1080p', '4k']);
    expect(model('seedance-2-fast').videoCapability?.resolutions).toEqual(['480p', '720p']);
    for (const id of ['seedance-2', 'seedance-2-fast']) {
      expect(model(id).videoCapability?.maxVideoReferences, id).toBeUndefined();
      expect(model(id).videoCapability?.maxAudioReferences, id).toBeUndefined();
      expect(model(id).videoCapability?.automaticDurationValue, id).toBe(-1);
    }
    expect(model('seedance-2-mini').videoCapability?.automaticDurationValue).toBeUndefined();
    expect(model('seedance-2-mini').videoCapability?.maxVideoReferences).toBe(3);
    const extension = model('seedance-2-fast-ext').videoCapability!;
    expect(extension).toMatchObject({ operations: ['text-to-video', 'image-to-video'], durations: [5, 10, 15],
      maxVideoReferences: 0, maxAudioReferences: 0 });
    for (const field of ['minDuration', 'maxDuration', 'automaticDurationValue', 'supportsAudio', 'inputModeCapabilities'] as const) {
      expect(extension[field], field).toBeUndefined();
    }
    const longer = model('seedance-2.5-ext').videoCapability!;
    expect(longer).toMatchObject({ resolutions: ['720p'], minDuration: 10, maxDuration: 30, defaultDuration: 10,
      supportsStandaloneAudio: false, maxImageReferences: 30, maxVideoReferences: 10, maxAudioReferences: 10 });
    expect(longer.automaticDurationValue).toBeUndefined();
    expect(longer.supportsAudio).toBeUndefined();
    expect(longer.inputModeCapabilities).toBeUndefined();
    expect(model('MiniMax-H3').videoCapability?.resolutions).toEqual(['768p', '2K']);
    expect(model('MiniMax-H3-Max-Turbo').videoCapability?.supportsStandaloneAudio).toBeUndefined();
  });

  it('GPT/Nano/Seedream 只复用型号基线，不新增像素表、枚举或渠道未公布的选项', () => {
    for (const id of ['gpt-image-2', 'gpt-image-2-official', 'gpt-image-2.5-sunburst', 'gpt-image-2.6-sunburst-official',
      'gemini-nano-banana-2.1', 'gemini-3-pro-image-preview', 'gemini-2.5-flash-image-official',
      'doubao-seedream-4-0', 'doubao-seedream-4-5', 'doubao-seedream-5-0', 'doubao-seedream-5-0-pro']) {
      expect(model(id).imageCapability?.dimensionPresets, id).toBeUndefined();
      expect(model(id).imageCapability?.supportsDataUrlReference, id).toBe(false);
      expect(model(id).imageCapability?.defaultRatio, id).toBe('1:1');
    }
    expect(model('gemini-2.5-flash-image-official').imageCapability?.resolutions).toBeUndefined();
    expect(model('gemini-3-pro-image-preview').imageCapability?.maxImageReferences).toBe(6);
    expect(model('gemini-3-pro-image-official').imageCapability?.maxImageReferences).toBe(14);
    expect(model('doubao-seedream-5-0').imageCapability?.resolutions).toEqual(['2K', '3K']);
    expect(model('doubao-seedream-5-0-pro').imageCapability).toMatchObject({
      resolutions: ['1K', '2K'], defaultResolution: '1K', supportsBatch: true, maxBatchCount: 8,
    });
    expect(model('gpt-image-2.5-sunburst').imageCapability?.maxImageReferences).toBeUndefined();
    expect(model('gpt-image-2').imageCapability?.qualities).toBeUndefined();
    expect(model('gpt-image-2').imageCapability?.backgrounds).toBeUndefined();
  });

  it('Seedance 2.5 完整发送图片/视频/音频，保留每个参考素材编号和角色', () => {
    const request = video('seedance-2-5', [ref('image', 1), ref('image', 2),
      ref('video', 1), ref('video', 2), ref('audio', 1, 'reference_audio'), ref('audio', 2, 'reference_audio')]);
    assertToapisVideoInput(request);
    const variables = toapisVideoVariables(request, buildCanonicalVideoProtocolVariables(request));
    const protocol = model(request.modelId).executionProfile!.protocol!;
    expect(findUnusedReferenceVariables(JSON.stringify(protocol), variables)).toEqual([]);
    const built = buildModelProtocolRequest({ protocol, baseUrl: 'https://toapis.cn/v1', apiKey: 'fixture', variables });
    expect(built.url).toBe('https://toapis.cn/v1/videos/generations');
    expect(built.renderedBody).toMatchObject({
      duration: 5, aspect_ratio: '16:9', resolution: '720p',
      image_with_roles: [{ url: 'https://cdn.example/image-1', role: 'reference_image' }, { url: 'https://cdn.example/image-2', role: 'reference_image' }],
      video_with_roles: [{ url: 'https://cdn.example/video-1', role: 'reference_video' }, { url: 'https://cdn.example/video-2', role: 'reference_video' }],
      audio_with_roles: [{ url: 'https://cdn.example/audio-1', role: 'reference_audio' }, { url: 'https://cdn.example/audio-2', role: 'reference_audio' }],
    });
  });

  it('Veo 官方的普通参考图不会冒充首帧，Wan 的普通参考图不会混入帧数组', () => {
    for (const id of ['Veo3.1-quality-official', 'wan3.0-video']) {
      const request = video(id, [ref('image', 1)]);
      const variables = toapisVideoVariables(request, buildCanonicalVideoProtocolVariables(request));
      const protocol = model(id).executionProfile!.protocol!;
      expect(findUnusedReferenceVariables(JSON.stringify(protocol), variables), id).toEqual([]);
      const built = buildModelProtocolRequest({ protocol, baseUrl: 'https://toapis.com/v1', apiKey: 'fixture', variables });
      if (id === 'wan3.0-video') expect(built.renderedBody).toMatchObject({ reference_images: ['https://cdn.example/image-1'] });
      else expect(built.renderedBody).toMatchObject({ image_urls: [], metadata: { referenceImages: ['https://cdn.example/image-1'] } });
    }
  });

  it('严格区分 GPT 普通版比例、VIP 像素和 Gemini VIP 对象参考图', () => {
    for (const [id, expected] of [
      ['gpt-image-2.5-sunburst', { size: '16:9', resolution: '2K' }],
      ['gpt-image-2.5-sunburst-vip', { size: '2048x1152' }],
    ] as const) {
      const built = buildModelProtocolRequest({ protocol: model(id).executionProfile!.protocol!, baseUrl: 'https://toapis.cn/v1', apiKey: 'fixture',
        variables: { model: id, prompt: 'test', n: 1, aspectRatio: '16:9', size: '2048x1152', imageSize: '2K' } });
      expect(built.renderedBody).toMatchObject(expected);
      if (id.endsWith('-vip')) expect(built.renderedBody).not.toHaveProperty('resolution');
    }
    const id = 'gemini-3-pro-image-preview-vip';
    const variables = { model: id, prompt: 'edit', n: 1, imageUrls: toapisImageReferences(id, ['https://cdn.example/a', 'https://cdn.example/b']) };
    const protocol = model(id).executionProfile!.protocol!;
    expect(findUnusedReferenceVariables(JSON.stringify(protocol), variables)).toEqual([]);
    expect(buildModelProtocolRequest({ protocol, baseUrl: 'https://toapis.cn/v1', apiKey: 'fixture', variables }).renderedBody)
      .toMatchObject({ image_urls: [{ url: 'https://cdn.example/a' }, { url: 'https://cdn.example/b' }] });
  });

  it.each([
    ['gpt-image-2', undefined, undefined],
    ['gpt-image-2-vip', ['low', 'medium', 'high'], 'medium'],
    ['gpt-image-2-official', ['low', 'medium', 'high'], 'high'],
    ['gpt-image-2.5-flare', ['high'], 'high'],
    ['gpt-image-2.5-sunburst', ['high'], 'high'],
    ['gpt-image-2.5-flare-vip', ['auto', 'low', 'medium', 'high', 'xhigh', 'max'], 'high'],
    ['gpt-image-2.5-sunburst-official', ['auto', 'low', 'medium', 'high', 'xhigh', 'max'], 'high'],
  ])('%s 的质量取值不会从同名渠道推断', (id, qualities, defaultQuality) => {
    expect(model(id as string).imageCapability?.qualities).toEqual(qualities);
    expect(model(id as string).imageCapability?.defaultQuality).toBe(defaultQuality);
  });

  it('可调质量进入请求而普通 GPT 2.5 继续固定 high', () => {
    for (const [id, imageQuality, expected] of [
      ['gpt-image-2-vip', 'low', 'low'],
      ['gpt-image-2.5-sunburst-vip', 'max', 'max'],
      ['gpt-image-2.5-sunburst', 'low', 'high'],
    ]) {
      const request = buildModelProtocolRequest({ protocol: model(id).executionProfile!.protocol!,
        baseUrl: 'https://toapis.cn/v1', apiKey: 'fixture', variables: {
          model: id, prompt: 'test', imageQuality, imageSize: '2K', aspectRatio: '16:9', size: '2048x1152', n: 1,
        } });
      expect(request.renderedBody).toMatchObject({ quality: expected });
    }
  });

  it.each(['gpt-image-2.6-flare-official', 'gpt-image-2.6-sunburst-official'])(
    '%s 使用独立的普通 PNG 合同，当前站点和输入顺序保持不变', (id) => {
      const current = model(id);
      expect(current.imageCapability).toMatchObject({ resolutions: ['1k', '2k', '4k'], defaultResolution: '1k',
        ratios: ['auto', '1:1', '3:2', '2:3', '16:9', '9:16'],
        qualities: ['auto', 'low', 'medium', 'high', 'xhigh', 'max'], defaultQuality: 'medium',
        backgrounds: ['auto', 'opaque', 'transparent'], supportsBatch: true, maxBatchCount: 4,
        supportsImageReference: true, maxImageReferences: 16, supportsDataUrlReference: false });
      expect(current.imageCapability?.dimensionPresets).toBeUndefined();
      const references = Array.from({ length: 16 }, (_, index) => `https://cdn.example/ref-${index}.png`);
      const protocol = current.executionProfile!.protocol!;
      const variables = { model: id, prompt: 'retain the subject', n: 4, aspectRatio: '9:16', imageSize: '2k',
        imageQuality: 'max', imageBackground: 'transparent', imageUrls: toapisImageReferences(id, references) };
      expect(findUnusedReferenceVariables(JSON.stringify(protocol), variables)).toEqual([]);
      for (const baseUrl of ['https://toapis.cn/v1', 'https://toapis.com/v1']) {
        const built = buildModelProtocolRequest({ protocol, baseUrl, apiKey: 'fixture-key', variables });
        expect(built.url).toBe(`${baseUrl}/images/generations`);
        expect(built.renderedBody).toEqual({ model: id, prompt: 'retain the subject', n: 4, size: '9:16',
          resolution: '2k', quality: 'max', background: 'transparent', image_urls: references, output_format: 'png' });
      }
      expect(protocol).toMatchObject({ mode: 'async', response: { taskIdPath: 'id' }, poll: {
        path: '/images/generations/{{submit.id}}', maxDurationMs: 3_600_000,
        response: { statusPath: 'status', successValues: ['completed'], failureValues: ['failed', 'cancelled'],
          result: { urlPath: 'result.data.*.url' } },
      } });
    },
  );

  it.each(['gpt-image-2.6-flare-official', 'gpt-image-2.6-sunburst-official'])(
    '%s 的默认质量、枚举、单次四张及参考上限在提交前校验', (id) => {
      const current = model(id);
      const capability = current.imageCapability!;
      const defaults = resolveConfiguredImageParameters(capability, { count: 1 });
      expect(defaults).toEqual({ imageSize: '1k', aspectRatio: '1:1', imageQuality: 'medium' });
      const request = (imageQuality: string, imageBackground?: string) => buildModelProtocolRequest({
        protocol: current.executionProfile!.protocol!, baseUrl: 'https://toapis.cn/v1', apiKey: 'fixture', variables: {
          model: id, prompt: 'test', n: 1, ...defaults, imageQuality, imageBackground,
        } }).renderedBody;
      expect(request(defaults.imageQuality!)).toEqual({ model: id, prompt: 'test', n: 1, size: '1:1',
        resolution: '1k', quality: 'medium', output_format: 'png' });
      for (const quality of capability.qualities!) {
        expect(request(resolveConfiguredImageQuality(capability, quality)!)).toMatchObject({ quality });
      }
      for (const background of capability.backgrounds!) {
        expect(request('medium', resolveConfiguredImageBackground(capability, background))).toMatchObject({ background, output_format: 'png' });
      }
      expect(resolveConfiguredImageParameters(capability, { imageSize: '4K', aspectRatio: 'auto', count: 4 }))
        .toMatchObject({ imageSize: '4k', aspectRatio: 'auto' });
      expect(() => resolveConfiguredImageParameters(capability, { count: 5 })).toThrow('最多生成 4');
      expect(() => resolveConfiguredImageParameters(capability, { imageSize: '8k', count: 1 })).toThrow('分辨率');
      expect(() => resolveConfiguredImageParameters(capability, { aspectRatio: '21:9', count: 1 })).toThrow('比例');
      expect(() => resolveConfiguredImageQuality(capability, 'ultra')).toThrow('质量');
      expect(() => resolveConfiguredImageBackground(capability, 'green')).toThrow('背景');
      expect(() => assertConfiguredImageReferences(capability, 16)).not.toThrow();
      expect(() => assertConfiguredImageReferences(capability, 17)).toThrow('最多支持 16');
    },
  );

  it('2.6 接受已公布的标准版与 official 精确 ID，认证目录仍决定是否可选', () => {
    const result = matchToapisCatalog(['gpt-image-2.6-flare-official', 'gpt-image-2.6-sunburst-official',
      'gpt-image-2.6-official', 'gpt-image-2.6-flare', 'gpt-image-2.6-sunburst'].map((id) => ({
      id, name: id, provider: 'my-toapis', category: 'text',
    })));
    expect(result.map((item) => [item.id, item.category, item.provider])).toEqual([
      ['gpt-image-2.6-flare-official', 'image', 'my-toapis'],
      ['gpt-image-2.6-sunburst-official', 'image', 'my-toapis'],
      ['gpt-image-2.6-flare', 'image', 'my-toapis'],
      ['gpt-image-2.6-sunburst', 'image', 'my-toapis'],
    ]);
  });

  it('2.6 用户修改过的路径或删掉质量／背景时不套用 2.5 旧协议升级', () => {
    const current = model('gpt-image-2.6-sunburst-official');
    for (const change of ['path', 'background', 'quality']) {
      const profile = structuredClone(current.executionProfile!);
      if (change === 'path') profile.protocol!.submit.path = '/custom/images';
      else delete (profile.protocol!.submit.body as Record<string, ProtocolJsonValue>)[change];
      const saved = JSON.stringify(profile);
      const resolved = resolveToapisImageModelContract(current.id, profile, {
        qualities: ['medium', 'high'], defaultQuality: 'high', backgrounds: ['opaque'],
      });
      expect(resolved.executionProfile).toBe(profile);
      expect(JSON.stringify(profile)).toBe(saved);
      if (change === 'quality') expect(resolved.imageCapability?.qualities).toBeUndefined();
      else expect(resolved.imageCapability?.qualities).toEqual(['medium', 'high']);
      if (change === 'background') expect(resolved.imageCapability?.backgrounds).toBeUndefined();
      else expect(resolved.imageCapability?.backgrounds).toEqual(['opaque']);
    }
  });

  it('只升级完整旧内置合同，保留持久化对象和用户自定义协议', () => {
    const current = model('gpt-image-2.5-sunburst-vip');
    const previous = structuredClone(current.executionProfile!);
    (previous.protocol!.submit.body as Record<string, ProtocolJsonValue>).quality = 'high';
    delete (previous.protocol!.submit.body as Record<string, ProtocolJsonValue>).background;
    const saved = JSON.stringify(previous);
    const resolved = resolveToapisImageModelContract(current.id, previous, { resolutions: ['2K'] });
    expect(resolved.executionProfile).toEqual(current.executionProfile);
    expect(resolved.imageCapability).toMatchObject({ resolutions: ['2K'],
      qualities: ['auto', 'low', 'medium', 'high', 'xhigh', 'max'], defaultQuality: 'high' });
    expect(JSON.stringify(previous)).toBe(saved);
    previous.protocol!.submit.path = '/custom/images/generations';
    const customized = resolveToapisImageModelContract(current.id, previous, { qualities: ['low', 'high'], defaultQuality: 'low' });
    expect(customized.executionProfile).toBe(previous);
    expect(customized.imageCapability).toMatchObject({ qualities: ['high'], defaultQuality: 'high' });
  });

  it('旧内置 GPT 2 VIP 无质量字段也精确升级，缺少查询字段的自定义协议保持原样', () => {
    const current = model('gpt-image-2-vip');
    const previous = structuredClone(current.executionProfile!);
    delete (previous.protocol!.submit.body as Record<string, ProtocolJsonValue>).quality;
    expect(resolveToapisImageModelContract(current.id, previous).executionProfile).toEqual(current.executionProfile);
    delete previous.protocol!.poll!.retry;
    const customized = resolveToapisImageModelContract(current.id, previous, { qualities: ['low', 'high'] });
    expect(customized.executionProfile).toBe(previous);
    expect(customized.imageCapability?.qualities).toBeUndefined();
  });

  it('用户自定义动态质量保留显式声明，不注入目录默认或更宽的选项', () => {
    const profile = structuredClone(model('gpt-image-2.5-sunburst-vip').executionProfile!);
    profile.protocol!.submit.path = '/custom/images/generations';
    const capability = { qualities: ['low', 'high'], defaultQuality: 'low' };
    expect(resolveToapisImageModelContract('gpt-image-2.5-sunburst-vip', profile, capability))
      .toEqual({ executionProfile: profile, imageCapability: capability });
    expect(resolveToapisImageModelContract('gpt-image-2.5-sunburst-vip', profile).imageCapability).toBeUndefined();
  });

  it.each(['gpt-image-2.5-flare', 'gpt-image-2.5-sunburst', 'gpt-image-2.5-flare-vip', 'gpt-image-2.5-sunburst-vip',
    'gpt-image-2.5-flare-official', 'gpt-image-2.5-sunburst-official'])('%s 只声明透明背景且不默认发送背景或未公布的输出格式', (id) => {
    const current = model(id);
    expect(current.imageCapability?.backgrounds).toEqual(['transparent']);
    expect(current.imageCapability?.defaultBackground).toBeUndefined();
    const variables = { model: id, prompt: 'portrait', size: '2048x1152', imageSize: '2K', aspectRatio: '16:9', n: 1 };
    const request = (imageBackground?: string) => buildModelProtocolRequest({ protocol: current.executionProfile!.protocol!,
      baseUrl: 'https://toapis.cn/v1', apiKey: 'fixture', variables: { ...variables, imageBackground } }).renderedBody;
    expect(request()).not.toHaveProperty('background');
    expect(request()).not.toHaveProperty('output_format');
    expect(request('transparent')).toMatchObject({ background: 'transparent' });
    expect(request('transparent')).not.toHaveProperty('output_format');
  });

  it.each(['dynamic-quality', 'fixed-quality'])('完整兼容 %s 无背景旧合同，且不修改已保存对象', (version) => {
    const current = model('gpt-image-2.5-sunburst-vip');
    const previous = structuredClone(current.executionProfile!);
    const body = previous.protocol!.submit.body as Record<string, ProtocolJsonValue>;
    delete body.background;
    if (version === 'fixed-quality') body.quality = 'high';
    const saved = JSON.stringify(previous);
    const effective = resolveToapisImageModelContract(current.id, previous, { backgrounds: undefined });
    expect(effective.executionProfile).toEqual(current.executionProfile);
    expect(effective.imageCapability?.backgrounds).toEqual(['transparent']);
    expect(effective.imageCapability?.defaultBackground).toBeUndefined();
    expect(JSON.stringify(previous)).toBe(saved);
  });

  it('自定义背景按动态、固定和未映射三态处理，不把固定值变成可调', () => {
    const current = model('gpt-image-2.5-sunburst-vip');
    const profile = structuredClone(current.executionProfile!);
    profile.protocol!.submit.path = '/custom/images';
    const capability = { backgrounds: ['opaque', 'transparent'], defaultBackground: 'transparent' };
    expect(resolveToapisImageModelContract(current.id, profile, capability).imageCapability)
      .toMatchObject(capability);
    (profile.protocol!.submit.body as Record<string, ProtocolJsonValue>).background = 'opaque';
    const fixed = resolveToapisImageModelContract(current.id, profile, capability);
    expect(fixed.executionProfile).toBe(profile);
    expect(fixed.imageCapability).toMatchObject({ backgrounds: ['opaque'], defaultBackground: 'opaque' });
    delete (profile.protocol!.submit.body as Record<string, ProtocolJsonValue>).background;
    const unmapped = resolveToapisImageModelContract(current.id, profile, capability);
    expect(unmapped.executionProfile).toBe(profile);
    expect(unmapped.imageCapability?.backgrounds).toBeUndefined();
    expect(unmapped.imageCapability?.defaultBackground).toBeUndefined();
  });

  it('在付费提交前拒绝总数量与渠道组合错误，并明确修正项', () => {
    expect(() => assertToapisImageInput('doubao-seedream-5-0', 10, 6)).toThrow('合计最多 15');
    expect(() => assertToapisVideoInput(video('MiniMax-H3', [
      ...Array.from({ length: 9 }, (_, i) => ref('image', i)), ...Array.from({ length: 3 }, (_, i) => ref('video', i)), ref('audio', 0, 'reference_audio'),
    ]))).toThrow('合计最多 12');
    expect(() => assertToapisVideoInput(video('sora-2-official', [ref('image', 1)]))).toThrow('参考帧');
    expect(() => assertToapisVideoInput(video('seedance-2.5-ext', [ref('video', 1)], 15))).toThrow('不支持 15 秒');
  });

  it('Omni VIP 视频参考时省略不被接口接收的时长，Vidu Q4 音频位于 metadata', () => {
    const request = video('gemini-omni-1.1-flash-preview-vip', [ref('video', 1)]);
    const built = buildModelProtocolRequest({ protocol: model(request.modelId).executionProfile!.protocol!,
      baseUrl: 'https://toapis.com/v1', apiKey: 'fixture', variables: toapisVideoVariables(request, buildCanonicalVideoProtocolVariables(request)) });
    expect(built.renderedBody).not.toHaveProperty('duration');
    expect(built.renderedBody).toMatchObject({ video_urls: ['https://cdn.example/video-1'], aspect_ratio: '16:9' });
    const vidu = video('viduq4-preview', [ref('image', 1), ref('audio', 1, 'reference_audio')]);
    const viduBody = buildModelProtocolRequest({ protocol: model(vidu.modelId).executionProfile!.protocol!,
      baseUrl: 'https://toapis.cn/v1', apiKey: 'fixture', variables: toapisVideoVariables(vidu, buildCanonicalVideoProtocolVariables(vidu)) }).renderedBody;
    expect(viduBody).toMatchObject({ metadata: { sounds: ['https://cdn.example/audio-1'] } });
    expect(viduBody).not.toHaveProperty('sounds');
  });

  it('音乐查询从 result.music 提取音频，不把封面当生成结果', () => {
    const protocol = model('suno').executionProfile!.protocol!;
    expect((protocol.submit as ModelProtocolRequestTemplate).path).toBe('/music/generations/generation');
    const entries = previewModelProtocolResponse(protocol, { status: 'completed', result: { music: [
      { audio_url: 'https://cdn.example/one.mp3', image_url: 'https://cdn.example/cover.png' },
      { audio_url: 'https://cdn.example/two.mp3' },
    ] } });
    expect(entries.find((entry) => entry.id === 'poll-result-url')).toMatchObject({ values: ['https://cdn.example/one.mp3', 'https://cdn.example/two.mp3'] });
  });
});
