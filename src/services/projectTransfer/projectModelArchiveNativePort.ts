/** 新项目归档的文件端口，素材根按原生项目绑定定位。 */
import { archiveSourceIndex, byArchivePath } from './archiveSourceIndex';
import type { ProjectArchiveDestination } from './projectArchiveDestination';
import { invoke } from '@tauri-apps/api/core';
import { exists } from '@tauri-apps/plugin-fs';
import * as files from '../fileService';
import { projectModelArchiveMediaPrefix, projectModelArchiveStorageContext, type ProjectModelArchivePort, type ProjectModelArchiveAsset } from './projectModelArchiveService';
import { readNativeArchiveChatMedia } from './projectArchiveChatMedia';
import { isNativePlacedImagePath, isNativeNamedVideoPath, readNativeRootMediaProof } from '../ai/nativeMedia/nativeMediaContentPath';
import type { ProjectModelTransferCapture, ProjectModelTransferImportJournal } from '../../types/projectModelTransfer';
import { isOutlineDocumentFileName, OUTLINE_DOCUMENT_DIRECTORY } from '../../types/outlineDocument';
import type { ArchiveAssetDigest } from './projectExchangeDomain';
import { captureSourceLocation, missingProjectAssetMessage, projectArchiveDisplayLabel, safeExchangePath } from './projectExchangeDomain';
import { readProjectArchiveV4Files } from './projectArchiveV4';
import type { ProjectModelTransferExchange } from '../../types/projectModelTransfer';
import { assertNativeFileMissing, type NativeMissingAssetProof } from '../nativeMissingAssetBackup';
import { configValuesEqual } from '../configPatch';
import { nativeChatImagePaths, parseChatImageReferences } from '../../utils/chatImageReference';
import { isNativeEpisodeScriptVersionPath } from '../../utils/manuscriptFileReference';
import { PROJECT_ARCHIVE_ASSETS_DIRECTORY, isProjectArchiveAssetsDirectory, isReferenceOnlyProjectAssetPath,
  projectArchiveAssetSuffix } from '../../utils/projectArchivePaths';
import { ASSET_MENTION_PATTERN, parseProjectAssetMention } from '../../utils/projectAssetMention';
import { isProjectStoreMetaPath } from '../../utils/nativeProjectBindingFile';
import { publishNativeProjectImportAssets, type NativeProjectImportTransfer } from './nativeProjectImportTransfer';

interface SourceRoot { rootRef: string; directory: string }
type NativeAsset = ArchiveAssetDigest & { sourceRootRef?: string; sourceRelativePath?: string; destinationPath?: string };
type AssetContentDigest = Pick<ArchiveAssetDigest, 'bytes' | 'sha256'>;
const sameAsset = (a: AssetContentDigest, b: AssetContentDigest) => a.bytes === b.bytes && a.sha256 === b.sha256;
export function matchesAssetInventory(expected: readonly ArchiveAssetDigest[], actual: readonly ArchiveAssetDigest[]): boolean {
  if (expected.length !== actual.length) return false;
  const byPath = new Map(expected.map((asset) => [asset.path, asset] as const));
  if (byPath.size !== expected.length) return false;
  for (const asset of actual) {
    const match = byPath.get(asset.path);
    if (!match || !sameAsset(match, asset)) return false;
    byPath.delete(asset.path);
  }
  return true;
}
type FrozenArchivePaths = readonly Pick<ProjectModelArchiveAsset, 'rootRef' | 'path'>[];
const sharedSyncPath = /^\.shared-sync(?:\/|$)/i;
const sharedSyncMediaPath = /^\.shared-sync\/files\/[a-z\d][a-z\d_-]{0,127}\/[a-z\d][a-z\d_-]{0,127}\/[a-z\d][a-z\d_-]{0,127}\.[a-z\d]{1,8}$/i;

/** 只认旧库已提交的当前版本，预览/准备阶段留下的映射与磁盘缓存均不参与。 */
async function acceptedSharedSyncAssets(projectId: string): Promise<ArchiveAssetDigest[]> {
  const { loadSharedAssetSyncState } = await import('../indexedDb/sharedAssetSyncRepository');
  const { mappings, outbox } = await loadSharedAssetSyncState(projectId);
  const applied = new Map(outbox.flatMap((entry) => {
    const revision = entry.revision;
    if (entry.ownerId !== projectId || (entry.phase !== 'applied' && entry.phase !== 'completed')
      || !revision || revision.revisionId !== entry.revisionId || revision.sharedAssetId !== entry.sharedAssetId) return [];
    return [[JSON.stringify([entry.mappingId, entry.revisionId, entry.sharedAssetId]), revision] as const];
  }));
  const assets = new Map<string, ArchiveAssetDigest>();
  for (const mapping of mappings) {
    if (mapping.ownerId !== projectId || !mapping.acceptedRevisionId) continue;
    const revision = applied.get(JSON.stringify([mapping.id, mapping.acceptedRevisionId, mapping.sharedAssetId]));
    const mediaById = new Map(revision?.media.map((media) => [media.id, media] as const));
    for (const media of mapping.media) {
      if (media.projectId !== projectId || !sharedSyncMediaPath.test(media.relativePath)) continue;
      const current = mediaById.get(media.sharedMediaId);
      // 兼容只有已接受文件映射的旧记录；没有收据时仅认已登记为当前的文件。
      if (!current && (revision || mapping.kind !== 'file' || mapping.currentFileAssetId !== media.localAssetId)) continue;
      const path = safeExchangePath(media.relativePath);
      // 发布可复用其他共享资产的现有文件，按接受版本的摘要核对物理路径。
      if (!Number.isSafeInteger(media.bytes) || media.bytes <= 0 || !/^[a-f0-9]{64}$/.test(media.sha256)
        || current && (current.bytes !== media.bytes || current.sha256 !== media.sha256
          || current.extension !== path.split('.').at(-1)?.toLowerCase())) throw new Error('当前共享素材的文件身份无法核对');
      const descriptor = { path, bytes: media.bytes, sha256: media.sha256 };
      const existing = assets.get(path);
      if (existing && !sameAsset(existing, descriptor)) throw new Error('当前共享素材包含冲突版本');
      assets.set(path, descriptor);
    }
  }
  return [...assets.values()].sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
}

