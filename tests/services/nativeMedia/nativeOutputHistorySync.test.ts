import { IDBFactory, IDBKeyRange, IDBObjectStore as FakeIDBObjectStore } from 'fake-indexeddb';
import { beforeEach, expect, it, vi } from 'vitest';
import type { OutputHistoryEntry } from '../../../src/types';

const canvasId = 'c2-11111111-1111-4111-8111-111111111111';
const ownerProjectId = 'p2-11111111-1111-4111-8111-111111111111';
const rootRef = 'r2-11111111-1111-4111-8111-111111111111';
const io = vi.hoisted(() => ({ read: vi.fn(), target: vi.fn(), display: vi.fn(), directory: vi.fn(), rootImage: vi.fn() }));
vi.mock('../../../src/services/indexedDb/nativeOutputHistory', () => ({ readNativeOutputHistory: io.read }));
vi.mock('../../../src/services/ai/nativeMedia/nativeMediaDisplay', async (original) => ({
  ...await original<typeof import('../../../src/services/ai/nativeMedia/nativeMediaDisplay')>(),
  createNativeMediaDisplayResolver: () => Object.assign(io.display, { directory: io.directory, rootImage: io.rootImage }),
}));
vi.mock('../../../src/services/fs/core', async (original) => ({
  ...await original<typeof import('../../../src/services/fs/core')>(),
  getAssetUrlFromPath: async (path: string) => `asset://${path}`,
}));
vi.mock('../../../src/services/indexedDb/nativeProjectRepository', async (original) => ({
  ...await original<typeof import('../../../src/services/indexedDb/nativeProjectRepository')>(), readNativeOutputHistoryTarget: io.target,
}));

function candidate(ordinal = 0) {
  const sha256 = (ordinal + 1).toString(16).padStart(64, '0');
  const entry: OutputHistoryEntry = { id: `hist-native-${canvasId}-operation-${ordinal}`, projectId: canvasId,
    nodeId: 'original-node', nodeLabel: '原始生成', timestamp: ordinal + 1, prompt: `原稿-${ordinal}`,
    output: `media/${sha256}.png`, nodeType: 'ai-image', model: 'image-model', provider: 'fixture', status: 'success' };
  return { entry, ownerProjectId, rootRef, relativePath: entry.output, sha256, bytes: 10 };
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: new IDBFactory() });
  Object.defineProperty(globalThis, 'IDBKeyRange', { configurable: true, value: IDBKeyRange });
  io.read.mockReset().mockImplementation(async (id: string) => id === canvasId ? [candidate()] : []);
  io.target.mockReset().mockResolvedValue({ project: { id: ownerProjectId, epoch: 0, storageRootRef: rootRef, storageBindings: [] },
    canvas: { id: canvasId, epoch: 0, episodeId: null, storageRootRef: rootRef } });
  io.directory.mockReset().mockResolvedValue('/fixture');
  io.display.mockReset().mockImplementation(async (_root: string, file: { relativePath: string }) => ({
    filePath: `/fixture/${file.relativePath}`, url: `asset:///fixture/${file.relativePath}`,
  }));
  io.rootImage.mockReset().mockImplementation(async (_root: string, file: { relativePath: string }) => ({
    relativePath: file.relativePath, filePath: `/fixture/${file.relativePath}`, url: `asset:///fixture/${file.relativePath}`,
  }));
});

function textHistory(index: number): OutputHistoryEntry {
  return { ...candidate(index).entry, id: `hist-${String(index).padStart(4, '0')}`, nodeType: 'ai-text', output: '正文' };
}

