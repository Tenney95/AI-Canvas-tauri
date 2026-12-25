import type { Edge, Node } from '@xyflow/react';
import { t } from '../../../i18n';
import { useAppStore } from '../../../store/useAppStore';
import { derivedNodePlacement, generateId } from '../../../store/store.utils';
import type { BaseNodeData } from '../../../types';
import { MODEL_ASPECT, readModel3D, type Model3DState, type ModelSnapshot } from '../../../types/model3d';
import { completeCanvasDerivation, isCanvasDerivationFresh, registerCanvasDerivation, registerCanvasImport } from '../../canvasDerivationGuard';
import { getCanvasPointerPosition } from '../../canvasPointerService';
import { buildNodeFileName, saveDataUrlToProjectData } from '../../fileService';
import { getPreferredNodeModel } from '../../modelPreferenceService';
import { createUiNodeData } from '../../uiNodeCreationData';
import { resolveVideoModelCapability } from '../../ai/videoModelCapabilityResolver';
import { libraryVersion } from './library';

export type ModelOutput = 'save' | 'png' | 'image' | 'video' | 'first';
type CanvasNode = Node<BaseNodeData>;

function placement(nodes: CanvasNode[], source: CanvasNode | undefined, width: number, height: number) {
  const next = source ? derivedNodePlacement(source) : { position: getCanvasPointerPosition(), parentId: undefined };
  const { x } = next.position;
  for (const node of nodes.filter((n) => n.parentId === next.parentId && n.id !== source?.id)
    .sort((a, b) => a.position.y - b.position.y)) {
    if (node.position.x >= x + width + 20 || node.position.x + (node.data.nodeWidth || 280) + 20 <= x) continue;
    const bottom = node.position.y + (node.data.nodeHeight || 200) + 64;
    if (node.position.y < next.position.y + height + 48 && bottom > next.position.y) next.position.y = bottom;
  }
  return next;
}

function changed(): never { throw new DOMException('Canvas changed', 'AbortError'); }

