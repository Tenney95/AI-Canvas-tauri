import { useSyncExternalStore } from 'react';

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

const getSnapshot = () => document.documentElement?.dataset?.liquidGlass === 'on';
const getServerSnapshot = () => false;

export function useLiquidGlassEnabled() {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
