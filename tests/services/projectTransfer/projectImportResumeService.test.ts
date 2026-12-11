/** 原操作恢复只读冻结材料；不执行测试，供用户验收。 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LegacyProjectImportOperation, ProjectImportCommit } from '../../../src/services/indexedDb/projectImportRepository';
import { resumeProjectImportOperation, verifyPreparedProjectImportMedia } from '../../../src/services/projectTransfer/projectImportResumeService';

const mocks = vi.hoisted(() => ({ read: vi.fn(), advance: vi.fn(), commit: vi.fn(), records: vi.fn(), invoke: vi.fn(),
  exists: vi.fn(), ensure: vi.fn(), source: vi.fn(), register: vi.fn(), notify: vi.fn(), remove: vi.fn(), sourceDigests: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@tauri-apps/plugin-fs', () => ({ exists: mocks.exists }));
vi.mock('../../../src/services/indexedDb/schema', () => ({ openDB: async () => ({}) }));
vi.mock('../../../src/services/indexedDb/legacyProjectWriteGuard', () => ({ assertLegacyProjectWritesAllowed: async () => undefined }));
vi.mock('../../../src/services/indexedDb/projectImportRepository', () => ({ readProjectImportOperation: mocks.read,
  advanceProjectImportOperation: mocks.advance, commitProjectImport: mocks.commit, readProjectImportScope: mocks.records,
  digestProjectImportSourceRecords: mocks.sourceDigests }));
vi.mock('../../../src/services/fileService', () => ({ ensureProjectDataDir: mocks.ensure, getProjectDataDir: mocks.source,
  registerProjectFolder: mocks.register, registerProjectFolders: mocks.register, notifyProjectDiskChanged: mocks.notify,
  deleteProjectDataDir: mocks.remove, joinPath: (...parts: string[]) => parts.join('/') }));

const owner = { id: 'owner', name: '首次作品', dataFolder: 'owner-folder', nodes: [], edges: [], groups: [], createdAt: 1, updatedAt: 1 };
const asset = { path: 'imports/original/file/a.txt', bytes: 4, sha256: 'a'.repeat(64) };
let operation: LegacyProjectImportOperation;
beforeEach(() => {
  Object.values(mocks).forEach((mock) => mock.mockReset());
  const commit: ProjectImportCommit = { operationId: 'original', expectedRecords: [], records: [owner], expectedState: null,
    state: null, revisions: [], ancestors: [], history: [], label: '首次冻结' };
  const { expectedRecords: _expectedRecords, ...frozenCommit } = commit;
  operation = { id: 'project-import-operation:original', operationId: 'original', ownerId: owner.id,
    stagingProjectId: 'preview', stagingFolder: 'preview-folder', phase: 'media_ready', sequence: 1, createdAt: 1,
    prepared: { version: 1, commit: frozenCommit, sourceRecordDigests: [], commitDigest: 'b'.repeat(64), media: { mode: 'publish', targetFolder: owner.dataFolder,
      assets: [{ path: 'a.txt', destinationPath: 'file/a.txt', bytes: asset.bytes, sha256: asset.sha256 }], required: [asset], verified: true } } };
  mocks.read.mockImplementation(async () => structuredClone(operation));
  mocks.advance.mockImplementation(async (_id: string, phase: LegacyProjectImportOperation['phase']) => { operation.phase = phase; });
  mocks.commit.mockImplementation(async () => { operation.phase = 'db_committed'; });
  mocks.records.mockResolvedValue([{ ...owner, name: '数据库当前正文' }]);
  mocks.ensure.mockResolvedValue('/projects/owner-folder'); mocks.source.mockResolvedValue('/projects/preview-folder');
  mocks.exists.mockResolvedValue(true); mocks.invoke.mockResolvedValue([asset]);
  mocks.sourceDigests.mockResolvedValue([]);
});

describe('旧模型原操作恢复', () => {
  it('相同预期路径只读一次，实测清单中的重复项不能替代缺失文件', async () => {
    await verifyPreparedProjectImportMedia('/project', [asset, { ...asset }]);
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith('inspect_project_archive_assets',
      { assetsDir: '/project', selectedPaths: [asset.path] });
    mocks.invoke.mockResolvedValue([asset, asset]);
    await expect(verifyPreparedProjectImportMedia('/project', [asset, { ...asset, path: 'other.txt' }])).rejects.toThrow('媒体缺失');
  });
  it('从启动页发起的恢复在事务提交前再次核对编辑状态', async () => {
    let active = false;
    const assertCurrent = () => { if (active) throw new Error('画布已打开'); };
    mocks.commit.mockImplementation(async (input: ProjectImportCommit) => {
      active = true; input.assertCurrent?.();
      operation.phase = 'db_committed';
    });
    await expect(resumeProjectImportOperation(operation.operationId, { assertCurrent })).rejects.toThrow('画布已打开');
    expect(operation.phase).toBe('media_ready');
    expect(mocks.advance).not.toHaveBeenCalled();
  });
  it('只有prepared登记且没有冻结材料时明确拒绝，不重新解包或猜测可重投', async () => {
    delete operation.prepared; operation.phase = 'prepared';
    await expect(resumeProjectImportOperation(operation.operationId)).rejects.toThrow('尚未冻结');
    expect(mocks.invoke).not.toHaveBeenCalled(); expect(mocks.commit).not.toHaveBeenCalled(); expect(mocks.remove).not.toHaveBeenCalled();
  });
  it('media_ready仍核对原字节，文件被改后不提交冻结业务稿', async () => {
    mocks.invoke.mockResolvedValue([{ ...asset, sha256: 'c'.repeat(64) }]);
    await expect(resumeProjectImportOperation(operation.operationId)).rejects.toThrow('摘要变化');
    expect(mocks.commit).not.toHaveBeenCalled(); expect(mocks.remove).not.toHaveBeenCalled();
  });
  it('旧作品改名后续办，在登记或创建冻结目录前就停止', async () => {
    operation.phase = 'media_publishing';
    operation.prepared!.sourceRecordDigests = [{ id: owner.id, sha256: '1'.repeat(64) }];
    mocks.records.mockResolvedValue([{ ...owner, name: '改名后', dataFolder: 'new-folder' }]);
    mocks.sourceDigests.mockResolvedValue([{ id: owner.id, sha256: '2'.repeat(64) }]);
    await expect(resumeProjectImportOperation(operation.operationId)).rejects.toThrow('CAS源已变化');
    expect(mocks.register).not.toHaveBeenCalled();
    expect(mocks.ensure).not.toHaveBeenCalled();
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(mocks.advance).not.toHaveBeenCalled();
  });
  it('核验文件时本机正文发生变化，提交前重新读回并停止', async () => {
    const frozen = [{ id: owner.id, sha256: '1'.repeat(64) }];
    operation.prepared!.sourceRecordDigests = frozen;
    mocks.sourceDigests.mockResolvedValueOnce(frozen).mockResolvedValue([{ id: owner.id, sha256: '2'.repeat(64) }]);
    await expect(resumeProjectImportOperation(operation.operationId)).rejects.toThrow('CAS源已变化');
    expect(mocks.invoke).toHaveBeenCalledWith('inspect_project_archive_assets', expect.anything());
    expect(mocks.commit).not.toHaveBeenCalled();
  });
  it('发布ACK丢失后只校验已有原目录，按第一次ID提交且投影当前DB记录', async () => {
    operation.phase = 'media_publishing';
    const result = await resumeProjectImportOperation(operation.operationId);
    expect(mocks.invoke.mock.calls.every(([command]) => command === 'inspect_project_archive_assets')).toBe(true);
    expect(mocks.commit).toHaveBeenCalledExactlyOnceWith({ ...operation.prepared!.commit, expectedRecords: [], signal: undefined });
    expect(result.records[0].name).toBe('数据库当前正文');
    expect(operation.phase).toBe('finalized'); expect(mocks.remove).not.toHaveBeenCalled();
  });
  it('首次原目录不存在时才发布；ACK失败后再次恢复不再发布、不生成新operation', async () => {
    operation.phase = 'media_publishing'; let published = false;
    const currentAsset = { ...asset, path: 'archive-assets/original/file/a.txt' };
    operation.prepared!.media.required = [currentAsset];
    mocks.exists.mockImplementation(async (path: string) => path.endsWith('/archive-assets/original') ? published : true);
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'publish_project_import_assets') { published = true; throw new Error('原发布ACK丢失'); }
      return [currentAsset];
    });
    await expect(resumeProjectImportOperation(operation.operationId)).rejects.toThrow('ACK丢失');
    await resumeProjectImportOperation(operation.operationId);
    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'publish_project_import_assets')).toHaveLength(1);
    expect(mocks.commit).toHaveBeenCalledOnce(); expect(mocks.remove).not.toHaveBeenCalled();
  });
  it('历史发布目录尚未写入时保留原材料，继续操作不会创建 imports', async () => {
    operation.phase = 'media_publishing';
    mocks.exists.mockImplementation(async (path: string) => !path.endsWith('/imports/original'));
    await expect(resumeProjectImportOperation(operation.operationId)).rejects.toThrow('请重新预览');
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(mocks.commit).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
  });
  it('原marker已提交时只重读当前数据库，不重放旧next或复制媒体', async () => {
    operation.phase = 'db_committed';
    expect((await resumeProjectImportOperation(operation.operationId)).records[0].name).toBe('数据库当前正文');
    expect(mocks.invoke).not.toHaveBeenCalled(); expect(mocks.commit).not.toHaveBeenCalled(); expect(mocks.ensure).not.toHaveBeenCalled();
  });
  it('同operation并发恢复共用原Promise，锁内重新读取phase，只提交一次', async () => {
    const first = resumeProjectImportOperation(operation.operationId), second = resumeProjectImportOperation(operation.operationId);
    expect(second).toBe(first);
    await Promise.all([first, second]);
    expect(mocks.commit).toHaveBeenCalledOnce();
    expect(mocks.read.mock.calls.length).toBeGreaterThan(1);
    expect(operation.phase).toBe('finalized');
  });
  it('取得编辑器锁前另一调用已完成时，锁内读取finalized而不再推进prepared或发布', async () => {
    let reads = 0;
    mocks.read.mockImplementation(async () => ({ ...structuredClone(operation), phase: ++reads === 1 ? 'prepared' : 'finalized' }));
    await resumeProjectImportOperation(operation.operationId);
    expect(mocks.advance).not.toHaveBeenCalled(); expect(mocks.invoke).not.toHaveBeenCalled(); expect(mocks.commit).not.toHaveBeenCalled();
  });
});
