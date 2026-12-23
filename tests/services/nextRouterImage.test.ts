import { describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../src/store/useAppStore';
import * as files from '../../src/services/fileService';
import { generateImagesBatch } from '../../src/services/ai/generateImage';
import { resolveImageParameterCapability } from '../../src/services/ai/mediaModelCapabilities';
import { NEXT_ROUTER_IMAGE_MODELS } from '../../src/services/ai/providers/nextRouterImage';
import type { ImageModelCapability, ModelExecutionProfile } from '../../src/types/aiTypes';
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

// Exercise loading an existing connection, without rewriting it through the current settings form.
function saved(id: string, imageCapability: ImageModelCapability, executionProfile?: ModelExecutionProfile, catalogId = 'next-router') {
  const entry = { id, name: id, category: 'image' as const, imageCapability, executionProfile };
  useAppStore.setState(({ config }) => ({ config: { ...config,
    providers: { saved: { name: 'Saved', catalogId, apiKey: 'test-only', baseUrl,
      selectedModels: [{ ...entry, provider: catalogId }] } },
    generalModels: [{ ...entry, providerConfigId: 'saved', modelId: id }],
  } }));
  return { provider: 'general', model: 'general/' + id, prompt };
}

function oldProfile(id: string): ModelExecutionProfile {
  const common = { model: '{{model}}', prompt: '{{prompt}}' };
  return { preset: 'custom', protocol: {
    version: 2, mode: 'sync', auth: { type: 'bearer' },
    submit: id === muse ? { method: 'POST', path: '/images/edits', bodyEncoding: 'multipart',
      body: { ...common, n: '1', image: { $file: '{{imageUrls}}' } } }
      : { method: 'POST', path: '/images/generations', bodyEncoding: 'json', body: id === seedream
        ? { ...common, image: '{{imageUrls}}', size: '{{imageSize}}', watermark: false } : common },
    response: { type: 'json', errorPath: 'error.message',
      result: { urlPath: 'data.*.url', base64Path: 'data.*.b64_json', mimeType: 'image/png' } },
  } };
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

  it('exposes all three Seedream sizes with eight official aspect ratios and automatic sizing', () => {
    const { model, provider } = configure(seedream);
    const capability = resolveImageParameterCapability(model, provider, useAppStore.getState().config);
    expect(capability?.resolutions).toEqual(['1K', '1.5K', '2K']);
    expect(capability?.ratios?.slice().sort()).toEqual(['auto', '1:1', '16:9', '9:16', '3:2', '2:3', '4:3', '3:4', '21:9'].sort());
    expect(capability?.dimensionPresets?.['1.5K']?.['9:16']).toEqual([1152, 2048]);
  });

  it.each([
    [seedream, '1K', '16:9', '1424x800'],
    [seedream, '1.5K', 'auto', '1.5K'],
    [seedream, '1.5K', '9:16', '1152x2048'],
    [seedream, '2K', '16:9', '2816x1584'],
    [muse, '2K', '16:9', '2560x1440'],
    [muse, '1K', '16:9', '1536x864'],
    [muse, '1K', '1:1', '1024x1024'],
    [muse, '2K', 'auto', '2048x2048'],
  ])('maps %s %s %s to the expected request size', async (id, imageSize, aspectRatio, size) => {
    transport.mockResolvedValueOnce(jsonResponse({ data: [{ url: output }] }));
    await generateImagesBatch({ ...configure(id), imageSize, aspectRatio }, 1);
    expect(JSON.parse(request().body as string)).toEqual({ model: id, prompt, size, ...(id === muse ? { n: 1 } : { watermark: false }) });
  });

  it.each([['2K', '2048x2048'], ['4K', '2880x2880']])('sends the square GPT pixel preset for automatic %s', async (imageSize, size) => {
    const params = configure(gpt);
    const capability = resolveImageParameterCapability(params.model, params.provider, useAppStore.getState().config);
    expect(capability?.resolutions).toEqual(['1K', '2K', '4K']);
    expect(capability?.ratios).toHaveLength(16);
    transport.mockResolvedValueOnce(jsonResponse({ data: [{ url: output }] }));
    await generateImagesBatch({ ...params, imageSize, aspectRatio: 'auto' }, 1);
    expect(JSON.parse(request().body as string).size).toBe(size);
  });

  it.each([gpt, muse, seedream])('keeps every fixed %s preset inside its pixel and aspect limits', (id) => {
    const { model, provider } = configure(id);
    const capability = resolveImageParameterCapability(model, provider, useAppStore.getState().config)!;
    const ratios = capability.ratios!.filter((ratio) => ratio !== 'auto');
    expect(ratios.length).toBeGreaterThan(0);
    expect(Object.keys(capability.dimensionPresets!).sort()).toEqual([...capability.resolutions!].sort());
    for (const row of Object.values(capability.dimensionPresets!)) {
      expect(Object.keys(row).sort()).toEqual([...ratios].sort());
      for (const [w, h] of Object.values(row)) {
        const ratio = Math.max(w / h, h / w);
        const pixels = id === muse ? Math.ceil(w / 16) * Math.ceil(h / 16) * 256 : w * h;
        expect(pixels).toBeGreaterThanOrEqual(id === gpt ? 655360 : id === muse ? 262144 : 921600);
        expect(pixels).toBeLessThanOrEqual(id === muse ? 4608000 : 8294400);
        expect(ratio).toBeLessThanOrEqual(id === gpt ? 3 : id === muse ? 4 : 16);
        if (id === gpt) {
          expect(Math.max(w, h)).toBeLessThanOrEqual(3840);
          expect([w % 16, h % 16]).toEqual([0, 0]);
        }
      }
    }
  });

  it.each([
    { id: grok, ratios: ['auto', '1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '2:1', '1:2',
      '19.5:9', '9:19.5', '20:9', '9:20', '21:9', '5:2'], resolutions: ['1K', '2K'] },
    { id: banana, ratios: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '5:4', '4:5', '21:9',
      '1:4', '4:1', '1:8', '8:1'], resolutions: ['1K', '2K', '4K', '8K'] },
  ])('exposes the full native size and aspect menu for $id', ({ id, ratios, resolutions }) => {
    const { model, provider } = configure(id);
    const capability = resolveImageParameterCapability(model, provider, useAppStore.getState().config)!;
    expect(capability.resolutions).toEqual(resolutions);
    expect([...capability.ratios!].sort()).toEqual([...ratios].sort());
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
    expect(JSON.parse(request().body as string)).toEqual({ model, prompt,
      ...(model === muse ? { n: 1, size: 'auto' } : { resolution: '1k', aspect_ratio: 'auto' }) });
  });

  it('uses Grok aspect_ratio and lowercase resolution', async () => {
    transport.mockResolvedValueOnce(jsonResponse({ data: [{ url: output }] }));
    await generateImagesBatch({ ...configure(grok), aspectRatio: '19.5:9', imageSize: '2K' }, 1);
    expect(JSON.parse(request().body as string)).toEqual({ model: grok, prompt, resolution: '2k', aspect_ratio: '19.5:9' });
  });

  it('sends 8K and 1:8 with native Gemini fields on a saved Nano Banana connection', async () => {
    const stored = NEXT_ROUTER_IMAGE_MODELS.find((item) => item.id === banana)!;
    const params = saved(banana, {
      resolutions: ['1K', '2K', '4K'], defaultResolution: '1K', defaultRatio: '1:1',
      ratios: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '5:4', '4:5', '21:9'],
      supportsBatch: false, supportsImageReference: true, maxImageReferences: 14, supportsDataUrlReference: true,
    }, stored.executionProfile);
    transport.mockResolvedValueOnce(jsonResponse({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: png } }] } }] }));
    await generateImagesBatch({ ...params, aspectRatio: '1:8', imageSize: '8K' }, 1);
    const init = request('/v1beta/models/' + banana + ':generateContent');
    expect(JSON.parse(init.body as string).generationConfig.imageConfig).toEqual({ aspectRatio: '1:8', imageSize: '8K' });
  });

  it('uploads a single Muse reference as an edit file without public hosting', async () => {
    transport.mockResolvedValueOnce(jsonResponse({ data: [{ url: output }] }));
    await generateImagesBatch({ ...configure(muse), image_urls: [inline] }, 1);
    const init = request('/v1/images/edits');
    const form = await new Response(init.body, { headers: init.headers }).formData();
    expect(form.get('size')).toBe('auto');
    expect([form.get('model'), form.get('n'), form.get('prompt')]).toEqual([muse, '1', expect.stringContaining(prompt)]);
    expect(form.getAll('image')).toHaveLength(1);
    expect((form.get('image') as File).size).toBe(Buffer.from(png, 'base64').length);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    { id: seedream, previous: { resolutions: ['1K', '2K'], defaultResolution: '2K', supportsImageReference: true,
      maxImageReferences: 10, supportsDataUrlReference: false }, imageSize: '1.5K', expected: { size: '2048x1152' } },
    { id: grok, previous: { supportsImageReference: false, hasResolutionField: false },
      imageSize: '2K', expected: { resolution: '2k', aspect_ratio: '16:9' } },
    { id: muse, previous: { supportsImageReference: true, maxImageReferences: 1, hasResolutionField: false },
      imageSize: '2K', expected: { size: '2560x1440', n: 1 } },
  ])('upgrades saved $id fields and controls without changing the stored connection', async ({ id, previous, imageSize, expected }) => {
    const params = saved(id, { supportsBatch: false, ...previous }, oldProfile(id));
    const before = structuredClone(useAppStore.getState().config);
    const capability = resolveImageParameterCapability(params.model, params.provider, before);
    expect(capability?.resolutions).toContain(imageSize);
    expect(capability?.ratios).toContain('16:9');
    transport.mockResolvedValueOnce(jsonResponse({ data: [{ url: output }] }));
    await generateImagesBatch({ ...params, imageSize, aspectRatio: '16:9' }, 1);
    expect(JSON.parse(request().body as string)).toMatchObject(expected);
    expect(useAppStore.getState().config).toEqual(before);
  });

  it('uses the new Muse pixel size when editing with a saved multipart protocol', async () => {
    const params = saved(muse, { supportsBatch: false, supportsImageReference: true, maxImageReferences: 1,
      hasResolutionField: false }, oldProfile(muse));
    transport.mockResolvedValueOnce(jsonResponse({ data: [{ url: output }] }));
    await generateImagesBatch({ ...params, imageSize: '2K', aspectRatio: '16:9', image_urls: [inline] }, 1);
    const init = request('/v1/images/edits');
    const form = await new Response(init.body, { headers: init.headers }).formData();
    expect(form.get('size')).toBe('2560x1440');
    expect(form.getAll('image')).toHaveLength(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('upgrades a stored GPT menu but keeps its custom reference limit', async () => {
    const stored = NEXT_ROUTER_IMAGE_MODELS.find((item) => item.id === gpt)!;
    const params = saved(gpt, { ...stored.imageCapability, resolutions: ['1K'], defaultResolution: '1K',
      ratios: ['auto', '1:1', '3:2', '2:3'], defaultRatio: 'auto', maxImageReferences: 2,
      dimensionPresets: { '1K': { '1:1': [1024, 1024], '3:2': [1536, 1024], '2:3': [1024, 1536] } } }, stored.executionProfile);
    expect(resolveImageParameterCapability(params.model, params.provider, useAppStore.getState().config)?.maxImageReferences).toBe(2);
    transport.mockResolvedValueOnce(jsonResponse({ data: [{ url: output }] }));
    await generateImagesBatch({ ...params, imageSize: '4K', aspectRatio: '16:9' }, 1);
    expect(JSON.parse(request().body as string).size).toBe('3840x2160');
  });

  it('restores a missing built-in protocol for a saved connection', async () => {
    const params = saved(grok, { supportsBatch: false, supportsImageReference: false, hasResolutionField: false });
    transport.mockResolvedValueOnce(jsonResponse({ data: [{ url: output }] }));
    await generateImagesBatch({ ...params, imageSize: '2K', aspectRatio: '5:2' }, 1);
    expect(JSON.parse(request().body as string)).toEqual({ model: grok, prompt, resolution: '2k', aspect_ratio: '5:2' });
  });

  it.each(['next-router', 'custom-openai'])('respects an explicit %s custom protocol even for Muse without files', async (catalog) => {
    const params = saved(muse, { resolutions: ['HD'], defaultResolution: 'HD', supportsImageReference: false },
      { preset: 'custom', protocol: { version: 2, mode: 'sync',
        submit: { method: 'POST', path: '/custom/image', body: { text: '{{prompt}}', tier: '{{imageSize}}' } },
        response: { type: 'json', result: { urlPath: 'data.*.url' } },
      } }, catalog);
    transport.mockResolvedValueOnce(jsonResponse({ data: [{ url: output }] }));
    await generateImagesBatch({ ...params, imageSize: 'HD' }, 1);
    expect(JSON.parse(request('/v1/custom/image').body as string)).toEqual({ text: prompt, tier: 'HD' });
  });

  it.each([[gpt, '8K', '1:1'], [seedream, '4K', '1:1'], [muse, '4K', '16:9'], [grok, '2K', '1:8'], [banana, '8K', '1:2']])(
    'rejects unsupported %s size %s or ratio %s before sending', async (id, imageSize, aspectRatio) => {
      await expect(generateImagesBatch({ ...configure(id), imageSize, aspectRatio }, 1)).rejects.toThrow(/分辨率|比例|宽高比/);
      expect(transport).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    });

  it('does not retry with a smaller size when the channel rejects a manufacturer setting', async () => {
    transport.mockResolvedValueOnce(Response.json({ error: { message: 'size unsupported' } }, { status: 400 }));
    await expect(generateImagesBatch({ ...configure(seedream), imageSize: '1.5K', aspectRatio: '3:2' }, 1)).rejects.toThrow();
    expect(JSON.parse(request().body as string).size).toBe('1872x1248');
  });

  it.each([[gpt, 5], [seedream, 11], [banana, 15], [muse, 2], [grok, 1]] as const)(
    'rejects %s with %i references before sending', async (id, count) => {
      const image_urls = Array.from({ length: count }, (_, i) => 'https://media.example/' + i + '.png');
      await expect(generateImagesBatch({ ...configure(id), image_urls }, 1)).rejects.toThrow(/最多支持|不支持参考图/);
      expect(transport).not.toHaveBeenCalled();
    });

  it.each([gpt, seedream])('sends local and HTTPS references in order without public hosting for %s', async (id) => {
    const asset = 'asset://localhost/reference.png';
    const remote = 'https://media.example/reference.webp?variant=large&version=2';
    const first = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j8Z0AAAAASUVORK5CYII=';
    const read = vi.spyOn(files, 'readFileToDataUrl').mockResolvedValueOnce(inline);
    transport.mockResolvedValueOnce(jsonResponse({ data: [{ url: output }] }));
    await generateImagesBatch({ ...configure(id), image_urls: [first, remote, asset] }, 1);
    expect(JSON.parse(request().body as string).image).toEqual([first, remote, inline]);
    expect(read.mock.calls.map(([url]) => url)).toEqual([asset]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([gpt, seedream])('accepts inline references on a saved URL-only built-in %s connection', async (id) => {
    const model = NEXT_ROUTER_IMAGE_MODELS.find((item) => item.id === id)!;
    const params = saved(id, { ...model.imageCapability, supportsDataUrlReference: false }, model.executionProfile);
    const capability = resolveImageParameterCapability(params.model, params.provider, useAppStore.getState().config);
    expect(capability?.supportsDataUrlReference).toBe(true);
    transport.mockResolvedValueOnce(jsonResponse({ data: [{ url: output }] }));
    await generateImagesBatch({ ...params, image_urls: [inline] }, 1);
    expect(JSON.parse(request().body as string).image).toEqual([inline]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([gpt, seedream])('rejects unsafe URLs and invalid image data before submitting %s', async (id) => {
    const params = configure(id);
    const read = vi.spyOn(files, 'readFileToDataUrl').mockResolvedValue(inline);
    for (const source of [
      'http://media.example/plain.png', 'https://user@media.example/reference.png',
      'data:audio/mpeg;base64,QUJD', 'data:image/png;base64,!!!', 'data:image/gif;base64,AAAAA',
    ]) {
      await expect(generateImagesBatch({ ...params, image_urls: [inline, source] }, 1)).rejects.toThrow();
    }
    expect(read).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('stops before reading the body of a local image over 32 MiB', async () => {
    const asset = 'https://asset.localhost/source.png';
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { headers: { 'Content-Length': String(32 * 1024 * 1024 + 1) } }));
    await expect(generateImagesBatch({ ...configure(gpt), image_urls: [asset] }, 1)).rejects.toThrow(/超过内存转换上限/);
    expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual([asset]);
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([gpt, seedream])('does not retry or upload elsewhere when %s rejects an inline image', async (id) => {
    transport.mockResolvedValueOnce(Response.json({ error: { message: 'image rejected' } }, { status: 400 }));
    await expect(generateImagesBatch({ ...configure(id), image_urls: [inline] }, 1)).rejects.toThrow();
    const init = request();
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string).image).toEqual([inline]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not resubmit an ambiguous upstream timeout', async () => {
    transport.mockResolvedValueOnce(new Response('timeout', { status: 524 }));
    await expect(generateImagesBatch(configure(gpt), 1)).rejects.toThrow();
    expect(transport).toHaveBeenCalledOnce();
  });

  it('shows the GPT tiers in the canvas menu and changes automatic 4K to a selectable square', async () => {
    const params = configure(gpt);
    const { createStore, installStoreMock, installReactHookDriver, findElement } =
      await import('../components/nodeCriticalInteractions/nodeFixture');
    const state = Object.assign(createStore([], () => 1), { config: useAppStore.getState().config,
      userPresets: [], presetFolders: [], userSkills: [], agentPackageSkills: [] });
    vi.resetModules();
    let openSelector = false;
    try {
      await installReactHookDriver((value) => openSelector && value === false ? true : value);
      installStoreMock(state);
      vi.doMock('../../src/i18n', () => ({ useT: () => (key: string) => key, t: (key: string) => key }));
      vi.doMock('framer-motion', async () => ({
        ...await vi.importActual<typeof import('framer-motion')>('framer-motion'), useReducedMotion: () => false,
      }));
      const Panel = (await import('../../src/components/nodes/shared/PromptPanel')).default;
      const Selector = (await import('../../src/components/nodes/shared/QualityRatioSelector')).default;
      const changeSize = vi.fn();
      const menu = (imageSize: string) => {
        openSelector = false;
        const panel = Panel({ nodeType: 'ai-image', selectedModel: params.model, selectedProvider: params.provider,
          prompt, imageSize, aspectRatio: '自适应', onChange: vi.fn(), onSubmit: vi.fn(), onModelSelect: vi.fn(),
          onChangeImageSize: changeSize });
        const props = findElement(panel, (el) => el.type === Selector).props;
        openSelector = true;
        return Selector(props as unknown as Parameters<typeof Selector>[0]);
      };
      const option = (tree: unknown, value: string) => findElement(tree, (el) => el.props['data-ui-schema-value'] === value);
      const initial = menu('1K');
      expect(option(initial, '自适应')).toBeDefined();
      for (const value of ['1K', '2K', '4K']) expect(option(initial, value)).toBeDefined();
      (option(initial, '4K').props.onClick as () => void)();
      expect(changeSize).toHaveBeenCalledWith('4K');
      const high = menu('4K');
      expect(option(high, '1:1').props.className).toContain('active');
      expect(option(high, '16:9')).toBeDefined();
      expect(() => option(high, '自适应')).toThrow(/Element not found/);
    } finally {
      for (const name of ['react', 'framer-motion', '../../src/i18n', '../../src/store/useAppStore']) vi.doUnmock(name);
      vi.resetModules();
    }
  });
});
