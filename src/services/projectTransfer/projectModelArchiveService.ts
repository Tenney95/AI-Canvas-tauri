/** 新项目归档的读取、内容转换和导出快照构造。 */
import { readArchiveInBackground } from './archiveReadClient';
import { PROJECT_ARCHIVE_ASSETS_DIRECTORY } from '../../utils/projectArchivePaths';
import type { ProjectExchangeMedia, ProjectExchangeObject, ProjectExchangeState } from '../../types/projectExchange';
import type { ProjectArchiveBusinessV4, ProjectArchiveChatMediaV4, ProjectArchivePayloadV4, ProjectArchiveHistoryV4, ValidatedProjectArchiveV4,
  ProjectExchangeSnapshotV2, ProjectArchiveFileV4 } from '../../types/projectArchiveV4';
import type { ProjectModelTransferAggregate, ProjectModelTransferCapture, ProjectModelTransferExchange,
  ProjectModelTransferIdMapEntry, ProjectModelTransferImportJournal, ProjectModelTransferExportJournal,
  ProjectModelTransferHistoryRow } from '../../types/projectModelTransfer';
import type { ProjectArchiveTextEntry } from './projectArchiveSerialization';
import type { ArchiveAssetDigest } from './projectExchangeDomain';
import { safeExchangePath, remapStoryGraphBindings } from './projectExchangeDomain';
import { captureProjectSnapshot } from './projectMergeWorkerClient';
import { readProjectArchiveContents } from './projectImportService';
import { portableArchiveChat, sanitizeLegacyArchiveProject } from './projectArchiveValidation';
import { buildProjectExchangeBundleV2, createProjectExchangeRevisionV2, parseProjectExchangeBundleV2 } from './projectExchangeV2Format';
import { adaptSnapshotV1ToV2, deriveLegacyExchangeIdentity } from './projectExchangeV2Domain';
import { buildProjectExchangeSnapshotV2, projectArchivePayloadFromSnapshotV2,
  readProjectArchiveV4Files, serializeProjectArchiveV4 } from './projectArchiveV4';
import { sha256BytesHex } from '../mediaDataUrl';
import { buildProjectFolderName } from '../fileService';
import { NATIVE_PROJECT_UUID_PATTERN as nativeUuid, type ProjectContent, type EpisodeContent } from '../../types/project';
import type { StoryGraph } from '../../types/storyGraph';
import type { AudioOutputFormat } from '../../types/aiTypes';
import { storyGraphCanonicalSnapshot } from '../storyGraphService';
import { captureArchiveVideoEditorProjects } from '../videoEditorArchive';
import { captureArchiveAssetMetadata, indexArchiveItemsBy } from './projectArchiveAssetMetadata';
import { archiveHistoryLocalId, archiveHistoryOriginRoot, captureArchiveOutputHistory, legacyArchiveHistoryOrigin, materializeArchiveOutputHistory } from './projectOutputHistoryArchive';
import { bindNativeArchiveChatMedia, isArchiveChatAudioPurpose, readNativeArchiveChatMedia } from './projectArchiveChatMedia';
import { normalizeCanvasArchiveShotRows } from '../../utils/projectArchiveShotRows';
import {
  ASSET_MENTION_PATTERN,
  formatMissingAssetMentionToken,
  formatProjectAssetMentionToken,
  parseProjectAssetMention,
  rewriteAssetMentions,
} from '../../utils/projectAssetMention';

