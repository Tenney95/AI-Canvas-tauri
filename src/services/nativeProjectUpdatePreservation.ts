/** 本机字段不属于协作快照；更新前检查物化结果，不能静默丢弃。 */
import type { ProjectModelTransferAggregate, ProjectModelTransferCapture, ProjectModelTransferExchange } from '../types/projectModelTransfer';
import type { ProjectExchangeEntityV2, ProjectExchangeKindV2, ProjectExchangeSnapshotV2 } from '../types/projectArchiveV4';
import { projectArchiveShotRowIdsFromSnapshot, remapProjectArchiveCanvasShotRows,
  remapProjectArchiveShotReferences, type ProjectArchiveShotRowIds } from '../utils/projectArchiveShotRows';
import { configValuesEqual } from './configPatch';
import { EXCHANGE_OMITTED_LOCAL_FIELDS } from './projectTransfer/projectExchangeDomain';

type Data = Record<string, unknown>;
const object = (value: unknown): value is Data => !!value && typeof value === 'object' && !Array.isArray(value);
const localOnlyFields = new Set(['filepath', 'imagefilepath', 'directorcapturefilepaths', 'assetid', 'imageassetid',
  'taskid', 'agenttaskid', 'polltaskid', 'requestid', 'volcenginebinding', 'videotaskstate', 'mediataskstate',
  'mediataskstage', 'runninghubstage', 'workflowapistage', 'generationstartedat', 'apikey', 'apikeyref', 'token',
  'accesstoken', 'refreshtoken', 'password', 'authorization', 'abortcontroller']);
const mediaFields = new Set(['url', 'imageUrl', 'videoUrl', 'audioUrl', 'sourceUrl', 'thumbnailUrl', 'output', 'directorCaptureUrls']);
const relativeMediaFields = ['relativePath', 'imageRelativePath', 'directorCaptureRelativePaths'];
const derivedAssetFields = new Set(['assetId', 'imageAssetId', 'assetSource', 'filePath', 'imageFilePath', 'directorCaptureFilePaths',
  'artifactId', 'mediaVersion']);
const isLocalMedia = (value: unknown) => typeof value === 'string'
  && /^(?:file:|asset:|blob:|https?:\/\/(?:asset\.localhost|tauri\.localhost)(?:[/:]|$)|[a-z]:[\\/]|[\\/])/i.test(value);
const property = (value: unknown, field: string): unknown => object(value) ? value[field] : undefined;

function arrayItem(value: unknown, item: unknown, index: number): unknown {
  if (!Array.isArray(value)) return undefined;
  const id = property(item, 'id');
  return typeof id === 'string' ? value.find((child) => property(child, 'id') === id) : value[index];
}

/** 当前节点所引用的每个素材须保留相同字节；其他新增素材不影响原节点。 */
function sameReferencedMedia(value: unknown, local: ProjectExchangeSnapshotV2, selected: ProjectExchangeSnapshotV2): boolean {
  const pending = [value], ids = new Set<string>();
  while (pending.length) {
    const item = pending.pop();
    if (typeof item === 'string' && item.startsWith('exchange-file:')) ids.add(item.slice('exchange-file:'.length));
    else if (Array.isArray(item)) pending.push(...item);
    else if (object(item)) pending.push(...Object.values(item));
  }
  return [...ids].every((id) => {
    const before = local.entities.find((item) => item.kind === 'file' && item.id === id);
    const after = selected.entities.find((item) => item.kind === 'file' && item.id === id);
    if (!before || !after || !configValuesEqual(before, after)) return false;
    const left = local.media.find((item) => item.id === before.data.mediaId);
    const right = selected.media.find((item) => item.id === after.data.mediaId);
    return !!left && !!right && configValuesEqual(left, right);
  });
}

const hasFileBinding = (value: unknown): boolean => Array.isArray(value) ? value.some(hasFileBinding)
  : typeof value === 'string' && value.startsWith('exchange-file:');
function mediaBinding(value: unknown): unknown[] {
  const paths = relativeMediaFields.map((field) => property(value, field));
  const references = hasFileBinding(paths) ? paths : [...mediaFields].map((field) => {
    const reference = property(value, field);
    return hasFileBinding(reference) ? reference : undefined;
  });
  return [property(value, 'storageRootRef'), ...references];
}

