/**
 * providerConnectionDraftGuard — 回归测试：自定义连接未完成草稿保护。
 */
import type { ComponentProps, ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiProviderConfig } from '../../src/types';

interface HookScope { values: unknown[]; index: number }
const driver = vi.hoisted(() => ({ scope: null as HookScope | null, confirm: vi.fn(), persistTos: vi.fn(), removeTos: vi.fn(),
  providers: {} as Record<string, ApiProviderConfig>, toast: vi.fn() }));
vi.mock('react', async () => ({
  ...await vi.importActual<typeof import('react')>('react'),
  useState: <T,>(initial: T | (() => T)) => {
    const scope = driver.scope!;
    const index = scope.index++;
    if (!(index in scope.values)) scope.values[index] = typeof initial === 'function' ? (initial as () => T)() : initial;
    return [scope.values[index] as T, (next: T | ((current: T) => T)) => {
      scope.values[index] = typeof next === 'function' ? (next as (current: T) => T)(scope.values[index] as T) : next;
    }];
  },
  useRef: <T,>(value: T) => { const scope = driver.scope!; return scope.values[scope.index++] ??= { current: value }; },
  useMemo: <T,>(factory: () => T) => factory(),
  useCallback: <T,>(callback: T) => callback,
  useId: () => 'tos-field',
  useEffect: () => {},
}));
vi.mock('react-dom', () => ({ createPortal: (children: unknown) => children }));
vi.mock('../../src/i18n', () => ({ useT: () => (text: string) => text }));
vi.mock('../../src/store/useAppStore', () => ({ useAppStore: { getState: () => ({ workflows: [], config: { providers: driver.providers }, showToast: driver.toast }) } }));
vi.mock('../../src/services/confirmDialog', () => ({ confirmAction: (...args: unknown[]) => driver.confirm(...args) }));
vi.mock('../../src/services/volcengineTosConfigService', async () => ({
  ...await vi.importActual<typeof import('../../src/services/volcengineTosConfigService')>('../../src/services/volcengineTosConfigService'),
  persistVolcengineTosConfig: driver.persistTos, deleteVolcengineTosCredential: driver.removeTos,
}));

import ProviderConnectionDialog from '../../src/components/settings/ProviderConnectionDialog';
import ProviderConnectionForm from '../../src/components/settings/providerConnection/ProviderConnectionForm';
import ProviderModelSection from '../../src/components/settings/providerConnection/ProviderModelSection';
import { MetasoMark } from '../../src/components/shared/MetasoMark';
import ProviderImageHostingSettings from '../../src/components/settings/providerConnection/ProviderImageHostingSettings';
import Select from '../../src/components/shared/Select';
import VolcengineTosSettings from '../../src/components/settings/VolcengineTosSettings';
import type { VolcengineTosConfig, VolcengineTosCredentials } from '../../src/types/volcengineTos';
import type { ImageHostingConfig } from '../../src/types/imageHosting';
import { IMAGE_HOSTING_TEMPLATES } from '../../src/services/imageHostingTemplates';
import { MUSE_MODEL_MANIFEST } from '../../src/services/ai/museModels';
import { getProviderDefinition, KLING_BASE_URL } from '../../src/services/ai/providerCatalogService';
import { defaultModelGroups, getConfiguredModelGroups, getMediaModelOptions } from '../../src/services/ai/modelCatalog';
import type { ProviderModelSelection } from '../../src/types';

type Element = ReactElement<Record<string, unknown> & { children?: unknown }>;
let props: ComponentProps<typeof ProviderConnectionDialog>;
let tree: unknown;
let tosScope: HookScope;
let tosKey: string | null | undefined;
function elements(value: unknown): Element[] {
  if (Array.isArray(value)) return value.flatMap(elements);
  if (!value || typeof value !== 'object' || !('props' in value)) return [];
  const element = value as Element;
  return [element, ...elements(element.props.children)];
}
function render() { driver.scope!.index = 0; tree = ProviderConnectionDialog(props); }
function form() {
  return elements(tree).find((element) => element.type === ProviderConnectionForm)!.props as unknown as ComponentProps<typeof ProviderConnectionForm>;
}
function section() {
  return elements(tree).find((element) => element.type === ProviderModelSection)!.props as unknown as ComponentProps<typeof ProviderModelSection>;
}
function hosting() {
  return elements(tree).find((element) => element.type === ProviderImageHostingSettings)!.props as unknown as ComponentProps<typeof ProviderImageHostingSettings>;
}
function tos() {
  return elements(tree).find((element) => element.type === VolcengineTosSettings)!.props as unknown as ComponentProps<typeof VolcengineTosSettings>;
}
function renderTos() {
  const element = elements(tree).find((item) => item.type === VolcengineTosSettings)!;
  const mounted = tosKey !== element.key;
  if (mounted) { tosScope = { values: [], index: 0 }; tosKey = element.key; }
  const parentScope = driver.scope;
  driver.scope = tosScope; tosScope.index = 0;
  const rendered = VolcengineTosSettings(tos());
  driver.scope = parentScope;
  return rendered;
}
function button(text: string) {
  return elements(tree).find((element) => element.props.children === text && typeof element.props.onClick === 'function')!;
}
function click(text: string) { (button(text).props.onClick as () => void)(); }
async function settle() { await new Promise<void>((resolve) => setImmediate(resolve)); render(); }
function invalidateProtocol() {
  section().setProtocolValid(false);
  section().onProtocolDraftInvalidChange(true);
  render();
}

beforeEach(() => {
  driver.scope = { values: [], index: 0 };
  tosScope = { values: [], index: 0 }; tosKey = undefined;
  driver.confirm.mockReset().mockResolvedValue(false);
  driver.providers = {};
  driver.persistTos.mockReset().mockImplementation(async (config: VolcengineTosConfig | undefined, keys: VolcengineTosCredentials) =>
    config?.bucket ? { ...config, credentialRef: keys.accessKeyId ? 'secret:provider/volcengine/tos/22222222-2222-2222-2222-222222222222' : config.credentialRef } : undefined);
  driver.removeTos.mockReset().mockResolvedValue(undefined);
  driver.toast.mockClear();
  vi.stubGlobal('document', { body: {} });
  const models: ProviderModelSelection[] = [
    { id: 'text-a', name: 'Text A', category: 'text', provider: 'custom-user', executionProfile: { preset: 'openai-chat' } },
    { id: 'text-b', name: 'Text B', category: 'text', provider: 'custom-user', executionProfile: { preset: 'openai-chat' } },
    { id: 'image-c', name: 'Image C', category: 'image', provider: 'custom-user' },
  ];
  const config = { name: '自定义测试', catalogId: 'custom-openai', apiKey: 'fixture-private-key',
    baseUrl: 'https://gateway.example/v1', selectedModels: models };
  props = { isOpen: true, connectionId: 'custom-user', initialConfig: config, initialModelId: 'text-a',
    providerConfigs: { 'custom-user': config }, connectedProviderIds: ['custom-openai'], fallbackModels: {},
    dreaminaLoggedIn: false, dreaminaLoading: false, onDreaminaLogin: vi.fn(),
    onClose: vi.fn(), onSave: vi.fn().mockResolvedValue(undefined), onSaveCccGroups: vi.fn(),
  };
  render();
});
afterEach(() => vi.unstubAllGlobals());

