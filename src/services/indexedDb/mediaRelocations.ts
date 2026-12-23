/**
 * mediaRelocations — 重定位持久化媒体引用并协调关联事务。
 */
import { openDB, STORE_ASSET_INDEX, STORE_METADATA } from './schema';
import type { AssetIndexRecord } from '../indexedDbService';
import { isNativePlacedImagePath } from '../ai/nativeMedia/nativeMediaContentPath';
import { localMediaUrlToPath } from '../../utils/mediaUrl';
import { formatProjectAssetMentionToken, rewriteAssetMentions } from '../../utils/projectAssetMention';
import { NODE_TYPE_CONFIG } from '../../types';
import { assertDramaAssetWriteCurrent, type DramaAssetWriteOptions } from '../../types/dramaAssets';
import { t } from '../../i18n';
import type { AssetFileCopyResult } from '../fileService';

export interface MediaRelocation {
  oldPath: string;
  newPath: string;
  assetUrl: string;
  oldAssetUrl?: string;
  relativePath: string;
  projectId: string;
  ownerId?: string;
  /** 资源库改名仅同步跟随文件名的标题。 */
  renamedFileName?: string;
  /** 只给移动时已登记的目录项目投递。项目文件额外绑定作品、素材根及相对路径。 */
  folder?: { id: string; owners: string[]; project?: {
    projectId: string; storageRootRef: string; oldRelativePath: string; relativePath: string; assetId: string;
  } };
  /** 全局资产移动：项目引用不再使用原项目相对路径，身份保持不变。 */
  assetMove?: { assetId: string; rootPath: string; source: 'project' | 'global' | 'folder'; projectId?: string;
    digest: string; totalBytes: number; mtimeMs: number; sourceStamp?: string; repair?: boolean };
}
export const GLOBAL_ASSET_MOVE_DOMAIN = 'global-assets';
/** 主窗口提交或完成移动后让正在扫描的目录重新读取待回收清单。 */
export let globalAssetMoveRevision = 0;
const JOURNAL_ID = 'media-relocations';
const folderQueueKey = (projectId: string) => 'folder-media-relocations:' + projectId;
const STORES = ['history', 'chatMessages', 'assetIndex', 'assetMeta', 'assetMetaV2',
  'globalCharacters', 'globalDramaAssets', 'videoEditorProjects', 'agentTasks', 'workflows', 'presets'];

/** metadata 其余域是审计/恢复/墓碑或稳定身份，不能递归改写其中的冻结材料。 */
function isMutableRelocationMetadata(key: IDBValidKey): boolean {
  return typeof key === 'string' && key.startsWith('asset-image:') && key.length > 'asset-image:'.length;
}
const pathKey = (path: string) => {
  const normalized = path.replace(/\\/g, '/').replace(/^\/\/\?\/UNC\//i, '//').replace(/^\/\/\?\//, '');
  return /^[a-z]:\//i.test(normalized) || normalized.startsWith('//') ? normalized.toLowerCase() : normalized;
};

/** 新文件占位使用保守身份；不改变已有大小写敏感文件的引用迁移语义。 */
export function mediaFileAllocationKey(path: string): string {
  const normalized = pathKey(path);
  const platform = typeof navigator === 'undefined' ? '' : navigator.platform || '';
  // macOS 默认卷忽略大小写及 Unicode 规范形式；只规范查重键，磁盘名称保持原样。
  if (/^(?:mac|darwin)/i.test(platform)) return normalized.normalize('NFC').toLowerCase();
  return /^win/i.test(platform) ? normalized.toLowerCase() : normalized;
}

const COPY_PLAN_PREFIX = 'asset-move-plan:';
const copyPlanRange = () => IDBKeyRange.bound(COPY_PLAN_PREFIX, `${COPY_PLAN_PREFIX}\uffff`);
const copyPlanKey = (assetId: string, oldPath: string, directory: string) =>
  COPY_PLAN_PREFIX + JSON.stringify([assetId, mediaFileAllocationKey(oldPath), mediaFileAllocationKey(directory).replace(/\/+$/, '')]);
interface AssetMovePlan { id: string; copy: AssetFileCopyResult }

function validCopyPlans(rows: AssetMovePlan[]): boolean {
  return rows.every((row) => typeof row?.copy?.path === 'string' && row.copy.path.length > 0
    && /^[a-f0-9]{64}$/.test(row.copy.digest) && Number.isSafeInteger(row.copy.totalBytes) && row.copy.totalBytes >= 0);
}

export async function pendingAssetMoveTargets(): Promise<ReadonlySet<string>> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_METADATA);
    const request = tx.objectStore(STORE_METADATA).getAll(copyPlanRange());
    tx.oncomplete = () => {
      const rows = request.result as AssetMovePlan[];
      if (!validCopyPlans(rows)) { reject(new Error('资产移动记录无效')); return; }
      resolve(new Set(rows.map((row) => mediaFileAllocationKey(row.copy.path))));
    };
    tx.onabort = () => reject(tx.error ?? new Error('资产移动记录读取失败'));
  });
}