/** PNG source and its optional consumer are one undoable edit. No generation is started. */
export async function writeModelToCanvas({ projectId, nodeId, model, png, target, signal, pass = 'color', depth, part, mask }: {
  projectId: string; nodeId?: string; model: Model3DState; png: string; target: ModelOutput; signal: AbortSignal;
  mask?: string;
} & Pick<ModelSnapshot, 'part' | 'pass' | 'depth'>) {
  const original = useAppStore.getState();
  const savedModel = readModel3D(model);
  if (!savedModel || !png.startsWith('data:image/png;base64,') || original.currentProjectId !== projectId) return changed();
  if ((pass === 'depth' || pass === 'mask') && target !== 'png') return changed();
  if (pass === 'depth' && (!depth || !Number.isFinite(depth.far) || !(depth.near > 0 && depth.near < depth.far))) return changed();
  if (pass === 'mask' && (!part || !mask?.startsWith('data:image/png;base64,'))) return changed();
  const source = nodeId ? original.nodes.find((n) => n.id === nodeId) : undefined;
  if (nodeId && source?.data.type !== 'ai-3d') return changed();
  const { binding, view } = savedModel;
  const { model: entry, version } = libraryVersion(original.dramaAssets.cinemaModels ?? [], binding);
  const guard = nodeId ? registerCanvasDerivation(original, nodeId) : registerCanvasImport(original);
  if (!guard) return changed();
  const assertCurrent = () => {
    const live = useAppStore.getState();
    signal.throwIfAborted();
    if (live.projectLoadStatus !== 'ready' || !isCanvasDerivationFresh(guard, live)
      || (nodeId && live.nodes.find((n) => n.id === nodeId)?.data !== source?.data)
      || !live.dramaAssets.cinemaModels?.find((m) => m.id === entry.id)?.versions.includes(version)) changed();
  };
  try {
    assertCurrent();
    const label = entry.name + ' · ' + t(target === 'save' ? '模型封面' : pass === 'clay' ? '白模'
      : pass === 'depth' ? '深度图' : pass === 'outline' ? '轮廓图' : '视角图');
    const fileName = buildNodeFileName(label, 'png', 'view');
    const saved = await saveDataUrlToProjectData(png, projectId, fileName, { throwOnError: true, assertCurrent });
    assertCurrent();
    if (!saved?.assetUrl || !saved.filePath || saved.assetUrl.startsWith('data:')) throw new Error('Missing PNG');
    const maskLabel = part?.name + ' · ' + t('部件蒙版');
    const maskName = pass === 'mask' ? buildNodeFileName(maskLabel, 'png', 'mask') : '';
    const masked = pass === 'mask' && mask
      ? await saveDataUrlToProjectData(mask, projectId, maskName, { throwOnError: true, assertCurrent }) : undefined;
    assertCurrent();
    if (pass === 'mask' && (!masked?.assetUrl || !masked.filePath || masked.assetUrl.startsWith('data:'))) throw new Error('Missing mask');
    const state = useAppStore.getState();
    const media = { fileName, filePath: saved.filePath, thumbnailUrl: saved.assetUrl, status: 'success' as const };
    if (target === 'save') {
      const id = nodeId ?? 'node-' + generateId();
      // A cover is a portable project file, not a reference image for unrelated collectors.
      const patch = { fileName, filePath: saved.filePath, status: 'success' as const, model3d: savedModel,
        relativePath: undefined, storageRootRef: undefined, assetId: undefined, thumbnailUrl: undefined };
      if (nodeId) state.updateNodeData(id, patch);
      else state.addNode({ id, type: 'ai-3d', ...placement(state.nodes, undefined, 320, 240),
        data: { ...createUiNodeData('ai-3d', entry.name), ...patch } });
      state.incrementRevision();
      return { id, fallback: false };
    }
    const imageId = 'node-' + generateId();
    const height = Math.round(280 / MODEL_ASPECT[view.frame]);
    const consumer = target === 'image' ? 'ai-image' : 'ai-video';
    const preferred = target === 'png' ? null : getPreferredNodeModel(consumer, state);
    const video = preferred && consumer === 'ai-video' ? resolveVideoModelCapability(preferred.model, state.config) : undefined;
    const fallback = (target === 'first' && !video?.supportsKeyframes)
      || ((target === 'video' || target === 'first') && !!video?.operations && !video.operations.includes('image-to-video'));
    const connect = target !== 'png' && !fallback;
    const image: CanvasNode = { id: imageId, type: 'ai-image',
      ...placement(state.nodes, source, connect || masked ? 640 : 280, Math.max(height, 160)),
      data: { ...createUiNodeData('ai-image', label, 'source'), ...media, imageUrl: saved.assetUrl,
        model3dSnapshot: { binding, view, pass: masked ? 'color' : pass, ...(part && { part }), ...(depth && { depth }) },
        nodeHeight: height } };
    const nodes = [image], edges: Edge[] = [];
    if (masked) nodes.push({ id: 'node-' + generateId(), type: 'ai-image', ...derivedNodePlacement(image), data: {
      ...createUiNodeData('ai-image', maskLabel, 'source'), fileName: maskName, filePath: masked.filePath, status: 'success',
      thumbnailUrl: masked.assetUrl, imageUrl: masked.assetUrl, nodeHeight: height,
      model3dSnapshot: { binding, view, part, pass: 'mask' },
    } });
    if (connect) {
      const id = 'node-' + generateId();
      const data = createUiNodeData(consumer, t(consumer === 'ai-image' ? '生成图像' : '生成视频'), 'generator');
      nodes.push({ id, type: consumer, ...derivedNodePlacement(image), data: {
        ...data, ...preferred, ...(consumer === 'ai-image' && { aspectRatio: view.frame }),
        ...(part && { prompt: t('保持参考图的机位和构图，重点调整「{name}」，其余部位保持一致。', {
          name: part.name.replaceAll('@', '＠'),
        }) }),
        ...(consumer === 'ai-video' && { videoReferences: [{ id: imageId, kind: 'frame',
          role: target === 'first' ? 'first_frame' : 'reference', url: saved.assetUrl, label, sourceNodeId: imageId }] }),
      } });
      edges.push({ id: 'edge-' + generateId(), source: imageId, target: id, sourceHandle: 'right', targetHandle: 'left' });
    }
    state.addNodesWithEdges(nodes, edges);
    state.incrementRevision();
    return { id: imageId, fallback };
  } finally { completeCanvasDerivation(guard); }
}
