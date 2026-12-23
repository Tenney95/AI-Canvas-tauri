import { calcAnchoredPosition } from '../../utils/popupPosition';

/** 先把菜单贴到按钮旁，滚动或尺寸变化时再跟着调整。 */
export function trackModelMenuPosition(
  trigger: HTMLElement, menu: HTMLElement, { minLayer = 300 } = {},
  onPosition?: (rect: DOMRect) => void,
): () => void {
  // Leave the same space as Select for the neck to stretch and separate.
  const distance = 12;
  const update = () => {
    // A ResizeObserver notification may land mid-stretch. Measure the resting
    // button without its spring offset, preserving any ancestor canvas zoom.
    const pull = trigger.style?.removeProperty('--select-pull');
    const squeeze = trigger.style?.removeProperty('--select-squeeze');
    const rect = trigger.getBoundingClientRect();
    if (pull) trigger.style.setProperty('--select-pull', pull);
    if (squeeze) trigger.style.setProperty('--select-squeeze', squeeze);
    onPosition?.(rect);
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
  const onScroll = (event: Event) => {
    if (event.target !== document && event.target instanceof Element && menu.contains(event.target)) return;
    update();
  };
  document.addEventListener('scroll', onScroll, true);
  return () => {
    observer?.disconnect();
    window.removeEventListener('resize', update);
    document.removeEventListener('scroll', onScroll, true);
  };
}