/** 发布副本前登记目标。中断后只复用同一素材、同一目标目录、同一内容的计划。 */
export async function prepareAssetMoveCopy(assetId: string, oldPath: string, directory: string, proposed: AssetFileCopyResult,
  replace?: AssetFileCopyResult) {
  const db = await openDB();
  const id = copyPlanKey(assetId, oldPath, directory);
  return new Promise<{ copy: AssetFileCopyResult; resume: boolean }>((resolve, reject) => {
    const tx = db.transaction(STORE_METADATA, 'readwrite', { durability: 'strict' });
    let copy = proposed, resume = false, failure: Error | undefined;
    const store = tx.objectStore(STORE_METADATA);
    const request = store.getAll(copyPlanRange());
    request.onsuccess = () => {
      const plans = request.result as AssetMovePlan[];
      if (!validCopyPlans(plans)) { failure = new Error('资产移动记录无效'); tx.abort(); return; }
      const previous = plans.find((plan) => plan.id === id)?.copy;
      if (replace && (!previous || previous.path !== replace.path || previous.digest !== replace.digest)) {
        failure = new Error('资产移动计划已变化，请重试');
        tx.abort();
      } else if (!replace && previous && previous.digest === proposed.digest && previous.totalBytes === proposed.totalBytes) {
        copy = previous;
        resume = true;
      } else if (plans.some((plan) => plan.id !== id && mediaFileAllocationKey(plan.copy.path) === mediaFileAllocationKey(proposed.path))) {
        failure = new Error('其他资产移动已占用目标名称，请重试');
        tx.abort();
      } else {
        store.put({ id, copy: proposed });
      }
    };
    tx.oncomplete = () => resolve({ copy, resume });
    tx.onabort = () => reject(failure ?? tx.error ?? new Error('资产移动准备未保存'));
  });
}

/** 发布前取消且目标仍不存在时解除占位，不影响其他请求登记的新计划。 */
export async function releaseAssetMoveCopy(assetId: string, oldPath: string, directory: string, copy: AssetFileCopyResult): Promise<void> {
  const db = await openDB();
  const id = copyPlanKey(assetId, oldPath, directory);
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_METADATA, 'readwrite');
    const store = tx.objectStore(STORE_METADATA);
    const read = store.get(id);
    read.onsuccess = () => {
      const previous = (read.result as AssetMovePlan | undefined)?.copy;
      if (previous?.path === copy.path && previous.digest === copy.digest) store.delete(id);
    };
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('资产移动准备未释放'));
  });
}

type CanvasScope = { projectId: string; storageRootRef: string; defaultRootRef: string };
const mediaUrlFields = ['imageUrl', 'videoUrl', 'audioUrl', 'url', 'sourceUrl', 'thumbnailUrl', 'output'];

function relocationAssetId(move?: MediaRelocation) {
  return move?.assetMove?.assetId ?? move?.folder?.project?.assetId;
}

function matchesRelative(path: unknown, move: MediaRelocation) {
  const old = move.folder?.project?.oldRelativePath;
  if (!old || typeof path !== 'string') return false;
  const normalized = path.replace(/\\/g, '/');
  return /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(move.oldPath)
    ? normalized.toLowerCase() === old.toLowerCase() : normalized === old;
}

function renameTitles(record: Record<string, unknown>, next: Record<string, unknown>, move: MediaRelocation) {
  const name = move.renamedFileName;
  if (!name || typeof record.type !== 'string') return;
  const before = move.oldPath.replace(/\\/g, '/').split('/').at(-1)!;
  const stem = (value: string) => value.replace(/\.[^.]+$/, '');
  for (const key of ['label', 'displayLabel']) {
    const title = record[key];
    if (typeof title !== 'string') continue;
    const documentLabel = record.type === 'ai-markdown' || record.type === 'ai-text';
    if (title === before || title === move.folder?.project?.oldRelativePath
      || key === 'label' && (documentLabel || title === NODE_TYPE_CONFIG[record.type]?.label || title === '粘贴图像')) next[key] = name;
    else if (title === stem(before)) next[key] = stem(name);
  }
}

