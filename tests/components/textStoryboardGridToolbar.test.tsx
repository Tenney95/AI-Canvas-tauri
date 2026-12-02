import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import TextNodeToolbar from '../../src/components/nodes/shared/TextNodeToolbar';
import { resolvePromptWithImageRefs } from '../../src/services/ai/promptResolver';
import { executeGenerationWithImagePromptChoice } from '../../src/services/imagePromptOverflowService';
import { useAppStore } from '../../src/store/useAppStore';
import type { BaseNodeData, ModelOption } from '../../src/types';
import { createHostRenderer, node, nodes, text, type HostNode } from './reactHostRenderer';

vi.mock('@iconify/react', () => ({ Icon: () => null }));
vi.mock('../../src/components/shared/ModalOverlay', () => ({ default: 'modal-overlay' }));
vi.mock('../../src/components/nodes/shared/ModelSelector', () => ({ default: 'model-selector' }));
vi.mock('../../src/components/nodes/shared/MentionEditor', () => ({ default: 'mention-editor' }));
vi.mock('../../src/services/imagePromptOverflowService', () => ({ executeGenerationWithImagePromptChoice: vi.fn() }));
// 测试宿主没有 DOM 尺寸，这里只核对菜单操作和生成输入。
vi.mock('react', async (original) => ({ ...await original<typeof import('react')>(), useLayoutEffect: () => {} }));

const renderer = createHostRenderer();
let container: HostNode;
let root: ReturnType<typeof renderer.createRoot>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useAppStore.setState(useAppStore.getInitialState(), true);
  container = node('root');
  root = renderer.createRoot(container);
});
afterEach(async () => {
  await act(async () => { renderer.updateContainer(null, root, null); });
  vi.unstubAllGlobals();
});

async function mount(output: string, prompt: string, type: 'ai-text' | 'ai-markdown' = 'ai-text') {
  const data: BaseNodeData = { type, label: '剧情', output, prompt, model: 'general/writer', provider: 'general' };
  const onChangeOutput = vi.fn();
  const onFullscreen = vi.fn();
  useAppStore.setState({
    currentProjectId: 'project',
    config: {
      ...useAppStore.getState().config,
      providers: { studio: { name: '绘图工作室', apiKey: '' } },
      generalModels: ['story-artist', 'ink-artist'].map((id) => ({
        id, name: id, modelId: id, category: 'image', providerConfigId: 'studio',
      })),
    },
    projects: [{ id: 'project', name: '剧本', createdAt: 0, updatedAt: 0, settings: { defaultModels: { image: 'general/story-artist' } } }],
    nodes: [{ id: 'script', type: data.type, position: { x: 0, y: 0 }, data }],
    selectedNodeIds: ['script'],
  });
  await act(async () => {
    renderer.updateContainer(<TextNodeToolbar nodeId="script" data={data} onChangeOutput={onChangeOutput}
      onFullscreen={onFullscreen} />, root, null);
  });
  return { onChangeOutput, onFullscreen };
}

function button(label: string) {
  const item = nodes(container).find((item) => item.type === 'button' && (item.props['aria-label'] === label || text(item) === label));
  expect(item, label).toBeDefined();
  return item!;
}

async function click(label: string, currentTarget?: { closest: (selector: string) => unknown }) {
  const item = button(label);
  expect(item.props.disabled).not.toBe(true);
  const event = { stopPropagation() {}, currentTarget };
  await act(async () => { await (item.props.onClick as (e: typeof event) => void | Promise<void>)(event); });
}

function control(type: string) {
  const item = nodes(container).find((item) => item.type === type);
  expect(item, type).toBeDefined();
  return item!;
}

async function typeExtraPrompt(value: string) {
  const editor = control('mention-editor');
  const onChange = editor.props.onChange as (value: string, previousValue?: string) => void;
  await act(async () => { onChange(value, editor.props.value as string); });
}

function expectUntouchedCanvas() {
  const state = useAppStore.getState();
  expect(state.nodes.map((item) => item.id)).toEqual(['script']);
  expect(state.edges).toHaveLength(0);
  expect(executeGenerationWithImagePromptChoice).not.toHaveBeenCalled();
}

