import { calcAnchoredPosition } from '../../utils/popupPosition';

/** 先把菜单贴到按钮旁，滚动或尺寸变化时再跟着调整。 */
export function trackModelMenuPosition(
  trigger: HTMLElement, menu: HTMLElement, { gap = 4, minLayer = 300 } = {},
): () => void {
  // Leave the same space as Select for the neck to stretch and separate.
  const distance = menu.dataset.liquidMenu !== undefined ? 12 : gap;
  const update = () => {
    const rect = trigger.getBoundingClientRect();
    const availableHeight = Math.max(0, Math.max(rect.top, window.innerHeight - rect.bottom) - distance - 8);
    menu.style.width = `${Math.min(380, Math.max(0, window.innerWidth - 16))}px`;
    menu.style.maxHeight = `${Math.min(360, availableHeight)}px`;
    let layer = minLayer;
    for (let parent = trigger.parentElement; parent; parent = parent.parentElement) {
      const value = Number.parseInt(window.getComputedStyle(parent).zIndex, 10);
      if (Number.isFinite(value)) layer = Math.max(layer, value + 1);
    }
    menu.style.zIndex = String(layer);
    const position = calcAnchoredPosition(rect, menu.offsetWidth, menu.offsetHeight, distance, 8);
    menu.style.left = `${position.left}px`;
    menu.style.top = `${position.top}px`;
    menu.dataset.placement = position.placement;
  };

  update();
  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
  observer?.observe(menu);
  observer?.observe(trigger);
  window.addEventListener('resize', update);
  document.addEventListener('scroll', update, true);
  return () => {
    observer?.disconnect();
    window.removeEventListener('resize', update);
    document.removeEventListener('scroll', update, true);
  };
}
