/**
 * projectFiles — 校验项目相对引用并读写不可变项目文件。
 */
import { invoke } from '@tauri-apps/api/core';
import {
  exists,
  lstat,
  mkdir,
  readFile,
  writeFile,
} from '@tauri-apps/plugin-fs';
import { AGENT_PROJECT_WORKSPACE_DIRECTORY } from '../../utils/agentProjectWorkspace';
import { PROJECT_CINEMA_LIBRARY_DIRECTORY } from '../../utils/projectArchivePaths';
import { normalizeDirectorProjectRelativePath } from '../director/directorSceneSchema';
import {
  ensureProjectDataDir,
  getNativeProjectOwner,
  getProjectDataDir,
  isTauriEnv,
  joinPath,
  notifyProjectDiskChanged,
} from './core';

const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const PROJECT_FILE_REFERENCE_KEYS = new Set(['relativePath', 'sha256', 'bytes']);
const IS_WINDOWS = typeof navigator !== 'undefined' && /^win/i.test(navigator.platform || '');

export interface ProjectFileReference {
  relativePath: string;
  sha256: string;
  bytes: number;
}

export interface ImmutableWriteResult extends ProjectFileReference {
  created: boolean;
}

export class ProjectFileError extends Error {
  readonly name = 'ProjectFileError';
  readonly code = 'DIRECTOR_PROJECT_FILE_INVALID';
}

const immutableWriteLocks = new Map<string, Promise<void>>();

function fail(message: string): never {
  throw new ProjectFileError(message);
}

function objectValue(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(`${label} 必须是对象`);
  }
  return value as Record<string, unknown>;
}

function assertKnownKeys(value: Record<string, unknown>, allowed: Set<string>, label: string): void {
  const unknown = Object.keys(value).find((key) => !allowed.has(key));
  if (unknown) fail(`${label} 包含不支持的字段: ${unknown}`);
}

export function assertSafeProjectRelativePath(value: unknown): string {
  try {
    return normalizeDirectorProjectRelativePath(value);
  } catch {
    fail('项目文件路径不安全');
  }
}

export function assertProjectFileReference(value: unknown, maxBytes: number): ProjectFileReference {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) fail('项目文件大小上限无效');
  const raw = objectValue(value, '项目文件引用');
  assertKnownKeys(raw, PROJECT_FILE_REFERENCE_KEYS, '项目文件引用');
  const relativePath = assertSafeProjectRelativePath(raw.relativePath);
  if (typeof raw.sha256 !== 'string' || !SHA256_PATTERN.test(raw.sha256)) {
    fail(`项目文件 ${relativePath} 的 SHA-256 无效`);
  }
  if (!Number.isSafeInteger(raw.bytes) || (raw.bytes as number) <= 0) {
    fail(`项目文件 ${relativePath} 的字节数无效`);
  }
  if ((raw.bytes as number) > maxBytes) {
    fail(`项目文件 ${relativePath} 超过当前验证上限`);
  }
  return {
    relativePath,
    sha256: raw.sha256,
    bytes: raw.bytes as number,
  };
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = Uint8Array.from(bytes);
  return sha256OwnedBytes(copy);
}

async function sha256OwnedBytes(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  if (!globalThis.crypto?.subtle) fail('当前环境不支持 SHA-256 校验');
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes.buffer);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** 按字节视图比较内容，不包含文件访问、哈希或场景绑定。 */
export function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

async function checkedInfo(path: string, relativePath: string, expected: 'file' | 'directory') {
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(path);
  } catch {
    fail(`项目文件 ${relativePath} 无法读取`);
  }
  if (info.isSymlink) fail(`项目文件 ${relativePath} 不允许使用符号链接`);
  if (expected === 'file' && !info.isFile) fail(`项目文件 ${relativePath} 不是普通文件`);
  if (expected === 'directory' && !info.isDirectory) fail(`项目文件 ${relativePath} 的父路径不是目录`);
  return info;
}

async function checkedExists(path: string, relativePath: string): Promise<boolean> {
  try {
    return await exists(path);
  } catch {
    fail(`项目路径 ${relativePath} 无法访问`);
  }
}

