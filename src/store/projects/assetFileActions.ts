import { t } from '../../i18n';
import * as fileService from '../../services/fileService';
import { relocateMediaReferences, type MediaRelocation } from '../../services/indexedDb/mediaRelocations';
import type { FolderCanvasMeta } from '../../services/projectStore/folderProjectRepository';
import { applyAssetRepairs, cleanupUnavailableAssets } from '../../services/fs/assetRepair';
import { assertDramaAssetWriteCurrent } from '../../types/dramaAssets';
import type { NativeMediaContext, ProjectSlice, ProjectSliceGet, ProjectSliceSet } from '../store.projects';

export function createAssetFileActions(
  set: ProjectSliceSet,
  get: ProjectSliceGet,
  { nativeRuntime }: Pick<NativeMediaContext, 'nativeRuntime'>,
): Pick<ProjectSlice,
  | 'moveGlobalAssetToFolder'
  | 'renameAssetFile'
  | 'renameNodeMediaFile'
  | 'repairAssetLocations'
  | 'cleanupMissingAssets'
> {
  const relocated = async (move: MediaRelocation) => {
    const runtime = nativeRuntime.get(get);
    const owner = runtime?.loaded.selection.project.id;
    const update = (moves: MediaRelocation[], canvases: FolderCanvasMeta[] = []) => {
      // 绝对路径按原有规则处理。项目相对路径只在本作品的画布、撤销栈和剪贴板上投影。
      const selection = runtime?.loaded.selection;
      const scope = selection?.canvas && nativeRuntime.get(get) === runtime ? {
        projectId: selection.project.id, storageRootRef: selection.project.storageRootRef,
        defaultRootRef: selection.canvas.storageRootRef,
      } : undefined;
      const rewrite = <T,>(value: T, source = scope) =>
        moves.reduce((item, entry) => relocateMediaReferences(item, [entry], true, source), value);
      const state = get();
      if (rewrite(state.nodes) !== state.nodes) state.commitToHistory();
      set(current => {
        const next = moves.reduce((item, entry) => relocateMediaReferences(item, [entry]), current);
        // 剪贴板可跨作品保留，来源分集也可能使用不同的默认素材根。
        const origin = canvases.find(item => item.id === current.clipboard?.projectId && item.projectId === scope?.projectId);
        const clipboard = scope && origin
          ? rewrite(current.clipboard, { ...scope, defaultRootRef: origin.storageRootRef }) : next.clipboard;
        return { ...next, ...rewrite({ nodes: current.nodes, history: current.history }), clipboard,
          recentAssetsRevision: current.recentAssetsRevision + 1 };
      });
    };
    if (!runtime || !owner || !move.folder?.owners.includes(owner)) return update([move]);

    // 与自动保存及媒体交付使用同一队列。期间的用户编辑仅按最新状态迁移引用。
    const prior = runtime.tail;
    let release = () => {};
    runtime.tail = new Promise<void>(resolve => { release = resolve; });
    try {
      await prior;
      const assertCurrent = () => {
        if (nativeRuntime.get(get) !== runtime || get().currentProjectId !== runtime.activeId || get().projectLoadStatus !== 'ready') {
          throw new Error('项目已切换，文件引用更新待核对');
        }
      };
      assertCurrent();
      const { projectFolderRelocations } = await import('../../services/projectStore/folderMediaRelocations');
      const { rememberPersistedFolderCanvas } = await import('../../services/projectStore/folderProjectRepository');
      const selection = runtime.loaded.selection;
      await projectFolderRelocations(owner, selection.canvas, ({ canvas, canvases, changeRevision, moves }) => {
        if (canvas) rememberPersistedFolderCanvas(owner, canvas);
        runtime.loaded = { ...runtime.loaded, selection: { ...selection, changeRevision,
          ...(canvas ? { canvas, context: { ...selection.context, canvasRevision: canvas.revision } } : {}) } };
        runtime.episodeReads.clear();
        runtime.mediaGeneration = (runtime.mediaGeneration ?? 0) + 1;
        assertCurrent();
        update(moves, canvases);
      }, assertCurrent);
    } finally { release(); }
  };
  return {
    moveGlobalAssetToFolder: async (file, selection, options) => fileService.moveAssetFile(
      file, selection, get().config.assetFolders ?? [], relocated, options),

    renameAssetFile: async (file, name, projectId) => fileService.renameAssetFile(
      file, name, projectId, get().config.assetFolders ?? [], relocated),

    renameNodeMediaFile: async (path, label, projectId, assetId) => {
      const runtime = nativeRuntime.get(get);
      const assertCurrent = () => {
        if (!runtime || nativeRuntime.get(get) !== runtime || get().currentProjectId !== projectId
          || get().projectLoadStatus !== 'ready' || get().switchingProjectName !== null) {
          throw new Error('项目已变化，文件未改名');
        }
      };
      assertCurrent();
      return fileService.renameProjectFileToLabel(path, label, projectId, { assetId, onRelocated: relocated, assertCurrent });
    },

    repairAssetLocations: async (preview, assetIds, options = {}) => {
      const initialRoot = get().config.baseDataDir;
      const assertCurrent = () => {
        assertDramaAssetWriteCurrent(options);
        if (get().config.baseDataDir !== initialRoot) throw new Error(t('素材根目录已变化，请重新预览'));
        if (preview.target.kind === 'folder' && !(get().config.assetFolders ?? []).includes(preview.target.path)) {
          throw new Error(t('原目录引用已移除，请重新选择'));
        }
      };
      assertCurrent();
      return applyAssetRepairs(preview, assetIds, get().config.assetFolders ?? [], (moves) => {
        const state = get();
        if (relocateMediaReferences(state.nodes, moves) !== state.nodes) state.commitToHistory();
        set((current) => ({ ...relocateMediaReferences(current, moves), recentAssetsRevision: current.recentAssetsRevision + 1 }));
        if (preview.target.kind === 'folder' && preview.selectedRoot) {
          const oldRoot = preview.target.path;
          const selectedRoot = preview.selectedRoot;
          const current = get().config.assetFolders ?? [];
          const allRepaired = !preview.truncated && preview.candidates.length > 0 && preview.candidates.every((candidate) => assetIds.includes(candidate.index.assetId));
          const assetFolders = allRepaired ? current.map((root) => root === oldRoot ? selectedRoot : root)
            : [...current, selectedRoot];
          get().updateConfig({ assetFolders: [...new Set(assetFolders)] });
        }
      }, { ...options, assertCurrent });
    },

    cleanupMissingAssets: async (preview, assetIds, options = {}) => {
      const initialRoot = get().config.baseDataDir;
      const assertCurrent = () => {
        assertDramaAssetWriteCurrent(options);
        if (get().config.baseDataDir !== initialRoot) throw new Error(t('素材根目录已变化，请重新预览'));
        if (preview.target.kind === 'folder' && !(get().config.assetFolders ?? []).includes(preview.target.path)) {
          throw new Error(t('原目录引用已移除，请重新选择'));
        }
      };
      assertCurrent();
      return cleanupUnavailableAssets(preview, assetIds, ({ historyIds, deletedHistoryCounts }) => {
        const removed = new Set(historyIds);
        set((state) => {
          const records = state.outputHistoryRecords.filter((record) => !removed.has(record.id));
          const totalCount = Math.max(0, state.historyTotalCount - (state.historyProjectId ? deletedHistoryCounts[state.historyProjectId] ?? 0 : 0));
          return { outputHistoryRecords: records, historyTotalCount: totalCount,
            historyHasMore: state.historyHasMore && totalCount > records.length, recentAssetsRevision: state.recentAssetsRevision + 1 };
        });
        void get().refreshHistoryAfterAssetCleanup();
      }, { ...options, assertCurrent });
    },
  };
}
