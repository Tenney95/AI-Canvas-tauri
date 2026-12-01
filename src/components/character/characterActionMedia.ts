/** 画布节点转为角色动作素材；只投影已有媒体，不读取文件或写入 Store。 */
import { generateId } from '../../store/store.utils';
import type { Node } from '@xyflow/react';
import type { BaseNodeData, CharacterLibraryNodeLink } from '../../types';
import type { CharacterActionMedia } from '../../types/dramaAssets';

export function actionMediaFromCanvasNode(node?: { data: BaseNodeData }): CharacterActionMedia | null {
  if (!node) return null;
  const data = node.data;
  const name = data.fileName || data.label || '画布动作素材';
  if (data.videoUrl) {
    const extension = (data.fileName || data.filePath || data.videoUrl)
      .split(/[?#]/, 1)[0]
      .split('.')
      .pop()
      ?.toLowerCase();
    const mimeType = extension === 'webm'
      ? 'video/webm'
      : extension === 'mov'
        ? 'video/quicktime'
        : extension === 'm4v'
          ? 'video/x-m4v'
          : 'video/mp4';
    const now = Date.now();
    return {
      id: `action-media-${generateId()}`,
      kind: 'video',
      name,
      mimeType,
      assetId: data.assetId,
      relativePath: data.relativePath,
      filePath: data.filePath,
      url: data.videoUrl,
      createdAt: now,
      updatedAt: now,
    };
  }
  const imageUrl = data.imageUrl || data.thumbnailUrl;
  if (!imageUrl) return null;
  const imageIdentity = [data.fileName, data.filePath, imageUrl]
    .filter((value): value is string => typeof value === 'string')
    .join(' ');
  const isGif = /\.gif(?:[?#]|$)/i.test(imageIdentity) || imageUrl.startsWith('data:image/gif');
  const extension = (data.fileName || data.filePath || imageUrl)
    .split(/[?#]/, 1)[0]
    .split('.')
    .pop()
    ?.toLowerCase();
  const dataMimeType = imageUrl.match(/^data:(image\/[^;,]+)/i)?.[1]?.toLowerCase();
  const mimeType = isGif
    ? 'image/gif'
    : dataMimeType
      ?? (extension === 'jpg' || extension === 'jpeg'
        ? 'image/jpeg'
        : extension === 'webp'
          ? 'image/webp'
          : extension === 'avif'
            ? 'image/avif'
            : 'image/png');
  const now = Date.now();
  return {
    id: `action-media-${generateId()}`,
    kind: isGif ? 'gif' : 'image',
    name,
    mimeType,
    assetId: data.assetId,
    relativePath: data.relativePath,
    filePath: data.filePath,
    url: imageUrl,
    createdAt: now,
    updatedAt: now,
  };
}

/** 一张画布只索引一遍；同一素材命中多个节点时保留歧义，不替用户挑选。 */
export function indexActionMediaNodes(nodes: readonly Node<BaseNodeData>[], characterId: string, scope: CharacterLibraryNodeLink['scope']) {
  type Matches = Map<string, Node<BaseNodeData> | null>;
  const links: Matches = new Map(), assets: Matches = new Map(), files: Matches = new Map();
  const images: Matches = new Map(), videos: Matches = new Map();
  function index(matches: Matches, key: string | undefined, node: Node<BaseNodeData>) {
    if (!key) return;
    const previous = matches.get(key);
    matches.set(key, previous === undefined || previous === node ? node : null);
  }
  for (const node of nodes) {
    const data = node.data;
    for (const link of data.characterLibraryLinks ?? []) {
      if (link.scope === scope && link.characterId === characterId && link.actionId !== undefined) {
        index(links, JSON.stringify([link.actionId, link.mediaId]), node);
      }
    }
    index(assets, data.assetId, node);
    index(files, data.filePath, node);
    index(images, data.imageUrl, node);
    index(images, data.thumbnailUrl, node);
    index(videos, data.videoUrl, node);
  }
  return (actionId: string, media: CharacterActionMedia): Node<BaseNodeData> | undefined => {
    const linked = links.get(JSON.stringify([actionId, media.id]));
    if (linked !== undefined) return linked ?? undefined;
    const candidates = new Set([
      assets.get(media.assetId ?? ''), files.get(media.filePath ?? ''),
      (media.kind === 'video' ? videos : images).get(media.url ?? ''),
    ]);
    candidates.delete(undefined);
    return candidates.size === 1 ? candidates.values().next().value ?? undefined : undefined;
  };
}
