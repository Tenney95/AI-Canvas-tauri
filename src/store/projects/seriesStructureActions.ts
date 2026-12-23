import { listEpisodes, seriesOwnerId } from '../store.utils';
import type { StoryGraph } from '../../types/storyGraph';
import { applyStoryGraphPatch } from '../../services/storyGraphService';
import {
  saveNativeProjectContent, convertNativeProjectToSeries, appendNativeEpisodesInOrder,
  readNativeProjectCapture, reorderNativeEpisodes,
} from '../../services/indexedDb/nativeProjectRepository';
import { readOccupiedProjectIds, resolveProjectModel } from '../../services/projectModelRouter';
import { nativeEpisodeDisplayNumbers, projectNativeCatalogEntry } from '../nativeProjectView';
import { configValuesEqual } from '../../services/configPatch';
import { remapStoryGraphBindings } from '../../services/projectTransfer/projectExchangeDomain';
import type { ProjectSlice, ProjectSliceGet, ProjectSliceSet, SeriesStructureContext } from '../store.projects';

export function createSeriesStructureActions(
  set: ProjectSliceSet,
  get: ProjectSliceGet,
  context: SeriesStructureContext,
): Pick<ProjectSlice,
  | 'addEpisodes'
  | 'addEpisode'
  | 'updateSeriesInfo'
  | 'updateStoryGraph'
  | 'moveEpisode'
