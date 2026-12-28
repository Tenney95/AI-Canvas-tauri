/**
 * OutputHistoryPanel — AI 输出历史记录底部抽屉面板
 * 从屏幕底部抬起，统一查看所有节点的生成历史
 *
 * 固定面板（config.outputHistoryPinned，写入配置、重启保留）：
 * - 固定后不再铺遮罩，面板缩成右下角小窗（避开底部工具栏），画布可继续交互；
 * - 固定时内容精简：无搜索框、无清空/导出页脚，记录变成单行摘要，
 *   保留「查看节点」按钮，点击按钮或整行都只定位节点、不关闭面板，悬停行尾可删除；
 * - 固定状态下 Esc 只收起面板，不关闭；未固定时点击遮罩或 Esc 直接关闭；
 * - 无论是否固定，都可以用标题栏的折叠按钮手动收起 / 展开面板主体。
 */
import { useState, useMemo, useCallback, useRef, useEffect, useSyncExternalStore } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { EASE_OUT_EXPO as EASE } from '../utils/motion';
import { Icon } from '@iconify/react';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../store/useAppStore';
import type { OutputHistoryEntry } from '../types';
import { NODE_TYPE_CONFIG } from '../types';
import { matchesHistoryQuery } from '../utils/historyQuery';
import { getCanvasNodeById } from '../utils/canvasRenderProjection';
import AnimatedButton from './shared/AnimatedButton';
import PopupCloseButton from './shared/PopupCloseButton';
import { convertFileSrc } from '@tauri-apps/api/core';
import type { RecycledOutputFile } from '../services/ai/nativeMedia/nativeOutputHistorySync';
import { isTauriEnv, PROJECT_DISK_CHANGED_EVENT, saveAgentTextOutput } from '../services/fileService';
import ResourceVideoPreview from './shared/ResourceVideoPreview';
import ViewportImage from './shared/ViewportImage';
import { useResourceVideoPreview } from '../hooks/useResourceVideoPreview';
import { getLocale, t, useT } from '../i18n';
import { historyMediaTaskReceipt, isHistoryMediaDownloadPending, isUnresolvedHistoryDownload, sameHistoryMediaTask } from '../services/historyMediaRecovery';
import { getMediaTaskSnapshot, getPendingTasksForProject, subscribeMediaTasks } from '../services/pollManager';
import { formatVideoRecoveryHint } from './nodes/shared/videoRecoveryHint';

const EMPTY_RECOVERY_TASKS: ReturnType<typeof getMediaTaskSnapshot> = Object.freeze([]);
type FilterType = 'all' | 'ai-text' | 'ai-image' | 'ai-video' | 'ai-audio';

const FILTER_OPTIONS: { key: FilterType; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'ai-text', label: '文本' },
  { key: 'ai-image', label: '图像' },
  { key: 'ai-video', label: '视频' },
  { key: 'ai-audio', label: '音频' },
];