async function folderHistory(initial: OutputHistoryEntry[] = []) {
  const domain = await import('../../../src/services/projectStore/folderDomainRepository');
  const projects = await import('../../../src/services/projectStore/folderProjectRepository');
  const client = await import('../../../src/services/projectStore/client');
  const { ProjectStoreClientError } = await import('../../../src/services/projectStore/types');
  const service = await import('../../../src/services/indexedDb/outputHistoryRepository');
  const records = new Map(initial.map((row) => [row.id, row]));
  vi.spyOn(domain, 'resolvePortableScopeOwner').mockReturnValue(ownerProjectId);
  const version = { revision: 5, epoch: 3 };
  vi.spyOn(projects, 'readFolderProjectOverview').mockImplementation(async () => ({
    project: { id: ownerProjectId, epoch: 2 }, meta: { projectId: ownerProjectId, changeRevision: version.revision },
    canvases: [{ id: canvasId, projectId: ownerProjectId, epoch: version.epoch, revision: 7 }],
  } as Awaited<ReturnType<typeof projects.readFolderProjectOverview>>));
  const query = vi.spyOn(domain, 'folderQueryOutputHistory').mockImplementation(async () => [...records.values()]);
  const conflict = new ProjectStoreClientError({ code: 'versionConflict', message: '工程已保存', recoverable: true });
  const commit = vi.spyOn(client, 'projectStoreCommit').mockImplementation(async (owner, batch) => {
    if (batch.expectedChangeRevision !== undefined && batch.expectedChangeRevision !== version.revision) throw conflict;
    for (const op of batch.operations) {
      if (op.op === 'deleteOutputHistory') records.delete(op.id);
      if (op.op === 'putOutputHistory') records.set(op.id, JSON.parse(op.payloadJson));
    }
    return { projectId: owner, projectEpoch: 2, changeRevision: ++version.revision };
  });
  return { service, records, commit, query, version, conflict };
}

it('目录工程新增文本或失败记录时，在同一提交中裁剪已有超量记录并消费旧原图，不碰待下载项', async () => {
  const pending = { ...candidate(0).entry, status: 'download_pending' as const };
  const original = candidate(1).entry;
  const history = Array.from({ length: 31 }, (_, index) => textHistory(index + 2));
  const { service, records, commit, query } = await folderHistory([original, pending, ...history]);
  const failed = { ...textHistory(33), nodeType: 'ai-video' as const, status: 'error' as const };
  await service.putHistoryEntry(failed);
  expect(query).toHaveBeenCalledWith(ownerProjectId, expect.objectContaining({ canvasId }));
  expect(commit).toHaveBeenCalledOnce();
  expect(commit).toHaveBeenCalledWith(ownerProjectId, expect.objectContaining({
    expectedChangeRevision: 5, expectedProjectEpoch: 2, bumpChangeRevision: true,
    expectedCanvas: { canvasId, expectedEpoch: 3, expectedRevision: 7 },
    operations: expect.arrayContaining([
      { op: 'deleteOutputHistory', id: original.id },
      expect.objectContaining({ op: 'putOutputHistory', id: failed.id }),
      expect.objectContaining({ op: 'putProjectKv', key: `native-output-history-projected:${original.id}` }),
    ]),
  }));
  expect([...records.values()]).toEqual([pending, ...history.slice(-15), failed]);
  await service.putHistoryEntry(textHistory(2));
  expect([...records.values()]).toEqual([pending, ...history.slice(-15), failed]);
});

it('批量写入先合并重复 ID，同时间按标识倒序保留，不能删除被更新的另一条记录', async () => {
  const rows = Array.from({ length: 19 }, (_, i) => ({ ...textHistory(i), timestamp: 80 }));
  const { service, records } = await folderHistory([rows[0], rows[18]]);
  await service.putHistoryEntries([...rows].reverse().concat({ ...rows[17], output: '最终正文' }));
  expect([...records.keys()].sort()).toEqual(rows.slice(3).map(({ id }) => id));
  expect(records.get(rows[17].id)?.output).toBe('最终正文');
});

it('普通历史并发写入时均以最近一次提交为准，一次外部冲突后重新读取保留更新的记录', async () => {
  const { service, records, commit, version, conflict } = await folderHistory();
  commit.mockImplementationOnce(async () => {
    records.set(textHistory(55).id, textHistory(55));
    version.revision++;
    throw conflict;
  });
  const rows = Array.from({ length: 25 }, (_, i) => textHistory(25 - i));
  await Promise.all(rows.map((row) => service.putHistoryEntry(row)));
  expect([...records.keys()].sort()).toEqual([textHistory(55), ...rows.slice(0, 15)].map(({ id }) => id).sort());
});

