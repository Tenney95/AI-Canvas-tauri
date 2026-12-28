/** 新库耐久输出历史到既有历史视图的可重放投影，不修改媒体任务或生成权限。 */
import { isProjectArchiveAssetPath } from '../../../utils/projectArchivePaths';
import { getUnprojectedNativeOutputHistory, putNativeOutputHistoryEntries } from '../../indexedDbService';
import { readNativeOutputHistoryTarget, isNativeCanvasId } from '../../indexedDb/nativeProjectRepository';
import { readNativeOutputHistory, type NativeOutputHistoryProjection } from '../../indexedDb/nativeOutputHistory';
import { createNativeMediaDisplayResolver, nativeMediaContentDigest, type NativeMediaDisplayResolver } from './nativeMediaDisplay';
import { isNativePlacedImagePath } from './nativeMediaContentPath';
import { listNamedImagePlacements } from '../../indexedDb/mediaRelocations';
import { safeExchangePath } from '../../projectTransfer/projectExchangeDomain';
import { getAssetUrlFromPath, joinPath } from '../../fs/core';
import { invoke } from '@tauri-apps/api/core';
import { configValuesEqual } from '../../configPatch';
import { getMediaGenerationCategory } from '../../../utils/nodeGeneration';
import type { HistoryRecord } from '../../indexedDbService';
import { listNativeMediaTrashIntents } from '../../fs/undoTrashJournal';
import { nativeGeneratedMediaTrashState } from '../../fs/trash';
import { getActiveFolderProjectId, resolveFolderProjectOwner } from '../../projectStore/registryCache';
import { isProjectStoreError } from '../../projectStore/types';

export interface RecycledOutputFile {
  canvasId: string;
  artifactId: string;
  relativePath: string;
  video: boolean;
}

function primaryArtifact(canvasId: string, id: string): string | undefined {
  const prefix = `hist-native-${canvasId}-`;
  if (!id.startsWith(prefix)) return;
  const match = /^([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})-0$/.exec(id.slice(prefix.length));
  return match ? `native-media-${match[1]}` : undefined;
}

async function recycledOutput(proof: NativeOutputHistoryProjection, display: NativeMediaDisplayResolver, artifactId: string) {
  if (!proof.bytes) return;
  const directory = await display.directory(proof.rootRef);
  const staged = await nativeGeneratedMediaTrashState(proof.ownerProjectId, proof.rootRef, directory,
    artifactId, proof.relativePath, { bytes: proof.bytes, sha256: proof.sha256 });
  if (staged && (staged.canvasId !== proof.entry.projectId || staged.nodeId !== proof.entry.nodeId)) {
    throw new Error('生成记录与回收记录不匹配');
  }
  return staged;
}

/** 已裁剪的历史不再写回列表；仍暂存的成片保留独立恢复入口。 */
export async function readRecycledOutputFiles(canvasId: string, entryIds?: readonly string[], includeUnlistedVideos = false) {
  const recycled = new Map<string, RecycledOutputFile>();
  if (!isNativeCanvasId(canvasId) || entryIds?.length === 0 && !includeUnlistedVideos) return recycled;
  const wanted = entryIds && new Set(entryIds);
  const target = await readNativeOutputHistoryTarget(canvasId);
  if (!target) return recycled;
  const intents = await listNativeMediaTrashIntents(target.project.id, canvasId);
  const artifacts = new Set(intents.map((row) => row.artifactId));
  if (!artifacts.size) return recycled;
  const display = createNativeMediaDisplayResolver(target.project);
  for (const proof of await readNativeOutputHistory(canvasId)) {
    const id = proof.entry.id, video = proof.storage === 'project-root-video-v1';
    if (wanted && !wanted.has(id) && !(video && includeUnlistedVideos)
      || proof.ownerProjectId !== target.project.id || proof.entry.projectId !== canvasId
      || proof.rootRef !== target.project.storageRootRef || !video && proof.storage !== 'project-root-image-v1') continue;
    const artifactId = primaryArtifact(canvasId, id);
    if (artifactId && artifacts.has(artifactId) && await recycledOutput(proof, display, artifactId)) {
      recycled.set(id, { canvasId, artifactId, relativePath: proof.relativePath, video });
    }
  }
  return recycled;
}

const syncing = new Map<string, Promise<void>>();
type HistoryTarget = NonNullable<Awaited<ReturnType<typeof readNativeOutputHistoryTarget>>>;

function resolveRootImageHistory(display: NativeMediaDisplayResolver, proof: NativeOutputHistoryProjection) {
  if (proof.storage !== 'project-root-image-v1' || proof.bytes === undefined) throw new Error('输出历史文件缺少图片摘要证明');
  return display.rootImage(proof.rootRef, { relativePath: proof.relativePath, bytes: proof.bytes, sha256: proof.sha256 });
}

