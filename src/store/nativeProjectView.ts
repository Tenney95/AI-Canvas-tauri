/** 新结构的轻量导航投影；这里只供 Store 展示，不能作为持久化或授权凭据。 */
import type { CanvasProject } from '../types';
import type { EpisodeContent, EpisodeRecord } from '../types/project';
import type { ProjectCatalogEntry } from '../services/projectModelRouter';
import type { readNativeProjectView } from '../services/nativeProjectNavigation';
import { resolveProjectModelSettings } from '../services/projectModelSettings';
import { configValuesEqual } from '../services/configPatch';
import { remapStoryGraphBindings } from '../services/projectTransfer/projectExchangeDomain';

export interface NativeProjectViewBinding {
  readonly projectId: string;
  readonly episodeId: string | null;
  readonly canvasId: string | null;
  readonly orderRank?: number;
  /** 分集元数据版本，与显示集号、画布版本和正文版本分别计数。 */
  readonly episodeRevision?: number;
  /** 仅已加载分集具有正文版本，包括正文为空的分集。 */
  readonly episodeContentRevision?: number;
}

export type NativeProjectViewItem = CanvasProject & { nativeView: NativeProjectViewBinding };

/** 目录只含成员关系与分集元数据版本，正文版本在独立读取时核对。 */
export function matchesNativeProjectCatalogBinding(view: NativeProjectViewBinding | undefined, catalog: NativeProjectViewBinding | undefined): boolean {
  if (!view || !catalog) return view === catalog;
  return view.projectId === catalog.projectId && view.episodeId === catalog.episodeId
    && view.canvasId === catalog.canvasId && view.orderRank === catalog.orderRank && view.episodeRevision === catalog.episodeRevision;
}

export function needsNativeEpisodeContent(project: CanvasProject | null | undefined): boolean {
  const binding = (project as NativeProjectViewItem | undefined)?.nativeView;
  return !!binding?.episodeId && binding.episodeContentRevision === undefined;
}

export function applyNativeEpisodeContent(item: NativeProjectViewItem, content: EpisodeContent): NativeProjectViewItem {
  if (item.nativeView.episodeId !== content.episodeId) throw new Error('新项目分集正文与导航身份不一致');
  return { ...item, episodeOutline: content.outline, episodeScript: content.script, episodeScriptFile: content.scriptFile,
    episodeCreative: content.creative, episodeAssetRoster: content.assetRoster,
    nativeView: { ...item.nativeView, episodeContentRevision: content.revision } };
}

/** 输入按 orderRank 排列；旧新结构记录可能无集号或有重复，只在视图中避让，不改原记录。 */
export function nativeEpisodeDisplayNumbers(ordered: readonly Pick<EpisodeRecord, 'displayNo'>[]): number[] {
  const desired = ordered.map((episode, index) => episode.displayNo ?? index + 1);
  const counts = new Map<number, number>();
  for (const number of desired) counts.set(number, (counts.get(number) ?? 0) + 1);
  // 原本不冲突的编号先预留，不能被前面的重复号避让时占用。
  const reserved = new Set(desired.filter((number) => counts.get(number) === 1));
  const used = new Set<number>();
  let nextFree = 1;
  return desired.map((candidate, index) => {
    let number = candidate;
    if (used.has(number)) {
      number = index + 1;
      while (used.has(nextFree) || reserved.has(nextFree)) nextFree += 1;
      if (used.has(number) || reserved.has(number)) number = nextFree;
    }
    used.add(number);
    return number;
  });
}

