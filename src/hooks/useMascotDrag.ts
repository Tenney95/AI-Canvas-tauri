/**
 * useMascotDrag — 吉祥物拖拽与回弹交互 hook。
 * 用 framer-motion 追踪拖拽位移，把吉祥物位置约束在视口内，
 * 松手时根据拖拽力度触发回弹，并同步吉祥物位置到 store。
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { useMotionValue, type PanInfo } from 'framer-motion';
import { useAppStore } from '../store/useAppStore';
import { clamp } from '../utils/num';
import type { MascotPosition } from '../types';

const MASCOT_SIZE = 100;
const VIEWPORT_INSET = 8;
const DEFAULT_RIGHT = 20;
const CANVAS_BOTTOM = 160;
const DRAG_THRESHOLD = 5;
const DRAG_FORCE_VELOCITY = 700;
const DRAG_SAMPLE_TIMEOUT_MS = 80;

export interface MascotDragForce {
  x: number;
  y: number;
  active: boolean;
}

/** 预览和悬浮助手共用这股风，预览不读写助手的停靠位置。 */
export function useMascotDragForce() {
  const forceRef = useRef<MascotDragForce>({ x: 0, y: 0, active: false });
  const lastMoveAt = useRef(0);

  const clearDragForce = useCallback(() => {
    const force = forceRef.current;
    force.x = 0;
    force.y = 0;
    force.active = false;
  }, []);

  const handleDrag = useCallback((
    _event: MouseEvent | TouchEvent | PointerEvent,
    { velocity }: PanInfo,
  ) => {
    // 一起缩放两个分量，快速斜拖时也能保留原来的方向。
    const scale = Math.max(DRAG_FORCE_VELOCITY, Math.hypot(velocity.x, velocity.y));
    const force = forceRef.current;
    force.x = velocity.x / scale;
    force.y = velocity.y / scale;
    force.active = true;
    lastMoveAt.current = performance.now();
  }, []);

  const getDragForce = useCallback(() => {
    // 按住不动时 Motion 不再发 onDrag，让毛发弹簧自行回落。
    if (forceRef.current.active && performance.now() - lastMoveAt.current > DRAG_SAMPLE_TIMEOUT_MS) {
      clearDragForce();
    }
    return forceRef.current;
  }, [clearDragForce]);

  return { handleDrag, getDragForce, clearDragForce };
}

function getMovementBounds() {
  const span = VIEWPORT_INSET * 2 + MASCOT_SIZE;
  return {
    left: 0,
    top: 0,
    right: typeof window === 'undefined' ? 0 : Math.max(0, window.innerWidth - span),
    bottom: typeof window === 'undefined' ? 0 : Math.max(0, window.innerHeight - span),
  };
}

function getDefaultPosition(onStartPage: boolean, bounds = getMovementBounds()): MascotPosition {
  const { right: maxX, bottom: maxY } = bounds;
  const x = clamp(maxX - (DEFAULT_RIGHT - VIEWPORT_INSET), 0, maxX);
  // 启动页靠下停放，画布仍为底部工具和小地图留出空间。
  const bottom = onStartPage ? DEFAULT_RIGHT : CANVAS_BOTTOM;
  const y = clamp(maxY - (bottom - VIEWPORT_INSET), 0, maxY);
  return {
    x: maxX > 0 ? x / maxX : 0,
    y: maxY > 0 ? y / maxY : 0,
  };
}

function normalizePosition(position: MascotPosition | undefined): MascotPosition | null {
  if (!position || !Number.isFinite(position.x) || !Number.isFinite(position.y)) return null;
  return {
    x: clamp(position.x, 0, 1),
    y: clamp(position.y, 0, 1),
  };
}

