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
  config: { mascotPosition: undefined as { x: number; y: number } | undefined },
}));
vi.mock('../../src/store/useAppStore', () => ({
  useAppStore: (selector: (store: typeof state) => unknown) => selector(state),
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

it('lets the UI Kit handle button defaults without masking explicit scales', () => {
  expect(renderToStaticMarkup(<AnimatedButton>操作</AnimatedButton>)).not.toContain('--anim-hover-scale');
  const custom = renderToStaticMarkup(<AnimatedButton scale={1.08} tapScale={0.92}>操作</AnimatedButton>);
  expect(custom).toContain('--anim-hover-scale:1.08');
  expect(custom).toContain('--anim-tap-scale:0.92');
});
