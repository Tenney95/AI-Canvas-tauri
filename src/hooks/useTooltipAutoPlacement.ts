/**
 * 将 data-tooltip 渲染到 body 下，避免被面板的 overflow 或 clip-path 截断。
 * 保留现有声明式 API，并统一处理四个方向的窗口边界碰撞。
 */
import { useEffect } from 'react';

type TooltipPosition = 'top' | 'bottom' | 'left' | 'right';

const TOOLTIP_GAP = 6;
const POINTER_GAP = 12;
const VIEWPORT_MARGIN = 8;
const SHOW_DELAY = 800;
const NEIGHBOR_DELAY_WINDOW = 320;
const NEIGHBOR_GAP = 16;

function isNeighbor(previous: DOMRect, next: DOMRect) {
  return Math.max(previous.left - next.right, next.left - previous.right,
    previous.top - next.bottom, next.top - previous.bottom) <= NEIGHBOR_GAP;
}

function findTooltipTarget(target: EventTarget | null): HTMLElement | null {
  return target instanceof Element
    ? target.closest<HTMLElement>('[data-tooltip]')
    : null;
}

function getPreferredPosition(element: HTMLElement): TooltipPosition {
  const position = element.dataset.tooltipPos;
  return position === 'bottom' || position === 'left' || position === 'right'
    ? position
    : 'top';
}

function getOppositePosition(position: TooltipPosition): TooltipPosition {
  switch (position) {
    case 'top': return 'bottom';
    case 'bottom': return 'top';
    case 'left': return 'right';
    case 'right': return 'left';
  }
}

function getAvailableSpace(position: TooltipPosition, targetRect: DOMRect): number {
  switch (position) {
    case 'top': return targetRect.top - VIEWPORT_MARGIN - TOOLTIP_GAP;
    case 'bottom': return window.innerHeight - targetRect.bottom - VIEWPORT_MARGIN - TOOLTIP_GAP;
    case 'left': return targetRect.left - VIEWPORT_MARGIN - TOOLTIP_GAP;
    case 'right': return window.innerWidth - targetRect.right - VIEWPORT_MARGIN - TOOLTIP_GAP;
  }
}

function resolvePosition(
  preferred: TooltipPosition,
  targetRect: DOMRect,
  tooltipRect: DOMRect,
): TooltipPosition {
  const opposite = getOppositePosition(preferred);
  const requiredSpace = preferred === 'top' || preferred === 'bottom'
    ? tooltipRect.height
    : tooltipRect.width;
  const preferredSpace = getAvailableSpace(preferred, targetRect);
  const oppositeSpace = getAvailableSpace(opposite, targetRect);

  return preferredSpace >= requiredSpace || preferredSpace >= oppositeSpace
    ? preferred
    : opposite;
}

// 视口比 tooltip 还窄时 max < min，此时要收敛到 min（贴左/上边）而不是 max，
// 与 utils/num 的 clamp 行为不同，故保留本地实现。
function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

function positionTooltip(tooltip: HTMLDivElement, target: HTMLElement, pointer?: { x: number; y: number } | null) {
  const tooltipRect = tooltip.getBoundingClientRect();
  if (pointer && target.dataset.tooltipAnchor === 'pointer') {
    const left = pointer.x + POINTER_GAP + tooltipRect.width <= window.innerWidth - VIEWPORT_MARGIN
      ? pointer.x + POINTER_GAP : pointer.x - tooltipRect.width - POINTER_GAP;
    const below = pointer.y + POINTER_GAP + tooltipRect.height <= window.innerHeight - VIEWPORT_MARGIN;
    const top = below ? pointer.y + POINTER_GAP : pointer.y - tooltipRect.height - POINTER_GAP;
    tooltip.style.left = `${Math.round(clamp(left, VIEWPORT_MARGIN, window.innerWidth - tooltipRect.width - VIEWPORT_MARGIN))}px`;
    tooltip.style.top = `${Math.round(clamp(top, VIEWPORT_MARGIN, window.innerHeight - tooltipRect.height - VIEWPORT_MARGIN))}px`;
    tooltip.dataset.position = below ? 'bottom' : 'top';
    return;
  }
  const targetRect = target.getBoundingClientRect();
  const position = resolvePosition(
    getPreferredPosition(target),
    targetRect,
    tooltipRect,
  );

  let left: number;
  let top: number;

  if (position === 'top' || position === 'bottom') {
    left = targetRect.left + (targetRect.width - tooltipRect.width) / 2;
    top = position === 'top'
      ? targetRect.top - tooltipRect.height - TOOLTIP_GAP
      : targetRect.bottom + TOOLTIP_GAP;
  } else {
    left = position === 'left'
      ? targetRect.left - tooltipRect.width - TOOLTIP_GAP
      : targetRect.right + TOOLTIP_GAP;
    top = targetRect.top + (targetRect.height - tooltipRect.height) / 2;
  }

  tooltip.style.left = `${Math.round(clamp(
    left,
    VIEWPORT_MARGIN,
    window.innerWidth - tooltipRect.width - VIEWPORT_MARGIN,
  ))}px`;
  tooltip.style.top = `${Math.round(clamp(
    top,
    VIEWPORT_MARGIN,
    window.innerHeight - tooltipRect.height - VIEWPORT_MARGIN,
  ))}px`;
  tooltip.dataset.position = position;
}