function formatRelativeTime(ts: number): string {
  if (ts === 0) return t('未记录时间');
  const now = Date.now();
  const diff = now - ts;
  if (diff < 60_000) return t('刚刚');
  const relative = new Intl.RelativeTimeFormat(getLocale());
  if (diff < 3_600_000) return relative.format(-Math.floor(diff / 60_000), 'minute');
  if (diff < 86_400_000) return relative.format(-Math.floor(diff / 3_600_000), 'hour');
  if (diff < 604_800_000) return relative.format(-Math.floor(diff / 86_400_000), 'day');
  const d = new Date(ts);
  const nowDate = new Date();
  return d.toLocaleString(getLocale(), {
    year: d.getFullYear() === nowDate.getFullYear() ? undefined : 'numeric',
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

function truncate(str: string, max: number): string {
  if (str.length <= max) return str;
  return str.slice(0, max) + '…';
}

/** Thumbnail with local-first fallback: tries convertFileSrc(filePath), falls back to online mediaUrl */
function HistoryThumbnail({
  mediaUrl,
  filePath,
  className = 'w-12 h-12',
}: {
  mediaUrl?: string;
  filePath?: string;
  className?: string;
}) {
  const [src, setSrc] = useState<string>(() => {
    if (filePath) {
      try { return convertFileSrc(filePath); } catch { /* fall through */ }
    }
    return mediaUrl || '';
  });
  const [errored, setErrored] = useState(false);

  const handleError = useCallback(() => {
    if (!errored && mediaUrl && src !== mediaUrl) {
      setSrc(mediaUrl);
      setErrored(true);
    } else {
      // Both sources failed — hide element via parent
      setErrored(true);
    }
  }, [errored, mediaUrl, src]);

  if (!src) return null;

  return (
    <ViewportImage
      src={src}
      alt=""
      loading="lazy"
      decoding="async"
      className={`${className} rounded object-cover shrink-0`}
      onError={handleError}
      style={errored && src === mediaUrl ? { display: 'none' } : undefined}
    />
  );
}

/** 普通历史与固定小窗共用同一套下载动作及禁用状态。 */
export function HistoryDownloadActions({ entry, busy, exists, available = true, onRetry, onAbandon }: {
  entry: OutputHistoryEntry; busy: boolean; exists: boolean;
  available?: boolean;
  onRetry: (entry: OutputHistoryEntry) => void; onAbandon: (entry: OutputHistoryEntry) => void;
}) {
  useT();
  return <div className="flex flex-wrap items-center gap-2" onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()}>
    <button type="button" className="ui-btn ui-btn--primary ui-btn--sm" disabled={busy || !entry.recoveryTask || !exists || !available}
      onClick={() => onRetry(entry)}>{busy ? t('下载中…') : t('重新下载')}</button>
    <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" disabled={busy || !entry.recoveryTask}
      title={t('只放弃本地下载恢复，不删除文件或取消远端任务')} onClick={() => onAbandon(entry)}>{t('放弃')}</button>
  </div>;
}

/** 固定面板的精简记录行；待下载项始终保留恢复动作。 */
export function CompactHistoryRow({
  entry,
  exists,
  onLocate,
  onDelete,
  videoExpanded,
  onVideoExpandedChange,
  recoveryBusy,
  onRetry,
  onAbandon,
  recoveryAvailable,
  videoRecoveryHint,
  onRestoreFile,
}: {
  entry: OutputHistoryEntry;
  exists: boolean;
  onLocate: (entry: OutputHistoryEntry) => void;
  onDelete: (entry: OutputHistoryEntry) => void;
  videoExpanded: boolean;
  onVideoExpandedChange: (expanded: boolean) => void;
  recoveryBusy: boolean;
  onRetry: (entry: OutputHistoryEntry) => void;
  onAbandon: (entry: OutputHistoryEntry) => void;
  recoveryAvailable: boolean;
  videoRecoveryHint?: string;
  onRestoreFile?: () => void;
}) {
  useT();
  const typeCfg = NODE_TYPE_CONFIG[entry.nodeType];
  const pending = isUnresolvedHistoryDownload(entry);
  const isError = entry.status === 'error' && !pending;
  const hasThumb = entry.nodeType === 'ai-image' && entry.status === 'success' && Boolean(entry.mediaUrl || entry.filePath);

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => onLocate(entry)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onLocate(entry);
        }
      }}
      className={`resource-history-row group flex cursor-pointer items-center gap-2.5 rounded-lg border bg-canvas-surface/60 px-2.5 py-2 transition-colors
                  focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/40 ${
                    isError ? 'border-red-500/20' : 'border-canvas-border hover:border-canvas-border/80'
                  }`}
    >
      {entry.nodeType === 'ai-video' && entry.status === 'success' && (entry.mediaUrl || entry.filePath) ? (
        <ResourceVideoPreview src={entry.mediaUrl} filePath={entry.filePath} name={entry.nodeLabel} className="resource-video-compact"
          historyRecord={entry} projectId={entry.projectId}
          expanded={videoExpanded} onExpandedChange={onVideoExpandedChange} />
      ) : hasThumb ? (
        <HistoryThumbnail mediaUrl={entry.mediaUrl} filePath={entry.filePath} className="w-9 h-9" />
      ) : (
        <span
          className={`flex h-9 w-9 shrink-0 items-center justify-center rounded ${
            typeCfg ? `${typeCfg.color} ${typeCfg.bg}` : 'text-canvas-text-muted bg-canvas-hover'
          }`}
        >
          <Icon icon={typeCfg?.icon || 'mdi:help-circle-outline'} width="16" height="16" aria-hidden="true" />
        </span>
      )}
      {onRestoreFile && <button type="button" className="ui-btn ui-btn--sm" onKeyDown={(event) => event.stopPropagation()}
        onClick={(event) => { event.stopPropagation(); onRestoreFile(); }}>{t('恢复原文件')}</button>}
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="min-w-0 truncate text-[10px] text-canvas-text-muted">
            {entry.provider}/{entry.model}
          </span>
          {isError && <span className="shrink-0 text-[10px] font-medium text-red-400">{t('失败')}</span>}
          {pending && <span className="ui-badge ui-badge--warning shrink-0">{t('待下载')}</span>}
          {entry.status === 'abandoned' && <span className="ui-badge shrink-0">{t('已放弃下载')}</span>}
          <span className="ml-auto shrink-0 text-[10px] text-canvas-text-muted tabular-nums">
            {formatRelativeTime(entry.timestamp)}
          </span>
        </div>
        <p className="mt-0.5 truncate text-[11px] leading-4 text-canvas-text-secondary">
          {isError ? entry.error : entry.prompt || entry.output}
        </p>
        <span
          className={`mt-0.5 block truncate text-left text-[10px] ${
            exists ? 'text-indigo-400' : 'text-canvas-text-muted line-through'
          }`}
        >
          {exists ? `#${entry.nodeLabel}` : t('节点已删除')}
        </span>
        {pending && <div className="mt-1">
          {videoRecoveryHint && <p className="ui-hint mb-1">{videoRecoveryHint}</p>}
          <HistoryDownloadActions entry={entry} busy={recoveryBusy} exists={exists} available={recoveryAvailable} onRetry={onRetry} onAbandon={onAbandon} />
          {!videoRecoveryHint && !recoveryAvailable && <p className="ui-hint mt-1">{t('无法确认原下载任务，请前往节点继续保存')}</p>}
        </div>}
      </div>
      <button
        type="button"
        aria-label={t('查看节点')}
        data-tooltip={t('查看节点')}
        className="shrink-0 self-start rounded px-1.5 py-0.5 text-[10px] text-indigo-400
                   transition-colors hover:bg-indigo-500/10 hover:text-indigo-300"
        onClick={(e) => {
          e.stopPropagation();
          onLocate(entry);
        }}
      >
        {t('查看节点')}
      </button>
      {!onRestoreFile && (!pending || !entry.recoveryTask) && <button
        type="button"
        aria-label={t('删除')}
        data-tooltip={t('删除')}
        className="shrink-0 self-start rounded p-1 text-canvas-text-muted opacity-0 transition-[opacity,color,background-color]
                   hover:bg-red-500/10 hover:text-red-400 focus-visible:opacity-100 group-hover:opacity-100"
        onClick={(e) => {
          e.stopPropagation();
          onDelete(entry);
        }}
      >
        <Icon icon="mdi:delete-outline" width="14" height="14" aria-hidden="true" />
      </button>}
    </div>
  );
}

