import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import type { NativeProjectImportJournal } from '../../../src/services/indexedDb/nativeProjectRepository';
import type { ProjectArchiveBusinessV4, ValidatedProjectArchiveV4 } from '../../../src/types/projectArchiveV4';
import type { PreparedProjectImport } from '../../../src/services/projectTransfer/projectImportService';
import { buildProjectExchangeSnapshotV2, readProjectArchiveV4, serializeProjectArchiveV4 } from '../../../src/services/projectTransfer/projectArchiveV4';
import { buildProjectExchangeBundleV2, createProjectExchangeRevisionV2 } from '../../../src/services/projectTransfer/projectExchangeV2Format';

const io = vi.hoisted(() => ({
  invoke: vi.fn(), getBaseDir: vi.fn(), readProject: vi.fn(), readImport: vi.fn(), readUpdate: vi.fn(), advanceImport: vi.fn(), commitImport: vi.fn(),
  commitHistory: vi.fn(), verifyHistory: vi.fn(), captureImportSource: vi.fn(), publishMedia: vi.fn(), verifyMedia: vi.fn(),
  exists: vi.fn(), lstat: vi.fn(), readDir: vi.fn(), remove: vi.fn(),
  upgrade: vi.fn(), prepareImport: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: io.invoke }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));
vi.mock('@tauri-apps/plugin-fs', () => ({ copyFile: vi.fn(), mkdir: vi.fn(), exists: io.exists, lstat: io.lstat,
  readDir: io.readDir, remove: io.remove }));
vi.mock('../../../src/services/fileService', () => ({ getBaseDir: io.getBaseDir, joinPath: (...parts: string[]) => parts.join('/'), isTauriEnv: () => true }));
vi.mock('../../../src/services/indexedDb/nativeArchiveHistoryCommit', () => ({ assertNativeArchiveHistoryCommitted: io.verifyHistory, commitNativeArchiveHistory: io.commitHistory }));
vi.mock('../../../src/services/projectTransfer/projectModelArchiveNativePort', async (original) => ({
  ...await original<typeof import('../../../src/services/projectTransfer/projectModelArchiveNativePort')>(),
  createBoundProjectModelArchiveImportPort: () => ({
  captureImportSource: io.captureImportSource, publishMedia: io.publishMedia, verifyMediaPublication: io.verifyMedia,
}) }));
vi.mock('../../../src/services/indexedDb/nativeProjectRepository', async (original) => ({
  ...await original<typeof import('../../../src/services/indexedDb/nativeProjectRepository')>(),
  advanceNativeProjectImport: io.advanceImport, commitNativeProjectImport: io.commitImport, prepareNativeProjectImport: io.prepareImport,
  readNativeProjectContent: io.readProject, readNativeProjectImport: io.readImport, readNativeProjectUpdate: io.readUpdate,
}));
vi.mock('../../../src/services/projectTransfer/projectImportService', () => ({
  withPreparedProjectImportRead: (_session: unknown, read: () => Promise<unknown>) => read(),
}));
vi.mock('../../../src/services/projectStore/legacyNativeUpgrade', () => ({
  upgradeImportedProjectToFolder: io.upgrade, upgradeLegacyNativeProjectToFolder: vi.fn(async () => true),
}));
vi.mock('../../../src/services/projectTransfer/projectArchiveSerialization', () => ({
  serializeProjectArchiveEntries: async (entries: Array<{ path: string; value: unknown }>) =>
    entries.map(({ path, value }) => ({ path, content: JSON.stringify(value) })),
}));

import { cleanupFinalizedNativeProjectImportSources, importNativeProjectArchiveFromSession, listPendingNativeProjectImports, resumeNativeProjectImport } from '../../../src/services/projectTransfer/nativeProjectImportService';
import { NativeProjectImportPausedError, publishNativeProjectImportAssets } from '../../../src/services/projectTransfer/nativeProjectImportTransfer';
import { withStagedNativeUpdateSource } from '../../../src/services/nativeProjectUpdateMedia';
import { openNativeProjectDatabase, transact, TRANSFER } from '../../../src/services/indexedDb/nativeProjectRepository';

const operationId = '11111111-1111-4111-8111-111111111111';
const anotherOperationId = '33333333-3333-4333-8333-333333333333';
const projectId = 'p2-22222222-2222-4222-8222-222222222222';
const base = '/data', root = '/data/已导入作品';
const sourceRef = `native-import-${operationId}`, stage = `${base}/${sourceRef}`;
const sha256 = 'a'.repeat(64);
const sourceFile = { path: 'images/frame.png', bytes: 12, sha256 };