/** 保留现有画布 ID 导航合同，同时显式保存真正的项目和分集身份。 */
export function projectNativeCatalogEntry(entry: Extract<ProjectCatalogEntry, { dataModel: 'native' }>): NativeProjectViewItem[] {
  const { project, episodes, canvasIds } = entry;
  if (project.kind === 'standalone') {
    const canvasId = canvasIds[0];
    if (episodes.length || entry.episodeIds.length || canvasIds.length !== 1 || !canvasId) throw new Error('新项目画布关系不完整');
    return [{ id: canvasId, name: project.name, createdAt: project.createdAt, updatedAt: project.updatedAt, exchangeEpoch: project.epoch,
      dataFolder: project.dataFolder, settings: project.defaultSettings,
      nativeView: { projectId: project.id, episodeId: null, canvasId } }];
  }
  const ordered = [...episodes].sort((left, right) => left.orderRank - right.orderRank);
  const knownCanvases = new Set(canvasIds), knownEpisodes = new Set(entry.episodeIds);
  if (ordered.length !== canvasIds.length || ordered.length !== entry.episodeIds.length
    || knownCanvases.size !== canvasIds.length || knownEpisodes.size !== entry.episodeIds.length
    || new Set(ordered.map((item) => item.id)).size !== ordered.length
    || new Set(ordered.map((item) => item.canvasId)).size !== ordered.length
    || ordered.some((item) => item.projectId !== project.id || !knownEpisodes.has(item.id) || !knownCanvases.has(item.canvasId))) {
    throw new Error('新剧集画布关系不完整');
  }
  const owner: NativeProjectViewItem = { id: project.id, name: project.name, createdAt: project.createdAt,
    updatedAt: project.updatedAt, exchangeEpoch: project.epoch, dataFolder: project.dataFolder, settings: project.defaultSettings,
    nativeView: { projectId: project.id, episodeId: null, canvasId: null } };
  const numbers = nativeEpisodeDisplayNumbers(ordered);
  return [owner, ...ordered.map((episode, index): NativeProjectViewItem => ({
    id: episode.canvasId, parentId: project.id, name: episode.name, createdAt: episode.createdAt,
    updatedAt: episode.updatedAt, exchangeEpoch: episode.epoch, dataFolder: project.dataFolder, episodeNo: numbers[index],
    settings: resolveProjectModelSettings(project.defaultSettings, episode.settingsPolicy),
    ...(episode.creationProfile ? { creationProfile: episode.creationProfile } : {}),
    ...(episode.teamProfileOverride ? { teamProfileOverride: episode.teamProfileOverride } : {}),
    nativeView: { projectId: project.id, episodeId: episode.id, canvasId: episode.canvasId, orderRank: episode.orderRank,
      episodeRevision: episode.revision },
  }))];
}

/** 把已核验的当前画布和正文补入导航视图，不把该投影作为存储记录。 */
export function hydrateNativeProjectView(
  entry: Extract<ProjectCatalogEntry, { dataModel: 'native' }>,
  loaded: NonNullable<Awaited<ReturnType<typeof readNativeProjectView>>>,
): NativeProjectViewItem[] {
  const { selection, content, episodeContent } = loaded;
  const orderedEpisodes = [...entry.episodes].sort((a, b) => a.orderRank - b.orderRank);
  if (!configValuesEqual(selection.project, entry.project) || !configValuesEqual(selection.episodes, orderedEpisodes)
    || content.projectId !== entry.project.id
    || (selection.episode?.id !== episodeContent?.episodeId && (selection.episode !== null || episodeContent !== null))) {
    throw new Error('新项目正文与导航身份不一致');
  }
  const canvasByEpisode = new Map(entry.episodes.map((episode) => [episode.id, episode.canvasId]));
  const series = entry.project.kind === 'series' || content.originalWork || content.script !== undefined || content.storyGraph ? {
    ...(content.originalWork ? { originalWork: content.originalWork } : {}),
    ...(content.script !== undefined ? { script: content.script } : {}),
    ...(content.storyGraph ? { storyGraph: remapStoryGraphBindings(content.storyGraph,
      (id) => canvasByEpisode.get(id) ?? id, (asset) => asset.id) } : {}),
  } : undefined;
  const view = projectNativeCatalogEntry(entry);
  if (selection.canvas && !view.some((item) => item.nativeView.canvasId === selection.canvas?.id)) {
    throw new Error('新项目画布与导航身份不一致');
  }
  return view.map((viewItem) => {
    const item = !viewItem.parentId && series ? { ...viewItem, series } : viewItem;
    if (item.nativeView.episodeId) return episodeContent?.episodeId === item.nativeView.episodeId
      ? applyNativeEpisodeContent(item, episodeContent) : item;
    const creative = item.nativeView.canvasId === selection.canvas?.id ? content.standaloneCreative : undefined;
    if (!creative) return item;
    return { ...item,
      ...(creative.outline !== undefined ? { episodeOutline: creative.outline } : {}),
      ...(creative.script !== undefined ? { episodeScript: creative.script } : {}),
      ...(creative.scriptFile ? { episodeScriptFile: creative.scriptFile } : {}),
      ...(creative.creative ? { episodeCreative: creative.creative } : {}),
      ...(creative.assetRoster ? { episodeAssetRoster: creative.assetRoster } : {}),
      ...('creationProfile' in creative && creative.creationProfile ? { creationProfile: creative.creationProfile } : {}),
      ...('teamProfileOverride' in creative && creative.teamProfileOverride ? { teamProfileOverride: creative.teamProfileOverride } : {}),
    };
  });
}
