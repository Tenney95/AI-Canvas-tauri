import { useCallback, useLayoutEffect, useState, type RefObject } from 'react';
import { flushSync } from 'react-dom';

const ROW_BUFFER = 2;
const MAX_EAGER_ROWS = 12;
// The editor alone occupies 52 CSS pixels. Layout measures the exact window before first paint.
const MIN_EDITOR_HEIGHT = 52;

interface EditorWindow {
  first: number;
  end: number;
}

/** Read actual row bounds, including varying cinematography/column heights and canvas zoom. */
export function visibleShotlistEditorWindow(
  count: number, viewport: Pick<DOMRect, 'top' | 'bottom'>,
  bounds: (index: number) => Pick<DOMRect, 'top' | 'bottom'>,
): EditorWindow {
  const boundary = (pastBoundary: (index: number) => boolean) => {
    let low = 0;
    let high = count;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (pastBoundary(middle)) high = middle;
      else low = middle + 1;
    }
    return low;
  };
  return {
    first: Math.max(0, boundary((i) => bounds(i).bottom > viewport.top) - ROW_BUFFER),
    end: Math.min(count, boundary((i) => bounds(i).top >= viewport.bottom) + ROW_BUFFER),
  };
}

/** Window only the heavy editable cells. All rows retain their natural layout and media controls. */
export function useShotlistEditorWindow(
  tableRef: RefObject<HTMLTableElement | null>, count: number, nodeHeight: number, fullscreen: boolean, columns: string,
) {
  const [range, setRange] = useState<EditorWindow>(() => ({
    first: 0, end: Math.ceil(nodeHeight / MIN_EDITOR_HEIGHT) + ROW_BUFFER,
  }));
  const [activeRow, setActiveRow] = useState<string>();
  useLayoutEffect(() => {
    if (count <= MAX_EAGER_ROWS) return;
    const table = tableRef.current;
    const scroll = table?.parentElement;
    const body = table?.tBodies[0];
    if (!table || !scroll || !body) return;
    let lastRange: EditorWindow | undefined;
    const measure = (synchronous: boolean) => {
      const viewport = scroll.getBoundingClientRect();
      if (viewport.bottom <= viewport.top) return;
      const next = visibleShotlistEditorWindow(body.rows.length, viewport,
        (i) => body.rows[i].getBoundingClientRect());
      if (next.first === lastRange?.first && next.end === lastRange.end) return;
      lastRange = next;
      const update = () => setRange((current) => current.first === next.first && current.end === next.end ? current : next);
      if (synchronous) flushSync(update);
      else update();
    };
    const onScroll = () => measure(true);
    const onFocus = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const row = target.closest<HTMLTableRowElement>('tr[data-shot-row-id]');
      if (!row || row.parentElement !== body) return;
      const cell = target.closest('td');
      if (cell && target.matches('[data-shot-editor-placeholder]')) {
        // Tab (including reverse entry from outside the table) lands in the same
        // logical cell once. The original editor takes focus before the next key.
        flushSync(() => setActiveRow(row.dataset.shotRowId));
        cell.querySelector<HTMLElement>('[contenteditable="true"]')?.focus();
      } else {
        setActiveRow(row.dataset.shotRowId);
      }
    };
    // Compositor scrolling may bring an offscreen cell under the pointer before the scroll event.
    const onPointerOver = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest('[data-shot-editor-placeholder]')) measure(true);
    };
    measure(false);
    const observer = new ResizeObserver(() => measure(true));
    observer.observe(scroll);
    observer.observe(table);
    const rowOrder = new MutationObserver(() => measure(true));
    rowOrder.observe(body, { childList: true });
    scroll.addEventListener('scroll', onScroll, { passive: true });
    table.addEventListener('focusin', onFocus);
    table.addEventListener('pointerover', onPointerOver, true);
    return () => {
      observer.disconnect();
      rowOrder.disconnect();
      scroll.removeEventListener('scroll', onScroll);
      table.removeEventListener('focusin', onFocus);
      table.removeEventListener('pointerover', onPointerOver, true);
    };
  }, [count, fullscreen, columns, tableRef]);

  return { range, activeRow, all: count <= MAX_EAGER_ROWS };
}

