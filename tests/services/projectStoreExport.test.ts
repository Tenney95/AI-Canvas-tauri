/** 目录项目通过真实 IPC 编解码进入隔离的模拟工程库，旧项目只使用 fake IndexedDB。 */
import { webcrypto } from 'node:crypto';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { message, save } from '@tauri-apps/plugin-dialog';
import { exists } from '@tauri-apps/plugin-fs';
import {
  abandonNativeProjectExport, advanceNativeProjectExport, createNativeProject, listNativeProjectPendingTransfers,
  prepareNativeProjectExport, readNativeProjectCapture, readNativeProjectExport, type NativeProjectExportJournal,
} from '../../src/services/indexedDb/nativeProjectRepository';
import { prepareProjectModelArchiveCapture } from '../../src/services/projectTransfer/projectModelArchiveService';
import { captureNativeProjectArchive, exportNativeProjectArchive, settleNativeProjectArchiveExport } from '../../src/services/projectTransfer/nativeProjectArchiveService';
import type { ProjectArchiveJsonEntry } from '../../src/services/projectTransfer/projectArchiveSerialization';
import { forgetFolderRegistryEntry, getActiveFolderProjectId, refreshFolderRegistryCache, setActiveFolderProjectId } from '../../src/services/projectStore/registryCache';
import type { ProjectCommitBatch, ProjectReadQuery } from '../../src/services/projectStore/types';
import type { ProjectModelTransferCapture, ProjectModelTransferExchange } from '../../src/types/projectModelTransfer';

vi.mock('@tauri-apps/plugin-dialog', async (original) => ({
  ...await original<typeof import('@tauri-apps/plugin-dialog')>(), save: vi.fn(), message: vi.fn(),
}));
vi.mock('@tauri-apps/plugin-fs', async (original) => ({
  ...await original<typeof import('@tauri-apps/plugin-fs')>(), exists: vi.fn(),
}));
vi.mock('../../src/services/projectTransfer/projectArchiveSerialization', () => ({
  serializeProjectArchiveEntries: async (entries: ProjectArchiveJsonEntry[]) => entries.map(({ path, value }) => ({
    path, content: JSON.stringify(value),
  })),
}));

const projectId = 'p2-11111111-1111-4111-8111-111111111111';
const other = 'p2-33333333-3333-4333-8333-333333333333';
const receipt = { outputRef: 'opaque-output', packageDigest: 'b'.repeat(64) };
const nonce = (process.env.MEDIA_TEST_NONCE ?? 'EXPORT-1').replaceAll('_', '-');
let factory: IDBFactory;
beforeEach(() => {
  factory = new IDBFactory();
  vi.stubGlobal('crypto', webcrypto);
  vi.stubGlobal('indexedDB', factory);
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
});
afterEach(() => { setActiveFolderProjectId(null); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function fixture(migrated = false, conflict?: { overwriteToken: string; attempts: Array<Record<string, unknown>> }) {
  const root = await createNativeProject({ name: '原作品', kind: 'series', projectId }, { factory: migrated ? factory : new IDBFactory() });
  const meta = { projectId, epoch: root.project.epoch, changeRevision: 17, ...(migrated ? { migratedFromIdbAt: 1 } : {}) };
  const rows = new Map<string, { key: string; category: string; payload: NativeProjectExportJournal }>();
  let exchange: ProjectModelTransferExchange | null = null;
  let publishedOperation: string | undefined;
  const history: Record<'retiredIds' | 'chatConversations' | 'chatMessages' | 'projectMemories' | 'outputHistory', object[]> = {
    retiredIds: [], chatConversations: [], chatMessages: [], projectMemories: [], outputHistory: [],
  };
  const invoke = vi.fn(async (command: string, input: Record<string, unknown> | Uint8Array) => {
    if (command === 'project_store_list') return [projectId, other].map((id) => ({ projectId: id, storageFormat: 'folder-v1' }));
    if (input instanceof Uint8Array) {
      const req = JSON.parse(new TextDecoder().decode(input)) as {
        projectId: string; binary: boolean; query: ProjectReadQuery; batch: ProjectCommitBatch; exportJournal?: boolean;
      };
      expect(req.projectId).toBe(projectId);
      if (command === 'project_store_read') {
        const query = req.query;
        const read = () => {
          switch (query.op) {
            case 'meta': return meta;
            case 'projectOverview': case 'fullCapture': return { ...root, meta };
            case 'retiredIds': case 'chatConversations': case 'chatMessages':
            case 'projectMemories': case 'outputHistory': return history[query.op];
            case 'videoEditorProjects': case 'projectAssets': return [];
            case 'exchangeQuery': return query.recordKey === projectId && exchange ? [{ projectId, exchange }] : [];
            case 'projectKv': return [...rows.values()].filter((row) => (!query.key || row.key === query.key)
              && (!query.prefix || row.key.startsWith(query.prefix)) && (!query.category || row.category === query.category));
            default: throw new Error('unexpected query ' + query.op);
          }
        };
        return req.binary ? new TextEncoder().encode(JSON.stringify(read())).buffer : structuredClone(read());
      }
      if (command === 'project_store_commit') {
        expect(req.exportJournal).toBe(true);
        const [op] = req.batch.operations;
        if (op.op !== 'putProjectKv' || req.batch.operations.length !== 1) throw new Error('unexpected batch');
        const row: NativeProjectExportJournal = JSON.parse(op.payloadJson);
        expect(op.key).toBe('native-export-v1:' + projectId + ':' + row.operationId);
        if (row.phase === 'prepared') expect(req.batch.requireNoPendingTransfer).toBe(true);
        if (req.batch.expectedChangeRevision !== undefined && req.batch.expectedChangeRevision !== meta.changeRevision) {
          throw new Error('project-version-conflict');
        }
        rows.set(op.key, { key: op.key, category: op.category, payload: row });
        if (row.phase === 'registered') {
          exchange = { ...row.exchange, published: [...row.exchange.published, { operationId: row.operationId,
            outputRef: row.outputRef!, packageDigest: row.packageDigest!, head: row.head }] };
        }
        return { projectId, projectEpoch: meta.epoch, changeRevision: meta.changeRevision };
      }
    } else {
      if (command === 'resolve_native_project_media_root') return '/data/原作品';
      if (command === 'inspect_project_archive_assets') return [];
      if (command === 'pack_project_archive' && input.inspectOutput && conflict) {
        return { suggestedName: nonce + ' (1).aicanvas', overwriteToken: conflict.overwriteToken };
      }
      if (command === 'pack_project_archive' && typeof input.operationId === 'string') {
        if (conflict && conflict.attempts.push(input) === 1) throw new Error('project-archive-output-occupied');
        publishedOperation = input.operationId;
        if (conflict) return { operationId: publishedOperation, publicationRef: receipt.outputRef, archiveSha256: receipt.packageDigest };
        throw new Error('发布回执丢失');
      }
      if (command === 'verify_project_archive_publication' && publishedOperation && input.operationId === publishedOperation) {
        return { status: 'published', publicationRef: receipt.outputRef, archiveSha256: receipt.packageDigest };
      }
    }
    throw new Error('unexpected ' + command);
  });
  vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke } });
  await refreshFolderRegistryCache();
  const capture: ProjectModelTransferCapture = { schemaVersion: 1, generation: 1, sessionId: 'native-project', sessionRevision: 0,
    sourceToken: 'a'.repeat(64), includesHistory: true, aggregate: { ...root, previews: [], bindings: [] }, exchange: null, history: [], historyBindings: [] };
  const prepared = await prepareProjectModelArchiveCapture(capture, []);
  const input = { operationId: nonce, projectId, expectedChangeRevision: meta.changeRevision, sourceToken: capture.sourceToken,
    expectedExchange: null, exchange: prepared.exchange, includesHistory: true };
  return { input, invoke, meta, rows, history, get exchange() { return exchange; } };
}

