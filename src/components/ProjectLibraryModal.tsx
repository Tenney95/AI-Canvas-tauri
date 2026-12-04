/**
 * 项目库弹窗，提供项目搜索、排序、创建、重命名、打开和删除等管理操作。
 */
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '@iconify/react';
import { motion } from 'framer-motion';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../store/useAppStore';
import { GENERAL_ASSISTANT_SCOPE_ID } from '../services/chat/assistantScope';
import type { RetainedNativeProjectRecycleFolder } from '../services/fs/nativeProjectRecycle';
import { listTopLevelProjects, resolveProjectCardTargetId, seriesOwnerId } from '../store/store.utils';
import type { NativeProjectViewItem } from '../store/nativeProjectView';
import type { CanvasProject } from '../types';
import * as fileService from '../services/fileService';
import { getNovelWriterProjectLineage, unlinkNovelWriterProject } from '../services/projectTransfer/novelWriterProjectLink';
import { calcFixedPosition } from '../utils/popupPosition';
import ModalOverlay from './shared/ModalOverlay';
import PopupCloseButton from './shared/PopupCloseButton';
import Select from './shared/Select';
import { useT } from '../i18n';

const RecentAssetsSection = lazy(() => import('./assets/RecentAssetsSection'));
const ProjectImportDialog = lazy(() => import('./projectImport/ProjectImportDialog'));
const ProjectImportRecoveryDialog = lazy(() => import('./projectImport/ProjectImportRecoveryDialog'));
const PendingProjectImports = lazy(() => import('./projectImport/PendingProjectImports'));

type ProjectSort = 'updated' | 'created' | 'name';
type DeleteTarget = { kind: 'project'; project: CanvasProject } | { kind: 'retained'; folder: RetainedNativeProjectRecycleFolder };
type RetainedFolderPanel = { phase: 'loading' } | { phase: 'ready'; folders: RetainedNativeProjectRecycleFolder[] } | { phase: 'error' };

const isMacOSPlatform = () => typeof navigator !== 'undefined' && /Macintosh|Mac OS X/.test(navigator.userAgent);

interface ProjectLibraryModalProps {
  isOpen: boolean;
  onClose: () => void;
  presentation?: 'modal' | 'page';
}

const projectNameCollator = new Intl.Collator('zh-CN', {
  numeric: true,
  sensitivity: 'base',
});

function formatProjectTimestamp(timestamp: number, t: (text: string, vars?: Record<string, string | number>) => string): string {
  const value = new Date(timestamp);
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfValue = new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const dayDifference = Math.round((startOfToday - startOfValue) / 86_400_000);
  const time = value.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });

  if (dayDifference === 0) return t('今天 {time}', { time });
  if (dayDifference === 1) return t('昨天 {time}', { time });
  if (value.getFullYear() === now.getFullYear()) {
    return t('{month}月{date}日 {time}', { month: value.getMonth() + 1, date: value.getDate(), time });
  }
  return t('{year}年{month}月{date}日', { year: value.getFullYear(), month: value.getMonth() + 1, date: value.getDate() });
}

/** 右键菜单估算尺寸，仅用于贴边时的翻转计算。 */
const PROJECT_MENU_WIDTH = 160;
const PROJECT_MENU_HEIGHT = 230;
const START_PAGE_PROJECT_MENU_HEIGHT = 284;

function ProjectMenuItem({ icon, label, danger, disabled, onClick }: {
  icon: string;
  label: string;
  danger?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={onClick}
      className={`flex w-full items-center gap-2 px-3 py-2 text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${danger
          ? 'text-red-400 hover:bg-red-500/10'
          : 'text-canvas-text-secondary hover:bg-canvas-hover hover:text-canvas-text'
        }`}
    >
      <Icon icon={icon} width="15" height="15" aria-hidden="true" />
      {label}
    </button>
  );
}

function ProjectSnapshotPreview({ snapshot }: { snapshot?: string }) {
  return (
    <div className="relative aspect-[16/9] w-full overflow-hidden bg-canvas-bg/60">
      {snapshot ? (
        <img
          src={snapshot}
          alt=""
          loading="lazy"
          className="h-full w-full object-cover"
          draggable={false}
        />
      ) : (
        <div className="flex h-full items-center justify-center text-canvas-text-muted">
          <span className="flex h-11 w-11 items-center justify-center rounded-lg border border-canvas-border bg-canvas-card">
            <Icon icon="mdi:vector-square" width="22" height="22" aria-hidden="true" />
          </span>
        </div>
      )}
    </div>
  );
}