function importJournal(phase: NativeProjectImportJournal['phase'] = 'finalized'): NativeProjectImportJournal {
  return { id: operationId, operationId, projectId, targetProjectId: projectId, mode: 'import-new', phase,
    kind: 'project-model-import', schemaVersion: 1, sessionId: 'native-project', generation: 1,
    expected: null, next: { project: { id: projectId, name: '已导入作品' } },
    sequence: 4, committedToken: operationId, mediaPublicationRef: `media_v1_${operationId}`,
    media: [sourceFile], history: [], sourceRef,
    sourceFiles: [{ archivePath: `assets/${sourceFile.path}`, bytes: sourceFile.bytes, sha256 }],
  } as unknown as NativeProjectImportJournal;
}

const entry = (name: string, kind: 'folder' | 'file' | 'link') => ({ name, isDirectory: kind === 'folder', isFile: kind === 'file',
  isSymlink: kind === 'link', size: kind === 'file' ? sourceFile.bytes : 0, mtime: new Date(1) });
let stageEntries: Map<string, ReturnType<typeof entry>>;

beforeEach(() => {
  vi.resetAllMocks();
  stageEntries = new Map([[base, entry('data', 'folder')], [root, entry('已导入作品', 'folder')],
    [stage, entry(sourceRef, 'folder')], [`${stage}/images`, entry('images', 'folder')], [`${stage}/${sourceFile.path}`, entry('frame.png', 'file')],
    [`${root}/正式素材.png`, entry('正式素材.png', 'file')]]);
  io.getBaseDir.mockResolvedValue(base);
  io.exists.mockImplementation(async (path: string) => stageEntries.has(path));
  io.lstat.mockImplementation(async (path: string) => {
    const found = stageEntries.get(path);
    if (!found) throw new Error('路径不存在');
    return found;
  });
  io.readDir.mockImplementation(async (path: string) => [...stageEntries.entries()]
    .filter(([candidate]) => candidate.slice(0, candidate.lastIndexOf('/')) === path).map(([, found]) => found));
  io.remove.mockImplementation(async (path: string) => {
    if ([...stageEntries.keys()].some((candidate) => candidate.startsWith(`${path}/`))) throw new Error('目录非空');
    stageEntries.delete(path);
  });
  io.invoke.mockImplementation(async (command: string) => command === 'resolve_native_project_media_root' ? root : [sourceFile]);
  io.readProject.mockResolvedValue({ project: { id: projectId } });
  io.readImport.mockResolvedValue(importJournal());
  io.advanceImport.mockResolvedValue(importJournal());
});

