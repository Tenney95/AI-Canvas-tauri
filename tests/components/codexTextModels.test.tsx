import { act, type ComponentProps, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanvasProject } from '../../src/types';
import { CODEX_EXTERNAL_PROVIDER_ID, type ExternalAgentDescriptor } from '../../src/types/externalAgent';
import { CODEX_EXTERNAL_CAPABILITIES, getExternalAgentStatus } from '../../src/services/chat/externalAgents/externalAgentRegistry';
import { makeCodexTextRef } from '../../src/services/ai/codexTextModel';
import { saveModelPreference } from '../../src/services/modelPreferenceService';
import type { ModelMenuProps } from '../../src/components/shared/ModelPicker';
import type { SelectOptionGroup, SelectOptions } from '../../src/components/shared/Select';
import ModelSelector from '../../src/components/nodes/shared/ModelSelector';
import { resolveEffectiveModel } from '../../src/components/nodes/shared/toolbar/presetAction';
import { useAppStore } from '../../src/store/useAppStore';
import ProjectSettingsPopover from '../../src/components/ProjectSettingsPopover';
import { createHostRenderer, node, nodes, type HostNode } from './reactHostRenderer';

const bridge = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', async (original) => ({
  ...await original<typeof import('@tauri-apps/api/core')>(), invoke: bridge.invoke,
}));
vi.mock('@iconify/react', () => ({ Icon: () => null }));
vi.mock('react-dom', async (original) => ({
  ...await original<typeof import('react-dom')>(), createPortal: (child: ReactElement) => child,
}));
vi.mock('framer-motion', async (original) => ({
  ...await original<typeof import('framer-motion')>(), useReducedMotion: () => true,
  AnimatePresence: ({ children }: { children: ReactElement }) => children, motion: { div: 'div' },
}));
vi.mock('../../src/services/performanceModeRuntime', async (original) => ({
  ...await original<typeof import('../../src/services/performanceModeRuntime')>(), getPerformanceModeEnabled: () => true,
}));
vi.mock('../../src/services/modelPreferenceService', async (original) => ({
  ...await original<typeof import('../../src/services/modelPreferenceService')>(), saveModelPreference: vi.fn(),
}));
vi.mock('../../src/components/shared/ModelPicker', async (original) => ({
  ...await original<typeof import('../../src/components/shared/ModelPicker')>(),
  ModelMenuPortal: ({ open, children }: { open: boolean; children?: ReactElement<ModelMenuProps> }) =>
    open ? <div data-model-menu={children?.props} /> : null,
}));
vi.mock('../../src/components/shared/Select', () => ({ default: (props: unknown) => <div data-select={props} /> }));
vi.mock('../../src/components/nodes/shared/StyleSelector', () => ({ default: () => null }));
vi.mock('../../src/components/nodes/shared/VideoParamSelector', () => ({ default: () => null }));
vi.mock('../../src/components/nodes/shared/QualityRatioSelector', () => ({ default: () => null }));