describe('AC-8 目录项目导出', () => {
  it('打包时被抢占后释放旧操作，重新选择覆盖只向新操作传递目标凭据', async () => {
    const outputPath = '/output/' + nonce + '.aicanvas';
    const overwriteToken = 'd'.repeat(64);
    const attempts: Array<Record<string, unknown>> = [];
    const db = await fixture(false, { attempts, overwriteToken });
    vi.mocked(save).mockResolvedValueOnce(outputPath);
    vi.mocked(exists).mockImplementation(async (path) => path === '/data/原作品');
    vi.mocked(message).mockResolvedValueOnce('覆盖');

    await expect(exportNativeProjectArchive(projectId)).resolves.toMatchObject({ filePath: outputPath });
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).not.toHaveProperty('overwriteToken');
    expect(attempts[1]).toMatchObject({ outputPath, overwriteToken });
    expect(attempts[1].operationId).not.toBe(attempts[0].operationId);
    expect(db.exchange?.published).toEqual([expect.objectContaining({ operationId: attempts[1].operationId })]);
    expect(JSON.stringify([...db.rows.values()])).not.toContain(overwriteToken);
    expect(await listNativeProjectPendingTransfers(projectId)).toEqual([]);
  });

  it('非活动项目发布回执丢失后，仅按原操作继续核验并登记一次', async () => {
    const db = await fixture();
    setActiveFolderProjectId(other);
    vi.mocked(save).mockResolvedValue('/output/原作品.aicanvas');
    vi.mocked(exists).mockImplementation(async (path) => path === '/data/原作品');
    await expect(exportNativeProjectArchive(projectId)).rejects.toThrow('发布回执丢失');
    const [pending] = await listNativeProjectPendingTransfers(projectId);
    expect(pending).toMatchObject({ kind: 'export', phase: 'packing' });
    await expect(exportNativeProjectArchive(projectId)).rejects.toThrow('待处理');
    await settleNativeProjectArchiveExport(projectId, pending.operationId, 'continue');
    await settleNativeProjectArchiveExport(projectId, pending.operationId, 'continue');
    expect(db.invoke.mock.calls.filter(([command]) => command === 'pack_project_archive')).toHaveLength(1);
    expect(db.invoke.mock.calls.filter(([command]) => command === 'verify_project_archive_publication')).toHaveLength(1);
    expect(getActiveFolderProjectId()).toBe(other);
    expect(db.exchange?.published).toEqual([expect.objectContaining({ operationId: pending.operationId, ...receipt })]);
    expect(await listNativeProjectPendingTransfers(projectId)).toEqual([]);
  });

  it('活动项目只走目录账本，项目变化后保留原回执并按序号结束登记', async () => {
    const db = await fixture();
    setActiveFolderProjectId(projectId);
    const id = db.input.operationId;
    await prepareNativeProjectExport(db.input);
    await expect(prepareNativeProjectExport({ ...db.input, operationId: 'second' })).rejects.toThrow('待处理');
    await advanceNativeProjectExport(id, 0, 'packing', undefined, { projectId });
    db.meta.changeRevision++;
    await advanceNativeProjectExport(id, 1, 'published', receipt, { projectId });
    await expect(advanceNativeProjectExport(id, 2, 'registered', receipt, { projectId })).rejects.toThrow('project-version-conflict');
    expect(await readNativeProjectExport(id, { projectId })).toMatchObject({ phase: 'published', ...receipt });
    expect(db.exchange).toBeNull();
    await expect(abandonNativeProjectExport(projectId, id, 1)).rejects.toThrow('export-journal-conflict');
    await abandonNativeProjectExport(projectId, id, 2);
    expect(await readNativeProjectExport(id, { projectId })).toMatchObject({ phase: 'aborted', ...receipt });
    expect(await readNativeProjectExport(id, { factory })).toBeNull();
    console.info('EXPORT_LEDGER', [...db.rows.values()][0].payload.operationId, [...db.rows.values()][0].payload.phase);
  });

  it('从目录捕获会话、记忆和墓碑画布历史，遇到跨项目消息拒绝打包', async () => {
    const { history } = await fixture();
    const retired = 'c2-22222222-2222-4222-8222-222222222222';
    history.retiredIds.push({ id: retired, kind: 'canvas' });
    history.chatConversations.push({ id: 'a', projectId }, { id: 'deleted', projectId, deletedAt: 23 });
    history.chatMessages.push({ id: 'b', projectId, conversationId: 'a', sequence: 1 });
    history.projectMemories.push({ id: 'c', projectId });
    history.outputHistory.push({ id: 'd', projectId: retired, timestamp: 100 });
    const captured = await captureNativeProjectArchive(projectId);
    expect(captured.value.history.map((row) => [row.kind, row.value.id])).toEqual([
      ['conversation', 'a'], ['message', 'b'], ['memory', 'c'], ['output', 'd'],
    ]);
    history.chatMessages.push({ id: 'cross', projectId: other, conversationId: 'a', sequence: 2 });
    await expect(captureNativeProjectArchive(projectId)).rejects.toThrow('会话消息归属');
  });

  it('原位升级后继续核对旧发布，不重发、不写回旧库交换记录', async () => {
    const db = await fixture(true);
    forgetFolderRegistryEntry(projectId);
    vi.mocked(save).mockResolvedValue('/output/原作品.aicanvas');
    vi.mocked(exists).mockImplementation(async (path) => path === '/data/原作品');
    await expect(exportNativeProjectArchive(projectId)).rejects.toThrow('发布回执丢失');
    expect(db.rows.size).toBe(0);
    const [pending] = await listNativeProjectPendingTransfers(projectId, { factory });
    await refreshFolderRegistryCache();
    await settleNativeProjectArchiveExport(projectId, pending.operationId, 'continue');
    expect(db.invoke.mock.calls.filter(([command]) => command === 'pack_project_archive')).toHaveLength(1);
    expect(db.exchange?.published).toEqual([expect.objectContaining({ operationId: pending.operationId, ...receipt })]);
    expect(await listNativeProjectPendingTransfers(projectId)).toEqual([]);
    expect(await readNativeProjectExport(pending.operationId, { factory })).toMatchObject({ phase: 'packing' });
    expect((await readNativeProjectCapture(projectId, { factory }))?.exchange).toBeNull();
  });

  it('升级后旧导出阻止重复发布，目录内结束后不再显示，原库保持原样', async () => {
    const db = await fixture(true);
    const id = db.input.operationId;
    await prepareNativeProjectExport({ ...db.input, expectedChangeRevision: 0 }, { factory });
    await advanceNativeProjectExport(id, 0, 'packing', undefined, { factory });
    expect(await listNativeProjectPendingTransfers(projectId)).toEqual([expect.objectContaining({ phase: 'packing', operationId: id })]);
    await expect(prepareNativeProjectExport({ ...db.input, operationId: 'another' })).rejects.toThrow('待处理');
    await abandonNativeProjectExport(projectId, id, 1);
    expect(await listNativeProjectPendingTransfers(projectId)).toEqual([]);
    expect(await readNativeProjectExport(id, { factory })).toMatchObject({ phase: 'packing' });
    expect(await readNativeProjectExport(id, { projectId })).toMatchObject({ phase: 'aborted' });
    expect((await readNativeProjectCapture(projectId, { factory }))?.exchange).toBeNull();
    await prepareNativeProjectExport({ ...db.input, operationId: 'another' });
  });
});
