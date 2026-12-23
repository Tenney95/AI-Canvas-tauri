import { describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../src/store/useAppStore';
import { generateImagesBatch } from '../../src/services/ai/generateImage';
import { resolveImageParameterCapability } from '../../src/services/ai/mediaModelCapabilities';
import { NEXT_ROUTER_IMAGE_MODELS } from '../../src/services/ai/providers/nextRouterImage';
import { jsonResponse, setupTransportFixture } from './modelRequestTransport/transportFixture';

const transport = vi.hoisted(() => vi.fn());
vi.mock('../../src/services/ai/httpTransport', () => ({ corsSafeFetch: transport, logAiResponse: vi.fn() }));
setupTransportFixture(transport);

const baseUrl = 'https://api.openai-next.com/v1';
const prompt = process.env.NEXTROUTER_TEST_NONCE ?? 'light through the window';
const output = 'https://media.example/output.png';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const inline = 'data:image/png;base64,' + png;
const gpt = 'gpt-image-2.6';
const seedream = 'doubao-seedream-5-5-261028';
const banana = 'gemini-nano-banana-3';
const grok = 'grok-imagine-image-2.0';
const muse = 'muse-image-2.0';

function configure(id: string) {
  const selected = NEXT_ROUTER_IMAGE_MODELS.find((entry) => entry.id === id);
  expect(selected?.category).toBe('image');
  useAppStore.getState().saveProviderConfig('nr-images', {
    name: 'Next Router', catalogId: 'next-router', baseUrl, apiKey: 'test-only', selectedModels: [structuredClone(selected!)],
  });
  const model = useAppStore.getState().config.generalModels?.find((item) => item.providerConfigId === 'nr-images');
  expect(model?.modelId).toBe(id);
  return { provider: 'general', model: 'general/' + model!.id, prompt };
}

function request(path = '/v1/images/generations') {
  expect(transport).toHaveBeenCalledOnce();
  const [url, init] = transport.mock.calls[0] as [string, RequestInit];
  expect(url).toBe('https://api.openai-next.com' + path);
  expect(new Headers(init.headers).get('Authorization')).toBe('Bearer test-only');
  return init;
}

describe('Next Router images', () => {
  it('restricts the image catalog to five exact model IDs', () => {
    expect(NEXT_ROUTER_IMAGE_MODELS.map((model) => model.id).sort()).toEqual([gpt, seedream, banana, grok, muse].sort());
  });

  it('keeps reference order, exact pixels, quality and transparent PNG in the GPT request', async () => {
    const refs = ['https://media.example/a.png', 'https://media.example/b.png'];
    transport.mockResolvedValueOnce(jsonResponse({ data: [{ url: output }] }));
    const batch = await generateImagesBatch({ ...configure(gpt), image_urls: refs, aspectRatio: '3:2',
      imageQuality: 'high', imageBackground: 'transparent' }, 1);
    expect(batch.results[0]).toMatchObject({ url: output, width: 1536, height: 1024 });
    const body = JSON.parse(request().body as string);
    expect(body).toEqual({ model: gpt, prompt: expect.stringContaining(prompt), image: refs, size: '1536x1024',
      quality: 'high', background: 'transparent', output_format: 'png' });
    if (process.env.NEXTROUTER_TEST_NONCE) {
      console.info('NEXTROUTER_E2E', body.model, body.prompt.split('\n').find((line: string) => line === prompt), batch.results[0].url);
    }
  });

  it('uses automatic GPT size without a reference or hard-coded pixels', async () => {
    transport.mockResolvedValueOnce(jsonResponse({ data: [{ url: output }] }));
    await generateImagesBatch(configure(gpt), 1);
    expect(JSON.parse(request().body as string)).toEqual({ model: gpt, prompt, size: 'auto',
      quality: 'auto', background: 'auto', output_format: 'png' });
  });

  it('does not inherit the direct Volcengine aspect ratios and pixel sizes for Seedream', () => {
    const { model, provider } = configure(seedream);
    const capability = resolveImageParameterCapability(model, provider, useAppStore.getState().config);
    expect(capability?.resolutions).toEqual(['1K', '2K']);
    expect(capability?.ratios).toEqual([]);
    expect(capability?.dimensionPresets).toBeUndefined();
  });

  it('sends Seedream size and watermark without an empty reference field and reads b64_json', async () => {
    transport.mockResolvedValueOnce(jsonResponse({ data: [{ b64_json: png }] }));
    const batch = await generateImagesBatch({ ...configure(seedream), imageSize: '1K' }, 1);
    expect(batch.results[0].url).toBe(inline);
    expect(JSON.parse(request().body as string)).toEqual({ model: seedream, prompt, size: '1K', watermark: false });
  });

  it('sends Nano Banana inline references on the native Gemini route', async () => {
    transport.mockResolvedValueOnce(jsonResponse({ candidates: [{ content: { parts: [{ text: 'ok' },
      { inlineData: { mimeType: 'image/png', data: png } }] } }] }));
    const batch = await generateImagesBatch({ ...configure(banana), aspectRatio: '4:5', imageSize: '4K', image_urls: [inline] }, 1);
    expect(batch.results[0].url).toBe(inline);
    const init = request('/v1beta/models/' + banana + ':generateContent');
    expect(JSON.parse(init.body as string)).toEqual({
      contents: [{ parts: [{ text: expect.stringContaining(prompt) }, { inlineData: { mimeType: 'image/png', data: png } }] }],
      generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: '4:5', imageSize: '4K' } },
    });
  });

  it.each([grok, muse])('uses the exact text-to-image fields for %s', async (model) => {
    transport.mockResolvedValueOnce(jsonResponse({ data: [{ url: output }] }));
    await generateImagesBatch(configure(model), 1);
    expect(JSON.parse(request().body as string)).toEqual({ model, prompt, ...(model === muse ? { n: 1 } : {}) });
  });

  it('uploads a single Muse reference as an edit file without public hosting', async () => {
    transport.mockResolvedValueOnce(jsonResponse({ data: [{ url: output }] }));
    await generateImagesBatch({ ...configure(muse), image_urls: [inline] }, 1);
    const init = request('/v1/images/edits');
    const form = await new Response(init.body, { headers: init.headers }).formData();
    expect([form.get('model'), form.get('n'), form.get('prompt')]).toEqual([muse, '1', expect.stringContaining(prompt)]);
    expect(form.getAll('image')).toHaveLength(1);
    expect((form.get('image') as File).size).toBe(Buffer.from(png, 'base64').length);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([[gpt, 5], [seedream, 11], [banana, 15], [muse, 2], [grok, 1]] as const)(
    'rejects %s with %i references before sending', async (id, count) => {
      const image_urls = Array.from({ length: count }, (_, i) => 'https://media.example/' + i + '.png');
      await expect(generateImagesBatch({ ...configure(id), image_urls }, 1)).rejects.toThrow(/最多支持|不支持参考图/);
      expect(transport).not.toHaveBeenCalled();
    });

  it.each([gpt, seedream])('does not publish a local image for URL-only %s', async (id) => {
    await expect(generateImagesBatch({ ...configure(id), image_urls: [inline] }, 1)).rejects.toThrow(/公网/);
    expect(transport).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not resubmit an ambiguous upstream timeout', async () => {
    transport.mockResolvedValueOnce(new Response('timeout', { status: 524 }));
    await expect(generateImagesBatch(configure(gpt), 1)).rejects.toThrow();
    expect(transport).toHaveBeenCalledOnce();
  });
});
