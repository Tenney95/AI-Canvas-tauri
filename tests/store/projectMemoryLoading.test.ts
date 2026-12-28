import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'zustand/vanilla';
import { createMemorySlice } from '../../src/store/store.memory';
import type { AppState } from '../../src/store/useAppStore';
import type { ProjectMemory } from '../../src/types/memory';
import { rankProjectMemories } from '../../src/services/chat/memoryRetrieval';

const db = vi.hoisted(() => ({
  read: vi.fn<(projectId: string) => Promise<ProjectMemory[]>>(),
  save: vi.fn(async (_memory: ProjectMemory) => {}),
}));
vi.mock('../../src/services/chat/projectMemoryService', () => ({
  sanitizeMemoryContent: (value: string) => value.trim(),
  loadProjectMemories: db.read,
  saveProjectMemory: db.save,
  removeProjectMemory: vi.fn(async () => {}),
  removeProjectMemories: vi.fn(async () => {}),
  markConversationMemoriesUnavailable: vi.fn(async () => {}),
}));

function memory(id: string, projectId = 'series'): ProjectMemory {
  return { id, projectId, kind: 'fact', content: '旧设定', source: { conversationId: 'conv-1' },
    enabled: true, createdAt: 10, updatedAt: 10 };
}

function setup(...projectMemories: ProjectMemory[]) {
  const store = createStore<AppState>()((...args) => ({ ...createMemorySlice(...args), projectMemories }) as AppState);
  return store.getState;
}

function pendingRead() {
  let resolve!: (value: ProjectMemory[]) => void;
  db.read.mockReturnValueOnce(new Promise<ProjectMemory[]>((done) => { resolve = done; }));
  return resolve;
}

beforeEach(() => { db.read.mockReset(); });

describe('项目记忆异步加载', () => {
  it.each([false, true])('加载中改为 enabled=%s，保留用户选择和同毫秒编辑，按最终状态选取模型上下文', async (enabled) => {
    const saved = { ...memory('first'), enabled: !enabled, updatedAt: Date.now() };
    const get = setup(saved);
    const finish = pendingRead();
    const loading = get().loadProjectMemoriesForProject('series');
    get().updateProjectMemory('first', { enabled, content: '新设定' });
    const latest = get().projectMemories[0];
    finish([{ ...saved, updatedAt: latest.updatedAt }, memory('second')]);
    await loading;
    expect(get().projectMemories.find((item) => item.id === saved.id)).toBe(latest);
    expect(db.save).toHaveBeenCalledExactlyOnceWith(latest);
    const context = rankProjectMemories(get().projectMemories, 'series', '设定');
    expect(context.map((item) => item.id).sort()).toEqual(enabled ? ['first', 'second'] : ['second']);
    if (enabled) expect(context.find((item) => item.id === 'first')?.content).toBe('新设定');
  });

  it('不复活刚删除的记忆，不丢失新记忆或恢复失效的会话来源', async () => {
    const get = setup(memory('removed'), memory('kept'));
    const finish = pendingRead();
    const loading = get().loadProjectMemoriesForProject('series');
    get().removeProjectMemory('removed');
    get().markConversationMemorySourceUnavailable('conv-1');
    const created = get().createProjectMemory({ projectId: 'series', kind: 'fact', content: '追加事实', source: { conversationId: 'conv-2' } });
    finish([memory('removed'), memory('kept')]);
    await loading;
    expect(get().projectMemories).toHaveLength(2);
    expect(get().projectMemories).toContain(created);
    expect(get().projectMemories.find((item) => item.id === 'kept')?.source.unavailable).toBe(true);
  });

  it('同项目以最后发起的读取为准，其他项目独立完成', async () => {
    const get = setup();
    const old = pendingRead(), other = pendingRead(), fresh = pendingRead();
    const first = get().loadProjectMemoriesForProject('series');
    const second = get().loadProjectMemoriesForProject('other');
    const third = get().loadProjectMemoriesForProject('series');
    fresh([{ ...memory('current'), enabled: false }]);
    await third;
    other([memory('separate', 'other')]);
    await second;
    old([memory('stale')]);
    await first;
    expect(get().projectMemories.map((item) => item.id).sort()).toEqual(['current', 'separate']);
  });

  it.each(['project', 'all'])('清空 %s 时取消尚未交付的读取，后续可重新加载', async (scope) => {
    const get = setup(memory('other', 'other'));
    const finish = pendingRead();
    const pending = get().loadProjectMemoriesForProject('series');
    if (scope === 'all') get().clearProjectMemories();
    else get().removeProjectMemories('series');
    finish([memory('removed')]);
    await pending;
    expect(get().projectMemories.map((item) => item.id)).toEqual(scope === 'all' ? [] : ['other']);
    db.read.mockResolvedValueOnce([memory('later')]);
    await get().loadProjectMemoriesForProject('series');
    expect(get().projectMemories.at(-1)?.id).toBe('later');
  });

  it('未修改的记录以存储为准，过滤越界记录，保留另一项目的实时编辑', async () => {
    const get = setup(memory('gone'), memory('kept'), memory('other', 'other'));
    const finish = pendingRead();
    const loading = get().loadProjectMemoriesForProject('series');
    get().updateProjectMemory('other', { enabled: false });
    const latest = { ...memory('kept'), content: '数据库新值' };
    finish([latest, memory('wrong', 'other')]);
    await loading;
    expect(get().projectMemories).toEqual([{ ...memory('other', 'other'), enabled: false, updatedAt: expect.any(Number) }, latest]);
  });
});
