import { describe, expect, it } from 'vitest';
import { getProviderDefinition, fetchProviderModelCatalog, resolveProviderImageModelForValidation } from '../../src/services/ai/providerCatalogService';
import { assertProviderModelsVideoCapabilities } from '../../src/components/settings/providerConnection/providerConnectionModels';
import { buildCanonicalVideoProtocolVariables } from '../../src/services/ai/generateVideo';
import { buildModelProtocolRequest, previewModelProtocolResponse } from '../../src/services/ai/modelProtocol';
import { parseModelExecutionProtocol } from '../../src/services/ai/modelProtocolValidation';
import { assertBeatapiBuiltInBaseUrl, assertBeatapiHappyWanInput, beatapiVideoVariables } from '../../src/services/ai/providers/beatapiModelManifest';
import { resolveCanonicalVideoRequest } from '../../src/services/ai/videoRequestResolver';
import type { MediaReference } from '../../src/types/aiTypes';

const BASE = 'https://api.beatapi.io';
const ref: MediaReference = { kind: 'image', origin: 'connection', role: 'reference', url: 'https://example.com/test.png' };
function model(id: string) {
  const catalog = getProviderDefinition('beatapi')!.models!;
  return catalog.find((item) => item.id === id)!;
}

describe('BeatAPI public task contracts', () => {
  it('offers native image and video settings on existing BeatAPI connections without enabling five models by default', async () => {
    const selected = [model('magi-2')];
    const result = await fetchProviderModelCatalog({ providerId: 'beat-existing',
      config: { catalogId: 'beatapi', name: 'BeatAPI', apiKey: 'fixture', selectedModels: selected } });
    expect(result.models.map(({ id }) => id).sort()).toEqual(['happywan', 'happywan-prime', 'magi-2', 'nano-banana-3', 'nano-banana-3-beta']);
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
      assertBeatapiHappyWanInput(request);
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
});