/** 移动素材时更新提示词中的 @asset 引用；显式修复还会检查旧记录里的标记。 */
export function relocateMediaReferences<T>(value: T, moves: readonly MediaRelocation[], updatePromptTokens = true, scope?: CanvasScope): T {
  const projectMoves = scope ? moves.filter(move => move.folder?.project?.projectId === scope.projectId) : [];
  const hasFolderRename = moves.some(move => move.folder?.project);
  // 只迁移本机映射，不改不可变版本。局部共享副本保留旧文件身份，新副本在捕获时另分配。
  if (value && typeof value === 'object' && 'identities' in value && 'ownerId' in value
    && Array.isArray(value.identities)) {
    const state = value as unknown as import('../../types/projectExchange').ProjectExchangeState;
    let changed = false;
    const identities = state.identities.map((identity) => {
      if (identity.kind !== 'file') return identity;
      let localId = identity.localId;
      for (const move of moves) {
        if (move.ownerId || move.assetMove || !state.identities.some((item) => item.kind === 'project' && item.localId === move.projectId)) continue;
        const destination = move.newPath.replace(/\\/g, '/'), relative = move.relativePath.replace(/\\/g, '/');
        if (!destination.endsWith(`/${relative}`)) continue;
        const root = destination.slice(0, -(relative.length + 1)), source = move.oldPath.replace(/\\/g, '/');
        if (pathKey(source).startsWith(`${pathKey(root)}/`) && pathKey(localId) === pathKey(source.slice(root.length + 1))) localId = relative;
      }
      if (localId === identity.localId) return identity;
      changed = true; return { ...identity, localId };
    });
    return changed ? { ...state, identities } as T : value;
  }
  const lookup = new Map(moves.map((move) => [pathKey(move.oldPath), move]));
  const repairs = new Map(moves.filter((move) => move.assetMove?.repair).map((move) => [move.assetMove!.assetId, move]));
  const resolve = (path: string | undefined): MediaRelocation | undefined => {
    if (!path) return undefined;
    let found = lookup.get(pathKey(path));
    let result = found;
    const visited = new Set<string>();
    while (found && !visited.has(found.newPath)) {
      visited.add(found.newPath);
      result = found;
      found = lookup.get(pathKey(found.newPath));
    }
    return result;
  };
  const resolveUrl = (url: unknown) => typeof url === 'string'
    ? resolve(localMediaUrlToPath(url)) ?? moves.find(move => move.oldAssetUrl === url) : undefined;
  const seen = new WeakMap<object, unknown>();
  const visit = (item: unknown, promptField = false): unknown => {
    if (typeof item === 'string') {
      if (promptField && updatePromptTokens && projectMoves.length) {
        item = rewriteAssetMentions(item, (parsed, token) => {
          if (parsed.kind !== 'project') return token;
          const match = projectMoves.find(move => move.folder!.project!.storageRootRef === (parsed.rootRef ?? scope!.storageRootRef)
            && matchesRelative(parsed.relativePath, move));
          return match ? formatProjectAssetMentionToken(match.folder!.project!.relativePath, parsed.rootRef) : token;
        });
      }
      if (typeof item !== 'string') return item;
      const direct = resolve(item);
      if (direct) return direct.newPath;
      const known = moves.find((move) => move.oldAssetUrl === item);
      if (known) return resolve(known.oldPath)?.assetUrl ?? known.assetUrl;
      const local = resolve(localMediaUrlToPath(item));
      if (local) return local.assetUrl;
      return item.replace(/@asset\{([^}\r\n]+)\}/g, (token, encoded: string) => {
        try {
          const path = decodeURIComponent(encoded);
          const first = lookup.get(pathKey(path));
          if (!first || !first.assetMove?.repair && !(updatePromptTokens && promptField
            && (first.assetMove || projectMoves.includes(first)))) return token;
          const move = resolve(path);
          return move ? `@asset{${encodeURIComponent(move.newPath)}}` : token;
        } catch { return token; }
      });
    }
    if (!item || typeof item !== 'object' || (Object.getPrototypeOf(item) !== Object.prototype && !Array.isArray(item))) return item;
    const original = item as Record<string, unknown>;
    const identityMove = (typeof original.assetId === 'string' ? repairs.get(original.assetId) : undefined)
      ?? resolve(typeof original.filePath === 'string' ? original.filePath : typeof original.path === 'string' ? original.path : undefined);
    // 旧位置后来放入了另一份资产：旧日志只修复原身份，不能挪走新文件的索引或标签。
    const assetId = relocationAssetId(identityMove);
    if (assetId && typeof original.assetId === 'string' && original.assetId !== assetId) return item;
    const imageMove = (typeof original.imageAssetId === 'string' ? repairs.get(original.imageAssetId) : undefined)
      ?? resolveUrl(original.imageUrl);
    const imageAssetId = relocationAssetId(imageMove);
    if (imageAssetId && typeof original.imageAssetId === 'string' && original.imageAssetId !== imageAssetId) return item;
    // 部分引用只存 URL。递归改写字符串前先核对持有这条 URL 的素材身份。
    if (hasFolderRename && !identityMove && typeof original.assetId === 'string') {
      for (const field of mediaUrlFields) {
        if (field === 'imageUrl' && typeof original.imageAssetId === 'string') continue;
        const urlMove = field === 'imageUrl' ? imageMove : resolveUrl(original[field]);
        const expected = urlMove?.folder?.project?.assetId;
        if (expected && original.assetId !== expected) return item;
      }
    }
    if (seen.has(item)) return seen.get(item);
    const next: Record<string, unknown> | unknown[] = Array.isArray(item) ? [] : {};
    seen.set(item, next);
    let changed = false;
    for (const [key, child] of Object.entries(item)) {
      const executable = key === 'prompt' || key === 'chatComposerDraft' || key === 'chatComposerLiveDraft'
        || key === 'chatComposerDrafts' || key === 'workflowInputs' || key === 'content' && original.role === 'user';
      const rewritten = visit(child, executable || (promptField && typeof child === 'string'));
      (next as Record<string, unknown>)[key] = rewritten;
      if (rewritten !== child) changed = true;
    }
    const record = item as Record<string, unknown>;
    if (imageMove && typeof record.imageAssetId === 'string' && !Array.isArray(next)) {
      next.imageRelativePath = imageMove.relativePath;
      if (imageMove.assetMove?.repair) next.imageUrl = imageMove.assetUrl;
      changed = true;
    }
    const move = identityMove;
    if (move && !Array.isArray(next)) {
      if (move.assetMove) {
        if ('fingerprint' in record && 'assetId' in record) {
          next.rootPath = move.assetMove.rootPath;
          next.source = move.assetMove.source;
          next.relativePath = move.relativePath;
          next.mtimeMs = move.assetMove.mtimeMs;
          next.fingerprint = `${move.assetMove.totalBytes}:${move.assetMove.mtimeMs}`;
          next.size = move.assetMove.totalBytes;
          next.status = 'online';
          next.updatedAt = Date.now();
          if (move.assetMove.source === 'project') next.projectId = move.assetMove.projectId;
          else delete next.projectId;
          if (move.assetMove.repair) next.contentDigest = move.assetMove.digest;
        } else {
          // 此路径以全局资产根目录为基准，不能交给项目目录解析。
          if (move.assetMove.repair && typeof record.type !== 'string'
            && ('relativePath' in record || ['imageUrl', 'audioUrl', 'videoUrl', 'url'].some((field) => field in record))) next.relativePath = move.relativePath;
          else delete next.relativePath;
          if (move.assetMove.repair) {
            const preferred = typeof record.type === 'string' ? record.type.includes('video') ? 'videoUrl'
              : record.type.includes('audio') ? 'audioUrl' : 'imageUrl'
              : 'url' in record ? 'url' : 'audioUrl' in record ? 'audioUrl' : 'imageUrl';
            for (const field of ['imageUrl', 'audioUrl', 'videoUrl', 'url']) {
              const currentPath = typeof record[field] === 'string' ? localMediaUrlToPath(record[field] as string) : undefined;
              if (currentPath && pathKey(currentPath) === pathKey(move.oldPath)
                || field === preferred && field in record && record[field] === undefined) next[field] = move.assetUrl;
            }
            if ('relativePath' in record || 'filePath' in record || ['imageUrl', 'audioUrl', 'videoUrl', 'url'].some((field) => field in record)) next[preferred] = move.assetUrl;
            if (typeof record.filePath === 'string') next.filePath = move.newPath;
          }
        }
      } else if ('relativePath' in record || 'filePath' in record) next.relativePath = move.relativePath;
      if (move.ownerId && 'assetId' in record) delete next.assetId;
      if ('fileName' in record) next.fileName = move.newPath.replace(/\\/g, '/').split('/').pop();
      if (typeof record.filePath === 'string') renameTitles(record, next, move);
      changed = true;
    }
    if (scope && !Array.isArray(next) && typeof record.relativePath === 'string' && !record.artifactId
      && !record.nativeRootImage && !record.nativeRootVideo) {
      const matched = projectMoves.find(candidate => {
        const file = candidate.folder!.project!;
        return (record.storageRootRef ?? scope.defaultRootRef) === file.storageRootRef
          && (!record.assetId || record.assetId === file.assetId) && matchesRelative(record.relativePath, candidate)
          && (!record.filePath || typeof record.filePath === 'string' && pathKey(record.filePath) === pathKey(candidate.oldPath));
      });
      if (matched) {
        const relativePath = matched.folder!.project!.relativePath;
        next.relativePath = relativePath;
        if ('fileName' in record) next.fileName = relativePath.split('/').at(-1);
        for (const key of mediaUrlFields) {
          if (matchesRelative(record[key], matched)) next[key] = relativePath;
        }
        renameTitles(record, next, matched);
        changed = true;
      }
    }
    const result = changed ? next : item;
    seen.set(item, result);
    return result;
  };
  return visit(value) as T;
}

