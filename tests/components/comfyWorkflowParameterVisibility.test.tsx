import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { WorkflowDefinition } from '../../src/types';
import type { ComfyWorkflowParameter } from '../../src/types/comfyWorkflow';
import { createStore, findElement, installReactHookDriver, installStoreMock } from './nodeCriticalInteractions/nodeFixture';

const nonce = process.env.COMFY_PARAMS_NONCE ?? 'local';
const workflow: WorkflowDefinition = { id: 'comfy-' + nonce, name: 'H3', category: 'ai-video',
  fileName: 'h3.json', fileContent: '{}', createdAt: 0 };
const field = (fieldName: string, nodeId = '182'): ComfyWorkflowParameter => ({
  fieldName, nodeId, classType: 'H3', label: `H3 · ${fieldName}`, type: 'integer', defaultValue: 1,
});
const layout = { ...field('reference_layout'), type: 'string' as const, defaultValue: '{"order":[]}' };
const layoutKey = 'comfy-param::182::reference_layout';
const original = [field('resolution'), field('seed'), layout, field('task'), field('profile_id')];
const onChange = vi.fn();
let Selector: typeof import('../../src/components/nodes/shared/CloudWorkflowParamSelector').default;
let current: WorkflowDefinition;
let fields: ComfyWorkflowParameter[];
let editing: string | null;
const setters: Array<ReturnType<typeof vi.fn>> = [];

beforeAll(async () => {
  await installReactHookDriver((initial) => {
    if (initial === false) return true;
    if (initial === null) return editing;
    if (initial && typeof initial === 'object' && 'fields' in initial) return { workflow: current, address: '', reload: 0, fields };
    return initial;
  }, undefined, undefined, setters);
  installStoreMock(createStore([], () => 1));
  vi.doMock('react-dom', () => ({ createPortal: (children: unknown) => children }));
  vi.doMock('../../src/services/comfyWorkflow/comfyWorkflowService', () => ({ fetchNodeInputSpecs: vi.fn() }));
  Selector = (await import('../../src/components/nodes/shared/CloudWorkflowParamSelector')).default;
});

beforeEach(() => {
  vi.stubGlobal('document', { body: {}, documentElement: { getAttribute: () => null } });
  current = workflow;
  fields = original;
  editing = null;
});

function render(values: Record<string, string> = {}) {
  setters.length = 0;
  return Selector({ workflow: current, values, onChange });
}
function visible() {
  return findElement(render(), (item) => Array.isArray(item.props.parameters)).props.parameters as ComfyWorkflowParameter[];
}
function button(name: string, tree = render()) {
  return findElement(tree, ({ type, props }) => type === 'button' && (props['aria-label'] === name || props.children === name));
}
function switchView() {
  const control = button(editing ? '返回参数' : '设置显示参数');
  (control.props.onClick as () => void)();
  const setter = setters.find((item) => item.mock.calls.length);
  expect(setter).toBeDefined();
  editing = setter!.mock.calls[0][0] as string | null;
}
function toggle(label: string) {
  const input = findElement(render(), ({ props }) => props.type === 'checkbox' && props['aria-label'] === label);
  (input.props.onChange as () => void)();
}

it('AC-1 推荐项有上限，保留视频时长，隐藏布局、任务和配置 ID', () => {
  expect(visible().map((item) => item.fieldName)).toEqual(['resolution', 'seed']);
  const seconds = { ...field('value', '9'), label: '时长 · value', classType: 'PrimitiveFloat' };
  fields = [...original, field('aspect_ratio'), seconds, field('steps'), field('cfg'), field('steps', '2')];
  expect(visible()).toEqual([original[0], original[1], fields[5], seconds, fields[7], fields[8]]);
});

it('AC-2 同工作流重开记住所选字段，不存参数值，不影响其他工作流', () => {
  switchView();
  toggle('H3 · reference_layout · C#182');
  switchView();
  expect(visible()).toContain(layout);
  const key = localStorage.key(0)!;
  expect(key).toContain(nonce);
  expect(localStorage.getItem(key)).toContain(layoutKey);
  expect(localStorage.getItem(key)).not.toContain('order');
  current = { ...workflow, id: 'another' };
  expect(visible()).not.toContain(layout);
  current = { ...workflow };
  expect(visible()).toContain(layout);
  expect(onChange).not.toHaveBeenCalled();
});