const ESTIMATED_SHOT_ROW_HEIGHT = 60;
const MOUNTED_SHOT_ROW = 'tr[data-shot-row-mounted]';
const SHOT_ROW_FOCUSABLE = 'button, [href], input, select, textarea, [tabindex], [contenteditable], audio[controls], video[controls]';

function shotlistRowViewport(scroll: HTMLElement, header: HTMLTableSectionElement | null) {
  const { top, bottom, left } = scroll.getBoundingClientRect();
  const scale = scroll.offsetHeight ? (bottom - top) / scroll.offsetHeight : 1;
  const contentTop = top + scroll.clientTop * scale;
  const contentLeft = left + scroll.clientLeft * scale;
  return {
    top: Math.max(contentTop, header?.getBoundingClientRect().bottom ?? contentTop),
    bottom: contentTop + scroll.clientHeight * scale,
    left: contentLeft,
    right: contentLeft + scroll.clientWidth * scale,
    scale,
  };
}

function focusShotlistRowControl(row: HTMLTableRowElement, backwards: boolean) {
  const controls = Array.from(row.querySelectorAll<HTMLElement>(SHOT_ROW_FOCUSABLE));
  if (backwards) controls.reverse();
  for (const control of controls) {
    const editingHost = control.isContentEditable && !control.hasAttribute('tabindex');
    if ((control.tabIndex < 0 && !editingHost) || control.matches(':disabled') || control.closest('[inert]')
        || !control.getClientRects().length) continue;
    control.focus({ preventScroll: true });
    if (control === row.ownerDocument.activeElement) return control;
  }

  // A busy row can have no enabled controls. Keep the logical position for the next native Tab.
  row.tabIndex = -1;
  row.focus({ preventScroll: true });
  return row;
}

