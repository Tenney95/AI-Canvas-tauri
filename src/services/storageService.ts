/**
 * storageService — IndexedDB-backed persistence wrappers for projects,
 * workflows, app config, user presets, and uploaded skills.
 */
import { isTauriAssetUrl, localMediaUrlToPath } from '../utils/mediaUrl';
import { detachLegacyProjectAssetMentions, formatProjectAssetMention, projectAssetMentionLocalPath,
  projectAssetMentionId, rewriteProjectAssetMentions, unavailableProjectAssetMention } from '../utils/projectAssetMention';
import type { Node } from '@xyflow/react';
import {
  saveProjectToDb,
  getAllProjects,
  getProjectById,
  getAssetIndexById,
  deleteProjectFromDb,
  saveWorkflowToDb,
  getAllWorkflows,
  deleteWorkflowFromDb,
  savePresetToDb,
  getAllPresets,
  deletePresetFromDb,
  savePresetFolderToDb,
  loadPresetFoldersFromDb,
  deletePresetFolderFromDb,
  saveSkillToDb,
  getAllSkills,
  deleteSkillFromDb,
  saveStyleToDb,
  getAllStyles,
  deleteStyleFromDb,
  saveToolbarLayoutToDb,
  loadToolbarLayoutsFromDb,
  type WorkflowRecord,
  type PresetRecord,
  type SkillRecord,
  type CustomStyleRecord,
} from './indexedDbService';
import { exists, mkdir, writeFile } from '@tauri-apps/plugin-fs';
import { invoke } from '@tauri-apps/api/core';
import type { BaseNodeData, NodeImageOverlayReference, ProjectAssetMentionReference, ProjectSettings, ProjectTextFileReference } from '../types';
import { isNativeCanvasId } from '../types/project';
import { normalizeProjectTextFileReference } from '../utils/manuscriptFileReference';
import {
  getAssetUrlFromPath,
  getProjectDataDir,
  getNativeProjectOwner,
  getMimeType,
  isTauriEnv,
  joinPath,
  notifyProjectDiskChanged,
  stripVerbatimPrefix,
} from './fs/core';
import { scanDirectoryFiles } from './fs/assetLibrary';
import { collectNodeFileReferences, recoverUndoTrashReferences, waitForPendingNodeFileDeletions } from './fs/trash';
import { isPathInsideDir } from './fs/undoTrashJournal';
import { getRelativeAssetPath, identifyAsset, resolveIndexedAssetPath } from './fs/assetIndex';
import { createNativeMediaDisplayResolver, isNativeMediaResultArtifact, nativeMediaContentDigest, type NativeMediaDisplayResolver } from './ai/nativeMedia/nativeMediaDisplay';
import type { DramaAssetLibrary, DramaProp, DramaScene, DramaAssetReferenceImage } from '../types/dramaAssets';
import { normalizeDramaAssetLibrary, normalizeDramaVisualAsset, syncDramaVisualAssetPrimary } from '../types/dramaAssets';
import { normalizeEpisodeAssetRoster, type EpisodeAssetRoster } from '../types/episodeAssets';
import { enqueueConfigPersistence } from './configPersistenceQueue';
import { readStorageWithRetry, storageError } from './storageDiagnostics';
import { normalizeProjectSeriesInfo } from './indexedDb/projectSummary';
import {
  decodeDataUrlBytesAsync,
  MEDIA_DATA_URL_BYTE_LIMITS,
  sha256BytesHex,
} from './mediaDataUrl';

export { ConfigCleanupError, loadConfig, loadConfigWithoutSecrets, loadConfigWithSecrets, saveConfig } from './storage/configStorage';
export type { ConfigSaveOptions, LoadedConfig } from './storage/configStorage';

interface PersistedNodeLike {
  data?: BaseNodeData;
  [key: string]: unknown;
}

/**
 * 画布节点、宫格覆盖图、角色库参考图与角色声音共用同一套本地文件关联：
 * 运行期持有 filePath，落库时收敛为 assetId + relativePath，加载时再重建。
 */
interface AssetReferenceLike {
  filePath?: string;
  assetId?: string;
  relativePath?: string;
  storageRootRef?: string;
  imageUrl?: string;
  videoUrl?: string;
  audioUrl?: string;
  url?: string;
  label?: string;
  fileName?: string;
}

const NODE_PRIMARY_AND_DISPLAY_URL_KEYS = [
  'imageUrl',
  'videoUrl',
  'audioUrl',
  'thumbnailUrl',
  'sourceUrl',
  'output',
] as const;
const IMAGE_OVERLAY_FIELDS = ['mattingMask', 'annotation'] as const;
const NODE_MEDIA_URL_KEYS = [...NODE_PRIMARY_AND_DISPLAY_URL_KEYS, ...IMAGE_OVERLAY_FIELDS] as const;

const ASSET_REFERENCE_URL_KEYS = ['imageUrl', 'videoUrl', 'audioUrl', 'url'] as const;
type AssetReferenceUrlKey = typeof ASSET_REFERENCE_URL_KEYS[number];
const NODE_PRIMARY_MEDIA_KEYS = new Set<string>(['imageUrl', 'videoUrl', 'audioUrl', 'output']);

interface MaterializedInlineMedia {
  filePath: string;
  assetUrl: string;
}

interface ProjectFileLookup {
  acceptsLegacyAssetMentions?: Promise<boolean>;
  existsByPath: Map<string, Promise<boolean>>;
  legacyImageOverlayExchange?: Promise<import('../types/projectModelTransfer').ProjectModelTransferExchange | null>;
  nativeMediaDisplay?: Promise<{
    defaultRootRef: string;
    primaryRootRef: string;
    resolve: NativeMediaDisplayResolver;
    styleDirectory: () => Promise<string | undefined>;
  }>;
}

function nativeMediaDisplayContext(projectId: string, lookup: ProjectFileLookup): NonNullable<ProjectFileLookup['nativeMediaDisplay']> {
  lookup.nativeMediaDisplay ??= (async () => {
    const owner = getNativeProjectOwner(projectId);
    if (!owner) throw new Error('原媒体作品归属不可用');
    const { readNativeProjectSelection, readNativeEpisodeContent } = await import('./indexedDb/nativeProjectRepository');
    const selection = await readNativeProjectSelection(owner, projectId);
    if (!selection?.canvas || selection.canvas.id !== projectId || selection.project.id !== owner) throw new Error('原媒体画布归属不可用');
    const resolve = createNativeMediaDisplayResolver(selection.project);
    return { defaultRootRef: selection.canvas.storageRootRef, primaryRootRef: selection.project.storageRootRef,
      resolve, styleDirectory: async () => {
        const episode = selection.episode;
        const policy = episode?.settingsPolicy;
        const reference = policy?.mode === 'legacy-pinned' ? policy.snapshot.visualStyle?.styleReference
          : policy?.overrides.visualStyle?.styleReference?.op === 'set' ? policy.overrides.visualStyle.styleReference.value : undefined;
        if (!episode || !reference?.filePath) return undefined;
        const body = await readNativeEpisodeContent(owner, episode.id);
        if (!body) throw new Error('分集风格素材根不可用');
        return resolve.directory(body.content.storageRootRef);
      } };
  })();
  return lookup.nativeMediaDisplay;
}

function hasCanvasMedia(data: BaseNodeData): boolean {
  return Boolean(data.storageRootRef || data.relativePath || data.filePath
    || NODE_PRIMARY_AND_DISPLAY_URL_KEYS.some((key) => assetUrlToPath(data[key]))
    || IMAGE_OVERLAY_FIELDS.some((key) => data[key] !== undefined)
    || data.storyboardOverrides?.length || data.shotlistRows?.length || data.videoReferences?.length
    || data.runninghubOutputs?.length || data.workflowApiOutputs?.length
    || data.directorCaptureUrls?.length || data.directorCaptureRelativePaths?.length);
}

function canvasReferenceDisplay(projectId: string, data: BaseNodeData, lookup: ProjectFileLookup) {
  return isNativeCanvasId(projectId) && getNativeProjectOwner(projectId) && hasCanvasMedia(data)
    ? nativeMediaDisplayContext(projectId, lookup) : undefined;
}

function readAssetRootRef(rootRef: unknown): string | undefined {
  if (rootRef !== undefined && typeof rootRef !== 'string') throw new Error('原媒体根身份无效');
  return rootRef;
}

async function styleReferenceDirectory(projectId: string, directory: string, lookup: ProjectFileLookup): Promise<string> {
  if (!isNativeCanvasId(projectId) || !getNativeProjectOwner(projectId)) return directory;
  return await (await nativeMediaDisplayContext(projectId, lookup)).styleDirectory() ?? directory;
}

interface MediaSerializationContext extends ProjectFileLookup {
  promptAssetCopies: Map<string, Promise<string | undefined>>;
  projectId: string;
  projectDir: string;
  cache: Map<string, Promise<MaterializedInlineMedia>>;
  directoryReady?: Promise<void>;
  allowUnindexedProjectPath?: boolean;
}

/** 只在当前项目的一次保存/加载内复用；不缓存授权，也不跨操作保留文件状态。 */
function projectFileLookupKey(path: string): string {
  const normalized = stripVerbatimPrefix(path).replace(/\\/g, '/').replace(/\/+$/, '');
  return /^(?:[a-z]:\/|\/\/)/i.test(normalized) ? normalized.toLowerCase() : normalized;
}

/** 新模型只保存平台无关的项目根内相对路径。 */
function nativePortablePath(path: string): boolean {
  return path.length > 0 && path.length <= 1024 && !/[\\:]/.test(path)
    && path.split('/').every((part) => !!part && part !== '.' && part !== '..'
      && !/[<>"|?*]/.test(part) && !/[. ]$/.test(part)
      && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part)
      && [...part].every((character) => character.charCodeAt(0) >= 32));
}

function projectFileExists(path: string, lookup: ProjectFileLookup): Promise<boolean> {
  const key = projectFileLookupKey(path);
  const existing = lookup.existsByPath.get(key);
  if (existing) return existing;
  const pending = exists(path);
  lookup.existsByPath.set(key, pending);
  return pending;
}

type InlineMediaKind = keyof typeof MEDIA_DATA_URL_BYTE_LIMITS;