function collectRelocationReferences(value: unknown): Set<string> | null {
  const references = new Set<string>();
  const seen = new WeakSet<object>();
  const active = new WeakSet<object>();
  let indexable = true;
  const visit = (item: unknown): void => {
    if (typeof item === 'string') {
      references.add(item);
      references.add(pathKey(item));
      const local = localMediaUrlToPath(item);
      if (local) references.add(pathKey(local));
      for (const token of item.matchAll(/@asset\{([^}\r\n]+)\}/g)) {
        try { references.add(pathKey(decodeURIComponent(token[1]))); } catch { /* 不猜测损坏 token。 */ }
      }
      return;
    }
    if (!item || typeof item !== 'object'
      || (Object.getPrototypeOf(item) !== Object.prototype && !Array.isArray(item))) return;
    if (active.has(item)) { indexable = false; return; }
    if (seen.has(item)) return;
    seen.add(item);
    active.add(item);
    for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(item))) {
      // 有访问器或循环引用就沿用原执行顺序，索引本身不额外触发 getter。
      if (!('value' in descriptor)) { indexable = false; break; }
      visit(descriptor.value);
      if (!indexable) break;
    }
    active.delete(item);
  };
  visit(value);
  return indexable ? references : null;
}

function relocateJournalReferences<T>(value: T, moves: readonly MediaRelocation[], pending: readonly MediaRelocation[]): T {
  if (!moves.length) return value;
  // 只有一条日志时直接执行，省掉额外建立索引的开销。
  let references = moves.length > 1 ? collectRelocationReferences(value) : null;
  let current = value;
  for (const move of moves) {
    if (references && !references.has(pathKey(move.oldPath)) && !(move.assetMove?.repair && references.has(move.assetMove.assetId))
      && (move.oldAssetUrl === undefined || !references.has(move.oldAssetUrl))) continue;
    const next = move.ownerId
      ? relocateOwnedMediaReferences(current, move, move.ownerId)
      : relocateMediaReferences(current, [move], pending.some((entry) => entry.oldPath === move.oldPath
        && entry.newPath === move.newPath && entry.assetMove?.assetId === move.assetMove?.assetId));
    if (references && next !== current) {
      // 旧索引项最多让无效规则多跑一遍；补上可能新写入的字符串，就不用再扫整条记录。
      const added = collectRelocationReferences([move, move.newPath.replace(/\\/g, '/').split('/').pop(),
        move.assetMove ? `${move.assetMove.totalBytes}:${move.assetMove.mtimeMs}` : undefined, 'online']);
      if (added) for (const reference of added) references.add(reference);
      else references = null;
    }
    current = next;
  }
  return current;
}

