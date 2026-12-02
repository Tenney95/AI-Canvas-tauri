import { useEffect, type PointerEvent, type RefObject } from 'react';

export interface ReorderDrag {
  id: string;
  pointerId: number;
  startX: number;
  startY: number;
  clientX: number;
  clientY: number;
  grabX: number;
  grabY: number;
  width: number;
  height: number;
  active: boolean;
  order: string[];
}

export function moveReorderPointer<T extends ReorderDrag>(
  event: PointerEvent<HTMLDivElement>,
  drag: T | null,
  onActivate: (drag: T) => void,
  onMove: (drag: T) => void,
) {
  if (!drag || drag.pointerId !== event.pointerId) return;
  drag.clientX = event.clientX;
  drag.clientY = event.clientY;
  if (!drag.active) {
    if (Math.hypot(drag.clientX - drag.startX, drag.clientY - drag.startY) < 6) return;
    drag.active = true;
    onActivate(drag);
  }
  event.preventDefault();
  onMove(drag);
}

export function releaseReorderDrag<T extends ReorderDrag>(
  session: RefObject<T | null>, container: HTMLDivElement | null, pointerId?: number,
) {
  const drag = session.current;
  if (!drag || (pointerId !== undefined && drag.pointerId !== pointerId)) return null;
  // 先结束会话，释放指针时的 lostpointercapture 才不会再次取消拖动。
  session.current = null;
  if (container?.hasPointerCapture(drag.pointerId)) container.releasePointerCapture(drag.pointerId);
  return drag;
}

export function listenForReorderCancel(
  session: RefObject<ReorderDrag | null>, cancel: () => void, cancelOnResize = false,
) {
  const handleCancel = (event: Event) => {
    if (!session.current) return;
    if (event instanceof KeyboardEvent) {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    cancel();
  };
  window.addEventListener('keydown', handleCancel, true);
  window.addEventListener('blur', handleCancel);
  if (cancelOnResize) window.addEventListener('resize', handleCancel);
  return () => {
    window.removeEventListener('keydown', handleCancel, true);
    window.removeEventListener('blur', handleCancel);
    if (cancelOnResize) window.removeEventListener('resize', handleCancel);
  };
}

export function useReorderAutoScroll<T extends ReorderDrag>(
  dragging: T | null, session: RefObject<T | null>, containerRef: RefObject<HTMLDivElement | null>,
  updatePosition: (drag: T) => void,
) {
  useEffect(() => {
    if (!dragging) return;
    let frame = 0;
    let previousTime = performance.now();
    const scroll = (time: number) => {
      const drag = session.current;
      const container = containerRef.current;
      if (!drag || !container) return;
      const rect = container.getBoundingClientRect();
      const edge = Math.min(48, rect.width / 4);
      const speed = drag.clientX < rect.left + edge ? -Math.min(1, (rect.left + edge - drag.clientX) / edge)
        : drag.clientX > rect.right - edge ? Math.min(1, (drag.clientX - rect.right + edge) / edge) : 0;
      container.scrollLeft += speed * Math.min(time - previousTime, 32) * 0.65;
      previousTime = time;
      updatePosition(drag);
      frame = requestAnimationFrame(scroll);
    };
    frame = requestAnimationFrame(scroll);
    return () => cancelAnimationFrame(frame);
  }, [dragging, session, containerRef, updatePosition]);
}
