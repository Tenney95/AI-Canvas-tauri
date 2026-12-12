import * as fs from '@tauri-apps/plugin-fs';
import type { Node } from '@xyflow/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  generateComposerLayers, getComposerLayerConnections, saveComposerSourceToProject,
} from '../../src/components/nodes/shared/image/composer/composerLayerGeneration';
import { GOOGLE_MODEL_MANIFEST, GOOGLE_NANO_BANANA_3_LAYER_MODE } from '../../src/services/ai/providers/googleModelManifest';
import { cancelProjectCanvasDerivations } from '../../src/services/canvasDerivationGuard';
import * as files from '../../src/services/fileService';
import * as core from '../../src/services/fs/core';
import * as generation from '../../src/services/generationService';
import { normalizeProjectMediaNodes } from '../../src/services/storageService';
import { useAppStore } from '../../src/store/useAppStore';
import type { AppConfig, BaseNodeData } from '../../src/types';

vi.mock('@tauri-apps/plugin-fs', { spy: true });

const manifest = GOOGLE_MODEL_MANIFEST.find((model) => model.id === GOOGLE_NANO_BANANA_3_LAYER_MODE)!;
const config = (): AppConfig => ({
  theme: 'system',
  providers: { direct: { name: 'Studio', catalogId: 'google', apiKey: 'test', selectedModels: [manifest] } },
  generalModels: [{ id: 'layer-model', name: manifest.name, modelId: manifest.id, category: 'image',
    providerConfigId: 'direct', executionProfile: structuredClone(manifest.executionProfile),
    imageCapability: structuredClone(manifest.imageCapability) }],
});
const source = (id: string): Node<BaseNodeData> => ({
  id, type: 'source-image', position: { x: 30, y: 60 },
  data: { type: 'source-image', label: id, imageUrl: `${id}.png`, status: 'success', role: 'source' },
});
const request = {
  nodeId: 'base', source: 'base.png', width: 2048, height: 1152, connectionId: 'direct',
  imageSize: '2K' as const, instruction: '人物、道具与背景', isCurrent: () => true,
};

function deliver(id: string, indexes = [2, 0, 1], tag = 'test') {
  const state = useAppStore.getState();
  const target = state.nodes.find((node) => node.id === id)!;
  const nodes = indexes.map((index) => ({
    ...target, id: index === 0 ? id : `${id}-${index}`,
    data: { ...target.data, status: 'success' as const, imageUrl: `${tag}-${index}.png`,
      batchGroupId: `batch-${id}`, imageLayer: { index, count: 3 } },
  }));
  useAppStore.setState({ nodes: [...state.nodes.filter((node) => node !== target), ...nodes] });
  return { success: true, imageOutputCount: 3 };
}

beforeEach(() => {
  useAppStore.setState({
    ...useAppStore.getInitialState(), currentProjectId: 'project', projectExecutionContext: undefined, projectLoadStatus: 'ready',
    projects: [{ id: 'project', name: 'Project', createdAt: 0, updatedAt: 0 }], config: config(), nodes: [source('base')],
  }, true);
  vi.spyOn(generation, 'executeGeneration').mockImplementation(async (id) => deliver(id));
  vi.spyOn(files, 'saveDataUrlToProjectData').mockResolvedValue({ assetUrl: 'asset://image.png', filePath: 'image.png' });
  vi.spyOn(files, 'saveBinaryToProjectData').mockResolvedValue({ assetUrl: 'asset://copy.png', filePath: 'copy.png' });
});

afterEach(() => useAppStore.setState(useAppStore.getInitialState(), true));

