import { openDB, STORE_METADATA } from '../indexedDb/schema';
import { joinPath } from './core';
import { sha256Hex } from './projectFiles';
import { isNativeNamedVideoPath, isNativePlacedImagePath, readNativeRootMediaProof } from '../ai/nativeMedia/nativeMediaContentPath';
import { hasC0ControlCharacters } from '../../utils/controlCharacters';

const normalizePath = (path: string): string => path.replace(/\\/g, '/').replace(/^\/\/\?\/UNC\//i, '//')
  .replace(/^\/\/\?\//, '').replace(/\/+$/, '');

export function trashPathKey(path: string): string {
  const normalized = normalizePath(path);
  return /^(?:[a-z]:\/|\/\/)/i.test(normalized) ? normalized.toLowerCase() : normalized;
}

/** Windows 盘符和 UNC 忽略大小写，POSIX 保留大小写。 */
export function isPathInsideDir(filePath: string, dirPath: string): boolean {
  const path = trashPathKey(filePath), directory = trashPathKey(dirPath);
  return !!directory && path.startsWith(`${directory}/`) && !path.includes('\0')
    && !path.split('/').some((part) => part === '.' || part === '..');
}

export function usesTrashPath(filePath: string, references: ReadonlySet<string>): boolean {
  const path = trashPathKey(filePath);
  for (const reference of references) {
    if (trashPathKey(reference) === path || isPathInsideDir(reference, path) || isPathInsideDir(path, reference)) return true;
  }
  return false;
}

interface NativeNodeFile {
  projectId: string;
  bytes: number;
  sha256: string;
}

interface JournalRow {
  id: string;
  originalRelativePath: string;
  stagedName: string;
  nativeFile?: NativeNodeFile;
}

export interface UndoTrashEntry {
  id: string;
  root: string;
  originalPath: string;
  stagedPath: string;
  stagedAt: number;
  nativeFile?: NativeNodeFile;
}

const prefix = (directory: string) => `undo-trash-v1:${encodeURIComponent(trashPathKey(directory))}:`;
// 新记录按目录摘要查询，项目重开时无需扫描其他工程，也不把绝对路径写入键。
async function nodeFilePrefix(directory: string): Promise<string | undefined> {
  const key = trashPathKey(directory);
  if (!/^\/(?!\/)/.test(key) || !key.endsWith('/.trash')) return;
  const digest = await sha256Hex(new TextEncoder().encode(key));
  return `undo-native-node-v1:${digest}:`;
}
const nativeNodeTrashName = /^native-node-(\d{1,16})-[a-f0-9]{64}-[a-f0-9]{64}$/;
const storageCleanupRelativeDirectory = 'AppData/StorageCleanup';
export const storageCleanupDirectory = (root: string): string => joinPath(root, storageCleanupRelativeDirectory);
const activeMoves = new Set<string>();
const shortUndoTrashName = /^\d+-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const isUndoTrashName = (name: string): boolean => shortUndoTrashName.test(name) || /^\d+-[a-f0-9-]{36}-[^/\\\0]+$/i.test(name);

const uuid = '[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}';
const nativeImageTrashName = new RegExp(`^native-image-${uuid}\\.(?:png|jpg|jpeg|webp|gif|svg|avif|bmp|tif|tiff|heic|heif)$`);
const nativeVideoTrashName = new RegExp(`^native-video-${uuid}\\.(?:mp4|mov|mkv|webm)$`);
const ownerId = new RegExp(`^p2-${uuid}$`);
const canvasIdPattern = new RegExp(`^c2-${uuid}$`);
const storageId = new RegExp(`^r2-${uuid}$`);
const artifactId = new RegExp(`^native-media-${uuid}(?:-[1-9][0-9]{0,2})?$`);
// Preserve the original durable key. One artifact can have at most one recovery location.
const nativeMediaTrashKey = (projectId: string, artifact: string) => `undo-native-image-v1:${projectId}:${artifact}`;

export interface NativeMediaTrashIntent {
  projectId: string;
  canvasId: string;
  nodeId: string;
  rootRef: string;
  artifactId: string;
  originalRelativePath: string;
  stagedName: string;
  sha256: string;
  bytes: number;
}

function isNativeMediaTrashIntent(value: NativeMediaTrashIntent): boolean {
  return !!value && ownerId.test(value.projectId) && storageId.test(value.rootRef) && artifactId.test(value.artifactId)
    && canvasIdPattern.test(value.canvasId) && typeof value.nodeId === 'string' && value.nodeId.length > 0
    && value.nodeId.length <= 256 && !hasC0ControlCharacters(value.nodeId)
    && typeof value.stagedName === 'string'
    && (isNativePlacedImagePath(value.originalRelativePath) && nativeImageTrashName.test(value.stagedName)
      || isNativeNamedVideoPath(value.originalRelativePath) && nativeVideoTrashName.test(value.stagedName))
    && value.originalRelativePath.split('.').at(-1)?.toLowerCase() === value.stagedName.split('.').at(-1)
    && !!readNativeRootMediaProof({ bytes: value.bytes, sha256: value.sha256 });
}

/** Identities and relative locations only. Never persist the filesystem root or allow generic restore. */
export async function readNativeMediaTrashIntent(projectId: string, artifact: string): Promise<NativeMediaTrashIntent | undefined> {
  if (!ownerId.test(projectId) || !artifactId.test(artifact)) throw new Error('生成文件回收身份无效');
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_METADATA, 'readonly');
    const key = nativeMediaTrashKey(projectId, artifact);
    const request = tx.objectStore(STORE_METADATA).get(key);
    tx.oncomplete = () => {
      const row = request.result as (NativeMediaTrashIntent & { id: string }) | undefined;
      if (!row) resolve(undefined);
      else if (row.id === key && row.projectId === projectId && row.artifactId === artifact && isNativeMediaTrashIntent(row)) resolve(row);
      else reject(new Error('生成文件回收记录无效'));
    };
    tx.onabort = () => reject(tx.error ?? new Error('生成文件回收记录读取失败'));
  });
}

