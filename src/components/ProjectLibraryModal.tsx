/**
 * 项目库弹窗，提供项目搜索、排序、创建、重命名、打开和删除等管理操作。
 */
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '@iconify/react';
import { motion } from 'framer-motion';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../store/useAppStore';
import { flushPendingAutoSave } from '../hooks/useAutoSave';
import { GENERAL_ASSISTANT_SCOPE_ID } from '../services/chat/assistantScope';
import { listTopLevelProjects, resolveProjectCardTargetId, seriesOwnerId } from '../store/store.utils';
import type { NativeProjectViewItem } from '../store/nativeProjectView';
import type { CanvasProject } from '../types';
import * as fileService from '../services/fileService';
import { getNovelWriterProjectLineage, unlinkNovelWriterProject } from '../services/projectTransfer/novelWriterProjectLink';
import { calcAnchoredPosition, calcFixedPosition } from '../utils/popupPosition';
import { isExternalDropCaptured } from '../utils/dropCapture';
import { extractSafeProjectErrorReason } from '../utils/projectCreateError';
import { projectStorePickDirectory } from '../services/projectStore/client';
import {
  getCachedProbeStatus,
  getRegisteredFolderEntry,
  probeFolderProjectRoots,
} from '../services/projectStore/registryCache';
import {
  classifyDroppedProjectPaths,
  isOfflineProbeStatus,
} from '../services/projectStore/openRouting';
import { parseProjectStoreError, type PickedCandidate, type ProjectRootProbeStatus } from '../services/projectStore/types';
import ModalOverlay from './shared/ModalOverlay';
import PopupCloseButton from './shared/PopupCloseButton';
import Select from './shared/Select';
import { useT } from '../i18n';

const RecentAssetsSection = lazy(() => import('./assets/RecentAssetsSection'));
const OpenOrImportProjectDialog = lazy(() => import('./projectImport/OpenOrImportProjectDialog'));
const ProjectImportDialog = lazy(() => import('./projectImport/ProjectImportDialog'));
const ProjectImportRecoveryDialog = lazy(() => import('./projectImport/ProjectImportRecoveryDialog'));
const PendingProjectImports = lazy(() => import('./projectImport/PendingProjectImports'));

type ProjectSort = 'updated' | 'created' | 'name';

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

const PROJECT_MENU_WIDTH = 232;
const PROJECT_MENU_HEIGHT = 380;

interface ProjectMenu {
  project: CanvasProject;
  snapshot?: string;
  trigger: HTMLElement | null;
  left: number;
  top: number | 'auto';
  bottom?: number;
  placement?: 'above' | 'below';
}

interface ProjectRemoval {
  project: CanvasProject;
  mode: 'delete' | 'unregister';
  registration?: { projectId: string; rootPath: string };
  offline?: boolean;
}

function navigateMenu(event: KeyboardEvent<HTMLDivElement>) {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  event.stopPropagation();
  const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
  if (!items.length) return;
  const index = items.findIndex((item) => item === document.activeElement);
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
    : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
  items[next]?.focus();
}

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
      className={`ui-menu__item${danger ? ' is-danger' : ''}`}
    >
      <Icon icon={icon} width="15" height="15" aria-hidden="true" />
      {label}
    </button>
  );
}

