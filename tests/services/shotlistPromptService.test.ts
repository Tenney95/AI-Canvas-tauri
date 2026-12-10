/**
 * shotlistPromptService — 回归测试：分镜表精确镜头提示词。
 */
import { describe, expect, it, vi } from 'vitest';
import * as imageCrops from '../../src/components/nodes/shared/image/imageUtils';
import type { BaseNodeData } from '../../src/types';
import { buildShotlistRowMentionId, parseShotlistRowMentionId } from '../../src/types/shotlist';
import { applyGenerationCameraPrompt, expandShotlistRowMentions, resolveSingleShotlistRowReference } from '../../src/services/shotlistPromptService';
import { useAppStore } from '../../src/store/useAppStore';
import { resolvePromptToChatContent, resolvePromptWithImageRefs, resolvePromptWithMediaRefs } from '../../src/services/ai/promptResolver';
import { resolveNodeReferences } from '../../src/services/nodeReferenceService';

const sheet = (): { id: string; data: BaseNodeData } => ({ id: 'sheet', data: {
  type: 'ai-shotlist', label: '本集分镜', shotlistRows: [
    { id: 'stable-row', shotNo: '1', shotSize: '近景', camera: '缓慢推近', content: '她放下杯子。@drama{character:小绘}',
      dialogue: '小绘：先别删。', audio: '杯子轻响，音乐渐弱', duration: 4, note: '保持同一空间',
      frame: { nodeId: 'frame', kind: 'image' } },
    { id: 'other-row', shotNo: '2', content: '另一个镜头，不应展开' },
  ],
} });
const frame: { id: string; data: BaseNodeData } = { id: 'frame', data: {
  type: 'source-image', label: '桌面', imageUrl: 'private-image-url', filePath: 'private-file-path',
} };
const mention = '@{sheet/shot/stable-row:本集分镜·第1镜}';

it('对话和生成请求各自裁一次同一格，重复引用沿用第一次的图片编号', async () => {
  const urls = ['data:image/png;base64,QQ==', 'data:image/png;base64,Qg=='];
  const crop = vi.spyOn(imageCrops, 'cropImageCell').mockImplementation(async (_url, col) => ({
    dataUrl: urls[col], width: 1, height: 1,
  }));
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({ nodes: [{ id: 'grid', type: 'ai-storyboard', position: { x: 0, y: 0 },
    data: { type: 'ai-storyboard', label: '分镜', imageUrl: 'grid.png', storyboardRows: 1, storyboardCols: 2 } }] });
  const prompt = '@{grid/cell/1:右} @{grid/cell/0:左} @{grid/cell/1:再看右格}';
  try {
    const chat = await resolvePromptToChatContent(prompt);
    expect(chat.textContent).toBe('图片1 图片2 图片1');
    expect(chat.content).toEqual([{ type: 'text', text: chat.textContent },
      ...[urls[1], urls[0]].map((url) => ({ type: 'image_url', image_url: { url } }))]);
    expect(crop.mock.calls.map(([, col]) => col)).toEqual([1, 0]);
    crop.mockClear();
    const generation = await resolvePromptWithMediaRefs(prompt, { preserveBindings: true });
    expect(generation.prompt).toBe(chat.textContent);
    expect(generation.imageUrls).toEqual([urls[1], urls[0]]);
    expect(generation.segments?.flatMap((part) => typeof part === 'string' ? [] : [part.reference.url])).toEqual([urls[1], urls[0], urls[1]]);
    expect(crop.mock.calls.map(([, col]) => col)).toEqual([1, 0]);
  } finally {
    crop.mockRestore();
    useAppStore.setState(useAppStore.getInitialState(), true);
  }
});

it('不同分镜格共用覆盖图时按实际图片编号，并保留每次引用的分镜格', async () => {
  const shared = 'data:image/png;base64,QQ==', other = 'data:image/png;base64,Qg==';
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({ nodes: [{ id: 'grid', type: 'ai-storyboard', position: { x: 0, y: 0 },
    data: { type: 'ai-storyboard', label: '分镜', storyboardRows: 1, storyboardCols: 3,
      storyboardOverrides: [{ url: shared }, { url: other }, { url: shared }] } }] });
  const prompt = '原文图片3 @{grid/cell/2:右} @{grid/cell/0:左} @{grid/cell/1:中} @{grid/cell/0:再看左格}';
  const expected = '原文图片3 图片1 图片1 图片2 图片1';
  try {
    const image = await resolvePromptWithImageRefs(prompt);
    expect(image.prompt).toBe(expected);
    expect(image.imageUrls).toEqual([shared, other]);
    const video = await resolvePromptWithMediaRefs(prompt, { preserveBindings: true });
    expect(video.prompt).toBe(expected);
    expect(video.imageUrls).toEqual(image.imageUrls);
    expect(video.segments?.flatMap((part) => typeof part === 'string' ? [] : [part.reference.sourceNodeId]))
      .toEqual(['grid/cell/2', 'grid/cell/0', 'grid/cell/1', 'grid/cell/0']);
    const chat = await resolvePromptToChatContent(prompt);
    expect(chat.textContent).toBe(expected);
    expect(chat.content).toEqual([{ type: 'text', text: expected },
      ...[shared, other].map((url) => ({ type: 'image_url', image_url: { url } }))]);
  } finally {
    useAppStore.setState(useAppStore.getInitialState(), true);
  }
});