/** Read the relocation journal inside the writer's transaction so stale saves cannot resurrect old paths. */
export function withRelocatedMedia<T>(tx: IDBTransaction, value: T, write: (next: T, journalVersion: number) => void): void {
  const request = tx.objectStore(STORE_METADATA).get(JOURNAL_ID);
  request.onsuccess = () => write(relocateJournalReferences(value, request.result?.moves ?? [], request.result?.pending ?? []),
    relocationJournalVersion(request.result));
}

export function relocateOwnedMediaReferences<T>(value: T, move: MediaRelocation, nodeId: string): T {
  const visit = (item: unknown): unknown => {
    if (!item || typeof item !== 'object') return item;
    if (Array.isArray(item)) {
      const next = item.map(visit);
      return next.some((child, index) => child !== item[index]) ? next : item;
    }
    if (Object.getPrototypeOf(item) !== Object.prototype) return item;
    const record = item as Record<string, unknown>;
    if (record.id === nodeId || record.nodeId === nodeId) return relocateMediaReferences(item, [{ ...move, ownerId: nodeId }]);
    let changed = false;
    const next = Object.fromEntries(Object.entries(record).map(([key, child]) => {
      const result = visit(child);
      if (result !== child) changed = true;
      return [key, result];
    }));
    return changed ? next : item;
  };
  return visit(value) as T;
}

export async function persistMediaRelocation(move: MediaRelocation, sharedNodeId?: string): Promise<void> {
  if (move.assetMove?.assetId.startsWith('na2-')) throw new Error('旧素材移动不能改写新项目恢复身份');
  const db = await openDB();
  const stores = STORES.filter((name) => db.objectStoreNames.contains(name));
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([...stores, STORE_METADATA], 'readwrite');
    const journal = tx.objectStore(STORE_METADATA).get(JOURNAL_ID);
    journal.onsuccess = () => {
      const moves = [...(journal.result?.moves ?? []), { ...move, ownerId: sharedNodeId }];
      const pending = [...(journal.result?.pending ?? []), { ...move, ownerId: sharedNodeId }];
      tx.objectStore(STORE_METADATA).put({ id: JOURNAL_ID, moves, pending });
      // 与旧索引、移动日志原子入队。项目打开时只需读取该作品未投递的条目。
      for (const owner of move.folder?.owners ?? []) {
        const id = folderQueueKey(owner);
        const store = tx.objectStore(STORE_METADATA);
        const queue = store.get(id);
        queue.onsuccess = () => {
          const entry = { ...move, folder: { ...move.folder, owners: [owner] } };
          store.put({ id, moves: [...(queue.result?.moves ?? []), entry] });
        };
      }
      if (move.assetMove && !move.assetMove.repair) {
        const directory = move.newPath.replace(/\\/g, '/').split('/').slice(0, -1).join('/');
        tx.objectStore(STORE_METADATA).delete(copyPlanKey(move.assetMove.assetId, move.oldPath, directory));
      }
      for (const name of move.assetMove ? [...stores, STORE_METADATA] : stores) {
        const store = tx.objectStore(name);
        const request = store.openCursor(name === STORE_METADATA
          ? IDBKeyRange.bound('asset-image:', 'asset-image:\uffff', true) : undefined);
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return;
          const value = sharedNodeId ? relocateOwnedMediaReferences(cursor.value, move, sharedNodeId)
            : relocateMediaReferences(cursor.value, [move]);
          if (value !== cursor.value) {
            if (typeof store.keyPath === 'string' && value[store.keyPath] !== cursor.value[store.keyPath]) {
              cursor.delete();
              store.put(value);
            } else cursor.update(value);
          }
          cursor.continue();
        };
      }
    };
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('文件引用迁移失败'));
  });
  if (move.projectId === GLOBAL_ASSET_MOVE_DOMAIN) globalAssetMoveRevision++;
}

