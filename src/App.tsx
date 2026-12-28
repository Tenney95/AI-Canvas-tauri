/**
 * App 根组件 — 装配 Header / Sidebar / Canvas / SettingsPanel / Titlebar / Toast / AINodeDialog / WorkflowPanel
 * Tauri 环境下启用自定义窗口装饰和透明圆角窗口
 */
import { lazy, Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';
import { MotionConfig, motion } from 'framer-motion';
import { useMotionLevel } from './utils/motion';
import { Bot, Check, Download, Ellipsis, TriangleAlert } from 'lucide-react';
import Header from './components/Header';
import Titlebar from './components/Titlebar';
import SessionProjectTabs from './components/SessionProjectTabs';
import SeriesRail from './components/SeriesRail';
import Sidebar from './components/Sidebar';
import Canvas from './components/Canvas';
import Toast from './components/Toast';
import FileJobNotice from "./components/FileJobNotice";
import ProjectLibraryModal from './components/ProjectLibraryModal';
import ProjectTransferNotice from './components/projectImport/ProjectTransferNotice';
import SplashScreen from './components/SplashScreen';
import CanvasBackground from './components/backgrounds/CanvasBackground';
import { useKeyboardShortcuts } from './hooks/useKeyboardShortcuts';
import { useWorkspaceFocus } from './hooks/useWorkspaceFocus';
import { useAutoSave } from './hooks/useAutoSave';
import { getCanvasViewportController } from './services/canvasViewportService';
import { useReferencedImageWatcher } from './hooks/useReferencedImageWatcher';
import { useTooltipAutoPlacement } from './hooks/useTooltipAutoPlacement';
import { parseAspectRatio, useMainWindowSize } from './hooks/useMainWindowSize';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore, type AppState } from './store/useAppStore';
import { checkForUpdate, downloadAndInstallUpdate, isAppUpdateRunning, type UpdateInfo } from './services/updateService';
import { DOWNLOAD_MASCOT_EVENT } from './components/shared/ModelDownloadDialog';
import VideoReplicaDepthDialog from './components/shared/VideoReplicaDepthDialog';
import UpdateBubble from './components/shared/mascot/UpdateBubble';
import HiddenFilmSet from './components/shared/mascot/HiddenFilmSet';
import { openDetachedChatWindow } from './services/chat/chatWindowLifecycle';
import LazyLoadBoundary, { LazyLoadFallback } from './components/shared/LazyLoadBoundary';
import ModalOverlay from './components/shared/ModalOverlay';
import { useMascotStatus } from './hooks/useMascotStatus';
import { useMascotLifecycle } from './hooks/useMascotLifecycle';
import { useMascotDrag } from './hooks/useMascotDrag';
// type-only：Mascot 是懒加载的，类型导入不会把它拖进主包
import type { MascotHandle } from './components/shared/mascot/Mascot';
import { initComfyUIWindowBridge } from './services/comfyUIWindowService';
import { initComfyRuntimeHostSync } from './services/comfyRuntimeHostSync';
import { invoke } from '@tauri-apps/api/core';
import { prepareSettingsClose, resumeSettingsPersistence } from './services/configPersistenceQueue';
import { applyNativePerformanceMode, registerPerformanceRestartHost } from './services/nativePerformanceModeService';
import { subscribeUiScale } from './services/uiScaleRuntime';
import { prepareScriptWorkbenchAppClose } from './services/scriptWorkbenchAppClose';
import { hasPendingCanvasMediaImport, pauseCanvasMediaImports } from './services/canvasDerivationGuard';
import { t, useT } from './i18n';
import { applyAppearanceTheme, installSystemAppearanceListener, resolveAppearanceMode, resolveWindowFrame, resolveWindowFrameMaterial, windowFrameSampling } from './services/appearance/appearanceRuntime';
import { DEFAULT_FRAME_REFRACTION, getBuiltinAppearanceTheme, normalizeAppearanceTheme } from './services/appearance/appearanceDefaults';
import { getAppearanceForConfig } from './services/appearance/appearanceMigration';
import { installStyleGuideAppearanceSource } from './services/appearance/appearanceWindowSync';
import { restoreAfterWebviewTermination } from './services/webviewRecoveryService';
import type { NovelWriterDeliveryReview } from './services/projectTransfer/novelWriterDelivery';

const ProjectImportDialog = lazy(() => import('./components/projectImport/ProjectImportDialog'));

const isTauri = typeof window !== 'undefined' && '__TAURI__' in window;

// 懒加载：吉祥物引入 three + gsap（体积大户），默认隐藏，首次 Ctrl+Shift+M 显示时才加载
const Mascot = lazy(() => import('./components/shared/mascot/Mascot'));
const PacmanMascot = lazy(() => import('./components/shared/mascot/PacmanDownloadMascot'));
const SettingsPanel = lazy(() => import('./components/SettingsPanel'));
const AINodeDialog = lazy(() => import('./components/nodes/AINodeDialog'));
const WorkflowPanel = lazy(() => import('./components/WorkflowPanel'));
const AssetsPanel = lazy(() => import('./components/AssetsPanel'));
const ModelStudio = lazy(() => import('./components/director/ModelStudio'));
const CharacterLibraryPanel = lazy(() => import('./components/CharacterLibraryPanel'));
const OutputHistoryPanel = lazy(() => import('./components/OutputHistoryPanel'));
const ChatPanel = lazy(() => import('./components/chat/ChatPanel'));
const PresetManager = lazy(() => import('./components/nodes/shared/PresetManager'));
const PresetRunnerDialog = lazy(() => import('./components/nodes/shared/PresetRunnerDialog'));
const ReversePromptDialog = lazy(() => import('./components/nodes/shared/ReversePromptDialog'));
const ImagePromptOverflowDialog = lazy(() => import('./components/nodes/shared/ImagePromptOverflowDialog'));
const DirectorDeskRuntimeManager = lazy(() => import('./components/director/DirectorDeskRuntimeManager'));
const FreeDistributionNoticeDialog = lazy(() => import('./components/FreeDistributionNoticeDialog'));
const OnboardingDialog = lazy(() => import('./components/OnboardingDialog'));
const CanvasEntryGuide = lazy(() => import('./components/OnboardingDialog').then((module) => ({ default: module.CanvasEntryGuide })));

/** 免费发行提醒独立记忆；升级后的现有用户也会看到一次。 */
const FREE_DISTRIBUTION_NOTICE_SEEN_KEY = 'ai-canvas-free-distribution-notice-seen-v1';
/** 画布入口引导独立于旧欢迎说明，首次进入画布时展示一次。 */
const ONBOARDING_SEEN_KEY = 'ai-canvas-canvas-guide-seen-v1';

let cachedMascotNodes: AppState['nodes'] | undefined;
let cachedMascotLoading = false;