describe('多图编辑中的 Google 分层', () => {
  it('按连接列出可见的 Google 官方分层模型，不公开凭据或混入同名中转模型', () => {
    const settings = config();
    settings.providers.another = { ...settings.providers.direct, name: 'Another' };
    settings.providers.proxy = { ...settings.providers.direct, catalogId: 'custom-openai' };
    settings.providers.hidden = { ...settings.providers.direct, visibleModelCategories: ['text'] };
    settings.providers.disabled = { ...settings.providers.direct, selectedModels: [] };
    settings.providers.unavailable = { ...settings.providers.direct, apiKey: '' };
    settings.providers.redirect = { ...settings.providers.direct, baseUrl: 'https://example.invalid' };
    settings.generalModels = Object.keys(settings.providers).map((providerConfigId) => ({
      ...settings.generalModels![0], id: providerConfigId, providerConfigId,
    }));
    expect(getComposerLayerConnections(settings)).toEqual([{ id: 'direct', name: 'Studio' }, { id: 'another', name: 'Another' }]);
    settings.generalModels[0].executionProfile = { preset: 'openai-image' };
    expect(getComposerLayerConnections(settings)).toEqual([{ id: 'another', name: 'Another' }]);
    expect(generation.executeGeneration).not.toHaveBeenCalled();
  });

  it('从设置勾选模型到请求、画布保存和整组重开走真实生成流程', async () => {
    vi.mocked(generation.executeGeneration).mockRestore();
    const nonce = process.env.CANVAS_TEST_NONCE ?? crypto.randomUUID();
    const pngs = [
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGOQq7jTAAAEHQHznLKrNgAAAABJRU5ErkJggg==',
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGOQq7jDAAADnQFzajaX4QAAAABJRU5ErkJggg==',
    ];
    const base = source('base');
    const input = 'data:image/png;base64,' + pngs[0];
    base.data.imageUrl = input;
    useAppStore.setState({ nodes: [base], config: { theme: 'system', providers: {}, generalModels: [] } });
    useAppStore.getState().saveProviderConfig('direct', {
      ...config().providers.direct, baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    });
    expect(getComposerLayerConnections(useAppStore.getState().config)).toEqual([{ id: 'direct', name: 'Studio' }]);
    const parts = pngs.map((data) => ({ inlineData: { mimeType: 'image/png', data } }));
    const submit = vi.fn(async (_url: string, _init: RequestInit) => Response.json({
      candidates: [{ content: { parts: [{ ...parts[0], thought: true }, { text: 'layers' }, ...parts] } }],
    }));
    vi.stubGlobal('fetch', submit);
    vi.spyOn(files, 'persistMediaUrlToProjectData').mockImplementation(async (url) => ({
      mediaUrl: 'asset://layer-' + pngs.indexOf(url.split(',')[1]) + '.png', sourceUrl: url,
    }));
    const layers = await generateComposerLayers({ ...request, source: input, instruction: nonce });
    expect(submit).toHaveBeenCalledOnce();
    const [url, init] = submit.mock.calls[0];
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-nano-banana-3:generateContent');
    const sent = JSON.parse(String(init.body));
    expect(sent.generationConfig.imageConfig).toMatchObject({ background: 'AUTO', imageSize: '2K', aspectRatio: '16:9' });
    expect(sent.contents[0].parts.filter((p: { inlineData?: unknown }) => p.inlineData)).toEqual([parts[0]]);
    expect(JSON.stringify(sent.contents)).toContain(nonce);
    expect(layers).toEqual(['asset://layer-0.png', 'asset://layer-1.png', 'asset://layer-2.png']);
    const nodes = useAppStore.getState().nodes;
    expect(nodes[0].data.imageUrl).toBe(input);
    expect(nodes.filter((item) => item.data.imageLayer)).toHaveLength(3);
    const savedPrompt = nodes.find((item) => item.data.imageLayer?.index === 0)?.data.prompt;
    expect(savedPrompt).toContain(nonce);
    if (process.env.CANVAS_TEST_NONCE) console.info('AC-2/3 saved layer prompt', savedPrompt, layers);
  });

  const tag = process.env.CANVAS_TEST_NONCE ?? crypto.randomUUID();
  it(`仅引用选中图片，单次提交并以返回序号装配整组 ${tag}`, async () => {
    const originals = [source('base'), source('other')];
    useAppStore.setState({ nodes: structuredClone(originals) });
    vi.mocked(generation.executeGeneration).mockImplementation(async (id) => {
      const state = useAppStore.getState();
      const target = state.nodes.find((node) => node.id === id)!;
      expect(target.data).toMatchObject({ type: 'ai-image', role: 'generator', batchCount: 1, provider: 'general',
        model: 'general/layer-model', imageSize: '2K', aspectRatio: '16:9', prompt: `@{other:other}\n${tag}` });
      expect(state.edges).toMatchObject([{ source: 'other', target: id }]);
      return deliver(id, [1, 2, 0], target.data.prompt!.split('\n')[1]);
    });
    expect(await generateComposerLayers({ ...request, source: 'other.png', instruction: tag }))
      .toEqual([0, 1, 2].map((index) => `${tag}-${index}.png`));
    expect(generation.executeGeneration).toHaveBeenCalledOnce();
    expect(useAppStore.getState().nodes.slice(0, 2)).toEqual(originals);
    expect(useAppStore.getState().history).toHaveLength(1);
    expect(files.saveBinaryToProjectData).not.toHaveBeenCalled();
  });

  it('把编辑器的临时工作副本保存为独立源节点，和生成节点一起加入一次历史', async () => {
    const blobUrl = URL.createObjectURL(new Blob(['working-copy'], { type: 'image/png' }));
    try {
      await generateComposerLayers({ ...request, source: blobUrl, width: 1152, height: 2048, imageSize: '1K', instruction: '' });
    } finally {
      URL.revokeObjectURL(blobUrl);
    }
    expect(files.saveBinaryToProjectData).toHaveBeenCalledExactlyOnceWith(new TextEncoder().encode('working-copy'),
      'project', expect.stringMatching(/^composer_layer_.*\.png$/), expect.objectContaining({ assertCurrent: expect.any(Function) }));
    const { nodes, edges, history } = useAppStore.getState();
    expect(nodes[1].data).toMatchObject({ type: 'source-image', imageUrl: 'asset://copy.png', imageWidth: 1152, imageHeight: 2048 });
    expect(edges).toMatchObject([{ source: nodes[1].id, target: expect.any(String) }]);
    expect(nodes.find((node) => node.id === edges[0].target)?.data).toMatchObject({ imageSize: '1K', aspectRatio: '9:16' });
    expect(JSON.stringify(nodes)).not.toContain('blob:');
    expect(history).toHaveLength(1);
    expect(history[0].nodes).toEqual([source('base')]);
  });

  it.each(['data:image/png;base64,AA==', 'file:///external/image.png'])('原生项目的临时图片另存为参考，避免执行前规范化改写原节点 %s', async (inline) => {
    const original = source('base');
    vi.spyOn(files, 'getProjectDataDir').mockResolvedValue('/project');
    vi.spyOn(files, 'fetchImageForCrop').mockResolvedValue('data:image/png;base64,AA==');
    original.data.imageUrl = inline;
    useAppStore.setState({ nodes: [original], projectExecutionContext: {
      kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'test', projectId: 'owner',
      canvasId: 'project', episodeId: null, projectEpoch: 1, canvasEpoch: 1, canvasRevision: 0,
    } });
    await generateComposerLayers({ ...request, source: inline });
    const { nodes, edges } = useAppStore.getState();
    expect(edges[0].source).not.toBe(original.id);
    expect(nodes.find((item) => item.id === edges[0].source)?.data.imageUrl).toBe('asset://image.png');
    expect(nodes[0].data.imageUrl).toBe(inline);
  });

  function openNativeCanvas(nodes: Node<BaseNodeData>[], root: string) {
    vi.spyOn(files, 'getProjectDataDir').mockResolvedValue(root);
    useAppStore.setState({ nodes, projectExecutionContext: {
      kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'test', projectId: 'owner',
      canvasId: 'project', episodeId: null, projectEpoch: 1, canvasEpoch: 1, canvasRevision: 0,
    } });
  }

  it('原生项目内的同一张图从 file URL 规范化为 Tauri 素材 URL 后仍可回填', async () => {
    const base = source('base');
    const root = 'C:/Project';
    const name = '原图 ' + tag + '.png';
    const input = 'file:///c:/project/' + encodeURIComponent(name);
    Object.assign(base.data, { imageUrl: input, relativePath: name, assetId: 'original', mediaVersion: 1 });
    openNativeCanvas([base], root);
    vi.spyOn(core, 'getProjectDataDir').mockResolvedValue(root);
    vi.spyOn(core, 'getNativeProjectOwner').mockReturnValue('owner');
    vi.mocked(fs.exists).mockResolvedValueOnce(true);
    vi.spyOn(core, 'getAssetUrlFromPath').mockImplementation(async (path) => 'https://asset.localhost/' + encodeURIComponent(path));
    vi.mocked(generation.executeGeneration).mockImplementation(async (id) => {
      const [normalized] = await normalizeProjectMediaNodes('project', [base]);
      expect(normalized.data.imageUrl).toBe('https://asset.localhost/' + encodeURIComponent(root + '/' + name));
      useAppStore.getState().updateNodeDataTransient(base.id, normalized.data);
      return deliver(id, undefined, tag);
    });
    await expect(generateComposerLayers({ ...request, source: input })).resolves.toEqual(
      [0, 1, 2].map((index) => `${tag}-${index}.png`),
    );
    expect(useAppStore.getState().edges).toMatchObject([{ source: base.id }]);
    expect(files.saveBinaryToProjectData).not.toHaveBeenCalled();
    expect(generation.executeGeneration).toHaveBeenCalledOnce();
  });

  it.each([
    ['同名不同文件', 'other', 'file:///project/a/image.png', { imageUrl: 'asset://localhost/project/b/image.png' }],
    ['POSIX 路径大小写不同', 'other', 'file:///project/image.png', { imageUrl: 'asset://localhost/project/Image.png' }],
    ['远程链接参数改变', 'other', 'https://example.invalid/image.png?a=1', { imageUrl: 'https://example.invalid/image.png?a=2' }],
    ['输入图原址换版', 'other', 'file:///project/image.png', { mediaVersion: 2 }],
    ['宿主图原址换版', 'base', 'file:///project/image.png', { mediaVersion: 2 }],
  ] as const)('原生项目发现%s时仅保留画布回执', async (_scenario, changedId, input, patch) => {
    const base = source('base'), other = source('other');
    base.data.mediaVersion = 1;
    other.data.mediaVersion = 1;
    other.data.imageUrl = input;
    openNativeCanvas([base, other], '/project');
    vi.mocked(generation.executeGeneration).mockImplementation(async (id) => {
      useAppStore.getState().updateNodeDataTransient(changedId, patch);
      return deliver(id);
    });
    await expect(generateComposerLayers({ ...request, source: input })).rejects.toThrow('当前图层已更改');
    expect(useAppStore.getState().nodes.filter((node) => node.data.imageLayer)).toHaveLength(3);
    expect(generation.executeGeneration).toHaveBeenCalledOnce();
  });

  it('保留抠图的文件名前缀和 MIME 扩展名', async () => {
    await saveComposerSourceToProject('data:image/jpeg;base64,AA==', 'project');
    expect(files.saveDataUrlToProjectData).toHaveBeenCalledWith('data:image/jpeg;base64,AA==', 'project',
      expect.stringMatching(/^composer_subject_\d+\.jpg$/), undefined);
  });

  it('不通过图层引用引入节点上的蒙版或标注', async () => {
    const original = source('base');
    original.data.annotation = 'annotation.png';
    original.data.imageUrl = 'data:image/png;base64,AA==';
    useAppStore.setState({ nodes: [original] });
    await generateComposerLayers({ ...request, source: original.data.imageUrl });
    const { edges, nodes } = useAppStore.getState();
    expect(edges[0].source).toBe(nodes[1].id);
    expect(nodes[1].data.annotation).toBeUndefined();
    expect(nodes[0]).toEqual(original);
  });

  it.each(['@{other:图}', '@asset{other.png}', '@drama{other:人物}'])('拒绝额外引用 %s，且不产生画布写入', async (instruction) => {
    await expect(generateComposerLayers({ ...request, instruction })).rejects.toThrow('其他素材引用');
    expect(generation.executeGeneration).not.toHaveBeenCalled();
    expect(useAppStore.getState().nodes).toEqual([source('base')]);
  });

  it('未启用分层模型时不发起任务', async () => {
    useAppStore.setState({ config: { ...config(), generalModels: [] } });
    await expect(generateComposerLayers(request)).rejects.toThrow('请先启用');
    expect(generation.executeGeneration).not.toHaveBeenCalled();
    expect(useAppStore.getState().history).toHaveLength(0);
  });

  it.each(['revision', 'source'])('临时图落盘时画布改变，禁止新增节点和提交 %s', async (change) => {
    vi.mocked(files.saveDataUrlToProjectData).mockImplementation(async () => {
      if (change === 'revision') useAppStore.getState().incrementRevision();
      else useAppStore.getState().updateNodeDataTransient('base', { imageUrl: 'replacement.png' });
      return { assetUrl: 'asset://new.png', filePath: 'new.png' };
    });
    await expect(generateComposerLayers({ ...request, source: 'data:image/png;base64,AA==' })).rejects.toThrow('已变化');
    expect(generation.executeGeneration).not.toHaveBeenCalled();
    const expected = source('base');
    if (change === 'source') expected.data.imageUrl = 'replacement.png';
    expect(useAppStore.getState().nodes).toEqual([expected]);
  });

  it.each(['switch', 'cancel', 'close', 'source', 'missing', 'unknown'])('拒绝错位或不完整的交付，且不自动重试 %s', async (failure) => {
    let open = true;
    vi.mocked(generation.executeGeneration).mockImplementation(async (id) => {
      if (failure === 'unknown') return { success: false, message: '未知提交状态' };
      const result = deliver(id, failure === 'missing' ? [0, 2] : undefined);
      if (failure === 'switch') useAppStore.setState({ currentProjectId: 'different' });
      if (failure === 'cancel') cancelProjectCanvasDerivations('project');
      if (failure === 'close') open = false;
      if (failure === 'source') useAppStore.getState().updateNodeDataTransient('base', { imageUrl: 'other.png' });
      return result;
    });
    await expect(generateComposerLayers({ ...request, isCurrent: () => open })).rejects.toThrow(
      failure === 'missing' ? '分层结果不完整' : failure === 'unknown' ? '未知提交状态' : '当前图层已更改',
    );
    expect(generation.executeGeneration).toHaveBeenCalledOnce();
  });
});
