/**
 * ai/promptResolver — @mention prompt 解析
 */
import { useAppStore } from '../../store/useAppStore';
import { t } from '../../i18n';
import { isRemoteMediaUrl } from '../../utils/mediaUrl';
import { getGenerationNodeType } from '../../utils/nodeGeneration';
import { readFileToDataUrl, getFileCategory, getAssetUrlFromPath } from '../fileService';
import { getNativeProjectOwner, getProjectDataDir, isTauriEnv, joinPath } from '../fs/core';
import { parseProjectAssetMention, type ParsedProjectAssetMention } from '../../utils/projectAssetMention';
import { imageUrlReachable, resolveNodeImageUrl, mergeImageWithOverlays } from './imageUtils';
import { cropImageCell, cropImageByRanges } from '../../components/nodes/shared/image/imageUtils';
import { parseDramaMentionId } from '../../types/dramaAssets';
import {
  collectCharacterReferenceUrls,
  findDramaAsset,
  formatDramaAssetTextBrief,
  listGlobalDramaAssets,
  loadGlobalDramaAssetsForPrompt,
  resolveDramaAssetImageRef,
  resolveDramaActionMediaRef,
  resolveDramaVoiceRef,
} from '../dramaAssetPrompt';
import type { CharacterVoiceKind, DramaAsset } from '../../types/dramaAssets';
import { formatShotRowBrief, isShotRowBlank, readShotFrameSource } from '../../types';
import type { BaseNodeData, CameraGenerationSettings, ImageAnnotationLayer, ShotRow, StoryboardCellOverride } from '../../types';
import type { MediaReference } from '../../types/aiTypes';
import { mergeMediaReferences, toLegacyReferenceMedia, getMediaReferenceUrls } from './connectedReferenceMedia';
import { parseChatImageReferences, readChatImageReference } from '../chat/chatImageReferenceService';
import { expandShotlistRowMentions } from '../shotlistPromptService';
import { assertNoComfyRefmodMentions } from '../../utils/comfyRefmodMention';
import { referencedScripts, scriptImageNodeId } from './scriptImageReferences';

interface PromptImageEntry {
  url: string;
  mattingMask?: string;
  annotation?: string;
  annotationLayer?: ImageAnnotationLayer;
  filePath?: string;
  sourceNodeId?: string;
  sourceUrl?: string;
}

function createPromptImageRegistry() {
  const imageEntries: PromptImageEntry[] = [];
  const imageKeyToIndex = new Map<string, number>();
  const appendImage = (key: string, entry: PromptImageEntry): number => {
    const index = imageEntries.length + 1;
    imageKeyToIndex.set(key, index);
    imageEntries.push(entry);
    return index;
  };
  const addImage = (key: string, entry: PromptImageEntry): number =>
    imageKeyToIndex.get(key) ?? appendImage(key, entry);
  const addStoryboardCell = (id: string, url: string): number => {
    const index = addImage(`sbcell-url:${url}`, { url, sourceNodeId: id });
    imageKeyToIndex.set(`sbcell:${id}`, index);
    return index;
  };
  return { imageEntries, imageKeyToIndex, appendImage, addImage, addStoryboardCell };
}

function promptImageFields(data?: BaseNodeData) {
  return {
    mattingMask: data?.mattingMask || undefined,
    annotation: data?.annotation || undefined,
    annotationLayer: data?.annotationLayer,
    filePath: data?.filePath || undefined,
  };
}

function promptNodeImageUrl(data: BaseNodeData): string | undefined {
  if (data.type === 'ai-3d') return;
  const url = data.imageUrl || data.thumbnailUrl;
  return typeof url === 'string' && url.trim() ? url : undefined;
}

async function resolveProjectAssetMentionFilePath(
  parsed: Extract<ParsedProjectAssetMention, { kind: 'project' }>,
  projectId: string | null | undefined,
  signal?: AbortSignal,
): Promise<string | null> {
  if (!projectId) return null;
  if (!parsed.rootRef) {
    const baseDir = await getProjectDataDir(projectId);
    signal?.throwIfAborted();
    return baseDir ? joinPath(baseDir, parsed.relativePath) : null;
  }
  const owner = getNativeProjectOwner(projectId);
  if (!owner || !isTauriEnv()) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const dir = await invoke<string>('resolve_native_project_media_subroot', {
      projectId: owner,
      rootRef: parsed.rootRef,
      create: false,
    });
    signal?.throwIfAborted();
    if (dir) return joinPath(dir, parsed.relativePath);
  } catch {
    signal?.throwIfAborted();
    try {
      const { readNativeProject } = await import('../indexedDb/nativeProjectRepository');
      const record = await readNativeProject(owner);
      signal?.throwIfAborted();
      if (record?.project.storageRootRef === parsed.rootRef) {
        const baseDir = await getProjectDataDir(projectId);
        signal?.throwIfAborted();
        return baseDir ? joinPath(baseDir, parsed.relativePath) : null;
      }
    } catch {
      signal?.throwIfAborted();
    }
  }
  return null;
}

async function readPromptAssetImage(
  rawPayload: string,
  signal?: AbortSignal,
  projectId?: string | null,
  metadataOnly = false,
): Promise<string> {
  const parsed = parseProjectAssetMention(rawPayload, { encoded: true });
  if (parsed.kind === 'missing') {
    throw new Error(t('参考图引用已失效，请重新选择：{name}', { name: parsed.fileName }));
  }
  if (parsed.kind === 'project') {
    const resolvedPath = await resolveProjectAssetMentionFilePath(parsed, projectId, signal);
    if (!resolvedPath) {
      throw new Error(t('参考图引用已失效，请重新选择：{name}', { name: parsed.fileName }));
    }
    if (metadataOnly) return `metadata:image-file:${resolvedPath}`;
    const dataUrl = await readFileToDataUrl(resolvedPath, signal ? { signal } : undefined);
    signal?.throwIfAborted();
    if (!dataUrl) {
      throw new Error(t('参考图引用已失效，请重新选择：{name}', { name: parsed.fileName }));
    }
    return dataUrl;
  }
  if (parsed.kind !== 'local') {
    const name = parsed.kind === 'invalid' ? parsed.fileName : parsed.fileId;
    throw new Error(t('参考图引用已失效，请重新选择：{name}', { name }));
  }
  if (metadataOnly) return `metadata:image-file:${parsed.path}`;
  let dataUrl = await readFileToDataUrl(parsed.path, signal ? { signal } : undefined);
  signal?.throwIfAborted();
  if (!dataUrl && isTauriEnv()) {
    const { readRelocatedAssetImage } = await import('../fs/assetFileMove');
    dataUrl = await readRelocatedAssetImage(parsed.path, signal);
  }
  signal?.throwIfAborted();
  if (!dataUrl) throw new Error(t('参考图引用已失效：{name}', { name: parsed.fileName }));
  return dataUrl;
}