function headFiles(exchange: ProjectModelTransferExchange | null) {
  if (!exchange) throw new Error('本机传输状态缺少完整 canonical2 head');
  const head = exchange.bundle.revisions.find((item) => item.canonicalVersion === exchange.localHead.canonicalVersion
    && item.revisionId === exchange.localHead.revisionId);
  if (head?.canonicalVersion !== 2) throw new Error('本机传输状态缺少完整 canonical2 head');
  return { exchange, snapshot: head.snapshot, files: readProjectArchiveV4Files(head.snapshot) };
}
const pathFields = new Set(['relativePath', 'imageRelativePath', 'mattingMaskRelativePath', 'annotationRelativePath', 'directorCaptureRelativePaths']);
const frozenImportCopyPath = /^(?:global|asset-refs|missing-backup)-[a-f0-9-]{36}\//i;
interface StoragePathOrigin { location: string; fieldPath: string }
const storagePathKey = (rootRef: string, path: string) => JSON.stringify([rootRef, path]);
/** 只读领域文件字段；新生成且尚未登记进 head 的 imports 文件也属于当前作品。 */
export function currentStoragePaths(capture: ProjectModelTransferCapture, directories: Map<string, string>,
  origins?: Map<string, StoragePathOrigin>): Map<string, Set<string>> {
  const paths = new Map([...directories.keys()].map((root) => [root, new Set<string>()]));
  const projectLocation = `项目「${projectArchiveDisplayLabel(capture.aggregate.project.name)}」`;
  const canvases = new Map(capture.aggregate.canvases.map((canvas) => [canvas.id, canvas]));
  const episodes = new Map(capture.aggregate.episodes.flatMap((episode) => [[episode.id, episode], [episode.canvasId, episode]] as const));
  const ownerLocation = (id: string) => {
    const canvas = canvases.get(id);
    const episode = episodes.get(id) ?? (canvas?.episodeId ? episodes.get(canvas.episodeId) : undefined);
    return `${projectLocation}${episode ? ` → 分集「${projectArchiveDisplayLabel(episode.name)}」` : ''}`
      + (canvas ? ` → 画布（ID：${projectArchiveDisplayLabel(canvas.id, '格式无效')}）` : '');
  };
  const add = (rootRef: string, path: string, location: string, fieldPath: string) => {
    paths.get(rootRef)?.add(path);
    const key = storagePathKey(rootRef, path);
    if (!origins?.has(key)) origins?.set(key, { location, fieldPath });
  };
  const primary = projectModelArchiveStorageContext(capture).primary;
  const sortedDirectories = [...directories.entries()]
    .map(([rootRef, dir]) => [rootRef, dir.replace(/\\/g, '/').replace(/\/$/, '')] as const)
    .sort((left, right) => right[1].length - left[1].length);
  const sourceKinds: Record<string, string> = { nodes: '节点', shotlistRows: '镜头', characters: '角色', scenes: '场景', props: '道具',
    referenceImages: '参考图', voiceClips: '音色', actions: '动作', media: '动作素材' };
  const walk = (value: unknown, rootRef: string, field = '', location = projectLocation, fieldPath = ''): void => {
    if (typeof value === 'string' && value) {
      let relative: string | undefined;
      if (pathFields.has(field)) relative = safeExchangePath(value);
      else if (['filePath', 'imageFilePath', 'directorCaptureFilePaths'].includes(field)) {
        const directory = directories.get(rootRef)?.replace(/\\/g, '/').replace(/\/$/, ''), absolute = value.replace(/\\/g, '/');
        if (directory && (/^[a-z]:\//i.test(directory) ? absolute.toLowerCase().startsWith(directory.toLowerCase() + '/') : absolute.startsWith(directory + '/'))) {
          relative = safeExchangePath(absolute.slice(directory.length + 1));
        }
      }
      if (relative) add(rootRef, relative, location, fieldPath);
      if (value.includes('@asset{')) {
        for (const match of value.matchAll(ASSET_MENTION_PATTERN)) {
          const parsed = parseProjectAssetMention(match[1], { encoded: true });
          if (parsed.kind === 'project') {
            const targetRoot = parsed.rootRef ?? primary;
            if (!directories.has(targetRoot)) throw new Error('当前素材引用的根不属于项目');
            add(targetRoot, safeExchangePath(parsed.relativePath), location, fieldPath);
          } else if (parsed.kind === 'local') {
            const absolute = parsed.path.replace(/\\/g, '/');
            for (const [dirRoot, directory] of sortedDirectories) {
              if (directory && (/^[a-z]:\//i.test(directory)
                ? absolute.toLowerCase().startsWith(directory.toLowerCase() + '/')
                : absolute.startsWith(directory + '/'))) {
                add(dirRoot, safeExchangePath(absolute.slice(directory.length + 1)), location, fieldPath);
                break;
              }
            }
          }
        }
      }
      return;
    }
    if (Array.isArray(value)) { value.forEach((item, index) => walk(item, rootRef, field, location, `${fieldPath}[${index}]`)); return; }
    if (!value || typeof value !== 'object') return;
    const row = value as Record<string, unknown>;
    if (origins && sourceKinds[field] && typeof row.id === 'string') {
      location = captureSourceLocation(location, sourceKinds[field], row);
      if (field === 'nodes') fieldPath = '';
    }
    const bound = typeof row.storageRootRef === 'string' ? row.storageRootRef : rootRef;
    if (!directories.has(bound)) throw new Error('当前素材引用的根不属于项目');
    const maskRoot = typeof row.mattingMaskStorageRootRef === 'string' ? row.mattingMaskStorageRootRef : bound;
    const annotationRoot = typeof row.annotationStorageRootRef === 'string' ? row.annotationStorageRootRef : bound;
    if (!directories.has(maskRoot) || !directories.has(annotationRoot)) throw new Error('当前素材引用的根不属于项目');
    for (const [key, item] of Object.entries(row)) {
      const targetRoot = key === 'mattingMaskRelativePath' ? maskRoot
        : key === 'annotationRelativePath' ? annotationRoot : bound;
      walk(item, targetRoot, key, location, fieldPath ? `${fieldPath}.${key}` : key);
    }
  };
  walk(capture.aggregate.content, primary); walk(capture.aggregate.project.defaultSettings, primary, '', projectLocation, 'defaultSettings');
  for (const content of capture.aggregate.episodeContents) walk(content, content.storageRootRef, '', ownerLocation(content.episodeId));
  for (const episode of capture.aggregate.episodes) walk(episode.settingsPolicy,
    capture.aggregate.episodeContents.find((item) => item.episodeId === episode.id)?.storageRootRef ?? primary,
    '', ownerLocation(episode.id), 'settingsPolicy');
  for (const canvas of capture.aggregate.canvases) walk(canvas, canvas.storageRootRef, '', ownerLocation(canvas.id));
  for (const editor of capture.editorRecords ?? []) walk(editor, primary, '', captureSourceLocation(ownerLocation(editor.projectId), '剪辑工程', editor as unknown as Record<string, unknown>));
  for (const editor of capture.retiredEditorRecords ?? []) walk(editor, primary, '', captureSourceLocation(ownerLocation(editor.projectId), '已退役剪辑工程', editor as unknown as Record<string, unknown>));
  for (const row of capture.history) if (row.kind === 'output') walk(row.value, primary, '', captureSourceLocation(ownerLocation(row.value.projectId), '输出历史', row.value));
  for (const [index, result] of (capture.nativeMediaResults ?? []).entries()) {
    const root = result.storageRootRef ?? capture.aggregate.project.storageRootRef;
    if (!paths.has(root)) throw new Error('已保留媒体产物的原生根不存在');
    add(root, safeExchangePath(result.relativePath), `${ownerLocation(result.canvasId)} → 已保留媒体产物（操作：${projectArchiveDisplayLabel(result.operationId, '格式无效')}）`, `nativeMediaResults[${index}].relativePath`);
  }
  for (const [index, result] of (capture.nativeEditorMediaArtifacts ?? []).entries()) add(capture.aggregate.project.storageRootRef,
    safeExchangePath(result.path), `${ownerLocation(result.canvasId)} → 已保留剪辑产物（操作：${projectArchiveDisplayLabel(result.operationId, '格式无效')}）`, `nativeEditorMediaArtifacts[${index}].path`);
  for (const asset of capture.assetMetadata ?? []) {
    if (!paths.has(asset.rootRef)) throw new Error('素材元数据根不属于项目');
    const location = captureSourceLocation(ownerLocation(asset.ownerId), '素材', { id: asset.assetId, name: safeExchangePath(asset.path).split('/').at(-1) });
    add(asset.rootRef, safeExchangePath(asset.path), location, 'assetMetadata.path');
    for (const [imageIndex, image] of (asset.images ?? []).entries()) for (const [referenceIndex, reference] of image.references.entries()) {
      add(asset.rootRef, safeExchangePath(reference.relativePath), `${location} → 图片信息[${imageIndex}]`,
        `assetMetadata.images[${imageIndex}].references[${referenceIndex}].relativePath`);
    }
  }
  return paths;
}

/**
 * 新库的只读导出文件端口。所有项目根均由原生已绑定身份解析，不能把 Renderer 拼出的路径作为授权。
 * 这里只提供文件步骤；调用者仍需事务捕获、变更版本 CAS、journal 和原生发布回执。
 */
export function createBoundProjectModelArchiveExportPort(projectId: string, destination: string | ProjectArchiveDestination, missingFiles?: readonly NativeMissingAssetProof[], currentFilesOnly = false,
  frozenPaths?: FrozenArchivePaths):
  Pick<ProjectModelArchivePort, 'inspectAssets' | 'pack' | 'verifyExportPublication' | 'recoverExportPublication'> {
  if (!/^p2-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(projectId)) {
    throw new Error('新项目身份无效');
  }
  const rootFolder = `project-${projectId}`;
  const directory = async (relative: string): Promise<string> => {
    if (relative === rootFolder) return invoke<string>('resolve_native_project_media_root', { projectId });
    const prefix = `${rootFolder}/roots/`;
    const rootRef = relative.startsWith(prefix) ? relative.slice(prefix.length) : '';
    if (!/^r2-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(rootRef)) {
      throw new Error('素材根不属于该新项目');
    }
    return invoke<string>('resolve_native_project_media_subroot', { projectId, rootRef, create: false });
  };
  const { outputPath, overwriteToken } = typeof destination === 'string' ? { outputPath: destination } : destination;
  const port = createArchiveFilePort(directory, { outputPath, overwriteToken, nativeRootFolder: rootFolder, nativeProjectId: projectId,
    ...(missingFiles?.length ? { missingFiles: structuredClone(missingFiles) as NativeMissingAssetProof[] } : {}),
    ...(frozenPaths?.length ? { frozenPaths: structuredClone(frozenPaths) } : {}), currentFilesOnly });
  return { inspectAssets: port.inspectAssets, pack: port.pack, verifyExportPublication: port.verifyExportPublication,
    recoverExportPublication: port.recoverExportPublication };
}

/** 新副本只发布到原生绑定的项目根和该操作的隔离来源目录。 */
export function createBoundProjectModelArchiveImportPort(projectId: string, incomingFolder: string, importTransfer?: NativeProjectImportTransfer):
  Pick<ProjectModelArchivePort, 'captureImportSource' | 'publishMedia' | 'verifyMediaPublication'> {
  if (!/^p2-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(projectId)
    || !(/^native-import-[a-f0-9-]{36}$/.test(incomingFolder)
      || /^native-update-[a-f0-9-]{36}$/.test(projectArchiveAssetSuffix(incomingFolder) ?? ''))) throw new Error('新项目导入身份无效');
  const rootFolder = `project-${projectId}`;
  const directory = async (relative: string, create = false): Promise<string> => {
    if (relative === incomingFolder) {
      const base = await files.getBaseDir(); if (!base) throw new Error('导入来源目录不可用');
      return files.joinPath(base, incomingFolder);
    }
    if (relative !== safeExchangePath(relative)) throw new Error('素材目录无效');
    const parts = relative.split('/');
    if (parts[0] !== rootFolder) throw new Error('素材目录不属于该新项目');
    let root = await invoke<string>('resolve_native_project_media_root', { projectId });
    let index = 1;
    if (parts[1] === 'roots') {
      const rootRef = parts[2];
      if (!/^r2-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(rootRef)) throw new Error('素材根无效');
      try { root = await invoke<string>('resolve_native_project_media_subroot', { projectId, rootRef, create: false }); }
      catch (error) {
        if (!create) throw error;
        root = await invoke<string>('resolve_native_project_media_subroot', { projectId, rootRef, create: true });
      }
      index = 3;
    }
    if (parts.length === index) return root;
    if (parts.length !== index + 2 || !isProjectArchiveAssetsDirectory(parts[index]) || !/^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(parts[index + 1])) {
      throw new Error('素材发布目录无效');
    }
    return files.joinPath(root, parts[index], parts[index + 1]);
  };
  const port = createArchiveFilePort(directory, { incomingFolder, nativeRootFolder: rootFolder, nativeProjectId: projectId, importTransfer });
  return { captureImportSource: port.captureImportSource, publishMedia: port.publishMedia, verifyMediaPublication: port.verifyMediaPublication };
}

function createArchiveFilePort(directory: (relative: string, create?: boolean) => Promise<string>,
  options: { incomingFolder?: string; outputPath?: string; overwriteToken?: string; nativeRootFolder: string; nativeProjectId: string;
    missingFiles?: readonly NativeMissingAssetProof[]; currentFilesOnly?: boolean; frozenPaths?: FrozenArchivePaths; importTransfer?: NativeProjectImportTransfer }): ProjectModelArchivePort {
  function assertBoundCapture(capture: ProjectModelTransferCapture): void {
    const project = capture.aggregate.project;
    if (project.id !== options.nativeProjectId || project.dataFolder !== options.nativeRootFolder
      || !project.storageBindings.some((root) => root.rootRef === project.storageRootRef)
      || project.storageBindings.some((root) => root.folderName !== (root.rootRef === project.storageRootRef
        ? options.nativeRootFolder : `${options.nativeRootFolder}/roots/${root.rootRef}`))) {
      throw new Error('素材根不属于该新项目');
    }
  }
  async function verifyMedia(operation: ProjectModelTransferImportJournal, reference: string): Promise<void> {
    if (reference !== `media_v1_${operation.operationId}`) throw new Error('媒体发布回执不属于原导入操作');
    const head = headFiles(operation.exchange);
    const bindingsById = new Map(head.exchange.fileBindings.map((binding) => [binding.id, binding] as const));
    const mediaById = new Map(head.snapshot.media.map((item) => [item.id, item] as const));
    const filesByRoot = new Map<string, typeof head.files>();
    for (const file of head.files) {
      const group = filesByRoot.get(file.rootRef) ?? [];
      group.push(file);
      filesByRoot.set(file.rootRef, group);
    }
    for (const root of operation.next.project.storageBindings) {
      const logicalRoot = operation.idMap.find((item) => item.kind === 'storage-root' && item.localId === root.rootRef)?.sourceId;
      const files = logicalRoot ? filesByRoot.get(logicalRoot) : undefined;
      if (!files?.length) continue;
      const required = files.map((file) => {
        const binding = bindingsById.get(file.id);
        const descriptor = mediaById.get(file.mediaId);
        if (!binding || binding.rootRef !== file.rootRef || binding.relativePath !== file.relativePath || !descriptor) {
          throw new Error('已发布媒体缺少冻结的文件绑定');
        }
        return { path: safeExchangePath(binding.localRelativePath), bytes: descriptor.bytes, sha256: descriptor.sha256 };
      });
      const actual = await invoke<ArchiveAssetDigest[]>('inspect_project_archive_assets', {
        assetsDir: await directory(root.folderName), selectedPaths: required.map((item) => item.path),
      });
      if (!matchesAssetInventory(required, actual)) throw new Error('已发布媒体不完整或摘要变化，未提交项目');
    }
  }
  const port: ProjectModelArchivePort = {
    async captureImportSource(source) {
      const mediaById = new Map(source.snapshot.media.map((item) => [item.id, item] as const));
      const archivePathByMediaId = new Map(source.payload.exchange.files.map((item) => [item.mediaId, item.archivePath] as const));
      const sourceFiles = source.files.map((file) => {
        const descriptor = mediaById.get(file.mediaId);
        const archivePath = archivePathByMediaId.get(file.mediaId);
        if (!descriptor || !archivePath?.startsWith('assets/')) throw new Error('原包缺少素材条目');
        return { id: file.id, rootRef: file.rootRef, relativePath: file.relativePath, archivePath, bytes: descriptor.bytes, sha256: descriptor.sha256 };
      });
      if (!sourceFiles.length) return { sourceFiles };
      if (!options.incomingFolder) throw new Error('没有可恢复的隔离解包目录');
      const sourceRef = safeExchangePath(options.incomingFolder), assetsDir = await directory(sourceRef);
      const expected = [...new Map(sourceFiles.map((item) => [item.archivePath, {
        path: safeExchangePath(item.archivePath.slice(7)), bytes: item.bytes, sha256: item.sha256,
      }])).values()];
      const actual = await invoke<ArchiveAssetDigest[]>('inspect_project_archive_assets', { assetsDir, selectedPaths: expected.map((item) => item.path) });
      if (!matchesAssetInventory(expected, actual)) throw new Error('隔离来源素材不完整或摘要变化');
      return { sourceRef, sourceFiles };
    },
    async inspectAssets(capture, previewAssets = []) {
      assertBoundCapture(capture);
      const result: ProjectModelArchiveAsset[] = [];
      const directories = new Map<string, string>();
      const activeRoots = projectModelArchiveStorageContext(capture).roots;
      if (options.currentFilesOnly) {
        const primary = await directory(capture.aggregate.project.dataFolder);
        for (const root of activeRoots) directories.set(root.rootRef, root.rootRef === capture.aggregate.project.storageRootRef ? primary
          : `${primary.replace(/[\\/]+$/, '')}/roots/${root.rootRef}`);
      } else for (const root of activeRoots) directories.set(root.rootRef, await directory(root.folderName));
      const origins = new Map<string, StoragePathOrigin>();
      const current = currentStoragePaths(capture, directories, origins);
      const accepted = await acceptedSharedSyncAssets(options.nativeProjectId);
      const primary = capture.aggregate.project.storageRootRef;
      const primaryPaths = current.get(primary);
      const chatBindings = nativeChatImagePaths(primary, capture.exchange);
      const chatPaths = new Map<string, Set<string>>([[primary, new Set()]]);
      if (capture.includesHistory) for (const row of capture.history) {
        if (row.kind !== 'message' || typeof row.value.content !== 'string') continue;
        for (const { fileName } of parseChatImageReferences(row.value.content)) chatPaths.get(primary)!.add(chatBindings.get(fileName) ?? fileName);
        const card = readNativeArchiveChatMedia(row.value);
        if (card && directories.has(card.storageRootRef)) {
          const paths = chatPaths.get(card.storageRootRef) ?? new Set<string>();
          paths.add(card.relativePath);
          chatPaths.set(card.storageRootRef, paths);
        }
      }
      if (accepted.length && !primaryPaths) throw new Error('已接受共享素材的项目根不存在');
      for (const asset of accepted) {
        primaryPaths?.add(asset.path);
        const key = storagePathKey(primary, asset.path);
        if (!origins.has(key)) origins.set(key, { location: '当前已接受的共享素材', fieldPath: 'sharedAssetSync.acceptedRevision' });
      }
      for (const result of capture.nativeEditorMediaArtifacts ?? []) {
        const root = capture.aggregate.project.storageRootRef;
        const paths = current.get(root) ?? new Set<string>();
        paths.add(safeExchangePath(result.path)); current.set(root, paths);
      }
      for (const asset of capture.assetMetadata ?? []) {
        if (!directories.has(asset.rootRef)) throw new Error('素材元数据的原生根不存在');
        const paths = current.get(asset.rootRef) ?? new Set<string>();
        paths.add(safeExchangePath(asset.path));
        for (const image of asset.images ?? []) for (const reference of image.references) paths.add(safeExchangePath(reference.relativePath));
        current.set(asset.rootRef, paths);
      }
      const projected = new Map<string, Map<string, ProjectModelArchiveAsset>>();
      for (const asset of previewAssets) {
        const suffix = projectArchiveAssetSuffix(asset.path) ?? '';
        const global = asset.rootRef === primary && /^global-[a-f0-9-]{36}\/global-[a-f0-9]{64}\.[a-z0-9]{1,16}$/.test(suffix);
        const reference = /^asset-refs-[a-f0-9-]{36}\/ref-([a-f0-9]{64})\.[a-z0-9]{1,8}$/.exec(suffix)?.[1];
        if (!directories.has(asset.rootRef) || !current.get(asset.rootRef)?.has(asset.path)
          || !global && reference !== asset.sha256
          || !Number.isSafeInteger(asset.bytes) || asset.bytes < 0 || !/^[a-f0-9]{64}$/.test(asset.sha256)) {
          throw new Error('无效的归档素材投影证据');
        }
        const scoped = projected.get(asset.rootRef) ?? new Map<string, ProjectModelArchiveAsset>();
        const previous = scoped.get(asset.path);
        if (previous && !sameAsset(previous, asset)) throw new Error('归档素材投影映射冲突');
        scoped.set(asset.path, { rootRef: asset.rootRef, path: asset.path, bytes: asset.bytes, sha256: asset.sha256 });
        projected.set(asset.rootRef, scoped);
      }
      const head = capture.exchange ? headFiles(capture.exchange) : null;
      for (const proof of options.missingFiles ?? []) {
        // 冻结图片参考图可能已由原P迁到F；此投影不再读取P，原证明仍由expected的独立核验约束。
        if (options.currentFilesOnly && !current.get(proof.rootRef)?.has(proof.path)) continue;
        const logical = capture.exchange?.identities.filter((identity) => identity.kind === 'storage-root' && identity.localId === proof.rootRef && identity.sourceId === proof.logicalRoot) ?? [];
        const bound = capture.exchange?.fileBindings.filter((binding) => binding.id === proof.fileId && binding.rootRef === proof.logicalRoot
          && binding.relativePath === proof.logicalPath && binding.localRelativePath === proof.path) ?? [];
        const file = head?.files.find((entry) => entry.id === proof.fileId && entry.rootRef === proof.logicalRoot && entry.relativePath === proof.logicalPath);
        const media = head?.snapshot.media.find((entry) => entry.id === file?.mediaId);
        if (logical.length !== 1 || bound.length !== 1 || !media || media.bytes !== proof.bytes || media.sha256 !== proof.sha256) throw new Error('缺失备份来源与当前冻结文件身份不一致');
      }
      for (const file of head?.files ?? []) {
        const rootId = capture.exchange?.identities.find((item) => item.kind === 'storage-root' && item.sourceId === file.rootRef)?.localId;
        if (!rootId || !directories.has(rootId)) throw new Error('旧版本附件所在素材根缺失，无法安全导出');
      }
      for (const root of activeRoots) {
        let assetsDir = directories.get(root.rootRef)!;
        const frozenManuscripts = (options.frozenPaths ?? [])
          .filter((item) => item.rootRef === root.rootRef && isNativeEpisodeScriptVersionPath(item.path)).map((item) => safeExchangePath(item.path));
        if (options.currentFilesOnly && !current.get(root.rootRef)?.size && !frozenManuscripts.length && !await exists(assetsDir)) continue;
        if (options.currentFilesOnly) assetsDir = await directory(root.folderName);
        const logicalRoot = capture.exchange?.identities.find((item) => item.kind === 'storage-root' && item.localId === root.rootRef)?.sourceId;
        const required = (head?.files ?? []).filter((item) => item.rootRef === logicalRoot).map((file) => {
          const binding = capture.exchange?.fileBindings.find((item) => item.id === file.id && item.rootRef === file.rootRef && item.relativePath === file.relativePath);
          if (!binding) throw new Error('旧版本附件缺少路径绑定，无法安全导出');
          const path = safeExchangePath(binding.localRelativePath), key = storagePathKey(root.rootRef, path);
          if (!origins.has(key)) origins.set(key, { location: `项目「${projectArchiveDisplayLabel(capture.aggregate.project.name)}」 → 旧版本附件（文件 ID：${projectArchiveDisplayLabel(file.id, '格式无效')}）`,
            fieldPath: 'exchange.fileBindings.localRelativePath' });
          return path;
        }).filter((path) => {
          if (current.get(root.rootRef)?.has(path)) return true;
          // 应用生成的旧稿只由当前引用或原操作冻结清单收录，不能逐次继承进新 head。
          if (isNativeEpisodeScriptVersionPath(path)) return false;
          // 已失效的只读聊天附件保留原消息；已有冻结归档继续要求相同文件。
          if (chatPaths.get(root.rootRef)?.has(path)
            && !options.frozenPaths?.some((item) => item.rootRef === root.rootRef && item.path === path)) return false;
          // 旧版 head 曾自动收录共享缓存，单独的文件绑定不能证明它仍在使用。
          if (options.currentFilesOnly || sharedSyncPath.test(path)) return false;
          // 已脱离引用的全局/参考图/缺失备份冻结副本不再进入新包；续办操作仍按原冻结清单核对。
          if (frozenImportCopyPath.test(projectArchiveAssetSuffix(path) ?? '')
            && !options.frozenPaths?.some((item) => item.rootRef === root.rootRef && item.path === path)) return false;
          const [folder, fileName, nested] = path.split('/');
          // 工作台资料只靠磁盘列表发现，回收后的旧 head 附件无需重新出现。冻结的原操作仍核验原件。
          return !(root.rootRef === primary && folder === OUTLINE_DOCUMENT_DIRECTORY
            && nested === undefined && isOutlineDocumentFileName(fileName)
            && !options.frozenPaths?.some((item) => item.rootRef === root.rootRef && item.path === path));
        });
        if (!(await exists(assetsDir))) {
          if (required.length || frozenManuscripts.length || current.get(root.rootRef)?.size) throw new Error('项目引用的素材根缺失，无法安全导出');
          continue;
        }
        const referencePaths = [...new Set([...required, ...(current.get(root.rootRef) ?? []), ...frozenManuscripts])];
        const virtual = projected.get(root.rootRef);
        const nativeReferences = referencePaths.filter((path) => !virtual?.has(path)
          && !(sharedSyncPath.test(path) && !sharedSyncMediaPath.test(path))
          && !(options.missingFiles ?? []).some((proof) => proof.rootRef === root.rootRef && proof.path === path));
        // 合成路径无需本机存在，但扫描应发现同名实物，避免遮盖原项目的文件。
        const includeImportPaths = [...new Set([...nativeReferences, ...(virtual?.keys() ?? []), ...(chatPaths.get(root.rootRef) ?? [])]
          .filter(isReferenceOnlyProjectAssetPath))];
        const sharedReferences = new Set(nativeReferences.filter((path) => sharedSyncMediaPath.test(path)));
        const assets = await invoke<Array<ArchiveAssetDigest & { aliases?: string[] }>>('inspect_project_archive_assets', {
          assetsDir, includeImportPaths, resolveImportAliases: true, referencePaths: nativeReferences,
          excludeUnreferencedSharedSync: true,
        });
        // 新项目的第二个根可位于 primary/roots 下，不能再按 primary 根捕获一次。
        const nestedRoots = capture.aggregate.project.storageBindings.filter((item) => item.folderName.startsWith(`${root.folderName}/`))
          .map((item) => item.folderName.slice(root.folderName.length + 1) + '/');
        const retained: Array<ArchiveAssetDigest & { aliases?: string[]; backupSourceRelativePath?: string }> = assets.filter((asset) => !isProjectStoreMetaPath(asset.path)
          && !(root.folderName === options.nativeRootFolder
          && (asset.path.toLowerCase() === '.ai-canvas-native-project.json' || asset.path.toLowerCase().startsWith('roots/')))
          && !nestedRoots.some((prefix) => asset.path.startsWith(prefix))
          && !(sharedSyncPath.test(asset.path)
            && !sharedReferences.has(asset.path) && !asset.aliases?.some((path) => sharedReferences.has(path)))
          && !(options.missingFiles ?? []).some((proof) => proof.rootRef === root.rootRef && proof.copyPath === asset.path));
        // 仅续接旧操作时按其冻结清单逐项核验；不为新归档重新枚举缓存。
        const frozenSharedPaths = (options.frozenPaths ?? []).filter((item) => item.rootRef === root.rootRef && sharedSyncPath.test(item.path)
          && !retained.some((asset) => asset.path === item.path || asset.aliases?.includes(item.path))).map((item) => item.path);
        if (frozenSharedPaths.length) retained.push(...await invoke<ArchiveAssetDigest[]>('inspect_project_archive_assets', {
          assetsDir, selectedPaths: frozenSharedPaths,
        }));
        for (const proof of options.missingFiles ?? []) if (proof.rootRef === root.rootRef && referencePaths.includes(proof.path)) {
          if (retained.some((asset) => asset.path === proof.path || asset.aliases?.includes(proof.path))) throw new Error('原缺失文件重新出现，请重新核对备份');
          safeExchangePath(proof.path); safeExchangePath(proof.copyPath);
          if (!/^missing-backup-[a-f0-9-]{36}\/copy-[a-f0-9]{64}\.[a-z0-9]{1,16}$/.test(projectArchiveAssetSuffix(proof.copyPath) ?? '')) {
            throw new Error('缺失备份来源不是受控副本');
          }
          await assertNativeFileMissing(`${assetsDir.replace(/[\\/]+$/, '')}/${proof.path}`);
          const copied = await invoke<ArchiveAssetDigest[]>('inspect_project_archive_assets', { assetsDir, selectedPaths: [proof.copyPath] });
          if (copied.length !== 1 || copied[0].path !== proof.copyPath || copied[0].bytes !== proof.bytes || copied[0].sha256 !== proof.sha256) throw new Error('缺失文件的备份来源已变化');
          retained.push({ path: proof.path, bytes: proof.bytes, sha256: proof.sha256, backupSourceRelativePath: proof.copyPath });
        }
        const retainedPaths = byArchivePath(retained);
        for (const path of referencePaths) if (!virtual?.has(path) && !retainedPaths.has(path)) {
          const origin = origins.get(storagePathKey(root.rootRef, path));
          const location = `${origin?.location ?? `项目「${projectArchiveDisplayLabel(capture.aggregate.project.name)}」`}（素材根：${projectArchiveDisplayLabel(root.rootRef, '已绑定根')}）`;
          throw new Error(missingProjectAssetMessage(path, location, origin?.fieldPath, '项目引用的素材缺失，无法安全导出'));
        }
        if (root.rootRef === primary) for (const expected of accepted) {
          const found = retainedPaths.get(expected.path);
          if (!found || !sameAsset(expected, found)) throw new Error('当前已接受的共享素材内容已变化，未归档');
        }
        result.push(...retained
          .map((asset) => ({ path: asset.path, bytes: asset.bytes, sha256: asset.sha256, rootRef: root.rootRef, aliases: asset.aliases,
            ...(asset.backupSourceRelativePath ? { backupSourceRelativePath: asset.backupSourceRelativePath } : {}),
            localAbsolutePath: `${assetsDir.replace(/\\/g, '/').replace(/\/$/, '')}/${asset.backupSourceRelativePath ?? asset.path}` })));
        if (virtual) {
          if (retained.some((asset) => virtual.has(asset.path) || asset.aliases?.some((path) => virtual.has(path)))) {
            throw new Error('归档素材投影位置已被占用');
          }
          result.push(...virtual.values());
        }
      }
      if (!configValuesEqual(accepted, await acceptedSharedSyncAssets(options.nativeProjectId))) {
        throw new Error('归档扫描期间已接受的共享素材发生变化，请重试');
      }
      const byPath = new Map(result.flatMap((asset) => [asset.path, ...(asset.aliases ?? [])]
        .map((path) => [storagePathKey(asset.rootRef, path), asset] as const)));
      for (const file of capture.nativeMediaResults ?? []) {
        const named = file.category === 'image' ? isNativePlacedImagePath(file.relativePath)
          : file.category === 'video' && isNativeNamedVideoPath(file.relativePath);
        if (!named || file.sha256 === undefined) continue;
        const rootRef = file.storageRootRef ?? primary;
        const asset = byPath.get(storagePathKey(rootRef, file.relativePath));
        if (!asset || asset.sha256 !== file.sha256 || file.bytes !== asset.bytes) throw new Error('原生根目录媒体的字节已变化，未归档');
      }
      for (const canvas of capture.aggregate.canvases) for (const node of canvas.nodes) {
        const data = (node as { data?: { nativeRootImage?: unknown; nativeRootVideo?: unknown; relativePath?: unknown; storageRootRef?: unknown } } | null)?.data;
        if (!data || data.nativeRootVideo === undefined && data.nativeRootImage === undefined) continue;
        const rootRef = typeof data.storageRootRef === 'string' ? data.storageRootRef : canvas.storageRootRef;
        const asset = typeof data.relativePath === 'string' && byPath.get(storagePathKey(rootRef, data.relativePath));
        for (const value of [data.nativeRootImage, data.nativeRootVideo]) {
          if (value === undefined) continue;
          const proof = readNativeRootMediaProof(value);
          if (!proof || !asset || asset.sha256 !== proof.sha256 || asset.bytes !== proof.bytes) throw new Error('画布引用的原生媒体身份已变化，未归档');
        }
      }
      return result;
    },
    async publishMedia(operation, _source) {
      const publicationPrefix = await projectModelArchiveMediaPrefix(operation.operationId);
      const prefix = `${publicationPrefix}-root-`;
      const sourceRoots: SourceRoot[] = [];
      if (operation.sourceRef) sourceRoots.push({ rootRef: 'incoming', directory: await directory(operation.sourceRef) });
      const previousRoots = new Map<string, string>();
      for (const [index, root] of (operation.expected?.aggregate.project.storageBindings ?? []).entries()) {
        const rootRef = `local-${index}`;
        previousRoots.set(root.rootRef, rootRef);
        sourceRoots.push({ rootRef, directory: await directory(root.folderName) });
      }
      const logicalRoots = new Map(operation.idMap.filter((item) => item.kind === 'storage-root')
        .map((item) => [item.localId, item.sourceId] as const));
      const bindingsByPath = new Map(operation.exchange?.fileBindings
        .map((item) => [storagePathKey(item.rootRef, item.localRelativePath), item] as const));
      const sourceFilesById = new Map(operation.sourceFiles?.map((item) => [item.id, item] as const));
      const previousBindingsById = new Map(operation.expected?.exchange?.fileBindings.map((item) => [item.id, item] as const));
      const groups = new Map<string, { rootRef: string; parent: string; assets: NativeAsset[] }>();
      for (const asset of operation.media) {
        const logicalRoot = logicalRoots.get(asset.rootRef);
        const binding = logicalRoot && bindingsByPath.get(storagePathKey(logicalRoot, asset.relativePath));
        if (!binding) throw new Error('媒体发布清单没有冻结的本机路径绑定');
        if (!projectArchiveAssetSuffix(asset.relativePath)?.startsWith(prefix)) throw new Error('媒体目的路径不属于原导入操作');
        const [parent, childOperationId, ...relative] = safeExchangePath(asset.relativePath).split('/');
        if (!/^\d+$/.test(childOperationId.slice(prefix.length)) || !relative.length) throw new Error('媒体子操作身份无效');
        const destinationPath = relative.join('/');
        const file = sourceFilesById.get(binding.id);
        let native: NativeAsset;
        if (file && file.rootRef === logicalRoot && file.relativePath === binding.relativePath && sameAsset(asset, file)) {
          if (!operation.sourceRef) throw new Error('原操作没有冻结的隔离解包目录');
          native = { bytes: asset.bytes, sha256: asset.sha256, path: safeExchangePath(file.archivePath.slice(7)), sourceRootRef: 'incoming', destinationPath };
        } else {
          const previousRoot = previousRoots.get(asset.rootRef);
          const previousBinding = previousBindingsById.get(binding.id);
          if (!previousRoot || !previousBinding || previousBinding.rootRef !== binding.rootRef) throw new Error('合并素材没有可证明的原来源');
          native = { bytes: asset.bytes, sha256: asset.sha256, path: safeExchangePath(previousBinding.localRelativePath),
            sourceRootRef: previousRoot, destinationPath };
        }
        const group = groups.get(childOperationId) ?? { rootRef: asset.rootRef, parent, assets: [] };
        if (group.rootRef !== asset.rootRef || group.parent !== parent) throw new Error('同一媒体子操作不能跨素材目录');
        group.assets.push(native); groups.set(childOperationId, group);
      }
      if (new Set([...groups.values()].map((group) => group.parent)).size > 1) {
        throw new Error('同一媒体操作不能跨归档发布目录');
      }
      for (const [operationId, group] of groups) {
        options.importTransfer?.signal?.throwIfAborted();
        const root = operation.next.project.storageBindings.find((item) => item.rootRef === group.rootRef);
        if (!root) throw new Error('媒体发布根不属于目标项目');
        const projectDir = await directory(root.folderName, true);
        const finalDir = await directory(`${root.folderName}/${group.parent}/${operationId}`);
        if (await exists(finalDir)) {
          // 响应丢失后只核对同一 child 目录，缺项或不同字节均停止，绝不覆盖。
          const expected = group.assets.map((item) => ({ path: item.destinationPath!, bytes: item.bytes, sha256: item.sha256 }));
          const actual = await invoke<ArchiveAssetDigest[]>('inspect_project_archive_assets', {
            assetsDir: finalDir, selectedPaths: expected.map((item) => item.path),
          });
          if (!matchesAssetInventory(expected, actual)) throw new Error('原媒体子操作已存在但无法核实，未重发');
        } else {
          if (group.parent !== PROJECT_ARCHIVE_ASSETS_DIRECTORY) throw new Error('旧操作的归档素材尚未发布，请重新预览后继续');
          const needed = new Set(group.assets.map((item) => item.sourceRootRef));
          const selectedRoots = sourceRoots.filter((item) => needed.has(item.rootRef));
          if (selectedRoots.length !== needed.size) throw new Error('原媒体来源根缺失，未重发');
          await publishNativeProjectImportAssets({ stagingDir: selectedRoots[0]?.directory ?? projectDir,
            projectDir, operationId, sourceRoots: selectedRoots, assets: group.assets }, options.importTransfer);
        }
      }
      const reference = `media_v1_${operation.operationId}`;
      options.importTransfer?.signal?.throwIfAborted();
      await verifyMedia(operation, reference);
      return reference;
    },
    verifyMediaPublication: verifyMedia,
    async pack(operation, entries, capture, logicalFiles, assets) {
      assertBoundCapture(capture);
      if (!options.outputPath) throw new Error('请先明确选择本次归档输出文件');
      const sourceRoots: SourceRoot[] = [];
      for (const [index, root] of capture.aggregate.project.storageBindings.entries()) {
        const logical = operation.exchange.identities.find((mapping) => mapping.kind === 'storage-root' && mapping.localId === root.rootRef)?.sourceId;
        if (logicalFiles.some((file) => file.rootRef === logical)) sourceRoots.push({ rootRef: `root-${index}`, directory: await directory(root.folderName, true) });
      }
      const resolveSource = archiveSourceIndex(operation.exchange, assets);
      const archivePaths = new Map([...operation.exchange.bundle.files].reverse().map((file) => [file.mediaId, file.archivePath]));
      const rootIndexes = new Map(capture.aggregate.project.storageBindings.map((root, i) => [root.rootRef, i] as const).reverse());
      const expectedAssets: NativeAsset[] = [];
      const media = new Set<string>();
      for (const file of logicalFiles) {
        if (media.has(file.mediaId)) continue; media.add(file.mediaId);
        const asset = resolveSource(file);
        if (!asset) throw new Error('导出素材捕获不完整');
        const rootIndex = rootIndexes.get(asset.rootRef) ?? -1;
        const archivePath = archivePaths.get(file.mediaId);
        if (rootIndex < 0 || !archivePath?.startsWith('assets/')) throw new Error('导出素材缺少原包路径或本机来源根');
        expectedAssets.push({ path: archivePath.slice(7), bytes: asset.bytes, sha256: asset.sha256,
          sourceRootRef: `root-${rootIndex}`, sourceRelativePath: asset.backupSourceRelativePath ?? asset.path });
      }
      const assetsDir = sourceRoots[0]?.directory ?? await directory(capture.aggregate.project.dataFolder, true);
      const aliasChecks = assets.filter((asset) => asset.aliases?.length).map((asset) => {
        const index = rootIndexes.get(asset.rootRef) ?? -1;
        if (index < 0) throw new Error('素材别名来源根缺失');
        return { rootRef: `root-${index}`, path: asset.path, aliases: asset.aliases, bytes: asset.bytes, sha256: asset.sha256 };
      });
      const result = await invoke<{ operationId?: string; publicationRef?: string; archiveSha256?: string; archiveBytes?: number }>('pack_project_archive', {
        operationId: operation.operationId, entries, assetsDir, sourceRoots, outputPath: options.outputPath, expectedAssets, aliasChecks,
        ...(options.overwriteToken ? { overwriteToken: options.overwriteToken } : {}),
      });
      if (result.operationId !== operation.operationId || !result.publicationRef || !result.archiveSha256) throw new Error('原归档发布回执未知，未登记交接，禁止自动重发');
      return { outputRef: result.publicationRef, packageDigest: result.archiveSha256, archiveBytes: result.archiveBytes };
    },
    async verifyExportPublication(operation, receipt) {
      const result = await invoke<{ status: string; publicationRef?: string; archiveSha256?: string }>('verify_project_archive_publication', {
        operationId: operation.operationId, publicationRef: receipt.outputRef,
      });
      if (result.status !== 'published' || result.publicationRef !== receipt.outputRef || result.archiveSha256 !== receipt.packageDigest) throw new Error('原输出文件无法核实，未登记发布');
    },
    async recoverExportPublication(operation) {
      const result = await invoke<{ status: string; publicationRef?: string; archiveSha256?: string }>('verify_project_archive_publication', {
        operationId: operation.operationId, publicationRef: operation.outputRef,
      });
      if (result.status !== 'published' || !result.publicationRef || !result.archiveSha256) throw new Error('原发布结果仍待核对，不重新打包或覆盖');
      return { outputRef: result.publicationRef, packageDigest: result.archiveSha256 };
    },
  };
  return port;
}
