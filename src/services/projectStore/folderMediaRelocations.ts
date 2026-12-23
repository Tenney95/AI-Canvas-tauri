/** 资产移动日志按作品投递。项目内所有画布和消费凭据共享一次带版本条件的提交。 */
import type { CanvasDocument } from '../../types/project';
import type { VideoEditorProjectRecord } from '../../types/videoEditor';
import { splitNativeSubrootRelativePath } from '../../utils/projectAssetMention';
import {
  acknowledgeFolderRelocations, pendingFolderRelocations, relocateMediaReferences, type MediaRelocation,
} from '../indexedDb/mediaRelocations';
import { computeCanvasGraphPatch } from './canvasDiff';
import { validateNativeVideoEditorRecord } from '../videoEditorRecordValidation';
import { projectStoreCommit, projectStoreRead } from './client';
import type { FolderProjectOverview } from './folderProjectRepository';
import {
  ensureFolderRegistryLoaded, getActiveFolderProjectId, getRegisteredFolderEntries, isFolderStoreEnabled, resolveFolderProjectOwner,
} from './registryCache';
import type { ProjectMetaSnapshot, ProjectWriteOp } from './types';

const category = 'media-relocation';
const receiptKey = (owner: string) => 'media-relocation-v1:' + owner;
const changed = () => new Error('项目或画布已变化，文件引用更新待重新核对');

/** 只认操作当时已登记的作品。旧库中的历史路径不能用于推断新导入作品的归属。 */
export async function prepareFolderRelocation(move: MediaRelocation, file?: { oldRelativePath: string; assetId: string }) {
  if (!isFolderStoreEnabled()) return;
  await ensureFolderRegistryLoaded();
  if (!file) {
    const owners = getRegisteredFolderEntries().map(item => item.projectId);
    if (owners.length) move.folder = { id: crypto.randomUUID(), owners };
    return;
  }
  const owner = resolveFolderProjectOwner(move.projectId);
  if (!owner) return;
  const before = splitNativeSubrootRelativePath(file.oldRelativePath);
  const after = splitNativeSubrootRelativePath(move.relativePath);
  if (!before || !after || before.rootRef !== after.rootRef) throw changed();
  const { project, canvases } = await projectStoreRead<FolderProjectOverview>(owner, { op: 'projectOverview' });
  if (project?.id !== owner) throw changed();
  const storageRootRef = before.rootRef ?? project.storageRootRef;
  if (!project.storageBindings.some(binding => binding.rootRef === storageRootRef)) throw changed();
  move.folder = { id: crypto.randomUUID(), owners: [owner], project: {
    projectId: owner, storageRootRef, assetId: file.assetId,
    oldRelativePath: before.relativePath, relativePath: after.relativePath,
  } };
  await checkEditorReferences(owner, project.storageRootRef, canvases, [move]);
}

interface Projection {
  moves: MediaRelocation[];
  canvas?: CanvasDocument;
  canvases: FolderProjectOverview['canvases'];
  changeRevision: number;
}

/** 改名前保护冻结快照，投递时按最新快照复核并收集仍可编辑的工程。 */
async function checkEditorReferences(owner: string, primary: string, canvases: FolderProjectOverview['canvases'],
  moves: MediaRelocation[], operations?: ProjectWriteOp[]) {
  const renames = moves.filter(move => move.folder?.project);
  if (!renames.length) return;
  const records = await projectStoreRead<VideoEditorProjectRecord[]>(owner, { op: 'videoEditorProjects' });
  const ids = new Set(canvases.filter(item => item.projectId === owner).map(item => item.id));
  let retired: Set<string> | undefined;
  // 旧剪辑片段没有 storageRootRef 时固定指向作品主根，而非分集默认根。
  const scope = { projectId: owner, storageRootRef: primary, defaultRootRef: primary };
  for (const record of records) {
    validateNativeVideoEditorRecord(record, record.projectId);
    if (!ids.has(record.projectId)) {
      if (!retired) {
        const rows = await projectStoreRead<Array<{ id: string; kind: string; projectId: string }>>(owner, { op: 'retiredIds' });
        retired = new Set(rows.filter(row => row.projectId === owner && row.kind === 'canvas').map(row => row.id));
      }
      if (!retired.has(record.projectId)) throw changed();
      for (const track of record.tracks) for (const clip of track.clips) {
        if (!clip.relativePath || clip.kind === 'text') continue;
        const source = { relativePath: clip.relativePath, storageRootRef: clip.storageRootRef };
        if (relocateMediaReferences(source, renames, true, scope) !== source) {
          throw new Error('已删除分集的剪辑工程仍引用此文件，请保留原名');
        }
      }
      continue;
    }
    if (!operations) continue;
    let modified = false;
    const tracks = record.tracks.map(track => ({ ...track, clips: track.clips.map(clip => {
      if (!clip.relativePath || clip.kind === 'text') return clip;
      const next = renames.reduce((item, move) => relocateMediaReferences(item, [move], true, scope), clip);
      if (next === clip) return clip;
      modified = true;
      if (clip.fileName !== clip.relativePath && clip.fileName !== clip.relativePath.split('/').at(-1)) {
        return { ...next, fileName: clip.fileName };
      }
      return next;
    }) }));
    if (!modified) continue;
    // 手工窗口检查自动化版本，快照写入另有整条记录比对。任何旧窗口均不能覆盖新的片段路径。
    const next = { ...record, tracks, automationRevision: (record.automationRevision ?? 0) + 1,
      updatedAt: Math.max(Date.now(), record.updatedAt + 1) };
    if (!Number.isSafeInteger(next.automationRevision) || !Number.isSafeInteger(next.updatedAt)) throw changed();
    validateNativeVideoEditorRecord(next, next.projectId);
    operations.push({ op: 'putVideoEditorProject', id: next.id, canvasId: next.projectId, nodeId: next.nodeId,
      updatedAt: next.updatedAt, payloadJson: JSON.stringify(next) });
  }
}