export interface ProjectModelArchiveAsset extends ArchiveAssetDigest {
  rootRef: string;
  /** 仅当前受信文件端口的内存证据，不能进入portable正文、exchange或journal。 */
  localAbsolutePath?: string;
  /** 原生逐项确认指向同一文件的其他相对路径，仅用于本次捕获。 */
  aliases?: string[];
  /** 仅本次备份读回的实际来源；逻辑path保留原缺失状态，不是文件别名。 */
  backupSourceRelativePath?: string;
}
export interface ProjectModelArchivePort {
  inspectAssets(capture: ProjectModelTransferCapture, previewAssets?: readonly ProjectModelArchiveAsset[]): Promise<ProjectModelArchiveAsset[]>;
  captureImportSource?(source: ValidatedProjectArchiveV4): Promise<Pick<ProjectModelTransferImportJournal, 'sourceRef' | 'sourceFiles'>>;
  publishMedia(operation: ProjectModelTransferImportJournal, source?: ValidatedProjectArchiveV4): Promise<string>;
  verifyMediaPublication(operation: ProjectModelTransferImportJournal, reference: string): Promise<void>;
  pack(operation: ProjectModelTransferExportJournal, entries: ProjectArchiveTextEntry[], capture: ProjectModelTransferCapture,
    files: ProjectArchiveFileV4[], assets: ProjectModelArchiveAsset[]): Promise<{ outputRef: string; packageDigest: string; archiveBytes?: number }>;
  verifyExportPublication(operation: ProjectModelTransferExportJournal, receipt: { outputRef: string; packageDigest: string }): Promise<void>;
  recoverExportPublication(operation: ProjectModelTransferExportJournal): Promise<{ outputRef: string; packageDigest: string }>;
}
const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const digest = (value: unknown) => sha256BytesHex(new TextEncoder().encode(JSON.stringify(value)));
const refKey = (value: { canonicalVersion: number; revisionId: string }) => `${value.canonicalVersion}:${value.revisionId}`;
export async function projectModelArchiveMediaPrefix(operationId: string): Promise<string> {
  return operationId.length <= 110 ? operationId : `import-${await digest(['media-child', operationId])}`;
}
/** 保留当前head、正文及元数据／剪辑文件闭包使用的受控根，不因分集退役遗漏历史素材。 */
export function projectModelArchiveStorageContext(capture: ProjectModelTransferCapture) {
  const head = capture.exchange?.bundle.revisions.find((item) => refKey(item) === refKey(capture.exchange!.localHead));
  const declared = (head?.canonicalVersion === 2
    ? head.snapshot.entities.find((item) => item.kind === 'project')?.data.storageRoots : undefined) as unknown as ProjectArchiveBusinessV4['project']['storageRoots'] | undefined;
  const local = (sourceId: string) => capture.exchange?.identities.find((item) => item.kind === 'storage-root' && item.sourceId === sourceId)?.localId;
  const primary = declared ? local((declared.find((item) => item.role === 'shared') ?? declared[0]).id) ?? capture.aggregate.project.storageRootRef
    : capture.aggregate.project.storageRootRef;
  const used = new Set<string>([primary]);
  const walk = (value: unknown): void => {
    if (typeof value === 'string') {
      if (value.includes('@asset{')) {
        for (const match of value.matchAll(ASSET_MENTION_PATTERN)) {
          const parsed = parseProjectAssetMention(match[1], { encoded: true });
          if (parsed.kind === 'project' && parsed.rootRef) used.add(parsed.rootRef);
        }
      }
      return;
    }
    if (Array.isArray(value)) { value.forEach(walk); return; }
    if (!value || typeof value !== 'object') return;
    for (const [field, item] of Object.entries(value)) {
      if ((field === 'storageRootRef' || field === 'mattingMaskStorageRootRef' || field === 'annotationStorageRootRef')
        && typeof item === 'string') used.add(item);
      else walk(item);
    }
  };
  walk(capture.aggregate.content); walk(capture.aggregate.project.defaultSettings); walk(capture.aggregate.episodeContents); walk(capture.aggregate.canvases);
  for (const asset of capture.assetMetadata ?? []) used.add(asset.rootRef);
  walk(capture.editorRecords); walk(capture.retiredEditorRecords);
  for (const row of capture.history) {
    if (row.kind === 'output') walk(row.value);
    if (row.kind === 'message') {
      const card = readNativeArchiveChatMedia(row.value);
      if (card) used.add(card.storageRootRef);
    }
  }
  for (const result of capture.nativeMediaResults ?? []) if (result.storageRootRef) used.add(result.storageRootRef);
  const roots = capture.aggregate.project.storageBindings.filter((binding) => !declared || used.has(binding.rootRef)
    || declared.some((item) => local(item.id) === binding.rootRef));
  return { roots, primary, role: (rootRef: string) => declared?.find((item) => local(item.id) === rootRef)?.role
    ?? (rootRef === primary ? 'shared' as const : 'canvas' as const) };
}
/** filePath-only 先依受权根内真实扫描证据投影，不能先sanitize后静默丢掉原引用。 */
function localFileReferences(value: unknown, rootRef: string, assets: ProjectModelArchiveAsset[] = [], primaryRoot = rootRef, depth = 0, budget = { count: 0 }): unknown {
  if (++budget.count > 1_000_000 || depth > 32) throw new Error('项目记录嵌套或数量超过上限');
  if (typeof value === 'string') {
    if (!value.includes('@asset{')) return value;
    return rewriteAssetMentions(value, (parsed, rawToken) => {
      if (parsed.kind !== 'local') return rawToken;
      const normalized = parsed.path.replace(/\\/g, '/');
      const matches = assets.filter((asset) => {
        const actual = asset.localAbsolutePath?.replace(/\\/g, '/');
        const original = asset.backupSourceRelativePath && actual?.endsWith('/' + asset.backupSourceRelativePath)
          ? actual.slice(0, -asset.backupSourceRelativePath.length) + asset.path : undefined;
        const equal = (candidate: string | undefined) => candidate !== undefined
          && (/^[a-z]:\//i.test(normalized) ? candidate.toLowerCase() === normalized.toLowerCase() : candidate === normalized);
        const physicalRelative = safeExchangePath(asset.backupSourceRelativePath ?? asset.path);
        const directory = actual?.endsWith('/' + physicalRelative) ? actual.slice(0, -physicalRelative.length) : undefined;
        return equal(actual) || equal(original) || asset.aliases?.some((alias) => {
          const safe = safeExchangePath(alias);
          return directory !== undefined && equal(directory + safe);
        });
      });
      if (matches.length !== 1) return rawToken;
      const safePath = safeExchangePath(matches[0].path);
      return matches[0].rootRef === primaryRoot
        ? formatProjectAssetMentionToken(safePath)
        : formatProjectAssetMentionToken(safePath, matches[0].rootRef);
    });
  }
  if (Array.isArray(value)) return value.map((item) => localFileReferences(item, rootRef, assets, primaryRoot, depth + 1, budget));
  if (!value || typeof value !== 'object') return value;
  const source = value as Record<string, unknown>, bound = typeof source.storageRootRef === 'string' ? source.storageRootRef : rootRef;
  const result = Object.fromEntries(Object.entries(source).map(([field, item]) => [field, localFileReferences(item, bound, assets, primaryRoot, depth + 1, budget)]));
  const relative = (path: unknown): string => {
    if (typeof path !== 'string' || !path) throw new Error('素材本机路径缺少可证明的相对映射');
    const normalized = path.replace(/\\/g, '/');
    const matches = assets.filter((asset) => {
      if (asset.rootRef !== bound) return false;
      const actual = asset.localAbsolutePath?.replace(/\\/g, '/');
      const original = asset.backupSourceRelativePath && actual?.endsWith('/' + asset.backupSourceRelativePath)
        ? actual.slice(0, -asset.backupSourceRelativePath.length) + asset.path : undefined;
      const equal = (candidate: string | undefined) => candidate !== undefined
        && (/^[a-z]:\//i.test(normalized) ? candidate.toLowerCase() === normalized.toLowerCase() : candidate === normalized);
      // 只使用受信文件端口本轮原生核验的同根别名，不能把 Unicode 近似或相同摘要当成路径身份。
      const physicalRelative = safeExchangePath(asset.backupSourceRelativePath ?? asset.path);
      const directory = actual?.endsWith('/' + physicalRelative) ? actual.slice(0, -physicalRelative.length) : undefined;
      return equal(actual) || equal(original) || asset.path === normalized || asset.aliases?.some((alias) => {
        const safe = safeExchangePath(alias);
        return safe === normalized || directory !== undefined && equal(directory + safe);
      });
    });
    if (!matches.length) throw new Error('素材只有未证明来源的本机路径，请重新保存引用后归档');
    if (matches.length !== 1) throw new Error('素材本机路径对应多个已验证文件，请重新保存引用后归档');
    return safeExchangePath(matches[0].path);
  };
  if (source.filePath && !source.relativePath) result.relativePath = relative(source.filePath);
  if (source.imageFilePath && !source.relativePath && !source.imageRelativePath) result.imageRelativePath = relative(source.imageFilePath);
  if (source.directorCaptureFilePaths && !source.directorCaptureRelativePaths) {
    if (!Array.isArray(source.directorCaptureFilePaths)) throw new Error('导演截图路径结构无效');
    result.directorCaptureRelativePaths = source.directorCaptureFilePaths.map(relative);
  }
  return result;
}
/** 旧包先由原接收器验证，原 canonical1 修订不改字节，只追加确定性迁移修订。 */
export async function readProjectModelArchive(texts: Record<string, string>, assets: ArchiveAssetDigest[]): Promise<ValidatedProjectArchiveV4> {
  const version = (JSON.parse(texts['manifest.json'] ?? 'null') as { formatVersion?: unknown } | null)?.formatVersion;
  if (version === 4) return readArchiveInBackground(texts, assets);
  const legacy = await readProjectArchiveContents({ texts, assets });
  const records = legacy.records.map((record) => sanitizeLegacyArchiveProject(localFileReferences(record, '',
    assets.map((asset) => ({ ...asset, rootRef: '' }))) as typeof record));
  if (version === 1 && records.length === 1) records[0] = { ...records[0], parentId: undefined };
  const oldHead = legacy.bundle?.revisions.find((row) => row.revisionId === legacy.bundle!.headRevisionId);
  // 没有来源证明的旧包只能声称“同一份材料”；不能因重读随机换身份，也不能按同名推断共同祖先。
  let captureState: ProjectExchangeState | null = legacy.sourceState;
  let syntheticDigest: string | undefined;
  if (!captureState && !oldHead) {
    syntheticDigest = await digest([Object.keys(texts).sort().map((path) => [path, texts[path]]),
      [...assets].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0).map((asset) => [safeExchangePath(asset.path), asset.bytes, asset.sha256])]);
    const lineageId = `legacy_${syntheticDigest}`, projectIds = new Map<string, string>();
    for (const record of records) projectIds.set(record.id, /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(record.id)
      ? record.id : `project_${await digest([lineageId, record.id])}`);
    const root = projectIds.get(records[0].id)!;
    captureState = { ownerId: records[0].id, lineageId, rootProjectId: root, headRevisionId: '0'.repeat(64), stateVersion: 0,
      identities: [...records.map((record) => ({ kind: 'project' as const, scopeId: projectIds.get(record.id)!, id: projectIds.get(record.id)!, localId: record.id })),
        ...await Promise.all(assets.map(async (asset) => ({ kind: 'file' as const, scopeId: root,
          id: `file_${await digest([lineageId, root, safeExchangePath(asset.path)])}`, localId: safeExchangePath(asset.path) })))],
    };
  }
  const captured = await captureProjectSnapshot(records, assets, captureState, oldHead?.snapshot);
  const snapshotV1 = oldHead?.snapshot ?? captured.snapshot;
  const rootRef = await deriveLegacyExchangeIdentity(snapshotV1.lineageId, snapshotV1.rootProjectId, 'root');
  let snapshot = await adaptSnapshotV1ToV2(snapshotV1, {
    roots: snapshotV1.entities.filter((entity) => entity.kind === 'project').map((entity) => ({ scopeId: entity.id, rootRef })),
    files: captured.identities.filter((identity) => identity.kind === 'file' && snapshotV1.entities.some((entity) => entity.kind === 'file' && entity.id === identity.id)).map((identity) => ({
      fileId: identity.id, rootRef, relativePath: identity.localId,
    })),
  });
  const files = readProjectArchiveV4Files(snapshot);
  const conversations: ProjectArchiveHistoryV4['payload']['conversations'] = [], messages: ProjectArchiveHistoryV4['payload']['messages'] = [],
    memories: ProjectArchiveHistoryV4['payload']['memories'] = [], targets: ProjectArchiveHistoryV4['workbenchTargets'] = [],
    scopes: NonNullable<ProjectArchiveHistoryV4['scopes']> = [];
  const canvasForLegacy = async (id: string) => {
    const logical = legacy.sourceState?.identities.find((identity) => identity.kind === 'project' && identity.localId === id)?.id
      ?? captured.identities.find((identity) => identity.kind === 'project' && identity.localId === id)?.id;
    if (!logical) return undefined;
    const canvasId = await deriveLegacyExchangeIdentity(snapshot.lineageId, logical, 'canvas');
    return snapshot.entities.some((entry) => entry.kind === 'canvas' && entry.id === canvasId) ? canvasId : undefined;
  };
  const origin = async (kind: string, value: { id: string; archiveOriginId?: string }) => value.archiveOriginId && /^[a-f0-9]{64}$/.test(value.archiveOriginId)
    ? value.archiveOriginId : digest([`legacy-project:${legacy.manifest.projectId}`, kind, value.id]);
  for (const payload of legacy.chat) if (payload) {
    for (const conversation of payload.conversations) {
      const { workbenchTarget, ...row } = conversation;
      conversations.push({ ...row, projectId: snapshot.rootProjectId, archiveOriginId: await origin('conversation', row) });
      const canvasId = await canvasForLegacy(row.projectId);
      if (canvasId) scopes.push({ kind: 'conversation', id: row.id, canvasId });
      if (workbenchTarget) {
        const logicalEpisode = legacy.sourceState?.identities.find((identity) => identity.kind === 'project' && identity.localId === workbenchTarget.episodeId)?.id
          ?? captured.identities.find((identity) => identity.kind === 'project' && identity.localId === workbenchTarget.episodeId)?.id
          ?? (/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(workbenchTarget.episodeId) ? workbenchTarget.episodeId
            : `episode_${await digest([snapshot.lineageId, 'retired-episode', workbenchTarget.episodeId])}`);
        targets.push({ conversationId: row.id, target: snapshot.entities.some((entity) => entity.kind === 'episode' && entity.id === logicalEpisode)
          ? { state: 'active', kind: 'episode', projectId: snapshot.rootProjectId, episodeId: logicalEpisode }
          : { state: 'retired', kind: 'episode', projectId: snapshot.rootProjectId, id: logicalEpisode } });
      }
    }
    for (const row of payload.messages) messages.push({ ...row, projectId: snapshot.rootProjectId, archiveOriginId: await origin('message', row) });
    for (const row of payload.memories) {
      memories.push({ ...row, projectId: snapshot.rootProjectId, archiveOriginId: await origin('memory', row) });
      const canvasId = await canvasForLegacy(row.projectId);
      if (canvasId) scopes.push({ kind: 'memory', id: row.id, canvasId });
    }
  }
  const retired = new Map(snapshot.historicalTargets.map((target) => [JSON.stringify([target.kind, target.id]), target]));
  for (const { target } of targets) if (target.state === 'retired') retired.set(JSON.stringify([target.kind, target.id]), target);
  snapshot = { ...snapshot, historicalTargets: [...retired.values()] };
  const head = await createProjectExchangeRevisionV2(snapshot, oldHead ? [{ canonicalVersion: 1, revisionId: oldHead.revisionId }] : []);
  const exchange = await parseProjectExchangeBundleV2({ format: 'ai-canvas-project-exchange', version: 2,
    packageId: legacy.bundle?.packageId ?? `package_${syntheticDigest}`, lineageId: snapshot.lineageId,
    head: { canonicalVersion: 2, revisionId: head.revisionId }, revisions: [...(legacy.bundle?.revisions ?? []), head],
    ancestors: legacy.bundle?.ancestors ?? [], files: snapshot.media.map((media) => {
      const file = files.find((item) => item.mediaId === media.id)!;
      return legacy.bundle?.files.find((item) => item.mediaId === media.id) ?? { mediaId: media.id, archivePath: `assets/${file.relativePath}` };
    }) });
  const payload: ProjectArchivePayloadV4 = { ...projectArchivePayloadFromSnapshotV2(snapshot), exchange,
    ...(conversations.length || memories.length ? { history: { payload: { conversations, messages, memories }, workbenchTargets: targets,
      ...(scopes.length ? { scopes } : {}) } } : {}) };
  const entries = await serializeProjectArchiveV4(payload, { packageId: exchange.packageId, exportedAt: legacy.manifest.exportedAt }, assets);
  return readArchiveInBackground(Object.fromEntries(entries.map((entry) => [entry.path, entry.content])), assets);
}

function mapGraph(value: unknown, project: (id: string) => string): unknown {
  return value ? remapStoryGraphBindings({ ...value as StoryGraph, revision: 0 }, project, (asset) => asset.id, 0) : value;
}
function styleReferenceFields(value: Record<string, unknown>): Record<string, unknown> | undefined {
  if (value.op === 'set' && value.value && typeof value.value === 'object' && !Array.isArray(value.value)) {
    return value.value as Record<string, unknown>;
  }
  return Object.hasOwn(value, 'op') ? undefined : value;
}

/** 只投影有类型语义的根/文件字段，正文、名称和提示词中的同名字符串保持原值。 */
function storageReferences(value: unknown, currentRoot: string, root: (id: string) => string,
  path: (rootRef: string, relativePath: string) => string, field = '', nativeSettings = false, primaryRoot = currentRoot): unknown {
  if (typeof value === 'string' && value && ['relativePath', 'imageRelativePath', 'mattingMaskRelativePath', 'annotationRelativePath', 'directorCaptureRelativePaths'].includes(field)) {
    return path(currentRoot, safeExchangePath(value));
  }
  if (typeof value === 'string' && value.includes('@asset{')) {
    return rewriteAssetMentions(value, (parsed, rawToken) => {
      if (parsed.kind !== 'project') return rawToken;
      const sourceRoot = parsed.rootRef ?? primaryRoot;
      const mappedPath = path(sourceRoot, safeExchangePath(parsed.relativePath));
      return sourceRoot === primaryRoot
        ? formatProjectAssetMentionToken(mappedPath)
        : formatProjectAssetMentionToken(mappedPath, root(sourceRoot));
    });
  }
  if (Array.isArray(value)) return value.map((item) => storageReferences(item, currentRoot, root, path, field, nativeSettings, primaryRoot));
  if (!value || typeof value !== 'object') return value;
  const source = value as Record<string, unknown>;
  const bound = typeof source.storageRootRef === 'string' ? source.storageRootRef : currentRoot;
  const maskRoot = typeof source.mattingMaskStorageRootRef === 'string' ? source.mattingMaskStorageRootRef : bound;
  const annotationRoot = typeof source.annotationStorageRootRef === 'string' ? source.annotationStorageRootRef : bound;
  const mapped = Object.fromEntries(Object.entries(source).map(([key, item]) => [key,
    (key === 'storageRootRef' || key === 'mattingMaskStorageRootRef' || key === 'annotationStorageRootRef') && typeof item === 'string'
      ? root(item)
      : storageReferences(item,
        key === 'mattingMaskRelativePath' ? maskRoot : key === 'annotationRelativePath' ? annotationRoot : bound,
        root, path, key, nativeSettings, primaryRoot)]));
  // 已和本行相对路径一致的展示字段只是镜像，独立来源地址按原值保留。
  if (typeof mapped.relativePath === 'string' && mapped.relativePath) {
    for (const key of ['imageUrl', 'videoUrl', 'audioUrl', 'thumbnailUrl', 'sourceUrl', 'url', 'output']) {
      if (source[key] === source.relativePath) mapped[key] = mapped.relativePath;
    }
  }
  if (typeof mapped.imageRelativePath === 'string' && mapped.imageRelativePath && source.imageUrl === source.imageRelativePath) {
    mapped.imageUrl = mapped.imageRelativePath;
  }
  if (typeof mapped.mattingMaskRelativePath === 'string' && mapped.mattingMaskRelativePath
    && source.mattingMask === source.mattingMaskRelativePath) {
    mapped.mattingMask = mapped.mattingMaskRelativePath;
  }
  if (typeof mapped.annotationRelativePath === 'string' && mapped.annotationRelativePath
    && source.annotation === source.annotationRelativePath) {
    mapped.annotation = mapped.annotationRelativePath;
  }
  if (Array.isArray(source.directorCaptureRelativePaths) && Array.isArray(mapped.directorCaptureRelativePaths)
    && Array.isArray(source.directorCaptureUrls) && Array.isArray(mapped.directorCaptureUrls)
    && source.directorCaptureUrls.length === source.directorCaptureRelativePaths.length) {
    mapped.directorCaptureUrls = source.directorCaptureUrls.map((url, index) =>
      url === (source.directorCaptureRelativePaths as unknown[])[index]
        ? (mapped.directorCaptureRelativePaths as unknown[])[index]
        : (mapped.directorCaptureUrls as unknown[])[index]);
  }
  if (nativeSettings && field === 'styleReference') {
    const reference = styleReferenceFields(mapped);
    if (reference && typeof reference.relativePath === 'string' && reference.relativePath) {
      // 本机设置读取 DTO 的 filePath；归档用 relativePath 关联经过核验的素材。
      reference.filePath = reference.relativePath;
      delete reference.relativePath;
    }
  }
  return mapped;
}

/** 新建导入不继承发件方的本机资产索引 ID，避免跨项目或重导后索引归属冲突；方舟远端身份保留。 */
function stripForeignLocalAssetIds(value: unknown, field = '', depth = 0): unknown {
  if (depth > 48 || field === 'volcengineBinding' || !value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => stripForeignLocalAssetIds(item, field, depth + 1));
  const row = value as Record<string, unknown>;
  const keepVolcengineAssetId = row.kind === 'volcengine-asset' && row.provider === 'volcengine';
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(row)) {
    if (!keepVolcengineAssetId && (key === 'assetId' || key === 'imageAssetId')) continue;
    result[key] = stripForeignLocalAssetIds(item, key, depth + 1);
  }
  return result;
}
/** 历史 v4 归档中未证明的发件方绝对路径 @asset{...} 在导入时显式降级，禁止跨机读取任意本机或同名文件。 */
function degradeUnprovedLocalAssetMentions(value: unknown, depth = 0): unknown {
  if (depth > 48) return value;
  if (typeof value === 'string') {
    if (!value.includes('@asset{')) return value;
    return rewriteAssetMentions(value, (parsed, rawToken) => (
      parsed.kind === 'local' ? formatMissingAssetMentionToken(parsed.fileName) : rawToken
    ));
  }
  if (Array.isArray(value)) return value.map((item) => degradeUnprovedLocalAssetMentions(item, depth + 1));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [
    key,
    degradeUnprovedLocalAssetMentions(item, depth + 1),
  ]));
}
const rootPathKey = (root: string, path: string) => JSON.stringify([root, path]);