describe('分镜表精确镜头提示词', () => {
  it.each([
    ['文生视频', '', 'integrated_multimodal_description'],
    ['首帧', 'For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.', 'integrated_multimodal_description'],
    ['首尾帧', 'How the reference pictures align with the target video — Picture 1 (from Shot 1) aligns with the 0.00-second mark of the target video; Picture 2 (from Shot 1) aligns with the 8.00-second mark of the target video.', 'integrated_multimodal_description'],
    ['尾帧', 'How the reference pictures align with the target video — <Picture 1> (from [Shot 1]) aligns with the 6.00-second mark of the target video.', 'integrated_multimodal_description'],
    ['参考', 'subject_definitions: <Subject 1> is a woman.\n\nsummary: A woman speaks.\n\nretention_analysis: Keep her appearance.', 'detailed_description'],
  ])('H3 %s 只在画面段合并一次最新摄影参数', (_mode, prefix, visualSection) => {
    const text = [prefix, `${visualSection}: [Shot 1] She says <d>[Chinese] 回家吧。</d> against soft shadows.`,
      'overall_soundscape: Light wind.', 'non_diegetic_music: N/A'].filter(Boolean).join('\n\n');
    const settings = { cinematography: { cameraId: 'arri-alexa-35', depthOfField: 'shallow' as const } };
    const result = applyGenerationCameraPrompt(text, [], settings);
    const [visual, sound] = result.split('overall_soundscape:');
    expect(visual).toContain('camera reference: ARRI ALEXA 35');
    expect(visual).toContain('<d>[Chinese] 回家吧。</d>');
    expect(sound).toBe(' Light wind.\n\nnon_diegetic_music: N/A');
    expect(applyGenerationCameraPrompt(result, [], settings)).toBe(result);

    const edited = applyGenerationCameraPrompt(result, [], { cinematography: { depthOfField: 'deep' } });
    expect(edited.match(/Camera settings:/g)).toHaveLength(1);
    expect(edited).not.toContain('ARRI ALEXA 35');
    expect(edited.split('overall_soundscape:')[0]).toContain('deep depth of field');
    expect(text).not.toContain('Camera settings:');
  });

  it('普通视频与精确镜头引用都编译视频自己的器材和效果，覆盖只写入本次请求', () => {
    const node = sheet();
    node.data.shotlistCinematography = { cameraId: 'arri-alexa-35', focalLengthMm: 85, apertureT: 2.8 };
    const cameraSettings = { cinematography: { lensId: 'laowa-proteus-blue', focalLengthMm: 35, apertureT: null, flare: 'subtle' as const } };
    const ordinary = applyGenerationCameraPrompt('霓虹夜景', [], cameraSettings);
    expect(ordinary).toContain('Camera settings: lens reference: Laowa Proteus');
    expect(ordinary).toContain('blue horizontal flares');
    const linked = applyGenerationCameraPrompt(mention, [node, frame], cameraSettings);
    expect(linked).toContain('ARRI ALEXA 35');
    expect(linked).toContain('35mm focal length');
    expect(linked.match(/摄影设定：/g)).toHaveLength(1);
    expect(linked).not.toMatch(/85mm|working aperture|Camera settings:/);
    expect(node.data.shotlistCinematography.focalLengthMm).toBe(85);
  });

  it('整表的图片和视频引用逐镜合并摄影覆盖，保留原有解析入口', async () => {
    const node = sheet();
    node.data.shotlistCinematography = { cameraId: 'arri-alexa-35', lensId: 'cooke-s4', focalLengthMm: 35, apertureT: 2.8 };
    node.data.shotlistRows = node.data.shotlistRows!.map((row) => ({ ...row, content: '保留画面', frame: null,
      cinematography: row.id === 'stable-row' ? { focalLengthMm: 50 } : undefined }));
    useAppStore.setState(useAppStore.getInitialState(), true);
    useAppStore.setState({ nodes: [{ ...node, type: 'ai-shotlist', position: { x: 0, y: 0 } }] });
    const cameraSettings = { lens: '85mm' as const, aperture: 'f/8' as const };
    const raw = applyGenerationCameraPrompt('@{sheet:整表} 保留附加要求', [node], cameraSettings);
    const video = await resolvePromptWithMediaRefs(raw, { cameraSettings });
    const image = await resolvePromptWithImageRefs(raw, { cameraSettings });
    for (const prompt of [video.prompt, image.prompt]) {
      expect(prompt.match(/85mm portrait lens/g)).toHaveLength(2);
      expect(prompt).toContain('保留附加要求');
      expect(prompt).toContain('ARRI ALEXA 35');
      expect(prompt).not.toMatch(/working aperture T|50mm focal length|35mm focal length|Camera settings:/);
    }
  });

  it('读取最新整表摄影和单镜覆盖，生成节点显式参数只合并一次', () => {
    const node = sheet();
    node.data.shotlistCinematography = { cameraId: 'arri-alexa-35', lensId: 'cooke-s4', focalLengthMm: 35, apertureT: 2.8 };
    node.data.shotlistRows![0].cinematography = { focalLengthMm: 50 };
    const initial = applyGenerationCameraPrompt(mention, [node, frame]);
    expect(initial).toContain('ARRI ALEXA 35');
    expect(initial).toContain('50mm focal length');
    node.data.shotlistCinematography.cameraId = 'sony-venice-2';
    const overridden = applyGenerationCameraPrompt(`${mention}\n保留补充`, [node, frame], { lens: '85mm', aperture: 'f/8' }, 12);
    expect(overridden).toContain('SONY VENICE 2');
    expect(overridden).toContain('85mm portrait lens');
    expect(overridden).toContain('f/8 aperture');
    expect(overridden).toContain('镜头时长：12秒');
    expect(overridden).toContain('保留补充');
    expect(overridden.match(/摄影设定：/g)).toHaveLength(1);
    expect(overridden).not.toMatch(/50mm focal length|working aperture T|Camera settings:/);
    expect(applyGenerationCameraPrompt('普通提示词', [], { lens: '35mm' })).toBe('普通提示词\n\nCamera settings: 35mm cinematic lens.');
  });

  it('只融合所选镜头并保留额外要求和真实素材引用，不复制路径或整表', () => {
    const result = expandShotlistRowMentions(`${mention}\n补充：保持暖光`, [sheet(), frame]);
    for (const value of ['景别：近景', '运镜：缓慢推近', '她放下杯子', '小绘：先别删。', '杯子轻响', '镜头时长：4秒', '保持同一空间', '补充：保持暖光']) {
      expect(result).toContain(value);
    }
    expect(result).toContain('@drama{character:小绘}');
    expect(result).toContain('@{frame:桌面}');
    expect(result).not.toMatch(/另一个镜头|private-/);
    expect(expandShotlistRowMentions(`@{sheet:整表} ${mention}\n保持暖光`, [sheet(), frame])).not.toContain('另一个镜头');
  });

  it('按稳定 ID 读取最新内容，重排和改镜号不串镜，实际视频时长可覆盖计划时长', () => {
    const node = sheet();
    node.data.shotlistRows = [node.data.shotlistRows![1], { ...node.data.shotlistRows![0], shotNo: '7', dialogue: '小绘：留着吧。' }];
    const result = expandShotlistRowMentions(mention, [node, frame], { durationSeconds: 12 });
    expect(result).toContain('镜头：7');
    expect(result).toContain('小绘：留着吧。');
    expect(result).toContain('镜头时长：12秒');
    expect(result).not.toContain('镜头时长：4秒');
  });

  it('成片回填不会把自己的视频当输入，缺失或未就绪参考图片明确报错', () => {
    const node = sheet();
    node.data.shotlistRows![0].frame = { nodeId: 'made-video', kind: 'video' };
    expect(expandShotlistRowMentions(mention, [node])).not.toContain('made-video');
    node.data.shotlistRows![0].frame = { nodeId: 'missing-image', kind: 'image' };
    expect(() => expandShotlistRowMentions(mention, [node])).toThrow('参考图片');
    expect(() => expandShotlistRowMentions(mention, [sheet(), { ...frame, data: { ...frame.data, imageUrl: '' } }])).toThrow('尚未就绪');
  });

  it('删表、删镜、循环和畸形 ID 不会退化成整表或静默漏引用', () => {
    expect(() => expandShotlistRowMentions(mention, [])).toThrow('已删除');
    expect(() => expandShotlistRowMentions('@{sheet/shot/missing:不存在}', [sheet()])).toThrow('已删除');
    expect(() => expandShotlistRowMentions('@{sheet/shot/%ZZ:坏编码}', [sheet()])).toThrow('格式无效');
    const node = sheet();
    node.data.shotlistRows![0].frame = null;
    node.data.shotlistRows![0].content = mention;
    expect(() => expandShotlistRowMentions(mention, [node])).toThrow('循环');
    node.data.shotlistRows![0].content = '@{sheet:所属整表}';
    expect(() => expandShotlistRowMentions(mention, [node])).toThrow('循环');
    expect(() => expandShotlistRowMentions('@{sheet/shot/stable-row}', [node])).toThrow('格式无效');
  });

  it('标识支持编码、空展示标签和重复同镜引用，多镜不猜时长来源', () => {
    const id = buildShotlistRowMentionId('sheet', 'row/含:标记');
    expect(parseShotlistRowMentionId(id)).toEqual({ nodeId: 'sheet', rowId: 'row/含:标记' });
    expect(resolveSingleShotlistRowReference(`${mention} ${mention}`, [sheet()])).toMatchObject({ nodeId: 'sheet', rowId: 'stable-row' });
    expect(resolveSingleShotlistRowReference(`${mention} @{sheet/shot/other-row:2}`, [sheet()])).toBeUndefined();
    expect(expandShotlistRowMentions('@{sheet/shot/stable-row:}', [sheet(), frame])).toContain('运镜：缓慢推近');
    expect(expandShotlistRowMentions('普通 /shot/ 说明', [])).toBe('普通 /shot/ 说明');
  });

  it('视频、对话和旧工作流解析同一镜时，保留库图与节点图的顺序且不带入其他镜头', async () => {
    // 内联图片不产生文件读取、下载或上传，三条路径均使用真实解析器。
    const urls = { character: 'data:image/png;base64,Y2hhcmFjdGVy', frame: 'data:image/png;base64,ZnJhbWU=',
      other: 'data:image/png;base64,b3RoZXI=' };
    const source = sheet();
    source.data.shotlistRows![0].content = '@drama{character:小绘} 放下杯子，桌面构图参考 @{frame:桌面}。';
    source.data.shotlistRows![1].content = '另一个镜头不应展开 @{other-image:别的画面}';
    useAppStore.setState(useAppStore.getInitialState(), true);
    useAppStore.setState({ currentProjectId: 'episode', nodes: [
      { ...source, type: 'ai-shotlist', position: { x: 0, y: 0 } },
      { id: 'frame', type: 'source-image', position: { x: 0, y: 0 },
        data: { type: 'source-image', label: '桌面', imageUrl: urls.frame } },
      { id: 'character-image', type: 'source-image', position: { x: 0, y: 0 },
        data: { type: 'source-image', label: '小绘参考', imageUrl: urls.character } },
      { id: 'other-image', type: 'source-image', position: { x: 0, y: 0 },
        data: { type: 'source-image', label: '别的画面', imageUrl: urls.other } },
    ], dramaAssets: { version: 2, scenes: [], props: [], characters: [
      { id: 'character', kind: 'character', name: '小绘', key: '小绘', identity: '女主角', summary: '', visualNotes: '',
        importance: 'main', confirmed: true, createdAt: 1, updatedAt: 1, source: 'manual', imageNodeId: 'character-image' },
    ] } });

    const video = await resolvePromptWithMediaRefs(`${mention}\n补充：暖光`, { preserveBindings: true });
    expect(video.imageUrls).toEqual([urls.character, urls.frame]);
    expect(video.references.map((reference) => reference.sourceNodeId)).toEqual(['character-image', 'frame']);
    const boundUrls = video.segments?.flatMap((segment) => typeof segment === 'string' ? [] : [segment.reference.url]);
    expect(boundUrls).toEqual([urls.character, urls.frame]);
    expect(video.prompt.indexOf('图片1')).toBeLessThan(video.prompt.indexOf('图片2'));

    const chat = await resolvePromptToChatContent(`${mention}\n补充：暖光`);
    expect(Array.isArray(chat.content)).toBe(true);
    if (Array.isArray(chat.content)) {
      expect(chat.content.flatMap((part) => part.image_url ? [part.image_url.url] : []))
        .toEqual([urls.character, urls.frame]);
    }
    expect(chat.textContent.indexOf('图片1')).toBeLessThan(chat.textContent.indexOf('图片2'));

    const workflow = resolveNodeReferences(`${mention}\n补充：暖光`);
    expect(workflow).toContain(urls.character);
    expect(workflow).toContain(urls.frame);
    for (const prompt of [video.prompt, chat.textContent, workflow]) {
      expect(prompt).toContain('小绘：先别删。');
      expect(prompt).toContain('杯子轻响，音乐渐弱');
      expect(prompt).toContain('补充：暖光');
      expect(prompt).not.toMatch(/另一个镜头|别的画面|other-image|@drama\{|\/shot\//);
    }
  });
});
