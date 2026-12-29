/**
 * modelProtocolTestRun — 回归测试：模型协议试跑前置条件。
 */
import { describe, expect, it, vi } from 'vitest';
import type { ProviderModelSelection } from '../../src/types';
import { assertRealProtocolTestVariables, buildImageTestVariables, defaultVideoTestScenario, describeProtocolTestRunBlocker,
  buildVideoTestVariables, resolveProtocolTestRunDraft, videoTestReferences, pluginProtocolChoice, parsePluginProtocolChoice, nativeProtocolTestMessages } from '../../src/components/settings/modelProtocolTestRun';
import { getDefaultCustomProtocol } from '../../src/services/ai/modelProtocol';

const videoBuilder = vi.hoisted(() => vi.fn());
vi.mock('../../src/services/ai/generateVideo', () => ({ buildGeneralVideoProtocolVariables: videoBuilder }));

describe('模型协议试跑前置条件', () => {
  it('round trips stable plugin selections and refuses declarative fallback for plugin trials', () => {
    const ref = { pluginId: 'example.responses', presetId: 'responses' };
    expect(parsePluginProtocolChoice(pluginProtocolChoice(ref))).toEqual(ref);
    expect(parsePluginProtocolChoice('openai-responses')).toBeUndefined();
    expect(() => parsePluginProtocolChoice('plugin:example.responses/responses/extra')).toThrow();
    expect(() => resolveProtocolTestRunDraft('plugin', getDefaultCustomProtocol('text'), '{}')).toThrow('原生活动适配器');
  });
  it('preserves all five images and history from trial messages', () => {
    const messages = [{ role: 'system', content: '看图' }, { role: 'user', content: [{ type: 'text', text: '五图' },
      ...Array.from({ length: 5 }, (_, i) => ({ type: 'image_url', image_url: { url: `https://images.vendor.com/${i}.png` } }))] }];
    expect(nativeProtocolTestMessages({ messages })).toEqual(messages);
    expect(() => nativeProtocolTestMessages({ messages: [{ role: 'user', content: [{ type: 'video', url: 'x' }] }] })).toThrow('仅支持');
  });
  it('凭据与地址齐全的声明式协议可以试跑', () => {
    expect(describeProtocolTestRunBlocker('custom', 'sk-test', 'https://gw.example/v1')).toBeNull();
    expect(describeProtocolTestRunBlocker('openai-chat', 'sk-test', 'https://gw.example/v1')).toBeNull();
  });

  it('自动兼容不走声明式协议，没有东西可跑', () => {
    expect(describeProtocolTestRunBlocker('legacy', 'sk-test', 'https://gw.example/v1'))
      .toBe('legacy-preset');
  });

  it('缺地址或缺密钥时先报地址，空白字符不算填写', () => {
    expect(describeProtocolTestRunBlocker('custom', 'sk-test', '   ')).toBe('missing-base-url');
    expect(describeProtocolTestRunBlocker('custom', '  ', 'https://gw.example/v1'))
      .toBe('missing-api-key');
  });

  it('无效草稿阻止试跑，执行前重新解析当前 JSON', () => {
    const previous = getDefaultCustomProtocol('image');
    const edited = structuredClone(previous);
    edited.submit.path = '/new-images';
    expect(describeProtocolTestRunBlocker('custom', 'sk-test', 'https://gw.example', true))
      .toBe('invalid-draft');
    expect(resolveProtocolTestRunDraft('custom', previous, JSON.stringify(edited))).toEqual(edited);
    expect(() => resolveProtocolTestRunDraft('custom', previous, '{ invalid JSON')).toThrow();
    expect(() => resolveProtocolTestRunDraft('custom', previous, JSON.stringify(previous), true))
      .toThrow('请修正表单中的 JSON 错误');
  });
});