it('历史读取混入其它画布、版本冲突后切换画布代次或普通保存异常都不能继续裁剪', async () => {
  const { service, records, commit, query, conflict, version } = await folderHistory([textHistory(0)]);
  query.mockResolvedValueOnce([{ ...textHistory(1), projectId: 'other' }]);
  await expect(service.putHistoryEntry(textHistory(2))).rejects.toThrow('画布');
  expect(commit).not.toHaveBeenCalled();
  commit.mockImplementationOnce(async () => { version.epoch++; throw conflict; });
  await expect(service.putHistoryEntry(textHistory(3))).rejects.toThrow();
  expect(commit).toHaveBeenCalledOnce();
  commit.mockRejectedValueOnce(new Error('磁盘写入失败'));
  await expect(service.putHistoryEntry(textHistory(4))).rejects.toThrow('磁盘写入失败');
  expect([...records.values()]).toEqual([textHistory(0)]);
  await service.putHistoryEntry(textHistory(5));
  expect([...records.values()]).toEqual([textHistory(0), textHistory(5)]);
});

it('旧历史超过单次读取上限时继续清理，不再写入第一批已经保存的正文', async () => {
  const rows = Array.from({ length: 5_003 }, (_, i) => textHistory(5_003 - i));
  const { service, records, query, commit } = await folderHistory(rows);
  query.mockResolvedValueOnce(rows.slice(0, 5_000));
  const latest = textHistory(5_004);
  await service.putHistoryEntry(latest);
  expect(query).toHaveBeenCalledTimes(2);
  expect([...records.values()]).toEqual([...rows.slice(0, 15), latest]);
  const writes = commit.mock.calls.flatMap(([, batch]) => batch.operations.filter(({ op }) => op === 'putOutputHistory'));
  expect(writes).toEqual([expect.objectContaining({ id: latest.id })]);
});

it('持续版本冲突时有限重读，不消耗历史也不阻塞后续写入', async () => {
  const { service, records, commit, conflict } = await folderHistory([textHistory(0)]);
  commit.mockRejectedValueOnce(conflict).mockRejectedValueOnce(conflict).mockRejectedValueOnce(conflict);
  await expect(service.putHistoryEntry(textHistory(1))).rejects.toBe(conflict);
  expect(commit).toHaveBeenCalledTimes(3);
  await service.putHistoryEntry(textHistory(2));
  expect([...records.values()]).toEqual([textHistory(0), textHistory(2)]);
});

it('待下载历史单独记录时沿用原写入流程，不启动已完成记录的裁剪', async () => {
  const { service, records, query } = await folderHistory();
  const row = { ...candidate().entry, status: 'download_pending' as const };
  await service.putHistoryEntry(row);
  expect(query).not.toHaveBeenCalled();
  expect([...records.values()]).toEqual([row]);
});

async function folderProjection() {
  const registry = await import('../../../src/services/projectStore/registryCache');
  const { ProjectStoreClientError } = await import('../../../src/services/projectStore/types');
  const service = await import('../../../src/services/indexedDbService');
  const { syncNativeOutputHistory } = await import('../../../src/services/ai/nativeMedia/nativeOutputHistorySync');
  const active = vi.spyOn(registry, 'getActiveFolderProjectId').mockReturnValue(ownerProjectId);
  vi.spyOn(registry, 'resolveFolderProjectOwner').mockReturnValue(ownerProjectId);
  const unseen = vi.spyOn(service, 'getUnprojectedNativeOutputHistory').mockImplementation(async (rows) => rows);
  const put = vi.spyOn(service, 'putNativeOutputHistoryEntries').mockResolvedValue(undefined);
  const conflict = new ProjectStoreClientError({ code: 'versionConflict', message: '另一节点已保存', recoverable: true });
  return { sync: () => syncNativeOutputHistory(canvasId), active, unseen, put, conflict };
}

it('同画布保存抢先提交时，首次打开历史按新回执和文件重新核验，列表和计数共用一次刷新', async () => {
  const { sync, put, conflict } = await folderProjection();
  io.read.mockResolvedValueOnce([candidate()]).mockResolvedValueOnce([candidate(1)]);
  put.mockRejectedValueOnce(conflict);
  const first = sync();
  expect(sync()).toBe(first);
  await first;
  expect(io.read).toHaveBeenCalledTimes(2);
  expect(io.display).toHaveBeenCalledTimes(2);
  expect(put.mock.calls.map(([rows]) => rows.map((row) => row.id))).toEqual([[candidate().entry.id], [candidate(1).entry.id]]);
});

