import { act, type ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExternalAgentDescriptor } from '../../src/types/externalAgent';
import { CODEX_EXTERNAL_CAPABILITIES } from '../../src/services/chat/externalAgents/externalAgentRegistry';
import ChatInput from '../../src/components/chat/ChatInput';
import { createHostRenderer, node, nodes, text, type HostNode } from './reactHostRenderer';

vi.mock('@iconify/react', () => ({ Icon: () => null }));
vi.mock('../../src/services/performanceModeRuntime', async (original) => ({
  ...await original<typeof import('../../src/services/performanceModeRuntime')>(), getPerformanceModeEnabled: () => true,
}));
// 宿主渲染器保留真实 ChatInput 与 Select，只替代需要 contenteditable DOM 的输入区。
vi.mock('../../src/components/chat/ChatComposerEditor', () => ({
  getChatComposerNodeIds: () => [],
  default: ({ onSubmit }: { onSubmit: () => void }) => <button data-keyboard-submit onClick={onSubmit} />,
}));

const renderer = createHostRenderer();
let container: HostNode;
let root: ReturnType<typeof renderer.createRoot>;
const onCodexChange = vi.fn();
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
const selects = () => nodes(container).filter((item) => item.type === 'select');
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
      appearanceMode="light" onAssistantModelChange={vi.fn()} mediaModelOptions={[]} mediaModelAvailability={{}}
      mediaModels={[]} inputValue="describe this scene" onInputChange={vi.fn()} onSend={onSend} {...overrides} />, root, null);
  });
}
async function change(index: number, value: string) {
  const select = selects()[index];
  expect(select).toBeDefined();
  expect(select.props.disabled).toBeFalsy();
  await act(async () => { (select.props.onChange as (event: { target: { value: string } }) => void)({ target: { value } }); });
}
async function keyboardSubmit() {
  const editor = nodes(container).find((item) => item.props['data-keyboard-submit']);
  await act(async () => { (editor!.props.onClick as () => void)(); });
}
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', Object.assign(new EventTarget(), { documentElement: { dataset: {} } }));
  container = node('root');
  root = renderer.createRoot(container);
});
afterEach(async () => {
  await act(async () => { renderer.updateContainer(null, root, null); });
  vi.unstubAllGlobals();
});

describe('Codex 模型与思考强度', () => {
  it('旧选择显示当前默认值，保留动态目录的顺序与新档位', async () => {
    await render();
    expect(selects()).toHaveLength(2);
    const [models, efforts] = selects();
    expect(text(models.children[0])).toContain(modelName);
    if (modelName.startsWith('PICKER_')) process.stdout.write(`Codex option rendered: ${text(models.children[0])}\n`);
    expect(text(models.children[0])).toContain('默认');
    expect(efforts.props.value).toBe('low');
    expect(efforts.children.map((option) => option.props.value)).toEqual(levels);
    expect(text(efforts)).toMatch(/低.*中.*高.*超高.*Max.*Ultra.*Persistent.*deep_2/u);
    expect(text(efforts.children[0])).toContain('默认');
    expect(onCodexChange).not.toHaveBeenCalled();
    await keyboardSubmit();
    expect(onSend).toHaveBeenCalledOnce();
    await change(1, 'deep_2');
    expect(onCodexChange).toHaveBeenCalledWith({ ...selection, effort: 'deep_2' });
  });

  it.each([[undefined, 'low'], ['low', 'low'], ['ultra', 'high']])('从 %s 切换模型后使用 %s', async (effort, expected) => {
    await render({ executionSelection: { ...selection, effort } });
    await change(0, 'sol');
    expect(onCodexChange).toHaveBeenCalledWith({ ...selection, modelId: 'sol', effort: expected });
    expect(onSend).not.toHaveBeenCalled();
  });

  it('旧身份下的档位不会传给新账号，用户必须重新选择模型', async () => {
    await render({ executionSelection: { ...selection, effort: 'ultra', executionFingerprint: 'b'.repeat(64) } });
    expect(button('发送消息').props.disabled).toBe(true);
    await change(0, 'astra');
    expect(onCodexChange).toHaveBeenCalledWith({ ...selection, effort: 'low' });
  });

  it('目录未指定默认档时不代选第一档，旧会话可按模型自身默认发送', async () => {
    await render({ codexProvider: { ...provider, models: [
      { ...provider.models[0], defaultReasoningEffort: undefined },
    ] } });
    expect(selects()[1].props.value).toBe('');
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
    await change(1, 'high');
    expect(onCodexChange).toHaveBeenCalledWith({ ...selection, effort: 'high' });
  });

  it('运行中锁定两个选择器和刷新，仍可将同一配置的消息排队', async () => {
    await render({ hasActiveTask: true });
    expect(selects().map((control) => control.props.disabled)).toEqual([true, true]);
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
    expect(onRefreshCodex).toHaveBeenCalledOnce();
  });
});