async function ensureCheckedProjectRoot(projectId: string): Promise<string> {
  if (!isTauriEnv()) fail('Director 项目文件持久化仅在桌面版可用');
  let root;
  try {
    root = await ensureProjectDataDir(projectId);
  } catch {
    fail('无法定位 Director 项目目录');
  }
  if (!root) fail('无法定位 Director 项目目录');
  await checkedInfo(root, '.', 'directory');
  return root;
}

// 同一画布的一批镜头只共享正在进行的原生目录查询。完成即释放，不缓存路径或文件。
const pendingReadRoots = new Map<string, Promise<string | null>>();

function locateReadRoot(projectId: string, owner?: string): Promise<string | null> {
  if (!owner) return getProjectDataDir(projectId);
  const key = projectId + '\n' + owner;
  const pending = pendingReadRoots.get(key);
  if (pending) return pending;

  const lookup = getProjectDataDir(projectId).catch(async (error: unknown) => {
    const message = error instanceof Error ? error.message : error;
    if ((error instanceof Error && error.name === 'AbortError')
      || (message !== '文件任务队列已满，请稍后重试' && message !== '存储探测繁忙，请稍后重试')
      || getNativeProjectOwner(projectId) !== owner) throw error;
    // 其他素材正在占用目录探测队列时，只重试一次只读查询。写入和权限失败均不重试。
    await new Promise(resolve => setTimeout(resolve, 250));
    if (getNativeProjectOwner(projectId) !== owner) throw error;
    return getProjectDataDir(projectId);
  }).finally(() => pendingReadRoots.delete(key));
  pendingReadRoots.set(key, lookup);
  return lookup;
}

async function getCheckedProjectRoot(projectId: string, mode: 'verified' | 'bounded'): Promise<string> {
  if (!isTauriEnv()) fail('Director 项目文件持久化仅在桌面版可用');
  // 普通素材直接定位各自的项目目录。仅按摘要读取的不可变文件可共享在途查询。
  const currentOwner = () => mode === 'verified' ? getNativeProjectOwner(projectId) : undefined;
  const owner = currentOwner();
  let root;
  try {
    root = await locateReadRoot(projectId, owner);
  } catch {
    fail('无法定位 Director 项目目录');
  }
  if (currentOwner() !== owner) fail('无法定位 Director 项目目录');
  if (!root || !(await checkedExists(root, '.'))) fail('Director 项目目录不存在');
  await checkedInfo(root, '.', 'directory');
  if (currentOwner() !== owner) fail('无法定位 Director 项目目录');
  return root;
}

async function ensureCheckedParents(root: string, relativePath: string): Promise<void> {
  const parentSegments = relativePath.split('/').slice(0, -1);
  let current = root;
  for (let index = 0; index < parentSegments.length; index += 1) {
    current = joinPath(current, parentSegments[index]);
    const displayPath = parentSegments.slice(0, index + 1).join('/');
    if (!(await checkedExists(current, displayPath))) {
      try {
        await mkdir(current, { recursive: false });
      } catch {
        if (!(await checkedExists(current, displayPath))) fail(`无法创建项目目录 ${displayPath}`);
      }
    }
    await checkedInfo(current, displayPath, 'directory');
  }
}

/** Keep temporary transfers outside the ordinary attachment scan, even during an export or a crash. */
export async function prepareModelDownload(projectId: string) {
  const root = await ensureCheckedProjectRoot(projectId);
  const relativePath = `${PROJECT_CINEMA_LIBRARY_DIRECTORY}/pending-model-${crypto.randomUUID()}.glb`;
  await ensureCheckedParents(root, relativePath);
  return { relativePath, destinationPath: joinPath(root, relativePath) };
}

async function checkExistingParents(root: string, relativePath: string): Promise<void> {
  const parentSegments = relativePath.split('/').slice(0, -1);
  let current = root;
  for (let index = 0; index < parentSegments.length; index += 1) {
    current = joinPath(current, parentSegments[index]);
    const displayPath = parentSegments.slice(0, index + 1).join('/');
    if (!(await checkedExists(current, displayPath))) fail(`项目目录 ${displayPath} 不存在`);
    await checkedInfo(current, displayPath, 'directory');
  }
}

