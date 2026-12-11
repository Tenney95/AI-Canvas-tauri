/**
 * Clipboard slice — copy / paste nodes including external content from OS clipboard
 */
import { t } from '../i18n';

import type { Edge, Node } from '@xyflow/react';
import type { StateCreator } from 'zustand';
import type { AppState } from './useAppStore';
import type { BaseNodeData, NodeGroup, ShotFrameBinding } from '../types';
import { generateId, computeImageNodeDimensions, blobToDataUrl } from './store.utils';
import { textNodeHeight } from '../utils/num';
import * as fileService from '../services/fileService';
import { copyNodeMedia, needsNodeMediaCopy, discardCopiedNodeMedia, snapshotShotlistBinding } from '../services/nodeMediaCopy';
import { registerCanvasImport, isCanvasDerivationFresh, completeCanvasDerivation, canvasMediaImportsPaused,
  trackCanvasMediaImport } from '../services/canvasDerivationGuard';
import { AI_APP_COPY_MESSAGE, assertAiAppNodeInsertion, isAiAppNode } from '../services/aiApps/aiAppCreation';
import { collectCanvasDescendantIds } from '../utils/canvasHierarchy';
import { clearGroupLayoutData } from '../utils/groupCollapseLayout';
import { FILE_EXT_IMAGE, FILE_EXT_VIDEO, FILE_EXT_AUDIO } from '../utils/sourceFileType';
import { appendExplicitGroupMembers, appendPreparedNodes, prepareDuplicateNodeData } from './nodes/nodeLifecycle';

import type { CanvasContext } from '../types/project';
import { getProjectDataDir, stripVerbatimPrefix } from '../services/fs/core';
import { getRelativeAssetPath } from '../services/fs/assetIndex';
import { readNativeProjectSelection } from '../services/indexedDb/nativeProjectRepository';
import { mediaFileAllocationKey, prepareNamedImagePlacement } from '../services/indexedDb/mediaRelocations';
import { inspectFiles } from '../services/ai/nativeMedia/nativeMediaDisplay';
import { isNativeNamedImagePath } from '../services/ai/nativeMedia/nativeMediaContentPath';
import { decodeDataUrlBytesAsync } from '../services/mediaDataUrl';

const GENERATION_DRAFT_TYPES = new Set<BaseNodeData['type']>([
  'ai-text', 'ai-image', 'ai-video', 'ai-audio', 'ai-animation', 'ai-panorama',
]);

export interface ClipboardSlice {
  clipboard: {
    nodes: Node<BaseNodeData>[];
    groups: NodeGroup[];
    /** 旧剪贴板可能没有连线快照。 */
    edges?: Edge[];
    /** 复制时所在项目；粘贴到别的项目时需要把媒体文件复制过来 */
    projectId: string | null;
  };
  copySelectedNodes: () => boolean;
  duplicateSelectedNodes: () => Promise<void>;
  pasteNodes: (position: { x: number; y: number }, mode?: 'duplicate') => Promise<void>;
  pasteExternalContent: (position: { x: number; y: number }) => Promise<void>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pasteExternalFromDataTransfer: (dt: any, position: { x: number; y: number }, maxItems?: number, actionName?: string) => Promise<void>;
}

// ---- helper: 粘贴媒体落盘与节点构造 ----

interface PastedMedia {
  url: string;
  filePath?: string;
  fileName?: string;
  clipboardProof?: { nodeId: string; artifactId: string; relativePath: string; storageRootRef: string; sha256: string; bytes: number };
}

/** mime 子类型 → 文件扩展名（仅列出不一致的） */
const EXT_BY_MIME_SUBTYPE: Record<string, string> = { jpeg: 'jpg', 'svg+xml': 'svg', mpeg: 'mp3' };

/** 从 dataUrl 的 mime 推断扩展名 */
function extFromDataUrl(dataUrl: string, fallback: string): string {
  const m = dataUrl.match(/^data:\w+\/([\w+.-]+)[;,]/);
  if (!m) return fallback;
  const sub = m[1].toLowerCase();
  return EXT_BY_MIME_SUBTYPE[sub] || sub;
}

/**
 * 将粘贴的 dataUrl 媒体落盘到项目数据目录（与上传走同一套保存逻辑），
 * 返回节点媒体字段。非 Tauri 环境 / 无项目 / 写盘失败时回退为内存 dataUrl。
 */
