import { useSyncExternalStore, type RefObject } from 'react';

// 与 liquid-glass.css 的 @scope 保持一致。按实际 DOM 区分节点和浮窗，
// 仅由节点控件打开的菜单随触发器继承普通材质。
export const PLAIN_GLASS_SCOPE = '.canvas-drawing-root .react-flow__node, [data-plain-menu]';
type GlassAnchor = RefObject<HTMLElement | null> | HTMLElement | null;

// 每个窗口使用自己的外观快照。只通知模式变化，普通配色编辑不会重绘全部 Select。
const listeners = new Set<() => void>();

export function applyLiquidGlassMode(root: HTMLElement, enabled: boolean) {
  const mode = enabled ? 'on' : 'off';
  if (root.dataset.liquidGlass === mode) return;
  root.dataset.liquidGlass = mode;
  listeners.forEach(listener => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

const getServerSnapshot = () => false;

export function useLiquidGlassEnabled(anchor?: GlassAnchor) {
  return useSyncExternalStore(subscribe, () => {
    if (document.documentElement?.dataset?.liquidGlass !== 'on') return false;
    const host = anchor && 'current' in anchor ? anchor.current : anchor;
    return !host?.closest(PLAIN_GLASS_SCOPE);
  }, getServerSnapshot);
}