function resolvePromptDramaImageRef(
  asset: DramaAsset | undefined,
  nodes: Parameters<typeof resolveDramaAssetImageRef>[1],
  referenceImageId: string | undefined,
  dramaName: string | undefined,
) {
  const reference = asset ? resolveDramaAssetImageRef(asset, nodes, referenceImageId) : null;
  if (referenceImageId !== undefined && !reference) {
    throw new Error(t('参考图引用已失效：{name}', { name: dramaName || (asset ? asset.name : t('资产')) }));
  }
  return reference;
}

async function mergePromptImageOverlays(url: string, entry: PromptImageEntry): Promise<string> {
  let annotation = entry.annotation;
  const annotations = (entry.annotationLayer as { annotations?: unknown } | undefined)?.annotations;
  if (Array.isArray(annotations) && annotations.length > 0) {
    const runtime = await import('@tenney95/xiaoluo-image-editor');
    if (runtime.isImageAnnotationLayer(entry.annotationLayer)) {
      annotation = runtime.renderImageAnnotationLayerToDataUrl(entry.annotationLayer);
    }
  }
  if (!entry.mattingMask && !annotation) return url;
  return mergeImageWithOverlays(url, entry.mattingMask, annotation);
}

/** @drama{id#all} — 把角色的全部参考图拼成一张，失败（不足两张/加载不了）时返回 null 走单图路径 */
async function resolveMergedCharacterImage(
  asset: DramaAsset,
  nodes: Array<{ id: string; data?: Record<string, unknown> }>,
): Promise<string | null> {
  const urls = collectCharacterReferenceUrls(asset, nodes);
  if (urls.length < 2) return null;
  const resolved = (await Promise.all(urls.map((url) => resolveNodeImageUrl(url))))
    .filter((url): url is string => !!url);
  const { mergeReferenceImages } = await import('../characterReferenceMerge');
  return mergeReferenceImages(resolved);
}

/**
 * 解析宫格分镜虚拟 ID：从 {storyboardNodeId}/cell/{idx} 中提取真实 nodeId 和格下标。
 * 非分镜单元格引用直接返回原 nodeId。
 */
function parseStoryboardCellId(nodeId: string): { nodeId: string; cellIdx: number | null } {
  if (nodeId.includes('/cell/')) {
    const parts = nodeId.split('/cell/');
    const idx = parseInt(parts[1], 10);
    if (!isNaN(idx)) return { nodeId: parts[0], cellIdx: idx };
  }
  return { nodeId, cellIdx: null };
}

/** 从宫格分镜节点数据中提取第 cellIdx 格的真实裁片 dataUrl（含覆盖图直出）。 */
async function resolveStoryboardCellImage(
  sbData: BaseNodeData,
  cellIdx: number,
  metadataIdentity?: string,
): Promise<string | null> {
  const cols = Math.max(1, (sbData.storyboardCols as number) || 3);
  const rows = Math.max(1, (sbData.storyboardRows as number) || 3);
  const total = rows * cols;
  if (cellIdx < 0 || cellIdx >= total) return null;

  const overrides = (sbData.storyboardOverrides as (StoryboardCellOverride | null)[] | undefined) ?? [];
  const imageUrl = sbData.imageUrl as string | undefined;

  // 覆盖图直接返回
  const override = overrides[cellIdx];
  if (override?.url) return override.url;

  if (!imageUrl) return null;
  if (metadataIdentity) return `metadata:storyboard-cell:${metadataIdentity}`;

  const r = Math.floor(cellIdx / cols);
  const c = cellIdx % cols;
  const isCustomGrid = (sbData.storyboardRowPositions as number[] | undefined)?.length
    || (sbData.storyboardColPositions as number[] | undefined)?.length;

  try {
    if (isCustomGrid) {
      const rowPositions = (sbData.storyboardRowPositions as number[]) ?? [];
      const colPositions = (sbData.storyboardColPositions as number[]) ?? [];
      const hRanges = [0, ...rowPositions, 100];
      const vRanges = [0, ...colPositions, 100];
      const cell = await cropImageByRanges(imageUrl, hRanges, vRanges, r, c);
      return cell.dataUrl;
    }
    const cell = await cropImageCell(imageUrl, c, r, cols, rows);
    return cell.dataUrl;
  } catch (err) {
    console.error('[promptResolver] 分镜格裁切失败:', err);
    return imageUrl; // fallback to whole image
  }
}

/**
 * 分镜表引用：整表逐行拼成文字，每行绑定的画面顺带当参考图带上。
 *
 * 画面读的是画布上那个源节点的实时素材，源节点没了才用绑定时的快照兜底；
 * 视频画面取封面帧——参考图位置塞不进一整段视频。
 * addImage 由调用方给，负责去重和分配「图片N」的序号，行尾写上对应序号，
 * 模型才能把哪张图配哪一镜对上。
 */
export function resolveShotlistMention(
  shotlistData: BaseNodeData,
  nodes: Array<{ id: string; type?: string; data: BaseNodeData }>,
  addImage: (key: string, entry: PromptImageEntry) => number,
  imageLabel: (index: number) => string = (index) => `图片${index}`,
  cameraSettings?: CameraGenerationSettings,
): string {
  const rows = (shotlistData.shotlistRows as ShotRow[] | undefined) ?? [];
  const lines: string[] = [];
  for (const row of rows) {
    if (isShotRowBlank(row)) continue;
    let line = formatShotRowBrief(row, shotlistData.shotlistCinematography, cameraSettings);
    for (const [label, value] of [['音效/音乐', row.audio], ['转场', row.transition], ['备注', row.note]]) {
      if (value?.trim()) line += ` · ${label}：${value.trim()}`;
    }
    const frame = row.frame;
    if (frame) {
      const source = nodes.find((node) => node.id === frame.nodeId);
      const url = (source ? readShotFrameSource(source).url : undefined) ?? frame.url;
      if (url?.trim()) {
        const idx = addImage(`node:${frame.nodeId}`, {
          url,
          filePath: (source?.data.filePath as string | undefined) ?? frame.filePath,
          sourceNodeId: frame.nodeId,
          sourceUrl: source?.data.sourceUrl as string | undefined,
        });
        line += `（${imageLabel(idx)}）`;
      }
    }
    lines.push(line);
  }
  return lines.join('\n');
}

