import type { Node } from '@xyflow/react';
import { beforeEach, expect, it } from 'vitest';
import { generateImagesBatch } from '../../src/services/ai/generateImage';
import { generateVideo } from '../../src/services/ai/generateVideo';
import { mediaProviderRegistry } from '../../src/services/ai/mediaProviderRegistry';
import { nativeMediaInputMaterial } from '../../src/services/ai/nativeMedia/nativeMediaInput';
import { videoInputFingerprint } from '../../src/services/videoBatchPlanning';
import { useAppStore } from '../../src/store/useAppStore';
import type { BaseNodeData, NodeType } from '../../src/types';
import type { VideoGenerationReferenceInput } from '../../src/types/aiTypes';
import { emptyDramaAssetLibrary, type DramaScene } from '../../src/types/dramaAssets';

const provider = 'test-script-image-references';
const imageUrl = (id: string) => `https://cdn.example/${id}.png`;
const nonce = process.env.AI_CANVAS_VERIFY_NONCE ?? 'script-image-reference';
const prompt = '@{script:整份剧本} @{repeat:外层也引用同一张图}';
const scripts = ['ai-text', 'ai-markdown'] as const;

function node(id: string, type: NodeType, data: Partial<BaseNodeData> = {}): Node<BaseNodeData> {
  return { id, type, position: { x: 0, y: 0 }, data: { type, label: id, ...data } };
}

function configureScript(type: typeof scripts[number], output: string) {
  const harbor: DramaScene = {
    kind: 'scene', id: 'harbor', name: '港口', key: 'harbor', summary: '', visualNotes: '',
    importance: 'main', confirmed: true, source: 'manual', createdAt: 0, updatedAt: 0,
    primaryReferenceImageId: 'wide', referenceImages: [
      { id: 'wide', label: '全景', prompt: '', imageUrl: imageUrl('scene'), createdAt: 0, updatedAt: 0 },
    ],
  };
  useAppStore.setState({
    dramaAssets: { ...emptyDramaAssetLibrary(), scenes: [harbor] },
    nodes: [
      node('image', 'ai-image', { prompt, model: `${provider}/image`, provider }),
      node('video', 'ai-video', { prompt, model: `${provider}/video`, provider }),
      node('script', type, { output }),
      node('another-script', 'ai-markdown', { output: '不应出现的第二层正文 @{deep:第二层画面}' }),
      node('dialogue', 'ai-audio', { audioUrl: 'https://cdn.example/dialogue.wav' }),
      node('motion', 'ai-video', { videoUrl: 'https://cdn.example/motion.mp4' }),
      node('same-asset', 'source-image', { imageUrl: imageUrl('repeat') }),
      ...['direct', 'repeat', 'literal', 'deep'].map((id) => node(id, 'source-image', { imageUrl: imageUrl(id) })),
    ],
  });
}

function captureRequests() {
  const imageRequests: Array<{ prompt: string; imageUrls: string[] }> = [];
  const videoRequests: VideoGenerationReferenceInput[] = [];
  const unregister = mediaProviderRegistry.register({
    providerId: provider, capabilities: ['image', 'video'],
    async generateImage({ prompt: requestPrompt, imageUrls }) {
      imageRequests.push({ prompt: requestPrompt, imageUrls });
      return { requestedCount: 1, failedCount: 0, results: [{ url: imageUrl('result'), width: 1024, height: 1024 }] };
    },
    async generateVideo({ resolveReferenceInput }) {
      videoRequests.push(await resolveReferenceInput());
      return { url: 'https://cdn.example/result.mp4' };
    },
  });
  return { imageRequests, videoRequests, unregister };
}

beforeEach(() => { useAppStore.setState(useAppStore.getInitialState(), true); });