const renderer = createHostRenderer();
let container: HostNode;
let root: ReturnType<typeof renderer.createRoot>;
const onSelect = vi.fn();
const fingerprint = 'a'.repeat(64);
const modelName = process.env.CODEX_TEXT_UI_NONCE || 'Test A';
const provider: ExternalAgentDescriptor = {
  id: CODEX_EXTERNAL_PROVIDER_ID, name: 'Codex', available: true, authMode: 'chatgpt',
  capabilities: CODEX_EXTERNAL_CAPABILITIES, executionFingerprint: fingerprint,
  models: [
    { id: 'a', name: modelName, reasoningEfforts: ['low', 'deep_2'], defaultReasoningEffort: 'low' },
    { id: 'b', name: 'Test B', reasoningEfforts: ['deep_2', 'high'], defaultReasoningEffort: 'high' },
    { id: 'c', name: 'Test C', reasoningEfforts: ['low'], defaultReasoningEffort: 'low' },
  ],
};
const ref = (id: string, effort: string) => makeCodexTextRef(id, fingerprint, effort);
const trigger = () => nodes(container).find((item) => String(item.props.className).startsWith('model-selector-trigger'))!;
const menu = () => nodes(container).find((item) => item.props['data-model-menu'])?.props['data-model-menu'] as ModelMenuProps;
const group = () => menu().groups.find((entry) => entry.id === CODEX_EXTERNAL_PROVIDER_ID);
async function render(props: Partial<ComponentProps<typeof ModelSelector>> = {}) {
  await act(async () => {
    renderer.updateContainer(<ModelSelector nodeType="ai-text" onSelect={onSelect} groups={[]} {...props} />, root, null);
  });
}
async function open() {
  nodes(container).filter((item) => item.type === 'div').forEach((item) => Object.assign(item, { querySelector: () => null }));
  await act(async () => {
    (trigger().props.onClick as (event: unknown) => void)({ currentTarget: { closest: () => null }, stopPropagation: vi.fn() });
  });
}
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('window', Object.assign(new EventTarget(), { location: { search: '' }, __TAURI_INTERNALS__: {} }));
  vi.stubGlobal('document', Object.assign(new EventTarget(), { documentElement: { dataset: {} } }));
  vi.stubGlobal('HTMLElement', class {});
  vi.stubGlobal('requestAnimationFrame', vi.fn());
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  bridge.invoke.mockResolvedValue(provider);
  container = node('root');
  root = renderer.createRoot(container);
});
afterEach(async () => {
  await act(async () => { renderer.updateContainer(null, root, null); });
  vi.unstubAllGlobals();
});