/** 解析 prompt 中的 @{nodeId:label} 引用，返回适合 /chat/completions 的 content 字段
 *  - 仅含文本引用时返回纯字符串
 *  - 含图片引用时返回多模态数组 [{type:"text",text:...}, {type:"image_url",image_url:{url:...}}]
 *  同时返回纯文本版本 textContent，用于空值校验和系统提示拼接
 *  图片节点有蒙版/标注时自动合并到原图 */
export async function resolvePromptToChatContent(rawPrompt: string, options?: { projectId?: string | null; signal?: AbortSignal }): Promise<{
  content: string | Array<{ type: string; text?: string; image_url?: { url: string } }>;
  textContent: string;
}> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  const store = useAppStore.getState();
  const { nodes } = store;
  rawPrompt = expandShotlistRowMentions(rawPrompt, nodes);
  assertNoComfyRefmodMentions(rawPrompt);
  const globalAssets = await loadGlobalDramaAssetsForPrompt(rawPrompt, store);
  signal?.throwIfAborted();
  // groups: 1=@asset  2,3=@drama  4,5=@node
  const chipRegex = /@asset\{([^}]+)\}|@drama\{([^:]+):([^}]+)\}|@\{([^:]+):([^}]+)\}|@image\{(chat-ref-[a-f0-9-]{36}\.(?:png|jpg|webp))\|([^}\r\n]*)\}/g;
  const { imageEntries, imageKeyToIndex, appendImage, addImage, addStoryboardCell } = createPromptImageRegistry();
  const parts: string[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = chipRegex.exec(rawPrompt)) !== null) {
    signal?.throwIfAborted();
    if (match.index > lastIndex) {
      parts.push(rawPrompt.slice(lastIndex, match.index));
    }

    if (match[6] !== undefined) {
      const key = `chat-image:${match[6]}`;
      let idx = imageKeyToIndex.get(key);
      if (idx === undefined) {
        const projectId = options?.projectId === undefined ? store.currentProjectId : options.projectId;
        if (!projectId) throw new Error('缺少参考图所属项目');
        const dataUrl = await readChatImageReference(projectId, match[6], signal);
        idx = appendImage(key, { url: dataUrl });
      }
      // 保留无路径引用，助手调用媒体工具时可以原样传递同一张参考图。
      parts.push(`图片${idx}（参考图引用：${match[0]}）`);
      lastIndex = chipRegex.lastIndex;
      continue;
    }

    if (match[1] !== undefined) {
      const parsed = parseProjectAssetMention(match[1], { encoded: true });
      if (parsed.kind === 'missing') {
        throw new Error(t('参考图引用已失效，请重新选择：{name}', { name: parsed.fileName }));
      }
      const assetName = parsed.kind === 'exchange-file' ? parsed.fileId : parsed.fileName;
      if (getFileCategory(assetName) === 'image') {
        const key = `asset:${match[1]}`;
        let idx = imageKeyToIndex.get(key);
        if (idx === undefined) {
          const projectId = options?.projectId === undefined ? store.currentProjectId : options.projectId;
          idx = appendImage(key, { url: await readPromptAssetImage(match[1], signal, projectId) });
        }
        parts.push(`图片${idx}`);
      }
      lastIndex = chipRegex.lastIndex;
      continue;
    }

    // 短剧资产：有绑图且已出图 → 图片引用；否则 → 单条简介文本（首次生资产图的正常路径）
    if (match[2] !== undefined) {
      const dramaId = match[2];
      const dramaName = match[3] || '';
      const { assetId, referenceImageId, mergeAll, actionId, actionMediaId, voiceClipId } = parseDramaMentionId(dramaId);
      const dramaAsset = findDramaAsset(store.dramaAssets, assetId, globalAssets);
      if (voiceClipId !== undefined) {
        const voice = resolveDramaVoiceRef(dramaAsset, voiceClipId);
        if (!voice) throw new Error(`角色音频引用已失效：${dramaName || '未命名角色'}`);
        parts.push(`${voice.label}（${voice.url}）`);
        lastIndex = chipRegex.lastIndex;
        continue;
      }
      if (actionId !== undefined) {
        const media = resolveDramaActionMediaRef(dramaAsset, actionId, actionMediaId);
        if (!media) throw new Error(`动作素材引用已失效：${dramaName || '未命名动作'}`);
        if (media.kind === 'video') {
          // 文本模型沿用画布视频引用的 URL 文本语义。
          parts.push(`${media.label}（${media.url}）`);
        } else {
          const key = `drama:${dramaId}`;
          const idx = imageKeyToIndex.get(key) ?? appendImage(key, { url: media.url, filePath: media.filePath });
          parts.push(`图片${idx}（${media.label}）`);
        }
        lastIndex = chipRegex.lastIndex;
        continue;
      }
      if (dramaAsset && mergeAll) {
        // 拼图单独编号，前一次只取到主图时，这里还能再试一次。
        const key = `drama-merged:${assetId}`;
        let idx = imageKeyToIndex.get(key);
        if (idx === undefined) {
          const url = await resolveMergedCharacterImage(dramaAsset, nodes);
          signal?.throwIfAborted();
          if (url) idx = appendImage(key, { url });
        }
        if (idx !== undefined) {
          parts.push(`图片${idx}（${dramaAsset.name || dramaName} 全部参考图）`);
          lastIndex = chipRegex.lastIndex;
          continue;
        }
      }
      const imgRef = resolvePromptDramaImageRef(dramaAsset, nodes, referenceImageId, dramaName);
      if (imgRef) {
        const imgNode = nodes.find((n) => n.id === imgRef.imageNodeId);
        const key = `drama:${dramaId}`;
        const idx = imageKeyToIndex.get(key) ?? appendImage(key, { url: imgRef.imageUrl, ...promptImageFields(imgNode?.data) });
        parts.push(`图片${idx}（${dramaAsset?.name || dramaName}）`);
      } else {
        parts.push(dramaAsset ? formatDramaAssetTextBrief(dramaAsset) : dramaName || match[0]);
      }
      lastIndex = chipRegex.lastIndex;
      continue;
    }

    const rawNodeId = match[4];
    const { nodeId, cellIdx } = parseStoryboardCellId(rawNodeId);
    const node = nodes.find((n) => n.id === nodeId);

    // 宫格分镜单元格引用：裁切对应格图片
    if (cellIdx !== null && node && (node.data.type as string) === 'ai-storyboard') {
      let idx = imageKeyToIndex.get(`sbcell:${rawNodeId}`);
      if (idx === undefined) {
        const url = await resolveStoryboardCellImage(node.data as BaseNodeData, cellIdx);
        signal?.throwIfAborted();
        if (url) idx = addStoryboardCell(rawNodeId, url);
      }
      if (idx !== undefined) parts.push(`图片${idx}`);
      lastIndex = chipRegex.lastIndex;
      continue;
    }

    if (!node) {
      parts.push(match[0]);
    } else {
      const nodeType = (node.data.type as string) || '';
      if (nodeType === 'ai-shotlist') {
        parts.push(resolveShotlistMention(node.data as BaseNodeData, nodes, addImage));
        lastIndex = chipRegex.lastIndex;
        continue;
      }
      if (
        nodeType === 'ai-image'
        || nodeType === 'source-image'
        || nodeType === 'ai-storyboard'
        || nodeType === 'ai-director'
        || nodeType === 'ai-panorama'
      ) {
        const imageUrl = promptNodeImageUrl(node.data);
        if (imageUrl) {
          const key = `node:${nodeId}`;
          const idx = imageKeyToIndex.get(key) ?? appendImage(key, { url: imageUrl, ...promptImageFields(node.data) });
          parts.push(`图片${idx}`);
        }
        if (nodeType === 'ai-director' && Array.isArray(node.data.directorCaptureUrls)) {
          for (const [i, url] of (node.data.directorCaptureUrls as string[]).entries()) {
            if (typeof url !== 'string' || !url.trim() || url === imageUrl) continue;
            const key = `node:${nodeId}:cap:${i}`;
            const idx = imageKeyToIndex.get(key) ?? appendImage(key, { url });
            parts.push(`图片${idx}`);
          }
        }
      } else {
        const output = node.data.output as string | undefined;
        if (typeof output === 'string' && output.trim()) {
          parts.push(output);
        } else {
          const videoUrl = node.data.videoUrl as string | undefined;
          if (typeof videoUrl === 'string' && videoUrl.trim()) {
            parts.push(videoUrl);
          } else {
            const audioUrl = node.data.audioUrl as string | undefined;
            if (typeof audioUrl === 'string' && audioUrl.trim()) {
              parts.push(audioUrl);
            }
          }
        }
      }
    }
    lastIndex = chipRegex.lastIndex;
  }

  if (lastIndex < rawPrompt.length) {
    parts.push(rawPrompt.slice(lastIndex));
  }

  signal?.throwIfAborted();
  const textContent = parts.join('').trim();
  assertNoComfyRefmodMentions(textContent);

  if (imageEntries.length === 0) {
    return { content: textContent || rawPrompt.trim(), textContent: textContent || rawPrompt.trim() };
  }

  const imageUrls = await Promise.all(
    imageEntries.map(async (entry) => {
      const url = await resolveNodeImageUrl(entry.url, entry.filePath);
      signal?.throwIfAborted();
      try {
        return await mergePromptImageOverlays(url, entry);
      } catch (err) {
        console.error('[aiService] Failed to merge overlays:', err);
        return url;
      }
    }),
  );
  signal?.throwIfAborted();

  const contentArr: Array<{ type: string; text?: string; image_url?: { url: string } }> = [];
  if (textContent) {
    contentArr.push({ type: 'text', text: textContent });
  }
  for (const url of imageUrls) {
    contentArr.push({ type: 'image_url', image_url: { url } });
  }

  return { content: contentArr, textContent: textContent || rawPrompt.trim() };
}