> {
  const {
    nativeRuntime, nativeBinding, loadProjectCatalog, activateNativeProject, mutateNativeMetadata,
    writeNativeProjectText, serializeEpisodeCreativeWrite, rememberActiveProject,
    projectImportsApplying, getProjectSwitchSequence,
  } = context;

  return {
    addEpisodes: async (entries) => {
      const state = get();
      const currentId = state.currentProjectId;
      if (!currentId || entries.length === 0) return [];
      if (projectImportsApplying.has(currentId) || projectImportsApplying.has(seriesOwnerId(state.projects, currentId))) {
        get().showToast('项目正在更新分集结构，请稍后重试', 'error'); return [];
      }
      if (state.projectLoadStatus !== 'ready') {
        get().showToast('项目尚未成功加载，已阻止新增分集', 'error');
        return [];
      }
      const native = nativeBinding(state.projects.find((item) => item.id === currentId));
      const runtime = native ? nativeRuntime.get(get) : undefined;
      const sequence = getProjectSwitchSequence();
      const isCurrent = () => get().currentProjectId === currentId && getProjectSwitchSequence() === sequence
        && get().projectLoadStatus === 'ready' && nativeRuntime.get(get) === runtime;
      if (!native || !runtime || runtime.activeId !== currentId || state.switchingProjectName !== null
        || state.isCreatingProject || state.isReturningToStartPage) return [];
      // 当前画布必须先落盘：转成剧集和切集都会动到它，未保存的改动会丢。
      const saved = await get().saveCurrentProjectSilent();
      if (!isCurrent() || projectImportsApplying.has(native.projectId) || get().switchingProjectName !== null) return [];
      if (saved !== currentId) {
        get().showToast('当前画布保存失败，已取消新增分集', 'error');
        return [];
      }

      const assertCurrent = () => {
        if (!isCurrent()) throw new Error('项目已切换，停止新增分集');
      };
      const restoreView = async () => {
        try {
          assertCurrent();
          const catalog = await loadProjectCatalog();
          const entry = catalog.native.find((item) => item.project.id === native.projectId);
          if (!entry) throw new Error('项目目录不可用');
          const target = currentId === native.projectId && entry.canvasIds.length ? entry.canvasIds[0] : currentId;
          await activateNativeProject(set, get, entry, target, assertCurrent, target === currentId, runtime);
          if (target !== currentId) {
            rememberActiveProject(target);
            get().loadConversationsForProject(target).catch((e) => console.warn('[新增分集] 加载会话失败:', e));
            get().loadAgentTasksForProject(target).catch((e) => console.warn('[新增分集] 加载任务失败:', e));
          }
        } catch (error) {
          if (isCurrent()) {
            set({ projectLoadStatus: 'error', projectExecutionContext: null });
            get().showToast(error instanceof Error ? error.message : '项目恢复失败，请重新打开', 'error');
          }
        }
      };
      const created: string[] = [];
      projectImportsApplying.add(native.projectId);
      set({ switchingProjectName: '正在更新分集', projectExecutionContext: null });
      try {
        await runtime.tail;
        assertCurrent();
        const { selection } = runtime.loaded;
        const { project, canvas } = selection;
        const lastNo = project.kind === 'standalone' ? 1
          : nativeEpisodeDisplayNumbers(selection.episodes).reduce((max, number) => Math.max(max, number), 0);
        const append = entries.map((input, index) => ({ ...input, episodeId: `e2-${crypto.randomUUID()}`,
          canvasId: `c2-${crypto.randomUUID()}`, displayNo: lastNo + index + 1 }));
        if (project.kind === 'standalone' && !canvas) throw new Error('原画布不可用');
        const conversion = project.kind === 'standalone' && canvas ? { expectedCanvasId: canvas.id, expectedCanvasEpoch: canvas.epoch,
          expectedCanvasRevision: canvas.revision, expectedStandaloneRevision: runtime.loaded.content.standaloneCreative?.revision ?? 0,
          episodeId: `e2-${crypto.randomUUID()}`, name: project.name } : undefined;
        const candidates = append.flatMap((input) => [input.episodeId, input.canvasId]);
        if (conversion) candidates.push(conversion.episodeId);
        const occupied = await readOccupiedProjectIds(candidates);
        assertCurrent();
        if (conversion && occupied.has(conversion.episodeId)) throw new Error('分集身份已被占用');
        const conflict = append.findIndex((input) => occupied.has(input.episodeId) || occupied.has(input.canvasId));
        const prefix = conflict < 0 ? append : append.slice(0, conflict);
        for await (const canvasId of appendNativeEpisodesInOrder({ projectId: native.projectId, expectedProjectEpoch: project.epoch,
          episodes: prefix, conversion })) {
          created.push(canvasId);
          assertCurrent();
        }
        if (conflict >= 0) throw new Error('分集身份已被占用');
      } catch (error) {
        if (isCurrent()) {
          const reason = error instanceof Error ? error.message : '新增分集失败';
          get().showToast(created.length ? `只成功新增了 ${created.length} 集，${reason}` : reason, 'error');
        }
      } finally {
        try { await restoreView(); }
        finally {
          projectImportsApplying.delete(native.projectId);
          if (getProjectSwitchSequence() === sequence) set({ switchingProjectName: null });
        }
      }
      return created;
    },

    addEpisode: async (name) => {
      const sequence = getProjectSwitchSequence();
      const [id] = await get().addEpisodes([{ name }]);
      if (id && getProjectSwitchSequence() === sequence) await get().switchProject(id);
      return id;
    },

    updateSeriesInfo: async (info, options) => {
      if ('storyGraph' in info) throw new Error('故事关系图必须通过条件保存更新');
      const state = get();
      if (state.projectLoadStatus !== 'ready' || state.switchingProjectName !== null
        || state.isCreatingProject || state.isReturningToStartPage) {
        get().showToast('项目尚未成功加载，已阻止保存', 'error');
        return false;
      }
      const canvasProjectId = state.currentProjectId;
      if (!canvasProjectId) return false;
      const native = nativeBinding(state.projects.find((item) => item.id === canvasProjectId));
      if (!native) return false;
      if ('script' in info && !('originalWork' in info)) {
        const script = info.script;
        return writeNativeProjectText(get, native.projectId, async (runtime, isCurrent) => {
          const { selection, content } = runtime.loaded;
          const project = selection.project;
          const ownerId = project.kind === 'standalone' ? canvasProjectId : native.projectId;
          options?.assertCurrent?.();
          if (options?.expectedSeriesId !== undefined && options.expectedSeriesId !== ownerId
            || options?.expectedExchangeEpoch !== undefined && options.expectedExchangeEpoch !== project.epoch) {
            throw new Error('剧本所属项目已变化，已保留草稿');
          }
          if (options?.expectedScript !== undefined && (content.script ?? '') !== options.expectedScript) {
            throw new Error('剧本已变化，已保留草稿');
          }
          if (options?.expectedOriginalWork !== undefined
            && !configValuesEqual(options.expectedOriginalWork ?? undefined, content.originalWork)) throw new Error('原著引用已变化，请重新载入');
          const now = Date.now();
          const saved = await saveNativeProjectContent({ projectId: native.projectId, expectedProjectEpoch: project.epoch,
            expectedRevisions: { script: content.revisions.script }, patch: { script }, now });
          runtime.loaded = { ...runtime.loaded, content: saved.content, selection: { ...selection,
            project: { ...project, updatedAt: now }, changeRevision: saved.changeRevision } };
          if (isCurrent()) set((current) => ({ projects: current.projects.map((item) => item.id === ownerId
            ? { ...item, series: { ...item.series, script: saved.content.script }, updatedAt: now } : item) }));
        });
      }
      return mutateNativeMetadata(set, get, native, async ({ aggregate }) => {
        options?.assertCurrent?.();
        if (options?.expectedSeriesId !== undefined && options.expectedSeriesId !== native.projectId
          && !(aggregate.project.kind === 'standalone' && options.expectedSeriesId === canvasProjectId)) throw new Error('原著所属项目已变化');
        if (options?.expectedExchangeEpoch !== undefined && options.expectedExchangeEpoch !== aggregate.project.epoch) throw new Error('原著所属项目版本已变化');
        if (options?.expectedOriginalWork !== undefined
          && !configValuesEqual(options.expectedOriginalWork ?? undefined, aggregate.content.originalWork)) throw new Error('原著引用已变化，请重新载入');
        let current = aggregate;
        if (current.project.kind === 'standalone') {
          const canvas = current.canvas;
          if (!canvas) throw new Error('原画布不存在');
          const episodeId = `e2-${crypto.randomUUID()}`;
          if ((await resolveProjectModel(episodeId)).dataModel !== 'missing') throw new Error('分集身份已被占用');
          options?.assertCurrent?.();
          current = await convertNativeProjectToSeries({ projectId: native.projectId, expectedProjectEpoch: current.project.epoch,
            expectedCanvasId: canvas.id, expectedCanvasEpoch: canvas.epoch, expectedCanvasRevision: canvas.revision,
            expectedStandaloneRevision: current.content.standaloneCreative?.revision ?? 0, episodeId, name: '第 1 集' });
        }
        const patch: Parameters<typeof saveNativeProjectContent>[0]['patch'] = {};
        const expectedRevisions: Parameters<typeof saveNativeProjectContent>[0]['expectedRevisions'] = {};
        if ('originalWork' in info) { patch.originalWork = info.originalWork; expectedRevisions.source = current.content.revisions.source; }
        if ('script' in info) { patch.script = info.script; expectedRevisions.script = current.content.revisions.script; }
        if (Object.keys(patch).length) {
          options?.assertCurrent?.();
          await saveNativeProjectContent({ projectId: native.projectId, expectedProjectEpoch: current.project.epoch, expectedRevisions, patch });
        }
      }, false);
    },

    updateStoryGraph: async (seriesId, patch, expectedRevision, guards) => serializeEpisodeCreativeWrite(seriesId, async () => {
      const native = nativeBinding(get().projects.find((item) => item.id === seriesId));
      if (!native) throw new Error('故事关系图保存失败，请重新打开');
      let result: StoryGraph | undefined;
      const saved = await mutateNativeMetadata(set, get, native, async ({ aggregate }) => {
        guards?.signal?.throwIfAborted(); guards?.assertCurrent?.();
        if (guards?.expectedExchangeEpoch !== undefined && guards.expectedExchangeEpoch !== aggregate.project.epoch) throw new Error('故事图所属项目版本已变化');
        const byEpisode = new Map(aggregate.episodes.map((item) => [item.id, item.canvasId]));
        const byCanvas = new Map(aggregate.episodes.map((item) => [item.canvasId, item.id]));
        const previous = aggregate.content.storyGraph ? remapStoryGraphBindings(aggregate.content.storyGraph,
          (id) => byEpisode.get(id) ?? id, (asset) => asset.id) : undefined;
        const graph = applyStoryGraphPatch(previous, patch, expectedRevision);
        const oldIds = new Set((previous ? [...previous.nodes, ...previous.edges] : []).flatMap((item) => [
          ...item.episodeIds, ...item.evidence.map((entry) => entry.episodeId),
          ...('fromEpisodeId' in item && item.fromEpisodeId ? [item.fromEpisodeId] : []),
          ...('toEpisodeId' in item && item.toEpisodeId ? [item.toEpisodeId] : []),
        ]));
        for (const item of [...graph.nodes, ...graph.edges]) {
          const ids = [...item.episodeIds, ...item.evidence.map((entry) => entry.episodeId),
            ...('fromEpisodeId' in item && item.fromEpisodeId ? [item.fromEpisodeId] : []),
            ...('toEpisodeId' in item && item.toEpisodeId ? [item.toEpisodeId] : [])];
          if (ids.some((id) => !byCanvas.has(id) && !oldIds.has(id))) throw new Error('故事图只能引用本剧分集');
        }
        const library = aggregate.content.dramaAssets;
        for (const node of graph.nodes) if (node.asset) {
          const assets = node.asset.kind === 'character' ? library?.characters : node.asset.kind === 'scene' ? library?.scenes : library?.props;
          if (!assets?.some((asset) => asset.id === node.asset!.id)
            && !previous?.nodes.some((item) => item.asset?.kind === node.asset!.kind && item.asset.id === node.asset!.id)) throw new Error('故事图资产不属于本项目');
        }
        const persisted = remapStoryGraphBindings(graph, (id) => byCanvas.get(id) ?? id, (asset) => asset.id);
        guards?.signal?.throwIfAborted(); guards?.assertCurrent?.();
        await saveNativeProjectContent({ projectId: native.projectId, expectedProjectEpoch: aggregate.project.epoch,
          expectedRevisions: { storyGraph: aggregate.content.revisions.storyGraph }, patch: { storyGraph: persisted } });
        result = graph;
      }, false);
      if (!saved || !result) throw new Error('故事关系图保存失败，请重新打开');
      return result;
    }),

    moveEpisode: async (episodeId, direction) => {
      const state = get();
      const episode = state.projects.find((item) => item.id === episodeId);
      if (!episode?.parentId || state.projectLoadStatus !== 'ready' || state.switchingProjectName !== null
        || state.isCreatingProject || state.isReturningToStartPage || ![-1, 1].includes(direction)) return false;
      const episodes = listEpisodes(state.projects, episode.parentId);
      const index = episodes.findIndex((item) => item.id === episodeId);
      const neighbour = episodes[index + direction];
      if (!neighbour) return false;

      const native = nativeBinding(episode);
      if (!native) return false;
      const activeId = state.currentProjectId;
      const activeNative = nativeBinding(state.projects.find((item) => item.id === activeId));
      const isActive = activeNative?.projectId === native.projectId;
      const sequence = getProjectSwitchSequence();
      const runtime = isActive ? nativeRuntime.get(get) : undefined;
      const isCurrent = () => sequence === getProjectSwitchSequence() && get().currentProjectId === activeId
        && (!isActive || nativeRuntime.get(get) === runtime);
      const assertCurrent = () => { if (!isCurrent()) throw new Error('项目已切换，排序已停止'); };
      if (projectImportsApplying.has(native.projectId)) return false;
      if (isActive && activeId && (!runtime || await get().saveCurrentProjectSilent() !== activeId)) return false;
      if (!isCurrent() || projectImportsApplying.has(native.projectId) || get().switchingProjectName !== null) return false;
      const previousContext = get().projectExecutionContext;
      let previousRevision: number | undefined, writeStarted = false;
      projectImportsApplying.add(native.projectId);
      if (isActive) set({ switchingProjectName: '正在调整分集', projectExecutionContext: null });
      try {
        if (runtime) await runtime.tail;
        assertCurrent();
        const capture = await readNativeProjectCapture(native.projectId);
        if (!capture) throw new Error('项目不存在');
        previousRevision = capture.changeRevision;
        const ordered = capture.aggregate.episodes.map((item) => item.id);
        const current = ordered.indexOf(native.episodeId ?? '');
        const other = current + direction;
        if (current < 0 || other < 0 || other >= ordered.length) throw new Error('分集顺序已变化');
        [ordered[current], ordered[other]] = [ordered[other], ordered[current]];
        assertCurrent();
        writeStarted = true;
        await reorderNativeEpisodes({ projectId: native.projectId, expectedProjectEpoch: capture.aggregate.project.epoch,
          expectedEpisodes: capture.aggregate.episodes.map((item) => ({ id: item.id, revision: item.revision })), orderedEpisodeIds: ordered });
        const catalog = await loadProjectCatalog();
        const entry = catalog.native.find((item) => item.project.id === native.projectId);
        if (!entry) throw new Error('项目目录不可用');
        assertCurrent();
        if (isActive && activeId) await activateNativeProject(set, get, entry, activeId, assertCurrent, true, runtime);
        else set((currentState) => ({ projects: [...currentState.projects.filter((item) => nativeBinding(item)?.projectId !== native.projectId), ...projectNativeCatalogEntry(entry)] }));
        return true;
      } catch (error) {
        if (isActive && isCurrent()) {
          let unchanged = !writeStarted;
          if (writeStarted && previousRevision !== undefined) try {
            unchanged = (await readNativeProjectCapture(native.projectId))?.changeRevision === previousRevision;
          } catch { /* 无法核实提交结果 */ }
          if (isCurrent()) set(unchanged
            ? { projectLoadStatus: 'ready', projectExecutionContext: previousContext }
            : { projectLoadStatus: 'error', projectExecutionContext: null });
        }
        if (isCurrent()) get().showToast(error instanceof Error ? error.message : '分集排序失败', 'error');
        return false;
      } finally {
        projectImportsApplying.delete(native.projectId);
        if (isActive && sequence === getProjectSwitchSequence()) set({ switchingProjectName: null });
      }
    },
  };
}