it.each([
  ['gpt-4o', undefined, true],
  ['gpt-4o', ['text'], false],
  ['unknown-alias', undefined, false],
  ['unknown-alias', ['text', 'image'], true],
] satisfies Array<[string, ProviderModelSelection['inputModalities'], boolean]>)(
  '图片输入复选框按 %s 的显式能力或旧型号推断显示', (id, inputModalities, expected) => {
    const model: ProviderModelSelection = { id, inputModalities, category: 'text', name: id, provider: 'custom-user' };
    const content = ProviderModelSection({ ...section(), models: [model], filteredModels: [model],
      selectedModels: [model], selectedIds: new Set([id]), categoryEditModelId: id, protocolModel: undefined });
    const label = elements(content).find((item) => item.props.className === 'provider-model-capability-toggle');
    const checkbox = elements(label).find((item) => item.type === 'input' && item.props.type === 'checkbox');
    expect(checkbox?.props.checked).toBe(expected);
    expect(model.inputModalities).toBe(inputModalities);
  },
);

it.each([false, true])('编辑已有连接保留已选文本模型的手动图片输入 %s 和选型说明', async (enabled) => {
  const saved: ProviderModelSelection = {
    id: 'gpt-4o', name: '对话', category: 'text', provider: 'custom-user', executionProfile: { preset: 'openai-chat' },
    inputModalities: enabled ? ['text', 'image'] : ['text'], inputModalitiesManual: true,
    description: enabled ? '按需接收图片' : '', descriptionManual: true,
  };
  const cached: ProviderModelSelection = {
    ...saved, inputModalities: enabled ? ['text'] : ['text', 'image'], description: '缓存中的说明',
  };
  const config = { ...props.initialConfig!, selectedModels: [saved], catalogModels: [cached] };
  driver.scope = { values: [], index: 0 };
  props = { ...props, initialConfig: config, initialModelId: undefined, providerConfigs: { 'custom-user': config } };
  render();
  const expected = { inputModalities: saved.inputModalities, inputModalitiesManual: true,
    description: saved.description, descriptionManual: true };
  expect(section().selectedModels[0]).toMatchObject(expected);
  click('保存更改');
  await settle();
  expect(props.onSave).toHaveBeenCalledTimes(1);
  expect(vi.mocked(props.onSave).mock.calls[0][1].selectedModels?.[0]).toMatchObject(expected);
});

it('新建连接厂商列表用秘塔标识替代 MS', () => {
  driver.scope = { values: [], index: 0 };
  props = { ...props, connectionId: undefined, initialConfig: undefined, initialModelId: undefined, connectedProviderIds: [] };
  render();
  const card = elements(tree).find((element) => element.key === 'metaso');
  expect(card).toBeDefined();
  expect(elements(card).find((element) => element.type === MetasoMark)?.props.size).toBe('large');
});

it('已有秘塔连接可手动勾选 HappyWan，保存时通过视频协议变量校验', async () => {
  const definition = getProviderDefinition('metaso')!;
  const models = structuredClone([...definition.models!]);
  const h3 = models.find((item) => item.id === 'MiniMax-H3')!;
  const saved: ApiProviderConfig = { name: '测试秘塔', catalogId: 'metaso', apiKey: 'synthetic-key',
    baseUrl: definition.defaultBaseUrl, selectedModels: [h3] };
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  driver.scope = { values: [], index: 0 };
  props = { ...props, connectionId: 'metaso-existing', initialConfig: saved, initialModelId: undefined,
    providerConfigs: { 'metaso-existing': saved }, fallbackModels: { metaso: models } };
  render();
  expect(section().filteredModels.map(({ id }) => id)).toContain('happywan');
  expect([...section().selectedIds]).toEqual(['MiniMax-H3']);
  section().onToggleModel('happywan');
  render();
  click('保存更改');
  await settle();
  expect(fetch).not.toHaveBeenCalled();
  expect(props.onSave).toHaveBeenCalledOnce();
  const [, result] = vi.mocked(props.onSave).mock.calls[0];
  expect(result.selectedModels?.map(({ id }) => id)).toEqual(['MiniMax-H3', 'happywan']);
  expect(result.selectedModels?.find(({ id }) => id === 'happywan')?.executionProfile?.protocol?.submit.body)
    .toMatchObject({ model_parameters: { generate_audio: '{{generateAudio}}' } });
});

it.each([
  ['beatapi', 'nano-banana-3-beta'],
  ['nereo', 'alibaba/happywan-1.0'],
] as const)('%s 旧连接保留 MAGI-2 并保存新增模型 %s', async (catalogId, newModel) => {
  const definition = getProviderDefinition(catalogId)!;
  const models = structuredClone([...definition.models!]);
  const magi = models.find(({ id }) => id === 'magi-2')!;
  const id = catalogId + '-existing';
  const saved: ApiProviderConfig = { name: catalogId, catalogId, apiKey: 'synthetic-key',
    baseUrl: definition.defaultBaseUrl, selectedModels: [magi] };
  vi.stubGlobal('fetch', vi.fn());
  driver.scope = { values: [], index: 0 };
  props = { ...props, connectionId: id, initialConfig: saved, initialModelId: undefined,
    providerConfigs: { [id]: saved }, fallbackModels: { [catalogId]: models } };
  render();
  expect([...section().selectedIds]).toEqual(['magi-2']);
  section().onToggleModel(newModel);
  render();
  click('保存更改');
  await settle();
  expect(fetch).not.toHaveBeenCalled();
  expect(props.onSave).toHaveBeenCalledOnce();
  const [, result] = vi.mocked(props.onSave).mock.calls[0];
  expect(result.selectedModels?.map(({ id }) => id)).toEqual(['magi-2', newModel]);
});

