/**
 * ModelPicker — 提供模型分组与选择界面与交互。
 */
import { useId, useLayoutEffect, useEffect, useRef, useState, useCallback, useSyncExternalStore, type CSSProperties, type FocusEventHandler, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, usePresence } from 'framer-motion';
import { useLiquidGlassEnabled } from '../../services/appearance/liquidGlassMode';
import { useT } from '../../i18n';
import { trackModelMenuPosition } from './modelMenuPosition';
import { createSelectMotion, selectMotionAllowed, useModelTriggerMotion } from './selectMotion';

export interface ModelPickerItem {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
  title?: string;
  icon?: ReactNode;
}

export interface ModelPickerGroup {
  id: string;
  label: string;
  description?: string;
  icon?: ReactNode;
  badgeText?: string;
  tone?: 'brand' | 'success' | 'info' | 'danger' | 'warning';
  disabled?: boolean;
  disabledReason?: string;
  className?: string;
  items: ModelPickerItem[];
}

export interface ModelMenuProps {
  children?: ReactNode;
  groups: ModelPickerGroup[];
  value?: string;
  onChange: (value: string) => void;
  expandedGroupIds: readonly string[];
  onGroupToggle: (id: string) => void;
  emptyText?: string;
  emptyAction?: { label: string; onClick: () => void };
  onClose?: () => void;
}

function Chevron({ collapsed = false }: { collapsed?: boolean }) {
  return <svg className={`ui-model-menu__chevron model-group-chevron${collapsed ? ' collapsed' : ''}`}
    width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
    <polyline points="6 9 12 15 18 9" />
  </svg>;
}

function ModelBadge({ group }: { group: ModelPickerGroup }) {
  return group.icon ?? <span className={`ui-model-menu__badge ui-model-menu__badge--${group.tone ?? 'brand'}`} aria-hidden="true">
    {group.badgeText || Array.from(group.label).slice(0, 2).join('')}
  </span>;
}

function focusModelMenuControl(menu: HTMLElement | null, control?: HTMLButtonElement) {
  if (!control) return;
  control.focus({ preventScroll: true });
  const panel = menu?.closest<HTMLElement>('.ui-model-menu__surface, .model-dropdown');
  const surface = panel?.querySelector<HTMLElement>('.ui-model-menu') ?? panel;
  if (!surface) return;
  const viewport = surface.getBoundingClientRect();
  const rect = control.getBoundingClientRect();
  const scale = surface.offsetHeight > 0 ? viewport.height / surface.offsetHeight : 1;
  if (scale <= 0) return;
  // A pinned group header covers the first row when navigating upwards.
  const header = control.closest('.ui-model-menu__items')?.previousElementSibling;
  const top = viewport.top + (header?.getBoundingClientRect().height ?? 0);
  if (rect.top < top) surface.scrollTop += (rect.top - top) / scale;
  else if (rect.bottom > viewport.bottom) surface.scrollTop += (rect.bottom - viewport.bottom) / scale;
}

interface ModelMenuPortalProps {
  motion?: ReturnType<typeof useModelTriggerMotion>['motion'];
  id: string;
  open: boolean;
  anchor: RefObject<HTMLElement | null> | HTMLElement | null;
  position?: Parameters<typeof trackModelMenuPosition>[2];
  panelRef: RefObject<HTMLDivElement | null>;
  children: ReactNode;
  onBlur?: FocusEventHandler<HTMLDivElement>;
}

function subscribeFullscreen(listener: () => void) {
  document.addEventListener('fullscreenchange', listener);
  return () => document.removeEventListener('fullscreenchange', listener);
}

/** Only the last rendered menu stays for the visual exit. The caller closes
 * immediately, releasing focus, outside listeners and workflow probes. */