/** Keep stable row boxes for layout and drag hit testing, with live cells near the scroll viewport. */
export function useShotlistRowWindow(
  tableRef: RefObject<HTMLTableElement | null>, rows: readonly { id: string }[],
  nodeHeight: number, fullscreen: boolean, columns: string,
) {
  const count = rows.length;
  const [range, setRange] = useState<EditorWindow>(() => ({
    first: 0, end: Math.ceil(nodeHeight / ESTIMATED_SHOT_ROW_HEIGHT) + ROW_BUFFER,
  }));
  const [focusedRowId, setFocusedRowId] = useState<string>();
  const [heights, setHeights] = useState<ReadonlyMap<string, number>>(() => new Map());

  useLayoutEffect(() => {
    const table = tableRef.current;
    const scroll = table?.parentElement;
    const body = table?.tBodies[0];
    if (fullscreen || !count || !table || !scroll || !body) return;
    const focusScope = table.closest('.shotlist-node') ?? table;

    let lastRange: EditorWindow | undefined;
    const measure = (synchronous: boolean) => {
      const viewport = shotlistRowViewport(scroll, table.tHead);
      if (viewport.bottom <= viewport.top) return;
      const next = visibleShotlistEditorWindow(body.rows.length, viewport, (i) => body.rows[i].getBoundingClientRect());
      if (next.first === lastRange?.first && next.end === lastRange.end) return;
      lastRange = next;
      const activeRow = table.ownerDocument.activeElement?.closest<HTMLTableRowElement>(MOUNTED_SHOT_ROW);
      const update = () => {
        if (activeRow?.parentElement === body) setFocusedRowId(activeRow.dataset.shotRowId);
        setRange((current) => current.first === next.first && current.end === next.end ? current : next);
      };
      if (synchronous) flushSync(update);
      else update();
    };

    const observedRows = new Set<HTMLTableRowElement>();
    const resize = new ResizeObserver((entries) => {
      const measured = new Map<string, number>();
      for (const entry of entries) {
        if (!(entry.target instanceof HTMLTableRowElement) || !observedRows.has(entry.target)) continue;
        const { shotRowId } = entry.target.dataset;
        const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.target.offsetHeight;
        if (shotRowId && height > 0) measured.set(shotRowId, height);
      }
      if (measured.size) setHeights((current) => {
        if ([...measured].every(([id, height]) => current.get(id) === height)) return current;
        return new Map([...current, ...measured]);
      });
      measure(true);
    });
    const syncObservedRows = () => {
      const mounted = new Set(body.querySelectorAll<HTMLTableRowElement>(MOUNTED_SHOT_ROW));
      for (const row of observedRows) {
        if (mounted.has(row)) continue;
        resize.unobserve(row);
        observedRows.delete(row);
      }
      for (const row of mounted) {
        if (observedRows.has(row)) continue;
        resize.observe(row);
        observedRows.add(row);
      }
    };
    const changes = new MutationObserver((entries) => {
      if (!entries.some((entry) => entry.type === 'attributes' || entry.target === body)) return;
      syncObservedRows();
      measure(true);
    });
    const onScroll = () => measure(true);
    const onFocus = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const row = target.closest<HTMLTableRowElement>(MOUNTED_SHOT_ROW);
      if (row?.parentElement === body) setFocusedRowId(row.dataset.shotRowId);
      else if (!target.closest('[data-shot-row-focus]')) setFocusedRowId(undefined);
    };
    const onPointerOver = (event: PointerEvent) => {
      if (!(event.target instanceof Element)) return;
      const row = event.target.closest('tr[data-shot-row-id]');
      // The compositor can expose a row before the scroll event arrives on the main thread.
      if (row?.parentElement === body && !row.matches(MOUNTED_SHOT_ROW)) measure(true);
    };
    measure(false);
    resize.observe(scroll);
    resize.observe(table);
    syncObservedRows();
    changes.observe(body, { childList: true, attributes: true, subtree: true, attributeFilter: ['data-shot-row-mounted'] });
    scroll.addEventListener('scroll', onScroll, { passive: true });
    focusScope.addEventListener('focusin', onFocus);
    table.addEventListener('pointerover', onPointerOver, true);
    return () => {
      resize.disconnect();
      changes.disconnect();
      scroll.removeEventListener('scroll', onScroll);
      focusScope.removeEventListener('focusin', onFocus);
      table.removeEventListener('pointerover', onPointerOver, true);
    };
  }, [columns, count, fullscreen, tableRef]);

  const focusRow = useCallback((rowId: string, backwards: boolean) => {
    const table = tableRef.current;
    const scroll = table?.parentElement;
    const row = table?.tBodies[0]?.rows[rows.findIndex(({ id }) => id === rowId)];
    if (fullscreen || !table || !scroll || row?.dataset.shotRowId !== rowId) return;

    flushSync(() => setFocusedRowId(rowId));
    const focusedControl = focusShotlistRowControl(row, backwards);
    const viewport = shotlistRowViewport(scroll, table.tHead);
    const bounds = focusedControl.getBoundingClientRect();
    if (viewport.scale > 0) {
      const top = bounds.top < viewport.top ? bounds.top - viewport.top : Math.max(0, bounds.bottom - viewport.bottom);
      const left = bounds.left < viewport.left ? bounds.left - viewport.left : Math.max(0, bounds.right - viewport.right);
      if (top || left) scroll.scrollBy({ top: top / viewport.scale, left: left / viewport.scale, behavior: 'instant' });
    }
  }, [fullscreen, rows, tableRef]);

  return { range, focusedRowId, heights, estimatedHeight: ESTIMATED_SHOT_ROW_HEIGHT, focusRow };
}