it('APIMart 旧连接直接合并本批候选，保存前保留原勾选且不用拉取模型', async () => {
  const existing: ProviderModelSelection = { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', category: 'text', provider: 'apimart' };
  const cacheId = process.env.APIMART_VERIFY_CACHE_ID ?? 'legacy-cached';
  const cached: ProviderModelSelection = { id: cacheId, name: 'Legacy Cached', category: 'text', provider: 'apimart' };
  const newCandidates = [
    ['gpt-6.2-sol', 'text'],
    ['gemini-4-neon', 'text'],
    ['gpt-image-2.6-ext', 'image'],
    ['gemini-nano-banana-2.1', 'image'],
    ['gemini-nano-banana-2.1-ext', 'image'],
    ['gemini-omni-1.2-flash', 'video'],
    ['gemini-omni-1.2-flash-ext', 'video'],
  ] as const;
  const saved: ApiProviderConfig = {
    name: 'APIMart', apiKey: 'fixture-apimart-key', baseUrl: 'https://api.apimart.ai/v1',
    catalogModels: [cached], selectedModels: [existing],
  };
  const models = defaultModelGroups.find((group) => group.id === 'apimart')!.models;
  const local: ProviderModelSelection[] = newCandidates.flatMap(([id, category]) => {
    const model = models.find((entry) => entry.value === 'apimart/' + id && entry.nodeTypes.includes(`ai-${category}`));
    return model ? [{ id, name: model.label, category, provider: 'apimart' }] : [];
  });
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  driver.scope = { values: [], index: 0 };
  props = { ...props, connectionId: 'apimart', initialConfig: saved, initialModelId: undefined,
    providerConfigs: { apimart: saved }, fallbackModels: { apimart: local } };
  render();

  expect(section().filteredModels.map((model) => model.id)).toEqual([
    ...newCandidates.map(([id]) => id), cached.id, existing.id,
  ]);
  expect([...section().selectedIds]).toEqual([existing.id]);
  for (const id of ['gpt-6.2-sol', 'gemini-nano-banana-2.1', 'gemini-omni-1.2-flash']) {
    section().onToggleModel(id);
    render();
  }
  click('保存更改');
  await settle();
  expect(fetch).not.toHaveBeenCalled();
  expect(props.onSave).toHaveBeenCalledOnce();
  const [, savedConnection] = vi.mocked(props.onSave).mock.calls[0];
  const retained = savedConnection.catalogModels?.find((model) => model.id === cacheId);
  expect(retained?.name).toBe(cached.name);
  if (process.env.APIMART_VERIFY_CACHE_ID) console.info('Saved APIMart catalog model:', retained?.id);
  const updatedConfig = { providers: { apimart: savedConnection } };
  const text = getConfiguredModelGroups(updatedConfig, 'ai-text').flatMap((group) => group.models.map((model) => model.value));
  expect(text).toEqual(['apimart/gpt-6.1-sol', 'apimart/gpt-6.2-sol']);
  const media = getMediaModelOptions([], updatedConfig).map((model) => model.value);
  expect(media).toEqual(['apimart/gemini-nano-banana-2.1', 'apimart/gemini-omni-1.2-flash']);
});

it('APIMart 刷新旧权限目录后仍可手动勾选内置 Nano Banana 3', async () => {
  const old: ProviderModelSelection = { id: 'gemini-3.1-flash-image-preview-official',
    name: 'Nano Banana 2 官方', category: 'image', provider: 'apimart' };
  const stale = { ...old, id: 'other-stale-unselected' };
  const ids = ['gemini-nano-banana-3', 'gemini-nano-banana-3-ext'];
  const candidates = defaultModelGroups.find(({ id }) => id === 'apimart')!.models
    .filter(({ value }) => ids.includes(value.split('/')[1]))
    .map(({ value, label }): ProviderModelSelection => ({
      id: value.split('/')[1], name: label, category: 'image', provider: 'apimart',
    }));
  const saved: ApiProviderConfig = { name: 'APIMart', apiKey: 'fixture-apimart-key',
    baseUrl: 'https://api.apimart.ai/v1', catalogModels: [stale], selectedModels: [old] };
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: [{ id: old.id }] })));
  vi.stubGlobal('fetch', fetch);
  driver.scope = { values: [], index: 0 };
  props = { ...props, connectionId: 'apimart', initialConfig: saved, initialModelId: undefined,
    providerConfigs: { apimart: saved }, fallbackModels: { apimart: candidates } };
  render();
  await section().onFetchModels();
  render();
  expect(fetch).toHaveBeenCalledOnce();
  expect(section().filteredModels.filter(({ id }) => ids.includes(id)).map(({ name }) => name))
    .toEqual(['Nano Banana 3', 'Nano Banana 3 Ext']);
  expect(section().filteredModels.map(({ id }) => id)).toContain(stale.id);
  expect(form().catalogMessage).toContain('尚未验证当前 Key 的权限');
  expect([...section().selectedIds]).toEqual([old.id]);
  section().onToggleModel(ids[0]);
  render();
  click('保存更改');
  await settle();
  expect(props.onSave).toHaveBeenCalledOnce();
  expect(new Set(vi.mocked(props.onSave).mock.calls[0][1].selectedModels?.map(({ id }) => id))).toEqual(new Set([old.id, ids[0]]));
});

describe('已隐藏厂商的新建与已有连接边界', () => {
  const hiddenIds = ['sand-ai', 'sand-ai-v2', 'sand-ai-cn', 'sand-ai-cn-v2', 'higgsfield', 'beatapi', 'nereo'] as const;

  it('新建连接列表只隐藏指定厂商，仍显示其他连接类型', () => {
    props = { ...props, connectionId: undefined, initialConfig: undefined, initialModelId: undefined, connectedProviderIds: [] };
    driver.scope = { values: [], index: 0 };
    render();
    const cardIds = elements(tree).filter((element) => element.props.className === 'provider-picker-item').map(({ key }) => key);
    for (const id of [...hiddenIds, 'sand-ai-group']) expect(cardIds).not.toContain(id);
    expect(cardIds).toEqual(expect.arrayContaining(['metaso', 'apimart', 'custom-openai']));
  });

  it.each(hiddenIds)('已保存的 %s 连接仍打开原厂商的编辑表单', (catalogId) => {
    const definition = getProviderDefinition(catalogId)!;
    const saved: ApiProviderConfig = { name: definition.name, catalogId, apiKey: 'fixture-existing-key',
      baseUrl: definition.defaultBaseUrl, selectedModels: definition.models?.slice(0, 1) };
    const id = 'fixture-existing-connection';
    props = { ...props, connectionId: id, initialConfig: saved, initialModelId: undefined, providerConfigs: { [id]: saved } };
    driver.scope = { values: [], index: 0 };
    render();
    expect(form()).toMatchObject({ editing: true, definition: { id: catalogId }, apiKey: saved.apiKey, baseUrl: saved.baseUrl });
    expect(section().selectedIds).toEqual(new Set(saved.selectedModels?.map((model) => model.id)));
  });
});

it('restores saved Kling limits over the catalog and keeps them when refreshing the local manifest', async () => {
  const models = [...getProviderDefinition('kling')!.models!];
  const image = models.find((model) => model.id === 'kling-image-4.0')!;
  const video = models.find((model) => model.id === 'kling-video-4.0-flash-first-frame')!;
  const connectionId = 'kling-user';
  const saved: ApiProviderConfig = {
    name: 'Kling', catalogId: 'kling', apiKey: 'fixture-key', baseUrl: KLING_BASE_URL, catalogModels: models,
    selectedModels: [
      { ...image, provider: connectionId, imageCapability: { ...image.imageCapability, promptMaxCharacters: 1000, promptMaxNonAsciiCharacters: 500 } },
      { ...video, provider: connectionId, videoCapability: { ...video.videoCapability, maxDuration: 12, durations: video.videoCapability?.durations?.filter((seconds) => seconds <= 12) } },
    ],
  };
  driver.scope = { values: [], index: 0 };
  props = { ...props, connectionId, initialConfig: saved, initialModelId: undefined,
    providerConfigs: { [connectionId]: saved }, fallbackModels: { kling: models } };
  render();
  const assertSavedLimits = () => {
    expect(section().selectedModels.find((model) => model.id === image.id)?.imageCapability).toMatchObject({
      promptMaxCharacters: 1000, promptMaxNonAsciiCharacters: 500,
    });
    expect(section().selectedModels.find((model) => model.id === video.id)?.videoCapability?.maxDuration).toBe(12);
  };
  assertSavedLimits();
  await section().onFetchModels();
  render();
  assertSavedLimits();
});

function prepareVolcengine(config?: VolcengineTosConfig) {
  driver.scope = { values: [], index: 0 };
  const initial: ApiProviderConfig = { name: '火山方舟', catalogId: 'volcengine', apiKey: 'fixture-ark-api-key',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', tosUpload: config,
    selectedModels: [{ id: 'fixture-text-model', name: 'Fixture Text', category: 'text', provider: 'volcengine' }] };
  driver.providers = { volcengine: initial };
  props = { ...props, connectionId: 'volcengine', initialConfig: initial, initialModelId: undefined,
    providerConfigs: driver.providers, connectedProviderIds: ['volcengine'],
    onSave: vi.fn().mockImplementation(async (id: string, saved: ApiProviderConfig) => { driver.providers[id] = saved; }) };
  render();
}

