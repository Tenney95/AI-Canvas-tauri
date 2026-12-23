/** 导出只登记项目自己的发布回执。原位升级保留的旧操作，在第一次续接时绑定到该作品的 SQLite 日志。 */
import type { ProjectRecord } from '../../types/project';
import {
  ROOTS, TRANSFER, TRANSFER_BY_PROJECT_PHASE, fail, isNativeProjectId, openNativeProjectDatabase,
  request, transact, type NativeProjectOptions,
} from '../indexedDb/nativeProject/projectRepository';
import type { NativeProjectExportJournal, NativeProjectPendingTransfer } from '../indexedDb/nativeProject/transferRepository';
import { projectStoreCommit, projectStoreRead } from './client';
import type { FolderProjectOverview } from './folderProjectRepository';
import { inFlightUpgrades } from './mediaMigration';
import { ensureFolderRegistryLoaded, isFolderStoreEnabled, isRegisteredFolderProject } from './registryCache';
import type { ProjectMetaSnapshot } from './types';

type Journal = NativeProjectExportJournal & { legacyStorageRootRef?: string };
type KvRow = { key: string; category: string; payload: Journal };
type Pending = Extract<NativeProjectPendingTransfer, { kind: 'export' }>;
const pendingCategory = 'native-export-pending', terminalCategory = 'native-export-terminal';
const prefix = (owner: string) => `native-export-v1:${owner}:`;
const isPending = (phase: Journal['phase']): phase is Pending['phase'] =>
  phase === 'prepared' || phase === 'packing' || phase === 'published';

export async function usesFolderExports(owner: string | undefined, options: NativeProjectOptions = {}) {
  if (owner !== undefined && !isNativeProjectId(owner)) return fail('invalid-identity');
  if (!owner || options.factory || !isFolderStoreEnabled()) return false;
  await inFlightUpgrades.get(owner);
  await ensureFolderRegistryLoaded();
  options.signal?.throwIfAborted();
  return isRegisteredFolderProject(owner);
}

function validate(owner: string, row: Journal, operationId: string) {
  if (!row || row.kind !== 'project-model-export' || row.projectId !== owner || row.targetProjectId !== owner
    || row.id !== operationId || row.operationId !== operationId || !/^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(operationId)
    || !Number.isSafeInteger(row.sequence) || !Number.isSafeInteger(row.updatedAt)
    || (!isPending(row.phase) && row.phase !== 'registered' && row.phase !== 'aborted')) return fail('invalid-export');
  return row;
}

function unpack(owner: string, row: KvRow, operationId: string) {
  const journal = validate(owner, row.payload, operationId);
  if (row.key !== prefix(owner) + operationId
    || row.category !== (isPending(journal.phase) ? pendingCategory : terminalCategory)) return fail('invalid-export');
  return journal;
}

async function readStored(owner: string, operationId: string) {
  const [row] = await projectStoreRead<KvRow[]>(owner, { op: 'projectKv', key: prefix(owner) + operationId });
  return row ? unpack(owner, row, operationId) : null;
}

/** 清理快照自行合并旧库。目录终态仍须覆盖同一操作的旧待办，并保留本机文件绑定。 */
export async function readFolderExportReferences(owner: string): Promise<NativeProjectExportJournal[]> {
  const scope = prefix(owner);
  const rows = await projectStoreRead<KvRow[]>(owner, { op: 'projectKv', prefix: scope });
  return rows.filter(row => row.key.startsWith(scope)).map(row => unpack(owner, row, row.payload?.operationId));
}