it('15 宫格预选项目图片模型，确认后使用新模型、补充要求和唯一正文引用生成', async () => {
  await mount('雨停了，女孩走出车站。', '写一个短故事');
  await click('宫格分镜');
  for (const label of ['剧情推演4宫格', '情绪递进9宫格', '连贯分镜15宫格', '动作序列16宫格', '创意分镜25宫格']) button(label);
  await click('连贯分镜15宫格');
  expectUntouchedCanvas();
  expect(control('model-selector').props).toMatchObject({ nodeType: 'ai-image', selectedModel: 'general/story-artist' });
  const extra = '从固定机位切到近景';
  await typeExtraPrompt(extra);
  await act(async () => {
    const { onSelect } = control('model-selector').props;
    (onSelect as (model: ModelOption) => void)({
      value: 'general/ink-artist', label: 'ink-artist', provider: 'general', nodeTypes: ['ai-image'],
    });
  });
  expectUntouchedCanvas();
  await click('生成');

  const { nodes: canvasNodes, edges } = useAppStore.getState();
  expect(canvasNodes).toHaveLength(2);
  const result = canvasNodes[1];
  expect(result.data).toMatchObject({ type: 'ai-image', model: 'general/ink-artist', provider: 'general' });
  expect(result.data.prompt).toContain(extra);
  expect(result.data.prompt?.match(/@\{script:[^}]*\}/g)).toHaveLength(1);
  expect(result.data.prompt).not.toContain('女孩走出车站');
  expect(result.data.prompt).not.toContain('写一个短故事');
  expect(result.data.prompt).toContain('连贯分镜');
  expect(result.data.prompt).toContain('三行五列');
  expect(edges).toEqual([expect.objectContaining({ source: 'script', target: result.id })]);
  expect(executeGenerationWithImagePromptChoice).toHaveBeenCalledExactlyOnceWith(result.id);
});

it('Markdown 节点生成 15 宫格时，图片模型读到引用中的 Markdown 原文', async () => {
  const markdown = '# 雨夜\n\n车站只剩下**最后一盏灯**。';
  await mount(markdown, '原提示词', 'ai-markdown');
  await click('宫格分镜');
  await click('连贯分镜15宫格');
  await click('生成');

  const { nodes: canvasNodes, edges } = useAppStore.getState();
  expect(canvasNodes).toHaveLength(2);
  const result = canvasNodes[1];
  expect(edges).toEqual([expect.objectContaining({ source: 'script', target: result.id })]);
  expect(executeGenerationWithImagePromptChoice).toHaveBeenCalledExactlyOnceWith(result.id);
  const prompt = result.data.prompt!;
  expect(prompt).toContain('@{script:剧情}');
  expect(await resolvePromptWithImageRefs(prompt)).toEqual({
    prompt: prompt.replace('@{script:剧情}', markdown), imageUrls: [],
  });
});

it.each(['ai-text', 'ai-markdown'] as const)('%s 的共用工具操作当前节点和原文', async (type) => {
  const original = '# 剧情\n\n\n**雨停了**';
  const { onChangeOutput, onFullscreen } = await mount(original, '备用提示词', type);
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  await click('复制');
  expect(writeText).toHaveBeenCalledExactlyOnceWith(original);
  await click('清除空行');
  expect(onChangeOutput).toHaveBeenCalledExactlyOnceWith('# 剧情\n\n**雨停了**');
  await click('反推提示词');
  expect(useAppStore.getState().reversePromptRequest).toMatchObject({ kind: 'text', sourceNodeId: 'script', text: original });
  await click('全屏显示');
  expect(onFullscreen).toHaveBeenCalledOnce();
  const rect = { left: 10, width: 280, bottom: 190 };
  const currentTarget = { closest: () => ({ getBoundingClientRect: () => rect }) };
  await click('查看提示词', currentTarget);
  expect(useAppStore.getState()).toMatchObject({ activeNodeId: 'script', dialogPosition: { x: 150, y: 190 } });
});

it('切换分镜风格只替换预设段落，保留手写要求、节点及素材引用', async () => {
  await mount('夜色降临。', '');
  useAppStore.setState((state) => ({ nodes: [...state.nodes, {
    id: 'station', type: 'source-image', position: { x: 0, y: 200 },
    data: { type: 'source-image', label: '车站', imageUrl: 'station.png' },
  }] }));
  await click('宫格分镜');
  await click('连贯分镜15宫格');
  expect(control('mention-editor').props).toMatchObject({ nodeId: 'script', value: '' });
  for (const style of ['线稿＋彩色箭头', '简笔画', '黑白光影', '彩色气氛稿']) button(style);
  const manual = '场景参考 @{station:车站}，灯光参考 @asset{images%2Fnight.png}。';
  await typeExtraPrompt(manual);
  await click('线稿＋彩色箭头');
  const arrows = control('mention-editor').props.value as string;
  expect(arrows).toContain('红色标机位运动');
  expect(arrows).toContain('蓝色标人物走位');
  expect(arrows.endsWith('\n\n' + manual)).toBe(true);
  const insidePreset = '此处用 @{station:车站} 作构图参考。';
  const withInsertion = arrows.replace('红色标机位运动', '红色标机位运动' + insidePreset);
  await typeExtraPrompt(withInsertion);
  const addition = '最后一个镜头保持静止。';
  await typeExtraPrompt(withInsertion + '\n' + addition);
  await click('简笔画');
  const edited = control('mention-editor').props.value as string;
  expect(edited).toContain('几何轮廓');
  expect(edited).not.toContain('红色标机位运动');
  expect(edited).not.toContain('蓝色标人物走位');
  expect(edited).toContain(insidePreset);
  expect(edited.endsWith('\n\n' + manual + '\n' + addition)).toBe(true);
  expect(executeGenerationWithImagePromptChoice).not.toHaveBeenCalled();

  await click('生成');
  const { nodes: canvasNodes, edges } = useAppStore.getState();
  expect(canvasNodes).toHaveLength(3);
  const result = canvasNodes[2];
  expect(result.data.prompt).toContain(edited);
  expect(edges).toEqual([expect.objectContaining({ source: 'script', target: result.id })]);
  expect(executeGenerationWithImagePromptChoice).toHaveBeenCalledExactlyOnceWith(result.id);
});