function ModelMenuSurface({ id, anchor, position, panelRef, children, onBlur, motion }: Omit<ModelMenuPortalProps, 'open'>) {
  const [present, remove] = usePresence();
  // A body portal sits behind the fullscreen element. Only move menus belonging to that stage.
  const host = useSyncExternalStore(subscribeFullscreen, () => {
    const stage = document.fullscreenElement;
    const trigger = anchor && 'current' in anchor ? anchor.current : anchor;
    return stage && trigger && stage.contains(trigger) ? stage : document.body;
  });
  const glass = useLiquidGlassEnabled(anchor);
  const pathRef = useRef<SVGPathElement>(null);
  const plain = useRef<ReturnType<typeof createSelectMotion> | null>(null);
  const exit = useRef(remove);
  useLayoutEffect(() => { exit.current = remove; }, [remove]);
  // Keep the same anchor for the return trip, even after the caller has closed the menu.
  useLayoutEffect(() => {
    const panel = panelRef.current;
    const trigger = anchor && 'current' in anchor ? anchor.current : anchor;
    if (!panel || !trigger) return;
    const input = motion?.current;
    input?.trigger?.toggle(true, !!input.keyboard);
    let bounds: DOMRect;
    const stop = trackModelMenuPosition(trigger, panel, position, rect => { bounds = rect; });
    // Read the resting anchor from the positioner, never the previous frame's pull.
    if (!glass && pathRef.current && !input?.keyboard && selectMotionAllowed()) {
      plain.current = createSelectMotion(trigger, panel, pathRef.current, () => exit.current?.(), () => bounds);
    }
    const onKey = () => { if (input) input.keyboard = true; };
    const onPointer = () => { if (input) input.keyboard = false; };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('pointerdown', onPointer, true);
    // The observer pairs the two canvases on the next frame. Avoid flashing an entire
    // static menu first, but release the fallback if no surface can be allocated.
    let frame = 0;
    if (glass) {
      panel.dataset.glassPending = '';
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => { delete panel.dataset.glassPending; });
      });
    }
    return () => {
      stop();
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('pointerdown', onPointer, true);
      plain.current?.dispose();
      plain.current = null;
      input?.trigger?.toggle(false, glass || !!input.keyboard);
      cancelAnimationFrame(frame);
      delete panel.dataset.glassPending;
    };
  }, [anchor, glass, panelRef, position, motion, host]);

  useLayoutEffect(() => {
    if (motion?.current.keyboard) {
      plain.current?.dispose();
      plain.current = null;
    } else {
      plain.current?.play(present);
    }
  }, [present, anchor, glass, panelRef, position, motion, host]);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    // A rapid reopen can reuse the exiting tree without remounting ModelMenu.
    if (!present || !panel) return;
    // The child chose its group before the viewport height was applied. Scroll it
    // into view again if positioning made the list shorter.
    const selected = panel.querySelector<HTMLButtonElement>('[data-model-menu-control]:focus')
      ?? panel.querySelector<HTMLButtonElement>('[aria-checked="true"]:not(:disabled)')
      ?? panel.querySelector<HTMLButtonElement>('.ui-model-menu__group.has-active > [data-model-menu-group]:not(:disabled)')
      ?? panel.querySelector<HTMLButtonElement>('[data-model-menu-control]:not(:disabled)');
    focusModelMenuControl(panel, selected ?? undefined);
  }, [panelRef, present, host]);

  useEffect(() => {
    if (present) return;
    const panel = panelRef.current;
    if (!plain.current && !panel?.matches('[data-glass-popup]:not([data-glass-off])')) {
      remove?.();
      return;
    }
    // glass-hold finishes when the lens lands. Only guard against a lost renderer here.
    const timeout = window.setTimeout(() => remove?.(), 1000);
    return () => window.clearTimeout(timeout);
  }, [glass, panelRef, present, remove, host]);

  return createPortal(
    <div id={id} ref={panelRef} className="ui-model-menu__surface nowheel nodrag nopan"
      data-ui-select-portal={present ? '' : undefined}
      data-plain-menu={glass ? undefined : ''}
      data-liquid-menu={glass ? '' : undefined}
      data-glass-grouped={glass ? '' : undefined}
      data-glass-skip={glass ? '' : undefined}
      data-open={present ? '' : undefined}
      data-ending-style={!present ? '' : undefined}
      inert={!present} onBlur={present ? onBlur : undefined}
      onAnimationEnd={event => {
        if (!present && event.animationName === 'glass-hold') remove?.();
      }}>
      {!glass && <svg className="ui-select__surface" aria-hidden="true"><path ref={pathRef} /></svg>}
      {children}
    </div>, host,
  );
}

