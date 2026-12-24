import { act, type ComponentProps, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExternalAgentDescriptor } from '../../src/types/externalAgent';
import { CODEX_EXTERNAL_CAPABILITIES } from '../../src/services/chat/externalAgents/externalAgentRegistry';
import type { ModelMenuProps } from '../../src/components/shared/ModelPicker';
import { saveModelPreference } from '../../src/services/modelPreferenceService';
import ChatInput from '../../src/components/chat/ChatInput';
import { createHostRenderer, node, nodes, text, type HostNode } from './reactHostRenderer';

vi.mock('@iconify/react', () => ({ Icon: () => null }));
vi.mock('../../src/services/performanceModeRuntime', async (original) => ({
  ...await original<typeof import('../../src/services/performanceModeRuntime')>(), getPerformanceModeEnabled: () => true,
}));
vi.mock('../../src/services/modelPreferenceService', async (original) => ({
  ...await original<typeof import('../../src/services/modelPreferenceService')>(), saveModelPreference: vi.fn(),
}));
// 测试宿主没有浮层 DOM。在原位读取真实 ModelSelector 交给 ModelMenu 的分组及回调。
vi.mock('../../src/components/shared/ModelPicker', async (original) => ({
  ...await original<typeof import('../../src/components/shared/ModelPicker')>(),
  ModelMenuPortal: ({ open, children }: { open: boolean; children?: ReactElement<ModelMenuProps> }) =>
    open ? <div data-model-menu={children?.props} /> : null,
}));
vi.mock('../../src/components/chat/ChatComposerEditor', () => ({
  getChatComposerNodeIds: () => [],
  default: ({ onSubmit }: { onSubmit: () => void }) => <button data-keyboard-submit onClick={onSubmit} />,
}));

