/** 每次捕获独立建表，保留原先 find 的首条匹配和素材根隔离。 */
import type { ProjectModelTransferExchange } from '../../types/projectModelTransfer';
import type { ProjectModelArchiveAsset } from './projectModelArchiveService';

export function byArchivePath<T extends { path: string; aliases?: readonly string[] }>(items: readonly T[]) {
  const index = new Map<string, T>();
  for (const item of items) {
    if (!index.has(item.path)) index.set(item.path, item);
    for (const alias of item.aliases ?? []) if (!index.has(alias)) index.set(alias, item);
  }
  return index;
}

type LogicalFile = Pick<ProjectModelTransferExchange['fileBindings'][number], 'rootRef' | 'id' | 'relativePath'>;
const fileKey = (file: LogicalFile) => JSON.stringify([file.rootRef, file.id, file.relativePath]);

export function archiveSourceIndex(exchange: Pick<ProjectModelTransferExchange, 'identities' | 'fileBindings'>, assets: readonly ProjectModelArchiveAsset[]) {
  const roots = new Map<string, string>();
  for (const row of exchange.identities) {
    if (row.kind === 'storage-root' && !roots.has(row.sourceId)) roots.set(row.sourceId, row.localId);
  }
  const bindings = new Map<string, string>();
  for (const file of exchange.fileBindings) {
    const key = fileKey(file);
    if (!bindings.has(key)) bindings.set(key, file.localRelativePath);
  }
  const groups = new Map<string, ProjectModelArchiveAsset[]>();
  for (const asset of assets) {
    const group = groups.get(asset.rootRef);
    if (group) group.push(asset);
    else groups.set(asset.rootRef, [asset]);
  }
  const sources = new Map([...groups].map(([root, items]) => [root, byArchivePath(items)]));
  return (file: LogicalFile) => {
    const root = roots.get(file.rootRef);
    const path = bindings.get(fileKey(file));
    return root === undefined || path === undefined ? undefined : sources.get(root)?.get(path);
  };
}