function indexCaptureFileBindings(bindings: ProjectModelTransferExchange['fileBindings']) {
  const positions = new Map<string, number>();
  bindings.forEach((binding, index) => {
    const key = rootPathKey(binding.rootRef, binding.localRelativePath);
    if (!positions.has(key)) positions.set(key, index);
  });
  return (root: string, path: string, aliases?: readonly string[]) => {
    let first = positions.get(rootPathKey(root, path));
    // 实际路径和别名都可能命中，仍按原绑定顺序选第一条。
    for (const alias of aliases ?? []) {
      const index = positions.get(rootPathKey(root, alias));
      if (index !== undefined && (first === undefined || index < first)) first = index;
    }
    return first === undefined ? undefined : bindings[first];
  };
}

function aggregateBusiness(capture: ProjectModelTransferCapture, mappings: ProjectModelTransferIdMapEntry[],
  findBinding: ReturnType<typeof indexCaptureFileBindings>, assets: ProjectModelArchiveAsset[]): ProjectArchiveBusinessV4 {
  const aggregate = capture.aggregate;
  const logical = (kind: ProjectModelTransferIdMapEntry['kind'], localId: string) => mappings.find((row) => row.kind === kind && row.localId === localId)?.sourceId ?? localId;
  const projectId = logical('project', aggregate.project.id), root = (id: string) => logical('storage-root', id);
  const assetsByPath = new Map<string, ProjectModelArchiveAsset>();
  for (const asset of assets) {
    for (const path of [asset.path, ...(asset.aliases ?? [])]) {
      const key = rootPathKey(asset.rootRef, path);
      if (!assetsByPath.has(key)) assetsByPath.set(key, asset);
    }
  }
  const path = (rootRef: string, relativePath: string) => {
    const asset = assetsByPath.get(rootPathKey(rootRef, relativePath));
    const actual = asset?.path ?? relativePath;
    return findBinding(root(rootRef), actual, asset?.aliases)?.relativePath ?? actual;
  };
  const storage = projectModelArchiveStorageContext(capture), projectRoot = storage.primary;
  const portable = (value: unknown, rootRef = projectRoot) => storageReferences(value, rootRef, root, path, '', false, projectRoot);
  const sanitized = <T>(value: T, rootRef = projectRoot): ProjectExchangeObject => json(sanitizeLegacyArchiveProject(
    localFileReferences(value, rootRef, assets, projectRoot) as never)) as unknown as ProjectExchangeObject;
  const { projectId: _project, revisions: _revisions, ...content } = aggregate.content;
  if (content.standaloneCreative) { const { revision: _revision, ...creative } = content.standaloneCreative; content.standaloneCreative = creative as typeof content.standaloneCreative; }
  if (content.storyGraph) content.storyGraph = storyGraphCanonicalSnapshot(mapGraph(content.storyGraph,
    (id) => logical('episode', id)) as StoryGraph) as StoryGraph;
  return json({ project: { id: projectId, name: aggregate.project.name, kind: aggregate.project.kind,
    storageRoots: storage.roots.map((binding) => ({ id: root(binding.rootRef), role: storage.role(binding.rootRef) })),
    defaultSettings: aggregate.project.defaultSettings ? portable(sanitized(aggregate.project.defaultSettings)) : undefined,
    ...(aggregate.project.kind === 'standalone' ? { standaloneCanvasId: logical('canvas', aggregate.canvases[0].id) } : {}),
  }, episodes: aggregate.episodes.map(({ id, canvasId, name, orderRank, displayNo, settingsPolicy, creationProfile, teamProfileOverride }) => ({
    id: logical('episode', id), projectId, canvasId: logical('canvas', canvasId), name, orderRank, displayNo,
    settingsPolicy: portable(sanitized(settingsPolicy, aggregate.episodeContents.find((item) => item.episodeId === id)?.storageRootRef ?? projectRoot),
      aggregate.episodeContents.find((item) => item.episodeId === id)?.storageRootRef ?? projectRoot), creationProfile, teamProfileOverride,
  })), canvases: aggregate.canvases.map(({ id, episodeId, storageRootRef, revisionScope, nodes, edges, groups }) => ({
    id: logical('canvas', id), projectId, episodeId: episodeId === null ? null : logical('episode', episodeId), storageRootRef: root(storageRootRef),
    revisionScope, nodes: portable(sanitized({ nodes }, storageRootRef).nodes, storageRootRef), edges: portable(sanitized({ edges }, storageRootRef).edges, storageRootRef), groups: portable(sanitized({ groups }, storageRootRef).groups, storageRootRef),
  })), contents: { project: { projectId, data: portable(sanitized(content)) },
    episodes: aggregate.episodeContents.map(({ episodeId, revision: _revision, ...fields }) => ({
      episodeId: logical('episode', episodeId), data: portable(sanitized(fields, fields.storageRootRef), fields.storageRootRef),
    })) } }) as ProjectArchiveBusinessV4;
}