/** 从所选快照证明公开删除；仍存在的对象逐字段保留本机资料。 */
function preserveFields(before: unknown, after: unknown, prior: unknown, chosen: unknown,
  local: ProjectExchangeSnapshotV2, selected: ProjectExchangeSnapshotV2, field = '', replacedAsset = false): void {
  if (before === undefined) return;
  const normalized = field.replace(/[_-]/g, '').toLowerCase();
  const localReference = mediaFields.has(field) && before !== prior && isLocalMedia(before);
  if ((localOnlyFields.has(normalized) || localReference) && !configValuesEqual(before, after)
    && !(replacedAsset && (derivedAssetFields.has(field) || localReference))) {
    throw new Error('更新会改变本机任务或素材身份，未修改项目');
  }
  if (field === 'status' && typeof before === 'string' && ['loading', 'generating', 'running', 'pending', 'polling'].includes(before)
    && before !== after) throw new Error('更新会改变本机运行状态，未修改项目');
  const explicitlyRemoved = after === undefined && prior !== undefined && chosen === undefined;
  if (Array.isArray(before)) {
    if (!Array.isArray(after) && !explicitlyRemoved) throw new Error('更新可能丢失本机列表数据，未修改项目');
    before.forEach((item, index) => {
      const candidate = arrayItem(after, item, index);
      const oldProjection = arrayItem(prior, item, index), newProjection = arrayItem(chosen, item, index);
      if (candidate === undefined && oldProjection !== undefined && newProjection === undefined && typeof property(item, 'id') === 'string') return;
      preserveFields(item, candidate, oldProjection, newProjection, local, selected, field, replacedAsset);
    });
    return;
  }
  if (!object(before)) {
    if (after === undefined && !explicitlyRemoved && !(replacedAsset && (derivedAssetFields.has(field) || localReference))) {
      throw new Error(`更新会丢失本机专用字段（${field}），请先导出副本并人工处理；原项目未改变`);
    }
    return;
  }
  if (!object(after) && !explicitlyRemoved) throw new Error('更新可能丢失本机对象数据，未修改项目');
  const previousBinding = mediaBinding(prior), selectedBinding = mediaBinding(chosen);
  const sameBinding = configValuesEqual(previousBinding, selectedBinding) && sameReferencedMedia(previousBinding, local, selected);
  const verifiedOldBinding = hasFileBinding(previousBinding) && sameReferencedMedia(previousBinding, local, local);
  const verifiedReplacement = verifiedOldBinding && !sameBinding
    && (!hasFileBinding(selectedBinding) || sameReferencedMedia(selectedBinding, selected, selected));
  for (const [key, value] of Object.entries(before)) {
    const oldProjection = property(prior, key), newProjection = property(chosen, key);
    if (object(after) && object(prior) && object(chosen) && configValuesEqual(oldProjection, newProjection) && sameBinding) {
      const mediaField = derivedAssetFields.has(key) || relativeMediaFields.includes(key) || mediaFields.has(key) || key === 'volcengineBinding';
      if (mediaField ? verifiedOldBinding : EXCHANGE_OMITTED_LOCAL_FIELDS.has(key) && after[key] === undefined) {
        after[key] = structuredClone(value);
      }
    }
    preserveFields(value, property(after, key), oldProjection, newProjection, local, selected, key, verifiedReplacement);
  }
}