it('版本冲突后已消费的历史不再写入', async () => {
  const { sync, unseen, put, conflict } = await folderProjection();
  unseen.mockResolvedValueOnce([candidate().entry]).mockResolvedValueOnce([]);
  put.mockRejectedValueOnce(conflict);
  await sync();
  expect(unseen).toHaveBeenCalledTimes(2);
  expect(io.display).toHaveBeenCalledOnce();
  expect(put).toHaveBeenCalledOnce();
});

it('冲突后同 ID 画布已恢复到另一代时，旧读取不能补写', async () => {
  const { sync, put, conflict } = await folderProjection();
  put.mockImplementationOnce(async () => {
    const previous = await io.target();
    io.target.mockResolvedValue({ ...previous, canvas: { ...previous.canvas, epoch: 1 } });
    throw conflict;
  });
  await sync();
  expect(put).toHaveBeenCalledOnce();
});

it('再次版本冲突时保留异常，随后可单独重新加载', async () => {
  const { sync, put, conflict } = await folderProjection();
  put.mockRejectedValueOnce(conflict).mockRejectedValueOnce(conflict);
  await expect(sync()).rejects.toBe(conflict);
  expect(put).toHaveBeenCalledTimes(2);
  await sync();
  expect(put).toHaveBeenCalledTimes(3);
});

it.each(['已切走', '其他错误'])('历史写入%s时不重试', async (reason) => {
  const { sync, active, put, conflict } = await folderProjection();
  const failure = reason === '已切走' ? conflict : new Error('写盘失败');
  put.mockImplementationOnce(async () => {
    if (reason === '已切走') active.mockReturnValue(null);
    throw failure;
  });
  await expect(sync()).rejects.toBe(failure);
  expect(io.read).toHaveBeenCalledOnce();
  expect(put).toHaveBeenCalledOnce();
});

it('面板与节点历史、筛选和导出共用确定性记录，另一画布不串入', async () => {
  const service = await import('../../../src/services/indexedDbService');
  const [page, count] = await Promise.all([service.getHistoryEntriesPage(canvasId, 16), service.getHistoryEntryCount(canvasId)]);
  expect(count).toBe(1);
  expect(page.records).toMatchObject([{ id: candidate().entry.id, prompt: '原稿-0', relativePath: candidate().relativePath,
    storageRootRef: rootRef, mediaUrl: `asset:///fixture/${candidate().relativePath}` }]);
  expect(await service.getNodeHistoryEntries(canvasId, 'original-node')).toEqual(page.records);
  expect(await service.getHistoryEntriesForExport(canvasId, { search: '原稿' })).toEqual(page.records);
  expect((await service.getHistoryEntriesPage('c2-22222222-2222-4222-8222-222222222222', 16)).records).toEqual([]);
  expect(io.display).toHaveBeenCalledOnce();
});

it('同页 16 条图片历史在面板、节点和导出中都按原顺序获得已核验的预览', async () => {
  const images = Array.from({ length: 16 }, (_, n) => {
    const original = candidate(n);
    const relativePath = `剧照-${n}.png`;
    return { ...original, storage: 'project-root-image-v1', relativePath,
      entry: { ...original.entry, output: relativePath, mediaUrl: relativePath } };
  });
  io.read.mockResolvedValue(images);
  let active = 0;
  io.rootImage.mockImplementation(async (_root: string, { relativePath }: { relativePath: string }) => {
    if (active >= 8) throw new Error('文件任务队列已满，请稍后重试');
    active++;
    await Promise.resolve();
    active--;
    return { relativePath, filePath: `/fixture/${relativePath}`, url: `asset:///fixture/${relativePath}` };
  });
  const service = await import('../../../src/services/indexedDbService');
  const expected = [...images].reverse().map(({ entry, relativePath }) => ({
    id: entry.id, filePath: `/fixture/${relativePath}`, mediaUrl: `asset:///fixture/${relativePath}`,
  }));
  const { records } = await service.getHistoryEntriesPage(canvasId, 16);
  expect(records).toMatchObject(expected);
  expect(await service.getNodeHistoryEntries(canvasId, 'original-node')).toMatchObject(expected);
  expect(await service.getHistoryEntriesForExport(canvasId)).toMatchObject(expected);
});

