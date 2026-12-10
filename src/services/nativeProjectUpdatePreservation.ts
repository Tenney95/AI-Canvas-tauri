/** 本机字段不属于协作快照；更新前检查物化结果，不能静默丢弃。 */
import type { ProjectModelTransferAggregate, ProjectModelTransferCapture, ProjectModelTransferExchange } from '../types/projectModelTransfer';
import type { ProjectExchangeEntityV2, ProjectExchangeKindV2, ProjectExchangeSnapshotV2 } from '../types/projectArchiveV4';
import { configValuesEqual } from './configPatch';
import { EXCHANGE_OMITTED_LOCAL_FIELDS } from './projectTransfer/projectExchangeDomain';

type Data = Record<string, unknown>;
const object = (value: unknown): value is Data => !!value && typeof value === 'object' && !Array.isArray(value);
const activeTaskOrSecretFields = new Set([
  'taskid', 'agenttaskid', 'polltaskid', 'requestid',
  'apikey', 'apikeyref', 'token', 'accesstoken', 'refreshtoken', 'password', 'authorization', 'abortcontroller',
]);
const generationTelemetryFields = new Set([
  'videotaskstate', 'mediataskstate', 'mediataskstage', 'runninghubstage', 'workflowapistage', 'generationstartedat',
]);
const activeGenerationStates = new Set(['loading', 'generating', 'running', 'pending', 'polling', 'submitted', 'queued']);
const localMediaIdentityFields = new Set([
  'filepath', 'imagefilepath', 'directorcapturefilepaths', 'assetid', 'imageassetid', 'volcenginebinding',
]);
const mediaFields = new Set(['url', 'imageUrl', 'videoUrl', 'audioUrl', 'sourceUrl', 'output', 'thumbnailUrl', 'directorCaptureUrls', 'mattingMask', 'annotation']);
const nonMediaOmittedFields = new Set(['dataFolder', 'snapshot', 'createdAt', 'updatedAt', 'selected', 'dragging',
  'resizing', 'measured', 'internals', 'positionAbsolute', 'progress', 'error', 'isGenerating', 'isLoading',
  'generationStatus', 'comfyH3MemoryApplied']);
const mediaOmittedFields = new Set(['assetId', 'imageAssetId', 'assetSource', 'filePath', 'imageFilePath',
  'directorCaptureFilePaths', 'thumbnailUrl', 'sourceUrl', 'artifactId', 'mediaVersion', 'volcengineBinding']);
const ownedCollectionFieldToIds: Record<string, string> = {
  characters: 'charactersIds', scenes: 'scenesIds', props: 'propsIds',
  referenceImages: 'referenceImagesIds', voiceClips: 'voiceClipsIds',
  actions: 'actionsIds', media: 'mediaIds', shotlistRows: 'shotlistRowsIds',
};

export type NativeUpdateDropKind =
  | 'list-item-removed'
  | 'list-replaced'
  | 'object-replaced'
  | 'field-removed'
  | 'settings-removed';

export interface NativeUpdateDropWarning {
  /** 机器可读稳定标识，用于二次确认时精确核对用户已放行的条目。 */
  id: string;
  kind: NativeUpdateDropKind;
  /** 人类可读的归属范围（分集、画布节点、项目内容等）。 */
  scope: string;
  /** 发生丢失的字段或列表路径。 */
  path: string;
  /** 脱敏后的被移除条目名称或原值摘要。 */
  detail: string;
}

export interface PreserveNativeUpdateOptions {
  /** 用户已查看明细并确认允许继续的条目 ID 列表；高危本机任务/密钥/未替换媒体身份仍不可绕过。 */
  confirmedDropIds?: readonly string[];
}

/** 存在可由用户核对决定是否继续的本机数据丢失风险时抛出，附带完整脱敏明细。 */
export class NativeUpdateDataLossConfirmationError extends Error {
  readonly warnings: readonly NativeUpdateDropWarning[];

  constructor(warnings: readonly NativeUpdateDropWarning[]) {
    const preview = warnings
      .slice(0, 3)
      .map((item) => `${item.scope} · ${item.path}${item.detail ? `（${item.detail}）` : ''}`)
      .join('；');
    const suffix = warnings.length > 3 ? ` 等 ${warnings.length} 项` : '';
    super(`更新可能丢失本机数据（${preview}${suffix}），未修改项目`);
    this.name = 'NativeUpdateDataLossConfirmationError';
    this.warnings = warnings;
  }
}

function summarizeDroppedValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return '（空文本）';
    if (/^(?:file:|asset:|blob:|https?:\/\/|[a-z]:[\\/]|\/|\\\\)/i.test(trimmed)) return '本地路径或链接';
    return trimmed.length > 48 ? `${trimmed.slice(0, 48)}…` : trimmed;
  }
  if (Array.isArray(value)) return `共 ${value.length} 项`;
  if (object(value)) {
    const title = [value.name, value.label, value.title]
      .find((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)?.trim();
    const id = typeof value.id === 'string' && value.id.trim().length > 0 ? value.id.trim() : undefined;
    if (title && id && title !== id) return `${title} (${id})`;
    if (title) return title;
    if (id) return id;
    const keys = Object.keys(value).slice(0, 3);
    return keys.length ? `含字段：${keys.join(', ')}` : '对象';
  }
  return '';
}

function hasProtectedLocalState(value: unknown, field = '', visited = new Set<unknown>()): boolean {
  const normalized = field.replace(/[_-]/g, '').toLowerCase();
  if (normalized && activeTaskOrSecretFields.has(normalized) && value !== undefined) return true;
  if (field === 'status' && typeof value === 'string' && ['loading', 'generating', 'running', 'pending', 'polling'].includes(value)) {
    return true;
  }
  if (normalized && generationTelemetryFields.has(normalized)
    && typeof value === 'string' && activeGenerationStates.has(value.toLowerCase())) {
    return true;
  }
  if (!value || typeof value !== 'object') return false;
  if (visited.has(value)) return false;
  visited.add(value);
  if (Array.isArray(value)) return value.some((item) => hasProtectedLocalState(item, '', visited));
  return Object.entries(value as Data).some(([key, child]) => hasProtectedLocalState(child, key, visited));
}

function recordDropWarning(ctx: DropCheckContext, kind: NativeUpdateDropKind, path: string, detail: string): void {
  const normalizedPath = path || '(root)';
  const id = `${kind}|${ctx.scopeKey}|${normalizedPath}`;
  if (ctx.warnings.some((item) => item.id === id)) return;
  ctx.warnings.push({ id, kind, scope: ctx.scope, path: normalizedPath, detail });
}

function collectMediaBindings(value: unknown, snapshot: ProjectExchangeSnapshotV2, path = ''): Map<string, { file: ProjectExchangeEntityV2 | undefined; media: ProjectExchangeSnapshotV2['media'][number] | undefined }> {
  const result = new Map<string, { file: ProjectExchangeEntityV2 | undefined; media: ProjectExchangeSnapshotV2['media'][number] | undefined }>();
  const walk = (current: unknown, currentPath: string) => {
    if (typeof current === 'string' && current.startsWith('exchange-file:')) {
      const id = current.slice('exchange-file:'.length);
      const file = snapshot.entities.find((item) => item.kind === 'file' && item.id === id);
      const media = file ? snapshot.media.find((item) => item.id === file.data.mediaId) : undefined;
      result.set(currentPath, { file, media });
      return;
    }
    if (Array.isArray(current)) {
      current.forEach((item, index) => walk(item, `${currentPath}[${index}]`));
      return;
    }
    if (object(current)) {
      for (const [key, item] of Object.entries(current)) {
        if (key.endsWith('Ids') && Object.values(ownedCollectionFieldToIds).includes(key)) continue;
        walk(item, currentPath ? `${currentPath}.${key}` : key);
      }
    }
  };
  walk(value, path);
  return result;
}

/** 比较同一对象在 local 与 selected 之间的全部受管文件绑定是否完全一致（路径位点、逻辑文件与内容字节均不变）。 */
function sameReferencedMedia(beforeValue: unknown, afterValue: unknown,
  local: ProjectExchangeSnapshotV2, selected: ProjectExchangeSnapshotV2): boolean {
  const beforeBindings = collectMediaBindings(beforeValue, local);
  const afterBindings = collectMediaBindings(afterValue, selected);
  if (beforeBindings.size !== afterBindings.size) return false;
  for (const [path, before] of beforeBindings) {
    const after = afterBindings.get(path);
    if (!before.file || !after?.file || !before.media || !after.media
      || !configValuesEqual(before.file, after.file)
      || !configValuesEqual(before.media, after.media)) return false;
  }
  return true;
}