async function proveNativeClipboardImage(context: CanvasContext, filePath: string, dataUrl: string,
  assertCurrent?: () => void): Promise<PastedMedia['clipboardProof']> {
  const selection = await readNativeProjectSelection(context.projectId, context.canvasId);
  const directory = await getProjectDataDir(context.canvasId);
  if (!directory || !/^(?:[a-z]:\/|\/\/)/i.test(stripVerbatimPrefix(directory).replace(/\\/g, '/'))
    || selection?.project.id !== context.projectId || selection.canvas?.id !== context.canvasId
    || selection.canvas.storageRootRef !== selection.project.storageRootRef) return;
  const relativePath = getRelativeAssetPath(filePath, directory);
  if (!isNativeNamedImagePath(relativePath)) return;
  const rows = await inspectFiles(directory, [relativePath]);
  const [proof] = rows;
  if (rows.length !== 1 || proof.path !== relativePath || !Number.isSafeInteger(proof.bytes)
    || proof.bytes <= 0 || proof.bytes > 30 * 1024 * 1024) return;
  // The native result has to match the bytes accepted from clipboard; a
  // same-name file swapped by another process cannot acquire this proof.
  const bytes = await decodeDataUrlBytesAsync(dataUrl, { expectedBytes: proof.bytes, maxBytes: 30 * 1024 * 1024, label: 'clipboard image' });
  const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(bytes))), (b) => b.toString(16).padStart(2, '0')).join('');
  if (sha256 !== proof.sha256 || bytes.byteLength !== proof.bytes
    || mediaFileAllocationKey(filePath) !== mediaFileAllocationKey(directory + '/' + relativePath)) return;
  assertCurrent?.();
  const nodeId = `node-${generateId()}`, artifactId = `native-clipboard-image-${crypto.randomUUID()}`;
  const storageRootRef = selection.project.storageRootRef;
  await prepareNamedImagePlacement({ projectId: context.projectId, rootRef: storageRootRef, ownerNodeId: nodeId,
    artifactId, sha256, bytes: proof.bytes }, relativePath, relativePath, true);
  assertCurrent?.();
  return { nodeId, artifactId, relativePath, storageRootRef, sha256, bytes: proof.bytes };
}

async function persistPastedMedia(
  projectId: string | null,
  dataUrl: string,
  label: string,
  fallbackExt: string,
  assertCurrent?: () => void,
  nativeClipboardContext?: CanvasContext,
): Promise<PastedMedia> {
  assertCurrent?.();
  if (projectId) {
    try {
      const fileName = fileService.buildNodeFileName(label, extFromDataUrl(dataUrl, fallbackExt), 'paste');
      const imageContext = /^data:image\/(?:png|jpe?g|webp);/i.test(dataUrl) ? nativeClipboardContext : undefined;
      const saved = assertCurrent || imageContext
        ? await fileService.saveDataUrlToProjectData(dataUrl, projectId, fileName,
          { assertCurrent, deduplicateByContent: false, throwOnError: true })
        : await fileService.saveDataUrlToProjectData(dataUrl, projectId, fileName);
      assertCurrent?.();
      if (saved?.assetUrl) {
        const savedName = saved.filePath.replace(/\\/g, '/').split('/').pop() || fileName;
        const clipboardProof = imageContext && await proveNativeClipboardImage(imageContext, saved.filePath, dataUrl, assertCurrent)
          .catch(() => undefined);
        assertCurrent?.();
        return { url: saved.assetUrl, filePath: saved.filePath, fileName: savedName, clipboardProof };
      }
    } catch { /* 落盘失败 → 回退内存态 */ }
  }
  assertCurrent?.();
  return { url: dataUrl };
}

const PASTED_MEDIA_URL_FIELD = {
  'ai-image': 'imageUrl',
  'ai-video': 'videoUrl',
  'ai-audio': 'audioUrl',
} as const;
const PASTED_AUDIO_DIMENSIONS = { nodeWidth: 260, nodeHeight: 140 };

function createPastedMediaNode(
  id: string,
  type: keyof typeof PASTED_MEDIA_URL_FIELD,
  position: Node<BaseNodeData>['position'],
  label: string,
  media: PastedMedia,
  imageDimensions?: Awaited<ReturnType<typeof computeImageNodeDimensions>>,
): Node<BaseNodeData> {
  const proof = type === 'ai-image' ? media.clipboardProof : undefined;
  return {
    id: proof?.nodeId ?? id,
    type,
    position,
    data: {
      label, type, role: 'source', [PASTED_MEDIA_URL_FIELD[type]]: media.url,
      filePath: media.filePath, fileName: media.fileName, status: 'success',
      ...(proof ? { artifactId: proof.artifactId, relativePath: proof.relativePath, storageRootRef: proof.storageRootRef,
        nativeRootImage: { sha256: proof.sha256, bytes: proof.bytes } } : {}),
      ...(type === 'ai-audio' ? PASTED_AUDIO_DIMENSIONS : imageDimensions),
    },
  };
}