/** 仅映射受校验归档到本机草案；不发布素材、不写仓储，也不构成身份占用授权。 */
export async function materializeProjectModelArchiveBusiness(business: ProjectArchiveBusinessV4, snapshot: ProjectExchangeSnapshotV2, expected: ProjectModelTransferCapture | null,
  targetId: string, operationId: string, available?: { exchange: ProjectModelTransferExchange; snapshot: ProjectExchangeSnapshotV2 },
  native?: { allocateId: (kind: Exclude<ProjectModelTransferIdMapEntry['kind'], 'project'>) => string; folderName: string }): Promise<{
    aggregate: ProjectModelTransferAggregate; identities: ProjectModelTransferIdMapEntry[];
    fileBindings: ProjectModelTransferExchange['fileBindings']; media: ProjectModelTransferImportJournal['media'];
  }> {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(operationId)) throw new Error('项目归档操作身份无效');
  if (native && (!new RegExp(`^p2-${nativeUuid}$`).test(targetId) || native.folderName !== `project-${targetId}`)) {
    throw new Error('新项目归档目标身份或目录无效');
  }
  const identities = [...(available?.exchange.identities ?? expected?.exchange?.identities ?? [])];
  const identityKey = (kind: ProjectModelTransferIdMapEntry['kind'], id: string) => JSON.stringify([kind, id]);
  const sourceIdentities = indexArchiveItemsBy(identities, (entry) => identityKey(entry.kind, entry.sourceId));
  const localIdentities = new Set(identities.map((entry) => identityKey(entry.kind, entry.localId)));
  const local = (kind: ProjectModelTransferIdMapEntry['kind'], sourceId: string): string => {
    const key = identityKey(kind, sourceId);
    let mapping = sourceIdentities.get(key);
    if (!mapping) {
      const localId = kind === 'project' ? targetId : native?.allocateId(kind) ?? crypto.randomUUID();
      const prefix = kind === 'episode' ? 'e2' : kind === 'canvas' ? 'c2' : 'r2';
      if (native && kind !== 'project' && !new RegExp(`^${prefix}-${nativeUuid}$`).test(localId)
        || localIdentities.has(identityKey(kind, localId))) throw new Error('项目归档本机身份冲突');
      mapping = { kind, sourceId, localId }; identities.push(mapping);
      sourceIdentities.set(key, mapping);
      localIdentities.add(identityKey(kind, localId));
    }
    return mapping.localId;
  };
  const projectId = local('project', business.project.id), folder = expected?.aggregate.project.dataFolder ?? native?.folderName ?? buildProjectFolderName(business.project.name, targetId);
  if (projectId !== targetId) throw new Error('项目逻辑映射与所选目标不一致');
  const root = (id: string) => local('storage-root', id), now = Date.now();
  const primary = business.project.storageRoots.find((entry) => entry.role === 'shared')?.id ?? business.project.storageRoots[0].id;
  const rootIndices = new Map(business.project.storageRoots.map((entry, index) => [root(entry.id), index]));
  const publicationPrefix = await projectModelArchiveMediaPrefix(operationId);
  const fileBindings: ProjectModelTransferExchange['fileBindings'] = [], media: ProjectModelTransferImportJournal['media'] = [];
  const fileKey = (file: Pick<ProjectArchiveFileV4, 'id' | 'rootRef' | 'relativePath'>) => JSON.stringify([file.id, file.rootRef, file.relativePath]);
  const availableFiles = indexArchiveItemsBy(available ? readProjectArchiveV4Files(available.snapshot) : [], (item) => fileKey(item));
  const previousBindings = indexArchiveItemsBy(available?.exchange.fileBindings ?? [], (item) => fileKey(item));
  const descriptors = indexArchiveItemsBy(snapshot.media, (item) => item.id);
  for (const file of readProjectArchiveV4Files(snapshot)) {
    const descriptor = descriptors.get(file.mediaId)!;
    const key = fileKey(file), before = availableFiles.get(key), previous = previousBindings.get(key);
    const localRelativePath = before?.mediaId === file.mediaId && previous ? previous.localRelativePath
      : `${PROJECT_ARCHIVE_ASSETS_DIRECTORY}/${publicationPrefix}-root-${rootIndices.get(root(file.rootRef)) ?? -1}/${safeExchangePath(file.relativePath)}`;
    fileBindings.push({ id: file.id, rootRef: file.rootRef, relativePath: file.relativePath, localRelativePath });
    if (!previous || localRelativePath !== previous.localRelativePath) media.push({ rootRef: root(file.rootRef), relativePath: localRelativePath,
      bytes: descriptor.bytes, sha256: descriptor.sha256 });
  }
  const bindingsByPath = indexArchiveItemsBy(fileBindings, (item) => rootPathKey(item.rootRef, item.relativePath));
  const path = (rootRef: string, relativePath: string) => {
    const binding = bindingsByPath.get(rootPathKey(rootRef, relativePath));
    if (!binding) throw new Error('正文引用缺少可落盘的文件绑定'); return binding.localRelativePath;
  };
  const material = (value: unknown, rootRef = primary) => {
    const mapped = degradeUnprovedLocalAssetMentions(storageReferences(value, rootRef, root, path, '', false, primary));
    return !expected && !available ? stripForeignLocalAssetIds(mapped) : mapped;
  };
  const settings = (value: unknown, rootRef = primary) => degradeUnprovedLocalAssetMentions(storageReferences(value, rootRef, root, path, '', true, primary));
  const contentData = material(business.contents.project.data) as unknown as Omit<ProjectContent, 'projectId' | 'revisions'>;
  contentData.storyGraph = mapGraph(contentData.storyGraph, (id) => business.episodes.some((episode) => episode.id === id)
    ? local('episode', id) : sourceIdentities.get(identityKey('episode', id))?.localId ?? id) as typeof contentData.storyGraph;
  if (contentData.standaloneCreative) contentData.standaloneCreative.revision = 0;
  const storageBindings = json(expected?.aggregate.project.storageBindings ?? []);
  for (const entry of business.project.storageRoots) if (!storageBindings.some((binding) => binding.rootRef === root(entry.id))) storageBindings.push({
    rootRef: root(entry.id), folderName: !expected && entry.id === primary ? folder : `${folder}/roots/${root(entry.id)}`,
    sourceRecordIds: [], source: 'project-managed',
  });
  const project = { id: projectId, name: business.project.name, kind: business.project.kind, dataFolder: folder,
    storageRootRef: expected?.aggregate.project.storageRootRef ?? root(primary),
    createdAt: expected?.aggregate.project.createdAt ?? now, updatedAt: now, epoch: 0,
    storageBindings,
    defaultSettings: settings(business.project.defaultSettings) as ProjectModelTransferAggregate['project']['defaultSettings'] };
  return { identities, fileBindings, media, aggregate: { project,
    content: { ...contentData, projectId, revisions: { source: 0, script: 0, storyGraph: 0, assets: 0 } },
    episodes: business.episodes.map((episode) => ({ ...episode, id: local('episode', episode.id), projectId,
      canvasId: local('canvas', episode.canvasId), createdAt: now, updatedAt: now, epoch: 0, revision: 0,
      settingsPolicy: settings(episode.settingsPolicy, String(business.contents.episodes.find((item) => item.episodeId === episode.id)?.data.storageRootRef ?? primary)) as ProjectModelTransferAggregate['episodes'][number]['settingsPolicy'],
      creationProfile: episode.creationProfile as unknown as ProjectModelTransferAggregate['episodes'][number]['creationProfile'],
      teamProfileOverride: episode.teamProfileOverride as unknown as ProjectModelTransferAggregate['episodes'][number]['teamProfileOverride'] })),
    episodeContents: business.contents.episodes.map((content) => ({ ...material(content.data, String(content.data.storageRootRef ?? primary)) as Omit<EpisodeContent, 'episodeId' | 'revision'>,
      episodeId: local('episode', content.episodeId), revision: 0, storageRootRef: root(String(content.data.storageRootRef ?? primary)) })),
    canvases: business.canvases.map((canvas) => ({ ...canvas, nodes: material(canvas.nodes, canvas.storageRootRef) as unknown[],
      edges: material(canvas.edges, canvas.storageRootRef) as unknown[], groups: material(canvas.groups, canvas.storageRootRef) as unknown[], id: local('canvas', canvas.id), projectId,
      episodeId: canvas.episodeId === null ? null : local('episode', canvas.episodeId), storageRootRef: root(canvas.storageRootRef),
      revisionScope: canvas.revisionScope ?? 'project', epoch: 0, revision: 0 })), previews: [], bindings: expected?.aggregate.bindings ?? [],
  } };
}