/** 归档将这些列表拆为独立实体；比较父对象时必须连同完整子树核对。 */
const ownedCollections: ReadonlyArray<readonly [string, ProjectExchangeKindV2]> = [
  ['charactersIds', 'character'], ['scenesIds', 'scene'], ['propsIds', 'prop'],
  ['referenceImagesIds', 'referenceImage'], ['voiceClipsIds', 'voiceClip'],
  ['actionsIds', 'action'], ['mediaIds', 'actionMedia'], ['shotlistRowsIds', 'shot'],
];
/** 对齐原生对象中集合的容器，成员仍由规范实体的类型、作用域和 ID 决定。 */
function projectOwnedFields(entity: ProjectExchangeEntityV2 | undefined, snapshot: ProjectExchangeSnapshotV2,
  visiting = new Set<ProjectExchangeEntityV2>()): Data | undefined {
  if (!entity) return;
  if (visiting.has(entity)) throw new Error('项目协作实体归属存在循环，未修改项目');
  visiting.add(entity);
  const result: Data = { ...entity.data };
  for (const [field, kind] of ownedCollections) {
    const ids = entity.data[field];
    if (!Array.isArray(ids)) continue;
    const collection = ids.map((id) => {
      const item = snapshot.entities.find((entry) => entry.kind === kind && entry.scopeId === entity.scopeId && entry.id === id);
      return item ? { ...projectOwnedFields(item, snapshot, visiting), id: item.id } : undefined;
    });
    if (collection.some((item) => item === undefined)) continue;
    const key = field.slice(0, -'Ids'.length);
    if (entity.kind === 'node' && kind === 'shot' && object(result.data)) result.data = { ...result.data, [key]: collection };
    else if (entity.kind === 'project' && ['character', 'scene', 'prop'].includes(kind) && object(result.content) && object(result.content.dramaAssets)) {
      result.content = { ...result.content, dramaAssets: { ...result.content.dramaAssets, [key]: collection } };
    } else result[key] = collection;
  }
  visiting.delete(entity);
  return result;
}
function sameOwnedClosure(before: ProjectExchangeEntityV2, after: ProjectExchangeEntityV2,
  local: ProjectExchangeSnapshotV2, selected: ProjectExchangeSnapshotV2, visited = new Set<string>()): boolean {
  const parent = JSON.stringify([before.kind, before.scopeId, before.id]);
  if (visited.has(parent)) return false;
  visited.add(parent);
  try {
    for (const [field, kind] of ownedCollections) {
      const ids = before.data[field], selectedIds = after.data[field];
      if (!configValuesEqual(ids, selectedIds)) return false;
      if (ids === undefined) continue;
      if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string')) return false;
      for (const id of ids) {
        const oldMatches = local.entities.filter((entity) => entity.kind === kind && entity.scopeId === before.scopeId && entity.id === id);
        const newMatches = selected.entities.filter((entity) => entity.kind === kind && entity.scopeId === after.scopeId && entity.id === id);
        if (oldMatches.length !== 1 || newMatches.length !== 1 || !configValuesEqual(oldMatches[0], newMatches[0])
          || !sameReferencedMedia(oldMatches[0].data, local, selected)
          || !sameOwnedClosure(oldMatches[0], newMatches[0], local, selected, visited)) return false;
      }
    }
    return true;
  } finally { visited.delete(parent); }
}

function retainedLocalShotRows(nodes: readonly unknown[], aliases: ProjectArchiveShotRowIds): ProjectArchiveShotRowIds {
  const retained = new Map<string, ReadonlyMap<string, string>>();
  for (const node of nodes) {
    if (!object(node) || typeof node.id !== 'string' || !object(node.data) || !Array.isArray(node.data.shotlistRows)) continue;
    const table = aliases.get(node.id);
    if (!table) continue;
    const reversed = new Map([...table].map(([from, to]) => [to, from]));
    const used = new Set<string>(), rowIds = new Map<string, string>();
    for (const row of node.data.shotlistRows) {
      if (!object(row) || typeof row.id !== 'string') continue;
      const raw = reversed.get(row.id);
      const id = raw ?? row.id;
      if (used.has(id)) throw new Error('合并镜头与本机分镜表身份冲突，未修改项目');
      if (raw !== undefined) rowIds.set(row.id, raw);
      used.add(id);
    }
    if (rowIds.size) retained.set(node.id, rowIds);
  }
  return retained;
}

/**
 * 原协作实体和引用素材均未变化的节点可直接保留原生记录；变化时拒绝丢字段。
 * 不把当前画布对象按位置套用到其他分集，ID 与画布映射必须同时匹配。
 */