export function ModelMenuPortal({ open, ...props }: ModelMenuPortalProps) {
  return <AnimatePresence>{open && <ModelMenuSurface key={props.id} {...props} />}</AnimatePresence>;
}

/** 公共菜单不读取配置、凭据或默认偏好；折叠与选择均由调用方控制。 */
export function ModelMenu({ children, groups, value, onChange, expandedGroupIds, onGroupToggle,
  emptyText, emptyAction, onClose }: ModelMenuProps) {
  const t = useT();
  const menuRef = useRef<HTMLDivElement>(null);
  const focusGroupRef = useRef<string | null>(null);
  const initialFocusRef = useRef(false);
  const menuId = useId();
  const visibleGroups = groups.filter((group) => group.items.length > 0);

  const focusControl = useCallback((control?: HTMLButtonElement) => {
    focusModelMenuControl(menuRef.current, control);
  }, []);

  useLayoutEffect(() => {
    if (initialFocusRef.current) return;
    const root = menuRef.current;
    const scope = root?.closest<HTMLElement>('.ui-model-menu__surface') ?? root;
    const controls = Array.from(scope?.querySelectorAll<HTMLButtonElement>('[data-model-menu-control]:not(:disabled)') ?? []);
    const selectedGroup = visibleGroups.find((group) => group.items.some((item) => item.value === value));
    const target = controls.find((control) => control.getAttribute('aria-checked') === 'true')
      ?? (selectedGroup ? controls.find((control) => control.dataset.modelMenuGroup === selectedGroup.id) : undefined)
      ?? controls[0];
    if (!target) { root?.focus({ preventScroll: true }); return; }
    initialFocusRef.current = true;
    focusControl(target);
  });

  useLayoutEffect(() => {
    const groupId = focusGroupRef.current;
    if (!groupId || !expandedGroupIds.includes(groupId)) return;
    focusGroupRef.current = null;
    const controls = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[data-model-menu-control]:not(:disabled)') ?? []);
    focusControl(controls.find((control) => control.dataset.modelMenuOwner === groupId && !control.dataset.modelMenuGroup));
  }, [expandedGroupIds, focusControl]);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose?.();
      return;
    }
    const menu = menuRef.current;
    const scope = menu?.closest<HTMLElement>('.ui-model-menu__surface') ?? menu;
    const controls = Array.from(scope?.querySelectorAll<HTMLButtonElement>('[data-model-menu-control]:not(:disabled)') ?? []);
    const target = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-model-menu-control]');
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      if (!controls.length) return;
      const index = target ? controls.indexOf(target) : -1;
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? controls.length - 1
        : index < 0 ? (event.key === 'ArrowUp' ? controls.length - 1 : 0)
          : (index + (event.key === 'ArrowDown' ? 1 : -1) + controls.length) % controls.length;
      focusControl(controls[next]);
      return;
    }
    if (!target || !menu?.contains(target) || (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft')) return;
    event.preventDefault();
    const groupId = target.dataset.modelMenuGroup || target.dataset.modelMenuOwner;
    const group = visibleGroups.find((candidate) => candidate.id === groupId);
    if (!group || group.disabled) return;
    const expanded = expandedGroupIds.includes(group.id);
    if (event.key === 'ArrowRight' && target.dataset.modelMenuGroup) {
      if (expanded) focusControl(controls.find((control) => control.dataset.modelMenuOwner === group.id && !control.dataset.modelMenuGroup));
      else { focusGroupRef.current = group.id; onGroupToggle(group.id); }
    } else if (event.key === 'ArrowLeft') {
      focusGroupRef.current = null;
      focusControl(controls.find((control) => control.dataset.modelMenuGroup === group.id));
      if (expanded) onGroupToggle(group.id);
    }
  };

  // Share three reveal beats across all groups, like a short Select.
  let itemIndex = children ? 1 : 0;
  const itemStyle = () => ({ '--glass-i': Math.min(itemIndex++, 2) } as CSSProperties);
  return <div ref={menuRef} className="ui-model-menu" role="menu" aria-label={t('模型与工作流')} tabIndex={-1}
    onKeyDown={handleKeyDown}>
    {children}
    {visibleGroups.length === 0 ? <>
      <p className="ui-model-menu__empty" role="status">{emptyText ?? t('暂无可用模型')}</p>
      {emptyAction && <button type="button" role="menuitem" tabIndex={-1} data-model-menu-control=""
        className="ui-menu__item" onClick={(event) => { event.stopPropagation(); emptyAction.onClick(); }}>
        {emptyAction.label}
      </button>}
    </>
      : visibleGroups.map((group, groupIndex) => {
        const expanded = !group.disabled && expandedGroupIds.includes(group.id);
        const headerId = `${menuId}-group-${groupIndex}`;
        const itemsId = `${headerId}-items`;
        return <section key={group.id} className={`ui-model-menu__group model-group${group.items.some((item) => item.value === value) ? ' has-active' : ''} ${group.className ?? ''}`}>
          <button type="button" id={headerId} className={`ui-model-menu__header model-group-header${group.disabled ? ' disabled' : ''}`}
            role="menuitem" tabIndex={-1} disabled={group.disabled} data-disabled={group.disabled ? '' : undefined}
            style={itemStyle()} aria-expanded={expanded} aria-controls={expanded ? itemsId : undefined}
            title={group.disabledReason || group.label} data-model-menu-control="" data-model-menu-group={group.id}
            onClick={(event) => { event.stopPropagation(); if (!group.disabled) onGroupToggle(group.id); }}>
            <ModelBadge group={group} />
            <span className="ui-model-menu__group-info model-group-info">
              <span className="ui-model-menu__group-name model-group-name">{group.label}</span>
              {group.description && <span className="ui-model-menu__group-description model-group-desc">{group.description}</span>}
            </span>
            {group.disabled ? <svg className="model-lock-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <rect x="3" y="11" width="18" height="11" rx="2" /><path d="M7 11V7a5 5 0 0 1 10 0v4" />
            </svg> : <Chevron collapsed={!expanded} />}
          </button>
          {expanded && <div id={itemsId} role="group" data-glass-item="" style={itemStyle()} aria-labelledby={headerId} className="ui-model-menu__items model-group-items model-group-items-models">
            {group.items.map((item) => <button key={item.value} type="button"
              className={`ui-model-menu__item model-item model-item-model${item.value === value ? ' active' : ''}${item.disabled ? ' disabled' : ''}`}
              role="menuitemradio" data-glass-pick="" data-disabled={item.disabled ? '' : undefined}
              aria-checked={item.value === value} tabIndex={-1} disabled={item.disabled}
              title={item.title || item.description || item.label} data-model-menu-control="" data-model-menu-owner={group.id}
              onClick={(event) => { event.stopPropagation(); if (!item.disabled && !group.disabled) onChange(item.value); }}>
              {item.icon}
              <span className="ui-model-menu__item-info model-item-info">
                <span className="ui-model-menu__item-name model-item-name" title={item.label}>{item.label}</span>
                {item.description && <span className="ui-model-menu__item-description model-item-desc" title={item.description}>{item.description}</span>}
              </span>
              <span className="ui-model-menu__status model-item-status" aria-hidden="true">
                {item.value === value && <svg className="model-item-check" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                  <polyline points="20 6 9 17 4 12" />
                </svg>}
              </span>
            </button>)}
          </div>}
        </section>;
      })}
  </div>;
}