export default function OutputHistoryPanel() {
  useT();
  const {
    outputHistoryRecords,
    historyTotalCount,
    historyHasMore,
    historyLoading,
    historyProjectId,
    currentProjectId,
    historyPanelOpen,
    setHistoryPanelOpen,
    loadHistoryFromDb,
    loadMoreHistoryFromDb,
    getHistoryForExport,
    deleteHistoryEntry,
    clearAllHistory,
    showToast,
    historyPinned,
    motionDisabled,
    updateConfig,
    saveConfig,
    historyDownloadBusyIds,
    retryHistoryDownload,
    abandonHistoryDownload,
  } = useAppStore(
    useShallow((s) => ({
      outputHistoryRecords: s.outputHistoryRecords,
      historyTotalCount: s.historyTotalCount,
      historyHasMore: s.historyHasMore,
      historyLoading: s.historyLoading,
      historyProjectId: s.historyProjectId,
      currentProjectId: s.currentProjectId,
      historyPanelOpen: s.historyPanelOpen,
      setHistoryPanelOpen: s.setHistoryPanelOpen,
      loadHistoryFromDb: s.loadHistoryFromDb,
      loadMoreHistoryFromDb: s.loadMoreHistoryFromDb,
      getHistoryForExport: s.getHistoryForExport,
      deleteHistoryEntry: s.deleteHistoryEntry,
      clearAllHistory: s.clearAllHistory,
      showToast: s.showToast,
      historyPinned: !!s.config.outputHistoryPinned,
      motionDisabled: s.config.performanceMode === true
        || (s.appearancePreview ?? s.config.appearance)?.motion?.enabled === false,
      updateConfig: s.updateConfig,
      saveConfig: s.saveConfig,
      historyDownloadBusyIds: s.historyDownloadBusyIds,
      retryHistoryDownload: s.retryHistoryDownload,
      abandonHistoryDownload: s.abandonHistoryDownload,
    })),
  );

  const reduceMotion = useReducedMotion() || motionDisabled;
  // 固定小窗离底边有一段距离，短距离淡出能避免最后露出一截标题栏。
  const hiddenPanel = historyPinned ? { y: 8, opacity: 0 } : { y: '100%', opacity: 1 };
  const [filter, setFilter] = useState<FilterType>('all');
  const recoverySnapshot = useSyncExternalStore(subscribeMediaTasks,
    useCallback(() => historyPanelOpen && currentProjectId ? getMediaTaskSnapshot() : EMPTY_RECOVERY_TASKS,
      [historyPanelOpen, currentProjectId]), () => EMPTY_RECOVERY_TASKS);
  const recoveryTasks = useMemo(() => recoverySnapshot.filter((task) => historyPanelOpen
    && task.projectId === currentProjectId && task.historyDownloadPending), [recoverySnapshot, currentProjectId, historyPanelOpen]);
  const [search, setSearch] = useState('');
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const [confirmClearProject, setConfirmClearProject] = useState<string | null>(null);
  const [clearing, setClearing] = useState(false);
  /** 手动收起：只保留标题栏，方便固定时连续跳节点又不挡画布 */
  const [collapsed, setCollapsed] = useState(false);
  const collapseButtonRef = useRef<HTMLButtonElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);

  const togglePinned = useCallback(() => {
    updateConfig({ outputHistoryPinned: !historyPinned });
    void saveConfig({ silent: true });
  }, [historyPinned, saveConfig, updateConfig]);

  const collapse = useCallback(() => {
    if (bodyRef.current?.contains(document.activeElement)) {
      collapseButtonRef.current?.focus({ preventScroll: true });
    }
    setCollapsed(true);
  }, []);

  // Escape：固定时只收起面板主体，未固定时直接关闭
  useEffect(() => {
    if (!historyPanelOpen) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (historyPinned) {
        collapse();
        return;
      }
      setHistoryPanelOpen(false);
    };
    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  }, [historyPanelOpen, historyPinned, setHistoryPanelOpen, collapse]);

  // 抽屉打开后再聚焦，提前收起或关闭时不要把焦点抢回来。
  useEffect(() => {
    if (!historyPanelOpen || collapsed || !searchRef.current) return;
    const timer = window.setTimeout(() => searchRef.current?.focus(), 100);
    return () => window.clearTimeout(timer);
  }, [collapsed, historyPanelOpen]);

  const historyQuery = useMemo(() => ({
    nodeType: filter === 'all' ? undefined : filter,
    search: search.trim() || undefined,
  }), [filter, search]);

  useEffect(() => {
    if (!historyPanelOpen) return;
    const timer = window.setTimeout(() => {
      void loadHistoryFromDb(historyQuery);
      listRef.current?.scrollTo({ top: 0 });
    }, search.trim() ? 200 : 0);
    return () => window.clearTimeout(timer);
  }, [currentProjectId, historyPanelOpen, historyQuery, loadHistoryFromDb, search]);

  // Filter + search
  const filteredEntries = useMemo(() => {
    if (historyProjectId !== currentProjectId) return [];
    return outputHistoryRecords.filter((entry) => matchesHistoryQuery(entry, historyQuery));
  }, [currentProjectId, historyProjectId, outputHistoryRecords, historyQuery]);
  const [recycledFiles, setRecycledFiles] = useState<Map<string, RecycledOutputFile>>(() => new Map());
  useEffect(() => {
    if (!historyPanelOpen || !currentProjectId) return;
    const candidates = filteredEntries.filter((entry) => (entry.nodeType === 'ai-image' || entry.nodeType === 'ai-video')
      && entry.id.startsWith('hist-native-')).map((entry) => entry.id);
    let revision = 0, previous: Map<string, RecycledOutputFile> | undefined;
    const refresh = async (diskChanged: boolean) => {
      const request = ++revision;
      try {
        const { readRecycledOutputFiles } = await import('../services/ai/nativeMedia/nativeOutputHistorySync');
        const verified = await readRecycledOutputFiles(currentProjectId, candidates, true);
        if (request !== revision) return;
        const changed = diskChanged && candidates.some((id) => verified.has(id) !== previous?.has(id));
        previous = verified;
        setRecycledFiles(verified);
        if (changed) void loadHistoryFromDb(historyQuery);
      } catch {
        if (request === revision && !previous) setRecycledFiles(new Map());
      }
    };
    const onDiskChanged = (event: Event) => {
      if ((event as CustomEvent).detail?.source !== 'save-materialization') void refresh(true);
    };
    void refresh(false);
    window.addEventListener(PROJECT_DISK_CHANGED_EVENT, onDiskChanged);
    return () => {
      revision++;
      window.removeEventListener(PROJECT_DISK_CHANGED_EVENT, onDiskChanged);
    };
  }, [currentProjectId, filteredEntries, historyPanelOpen, historyQuery, loadHistoryFromDb]);
  const restoreFile = useCallback(async (id: string) => {
    const file = recycledFiles.get(id);
    if (!file || useAppStore.getState().currentProjectId !== file.canvasId) return;
    const isCurrent = () => useAppStore.getState().currentProjectId === file.canvasId;
    try {
      const { restoreNativeGeneratedMediaFromTrash } = await import('../services/fs/trash');
      if (!await restoreNativeGeneratedMediaFromTrash(useAppStore.getState, file.artifactId, isCurrent)) throw new Error('original unavailable');
      if (isCurrent()) {
        showToast(file.video ? t('原生成视频已恢复') : t('原生成图片已恢复'), 'success');
        await loadHistoryFromDb(historyQuery);
      }
    } catch {
      if (isCurrent()) showToast(file.video ? t('无法恢复回收站中的生成视频，请检查原位置后重试')
        : t('无法恢复回收站中的生成图片，请检查原位置后重试'), 'error');
    }
  }, [historyQuery, loadHistoryFromDb, recycledFiles, showToast]);
  const unlistedVideos = !historyLoading && !historyQuery.search && (filter === 'all' || filter === 'ai-video')
    ? [...recycledFiles].filter(([id, file]) => file.video && file.canvasId === currentProjectId
      && !filteredEntries.some((entry) => entry.id === id)) : [];
  const videoPreview = useResourceVideoPreview(JSON.stringify([historyPanelOpen, historyPinned, collapsed, currentProjectId, filter, search]), filteredEntries.map((entry) => entry.id));

  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!historyPanelOpen || !historyHasMore || historyLoading || !sentinel) return;

    const observer = new IntersectionObserver((entries) => {
      if (!entries[0]?.isIntersecting) return;
      void loadMoreHistoryFromDb(historyQuery);
    }, {
      root: listRef.current,
      rootMargin: '300px 0px',
    });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [historyHasMore, historyLoading, historyPanelOpen, historyQuery, loadMoreHistoryFromDb]);

  const toggleExpand = useCallback((id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleDeleteEntry = useCallback(
    (entry: OutputHistoryEntry) => {
      if (recycledFiles.has(entry.id)) return;
      if (entry.id.startsWith('hist-native-') && (entry.nodeType === 'ai-image' || entry.nodeType === 'ai-video')) {
        void import('../services/ai/nativeMedia/nativeOutputHistorySync').then(({ readRecycledOutputFiles }) =>
          readRecycledOutputFiles(entry.projectId, [entry.id])).then((current) => {
          if (useAppStore.getState().currentProjectId !== entry.projectId) return;
          if (current.has(entry.id)) showToast(t('请先恢复项目回收站中的原文件'), 'info');
          else deleteHistoryEntry(entry.nodeId, entry.id);
        }).catch(() => { if (useAppStore.getState().currentProjectId === entry.projectId) showToast(t('删除失败，请重试'), 'error'); });
      } else deleteHistoryEntry(entry.nodeId, entry.id);
    },
    [deleteHistoryEntry, recycledFiles, showToast],
  );

  const handleRetryDownload = useCallback((entry: OutputHistoryEntry) => {
    void retryHistoryDownload(entry.id).catch((error: unknown) => {
      if (useAppStore.getState().currentProjectId !== entry.projectId) return;
      const retained = getPendingTasksForProject(entry.projectId).find((task) => isHistoryMediaDownloadPending(task)
        && sameHistoryMediaTask(entry.recoveryTask, historyMediaTaskReceipt(task)));
      if (entry.nodeType === 'ai-video' && retained && retained.taskType !== 'comfyui') {
        showToast(formatVideoRecoveryHint(t, { task: retained, state: 'delivery_pending', error }), 'error');
        return;
      }
      showToast(t(retained ? '下载尚未完成，原任务已保留，可再次重新下载' : '无法确认原下载任务，请前往节点继续保存'), 'error');
    });
  }, [retryHistoryDownload, showToast]);
  const handleAbandonDownload = useCallback((entry: OutputHistoryEntry) => {
    void abandonHistoryDownload(entry.id).then(() => {
      if (useAppStore.getState().currentProjectId === entry.projectId) showToast(t('已放弃下载'));
    }).catch(() => {
      if (useAppStore.getState().currentProjectId === entry.projectId) showToast(t('无法放弃下载，请确认原任务未在处理中后重试'), 'error');
    });
  }, [abandonHistoryDownload, showToast]);

  const handleClearAll = useCallback(async () => {
    if (clearing || !confirmClearProject || useAppStore.getState().currentProjectId !== confirmClearProject) return;
    setClearing(true);
    try {
      const { readRecycledOutputFiles } = await import('../services/ai/nativeMedia/nativeOutputHistorySync');
      const recycled = await readRecycledOutputFiles(confirmClearProject);
      if (useAppStore.getState().currentProjectId !== confirmClearProject) return;
      if (recycled.size) { showToast(t('请先恢复项目回收站中的原文件'), 'info'); return; }
      await clearAllHistory();
      setConfirmClearProject(null);
      if (useAppStore.getState().currentProjectId === confirmClearProject) showToast(t('已清空全部历史记录'));
    } catch {
      if (useAppStore.getState().currentProjectId === confirmClearProject) showToast(t('删除失败，请重试'), 'error');
    } finally {
      setClearing(false);
    }
  }, [clearing, confirmClearProject, clearAllHistory, showToast]);

  const handleLocateNode = useCallback(
    (entry: OutputHistoryEntry) => {
      const node = getCanvasNodeById(useAppStore.getState().nodes, entry.nodeId);
      if (!node) {
        showToast(t('节点已不存在'), 'error');
        return;
      }
      // Dispatch event for canvas to fit view to node（带一次放大回弹脉冲）
      const focusNode = () => {
        window.dispatchEvent(
          new CustomEvent('canvas-focus-node', {
            detail: { nodeId: entry.nodeId, pulse: true },
          }),
        );
      };
      // 固定面板时不关闭，方便连续查看多条记录对应的节点
      if (historyPinned) {
        focusNode();
        return;
      }
      setHistoryPanelOpen(false);
      setTimeout(focusNode, 300);
    },
    [historyPinned, setHistoryPanelOpen, showToast],
  );

  const handleCopy = useCallback(
    async (entry: OutputHistoryEntry) => {
      try {
        await navigator.clipboard.writeText(entry.output);
        showToast(t('已复制输出内容'));
      } catch {
        showToast(t('复制失败'), 'error');
      }
    },
    [showToast],
  );

  const handleExport = useCallback(async () => {
    try {
      const entries = await getHistoryForExport(historyQuery);
      const data = entries.map((e) => ({
        time: new Date(e.timestamp).toISOString(),
        node: e.nodeLabel,
        type: e.nodeType,
        model: `${e.provider}/${e.model}`,
        status: e.status,
        prompt: e.prompt,
        output: e.output,
        error: e.error,
      }));
      const json = JSON.stringify(data, null, 2);
      const fileName = `ai-output-history-${new Date().toISOString().slice(0, 10)}.json`;
      // Tauri 里 <a download> 不会弹保存对话框，文件悄悄落到「下载」目录，得走原生对话框
      if (isTauriEnv()) {
        const saved = await saveAgentTextOutput(json, fileName, t('导出历史记录'));
        if (!saved) return; // 用户取消
        showToast(t('已导出历史记录到 {name}', { name: saved.fileName }));
        return;
      }
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      a.click();
      URL.revokeObjectURL(url);
      showToast(t('已导出历史记录'));
    } catch {
      showToast(t('导出历史记录失败'), 'error');
    }
  }, [getHistoryForExport, historyQuery, showToast]);

  // 与画布复用同一份节点索引。关闭时不读取节点，拖拽也不会让整栏订阅位置变化。
  const canvasNodes = historyPanelOpen && filteredEntries.length ? useAppStore.getState().nodes : null;
  const nodeExists = (nodeId: string) => !!canvasNodes && !!getCanvasNodeById(canvasNodes, nodeId);

  return (
    <AnimatePresence>
      {historyPanelOpen && (
        <>
          {/* Backdrop — 固定面板时不铺遮罩，画布继续可交互 */}
          {!historyPinned && (
            <motion.div
              data-tauri-drag-region
              className="fixed inset-0 z-[240] bg-black/50 backdrop-blur-sm"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: reduceMotion ? 0 : 0.2 }}
              onClick={() => setHistoryPanelOpen(false)}
            />
          )}

          {/* Bottom Sheet — 固定时缩成右下角小窗（避开底部工具栏），否则保持底部抽屉 */}
          <motion.div
            data-resource-video-boundary
            className={`z-[250] flex flex-col glass-panel ui-dialog-surface shadow-2xl overflow-hidden ${
              historyPinned
                ? 'fixed bottom-14 right-3 w-[360px] max-h-[min(60vh,520px)] border rounded-2xl'
                : 'fixed inset-x-0 bottom-0 mx-auto w-full max-w-[720px] max-h-[75vh] border border-b-0 rounded-t-2xl'
            }`}
            initial={reduceMotion ? false : hiddenPanel}
            animate={{ y: 0, opacity: 1 }}
            exit={reduceMotion ? undefined : hiddenPanel}
            transition={{ duration: reduceMotion ? 0 : historyPinned ? 0.18 : 0.3, ease: EASE }}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Header */}
            <div className={`flex items-center justify-between px-3 py-2 shrink-0 ${collapsed ? '' : 'border-b border-canvas-border'}`}>
              <div className="flex items-center gap-2.5">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="text-canvas-text-secondary">
                  <circle cx="12" cy="12" r="10" />
                  <polyline points="12 6 12 12 16 14" />
                </svg>
                <h2 className="text-sm font-semibold text-canvas-text">{t('输出历史')}</h2>
                <span className="text-[11px] text-canvas-text-muted">{t('共 {count} 条', { count: historyTotalCount })}</span>
              </div>
              <div className="flex items-center gap-1.5">
                {/* 固定面板：跳转节点不再关闭面板 */}
                <label
                  className="flex items-center gap-1.5 cursor-pointer select-none"
                  data-tooltip={historyPinned ? t('取消固定') : t('固定后面板常驻，跳转节点不关闭')}
                >
                  <span className={`text-[11px] transition-colors ${historyPinned ? 'text-indigo-400' : 'text-canvas-text-muted'}`}>
                    {t('固定面板')}
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={historyPinned}
                    aria-label={t('固定面板')}
                    className="ui-switch"
                    onClick={togglePinned}
                  />
                </label>
                {/* 手动收起 / 展开 */}
                <AnimatedButton
                  ref={collapseButtonRef}
                  type="button"
                  className="flex h-8 w-8 items-center justify-center rounded-lg text-canvas-text-muted
                             hover:bg-canvas-hover hover:text-canvas-text transition-colors"
                  aria-label={collapsed ? t('展开面板') : t('收起面板')}
                  aria-expanded={!collapsed}
                  data-tooltip={collapsed ? t('展开') : t('收起')}
                  onClick={() => collapsed ? setCollapsed(false) : collapse()}
                >
                  <Icon icon={collapsed ? 'mdi:chevron-up' : 'mdi:chevron-down'} width="18" aria-hidden="true" />
                </AnimatedButton>
                <PopupCloseButton onClick={() => setHistoryPanelOpen(false)} />
              </div>
            </div>

            {/* 主体：可手动收起，收起后只保留标题栏 */}
            <motion.div
              ref={bodyRef}
              className={`flex min-h-0 flex-col overflow-hidden ${collapsed ? 'pointer-events-none' : ''}`}
              initial={false}
              animate={{ height: collapsed ? 0 : 'auto' }}
              transition={{ duration: reduceMotion ? 0 : 0.24, ease: EASE }}
              aria-hidden={collapsed}
              inert={collapsed}
            >
            {/* Filter tabs + Search */}
            <div className="flex items-center gap-2 px-3 pt-3 pb-3 shrink-0">
              {FILTER_OPTIONS.map(({ key, label }) => (
                <button
                  key={key}
                  type="button"
                  className={`px-3 py-1 rounded-lg text-[11px] font-medium transition-colors shrink-0 ${
                    filter === key
                      ? 'bg-indigo-500/20 text-indigo-400'
                      : 'text-canvas-text-muted hover:text-canvas-text-secondary hover:bg-canvas-hover'
                  }`}
                  onClick={() => {
                    setFilter(key);
                    listRef.current?.scrollTo({ top: 0 });
                  }}
                >
                  {t(label)}
                </button>
              ))}
              {/* 固定小窗里不放搜索框，保持精简 */}
              {!historyPinned && (
              <div className="relative w-[200px] ml-auto">
                <svg
                  className="absolute left-3 top-1/2 -translate-y-1/2 text-canvas-text-muted"
                  width="13"
                  height="13"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                >
                  <circle cx="11" cy="11" r="8" />
                  <line x1="21" y1="21" x2="16.65" y2="16.65" />
                </svg>
                <input
                  ref={searchRef}
                  type="text"
                  value={search}
                  onChange={(e) => {
                    setSearch(e.target.value);
                    listRef.current?.scrollTo({ top: 0 });
                  }}
                  placeholder={t('搜索提示词、输出内容或模型...')}
                  className="w-full pl-8 pr-3 py-1.5 rounded-lg bg-canvas-bg border border-canvas-border
                             text-[12px] text-canvas-text placeholder:text-canvas-text-muted
                             focus:outline-none focus:border-indigo-500/50 transition-colors"
                />
                {search && (
                  <button
                    type="button"
                    className="absolute right-2 top-1/2 -translate-y-1/2 w-5 h-5 rounded flex items-center justify-center text-canvas-text-muted hover:text-canvas-text"
                    onClick={() => {
                      setSearch('');
                      listRef.current?.scrollTo({ top: 0 });
                    }}
                  >
                    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                      <line x1="18" y1="6" x2="6" y2="18" />
                      <line x1="6" y1="6" x2="18" y2="18" />
                    </svg>
                  </button>
                )}
              </div>
              )}
            </div>

            {/* Entry list */}
            <div ref={listRef} className="flex-1 overflow-y-auto px-3 pb-3">
              {unlistedVideos.map(([id, file]) => (
                <div key={id} className="mb-2 flex items-center gap-2 rounded-lg border border-canvas-border p-2">
                  <span className="min-w-0 flex-1 truncate text-xs text-canvas-text-secondary" title={file.relativePath}>{file.relativePath}</span>
                  <button type="button" className="ui-btn ui-btn--sm" onClick={() => { void restoreFile(id); }}>{t('恢复原文件')}</button>
                </div>
              ))}
              {filteredEntries.length === 0 && !unlistedVideos.length ? (
                <div className="flex flex-col items-center justify-center py-8 text-canvas-text-muted">
                  <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" className="mb-3 opacity-40">
                    <circle cx="12" cy="12" r="10" />
                    <line x1="12" y1="8" x2="12" y2="12" />
                    <line x1="12" y1="16" x2="12.01" y2="16" />
                  </svg>
                  <p className="text-[12px]">
                    {historyLoading
                      ? t('正在加载历史记录...')
                      : historyTotalCount === 0
                        ? t('暂无生成记录，开始第一次生成后会自动记录')
                        : t('没有匹配的记录')}
                  </p>
                </div>
              ) : (
                <div className="space-y-2">
                  {filteredEntries.map((entry) => {
                    const pending = isUnresolvedHistoryDownload(entry);
                    const recovery = pending ? recoveryTasks.find((task) => sameHistoryMediaTask(entry.recoveryTask, task)) : undefined;
                    const videoRecoveryHint = pending && entry.nodeType === 'ai-video' && entry.provider !== 'comfyui' && recovery?.taskType !== 'comfyui'
                      ? recovery ? formatVideoRecoveryHint(t, { diagnostic: recovery.mediaFailureDiagnostic, state: 'delivery_pending' })
                        : t('无法确认原下载任务，请前往节点继续保存')
                      : undefined;
                    // 固定小窗里用精简行：点击整行定位节点
                    if (historyPinned) {
                      return (
                        <CompactHistoryRow
                          key={entry.id}
                          entry={entry}
                          exists={nodeExists(entry.nodeId)}
                          onLocate={handleLocateNode}
                          onDelete={handleDeleteEntry}
                          onRestoreFile={recycledFiles.has(entry.id) ? () => { void restoreFile(entry.id); } : undefined}
                          videoExpanded={videoPreview.expandedId === entry.id}
                          onVideoExpandedChange={(expanded) => videoPreview.setExpanded(expanded ? entry.id : null)}
                          recoveryBusy={historyDownloadBusyIds.includes(entry.id)} recoveryAvailable={!!recovery} videoRecoveryHint={videoRecoveryHint}
                          onRetry={handleRetryDownload} onAbandon={handleAbandonDownload}
                        />
                      );
                    }
                    const isExpanded = expandedIds.has(entry.id);
                    const exists = nodeExists(entry.nodeId);
                    const isText = entry.nodeType === 'ai-text';
                    const isImage = entry.nodeType === 'ai-image';
                    const isError = entry.status === 'error' && !pending;
                    const typeCfg = NODE_TYPE_CONFIG[entry.nodeType];

                    return (
                      <motion.div
                        key={entry.id}
                        initial={reduceMotion ? false : { opacity: 0, y: 8 }}
                        animate={{ opacity: 1, y: 0 }}
                        transition={{ duration: 0.2 }}
                        className={`rounded-lg border bg-canvas-surface/60 transition-colors ${
                          isError
                            ? 'border-red-500/20'
                            : 'border-canvas-border hover:border-canvas-border/80'
                        }`}
                      >
                        {/* Top: meta row */}
                        <div className="flex items-center gap-2 px-3.5 pt-3 pb-1.5">
                          {/* Type badge */}
                          <span
                            className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold ${
                              typeCfg ? `${typeCfg.color} ${typeCfg.bg}` : 'text-canvas-text-muted bg-canvas-hover'
                            }`}
                          >
                            <Icon icon={typeCfg?.icon || 'mdi:help-circle-outline'} width="12" height="12" />
                          </span>

                          {/* Model */}
                          <span className="min-w-0 truncate text-[10px] text-canvas-text-muted bg-canvas-hover px-1.5 py-0.5 rounded">
                            {entry.provider}/{entry.model}
                          </span>

                          {/* Status */}
                          {recycledFiles.has(entry.id) ? <button type="button" className="ui-btn ui-btn--sm"
                            onClick={() => { void restoreFile(entry.id); }}>{t('恢复原文件')}</button>
                            : pending ? <span className="ui-badge ui-badge--warning">{t('生成已完成，待下载')}</span>
                            : entry.status === 'abandoned' ? <span className="ui-badge">{t('已放弃下载')}</span> : <span
                            className={`text-[10px] font-medium ${
                              isError ? 'text-red-400' : 'text-green-400'
                            }`}
                          >
                            {isError ? t('❌ 失败') : t('✅ 成功')}
                          </span>}

                          <div className="flex-1" />

                          {/* Node link */}
                          <button
                            type="button"
                            disabled={!exists}
                            onClick={() => handleLocateNode(entry)}
                            className={`text-[10px] transition-colors ${
                              exists
                                ? 'text-indigo-400 hover:text-indigo-300 cursor-pointer'
                                : 'text-canvas-text-muted line-through cursor-default'
                            }`}
                          >
                            {exists ? `#${entry.nodeLabel}` : t('节点已删除')}
                          </button>

                          {/* Time */}
                          <span className="text-[10px] text-canvas-text-muted tabular-nums">
                            {formatRelativeTime(entry.timestamp)}
                          </span>
                        </div>

                        {/* Prompt */}
                        <div className="px-3.5 pb-1.5">
                          <button
                            type="button"
                            className="w-full text-left text-[11px] text-canvas-text-secondary leading-relaxed hover:text-canvas-text transition-colors"
                            onClick={() => toggleExpand(entry.id)}
                          >
                            <span className="text-canvas-text-muted">{t('提示词：')}</span>
                            {isExpanded ? entry.prompt : truncate(entry.prompt, 80)}
                          </button>
                        </div>

                        {/* Output preview */}
                        {entry.status === 'success' && (
                          <div className="px-3.5 pb-2">
                            {isText ? (
                              <div className="rounded-lg bg-canvas-bg/60 px-3 py-2 max-h-24 overflow-y-auto text-[11px] text-canvas-text-secondary leading-relaxed">
                                <span>{truncate(entry.output, 150)}</span>
                              </div>
                            ) : (
                              <div className={`rounded-lg bg-canvas-bg/60 p-2 ${isImage && entry.mediaUrl ? 'flex items-start gap-2.5' : 'space-y-1.5'}`}>
                                {/* Image thumbnail — local file first, online URL fallback */}
                                {entry.nodeType === 'ai-video' && (entry.mediaUrl || entry.filePath) && (
                                  <ResourceVideoPreview src={entry.mediaUrl} filePath={entry.filePath} name={entry.nodeLabel}
                                    historyRecord={entry} projectId={entry.projectId}
                                    expanded={videoPreview.expandedId === entry.id}
                                    onExpandedChange={(expanded) => videoPreview.setExpanded(expanded ? entry.id : null)} />
                                )}
                                {isImage && (entry.mediaUrl || entry.filePath) && (
                                  <HistoryThumbnail
                                    mediaUrl={entry.mediaUrl}
                                    filePath={entry.filePath}
                                  />
                                )}
                                <div className="min-w-0 space-y-1">
                                  {/* Online URL */}
                                  {entry.mediaUrl && (
                                    <div className="flex items-center gap-1.5">
                                      <span className="text-[10px] text-canvas-text-muted shrink-0">{t('线上：')}</span>
                                      <span className="text-[10px] text-canvas-text-secondary truncate">{entry.mediaUrl}</span>
                                      <button
                                        type="button"
                                        className="shrink-0 w-4 h-4 rounded text-canvas-text-muted hover:text-canvas-text hover:bg-canvas-hover flex items-center justify-center transition-colors"
                                        onClick={() => {
                                          navigator.clipboard.writeText(entry.mediaUrl!).then(
                                            () => showToast(t('已复制线上地址')),
                                            () => showToast(t('复制失败'), 'error'),
                                          );
                                        }}
                                      >
                                        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                                          <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                                          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                                        </svg>
                                      </button>
                                    </div>
                                  )}
                                  {/* Local file path */}
                                  {entry.filePath && (
                                    <div className="flex items-center gap-1.5">
                                      <span className="text-[10px] text-canvas-text-muted shrink-0">{t('本地：')}</span>
                                      <span className="text-[10px] text-canvas-text-secondary truncate font-mono">{entry.filePath}</span>
                                      <button
                                        type="button"
                                        className="shrink-0 w-4 h-4 rounded text-canvas-text-muted hover:text-canvas-text hover:bg-canvas-hover flex items-center justify-center transition-colors"
                                        onClick={() => {
                                          navigator.clipboard.writeText(entry.filePath!).then(
                                            () => showToast(t('已复制本地路径')),
                                            () => showToast(t('复制失败'), 'error'),
                                          );
                                        }}
                                      >
                                        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                                          <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                                          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                                        </svg>
                                      </button>
                                    </div>
                                  )}
                                  {/* Fallback: output text */}
                                  {!entry.mediaUrl && !entry.filePath && (
                                    <span className="text-[10px] text-canvas-text-muted">
                                      {entry.output || t('无预览')}
                                    </span>
                                  )}
                                  {/* Params */}
                                  {entry.params && (
                                    <span className="text-[10px] text-canvas-text-muted">
                                      {String(entry.params.imageSize || '')} {String(entry.params.aspectRatio || '')}
                                    </span>
                                  )}
                                </div>
                              </div>
                            )}
                          </div>
                        )}

                        {/* Error message */}
                        {(isError || pending) && (videoRecoveryHint || entry.error) && (
                          <div className="px-3.5 pb-2">
                            <div className={`ui-alert ${pending ? 'ui-alert--warning' : 'ui-alert--danger'} text-xs`}>
                              {videoRecoveryHint || entry.error}
                            </div>
                            {pending && !videoRecoveryHint && !recovery && <p className="ui-hint mt-1">{t('无法确认原下载任务，请前往节点继续保存')}</p>}
                          </div>
                        )}

                        {/* Actions */}
                        <div className="flex flex-wrap items-center gap-1 px-3.5 pb-3">
                          {pending && <HistoryDownloadActions entry={entry} busy={historyDownloadBusyIds.includes(entry.id)} exists={exists}
                            available={!!recovery} onRetry={handleRetryDownload} onAbandon={handleAbandonDownload} />}
                          {!isError && isText && (
                            <AnimatedButton
                              className="text-[10px] px-2 py-1 rounded-md text-canvas-text-muted hover:text-canvas-text hover:bg-canvas-hover transition-colors"
                              onClick={() => handleCopy(entry)}
                            >
                              {t('复制输出')}
                            </AnimatedButton>
                          )}
                          {!isError && (
                            <AnimatedButton
                              className="text-[10px] px-2 py-1 rounded-md text-canvas-text-muted hover:text-canvas-text hover:bg-canvas-hover transition-colors"
                              onClick={() => handleLocateNode(entry)}
                            >
                              {t('查看节点')}
                            </AnimatedButton>
                          )}
                          <div className="flex-1" />
                          {!recycledFiles.has(entry.id) && (!pending || !entry.recoveryTask) && <AnimatedButton
                            className="text-[10px] px-2 py-1 rounded-md text-canvas-text-muted hover:text-red-400 hover:bg-red-500/10 transition-colors"
                            onClick={() => handleDeleteEntry(entry)}
                          >
                            {t('删除')}
                          </AnimatedButton>}
                        </div>
                      </motion.div>
                    );
                  })}
                  {historyHasMore && (
                    <div ref={sentinelRef} className="h-1 w-full" aria-hidden="true" />
                  )}
                </div>
              )}
            </div>

            {/* Footer — 固定小窗不放清空/导出 */}
            {!historyPinned && historyTotalCount > 0 && (
              <div className="flex items-center justify-between px-3 py-3 border-t border-canvas-border shrink-0 bg-canvas-surface/80">
                {currentProjectId && confirmClearProject === currentProjectId ? (
                  <div className="flex items-center gap-2">
                    <span className="text-[11px] text-canvas-text-secondary">{t('确认清空全部历史？')}</span>
                    <AnimatedButton
                      className="text-[11px] px-2.5 py-1 rounded-md bg-red-500/20 text-red-400 hover:bg-red-500/30 transition-colors"
                      disabled={clearing}
                      onClick={handleClearAll}
                    >
                      {t('确认清空')}
                    </AnimatedButton>
                    <AnimatedButton
                      className="text-[11px] px-2.5 py-1 rounded-md text-canvas-text-muted hover:text-canvas-text hover:bg-canvas-hover transition-colors"
                      disabled={clearing}
                      onClick={() => setConfirmClearProject(null)}
                    >
                      {t('取消')}
                    </AnimatedButton>
                  </div>
                ) : (
                  <AnimatedButton
                    className="text-[11px] px-2.5 py-1 rounded-md text-canvas-text-muted hover:text-red-400 hover:bg-red-500/10 transition-colors"
                    disabled={clearing}
                    onClick={() => setConfirmClearProject(currentProjectId)}
                  >
                    {t('清空全部历史')}
                  </AnimatedButton>
                )}
                <AnimatedButton
                  className="text-[11px] px-2.5 py-1 rounded-md text-indigo-400 hover:text-indigo-300 hover:bg-indigo-500/10 transition-colors"
                  onClick={handleExport}
                  disabled={filteredEntries.length === 0}
                >
                  {t('导出 JSON')}
                </AnimatedButton>
              </div>
            )}
            </motion.div>
          </motion.div>
        </>
      )}
    </AnimatePresence>
  );
}
