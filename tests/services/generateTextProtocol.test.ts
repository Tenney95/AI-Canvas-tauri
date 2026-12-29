/**
 * generateTextProtocol — 回归测试：custom text model protocol。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { generateText, generateTextResult } from '../../src/services/ai/generateText';
import { useAppStore } from '../../src/store/useAppStore';
import { resolvePromptWithMediaRefs } from '../../src/services/ai/promptResolver';
import * as imageUtils from '../../src/services/ai/imageUtils';
import * as promptResolver from '../../src/services/ai/promptResolver';
import type { MediaReference, ModelExecutionProfile } from '../../src/types/aiTypes';
import type { ProviderModelSelection, WorkflowDefinition } from '../../src/types';
import { getPendingTasksForProject } from '../../src/services/pollManager';
import type { InstalledPlugin } from '../../src/types/plugin';
import { revokePluginProtocolPresets } from '../../src/services/plugins/pluginProtocolPresetService';
const protocolNative = vi.hoisted(() => ({ invoke: vi.fn(), desktop: false }));
vi.mock('@tauri-apps/api/core', async (original) => ({
  ...await original<typeof import('@tauri-apps/api/core')>(), invoke: (...args: unknown[]) => protocolNative.invoke(...args), isTauri: () => protocolNative.desktop,
}));

vi.mock('../../src/services/comfyWorkflow/comfyProgress', () => ({ createComfyProgressSession: () => ({
  clientId: 'text-workflow-progress', waitUntilReady: async () => {}, bindPrompt: () => {}, close: () => {},
}) }));
vi.mock('../../src/services/comfyWorkflow/comfyMemory', () => ({ maybeAutoReleaseComfyMemory: async () => {} }));

const jsonResponse = (payload: unknown) => new Response(JSON.stringify(payload), {
  status: 200,
  headers: { 'Content-Type': 'application/json' },
});

beforeEach(() => {
  vi.unstubAllGlobals();
  useAppStore.setState(useAppStore.getInitialState(), true);
  protocolNative.desktop = false; protocolNative.invoke.mockReset(); revokePluginProtocolPresets();
});

describe('文本节点的 Anthropic 兼容输出预算', () => {
  it.each([
    ['general', 'general/bound', 'claude-qa', 2_048, 1_024],
    ['apimart', 'apimart/claude-qa', 'apimart/claude-qa', 12_576, 1_572],
    ['apimart', 'apimart/claude-qa', 'CLAUDE_QA', 8_192, 1_024],
    ['apimart', 'apimart/claude-qa', 'another', 2_048, 4_096],
    ['apimart', 'apimart/claude-qa', 'claude-qa', undefined, 4_096],
  ] as const)('%s 按当前型号 %s 对应的选择 %s 和窗口 %s 设置上限', async (provider, model, id, contextWindow, limit) => {
    const key = provider === 'general' ? 'custom-text' : provider;
    useAppStore.setState(({ config }) => ({ config: {
      ...config,
      providers: { [key]: {
        name: '测试', apiKey: 'fixture', baseUrl: 'https://gateway.example/v1',
        catalogId: provider === 'general' ? 'custom-openai' : 'apimart', chatApiProtocol: 'anthropic-compatible',
        selectedModels: [
          { id, name: '同名', category: 'text', provider: key, contextWindow },
          ...(id === 'another' ? [{ id: 'claude-qa', name: '同名', category: 'text' as const, provider: key }] : []),
        ],
      } },
      generalModels: [{ id: 'bound', name: '同名', category: 'text', modelId: 'claude-qa',
        providerConfigId: 'custom-text', contextWindow: provider === 'general' ? contextWindow : 64_000 }],
    } }));
    const fetch = vi.fn().mockResolvedValue(jsonResponse({ content: [{ type: 'text', text: '完成' }] }));
    vi.stubGlobal('fetch', fetch);
    await expect(generateText({ provider, model, prompt: '测试' })).resolves.toBe('完成');
    expect(JSON.parse(String(fetch.mock.calls[0][1].body))).toMatchObject({ model: 'claude-qa', max_tokens: limit });
  });
});

it('rejects a saved direct text submission from a retired built-in connection before fetching', async () => {
  useAppStore.setState((state) => ({ config: { ...state.config, providers: {
    ...state.config.providers, 'old-sora': { name: 'Sora2U', catalogId: 'sora2u', apiKey: 'synthetic-key', baseUrl: 'https://sora2u.com' },
  } } }));
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);

  await expect(generateText({ provider: 'old-sora', model: 'old-sora/text-model', prompt: '测试' }))
    .rejects.toThrow('内置厂商已下架');
  expect(fetch).not.toHaveBeenCalled();
});

function installResponsesPlugin(catalogId: 'custom-openai' | 'volcengine' = 'custom-openai') {
  const reference = { pluginId: 'example.responses', presetId: 'responses' };
  const plugin: InstalledPlugin = { id: reference.pluginId, enabled: true, source: 'definePlugin({tools:{}});', sourceDigest: 'a'.repeat(64), revisionDigest: 'b'.repeat(64), installedAt: 1, updatedAt: 1,
    manifest: { apiVersion: 2, requiredCapabilities: ['model.protocolPresets'], id: reference.pluginId, name: 'Responses', version: '1.0.0', category: 'utility', runtime: 'javascript', entry: 'main.js', permissions: [],
      contributes: { nodeTools: [], modelProtocols: [{ id: 'responses', name: 'Responses', category: 'text', adapter: 'openai-responses' }] } } };
  useAppStore.setState((state) => ({ installedPlugins: [plugin], config: { ...state.config, providers: { p: { name: 'p', catalogId, apiKey: 'key', baseUrl: 'https://gateway.example/v1' } },
    generalModels: [{ id: 'plugin-model', name: 'plugin model', modelId: 'configured-model', category: 'text', providerConfigId: 'p', executionProfile: { preset: 'plugin', plugin: reference } }] } }));
  protocolNative.desktop = true;
  protocolNative.invoke.mockResolvedValue({ pluginId: plugin.id, exists: true, enabled: true, snapshotVerified: true, healthCode: 'ready', activeSourceDigest: plugin.sourceDigest,
    activeRevisionDigest: plugin.revisionDigest, dependencyFingerprint: 'c'.repeat(64), modelProtocols: plugin.manifest.contributes.modelProtocols });
  return plugin;
}

it('uses a verified plugin for five-image text generation and rejects a result after revocation', async () => {
  const plugin = installResponsesPlugin();
  const payload = { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: '五图齐全' }] }] };
  const fetch = vi.fn().mockResolvedValue(jsonResponse(payload)); vi.stubGlobal('fetch', fetch);
  const params = { provider: 'general', model: 'general/plugin-model', prompt: '分析五图', imageUrls: Array.from({ length: 5 }, (_, i) => `data:image/png;base64,${i}AAA`) };
  await expect(generateText(params)).resolves.toBe('五图齐全');
  expect(fetch.mock.calls[0][0]).toBe('https://gateway.example/v1/responses');
  expect(JSON.parse(fetch.mock.calls[0][1].body).input[0].content.filter((item: { type: string }) => item.type === 'input_image')).toHaveLength(5);
  fetch.mockResolvedValue({ ok: true, json: async () => { revokePluginProtocolPresets(plugin.id); return payload; } });
  await expect(generateText(params)).rejects.toThrow();
  useAppStore.setState({ installedPlugins: [] }); fetch.mockClear();
  await expect(generateText(params)).rejects.toThrow('未安装');
  expect(fetch).not.toHaveBeenCalled();
});

describe('Volcengine text-node media preparation with a protocol preset', () => {
  const params = { provider: 'general', model: 'general/plugin-model', prompt: '分析参考图',
    imageUrls: ['data:image/png;base64,AQID'] };

  it.each(['disabled', 'unavailable'] as const)('rejects a %s plugin before reading or uploading reference images', async (state) => {
    const plugin = installResponsesPlugin('volcengine');
    if (state === 'disabled') useAppStore.setState({ installedPlugins: [{ ...plugin, enabled: false }] });
    else protocolNative.invoke.mockResolvedValueOnce({ pluginId: plugin.id, healthCode: 'invalid' });
    const resolvePrompt = vi.spyOn(promptResolver, 'resolvePromptToChatContent');
    const upload = vi.spyOn(imageUtils, 'resolveContentImageUrls');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    try {
      await expect(generateText(params)).rejects.toThrow(state === 'disabled' ? '未启用' : '活动版本不可用');
      expect(resolvePrompt).not.toHaveBeenCalled();
      expect(upload).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      resolvePrompt.mockRestore();
      upload.mockRestore();
    }
  });

  it.each(['plugin', 'caller'] as const)('cancels an in-flight reference upload when the %s cancels', async (source) => {
    const plugin = installResponsesPlugin('volcengine');
    const caller = new AbortController();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const resolvePrompt = vi.spyOn(promptResolver, 'resolvePromptToChatContent');
    const upload = vi.spyOn(imageUtils, 'resolveContentImageUrls').mockImplementationOnce((_content, _provider, signal) =>
      new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true })));
    try {
      const result = generateText({ ...params, signal: caller.signal });
      const rejected = expect(result).rejects.toMatchObject({ name: 'AbortError' });
      await vi.waitFor(() => expect(upload).toHaveBeenCalledOnce());
      const signal = upload.mock.calls[0][2];
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(resolvePrompt).toHaveBeenCalledWith(params.prompt, { signal });
      expect(protocolNative.invoke).toHaveBeenCalledWith('get_plugin_registration_status', { pluginId: plugin.id });
      expect(protocolNative.invoke.mock.invocationCallOrder[0]).toBeLessThan(resolvePrompt.mock.invocationCallOrder[0]);
      if (source === 'plugin') revokePluginProtocolPresets(plugin.id);
      else caller.abort();
      await rejected;
      expect(signal?.aborted).toBe(true);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      caller.abort();
      resolvePrompt.mockRestore();
      upload.mockRestore();
    }
  });
});

it('sends all five reference images through the native Responses text-node path', async () => {
  useAppStore.setState((state) => ({ config: { ...state.config,
    providers: { ...state.config.providers, 'responses-provider': {
      name: 'Responses', catalogId: 'custom-openai', apiKey: 'secret', baseUrl: 'https://gateway.example/v1',
      chatApiProtocol: 'openai-compatible',
    } },
    generalModels: [{ id: 'responses-vision', name: 'Vision', modelId: 'configured-model', category: 'text',
      providerConfigId: 'responses-provider', inputModalities: ['text', 'image'], executionProfile: { preset: 'openai-responses' } }],
  } }));
  const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse({ status: 'completed', output: [
    { type: 'message', content: [{ type: 'output_text', text: '风格分析' }] },
  ] }));
  vi.stubGlobal('fetch', fetchMock);
  const images = Array.from({ length: 5 }, (_, index) => `data:image/png;base64,${index}AAA`);
  await expect(generateText({ provider: 'general', model: 'general/responses-vision', prompt: '分析五图', imageUrls: images }))
    .resolves.toBe('风格分析');
  expect(fetchMock.mock.calls[0][0]).toBe('https://gateway.example/v1/responses');
  expect(JSON.parse(fetchMock.mock.calls[0][1].body).input[0].content.slice(1))
    .toEqual(images.map((url) => ({ type: 'input_image', image_url: url, detail: 'auto' })));
});

describe('已有文本型号的勾选状态', () => {
  function setup(provider: 'general' | 'apimart', state: 'unchecked' | 'empty' | 'changed' | 'hidden' | 'legacy' | 'auto') {
    const connection = provider === 'general' ? 'custom-text' : provider;
    const id = 'qa-text';
    const selected = {
      id: state === 'unchecked' ? 'qa-other' : id, name: '同名', provider: connection,
      category: state === 'changed' || state === 'auto' ? 'image' as const : 'text' as const,
      categoryManual: state === 'changed',
    };
    useAppStore.setState(({ config }) => ({ config: {
      ...config,
      providers: { [connection]: {
        name: '测试', apiKey: 'fixture', baseUrl: 'https://gateway.example/v1',
        catalogId: provider === 'general' ? 'custom-openai' : 'apimart',
        selectedModels: state === 'legacy' ? undefined : state === 'empty' ? [] : [selected],
        visibleModelCategories: state === 'hidden' ? ['image'] : undefined,
      } },
      generalModels: [{ id: 'bound', name: '同名', category: state === 'changed' ? 'image' : 'text',
        modelId: id, providerConfigId: 'custom-text' }],
    } }));
    const fetch = vi.fn().mockResolvedValue(jsonResponse({ choices: [{ message: { content: '完成' } }] }));
    vi.stubGlobal('fetch', fetch);
    const model = provider === 'general' ? 'general/bound' : 'apimart/qa-text';
    return { fetch, params: { provider, model, prompt: '正文' } };
  }

  describe.each(['apimart', 'general'] as const)('%s', (provider) => {
    it.each(['unchecked', 'empty', 'changed'] as const)('在解析素材和请求前拒绝 %s，不切换到同名型号', async (state) => {
      const { fetch, params } = setup(provider, state);
      const resolve = vi.spyOn(promptResolver, 'resolvePromptToChatContent');
      try {
        await expect(generateText(params)).rejects.toThrow('文本模型配置已变化，请重新选择');
        await expect(generateTextResult({ ...params, nodeId: 'old-node' })).rejects.toThrow('文本模型配置已变化，请重新选择');
        expect(resolve).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
      } finally {
        resolve.mockRestore();
      }
    });

    it.each(['hidden', 'legacy'] as const)('仅隐藏分类或未提供勾选清单时按原型号提交 %s', async (state) => {
      const { fetch, params } = setup(provider, state);
      await expect(generateText(params)).resolves.toBe('完成');
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(fetch.mock.calls[0][1].body))).toMatchObject({ model: 'qa-text' });
    });
  });

  it.each([
    ['qa-ml-3.2', 'qa-ml-32'],
    ['qa/team', 'qa-team'],
    ['qa-name', 'QA-Name'],
  ])('目录分别列出 %s 与 %s 时，旧节点不能借用相近型号的勾选和识图开关', async (raw, near) => {
    const { params, fetch } = setup('apimart', 'hidden');
    fetch.mockImplementation(async () => jsonResponse({ choices: [{ message: { content: '完成' } }] }));
    const item = (id: string, image: boolean): ProviderModelSelection => ({
      id, name: id, provider: 'apimart', category: 'text', inputModalities: image ? ['text', 'image'] : ['text'],
    });
    const original = item(raw, false);
    const selected = item('apimart/' + near, true);
    const update = (catalogModels?: ProviderModelSelection[], selectedModels = [selected]) => {
      useAppStore.setState(({ config }) => ({ config: { ...config, providers: {
        apimart: { ...config.providers.apimart, catalogModels, selectedModels },
      } } }));
    };
    const current = { ...params, model: 'apimart/' + raw };
    const imageUrls = ['data:image/png;base64,AQID'];
    const catalog = [item('apimart/' + raw, false), item(near, true)];
    update(catalog);
    const resolve = vi.spyOn(promptResolver, 'resolvePromptToChatContent');
    try {
      await expect(generateText(current)).rejects.toThrow('请重新选择');
      await expect(generateTextResult({ ...current, imageUrls })).rejects.toThrow('请重新选择');
      expect(fetch).not.toHaveBeenCalled();
      expect(resolve).not.toHaveBeenCalled();
    } finally {
      resolve.mockRestore();
    }
    update(catalog, [selected, original]);
    await expect(generateText({ ...current, imageUrls })).rejects.toThrow('未启用图片输入');
    await expect(generateText(current)).resolves.toBe('完成');
    await expect(generateText({ ...params, model: 'apimart/' + near })).resolves.toBe('完成');
    for (const legacy of [undefined, [original], [selected]]) {
      update(legacy);
      await expect(generateText(current)).resolves.toBe('完成');
    }
    expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init.body)).model)).toEqual([raw, near, raw, raw, raw]);
  });

  it('内置型号保留自动分类的兼容性', async () => {
    const { fetch, params } = setup('apimart', 'auto');
    await expect(generateText(params)).resolves.toBe('完成');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('文本模型显式关闭图片输入', () => {
  it.each([
    ['general', 'deepseek-flash', 'deepseek-flash'],
    ['apimart', 'deepseek-flash', 'deepseek-flash'],
    ['muse', 'muse-chat', 'muse-chat'],
    ['muse', 'muse-chat', 'muse/muse-chat'],
    ['apimart', 'deepseek-flash', 'apimart/deepseek-flash'],
    ['apimart', 'gemini-3.8-flash', 'GEMINI-3.8-FLASH'],
    ['apimart', 'gemini-3.8-flash', 'gemini_3.8_flash'],
  ] as const)('%s 的 %s 按已选 ID %s 拦截直接附图和提示词引用', async (provider, id, selectedId) => {
    const connectionId = provider === 'general' ? 'vision-connection' : provider;
    const model = provider === 'general' ? 'general/saved' : `${provider}/${id}`;
    const imageUrl = 'data:image/png;base64,AQID';
    useAppStore.setState((state) => ({
      nodes: [{ id: 'picture', type: 'ai-image', position: { x: 0, y: 0 },
        data: { type: 'ai-image', label: '参考图', imageUrl } }],
      config: { ...state.config,
        providers: { [connectionId]: { name: '测试', apiKey: 'fixture', baseUrl: 'https://gateway.example/v1',
          catalogId: provider === 'general' ? 'volcengine' : provider,
          selectedModels: [{ id: selectedId, name: id, category: 'text', provider: connectionId, inputModalities: ['text'] }] } },
        generalModels: [{ id: 'saved', name: id, modelId: id, category: 'text',
          providerConfigId: connectionId, inputModalities: ['text'] }],
      },
    }));
    const upload = vi.spyOn(imageUtils, 'resolveContentImageUrls');
    const encode = vi.spyOn(imageUtils, 'resolveChatContentImageDataUrls');
    const muse = vi.spyOn(await import('../../src/services/ai/museTextService'), 'streamMuseText').mockResolvedValue('错误发送');
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    try {
      await expect(generateText({ provider, model, prompt: '分析图片', imageUrls: [imageUrl] })).rejects.toThrow('未启用图片输入');
      await expect(generateText({ provider, model, prompt: '分析 @{picture:参考图}' })).rejects.toThrow('未启用图片输入');
      expect(upload).not.toHaveBeenCalled();
      expect(encode).not.toHaveBeenCalled();
      expect(muse).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      upload.mockRestore();
      encode.mockRestore();
      muse.mockRestore();
    }
  });
});

describe('director previs video input through text generation', () => {
  const reference: MediaReference = {
    kind: 'video', origin: 'prompt', role: 'reference', sourceNodeId: 'video-node',
    url: 'https://assets.example/director-original.mp4',
  };
  const frameSheet = {
    imageUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    context: '按时间顺序阅读画面。音轨音量抽样：0.00–2.00 秒接近静音。',
  };
  const params = { provider: 'general', model: 'general/director-model', prompt: '根据视频1还原镜头运动' };

  function configureModel(inputModalities?: Array<'text'>) {
    useAppStore.setState((state) => ({ config: { ...state.config,
      providers: { 'director-provider': { name: '通用接口', catalogId: 'custom-openai',
        apiKey: 'fixture-key', baseUrl: 'https://gateway.example/v1' } },
      generalModels: [{ id: 'director-model', name: 'GPT-6.2 Sol', modelId: 'gpt-6.2-sol',
        category: 'text', providerConfigId: 'director-provider', inputModalities }],
    } }));
  }

  it('sends the frame sheet with timecoded context to a known vision model without sharing the source URL', async () => {
    configureModel();
    const prepareFrameFallback = vi.fn().mockResolvedValue(frameSheet);
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: '预演场景' } }] }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(generateText(params, { reference, assertCurrent: vi.fn(), prepareFrameFallback }))
      .resolves.toBe('预演场景');

    expect(prepareFrameFallback).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal));
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://gateway.example/v1/chat/completions');
    const requestBody = String(fetchMock.mock.calls[0]?.[1]?.body);
    expect(requestBody).not.toContain(reference.url);
    expect(JSON.parse(requestBody).messages).toEqual([{ role: 'user', content: [
      { type: 'text', text: params.prompt },
      { type: 'image_url', image_url: { url: frameSheet.imageUrl } },
      { type: 'text', text: frameSheet.context },
    ] }]);
  });

  it('stops before preparing media or sending a request when the connection declares text-only input', async () => {
    configureModel(['text']);
    const prepareFrameFallback = vi.fn();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(generateText(params, { reference, assertCurrent: vi.fn(), prepareFrameFallback }))
      .rejects.toThrow('请选择支持视频或图片输入的模型生成预演');

    expect(prepareFrameFallback).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not submit after the video source changes during frame preparation', async () => {
    configureModel();
    let current = true;
    const assertCurrent = () => {
      if (!current) throw new DOMException('视频来源已变更', 'AbortError');
    };
    const prepareFrameFallback = vi.fn(async () => {
      current = false;
      return frameSheet;
    });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(generateText(params, { reference, assertCurrent, prepareFrameFallback }))
      .rejects.toMatchObject({ name: 'AbortError' });

    expect(prepareFrameFallback).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('local ComfyUI text execution', () => {
  function installTextWorkflow(graphOverride?: Record<string, unknown>) {
    localStorage.clear();
    const graph = graphOverride ?? {
      '1': { class_type: 'TE_text_display', inputs: { text: 'original saved input' } },
      '2': { class_type: 'TE_Qwen_Image_2_1_Prompt_Enhancer', inputs: { 输入提示词: ['1', 0] } },
      '7': { class_type: 'SaveText', inputs: { text: ['2', 0], format: 'txt', filename_prefix: 'enhanced' } },
    };
    const workflow: WorkflowDefinition = { id: 'wf-local-text', name: '本地提示词增强', category: 'ai-text',
      adapterType: 'comfyui', fileName: 'local-text.json', fileContent: JSON.stringify(graph), createdAt: 1,
      ioNodes: [{ nodeId: '1', title: '提示词', type: 'prompt' },
        ...['3', '4'].filter((nodeId) => Object.hasOwn(graph, nodeId))
          .map((nodeId) => ({ nodeId, title: '参考图', type: 'image' as const }))],
      defaultNodes: { prompt: '1', ...(Object.hasOwn(graph, '3') ? { image: '3' } : {}) } };
    useAppStore.setState((state) => ({ currentProjectId: 'text-project', workflows: [workflow],
      nodes: [{ id: 'text-node', type: 'ai-text', position: { x: 0, y: 0 },
        data: { type: 'ai-text', label: '提示词增强', provider: 'comfyui', model: 'comfyui/workflow',
          workflowId: workflow.id, prompt: 'new prompt', status: 'loading' } }],
      config: { ...state.config, providers: {}, comfyUIUrl: 'http://comfy-text.test:8188', comfyMemoryPolicy: 'smart' } }));
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/upload/image')) return jsonResponse({ name: 'uploaded-reference.png', subfolder: '', type: 'input' });
      if (url.endsWith('/prompt') && init?.method === 'POST') return jsonResponse({ prompt_id: 'original-text-task' });
      if (url.includes('/history/')) return jsonResponse({ 'original-text-task': { status: { completed: true, status_str: 'success' },
        outputs: { '1': { text: ['original saved input'] }, '7': { text: ['完整增强后的文本\n第二行'], files: [{ filename: 'enhanced.txt', type: 'output' }] } } } });
      throw new Error(`Unexpected local text request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    return { workflow, fetchMock };
  }

  it.each([false, true])('runs a local workflow without a provider key and preserves its SaveText result (string wrapper=%s)', async (stringWrapper) => {
    const { workflow, fetchMock } = installTextWorkflow();
    const params = { provider: 'comfyui', model: 'comfyui/workflow', nodeId: 'text-node',
      workflowId: workflow.id, prompt: 'new prompt' };
    const result = stringWrapper ? await generateText(params) : await generateTextResult(params);
    expect(result).toEqual(stringWrapper ? '完整增强后的文本\n第二行'
      : { text: '完整增强后的文本\n第二行', comfyTaskId: 'original-text-task' });
    const posts = fetchMock.mock.calls.filter(([url, init]) => url.endsWith('/prompt') && init?.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(JSON.parse(String(posts[0][1]?.body)).prompt['1'].inputs.text).toBe('new prompt');
    expect(fetchMock.mock.calls.every(([url]) => url.startsWith('http://comfy-text.test:8188/'))).toBe(true);
    expect(fetchMock.mock.calls.some(([url]) => url.includes('/view') || url.includes('/chat') || url.includes('/images/generations'))).toBe(false);
    expect(getPendingTasksForProject('text-project')[0]).toMatchObject({ nodeId: 'text-node', nodeType: 'ai-text',
      taskId: 'original-text-task', submitted: true, comfyTextOutputNodeIds: ['7'], comfyRecoveryState: 'save_pending' });
    expect(workflow.fileContent).toContain('original saved input');
  });

  it('uses an explicit input instead of the default and uploads reference images through that same local server', async () => {
    const { workflow, fetchMock } = installTextWorkflow({
      '1': { class_type: 'TE_text_display', inputs: { text: 'original saved input' } },
      '2': { class_type: 'TE_Qwen_Image_2_1_Prompt_Enhancer', inputs: { 输入提示词: ['1', 0], 图片: ['3', 0] } },
      '3': { class_type: 'LoadImage', inputs: { image: 'existing.png' } },
      '7': { class_type: 'SaveText', inputs: { text: ['2', 0] } },
    });
    await generateTextResult({ provider: 'comfyui', model: 'comfyui/workflow', nodeId: 'text-node', workflowId: workflow.id,
      workflowInputs: { '1': 'explicit input' }, prompt: 'default input', imageUrls: ['data:image/png;base64,AQID'] });
    const upload = fetchMock.mock.calls.find(([url]) => url.endsWith('/upload/image'));
    expect(upload?.[1]?.body).toBeInstanceOf(FormData);
    expect(upload?.[1]?.headers).toBeUndefined();
    const submission = fetchMock.mock.calls.find(([url]) => url.endsWith('/prompt'));
    const sent = JSON.parse(String(submission?.[1]?.body)).prompt;
    expect(sent['1'].inputs.text).toBe('explicit input');
    expect(sent['3'].inputs.image).toBe('uploaded-reference.png');
    expect(sent['7'].inputs.text).toEqual(['2', 0]);
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/prompt'))).toHaveLength(1);
  });

  it('keeps image numbers in the prompt and binds the selected LoadImage before assigning direct references', async () => {
    const { workflow, fetchMock } = installTextWorkflow({
      '1': { class_type: 'TE_text_display', inputs: { text: 'original saved input' } },
      '2': { class_type: 'Writer', inputs: { prompt: ['1', 0], first: ['4', 0], second: ['3', 0] } },
      '3': { class_type: 'LoadImage', inputs: { image: '' } },
      '4': { class_type: 'LoadImage', inputs: { image: '' } },
      '7': { class_type: 'SaveText', inputs: { text: ['2', 0] } },
    });
    const scene = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
    const actor = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    useAppStore.setState((state) => ({
      nodes: [...state.nodes,
        { id: 'scene', type: 'ai-image', position: { x: 0, y: 0 }, data: { type: 'ai-image', label: '城门',
          output: 'https://expired.example/scene.png', imageUrl: `data:image/png;base64,${scene}` } },
        { id: 'actor', type: 'source-image', position: { x: 0, y: 0 }, data: { type: 'source-image', label: '郎中',
          imageUrl: `data:image/png;base64,${actor}` } },
      ],
      edges: [{ id: 'scene-edge', source: 'scene', target: 'text-node' }],
    }));
    const handleRequest = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => {
      if (!url.endsWith('/upload/image')) return handleRequest(url, init);
      const image = (init?.body as FormData).get('image') as File;
      const bytes = Buffer.from(await image.arrayBuffer()).toString('base64');
      const name = new Map([[scene, 'scene.png'], [actor, 'actor.png']]).get(bytes);
      if (!name) throw new Error('Unexpected reference image');
      return jsonResponse({ name, subfolder: 'refs', type: 'input' });
    });
    const prompt = '@wf{4|LoadImage|image}(@{scene:素材1)城门})是城门，@{actor:郎中}是郎中，回到@{scene:城门}。';
    const result = await generateTextResult({ provider: 'comfyui', model: 'comfyui/workflow', nodeId: 'text-node',
      workflowId: workflow.id, workflowInputs: { '4': '@{scene:素材1' }, prompt });

    const submission = fetchMock.mock.calls.find(([url]) => url.endsWith('/prompt'));
    const sent = JSON.parse(String(submission?.[1]?.body)).prompt;
    expect(sent['1'].inputs.text).toBe('图片1是城门，图片2是郎中，回到图片1。');
    expect(sent['4'].inputs.image).toBe('refs/scene.png');
    expect(sent['3'].inputs.image).toBe('refs/actor.png');
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/upload/image'))).toHaveLength(2);
    expect(result.text).toBe('完整增强后的文本\n第二行');
  });

  it.each([false, true])('rejects an absent or ambiguous SaveText before submitting (multiple=%s)', async (multiple) => {
    const { workflow, fetchMock } = installTextWorkflow({
      '1': { class_type: 'TE_text_display', inputs: { text: 'input' } },
      ...(multiple ? { '7': { class_type: 'SaveText', inputs: { text: ['1', 0] } },
        '8': { class_type: 'SaveText', inputs: { text: ['1', 0] } } } : {}),
    });
    await expect(generateTextResult({ provider: 'comfyui', model: 'comfyui/workflow', nodeId: 'text-node',
      workflowId: workflow.id, prompt: 'prompt' })).rejects.toThrow(multiple ? '多个 SaveText' : '缺少官方 SaveText');
    expect(fetchMock.mock.calls.some(([url]) => url.endsWith('/prompt'))).toBe(false);
    expect(getPendingTasksForProject('text-project')).toEqual([]);
  });

  it('does not submit a workflow after the project changes while its reference image upload is pending', async () => {
    const { workflow, fetchMock } = installTextWorkflow({
      '1': { class_type: 'TE_text_display', inputs: { text: 'original saved input' } },
      '2': { class_type: 'TE_Qwen_Image_2_1_Prompt_Enhancer', inputs: { 输入提示词: ['1', 0], 图片: ['3', 0] } },
      '3': { class_type: 'LoadImage', inputs: { image: 'existing.png' } },
      '7': { class_type: 'SaveText', inputs: { text: ['2', 0] } },
    });
    let finishUpload!: (response: Response) => void;
    const upload = new Promise<Response>((resolve) => { finishUpload = resolve; });
    const normalRequest = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => url.endsWith('/upload/image') ? upload : normalRequest(url, init));
    const pending = generateTextResult({ provider: 'comfyui', model: 'comfyui/workflow', nodeId: 'text-node', workflowId: workflow.id,
      prompt: 'new prompt', imageUrls: ['data:image/png;base64,AQIDBA=='] });
    await vi.waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.endsWith('/upload/image'))).toBe(true));
    useAppStore.setState({ currentProjectId: 'another-project' });
    finishUpload(jsonResponse({ name: 'late-reference.png', subfolder: '', type: 'input' }));
    await expect(pending).rejects.toThrow('未提交 ComfyUI 任务');
    expect(fetchMock.mock.calls.some(([url]) => url.endsWith('/prompt'))).toBe(false);
  });

  it('stops before workflow preparation when the original project changes during prompt reference resolution', async () => {
    const { workflow, fetchMock } = installTextWorkflow();
    const resolver = await import('../../src/services/ai/promptResolver');
    const resolved = await resolver.resolvePromptWithMediaRefs('new prompt');
    let finishResolution!: (value: typeof resolved) => void;
    const resolution = new Promise<typeof resolved>((resolve) => { finishResolution = resolve; });
    const resolveReferences = vi.spyOn(resolver, 'resolvePromptWithMediaRefs').mockReturnValueOnce(resolution);
    try {
      const pending = generateTextResult({ provider: 'comfyui', model: 'comfyui/workflow', nodeId: 'text-node',
        workflowId: workflow.id, prompt: 'new prompt' });
      useAppStore.setState({ currentProjectId: 'another-project' });
      finishResolution(resolved);
      await expect(pending).rejects.toThrow('未提交 ComfyUI 任务');
      expect(fetchMock).not.toHaveBeenCalled();
    } finally { resolveReferences.mockRestore(); }
  });
});

describe('custom text model protocol', () => {
  it('合并系统提示词只影响启用的连接，包括自定义模板里的消息', async () => {
    const makeModel = (id: string) => ({
      id, name: id, category: 'text' as const, providerConfigId: id, modelId: 'same-model',
      executionProfile: { preset: 'custom', protocol: {
        version: 1, mode: 'sync', resultTextPath: 'answer',
        submit: { method: 'POST', path: '/chat', body: { messages: [
          { role: 'system', content: '规则' }, { role: 'user', content: '{{prompt}}' },
          { role: 'system', content: '备注' },
        ] } },
      } } as ModelExecutionProfile,
    });
    const connection = { name: 'local', apiKey: 'fixture', catalogId: 'custom-openai', baseUrl: 'https://gateway.example' };
    useAppStore.setState((state) => ({ config: {
      ...state.config, providers: { first: { ...connection, mergeSystemMessages: true }, second: connection },
      generalModels: [makeModel('first'), makeModel('second')],
    } }));
    const fetch = vi.fn().mockImplementation(async () => jsonResponse({ answer: 'ok' }));
    vi.stubGlobal('fetch', fetch);
    for (const id of ['first', 'second']) {
      await expect(generateText({ provider: 'general', model: 'general/' + id, prompt: '正文' })).resolves.toBe('ok');
    }
    const user = { role: 'user', content: '正文' };
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetch.mock.calls[0][1].body).messages).toEqual([{ role: 'system', content: '规则\n\n备注' }, user]);
    expect(JSON.parse(fetch.mock.calls[1][1].body).messages).toEqual([
      { role: 'system', content: '规则' }, user, { role: 'system', content: '备注' },
    ]);
  });

  it('keeps an explicit custom connection named comfyui on its HTTP text protocol when no workflow is selected', async () => {
    useAppStore.setState((state) => ({ config: { ...state.config, providers: { comfyui: {
      name: '同名自定义连接', catalogId: 'custom-openai', apiKey: 'custom-fixture-key', baseUrl: 'https://custom-text.test/v1',
    } } } }));
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ choices: [{ message: { content: '普通接口结果' } }] }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(generateTextResult({ provider: 'comfyui', model: 'comfyui/vendor-chat', prompt: '普通请求' }))
      .resolves.toEqual({ text: '普通接口结果' });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toBe('https://custom-text.test/v1/chat/completions');
    expect(fetchMock.mock.calls[0][1].headers).toMatchObject({ Authorization: 'Bearer custom-fixture-key' });
  });

  it('does not start a request when its signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(generateText({ provider: 'general', model: 'general/text', prompt: '预演', signal: controller.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('uses the configured endpoint, request body and text result path', async () => {
    const executionProfile = {
      preset: 'custom',
      protocol: {
        version: 1,
        mode: 'sync',
        auth: { type: 'header', name: 'X-API-Key' },
        submit: {
          method: 'POST',
          path: '/v1/chat/',
          body: {
            model_name: '{{model}}',
            input: '{{prompt}}',
            messages: '{{messages}}',
          },
        },
        resultTextPath: 'result.answer',
      },
    } as unknown as ModelExecutionProfile;
    useAppStore.setState((state) => ({
      config: {
        ...state.config,
        providers: {
          ...state.config.providers,
          'custom-text-provider': {
            name: '自定义文本连接',
            apiKey: 'secret',
            baseUrl: 'https://gateway.example',
            catalogId: 'custom-openai',
          },
        },
        generalModels: [{
          id: 'custom-text',
          name: '自定义文本',
          modelId: 'vendor-chat',
          category: 'text',
          providerConfigId: 'custom-text-provider',
          executionProfile,
        }],
      },
    }));
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse({ result: { answer: '自定义结果' } }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await generateText({
      provider: 'general',
      model: 'general/custom-text',
      prompt: '你好',
    });

    expect(result).toBe('自定义结果');
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://gateway.example/v1/chat/');
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({ 'X-API-Key': 'secret' });
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({
      model_name: 'vendor-chat',
      input: '你好',
    });
  });

  it.each([
    {
      protocol: 'anthropic-compatible' as const,
      expectedUrl: 'https://gateway.example/v1/messages',
      response: { content: [{ type: 'text', text: 'Anthropic 结果' }] },
      expectedText: 'Anthropic 结果',
      expectedHeader: ['x-api-key', 'secret'],
      expectedBody: { model: 'vendor-chat', max_tokens: 4096, messages: [{ role: 'user' }] },
    },
    {
      protocol: 'gemini-native' as const,
      expectedUrl: 'https://gateway.example/v1/models/vendor-chat:generateContent',
      response: { candidates: [{ content: { parts: [{ text: 'Gemini 结果' }] } }] },
      expectedText: 'Gemini 结果',
      expectedHeader: ['x-goog-api-key', 'secret'],
      expectedBody: { contents: [{ role: 'user', parts: [{ text: '你好' }] }] },
    },
  ])('uses $protocol for non-stream text generation', async ({
    protocol,
    expectedUrl,
    response,
    expectedText,
    expectedHeader,
    expectedBody,
  }) => {
    useAppStore.setState((state) => ({
      config: {
        ...state.config,
        providers: {
          ...state.config.providers,
          'native-text-provider': {
            name: '原生文本连接',
            apiKey: 'secret',
            baseUrl: 'https://gateway.example/v1',
            catalogId: 'custom-openai',
            chatApiProtocol: protocol,
          },
        },
        generalModels: [{
          id: 'native-text',
          name: '原生文本',
          modelId: 'vendor-chat',
          category: 'text',
          providerConfigId: 'native-text-provider',
        }],
      },
    }));
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse(response));
    vi.stubGlobal('fetch', fetchMock);

    await expect(generateText({
      provider: 'general',
      model: 'general/native-text',
      prompt: '你好',
    })).resolves.toBe(expectedText);

    expect(fetchMock.mock.calls[0]?.[0]).toBe(expectedUrl);
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({ [expectedHeader[0]]: expectedHeader[1] });
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject(expectedBody);
  });

  it.each([
    {
      preset: 'anthropic-chat' as const,
      expectedUrl: 'https://gateway.example/v1/messages',
      response: { content: [{ type: 'text', text: 'Claude 回复' }] },
      expectedHeader: 'x-api-key',
    },
    {
      preset: 'gemini-chat' as const,
      expectedUrl: 'https://gateway.example/v1/models/vendor-chat:generateContent',
      response: { candidates: [{ content: { parts: [{ text: 'Gemini 回复' }] } }] },
      expectedHeader: 'x-goog-api-key',
    },
    {
      preset: 'openai-responses' as const,
      expectedUrl: 'https://gateway.example/v1/responses',
      response: { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Responses 回复' }] }] },
      expectedHeader: 'Authorization',
    },
  ])('lets a $preset model override the connection chat protocol', async ({
    preset, expectedUrl, response, expectedHeader,
  }) => {
    useAppStore.setState((state) => ({
      config: {
        ...state.config,
        providers: {
          ...state.config.providers,
          'mixed-text-provider': {
            name: '混合文本连接', apiKey: 'secret', baseUrl: 'https://gateway.example/v1',
            catalogId: 'custom-openai', chatApiProtocol: 'openai-compatible',
          },
        },
        generalModels: [{
          id: 'mixed-text', name: '混合文本', modelId: 'vendor-chat',
          category: 'text', providerConfigId: 'mixed-text-provider',
          executionProfile: { preset },
        }],
      },
    }));
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse(response));
    vi.stubGlobal('fetch', fetchMock);

    await expect(generateText({ provider: 'general', model: 'general/mixed-text', prompt: '你好' }))
      .resolves.toBe(preset === 'anthropic-chat' ? 'Claude 回复' : preset === 'openai-responses' ? 'Responses 回复' : 'Gemini 回复');
    expect(fetchMock.mock.calls[0]?.[0]).toBe(expectedUrl);
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({ [expectedHeader]: expectedHeader === 'Authorization' ? 'Bearer secret' : 'secret' });
  });
});

describe('shared protocol asset references', () => {
  it('extracts local video and audio assets once and keeps their prompt reference indices', async () => {
    const result = await resolvePromptWithMediaRefs(
      '参考 @asset{references%2Fclip.mp4} 和 @asset{references%2Fvoice.mp3}，再次参考 @asset{references%2Fclip.mp4}',
    );
    expect(result.prompt).toBe('参考 视频1 和 音频1，再次参考 视频1');
    expect(result.videoUrls).toHaveLength(1);
    expect(result.audioUrls).toHaveLength(1);
    expect(result.references).toEqual([
      expect.objectContaining({ kind: 'video', origin: 'prompt', role: 'reference', filePath: 'references/clip.mp4' }),
      expect.objectContaining({ kind: 'audio', origin: 'prompt', role: 'reference_audio', filePath: 'references/voice.mp3' }),
    ]);
  });
});
