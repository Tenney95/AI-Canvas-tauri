/**
 * 可随原生单文件图片一起原子迁移的受控引用：
 * - 当前画布内分镜表（ai-shotlist）中明确绑定到该源节点的画面帧（shotlistRows[].frame）
 * - 项目资产库（dramaAssets）中明确由该源节点提供（sourceNodeId / imageNodeId）的参考图与主图投影
 *
 * 其余任何引用（其他画布、不同源节点、对话消息、动作媒体、视频任务输入等）均保持拦截。
 */
import type { Node } from '@xyflow/react';
import type { BaseNodeData } from '../../types';
import type {
  CharacterReferenceImage,
  DramaAssetLibrary,
  DramaAssetReferenceImage,
  DramaCharacter,
  DramaProp,
  DramaScene,
} from '../../types/dramaAssets';
import type { ShotFrameBinding } from '../../types/shotlist';
import type { NativeMediaDisplay } from '../../services/ai/nativeMedia/nativeMediaDisplay';

type PathMatcher = (value: unknown) => boolean;
type DramaReferenceImage = CharacterReferenceImage | DramaAssetReferenceImage;

function isOwnedShotlistFrame(
  frame: unknown,
  ownerNodeId: string,
  rootRef: string,
): frame is ShotFrameBinding {
  if (!frame || typeof frame !== 'object') return false;
  const binding = frame as ShotFrameBinding & { storageRootRef?: string };
  return binding.nodeId === ownerNodeId
    && binding.kind === 'image'
    && (!binding.storageRootRef || binding.storageRootRef === rootRef);
}

function isOwnedDramaReferenceImage(
  ref: unknown,
  ownerNodeId: string,
  rootRef: string,
): ref is DramaReferenceImage {
  if (!ref || typeof ref !== 'object') return false;
  const item = ref as DramaAssetReferenceImage;
  return item.assetSource !== 'global'
    && item.sourceNodeId === ownerNodeId
    && (!item.storageRootRef || item.storageRootRef === rootRef);
}

/** 从同画布分镜表节点数据中剔除明确归属 ownerNodeId 的画面帧，保留其余全部字段供引用检查。 */
export function stripOwnedShotlistNodeData(
  data: unknown,
  ownerNodeId: string,
  rootRef: string,
): unknown {
  if (!data || typeof data !== 'object') return data;
  const record = data as BaseNodeData;
  if (record.type !== 'ai-shotlist' || !Array.isArray(record.shotlistRows)) return data;
  let changed = false;
  const shotlistRows = record.shotlistRows.map((row) => {
    if (!row || typeof row !== 'object' || !isOwnedShotlistFrame(row.frame, ownerNodeId, rootRef)) return row;
    changed = true;
    return { ...row, frame: undefined };
  });
  return changed ? { ...record, shotlistRows } : data;
}

function stripOwnedDramaAsset(
  asset: unknown,
  ownerNodeId: string,
  rootRef: string,
): unknown {
  if (!asset || typeof asset !== 'object') return asset;
  const record = asset as Record<string, unknown>;
  const refs = Array.isArray(record.referenceImages) ? record.referenceImages : undefined;
  const primaryId = typeof record.primaryReferenceImageId === 'string' ? record.primaryReferenceImageId : undefined;
  const primary = refs
    ? (refs.find((item) => item && typeof item === 'object' && (item as { id?: unknown }).id === primaryId) ?? refs[0])
    : undefined;
  const primaryOwned = isOwnedDramaReferenceImage(primary, ownerNodeId, rootRef);
  const topOwned = primaryOwned || (
    record.imageNodeId === ownerNodeId
    && (!record.storageRootRef || record.storageRootRef === rootRef)
  );
  let changed = false;
  const nextRefs = refs?.map((item) => {
    if (!isOwnedDramaReferenceImage(item, ownerNodeId, rootRef)) return item;
    changed = true;
    return undefined;
  });
  if (!changed && !topOwned) return asset;
  const next: Record<string, unknown> = { ...record };
  if (nextRefs) next.referenceImages = nextRefs;
  if (topOwned) {
    delete next.imageUrl;
    delete next.relativePath;
    delete next.filePath;
    delete next.assetId;
  }
  return next;
}

/** 从资产库中剔除明确归属 ownerNodeId 的参考图与对应主图字段，保留音色/动作/其他节点参考图。 */
export function stripOwnedDramaAssetsLibrary(
  library: unknown,
  ownerNodeId: string,
  rootRef: string,
): unknown {
  if (!library || typeof library !== 'object') return library;
  const record = library as Record<string, unknown>;
  let changed = false;
  const next: Record<string, unknown> = { ...record };
  for (const key of ['characters', 'scenes', 'props'] as const) {
    const items = record[key];
    if (!Array.isArray(items)) continue;
    let listChanged = false;
    const mapped = items.map((item) => {
      const stripped = stripOwnedDramaAsset(item, ownerNodeId, rootRef);
      if (stripped !== item) listChanged = true;
      return stripped;
    });
    if (listChanged) {
      next[key] = mapped;
      changed = true;
    }
  }
  return changed ? next : library;
}