describe('业务文本模型菜单', () => {
  it('首次展开读取一次公开目录，选择动态模型后保留普通偏好', async () => {
    await render();
    expect(bridge.invoke).not.toHaveBeenCalled();
    await open();
    expect(group()?.items.map((item) => item.label)).toEqual([modelName, 'Test B', 'Test C']);
    expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith('codex_runtime_status');
    await act(async () => { menu().onChange(group()!.items[0].value); });
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      value: ref('a', 'low'), provider: CODEX_EXTERNAL_PROVIDER_ID, inputModalities: ['text'],
    }));
    expect(saveModelPreference).not.toHaveBeenCalled();
    await open();
    expect(bridge.invoke).toHaveBeenCalledTimes(1);
    if (process.env.CODEX_TEXT_UI_NONCE) console.info('Codex menu', group()!.items[0].label);
  });

  it.each(['source-text', 'ai-markdown', 'ai-shotlist'] as const)('%s 切模型保留合法档位，否则使用目标默认值', async (nodeType) => {
    await render({ nodeType, selectedModel: ref('a', 'deep_2') });
    await open();
    expect(trigger().props.title).toContain(modelName);
    expect(group()?.items.map((item) => item.value)).toEqual([ref('a', 'deep_2'), ref('b', 'deep_2'), ref('c', 'low')]);
    const efforts = menu().groups.find((entry) => entry.label.includes('思考强度'));
    expect(efforts?.items.map((item) => item.value)).toEqual([ref('a', 'low'), ref('a', 'deep_2')]);
    await act(async () => { menu().onChange(efforts!.items[0].value); });
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ value: ref('a', 'low') }));
    expect(saveModelPreference).not.toHaveBeenCalled();
  });

  it('独立工作台只用主窗快照，旧身份不显示摘要也不能选中', async () => {
    window.location.search = '?view=script-workbench';
    const onRefreshCodexCatalog = vi.fn();
    const props = { configuredGroupsOverride: [], onRefreshCodexCatalog, selectedModel: ref('a', 'low') };
    await render({ ...props, codexCatalog: [] });
    await open();
    expect(onRefreshCodexCatalog).toHaveBeenCalledWith(false);
    expect(group()?.disabled).toBe(true);
    await render({ ...props, codexCatalog: [{ ...provider, executionFingerprint: 'b'.repeat(64) }] });
    expect(group()?.disabled).toBeFalsy();
    expect(trigger().props.title).not.toContain(fingerprint);
    await act(async () => { menu().onChange(props.selectedModel); });
    expect(onSelect).not.toHaveBeenCalled();
    expect(bridge.invoke).not.toHaveBeenCalled();
  });

  it('独立窗刷新失败保留有效目录，可手动重试，不落本地查询', async () => {
    window.location.search = '?view=script-workbench';
    const onRefreshCodexCatalog = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(undefined);
    await render({ codexCatalog: [provider], selectedModel: ref('b', 'high'), onRefreshCodexCatalog });
    await open();
    expect(onRefreshCodexCatalog).not.toHaveBeenCalled();
    const refresh = async () => {
      const button = menu().children as ReactElement<{ onClick: (event: { stopPropagation: () => void }) => void }>;
      await act(async () => { button.props.onClick({ stopPropagation: vi.fn() }); });
    };
    await refresh();
    expect(onRefreshCodexCatalog).toHaveBeenCalledExactlyOnceWith(true);
    expect(group()?.description).toContain('刷新失败');
    expect(group()?.disabled).toBe(false);
    await refresh();
    expect(group()?.description).toBe('Codex 仅支持文字输入');
    expect(bridge.invoke).not.toHaveBeenCalled();
  });

  it('快捷操作优先沿用节点绑定，按项目默认选择 Codex，不串到图片或其他项目', () => {
    const previous = useAppStore.getState();
    const model = ref('a', 'deep_2');
    const project = { id: 'p', settings: { defaultModels: { text: model } } } as CanvasProject;
    try {
      useAppStore.setState({ currentProjectId: project.id, projects: [project] });
      expect(resolveEffectiveModel('ai-text')).toEqual({ model, provider: CODEX_EXTERNAL_PROVIDER_ID });
      expect(resolveEffectiveModel('ai-shotlist')).toEqual({ model, provider: CODEX_EXTERNAL_PROVIDER_ID });
      expect(resolveEffectiveModel('ai-image')?.provider).not.toBe(CODEX_EXTERNAL_PROVIDER_ID);
      const explicit = { model: 'ordinary/model', provider: 'ordinary' };
      expect(resolveEffectiveModel('ai-text', { ...explicit, type: 'ai-text', label: 'text' })).toEqual(explicit);
      useAppStore.setState({ currentProjectId: 'other' });
      expect(resolveEffectiveModel('ai-text')?.provider).not.toBe(CODEX_EXTERNAL_PROVIDER_ID);
    } finally {
      useAppStore.setState(previous, true);
    }
  });

  it('项目默认文本可单独选择档位，视觉与媒体选项不混入 Codex', async () => {
    await getExternalAgentStatus();
    const project = { id: 'p', name: 'Test', settings: {} } as CanvasProject;
    await act(async () => {
      renderer.updateContainer(<ProjectSettingsPopover isOpen project={project} anchorRef={{ current: null }} onClose={vi.fn()} />, root, null);
    });
    type Field = { 'aria-label'?: string; value?: string; options?: SelectOptions; onChange: (value: string) => void };
    const fields = () => nodes(container).flatMap((entry) => entry.props['data-select'] ? [entry.props['data-select'] as Field] : []);
    const models = fields().flatMap((field) => field.options?.filter((item): item is SelectOptionGroup =>
      'options' in item && String(item.label).includes('Codex')).map((item) => ({ field, item })) ?? []);
    expect(models).toHaveLength(1);
    expect(models[0].item.options[0].value).toBe(ref('a', 'low'));
    await act(async () => { models[0].field.onChange(ref('a', 'low')); });
    const effort = () => fields().find((field) => field['aria-label'] === '思考强度');
    expect(effort()?.options).toHaveLength(2);
    await act(async () => { effort()!.onChange(ref('a', 'deep_2')); });
    expect(effort()?.value).toBe(ref('a', 'deep_2'));
  });

  it('图片和宿主已接管的助手不注入业务分组', async () => {
    await render({ nodeType: 'ai-image' });
    await open();
    expect(group()).toBeUndefined();
    await render({ configuredGroupsOverride: [] });
    expect(group()).toBeUndefined();
    expect(bridge.invoke).not.toHaveBeenCalled();
  });
});
