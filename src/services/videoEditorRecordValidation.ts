import type { VideoEditorProjectRecord } from '../types/videoEditor';
import { VIDEO_EDITOR_SCHEMA_VERSION } from '../types/videoEditor';
import { isTauriAssetUrl } from '../utils/mediaUrl';
import { safeExchangePath } from './projectTransfer/projectExchangeDomain';
import { hasControlCharacters } from '../utils/controlCharacters';
import type { ProjectModelTransferIdMapEntry } from '../types/projectModelTransfer';

/** 剪辑映射按根身份核验，避免来自不同根的同名素材交叉引用。 */
export function editorStorageRoots(identities: readonly ProjectModelTransferIdMapEntry[], primary: string): Map<string, string> {
  const roots = new Map<string, string>(), logical = new Set<string>();
  for (const entry of identities) if (entry.kind === 'storage-root') {
    if (!entry.localId || !entry.sourceId || roots.has(entry.localId) || logical.has(entry.sourceId)) throw new Error('剪辑素材根身份不唯一');
    roots.set(entry.localId, entry.sourceId);
    logical.add(entry.sourceId);
  }
  if (!roots.has(primary)) throw new Error('剪辑素材缺少归档根映射');
  return roots;
}

export function validateNativeVideoEditorRecord(record: VideoEditorProjectRecord, canvasId: string): void {
  if (!record || record.projectId !== canvasId || typeof record.nodeId !== 'string' || !record.nodeId
    || record.id !== `${canvasId}::${record.nodeId}` || record.id.length > 256
    || hasControlCharacters(record.id)
    || (record.automationAnchorNodeId !== undefined && (
      !record.nodeId.startsWith('mcp-') || !Number.isSafeInteger(record.automationRevision)
      || (record.automationRevision ?? 0) < 1 || typeof record.automationAnchorNodeId !== 'string'
      || !record.automationAnchorNodeId.trim() || record.automationAnchorNodeId.length > 256
      || hasControlCharacters(record.automationAnchorNodeId)))
    || !Number.isSafeInteger(record.schemaVersion) || record.schemaVersion < 0 || record.schemaVersion > VIDEO_EDITOR_SCHEMA_VERSION
    || typeof record.name !== 'string' || !Number.isFinite(record.createdAt) || !Number.isFinite(record.updatedAt)
    || !Array.isArray(record.tracks) || record.tracks.length > 100_000) throw new Error('剪辑工程身份或版本无效');
  for (const track of record.tracks) {
    if (!track || typeof track.id !== 'string' || typeof track.name !== 'string'
      || !['video', 'audio', 'caption'].includes(track.kind) || !Array.isArray(track.clips) || track.clips.length > 100_000) throw new Error('剪辑工程轨道无效');
    for (const clip of track.clips) {
      if (!clip || typeof clip.id !== 'string' || typeof clip.fileName !== 'string'
        || !['video', 'image', 'text'].includes(clip.kind) || !Number.isFinite(clip.timelineStart)
        || !Number.isFinite(clip.sourceIn) || !Number.isFinite(clip.sourceOut)) throw new Error('剪辑工程片段无效');
      const relative = clip.relativePath;
      if (clip.filePath !== undefined || relative !== undefined && (typeof relative !== 'string'
        || safeExchangePath(relative) !== relative || /^roots(?:\/|$)/i.test(relative))
        || clip.storageRootRef !== undefined && (!relative || typeof clip.storageRootRef !== 'string'
          || !/^r2-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(clip.storageRootRef))
        || typeof clip.sourceUrl === 'string' && (isTauriAssetUrl(clip.sourceUrl)
          || /^(?:\s*(?:data:|blob:|asset:|file:)|[a-z]:[\\/]|[\\/])/i.test(clip.sourceUrl))) {
        throw new Error('剪辑素材尚未转换为可持久化引用');
      }
    }
  }
}