it.each(scripts)('在图片和视频生成中展开 %s 的直接参考图且仅展开一层', async (type) => {
  configureScript(type, [
    `${nonce} @{direct:节点参考图} @drama{harbor#wide:港口} @{repeat:重复参考图} @{same-asset:另一节点同图}`,
    '其他内容 @{another-script:第二份脚本} @{dialogue:对白} @{motion:动作}',
    '未登记的远程文件 @asset{https%3A%2F%2Fcdn.example%2Funtrusted.png}',
    ...(type === 'ai-markdown' ? [
      '`@{literal:代码示例，不是参考图}`',
      '`@refmod{字面工作流引用}`',
      '```text',
      '@{literal:围栏示例，不是参考图}',
      '```',
    ] : []),
    '',
    '## 待补参考图',
    '- 场景「缺图场景」未找到参考图，请先生成或导入，再回来 @ 对应图片。',
  ].join('\n'));
  const { imageRequests, videoRequests, unregister } = captureRequests();
  try {
    await generateImagesBatch({ provider, model: `${provider}/image`, nodeId: 'image', prompt,
      imageSize: '1K', aspectRatio: '1:1' }, 1);
    await generateVideo({ provider, model: `${provider}/video`, nodeId: 'video', prompt });
    const expected = [imageUrl('direct'), imageUrl('scene'), imageUrl('repeat')];
    expect(imageRequests).toHaveLength(1);
    expect(videoRequests).toHaveLength(1);
    expect(imageRequests[0].imageUrls).toEqual(expected);
    expect(imageRequests[0].prompt).not.toContain('图片4');
    expect(videoRequests[0].imageUrls).toEqual(expected);
    expect(videoRequests[0].audioUrls).toEqual([]);
    expect(videoRequests[0].videoUrls).toEqual([]);
    for (const request of [...imageRequests, ...videoRequests]) {
      expect(request.prompt).toContain(nonce);
      expect(request.prompt).not.toContain('不应出现的第二层正文');
      expect(request.prompt).not.toContain('待补参考图');
      if (type === 'ai-markdown') expect(request.prompt).toContain('`@{literal:代码示例，不是参考图}`');
    }
    if (process.env.AI_CANVAS_VERIFY_NONCE) process.stdout.write(`script references ${type}: ${nonce}; ${expected.join(', ')}\n`);
  } finally { unregister(); }
});

it('脚本中删除的库内选图在图片和视频请求发出前报错', async () => {
  configureScript('ai-markdown', `${nonce} @drama{harbor#removed:已删除的港口图片}`);
  const { imageRequests, videoRequests, unregister } = captureRequests();
  try {
    const result = await Promise.allSettled([
      generateImagesBatch({ provider, model: `${provider}/image`, nodeId: 'image', prompt,
        imageSize: '1K', aspectRatio: '1:1' }, 1),
      generateVideo({ provider, model: `${provider}/video`, nodeId: 'video', prompt }),
    ]);
    for (const item of result) expect(item).toMatchObject({ status: 'rejected', reason: { message: expect.stringMatching(/参考图.*失效/) } });
    expect(imageRequests).toEqual([]);
    expect(videoRequests).toEqual([]);
  } finally { unregister(); }
});

it('视频批次和原生回执的输入身份能区分一层参考图的变化', () => {
  configureScript('ai-markdown', `${nonce} @{direct:当前参考} @{another-script:第二份脚本}`);
  const fingerprint = () => {
    const state = useAppStore.getState();
    const target = state.nodes.find((item) => item.id === 'video')!;
    return {
      batch: videoInputFingerprint(target, state),
      native: nativeMediaInputMaterial(target, state, 'media-input-v3'),
    };
  };
  const replaceImage = (id: string) => useAppStore.setState((state) => ({
    nodes: state.nodes.map((item) => item.id === id
      ? { ...item, data: { ...item.data, imageUrl: imageUrl(`${id}-updated`) } } : item),
  }));
  const initial = fingerprint();
  replaceImage('deep');
  expect(fingerprint()).toEqual(initial);
  replaceImage('direct');
  const changed = fingerprint();
  expect(changed.batch).not.toBe(initial.batch);
  expect(changed.native).not.toBe(initial.native);
});

it('脚本中的可移植 @asset{project:...} 识别为有效参考图，@asset{missing:...} 降级为需重新选择而不读取本机文件', async () => {
  const { referencedScripts } = await import('../../src/services/ai/scriptImageReferences');
  const scriptNode = node('script', 'ai-markdown', {
    output: '参考 @asset{project:media%2Fhero.png} 与 @asset{missing:old.png}',
  });
  const scriptsList = referencedScripts('@{script:剧本}', [scriptNode]);
  expect(scriptsList).toHaveLength(1);
  expect(scriptsList[0].mentions[0]).toMatchObject({
    label: 'hero.png',
    reference: { kind: 'asset', id: 'project:media/hero.png', label: 'hero.png' },
  });
  expect(scriptsList[0].mentions[1]).toMatchObject({
    label: 'old.png（需重新选择）',
    reference: undefined,
  });
});
