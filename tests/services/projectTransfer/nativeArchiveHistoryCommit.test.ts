import { webcrypto } from 'node:crypto';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ProjectModelTransferAggregate, ProjectModelTransferHistoryRow } from '../../../src/types/projectModelTransfer';
import type { ProjectArchiveOutputHistoryV4 } from '../../../src/types/projectArchiveV4';
import { archiveHistoryLocalId, captureArchiveOutputHistory, legacyArchiveHistoryOrigin } from '../../../src/services/projectTransfer/projectOutputHistoryArchive';

const io = vi.hoisted(() => ({ database: null as unknown as IDBDatabase }));
vi.mock('../../../src/services/indexedDb/schema', () => ({ openDB: async () => io.database, STORE_METADATA: 'metadata', STORE_PROJECTS: 'projects',
  STORE_CHAT_CONVERSATIONS: 'conversations', STORE_CHAT_MESSAGES: 'messages', STORE_PROJECT_MEMORIES: 'memories', STORE_HISTORY: 'history' }));
vi.mock('../../../src/services/ai/nativeMedia/nativeOutputHistorySync', () => ({ syncNativeOutputHistory: async () => undefined }));
import { clearAllHistoryEntries, deleteHistoryEntryFromDb, deleteNodeHistoryEntries, putHistoryEntries,
  putHistoryEntry } from '../../../src/services/indexedDb/outputHistoryRepository';
import { assertNativeArchiveHistoryCommitted, commitNativeArchiveHistory, pendingNativeArchiveOutputs } from '../../../src/services/indexedDb/nativeArchiveHistoryCommit';

const request = <T>(value: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
  value.onsuccess = () => resolve(value.result); value.onerror = () => reject(value.error);
});
const operation = (operationId = 'update-original') => ({ operationId, targetProjectId: 'project', mode: 'update-existing' as const,
  next: { project: { id: 'project' }, episodes: [], canvases: [{ id: 'canvas' }] } as unknown as ProjectModelTransferAggregate,
  idMap: [{ kind: 'canvas' as const, sourceId: 'source-canvas', localId: 'canvas' }],
  history: [{ kind: 'output' as const, sourceNamespace: 'lineage', archiveOriginId: 'a'.repeat(64),
    value: { id: 'local-history', projectId: 'canvas', nodeId: 'node', timestamp: 1, prompt: '冻结原稿', output: 'imports/result.png' } }] as ProjectModelTransferHistoryRow[] });

beforeEach(async () => {
  vi.stubGlobal('crypto', webcrypto);
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  const opening = new IDBFactory().open('isolated-history', 1);
  opening.onupgradeneeded = () => {
    for (const name of ['metadata', 'projects', 'conversations', 'messages', 'memories', 'history']) {
      const store = opening.result.createObjectStore(name, { keyPath: 'id' });
      if (name === 'history') {
        store.createIndex('projectId_timestamp_id', ['projectId', 'timestamp', 'id']);
        store.createIndex('projectId_nodeId', ['projectId', 'nodeId']);
      }
    }
  };
  io.database = await request(opening);
});
afterEach(() => { io.database.close(); vi.unstubAllGlobals(); });