function updateTooltipContent(tooltip: HTMLDivElement, target: HTMLElement): boolean {
  const content = target.dataset.tooltip?.trim();
  if (!content) return false;

  const hint = target.dataset.tooltipHint?.trim();
  if (hint) {
    const hintElement = document.createElement('div');
    hintElement.className = 'app-tooltip__hint';
    hintElement.textContent = hint;
    const contentElement = document.createElement('div');
    contentElement.className = 'app-tooltip__body';
    contentElement.textContent = content.startsWith(`${hint}\n`) ? content.slice(hint.length + 1) : content;
    tooltip.replaceChildren(hintElement, contentElement);
    tooltip.removeAttribute('data-structured');
    return true;
  }

  const label = target.dataset.tooltipLabel?.trim();
  const action = target.dataset.tooltipAction?.trim();
  if (label && action) {
    const labelElement = document.createElement('span');
    labelElement.className = 'app-tooltip__label';
    labelElement.textContent = label;
    const actionElement = document.createElement('span');
    actionElement.className = 'app-tooltip__action';
    actionElement.textContent = action;
    tooltip.replaceChildren(labelElement, actionElement);
    tooltip.dataset.structured = 'true';
    return true;
  }

  tooltip.textContent = content;
  tooltip.removeAttribute('data-structured');
  return true;
}