function createHistoryOriginResolver(capture: ProjectModelTransferCapture) {
  const bindings = indexArchiveItemsBy(capture.historyBindings, (item) => `${item.kind}:${item.localId}`);
  const root = archiveHistoryOriginRoot(capture.aggregate);
  return (row: ProjectModelTransferHistoryRow) => {
    const explicit = bindings.get(`${row.kind}:${row.value.id}`)?.archiveOriginId ?? row.value.archiveOriginId;
    if (typeof explicit === 'string' && /^[a-f0-9]{64}$/.test(explicit)) return explicit;
    if (/^[a-f0-9]{64}$/.test(row.archiveOriginId)) return row.archiveOriginId;
    return legacyArchiveHistoryOrigin(root, row.kind, row.value.id);
  };
}
function captureChatMedia(capture: ProjectModelTransferCapture, mappings: ProjectModelTransferIdMapEntry[],
  bindings: ProjectModelTransferExchange['fileBindings'], assets: ProjectModelArchiveAsset[], files: ProjectArchiveFileV4[],
  media: ReadonlyMap<string, ProjectExchangeMedia>): ProjectArchiveChatMediaV4[] {
  const rootByLocal = new Map(mappings.filter((item) => item.kind === 'storage-root').map((item) => [item.localId, item.sourceId]));
  const fileById = new Map(files.map((file) => [file.id, file]));
  const bindingsByPath = new Map(bindings.map((binding) => [rootPathKey(binding.rootRef, binding.localRelativePath), binding]));
  for (const asset of assets) {
    const logical = rootByLocal.get(asset.rootRef);
    if (!logical) continue;
    const keys = [asset.path, ...(asset.aliases ?? [])].map((path) => rootPathKey(logical, path));
    const binding = keys.map((key) => bindingsByPath.get(key)).find(Boolean);
    if (binding) for (const key of keys) if (!bindingsByPath.has(key)) bindingsByPath.set(key, binding);
  }
  const delivered = new Map((capture.nativeMediaResults ?? []).flatMap((result) => {
    if (!result.delivered || !result.origin || result.origin.deliveryMode === 'canvas') return [];
    const artifactId = `native-media-${result.operationId}${result.ordinal ? `-${result.ordinal}` : ''}`;
    return [[artifactId, result] as const];
  }));
  const cards: ProjectArchiveChatMediaV4[] = [];
  for (const row of capture.history) {
    if (row.kind !== 'message' || row.value.role !== 'assistant') continue;
    const { value } = row;
    const archived = readNativeArchiveChatMedia(value);
    const artifact = value.mediaResult as { id?: string; kind?: unknown; persistence?: unknown; audioPurpose?: unknown; sourceUrl?: unknown } | undefined;
    const result = artifact?.id && delivered.get(artifact.id);
    const origin = result && result.origin;
    const original = result && origin && value.mediaStatus === 'succeeded' && artifact?.persistence === 'saved'
      && artifact.kind === result.category && artifact.sourceUrl === result.relativePath
      && value.id === (result.ordinal ? `media-output-${artifact.id}` : origin.messageId)
      && value.conversationId === origin.conversationId && value.agentTaskId === origin.agentTaskId
      ? result : undefined;
    const physicalRoot = archived?.storageRootRef ?? original?.storageRootRef ?? capture.aggregate.project.storageRootRef;
    const relativePath = archived?.relativePath ?? original?.relativePath, kind = archived?.kind ?? original?.category;
    const logicalRoot = rootByLocal.get(physicalRoot);
    if (!relativePath || !logicalRoot || !kind) continue;
    const binding = bindingsByPath.get(rootPathKey(logicalRoot, relativePath));
    const file = binding && fileById.get(binding.id), descriptor = file && media.get(file.mediaId);
    const sha256 = archived?.sha256 ?? original?.sha256, bytes = archived?.bytes ?? original?.bytes;
    if (!file || !descriptor || descriptor.kind !== kind || descriptor.bytes <= 0
      || sha256 !== undefined && descriptor.sha256 !== sha256 || bytes !== undefined && descriptor.bytes !== bytes) continue;
    const purpose = archived?.audioPurpose ?? artifact?.audioPurpose;
    cards.push({ messageId: value.id, fileId: file.id, kind, ...(purpose && isArchiveChatAudioPurpose(kind, purpose) ? { audioPurpose: purpose } : {}) });
  }
  return cards;
}