export function syncNativeOutputHistory(canvasId: string): Promise<void> {
  if (!isNativeCanvasId(canvasId)) return Promise.resolve();
  const running = syncing.get(canvasId);
  if (running) return running;
  const projectPending = async (previousTarget?: HistoryTarget): Promise<void> => {
    const candidates = await readNativeOutputHistory(canvasId);
    const folderOwner = resolveFolderProjectOwner(canvasId);
    // 非活动目录只读现有历史。等用户切回原项目，再由持有写锁的会话消费回执。
    if (folderOwner && (folderOwner !== getActiveFolderProjectId()
      || candidates.some((candidate) => candidate.ownerProjectId !== folderOwner))) return;
    if (previousTarget && folderOwner !== previousTarget.project.id) return;
    const retryTarget = previousTarget && await readNativeOutputHistoryTarget(canvasId);
    if (previousTarget && !configValuesEqual(previousTarget, retryTarget)) return;
    const unseen = await getUnprojectedNativeOutputHistory(candidates.map((item) => item.entry));
    if (!unseen.length) return;
    const ids = new Set(unseen.map((entry) => entry.id));
    const selected = candidates.filter((item) => ids.has(item.entry.id));
    const projectId = selected[0]?.ownerProjectId;
    if (!projectId || selected.some((item) => item.ownerProjectId !== projectId)) throw new Error('新项目输出历史归属异常');
    const target = retryTarget ?? await readNativeOutputHistoryTarget(canvasId);
    if (!target || target.project.id !== projectId) return;
    const display = createNativeMediaDisplayResolver(target.project);
    const records: HistoryRecord[] = [];
    for (const candidate of selected) {
      // 个别原文件暂不可读时保留outbox，下次读取重试，不把成功历史永久改成失败。
      try {
        let media: { url: string; filePath: string };
        if (candidate.storage === 'project-root-video-v1') {
          const artifact = primaryArtifact(canvasId, candidate.entry.id);
          if (artifact && await recycledOutput(candidate, display, artifact)) {
            // 首次读取前已经暂存，只记回执中的相对身份，不把占用原位置的文件当成原片。
            records.push({ ...candidate.entry, relativePath: candidate.relativePath, storageRootRef: candidate.rootRef });
            continue;
          }
        }
        if (candidate.storage === 'project-root-image-v1') {
          media = await resolveRootImageHistory(display, candidate);
        } else if (candidate.storage !== undefined || nativeMediaContentDigest(candidate.relativePath) === candidate.sha256) {
          media = await display(candidate.rootRef, candidate);
        } else {
          // 旧导入产物由归档映射提供摘要，不能要求其路径仍是生成时的摘要目录。
          if (!isProjectArchiveAssetPath(candidate.relativePath) || safeExchangePath(candidate.relativePath) !== candidate.relativePath) continue;
          const directory = await display.directory(candidate.rootRef);
          const files = await invoke<Array<{ path: string; bytes: number; sha256: string }>>('inspect_project_archive_assets', {
            assetsDir: directory, selectedPaths: [candidate.relativePath],
          });
          if (files.length !== 1 || files[0].path !== candidate.relativePath || files[0].sha256 !== candidate.sha256
            || !Number.isSafeInteger(files[0].bytes) || files[0].bytes <= 0 || candidate.bytes !== undefined && files[0].bytes !== candidate.bytes) continue;
          const filePath = joinPath(directory, candidate.relativePath);
          media = { filePath, url: await getAssetUrlFromPath(filePath) };
        }
        // 保留回执里的路径作为持久化身份。每次读取时解析现名，可处理文件连续多次改名。
        records.push({ ...candidate.entry, output: media.url, mediaUrl: media.url, filePath: media.filePath,
          relativePath: candidate.relativePath, storageRootRef: candidate.rootRef });
      } catch { /* 不消费尚未核验的媒体身份。 */ }
    }
    const latest = await readNativeOutputHistoryTarget(canvasId);
    if (!configValuesEqual(latest, target) || resolveFolderProjectOwner(canvasId) !== folderOwner) return;
    try {
      await putNativeOutputHistoryEntries(records);
    } catch (error) {
      // 同一画布的保存可能先推进版本。只重算一次本地历史，重新核验回执、消费标记和文件。
      if (previousTarget || !folderOwner || !isProjectStoreError(error) || error.code !== 'versionConflict'
        || getActiveFolderProjectId() !== folderOwner || resolveFolderProjectOwner(canvasId) !== folderOwner) throw error;
      return projectPending(target);
    }
  };
  const pending = projectPending().finally(() => { if (syncing.get(canvasId) === pending) syncing.delete(canvasId); });
  syncing.set(canvasId, pending);
  return pending;
}