/** Include recovery locations whose output history may already have scrolled past the retention limit. */
export async function listNativeMediaTrashIntents(projectId: string, canvasId: string): Promise<NativeMediaTrashIntent[]> {
  if (!ownerId.test(projectId) || !canvasIdPattern.test(canvasId)) throw new Error('生成文件回收身份无效');
  const db = await openDB(), start = nativeMediaTrashKey(projectId, '');
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_METADATA, 'readonly');
    const request = tx.objectStore(STORE_METADATA).getAll(IDBKeyRange.bound(start, `${start}\uffff`));
    tx.oncomplete = () => {
      const rows = request.result as (NativeMediaTrashIntent & { id: string })[];
      if (rows.some((row) => !isNativeMediaTrashIntent(row) || row.projectId !== projectId
        || row.id !== nativeMediaTrashKey(projectId, row.artifactId))) {
        reject(new Error('生成文件回收记录无效'));
        return;
      }
      resolve(rows.filter((row) => row.canvasId === canvasId));
    };
    tx.onabort = () => reject(tx.error ?? new Error('生成文件回收记录读取失败'));
  });
}

/** Must be called while holding the native project mutation fence, before receiving the move. */
export async function prepareNativeMediaTrashIntent(intent: NativeMediaTrashIntent): Promise<void> {
  if (!isNativeMediaTrashIntent(intent)) throw new Error('生成文件回收记录无效');
  const { projectId, canvasId, nodeId, rootRef, artifactId, originalRelativePath, stagedName, bytes, sha256 } = intent;
  const row = { id: nativeMediaTrashKey(projectId, artifactId), projectId, canvasId, nodeId, rootRef, artifactId, originalRelativePath, stagedName, bytes, sha256 };
  await writeJournal((store) => { store.add(row); });
}

export const isUndoTrashMoveActive = (entry: UndoTrashEntry): boolean => activeMoves.has(entry.id);

function toEntry(directory: string, row: JournalRow, nativePrefix?: string): UndoTrashEntry {
  const normalized = directory.replace(/\\/g, '/').replace(/\/+$/, '');
  const suffix = normalized.endsWith(`/${storageCleanupRelativeDirectory}`) ? `/${storageCleanupRelativeDirectory}` : '/.trash';
  const root = normalized.endsWith(suffix) ? normalized.slice(0, -suffix.length) : '';
  const { originalRelativePath, stagedName, nativeFile } = row;
  if (!root || typeof originalRelativePath !== 'string' || !originalRelativePath || originalRelativePath.split('/').some((part) => !part || part === '..' || part === '.' || part.toLowerCase() === '.trash')
    || isPathInsideDir(joinPath(root, originalRelativePath), storageCleanupDirectory(root))
    || typeof stagedName !== 'string' || /[\\:\0]/.test(originalRelativePath)
    || row.id !== (nativePrefix ?? prefix(directory)) + stagedName) throw new Error('节点暂存记录无效');
  let stagedAt: number;
  if (nativePrefix) {
    const match = nativeNodeTrashName.exec(stagedName);
    if (!match || !nativeFile || typeof nativeFile.projectId !== 'string' || !ownerId.test(nativeFile.projectId)
      || !readNativeRootMediaProof({ bytes: nativeFile.bytes, sha256: nativeFile.sha256 })) throw new Error('附件暂存记录无效');
    stagedAt = Number(match[1]);
  } else {
    if (nativeFile !== undefined || !isUndoTrashName(stagedName)
      || !shortUndoTrashName.test(stagedName) && !stagedName.endsWith(`-${originalRelativePath.split('/').at(-1)}`)) throw new Error('节点暂存记录无效');
    stagedAt = Number(stagedName.split('-')[0]);
  }
  if (!Number.isSafeInteger(stagedAt)) throw new Error('节点暂存记录无效');
  return { id: row.id, root, originalPath: joinPath(root, originalRelativePath), stagedPath: joinPath(directory, stagedName), stagedAt,
    ...(nativeFile && { nativeFile }) };
}

