/** 新结构项目打开时组合单画布与共享资料；旧项目仍使用原有导航路径。 */
import { configValuesEqual } from './configPatch';
import {
  readNativeEpisodeContent, readNativeProjectContent, readNativeProjectSelection,
  type NativeProjectOptions,
} from './indexedDb/nativeProjectRepository';

export async function readNativeProjectView(projectId: string, canvasId?: string,
  { beforeRevisionRetry, ...options }: NativeProjectOptions & { beforeRevisionRetry?: () => void } = {}) {
  let selection = await readNativeProjectSelection(projectId, canvasId, options);
  if (!selection) return null;
  const changed = () => new Error('项目在打开期间发生变化，请重新打开');
  for (let attempt = 0; ; attempt++) {
    const [shared, episode] = await Promise.all([
      readNativeProjectContent(projectId, options),
      selection.episode ? readNativeEpisodeContent(projectId, selection.episode.id, options) : Promise.resolve(null),
    ]);
    options.signal?.throwIfAborted();
    if (!shared || !configValuesEqual(shared.project, selection.project)
      || selection.episode && (!episode || !configValuesEqual(episode.project, selection.project)
        || !configValuesEqual(episode.episode, selection.episode))) throw changed();
    // 跨事务读取必须属于同一提交；后续保存仍须执行各域 CAS，不能把此快照当写入授权。
    if (shared.changeRevision === selection.changeRevision && (!episode || episode.changeRevision === selection.changeRevision)) {
      return { selection, content: shared.content, episodeContent: episode?.content ?? null };
    }

    // 目录工程补写输出历史也会推进版本。仅在导航仍有效时丢弃整组快照，重读一次同一画布。
    if (attempt || !beforeRevisionRetry || !canvasId || selection.canvas?.id !== canvasId
      || shared.changeRevision < selection.changeRevision || episode && episode.changeRevision < selection.changeRevision) throw changed();
    beforeRevisionRetry();
    const next = await readNativeProjectSelection(projectId, canvasId, options);
    if (!next || next.canvas?.id !== canvasId || next.changeRevision < Math.max(shared.changeRevision, episode?.changeRevision ?? 0)
      || !configValuesEqual(next.context, selection.context) || !configValuesEqual(next.project, selection.project)
      || !configValuesEqual(next.episodes, selection.episodes)) throw changed();
    selection = next;
  }
}