/** 明确选择并验证过的失效文件一起重连；旧索引、目标占用及引用迁移共享同一事务。 */
export async function persistAssetRepairBatch(
  moves: readonly MediaRelocation[], expected: readonly { assetId: string; path: string; fingerprint: string; contentDigest?: string }[],
  options: DramaAssetWriteOptions = {},
): Promise<void> {
  assertDramaAssetWriteCurrent(options);
  if (!moves.length || moves.length !== expected.length || moves.length > 500
    || moves.some((move) => !move.assetMove?.repair || !move.assetMove.assetId)
    || new Set(moves.map((move) => move.assetMove?.assetId)).size !== moves.length
    || new Set(moves.map((move) => mediaFileAllocationKey(move.newPath))).size !== moves.length) throw new Error(t('修复批次无效'));
  const db = await openDB();
  assertDramaAssetWriteCurrent(options);
  const stores = STORES.filter((name) => db.objectStoreNames.contains(name));
  return new Promise((resolve, reject) => {
    const tx = db.transaction([...stores, STORE_METADATA], 'readwrite');
    let failure: unknown;
    const fail = (error: unknown) => { failure ??= error; try { tx.abort(); } catch { /* 等待既有终态。 */ } };
    const abort = () => fail(new DOMException(t('素材修复已取消'), 'AbortError'));
    options.signal?.addEventListener('abort', abort, { once: true });
    const cleanup = () => options.signal?.removeEventListener('abort', abort);
    tx.oncomplete = () => { cleanup(); resolve(); };
    tx.onerror = tx.onabort = () => { cleanup(); reject(failure ?? tx.error ?? new Error(t('素材修复保存失败'))); };
    const indexes = tx.objectStore('assetIndex').getAll();
    indexes.onsuccess = () => {
      try {
        assertDramaAssetWriteCurrent(options);
        const records = indexes.result as Array<{ assetId: string; path: string; fingerprint: string; contentDigest?: string }>;
        for (const before of expected) {
          const current = records.find((entry) => entry.assetId === before.assetId);
          const move = moves.find((entry) => entry.assetMove?.assetId === before.assetId);
          if (!current || !move || pathKey(current.path) !== pathKey(before.path) || current.fingerprint !== before.fingerprint || current.contentDigest !== before.contentDigest
            || records.some((entry) => entry.assetId !== before.assetId && mediaFileAllocationKey(entry.path) === mediaFileAllocationKey(move.newPath))) throw new Error(t('素材身份或位置已变化，请重新预览'));
        }
        const journal = tx.objectStore(STORE_METADATA).get(JOURNAL_ID);
        journal.onsuccess = () => {
          try {
            assertDramaAssetWriteCurrent(options);
            tx.objectStore(STORE_METADATA).put({ id: JOURNAL_ID, moves: [...(journal.result?.moves ?? []), ...moves], pending: journal.result?.pending ?? [] });
            for (const name of [...stores, STORE_METADATA]) {
              const store = tx.objectStore(name);
              const request = store.openCursor();
              request.onsuccess = () => {
                const cursor = request.result;
                if (!cursor) return;
                if (name === STORE_METADATA && !isMutableRelocationMetadata(cursor.primaryKey)) { cursor.continue(); return; }
                const value = relocateMediaReferences(cursor.value, moves);
                if (value !== cursor.value) {
                  if (typeof store.keyPath === 'string' && value[store.keyPath] !== cursor.value[store.keyPath]) { cursor.delete(); store.put(value); }
                  else cursor.update(value);
                }
                cursor.continue();
              };
            }
          } catch (error) { fail(error); }
        };
      } catch (error) { fail(error); }
    };
  });
}

interface RelocationJournal { moves: MediaRelocation[]; pending: MediaRelocation[] }

/** 文件清理与各目录库的投递进度独立。另一作品可能在数日后才再次打开。 */
export async function pendingFolderRelocations(projectId: string): Promise<MediaRelocation[]> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE_METADATA).objectStore(STORE_METADATA).get(folderQueueKey(projectId));
    request.onsuccess = () => resolve(request.result?.moves ?? []);
    request.onerror = () => reject(request.error);
  });
}

export async function acknowledgeFolderRelocations(projectId: string, ids: ReadonlySet<string>) {
  const db = await openDB();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_METADATA, 'readwrite');
    const store = tx.objectStore(STORE_METADATA);
    const id = folderQueueKey(projectId);
    const request = store.get(id);
    request.onsuccess = () => {
      const row: { moves: MediaRelocation[] } | undefined = request.result;
      if (!row) return;
      const moves = row.moves.filter(move => !move.folder || !ids.has(move.folder.id));
      if (moves.length) store.put({ id, moves });
      else store.delete(id);
    };
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('文件引用投递记录保存失败'));
  });
}

/** 日志只追加，每条移动在登记和完成时各计一次；旧日志也能读出同一版本。 */
function relocationJournalVersion(row?: RelocationJournal): number {
  const registered = row?.moves?.length ?? 0;
  return registered + (registered - (row?.pending?.length ?? 0));
}

export async function readPendingMediaRelocations(projectId: string): Promise<{ moves: MediaRelocation[]; version: number }> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE_METADATA).objectStore(STORE_METADATA).get(JOURNAL_ID);
    request.onsuccess = () => resolve({ moves: (request.result?.pending ?? []).filter((move: MediaRelocation) => move.projectId === projectId),
      version: relocationJournalVersion(request.result) });
    request.onerror = () => reject(request.error);
  });
}

export async function pendingMediaRelocations(projectId: string): Promise<MediaRelocation[]> {
  return (await readPendingMediaRelocations(projectId)).moves;
}

/** 关闭的画布可能仍持有旧路径。只承认已完成、同一身份和同一内容的唯一移动链。 */
export async function completedAssetMoveForPath(path: string) {
  const db = await openDB();
  const journal = await new Promise<{ moves: MediaRelocation[]; pending: MediaRelocation[] } | undefined>((resolve, reject) => {
    const read = db.transaction(STORE_METADATA).objectStore(STORE_METADATA).get(JOURNAL_ID);
    read.onsuccess = () => resolve(read.result);
    read.onerror = () => reject(read.error);
  });
  if (!Array.isArray(journal?.moves) || !Array.isArray(journal.pending)) return;
  const steps = new Map<string, MediaRelocation | null>();
  for (const move of journal.moves) {
    if (typeof move?.oldPath !== 'string') return;
    const key = pathKey(move.oldPath);
    steps.set(key, steps.has(key) ? null : move);
  }
  for (const move of journal.pending) {
    if (typeof move?.oldPath !== 'string') return;
    steps.set(pathKey(move.oldPath), null);
  }
  let key = pathKey(path);
  const sources: string[] = [];
  let last: MediaRelocation['assetMove'];
  let target = '';
  while (steps.has(key)) {
    const move = steps.get(key);
    const proof = move?.assetMove;
    if (!proof?.assetId || move?.projectId !== GLOBAL_ASSET_MOVE_DOMAIN || proof.repair
      || !/^[a-f0-9]{64}$/.test(proof.digest) || !Number.isSafeInteger(proof.totalBytes) || proof.totalBytes < 0
      || typeof move.newPath !== 'string' || !move.newPath
      || last && (last.assetId !== proof.assetId || last.digest !== proof.digest || last.totalBytes !== proof.totalBytes)) return;
    steps.set(key, null);
    sources.push(move.oldPath);
    last = proof;
    target = move.newPath;
    key = pathKey(target);
  }
  if (last) return { sources, target, assetId: last.assetId, digest: last.digest, totalBytes: last.totalBytes };
}