/** 仅供本次请求编译使用，不持久化；同一媒体可同时属于多个角色。 */
export interface PromptCharacterBinding {
  id: string;
  name: string;
  usage: 'appearance' | 'action' | CharacterVoiceKind;
}

export type PromptMediaSegment = string | {
  reference: MediaReference;
  character?: PromptCharacterBinding;
};

export interface PromptMediaReferences {
  prompt: string;
  references: MediaReference[];
  imageUrls: string[];
  videoUrls: string[];
  audioUrls: string[];
  segments?: PromptMediaSegment[];
  scriptImagesExpanded?: true;
}

const VIDEO_AUDIO_KINDS = ['video', 'audio'] as const;
type VideoAudioKind = (typeof VIDEO_AUDIO_KINDS)[number];

function promptMediaRole(kind: VideoAudioKind): MediaReference['role'] {
  return kind === 'audio' ? 'reference_audio' : 'reference';
}

function promptNodeMediaReference(kind: VideoAudioKind, url: string, nodeId: string, data: BaseNodeData): MediaReference {
  return {
    kind,
    url,
    origin: 'prompt',
    role: promptMediaRole(kind),
    sourceNodeId: nodeId,
    filePath: data.filePath,
    sourceUrl: data.sourceUrl,
  };
}

/** 收集提示词中直接 @ 的视频/音频节点和角色音频，不改变提示词文本。 */
export function collectPromptNodeMediaUrls(
  rawPrompt: string,
  loadedGlobalAssets?: readonly DramaAsset[],
): Pick<PromptMediaReferences, 'references' | 'videoUrls' | 'audioUrls'> {
  const store = useAppStore.getState();
  const { nodes, dramaAssets } = store;
  const globalAssets = loadedGlobalAssets ?? listGlobalDramaAssets(store);
  rawPrompt = expandShotlistRowMentions(rawPrompt, nodes);
  const references: MediaReference[] = [];

  for (const match of rawPrompt.matchAll(/@drama\{([^:]+):([^}]+)\}|@\{([^:]+):[^}]+\}/g)) {
    if (match[1] !== undefined) {
      const { assetId, voiceClipId } = parseDramaMentionId(match[1]);
      if (voiceClipId === undefined) continue;
      const voice = resolveDramaVoiceRef(findDramaAsset(dramaAssets, assetId, globalAssets), voiceClipId);
      if (!voice) throw new Error(`角色音频引用已失效：${match[2] || '未命名角色'}`);
      references.push({ kind: 'audio', url: voice.url, filePath: voice.filePath, origin: 'prompt', role: 'reference_audio' });
      continue;
    }
    const rawNodeId = match[3];
    if (rawNodeId.includes('/cell/')) continue;
    const node = nodes.find((item) => item.id === rawNodeId);
    if (!node) continue;

    for (const kind of VIDEO_AUDIO_KINDS) {
      const value = kind === 'video' ? node.data.videoUrl : node.data.audioUrl;
      const url = typeof value === 'string' ? value.trim() : '';
      if (url) references.push(promptNodeMediaReference(kind, url, rawNodeId, node.data));
    }
  }

  const media = toLegacyReferenceMedia(mergeMediaReferences([], references));
  return {
    references: media.references,
    videoUrls: media.videoUrls,
    audioUrls: media.audioUrls,
  };
}

