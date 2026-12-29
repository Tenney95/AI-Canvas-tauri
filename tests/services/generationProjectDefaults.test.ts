/**
 * generationProjectDefaults — 回归测试：未选择模型的 %s 节点提交项目默认工作流。
 */
import { beforeEach, expect, it, vi } from 'vitest';
import type { BaseNodeData } from '../../src/types';

const mocks = vi.hoisted(() => ({ image: vi.fn(), video: vi.fn(), audio: vi.fn() }));
vi.mock('../../src/services/aiService', () => ({
  generateImage: mocks.image, generateVideo: mocks.video, generateAudio: mocks.audio,
}));
import { useAppStore } from '../../src/store/useAppStore';
import { executeGeneration } from '../../src/services/generationService';
import { mediaSelectionIssue } from '../../src/services/generationInput';
import { RELAY_LAYER_MODES } from '../../src/services/ai/imageLayerModels';
import { METASO_BASE_URL } from '../../src/services/ai/providers/metasoModelManifest';

it.each(RELAY_LAYER_MODES)('分层作业 $id 按连接的基础图片型号复核，不能单独勾选内部作业标识', (relay) => {
  const choice = { id: relay.base, name: relay.base, provider: 'conn', category: 'image' as const };
  const config = useAppStore.getState().config;
  const connection = { name: '分层', apiKey: 'test', catalogId: relay.channel, selectedModels: [choice] };
  const check = (selectedModels: typeof connection.selectedModels) => mediaSelectionIssue('image', `conn/${relay.id}`, 'conn', {
    ...config, providers: { conn: { ...connection, selectedModels } },
  });
  expect(check([choice])).toBeUndefined();
  expect(check([])).toBe('模型配置已变化，请重新选择');
  expect(check([{ ...choice, id: relay.id }])).toBe('模型配置已变化，请重新选择');
});

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState(), true);
  for (const mock of Object.values(mocks)) mock.mockReset().mockRejectedValue(new Error('停止于提交边界'));
  useAppStore.setState({
    currentProjectId: 'project', projectLoadStatus: 'ready', showToast: vi.fn(), recordOutputHistory: vi.fn(),
    projects: [{ id: 'project', name: '项目', createdAt: 1, updatedAt: 1, settings: {
      defaultModels: { image: 'comfyui/image', video: 'comfyui/video', audio: 'comfyui/audio' },
    } }],
  });
});

it.each(['image', 'video', 'audio'] as const)('未选择模型的 %s 节点提交项目默认工作流', async (kind) => {
  const data: BaseNodeData = { type: `ai-${kind}`, label: '节点', prompt: '生成内容', provider: 'general' };
  useAppStore.setState({ nodes: [{ id: 'node', type: data.type, position: { x: 0, y: 0 }, data }] });
  await executeGeneration('node');
  expect(mocks[kind]).toHaveBeenCalledWith(expect.objectContaining({
    model: 'comfyui/workflow', provider: 'comfyui', workflowId: kind,
  }), undefined, expect.any(Function));
});

it.each([
  ['image', 'gpt-image-2', 'gptimage-2'], ['audio', 'gpt-4o-mini-tts', 'GPT-4o-mini-tts'],
  ['video', 'kling-v3', 'kling/v3'],
] as const)('提交 %s 时不能借用近似型号的勾选', async (kind, id, other) => {
  const data: BaseNodeData = { type: `ai-${kind}`, label: '节点', prompt: '正文', model: 'apimart/' + id, provider: 'apimart' };
  const item = { id, name: id, provider: 'apimart', category: kind };
  const near = { ...item, id: other };
  const provider = { name: '本地', apiKey: 'fixture', selectedModels: [near], catalogModels: [{ ...item, id: 'apimart/' + id }, near] };
  const config = { ...useAppStore.getState().config, providers: { apimart: provider } };
  useAppStore.setState({ config, nodes: [{ id: 'node', type: data.type, position: { x: 0, y: 0 }, data }] });
  await expect(executeGeneration('node')).resolves.toMatchObject({ success: false, message: '模型配置已变化，请重新选择' });
  expect(mocks[kind]).not.toHaveBeenCalled();
  expect(mediaSelectionIssue(kind, id, 'apimart', config)).toBe('模型配置已变化，请重新选择');
  expect(mediaSelectionIssue(kind, 'apimart/' + other, 'apimart', config)).toBeUndefined();
  expect(mediaSelectionIssue(kind, id, 'apimart', { ...config, providers: { apimart: {
    ...provider, catalogModels: undefined, visibleModelCategories: [],
  } } })).toBeUndefined();
});