function ProjectSnapshotPreview({ snapshot }: { snapshot?: string }) {
  return (
    <div className="startup-project-snapshot relative aspect-video w-full overflow-hidden">
      {snapshot ? (
        <img
          src={snapshot}
          alt=""
          loading="lazy"
          className="h-full w-full object-contain"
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
  const isDesktopRuntime = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
  const isStartPage = presentation === 'page';
  const isMacOS = isMacOSPlatform();
  const resourcePageOpen = useAppStore((state) => isStartPage && state.assetsPanelOpen && state.assetsPanelMode === 'page');
  const projectLoadStatus = useAppStore((state) => state.projectLoadStatus);
  const {
    projects, currentProjectId, createProject, renameProject, switchProject, deleteProject,
    exportProject, duplicateProject, relocateFolderProject, recoverFolderProjectBackup, isCreatingProject,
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
      relocateFolderProject: state.relocateFolderProject,
      recoverFolderProjectBackup: state.recoverFolderProjectBackup,
      isCreatingProject: state.isCreatingProject,
    })),
  );
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<ProjectSort>('updated');
  const [isCreating, setIsCreating] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  const [newProjectParent, setNewProjectParent] = useState<PickedCandidate | null>(null);
  const [renameTargetId, setRenameTargetId] = useState<string | null>(null);
  const [renameProjectName, setRenameProjectName] = useState('');
  const [isRenaming, setIsRenaming] = useState(false);
  const [removal, setRemoval] = useState<ProjectRemoval | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [exportingId, setExportingId] = useState<string | null>(null);
  const [isImporting, setIsImporting] = useState(false);
  const [initialArchivePath, setInitialArchivePath] = useState<string | undefined>(undefined);
  const [isOpenImportDialogOpen, setIsOpenImportDialogOpen] = useState(false);
  const [initialDroppedPath, setInitialDroppedPath] = useState<string | undefined>(undefined);
  const [libraryDragOver, setLibraryDragOver] = useState(false);
  const [probeByProjectId, setProbeByProjectId] = useState<Record<string, ProjectRootProbeStatus>>({});
  const [offlineTarget, setOfflineTarget] = useState<{ project: CanvasProject; projectId: string; rootPath: string } | null>(null);
  const [corruptTarget, setCorruptTarget] = useState<{ project: CanvasProject; projectId: string; rootPath: string } | null>(null);
  const [recoveryBusy, setRecoveryBusy] = useState(false);
  const [recoveryOwnerId, setRecoveryOwnerId] = useState<string | null>(null);
  const [duplicatingId, setDuplicatingId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<ProjectMenu | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [coverPreview, setCoverPreview] = useState<{ name: string; snapshot: string } | null>(null);
  const [isOpeningProject, setIsOpeningProject] = useState(false);
  const projectBusy = isOpeningProject || isCreatingProject || isImporting || isOpenImportDialogOpen || !!recoveryOwnerId || recoveryBusy || projectLoadStatus === 'loading';
  const relocationBusy = projectBusy || isDeleting || isRenaming || exportingId !== null || duplicatingId !== null;
  const listUnavailable = projectLoadStatus === 'error' && projects.length === 0;
  const searchInputRef = useRef<HTMLInputElement>(null);
  const createInputRef = useRef<HTMLInputElement>(null);
  const projectGridRef = useRef<HTMLDivElement>(null);
  const [projectGridMaxHeight, setProjectGridMaxHeight] = useState<number>();

  // 项目库只列顶层项目；分集在画布右侧的分集栏里管理。
  const topLevelProjects = useMemo(() => listTopLevelProjects(projects), [projects]);
  const showCreateCard = topLevelProjects.length <= 1;
  const activeProjectId = currentProjectId ? seriesOwnerId(projects, currentProjectId) : null;
  const openedCanvasId = projectLoadStatus === 'ready' || projectLoadStatus === 'readonly' ? currentProjectId : null;
  const deleteTarget = removal?.project;
  const deleteMode = removal?.mode;
  const deleteEpisodeCount = deleteTarget ? projects.filter((project) => project.parentId === deleteTarget.id).length : 0;
  const deleteBinding = (deleteTarget as Partial<NativeProjectViewItem> | undefined)?.nativeView;
  const recycleMediaOnDelete = deleteMode === 'delete' && isTauri && deleteBinding?.episodeId === null;
  const isProjectOffline = (projectId: string) => isOfflineProbeStatus(probeByProjectId[projectId]?.status)
    || isOfflineProbeStatus(getCachedProbeStatus(projectId)?.status);
  const menuBinding = (contextMenu?.project as Partial<NativeProjectViewItem> | undefined)?.nativeView;
  const menuEntry = isDesktopRuntime && menuBinding?.episodeId === null ? getRegisteredFolderEntry(menuBinding.projectId) : undefined;
  const menuRegistration = menuEntry && { projectId: menuEntry.projectId, rootPath: menuEntry.rootPath };
  const menuOffline = isDesktopRuntime && menuBinding?.episodeId === null && isProjectOffline(menuBinding.projectId);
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
    if (!isOpen || resourcePageOpen || !isDesktopRuntime) return;
    let active = true;
    void probeFolderProjectRoots()
      .then((statuses) => {
        if (!active || !statuses.length) return;
        const map: Record<string, ProjectRootProbeStatus> = {};
        for (const item of statuses) map[item.projectId] = item;
        setProbeByProjectId(map);
      })
      .catch(() => { /* 探测失败不阻塞启动页首屏展示。 */ });
    return () => { active = false; };
  }, [isOpen, resourcePageOpen, isDesktopRuntime, topLevelProjects.length]);

  useEffect(() => {
    if (
      !isOpen
      || resourcePageOpen
      || !isDesktopRuntime
      || isImporting
      || isOpenImportDialogOpen
      || !!recoveryOwnerId
      || !!deleteTarget
      || !!offlineTarget
      || !!corruptTarget
      || recoveryBusy
    ) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    void import('@tauri-apps/api/webview').then(async ({ getCurrentWebview }) => {
      if (!active) return;
      const stop = await getCurrentWebview().onDragDropEvent(({ payload }) => {
        if (!active || isExternalDropCaptured()) return;
        if (payload.type === 'leave') {
          setLibraryDragOver(false);
          return;
        }
        if (payload.type === 'enter' || payload.type === 'over') {
          setLibraryDragOver(true);
          return;
        }
        if (payload.type === 'drop') {
          setLibraryDragOver(false);
          const classified = classifyDroppedProjectPaths(payload.paths);
          if (classified.kind === 'invalid') {
            useAppStore.getState().showToast(t('请一次拖入一个项目文件夹、project.aicproj 或 .aicanvas 项目包。'), 'error');
            return;
          }
          if (classified.kind === 'archive') {
            setInitialArchivePath(classified.path);
            setIsImporting(true);
            return;
          }
          setInitialDroppedPath(classified.path);
          setIsOpenImportDialogOpen(true);
        }
      });
      if (active) unlisten = stop;
      else stop();
    }).catch(() => undefined);
    return () => {
      active = false;
      setLibraryDragOver(false);
      unlisten?.();
    };
  }, [
    isOpen,
    resourcePageOpen,
    isDesktopRuntime,
    isImporting,
    isOpenImportDialogOpen,
    recoveryOwnerId,
    recoveryBusy,
    deleteTarget,
    offlineTarget,
    corruptTarget,
    t,
  ]);

  useEffect(() => {
    if (!isCreating) return;
    const focusFrame = requestAnimationFrame(() => createInputRef.current?.focus());
    return () => cancelAnimationFrame(focusFrame);
  }, [isCreating]);

  useLayoutEffect(() => {
    if (!contextMenu) return;
    menuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
    const dismiss = () => setContextMenu(null);
    window.addEventListener('resize', dismiss);
    return () => window.removeEventListener('resize', dismiss);
  }, [contextMenu]);

  const openProjectMenu = (project: CanvasProject, snapshot: string | undefined, trigger: HTMLElement) => {
    const rect = trigger.getBoundingClientRect();
    const { left, top, placement } = calcAnchoredPosition({ left: rect.right - PROJECT_MENU_WIDTH, top: rect.top, bottom: rect.bottom },
      PROJECT_MENU_WIDTH, PROJECT_MENU_HEIGHT);
    // 向上展开时对齐实际菜单底边，项目缺少封面或关联时菜单会更短。
    const vertical = placement === 'above'
      ? { top: 'auto' as const, bottom: Math.max(8, window.innerHeight - top - PROJECT_MENU_HEIGHT) }
      : { top };
    setContextMenu({ project, snapshot, trigger, left, placement, ...vertical });
  };

  const closeProjectMenu = () => {
    contextMenu?.trigger?.focus({ preventScroll: true });
    setContextMenu(null);
  };

  const closeLibrary = () => {
    setQuery('');
    setContextMenu(null);
    setCoverPreview(null);
    setIsCreating(false);
    setNewProjectName('');
    setNewProjectParent(null);
    setRenameTargetId(null);
    setRenameProjectName('');
    setIsRenaming(false);
    setRemoval(null);
    setIsDeleting(false);
    setIsOpenImportDialogOpen(false);
    setInitialDroppedPath(undefined);
    setInitialArchivePath(undefined);
    setOfflineTarget(null);
    setCorruptTarget(null);
    setLibraryDragOver(false);
    onClose();
  };

  const requestClose = () => {
    if (contextMenu) {
      closeProjectMenu();
      return;
    }
    if (projectBusy || isDeleting) return;
    if (offlineTarget) {
      setOfflineTarget(null);
      return;
    }
    if (corruptTarget) {
      setCorruptTarget(null);
      return;
    }
    if (deleteTarget) {
      setRemoval(null);
      return;
    }
    if (renameTargetId) {
      setRenameTargetId(null);
      setRenameProjectName('');
      return;
    }
    if (isCreating) {
      setIsCreating(false);
      setNewProjectName('');
      setNewProjectParent(null);
      return;
    }
    if (!isStartPage) closeLibrary();
  };

  const openProject = async (projectId: string, openWorkbench = false, freshProbe?: ProjectRootProbeStatus) => {
    if (projectBusy || listUnavailable) return;
    // 当前剧集直接沿用已打开的画布，即使本机偏好不可读也不用重新加载。
    if (projectId === activeProjectId && openedCanvasId) {
      if (openWorkbench && projectLoadStatus === 'ready') useAppStore.getState().requestScriptWorkbenchOpen(openedCanvasId);
      closeLibrary();
      return;
    }
    const cardProject = useAppStore.getState().projects.find((item) => item.id === projectId);
    const cardNative = (cardProject as Partial<NativeProjectViewItem> | undefined)?.nativeView;
    const folderOwnerId = cardNative?.projectId;
    const folderEntry = folderOwnerId ? getRegisteredFolderEntry(folderOwnerId) : undefined;
    if (isDesktopRuntime && cardProject && folderOwnerId && folderEntry) {
      const currentProbe = freshProbe?.projectId === folderOwnerId ? freshProbe : probeByProjectId[folderOwnerId];
      if (currentProbe?.status === 'corrupt') {
        setCorruptTarget({ project: cardProject, projectId: folderOwnerId, rootPath: folderEntry.rootPath });
        return;
      }
      if (isOfflineProbeStatus(currentProbe?.status)) {
        setIsOpeningProject(true);
        try {
          const [fresh] = await probeFolderProjectRoots([folderOwnerId]);
          if (fresh) {
            setProbeByProjectId((prev) => ({ ...prev, [folderOwnerId]: fresh }));
          }
          if (fresh?.status === 'corrupt') {
            setCorruptTarget({ project: cardProject, projectId: folderOwnerId, rootPath: folderEntry.rootPath });
            return;
          }
          if (!fresh || isOfflineProbeStatus(fresh.status)) {
            setOfflineTarget({ project: cardProject, projectId: folderOwnerId, rootPath: folderEntry.rootPath });
            return;
          }
        } catch {
          setOfflineTarget({ project: cardProject, projectId: folderOwnerId, rootPath: folderEntry.rootPath });
          return;
        } finally {
          setIsOpeningProject(false);
        }
      }
    }
    // 只有从项目库切走才重拍缩略图 —— 这里是唯一会看到缩略图的地方
    setIsOpeningProject(true);
    try {
      const targetId = resolveProjectCardTargetId(useAppStore.getState().projects, projectId);
      const openedId = await switchProject(targetId, {
        captureSnapshot: !isStartPage,
        ...(isDesktopRuntime && folderEntry ? { throwOnFolderOpenError: true } : {}),
      });
      const state = useAppStore.getState();
      if (openedId === targetId && state.currentProjectId === targetId
        && (targetId === projectId || state.projects.some((project) => project.id === targetId && project.parentId === projectId))
        && (state.projectLoadStatus === 'ready' || state.projectLoadStatus === 'readonly')) {
        if (openWorkbench && state.projectLoadStatus === 'ready') state.requestScriptWorkbenchOpen(targetId);
        closeLibrary();
      }
    } catch (error) {
      const storeErr = parseProjectStoreError(error);
      if (storeErr?.code === 'directoryUnavailable' && cardProject && folderOwnerId) {
        setOfflineTarget({ project: cardProject, projectId: folderOwnerId, rootPath: folderEntry?.rootPath ?? '' });
      } else if (storeErr?.code === 'corrupt' && cardProject && folderOwnerId) {
        setCorruptTarget({ project: cardProject, projectId: folderOwnerId, rootPath: folderEntry?.rootPath ?? '' });
      } else {
        useAppStore.getState().showToast(t('项目打开失败，请重试'), 'error');
      }
    } finally {
      setIsOpeningProject(false);
    }
  };

  const submitNewProject = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const name = newProjectName.trim();
    if (!name || projectBusy) return;
    const projectId = newProjectParent
      ? await createProject(name, { parentCandidate: { candidateId: newProjectParent.candidateId } })
      : await createProject(name);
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
      // 先结清本次点击前的自动保存，避免合并计时器在归档取样后再次推进版本。
      if (currentProjectId && activeProjectId === project.id && projectLoadStatus === 'ready') {
        const saved = await flushPendingAutoSave(currentProjectId);
        const latest = useAppStore.getState();
        if (!saved || latest.currentProjectId !== currentProjectId || latest.projectLoadStatus !== 'ready'
          || seriesOwnerId(latest.projects, currentProjectId) !== project.id) {
          latest.showToast(t('项目保存失败，已取消导出'), 'error');
          return;
        }
      }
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

  const runOpenOrImport = () => {
    if (projectBusy || listUnavailable || exportingId) return;
    if (isDesktopRuntime) {
      setInitialDroppedPath(undefined);
      setIsOpenImportDialogOpen(true);
    } else {
      setInitialArchivePath(undefined);
      setIsImporting(true);
    }
  };

  const runRelocateProject = async (projectId: string) => {
    if (!isDesktopRuntime || relocationBusy) return;
    setRecoveryBusy(true);
    try {
      const picked = await projectStorePickDirectory(t('重新定位项目文件夹'));
      if (!picked) return;
      const ok = await relocateFolderProject(projectId, { candidateId: picked.candidateId });
      if (ok) {
        setOfflineTarget(null);
        const [fresh] = await probeFolderProjectRoots([projectId]).catch(() => []);
        if (fresh) setProbeByProjectId((prev) => ({ ...prev, [projectId]: fresh }));
      }
    } catch (error) {
      useAppStore.getState().showToast(error instanceof Error ? error.message : t('重新定位项目目录失败'), 'error');
    } finally {
      setRecoveryBusy(false);
    }
  };

  const detachedError = projectLoadStatus === 'error' && currentProjectId === null;
  const canDeleteProject = (project: CanvasProject, offlineRemoval = false) => !projectBusy && (project.id === 'default'
    ? detachedError
    : projectLoadStatus === 'ready' || (detachedError && offlineRemoval));
  const canConfirmDelete = !!deleteTarget && canDeleteProject(deleteTarget, removal?.mode === 'unregister' && removal.offline);

  const confirmDeleteProject = async () => {
    if (!removal || !deleteTarget || isDeleting || !canConfirmDelete) return;
    const { registration } = removal;
    const offline = removal.offline || (isDesktopRuntime && deleteBinding?.episodeId === null && isProjectOffline(deleteBinding.projectId));
    if (!removal.offline) {
      if (registration ? getRegisteredFolderEntry(registration.projectId)?.rootPath !== registration.rootPath : offline) {
        setRemoval(null);
        useAppStore.getState().showToast(t('项目登记已变化，请刷新列表后重试'), 'error');
        return;
      }
      // 弹窗打开后才探测到脱机，不能沿用此前的删除确认。
      if (offline && deleteMode === 'delete') {
        setRemoval({ ...removal, mode: 'unregister', offline: true });
        return;
      }
    }
    setIsDeleting(true);
    try {
      if (deleteMode === 'unregister') await deleteProject(deleteTarget.id, {
        unregisterOnly: true, ...(offline && registration ? { recycleMedia: false, offlineRegistration: registration } : {}),
      });
      else if (recycleMediaOnDelete) await deleteProject(deleteTarget.id, { recycleMedia: true, includeRecoveryPoints: true });
      else await deleteProject(deleteTarget.id);
    } catch {
      useAppStore.getState().showToast(deleteMode === 'unregister'
        ? t('未能从列表移除项目，请重试') : t('无法确认清理结果，请检查系统回收站。'), 'error');
    } finally {
      setRemoval(null);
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

  const emptySearch = visibleProjects.length === 0 && query.trim() !== '';
  const createButton = (
    <button
      type="button"
      onClick={() => setIsCreating(true)}
      className="ui-btn ui-btn--primary ui-btn--sm"
      disabled={isCreating || projectBusy}
    >
      <Icon icon="mdi:plus" width="14" height="14" aria-hidden="true" />
      {t('新建')}
    </button>
  );

  const projectHeading = (
    <div className="flex shrink-0 items-baseline gap-2">
      <h2 className="text-sm font-semibold text-canvas-text">{t('项目')}</h2>
      <span className="text-[11px] tabular-nums text-canvas-text-muted">{topLevelProjects.length}</span>
    </div>
  );

  const content = (
      <div className="relative flex min-h-0 flex-1 select-none flex-col" aria-busy={projectBusy}>
        {isOpenImportDialogOpen && <Suspense fallback={null}><OpenOrImportProjectDialog
          initialDroppedPath={initialDroppedPath}
          onClose={() => { setIsOpenImportDialogOpen(false); setInitialDroppedPath(undefined); }}
          onOpened={() => { setIsOpenImportDialogOpen(false); setInitialDroppedPath(undefined); closeLibrary(); }}
          onSwitchToArchiveImport={(archivePath) => {
            setIsOpenImportDialogOpen(false);
            setInitialDroppedPath(undefined);
            setInitialArchivePath(archivePath);
            setIsImporting(true);
          }}
        /></Suspense>}
        {isImporting && <Suspense fallback={null}><ProjectImportDialog
          initialArchivePath={initialArchivePath}
          onClose={() => { setIsImporting(false); setInitialArchivePath(undefined); }}
          onImported={() => { setIsImporting(false); setInitialArchivePath(undefined); closeLibrary(); }}
        /></Suspense>}
        {recoveryOwnerId && <Suspense fallback={null}><ProjectImportRecoveryDialog ownerId={recoveryOwnerId} onClose={() => setRecoveryOwnerId(null)} /></Suspense>}
        {libraryDragOver && (
          <div className="pointer-events-none absolute inset-2 z-30 flex items-center justify-center rounded-xl border-2 border-dashed border-brand bg-canvas-surface/90 backdrop-blur-sm">
            <div className="flex flex-col items-center gap-2 text-center">
              <span className="flex h-12 w-12 items-center justify-center rounded-xl bg-brand/15 text-brand">
                <Icon icon="mdi:folder-open-outline" width="26" height="26" aria-hidden="true" />
              </span>
              <p className="text-sm font-semibold text-canvas-text">
                {t('松开以原地打开项目文件夹、project.aicproj 或导入 .aicanvas 项目包')}
              </p>
              <p className="text-xs text-canvas-text-secondary">
                {t('直接打开的项目将留在原位置读写，不会移动或复制到全局根目录')}
              </p>
            </div>
          </div>
        )}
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
              onClick={runOpenOrImport}
              disabled={projectBusy || listUnavailable || exportingId !== null}
              data-tooltip={t('打开项目文件夹 / project.aicproj，或导入 .aicanvas 项目包')}
              className="ui-btn ui-btn--secondary ui-btn--sm"
            >
              <Icon
                icon={isImporting || isOpenImportDialogOpen ? 'mdi:loading' : 'mdi:folder-open-outline'}
                width="14"
                height="14"
                aria-hidden="true"
                className={isImporting || isOpenImportDialogOpen ? 'animate-spin' : undefined}
              />
              {isImporting ? t('正在导入') : t('打开 / 导入')}
            </button>

            {!showCreateCard && createButton}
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
          className={`min-h-0 flex-1 overflow-y-auto p-3${isStartPage ? ' bg-canvas-bg/60 pb-24' : ''}`}
        >
          {isTauri && isOpen && !resourcePageOpen && <Suspense fallback={null}>
            <PendingProjectImports suspended={projectBusy || duplicatingId !== null} />
          </Suspense>}
          <div ref={projectGridRef} style={isStartPage ? { maxHeight: projectGridMaxHeight } : undefined}
            className={`grid gap-3 ${isStartPage
            ? 'startup-card-grid'
            : 'grid-cols-1 sm:grid-cols-2 md:grid-cols-3'}`}>
            {isCreating ? (
              <form
                onSubmit={submitNewProject}
                className="ui-card is-selected min-h-[188px] justify-between p-3"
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
                      className="ui-input w-full select-text"
                    />
                  </label>
                  {isDesktopRuntime && (
                    <div className="flex w-full items-center gap-1.5 rounded-md border border-canvas-border bg-canvas-bg/60 px-2 py-1 text-[11px]">
                      <Icon icon="mdi:folder-outline" width="13" height="13" className="shrink-0 text-canvas-text-muted" aria-hidden="true" />
                      <span
                        className="min-w-0 flex-1 truncate text-canvas-text-secondary"
                        title={newProjectParent?.path}
                      >
                        {newProjectParent ? newProjectParent.displayName : t('默认保存根目录')}
                      </span>
                      <button
                        type="button"
                        disabled={projectBusy}
                        onClick={async () => {
                          try {
                            const picked = await projectStorePickDirectory(t('选择新项目存放位置'));
                            if (picked) setNewProjectParent(picked);
                          } catch (cause) {
                            useAppStore.getState().showToast(extractSafeProjectErrorReason(cause) ?? t('选择存放目录失败'), 'error');
                          }
                        }}
                        className="shrink-0 text-brand hover:underline"
                      >
                        {t('更换')}
                      </button>
                      {newProjectParent && (
                        <button
                          type="button"
                          disabled={projectBusy}
                          aria-label={t('恢复默认')}
                          onClick={() => setNewProjectParent(null)}
                          className="shrink-0 text-canvas-text-muted hover:text-canvas-text"
                        >
                          <Icon icon="mdi:close" width="12" height="12" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  )}
                </div>
                <div className="mt-3 flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setIsCreating(false);
                      setNewProjectName('');
                      setNewProjectParent(null);
                    }}
                    disabled={isCreatingProject}
                    className="ui-btn ui-btn--ghost"
                  >
                    {t('取消')}
                  </button>
                  <button
                    type="submit"
                    disabled={!newProjectName.trim() || projectBusy}
                    className="ui-btn ui-btn--primary"
                  >
                    {isCreatingProject ? (
                      <Icon icon="mdi:loading" width="15" height="15" className="animate-spin" aria-hidden="true" />
                    ) : null}
                    {isCreatingProject ? t('创建中') : t('创建')}
                  </button>
                </div>
              </form>
            ) : (
              showCreateCard && !emptySearch ? (
                <button
                  type="button"
                  onClick={() => setIsCreating(true)}
                  disabled={projectBusy}
                  className="group ui-card startup-card startup-create-card min-h-[188px] items-center justify-center"
                >
                  <span className="flex h-10 w-10 items-center justify-center rounded-lg border border-canvas-border bg-canvas-card transition-colors group-hover:border-brand group-hover:bg-[var(--brand-alpha-10)]">
                    <Icon icon="mdi:plus" width="21" height="21" aria-hidden="true" />
                  </span>
                  <span className="mt-3 text-xs font-medium">{t('新建项目')}</span>
                </button>
              ) : null
            )}
            {visibleProjects.map((project) => {
              const isCurrent = project.id === activeProjectId;
              const isEditingName = renameTargetId === project.id;
              const coverTarget = coverTargets.get(project.id);
              const snapshot = project.snapshot ?? coverTarget?.snapshot ?? (coverTarget && nativeCovers?.targets === coverTargets
                ? nativeCovers.snapshots.get(coverTarget.id) : undefined);
              const cardNative = (project as Partial<NativeProjectViewItem>).nativeView;
              const folderEntry = cardNative ? getRegisteredFolderEntry(cardNative.projectId) : undefined;
              const probe = cardNative ? probeByProjectId[cardNative.projectId] : undefined;
              const isOffline = isOfflineProbeStatus(probe?.status);
              const isCorrupt = probe?.status === 'corrupt';
              return (
                <div
                  key={project.id}
                  onContextMenu={(event) => {
                    if (isEditingName) return;
                    event.preventDefault();
                    const trigger = event.currentTarget?.querySelector<HTMLButtonElement>('[data-project-more]') ?? null;
                    setContextMenu({ project, snapshot, trigger, ...calcFixedPosition(event.clientX, event.clientY, PROJECT_MENU_WIDTH, PROJECT_MENU_HEIGHT) });
                  }}
                  onKeyDown={(event) => {
                    if (isEditingName || !(event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) return;
                    event.preventDefault();
                    event.stopPropagation();
                    openProjectMenu(project, snapshot, event.target as HTMLElement);
                  }}
                  className={`group ui-card startup-card min-w-0${isCurrent ? ' is-selected' : ''}`}
                >
                  <button
                    type="button"
                    data-project-library-card
                    aria-label={t('打开项目 {name}', { name: project.name })}
                    aria-current={isCurrent ? 'page' : undefined}
                    onClick={() => openProject(project.id)}
                    disabled={isEditingName || isRenaming || projectBusy || listUnavailable}
                    className="block w-full border-b border-canvas-border text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand"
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
                          className="ui-input ui-input--sm w-full select-text"
                        />
                      </label>
                      <button
                        type="submit"
                        aria-label={t('保存项目名称')}
                        data-tooltip={t('保存')}
                        disabled={!renameProjectName.trim() || isRenaming}
                        className="ui-icon-btn ui-icon-btn--sm shrink-0"
                      >
                        <Icon icon={isRenaming ? 'mdi:loading' : 'mdi:check'} width="17" height="17" className={isRenaming ? 'animate-spin' : undefined} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        aria-label={t('取消重命名')}
                        data-tooltip={t('取消')}
                        disabled={isRenaming}
                        onClick={cancelRenameProject}
                        className="ui-icon-btn ui-icon-btn--ghost ui-icon-btn--sm shrink-0"
                      >
                        <Icon icon="mdi:close" width="17" height="17" aria-hidden="true" />
                      </button>
                    </form>
                  ) : (
                    <div className="flex min-h-14 items-center gap-1 px-2">
                      <button
                        type="button"
                        onClick={() => void openProject(project.id)}
                        disabled={projectBusy || listUnavailable}
                        data-tooltip={project.name}
                        className="min-w-0 flex-1 rounded-md px-1 py-1.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand"
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span className="truncate text-[13px] font-medium text-canvas-text">{project.name}</span>
                          {isCurrent ? (
                            <span className="ui-badge ui-badge--primary shrink-0">{t('当前')}</span>
                          ) : null}
                          {isOffline ? (
                            <span className="ui-badge ui-badge--warning shrink-0" title={folderEntry?.rootPath}>{t('脱机')}</span>
                          ) : isCorrupt ? (
                            <span className="ui-badge ui-badge--danger shrink-0" title={folderEntry?.rootPath}>{t('库损坏')}</span>
                          ) : folderEntry?.origin === 'external' ? (
                            <span className="ui-badge ui-badge--outline shrink-0" title={folderEntry.rootPath}>{t('外部')}</span>
                          ) : null}
                        </span>
                        <span className="mt-0.5 block truncate text-[11px] tabular-nums text-canvas-text-muted">
                          {formatProjectTimestamp(project.updatedAt, t)}
                        </span>
                      </button>

                      <button
                        type="button"
                        data-project-more
                        aria-label={t('更多操作 {name}', { name: project.name })}
                        aria-haspopup="menu"
                        aria-expanded={contextMenu?.project.id === project.id}
                        data-tooltip={t('项目操作')}
                        onClick={(event) => openProjectMenu(project, snapshot, event.currentTarget)}
                        className="ui-icon-btn ui-icon-btn--ghost shrink-0"
                      >
                        {exportingId === project.id || duplicatingId === project.id
                          ? <Icon icon="mdi:loading" width="17" className="animate-spin" aria-hidden="true" />
                          : <Icon icon="mdi:dots-horizontal" width="18" aria-hidden="true" />}
                      </button>
                    </div>
                  )}
                </div>
              );
            })}

          </div>

          {emptySearch && !isCreating ? (
            <div className="flex min-h-[220px] flex-col items-center justify-center text-center">
              <span className="flex h-11 w-11 items-center justify-center rounded-lg bg-canvas-hover text-canvas-text-muted">
                <Icon icon="mdi:folder-search-outline" width="22" height="22" aria-hidden="true" />
              </span>
              <h3 className="mt-3 text-sm font-medium text-canvas-text">{t('没有找到项目')}</h3>
              <div className="ui-row mt-3">
                <button type="button" onClick={() => setQuery('')} className="ui-btn ui-btn--secondary ui-btn--sm">
                  {t('清除搜索')}
                </button>
                {showCreateCard && createButton}
              </div>
            </div>
          ) : null}
          {isStartPage && <Suspense fallback={<p className="mt-6 text-xs text-canvas-text-muted">{t('正在读取最近使用…')}</p>}><RecentAssetsSection /></Suspense>}
        </main>

        {coverPreview && isOpen && !resourcePageOpen && (
          <ModalOverlay isOpen onClose={() => setCoverPreview(null)} ariaLabel={t('查看项目封面')}
            zIndex={270} motionPreset="quick" className="ui-dialog-surface w-[min(90vw,1440px)]">
            <div className="flex items-center justify-between gap-3 px-3 py-2">
              <h3 className="truncate text-sm font-medium text-canvas-text">{coverPreview.name}</h3>
              <PopupCloseButton ariaLabel={t('关闭')} onClick={() => setCoverPreview(null)} />
            </div>
            <img src={coverPreview.snapshot} alt={coverPreview.name} className="startup-project-snapshot max-h-[78dvh] w-full object-contain" />
          </ModalOverlay>
        )}

        {contextMenu && isOpen && !resourcePageOpen ? createPortal(
          <div
            className="fixed inset-0 z-[260]"
            onMouseDown={closeProjectMenu}
            onContextMenu={(event) => {
              event.preventDefault();
              closeProjectMenu();
            }}
          >
            <div
              ref={menuRef}
              role="menu"
              aria-label={t('项目操作')}
              style={{
                position: 'fixed', left: contextMenu.left, top: contextMenu.top, bottom: contextMenu.bottom,
                width: PROJECT_MENU_WIDTH, maxHeight: `min(${PROJECT_MENU_HEIGHT}px, calc(100dvh - 16px))`,
              }}
              onMouseDown={(event) => event.stopPropagation()}
              onKeyDown={(event) => {
                if (event.key === 'Tab') { closeProjectMenu(); return; }
                navigateMenu(event);
              }}
              data-placement={contextMenu.placement}
              className={`ui-menu select-none overscroll-contain${contextMenu.placement ? ' ui-menu--right' : ''}`}
            >
              <ProjectMenuItem
                icon="mdi:folder-open-outline"
                label={t('打开项目')}
                disabled={projectBusy || listUnavailable}
                onClick={() => { closeProjectMenu(); void openProject(contextMenu.project.id); }}
              />
              {contextMenu.snapshot && (
                <ProjectMenuItem
                  icon="mdi:image-search-outline"
                  label={t('查看项目封面')}
                  onClick={() => {
                    if (contextMenu.snapshot) setCoverPreview({ name: contextMenu.project.name, snapshot: contextMenu.snapshot });
                    closeProjectMenu();
                  }}
                />
              )}
              {isStartPage && (
                <ProjectMenuItem
                  icon="lucide:notebook-pen"
                  label={t('打开剧本创作工作台')}
                  disabled={projectBusy || listUnavailable}
                  onClick={() => { closeProjectMenu(); void openProject(contextMenu.project.id, true); }}
                />
              )}
              <ProjectMenuItem
                icon="mdi:folder-search-outline"
                label={t('打开项目文件夹')}
                onClick={() => {
                  void openProjectFolder(contextMenu.project);
                  closeProjectMenu();
                }}
              />
              <div className="ui-menu__sep" />
              <ProjectMenuItem
                icon="mdi:pencil-outline"
                label={t('重命名')}
                onClick={() => {
                  beginRenameProject(contextMenu.project);
                  closeProjectMenu();
                }}
              />
              <ProjectMenuItem
                icon="mdi:content-copy"
                label={t('创建副本')}
                disabled={duplicatingId !== null}
                onClick={() => {
                  void runDuplicateProject(contextMenu.project);
                  closeProjectMenu();
                }}
              />
              <ProjectMenuItem
                icon="mdi:tray-arrow-up"
                label={t('导出项目包')}
                disabled={exportingId !== null || isImporting}
                onClick={() => {
                  void runExportProject(contextMenu.project);
                  closeProjectMenu();
                }}
              />
              <ProjectMenuItem icon="mdi:history" label={t('导入更新恢复点')} disabled={projectBusy}
                onClick={() => { setRecoveryOwnerId(seriesOwnerId(projects, contextMenu.project.id)); closeProjectMenu(); }} />
              {linkedMenuProjectId && <ProjectMenuItem icon="mdi:link-variant-off" label={t('解除 NovelWriter 关联')} disabled={projectBusy}
                onClick={() => {
                  if (!unlinkNovelWriterProject(linkedMenuProjectId)) useAppStore.getState().showToast(t('无法解除 NovelWriter 关联。'), 'error');
                  closeProjectMenu();
                }} />}
              <div className="ui-menu__sep" />
              {menuRegistration && (
                <>
                  <ProjectMenuItem
                    icon="mdi:folder-move-outline"
                    label={t('重新定位文件夹')}
                    disabled={relocationBusy}
                    onClick={() => {
                      const pid = menuRegistration.projectId;
                      closeProjectMenu();
                      void runRelocateProject(pid);
                    }}
                  />
                  <ProjectMenuItem
                    icon="mdi:link-off"
                    label={t('从列表移除')}
                    disabled={!canDeleteProject(contextMenu.project, menuOffline)}
                    onClick={() => {
                      setRemoval({ project: contextMenu.project, mode: 'unregister', registration: menuRegistration, offline: menuOffline });
                      closeProjectMenu();
                    }}
                  />
                </>
              )}
              {!menuOffline && (
                <ProjectMenuItem
                  icon="mdi:trash-can-outline"
                  label={t('删除项目')}
                  danger
                  disabled={!canDeleteProject(contextMenu.project)}
                  onClick={() => {
                    setRemoval({ project: contextMenu.project, mode: 'delete', registration: menuRegistration });
                    closeProjectMenu();
                  }}
                />
              )}
            </div>
          </div>,
          document.body,
        ) : null}

        {offlineTarget && (
          <div
            data-tauri-drag-region
            className="absolute inset-0 z-20 flex items-center justify-center bg-black/50 p-3 backdrop-blur-sm"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget && !recoveryBusy) setOfflineTarget(null);
            }}
          >
            <motion.div
              role="alertdialog"
              aria-modal="true"
              aria-labelledby="offline-project-title"
              initial={{ opacity: 0, scale: 0.97, y: 4 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              className="w-full max-w-md rounded-lg border border-canvas-border bg-canvas-surface p-5 shadow-2xl"
            >
              <div className="flex items-start gap-3">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-amber-500/15 text-amber-400">
                  <Icon icon="mdi:folder-alert-outline" width="21" height="21" aria-hidden="true" />
                </span>
                <div className="min-w-0 flex-1">
                  <h3 id="offline-project-title" className="text-sm font-semibold text-canvas-text">
                    {t('项目目录当前不可用：{name}', { name: offlineTarget.project.name })}
                  </h3>
                  <p className="mt-1.5 text-xs leading-5 text-canvas-text-secondary">
                    {t('磁盘可能未连接，或项目文件夹已移动或删除。你可以重新检测、重新定位文件夹，或仅从本机列表移除项目。')}
                  </p>
                  {offlineTarget.rootPath && (
                    <div className="mt-2 rounded border border-canvas-border bg-canvas-bg px-2.5 py-1.5 font-mono text-[11px] break-all text-canvas-text-secondary select-all">
                      {offlineTarget.rootPath}
                    </div>
                  )}
                </div>
              </div>
              <div className="mt-5 flex flex-wrap justify-end gap-2">
                <button
                  type="button"
                  disabled={recoveryBusy}
                  onClick={() => setOfflineTarget(null)}
                  className="ui-btn ui-btn--ghost"
                >
                  {t('取消')}
                </button>
                <button
                  type="button"
                  disabled={recoveryBusy}
                  onClick={() => {
                    const { project, projectId, rootPath } = offlineTarget;
                    setOfflineTarget(null);
                    setRemoval({ project, mode: 'unregister', registration: { projectId, rootPath }, offline: true });
                  }}
                  className="ui-btn ui-btn--secondary"
                >
                  {t('从列表移除')}
                </button>
                <button
                  type="button"
                  disabled={recoveryBusy}
                  onClick={async () => {
                    const target = offlineTarget;
                    setRecoveryBusy(true);
                    try {
                      const [fresh] = await probeFolderProjectRoots([target.projectId]);
                      if (fresh) setProbeByProjectId((prev) => ({ ...prev, [target.projectId]: fresh }));
                      if (fresh?.status === 'online') {
                        setOfflineTarget(null);
                        setRecoveryBusy(false);
                        await openProject(target.project.id, false, fresh);
                        return;
                      }
                      useAppStore.getState().showToast(t('目录仍不可用，请确认磁盘已连接或重新定位文件夹'), 'info');
                    } finally {
                      setRecoveryBusy(false);
                    }
                  }}
                  className="ui-btn ui-btn--secondary"
                >
                  {t('重新检测')}
                </button>
                <button
                  type="button"
                  disabled={relocationBusy}
                  onClick={() => void runRelocateProject(offlineTarget.projectId)}
                  className="ui-btn ui-btn--primary"
                >
                  {t('重新定位文件夹')}
                </button>
              </div>
            </motion.div>
          </div>
        )}

        {corruptTarget && (
          <div
            data-tauri-drag-region
            className="absolute inset-0 z-20 flex items-center justify-center bg-black/50 p-3 backdrop-blur-sm"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget && !recoveryBusy) setCorruptTarget(null);
            }}
          >
            <motion.div
              role="alertdialog"
              aria-modal="true"
              aria-labelledby="corrupt-project-title"
              initial={{ opacity: 0, scale: 0.97, y: 4 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              className="w-full max-w-md rounded-lg border border-canvas-border bg-canvas-surface p-5 shadow-2xl"
            >
              <div className="flex items-start gap-3">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-red-500/10 text-red-400">
                  <Icon icon="mdi:database-alert-outline" width="21" height="21" aria-hidden="true" />
                </span>
                <div className="min-w-0 flex-1">
                  <h3 id="corrupt-project-title" className="text-sm font-semibold text-canvas-text">
                    {t('项目工程库校验未通过：{name}', { name: corruptTarget.project.name })}
                  </h3>
                  <p className="mt-1.5 text-xs leading-5 text-canvas-text-secondary">
                    {t('将把当前损坏的工程库保全为 .corrupt 备份文件，并从目录内最近的健康自动快照恢复。素材文件不会受影响。')}
                  </p>
                  {corruptTarget.rootPath && (
                    <div className="mt-2 rounded border border-canvas-border bg-canvas-bg px-2.5 py-1.5 font-mono text-[11px] break-all text-canvas-text-secondary select-all">
                      {corruptTarget.rootPath}
                    </div>
                  )}
                </div>
              </div>
              <div className="mt-5 flex justify-end gap-2">
                <button
                  type="button"
                  disabled={recoveryBusy}
                  onClick={() => setCorruptTarget(null)}
                  className="ui-btn ui-btn--ghost"
                >
                  {t('取消')}
                </button>
                <button
                  type="button"
                  disabled={recoveryBusy}
                  onClick={async () => {
                    const target = corruptTarget;
                    setRecoveryBusy(true);
                    try {
                      const ok = await recoverFolderProjectBackup(target.projectId);
                      if (ok) {
                        const [fresh] = await probeFolderProjectRoots([target.projectId]).catch(() => []);
                        if (fresh) setProbeByProjectId((prev) => ({ ...prev, [target.projectId]: fresh }));
                        setCorruptTarget(null);
                        setRecoveryBusy(false);
                        // 无本机摘要时原卡片使用占位画布 ID。恢复后按工程库归属重新取顶层卡片。
                        const state = useAppStore.getState();
                        const restored = state.projects.find((item) => !item.parentId
                          && (item as Partial<NativeProjectViewItem>).nativeView?.projectId === target.projectId);
                        if (restored) await openProject(restored.id, false, fresh);
                        else state.showToast(t('项目已登记，但目录刷新失败，请重试'), 'error');
                      }
                    } finally {
                      setRecoveryBusy(false);
                    }
                  }}
                  className="ui-btn ui-btn--primary"
                >
                  {recoveryBusy && <Icon icon="mdi:loading" width="15" height="15" className="animate-spin" aria-hidden="true" />}
                  {t('从备份恢复并打开')}
                </button>
              </div>
            </motion.div>
          </div>
        )}

        {deleteTarget ? (
          <div
            data-tauri-drag-region
            className="absolute inset-0 z-20 flex items-center justify-center bg-black/50 p-3 backdrop-blur-sm"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget && !isDeleting) {
                setRemoval(null);
              }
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
                <span className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-lg ${deleteMode === 'unregister' ? 'bg-amber-500/15 text-amber-400' : 'bg-red-500/10 text-red-400'}`}>
                  <Icon icon={deleteMode === 'unregister' ? 'mdi:link-off' : 'mdi:alert-outline'} width="21" height="21" aria-hidden="true" />
                </span>
                <div className="min-w-0">
                  <h3 id="delete-project-title" className="text-sm font-semibold text-canvas-text">
                    {deleteMode === 'unregister'
                      ? t('从列表移除“{name}”？', { name: deleteTarget.name })
                      : deleteEpisodeCount > 0
                        ? t('删除整部剧“{name}”？', { name: deleteTarget.name })
                        : t('删除“{name}”？', { name: deleteTarget.name })}
                  </h3>
                  <p id="delete-project-description" className="mt-1.5 text-xs leading-5 text-canvas-text-secondary">
                    {deleteMode === 'unregister'
                      ? t('仅从本机列表移除项目，不会删除磁盘上的文件。如果项目文件夹仍在，可以重新打开。')
                      : deleteTarget.id === 'default' ? t('这张卡片是加载项目列表时显示的占位项。确认后会从当前列表移除，本地项目和素材都会保留。') : recycleMediaOnDelete ? <>
                      {deleteEpisodeCount > 0
                        ? t('将移除整部剧及其 {count} 个分集的项目记录。', { count: deleteEpisodeCount })
                        : t('将移除此项目的项目记录。')}{' '}
                      {t('素材目录移入系统回收站后，清理此项目的恢复点。共享引用或在途任务会阻止回收。')}{' '}
                      {t('项目记录和清理后的恢复点无法在应用内撤销。')}
                    </> : deleteEpisodeCount > 0
                      ? t('将移除整部剧及其 {count} 个分集的项目记录；历史回执和素材文件保留。本操作不能直接撤销。', { count: deleteEpisodeCount })
                      : t('将移除此项目的项目记录；历史回执和素材文件保留。本操作不能直接撤销。')}
                  </p>
                  {removal?.registration?.rootPath && (
                    <div className="mt-2 rounded border border-canvas-border bg-canvas-bg px-2 py-1.5 font-mono text-[11px] break-all text-canvas-text-secondary select-all">
                      {removal.registration.rootPath}
                    </div>
                  )}
                </div>
              </div>
              <div className="mt-5 flex justify-end gap-2">
                <button
                  type="button"
                  autoFocus
                  disabled={isDeleting}
                  onClick={() => setRemoval(null)}
                  className="ui-btn ui-btn--ghost"
                >
                  {t('取消')}
                </button>
                <button
                  type="button"
                  disabled={isDeleting || !canConfirmDelete}
                  onClick={confirmDeleteProject}
                  className={`ui-btn ${deleteMode === 'unregister' ? 'ui-btn--primary' : 'ui-btn--danger'}`}
                >
                  {isDeleting ? <Icon icon="mdi:loading" width="16" height="16" className="animate-spin" aria-hidden="true" /> : null}
                  {isDeleting
                    ? deleteMode === 'unregister' ? t('正在移除') : t('正在删除')
                    : deleteMode === 'unregister'
                      ? t('确认移除')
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
