import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import TextNodeToolbar from '../../src/components/nodes/shared/TextNodeToolbar';
import { executeGenerationWithImagePromptChoice } from '../../src/services/imagePromptOverflowService';
import { useAppStore } from '../../src/store/useAppStore';
import type { BaseNodeData } from '../../src/types';
import { createHostRenderer, node, nodes, text, type HostNode } from './reactHostRenderer';

vi.mock('@iconify/react', () => ({ Icon: () => null }));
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

async function mount(output: string, prompt: string) {
  const data: BaseNodeData = { type: 'ai-text', label: '剧情', output, prompt, model: 'general/writer', provider: 'general' };
  useAppStore.setState({
    currentProjectId: 'project',
    projects: [{ id: 'project', name: '剧本', createdAt: 0, updatedAt: 0, settings: { defaultModels: { image: 'general/story-artist' } } }],
    nodes: [{ id: 'script', type: data.type, position: { x: 0, y: 0 }, data }],
    selectedNodeIds: ['script'],
  });
  await act(async () => {
    renderer.updateContainer(<TextNodeToolbar nodeId="script" data={data} onCopy={vi.fn()} onClearEmptyLines={vi.fn()}
      onShowPrompt={vi.fn()} onFullscreen={vi.fn()} />, root, null);
  });
}

function button(label: string) {
  const item = nodes(container).find((item) => item.type === 'button' && (item.props['aria-label'] === label || text(item) === label));
  expect(item, label).toBeDefined();
  return item!;
}

async function click(label: string) {
  const item = button(label);
  expect(item.props.disabled).not.toBe(true);
  await act(async () => { (item.props.onClick as (event: { stopPropagation(): void }) => void)({ stopPropagation() {} }); });
}

it('从 15 宫格入口创建相连的图片节点，使用项目图片模型并只引用一次正文', async () => {
  await mount('雨停了，女孩走出车站。', '写一个短故事');
  await click('宫格分镜');
  for (const label of ['剧情推演4宫格', '情绪递进9宫格', '连贯分镜15宫格', '动作序列16宫格', '创意分镜25宫格']) button(label);
  await click('连贯分镜15宫格');

  const { nodes: canvasNodes, edges } = useAppStore.getState();
  expect(canvasNodes).toHaveLength(2);
  const result = canvasNodes[1];
  expect(result.data).toMatchObject({ type: 'ai-image', model: 'general/story-artist', provider: 'general' });
  expect(result.data.prompt?.match(/@\{script:[^}]*\}/g)).toHaveLength(1);
  expect(result.data.prompt).not.toContain('女孩走出车站');
  expect(result.data.prompt).not.toContain('写一个短故事');
  expect(result.data.prompt).toContain('连贯分镜');
  expect(result.data.prompt).toContain('三行五列');
  expect(edges).toEqual([expect.objectContaining({ source: 'script', target: result.id })]);
  expect(executeGenerationWithImagePromptChoice).toHaveBeenCalledExactlyOnceWith(result.id);
});

it('只有提示词且没有图片模型时，把提示词带到新节点并打开模型选择', async () => {
  await mount(' ', '一只狐狸穿过雪地。');
  useAppStore.setState({ projects: [] });
  await click('宫格分镜');
  await click('剧情推演4宫格');
  const { nodes: canvasNodes, activeNodeId } = useAppStore.getState();
  expect(canvasNodes[1].data.prompt).toContain('一只狐狸穿过雪地。');
  expect(activeNodeId).toBe(canvasNodes[1].id);
  expect(executeGenerationWithImagePromptChoice).not.toHaveBeenCalled();
});

it('纯空白文本禁用入口', async () => {
  await mount(' \n', '\t');
  expect(button('宫格分镜').props.disabled).toBe(true);
  expect(executeGenerationWithImagePromptChoice).not.toHaveBeenCalled();
});
