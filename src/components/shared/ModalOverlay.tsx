/**
 * ModalOverlay — 可复用的模态框外层容器（AnimatePresence + backdrop + 弹簧落位）
 */
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, type PointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  AnimatePresence,
  motion,
  useDragControls,
  useMotionValue,
} from 'framer-motion';
import { panelMotion, surfaceTiming, useMotionLevel } from '../../utils/motion';
import { useDialogFocus } from '../../hooks/useDialogFocus';
import { ModalPresentationContext } from './modalPresentationContext';

export default function ModalOverlay({
  isOpen: requestedOpen,
  onClose,
  onExitComplete,
  children,
  ariaLabel,
  className = '',
  closeOnBackdrop = true,
  draggable = false,
  motionPreset = 'spring',
  backdropBlur = true,
  zIndex = 250,
}: {
  isOpen: boolean;
  onClose: () => void;
  onExitComplete?: () => void;
  children: ReactNode;
  ariaLabel: string;
  className?: string;
  closeOnBackdrop?: boolean;
  draggable?: boolean;
  motionPreset?: 'spring' | 'quick';
  backdropBlur?: boolean;
  /** Overlay stacking order. Higher values keep nested dialogs above their parent modal. */
  zIndex?: number;
}) {
  const parentVisible = useContext(ModalPresentationContext);
  const isOpen = requestedOpen && parentVisible;
  const level = useMotionLevel(isOpen);
  const quickMotion = motionPreset === 'quick';
  const timing = surfaceTiming(level, quickMotion);
  const panel = panelMotion(level !== 'full', quickMotion, draggable);
  const overlayRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const dragControls = useDragControls();
  const dragX = useMotionValue(0);
  const dragY = useMotionValue(0);

  const clampPanelToViewport = useCallback(() => {
    const panel = panelRef.current;
    if (!panel) return;

    const viewportMargin = 8;
    const rect = panel.getBoundingClientRect();
    let xCorrection = 0;
    let yCorrection = 0;

    if (rect.left < viewportMargin) xCorrection = viewportMargin - rect.left;
    else if (rect.right > window.innerWidth - viewportMargin) {
      xCorrection = window.innerWidth - viewportMargin - rect.right;
    }

    if (rect.top < viewportMargin) yCorrection = viewportMargin - rect.top;
    else if (rect.bottom > window.innerHeight - viewportMargin) {
      yCorrection = window.innerHeight - viewportMargin - rect.bottom;
    }

    if (xCorrection !== 0) dragX.set(dragX.get() + xCorrection);
    if (yCorrection !== 0) dragY.set(dragY.get() + yCorrection);
  }, [dragX, dragY]);

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!draggable || event.button !== 0) return;

    const target = event.target instanceof HTMLElement ? event.target : null;
    const dragHandle = target?.closest('[data-modal-drag-handle]');
    if (!dragHandle || target?.closest('button, a, input, select, textarea, [role="button"]')) return;

    event.preventDefault();
    dragControls.start(event);
  };

  useDialogFocus(isOpen, panelRef, onClose, { zIndex });

  useLayoutEffect(() => {
    // 退场期间 Framer 还保留着上一次的内容，不能再点到旧按钮。
    if (overlayRef.current) overlayRef.current.inert = !isOpen;
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    if (!draggable) {
      dragX.set(0);
      dragY.set(0);
      return;
    }

    let frame: number | undefined;
    const handleResize = () => {
      if (frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        clampPanelToViewport();
      });
    };
    window.addEventListener('resize', handleResize);
    return () => {
      window.removeEventListener('resize', handleResize);
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [clampPanelToViewport, dragX, dragY, draggable, isOpen]);

  return createPortal(
    <AnimatePresence onExitComplete={() => {
      // 先在用户拖到的位置淡出，下次打开再从中间出现。
      dragX.set(0);
      dragY.set(0);
      onExitComplete?.();
    }}>
      {isOpen && (
        <div
          key="modal"
          ref={overlayRef}
          className="fixed inset-0 z-[250] flex items-center justify-center overflow-hidden rounded-2xl"
          style={{ zIndex }}
        >
          {/* 遮罩和面板各自淡入，外层只做定位，避免双重淡入与整窗透明度合成。 */}
          <motion.div
            data-tauri-drag-region
            aria-hidden="true"
            data-glass-skip=""
            className={`modal-overlay-backdrop absolute inset-0 bg-black/50 ${backdropBlur ? 'appearance-modal-backdrop' : ''}`}
            initial={level === 'off' ? false : { opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={timing.fade}
            exit={{ opacity: 0, transition: timing.exit }}
            onClick={closeOnBackdrop ? onClose : undefined}
          />
          <motion.div
            ref={panelRef}
            role="dialog"
            aria-modal="true"
            aria-label={ariaLabel}
            tabIndex={-1}
            className={`relative glass-panel ui-dialog-surface border rounded-2xl shadow-2xl overflow-hidden overscroll-contain flex flex-col ${className}`}
            style={draggable ? { x: dragX, y: dragY } : undefined}
            initial={level === 'off' ? false : panel.initial}
            animate={panel.animate}
            exit={{ ...panel.exit, transition: timing.exit }}
            transition={timing.enter}
            drag={draggable}
            dragControls={dragControls}
            dragListener={false}
            dragConstraints={draggable ? overlayRef : undefined}
            dragElastic={0}
            dragMomentum={false}
            onDragEnd={clampPanelToViewport}
            onPointerDown={handlePointerDown}
            onClick={(e) => e.stopPropagation()}
          >
            {children}
          </motion.div>
        </div>
      )}
    </AnimatePresence>,
    document.body,
  );
}