/** 解析 prompt 中的 @{nodeId:label} 引用，按需把视频/音频节点提取为独立媒体参数。 */
async function prepareScriptImages(raw: string, store: ReturnType<typeof useAppStore.getState>, signal?: AbortSignal) {
  const scripts = referencedScripts(raw, store.nodes)
    .filter((script) => script.hasGeneratedSupplement || script.mentions.length);
  const mentions = scripts.flatMap((script) => script.mentions);
  const globalSource = [raw, ...mentions.filter(({ reference }) => reference?.kind === 'drama').map(({ token }) => token)].join('\n');
  const globalAssets = await loadGlobalDramaAssetsForPrompt(globalSource, store);
  signal?.throwIfAborted();
  if (!scripts.length) return { prompt: raw, globalAssets };

  const directAssetTokens = new Set(raw.match(/@asset\{[^}\r\n]+\}/g) ?? []);
  const allowedPaths = new Set<string>();
  const localPaths: string[] = [];
  for (const { token, reference } of mentions) {
    if (reference?.kind !== 'asset' || directAssetTokens.has(token)) continue;
    const parsed = parseProjectAssetMention(reference.id, { encoded: false });
    if (parsed.kind === 'project') {
      allowedPaths.add(reference.id);
    } else if (parsed.kind === 'local') {
      localPaths.push(reference.id);
    }
  }
  const paths = [...new Set(localPaths)];
  if (paths.length) {
    const { getAssetIndexesByPaths } = await import('../indexedDbService');
    const owner = store.projects.find(({ id }) => id === store.currentProjectId)?.parentId;
    for (let start = 0; start < paths.length; start += 128) {
      const chunk = paths.slice(start, start + 128);
      const indexes = await getAssetIndexesByPaths(chunk);
      signal?.throwIfAborted();
      indexes.forEach((record, index) => {
        if (record?.status === 'online' && (record.source !== 'project'
          || record.projectId === store.currentProjectId || (owner && record.projectId === owner))) allowedPaths.add(chunk[index]);
      });
    }
  }

  // 字面引用延迟还原，避免下游扫描把代码示例和第二层引用误当真实素材。
  const literalPrefix = `\uE100${crypto.randomUUID()}:`;
  const literalTokens: string[] = [];
  const protect = (text: string) => `${literalPrefix}${literalTokens.push(text) - 1}\uE101`;
  const restore = (text: string) => text.replace(new RegExp(`${literalPrefix}(\\d+)\uE101`, 'g'),
    (token, index: string) => literalTokens[Number(index)] ?? token);
  const nestedCells = new Map<string, string>();
  const nodes = new Map(store.nodes.map((node) => [node.id, node]));
  const unavailable = (name: string) => new Error(t('参考图引用已失效：{name}', { name }));
  const render = ({ token, label, literal, reference }: typeof mentions[number]): string => {
    if (literal) return protect(token);
    if (!reference) return protect(label);
    if (reference.kind === 'chat') return token;
    if (reference.kind === 'asset') {
      if (!directAssetTokens.has(token) && !allowedPaths.has(reference.id)) throw unavailable(label);
      return token;
    }
    if (reference.kind === 'node') {
      const nodeId = scriptImageNodeId(reference.id);
      const node = nodes.get(nodeId);
      if (nodeId !== reference.id) nestedCells.set(reference.id, label);
      else if (!node || (!promptNodeImageUrl(node.data) && !node.data.directorCaptureUrls?.some((url) => typeof url === 'string' && url.trim()))) {
        throw unavailable(label);
      }
      return token;
    }
    const { assetId, referenceImageId, actionId, actionMediaId, mergeAll } = parseDramaMentionId(reference.id);
    const asset = findDramaAsset(store.dramaAssets, assetId, globalAssets);
    if (actionId !== undefined) {
      const media = resolveDramaActionMediaRef(asset, actionId, actionMediaId);
      if (!media) throw unavailable(label);
      return media.kind === 'video' ? protect(label) : token;
    }
    if (!asset || (!resolveDramaAssetImageRef(asset, store.nodes, referenceImageId)
      && !(mergeAll && collectCharacterReferenceUrls(asset, store.nodes).length))) throw unavailable(label);
    return token;
  };
  let cursor = 0;
  const parts = scripts.map((script) => {
    const prefix = raw.slice(cursor, script.start);
    cursor = script.end;
    let position = 0;
    const body = script.mentions.map((mention) => {
      const text = script.body.slice(position, mention.start);
      position = mention.end;
      return text + render(mention);
    }).join('') + script.body.slice(position);
    return prefix + body;
  });
  return { prompt: parts.join('') + raw.slice(cursor), globalAssets, restore, nestedCells };
}