function hasProvedMediaChange(beforeValue: unknown, afterValue: unknown,
  local: ProjectExchangeSnapshotV2, selected: ProjectExchangeSnapshotV2): boolean {
  const beforeBindings = collectMediaBindings(beforeValue, local);
  const afterBindings = collectMediaBindings(afterValue, selected);
  return (beforeBindings.size > 0 || afterBindings.size > 0) && !sameReferencedMedia(beforeValue, afterValue, local, selected);
}

function lookupEntityPair(id: string, local: ProjectExchangeSnapshotV2, selected: ProjectExchangeSnapshotV2,
  scopeId?: string, kind?: ProjectExchangeKindV2): { previous?: ProjectExchangeEntityV2; result?: ProjectExchangeEntityV2 } {
  const matches = local.entities.filter((entity) => entity.id === id
    && (scopeId === undefined || entity.scopeId === scopeId)
    && (kind === undefined || entity.kind === kind));
  const previous = matches.length === 1 ? matches[0] : undefined;
  const result = previous
    ? selected.entities.find((entity) => entity.id === previous.id && entity.kind === previous.kind && entity.scopeId === previous.scopeId)
    : undefined;
  return { previous, result };
}

interface DropCheckContext {
  local: ProjectExchangeSnapshotV2;
  selected: ProjectExchangeSnapshotV2;
  scopeKey: string;
  scope: string;
  path: string;
  warnings: NativeUpdateDropWarning[];
  previousEntity?: ProjectExchangeEntityV2;
  selectedEntity?: ProjectExchangeEntityV2;
  localView?: unknown;
  selectedView?: unknown;
  mediaReplaced?: boolean;
}

function authorizedCollectionRemoval(collectionKey: string, itemId: string, ctx: DropCheckContext): boolean {
  const idsField = ownedCollectionFieldToIds[collectionKey];
  if (idsField && ctx.previousEntity && ctx.selectedEntity) {
    const prevIds = ctx.previousEntity.data[idsField];
    const nextIds = ctx.selectedEntity.data[idsField];
    if (Array.isArray(prevIds) && prevIds.includes(itemId) && (!Array.isArray(nextIds) || !nextIds.includes(itemId))) {
      return true;
    }
  }
  if (Array.isArray(ctx.localView) && Array.isArray(ctx.selectedView)) {
    const inLocal = ctx.localView.some((entry) => object(entry) && entry.id === itemId);
    const inSelected = ctx.selectedView.some((entry) => object(entry) && entry.id === itemId);
    if (inLocal && !inSelected) return true;
  }
  return false;
}

