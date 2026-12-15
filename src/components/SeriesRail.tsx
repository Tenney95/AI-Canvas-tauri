/**
 * SeriesRail 剧集栏 — 贴在窗口右缘的常驻按钮，悬浮展开后即使移走鼠标也保持显示；
 * 收起只能通过面板右上角的关闭按钮。分集各自是一张画布，点一下就切过去；
 * 原著与剧本挂在剧集项目上，整部剧共用。
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Icon } from '@iconify/react';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../store/useAppStore';
import { listEpisodes, resolveOpenTargetId, seriesOwnerId } from '../store/store.utils';
import { attachSeriesOriginalFile } from '../services/seriesSourceService';
import { isEpisodeEditorWriteLocked, registerEpisodeEditorSession, settleEpisodeEditorSessions,
  subscribeEpisodeEditorWrites } from '../services/episodeEditorSessionService';
import ModalOverlay from './shared/ModalOverlay';
import { ModalPresentationContext } from './shared/modalPresentationContext';
import PopupCloseButton from './shared/PopupCloseButton';
import EpisodeNameDialog from './shared/EpisodeNameDialog';
import ProjectAssetsOverlay from './ProjectAssetsOverlay';
import ScriptWorkbench from './ScriptWorkbench';
import SeriesSourceBrowser from './series/SeriesSourceBrowser';
import { useT } from '../i18n';
import { focusScriptWorkbenchWindow } from '../services/scriptWorkbenchWindowService';

/** 草稿由打开它的那次点击初始化，弹窗自己只管编辑，不用 effect 去同步外部值。 */
function TextEditorDialog({
  isOpen,
  title,
  hint,
  draft,
  writeLocked,
  onDraftChange,
  onClose,
  onSave,
}: {
  isOpen: boolean;
  title: string;
  hint: string;
  draft: string;
  writeLocked: boolean;
  onDraftChange: (next: string) => void;
  onClose: () => void;
  onSave: (next: string) => Promise<boolean>;
}) {
  const t = useT();
  const [isSaving, setIsSaving] = useState(false);

  const submit = async () => {
    if (isSaving || writeLocked) return;
    setIsSaving(true);
    try {
      if (await onSave(draft)) onClose();
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <ModalOverlay isOpen={isOpen} onClose={() => { if (!isSaving) onClose(); }} ariaLabel={title}>
      <div
        className="glass-bevel glass-bevel--panel flex h-[min(72vh,640px)] w-[min(680px,calc(100vw-32px))]
                   flex-col overflow-hidden rounded-2xl border border-[var(--glass-ring)]
                   bg-[var(--glass-bg)] text-canvas-text shadow-2xl shadow-black/40 backdrop-blur-2xl"
      >
        <header className="flex shrink-0 items-center gap-3 border-b border-border-subtle px-2.5 py-2">
          <span className="grid h-8 w-8 shrink-0 place-items-center rounded-md bg-indigo-500/15 text-indigo-400">
            <Icon icon="lucide:scroll-text" className="h-4 w-4" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-sm font-semibold leading-5">{title}</h2>
            <p className="truncate text-[11px] leading-4 text-canvas-text-muted">{hint}</p>
          </div>
          <PopupCloseButton ariaLabel={t('关闭{title}', { title })} onClick={onClose} disabled={isSaving} />
        </header>
        <textarea
          value={draft}
          onChange={(event) => onDraftChange(event.target.value)}
          disabled={isSaving || writeLocked}
          spellCheck={false}
          className="min-h-0 flex-1 resize-none bg-transparent px-4 py-3 text-[13px] leading-relaxed
                     text-canvas-text outline-none placeholder:text-canvas-text-muted"
          placeholder={t('粘贴或输入正文…')}
        />
        <footer className="flex h-14 shrink-0 items-center justify-between gap-3 border-t border-border-subtle px-4">
          <span className="text-[11px] text-canvas-text-muted">{draft.length} {t('字')}</span>
          <button
            type="button"
            disabled={isSaving || writeLocked}
            onClick={() => { void submit(); }}
            className="h-8 rounded-lg bg-indigo-500/90 px-4 text-xs font-medium text-white
                       transition-colors hover:bg-indigo-500 disabled:cursor-wait disabled:opacity-60"
          >
            {isSaving ? t('保存中…') : t('保存')}
          </button>
        </footer>
      </div>
    </ModalOverlay>
  );
}

export default function SeriesRail() {
  const t = useT();
  const { scriptWorkbenchOpenProjectId, currentProjectId, projectLoadStatus, clearScriptWorkbenchOpenRequest,
    projectWorkspaceView, setProjectWorkspaceView } = useAppStore(useShallow((state) => ({
    scriptWorkbenchOpenProjectId: state.scriptWorkbenchOpenProjectId,
    currentProjectId: state.currentProjectId,
    projectLoadStatus: state.projectLoadStatus,
    clearScriptWorkbenchOpenRequest: state.clearScriptWorkbenchOpenRequest,
    projectWorkspaceView: state.projectWorkspaceView,
    setProjectWorkspaceView: state.setProjectWorkspaceView,
  })));
  const [workbenchMode, setWorkbenchMode] = useState<'editor' | 'split' | null>(null);
  const [workbenchRequest, setWorkbenchRequest] = useState({ revision: 0, split: false, fromStartPage: false });
  const workbenchDetached = useRef(false);
  const workbenchOwner = useRef<{ seriesId: string; projectId: string; name: string } | null>(null);
  const returningToWorkbenchRef = useRef(false);
  const [returningToWorkbench, setReturningToWorkbench] = useState(false);
  const closeWorkbench = useCallback(() => {
    workbenchDetached.current = false;
    workbenchOwner.current = null;
    setWorkbenchMode(null);
    setProjectWorkspaceView('canvas');
  }, [setProjectWorkspaceView]);
  const switchToCanvas = useCallback(() => setProjectWorkspaceView('canvas'), [setProjectWorkspaceView]);
  const changeWorkbenchPageVisibility = useCallback((visible: boolean) => {
    setProjectWorkspaceView(visible ? 'script' : 'canvas');
  }, [setProjectWorkspaceView]);
  const trackWorkbenchDetached = useCallback((detached: boolean) => { workbenchDetached.current = detached; }, []);
  const returnToWorkbenchProject = useCallback(async () => {
    const owner = workbenchOwner.current;
    const state = useAppStore.getState();
    if (!owner || returningToWorkbenchRef.current || state.projectLoadStatus === 'loading'
      || state.isCreatingProject || state.isReturningToStartPage) return false;
    if (!state.projects.some((project) => project.id === owner.seriesId)) {
      state.showToast(t('项目打开失败，请重试'), 'error');
      return false;
    }
    const targetId = state.projects.some((project) => project.id === owner.projectId
      && seriesOwnerId(state.projects, project.id) === owner.seriesId)
      ? owner.projectId : resolveOpenTargetId(state.projects, owner.seriesId);
    returningToWorkbenchRef.current = true;
    setReturningToWorkbench(true);
    try {
      await state.switchProject(targetId, { captureSnapshot: state.projectWorkspaceView !== 'script' });
      const latest = useAppStore.getState();
      if (workbenchOwner.current !== owner) return false;
      if (latest.currentProjectId === targetId && latest.projectLoadStatus === 'ready') return true;
      latest.showToast(t('项目打开失败，请重试'), 'error');
      return false;
    } catch {
      useAppStore.getState().showToast(t('项目打开失败，请重试'), 'error');
      return false;
    } finally {
      returningToWorkbenchRef.current = false;
      setReturningToWorkbench(false);
    }
  }, [t]);
  const openWorkbench = useCallback(async (mode: 'editor' | 'split', source: 'canvas' | 'start' = 'canvas') => {
    const state = useAppStore.getState();
    if (!state.currentProjectId || state.projectLoadStatus !== 'ready') return;
    const ownerId = seriesOwnerId(state.projects, state.currentProjectId);
    const owner = workbenchOwner.current;
    if (owner && owner.seriesId !== ownerId) {
      state.showToast(t('工作台仍属于「{name}」，请先返回原剧集保存或关闭，再打开其他剧集', {
        name: state.projects.find((project) => project.id === owner.seriesId)?.name ?? owner.name,
      }), 'error');
      setProjectWorkspaceView(workbenchDetached.current ? 'canvas' : 'script');
      if (workbenchDetached.current && await returnToWorkbenchProject()) {
        void focusScriptWorkbenchWindow().catch(() => {});
      }
      return;
    }
    if (!owner) workbenchOwner.current = { seriesId: ownerId, projectId: state.currentProjectId,
      name: state.projects.find((project) => project.id === ownerId)?.name ?? t('当前剧集') };
    setWorkbenchMode((current) => current ?? mode);
    // 同一工作台可切回画布后再打开，返回目标跟随本次入口。
    setWorkbenchRequest((current) => ({
      revision: current.revision + 1, split: mode === 'split', fromStartPage: source === 'start',
    }));
    setProjectWorkspaceView(workbenchDetached.current ? 'canvas' : 'script');
    void focusScriptWorkbenchWindow().catch(() => {});
  }, [setProjectWorkspaceView, returnToWorkbenchProject, t]);
  useEffect(() => {
    if (!scriptWorkbenchOpenProjectId) return;
    let cancelled = false;
    // 项目页与画布跨挂载交接，等本轮挂载完成后再消费；卸载或 StrictMode 重挂载可取消。
    queueMicrotask(() => {
      if (cancelled) return;
      const state = useAppStore.getState();
      if (state.scriptWorkbenchOpenProjectId !== scriptWorkbenchOpenProjectId) return;
      if (scriptWorkbenchOpenProjectId !== currentProjectId || scriptWorkbenchOpenProjectId !== state.currentProjectId
        || projectLoadStatus === 'error' || state.projectLoadStatus === 'error') {
        clearScriptWorkbenchOpenRequest();
        setProjectWorkspaceView('canvas');
        return;
      }
      if (projectLoadStatus !== 'ready' || state.projectLoadStatus !== 'ready') return;
      openWorkbench('editor', 'start');
      clearScriptWorkbenchOpenRequest();
    });
    return () => { cancelled = true; };
  }, [scriptWorkbenchOpenProjectId, currentProjectId, projectLoadStatus, clearScriptWorkbenchOpenRequest, openWorkbench, setProjectWorkspaceView]);
  return <>
    <ModalPresentationContext value={projectWorkspaceView !== 'script'}>
      <div className={projectWorkspaceView === 'script' ? 'hidden' : undefined} inert={projectWorkspaceView === 'script'}>
        <SeriesRailPanel onOpenWorkbench={openWorkbench} />
      </div>
    </ModalPresentationContext>
    {workbenchMode && <ScriptWorkbench isOpen startWithSplit={workbenchMode === 'split'}
      openRequestRevision={workbenchRequest.revision} requestSplit={workbenchRequest.split} onClose={closeWorkbench}
      presentation="page" visible={projectWorkspaceView === 'script'} onSwitchToCanvas={switchToCanvas}
      fromStartPage={workbenchRequest.fromStartPage}
      onPageVisibilityChange={changeWorkbenchPageVisibility} onDetachedChange={trackWorkbenchDetached}
      onReturnToProject={returnToWorkbenchProject} returningToProject={returningToWorkbench} />}
  </>;
}

interface SeriesScriptEditor {
  projectId: string;
  seriesId: string;
  seriesName: string;
  exchangeEpoch: number;
  runtimeEpoch?: string;
  initialScript: string;
  draft: string;
}

function SeriesRailPanel({ onOpenWorkbench }: { onOpenWorkbench: (mode: 'editor' | 'split') => void }) {
  const t = useT();
  const {
    projects, currentProjectId, projectLoadStatus,
    switchProject, updateSeriesInfo,
    moveEpisode, deleteProject, showToast,
  } = useAppStore(useShallow((state) => ({
    projects: state.projects,
    currentProjectId: state.currentProjectId,
    projectLoadStatus: state.projectLoadStatus,
    switchProject: state.switchProject,
    updateSeriesInfo: state.updateSeriesInfo,
    moveEpisode: state.moveEpisode,
    deleteProject: state.deleteProject,
    showToast: state.showToast,
  })));

  const [busy, setBusy] = useState<string | null>(null);
  // 浮起即勾上 pinned：触条常驻、点 X 才收；未浮起时是隐藏态
  const [pinned, setPinned] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  // 资产浮层：双击竖线打开，关闭按钮收起
  const [assetsOpen, setAssetsOpen] = useState(false);
  const [sourceOpen, setSourceOpen] = useState(false);
  // 打开编辑器时就把草稿装好，弹窗内部不用再和外部值同步
  const [scriptEditor, setScriptEditorState] = useState<SeriesScriptEditor | null>(null);
  const scriptEditorRef = useRef<SeriesScriptEditor | null>(null);
  const pendingScriptSave = useRef(false);
  const setScriptEditor = useCallback((next: SeriesScriptEditor | null) => {
    scriptEditorRef.current = next;
    setScriptEditorState(next);
  }, []);
  const [episodeNameDialog, setEpisodeNameDialog] = useState<{ episodeId?: string } | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const seriesId = currentProjectId ? seriesOwnerId(projects, currentProjectId) : null;
  const series = projects.find((project) => project.id === seriesId) ?? null;
  const episodes = useMemo(
    () => (seriesId ? listEpisodes(projects, seriesId) : []),
    [projects, seriesId],
  );
  const currentEpisode = projects.find((project) => project.id === currentProjectId) ?? null;
  const nativeSeries = (series as typeof series & { nativeView?: { canvasId: string | null } })?.nativeView?.canvasId === null;
  const originalWork = series?.series?.originalWork;
  const script = series?.series?.script ?? '';
  const editingSeriesId = scriptEditor?.seriesId;
  const scriptWriteLocked = useSyncExternalStore(subscribeEpisodeEditorWrites,
    () => isEpisodeEditorWriteLocked(editingSeriesId ?? seriesId ?? undefined));
  useEffect(() => {
    if (!editingSeriesId) return;
    return registerEpisodeEditorSession(editingSeriesId, () => {
      const editor = scriptEditorRef.current;
      return { dirty: editor?.seriesId === editingSeriesId && editor.draft !== editor.initialScript,
        saving: editor?.seriesId === editingSeriesId && pendingScriptSave.current };
    }, () => {
      const before = scriptEditorRef.current;
      return () => {
        if (!before || scriptEditorRef.current !== before) return;
        const owner = useAppStore.getState().projects.find((item) => item.id === editingSeriesId);
        if (!owner || (owner.exchangeEpoch ?? 0) !== before.exchangeEpoch) return;
        const next = owner.series?.script ?? '';
        setScriptEditor({ ...before, initialScript: next, draft: next });
      };
    });
  }, [editingSeriesId, setScriptEditor]);

  if (!currentProjectId || !series) return null;
  const ready = projectLoadStatus === 'ready';

  const runBusy = async (key: string, task: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(key);
    try {
      await task();
    } finally {
      setBusy(null);
    }
  };

  const handleUploadOriginal = () => runBusy('original', async () => {
    try { await attachSeriesOriginalFile(currentProjectId, series.id); }
    catch (error) {
      const message = error instanceof Error ? error.message : '';
      const known = ['原著所属项目不存在', '原著所属项目或引用已变化，请重新添加',
        '原著需要保存到项目目录，请在桌面端添加', '无法确认原著位于原项目目录，请重新添加', '原著引用未保存，已复制的文件保留在原项目目录'];
      showToast(t(known.includes(message) ? message : '添加原著失败，请检查项目目录后重试'), 'error');
    }
  });

  const handleRemoveOriginal = () => runBusy('original', async () => {
    // 只解除引用，文件留在项目目录里，避免误删用户的原稿。
    await updateSeriesInfo({ originalWork: undefined });
  });

  const saveScript = async (next: string) => {
    const editor = scriptEditorRef.current;
    if (!editor || pendingScriptSave.current || isEpisodeEditorWriteLocked(editor.seriesId)) return false;
    const assertCurrent = () => {
      const state = useAppStore.getState();
      if (state.currentProjectId !== editor.projectId
        || seriesOwnerId(state.projects, editor.projectId) !== editor.seriesId
        || state.projectExecutionContext?.runtimeEpoch !== editor.runtimeEpoch) {
        throw new Error('剧本所属项目已变化，已保留草稿');
      }
    };
    try {
      assertCurrent();
    } catch {
      showToast(t('剧本所属项目已变化，已保留草稿'), 'error');
      return false;
    }
    pendingScriptSave.current = true;
    try {
      const saved = await updateSeriesInfo({ script: next }, {
        expectedSeriesId: editor.seriesId, expectedExchangeEpoch: editor.exchangeEpoch,
        expectedScript: editor.initialScript, assertCurrent,
      });
      if (saved) settleEpisodeEditorSessions(editor.seriesId);
      return saved;
    } catch {
      showToast(t('剧本保存失败，已保留草稿'), 'error');
      return false;
    } finally {
      pendingScriptSave.current = false;
    }
  };

  return (
    <>
      <div
        className="group/series pointer-events-none fixed right-0 top-1/2 z-[150] flex h-[min(70vh,560px)]
                   w-6 -translate-y-1/2 items-center justify-end"
      >
        {/* 面板让出竖线所在的右缘区域，保留双击入口且不遮挡面板滚动条。 */}
        <button
          ref={triggerRef}
          type="button"
          aria-label={t('展开剧集栏（双击打开项目资产）')}
          aria-expanded={pinned}
          data-onboarding-target="series"
          data-tooltip={t('悬浮：展开剧集栏｜双击：打开项目资产')}
          onPointerEnter={() => setPinned(true)}
          onFocus={() => { if (!pinned) setPinned(true); }}
          onClick={() => setPinned(true)}
          onDoubleClick={() => setAssetsOpen(true)}
          className={`pointer-events-auto absolute right-2.5 z-10 h-20 w-[3px] rounded-full
                     bg-canvas-text-muted focus-visible:opacity-100 transition-[opacity,transform] duration-[var(--dur-fast)] motion-reduce:transition-none
                     ${pinned ? 'opacity-0 scale-100' : 'opacity-40 hover:opacity-70 motion-safe:hover:scale-[1.2]'}`}
        />
        <aside
          aria-label={t('剧集')}
          data-onboarding-target="series-panel"
          aria-hidden={!pinned}
          inert={!pinned}
          className={`glass-bevel glass-bevel--panel absolute right-6 top-1/2 flex max-h-full
                     w-[min(360px,calc(100vw-32px))] -translate-y-1/2 flex-col overflow-hidden
                     rounded-[14px] border border-[var(--glass-ring)] bg-[var(--glass-bg)]
                     text-canvas-text shadow-2xl shadow-black/40 backdrop-blur-2xl
                     transition-[transform,opacity] duration-200 ease-out will-change-transform
                     motion-reduce:transition-opacity ${
                       pinned
                         ? 'pointer-events-auto translate-x-0 opacity-100'
                         : 'pointer-events-none translate-x-[calc(100%+1.5rem)] opacity-0'
                     }`}
        >
          <header className="flex shrink-0 items-center gap-2 border-b border-border-subtle p-2">
            <span className="grid h-7 w-7 shrink-0 place-items-center rounded-md bg-indigo-500/15 text-indigo-400">
              <Icon icon="lucide:clapperboard" className="h-3.5 w-3.5" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-xs font-semibold leading-4">{series.name}</p>
              <p className="truncate text-[10px] leading-4 text-canvas-text-muted">
                {episodes.length > 0 ? t('共 {count} 集', { count: episodes.length }) : t('还没有分集')}
              </p>
            </div>
            <button
              type="button"
              onClick={() => onOpenWorkbench('editor')}
              data-tooltip={t('打开剧本创作工作台')}
              aria-label={t('打开剧本创作工作台')}
              className="grid h-7 w-7 shrink-0 place-items-center rounded-md text-canvas-text-muted
                         transition-colors hover:bg-indigo-500/15 hover:text-indigo-300"
            >
              <Icon icon="lucide:panel-top-open" className="h-3.5 w-3.5" />
            </button>
            <PopupCloseButton ariaLabel={t('收起剧集栏')} onClick={() => {
              // 先在展开状态下交还焦点，避免触条的聚焦事件把面板重新打开。
              triggerRef.current?.focus({ preventScroll: true });
              setPinned(false);
            }} />
          </header>

          <div className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain [scrollbar-width:thin]">
            <section className="grid min-w-0 grid-cols-1 gap-2 border-b border-border-subtle p-2">
              <div className="flex min-w-0 items-start gap-2">
                <div className="grid min-w-0 flex-1 grid-cols-1 gap-1.5">
                  <div className="flex min-h-[var(--ui-control-h-sm)] items-center gap-1.5 text-[11px] font-semibold text-canvas-text-secondary">
                    <Icon icon="lucide:book-open" className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate">{t('原著')}</span>
                    <button type="button" className="ui-btn ui-btn--sm" disabled={!ready || !originalWork}
                      onClick={() => setSourceOpen(true)}>{t('章节浏览')}</button>
                  </div>
                  <div className="flex h-8 items-center gap-1 rounded-lg border border-canvas-border bg-canvas-card px-2 leading-none">
                    <span className="min-w-0 flex-1 truncate text-[11px] text-canvas-text-secondary" title={originalWork?.fileName}>
                      {originalWork?.fileName ?? t('未添加（txt / md）')}
                    </span>
                    <button
                      type="button"
                      disabled={!ready || busy !== null}
                      onClick={() => { void handleUploadOriginal(); }}
                      data-tooltip={originalWork ? t('更换原著文件') : t('添加原著文件')}
                      aria-label={originalWork ? t('更换原著文件') : t('添加原著文件')}
                      className="grid h-6 w-6 shrink-0 place-items-center rounded-md text-canvas-text-muted
                                 transition-colors hover:bg-canvas-hover hover:text-canvas-text
                                 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <Icon icon={originalWork ? 'lucide:refresh-cw' : 'lucide:upload'} className="h-3.5 w-3.5" />
                    </button>
                    {originalWork ? (
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => { void handleRemoveOriginal(); }}
                        data-tooltip={t('移除引用（不删文件）')}
                        aria-label={t('移除原著引用')}
                        className="grid h-6 w-6 shrink-0 place-items-center rounded-md text-canvas-text-muted
                                   transition-colors hover:bg-red-500/15 hover:text-red-400
                                   disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        <Icon icon="lucide:x" className="h-3.5 w-3.5" />
                      </button>
                    ) : null}
                  </div>
                </div>
                <div className="grid min-w-0 flex-1 gap-1.5">
                  <div className="flex min-h-[var(--ui-control-h-sm)] items-center gap-1.5 text-[11px] font-semibold text-canvas-text-secondary">
                    <Icon icon="lucide:scroll-text" className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate">{t('剧本')}</span>
                  </div>
                  <button
                    type="button"
                    disabled={!ready || scriptWriteLocked}
                    onClick={() => {
                      if (isEpisodeEditorWriteLocked(series.id)) return;
                      const state = useAppStore.getState();
                      const owner = state.projects.find((item) => item.id === series.id);
                      if (!owner || state.currentProjectId !== currentProjectId || seriesOwnerId(state.projects, currentProjectId) !== owner.id) return;
                      const text = owner.series?.script ?? '';
                      setScriptEditor({ projectId: currentProjectId, seriesId: owner.id, seriesName: owner.name, exchangeEpoch: owner.exchangeEpoch ?? 0,
                        runtimeEpoch: state.projectExecutionContext?.runtimeEpoch, initialScript: text, draft: text });
                    }}
                    className="flex h-8 items-center gap-1 rounded-lg border border-canvas-border bg-canvas-card
                               px-2 text-left leading-none transition-colors hover:bg-canvas-hover
                               disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <span className="min-w-0 flex-1 truncate text-[11px] text-canvas-text-secondary">
                      {script ? `${script.length} ${t('字')}` : t('未填写，点击编辑')}
                    </span>
                    <Icon icon="lucide:pencil" className="h-3.5 w-3.5 shrink-0 text-canvas-text-muted" />
                  </button>
                </div>
              </div>
              <button
                type="button"
                disabled={!ready}
                onClick={() => onOpenWorkbench('editor')}
                className="flex h-9 items-center justify-center gap-2 rounded-lg border border-indigo-400/30
                           bg-indigo-500/10 text-[11px] font-medium text-indigo-400 transition-colors
                           hover:border-indigo-400/50 hover:bg-indigo-500/15 disabled:cursor-not-allowed
                           disabled:opacity-40"
              >
                <Icon icon="lucide:notebook-pen" className="h-3.5 w-3.5" />
                {t('打开剧本创作工作台')}
              </button>
            </section>

            <section className="grid min-w-0 grid-cols-1 gap-1.5 border-t border-border-subtle p-2">
              <div className="flex items-center gap-2 text-[11px] font-semibold text-canvas-text-secondary">
                <Icon icon="lucide:list-video" className="h-3.5 w-3.5" />
                {t('分集')}
              </div>

              {episodes.map((episode, index) => {
                const isCurrent = episode.id === currentProjectId;

                return (
                  <div
                    key={episode.id}
                    className={`group/episode flex min-w-0 items-center gap-1 rounded-lg px-1.5 h-7 transition-colors ${
                      isCurrent ? 'bg-[var(--white-alpha-06)]' : 'hover:bg-canvas-hover'
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                        isCurrent ? 'bg-indigo-400 shadow-sm shadow-indigo-500/50' : 'bg-canvas-text-muted/30'
                      }`}
                    />
                    <button
                      type="button"
                      disabled={!ready || busy !== null}
                      onClick={() => { if (!isCurrent) void switchProject(episode.id); }}
                      aria-current={isCurrent}
                      data-tooltip={episode.name}
                      className={`min-w-0 flex-1 truncate px-1 text-left text-[11px] leading-none transition-colors ${
                        isCurrent ? 'text-canvas-text' : 'text-canvas-text-muted hover:text-canvas-text-secondary'
                      }`}
                    >
                      {episode.name}
                    </button>
                    <button
                      type="button"
                      disabled={!ready || busy !== null}
                      onClick={() => setEpisodeNameDialog({ episodeId: episode.id })}
                      aria-label={t('修改 {name} 的名称', { name: episode.name })}
                      data-tooltip={t('修改分集名称')}
                      className="ui-icon-btn ui-icon-btn--sm ui-icon-btn--ghost"
                    >
                      <Icon icon="lucide:pencil" className="h-3 w-3" />
                    </button>

                    <div className="flex shrink-0 items-center opacity-0 transition-opacity
                                    group-hover/episode:opacity-100 group-focus-within/episode:opacity-100">
                      <button
                        type="button"
                        disabled={!ready || index === 0 || busy !== null}
                        onClick={() => { void runBusy('move', () => moveEpisode(episode.id, -1)); }}
                        aria-label={t('把 {name} 上移', { name: episode.name })}
                        className="grid h-5 w-5 place-items-center rounded text-canvas-text-muted
                                   transition-colors hover:bg-canvas-hover hover:text-canvas-text
                                   disabled:cursor-not-allowed disabled:opacity-25"
                      >
                        <Icon icon="lucide:chevron-up" className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        disabled={!ready || index === episodes.length - 1 || busy !== null}
                        onClick={() => { void runBusy('move', () => moveEpisode(episode.id, 1)); }}
                        aria-label={t('把 {name} 下移', { name: episode.name })}
                        className="grid h-5 w-5 place-items-center rounded text-canvas-text-muted
                                   transition-colors hover:bg-canvas-hover hover:text-canvas-text
                                   disabled:cursor-not-allowed disabled:opacity-25"
                      >
                        <Icon icon="lucide:chevron-down" className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        disabled={!ready || busy !== null || (episodes.length <= 1 && !nativeSeries)}
                        onClick={() => {
                          if (!ready || (episodes.length <= 1 && !nativeSeries)) return;
                          if (confirmDeleteId === episode.id) {
                            setConfirmDeleteId(null);
                            void runBusy('delete', () => deleteProject(episode.id));
                            return;
                          }
                          setConfirmDeleteId(episode.id);
                        }}
                        aria-label={confirmDeleteId === episode.id
                          ? t('确认删除 {name}', { name: episode.name })
                          : t('删除 {name}', { name: episode.name })}
                        data-tooltip={episodes.length <= 1 && !nativeSeries
                          ? t('最后一集暂不可删除，整部剧请在项目库管理')
                          : confirmDeleteId === episode.id ? t('再点一次确认删除') : t('删除这一集')}
                        className={`grid h-5 w-5 place-items-center rounded transition-colors
                                    disabled:cursor-not-allowed disabled:opacity-25 ${
                                      confirmDeleteId === episode.id
                                        ? 'bg-red-500/20 text-red-400'
                                        : 'text-canvas-text-muted hover:bg-red-500/15 hover:text-red-400'
                                    }`}
                      >
                        <Icon icon="lucide:trash-2" className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                );
              })}

              {episodes.length === 1 && !nativeSeries ? (
                <p className="px-1.5 text-[10px] leading-4 text-canvas-text-muted">
                  {t('最后一集暂不可删除，整部剧请在项目库管理。')}
                </p>
              ) : null}

              <button
                type="button"
                disabled={!ready || busy !== null}
                onClick={() => setEpisodeNameDialog({})}
                className="mt-1 flex items-center justify-center gap-1.5 rounded-lg border border-dashed
                           border-canvas-border py-1.5 text-[11px] text-canvas-text-muted transition-colors
                           hover:border-indigo-400/50 hover:text-canvas-text-secondary
                           disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Icon icon="lucide:plus" className="h-3.5 w-3.5" />
                {episodes.length > 0 || nativeSeries ? t('新增分集') : t('转为剧集并新增分集')}
              </button>

              <button
                type="button"
                disabled={!ready || busy !== null}
                onClick={() => onOpenWorkbench('split')}
                className="flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-[11px]
                           text-canvas-text-muted transition-colors hover:bg-canvas-hover
                           hover:text-canvas-text-secondary disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Icon icon="lucide:wand-sparkles" className="h-3.5 w-3.5" />
                {t('生成 AI 拆分草案')}
              </button>
            </section>

            {currentEpisode?.parentId ? (
              <section className="grid min-w-0 grid-cols-1 gap-2 border-t border-border-subtle p-2">
                <div className="flex items-center gap-2 text-[11px] font-semibold text-canvas-text-secondary">
                  <Icon icon="lucide:notebook-pen" className="h-3.5 w-3.5" />
                  {t('本集大纲')}
                </div>
                <button
                  type="button"
                  onClick={() => onOpenWorkbench('editor')}
                  className="flex min-w-0 items-center gap-2 overflow-hidden rounded-lg border border-canvas-border bg-canvas-card
                             px-2.5 py-2 text-left transition-colors hover:bg-canvas-hover"
                >
                  <span className="min-w-0 flex-1 truncate text-[11px] text-canvas-text-secondary">
                    {currentEpisode.name}
                  </span>
                  <Icon icon="lucide:panel-top-open" className="h-3.5 w-3.5 shrink-0 text-canvas-text-muted" />
                </button>
              </section>
            ) : null}
          </div>
        </aside>
      </div>

      <TextEditorDialog
        isOpen={scriptEditor !== null}
        title={t('剧本')}
        hint={t('{name} · 整部剧共用', { name: scriptEditor?.seriesName ?? series.name })}
        draft={scriptEditor?.draft ?? ''}
        writeLocked={scriptWriteLocked}
        onDraftChange={(draft) => {
          const editor = scriptEditorRef.current;
          if (editor && !isEpisodeEditorWriteLocked(editor.seriesId)) setScriptEditor({ ...editor, draft });
        }}
        onClose={() => setScriptEditor(null)}
        onSave={saveScript}
      />
      {episodeNameDialog && (
        <EpisodeNameDialog
          episodeId={episodeNameDialog.episodeId}
          onClose={() => setEpisodeNameDialog(null)}
        />
      )}
      {sourceOpen && <SeriesSourceBrowser onClose={() => setSourceOpen(false)} />}
      {assetsOpen && (
        <ProjectAssetsOverlay
          isOpen={assetsOpen}
          onClose={() => setAssetsOpen(false)}
        />
      )}
    </>
  );
}
