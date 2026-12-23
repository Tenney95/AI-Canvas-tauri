import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import ProviderModelSection from '../../src/components/settings/providerConnection/ProviderModelSection';
import { assertProviderModelsVideoCapabilities } from '../../src/components/settings/providerConnection/providerConnectionModels';
import { generateText } from '../../src/services/ai/generateText';
import { getGeneralModelGroups } from '../../src/services/ai/modelCatalog';
import {
  fetchProviderModelCatalog,
  getProviderDefinition,
  getProviderDefinitions,
  isProviderModelVisible,
  resolveProviderImageModelForValidation,
  type ProviderDefinition,
} from '../../src/services/ai/providerCatalogService';
import { buildChatModelCatalog } from '../../src/services/chat/detachedChatSyncController';
import { testProviderConnection } from '../../src/services/testConnection';
import { useAppStore } from '../../src/store/useAppStore';
import type { ProviderModelSelection } from '../../src/types';
import { jsonResponse } from './providerCatalogService/catalogResponse';

const catalogId = 'next-router';
const textIds = [
  'claude-fable-5-1', 'claude-opus-5-5', 'gpt-6.3-astra', 'gpt-6.2-sol',
  'gemini-4-argon', 'gemini-4-carbon', 'gemini-4-helium', 'gemini-4-hydrogen', 'gemini-4-neon',
  'grok-4.6', 'deepseek-v4.1-flash',
];

function nextRouter() {
  const definition = getProviderDefinition(catalogId);
  expect(definition, 'Next Router 必须列在内置 API Key 连接中').toBeDefined();
  return definition!;
}

afterEach(() => {
  vi.unstubAllGlobals();
  useAppStore.setState(useAppStore.getInitialState(), true);
});

it('在设置中使用固定地址和独立密钥，目录刷新不请求网络或混入旧缓存', async () => {
  const definition = nextRouter();
  expect(getProviderDefinitions()).toContain(definition);
  expect(definition).toMatchObject({
    name: 'Next Router', authType: 'api-key', catalogAdapter: 'local-manifest',
    defaultBaseUrl: 'https://api.openai-next.com/v1', allowCustomBaseUrl: false,
    credentials: [{ key: 'apiKey', secret: true }],
    policy: { publicUploadFallback: 'deny', catalog: { refresh: 'replace', connectionTest: 'default' } },
  });
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const catalog = await fetchProviderModelCatalog({
    providerId: 'nr-saved', config: { name: '测试连接', catalogId, apiKey: '' },
    fallbackModels: [{ id: 'gpt-6.2-astra', category: 'text', name: '旧缓存', provider: 'nr-saved' }],
  });
  expect(fetch).not.toHaveBeenCalled();
  expect(catalog.source).toBe('local-manifest');
  expect(catalog.warning).toContain('未验证');
  expect(catalog.models.every((model) => model.provider === 'nr-saved')).toBe(true);
  expect(catalog.models.filter((m) => m.category === 'text').map((m) => m.id).sort()).toEqual([...textIds].sort());
  expect(catalog.models.map((m) => m.id).sort()).toEqual(definition.models!.map((m) => m.id).sort());
  expect(catalog.models.find((m) => m.id === textIds[0])?.executionProfile)
    .not.toBe(definition.models!.find((m) => m.id === textIds[0])?.executionProfile);
  fetch.mockResolvedValueOnce(new Response('{}', { status: 401 }));
  await expect(testProviderConnection(catalogId, 'rejected-fixture')).resolves.toMatchObject({ success: false });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0][0]).toBe('https://api.openai-next.com/v1/models');
  expect(fetch.mock.calls[0][1].method).toBe('GET');
  expect(new Headers(fetch.mock.calls[0][1].headers).get('authorization')).toBe('Bearer rejected-fixture');
  fetch.mockResolvedValueOnce(jsonResponse({ data: [{ id: 'outside-catalog' }] }));
  await expect(testProviderConnection(catalogId, 'valid-fixture')).resolves.toMatchObject({ success: true });
  expect(isProviderModelVisible(catalogId, 'outside-catalog')).toBe(false);
});

it('内置媒体清单可通过设置保存校验，画布各分类只显示对应型号', () => {
  const definition = nextRouter();
  const models = definition.models!;
  assertProviderModelsVideoCapabilities(models.map((model) => resolveProviderImageModelForValidation(definition, model)));
  useAppStore.getState().saveProviderConfig(catalogId, {
    catalogId, name: definition.name, apiKey: 'fixture', selectedModels: [...models],
  });
  const { config } = useAppStore.getState();
  for (const [category, count] of [['image', 5], ['video', 9], ['audio', 5]] as const) {
    const options = getGeneralModelGroups(config.generalModels!, config, `ai-${category}`)
      .find((group) => group.id === 'general-provider-next-router')?.models;
    expect(options, category).toHaveLength(count);
    expect(options!.map((option) => option.label).sort()).toEqual(models.filter((m) => m.category === category).map((m) => m.name).sort());
  }
  expect(new Set(models.map((m) => m.id)).size).toBe(30);
});