/** 导入历史只持久化相对身份；读取时按当前本机绑定水化，不复制发送端绝对路径。 */
export async function hydrateNativeOutputHistoryRecords(canvasId: string, records: HistoryRecord[]): Promise<HistoryRecord[]> {
  if (!isNativeCanvasId(canvasId) || !records.some((record) => record.relativePath && record.storageRootRef)) return records;
  const target = await readNativeOutputHistoryTarget(canvasId);
  if (!target) return records;
  const display = createNativeMediaDisplayResolver(target.project);
  const native = records.filter((record) => record.id.startsWith('hist-native-') && record.projectId === canvasId
    && record.relativePath && record.storageRootRef);
  const proofIds = new Set(native.filter((record) => getMediaGenerationCategory(record.nodeType) === 'image').map((record) => record.id));
  // 只重验参与过暂存的成片，普通视频沿用原来的读取时机。
  const videos = native.filter((record) => record.nodeType === 'ai-video');
  const artifacts = new Set(videos.length ? (await listNativeMediaTrashIntents(target.project.id, canvasId)).map((row) => row.artifactId) : []);
  const videoIds = new Set(videos.filter((record) => artifacts.has(primaryArtifact(canvasId, record.id) ?? '')).map((record) => record.id));
  const proofs = new Map(proofIds.size || videoIds.size ? (await readNativeOutputHistory(canvasId)).flatMap((candidate) =>
    candidate.ownerProjectId === target.project.id && candidate.entry.projectId === canvasId
      && (candidate.storage === 'project-root-image-v1' && proofIds.has(candidate.entry.id)
        || candidate.storage === 'project-root-video-v1' && videoIds.has(candidate.entry.id)) ? [[candidate.entry.id, candidate] as const] : []) : []);
  let placements: ReturnType<typeof listNamedImagePlacements> | undefined;
  const hydrate = async (record: HistoryRecord): Promise<HistoryRecord> => {
    if (record.projectId !== canvasId || !record.relativePath || !record.storageRootRef) return record;
    if (safeExchangePath(record.relativePath) !== record.relativePath) throw new Error('输出历史文件身份无效');
    const proof = proofs.get(record.id);
    if (videoIds.has(record.id)) {
      try {
        const artifact = primaryArtifact(canvasId, record.id);
        if (proof && artifact && proof.rootRef === record.storageRootRef && proof.relativePath === record.relativePath
          && proof.entry.nodeId === record.nodeId && !await recycledOutput(proof, display, artifact)) {
          const media = await display(proof.rootRef, proof);
          return { ...record, filePath: media.filePath, mediaUrl: media.url, output: media.url };
        }
      } catch { /* 摘要未通过或回收状态不可读时，不能使用旧路径。 */ }
      return { ...record, filePath: undefined, mediaUrl: undefined, output: '' };
    }
    if (proof || proofIds.has(record.id) && isNativePlacedImagePath(record.relativePath)) {
      try {
        if (!proof || record.storageRootRef !== proof.rootRef) throw new Error('输出历史文件身份已变化');
        const result = await resolveRootImageHistory(display, proof);
        if (record.relativePath !== proof.relativePath && record.relativePath !== result.relativePath) {
          const rows = await (placements ??= listNamedImagePlacements(target.project.id));
          if (!rows.some((row) => row.rootRef === proof.rootRef && row.bytes === proof.bytes && row.sha256 === proof.sha256
              && row.paths.includes(record.relativePath!) && row.paths.includes(proof.relativePath)
              && row.paths.includes(result.relativePath))) throw new Error('Output image placement is unverified');
        }
        return { ...record, relativePath: result.relativePath, filePath: result.filePath, mediaUrl: result.url, output: result.url };
      } catch {
        return { ...record, filePath: undefined, mediaUrl: undefined, output: '' };
      }
    }
    const filePath = joinPath(await display.directory(record.storageRootRef), record.relativePath);
    const mediaUrl = await getAssetUrlFromPath(filePath);
    return { ...record, filePath, mediaUrl, output: record.nodeType === 'ai-text' ? record.output : mediaUrl };
  };
  // 一页 16 张图同时核验会占满原生素材扫描队列，分批读取并保留历史顺序。
  const hydrated: HistoryRecord[] = [];
  const batchSize = 4;
  for (let offset = 0; offset < records.length; offset += batchSize) {
    hydrated.push(...await Promise.all(records.slice(offset, offset + batchSize).map(hydrate)));
  }
  return hydrated;
}
