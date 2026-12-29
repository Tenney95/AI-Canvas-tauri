/**
 * modelSelectorWorkflows — 回归测试：模型选择器工作流可用性。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPortal } from 'react-dom';
import type { BaseNodeData, ModelGroup, NodeType, WorkflowDefinition } from '../../src/types';
import { createWorkflowApiDraft } from '../../src/services/workflowApi/workflowApiDefinition';
import { getGenerationNodeType, resolveGenerationNodeData } from '../../src/utils/nodeGeneration';
import { ModelMenu, type ModelMenuProps } from '../../src/components/shared/ModelPicker';

interface Element { type?: unknown; props: Record<string, unknown> & { children?: unknown } }
const driver = vi.hoisted(() => ({
  states: [] as unknown[], stateIndex: 0, effectIndex: 0,
  effects: [] as Array<{ deps: readonly unknown[]; cleanup?: () => void }>,
  pending: [] as Array<() => void>,
  probe: vi.fn(), editor: vi.fn(), toast: vi.fn(), resolveUrl: vi.fn(), openSettings: vi.fn(),
  config: { providers: {}, comfyUIUrl: 'http://localhost:8188', comfyServers: [{ id: 'remote', name: '远程', url: 'https://comfy.example.com' }] },
}));
vi.mock('react', async () => ({
  ...await vi.importActual<typeof import('react')>('react'),
  useId: () => 'test-model-menu',
  useSyncExternalStore: <T,>(_subscribe: unknown, getSnapshot: () => T) => getSnapshot(),
  useMemo: <T,>(fn: () => T) => fn(),
  useCallback: <T,>(fn: T) => fn,
  useRef: <T,>(initial: T) => ({ current: initial }),
  useLayoutEffect: () => {},
  useState: <T,>(initial: T | (() => T)) => {
    const index = driver.stateIndex++;
    if (!(index in driver.states)) driver.states[index] = typeof initial === 'function' ? (initial as () => T)() : initial;
    return [driver.states[index], (next: T | ((value: T) => T)) => {
      driver.states[index] = typeof next === 'function' ? (next as (value: T) => T)(driver.states[index] as T) : next;
    }];
  },
  useEffect: (effect: () => void | (() => void), deps: readonly unknown[]) => {
    const index = driver.effectIndex++;
    const previous = driver.effects[index];
    if (previous && deps.every((dep, i) => Object.is(dep, previous.deps[i]))) return;
    driver.pending.push(() => {
      previous?.cleanup?.();
      driver.effects[index] = { deps, cleanup: effect() ?? undefined };
    });
  },
}));
vi.mock('../../src/store/useAppStore', () => ({ useAppStore: Object.assign(
  (select: (state: unknown) => unknown) => select({ config: driver.config }),
  { getState: () => ({ showToast: driver.toast, setSettingsOpen: driver.openSettings }) },
) }));
vi.mock('../../src/i18n', () => ({ useT: () => (text: string) => text }));
vi.mock('../../src/services/comfyWorkflow/comfyServers', () => ({
  probeComfyServer: driver.probe, comfyBaseUrlFor: driver.resolveUrl, DEFAULT_COMFY_URL: 'http://127.0.0.1:8188',
}));
vi.mock('../../src/services/comfyUIWindowService', () => ({ openComfyUIWorkflowEditor: driver.editor }));
vi.mock('../../src/services/ai/modelCatalog', async (original) => ({
  ...await original<typeof import('../../src/services/ai/modelCatalog')>(),
  defaultModelGroups: [], getConfiguredModelGroups: () => [], getGeneralModelGroups: () => [],
}));
vi.mock('../../src/components/shared/ProviderBadge', () => ({ default: 'badge' }));
vi.mock('react-dom', () => ({ createPortal: vi.fn((children: unknown) => children) }));
import ModelSelector from '../../src/components/nodes/shared/ModelSelector';

function all(tree: unknown): Element[] {
  if (Array.isArray(tree)) return tree.flatMap(all);
  if (!tree || typeof tree !== 'object' || !('props' in tree)) return [];
  const element = tree as Element;
  return [element, ...all(element.props.children)];
}
function click(element: Element, currentTarget: { closest: () => unknown } = { closest: () => null }) {
  (element.props.onClick as (event: unknown) => void)({ stopPropagation: vi.fn(), currentTarget });
}
function workflow(id: string, extra: Partial<WorkflowDefinition> = {}): WorkflowDefinition {
  return { id, name: id, category: 'ai-image', fileName: `${id}.json`, fileContent: '{}', createdAt: 0, updatedAt: 0, ...extra };
}
const select = vi.fn();
const apiConnection = { name: '工作流 API', catalogId: 'workflow-api', apiKey: '', baseUrl: 'https://workflow.example.com' };
function apiWorkflow(id: string, connectionId: string, outputKind: 'image' | 'video' = 'image') {
  const draft = createWorkflowApiDraft(outputKind === 'video' ? 'autodl' : 'blank');
  return workflow(id, { category: `ai-${outputKind}`, name: draft.name, fileName: '', fileContent: '', adapterType: 'workflow-api',
    workflowApi: { ...draft.manifest, outputKind, connectionId } });
}
function render(workflows: WorkflowDefinition[], selectedWorkflowId?: string, workflowEditorTarget?: HTMLElement | null, nodeType: NodeType = 'ai-image') {
  driver.stateIndex = 0;
  driver.effectIndex = 0;
  const tree = ModelSelector({ nodeType, workflows, selectedWorkflowId, workflowEditorTarget, onSelect: vi.fn(), onWorkflowSelect: select });
  driver.pending.splice(0).forEach((effect) => effect());
  return all(tree);
}
function menu(elements: Element[]) { return elements.find((element) => element.type === ModelMenu)?.props as unknown as ModelMenuProps | undefined; }
function group(elements: Element[]) { return menu(elements)?.groups.find((entry) => entry.id === '__workflows'); }
function items(elements: Element[]) { return group(elements)?.items ?? []; }
function open(workflows: WorkflowDefinition[]) {
  click(render(workflows).find((element) => String(element.props.className).startsWith('model-selector-trigger'))!);
  return render(workflows);
}

it('ties the open model menu to its glass trigger and releases the link on close', () => {
  const trigger = (nodes: Element[]) => nodes.find(node => node.props['aria-haspopup'] === 'menu')!;
  const opened = open([]);
  const button = trigger(opened);
  expect(button.props['aria-controls']).toBe('test-model-menu');
  expect(button.props['data-liquid-select']).toBe(button.props['aria-controls']);
  expect(opened.some(node => node.props.open && node.props.id === button.props['aria-controls'])).toBe(true);
  click(button);
  expect(trigger(render([])).props['aria-controls']).toBeUndefined();
});

it.each([true, false])('旧媒体节点不显示已经取消勾选的相近型号，分类隐藏 %s', async (hidden) => {
  const { getConfiguredModelGroups } = await vi.importActual<typeof import('../../src/services/ai/modelCatalog')>('../../src/services/ai/modelCatalog');
  const catalogModels = ['gpt-image-2', 'gptimage-2'].map((id) => ({ id, name: id, category: 'image', provider: 'apimart' }));
  driver.config.providers = { apimart: { name: 'APIMart', apiKey: 'fixture', catalogModels,
    selectedModels: [catalogModels[1]], visibleModelCategories: hidden ? [] : ['image'] } };
  // 本文件的工作流桩返回空菜单。可见分类使用真实目录，隐藏分类由按钮自行解析已选名称。
  const configuredGroupsOverride = hidden ? undefined : getConfiguredModelGroups(driver.config, 'ai-image');
  const title = (selectedModel: string) => {
    driver.stateIndex = 0;
    driver.effectIndex = 0;
    const items = all(ModelSelector({ nodeType: 'ai-image', appearance: 'pill', configuredGroupsOverride,
      selectedModel, selectedProvider: 'apimart', onSelect: vi.fn() }));
    return items.find((el) => String(el.props.className).startsWith('model-selector-trigger'))?.props.title;
  };
  expect(title('apimart/gpt-image-2')).toBe('选择模型');
  expect(title('apimart/gptimage-2')).toBe('gptimage-2');
});

it('节点保留隐藏分类的已选名称，菜单和独立窗口不补回该项', () => {
  driver.config.providers = { apimart: {
    name: 'APIMart', apiKey: 'fixture', visibleModelCategories: [],
    selectedModels: [{ id: 'saved', name: '仅显示名称', category: 'image' }],
  } };
  const renderHidden = (override?: ModelGroup[]) => {
    driver.stateIndex = 0;
    driver.effectIndex = 0;
    return all(ModelSelector({ nodeType: 'ai-image', configuredGroupsOverride: override, appearance: 'pill',
      selectedModel: 'apimart/saved', selectedProvider: 'apimart', onSelect: vi.fn() }));
  };
  const trigger = (items: Element[]) => items.find((element) => String(element.props.className).startsWith('model-selector-trigger'))!;
  const button = trigger(renderHidden());
  expect(button.props.title).toBe('仅显示名称');
  click(button);
  expect(menu(renderHidden())?.groups.some(({ id }) => id === 'apimart')).toBe(false);
  expect(trigger(renderHidden([])).props.title).toBe('选择模型');
});

it('uses the Metaso provider badge for the node list and the selected metallic pill', () => {
  const groups: ModelGroup[] = [{ id: 'metaso', name: 'MetaSo', description: '', models: [
    { value: 'general/metaso-happywan', label: 'HappyWan', provider: 'general', nodeTypes: ['ai-video'] },
  ] }];
  const renderMetaso = () => {
    driver.stateIndex = 0;
    driver.effectIndex = 0;
    return all(ModelSelector({ nodeType: 'ai-video', configuredGroupsOverride: groups, appearance: 'pill',
      selectedModel: 'general/metaso-happywan', selectedProvider: 'general', theme: 'light', onSelect: vi.fn() }));
  };
  const pill = renderMetaso();
  expect(pill.find(({ type }) => type === 'badge')?.props).toMatchObject({ providerId: 'metaso', appearance: 'metal', theme: 'light' });
  click(pill.find((element) => String(element.props.className).startsWith('model-selector-trigger'))!);
  const group = menu(renderMetaso())?.groups.find(({ id }) => id === 'metaso');
  expect((group?.icon as Element | undefined)?.props).toMatchObject({ providerId: 'metaso', appearance: 'default', size: 'small' });
});

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
  driver.states = []; driver.effects = []; driver.pending = [];
  driver.probe.mockReset().mockResolvedValue(false);
  driver.openSettings.mockReset();
  driver.config.providers = {};
  driver.editor.mockReset().mockResolvedValue({ missingNodeClasses: [] });
  driver.resolveUrl.mockReset().mockReturnValue('https://comfy.example.com');
  driver.config.comfyServers = [{ id: 'remote', name: '远程', url: 'https://comfy.example.com' }];
  vi.stubGlobal('window', { location: { search: '' }, getComputedStyle: (element: { style: object }) => element.style,
    addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal('document', { body: {}, addEventListener: vi.fn(), removeEventListener: vi.fn() });
});
afterEach(() => {
  driver.effects.forEach((effect) => effect.cleanup?.());
  vi.useRealTimers();
});

describe('模型选择器工作流可用性', () => {
  it('空画布目录可打开 API Key 设置，随后收起菜单', () => {
    const picker = menu(open([]));
    expect(picker?.emptyText).toBe('尚未添加模型连接。');
    picker!.emptyAction!.onClick();
    expect(driver.openSettings).toHaveBeenCalledExactlyOnceWith(true, 'api');
    expect(menu(render([]))).toBeUndefined();
  });

  it('独立窗口只指引到主窗口，不能从空快照推断没有连接', () => {
    vi.stubGlobal('window', { ...window, location: { search: '?view=chat' } });
    const picker = menu(open([]));
    expect(picker?.emptyText).toContain('请前往主窗口');
    expect(picker?.emptyText).not.toContain('尚未添加模型连接');
    expect(picker?.emptyAction).toBeUndefined();
  });

  it('设置窗口会被当前弹窗遮住时，保留编辑并提示先关闭弹窗', () => {
    const trigger = render([]).find((element) => String(element.props.className).startsWith('model-selector-trigger'))!;
    click(trigger, { closest: () => ({ style: { zIndex: 'auto' }, parentElement: { style: { zIndex: '390' } } }) });
    const picker = menu(render([]));
    expect(picker?.emptyText).toContain('关闭当前弹窗后');
    expect(picker?.emptyAction).toBeUndefined();
  });

  it('区分工作流探测中和服务不可用，后者可以打开 ComfyUI 设置', async () => {
    const flows = [workflow('local')];
    const pending = menu(open(flows));
    expect(pending?.emptyText).toBe('正在检查 ComfyUI 工作流连接…');
    expect(pending?.emptyAction).toBeUndefined();
    await vi.advanceTimersByTimeAsync(0);
    const offline = menu(render(flows));
    expect(offline?.emptyText).toContain('请检查服务器连接');
    offline!.emptyAction!.onClick();
    expect(driver.openSettings).toHaveBeenCalledExactlyOnceWith(true, 'comfyui');
  });

  it.each([undefined, ''])('未绑定或显式清空 (%s) 不把历史偏好显示为当前选择', (selectedModel) => {
    localStorage.setItem('canvas-model-prefs', JSON.stringify({ 'ai-text': 'general/preferred' }));
    const onSelect = vi.fn();
    const groups: ModelGroup[] = [{ id: 'configured', name: '已配置', description: '', models: [
      { value: 'general/preferred', provider: 'general', label: '历史模型', nodeTypes: ['ai-text'] },
    ] }];
    const draw = () => {
      driver.stateIndex = 0; driver.effectIndex = 0;
      const elements = all(ModelSelector({ nodeType: 'ai-text', selectedModel,
        configuredGroupsOverride: groups, onSelect }));
      driver.pending.splice(0).forEach((effect) => effect());
      return elements;
    };
    const elements = draw();
    expect(elements.find((element) => element.props.className === 'model-selector-label')?.props.children).toBe('选择模型');
    expect(onSelect).not.toHaveBeenCalled();
    click(elements.find((element) => String(element.props.className).startsWith('model-selector-trigger'))!);
    expect(menu(draw())?.value).toBeUndefined();
    expect(JSON.parse(localStorage.getItem('canvas-model-prefs')!)).toEqual({ 'ai-text': 'general/preferred' });
  });

  it('助手保留不兼容的已选名称，置灰并拒绝回调，仍可切换到兼容型号', () => {
    const onSelect = vi.fn();
    const groups: ModelGroup[] = [{ id: 'configured', name: '文字', description: '', models: [
      { value: 'general/node', label: '仅文本节点', provider: 'general', nodeTypes: ['ai-text'],
        description: '原始说明', assistantProtocolUnsupported: true },
      { value: 'general/chat', label: '兼容对话', provider: 'general', nodeTypes: ['ai-text'], description: '双模式' },
    ] }];
    const draw = () => {
      driver.stateIndex = 0; driver.effectIndex = 0;
      const elements = all(ModelSelector({ nodeType: 'ai-text', selectedModel: 'general/node',
        configuredGroupsOverride: groups, groupAvailability: { configured: true }, onSelect }));
      driver.pending.splice(0).forEach((effect) => effect());
      return elements;
    };
    const elements = draw();
    const trigger = elements.find((e) => e.props['aria-haspopup'] === 'menu')!;
    expect(elements.find((e) => e.props.className === 'model-selector-label')?.props.children).toBe('仅文本节点');
    expect(trigger.props.title).toContain('未声明对话兼容');
    expect(trigger.props.disabled).toBe(false);
    click(trigger);
    const picker = menu(draw())!;
    const [node, chat] = picker.groups[0].items;
    expect(node).toMatchObject({ value: 'general/node', disabled: true, description: expect.stringContaining('未声明对话兼容') });
    expect(chat.disabled).toBeFalsy();
    expect(chat.description).toBe('双模式');
    picker.onChange(node.value);
    expect(onSelect).not.toHaveBeenCalled();
    expect(localStorage.getItem('canvas-model-prefs')).toBeNull();
    picker.onChange(chat.value);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(groups[0].models[1]);
    expect(groups[0].models[0].description).toBe('原始说明');
  });

  it('显示实际绑定而非历史偏好，临时选择仍回调但不改全局偏好', () => {
    localStorage.setItem('canvas-model-prefs', JSON.stringify({ 'ai-text': 'general/old' }));
    const onSelect = vi.fn();
    const nextLabel = vi.fn(() => '临时模型');
    const groups: ModelGroup[] = [{ id: 'configured', name: '已配置', description: '', models: [
      { value: 'general/actual', provider: 'general', label: '实际模型', nodeTypes: ['ai-text'] },
      { value: 'general/next', provider: 'general', get label() { return nextLabel(); }, nodeTypes: ['ai-text'] },
    ] }];
    const draw = () => {
      driver.stateIndex = 0; driver.effectIndex = 0;
      const elements = all(ModelSelector({ nodeType: 'ai-text', selectedModel: 'general/actual',
        configuredGroupsOverride: groups, onSelect, persistPreference: false }));
      driver.pending.splice(0).forEach((effect) => effect());
      return elements;
    };
    const elements = draw();
    expect(elements.find((element) => element.props.className === 'model-selector-label')?.props.children).toBe('实际模型');
    expect(nextLabel).not.toHaveBeenCalled();
    click(elements.find((element) => String(element.props.className).startsWith('model-selector-trigger'))!);
    const picker = menu(draw())!;
    expect(picker.value).toBe('general/actual');
    expect(picker.groups[0].items[1].label).toBe('临时模型');
    picker.onChange('general/next');
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ value: 'general/next', provider: 'general' }));
    expect(JSON.parse(localStorage.getItem('canvas-model-prefs')!)).toEqual({ 'ai-text': 'general/old' });
  });

  it.each([
    ['source-text', 'ai-text'], ['source-image', 'ai-image'], ['source-video', 'ai-video'],
    ['source-audio', 'ai-audio'], ['ai-markdown', 'ai-text'],
  ] as const)('%s 沿用 %s 的模型和工作流，选中后写入公用偏好', (type, generationType) => {
    localStorage.clear();
    const selectModel = vi.fn(); const selectWorkflow = vi.fn();
    const groups: ModelGroup[] = [{ id: 'configured', name: '已配置', description: '', models:
      (['ai-text', 'ai-image', 'ai-video', 'ai-audio'] as const).map((nodeType) => ({
        value: `general/${nodeType}`, provider: 'general', label: nodeType, nodeTypes: [nodeType],
      })) }];
    const flow = workflow('cloud', { category: generationType, adapterType: 'runninghub' });
    const draw = () => {
      driver.stateIndex = 0; driver.effectIndex = 0;
      const elements = all(ModelSelector({ nodeType: type, configuredGroupsOverride: groups, workflows: [flow],
        onSelect: selectModel, onWorkflowSelect: selectWorkflow }));
      driver.pending.splice(0).forEach((effect) => effect());
      return elements;
    };
    click(draw().find((element) => String(element.props.className).startsWith('model-selector-trigger'))!);
    const picker = menu(draw())!;
    expect(picker.groups.find((item) => item.id === 'configured')?.items.map((item) => item.value)).toEqual([`general/${generationType}`]);
    expect(picker.groups.find((item) => item.id === '__workflows')?.items.map((item) => item.value)).toEqual(['workflow:cloud']);
    picker.onChange(`general/${generationType}`);
    expect(selectModel).toHaveBeenCalledWith(expect.objectContaining({ value: `general/${generationType}` }));
    expect(JSON.parse(localStorage.getItem('canvas-model-prefs')!)[generationType]).toBe(`general/${generationType}`);
    click(draw().find((element) => String(element.props.className).startsWith('model-selector-trigger'))!);
    menu(draw())!.onChange('workflow:cloud');
    expect(selectWorkflow).toHaveBeenLastCalledWith('cloud');
    expect(JSON.parse(localStorage.getItem('canvas-model-prefs')!)[generationType]).toBe('runninghubwf/cloud');
  });

  it('临时工作流选择仍回调，但不替换最近的节点模型', () => {
    localStorage.setItem('canvas-model-prefs', JSON.stringify({ 'ai-image': 'general/remembered' }));
    const flow = workflow('cloud', { adapterType: 'runninghub' });
    const draw = () => {
      driver.stateIndex = 0; driver.effectIndex = 0;
      const elements = all(ModelSelector({ nodeType: 'ai-image', workflows: [flow], onSelect: vi.fn(),
        onWorkflowSelect: select, persistPreference: false }));
      driver.pending.splice(0).forEach((effect) => effect());
      return elements;
    };
    click(draw().find((element) => String(element.props.className).startsWith('model-selector-trigger'))!);
    menu(draw())!.onChange('workflow:cloud');
    expect(select).toHaveBeenLastCalledWith('cloud');
    expect(JSON.parse(localStorage.getItem('canvas-model-prefs')!)['ai-image']).toBe('general/remembered');
  });

  it('能力映射不改变原节点字段，特殊节点和普通生成节点沿用原对象', () => {
    const data: BaseNodeData = { type: 'source-text', label: '原文', output: '正文 @{reference:素材}', role: 'source', assetId: 'asset-1' };
    expect(resolveGenerationNodeData(data)).toEqual({ ...data, type: 'ai-text' });
    expect(data.type).toBe('source-text');
    for (const type of ['ai-text', 'ai-image', 'ai-video', 'ai-audio', 'ai-animation', 'ai-panorama', 'ai-shotlist', 'ai-director', 'plugin-node', 'canvas-note'] as NodeType[]) {
      const original = { ...data, type };
      expect(resolveGenerationNodeData(original)).toBe(original);
      expect(getGenerationNodeType(type)).toBe(type);
    }
    expect(resolveGenerationNodeData(undefined)).toBeUndefined();
    expect(getGenerationNodeType('unknown-node')).toBe('unknown-node');
  });

  it('编辑按钮打开当前工作流绑定的服务器，不展开菜单且防止重复打开', async () => {
    const flow = workflow('remote', { serverId: 'remote' });
    let complete!: (value: { missingNodeClasses: string[] }) => void;
    driver.editor.mockReturnValue(new Promise((resolve) => { complete = resolve; }));
    const button = render([flow], flow.id).find((element) => element.props['aria-label'] === '在 ComfyUI 中编辑')!;
    click(button);
    click(button);
    await vi.advanceTimersByTimeAsync(0);
    expect(driver.resolveUrl).toHaveBeenCalledWith(flow.id);
    expect(driver.editor).toHaveBeenCalledExactlyOnceWith('https://comfy.example.com', flow);
    const elements = render([flow], flow.id);
    expect(elements.find((element) => element.props['aria-label'] === '在 ComfyUI 中编辑')?.props.disabled).toBe(true);
    expect(elements.some((element) => String(element.props.className).startsWith('ui-model-menu__surface'))).toBe(false);
    complete({ missingNodeClasses: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(render([flow], flow.id).find((element) => element.props['aria-label'] === '在 ComfyUI 中编辑')?.props.disabled).toBe(false);
  });

  it('右侧工具区挂载后再显示无底色编辑入口，不占模型名称的位置', () => {
    const flow = workflow('local');
    const label = '在 ComfyUI 中编辑';
    expect(render([flow], flow.id, null).some((element) => element.props['aria-label'] === label)).toBe(false);
    const target = {} as HTMLElement;
    vi.mocked(createPortal).mockClear();
    const elements = render([flow], flow.id, target);
    const button = elements.find((element) => element.props['aria-label'] === label)!;
    expect(button.props.className).toContain('model-workflow-edit--toolbar');
    expect(createPortal).toHaveBeenCalledWith(expect.anything(), target);
    expect(elements.find((element) => String(element.props.className).startsWith('model-selector-trigger'))?.props.className)
      .not.toContain('has-workflow-editor');
  });

  it('打开失败提示错误并恢复按钮', async () => {
    const flow = workflow('local');
    driver.editor.mockRejectedValue(new Error('服务未启动'));
    click(render([flow], flow.id).find((element) => element.props['aria-label'] === '在 ComfyUI 中编辑')!);
    await vi.advanceTimersByTimeAsync(0);
    expect(driver.toast).toHaveBeenCalledWith('服务未启动', 'error');
    expect(render([flow], flow.id).find((element) => element.props['aria-label'] === '在 ComfyUI 中编辑')?.props.disabled).toBe(false);
  });

  it('普通模型与云端工作流不显示 ComfyUI 编辑按钮', () => {
    driver.config.providers = { 'workflow-api-a': apiConnection };
    const flows = [workflow('cloud', { adapterType: 'runninghub' }), apiWorkflow('api', 'workflow-api-a')];
    for (const id of [undefined, 'cloud', 'api']) {
      expect(render(flows, id).some((element) => element.props['aria-label'] === '在 ComfyUI 中编辑')).toBe(false);
    }
  });

  it('关闭菜单不探测，未就绪时隐藏整个分组且不清除当前选择', async () => {
    const flows = [workflow('local')];
    render(flows);
    expect(driver.probe).not.toHaveBeenCalled();
    expect(group(open(flows))).toBeUndefined();
    await vi.advanceTimersByTimeAsync(0);
    const elements = render(flows, 'local');
    expect(group(elements)).toBeUndefined();
    expect(elements.find((element) => element.props.className === 'model-selector-label')?.props.children).toBe('local');
  });

  it('按实际绑定服务器过滤，折叠可切换且仍能选择工作流', async () => {
    const flows = [workflow('local'), workflow('remote-a', { serverId: 'remote' }), workflow('remote-b', { serverId: 'remote' })];
    driver.probe.mockImplementation(async (url: string) => url.startsWith('https:'));
    open(flows);
    await vi.advanceTimersByTimeAsync(0);
    let elements = render(flows);
    expect(driver.probe).toHaveBeenCalledTimes(2);
    expect(items(elements)).toHaveLength(2);
    expect(items(elements).map((item) => item.value)).toEqual(['workflow:remote-a', 'workflow:remote-b']);
    expect(menu(elements)?.expandedGroupIds).not.toContain('__workflows');
    menu(elements)!.onGroupToggle('__workflows');
    elements = render(flows);
    expect(menu(elements)?.expandedGroupIds).toContain('__workflows');
    menu(elements)!.onChange(items(elements)[0].value);
    expect(select).toHaveBeenCalledWith('remote-a');
    render(flows);
    const signal = driver.probe.mock.calls[0][1].signal as AbortSignal;
    expect(signal.aborted).toBe(true);
  });

  it('在线状态刷新后出现或消失，已删除服务器回落默认地址', async () => {
    const flows = [workflow('fallback', { serverId: 'deleted' })];
    open(flows);
    await vi.advanceTimersByTimeAsync(0);
    expect(group(render(flows))).toBeUndefined();
    driver.probe.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(items(render(flows))).toHaveLength(1);
    expect(driver.probe.mock.calls[0][0]).toBe('http://localhost:8188');
    driver.probe.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(group(render(flows))).toBeUndefined();
  });

  it('ComfyUI 离线不隐藏 RunningHub 和工作流 API', async () => {
    driver.config.providers = { 'workflow-api-a': apiConnection };
    const flows = [workflow('local'), workflow('cloud', { adapterType: 'runninghub' }), apiWorkflow('api', 'workflow-api-a')];
    open(flows);
    await vi.advanceTimersByTimeAsync(0);
    expect(items(render(flows)).map((item) => item.value)).toEqual(['workflow:cloud', 'workflow:api']);
  });

  it('视频菜单保留不同连接的同名模板，删除连接后重开只列出仍配置的工作流', () => {
    driver.config.providers = { 'workflow-api-a': apiConnection, 'workflow-api-b': apiConnection };
    const flows = [apiWorkflow('first', 'workflow-api-a', 'video'), apiWorkflow('second', 'workflow-api-b', 'video'),
      apiWorkflow('orphan', 'workflow-api-old', 'video')];
    const draw = () => render(flows, 'first', undefined, 'ai-video');
    const toggle = () => click(draw().find((element) => String(element.props.className).startsWith('model-selector-trigger'))!);
    select.mockClear();
    toggle();
    expect(items(draw()).map(({ label, value }) => [label, value])).toEqual([
      [flows[0].name, 'workflow:first'], [flows[0].name, 'workflow:second'],
    ]);
    toggle();
    driver.config.providers = { 'workflow-api-b': apiConnection };
    toggle();
    const elements = draw();
    expect(items(elements).map((item) => item.value)).toEqual(['workflow:second']);
    expect(elements.find((element) => element.props.className === 'model-selector-label')?.props.children).toBe(flows[0].name);
    menu(elements)!.onChange('workflow:first');
    expect(select).not.toHaveBeenCalled();
  });
});