/** 只比较仍然存在的对象；显式删除整个节点/分集或经选中快照授权移除的公开字段与参考图由合并选择决定。 */
function assertNoDroppedFields(before: unknown, after: unknown, ctx: DropCheckContext, field = ''): void {
  const normalized = field.replace(/[_-]/g, '').toLowerCase();
  if (activeTaskOrSecretFields.has(normalized) && !configValuesEqual(before, after)) {
    throw new Error('更新会改变本机任务或素材身份，未修改项目');
  }
  if (generationTelemetryFields.has(normalized) && !configValuesEqual(before, after)) {
    const activeState = typeof before === 'string' && activeGenerationStates.has(before.toLowerCase());
    if (activeState || !ctx.mediaReplaced) throw new Error('更新会改变本机任务或素材身份，未修改项目');
  }
  if (localMediaIdentityFields.has(normalized) && !configValuesEqual(before, after)) {
    if (!ctx.mediaReplaced) throw new Error('更新会改变本机任务或素材身份，未修改项目');
  }
  if (field === 'status' && typeof before === 'string' && ['loading', 'generating', 'running', 'pending', 'polling'].includes(before)
    && before !== after) throw new Error('更新会改变本机运行状态，未修改项目');
  if (mediaFields.has(field) && typeof before === 'string'
    && /^(?:file:|asset:|blob:|https?:\/\/(?:asset\.localhost|tauri\.localhost)|[a-z]:[\\/]|\\\\)/i.test(before)
    && before !== after) {
    if (!ctx.mediaReplaced) throw new Error('更新会改变本机媒体引用，未修改项目');
  }
  if (Array.isArray(before) && !Array.isArray(after)) {
    if (hasProtectedLocalState(before)) throw new Error('更新会改变本机任务或素材身份，未修改项目');
    recordDropWarning(ctx, 'list-replaced', ctx.path || field, summarizeDroppedValue(before));
    return;
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    for (let index = 0; index < before.length; index++) {
      const item = before[index];
      const id = object(item) && typeof item.id === 'string' ? item.id : undefined;
      const itemPath = `${ctx.path || field}[${id ?? index}]`;
      const candidate = id ? after.find((value) => object(value) && value.id === id) : after[index];
      if (candidate === undefined && item !== undefined) {
        if (id && authorizedCollectionRemoval(field, id, ctx)) continue;
        if (hasProtectedLocalState(item)) throw new Error('更新会改变本机任务或素材身份，未修改项目');
        recordDropWarning(ctx, 'list-item-removed', itemPath, summarizeDroppedValue(item));
        continue;
      }
      if (candidate !== undefined) {
        let itemCtx: DropCheckContext = { ...ctx, path: itemPath };
        if (id) {
          const pair = lookupEntityPair(id, ctx.local, ctx.selected, ctx.previousEntity?.scopeId);
          if (pair.previous && pair.result) {
            itemCtx = {
              ...ctx,
              path: itemPath,
              previousEntity: pair.previous, selectedEntity: pair.result,
              localView: pair.previous.data, selectedView: pair.result.data,
              mediaReplaced: hasProvedMediaChange(pair.previous.data, pair.result.data, ctx.local, ctx.selected),
            };
          } else if (Array.isArray(ctx.localView) && Array.isArray(ctx.selectedView)) {
            const lv = ctx.localView.find((entry) => object(entry) && entry.id === id);
            const sv = ctx.selectedView.find((entry) => object(entry) && entry.id === id);
            itemCtx = { ...ctx, path: itemPath, localView: lv, selectedView: sv,
              mediaReplaced: ctx.mediaReplaced || (lv !== undefined && sv !== undefined && hasProvedMediaChange(lv, sv, ctx.local, ctx.selected)) };
          }
        } else if (Array.isArray(ctx.localView) && Array.isArray(ctx.selectedView)) {
          itemCtx = { ...ctx, path: itemPath, localView: ctx.localView[index], selectedView: ctx.selectedView[index] };
        }
        assertNoDroppedFields(item, candidate, itemCtx, field);
      }
    }
    return;
  }
  if (object(before) && !object(after)) {
    if (hasProtectedLocalState(before)) throw new Error('更新会改变本机任务或素材身份，未修改项目');
    recordDropWarning(ctx, 'object-replaced', ctx.path || field, summarizeDroppedValue(before));
    return;
  }
  if (!object(before) || !object(after)) return;
  let currentCtx = ctx;
  if (typeof before.id === 'string' && before.id === after.id && before.id !== ctx.previousEntity?.id) {
    const pair = lookupEntityPair(before.id, ctx.local, ctx.selected, ctx.previousEntity?.scopeId);
    if (pair.previous && pair.result) {
      currentCtx = {
        ...ctx,
        previousEntity: pair.previous, selectedEntity: pair.result,
        localView: pair.previous.data, selectedView: pair.result.data,
        mediaReplaced: hasProvedMediaChange(pair.previous.data, pair.result.data, ctx.local, ctx.selected),
      };
    }
  }
  const localObj = object(currentCtx.localView) ? currentCtx.localView : undefined;
  const selectedObj = object(currentCtx.selectedView) ? currentCtx.selectedView : undefined;
  for (const [key, value] of Object.entries(before)) {
    if (value === undefined) continue;
    const normalizedKey = key.replace(/[_-]/g, '').toLowerCase();
    const childPath = currentCtx.path ? `${currentCtx.path}.${key}` : key;
    if (!Object.hasOwn(after, key)) {
      if (activeTaskOrSecretFields.has(normalizedKey) || hasProtectedLocalState(value, key)) {
        throw new Error(`更新会丢失本机专用字段（${key}），请先导出副本并人工处理；原项目未改变`);
      }
      const isCompletedTelemetry = generationTelemetryFields.has(normalizedKey)
        && !(typeof value === 'string' && activeGenerationStates.has(value.toLowerCase()));
      const authorizedPublicRemoval = Boolean(localObj && Object.hasOwn(localObj, key) && selectedObj && !Object.hasOwn(selectedObj, key));
      const authorizedMediaDrop = Boolean(currentCtx.mediaReplaced
        && (mediaOmittedFields.has(key) || mediaFields.has(key) || key === 'storageRootRef' || isCompletedTelemetry));
      if (authorizedPublicRemoval || authorizedMediaDrop) continue;
      recordDropWarning(currentCtx, 'field-removed', childPath, summarizeDroppedValue(value));
      continue;
    }
    const childLocal = localObj?.[key];
    const childSelected = selectedObj?.[key];
    const childCtx: DropCheckContext = {
      ...currentCtx,
      path: childPath,
      localView: childLocal,
      selectedView: childSelected,
      mediaReplaced: currentCtx.mediaReplaced
        || (childLocal !== undefined && childSelected !== undefined && hasProvedMediaChange(childLocal, childSelected, ctx.local, ctx.selected)),
    };
    assertNoDroppedFields(value, after[key], childCtx, key);
  }
}