async function resolvePromptReferences(
  rawPrompt: string,
  extractMediaReferences: boolean,
  preserveBindings = false,
  preferLocalImages = false,
  cameraSettings?: CameraGenerationSettings,
  signal?: AbortSignal,
  includeScriptImages = false,
  metadataOnly = false,
): Promise<PromptMediaReferences> {
  signal?.throwIfAborted();
  const store = useAppStore.getState();
  const { nodes } = store;
  rawPrompt = expandShotlistRowMentions(rawPrompt, nodes, { cameraSettings });
  assertNoComfyRefmodMentions(rawPrompt);
  const scriptInput = includeScriptImages ? await prepareScriptImages(rawPrompt, store, signal) : undefined;
  const globalAssets = scriptInput?.globalAssets ?? await loadGlobalDramaAssetsForPrompt(rawPrompt, store);
  rawPrompt = scriptInput?.prompt ?? rawPrompt;
  signal?.throwIfAborted();
  const { imageEntries, imageKeyToIndex, appendImage, addImage, addStoryboardCell } = createPromptImageRegistry();
  const mediaReferences: MediaReference[] = [];
  // groups: 1=@asset  2,3=@drama  4,5=@node
  const chipRegex = /@asset\{([^}]+)\}|@drama\{([^:]+):([^}]+)\}|@\{([^:]+):([^}]+)\}|@image\{(chat-ref-[a-f0-9-]{36}\.(?:png|jpg|webp))\|([^}\r\n]*)\}/g;

  const chatImages = new Map<string, string>();
  for (const image of parseChatImageReferences(rawPrompt)) {
    if (chatImages.has(image.fileName)) continue;
    if (!store.currentProjectId) throw new Error('缺少参考图所属项目');
    chatImages.set(image.fileName, metadataOnly ? `metadata:chat-image:${image.fileName}`
      : await readChatImageReference(store.currentProjectId, image.fileName, signal));
    signal?.throwIfAborted();
  }

  const assetImageMap = new Map<string, string>();
  const assetMediaMap = new Map<string, { kind: 'video' | 'audio'; url: string; filePath: string }>();
  for (const m of rawPrompt.matchAll(/@asset\{([^}]+)\}/g)) {
    const parsed = parseProjectAssetMention(m[1], { encoded: true });
    if (parsed.kind === 'missing') {
      throw new Error(t('参考图引用已失效，请重新选择：{name}', { name: parsed.fileName }));
    }
    const name = parsed.kind === 'exchange-file' ? parsed.fileId : parsed.fileName;
    const category = getFileCategory(name);
    if (extractMediaReferences && (category === 'video' || category === 'audio') && !assetMediaMap.has(m[1])) {
      let resolvedPath: string | null = null;
      if (parsed.kind === 'project') {
        resolvedPath = await resolveProjectAssetMentionFilePath(parsed, store.currentProjectId, signal);
        if (!resolvedPath) throw new Error(t('参考图引用已失效，请重新选择：{name}', { name }));
      } else if (parsed.kind === 'local') {
        resolvedPath = parsed.path;
      }
      if (resolvedPath) {
        assetMediaMap.set(m[1], { kind: category, url: await getAssetUrlFromPath(resolvedPath), filePath: resolvedPath });
        signal?.throwIfAborted();
      }
    }
    if (category === 'image' && !assetImageMap.has(m[1])) {
      assetImageMap.set(m[1], await readPromptAssetImage(m[1], signal, store.currentProjectId, metadataOnly));
    }
  }

  // 预扫描宫格分镜单元格引用，提前裁切各格图片
  const sbCellImageMap = new Map<string, string>();
  for (const m of rawPrompt.matchAll(/@\{([^:]+):([^}]+)\}/g)) {
    const rawNodeId = m[1];
    if (rawNodeId.includes('/cell/') && !sbCellImageMap.has(rawNodeId)) {
      const { nodeId, cellIdx } = parseStoryboardCellId(rawNodeId);
      if (cellIdx !== null) {
        const sbNode = nodes.find((n) => n.id === nodeId);
        if (sbNode && (sbNode.data.type as string) === 'ai-storyboard') {
          const url = await resolveStoryboardCellImage(sbNode.data as BaseNodeData, cellIdx, metadataOnly ? rawNodeId : undefined);
          signal?.throwIfAborted();
          if (url) sbCellImageMap.set(rawNodeId, url);
        }
      }
    }
  }
  for (const [id, name] of scriptInput?.nestedCells ?? []) {
    if (!sbCellImageMap.has(id)) throw new Error(t('参考图引用已失效：{name}', { name }));
  }

  // 下面是同步 replace，@drama{id#all} 的拼图得先异步做好
  const dramaMergedMap = new Map<string, string>();
  for (const m of rawPrompt.matchAll(/@drama\{([^:]+):([^}]+)\}/g)) {
    const { assetId, mergeAll } = parseDramaMentionId(m[1]);
    if (!mergeAll || dramaMergedMap.has(m[1])) continue;
    const asset = findDramaAsset(store.dramaAssets, assetId, globalAssets);
    if (!asset) continue;
    if (metadataOnly) {
      if (collectCharacterReferenceUrls(asset, nodes).length >= 2) dramaMergedMap.set(m[1], `metadata:drama-merged:${m[1]}`);
      continue;
    }
    const merged = await resolveMergedCharacterImage(
      asset,
      nodes as Array<{ id: string; data?: Record<string, unknown> }>,
    );
    signal?.throwIfAborted();
    if (merged) dramaMergedMap.set(m[1], merged);
  }

  const videoKeyToIndex = new Map<string, number>();
  const audioKeyToIndex = new Map<string, number>();
  const addMedia = (kind: VideoAudioKind, key: string, createReference: () => MediaReference): number => {
    const indices = kind === 'video' ? videoKeyToIndex : audioKeyToIndex;
    const existing = indices.get(key);
    if (existing !== undefined) return existing;
    const index = indices.size + 1;
    indices.set(key, index);
    mediaReferences.push(createReference());
    return index;
  };

  // 仅把解析器生成的媒体位置编码为临时占位符，不重写用户正文中的「图片N」。
  const useMediaTokens = preserveBindings || !!scriptInput?.restore;
  const tokenPrefix = useMediaTokens ? `\uE000${crypto.randomUUID()}:` : '';
  const tokens: Array<{ kind: MediaReference['kind']; index: number; character?: PromptCharacterBinding; cellId?: string }> = [];
  const mediaLabel = (kind: MediaReference['kind'], index: number, character?: PromptCharacterBinding, cellId?: string): string => {
    if (!useMediaTokens) return `${kind === 'image' ? '图片' : kind === 'video' ? '视频' : '音频'}${index}`;
    tokens.push({ kind, index, character, cellId });
    return `${tokenPrefix}${tokens.length - 1}\uE001`;
  };

  const prompt = rawPrompt.replace(
    chipRegex,
    (
      _match,
      assetEnc: string | undefined,
      dramaId: string | undefined,
      dramaName: string | undefined,
      rawNodeId: string | undefined,
      _nodeName: string | undefined,
      chatImageFileName: string | undefined,
    ) => {
    if (chatImageFileName !== undefined) {
      const url = chatImages.get(chatImageFileName);
      if (!url) throw new Error('参考图已不可用，请重新上传');
      return mediaLabel('image', addImage(`chat-image:${chatImageFileName}`, { url }));
    }
    if (assetEnc !== undefined) {
      const media = assetMediaMap.get(assetEnc);
      if (media) {
        const idx = addMedia(media.kind, `asset:${assetEnc}`, () => ({
          ...media, origin: 'prompt', role: promptMediaRole(media.kind),
        }));
        return mediaLabel(media.kind, idx);
      }
      const dataUrl = assetImageMap.get(assetEnc);
      if (!dataUrl) return '';
      const key = `asset:${assetEnc}`;
      const idx = imageKeyToIndex.get(key) ?? appendImage(key, { url: dataUrl });
      return mediaLabel('image', idx);
    }

    if (dramaId !== undefined) {
      const { assetId, referenceImageId, actionId, actionMediaId, voiceClipId } = parseDramaMentionId(dramaId);
      const asset = findDramaAsset(store.dramaAssets, assetId, globalAssets);
      const characterBinding = (usage: PromptCharacterBinding['usage']): PromptCharacterBinding | undefined =>
        asset?.kind === 'character' ? { id: asset.id, name: asset.name, usage } : undefined;
      if (voiceClipId !== undefined) {
        const voice = resolveDramaVoiceRef(asset, voiceClipId);
        if (!voice) throw new Error(`角色音频引用已失效：${dramaName || '未命名角色'}`);
        if (!extractMediaReferences) return voice.url;
        const idx = addMedia('audio', `drama:${dramaId}`, () => ({
          kind: 'audio', url: voice.url, filePath: voice.filePath, origin: 'prompt', role: 'reference_audio',
        }));
        return mediaLabel('audio', idx, characterBinding(voice.kind));
      }
      if (actionId !== undefined) {
        const media = resolveDramaActionMediaRef(asset, actionId, actionMediaId);
        if (!media) throw new Error(`动作素材引用已失效：${dramaName || '未命名动作'}`);
        const key = `drama:${dramaId}`;
        if (media.kind !== 'video') {
          return mediaLabel('image', addImage(key, { url: media.url, filePath: media.filePath }), characterBinding('action'));
        }
        if (!extractMediaReferences) return media.url;
        const idx = addMedia('video', key, () => ({
          kind: 'video', url: media.url, filePath: media.filePath, origin: 'prompt', role: 'reference',
        }));
        return mediaLabel('video', idx, characterBinding('action'));
      }
      const mergedUrl = dramaMergedMap.get(dramaId);
      if (mergedUrl) {
        const key = `drama:${dramaId}`;
        const idx = imageKeyToIndex.get(key) ?? appendImage(key, { url: mergedUrl });
        return mediaLabel('image', idx, characterBinding('appearance'));
      }
      const imgRef = resolvePromptDramaImageRef(asset, nodes, referenceImageId, dramaName);
      if (imgRef) {
        const imgNode = nodes.find((n) => n.id === imgRef.imageNodeId);
        const key = `drama:${dramaId}`;
        const idx = imageKeyToIndex.get(key) ?? appendImage(key, {
          url: imgRef.imageUrl,
          ...promptImageFields(imgNode?.data),
          sourceNodeId: imgRef.imageNodeId,
          sourceUrl: imgNode?.data?.sourceUrl || undefined,
        });
        return mediaLabel('image', idx, characterBinding('appearance'));
      }
      return asset ? formatDramaAssetTextBrief(asset) : dramaName || '';
    }

    if (!rawNodeId) return '';

    // 宫格分镜单元格引用：使用预裁切好的图
    if (rawNodeId.includes('/cell/')) {
      const sbUrl = sbCellImageMap.get(rawNodeId);
      if (sbUrl) {
        const key = `sbcell:${rawNodeId}`;
        const idx = imageKeyToIndex.get(key) ?? addStoryboardCell(rawNodeId, sbUrl);
        return mediaLabel('image', idx, undefined, rawNodeId);
      }
      return '';
    }
    const node = nodes.find((n) => n.id === rawNodeId);
    if (!node) return '';

    const nodeType = (node.data.type as string) || '';

    if (nodeType === 'ai-shotlist') {
      return resolveShotlistMention(node.data as BaseNodeData, nodes, addImage, (index) => mediaLabel('image', index), cameraSettings);
    }

    if (
      nodeType === 'ai-image'
      || nodeType === 'source-image'
      || nodeType === 'ai-storyboard'
      || nodeType === 'ai-director'
      || nodeType === 'ai-panorama'
      || nodeType === 'ai-animation'
    ) {
      const imageUrl = promptNodeImageUrl(node.data);
      if (!imageUrl) {
        if (nodeType === 'ai-director' && Array.isArray(node.data.directorCaptureUrls)) {
          const first = (node.data.directorCaptureUrls as string[]).find((u) => typeof u === 'string' && u.trim());
          if (first) {
            const key = `node:${rawNodeId}:cap0`;
            const idx = imageKeyToIndex.get(key) ?? appendImage(key, { url: first, sourceNodeId: rawNodeId });
            return mediaLabel('image', idx);
          }
        }
        return '';
      }
      const key = `node:${rawNodeId}`;
      const idx = imageKeyToIndex.get(key) ?? appendImage(key, {
        url: imageUrl,
        ...promptImageFields(node.data),
        sourceNodeId: rawNodeId,
        sourceUrl: node.data.sourceUrl || undefined,
      });
      if (nodeType === 'ai-director' && Array.isArray(node.data.directorCaptureUrls)) {
        for (const [i, url] of (node.data.directorCaptureUrls as string[]).entries()) {
          if (typeof url !== 'string' || !url.trim() || url === imageUrl) continue;
          const capKey = `node:${rawNodeId}:cap:${i}`;
          if (!imageKeyToIndex.has(capKey)) {
            appendImage(capKey, { url, sourceNodeId: rawNodeId });
          }
        }
      }
      return mediaLabel('image', idx);
    }

    if (getGenerationNodeType(nodeType) === 'ai-text' || nodeType === 'ai-agent') {
      const output = node.data.output as string | undefined;
      if (typeof output === 'string' && output.trim()) return output;
      return '';
    }

    for (const kind of VIDEO_AUDIO_KINDS) {
      const url = kind === 'video' ? node.data.videoUrl : node.data.audioUrl;
      if (typeof url !== 'string' || !url.trim()) continue;
      if (!extractMediaReferences) return url;
      const idx = addMedia(kind, rawNodeId, () => promptNodeMediaReference(kind, url.trim(), rawNodeId, node.data));
      return mediaLabel(kind, idx);
    }

    return '';
  }).trim();

  const imageReferences = await Promise.all(
    imageEntries.map(async (entry) => {
      const url = preferLocalImages && entry.filePath && isRemoteMediaUrl(entry.url)
        ? await getAssetUrlFromPath(entry.filePath)
        : await resolveNodeImageUrl(entry.url, entry.filePath);
      signal?.throwIfAborted();
      const hasOverlays = Boolean(entry.mattingMask || entry.annotation || entry.annotationLayer);
      let resolvedUrl = url;
      if (metadataOnly) {
        if (hasOverlays) resolvedUrl = `metadata:image-overlay:${entry.sourceNodeId ?? url}`;
      } else {
        try {
          resolvedUrl = await mergePromptImageOverlays(url, entry);
        } catch (err) {
          console.error('[aiService] Failed to merge overlays:', err);
        }
      }
      signal?.throwIfAborted();
      const sourceUrl = !preferLocalImages && !hasOverlays && entry.sourceUrl?.trim()
        ? entry.sourceUrl.trim()
        : undefined;
      const reachableSourceUrl = sourceUrl && (
        sourceUrl === entry.url
          ? url === sourceUrl
          : metadataOnly || await imageUrlReachable(sourceUrl, undefined, signal)
      )
        ? sourceUrl
        : undefined;
      return {
        kind: 'image',
        url: resolvedUrl,
        origin: 'prompt',
        role: 'reference',
        sourceNodeId: entry.sourceNodeId,
        filePath: entry.filePath,
        sourceUrl: reachableSourceUrl,
      } satisfies MediaReference;
    }),
  );
  signal?.throwIfAborted();

  const media = toLegacyReferenceMedia(mergeMediaReferences(imageReferences, mediaReferences));
  const segments: PromptMediaSegment[] = [];
  let resolvedPrompt = prompt;
  if (useMediaTokens) {
    const byKind = {
      image: imageReferences,
      video: mediaReferences.filter((reference) => reference.kind === 'video'),
      audio: mediaReferences.filter((reference) => reference.kind === 'audio'),
    };
    const uniqueUrls = { image: media.imageUrls, video: media.videoUrls, audio: media.audioUrls };
    let position = 0;
    resolvedPrompt = prompt.replace(new RegExp(`${tokenPrefix}(\\d+)\uE001`, 'g'), (token, rawIndex: string, offset: number) => {
      segments.push(prompt.slice(position, offset));
      const binding = tokens[Number(rawIndex)];
      const reference = binding && byKind[binding.kind][binding.index - 1];
      if (!reference) throw new Error('媒体引用解析失败，请重新选择素材');
      // 共用覆盖图的格子只发一张图，每个引用仍保留用户点选的那个格子。
      segments.push({ reference: binding.cellId ? { ...reference, sourceNodeId: binding.cellId } : reference,
        character: binding.character });
      position = offset + token.length;
      const index = scriptInput?.restore ? uniqueUrls[binding.kind].indexOf(reference.url) + 1 || binding.index : binding.index;
      return `${binding.kind === 'image' ? '图片' : binding.kind === 'video' ? '视频' : '音频'}${index}`;
    });
    segments.push(prompt.slice(position));
  }
  assertNoComfyRefmodMentions(resolvedPrompt);
  const restore = scriptInput?.restore;
  return {
    prompt: restore ? restore(resolvedPrompt) : resolvedPrompt,
    references: media.references,
    imageUrls: media.imageUrls,
    videoUrls: media.videoUrls,
    audioUrls: media.audioUrls,
    ...(preserveBindings ? { segments: restore ? segments.map((segment) => typeof segment === 'string' ? restore(segment) : segment) : segments } : {}),
    ...(restore ? { scriptImagesExpanded: true as const } : {}),
  };
}

