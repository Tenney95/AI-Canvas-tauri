import { sweepFrom, sweepPage } from '../../vendor/liquid-glass/glass-sweep';

/**
 * 明暗切换的扫光过渡，沿用 Liquid Glass UI 的 Sweep（来源见 vendor/liquid-glass/SOURCE.md）。
 * 仅在本窗口开启液体玻璃、允许动效且非性能模式时播放；配色沿用上游按页面明暗选择的默认色板。
 */
function canSweepTheme(): boolean {
  if (typeof document === 'undefined') return false;
  const root = document.documentElement;
  return root.dataset.liquidGlass === 'on'
    && root.dataset.appearanceMotion !== 'reduced'
    && !root.hasAttribute('data-performance-mode');
}

/**
 * 从触发按钮所在位置发起扫光，在视图过渡内同步执行 `change` 完成换肤。
 * 返回 false 表示未播放（条件不满足、明暗未变化或已有扫光进行中），调用方应直接执行切换。
 * `change` 返回的 Promise 会被等待（上游上限 200ms），可用于等待异步提交的换肤。
 */
export function sweepTheme(control: Element | null | undefined, nextMode: 'dark' | 'light', change: () => unknown): boolean {
  if (!control || !canSweepTheme()) return false;
  if (document.documentElement.dataset.theme === nextMode) return false;
  return sweepPage({ ...sweepFrom(control), work: Promise.resolve(), change });
}