/** 旧路径仍用于修复迟到的保存，不能再分配给另一份项目文件。 */

export const isNativeClipboardImageArtifact = (value: unknown): value is string => typeof value === 'string'
  && /^native-(?:clipboard|manual)-image-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);

export interface NativeNamedImagePlacement {
  id: string; projectId: string; rootRef: string; ownerNodeId: string; artifactId: string;
  sha256: string; bytes: number; paths: string[];
  /** Only an ordinary, project-private asset may be bound to a manual placement. */
  indexedAssetId?: string;
}
export function isOrdinaryNamedImageAssetId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
}
export function matchesNamedImageAsset(row: NativeNamedImagePlacement, record: AssetIndexRecord | undefined): record is AssetIndexRecord {
  return !!record && row.indexedAssetId === record.assetId && record.source === 'project'
    && (record.projectId === row.projectId || /^c2-[a-f0-9-]{36}$/.test(record.projectId ?? ''))
    && record.relativePath === row.paths[0] && record.size === row.bytes
    && !!record.rootPath && mediaFileAllocationKey(record.path) === mediaFileAllocationKey(record.rootPath + '/' + row.paths[0]);
}
const NAMED_IMAGE_PLACEMENTS = 'native-named-image-placement:';
const INDEXED_IMAGE_PLACEMENTS = 'native-indexed-image-placement:';
const indexedImageKey = (assetId: string) => INDEXED_IMAGE_PLACEMENTS + assetId;
const namedPrefix = (projectId = '') => NAMED_IMAGE_PLACEMENTS + (projectId ? projectId + ':' : '');
const namedRange = (projectId?: string) => IDBKeyRange.bound(namedPrefix(projectId), namedPrefix(projectId) + '\uffff');
const placementPathKey = (path: string) => path.normalize('NFC').toLowerCase();

function readPlacement(value: unknown): NativeNamedImagePlacement {
  const item = value as NativeNamedImagePlacement;
  if (!item || !/^p2-[a-f0-9-]{36}$/.test(item.projectId) || !/^r2-[a-f0-9-]{36}$/.test(item.rootRef)
    || !item.ownerNodeId || !(isNativeClipboardImageArtifact(item.artifactId) || /^native-media-[a-f0-9-]{36}(?:-[1-9]\d{0,2})?$/.test(item.artifactId))
    || item.id !== namedPrefix(item.projectId) + item.artifactId
    || !/^[a-f0-9]{64}$/.test(item.sha256) || !Number.isSafeInteger(item.bytes) || item.bytes < 1
    || item.indexedAssetId !== undefined && (!isOrdinaryNamedImageAssetId(item.indexedAssetId) || !item.artifactId.startsWith('native-manual-image-'))
    || !Array.isArray(item.paths) || !item.paths.length || item.paths.length > 128
    || !item.paths.every(isNativePlacedImagePath)) throw new Error('Invalid generated image placement journal');
  return item;
}

/** Strict write-ahead placement. Old locators remain reserved. The generated
 * result bytes and the original task/output receipts are never rewritten. */
export async function prepareNamedImagePlacement(input: Omit<NativeNamedImagePlacement, 'id' | 'paths'>,
  source: string, target: string, registerSource: boolean | 'manual' = false, expectedIndex?: AssetIndexRecord): Promise<void> {
  const db = await openDB();
  const id = namedPrefix(input.projectId) + input.artifactId;
  const manual = input.artifactId.startsWith('native-manual-image-');
  if (registerSource && (!isNativeClipboardImageArtifact(input.artifactId) || source !== target
    || (registerSource === 'manual') !== manual || !manual && source.includes('/'))) {
    throw new Error('Invalid local image provenance');
  }
  const proposed = readPlacement({ ...input, id, paths: source === target ? [source] : [source, target] });
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(input.indexedAssetId ? [STORE_METADATA, STORE_ASSET_INDEX] : STORE_METADATA, 'readwrite', { durability: 'strict' });
    const store = tx.objectStore(STORE_METADATA);
    const request = store.getAll(namedRange(input.projectId));
    const binding = input.indexedAssetId && store.get(indexedImageKey(input.indexedAssetId));
    const index = input.indexedAssetId && tx.objectStore(STORE_ASSET_INDEX).get(input.indexedAssetId);
    let failure: unknown;
    const write = () => {
      if (request.readyState !== 'done' || index && index.readyState !== 'done' || binding && binding.readyState !== 'done') return;
      try {
        const rows = (request.result as unknown[]).map(readPlacement);
        const current = rows.find((row) => row.id === id);
        if (input.indexedAssetId) {
          const raw = index && index.result as AssetIndexRecord | undefined;
          if (!raw || !matchesNamedImageAsset(current ?? proposed, raw)
            || expectedIndex && (raw.path !== expectedIndex.path || raw.projectId !== expectedIndex.projectId
              || raw.fingerprint !== expectedIndex.fingerprint || raw.relativePath !== expectedIndex.relativePath)
            || binding && binding.result && indexedNamedImagePlacement([binding.result], input.indexedAssetId)?.id !== id)
            throw new Error('Indexed image ownership changed');
        }
        if (current && current.indexedAssetId !== input.indexedAssetId) throw new Error('Indexed image identity changed');
        if (isNativeClipboardImageArtifact(input.artifactId) && (registerSource ? Boolean(current) : !current)) {
          throw new Error('Missing or repeated clipboard image provenance');
        }
        if (current && (current.ownerNodeId !== input.ownerNodeId || current.rootRef !== input.rootRef
          || current.bytes !== input.bytes || current.sha256 !== input.sha256
          || !current.paths.some((path) => placementPathKey(path) === placementPathKey(source)))) {
          throw new Error('Generated image placement changed');
        }
        const proposedPaths = new Set([source, target].map(placementPathKey));
        if (rows.some((row) => row.id !== id && row.rootRef === input.rootRef
          && row.paths.some((path) => proposedPaths.has(placementPathKey(path))))) {
          throw new Error('An unrelated generated image already owns this path');
        }
        const paths = [...new Map([...(current?.paths ?? []), ...proposed.paths]
          .map((path) => [placementPathKey(path), path])).values()];
        const next = readPlacement({ ...proposed, paths });
        store.put(next);
        if (next.indexedAssetId) store.put({ id: indexedImageKey(next.indexedAssetId), placement: next });
      } catch (error) { failure = error; tx.abort(); }
    };
    request.onsuccess = write;
    if (index) index.onsuccess = write;
    if (binding) binding.onsuccess = write;
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(failure ?? tx.error ?? new Error('Could not record generated image placement'));
  });
}