const PRESERVED_ASSET_IDENTITY_KEYS = [
  'assetId', 'imageAssetId', 'assetSource', 'storageRootRef',
  'relativePath', 'imageRelativePath', 'mattingMaskRelativePath', 'mattingMaskStorageRootRef',
  'annotationRelativePath', 'annotationStorageRootRef', 'directorCaptureRelativePaths',
  'filePath', 'imageFilePath', 'directorCaptureFilePaths',
  'url', 'imageUrl', 'videoUrl', 'audioUrl', 'output', 'sourceUrl', 'thumbnailUrl', 'directorCaptureUrls',
  'mattingMask', 'annotation', 'volcengineBinding',
] as const;

function copyPreservedLocalFields(from: Data, to: Data, includeMediaIdentity: boolean): void {
  if (includeMediaIdentity) {
    for (const key of PRESERVED_ASSET_IDENTITY_KEYS) {
      if (Object.hasOwn(from, key)) to[key] = structuredClone(from[key]);
    }
    for (const key of EXCHANGE_OMITTED_LOCAL_FIELDS) {
      if (Object.hasOwn(from, key) && !Object.hasOwn(to, key)) to[key] = structuredClone(from[key]);
    }
    return;
  }
  for (const key of nonMediaOmittedFields) {
    if (Object.hasOwn(from, key) && !Object.hasOwn(to, key)) to[key] = structuredClone(from[key]);
  }
}

/** 内容字段可更新；仅在同一已验证素材绑定和字节均不变时保留本机索引与路径，换用对方新素材时不再覆写回旧图。 */
function preserveAssetIdentityFields(before: unknown, after: unknown, local: ProjectExchangeSnapshotV2, selected: ProjectExchangeSnapshotV2,
  scopeId?: string): void {
  if (Array.isArray(before) && Array.isArray(after)) {
    for (let index = 0; index < before.length; index++) {
      const source = before[index], id = object(source) && typeof source.id === 'string' ? source.id : undefined;
      const target = id ? after.find((item) => object(item) && item.id === id) : after[index];
      if (target !== undefined) preserveAssetIdentityFields(source, target, local, selected, scopeId);
    }
    return;
  }
  if (!object(before) || !object(after)) return;
  if (typeof before.id === 'string' && before.id === after.id) {
    const { previous, result } = lookupEntityPair(before.id, local, selected, scopeId);
    if (previous && result) {
      const unchangedMedia = sameReferencedMedia(previous.data, result.data, local, selected);
      copyPreservedLocalFields(before, after, unchangedMedia);
      if (previous.kind === 'node' && object(before.data) && object(after.data)) {
        const nodeMediaUnchanged = sameReferencedMedia(previous.data.data, result.data.data, local, selected);
        copyPreservedLocalFields(before.data, after.data, nodeMediaUnchanged);
      }
    }
  }
  for (const [key, value] of Object.entries(before)) if (Object.hasOwn(after, key)) preserveAssetIdentityFields(value, after[key], local, selected, scopeId);
}

/** 归档将这些列表拆为独立实体；比较父对象时必须连同完整子树核对。 */
const ownedCollections: ReadonlyArray<readonly [string, ProjectExchangeKindV2]> = [
  ['charactersIds', 'character'], ['scenesIds', 'scene'], ['propsIds', 'prop'],
  ['referenceImagesIds', 'referenceImage'], ['voiceClipsIds', 'voiceClip'],
  ['actionsIds', 'action'], ['mediaIds', 'actionMedia'], ['shotlistRowsIds', 'shot'],
];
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
          || !sameReferencedMedia(oldMatches[0].data, newMatches[0].data, local, selected)
          || !sameOwnedClosure(oldMatches[0], newMatches[0], local, selected, visited)) return false;
      }
    }
    return true;
  } finally { visited.delete(parent); }
}

