/** 将已验证的便携素材附件绑定到本次物化文件；本机同文件元数据优先保留。 */
import type { ProjectArchivePayloadV4, ProjectExchangeSnapshotV2 } from '../../types/projectArchiveV4';
import type { ProjectModelTransferAggregate, ProjectModelTransferExchange } from '../../types/projectModelTransfer';
import type { VideoEditorProjectRecord } from '../../types/videoEditor';
import type { NativeAssetRecord } from '../indexedDb/nativeAssetRepository';
import type { NativeAssetSnapshot } from '../nativeProjectAssetRecovery';
import { readProjectArchiveV4Files } from './projectArchiveV4';
import { indexArchiveItemsBy } from './projectArchiveAssetMetadata';
import { configValuesEqual } from '../configPatch';

function indexSnapshot(snapshot: ProjectExchangeSnapshotV2) {
  return {
    files: indexArchiveItemsBy(readProjectArchiveV4Files(snapshot), (file) => file.id),
    media: indexArchiveItemsBy(snapshot.media, (item) => item.id),
  };
}

export function materializeNativeArchiveAssetMetadata(input: {
  aggregate: ProjectModelTransferAggregate; editors: VideoEditorProjectRecord[];
  identities: ProjectModelTransferExchange['identities']; bindings: ProjectModelTransferExchange['fileBindings'];
  selected: ProjectExchangeSnapshotV2; source: ProjectExchangeSnapshotV2;
  metadata: ProjectArchivePayloadV4['assetMetadata']; local?: readonly NativeAssetSnapshot[];
}): NativeAssetRecord[] {
  if (!input.metadata) return [];
  const records: NativeAssetRecord[] = [], byPath = new Map<string, string>();
  const selectedIndex = indexSnapshot(input.selected);
  const sourceIndex = input.source === input.selected ? selectedIndex : indexSnapshot(input.source);
  const roots = indexArchiveItemsBy(input.identities.filter((item) => item.kind === 'storage-root'), (item) => item.sourceId);
  const bindingsByPath = indexArchiveItemsBy(input.bindings, (file) => JSON.stringify([file.rootRef, file.id, file.relativePath]));
  const bindingsByFile = indexArchiveItemsBy(input.bindings, (file) => JSON.stringify([file.rootRef, file.id]));
  const localKey = (root: string, path: string, bytes: number, sha256: string) => JSON.stringify([root, path, bytes, sha256]);
  const localFiles = new Set(input.local?.map((asset) => localKey(asset.rootRef, asset.path, asset.bytes, asset.sha256)));

  function unchangedFile(id: string) {
    const file = selectedIndex.files.get(id), original = sourceIndex.files.get(id);
    if (!file || !original || !configValuesEqual(original, file)) return;
    const media = selectedIndex.media.get(file.mediaId), before = sourceIndex.media.get(original.mediaId);
    if (media && before && configValuesEqual(before, media)) return { file, media };
  }

  for (const metadata of input.metadata.records) {
    const retained = unchangedFile(metadata.fileId);
    if (!retained) continue;
    const { file: selected, media: selectedMedia } = retained;
    const binding = bindingsByPath.get(JSON.stringify([selected.rootRef, selected.id, selected.relativePath]));
    const root = roots.get(selected.rootRef)?.localId;
    if (!binding || !root) throw new Error('便携素材元数据缺少目标文件绑定');
    // 同一个本机文件已有信息时默认保留；附件不参与内容三方合并，不能无声覆盖标签。
    if (localFiles.has(localKey(root, binding.localRelativePath, selectedMedia.bytes, selectedMedia.sha256))) continue;
    const pathKey = JSON.stringify([root, binding.localRelativePath]);
    if (byPath.has(pathKey)) throw new Error('多个素材附件指向同一文件');
    const assetId = `na2-${crypto.randomUUID()}`; byPath.set(pathKey, assetId);
    records.push({ assetId, projectId: input.aggregate.project.id, ownerId: input.aggregate.project.id, rootRef: root,
      primary: root === input.aggregate.project.storageRootRef, relativePath: binding.localRelativePath, bytes: selectedMedia.bytes,
      sha256: selectedMedia.sha256, createdAt: Date.now(), ...(metadata.tags ? { tags: { ...structuredClone(metadata.tags), assetId } } : {}),
      images: metadata.images?.map((image) => ({ ...structuredClone(image), assetId,
        id: `asset-image:${encodeURIComponent(assetId)}:${image.contentDigest}`,
        references: image.references.map((reference) => {
          const target = unchangedFile(reference.fileId);
          const destination = bindingsByFile.get(JSON.stringify([selected.rootRef, reference.fileId]));
          if (!target || target.file.rootRef !== selected.rootRef || !destination || target.media.bytes !== reference.bytes) {
            throw new Error('图片元数据参考文件与选中版本不一致');
          }
          const { fileId: _fileId, ...rest } = reference;
          return { ...rest, relativePath: destination.localRelativePath };
        }) })) ?? [] });
  }
  const history = new Set(['taskReceipt', 'mediaTaskReceipt', 'executionContext', 'projectScope', 'agentTask', 'mcpOperation', 'dispatchHistory', 'volcengineBinding']);
  const walk = (value: unknown, root: string, field = '', depth = 0): void => {
    if (depth > 64) throw new Error('素材引用嵌套异常');
    if (history.has(field) || !value || typeof value !== 'object') return;
    if (Array.isArray(value)) { value.forEach((item) => walk(item, root, field, depth + 1)); return; }
    const row = value as Record<string, unknown>, bound = typeof row.storageRootRef === 'string' ? row.storageRootRef : root;
    const path = typeof row.relativePath === 'string' ? row.relativePath : row.imageRelativePath;
    const id = typeof path === 'string' ? byPath.get(JSON.stringify([bound, path])) : undefined;
    if (id) { row.assetId = id; if (row.imageAssetId) { delete row.imageAssetId; delete row.imageRelativePath; row.relativePath = path; } delete row.assetSource; }
    Object.entries(row).forEach(([key, item]) => walk(item, bound, key, depth + 1));
  };
  walk(input.aggregate, input.aggregate.project.storageRootRef); walk(input.editors, input.aggregate.project.storageRootRef);
  return records;
}