async function captureHistory(capture: ProjectModelTransferCapture, business: ProjectArchiveBusinessV4,
  mappings: ProjectModelTransferIdMapEntry[], fileBindings: ProjectModelTransferExchange['fileBindings'],
  assets: ProjectModelArchiveAsset[], files: ProjectArchiveFileV4[], media: ReadonlyMap<string, ProjectExchangeMedia>): Promise<ProjectArchiveHistoryV4 | undefined> {
  if (!capture.includesHistory || !capture.history.length) return;
  const rows = (kind: ProjectModelTransferHistoryRow['kind']) => capture.history.filter((item) => item.kind === kind);
  const payload = portableArchiveChat({ conversations: rows('conversation').map((item) => item.value) as never,
    messages: rows('message').map((item) => item.value) as never, memories: rows('memory').map((item) => item.value) as never });
  const source = new Map(capture.history.map((item) => [`${item.kind}:${item.value.id}`, item]));
  const historyOrigin = createHistoryOriginResolver(capture);
  const origin = (kind: ProjectModelTransferHistoryRow['kind'], id: string) => historyOrigin(source.get(`${kind}:${id}`)!);
  const logicalEpisode = (id: string) => {
    const alias = capture.aggregate.bindings.find((binding) => binding.legacyId === id && binding.episodeId);
    // 原生工作台用画布 ID 打开分集，会话里也保存了这个 ID。
    const localId = alias?.episodeId ?? capture.aggregate.episodes.find((episode) => episode.canvasId === id)?.id ?? id;
    return mappings.find((mapping) => mapping.kind === 'episode' && mapping.localId === localId)?.sourceId ?? localId;
  };
  const workbenchTargets: ProjectArchiveHistoryV4['workbenchTargets'] = [];
  const scopes: NonNullable<ProjectArchiveHistoryV4['scopes']> = [];
  for (const row of capture.history) if (row.kind === 'conversation' || row.kind === 'memory' || row.kind === 'output') {
    const archivedScope = row.value.archiveCanvasScope as { canvasId?: unknown } | undefined;
    const localId = row.kind === 'memory' && typeof archivedScope?.canvasId === 'string' ? archivedScope.canvasId : row.value.projectId;
    if (localId === capture.aggregate.project.id) {
      if (row.kind === 'output') throw new Error('输出历史缺少来源画布');
      continue;
    }
    const canvas = mappings.find((mapping) => mapping.kind === 'canvas' && mapping.localId === localId);
    if (canvas && business.canvases.some((item) => item.id === canvas.sourceId)) scopes.push({ kind: row.kind, id: row.value.id, canvasId: canvas.sourceId });
    else {
      const retired = capture.aggregate.bindings.find((binding) => binding.legacyId === localId && binding.namespace === 'legacy-canvas' && binding.retired);
      if (retired) scopes.push({ kind: row.kind, id: row.value.id, canvasId: canvas?.sourceId ?? retired.canvasId ?? retired.legacyId, retired: true });
      else if (!capture.aggregate.bindings.some((binding) => binding.legacyId === localId)) throw new Error('历史记录的画布归属无法确认');
    }
  }
  const conversations = await Promise.all(payload.conversations.map(async ({ workbenchTarget, ...row }) => {
    const original = source.get(`conversation:${row.id}`);
    const archived = original?.value.archiveHistoricalTarget as ProjectArchiveHistoryV4['workbenchTargets'][number]['target'] | undefined;
    const stored = original?.historicalTarget ?? (archived?.state === 'retired'
      ? { ...archived, projectId: business.project.id } : undefined);
    if (stored) {
      const active = stored.state === 'active' && (stored.kind === 'episode'
        ? business.episodes.some((item) => item.id === stored.episodeId)
        : business.project.kind === 'standalone' && stored.projectId === business.project.id);
      workbenchTargets.push({ conversationId: row.id, target: stored.state === 'retired' || active ? stored
        : { state: 'retired', kind: stored.kind === 'episode' ? 'episode' : 'standalone-creative', projectId: business.project.id,
          id: stored.kind === 'episode' ? stored.episodeId : stored.projectId } });
    }
    else if (workbenchTarget) {
      const episodeId = logicalEpisode(workbenchTarget.episodeId);
      workbenchTargets.push({ conversationId: row.id, target: business.episodes.some((episode) => episode.id === episodeId)
        ? { state: 'active', kind: 'episode', projectId: business.project.id, episodeId }
        : { state: 'retired', kind: 'episode', projectId: business.project.id, id: episodeId } });
    }
    return { ...row, projectId: business.project.id, archiveOriginId: await origin('conversation', row.id) };
  }));
  const outputs = await Promise.all(rows('output').map(async (row) => captureArchiveOutputHistory(
    localFileReferences(row.value, capture.aggregate.project.storageRootRef, assets) as typeof row.value,
    await origin('output', row.value.id), business.project.id, capture.aggregate.project.storageRootRef, mappings, fileBindings)));
  const mediaCards = captureChatMedia(capture, mappings, fileBindings, assets, files, media);
  return { payload: { conversations,
    messages: await Promise.all(payload.messages.map(async (row) => ({ ...row, projectId: business.project.id, archiveOriginId: await origin('message', row.id) }))),
    memories: await Promise.all(payload.memories.map(async (row) => ({ ...row, projectId: business.project.id, archiveOriginId: await origin('memory', row.id) }))),
    ...(outputs.length ? { outputs } : {}),
  }, workbenchTargets, ...(scopes.length ? { scopes } : {}), ...(mediaCards.length ? { mediaCards } : {}) };
}