export function preserveNativeUpdateFields(expected: ProjectModelTransferCapture, next: ProjectModelTransferAggregate,
  local: ProjectExchangeSnapshotV2, selected: ProjectExchangeSnapshotV2, exchange: ProjectModelTransferExchange): void {
  const oldCanvases = new Map(expected.aggregate.canvases.map((canvas) => [canvas.id, canvas]));
  const localShotRows = new Map<string, ProjectArchiveShotRowIds>();
  for (const [ordinal, canvas] of next.canvases.entries()) {
    const originalCanvas = oldCanvases.get(canvas.id); if (!originalCanvas) continue;
    const logicalCanvas = exchange.identities.find((item) => item.kind === 'canvas' && item.localId === canvas.id)?.sourceId;
    if (!logicalCanvas) throw new Error('画布协作身份缺失，不能安全更新');
    const localEntities = local.entities.filter((item) => item.scopeId === logicalCanvas);
    const aliases = projectArchiveShotRowIdsFromSnapshot(originalCanvas.nodes, localEntities.filter((item) => item.kind === 'node'));
    const old = remapProjectArchiveCanvasShotRows(originalCanvas, aliases);
    for (const [field, kind] of [['nodes', 'node'], ['edges', 'edge'], ['groups', 'group']] as const) {
      const source = old[field], target = canvas[field];
      for (let index = 0; index < target.length; index++) {
        const candidate = target[index];
        if (!object(candidate) || typeof candidate.id !== 'string') continue;
        const original = source.find((item) => object(item) && item.id === candidate.id);
        if (!original) continue;
        const previous = localEntities.find((item) => item.kind === kind && item.id === candidate.id);
        const result = selected.entities.find((item) => item.kind === kind && item.scopeId === logicalCanvas && item.id === candidate.id);
        if (previous && result && configValuesEqual(previous, result) && sameReferencedMedia(previous.data, local, selected)
          && sameOwnedClosure(previous, result, local, selected)) target[index] = structuredClone(original);
        else preserveFields(original, candidate, projectOwnedFields(previous, local), projectOwnedFields(result, selected), local, selected);
      }
    }
    if (aliases.size) {
      const retained = retainedLocalShotRows(canvas.nodes, aliases);
      if (retained.size) {
        localShotRows.set(canvas.id, retained);
        next.canvases[ordinal] = remapProjectArchiveCanvasShotRows(canvas, retained);
      }
    }
  }
  const oldProject = local.entities.find((item) => item.kind === 'project' && item.id === local.rootProjectId);
  const newProject = selected.entities.find((item) => item.kind === 'project' && item.id === selected.rootProjectId);
  if (oldProject && newProject && configValuesEqual(oldProject.data.content, newProject.data.content)
    && sameReferencedMedia(oldProject.data.content, local, selected)
    && sameOwnedClosure(oldProject, newProject, local, selected)) next.content = structuredClone(expected.aggregate.content);
  else preserveFields(expected.aggregate.content, next.content, projectOwnedFields(oldProject, local)?.content,
    projectOwnedFields(newProject, selected)?.content, local, selected);
  if (oldProject && newProject && configValuesEqual(oldProject.data.defaultSettings, newProject.data.defaultSettings)
    && sameReferencedMedia(oldProject.data.defaultSettings, local, selected)) {
    next.project.defaultSettings = structuredClone(expected.aggregate.project.defaultSettings);
  } else preserveFields(expected.aggregate.project.defaultSettings, next.project.defaultSettings,
    oldProject?.data.defaultSettings, newProject?.data.defaultSettings, local, selected);
  const standaloneCanvas = next.project.kind === 'standalone' ? next.canvases[0] : undefined;
  const standaloneRows = standaloneCanvas ? localShotRows.get(standaloneCanvas.id) : undefined;
  if (standaloneRows) next.content = remapProjectArchiveShotReferences(next.content, standaloneRows);
  for (const episode of next.episodes) {
    const original = expected.aggregate.episodes.find((item) => item.id === episode.id);
    if (!original) continue;
    const logical = exchange.identities.find((item) => item.kind === 'episode' && item.localId === episode.id)?.sourceId;
    const previous = local.entities.find((item) => item.kind === 'episode' && item.id === logical);
    const result = selected.entities.find((item) => item.kind === 'episode' && item.id === logical);
    if (previous && result && configValuesEqual(previous.data.settingsPolicy, result.data.settingsPolicy)
      && sameReferencedMedia(previous.data.settingsPolicy, local, selected)) episode.settingsPolicy = structuredClone(original.settingsPolicy);
    else preserveFields(original.settingsPolicy, episode.settingsPolicy, previous?.data.settingsPolicy, result?.data.settingsPolicy, local, selected);
    const before = expected.aggregate.episodeContents.find((item) => item.episodeId === episode.id);
    const index = next.episodeContents.findIndex((item) => item.episodeId === episode.id);
    const after = next.episodeContents[index];
    if (before && after && previous && result && configValuesEqual(previous.data.content, result.data.content)
      && sameReferencedMedia(previous.data.content, local, selected)) next.episodeContents[index] = structuredClone(before);
    else if (before && after) preserveFields(before, after, previous?.data.content, result?.data.content, local, selected);
    const rows = localShotRows.get(episode.canvasId);
    if (rows) {
      episode.settingsPolicy = remapProjectArchiveShotReferences(episode.settingsPolicy, rows);
      if (after) next.episodeContents[index] = remapProjectArchiveShotReferences(next.episodeContents[index], rows);
    }
  }
}