export async function listNamedImagePlacements(projectId: string): Promise<NativeNamedImagePlacement[]> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_METADATA);
    const request = tx.objectStore(STORE_METADATA).getAll(namedRange(projectId));
    tx.oncomplete = () => {
      try { resolve((request.result as unknown[]).map(readPlacement)); } catch (error) { reject(error); }
    };
    tx.onabort = () => reject(tx.error ?? new Error('Could not read generated image placement'));
  });
}

export function readIndexedNamedImagePlacements(tx: IDBTransaction, assetId?: string): IDBRequest {
  return tx.objectStore(STORE_METADATA).getAll(assetId ? IDBKeyRange.only(indexedImageKey(assetId)) : IDBKeyRange.bound(INDEXED_IMAGE_PLACEMENTS, INDEXED_IMAGE_PLACEMENTS + '\uffff'));
}

export function indexedNamedImagePlacement(rows: unknown[], assetId: string): NativeNamedImagePlacement | undefined {
  const key = indexedImageKey(assetId);
  const matches = rows.flatMap((raw) => {
    const entry = raw as { id?: string; placement?: unknown };
    if (entry?.id !== key) return [];
    const row = readPlacement(entry.placement);
    if (row.indexedAssetId !== assetId) throw new Error('Indexed image placement identity mismatch');
    return [row];
  });
  if (matches.length > 1) throw new Error('Ambiguous indexed image placement');
  return matches[0];
}

export async function retiredMediaPaths(): Promise<ReadonlySet<string>> {
  const db = await openDB();
  const snapshot = await new Promise<{ paths: Set<string>; placements: NativeNamedImagePlacement[] }>((resolve, reject) => {
    const tx = db.transaction(STORE_METADATA);
    const store = tx.objectStore(STORE_METADATA);
    const request = store.get(JOURNAL_ID);
    const placed = store.getAll(namedRange());
    const paths = new Set<string>();
    request.onsuccess = () => {
      const moves: unknown = request.result === undefined ? [] : request.result?.moves;
      if (!Array.isArray(moves) || moves.some((move) => !move || typeof move.oldPath !== 'string' || !move.oldPath.trim())) {
        reject(new Error('文件引用迁移记录损坏，停止分配文件名'));
        tx.abort();
        return;
      }
      for (const move of moves) paths.add(mediaFileAllocationKey(move.oldPath));
    };
    tx.oncomplete = () => {
      try { resolve({ paths, placements: (placed.result as unknown[]).map(readPlacement) }); }
      catch (error) { reject(error); }
    };
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('读取文件引用迁移记录失败'));
  });
  if (snapshot.placements.length) {
    const { getNativeProjectOwner, getProjectDataDir } = await import('../fs/core');
    const roots = new Map<string, string>();
    for (const row of snapshot.placements) {
      let directory = roots.get(row.projectId);
      if (!directory && getNativeProjectOwner(row.projectId) === row.projectId) {
        const registered = await getProjectDataDir(row.projectId);
        if (registered) { directory = registered; roots.set(row.projectId, directory); }
      }
      if (directory) for (const path of row.paths) snapshot.paths.add(mediaFileAllocationKey(directory + '/' + path));
    }
  }
  return snapshot.paths;
}

export async function completeMediaRelocation(move: MediaRelocation): Promise<void> {
  const db = await openDB();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_METADATA, 'readwrite');
    const request = tx.objectStore(STORE_METADATA).get(JOURNAL_ID);
    request.onsuccess = () => {
      if (request.result) tx.objectStore(STORE_METADATA).put({ ...request.result,
        pending: request.result.pending.filter((item: MediaRelocation) => item.oldPath !== move.oldPath || item.newPath !== move.newPath) });
    };
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
  if (move.projectId === GLOBAL_ASSET_MOVE_DOMAIN) globalAssetMoveRevision++;
}