describe('原新建导入耐久续接', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('没有现有作品或预览仍能列出提交前与待收尾操作，只返回自己的摘要', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    const wrongProjectId = 'p2-44444444-4444-4444-8444-444444444444';
    const database = (await openNativeProjectDatabase(true, {}))!;
    const add = (tx: IDBTransaction, id: string, value: Record<string, unknown>) => new Promise<void>((accept, reject) => {
      const request = tx.objectStore(TRANSFER).add({ ...value, id, operationId: id });
      request.onsuccess = () => accept(); request.onerror = () => reject(request.error);
    });
    try {
      await transact(database, 'readwrite', {}, (tx) => Promise.all([
        add(tx, operationId, { ...importJournal('media_publishing'), updatedAt: 1 }),
        add(tx, anotherOperationId, { ...importJournal('db_committed'), updatedAt: 2, sourceRef: undefined,
          committedToken: anotherOperationId, mediaPublicationRef: `media_v1_${anotherOperationId}` }),
        add(tx, 'settled', { ...importJournal(), updatedAt: 3 }),
        add(tx, 'update', { ...importJournal('prepared'), mode: 'update-existing', updatedAt: 4 }),
        add(tx, 'invalid', { ...importJournal('prepared'), targetProjectId: wrongProjectId, updatedAt: 5 }),
      ]), [TRANSFER]);
    } finally { database.close(); }
    await expect(listPendingNativeProjectImports()).resolves.toEqual([
      { operationId: anotherOperationId, projectId, projectName: '已导入作品', phase: 'db_committed', updatedAt: 2 },
      { operationId, projectId, projectName: '已导入作品', phase: 'media_publishing', updatedAt: 1 },
    ]);
  });

  it('同一导入跨入口复用在途原回执，待收尾无暂存也不发布或新建', async () => {
    const committed = { ...importJournal('db_committed'), sourceRef: undefined };
    io.readImport.mockResolvedValue(committed);
    io.advanceImport.mockResolvedValue({ ...committed, phase: 'finalized' });
    const first = resumeNativeProjectImport(operationId);
    const repeated = resumeNativeProjectImport(operationId);
    expect(repeated).toBe(first);
    await expect(Promise.all([first, repeated])).resolves.toMatchObject([{ projectId }, { projectId }]);
    expect(io.readImport).toHaveBeenCalledExactlyOnceWith(operationId);
    expect(io.advanceImport).toHaveBeenCalledExactlyOnceWith(operationId, 4, 'finalized');
    expect(io.invoke).not.toHaveBeenCalled();
    expect(io.verifyMedia).not.toHaveBeenCalled();
  });

  it('未提交操作不能冒用另一操作的隔离来源', async () => {
    io.readImport.mockResolvedValue({ ...importJournal('media_publishing'), sourceRef: `native-import-${anotherOperationId}` });
    await expect(resumeNativeProjectImport(operationId)).rejects.toThrow('隔离来源缺失或身份不符');
    expect(io.invoke).not.toHaveBeenCalled();
    expect(io.advanceImport).not.toHaveBeenCalled();
  });

  it('本次发布通过核验后提交，提交前只核验一次目的素材', async () => {
    const publishing = importJournal('media_publishing'), reference = `media_v1_${operationId}`;
    const published = { ...importJournal('media_ready'), sequence: 5 };
    const committed = { ...published, sequence: 6, phase: 'db_committed' };
    io.readImport.mockResolvedValue(publishing);
    io.publishMedia.mockImplementation(async (operation: NativeProjectImportJournal) => {
      await io.verifyMedia(operation, reference);
      return reference;
    });
    io.advanceImport.mockResolvedValueOnce(published).mockResolvedValueOnce({ ...committed, phase: 'finalized', sourceRef: undefined });
    io.commitImport.mockResolvedValue(committed);

    await expect(resumeNativeProjectImport(operationId)).resolves.toMatchObject({ projectId });
    expect(io.publishMedia).toHaveBeenCalledExactlyOnceWith(publishing);
    expect(io.verifyMedia).toHaveBeenCalledExactlyOnceWith(publishing, reference);
    expect(io.advanceImport.mock.calls).toEqual([[operationId, 4, 'media_ready', reference], [operationId, 6, 'finalized']]);
    expect(io.commitHistory).toHaveBeenCalledExactlyOnceWith(published);
    expect(io.commitImport).toHaveBeenCalledExactlyOnceWith(operationId, 5);
  });

  it('发布回执丢失后继续原 journal，保留来源和文件清单，只提交一次', async () => {
    const publishing = importJournal('media_publishing'), reference = `media_v1_${operationId}`;
    const ready = { ...publishing, phase: 'media_ready' as const, sequence: 5 };
    const committed = { ...ready, phase: 'db_committed' as const, sequence: 6 };
    const finalized = { ...committed, phase: 'finalized' as const, sequence: 7, sourceRef: undefined };
    io.readImport.mockResolvedValueOnce(publishing).mockResolvedValueOnce(structuredClone(publishing)).mockResolvedValueOnce(finalized);
    io.publishMedia.mockRejectedValueOnce(new Error('发布回执丢失')).mockResolvedValueOnce(reference);
    io.advanceImport.mockResolvedValueOnce(ready).mockResolvedValueOnce(finalized);
    io.commitImport.mockResolvedValueOnce(committed);

    await expect(resumeNativeProjectImport(operationId)).rejects.toThrow('发布回执丢失');
    expect(io.advanceImport).not.toHaveBeenCalled();
    expect(io.commitHistory).not.toHaveBeenCalled();
    expect(io.commitImport).not.toHaveBeenCalled();

    const result = await resumeNativeProjectImport(operationId);
    expect(result).toMatchObject({ projectId, assetCount: 1 });
    await expect(resumeNativeProjectImport(operationId)).resolves.toEqual(result);
    expect(io.publishMedia.mock.calls).toEqual([[publishing], [publishing]]);
    expect(io.advanceImport.mock.calls).toEqual([[operationId, 4, 'media_ready', reference], [operationId, 6, 'finalized']]);
    expect(io.commitHistory).toHaveBeenCalledExactlyOnceWith(ready);
    expect(io.commitImport).toHaveBeenCalledExactlyOnceWith(operationId, 5);
  });

  it('发布后取消时保留原操作，停止推进日志和提交', async () => {
    const controller = new AbortController();
    io.readImport.mockResolvedValue(importJournal('media_publishing'));
    io.publishMedia.mockImplementation(async () => {
      controller.abort();
      return `media_v1_${operationId}`;
    });

    await expect(resumeNativeProjectImport(operationId, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(io.advanceImport).not.toHaveBeenCalled();
    expect(io.commitHistory).not.toHaveBeenCalled();
    expect(io.commitImport).not.toHaveBeenCalled();
  });

  it('同一发布操作的下一次传输使用新的取消标识', async () => {
    const controller = new AbortController(), report = vi.fn();
    let rejectPublish!: (reason: unknown) => void;
    io.invoke.mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectPublish = reject; }));
    io.invoke.mockResolvedValue(undefined);
    const args = { operationId, stagingDir: '/preview', projectDir: base, assets: [] };

    const first = publishNativeProjectImportAssets(args, { signal: controller.signal, onNativeProgress: report });
    const firstTaskId = io.invoke.mock.calls[0][1].transferId;
    controller.abort();
    rejectPublish('项目导入已取消');
    await expect(first).rejects.toBe(controller.signal.reason);
    expect(io.invoke).toHaveBeenNthCalledWith(2, 'cancel_file_transfer', { taskId: firstTaskId });
    expect(report.mock.calls).toEqual([[{ phase: 'publish', taskId: firstTaskId }], [{ phase: 'idle' }]]);

    await publishNativeProjectImportAssets(args, { onNativeProgress: report });
    const retry = io.invoke.mock.calls[2][1];
    expect(retry.operationId).toBe(operationId);
    expect(retry.transferId).not.toBe(firstTaskId);
  });

  it('历史提交开始后完成原导入，迟到的取消不留下半套提交', async () => {
    const controller = new AbortController();
    const published = importJournal('media_ready');
    io.readImport.mockResolvedValue(published);
    io.commitHistory.mockImplementation(async () => { controller.abort(); });
    io.commitImport.mockResolvedValue({ ...published, sequence: 5, phase: 'db_committed' });
    io.advanceImport.mockResolvedValue({ ...published, phase: 'finalized', sourceRef: undefined });

    await expect(resumeNativeProjectImport(operationId, controller.signal)).resolves.toMatchObject({ projectId });
    expect(io.commitImport).toHaveBeenCalledExactlyOnceWith(operationId, 4);
  });

  it('原素材已发布时只用耐久操作完成验证与提交', async () => {
    const published = importJournal('media_ready');
    io.readImport.mockResolvedValue(published);
    io.commitImport.mockResolvedValue({ ...published, sequence: 5, phase: 'db_committed' });
    io.advanceImport.mockResolvedValue({ ...published, phase: 'finalized', sourceRef: undefined });
    await expect(resumeNativeProjectImport(operationId)).resolves.toMatchObject({ projectId });
    expect(io.verifyMedia).toHaveBeenCalledExactlyOnceWith(published, `media_v1_${operationId}`);
    expect(io.commitHistory).toHaveBeenCalledExactlyOnceWith(published);
    expect(io.commitImport).toHaveBeenCalledExactlyOnceWith(operationId, 4);
    expect(io.advanceImport).toHaveBeenCalledExactlyOnceWith(operationId, 5, 'finalized');
    expect(io.invoke).not.toHaveBeenCalled();
  });
});