describe('火山 TOS 配置草稿', () => {
  const existing: VolcengineTosConfig = { bucket: 'reference-bucket', region: 'cn-beijing',
    credentialRef: 'secret:provider/volcengine/tos/11111111-1111-1111-1111-111111111111' };
  const keys: VolcengineTosCredentials = { accessKeyId: 'draft-tos-access-key', secretAccessKey: 'draft-tos-secret-key' };

  it('TOS 字段使用密码输入，区域固定北京，清除只更新本地草稿', () => {
    prepareVolcengine(existing);
    const rendered = renderTos();
    const inputs = elements(rendered).filter((element) => element.type === 'input');
    expect(inputs.filter((element) => element.props.type === 'password')).toHaveLength(2);
    expect(inputs.some((element) => element.props.readOnly === true && element.props.value === '北京（cn-beijing）')).toBe(true);
    const clear = elements(rendered).find((element) => element.props.children === '清除 TOS 配置')!;
    (clear.props.onClick as () => void)(); render();
    expect(tos().config).toBeUndefined();
    expect(driver.persistTos).not.toHaveBeenCalled();
    expect(driver.removeTos).not.toHaveBeenCalled();
  });

  it('掩码聚焦和失焦不标记草稿，未编辑保存沿用旧引用且不把占位写入配置', async () => {
    prepareVolcengine(existing);
    let rendered = renderTos();
    let input = elements(rendered).find((item) => item.props.id === 'tos-field-accessKeyId')!;
    expect(input.props).toMatchObject({ type: 'password', value: '••••••••••••••••' });
    (input.props.onFocus as () => void)(); rendered = renderTos();
    input = elements(rendered).find((item) => item.props.id === 'tos-field-accessKeyId')!;
    expect(input.props.value).toBe('');
    (input.props.onBlur as () => void)(); rendered = renderTos();
    expect(elements(rendered).find((item) => item.props.id === 'tos-field-accessKeyId')?.props.value).toBe('••••••••••••••••');
    expect(tos().credentials).toEqual({ accessKeyId: '', secretAccessKey: '' });
    click('保存更改'); await settle();
    expect(driver.persistTos).toHaveBeenLastCalledWith(existing, { accessKeyId: '', secretAccessKey: '' });
    const saved = vi.mocked(props.onSave).mock.calls[0][1];
    expect(saved.tosUpload?.credentialRef).toBe(existing.credentialRef);
    expect(JSON.stringify(saved)).not.toContain('••••');
    click('取消'); await settle();
    expect(driver.confirm).not.toHaveBeenCalled();
    expect(props.onClose).toHaveBeenCalledOnce();
  });

  it('清除 TOS 后子表单重新挂载，掩码和密钥草稿不残留', () => {
    prepareVolcengine(existing);
    const rendered = renderTos();
    const input = elements(rendered).find((item) => item.props.id === 'tos-field-accessKeyId')!;
    (input.props.onFocus as () => void)();
    (input.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: 'replacement-ak' } }); render();
    const clear = elements(renderTos()).find((item) => item.props.children === '清除 TOS 配置')!;
    (clear.props.onClick as () => void)(); render();
    const cleared = elements(renderTos()).filter((item) => item.props.id === 'tos-field-accessKeyId' || item.props.id === 'tos-field-secretAccessKey');
    expect(cleared).toHaveLength(2);
    for (const input of cleared) expect(input.props).toMatchObject({ type: 'password', value: '' });
    expect(driver.persistTos).not.toHaveBeenCalled();
  });

  it('取消含 TOS 凭据的草稿会确认，确认文案不含 AK/SK，取消不保存凭据', async () => {
    prepareVolcengine();
    tos().onChange({ bucket: 'reference-bucket', region: 'cn-beijing', credentialRef: '' }); render();
    tos().onCredentialsChange(keys); render();
    click('取消'); await settle();
    expect(driver.confirm).toHaveBeenCalledOnce();
    expect(props.onClose).not.toHaveBeenCalled();
    expect(driver.persistTos).not.toHaveBeenCalled();
    expect(JSON.stringify(driver.confirm.mock.calls)).not.toContain(keys.accessKeyId);
    expect(JSON.stringify(driver.confirm.mock.calls)).not.toContain(keys.secretAccessKey);
    driver.confirm.mockResolvedValueOnce(true);
    click('取消'); await settle();
    expect(props.onClose).toHaveBeenCalledOnce();
    expect(driver.persistTos).not.toHaveBeenCalled();
  });

  it('未配置 TOS 仍可保存连接；填写一项密钥则阻止保存', async () => {
    prepareVolcengine();
    click('保存更改'); await settle();
    expect(props.onSave).toHaveBeenCalledOnce();
    expect(vi.mocked(props.onSave).mock.calls[0][1].tosUpload).toBeUndefined();
    vi.mocked(props.onSave).mockClear(); driver.persistTos.mockClear();
    tos().onChange({ bucket: 'reference-bucket', region: 'cn-beijing', credentialRef: '' }); render();
    tos().onCredentialsChange({ accessKeyId: keys.accessKeyId, secretAccessKey: '' }); render();
    click('保存更改'); await settle();
    expect(props.onSave).not.toHaveBeenCalled();
    expect(driver.persistTos).not.toHaveBeenCalled();
    expect(form().catalogMessage).toContain('同时填写');
  });

  it('连接保存失败后保留新引用供重试，已持久化的旧引用交由配置事务清理', async () => {
    prepareVolcengine(existing);
    vi.mocked(props.onSave).mockRejectedValueOnce(new Error('连接保存失败'));
    tos().onCredentialsChange(keys); render();
    click('保存更改'); await settle();
    const nextRef = 'secret:provider/volcengine/tos/22222222-2222-2222-2222-222222222222';
    expect(tos().config?.credentialRef).toBe(nextRef);
    expect(tos().credentials).toEqual({ accessKeyId: '', secretAccessKey: '' });
    expect(driver.removeTos).not.toHaveBeenCalled();
    const saved = vi.mocked(props.onSave).mock.calls[0][1];
    expect(saved.tosUpload?.credentialRef).toBe(nextRef);
    expect(JSON.stringify(saved)).not.toContain(keys.accessKeyId);
    expect(JSON.stringify(saved)).not.toContain(keys.secretAccessKey);
    click('保存更改'); await settle();
    expect(driver.persistTos).toHaveBeenLastCalledWith(expect.objectContaining({ credentialRef: nextRef }), { accessKeyId: '', secretAccessKey: '' });
    expect(driver.removeTos).not.toHaveBeenCalled();
    driver.confirm.mockClear(); click('取消'); await settle();
    expect(driver.confirm).not.toHaveBeenCalled();
  });

  it('前次保存失败后清除 TOS，只清理没有提交过的草稿凭据', async () => {
    prepareVolcengine(existing);
    vi.mocked(props.onSave).mockRejectedValueOnce(new Error('连接保存失败'));
    tos().onCredentialsChange(keys); render();
    click('保存更改'); await settle();
    const orphan = tos().config!.credentialRef;
    tos().onChange(undefined); render();
    click('保存更改'); await settle();
    expect(driver.removeTos).toHaveBeenCalledExactlyOnceWith(orphan);
  });

  it('旧 TOS 引用仍被其他连接使用时不清理', async () => {
    prepareVolcengine(existing);
    driver.providers.shared = { name: '共享引用连接', apiKey: '', tosUpload: existing };
    tos().onCredentialsChange(keys); render();
    click('保存更改'); await settle();
    expect(props.onSave).toHaveBeenCalledOnce();
    expect(driver.removeTos).not.toHaveBeenCalled();
  });

  it('返回厂商选择后重置 TOS 和明文凭据草稿', async () => {
    prepareVolcengine();
    tos().onChange({ bucket: 'reference-bucket', region: 'cn-beijing', credentialRef: '' }); render();
    tos().onCredentialsChange(keys); render();
    driver.confirm.mockResolvedValueOnce(true);
    form().onReturnToPicker(); await settle();
    const option = elements(tree).find((element) => element.key === 'volcengine')!;
    (option.props.onClick as () => void)(); await settle();
    expect(tos().config).toBeUndefined();
    expect(tos().credentials).toEqual({ accessKeyId: '', secretAccessKey: '' });
    expect(driver.persistTos).not.toHaveBeenCalled();
  });
});

