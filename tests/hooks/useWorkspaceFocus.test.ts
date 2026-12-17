import { afterEach, expect, it, vi } from 'vitest';

type Workspace = {
  currentProjectId: string | null;
  projectWorkspaceView: 'script' | 'canvas';
  projectLoadStatus: 'ready' | 'readonly';
};
type Listener = (next: Workspace, previous: Workspace) => void;
type Effect = { setup: () => void | (() => void); deps: readonly unknown[]; cleanup?: () => void };

const driver = vi.hoisted(() => ({
  listeners: new Set<Listener>(),
  refs: [] as { current: unknown }[],
  refIndex: 0,
  effects: [] as Effect[],
  pending: [] as Effect[],
}));
vi.mock('../../src/store/useAppStore', () => ({
  useAppStore: { subscribe: (listener: Listener) => {
    driver.listeners.add(listener);
    return () => driver.listeners.delete(listener);
  } },
}));
vi.mock('react', () => ({
  useRef: (current: unknown) => driver.refs[driver.refIndex++] ??= { current },
  useLayoutEffect: (setup: Effect['setup'], deps: Effect['deps']) => driver.pending.push({ setup, deps }),
}));

import { useWorkspaceFocus } from '../../src/hooks/useWorkspaceFocus';

function WorkspaceProbe(state: Workspace) {
  return useWorkspaceFocus(state.projectWorkspaceView === 'canvas', state.currentProjectId);
}

function unmount() {
  driver.effects.forEach((effect) => effect.cleanup?.());
  driver.effects = [];
  driver.refs = [];
  driver.refIndex = 0;
}

afterEach(() => {
  unmount();
  driver.pending = [];
  driver.listeners.clear();
  vi.unstubAllGlobals();
});

function workspace(initial: Workspace['projectWorkspaceView'] = 'script') {
  let state: Workspace = { currentProjectId: 'episode', projectWorkspaceView: initial, projectLoadStatus: 'ready' };
  const body = {};
  const doc = { body, activeElement: body, querySelector: vi.fn<() => object | null>(() => null) };
  vi.stubGlobal('document', doc);
  const button = { blur: vi.fn(() => { doc.activeElement = body; }) };
  const field = { blur: vi.fn(() => { doc.activeElement = body; }) };
  const workbench = { contains: (element: unknown) => element === button, ownerDocument: doc };
  const canvas = { contains: (element: unknown) => element === field, inert: true, ownerDocument: doc,
    focus: vi.fn(() => { doc.activeElement = canvas; }) };
  function commit() {
    driver.refIndex = 0;
    const { canvasRef, workbenchRef } = WorkspaceProbe(state);
    canvas.inert = state.projectWorkspaceView !== 'canvas' || state.projectLoadStatus === 'readonly';
    canvasRef.current = canvas as unknown as HTMLDivElement;
    workbenchRef.current = workbench as unknown as HTMLDivElement;
    driver.pending.forEach((effect, index) => {
      const prev = driver.effects[index];
      if (prev && effect.deps.every((dep, i) => Object.is(dep, prev.deps[i]))) return;
      prev?.cleanup?.();
      driver.effects[index] = { ...effect, cleanup: effect.setup() ?? undefined };
    });
    driver.pending = [];
  }
  function change(patch: Partial<Workspace>) {
    const previous = state;
    state = { ...state, ...patch };
    driver.listeners.forEach((listener) => listener(state, previous));
  }
  commit();
  return { button, field, canvas, doc, change, commit };
}

it('工作台返回按钮在隐藏前失焦，画布解除 inert 后才接收焦点', () => {
  const { button, canvas, doc, change, commit } = workspace();
  doc.activeElement = button;
  change({ projectWorkspaceView: 'canvas' });
  expect(button.blur).toHaveBeenCalledOnce();
  expect(doc.activeElement).toBe(doc.body);
  expect(canvas.focus).not.toHaveBeenCalled();
  commit();
  expect(canvas.focus).toHaveBeenCalledWith({ preventScroll: true });
  expect(doc.activeElement).toBe(canvas);
});

it('进入工作台前释放画布输入，重复切换只交接一次，卸载不再干预', () => {
  const { button, field, canvas, doc, change, commit } = workspace('canvas');
  doc.activeElement = field;
  change({ projectWorkspaceView: 'canvas' });
  expect(field.blur).not.toHaveBeenCalled();
  change({ projectWorkspaceView: 'script' });
  expect(field.blur).toHaveBeenCalledOnce();
  commit();
  doc.activeElement = button;
  change({ projectWorkspaceView: 'canvas' });
  commit();
  commit();
  expect(canvas.focus).toHaveBeenCalledOnce();
  unmount();
  expect(driver.listeners.size).toBe(0);
});

it.each(['已有外部焦点', '切换中弹窗接管', '弹窗正在打开'])('返回画布不抢焦点：%s', (scenario) => {
  const { button, canvas, doc, change, commit } = workspace();
  const modal = { blur: vi.fn() };
  doc.activeElement = scenario === '已有外部焦点' ? modal : button;
  change({ projectWorkspaceView: 'canvas' });
  if (scenario === '切换中弹窗接管') doc.activeElement = modal;
  if (scenario === '弹窗正在打开') doc.querySelector.mockReturnValue(modal);
  commit();
  expect(modal.blur).not.toHaveBeenCalled();
  expect(canvas.focus).not.toHaveBeenCalled();
});

it.each([{ currentProjectId: null }, { currentProjectId: 'other' }, { projectLoadStatus: 'readonly' as const }])(
  '返回启动页、其他项目或只读画布不移交焦点 %j', (patch) => {
    const { button, canvas, doc, change, commit } = workspace();
    doc.activeElement = button;
    change({ projectWorkspaceView: 'canvas', ...patch });
    expect(button.blur).toHaveBeenCalledOnce();
    commit();
    expect(canvas.focus).not.toHaveBeenCalled();
  });

it('服务端渲染不读取 document 或订阅 Store', () => {
  WorkspaceProbe({ currentProjectId: null, projectWorkspaceView: 'canvas', projectLoadStatus: 'ready' });
  expect(driver.listeners.size).toBe(0);
});
