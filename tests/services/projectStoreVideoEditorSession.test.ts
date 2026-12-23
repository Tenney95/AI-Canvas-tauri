import { beforeEach, expect, it, vi } from 'vitest';
import type { CanvasContext } from '../../src/types/project';
import type { ProjectCommitBatch } from '../../src/services/projectStore/types';
import { folderBindVideoEditorSession, folderRevokeVideoEditorSession, folderWriteVideoEditorProject } from '../../src/services/projectStore/folderDomainRepository';

const ipc = vi.hoisted(() => ({ read: vi.fn(), commit: vi.fn(), overview: vi.fn() }));
vi.mock('../../src/services/projectStore/client', () => ({ projectStoreRead: ipc.read, projectStoreCommit: ipc.commit }));
vi.mock('../../src/services/projectStore/folderProjectRepository', () => ({ readFolderProjectOverview: ipc.overview }));
const context: CanvasContext = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, projectId: 'p2-test', projectEpoch: 1,
  canvasId: 'c2-test', episodeId: null, canvasEpoch: 1, canvasRevision: 0, runtimeEpoch: 'runtime' };
const record = { id: 'c2-test::node', nodeId: 'node', projectId: 'c2-test', name: '剪辑', tracks: [], schemaVersion: 1, createdAt: 1, updatedAt: 2 };
const lease = (sessionId: string) => ({ kind: 'video-editor-lease-v1', ownerProjectId: context.projectId,
  canvasId: context.canvasId, runtimeEpoch: context.runtimeEpoch, sessionId });
let revision: number;
let session: ReturnType<typeof lease> | undefined;
let stored: string | undefined;
let beforeCommit: (() => void) | undefined;

beforeEach(() => {
  revision = 1;
  session = lease('first');
  stored = undefined;
  beforeCommit = undefined;
  ipc.overview.mockImplementation(async () => ({
    meta: { projectId: context.projectId, epoch: 1, changeRevision: revision },
    project: { id: context.projectId, epoch: 1 },
    canvases: [{ id: context.canvasId, episodeId: null, epoch: 1 }],
  }));
  ipc.read.mockImplementation(async (_id, query) => {
    if (query.op === 'meta') return { projectId: context.projectId, epoch: 1, changeRevision: revision };
    if (query.op === 'exchangeQuery') return session ? [session] : [];
    if (query.op === 'videoEditorProjects') return [];
    throw new Error(query.op);
  });
  ipc.commit.mockImplementation(async (_id, batch: ProjectCommitBatch) => {
    const intercept = beforeCommit;
    beforeCommit = undefined;
    intercept?.();
    if (batch.expectedChangeRevision !== undefined && batch.expectedChangeRevision !== revision) {
      throw Object.assign(new Error('revision conflict'), { code: 'versionConflict' });
    }
    for (const op of batch.operations) {
      if (op.op === 'putExchangeRecord') session = JSON.parse(op.payloadJson);
      if (op.op === 'deleteExchangeRecord') session = undefined;
      if (op.op === 'putVideoEditorProject') stored = op.payloadJson;
    }
    if (batch.bumpChangeRevision) revision++;
  });
});

it('绑定和撤销均推进版本，当前会话仍可保存', async () => {
  await folderBindVideoEditorSession(context, 'second');
  expect(revision).toBe(2);
  await folderWriteVideoEditorProject(record, context, null, 'second');
  expect(JSON.parse(stored!)).toEqual(record);
  await folderRevokeVideoEditorSession(context.projectId, context.canvasId, 'second');
  expect(session).toBeUndefined();
  expect(revision).toBe(4);
});

it('旧窗口撤销不能删除读后才建立的新租约', async () => {
  beforeCommit = () => { session = lease('second'); revision++; };
  await folderRevokeVideoEditorSession(context.projectId, context.canvasId, 'first');
  expect(session).toEqual(lease('second'));
});

it('校验窗口后租约立即过期，也不能把旧快照写入工程', async () => {
  ipc.read.mockImplementationOnce(async () => {
    session = lease('second');
    revision++;
    return [lease('first')];
  });
  await expect(folderWriteVideoEditorProject(record, context, null, 'first')).rejects.toThrow();
  expect(stored).toBeUndefined();
});
