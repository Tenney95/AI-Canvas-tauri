import type { StoreApi } from 'zustand';
import type { EpisodeContent } from '../../types/project';
import { normalizeEpisodeAssetRoster, type EpisodeAssetRoster } from '../../types/episodeAssets';
import { normalizeCreationProfileSelection } from '../../services/creationProfiles/creationProfileManifest';
import { normalizeTeamProfile } from '../../services/chat/teams/teamProfileService';
import { prepareEpisodeScriptFileWrite } from '../../services/episodeScriptFileService';
import { readEpisodeWorkspaceScope } from '../../services/episodeWorkspaceScope';
import { readNativeEpisodeContent, saveNativeEpisodeContent, updateNativeEpisodeComposite } from '../../services/indexedDb/nativeProjectRepository';
import { sha256BytesHex } from '../../services/mediaDataUrl';
import { readNativeProjectView } from '../../services/nativeProjectNavigation';
import { episodeTeamSourceSnapshot } from '../../services/seriesCreativeService';
import { applyNativeEpisodeContent, needsNativeEpisodeContent, type NativeProjectViewItem } from '../nativeProjectView';
import type { EpisodeCreativeContext, ProjectSlice, ProjectSliceGet, ProjectSliceSet } from '../store.projects';
import type { AppState } from '../useAppStore';