it.each(['单删', '清空节点', '清空画布', '裁剪'])('%s本机文本历史后，更新旧包不会把原记录补回', async (action) => {
  const canvasId = 'c2-11111111-1111-4111-8111-111111111111';
  const original = operation().next;
  const aggregate = { ...original, bindings: [], canvases: original.canvases.map((canvas) => ({ ...canvas, id: canvasId })) };
  const record = { id: 'original-text', projectId: canvasId, nodeId: 'node', nodeLabel: '正文', nodeType: 'ai-text',
    prompt: '写一段', output: '归档时的正文', timestamp: 1, model: 'text', provider: 'fixture', status: 'success' };
  await putHistoryEntry(record);
  const archive = (row: typeof record, origin: string) => captureArchiveOutputHistory(row, origin, 'P', 'root', [], []);
  const old = archive(record, await legacyArchiveHistoryOrigin(aggregate.project.id, 'output', record.id));
  const remote = { ...record, id: 'another-device-text', status: 'error', output: '' };
  const added = archive(remote, await legacyArchiveHistoryOrigin(aggregate.project.id, 'output', remote.id));
  const readBack = () => request(io.database.transaction('history').objectStore('history').get(record.id));
  await deleteHistoryEntryFromDb('another-canvas', record.id);
  expect(await readBack()).toEqual(record);
  if (action === '单删') await deleteHistoryEntryFromDb(canvasId, record.id);
  else if (action === '清空节点') await deleteNodeHistoryEntries(canvasId, record.nodeId);
  else if (action === '清空画布') await clearAllHistoryEntries(canvasId);
  else await putHistoryEntries(Array.from({ length: 16 }, (_, index) => ({ ...record, id: `later-${index}`, timestamp: index + 2 })));
  expect(await readBack()).toBeUndefined();
  await expect(pendingNativeArchiveOutputs(aggregate, 'lineage', [old, added], [])).resolves.toEqual([added]);

  // 另一台机器先导入再导出，两条记录都换成本机 ID，只有原项目确实删除过的那条应跳过。
  const returned = await Promise.all([old, added].map(async (row) => ({ ...row,
    id: await archiveHistoryLocalId('another-device', 'lineage', 'output', row.archiveOriginId) })));
  const foreign = { ...remote, projectId: 'c2-22222222-2222-4222-8222-222222222222' };
  await putHistoryEntry(foreign); await deleteHistoryEntryFromDb(foreign.projectId, foreign.id);
  if (action === '裁剪') {
    const metadata = io.database.transaction('metadata', 'readwrite').objectStore('metadata');
    await Promise.all(Array.from({ length: 128 }, (_, index) => request(metadata.put({
      id: `native-output-history-projected:earlier-${index}`, projectId: foreign.projectId }))));
  }
  await expect(pendingNativeArchiveOutputs(aggregate, 'lineage', returned, [])).resolves.toEqual([returned[1]]);
});

it('仅将本机未见、未遗忘、当前项目来源未交付过的输出列入更新预览', async () => {
  const output = (id: string, archiveOriginId: string): ProjectArchiveOutputHistoryV4 => ({
    id, archiveOriginId, projectId: 'P', nodeId: 'N', nodeLabel: '', timestamp: 1, prompt: '', output: id,
    nodeType: 'ai-text', model: '', provider: '', status: 'success',
  });
  const original = operation();
  await commitNativeArchiveHistory(original);
  await request(io.database.transaction('history', 'readwrite').objectStore('history').delete('local-history'));
  const delivered = output('deleted', 'a'.repeat(64)), local = output('present', 'b'.repeat(64));
  const forgotten = output('forgotten', 'c'.repeat(64)), fresh = output('new', 'd'.repeat(64));
  const pruned = output('old', await legacyArchiveHistoryOrigin('project', 'output', 'old'));
  const otherDevice = output('another-device', await legacyArchiveHistoryOrigin('project', 'output', 'another-device'));
  const forgottenOriginal = output('forgotten-original', await legacyArchiveHistoryOrigin('project', 'output', 'forgotten-original'));
  const localId = await archiveHistoryLocalId('project', 'lineage', 'output', forgotten.archiveOriginId);
  const metadata = io.database.transaction('metadata', 'readwrite').objectStore('metadata');
  await Promise.all([request(metadata.put({ id: `forgotten-missing-history:${localId}` })),
    request(metadata.put({ id: 'native-output-history-projected:old', projectId: 'canvas' })),
    request(metadata.put({ id: 'forgotten-missing-history:forgotten-original', historyId: forgottenOriginal.id }))]);
  const aggregate = { ...original.next, bindings: [] };
  const incoming = [delivered, local, forgotten, pruned, forgottenOriginal, otherDevice, fresh];
  await expect(pendingNativeArchiveOutputs(aggregate, 'lineage', incoming, [local])).resolves.toEqual([otherDevice, fresh]);
  await expect(pendingNativeArchiveOutputs(aggregate, 'another-lineage', [delivered], [])).resolves.toEqual([delivered]);
  const other = { ...aggregate, project: { ...aggregate.project, id: 'other-project' }, canvases: [] };
  await expect(pendingNativeArchiveOutputs(other, 'lineage', incoming, [])).resolves.toEqual(incoming);
});

it('输出历史与提交marker同事务结算，原操作重试不重复，后续删除不被相同来源更新复活', async () => {
  const original = operation();
  await expect(assertNativeArchiveHistoryCommitted(original)).rejects.toThrow('尚未交付');
  await commitNativeArchiveHistory(original);
  await expect(assertNativeArchiveHistoryCommitted(original)).resolves.toBeUndefined();
  await commitNativeArchiveHistory(original);
  expect(await request(io.database.transaction('history').objectStore('history').count())).toBe(1);
  await request(io.database.transaction('history', 'readwrite').objectStore('history').delete('local-history'));
  await commitNativeArchiveHistory(operation('next-update'));
  expect(await request(io.database.transaction('history').objectStore('history').count())).toBe(0);
});