function selectMascotLoading(state: AppState) {
  if (!state.config.mascotVisible) return false;
  if (state.nodes !== cachedMascotNodes) {
    cachedMascotNodes = state.nodes;
    cachedMascotLoading = state.nodes.some(
      (node) => (node.data as { status?: string })?.status === 'loading',
    );
  }
  return cachedMascotLoading;
}

function useFeatureMount(active: boolean) {
  const [hasMounted, setHasMounted] = useState(active);
  if (active && !hasMounted) setHasMounted(true);
  return active || hasMounted;
}

const resizeDirections = [
  'North', 'South', 'West', 'East', 'NorthWest', 'NorthEast', 'SouthWest', 'SouthEast',
] as const;

function MainWindowResizeHandles() {
  const [handle, setHandle] = useState<import('@tauri-apps/api/window').Window | null>(null);
  useEffect(() => {
    let disposed = false;
    let timer: number;
    let revision = 0;
    const check = async () => {
      const current = ++revision;
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      if (disposed) return;
      const win = getCurrentWindow();
      if (win.label !== 'main') return;
      const fullscreen = await win.isFullscreen().catch(() => true);
      if (!disposed && revision === current) setHandle(fullscreen ? null : win);
    };
    // 原生全屏与 DOM 全屏相互独立。拖动时只在尺寸稳定后查询一次原生状态。
    const schedule = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(check, 120);
    };
    void check();
    window.addEventListener('resize', schedule);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      window.removeEventListener('resize', schedule);
    };
  }, []);

  if (!handle) return null;
  return (
    <div className="app-shell__resize" aria-hidden="true">
      {resizeDirections.map(direction => (
        <span key={direction} data-resize-direction={direction}
          onPointerDown={event => {
            if (!event.isPrimary || event.pointerType !== 'mouse' || event.button !== 0 || document.fullscreenElement) return;
            event.preventDefault();
            event.stopPropagation();
            // A cancelled OS drag must not remove the handles for the next attempt.
            void handle.startResizeDragging(direction).catch(() => {});
          }}
        />
      ))}
    </div>
  );
}