it.each([
  { mode: '新增', editing: false, legacy: false, saveLabel: '添加厂商' },
  { mode: '编辑', editing: true, legacy: false, saveLabel: '保存更改' },
  { mode: '编辑旧缓存', editing: true, legacy: true, saveLabel: '保存更改' },
])('Muse $mode 连接可保存三个真实模型，不携带 Cookie 或虚构分辨率', async ({ editing, legacy, saveLabel }) => {
  driver.scope = { values: [], index: 0 };
  const models = structuredClone([...MUSE_MODEL_MANIFEST]);
  const configured = models.map((model) => legacy && model.category === 'image'
    ? { ...model, imageCapability: { ...model.imageCapability, resolutions: [] } } : model);
  const config = { name: 'Muse', catalogId: 'muse', apiKey: '', baseUrl: 'https://muse.ai', selectedModels: configured, catalogModels: configured };
  props = { ...props, connectionId: 'muse', initialConfig: editing ? config : undefined, initialModelId: undefined,
    providerConfigs: editing ? { muse: config } : {}, connectedProviderIds: editing ? ['muse'] : [], fallbackModels: { muse: models } };
  render();
  if (!editing) { section().onToggleVisibleModels(); render(); }
  expect(button(saveLabel).props.disabled).toBe(true);
  // 已保存凭据可先保存连接，在线会话验证独立进行。
  form().onMuseCredentialReadyChange?.(true);
  render();
  expect(button(saveLabel).props.disabled).toBe(false);
  click(saveLabel); await settle();
  expect(props.onSave).toHaveBeenCalledOnce();
  const [connectionId, saved] = vi.mocked(props.onSave).mock.calls[0];
  expect(connectionId).toBe('muse');
  expect(saved.selectedModels).toEqual(models);
  expect(saved.catalogModels).toEqual(models);
  const image = saved.selectedModels!.find((model) => model.id === 'muse-image')!;
  expect(image.imageCapability?.resolutions).toBeUndefined();
  expect(image.imageCapability?.defaultResolution).toBeUndefined();
  expect(image.imageCapability?.hasResolutionField).toBe(false);
  expect(saved.apiKey).toBe('');
  expect(saved).not.toHaveProperty('cookie');
  expect(saved).not.toHaveProperty('credentialStored');
});

describe('自定义图床复用表单', () => {
  const baseConfig: ImageHostingConfig = { enabled: true, uploadUrl: 'https://host.example/upload', fileField: 'file',
    responseUrlPath: 'data.url', auth: 'bearer', credentialSource: 'separate' };
  function contents(value: unknown): string {
    if (Array.isArray(value)) return value.map(contents).join('');
    if (value && typeof value === 'object' && 'props' in value) return contents((value as Element).props.children);
    return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  }

  it('默认连接模式保留开关、格式模板、连接 Key 来源与原地址提示', () => {
    const rendered = ProviderImageHostingSettings({ config: baseConfig, onChange: vi.fn(), apiKey: '', onApiKeyChange: vi.fn() });
    expect(elements(rendered).some((item) => item.props.role === 'switch')).toBe(true);
    expect(contents(rendered)).toContain('套用内置上传格式');
    expect(contents(rendered)).toContain('沿用当前连接 API Key（仅同源）');
    expect(contents(rendered)).toContain('填写完整地址，或用 {{baseUrl}}');
    expect(contents(rendered)).not.toContain('图床响应格式');
    expect(contents(rendered)).toContain('关闭后恢复默认上传方式。');
  });

  it('全局模式隐藏连接专属控件，显示媒体字段和独立密钥，修改不会沿用连接 Key', () => {
    const onChange = vi.fn();
    const rendered = ProviderImageHostingSettings({ scope: 'global', config: { ...baseConfig, credentialSource: 'connection' },
      onChange, apiKey: '', onApiKeyChange: vi.fn() });
    expect(contents(rendered)).toContain('自定义上传配置');
    expect(contents(rendered)).toContain('上传文件字段');
    expect(contents(rendered)).not.toContain('套用内置上传格式');
    expect(contents(rendered)).not.toContain('沿用当前连接 API Key');
    expect(contents(rendered)).not.toContain('{{baseUrl}}');
    expect(contents(rendered)).not.toContain('关闭后恢复默认上传方式。');
    expect(elements(rendered).some((item) => item.props.role === 'switch')).toBe(false);
    expect(elements(rendered).filter((item) => item.type === 'input' && item.props.type === 'password')).toHaveLength(1);
    const address = elements(rendered).find((item) => item.type === 'input' && item.props.value === baseConfig.uploadUrl)!;
    (address.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: 'https://new-host.example/upload' } });
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ ...baseConfig, uploadUrl: 'https://new-host.example/upload' });
  });

  it('全局纯文本模式清理 JSON 判断并隐藏路径，切回 JSON 恢复默认路径', () => {
    let config: ImageHostingConfig = { ...baseConfig, successPath: 'success', successValue: 'true' };
    const onChange = (next: ImageHostingConfig) => { config = next; };
    const renderFields = () => ProviderImageHostingSettings({ scope: 'global', config, onChange, apiKey: '', onApiKeyChange: vi.fn() });
    let rendered = renderFields();
    let format = elements(rendered).find((item) => item.type === Select && item.props.value === 'json')!;
    (format.props.onChange as (value: string) => void)('text');
    expect(config).toMatchObject({ responseFormat: 'text', responseUrlPath: '' });
    expect(config.successPath).toBeUndefined();
    expect(config.successValue).toBeUndefined();
    rendered = renderFields();
    expect(contents(rendered)).not.toContain('返回链接路径');
    expect(contents(rendered)).not.toContain('成功标记路径（可选）');
    expect(contents(rendered)).toContain('附加表单参数');
    format = elements(rendered).find((item) => item.type === Select && item.props.value === 'text')!;
    (format.props.onChange as (value: string) => void)('json');
    expect(config).toMatchObject({ responseFormat: 'json', responseUrlPath: 'data.url' });
    expect(contents(renderFields())).toContain('返回链接路径');
    expect(contents(renderFields())).toContain('成功标记路径（可选）');
  });

  it('全局表单鉴权提供 Basic 并说明密钥作为用户名，普通表单鉴权仍单独声明密钥字段', () => {
    let config: ImageHostingConfig = { ...baseConfig, auth: 'none' };
    const onChange = (next: ImageHostingConfig) => { config = next; };
    const renderFields = () => ProviderImageHostingSettings({ scope: 'global', config, onChange, apiKey: '', onApiKeyChange: vi.fn() });
    let rendered = renderFields();
    expect(elements(rendered).filter((item) => item.type === 'input' && item.props.type === 'password')).toHaveLength(0);
    const auth = elements(rendered).find((item) => item.type === Select && item.props.value === 'none')!;
    expect(elements(auth).some((item) => item.type === 'option' && item.props.value === 'basic')).toBe(true);
    (auth.props.onChange as (value: string) => void)('form');
    expect(config).toMatchObject({ auth: 'form', authField: 'key', credentialSource: 'separate' });
    rendered = renderFields();
    expect(contents(rendered)).toContain('密钥表单字段');
    const formAuth = elements(rendered).find((item) => item.type === Select && item.props.value === 'form')!;
    (formAuth.props.onChange as (value: string) => void)('basic');
    expect(contents(renderFields())).toContain('Basic 方式将密钥作为用户名，密码留空；密钥保存在本机凭据存储中。');
  });

  it('保存忙碌时禁用复用表单及下拉，字段和密钥回调不再修改草稿', () => {
    const onChange = vi.fn();
    const onApiKeyChange = vi.fn();
    const rendered = ProviderImageHostingSettings({ scope: 'global', disabled: true, config: baseConfig, onChange,
      apiKey: '', onApiKeyChange });
    expect(elements(rendered).find((item) => item.type === 'fieldset')?.props.disabled).toBe(true);
    expect(elements(rendered).filter((item) => item.type === Select).every((item) => item.props.disabled === true)).toBe(true);
    const address = elements(rendered).find((item) => item.type === 'input' && item.props.value === baseConfig.uploadUrl)!;
    (address.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: 'https://changed.example/upload' } });
    const key = elements(rendered).find((item) => item.type === 'input' && item.props.type === 'password')!;
    (key.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: 'unsaved-fixture-key' } });
    expect(onChange).not.toHaveBeenCalled();
    expect(onApiKeyChange).not.toHaveBeenCalled();
  });
});