describe('真实图片试跑参数', () => {
  const model = {
    id: 'custom', name: '图片', category: 'image' as const, provider: 'custom-openai',
    imageCapability: {
      resolutions: ['1K', '2K'], defaultResolution: '1K', ratios: ['1:1', '3:2'], defaultRatio: '1:1',
      qualities: ['low', 'high'], defaultQuality: 'low', backgrounds: ['opaque', 'transparent'], defaultBackground: 'opaque',
    },
  };
  it('沿用正式生成的默认值、选项大小写和接口默认背景语义', async () => {
    expect(await buildImageTestVariables(model, {}, false)).toMatchObject({
      imageQuality: 'low', imageBackground: 'opaque', width: 1024, height: 1024, size: '1024x1024',
    });
    const changed = await buildImageTestVariables(model, {
      imageSize: '2k', aspectRatio: '3:2', imageQuality: 'HIGH', imageBackground: '', n: 2,
    }, false);
    expect(changed).toMatchObject({
      imageSize: '2K', aspectRatio: '3:2', imageQuality: 'high', size: '3072x2048', width: 3072, height: 2048, n: 2, batchCount: 2,
    });
    expect(changed.imageBackground).toBeUndefined();
  });
  it.each(['inlineReferences', 'referenceUrls'])('按实际映射的 %s 数组计数，保留重复项', async (field) => {
    const submit = { ...getDefaultCustomProtocol('image').submit, body: { refs: `{{${field}}}` } };
    const url = field === 'referenceUrls' ? 'https://cdn.local/a.png' : 'data:image/png;base64,YQ==';
    const limited = { ...model, imageCapability: { minImageReferences: 1, maxImageReferences: 1 } };
    const trial = (values: string[]) => buildImageTestVariables(limited, { [field]: values }, false, undefined, 'custom-openai', submit);
    await expect(trial([])).rejects.toThrow('至少需要 1 张');
    await expect(trial([url])).resolves.toMatchObject({ [field]: [url] });
    await expect(trial([url, url])).rejects.toThrow('最多支持 1 张');
    await expect(buildImageTestVariables({ ...limited, imageCapability: { supportsImageReference: false } },
      { [field]: [url] }, false, undefined, 'custom-openai', submit)).rejects.toThrow('不支持参考图');
  });

  it('同一批参考图的多个映射只计一次，来源不一致时停止试跑', async () => {
    const urls = ['https://cdn.local/a.png', 'https://cdn.local/b.png'];
    const submit = { ...getDefaultCustomProtocol('image').submit, body: { images: '{{imageUrls}}', refs: '{{referenceUrls}}' } };
    const limited = { ...model, imageCapability: { minImageReferences: 2, maxImageReferences: 2 } };
    const trial = (referenceUrls: string[]) => buildImageTestVariables(limited, {
      imageUrls: urls, referenceUrls,
    }, false, undefined, 'custom-openai', submit);
    await expect(trial([...urls])).resolves.toMatchObject({ referenceUrls: urls });
    await expect(trial(urls.slice(1))).rejects.toThrow('参考图来源不一致');
    await expect(trial([...urls].reverse())).rejects.toThrow('参考图来源不一致');
    await expect(trial([urls[0], urls[0]])).rejects.toThrow('参考图来源不一致');
  });

  it('只计入模板实际引用的字段和位置，单个映射不能靠无关字段凑够下限', async () => {
    const limited = { ...model, imageCapability: { minImageReferences: 2 } };
    const submit = { ...getDefaultCustomProtocol('image').submit, body: { refs: '{{referenceUrls.1}}' } };
    await expect(buildImageTestVariables(limited, {
      referenceUrls: ['https://cdn.local/1', 'https://cdn.local/2'], inlineReferences: ['data:image/png;base64,YQ=='],
    }, false, undefined, 'custom-openai', submit)).rejects.toThrow('至少需要 2 张');
  });

  it('自动构造 Google 图片块后按实际下标核对下限和上限，保留原始顺序', async () => {
    const imageUrls = ['data:image/png;base64,YQ==', 'data:image/jpeg;base64,Yg=='];
    const trial = (index: number, min: number, max: number) => buildImageTestVariables(
      { ...model, imageCapability: { minImageReferences: min, maxImageReferences: max } },
      { prompt: '提示', imageUrls }, false, undefined, 'custom-openai', {
        ...getDefaultCustomProtocol('image').submit, body: { parts: [`{{googleImageParts.${index}}}`] },
      },
    );
    await expect(trial(0, 1, 2)).rejects.toThrow('至少需要 1 张');
    await expect(trial(3, 1, 2)).rejects.toThrow('至少需要 1 张');
    await expect(trial(2, 2, 2)).rejects.toThrow('至少需要 2 张');
    await expect(trial(2, 1, 1)).resolves.toMatchObject({
      googleImageParts: [{ text: '提示' }, { inlineData: { data: 'YQ==' } }, { inlineData: { data: 'Yg==' } }],
    });
  });

  it('自动构造的 Google 图片块与直接引用的图片下标也要指向同一来源', async () => {
    const input = { imageUrls: ['data:image/png;base64,YQ==', 'data:image/png;base64,Yg=='] };
    const trial = (part: string) => buildImageTestVariables(model, input, false, undefined, 'custom-openai', {
      ...getDefaultCustomProtocol('image').submit, body: { image: '{{imageUrls.0}}', parts: [part] },
    });
    await expect(trial('{{googleImageParts.1}}')).resolves.toMatchObject(input);
    await expect(trial('{{googleImageParts.2}}')).rejects.toThrow('参考图来源不一致');
  });

  it('对照 Google 图片块和内嵌数组时忽略文本，但检查每个图片值', async () => {
    const submit = { ...getDefaultCustomProtocol('image').submit, body: { parts: '{{googleImageParts}}', refs: '{{inlineReferences}}' } };
    const limited = { ...model, imageCapability: { minImageReferences: 1, maxImageReferences: 1 } };
    const trial = (data: string) => buildImageTestVariables(limited, {
      googleImageParts: [{ text: '试跑' }, { inlineData: { mimeType: 'image/png', data } }],
      inlineReferences: ['data:image/png;base64,YQ=='],
    }, false, undefined, 'custom-openai', submit);
    await expect(trial('YQ==')).resolves.toMatchObject({ inlineReferences: ['data:image/png;base64,YQ=='] });
    await expect(trial('Yg==')).rejects.toThrow('参考图来源不一致');
  });

  it('原始图片列表与唯一映射的别名必须指向同一批图片', async () => {
    const submit = { ...getDefaultCustomProtocol('image').submit, body: { refs: '{{referenceUrls}}' } };
    const limited = { ...model, imageCapability: { minImageReferences: 1, maxImageReferences: 1 } };
    const url = 'https://cdn.local/a.png';
    const trial = (referenceUrls?: string[]) => buildImageTestVariables(limited, {
      imageUrls: [url], referenceUrls,
    }, false, undefined, 'custom-openai', submit);
    await expect(trial([url])).resolves.toMatchObject({ referenceUrls: [url] });
    await expect(trial()).rejects.toThrow('参考图来源不一致');
    await expect(trial(['https://cdn.local/b.png'])).rejects.toThrow('参考图来源不一致');
  });

  it.each(['imageUrls', 'referenceUrls'])('关闭 Base64 时在 %s 中拒绝手填图片数据，仍可发送网址', async (field) => {
    const submit = { ...getDefaultCustomProtocol('image').submit, body: { images: `{{${field}}}` } };
    const disabled = { ...model, imageCapability: { supportsDataUrlReference: false } };
    const trial = (url: string) => buildImageTestVariables(disabled, { [field]: [url] }, false, undefined, 'custom-openai', submit);
    await expect(trial('data:image/png;base64,YQ==')).rejects.toThrow('不支持 Base64 参考图');
    await expect(trial('  DATA:IMAGE/PNG;BASE64,YQ==')).rejects.toThrow('不支持 Base64 参考图');
    await expect(trial('https://cdn.local/photo.png')).resolves.toMatchObject({ [field]: ['https://cdn.local/photo.png'] });
    await expect(buildImageTestVariables(model, { [field]: ['data:image/png;base64,YQ=='] },
      false, undefined, 'custom-openai', submit)).resolves.toMatchObject({ [field]: ['data:image/png;base64,YQ=='] });
  });

  it('关闭 Base64 后，文件字段按下标单独上传，同一输入转发到普通字段仍须拦截', async () => {
    const submit = { ...getDefaultCustomProtocol('image').submit, bodyEncoding: 'multipart' as const };
    const imageUrls = ['data:image/png;base64,YQ==', 'https://cdn.local/b.png'];
    const disabled = { ...model, imageCapability: { supportsDataUrlReference: false } };
    const trial = (ref: string) => buildImageTestVariables(disabled, { imageUrls }, false, undefined, 'custom-openai', {
      ...submit, body: { image: { $file: '{{imageUrls.0}}' }, remaining: ref },
    });
    await expect(trial('{{imageUrls.1}}')).resolves.toMatchObject({ imageUrls });
    await expect(trial('{{imageUrls.0}}')).rejects.toThrow('不支持 Base64 参考图');
    await expect(trial('{{imageUrls}}')).rejects.toThrow('不支持 Base64 参考图');
  });

  it.each(['imageUrls', 'referenceUrls', 'inlineReferences'])('只对选中分支映射的 %s 下标做参考图校验，判断条件本身不占额度', async (name) => {
    const images = ['https://cdn.local/a.png', 'data:image/png;base64,YQ=='];
    const path = (i: number) => `{{${name}.${i}}}`;
    const gate = { $whenPresent: path(1), $value: { note: '有第二张' } };
    const skipped = { $whenPresent: path(2), $value: path(1) };
    const trial = (min: number, max: number, includeFirst: boolean) => buildImageTestVariables({
      ...model, imageCapability: { minImageReferences: min, maxImageReferences: max },
    }, { [name]: images }, false, undefined, 'custom-openai', {
      ...getDefaultCustomProtocol('image').submit,
      body: { refs: [...(includeFirst ? [path(0)] : []), gate, skipped] },
    });
    await expect(trial(2, 2, true)).rejects.toThrow('至少需要 2 张');
    await expect(trial(1, 1, true)).resolves.toMatchObject({ [name]: images });
    await expect(trial(1, 2, false)).rejects.toThrow('至少需要 1 张');
  });

  it('自动构造 Google 参考块后按生效下标计数，只有条件使用图片时不借用原列表', async () => {
    const imageUrls = ['data:image/png;base64,YQ==', 'data:image/png;base64,Yg=='];
    const trial = (condition: string) => buildImageTestVariables({
      ...model, imageCapability: { minImageReferences: 1, maxImageReferences: 1 },
    }, { imageUrls }, false, undefined, 'custom-openai', {
      ...getDefaultCustomProtocol('image').submit,
      body: { parts: [{ $whenPresent: condition, $value: '{{googleImageParts.1}}' }] },
    });
    await expect(trial('{{googleImageParts.3}}')).rejects.toThrow('至少需要 1 张');
    await expect(trial('{{googleImageParts.2}}')).resolves.toMatchObject({ imageUrls });
  });

  it.each(['n', 'batchCount', 'width', 'imageQuality'])('使用规范化后的 %s 决定是否提交额外参考图', async (key) => {
    const imageUrls = ['https://cdn.local/a.png', 'https://cdn.local/b.png'];
    await expect(buildImageTestVariables({
      ...model, imageCapability: { ...model.imageCapability, maxImageReferences: 1 },
    }, { imageUrls }, false, undefined, 'custom-openai', {
      ...getDefaultCustomProtocol('image').submit,
      body: { refs: ['{{imageUrls.0}}', { $whenPresent: `{{${key}}}`, $value: '{{imageUrls.1}}' }] },
    })).rejects.toThrow('最多支持 1 张');
  });

  it('检查普通字段前先补齐嵌在字符串里的尺寸和张数', async () => {
    const input = { imageUrls: ['https://cdn.local/a.png'] };
    await expect(buildImageTestVariables({
      ...model, imageCapability: { ...model.imageCapability, supportsDataUrlReference: false },
    }, input, false, undefined, 'custom-openai', {
      ...getDefaultCustomProtocol('image').submit,
      body: { ref: '{{imageUrls.0}}', note: '{{width}}x{{height}} at {{n}}' },
    })).resolves.toMatchObject({ ...input, n: 1 });
  });

  it('条件文件和普通字段共用下标只计一次，只有分支生效时才检查普通字段的 Base64', async () => {
    const imageUrls = ['data:image/png;base64,YQ=='];
    const trial = (condition: string) => buildImageTestVariables({
      ...model, imageCapability: { supportsDataUrlReference: false, minImageReferences: 1, maxImageReferences: 1 },
    }, { imageUrls }, false, undefined, 'custom-openai', {
      ...getDefaultCustomProtocol('image').submit, bodyEncoding: 'multipart',
      body: { files: [{ $file: '{{imageUrls.0}}' }, { $whenPresent: condition, $value: '{{imageUrls.0}}' }] },
    });
    await expect(trial('{{imageUrls.1}}')).resolves.toMatchObject({ imageUrls });
    await expect(trial('{{imageUrls.0}}')).rejects.toThrow('不支持 Base64');
  });

  it('跳过分支不引入别名冲突，生效后仍核对实际来源', async () => {
    const input = { imageUrls: ['https://cdn.local/a.png'], referenceUrls: ['https://cdn.local/b.png'] };
    const trial = (condition: string) => buildImageTestVariables(model, input, false, undefined, 'custom-openai', {
      ...getDefaultCustomProtocol('image').submit,
      body: { images: ['{{imageUrls.0}}', { $whenPresent: condition, $value: '{{referenceUrls.0}}' }] },
    });
    await expect(trial('{{imageUrls.1}}')).resolves.toMatchObject(input);
    await expect(trial('{{imageUrls.0}}')).rejects.toThrow('来源不一致');
  });

  it('原始列表只用于判断条件时，别名以实际生效的下标为准', async () => {
    const input = { imageUrls: ['https://cdn.local/a.png', 'https://cdn.local/b.png'], referenceUrls: ['https://cdn.local/a.png'] };
    const trial = (condition: string) => buildImageTestVariables({
      ...model, imageCapability: { minImageReferences: 1, maxImageReferences: 1 },
    }, input, false, undefined, 'custom-openai', {
      ...getDefaultCustomProtocol('image').submit,
      body: { refs: [{ $whenPresent: condition, $value: '{{referenceUrls.0}}' }] },
    });
    await expect(trial('{{imageUrls.1}}')).resolves.toMatchObject(input);
    await expect(trial('{{imageUrls.2}}')).rejects.toThrow('至少需要 1 张');
  });

  it('GET 试跑只计算查询参数等可发送字段，忽略不会提交的请求体', async () => {
    const input = { imageUrls: ['https://cdn.local/a.png', 'data:image/png;base64,YQ=='] };
    const trial = (ref: string) => buildImageTestVariables({
      ...model, imageCapability: { supportsDataUrlReference: false, minImageReferences: 1, maxImageReferences: 1 },
    }, input, false, undefined, 'custom-openai', {
      ...getDefaultCustomProtocol('image').submit, method: 'GET', query: { ref }, body: { images: '{{imageUrls}}' },
    });
    await expect(trial('{{imageUrls.0}}')).resolves.toMatchObject(input);
    await expect(trial('{{imageUrls.1}}')).rejects.toThrow('不支持 Base64');
  });

  it('试跑张数兼容两种变量名，省略时沿用模型下限，拒绝冲突值', async () => {
    const grouped = { ...model, imageCapability: { supportsBatch: true, minBatchCount: 2, maxBatchCount: 4 } };
    const trial = (params: Parameters<typeof buildImageTestVariables>[1]) => buildImageTestVariables(grouped, params, false);
    await expect(trial({})).resolves.toMatchObject({ n: 2, batchCount: 2 });
    await expect(trial({ batchCount: 3 })).resolves.toMatchObject({ n: 3, batchCount: 3 });
    await expect(trial({ n: 4, batchCount: 4 })).resolves.toMatchObject({ n: 4, batchCount: 4 });
    await expect(trial({ n: 3, batchCount: 2 })).rejects.toThrow('张数设置冲突');
  });
  it('用实际试跑张数检查模型上下限和单张限制', async () => {
    const grouped = { ...model, imageCapability: { supportsBatch: true, minBatchCount: 2, maxBatchCount: 4 } };
    await expect(buildImageTestVariables(grouped, { batchCount: 1 }, false)).rejects.toThrow('至少生成 2 张');
    await expect(buildImageTestVariables(grouped, { batchCount: 5 }, false)).rejects.toThrow('最多生成 4 张');
    const single = { ...model, imageCapability: { supportsBatch: false } };
    await expect(buildImageTestVariables(single, { batchCount: 2 }, false)).rejects.toThrow('最多生成 1 张');
  });
  it('显式空值或无效张数不能回落为默认值并发出试跑', async () => {
    for (const invalid of [null, false, '3', 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      for (const field of ['n', 'batchCount']) {
        await expect(buildImageTestVariables(model, { [field]: invalid }, false)).rejects.toThrow('正整数');
      }
    }
  });
  it('保留显式试跑像素和未声明能力的自定义变量', async () => {
    const explicit = { size: '768x512', width: 768, height: 512, imageBackground: 'TRANSPARENT' };
    expect(await buildImageTestVariables(model, explicit, false)).toMatchObject({ ...explicit, imageBackground: 'transparent' });
    expect(await buildImageTestVariables({ ...model, imageCapability: undefined }, explicit, false)).toEqual(explicit);
  });
  it('自定义协议也在请求前检查参考图下限、上限和纯文生图限制', async () => {
    const limited = { ...model, imageCapability: { minImageReferences: 1, maxImageReferences: 2 } };
    const imageUrls = ['https://cdn.local/1.png', 'https://cdn.local/2.png'];
    await expect(buildImageTestVariables(limited, {}, false)).rejects.toThrow('至少需要 1 张');
    await expect(buildImageTestVariables(limited, { imageUrls: [...imageUrls, imageUrls[0]] }, false)).rejects.toThrow('最多支持 2 张');
    await expect(buildImageTestVariables(limited, { imageUrls }, false)).resolves.toMatchObject({ imageUrls });
    const textOnly = { ...model, imageCapability: { supportsImageReference: false } };
    await expect(buildImageTestVariables(textOnly, { imageUrls }, false)).rejects.toThrow('不支持参考图');
  });
  it('沿用图片输出格式的默认值并在试跑前检查 GIF 参数和输入限制', async () => {
    const animated: ProviderModelSelection = { ...model, imageCapability: {
      ...model.imageCapability, outputFormats: ['png', 'gif'], defaultOutputFormat: 'png',
      squareOnlyOutputFormats: ['gif'], textOnlyOutputFormats: ['gif'],
      gifFrameCount: { min: 2, max: 16, default: 9 }, gifFrameDurationMs: { min: 20, max: 1000, step: 10, default: 200 },
      supportsGifTransparency: true,
    } };
    const trial = (params: Parameters<typeof buildImageTestVariables>[1]) => buildImageTestVariables(animated, params, false);
    const gif = { imageOutputFormat: 'GIF' };
    expect(await trial({})).toMatchObject({ imageOutputFormat: 'png' });
    expect(await trial(gif)).toMatchObject({ imageOutputFormat: 'gif', imageFrameCount: 9, imageFrameDurationMs: 200, imageTransparent: false });
    const explicit = { imageOutputFormat: 'gif', imageFrameCount: 8, imageFrameDurationMs: 320, imageTransparent: false };
    expect(await trial(explicit)).toMatchObject(explicit);
    await expect(trial({ ...gif, imageFrameCount: 17 })).rejects.toThrow('GIF帧数');
    await expect(trial({ ...gif, imageFrameDurationMs: 215 })).rejects.toThrow('GIF帧时长');
    await expect(trial({ ...gif, imageTransparent: 'false' })).rejects.toThrow('布尔值');
    await expect(trial({ ...gif, imageUrls: ['https://cdn.local/ref.png'] })).rejects.toThrow('仅支持文生');
    await expect(trial({ ...gif, aspectRatio: '3:2' })).rejects.toThrow('方图');
    await expect(trial({ imageFrameCount: 4 })).rejects.toThrow('仅适用于GIF');
    await expect(trial({ imageOutputFormat: 'jpg' })).rejects.toThrow('不属于');
  });
});

describe('真实视频试跑素材场景', () => {
  const input = { firstImage: 'https://media.vendor.com/first.png', lastImage: 'https://media.vendor.com/last.png',
    images: 'https://media.vendor.com/ref.png', videos: 'https://media.vendor.com/ref.mp4', audios: 'https://media.vendor.com/ref.mp3' };

  it('文生不发送旧素材，首尾帧和多参考保持互斥', () => {
    expect(videoTestReferences('text', input)).toEqual([]);
    expect(videoTestReferences('keyframe', input).map(({ role }) => role)).toEqual(['first_frame', 'last_frame']);
    const references = videoTestReferences('reference', input);
    expect(references.map(({ kind }) => kind)).toEqual(['image', 'video', 'audio']);
    expect(references.some(({ role }) => role === 'first_frame' || role === 'last_frame')).toBe(false);
  });

  it('没有真实素材、占位网址、非HTTP路径和携带凭据的链接不会发送', () => {
    expect(() => videoTestReferences('reference', { ...input, images: '', videos: '', audios: '' })).toThrow('至少一份');
    for (const firstImage of ['', 'https://cdn.example/ref.png', 'file:///private/ref.png', 'https://user:pass@media.vendor.com/ref.png']) {
      expect(() => videoTestReferences('keyframe', { ...input, firstImage })).toThrow();
    }
    expect(() => assertRealProtocolTestVariables({ imageUrls: ['https://cdn.example/ref.png'] })).toThrow('示例素材');
    expect(() => assertRealProtocolTestVariables({ prompt: '真实提示词' })).not.toThrow();
  });

  it('场景默认值只依据明确能力，不根据型号名推断', () => {
    const model = { id: 'known-looking-h3', provider: 'custom', name: 'H3', category: 'video' as const };
    expect(defaultVideoTestScenario(model)).toBe('text');
    expect(defaultVideoTestScenario({ ...model, videoCapability: { requiresReference: true, operations: ['video-to-video'] } })).toBe('reference');
    expect(defaultVideoTestScenario({ ...model, videoCapability: { operations: ['image-to-video'] } })).toBe('keyframe');
  });

  it('视频试跑识别静音别名，并拒绝冲突或非布尔音轨参数', async () => {
    const model = { id: 'video', provider: 'custom', name: 'Video', category: 'video' as const };
    const trial = (params: Parameters<typeof buildVideoTestVariables>[3]) => buildVideoTestVariables(model, 'text', input, params);
    videoBuilder.mockReset().mockReturnValue({});
    await trial({ disableAudio: true });
    expect(videoBuilder.mock.calls[0][1].generateAudio).toBe(false);
    await trial({ generateAudio: true, disableAudio: false });
    expect(videoBuilder.mock.calls[1][1].generateAudio).toBe(true);
    await trial({ disableAudio: false });
    expect(videoBuilder.mock.calls[2][1].generateAudio).toBeUndefined();
    await trial({});
    expect(videoBuilder.mock.calls[3][1].generateAudio).toBeUndefined();
    await expect(trial({ generateAudio: 'false' })).rejects.toThrow('布尔值');
    await expect(trial({ disableAudio: 1 })).rejects.toThrow('布尔值');
    await expect(trial({ generateAudio: true, disableAudio: true })).rejects.toThrow('冲突');
    await expect(trial({ generateAudio: false, disableAudio: false })).rejects.toThrow('冲突');
    expect(videoBuilder).toHaveBeenCalledTimes(4);
  });

  it('视频参数与角色交给共享构造器，不让旧JSON素材覆盖当前场景', async () => {
    videoBuilder.mockReset().mockReturnValue({ model: 'video', videoInputMode: 'text', firstImage: undefined, imageUrls: undefined });
    const model = { id: 'video', provider: 'custom', name: 'Video', category: 'video' as const,
      videoCapability: { resolutions: ['768P'], defaultResolution: '768P' } };
    const result = await buildVideoTestVariables(model, 'text', input, {
      prompt: 'my trial', duration: 5, aspectRatio: '16:9', videoResolution: 1280,
      firstImage: 'https://media.vendor.com/old.png', imageUrls: ['https://media.vendor.com/old.png'],
    });
    expect(videoBuilder).toHaveBeenCalledWith('video', expect.objectContaining({
      seedanceDuration: 5, seedanceRatio: '16:9', videoResolution: 1280,
    }), expect.objectContaining({ references: [], imageUrls: [], videoUrls: [], audioUrls: [] }), model.videoCapability);
    expect(result.firstImage).toBeUndefined();
    expect(result.imageUrls).toBeUndefined();
    videoBuilder.mockClear();
    await expect(buildVideoTestVariables(model, 'text', input, { duration: '5' })).rejects.toThrow('有限数值');
    expect(videoBuilder).not.toHaveBeenCalled();
  });
});
