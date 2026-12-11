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
import { nativeGeneratedImageTrashState } from '../../fs/trash';

/** View-only: receipts remain intact while recycled images have no active media URL. */
export async function readRecycledOutputImageArtifacts(canvasId: string, entryIds?: readonly string[]): Promise<Map<string, string>> {
  const recycled = new Map<string, string>();
  if (!isNativeCanvasId(canvasId) || entryIds?.length === 0) return recycled;
  const wanted = entryIds && new Set(entryIds);
  const target = await readNativeOutputHistoryTarget(canvasId);
  if (!target) return recycled;
  const display = createNativeMediaDisplayResolver(target.project);
  let directory: string | undefined;
  for (const proof of await readNativeOutputHistory(canvasId)) {
    const id = proof.entry.id;
    if (wanted && !wanted.has(id) || proof.ownerProjectId !== target.project.id || proof.entry.projectId !== canvasId
      || proof.rootRef !== target.project.storageRootRef || proof.storage !== 'project-root-image-v1' || !proof.bytes
      || !id.startsWith(`hist-native-${canvasId}-`)) continue;
    const match = /^([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})-0$/.exec(id.slice(`hist-native-${canvasId}-`.length));
    if (!match) continue;
    directory ??= await display.directory(proof.rootRef);
    const artifact = `native-media-${match[1]}`;
    if (await nativeGeneratedImageTrashState(target.project.id, proof.rootRef, directory, artifact, proof.relativePath,
      { bytes: proof.bytes, sha256: proof.sha256 })) recycled.set(id, artifact);
  }
  return recycled;
}

const syncing = new Map<string, Promise<void>>();

function resolveRootImageHistory(display: NativeMediaDisplayResolver, proof: NativeOutputHistoryProjection) {
  if (proof.storage !== 'project-root-image-v1' || proof.bytes === undefined) throw new Error('输出历史文件缺少图片摘要证明');
  return display.rootImage(proof.rootRef, { relativePath: proof.relativePath, bytes: proof.bytes, sha256: proof.sha256 });
}

export function syncNativeOutputHistory(canvasId: string): Promise<void> {
  if (!isNativeCanvasId(canvasId)) return Promise.resolve();
  const running = syncing.get(canvasId);
  if (running) return running;
  const pending = (async () => {
    const candidates = await readNativeOutputHistory(canvasId);
    const unseen = await getUnprojectedNativeOutputHistory(candidates.map((item) => item.entry));
    if (!unseen.length) return;
    const ids = new Set(unseen.map((entry) => entry.id));
    const selected = candidates.filter((item) => ids.has(item.entry.id));
    const projectId = selected[0]?.ownerProjectId;
    if (!projectId || selected.some((item) => item.ownerProjectId !== projectId)) throw new Error('新项目输出历史归属异常');
    const target = await readNativeOutputHistoryTarget(canvasId);
    if (!target || target.project.id !== projectId) return;
    const display = createNativeMediaDisplayResolver(target.project);
    const records: HistoryRecord[] = [];
    for (const candidate of selected) {
      // 个别原文件暂不可读时保留outbox，下次读取重试，不把成功历史永久改成失败。
      try {
        let media: { url: string; filePath: string; relativePath?: string };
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
          relativePath: media.relativePath ?? candidate.relativePath, storageRootRef: candidate.rootRef });
      } catch { /* 不消费尚未核验的媒体身份。 */ }
    }
    const latest = await readNativeOutputHistoryTarget(canvasId);
    if (!configValuesEqual(latest, target)) return;
    await putNativeOutputHistoryEntries(records);
  })().finally(() => { if (syncing.get(canvasId) === pending) syncing.delete(canvasId); });
  syncing.set(canvasId, pending);
  return pending;
}

/** 导入历史只持久化相对身份；读取时按当前本机绑定水化，不复制发送端绝对路径。 */
export async function hydrateNativeOutputHistoryRecords(canvasId: string, records: HistoryRecord[]): Promise<HistoryRecord[]> {
  if (!isNativeCanvasId(canvasId) || !records.some((record) => record.relativePath && record.storageRootRef)) return records;
  const target = await readNativeOutputHistoryTarget(canvasId);
  if (!target) return records;
  const display = createNativeMediaDisplayResolver(target.project);
  const proofIds = new Set(records.filter((record) => record.id.startsWith('hist-native-') && record.projectId === canvasId
    && record.relativePath && record.storageRootRef && getMediaGenerationCategory(record.nodeType) === 'image').map((record) => record.id));
  const proofs = new Map(proofIds.size ? (await readNativeOutputHistory(canvasId)).flatMap((candidate) =>
    candidate.storage === 'project-root-image-v1' && candidate.ownerProjectId === target.project.id && candidate.entry.projectId === canvasId
      && proofIds.has(candidate.entry.id) ? [[candidate.entry.id, candidate] as const] : []) : []);
  let placements: ReturnType<typeof listNamedImagePlacements> | undefined;
  return Promise.all(records.map(async (record) => {
    if (record.projectId !== canvasId || !record.relativePath || !record.storageRootRef) return record;
    if (safeExchangePath(record.relativePath) !== record.relativePath) throw new Error('输出历史文件身份无效');
    const proof = proofs.get(record.id);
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
  }));
}