describe('目录项目归档导入', () => {
  const canvasId = 'c2-44444444-4444-4444-8444-444444444444';
  const registration = { projectId, storageFormat: 'folder-v1', kind: 'standalone', origin: 'external' };
  const selected = (phase: NativeProjectImportJournal['phase'] = 'prepared', kind = 'standalone') => ({
    ...importJournal(phase), targetParentSelected: true,
    next: { project: { id: projectId, name: '指定位置', kind, storageBindings: [] }, canvases: [{ id: canvasId, projectId, episodeId: null }] },
  });

  beforeEach(() => {
    vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke: io.invoke } });
    io.readImport.mockResolvedValue(selected());
    io.advanceImport.mockRejectedValue(new Error('已到媒体阶段'));
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['picker', { candidateId: 'selected-grant' }],
    ['Windows', { droppedPath: 'D:\\作品 集\\场景 [一]' }],
    ['UNC', { droppedPath: '\\\\studio\\共享\\场景 [一]' }],
    ['macOS', { droppedPath: '/Volumes/外置 盘/场景 [一]' }],
    ['Linux', { droppedPath: '/home/test/Case Sensitive/场景 [一]' }],
  ] as const)('AC-1/9 %s 预建与重试复用归档画布，原样传递选择且不保存路径或凭据', async (_platform, targetParentCandidate) => {
    const name = process.env.MEDIA_TEST_NONCE || '归档预建';
    const business: ProjectArchiveBusinessV4 = {
      project: { id: 'P', name, kind: 'standalone', standaloneCanvasId: 'C', storageRoots: [{ id: 'R', role: 'shared' }] },
      episodes: [], canvases: [{ id: 'C', projectId: 'P', episodeId: null, storageRootRef: 'R', revisionScope: 'global',
        nodes: [], edges: [], groups: [] }], contents: { project: { projectId: 'P', data: {} }, episodes: [] },
    };
    const head = await createProjectExchangeRevisionV2(buildProjectExchangeSnapshotV2(business, 'lineage', [], []));
    const exchange = await buildProjectExchangeBundleV2({ packageId: 'package', head });
    const packed = await serializeProjectArchiveV4({ ...business, exchange: { ...exchange, files: [] } }, { packageId: 'package', exportedAt: 1 }, []);
    const nativeSource = await readProjectArchiveV4(Object.fromEntries(packed.map(e => [e.path, e.content])), []);
    const session = { nativeSource, directory: '/preview', disposed: false } as PreparedProjectImport;
    const options = { targetParentCandidate, appendChat: false, appendMemories: false };
    io.captureImportSource.mockResolvedValue({});
    io.prepareImport.mockImplementation(async input => {
      const row = { ...importJournal('prepared'), ...input, id: input.operationId, projectId: input.targetProjectId };
      io.readImport.mockResolvedValue(row);
      return row;
    });
    io.invoke.mockImplementation(async command => {
      if (command === 'project_store_list') return [];
      throw new Error('创建前中断');
    });
    await expect(importNativeProjectArchiveFromSession(session, options)).rejects.toThrow('创建前中断');
    await expect(importNativeProjectArchiveFromSession(session, { ...options, targetParentCandidate: undefined })).rejects.toThrow('冻结选项');
    const controller = new AbortController();
    controller.abort();
    const aborted = importNativeProjectArchiveFromSession(session, { ...options, signal: controller.signal });
    await expect(aborted).rejects.toBeInstanceOf(NativeProjectImportPausedError);
    await expect(aborted).rejects.toMatchObject({ operationId: io.prepareImport.mock.calls[0][0].operationId });
    await expect(importNativeProjectArchiveFromSession(session, options)).rejects.toThrow('创建前中断');
    expect(io.prepareImport).toHaveBeenCalledTimes(1);
    const input = io.prepareImport.mock.calls[0][0];
    expect(input.targetParentSelected).toBe(true);
    expect(JSON.stringify(input)).not.toMatch(/selected-grant|场景 \[一\]|\/preview/);
    const creates = io.invoke.mock.calls.filter(([command]) => command === 'project_store_create');
    expect(creates).toHaveLength(2);
    for (const [, args] of creates) expect(args.input).toEqual({ name, kind: 'standalone', materializing: true,
      projectId: input.targetProjectId, canvasId: input.next.canvases[0].id, parentCandidate: options.targetParentCandidate });
    console.info('ARCHIVE_IMPORT_CANVAS', name, input.targetProjectId, input.next.canvases[0].id);
  });

  it.each(['standalone', 'series'])('AC-1 重启后用户续接未登记的 %s 时重新选择位置', async kind => {
    io.readImport.mockResolvedValue(selected('prepared', kind));
    io.invoke.mockImplementation(async command => {
      if (command === 'project_store_list') return [];
      if (command === 'project_store_pick_directory') return { candidateId: 'new-grant' };
      if (command === 'project_store_create') return { entry: { ...registration, kind }, initialCanvasId: kind === 'standalone' ? canvasId : undefined };
      return root;
    });
    await expect(resumeNativeProjectImport(operationId)).rejects.toThrow('已到媒体阶段');
    const create = io.invoke.mock.calls.find(([command]) => command === 'project_store_create');
    expect(create?.[1].input).toEqual({ name: '指定位置', kind, projectId, materializing: true, parentCandidate: { candidateId: 'new-grant' },
      ...(kind === 'standalone' ? { canvasId } : {}) });
    expect(io.invoke.mock.calls.map(([command]) => command)).toContain('claim_native_project_media_root');
  });

  it('AC-2 取消重新选择不会切到默认目录或推进日志', async () => {
    io.invoke.mockImplementation(async command => command === 'project_store_list' ? [] : null);
    await expect(resumeNativeProjectImport(operationId)).rejects.toThrow('取消');
    expect(io.invoke.mock.calls.map(([cmd]) => cmd)).toEqual(['project_store_list', 'project_store_pick_directory']);
    expect(io.advanceImport).not.toHaveBeenCalled();
  });

  it('AC-2 预建回执丢失后只复用既有登记', async () => {
    io.invoke.mockImplementation(async command => command === 'project_store_list' ? [registration] : root);
    await expect(resumeNativeProjectImport(operationId)).rejects.toThrow('已到媒体阶段');
    expect(io.invoke.mock.calls.map(([cmd]) => cmd)).toEqual(['project_store_list', 'claim_native_project_media_root']);
  });

  it.each([{ origin: 'managed' }, { kind: 'series' }, { storageFormat: 'legacy' }])('AC-2 不接管冲突登记 %o', async mismatch => {
    io.invoke.mockResolvedValue([{ ...registration, ...mismatch }]);
    await expect(resumeNativeProjectImport(operationId)).rejects.toThrow('登记');
    expect(io.advanceImport).not.toHaveBeenCalled();
    expect(io.invoke.mock.calls.map(([cmd]) => cmd)).toEqual(['project_store_list']);
  });

  it.each(['media_publishing', 'media_ready'] as const)('AC-2 %s 登记丢失时不重新创建或发布', async phase => {
    io.readImport.mockResolvedValue(selected(phase));
    io.invoke.mockResolvedValue([]);
    await expect(resumeNativeProjectImport(operationId)).rejects.toThrow('登记');
    expect(io.invoke.mock.calls.map(([cmd]) => cmd)).toEqual(['project_store_list']);
    expect(io.publishMedia).not.toHaveBeenCalled();
    expect(io.commitImport).not.toHaveBeenCalled();
  });

  it.each([true, false])('AC-3 SQLite 落盘失败保留原提交，续接成功才收尾且不重投，自选=%s', async custom => {
    const row = custom ? selected('db_committed') : importJournal('db_committed');
    const finalized = { ...row, phase: 'finalized', sourceRef: undefined };
    io.readImport.mockResolvedValue(row);
    io.advanceImport.mockResolvedValue(finalized);
    io.upgrade.mockRejectedValueOnce(new Error('落盘失败')).mockResolvedValueOnce(undefined);
    await expect(resumeNativeProjectImport(operationId)).rejects.toThrow('落盘失败');
    // 重启扫描只回收 finalized。兼容没有目录选择标记的旧 db_committed。
    await cleanupFinalizedNativeProjectImportSources();
    expect(io.readImport).toHaveBeenCalledTimes(2);
    expect(io.upgrade).toHaveBeenCalledTimes(1);
    expect(io.advanceImport).not.toHaveBeenCalled();
    expect(io.remove).not.toHaveBeenCalled();
    await expect(resumeNativeProjectImport(operationId)).resolves.toMatchObject({ projectId });
    io.readImport.mockResolvedValue(finalized);
    await expect(resumeNativeProjectImport(operationId)).resolves.toMatchObject({ projectId });
    expect(io.upgrade.mock.calls).toEqual([[row], [row]]);
    expect(io.advanceImport).toHaveBeenCalledExactlyOnceWith(operationId, row.sequence, 'finalized');
    expect(io.publishMedia).not.toHaveBeenCalled();
    expect(io.commitHistory).not.toHaveBeenCalled();
    expect(io.commitImport).not.toHaveBeenCalled();
  });

  it('AC-3 提交回执不符在升级之前拒绝', async () => {
    io.readImport.mockResolvedValue({ ...selected('db_committed'), committedToken: anotherOperationId });
    await expect(resumeNativeProjectImport(operationId)).rejects.toThrow('回执');
    expect(io.upgrade).not.toHaveBeenCalled();
    expect(io.advanceImport).not.toHaveBeenCalled();
  });
});