const canvasElementKindLabel: Record<'node' | 'edge' | 'group', string> = {
  node: '画布节点',
  edge: '画布连线',
  group: '画布分组',
};

function describeCanvasElement(canvasLabel: string, kind: 'node' | 'edge' | 'group', element: Data): string {
  const data = object(element.data) ? element.data : undefined;
  const label = [data?.label, data?.title, element.label, element.name]
    .find((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)?.trim();
  const id = typeof element.id === 'string' ? element.id : '';
  const name = label && label !== id ? `${label} (${id})` : (label || id);
  return `${canvasLabel} · ${canvasElementKindLabel[kind]}${name ? `「${name}」` : ''}`;
}

/**
 * 原协作实体和引用素材均未变化的节点可直接保留原生记录；变化时依据所选快照区分授权变更与未授权丢字段。
 * 不把当前画布对象按位置套用到其他分集，ID 与画布映射必须同时匹配。
 */
export function preserveNativeUpdateFields(expected: ProjectModelTransferCapture, next: ProjectModelTransferAggregate,
  local: ProjectExchangeSnapshotV2, selected: ProjectExchangeSnapshotV2, exchange: ProjectModelTransferExchange,
  options?: PreserveNativeUpdateOptions): void {
  const warnings: NativeUpdateDropWarning[] = [];
  const episodeNames = new Map(expected.aggregate.episodes.map((ep) => [ep.id, ep.name]));
  const oldCanvases = new Map(expected.aggregate.canvases.map((canvas) => [canvas.id, canvas]));
  for (const canvas of next.canvases) {
    const old = oldCanvases.get(canvas.id); if (!old) continue;
    const logicalCanvas = exchange.identities.find((item) => item.kind === 'canvas' && item.localId === canvas.id)?.sourceId;
    if (!logicalCanvas) throw new Error('画布协作身份缺失，不能安全更新');
    const canvasLabel = (canvas.episodeId && episodeNames.get(canvas.episodeId)) || '画布';
    for (const [field, kind] of [['nodes', 'node'], ['edges', 'edge'], ['groups', 'group']] as const) {
      const source = old[field], target = canvas[field];
      for (let index = 0; index < target.length; index++) {
        const candidate = target[index];
        if (!object(candidate) || typeof candidate.id !== 'string') continue;
        const original = source.find((item) => object(item) && item.id === candidate.id);
        if (!original) continue;
        const previous = local.entities.find((item) => item.kind === kind && item.scopeId === logicalCanvas && item.id === candidate.id);
        const result = selected.entities.find((item) => item.kind === kind && item.scopeId === logicalCanvas && item.id === candidate.id);
        if (previous && result && configValuesEqual(previous, result) && sameReferencedMedia(previous.data, result.data, local, selected)
          && sameOwnedClosure(previous, result, local, selected)) target[index] = structuredClone(original);
        else {
          preserveAssetIdentityFields(original, candidate, local, selected, logicalCanvas);
          assertNoDroppedFields(original, candidate, {
            local, selected,
            scopeKey: `canvas:${logicalCanvas}:${kind}:${candidate.id}`,
            scope: describeCanvasElement(canvasLabel, kind, object(original) ? original : candidate),
            path: '',
            warnings,
            previousEntity: previous, selectedEntity: result,
            localView: previous?.data, selectedView: result?.data,
            mediaReplaced: Boolean(previous && result && hasProvedMediaChange(previous.data, result.data, local, selected)),
          });
        }
      }
    }
  }
  const oldProject = local.entities.find((item) => item.kind === 'project' && item.id === local.rootProjectId);
  const newProject = selected.entities.find((item) => item.kind === 'project' && item.id === selected.rootProjectId);
  if (oldProject && newProject && configValuesEqual(oldProject.data.content, newProject.data.content)
    && sameReferencedMedia(oldProject.data.content, newProject.data.content, local, selected)
    && sameOwnedClosure(oldProject, newProject, local, selected)) next.content = structuredClone(expected.aggregate.content);
  else {
    preserveAssetIdentityFields(expected.aggregate.content, next.content, local, selected, local.rootProjectId);
    assertNoDroppedFields(expected.aggregate.content, next.content, {
      local, selected,
      scopeKey: 'project:content',
      scope: '项目内容',
      path: '',
      warnings,
      previousEntity: oldProject, selectedEntity: newProject,
      localView: oldProject?.data.content, selectedView: newProject?.data.content,
      mediaReplaced: Boolean(oldProject && newProject && hasProvedMediaChange(oldProject.data.content, newProject.data.content, local, selected)),
    });
  }
  if (oldProject && newProject && configValuesEqual(oldProject.data.defaultSettings, newProject.data.defaultSettings)
    && sameReferencedMedia(oldProject.data.defaultSettings, newProject.data.defaultSettings, local, selected)) {
    next.project.defaultSettings = structuredClone(expected.aggregate.project.defaultSettings);
  } else if (expected.aggregate.project.defaultSettings && next.project.defaultSettings) {
    assertNoDroppedFields(expected.aggregate.project.defaultSettings, next.project.defaultSettings, {
      local, selected,
      scopeKey: 'project:defaultSettings',
      scope: '项目默认设置',
      path: '',
      warnings,
      previousEntity: oldProject, selectedEntity: newProject,
      localView: oldProject?.data.defaultSettings, selectedView: newProject?.data.defaultSettings,
      mediaReplaced: Boolean(oldProject && newProject && hasProvedMediaChange(oldProject.data.defaultSettings, newProject.data.defaultSettings, local, selected)),
    });
  } else if (expected.aggregate.project.defaultSettings && !next.project.defaultSettings) {
    warnings.push({
      id: 'settings-removed|project:defaultSettings|defaultSettings',
      kind: 'settings-removed',
      scope: '项目默认设置',
      path: 'defaultSettings',
      detail: summarizeDroppedValue(expected.aggregate.project.defaultSettings),
    });
  }
  for (const episode of next.episodes) {
    const original = expected.aggregate.episodes.find((item) => item.id === episode.id);
    if (!original) continue;
    const logical = exchange.identities.find((item) => item.kind === 'episode' && item.localId === episode.id)?.sourceId;
    const epKey = logical ?? episode.id;
    const epLabel = episode.name || original.name || episode.id;
    const previous = local.entities.find((item) => item.kind === 'episode' && item.id === logical);
    const result = selected.entities.find((item) => item.kind === 'episode' && item.id === logical);
    if (previous && result && configValuesEqual(previous.data.settingsPolicy, result.data.settingsPolicy)
      && sameReferencedMedia(previous.data.settingsPolicy, result.data.settingsPolicy, local, selected)) episode.settingsPolicy = structuredClone(original.settingsPolicy);
    else assertNoDroppedFields(original.settingsPolicy, episode.settingsPolicy, {
      local, selected,
      scopeKey: `episode:${epKey}:settingsPolicy`,
      scope: `分集「${epLabel}」 · 分集设置`,
      path: '',
      warnings,
      previousEntity: previous, selectedEntity: result,
      localView: previous?.data.settingsPolicy, selectedView: result?.data.settingsPolicy,
      mediaReplaced: Boolean(previous && result && hasProvedMediaChange(previous.data.settingsPolicy, result.data.settingsPolicy, local, selected)),
    });
    const before = expected.aggregate.episodeContents.find((item) => item.episodeId === episode.id);
    const index = next.episodeContents.findIndex((item) => item.episodeId === episode.id);
    const after = next.episodeContents[index];
    if (before && after && previous && result && configValuesEqual(previous.data.content, result.data.content)
      && sameReferencedMedia(previous.data.content, result.data.content, local, selected)) next.episodeContents[index] = structuredClone(before);
    else if (before && after) assertNoDroppedFields(before, after, {
      local, selected,
      scopeKey: `episode:${epKey}:content`,
      scope: `分集「${epLabel}」 · 分集内容`,
      path: '',
      warnings,
      previousEntity: previous, selectedEntity: result,
      localView: previous?.data.content, selectedView: result?.data.content,
      mediaReplaced: Boolean(previous && result && hasProvedMediaChange(previous.data.content, result.data.content, local, selected)),
    });
  }
  if (warnings.length > 0) {
    const confirmed = new Set(options?.confirmedDropIds ?? []);
    if (warnings.some((warning) => !confirmed.has(warning.id))) {
      throw new NativeUpdateDataLossConfirmationError(warnings);
    }
  }
}