function renderSelection(definition: ProviderDefinition, models: ProviderModelSelection[]) {
  const noop = vi.fn();
  return renderToStaticMarkup(createElement(ProviderModelSection, {
    definition, models, filteredModels: models, selectedModels: [], selectedIds: new Set<string>(),
    query: '', setQuery: noop, category: 'all', setCategory: noop, visibleModelCategories: new Set<'text'>(['text']),
    catalogStatus: 'ready', catalogMessage: '', missingCredentials: true, apiKey: '', baseUrl: '',
    setProtocolValid: noop, onProtocolDraftInvalidChange: noop, testSessionScope: '', onOpenModelSettings: noop,
    protocolModel: undefined, imageCapabilityModel: undefined, setImageCapabilityModelId: noop,
    onUpdateImageCapability: noop, onApplyImageTemplate: noop, videoCapabilityModel: undefined,
    setVideoCapabilityModelId: noop, categoryEditModelId: null, setCategoryEditModelId: noop,
    manualModelId: '', setManualModelId: noop, manualModelName: '', setManualModelName: noop,
    manualCategory: 'text', setManualCategory: noop, onToggleModel: noop, onToggleVisibleModels: noop,
    onToggleVisibleCategory: noop, onToggleAllVisibleCategories: noop, onAddManualModel: noop,
    onUpdateModelCategory: noop, onUpdateModelContextWindow: noop, onUpdateModelDescription: noop,
    onUpdateModelVisionCapability: noop, onUpdateModelProtocol: noop, onUpdateVideoCapability: noop,
    onUpdateImageReferenceRequestMode: noop, onCloseProtocolEditor: noop, onFetchModels: noop,
  }));
}

it('设置页只允许勾选固定分类，拒绝错类和未列出的型号，同名自定义连接不受影响', () => {
  const definition = nextRouter();
  const models = definition.models!.filter((model) => model.category === 'text');
  const html = renderSelection(definition, models);
  expect(html.match(/class="provider-model-select"><input type="checkbox"/g)).toHaveLength(11);
  expect(html).not.toMatch(/<button[^>]*class="provider-model-kind/);
  for (const id of textIds) expect(html).toContain(id);
  expect(isProviderModelVisible(catalogId, 'gpt-6.2-astra')).toBe(false);
  expect(() => resolveProviderImageModelForValidation(definition, { ...models[0], category: 'audio' })).toThrow();
  expect(() => resolveProviderImageModelForValidation(definition, { ...models[0], id: 'gpt-6.2-astra' })).toThrow();
  const custom = getProviderDefinition(catalogId, { catalogId: 'custom-openai' })!;
  expect(custom.id).toBe('custom-openai');
  expect(custom.policy.publicUploadFallback).toBeUndefined();
  expect(renderSelection(custom, models)).toMatch(/<button[^>]*class="provider-model-kind/);
});

it('只同步选中模型到画布和助手，11 个文本型号通过当前连接分别发送原始模型 ID', async () => {
  const definition = nextRouter();
  const selectedModels = definition.models!.filter((model) => model.category === 'text');
  const connection = { name: 'Next Router', catalogId, apiKey: 'fixture-nr', selectedModels };
  const { saveProviderConfig } = useAppStore.getState();
  saveProviderConfig('another', { ...connection, catalogId: 'custom-openai', apiKey: 'fixture-other' });
  saveProviderConfig(catalogId, connection);
  const groupId = 'general-provider-next-router';
  const group = () => {
    const { config } = useAppStore.getState();
    return getGeneralModelGroups(config.generalModels!, config, 'ai-text').find((item) => item.id === groupId)!;
  };
  const options = group().models;
  expect(options.map((model) => model.label).sort()).toEqual([...textIds].sort());
  expect(buildChatModelCatalog(useAppStore.getState()).assistantModelGroups.find((g) => g.id === groupId)?.models).toEqual(options);
  const nonce = process.env.NEXT_ROUTER_TEST_NONCE || crypto.randomUUID();
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    const { messages } = JSON.parse(String(init.body));
    return jsonResponse({ choices: [{ message: { content: messages[0].content } }] });
  });
  vi.stubGlobal('fetch', fetch);
  for (const { value, label } of options) {
    const result = await generateText({ provider: 'general', model: value, prompt: nonce });
    expect(result).toBe(nonce);
    const [url, init] = fetch.mock.calls.at(-1)!;
    expect(url).toBe('https://api.openai-next.com/v1/chat/completions');
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer fixture-nr');
    expect(JSON.parse(String(init.body))).toMatchObject({ model: label, messages: [{ role: 'user', content: nonce }] });
    if (label === 'gpt-6.3-astra' && process.env.NEXT_ROUTER_TEST_NONCE) console.info('Next Router 文本回显', result);
  }
  expect(fetch).toHaveBeenCalledTimes(11);
  saveProviderConfig(catalogId, { ...connection, selectedModels: selectedModels.slice(0, 1) });
  expect(group().models.map((option) => option.label)).toEqual([selectedModels[0].id]);
  expect(useAppStore.getState().config.generalModels?.filter((m) => m.providerConfigId === 'another')).toHaveLength(11);
});

it('11 个文本模型均声明图片输入，DeepSeek 的参考图作为 image_url 随消息内联提交', async () => {
  const definition = nextRouter();
  const selectedModels = definition.models!.filter((model) => model.category === 'text');
  useAppStore.getState().saveProviderConfig(catalogId, {
    catalogId, name: definition.name, apiKey: 'fixture', selectedModels,
  });
  const { config } = useAppStore.getState();
  const group = getGeneralModelGroups(config.generalModels!, config, 'ai-text')
    .find((item) => item.id === 'general-provider-next-router')!;
  expect(group.models.filter((m) => m.inputModalities?.includes('image'))).toHaveLength(11);
  const model = group.models.find((m) => m.label === 'deepseek-v4.1-flash')!;
  const url = 'data:image/png;base64,AQID';
  const fetch = vi.fn().mockResolvedValue(jsonResponse({ choices: [{ message: { content: '蓝色' } }] }));
  vi.stubGlobal('fetch', fetch);
  await expect(generateText({ provider: 'general', model: model.value, prompt: '主色', imageUrls: [url] })).resolves.toBe('蓝色');
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0][0]).toBe('https://api.openai-next.com/v1/chat/completions');
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({
    model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: [
      { type: 'text', text: '主色' }, { type: 'image_url', image_url: { url } },
    ] }],
  });
});
