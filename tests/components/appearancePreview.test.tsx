import { act, useEffect } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useMascotDrag } from '../../src/hooks/useMascotDrag';
import AnimatedButton from '../../src/components/shared/AnimatedButton';
import StyleGuideWindow from '../../src/components/styleGuide/StyleGuideWindow';
import { createHostRenderer, node } from './reactHostRenderer';

const state = vi.hoisted(() => ({
  currentProjectId: null as string | null,
  configHydrated: true,
  updateConfig: vi.fn(),
  saveConfig: vi.fn(),
  config: { mascotPosition: undefined as { x: number; y: number } | undefined },
}));
vi.mock('../../src/store/useAppStore', () => ({
  useAppStore: Object.assign((selector: (store: typeof state) => unknown) => selector(state), { getState: () => state }),
}));
vi.mock('../../src/components/styleGuide/StyleGuideSections', () => ({
  STYLE_GUIDE_GROUPS: [], StyleGuideContent: () => null,
}));
vi.mock('../../src/hooks/useTooltipAutoPlacement', () => ({ useTooltipAutoPlacement: vi.fn() }));
vi.mock('../../src/i18n', () => ({ useT: () => (key: string) => key, setLocale: vi.fn() }));
vi.mock('../../src/services/fileService', () => ({ loadConfigWithoutSecrets: vi.fn() }));

const renderer = createHostRenderer();
let container = node('root');
let root: ReturnType<typeof renderer.createRoot>;