/** 从聚合 ProjectContent 中仅剔除 dramaAssets 下归属 ownerNodeId 的受控引用。 */
export function stripOwnedDramaAssetsContent(
  content: unknown,
  ownerNodeId: string,
  rootRef: string,
): unknown {
  if (!content || typeof content !== 'object') return content;
  const record = content as Record<string, unknown>;
  if (!record.dramaAssets) return content;
  const stripped = stripOwnedDramaAssetsLibrary(record.dramaAssets, ownerNodeId, rootRef);
  return stripped === record.dramaAssets ? content : { ...record, dramaAssets: stripped };
}

/** 同步更新当前画布（或撤销栈）中分镜表节点指向 ownerNodeId 的画面帧路径。 */
export function relocateOwnedShotlistNodes(
  nodes: readonly Node<BaseNodeData>[],
  ownerNodeId: string,
  rootRef: string,
  hasPath: PathMatcher,
  media: NativeMediaDisplay,
): { nodes: Node<BaseNodeData>[]; changed: boolean } {
  let changed = false;
  const nextNodes = nodes.map((node) => {
    if ((node.type !== 'ai-shotlist' && node.data?.type !== 'ai-shotlist')
      || !Array.isArray(node.data?.shotlistRows)) return node;
    let rowsChanged = false;
    const shotlistRows = node.data.shotlistRows.map((row) => {
      if (!row || !isOwnedShotlistFrame(row.frame, ownerNodeId, rootRef) || !hasPath(row.frame)) return row;
      if (row.frame.relativePath === media.relativePath && row.frame.filePath === media.filePath
        && row.frame.url === media.url) return row;
      rowsChanged = true;
      return {
        ...row,
        frame: {
          ...row.frame,
          url: media.url,
          filePath: media.filePath,
          relativePath: media.relativePath,
        },
      };
    });
    if (!rowsChanged) return node;
    changed = true;
    return { ...node, data: { ...node.data, shotlistRows } };
  });
  return { nodes: changed ? nextNodes : (nodes as Node<BaseNodeData>[]), changed };
}

function relocateOwnedDramaAsset<T extends DramaCharacter | DramaScene | DramaProp>(
  asset: T,
  ownerNodeId: string,
  rootRef: string,
  hasPath: PathMatcher,
  media: NativeMediaDisplay,
): T {
  const refs = asset.referenceImages;
  const primaryId = asset.primaryReferenceImageId;
  let refsChanged = false;
  let primaryUpdated = false;
  const primaryRef = refs
    ? (refs.find((item) => item.id === primaryId) ?? refs[0])
    : undefined;
  const nextRefs = refs?.map((ref) => {
    if (!isOwnedDramaReferenceImage(ref, ownerNodeId, rootRef) || !hasPath(ref)) return ref;
    const alreadySynced = ref.relativePath === media.relativePath
      && ref.imageUrl === media.url
      && (!('filePath' in ref) || ref.filePath === media.filePath);
    if (ref === primaryRef) primaryUpdated = true;
    if (alreadySynced) return ref;
    refsChanged = true;
    return {
      ...ref,
      relativePath: media.relativePath,
      filePath: media.filePath,
      imageUrl: media.url,
    };
  });
  const topFilePath = (asset as T & { filePath?: string }).filePath;
  const topOwned = primaryUpdated || (
    isOwnedDramaReferenceImage(primaryRef, ownerNodeId, rootRef) && hasPath(primaryRef)
  ) || (
    asset.imageNodeId === ownerNodeId
    && (!asset.storageRootRef || asset.storageRootRef === rootRef)
    && hasPath({ imageUrl: asset.imageUrl, relativePath: asset.relativePath, filePath: topFilePath, assetId: asset.assetId })
  );
  const topNeedsUpdate = topOwned && (
    asset.relativePath !== media.relativePath
    || asset.imageUrl !== media.url
    || ('filePath' in asset && topFilePath !== media.filePath)
  );
  if (!refsChanged && !topNeedsUpdate) return asset;
  const next = {
    ...asset,
    ...(nextRefs ? { referenceImages: nextRefs } : {}),
    ...(topNeedsUpdate ? {
      relativePath: media.relativePath,
      imageUrl: media.url,
      ...('filePath' in asset ? { filePath: media.filePath } : {}),
    } : {}),
  };
  return next as T;
}

/** 同步更新项目资产库（角色/场景/道具）中归属 ownerNodeId 的参考图与主图路径。 */
export function relocateOwnedDramaAssets(
  library: DramaAssetLibrary | undefined,
  ownerNodeId: string,
  rootRef: string,
  hasPath: PathMatcher,
  media: NativeMediaDisplay,
): { dramaAssets: DramaAssetLibrary | undefined; changed: boolean } {
  if (!library) return { dramaAssets: library, changed: false };
  let changed = false;
  const mapList = <T extends DramaCharacter | DramaScene | DramaProp>(items: T[] | undefined): T[] | undefined => {
    if (!Array.isArray(items)) return items;
    let listChanged = false;
    const mapped = items.map((item) => {
      const next = relocateOwnedDramaAsset(item, ownerNodeId, rootRef, hasPath, media);
      if (next !== item) listChanged = true;
      return next;
    });
    if (listChanged) changed = true;
    return listChanged ? mapped : items;
  };
  const characters = mapList(library.characters);
  const scenes = mapList(library.scenes);
  const props = mapList(library.props);
  if (!changed) return { dramaAssets: library, changed: false };
  return {
    dramaAssets: {
      ...library,
      ...(characters ? { characters } : {}),
      ...(scenes ? { scenes } : {}),
      ...(props ? { props } : {}),
    },
    changed: true,
  };
}