export const createClipboardSlice: StateCreator<AppState, [], [], ClipboardSlice> = (set, get) => ({
  clipboard: { nodes: [], groups: [], projectId: null },

  copySelectedNodes: () => {
    const { nodes, selectedNodeIds, groups, edges, currentProjectId } = get();
    if (selectedNodeIds.length === 0) return false;

    // Collect all node IDs to copy: selected + descendants of selected group nodes
    const idsToCopy = collectCanvasDescendantIds(nodes, selectedNodeIds);

    if (nodes.some((node) => idsToCopy.has(node.id) && isAiAppNode(node))) {
      set({ clipboard: { nodes: [], groups: [], projectId: null } });
      get().showToast(AI_APP_COPY_MESSAGE, 'error');
      return false;
    }

    // data 做浅快照：不与源节点共享同一对象，之后编辑源节点不会改到剪贴板内容
    const copiedNodes = nodes
      .filter((n) => idsToCopy.has(n.id))
      .map((n) => ({ ...n, data: { ...n.data } }));
    if (copiedNodes.some((node) => node.data.shotlistRows?.length)) {
      const byId = new Map(nodes.map((node) => [node.id, node.data]));
      const snapshot = <K extends ShotFrameBinding['kind']>(binding: ShotFrameBinding & { kind: K }) => {
        const source = byId.get(binding.nodeId);
        return source ? snapshotShotlistBinding(binding, source) : binding;
      };
      for (const { data } of copiedNodes) {
        if (data.shotlistRows) data.shotlistRows = data.shotlistRows.map((row) => ({ ...row,
          frame: row.frame && snapshot(row.frame), video: row.video && snapshot(row.video) }));
      }
    }
    const copiedGroups = groups.filter((g) => idsToCopy.has(g.id)).map((g) => ({ ...g }));
    const copiedEdges = edges.filter((edge) => idsToCopy.has(edge.target)).map((edge) => ({ ...edge }));
    set({
      clipboard: { nodes: copiedNodes, groups: copiedGroups, edges: copiedEdges, projectId: currentProjectId },
    });
    return true;
  },

  duplicateSelectedNodes: async () => {
    if (!get().copySelectedNodes()) return;
    const [anchor] = get().clipboard.nodes;
    if (anchor) await get().pasteNodes(anchor.position, 'duplicate');
  },

  pasteNodes: async (_position, mode) => {
    const { clipboard } = get();
    if (clipboard.nodes.length === 0) return;
    if (clipboard.nodes.some(isAiAppNode)) {
      get().showToast(AI_APP_COPY_MESSAGE, 'error');
      return;
    }
    const idMap = new Map(clipboard.nodes.map((node) => [node.id, `node-${generateId()}`]));
    const crossProject = clipboard.projectId !== get().currentProjectId;
    let copiedNodes = clipboard.nodes;
    if (mode === 'duplicate') {
      copiedNodes = copiedNodes.map((node) => {
        if (node.data.role === 'source' || !GENERATION_DRAFT_TYPES.has(node.data.type)) return node;
        const data = prepareDuplicateNodeData(node.data, node.type, idMap.get(node.id)!, false);
        // 扩图垫图仍用于这份草稿的下一次生成，媒体复制沿用下方流程。
        if (node.data.outpaintInput) data.outpaintInput = { ...node.data.outpaintInput };
        return { ...node, data };
      });
    }
    if (copiedNodes.some((node) => needsNodeMediaCopy(node.data, crossProject))) {
      const guard = registerCanvasImport(get());
      if (!guard) { get().showToast('请先创建项目再复制媒体', 'error'); return; }
      get().showToast('正在复制素材…');
      const staged: { data: BaseNodeData; source: BaseNodeData }[] = [];
      let ready = false;
      try {
        const copiedSources = new Map<string, BaseNodeData>();
        const bindingIds = new Map(idMap);
        const shotlist = crossProject ? { copiedSources, targetId: (id: string) => {
          if (!bindingIds.has(id)) bindingIds.set(id, `node-${generateId()}`);
          return bindingIds.get(id)!;
        } } : undefined;
        // 一同粘贴的媒体节点先分配目标文件，分镜快照与该新来源指向同一份素材。
        const order = crossProject && copiedNodes.some((node) => node.data.shotlistRows?.length)
          ? [...copiedNodes].sort((a, b) => Number(!!a.data.shotlistRows?.length) - Number(!!b.data.shotlistRows?.length))
          : copiedNodes;
        for (const node of order) {
          const data = needsNodeMediaCopy(node.data, crossProject) ? await copyNodeMedia(node.data, guard.projectId, shotlist) : node.data;
          if (data !== node.data) staged.push({ data, source: node.data });
          if (!isCanvasDerivationFresh(guard, get())) { get().showToast('画布已变化，请重新粘贴'); return; }
          copiedSources.set(node.id, data);
        }
        copiedNodes = copiedNodes.map((node) => ({ ...node, data: copiedSources.get(node.id)! }));
        ready = true;
      } catch {
        if (get().currentProjectId === guard.projectId) get().showToast('素材复制失败，请重新粘贴', 'error');
        return;
      } finally {
        completeCanvasDerivation(guard);
        if (!ready) for (const item of staged) await discardCopiedNodeMedia(item.data, item.source);
      }
    }
    get().commitToHistory();

    const offset = { x: 30, y: 30 };
    const live = get();
    const liveNodeIds = new Set(live.nodes.map((node) => node.id));

    // Prepare new nodes with remapped parentId and group ID
    const newNodes: Node<BaseNodeData>[] = copiedNodes.map((node, idx) => {
      const newId = idMap.get(node.id)!;
      const newNode: Node<BaseNodeData> = {
        ...node,
        id: newId,
        data: clearGroupLayoutData(node.data),
        position: { x: node.position.x + offset.x * (idx + 1), y: node.position.y + offset.y * (idx + 1) },
        selected: false,
      };
      if (newNode.parentId) {
        const copiedParentId = idMap.get(newNode.parentId);
        if (copiedParentId) {
          newNode.parentId = copiedParentId;
        } else if (crossProject || !liveNodeIds.has(newNode.parentId)) {
          newNode.parentId = undefined;
          newNode.extent = undefined;
        }
      }
      // Remap data.groupId for group nodes
      if (newNode.data?.groupId && idMap.has(newNode.data.groupId as string)) {
        newNode.data = { ...newNode.data, groupId: idMap.get(newNode.data.groupId as string) };
      }
      const production = newNode.data.shotlistProductionSource;
      if (crossProject && production) {
        const sheetId = idMap.get(production.nodeId);
        if (sheetId) newNode.data.shotlistProductionSource = { ...production, nodeId: sheetId };
        else delete newNode.data.shotlistProductionSource;
      }
      return newNode;
    });

    // Create new group entries with remapped nodeIds
    const newGroups: NodeGroup[] = clipboard.groups.map((g) => ({
      ...g,
      id: idMap.get(g.id) || g.id,
      nodeIds: g.nodeIds.map((nid) => idMap.get(nid) || nid),
      createdAt: Date.now(),
    }));
    const usedNames = new Set(live.groups.map((group) => group.name));
    for (const group of newGroups) {
      const baseName = group.name;
      let suffix = 2;
      while (usedNames.has(group.name)) group.name = `${baseName} ${suffix++}`;
      usedNames.add(group.name);
      const groupNode = newNodes.find((node) => node.id === group.id);
      if (groupNode) groupNode.data = { ...groupNode.data, label: group.name };
    }

    const groupNodes = newNodes.filter((n) => n.type === 'group');
    const childNodes = newNodes.filter((n) => n.type !== 'group');

    // 跨项目只接回一同复制的节点，同项目可保留仍在画布上的上游节点。
    const newEdges = (clipboard.edges ?? (crossProject ? [] : live.edges))
      .filter((edge) => idMap.has(edge.target) && (idMap.has(edge.source) || (!crossProject && liveNodeIds.has(edge.source))))
      .map((edge) => ({
        ...edge,
        id: `edge-${generateId()}`,
        source: idMap.get(edge.source) ?? edge.source,
        target: idMap.get(edge.target)!,
      }));
    assertAiAppNodeInsertion(newNodes);
    set((state) => {
      // React Flow 要先看到分组，再看到组内节点。
      const nodes = appendPreparedNodes(state, [...groupNodes, ...childNodes]);
      const groups = appendExplicitGroupMembers({ nodes, groups: [...state.groups, ...newGroups] }, newNodes);
      return { nodes, groups, edges: newEdges.length ? [...state.edges, ...newEdges] : state.edges };
    });

    get().commitToHistory();
    get().showToast(mode === 'duplicate' ? t('节点已创建副本') : t('已粘贴 {count} 个节点', { count: clipboard.nodes.length }));

  },

  pasteExternalContent: async (position) => {
    const state = get();
    if (canvasMediaImportsPaused() || state.projectWorkspaceView === 'script') return;
    if (typeof navigator === 'undefined' || !navigator.clipboard?.read) {
      state.showToast('当前环境不支持读取剪贴板', 'error');
      return;
    }
    const guard = registerCanvasImport(state);
    if (!guard) return;
    const projectId = guard.projectId !== 'default' ? guard.projectId : null;
    const isCurrent = () => get().projectWorkspaceView !== 'script' && !canvasMediaImportsPaused()
      && isCanvasDerivationFresh(guard, get());
    const assertCurrent = () => {
      if (!isCurrent()) throw new Error('原画布已变化');
    };
    const persist = (dataUrl: string, label: string, ext: string) =>
      persistPastedMedia(projectId, dataUrl, label, ext, assertCurrent,
        guard.expectedContext?.modelGeneration === 1 ? guard.expectedContext : undefined);

    const offsets = [
      { x: 0, y: 0 },
      { x: 40, y: 40 },
      { x: 80, y: 80 },
      { x: -40, y: 40 },
      { x: -80, y: 80 },
    ];

    let pastedCount = 0;
    const staged: Node<BaseNodeData>[] = [];
    const addPastedNode = (node: Node<BaseNodeData>) => {
      assertCurrent();
      staged.push(node);
    };

    try {
      const items = await navigator.clipboard.read();
      assertCurrent();
      if (!items || items.length === 0) {
        state.showToast('剪贴板为空', 'error');
        return;
      }

      for (let i = 0; i < items.length && i < offsets.length; i++) {
        assertCurrent();
        const item = items[i];
        const offset = offsets[i];
        const nodePos = { x: position.x + offset.x, y: position.y + offset.y };

        if (item.types.some((t) => t.startsWith('image/'))) {
          const imageType = item.types.find((t) => t.startsWith('image/'))!;
          const blob = await item.getType(imageType);
          const dataUrl = await blobToDataUrl(blob);
          const media = await persist(dataUrl, '粘贴图像', 'png');
          const dims = await computeImageNodeDimensions(media.url);

          addPastedNode(createPastedMediaNode(`node-${generateId()}`, 'ai-image', nodePos, '粘贴图像', media, dims));
          pastedCount++;
        } else if (item.types.some((t) => t.startsWith('video/'))) {
          const videoType = item.types.find((t) => t.startsWith('video/'))!;
          const blob = await item.getType(videoType);
          const dataUrl = await blobToDataUrl(blob);
          const media = await persist(dataUrl, '粘贴视频', 'mp4');

          addPastedNode(createPastedMediaNode(`node-${generateId()}`, 'ai-video', nodePos, '粘贴视频', media));
          pastedCount++;
        } else if (item.types.some((t) => t.startsWith('audio/'))) {
          const audioType = item.types.find((t) => t.startsWith('audio/'))!;
          const blob = await item.getType(audioType);
          const dataUrl = await blobToDataUrl(blob);
          const media = await persist(dataUrl, '粘贴音频', 'mp3');

          addPastedNode(createPastedMediaNode(`node-${generateId()}`, 'ai-audio', nodePos, '粘贴音频', media));
          pastedCount++;
        } else if (item.types.includes('text/html')) {
          const htmlBlob = await item.getType('text/html');
          const html = await htmlBlob.text();
          const doc = new DOMParser().parseFromString(html, 'text/html');
          const img = doc.querySelector('img');
          if (img?.src) {
            let dataUrl: string | null = null;
            if (img.src.startsWith('data:')) {
              dataUrl = img.src;
            } else if (img.src.startsWith('file://')) {
              const filePath = fileService.fileUriToPath(img.src);
              dataUrl = await fileService.readFileToDataUrl(filePath);
            } else if (img.src.startsWith('http://') || img.src.startsWith('https://')) {
              try {
                const resp = await fetch(img.src);
                const fetchedBlob = await resp.blob();
                dataUrl = await blobToDataUrl(fetchedBlob);
              } catch { /* skip */ }
            }

            if (dataUrl) {
              const media = await persist(dataUrl, '粘贴图像', 'png');
              const dims = await computeImageNodeDimensions(media.url);
              addPastedNode(createPastedMediaNode(`node-${generateId()}`, 'ai-image', nodePos, '粘贴图像', media, dims));
              pastedCount++;
            }
          }
        } else if (item.types.includes('text/uri-list')) {
          const uriBlob = await item.getType('text/uri-list');
          const uriText = await uriBlob.text();
          const uris = uriText.split('\n').filter((u) => u.trim().startsWith('file://'));

          for (let j = 0; j < uris.length && pastedCount < offsets.length; j++) {
            const uri = uris[j].trim();
            const filePath = fileService.fileUriToPath(uri);
            const ext = filePath.split('.').pop()?.toLowerCase() || '';

            let mediaType: 'image' | 'video' | 'audio' | null = null;
            if (FILE_EXT_IMAGE.includes(ext)) mediaType = 'image';
            else if (FILE_EXT_VIDEO.includes(ext)) mediaType = 'video';
            else if (FILE_EXT_AUDIO.includes(ext)) mediaType = 'audio';

            if (mediaType) {
              const dataUrl = await fileService.readFileToDataUrl(filePath);
              if (dataUrl) {
                const uriOffset = offsets[pastedCount] || { x: pastedCount * 40, y: pastedCount * 40 };
                const uriNodePos = { x: position.x + uriOffset.x, y: position.y + uriOffset.y };

                const srcName = filePath.split(/[\\/]/).pop() || '粘贴文件';
                const baseLabel = srcName.replace(/\.[^.]+$/, '');
                if (mediaType === 'image') {
                  const media = await persist(dataUrl, baseLabel, ext);
                  const dims = await computeImageNodeDimensions(media.url);
                  addPastedNode(createPastedMediaNode(`node-${generateId()}`, 'ai-image', uriNodePos, srcName, media, dims));
                } else if (mediaType === 'video') {
                  const media = await persist(dataUrl, baseLabel, ext);
                  addPastedNode(createPastedMediaNode(`node-${generateId()}`, 'ai-video', uriNodePos, srcName, media));
                } else if (mediaType === 'audio') {
                  const media = await persist(dataUrl, baseLabel, ext);
                  addPastedNode(createPastedMediaNode(`node-${generateId()}`, 'ai-audio', uriNodePos, srcName, media));
                }
                pastedCount++;
              }
            }
          }
        } else if (item.types.includes('text/plain')) {
          const blob = await item.getType('text/plain');
          const text = await blob.text();

          if (!text.trim()) continue;

          const lineCount = text.split('\n').length;
          const estimatedHeight = textNodeHeight(lineCount);

          const newNode: Node<BaseNodeData> = {
            id: `node-${generateId()}`,
            type: 'ai-text',
            position: nodePos,
            data: { label: '粘贴文本', type: 'ai-text', role: 'source', output: text, status: 'success', nodeWidth: 280, nodeHeight: estimatedHeight },
          };
          addPastedNode(newNode);
          pastedCount++;
        }
      }

      assertCurrent();
      if (staged.length > 0) {
        get().commitToHistory();
        get().addNodesTransient(staged);
        get().commitToHistory();
        get().showToast(t('已粘贴 {count} 个源节点', { count: pastedCount }));
      } else {
        get().showToast('剪贴板无可识别内容', 'error');
      }
    } catch (err: unknown) {
      // 保存可能刚完成；不按绝对路径删除，遗留文件交给存储体检。
      if (!isCurrent()) return;
      const e = err as { name?: string };
      if (e?.name === 'NotAllowedError') {
        get().showToast('无剪贴板读取权限', 'error');
      } else {
        console.error('External clipboard paste failed:', err);
        get().showToast('无法读取剪贴板', 'error');
      }
    } finally {
      completeCanvasDerivation(guard);
    }
  },

  pasteExternalFromDataTransfer: async (dt, position, maxItems = 10, actionName) => {
    if (!dt || canvasMediaImportsPaused() || get().projectWorkspaceView === 'script') return;
    const currentProjectId = get().currentProjectId;
    const projectId = currentProjectId && currentProjectId !== 'default' ? currentProjectId : null;
    const isSameProject = () => get().currentProjectId === currentProjectId;
    const canAdd = () => isSameProject() && get().projectWorkspaceView !== 'script';

    const offsets = Array.from({ length: maxItems }, (_, i) => ({
      x: (i % 5) * 40, y: Math.floor(i / 5) * 40,
    }));

    let pastedCount = 0;
    let historyCommitted = false;
    const addPastedNode = (node: Node<BaseNodeData>) => {
      if (!canAdd()) return;
      if (!historyCommitted) {
        get().commitToHistory();
        historyCommitted = true;
      }
      get().addNodeTransient(node);
    };

    // 粘贴媒体统一先落盘到项目目录（与上传一致），失败/浏览器环境回退 dataUrl
    const addImageNode = async (dataUrl: string, idx: number) => {
      const context = get().projectExecutionContext;
      const clipboardContext = actionName === undefined && context?.kind === 'canvas' && context.modelGeneration === 1
        && context.canvasId === currentProjectId ? context : undefined;
      const verifyContext = clipboardContext ? () => {
        if (!canAdd() || get().projectExecutionContext !== clipboardContext) throw new Error('原画布已变化');
      } : undefined;
      const media = await persistPastedMedia(projectId, dataUrl, '粘贴图像', 'png', verifyContext, clipboardContext);
      const dims = await computeImageNodeDimensions(media.url);
      addPastedNode(createPastedMediaNode(
        `node-${generateId()}`, 'ai-image', { x: position.x + offsets[idx].x, y: position.y + offsets[idx].y },
        '粘贴图像', media, dims,
      ));
    };

    const addVideoNode = async (dataUrl: string, idx: number) => {
      const media = await persistPastedMedia(projectId, dataUrl, '粘贴视频', 'mp4');
      addPastedNode(createPastedMediaNode(
        `node-${generateId()}`, 'ai-video', { x: position.x + offsets[idx].x, y: position.y + offsets[idx].y },
        '粘贴视频', media,
      ));
    };

    const addAudioNode = async (dataUrl: string, idx: number) => {
      const media = await persistPastedMedia(projectId, dataUrl, '粘贴音频', 'mp3');
      addPastedNode(createPastedMediaNode(
        `node-${generateId()}`, 'ai-audio', { x: position.x + offsets[idx].x, y: position.y + offsets[idx].y },
        '粘贴音频', media,
      ));
    };

    const addTextNode = (text: string, idx: number, fileName?: string) => {
      const lineCount = text.split('\n').length;
      const estimatedHeight = fileName ? textNodeHeight(lineCount, 160) : textNodeHeight(lineCount);
      const nodeType = fileName ? 'ai-markdown' : 'ai-text';
      const newNode: Node<BaseNodeData> = {
        id: `node-${generateId()}`,
        type: nodeType,
        position: { x: position.x + offsets[idx].x, y: position.y + offsets[idx].y },
        data: { label: fileName || '粘贴文本', type: nodeType, role: 'source', output: text, status: 'success',
          ...(fileName ? { fileName } : {}), nodeWidth: 280, nodeHeight: estimatedHeight },
      };
      addPastedNode(newNode);
    };

    const hasMarkdownFile = Array.from(dt.files || []).some((file) => (file as File).name.toLowerCase().endsWith('.md'));
    const parseGuard = hasMarkdownFile ? registerCanvasImport(get()) : null;
    if (hasMarkdownFile && !parseGuard) return;
    let parsedItems: ParsedDTItem[];
    try {
      parsedItems = await trackCanvasMediaImport(currentProjectId, parseDataTransferItems(dt));
      if (parseGuard && !isCanvasDerivationFresh(parseGuard, get())) return;
    } finally {
      if (parseGuard) completeCanvasDerivation(parseGuard);
    }
    if (!canAdd() || parsedItems.length === 0) return;

    for (const p of parsedItems) {
      if (canvasMediaImportsPaused() || !canAdd() || pastedCount >= maxItems) break;
      const off = offsets[pastedCount] || { x: pastedCount * 40, y: pastedCount * 40 };

      if (p.kind === 'file' && p.filePath && projectId) {
        // Try to copy file to project data dir via file path
        const filePath = p.filePath;
        const fileName = filePath.split(/[\\/]/).pop() || 'file';
        const extLower = fileName.split('.').pop()?.toLowerCase() || '';

        if (FILE_EXT_IMAGE.includes(extLower)) {
          const nodeId = `node-${generateId()}`;
          const newNode: Node<BaseNodeData> = {
            id: nodeId,
            type: 'ai-image',
            position: { x: position.x + off.x, y: position.y + off.y },
            data: { label: fileName, type: 'ai-image', role: 'source', status: 'loading', nodeWidth: 280, nodeHeight: 160 },
          };
          addPastedNode(newNode);
          pastedCount++;

          // Copy file to project data dir asynchronously
          void trackCanvasMediaImport(projectId, fileService.copyFileToProjectData(filePath, projectId).then(async (result) => {
            if (result?.assetUrl) {
              const dims = await computeImageNodeDimensions(result.assetUrl);
              get().updateNodeDataTransient(nodeId, {
                label: result.fileName, imageUrl: result.assetUrl, filePath: result.filePath,
                fileName: result.fileName, status: 'success', ...dims,
              });
            } else {
              // Fallback to in-memory data URL if copy fails
              const dataUrl = await fileService.readFileToDataUrl(filePath);
              if (dataUrl) {
                const dims = await computeImageNodeDimensions(dataUrl);
                const fileName = filePath.split(/[\\/]/).pop() || 'file';
                get().updateNodeDataTransient(nodeId, {
                  imageUrl: dataUrl, fileName, label: fileName, status: 'success', ...dims,
                });
              } else {
                get().updateNodeDataTransient(nodeId, { status: 'error', error: '无法读取文件' });
              }
            }
          }).catch((err) => {
            get().updateNodeDataTransient(nodeId, { status: 'error', error: err instanceof Error ? err.message : '复制失败' });
          }), nodeId);
        } else {
          const isVideo = FILE_EXT_VIDEO.includes(extLower);
          if (!isVideo && !FILE_EXT_AUDIO.includes(extLower)) continue;
          const type = isVideo ? 'ai-video' : 'ai-audio';
          const nodeId = `node-${generateId()}`;
          const newNode: Node<BaseNodeData> = {
            id: nodeId, type,
            position: { x: position.x + off.x, y: position.y + off.y },
            data: {
              label: fileName, type, role: 'source', status: 'loading',
              ...(isVideo ? { nodeWidth: 280, nodeHeight: 160 } : PASTED_AUDIO_DIMENSIONS),
            },
          };
          addPastedNode(newNode);
          pastedCount++;

          void trackCanvasMediaImport(projectId, fileService.copyFileToProjectData(filePath, projectId).then((result) => {
            if (result?.assetUrl) {
              get().updateNodeDataTransient(nodeId, {
                label: result.fileName, [PASTED_MEDIA_URL_FIELD[type]]: result.assetUrl, filePath: result.filePath,
                fileName: result.fileName, status: 'success',
              });
            } else {
              get().updateNodeDataTransient(nodeId, { status: 'error', error: '无法读取文件' });
            }
          }).catch((err) => {
            get().updateNodeDataTransient(nodeId, { status: 'error', error: err instanceof Error ? err.message : '复制失败' });
          }), nodeId);
        }
      } else if (p.kind === 'file' && p.filePath) {
        // No projectId available — read into memory
        const dataUrl = await trackCanvasMediaImport(currentProjectId, fileService.readFileToDataUrl(p.filePath));
        if (dataUrl) {
          const ext = (p.filePath || '').split('.').pop()?.toLowerCase() || '';
          if (FILE_EXT_IMAGE.includes(ext)) {
            await trackCanvasMediaImport(currentProjectId, addImageNode(dataUrl, pastedCount));
            pastedCount++;
          } else if (FILE_EXT_VIDEO.includes(ext)) {
            await trackCanvasMediaImport(currentProjectId, addVideoNode(dataUrl, pastedCount));
            pastedCount++;
          } else if (FILE_EXT_AUDIO.includes(ext)) {
            await trackCanvasMediaImport(currentProjectId, addAudioNode(dataUrl, pastedCount));
            pastedCount++;
          }
        }
      } else if (p.kind === 'markdown' && p.file) {
        if (get().currentProjectId !== currentProjectId) break;
        const guard = registerCanvasImport(get());
        if (!guard) continue;
        let content: string;
        try {
          content = await p.file.text();
          if (!isCanvasDerivationFresh(guard, get())) continue;
        } catch {
          // 文件读取失败时不创建空节点。
          continue;
        } finally {
          completeCanvasDerivation(guard);
        }
        addTextNode(content, pastedCount, p.file.name);
        pastedCount++;
      } else if (p.kind === 'image') {
        // 浏览器复制的图像走此分支：先落盘再建节点，避免 base64 常驻节点数据
        await trackCanvasMediaImport(currentProjectId, addImageNode(p.dataUrl!, pastedCount));
        pastedCount++;
      } else if (p.kind === 'text') {
        addTextNode(p.text!, pastedCount);
        pastedCount++;
      }
    }

    if (historyCommitted && isSameProject()) get().commitToHistory();
    if (!canAdd()) return;
    if (pastedCount > 0) {
      get().showToast(t('{action} {count} 个源节点', { action: t(actionName ?? '粘贴'), count: pastedCount }));
    } else {
      get().showToast('无可识别内容', 'error');
    }
  },
});

