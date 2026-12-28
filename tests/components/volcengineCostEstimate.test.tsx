import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../src/store/useAppStore';
import * as pricing from '../../src/services/billing/volcengineImageEstimate';
import type { BaseNodeData } from '../../src/types';
import { createHostRenderer, node, nodes, text } from './reactHostRenderer';
import VolcengineCostEstimate from '../../src/components/nodes/shared/VolcengineCostEstimate';

function renderImagePrice(aspectRatio: string, imageSize: string, model: string) {
  return renderToStaticMarkup(<VolcengineCostEstimate
    data={{ label: '图片', type: 'ai-image', provider: 'volcengine', model, imageSize, aspectRatio }}
    onOpenRecords={() => {}}
  />);
}

describe('方舟图片自适应比例估价', () => {
  it.each(['自适应', 'auto', 'adaptive'])('按尺寸计价的模型在 %s 时等待实际尺寸', (ratio) => {
    const model = 'volcengine/doubao-seedream-5-0-pro-260628';
    for (const size of ['1K', '2K']) {
      const html = renderImagePrice(ratio, size, model);
      expect(html).toContain('待估价，查看火山方舟用量记录');
      expect(html).not.toContain('预计 ¥');
    }
  });

  it('固定单价的模型不需要等待实际尺寸', () => {
    const model = 'volcengine/doubao-seedream-5-0-flash-260915';
    expect(renderImagePrice('adaptive', '2K', model)).toContain('预计 ¥0.12，查看火山方舟用量记录');
  });
});

describe('方舟生成栏的参考图费用', () => {
  const renderer = createHostRenderer();
  const initial = useAppStore.getInitialState();
  const base: BaseNodeData = {
    type: 'ai-image', label: '图片', model: 'volcengine/doubao-seedream-5-0-pro-260628',
    provider: 'volcengine', imageSize: '2K', aspectRatio: '1:1', batchCount: 2,
    prompt: '@{a:甲} @{b:乙} @{a:甲} @{c:丙}',
  };
  const onOpen = vi.fn();
  let container = node('root');
  let root: ReturnType<typeof renderer.createRoot>;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useAppStore.setState(initial, true);
    useAppStore.setState({ currentProjectId: 'project', activeNodeId: 'target', nodes: [
      ...['a', 'b', 'c'].map(id => ({
        id, position: { x: 0, y: 0 },
        data: { type: 'source-image' as const, label: id, imageUrl: id + '.png' },
      })),
      { id: 'target', position: { x: 0, y: 0 }, data: base },
    ] });
    container = node('root');
    root = renderer.createRoot(container);
  });

  afterEach(async () => {
    await act(async () => { renderer.updateContainer(null, root, null); });
    useAppStore.setState(initial, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function render(data: BaseNodeData = base) {
    await act(async () => {
      useAppStore.setState(s => ({ nodes: s.nodes.map(n => n.id === 'target' ? { ...n, data } : n) }));
      renderer.updateContainer(<VolcengineCostEstimate data={data} onOpenRecords={onOpen} />, root, null);
    });
  }

  it('三张不同的参考图生成两张按两笔计费，仍能打开用量记录', async () => {
    await render();
    expect(text(container)).toContain('预计 ¥1.28');
    const button = nodes(container).find(n => n.type === 'button')!;
    expect(button.props['aria-label']).toContain('预计 ¥1.28');
    (button.props.onClick as () => void)();
    expect(onOpen).toHaveBeenCalledOnce();
  });

  it('更改批量后丢弃旧估价，即使旧任务最后完成', async () => {
    type Quote = Awaited<ReturnType<typeof pricing.estimateVolcengineImageJobs>>;
    let finish!: (quote: Quote) => void;
    const pending = new Promise<Quote>((resolve) => { finish = resolve; });
    const estimate = vi.spyOn(pricing, 'estimateVolcengineImageJobs').mockReturnValueOnce(pending);
    await render();
    expect(text(container)).toContain('待估价');
    await render({ ...base, batchCount: 1 });
    expect(estimate.mock.calls[0][2].aborted).toBe(true);
    expect(text(container)).toContain('预计 ¥0.64');
    await act(async () => { finish({ amountMicros: 1_280_000, reason: '', priceVersion: '', rule: '' }); });
    expect(text(container)).toContain('预计 ¥0.64');
  });

  it('引用变化时重新计价，关闭节点后不再显示旧金额', async () => {
    await render();
    await act(async () => {
      useAppStore.setState(s => ({ nodes: s.nodes.map(n =>
        n.id === 'c' ? { ...n, data: { ...n.data, imageUrl: 'b.png' } } : n) }));
    });
    expect(text(container)).toContain('预计 ¥1.24');
    await act(async () => { useAppStore.setState({ activeNodeId: null }); });
    expect(text(container)).toContain('待估价');
  });

  it('引用读取失败时不将单纯的输出费用标为估价', async () => {
    vi.spyOn(pricing, 'estimateVolcengineImageJobs').mockRejectedValueOnce(new Error('测试引用不可用'));
    await render();
    expect(text(container)).toContain('待估价');
    expect(text(container)).not.toContain('¥');
  });
});
