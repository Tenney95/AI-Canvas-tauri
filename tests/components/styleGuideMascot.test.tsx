import { act, useEffect, type RefObject } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import StyleGuideMascot from '../../src/components/styleGuide/StyleGuideMascot';
import type { MascotHandle, MascotStatus } from '../../src/components/shared/mascot/Mascot';
import { createHostRenderer, node, nodes, text, type HostNode } from './reactHostRenderer';

const fixture = vi.hoisted(() => ({
  mount: vi.fn(),
  playClip: vi.fn(() => true),
  clearClip: vi.fn(),
  poke: vi.fn(),
  setDirectorHat: vi.fn(),
}));

vi.mock('framer-motion', () => ({ motion: { div: 'div' }, useReducedMotion: () => false }));
vi.mock('../../src/hooks/useMascotDrag', () => ({
  useMascotDragForce: () => ({
    handleDrag: vi.fn(),
    clearDragForce: vi.fn(),
    getDragForce: () => ({ x: 0, y: 0, active: false }),
  }),
}));
vi.mock('../../src/components/shared/mascot/PacmanDownloadMascot', () => ({
  default: function PacmanDownloadMascotStub({ reduceMotion }: { reduceMotion?: boolean }) {
    return <div data-pacman-download="true" data-reduce-motion={Boolean(reduceMotion)} />;
  },
}));
vi.mock('../../src/components/shared/mascot/Mascot', () => ({
  default: function MascotStub({ status, loading, handleRef }: {
    status: MascotStatus;
    loading: boolean;
    handleRef: RefObject<MascotHandle | null>;
  }) {
    useEffect(() => {
      fixture.mount();
      handleRef.current = fixture;
      return () => { handleRef.current = null; };
    }, [handleRef]);
    return <div data-mascot-status={status} data-mascot-loading={loading} />;
  },
}));

const renderer = createHostRenderer();
let container: HostNode;
let root: ReturnType<typeof renderer.createRoot>;
let notifyVisibility: (entries: { isIntersecting: boolean }[]) => void;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('document', { hidden: false, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal('IntersectionObserver', class {
    private readonly callback: typeof notifyVisibility;
    constructor(callback: typeof notifyVisibility) { this.callback = callback; }
    observe() { notifyVisibility = this.callback; }
    disconnect() {}
  });
  container = node('root');
  root = renderer.createRoot(container);
  await import('../../src/components/shared/mascot/Mascot');
  await import('../../src/components/shared/mascot/PacmanDownloadMascot');
  await act(async () => { renderer.updateContainer(<StyleGuideMascot theme="dark" />, root, null); });
  await act(async () => {
    notifyVisibility([{ isIntersecting: true }]);
    await vi.dynamicImportSettled();
  });
});

afterEach(async () => {
  await act(async () => { renderer.updateContainer(null, root, null); });
  vi.useRealTimers();
});

async function click(label: string) {
  const button = nodes(container).find((item) => item.type === 'button' && text(item) === label);
  expect(button, label).toBeDefined();
  await act(async () => { (button!.props.onClick as () => void)(); });
}

async function advance(milliseconds: number) {
  await act(async () => { vi.advanceTimersByTime(milliseconds); });
}

function expectMascot(status: MascotStatus) {
  expect(nodes(container).find((item) => item.props['data-mascot-status'])?.props).toMatchObject({
    'data-mascot-status': status,
    'data-mascot-loading': status === 'thinking',
  });
}

it('平台展柜包含 14 个独立角色，切换姿态和皇冠不改变上方预览', async () => {
  const platforms = () => nodes(container).filter((item) => item.props['data-mascot-platform']);
  expect(new Set(platforms().map((item) => item.props['data-mascot-platform'])).size).toBe(14);
  expect(text(container)).toContain('3D Canvas');
  await click('送信');
  expect(platforms().every((item) => item.props['data-mascot-pose'] === 'handoff')).toBe(true);
  const toggle = nodes(container).find((item) => item.props['aria-label'] === '主 Agent 皇冠');
  await act(async () => { (toggle!.props.onClick as () => void)(); });
  expect(nodes(container).filter((item) => item.props.className === 'agent-mascot__crown')).toHaveLength(14);
  expectMascot('idle');
});

it('切换思考和重播成功状态时复用同一个吉祥物，重播先显示待机', async () => {
  expectMascot('idle');
  await click('思考');
  expectMascot('thinking');
  await click('成功');
  await advance(44);
  expectMascot('idle');
  await advance(1);
  expectMascot('success');
  await click('重新播放');
  expectMascot('idle');
  await advance(45);
  expectMascot('success');
  expect(fixture.mount).toHaveBeenCalledOnce();
});

it('切换状态或表情片段会取消上一轮反应，不覆盖新选择', async () => {
  await click('成功');
  await advance(20);
  await click('失败');
  await advance(25);
  expectMascot('idle');
  await advance(20);
  expectMascot('error');
  await click('成功');
  await click('兴奋');
  await advance(100);
  expectMascot('idle');
  expect(fixture.playClip).toHaveBeenCalledExactlyOnceWith('excited', { force: true });
  await click('重新播放');
  expect(fixture.playClip).toHaveBeenCalledTimes(2);
  await click('戳一戳');
  expect(fixture.poke).toHaveBeenCalledOnce();
  expect(fixture.mount).toHaveBeenCalledOnce();
});

it('切换到下载状态会展示吃豆人预览并传递减少动态开关', async () => {
  await click('下载');
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(nodes(container).find((item) => item.props['data-pacman-download'])?.props).toMatchObject({
    'data-pacman-download': 'true',
    'data-reduce-motion': false,
  });
  const pokeBtn = nodes(container).find((item) => item.type === 'button' && text(item) === '戳一戳');
  expect(pokeBtn?.props.disabled).toBe(true);

  const reduceSwitch = nodes(container).find((item) => item.props.role === 'switch');
  expect(reduceSwitch).toBeDefined();
  await act(async () => { (reduceSwitch!.props.onClick as () => void)(); });
  expect(nodes(container).find((item) => item.props['data-pacman-download'])?.props).toMatchObject({
    'data-reduce-motion': true,
  });

  await click('回到待机');
  expectMascot('idle');
});