export async function readUndoTrashEntries(directory: string): Promise<UndoTrashEntry[]> {
  const [db, nativePrefix] = await Promise.all([openDB(), nodeFilePrefix(directory)]);
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_METADATA, 'readonly');
    const read = (start: string) => tx.objectStore(STORE_METADATA).getAll(IDBKeyRange.bound(start, `${start}\uffff`));
    const request = read(prefix(directory));
    const native = nativePrefix && read(nativePrefix);
    tx.oncomplete = () => {
      try {
        const entries = (request.result as JournalRow[]).map((row) => toEntry(directory, row));
        if (native) for (const row of native.result as JournalRow[]) entries.push(toEntry(directory, row, nativePrefix));
        resolve(entries);
      } catch (error) { reject(error); }
    };
    tx.onabort = () => reject(tx.error ?? new Error('节点暂存记录读取失败'));
  });
}

async function writeJournal(update: (store: IDBObjectStore) => void): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_METADATA, 'readwrite', { durability: 'strict' });
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('节点暂存记录保存失败'));
    if (tx.durability !== 'strict') { tx.abort(); return; }
    update(tx.objectStore(STORE_METADATA));
  });
}

export async function stageUndoTrashMove(directory: string, originalRelativePath: string, stagedName: string,
  move: (entry: UndoTrashEntry) => Promise<boolean>, nativeFile?: NativeNodeFile): Promise<boolean> {
  const nativePrefix = nativeFile && await nodeFilePrefix(directory);
  const row = { id: (nativePrefix ?? prefix(directory)) + stagedName, originalRelativePath, stagedName,
    ...(nativeFile && { nativeFile: { projectId: nativeFile.projectId, bytes: nativeFile.bytes, sha256: nativeFile.sha256 } }) };
  const entry = toEntry(directory, row, nativePrefix);
  activeMoves.add(entry.id);
  try {
    // 先提交原路径身份。移动失败时也保留意图，因为 IPC 失败时文件可能已经移动。
    await writeJournal((store) => { store.add(row); });
    const moved = await move(entry);
    if (!moved) await forgetUndoTrashEntry(entry);
    return moved;
  } finally { activeMoves.delete(entry.id); }
}

export async function forgetUndoTrashEntry(entry: UndoTrashEntry): Promise<void> {
  await writeJournal((store) => { store.delete(entry.id); });
}

/** 暂存的目录可以包含整组素材，逐文件清理时要核对该文件的原位置。 */
export function originalUndoTrashPath(entry: UndoTrashEntry, path: string): string | undefined {
  if (trashPathKey(path) === trashPathKey(entry.stagedPath)) return entry.originalPath;
  if (!isPathInsideDir(path, entry.stagedPath)) return undefined;
  return joinPath(entry.originalPath, normalizePath(path).slice(normalizePath(entry.stagedPath).length + 1));
}

export function relativeUndoTrashPath(path: string, directory: string): string | undefined {
  return isPathInsideDir(path, directory) ? normalizePath(path).slice(normalizePath(directory).length + 1) : undefined;
}

export function isUndoTrashPathProtected(path: string, directory: string, entries: readonly UndoTrashEntry[],
  references: ReadonlySet<string>): boolean {
  const top = relativeUndoTrashPath(path, directory)?.split('/')[0];
  // These belong to the receipt-aware lane, never generic cleanup or its expiry policy.
  if (top && (nativeImageTrashName.test(top.toLowerCase()) || nativeVideoTrashName.test(top.toLowerCase())
    || nativeNodeTrashName.test(top.toLowerCase()))) return true;
  const entry = top && entries.find((item) => trashPathKey(item.stagedPath) === trashPathKey(joinPath(directory, top)));
  if (!entry) return !top || isUndoTrashName(top);
  const original = originalUndoTrashPath(entry, path);
  return isUndoTrashMoveActive(entry) || !original || usesTrashPath(original, references);
}
