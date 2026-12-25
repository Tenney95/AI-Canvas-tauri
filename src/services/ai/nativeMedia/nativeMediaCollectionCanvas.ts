/** 原作业的全部结果按稳定序号发布；其他节点、连线和分组不得被媒体回执覆盖。 */
import type { Node } from '@xyflow/react';
import type { BaseNodeData } from '../../../types';
import type { NativeMusicTrackMetadata } from '../../../types/media';
import type { CanvasDocument } from '../../../types/project';
import type { NativeMediaTaskRecord } from '../../indexedDb/nativeMediaTaskRepository';
import { nativeImageBatchOutputIndexes } from './nativeImageBatch';
import { nativeMediaLocalOutputs } from './nativeMediaCollection';
import { BATCH_NODE_GAP, BATCH_COLUMNS_RIGHT_OF_SOURCE } from '../../imageBatchLayout';
import { configValuesEqual } from '../../configPatch';
import { getNextDisplayId } from '../../../store/store.utils';
import { animationResultPatch } from '../../animationService';
import { GOOGLE_NANO_BANANA_3_LAYER_MODE } from '../providers/googleModelManifest';
import { relayLayerMode } from '../imageLayerModels';

type Body = Pick<CanvasDocument, 'nodes' | 'edges' | 'groups'>;
export const nativeMediaOutputArtifactId = (operationId: string, ordinal: number) => `native-media-${operationId}${ordinal ? `-${ordinal}` : ''}`;
export const nativeMediaOutputNodeId = (record: Pick<NativeMediaTaskRecord, 'operationId' | 'apimartImageBatch'>, ordinal: number) =>
  `${record.apimartImageBatch ? 'native-image' : 'native-output'}-${record.operationId}-${ordinal}`;

