import { Children, isValidElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import VolcengineBillingSettings from '../../src/components/settings/VolcengineBillingSettings';

const driver = vi.hoisted(() => ({
  slots: [] as unknown[], cursor: 0,
  query: vi.fn(), preview: vi.fn(),
}));
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useState: <T,>(initial: T | (() => T)) => {
    const slot = driver.cursor++;
    if (!(slot in driver.slots)) driver.slots[slot] = typeof initial === 'function' ? (initial as () => T)() : initial;
    return [driver.slots[slot], (next: T | ((current: T) => T)) => {
      driver.slots[slot] = typeof next === 'function' ? (next as (current: T) => T)(driver.slots[slot] as T) : next;
    }];
  },
  useEffect: () => undefined,
  useRef: <T,>(current: T) => ({ current }),
  useCallback: <T,>(callback: T) => callback,
}));
vi.mock('../../src/store/useAppStore', () => ({
  useAppStore: (select: (state: unknown) => unknown) => select({ projects: [], config: {}, currentProjectId: 'local' }),
}));
vi.mock('../../src/services/fs/core', () => ({ isTauriEnv: () => true }));
vi.mock('../../src/i18n', () => ({ useT: () => (text: string) => text }));
vi.mock('../../src/services/billing/volcengineBillingService', () => ({
  queryBillingRuns: driver.query, previewBillingClear: driver.preview, getBillingStoragePath: async () => '',
}));
vi.mock('../../src/components/shared/Select', () => ({ default: 'select' }));
vi.mock('../../src/components/shared/PopupCloseButton', () => ({ default: 'button' }));

type Control = {
  children?: ReactNode;
  type?: string;
  value?: string;
  'aria-label'?: string;
  onChange?: (event: { target: { value: string } }) => void;
  onClick?: () => void;
};

function controls() {
  const dates: Control[] = [];
  let refresh: Control | undefined;
  function visit(node: ReactNode) {
    if (!isValidElement<Control>(node)) return;
    if (node.type === 'input' && node.props.type === 'date') dates.push(node.props);
    if (node.type === 'button' && node.props['aria-label'] === '刷新记录') refresh = node.props;
    Children.forEach(node.props.children, visit);
  }
  driver.cursor = 0;
  visit(VolcengineBillingSettings());
  expect(dates).toHaveLength(2);
  return { start: dates[0], end: dates[1], refresh: refresh!.onClick! };
}

describe('方舟用量账本日期筛选', () => {
  beforeEach(() => {
    driver.slots = [];
    const empty = { total: 0, items: [], estimatedMicros: 0, calculatedMicros: 0 };
    driver.query.mockResolvedValue(empty);
    driver.preview.mockResolvedValue(empty);
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ['America/New_York', '2026-03-08', 23],
    ['America/New_York', '2026-11-01', 25],
    ['Australia/Lord_Howe', '2026-10-04', 23.5],
    ['America/Santiago', '2026-09-06', 23],
    ['Asia/Shanghai', '2026-12-31', 24],
    ['UTC', '2024-02-29', 24],
  ] as const)('按 %s 的本地日期 %s 同步查询和清理预览', (zone, day, hours) => {
    vi.stubEnv('TZ', zone);
    const [year, month, date] = day.split('-').map(Number);
    const from = new Date(year, month - 1, date).getTime();
    const to = new Date(year, month - 1, date + 1).getTime();
    expect((to - from) / 3_600_000).toBe(hours);
    controls().start.onChange!({ target: { value: day } });
    controls().end.onChange!({ target: { value: day } });
    const view = controls();
    view.refresh();
    const filter = { appProjectId: 'local', from, to };
    expect(driver.query).toHaveBeenCalledWith(filter, 1, 30);
    expect(driver.preview).toHaveBeenCalledWith(filter);
    expect(view.start.value).toBe(day);
    expect(view.end.value).toBe(day);
  });

  it.each([
    ['start', 'from', '1970-01-01'],
    ['end', 'to', '1969-12-31'],
  ] as const)('保留 %s 的零时间戳，清空时取消对应筛选', (field, bound, day) => {
    vi.stubEnv('TZ', 'UTC');
    controls()[field].onChange!({ target: { value: day } });
    const filled = controls();
    filled.refresh();
    expect(driver.query).toHaveBeenLastCalledWith(expect.objectContaining({ [bound]: 0 }), 1, 30);
    expect(filled[field].value).toBe(day);

    filled[field].onChange!({ target: { value: '' } });
    const empty = controls();
    empty.refresh();
    expect(empty[field].value).toBe('');
    expect(driver.query).toHaveBeenLastCalledWith(expect.objectContaining({ [bound]: undefined }), 1, 30);
    expect(driver.preview).toHaveBeenLastCalledWith(expect.objectContaining({ [bound]: undefined }));
  });
});
