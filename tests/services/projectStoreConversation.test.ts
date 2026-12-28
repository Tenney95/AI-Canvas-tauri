/** 文件夹项目的会话元数据读写须服从用户操作顺序。 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatConversationRecord } from '../../src/services/indexedDb/chatConversationRepository';
import { runFolderMediaMessages } from '../../src/services/chat/folderMediaMessages';
import {
  folderPutChatConversation,
  folderSetConversationCreationProfileCAS,
} from '../../src/services/projectStore/folderDomainRepository';

const ipc = vi.hoisted(() => ({ read: vi.fn(), commit: vi.fn() }));
vi.mock('../../src/services/projectStore/client', async (original) => ({
  ...await original<typeof import('../../src/services/projectStore/client')>(),
  projectStoreRead: ipc.read, projectStoreCommit: ipc.commit,
}));
vi.mock('../../src/services/projectStore/registryCache', async (original) => ({
  ...await original<typeof import('../../src/services/projectStore/registryCache')>(),
  isRegisteredFolderProject: (owner: string) => owner === 'project',
  getActiveFolderProjectId: () => 'project',
  rememberFolderConversationOwner: vi.fn(),
}));

const initial: ChatConversationRecord = {
  projectId: 'project', id: 'chat', title: '新会话', titleSource: 'user', pinned: false, archived: false,
  agentMode: 'collaborative', createdAt: 1, updatedAt: 1, messageCount: 0,
};
const latest: ChatConversationRecord = { ...initial, title: '已更名', pinned: true, agentMode: 'plan' };
const rows = new Map<string, ChatConversationRecord>();

function save(owner: string, batch: { operations: { payloadJson: string }[] }) {
  const record: ChatConversationRecord = JSON.parse(batch.operations[0].payloadJson);
  rows.set(owner + '/' + record.id, record);
}

beforeEach(() => {
  rows.clear();
  ipc.read.mockReset().mockImplementation(async (owner: string) =>
    [...rows.values()].filter(record => record.projectId === owner));
  ipc.commit.mockReset().mockImplementation(save);
});

describe('文件夹工程会话设置', () => {
  it('用户消息在读写快照期间，同一会话的统计不能先提交并使消息版本过期', async () => {
    const order: string[] = [];
    let revision = 0;
    let ready!: () => void;
    let release!: () => void;
    const snapshot = new Promise<void>((resolve) => { ready = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    ipc.read.mockImplementation(async (owner: string, query: { op: string }) => {
      if (query.op === 'projectOverview') return {
        project: { id: owner, epoch: 1 }, meta: { projectId: owner, changeRevision: revision }, canvases: [],
      };
      if (query.op === 'chatMediaSnapshot') return {
        changeRevision: revision, conversation: initial, messages: [], messageCount: 0, maxSequence: -1,
      };
      return owner === 'project' ? [initial] : [];
    });
    ipc.commit.mockImplementation(async (owner: string, batch: { expectedChangeRevision?: number; operations: { op: string }[] }) => {
      if (owner !== 'project') return;
      if (batch.expectedChangeRevision !== undefined && batch.expectedChangeRevision !== revision) {
        throw Object.assign(new Error('项目版本冲突'), { code: 'versionConflict' });
      }
      order.push(batch.operations[0].op);
      return { projectId: owner, projectEpoch: 1, changeRevision: ++revision };
    });
    const work = vi.fn();
    const message = runFolderMediaMessages('project', initial.id, ['question'], async (tx) => {
      work();
      ready();
      await gate;
      tx.putMessage({ id: 'question', projectId: 'project', conversationId: initial.id, role: 'user',
        content: '当前输入', sequence: tx.maxSequence + 1, createdAt: 2, updatedAt: 2, status: 'done' });
    });
    await snapshot;
    const summary = folderPutChatConversation('project', { ...initial, messageCount: 1 });
    try {
      await folderPutChatConversation('second', { ...initial, projectId: 'second' });
    } finally {
      release();
    }
    await Promise.all([message, summary]);
    expect(order).toEqual(['putChatMessage', 'putChatConversation']);
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('同一毫秒内新建、切换模式和改标题时，慢写不能覆盖后续设置或阻塞其他会话', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    ipc.commit.mockImplementationOnce(async (...args: Parameters<typeof save>) => {
      await gate;
      save(...args);
    });
    const first = folderPutChatConversation('project', initial);
    const second = folderPutChatConversation('project', { ...initial, agentMode: 'autonomous' });
    const last = folderPutChatConversation('project', latest);
    try {
      await Promise.all([
        folderPutChatConversation('project', { ...initial, id: 'another' }),
        folderPutChatConversation('second', { ...initial, projectId: 'second' }),
      ]);
      expect(rows.get('project/another')?.title).toBe('新会话');
      expect(rows.get('second/chat')?.title).toBe('新会话');
    } finally {
      release();
    }
    await Promise.all([first, second, last]);
    expect(rows.get('project/chat')).toMatchObject(latest);
  });

  it('会话设置与组合包选择按调用顺序更新，过期选择不能覆盖最新记录', async () => {
    rows.set('project/chat', initial);
    const selected = { id: 'profile', version: '1', sha256: 'a'.repeat(64) };
    const pick = folderSetConversationCreationProfileCAS('project', 'chat', undefined, selected);
    const edit = folderPutChatConversation('project', latest);
    const stale = folderSetConversationCreationProfileCAS('project', 'chat', undefined, undefined);
    await expect(stale).rejects.toThrow('CREATION_PROFILE_SELECTION_CONFLICT');
    await Promise.all([pick, edit]);
    expect(rows.get('project/chat')).toMatchObject({ ...latest, creationProfile: selected, creationProfileRevision: 1 });
  });

  it('保留失败原因，后续保存可以继续', async () => {
    ipc.commit.mockRejectedValueOnce(new Error('写入失败'));
    const failure = folderPutChatConversation('project', initial);
    const retry = folderPutChatConversation('project', latest);
    await expect(failure).rejects.toThrow('写入失败');
    await retry;
    expect(rows.get('project/chat')).toMatchObject(latest);
  });
});