export default function ProjectLibraryModal({ isOpen, onClose, presentation = 'modal' }: ProjectLibraryModalProps) {
  const t = useT();
  const isTauri = typeof window !== 'undefined' && '__TAURI__' in window;
  const isStartPage = presentation === 'page';
  const isMacOS = isMacOSPlatform();
  const resourcePageOpen = useAppStore((state) => isStartPage && state.assetsPanelOpen && state.assetsPanelMode === 'page');
  const projectLoadStatus = useAppStore((state) => state.projectLoadStatus);
  const {
    projects, currentProjectId, createProject, renameProject, switchProject, deleteProject,
    exportProject, duplicateProject, isCreatingProject,
  } = useAppStore(
    useShallow((state) => ({
      projects: state.projects,
      currentProjectId: state.currentProjectId,
      createProject: state.createProject,
      renameProject: state.renameProject,
      switchProject: state.switchProject,
      deleteProject: state.deleteProject,
      exportProject: state.exportProject,
      duplicateProject: state.duplicateProject,
      isCreatingProject: state.isCreatingProject,
    })),
  );
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<ProjectSort>('updated');
  const [isCreating, setIsCreating] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  const [renameTargetId, setRenameTargetId] = useState<string | null>(null);
  const [renameProjectName, setRenameProjectName] = useState('');
  const [isRenaming, setIsRenaming] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [retainedPanel, setRetainedPanel] = useState<RetainedFolderPanel | null>(null);
  const retainedLoad = useRef<AbortController | undefined>(undefined);
  const [exportingId, setExportingId] = useState<string | null>(null);
  const [importMode, setImportMode] = useState<'standard' | 'novelWriter' | null>(null);
  const isImporting = importMode !== null;
  const [recoveryOwnerId, setRecoveryOwnerId] = useState<string | null>(null);
  const [duplicatingId, setDuplicatingId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<{ project: CanvasProject; x: number; y: number } | null>(null);
  const [isOpeningProject, setIsOpeningProject] = useState(false);
  const projectBusy = isOpeningProject || isCreatingProject || isImporting || !!recoveryOwnerId || projectLoadStatus === 'loading';
  const listUnavailable = projectLoadStatus === 'error' && projects.length === 0;
  const searchInputRef = useRef<HTMLInputElement>(null);
  const createInputRef = useRef<HTMLInputElement>(null);
  const projectGridRef = useRef<HTMLDivElement>(null);
  const [projectGridMaxHeight, setProjectGridMaxHeight] = useState<number>();

  // 项目库只列顶层项目；分集在画布右侧的分集栏里管理。
  const topLevelProjects = useMemo(() => listTopLevelProjects(projects), [projects]);
  const activeProjectId = currentProjectId ? seriesOwnerId(projects, currentProjectId) : null;
  const openedCanvasId = projectLoadStatus === 'ready' || projectLoadStatus === 'readonly' ? currentProjectId : null;
  const projectToDelete = deleteTarget?.kind === 'project' ? deleteTarget.project : null;
  const deleteEpisodeCount = projectToDelete ? projects.filter((project) => project.parentId === projectToDelete.id).length : 0;
  const deleteBinding = (projectToDelete as Partial<NativeProjectViewItem> | null)?.nativeView;
  const recycleMediaOnDelete = isTauri && deleteBinding?.episodeId === null;
  const menuBinding = (contextMenu?.project as Partial<NativeProjectViewItem> | undefined)?.nativeView;
  const linkedMenuProjectId = isTauri && menuBinding?.episodeId === null && getNovelWriterProjectLineage(menuBinding.projectId)
    ? menuBinding.projectId : null;

  const visibleProjects = useMemo(() => {
    const normalizedQuery = query.trim().toLocaleLowerCase('zh-CN');
    return topLevelProjects
      .filter((project) => project.name.toLocaleLowerCase('zh-CN').includes(normalizedQuery))
      .sort((left, right) => {
        if (left.id === activeProjectId) return -1;
        if (right.id === activeProjectId) return 1;
        if (sort === 'name') return projectNameCollator.compare(left.name, right.name);
        if (sort === 'created') return right.createdAt - left.createdAt;
        return right.updatedAt - left.updatedAt;
      });
  }, [activeProjectId, topLevelProjects, query, sort]);

  const coverTargets = useMemo(() => {
    const targets = new Map<string, CanvasProject | undefined>();
    if (!isOpen || resourcePageOpen) return targets;
    const byId = new Map(projects.map((project) => [project.id, project]));
    for (const project of visibleProjects) {
      if (project.snapshot) continue;
      const targetId = project.id === activeProjectId && openedCanvasId
        ? openedCanvasId : resolveProjectCardTargetId(projects, project.id);
      targets.set(project.id, byId.get(targetId));
    }
    return targets;
  }, [projects, visibleProjects, activeProjectId, openedCanvasId, isOpen, resourcePageOpen]);
  const [nativeCovers, setNativeCovers] = useState<{ targets: typeof coverTargets; snapshots: Map<string, string> }>();
  useEffect(() => {
    if (!isOpen || resourcePageOpen) return;
    const targets = [...coverTargets.values()].flatMap((project) => {
      const binding = (project as NativeProjectViewItem | undefined)?.nativeView;
      return !project?.snapshot && binding?.canvasId ? [{ projectId: binding.projectId, canvasId: binding.canvasId }] : [];
    });
    if (!targets.length) return;
    const controller = new AbortController();
    void import('../services/indexedDb/nativeProjectRepository')
      .then(({ readNativeCanvasPreviews }) => readNativeCanvasPreviews(targets, { signal: controller.signal }))
      .then((previews) => {
        if (!controller.signal.aborted) {
          setNativeCovers({ targets: coverTargets, snapshots: new Map([...previews].map(([id, preview]) => [id, preview.snapshot])) });
        }
      }).catch(() => { /* 封面不可读时仍允许打开项目。 */ });
    return () => controller.abort();
  }, [coverTargets, isOpen, resourcePageOpen]);

  useLayoutEffect(() => {
    const grid = projectGridRef.current;
    if (!isOpen || !isStartPage || resourcePageOpen || !grid) return;
    // 按实际响应式行高限制两行，窗口缩放和新建卡片展开时同步更新。
    const measure = () => {
      const style = getComputedStyle(grid);
      const rows = style.gridTemplateRows.split(/\s+/).slice(0, 2).map((row) => parseFloat(row)).filter(Number.isFinite);
      const gap = parseFloat(style.rowGap) || 0;
      setProjectGridMaxHeight(rows.length ? rows.reduce((sum, height) => sum + height, 0) + gap * (rows.length - 1) : undefined);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(grid);
    return () => observer.disconnect();
  }, [isOpen, isStartPage, resourcePageOpen, visibleProjects, isCreating]);

  useEffect(() => {
    if (!isOpen || resourcePageOpen) return;
    const focusFrame = requestAnimationFrame(() => searchInputRef.current?.focus());
    return () => cancelAnimationFrame(focusFrame);
  }, [isOpen, resourcePageOpen]);

  useEffect(() => {
    if (!isCreating) return;
    const focusFrame = requestAnimationFrame(() => createInputRef.current?.focus());
    return () => cancelAnimationFrame(focusFrame);
  }, [isCreating]);

  useEffect(() => () => retainedLoad.current?.abort(), []);

  const closeRetainedPanel = () => {
    retainedLoad.current?.abort();
    setRetainedPanel(null);
  };

  const closeLibrary = () => {
    setQuery('');
    setContextMenu(null);
    setIsCreating(false);
    setNewProjectName('');
    setRenameTargetId(null);
    setRenameProjectName('');
    setIsRenaming(false);
    setDeleteTarget(null);
    setIsDeleting(false);
    closeRetainedPanel();
    onClose();
  };

  const requestClose = () => {
    if (projectBusy || isDeleting) return;
    if (contextMenu) {
      setContextMenu(null);
      return;
    }
    if (deleteTarget) {
      setDeleteTarget(null);
      return;
    }
    if (renameTargetId) {
      setRenameTargetId(null);
      setRenameProjectName('');
      return;
    }
    if (retainedPanel) {
      closeRetainedPanel();
      return;
    }
    if (!isStartPage) closeLibrary();
  };

  const openProject = async (projectId: string, openWorkbench = false) => {
    if (projectBusy || listUnavailable) return;
    // 当前剧集直接沿用已打开的画布，即使本机偏好不可读也不用重新加载。
    if (projectId === activeProjectId && openedCanvasId) {
      if (openWorkbench && projectLoadStatus === 'ready') useAppStore.getState().requestScriptWorkbenchOpen(openedCanvasId);
      closeLibrary();
      return;
    }
    // 只有从项目库切走才重拍缩略图 —— 这里是唯一会看到缩略图的地方
    setIsOpeningProject(true);
    try {
      const targetId = resolveProjectCardTargetId(useAppStore.getState().projects, projectId);
      const openedId = await switchProject(targetId, { captureSnapshot: !isStartPage });
      const state = useAppStore.getState();
      if (openedId === targetId && state.currentProjectId === targetId
        && (targetId === projectId || state.projects.some((project) => project.id === targetId && project.parentId === projectId))
        && (state.projectLoadStatus === 'ready' || state.projectLoadStatus === 'readonly')) {
        if (openWorkbench && state.projectLoadStatus === 'ready') state.requestScriptWorkbenchOpen(targetId);
        closeLibrary();
      }
    } catch {
      useAppStore.getState().showToast(t('项目打开失败，请重试'), 'error');
    } finally {
      setIsOpeningProject(false);
    }
  };

  const submitNewProject = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const name = newProjectName.trim();
    if (!name || projectBusy) return;
    const projectId = await createProject(name);
    if (projectId) closeLibrary();
  };

  const beginRenameProject = (project: CanvasProject) => {
    setIsCreating(false);
    setNewProjectName('');
    setRenameTargetId(project.id);
    setRenameProjectName(project.name);
  };

  const cancelRenameProject = () => {
    if (isRenaming) return;
    setRenameTargetId(null);
    setRenameProjectName('');
  };

  const submitRenameProject = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!renameTargetId || isRenaming) return;
    const name = renameProjectName.trim();
    if (!name) return;

    setIsRenaming(true);
    try {
      if (await renameProject(renameTargetId, name)) {
        setRenameTargetId(null);
        setRenameProjectName('');
      }
    } finally {
      setIsRenaming(false);
    }
  };

  const runExportProject = async (project: CanvasProject) => {
    if (exportingId || isImporting) return;
    setExportingId(project.id);
    try {
      await exportProject(project.id);
    } finally {
      setExportingId(null);
    }
  };

  const openProjectFolder = async (project: CanvasProject) => {
    try {
      const dir = await fileService.ensureProjectDataDir(project.id);
      if (dir) await fileService.openDirectoryInFileManager(dir);
    } catch (error) {
      console.warn('[项目库] 打开项目文件夹失败:', error);
    }
  };

  const runDuplicateProject = async (project: CanvasProject) => {
    if (duplicatingId) return;
    setDuplicatingId(project.id);
    try {
      await duplicateProject(project.id);
    } finally {
      setDuplicatingId(null);
    }
  };

  const runImportProject = (mode: 'standard' | 'novelWriter' = 'standard') => {
    if (projectBusy || listUnavailable) return;
    if (isImporting || exportingId) return;
    setImportMode(mode);
  };

  const loadRetainedPanel = async () => {
    retainedLoad.current?.abort();
    const controller = new AbortController();
    retainedLoad.current = controller;
    setRetainedPanel({ phase: 'loading' });
    try {
      const { listRetainedNativeProjectRecycleFolders } = await import('../services/fs/nativeProjectRecycle');
      const folders = await listRetainedNativeProjectRecycleFolders();
      if (!controller.signal.aborted) setRetainedPanel({ phase: 'ready', folders });
    } catch {
      if (!controller.signal.aborted) setRetainedPanel({ phase: 'error' });
    }
  };

  const canDeleteProject = (project: CanvasProject) => !projectBusy && (project.id === 'default'
    ? projectLoadStatus === 'error' && currentProjectId === null
    : projectLoadStatus === 'ready');
  const canConfirmDelete = projectToDelete ? canDeleteProject(projectToDelete) : !projectBusy && projectLoadStatus === 'ready';

  const confirmDeleteProject = async () => {
    if (!deleteTarget || isDeleting || !canConfirmDelete) return;
    setIsDeleting(true);
    try {
      if (deleteTarget.kind === 'retained') {
        const { projectId, requestId } = deleteTarget.folder;
        const { recyclePreviouslyRetainedNativeProjectDirectory } = await import('../services/fs/nativeProjectRecycle');
        const result = await recyclePreviouslyRetainedNativeProjectDirectory(projectId, requestId);
        const showToast = useAppStore.getState().showToast;
        if (result === 'recycled') showToast(t('素材已移入系统回收站，恢复点已清理'));
        else if (result === 'unconfirmed') showToast(t('项目已删除，素材回收结果待核对'), 'info');
        else showToast(t('未能回收此目录，恢复点已保留'), 'info');
        void loadRetainedPanel();
      } else if (recycleMediaOnDelete) await deleteProject(deleteTarget.project.id, { recycleMedia: true, includeRecoveryPoints: true });
      else await deleteProject(deleteTarget.project.id);
      setDeleteTarget(null);
    } catch {
      useAppStore.getState().showToast(t('无法确认清理结果，请检查系统回收站。'), 'error');
      setDeleteTarget(null);
    } finally {
      setIsDeleting(false);
    }
  };

  const focusFirstProject = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      document.querySelector<HTMLElement>('[data-project-library-card]')?.focus();
    } else if (event.key === 'Enter' && visibleProjects.length === 1) {
      event.preventDefault();
      openProject(visibleProjects[0].id);
    }
  };

  const projectHeading = (
    <div className="flex shrink-0 items-baseline gap-2">
      <h2 className="text-sm font-semibold text-canvas-text">{t('项目')}</h2>
      <span className="text-[11px] tabular-nums text-canvas-text-muted">{topLevelProjects.length}</span>
    </div>
  );

  const content = (
      <div className="relative flex min-h-0 flex-1 select-none flex-col" aria-busy={projectBusy}>
        {isImporting && <Suspense fallback={null}><ProjectImportDialog novelWriter={importMode === 'novelWriter'}
          onClose={() => setImportMode(null)} onImported={() => { setImportMode(null); closeLibrary(); }} /></Suspense>}
        {recoveryOwnerId && <Suspense fallback={null}><ProjectImportRecoveryDialog ownerId={recoveryOwnerId} onClose={() => setRecoveryOwnerId(null)} /></Suspense>}
        <header
          inert={deleteTarget ? true : undefined}
          aria-hidden={deleteTarget ? true : undefined}
          className="shrink-0 border-b border-canvas-border px-2.5 py-2"
        >
          {!isStartPage && (
            <div className="flex items-center justify-between gap-3">
              {projectHeading}
              <PopupCloseButton ariaLabel={t('关闭项目库')} onClick={requestClose} />
            </div>
          )}

          <div className={`flex flex-wrap items-center gap-2 ${isStartPage ? '' : 'mt-3'}`}>
            {isStartPage && projectHeading}
            {isStartPage && (
              <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm"
                onClick={() => {
                  const state = useAppStore.getState();
                  const active = state.conversations.find((conversation) => conversation.id === state.activeConversationId);
                  if (active && active.projectId !== GENERAL_ASSISTANT_SCOPE_ID) state.setActiveConversation(null);
                  state.openChat();
                  if (state.chatPanelDetached) {
                    void import('../services/chat/chatWindowLifecycle')
                      .then(({ openDetachedChatWindow }) => openDetachedChatWindow())
                      .catch(() => state.showToast(t('打开独立助手窗口失败，已恢复内嵌助手'), 'error'));
                  }
                }}>
                <Icon icon="lucide:message-circle" width="14" height="14" aria-hidden="true" />
                {t('AI 助手')}
              </button>
            )}
            <label className="ui-input-group w-48 max-w-full ml-auto">
              <span className="sr-only">{t('搜索项目')}</span>
              <Icon
                icon="mdi:magnify"
                width="14"
                height="14"
                aria-hidden="true"
                className="pointer-events-none ml-2 shrink-0 self-center text-canvas-text-muted"
              />
              <input
                ref={searchInputRef}
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={focusFirstProject}
                placeholder={t('搜索项目')}
                className="ui-input ui-input--sm select-text"
              />
            </label>

            <label className="relative">
              <span className="sr-only">{t('项目排序')}</span>
              <Icon
                icon="mdi:sort-variant"
                width="14"
                height="14"
                aria-hidden="true"
                className="pointer-events-none absolute left-2 top-1/2 z-10 -translate-y-1/2 text-canvas-text-muted"
              />
              <Select
                value={sort}
                onChange={(value) => setSort(value as ProjectSort)}
                size="sm"
                className="w-28"
                triggerStyle={{ paddingLeft: 28 }}
                fixedMenu
                options={[
                  { value: 'updated', label: t('最近更新') },
                  { value: 'created', label: t('创建时间') },
                  { value: 'name', label: t('项目名称') },
                ]}
              />
            </label>

            <button
              type="button"
              onClick={() => void runImportProject()}
              disabled={projectBusy || listUnavailable || exportingId !== null}
              data-tooltip={t('从 .aicanvas 项目包导入')}
              className="ui-btn ui-btn--secondary ui-btn--sm"
            >
              <Icon
                icon={importMode === 'standard' ? 'mdi:loading' : 'mdi:tray-arrow-down'}
                width="14"
                height="14"
                aria-hidden="true"
                className={importMode === 'standard' ? 'animate-spin' : undefined}
              />
              {importMode === 'standard' ? t('正在导入') : t('导入')}
            </button>

            {isTauri && <button type="button" onClick={() => runImportProject('novelWriter')}
              disabled={projectBusy || listUnavailable || exportingId !== null} className="ui-btn ui-btn--secondary ui-btn--sm">
              <Icon icon="mdi:link-variant" width="14" height="14" aria-hidden="true" />
              {t('关联 NovelWriter')}
            </button>}

            {isTauri && <button type="button" aria-expanded={!!retainedPanel} aria-controls={retainedPanel ? 'retained-project-folders' : undefined}
              onClick={retainedPanel ? closeRetainedPanel : loadRetainedPanel}
              disabled={projectBusy || projectLoadStatus !== 'ready'} className="ui-btn ui-btn--secondary ui-btn--sm">
              <Icon icon="mdi:folder-remove-outline" width="14" height="14" aria-hidden="true" />
              {t('回收遗留目录')}
            </button>}

            <button
              type="button"
              onClick={() => setIsCreating(true)}
              className="ui-btn ui-btn--primary ui-btn--sm"
              disabled={isCreating || projectBusy}
            >
              <Icon icon="mdi:plus" width="14" height="14" aria-hidden="true" />
              {t('新建')}
            </button>
          </div>
          {listUnavailable ? (
            <div className="ui-alert ui-alert--warning mt-3 flex items-center justify-between gap-2" role="alert">
              <span>{t('项目列表读取失败。可以重试，也可以新建项目。')}</span>
              <button type="button" className="ui-btn ui-btn--sm" onClick={() => void useAppStore.getState().initFromDb()}>
                {t('重试')}
              </button>
            </div>
          ) : projectBusy ? (
            <p className="mt-2 text-xs text-canvas-text-secondary" role="status">{t('正在加载项目')}</p>
          ) : null}
        </header>

        <main
          inert={deleteTarget ? true : undefined}
          aria-hidden={deleteTarget ? true : undefined}
          className={`min-h-0 flex-1 overflow-y-auto p-3${isStartPage ? ' bg-canvas-bg/60' : ''}`}
        >
          {isTauri && isOpen && !resourcePageOpen && <Suspense fallback={null}>
            <PendingProjectImports suspended={projectBusy || duplicatingId !== null} />
          </Suspense>}
          {retainedPanel && <section id="retained-project-folders" aria-label={t('回收遗留目录')}
            className="mb-3 max-h-52 overflow-y-auto rounded-md border border-canvas-border bg-canvas-surface p-2">
            {retainedPanel.phase === 'loading' && <p role="status" className="text-xs text-canvas-text-secondary">{t('正在读取遗留目录')}</p>}
            {retainedPanel.phase === 'error' && <div className="flex items-center justify-between gap-2">
              <span role="alert" className="text-xs text-canvas-text-secondary">{t('无法读取遗留目录')}</span>
              <button type="button" className="ui-btn ui-btn--sm" onClick={() => void loadRetainedPanel()}>{t('重试')}</button>
            </div>}
            {retainedPanel.phase === 'ready' && (retainedPanel.folders.length > 0 ? <ul>
              {retainedPanel.folders.map((folder) => <li key={folder.projectId} className="flex items-center justify-between gap-2 py-1">
                <span className="min-w-0 break-all text-xs text-canvas-text">{folder.name}</span>
                <button type="button" aria-label={t('回收“{name}”', { name: folder.name })}
                  className="ui-btn ui-btn--secondary ui-btn--sm shrink-0" disabled={projectBusy || projectLoadStatus !== 'ready'}
                  onClick={() => setDeleteTarget({ kind: 'retained', folder })}>{t('回收')}</button>
              </li>)}
            </ul> : <p className="text-xs text-canvas-text-secondary">{t('没有可回收的遗留目录')}</p>)}
          </section>}
          <div ref={projectGridRef} style={isStartPage ? { maxHeight: projectGridMaxHeight } : undefined}
            className={`grid gap-3 ${isStartPage
            ? 'content-start overflow-y-auto [scrollbar-gutter:stable] grid-cols-[repeat(auto-fill,minmax(min(100%,240px),1fr))]'
            : 'grid-cols-1 sm:grid-cols-2 md:grid-cols-3'}`}>
            {isCreating ? (
              <form
                onSubmit={submitNewProject}
                className="flex min-h-[188px] flex-col justify-between rounded-lg border border-indigo-400/40 bg-canvas-surface p-3 ring-2 ring-indigo-500/10"
              >
                <div className="flex flex-1 flex-col items-center justify-center gap-3">
                  <span className="flex h-10 w-10 items-center justify-center rounded-lg bg-indigo-500/15 text-indigo-400">
                    <Icon icon="mdi:folder-plus-outline" width="21" height="21" aria-hidden="true" />
                  </span>
                  <label className="w-full">
                    <span className="sr-only">{t('新项目名称')}</span>
                    <input
                      ref={createInputRef}
                      value={newProjectName}
                      onChange={(event) => setNewProjectName(event.target.value)}
                      placeholder={t('输入项目名称')}
                      disabled={projectBusy}
                      className="h-9 w-full select-text rounded-md border border-canvas-border bg-canvas-card px-3 text-center text-sm text-canvas-text outline-none placeholder:text-canvas-text-muted focus:border-indigo-400/70 focus:ring-2 focus:ring-indigo-500/15 disabled:cursor-not-allowed disabled:opacity-60"
                    />
                  </label>
                </div>
                <div className="mt-3 flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setIsCreating(false);
                      setNewProjectName('');
                    }}
                    disabled={isCreatingProject}
                    className="h-8 rounded-md px-3 text-xs text-canvas-text-secondary transition-colors hover:bg-canvas-hover hover:text-canvas-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-canvas-border disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    {t('取消')}
                  </button>
                  <button
                    type="submit"
                    disabled={!newProjectName.trim() || projectBusy}
                    className="inline-flex h-8 items-center gap-1.5 rounded-md bg-indigo-500 px-3 text-xs font-medium text-white transition-colors hover:bg-indigo-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/60 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    {isCreatingProject ? (
                      <Icon icon="mdi:loading" width="15" height="15" className="animate-spin" aria-hidden="true" />
                    ) : null}
                    {isCreatingProject ? t('创建中') : t('创建')}
                  </button>
                </div>
              </form>
            ) : (
              !query.trim() ? (
                <button
                  type="button"
                  onClick={() => setIsCreating(true)}
                  disabled={projectBusy}
                  className="group flex min-h-[188px] flex-col items-center justify-center rounded-lg border border-dashed border-canvas-border bg-canvas-surface/60 text-canvas-text-muted transition-[border-color,background-color,color] duration-150 hover:border-indigo-400/40 hover:bg-canvas-surface hover:text-indigo-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/60"
                >
                  <span className="flex h-10 w-10 items-center justify-center rounded-lg border border-canvas-border bg-canvas-card transition-colors group-hover:border-indigo-400/30 group-hover:bg-indigo-500/10">
                    <Icon icon="mdi:plus" width="21" height="21" aria-hidden="true" />
                  </span>
                  <span className="mt-3 text-xs font-medium text-canvas-text-secondary group-hover:text-indigo-400">{t('新建项目')}</span>
                </button>
              ) : null
            )}
            {visibleProjects.map((project) => {
              const isCurrent = project.id === activeProjectId;
              const isEditingName = renameTargetId === project.id;
              const coverTarget = coverTargets.get(project.id);
              const snapshot = project.snapshot ?? coverTarget?.snapshot ?? (coverTarget && nativeCovers?.targets === coverTargets
                ? nativeCovers.snapshots.get(coverTarget.id) : undefined);
              return (
                <div
                  key={project.id}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    setContextMenu({ project, x: event.clientX, y: event.clientY });
                  }}
                  className={`group overflow-hidden rounded-lg border bg-canvas-surface transition-[border-color,box-shadow] duration-150 ${isCurrent
                      ? 'border-indigo-400/50 ring-1 ring-indigo-500/15'
                      : 'border-canvas-border hover:border-border-secondary hover:shadow-lg'
                    }`}
                >
                  <button
                    type="button"
                    data-project-library-card
                    aria-label={t('打开项目 {name}', { name: project.name })}
                    aria-current={isCurrent ? 'page' : undefined}
                    onClick={() => openProject(project.id)}
                    disabled={isEditingName || isRenaming || projectBusy || listUnavailable}
                    className="block w-full border-b border-canvas-border text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-indigo-400/60"
                  >
                    {/* 剧集自己没有画布，缩略图取点开后会看到的那一集 */}
                    <ProjectSnapshotPreview snapshot={snapshot} />
                  </button>

                  {isEditingName ? (
                    <form onSubmit={(event) => void submitRenameProject(event)} className="flex min-h-14 items-center gap-1.5 px-2">
                      <label className="min-w-0 flex-1">
                        <span className="sr-only">{t('项目名称')}</span>
                        <input
                          autoFocus
                          value={renameProjectName}
                          onChange={(event) => setRenameProjectName(event.target.value)}
                          onFocus={(event) => event.currentTarget.select()}
                          onKeyDown={(event) => {
                            if (event.key === 'Escape') {
                              event.preventDefault();
                              cancelRenameProject();
                            }
                          }}
                          disabled={isRenaming}
                          className="h-8 w-full select-text rounded-md border border-indigo-400/60 bg-canvas-card px-2 text-xs text-canvas-text outline-none focus:ring-2 focus:ring-indigo-500/15 disabled:opacity-60"
                        />
                      </label>
                      <button
                        type="submit"
                        aria-label={t('保存项目名称')}
                        data-tooltip={t('保存')}
                        disabled={!renameProjectName.trim() || isRenaming}
                        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-indigo-400 transition-colors hover:bg-indigo-500/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/50 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        <Icon icon={isRenaming ? 'mdi:loading' : 'mdi:check'} width="17" height="17" className={isRenaming ? 'animate-spin' : undefined} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        aria-label={t('取消重命名')}
                        data-tooltip={t('取消')}
                        disabled={isRenaming}
                        onClick={cancelRenameProject}
                        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-canvas-text-muted transition-colors hover:bg-canvas-hover hover:text-canvas-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-canvas-border disabled:opacity-40"
                      >
                        <Icon icon="mdi:close" width="17" height="17" aria-hidden="true" />
                      </button>
                    </form>
                  ) : (
                    <div className="flex items-center">
                      <button
                        type="button"
                        onClick={() => void openProject(project.id)}
                        disabled={projectBusy || listUnavailable}
                        className="min-w-0 flex-1 px-2 py-1.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-indigo-400/60"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <span className="truncate text-xs font-medium text-canvas-text">{project.name}</span>
                          {isCurrent ? (
                            <span className="shrink-0 rounded bg-indigo-500/15 px-1.5 py-0.5 text-[10px] font-medium text-indigo-400">{t('当前')}</span>
                          ) : null}
                        </span>
                        <span className="mt-1 block text-[10px] text-canvas-text-muted">
                          {formatProjectTimestamp(project.updatedAt, t)}
                        </span>
                      </button>

                      <div className="mr-2 flex shrink-0 items-center gap-0.5">
                        <button
                          type="button"
                          aria-label={t('重命名项目 {name}', { name: project.name })}
                          data-tooltip={t('重命名')}
                          onClick={() => beginRenameProject(project)}
                          className="flex h-8 w-8 items-center justify-center rounded-md text-canvas-text-muted transition-colors hover:bg-canvas-hover hover:text-canvas-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-canvas-border"
                        >
                          <Icon icon="mdi:pencil-outline" width="17" height="17" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          aria-label={t('导出项目 {name}', { name: project.name })}
                          data-tooltip={t('导出项目包')}
                          disabled={exportingId !== null || isImporting}
                          onClick={() => void runExportProject(project)}
                          className="flex h-8 w-8 items-center justify-center rounded-md text-canvas-text-muted transition-colors hover:bg-canvas-hover hover:text-canvas-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-canvas-border disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          <Icon
                            icon={exportingId === project.id ? 'mdi:loading' : 'mdi:tray-arrow-up'}
                            width="17"
                            height="17"
                            aria-hidden="true"
                            className={exportingId === project.id ? 'animate-spin' : undefined}
                          />
                        </button>

                        <button
                          type="button"
                          aria-label={t('复制项目 {name}', { name: project.name })}
                          data-tooltip={t('创建副本')}
                          disabled={duplicatingId !== null}
                          onClick={() => void runDuplicateProject(project)}
                          className="flex h-8 w-8 items-center justify-center rounded-md text-canvas-text-muted transition-colors hover:bg-canvas-hover hover:text-canvas-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-canvas-border disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          <Icon
                            icon={duplicatingId === project.id ? 'mdi:loading' : 'mdi:content-copy'}
                            width="17"
                            height="17"
                            aria-hidden="true"
                            className={duplicatingId === project.id ? 'animate-spin' : undefined}
                          />
                        </button>
                        <button
                          type="button"
                          aria-label={t('删除项目 {name}', { name: project.name })}
                          data-tooltip={t('删除项目')}
                          disabled={!canDeleteProject(project)}
                          onClick={() => setDeleteTarget({ kind: 'project', project })}
                          className="flex h-8 w-8 items-center justify-center rounded-md text-canvas-text-muted transition-colors hover:bg-red-500/10 hover:text-red-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-400/50 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          <Icon icon="mdi:trash-can-outline" width="17" height="17" aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}

          </div>

          {visibleProjects.length === 0 && query.trim() ? (
            <div className="flex min-h-[220px] flex-col items-center justify-center text-center">
              <span className="flex h-11 w-11 items-center justify-center rounded-lg bg-canvas-hover text-canvas-text-muted">
                <Icon icon="mdi:folder-search-outline" width="22" height="22" aria-hidden="true" />
              </span>
              <h3 className="mt-3 text-sm font-medium text-canvas-text">{t('没有找到项目')}</h3>
              <button
                type="button"
                onClick={() => setQuery('')}
                className="mt-3 h-8 rounded-md border border-canvas-border bg-canvas-card px-3 text-xs text-canvas-text-secondary transition-colors hover:bg-canvas-hover hover:text-canvas-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-canvas-border"
              >
                {t('清除搜索')}
              </button>
            </div>
          ) : null}
          {isStartPage && <Suspense fallback={<p className="mt-6 text-xs text-canvas-text-muted">{t('正在读取最近使用…')}</p>}><RecentAssetsSection /></Suspense>}
        </main>

        {contextMenu ? createPortal(
          <div
            className="fixed inset-0 z-[260]"
            onMouseDown={() => setContextMenu(null)}
            onContextMenu={(event) => {
              event.preventDefault();
              setContextMenu(null);
            }}
          >
            <div
              role="menu"
              aria-label={t('项目操作')}
              style={calcFixedPosition(contextMenu.x, contextMenu.y, PROJECT_MENU_WIDTH,
                (isStartPage ? START_PAGE_PROJECT_MENU_HEIGHT : PROJECT_MENU_HEIGHT) + (linkedMenuProjectId ? 32 : 0))}
              onMouseDown={(event) => event.stopPropagation()}
              className="fixed w-40 select-none overflow-hidden rounded-lg border border-canvas-border bg-canvas-card py-1 shadow-xl"
            >
              <ProjectMenuItem
                icon="mdi:folder-open-outline"
                label={t('打开项目')}
                onClick={() => openProject(contextMenu.project.id)}
              />
              {isStartPage && (
                <ProjectMenuItem
                  icon="lucide:notebook-pen"
                  label={t('打开剧本创作工作台')}
                  disabled={projectBusy || listUnavailable}
                  onClick={() => void openProject(contextMenu.project.id, true)}
                />
              )}
              <ProjectMenuItem
                icon="mdi:folder-search-outline"
                label={t('打开项目文件夹')}
                onClick={() => {
                  void openProjectFolder(contextMenu.project);
                  setContextMenu(null);
                }}
              />
              <div className="my-1 border-t border-canvas-border" />
              <ProjectMenuItem
                icon="mdi:pencil-outline"
                label={t('重命名')}
                onClick={() => {
                  beginRenameProject(contextMenu.project);
                  setContextMenu(null);
                }}
              />
              <ProjectMenuItem
                icon="mdi:content-copy"
                label={t('创建副本')}
                disabled={duplicatingId !== null}
                onClick={() => {
                  void runDuplicateProject(contextMenu.project);
                  setContextMenu(null);
                }}
              />
              <ProjectMenuItem
                icon="mdi:tray-arrow-up"
                label={t('导出项目包')}
                disabled={exportingId !== null || isImporting}
                onClick={() => {
                  void runExportProject(contextMenu.project);
                  setContextMenu(null);
                }}
              />
              <ProjectMenuItem icon="mdi:history" label={t('导入更新恢复点')} disabled={projectBusy}
                onClick={() => { setRecoveryOwnerId(seriesOwnerId(projects, contextMenu.project.id)); setContextMenu(null); }} />
              {linkedMenuProjectId && <ProjectMenuItem icon="mdi:link-variant-off" label={t('解除 NovelWriter 关联')} disabled={projectBusy}
                onClick={() => {
                  if (!unlinkNovelWriterProject(linkedMenuProjectId)) useAppStore.getState().showToast(t('无法解除 NovelWriter 关联。'), 'error');
                  setContextMenu(null);
                }} />}
              <div className="my-1 border-t border-canvas-border" />
              <ProjectMenuItem
                icon="mdi:trash-can-outline"
                label={t('删除项目')}
                danger
                disabled={!canDeleteProject(contextMenu.project)}
                onClick={() => {
                  setDeleteTarget({ kind: 'project', project: contextMenu.project });
                  setContextMenu(null);
                }}
              />
            </div>
          </div>,
          document.body,
        ) : null}

        {deleteTarget ? (
          <div
            data-tauri-drag-region
            className="absolute inset-0 z-20 flex items-center justify-center bg-black/50 p-3 backdrop-blur-sm"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget && !isDeleting) setDeleteTarget(null);
            }}
          >
            <motion.div
              role="alertdialog"
              aria-modal="true"
              aria-labelledby="delete-project-title"
              aria-describedby="delete-project-description"
              initial={{ opacity: 0, scale: 0.97, y: 4 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              className="w-full max-w-sm rounded-lg border border-canvas-border bg-canvas-surface p-5 shadow-2xl"
            >
              <div className="flex items-start gap-3">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-red-500/10 text-red-400">
                  <Icon icon="mdi:alert-outline" width="21" height="21" aria-hidden="true" />
                </span>
                <div className="min-w-0">
                  <h3 id="delete-project-title" className="text-sm font-semibold text-canvas-text">{deleteTarget.kind === 'retained'
                    ? t('回收“{name}”的遗留素材？', { name: deleteTarget.folder.name })
                    : deleteEpisodeCount > 0
                      ? t('删除整部剧“{name}”？', { name: deleteTarget.project.name })
                      : t('删除“{name}”？', { name: deleteTarget.project.name })}</h3>
                  <p id="delete-project-description" className="mt-1.5 text-xs leading-5 text-canvas-text-secondary">
                    {deleteTarget.kind === 'retained' ? <>
                      {t('素材目录移入系统回收站后，清理此项目的恢复点。共享引用或在途任务会阻止回收。')}{' '}
                      {t('清理后的恢复点无法在应用内撤销。')}
                    </>
                    : deleteTarget.project.id === 'default' ? t('这张卡片是加载项目列表时显示的占位项。确认后会从当前列表移除，本地项目和素材都会保留。') : recycleMediaOnDelete ? <>
                      {deleteEpisodeCount > 0
                        ? t('将移除整部剧及其 {count} 个分集的项目记录。', { count: deleteEpisodeCount })
                        : t('将移除此项目的项目记录。')}{' '}
                      {t('素材目录移入系统回收站后，清理此项目的恢复点。共享引用或在途任务会阻止回收。')}{' '}
                      {t('项目记录和清理后的恢复点无法在应用内撤销。')}
                    </> : deleteEpisodeCount > 0
                      ? t('将移除整部剧及其 {count} 个分集的项目记录；历史回执和素材文件保留。本操作不能直接撤销。', { count: deleteEpisodeCount })
                      : t('将移除此项目的项目记录；历史回执和素材文件保留。本操作不能直接撤销。')}
                  </p>
                </div>
              </div>
              <div className="mt-5 flex justify-end gap-2">
                <button
                  type="button"
                  autoFocus
                  disabled={isDeleting}
                  onClick={() => setDeleteTarget(null)}
                  className="h-9 rounded-md px-3.5 text-xs text-canvas-text-secondary transition-colors hover:bg-canvas-hover hover:text-canvas-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-canvas-border disabled:opacity-50"
                >
                  {t('取消')}
                </button>
                <button
                  type="button"
                  disabled={isDeleting || !canConfirmDelete}
                  onClick={confirmDeleteProject}
                  className="inline-flex h-9 items-center gap-2 rounded-md bg-red-500 px-3.5 text-xs font-medium text-white transition-colors hover:bg-red-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-400/60 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {isDeleting ? <Icon icon="mdi:loading" width="16" height="16" className="animate-spin" aria-hidden="true" /> : null}
                  {isDeleting ? t('正在删除') : deleteTarget.kind === 'retained' ? t('回收目录并清理恢复点')
                    : recycleMediaOnDelete ? t('删除') : t('确认删除')}
                </button>
              </div>
            </motion.div>
          </div>
        ) : null}
      </div>
  );
  if (isStartPage) {
    return isOpen ? (
      <section
        aria-label={t('启动页')}
        hidden={resourcePageOpen}
        className={`absolute inset-0 ${resourcePageOpen ? 'hidden' : 'flex'} select-none flex-col bg-canvas-bg px-2 pb-3`}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !event.defaultPrevented) requestClose();
        }}
      >
        <header
          data-tauri-drag-region
          inert={deleteTarget ? true : undefined}
          aria-hidden={deleteTarget ? true : undefined}
          className={`relative z-20 flex h-9 shrink-0 items-center justify-between gap-3 ${
            isTauri ? isMacOS ? 'pl-24' : 'pr-[120px]' : ''
          }`}
        >
          {!isMacOS && (
            <div data-tauri-drag-region className="flex items-center gap-2">
              <img src={`${import.meta.env.BASE_URL}favicon.svg`} alt="" draggable={false} className="h-6 w-6 shrink-0" />
              <span data-tauri-drag-region className="text-sm font-semibold text-canvas-text">AI Canvas</span>
            </div>
          )}
          <button
            type="button"
            className="ui-btn ui-btn--ghost ml-auto"
            onClick={() => useAppStore.getState().setSettingsOpen(true)}
          >
            <Icon icon="mdi:cog-outline" width="16" height="16" aria-hidden="true" />
            {t('设置')}
          </button>
        </header>
        {content}
      </section>
    ) : null;
  }
  return (
    <ModalOverlay
      isOpen={isOpen}
      onClose={requestClose}
      ariaLabel={t('项目库')}
      motionPreset="quick"
      backdropBlur={false}
      className="ui-dialog-surface h-[min(560px,calc(100dvh-24px))] w-[min(840px,calc(100vw-24px))]"
    >
      {content}
    </ModalOverlay>
  );
}
