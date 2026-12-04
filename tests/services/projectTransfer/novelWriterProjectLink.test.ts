/** 验证手动关联、切换作品和导入状态的隔离。 */
import { beforeEach, expect, it, vi } from 'vitest';
import {
  beginNovelWriterProjectSync, getNovelWriterProjectLineage, getNovelWriterProjectLinkState,
  linkNovelWriterProject, subscribeNovelWriterProjectLink, unlinkNovelWriterProject,
} from '../../../src/services/projectTransfer/novelWriterProjectLink';

beforeEach(() => {
  const records = new Map<string, string>();
  vi.stubGlobal('window', { localStorage: {
    getItem: (key: string) => records.get(key) ?? null,
    setItem: (key: string, value: string) => records.set(key, value),
    removeItem: (key: string) => records.delete(key),
  } });
});

it('保留用户确认的谱系，切项目和解除关联均不影响其他作品', () => {
  const listener = vi.fn();
  const unsubscribe = subscribeNovelWriterProjectLink(listener);
  try {
    expect(linkNovelWriterProject('project-a', 'lineage-a')).toBe(true);
    expect(linkNovelWriterProject('project-a', 'lineage-b')).toBe(false);
    expect(getNovelWriterProjectLineage('project-a')).toBe('lineage-a');
    expect(getNovelWriterProjectLinkState('project-a')).toBe('linked');
    expect(getNovelWriterProjectLinkState('project-b')).toBe('unlinked');
    expect(unlinkNovelWriterProject('project-a')).toBe(true);
    expect(getNovelWriterProjectLinkState('project-a')).toBe('unlinked');
    expect(listener).toHaveBeenCalledTimes(2);
  } finally { unsubscribe(); }
});

it('仅在对应作品的所有应用操作退出后结束同步状态', () => {
  expect(linkNovelWriterProject('project-a', 'lineage-a')).toBe(true);
  const first = beginNovelWriterProjectSync('project-a');
  const second = beginNovelWriterProjectSync('project-a');
  try {
    expect(getNovelWriterProjectLinkState('project-a')).toBe('syncing');
    expect(getNovelWriterProjectLinkState('project-b')).toBe('unlinked');
    expect(unlinkNovelWriterProject('project-a')).toBe(false);
    first();
    first();
    expect(getNovelWriterProjectLinkState('project-a')).toBe('syncing');
  } finally { first(); second(); }
  expect(getNovelWriterProjectLinkState('project-a')).toBe('linked');
});

it('存储不可用时不会显示已关联', () => {
  vi.stubGlobal('window', { get localStorage() { throw new Error('storage unavailable'); } });
  expect(linkNovelWriterProject('project-a', 'lineage-a')).toBe(false);
  expect(getNovelWriterProjectLinkState('project-a')).toBe('unlinked');
});