export async function importProjectModelArchiveHistory(source: ValidatedProjectArchiveV4, targetId: string, namespace: string,
  expected: ProjectModelTransferCapture | null, options: { appendChat: boolean; appendMemories: boolean },
  native?: { identities: ProjectModelTransferIdMapEntry[]; episodes: ProjectModelTransferAggregate['episodes']; defaultCanvasId?: string;
    fileBindings?: ProjectModelTransferExchange['fileBindings']; outputOrigins?: ReadonlySet<string> }): Promise<ProjectModelTransferHistoryRow[]> {
  const history = source.payload.history; if (!history) return [];
  const rows: ProjectModelTransferHistoryRow[] = [], ids = new Map<string, string>();
  const origin = (kind: string, row: { id: string; archiveOriginId?: string }) => row.archiveOriginId ?? digest([source.snapshot.lineageId, kind, row.id]);
  const existing = new Map<string, ProjectModelTransferHistoryRow['value']>();
  if (expected?.history.length) {
    const historyOrigin = createHistoryOriginResolver(expected);
    for (const item of expected.history) {
      const identity = `${item.kind}:${await historyOrigin(item)}`;
      const previous = existing.get(identity);
      if (previous && previous.id !== item.value.id) throw new Error('历史来源映射有歧义');
      existing.set(identity, item.value);
    }
  }
  const localBindings = indexArchiveItemsBy(expected?.historyBindings.filter((item) => item.sourceNamespace === namespace) ?? [],
    (item) => `${item.kind}:${item.archiveOriginId}`);
  const targets = indexArchiveItemsBy(history.workbenchTargets, (item) => item.conversationId);
  const scopes = indexArchiveItemsBy(native ? history.scopes ?? [] : [], (item) => `${item.kind}:${item.id}`);
  const identities = indexArchiveItemsBy(native?.identities ?? [], (item) => `${item.kind}:${item.sourceId}`);
  const episodes = indexArchiveItemsBy(native?.episodes ?? [], (item) => item.id);
  const conversationOwners = new Map<string, string>();
  const add = async (kind: ProjectModelTransferHistoryRow['kind'], value: { id: string; [field: string]: unknown }, existingOutputOwner?: string) => {
    const archiveOriginId = await origin(kind, value), id = await archiveHistoryLocalId(targetId, namespace, kind, archiveOriginId);
    ids.set(`${kind}:${value.id}`, id);
    const identity = `${kind}:${archiveOriginId}`;
    const local = localBindings.get(identity)?.localId ?? existing.get(identity)?.id;
    const historicalTarget = kind === 'conversation' ? targets.get(value.id)?.target : undefined;
    const scope = scopes.get(`${kind}:${value.id}`);
    let owner = targetId;
    if (native && kind === 'conversation') {
      owner = scope ? identities.get(`canvas:${scope.canvasId}`)?.localId ?? ''
        : native.defaultCanvasId ?? targetId;
      if (!owner) throw new Error('项目包会话缺少画布身份映射');
      if (historicalTarget?.state === 'retired') {
        // 已删除目标只是只读来源，不恢复为可执行的工作台租约。
        value = { ...value, archiveHistoricalTarget: historicalTarget };
      }
      if (historicalTarget?.state === 'active' && historicalTarget.kind === 'episode') {
        const episode = identities.get(`episode:${historicalTarget.episodeId}`);
        const canvasId = episode && episodes.get(episode.localId)?.canvasId;
        if (!canvasId) throw new Error('工作台历史缺少分集画布映射');
        owner = targetId;
        value = { ...value, workbenchTarget: { seriesId: targetId, episodeId: canvasId } };
      }
      if (!conversationOwners.has(id)) conversationOwners.set(id, owner);
    }
    if (native && kind === 'memory' && scope) {
      const canvasId = identities.get(`canvas:${scope.canvasId}`)?.localId;
      if (!canvasId) throw new Error('项目包记忆缺少画布身份映射');
      value = { ...value, archiveCanvasScope: { canvasId, ...(scope.retired ? { retired: true } : {}) } };
    }
    if (kind === 'output') {
      if (!native?.fileBindings) throw new Error('输出历史缺少素材身份映射');
      owner = existingOutputOwner ?? (scope ? identities.get(`canvas:${scope.canvasId}`)?.localId : undefined) ?? '';
      if (!owner) throw new Error('输出历史缺少画布身份映射');
      value = materializeArchiveOutputHistory(value as unknown as NonNullable<ProjectArchiveHistoryV4['payload']['outputs']>[number],
        source.files, native.identities, native.fileBindings) as typeof value;
    }
    rows.push({ kind, sourceNamespace: namespace, archiveOriginId, ...(local ? { existingLocalId: local } : {}),
      ...(historicalTarget ? { historicalTarget } : {}), value: { ...value, id, projectId: owner,
        ...(kind === 'message' && value.archiveMedia ? { archiveOriginId } : {}) } });
  };
  if (options.appendChat) {
    for (const row of history.payload.conversations) await add('conversation', { ...row, agentMode: 'plan', pinned: false });
    const cards = new Map(history.mediaCards?.map((card) => [card.messageId, card]));
    const files = new Map(cards.size ? source.files.map((file) => [file.id, file]) : []);
    const media = new Map(cards.size ? source.snapshot.media.map((item) => [item.id, item]) : []);
    const bindings = new Map(cards.size ? native?.fileBindings?.map((item) => [item.id, item]) : []);
    for (const row of history.payload.messages) {
      const card = cards.get(row.id), file = card && files.get(card.fileId);
      const archiveMedia = native && card ? bindNativeArchiveChatMedia(card, file, file && media.get(file.mediaId),
        native.identities, bindings.get(card.fileId)) : undefined;
      await add('message', { ...row, ...(archiveMedia ? { archiveMedia } : {}) });
    }
  }
  if (options.appendMemories) for (const row of history.payload.memories) await add('memory', { ...row });
  if (native) for (const row of history.payload.outputs ?? []) {
    if (!native.outputOrigins || native.outputOrigins.has(row.archiveOriginId)) await add('output', { ...row });
    else {
      const previous = existing.get(`output:${row.archiveOriginId}`);
      if (!previous) continue;
      // 本机已经有原记录，只在实际更新时登记来源回执。文件与正文继续由原记录持有。
      const { fileId: _fileId, ...receipt } = row;
      await add('output', receipt, previous.projectId);
    }
  }
  for (const row of rows) {
    if (row.kind === 'message') {
      const conversationId = ids.get(`conversation:${row.value.conversationId}`);
      row.value.conversationId = conversationId;
      if (native) {
        const owner = conversationId === undefined ? undefined : conversationOwners.get(conversationId);
        if (owner === undefined) throw new Error('项目包消息缺少来源会话');
        row.value.projectId = owner;
      }
    }
    if (row.kind === 'memory') {
      const previous = row.value.source as { conversationId: string; messageId?: string; unavailable?: boolean };
      const conversationId = options.appendChat ? ids.get(`conversation:${previous.conversationId}`) : undefined;
      row.value.source = { conversationId: conversationId ?? '', ...(conversationId && previous.messageId
        ? { messageId: ids.get(`message:${previous.messageId}`) } : {}), unavailable: previous.unavailable === true || !conversationId };
    }
  }
  return rows;
}

const newlyRecognizedAudioExtensions = new Set<string>(['aac', 'opus', 'pcm'] satisfies AudioOutputFormat[]);