it.each(['字节变化', '缺少原回执'] as const)('根目录图片历史已投影后仍拒绝%s', async (failure) => {
  const original = candidate();
  const relativePath = '傻狍子.png';
  io.read.mockResolvedValue([{ ...original, relativePath, storage: 'project-root-image-v1',
    entry: { ...original.entry, output: relativePath, mediaUrl: relativePath } }]);
  const service = await import('../../../src/services/indexedDbService');
  expect((await service.getHistoryEntriesPage(canvasId, 16)).records).toMatchObject([{
    id: original.entry.id, relativePath, mediaUrl: `asset:///fixture/${relativePath}`, filePath: `/fixture/${relativePath}`,
  }]);

  if (failure === '字节变化') io.rootImage.mockRejectedValueOnce(new Error('本机图片摘要已变化'));
  else io.read.mockResolvedValue([]);
  expect((await service.getHistoryEntriesPage(canvasId, 16)).records).toMatchObject([{
    id: original.entry.id, relativePath, mediaUrl: undefined, filePath: undefined, output: '',
  }]);
});

it('根目录图片连续改名后沿用原历史身份，且只接回已经核验的路径', async () => {
  const original = candidate();
  const previousPath = '生成图像.png';
  let currentPath = '傻狍子.png';
  io.read.mockResolvedValue([{ ...original, relativePath: previousPath, storage: 'project-root-image-v1',
    entry: { ...original.entry, output: previousPath, mediaUrl: previousPath } }]);
  io.rootImage.mockImplementation(async () => ({
    relativePath: currentPath, filePath: `/fixture/${currentPath}`, url: `asset:///fixture/${currentPath}`,
  }));
  const service = await import('../../../src/services/indexedDbService');
  expect((await service.getHistoryEntriesPage(canvasId, 16)).records).toMatchObject([{
    id: original.entry.id, relativePath: currentPath, mediaUrl: `asset:///fixture/${currentPath}`,
  }]);

  currentPath = '傻狍子定妆图.png';
  const records = await service.getNodeHistoryEntries(canvasId, original.entry.nodeId);
  expect(records).toMatchObject([{
    id: original.entry.id, relativePath: currentPath, filePath: `/fixture/${currentPath}`, mediaUrl: `asset:///fixture/${currentPath}`,
  }]);
  expect(io.rootImage).toHaveBeenLastCalledWith(rootRef, { relativePath: previousPath, sha256: original.sha256, bytes: original.bytes });
  const { hydrateNativeOutputHistoryRecords } = await import('../../../src/services/ai/nativeMedia/nativeOutputHistorySync');
  await expect(hydrateNativeOutputHistoryRecords(canvasId, records)).resolves.toEqual(records);
  await expect(hydrateNativeOutputHistoryRecords(canvasId, [{ ...records[0], relativePath: 'imports/另一张.png' }]))
    .resolves.toMatchObject([{ relativePath: 'imports/另一张.png', filePath: undefined, mediaUrl: undefined, output: '' }]);
});

it('别集缺正文时，当前集仍能投影生成记录和读取本机媒体', async () => {
  const repo = await vi.importActual<typeof import('../../../src/services/indexedDb/nativeProjectRepository')>('../../../src/services/indexedDb/nativeProjectRepository');
  io.target.mockImplementation(repo.readNativeOutputHistoryTarget);
  const series = await repo.createNativeProject({ projectId: ownerProjectId, name: '测试剧集', kind: 'series' });
  const first = await repo.createNativeEpisode({ projectId: ownerProjectId, expectedProjectEpoch: series.project.epoch, name: '第一集',
    episodeId: 'e2-11111111-1111-4111-8111-111111111111', canvasId });
  const siblingEpisodeId = 'e2-22222222-2222-4222-8222-222222222222';
  await repo.createNativeEpisode({ projectId: ownerProjectId, expectedProjectEpoch: first.project.epoch, name: '第二集',
    episodeId: siblingEpisodeId, canvasId: 'c2-22222222-2222-4222-8222-222222222222' });
  const db = (await repo.openNativeProjectDatabase(false, {}))!;
  try {
    await repo.transact(db, 'readwrite', {}, (tx) => new Promise<void>((resolve, reject) => {
      const deletion = tx.objectStore(repo.EPISODE_CONTENTS).delete(siblingEpisodeId);
      deletion.onsuccess = () => resolve();
      deletion.onerror = () => reject(deletion.error);
    }), [repo.EPISODE_CONTENTS]);
  } finally { db.close(); }
  await expect(repo.readNativeProjectCapture(ownerProjectId)).rejects.toThrow('incomplete-project');
  const service = await import('../../../src/services/indexedDbService');
  const page = await service.getHistoryEntriesPage(canvasId, 16);
  expect(page.records).toMatchObject([{ id: candidate().entry.id, mediaUrl: `asset:///fixture/${candidate().relativePath}` }]);
  expect(io.display).toHaveBeenCalledOnce();
  expect(io.directory).toHaveBeenCalledWith(rootRef);
});

