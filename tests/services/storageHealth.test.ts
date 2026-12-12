/**
 * storageHealth — 回归测试：storage health accounting and cleanup。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import type { CanvasProject } from '../../src/types';
import type { CanvasDocument, EpisodeRecord, ProjectRecord } from '../../src/types/project';
import type { NativeProjectAggregate } from '../../src/services/indexedDb/nativeProjectRepository';
import type { ProjectCatalogEntry } from '../../src/services/projectModelRouter';
import type { NativeProjectViewItem } from '../../src/store/nativeProjectView';
import type { StoredCharacterVisualRun } from '../../src/services/characterVisualHistory';

const mocks = vi.hoisted(() => ({
  directories: new Map<string, string[]>(),
  sizes: new Map<string, number>(),
  digests: new Map<string, string>(),
  roots: new Map<string, string>(),
  exists: vi.fn(),
  rename: vi.fn(),
  mkdir: vi.fn(),
  readDir: vi.fn(),
  lstat: vi.fn(),
  stat: vi.fn(),
  remove: vi.fn(),
  fingerprintAssetImage: vi.fn(),
  getAllProjects: vi.fn(),
  getProjectById: vi.fn(),
  getHistoryEntriesPage: vi.fn(),
  getProjectConversations: vi.fn(),
  getConversationMessages: vi.fn(),
  getAssetIndexById: vi.fn(),
  visitProjectImportRecoveries: vi.fn(),
  openDB: vi.fn(),
  assertLegacyProjectWritesAllowed: vi.fn(),
  listProjectCatalog: vi.fn(),
  readNativeProjectCapture: vi.fn(),
  readNativeStorageSnapshot: vi.fn(),
  isNodeMediaCopySource: vi.fn(),
  invoke: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('../../src/services/projectModelRouter', () => ({ listProjectCatalog: mocks.listProjectCatalog }));
vi.mock('../../src/services/indexedDb/nativeProjectRepository', async () => ({
  ...await vi.importActual<typeof import('../../src/services/indexedDb/nativeProjectRepository')>('../../src/services/indexedDb/nativeProjectRepository'),
  readNativeProjectCapture: mocks.readNativeProjectCapture,
}));
vi.mock('../../src/services/fs/nativeStorageReferences', async () => ({
  ...await vi.importActual<typeof import('../../src/services/fs/nativeStorageReferences')>('../../src/services/fs/nativeStorageReferences'),
  readNativeStorageSnapshot: mocks.readNativeStorageSnapshot,
}));
vi.mock('../../src/services/nodeMediaCopy', () => ({ isNodeMediaCopySource: mocks.isNodeMediaCopySource }));

vi.mock('@tauri-apps/plugin-fs', () => ({
  readDir: mocks.readDir,
  lstat: mocks.lstat,
  stat: mocks.stat,
  remove: mocks.remove,
  exists: mocks.exists,
  rename: mocks.rename,
  mkdir: mocks.mkdir,
}));
vi.mock('../../src/services/fs/core', () => ({
  isTauriEnv: () => true,
  joinPath: (...parts: string[]) => parts.join('/').replace(/\/+/g, '/'),
  stripVerbatimPrefix: (path: string) => path,
  getProjectDataDir: async (id: string) => mocks.roots.get(id) ?? `/${id}`,
}));
vi.mock('../../src/services/fs/assetImageMetadata', () => ({
  fingerprintAssetImage: mocks.fingerprintAssetImage,
}));
vi.mock('../../src/services/indexedDbService', () => ({
  getAllProjects: mocks.getAllProjects,
  getProjectById: mocks.getProjectById,
  getHistoryEntriesPage: mocks.getHistoryEntriesPage,
  getProjectConversations: mocks.getProjectConversations,
  getConversationMessages: mocks.getConversationMessages,
  getAssetIndexById: mocks.getAssetIndexById,
}));
vi.mock('../../src/services/indexedDb/projectImportRepository', () => ({ visitProjectImportRecoveries: mocks.visitProjectImportRecoveries }));
vi.mock('../../src/services/indexedDb/schema', () => ({ openDB: mocks.openDB, STORE_METADATA: 'metadata' }));
vi.mock('../../src/services/indexedDb/legacyProjectWriteGuard', () => ({ assertLegacyProjectWritesAllowed: mocks.assertLegacyProjectWritesAllowed }));

import { clearTrashDir, collectNodeFilePaths, collectStorageLiveFilePaths, deleteOrphanFile, prepareTrashCleanup, scanStorageHealth, verifyStorageCleanupFile, type StorageCleanupVerifier } from '../../src/services/fs/storageHealth';
import { readUndoTrashEntries, stageUndoTrashMove, storageCleanupDirectory } from '../../src/services/fs/undoTrashJournal';

function confirmedFile(path: string) {
  return { path, root: '/' + path.split('/')[1], size: mocks.sizes.get(path) ?? 0, digest: mocks.digests.get(path) ?? 'f'.repeat(64) };
}

function project(id: string): CanvasProject {
  return { id, name: id, createdAt: 1, updatedAt: 1 };
}

function addFiles(root: string, entries: Record<string, number>): void {
  mocks.directories.set(root, Object.keys(entries));
  for (const [name, size] of Object.entries(entries)) mocks.sizes.set(`${root}/${name}`, size);
}

describe('storage health accounting and cleanup', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.directories.clear();
    mocks.sizes.clear();
    mocks.digests.clear();
    mocks.roots.clear();
    mocks.exists.mockImplementation(async (path: string) => mocks.directories.has(path) || mocks.sizes.has(path));
    mocks.getAllProjects.mockResolvedValue([]);
    mocks.listProjectCatalog.mockImplementation(async () => (await mocks.getAllProjects()).map((project: CanvasProject) => ({ dataModel: 'legacy', project })));
    mocks.readNativeProjectCapture.mockReset();
    mocks.readNativeStorageSnapshot.mockReset().mockResolvedValue({ exchange: [], transfers: [], retired: [] });
    mocks.isNodeMediaCopySource.mockReset().mockReturnValue(false);
    mocks.invoke.mockReset();
    mocks.getProjectById.mockImplementation(async (id: string) => ({ ...project(id), nodes: [] }));
    mocks.getHistoryEntriesPage.mockResolvedValue({ records: [], hasMore: false });
    mocks.getProjectConversations.mockResolvedValue([]);
    mocks.getConversationMessages.mockResolvedValue({ messages: [], total: 0 });
    mocks.getAssetIndexById.mockReset().mockResolvedValue(null);
    mocks.visitProjectImportRecoveries.mockResolvedValue(undefined);
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = new IDBFactory().open('storage-health');
      request.onupgradeneeded = () => request.result.createObjectStore('metadata', { keyPath: 'id' });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    mocks.openDB.mockResolvedValue(db);
    mocks.assertLegacyProjectWritesAllowed.mockReset().mockResolvedValue(undefined);
    mocks.readDir.mockImplementation(async (path: string) => {
      const entries = mocks.directories.get(path);
      if (!entries) throw new Error('directory unavailable');
      return entries.map((name) => ({
        name,
        isDirectory: mocks.directories.has(`${path}/${name}`),
        isFile: mocks.sizes.has(`${path}/${name}`),
        isSymlink: false,
      }));
    });
    const fileInfo = async (path: string) => {
      const directory = mocks.directories.has(path);
      if (!directory && !mocks.sizes.has(path)) throw new Error('file unavailable');
      return { isDirectory: directory, isFile: !directory, isSymlink: false,
        size: mocks.sizes.get(path) ?? 0, mtime: new Date(0) };
    };
    mocks.mkdir.mockImplementation(async (path: string, options?: { recursive?: boolean }) => {
      if (mocks.directories.has(path)) return;
      const parent = path.slice(0, path.lastIndexOf('/'));
      if (options?.recursive && parent && !mocks.directories.has(parent)) await mocks.mkdir(parent, options);
      mocks.directories.set(path, []);
      mocks.directories.get(parent)?.push(path.slice(parent.length + 1));
    });
    mocks.rename.mockImplementation(async (source: string, target: string) => {
      const size = mocks.sizes.get(source);
      if (size === undefined || mocks.sizes.has(target)) throw new Error('unexpected rename');
      mocks.sizes.set(target, size);
      mocks.sizes.delete(source);
      mocks.digests.set(target, mocks.digests.get(source) ?? 'f'.repeat(64));
      mocks.digests.delete(source);
    });
    mocks.lstat.mockImplementation(fileInfo);
    mocks.stat.mockImplementation(fileInfo);
    mocks.fingerprintAssetImage.mockImplementation(async (path: string) => ({
      digest: mocks.digests.get(path) ?? 'f'.repeat(64),
      bytes: mocks.sizes.get(path) ?? 0,
    }));
    mocks.remove.mockImplementation(async (path: string) => {
      if (mocks.directories.has(path)) {
        const prefix = `${path}/`;
        if ([...mocks.sizes.keys(), ...mocks.directories.keys()].some((entry) => entry.startsWith(prefix))) {
          throw new Error('directory not empty');
        }
        mocks.directories.delete(path);
      } else {
        mocks.sizes.delete(path);
      }
    });
  });

  function nativeProject() {
    const projectId = 'p2-11111111-1111-4111-8111-111111111111', canvasId = 'c2-22222222-2222-4222-8222-222222222222';
    const primary = 'r2-33333333-3333-4333-8333-333333333333', secondary = 'r2-44444444-4444-4444-8444-444444444444';
    const secondaryPath = `/native/roots/${secondary}`;
    const owner: ProjectRecord = { id: projectId, name: '新作品', kind: 'standalone', createdAt: 1, updatedAt: 1, epoch: 1,
      dataFolder: 'native', storageRootRef: primary, storageBindings: [primary, secondary].map((rootRef) => ({ rootRef,
        folderName: rootRef, sourceRecordIds: [projectId], source: 'project-managed' as const })) };
    const canvas: CanvasDocument = { id: canvasId, projectId, episodeId: null, storageRootRef: primary,
      nodes: [], edges: [], groups: [], epoch: 1, revision: 0, revisionScope: 'project' };
    const aggregate: NativeProjectAggregate = { project: owner, content: { projectId, revisions: { source: 0, script: 0, storyGraph: 0, assets: 0 } },
      canvas, canvases: [canvas], episodes: [], episodeContents: [] };
    const entry: ProjectCatalogEntry = { dataModel: 'native', project: owner, episodes: [], episodeIds: [], canvasIds: [canvasId] };
    mocks.listProjectCatalog.mockResolvedValue([entry]);
    mocks.readNativeProjectCapture.mockResolvedValue({ aggregate, changeRevision: 0, exchange: null, includesHistory: false });
    mocks.invoke.mockImplementation(async (command: string) => command === 'resolve_native_project_media_root' ? '/native' : secondaryPath);
    const view: NativeProjectViewItem = { ...project(canvasId), nativeView: { projectId, canvasId, episodeId: null } };
    return { projectId, canvasId, aggregate, view, primary, secondary, secondaryPath };
  }

  it('逐文件清理重读当前引用，不枚举目录或读取无关文件摘要', async () => {
    addFiles('/p', { 'image.png': 10, 'unrelated.mp4': 100 });
    const file = { path: '/p/image.png', name: 'image.png', size: 10 };
    expect(await verifyStorageCleanupFile([project('p')], new Set(), file)).toBe(true);
    mocks.getProjectById.mockResolvedValue({ ...project('p'), nodes: [{ data: { filePath: file.path } }] });
    expect(await verifyStorageCleanupFile([project('p')], new Set(), file)).toBe(false);
    expect(mocks.getProjectById).toHaveBeenCalledTimes(2);
    expect(mocks.readDir).not.toHaveBeenCalled();
    expect(mocks.fingerprintAssetImage).not.toHaveBeenCalled();
    expect(mocks.lstat).not.toHaveBeenCalledWith('/p/unrelated.mp4');
  });

  it('扫描后原路径换为同大小的不同图片，旧确认不会移动新图', async () => {
    addFiles('/p', { 'image.png': 10, 'used.png': 20 });
    const projects = [project('p')], refs = new Set(['/p/used.png']);
    const { orphans: [file] } = await scanStorageHealth(projects, refs, [], { captureOrphanDigests: true });
    expect(mocks.fingerprintAssetImage.mock.calls.map(([path]) => path)).toEqual([file.path]);
    mocks.digests.set(file.path, 'a'.repeat(64));
    const removed = await deleteOrphanFile(file, () => verifyStorageCleanupFile(projects, refs, file));
    expect(removed).toBe(false);
    expect(mocks.rename).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it('移动瞬间换入同大小的不同文件时保留实际暂存件和原路径日志', async () => {
    addFiles('/p', { 'image.png': 10 });
    const projects = [project('p')], refs = new Set<string>();
    const { orphans: [file] } = await scanStorageHealth(projects, refs, [], { captureOrphanDigests: true });
    const rename = mocks.rename.getMockImplementation()!;
    mocks.rename.mockImplementationOnce(async (source, target) => {
      mocks.digests.set(source, 'b'.repeat(64));
      await rename(source, target);
    });
    await expect(deleteOrphanFile(file, (_path, staged) => verifyStorageCleanupFile(projects, refs, file, { staged })))
      .rejects.toMatchObject({ stagedPath: expect.stringContaining(`${storageCleanupDirectory('/p')}/`) });
    const [entry] = await readUndoTrashEntries(storageCleanupDirectory('/p'));
    expect(entry.originalPath).toBe(file.path);
    expect(mocks.digests.get(entry.stagedPath)).toBe('b'.repeat(64));
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it('移动后原路径被新图片占用，永久清理只删除已核对的暂存件', async () => {
    addFiles('/p', { 'image.png': 10 });
    const projects = [project('p')], refs = new Set<string>();
    const { orphans: [file] } = await scanStorageHealth(projects, refs, [], { captureOrphanDigests: true });
    const removed = await deleteOrphanFile(file, (_path, staged) => {
      if (staged) { mocks.sizes.set(file.path, 10); mocks.digests.set(file.path, 'c'.repeat(64)); }
      return verifyStorageCleanupFile(projects, refs, file, { staged });
    });
    expect(removed).toBe(true);
    expect(mocks.digests.get(file.path)).toBe('c'.repeat(64));
    expect(mocks.sizes.get(file.path)).toBe(10);
    expect(mocks.remove.mock.calls).toEqual([[mocks.rename.mock.calls[0][1]]]);
    expect(await readUndoTrashEntries(storageCleanupDirectory('/p'))).toEqual([]);
  });

  it('旧项目在其他盘符时使用扫描到的根，确认后改根则保留原文件', async () => {
    const root = 'D:/作品/旧项目';
    mocks.roots.set('p', root);
    addFiles(root, { 'image.png': 10 });
    const projects = [project('p')], refs = new Set<string>();
    const { orphans: [file] } = await scanStorageHealth(projects, refs, [], { captureOrphanDigests: true });
    const verify: StorageCleanupVerifier = (_path, staged) =>
      verifyStorageCleanupFile(projects, refs, file, { staged });
    expect(file.root).toBe(root);
    mocks.roots.set('p', 'E:/作品/旧项目');
    expect(await deleteOrphanFile(file, verify)).toBe(false);
    expect(mocks.rename).not.toHaveBeenCalled();
    mocks.roots.set('p', root);
    expect(await deleteOrphanFile(file, verify)).toBe(true);
    expect(mocks.rename).toHaveBeenCalledWith(file.path, expect.stringContaining(`${storageCleanupDirectory(root)}/`));
  });

  it('新项目子根的本次暂存可清理，既有 .trash 文件仍受保护', async () => {
    const native = nativeProject(), root = native.secondaryPath;
    addFiles('/native', {});
    addFiles(root, { 'unused.png': 10 });
    addFiles(root + '/.trash', { 'older.png': 10 });
    mocks.directories.get(root)!.push('.trash');
    const projects = [native.view], refs = new Set<string>();
    const { orphans: [file], trashes } = await scanStorageHealth(projects, refs, [], { captureOrphanDigests: true });
    expect(trashes[0].files[0].referenced).toBe(true);
    expect(file.root).toBe(root);
    expect(await deleteOrphanFile(file, (_path, staged) => verifyStorageCleanupFile(projects, refs, file, { staged }))).toBe(true);
    expect(mocks.rename).toHaveBeenCalledWith(file.path, expect.stringContaining(`${storageCleanupDirectory(root)}/`));
    expect(mocks.sizes.has(root + '/.trash/older.png')).toBe(true);
  });

  it('空文件的身份变化会使确认失效，移动失败保留源文件', async () => {
    addFiles('/p', { 'empty.txt': 0 });
    const projects = [project('p')], refs = new Set<string>();
    const { orphans: [file] } = await scanStorageHealth(projects, refs, [], { captureOrphanDigests: true });
    const initialStat = mocks.lstat.getMockImplementation()!;
    mocks.lstat.mockImplementation(async (path) => ({ ...await initialStat(path), mtime: new Date(10) }));
    expect(await deleteOrphanFile(file, () => verifyStorageCleanupFile(projects, refs, file))).toBe(false);
    expect(mocks.rename).not.toHaveBeenCalled();
    mocks.lstat.mockImplementation(initialStat);
    mocks.rename.mockRejectedValueOnce(new Error('busy'));
    expect(await deleteOrphanFile(file, () => verifyStorageCleanupFile(projects, refs, file))).toBe(false);
    expect(mocks.sizes.get(file.path)).toBe(0);
    expect(mocks.remove).not.toHaveBeenCalled();
    expect(mocks.fingerprintAssetImage).not.toHaveBeenCalled();
  });

  it('引用核对期间新增实时引用或目标祖先变为链接时保留文件', async () => {
    addFiles('/p', { 'image.png': 10 });
    const file = { path: '/p/image.png', name: 'image.png', size: 10 };
    const live = vi.fn().mockResolvedValueOnce(new Set()).mockResolvedValueOnce(new Set([file.path]));
    expect(await verifyStorageCleanupFile([project('p')], live, file)).toBe(false);
    mocks.lstat.mockImplementation(async () => ({ isDirectory: true, isSymlink: true, isFile: false, size: 0 }));
    expect(await verifyStorageCleanupFile([project('p')], new Set(), file)).toBe(false);
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it('Agent 工作区与旧脚本不进入清理，旧报告也不能删除', async () => {
    const owner = project('p');
    mocks.getAllProjects.mockResolvedValue([owner]);
    addFiles('/p', { '_verify_v215.py': 4, 'user.py': 7 });
    mocks.directories.get('/p')!.push('.agent-workspace', 'agent-results');
    addFiles('/p/.agent-workspace', { 'draft.json': 8 });
    addFiles('/p/agent-results', { 'result.json': 9 });

    const report = await scanStorageHealth([owner], new Set(), [], { includeDuplicates: false });
    expect(report.orphans.map((file) => file.path)).toEqual(['/p/user.py']);
    expect(mocks.readDir).not.toHaveBeenCalledWith('/p/.agent-workspace');
    expect(mocks.readDir).not.toHaveBeenCalledWith('/p/agent-results');
    const file = { path: '/p/_verify_v215.py', name: '_verify_v215.py', size: 4 };
    expect(await verifyStorageCleanupFile([owner], new Set(), file)).toBe(false);
    expect(await deleteOrphanFile(confirmedFile(file.path), async () => true)).toBe(false);
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it('重复清理只读取目标和保留副本，副本消失或内容变化则拒绝', async () => {
    addFiles('/a', { 'image.png': 10 }); addFiles('/b', { 'image.png': 10 });
    addFiles('/other', { 'large.mp4': 100 });
    const projects = [project('a'), project('b'), project('other')];
    const file = { path: '/b/image.png', name: 'image.png', size: 10 };
    const keeper = { ...file, path: '/a/image.png' };
    const options = { duplicate: { key: `10|image.png|${'f'.repeat(64)}`, keeper } };
    expect(await verifyStorageCleanupFile(projects, new Set(), file, options)).toBe(true);
    expect(mocks.fingerprintAssetImage.mock.calls.map(([path]) => path)).toEqual([file.path, keeper.path]);
    mocks.digests.set(keeper.path, 'e'.repeat(64));
    expect(await verifyStorageCleanupFile(projects, new Set(), file, options)).toBe(false);
    mocks.sizes.delete(keeper.path);
    expect(await verifyStorageCleanupFile(projects, new Set(), file, options)).toBe(false);
    expect(mocks.readDir).not.toHaveBeenCalled();
  });

  it('目录引用只保护目录本身的后代，文件系统根引用仍保护整根', async () => {
    mocks.directories.set('/p', ['kept', 'kept-too']);
    addFiles('/p/kept', { 'image.png': 10 }); addFiles('/p/kept-too', { 'image.png': 10 });
    const report = await scanStorageHealth([project('p')], new Set(['/p/kept/']), [], { includeDuplicates: false });
    expect(report.orphans.map((file) => file.path)).toEqual(['/p/kept-too/image.png']);
    const rootProtected = await scanStorageHealth([project('p')], new Set(['/']), [], { includeDuplicates: false });
    expect(rootProtected.orphans).toEqual([]);
  });

  it('回收站目标按日志原位置核对后来新增的实时引用', async () => {
    const staged = '123-11111111-1111-4111-8111-111111111111-image.png';
    mocks.directories.set('/p', ['.trash']);
    addFiles('/p/.trash', { [staged]: 10 });
    await stageUndoTrashMove('/p/.trash', 'nested/image.png', staged, async () => true);
    const file = { path: `/p/.trash/${staged}`, name: staged, size: 10 };
    expect(await verifyStorageCleanupFile([project('p')], new Set(), file, { trashDir: '/p/.trash' })).toBe(true);
    const live = vi.fn().mockResolvedValueOnce(new Set()).mockResolvedValueOnce(new Set(['/p/nested/image.png']));
    expect(await verifyStorageCleanupFile([project('p')], live, file, { trashDir: '/p/.trash' })).toBe(false);
    expect(mocks.readDir).not.toHaveBeenCalled();
  });

  it('目标核对仍拒绝原生待续操作、保护目录和扫描期间的 revision 变化', async () => {
    const native = nativeProject();
    addFiles('/native', { 'image.png': 10 }); addFiles(native.secondaryPath, {});
    const file = { path: '/native/image.png', name: 'image.png', size: 10 };
    mocks.readNativeStorageSnapshot.mockResolvedValue({ exchange: [{
      kind: 'native-media-task-v1', ownerProjectId: native.projectId, status: 'outcome-unknown',
    }], transfers: [], retired: [] });
    expect(await verifyStorageCleanupFile([native.view], new Set(), file)).toBe(false);
    mocks.readNativeStorageSnapshot.mockResolvedValue({ exchange: [], transfers: [], retired: [] });
    mocks.readNativeProjectCapture.mockResolvedValueOnce({ aggregate: native.aggregate, changeRevision: 0 })
      .mockResolvedValue({ aggregate: native.aggregate, changeRevision: 1 });
    expect(await verifyStorageCleanupFile([native.view], new Set(), file)).toBe(false);
    addFiles('/native/media', { 'image.png': 10 });
    expect(await verifyStorageCleanupFile([native.view], new Set(), { ...file, path: '/native/media/image.png' })).toBe(false);
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it('新结构按权威目录读取全部素材根；活动任务保护原作品且不将扫描标为不完整', async () => {
    const native = nativeProject();
    mocks.readNativeStorageSnapshot.mockResolvedValue({ exchange: [{
      kind: 'native-media-task-v1', ownerProjectId: native.projectId, status: 'outcome-unknown',
    }], transfers: [], retired: [] });
    addFiles('/native', { 'paid-result.png': 10, 'frozen-input.json': 3 });
    mocks.directories.get('/native')!.push('.trash', 'roots');
    mocks.directories.set('/native/roots', [native.secondary]);
    addFiles('/native/.trash', { 'old.png': 5 });
    addFiles(native.secondaryPath, { 'retired-editor.mp4': 20 });
    mocks.directories.get(native.secondaryPath)!.push('.thumbnail');
    addFiles(`${native.secondaryPath}/.thumbnail`, { 'cache.webp': 100 });
    const report = await scanStorageHealth([native.view], new Set());
    expect(mocks.getProjectById).not.toHaveBeenCalled();
    expect(report).toMatchObject({ complete: true, projectSize: 33, trashSize: 5, totalSize: 38, reclaimableSize: 0, orphans: [] });
    expect(report.projects).toEqual([expect.objectContaining({ projectId: native.projectId, dataDirs: ['/native', native.secondaryPath], fileCount: 3, fileSize: 33 })]);
    expect(report.trashes[0].files).toEqual([expect.objectContaining({ referenced: true })]);
    expect(report.issues).toContainEqual(expect.objectContaining({ reason: 'native-protected' }));
    expect(mocks.invoke).toHaveBeenCalledWith('resolve_native_project_media_subroot', expect.objectContaining({ projectId: native.projectId, create: false }));
    expect(mocks.readDir).not.toHaveBeenCalledWith(`${native.secondaryPath}/.thumbnail`);
    expect(await deleteOrphanFile(confirmedFile('/native/paid-result.png'), async () => true)).toBe(false);
    expect(await clearTrashDir('/native/.trash', async () => true, [{ path: '/native/.trash/old.png', size: 5, digest: 'f'.repeat(64) }]))
      .toMatchObject({ deletedCount: 0, failedCount: 1 });
    await expect(prepareTrashCleanup(report.trashes)).rejects.toThrow();
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it('新结构多个绑定解析到同一目录时只计算一次，旧项目继续保留原孤儿判定', async () => {
    const native = nativeProject();
    mocks.listProjectCatalog.mockResolvedValue([{ dataModel: 'legacy', project: project('legacy') }, {
      dataModel: 'native', project: native.aggregate.project, episodes: [], episodeIds: [], canvasIds: [native.canvasId],
    }]);
    mocks.invoke.mockResolvedValue('/native');
    addFiles('/native', { 'image.png': 10 }); addFiles('/legacy', { 'unused.png': 7 });
    const report = await scanStorageHealth([native.view, project('legacy')], new Set());
    expect(report).toMatchObject({ complete: true, projectSize: 17, reclaimableSize: 17 });
    expect(report.orphans.map((file) => file.path)).toEqual(['/legacy/unused.png', '/native/image.png']);
    expect(mocks.getProjectById.mock.calls.map(([id]) => id)).toEqual(['legacy']);
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it('静止新项目识别普通废图，保留回执引用、不可变产物、回收站与隐藏系统文件', async () => {
    const native = nativeProject();
    addFiles('/native', { 'unused.png': 10, 'used.png': 20, '.ai-canvas-native-project.json': 1 });
    mocks.directories.get('/native')!.push('media', 'imports', '.trash', '.private');
    addFiles('/native/media', { 'paid.png': 30 });
    addFiles('/native/imports', { 'retained.png': 40 });
    addFiles('/native/.trash', { 'old.png': 50 });
    addFiles('/native/.private', { 'state.json': 60 });
    addFiles(native.secondaryPath, {});
    mocks.readNativeStorageSnapshot.mockResolvedValue({ exchange: [{
      kind: 'native-media-task-v1', ownerProjectId: native.projectId, status: 'delivered',
      resultRootRef: native.primary, resultRelativePath: 'used.png',
    }], transfers: [], retired: [] });

    const report = await scanStorageHealth([native.view], new Set());

    expect(report.complete).toBe(true);
    expect(report.orphans.map((file) => file.path)).toEqual(['/native/unused.png']);
    expect(report.reclaimableSize).toBe(10);
    expect(report.trashes[0]).toMatchObject({ reclaimableCount: 0, reclaimableSize: 0 });
    expect(mocks.readDir).not.toHaveBeenCalledWith('/native/.private');
    for (const path of ['/native/used.png', '/native/media/paid.png', '/native/imports/retained.png',
      '/native/.trash/old.png', '/native/.ai-canvas-native-project.json']) {
      expect(await deleteOrphanFile(confirmedFile(path), async () => true)).toBe(false);
    }
    expect(await deleteOrphanFile(confirmedFile('/native/unused.png'), async () => true)).toBe(true);
    expect(mocks.rename).toHaveBeenCalledWith('/native/unused.png', expect.stringContaining(`${storageCleanupDirectory('/native')}/`));
    expect(mocks.remove).toHaveBeenCalledWith(mocks.rename.mock.calls[0][1]);
  });

  it('从作品主根保护回收站会话和未发送草稿引用的助手参考图', async () => {
    const native = nativeProject();
    const sent = 'chat-ref-11111111-1111-4111-8111-111111111111.png';
    const draft = 'chat-ref-22222222-2222-4222-8222-222222222222.png';
    addFiles('/native', { [sent]: 10, [draft]: 20, 'unused.png': 30 });
    addFiles(native.secondaryPath, {});
    mocks.getProjectConversations.mockImplementation(async (id: string, options?: { includeDeleted?: boolean }) =>
      id === native.canvasId && options?.includeDeleted ? [{ id: 'trash-chat', deletedAt: 1 }] : []);
    mocks.getConversationMessages.mockResolvedValue({ messages: [{ content: `参考 @image{${sent}|人物}` }], total: 1 });
    const live = () => ({ paths: new Set<string>(), chatImageNames: new Set([draft]) });

    const report = await scanStorageHealth([native.view], live);
    expect(report.orphans.map((file) => file.path)).toEqual(['/native/unused.png']);
    expect(await deleteOrphanFile(confirmedFile(`/native/${sent}`), async () => true)).toBe(false);
    expect(await verifyStorageCleanupFile([native.view], live, { path: `/native/${draft}`, name: draft, size: 20 })).toBe(false);
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it.each(['task', 'transfer'])('新作品有未完成 %s 时只保护自身，旧项目仍可清理', async (pending) => {
    const native = nativeProject();
    mocks.listProjectCatalog.mockResolvedValue([{ dataModel: 'legacy', project: project('legacy') }, {
      dataModel: 'native', project: native.aggregate.project, episodes: [], episodeIds: [], canvasIds: [native.canvasId],
    }]);
    mocks.readNativeStorageSnapshot.mockResolvedValue({
      exchange: pending === 'task' ? [{ kind: 'native-media-task-v1', ownerProjectId: native.projectId, status: 'submitted' }] : [],
      transfers: pending === 'transfer' ? [{ kind: 'project-model-import', projectId: native.projectId, phase: 'media_publishing' }] : [],
      retired: [],
    });
    addFiles('/native', { 'pending.png': 10 });
    addFiles(native.secondaryPath, {});
    addFiles('/legacy', { 'unused.png': 7 });

    const report = await scanStorageHealth([native.view, project('legacy')], new Set());

    expect(report).toMatchObject({ complete: true, reclaimableSize: 7 });
    expect(report.orphans.map((file) => file.path)).toEqual(['/legacy/unused.png']);
    expect(await deleteOrphanFile(confirmedFile('/native/pending.png'), async () => true)).toBe(false);
    expect(await deleteOrphanFile(confirmedFile('/legacy/unused.png'), async () => true)).toBe(true);
    expect(mocks.rename).toHaveBeenCalledWith('/legacy/unused.png', expect.stringContaining(`${storageCleanupDirectory('/legacy')}/`));
    expect(mocks.remove).toHaveBeenCalledWith(mocks.rename.mock.calls[0][1]);
  });

  it('新项目相对引用继承所属素材根，不把子根文件误保护为同名主根文件', async () => {
    const native = nativeProject();
    native.aggregate.canvases[0].nodes.push({ id: 'secondary-image', type: 'source-image', position: { x: 0, y: 0 },
      data: { storageRootRef: native.secondary, relativePath: 'same.png' } });
    addFiles('/native', { 'same.png': 10 });
    addFiles(native.secondaryPath, { 'same.png': 20 });

    const report = await scanStorageHealth([native.view], new Set());

    expect(report.complete).toBe(true);
    expect(report.orphans.map((file) => file.path)).toEqual(['/native/same.png']);
    expect(await deleteOrphanFile(confirmedFile(`${native.secondaryPath}/same.png`), async () => true)).toBe(false);
    expect(await deleteOrphanFile(confirmedFile('/native/same.png'), async () => true)).toBe(true);
    expect(mocks.rename).toHaveBeenCalledWith('/native/same.png', expect.stringContaining(`${storageCleanupDirectory('/native')}/`));
    expect(mocks.remove).toHaveBeenCalledWith(mocks.rename.mock.calls[0][1]);
  });

  it('实时引用使用当前画布的子根，拒绝未绑定素材根的相对引用', async () => {
    const native = nativeProject();
    native.aggregate.canvases[0].storageRootRef = native.secondary;

    const paths = await collectStorageLiveFilePaths(native.canvasId, {
      nodes: [{ data: { relativePath: 'same.png' } }],
    });

    expect(paths).toEqual(new Set([`${native.secondaryPath}/same.png`]));
    await expect(collectStorageLiveFilePaths(native.canvasId, {
      nodes: [{ data: { storageRootRef: 'r2-66666666-6666-4666-8666-666666666666', relativePath: 'same.png' } }],
    })).rejects.toThrow('新项目存储引用读取不完整');
  });

  it('确认清理后作品已删除并留下墓碑时，旧报告不能删除其保留素材', async () => {
    const native = nativeProject();
    addFiles('/native', { 'unused.png': 10 });
    addFiles(native.secondaryPath, {});
    const report = await scanStorageHealth([native.view], new Set());
    expect(report.orphans.map((file) => file.path)).toEqual(['/native/unused.png']);
    const verify = vi.fn(async () => {
      mocks.listProjectCatalog.mockResolvedValue([]);
      mocks.readNativeStorageSnapshot.mockResolvedValue({ exchange: [], transfers: [],
        retired: [{ id: native.projectId, projectId: native.projectId, kind: 'project' }] });
      return true;
    });

    expect(await deleteOrphanFile(confirmedFile('/native/unused.png'), verify)).toBe(false);
    expect(verify).toHaveBeenCalledOnce();
    expect(mocks.sizes.has('/native/unused.png')).toBe(true);
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it('退役画布的历史仍保护原作品素材，未引用原件可以单独清理', async () => {
    const native = nativeProject(), retiredCanvasId = 'c2-55555555-5555-4555-8555-555555555555';
    addFiles('/native', { 'historical.png': 10, 'unused.png': 20 });
    addFiles(native.secondaryPath, {});
    mocks.readNativeStorageSnapshot.mockResolvedValue({ exchange: [], transfers: [],
      retired: [{ id: retiredCanvasId, projectId: native.projectId, kind: 'canvas' }] });
    mocks.getHistoryEntriesPage.mockImplementation(async (id: string) => ({
      records: id === retiredCanvasId ? [{ relativePath: 'historical.png' }] : [], hasMore: false,
    }));

    const report = await scanStorageHealth([native.view], new Set());

    expect(report.complete).toBe(true);
    expect(report.orphans.map((file) => file.path)).toEqual(['/native/unused.png']);
    expect(await deleteOrphanFile(confirmedFile('/native/historical.png'), async () => true)).toBe(false);
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it.each(['canvas', 'history', 'receipt', 'task', 'copy'])('清理核对期间新增 %s 引用或任务时，删除前重新读取并保留新项目文件', async (source) => {
    const native = nativeProject();
    addFiles('/native', { 'unused.png': 10 });
    addFiles(native.secondaryPath, {});
    const report = await scanStorageHealth([native.view], new Set());
    expect(report.orphans.map((file) => file.path)).toEqual(['/native/unused.png']);
    const verify = vi.fn(async () => {
      if (source === 'canvas') native.aggregate.canvases[0].nodes.push({ id: 'new-reference', type: 'source-image',
        position: { x: 0, y: 0 }, data: { relativePath: 'unused.png' } });
      if (source === 'history') mocks.getHistoryEntriesPage.mockResolvedValue({
        records: [{ filePath: '/native/unused.png' }], hasMore: false,
      });
      if (source === 'copy') mocks.isNodeMediaCopySource.mockReturnValue(true);
      if (source === 'receipt' || source === 'task') mocks.readNativeStorageSnapshot.mockResolvedValue({ exchange: [{
        kind: 'native-media-task-v1', ownerProjectId: native.projectId,
        status: source === 'task' ? 'outcome-unknown' : 'delivered',
        ...(source === 'receipt' ? { resultRootRef: native.primary, resultRelativePath: 'unused.png' } : {}),
      }], transfers: [], retired: [] });
      return true;
    });

    expect(await deleteOrphanFile(confirmedFile('/native/unused.png'), verify)).toBe(false);
    expect(verify).toHaveBeenCalledOnce();
    expect(mocks.sizes.has('/native/unused.png')).toBe(true);
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it('新项目引用快照无法读取时失败关闭，不把未知引用当作废图', async () => {
    const native = nativeProject();
    addFiles('/native', { 'unknown.png': 10 });
    mocks.readNativeStorageSnapshot.mockRejectedValue(new Error('snapshot unavailable'));
    await expect(scanStorageHealth([native.view], new Set())).rejects.toThrow('存储引用读取不完整');
    expect(await deleteOrphanFile(confirmedFile('/native/unknown.png'), async () => true)).toBe(false);
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it('新项目视图归属冲突或聚合缺少目录画布时失败关闭，不回退旧库', async () => {
    const native = nativeProject();
    const wrongView: NativeProjectViewItem = { ...native.view, nativeView: { ...native.view.nativeView, projectId: 'wrong-owner' } };
    await expect(scanStorageHealth([wrongView], new Set()))
      .rejects.toThrow('存储引用读取不完整');
    mocks.readNativeProjectCapture.mockResolvedValue({ aggregate: { ...native.aggregate, canvases: [] }, changeRevision: 0, exchange: null, includesHistory: false });
    await expect(scanStorageHealth([native.view], new Set())).rejects.toThrow('存储引用读取不完整');
    expect(mocks.getProjectById).not.toHaveBeenCalled();
  });

  it('已打开的分集允许核对存储，仍保留本机权威画布和正文引用的文件', async () => {
    const native = nativeProject();
    const owner: ProjectRecord = { ...native.aggregate.project, kind: 'series' };
    const episode: EpisodeRecord = { id: 'e2-55555555-5555-4555-8555-555555555555', projectId: owner.id,
      canvasId: native.canvasId, orderRank: 0, name: '第一集', createdAt: 1, updatedAt: 1,
      epoch: 1, revision: 1, settingsPolicy: { mode: 'inherit', overrides: {} } };
    const canvas: CanvasDocument = { ...native.aggregate.canvas!, episodeId: episode.id,
      nodes: [{ data: { relativePath: 'used.png' } }] };
    const aggregate: NativeProjectAggregate = { ...native.aggregate, project: owner, canvas, canvases: [canvas], episodes: [episode],
      episodeContents: [{ episodeId: episode.id, storageRootRef: native.primary, revision: 4,
        scriptFile: { fileName: 'script.txt', relativePath: 'script.txt' } }] };
    mocks.listProjectCatalog.mockResolvedValue([{ dataModel: 'native', project: owner, episodes: [episode], episodeIds: [episode.id], canvasIds: [canvas.id] }]);
    mocks.readNativeProjectCapture.mockResolvedValue({ aggregate, changeRevision: 10, exchange: null, includesHistory: false });
    addFiles('/native', { 'used.png': 10, 'unused.png': 20, 'script.txt': 30 });
    addFiles(native.secondaryPath, {});
    const view: NativeProjectViewItem = { ...native.view, parentId: owner.id, nativeView: { ...native.view.nativeView,
      episodeId: episode.id, orderRank: episode.orderRank, episodeRevision: episode.revision, episodeContentRevision: 4 } };

    const report = await scanStorageHealth([view], new Set());
    expect(report.complete).toBe(true);
    expect(report.orphans.map((file) => file.path)).toEqual(['/native/unused.png']);
    expect(await verifyStorageCleanupFile([view], new Set(), { path: '/native/used.png', name: 'used.png', size: 10 })).toBe(false);
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it('迁移冻结或模型切换时，不扫描为可清理结果，也不删除孤儿文件或回收站', async () => {
    addFiles('/a', { 'orphan.png': 10 });
    mocks.directories.set('/a/.trash', ['old.png']);
    mocks.sizes.set('/a/.trash/old.png', 5);
    mocks.assertLegacyProjectWritesAllowed.mockRejectedValue(new Error('项目模型状态已改变'));
    await expect(scanStorageHealth([project('a')], new Set())).rejects.toThrow('存储引用读取不完整');
    expect(await deleteOrphanFile(confirmedFile('/a/orphan.png'), async () => true)).toBe(false);
    expect(await clearTrashDir('/a/.trash', async () => true, [{ path: '/a/.trash/old.png', size: 5, digest: 'f'.repeat(64) }])).toMatchObject({ deletedCount: 0, failedCount: 1 });
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it('核对文件后模型发生变化时，删除前再次检查并保留文件', async () => {
    addFiles('/a', { 'orphan.png': 10 });
    const verify = vi.fn(async () => {
      mocks.assertLegacyProjectWritesAllowed.mockRejectedValue(new Error('项目模型状态已改变'));
      return true;
    });
    expect(await deleteOrphanFile(confirmedFile('/a/orphan.png'), verify)).toBe(false);
    expect(verify).toHaveBeenCalledOnce();
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it('keeps recovery media out of orphan and deletable duplicate lists, failing closed on unreadable recovery records', async () => {
    addFiles('/a', { 'current.png': 10, 'recovery.png': 10 });
    addFiles('/b', { 'recovery.png': 20 });
    mocks.digests.set('/a/current.png', 'a'.repeat(64)); mocks.digests.set('/a/recovery.png', 'a'.repeat(64));
    mocks.visitProjectImportRecoveries.mockImplementation(async (visit) => {
      visit({ ownerId: 'a', records: [], assets: [{ path: 'recovery.png', bytes: 10, sha256: 'a'.repeat(64) }] });
      visit({ ownerId: 'b', records: [{ relativePath: 'recovery.png' }] });
    });
    const report = await scanStorageHealth([project('a'), project('b')], new Set(['/a/current.png']));
    expect(mocks.visitProjectImportRecoveries).toHaveBeenCalledTimes(1);
    expect(report.orphans).toEqual([]);
    expect(report.duplicates.flatMap((group) => group.files).filter((file) => file.canDelete)).toEqual([]);
    mocks.visitProjectImportRecoveries.mockRejectedValue(new Error('unavailable'));
    await expect(scanStorageHealth([project('a')], new Set())).rejects.toThrow('存储引用读取不完整');
  });

  it('保护旧项目角色生成历史引用的重命名候选图', async () => {
    const operationId = '11111111-1111-4111-8111-111111111111';
    const run: StoredCharacterVisualRun = {
      id: `character-visual-run-v1:project:a:character:1-${operationId}`,
      operationId, name: '角色', sent: true, native: false, draft: false, fingerprint: 'request',
      target: { scope: 'project', ownerId: 'a', characterId: 'character' }, operation: 'appearance',
      prompt: '人物形象', model: 'image', provider: 'general', createdAt: 1, status: 'completed', references: [],
      candidates: [{ id: `${operationId}-1`, relativePath: `Library/character-visual-${operationId}-1.png`,
        assetId: 'candidate', bytes: 10, digest: 'f'.repeat(64) }],
    };
    const db = await mocks.openDB() as IDBDatabase;
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction('metadata', 'readwrite');
      transaction.objectStore('metadata').add(run);
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
    });
    mocks.listProjectCatalog.mockResolvedValue([{ dataModel: 'legacy', project: project('a') }]);
    mocks.getAssetIndexById.mockResolvedValue({ path: '/a/renamed.png' });
    addFiles('/a', { 'renamed.png': 10, 'unused.png': 5 });

    const report = await scanStorageHealth([project('a')], new Set());
    expect(report.orphans.map((file) => file.path)).toEqual(['/a/unused.png']);
    expect(await deleteOrphanFile(confirmedFile('/a/renamed.png'), async () => true)).toBe(false);
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it('回收站容量区分引用和可清理文件，涵盖项目、历史、恢复点及实时状态', async () => {
    mocks.directories.set('/a', ['.trash']);
    addFiles('/a/.trash', { 'project.png': 10, 'history.png': 20, 'recovery.png': 30, 'live.png': 40, 'free.png': 50 });
    mocks.getProjectById.mockResolvedValue({ ...project('a'), nodes: [{ data: { filePath: '/a/.trash/project.png' } }] });
    mocks.getHistoryEntriesPage.mockResolvedValue({ records: [{ filePath: '/a/.trash/history.png' }], hasMore: false });
    mocks.visitProjectImportRecoveries.mockImplementation(async (visit) => visit({ ownerId: 'a', records: [], assets: [{ path: '.trash/recovery.png', bytes: 30, sha256: 'a'.repeat(64) }] }));
    const report = await scanStorageHealth([project('a')], new Set(['/a/.trash/live.png']));
    expect(report).toMatchObject({ trashSize: 150, totalSize: 150, reclaimableSize: 50 });
    expect(report.trashes[0]).toMatchObject({ fileCount: 5, trashSize: 150, reclaimableCount: 1, reclaimableSize: 50 });
    expect(report.trashes[0].files.filter((file) => !file.referenced).map((file) => file.path)).toEqual(['/a/.trash/free.png']);
  });

  it('暂存条目按原路径核对引用，缺少原路径记录的旧暂存件保留', async () => {
    const staged = '123-11111111-1111-4111-8111-111111111111-keep.png';
    const legacy = '123-22222222-2222-4222-8222-222222222222-old.png';
    mocks.directories.set('/a', ['.trash']);
    addFiles('/a/.trash', { [staged]: 10, [legacy]: 20, 'free.png': 30 });
    mocks.listProjectCatalog.mockResolvedValue([{ dataModel: 'legacy', project: project('a') }]);
    mocks.getProjectById.mockResolvedValue({ ...project('a'), nodes: [{ data: { relativePath: 'nested/keep.png' } }] });
    await stageUndoTrashMove('/a/.trash', 'nested/keep.png', staged, async () => true);

    const report = await scanStorageHealth([project('a')], new Set());
    expect(report.trashes[0].files.filter((file) => !file.referenced).map((file) => file.path)).toEqual(['/a/.trash/free.png']);
    expect(await clearTrashDir('/a/.trash', async () => true, [{ path: `/a/.trash/${staged}`, size: 10, digest: 'f'.repeat(64) }]))
      .toMatchObject({ deletedCount: 0, failedCount: 1 });
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it('相对图片与导演截图路径在持久项目和实时状态中均保护对应回收站文件', async () => {
    mocks.directories.set('/a', ['.trash']);
    addFiles('/a/.trash', { 'image.png': 10, 'capture.png': 20, 'live.png': 30, 'file.png': 40,
      'image-file.png': 50, 'capture-file.png': 60, 'free.png': 70 });
    mocks.getProjectById.mockResolvedValue({ ...project('a'), nodes: [{ data: {
      imageRelativePath: '.trash/image.png', directorCaptureRelativePaths: ['.trash/capture.png'],
      filePath: '.trash/file.png', imageFilePath: '.trash/image-file.png', directorCaptureFilePaths: ['.trash/capture-file.png'],
    } }] });
    const live = collectNodeFilePaths([{ data: { directorCaptureRelativePaths: ['.trash/live.png'] } }], '/a');
    const report = await scanStorageHealth([project('a')], live);
    expect(report.trashes[0].files.filter((file) => file.referenced).map((file) => file.path))
      .toEqual(['/a/.trash/image.png', '/a/.trash/capture.png', '/a/.trash/live.png', '/a/.trash/file.png',
        '/a/.trash/image-file.png', '/a/.trash/capture-file.png']);
    expect(report.trashes[0]).toMatchObject({ reclaimableCount: 1, reclaimableSize: 70 });
  });

  it('项目相对引用按根目录解析，绝对路径保留原位置且不重复拼接项目根', () => {
    const paths = collectNodeFilePaths([{ data: { imageFilePath: '/other/.trash/absolute.png',
      directorCaptureFilePaths: ['nested/.trash/capture.png', '/other/.trash/absolute-capture.png'] } }], '/a');
    expect(paths).toEqual(new Set(['/other/.trash/absolute.png', '/a/nested/.trash/capture.png', '/other/.trash/absolute-capture.png']));
  });

  it('空文件保留，默认及引用核对扫描不读取回收站摘要，只在准备确认时读取选中非空文件', async () => {
    mocks.directories.set('/a', ['.trash']);
    addFiles('/a/.trash', { 'empty.txt': 0, 'data.txt': 10 });
    const report = await scanStorageHealth([project('a')], new Set());
    expect(report.trashes[0]).toMatchObject({ fileCount: 2, reclaimableCount: 1, reclaimableSize: 10 });
    expect(report.trashes[0].files.find((file) => file.path.endsWith('empty.txt'))?.digest).toBeUndefined();
    expect(mocks.fingerprintAssetImage).not.toHaveBeenCalled();
    const prepared = await prepareTrashCleanup(report.trashes);
    expect(prepared[0].files.find((file) => file.path.endsWith('data.txt'))?.digest).toBe('f'.repeat(64));
    expect(prepared[0].files.find((file) => file.path.endsWith('empty.txt'))?.digest).toBeUndefined();
    expect(mocks.fingerprintAssetImage.mock.calls.map(([path]) => path)).toEqual(['/a/.trash/data.txt']);
    mocks.fingerprintAssetImage.mockClear();
    const fresh = await scanStorageHealth([project('a')], new Set(), [], { includeDuplicates: false });
    expect(fresh.complete).toBe(true);
    expect(mocks.fingerprintAssetImage).not.toHaveBeenCalled();
  });

  it('确认后同大小内容替换时摘要不符，拒绝删除', async () => {
    mocks.directories.set('/a', ['.trash']);
    addFiles('/a/.trash', { 'replaced.png': 10 });
    mocks.digests.set('/a/.trash/replaced.png', 'a'.repeat(64));
    const report = await scanStorageHealth([project('a')], new Set());
    const file = (await prepareTrashCleanup(report.trashes))[0].files[0];
    expect(file.digest).toBe('a'.repeat(64));
    mocks.digests.set('/a/.trash/replaced.png', 'b'.repeat(64));
    const result = await clearTrashDir('/a/.trash', async () => true,
      [{ path: file.path, size: file.size, digest: file.digest! }]);
    expect(result).toEqual({ deletedCount: 0, failedCount: 1, reclaimedSize: 0 });
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it('回收站缺少确认快照或核对回调时失败关闭', async () => {
    addFiles('/a/.trash', { 'file.png': 10 });
    expect(await clearTrashDir('/a/.trash')).toMatchObject({ deletedCount: 0, failedCount: 1 });
    expect(await clearTrashDir('/a/.trash', async () => true)).toMatchObject({ deletedCount: 0, failedCount: 1 });
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it('确认文件或整个回收站消失时计为未清理，遍历失败不重复计数', async () => {
    const confirmed = [{ path: '/a/.trash/missing.png', size: 10, digest: 'f'.repeat(64) }];
    expect(await clearTrashDir('/a/.trash', async () => true, confirmed)).toEqual({ deletedCount: 0, failedCount: 1, reclaimedSize: 0 });
    addFiles('/a/.trash', { 'unselected.png': 5 });
    expect(await clearTrashDir('/a/.trash', async () => true, confirmed)).toEqual({ deletedCount: 0, failedCount: 1, reclaimedSize: 0 });
    mocks.readDir.mockRejectedValueOnce(new Error('permission denied'));
    expect(await clearTrashDir('/a/.trash', async () => true, confirmed)).toEqual({ deletedCount: 0, failedCount: 1, reclaimedSize: 0 });
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it('确认文件被替换为目录时不递归或删除，且计为未清理', async () => {
    mocks.directories.set('/a/.trash', ['old.png']);
    addFiles('/a/.trash/old.png', { 'new.bin': 5 });
    const verify = vi.fn(async () => true);
    const result = await clearTrashDir('/a/.trash', verify, [{ path: '/a/.trash/old.png', size: 10, digest: 'f'.repeat(64) }]);
    expect(result).toEqual({ deletedCount: 0, failedCount: 1, reclaimedSize: 0 });
    expect(mocks.readDir).not.toHaveBeenCalledWith('/a/.trash/old.png');
    expect(verify).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it('嵌套目录内只清理确认的文件，保留新文件和不含确认项的新目录', async () => {
    mocks.directories.set('/a/.trash', ['nested', 'new-dir']);
    addFiles('/a/.trash/nested', { 'selected.png': 10, 'new.png': 20 });
    addFiles('/a/.trash/new-dir', { 'new.png': 30 });
    const result = await clearTrashDir('/a/.trash', async () => true,
      [{ path: '/a/.trash/nested/selected.png', size: 10, digest: 'f'.repeat(64) }]);
    expect(result).toEqual({ deletedCount: 1, failedCount: 0, reclaimedSize: 10 });
    expect(mocks.remove).toHaveBeenCalledWith('/a/.trash/nested/selected.png');
    expect(mocks.remove).not.toHaveBeenCalledWith('/a/.trash/nested/new.png');
    expect(mocks.readDir).not.toHaveBeenCalledWith('/a/.trash/new-dir');
    expect(mocks.remove).not.toHaveBeenCalledWith('/a/.trash/new-dir');
    expect(mocks.remove).not.toHaveBeenCalledWith('/a/.trash/nested');
  });

  it('回收站核对后模型冻结或文件大小变化，删除前保留原文件', async () => {
    addFiles('/a/.trash', { 'frozen.png': 10, 'changed.png': 20 });
    const confirmed = [{ path: '/a/.trash/frozen.png', size: 10, digest: 'f'.repeat(64) },
      { path: '/a/.trash/changed.png', size: 20, digest: 'f'.repeat(64) }];
    const result = await clearTrashDir('/a/.trash', async (path) => {
      if (path.endsWith('frozen.png')) mocks.assertLegacyProjectWritesAllowed.mockRejectedValueOnce(new Error('项目模型状态已改变'));
      else mocks.sizes.set(path, 21);
      return true;
    }, confirmed);
    expect(result).toEqual({ deletedCount: 0, failedCount: 2, reclaimedSize: 0 });
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it('回收站只删除确认过且最新引用核对通过的原文件，保留新增、变更和新引用', async () => {
    mocks.directories.set('/a', ['.trash']);
    addFiles('/a/.trash', { 'safe.png': 10, 'later-ref.png': 20, 'changed.png': 30, 'already-ref.png': 40 });
    const currentRefs = new Set(['/a/.trash/already-ref.png']);
    const initial = await scanStorageHealth([project('a')], currentRefs);
    const prepared = await prepareTrashCleanup(initial.trashes);
    const confirmed = prepared[0].files.filter((file): file is { path: string; size: number; referenced: boolean; digest: string } =>
      !file.referenced && typeof file.digest === 'string');
    currentRefs.add('/a/.trash/later-ref.png');
    mocks.sizes.set('/a/.trash/changed.png', 31);
    mocks.directories.get('/a/.trash')!.push('new.png');
    mocks.sizes.set('/a/.trash/new.png', 50);
    const verify = async (path: string, size: number) => {
      const fresh = await scanStorageHealth([project('a')], currentRefs, [], { includeDuplicates: false });
      const file = fresh.trashes[0]?.files.find((entry) => entry.path === path);
      return fresh.complete && !!file && !file.referenced && file.size === size;
    };
    const result = await clearTrashDir('/a/.trash', verify, confirmed);
    expect(result).toEqual({ deletedCount: 1, failedCount: 2, reclaimedSize: 10 });
    expect(mocks.remove).toHaveBeenCalledWith('/a/.trash/safe.png');
    for (const file of ['later-ref.png', 'changed.png', 'already-ref.png', 'new.png']) {
      expect(mocks.remove).not.toHaveBeenCalledWith(`/a/.trash/${file}`);
    }
    expect(mocks.remove).not.toHaveBeenCalledWith('/a/.trash');
  });

  it('counts a shared project directory once and retains references from either project', async () => {
    mocks.roots.set('a', '/shared');
    mocks.roots.set('b', '/shared');
    addFiles('/shared', { 'used.png': 10, 'unused.png': 20 });
    mocks.getProjectById.mockImplementation(async (id: string) => ({
      ...project(id), nodes: id === 'b' ? [{ data: { filePath: '/shared/used.png' } }] : [],
    }));

    const report = await scanStorageHealth([project('a'), project('b')], new Set());

    expect(report).toMatchObject({ projectSize: 30, trashSize: 0, totalSize: 30, reclaimableSize: 20 });
    expect(report.projects.reduce((sum, entry) => sum + entry.fileSize, 0)).toBe(30);
    expect(report.projects.find((entry) => entry.projectId === 'a')?.sharedWith).toContain('b');
    expect(report.orphans.map((entry) => entry.path)).toEqual(['/shared/unused.png']);
    expect(mocks.readDir.mock.calls.filter(([path]) => path === '/shared')).toHaveLength(1);
  });

  it('includes trash in total usage without counting duplicate orphan files twice', async () => {
    mocks.directories.set('/a', ['one', 'two', '.trash']);
    addFiles('/a/one', { 'same.mp4': 100 });
    addFiles('/a/two', { 'same.mp4': 100 });
    addFiles('/a/.trash', { 'old.bin': 50 });
    mocks.digests.set('/a/one/same.mp4', 'a'.repeat(64));
    mocks.digests.set('/a/two/same.mp4', 'a'.repeat(64));

    const report = await scanStorageHealth([project('a')], new Set());

    expect(report).toMatchObject({ projectSize: 200, trashSize: 50, totalSize: 250, reclaimableSize: 250 });
    expect(report.orphans).toHaveLength(2);
    expect(report.duplicates).toHaveLength(1);
    expect(report.duplicates[0].reclaimableSize).toBe(100);
  });

  it.each([false, true])('does not offer referenced duplicate copies for deletion (both referenced: %s)', async (bothReferenced) => {
    addFiles('/a', { 'same.png': 10 });
    addFiles('/b', { 'same.png': 10 });
    mocks.digests.set('/a/same.png', 'a'.repeat(64));
    mocks.digests.set('/b/same.png', 'a'.repeat(64));
    mocks.getProjectById.mockImplementation(async (id: string) => ({
      ...project(id), nodes: id === 'a' || bothReferenced ? [{ data: { filePath: `/${id}/same.png` } }] : [],
    }));

    const report = await scanStorageHealth([project('a'), project('b')], new Set());
    const group = report.duplicates[0];

    expect(group.files.find((file) => file.path === '/a/same.png')).toMatchObject({ referenced: true, canDelete: false });
    expect(group.files.find((file) => file.path === '/b/same.png')).toMatchObject({ referenced: bothReferenced, canDelete: !bothReferenced });
    expect(group.reclaimableSize).toBe(bothReferenced ? 0 : 10);
    expect(report.reclaimableSize).toBe(bothReferenced ? 0 : 10);
  });

  const renamed = `renamed-${crypto.randomUUID()}.mp4`;
  it.each([false, true])(`改名副本 ${renamed} 只报告不建议清理，同时有同名副本为 %s`, async (sameName) => {
    addFiles('/a', { 'source.mp4': 10, 'other.mp4': 10, 'unique.wav': 20 });
    addFiles('/b', { [renamed]: 10, ...(sameName ? { 'source.mp4': 10 } : {}) });
    mocks.digests.set('/a/other.mp4', 'a'.repeat(64));
    const projects = [project('a'), project('b')];
    const refs = new Set(['/a/source.mp4']);
    const report = await scanStorageHealth(projects, refs);

    expect(report.complete).toBe(true);
    expect(report.duplicates).toHaveLength(1);
    const [group] = report.duplicates;
    expect(group.files.map((file) => file.path).sort()).toEqual([
      '/a/source.mp4', '/b/' + renamed, ...(sameName ? ['/b/source.mp4'] : []),
    ]);
    expect(group.files.every((file) => !file.canDelete)).toBe(true);
    expect(group.reclaimableSize).toBe(0);
    expect(mocks.fingerprintAssetImage).toHaveBeenCalledTimes(sameName ? 4 : 3);
    const keeper = group.files.find((file) => file.referenced)!;
    // 即使尝试将只读组的键用于两份同名文件，复核也必须拒绝。
    for (const file of group.files.filter((entry) => !entry.referenced)) {
      expect(await verifyStorageCleanupFile(projects, refs, file, { duplicate: { key: group.key, keeper } })).toBe(false);
    }
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it('同大小异名且内容不同的文件不干扰原有同名重复清理', async () => {
    addFiles('/a', { 'source.png': 15, 'other.png': 15 });
    addFiles('/b', { 'source.png': 15 });
    mocks.digests.set('/a/other.png', 'a'.repeat(64));
    const report = await scanStorageHealth([project('a'), project('b')], new Set());
    expect(mocks.fingerprintAssetImage).toHaveBeenCalledTimes(3);
    expect(report.duplicates).toHaveLength(1);
    expect(report.duplicates[0]).toMatchObject({
      key: '15|source.png|' + 'f'.repeat(64), reclaimableSize: 15,
      files: [{ path: '/a/source.png', canDelete: false }, { path: '/b/source.png', canDelete: true }],
    });
  });

  it('does not identify same-name and same-size files with different content as duplicates', async () => {
    addFiles('/a', { 'same.png': 10 });
    addFiles('/b', { 'same.png': 10 });
    mocks.digests.set('/a/same.png', 'a'.repeat(64));
    mocks.digests.set('/b/same.png', 'b'.repeat(64));

    const report = await scanStorageHealth([project('a'), project('b')], new Set());

    expect(report.duplicates).toEqual([]);
    expect(mocks.fingerprintAssetImage.mock.calls.map(([path]) => path))
      .toEqual(expect.arrayContaining(['/a/same.png', '/b/same.png']));
  });

  it('can skip duplicate hashing while retaining references from every project', async () => {
    addFiles('/a', { 'same.png': 10 });
    addFiles('/b', { 'same.png': 10 });
    mocks.getProjectById.mockImplementation(async (id: string) => ({
      ...project(id), nodes: id === 'b' ? [{ data: { filePath: '/a/same.png' } }] : [],
    }));

    const report = await scanStorageHealth([project('a'), project('b')], new Set(), [], { includeDuplicates: false });

    expect(report.orphans.map((file) => file.path)).toEqual(['/b/same.png']);
    expect(report.reclaimableSize).toBe(10);
    expect(report.duplicates).toEqual([]);
    expect(mocks.fingerprintAssetImage).not.toHaveBeenCalled();
  });

  it('does not start database or file reads after cancellation', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(scanStorageHealth([project('a')], new Set(), [], { signal: controller.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });

    expect(mocks.getAllProjects).not.toHaveBeenCalled();
    expect(mocks.getProjectById).not.toHaveBeenCalled();
    expect(mocks.readDir).not.toHaveBeenCalled();
    expect(mocks.fingerprintAssetImage).not.toHaveBeenCalled();
  });

  it('marks unreadable project directories as incomplete instead of reporting a healthy empty result', async () => {
    addFiles('/a', { 'used.png': 10 });
    mocks.readDir.mockRejectedValue(new Error('permission denied: /private/blocked'));

    const report = await scanStorageHealth([project('a')], new Set());

    expect(report.complete).toBe(false);
    expect(report.issues).toEqual(expect.arrayContaining([expect.objectContaining({ area: 'project', reason: 'permission' })]));
    expect(JSON.stringify(report.issues)).not.toContain('/private/blocked');
  });

  it('does not probe an absent hidden trash directory even when the filesystem would reject that probe', async () => {
    addFiles('/a', { 'used.png': 10 });
    mocks.exists.mockImplementation(async (path: string) => {
      if (path === '/a/.trash') throw new Error('forbidden path');
      return mocks.directories.has(path) || mocks.sizes.has(path);
    });

    const report = await scanStorageHealth([project('a')], new Set());

    expect(report).toMatchObject({ complete: true, issues: [], projectSize: 10, trashSize: 0 });
    expect(mocks.exists).not.toHaveBeenCalledWith('/a/.trash');
    expect(mocks.lstat).not.toHaveBeenCalledWith('/a/.trash');
    expect(mocks.readDir).not.toHaveBeenCalledWith('/a/.trash');
  });

  it('keeps project usage when an existing trash directory cannot be accessed', async () => {
    addFiles('/a', { 'used.png': 10 });
    mocks.directories.get('/a')!.push('.trash');
    addFiles('/a/.trash', { 'old.png': 20 });
    const fileInfo = mocks.lstat.getMockImplementation()!;
    mocks.lstat.mockImplementation(async (path: string) => {
      if (path === '/a/.trash') throw new Error('permission denied: /private/trash');
      return fileInfo(path);
    });

    const report = await scanStorageHealth([project('a')], new Set());

    expect(report).toMatchObject({ complete: false, projectSize: 10, trashSize: 0, totalSize: 10 });
    expect(report.issues).toEqual(expect.arrayContaining([expect.objectContaining({ area: 'trash', reason: 'permission' })]));
    expect(JSON.stringify(report.issues)).not.toContain('/private/trash');
  });

  it('skips operating-system metadata before reading it while retaining ordinary hidden user files', async () => {
    addFiles('/a', { '.DS_Store': 5, '._used.png': 6, 'Thumbs.db': 7, 'desktop.ini': 8,
      '.user-data.json': 30, 'used.png': 20 });

    const report = await scanStorageHealth([project('a')], new Set());

    expect(report).toMatchObject({ complete: true, issues: [], projectSize: 50 });
    expect(report.orphans.map((file) => file.path)).toEqual(['/a/.user-data.json', '/a/used.png']);
    for (const name of ['.DS_Store', '._used.png', 'Thumbs.db', 'desktop.ini']) {
      expect(mocks.lstat).not.toHaveBeenCalledWith(`/a/${name}`);
    }
  });

  it('preserves usage but marks duplicate detection incomplete when content cannot be read', async () => {
    addFiles('/a', { 'same.png': 10 });
    addFiles('/b', { 'same.png': 10 });
    mocks.fingerprintAssetImage.mockRejectedValue(new Error('permission denied: /private/image.png'));

    const report = await scanStorageHealth([project('a'), project('b')], new Set());

    expect(report).toMatchObject({ complete: false, projectSize: 20, totalSize: 20, reclaimableSize: 20, duplicates: [] });
    expect(report.issues).toEqual(expect.arrayContaining([expect.objectContaining({ area: 'duplicates', reason: 'permission' })]));
    expect(JSON.stringify(report.issues)).not.toContain('/private/image.png');
  });

  it('reports only successfully removed files as reclaimed when trash cleanup partially fails', async () => {
    addFiles('/a/.trash', { 'ok.bin': 10, 'locked.bin': 20 });
    mocks.remove.mockImplementation(async (path: string) => {
      if (path === '/a/.trash/locked.bin') throw new Error('permission denied');
      mocks.sizes.delete(path);
    });

    const result = await clearTrashDir('/a/.trash', async () => true,
      [{ path: '/a/.trash/ok.bin', size: 10, digest: 'f'.repeat(64) }, { path: '/a/.trash/locked.bin', size: 20, digest: 'f'.repeat(64) }]);

    expect(result).toEqual({ deletedCount: 1, failedCount: 1, reclaimedSize: 10 });
    expect(mocks.sizes.has('/a/.trash/locked.bin')).toBe(true);
    expect(mocks.remove).not.toHaveBeenCalledWith('/a/.trash');
  });
});