function captureMediaDescriptor(asset: ProjectModelArchiveAsset, relativePath: string, previous: ProjectExchangeMedia | undefined,
  verifiedBackupMedia: ReadonlyMap<string, ProjectExchangeMedia>): ProjectExchangeMedia {
  const candidate = relativePath.split('.').pop()?.toLowerCase() ?? 'bin';
  const extension = /^[a-z0-9]{1,16}$/.test(candidate) ? candidate : 'bin';
  const descriptor: ProjectExchangeMedia = previous ?? { id: `${asset.sha256}_${extension}`, bytes: asset.bytes, sha256: asset.sha256, extension,
    kind: /^(png|jpe?g|webp|gif|avif)$/.test(extension) ? 'image' : /^(mp4|mov|webm|mkv)$/.test(extension) ? 'video'
      : /^(mp3|wav|ogg|m4a|flac)$/.test(extension) ? 'audio' : 'file' };
  if (descriptor.kind !== 'file' || descriptor.bytes === 0 || !newlyRecognizedAudioExtensions.has(descriptor.extension)
    || !previous && !relativePath.toLowerCase().endsWith(`.${descriptor.extension}`)) return descriptor;

  // 对已读回且核验回执的旧备份复现原描述，仍由调用方严格比较整份快照。
  const frozen = verifiedBackupMedia.get(descriptor.id);
  if (frozen?.kind === 'file' && frozen.extension === descriptor.extension && frozen.sha256 === descriptor.sha256
    && frozen.bytes === descriptor.bytes) return descriptor;

  // 旧修订中同一个媒体 ID 的类型不可变。新描述换媒体 ID，文件逻辑 ID、路径和摘要正常沿用。
  return { ...descriptor, id: `audio_${descriptor.sha256}_${descriptor.extension}`, kind: 'audio' };
}

/** 仅构造可序列化的捕获投影；备份核验可根据已读回的原描述复现旧版分类。 */
export async function prepareProjectModelArchiveCapture(capture: ProjectModelTransferCapture, assets: ProjectModelArchiveAsset[],
  verifiedBackupMedia: readonly ProjectExchangeMedia[] = [], history: 'collaboration' | 'snapshot' = 'collaboration') {
  const lineageId = capture.exchange?.lineageId ?? crypto.randomUUID();
  const roots = capture.aggregate.project.storageBindings;
  const identities = [...(capture.exchange?.identities ?? [])];
  const retiredEditorCanvasIds = [...new Set((capture.retiredEditorRecords ?? []).map((record) => record.projectId))];
  const historyCanvasIds = capture.history.filter((row) => row.kind === 'output').map((row) => row.value.projectId);
  if (retiredEditorCanvasIds.some((id) => capture.aggregate.canvases.some((canvas) => canvas.id === id)
    || !capture.aggregate.bindings.some((binding) => binding.namespace === 'legacy-canvas' && binding.retired
      && binding.projectId === capture.aggregate.project.id && binding.canvasId === id))) {
    throw new Error('历史剪辑工程缺少对应墓碑');
  }
  // P3 的 legacy-root:UUID 是本机定位，不是 portable ID；首次投影必须在构造业务正文前冻结映射。
  for (const [kind, ids] of [['project', [capture.aggregate.project.id]], ['episode', capture.aggregate.episodes.map((item) => item.id)],
    ['canvas', [...new Set([...capture.aggregate.canvases.map((item) => item.id), ...retiredEditorCanvasIds, ...historyCanvasIds])]], ['storage-root', roots.map((item) => item.rootRef)]] as const) {
    for (const localId of ids) if (!identities.some((entry) => entry.kind === kind && entry.localId === localId)) identities.push({ kind,
      sourceId: kind !== 'storage-root' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(localId)
        ? localId : `${kind === 'storage-root' ? 'root' : kind}_${await digest([lineageId, kind, localId])}`, localId });
  }
  const findBinding = indexCaptureFileBindings(capture.exchange?.fileBindings ?? []);
  const normalizedCanvases = await Promise.all(capture.aggregate.canvases.map(async (canvas) => ({
    ...canvas,
    nodes: await normalizeCanvasArchiveShotRows(canvas.nodes),
  })));
  const normalizedCapture: ProjectModelTransferCapture = {
    ...capture,
    aggregate: { ...capture.aggregate, canvases: normalizedCanvases },
  };
  const business = aggregateBusiness(normalizedCapture, identities, findBinding, assets);
  const logicalRoot = (id: string) => identities.find((mapping) => mapping.kind === 'storage-root' && mapping.localId === id)!.sourceId;
  const media = new Map<string, ProjectExchangeMedia>(), files: ProjectArchiveFileV4[] = [];
  const fileBindings: ProjectModelTransferExchange['fileBindings'] = [];
  const backupMediaById = new Map(verifiedBackupMedia.map((item) => [item.id, item]));
  const previous = capture.exchange?.bundle.revisions.find((revision) => refKey(revision) === refKey(capture.exchange!.localHead));
  const previousFiles = previous?.canonicalVersion === 2
    ? new Map(readProjectArchiveV4Files(previous.snapshot).map((item) => [item.id, item])) : undefined;
  const previousMedia = previous?.canonicalVersion === 2 ? new Map(previous.snapshot.media.map((item) => [item.id, item])) : undefined;
  for (const asset of assets) {
    if (!roots.some((root) => root.rootRef === asset.rootRef)) throw new Error('素材来源根不属于捕获项目');
    safeExchangePath(asset.path);
    const rootRef = logicalRoot(asset.rootRef);
    const previousBinding = findBinding(rootRef, asset.path, asset.aliases);
    const relativePath = previousBinding?.relativePath ?? asset.path;
    const previousFile = previousBinding && previousFiles?.get(previousBinding.id);
    const oldMedia = previousFile && previousMedia?.get(previousFile.mediaId);
    const descriptor = captureMediaDescriptor(asset, relativePath,
      oldMedia?.sha256 === asset.sha256 && oldMedia.bytes === asset.bytes ? oldMedia : undefined, backupMediaById);
    media.set(descriptor.id, descriptor);
    const id = previousBinding?.id ?? `file_${await digest([lineageId, rootRef, relativePath])}`;
    files.push({ id, rootRef, relativePath, mediaId: descriptor.id });
    fileBindings.push({ id, rootRef, relativePath, localRelativePath: previousBinding?.localRelativePath ?? asset.path });
  }
  const archivedHistory = await captureHistory(capture, business, identities, fileBindings, assets, files, media);
  const retired = new Map(previous?.canonicalVersion === 2 ? previous.snapshot.historicalTargets.map((target) => [JSON.stringify([target.kind, target.id]), target]) : []);
  for (const binding of archivedHistory?.workbenchTargets ?? []) if (binding.target.state === 'retired') retired.set(JSON.stringify([binding.target.kind, binding.target.id]), binding.target);
  for (const scope of archivedHistory?.scopes ?? []) if (scope.retired) {
    const target = { state: 'retired' as const, kind: 'canvas' as const, projectId: business.project.id, id: scope.canvasId };
    retired.set(JSON.stringify([target.kind, target.id]), target);
  }
  for (const id of retiredEditorCanvasIds) {
    const logical = identities.find((item) => item.kind === 'canvas' && item.localId === id)?.sourceId;
    if (!logical) throw new Error('历史剪辑画布身份缺失');
    const target = { state: 'retired' as const, kind: 'canvas' as const, projectId: business.project.id, id: logical };
    retired.set(JSON.stringify([target.kind, target.id]), target);
  }
  const snapshot = buildProjectExchangeSnapshotV2(business, lineageId, [...media.values()], files, [...retired.values()]);
  const inherited = history === 'collaboration' ? capture.exchange : null;
  const createdHead = await createProjectExchangeRevisionV2(snapshot, inherited ? [inherited.localHead] : []);
  const head = inherited && previous?.canonicalVersion === 2 && previous.contentDigest === createdHead.contentDigest ? previous : createdHead;
  const bundle = await buildProjectExchangeBundleV2({ packageId: crypto.randomUUID(), head, sources: inherited ? [inherited.bundle] : [] });
  const exchange: ProjectModelTransferExchange = { lineageId, localHead: bundle.head, bundle,
    stateVersion: (capture.exchange?.stateVersion ?? 0) + 1, identities, fileBindings, published: capture.exchange?.published ?? [] };
  const videoEditor = captureArchiveVideoEditorProjects(capture.editorRecords ?? [], capture.aggregate.canvases.map((canvas) => canvas.id),
    capture.aggregate.project.storageRootRef, identities, fileBindings, assets, capture.retiredEditorRecords ?? [], retiredEditorCanvasIds);
  const assetMetadata = captureArchiveAssetMetadata(capture.assetMetadata ?? [], exchange, files, snapshot.media);
  return { assets, files, snapshot, exchange, payload: { ...business, exchange: bundle, ...(archivedHistory ? { history: archivedHistory } : {}),
    ...(videoEditor ? { videoEditor } : {}), ...(assetMetadata ? { assetMetadata } : {}) } as ProjectArchivePayloadV4 };
}
