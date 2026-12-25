/** 通过画布右键菜单创建节点，检查写入画布的初始数据。 */
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useCanvasContextMenu } from '../../src/hooks/useCanvasContextMenu';
import { useAppStore } from '../../src/store/useAppStore';
import type { NodeType } from '../../src/types';

vi.mock('@xyflow/react', async (importOriginal) => ({
  ...await importOriginal<typeof import('@xyflow/react')>(),
  useReactFlow: () => ({ screenToFlowPosition: ({ x, y }: { x: number; y: number }) => ({ x, y }) }),
}));

function create(type: NodeType, role: 'generator' | 'source' = 'generator') {
  let addNode!: ReturnType<typeof useCanvasContextMenu>['addNodeAtCtxPos'];
  function Harness() {
    addNode = useCanvasContextMenu().addNodeAtCtxPos;
    return null;
  }
  renderToStaticMarkup(<Harness />);
  addNode(type, '测试节点', role);
  return useAppStore.getState().nodes.at(-1)!.data;
}

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({ currentProjectId: 'project', nodes: [], edges: [] });
});

describe('画布右键菜单新建节点', () => {
  it('三维模型使用静态源节点，保持空绑定', () => {
    const data = create('ai-3d', 'source');
    expect(data).toMatchObject({ type: 'ai-3d', role: 'source', nodeWidth: 320, nodeHeight: 240, status: 'idle' });
    expect(data.model3d).toBeUndefined();
    expect(data.model).toBeUndefined();
  });
  it('文本生成节点使用最近的模型，没有偏好时保持未选', () => {
    expect(create('ai-text').model).toBeUndefined();
    localStorage.setItem('canvas-model-prefs', JSON.stringify({ 'ai-text': 'general/preferred' }));
    expect(create('ai-text')).toMatchObject({ model: 'general/preferred', provider: 'general' });
  });

  it('动画保留预置提示词与尺寸，优先使用项目默认的图片工作流', () => {
    localStorage.setItem('canvas-model-prefs', JSON.stringify({ 'ai-image': 'general/preferred' }));
    useAppStore.setState({ projects: [{ id: 'project', name: '项目', createdAt: 0, updatedAt: 0,
      settings: { defaultModels: { image: 'comfyui/image-workflow' } } }] });
    expect(create('ai-animation')).toMatchObject({
      model: 'comfyui/workflow', provider: 'comfyui', workflowId: 'image-workflow',
      prompt: '2D俯视角游戏角色，保持角色造型、朝向、比例和光照一致',
      animationAction: 'idle', animationFrames: 8, animationPreviewMode: 'playing',
      aspectRatio: '1:1', imageSize: '2K', nodeWidth: 320, nodeHeight: 358,
    });
  });

  it('分镜表创建独立的三行，源节点不继承文本生成模型', () => {
    localStorage.setItem('canvas-model-prefs', JSON.stringify({ 'ai-text': 'general/text' }));
    const first = create('ai-shotlist', 'source');
    const second = create('ai-shotlist', 'source');
    expect(first).toMatchObject({ role: 'source', nodeWidth: 720, nodeHeight: 380, prompt: '' });
    expect(first.model).toBeUndefined();
    expect(first.shotlistRows?.map((row) => row.shotNo)).toEqual(['1', '2', '3']);
    expect(second.shotlistRows).not.toBe(first.shotlistRows);
    expect(second.shotlistRows?.[0]).not.toBe(first.shotlistRows?.[0]);
  });
});