it('AC-3 可分别选择同名参数、显示全部、恢复推荐，切换不写节点', () => {
  fields = [...original, field('task', '900')];
  switchView();
  toggle('H3 · task · C#900');
  switchView();
  expect(visible()).toEqual([original[0], original[1], fields[5]]);
  switchView();
  (button('全部显示').props.onClick as () => void)();
  switchView();
  expect(visible()).toEqual(fields);
  switchView();
  (button('恢复推荐').props.onClick as () => void)();
  switchView();
  expect(visible()).toEqual(original.slice(0, 2));
  expect(onChange).not.toHaveBeenCalled();
});

it('AC-4 无推荐、取消最后一项及存储不可用仍可调整', () => {
  // 写入失败时本窗口会保留选择，使用独立工作流以免影响其他用例。
  current = { ...workflow, id: 'offline-' + nonce };
  fields = [layout];
  vi.spyOn(localStorage, 'getItem').mockImplementation(() => { throw new Error('storage unavailable'); });
  vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('quota'); });
  expect(button('选择显示的参数')).toBeDefined();
  switchView();
  toggle('H3 · reference_layout · C#182');
  switchView();
  expect(visible()).toEqual([layout]);
  switchView();
  toggle('H3 · reference_layout · C#182');
  switchView();
  expect(button('选择显示的参数')).toBeDefined();
  expect(button('设置显示参数')).toBeDefined();
});

it('AC-4 明确空选时不补回推荐，偏好损坏或引用全部过期时恢复推荐', () => {
  fields = [field('seed'), layout];
  switchView();
  toggle('H3 · seed · C#182');
  switchView();
  expect(button('选择显示的参数')).toBeDefined();
  const key = localStorage.key(0)!;
  expect(localStorage.getItem(key)).toBe('[]');
  for (const invalid of ['{', '[null]', '["comfy-param::old::seed"]']) {
    localStorage.setItem(key, invalid);
    expect(visible()).toEqual([fields[0]]);
  }
});

it('AC-4 存储允许写入但读取失败时保留本窗口的勾选', () => {
  current = { ...workflow, id: 'unreadable-' + nonce };
  vi.spyOn(localStorage, 'getItem').mockImplementation(() => { throw new Error('unreadable'); });
  switchView();
  toggle('H3 · reference_layout · C#182');
  switchView();
  expect(visible()).toContain(layout);
});

it('AC-5 隐藏的修改仍生效，清除失效参数不误删隐藏项和参考输入', () => {
  const keep = { [layoutKey]: nonce, 'reference-input': 'ref' };
  const tree = render({ ...keep, 'comfy-param::999::gone': 'bad' });
  expect(findElement(tree, (item) => item.props.role === 'status' && String(item.props.children).includes('隐藏'))).toBeDefined();
  (button('清除失效参数', tree).props.onClick as () => void)();
  expect(onChange).toHaveBeenCalledExactlyOnceWith(keep);
  console.info('AC-5', onChange.mock.calls[0][0][layoutKey]);
});

it('AC-5 隐藏视频字段回退通用控件，云工作流不出现显示设置', () => {
  fields = [field('duration'), layout];
  switchView();
  toggle('H3 · duration · C#182');
  switchView();
  const video = vi.fn(() => null);
  Selector({ workflow, values: {}, onChange, videoParameters: { controls: {}, render: video } });
  expect(video).toHaveBeenCalledWith({ ratio: null, duration: null, resolution: null });
  current = { ...workflow, adapterType: 'runninghub' };
  expect(() => button('设置显示参数')).toThrow('Element not found');
  expect(onChange).not.toHaveBeenCalled();
});

it('AC-5 隐藏批量字段仍保留多产物提示', () => {
  fields = [field('seed'), { ...field('batch_size'), defaultValue: 3 }];
  const hint = findElement(render(), ({ props }) => props.role === 'status');
  expect(String(hint.props.children)).toContain('只接收首份产物');
  expect(visible()).toEqual([fields[0]]);
});