beforeEach(() => {
  state.currentProjectId = null;
  state.config.mascotPosition = undefined;
  state.updateConfig.mockClear();
  state.saveConfig.mockClear();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('window', { innerWidth: 1000, innerHeight: 800, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal('document', { documentElement: { toggleAttribute: vi.fn() } });
  container = node('root');
  root = renderer.createRoot(container);
});
afterEach(async () => {
  await act(async () => { renderer.updateContainer(null, root, null); });
  vi.unstubAllGlobals();
});

it('distinguishes standard preview modes and defaults to following the app', () => {
  const markup = renderToStaticMarkup(<StyleGuideWindow />);
  expect(markup).toContain('标准深色');
  expect(markup).toContain('标准浅色');
  expect(markup).toContain('沿用当前配色');
  expect(markup.match(/aria-pressed="true"/g)).toHaveLength(1);
  expect(markup).toMatch(/aria-pressed="true"[^>]*>跟随外观/);
});

it('moves only the default startup mascot and keeps a saved placement when opening a project', async () => {
  let position: ReturnType<typeof useMascotDrag>['y'] | undefined;
  function Probe() {
    const { y } = useMascotDrag();
    useEffect(() => { position = y; }, [y]);
    return null;
  }
  async function renderAt(project: string | null) {
    state.currentProjectId = project;
    await act(async () => { renderer.updateContainer(<Probe />, root, null); });
    return position?.get();
  }
  const start = await renderAt(null);
  const canvas = await renderAt('demo');
  expect(start).toBeGreaterThan(canvas!);
  state.config.mascotPosition = { x: 0.2, y: 0.7 };
  const saved = await renderAt(null);
  expect(await renderAt('demo')).toBe(saved);
  expect(saved).not.toBe(start);
});

async function renderMascot(position?: { x: number; y: number }) {
  const viewport = Object.assign(new EventTarget(), { innerWidth: 1000, innerHeight: 800 });
  vi.stubGlobal('window', viewport);
  state.config.mascotPosition = position;
  let drag!: ReturnType<typeof useMascotDrag>;
  function Probe({ visible }: { visible: boolean }) {
    const current = useMascotDrag(visible);
    useEffect(() => { drag = current; });
    return null;
  }
  const show = async (visible: boolean) => {
    await act(async () => { renderer.updateContainer(<Probe visible={visible} />, root, null); });
  };
  await show(true);
  return {
    show, current: () => drag,
    resize: async (width: number, height: number) => {
      viewport.innerWidth = width;
      viewport.innerHeight = height;
      await act(async () => { viewport.dispatchEvent(new Event('resize')); });
    },
  };
}

it('毛发受力随拖速变化，斜拖限速保留方向，停住和松手都能卸力', async () => {
  const { current } = await renderMascot();
  const drag = current();
  const now = vi.spyOn(performance, 'now').mockReturnValue(100);
  const event = {} as PointerEvent;
  const sample = (x: number, y: number) => ({
    velocity: { x, y },
    point: { x: 0, y: 0 },
    delta: { x: 0, y: 0 },
    offset: { x: 0, y: 0 },
  });
  try {
    drag.handleDragStart();
    drag.handleDrag(event, sample(350, 0));
    expect(drag.getDragForce()).toEqual({ x: 0.5, y: 0, active: true });
    drag.handleDrag(event, sample(-1200, 900));
    expect(drag.getDragForce()).toEqual({ x: -0.8, y: 0.6, active: true });
    now.mockReturnValue(200);
    expect(drag.getDragForce()).toEqual({ x: 0, y: 0, active: false });

    drag.handleDrag(event, sample(0, -700));
    expect(drag.getDragForce().y).toBe(-1);
    drag.handleDragEnd(event, sample(0, -700));
    expect(drag.getDragForce()).toEqual({ x: 0, y: 0, active: false });
    expect(state.saveConfig).not.toHaveBeenCalled();
  } finally {
    now.mockRestore();
  }
});

it('把拖动边界和已存比例放在同一坐标系，缩窗、隐藏重显和极小窗口都不改保存值', async () => {
  const { current, resize, show } = await renderMascot({ x: 0.25, y: 0.75 });
  const verify = (right: number, bottom: number) => {
    expect(current().dragConstraints).toEqual({ left: 0, top: 0, right, bottom });
    expect(current().x.get()).toBe(right / 4);
    expect(current().y.get()).toBe(bottom * 0.75);
  };
  verify(884, 684);
  await resize(600, 500);
  verify(484, 384);
  await show(false);
  await resize(1200, 900);
  await show(true);
  verify(1084, 784);
  await resize(100, 100);
  verify(0, 0);
  await resize(1000, 800);
  verify(884, 684);
  expect(state.updateConfig).not.toHaveBeenCalled();
  expect(state.saveConfig).not.toHaveBeenCalled();
});

it('按缩放后的有效移动范围保存拖动终点，保留默认停靠和拖动后的误点保护', async () => {
  const { current, resize } = await renderMascot();
  await resize(1200, 900);
  const drag = current();
  expect(drag.dragConstraints).toEqual({ left: 0, top: 0, right: 1084, bottom: 784 });
  expect(drag.x.get()).toBeCloseTo(1072);
  expect(drag.y.get()).toBeCloseTo(772);
  drag.handleDragStart();
  drag.x.set(867);
  drag.y.set(605);
  drag.handleDragEnd({} as PointerEvent, {
    offset: { x: -205, y: -167 }, velocity: { x: 0, y: 0 },
    point: { x: 917, y: 655 }, delta: { x: -5, y: -4 },
  });
  expect(state.updateConfig).toHaveBeenCalledWith({ mascotPosition: { x: 867 / 1084, y: 605 / 784 } });
  expect(state.saveConfig).toHaveBeenCalledWith({ silent: true });
  const event = { detail: 1, preventDefault: vi.fn() } as unknown as Parameters<typeof drag.consumeDragClick>[0];
  expect(drag.consumeDragClick(event)).toBe(true);
  expect(drag.consumeDragClick(event)).toBe(false);
  await resize(1000, 800);
  expect(current().x.get()).toBeCloseTo(884 * 867 / 1084);
  expect(current().y.get()).toBeCloseTo(684 * 605 / 784);
});

it('lets the UI Kit handle button defaults without masking explicit scales', () => {
  expect(renderToStaticMarkup(<AnimatedButton>操作</AnimatedButton>)).not.toContain('--anim-hover-scale');
  const custom = renderToStaticMarkup(<AnimatedButton scale={1.08} tapScale={0.92}>操作</AnimatedButton>);
  expect(custom).toContain('--anim-hover-scale:1.08');
  expect(custom).toContain('--anim-tap-scale:0.92');
});