// ---- helper: parse dataTransfer into structured items ----

interface ParsedDTItem {
  kind: 'text' | 'image' | 'file' | 'markdown';
  text?: string;
  dataUrl?: string;
  filePath?: string;
  file?: File;
}

async function parseDataTransferItems(dt: DataTransfer): Promise<ParsedDTItem[]> {
  const items: ParsedDTItem[] = [];
  const files = Array.from(dt.files || []);
  const rawItems = Array.from(dt.items || []);

  // Process files first
  for (const file of files) {
    const ext = file.name.split('.').pop()?.toLowerCase() || '';
    if (ext === 'md') {
      items.push({ kind: 'markdown', file });
      continue;
    }
    if (FILE_EXT_IMAGE.includes(ext)) {
      try {
        const dataUrl = await blobToDataUrl(file);
        items.push({ kind: 'image', dataUrl });
        continue;
      } catch {
        // 读取失败时继续走下面的路径探测与兜底
      }
    }
    // Try to detect file path for Tauri drag-drop
    try {
      const dtItem = rawItems.find((ri) => ri.kind === 'file');
      if (dtItem) {
        const fileEntry = await getAsFileSystemHandle(dt);
        if (fileEntry) {
          items.push({ kind: 'file', filePath: fileEntry });
          continue;
        }
      }
    } catch {
      // 非 Tauri 环境或无路径权限时忽略，改用 dataUrl 兜底
    }
    // Fallback: try reading as dataUrl
    try {
      const dataUrl = await blobToDataUrl(file);
      if (FILE_EXT_IMAGE.includes(ext)) {
        items.push({ kind: 'image', dataUrl });
      }
    } catch {
      // 兜底也失败则跳过该文件
    }
  }

  // Process text/uri-list/html data
  if (dt.types.includes('text/uri-list')) {
    const uriText = dt.getData('text/uri-list');
    const uris = uriText.split('\n').filter((u) => u.trim().startsWith('file://'));
    for (const uri of uris) {
      const filePath = fileService.fileUriToPath(uri.trim());
      items.push({ kind: 'file', filePath });
    }
  }

  if (dt.types.includes('text/html')) {
    const html = dt.getData('text/html');
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const img = doc.querySelector('img');
    if (img?.src) {
      if (img.src.startsWith('data:')) {
        items.push({ kind: 'image', dataUrl: img.src });
      }
    }
  }

  if (dt.types.includes('text/plain')) {
    const text = dt.getData('text/plain');
    if (text.trim()) {
      items.push({ kind: 'text', text });
    }
  }

  return items;
}

/** Tauri / 宿主环境扩展出来的字段，标准 DOM 类型里没有声明 */
type FileSystemHandleCapableTransfer = DataTransfer & {
  getAsFileSystemHandle?: () => Promise<unknown>;
};
type PathBearingFile = File & { path?: string };

async function getAsFileSystemHandle(dt: DataTransfer): Promise<string | null> {
  try {
    const entries = await (dt as FileSystemHandleCapableTransfer).getAsFileSystemHandle?.();
    if (!entries) return null;
    // For multiple items, just return the first path
    const files = dt.files;
    if (files.length > 0) {
      // On Tauri/Windows, files may have a path property
      const file = files[0] as PathBearingFile;
      if (file.path) return file.path;
    }
    return null;
  } catch {
    return null;
  }
}