export default function App() {
  useT();
  const reduceMotion = useMotionLevel() !== 'full';
  useKeyboardShortcuts();
  useAutoSave();
  useReferencedImageWatcher();
  useTooltipAutoPlacement();
  useEffect(() => {
    let mounted = true;
    let unsubscribe: (() => void) | undefined;
    let unsubscribeCreativeSync: (() => void) | undefined;
    if (isTauri) void import('./services/wsagentSharedImages').then(({ observeWsagentOwner }) => {
      if (mounted) unsubscribe = observeWsagentOwner();
    });
    if (isTauri) void import('./services/wsagentCreativeSync').then(({ observeWsagentCreativeSync }) => {
      if (mounted) unsubscribeCreativeSync = observeWsagentCreativeSync();
    });
    return () => { mounted = false; unsubscribeCreativeSync?.(); unsubscribe?.(); };
  }, []);
  // 记住窗口尺寸；勾了「固定窗口比例」时还会把比例锁住
  const lockedAspect = useAppStore((s) => (s.config.windowAspectLocked ? s.config.windowAspectRatio ?? '16:9' : null));
  useMainWindowSize(parseAspectRatio(lockedAspect));
  const {
    constraintsRef: mascotDragConstraintsRef,
    x: mascotX,
    y: mascotY,
    handlePointerDownCapture: handleMascotPointerDownCapture,
    handleDragStart: handleMascotDragStart,
    handleDrag: handleMascotDrag,
    handleDragEnd: handleMascotDragEnd,
    getDragForce: getMascotDragForce,
    consumeDragClick: consumeMascotDragClick,
  } = useMascotDrag();

  const featureVisibility = useAppStore(
    useShallow((state) => ({
      settings: state.settingsOpen,
      help: state.helpOpen,
      nodeDialog: state.activeNodeId !== null,
      nodeDialogResetKey: JSON.stringify([state.currentProjectId, state.activeNodeId]),
      workflows: state.workflowPanelOpen,
      assets: state.assetsPanelOpen,
      characters: state.characterLibraryOpen || state.characterActionLibraryOpen,
      history: state.historyPanelOpen,
      chat: state.chatOpen || state.chatPanelDetached,
      presetManager: state.presetManagerOpen,
      presetRunner: state.presetRunRequest !== null,
      reversePrompt: state.reversePromptRequest !== null,
    })),
  );
  const mountSettings = useFeatureMount(featureVisibility.settings);
  const mountNodeDialog = useFeatureMount(featureVisibility.nodeDialog);
  const mountWorkflows = useFeatureMount(featureVisibility.workflows);
  const mountAssets = useFeatureMount(featureVisibility.assets);
  const mountCharacters = useFeatureMount(featureVisibility.characters);
  const mountHistory = useFeatureMount(featureVisibility.history);
  const mountChat = useFeatureMount(featureVisibility.chat);
  const mountPresetManager = useFeatureMount(featureVisibility.presetManager);
  const mountPresetRunner = useFeatureMount(featureVisibility.presetRunner);
  const mountReversePrompt = useFeatureMount(featureVisibility.reversePrompt);

  // 开屏动画状态
  const [splashDone, setSplashDone] = useState(false);
  const [closePhase, setClosePhase] = useState<'saving' | 'closing' | 'restarting' | null>(null);
  const closeInProgress = useRef(false);
  const [freeDistributionNoticeOpen, setFreeDistributionNoticeOpen] = useState(
    () => localStorage.getItem(FREE_DISTRIBUTION_NOTICE_SEEN_KEY) !== 'true',
  );
  const acknowledgeFreeDistributionNotice = useCallback(() => {
    localStorage.setItem(FREE_DISTRIBUTION_NOTICE_SEEN_KEY, 'true');
    setFreeDistributionNoticeOpen(false);
  }, []);
  // 等待真实画布首帧就绪，启动页不弹入口引导。
  const [onboardingOpen, setOnboardingOpen] = useState(
    () => {
      try { return localStorage.getItem(ONBOARDING_SEEN_KEY) !== 'true'; }
      catch { return true; }
    },
  );
  const canvasGuideOpen = useAppStore((state) => state.canvasGuideOpen);
  const [onboardingTipsOpen, setOnboardingTipsOpen] = useState(false);
  const closeOnboarding = useCallback(() => {
    try { localStorage.setItem(ONBOARDING_SEEN_KEY, 'true'); }
    catch { /* 本地标记不可写时，仍可关闭当前引导。 */ }
    setOnboardingOpen(false);
    useAppStore.getState().setCanvasGuideOpen(false);
  }, []);
  // 下载弹窗出现时，右下角吉祥物缩小消失
  const [mascotShrink, setMascotShrink] = useState(false);

  // 更新检测
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [updateBubbleVisible, setUpdateBubbleVisible] = useState(false);
  const updating = useAppStore((state) => isAppUpdateRunning(state.appUpdateProgress));
  const appUpdateMessage = useAppStore((state) => state.appUpdateProgress?.message);
  const appUpdateVersion = useAppStore((state) => state.appUpdateProgress?.version);
  const availableUpdateInfo = updateInfo ?? (appUpdateVersion ? { version: appUpdateVersion } : null);
  const configHydrated = useAppStore((state) => state.configHydrated);
  const projectLoadStatus = useAppStore((state) => state.projectLoadStatus);
  const nativeProjectWriteBlock = useAppStore((state) => state.nativeProjectWriteBlock);
  const currentProjectId = useAppStore((state) => state.currentProjectId);
  const modelStudio = useAppStore((state) => state.modelStudio);
  useEffect(() => {
    if (modelStudio && (modelStudio.projectId !== currentProjectId || projectLoadStatus !== 'ready')) {
      useAppStore.getState().setModelStudio(null);
    }
  }, [currentProjectId, modelStudio, projectLoadStatus]);
  const switchingProjectName = useAppStore((state) => state.switchingProjectName);
  const isCreatingProject = useAppStore((state) => state.isCreatingProject);
  const isReturningToStartPage = useAppStore((state) => state.isReturningToStartPage);
  const [canvasReadyProjectId, setCanvasReadyProjectId] = useState<string | null>(null);
  const [revealedProjectId, setRevealedProjectId] = useState<string | null>(null);
  const nativePerformanceSynced = useRef(false);
  const [projectBootReady, setProjectBootReady] = useState(false);
  const [novelWriterReview, setNovelWriterReview] = useState<NovelWriterDeliveryReview | null>(null);
  const showCanvas = projectBootReady && currentProjectId !== null;
  const projectWorkspaceView = useAppStore((state) => state.projectWorkspaceView);
  const scriptWorkbenchPageVisible = showCanvas && projectWorkspaceView === 'script';
  const canvasVisible = showCanvas && !scriptWorkbenchPageVisible;
  const { canvasRef, workbenchRef } = useWorkspaceFocus(canvasVisible, currentProjectId);
  const projectLoading = projectLoadStatus === 'loading' || switchingProjectName !== null || isCreatingProject || isReturningToStartPage;
  // 启动页没有挂载画布；再次打开同一项目也必须重新等待本次首帧。
  if (!showCanvas && (canvasReadyProjectId !== null || revealedProjectId !== null)) {
    setCanvasReadyProjectId(null);
    setRevealedProjectId(null);
  }
  const showProjectSplash = !splashDone || projectLoading || (showCanvas && revealedProjectId !== currentProjectId);
  const splashReady = projectBootReady && !projectLoading
    && (!showCanvas || canvasReadyProjectId === currentProjectId);
  const completeProjectSplash = useCallback(() => {
    setSplashDone(true);
    setRevealedProjectId(currentProjectId);
  }, [currentProjectId]);
  const canvasGuideBlocked = featureVisibility.settings || featureVisibility.help || featureVisibility.nodeDialog
    || featureVisibility.assets || featureVisibility.characters || featureVisibility.history || featureVisibility.workflows
    || featureVisibility.presetManager || featureVisibility.presetRunner || featureVisibility.reversePrompt;
  useEffect(() => {
    if (!onboardingOpen || canvasGuideOpen || !canvasVisible || showProjectSplash
      || projectLoadStatus !== 'ready' || freeDistributionNoticeOpen
      || canvasGuideBlocked) return;
    useAppStore.getState().setCanvasGuideOpen(true);
  }, [onboardingOpen, canvasGuideOpen, canvasVisible, showProjectSplash, projectLoadStatus,
    freeDistributionNoticeOpen, canvasGuideBlocked]);
  const mcpAutoStart = useAppStore((state) => state.config.mcpAutoStart === true);

  // 开屏动画结束后后台静默检查更新
  useEffect(() => {
    if (!splashDone || !isTauri || !configHydrated) return;
    const run = async () => {
      const result = await checkForUpdate();
      if (result.available) {
        const store = useAppStore.getState();
        // 强制显示吉祥物
        if (!store.config.mascotVisible) {
          store.updateConfig({ mascotVisible: true });
          store.saveConfig();
        }
        setUpdateInfo({ version: result.version, body: result.body, date: result.date });
        setUpdateBubbleVisible(true);
      }
    };
    run();
  }, [configHydrated, splashDone]);

  // 监听下载事件 → 控制吉祥物缩小动画
  useEffect(() => {
    const handler = ((e: CustomEvent) => setMascotShrink(e.detail.active)) as EventListener;
    window.addEventListener(DOWNLOAD_MASCOT_EVENT, handler);
    return () => window.removeEventListener(DOWNLOAD_MASCOT_EVENT, handler);
  }, []);

  // Load projects from IndexedDB on mount
  const initFromDb = useAppStore((s) => s.initFromDb);
  const migrateHistoryAndLoad = useAppStore((s) => s.migrateHistoryAndLoad);
  const loadAgentPackages = useAppStore((s) => s.loadAgentPackages);
  // Agent Package 是可选增强层：独立加载且不参与项目、配置或画布 readiness。
  useEffect(() => {
    void loadAgentPackages();
  }, [loadAgentPackages]);
  useEffect(() => {
    void initFromDb().then(() => setProjectBootReady(true));
  }, [initFromDb]);
  useEffect(() => {
    if (!isTauri || !projectBootReady || !splashDone) return;
    let disposed = false;
    let stop: (() => void) | undefined;
    void import('./services/projectTransfer/novelWriterDelivery').then(({ observeNovelWriterDelivery }) => {
      if (!disposed) stop = observeNovelWriterDelivery(setNovelWriterReview, () => !closeInProgress.current);
    }).catch(() => undefined);
    return () => { disposed = true; stop?.(); };
  }, [projectBootReady, splashDone]);
  useEffect(() => {
    if (!isTauri || !projectBootReady) return;
    let disposed = false;
    let unobserve: (() => void) | undefined;
    void Promise.all([
      import('./services/plugins/pluginDeliveryService'),
      import('./services/wsagentPluginInstallService'),
    ]).then(([{ observePluginDelivery }, { wsagentPluginPlacement }]) => {
      if (!disposed) unobserve = observePluginDelivery([wsagentPluginPlacement]);
    }).catch(() => undefined);
    return () => {
      disposed = true;
      unobserve?.();
    };
  }, [projectBootReady]);
  useEffect(() => {
    if (projectBootReady && splashDone && projectLoadStatus === 'ready') {
      void restoreAfterWebviewTermination();
    }
  }, [projectBootReady, projectLoadStatus, splashDone]);
  useEffect(() => {
    if (projectBootReady && currentProjectId && projectLoadStatus === 'ready') {
      void migrateHistoryAndLoad();
    }
  }, [currentProjectId, migrateHistoryAndLoad, projectBootReady, projectLoadStatus]);

  // 退出或保存后返回启动页期间，阻止画布快捷键继续编辑。
  useEffect(() => {
    if (!closePhase && !isReturningToStartPage) return;
    const blockKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    window.addEventListener('keydown', blockKeyDown, true);
    return () => window.removeEventListener('keydown', blockKeyDown, true);
  }, [closePhase, isReturningToStartPage]);

  // 性能模式重启与原生关闭共用互斥锁和输入遮罩；保存编排由服务负责。
  useEffect(() => registerPerformanceRestartHost(async (work) => {
    if (closeInProgress.current) throw new Error('窗口正在保存，请稍后重试');
    closeInProgress.current = true;
    try {
      if (!await prepareScriptWorkbenchAppClose()) return;
      flushSync(() => setClosePhase('restarting'));
      // 先展示遮罩，避免保存期间继续编辑；不依赖可能被遮挡节流的 rAF。
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
      await work();
    } finally {
      closeInProgress.current = false;
      setClosePhase(null);
    }
  }), []);

  useEffect(() => {
    if (!isTauri || !splashDone || !projectBootReady || !configHydrated || projectLoadStatus !== 'ready' || nativePerformanceSynced.current) return;
    nativePerformanceSynced.current = true;
    void applyNativePerformanceMode().catch((error: unknown) => {
      useAppStore.getState().showToast(t(error instanceof Error ? error.message : '图形启动设置保存失败，未重启'), 'error');
    });
  }, [configHydrated, projectBootReady, projectLoadStatus, splashDone]);

  // 保存与清理完成后再关闭窗口，全程展示反馈。
  useEffect(() => {
    if (!isTauri) return;
    let unlisten: (() => void) | undefined;
    (async () => {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        const win = getCurrentWindow();
        unlisten = await win.onCloseRequested(async (event) => {
          event.preventDefault();
          if (closeInProgress.current) return;
          closeInProgress.current = true;
          const resumeMediaImports = pauseCanvasMediaImports();
          const importStillPending = (state: AppState) => {
            if (!hasPendingCanvasMediaImport(state)) return false;
            state.showToast(t('素材正在导入，请等导入完成后再关闭窗口'), 'info');
            return true;
          };
          try {
            if (importStillPending(useAppStore.getState())) return;
            // 草稿确认可能需要主窗口或独立工作台交互，完成后再遮挡输入。
            if (!await prepareScriptWorkbenchAppClose()) return;
            getCanvasViewportController()?.rememberViewport?.();
            flushSync(() => setClosePhase('saving'));
            // 给提示一次绘制机会；窗口隐藏时 rAF 可能暂停，用计时器兜底。
            await new Promise<void>((resolve) => {
              const timeout = window.setTimeout(() => {
                cancelAnimationFrame(frame);
                resolve();
              }, 100);
              const frame = requestAnimationFrame(() => {
                window.clearTimeout(timeout);
                window.setTimeout(resolve, 0);
              });
            });
            let settingsSaved = await prepareSettingsClose();
            while (!settingsSaved) {
              const { ask } = await import('@tauri-apps/plugin-dialog');
              const retry = await ask(t('部分设置或工具栏布局尚未保存。是否重试保存？'), {
                title: t('设置尚未保存'), kind: 'warning', okLabel: t('重试保存'), cancelLabel: t('其他选择'),
              }).catch(() => false);
              if (retry) { settingsSaved = await prepareSettingsClose(true); continue; }
              const discard = await ask(t('退出会放弃本次尚未保存的设置。是否仍然退出？'), {
                title: t('确认放弃未保存的设置'), kind: 'warning', okLabel: t('放弃并退出'), cancelLabel: t('取消退出'),
              }).catch(() => false);
              if (!discard) return;
              break;
            }
            let savingState = useAppStore.getState();
            if (importStillPending(savingState)) return;
            let savedId: string | undefined;
            try {
              if (savingState.projectLoadStatus !== 'readonly') {
                // 正文先入队，避免已有/空预览的补丁抢在必要保存之前。
                const savingProject = savingState.saveCurrentProjectSilent();
                // 缩略图是可选预览，不能挡住必要保存或窗口退出。
                void savingState.captureCurrentProjectSnapshot({ persistSnapshot: true }).catch((error) => {
                  console.warn('[退出] 生成画布快照失败:', error);
                });
                savedId = await savingProject;
              }
            } catch (error) {
              console.warn('[退出] 保存失败:', error);
            }

            // 保存一直失败时不能默默销毁窗口，否则这次会话的工作全丢
            const matchesSavedCanvas = (current: AppState) => current.currentProjectId === savingState.currentProjectId
              && current.nodes === savingState.nodes && current.edges === savingState.edges
              && current.groups === savingState.groups && current.dramaAssets === savingState.dramaAssets;
            const checkCanvas = () => {
              const latest = useAppStore.getState();
              if (importStillPending(latest)) return;
              if (matchesSavedCanvas(latest)) return latest;
              latest.showToast(t('关闭前画布有新变化，已保留当前项目，请稍后再关闭'), 'info');
            };
            const latest = checkCanvas();
            if (!latest) return;
            const failure = latest.projectLoadStatus === 'readonly'
              ? (latest.hasUnsavedNativeProjectWriteBlock() ? { count: 1, reason: t('项目有待处理的操作，当前编辑未保存。') } : null)
              : latest.autoSaveFailure ?? (savingState.currentProjectId && savingState.projectLoadStatus === 'ready'
                && savedId !== savingState.currentProjectId ? { count: 1, reason: t('项目保存尚未完成') } : null);
            if (failure) {
              const { ask } = await import('@tauri-apps/plugin-dialog');
              const detail = failure.count > 1 ? t('已连续失败 {count} 次。', { count: failure.count }) : '';
              const message = latest.projectLoadStatus === 'readonly'
                ? t('项目有待处理的操作，当前编辑未保存。现在退出会丢失这些编辑。取消退出后，可通过「处理原操作」核对。')
                : t('{detail}{reason}\n\n现在退出会丢失未保存的改动。建议先取消退出，保持窗口打开并手动复制或备份未保存的文案与素材，待保存恢复正常后再导出项目。', { detail, reason: failure.reason });
              const quitAnyway = await ask(
                message,
                { title: t('保存失败，仍要退出吗？'), kind: 'warning', okLabel: t('仍然退出'), cancelLabel: t('取消退出') },
              ).catch(() => false);
              if (!quitAnyway) return;
            }

            if (!checkCanvas()) return;
            setClosePhase('closing');
            try {
              const { stopMcpBridge } = await import('./services/mcp/mcpBridgeService');
              await stopMcpBridge().catch(() => {});
            } catch (error) {
              console.warn('[退出] 清理失败:', error);
            }
            const afterCleanup = useAppStore.getState();
            if (importStillPending(afterCleanup)) return;
            if (!matchesSavedCanvas(afterCleanup) && afterCleanup.currentProjectId
              && afterCleanup.currentProjectId === savingState.currentProjectId && afterCleanup.projectLoadStatus === 'ready') {
              savingState = afterCleanup;
              if (await savingState.saveCurrentProjectSilent() !== savingState.currentProjectId) {
                useAppStore.getState().showToast(t('退出前的新改动尚未保存，已保留当前项目'), 'error');
                return;
              }
            }
            if (checkCanvas()) await win.destroy();
          } catch (error) {
            console.warn('[退出] 关闭窗口失败:', error);
            useAppStore.getState().showToast('关闭未完成，请重试', 'error');
          } finally {
            resumeMediaImports();
            resumeSettingsPersistence();
            closeInProgress.current = false;
            setClosePhase(null);
          }
        });
      } catch { /* non-Tauri env */ }
    })();
    return () => { unlisten?.(); };
  }, []);

  useEffect(() => {
    if (!isTauri) return;
    let dispose: (() => void) | undefined;
    let cancelled = false;
    void initComfyUIWindowBridge()
      .then((cleanup) => {
        if (cancelled) cleanup();
        else dispose = cleanup;
      })
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error || '未知错误');
        useAppStore.getState().showToast(t('ComfyUI 保存桥初始化失败：{message}', { message }), 'error');
      });
    return () => {
      cancelled = true;
      dispose?.();
    };
  }, []);

  useEffect(() => {
    if (!isTauri || !configHydrated) return;
    let dispose: (() => void) | undefined;
    let cancelled = false;
    void initComfyRuntimeHostSync()
      .then((cleanup) => {
        if (cancelled) cleanup();
        else dispose = cleanup;
      })
      .catch(() => {
        useAppStore.getState().showToast('ComfyUI 运行状态同步未能初始化，请重新打开应用后重试', 'error');
      });
    return () => {
      cancelled = true;
      dispose?.();
    };
  }, [configHydrated]);

  useEffect(() => {
    if (!isTauri) return;
    let dispose: (() => void) | undefined;
    let cancelled = false;
    import('./services/mcp/mcpControlService')
      .then(({ initMcpControlService }) => initMcpControlService())
      .then((cleanup) => {
        if (cancelled) cleanup();
        else dispose = cleanup;
      })
      .catch(() => {
        useAppStore.getState().showToast('MCP 控制器初始化失败，请重新加载应用后重试', 'error');
      });
    return () => {
      cancelled = true;
      dispose?.();
    };
  }, []);

  // 配置为默认开启时自动拉起 MCP 会话（用固定令牌与固定端口，客户端配置不必每次改）
  useEffect(() => {
    if (!isTauri || !configHydrated || !mcpAutoStart) return;
    let cancelled = false;
    void (async () => {
      const [{ getMcpBridgeStatus }, { startConfiguredMcpBridge }] = await Promise.all([
        import('./services/mcp/mcpBridgeService'),
        import('./services/mcp/mcpSessionConfig'),
      ]);
      if (cancelled || await getMcpBridgeStatus()) return;
      await startConfiguredMcpBridge();
    })().catch((startError) => {
      // 端口被占用等失败必须说出来，否则用户只看到「已关闭」而不知道为什么
      useAppStore.getState().showToast(
        t('MCP 自动开启失败：{message}', { message: startError instanceof Error ? startError.message : String(startError) }),
        'error',
      );
    });
    return () => {
      cancelled = true;
    };
  }, [configHydrated, mcpAutoStart]);

  // ── 更新相关操作 ──
  const handleUpdateNow = async () => {
    await downloadAndInstallUpdate(useAppStore.getState().setAppUpdateProgress);
  };
  const handleDismissUpdate = () => {
    setUpdateBubbleVisible(false);
  };
  const handleMascotActivate = async (forceDetached = false) => {
    const store = useAppStore.getState();
    // 独立窗口模式是用户选择的显示偏好；窗口关闭后再次点击应重新打开独立窗口。
    if (forceDetached || store.chatPanelDetached) {
      if (!isTauri) {
        store.showToast('独立窗口功能需要 Tauri 环境', 'info');
        return;
      }
      try {
        await openDetachedChatWindow();
      } catch (error) {
        const detail = error instanceof Error ? error.message : '';
        store.showToast(detail ? t('打开独立窗口失败：{message}', { message: detail }) : t('打开独立窗口失败'), 'error');
      }
      return;
    }
    store.openChat();
  };

  // 同步完整外观快照到 document.documentElement，所有 CSS 组件从这里读取变量。
  const configTheme = useAppStore((s) => s.config.theme);
  const appearance = useAppStore((s) => s.config.appearance);
  const appearanceHydrated = useAppStore((s) => s.appearanceHydrated);
  const appearancePreview = useAppStore((s) => s.appearancePreview);
  const windowGlassFrame = useAppStore((s) => s.config.windowGlassFrame);
  const performanceMode = useAppStore((s) => s.config.performanceMode === true);
  const mascotVisible = useAppStore((s) => s.config.mascotVisible);
  // 任意节点处于生成中 → 吉祥物切换为 LOADING 形态
  const mascotLoading = useAppStore(selectMascotLoading);
  const mascotStatus = useMascotStatus();
  // 播放句柄：窗口失焦、待审批任务等事件通过它触发一次性动画片段
  const mascotHandleRef = useRef<MascotHandle | null>(null);
  // 性能模式仅保留静态助手入口，不挂载 WebGL 吉祥物或调度生命周期动画。
  useMascotLifecycle(mascotHandleRef, Boolean(mascotVisible) && !updating && !performanceMode);
  const mascotFeedback = updating
    ? t(appUpdateMessage ?? '正在下载更新')
    : mascotLoading
      ? t('生成中')
      : mascotStatus === 'thinking'
        ? t('处理中')
        : mascotStatus === 'success'
          ? t('已完成')
          : mascotStatus === 'error'
            ? t('失败')
            : t('画布助手');
  const StaticMascotIcon = updating
    ? Download
    : mascotStatus === 'success'
      ? Check
      : mascotStatus === 'error'
        ? TriangleAlert
        : mascotLoading || mascotStatus === 'thinking'
          ? Ellipsis
          : Bot;
  const effectiveTheme = resolveAppearanceMode(appearance?.mode ?? configTheme);
  const managedCanvasBackground = Boolean((appearancePreview ?? appearance)?.canvas);
  const nativeCursor = useAppStore((s) => s.config.customCursor === false);
  useEffect(() => installStyleGuideAppearanceSource(
    () => {
      const state = useAppStore.getState();
      return state.appearancePreview ?? getAppearanceForConfig(state.config);
    },
    (onChange) => useAppStore.subscribe((state, previous) => {
      if (state.appearancePreview !== previous.appearancePreview
        || state.config.appearance !== previous.config.appearance
        || state.config.theme !== previous.config.theme) onChange();
    }),
  ), []);
  useEffect(() => {
    const theme = appearancePreview ?? (appearance
      ? normalizeAppearanceTheme(appearance)
      : getBuiltinAppearanceTheme(effectiveTheme === 'light' ? 'standard-light' : 'standard-dark'));
    applyAppearanceTheme(theme);
    return installSystemAppearanceListener(() => applyAppearanceTheme(theme));
  }, [appearance, appearancePreview, effectiveTheme]);

  // 关闭自定义指针时打标记，cursors.css 据此把 --cursor-* 清空、回落系统指针
  useEffect(() => {
    document.documentElement.toggleAttribute('data-native-cursor', nativeCursor);
    return () => document.documentElement.removeAttribute('data-native-cursor');
  }, [nativeCursor]);

  // Tauri 模式下给 body 加属性，Portal 渲染的弹窗元素也在 body 下，CSS 选择器才能匹配
  useEffect(() => {
    if (isTauri) {
      document.body.setAttribute('data-tauri-window', '');
      return () => document.body.removeAttribute('data-tauri-window');
    }
  }, []);

  // 窗口最大化状态（Tauri）：最大化时取消悬浮效果（无透明边条可悬浮）
  const [isMaximized, setIsMaximized] = useState(false);
  useEffect(() => {
    if (!isTauri) return;
    let unlisten: (() => void) | undefined;
    (async () => {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        const win = getCurrentWindow();
        const check = () => win.isMaximized().then(setIsMaximized).catch(() => {});
        await check();
        unlisten = await win.onResized(check);
      } catch { /* non-Tauri env */ }
    })();
    return () => { unlisten?.(); };
  }, []);

  // 侧边栏悬浮显示开关（默认关闭）；最大化时强制非悬浮。
  // 同步到 body 属性，供 CSS 切换侧边栏停靠/悬浮位置 + 弹窗蒙层的左偏移
  const sidebarFloatingCfg = useAppStore((s) => s.config.sidebarFloating);
  const effectiveFloating = canvasVisible && sidebarFloatingCfg === true && !isMaximized;
  const showWindowGlassFrame = windowGlassFrame !== false && !isMaximized && !performanceMode;
  const shellRef = useRef<HTMLDivElement>(null);
  const frameTheme = appearancePreview ?? appearance;
  const frame = showWindowGlassFrame && frameTheme?.ui && resolveWindowFrameMaterial(frameTheme) === 'liquid'
    ? resolveWindowFrame(frameTheme) : undefined;
  const { width, radius, blur } = frame ?? {};
  const sampling = useSyncExternalStore(windowFrameSampling.subscribe, windowFrameSampling.getSnapshot, windowFrameSampling.getSnapshot);
  const samplingListener = useRef<Promise<(() => void) | void> | null>(null);
  const liveStrength = configHydrated && appearanceHydrated && sampling === 'on' && frame && frame.refractionMode !== 'direct'
    ? frame.refractionStrength ?? DEFAULT_FRAME_REFRACTION : 0;
  const liveEnabled = liveStrength > 0;

  useEffect(() => {
    // 关闭外框、切换主题或最大化只暂停采样，保留用户在当前会话的开关选择。
    if (!isTauri || !liveEnabled || document.documentElement.dataset.os !== 'windows') return;
    let disposed = false;
    const failed = () => {
      if (!disposed && windowFrameSampling.getSnapshot() === 'on') windowFrameSampling.set('unavailable');
    };
    const off = import('@tauri-apps/api/event')
      .then(({ listen }) => listen('window-frame-unavailable', failed)).catch(failed);
    samplingListener.current = off;
    return () => {
      disposed = true;
      samplingListener.current = null;
      void off.then(unlisten => unlisten?.());
    };
  }, [liveEnabled]);

  // 透明 WebView 负责色调和反光。系统只在外框下合成窗后背景，性能模式仍用 DWM 圆角。
  useEffect(() => {
    const shell = shellRef.current;
    if (!isTauri || !shell || document.documentElement.dataset.os !== 'windows') return;
    const command = 'set_main_window_native_corners';
    const detach = () => {
      shell.removeAttribute('data-native-backdrop');
      shell.removeAttribute('data-live-refraction');
      void invoke(command, { rounded: performanceMode, frame: null }).catch(() => {});
    };
    if (!width || radius == null || (!blur && !liveStrength)) {
      detach();
      return;
    }

    // 侧栏悬浮时壳层宽度在 420ms 内变化，按实际边界同步。空闲及移动整个窗口时无需轮询。
    let initial = true;
    let revision = 0;
    const syncFrame = () => {
      const current = ++revision;
      if (document.hidden) { detach(); return; }
      const left = shell.getBoundingClientRect().left;
      void invoke<boolean>(command, {
        rounded: initial ? performanceMode : null,
        frame: { left, width, radius, blur, scale: window.devicePixelRatio, live_strength: liveStrength },
      }).then(active => {
        if (current !== revision) return;
        shell.toggleAttribute('data-native-backdrop', active);
        shell.toggleAttribute('data-live-refraction', active && liveStrength > 0);
        if (!active && liveStrength) windowFrameSampling.set('unavailable');
      }).catch(() => {
        // 老系统可能拒绝创建合成目标。避免在拖动窗口的每帧重复尝试。
        if (current !== revision) return;
        observer.disconnect();
        shell.removeAttribute('data-native-backdrop');
        shell.removeAttribute('data-live-refraction');
        if (liveStrength) windowFrameSampling.set('unavailable');
      });
      initial = false;
    };
    const observer = new ResizeObserver(syncFrame);
    let uiScaleFrame = 0;
    let unsubscribeUiScale: (() => void) | undefined;
    const start = () => {
      document.addEventListener('visibilitychange', syncFrame);
      window.addEventListener('pagehide', detach);
      unsubscribeUiScale = subscribeUiScale(() => {
        if (uiScaleFrame) cancelAnimationFrame(uiScaleFrame);
        uiScaleFrame = requestAnimationFrame(() => {
          uiScaleFrame = 0;
          syncFrame();
        });
      });
      syncFrame();
      observer.observe(shell, { box: 'device-pixel-content-box' });
    };
    if (liveStrength) {
      // 先监听再启动，避免错过原生线程在第一帧就失败的通知。
      void samplingListener.current?.then(unlisten => {
        if (unlisten && revision === 0 && windowFrameSampling.getSnapshot() === 'on') start();
      });
    } else {
      start();
    }
    return () => {
      revision++;
      if (uiScaleFrame) cancelAnimationFrame(uiScaleFrame);
      unsubscribeUiScale?.();
      observer.disconnect();
      document.removeEventListener('visibilitychange', syncFrame);
      window.removeEventListener('pagehide', detach);
      if (!shell.isConnected) detach();
    };
  }, [width, radius, blur, liveStrength, performanceMode]);

  useEffect(() => {
    if (!isTauri) return;
    document.body.toggleAttribute('data-window-glass-frame', showWindowGlassFrame);
    return () => document.body.removeAttribute('data-window-glass-frame');
  }, [showWindowGlassFrame]);
  useEffect(() => {
    if (effectiveFloating) {
      document.body.setAttribute('data-sidebar-floating', '');
    } else {
      document.body.removeAttribute('data-sidebar-floating');
    }
  }, [effectiveFloating]);

  const appContent = (
    <div
      ref={shellRef}
      className={`app-shell h-screen relative text-canvas-text font-sans ${
        showWindowGlassFrame ? 'app-shell--glass-frame ' : ''
      }${
        isTauri && effectiveFloating ? 'ml-[30px] w-[calc(100vw-30px)]' : 'w-screen'
      }`}
    >
      {/* 外壳不对 margin/width 做过渡：最大化、还原或切换页面时逐帧重排整棵画布会掉帧。 */}
      {isTauri && !isMaximized && document.documentElement.dataset.os === 'windows' && <MainWindowResizeHandles />}
      {/* Content area — clip-path clips ALL descendants including fixed-position backdrops */}
      <div className={`app-box app-shell__content absolute ${managedCanvasBackground ? 'bg-transparent' : 'bg-canvas-bg/[0.988]'} shadow-2xl overflow-hidden`}>
        {showCanvas ? (
          <div
            ref={canvasRef}
            tabIndex={-1}
            inert={!canvasVisible || projectLoadStatus === 'readonly' ? true : undefined}
            aria-hidden={!canvasVisible ? true : undefined}
            className={`app-canvas-viewport absolute inset-0${canvasVisible ? '' : ' invisible pointer-events-none'}`}>
            <CanvasBackground />
            <Canvas key={currentProjectId} onReady={setCanvasReadyProjectId} />
          </div>
        ) : projectBootReady ? (
          <ProjectLibraryModal
            isOpen
            presentation="page"
            onClose={() => useAppStore.getState().setProjectLibraryOpen(false)}
          />
        ) : <LazyLoadFallback label="项目列表" />}
        {showCanvas && (
          <div id="script-workbench-page" ref={workbenchRef}
            hidden={!scriptWorkbenchPageVisible}
            inert={!scriptWorkbenchPageVisible ? true : undefined}
            aria-hidden={!scriptWorkbenchPageVisible ? true : undefined}
            className={`absolute inset-0 z-40 flex-col ${scriptWorkbenchPageVisible ? 'flex' : 'hidden'}`} />
        )}
        {/* Top drag region */}
        <div data-tauri-drag-region className="fixed top-0 left-0 right-0 h-8 z-10" />
        {canvasVisible && <Header />}
        {showCanvas && currentProjectId && nativeProjectWriteBlock && <ProjectTransferNotice key={nativeProjectWriteBlock.projectId}
          ownerId={currentProjectId} />}
        {novelWriterReview && <LazyLoadBoundary label="核对 NovelWriter 同步" resetKey={novelWriterReview.requestId}>
          <Suspense fallback={<LazyLoadFallback label="核对 NovelWriter 同步" />}>
            <ProjectImportDialog key={novelWriterReview.requestId} reviewedDelivery={novelWriterReview} />
          </Suspense>
        </LazyLoadBoundary>}
        <Titlebar />
        {canvasVisible && <SessionProjectTabs />}
        <LazyLoadBoundary label="设置面板">
          <Suspense fallback={<LazyLoadFallback label="设置面板" />}>
            {mountSettings && <SettingsPanel />}
          </Suspense>
        </LazyLoadBoundary>
        <LazyLoadBoundary label="节点编辑器" resetKey={featureVisibility.nodeDialogResetKey}>
          <Suspense fallback={<LazyLoadFallback label="节点编辑器" />}>
            {mountNodeDialog && <AINodeDialog />}
          </Suspense>
        </LazyLoadBoundary>
        <LazyLoadBoundary label="工作流面板">
          <Suspense fallback={<LazyLoadFallback label="工作流面板" />}>
            {mountWorkflows && <WorkflowPanel />}
          </Suspense>
        </LazyLoadBoundary>
        <LazyLoadBoundary label="资产面板">
          <Suspense fallback={<LazyLoadFallback label="资产面板" />}>
            {mountAssets && <AssetsPanel />}
          </Suspense>
        </LazyLoadBoundary>
        {modelStudio && modelStudio.projectId === currentProjectId && projectLoadStatus === 'ready' && (
          <LazyLoadBoundary label="三维模型">
            <Suspense fallback={<LazyLoadFallback label="三维模型" />}>
              <ModelStudio key={modelStudio.nodeId ?? modelStudio.projectId} request={modelStudio} />
            </Suspense>
          </LazyLoadBoundary>
        )}
        <LazyLoadBoundary label="角色库">
          <Suspense fallback={<LazyLoadFallback label="角色库" />}>
            {mountCharacters && <CharacterLibraryPanel />}
          </Suspense>
        </LazyLoadBoundary>
        <LazyLoadBoundary label="输出历史">
          <Suspense fallback={<LazyLoadFallback label="输出历史" />}>
            {mountHistory && <OutputHistoryPanel />}
          </Suspense>
        </LazyLoadBoundary>
        <LazyLoadBoundary label="对话助手">
          <Suspense fallback={<LazyLoadFallback label="对话助手" />}>
            {mountChat && <ChatPanel />}
          </Suspense>
        </LazyLoadBoundary>
        <LazyLoadBoundary label="快捷指令管理器">
          <Suspense fallback={<LazyLoadFallback label="快捷指令管理器" />}>
            {mountPresetManager && <PresetManager />}
          </Suspense>
        </LazyLoadBoundary>
        <LazyLoadBoundary label="快捷指令运行器">
          <Suspense fallback={null}>
            {mountPresetRunner && <PresetRunnerDialog />}
          </Suspense>
        </LazyLoadBoundary>
        <LazyLoadBoundary label="反推提示词">
          <Suspense fallback={null}>
            {mountReversePrompt && <ReversePromptDialog />}
          </Suspense>
        </LazyLoadBoundary>
        <Suspense fallback={null}><ImagePromptOverflowDialog /></Suspense>
        <Toast />
        <FileJobNotice />
      </div>
      {/* Sidebar — outside the overflow-hidden container so it's not clipped */}
      {canvasVisible && <Sidebar />}

      {/* 剧集栏贴窗口右缘，和侧栏一样必须放在裁剪容器外面 */}
      {showCanvas && <SeriesRail />}

      {/* 吉祥物 — 可拖动浮层，默认隐藏，Ctrl+Shift+M 切换 */}
      {mascotVisible && (
        <LazyLoadBoundary label="吉祥物">
          <div
            ref={mascotDragConstraintsRef}
            className="pointer-events-none fixed inset-2 z-50"
          >
            <motion.div
              className="pointer-events-auto absolute left-0 top-0 h-[100px] w-[100px] touch-none"
              style={{ x: mascotX, y: mascotY }}
              drag={!mascotShrink}
              dragConstraints={mascotDragConstraintsRef}
              dragElastic={0}
              dragMomentum={false}
              onPointerDownCapture={handleMascotPointerDownCapture}
              onDragStart={handleMascotDragStart}
              onDrag={handleMascotDrag}
              onDragEnd={handleMascotDragEnd}
            >
              <motion.div
                className="h-full w-full"
                animate={mascotShrink
                  ? { scale: reduceMotion ? 1 : 0.94, opacity: 0 }
                  : { scale: 1, opacity: 1 }}
                transition={{ duration: performanceMode ? 0 : reduceMotion ? 0.12 : 0.18, ease: [0.23, 1, 0.32, 1] }}
              >
                <HiddenFilmSet
                  available={!performanceMode && !mascotShrink && !updating && !mascotLoading && mascotStatus === 'idle'}
                  reduceMotion={performanceMode || Boolean(reduceMotion)}
                  mascotHandleRef={mascotHandleRef}
                  consumeDragClick={consumeMascotDragClick}
                  type="button"
                  className="h-full w-full cursor-grab rounded-full border-0 bg-transparent p-0 active:cursor-grabbing focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/50"
                  onClick={() => {
                    void handleMascotActivate();
                  }}
                  onDoubleClick={() => {
                    void handleMascotActivate(true);
                  }}
                  disabled={mascotShrink}
                  aria-label={updating
                    ? t('打开画布助手，{status}', { status: mascotFeedback })
                    : mascotLoading
                      ? t('打开画布助手，正在生成')
                      : mascotStatus === 'thinking'
                        ? t('打开画布助手，正在思考')
                        : mascotStatus === 'success'
                          ? t('打开画布助手，任务已完成')
                          : mascotStatus === 'error'
                            ? t('打开画布助手，任务失败')
                            : t('打开画布助手')}
                  data-tooltip={updating
                    ? mascotFeedback
                    : mascotLoading
                      ? t('生成中')
                      : mascotStatus === 'thinking'
                        ? t('画布助手：思考中')
                        : mascotStatus === 'success'
                          ? t('画布助手：已完成')
                          : mascotStatus === 'error'
                            ? t('画布助手：任务失败')
                            : t('打开画布助手')}
                >
                  {performanceMode ? (
                    <span className="ui-card flex h-full w-full flex-col items-center justify-center gap-1 p-2">
                      <StaticMascotIcon
                        size={32}
                        className={mascotStatus === 'error' ? 'text-danger-light' : mascotStatus === 'success' ? 'text-success-light' : 'text-brand-light'}
                        aria-hidden="true"
                      />
                      <span role="status" aria-live="polite" className="max-w-full truncate text-xs text-canvas-text-secondary">
                        {mascotFeedback}
                      </span>
                    </span>
                  ) : (
                    <Suspense
                      fallback={(
                        <div
                          className="flex h-full w-full items-center justify-center"
                          role="status"
                          aria-label={t('正在加载吉祥物')}
                        >
                          <span
                            className="h-5 w-5 animate-spin rounded-full border-2 border-canvas-border border-t-canvas-text-secondary motion-reduce:animate-none"
                            aria-hidden="true"
                          />
                        </div>
                      )}
                    >
                      {updating ? (
                        <PacmanMascot />
                      ) : (
                        <Mascot
                          loading={mascotLoading}
                          status={mascotStatus}
                          theme={effectiveTheme}
                          reduceMotion={performanceMode || Boolean(reduceMotion)}
                          getDragForce={getMascotDragForce}
                          handleRef={mascotHandleRef}
                        />
                      )}
                    </Suspense>
                  )}
                </HiddenFilmSet>
              </motion.div>
            </motion.div>
          </div>
        </LazyLoadBoundary>
      )}

      {/* 更新聊天气泡 — 悬停在吉祥物左上方 */}
      {availableUpdateInfo && (
        <UpdateBubble
          info={availableUpdateInfo}
          visible={updateBubbleVisible || updating}
          onUpdate={() => { handleUpdateNow(); }}
          onDismiss={handleDismissUpdate}
          updating={updating}
        />
      )}

      <Suspense fallback={null}>
        <DirectorDeskRuntimeManager />
      </Suspense>

      {splashDone && freeDistributionNoticeOpen && (
        <Suspense fallback={null}>
          <FreeDistributionNoticeDialog onAcknowledge={acknowledgeFreeDistributionNotice} />
        </Suspense>
      )}

      {canvasVisible && projectLoadStatus === 'ready' && !showProjectSplash && !freeDistributionNoticeOpen && canvasGuideOpen && (
        <Suspense fallback={null}>
          <CanvasEntryGuide onClose={closeOnboarding} onOpenTips={() => {
            closeOnboarding();
            setOnboardingTipsOpen(true);
          }} />
        </Suspense>
      )}

      {canvasVisible && !showProjectSplash && onboardingTipsOpen && (
        <Suspense fallback={null}>
          <OnboardingDialog
            onClose={() => setOnboardingTipsOpen(false)}
            onOpenHelp={() => {
              setOnboardingTipsOpen(false);
              useAppStore.getState().setHelpOpen(true);
            }}
          />
        </Suspense>
      )}

    </div>
  );

  return (
    <MotionConfig
      reducedMotion={performanceMode || reduceMotion ? 'always' : 'user'}
      transition={performanceMode ? { duration: 0 } : undefined}
    >
      <>
        {showProjectSplash && (
          <SplashScreen
            ready={splashReady}
            label={isReturningToStartPage ? 'AI Canvas 正在返回启动页' : splashDone ? 'AI Canvas 正在打开项目' : 'AI Canvas 正在启动'}
            onComplete={completeProjectSplash}
          />
        )}
        {appContent}
        <VideoReplicaDepthDialog />
        <ModalOverlay
          isOpen={closePhase !== null}
          onClose={() => {}}
          closeOnBackdrop={false}
          motionPreset="quick"
          backdropBlur={false}
          ariaLabel={t('正在关闭软件')}
          className="w-80 max-w-[calc(100vw-2rem)] p-6"
        >
          <div role="status" aria-live="polite" aria-atomic="true" className="flex flex-col items-center gap-3 text-center">
            <span
              aria-hidden="true"
              className="h-7 w-7 animate-spin rounded-full border-2 border-canvas-border border-t-canvas-text-secondary motion-reduce:animate-none"
            />
            <p className="text-sm font-medium text-canvas-text">
              {closePhase === 'restarting' ? t('正在保存并重启，应用性能模式…') : closePhase === 'closing' ? t('正在关闭…') : t('正在保存，准备关闭…')}
            </p>
            <p className="text-xs text-canvas-text-secondary">{closePhase === 'restarting' ? t('完成后将自动重新打开，请稍候') : t('完成后将自动退出，请稍候')}</p>
          </div>
        </ModalOverlay>
      </>
    </MotionConfig>
  );
}
