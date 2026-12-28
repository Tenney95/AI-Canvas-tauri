import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as imageCrops from '../../src/components/nodes/shared/image/imageUtils';
import type { BaseNodeData, ProjectSettings } from '../../src/types';
import * as resolver from '../../src/services/ai/promptResolver';
import { estimateVolcengineImageJobs } from '../../src/services/billing/volcengineImageEstimate';
import { useAppStore } from '../../src/store/useAppStore';

describe('方舟图片节点的输入与批量估价', () => {
  beforeEach(() => {
    useAppStore.setState(useAppStore.getInitialState(), true);
    useAppStore.setState({ nodes: [
      { id: 'grid', type: 'ai-storyboard', position: { x: 0, y: 0 },
        data: { type: 'ai-storyboard', label: '分镜', imageUrl: 'grid.png', storyboardRows: 1, storyboardCols: 2 } },
      { id: 'a', type: 'source-image', position: { x: 0, y: 0 },
        data: { type: 'source-image', label: '甲', imageUrl: 'a.png' } },
      { id: 'b', type: 'source-image', position: { x: 0, y: 0 },
        data: { type: 'source-image', label: '乙', imageUrl: 'b.png' } },
    ] });
  });
  afterEach(() => useAppStore.setState(useAppStore.getInitialState(), true));

  it('预估分镜格只解析身份，正式生成仍裁切每个不同的格子', async () => {
    const crop = vi.spyOn(imageCrops, 'cropImageCell').mockImplementation(async (_url, col) => ({
      dataUrl: col === 0 ? 'data:image/png;base64,QQ==' : 'data:image/png;base64,Qg==', width: 1, height: 1,
    }));
    const prompt = '@{grid/cell/0:左} @{grid/cell/1:右} @{grid/cell/0:重复}';
    const preview = await resolver.resolvePromptWithImageRefs(prompt, { preferLocalImages: true, metadataOnly: true });
    expect(preview.imageUrls).toHaveLength(2);
    expect(crop).not.toHaveBeenCalled();
    const actual = await resolver.resolvePromptWithImageRefs(prompt, { preferLocalImages: true });
    expect(actual.imageUrls).toEqual(['data:image/png;base64,QQ==', 'data:image/png;base64,Qg==']);
    expect(crop).toHaveBeenCalledTimes(2);
  });

  const base: BaseNodeData = {
    type: 'ai-image', label: '生图', provider: 'volcengine', model: 'volcengine/doubao-seedream-5-0-pro-260628',
    prompt: '@{a:甲} @{b:乙} @{a:重复甲}',
  };
  const size = { width: 2048, height: 2048 };
  const estimate = (data: BaseNodeData) => estimateVolcengineImageJobs(data, size, new AbortController().signal);

  function project(settings: ProjectSettings) {
    useAppStore.setState({ currentProjectId: 'active', projects: [
      { id: 'other', name: '旁边的工程', createdAt: 1, updatedAt: 1,
        settings: { visualStyle: { styleReference: { imageUrl: 'other.png' } } } },
      { id: 'active', name: '本工程', createdAt: 1, updatedAt: 1, settings },
    ] });
  }

  it.each([
    ['无引用', '', 600_000],
    ['首张免费', '@{a:甲}', 600_000],
    ['重复引用', '@{a:甲} @{a:重复甲}', 600_000],
    ['两张不同的图', base.prompt, 620_000],
  ] as const)('%s，按提示词引用去重', async (_name, prompt, expected) => {
    expect((await estimate({ ...base, prompt })).amountMicros).toBe(expected);
  });

  it.each([
    ['c.png', true, 1_280_000],
    ['a.png', true, 1_240_000],
    ['c.png', false, 1_240_000],
  ] as const)('母图 %s 启用 %s，每个请求分别计入输入图费用', async (imageUrl, enabled, total) => {
    project({ visualStyle: { styleReference: { imageUrl, enabled } } });
    expect((await estimate({ ...base, batchCount: 2 })).amountMicros).toBe(total);
  });

  it('只连线而未在提示词引用的图片不计入方舟请求', async () => {
    const data = { ...base, prompt: '@{a:甲}' };
    useAppStore.setState({
      activeNodeId: 'target',
      nodes: [...useAppStore.getState().nodes, { id: 'target', type: 'ai-image', position: { x: 0, y: 0 }, data }],
      edges: [{ id: 'edge', source: 'b', target: 'target' }],
    });
    expect((await estimate(data)).amountMicros).toBe(600_000);
  });

  it('工程后缀、扩图输入和母图按实际请求合并', async () => {
    project({ promptSuffixes: { image: '@{b:乙}' }, visualStyle: { styleReference: { imageUrl: 'a.png' } } });
    const data = { ...base, prompt: '山河', outpaintInput: { url: ' b.png ', width: 256, height: 256 } };
    expect((await estimate(data)).amountMicros).toBe(620_000);
    expect((await estimate({ ...data, outpaintInput: { ...data.outpaintInput, url: 'c.png' } })).amountMicros).toBe(640_000);
  });

  it('计算分镜和重复格时不生成新的裁切图', async () => {
    const crop = vi.spyOn(imageCrops, 'cropImageCell');
    const data = { ...base, prompt: '@{grid/cell/0:甲} @{grid/cell/0:重复} @{grid/cell/1:乙}' };
    expect((await estimate(data)).amountMicros).toBe(620_000);
    expect(crop).not.toHaveBeenCalled();
  });

  it('固定输出单价不解析引用，自适应尺寸没有确定像素档时保持未知', async () => {
    const resolve = vi.spyOn(resolver, 'resolvePromptWithImageRefs');
    const flash = { ...base, model: 'doubao-seedream-5-0-flash-260915', batchCount: 2 };
    expect((await estimate(flash)).amountMicros).toBe(240_000);
    expect((await estimateVolcengineImageJobs(base, undefined, new AbortController().signal)).amountMicros).toBeNull();
    expect(resolve).not.toHaveBeenCalled();
  });

  it('解析失败时不退回零张参考图的价格', async () => {
    vi.spyOn(resolver, 'resolvePromptWithImageRefs').mockRejectedValueOnce(new Error('引用失效'));
    await expect(estimate(base)).rejects.toThrow('引用失效');
  });

  it('引用解析期间取消就不交付旧估价', async () => {
    const controller = new AbortController();
    vi.spyOn(resolver, 'resolvePromptWithImageRefs').mockImplementationOnce(async (_raw, options) => {
      expect(options).toMatchObject({ metadataOnly: true, preferLocalImages: true, signal: controller.signal });
      controller.abort();
      return { prompt: '', imageUrls: ['a.png', 'b.png'] };
    });
    await expect(estimateVolcengineImageJobs(base, size, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });
});
