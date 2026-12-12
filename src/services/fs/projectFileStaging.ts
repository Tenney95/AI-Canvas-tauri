import { mediaFileAllocationKey } from '../indexedDb/mediaRelocations';
import { isChatImageFileName } from '../../utils/chatImageReference';
import { getNativeProjectOwner } from './core';
import { usesTrashPath } from './undoTrashJournal';

// 同一进程里尚未交给画布的文件不能成为另一笔导入或去重保存的原件。
const owners = new Map<string, ProjectFileStaging>();

export function canReuseProjectFile(path: string, staging?: ProjectFileStaging): boolean {
  const owner = owners.get(mediaFileAllocationKey(path));
  return !owner || owner === staging;
}

/** 同一次发布共用暂存；普通导入只能回收本次独占创建且确认没有引用的文件。 */
export function stageImportFiles(projectId: string): ProjectFileStaging {
  const owner = getNativeProjectOwner(projectId);
  let guard: ReturnType<typeof import('./nativeNodeTrash').createNativeNodeTrashGuard> | undefined;
  return new ProjectFileStaging(async (path) => {
    if (getNativeProjectOwner(projectId) !== owner) return;
    // 聊天附件名也可由其他会话或未持久化的草稿持有，留给存储体检。
    if (isChatImageFileName(path.split(/[\\/]/).at(-1) ?? '')) return;
    if (owner) guard ??= import('./nativeNodeTrash').then((fs) => fs.createNativeNodeTrashGuard(projectId, []));
    const references = await guard;
    if (references && usesTrashPath(path, references.references)) return;
    // 仅在失败回收时加载画布依赖，避免文件服务初始化时反向初始化 Store。
    const [{ moveToUndoTrash }, { useAppStore }, { collectKeepPaths }, { isNodeMediaCopySource }] = await Promise.all([
      import('../fileService'), import('../../store/useAppStore'), import('../../store/store.nodes'), import('../nodeMediaCopy'),
    ]);
    await moveToUndoTrash(path, projectId, async () => {
      if (getNativeProjectOwner(projectId) !== owner || references && !await references.isCurrent()) return false;
      const live = useAppStore.getState();
      return !isNodeMediaCopySource(path) && !usesTrashPath(path, collectKeepPaths(live.nodes, new Set(), live.messages));
    });
  });
}

export function nativeProjectImportOptions(projectId: string | null) {
  if (!projectId || !getNativeProjectOwner(projectId)) return;
  return { reuseExistingProjectFile: true, deduplicateByContent: true, staging: stageImportFiles(projectId) };
}

/** 只登记独占创建成功的文件。回滚先返回时，仍在进行的写入自行补办回收。 */
export class ProjectFileStaging {
  private readonly created = new Set<string>();
  private readonly recycle: (path: string) => Promise<void>;
  private discarded = false;

  constructor(recycle: (path: string) => Promise<void>) {
    this.recycle = recycle;
  }

  async write(path: string, writeNew: (markCreated: () => void) => Promise<unknown>): Promise<void> {
    const key = mediaFileAllocationKey(path);
    if (this.discarded || owners.has(key)) throw new Error('素材暂存已失效，请重新导入');
    owners.set(key, this);
    let created = false;
    try { await writeNew(() => { created = true; }); }
    catch (error) {
      if (created) await this.recycleFile(path);
      else owners.delete(key);
      throw error;
    }
    if (this.discarded) await this.recycleFile(path);
    else this.created.add(path);
  }

  commit(): void {
    for (const path of this.created) owners.delete(mediaFileAllocationKey(path));
    this.created.clear();
  }

  async discard(): Promise<void> {
    this.discarded = true;
    for (const path of this.created) await this.recycleFile(path);
    this.created.clear();
  }

  private async recycleFile(path: string): Promise<void> {
    try { await this.recycle(path); }
    catch { console.warn('[资源导入] 未能确认回收，文件留待存储体检'); }
    finally { owners.delete(mediaFileAllocationKey(path)); }
  }
}