it('副本沿用源模型协议和 Key，直接添加时为所有模型换用新的连接 ID', async () => {
  const source = props.initialConfig!;
  const [model] = source.selectedModels!;
  driver.scope = { values: [], index: 0 };
  props = { ...props, connectionId: undefined, initialModelId: undefined, initialConfig: {
    ...source, name: `${source.name} Copy`, chatApiProtocol: 'openai-responses',
    selectedModels: [{ ...model, executionProfile: { preset: 'openai-responses' } }],
    catalogModels: [model],
  }, providerConfigs: { 'custom-user': { ...source, chatApiProtocol: 'openai-responses' } } };
  render();
  expect(form()).toMatchObject({ editing: false, apiKey: source.apiKey, baseUrl: source.baseUrl, duplicateConnectionName: '' });
  expect(button('添加厂商').props.disabled).toBe(false);
  click('添加厂商');
  await settle();
  const [id, saved] = vi.mocked(props.onSave).mock.calls[0];
  expect(id).toMatch(/^custom-/);
  expect(id).not.toBe('custom-user');
  const copiedModel = { ...model, provider: id, executionProfile: { preset: 'openai-responses' } };
  expect(saved).toMatchObject({ name: `${source.name} Copy`, apiKey: source.apiKey, baseUrl: source.baseUrl,
    chatApiProtocol: 'openai-responses', selectedModels: [copiedModel], catalogModels: [copiedModel] });
});

describe('自定义连接参考图默认传输', () => {
  it.each(['直接选择', '旧默认值', '仅有格式', '仅有协议', '未配置'] as const)(
    '编辑时已勾选图片的%s与同名缓存冲突，保存后仍使用预期的协议和格式',
    async (source) => {
      const bare: ProviderModelSelection = { id: 'image-c', name: 'Image C', category: 'image', provider: 'custom-user' };
      const stored = { executionProfile: { preset: 'openai-image' as const }, imageReferenceRequestMode: 'generation-json-image-urls' as const };
      const cached: ProviderModelSelection = { ...bare, executionProfile: { preset: 'gpt-image-gateway-json' },
        imageReferenceRequestMode: 'generation-json-image-data-urls' };
      const backup = { ...cached, id: 'unchecked', name: '未勾选' };
      const saved = source === '直接选择' ? { ...bare, ...stored }
        : source === '仅有格式' ? { ...bare, imageReferenceRequestMode: stored.imageReferenceRequestMode }
        : source === '仅有协议' ? { ...bare, executionProfile: stored.executionProfile } : bare;
      const config: ApiProviderConfig = {
        ...props.initialConfig!, selectedModels: [saved], catalogModels: [cached, backup],
        ...(source === '旧默认值' ? { imageProtocolDefault: stored.executionProfile,
          imageReferenceRequestModeDefault: stored.imageReferenceRequestMode } : {}),
      };
      const expectedProfile = source === '未配置' || source === '仅有格式' ? cached.executionProfile : stored.executionProfile;
      const expectedMode = source === '未配置' ? cached.imageReferenceRequestMode
        : source === '仅有协议' ? undefined : stored.imageReferenceRequestMode;
      driver.scope = { values: [], index: 0 };
      props = { ...props, initialConfig: config, initialModelId: 'image-c' };
      render();
      expect(section().selectedModels[0].executionProfile).toEqual(expectedProfile);
      expect(section().selectedModels[0].imageReferenceRequestMode).toBe(expectedMode);
      click('保存更改');
      await settle();
      expect(props.onSave).toHaveBeenCalledOnce();
      const result = vi.mocked(props.onSave).mock.calls[0][1];
      for (const list of [result.selectedModels, result.catalogModels]) {
        const image = list?.find((item) => item.id === bare.id);
        expect(image?.executionProfile).toEqual(expectedProfile);
        expect(image?.imageReferenceRequestMode).toBe(expectedMode);
      }
      expect(result.selectedModels).toHaveLength(1);
      expect(result.catalogModels?.find((item) => item.id === backup.id)).toMatchObject(backup);
      expect(result.imageProtocolDefault).toBeUndefined();
      expect(result.imageReferenceRequestModeDefault).toBeUndefined();
    },
  );

  it.each([
    ['沿用默认方式', undefined, 'edits-multipart'],
    ['明确选择 URL', 'generation-json-image-urls', 'generation-json-image-urls'],
  ] as const)('新建空白连接时%s，模型协议与保存配置一致', async (_label, override, expectedMode) => {
    props = { ...props, connectionId: undefined, initialConfig: undefined, initialModelId: undefined };
    driver.scope = { values: [], index: 0 };
    render();
    const custom = elements(tree).find((element) => element.key === 'custom-openai')!;
    (custom.props.onClick as () => void)();
    await settle();
    form().setApiKey('fixture-new-custom-key');
    form().setBaseUrl('https://custom.example/v1');
    section().setManualModelId('fixture-image');
    section().setManualCategory('image');
    render();
    section().onAddManualModel();
    await settle();

    expect(await section().onOpenModelSettings('fixture-image', 'protocol')).toBe(true);
    render();
    expect(section().protocolModel?.imageReferenceRequestMode).toBe('edits-multipart');
    if (override) {
      section().onUpdateImageReferenceRequestMode('fixture-image', override);
      render();
    }
    expect(section().protocolModel?.imageReferenceRequestMode).toBe(expectedMode);
    click('添加厂商');
    await settle();

    expect(props.onSave).toHaveBeenCalledOnce();
    const [, saved] = vi.mocked(props.onSave).mock.calls[0];
    for (const models of [saved.selectedModels, saved.catalogModels]) {
      expect(models?.find((model) => model.id === 'fixture-image')?.imageReferenceRequestMode).toBe(expectedMode);
    }
  });

  it.each([
    ['编辑已有连接', 'custom-user', '保存更改'],
    ['复制已有连接', undefined, '添加厂商'],
  ] as const)('%s时保留原来未明示的参考图方式', async (_label, connectionId, saveLabel) => {
    props = { ...props, connectionId, initialModelId: 'image-c' };
    driver.scope = { values: [], index: 0 };
    render();

    expect(await section().onOpenModelSettings('image-c', 'protocol')).toBe(true);
    render();
    expect(section().protocolModel?.id).toBe('image-c');
    expect(section().protocolModel?.imageReferenceRequestMode).toBeUndefined();
    click(saveLabel);
    await settle();

    expect(props.onSave).toHaveBeenCalledOnce();
    const [, saved] = vi.mocked(props.onSave).mock.calls[0];
    const image = saved.selectedModels?.find((model) => model.id === 'image-c');
    expect(image).toBeDefined();
    expect(image?.imageReferenceRequestMode).toBeUndefined();
  });
});

