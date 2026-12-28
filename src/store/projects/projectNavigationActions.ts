import type { StoreApi } from 'zustand';
import { t } from '../../i18n';
import { GENERAL_ASSISTANT_SCOPE_ID } from '../../services/chat/assistantScope';
import { resolveOpenTargetId, seriesOwnerId } from '../store.utils';
import * as fileService from '../../services/fileService';
import { stopPollingForDeletedProjects } from '../../services/pollManager';
import { prepareScriptWorkbenchStartPage } from '../../services/scriptWorkbenchAppClose';
import { stopProjectAgentTasks } from '../../services/chat/agentTaskControl';
import { cancelProjectCanvasDerivations } from '../../services/canvasDerivationGuard';
import { deleteProjectAuxiliaryDomainData, getLastActiveProjectId } from '../../services/indexedDbService';
import { isWebviewRecovery } from '../../services/webviewRecoveryService';
import {
  createNativeProject, readNativeProjectCapture, deleteNativeEpisode, deleteNativeProject,
  hideLegacyFolderFallback, retireLegacyNativeIdbCopyIfPresent,
} from '../../services/indexedDb/nativeProjectRepository';
import {
  beginFolderRelocation,
  captureFolderOwnerIndexes,
  getActiveFolderProjectId,
  getConnectedFolderProjectId,
  registerFolderProjectMembers,
  replaceFolderLocation,
  forgetFolderRegistryEntry,
  isFolderStoreEnabled,
  isRegisteredFolderProject,
  probeFolderProjectRoots,
  getRegisteredFolderEntry,
} from '../../services/projectStore/registryCache';
import {
  activateRegisteredFolderProject,
  clearPersistedFolderCanvasCache,
  closeActiveFolderProject,
  createFolderProject,
  deleteLocalOverviewSummary,
  openExternalFolderProject as openExternalFolderProjectRepo,
  unregisterFolderProject,
} from '../../services/projectStore/folderProjectRepository';
import {
  projectStoreInspectCandidate,
  projectStoreRollbackRelocation,
  projectStoreRecoverBackup,
  projectStoreRelocate,
} from '../../services/projectStore/client';
import { serializeProjectTransfers } from '../../services/projectStore/transferGuard';
import { parseProjectStoreError } from '../../services/projectStore/types';
import { upgradeLegacyNativeProjectToFolder } from '../../services/projectStore/legacyNativeUpgrade';
import { resolveProjectModel } from '../../services/projectModelRouter';
import { formatProjectCreateError, type ProjectCreateStage } from '../../utils/projectCreateError';
import { projectNativeCatalogEntry } from '../nativeProjectView';
import { cleanupFinalizedNativeProjectImportSources } from '../../services/projectTransfer/nativeProjectImportService';
import type { AppState } from '../useAppStore';
import type {
  ProjectSlice, ProjectSliceGet, ProjectSliceSet, ProjectNavigationContext,
} from '../store.projects';

const WEB_DEMO_QUERY_ID = 'aicanvas-web-demo';
const WEB_DEMO_CANVAS_ID = 'c2-00000000-0000-4000-8000-a1ca0000de00';

async function readNativeEntryAfterCatalogError(projectId: string, catalogError: unknown) {
  const model = await resolveProjectModel(projectId);
  if (model.dataModel === 'missing') return undefined;
  if (model.dataModel !== 'native' || model.target !== 'project' || model.aggregate.project.id !== projectId) {
    throw catalogError;
  }
  const { project, episodes, canvases } = model.aggregate;
  return { dataModel: 'native' as const, project, episodes,
    episodeIds: episodes.map((episode) => episode.id), canvasIds: canvases.map((canvas) => canvas.id) };
}

export function createProjectNavigationActions(
  set: ProjectSliceSet,
  get: ProjectSliceGet,
  api: StoreApi<AppState>,
  context: ProjectNavigationContext,
): Pick<ProjectSlice,
  | 'createProject'
  | 'openExternalFolderProject'
  | 'relocateFolderProject'
  | 'recoverFolderProjectBackup'
  | 'deleteProject'
  | 'switchProject'
  | 'returnToStartPage'
  | 'refreshProjectCatalog'
  | 'loadProject'
  | 'initFromDb'