/** 只在当前已持锁作品运行，不切换会话。失败保留日志，重开后从新快照重算。 */
export async function projectFolderRelocations(owner: string, active?: CanvasDocument | null,
  onCommitted?: (result: Projection) => void, assertCurrent?: () => void): Promise<boolean> {
  const pending = await pendingFolderRelocations(owner);
  if (!pending.length) return false;
  const check = () => {
    assertCurrent?.();
    if (getActiveFolderProjectId() !== owner) throw changed();
  };
  check();
  const { meta, project, canvases } = await projectStoreRead<FolderProjectOverview>(owner, { op: 'projectOverview' });
  if (project?.id !== owner || meta.projectId !== owner || meta.epoch !== project.epoch
    || !Number.isSafeInteger(meta.changeRevision) || (active && !canvases.some(item => item.id === active.id
      && item.epoch === active.epoch && item.revision === active.revision && active.projectId === owner))) throw changed();
  if (pending.some(move => !move.folder?.id || !move.folder.owners.includes(owner))) throw changed();
  const ids = new Set(pending.map(move => move.folder!.id));
  if (ids.size !== pending.length) throw changed();
  // 每个作品只保留最后一批的末尾 ID。提交成功但 IDB 未确认时，略过已消费前缀。
  const rows = await projectStoreRead<Array<{ category: string; payload: { id: string; projectId: string } }>>(
    owner, { op: 'projectKv', key: receiptKey(owner) });
  if (rows.length && (rows.length !== 1 || rows[0].category !== category || !rows[0].payload?.id
    || rows[0].payload.projectId !== owner)) throw changed();
  const consumed = rows.length ? pending.findIndex(move => move.folder!.id === rows[0].payload.id) : -1;
  const moves = pending.slice(consumed + 1);
  if (!moves.length) {
    await acknowledgeFolderRelocations(owner, ids);
    return false;
  }
  for (const move of moves) {
    const target = move.folder?.project;
    if (target && (target.projectId !== owner || !project.storageBindings.some(binding => binding.rootRef === target.storageRootRef))) {
      throw changed();
    }
  }
  const operations: ProjectWriteOp[] = [];
  let current: CanvasDocument | undefined;
  for (const item of canvases) {
    check();
    const canvas = await projectStoreRead<CanvasDocument | null>(owner, { op: 'canvasFull', canvasId: item.id });
    if (!canvas || canvas.id !== item.id || canvas.projectId !== owner || item.projectId !== owner
      || canvas.epoch !== item.epoch || canvas.revision !== item.revision || canvas.episodeId !== item.episodeId
      || canvas.storageRootRef !== item.storageRootRef || !Number.isSafeInteger(canvas.revision + 1)) throw changed();
    const scope = { projectId: owner, storageRootRef: project.storageRootRef, defaultRootRef: canvas.storageRootRef };
    // 逐条应用，保留连续改名和同一路径被不同资产重新使用时的先后关系。
    const nodes = moves.reduce((value, move) => relocateMediaReferences(value, [move], true, scope), canvas.nodes);
    if (nodes === canvas.nodes) continue;
    const next = { ...canvas, nodes, revision: canvas.revision + 1 };
    operations.push(computeCanvasGraphPatch({ canvasId: item.id, previous: canvas, next, nextRevision: next.revision }));
    if (item.id === active?.id) current = next;
  }
  await checkEditorReferences(owner, project.storageRootRef, canvases, moves, operations);
  check();
  let changeRevision = meta.changeRevision;
  const updated = operations.length > 0;
  if (updated) {
    const id = moves[moves.length - 1].folder!.id;
    operations.push({ op: 'putProjectKv', category, key: receiptKey(owner), payloadJson: JSON.stringify({ id, projectId: owner }) });
    const receipt = await projectStoreCommit(owner, {
      expectedProjectEpoch: project.epoch, expectedChangeRevision: meta.changeRevision, requireNoPendingTransfer: true,
      ...(active ? { expectedCanvas: { canvasId: active.id, expectedEpoch: active.epoch, expectedRevision: active.revision } } : {}),
      bumpChangeRevision: true, operations,
    });
    if (receipt.projectId !== owner || receipt.changeRevision !== meta.changeRevision + 1) throw changed();
    changeRevision = receipt.changeRevision;
  } else {
    const fresh = await projectStoreRead<ProjectMetaSnapshot>(owner, { op: 'meta' });
    if (fresh.projectId !== owner || fresh.epoch !== meta.epoch || fresh.changeRevision !== meta.changeRevision) throw changed();
  }
  onCommitted?.({ moves, canvas: current, canvases, changeRevision });
  await acknowledgeFolderRelocations(owner, ids);
  return updated;
}