export interface ModelPickerProps {
  groups: ModelPickerGroup[];
  value?: string;
  onChange: (value: string) => void;
  placeholder?: string;
  emptyText?: string;
  disabled?: boolean;
  name?: string;
  'aria-label'?: string;
  className?: string;
  defaultExpandedGroupIds?: string[];
  clearLabel?: string;
}

/** 表单入口与视口内 Portal；模型目录、连接状态和选择副作用始终留在宿主。 */
export default function ModelPicker({ groups, value, onChange, placeholder: customPlaceholder, emptyText,
  disabled = false, name, 'aria-label': ariaLabel, className = '', defaultExpandedGroupIds = [], clearLabel }: ModelPickerProps) {
  const t = useT();
  const placeholder = customPlaceholder ?? t('选择模型');
  const [open, setOpen] = useState(false);
  if (disabled && open) setOpen(false);
  const [expandedGroupIds, setExpandedGroupIds] = useState<Set<string>>(() => new Set(defaultExpandedGroupIds));
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const portalRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const expanded = open && !disabled;
  const currentGroup = groups.find((group) => group.items.some((item) => item.value === value));
  const current = currentGroup?.items.find((item) => item.value === value);
  const { motion, handlers, labelRef } = useModelTriggerMotion(disabled, current?.label);
  const close = (restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true });
  };

  useEffect(() => {
    if (!expanded) return;
    const pointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!wrapRef.current?.contains(target) && !portalRef.current?.contains(target)) setOpen(false);
    };
    const keyDown = (event: globalThis.KeyboardEvent) => {
      const target = event.target as Node;
      if (event.key !== 'Escape' && !wrapRef.current?.contains(target) && !portalRef.current?.contains(target)) return;
      if (event.isComposing || event.keyCode === 229) { event.stopImmediatePropagation(); return; }
      if (event.key === 'Escape' || event.key === 'Tab') {
        setOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
        if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); }
      }
    };
    document.addEventListener('mousedown', pointerDown, true);
    window.addEventListener('keydown', keyDown, true);
    return () => {
      document.removeEventListener('mousedown', pointerDown, true);
      window.removeEventListener('keydown', keyDown, true);
    };
  }, [expanded]);

  return <div ref={wrapRef} className={`ui-select ui-select--custom ui-model-picker nodrag nopan ${className}`}>
    {name && <input type="hidden" name={name} value={value ?? ''} disabled={disabled} />}
    <button ref={triggerRef} {...handlers} type="button" className="ui-select__control ui-select__trigger ui-model-picker__trigger"
      disabled={disabled} title={current?.label || placeholder} aria-label={ariaLabel || placeholder}
      data-liquid-select={menuId} data-glass-fill="" aria-haspopup="menu" aria-expanded={expanded} aria-controls={expanded ? menuId : undefined}
      onClick={(event) => { event.stopPropagation(); setOpen((state) => !state); }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !expanded) return;
        event.stopPropagation();
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); setOpen(true); }
      }}>
      {currentGroup && <ModelBadge group={currentGroup} />}
      <span ref={labelRef} className={`ui-model-picker__label${current ? '' : ' is-placeholder'}`}>{current?.label || placeholder}</span>
      <Chevron collapsed={!expanded} />
    </button>
    <ModelMenuPortal id={menuId} open={expanded} anchor={triggerRef} panelRef={portalRef} motion={motion}>
      <ModelMenu groups={groups} value={value} expandedGroupIds={[...expandedGroupIds]} emptyText={emptyText}
        onChange={(next) => { close(true); onChange(next); }} onClose={() => close(true)}
        onGroupToggle={(id) => setExpandedGroupIds((current) => {
          const next = new Set(current);
          if (next.has(id)) next.delete(id); else next.add(id);
          return next;
        })}>
        {clearLabel && <button type="button" className="ui-model-picker__clear ui-menu__item" role="menuitem" tabIndex={-1} data-model-menu-control=""
          onClick={(event) => { event.stopPropagation(); close(true); onChange(''); }}>{clearLabel}</button>}
      </ModelMenu>
    </ModelMenuPortal>
  </div>;
}
