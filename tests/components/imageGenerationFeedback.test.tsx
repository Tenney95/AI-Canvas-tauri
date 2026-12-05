import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import AINodeDialog from '../../src/components/nodes/AINodeDialog';
import { executeGenerationWithImagePromptChoice } from '../../src/services/imagePromptOverflowService';
import type { GenerationResult } from '../../src/services/generationService';
import { useAppStore } from '../../src/store/useAppStore';
import type { BaseNodeData } from '../../src/types';
import { deferred } from './nodeCriticalInteractions/nodeFixture';
import { createHostRenderer, node, nodes } from './reactHostRenderer';

// 测试宿主保留 React 状态和按钮事件，替换定位、Portal 及无关控件。
vi.mock('react', async (original) => ({ ...await original<typeof import('react')>(), useLayoutEffect: () => {} }));
vi.mock('react-dom', async (original) => ({
  ...await original<typeof import('react-dom')>(), createPortal: (children: unknown) => children,
}));
vi.mock('framer-motion', async (original) => ({
  ...await original<typeof import('framer-motion')>(), useReducedMotion: () => true,
}));
vi.mock('@iconify/react', () => ({ Icon: () => null }));
vi.mock('../../src/components/shared/ModalOverlay', () => ({ default: () => null }));
vi.mock('../../src/components/nodes/shared/ConnectedNodesPreview', () => ({ default: () => null }));
vi.mock('../../src/components/nodes/shared/ModelSelector', () => ({ default: () => null }));
vi.mock('../../src/components/nodes/shared/MentionEditor', () => ({ default: 'mention-editor' }));
vi.mock('../../src/components/nodes/shared/StyleSelector', () => ({ default: () => null }));
vi.mock('../../src/components/nodes/shared/QualityRatioSelector', () => ({ default: () => null }));
vi.mock('../../src/services/imagePromptOverflowService', () => ({ executeGenerationWithImagePromptChoice: vi.fn() }));

const renderer = createHostRenderer();
let container: ReturnType<typeof node>;
let root: ReturnType<typeof renderer.createRoot>;
const execute = vi.mocked(executeGenerationWithImagePromptChoice);
const verifyNonce = process.env.AI_CANVAS_VERIFY_NONCE;
const prompt = `@{ref:参考图} 雪地${verifyNonce ? ` ${verifyNonce}` : ''}`;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const eventTarget = { addEventListener() {}, removeEventListener() {} };
  vi.stubGlobal('window', eventTarget);
  vi.stubGlobal('document', { ...eventTarget, body: {}, querySelector: () => null });
  useAppStore.setState(useAppStore.getInitialState(), true);
  const data: BaseNodeData = { type: 'ai-image', label: '参考图', prompt,
    status: 'success', imageUrl: 'asset://existing.png', model: 'general/image', provider: 'general' };
  useAppStore.setState({
    nodes: [
      { id: 'image', type: 'ai-image', position: { x: 0, y: 0 }, data },
      { id: 'other', type: 'ai-image', position: { x: 300, y: 0 }, data: { ...data, label: '另一张图' } },
    ],
    currentProjectId: 'project-a', activeNodeId: 'image',
    config: { ...useAppStore.getState().config, performanceMode: true },
  });
  container = node('root');
  root = renderer.createRoot(container);
});

afterEach(async () => {
  await act(async () => { renderer.updateContainer(null, root, null); });
  vi.unstubAllGlobals();
});

function generateButton() {
  const button = nodes(container).find((item) => item.type === 'button'
    && String(item.props.className).split(' ').includes('prompt-submit-btn'));
  expect(button).toBeDefined();
  return button!;
}

it.each([
  ['成功', { success: true }],
  ['失败', { success: false, message: '参考素材读取失败' }],
  ['取消', { success: false, message: '已取消生成' }],
] as const)('生成准备期间立即反馈且结算后可再次操作（%s）', async (_outcome, result) => {
  const request = deferred<GenerationResult>();
  execute.mockReturnValueOnce(request.promise);
  await act(async () => { renderer.updateContainer(<AINodeDialog />, root, null); });
  const click = generateButton().props.onClick as (event: { stopPropagation: () => void }) => void;
  const event = { stopPropagation() {} };
  await act(async () => {
    click(event);
    click(event);
    await vi.dynamicImportSettled();
  });
  const running = generateButton();
  expect(running.props).toMatchObject({ disabled: true, 'aria-label': '生成中' });
  expect(nodes(running)).toContainEqual(expect.objectContaining({ props: expect.objectContaining({ role: 'img', 'aria-label': '生成中' }) }));
  expect(execute).toHaveBeenCalledExactlyOnceWith('image', prompt, undefined);
  if (verifyNonce) console.info('提交入口收到', execute.mock.calls[0][1]);
  expect(useAppStore.getState().nodes[0].data).toMatchObject({ status: 'success', imageUrl: 'asset://existing.png' });

  await act(async () => { (running.props.onClick as typeof click)(event); });
  expect(execute).toHaveBeenCalledTimes(1);
  await act(async () => { useAppStore.setState({ activeNodeId: 'other' }); });
  expect(generateButton().props.disabled).toBe(false);
  await act(async () => { useAppStore.setState({ activeNodeId: 'image', currentProjectId: 'project-b' }); });
  expect(generateButton().props.disabled).toBe(false);
  await act(async () => { useAppStore.setState({ currentProjectId: 'project-a' }); });
  expect(generateButton().props.disabled).toBe(true);

  await act(async () => {
    if (result.success) useAppStore.getState().updateNodeDataTransient('image', { status: 'loading' });
    request.resolve(result);
  });
  if (result.success) {
    expect(generateButton().props).toMatchObject({ disabled: true, 'aria-label': '生成中' });
    await act(async () => { useAppStore.getState().updateNodeDataTransient('image', { status: 'success' }); });
  }
  expect(generateButton().props).toMatchObject({ disabled: false, 'aria-label': '调用模型生成' });

  if (!result.success) {
    execute.mockResolvedValueOnce({ success: true });
    await act(async () => {
      (generateButton().props.onClick as typeof click)(event);
      await vi.dynamicImportSettled();
    });
    expect(execute).toHaveBeenCalledTimes(2);
  }
});