const renderer = createHostRenderer();
let container: HostNode;
let root: ReturnType<typeof renderer.createRoot>;
const onCodexChange = vi.fn();
const onAssistantModelChange = vi.fn();
const onSend = vi.fn();
const onRefreshCodex = vi.fn();
const fingerprint = 'a'.repeat(64);
const modelName = process.env.CODEX_PICKER_TEST_ID?.match(/^PICKER_\d+_\d+$/)?.[0] ?? 'GPT-6.3-Astra';
const levels = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent', 'deep_2'];
const provider: ExternalAgentDescriptor = {
  id: 'codex-app-server', name: 'Codex', authMode: 'chatgpt', available: true, executionFingerprint: fingerprint,
  capabilities: CODEX_EXTERNAL_CAPABILITIES,
  models: [
    { id: 'astra', name: modelName, isDefault: true, reasoningEfforts: levels, defaultReasoningEffort: 'low' },
    { id: 'sol', name: 'Sol', reasoningEfforts: ['high', 'low'], defaultReasoningEffort: 'high' },
  ],
};
const selection = { kind: 'codex', modelId: 'astra', executionFingerprint: fingerprint } as const;
const assistantModelGroups: ComponentProps<typeof ChatInput>['assistantModelGroups'] = [
  { id: 'other', name: 'Other', description: '', models: [
    { provider: 'other', value: 'other/astra', label: modelName, nodeTypes: ['ai-text'] },
  ] },
];
const modelTrigger = () => {
  const found = nodes(container).filter((item) => String(item.props.className).startsWith('model-selector-trigger'));
  expect(found).toHaveLength(1);
  return found[0];
};
const effortSelect = () => {
  const found = nodes(container).filter((item) => item.type === 'select');
  expect(found).toHaveLength(1);
  return found[0];
};
const menu = () => {
  const props = nodes(container).find((item) => item.props['data-model-menu'])?.props['data-model-menu'];
  expect(props).toBeDefined();
  return props as ModelMenuProps;
};
async function openModels() {
  const trigger = modelTrigger();
  expect(trigger.props.disabled).toBeFalsy();
  nodes(container).filter((item) => item.type === 'div').forEach((item) => Object.assign(item, { querySelector: () => null }));
  await act(async () => {
    (trigger.props.onClick as (event: unknown) => void)({ currentTarget: { closest: () => null }, stopPropagation: vi.fn() });
  });
  return menu();
}
async function chooseModel(value: string) {
  const popup = await openModels();
  const group = popup.groups.find((entry) => entry.items.some((item) => item.value === value));
  expect(group).toBeDefined();
  expect(group?.disabled).toBeFalsy();
  expect(group?.items.find((item) => item.value === value)?.disabled).toBeFalsy();
  if (group && !popup.expandedGroupIds.includes(group.id)) await act(async () => { popup.onGroupToggle(group.id); });
  expect(menu().expandedGroupIds).toContain(group!.id);
  await act(async () => { menu().onChange(value); });
}
const button = (label: string) => {
  const item = nodes(container).find((entry) => entry.type === 'button' && entry.props['aria-label'] === label);
  expect(item, label).toBeDefined();
  return item!;
};
async function render(overrides: Partial<ComponentProps<typeof ChatInput>> = {}) {
  // Select 只在标签变化时查找可播放动画的真实 DOM 元素。
  nodes(container).filter((item) => item.type === 'button').forEach((item) => Object.assign(item, { querySelector: () => null }));
  await act(async () => {
    renderer.updateContainer(<ChatInput executionSelection={selection} codexProvider={provider}
      onCodexChange={onCodexChange} onRefreshCodex={onRefreshCodex}
      appearanceMode="light" onAssistantModelChange={onAssistantModelChange} assistantModelGroups={assistantModelGroups}
      mediaModelOptions={[]} mediaModelAvailability={{}}
      mediaModels={[]} inputValue="describe this scene" onInputChange={vi.fn()} onSend={onSend} {...overrides} />, root, null);
  });
}
async function changeEffort(value: string) {
  const select = effortSelect();
  expect(select.props.disabled).toBeFalsy();
  await act(async () => { (select.props.onChange as (event: { target: { value: string } }) => void)({ target: { value } }); });
}
async function keyboardSubmit() {
  const editor = nodes(container).find((item) => item.props['data-keyboard-submit']);
  await act(async () => { (editor!.props.onClick as () => void)(); });
}
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('window', Object.assign(new EventTarget(), { location: { search: '' } }));
  // 懒加载的按钮特效可能在下一条用例初始化。测试宿主视为已挂载共享样式。
  vi.stubGlobal('document', Object.assign(new EventTarget(), {
    documentElement: { dataset: {} },
    getElementById: (id: string) => id === 'metal-fx-styles' ? node('style') : null,
  }));
  container = node('root');
  root = renderer.createRoot(container);
});
afterEach(async () => {
  await act(async () => { renderer.updateContainer(null, root, null); });
  vi.unstubAllGlobals();
});