async function readVerifiedFromRoot(
  root: string,
  reference: ProjectFileReference,
): Promise<Uint8Array> {
  await checkExistingParents(root, reference.relativePath);
  const target = joinPath(root, reference.relativePath);
  if (!(await checkedExists(target, reference.relativePath))) {
    fail(`项目文件 ${reference.relativePath} 不存在`);
  }
  const info = await checkedInfo(target, reference.relativePath, 'file');
  if (!Number.isSafeInteger(info.size) || info.size !== reference.bytes) {
    fail(`项目文件 ${reference.relativePath} 的字节数不匹配`);
  }
  let bytes;
  try {
    bytes = await readFile(target);
  } catch {
    fail(`项目文件 ${reference.relativePath} 无法读取`);
  }
  return verifyProjectBytes(bytes, reference);
}

async function verifyProjectBytes(bytes: Uint8Array<ArrayBuffer>, reference: ProjectFileReference): Promise<Uint8Array> {
  if (bytes.byteLength !== reference.bytes) {
    fail(`项目文件 ${reference.relativePath} 的字节数不匹配`);
  }
  if (await sha256OwnedBytes(bytes) !== reference.sha256) {
    fail(`项目文件 ${reference.relativePath} 的 SHA-256 不匹配`);
  }
  return bytes;
}

function isAgentWorkspaceFile(reference: ProjectFileReference): boolean {
  return reference.relativePath.toLowerCase().startsWith(`${AGENT_PROJECT_WORKSPACE_DIRECTORY}/`);
}

function assertWorkspaceOwner(projectId: string, owner: string | undefined): void {
  if (getNativeProjectOwner(projectId) !== owner) fail('项目任务材料归属已变化');
}

// 隐藏工作目录不在通用文件权限内。原生命令只接收归属项目和不可变引用，失败时不得改走普通文件接口。
async function accessAgentWorkspace(
  owner: string, reference: ProjectFileReference, data?: Uint8Array,
): Promise<unknown> {
  try {
    const request = data === undefined ? { action: 'read' }
      : { action: 'write', data: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data) };
    return await invoke('access_native_agent_workspace', { projectId: owner, reference, request });
  } catch (cause) {
    throw new ProjectFileError('项目任务材料不可用或与引用不一致', { cause });
  }
}

async function withImmutableWriteLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = immutableWriteLocks.get(key) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(operation);
  const settled = current.then(() => undefined, () => undefined);
  immutableWriteLocks.set(key, settled);
  try {
    return await current;
  } finally {
    if (immutableWriteLocks.get(key) === settled) immutableWriteLocks.delete(key);
  }
}

export async function writeImmutableProjectFile(input: {
  projectId: string;
  reference: ProjectFileReference;
  data: Uint8Array;
  maxBytes: number;
  /** 调用方的运行时租约；不序列化、不代替路径/摘要验证。 */
  assertCurrent?: () => void;
}): Promise<ImmutableWriteResult> {
  const reference = assertProjectFileReference(input.reference, input.maxBytes);
  const { projectId } = input;
  const agentWorkspace = isAgentWorkspaceFile(reference);
  const owner = agentWorkspace ? getNativeProjectOwner(projectId) : undefined;
  const data = Uint8Array.from(input.data);
  if (data.byteLength !== reference.bytes || await sha256Hex(data) !== reference.sha256) {
    fail(`项目文件 ${reference.relativePath} 的待写入内容与引用不匹配`);
  }

  return withImmutableWriteLock(`${projectId}\n${reference.relativePath}`, async () => {
    input.assertCurrent?.();
    if (agentWorkspace) assertWorkspaceOwner(projectId, owner);
    const root = await ensureCheckedProjectRoot(projectId);
    input.assertCurrent?.();
    if (agentWorkspace) assertWorkspaceOwner(projectId, owner);
    if (IS_WINDOWS && agentWorkspace) {
      await invoke('prepare_project_agent_workspace', { projectDir: root, nativeProjectId: owner });
      input.assertCurrent?.();
      assertWorkspaceOwner(projectId, owner);
    }
    if (owner) {
      const created = await accessAgentWorkspace(owner, reference, data);
      input.assertCurrent?.();
      assertWorkspaceOwner(projectId, owner);
      if (typeof created !== 'boolean') fail('项目任务材料写入回执无效');
      return { ...reference, created };
    }
    await ensureCheckedParents(root, reference.relativePath);
    input.assertCurrent?.();
    const target = joinPath(root, reference.relativePath);

    if (await checkedExists(target, reference.relativePath)) {
      const existing = await readVerifiedFromRoot(root, reference);
      input.assertCurrent?.();
      if (!bytesEqual(existing, data)) fail(`项目文件 ${reference.relativePath} 存在不可变内容冲突`);
      return { ...reference, created: false };
    }

    input.assertCurrent?.();
    try {
      await writeFile(target, data, { createNew: true });
    } catch {
      if (!(await checkedExists(target, reference.relativePath))) {
        fail(`项目文件 ${reference.relativePath} 写入失败`);
      }
      const existing = await readVerifiedFromRoot(root, reference);
      input.assertCurrent?.();
      if (!bytesEqual(existing, data)) fail(`项目文件 ${reference.relativePath} 存在不可变内容冲突`);
      return { ...reference, created: false };
    }

    const persisted = await readVerifiedFromRoot(root, reference);
    input.assertCurrent?.();
    if (!bytesEqual(persisted, data)) fail(`项目文件 ${reference.relativePath} 写后复核失败`);
    if (!agentWorkspace) notifyProjectDiskChanged();
    return { ...reference, created: true };
  });
}