it('新副本的对话、消息、记忆随原操作续接且只写一次，保留已有编辑', async () => {
  const original = {
    ...operation('copy-with-history'),
    mode: 'import-new' as const,
    history: [
      { kind: 'conversation', sourceNamespace: 'lineage', archiveOriginId: 'b'.repeat(64),
        value: { id: 'chat', projectId: 'canvas', title: '原会话' } },
      { kind: 'message', sourceNamespace: 'lineage', archiveOriginId: 'c'.repeat(64),
        value: { id: 'message', projectId: 'canvas', conversationId: 'chat', content: '原正文' } },
      { kind: 'memory', sourceNamespace: 'lineage', archiveOriginId: 'd'.repeat(64),
        value: { id: 'memory', projectId: 'project', content: '原记忆' } },
    ] satisfies ProjectModelTransferHistoryRow[],
  };
  await commitNativeArchiveHistory(original);
  await commitNativeArchiveHistory(original);
  await expect(assertNativeArchiveHistoryCommitted(original)).resolves.toBeUndefined();

  const read = io.database.transaction(['conversations', 'messages', 'memories']);
  const history = await Promise.all(['conversations', 'messages', 'memories'].map((table) => request(read.objectStore(table).getAll())));
  expect(history).toEqual(original.history.map((row) => [row.value]));

  const edit = { ...original.history[0].value, title: '用户修改' };
  await request(io.database.transaction('conversations', 'readwrite').objectStore('conversations').put(edit));
  await expect(commitNativeArchiveHistory(original)).rejects.toThrow('已导入的历史记录发生变化');
  expect(await request(io.database.transaction('conversations').objectStore('conversations').get('chat'))).toEqual(edit);
});

it('历史写入失败原子撤销数据和marker，修复冲突后沿原journal完整续接', async () => {
  const original = operation();
  original.history.push({ ...original.history[0], archiveOriginId: 'b'.repeat(64),
    value: { ...original.history[0].value, id: 'occupied' } });
  await request(io.database.transaction('history', 'readwrite').objectStore('history').add({ id: 'occupied', projectId: 'another', output: '用户原记录' }));
  await expect(commitNativeArchiveHistory(original)).rejects.toThrow('身份冲突');
  expect(await request(io.database.transaction('history').objectStore('history').get('local-history'))).toBeUndefined();
  await expect(assertNativeArchiveHistoryCommitted(original)).rejects.toThrow('尚未交付');
  await request(io.database.transaction('history', 'readwrite').objectStore('history').delete('occupied'));
  await commitNativeArchiveHistory(original);
  expect(await request(io.database.transaction('history').objectStore('history').count())).toBe(2);
  await expect(assertNativeArchiveHistoryCommitted(original)).resolves.toBeUndefined();
});

it('既有来源只登记映射不覆盖用户修改，恢复内容禁止回滚输出历史或重建任务', async () => {
  const original = operation();
  original.history[0].existingLocalId = 'user-history';
  await request(io.database.transaction('history', 'readwrite').objectStore('history').add({ id: 'user-history', projectId: 'canvas', prompt: '用户修改' }));
  await commitNativeArchiveHistory(original);
  expect(await request(io.database.transaction('history').objectStore('history').get('user-history'))).toMatchObject({ prompt: '用户修改' });
  expect(await request(io.database.transaction('history').objectStore('history').count())).toBe(1);
  await expect(commitNativeArchiveHistory({ ...operation('restore'), mode: 'restore-content' })).rejects.toThrow('恢复不回滚历史');
  await expect(commitNativeArchiveHistory({ ...operation('task-injection'), history: [{ ...original.history[0], kind: 'message' }] })).rejects.toThrow('更新只能追加');
});

it('同一次更新按每画布只保留最新16条，裁剪和来源marker一起提交且原来源不会再次出现', async () => {
  const original = operation();
  original.history = Array.from({ length: 20 }, (_, index) => ({ ...original.history[0], archiveOriginId: index.toString(16).padStart(64, '0'),
    value: { ...original.history[0].value, id: `output-${index}`, timestamp: index } }));
  await commitNativeArchiveHistory(original);
  const rows = await request(io.database.transaction('history').objectStore('history').getAll()) as Array<{ timestamp: number }>;
  expect(rows).toHaveLength(16); expect(Math.min(...rows.map((row) => row.timestamp))).toBe(4);
  await commitNativeArchiveHistory({ ...original, operationId: 'repeated-source' });
  expect(await request(io.database.transaction('history').objectStore('history').count())).toBe(16);
});
