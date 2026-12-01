/** 通过正式归档入口验证旧项目聊天的捕获边界。 */
import { webcrypto } from 'node:crypto';
import { IDBFactory, IDBIndex as FakeIDBIndex } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/services/projectTransfer/projectExchangeFormat', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../src/services/projectTransfer/projectExchangeFormat')>();
  return { ...original, PROJECT_EXCHANGE_LIMITS: { ...original.PROJECT_EXCHANGE_LIMITS, bundleBytes: 4096 } };
});

let db: IDBDatabase;
beforeEach(async () => {
  vi.resetModules();
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('crypto', webcrypto);
  db = await (await import('../../../src/services/indexedDb/schema')).openDB();
});
afterEach(() => {
  db.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function write(rows: Array<[string, object]>): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction([...new Set(rows.map(([store]) => store))], 'readwrite');
    for (const [store, row] of rows) tx.objectStore(store).put(row);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
}

const project = (id: string) => ({ id, name: id, nodes: [], edges: [], createdAt: 1, updatedAt: 1 });
const conversation = (id: string, projectId = 'p1') => ({ id, projectId, title: id, updatedAt: 1 });
const message = (id: string, conversationId: string, sequence: number, content = id) => (
  { id, projectId: 'p1', conversationId, sequence, role: 'user', content }
);
const capture = async (projectId = 'p1') => (
  (await import('../../../src/services/indexedDb/projectArchiveRepository')).captureLegacyProjectArchive(projectId)
);

describe('项目归档的聊天与记忆', () => {
  it('保留空会话、已归档会话与记忆来源，消息按同一会话的序号读取', async () => {
    await write([
      ['projects', project('p1')],
      ['projects', project('p2')],
      ['chatConversations', conversation('empty')],
      ['chatConversations', { ...conversation('history'), archived: true }],
      ['chatConversations', { ...conversation('trash'), deletedAt: 2 }],
      ['chatConversations', conversation('foreign', 'p2')],
      ['chatMessages', message('later', 'history', 2)],
      ['chatMessages', message('earlier', 'history', 0)],
      ['chatMessages', { ...message('hidden', 'trash', 0), projectId: 'p2' }],
      ['chatMessages', message('orphan', 'missing', 0)],
      ['projectMemories', { id: 'memory', projectId: 'p1', updatedAt: 1, source: { conversationId: 'foreign' } }],
      ['projectMemories', { id: 'private', projectId: 'p2', updatedAt: 1 }],
    ]);

    const [chat] = (await capture()).chat;

    expect(chat.conversations).toMatchObject([
      { id: 'empty', messageCount: 0 },
      { id: 'history', archived: true, messageCount: 2 },
    ]);
    expect(chat.messages.map(({ id }) => id)).toEqual(['earlier', 'later']);
    expect(chat.memories).toMatchObject([{ id: 'memory', source: { conversationId: 'foreign' } }]);
  });

  it('聊天正文超过归档捕获上限时拒绝整个归档', async () => {
    await write([
      ['projects', project('p1')],
      ['chatConversations', conversation('history')],
      ['chatMessages', message('short', 'history', 0)],
      ['chatMessages', message('oversized', 'history', 1, '字'.repeat(4096))],
    ]);

    await expect(capture()).rejects.toThrow('项目与历史超过归档捕获上限');
  });

  it('消息游标读取异常时将原错误传给导出调用方', async () => {
    await write([['projects', project('p1')], ['chatConversations', conversation('history')]]);
    const error = new DOMException('Read failed', 'UnknownError');
    const openCursor = FakeIDBIndex.prototype.openCursor;
    vi.spyOn(FakeIDBIndex.prototype, 'openCursor').mockImplementation(function (this: IDBIndex, query, direction) {
      if (this.objectStore.name === 'chatMessages') throw error;
      return openCursor.call(this, query, direction);
    });

    await expect(capture()).rejects.toBe(error);
  });
});