describe('Codex 模型与思考强度', () => {
  it('项目默认 Codex 使用公开名称，按钮不展示身份指纹', async () => {
    await render({ executionSelection: { kind: 'single' }, assistantModelId: `codex-app-server/astra~high~${fingerprint}` });
    expect(text(modelTrigger())).toContain(modelName);
    expect(text(modelTrigger())).not.toContain(fingerprint);
    expect(onCodexChange).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
  });

  it('首次展开时才加载目录，同名 Codex 不写普通模型或节点偏好', async () => {
    const normal = { executionSelection: { kind: 'single' }, assistantModelId: 'other/astra' } as const;
    await render({ ...normal, codexProvider: { ...provider, models: [] } });
    expect(onRefreshCodex).not.toHaveBeenCalled();
    const popup = await openModels();
    expect(popup.groups.at(-1)?.disabled).toBe(true);
    expect(onRefreshCodex).toHaveBeenCalledExactlyOnceWith(false);
    await render(normal);
    expect(menu().groups.at(-1)?.disabled).toBeFalsy();
    await act(async () => { menu().onChange('codex-app-server/astra'); });
    expect(onCodexChange).toHaveBeenCalledExactlyOnceWith({ ...selection, effort: 'low' });
    expect(onAssistantModelChange).not.toHaveBeenCalled();
    expect(saveModelPreference).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
  });

  it('已连接且有目录时打开普通菜单可立即选择 Codex，不再强刷', async () => {
    await render({ executionSelection: { kind: 'single' }, assistantModelId: 'other/astra' });
    await chooseModel('codex-app-server/astra');
    expect(onRefreshCodex).not.toHaveBeenCalled();
    expect(onCodexChange).toHaveBeenCalledExactlyOnceWith({ ...selection, effort: 'low' });
    expect(onAssistantModelChange).not.toHaveBeenCalled();
    expect(saveModelPreference).not.toHaveBeenCalled();
  });

  it('打开正在加载的空目录不叠加请求，失败后提示重新打开菜单', async () => {
    const normal = { executionSelection: { kind: 'single' as const }, codexProvider: { ...provider, models: [] } };
    await render({ ...normal, codexRefreshing: true });
    expect((await openModels()).groups.at(-1)?.disabled).toBe(true);
    expect(onRefreshCodex).not.toHaveBeenCalled();
    await render({ ...normal, codexRefreshFailed: true });
    expect(menu().groups.at(-1)?.description).toContain('重新打开菜单');
    expect(menu().groups.at(-1)?.disabled).toBe(true);
    expect(onSend).not.toHaveBeenCalled();
  });

  it('从 Codex 选择同名普通模型走原有默认模型和节点偏好路径', async () => {
    await render();
    await chooseModel('other/astra');
    expect(onAssistantModelChange).toHaveBeenCalledExactlyOnceWith('other/astra');
    expect(saveModelPreference).toHaveBeenCalledExactlyOnceWith('ai-text', 'other/astra');
    expect(onSend).not.toHaveBeenCalled();
  });

  it.each([['conv-one', 'high'], ['conv-two', 'low']])('切回普通模型后仅在原会话沿用高档，%s 使用 %s', async (codexConversationId, effort) => {
    await render({ codexConversationId: 'conv-one', executionSelection: { ...selection, effort: 'high' } });
    await chooseModel('other/astra');
    expect(onAssistantModelChange).toHaveBeenCalledExactlyOnceWith('other/astra');
    await render({ codexConversationId, executionSelection: { kind: 'single' }, assistantModelId: 'other/astra' });
    await chooseModel('codex-app-server/astra');
    expect(onCodexChange).toHaveBeenCalledExactlyOnceWith({ ...selection, effort });
    expect(onSend).not.toHaveBeenCalled();
  });

  it('未连接的 Codex 有连接提示，普通模型仍可选', async () => {
    await render({ executionSelection: { kind: 'single' }, assistantModelId: 'other/astra', codexProvider: undefined });
    const popup = await openModels();
    expect(popup.value).toBe('other/astra');
    expect(onRefreshCodex).toHaveBeenCalledOnce();
    const codex = popup.groups.find((group) => group.id === 'codex-app-server');
    expect(codex?.items.length).toBeGreaterThan(0);
    expect([codex?.description, codex?.disabledReason, codex?.items.map((item) => item.label)].join(' ')).toMatch(/连接|外部 Agent/);
    await act(async () => { popup.onChange('other/astra'); });
    expect(onAssistantModelChange).toHaveBeenCalledWith('other/astra');
    expect(onCodexChange).not.toHaveBeenCalled();
  });

  it('旧选择显示当前默认值，保留动态目录的顺序与新档位', async () => {
    await render();
    expect(text(modelTrigger())).toContain(modelName);
    const efforts = effortSelect();
    const popup = await openModels();
    expect(popup.groups.map((group) => group.id)).toEqual(['other', 'codex-app-server']);
    expect(popup.value).toBe('codex-app-server/astra');
    expect(onRefreshCodex).not.toHaveBeenCalled();
    const codex = popup.groups[1];
    expect(codex.label).toBe('Codex');
    expect(codex.items.map((item) => item.value)).toEqual(['codex-app-server/astra', 'codex-app-server/sol']);
    const first = codex.items[0];
    expect(first.label).toContain(modelName);
    expect([first.label, first.description].join(' ')).toContain('默认');
    if (modelName.startsWith('PICKER_')) process.stdout.write(`Codex option rendered: ${first.label}\n`);
    expect(efforts.props.value).toBe('low');
    expect(efforts.children.map((option) => option.props.value)).toEqual(levels);
    expect(text(efforts)).toMatch(/低.*中.*高.*超高.*Max.*Ultra.*Persistent.*deep_2/u);
    expect(text(efforts.children[0])).toContain('默认');
    expect(onCodexChange).not.toHaveBeenCalled();
    await keyboardSubmit();
    expect(onSend).toHaveBeenCalledOnce();
    await changeEffort('deep_2');
    expect(onCodexChange).toHaveBeenCalledWith({ ...selection, effort: 'deep_2' });
  });

  it.each([[undefined, 'low'], ['low', 'low'], ['ultra', 'high']])('从 %s 切换模型后使用 %s', async (effort, expected) => {
    await render({ executionSelection: { ...selection, effort } });
    await chooseModel('codex-app-server/sol');
    expect(onCodexChange).toHaveBeenCalledWith({ ...selection, modelId: 'sol', effort: expected });
    expect(onSend).not.toHaveBeenCalled();
  });

  it('旧身份下的档位不会传给新账号，用户必须重新选择模型', async () => {
    await render({ executionSelection: { ...selection, effort: 'ultra', executionFingerprint: 'b'.repeat(64) } });
    expect(button('发送消息').props.disabled).toBe(true);
    await chooseModel('codex-app-server/astra');
    expect(onCodexChange).toHaveBeenCalledWith({ ...selection, effort: 'low' });
  });

  it('目录未指定默认档时不代选第一档，旧会话可按模型自身默认发送', async () => {
    await render({ codexProvider: { ...provider, models: [
      { ...provider.models[0], defaultReasoningEffort: undefined },
    ] } });
    expect(effortSelect().props.value).toBe('');
    expect(button('发送消息').props.disabled).toBeFalsy();
    await keyboardSubmit();
    expect(onSend).toHaveBeenCalledOnce();
    expect(onCodexChange).not.toHaveBeenCalled();
  });

  it('刷新后档位失效会拦截按钮及快捷发送，允许显式重新选择', async () => {
    const current = { ...selection, effort: 'ultra' };
    await render({ executionSelection: current });
    await render({ executionSelection: current, codexProvider: { ...provider, models: [
      { ...provider.models[0], reasoningEfforts: ['low', 'high'] },
    ] } });
    expect(button('发送消息').props.disabled).toBe(true);
    await keyboardSubmit();
    expect(onSend).not.toHaveBeenCalled();
    expect(onCodexChange).not.toHaveBeenCalled();
    await changeEffort('high');
    expect(onCodexChange).toHaveBeenCalledWith({ ...selection, effort: 'high' });
  });

  it('运行中锁定两个选择器和刷新，仍可将同一配置的消息排队', async () => {
    await render({ hasActiveTask: true });
    expect(modelTrigger().props.disabled).toBe(true);
    expect(effortSelect().props.disabled).toBe(true);
    expect(button('刷新 Codex 模型').props.disabled).toBe(true);
    expect(button('将消息加入队列').props.disabled).toBeFalsy();
  });

  it('刷新时反馈加载状态，失败用缓存继续，空目录不可发送', async () => {
    await render({ codexRefreshing: true });
    expect(text(container)).toContain('正在刷新 Codex 模型');
    expect(button('刷新 Codex 模型').props.disabled).toBe(true);
    expect(button('发送消息').props.disabled).toBe(true);
    const cached = { ...provider, modelCatalogError: 'private-host-error' };
    await render({ codexProvider: cached });
    expect(text(container)).toContain('正在使用上次的模型列表');
    expect(text(container)).not.toContain('private-host-error');
    expect(button('发送消息').props.disabled).toBeFalsy();
    await render({ codexProvider: { ...cached, available: false, models: [] } });
    expect(text(container)).toContain('模型列表刷新失败');
    expect(button('发送消息').props.disabled).toBe(true);
    await keyboardSubmit();
    expect(onSend).not.toHaveBeenCalled();
    const refresh = button('刷新 Codex 模型');
    expect(refresh.props.disabled).toBeFalsy();
    await act(async () => { (refresh.props.onClick as () => void)(); });
    expect(onRefreshCodex).toHaveBeenCalledExactlyOnceWith(true);
  });
});
