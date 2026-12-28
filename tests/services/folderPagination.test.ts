import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessageRecord } from '../../src/services/indexedDb/chatConversationRepository';
import { folderGetConversationMessages, folderPutChatMessage } from '../../src/services/projectStore/folderDomainRepository';

const ipc = vi.hoisted(() => ({ read: vi.fn(), commit: vi.fn() }));
vi.mock('../../src/services/projectStore/client', () => ({
  projectStoreRead: ipc.read,
  projectStoreCommit: ipc.commit,
}));
vi.mock('../../src/services/projectStore/registryCache', () => ({
  isFolderStoreEnabled: () => true,
  resolveFolderProjectOwner: () => 'owner',
  rememberFolderConversationOwner: vi.fn(),
}));

beforeEach(() => {
  ipc.read.mockReset();
  ipc.commit.mockReset();
});

function message(id: string, sequence: number): ChatMessageRecord {
  return { id, sequence, conversationId: 'c', projectId: 'p', content: '正文', role: 'user', status: 'done',
    createdAt: 10, updatedAt: 11 };
}

describe('目录长会话', () => {
  it('只传复合游标和页长，保留原生总数与次序', async () => {
    const page = { messages: [message('b', 5300), message('a', 5300)], total: 5303 };
    ipc.read.mockResolvedValueOnce(page);
    expect(await folderGetConversationMessages('owner', 'c', 1.2, 1.2, message('x', 5301))).toEqual(page);
    expect(ipc.read).toHaveBeenCalledExactlyOnceWith('owner', {
      op: 'chatMessagePage', conversationId: 'c', before: { sequence: 5301, id: 'x' }, offset: 2, limit: 2,
    }, { binary: false });
  });

  it.each([[NaN, 0, 0], [-2, NaN, 0], [Infinity, 1, Number.MAX_SAFE_INTEGER]])(
    '偏移 %s 和页长 %s 不会意外读取整页正文', async (offset, limit, expectedOffset) => {
      ipc.read.mockResolvedValueOnce({ messages: [], total: 5100 });
      expect(await folderGetConversationMessages('owner', 'c', offset, limit)).toEqual({ messages: [], total: 5100 });
      expect(ipc.read).toHaveBeenCalledExactlyOnceWith('owner', {
        op: 'chatMessagePage', conversationId: 'c', offset: expectedOffset, limit: limit || 0,
      }, { binary: false });
    },
  );

  it('跨原生页上限时用上一批末条继续，只扣一次偏移', async () => {
    const rows = Array.from({ length: 5000 }, (_, i) => message(String(5000 - i), 5000 - i));
    ipc.read.mockResolvedValueOnce({ messages: rows, total: 5003 })
      .mockResolvedValueOnce({ messages: [message('0', 0)], total: 1 });
    const result = await folderGetConversationMessages('owner', 'c', 2, Infinity);
    expect(result.messages).toHaveLength(5001);
    expect(result.total).toBe(5003);
    expect(ipc.read.mock.calls[1][1]).toEqual({
      op: 'chatMessagePage', conversationId: 'c', offset: 0, before: { sequence: 1, id: '1' }, limit: 1,
    });
  });

  it('追加和更新消息使用主键快照及真实最大序号', async () => {
    ipc.read.mockResolvedValueOnce({ messages: [], maxSequence: 5300 })
      .mockResolvedValueOnce({ messages: [message('b', 5190)], maxSequence: 5301 });
    expect(await folderPutChatMessage('owner', message('a', 0))).toBe(5301);
    expect(ipc.read.mock.calls[0][1]).toEqual({ op: 'chatMediaSnapshot', conversationId: 'c', messageIds: ['a'] });
    expect(await folderPutChatMessage('owner', { ...message('b', 0), createdAt: 999 })).toBe(5190);
    expect(JSON.parse(ipc.commit.mock.calls[1][1].operations[0].payloadJson)).toMatchObject({
      id: 'b', sequence: 5190, createdAt: 10,
    });
  });

  it('同一消息 ID 已属于其它会话时不覆盖', async () => {
    ipc.read.mockResolvedValueOnce({ messages: [{ ...message('a', 7), conversationId: 'other' }], maxSequence: 20 });
    await expect(folderPutChatMessage('owner', message('a', 0))).rejects.toThrow('原生消息持久归属冲突');
    expect(ipc.commit).not.toHaveBeenCalled();
  });
});
