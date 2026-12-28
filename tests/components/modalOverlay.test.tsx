/**
 * modalOverlay — 回归测试：ModalOverlay 面板动画。
 */
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  managerBackdropVariants, managerPanelVariants, panelMotion, surfaceTiming, useMotionLevel,
} from '../../src/utils/motion';
import { createHostRenderer, node, text } from './reactHostRenderer';

const cases = [true, false].flatMap((reduceMotion) => (
  [true, false].flatMap((quick) => (
    [true, false].map((draggable) => ({ reduceMotion, quick, draggable }))
  ))
));

describe('ModalOverlay 面板动画', () => {
  it.each(cases)('initial 里的属性都会被 animate 写回 (%o)', ({ reduceMotion, quick, draggable }) => {
    const { initial, animate } = panelMotion(reduceMotion, quick, draggable);
    // 漏写一个属性就会停在初始值：面板 opacity 0，看不见但仍可点击
    expect(Object.keys(animate).sort()).toEqual(Object.keys(initial).sort());
    expect(animate).toEqual({ opacity: 1, scale: 1 });
    expect(initial).not.toHaveProperty('x');
    expect(initial).not.toHaveProperty('y');
    expect(initial).not.toHaveProperty('transform');
    expect(initial.scale === 1).toBe(reduceMotion);
    if (reduceMotion) expect(panelMotion(true, quick, draggable).exit.scale).toBe(1);
  });

  it('入场仅缩放回弹，退场、快速预设和减少动效都不运行弹簧', () => {
    const full = surfaceTiming('full');
    expect(full.enter).toMatchObject({ default: { type: 'spring' }, opacity: full.fade });
    expect(full.exit).not.toHaveProperty('default');
    expect(surfaceTiming('full', true).enter).toEqual(full.fade);
    const reduced = surfaceTiming('reduced');
    expect(reduced.enter).toEqual(reduced.exit);
    expect(reduced.enter.duration).toBeLessThan(full.fade.duration!);
    for (const transition of Object.values(surfaceTiming('off'))) expect(transition.duration).toBe(0);
  });

  it('窗口共享偏好监听，系统、预设及性能模式实时生效，最后一个控件退出后停止订阅', async () => {
    const media = Object.assign(new EventTarget(), { matches: false });
    const rootElement = { dataset: {} as Record<string, string> };
    const observe = vi.fn(), disconnect = vi.fn();
    const remove = vi.spyOn(media, 'removeEventListener');
    let notify = () => {};
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('window', { matchMedia: () => media });
    vi.stubGlobal('document', { documentElement: rootElement });
    vi.stubGlobal('MutationObserver', class {
      constructor(callback: () => void) { notify = callback; }
      observe = observe;
      disconnect = disconnect;
    });
    function Sample({ active = true }: { active?: boolean }) {
      return <span>{useMotionLevel(active)}</span>;
    }
    const renderer = createHostRenderer();
    const container = node('root');
    const root = renderer.createRoot(container);
    try {
      expect(renderToStaticMarkup(<Sample />)).toContain('>off<');
      await act(async () => { renderer.updateContainer(<><Sample /><Sample /></>, root, null); });
      expect(text(container)).toBe('fullfull');
      expect(observe).toHaveBeenCalledExactlyOnceWith(rootElement, { attributeFilter: ['data-performance-mode', 'data-appearance-motion'] });
      await act(async () => { media.matches = true; media.dispatchEvent(new Event('change')); });
      expect(text(container)).toBe('reducedreduced');
      expect(managerPanelVariants.hidden().scale).toBe(1);
      await act(async () => { rootElement.dataset.performanceMode = ''; notify(); });
      expect(text(container)).toBe('offoff');
      expect(managerBackdropVariants.visible().transition.duration).toBe(0);
      expect(managerPanelVariants.exit().transition.duration).toBe(0);
      await act(async () => {
        delete rootElement.dataset.performanceMode;
        media.matches = false;
        rootElement.dataset.appearanceMotion = 'reduced';
        notify();
      });
      expect(text(container)).toBe('reducedreduced');
      await act(async () => { rootElement.dataset.appearanceMotion = 'enabled'; notify(); });
      expect(text(container)).toBe('fullfull');
      await act(async () => { renderer.updateContainer(<><Sample active={false} /><Sample /></>, root, null); });
      expect(text(container)).toBe('offfull');
      expect(disconnect).not.toHaveBeenCalled();
      await act(async () => { renderer.updateContainer(<Sample active={false} />, root, null); });
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(remove).toHaveBeenCalledExactlyOnceWith('change', expect.any(Function));
    } finally {
      await act(async () => { renderer.updateContainer(null, root, null); });
      vi.unstubAllGlobals();
    }
  });
});
