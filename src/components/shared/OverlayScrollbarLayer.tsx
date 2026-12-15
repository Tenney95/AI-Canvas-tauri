/**
 * 在 Portal 层绘制跨平台覆盖式滚动条，跟踪目标容器滚动、尺寸和指针拖拽状态。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import {
  getScrollClipBounds,
  getScrollEdgeAxes,
  getScrollThumbGeometry,
  getScrollViewportBounds,
  hasScrollRange,
  type ScrollAxes,
  type ScrollViewportBounds,
} from './overlayScrollbarGeometry';

const ACTIVE_VISIBILITY_MS = 750;
const EDGE_INSET = 2;
const HIT_SIZE = 8;
const SCROLL_INTENT_WINDOW_MS = 300;
const DISCOVERY_RECHECK_MS = 500;
const DISCONNECTED_TARGET_SWEEP_MS = 5000;
const DISCOVERY_EXCLUSION_SELECTOR = '[data-overlay-scrollbar="off"], .react-flow__node';
// 普通菜单由外层滚动，玻璃菜单由内层滚动。只跳过对应容器，保留独立的嵌套编辑区。
const COMPACT_SCROLL_TARGETS = [
  '.ui-model-menu__surface', '.ui-model-menu', '.model-dropdown', '.glass-select__list', '.glass-select__content',
  '.ui-menu:not([role="dialog"])', '[role="menu"]', '.slash-command-menu',
  '[role="tablist"]:not([aria-orientation="vertical"])', '.crop-aspect-bar', '.matting-toolbar',
].join(', ');
const SCROLL_KEYS = new Set([
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'End',
  'Home',
  'PageDown',
  'PageUp',
  ' ',
]);

type ScrollAxis = 'vertical' | 'horizontal';

interface DragState {
  axis: ScrollAxis;
  pointerId: number;
  thumb: HTMLDivElement;
  startPointer: number;
  startScroll: number;
  maxScroll: number;
  maxTravel: number;
}

interface ScrollbarOverlayProps {
  target: HTMLElement;
  getScrollIntent: (target: HTMLElement) => ScrollAxes;
  firstScroll: ScrollAxes;
}

interface ScrollTargetEntry {
  id: number;
  target: HTMLElement;
  firstScroll: ScrollAxes;
}

interface OverlayHost {
  element: HTMLElement;
  isRoot: boolean;
}

const NO_AXES: ScrollAxes = { vertical: false, horizontal: false };
const VERTICAL: ScrollAxes = { vertical: true, horizontal: false };
const HORIZONTAL: ScrollAxes = { vertical: false, horizontal: true };

function createsOverlayContainingBlock(element: HTMLElement): boolean {
  const style = window.getComputedStyle(element);
  const overflow = `${style.overflow} ${style.overflowX} ${style.overflowY}`;
  const isScrollingContainer = /\b(auto|scroll|overlay)\b/.test(overflow);
  if (isScrollingContainer) return false;

  const isPositionedStackingContext = style.position !== 'static' && style.zIndex !== 'auto';
  const hasContainingBlockEffect = style.transform !== 'none'
    || style.perspective !== 'none'
    || style.filter !== 'none'
    || style.backdropFilter !== 'none'
    || /\b(paint|layout|strict|content)\b/.test(style.contain)
    || /\b(transform|perspective|filter)\b/.test(style.willChange);

  return isPositionedStackingContext || hasContainingBlockEffect;
}

function getOverlayHost(target: HTMLElement): OverlayHost {
  let candidate = target.parentElement;
  while (candidate && candidate !== document.body && candidate !== document.documentElement) {
    if (createsOverlayContainingBlock(candidate)) {
      return { element: candidate, isRoot: false };
    }
    candidate = candidate.parentElement;
  }

  return { element: document.body, isRoot: true };
}

function isVisiblyActive(target: HTMLElement): boolean {
  if (!target.isConnected || target.getClientRects().length === 0) return false;

  let current: HTMLElement | null = target;
  while (current) {
    if (current.hidden || current.getAttribute('aria-hidden') === 'true') return false;
    const style = window.getComputedStyle(current);
    if (
      style.display === 'none'
      || style.visibility === 'hidden'
      || style.visibility === 'collapse'
      || style.contentVisibility === 'hidden'
      || Number(style.opacity) <= 0.01
    ) return false;
    current = current.parentElement;
  }

  return true;
}

function getPotentialScrollAxes(target: HTMLElement): ScrollAxes {
  if (!target.isConnected || target.clientWidth <= 0 || target.clientHeight <= 0) return NO_AXES;

  const vertical = hasScrollRange(target.clientHeight, target.scrollHeight);
  const horizontal = hasScrollRange(target.clientWidth, target.scrollWidth);
  if ((!vertical && !horizontal) || target.matches(COMPACT_SCROLL_TARGETS)) return NO_AXES;
  const style = window.getComputedStyle(target);
  const allowsVerticalScroll = /^(auto|scroll|overlay)$/.test(style.overflowY);
  const allowsHorizontalScroll = /^(auto|scroll|overlay)$/.test(style.overflowX);

  return {
    vertical: allowsVerticalScroll && vertical,
    horizontal: allowsHorizontalScroll && horizontal,
  };
}

function getScrollAxes(target: HTMLElement): ScrollAxes {
  return isVisiblyActive(target) ? getPotentialScrollAxes(target) : NO_AXES;
}

function hasScrollableAxis(axes: ScrollAxes): boolean {
  return axes.vertical || axes.horizontal;
}

function isSameAxes(left: ScrollAxes, right: ScrollAxes): boolean {
  return left.vertical === right.vertical && left.horizontal === right.horizontal;
}

function ScrollbarOverlay({ target, getScrollIntent, firstScroll }: ScrollbarOverlayProps) {
  const targetRef = useRef(target);
  const layerRef = useRef<HTMLDivElement>(null);
  const verticalThumbRef = useRef<HTMLDivElement>(null);
  const horizontalThumbRef = useRef<HTMLDivElement>(null);
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const hoveredThumbRef = useRef<HTMLDivElement | null>(null);
  const firstScrollRef = useRef(firstScroll);
  const viewportRef = useRef<{ bounds: ScrollViewportBounds; axes: ScrollAxes } | null>(null);
  const lastScrollPositionRef = useRef({ left: target.scrollLeft, top: target.scrollTop });
  const [axes, setAxes] = useState<ScrollAxes>(NO_AXES);
  const [visible, setVisible] = useState<ScrollAxes>(NO_AXES);
  const [dragAxis, setDragAxis] = useState<ScrollAxis | null>(null);
  const overlayHost = getOverlayHost(target);

  // 透镜由按需加载的 LiquidGlassControls 接管。所有结束路径都通过 dragAxis 归位。
  useLayoutEffect(() => {
    if (!dragAxis || document.documentElement.dataset.liquidGlass !== 'on') return;
    const thumb = dragAxis === 'vertical' ? verticalThumbRef.current : horizontalThumbRef.current;
    if (!thumb) return;
    const notify = (pressed: boolean) => {
      document.dispatchEvent(new CustomEvent('ui-scrollbar-drag', { detail: { thumb, pressed } }));
    };
    notify(true);
    return () => notify(false);
  }, [dragAxis, overlayHost.element]);

  const clearHideTimer = useCallback(() => {
    if (!hideTimerRef.current) return;
    clearTimeout(hideTimerRef.current);
    hideTimerRef.current = null;
  }, []);

  const reveal = useCallback((next: ScrollAxes) => {
    if (!hasScrollableAxis(next) || dragRef.current || hoveredThumbRef.current) return;
    clearHideTimer();
    setVisible(current => isSameAxes(current, next) ? current : next);
    hideTimerRef.current = setTimeout(() => {
      hideTimerRef.current = null;
      setVisible(NO_AXES);
    }, ACTIVE_VISIBILITY_MS);
  }, [clearHideTimer]);

  const stopDrag = useCallback(() => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    setDragAxis(null);
    if (drag.thumb.hasPointerCapture(drag.pointerId)) {
      drag.thumb.releasePointerCapture(drag.pointerId);
    }
  }, []);

  const applyGeometry = useCallback(() => {
    const potentialAxes = getScrollAxes(target);
    const viewport = getScrollViewportBounds(target);
    const clip = getScrollClipBounds(target, viewport);
    const nextAxes = clip.width > 0 && clip.height > 0 ? potentialAxes : NO_AXES;
    viewportRef.current = hasScrollableAxis(nextAxes) ? { bounds: viewport, axes: nextAxes } : null;
    setAxes((current) => (isSameAxes(current, nextAxes) ? current : nextAxes));

    if (!hasScrollableAxis(nextAxes)) {
      clearHideTimer();
      stopDrag();
      hoveredThumbRef.current = null;
      setVisible(NO_AXES);
      return;
    }

    const layer = layerRef.current;
    if (!layer) return;
    const layerRect = layer.getBoundingClientRect();
    const layerScaleX = layer.offsetWidth > 0 ? layerRect.width / layer.offsetWidth : 1;
    const layerScaleY = layer.offsetHeight > 0 ? layerRect.height / layer.offsetHeight : 1;
    const toLayerX = (viewportX: number) => (viewportX - layerRect.left) / layerScaleX;
    const toLayerY = (viewportY: number) => (viewportY - layerRect.top) / layerScaleY;
    const style = window.getComputedStyle(target);
    const endGap = style.resize !== 'none' ? 14 : nextAxes.vertical && nextAxes.horizontal ? HIT_SIZE : 0;
    const bottomRight = parseFloat(style.borderBottomRightRadius);
    const vertical = nextAxes.vertical ? getScrollThumbGeometry(
      viewport.height, target.clientHeight, target.scrollHeight, target.scrollTop, endGap,
      Math.max(parseFloat(style.borderTopRightRadius), bottomRight) * viewport.height / target.clientHeight,
    ) : undefined;
    const horizontal = nextAxes.horizontal ? getScrollThumbGeometry(
      viewport.width, target.clientWidth, target.scrollWidth, target.scrollLeft, endGap,
      Math.max(parseFloat(style.borderBottomLeftRadius), bottomRight) * viewport.width / target.clientWidth,
    ) : undefined;

    layer.style.setProperty('--overlay-scrollbar-clip-top', `${Math.max(0, toLayerY(clip.top))}px`);
    layer.style.setProperty('--overlay-scrollbar-clip-right', `${Math.max(0, (layerRect.right - clip.right) / layerScaleX)}px`);
    layer.style.setProperty('--overlay-scrollbar-clip-bottom', `${Math.max(0, (layerRect.bottom - clip.bottom) / layerScaleY)}px`);
    layer.style.setProperty('--overlay-scrollbar-clip-left', `${Math.max(0, toLayerX(clip.left))}px`);

    if (vertical && verticalThumbRef.current) {
      const thumb = verticalThumbRef.current;
      thumb.style.setProperty('--overlay-scrollbar-hit-size', `${HIT_SIZE / layerScaleX}px`);
      thumb.style.setProperty('--overlay-scrollbar-x', `${toLayerX(viewport.right - EDGE_INSET - HIT_SIZE)}px`);
      thumb.style.setProperty('--overlay-scrollbar-y', `${toLayerY(viewport.top + vertical.offset)}px`);
      thumb.style.setProperty('--overlay-scrollbar-size', `${vertical.length / layerScaleY}px`);
    }

    if (horizontal && horizontalThumbRef.current) {
      const thumb = horizontalThumbRef.current;
      thumb.style.setProperty('--overlay-scrollbar-hit-size', `${HIT_SIZE / layerScaleY}px`);
      thumb.style.setProperty('--overlay-scrollbar-x', `${toLayerX(viewport.left + horizontal.offset)}px`);
      thumb.style.setProperty('--overlay-scrollbar-y', `${toLayerY(viewport.bottom - EDGE_INSET - HIT_SIZE)}px`);
      thumb.style.setProperty('--overlay-scrollbar-size', `${horizontal.length / layerScaleX}px`);
    }

    const drag = dragRef.current;
    if (drag && !(drag.axis === 'vertical' ? nextAxes.vertical : nextAxes.horizontal)) {
      stopDrag();
      hoveredThumbRef.current = null;
      setVisible(NO_AXES);
    }

    return { vertical, horizontal };
  }, [clearHideTimer, stopDrag, target]);

  useLayoutEffect(() => {
    let geometryFrame = requestAnimationFrame(() => {
      geometryFrame = 0;
      // 新容器可能在用户第一次滚动时才被发现，初次测量后只补显该轴。
      if (applyGeometry()) reveal(firstScrollRef.current);
      firstScrollRef.current = NO_AXES;
    });

    const scheduleGeometry = () => {
      if (geometryFrame) return;
      geometryFrame = requestAnimationFrame(() => {
        geometryFrame = 0;
        applyGeometry();
      });
    };

    const handleScroll = () => {
      const nextScrollPosition = { left: target.scrollLeft, top: target.scrollTop };
      const previous = lastScrollPositionRef.current;
      lastScrollPositionRef.current = nextScrollPosition;
      scheduleGeometry();
      const available = viewportRef.current?.axes;
      if (hasScrollableAxis(getScrollIntent(target))) {
        reveal({
          vertical: available?.vertical !== false && nextScrollPosition.top !== previous.top,
          horizontal: available?.horizontal !== false && nextScrollPosition.left !== previous.left,
        });
      }
    };
    const handleEdgeApproach = (event: PointerEvent) => {
      const viewport = viewportRef.current;
      if (!viewport || event.pointerType === 'touch' || event.buttons || dragRef.current) return;
      const near = getScrollEdgeAxes(viewport.bounds, viewport.axes, event.clientX, event.clientY);
      if (!hasScrollableAxis(near)) return;
      // 子滚动区靠近父容器边缘时，只唤起当前层的滑块。
      if (event.target instanceof Element && event.target.closest('[data-overlay-scrollbar]') !== target) return;
      reveal(near);
    };
    const handleWindowBlur = () => {
      stopDrag();
      hoveredThumbRef.current = null;
      clearHideTimer();
      setVisible(NO_AXES);
    };
    const resizeObserver = new ResizeObserver(scheduleGeometry);
    const observedChildren = new Set<Element>();
    const observeContentChildren = () => {
      for (const child of observedChildren) {
        if (child.parentElement === target) continue;
        resizeObserver.unobserve(child);
        observedChildren.delete(child);
      }
      for (const child of target.children) {
        if (child.matches('.ui-scrollbar') || observedChildren.has(child)) continue;
        resizeObserver.observe(child);
        observedChildren.add(child);
      }
    };
    const geometryObserver = new MutationObserver((records) => {
      // 父滚动区可能包含子滚动条的 Portal；忽略浮层自身的几何写入，防止逐帧反馈。
      const hasContentChange = records.some((record) => {
        const element = record.target instanceof Element ? record.target : record.target.parentElement;
        return !element?.closest('.ui-scrollbar');
      });
      if (!hasContentChange) return;
      observeContentChildren();
      scheduleGeometry();
    });
    const positionAncestors: HTMLElement[] = [];

    target.addEventListener('scroll', handleScroll, { passive: true });
    target.addEventListener('pointerenter', scheduleGeometry);
    target.addEventListener('pointermove', handleEdgeApproach, { passive: true });
    target.addEventListener('input', scheduleGeometry, true);
    target.addEventListener('load', scheduleGeometry, true);
    window.addEventListener('resize', scheduleGeometry, { passive: true });
    window.addEventListener('scroll', scheduleGeometry, { passive: true });
    window.addEventListener('blur', handleWindowBlur);
    resizeObserver.observe(target);
    observeContentChildren();
    geometryObserver.observe(target, {
      attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'open'],
      attributes: true,
      characterData: true,
      childList: true,
      subtree: true,
    });
    let positionAncestor: HTMLElement | null = target.parentElement;
    while (positionAncestor) {
      positionAncestors.push(positionAncestor);
      positionAncestor.addEventListener('scroll', scheduleGeometry, { passive: true });
      resizeObserver.observe(positionAncestor);
      geometryObserver.observe(positionAncestor, {
        attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'open'],
        attributes: true,
      });
      positionAncestor = positionAncestor.parentElement;
    }

    return () => {
      target.removeEventListener('scroll', handleScroll);
      target.removeEventListener('pointerenter', scheduleGeometry);
      target.removeEventListener('pointermove', handleEdgeApproach);
      target.removeEventListener('input', scheduleGeometry, true);
      target.removeEventListener('load', scheduleGeometry, true);
      window.removeEventListener('resize', scheduleGeometry);
      window.removeEventListener('scroll', scheduleGeometry);
      window.removeEventListener('blur', handleWindowBlur);
      positionAncestors.forEach((ancestor) => ancestor.removeEventListener('scroll', scheduleGeometry));
      resizeObserver.disconnect();
      geometryObserver.disconnect();
      if (geometryFrame) cancelAnimationFrame(geometryFrame);
      clearHideTimer();
      stopDrag();
      hoveredThumbRef.current = null;
    };
  }, [applyGeometry, clearHideTimer, getScrollIntent, overlayHost.element, reveal, stopDrag, target]);

  const startDrag = useCallback((axis: ScrollAxis, event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary || dragRef.current) return;
    const thumb = event.currentTarget;
    const geometry = applyGeometry()?.[axis];
    if (!geometry || geometry.maxTravel <= 0 || geometry.maxScroll <= 0) return;

    event.preventDefault();
    event.stopPropagation();
    thumb.setPointerCapture(event.pointerId);
    dragRef.current = {
      axis,
      pointerId: event.pointerId,
      thumb,
      startPointer: axis === 'vertical' ? event.clientY : event.clientX,
      startScroll: axis === 'vertical' ? target.scrollTop : target.scrollLeft,
      maxScroll: geometry.maxScroll,
      maxTravel: geometry.maxTravel,
    };
    setDragAxis(axis);
    clearHideTimer();
    setVisible(axis === 'vertical' ? VERTICAL : HORIZONTAL);
  }, [applyGeometry, clearHideTimer, target]);

  const handlePointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId || drag.maxTravel <= 0) return;

    const pointer = drag.axis === 'vertical' ? event.clientY : event.clientX;
    const nextScroll = Math.max(0, Math.min(
      drag.maxScroll,
      drag.startScroll + ((pointer - drag.startPointer) / drag.maxTravel) * drag.maxScroll,
    ));
    const scrollTarget = targetRef.current;
    if (drag.axis === 'vertical') scrollTarget.scrollTop = nextScroll;
    else scrollTarget.scrollLeft = nextScroll;
  }, []);

  const finishDrag = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (drag?.pointerId !== event.pointerId) return;
    stopDrag();
    reveal(drag.axis === 'vertical' ? VERTICAL : HORIZONTAL);
  }, [reveal, stopDrag]);

  const handleThumbPointerEnter = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'touch') return;
    hoveredThumbRef.current = event.currentTarget;
    clearHideTimer();
    setVisible(event.currentTarget === verticalThumbRef.current ? VERTICAL : HORIZONTAL);
  }, [clearHideTimer]);

  const handleThumbPointerLeave = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (hoveredThumbRef.current !== event.currentTarget) return;
    hoveredThumbRef.current = null;
    reveal(event.currentTarget === verticalThumbRef.current ? VERTICAL : HORIZONTAL);
  }, [reveal]);

  return createPortal(
    <div
      ref={layerRef}
      className={`ui-scrollbar${overlayHost.isRoot ? ' ui-scrollbar--root' : ''}`}
      data-overlay-scrollbar="off"
      aria-hidden="true"
    >
      <div
        ref={verticalThumbRef}
        className={`ui-scrollbar__thumb ui-scrollbar__thumb--vertical${axes.vertical ? '' : ' is-unavailable'}${axes.vertical && visible.vertical ? ' is-visible' : ''}${dragAxis === 'vertical' ? ' is-dragging' : ''}`}
        onPointerDown={(event) => startDrag('vertical', event)}
        onPointerMove={handlePointerMove}
        onPointerUp={finishDrag}
        onPointerCancel={finishDrag}
        onLostPointerCapture={finishDrag}
        onPointerEnter={handleThumbPointerEnter}
        onPointerLeave={handleThumbPointerLeave}
      />
      <div
        ref={horizontalThumbRef}
        className={`ui-scrollbar__thumb ui-scrollbar__thumb--horizontal${axes.horizontal ? '' : ' is-unavailable'}${axes.horizontal && visible.horizontal ? ' is-visible' : ''}${dragAxis === 'horizontal' ? ' is-dragging' : ''}`}
        onPointerDown={(event) => startDrag('horizontal', event)}
        onPointerMove={handlePointerMove}
        onPointerUp={finishDrag}
        onPointerCancel={finishDrag}
        onLostPointerCapture={finishDrag}
        onPointerEnter={handleThumbPointerEnter}
        onPointerLeave={handleThumbPointerLeave}
      />
    </div>,
    overlayHost.element,
  );
}

export default function OverlayScrollbarLayer() {
  const knownTargetsRef = useRef(new Map<HTMLElement, ScrollTargetEntry>());
  const nextTargetIdRef = useRef(1);
  const [targets, setTargets] = useState<ScrollTargetEntry[]>([]);
  const inputRef = useRef<{ path: WeakSet<EventTarget>; time: number; axes: ScrollAxes } | null>(null);
  const getScrollIntent = useCallback((target: HTMLElement) => {
    const input = inputRef.current;
    return input && performance.now() - input.time <= SCROLL_INTENT_WINDOW_MS && input.path.has(target)
      ? input.axes : NO_AXES;
  }, []);

  useEffect(() => {
    const knownTargets = knownTargetsRef.current;
    const inspectedTargets = new WeakMap<HTMLElement, number>();
    let initialScanFrame = 0;
    let initialScanIdle: number | null = null;

    const publishTargets = (targetsChanged = false, sweep = false) => {
      if (!targetsChanged && !sweep) return;
      for (const target of knownTargets.keys()) {
        if (target.isConnected && !target.closest(DISCOVERY_EXCLUSION_SELECTOR)) continue;
        if (target.getAttribute('data-overlay-scrollbar') === 'managed') {
          target.removeAttribute('data-overlay-scrollbar');
        }
        knownTargets.delete(target);
        targetsChanged = true;
      }
      if (targetsChanged) setTargets(Array.from(knownTargets.values()));
    };

    const registerTarget = (element: HTMLElement, forceRecheck = false, firstScroll = NO_AXES): boolean => {
      if (knownTargets.has(element)) return false;
      const now = performance.now();
      const inspectedAt = inspectedTargets.get(element);
      if (!forceRecheck && inspectedAt !== undefined && now - inspectedAt < DISCOVERY_RECHECK_MS) return false;
      inspectedTargets.set(element, now);
      const available = getPotentialScrollAxes(element);
      if (!hasScrollableAxis(available)) return false;

      knownTargets.set(element, {
        id: nextTargetIdRef.current++,
        target: element,
        firstScroll: hasScrollableAxis(firstScroll) && !(available.vertical && available.horizontal)
          ? available : firstScroll,
      });
      element.setAttribute('data-overlay-scrollbar', 'managed');
      return true;
    };

    const registerTargetAndAncestors = (element: HTMLElement, forceRecheck = false): boolean => {
      if (element.closest(DISCOVERY_EXCLUSION_SELECTOR)) return false;

      let changed = false;
      let candidate: HTMLElement | null = element;
      while (candidate) {
        changed = registerTarget(candidate, forceRecheck) || changed;
        candidate = candidate.parentElement;
      }
      return changed;
    };

    const getClosestHtmlElement = (target: EventTarget | null): HTMLElement | null => {
      let element = target instanceof Element ? target : null;
      while (element && !(element instanceof HTMLElement)) element = element.parentElement;
      return element instanceof HTMLElement ? element : null;
    };

    const discoverInitialTargets = () => {
      initialScanFrame = 0;
      initialScanIdle = null;
      const root = document.body;
      if (!root) return;

      let changed = registerTarget(root);
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
        acceptNode: (node) => (
          node instanceof HTMLElement && node.matches(DISCOVERY_EXCLUSION_SELECTOR)
            ? NodeFilter.FILTER_REJECT
            : NodeFilter.FILTER_ACCEPT
        ),
      });
      let candidate = walker.nextNode();
      while (candidate) {
        if (candidate instanceof HTMLElement) changed = registerTarget(candidate) || changed;
        candidate = walker.nextNode();
      }
      publishTargets(changed);
    };

    const handlePotentialScrollArea = (event: Event) => {
      const target = getClosestHtmlElement(event.target);
      publishTargets(target ? registerTargetAndAncestors(target) : false);
    };
    const handleFocusedScrollArea = (event: Event) => {
      const target = getClosestHtmlElement(event.target);
      publishTargets(target ? registerTargetAndAncestors(target, true) : false);
    };
    // 记录触点坐标，不持有可能已移除的触摸目标。
    let lastTouch: { x: number; y: number } | undefined;
    const trackTouch = (event: TouchEvent) => {
      const touch = event.touches[0];
      lastTouch = event.touches.length === 1 ? { x: touch.clientX, y: touch.clientY } : undefined;
    };
    // 只有首次发现的容器需要从输入方向推断滚动轴，已注册的容器用实际位移。
    const handleScrollInput = (event: WheelEvent | KeyboardEvent | TouchEvent) => {
      let horizontal: boolean;
      if ('key' in event) {
        if (!SCROLL_KEYS.has(event.key)) return;
        horizontal = event.key === 'ArrowLeft' || event.key === 'ArrowRight';
      } else if ('deltaX' in event) {
        horizontal = event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY);
      } else {
        const previous = lastTouch;
        trackTouch(event);
        if (!previous || !lastTouch) return;
        horizontal = Math.abs(lastTouch.x - previous.x) > Math.abs(lastTouch.y - previous.y);
      }
      inputRef.current = {
        time: performance.now(),
        path: new WeakSet(event.composedPath()),
        axes: horizontal ? HORIZONTAL : VERTICAL,
      };
    };
    const handleScrollCapture = (event: Event) => {
      const target = event.target instanceof Document ? document.scrollingElement : event.target;
      const changed = target instanceof HTMLElement
        && !target.closest(DISCOVERY_EXCLUSION_SELECTOR)
        && registerTarget(target, true, getScrollIntent(target));
      publishTargets(changed);
    };

    const captureOptions = { capture: true, passive: true } as const;
    document.addEventListener('wheel', handleScrollInput, captureOptions);
    document.addEventListener('touchstart', trackTouch, captureOptions);
    document.addEventListener('touchmove', handleScrollInput, captureOptions);
    document.addEventListener('keydown', handleScrollInput, captureOptions);
    document.addEventListener('scroll', handleScrollCapture, captureOptions);
    document.addEventListener('pointerover', handlePotentialScrollArea, true);
    document.addEventListener('focusin', handleFocusedScrollArea, true);
    document.addEventListener('input', handleFocusedScrollArea, true);
    const disconnectedTargetSweep = window.setInterval(
      () => publishTargets(false, true),
      DISCONNECTED_TARGET_SWEEP_MS,
    );
    if (typeof window.requestIdleCallback === 'function') {
      initialScanIdle = window.requestIdleCallback(discoverInitialTargets, { timeout: 500 });
    } else {
      initialScanFrame = requestAnimationFrame(discoverInitialTargets);
    }

    return () => {
      document.removeEventListener('wheel', handleScrollInput, true);
      document.removeEventListener('touchstart', trackTouch, true);
      document.removeEventListener('touchmove', handleScrollInput, true);
      document.removeEventListener('keydown', handleScrollInput, true);
      document.removeEventListener('scroll', handleScrollCapture, true);
      document.removeEventListener('pointerover', handlePotentialScrollArea, true);
      document.removeEventListener('focusin', handleFocusedScrollArea, true);
      document.removeEventListener('input', handleFocusedScrollArea, true);
      window.clearInterval(disconnectedTargetSweep);
      if (initialScanIdle !== null) window.cancelIdleCallback(initialScanIdle);
      if (initialScanFrame) cancelAnimationFrame(initialScanFrame);
      knownTargets.forEach((_, target) => {
        if (target.getAttribute('data-overlay-scrollbar') === 'managed') {
          target.removeAttribute('data-overlay-scrollbar');
        }
      });
      knownTargets.clear();
    };
  }, [getScrollIntent]);

  return (
    <>
      {targets.map(({ id, target, firstScroll }) => (
        <ScrollbarOverlay key={id} target={target} getScrollIntent={getScrollIntent} firstScroll={firstScroll} />
      ))}
    </>
  );
}