/** 图片生成兼容入口：图片 URL 独立提取，视频/音频仍按旧行为内联到 prompt。 */
export async function resolvePromptWithImageRefs(
  rawPrompt: string,
  options: {
    preferLocalImages?: boolean;
    preserveBindings?: boolean;
    cameraSettings?: CameraGenerationSettings;
    signal?: AbortSignal;
    includeScriptImages?: boolean;
    /** 仅核对引用身份，跳过图片读取、裁切和标注合成。 */
    metadataOnly?: boolean;
  } = {},
): Promise<{ prompt: string; imageUrls: string[]; segments?: PromptMediaSegment[] }> {
  const result = await resolvePromptReferences(rawPrompt, false, options.preserveBindings, options.preferLocalImages,
    options.cameraSettings, options.signal, options.includeScriptImages, options.metadataOnly);
  return { prompt: result.prompt, imageUrls: options.preferLocalImages
    ? getMediaReferenceUrls(result.references, 'image', 'local') : result.imageUrls,
    ...(result.segments ? { segments: result.segments } : {}) };
}

/** 视频生成入口：提取图片、视频和音频引用。 */
export async function resolvePromptWithMediaRefs(rawPrompt: string, options: {
  preserveBindings?: boolean;
  preferLocalMedia?: boolean;
  cameraSettings?: CameraGenerationSettings;
  signal?: AbortSignal;
  includeScriptImages?: boolean;
  /** 只收集媒体身份，跳过原图读取、图片探测与派生图像处理。 */
  metadataOnly?: boolean;
} = {}): Promise<PromptMediaReferences> {
  // 图片仍经过既有蒙版/标注合成；不能用原 filePath 覆盖已生成的本地合成图。
  const resolved = await resolvePromptReferences(rawPrompt, true, options.preserveBindings, options.preferLocalMedia,
    options.cameraSettings, options.signal, options.includeScriptImages, options.metadataOnly);
  if (!options.preferLocalMedia) return resolved;
  const references = await Promise.all(resolved.references.map(async (reference) =>
    reference.filePath && isRemoteMediaUrl(reference.url)
      ? { ...reference, url: await getAssetUrlFromPath(reference.filePath) } : reference));
  const byOriginalUrl = new Map(resolved.references.map((reference, index) => [`${reference.kind}:${reference.url}`, references[index]]));
  return {
    ...resolved,
    ...toLegacyReferenceMedia(references),
    ...(resolved.segments ? { segments: resolved.segments.map((segment) => typeof segment === 'string' ? segment : {
      ...segment, reference: byOriginalUrl.get(`${segment.reference.kind}:${segment.reference.url}`) ?? segment.reference,
    }) } : {}),
  };
}
