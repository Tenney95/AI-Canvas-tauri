/**
 * relayonGroupConnection — 回归测试：万象分组连接。
 */
import type { ComponentProps, ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface HookScope { values: unknown[]; index: number }
const driver = vi.hoisted(() => ({ scope: null as HookScope | null, catalog: vi.fn() }));
vi.mock('react', async () => ({
  ...await vi.importActual<typeof import('react')>('react'),
  useState: <T,>(initial: T | (() => T)) => {
    const scope = driver.scope!; const index = scope.index++;
    if (!(index in scope.values)) scope.values[index] = typeof initial === 'function' ? (initial as () => T)() : initial;
    return [scope.values[index] as T, (value: T | ((previous: T) => T)) => {
      scope.values[index] = typeof value === 'function' ? (value as (previous: T) => T)(scope.values[index] as T) : value;
    }];
  },
  useRef: <T,>(initial: T) => { const scope = driver.scope!; return scope.values[scope.index++] ??= { current: initial }; },
  useEffect: () => {},
}));
vi.mock('react-dom', () => ({ createPortal: (children: unknown) => children }));
vi.mock('../../src/i18n', () => ({ useT: () => (text: string) => text }));
vi.mock('../../src/services/ai/providerCatalogService', async (original) => ({
  ...await original<typeof import('../../src/services/ai/providerCatalogService')>(),
  fetchProviderModelCatalog: (...args: unknown[]) => driver.catalog(...args),
}));
import { CccGroupConnectionsForm } from '../../src/components/settings/providerConnection/ProviderConnectionForm';
import AnimatedButton from '../../src/components/shared/AnimatedButton';
import { getProviderDefinition } from '../../src/services/ai/providerCatalogService';
import { RELAYON_PROVIDER_GROUPS } from '../../src/services/ai/relayonProviderGroups';

type Element = ReactElement<Record<string, unknown> & { children?: unknown }>;
type Props = ComponentProps<typeof CccGroupConnectionsForm>;
let props: Props; let tree: unknown;
function elements(value: unknown): Element[] {
  if (Array.isArray(value)) return value.flatMap(elements);
  if (!value || typeof value !== 'object' || !('props' in value)) return [];
  const element = value as Element;
  return [element, ...elements(element.props.children)];
}
function render() { driver.scope!.index = 0; tree = CccGroupConnectionsForm(props); }
function field(label: string) { return elements(tree).find((element) => element.props['aria-label'] === label)!; }
function key(group: string, value: string) {
  (field(`${group} API Key`).props.onChange as (event: unknown) => void)({ target: { value } }); render();
}
function toggle(group: string, id: string) { (field(`启用 ${group} ${id}`).props.onChange as () => void)(); render(); }
async function save() {
  const button = elements(tree).find((item) => item.type === AnimatedButton && item.props.children === '保存全部分组')!;
  await (button.props.onClick as () => Promise<void>)(); render();
}
function savedVideoCatalog(cacheMissingSelected = false) {
  const id = 'relay-saved-video';
  const catalogModels = structuredClone(props.presetModels.filter((model) => model.category === 'video'
    && !['sd-2.5-c2', 'sd-2.5-c3', 'sd-2.6-c3'].includes(model.id))).map((model) => ({ ...model, provider: id }));
  expect(catalogModels).toHaveLength(11);
  const cached = catalogModels.find((model) => model.id === 'sd-2.0-A')!;
  cached.name = '缓存自定义 A'; cached.categoryManual = true;
  cached.executionProfile!.protocol!.submit.path = '/cached/videos';
  delete cached.inputModalities;
  const selectedModels = structuredClone(catalogModels);
  const selected = selectedModels.find((model) => model.id === 'sd-2.5-c1')!;
  selected.name = '已选自定义 C1';
  selected.executionProfile!.protocol!.submit.path = '/selected/videos';
  selected.videoCapability = { ratios: ['1:1'], minDuration: 6, maxDuration: 27 };
  if (cacheMissingSelected) delete selected.inputModalities;
  const original = { name: '保留的视频连接', apiKey: 'saved-video-fixture', catalogId: 'relayonapi', relayonGroup: 'video',
    baseUrl: 'https://relayonapi.com/v1', catalogUpdatedAt: 123, selectedModels,
    catalogModels: cacheMissingSelected ? catalogModels.filter((model) => model.id !== selected.id) : catalogModels };
  props.providerConfigs = { [id]: original };
  return { id, original, before: structuredClone(original) };
}
beforeEach(() => {
  driver.scope = { values: [], index: 0 }; driver.catalog.mockReset();
  props = { provider: 'relayonapi', providerConfigs: {}, presetModels: [...getProviderDefinition('relayonapi')!.models!],
    onSave: vi.fn().mockResolvedValue(undefined), onClose: vi.fn(), onEditRelayGroup: vi.fn() };
});

describe('万象分组连接', () => {
  it('只改合并系统提示词时也保留分组草稿和原启用模型', async () => {
    const original = { name: 'Claude', catalogId: 'relayonapi', relayonGroup: 'Claudekiro号池',
      apiKey: 'saved-key', mergeSystemMessages: true };
    props.providerConfigs = { 'relay-text': original };
    render();
    const control = field('合并系统提示词 Claudekiro号池');
    expect(control.props['aria-checked']).toBe(true);
    (control.props.onClick as () => void)(); render();
    expect(field('编辑模型参数 relay-text').props.disabled).toBe(true);
    await save();
    expect(props.onSave).toHaveBeenCalledExactlyOnceWith({ 'relay-text': { ...original, mergeSystemMessages: false } });
  });

  it('旧 Claude 分组可在当前分组下拉取，保存时保留原连接 ID、Key 和已选配置', async () => {
    const id = 'relayon-legacy-claude';
    const selected = { id: 'claude-opus-5-5', name: '手工 Claude 名称', category: 'text' as const, provider: id,
      executionProfile: { preset: 'openai-chat' as const } };
    const original = { name: '我的旧 Claude 连接', apiKey: 'legacy-claude-fixture', catalogId: 'relayonapi',
      relayonGroup: 'ClaudeMax号池', selectedModels: [selected] };
    props.providerConfigs = { [id]: original };
    render();
    expect(field('ClaudeMax号池 API Key')).toBeUndefined();
    expect(field('Claudekiro号池 API Key').props.value).toBe(original.apiKey);
    expect(field(`所属分组 ${id}`).props.value).toBe('Claudekiro号池');
    expect(field('启用 Claudekiro号池 claude-opus-5-5').props.checked).toBe(true);
    expect(field('启用 Claudekiro号池 claude-fable-5-1').props.checked).toBe(false);
    expect(driver.catalog).not.toHaveBeenCalled();
    expect(field(`编辑模型参数 ${id}`).props.disabled).toBe(false);
    await save();
    expect(props.onSave).toHaveBeenCalledExactlyOnceWith({});

    driver.catalog.mockResolvedValue({ models: [], source: 'remote' });
    await (field('拉取模型 Claudekiro号池').props.onClick as () => Promise<void>)(); render();
    expect(driver.catalog).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      providerId: id, config: expect.objectContaining({ apiKey: original.apiKey }),
    }));
    expect(field('启用 Claudekiro号池 claude-opus-5-5').props.checked).toBe(true);
    await save();
    const changes = vi.mocked(props.onSave).mock.calls[1][0];
    expect(Object.keys(changes)).toEqual([id]);
    expect(changes[id]).toMatchObject({ ...original, catalogModels: [selected] });
  });

  it('同时存在新旧 Claude 分组连接时，各自保留 Key 和勾选', async () => {
    const legacyId = 'relay-legacy-claude';
    const currentId = 'relay-current-claude';
    props.providerConfigs = {
      [legacyId]: { name: '旧 Claude 连接', catalogId: 'relayonapi', relayonGroup: 'ClaudeMax号池', apiKey: 'legacy-fixture',
        selectedModels: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5', category: 'text', provider: legacyId }] },
      [currentId]: { name: '当前 Claude 连接', catalogId: 'relayonapi', relayonGroup: 'Claudekiro号池', apiKey: 'current-fixture',
        selectedModels: [{ id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', category: 'text', provider: currentId }] },
    };
    render();
    const rows = elements(tree).filter((item) => item.type === 'section' && item.props['aria-label'] === 'Claudekiro号池');
    expect(rows).toHaveLength(2);
    for (const [id, connection] of Object.entries(props.providerConfigs)) {
      const fields = elements(rows.find((row) => row.key === id));
      expect(fields.find((item) => item.props['aria-label'] === 'Claudekiro号池 API Key')?.props.value).toBe(connection.apiKey);
      expect(fields.find((item) => item.props['aria-label'] === `启用 Claudekiro号池 ${connection.selectedModels?.[0].id}`)?.props.checked).toBe(true);
    }
    await save();
    expect(props.onSave).toHaveBeenCalledExactlyOnceWith({});
  });

  it('shows six groups with independent preset models and saves separate keys and identities', async () => {
    render();
    for (const group of RELAYON_PROVIDER_GROUPS) expect(field(`${group.name} API Key`)).toBeDefined();
    expect(field('启用 image Image-2.5-Flare')).toBeDefined();
    expect(field('启用 video Image-2.5-Flare')).toBeUndefined();
    for (const id of ['image-2.6-01', 'image-2.6-flare-01', 'image-2.6-sunburst-01',
      'Midjourney v6', 'Midjourney v6.1', 'Midjourney v7', 'Midjourney v8.1', 'Midjourney v8.2']) {
      expect(field(`启用 image ${id}`)).toBeDefined();
      expect(field(`启用 image ${id}`).props.checked).toBe(false);
      expect(field(`启用 video ${id}`)).toBeUndefined();
    }
    for (const id of ['minimax-h3', 'sd-2.0-c3', 'sd-2.5-c1', 'sd-2.5-c2', 'sd-2.5-c3']) {
      expect(field(`启用 video ${id}`)).toBeDefined();
      expect(field(`启用 video ${id}`).props.checked).toBe(false);
      expect(field(`启用 image ${id}`)).toBeUndefined();
    }
    key('image', 'image-fixture'); toggle('image', 'Image-2.5-Flare');
    key('video', 'video-fixture'); toggle('video', 'sd-2.5-A');
    toggle('video', 'sd-2.5-c2'); toggle('video', 'sd-2.5-c3');
    await save();
    const connections = vi.mocked(props.onSave).mock.calls[0][0];
    const image = Object.entries(connections).find(([, config]) => config.relayonGroup === 'image')!;
    const video = Object.entries(connections).find(([, config]) => config.relayonGroup === 'video')!;
    expect(image[0]).not.toBe(video[0]);
    expect(image[1].apiKey).toBe('image-fixture'); expect(video[1].apiKey).toBe('video-fixture');
    expect(image[1].baseUrl).toBe('https://api.relayonapi.com/v1');
    expect(video[1].baseUrl).toBe('https://api.relayonapi.com/v1');
    expect(image[1].selectedModels).toEqual([expect.objectContaining({ id: 'Image-2.5-Flare', provider: image[0] })]);
    expect(video[1].selectedModels).toEqual(['sd-2.5-A', 'sd-2.5-c2', 'sd-2.5-c3']
      .map((id) => expect.objectContaining({ id, provider: video[0] })));
  });

  it('打开旧十一款视频目录只补候选，取消时不写入本地补充', () => {
    const { original, before } = savedVideoCatalog();
    render();
    for (const model of original.selectedModels) expect(field(`启用 video ${model.id}`).props.checked).toBe(true);
    for (const id of ['sd-2.5-c2', 'sd-2.5-c3', 'sd-2.6-c3']) expect(field(`启用 video ${id}`).props.checked).toBe(false);
    expect(driver.catalog).not.toHaveBeenCalled();
    expect(props.onSave).not.toHaveBeenCalled();
    const cancel = elements(tree).find((item) => item.type === AnimatedButton && item.props.children === '取消')!;
    (cancel.props.onClick as () => void)();
    expect(props.onSave).not.toHaveBeenCalled();
    expect(props.onClose).toHaveBeenCalledOnce();
    expect(original).toEqual(before);
  });

  it('已保存十五款图片目录自动补八款未选候选，保存时只启用手动勾选的型号', async () => {
    const id = 'relay-saved-images';
    const addedImageIds = ['image-2.6-flare-01', 'image-2.6-sunburst-01', 'image-2-02',
      'image-2.5-flare-02', 'image-2.5-sunburst-02', 'image-2.6-02', 'image-2.6-flare-02', 'image-2.6-sunburst-02'];
    const catalogModels = props.presetModels.filter((model) => model.category === 'image'
      && !addedImageIds.includes(model.id)).map((model) => ({ ...structuredClone(model), provider: id }));
    expect(catalogModels).toHaveLength(15);
    const original = { name: '旧图片连接', apiKey: 'saved-image-fixture', catalogId: 'relayonapi', relayonGroup: 'image',
      baseUrl: 'https://relayonapi.com/v1', catalogModels, selectedModels: [structuredClone(catalogModels[0])] };
    const before = structuredClone(original);
    props.providerConfigs = { [id]: original };
    render();
    expect(field(`启用 image ${catalogModels[0].id}`).props.checked).toBe(true);
    for (const modelId of addedImageIds) {
      expect(field(`启用 image ${modelId}`).props.checked).toBe(false);
      expect(field(`启用 video ${modelId}`)).toBeUndefined();
    }
    expect(driver.catalog).not.toHaveBeenCalled();
    await save();
    expect(props.onSave).toHaveBeenCalledExactlyOnceWith({});
    toggle('image', 'image-2.6-flare-01'); toggle('image', 'image-2.6-sunburst-01');
    toggle('image', 'image-2.6-02');
    await save();
    const saved = vi.mocked(props.onSave).mock.calls[1][0][id];
    expect(saved.selectedModels).toHaveLength(4);
    expect(saved.selectedModels?.map((model) => model.id)).toEqual(expect.arrayContaining([
      catalogModels[0].id, 'image-2.6-flare-01', 'image-2.6-sunburst-01', 'image-2.6-02',
    ]));
    expect(saved.catalogModels).toEqual(before.catalogModels);
    expect(original).toEqual(before);
    expect(driver.catalog).not.toHaveBeenCalled();
  });

  it('勾选新视频沿用原连接身份，已选但未缓存的自定义合同不拼入预置字段', async () => {
    const { id, original, before } = savedVideoCatalog(true);
    render();
    expect(field('启用 video sd-2.5-c1').props.checked).toBe(true);
    await save();
    expect(props.onSave).toHaveBeenCalledExactlyOnceWith({});
    toggle('video', 'sd-2.5-c2'); toggle('video', 'sd-2.5-c3');
    await save();
    const changes = vi.mocked(props.onSave).mock.calls[1][0];
    expect(Object.keys(changes)).toEqual([id]);
    const added = props.presetModels.filter((model) => ['sd-2.5-c2', 'sd-2.5-c3'].includes(model.id))
      .map((model) => ({ ...model, provider: id }));
    expect(changes[id]).toEqual({ ...before, selectedModels: expect.arrayContaining([...before.selectedModels, ...added]) });
    expect(changes[id].selectedModels).toHaveLength(13);
    expect(changes[id].selectedModels?.find((model) => model.id === 'sd-2.5-c1')?.inputModalities).toBeUndefined();
    expect(changes[id].catalogModels).toEqual(before.catalogModels);
    expect(original).toEqual(before);
    expect(driver.catalog).not.toHaveBeenCalled();
  });

  it.each(['成功', '失败'] as const)('手动拉取%s后保留原已选合同，成功结果不立即补回缺失的新候选', async (result) => {
    const { id, original, before } = savedVideoCatalog();
    render();
    expect(field('启用 video sd-2.5-c2').props.checked).toBe(false);
    if (result === '成功') driver.catalog.mockResolvedValue({ models: [original.catalogModels[0]], source: 'remote' });
    else driver.catalog.mockRejectedValue(new Error('目录暂时不可用'));
    await (field('拉取模型 video').props.onClick as () => Promise<void>)(); render();
    expect(driver.catalog).toHaveBeenCalledOnce();
    for (const model of original.selectedModels) expect(field(`启用 video ${model.id}`).props.checked).toBe(true);
    for (const modelId of ['sd-2.5-c2', 'sd-2.5-c3']) {
      if (result === '成功') expect(field(`启用 video ${modelId}`)).toBeUndefined();
      else expect(field(`启用 video ${modelId}`).props.checked).toBe(false);
    }
    await save();
    const changes = vi.mocked(props.onSave).mock.calls[0][0];
    if (result === '成功') {
      expect(Object.keys(changes)).toEqual([id]);
      expect(changes[id].selectedModels).toEqual(before.selectedModels);
      expect(changes[id].catalogModels).toEqual(before.selectedModels);
    } else expect(changes).toEqual({});
    expect(original).toEqual(before);
  });

  it('assigns an old connection explicitly without changing its ID, key, selected model or custom protocol', async () => {
    const model = { id: 'Image-2.5-Flare', name: '我的模型', category: 'image' as const, provider: 'relayonapi',
      categoryManual: true, executionProfile: { preset: 'openai-image' as const } };
    props.providerConfigs = {
      relayonapi: { name: '旧连接', apiKey: 'legacy-fixture', selectedModels: [model] },
      'relayonapi-existing': { name: '已有图片连接', apiKey: 'other-fixture', catalogId: 'relayonapi', relayonGroup: 'image' },
    };
    render();
    (field('所属分组 relayonapi').props.onChange as (value: string) => void)('image'); render();
    expect(field('编辑模型参数 relayonapi').props.disabled).toBe(true);
    await save();
    const connections = vi.mocked(props.onSave).mock.calls[0][0];
    expect(connections.relayonapi).toEqual(expect.objectContaining({ name: '旧连接', apiKey: 'legacy-fixture', relayonGroup: 'image' }));
    expect(connections.relayonapi.selectedModels).toEqual([expect.objectContaining(model)]);
    expect(connections['relayonapi-existing']).toBeUndefined();
  });

  it('keeps a custom provider with a built-in-looking ID out of the grouped editor', () => {
    props.providerConfigs = { relayonapi: { name: '自定义', apiKey: 'fixture', catalogId: 'custom-openai' } };
    render();
    expect(elements(tree).filter((item) => item.type === 'section')).toHaveLength(6);
    expect(field('所属分组 relayonapi')).toBeUndefined();
  });

  it('only edits a saved group after all unsaved drafts are saved', () => {
    props.providerConfigs = { 'relayonapi-image': { name: '图片', apiKey: 'fixture', catalogId: 'relayonapi', relayonGroup: 'image' } };
    render();
    (field('编辑模型参数 relayonapi-image').props.onClick as () => void)();
    expect(props.onEditRelayGroup).toHaveBeenCalledWith('relayonapi-image');
    key('video', 'new-fixture');
    expect(field('编辑模型参数 relayonapi-image').props.disabled).toBe(true);
  });

  it('copies and removes only the requested saved group without reviving it on save', async () => {
    props.providerConfigs = {
      'relayonapi-image': { name: '图片', apiKey: 'image-fixture', catalogId: 'relayonapi', relayonGroup: 'image' },
      'relayonapi-video': { name: '视频', apiKey: 'video-fixture', catalogId: 'relayonapi', relayonGroup: 'video' },
    };
    props.onCopyConnection = vi.fn().mockResolvedValue(undefined);
    props.onRemoveConnection = vi.fn().mockResolvedValue(true);
    render();
    await (field('复制分组配置 image').props.onClick as () => Promise<void>)();
    expect(props.onCopyConnection).toHaveBeenCalledWith('relayonapi-image');
    (field('删除分组 image').props.onClick as () => void)(); render();
    await (field('确认删除 image').props.onClick as () => Promise<void>)(); render();
    expect(props.onRemoveConnection).toHaveBeenCalledWith('relayonapi-image');
    await save();
    const saved = vi.mocked(props.onSave).mock.calls[0][0];
    expect(saved['relayonapi-image']).toBeUndefined();
    expect(saved['relayonapi-video']).toBeUndefined();
  });

  it('keeps the saved catalog and selection if group refresh fails', async () => {
    props.providerConfigs = { 'relayonapi-image': { name: '图片', apiKey: 'fixture', catalogId: 'relayonapi', relayonGroup: 'image', selectedModels: [
      { id: 'Image-2.5-Flare', name: '图片', category: 'image', provider: 'relayonapi-image' },
    ] } };
    driver.catalog.mockRejectedValue(new Error('无法获取分组目录'));
    render();
    await (field('拉取模型 image').props.onClick as () => Promise<void>)(); render();
    expect(field('启用 image Image-2.5-Flare').props.checked).toBe(true);
    await save();
    expect(vi.mocked(props.onSave).mock.calls[0][0]['relayonapi-image']).toBeUndefined();
  });

  it('does not rewrite unchanged legacy connections, and changes only the key when it is edited', async () => {
    const old = { name: '原连接名称', apiKey: 'old-fixture', selectedModels: [{
      id: 'Image-2.5-Flare', name: '手工名称', category: 'image' as const, provider: 'relayonapi',
      executionProfile: { preset: 'openai-image' as const }, imageReferenceRequestMode: 'edits-multipart' as const,
    }], catalogModels: [{ id: 'older', name: '旧目录', category: 'text' as const, provider: 'relayonapi' }] };
    props.providerConfigs = { relayonapi: old };
    render(); await save();
    expect(vi.mocked(props.onSave).mock.calls[0][0]).toEqual({});
    key('旧连接（未指定分组）', 'new-fixture'); await save();
    expect(vi.mocked(props.onSave).mock.calls[1][0].relayonapi).toEqual({ ...old, apiKey: 'new-fixture' });
  });

  it('editing an existing video key keeps its original official origin and saved models', async () => {
    const original = { name: '原视频组', apiKey: 'old-fixture', catalogId: 'relayonapi', relayonGroup: 'video',
      baseUrl: 'https://relayonapi.com/v1', selectedModels: [{ id: 'minimax-h3', name: 'H3', provider: 'relay-old-video', category: 'video' as const }] };
    props.providerConfigs = { 'relay-old-video': original };
    render(); key('video', 'updated-fixture'); await save();
    expect(vi.mocked(props.onSave).mock.calls[0][0]['relay-old-video']).toEqual({ ...original, apiKey: 'updated-fixture' });
  });
});