export function useTooltipAutoPlacement() {
  useEffect(() => {
    const tooltip = document.createElement('div');
    tooltip.className = 'app-tooltip';
    tooltip.setAttribute('role', 'tooltip');
    tooltip.setAttribute('aria-hidden', 'true');
    document.body.appendChild(tooltip);

    let hoveredTarget: HTMLElement | null = null;
    let focusedTarget: HTMLElement | null = null;
    let activeTarget: HTMLElement | null = null;
    let showTimer: number | null = null;
    let lastHover: { rect: DOMRect; until: number } | null = null;
    let pointer: { x: number; y: number } | null = null;
    let positionFrame: number | null = null;
    const positionActiveTooltip = () => {
      if (activeTarget) positionTooltip(tooltip, activeTarget, hoveredTarget === activeTarget ? pointer : null);
    };
    const queuePosition = () => {
      if (positionFrame !== null || tooltip.dataset.open !== 'true') return;
      positionFrame = requestAnimationFrame(() => {
        positionFrame = null;
        if (tooltip.dataset.open === 'true') positionActiveTooltip();
      });
    };
    const activeTargetObserver = new MutationObserver(() => {
      if (!activeTarget) return;
      if (!updateTooltipContent(tooltip, activeTarget)) {
        hideTooltip();
        return;
      }
      if (tooltip.dataset.open === 'true') positionActiveTooltip();
    });

    const clearShowTimer = () => {
      if (showTimer === null) return;
      window.clearTimeout(showTimer);
      showTimer = null;
    };

    function hideTooltip() {
      clearShowTimer();
      if (positionFrame !== null) { cancelAnimationFrame(positionFrame); positionFrame = null; }
      tooltip.removeAttribute('data-open');
      tooltip.removeAttribute('data-instant');
      tooltip.setAttribute('aria-hidden', 'true');
    }

    const showTooltip = () => {
      showTimer = null;
      if (!activeTarget?.isConnected) {
        hideTooltip();
        return;
      }

      if (!updateTooltipContent(tooltip, activeTarget)) {
        hideTooltip();
        return;
      }

      tooltip.setAttribute('data-open', 'true');
      tooltip.setAttribute('aria-hidden', 'false');
      positionActiveTooltip();
    };

    const activateTarget = (nextTarget: HTMLElement | null) => {
      if (nextTarget === activeTarget) return;

      hideTooltip();
      activeTargetObserver.disconnect();
      activeTarget = nextTarget;
      if (!activeTarget) return;

      activeTargetObserver.observe(activeTarget, {
        attributes: true,
        attributeFilter: ['data-tooltip', 'data-tooltip-hint', 'data-tooltip-label', 'data-tooltip-action', 'data-tooltip-pos', 'data-tooltip-anchor'],
      });
      // 鼠标扫过相邻按钮时可以接着看提示。大卡片的跟随提示仍要停留后再显示。
      if (lastHover && Date.now() < lastHover.until && activeTarget === hoveredTarget
        && activeTarget.dataset.tooltipAnchor !== 'pointer'
        && isNeighbor(lastHover.rect, activeTarget.getBoundingClientRect())) {
        lastHover = null;
        tooltip.setAttribute('data-instant', '');
        showTooltip();
        return;
      }
      lastHover = null;
      showTimer = window.setTimeout(showTooltip, SHOW_DELAY);
    };

    const syncActiveTarget = () => {
      activateTarget(hoveredTarget ?? focusedTarget);
      queuePosition();
    };

    const handlePointerOver = (event: PointerEvent) => {
      hoveredTarget = findTooltipTarget(event.target);
      pointer = { x: event.clientX, y: event.clientY };
      syncActiveTarget();
    };

    const handlePointerOut = (event: PointerEvent) => {
      const nextTarget = findTooltipTarget(event.relatedTarget);
      if (nextTarget === hoveredTarget) return;
      if (hoveredTarget && hoveredTarget === activeTarget && tooltip.dataset.open === 'true'
        && hoveredTarget.dataset.tooltipAnchor !== 'pointer') {
        lastHover = { rect: hoveredTarget.getBoundingClientRect(), until: Date.now() + NEIGHBOR_DELAY_WINDOW };
      }
      hoveredTarget = nextTarget;
      pointer = nextTarget ? { x: event.clientX, y: event.clientY } : null;
      syncActiveTarget();
    };

    const handlePointerMove = (event: PointerEvent) => {
      if (!hoveredTarget || hoveredTarget !== activeTarget || activeTarget.dataset.tooltipAnchor !== 'pointer') return;
      pointer = { x: event.clientX, y: event.clientY };
      queuePosition();
    };

    const handleFocusIn = (event: FocusEvent) => {
      focusedTarget = findTooltipTarget(event.target);
      syncActiveTarget();
    };

    const handleFocusOut = (event: FocusEvent) => {
      focusedTarget = findTooltipTarget(event.relatedTarget);
      syncActiveTarget();
    };

    const handleClick = () => {
      lastHover = null;
      hideTooltip();
    };

    const refreshActiveTooltip = () => {
      if (!activeTarget?.isConnected) {
        hoveredTarget = null;
        focusedTarget = null;
        activateTarget(null);
        return;
      }
      if (tooltip.dataset.open === 'true') positionActiveTooltip();
    };

    document.addEventListener('pointerover', handlePointerOver);
    document.addEventListener('pointerout', handlePointerOut);
    document.addEventListener('pointermove', handlePointerMove);
    document.addEventListener('focusin', handleFocusIn);
    document.addEventListener('focusout', handleFocusOut);
    document.addEventListener('click', handleClick, true);
    document.addEventListener('contextmenu', handleClick, true);
    window.addEventListener('resize', refreshActiveTooltip);
    window.addEventListener('scroll', refreshActiveTooltip, true);

    return () => {
      clearShowTimer();
      if (positionFrame !== null) cancelAnimationFrame(positionFrame);
      activeTargetObserver.disconnect();
      document.removeEventListener('pointerover', handlePointerOver);
      document.removeEventListener('pointerout', handlePointerOut);
      document.removeEventListener('pointermove', handlePointerMove);
      document.removeEventListener('focusin', handleFocusIn);
      document.removeEventListener('focusout', handleFocusOut);
      document.removeEventListener('click', handleClick, true);
      document.removeEventListener('contextmenu', handleClick, true);
      window.removeEventListener('resize', refreshActiveTooltip);
      window.removeEventListener('scroll', refreshActiveTooltip, true);
      tooltip.remove();
    };
  }, []);
}