> {
  const {
    NATIVE_PROJECT_PENDING_EDITS, nativeCanvasHasUnsavedEdits, hasMediaImportBlockingNavigation,
    nativeKnownIds, nativeRuntime, nativeBinding, loadProjectCatalog, activateNativeProject,
    projectInitializations, rememberActiveProject, projectImportsApplying,
    isNativeProjectReadyForDelivery, waitForProjectSaveQueue, waitForLoadingPaint, getProjectSwitchSequence,
    beginProjectSwitch, clearProjectSnapshot,
  } = context;
  const loadNativeEntry = (projectId: string) => loadProjectCatalog(projectId)
    .catch((error: unknown) => readNativeEntryAfterCatalogError(projectId, error));
  // 项目保存期间可能又收到最终回复。保存前后都只等原项目，未装配对话的独立项目 Store 无需等待。
  const pendingChat = (source: AppState) => source.waitForPendingChatWrites?.(source.currentProjectId);
  const canLeaveAfterChat = (source: AppState, saved: boolean, failure: string) => {
    const current = get();
    if (current.currentProjectId !== source.currentProjectId || current.projectLoadStatus !== source.projectLoadStatus
      || hasMediaImportBlockingNavigation(current)) return false;
    if (!saved) current.showToast(failure, 'error');
    return saved;
  };
  // 原生单连接会先于画布切换。只有发起导航的视图仍在时，才撤销这次未交付的连接。
  const prepareFolderRecovery = (source: AppState, sequence: number, targetOwner?: string) => {
    if (!isFolderStoreEnabled()) return;
    const selected = source.currentProjectId;
    const binding = (state: AppState) => nativeBinding(state.projects.find((item) => item.id === selected));
    const before = binding(source);
    const owner = getActiveFolderProjectId();
    if (getConnectedFolderProjectId() !== owner || (owner ? owner !== before?.projectId : isRegisteredFolderProject(before?.projectId))) return;
    const root = owner && getRegisteredFolderEntry(owner)?.rootPath;
    const runtime = nativeRuntime.get(get);
    const ownsView = () => {
      const current = get(), view = binding(current);
      return sequence === getProjectSwitchSequence() && current.currentProjectId === selected
        && nativeRuntime.get(get) === runtime && view?.projectId === before?.projectId
        && view?.canvasId === before?.canvasId && view?.episodeId === before?.episodeId;
    };
    return async (target = targetOwner) => {
      const connected = getConnectedFolderProjectId();
      if (!ownsView() || (connected && target && connected !== target && connected !== owner)) return;
      try {
        if (!owner) {
          if (connected) await closeActiveFolderProject(connected);
          return;
        }
        if (getActiveFolderProjectId() === owner) return;
        await activateRegisteredFolderProject(owner, () => {
          if (!ownsView() || getConnectedFolderProjectId() !== connected || !isRegisteredFolderProject(owner)
            || projectImportsApplying.has(owner) || getRegisteredFolderEntry(owner)?.rootPath !== root) {
            throw new Error('项目切换已取消');
          }
        });
      } catch {
        if (ownsView()) get().showToast(owner
          ? t('项目目录当前不可用：{name}', { name: source.projectName })
          : t('打开项目文件夹失败，请重试'), 'error');
      }
    };
  };
  // 恢复和移除都要排除同作品的传输、文件发布及分集读写，排队后重新核验草稿和任务。
  const withFolderChange = async (projectId: string, busy: string, apply: () => Promise<boolean>) => {
    const release = beginFolderRelocation(projectId);
    if (!release) {
      get().showToast(busy, 'info');
      return false;
    }
    try {
      return await serializeProjectTransfers(projectId, async () => {
        if (!isNativeProjectReadyForDelivery(get, projectId, { allowDetachedRecovery: true })) {
          get().showToast(busy, 'info');
          return false;
        }
        const affected = new Set([projectId, ...get().projects
          .filter((item) => nativeBinding(item)?.projectId === projectId).map((item) => item.id)]);
        for (const id of affected) projectImportsApplying.add(id);
        try { return await apply(); }
        finally { for (const id of affected) projectImportsApplying.delete(id); }
      });
    } finally { release(); }
  };

  let removalVersion = 0;

  // 脱机时不打开工程库，也不触发普通删除的素材、恢复点或旧库清理。
  const removeOfflineRegistration = async (id: string, projectId: string, rootPath: string) => {
    const state = get();
    const affected = new Set([projectId, ...state.projects
      .filter(item => nativeBinding(item)?.projectId === projectId).map(item => item.id)]);
    if ((state.currentProjectId && affected.has(state.currentProjectId)) || getConnectedFolderProjectId() === projectId) {
      state.showToast(t('请先关闭当前项目，再从列表移除'), 'info');
      return;
    }
    const detached = state.projectLoadStatus === 'error' && state.currentProjectId === null;
    const release = isNativeProjectReadyForDelivery(get, projectId, { allowDetachedRecovery: true })
      && beginFolderRelocation(projectId);
    if (!release) {
      state.showToast(t('项目正在处理中，请稍后再移除'), 'info');
      return;
    }
    const sequence = getProjectSwitchSequence();
    for (const member of affected) projectImportsApplying.add(member);
    try {
      await serializeProjectTransfers(projectId, async () => {
        const current = get();
        const binding = nativeBinding(current.projects.find(item => item.id === id));
        if (sequence !== getProjectSwitchSequence() || current.currentProjectId !== state.currentProjectId
          || current.switchingProjectName !== null || current.projectLoadStatus !== (detached ? 'error' : 'ready')
          || current.isCreatingProject || current.isReturningToStartPage || getConnectedFolderProjectId() === projectId
          || binding?.projectId !== projectId || binding.episodeId !== null
          || !isFolderStoreEnabled() || getRegisteredFolderEntry(projectId)?.rootPath !== rootPath) {
          current.showToast(t('项目登记已变化，请刷新列表后重试'), 'error');
          return;
        }
        await unregisterFolderProject(projectId, { hideLegacyCopy: true });
        removalVersion++;
        set(latest => ({
          projects: latest.projects.filter(item => nativeBinding(item)?.projectId !== projectId),
          ...(detached && latest.currentProjectId === null && latest.projectLoadStatus === 'error'
            && sequence === getProjectSwitchSequence() ? { projectLoadStatus: 'ready' as const } : {}),
        }));
        get().showToast(t('项目已从本机列表移除'));
      });
    } catch {
      get().showToast(t('未能从列表移除项目，请重试'), 'error');
    } finally {
      for (const member of affected) projectImportsApplying.delete(member);
      release();
    }
  };
  return {
    createProject: async (name, options) => {
      const current = get();
      const currentOwner = nativeBinding(current.projects.find((item) => item.id === current.currentProjectId))?.projectId;
      if (options?.signal?.aborted || current.isCreatingProject || current.isReturningToStartPage
        || currentOwner && projectImportsApplying.has(currentOwner)) return undefined;
      if (hasMediaImportBlockingNavigation(current)) return undefined;
      const leavingReadonly = current.projectLoadStatus === 'readonly';
      if (leavingReadonly && current.hasUnsavedNativeProjectWriteBlock()) {
        current.showToast(NATIVE_PROJECT_PENDING_EDITS, 'error');
        return undefined;
      }
      set({ isCreatingProject: true });
      try {
        const createSequence = beginProjectSwitch();
        const isLatestCreate = () => !options?.signal?.aborted && createSequence === getProjectSwitchSequence()
          && (!leavingReadonly || !get().hasUnsavedNativeProjectWriteBlock());
        const writes = pendingChat(current);
        await waitForLoadingPaint();
        const written = !writes || await writes;
        const saveError = '当前项目保存失败，已取消新建项目';
        if (!isLatestCreate() || !canLeaveAfterChat(current, written, saveError)) return undefined;
        const previousProjectId = get().currentProjectId;

        if (previousProjectId && !leavingReadonly) {
          void get().captureCurrentProjectSnapshot({
            allowProjectChange: true,
            persistSnapshot: true,
          });
          const savedProjectId = await get().saveCurrentProject();
          const finalWrites = pendingChat(current);
          const saved = savedProjectId === previousProjectId && (!finalWrites || await finalWrites);
          if (!isLatestCreate() || !canLeaveAfterChat(current, saved, saveError)) return undefined;
        }

        let defaultName: string;
        if (name) {
          defaultName = name;
        } else {
          const existing = get().projects
            .filter((p) => p.id !== 'default')
            .map((p) => {
              const m = p.name.match(/^项目\s+(\d+)$/);
              return m ? parseInt(m[1], 10) : 0;
            });
          const nextNum = existing.length > 0 ? Math.max(...existing) + 1 : 1;
          defaultName = `项目 ${nextNum}`;
        }
        const projectId = `p2-${crypto.randomUUID()}`, canvasId = `c2-${crypto.randomUUID()}`;
        let stage: ProjectCreateStage = 'check-id';
        let recover: ReturnType<typeof prepareFolderRecovery>;
        try {
          const [owner, canvas] = await Promise.all([resolveProjectModel(projectId), resolveProjectModel(canvasId)]);
          if (owner.dataModel !== 'missing' || canvas.dataModel !== 'missing') throw new Error('项目身份已被占用');
          stage = 'create-storage';
          if (isFolderStoreEnabled()) {
            recover = prepareFolderRecovery(current, createSequence, projectId);
            await createFolderProject({
              projectId,
              canvasId,
              name: defaultName,
              ...(options?.parentCandidate ? { parentCandidate: options.parentCandidate } : {}),
            });
          } else {
            if (fileService.isTauriEnv()) await fileService.claimNativeProjectDataDir(projectId, defaultName);
            await createNativeProject({ projectId, canvasId, name: defaultName });
          }
          nativeKnownIds.add(projectId); nativeKnownIds.add(canvasId);
          fileService.registerNativeProjectFolders([{ id: projectId, projectId }, { id: canvasId, projectId }]);
          stage = 'refresh-catalog';
          const catalog = await loadProjectCatalog().catch(async (error: unknown) => {
            const entry = await readNativeEntryAfterCatalogError(projectId, error);
            if (!entry) throw error;
            const otherProjects = get().projects.filter((item) => item.id !== 'default' && nativeBinding(item)?.projectId !== projectId);
            return { projects: [...otherProjects, ...projectNativeCatalogEntry(entry)], native: [entry] };
          });
          const entry = catalog.native.find((item) => item.project.id === projectId);
          if (!entry?.canvasIds.includes(canvasId)) throw new Error('已创建的项目无法重新读取');
          set({ projects: catalog.projects });
          if (!isLatestCreate()) return options?.signal?.aborted ? undefined : canvasId;
          stage = 'open-canvas';
          await activateNativeProject(set, get, entry, canvasId, () => { if (!isLatestCreate()) throw new Error('项目创建已取消'); });
          recover = undefined;
          // 启动初始化已被本次创建取代，不能在下次挂载时重新载入旧目录覆盖新画布。
          if (projectInitializations.has(get)) set({ projectInitialized: true });
          rememberActiveProject(canvasId);
          get().loadConversationsForProject(canvasId).catch((e) => console.warn('[创建项目] 加载会话失败:', e));
          setTimeout(() => window.dispatchEvent(new CustomEvent('canvas-fit-view')), 0);
          return canvasId;
        } catch (error) {
          console.warn(`[创建项目] ${stage} 失败:`, error);
          if (isLatestCreate()) {
            get().showToast(formatProjectCreateError(stage, error), 'error');
          }
          return undefined;
        } finally {
          if (recover) await recover();
        }
      } finally {
        set({ isCreatingProject: false });
      }
    },

    openExternalFolderProject: async (input) => {
      if (!isFolderStoreEnabled()) {
        get().showToast(t('打开本地项目文件夹仅在桌面客户端可用'), 'error');
        return undefined;
      }
      const current = get();
      const currentOwner = nativeBinding(current.projects.find((item) => item.id === current.currentProjectId))?.projectId;
      if (
        current.isCreatingProject
        || current.isReturningToStartPage
        || (currentOwner && projectImportsApplying.has(currentOwner))
      ) {
        return undefined;
      }
      if (input.mode === 'relocate-existing') {
        const selected = current.currentProjectId;
        const inspected = await projectStoreInspectCandidate(input.candidate);
        if (selected !== get().currentProjectId) return undefined;
        if (inspected.kind !== 'clone-conflict' || !getRegisteredFolderEntry(inspected.projectId)) {
          throw new Error(t('重新定位项目目录失败'));
        }
        if (currentOwner && currentOwner !== inspected.projectId && !isNativeProjectReadyForDelivery(get, currentOwner)) {
          current.showToast(t('项目有未保存的修改或进行中的任务，请先保存并等待任务结束'), 'info');
          return undefined;
        }
        if (!await get().relocateFolderProject(inspected.projectId, input.candidate)) return undefined;
        const refreshed = get();
        if (currentOwner === inspected.projectId) return refreshed.currentProjectId ?? undefined;
        if (refreshed.currentProjectId !== selected) return undefined;
        // 普通项目以画布 ID 列入导航，剧集以项目 ID 列入导航。改址后按新目录的归属重新取顶层项。
        const target = refreshed.projects.find((item) => !item.parentId && nativeBinding(item)?.projectId === inspected.projectId);
        if (!target) throw new Error(t('项目已登记，但目录刷新失败，请重试'));
        return refreshed.switchProject(target.id);
      }
      if (hasMediaImportBlockingNavigation(current)) return undefined;
      const leavingReadonly = current.projectLoadStatus === 'readonly';
      if (leavingReadonly && current.hasUnsavedNativeProjectWriteBlock()) {
        current.showToast(NATIVE_PROJECT_PENDING_EDITS, 'error');
        return undefined;
      }
      const openSequence = beginProjectSwitch();
      const isLatestOpen = () => openSequence === getProjectSwitchSequence()
        && (!leavingReadonly || !get().hasUnsavedNativeProjectWriteBlock());
      set({ switchingProjectName: t('正在打开项目文件夹') });
      let recover: ReturnType<typeof prepareFolderRecovery>;
      let targetOwner: string | undefined;
      try {
        const saveError = t('当前项目保存失败，已取消打开项目');
        const writes = pendingChat(current);
        if (writes) {
          const written = await writes;
          if (!isLatestOpen() || !canLeaveAfterChat(current, written, saveError)) return undefined;
        }
        const previousProjectId = get().currentProjectId;
        if (previousProjectId && !leavingReadonly && get().projectLoadStatus === 'ready') {
          void get().captureCurrentProjectSnapshot({
            allowProjectChange: true,
            persistSnapshot: true,
          });
          const savedProjectId = await get().saveCurrentProject();
          const finalWrites = pendingChat(current);
          const saved = savedProjectId === previousProjectId && (!finalWrites || await finalWrites);
          if (!isLatestOpen() || !canLeaveAfterChat(current, saved, saveError)) return undefined;
        }
        recover = prepareFolderRecovery(current, openSequence);
        const { opened, overview } = await openExternalFolderProjectRepo(input);
        targetOwner = opened.entry.projectId;
        if (!isLatestOpen()) return undefined;
        const projectId = opened.entry.projectId;
        const targetId = opened.initialCanvasId
          ?? overview.project?.lastOpenedCanvasId
          ?? overview.canvases[0]?.id
          ?? projectId;
        const ids = [projectId, ...overview.episodes.map((e) => e.id), ...overview.canvases.map((c) => c.id)];
        ids.forEach((id) => nativeKnownIds.add(id));
        fileService.registerNativeProjectFolders(ids.map((id) => ({ id, projectId })));
        const catalog = await loadProjectCatalog().catch(async (error: unknown) => {
          const entry = await readNativeEntryAfterCatalogError(projectId, error);
          if (!entry) throw error;
          const otherProjects = get().projects.filter((item) => item.id !== 'default' && nativeBinding(item)?.projectId !== projectId);
          return { projects: [...otherProjects, ...projectNativeCatalogEntry(entry)], native: [entry] };
        });
        const entry = catalog.native.find((item) => item.project.id === projectId);
        if (!entry) throw new Error(t('项目已登记，但目录刷新失败，请重试'));
        set({ projects: catalog.projects });
        if (!isLatestOpen()) return undefined;
        const openedId = await activateNativeProject(set, get, entry, targetId, () => {
          if (!isLatestOpen()) throw new Error(t('打开项目已取消'));
        });
        recover = undefined;
        if (projectInitializations.has(get)) set({ projectInitialized: true });
        rememberActiveProject(openedId);
        get().loadConversationsForProject(openedId).catch((e) => console.warn('[打开文件夹项目] 加载会话失败:', e));
        get().repairInterruptedForProject(openedId).catch((e) => console.warn('[打开文件夹项目] 修复中断消息失败:', e));
        get().loadAgentTasksForProject(openedId).catch((e) => console.warn('[打开文件夹项目] 加载任务失败:', e));
        get().loadProjectMemoriesForProject(projectId).catch((e) => console.warn('[打开文件夹项目] 加载项目记忆失败:', e));
        setTimeout(() => window.dispatchEvent(new CustomEvent('canvas-fit-view')), 0);
        return openedId;
      } catch (error) {
        if (isLatestOpen()) {
          get().showToast(error instanceof Error ? error.message : t('打开项目文件夹失败，请重试'), 'error');
        }
        throw error;
      } finally {
        if (recover) await recover(targetOwner);
        if (openSequence === getProjectSwitchSequence()) set({ switchingProjectName: null });
      }
    },

    relocateFolderProject: async (projectId, candidate) => {
      if (!isFolderStoreEnabled()) return false;
      const before = get();
      const selected = before.currentProjectId;
      const previous = { projectLoadStatus: before.projectLoadStatus, projectExecutionContext: before.projectExecutionContext };
      const members = before.projects.filter((item) => nativeBinding(item)?.projectId === projectId).map((item) => item.id);
      const active = !!selected && members.includes(selected);
      const busy = t('项目有未保存的修改或进行中的任务，请先保存并等待任务结束');
      if (!isNativeProjectReadyForDelivery(get, projectId, { allowDetachedRecovery: true })
        || (active && before.hasUnsavedNativeProjectWriteBlock())) {
        before.showToast(busy, 'info');
        return false;
      }
      const release = beginFolderRelocation(projectId);
      if (!release) {
        before.showToast(busy, 'info');
        return false;
      }
      const sequence = beginProjectSwitch();
      const ownsView = () => getProjectSwitchSequence() === sequence && get().currentProjectId === selected;
      const assertCurrent = () => {
        const now = get();
        if (!ownsView() || active && (now.nodes !== before.nodes || now.edges !== before.edges
          || now.groups !== before.groups || now.dramaAssets !== before.dramaAssets)) throw new Error(busy);
      };
      const affected = new Set([projectId, ...members]);
      for (const id of affected) projectImportsApplying.add(id);
      if (active) {
        members.forEach(cancelProjectCanvasDerivations);
        set({ projectLoadStatus: 'loading', projectExecutionContext: null, switchingProjectName: t('重新定位文件夹') });
      }
      let rebound = false;
      let rollbackId: string | undefined;
      let restoreOwners: (() => void) | undefined;
      const resetLocation = (entry: Parameters<typeof replaceFolderLocation>[0]) => {
        clearPersistedFolderCanvasCache(projectId);
        deleteLocalOverviewSummary(projectId);
        replaceFolderLocation(entry);
      };
      try {
        await Promise.all([...affected].map(waitForProjectSaveQueue));
        assertCurrent();
        const { rollbackId: undo, ...entry } = await serializeProjectTransfers(projectId, () => {
          assertCurrent();
          return projectStoreRelocate(projectId, candidate);
        });
        rebound = true;
        rollbackId = undo;
        if (entry.projectId !== projectId) throw new Error(t('项目已登记，但目录刷新失败，请重试'));
        restoreOwners = captureFolderOwnerIndexes(projectId);
        resetLocation(entry);
        assertCurrent();
        if (active && selected) {
          await activateRegisteredFolderProject(projectId);
          const catalog = await loadNativeEntry(projectId);
          if (!catalog) throw new Error(t('项目已登记，但目录刷新失败，请重试'));
          assertCurrent();
          const opened = await activateNativeProject(set, get, catalog, selected, assertCurrent);
          clearProjectSnapshot(selected);
          rememberActiveProject(opened);
          const state = get();
          void state.loadConversationsForProject(opened).catch((error) => console.warn('[项目改址] 加载会话失败', error));
          void state.repairInterruptedForProject(opened).catch((error) => console.warn('[项目改址] 修复中断消息失败', error));
          void state.loadAgentTasksForProject(opened).catch((error) => console.warn('[项目改址] 加载任务失败', error));
          void state.loadProjectMemoriesForProject(projectId).catch((error) => console.warn('[项目改址] 加载记忆失败', error));
        } else {
          await get().refreshProjectCatalog();
        }
        get().showToast(t('项目目录已重新定位'));
        return true;
      } catch (error) {
        let restored = !rebound;
        if (rollbackId && ownsView()) {
          try {
            const previous = await projectStoreRollbackRelocation(projectId, rollbackId);
            resetLocation(previous);
            restoreOwners?.();
            if (active) {
              await activateRegisteredFolderProject(projectId);
              registerFolderProjectMembers(projectId, members);
            } else await get().refreshProjectCatalog();
            restored = true;
          } catch (rollbackError) {
            console.warn('[项目改址] 无法恢复原目录', rollbackError);
          }
        }
        if (active && ownsView()) {
          set(restored ? previous : { projectLoadStatus: 'error', projectExecutionContext: null });
        }
        get().showToast(!restored ? t('目录已变化，无法恢复原会话，请从项目库重新打开')
          : error instanceof Error ? error.message : t('重新定位项目目录失败'), 'error');
        return false;
      } finally {
        for (const id of affected) projectImportsApplying.delete(id);
        release();
        if (active && getProjectSwitchSequence() === sequence) set({ switchingProjectName: null });
      }
    },

    recoverFolderProjectBackup: async (projectId, backupName, candidate) => {
      if (!isFolderStoreEnabled()) return false;
      const selected = get().currentProjectId;
      const sequence = getProjectSwitchSequence();
      const sameView = () => getProjectSwitchSequence() === sequence && get().currentProjectId === selected;
      const busy = t('请先保存修改并等待任务结束，再从备份恢复项目');
      try {
        return await withFolderChange(projectId, busy, async () => {
          // 排队期间可能已切换项目。恢复替换整库，不能覆盖仍在编辑的任一分集。
          if (!sameView()) return false;
          const state = get();
          const currentOwner = nativeBinding(state.projects.find((item) => item.id === selected))?.projectId;
          if (selected === projectId || currentOwner === projectId || getConnectedFolderProjectId() === projectId) {
            state.showToast(t('请先返回启动页，再从备份恢复当前项目'), 'info');
            return false;
          }
          if (selected && (!currentOwner || !isNativeProjectReadyForDelivery(get, currentOwner)
            || state.hasUnsavedNativeProjectWriteBlock())) {
            state.showToast(busy, 'info');
            return false;
          }
          await projectStoreRecoverBackup(projectId, backupName, candidate);
          clearPersistedFolderCanvasCache(projectId);
          deleteLocalOverviewSummary(projectId);
          const registered = getRegisteredFolderEntry(projectId);
          if (registered) replaceFolderLocation(registered);
          await probeFolderProjectRoots([projectId]).catch(() => undefined);
          await get().refreshProjectCatalog().catch(() => undefined);
          get().showToast(t('已从本地备份恢复工程库'));
          // 调用方只在原视图仍有效时继续打开恢复后的项目。
          return sameView();
        });
      } catch (error) {
        get().showToast(error instanceof Error ? error.message : t('从备份恢复工程库失败'), 'error');
        return false;
      }
    },

    deleteProject: async (id, options) => {
      const state = get();
      const target = state.projects.find((project) => project.id === id);
      if (options?.offlineRegistration) {
        const { projectId, rootPath } = options.offlineRegistration;
        const binding = nativeBinding(target);
        if (options.recycleMedia !== false || binding?.projectId !== projectId || binding.episodeId !== null
          || !rootPath || getRegisteredFolderEntry(projectId)?.rootPath !== rootPath) {
          state.showToast(t('项目登记已变化，请刷新列表后重试'), 'error');
          return;
        }
        return removeOfflineRegistration(id, projectId, rootPath);
      }
      if (!target) return;
      if (options?.unregisterOnly) {
        // 脱机也可撤销本机登记，不读外盘工程库，不清理旧库、任务或项目域记录。
        const binding = nativeBinding(target);
        const entry = binding && getRegisteredFolderEntry(binding.projectId);
        const failed = t('从列表移除项目失败，请重试');
        const busy = t('请先保存修改并等待任务结束，再从列表移除项目');
        if (!isFolderStoreEnabled() || !binding || binding.episodeId !== null || !entry) {
          state.showToast(failed, 'error');
          return;
        }
        const { projectId } = binding;
        const isActive = () => {
          const current = get();
          return nativeBinding(current.projects.find((item) => item.id === current.currentProjectId))?.projectId === projectId;
        };
        if (isActive()) {
          if (!isNativeProjectReadyForDelivery(get, projectId)) {
            state.showToast(busy, 'info');
            return;
          }
          if (!await state.returnToStartPage()) return;
        }
        try {
          await withFolderChange(projectId, busy, async () => {
            const unchanged = () => !isActive() && getRegisteredFolderEntry(projectId)?.rootPath === entry.rootPath;
            if (!unchanged()) throw new Error(failed);
            // 先提交隐藏标记。注销失败时登记仍优先，重试不会把旧 IDB 当作新工程。
            await hideLegacyFolderFallback(projectId);
            if (!unchanged()) throw new Error(failed);
            await unregisterFolderProject(projectId);
            removalVersion++;
            set((current) => ({ projects: current.projects.filter((item) => nativeBinding(item)?.projectId !== projectId) }));
            get().showToast(t('项目已从列表移除，文件和任务记录已保留'));
            return true;
          });
        } catch {
          get().showToast(failed, 'error');
        }
        return;
      }
      if (id === 'default') {
        // 启动失败时留下的是临时卡片，只从列表移走，项目库仍可重试读取。
        if (state.projectLoadStatus === 'error' && state.currentProjectId === null) {
          set({ projects: state.projects.filter((project) => project.id !== id) });
        }
        return;
      }
      if (state.projectLoadStatus !== 'ready' || state.switchingProjectName !== null
        || state.isCreatingProject || state.isReturningToStartPage) {
        get().showToast('项目导航中，已取消删除', 'error'); return;
      }
      const native = nativeBinding(target);
      if (!native) return;
      {
        const activeId = state.currentProjectId;
        const activeBinding = nativeBinding(state.projects.find((item) => item.id === activeId));
        const activeOwner = activeBinding?.projectId === native.projectId;
        if (projectImportsApplying.has(native.projectId)) return;
        const navigationSequence = getProjectSwitchSequence();
        const runtime = activeOwner ? nativeRuntime.get(get) : undefined;
        if (activeOwner && (!runtime || runtime.activeId !== activeId || await get().saveCurrentProjectSilent() !== activeId)) return;
        const latest = get();
        if (getProjectSwitchSequence() !== navigationSequence || latest.currentProjectId !== activeId
          || activeOwner && nativeRuntime.get(get) !== runtime || projectImportsApplying.has(native.projectId)
          || latest.projectLoadStatus !== 'ready' || latest.switchingProjectName !== null
          || latest.isCreatingProject || latest.isReturningToStartPage) return;
        const sequence = beginProjectSwitch();
        const isCurrent = () => {
          const current = get();
          return sequence === getProjectSwitchSequence() && current.currentProjectId === activeId
            && current.projectLoadStatus === 'ready' && (!activeOwner || nativeRuntime.get(get) === runtime);
        };
        const removingCurrent = activeOwner && (!native.episodeId || native.canvasId === activeId);
        const assertCanDelete = () => {
          if (!isCurrent()) throw new Error('项目已切换，删除已停止');
          if (removingCurrent && nativeCanvasHasUnsavedEdits(runtime, get())) {
            throw new Error('保存期间画布有新编辑，已保留当前画布，请保存后再删除');
          }
        };
        const previousContext = latest.projectExecutionContext;
        let previousRevision: number | undefined, writeStarted = false;
        let projectDeleted = false;
        const commitDeletion = async (write: (options: { signal: AbortSignal }) => Promise<unknown>) => {
          assertCanDelete();
          const controller = new AbortController();
          const unsubscribe = api.subscribe(() => {
            try { assertCanDelete(); } catch (error) { controller.abort(error); }
          });
          try {
            writeStarted = true;
            await write({ signal: controller.signal });
          } catch (error) {
            controller.signal.throwIfAborted();
            throw error;
          } finally { unsubscribe(); }
        };
        const recycleRequestId = options?.recycleMedia === true && !native.episodeId && fileService.isTauriEnv()
          ? crypto.randomUUID() : undefined;
        projectImportsApplying.add(native.projectId);
        if (activeOwner) set({ switchingProjectName: '正在删除项目', projectExecutionContext: null });
        try {
          if (runtime) await runtime.tail;
          assertCanDelete();
          const capture = await readNativeProjectCapture(native.projectId);
          if (!capture) throw new Error('项目不存在');
          previousRevision = capture.changeRevision;
          assertCanDelete();
          const recycle = recycleRequestId ? await import('../../services/fs/nativeProjectRecycle') : undefined;
          const recycleRoot = recycle ? await recycle.readNativeProjectRecycleRoot(native.projectId) : undefined;
          const recycleInput = recycleRequestId ? { recycleRequestId,
            ...(recycleRoot && options?.includeRecoveryPoints === true ? { includeRecoveryPoints: true } : {}) } : {};
          assertCanDelete();
          if (native.episodeId) {
            const episode = capture.aggregate.episodes.find((item) => item.id === native.episodeId);
            const body = capture.aggregate.episodeContents.find((item) => item.episodeId === native.episodeId);
            const canvas = capture.aggregate.canvases.find((item) => item.id === native.canvasId);
            if (!episode || !body || !canvas) throw new Error('分集身份已变化');
            cancelProjectCanvasDerivations(canvas.id); stopProjectAgentTasks(canvas.id);
            await commitDeletion((options) => deleteNativeEpisode({ projectId: native.projectId, expectedProjectEpoch: capture.aggregate.project.epoch,
              episodeId: episode.id, expectedCanvasId: canvas.id, expectedEpisodeRevision: episode.revision,
              expectedContentRevision: body.revision, expectedCanvasEpoch: canvas.epoch, expectedCanvasRevision: canvas.revision }, options));
            void deleteProjectAuxiliaryDomainData([episode.id, canvas.id]).catch(() => undefined);
          } else if (isFolderStoreEnabled() && isRegisteredFolderProject(native.projectId)) {
            const ids = capture.aggregate.canvases.map((canvas) => canvas.id);
            ids.forEach((canvasId) => { cancelProjectCanvasDerivations(canvasId); stopProjectAgentTasks(canvasId); });
            await closeActiveFolderProject(native.projectId);
            if (options?.recycleMedia === true) {
              const targetRoot = recycleRoot;
              if (!targetRoot) throw new Error('原项目文件夹路径不可用，无法移入回收站');
              const { moveToTrash } = await import('../../services/fs/trash');
              await moveToTrash(targetRoot, { throwOnError: true, nativeProjectId: native.projectId });
              forgetFolderRegistryEntry(native.projectId);
              deleteLocalOverviewSummary(native.projectId);
              clearPersistedFolderCanvasCache(native.projectId);
            } else {
              await unregisterFolderProject(native.projectId);
            }
            // 若该项目曾由 v0.11.x IDB 原位升级，清理原 IDB 兜底副本避免下次刷新复活。
            await retireLegacyNativeIdbCopyIfPresent(native.projectId).catch(() => undefined);
            projectDeleted = true;
            stopPollingForDeletedProjects(ids);
            void deleteProjectAuxiliaryDomainData([native.projectId, ...capture.aggregate.episodes.map((e) => e.id), ...ids]).catch(() => undefined);
            set((current) => ({
              projects: current.projects.filter((item) => nativeBinding(item)?.projectId !== native.projectId),
              ...(activeOwner ? {
                currentProjectId: null, projectExecutionContext: undefined, projectName: '', nodes: [], edges: [], groups: [],
                history: [], historyIndex: -1, selectedNodeIds: [], activeConversationId: null, projectLoadStatus: 'ready' as const,
              } : {}),
            }));
            get().showToast(
              options?.recycleMedia === true
                ? t('项目已删除，素材已移入系统回收站')
                : t('项目已删除，素材目录已保留'),
            );
            return;
          } else {
            const ids = capture.aggregate.canvases.map((canvas) => canvas.id);
            ids.forEach((canvasId) => { cancelProjectCanvasDerivations(canvasId); stopProjectAgentTasks(canvasId); });
            await commitDeletion((options) => deleteNativeProject({ projectId: native.projectId, expectedProjectEpoch: capture.aggregate.project.epoch,
              expectedChangeRevision: capture.changeRevision, ...recycleInput }, options));
            projectDeleted = true;
            stopPollingForDeletedProjects(ids);
            void deleteProjectAuxiliaryDomainData([native.projectId, ...capture.aggregate.episodes.map((e) => e.id), ...ids]).catch(() => undefined);
          }
          const entry = await loadNativeEntry(native.projectId);
          assertCanDelete();
          if (entry) {
            if (activeOwner && activeId) {
              const nextId = activeId === id ? (entry.episodes[0]?.canvasId ?? entry.project.id) : activeId;
              const keepCanvas = nextId === activeId;
              await activateNativeProject(set, get, entry, nextId, assertCanDelete, keepCanvas, keepCanvas ? runtime : undefined);
              get().loadConversationsForProject(nextId).catch((e) => console.warn('[删除分集] 加载会话失败:', e));
              if (nextId !== activeId) {
                rememberActiveProject(nextId);
                get().repairInterruptedForProject(nextId).catch((e) => console.warn('[删除分集] 修复中断消息失败:', e));
                get().loadAgentTasksForProject(nextId).catch((e) => console.warn('[删除分集] 加载任务失败:', e));
                get().loadProjectMemoriesForProject(native.projectId).catch((e) => console.warn('[删除分集] 加载项目记忆失败:', e));
              }
            } else set((current) => ({ projects: [...current.projects.filter((item) => nativeBinding(item)?.projectId !== native.projectId), ...projectNativeCatalogEntry(entry)] }));
          } else {
            if (!projectDeleted) throw new Error('分集已删除，作品目录无法刷新，已保留当前画布');
            set((current) => ({ projects: current.projects.filter((item) => nativeBinding(item)?.projectId !== native.projectId),
              ...(activeOwner ? { currentProjectId: null, projectExecutionContext: undefined, projectName: '', nodes: [], edges: [], groups: [],
                history: [], historyIndex: -1, selectedNodeIds: [], activeConversationId: null, projectLoadStatus: 'ready' as const } : {}) }));
            if (recycle && recycleRequestId) {
              const result = await recycle.recycleRetiredNativeProjectDirectory(native.projectId, recycleRequestId, recycleRoot, () => {
                if (sequence !== getProjectSwitchSequence() || get().projects.some((item) => nativeBinding(item)?.projectId === native.projectId)) {
                  throw new Error('项目状态已变化，停止素材回收');
                }
              });
              if (result === 'recycled') get().showToast(t('项目已删除，素材已移入系统回收站'));
              else if (result === 'retained-recovery-points') get().showToast(t('项目已删除。因恢复点仍需要这些素材，目录已保留。'), 'info');
              else get().showToast(result === 'retained' ? t('项目已删除，素材目录已保留')
                : t('项目已删除，素材回收结果待核对'), 'info');
            }
          }
        } catch (error) {
          if (activeOwner && isCurrent()) {
            let unchanged = !writeStarted;
            if (writeStarted && previousRevision !== undefined) try {
              unchanged = (await readNativeProjectCapture(native.projectId))?.changeRevision === previousRevision;
            } catch { /* 无法核实提交结果 */ }
            if (isCurrent()) set(unchanged
              ? { projectLoadStatus: 'ready', projectExecutionContext: previousContext }
              : { projectLoadStatus: 'error', projectExecutionContext: null });
          }
          get().showToast(recycleRequestId && projectDeleted ? t('项目已删除，素材目录已保留')
            : error instanceof Error ? error.message : '删除失败，原数据已保留', 'error');
        } finally {
          projectImportsApplying.delete(native.projectId);
          if (activeOwner && sequence === getProjectSwitchSequence()) set({ switchingProjectName: null });
        }
        return;
      }
    },

    switchProject: async (requestedId, options) => {
      const source = get(), currentProjectId = source.currentProjectId;
      if (options?.signal?.aborted || source.isReturningToStartPage || source.isCreatingProject
        || source.projectLoadStatus === 'loading') return;
      if (!source.projects.some((project) => project.id === requestedId)) return;
      if (hasMediaImportBlockingNavigation(source)) return;
      if (source.projectLoadStatus === 'readonly' && source.hasUnsavedNativeProjectWriteBlock()) {
        source.showToast(NATIVE_PROJECT_PENDING_EDITS, 'error');
        return;
      }
      const sourceOwner = nativeBinding(source.projects.find((item) => item.id === currentProjectId))?.projectId;
      if (projectImportsApplying.has(requestedId)
        || projectImportsApplying.has(seriesOwnerId(source.projects, requestedId))
        || sourceOwner && projectImportsApplying.has(sourceOwner)) return;
      // 剧集项目自身没有画布，点它等于打开它的分集。
      // ponytail: 固定开第一集；要「回到上次打开的那集」再往剧集记录里存一个 lastEpisodeId。
      const id = resolveOpenTargetId(source.projects, requestedId);
      const switchSequence = beginProjectSwitch();
      const isLatestSwitch = () => switchSequence === getProjectSwitchSequence() && !options?.signal?.aborted
        && !projectImportsApplying.has(id) && !projectImportsApplying.has(seriesOwnerId(get().projects, id))
        && (!sourceOwner || !projectImportsApplying.has(sourceOwner));
      const sourceRuntime = sourceOwner && source.projectLoadStatus === 'ready' ? nativeRuntime.get(get) : undefined;
      const assertCanReplaceSource = () => {
        if (!isLatestSwitch()) throw new Error('项目切换已取消');
        const latest = get();
        if (source.projectLoadStatus === 'readonly' && latest.hasUnsavedNativeProjectWriteBlock()) throw new Error(NATIVE_PROJECT_PENDING_EDITS);
        if (latest.currentProjectId !== currentProjectId || sourceRuntime
          && (nativeRuntime.get(get) !== sourceRuntime || nativeCanvasHasUnsavedEdits(sourceRuntime, latest))) {
          throw new Error('保存期间画布有新变化，已保留当前项目，请稍后再切换');
        }
      };
        if (currentProjectId && currentProjectId !== id) {
          cancelProjectCanvasDerivations(currentProjectId);
        }
      // 遮罩由 switchingProjectName 驱动；后来的切换会接管它，所以只有最新一次负责收尾。
      set({ switchingProjectName: get().projects.find((p) => p.id === id)?.name ?? '' });
      let openingFolder = false;
      let recover: ReturnType<typeof prepareFolderRecovery>;
      try {
        const saveError = '当前项目保存失败，已取消项目切换';
        const writes = pendingChat(source);
        if (writes) {
          const written = await writes;
          if (!isLatestSwitch() || !canLeaveAfterChat(source, written, saveError)) return;
        }
        if (get().projectLoadStatus === 'ready') {
          if (options?.captureSnapshot) {
            void get().captureCurrentProjectSnapshot({
              allowProjectChange: true,
              persistSnapshot: true,
            });
          }
          const savedId = await get().saveCurrentProject();
          const finalWrites = pendingChat(source);
          const saved = !currentProjectId || (savedId === currentProjectId && (!finalWrites || await finalWrites));
          if (!isLatestSwitch() || !canLeaveAfterChat(source, saved, saveError)) return;
        }
        assertCanReplaceSource();

        const project = get().projects.find((p) => p.id === id);
        if (!project) return;

        const native = nativeBinding(project);
        if (!native) throw new Error('项目格式已不受支持，请使用新版项目格式');
        if (isFolderStoreEnabled() && !isRegisteredFolderProject(native.projectId)) {
          await upgradeLegacyNativeProjectToFolder(native.projectId).catch(() => false);
          if (!isLatestSwitch()) return;
        }
        openingFolder = !!options?.throwOnFolderOpenError && isRegisteredFolderProject(native.projectId);
        const entry = await loadNativeEntry(native.projectId);
        if (!isLatestSwitch()) return;
        if (!entry) throw new Error('项目已不存在');
        recover = prepareFolderRecovery(source, switchSequence, native.projectId);
        const openedId = await activateNativeProject(set, get, entry, id, assertCanReplaceSource);
        recover = undefined;
        openingFolder = false;
        rememberActiveProject(openedId);
        get().loadConversationsForProject(openedId).catch((e) => console.warn('[切换项目] 加载会话失败:', e));
        get().repairInterruptedForProject(openedId).catch((e) => console.warn('[切换项目] 修复中断消息失败:', e));
        get().loadAgentTasksForProject(openedId).catch((e) => console.warn('[切换项目] 加载 Agent 任务失败:', e));
        get().loadProjectMemoriesForProject(native.projectId).catch((e) => console.warn('[切换项目] 加载项目记忆失败:', e));
        setTimeout(() => window.dispatchEvent(new CustomEvent('canvas-fit-view')), 0);
        return openedId;
      } catch (error) {
        if (!isLatestSwitch()) return;
        if (openingFolder) {
          const storeError = parseProjectStoreError(error);
          if (storeError?.code === 'corrupt' || storeError?.code === 'directoryUnavailable') throw storeError;
        }
        get().showToast(error instanceof Error ? error.message : '项目切换失败，已保留当前画布', 'error');
        return undefined;
      } finally {
        if (recover) await recover();
        if (switchSequence === getProjectSwitchSequence()) set({ switchingProjectName: null });
      }
    },

    returnToStartPage: async () => {
      const source = get(), projectId = source.currentProjectId, sequence = getProjectSwitchSequence();
      if (!projectId) return true;
      if (source.isReturningToStartPage || source.isCreatingProject || source.switchingProjectName !== null) return false;
      if (hasMediaImportBlockingNavigation(source)) return false;
      try {
        // 工作台可能仍在画布背后或独立窗口中。确认草稿时暂不冻结保存上下文。
        const prepareWorkbench = prepareScriptWorkbenchStartPage();
        if (prepareWorkbench && !await prepareWorkbench) return false;
      } catch {
        get().showToast('返回启动页失败，已保留当前画布，请重试', 'error');
        return false;
      }
      const state = get();
      if (state.currentProjectId !== projectId || getProjectSwitchSequence() !== sequence
        || state.isReturningToStartPage || state.isCreatingProject || state.switchingProjectName !== null) return false;
      if (hasMediaImportBlockingNavigation(state)) return false;
      const leavingReadonly = state.projectLoadStatus === 'readonly';
      if (leavingReadonly && state.hasUnsavedNativeProjectWriteBlock()) {
        state.showToast(NATIVE_PROJECT_PENDING_EDITS, 'error');
        return false;
      }
      if (state.projectLoadStatus !== 'ready' && !leavingReadonly) {
        state.showToast('项目尚未成功加载，暂时无法返回启动页', 'error');
        return false;
      }
      set({ isReturningToStartPage: true });
      try {
        // 先绘制返回状态。缩略图是派生预览，不能阻塞必要保存和导航。
        const writes = pendingChat(state);
        await waitForLoadingPaint();
        const written = !writes || await writes;
        const saveError = '返回启动页失败，已保留当前画布，请重试';
        if (getProjectSwitchSequence() !== sequence || !canLeaveAfterChat(state, written, saveError)) return false;
        const savingState = get();
        let savedId: string | undefined;
        if (leavingReadonly) {
          if (savingState.hasUnsavedNativeProjectWriteBlock()) return false;
          savedId = projectId;
        } else {
          // 正文先入队，空图清理或缓存预览的补丁随后排队，不能抢占必要保存。
          const saving = savingState.saveCurrentProjectSilent();
          void get().captureCurrentProjectSnapshot({ allowProjectChange: true, persistSnapshot: true }).catch(() => undefined);
          savedId = await saving;
        }
        if (savedId !== projectId) return false;
        const finalWrites = pendingChat(state);
        const finalWritten = !finalWrites || await finalWrites;
        if (getProjectSwitchSequence() !== sequence || !canLeaveAfterChat(state, finalWritten, saveError)) return false;
        const latest = get();
        // 保存期间 MCP 或生成任务仍可回填；卸载前必须确认没有落在这次快照之后的新内容。
        if (latest.nodes !== savingState.nodes || latest.edges !== savingState.edges
          || latest.groups !== savingState.groups || latest.dramaAssets !== savingState.dramaAssets) {
          latest.showToast('保存期间画布有新变化，已保留当前项目，请稍后再返回启动页', 'error');
          return false;
        }
        cancelProjectCanvasDerivations(projectId);
        clearProjectSnapshot(projectId);
        await closeActiveFolderProject().catch(() => undefined);
        set({
          currentProjectId: null,
          projectWorkspaceView: 'canvas',
          scriptWorkbenchOpenProjectId: null,
          projectExecutionContext: undefined,
          nativeProjectWriteBlock: null,
          projectName: '',
          projectLoadStatus: 'ready',
          nodes: [], edges: [], groups: [],
          history: [], historyIndex: -1, selectedNodeIds: [],
          activeNodeId: null, dialogPosition: null, pendingPresetAction: null,
          nodePickerOpen: false, projectLibraryOpen: false,
          assetsPanelOpen: false, characterLibraryOpen: false, characterActionLibraryOpen: false,
          historyPanelOpen: false, dramaAssetsPanelOpen: false, workflowPanelOpen: false,
          chatOpen: false, activeConversationId: null, chatComposerLiveDraft: '', reversePromptRequest: null,
        });
        return true;
      } catch {
        get().showToast('返回启动页失败，已保留当前画布，请重试', 'error');
        return false;
      } finally {
        set({ isReturningToStartPage: false });
      }
    },

    refreshProjectCatalog: async () => {
      const version = removalVersion;
      const catalog = await loadProjectCatalog();
      // 源目录读取、旧库合并或素材索引同步期间已移除过项目，不能回写旧列表。
      if (version !== removalVersion) return;
      set((state) => {
        const currentId = state.currentProjectId;
        const current = state.projects.find((item) => item.id === currentId);
        const ownerId = current?.parentId ?? currentId;
        const activeNativeOwner = nativeBinding(current)?.projectId;
        return { projects: catalog.projects.map((item) => {
          const old = state.projects.find((entry) => entry.id === item.id);
          if (!old) return item;
          const binding = nativeBinding(item);
          if (item.id === currentId || item.id === ownerId || binding && binding.projectId === activeNativeOwner && item.id === activeNativeOwner) return old;
          return item;
        }) };
      });
    },

    loadProject: async () => {
      const sequence = beginProjectSwitch();
      const assertCurrent = () => { if (sequence !== getProjectSwitchSequence()) throw new Error('项目加载已被新的导航取代'); };
      try {
        const catalog = await loadProjectCatalog();
        assertCurrent();
        if (catalog.projects.length > 0) {
          const mapped = catalog.projects;
          const current = get().currentProjectId;
          const exists = mapped.find((p) => p.id === current);
          const targetId = resolveOpenTargetId(mapped, exists ? current! : mapped[0].id);
          set({ projects: mapped, projectLoadStatus: 'loading' });

          const native = nativeBinding(mapped.find((project) => project.id === targetId));
          if (!native) throw new Error('项目目录已变化');
          if (isFolderStoreEnabled() && !isRegisteredFolderProject(native.projectId)) {
            await upgradeLegacyNativeProjectToFolder(native.projectId).catch(() => false);
            assertCurrent();
          }
          const entry = catalog.native.find((item) => item.project.id === native.projectId);
          if (!entry) throw new Error('项目目录已变化');
          const openedId = await activateNativeProject(set, get, entry, targetId, assertCurrent);
          rememberActiveProject(openedId);
        }
      } catch (error) {
        if (sequence !== getProjectSwitchSequence()) return;
        console.error('Load failed:', error);
        set({ currentProjectId: null, projectExecutionContext: undefined, projectLoadStatus: 'error' });
        get().showToast('项目列表读取失败，未创建空项目', 'error');
      }
    },

    initFromDb: () => {
      if (get().projectInitialized) return Promise.resolve();
      const pending = projectInitializations.get(get);
      if (pending) return pending;
      const initializationSequence = beginProjectSwitch();
      const assertInitialization = () => { if (initializationSequence !== getProjectSwitchSequence()) throw new Error('项目初始化已被新的导航取代'); };
      // get 与 API.getState 是同一稳定引用，首次创建和 HMR 的绑定 Store 都能共用。
      const initialization: Promise<void> = Promise.resolve().then(async () => {
        set({ currentProjectId: null, projectExecutionContext: undefined, projectLoadStatus: 'loading' });
        try {
          await Promise.all([get().loadConfig(), get().loadWorkflows(), get().loadPresets(), get().loadSkills(), get().loadSubAgentProfiles(), get().loadCustomStyles(), get().loadToolbarLayouts(), get().loadPlugins()]);
          await get().loadAppearanceThemes();
          assertInitialization();

          const catalog = await loadProjectCatalog();
          assertInitialization();
          let activeProjectId: string | null = null;
          const mapped = catalog.projects.filter((project) => project.id !== 'default');
          const recoveringWebview = await isWebviewRecovery();
          assertInitialization();
          const demoQuery = !recoveringWebview && typeof window !== 'undefined' && window.frameElement
            && !fileService.isTauriEnv() ? new URLSearchParams(window.location.search).get('demoProject') : null;
          const demoProjectId = (demoQuery === WEB_DEMO_QUERY_ID || demoQuery === WEB_DEMO_CANVAS_ID)
            && mapped.some((project) => project.id === WEB_DEMO_CANVAS_ID)
            ? WEB_DEMO_CANVAS_ID : null;
          if ((!demoProjectId && get().config.startupView === 'project-library') || recoveringWebview) {
            // 启动页只读摘要；选定项目后才通过既有切换流程加载画布及项目域数据。
            set({
              projects: mapped,
              currentProjectId: null,
              projectExecutionContext: undefined,
              projectName: '',
              nodes: [],
              edges: [],
              groups: [],
              history: [],
              historyIndex: -1,
              selectedNodeIds: [],
              projectLoadStatus: 'ready',
            });
          } else if (mapped.length > 0) {
            const rememberedProjectId = demoProjectId ?? await getLastActiveProjectId().catch(() => null);
            assertInitialization();
            const targetId = resolveOpenTargetId(mapped, rememberedProjectId
              && mapped.some((project) => project.id === rememberedProjectId)
              ? rememberedProjectId
              : mapped[0].id);

            const target = mapped.find((project) => project.id === targetId);
            const binding = nativeBinding(target);
            if (!binding) throw new Error('项目目录已变化');
            if (isFolderStoreEnabled() && !isRegisteredFolderProject(binding.projectId)) {
              await upgradeLegacyNativeProjectToFolder(binding.projectId).catch(() => false);
              assertInitialization();
            }
            const entry = catalog.native.find((item) => item.project.id === binding.projectId);
            if (!entry) throw new Error('项目目录已变化');
            set({ projects: mapped });
            activeProjectId = await activateNativeProject(set, get, entry, targetId, assertInitialization);
            if (!demoProjectId) rememberActiveProject(activeProjectId);
          } else {
            const projectId = `p2-${crypto.randomUUID()}`, canvasId = `c2-${crypto.randomUUID()}`;
            const [owner, canvas] = await Promise.all([resolveProjectModel(projectId), resolveProjectModel(canvasId)]);
            assertInitialization();
            if (owner.dataModel !== 'missing' || canvas.dataModel !== 'missing') throw new Error('项目身份已被占用');
            if (isFolderStoreEnabled()) {
              await createFolderProject({ projectId, canvasId, name: '默认画布' });
            } else {
              if (fileService.isTauriEnv()) await fileService.claimNativeProjectDataDir(projectId, '默认画布');
              assertInitialization();
              await createNativeProject({ projectId, canvasId, name: '默认画布' });
            }
            assertInitialization();
            nativeKnownIds.add(projectId); nativeKnownIds.add(canvasId);
            fileService.registerNativeProjectFolders([{ id: projectId, projectId }, { id: canvasId, projectId }]);
            const refreshed = await loadProjectCatalog();
            assertInitialization();
            const entry = refreshed.native.find((item) => item.project.id === projectId);
            if (!entry) throw new Error('默认项目创建后无法读取');
            set({ projects: refreshed.projects.filter((project) => project.id !== 'default') });
            activeProjectId = await activateNativeProject(set, get, entry, canvasId, assertInitialization);
            rememberActiveProject(activeProjectId);
          }
          // 恢复当前项目的对话与项目记忆
          if (activeProjectId) {
            get().loadConversationsForProject(activeProjectId).catch((e) => console.warn('[初始化] 加载会话失败:', e));
            get().repairInterruptedForProject(activeProjectId).catch((e) => console.warn('[初始化] 修复中断消息失败:', e));
            get().loadProjectMemoriesForProject(nativeBinding(get().projects.find((item) => item.id === activeProjectId))?.projectId
              ?? seriesOwnerId(get().projects, activeProjectId))
              .catch((e) => console.warn('[初始化] 加载项目记忆失败:', e));
          }
          // 即使停留在启动页，也修复所有项目的遗留 Agent 任务，禁止打开项目时自动续跑。
          await Promise.all([
            ...get().projects.map((project) => get().repairInterruptedAgentTasksForProject(project.id)),
            get().repairInterruptedAgentTasksForProject(GENERAL_ASSISTANT_SCOPE_ID),
            get().repairInterruptedForProject(GENERAL_ASSISTANT_SCOPE_ID),
          ]);
          assertInitialization();
          if (get().projectLoadStatus === 'ready' || get().projectLoadStatus === 'readonly') {
            set({ projectInitialized: true });
            void cleanupFinalizedNativeProjectImportSources();
          }
        } catch (error) {
          if (initializationSequence !== getProjectSwitchSequence()) return;
          console.error('Init from IndexedDB failed:', error);
          set({ currentProjectId: null, projectExecutionContext: undefined, projectLoadStatus: 'error' });
          get().showToast('项目数据读取失败，未创建空项目', 'error');
        }
      }).finally(() => {
        if (projectInitializations.get(get) === initialization) projectInitializations.delete(get);
      });
      projectInitializations.set(get, initialization);
      return initialization;
    },
  };
}
