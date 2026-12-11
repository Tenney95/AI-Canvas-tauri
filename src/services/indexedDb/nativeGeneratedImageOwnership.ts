/** A generation-time witness, committed with exactly one native canvas image and its receipt. */
import type { CanvasDocument, ProjectRecord } from '../../types/project';
import { nativeMediaLocalOutputs } from '../ai/nativeMedia/nativeMediaCollection';
import { isNativeNamedImagePath, readNativeRootMediaProof } from '../ai/nativeMedia/nativeMediaContentPath';
import { hasC0ControlCharacters } from '../../utils/controlCharacters';
import type { NativeMediaTaskRecord } from './nativeMediaTaskRepository';

const uuid = '[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}';
const operation = new RegExp(`^${uuid}$`);
const owner = new RegExp(`^p2-${uuid}$`);
const canvas = new RegExp(`^c2-${uuid}$`);
const root = new RegExp(`^r2-${uuid}$`);
const key = (id: string) => `native-generated-image-ownership-v1:${id}`;

export interface NativeGeneratedImageOwnership {
  kind: 'native-generated-image-ownership-v1';
  projectId: string;
  ownerProjectId: string;
  operationId: string;
  canvasId: string;
  nodeId: string;
  rootRef: string;
  relativePath: string;
  sha256: string;
  bytes: number;
}

export function readNativeGeneratedImageOwnership(value: unknown): NativeGeneratedImageOwnership | undefined {
  if (!value || typeof value !== 'object') return;
  const row = value as NativeGeneratedImageOwnership;
  if (Object.keys(row).sort().join(',') !== 'bytes,canvasId,kind,nodeId,operationId,ownerProjectId,projectId,relativePath,rootRef,sha256'
    || row.kind !== 'native-generated-image-ownership-v1' || !operation.test(row.operationId) || row.projectId !== key(row.operationId)
    || !owner.test(row.ownerProjectId) || !canvas.test(row.canvasId) || !root.test(row.rootRef)
    || typeof row.nodeId !== 'string' || row.nodeId.length === 0 || row.nodeId.length > 256 || hasC0ControlCharacters(row.nodeId)
    || !isNativeNamedImagePath(row.relativePath) || !readNativeRootMediaProof({ bytes: row.bytes, sha256: row.sha256 })) return;
  return row;
}

export function nativeGeneratedImageOwnershipAtDelivery(project: ProjectRecord, document: CanvasDocument,
  receipt: NativeMediaTaskRecord): NativeGeneratedImageOwnership | undefined {
  if (project.kind !== 'standalone' || project.storageBindings.length !== 1 || document.episodeId !== null
    || receipt.episodeId !== null || receipt.origin || receipt.apimartImageBatch || receipt.status !== 'delivered' || receipt.category !== 'image'
    || project.id !== receipt.ownerProjectId || document.id !== receipt.canvasId || document.projectId !== project.id
    || receipt.resultRootRef !== project.storageRootRef || document.storageRootRef !== project.storageRootRef) return;
  const files = nativeMediaLocalOutputs(receipt);
  if (files.length !== 1) return;
  const file = files[0];
  if (file.category !== 'image' || file.storage !== 'project-root-image-v1' || receipt.resultRelativePath !== file.relativePath) return;
  const node = document.nodes.find((value) => value && typeof value === 'object' && 'id' in value && value.id === receipt.nodeId) as
    { data?: Record<string, unknown> } | undefined;
  const data = node?.data;
  const proof = readNativeRootMediaProof(data?.nativeRootImage);
  if (!data || data.type !== 'ai-image' || data.status !== 'success' || data.role === 'source' || data.assetId
    || data.artifactId !== `native-media-${receipt.operationId}` || data.relativePath !== file.relativePath
    || data.storageRootRef !== project.storageRootRef || proof?.bytes !== file.bytes || proof.sha256 !== file.sha256) return;
  return readNativeGeneratedImageOwnership({ kind: 'native-generated-image-ownership-v1', projectId: key(receipt.operationId),
    ownerProjectId: project.id, operationId: receipt.operationId, canvasId: document.id, nodeId: receipt.nodeId,
    rootRef: project.storageRootRef, relativePath: file.relativePath, bytes: file.bytes, sha256: file.sha256 });
}