export async function readVerifiedProjectFile(input: {
  projectId: string;
  reference: ProjectFileReference;
  maxBytes: number;
}): Promise<Uint8Array> {
  const reference = assertProjectFileReference(input.reference, input.maxBytes);
  const { projectId } = input;
  const agentWorkspace = isAgentWorkspaceFile(reference);
  const owner = agentWorkspace ? getNativeProjectOwner(projectId) : undefined;
  const root = await getCheckedProjectRoot(projectId, 'verified');
  if (agentWorkspace) assertWorkspaceOwner(projectId, owner);
  if (owner) {
    const content = await accessAgentWorkspace(owner, reference);
    if (typeof content !== 'string') fail('项目任务材料读取回执无效');
    const bytes = await verifyProjectBytes(new TextEncoder().encode(content), reference);
    assertWorkspaceOwner(projectId, owner);
    return bytes;
  }
  return readVerifiedFromRoot(root, reference);
}

/** Read a content-addressed predecessor when its byte count is not stored in the child Scene. */
export async function readVerifiedProjectFileByHash(input: {
  projectId: string;
  relativePath: string;
  sha256: string;
  maxBytes: number;
}): Promise<{ data: Uint8Array; reference: ProjectFileReference }> {
  const relativePath = assertSafeProjectRelativePath(input.relativePath);
  if (!Number.isSafeInteger(input.maxBytes) || input.maxBytes <= 0) fail('项目文件大小上限无效');
  if (!SHA256_PATTERN.test(input.sha256)) fail(`项目文件 ${relativePath} 的 SHA-256 无效`);

  const root = await getCheckedProjectRoot(input.projectId, 'verified');
  await checkExistingParents(root, relativePath);
  const target = joinPath(root, relativePath);
  if (!(await checkedExists(target, relativePath))) fail(`项目文件 ${relativePath} 不存在`);
  const info = await checkedInfo(target, relativePath, 'file');
  if (!Number.isSafeInteger(info.size) || info.size <= 0 || info.size > input.maxBytes) {
    fail(`项目文件 ${relativePath} 超过当前验证上限`);
  }
  const reference = { relativePath, sha256: input.sha256, bytes: info.size };
  return {
    data: await readVerifiedFromRoot(root, reference),
    reference,
  };
}

/** 读取已绑定的项目素材，先检查目录和大小，再把字节交给调用方。 */
export async function readBoundedProjectFile(input: {
  projectId: string;
  relativePath: string;
  maxBytes: number;
}): Promise<Uint8Array> {
  const relativePath = assertSafeProjectRelativePath(input.relativePath);
  if (!Number.isSafeInteger(input.maxBytes) || input.maxBytes <= 0) fail('项目文件大小上限无效');
  const root = await getCheckedProjectRoot(input.projectId, 'bounded');
  await checkExistingParents(root, relativePath);
  const target = joinPath(root, relativePath);
  const info = await checkedInfo(target, relativePath, 'file');
  if (!Number.isSafeInteger(info.size) || info.size <= 0 || info.size > input.maxBytes) {
    fail('项目素材超过读取上限');
  }
  const data = await readFile(target);
  if (data.byteLength !== info.size || data.byteLength > input.maxBytes) fail('项目素材在读取期间发生变化');
  return data;
}