export function buildNativeMediaCollectionCanvas(canvas: CanvasDocument, record: NativeMediaTaskRecord,
  resultRootRef = record.resultRootRef ?? canvas.storageRootRef, tracks?: (NativeMusicTrackMetadata | undefined)[]): Body {
  const results = nativeMediaLocalOutputs(record);
  const isLayered = record.category === 'image' && record.recovery?.kind === 'general-protocol'
    && (record.recovery.modelId === GOOGLE_NANO_BANANA_3_LAYER_MODE
      || !!relayLayerMode(record.recovery.modelId) && record.modelRef === `${record.providerConfigId}/${record.recovery.modelId}`);
  if (!results.length || results[0].category !== record.category) throw new Error('原媒体完整产物集合缺少主结果');
  if (record.resultRootRef && record.resultRootRef !== resultRootRef) throw new Error('原媒体产物主根已变化');
  const matches = canvas.nodes.filter((node) => node && typeof node === 'object' && (node as { id?: unknown }).id === record.nodeId);
  const source = matches[0] as { id: string; type?: string; position?: { x: number; y: number }; data?: Record<string, unknown> } | undefined;
  const sourceType = record.targetNodeType ?? `ai-${record.category}`;
  if (matches.length !== 1 || !source?.data || source.data.type !== sourceType || !source.position
    || !Number.isFinite(source.position.x) || !Number.isFinite(source.position.y)) throw new Error('原媒体节点类型或位置已变化，产物保留');
  const sourceData = source.data, sourcePosition = source.position;
  const ids = new Set(canvas.nodes.map((node) => (node as { id?: unknown })?.id));
  const width = typeof sourceData.nodeWidth === 'number' && sourceData.nodeWidth > 0 ? sourceData.nodeWidth : 280;
  const height = typeof sourceData.nodeHeight === 'number' && sourceData.nodeHeight > 0 ? sourceData.nodeHeight : 280;
  const firstDisplayId = getNextDisplayId(canvas.nodes as Node<BaseNodeData>[]);
  const slots = record.apimartImageBatch && nativeImageBatchOutputIndexes(record.apimartImageBatch);
  const output = results.map((file, ordinal) => {
    const slot = slots?.[ordinal] ?? ordinal;
    if (file.musicTrackFile && !tracks?.[ordinal]) throw new Error('原音乐音轨资料尚未读取');
    const id = ordinal === 0 ? source.id : nativeMediaOutputNodeId(record, ordinal);
    if (ordinal && ids.has(id)) throw new Error('原媒体候选身份被占用，未覆盖已有节点');
    const sameCategory = file.category === record.category;
    const type = ordinal ? `${sameCategory ? 'ai' : 'source'}-${file.category}` : sourceType;
    const inherited = ordinal ? Object.fromEntries((sameCategory
      ? ['prompt', 'model', 'provider', 'imageSize', 'imageQuality', 'imageBackground', 'imageOutputFormat',
        'imageFrameCount', 'imageFrameDurationMs', 'imageTransparent', 'aspectRatio', 'style', 'nodeWidth', 'nodeHeight'] : [])
      .filter((key) => Object.hasOwn(sourceData, key)).map((key) => [key, structuredClone(sourceData[key])])) : structuredClone(sourceData);
    const mediaKey = file.category === 'image' ? 'imageUrl' : file.category === 'video' ? 'videoUrl' : 'audioUrl';
    const data: Record<string, unknown> = { ...inherited, type, [mediaKey]: file.relativePath, relativePath: file.relativePath, storageRootRef: resultRootRef,
      sourceUrl: file.relativePath, output: file.relativePath, ...(file.category !== 'audio' ? { thumbnailUrl: file.relativePath } : {}),
      artifactId: nativeMediaOutputArtifactId(record.operationId, ordinal), batchGroupId: `${record.apimartImageBatch ? 'native-image' : 'native-media'}-batch-${record.operationId}`,
      ...(slot ? { label: `${sourceData.label || (file.category === 'image' ? '图片' : '媒体')} ${slot + 1}` } : {}),
      ...(ordinal ? { batchCount: 1, displayId: firstDisplayId + ordinal - 1,
        ...(sameCategory ? {} : { role: 'source' }) } : {}),
      ...(isLayered ? {
        imageLayer: { index: ordinal, count: results.length },
        ...(ordinal ? { label: `${sourceData.label || '图片'} · 图层 ${ordinal + 1}` } : {}),
      } : {}),
      ...(file.musicTrackFile ? tracks?.[ordinal] : {}),
      ...(type === 'ai-animation' ? animationResultPatch(sourceData as unknown as BaseNodeData) : {}),
      status: 'success', error: undefined, mediaTaskState: undefined, mediaTaskStage: undefined, videoTaskState: undefined };
    for (const key of ['filePath', 'assetId', 'mattingMask', 'annotation', 'annotationLayer', 'imageWidth', 'imageHeight']) delete data[key];
    if (file.storage === 'project-root-video-v1') data.nativeRootVideo = { bytes: file.bytes, sha256: file.sha256 };
    else delete data.nativeRootVideo;
    if (file.storage === 'project-root-image-v1') data.nativeRootImage = { bytes: file.bytes, sha256: file.sha256 };
    else delete data.nativeRootImage;
    if (!isLayered) delete data.imageLayer;
    return { ...(ordinal ? {} : structuredClone(source)), id, type, ...(ordinal ? { selected: false,
      position: { x: sourcePosition.x + ((slot - 1) % BATCH_COLUMNS_RIGHT_OF_SOURCE + 1) * (width + BATCH_NODE_GAP),
        y: sourcePosition.y + Math.floor((slot - 1) / BATCH_COLUMNS_RIGHT_OF_SOURCE) * (height + BATCH_NODE_GAP) } } : {}), data };
  });
  return { nodes: [...canvas.nodes.map((node) => (node as { id?: unknown })?.id === source.id ? output[0] : node), ...output.slice(1)], edges: canvas.edges, groups: canvas.groups };
}
export function assertNativeMediaCollectionCanvas(before: CanvasDocument, after: Body, record: NativeMediaTaskRecord,
  resultRootRef = record.resultRootRef ?? before.storageRootRef, tracks?: (NativeMusicTrackMetadata | undefined)[]): void {
  if (!configValuesEqual(buildNativeMediaCollectionCanvas(before, record, resultRootRef, tracks), after)) throw new Error('媒体投递必须包括完整集合且只能修改原节点与本批候选');
}
