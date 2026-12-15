import { useLayoutEffect, useRef, useState } from 'react';

type Bounds = Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>;
type ToolbarItem = { key: string; width: number; zone: number };
type MoreItem = { width: number; zone: number; temporary: boolean };

/** 原有的「更多」留在用户放的位置。没有这个入口时，只在确实放不下时才预留它。 */
export function toolbarOverflow(items: ToolbarItem[], available: number, more: MoreItem) {
  // 区内间隔 1px，跨区再加分隔线及两侧空隙，总计 12px。
  let total = 0;
  let count = 0;
  let sharesZone = false;
  items.forEach((item, index) => {
    if (index) total += item.zone === items[index - 1].zone ? 1 : 12;
    total += item.width;
    sharesZone ||= more.zone === item.zone;
    if (total + more.width + (sharesZone ? 1 : 12) <= available) count = index + 1;
  });
  if (more.temporary && total <= available) return [];
  return items.slice(count).map((item) => item.key);
}

function clampStart(start: number, size: number, min: number, max: number) {
  return Math.max(min, Math.min(start, max - size));
}

export function toolbarMenuPlacement(anchor: Bounds, area: Bounds, width: number, height: number, scale: number, gap = 12) {
  const above = anchor.top - area.top - gap * scale;
  const below = area.bottom - anchor.bottom - gap * scale;
  const left = (anchor.left + anchor.right - width) / 2;
  return {
    below: above < height && below > above,
    shift: (clampStart(left, width, area.left, area.right) - left) / scale,
    maxHeight: Math.max(0, Math.max(above, below)) / scale,
  };
}

export function toolbarBounds(box: Bounds, viewport: Bounds, controls?: Bounds, header?: Bounds, sidebar?: Bounds): Bounds {
  // 底栏已经扣除了停靠助手的实际宽度和边距，独立窗口不会占用这里的空间。
  const right = Math.min(viewport.right - 8, box.right - 8, controls?.right ?? Infinity);
  const left = Math.max(viewport.left, box.left) + 8;
  return {
    left: sidebar && right - sidebar.right > 100 ? Math.max(left, sidebar.right + 8) : left,
    right,
    top: Math.max(viewport.top, box.top, header?.bottom ?? 0) + 8,
    bottom: Math.min(viewport.bottom, box.bottom, controls?.top ?? Infinity) - 8,
  };
}

export function toolbarAnchorVisible(anchor: Bounds, area: Bounds) {
  return anchor.right > area.left && anchor.left < area.right && anchor.bottom > area.top && anchor.top < area.bottom;
}

/** 平移、缩放只改 transform，不会触发 ResizeObserver。只跟踪当前可见节点及其视口。 */
function observeToolbar(element: HTMLElement, update: (area: Bounds, moved: boolean) => void, dismiss?: () => void) {
  const shell = element.closest('.node-toolbar-shell');
  const canvas = element.closest('.react-flow') ?? document.documentElement;
  const workspace = canvas.closest('.app-canvas-viewport');
  const controls = canvas.querySelector('.canvas-bottom-controls');
  let area: Bounds | undefined;
  const position = (moved = false) => {
    if (!element.isConnected || element.closest('[inert]') || (dismiss && element.closest('[data-offscreen]'))) {
      dismiss?.();
      return;
    }
    if (!area || !moved) {
      const viewport = window.visualViewport;
      const left = viewport?.offsetLeft ?? 0;
      const top = viewport?.offsetTop ?? 0;
      const app = canvas.closest('.app-shell');
      area = toolbarBounds(
        canvas.getBoundingClientRect(),
        { left, top, right: left + (viewport?.width ?? window.innerWidth), bottom: top + (viewport?.height ?? window.innerHeight) },
        controls?.getBoundingClientRect(),
        app?.querySelector('.app-header')?.getBoundingClientRect(),
        app?.querySelector('.sidebar-floating')?.getBoundingClientRect(),
      );
    }
    update(area, moved);
  };
  const refresh = () => position();
  const resize = new ResizeObserver(refresh);
  const move = new MutationObserver((records) => position(records.every((record) => record.attributeName === 'style')));
  const stop = () => {
    resize.disconnect();
    move.disconnect();
    window.removeEventListener('resize', refresh);
    window.visualViewport?.removeEventListener('resize', refresh);
    window.visualViewport?.removeEventListener('scroll', refresh);
  };
  const sync = () => {
    stop();
    if ((shell && !shell.classList.contains('is-visible')) || workspace?.hasAttribute('inert')) {
      dismiss?.();
      return;
    }
    resize.observe(canvas);
    if (controls) resize.observe(controls);
    resize.observe(element);
    for (const selector of ['.react-flow__viewport', '.react-flow__node']) {
      const parent = element.closest(selector);
      if (parent) move.observe(parent, { attributeFilter: ['style'] });
    }
    const bar = element.closest('.node-floating-toolbar');
    if (bar) {
      resize.observe(bar);
      move.observe(bar, { childList: true, subtree: true, attributeFilter: ['inert', 'data-tooltip', 'data-offscreen'] });
    }
    window.addEventListener('resize', refresh);
    window.visualViewport?.addEventListener('resize', refresh);
    window.visualViewport?.addEventListener('scroll', refresh);
    position();
  };
  const visibility = new MutationObserver(sync);
  if (shell) visibility.observe(shell, { attributeFilter: ['class'], childList: true });
  if (workspace) visibility.observe(workspace, { attributeFilter: ['inert'] });
  sync();
  return () => { visibility.disconnect(); stop(); };
}

