import { describe, expect, it } from 'vitest';
import { buildImageTestVariables, buildVideoTestVariables } from '../../src/components/settings/modelProtocolTestRun';
import { getProviderDefinition, fetchProviderModelCatalog, resolveProviderImageModelForValidation } from '../../src/services/ai/providerCatalogService';
import { assertProviderModelsVideoCapabilities } from '../../src/components/settings/providerConnection/providerConnectionModels';
import { buildCanonicalVideoProtocolVariables } from '../../src/services/ai/generateVideo';
import { buildModelProtocolRequest, previewModelProtocolResponse } from '../../src/services/ai/modelProtocol';
import { parseModelExecutionProtocol } from '../../src/services/ai/modelProtocolValidation';
import { assertBeatapiBuiltInBaseUrl, assertBeatapiVideoInput, beatapiVideoVariables } from '../../src/services/ai/providers/beatapiModelManifest';
import { resolveCanonicalVideoRequest } from '../../src/services/ai/videoRequestResolver';
import type { MediaReference } from '../../src/types/aiTypes';

const BASE = 'https://api.beatapi.io';
const ref: MediaReference = { kind: 'image', origin: 'connection', role: 'reference', url: 'https://example.com/test.png' };
function model(id: string) {
  const catalog = getProviderDefinition('beatapi')!.models!;
  return catalog.find((item) => item.id === id)!;
}

const imageIds = [
  'seedream-5.5', 'seedream-5.5-beta', 'minimax-h3-image', 'minimax-h3-image-highspeed',
  'gpt-image-2.6-flare', 'gpt-image-2.6-sunburst', 'gpt-image-2.6-flare-beta', 'gpt-image-2.6-sunburst-beta',
];
const seedance = ['seedance-2.6', 'seedance-2.6-flash'];
const referenceOnly = ['seedance-2.6-beta', 'seedance-2.6-flash-beta', 'happywan-beta', 'magi-2-beta'];
const wan = ['wan-3.0', 'wan-3.0-prime'];
const h3 = ['minimax-h3', 'minimax-h3-fast', 'minimax-h3-normal'];
const videoIds = [...seedance, ...referenceOnly, ...wan, ...h3, 'kling-v4.5-preview'];
const first: MediaReference = { ...ref, role: 'first_frame' };
const last: MediaReference = { ...ref, role: 'last_frame', url: 'https://example.com/end.png' };
const video: MediaReference = { ...ref, kind: 'video', url: 'https://example.com/v.mp4' };
const audio: MediaReference = { ...ref, kind: 'audio', role: 'reference_audio', url: 'https://example.com/a.mp3' };

function videoBody(id: string, references: MediaReference[], duration = 5, resolution?: string, generateAudio?: boolean) {
  const entry = model(id);
  const intent = resolveCanonicalVideoRequest({
    model: id, provider: 'general', prompt: 'scene', seedanceDuration: duration, seedanceResolution: resolution, generateAudio,
  }, { capability: entry.videoCapability, references });
  assertBeatapiVideoInput(intent);
  return buildModelProtocolRequest({ baseUrl: BASE, apiKey: 'fixture', protocol: entry.executionProfile!.protocol!,
    variables: beatapiVideoVariables(intent, buildCanonicalVideoProtocolVariables(intent)) });
}