export function useMascotDrag(visible = true) {
  // 数值边界与 x/y 共用左上角原点，避免 Motion 按容器 ref 再次缩放位移。
  const [dragConstraints, setDragConstraints] = useState(getMovementBounds);
  const onStartPage = useAppStore((state) => state.currentProjectId === null);
  const storedPosition = useAppStore((state) => state.config.mascotPosition);
  const configHydrated = useAppStore((state) => state.configHydrated);
  const initialPosition = normalizePosition(storedPosition) ?? getDefaultPosition(onStartPage, dragConstraints);
  const relativePositionRef = useRef(initialPosition);
  const hasCustomPositionRef = useRef(Boolean(normalizePosition(storedPosition)));
  const dragStartRef = useRef({ x: 0, y: 0 });
  const { handleDrag, getDragForce, clearDragForce } = useMascotDragForce();
  const suppressClickUntilRef = useRef(0);
  const pointerGestureRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
  } | null>(null);
  const x = useMotionValue(initialPosition.x * dragConstraints.right);
  const y = useMotionValue(initialPosition.y * dragConstraints.bottom);

  const applyRelativePosition = useCallback((position: MascotPosition, bounds = getMovementBounds()) => {
    x.set(position.x * bounds.right);
    y.set(position.y * bounds.bottom);
  }, [x, y]);

  useEffect(() => {
    const normalized = normalizePosition(storedPosition);
    if (normalized) {
      hasCustomPositionRef.current = true;
      relativePositionRef.current = normalized;
      applyRelativePosition(normalized);
      return;
    }

    if (configHydrated) {
      const defaultPosition = getDefaultPosition(onStartPage);
      hasCustomPositionRef.current = false;
      relativePositionRef.current = defaultPosition;
      applyRelativePosition(defaultPosition);
    }
  }, [applyRelativePosition, configHydrated, onStartPage, storedPosition]);

  useEffect(() => {
    if (!visible) return;
    const handleResize = () => {
      const bounds = getMovementBounds();
      setDragConstraints((previous) =>
        previous.right === bounds.right && previous.bottom === bounds.bottom ? previous : bounds);
      const nextPosition = hasCustomPositionRef.current
        ? relativePositionRef.current
        : getDefaultPosition(onStartPage, bounds);
      relativePositionRef.current = nextPosition;
      applyRelativePosition(nextPosition, bounds);
    };

    handleResize();
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, [applyRelativePosition, onStartPage, visible]);

  useEffect(() => {
    const markDraggedPointer = (event: PointerEvent) => {
      const gesture = pointerGestureRef.current;
      if (!gesture || gesture.pointerId !== event.pointerId) return;
      const distance = Math.hypot(
        event.clientX - gesture.startX,
        event.clientY - gesture.startY,
      );
      if (distance >= DRAG_THRESHOLD) {
        suppressClickUntilRef.current = Date.now() + 1000;
      }
    };
    const finishPointerGesture = (event: PointerEvent) => {
      markDraggedPointer(event);
      if (pointerGestureRef.current?.pointerId === event.pointerId) {
        pointerGestureRef.current = null;
      }
    };

    window.addEventListener('pointermove', markDraggedPointer, true);
    window.addEventListener('pointerup', finishPointerGesture, true);
    window.addEventListener('pointercancel', finishPointerGesture, true);
    return () => {
      window.removeEventListener('pointermove', markDraggedPointer, true);
      window.removeEventListener('pointerup', finishPointerGesture, true);
      window.removeEventListener('pointercancel', finishPointerGesture, true);
    };
  }, []);

  const handlePointerDownCapture = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (!event.isPrimary || event.button !== 0) return;
    pointerGestureRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
    };
  }, []);

  const handleDragStart = useCallback(() => {
    dragStartRef.current = { x: x.get(), y: y.get() };
    clearDragForce();
    suppressClickUntilRef.current = Date.now() + 1000;
  }, [clearDragForce, x, y]);

  const handleDragEnd = useCallback((
    _event: MouseEvent | TouchEvent | PointerEvent,
    info: PanInfo,
  ) => {
    clearDragForce();
    const distance = Math.hypot(info.offset.x, info.offset.y);
    if (distance < DRAG_THRESHOLD) {
      x.set(dragStartRef.current.x);
      y.set(dragStartRef.current.y);
      return;
    }

    suppressClickUntilRef.current = Date.now() + 300;
    const bounds = getMovementBounds();
    const position = {
      x: bounds.right > 0 ? clamp(x.get() / bounds.right, 0, 1) : 0,
      y: bounds.bottom > 0 ? clamp(y.get() / bounds.bottom, 0, 1) : 0,
    } satisfies MascotPosition;
    relativePositionRef.current = position;
    hasCustomPositionRef.current = true;

    const store = useAppStore.getState();
    store.updateConfig({ mascotPosition: position });
    void store.saveConfig({ silent: true });
  }, [clearDragForce, x, y]);

  const consumeDragClick = useCallback((event: ReactMouseEvent<HTMLButtonElement>) => {
    if (event.detail === 0 || Date.now() > suppressClickUntilRef.current) return false;
    suppressClickUntilRef.current = 0;
    event.preventDefault();
    return true;
  }, []);

  return {
    dragConstraints,
    x,
    y,
    handlePointerDownCapture,
    handleDragStart,
    handleDrag,
    handleDragEnd,
    getDragForce,
    consumeDragClick,
  };
}
