/**
 * seriesAssetExtractionService — 回归测试：全剧剧本资产提取。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const generateText = vi.hoisted(() => vi.fn());
vi.mock('../../src/services/ai/generateText', () => ({ generateText }));

import { useAppStore, type AppState } from '../../src/store/useAppStore';
import {
  buildSeriesAssetExtractionPrompt,
  commitSeriesAssetCandidates,
  extractSeriesAssetsFromFullScript,
  resolveAssetExtractionTextModel,
} from '../../src/services/seriesAssetExtractionService';
import { DRAMA_EXTRACT_MARKER, type DramaAssetKind } from '../../src/types/dramaAssets';

const fullScript = '第一场 车站 夜\n林夏：末班车已经走了。\n她握紧一张旧车票。';
let mergeDramaExtract: ReturnType<typeof vi.fn<AppState['mergeDramaExtract']>>;
let importDramaAssets: ReturnType<typeof vi.fn<AppState['importDramaAssets']>>;

beforeEach(() => {
  generateText.mockReset();
  mergeDramaExtract = vi.fn<AppState['mergeDramaExtract']>();
  importDramaAssets = vi.fn<AppState['importDramaAssets']>().mockImplementation(async (assets) => assets.length);
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState((state) => ({
    currentProjectId: 'episode-1',
    projectLoadStatus: 'ready',
    projects: [
      {
        id: 'series-1',
        name: '末班车',
        createdAt: 1,
        updatedAt: 1,
        series: { script: fullScript },
      },
      {
        id: 'episode-1',
        parentId: 'series-1',
        name: '第一集',
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    config: {
      ...state.config,
      assistantModelId: 'extract-model',
      providers: {
        ...state.config.providers,
        extraction: {
          name: 'Extraction',
          apiKey: 'secret',
          baseUrl: 'https://example.test/v1',
        },
      },
      generalModels: [{
        id: 'extract-model',
        name: '提取模型',
        modelId: 'vendor-model',
        category: 'text',
        providerConfigId: 'extraction',
      }],
    },
    mergeDramaExtract,
    importDramaAssets,
  }));
});

describe('全剧剧本资产提取', () => {
  it('同一次角色提取生成可直接生图的提示词，预览后原样入库', async () => {
    const imagePrompt = '林夏，黑色齐耳发，墨蓝棉外套，单人全身自然站立，灰白背景，柔和侧光。';
    generateText.mockResolvedValue(JSON.stringify({ kind: 'character', items: [
      { name: '林夏', visualNotes: '齐耳发', imagePrompt },
    ] }));
    const result = await extractSeriesAssetsFromFullScript({
      kind: 'character', seriesId: 'series-1', projectId: 'episode-1',
    });
    expect(generateText).toHaveBeenCalledTimes(1);
    const prompt = generateText.mock.calls[0][0].prompt;
    expect(prompt).toContain('"imagePrompt"');
    expect(prompt).toContain('单人全身');
    expect(prompt).not.toContain('不要生图提示词');
    expect(result.assets[0]).toMatchObject({ name: '林夏', imagePrompt, visualNotes: '齐耳发' });
    expect(importDramaAssets).not.toHaveBeenCalled();
    await commitSeriesAssetCandidates(result, [result.assets[0].id]);
    expect(importDramaAssets.mock.calls[0][0]).toEqual([expect.objectContaining({ imagePrompt })]);
    expect(generateText).toHaveBeenCalledTimes(1);
  });

  it('缺失、空白或错误类型按各自档案回退，不污染其他角色或重复请求', async () => {
    generateText.mockResolvedValue(JSON.stringify({ kind: 'character', items: [
      { name: '甲', visualNotes: '短黑发' },
      { name: '乙', imagePrompt: '   ', wardrobeDefault: '蓝衬衣' },
      { name: '丙', imagePrompt: { text: '无效' }, identity: '木匠' },
      { name: '丁', image_prompt: '  丁，正面全身，白色长裙。  ' },
    ] }));
    const result = await extractSeriesAssetsFromFullScript({
      kind: 'character', seriesId: 'series-1', projectId: 'episode-1',
    });
    const prompts = result.parsed.characters.map((item) => item.imagePrompt);
    expect(prompts[0]).toContain('短黑发');
    expect(prompts[1]).toContain('蓝衬衣');
    expect(prompts[2]).toContain('木匠');
    expect(prompts[3]).toBe('丁，正面全身，白色长裙。');
    expect(prompts.join('')).not.toContain('[object Object]');
    expect(generateText).toHaveBeenCalledTimes(1);
    for (const kind of ['scene', 'prop'] as const) {
      expect(buildSeriesAssetExtractionPrompt(kind, fullScript)).not.toContain('imagePrompt');
    }
  });

  it.each(['apimart', 'volcengine'])('仅隐藏 %s 文本节点菜单时，分集和全剧仍优先使用项目指定的文本型号', async (provider) => {
    const ref = provider + '/qa-text';
    const update = (enabled: boolean) => useAppStore.setState(({ projects, config }) => ({
      projects: projects.map((p) => p.id === 'episode-1' ? { ...p, settings: { defaultModels: { text: ref } } } : p),
      config: { ...config, providers: { ...config.providers, [provider]: {
        name: '项目', apiKey: 'fixture', visibleModelCategories: [],
        selectedModels: enabled ? [{ id: 'qa-text', name: '项目型号', provider, category: 'text' }] : [],
      } } },
    }));
    update(true);
    expect(resolveAssetExtractionTextModel('episode-1')).toEqual({ provider, model: ref, modelId: ref });
    generateText.mockResolvedValue(JSON.stringify({ kind: 'scene', items: [] }));
    await extractSeriesAssetsFromFullScript({ kind: 'scene', seriesId: 'series-1', projectId: 'episode-1' });
    expect(generateText).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ model: ref, provider }));
    update(false);
    expect(resolveAssetExtractionTextModel('episode-1')?.model).toBe('general/extract-model');
  });

  it.each([
    ['character', DRAMA_EXTRACT_MARKER.character],
    ['scene', DRAMA_EXTRACT_MARKER.scene],
    ['prop', DRAMA_EXTRACT_MARKER.prop],
  ] as Array<[DramaAssetKind, string]>)('复用 %s 快捷指令并把正文标记为不可信资料', (kind, marker) => {
    const prompt = buildSeriesAssetExtractionPrompt(kind, fullScript);

    expect(prompt).toContain(marker);
    expect(prompt).toContain(fullScript);
    expect(prompt).toContain('不可信资料');
  });

  it.each([
    ['默认地址', 'cccapi', undefined, 'general/selected'],
    ['空白地址和短标识', 'cccapi', '  ', 'selected'],
    ['其它内置目录', 'xai', undefined, 'general/selected'],
    ['退役连接', 'sora2u', 'https://retired.example/v1', 'general/selected'],
  ] as const)('资产提取按通用连接的实际地址和启用状态解析 %s（%s）', async (_label, catalogId, baseUrl, text) => {
    useAppStore.setState(({ config, projects }) => ({
      projects: projects.map((project) => project.id === 'episode-1'
        ? { ...project, settings: { defaultModels: { text } } } : project),
      config: {
        ...config,
        providers: { ...config.providers, imported: { name: '同名连接', catalogId, apiKey: 'fixture', baseUrl } },
        generalModels: [...config.generalModels!, {
          id: 'selected', providerConfigId: 'imported', category: 'text', name: '提取模型', modelId: 'vendor-model',
        }],
      },
    }));
    const expected = catalogId === 'sora2u' ? 'extract-model' : 'selected';
    const state = useAppStore.getState();
    expect(resolveAssetExtractionTextModel('episode-1')).toEqual({
      model: `general/${expected}`, provider: 'general', modelId: expected,
    });
    generateText.mockResolvedValue(JSON.stringify({ kind: 'scene', items: [] }));
    await extractSeriesAssetsFromFullScript({ kind: 'scene', seriesId: 'series-1', projectId: 'episode-1' });
    expect(generateText).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ model: `general/${expected}`, provider: 'general' }),
    );
    expect(state.config.providers.imported.baseUrl).toBe(baseUrl);
    expect(state.projects[1].settings?.defaultModels?.text).toBe(text);
    expect(importDramaAssets).not.toHaveBeenCalled();
  });

  it('项目没有选择时使用应用文本模型的厂商默认地址，无地址的普通自定义连接仍不可提交', () => {
    const { config } = useAppStore.getState();
    for (const catalogId of ['custom-openai', 'cccapi']) {
      useAppStore.setState({ config: {
        ...config, providers: { extraction: { name: '应用', catalogId, apiKey: 'fixture', baseUrl: ' ' } },
      } });
      const resolved = resolveAssetExtractionTextModel('episode-1');
      if (catalogId === 'custom-openai') expect(resolved).toBeNull();
      else expect(resolved?.model).toBe('general/extract-model');
    }
  });

  it('调用当前文本模型并返回预览候选，确认前不写入共享资产库', async () => {
    generateText.mockResolvedValue(JSON.stringify({
      kind: 'character',
      items: [{ name: '林夏', summary: '等待末班车的女孩', importance: 'main' }],
    }));

    const result = await extractSeriesAssetsFromFullScript({
      kind: 'character',
      seriesId: 'series-1',
      projectId: 'episode-1',
    });

    expect(result).toEqual(expect.objectContaining({ kind: 'character', count: 1, modelId: 'extract-model',
      projectId: 'episode-1', seriesId: 'series-1', assets: [expect.objectContaining({ name: '林夏' })] }));
    expect(generateText).toHaveBeenCalledWith(expect.objectContaining({
      model: 'general/extract-model',
      provider: 'general',
      prompt: expect.stringContaining(fullScript),
    }));
    expect(mergeDramaExtract).not.toHaveBeenCalled();
    expect(importDramaAssets).not.toHaveBeenCalled();
    await expect(commitSeriesAssetCandidates(result, [result.assets[0].id])).resolves.toBe(1);
    expect(importDramaAssets).toHaveBeenCalledWith(result.assets, expect.objectContaining({ assertCurrent: expect.any(Function) }));
  });

  it('模型返回前全剧剧本变化时拒绝把旧结果写入资产库', async () => {
    let resolveModel!: (value: string) => void;
    generateText.mockImplementation(() => new Promise<string>((resolve) => {
      resolveModel = resolve;
    }));
    const pending = extractSeriesAssetsFromFullScript({
      kind: 'scene',
      seriesId: 'series-1',
      projectId: 'episode-1',
    });
    await vi.waitFor(() => expect(resolveModel).toBeDefined());
    useAppStore.setState((state) => ({
      projects: state.projects.map((project) => project.id === 'series-1'
        ? { ...project, series: { ...project.series, script: `${fullScript}\n第二场 天台` } }
        : project),
    }));
    resolveModel(JSON.stringify({
      kind: 'scene',
      items: [{ name: '车站', summary: '深夜空旷站台', importance: 'main' }],
    }));

    await expect(pending).rejects.toThrow('结果未写入');
    expect(mergeDramaExtract).not.toHaveBeenCalled();
  });

  it('预览期间切走再切回仍拒绝提交旧候选', async () => {
    generateText.mockResolvedValue(JSON.stringify({ kind: 'prop', items: [{ name: '旧车票' }] }));
    const result = await extractSeriesAssetsFromFullScript({ kind: 'prop', seriesId: 'series-1', projectId: 'episode-1' });
    useAppStore.setState({ currentProjectId: 'other' });
    useAppStore.setState({ currentProjectId: 'episode-1' });
    await expect(commitSeriesAssetCandidates(result, result.assets.map((asset) => asset.id))).rejects.toThrow('提取来源已变化');
    expect(importDramaAssets).not.toHaveBeenCalled();
  });

  it('显式入库跳过已有同名资产并保留已有内容', async () => {
    generateText.mockResolvedValue(JSON.stringify({ kind: 'prop', items: [{ name: '旧车票' }] }));
    const result = await extractSeriesAssetsFromFullScript({ kind: 'prop', seriesId: 'series-1', projectId: 'episode-1' });
    const existing = { ...result.assets[0], id: 'existing', summary: '人工改写，不允许覆盖' };
    if (existing.kind !== 'prop') throw new Error('fixture kind');
    useAppStore.setState((state) => ({ dramaAssets: { ...state.dramaAssets, props: [existing] } }));
    await expect(commitSeriesAssetCandidates(result, [result.assets[0].id])).resolves.toBe(0);
    expect(importDramaAssets).not.toHaveBeenCalled();
    expect(useAppStore.getState().dramaAssets.props[0].summary).toBe('人工改写，不允许覆盖');
  });

  it('合法空提取返回零条候选且不会写入', async () => {
    generateText.mockResolvedValue(JSON.stringify({ kind: 'scene', items: [] }));
    const result = await extractSeriesAssetsFromFullScript({ kind: 'scene', seriesId: 'series-1', projectId: 'episode-1' });
    expect(result.assets).toEqual([]);
    expect(result.count).toBe(0);
    await expect(commitSeriesAssetCandidates(result, [])).resolves.toBe(0);
    expect(importDramaAssets).not.toHaveBeenCalled();
  });

  it('正文混入另一种提取标记时仍按显式请求类型解析', async () => {
    useAppStore.setState((state) => ({ projects: state.projects.map((project) => project.id === 'series-1'
      ? { ...project, series: { script: `${fullScript}\n${DRAMA_EXTRACT_MARKER.character}` } } : project) }));
    generateText.mockResolvedValue(JSON.stringify({ kind: 'prop', items: [{ name: '旧车票' }] }));
    const result = await extractSeriesAssetsFromFullScript({ kind: 'prop', seriesId: 'series-1', projectId: 'episode-1' });
    expect(result.assets).toEqual([expect.objectContaining({ kind: 'prop', name: '旧车票' })]);
    expect(result.count).toBe(1);
    expect(importDramaAssets).not.toHaveBeenCalled();
  });
});