it('媒体核验期间素材根改绑时，保留未消费的记录供下次投影', async () => {
  const before = await io.target();
  io.target.mockResolvedValueOnce(before).mockResolvedValueOnce({ ...before,
    canvas: { ...before.canvas, storageRootRef: 'r2-22222222-2222-4222-8222-222222222222' } });
  const service = await import('../../../src/services/indexedDbService');
  expect((await service.getHistoryEntriesPage(canvasId, 16)).records).toEqual([]);
  expect(await service.getHistoryEntryCount(canvasId)).toBe(1);
  expect(io.display).toHaveBeenCalledTimes(2);
});

it.each(['entry', 'node', 'all'] as const)('删除或清空%s后重播原outbox不恢复记录', async (scope) => {
  const service = await import('../../../src/services/indexedDbService');
  await service.getHistoryEntriesPage(canvasId, 16);
  if (scope === 'entry') await service.deleteHistoryEntryFromDb(canvasId, candidate().entry.id);
  else if (scope === 'node') await service.deleteNodeHistoryEntries(canvasId, 'original-node');
  else await service.clearAllHistoryEntries(canvasId);
  expect(await service.getHistoryEntryCount(canvasId)).toBe(0);
  expect((await service.getHistoryEntriesPage(canvasId, 16)).records).toEqual([]);
});

it('16条裁剪后删除新记录，不会让被裁剪的旧outbox复活', async () => {
  io.read.mockResolvedValue(Array.from({ length: 17 }, (_, index) => candidate(index)));
  const service = await import('../../../src/services/indexedDbService');
  const page = await service.getHistoryEntriesPage(canvasId, 16);
  expect(page.records).toHaveLength(16);
  expect(page.records.some((entry) => entry.id === candidate(0).entry.id)).toBe(false);
  await service.deleteHistoryEntryFromDb(canvasId, candidate(16).entry.id);
  expect(await service.getHistoryEntryCount(canvasId)).toBe(15);
  expect((await service.getHistoryEntriesPage(canvasId, 16)).records.some((entry) => entry.id === candidate(0).entry.id)).toBe(false);
});

it('文件暂不可读不消费原outbox，恢复后可补记且没有模型请求', async () => {
  io.display.mockRejectedValueOnce(new Error('磁盘暂不可用'));
  const service = await import('../../../src/services/indexedDbService');
  expect((await service.getHistoryEntriesPage(canvasId, 16)).records).toEqual([]);
  expect(await service.getHistoryEntryCount(canvasId)).toBe(1);
  expect(io.display).toHaveBeenCalledTimes(2);
});

it('投影事务中止同时回滚记录和消费标记，后续可重新投影', async () => {
  const original = FakeIDBObjectStore.prototype.put;
  let injected = false;
  const put = vi.spyOn(FakeIDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
    const request = key === undefined ? original.call(this, value) : original.call(this, value, key);
    if (!injected && this.name === 'metadata' && typeof value.id === 'string' && value.id.startsWith('native-output-history-projected:')) {
      injected = true;
      request.addEventListener('success', () => queueMicrotask(() => this.transaction.abort()), { once: true });
    }
    return request;
  });
  const service = await import('../../../src/services/indexedDbService');
  await expect(service.getHistoryEntriesPage(canvasId, 16)).rejects.toBeDefined();
  expect(injected).toBe(true);
  put.mockRestore();
  expect(await service.getHistoryEntryCount(canvasId)).toBe(1);
  expect(io.display).toHaveBeenCalledTimes(2);
});
