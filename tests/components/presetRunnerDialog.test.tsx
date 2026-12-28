import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import PresetRunnerDialog from '../../src/components/nodes/shared/PresetRunnerDialog';
import type { PresetParameterDefinition, UserPreset } from '../../src/types';
import { createHostRenderer, node, nodes } from './reactHostRenderer';

const state = vi.hoisted(() => ({
  presetRunRequest: { presetId: '', sourceNodeId: 'source' },
  userPresets: [] as UserPreset[],
  nodes: [{ id: 'source', data: { label: '输入' } }],
  setPresetRunRequest: vi.fn(),
  showToast: vi.fn(),
  run: vi.fn().mockResolvedValue({ success: true }),
}));
vi.mock('../../src/store/useAppStore', () => ({
  useAppStore: (select: (s: typeof state) => unknown) => select(state),
}));
vi.mock('../../src/services/presetSequenceService', () => ({
  isAdvancedPreset: (preset: UserPreset) => preset.mode === 'advanced',
  runPresetSequence: state.run,
}));
vi.mock('react-dom', () => ({ createPortal: (children: ReactNode) => children }));
vi.mock('framer-motion', () => ({
  motion: { div: 'div' },
  AnimatePresence: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@iconify/react', () => ({ Icon: () => null }));
vi.mock('../../src/components/shared/PopupCloseButton', () => ({ default: () => null }));
vi.mock('../../src/components/shared/Select', () => ({ default: 'select' }));
vi.mock('../../src/i18n', () => ({ useT: () => (key: string) => key, t: (key: string) => key }));

const renderer = createHostRenderer();
let container = node('root');
let root: ReturnType<typeof renderer.createRoot>;
const title: PresetParameterDefinition = { id: 'title', key: 'title', type: 'text', label: '片名', defaultValue: '初稿' };
const amount: PresetParameterDefinition = { id: 'n', key: 'n', type: 'number', label: '数量', defaultValue: 5 };

beforeEach(({ task }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('document', { body: {} });
  state.presetRunRequest.presetId = task.id;
  container = node('root');
  root = renderer.createRoot(container);
});

async function close() {
  await act(async () => { renderer.updateContainer(null, root, null); });
}

afterEach(async () => {
  await close();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function show(...parameters: PresetParameterDefinition[]) {
  state.userPresets = [{
    id: state.presetRunRequest.presetId, mode: 'advanced', name: '设置', nodeType: 'ai-text',
    description: '', promptTemplate: '', triggerMode: 'direct',
    advanced: { parameters, steps: [{ id: 's', nodeType: 'ai-text', name: '执行', promptTemplate: '生成' }] },
  }];
  await act(async () => { renderer.updateContainer(<PresetRunnerDialog />, root, null); });
}

const input = (index = 0) => nodes(container).filter(n => n.type === 'input')[index].props;
async function edit(value: string, index = 0) {
  await act(async () => { (input(index).onChange as (e: unknown) => void)({ target: { value } }); });
}
async function submit() {
  const button = nodes(container).find(n => n.props.className === 'preset-modal-btn-primary')!;
  await act(async () => { (button.props.onClick as () => void)(); });
  expect(state.showToast).not.toHaveBeenCalled();
  await close();
  return state.run.mock.lastCall?.[0].values;
}

it('文本改成开关后，关闭的表单只提交 false，不携带旧正文', async () => {
  await show(title, amount);
  await edit('旧正文');
  await edit('0', 1);
  expect(await submit()).toEqual({ title: '旧正文', n: '0' });
  await show({ ...title, type: 'boolean', defaultValue: false }, { ...amount });
  expect(input().checked).toBe(false);
  expect(await submit()).toEqual({ title: false, n: '0' });
});

it('单选移除旧选项后立即使用新默认项', async () => {
  const select = { ...title, type: 'select' as const, options: ['初稿', '新版'] };
  await show(select);
  await submit();
  await show({ ...select, options: ['新版'], defaultValue: '新版' });
  expect(await submit()).toEqual({ title: '新版' });
});

it('改默认值或替换同名参数后独立重置，顺序不参与匹配', async () => {
  await show(title, amount);
  await edit('手填');
  await edit('0', 1);
  await submit();
  await show({ ...amount }, { ...title });
  expect(await submit()).toEqual({ n: '0', title: '手填' });
  await show({ ...title, id: 'new' }, { ...amount, defaultValue: 9 });
  expect(await submit()).toEqual({ title: '初稿', n: 9 });
});

it('表单打开时参数定义更新，只保留未改动的编辑', async () => {
  await show(title, amount);
  await edit('草稿');
  await edit('3', 1);
  await show({ ...title, type: 'boolean', defaultValue: true }, amount);
  expect(input().checked).toBe(true);
  expect(await submit()).toEqual({ title: true, n: '3' });
});

it('取消不影响上次运行，删除后实际运行不再记住旧参数', async () => {
  await show(title);
  await edit('保存');
  await submit();
  await show(title);
  await edit('取消');
  await close();
  await show(title);
  expect(input().value).toBe('保存');
  await close();
  await show(amount);
  await submit();
  await show(title);
  expect(input().value).toBe('初稿');
});