describe('未登记的更新与恢复来源', () => {
  const updateSource = { assets: [sourceFile] } as ValidatedProjectArchiveV4;
  const updateSourceRef = `archive-assets/native-update-${operationId}`;
  const updateStage = `${base}/${updateSourceRef}`;
  const backup = `${base}/native-project-backup-${operationId}.aicanvas`;
  const seedStage = () => {
    stageEntries.set(`${base}/archive-assets`, entry('archive-assets', 'folder'));
    stageEntries.set(updateStage, entry(`native-update-${operationId}`, 'folder'));
    stageEntries.set(`${updateStage}/images`, entry('images', 'folder'));
    stageEntries.set(`${updateStage}/${sourceFile.path}`, entry('frame.png', 'file'));
  };
  const run = (mode: 'update-existing' | 'restore-content', use: () => Promise<void>) =>
    withStagedNativeUpdateSource(updateSource, '/preview', { projectId, operationId, mode }, use);

  beforeEach(() => {
    stageEntries.set(backup, entry('备份.aicanvas', 'file'));
    io.readUpdate.mockResolvedValue(null);
    io.captureImportSource.mockResolvedValue({ sourceRef: updateSourceRef, sourceFiles: [] });
    io.invoke.mockImplementation(async (command: string) => {
      if (command === 'publish_project_import_assets') { seedStage(); return; }
      return [sourceFile];
    });
  });

  it.each(['update-existing', 'restore-content'] as const)('登记确认失败后只释放本次独占来源（%s）', async (mode) => {
    const original = new Error('已有待结算的传输操作');
    await expect(run(mode, async () => { throw original; })).rejects.toBe(original);
    expect(io.readUpdate).toHaveBeenCalledExactlyOnceWith(operationId);
    expect(io.remove.mock.calls).toEqual([[`${updateStage}/${sourceFile.path}`], [`${updateStage}/images`], [updateStage]]);
    expect(stageEntries.has(backup)).toBe(true);
  });

  it.each(['预期', '实际'])('%s清单出现重复路径时拒绝登记更新', async (side) => {
    seedStage();
    const unique = [sourceFile, { ...sourceFile, path: 'images/second.png' }], duplicate = [sourceFile, sourceFile];
    const incoming = { ...updateSource, assets: side === '预期' ? duplicate : unique };
    io.invoke.mockResolvedValue(side === '实际' ? duplicate : unique);
    const apply = vi.fn();
    await expect(withStagedNativeUpdateSource(incoming, '/preview', { projectId, operationId, mode: 'update-existing' }, apply))
      .rejects.toThrow('更新来源素材变化');
    expect(apply).not.toHaveBeenCalled();
  });

  it.each(['已登记', '登记未知', '原目录已存在', '发布回执丢失'])('保留仍可能被原操作使用的来源（%s）', async (state) => {
    if (state === '已登记') io.readUpdate.mockResolvedValue({ ...importJournal('prepared'), mode: 'update-existing' });
    if (state === '登记未知') io.readUpdate.mockRejectedValue(new Error('数据库读回失败'));
    if (state === '原目录已存在') seedStage();
    if (state === '发布回执丢失') io.invoke.mockImplementation(async (command: string) => {
      if (command === 'publish_project_import_assets') { seedStage(); throw new Error('发布回执丢失'); }
      return [sourceFile];
    });
    await expect(run('update-existing', async () => { throw new Error('普通登记响应失败'); })).rejects.toThrow(
      state === '已登记' ? '原操作' : state === '登记未知' ? '更新结果未知' : '普通登记响应失败');
    expect(io.remove).not.toHaveBeenCalled();
    expect(stageEntries.has(`${updateStage}/${sourceFile.path}`)).toBe(true);
    expect(stageEntries.has(backup)).toBe(true);
  });

  it('同一次预览重试先补完中断清理，再发布完整来源', async () => {
    io.remove.mockImplementationOnce(async (path: string) => { stageEntries.delete(path); })
      .mockRejectedValueOnce(new Error('目录被短暂占用'));
    await expect(run('update-existing', async () => { throw new Error('暂未登记'); })).rejects.toThrow('暂未登记');
    expect(stageEntries.has(updateStage)).toBe(true);
    expect(stageEntries.has(`${updateStage}/${sourceFile.path}`)).toBe(false);

    await expect(run('update-existing', async () => {
      expect(stageEntries.has(`${updateStage}/${sourceFile.path}`)).toBe(true);
    })).resolves.toBeUndefined();
    expect(io.invoke.mock.calls.filter(([command]) => command === 'publish_project_import_assets')).toHaveLength(2);
    expect(stageEntries.has(backup)).toBe(true);
  });
});