it.each(['image', 'video', 'audio'] as const)('提交 %s 时区分取消勾选、手动改类、仅隐藏与旧配置', async (kind) => {
  const data: BaseNodeData = { type: `ai-${kind}`, label: '节点', prompt: '正文', model: 'apimart/chosen', provider: 'apimart' };
  const choice = { id: 'chosen', name: '同名', provider: 'apimart', category: kind };
  const config = useAppStore.getState().config;
  useAppStore.setState({ nodes: [{ id: 'node', type: data.type, position: { x: 0, y: 0 }, data }] });
  for (const selectedModels of [[], [{ ...choice, id: 'other' }], [{ ...choice, category: 'text' as const, categoryManual: true }]]) {
    useAppStore.setState({ config: { ...config, providers: { apimart: { name: '测试', apiKey: 'fixture', selectedModels } } } });
    await expect(executeGeneration('node')).resolves.toMatchObject({ success: false, message: '模型配置已变化，请重新选择' });
    expect(mocks[kind]).not.toHaveBeenCalled();
    expect(useAppStore.getState().nodes[0].data.model).toBe('apimart/chosen');
  }
  for (const selectedModels of [[{ ...choice, id: 'apimart/chosen' }], undefined]) {
    mocks[kind].mockClear();
    useAppStore.setState({ config: { ...config, providers: { apimart: {
      name: '测试', apiKey: 'fixture', visibleModelCategories: [], selectedModels,
    } } } });
    await executeGeneration('node');
    expect(mocks[kind]).toHaveBeenCalledWith(expect.objectContaining({ provider: 'apimart', model: 'apimart/chosen' }),
      undefined, expect.any(Function));
  }
});

it.each(['ai-image', 'ai-panorama', 'ai-animation'] as const)('%s 拒绝改成文本的通用图片型号', async (type) => {
  const data: BaseNodeData = { type, label: '图片', prompt: '正文', model: 'general/chosen', provider: 'general' };
  useAppStore.setState(({ config }) => ({
    nodes: [{ id: 'node', type, position: { x: 0, y: 0 }, data }],
    config: { ...config, generalModels: [{ id: 'chosen', name: '模型', modelId: 'raw', category: 'text', providerConfigId: 'custom' }] },
  }));
  await expect(executeGeneration('node')).resolves.toMatchObject({ success: false, message: '模型配置已变化，请重新选择' });
  expect(mocks.image).not.toHaveBeenCalled();
});

it.each(['image', 'video', 'audio'] as const)('明确选择的 %s 模型不被项目工作流覆盖', async (kind) => {
  const data: BaseNodeData = { type: `ai-${kind}`, label: '节点', prompt: '生成内容', model: 'general/explicit', provider: 'general' };
  useAppStore.setState({ nodes: [{ id: 'node', type: data.type, position: { x: 0, y: 0 }, data }] });
  await executeGeneration('node');
  expect(mocks[kind]).toHaveBeenCalledWith(expect.objectContaining({
    model: 'general/explicit', provider: 'general', workflowId: undefined,
  }), undefined, expect.any(Function));
});

it.each(['image', 'video', 'audio'] as const)('通过 Store 新建 %s 节点后生成仍使用继承的工作流', async (kind) => {
  useAppStore.getState().addNode({ id: 'node', type: `ai-${kind}`, position: { x: 0, y: 0 },
    data: { type: `ai-${kind}`, label: '节点', model: 'general/application-default' } });
  expect(useAppStore.getState().nodes[0].data).toMatchObject({
    model: 'comfyui/workflow', provider: 'comfyui', workflowId: kind,
  });
  await executeGeneration('node', '生成内容');
  expect(mocks[kind]).toHaveBeenCalledWith(expect.objectContaining({
    model: 'comfyui/workflow', provider: 'comfyui', workflowId: kind,
  }), undefined, expect.any(Function));
});

it.each([
  ['metaso', '2K', '720p'],
  ['metaso', '480P', '480p'],
  ['custom-openai', '2K', '2K'],
] as const)('保存的 %s 视频节点从 %s 生成时提交 %s', async (catalogId, savedResolution, submittedResolution) => {
  const model = {
    id: 'mini', modelId: 'seedance-2.0-mini', name: 'Seedance 2.0 Mini', category: 'video' as const, providerConfigId: 'video-fixture',
  };
  const data: BaseNodeData = { type: 'ai-video', label: '节点', prompt: '生成镜头', model: 'general/mini',
    provider: 'general', seedanceResolution: savedResolution, seedanceDuration: 10 };
  useAppStore.setState(({ config }) => ({
    nodes: [{ id: 'node', type: data.type, position: { x: 0, y: 0 }, data }],
    config: { ...config, generalModels: [model], providers: { ...config.providers,
      'video-fixture': { name: '视频连接', apiKey: 'fixture', baseUrl: METASO_BASE_URL, catalogId },
    } },
  }));
  await executeGeneration('node');
  expect(mocks.video).toHaveBeenCalledWith(expect.objectContaining({
    model: 'general/mini', seedanceResolution: submittedResolution, seedanceDuration: 10,
  }), undefined, expect.any(Function));
});