export function useImageToolbarViewport(enabled: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState<string[]>([]);
  useLayoutEffect(() => {
    const bar = ref.current;
    const node = bar?.closest<HTMLElement>('.node-wrapper');
    if (!enabled || !bar || !node) return;
    let lastWidth = 0;
    const items: ToolbarItem[] = [];
    let more: MoreItem | undefined;
    return observeToolbar(bar, (area, moved) => {
      const anchor = node.getBoundingClientRect();
      const visible = toolbarAnchorVisible(anchor, area);
      bar.toggleAttribute('data-offscreen', !visible);
      if (!visible) return;
      const rect = bar.getBoundingClientRect();
      if (!rect.width || !rect.height || !anchor.width) return;
      const zoom = anchor.width / node.offsetWidth;
      const scale = rect.height / bar.offsetHeight;
      const available = (area.right - area.left) / scale;
      // 平移和缩放时复用按钮的自然宽度，只有尺寸或内容变化才重新测量。
      if (!moved || !more) {
        items.length = 0;
        more = undefined;
        bar.querySelectorAll('.img-toolbar-zone').forEach((zone, index) => {
          zone.querySelectorAll<HTMLElement>('[data-toolbar-key]').forEach((slot) => {
            const width = slot.getBoundingClientRect().width / scale;
            const key = slot.dataset.toolbarKey;
            if (key === 'more') {
              more = { width, zone: index, temporary: slot.hasAttribute('data-temporary') };
            } else if (key) {
              items.push({ key, width, zone: index });
            }
          });
        });
      }
      if (!moved || Math.abs(available - lastWidth) >= 0.1) {
        lastWidth = available;
        // 两边各 6px 内边距加 1px 边框，和 .img-toolbar 一致。
        const next = more ? toolbarOverflow(items, available - 14, more) : [];
        setOverflow((old) => old.length === next.length && old.every((key, i) => key === next[i]) ? old : next);
      }
      const left = anchor.left + (anchor.width - rect.width) / 2;
      const top = anchor.top + (bar.offsetTop + bar.offsetHeight) * zoom - rect.height;
      bar.style.setProperty('--toolbar-shift-x', `${(clampStart(left, rect.width, area.left, area.right) - left) / zoom}px`);
      bar.style.setProperty('--toolbar-shift-y', `${(clampStart(top, rect.height, area.top, area.bottom) - top) / zoom}px`);
    });
  }, [enabled]);
  return { ref, overflow };
}

export function useToolbarMenu(gap = 12) {
  const [open, setOpen] = useState(false);
  const wrapper = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const trigger = wrapper.current;
    const panel = menu.current;
    if (!open || !trigger || !panel) return;
    const close = () => setOpen(false);
    const stop = observeToolbar(panel, (area) => {
      const anchor = trigger.getBoundingClientRect();
      if (!anchor.height) return;
      const scale = anchor.height / trigger.offsetHeight;
      panel.style.setProperty('--menu-width', `${(area.right - area.left) / scale}px`);
      const rect = panel.getBoundingClientRect();
      const height = panel.hasAttribute('data-scroll') && !panel.querySelector('.multigrid-menu')
        ? Math.max(rect.height, (panel.scrollHeight + 2) * scale) : rect.height;
      const placement = toolbarMenuPlacement(anchor, area, rect.width, height, scale, gap);
      panel.classList.toggle('multigrid-menu--below', placement.below);
      panel.toggleAttribute('data-scroll', height > placement.maxHeight * scale + 0.5);
      panel.style.setProperty('--menu-shift', `${placement.shift}px`);
      panel.style.setProperty('--menu-height', `${placement.maxHeight}px`);
    }, close);
    const outside = (event: MouseEvent) => {
      if (!trigger.contains(event.target as Node)) close();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || panel.querySelector('.multigrid-menu')) return;
      event.stopPropagation();
      close();
      trigger.querySelector('button')?.focus({ preventScroll: true });
    };
    document.addEventListener('mousedown', outside, true);
    document.addEventListener('keydown', escape);
    return () => {
      stop();
      document.removeEventListener('mousedown', outside, true);
      document.removeEventListener('keydown', escape);
    };
  }, [open, gap]);
  return { open, setOpen, wrapper, menu };
}