function isTransientMediaValue(value: unknown): value is string {
  return typeof value === 'string' && (/^data:(?:image|video|audio)\//i.test(value) || /^blob:/i.test(value));
}

function inferInlineMediaKind(
  source: string,
  key: string,
  data: Record<string, unknown>,
): InlineMediaKind {
  if (/^data:image\//i.test(source)) return 'image';
  if (/^data:video\//i.test(source)) return 'video';
  if (/^data:audio\//i.test(source)) return 'audio';
  const hint = `${key} ${String(data.type ?? '')} ${String(data.kind ?? '')}`.toLowerCase();
  if (hint.includes('video')) return 'video';
  if (hint.includes('audio') || hint.includes('voice')) return 'audio';
  return 'image';
}

function inlineMediaExtension(source: string, kind: InlineMediaKind): string {
  const mime = /^data:([^;,]+)/i.exec(source)?.[1]?.toLowerCase();
  const byMime: Record<string, string> = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/webp': '.webp',
    'image/gif': '.gif',
    'video/mp4': '.mp4',
    'video/webm': '.webm',
    'video/quicktime': '.mov',
    'audio/mpeg': '.mp3',
    'audio/wav': '.wav',
    'audio/ogg': '.ogg',
  };
  if (mime && byMime[mime]) return byMime[mime];
  if (kind === 'video') return '.mp4';
  if (kind === 'audio') return '.mp3';
  return '.png';
}

async function inlineMediaBytes(source: string, kind: InlineMediaKind): Promise<Uint8Array> {
  if (/^data:/i.test(source)) {
    return decodeDataUrlBytesAsync(source, {
      maxBytes: MEDIA_DATA_URL_BYTE_LIMITS[kind],
      label: '项目内嵌媒体',
    });
  }
  const response = await fetch(source);
  if (!response.ok) throw new Error(`读取已存储媒体失败：HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > MEDIA_DATA_URL_BYTE_LIMITS[kind]) {
    throw new Error('项目内嵌媒体超过允许的内存迁移上限');
  }
  return bytes;
}

function inlineMediaPrefix(kind: InlineMediaKind): string {
  if (kind === 'video') return 'embedded-video';
  if (kind === 'audio') return 'embedded-audio';
  return 'embedded-image';
}

async function persistTransientMedia(
  source: string,
  context: MediaSerializationContext,
  kind: InlineMediaKind,
): Promise<MaterializedInlineMedia> {
  const cached = context.cache.get(source);
  if (cached) return cached;
  const pending = (async () => {
    const bytes = await inlineMediaBytes(source, kind);
    const digest = await sha256BytesHex(bytes);
    const owner = getNativeProjectOwner(context.projectId);
    if (owner) {
      const mimeType = getMimeType(inlineMediaExtension(source, kind).slice(1));
      const reference = await invoke<{ relativePath: string; sha256: string; bytes: number; mimeType: string }>(
        'write_native_project_media', { projectId: owner, mimeType, data: Array.from(bytes) },
      );
      if (reference.sha256 !== digest || reference.bytes !== bytes.byteLength || reference.mimeType !== mimeType
        || reference.relativePath !== `media/${digest}${inlineMediaExtension(source, kind)}`) {
        throw new Error('新项目素材写入回执不匹配');
      }
      const filePath = joinPath(context.projectDir, reference.relativePath);
      notifyProjectDiskChanged({ source: 'save-materialization', projectId: context.projectId });
      return { filePath, assetUrl: await getAssetUrlFromPath(filePath) };
    }
    const fileName = `${inlineMediaPrefix(kind)}-${digest.slice(0, 20)}${inlineMediaExtension(source, kind)}`;
    const filePath = joinPath(context.projectDir, fileName);
    // 使用本次保存捕获的目录，等待初始化完成后再访问媒体文件。
    // 加载旧项目时的媒体迁移也经过这里，不能依赖 Store 后台创建目录。
    context.directoryReady ??= mkdir(context.projectDir, { recursive: true });
    await context.directoryReady;
    if (!await projectFileExists(filePath, context)) {
      await writeFile(filePath, bytes);
      context.existsByPath.set(projectFileLookupKey(filePath), Promise.resolve(true));
      notifyProjectDiskChanged({ source: 'save-materialization', projectId: context.projectId });
    }
    return { filePath, assetUrl: await getAssetUrlFromPath(filePath) };
  })();
  context.cache.set(source, pending);
  try {
    return await pending;
  } catch (error) {
    context.cache.delete(source);
    throw error;
  }
}

async function materializeMediaFields<T extends Record<string, unknown>>(
  data: T,
  keys: readonly string[],
  context: MediaSerializationContext,
  primaryKeys: ReadonlySet<string> = new Set(),
): Promise<T> {
  let migrated: Record<string, unknown> | null = null;
  let primaryFilePath: string | undefined;
  for (const key of keys) {
    const value = (migrated ?? data)[key];
    if (!isTransientMediaValue(value)) continue;
    const persisted = await persistTransientMedia(
      value,
      context,
      inferInlineMediaKind(value, key, data),
    );
    if (!migrated) migrated = { ...data };
    migrated[key] = persisted.assetUrl;
    if (!primaryFilePath && primaryKeys.has(key)) primaryFilePath = persisted.filePath;
  }
  if (migrated && primaryFilePath) migrated.filePath = primaryFilePath;
  return (migrated ?? data) as T;
}

async function materializeAssetReference<T extends AssetReferenceLike>(
  data: T,
  context: MediaSerializationContext,
): Promise<T> {
  return materializeMediaFields(
    data as T & Record<string, unknown>,
    ASSET_REFERENCE_URL_KEYS,
    context,
    new Set(ASSET_REFERENCE_URL_KEYS),
  );
}

async function serializeAssetReference<T extends AssetReferenceLike>(
  data: T,
  context: MediaSerializationContext,
): Promise<T> {
  const { projectId, projectDir } = context;
  // 参考角色/参考帧的旧记录只有 URL；同样收敛为本地身份，避免目录变化后仍读取旧地址。
  let filePath = data.filePath ?? assetUrlToPath(data.imageUrl || data.videoUrl || data.audioUrl || data.url);
  if (!filePath) return data;
  let normalizedPath = stripVerbatimPrefix(filePath).replace(/\\/g, '/');
  const normalizedDir = stripVerbatimPrefix(projectDir).replace(/\\/g, '/').replace(/\/+$/, '');
  let projectRelativePath = getRelativeAssetPath(normalizedPath, normalizedDir);
  // POSIX 路径保留大小写；和资产索引共用归属判断，避免把另一个目录当成本项目。
  if (getNativeProjectOwner(projectId) && projectRelativePath && !nativePortablePath(projectRelativePath)) {
    throw new Error('项目素材路径无效');
  }
  if (!projectRelativePath) {
    if (!getNativeProjectOwner(projectId)) return data;
    // 外部选中的文件先复制入作品根，不能把原路径写进新模型或改变原资产索引。
    const copied = await (await import('./fileService')).copyFileToProjectData(filePath, projectId, { throwOnError: true, redactErrors: true });
    if (!copied) throw new Error('无法将外部素材复制到新项目');
    const updated = { ...data, filePath: copied.filePath, assetId: undefined, relativePath: undefined };
    for (const key of ASSET_REFERENCE_URL_KEYS) {
      const path = assetUrlToPath(updated[key]);
      if (path && projectFileLookupKey(path) === projectFileLookupKey(filePath)) (updated as AssetReferenceLike)[key] = copied.assetUrl;
    }
    const mediaFields = updated as unknown as Record<string, unknown>;
    for (const key of NODE_MEDIA_URL_KEYS) {
      const value = mediaFields[key];
      const path = typeof value === 'string' ? assetUrlToPath(value) : undefined;
      if (path && projectFileLookupKey(path) === projectFileLookupKey(filePath)) mediaFields[key] = copied.assetUrl;
    }
    data = updated;
    filePath = copied.filePath;
    normalizedPath = stripVerbatimPrefix(filePath).replace(/\\/g, '/');
    projectRelativePath = getRelativeAssetPath(normalizedPath, normalizedDir);
    if (!projectRelativePath || !nativePortablePath(projectRelativePath)) throw new Error('复制的素材不属于新项目');
  }
  if (!await projectFileExists(normalizedPath, context).catch(() => false)) return data;
  const stripNativeUrls = (value: T): T => {
    if (!getNativeProjectOwner(projectId)) return value;
    const result = { ...value };
    for (const key of ASSET_REFERENCE_URL_KEYS) {
      const url = result[key];
      const path = assetUrlToPath(url);
      if (path && projectFileLookupKey(path) === projectFileLookupKey(normalizedPath) && result.relativePath) {
        (result as AssetReferenceLike)[key] = result.relativePath;
      }
    }
    return result;
  };

  // ponytail: 文件仍停在记录的相对路径上时直接沿用旧身份，省掉每次自动保存对每个节点的
  // stat + 索引读写；代价是索引里的 size/mtime 不会被保存刷新（加载扫描和资产库列举会刷）。
  if (data.assetId && data.relativePath
    && projectRelativePath === data.relativePath.replace(/\\/g, '/')) {
    const reused: T = { ...data };
    delete (reused as AssetReferenceLike).filePath;
    return stripNativeUrls(reused);
  }

  const identity = await identifyAsset(normalizedPath, {
    assetId: data.assetId,
    rootPath: normalizedDir,
    projectId,
    source: 'project',
  }).catch(() => null);
  // 普通项目引用可以凭相对路径重开。索引失败后重新确认文件仍在。
  if (!identity && (!context.allowUnindexedProjectPath || !getNativeProjectOwner(projectId)
    || !await exists(normalizedPath).catch(() => false))) return data;
  const serialized: T = {
    ...data,
    assetId: identity?.assetId,
    relativePath: identity ? identity.relativePath : projectRelativePath,
  };
  delete (serialized as AssetReferenceLike).filePath;
  return stripNativeUrls(serialized);
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await mapper(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

function assetReferenceContainsInlineMedia(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const record = data as Record<string, unknown>;
  return ASSET_REFERENCE_URL_KEYS.some((key) => isTransientMediaValue(record[key]));
}

function nodeDataContainsInlineMedia(data: BaseNodeData | undefined): boolean {
  if (!data) return false;
  if (NODE_MEDIA_URL_KEYS.some((key) => isTransientMediaValue(data[key]))) return true;
  if (assetReferenceContainsInlineMedia(data.outpaintInput)) return true;
  if ((data.storyboardOverrides ?? []).some(assetReferenceContainsInlineMedia)) return true;
  if ((data.shotlistRows ?? []).some((row) => assetReferenceContainsInlineMedia(row.frame)
    || assetReferenceContainsInlineMedia(row.video))) return true;
  if ((data.videoReferences ?? []).some(assetReferenceContainsInlineMedia)) return true;
  return Array.isArray(data.directorCaptureUrls) && data.directorCaptureUrls.some(isTransientMediaValue);
}

type NativeCanvasMediaDisplay = Awaited<NonNullable<ProjectFileLookup['nativeMediaDisplay']>>;

function imageOverlayUnavailable(fileName: unknown): NodeImageOverlayReference {
  return typeof fileName === 'string' && !fileName.includes('/') && nativePortablePath(fileName)
    ? { unavailable: true, fileName } : { unavailable: true };
}

function readImageOverlayReference(value: unknown, primaryRoot?: string): NodeImageOverlayReference | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { unavailable, fileName, relativePath, storageRootRef } = value as Record<string, unknown>;
  if (unavailable === true) return imageOverlayUnavailable(fileName);
  if (typeof storageRootRef === 'string' && typeof relativePath === 'string' && nativePortablePath(relativePath)
    && !(storageRootRef === primaryRoot && /^roots\//i.test(relativePath))) {
    return { storageRootRef, relativePath };
  }
  return undefined;
}

function unavailableImageOverlay(value: unknown): NodeImageOverlayReference {
  const fileName = typeof value === 'string' ? localMediaUrlToPath(value)?.split(/[/\\]/).at(-1) : undefined;
  return imageOverlayUnavailable(fileName);
}

async function legacyImageOverlayReference(filePath: string, sourceRoot: string, display: NativeCanvasMediaDisplay,
  projectDir: string, lookup: ProjectFileLookup): Promise<NodeImageOverlayReference | undefined> {
  const primary = display.primaryRootRef;
  for (const storageRootRef of sourceRoot !== primary ? [primary, sourceRoot] : [primary]) {
    const directory = storageRootRef === primary ? projectDir : await display.resolve.directory(storageRootRef);
    const relativePath = getRelativeAssetPath(filePath, directory);
    // 主根包含子根的目录入口，同一个文件只能按已登记的实际素材根落库。
    if (relativePath && nativePortablePath(relativePath) && !(storageRootRef === primary && /^roots\//i.test(relativePath))
      && await projectFileExists(filePath, lookup).catch(() => false)) return { storageRootRef, relativePath };
  }
  return undefined;
}

async function recoverArchivedImageOverlay(filePath: string, projectId: string, display: NativeCanvasMediaDisplay,
  lookup: ProjectFileLookup): Promise<{ reference: NodeImageOverlayReference; url: string } | undefined> {
  const original = /(?:^|\/)(media\/[a-f0-9]{64}\.[a-z0-9]{1,16})$/.exec(filePath.replace(/\\/g, '/'))?.[1];
  const sha256 = nativeMediaContentDigest(original);
  const owner = getNativeProjectOwner(projectId);
  if (!original || !sha256 || !owner) return undefined;
  lookup.legacyImageOverlayExchange ??= import('./indexedDb/nativeProjectRepository')
    .then(async ({ readNativeProjectCapture }) => (await readNativeProjectCapture(owner))?.exchange ?? null);
  const exchange = await lookup.legacyImageOverlayExchange;
  if (exchange?.localHead.canonicalVersion !== 2) return undefined;
  const head = exchange.bundle.revisions.find((row) => row.canonicalVersion === 2 && row.revisionId === exchange.localHead.revisionId);
  if (head?.canonicalVersion !== 2) return undefined;
  const primary = exchange.identities.filter((row) => row.kind === 'storage-root' && row.localId === display.primaryRootRef);
  if (primary.length !== 1) return undefined;
  const bound = exchange.fileBindings.filter((row) => row.rootRef === primary[0].sourceId && row.relativePath === original);
  if (bound.length !== 1) return undefined;
  const [binding] = bound;
  const prefix = /^imports\/[A-Za-z0-9][A-Za-z0-9-]{0,127}-root-(?:0|[1-9][0-9]*)\//.exec(binding.localRelativePath)?.[0];
  if (!prefix || binding.localRelativePath.slice(prefix.length) !== original) return undefined;
  const { readProjectArchiveV4Files } = await import('./projectTransfer/projectArchiveV4');
  const file = readProjectArchiveV4Files(head.snapshot).find((row) => row.id === binding.id
    && row.rootRef === binding.rootRef && row.relativePath === original);
  const media = head.snapshot.media.find((row) => row.id === file?.mediaId && row.kind === 'image' && row.sha256 === sha256);
  if (!media) return undefined;
  // 只读收件方项目内已经发布、仍与包内摘要一致的文件，不访问旧 URL 所在文件。
  const relativePath = binding.localRelativePath;
  const { url } = await display.resolve.archive(display.primaryRootRef, { relativePath, bytes: media.bytes, sha256 });
  return { reference: { storageRootRef: display.primaryRootRef, relativePath }, url };
}

async function serializeImageOverlays(data: BaseNodeData, display: NativeCanvasMediaDisplay | undefined,
  sourceRoot: string | undefined, context: MediaSerializationContext): Promise<Record<string, unknown>> {
  if (!data.__nativeImageOverlayReferences && (!display || !IMAGE_OVERLAY_FIELDS.some((field) => data[field] !== undefined))) return data;
  const serialized: Record<string, unknown> = { ...data };
  delete serialized.__nativeImageOverlayReferences;
  if (!display) return serialized;
  for (const field of IMAGE_OVERLAY_FIELDS) {
    const value: unknown = data[field];
    if (value === undefined) continue;
    const previous = readImageOverlayReference(data.__nativeImageOverlayReferences?.[field], display.primaryRootRef);
    const stored = readImageOverlayReference(value, display.primaryRootRef);
    if (stored || value === '') {
      const retained = stored ?? previous;
      if (retained && 'storageRootRef' in retained) await display.resolve.directory(retained.storageRootRef);
      if (retained) serialized[field] = retained;
      else delete serialized[field];
      continue;
    }
    if (isTransientMediaValue(value)) {
      const saved = await persistTransientMedia(value, context, 'image');
      const relativePath = getRelativeAssetPath(saved.filePath, context.projectDir);
      if (!relativePath || !nativePortablePath(relativePath)) throw new Error('遮罩或标注素材未保存到作品主根');
      serialized[field] = { storageRootRef: display.primaryRootRef, relativePath } satisfies NodeImageOverlayReference;
      continue;
    }
    const filePath = typeof value === 'string' ? assetUrlToPath(value) : undefined;
    if (filePath && previous && 'storageRootRef' in previous) {
      const directory = await display.resolve.directory(previous.storageRootRef);
      if (projectFileLookupKey(filePath) === projectFileLookupKey(joinPath(directory, previous.relativePath))) {
        serialized[field] = previous;
        continue;
      }
    }
    serialized[field] = (filePath ? await legacyImageOverlayReference(filePath, sourceRoot ?? display.defaultRootRef,
      display, context.projectDir, context) : undefined) ?? unavailableImageOverlay(value);
  }
  return serialized;
}

async function restoreImageOverlays(data: BaseNodeData, source: BaseNodeData, display: NativeCanvasMediaDisplay | null | undefined,
  projectId: string, projectDir: string, lookup: ProjectFileLookup): Promise<BaseNodeData> {
  if (display === undefined || !IMAGE_OVERLAY_FIELDS.some((field) => source[field] !== undefined)) return data;
  const restored = { ...data };
  const references: NonNullable<BaseNodeData['__nativeImageOverlayReferences']> = {};
  for (const field of IMAGE_OVERLAY_FIELDS) {
    const value: unknown = source[field];
    if (value === undefined || value === '' || typeof value === 'string' && /^data:image\//i.test(value)) continue;
    let reference = readImageOverlayReference(value, display?.primaryRootRef);
    let archiveUrl: string | undefined;
    if (!reference && display && typeof value === 'string') {
      const filePath = assetUrlToPath(value);
      const root = typeof source.storageRootRef === 'string' ? source.storageRootRef : display.defaultRootRef;
      if (filePath) {
        reference = await legacyImageOverlayReference(filePath, root, display, projectDir, lookup).catch(() => undefined);
        if (!reference) {
          const recovered = await recoverArchivedImageOverlay(filePath, projectId, display, lookup).catch(() => undefined);
          reference = recovered?.reference;
          archiveUrl = recovered?.url;
        }
      }
    }
    reference ??= unavailableImageOverlay(value);
    references[field] = reference;
    restored[field] = archiveUrl ?? '';
    if (!archiveUrl && display && 'storageRootRef' in reference) {
      try {
        const directory = await display.resolve.directory(reference.storageRootRef);
        const filePath = joinPath(directory, reference.relativePath);
        if (await projectFileExists(filePath, lookup)) restored[field] = await getAssetUrlFromPath(filePath);
      } catch { /* 暂缺的绑定继续保留，禁止在其它根尝试同名文件。 */ }
    }
  }
  if (Object.keys(references).length) restored.__nativeImageOverlayReferences = references;
  return restored;
}

async function acceptsLegacyAssetMentions(projectId: string, lookup: ProjectFileLookup): Promise<boolean> {
  lookup.acceptsLegacyAssetMentions ??= (async () => {
    const owner = getNativeProjectOwner(projectId);
    if (!owner) return false;
    const { readNativeProjectCapture } = await import('./indexedDb/nativeProjectRepository');
    const capture = await readNativeProjectCapture(owner);
    if (!capture) return false;
    const source = capture.exchange?.identities.find((entry) => entry.kind === 'project' && entry.localId === owner);
    return !capture.exchange || source?.sourceId === owner;
  })().catch(() => false);
  return lookup.acceptsLegacyAssetMentions;
}

function validAssetMentions(data: BaseNodeData): ProjectAssetMentionReference[] {
  return Array.isArray(data.projectAssetReferences) ? data.projectAssetReferences.filter((ref) => ref
    && typeof ref.id === 'string' && projectAssetMentionId('ref:' + ref.id)
    && typeof ref.storageRootRef === 'string' && typeof ref.relativePath === 'string' && nativePortablePath(ref.relativePath)) : [];
}

async function projectMentionDirectories(display: NativeCanvasMediaDisplay, references: readonly ProjectAssetMentionReference[]) {
  const roots = [...new Set([display.defaultRootRef, ...references.map((ref) => ref.storageRootRef), display.primaryRootRef])];
  const directories = await Promise.all(roots.map(async (root) => [root, await display.resolve.directory(root).catch(() => undefined)] as const));
  return new Map(directories);
}

async function stablePromptAssetId(parts: string[]): Promise<string> {
  const digest = await sha256BytesHex(new TextEncoder().encode(JSON.stringify(parts)));
  return [digest.slice(0, 8), digest.slice(8, 12), digest.slice(12, 16), digest.slice(16, 20), digest.slice(20, 32)].join('-');
}

/** 由原生端核验来源及摘要后发布到当前作品的独立素材子目录。 */
export async function copyProjectAssetMention(path: string, sourceRoot: string, projectId: string,
  assertCurrent?: () => void): Promise<{ filePath: string; assetUrl: string }> {
  const source = stripVerbatimPrefix(path), root = stripVerbatimPrefix(sourceRoot);
  const relativePath = getRelativeAssetPath(source, root);
  if (!isNativeCanvasId(projectId) || !getNativeProjectOwner(projectId) || !relativePath || !nativePortablePath(relativePath)) {
    throw new Error('参考图来源未登记');
  }
  const directory = await getProjectDataDir(projectId);
  if (!directory) throw new Error('作品素材目录不可用');
  assertCurrent?.();
  const rows = await invoke<Array<{ path: string; bytes: number; sha256: string }>>('inspect_project_archive_assets', {
    assetsDir: root, selectedPaths: [relativePath],
  });
  const [image] = rows;
  if (rows.length !== 1 || image.path !== relativePath || !/^[a-f0-9]{64}$/.test(image.sha256)
    || !Number.isSafeInteger(image.bytes) || image.bytes <= 0) throw new Error('参考图文件无法核验');
  assertCurrent?.();
  const destinationPath = relativePath.split('/').at(-1)!;
  const operationId = 'prompt-refs-' + await stablePromptAssetId([image.sha256, destinationPath]);
  const copiedRelativePath = 'imports/' + operationId + '/' + destinationPath;
  const filePath = joinPath(directory, copiedRelativePath);
  if (!await exists(filePath)) {
    try {
      await invoke('publish_project_import_assets', { stagingDir: root, projectDir: directory,
        operationId, assets: [{ ...image, destinationPath }] });
    } catch (error) {
      if (!await exists(filePath)) throw error;
    }
  }
  const published = await invoke<Array<{ path: string; bytes: number; sha256: string }>>('inspect_project_archive_assets', {
    assetsDir: directory, selectedPaths: [copiedRelativePath],
  });
  if (published.length !== 1 || published[0].path !== copiedRelativePath || published[0].bytes !== image.bytes
    || published[0].sha256 !== image.sha256) throw new Error('已复制的参考图无法核验');
  assertCurrent?.();
  notifyProjectDiskChanged({ source: 'save-materialization', projectId });
  return { filePath, assetUrl: await getAssetUrlFromPath(filePath) };
}

async function copyLegacyPromptAsset(path: string, context: MediaSerializationContext): Promise<string | undefined> {
  if (!await acceptsLegacyAssetMentions(context.projectId, context)) return undefined;
  const files = await import('./fileService');
  if (!['image', 'video', 'audio'].includes(files.getFileCategory(path))) return undefined;
  const { useAppStore } = await import('../store/useAppStore');
  const global = await files.getGlobalFilesDir();
  const roots = [...(useAppStore.getState().config.assetFolders ?? []), ...(global ? [global] : [])];
  const root = roots.find((root) => getRelativeAssetPath(path, root));
  if (!root || !await projectFileExists(path, context).catch(() => false)) return undefined;
  return (await copyProjectAssetMention(path, root, context.projectId)).filePath;
}

async function serializeProjectAssetMentions(data: BaseNodeData, context: MediaSerializationContext): Promise<BaseNodeData> {
  if (!isNativeCanvasId(context.projectId) || !getNativeProjectOwner(context.projectId)) return data;
  const values = new Set<string>();
  rewriteProjectAssetMentions(data, (value, original) => { values.add(value); return original; });
  if (!values.size && !data.projectAssetReferences) return data;
  const previous = validAssetMentions(data);
  const display = await nativeMediaDisplayContext(context.projectId, context).catch(() => null);
  const directories = display ? await projectMentionDirectories(display, previous) : new Map<string, string | undefined>();
  const allowed = new Map<string, string>(), kept = new Map<string, ProjectAssetMentionReference>();
  const lookupPath = (path: string) => {
    for (const [storageRootRef, directory] of directories) {
      const relativePath = directory && getRelativeAssetPath(path, directory);
      if (relativePath && nativePortablePath(relativePath)
        && (storageRootRef !== display?.primaryRootRef || !relativePath.startsWith('roots/'))) return { storageRootRef, relativePath };
    }
  };
  for (const value of values) {
    const id = projectAssetMentionId(value);
    if (id) {
      const ref = previous.find((item) => item.id === id);
      if (ref) kept.set(id, ref); else allowed.set(value, unavailableProjectAssetMention('参考图'));
      continue;
    }
    const absolute = projectAssetMentionLocalPath(value);
    if (!absolute) continue;
    let path = lookupPath(absolute);
    if (!path && display) {
      const key = projectFileLookupKey(absolute);
      let pending = context.promptAssetCopies.get(key);
      if (!pending) {
        pending = copyLegacyPromptAsset(absolute, context).catch(() => undefined);
        context.promptAssetCopies.set(key, pending);
      }
      const copied = await pending;
      if (copied) path = lookupPath(copied);
    }
    if (!path) {
      allowed.set(value, unavailableProjectAssetMention(absolute));
      continue;
    }
    const existing = [...previous, ...kept.values()].find((item) => item.storageRootRef === path.storageRootRef
      && projectFileLookupKey(item.relativePath) === projectFileLookupKey(path.relativePath));
    if (!existing && !await projectFileExists(joinPath(directories.get(path.storageRootRef)!, path.relativePath), context).catch(() => false)) {
      allowed.set(value, unavailableProjectAssetMention(absolute));
      continue;
    }
    const reference = existing ?? { ...path, id: await stablePromptAssetId([path.storageRootRef, path.relativePath]) };
    kept.set(reference.id, reference);
    allowed.set(value, formatProjectAssetMention('ref:' + reference.id));
  }
  const result = rewriteProjectAssetMentions(data, (value, original) => allowed.get(value) ?? original);
  return { ...result, projectAssetReferences: kept.size ? [...kept.values()] : undefined };
}

async function restoreProjectAssetMentions(data: BaseNodeData, projectId: string, lookup: ProjectFileLookup,
  refreshIndex: boolean): Promise<BaseNodeData> {
  if (!isNativeCanvasId(projectId) || !getNativeProjectOwner(projectId)) return data;
  const references = validAssetMentions(data);
  const values = new Set<string>();
  rewriteProjectAssetMentions(data, (value, original) => { values.add(value); return original; });
  if (!values.size) return data;
  const absolute = [...values].some((value) => projectAssetMentionLocalPath(value) !== undefined);
  const local = !absolute || await acceptsLegacyAssetMentions(projectId, lookup);
  const display = references.length ? await nativeMediaDisplayContext(projectId, lookup).catch(() => null) : null;
  const directories = display ? await projectMentionDirectories(display, references) : new Map<string, string | undefined>();
  const restored = new Map<string, string>();
  await Promise.all(references.map(async ({ id, storageRootRef, relativePath }) => {
    if (!values.has('ref:' + id)) return;
    const directory = directories.get(storageRootRef);
    if (!directory) return;
    const path = joinPath(directory, relativePath);
    if (!await projectFileExists(path, lookup).catch(() => false)) return;
    if (refreshIndex) await identifyAsset(path, { rootPath: directory, projectId, source: 'project' }).catch(() => null);
    restored.set('ref:' + id, formatProjectAssetMention(path));
  }));
  return rewriteProjectAssetMentions(data, (value, original) => {
    const path = !local ? projectAssetMentionLocalPath(value) : undefined;
    return restored.get(value) ?? (path ? unavailableProjectAssetMention(path) : original);
  });
}

async function serializeProjectNodes(
  nodes: unknown,
  context: MediaSerializationContext,
): Promise<unknown> {
  if (!Array.isArray(nodes)) return nodes;
  const concurrency = projectNodesContainInlineMedia(nodes) ? 1 : 4;
  return mapWithConcurrency(nodes as PersistedNodeLike[], concurrency, async (node) => {
    if (!node.data) return node;
    let nodeData = node.data;
    const canvasDisplay = await canvasReferenceDisplay(context.projectId, nodeData, context);
    const sourceRoot = canvasDisplay ? readAssetRootRef(nodeData.storageRootRef) ?? canvasDisplay.defaultRootRef : undefined;
    const directoryFor = (rootRef: string | undefined) => canvasDisplay && rootRef !== undefined && rootRef !== canvasDisplay.primaryRootRef
      ? canvasDisplay.resolve.directory(rootRef) : context.projectDir;
    const serializeReference = async <T extends AssetReferenceLike>(reference: T, parentRoot: string | undefined) => {
      let rootRef = canvasDisplay ? readAssetRootRef(reference.storageRootRef) ?? sourceRoot : undefined;
      let directory = await directoryFor(rootRef);
      const filePath = reference.filePath ?? assetUrlToPath(reference.imageUrl || reference.videoUrl || reference.audioUrl || reference.url);
      if (canvasDisplay && directory !== context.projectDir && filePath && getRelativeAssetPath(filePath, directory) === undefined) {
        // 新上传写入作品主根；已有根内相对引用不得改绑到主根中的同名文件。
        const primaryRelative = getRelativeAssetPath(filePath, context.projectDir);
        if (!reference.relativePath || (primaryRelative && primaryRelative !== reference.relativePath)) {
          rootRef = canvasDisplay.primaryRootRef;
          directory = context.projectDir;
        } else {
          throw new Error('素材路径与原画布素材根不一致');
        }
      }
      const stored = await serializeAssetReference(reference, { ...context, projectDir: directory });
      return canvasDisplay && stored.relativePath && rootRef !== parentRoot
        ? { ...stored, storageRootRef: rootRef } : stored;
    };
    const serializeNested = async <T extends AssetReferenceLike>(reference: T, parentRoot: string | undefined) =>
      serializeReference(await materializeAssetReference(reference, context), parentRoot);
    const mediaKeys = canvasDisplay ? NODE_PRIMARY_AND_DISPLAY_URL_KEYS : NODE_MEDIA_URL_KEYS;
    const missingFields = nodeData.__nativeUnavailableMediaFields;
    if (getNativeProjectOwner(context.projectId) && typeof nodeData.relativePath === 'string'
      && Array.isArray(missingFields)) {
      nodeData = { ...nodeData };
      for (const key of mediaKeys) {
        if (missingFields.includes(key) && !nodeData[key]) nodeData = { ...nodeData, [key]: nodeData.relativePath };
      }
      delete nodeData.__nativeUnavailableMediaFields;
    }
    let data = await materializeMediaFields(
      nodeData as BaseNodeData & Record<string, unknown>,
      mediaKeys,
      context,
      NODE_PRIMARY_MEDIA_KEYS,
    );
    let nativeResultDirectory: string | undefined;
    if (getNativeProjectOwner(context.projectId) && isNativeMediaResultArtifact(data.artifactId) && nativeMediaContentDigest(data.relativePath)) {
      const display = await nativeMediaDisplayContext(context.projectId, context);
      const directory = await display.resolve.directory(readAssetRootRef(data.storageRootRef) ?? display.defaultRootRef);
      const expected = joinPath(directory, data.relativePath!);
      const actual = data.filePath ?? assetUrlToPath(data.imageUrl || data.videoUrl || data.audioUrl);
      if (!actual || projectFileLookupKey(actual) === projectFileLookupKey(expected)) {
        // 精确根内原文件只收敛展示地址，不能按作品主根重算子根relativePath。
        nativeResultDirectory = directory; data = { ...data }; delete data.filePath;
      }
    }
    if (!nativeResultDirectory) data = await serializeReference(data, canvasDisplay?.defaultRootRef);
    const targetRoot = canvasDisplay ? readAssetRootRef(data.storageRootRef) ?? sourceRoot : undefined;
    if (getNativeProjectOwner(context.projectId) && data.relativePath) {
      const expectedPath = joinPath(nativeResultDirectory ?? await directoryFor(targetRoot), data.relativePath);
      for (const key of mediaKeys) {
        const value = data[key];
        const path = typeof value === 'string' ? assetUrlToPath(value) : undefined;
        if (path && projectFileLookupKey(path) === projectFileLookupKey(expectedPath)) data = { ...data, [key]: data.relativePath };
      }
    }
    if (data.outpaintInput) {
      const native = Boolean(getNativeProjectOwner(context.projectId));
      const inputContext = { ...context, allowUnindexedProjectPath: false };
      let storageRootRef = data.outpaintInput.storageRootRef;
      if (native) {
        const display = await nativeMediaDisplayContext(context.projectId, context);
        storageRootRef ??= display.primaryRootRef;
        if (isTransientMediaValue(data.outpaintInput.url) && storageRootRef !== display.primaryRootRef) {
          throw new Error('新扩图垫图必须保存至作品主素材根');
        }
        inputContext.projectDir = await display.resolve.directory(storageRootRef);
      }
      const input = await serializeAssetReference(await materializeAssetReference(data.outpaintInput, inputContext), inputContext);
      if (native && (!input.relativePath || !nativePortablePath(input.relativePath)
        || (input as AssetReferenceLike).filePath || input.url !== undefined && input.url !== input.relativePath)) {
        throw new Error('扩图垫图未能保存为项目素材');
      }
      data = { ...data, outpaintInput: { ...input, ...(native ? { storageRootRef } : {}) } };
    }
    if (Array.isArray(data.storyboardOverrides)) {
      const storyboardOverrides = await mapWithConcurrency(data.storyboardOverrides, 4,
        async (override) => override ? serializeNested(override, targetRoot) : null);
      data = { ...data, storyboardOverrides };
    }
    if (Array.isArray(data.shotlistRows)) {
      const shotlistRows = await mapWithConcurrency(data.shotlistRows, 4, async (row) => {
        if (!row.frame && !row.video) return row;
        const frame = row.frame ? await serializeNested(row.frame, targetRoot) : row.frame;
        const video = row.video ? await serializeNested(row.video, targetRoot) : row.video;
        return { ...row, frame, video };
      });
      data = { ...data, shotlistRows };
    }
    if (Array.isArray(data.videoReferences)) {
      const videoReferences = await mapWithConcurrency(data.videoReferences, 4,
        (reference) => serializeNested(reference, targetRoot));
      data = { ...data, videoReferences };
    }
    for (const field of ['runninghubOutputs', 'workflowApiOutputs'] as const) {
      const outputs = data[field];
      if (Array.isArray(outputs)) {
        data = { ...data, [field]: await mapWithConcurrency(outputs, 4, (output) => serializeNested(output, targetRoot)) };
      }
    }
    if (Array.isArray(data.directorCaptureUrls)) {
      const existingPaths = Array.isArray(data.directorCaptureFilePaths)
        ? data.directorCaptureFilePaths as string[]
        : [];
      const captures = await mapWithConcurrency(data.directorCaptureUrls, 2, async (url, index) => {
        if (!isTransientMediaValue(url)) return { url, filePath: existingPaths[index] || assetUrlToPath(url) };
        const persisted = await persistTransientMedia(url, context, 'image');
        return { url: persisted.assetUrl, filePath: persisted.filePath };
      });
      data = {
        ...data,
        directorCaptureUrls: captures.map((capture) => capture.url),
        directorCaptureFilePaths: captures.map((capture) => capture.filePath ?? ''),
      };
      const previous = data.directorCaptureRelativePaths;
      if (getNativeProjectOwner(context.projectId) && (captures.some((capture) => capture.filePath)
        || (previous?.length === captures.length && captures.some((capture) => !capture.url)))) {
        const directory = await directoryFor(targetRoot);
        const matchesPrevious = previous?.length === captures.length && captures.every(({ filePath }, index) =>
          !filePath || getRelativeAssetPath(filePath, directory) === previous[index]);
        const relativePaths = await mapWithConcurrency(captures, 2, async ({ filePath, url }, index) => {
          const relative = filePath && getRelativeAssetPath(filePath, directory);
          if (relative && nativePortablePath(relative) && await projectFileExists(filePath!, context)) return relative;
          // 只有重开时保留的原位置可以继续引用暂缺截图，且不能把未保存的新图当成旧位置。
          const retained = !filePath && !url && matchesPrevious ? previous?.[index] : undefined;
          if (retained && nativePortablePath(retained)) return retained;
          throw new Error('导演台素材不属于当前项目');
        });
        data = { ...data, directorCaptureRelativePaths: relativePaths, directorCaptureFilePaths: undefined,
          directorCaptureUrls: relativePaths };
      }
    }
    data = await serializeProjectAssetMentions(data, context);
    return { ...node, data: await serializeImageOverlays(data, canvasDisplay, sourceRoot, context) };
  });
}

function projectNodesContainInlineMedia(nodes: unknown): boolean {
  return Array.isArray(nodes)
    && (nodes as PersistedNodeLike[]).some((node) => nodeDataContainsInlineMedia(node.data));
}

function projectSettingsContainInlineMedia(settings: ProjectSettings | undefined): boolean {
  return assetReferenceContainsInlineMedia(settings?.visualStyle?.styleReference);
}

async function serializeProjectSettings(
  settings: ProjectSettings | undefined,
  context: MediaSerializationContext,
): Promise<ProjectSettings | undefined> {
  const reference = settings?.visualStyle?.styleReference;
  if (!settings?.visualStyle || !reference) return settings;
  const native = Boolean(getNativeProjectOwner(context.projectId));
  const missingPath = (reference as typeof reference & { __nativeMissingStylePath?: string }).__nativeMissingStylePath;
  if (native && missingPath && !reference.filePath && !reference.imageUrl) {
    if (!nativePortablePath(missingPath)) throw new Error('风格参考图路径无效');
    return { ...settings, visualStyle: { ...settings.visualStyle, styleReference: {
      filePath: missingPath, fileName: reference.fileName, enabled: reference.enabled,
    } } };
  }
  const relativePath = native && reference.filePath && !/^(?:[a-z]:[\\/]|[\\/])/i.test(reference.filePath)
    ? reference.filePath : undefined;
  if (relativePath && !nativePortablePath(relativePath)) throw new Error('风格参考图路径无效');
  const projectDir = reference.filePath ? await styleReferenceDirectory(context.projectId, context.projectDir, context) : context.projectDir;
  if (projectDir !== context.projectDir && reference.filePath && !relativePath
    && !getRelativeAssetPath(reference.filePath, projectDir)) throw new Error('风格参考图不属于分集素材根');
  const materialized = await materializeAssetReference(relativePath
    ? { ...reference, filePath: joinPath(projectDir, relativePath) } : reference, context);
  const styleReference = await serializeAssetReference(
    materialized,
    { ...context, projectDir },
  );
  if (native) {
    const serialized = styleReference as typeof styleReference & { relativePath?: string };
    const portable = serialized.relativePath ?? relativePath;
    if (reference.filePath && !portable) throw new Error('风格参考图未能保存到新项目');
    return { ...settings, visualStyle: { ...settings.visualStyle, styleReference: {
      ...(portable ? { filePath: portable, imageUrl: serialized.imageUrl ? portable : undefined } : { imageUrl: serialized.imageUrl }),
      fileName: serialized.fileName, enabled: serialized.enabled,
    } } };
  }
  return {
    ...settings,
    visualStyle: { ...settings.visualStyle, styleReference },
  };
}

function dramaAssetsContainInlineMedia(library: DramaAssetLibrary | undefined): boolean {
  if (!library) return false;
  return library.characters.some((character) => (
    isTransientMediaValue(character.imageUrl)
    || (character.referenceImages ?? []).some(assetReferenceContainsInlineMedia)
    || (character.voiceClips ?? []).some(assetReferenceContainsInlineMedia)
    || (character.actions ?? []).some((action) => (
      (action.media ?? []).some(assetReferenceContainsInlineMedia)
    ))
  )) || [...library.scenes, ...library.props].some((asset) => isTransientMediaValue(asset.imageUrl)
    || (asset.referenceImages ?? []).some(assetReferenceContainsInlineMedia));
}

function projectRecordContainsInlineMedia(record: ProjectSaveData): boolean {
  return projectNodesContainInlineMedia(record.nodes)
    || projectSettingsContainInlineMedia(record.settings)
    || dramaAssetsContainInlineMedia(record.dramaAssets);
}

/** 从展示用的 asset URL 还原本地路径（convertFileSrc 的逆运算），非本地 URL 返回 undefined。 */
function assetUrlToPath(url: string | undefined): string | undefined {
  if (!isTauriAssetUrl(url)) return undefined;
  const path = localMediaUrlToPath(url);
  return path ? stripVerbatimPrefix(path) : undefined;
}

async function restoreAssetReference<T extends AssetReferenceLike>(
  data: T,
  projectId: string,
  projectDir: string,
  lookup: ProjectFileLookup,
  projection?: AssetReferenceUrlKey,
): Promise<T> {
  if (getNativeProjectOwner(projectId) && data.relativePath && !nativePortablePath(data.relativePath)) {
    throw new Error('项目素材路径无效');
  }
  const storedPath = data.filePath ? stripVerbatimPrefix(data.filePath) : undefined;
  const relativeCandidate = data.relativePath ? joinPath(projectDir, data.relativePath) : undefined;
  // 展示用的 URL 存的就是关掉项目那一刻正在显示的文件。0.8.13 之前重新生成不作废旧身份，
  // 那些记录里 relativePath 还停在上一张图上，只有它能把节点拉回最后一次的生成结果。
  const displayedPath = assetUrlToPath(data.imageUrl || data.videoUrl || data.audioUrl || data.url);
  // 保存成功的记录不会留 filePath；还留着说明上次保存没能收敛身份，此时 filePath 指的才是最后
  // 一次生成的文件，relativePath 还停在上一张图上。项目目录被移动/复制时 storedPath 不在本项目
  // 目录内，仍旧让 relativePath 先来。
  const native = Boolean(getNativeProjectOwner(projectId));
  const asKey = (path: string) => path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const insideProject = (path: string | undefined) => Boolean(path && (native
    ? getRelativeAssetPath(path, projectDir) : asKey(path).startsWith(`${asKey(projectDir)}/`)));
  const storedInsideProject = insideProject(storedPath);
  // 目录被移动/复制时，storedPath 与 displayedPath 指的都是原目录，只能让 relativePath 先来
  const candidates = storedInsideProject
    ? [storedPath, relativeCandidate]
    : insideProject(displayedPath)
      ? [displayedPath, relativeCandidate]
      : [relativeCandidate, storedPath];
  let filePath: string | undefined;
  for (const candidate of candidates) {
    if (native && !insideProject(candidate)) continue;
    if (candidate && await projectFileExists(candidate, lookup).catch(() => false)) {
      filePath = candidate;
      break;
    }
  }
  if (!filePath && data.assetId) {
    filePath = await resolveIndexedAssetPath(data.assetId).catch(() => null) ?? undefined;
  }
  // 新作品只能从已绑定作品根恢复普通素材；跨项目/全局身份由专门的来源逻辑处理。
  if (filePath && getNativeProjectOwner(projectId) && !insideProject(filePath)) return data;
  if (!filePath) return data;

  // ponytail: 文件就在记录的相对路径上 → 身份没变，跳过 stat 与索引读写（同 serializeAssetReference）
  const identity = data.assetId && data.relativePath && filePath === joinPath(projectDir, data.relativePath)
    ? { assetId: data.assetId, relativePath: data.relativePath }
    : await identifyAsset(filePath, {
      assetId: data.assetId,
      rootPath: projectDir,
      projectId,
      source: 'project',
    }).catch(() => null);
  if (!identity) {
    console.warn('[项目加载] 单个资产索引恢复失败，已保留节点', {
      projectId,
      assetId: data.assetId,
    });
  }
  const restored = {
    ...data,
    ...(identity ? { assetId: identity.assetId, relativePath: identity.relativePath } : {}),
    filePath,
  } as T;
  const previousDiskName = (data.relativePath ?? data.filePath)?.split(/[/\\]/).pop();
  const currentDiskName = filePath.split(/[/\\]/).pop();
  const previousLabel = restored.label;
  // 解析回的就是关项目时显示的那张 → 只是修好了记录，磁盘上没人改名，节点名不该跟着变
  const repairedToDisplayed = currentDiskName === displayedPath?.split(/[/\\]/).pop();
  if (
    previousLabel !== undefined && !repairedToDisplayed
    && previousDiskName && currentDiskName && previousDiskName !== currentDiskName
  ) {
    const previousFileName = restored.fileName;
    const stem = (name: string) => name.replace(/\.[^.]+$/, '');
    restored.fileName = currentDiskName;
    if (
      previousLabel === previousFileName
      || previousLabel === previousDiskName
      || stem(previousLabel) === stem(previousDiskName)
    ) {
      restored.label = currentDiskName;
    }
  }
  // 便携归档会去掉机器相关 URL；由调用方的明确媒体角色重建，不能依赖原字段仍存在。
  const urlKeys = ASSET_REFERENCE_URL_KEYS.filter((key) => key === projection
    || (key === 'url' ? key in restored : Boolean(restored[key])));
  if (urlKeys.length) {
    const url = await getAssetUrlFromPath(filePath);
    for (const key of urlKeys) (restored as AssetReferenceLike)[key] = url;
  }
  return restored;
}

async function restoreAssetReferenceSafely<T extends AssetReferenceLike>(
  data: T,
  projectId: string,
  projectDir: string,
  lookup: ProjectFileLookup,
  projection?: AssetReferenceUrlKey,
): Promise<T> {
  try {
    const restored = await restoreAssetReference(data, projectId, projectDir, lookup, projection);
    if (getNativeProjectOwner(projectId) && restored.relativePath && !restored.filePath) {
      // 仅隐藏无法解析的相对展示地址；保留素材身份，文件回来后可重新加载。
      const missing = { ...restored };
      for (const key of ASSET_REFERENCE_URL_KEYS) if (missing[key] === missing.relativePath) (missing as AssetReferenceLike)[key] = undefined;
      console.warn('[项目加载] 新项目素材不可用，已保留素材身份', { projectId, assetId: restored.assetId });
      return missing;
    }
    return restored;
  } catch {
    console.warn('[项目加载] 单个资产展示信息恢复失败，已保留节点', {
      projectId,
      assetId: data.assetId,
    });
    if (getNativeProjectOwner(projectId) && data.relativePath) {
      const missing = { ...data };
      for (const key of ASSET_REFERENCE_URL_KEYS) if (missing[key] === missing.relativePath) (missing as AssetReferenceLike)[key] = undefined;
      return missing;
    }
    return data;
  }
}

async function refreshProjectAssetIndex(projectId: string, projectDir: string): Promise<void> {
  let scan: Awaited<ReturnType<typeof scanDirectoryFiles>>;
  try {
    // 扫描器已用同一次 stat 的大小与修改时间登记身份，不再对整库逐个识别第二遍。
    scan = await scanDirectoryFiles(projectDir, { source: 'project', projectId, excludedRootDirectories: ['.thumbnail'] });
  } catch {
    console.warn('[项目加载] 资产目录扫描失败，已继续加载画布', { projectId });
    return;
  }

  if (!scan.complete) {
    console.warn('[项目加载] 资产索引扫描未完成，已继续加载画布', {
      projectId,
      failedFiles: scan.failedFiles,
      failedDirectories: scan.failedDirectories,
      truncated: scan.truncated,
    });
  }
}

/** 节点记录了资产身份却没解析出磁盘文件 —— 文件多半被外部改名/移动了。 */
function nodeAssetReferences(node: PersistedNodeLike): AssetReferenceLike[] {
  if (!node.data) return [];
  const overrides = Array.isArray(node.data.storyboardOverrides) ? node.data.storyboardOverrides : [];
  const shotBindings = Array.isArray(node.data.shotlistRows)
    ? node.data.shotlistRows.flatMap((row) => [row.frame, row.video]).filter(Boolean)
    : [];
  const videoReferences = Array.isArray(node.data.videoReferences) ? node.data.videoReferences : [];
  return [node.data, ...(node.data.outpaintInput ? [node.data.outpaintInput] : []),
    ...overrides, ...shotBindings, ...videoReferences] as AssetReferenceLike[];
}

/** 旧视频引用按同一素材 URL 补齐身份，不按角色当前主图或文件名替换已选素材。 */
async function recoverVideoReferenceIdentities(
  nodes: unknown,
  library?: DramaAssetLibrary,
  ownerId?: string,
): Promise<unknown> {
  if (!Array.isArray(nodes)) return nodes;
  const typedNodes = nodes as PersistedNodeLike[];
  const hasLegacyReference = typedNodes.some((node) => Array.isArray(node.data?.videoReferences)
    && node.data.videoReferences.some((reference) => {
      const existing = reference as typeof reference & AssetReferenceLike;
      return existing && !existing.assetId && !existing.relativePath
        && typeof existing.url === 'string' && isTauriAssetUrl(existing.url);
    }));
  if (!hasLegacyReference) return nodes;
  if (!library && ownerId) {
    try {
      const owner = await getProjectById(ownerId) as ProjectSaveData | undefined;
      library = owner?.dramaAssets;
    } catch {
      console.warn('[项目加载] 共享角色引用身份恢复失败，已保留原引用', { projectId: ownerId });
    }
  }
  const sources = typedNodes.flatMap(nodeAssetReferences);
  for (const character of library?.characters ?? []) {
    sources.push(character, ...(character.referenceImages ?? []), ...(character.voiceClips ?? []));
  }
  for (const asset of [...(library?.scenes ?? []), ...(library?.props ?? [])]) sources.push(asset, ...(asset.referenceImages ?? []));
  const identities = new Map<string, AssetReferenceLike>();
  for (const source of sources) {
    if (!source || (!source.assetId && !source.relativePath)) continue;
    for (const key of ASSET_REFERENCE_URL_KEYS) {
      const url = source[key];
      if (typeof url === 'string' && isTauriAssetUrl(url) && !identities.has(url.trim())) identities.set(url.trim(), source);
    }
  }
  return typedNodes.map((node) => {
    const originalReferences = node.data?.videoReferences;
    if (!Array.isArray(originalReferences) || !originalReferences.length) return node;
    const videoReferences = originalReferences.map((reference) => {
      const existing = reference as typeof reference & AssetReferenceLike;
      if (!existing || existing.assetId || existing.relativePath || typeof reference.url !== 'string') return reference;
      const source = identities.get(reference.url.trim());
      if (!source) return reference;
      return {
        ...reference,
        assetId: source.assetId,
        relativePath: source.relativePath,
        ...(source.filePath && !existing.filePath ? { filePath: source.filePath } : {}),
      };
    });
    return videoReferences.some((reference, index) => reference !== originalReferences[index])
      ? { ...node, data: { ...node.data, videoReferences } } : node;
  });
}

function hasUnresolvedAsset(node: PersistedNodeLike): boolean {
  return nodeAssetReferences(node).some((reference) => (
    Boolean(reference && !reference.filePath && (reference.assetId || reference.relativePath))
  ));
}

async function restoreProjectNodes(nodes: unknown, projectId: string, lookup: ProjectFileLookup, refreshIndex = true): Promise<unknown> {
  if (!Array.isArray(nodes)) return nodes;
  const projectDir = await getProjectDataDir(projectId);
  if (!projectDir) return isNativeCanvasId(projectId) ? detachLegacyProjectAssetMentions(nodes) : nodes;

  const restoreNode = async (node: PersistedNodeLike) => {
    if (!node.data) return node;
    const canvasDisplay = await canvasReferenceDisplay(projectId, node.data, lookup)?.catch(() => null);
    const mediaKeys = canvasDisplay === undefined ? NODE_MEDIA_URL_KEYS : NODE_PRIMARY_AND_DISPLAY_URL_KEYS;
    const restoreReference = async <T extends AssetReferenceLike>(reference: T, key?: AssetReferenceUrlKey): Promise<T> => {
      try {
        if (canvasDisplay === null) throw new Error('画布素材根不可用');
        const rootRef = canvasDisplay
          ? readAssetRootRef(reference.storageRootRef) ?? readAssetRootRef(node.data?.storageRootRef) ?? canvasDisplay.defaultRootRef
          : undefined;
        const directory = canvasDisplay && rootRef !== undefined && rootRef !== canvasDisplay.primaryRootRef
          ? await canvasDisplay.resolve.directory(rootRef) : projectDir;
        return restoreAssetReferenceSafely(reference, projectId, directory, lookup, key);
      } catch {
        const unavailable = { ...reference, filePath: undefined };
        for (const mediaKey of ASSET_REFERENCE_URL_KEYS) {
          if (unavailable[mediaKey] === reference.relativePath || assetUrlToPath(unavailable[mediaKey])) unavailable[mediaKey] = undefined;
        }
        return unavailable;
      }
    };
    const type = node.type ?? node.data.type;
    const projection = ['ai-image', 'source-image', 'ai-animation', 'ai-panorama', 'ai-storyboard'].includes(String(type))
      ? 'imageUrl' : ['ai-video', 'source-video'].includes(String(type)) ? 'videoUrl'
        : ['ai-audio', 'source-audio'].includes(String(type)) ? 'audioUrl' : undefined;
    const owner = getNativeProjectOwner(projectId), digest = nativeMediaContentDigest(node.data.relativePath);
    let data: BaseNodeData;
    if (owner && digest && isNativeMediaResultArtifact(node.data.artifactId) && projection) {
      try {
        const display = await nativeMediaDisplayContext(projectId, lookup);
        const rootRef = readAssetRootRef(node.data.storageRootRef) ?? display.defaultRootRef;
        const resolved = await display.resolve(rootRef, { relativePath: node.data.relativePath!, sha256: digest });
        data = { ...node.data, [projection]: resolved.url, output: resolved.url, sourceUrl: resolved.url,
          ...(projection !== 'audioUrl' ? { thumbnailUrl: resolved.url } : {}), filePath: resolved.filePath };
        delete data.__nativeUnavailableMediaFields;
      } catch {
        // 摘要文件缺失/根归属不符时只保留原身份；不能借索引或另一根的同名文件冒充。
        data = { ...node.data, [projection]: undefined, output: undefined, sourceUrl: undefined, thumbnailUrl: undefined,
          filePath: undefined, __nativeUnavailableMediaFields: [projection, 'output', 'sourceUrl', 'thumbnailUrl'] };
      }
    } else data = await restoreReference(node.data, projection);
    if (getNativeProjectOwner(projectId) && data.relativePath && !data.filePath) {
      const missing = mediaKeys.filter((key) => data[key] === data.relativePath || node.data?.[key] === data.relativePath);
      if (missing.length) {
        const previous = data.__nativeUnavailableMediaFields;
        const unavailable = Array.isArray(previous) ? [...new Set([...previous, ...missing])] : missing;
        data = { ...data, __nativeUnavailableMediaFields: unavailable };
        for (const key of missing) data = { ...data, [key]: undefined };
      }
    }
    if (getNativeProjectOwner(projectId) && data.filePath && data.relativePath) {
      const url = await getAssetUrlFromPath(data.filePath);
      for (const key of mediaKeys) {
        if (data[key] === data.relativePath) data = { ...data, [key]: url };
      }
    }
    if (data.outpaintInput) {
      const outpaintInput = data.outpaintInput;
      if (getNativeProjectOwner(projectId)) {
        try {
          const display = await nativeMediaDisplayContext(projectId, lookup);
          const storageRootRef = data.outpaintInput.storageRootRef ?? display.primaryRootRef;
          const directory = await display.resolve.directory(storageRootRef);
          data = { ...data, outpaintInput: { ...await restoreAssetReferenceSafely(data.outpaintInput, projectId, directory, lookup, 'url'), storageRootRef } };
        } catch {
          data = { ...data, outpaintInput: { ...outpaintInput, url: undefined } };
        }
      } else data = { ...data, outpaintInput: await restoreAssetReferenceSafely(data.outpaintInput, projectId, projectDir, lookup, 'url') };
    }
    if (Array.isArray(data.storyboardOverrides)) {
      const storyboardOverrides = await mapWithConcurrency(data.storyboardOverrides, 4, async (override) => (
        override ? restoreReference(override, 'url') : null
      ));
      data = { ...data, storyboardOverrides };
    }
    if (Array.isArray(data.shotlistRows)) {
      const shotlistRows = await mapWithConcurrency(data.shotlistRows, 4, async (row) => ({
        ...row,
        frame: row.frame
          ? await restoreReference(row.frame, 'url')
          : row.frame,
        video: row.video
          ? await restoreReference(row.video, 'url')
          : row.video,
      }));
      data = { ...data, shotlistRows };
    }
    if (Array.isArray(data.videoReferences)) {
      const videoReferences = await mapWithConcurrency(data.videoReferences, 4, (reference) => (
        restoreReference(reference, 'url')
      ));
      data = { ...data, videoReferences };
    }
    for (const field of ['runninghubOutputs', 'workflowApiOutputs'] as const) {
      const outputs = data[field];
      if (Array.isArray(outputs)) {
        data = { ...data, [field]: await mapWithConcurrency(outputs, 4, (output) => (
          restoreReference(output, 'url')
        )) };
      }
    }
    if (Array.isArray(data.directorCaptureRelativePaths)) {
      const captures = await mapWithConcurrency(data.directorCaptureRelativePaths, 2, async (relativePath) => {
        const restored = await restoreReference({ relativePath } as AssetReferenceLike);
        return { filePath: restored.filePath ?? '', url: restored.filePath ? await getAssetUrlFromPath(restored.filePath) : '' };
      });
      if (getNativeProjectOwner(projectId) && captures.some((capture) => !capture.filePath)) {
        console.warn('[项目加载] 部分导演台截图不可用，已保留素材身份', { projectId });
      }
      data = { ...data, directorCaptureFilePaths: captures.map((capture) => capture.filePath), directorCaptureUrls: captures.map((capture) => capture.url) };
    } else if (Array.isArray(data.directorCaptureUrls) && Array.isArray(data.directorCaptureFilePaths)) {
      const directorCaptureUrls = await mapWithConcurrency(
        data.directorCaptureUrls,
        2,
        async (url, index) => {
          const filePath = data.directorCaptureFilePaths?.[index];
          return filePath && await projectFileExists(filePath, lookup).catch(() => false)
            ? getAssetUrlFromPath(filePath)
            : url;
        },
      );
      data = { ...data, directorCaptureUrls };
    }
    data = await restoreProjectAssetMentions(data, projectId, lookup, refreshIndex);
    return { ...node, data: await restoreImageOverlays(data, node.data, canvasDisplay, projectId, projectDir, lookup) };
  };

  const restored = await mapWithConcurrency(nodes as PersistedNodeLike[], 4, restoreNode);
  // ponytail: 节点全都就位就不扫目录了 —— 只有解析失败（外部重命名/移动）才刷新索引再试一轮，
  // 省掉每次切画布对整个项目目录的两轮 stat + 索引写。
  if (!refreshIndex || !restored.some(hasUnresolvedAsset)) return restored;
  await refreshProjectAssetIndex(projectId, projectDir);
  // 恢复阶段可能重新找到文件，重试不能复用第一轮的缺失或权限失败结果。
  lookup.existsByPath.clear();
  return mapWithConcurrency(nodes as PersistedNodeLike[], 4, restoreNode);
}

/** 生成前只收敛本轮节点的媒体身份；不保存画布、不扫描整库，也不替换调用方的运行状态。 */
export async function normalizeProjectMediaNodes(projectId: string, nodes: Node<BaseNodeData>[]): Promise<Node<BaseNodeData>[]> {
  const projectDir = await getProjectDataDir(projectId);
  if (!projectDir || !getNativeProjectOwner(projectId)) throw new Error('当前项目的媒体目录不可用');
  const context: MediaSerializationContext = {
    projectId, projectDir, cache: new Map(), existsByPath: new Map(), promptAssetCopies: new Map(),
  };
  const serialized = await serializeProjectNodes(nodes, context);
  return await restoreProjectNodes(serialized, projectId, context, false) as Node<BaseNodeData>[];
}

async function restoreProjectSettings(
  settings: ProjectSettings | undefined,
  projectId: string,
  projectDir: string,
  lookup: ProjectFileLookup,
): Promise<ProjectSettings | undefined> {
  const reference = settings?.visualStyle?.styleReference;
  if (!settings?.visualStyle || !reference) return settings;
  if (getNativeProjectOwner(projectId) && reference.filePath
    && !/^(?:[a-z]:[\\/]|[\\/])/i.test(reference.filePath)) {
    const relativePath = reference.filePath;
    if (!nativePortablePath(relativePath)) throw new Error('风格参考图路径无效');
    const restored = await restoreAssetReferenceSafely<AssetReferenceLike>({ relativePath, imageUrl: reference.imageUrl }, projectId, projectDir, lookup, 'imageUrl');
    const styleReference = { filePath: restored.filePath ?? relativePath, imageUrl: restored.imageUrl,
      fileName: reference.fileName, enabled: reference.enabled };
    return { ...settings, visualStyle: { ...settings.visualStyle, styleReference } };
  }
  const styleReference = await restoreAssetReferenceSafely(reference, projectId, projectDir, lookup, 'imageUrl');
  return {
    ...settings,
    visualStyle: { ...settings.visualStyle, styleReference },
  };
}

/** 项目内复制的全局场景/道具只引用全局身份，不按项目目录重建索引或复制文件。 */
async function resolveVisualAssetReference(
  reference: DramaAssetReferenceImage, lookup: ProjectFileLookup,
  resolveProject: (reference: DramaAssetReferenceImage) => Promise<DramaAssetReferenceImage>,
  portable = false,
): Promise<DramaAssetReferenceImage> {
  const indexed = reference.assetId ? await getAssetIndexById(reference.assetId).catch(() => undefined) : undefined;
  if (reference.assetSource !== 'global' && indexed?.source !== 'global') return resolveProject(reference);
  const detached = { ...reference, assetSource: 'global' as const, sourceNodeId: undefined, filePath: undefined };
  if (portable) {
    if (reference.assetId) return { ...detached, imageUrl: undefined };
    if (!reference.filePath && !assetUrlToPath(reference.imageUrl)) throw new Error('全局素材缺少可恢复的身份');
    return resolveProject({ ...reference, assetSource: undefined });
  }
  return indexed?.source !== 'global' || indexed.status !== 'online'
    || !await projectFileExists(indexed.path, lookup).catch(() => false)
    ? { ...detached, imageUrl: undefined }
    : { ...detached, relativePath: indexed.relativePath, imageUrl: await getAssetUrlFromPath(indexed.path) };
}

/** 角色库参考图与角色声音与画布节点共用本地文件，落库时同样只保留 assetId + relativePath */
async function serializeProjectDramaAssets(
  library: DramaAssetLibrary | undefined,
  context: MediaSerializationContext,
): Promise<DramaAssetLibrary | undefined> {
  if (!library) return library;
  const serializeReference = async <T extends AssetReferenceLike>(reference: T): Promise<T> => {
    const materialized = await materializeAssetReference(reference, context);
    return serializeAssetReference(materialized, context);
  };
  const characters = await mapWithConcurrency(library.characters, 2, async (character) => {
    const topLevel = await serializeReference(character);
    const referenceImages = await mapWithConcurrency(
      character.referenceImages ?? [],
      2,
      serializeReference,
    );
    const voiceClips = await mapWithConcurrency(character.voiceClips ?? [], 2, serializeReference);
    const actions = await mapWithConcurrency(character.actions ?? [], 2, async (action) => ({
      ...action,
      media: await mapWithConcurrency(action.media ?? [], 2, serializeReference),
    }));
    const primaryReference = referenceImages.find(
      (reference) => reference.id === character.primaryReferenceImageId,
    ) ?? referenceImages[0];
    return {
      ...topLevel,
      referenceImages,
      voiceClips,
      actions,
      // 新提取的人物可缺少参考包；只补缺省空集合，异常值仍交给仓储严格校验。
      refmods: character.refmods === undefined ? [] : character.refmods,
      imageUrl: primaryReference?.imageUrl ?? topLevel.imageUrl,
    };
  });
  const serializeVisual = async <T extends DramaScene | DramaProp>(asset: T): Promise<T> => {
    const normalized = normalizeDramaVisualAsset(asset);
    const referenceImages = await mapWithConcurrency(normalized.referenceImages ?? [], 2,
      (reference) => resolveVisualAssetReference(reference, context, serializeReference, Boolean(getNativeProjectOwner(context.projectId))));
    return syncDramaVisualAssetPrimary({ ...normalized, referenceImages });
  };
  const scenes = await mapWithConcurrency(library.scenes, 2, (asset) => serializeVisual(asset));
  const props = await mapWithConcurrency(library.props, 2, (asset) => serializeVisual(asset));
  return { ...library, characters, scenes, props };
}

export async function serializeProjectRecord(
  data: ProjectSaveData,
  { includeDramaAssets = true }: { includeDramaAssets?: boolean } = {},
): Promise<ProjectSaveData> {
  if (data.episodeScriptFile !== undefined) data = { ...data, episodeScriptFile: normalizeProjectTextFileReference(data.episodeScriptFile) };
  if (data.series !== undefined) {
    const series = normalizeProjectSeriesInfo(data.series);
    if (data.parentId && series?.storyGraph) throw new Error('故事关系图只能由所属剧集保存');
    data = { ...data, series };
  }
  if (data.episodeAssetRoster !== undefined) {
    data = { ...data, episodeAssetRoster: data.parentId ? normalizeEpisodeAssetRoster(data.episodeAssetRoster) : undefined };
  }
  const projectDir = await getProjectDataDir(data.id);
  if (!projectDir) {
    if (projectRecordContainsInlineMedia(data)) {
      throw new Error('当前环境没有项目目录，无法将内嵌媒体写入 IndexedDB');
    }
    return includeDramaAssets ? data : { ...data, dramaAssets: undefined };
  }
  const context: MediaSerializationContext = {
    projectId: data.id,
    projectDir,
    cache: new Map(),
    promptAssetCopies: new Map(),
    existsByPath: new Map(),
    allowUnindexedProjectPath: true,
  };
  const referencedNodes = await recoverVideoReferenceIdentities(data.nodes, data.dramaAssets, data.parentId);
  const nodes = await serializeProjectNodes(referencedNodes, context);
  const settings = await serializeProjectSettings(data.settings, context);
  // 只保存画布时，旧视频引用仍可从素材库找回身份，素材库本身不用再转换一次。
  const dramaAssets = includeDramaAssets ? await serializeProjectDramaAssets(data.dramaAssets, context) : undefined;
  return { ...data, nodes, settings, dramaAssets };
}

async function restoreProjectDramaAssets(
  library: DramaAssetLibrary,
  projectId: string,
  lookup: ProjectFileLookup,
): Promise<DramaAssetLibrary> {
  const projectDir = await getProjectDataDir(projectId);
  if (!projectDir) return library;
  const restoreReference = <T extends AssetReferenceLike>(reference: T, projection: AssetReferenceUrlKey): Promise<T> => (
    restoreAssetReferenceSafely(reference, projectId, projectDir, lookup, projection)
  );
  const characters = await mapWithConcurrency(library.characters, 2, async (character) => {
    const topLevel = await restoreReference(character, 'imageUrl');
    const referenceImages = await mapWithConcurrency(
      character.referenceImages ?? [],
      2,
      (reference) => restoreReference(reference, 'imageUrl'),
    );
    const voiceClips = await mapWithConcurrency(character.voiceClips ?? [], 2, (clip) => restoreReference(clip, 'audioUrl'));
    const actions = await mapWithConcurrency(character.actions ?? [], 2, async (action) => ({
      ...action,
      media: await mapWithConcurrency(action.media ?? [], 2, (media) => restoreReference(media, 'url')),
    }));
    const primaryReference = referenceImages.find(
      (reference) => reference.id === character.primaryReferenceImageId,
    ) ?? referenceImages[0];
    return {
      ...topLevel,
      referenceImages,
      voiceClips,
      actions,
      imageUrl: primaryReference?.imageUrl ?? topLevel.imageUrl,
    };
  });
  const restoreVisual = async <T extends DramaScene | DramaProp>(asset: T): Promise<T> => {
    const normalized = normalizeDramaVisualAsset(asset);
    const referenceImages = await mapWithConcurrency(normalized.referenceImages ?? [], 2,
      (reference) => resolveVisualAssetReference(reference, lookup, (image) => restoreReference(image, 'imageUrl')));
    return syncDramaVisualAssetPrimary({ ...normalized, referenceImages });
  };
  const scenes = await mapWithConcurrency(library.scenes, 2, (asset) => restoreVisual(asset));
  const props = await mapWithConcurrency(library.props, 2, (asset) => restoreVisual(asset));
  return { ...library, characters, scenes, props };
}

export interface ProjectSaveData {
  exchangeEpoch?: number;
  revisionScope?: 'project' | 'global';
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  snapshot?: string;
  nodes: unknown;
  edges: unknown;
  groups?: unknown;
  /** 本地媒体文件夹名（形如「项目名-短ID」），创建时确定后保持稳定 */
  dataFolder?: string;
  settings?: ProjectSettings;
  /** 短剧资产库（人物/场景/道具简介）；分集记录不存，统一挂在剧集项目上 */
  dramaAssets?: import('../types/dramaAssets').DramaAssetLibrary;
  /** 所属剧集项目 id；有值表示这条记录是一集 */
  parentId?: string;
  episodeNo?: number;
  episodeOutline?: string;
  episodeScript?: string;
  episodeScriptFile?: ProjectTextFileReference;
  episodeCreative?: import('../types').EpisodeCreativeInfo;
  episodeAssetRoster?: EpisodeAssetRoster;
  creationProfile?: import('../types/creationProfile').CreationProfileSelection;
  teamProfileOverride?: import('../types/agentTeam').AgentTeamProfile;
  /** 剧集级原著与剧本；仅剧集项目有 */
  series?: import('../types').ProjectSeriesInfo;
}

export type ProjectSummaryData = Omit<ProjectSaveData, 'nodes' | 'edges' | 'groups' | 'dramaAssets'>;

/** 保存项目到 IndexedDB */
export async function saveProject(data: ProjectSaveData, signal?: AbortSignal): Promise<string> {
  try {
    signal?.throwIfAborted();
    const payload = await serializeProjectRecord(data);
    const saveOptions: [signal?: AbortSignal] = signal ? [signal] : [];
    await saveProjectToDb(payload, ...saveOptions);
    console.log('Project saved to IndexedDB:', data.id);
    return data.id;
  } catch (error) {
    if (!signal?.aborted) console.error('Save project to IndexedDB failed:', error);
    throw error;
  }
}

/** 从 IndexedDB 加载所有项目元数据 */
export async function loadProjectsList(): Promise<ProjectSummaryData[]> {
  try {
    return await getAllProjects();
  } catch (error) {
    console.error('Load projects list failed:', error);
    throw error;
  }
}

async function collectProjectTrashReferences(record: ProjectSaveData, root: string) {
  const references = new Set<string>();
  const add = (value: string) => {
    const path = localMediaUrlToPath(value) ?? value;
    if (isPathInsideDir(path, root)) references.add(path);
  };
  const relativeFields = new Set(['filePath', 'imageFilePath', 'relativePath', 'imageRelativePath', 'directorCaptureFilePaths', 'directorCaptureRelativePaths']);
  let nativeDisplay: ProjectFileLookup['nativeMediaDisplay'];
  const inputRoots = new Map<string, string>();
  if (getNativeProjectOwner(record.id) && Array.isArray(record.nodes)) {
    for (const node of record.nodes as PersistedNodeLike[]) {
      const references = [node.data?.outpaintInput, ...IMAGE_OVERLAY_FIELDS.map((field) => readImageOverlayReference(node.data?.[field]))];
      for (const reference of references) {
        const rootRef = reference && 'storageRootRef' in reference ? reference.storageRootRef : undefined;
        if (!rootRef || inputRoots.has(rootRef)) continue;
        nativeDisplay ??= nativeMediaDisplayContext(record.id, { existsByPath: new Map() });
        inputRoots.set(rootRef, await (await nativeDisplay).resolve.directory(rootRef));
      }
    }
  }
  const collect = (value: unknown, field = '', directory = root): void => {
    if (typeof value === 'string') {
      if (relativeFields.has(field) && value && !/^(?:[a-z][a-z0-9+.-]*:|[/\\])/i.test(value)) add(joinPath(directory, value));
      else add(value);
    } else if (Array.isArray(value)) {
      for (const item of value) collect(item, field, directory);
    } else if (value && typeof value === 'object') {
      const row = value as Record<string, unknown>;
      if ((field === 'outpaintInput' || field === 'mattingMask' || field === 'annotation')
        && typeof row.storageRootRef === 'string' && inputRoots.has(row.storageRootRef)) {
        directory = inputRoots.get(row.storageRootRef)!;
      }
      for (const [key, item] of Object.entries(row)) collect(item, key, directory);
    }
  };
  collect([record.nodes, record.dramaAssets, record.settings]);
  for (const node of Array.isArray(record.nodes) ? record.nodes as PersistedNodeLike[] : []) {
    if (!node?.data) continue;
    for (const reference of collectNodeFileReferences(node.data)) {
      if (reference.startsWith('director-scene:')) add(joinPath(root, 'director', 'scenes', reference.slice('director-scene:'.length)));
      else add(reference);
    }
  }
  const groupNames = Array.isArray(record.groups) ? record.groups.flatMap((group) => typeof group?.name === 'string' ? [group.name] : []) : [];
  return { references, groupNames };
}

interface ProjectRestoreOptions {
  recoverUndoTrash?: boolean;
  assertCurrent?: () => void;
}

/** 将已读取的项目记录还原为运行时媒体引用。只有实际打开的持久化项目恢复暂存。 */
export async function restoreProjectRecord(persistedRecord: ProjectSaveData, options?: ProjectRestoreOptions): Promise<ProjectSaveData> {
    const id = persistedRecord.id;
    const lookup: ProjectFileLookup = { existsByPath: new Map() };
    let nodes = persistedRecord.nodes;
    if (options?.recoverUndoTrash && isTauriEnv()) {
      try {
        options.assertCurrent?.();
        const root = await getProjectDataDir(id);
        if (root) {
          await recoverUndoTrashReferences(root, () => collectProjectTrashReferences(persistedRecord, root), options.assertCurrent);
        }
      } catch {
        console.warn('[项目加载] 节点暂存记录暂不可用，已保留暂存文件');
      }
    }
    try {
      nodes = await recoverVideoReferenceIdentities(nodes, persistedRecord.dramaAssets, persistedRecord.parentId);
      nodes = await restoreProjectNodes(nodes, id, lookup);
    } catch {
      if (isNativeCanvasId(id)) nodes = detachLegacyProjectAssetMentions(nodes);
      console.warn('[项目加载] 资产恢复未完成，已使用原始画布数据', { projectId: id });
    }
    const projectDir = await getProjectDataDir(id);
    let settings = persistedRecord.settings;
    if (projectDir) {
      try {
        const styleDirectory = settings?.visualStyle?.styleReference?.filePath
          ? await styleReferenceDirectory(id, projectDir, lookup) : projectDir;
        settings = await restoreProjectSettings(settings, id, styleDirectory, lookup);
      } catch {
        console.warn('[项目加载] 项目风格参考图恢复失败，已保留原始设置', { projectId: id });
      }
    }
    let dramaAssets = normalizeDramaAssetLibrary(persistedRecord.dramaAssets);
    try {
      dramaAssets = await restoreProjectDramaAssets(dramaAssets, id, lookup);
    } catch {
      console.warn('[项目加载] 角色库本地文件恢复未完成，已使用原始角色数据', { projectId: id });
    }
    return { ...persistedRecord, nodes, settings, dramaAssets, series: normalizeProjectSeriesInfo(persistedRecord.series),
      ...(persistedRecord.episodeScriptFile !== undefined ? { episodeScriptFile: normalizeProjectTextFileReference(persistedRecord.episodeScriptFile) } : {}),
      ...(persistedRecord.episodeAssetRoster !== undefined ? {
        episodeAssetRoster: persistedRecord.parentId ? normalizeEpisodeAssetRoster(persistedRecord.episodeAssetRoster) : undefined,
      } : {}),
    };
}

/** 从 IndexedDB 加载单个旧项目完整数据 */
export async function loadProjectData(id: string, options?: ProjectRestoreOptions): Promise<ProjectSaveData | null> {
  try {
    if (options?.recoverUndoTrash) await waitForPendingNodeFileDeletions();
    const record = await getProjectById(id);
    if (!record) return null;
    options?.assertCurrent?.();
    let persistedRecord = record as ProjectSaveData;
    if (projectRecordContainsInlineMedia(persistedRecord)) {
      try {
        persistedRecord = await serializeProjectRecord(persistedRecord);
        await saveProjectToDb(persistedRecord);
        console.log('[项目加载] 已将旧的内嵌媒体迁移到项目目录:', id);
      } catch (error) {
        console.warn('[项目加载] 内嵌媒体迁移失败，未覆盖原项目数据', { projectId: id, error });
      }
    }
    return await restoreProjectRecord(persistedRecord, options);
  } catch (error) {
    console.error('Load project data failed:', error);
    return null;
  }
}

/** 从 IndexedDB 删除项目 */
export async function deleteProjectData(id: string): Promise<void> {
  try {
    await deleteProjectFromDb(id);
    console.log('Project deleted from IndexedDB:', id);
  } catch (error) {
    console.error('Delete project from IndexedDB failed:', error);
    throw error;
  }
}

export async function saveWorkflow(record: WorkflowRecord): Promise<void> {
  try {
    await saveWorkflowToDb(record);
    console.log('Workflow saved to IndexedDB:', record.id);
  } catch (error) {
    console.error('Save workflow failed:', error);
    throw error;
  }
}

export async function loadWorkflows(): Promise<WorkflowRecord[]> {
  try {
    return await getAllWorkflows();
  } catch (error) {
    console.error('Load workflows failed:', error);
    throw error;
  }
}

export async function deleteWorkflow(id: string): Promise<void> {
  try {
    await deleteWorkflowFromDb(id);
    console.log('Workflow deleted from IndexedDB:', id);
  } catch (error) {
    console.error('Delete workflow failed:', error);
    throw error;
  }
}

export async function savePreset(record: PresetRecord): Promise<void> {
  try {
    await savePresetToDb(record);
    console.log('Preset saved to IndexedDB:', record.id);
  } catch (error) {
    console.error('Save preset failed:', error);
    throw error;
  }
}

export async function loadPresets(): Promise<PresetRecord[]> {
  try {
    return await getAllPresets();
  } catch (error) {
    console.error('Load presets failed:', error);
    throw error;
  }
}

export async function deletePreset(id: string): Promise<void> {
  try {
    await deletePresetFromDb(id);
    console.log('Preset deleted from IndexedDB:', id);
  } catch (error) {
    console.error('Delete preset failed:', error);
    throw error;
  }
}

export const savePresetFolder = savePresetFolderToDb;
export const loadPresetFolders = loadPresetFoldersFromDb;
export const deletePresetFolder = deletePresetFolderFromDb;

// ── Uploaded Skills ──

export async function saveSkill(record: SkillRecord): Promise<void> {
  try {
    await saveSkillToDb(record);
    console.log('Skill saved to IndexedDB:', record.id);
  } catch (error) {
    console.error('Save skill failed:', error);
    throw error;
  }
}

export async function loadSkills(): Promise<SkillRecord[]> {
  try {
    return await getAllSkills();
  } catch (error) {
    console.error('Load skills failed:', error);
    return [];
  }
}

export async function deleteSkill(id: string): Promise<void> {
  try {
    await deleteSkillFromDb(id);
    console.log('Skill deleted from IndexedDB:', id);
  } catch (error) {
    console.error('Delete skill failed:', error);
    throw error;
  }
}

// ── Custom Styles ──

export async function saveStyle(record: CustomStyleRecord): Promise<void> {
  try {
    await saveStyleToDb(record);
  } catch (error) {
    console.error('Save style failed:', error);
    throw error;
  }
}

export async function loadStyles(): Promise<CustomStyleRecord[]> {
  try {
    return await getAllStyles();
  } catch (error) {
    console.error('Load styles failed:', error);
    return [];
  }
}

export async function deleteStyle(id: string): Promise<void> {
  try {
    await deleteStyleFromDb(id);
  } catch (error) {
    console.error('Delete style failed:', error);
    throw error;
  }
}

export type { WorkflowRecord, PresetRecord, SkillRecord, CustomStyleRecord };

// ── Toolbar Layouts ──

export async function saveToolbarLayout(nodeType: string, layout: unknown | null, expected?: { baseline: unknown }): Promise<void> {
  try {
    await enqueueConfigPersistence(() => saveToolbarLayoutToDb(nodeType, layout, expected));
  } catch (error) {
    throw storageError('toolbar-write', error);
  }
}

export async function loadToolbarLayouts(): Promise<Record<string, unknown> | null> {
  return enqueueConfigPersistence(() => readStorageWithRetry('toolbar-read', loadToolbarLayoutsFromDb));
}