describe('自定义连接未完成草稿保护', () => {
  it('合并系统提示词默认关闭，草稿同步试跑，保存后重开可关闭', async () => {
    const toggle = () => {
      const control = elements(ProviderConnectionForm(form())).find((item) => item.props['aria-label'] === '合并系统提示词')!;
      (control.props.onClick as () => void)();
      render();
    };
    expect(form().mergeSystemMessages).toBe(false);
    toggle();
    expect(section().mergeSystemMessages).toBe(true);
    click('取消'); await settle();
    expect(driver.confirm).toHaveBeenCalledOnce();
    expect(props.onClose).not.toHaveBeenCalled();
    expect(props.initialConfig?.mergeSystemMessages).toBeUndefined();
    click('保存更改'); await settle();
    const saved = vi.mocked(props.onSave).mock.calls[0][1];
    expect(saved.mergeSystemMessages).toBe(true);
    click('取消'); await settle();
    expect(driver.confirm).toHaveBeenCalledOnce();
    props = { ...props, initialConfig: saved, providerConfigs: { 'custom-user': saved } };
    driver.scope = { values: [], index: 0 };
    render();
    expect(form().mergeSystemMessages).toBe(true);
    toggle();
    expect(section().mergeSystemMessages).toBe(false);
    click('保存更改'); await settle();
    expect(vi.mocked(props.onSave).mock.calls[1][1].mergeSystemMessages).toBe(false);
  });

  it('套用内置上传格式后保存普通配置，沿用 Key 不额外保存密钥', async () => {
    const config = structuredClone(IMAGE_HOSTING_TEMPLATES.find((item) => item.id === 'toapis')!.config);
    hosting().onChange(config);
    render();
    click('保存更改');
    await settle();
    expect(props.onSave).toHaveBeenCalledOnce();
    const saved = vi.mocked(props.onSave).mock.calls[0][1].imageHosting;
    expect(saved).toEqual(config);
    expect(JSON.stringify(saved)).not.toContain('fixture-private-key');
    click('取消');
    await settle();
    expect(driver.confirm).not.toHaveBeenCalled();
  });

  it('图床配置和未保存密钥受连接草稿保护，取消不写入', async () => {
    hosting().onApiKeyChange('unsaved-image-host-secret');
    render();
    click('取消');
    await settle();
    expect(props.onClose).not.toHaveBeenCalled();
    expect(props.onSave).not.toHaveBeenCalled();
    expect(driver.confirm).toHaveBeenCalledOnce();
    expect(JSON.stringify(driver.confirm.mock.calls)).not.toContain('unsaved-image-host-secret');
    hosting().onApiKeyChange('');
    hosting().onChange({ enabled: true, uploadUrl: 'https://host.example/upload', fileField: 'file', responseUrlPath: 'data.url', auth: 'none' });
    render();
    driver.confirm.mockResolvedValueOnce(true);
    click('取消');
    await settle();
    expect(props.onClose).toHaveBeenCalledOnce();
    expect(props.onSave).not.toHaveBeenCalled();
  });

  it('有效图床配置与连接一起保存，无效地址阻止提交', async () => {
    const config = { enabled: true, uploadUrl: 'file:///private', fileField: 'file', responseUrlPath: 'data.url', auth: 'none' as const };
    hosting().onChange(config);
    render();
    click('保存更改');
    await settle();
    expect(props.onSave).not.toHaveBeenCalled();
    expect(form().catalogStatus).toBe('error');
    hosting().onChange({ ...config, uploadUrl: 'https://host.example/upload' });
    render();
    click('保存更改');
    await settle();
    expect(props.onSave).toHaveBeenCalledOnce();
    expect(vi.mocked(props.onSave).mock.calls[0][1].imageHosting).toEqual({ ...config, uploadUrl: 'https://host.example/upload' });
    click('取消');
    await settle();
    expect(driver.confirm).not.toHaveBeenCalled();
  });

  it.each([
    ['图片参数', () => section().onOpenModelSettings('image-c', 'image')],
    ['视频参数', () => section().onOpenModelSettings('text-a', 'video')],
    ['其他模型协议', () => section().onOpenModelSettings('text-b', 'protocol')],
    ['关闭协议', () => section().onCloseProtocolEditor()],
    ['取消勾选', () => section().onToggleModel('text-a')],
    ['批量取消勾选', () => section().onToggleVisibleModels()],
    ['更换分类', () => section().onUpdateModelCategory('text-a', 'video')],
  ] as const)('选择继续编辑后，%s 不会丢弃原协议或改变选择', async (_name, navigate) => {
    invalidateProtocol();
    await navigate();
    await settle();
    expect(driver.confirm).toHaveBeenCalledOnce();
    expect(section().protocolModel?.id).toBe('text-a');
    expect(section().protocolModel?.category).toBe('text');
    expect([...section().selectedIds]).toEqual(['text-a', 'text-b', 'image-c']);
    expect(section().imageCapabilityModel).toBeUndefined();
    expect(section().videoCapabilityModel).toBeUndefined();
    expect(button('保存更改').props.disabled).toBe(true);
  });

  it('明确放弃原文后才切换模型，后续正常切换不重复确认', async () => {
    invalidateProtocol();
    driver.confirm.mockResolvedValueOnce(true);
    expect(await section().onOpenModelSettings('text-b', 'protocol')).toBe(true);
    render();
    expect(section().protocolModel?.id).toBe('text-b');
    expect(await section().onOpenModelSettings('image-c', 'image')).toBe(true);
    render();
    expect(section().protocolModel).toBeUndefined();
    expect(section().imageCapabilityModel?.id).toBe('image-c');
    expect(driver.confirm).toHaveBeenCalledOnce();
  });

  it('重复点击当前协议不丢草稿，也不会弹出确认', async () => {
    invalidateProtocol();
    expect(await section().onOpenModelSettings('text-a', 'protocol')).toBe(true);
    expect(driver.confirm).not.toHaveBeenCalled();
    expect(section().protocolModel?.id).toBe('text-a');
  });

  it('仅协议结构缺项而没有未同步原文时，允许打开其他编辑器', async () => {
    section().setProtocolValid(false);
    render();
    await section().onOpenModelSettings('text-b', 'protocol');
    render();
    expect(driver.confirm).not.toHaveBeenCalled();
    expect(section().protocolModel?.id).toBe('text-b');
  });

  it('关闭未修改的连接不确认，取消未同步协议则保留弹窗', async () => {
    click('取消');
    await settle();
    expect(props.onClose).toHaveBeenCalledOnce();
    expect(driver.confirm).not.toHaveBeenCalled();
    vi.mocked(props.onClose).mockClear();
    invalidateProtocol();
    click('取消');
    await settle();
    expect(props.onClose).not.toHaveBeenCalled();
    expect(driver.confirm).toHaveBeenCalledOnce();
    expect(section().protocolModel?.id).toBe('text-a');
  });

  it('有效配置或凭据改动后关闭会确认，恢复原值后不再确认', async () => {
    form().setApiKey('changed-fixture-key');
    render();
    click('取消');
    await settle();
    expect(props.onClose).not.toHaveBeenCalled();
    expect(driver.confirm).toHaveBeenCalledOnce();
    expect(JSON.stringify(driver.confirm.mock.calls)).not.toContain('changed-fixture-key');
    form().setApiKey('fixture-private-key');
    render();
    form().setConnectionName('临时名称');
    render();
    click('取消');
    await settle();
    expect(driver.confirm).toHaveBeenCalledTimes(2);
    form().setConnectionName('自定义测试');
    render();
    click('取消');
    await settle();
    expect(props.onClose).toHaveBeenCalledOnce();
    expect(driver.confirm).toHaveBeenCalledTimes(2);
  });

  it('返回厂商选择前保护草稿，确认后选择新厂商建立新的未改动基线', async () => {
    props = { ...props, connectionId: undefined, initialConfig: undefined, initialModelId: undefined };
    driver.scope = { values: [], index: 0 };
    render();
    const initialCustom = elements(tree).find((element) => element.key === 'custom-openai')!;
    (initialCustom.props.onClick as () => void)();
    await settle();
    form().setConnectionName('修改后的连接');
    render();
    form().onReturnToPicker();
    await settle();
    expect(elements(tree).some((element) => element.type === ProviderConnectionForm)).toBe(true);
    driver.confirm.mockResolvedValueOnce(true);
    form().onReturnToPicker();
    await settle();
    const custom = elements(tree).find((element) => element.key === 'custom-openai')!;
    (custom.props.onClick as () => void)();
    await settle();
    driver.confirm.mockClear();
    click('取消');
    await settle();
    expect(props.onClose).toHaveBeenCalledOnce();
    expect(driver.confirm).not.toHaveBeenCalled();
  });

  it('确认等待期间不会重复弹窗，拒绝后保持原编辑器', async () => {
    let decide!: (result: boolean) => void;
    driver.confirm.mockImplementationOnce(() => new Promise<boolean>((resolve) => { decide = resolve; }));
    invalidateProtocol();
    const first = section().onOpenModelSettings('text-b', 'protocol');
    expect(await section().onOpenModelSettings('image-c', 'image')).toBe(false);
    expect(driver.confirm).toHaveBeenCalledOnce();
    decide(false);
    expect(await first).toBe(false);
    render();
    expect(section().protocolModel?.id).toBe('text-a');
  });

  it('保存期间不重复提交或丢弃配置，成功保存不询问放弃修改', async () => {
    let finish!: () => void;
    vi.mocked(props.onSave).mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    form().setConnectionName('准备保存');
    render();
    click('保存更改');
    click('保存更改');
    render();
    expect(props.onSave).toHaveBeenCalledOnce();
    expect(button('保存中...').props.disabled).toBe(true);
    click('取消');
    await settle();
    expect(props.onClose).not.toHaveBeenCalled();
    expect(driver.confirm).not.toHaveBeenCalled();
    finish();
    await settle();
    expect(button('保存更改').props.disabled).toBe(false);
    expect(driver.confirm).not.toHaveBeenCalled();
    click('取消');
    await settle();
    expect(props.onClose).toHaveBeenCalledOnce();
    expect(driver.confirm).not.toHaveBeenCalled();
  });

  it('新建 Magpie 连接保存后收到临时凭据警告，重试只更新同一连接，另开草稿仍可新增', async () => {
    const model: ProviderModelSelection = { id: 'text-a', name: 'Text A', category: 'text', provider: 'magpie' };
    props = { ...props, connectionId: undefined, initialModelId: undefined, initialConfig: {
      name: 'Magpie', catalogId: 'magpie', apiKey: 'fixture-key', baseUrl: 'https://gateway.example/v1',
      selectedModels: [model], catalogModels: [model],
    } };
    driver.scope = { values: [], index: 0 };
    render();
    const save = vi.mocked(props.onSave);
    save.mockRejectedValueOnce(new Error('配置已保存，但凭据存储不可用，API Key 仅本次会话有效'));
    click('添加厂商');
    await settle();
    const [firstId, saved] = save.mock.calls[0];
    expect(firstId).toMatch(/^magpie-/);
    props = { ...props, providerConfigs: { [firstId]: saved } };
    form().setConnectionName('更新后的连接');
    render();
    click('添加厂商');
    await settle();
    expect(save).toHaveBeenNthCalledWith(2, firstId, expect.objectContaining({
      name: '更新后的连接', selectedModels: [expect.objectContaining({ provider: firstId, id: 'text-a' })],
    }), undefined);

    driver.scope = { values: [], index: 0 };
    render();
    click('添加厂商');
    await settle();
    expect(save.mock.calls[2][0]).toMatch(/^magpie-/);
    expect(save.mock.calls[2][0]).not.toBe(firstId);
  });

  it('自定义连接提交后重试不把自己标为重复，另一条同地址同协议连接仍提示', async () => {
    props = { ...props, connectionId: undefined, initialConfig: undefined, initialModelId: undefined, providerConfigs: {} };
    driver.scope = { values: [], index: 0 };
    render();
    const custom = elements(tree).find((element) => element.key === 'custom-openai')!;
    (custom.props.onClick as () => void)();
    await settle();
    const baseUrl = 'https://custom.example/v1';
    form().setBaseUrl(baseUrl);
    render();
    const draftId = section().testSessionScope;
    const saved = { name: '当前连接', baseUrl, catalogId: 'custom-openai', apiKey: '' };
    props = { ...props, providerConfigs: { [draftId]: saved } };
    render();
    expect(form().duplicateConnectionName).toBe('');
    props = { ...props, providerConfigs: { ...props.providerConfigs, other: { ...saved, name: '另一连接' } } };
    render();
    expect(form().duplicateConnectionName).toBe('另一连接');
    form().setChatApiProtocol('openai-responses');
    render();
    expect(form().duplicateConnectionName).toBe('');
  });

  it('新建自定义连接保存时复用试跑会话身份', async () => {
    props = { ...props, connectionId: undefined };
    driver.scope = { values: [], index: 0 };
    render();
    const scope = section().testSessionScope;
    expect(scope).toMatch(/^custom-/);
    click('添加厂商');
    await settle();
    expect(props.onSave).toHaveBeenCalledExactlyOnceWith(scope, expect.objectContaining({
      catalogId: 'custom-openai',
      selectedModels: expect.arrayContaining([expect.objectContaining({ id: 'text-a', provider: scope })]),
    }), undefined);
  });
});