/** 目录项目不向旧库写入。只有已升级、原作品及根引用一致时才读取其未结项，已接续的行以目录库为准。 */
async function legacyPending(owner: string, options: NativeProjectOptions, operationId?: string): Promise<Journal[]> {
  const meta = await projectStoreRead<ProjectMetaSnapshot>(owner, { op: 'meta' });
  if (meta.projectId !== owner) return fail('invalid-identity');
  if (!meta.migratedFromIdbAt) return [];
  const database = await openNativeProjectDatabase(false, options);
  if (!database) return [];
  let legacy: { root?: ProjectRecord; rows: Journal[] };
  try {
    legacy = await transact(database, 'readonly', options, async (tx) => {
      const root = await request(tx.objectStore(ROOTS).get(owner)) as ProjectRecord | undefined;
      const index = tx.objectStore(TRANSFER).index(TRANSFER_BY_PROJECT_PHASE);
      const rows = await Promise.all(['prepared', 'packing', 'published'].map((phase) =>
        request(index.getAll([owner, 'project-model-export', phase])) as Promise<Journal[]>));
      return { root, rows: rows.flat().filter((row) => !operationId || row.operationId === operationId) };
    }, [ROOTS, TRANSFER]);
  } finally { database.close(); }
  if (!legacy.rows.length || legacy.root?.id !== owner) return [];
  const overview = await projectStoreRead<FolderProjectOverview>(owner, { op: 'projectOverview' });
  if (overview.project?.id !== owner || overview.meta.projectId !== owner
    || overview.project.storageRootRef !== legacy.root.storageRootRef) return [];
  // 两套仓储的修订号互不相通。仅转换外层 CAS 基线，续接仍须核验原文件、原 sourceToken 和 exchange。
  return legacy.rows.map((row) => ({ ...validate(owner, row, row.operationId),
    expectedChangeRevision: overview.meta.changeRevision, legacyStorageRootRef: overview.project!.storageRootRef }));
}

export async function listFolderExports(owner: string, options: NativeProjectOptions = {}): Promise<Pending[]> {
  const rows = await projectStoreRead<KvRow[]>(owner, { op: 'projectKv', category: pendingCategory, prefix: prefix(owner) });
  const journals = rows.map((row) => unpack(owner, row, row.payload?.operationId));
  for (const row of await legacyPending(owner, options)) {
    if (!await readStored(owner, row.operationId)) journals.push(row);
  }
  return journals.map(({ operationId, phase, updatedAt }) => {
    if (!isPending(phase)) return fail('invalid-export');
    return { kind: 'export', operationId, phase, updatedAt };
  });
}

export async function assertFolderExportAvailable(owner: string, options: NativeProjectOptions = {}) {
  const [pending] = await listFolderExports(owner, options);
  if (pending) throw new Error(`已有待处理的导出操作 ${pending.operationId}，请先核对或结束原操作`);
}

export async function readFolderExport(owner: string, operationId: string, options: NativeProjectOptions, adopt = false) {
  const stored = await readStored(owner, operationId);
  if (stored) return stored;
  const [legacy] = await legacyPending(owner, options, operationId);
  if (!legacy) return null;
  if (adopt) await writeFolderExport(legacy, options, true);
  return legacy;
}

export async function writeFolderExport(journal: Journal, options: NativeProjectOptions, adopt = false) {
  const { projectId: owner, operationId, phase } = journal;
  const preparing = phase === 'prepared' && !adopt;
  if (preparing) await assertFolderExportAvailable(owner, options);
  options.signal?.throwIfAborted();
  // 源版本变更不能吞掉已写入磁盘的回执。只有新发起、开始打包、正式登记才依赖捕获的源版本。
  const compare = !adopt && (preparing || phase === 'packing' || phase === 'registered');
  const result = await projectStoreCommit(owner, {
    ...(compare ? { expectedChangeRevision: journal.expectedChangeRevision } : {}),
    requireNoPendingTransfer: preparing || (!adopt && phase === 'packing'),
    operations: [{ op: 'putProjectKv', key: prefix(owner) + operationId,
      category: isPending(phase) ? pendingCategory : terminalCategory, payloadJson: JSON.stringify(journal) }],
  }, { exportJournal: true });
  if (result.projectId !== owner || (compare && result.changeRevision !== journal.expectedChangeRevision)) return fail('project-version-conflict');
  return journal;
}