it('没有正文和补充要求时，使用来源提示词和项目图片模型生成', async () => {
  await mount(' ', '一只狐狸穿过雪地。');
  await click('宫格分镜');
  await click('剧情推演4宫格');
  await click('生成');
  const { nodes: canvasNodes } = useAppStore.getState();
  expect(canvasNodes[1].data.prompt).toContain('一只狐狸穿过雪地。');
  expect(canvasNodes[1].data.model).toBe('general/story-artist');
  expect(executeGenerationWithImagePromptChoice).toHaveBeenCalledExactlyOnceWith(canvasNodes[1].id);
});

it('选中本地图片工作流后写入执行绑定，连续确认只创建一个生成任务', async () => {
  await mount('初雪落下。', '');
  const workflowId = 'story-grid';
  useAppStore.setState({ workflows: [{
    id: workflowId, name: '分镜绘制', category: 'ai-image', fileName: 'story-grid.json', fileContent: '{}', createdAt: 1,
  }] });
  await click('宫格分镜');
  await click('情绪递进9宫格');
  const selectWorkflow = control('model-selector').props.onWorkflowSelect as (id: string) => void;
  await act(async () => { selectWorkflow(workflowId); });
  expectUntouchedCanvas();
  const submit = button('生成');
  expect(submit.props.disabled).not.toBe(true);
  await act(async () => {
    const generate = submit.props.onClick as () => void;
    generate();
    generate();
  });
  const { nodes: canvasNodes, edges } = useAppStore.getState();
  expect(canvasNodes).toHaveLength(2);
  expect(edges).toHaveLength(1);
  expect(canvasNodes[1].data).toMatchObject({ model: 'comfyui/workflow', provider: 'comfyui', workflowId });
  expect(executeGenerationWithImagePromptChoice).toHaveBeenCalledExactlyOnceWith(canvasNodes[1].id);
});

it('取消后没有新节点、连线或生成任务，再次打开时清空补充要求', async () => {
  await mount('一只狐狸穿过雪地。', '');
  await click('宫格分镜');
  await click('剧情推演4宫格');
  await typeExtraPrompt('用水彩表现');
  await click('彩色气氛稿');
  await click('取消');
  expectUntouchedCanvas();
  await click('宫格分镜');
  await click('情绪递进9宫格');
  expect(control('mention-editor').props.value).toBe('');
});

it('缺少可用图片模型时允许打开弹窗，禁用生成并可取消', async () => {
  await mount('', '先拍近景。');
  useAppStore.setState((state) => ({ projects: [], config: { ...state.config, providers: {}, generalModels: [] } }));
  await click('宫格分镜');
  await click('创意分镜25宫格');
  expect(button('生成').props.disabled).toBe(true);
  await click('取消');
  expectUntouchedCanvas();
});

it('项目切换后旧弹窗的确认操作不会向新项目写入节点', async () => {
  await mount('雨停了。', '');
  await click('宫格分镜');
  await click('动作序列16宫格');
  const submit = button('生成').props.onClick as (event: { stopPropagation(): void }) => void;
  await act(async () => {
    useAppStore.setState({ currentProjectId: 'other-project' });
    submit({ stopPropagation() {} });
  });
  expect(nodes(container).some((item) => item.type === 'model-selector')).toBe(false);
  expectUntouchedCanvas();
});

it('纯空白文本禁用入口', async () => {
  await mount(' \n', '\t');
  expect(button('宫格分镜').props.disabled).toBe(true);
  expect(executeGenerationWithImagePromptChoice).not.toHaveBeenCalled();
});
