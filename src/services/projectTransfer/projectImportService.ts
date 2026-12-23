/** v4 项目包预览与更新会话编排。会话仅驻留内存，任何预览都不写已有项目。 */
import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import * as files from '../fileService';
import type {
  ProjectArchiveManifest,
  ProjectMergeChange,
  ProjectMergePlan,
} from './projectTransferTypes';
import type { ValidatedProjectArchiveV4 } from '../../types/projectArchiveV4';
import type { ArchiveAssetDigest } from './projectExchangeDomain';
import type { NativeProjectImportTransfer } from './nativeProjectImportTransfer';

export interface PreparedProjectImport {
  id: string;
  stagingProjectId: string;
  stagingFolder: string;
  archivePath: string;
  directory: string;
  manifest: ProjectArchiveManifest;
  assets: ArchiveAssetDigest[];
  disposed: boolean;
  /** 已校验的 v4 项目归档来源。 */
  nativeSource: ValidatedProjectArchiveV4;
}

export interface ProjectImportPreview {
  sessionId: string;
  targetId: string;
  plan: ProjectMergePlan;
  baseStatus: string;
  nativeUpdate: import('../nativeProjectUpdateService').NativeProjectUpdatePreview;
}

/** V2 差异只投影显示字段；应用时仍使用原始 V2 计划。 */
export function nativeImportPreview(
  sessionId: string,
  targetId: string,
  nativeUpdate: import('../nativeProjectUpdateService').NativeProjectUpdatePreview,
): ProjectImportPreview {
  const changes: ProjectMergeChange[] = nativeUpdate.plan.changes.map((change) => ({
    ...change,
    kind: change.kind === 'episode' || change.kind === 'canvas' ? 'project' as const : change.kind,
    label: change.entityKey,
  }));
  return {
    sessionId,
    targetId,
    plan: {
      changes,
      alreadyApplied: nativeUpdate.alreadyApplied,
    },
    baseStatus: 'found',
    nativeUpdate,
  };
}

export interface ProjectImportOptions extends NativeProjectImportTransfer {
  appendChat: boolean;
  appendMemories: boolean;
  independent?: boolean;
  /** 新建导入时用户显式指定的存放父目录；缺省时落入全局默认保存根目录。 */
  targetParentCandidate?: import('../projectStore/types').CandidateInput;
  onTransfer?: (operationId: string) => void;
}

const sessions = new Map<string, PreparedProjectImport>();
const cleanedSessions = new WeakSet<PreparedProjectImport>();
const sessionCleanups = new WeakMap<PreparedProjectImport, Promise<void>>();
const sessionReaders = new WeakMap<PreparedProjectImport, Set<Promise<void>>>();

function requireSession(session: PreparedProjectImport) {
  if (session.disposed || sessions.get(session.id) !== session) {
    throw new Error('项目包预览已关闭，请重新选择');
  }
}

/** 读取预览暂存期间禁止清理；关闭先撤销会话，待现有读取退出后再清理。 */
export async function withPreparedProjectImportRead<T>(
  session: PreparedProjectImport,
  work: () => Promise<T>,
): Promise<T> {
  requireSession(session);
  const readers = sessionReaders.get(session) ?? new Set<Promise<void>>();
  sessionReaders.set(session, readers);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  readers.add(pending);
  try {
    return await work();
  } finally {
    readers.delete(pending);
    if (!readers.size && sessionReaders.get(session) === readers) sessionReaders.delete(session);
    release();
  }
}

export async function closePreparedProjectImport(session: PreparedProjectImport): Promise<void> {
  if (cleanedSessions.has(session)) return;
  session.disposed = true;
  sessions.delete(session.id);
  await Promise.all([...(sessionReaders.get(session) ?? [])]);
  let pending = sessionCleanups.get(session);
  if (!pending) {
    pending = files.deleteProjectDataDir(session.stagingProjectId, { throwOnError: true })
      .then(() => { cleanedSessions.add(session); });
    sessionCleanups.set(session, pending);
  }
  try {
    await pending;
  } finally {
    if (sessionCleanups.get(session) === pending) sessionCleanups.delete(session);
  }
}

export async function prepareProjectImport(): Promise<PreparedProjectImport | null> {
  if (!files.isTauriEnv()) throw new Error('项目导入仅在桌面版可用');
  const archivePath = await open({
    multiple: false,
    title: '选择项目包',
    filters: [{ name: 'AI Canvas 项目包', extensions: ['aicanvas'] }],
  });
  if (typeof archivePath !== 'string' || !archivePath) return null;
  return prepareProjectImportSource({ archivePath });
}

export function prepareDroppedProjectImport(archivePath: string): Promise<PreparedProjectImport> {
  return prepareProjectImportSource({ archivePath });
}

export function prepareNovelWriterProjectImport(requestId: string): Promise<PreparedProjectImport> {
  return prepareProjectImportSource({ requestId });
}

async function prepareProjectImportSource(
  input: { archivePath: string } | { requestId: string },
): Promise<PreparedProjectImport> {
  const stagingProjectId = crypto.randomUUID();
  const stagingFolder = files.buildProjectFolderName('导入预览', stagingProjectId);
  files.registerProjectFolder(stagingProjectId, stagingFolder);
  try {
    const directory = await files.ensureProjectDataDir(stagingProjectId);
    if (!directory) throw new Error('无法准备导入目录');
    type UnpackedArchive = { texts: Record<string, string>; assets: ArchiveAssetDigest[] };
    const unpacked = 'requestId' in input
      ? await invoke<UnpackedArchive>('novelwriter_sync_unpack', { requestId: input.requestId, assetsDir: directory })
      : await invoke<UnpackedArchive>('unpack_project_archive', { archivePath: input.archivePath, assetsDir: directory });
    const manifest = JSON.parse(unpacked.texts['manifest.json'] ?? 'null') as ProjectArchiveManifest | null;
    if (manifest?.formatVersion !== 4) {
      throw new Error(
        'requestId' in input
          ? '请选择 NovelWriter 导出的 v4 项目包。'
          : '该归档为 v0.11.0 之前的旧版项目包，当前版本不再支持导入',
      );
    }
    const nativeSource = await (await import('./projectModelArchiveService'))
      .readProjectModelArchive(unpacked.texts, unpacked.assets);
    if (!nativeSource) throw new Error('项目包校验失败');
    const session: PreparedProjectImport = {
      id: crypto.randomUUID(),
      stagingProjectId,
      stagingFolder,
      archivePath: 'archivePath' in input ? input.archivePath : '',
      directory,
      manifest: nativeSource.manifest,
      assets: nativeSource.assets,
      nativeSource,
      disposed: false,
    };
    sessions.set(session.id, session);
    return session;
  } catch (error) {
    await files.deleteProjectDataDir(stagingProjectId, { throwOnError: true }).catch(() => undefined);
    throw error;
  }
}

/** v4 对比视图以结构字段为主，暂不直接加载未发布包内媒体 URL。 */
export function projectImportMediaPreview(
  _session: PreparedProjectImport,
  _preview: ProjectImportPreview,
  _side: 'local' | 'incoming',
  _value: unknown,
): { url: string; kind: string } | null {
  return null;
}
