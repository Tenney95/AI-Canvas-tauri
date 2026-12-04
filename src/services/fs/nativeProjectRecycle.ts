/** 整项目已删除后，凭本次确认的根目录和墓碑回执尝试系统回收。 */
import { invoke } from '@tauri-apps/api/core';
import { allowsNativeProjectRecoveryRecycle, listRetainedNativeProjectRecycles, restartRetainedNativeProjectRecycle,
  transitionNativeProjectRecycle } from '../indexedDb/nativeProjectRepository';
import { moveToTrash } from './trash';
import { assertNativeProjectRecycleReferences, NativeProjectRecoveryDependencyError } from './nativeProjectRecycleReferences';

export type NativeProjectRecycleResult = 'recycled' | 'retained' | 'retained-recovery-points' | 'unconfirmed';

export interface RetainedNativeProjectRecycleFolder {
  projectId: string;
  requestId: string;
  deletedAt: number;
  name: string;
}

/** 只解析既有根目录，读取失败时仍可删除项目记录。 */
export async function readNativeProjectRecycleRoot(projectId: string): Promise<string | undefined> {
  try {
    const root = await invoke<string>('resolve_native_project_media_root', { projectId });
    return typeof root === 'string' && root ? root : undefined;
  }
  catch { return undefined; }
}

export async function recycleRetiredNativeProjectDirectory(
  projectId: string, requestId: string, expectedRoot: string | undefined, assertCurrent: () => void,
): Promise<NativeProjectRecycleResult> {
  let recycling = false;
  let requestedSystemMove = false;
  try {
    if (!expectedRoot || await readNativeProjectRecycleRoot(projectId) !== expectedRoot) throw new Error('原素材目录不可用');
    const includeRecoveryPoints = await allowsNativeProjectRecoveryRecycle(projectId, requestId);
    const assertReferencesCurrent = await assertNativeProjectRecycleReferences(projectId, expectedRoot, includeRecoveryPoints);
    assertCurrent();
    recycling = await transitionNativeProjectRecycle(projectId, requestId, 'pending', 'recycling');
    if (!recycling) throw new Error('原回收记录已更新');
    assertCurrent();
    assertReferencesCurrent();
    requestedSystemMove = true;
    await moveToTrash(expectedRoot, { throwOnError: true, nativeProjectId: projectId });
  } catch (error) {
    // IPC 中断后若无法重新核对原位置，保留处理中状态，避免对后来出现的目录重试。
    if (requestedSystemMove && await readNativeProjectRecycleRoot(projectId) !== expectedRoot) return 'unconfirmed';
    await transitionNativeProjectRecycle(projectId, requestId, recycling ? 'recycling' : 'pending', 'retained').catch(() => false);
    return error instanceof NativeProjectRecoveryDependencyError ? 'retained-recovery-points' : 'retained';
  }
  const committed = await transitionNativeProjectRecycle(projectId, requestId, 'recycling', 'recycled').catch(() => false);
  return committed ? 'recycled' : 'unconfirmed';
}

/** 仅列出本机确认过且当前仍可按登记核对的项目目录。 */
export async function listRetainedNativeProjectRecycleFolders(): Promise<RetainedNativeProjectRecycleFolder[]> {
  const retained = await listRetainedNativeProjectRecycles();
  const folders: RetainedNativeProjectRecycleFolder[] = [];
  for (const entry of retained) {
    const root = await readNativeProjectRecycleRoot(entry.projectId);
    const name = root?.split(/[\\/]/).filter(Boolean).at(-1);
    if (name) folders.push({ ...entry, name });
  }
  return folders;
}

/** 用户重新确认一个具体的已删除项目后，才消费一次新的回收请求。 */
export async function recyclePreviouslyRetainedNativeProjectDirectory(projectId: string,
  previousRequestId: string): Promise<NativeProjectRecycleResult> {
  const root = await readNativeProjectRecycleRoot(projectId);
  if (!root) return 'retained';
  const requestId = crypto.randomUUID();
  if (!await restartRetainedNativeProjectRecycle(projectId, previousRequestId, requestId)) return 'retained';
  return recycleRetiredNativeProjectDirectory(projectId, requestId, root, () => {});
}
