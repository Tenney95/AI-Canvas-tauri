/** 资产批量刷新保留身份、迁移日志、标签与删除保护，并跳过无变化写入。 */
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssetIndexRecord } from '../../src/services/indexedDbService';
import type { MediaRelocation } from '../../src/services/indexedDb/mediaRelocations';

const fs = vi.hoisted(() => ({ stat: vi.fn(), exists: vi.fn() }));
vi.mock('@tauri-apps/plugin-fs', async (original) => ({
  ...await original<typeof import('@tauri-apps/plugin-fs')>(), stat: fs.stat, exists: fs.exists,
}));
vi.mock('../../src/services/fs/assetImageMetadata', () => ({
  fingerprintAssetImage: async () => ({ digest: 'a'.repeat(64) }),
}));

const record = (assetId: string): AssetIndexRecord => ({
  assetId, path: `/assets/${assetId}.png`, rootPath: '/assets', relativePath: `${assetId}.png`,
  source: 'global', fingerprint: '1:1', size: 1, mtimeMs: 1, status: 'online', updatedAt: 1,
});
async function seed(store: string, values: unknown[]) {
  const { openDB } = await import('../../src/services/indexedDb/schema');
  const db = await openDB();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    for (const value of values) tx.objectStore(store).put(value);
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(tx.error);
  });
}
beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.resetModules();
  fs.stat.mockReset().mockResolvedValue({ size: 1, mtime: new Date(1) });
  fs.exists.mockReset().mockResolvedValue(true);
});
afterEach(() => vi.restoreAllMocks());

describe('项目素材的跨平台相对路径', () => {
  it.each([
    { root: '/project/data', path: '/project/data/Image.PNG', relative: 'Image.PNG' },
    { root: '/project/data', path: '/project/DATA/image.png', relative: undefined },
    { root: '/project/data', path: '/project/database/image.png', relative: undefined },
    { root: 'C:/Project/Data', path: 'c:/project/data/Image.PNG', relative: 'Image.PNG' },
    { root: 'D:/', path: 'd:/Project/Image.PNG', relative: 'Project/Image.PNG' },
    { root: 'D:\\', path: 'd:\\Project\\Image.PNG', relative: 'Project/Image.PNG' },
    { root: '\\\\?\\D:\\', path: 'd:/Project/Image.PNG', relative: 'Project/Image.PNG' },
    { root: 'D:', path: 'd:/Project/Image.PNG', relative: 'Project/Image.PNG' },
    { root: 'd:', path: 'D:/Project/Image.PNG', relative: 'Project/Image.PNG' },
    { root: 'D:/', path: 'D:Project/Image.PNG', relative: undefined },
    { root: 'D:/', path: 'E:/Project/Image.PNG', relative: undefined },
    { root: 'D:/Project', path: 'd:/ProjectCopy/Image.PNG', relative: undefined },
    { root: '//Server/Share/Data', path: '//server/share/data/Image.PNG', relative: 'Image.PNG' },
    { root: '//Server/Share/Data', path: '//server/other/data/Image.PNG', relative: undefined },
  ])('$root ← $path', async ({ root, path, relative }) => {
    const { getRelativeAssetPath } = await import('../../src/services/fs/assetIndex');
    expect(getRelativeAssetPath(path, root)).toBe(relative);
  });

  it('按盘符根登记素材时，将相对路径与规范化盘符一并保存', async () => {
    const { identifyAsset } = await import('../../src/services/fs/assetIndex');
    const { getAssetIndexById } = await import('../../src/services/indexedDbService');
    const indexed = await identifyAsset('d:/Project/Image.PNG', { rootPath: 'D:/', source: 'folder' });
    expect(await getAssetIndexById(indexed.assetId)).toMatchObject({
      rootPath: 'D:', relativePath: 'Project/Image.PNG',
    });
  });

  it('首次按路径登记原生项目文件时使用绑定主根，刷新已有素材时复用定位', async () => {
    const core = await import('../../src/services/fs/core');
    vi.spyOn(core, 'getNativeProjectOwner').mockReturnValue('project');
    const getRoot = vi.spyOn(core, 'getProjectDataDir').mockResolvedValue('D:/Project');
    const { identifyAsset } = await import('../../src/services/fs/assetIndex');
    const db = await import('../../src/services/indexedDbService');
    const options = { projectId: 'canvas', source: 'project' as const };
    const path = 'd:/project/Image.PNG';

    const saved = await identifyAsset(path, options);
    expect(await db.getAssetIndexById(saved.assetId)).toMatchObject({
      rootPath: 'D:/Project', relativePath: 'Image.PNG', projectId: 'canvas',
    });
    expect(await identifyAsset(path, options)).toEqual(saved);
    expect(getRoot).toHaveBeenCalledExactlyOnceWith('canvas');
  });

  it.each(['D:/Project/roots/r2-test/image.png', 'D:/ProjectCopy/image.png', 'D:/Project/../image.png'])(
    '不把子根或主根外的文件登记为主根内相对路径（%s）', async (path) => {
      const core = await import('../../src/services/fs/core');
      vi.spyOn(core, 'getNativeProjectOwner').mockReturnValue('project');
      vi.spyOn(core, 'getProjectDataDir').mockResolvedValue('D:/Project');
      const { identifyAsset } = await import('../../src/services/fs/assetIndex');
      const result = await identifyAsset(path, { source: 'project', projectId: 'project' });
      expect(result.rootPath).toBeUndefined();
      expect(result.relativePath).toBeUndefined();
    },
  );
});

