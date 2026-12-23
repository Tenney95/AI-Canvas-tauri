/** 项目目录与聚合的只读解析（单轨原生模型：FolderV1 + v0.11.x IDB 只读兜底）。 */
import { configValuesEqual } from './configPatch';
import type { NativeProjectAggregate, NativeProjectIdentities } from './indexedDb/nativeProjectRepository';

type NativeProject = NativeProjectAggregate;

export type ProjectCatalogEntry = {
  dataModel: 'native';
  project: NativeProject['project'];
  episodes: NativeProject['episodes'];
  episodeIds: string[];
  canvasIds: string[];
};

export type ResolvedProjectModel =
  | { dataModel: 'native'; target: 'project' | 'episode' | 'canvas'; aggregate: NativeProject }
  | { dataModel: 'missing' };

function nativeEntryIds(entry: NativeProjectIdentities): string[] {
  return [entry.project.id, ...entry.episodeIds, ...entry.canvasIds];
}

async function readNativeCatalog(isolateInvalidProjects: boolean) {
  const repository = await import('./indexedDb/nativeProjectRepository');
  const catalog = isolateInvalidProjects
    ? await repository.readNativeProjectIdentityCatalog()
    : { entries: await repository.listNativeProjectIdentities(), unavailableIds: new Set<string>() };
  const identities = new Set<string>();
  for (const entry of catalog.entries) {
    for (const id of nativeEntryIds(entry)) {
      if (identities.has(id)) throw new Error('项目或画布身份重复，无法安全判别');
      identities.add(id);
    }
  }
  return catalog;
}

/** 批量核对待分配身份。保留损坏记录的占用，实际写入仍须在事务里再次验证。 */
export async function readOccupiedProjectIds(ids: readonly string[]): Promise<Set<string>> {
  const candidates = new Set(ids);
  if (!candidates.size) return new Set();
  const occupied = new Set<string>();
  const catalog = await readNativeCatalog(true);
  for (const id of catalog.unavailableIds) if (candidates.has(id)) occupied.add(id);
  for (const entry of catalog.entries) {
    for (const id of nativeEntryIds(entry)) if (candidates.has(id)) occupied.add(id);
  }
  return occupied;
}

export async function listProjectCatalog(options: { isolateInvalidNativeProjects?: boolean } = {}): Promise<ProjectCatalogEntry[]> {
  const isolate = options.isolateInvalidNativeProjects === true;
  const native = await readNativeCatalog(isolate);
  return native.entries.map(({ project, episodes, episodeIds, canvasIds }): ProjectCatalogEntry => ({
    dataModel: 'native',
    project,
    episodes,
    episodeIds,
    canvasIds,
  }));
}

export async function resolveProjectModel(id: string): Promise<ResolvedProjectModel> {
  if (typeof id !== 'string' || !id.trim() || id.length > 256) throw new Error('项目身份无效');
  const native = await readNativeCatalog(true);
  if (native.unavailableIds.has(id)) {
    throw new Error('项目身份不可用，请核对原始数据');
  }
  const matches = native.entries.filter((item) => nativeEntryIds(item).includes(id));
  if (matches.length > 1) throw new Error('项目身份冲突，请先核对原始数据');
  if (matches[0]) {
    const { readNativeProject } = await import('./indexedDb/nativeProjectRepository');
    const selected = matches[0];
    const aggregate = await readNativeProject(selected.project.id);
    const sorted = (ids: string[]) => [...ids].sort();
    if (!aggregate || !configValuesEqual(selected.project, aggregate.project)
      || !configValuesEqual(selected.episodes, aggregate.episodes)
      || !configValuesEqual(sorted(selected.episodeIds), sorted(aggregate.episodes.map((item) => item.id)))
      || !configValuesEqual(sorted(selected.canvasIds), sorted(aggregate.canvases.map((item) => item.id)))) {
      throw new Error('项目目录在读取期间变化，请重试');
    }
    return {
      dataModel: 'native',
      target: selected.project.id === id ? 'project'
        : selected.episodeIds.includes(id) ? 'episode' : 'canvas',
      aggregate,
    };
  }
  return { dataModel: 'missing' };
}
