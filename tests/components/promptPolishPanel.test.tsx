/**
 * promptPolishPanel — 回归测试：提示词润色面板。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import type { PromptPolishOptions, PromptPolishPreferences } from '../../src/services/promptPolishService';

const driver = vi.hoisted(() => ({
  index: 0, slots: [] as unknown[],
  cleanup: undefined as (() => void) | undefined,
  run: vi.fn(), cancel: vi.fn(), apply: vi.fn(), undo: vi.fn(),
  updateConfig: vi.fn(), updateNodeData: vi.fn(), showToast: vi.fn(),
  state: {
    activeNodeId: 'video-a', currentProjectId: 'project-a',
    config: { assistantModelId: 'text-default', generalModels: [{ id: 'text-default', category: 'text' }] },
    nodes: [{ id: 'video-a', data: { type: 'ai-video', model: 'general/video', provider: 'general', prompt: '原始提示词' } }],
    userSkills: [{ id: 'video-prompt', name: 'VIDEO PROMPT' }],
    agentPackageSkills: [], subAgentProfiles: [], agentPackages: [],
  },
}));

// Match the repository's component interaction tests without adding a DOM runtime.
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useId: () => 'prompt-polish',
  useEffect: () => {},
  useLayoutEffect: (effect: () => void | (() => void)) => { driver.cleanup = effect() || undefined; },
  useRef: <T,>(initial: T) => {
    const index = driver.index++;
    return driver.slots[index] ?? (driver.slots[index] = { current: initial });
  },
  useState: <T,>(initial: T | (() => T)) => {
    const index = driver.index++;
    if (!(index in driver.slots)) driver.slots[index] = typeof initial === 'function' ? (initial as () => T)() : initial;
    return [driver.slots[index], (next: T) => { driver.slots[index] = next; }];
  },
}));
vi.mock('../../src/store/useAppStore', () => ({
  useAppStore: Object.assign((selector: (state: unknown) => unknown) => selector(driver.state), {
    getState: () => ({
      ...driver.state, updateConfig: driver.updateConfig, updateNodeData: driver.updateNodeData, showToast: driver.showToast,
    }),
  }),
}));
vi.mock('../../src/services/promptPolishService', () => ({
  createPromptPolishSession: vi.fn(() => ({
    original: '原始提示词', run: driver.run, cancel: driver.cancel, apply: driver.apply, undo: driver.undo,
  })),
  enablePromptPolishPackage: vi.fn(), isPromptPolishPackageSupported: () => true,
}));
vi.mock('../../src/services/skillPromptService', () => ({ isSkillUserInvocable: () => true }));
vi.mock('../../src/services/chat/subAgentProfileService', () => ({ mergeSubAgentProfiles: () => [] }));
vi.mock('../../src/services/ai/assistantStream', () => ({ resolveAssistantModel: () => ({ selectionId: 'text-default' }) }));
vi.mock('../../src/i18n', () => ({ useT: () => (text: string) => text }));
vi.mock('../../src/components/shared/Select', () => ({ default: 'select' }));
vi.mock('../../src/components/shared/PopupCloseButton', () => ({ default: 'close-button' }));
vi.mock('../../src/components/nodes/shared/MentionEditor', () => ({ default: 'mention-editor' }));
vi.mock('../../src/components/nodes/shared/ModelSelector', () => ({ default: 'model-selector' }));

import PromptPolishPanel, { QuickPromptPolish } from '../../src/components/nodes/shared/PromptPolishPanel';
import MentionEditor from '../../src/components/nodes/shared/MentionEditor';
import ModelSelector from '../../src/components/nodes/shared/ModelSelector';
import { createPromptPolishSession } from '../../src/services/promptPolishService';

interface Element { type: unknown; props: Record<string, unknown> & { children?: unknown } }
function elements(tree: unknown): Element[] {
  if (Array.isArray(tree)) return tree.flatMap(elements);
  if (!tree || typeof tree !== 'object' || !('props' in tree)) return [];
  const element = tree as Element;
  return [element, ...elements(element.props.children)];
}
function render(props?: Pick<ComponentProps<typeof PromptPolishPanel>, 'preferences' | 'onRemember'>) {
  driver.index = 0;
  return elements(PromptPolishPanel({ nodeId: 'video-a', onClose: vi.fn(), ...props }));
}
function editor(tree: Element[]) {
  return tree.find((element) => element.type === MentionEditor)!.props as unknown as ComponentProps<typeof MentionEditor>;
}
function model(tree: Element[]) {
  return tree.find((element) => element.type === ModelSelector)!.props as unknown as ComponentProps<typeof ModelSelector>;
}
function button(tree: Element[], label: string) {
  return tree.find((element) => element.type === 'button' && element.props.children === label)!.props;
}

beforeEach(() => {
  driver.index = 0;
  driver.slots = [];
  driver.cleanup = undefined;
  driver.state.activeNodeId = 'video-a';
  driver.state.currentProjectId = 'project-a';
  vi.clearAllMocks();
  driver.run.mockReset().mockResolvedValue('润色结果');
});

describe('提示词润色面板', () => {
  it('将独立选择的文本模型和完整 @ 引用要求传给润色会话，保留配置及节点模型', async () => {
    const before = structuredClone(driver.state);
    let tree = render();
    expect(model(tree).nodeType).toBe('ai-text');
    expect(model(tree).selectedModel).toBe('general/text-default');
    expect(model(tree).persistPreference).toBe(false);
    expect(editor(tree).nodeId).toBe('video-a');
    expect(editor(tree).portalDropdown).toBe(true);
    expect(editor(tree).selectedWorkflowId).toBeUndefined();

    const instruction = '参考 @{image-a:角色图} 与 @drama{hero:主角}，保留动作和构图';
    editor(tree).onChange(instruction);
    model(tree).onSelect({ value: 'general/polish-text', label: '润色文本', provider: 'general', nodeTypes: ['ai-text'] });
    tree = render();
    expect(model(tree).selectedModel).toBe('general/polish-text');
    expect(editor(tree).value).toBe(instruction);
    (button(tree, '开始润色').onClick as () => void)();

    expect(createPromptPolishSession).toHaveBeenCalledExactlyOnceWith('video-a');
    expect(driver.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      modelId: 'general/polish-text', instruction,
    }));
    expect(driver.updateConfig).not.toHaveBeenCalled();
    expect(driver.updateNodeData).not.toHaveBeenCalled();
    expect(driver.state).toEqual(before);
    await Promise.resolve();
  });

  it('润色进行中禁用要求编辑和模型选择，停止后恢复且忽略已停止会话的完成', async () => {
    let complete!: (text: string) => void;
    driver.run.mockImplementation((options: PromptPolishOptions) => new Promise<string>((resolve) => {
      complete = resolve;
      options.onPreview('尚未完成的预览');
    }));
    (button(render(), '开始润色').onClick as () => void)();
    let tree = render();
    expect(editor(tree).disabled).toBe(true);
    expect(editor(tree).canSubmit).toBe(false);
    expect(model(tree).disabled).toBe(true);
    expect(button(tree, '应用到提示词').disabled).toBe(true);

    (button(tree, '停止').onClick as () => void)();
    expect(driver.cancel).toHaveBeenCalledOnce();
    complete('过期结果');
    await Promise.resolve();
    tree = render();
    expect(editor(tree).disabled).toBe(false);
    expect(editor(tree).canSubmit).toBe(true);
    expect(model(tree).disabled).toBe(false);
    expect(button(tree, '应用到提示词').disabled).toBe(true);
  });

  it('恢复润色设置，应用后只记住已生成结果使用的设置', async () => {
    const preferences: PromptPolishPreferences = {
      instruction: '保留主体，按六段式润色',
      modelId: 'general/polish-text',
      skillId: 'video-prompt',
      preset: 'minimax-h3',
    };
    const onRemember = vi.fn();
    const props = { preferences, onRemember };
    let tree = render(props);
    expect(editor(tree).value).toBe(preferences.instruction);
    expect(model(tree).selectedModel).toBe(preferences.modelId);
    const skill = tree.find((element) => element.type === 'select' && element.props.value === preferences.skillId)!;
    expect(skill).toBeDefined();
    expect(button(tree, 'MiniMax H3')['aria-pressed']).toBe(true);

    (button(tree, '开始润色').onClick as () => void)();
    expect(driver.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(preferences));
    await Promise.resolve();
    expect(onRemember).not.toHaveBeenCalled();

    tree = render(props);
    editor(tree).onChange('下一次润色要求');
    model(tree).onSelect({ value: 'general/text-default', label: '默认文本', provider: 'general', nodeTypes: ['ai-text'] });
    (skill.props.onChange as (value: string) => void)('');
    (button(tree, 'MiniMax H3').onClick as () => void)();
    tree = render(props);
    expect(button(tree, 'MiniMax H3')['aria-pressed']).toBe(false);
    (button(tree, '应用到提示词').onClick as () => void)();

    expect(driver.apply).toHaveBeenCalledOnce();
    expect(onRemember).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(preferences));
  });
});

describe('快捷润色', () => {
  const preferences: PromptPolishPreferences = {
    instruction: '保留哈欠声', modelId: 'general/polish-text', preset: 'minimax-h3', skillId: 'video-prompt',
  };

  function renderQuick(onStart = vi.fn()) {
    driver.index = 0;
    const tree = elements(QuickPromptPolish({ projectId: 'project-a', nodeId: 'video-a', preferences, hasPrompt: true, onStart }));
    return (label: string) => tree.find((element) => element.props['aria-label'] === label)!.props.onClick as () => Promise<void>;
  }

  function holdResult() {
    let complete!: (text: string) => void;
    driver.run.mockImplementation(() => new Promise<string>((resolve) => { complete = resolve; }));
    return (text: string) => complete(text);
  }

  it('连点只请求一次，直接应用并提供撤销', async () => {
    const complete = holdResult();
    const start = renderQuick()('快速润色');
    const pending = start();
    const duplicate = start();
    expect(createPromptPolishSession).toHaveBeenCalledExactlyOnceWith('video-a');
    expect(driver.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(preferences));
    expect(driver.apply).not.toHaveBeenCalled();
    complete('六段润色结果');
    await Promise.all([pending, duplicate]);
    expect(driver.apply).toHaveBeenCalledOnce();
    await renderQuick()('撤销本次润色')();
    expect(driver.undo).toHaveBeenCalledOnce();
  });

  it.each(['停止', '关闭编辑器'])('%s 后忽略迟到的结果', async (action) => {
    const complete = holdResult();
    const pending = renderQuick()('快速润色')();
    if (action === '停止') await renderQuick()('停止快速润色')();
    else driver.cleanup?.();
    complete('迟到的结果');
    await pending;
    expect(driver.cancel).toHaveBeenCalledOnce();
    expect(driver.apply).not.toHaveBeenCalled();
  });

  it.each(['currentProjectId', 'activeNodeId'] as const)('%s 变化时旧入口不执行', async (field) => {
    const onStart = vi.fn();
    const start = renderQuick(onStart)('快速润色');
    driver.state[field] = 'different';
    await start();
    expect(onStart).not.toHaveBeenCalled();
    expect(createPromptPolishSession).not.toHaveBeenCalled();
    expect(driver.run).not.toHaveBeenCalled();
  });
});