describe('asset index batch persistence', () => {
  it('清理失效素材跨页核对旧标签、图片和输出历史，仅删除原身份', async () => {
    const db = await import('../../src/services/indexedDbService');
    const { openDB, STORE_ASSET_INDEX, STORE_ASSET_META, STORE_METADATA, STORE_HISTORY } = await import('../../src/services/indexedDb/schema');
    const missing = record('z-missing');
    const keep = record('keep');
    await seed(STORE_ASSET_INDEX, [missing, keep]);
    const keys = Array.from({ length: 80 }, (_, index) => index.toString().padStart(3, '0'));
    await seed(STORE_ASSET_META, [...keys.map((id) => ({ path: '/assets/' + id })), { path: missing.path }]);
    await seed(STORE_METADATA, [...keys.map((id) => ({ id: 'asset-image:' + id, assetId: keep.assetId })),
      { id: 'asset-image:z-old-key', assetId: missing.assetId }]);
    await seed(STORE_HISTORY, keys.map((id) => ({ id, projectId: 'p', filePath: id === '031' || id === '079' ? missing.path : keep.path })));
    const removed = await db.forgetMissingAssetRecords([missing]);
    expect(removed).toEqual({ assetIds: [missing.assetId], historyIds: ['031', '079'], deletedHistoryCounts: { p: 2 } });
    const stores = (await openDB()).transaction([STORE_ASSET_META, STORE_METADATA, STORE_HISTORY]);
    const keysIn = (name: string) => new Promise<IDBValidKey[]>((resolve, reject) => {
      const request = stores.objectStore(name).getAllKeys();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const [tags, metadata, history] = await Promise.all([keysIn(STORE_ASSET_META), keysIn(STORE_METADATA), keysIn(STORE_HISTORY)]);
    expect(tags).toHaveLength(keys.length);
    expect(metadata.filter((key) => String(key).startsWith('asset-image:'))).toHaveLength(keys.length);
    expect(history).toEqual(keys.filter((id) => !removed.historyIds.includes(id)));
    expect(await db.getAssetIndexById(keep.assetId)).toEqual(keep);
  });

  it('无关旧图片超过图库上限时仍按当前素材身份读取已改绑的旧主键', async () => {
    const db = await import('../../src/services/indexedDbService');
    const { STORE_METADATA } = await import('../../src/services/indexedDb/schema');
    const rebound = { id: 'asset-image:z-old-owner', assetId: 'current' };
    await seed(STORE_METADATA, [...Array.from({ length: 10_001 }, (_, index) => ({ id: 'asset-image:' + index, assetId: 'other' })), rebound]);
    await expect(db.getAssetImageRecordsForAssets(new Set(['current']))).resolves.toEqual([rebound]);
    await expect(db.getAssetImageRecords(undefined, (row) => row.assetId === 'current')).resolves.toEqual([rebound]);
  });

  it('按本轮素材身份读取旧标签和图片，原生标签和图片只取一次', async () => {
    const db = await import('../../src/services/indexedDbService');
    const native = await import('../../src/services/indexedDb/nativeAssetRepository');
    const { STORE_ASSET_META_V2, STORE_METADATA } = await import('../../src/services/indexedDb/schema');
    const nativeId = 'na2-00000000-0000-4000-8000-000000000001';
    const legacyTags = { assetId: 'current', tags: [], updatedAt: 2 };
    const nativeTags = { assetId: nativeId, tags: ['角色'], updatedAt: 1 };
    const rebound = { id: 'asset-image:previous', assetId: 'current' };
    const nativeImage = { id: `asset-image:${nativeId}:digest`, assetId: nativeId, contentDigest: 'a'.repeat(64),
      fileName: 'hero.png', prompt: '', references: [], revision: 1, updatedAt: 2 };
    await seed(STORE_ASSET_META_V2, [legacyTags, { ...legacyTags, assetId: 'unrelated' }]);
    await seed(STORE_METADATA, [rebound, { id: 'asset-image:unrelated', assetId: 'unrelated' }]);
    const get = vi.spyOn(IDBObjectStore.prototype, 'get');
    const readNative = vi.spyOn(native, 'readNativeAssets').mockResolvedValue([{ assetId: nativeId, projectId: 'project', ownerId: 'project',
      rootRef: 'root', primary: true, relativePath: 'hero.png', bytes: 1, sha256: 'a'.repeat(64), createdAt: 1, tags: nativeTags, images: [nativeImage] }]);
    const signal = new AbortController().signal;

    await expect(db.getAssetMetadataForAssets(new Set())).resolves.toEqual({ tags: new Map(), images: [] });
    await expect(db.getAssetMetadataForAssets(new Set([nativeId]), { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' });
    expect(readNative).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    await expect(db.getAssetMetadataForAssets(new Set(['current', nativeId, 'missing']), { signal })).resolves.toEqual({
      tags: new Map([['current', legacyTags], [nativeId, nativeTags]]), images: [rebound, nativeImage],
    });
    const legacyKeys = get.mock.calls.flatMap(([key], i) => (get.mock.contexts[i] as IDBObjectStore).name === STORE_ASSET_META_V2 ? [key] : []);
    expect(legacyKeys).toEqual(['current', 'missing']);
    expect(readNative).toHaveBeenCalledExactlyOnceWith({ signal }, [nativeId]);
  });

  it('非零修改时间只查旧索引，修改时间为零时仍查原生恢复素材', async () => {
    const db = await import('../../src/services/indexedDbService');
    const native = await import('../../src/services/indexedDb/nativeAssetRepository');
    const legacy = record('legacy');
    await db.putAssetIndex(legacy);
    const readNative = vi.spyOn(native, 'readNativeAssets').mockResolvedValue([]);

    await expect(db.getAssetIndexesByFingerprint('1:1')).resolves.toEqual([legacy]);
    expect(readNative).not.toHaveBeenCalled();
    await expect(db.getAssetIndexesByFingerprint('1:0')).resolves.toEqual([]);
    expect(readNative).toHaveBeenCalledOnce();
  });

  it.each(['folder', 'global'] as const)('%s 目录扫描只读一次原生素材表，下一次扫描重新取数', async (source) => {
    const native = await import('../../src/services/indexedDb/nativeAssetRepository');
    const core = await import('../../src/services/fs/core');
    const plugin = await import('@tauri-apps/plugin-fs');
    const { listExternalFolderContents, listGlobalFolderContents } = await import('../../src/services/fs/assetLibrary');
    const entries = Array.from({ length: 25 }, (_, i) => ({
      name: `file-${i}.png`, isFile: true, isDirectory: false, isSymlink: false,
    }));
    vi.spyOn(core, 'isTauriEnv').mockReturnValue(true);
    vi.spyOn(core, 'getBaseDir').mockResolvedValue('/other-root');
    vi.spyOn(core, 'getConvertFileSrc').mockReturnValue(null);
    vi.spyOn(plugin, 'readDir').mockResolvedValue(entries);
    fs.stat.mockResolvedValue({ size: 10, mtime: null });
    const readNative = vi.spyOn(native, 'readNativeAssets').mockResolvedValue([]);
    const scan = () => source === 'folder' ? listExternalFolderContents(['/assets', '/other-assets']) : listGlobalFolderContents();
    const first = await scan();
    expect(first.truncated).toBe(false);
    expect(first.files).toHaveLength(entries.length * (source === 'folder' ? 2 : 1));
    expect(first.files.slice(0, entries.length).map((file) => file.name)).toEqual(entries.map((entry) => entry.name));
    expect(readNative).toHaveBeenCalledTimes(1);
    const next = await scan();
    expect(next.files.map((file) => file.assetId)).toEqual(first.files.map((file) => file.assetId));
    expect(readNative).toHaveBeenCalledTimes(2);
  });

  it('同一轮扫描按真实路径判定恢复副本，旧库命中和下一轮原生快照分别更新', async () => {
    const db = await import('../../src/services/indexedDbService');
    const native = await import('../../src/services/indexedDb/nativeAssetRepository');
    const relativePath = 'media/Hero.png';
    const row = { assetId: 'recovered', projectId: 'p', ownerId: 'p', rootRef: 'root', primary: true,
      relativePath, bytes: 1, createdAt: 1, sha256: 'a'.repeat(64) };
    const root = 'D:/library';
    const path = `${root}/${relativePath}`;
    const read = vi.spyOn(native, 'readNativeAssets').mockResolvedValue([row, { ...row, relativePath: 'other/Hero.png' }]);
    const resolve = vi.spyOn(native, 'resolveNativeAssetIndex').mockImplementation(async (input) => ({
      ...record(input.assetId), rootPath: root, relativePath: input.relativePath, path: `${root}/${input.relativePath}`, source: 'project',
    }));
    const lookup = db.createScanNativeAssetPathLookup();
    expect(await db.getAssetIndexByPath('d:/LIBRARY/media/hero.png', lookup)).toMatchObject({ assetId: row.assetId });
    expect(resolve.mock.calls.map(([input]) => input.relativePath)).toEqual([relativePath]);
    expect(await db.getAssetIndexByPath('/assets/new.png', lookup)).toBeUndefined();
    await db.putAssetIndex(record('new'));
    expect(await db.getAssetIndexByPath('/assets/new.png', lookup)).toMatchObject({ assetId: 'new' });
    expect(read).toHaveBeenCalledTimes(1);
    read.mockResolvedValue([row, { ...row, assetId: 'another' }]);
    await expect(db.getAssetIndexByPath(path, db.createScanNativeAssetPathLookup())).rejects.toThrow('多个恢复素材身份');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('reads the relocation journal once after every tombstone check and does not cache across batches', async () => {
    const db = await import('../../src/services/indexedDbService');
    await seed('metadata', [{ id: 'media-relocations', moves: [] }]);
    const get = vi.spyOn(IDBObjectStore.prototype, 'get');
    const input = ['a', 'b', 'c'].map(record);

    await db.putAssetIndexes(input);

    const journalReads = () => get.mock.calls.flatMap(([key], index) => (
      (get.mock.contexts[index] as IDBObjectStore).name === 'metadata' && key === 'media-relocations' ? [index] : []
    ));
    expect(journalReads()).toHaveLength(1);
    const guards = get.mock.calls.flatMap(([key], index) => (
      typeof key === 'string' && key.startsWith('forgotten-missing-asset:') ? [index] : []
    ));
    expect(guards).toHaveLength(input.length);
    expect(guards.every((index) => index < journalReads()[0])).toBe(true);
    await db.putAssetIndexes(input, { skipUnchanged: true });
    expect(journalReads()).toHaveLength(2);
  });

  it('preserves batch positions and the original write order for repeated identities', async () => {
    const db = await import('../../src/services/indexedDbService');
    const input = [{ ...record('same'), size: 2, fingerprint: '2:1', updatedAt: 2 }, record('other'),
      { ...record('same'), size: 3, fingerprint: '3:1', updatedAt: 3 }];
    const saved = await db.putAssetIndexes(input);
    expect(saved.map((entry) => entry.assetId)).toEqual(['same', 'other', 'same']);
    expect(saved.map((entry) => entry.size)).toEqual([2, 1, 3]);
    expect(await db.getAssetIndexById('same')).toMatchObject({ size: 3, updatedAt: 3 });
  });

  it('skips unchanged writes after merging latest usage and digest, but persists real changes', async () => {
    const db = await import('../../src/services/indexedDbService');
    const initial = { ...record('a'), lastUsedAt: 20, contentDigest: 'a'.repeat(64) };
    await db.putAssetIndex(initial);
    const put = vi.spyOn(IDBObjectStore.prototype, 'put');
    const saved = await db.putAssetIndexes([{ ...record('a'), updatedAt: 99 }], { skipUnchanged: true, migrateLegacyTags: true });
    expect(put).not.toHaveBeenCalled();
    expect(saved).toEqual([initial]);
    expect(await db.getAssetIndexesByPaths([initial.path, '/missing'])).toEqual([initial, undefined]);
    await db.putAssetIndexes([{ ...record('a'), size: 2, fingerprint: '2:1', updatedAt: 100 }], { skipUnchanged: true });
    expect(await db.getAssetIndexById('a')).toMatchObject({ size: 2, lastUsedAt: 20, updatedAt: 100 });
    expect((await db.getAssetIndexById('a'))?.contentDigest).toBeUndefined();
  });

  it('migrates missing legacy tags without overwriting existing manual or cleared tags', async () => {
    const db = await import('../../src/services/indexedDbService');
    await seed('assetMeta', ['manual', 'empty', 'new'].map((id) => ({ path: record(id).path, tags: ['旧标签'], updatedAt: 1 })));
    await db.putAssetMeta({ assetId: 'manual', tags: ['新标签'], updatedAt: 2 });
    await db.putAssetMeta({ assetId: 'empty', tags: [], updatedAt: 2 });
    await db.putAssetIndexes(['manual', 'empty', 'new'].map(record), { skipUnchanged: true, migrateLegacyTags: true });
    expect((await db.getAssetMetaById('manual'))?.tags).toEqual(['新标签']);
    expect((await db.getAssetMetaById('empty'))?.tags).toEqual([]);
    expect((await db.getAssetMetaById('new'))?.tags).toEqual(['旧标签']);
  });

  it('checks tombstones even for unchanged records and rolls back the entire batch on failure', async () => {
    const db = await import('../../src/services/indexedDbService');
    await db.putAssetIndexes([record('safe'), record('gone')]);
    await seed('metadata', [{ id: 'forgotten-missing-asset:gone', forgottenAt: 2 }]);
    const get = vi.spyOn(IDBObjectStore.prototype, 'get');
    await expect(db.putAssetIndexes([{ ...record('safe'), size: 9 }, record('gone')], {
      skipUnchanged: true, migrateLegacyTags: true,
    })).rejects.toThrow('素材已被清理');
    expect(get.mock.calls.some(([key]) => key === 'media-relocations')).toBe(false);
    expect((await db.getAssetIndexById('safe'))?.size).toBe(1);
  });

  it('applies chained moves without applying node-owned copies to asset indexes and migrates tags from the original path', async () => {
    const db = await import('../../src/services/indexedDbService');
    const input = [record('a'), record('shared')];
    const intermediate = '/assets/intermediate/a.png';
    const final = '/assets/final/a.png';
    const moves: MediaRelocation[] = [
      { projectId: 'project', oldPath: input[0].path, newPath: intermediate,
        relativePath: 'intermediate/a.png', assetUrl: 'asset://intermediate' },
      { projectId: 'project', oldPath: intermediate, newPath: final,
        relativePath: 'final/a.png', assetUrl: 'asset://final' },
      { projectId: 'project', oldPath: input[1].path, newPath: '/assets/node-copy/shared.png',
        relativePath: 'node-copy/shared.png', assetUrl: 'asset://copy', ownerId: 'node-one' },
    ];
    await seed('metadata', [{ id: 'media-relocations', moves }]);
    await seed('assetMeta', [{ path: input[0].path, tags: ['原路径标签'], updatedAt: 1 },
      { path: final, tags: ['不能借用新路径标签'], updatedAt: 2 }]);

    const saved = await db.putAssetIndexes(input, { migrateLegacyTags: true });

    expect(saved.map((entry) => entry.path)).toEqual([final, input[1].path]);
    expect(await db.getAssetIndexById('a')).toMatchObject({ path: final, relativePath: 'final/a.png' });
    expect(await db.getAssetIndexById('shared')).toMatchObject({ path: input[1].path });
    expect((await db.getAssetMetaById('a'))?.tags).toEqual(['原路径标签']);
    expect(input.map((entry) => entry.path)).toEqual(['/assets/a.png', '/assets/shared.png']);
  });

  it('rolls back indexes and tag migration if a batch write is aborted', async () => {
    const db = await import('../../src/services/indexedDbService');
    await db.putAssetIndexes([record('a'), record('b')]);
    await seed('assetMeta', ['a', 'b'].map((id) => ({ path: record(id).path, tags: ['旧标签'], updatedAt: 1 })));
    const originalPut = IDBObjectStore.prototype.put;
    let scheduled = false;
    const put = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
      const request = originalPut.call(this, value, key);
      if (this.name === 'assetIndex' && !scheduled) {
        scheduled = true;
        request.addEventListener('success', () => queueMicrotask(() => request.transaction?.abort()), { once: true });
      }
      return request;
    });
    await expect(db.putAssetIndexes(['a', 'b'].map((id) => ({ ...record(id), size: 9 })), {
      migrateLegacyTags: true,
    })).rejects.toThrow('文件引用写入事务失败');
    put.mockRestore();
    expect((await db.getAssetIndexById('a'))?.size).toBe(1);
    expect((await db.getAssetIndexById('b'))?.size).toBe(1);
    expect(await db.getAssetMetaById('a')).toBeUndefined();
    expect(await db.getAssetMetaById('b')).toBeUndefined();
  });

  it('扫描开头读到的移动版本在实际写入时已改变，整批不登记，刷新后可以识别替换的文件', async () => {
    const db = await import('../../src/services/indexedDbService');
    const journal = await import('../../src/services/indexedDb/mediaRelocations');
    const { identifyAssetBatch } = await import('../../src/services/fs/assetIndex');
    const source = record('moved');
    const move: MediaRelocation = { projectId: journal.GLOBAL_ASSET_MOVE_DOMAIN, oldPath: source.path,
      newPath: '/destination/moved.png', relativePath: 'moved.png', assetUrl: 'asset://moved',
      assetMove: { assetId: source.assetId, source: 'folder', rootPath: '/destination', digest: 'a'.repeat(64), totalBytes: 1, mtimeMs: 1 } };
    await db.putAssetIndex(source);
    const scan = await journal.readPendingMediaRelocations(move.projectId);
    await journal.persistMediaRelocation(move);
    const file = { path: source.path, options: { size: 1, mtimeMs: 1, source: 'global' as const, rootPath: '/assets' } };
    await expect(identifyAssetBatch([file], undefined, scan.version)).rejects.toBeInstanceOf(db.AssetScanRelocationChanged);
    expect(await db.getAssetIndexByPath(source.path)).toBeUndefined();
    expect((await db.getAssetIndexById(source.assetId))?.path).toBe(move.newPath);
    await journal.completeMediaRelocation(move);
    const refreshed = await journal.readPendingMediaRelocations(move.projectId);
    const [replacement] = await identifyAssetBatch([{ ...file, options: { ...file.options, mtimeMs: 2 } }], undefined, refreshed.version);
    expect(replacement.assetId).not.toBe(source.assetId);
    expect(replacement.path).toBe(source.path);
  });

  it('still applies a committed relocation to stale scan records inside the batch', async () => {
    const db = await import('../../src/services/indexedDbService');
    const stale = record('a');
    await db.putAssetIndex(stale);
    await seed('metadata', [{ id: 'media-relocations', moves: [{
      projectId: 'project', oldPath: stale.path, newPath: '/assets/moved/a.png',
      assetUrl: 'asset://moved', relativePath: 'moved/a.png',
      assetMove: { assetId: 'a', source: 'global', rootPath: '/assets', totalBytes: 1, mtimeMs: 1, digest: 'a'.repeat(64) },
    }] }]);
    await db.putAssetIndexes([stale], { skipUnchanged: true });
    expect((await db.getAssetIndexById('a'))?.path).toBe('/assets/moved/a.png');
  });

  it('does not assign one missing identity to two new files in the same scan batch', async () => {
    const db = await import('../../src/services/indexedDbService');
    await db.putAssetIndex({ ...record('old'), contentDigest: 'a'.repeat(64) });
    fs.stat.mockImplementation(async (path: string) => {
      if (path === record('old').path) throw new Error('ENOENT');
      return { size: 1, mtime: new Date(1) };
    });
    const { identifyAssetBatch } = await import('../../src/services/fs/assetIndex');
    const results = await identifyAssetBatch(['/assets/one.png', '/assets/two.png'].map((path) => ({
      path, options: { rootPath: '/assets', source: 'global' as const, size: 1, mtimeMs: 1 },
    })));
    expect(results[0].assetId).toBe('old');
    expect(results[1].assetId).not.toBe('old');
    expect((await db.getAssetIndexById('old'))?.path).toBe('/assets/one.png');
  });
});


it('rejects a stale known-identity batch after the identity moves to another path', async () => {
  const db = await import('../../src/services/indexedDbService');
  await db.putAssetIndex({ ...record('a'), path: '/assets/new.png' });
  await expect(db.putAssetIndexes([record('a')], {
    skipUnchanged: true, requireExistingPath: true,
  })).rejects.toThrow('资产身份已变化');
  expect((await db.getAssetIndexById('a'))?.path).toBe('/assets/new.png');
});

it('projects only the digest-verified indexed image alias without rewriting the ordinary owner or raw index', async () => {
  const db = await import('../../src/services/indexedDbService');
  const media = await import('../../src/services/indexedDb/mediaRelocations');
  const repository = await import('../../src/services/indexedDb/nativeProjectRepository');
  const display = await import('../../src/services/ai/nativeMedia/nativeMediaDisplay');
  const projectId = 'p2-11111111-1111-4111-8111-111111111111';
  const canvasId = 'c2-22222222-2222-4222-8222-222222222222';
  const rootRef = 'r2-33333333-3333-4333-8333-333333333333';
  const assetId = '44444444-4444-4444-8444-444444444444';
  const artifactId = 'native-manual-image-55555555-5555-4555-8555-555555555555';
  const raw = { ...record(assetId), path: 'D:/test/original.png', rootPath: 'D:/test', relativePath: 'original.png',
    projectId: canvasId, source: 'project' as const };
  await db.putAssetIndex(raw);
  const proof = { projectId, rootRef, ownerNodeId: 'exact-owner', artifactId, indexedAssetId: assetId, bytes: 1, sha256: 'a'.repeat(64) };
  await expect(media.prepareNamedImagePlacement(proof, raw.relativePath, raw.relativePath, 'manual', { ...raw, fingerprint: 'wrong' })).rejects.toThrow();
  await media.prepareNamedImagePlacement(proof, raw.relativePath, raw.relativePath, 'manual', raw);
  await media.prepareNamedImagePlacement(proof, raw.relativePath, 'Group/original.png');
  vi.spyOn(repository, 'readNativeProject').mockResolvedValue({
    project: { storageRootRef: rootRef }, canvases: [{ id: canvasId }],
  } as Awaited<ReturnType<typeof repository.readNativeProject>>);
  const destination = 'D:/test/Group/original.png';
  const rootImage = vi.fn().mockResolvedValue({ filePath: destination, relativePath: 'Group/original.png', url: 'asset:test' });
  vi.spyOn(display, 'createNativeMediaDisplayResolver').mockReturnValue(Object.assign(rootImage, {
    directory: async () => raw.rootPath, rootImage, archive: rootImage,
  }));
  expect(await db.getAssetIndexById(assetId)).toMatchObject({ assetId, projectId: canvasId, path: destination });
  expect(await db.getAssetIndexByPath(destination, async () => [])).toMatchObject({ assetId, projectId: canvasId });
  expect(await db.getAssetIndexByPath(raw.path, async () => [])).toBeUndefined();
  expect(await db.getAssetIndexesByPaths([raw.path, destination], async () => [])).toEqual([
    undefined, expect.objectContaining({ assetId, path: destination }),
  ]);
  await db.putAssetIndex({ ...raw, path: destination, relativePath: 'Group/original.png' });
  await db.deleteImportedAssetIndexes([{ assetId, path: raw.path }]);
  expect(await db.readRawAssetIndex(assetId)).toEqual(raw);
  rootImage.mockRejectedValue(new Error('ambiguous physical placement'));
  expect(await db.getAssetIndexById(assetId)).toBeUndefined();
  expect(await db.getAssetIndexByPath(raw.path, async () => [])).toBeUndefined();
});
