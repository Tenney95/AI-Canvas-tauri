import { describe, expect, it, vi } from 'vitest';

const transport = vi.hoisted(() => ({ corsSafeFetch: vi.fn(), logAiResponse: vi.fn() }));
vi.mock('../../../src/services/ai/httpTransport', () => transport);

import { generateImagesBatch, inspectImagePromptLength } from '../../../src/services/ai/generateImage';
import { getProviderDefinition } from '../../../src/services/ai/providerCatalogService';
import { METASO_BASE_URL, METASO_H3_IMAGE } from '../../../src/services/ai/providers/metasoModelManifest';
import { useAppStore } from '../../../src/store/useAppStore';
import { jsonResponse, setupTransportFixture } from './transportFixture';

const connectionId = 'metaso-fixture';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAQAAAAEAAQAAAAB0CZXLAAAAH0lEQVR4nO3BAQ0AAADCoPdPbQ43oAAAAAAAAAAAvg0hAAAB8Wch7gAAAABJRU5ErkJggg==';
const local = 'asset://localhost/reference.png';

function configureMetaso(baseUrl = METASO_BASE_URL) {
  const catalogModel = getProviderDefinition('metaso')!.models!.find((model) => model.id === METASO_H3_IMAGE)!;
  const providerConfig = { name: '秘塔测试', catalogId: 'metaso', apiKey: 'selected-meta-key', baseUrl,
    selectedModels: [{ ...catalogModel, provider: connectionId }] };
  useAppStore.getState().saveProviderConfig(connectionId, providerConfig);
  const model = useAppStore.getState().config.generalModels!.find((item) => item.providerConfigId === connectionId)!;
  return { params: { provider: 'general', model: `general/${model.id}`, prompt: '为同一只纸船绘制水彩图' }, providerConfig };
}

function localPng() {
  return new Response(Uint8Array.from(atob(png), (character) => character.charCodeAt(0)),
    { headers: { 'Content-Type': 'image/png' } });
}

setupTransportFixture(transport.corsSafeFetch);

describe('秘塔 MiniMax-H3-Image 请求合同', () => {
  it.each([false, true])('经同一连接提交和续查，按调用方顺序混合参考图（直连=%s）', async (direct) => {
    const { params } = configureMetaso();
    const first = 'http://picture.example/first.png?fixture=keep';
    const last = 'https://picture.example/last.webp?signature=fixture';
    const localFetch = vi.mocked(globalThis.fetch).mockResolvedValueOnce(localPng());
    const resultUrl = 'https://files.example/result.png?signature=fixture';
    transport.corsSafeFetch.mockResolvedValueOnce(jsonResponse({ task_id: '924010985738629' }))
      .mockResolvedValueOnce(jsonResponse({ task: { id: '924010985738629', status: 'succeeded', content: { url: resultUrl } } }));

    await expect(generateImagesBatch({
      ...params, ...(direct ? { provider: connectionId, model: `${connectionId}/${METASO_H3_IMAGE}` } : {}),
      imageSize: '2K', aspectRatio: '21:9', image_urls: [first, local, last],
    }, 1)).resolves.toMatchObject({ failedCount: 0, results: [{ url: resultUrl, width: 3136, height: 1344 }] });

    const calls = transport.corsSafeFetch.mock.calls;
    expect(calls.map(([url, init]) => [url, init.method])).toEqual([
      [`${METASO_BASE_URL}/v2/image_generation`, 'POST'],
      [`${METASO_BASE_URL}/v2/query/image_generation/924010985738629`, 'GET'],
    ]);
    for (const [, init] of calls) expect(new Headers(init.headers).get('Authorization')).toBe('Bearer selected-meta-key');
    expect(localFetch).toHaveBeenCalledExactlyOnceWith(local, expect.anything());
    const body = JSON.parse(String(calls[0][1].body));
    expect(body).toMatchObject({
      model: METASO_H3_IMAGE, size: '3136x1344', output_format: 'png',
      images: [first, `data:image/png;base64,${png}`, last].map((image_url) => ({ image_url })),
      prompt: expect.stringContaining('<Picture 1>…<Picture 3>'),
    });
    expect(body).not.toHaveProperty('image_urls');
  });

  it('在读取素材之前拒绝带用户名密码的地址、未绑定的文件 ID、过多参考图和未确认的 API 基地址', async () => {
    const { params } = configureMetaso();
    await expect(generateImagesBatch({ ...params, image_urls: [local, 'https://user:password@picture.example/ref.png'] }, 1))
      .rejects.toThrow('无账号密码');
    await expect(generateImagesBatch({ ...params, image_urls: [local, 'mm_file://924010985738630'] }, 1))
      .rejects.toThrow('须为本机图片');
    await expect(generateImagesBatch({ ...params, image_urls: [local, 'https://picture.example/1.png',
      'https://picture.example/2.png', 'https://picture.example/3.png'] }, 1)).rejects.toThrow('最多支持 3 张参考图');
    const wrong = configureMetaso('https://other.example/api/minimax');
    await expect(generateImagesBatch({ ...wrong.params, image_urls: [local] }, 1)).rejects.toThrow('秘塔');
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(transport.corsSafeFetch).not.toHaveBeenCalled();
  });

  it('本机参考图尺寸不足时不会提交', async () => {
    const { params } = configureMetaso();
    const smallPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j8Z0AAAAASUVORK5CYII=';
    await expect(generateImagesBatch({ ...params, image_urls: [`data:image/png;base64,${smallPng}`] }, 1))
      .rejects.toThrow('宽高须为 256–5760 像素');
    expect(transport.corsSafeFetch).not.toHaveBeenCalled();
  });

  it('参考图读取时换 Key 后停止提交', async () => {
    const { params, providerConfig } = configureMetaso();
    vi.mocked(globalThis.fetch).mockImplementationOnce(async () => {
      useAppStore.getState().saveProviderConfig(connectionId, { ...providerConfig, apiKey: 'replaced-meta-key' });
      return localPng();
    });
    await expect(generateImagesBatch({ ...params, image_urls: [local] }, 1)).rejects.toThrow('秘塔连接在准备参考图期间已变化');
    expect(transport.corsSafeFetch).not.toHaveBeenCalled();
  });

  it('按 2000 字符限制预检和提交，查询失败保留秘塔任务的错误消息', async () => {
    const { params } = configureMetaso();
    const long = { ...params, prompt: '纸'.repeat(2001), image_urls: [local] };
    await expect(inspectImagePromptLength(long)).resolves.toMatchObject({ maxCharacters: 2000 });
    await expect(generateImagesBatch(long, 1)).rejects.toMatchObject({ name: 'ImagePromptOverflowError', maxCharacters: 2000 });
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(transport.corsSafeFetch).not.toHaveBeenCalled();

    transport.corsSafeFetch.mockResolvedValueOnce(jsonResponse({ task_id: '924010985738629' }))
      .mockResolvedValueOnce(jsonResponse({ task: { id: '924010985738629', status: 'failed', error_message: '原图片任务失败' } }));
    await expect(generateImagesBatch(params, 1)).rejects.toThrow('原图片任务失败');
    expect(transport.corsSafeFetch).toHaveBeenCalledTimes(2);
  });
});