describe('新项目导入暂存清理', () => {
  it('提交并完成收尾后只删除自己的文件和空目录，重试结果一致', async () => {
    io.readImport.mockResolvedValueOnce(importJournal('db_committed'));
    await expect(resumeNativeProjectImport(operationId)).resolves.toMatchObject({ projectId });
    expect(io.advanceImport).toHaveBeenCalledWith(operationId, 4, 'finalized');
    await cleanupFinalizedNativeProjectImportSources();
    await cleanupFinalizedNativeProjectImportSources();

    expect(io.verifyHistory).toHaveBeenCalledTimes(1);
    expect(io.verifyMedia).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ phase: 'finalized' }), `media_v1_${operationId}`);
    expect(io.remove.mock.calls).toEqual([[`${stage}/${sourceFile.path}`], [`${stage}/images`], [stage]]);
    expect(stageEntries.has(`${root}/正式素材.png`)).toBe(true);
  });

  it.each(['未最终完成', '找不到操作', '暂存与操作不符', '正式项目缺失', '正式素材缺失', '历史回执缺失', '暂存文件已变化', '有未知文件', '包含链接'])(
    '保留不具备清理证据的暂存（%s）', async (problem) => {
      if (problem === '未最终完成') io.readImport.mockResolvedValue(importJournal('media_ready'));
      if (problem === '找不到操作') io.readImport.mockResolvedValue(null);
      if (problem === '暂存与操作不符') io.readImport.mockResolvedValue({ ...importJournal(), sourceRef: `native-import-${projectId.slice(3)}` });
      if (problem === '正式项目缺失') io.readProject.mockResolvedValue(null);
      if (problem === '正式素材缺失') io.verifyMedia.mockRejectedValue(new Error('无法核对'));
      if (problem === '历史回执缺失') io.verifyHistory.mockRejectedValue(new Error('无法核对'));
      if (problem === '暂存文件已变化') io.invoke.mockImplementation(async (command: string) => command === 'resolve_native_project_media_root'
        ? root : [{ ...sourceFile, sha256: 'b'.repeat(64) }]);
      if (problem === '有未知文件') stageEntries.set(`${stage}/未登记.png`, entry('未登记.png', 'file'));
      if (problem === '包含链接') stageEntries.set(`${stage}/images`, entry('images', 'link'));
      await cleanupFinalizedNativeProjectImportSources();
      expect(io.remove).not.toHaveBeenCalled();
      expect(stageEntries.has(`${stage}/${sourceFile.path}`)).toBe(true);
    });

  it('空项目核对正式项目后清理无素材暂存', async () => {
    io.readImport.mockResolvedValue({ ...importJournal(), media: [], sourceFiles: [] });
    stageEntries.delete(`${stage}/${sourceFile.path}`);
    stageEntries.delete(`${stage}/images`);
    await cleanupFinalizedNativeProjectImportSources();
    expect(io.readProject).toHaveBeenCalledExactlyOnceWith(projectId);
    expect(io.invoke).toHaveBeenCalledExactlyOnceWith('resolve_native_project_media_root', { projectId });
    expect(io.remove).toHaveBeenCalledExactlyOnceWith(stage);
  });

  it('摘要核对后更换父目录时仍保留文件', async () => {
    io.invoke.mockImplementation(async (command: string) => {
      if (command === 'resolve_native_project_media_root') return root;
      stageEntries.set(`${stage}/images`, entry('images', 'link'));
      return [sourceFile];
    });
    await cleanupFinalizedNativeProjectImportSources();
    expect(io.remove).not.toHaveBeenCalled();
  });

  it('摘要核对后替换为同样大小的文件时保留该暂存', async () => {
    io.invoke.mockImplementation(async (command: string) => {
      if (command === 'resolve_native_project_media_root') return root;
      stageEntries.set(`${stage}/${sourceFile.path}`, { ...entry('frame.png', 'file'), mtime: new Date(2) });
      return [sourceFile];
    });
    await cleanupFinalizedNativeProjectImportSources();
    expect(io.remove).not.toHaveBeenCalled();
  });

  it.each([
    ['update-existing', 'imports'],
    ['restore-content', 'imports'],
    ['update-existing', 'archive-assets'],
    ['restore-content', 'archive-assets'],
  ])('启动补清理已最终完成的 %s 归档来源 %s', async (mode, folder) => {
    const sourceRef = `${folder}/native-update-${operationId}`, updateStage = `${base}/${sourceRef}`;
    stageEntries.set(`${base}/${folder}`, entry(folder, 'folder'));
    stageEntries.set(updateStage, entry(`native-update-${operationId}`, 'folder'));
    stageEntries.set(`${updateStage}/images`, entry('images', 'folder'));
    stageEntries.set(`${updateStage}/${sourceFile.path}`, entry('frame.png', 'file'));
    io.readImport.mockResolvedValue(null);
    io.readUpdate.mockResolvedValueOnce({ ...importJournal(), mode, sourceRef, phase: 'media_ready' });
    await cleanupFinalizedNativeProjectImportSources();
    expect(io.remove).not.toHaveBeenCalled();
    io.readUpdate.mockResolvedValueOnce({ ...importJournal(), mode, sourceRef });
    await cleanupFinalizedNativeProjectImportSources();
    expect(io.verifyHistory).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ mode, phase: 'finalized' }));
    expect(io.remove.mock.calls).toEqual([[`${updateStage}/${sourceFile.path}`], [`${updateStage}/images`], [updateStage]]);
    expect(stageEntries.has(`${root}/正式素材.png`)).toBe(true);
  });

  it('清理中断后允许补删已核对的空目录', async () => {
    io.remove.mockImplementationOnce(async (path: string) => { stageEntries.delete(path); })
      .mockRejectedValueOnce(new Error('目录被占用'));
    await cleanupFinalizedNativeProjectImportSources();
    expect(stageEntries.has(`${stage}/images`)).toBe(true);
    expect(stageEntries.has(`${stage}/${sourceFile.path}`)).toBe(false);

    await cleanupFinalizedNativeProjectImportSources();
    expect(io.remove.mock.calls.slice(2)).toEqual([[`${stage}/images`], [stage]]);
    expect(stageEntries.has(stage)).toBe(false);
  });
});
