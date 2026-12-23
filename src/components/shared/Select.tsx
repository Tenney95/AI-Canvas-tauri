/**
 * Select — 默认使用 UI Kit 菜单，可切换到 GlassSelect（来源见 vendor/liquid-glass/SOURCE.md）。
 *
 * 两种外观共用表单、焦点及画布键盘行为，玻璃由窗口统一调度。
 * 底层保留隐藏的原生 <select>，用于表单提交和无 JS 回退。
 *
 * 支持普通选项与 optgroup 分组两种数据形式。
 * 尺寸不强制：通过 size prop 提供 sm/md/lg 三档，也可传 className / triggerClassName 完全自定义。
 */
import { Children, Fragment, isValidElement, useEffect, useId, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { calcAnchoredPosition } from '../../utils/popupPosition';
import { useT } from '../../i18n';
import { useLiquidGlassEnabled } from '../../services/appearance/liquidGlassMode';
import { animateSelectLabel, createTriggerMotion, createSelectMotion, selectMotionAllowed } from './selectMotion';

export interface SelectOption<T extends string = string> {
  value: T;
  label: ReactNode;
  disabled?: boolean;
}

export interface SelectOptionGroup<T extends string = string> {
  label: ReactNode;
  options: SelectOption<T>[];
}

export type SelectOptions<T extends string = string> = (SelectOption<T> | SelectOptionGroup<T>)[];

interface SelectProps<T extends string = string> extends Pick<ButtonHTMLAttributes<HTMLButtonElement>, 'autoFocus' | 'onFocus' | 'onBlur' | 'onPointerDown' | 'onPointerUp' | 'onPointerCancel' | 'onKeyDown' | 'onKeyUp' | 'aria-describedby'> {
  value: T | number;
  onChange: (value: T) => void;
  options?: SelectOptions<T>;
  /** 也支持声明式 option/optgroup，复用动态选项和翻译，不渲染原生弹层。 */
  children?: ReactNode;
  required?: boolean;
  name?: string;
  'data-tooltip'?: string;
  placeholder?: string;
  disabled?: boolean;
  /** 尺寸；不指定时走 md（32px） */
  size?: 'sm' | 'md' | 'lg';
  className?: string;
  /** 单独控制触发器样式，用于覆盖默认高度/字号等 */
  triggerClassName?: string;
  /** 直接设置触发器内联样式，可精确覆盖高度等 */
  triggerStyle?: CSSProperties;
  id?: string;
  title?: string;
  'aria-label'?: string;
  /** 默认通过 Portal + fixed 定位避开父级裁剪；仅明确需要容器内菜单时设为 false。 */
  fixedMenu?: boolean;
  /** 自定义模式直接在当前控件内编辑，右侧按钮仍可选择预设。 */
  customInput?: {
    value: string;
    onChange: (value: string) => void;
    placeholder?: string;
    autoFocus?: boolean;
    onFocus?: () => void;
    onBlur?: () => void;
  };
}

function readOptions(children: ReactNode): SelectOptions {
  const result: SelectOptions = [];
  Children.forEach(children, (child) => {
    if (!isValidElement<{ children?: ReactNode; value?: string | number; label?: string; disabled?: boolean }>(child)) return;
    if (child.type === Fragment) result.push(...readOptions(child.props.children));
    if (child.type === 'option') {
      const label = child.props.label ?? child.props.children;
      result.push({ value: String(child.props.value ?? optionLabelString(label)), label, disabled: child.props.disabled });
    }
    if (child.type === 'optgroup') {
      result.push({ label: child.props.label, options: readOptions(child.props.children).flatMap((item) => (
        isOptionGroup(item) ? item.options : [{ ...item, disabled: child.props.disabled || item.disabled }]
      )) });
    }
  });
  return result;
}

function isOptionGroup<T extends string>(
  item: SelectOption<T> | SelectOptionGroup<T>,
): item is SelectOptionGroup<T> {
  return 'options' in item && Array.isArray(item.options);
}

function optionLabelString(label: ReactNode): string {
  if (label === null || label === undefined) return '';
  if (typeof label === 'string' || typeof label === 'number' || typeof label === 'boolean') {
    return String(label);
  }
  if (Array.isArray(label)) return label.map(optionLabelString).join('');
  if (isValidElement<{ children?: ReactNode }>(label)) return optionLabelString(label.props.children);
  return '';
}

export default function Select<T extends string = string>({
  value,
  onChange,
  options,
  children,
  required,
  name,
  placeholder: customPlaceholder,
  disabled = false,
  size = 'md',
  className = '',
  triggerClassName = '',
  triggerStyle,
  id,
  title,
  'aria-label': ariaLabel,
  fixedMenu = true,
  customInput,
  autoFocus,
  onFocus,
  onBlur,
  onPointerDown,
  onPointerUp,
  onPointerCancel,
  onKeyDown,
  onKeyUp,
  'aria-describedby': ariaDescribedBy,
  'data-tooltip': tooltip,
}: SelectProps<T>) {
  const t = useT();
  const placeholder = customPlaceholder ?? t('请选择');
  const [open, setOpen] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const [closing, setClosing] = useState<'plain' | 'glass' | false>(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const restoreFocusRef = useRef(false);
  // 菜单收起会重建键盘监听，配对释放状态需保留到本次 Esc 松开。
  const cancelledEscapeRef = useRef(false);
  const customEditing = !!customInput;
  const menuId = useId();
  const wrapRef = useRef<HTMLDivElement>(null);
  const glass = useLiquidGlassEnabled(wrapRef);
  const menuRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const shapeRef = useRef<SVGPathElement>(null);
  const swellRef = useRef<ReturnType<typeof createTriggerMotion> | null>(null);
  const motionRef = useRef<ReturnType<typeof createSelectMotion> | null>(null);
  const byKey = useRef(false);
  const resolvedOptions = options ?? readOptions(children) as SelectOptions<T>;
  const expanded = open && !disabled;
  if (disabled && open) setOpen(false);
  const exiting = closing === (glass ? 'glass' : 'plain') && !disabled;
  if (closing && (expanded || !exiting)) setClosing(false);
  const visible = expanded || exiting;
  const closeMenu = () => {
    // Keep only the visual exit. Keyboard ownership and focus return immediately.
    const animate = !byKey.current && (motionRef.current || menuRef.current?.dataset?.glassPopup !== undefined);
    setClosing(animate && selectMotionAllowed() ? (motionRef.current ? 'plain' : 'glass') : false);
    setOpen(false);
  };
  const stringValue = String(value);

  const flatOptions = resolvedOptions.flatMap((item) => (isOptionGroup(item) ? item.options : [item]));
  const selected = flatOptions.find((o) => o.value === stringValue) ?? (children ? flatOptions[0] : undefined);

  const previousValue = useRef(stringValue);
  useLayoutEffect(() => {
    const changed = previousValue.current !== stringValue;
    previousValue.current = stringValue;
    if (!changed || glass || customEditing) return;
    const label = triggerRef.current?.querySelector<HTMLElement>('.ui-select__trigger-text');
    if (label) return animateSelectLabel(label);
  }, [stringValue, glass, customEditing]);

  useLayoutEffect(() => {
    if (!expanded && restoreFocusRef.current) {
      restoreFocusRef.current = false;
      (customEditing ? inputRef.current : triggerRef.current)?.focus({ preventScroll: true });
    }
  }, [expanded, customEditing]);

  useEffect(() => {
    if (disabled) { cancelledEscapeRef.current = false; return; }
    const keydown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape' && cancelledEscapeRef.current) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      const target = event.target as Node;
      if (!wrapRef.current?.contains(target) && !menuRef.current?.contains(target)) return;
      byKey.current = true;
      if (customEditing && target === inputRef.current && !expanded) {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          setOpen(true);
        } else if (event.key === 'Enter' || event.key === 'Escape') {
          if (event.key === 'Escape') cancelledEscapeRef.current = true;
          event.preventDefault();
          inputRef.current?.blur();
        }
        if (!['Tab', 'F12'].includes(event.key) && !((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's')) {
          event.stopImmediatePropagation();
        }
        return;
      }
      if (!expanded) {
        if (['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(event.key)) {
          event.preventDefault();
          event.stopImmediatePropagation();
          setOpen(true);
        } else if (!['Escape', 'Tab', 'F12'].includes(event.key) && !((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's')) {
          // 控件聚焦时，删除、撤销和字母键不能落到画布快捷键。
          event.stopImmediatePropagation();
        }
        return;
      }
      if (event.key === 'Escape' || event.key === 'Tab') {
        closeMenu();
        (customEditing ? inputRef.current : triggerRef.current)?.focus({ preventScroll: true });
        if (event.key === 'Escape') {
          cancelledEscapeRef.current = true;
          event.preventDefault();
          event.stopImmediatePropagation();
        }
        return;
      }
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        event.stopImmediatePropagation();
        const active = document.activeElement as HTMLButtonElement | null;
        if (active && menuRef.current?.contains(active)) active.click();
        else { closeMenu(); triggerRef.current?.focus({ preventScroll: true }); }
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        event.stopImmediatePropagation();
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]:not(:disabled)') ?? []);
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
        : index < 0 ? (event.key === 'ArrowUp' ? items.length - 1 : 0)
        : event.key === 'ArrowDown' ? (index + 1) % items.length : (index - 1 + items.length) % items.length;
      items[next]?.focus({ preventScroll: true });
      items[next]?.scrollIntoView({ block: 'nearest' });
    };
    const keyup = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !cancelledEscapeRef.current) return;
      cancelledEscapeRef.current = false;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    const resetEscape = () => { cancelledEscapeRef.current = false; };
    // 比父弹窗的 document 捕获监听更早处理 Escape，先关闭当前下拉。
    window.addEventListener('keydown', keydown, true);
    window.addEventListener('keyup', keyup, true);
    window.addEventListener('blur', resetEscape);
    return () => {
      window.removeEventListener('keydown', keydown, true);
      window.removeEventListener('keyup', keyup, true);
      window.removeEventListener('blur', resetEscape);
    };
  }, [disabled, expanded, customEditing]);

  useEffect(() => {
    if (!expanded) return;
    const onPointerDown = (e: MouseEvent) => {
      byKey.current = false;
      const target = e.target as Node;
      const insideTrigger = wrapRef.current?.contains(target) ?? false;
      const insideMenu = menuRef.current?.contains(target) ?? false;
      if (!insideTrigger && !insideMenu) closeMenu();
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [expanded]);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!visible || !fixedMenu || !menu) {
      menu?.removeAttribute('style');
      return;
    }
    const updatePosition = () => {
      const rect = wrapRef.current?.getBoundingClientRect();
      if (!rect || !menu) return;
      const gap = 12;
      const availableHeight = Math.max(0, Math.max(rect.top, window.innerHeight - rect.bottom) - gap - 8);
      const availableWidth = Math.max(0, window.innerWidth - 16);
      const anchorWidth = Math.min(rect.width, availableWidth);
      menu.style.position = 'fixed';
      // 两种材质共用锚点。仅紧凑按钮允许长选项撑宽。
      menu.style.minWidth = `${anchorWidth}px`;
      menu.style.width = anchorWidth >= 168 ? menu.style.minWidth : 'max-content';
      menu.style.maxWidth = `${availableWidth}px`;
      menu.style.maxHeight = `${Math.min(320, availableHeight)}px`;
      let layer = 300;
      for (let parent = wrapRef.current; parent; parent = parent.parentElement as HTMLDivElement | null) {
        const zIndex = Number.parseInt(window.getComputedStyle(parent).zIndex, 10);
        if (Number.isFinite(zIndex)) layer = Math.max(layer, zIndex + 1);
      }
      menu.style.zIndex = String(layer);
      const position = calcAnchoredPosition(rect, menu.offsetWidth, menu.offsetHeight, gap);
      menu.style.top = `${position.top}px`;
      menu.style.left = `${position.left}px`;
      menu.dataset.placement = position.placement;
    };
    updatePosition();
    const observer = new ResizeObserver(updatePosition);
    observer.observe(menu);
    if (wrapRef.current) observer.observe(wrapRef.current);
    const onScroll = (event: Event) => {
      // A scrolling list does not move its anchor. Avoid synchronous menu measurement.
      if (event.target instanceof Node && menu.contains(event.target)) return;
      updatePosition();
    };
    window.addEventListener('resize', updatePosition);
    document.addEventListener('scroll', onScroll, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', updatePosition);
      document.removeEventListener('scroll', onScroll, true);
      menu.removeAttribute('style');
      delete menu.dataset.placement;
    };
  }, [visible, fixedMenu, glass]);

  const pointerMotion = () => {
    const trigger = triggerRef.current;
    const anchor = wrapRef.current;
    if (glass || disabled || customEditing || !anchor || !trigger || !selectMotionAllowed()) return;
    return swellRef.current ??= createTriggerMotion(trigger, anchor, visible);
  };

  useLayoutEffect(() => () => {
    swellRef.current?.dispose();
    swellRef.current = null;
  }, [glass, disabled, customEditing]);

  useLayoutEffect(() => {
    swellRef.current?.toggle(visible, byKey.current);
  }, [visible]);

  useLayoutEffect(() => {
    const anchor = wrapRef.current;
    const menu = menuRef.current;
    const path = shapeRef.current;
    if (!visible || glass || !anchor || !menu || !path || byKey.current || !selectMotionAllowed()) return;
    const motion = createSelectMotion(anchor, menu, path, () => setClosing(false));
    motionRef.current = motion;
    return () => {
      motion.dispose();
      motionRef.current = null;
    };
  }, [visible, fixedMenu, glass, customEditing]);

  useLayoutEffect(() => {
    if (byKey.current) {
      motionRef.current?.dispose();
      motionRef.current = null;
    } else {
      motionRef.current?.play(expanded);
    }
  }, [expanded, fixedMenu, glass, customEditing]);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!expanded || !menu) return;
    const option = menu.querySelector<HTMLButtonElement>('[role="option"][aria-selected="true"]:not(:disabled)')
      ?? menu.querySelector<HTMLButtonElement>('[role="option"]:not(:disabled)');
    (option ?? menu).focus({ preventScroll: true });
    // 只滚动菜单自身，避免 Portal 菜单聚焦时带动父弹窗或页面。
    const scroll = scrollRef.current ?? menu;
    if (option) scroll.scrollTop = Math.max(0, option.offsetTop - (scroll.clientHeight - option.offsetHeight) / 2);
  }, [expanded, glass]);

  const sizeClass = size === 'sm' ? 'ui-select--sm' : size === 'lg' ? 'ui-select--lg' : '';
  const rootClass = `ui-select ui-select--custom nodrag nopan ${sizeClass} ${className}`.trim();
  const triggerClass = `ui-select__trigger ${triggerClassName}`.trim();

  let optionIndex = 0;
  const renderOption = (option: SelectOption<T>, key: string | number) => (
    <button
      key={key}
      type="button"
      role="option"
      aria-selected={stringValue === option.value}
      disabled={option.disabled}
      data-disabled={glass && option.disabled ? '' : undefined}
      style={{ '--glass-i': Math.min(optionIndex++, 6) } as CSSProperties}
      className={glass ? 'glass-select__item'
        : `ui-menu__item break-words${stringValue === option.value ? ' is-active' : ''}${option.disabled ? ' is-disabled' : ''}`}
      data-selected={glass && stringValue === option.value ? '' : undefined}
      tabIndex={-1}
      onClick={(event) => {
        event.stopPropagation();
        restoreFocusRef.current = true;
        onChange(option.value);
        setInvalid(false);
        closeMenu();
        triggerRef.current?.focus({ preventScroll: true });
      }}
    >
      {option.label}
    </button>
  );

  useEffect(() => {
    if (!closing || expanded) return;
    // A context loss or a change of motion preference can interrupt the renderer's animationend.
    const timeout = window.setTimeout(() => setClosing(false), 650);
    return () => window.clearTimeout(timeout);
  }, [closing, expanded]);

  const items = visible && resolvedOptions.map((item, index) => {
    if (!isOptionGroup(item)) return renderOption(item, index);
    return (
      <div key={`group-${index}`}>
        <span className={glass ? 'glass-select__label' : 'ui-menu__label'}
          style={{ '--glass-i': Math.min(optionIndex, 6) } as CSSProperties}>{item.label}</span>
        {item.options.map((option, optIndex) => renderOption(option, `${index}-${optIndex}`))}
      </div>
    );
  });

  const menu = visible ? (
    <div
      className={glass ? 'glass-select__content' : 'ui-menu overscroll-contain'}
      role="listbox"
      tabIndex={-1}
      id={menuId}
      aria-label={ariaLabel}
      ref={menuRef}
      data-plain-menu={glass ? undefined : ''}
      data-select-menu={glass ? undefined : ''}
      data-liquid-menu={glass ? '' : undefined}
      data-glass-skip={glass ? '' : undefined}
      data-open={expanded ? '' : undefined}
      data-ending-style={!expanded ? '' : undefined}
      inert={!expanded}
      onAnimationEnd={event => {
        if (!expanded && event.animationName === 'glass-hold') setClosing(false);
      }}
      data-ui-select-portal={fixedMenu ? '' : undefined}
      onPointerDown={(event) => { byKey.current = false; event.stopPropagation(); }}
      onMouseDown={(event) => event.stopPropagation()}
      onWheel={(event) => event.stopPropagation()}
    >
      {!glass && <svg className="ui-select__surface" aria-hidden="true"><path ref={shapeRef} /></svg>}
      <div className={glass ? 'glass-select__list' : 'ui-select__list'} data-glass-list={glass ? '' : undefined} ref={scrollRef}>
        {items}
      </div>
    </div>
  ) : null;

  const trigger = (
      <button
        ref={triggerRef}
        data-liquid-select={customEditing ? undefined : menuId}
        data-glass-fill={glass && !customEditing ? '' : undefined}
        id={customEditing ? undefined : id}
        type="button"
        className={customEditing ? 'ui-input-affix rounded-r-[var(--ui-radius-md)] hover:text-canvas-text' : triggerClass}
        style={customEditing ? undefined : triggerStyle}
        aria-haspopup="listbox"
        aria-expanded={expanded}
        aria-controls={expanded ? menuId : undefined}
        aria-label={ariaLabel}
        aria-describedby={ariaDescribedBy}
        aria-invalid={invalid || undefined}
        data-tooltip={tooltip}
        autoFocus={customEditing ? undefined : autoFocus}
        onFocus={onFocus}
        onBlur={onBlur}
        onPointerEnter={() => pointerMotion()?.wake()}
        onPointerLeave={() => swellRef.current?.wake()}
        onPointerDown={(event) => {
          event.stopPropagation();
          pointerMotion()?.press(event.nativeEvent);
          onPointerDown?.(event);
        }}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onKeyDown={(event) => {
          onKeyDown?.(event);
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            setOpen(true);
          }
        }}
        onKeyUp={onKeyUp}
        disabled={disabled}
        onClick={(event) => {
          event.stopPropagation();
          byKey.current = false;
          if (expanded) closeMenu();
          else setOpen(true);
        }}
      >
        {!customEditing && <span className="ui-select__trigger-text">{selected?.label ?? placeholder}</span>}
        <svg
          className="ui-select__chevron"
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={glass ? 2 : 2.5}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          {glass ? <path d="m6 9 6 6 6-6" /> : <polyline points="6 9 12 15 18 9" />}
        </svg>
      </button>
  );

  return (
    <div className={rootClass} ref={wrapRef} title={title}>
      {customInput ? (
        <div className={`ui-input-group w-full ${size === 'sm' ? 'h-[var(--ui-control-h-sm)]' : size === 'lg' ? 'h-[var(--ui-control-h-lg)]' : 'h-[var(--ui-control-h)]'} ${disabled ? 'opacity-45' : ''}`} style={triggerStyle}>
          <input ref={inputRef} id={id} type="text" role="combobox"
            className={`ui-input h-full min-w-0 flex-1 ${size === 'sm' ? 'ui-input--sm' : size === 'lg' ? 'ui-input--lg' : ''}`}
            value={customInput.value} placeholder={customInput.placeholder ?? placeholder}
            disabled={disabled} autoFocus={customInput.autoFocus ?? autoFocus}
            aria-label={ariaLabel} aria-expanded={expanded} aria-controls={expanded ? menuId : undefined}
            aria-haspopup="listbox" aria-autocomplete="none" aria-describedby={ariaDescribedBy}
            onChange={(event) => customInput.onChange(event.target.value)}
            onFocus={() => customInput.onFocus?.()} onBlur={() => customInput.onBlur?.()}
            onPointerDown={(event) => event.stopPropagation()} onClick={(event) => event.stopPropagation()}
          />
          {trigger}
        </div>
      ) : trigger}
      <select
        className="ui-select__native"
        value={stringValue}
        name={name}
        required={required}
        disabled={disabled}
        onInvalid={(event) => {
          event.preventDefault();
          setInvalid(true);
          triggerRef.current?.focus();
        }}
        onChange={(e) => { setInvalid(false); onChange(e.target.value as T); }}
        tabIndex={-1}
        aria-hidden="true"
      >
        {resolvedOptions.map((item, index) => {
          if (isOptionGroup(item)) {
            return (
              <optgroup key={`group-${index}`} label={optionLabelString(item.label)}>
                {item.options.map((o) => (
                  <option key={o.value} value={o.value} disabled={o.disabled}>
                    {optionLabelString(o.label)}
                  </option>
                ))}
              </optgroup>
            );
          }
          return (
            <option key={item.value} value={item.value} disabled={item.disabled}>
              {optionLabelString(item.label)}
            </option>
          );
        })}
      </select>
      {fixedMenu ? (menu ? createPortal(menu, document.body) : null) : menu}
    </div>
  );
}