export function createEpisodeCreativeActions(
  set: ProjectSliceSet,
  get: ProjectSliceGet,
  api: Pick<StoreApi<AppState>, 'subscribe'>,
  { getNativeRuntime, getProjectSwitchSequence, isProjectMutationPending, nativeBinding, mutateNativeMetadata,
    serializeEpisodeCreativeWrite }: EpisodeCreativeContext,
): Pick<ProjectSlice, 'updateEpisodeOutline' | 'loadEpisodeCreative' | 'updateEpisodeCreative' | 'updateEpisodeAssetRoster'> {
  return {
    updateEpisodeOutline: async (episodeId, outline) => get().updateEpisodeCreative(episodeId, { outline }),

    loadEpisodeCreative: async (episodeId) => {
      const current = readEpisodeWorkspaceScope(get(), episodeId);
      if (!current) throw new Error('分集已切换或不属于当前剧集');
      const initial = current.episode;
      if (!needsNativeEpisodeContent(initial)) return initial;
      const runtime = getNativeRuntime(), binding = nativeBinding(initial);
      const sequence = getProjectSwitchSequence();
      if (!runtime || runtime.activeId !== current.canvasProjectId || !binding?.episodeId
        || binding.canvasId !== episodeId || binding.projectId !== current.owner.id) throw new Error('分集正文上下文不可用');
      const projectId = binding.projectId, nativeEpisodeId = binding.episodeId;
      const reads = runtime.episodeReads ??= new Map();
      const pending = reads.get(episodeId);
      if (pending) return pending;
      const read = (async () => {
        const loaded = await readNativeEpisodeContent(projectId, nativeEpisodeId);
        const scope = readEpisodeWorkspaceScope(get(), episodeId);
        if (!scope || scope.canvasProjectId !== current.canvasProjectId || scope.owner.id !== projectId
          || getNativeRuntime() !== runtime || getProjectSwitchSequence() !== sequence
          || isProjectMutationPending(projectId)) {
          throw new Error('分集已切换，读取已停止');
        }
        const latest = scope.episode as NativeProjectViewItem;
        const target = nativeBinding(latest);
        if (!target || target.projectId !== projectId || target.canvasId !== episodeId || target.episodeId !== nativeEpisodeId
          || (latest.exchangeEpoch ?? 0) !== (initial.exchangeEpoch ?? 0)) throw new Error('分集已变化，请重新读取');
        // 并发保存已经投影新正文时，直接使用它，旧读取不能覆盖本次保存。
        if (!needsNativeEpisodeContent(latest)) return latest;
        if (!loaded || loaded.project.epoch !== (scope.owner.exchangeEpoch ?? 0) || loaded.episode.canvasId !== episodeId
          || loaded.episode.epoch !== (latest.exchangeEpoch ?? 0) || loaded.episode.revision !== target.episodeRevision) {
          throw new Error('分集正文已变化或无法读取，请重新打开');
        }
        const view = applyNativeEpisodeContent(latest, loaded.content);
        set((state) => ({ projects: state.projects.map((item) => item === latest ? view : item) }));
        return view;
      })();
      reads.set(episodeId, read);
      try { return await read; }
      finally { if (reads.get(episodeId) === read) reads.delete(episodeId); }
    },

    updateEpisodeCreative: async (episodeId, updates, options) => serializeEpisodeCreativeWrite(episodeId, async () => {
      const native = nativeBinding(get().projects.find((item) => item.id === episodeId));
      const rebuildScriptFile = options?.rebuildScriptFile === true;
      if (rebuildScriptFile && (!native || options?.expected || Object.keys(updates).length)) return false;
      if (!native || !native.episodeId || !native.canvasId) return false;
      const state = get(), runtime = getNativeRuntime(), activeId = state.currentProjectId;
      if (!runtime || !activeId || nativeBinding(state.projects.find((item) => item.id === activeId))?.projectId !== native.projectId
        || activeId !== episodeId && !options?.allowSameSeries) return false;
      const sequence = getProjectSwitchSequence();
      const baseDataDir = state.config.baseDataDir;
      const assertCurrent = () => {
        options?.assertCurrent?.(); options?.assertCommitCurrent?.();
        const latest = get();
        if (latest.currentProjectId !== activeId || getProjectSwitchSequence() !== sequence || latest.projectLoadStatus !== 'ready'
          || latest.switchingProjectName !== null || getNativeRuntime() !== runtime
          || latest.config.baseDataDir !== baseDataDir) throw new Error('分集或存储目录已变化，草稿已保留');
      };
      const previous = runtime.tail;
      let release!: () => void;
      runtime.tail = new Promise<void>((resolve) => { release = resolve; });
      try {
        await previous;
        assertCurrent();
        const loaded = await readNativeProjectView(native.projectId, native.canvasId);
        assertCurrent();
        const episode = loaded?.selection.episode, body = loaded?.episodeContent;
        if (!loaded || !episode || !body || episode.id !== native.episodeId) throw new Error('分集正文已变化');
        if (options?.expectedContentRevision !== undefined && body.revision !== options.expectedContentRevision) {
          throw new Error('分集正文已变化，请先重新读取');
        }
        if (native.episodeContentRevision !== undefined && body.revision !== native.episodeContentRevision
          && ('outline' in updates || 'script' in updates || 'creative' in updates || rebuildScriptFile)) throw new Error('分集正文已变化，草稿已保留');
        const expected = options?.expected;
        if (expected) {
          if (expected.kind !== 'episode' || expected.episodeId !== episodeId || expected.seriesId !== native.projectId
            || expected.field !== 'outline' && expected.field !== 'script') throw new Error('团队成果不属于当前分集');
          const value = expected.field === 'outline' ? body.outline ?? '' : body.script ?? '';
          if (await sha256BytesHex(new TextEncoder().encode(value)) !== expected.expectedHash) throw new Error('目标内容已变化，未覆盖草稿');
          if (expected.sourceHash) {
            const snapshot = episodeTeamSourceSnapshot({ episodeOutline: body.outline, episodeScript: body.script, episodeCreative: body.creative }, expected.field);
            if (await sha256BytesHex(new TextEncoder().encode(snapshot)) !== expected.sourceHash) throw new Error('分集素材已变化，未覆盖草稿');
          }
          if ('creationProfile' in updates || 'teamProfileOverride' in updates
            || (expected.field === 'outline' ? !('outline' in updates) || 'script' in updates || 'creative' in updates
            : !('script' in updates) || 'outline' in updates || 'creative' in updates)) throw new Error('团队成果只能更新绑定字段');
        }
        const patch: Partial<Pick<EpisodeContent, 'outline' | 'script' | 'scriptFile' | 'creative'>> = {};
        const metadata: Partial<Pick<Parameters<typeof updateNativeEpisodeComposite>[0], 'creationProfile' | 'teamProfileOverride'>> = {};
        if ('outline' in updates) patch.outline = updates.outline;
        if ('script' in updates) patch.script = updates.script;
        if ('creative' in updates) patch.creative = updates.creative;
        if ('creationProfile' in updates) {
          const profile = normalizeCreationProfileSelection(updates.creationProfile);
          if (updates.creationProfile !== undefined && updates.creationProfile !== null && !profile) throw new Error('分集组合包选择无效');
          metadata.creationProfile = profile ?? null;
          if (!('teamProfileOverride' in updates)) metadata.teamProfileOverride = null;
        }
        if ('teamProfileOverride' in updates) metadata.teamProfileOverride = updates.teamProfileOverride ? normalizeTeamProfile(updates.teamProfileOverride) : null;
        if (!Object.keys(patch).length && !Object.keys(metadata).length && !rebuildScriptFile) return true;
        if ('script' in updates || rebuildScriptFile) {
          if (rebuildScriptFile && !body.script?.trim()) throw new Error('请先保存本集剧本正文');
          const receipt = await prepareEpisodeScriptFileWrite({ episodeId: episode.id, projectId: native.projectId,
            exchangeEpoch: loaded.selection.project.epoch, episodeExchangeEpoch: episode.epoch, name: episode.name,
            previousText: body.script ?? '', text: (rebuildScriptFile ? body.script : updates.script) ?? '',
            reference: rebuildScriptFile ? undefined : body.scriptFile,
            nativeManuscriptRootRef: body.storageRootRef === loaded.selection.project.storageRootRef ? undefined : body.storageRootRef,
            preserveBoundFile: true, assertCurrent, subscribe: api.subscribe });
          if (rebuildScriptFile && !receipt) throw new Error('请在桌面应用中重建 TXT');
          if (receipt) patch.scriptFile = receipt.reference;
        }
        assertCurrent();
        const saved = await updateNativeEpisodeComposite({ projectId: native.projectId, expectedProjectEpoch: loaded.selection.project.epoch,
          episodeId: episode.id, expectedCanvasId: native.canvasId, expectedEpisodeRevision: episode.revision,
          expectedContentRevision: body.revision, ...(Object.keys(patch).length ? { contentPatch: patch } : {}), ...metadata });
        if (get().currentProjectId !== activeId || getProjectSwitchSequence() !== sequence || getNativeRuntime() !== runtime) return true;
        if (activeId === episodeId) runtime.loaded = { ...runtime.loaded, episodeContent: saved.content,
          selection: { ...runtime.loaded.selection, episode: saved.episode,
            episodes: runtime.loaded.selection.episodes.map((item) => item.id === saved.episode.id ? saved.episode : item) } };
        set((current) => ({ projects: current.projects.map((item) => item.id === episodeId
          ? applyNativeEpisodeContent({ ...item, creationProfile: saved.episode.creationProfile, teamProfileOverride: saved.episode.teamProfileOverride,
            nativeView: { ...native, episodeRevision: saved.episode.revision } }, saved.content) : item) }));
        return true;
      } catch (error) {
        get().showToast(error instanceof Error ? error.message : '分集正文保存失败，草稿已保留', 'error');
        return false;
      } finally { release(); }
    }),

    updateEpisodeAssetRoster: async (episodeId, roster, expectedRevision, options) => {
      const initial = readEpisodeWorkspaceScope(get(), episodeId);
      if (!initial || (initial.canvasProjectId !== episodeId && !options?.allowSameSeries)) return false;
      const native = nativeBinding(initial.episode);
      if (!native?.episodeId || native.canvasId !== episodeId || native.projectId !== initial.owner.id) return false;
      const sequence = getProjectSwitchSequence();
      // 排队期间同一分集的正文版本可以推进，所属作品、画布和代际不能改变。
      const stillCurrent = () => {
        const scope = readEpisodeWorkspaceScope(get(), episodeId);
        if (!scope || getProjectSwitchSequence() !== sequence || scope.canvasProjectId !== initial.canvasProjectId
          || scope.owner.id !== native.projectId || nativeBinding(scope.owner)?.projectId !== native.projectId
          || scope.owner.exchangeEpoch !== initial.owner.exchangeEpoch
          || scope.episode.exchangeEpoch !== initial.episode.exchangeEpoch) return false;
        const binding = nativeBinding(scope.episode);
        return binding?.projectId === native.projectId && binding.episodeId === native.episodeId && binding.canvasId === episodeId;
      };
      return serializeEpisodeCreativeWrite(episodeId, async () => {
        if (!stillCurrent()) return false;
        let nextRoster: EpisodeAssetRoster | undefined;
        const saved = await mutateNativeMetadata(set, get, native, async ({ aggregate }) => {
          options?.assertCurrent?.(); options?.assertCommitCurrent?.();
          const episode = aggregate.episodes.find((item) => item.id === native.episodeId);
          const body = aggregate.episodeContents.find((item) => item.episodeId === native.episodeId);
          if (!episode || !body) throw new Error('分集正文不存在');
          if (!stillCurrent() || aggregate.project.id !== native.projectId || aggregate.project.epoch !== initial.owner.exchangeEpoch
            || episode.canvasId !== episodeId || episode.epoch !== initial.episode.exchangeEpoch) throw new Error('分集已变化，请重新读取');
          const previous = normalizeEpisodeAssetRoster(body.assetRoster);
          if ((expectedRevision ?? roster.revision) !== previous.revision || previous.revision >= Number.MAX_SAFE_INTEGER) throw new Error('分集素材清单已变化');
          nextRoster = { ...normalizeEpisodeAssetRoster(roster), revision: previous.revision + 1 };
          await saveNativeEpisodeContent({ projectId: native.projectId, expectedProjectEpoch: aggregate.project.epoch,
            episodeId: episode.id, expectedCanvasId: episodeId, expectedEpisodeRevision: episode.revision,
            expectedContentRevision: body.revision, patch: { assetRoster: nextRoster } });
        }, false);
        if (saved && nextRoster && stillCurrent()) set((latest) => ({ projects: latest.projects.map((item) => item.id === episodeId
          ? { ...item, episodeAssetRoster: nextRoster } : item) }));
        return saved;
      });
    },
  };
}
