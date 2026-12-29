/**
 * Tabs — 提供通用标签页切换界面与交互。
 */
import { useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { animate } from 'framer-motion';
import { springGentle, useMotionLevel } from '../../utils/motion';
import { useLiquidGlassEnabled } from '../../services/appearance/liquidGlassMode';
import { GlassCounterValue } from './GlassCounter';

export interface TabItem<T extends string = string> {
  value: T;
  label: ReactNode;
  count?: number;
  disabled?: boolean;
}

export interface TabsProps<T extends string = string> {
  items: readonly TabItem<T>[];
  value: T;
  onChange: (value: T) => void;
  size?: 'sm' | 'md';
  className?: string;
  'aria-label': string;
}

/** 带计数的受控页签；选中项居中，末项靠右，滚动边界保留弹性回弹。 */
export default function Tabs<T extends string>({
  items, value, onChange, size = 'md', className = '', 'aria-label': ariaLabel,
}: TabsProps<T>) {
  const reduceMotion = useMotionLevel() !== 'full';
  const listRef = useRef<HTMLDivElement | null>(null);
  const glass = useLiquidGlassEnabled(listRef);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const indicatorRef = useRef<HTMLSpanElement | null>(null);
  const sliding = !glass && !reduceMotion;
  const revealRef = useRef<((instant?: boolean) => void) | null>(null);
  // 键盘导航切换时直接定位，不播放弹性滚动；指针点击、挂载与尺寸变化保留既有动效。
  const keyboardNavRef = useRef(false);
  const itemKeys = JSON.stringify(items.map((item) => item.value));
  const focusValue = items.find((item) => item.value === value && !item.disabled)?.value
    ?? items.find((item) => !item.disabled)?.value;

  useLayoutEffect(() => {
    const list = listRef.current;
    const content = contentRef.current;
    if (!list || !content) return;
    const indicator = sliding ? indicatorRef.current : null;
    const buttons = Array.from(content.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const positions = new Map<HTMLButtonElement, { offset: number; span: number }>();
    let selected: HTMLButtonElement | null = null;
    let width = 0;
    let total = 0;
    let stopAnimation: (() => void) | undefined;

    // 挂载和尺寸变化时批量读布局。普通页签改选只查缓存，避免在 React 提交后强制刷新样式。
    const measure = () => {
      const nextWidth = list.clientWidth;
      const nextTotal = content.offsetWidth;
      let changed = nextWidth !== width || nextTotal !== total;
      width = nextWidth;
      total = nextTotal;
      if (indicator) {
        // 轨道是按钮的 offsetParent，坐标不受滚动和弹窗进场缩放影响。
        for (const button of buttons) {
          const offset = button.offsetLeft;
          const span = button.offsetWidth;
          const old = positions.get(button);
          if (old?.offset === offset && old.span === span) continue;
          positions.set(button, { offset, span });
          if (button === selected) changed = true;
        }
      }
      if (changed) list.toggleAttribute('data-scrollable', total > width + 1);
      return changed;
    };

    const reveal = (instant = false, resizing = false) => {
      const tab = content.querySelector<HTMLButtonElement>('[aria-selected="true"]');
      const skipAnimation = instant || keyboardNavRef.current;
      keyboardNavRef.current = false;
      stopAnimation?.();
      if (!tab) {
        selected = null;
        if (indicator) indicator.hidden = true;
        return;
      }

      const position = positions.get(tab);
      const from = total > width ? list.scrollLeft : 0;
      if (indicator && position && (selected !== tab || resizing || skipAnimation)) {
        // 只在实际换项时过渡。初次显示、标签变宽和键盘定位直接落位。
        const { offset, span } = position;
        const travel = selected !== null && selected !== tab && total > 0 && !skipAnimation && !resizing;
        indicator.toggleAttribute('data-travel', travel);
        indicator.hidden = !total || !span;
        // 轨道等宽的底线只做位移与缩放，保持原来每边 10px 的留白。
        const ratio = total ? Math.max(0, span - 20) / total : 0;
        indicator.style.transform = `translateX(${offset + 10}px) scaleX(${ratio})`;
      }
      selected = tab;
      if (total <= width) return;
      const maxScrollLeft = total - width;
      // GlassLens 的画布挂在轨道末尾，不参与末项判定。
      const targetLeft = tab === content.lastElementChild || tab.nextElementSibling?.hasAttribute('data-glass-lens')
        ? maxScrollLeft
        : (position?.offset ?? tab.offsetLeft) + (position?.span ?? tab.offsetWidth) / 2 - width / 2;
      const left = Math.min(maxScrollLeft, Math.max(0, targetLeft));
      if (Math.abs(left - from) <= 1) return;
      if (reduceMotion || skipAnimation) {
        list.scrollTo({ left, behavior: 'instant' });
        return;
      }

      let stretch = 0;
      let lastScroll = from;
      const animation = animate(from, left, {
        ...springGentle,
        bounce: 0.35,
        onUpdate: (position) => {
          const bounded = Math.min(maxScrollLeft, Math.max(0, position));
          if (lastScroll !== bounded) {
            list.scrollLeft = bounded;
            lastScroll = bounded;
          }
          // 原生滚动到达边界后，由内容层呈现最多 12px 的弹性越位。
          const overscroll = Math.min(12, Math.max(-12, bounded - position));
          if (overscroll === stretch) return;
          stretch = overscroll;
          if (stretch) content.style.transform = `translate3d(${stretch}px, 0, 0)`;
          else content.style.removeProperty('transform');
        },
        onComplete: () => {
          list.scrollLeft = left;
          if (stretch) content.style.removeProperty('transform');
          stopAnimation = undefined;
        },
      });
      stopAnimation = () => {
        animation.stop();
        if (stretch) content.style.removeProperty('transform');
        stopAnimation = undefined;
      };
    };

    measure();
    revealRef.current = reveal;
    const observer = new ResizeObserver(() => {
      if (measure()) reveal(false, true);
    });
    observer.observe(list);
    observer.observe(content);
    // 宽容器中，计数和翻译可能只改变单个按钮的宽度，轨道总宽仍为 100%。
    if (indicator) buttons.forEach((item) => observer.observe(item));
    const interrupt = () => stopAnimation?.();
    list.addEventListener('wheel', interrupt, { passive: true });
    list.addEventListener('pointerdown', interrupt);
    return () => {
      stopAnimation?.();
      observer.disconnect();
      revealRef.current = null;
      list.removeEventListener('wheel', interrupt);
      list.removeEventListener('pointerdown', interrupt);
    };
  }, [itemKeys, reduceMotion, size, sliding]);

  useLayoutEffect(() => {
    revealRef.current?.();
  }, [itemKeys, reduceMotion, size, sliding, value]);

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, current: T) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const enabled = items.filter((item) => !item.disabled);
    const index = enabled.findIndex((item) => item.value === current);
    if (index === -1) return;
    let nextIndex: number;
    switch (event.key) {
      case 'ArrowRight': nextIndex = (index + 1) % enabled.length; break;
      case 'ArrowLeft': nextIndex = (index - 1 + enabled.length) % enabled.length; break;
      case 'Home': nextIndex = 0; break;
      case 'End': nextIndex = enabled.length - 1; break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
    const next = enabled[nextIndex].value;
    const button = Array.from(contentRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? [])
      .find((element) => element.dataset.tabValue === next);
    button?.focus({ preventScroll: true });
    if (next !== value) {
      keyboardNavRef.current = true;
      onChange(next);
    } else {
      revealRef.current?.(true);
    }
  };

  return (
    <div ref={listRef} role="tablist" aria-label={ariaLabel} aria-orientation="horizontal"
      tabIndex={-1} data-overlay-scrollbar="off"
      className={`ui-tabs${size === 'sm' ? ' ui-tabs--sm' : ''}${className ? ` ${className}` : ''}`}>
      <div ref={contentRef} className="ui-tabs__content">
        {sliding && <span ref={indicatorRef} className="ui-tabs__indicator" aria-hidden="true" />}
        {items.map((item) => (
          <button key={item.value} type="button" role="tab" data-tab-value={item.value}
            aria-selected={value === item.value} disabled={item.disabled}
            tabIndex={item.value === focusValue ? 0 : -1}
            className={`ui-tabs__item${value === item.value ? ' is-active' : ''}`}
            onClick={() => {
              if (item.disabled) return;
              if (item.value !== value) onChange(item.value);
              else revealRef.current?.();
            }}
            onKeyDown={(event) => handleKeyDown(event, item.value)}>
            {item.label}
            {item.count !== undefined && (
              <span className="ui-tabs__count">
                {glass && !reduceMotion && !item.disabled ? <GlassCounterValue value={item.count} /> : item.count}
              </span>
            )}
          </button>
        ))}
      </div>
    </div>
  );
}