describe('BeatAPI public task contracts', () => {
  it('offers native image and video settings on existing BeatAPI connections without enabling new models by default', async () => {
    const selected = [model('magi-2')];
    const result = await fetchProviderModelCatalog({ providerId: 'beat-existing',
      config: { catalogId: 'beatapi', name: 'BeatAPI', apiKey: 'fixture', selectedModels: selected } });
    expect(result.models.map(({ id }) => id).sort()).toEqual([
      'happywan', 'happywan-prime', 'magi-2', 'nano-banana-3', 'nano-banana-3-beta', ...imageIds, ...videoIds,
    ].sort());
    expect(selected.map(({ id }) => id)).toEqual(['magi-2']);
    const forSave = result.models.map((entry) => resolveProviderImageModelForValidation(getProviderDefinition('beatapi'), entry));
    expect(() => assertProviderModelsVideoCapabilities(forSave)).not.toThrow();
  });

  it('does not exempt tweaked gateway protocols from validation', () => {
    const existing = model('magi-2');
    const profile = existing.executionProfile!;
    const protocol = parseModelExecutionProtocol(profile.protocol!);
    protocol.submit = { ...protocol.submit, path: '/v1/different-route' };
    const tweaked = resolveProviderImageModelForValidation(getProviderDefinition('beatapi'), {
      ...existing, executionProfile: { ...profile, protocol },
    });
    expect(tweaked.executionProfile).toBeDefined();
    expect(() => assertProviderModelsVideoCapabilities([tweaked])).toThrow();
  });

  it.each(['nano-banana-3', 'nano-banana-3-beta'])('%s is a true asynchronous image task, not layers or a sync API', (id) => {
    const protocol = parseModelExecutionProtocol(model(id).executionProfile!.protocol!);
    const request = buildModelProtocolRequest({ baseUrl: BASE, apiKey: 'fixture', protocol,
      variables: { model: id, prompt: 'illustration', imageUrls: [ref.url], imageBackground: 'transparent',
        imageSize: '8K', aspectRatio: '16:9' } });
    expect(request.url).toBe(BASE + '/v1/images/tasks');
    expect(request.renderedBody).toEqual({ model: id, prompt: 'illustration', images: [ref.url],
      background: 'transparent', resolution: '8K', aspect_ratio: '16:9' });
    expect(protocol.poll?.path).toBe('/v1/tasks/{{submit.data.id}}');
    expect(protocol.poll?.response.result?.urlPath).toBe('data.output.media.*.url');
    expect(previewModelProtocolResponse(protocol, { data: { id: 'task_example' } })
      .find(({ id: key }) => key === 'task-id')?.values).toEqual(['task_example']);
    const response = { data: { status: 'succeeded', output: { media: [{ url: 'https://example.com/output.png' }] } } };
    expect(previewModelProtocolResponse(protocol, response)
      .find(({ id: key }) => key === 'poll-result-url')?.values).toEqual(['https://example.com/output.png']);
    expect(() => assertBeatapiBuiltInBaseUrl(id, 'https://api.beatapi.io.example')).toThrow('官方 API 地址');
  });

  it.each(['happywan', 'happywan-prime'])('%s distinguishes frame lists from ordinary refs and rejects tail-only', (id) => {
    const config = model(id);
    const protocol = config.executionProfile!.protocol!;
    const resolve = (references: MediaReference[]) => resolveCanonicalVideoRequest({
      model: id, provider: 'general', prompt: 'illustration', seedanceDuration: 45, generateAudio: false,
    }, { capability: config.videoCapability, references });
    const compile = (references: MediaReference[]) => {
      const request = resolve(references);
      assertBeatapiVideoInput(request);
      return buildModelProtocolRequest({ baseUrl: BASE, apiKey: 'fixture', protocol,
        variables: beatapiVideoVariables(request, buildCanonicalVideoProtocolVariables(request)) });
    };
    const ordinary = compile([ref]);
    expect(ordinary.url).toBe(BASE + '/v1/videos/tasks');
    expect(ordinary.renderedBody).toEqual({ model: id, prompt: 'illustration', duration: 45, resolution: '720p',
      aspect_ratio: '16:9', generate_audio: false, reference_images: [ref.url] });
    expect(compile([{ ...ref, role: 'first_frame' }]).renderedBody).toEqual({
      model: id, prompt: 'illustration', duration: 45, resolution: '720p', generate_audio: false, images: [ref.url],
    });
    expect(() => compile([{ ...ref, role: 'last_frame' }])).toThrow('尾帧');
    expect(() => compile([{ ...ref, url: 'http://example.com/test.png' }])).toThrow('HTTPS');
  });

  it.each(imageIds)('%s sends one image task with its own quality and resolution bounds', async (id) => {
    const entry = model(id);
    const seedream = id.startsWith('seedream');
    const quality = id.startsWith('gpt-') && !id.endsWith('-beta') ? 'xhigh' : undefined;
    const imageSize = seedream ? (id.endsWith('-beta') ? '3K' : '1.5K') : '4K';
    const trial = (imageUrls: string[]) => buildImageTestVariables(entry,
      { model: id, prompt: 'scene', imageSize, aspectRatio: '3:2', imageQuality: quality, imageUrls }, false, undefined, 'beatapi');
    const request = buildModelProtocolRequest({ baseUrl: BASE, apiKey: 'fixture', protocol: entry.executionProfile!.protocol!,
      variables: await trial([ref.url]) });
    expect(request.url).toBe(BASE + '/v1/images/tasks');
    expect(request.renderedBody).toEqual({ model: id, prompt: 'scene', resolution: imageSize,
      aspect_ratio: '3:2', images: [ref.url], ...(quality ? { quality } : {}) });
    expect(entry.imageCapability?.qualities).toEqual(quality ? ['low', 'medium', 'high', 'xhigh', 'max'] : undefined);
    await expect(trial(Array.from({ length: seedream ? 11 : 17 }, () => ref.url))).rejects.toThrow('最多');
    await expect(trial(['http://media.site/img.png'])).rejects.toThrow('HTTPS');
    expect(() => assertBeatapiBuiltInBaseUrl(id, 'https://third.site')).toThrow('官方 API 地址');
  });

  it.each(videoIds)('%s sends an asynchronous video task and checks duration before submission', (id) => {
    const request = videoBody(id, []);
    expect(request.url).toBe(BASE + '/v1/videos/tasks');
    expect(request.renderedBody).toMatchObject({ model: id, prompt: 'scene', duration: 5 });
    expect(() => videoBody(id, [], 5.5)).toThrow('整秒');
    expect(() => videoBody(id, [], 46)).toThrow();
  });

  it.each(seedance)('%s separates frames, ordinary references and task type', (id) => {
    expect(videoBody(id, [last, first], 30, '1080p', false).renderedBody).toEqual({
      model: id, prompt: 'scene', duration: 30, resolution: '1080p', generate_audio: false, images: [first.url, last.url],
    });
    expect(videoBody(id, [ref, video, audio]).renderedBody).toEqual({
      model: id, prompt: 'scene', duration: 5, resolution: '720p', aspect_ratio: 'adaptive', task_type: 'reference',
      reference_images: [ref.url], reference_videos: [video.url], reference_audios: [audio.url],
    });
    expect(() => videoBody(id, [last])).toThrow('尾帧');
    expect(() => videoBody(id, [first, audio])).toThrow('混用');
    expect(() => videoBody(id, [first, { ...first, url: last.url }])).toThrow('首帧');
  });

  it('keeps audio-only and 4K on standard Seedance, caps Flash counts and excludes 480p', () => {
    expect(videoBody(seedance[0], [audio], 4, '4K').renderedBody).toMatchObject({ reference_audios: [audio.url], resolution: '4K' });
    expect(() => videoBody(seedance[1], [audio])).toThrow('参考音频');
    expect(() => videoBody(seedance[1], [], 5, '4K')).toThrow();
    expect(() => videoBody(seedance[0], [], 5, '480p')).toThrow();
    expect(() => videoBody(seedance[1], Array.from({ length: 11 }, (_, i) => ({ ...ref, url: ref.url + i })))).toThrow('最多');
  });

  it.each(referenceOnly)('%s accepts ordinary references without sending images or a soundtrack switch', (id) => {
    const body = videoBody(id, [ref, video, audio]).renderedBody;
    expect(body).toMatchObject({ reference_images: [ref.url], reference_videos: [video.url], reference_audios: [audio.url] });
    expect(body).not.toHaveProperty('images');
    expect(body).not.toHaveProperty('generate_audio');
    expect(() => videoBody(id, [first])).toThrow('普通参考素材');
    expect(() => videoBody(id, [], 5, undefined, false)).toThrow('有声');
  });

  it.each(wan)('%s keeps images and audiovisual inputs mutually exclusive', (id) => {
    const duration = id.endsWith('prime') ? 4 : 2;
    expect(videoBody(id, [ref], duration).renderedBody).toEqual({
      model: id, prompt: 'scene', duration, resolution: '720p', aspect_ratio: '16:9', images: [ref.url],
    });
    expect(videoBody(id, [video, audio]).renderedBody).toMatchObject({ reference_videos: [video.url], reference_audios: [audio.url] });
    expect(() => videoBody(id, [ref, audio])).toThrow('混用');
    expect(() => videoBody(id, [ref, video])).toThrow('混用');
    expect(() => videoBody(id, [ref], duration - 1)).toThrow();
  });

  it.each(h3)('%s uses its own frame ratio and reference limits', (id) => {
    const normal = id.endsWith('normal');
    expect(videoBody(id, [first, last]).renderedBody).toEqual({
      model: id, prompt: 'scene', duration: 5, resolution: '768p', images: [first.url, last.url],
      ...(normal ? { aspect_ratio: '16:9' } : {}),
    });
    expect(videoBody(id, [ref, video]).renderedBody).toMatchObject({
      aspect_ratio: normal ? '16:9' : 'adaptive', reference_images: [ref.url], reference_videos: [video.url],
    });
    if (normal) expect(() => videoBody(id, [video, audio])).toThrow('参考音频');
    else {
      expect(() => videoBody(id, [], 16, '2K')).toThrow('15 秒');
      expect(() => resolveCanonicalVideoRequest({ model: id, provider: 'general', prompt: 'scene', seedanceRatio: 'adaptive' },
        { capability: model(id).videoCapability })).toThrow();
    }
  });

  it('enforces HappyWan Beta 480p video limits and Kling 4.5 frame-only inputs', () => {
    expect(() => videoBody('happywan-beta', [video], 4, '480p')).toThrow('480p');
    expect(() => videoBody('kling-v4.5-preview', [ref])).toThrow('首帧');
    expect(videoBody('kling-v4.5-preview', [first], 45).renderedBody).toMatchObject({
      aspect_ratio: '16:9', resolution: '1080p', images: [first.url],
    });
  });

  it('uses the same frame routing and URL checks for trial requests, leaving custom models alone', async () => {
    const urls = { firstImage: 'https://media.site/a.jpg', lastImage: '', images: 'https://media.site/b.jpg', videos: '', audios: '' };
    const trial = (scenario: 'keyframe' | 'reference', images = urls.images, id = 'seedance-2.6') =>
      buildVideoTestVariables({ ...model('seedance-2.6'), id }, scenario, { ...urls, images },
        { prompt: 'scene', imageUrls: ['stale'] }, undefined, undefined, undefined, 'beatapi');
    expect((await trial('reference')).imageUrls).toBeUndefined();
    expect((await trial('reference')).referenceImageUrls).toEqual([urls.images]);
    expect((await trial('keyframe')).imageUrls).toEqual([urls.firstImage]);
    await expect(trial('reference', 'http://media.site/file.png')).rejects.toThrow('HTTPS');
    expect((await trial('reference', urls.images, 'custom')).imageUrls).toEqual([urls.images]);
  });
});
