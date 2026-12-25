/** 只读项目包比较；不挂载画布节点、插件或生成控件。 */
import { useEffect, useEffectEvent, useId, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { Upload } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { closePreparedProjectImport, prepareDroppedProjectImport, projectImportMediaPreview, type PreparedProjectImport, type ProjectImportPreview } from '../../services/projectTransfer/projectImportService';
import type { ProjectMergeChange, ProjectMergeSide } from '../../services/projectTransfer/projectTransferTypes';
import { resolveProjectMergeV2 } from '../../services/projectTransfer/projectMergeV2Service';
import { readProjectArchiveV4Files } from '../../services/projectTransfer/projectArchiveV4';
import { assertSelectedOutputHistoryFiles } from '../../services/projectTransfer/projectOutputHistoryArchive';
import { NATIVE_EDITOR_CHOICE_KEY } from '../../services/videoEditorArchive';
import { NativeUpdateDataLossConfirmationError, type NativeUpdateDropKind, type NativeUpdateDropWarning } from '../../services/nativeProjectUpdatePreservation';
import { NativeProjectImportPausedError } from '../../services/projectTransfer/nativeProjectImportTransfer';
import type { NovelWriterDeliveryReview } from '../../services/projectTransfer/novelWriterDelivery';
import { beginNovelWriterProjectSync, getNovelWriterProjectLineage, linkNovelWriterProject } from '../../services/projectTransfer/novelWriterProjectLink';
import type { ProjectExchangeValue } from '../../types/projectExchange';
import { isExternalDropCaptured, setExternalDropCaptured } from '../../utils/dropCapture';
import { nativeDropClientPosition } from '../../utils/nativeDropPosition';
import { extractSafeProjectErrorReason } from '../../utils/projectCreateError';
import { projectStorePickDirectory } from '../../services/projectStore/client';
import type { PickedCandidate } from '../../services/projectStore/types';
import ModalOverlay from '../shared/ModalOverlay';
import PopupCloseButton from '../shared/PopupCloseButton';
import Select from '../shared/Select';
import { useT } from '../../i18n';

const labels: Record<ProjectMergeChange['kind'], string> = { project: '项目与分集', node: '画布节点', edge: '连线', group: '分组',
  character: '人物', scene: '场景', prop: '道具', referenceImage: '参考图', voiceClip: '声音', action: '动作', actionMedia: '动作素材',
  shot: '镜头行', file: '素材文件', imageMetadata: '图片信息' };
const dropKindLabels: Record<NativeUpdateDropKind, string> = {
  'list-item-removed': '列表项移除',
  'list-replaced': '列表结构变更',
  'object-replaced': '对象结构变更',
  'field-removed': '字段移除',
  'settings-removed': '项目设置移除',
};
// 更新当前作品会启用全屏加载遮罩，进度和取消入口需要留在遮罩之上。
const ACTIVE_UPDATE_Z_INDEX = 10_000;

function Value({ value, media }: { value: ProjectExchangeValue | undefined; media?: { url: string; kind: string } | null }) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const text = value === undefined ? t('（不存在 / 已删除）') : typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return <div className="space-y-2">
    {media?.kind === 'image' && <img src={media.url} alt={t('素材预览')} loading="lazy" decoding="async" className="max-h-40 w-full rounded bg-canvas-bg object-contain" />}
    {media?.kind === 'video' && <video src={media.url} controls preload="none" className="max-h-40 w-full rounded bg-canvas-bg" />}
    {media?.kind === 'audio' && <audio src={media.url} controls preload="none" className="w-full" />}
    <pre className="max-h-48 select-text overflow-auto whitespace-pre-wrap break-all rounded border border-canvas-border bg-canvas-bg p-2 text-xs leading-5 text-canvas-text">{expanded ? text : text.slice(0, 8000)}</pre>
    {text.length > 8000 && <button type="button" className="ui-btn ui-btn--sm ui-btn--ghost" onClick={() => setExpanded(!expanded)}>{t(expanded ? '收起全文' : '显示全文')}</button>}
  </div>;
}
type ProjectImportDialogProps =
  | { onClose: () => void; onImported: () => void; initialArchivePath?: string; reviewedDelivery?: never }
  | { onClose?: never; onImported?: never; initialArchivePath?: never; reviewedDelivery: NovelWriterDeliveryReview };

function novelWriterArchiveLineage(session: PreparedProjectImport | null): string | undefined {
  const source = session?.manifest.formatVersion === 4 ? session.nativeSource : null;
  if (source?.manifest?.projectKind !== 'series') return;
  const { rootProjectId, lineageId } = source.snapshot;
  const suffix = /^series-([A-Za-z0-9][A-Za-z0-9_-]{0,63})$/.exec(rootProjectId)?.[1];
  if (!suffix || lineageId !== `lineage-${suffix}`) return;
  const { packageId, exportedAt } = source.manifest;
  const { revisionId } = source.payload.exchange.head;
  // NovelWriter stamps the validated head (historically the slug). AI Canvas uses a UUID even for a re-export of this lineage.
  if (packageId === `pkg-${revisionId}-${exportedAt}` || packageId === `pkg-${suffix}-${exportedAt}`) return lineageId;
}

export default function ProjectImportDialog({ onClose, onImported, initialArchivePath, reviewedDelivery }: ProjectImportDialogProps) {
  const t = useT(), projects = useAppStore((state) => state.projects);
  const isDesktop = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
  const title = t(reviewedDelivery ? '核对 NovelWriter 同步' : '导入与更新项目');
  const prepare = useAppStore((state) => state.prepareProjectImport), compare = useAppStore((state) => state.previewProjectImport);
  const apply = useAppStore((state) => state.importProject);
  const [session, setSession] = useState<PreparedProjectImport | null>(reviewedDelivery?.session ?? null);
  const sessionRef = useRef<PreparedProjectImport | null>(reviewedDelivery?.session ?? null);
  const initialArchiveLoaded = useRef(false);
  const [targetParent, setTargetParent] = useState<PickedCandidate | null>(null);
  const [targetParentError, setTargetParentError] = useState('');
  const showDropZone = !reviewedDelivery && !session;
  const dropZoneRef = useRef<HTMLButtonElement>(null);
  const dropHintId = useId();
  const [dragOver, setDragOver] = useState(false);
  const [dropUnavailable, setDropUnavailable] = useState(false);
  const choosingFile = useRef(false);
  const pendingCleanup = useRef(new Set<PreparedProjectImport>());
  const [mode, setMode] = useState<'new' | 'update'>(reviewedDelivery ? 'update' : 'new'), [targetId, setTargetId] = useState(reviewedDelivery?.targetId ?? '');
  const [preview, setPreview] = useState<ProjectImportPreview | null>(reviewedDelivery?.preview ?? null), [choices, setChoices] = useState<Record<string, ProjectMergeSide>>({});
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [appendChat, setAppendChat] = useState(false), [appendMemories, setAppendMemories] = useState(false);
  const [pendingDropWarnings, setPendingDropWarnings] = useState<readonly NativeUpdateDropWarning[]>([]);
  const [applying, setApplying] = useState(false);
  const transfer = useRef<{ id?: string; controller: AbortController } | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [transferStatus, setTransferStatus] = useState<'idle' | 'transfer' | 'backup' | 'cancelling'>('idle');
  const [cancelNotice, setCancelNotice] = useState('');
  const [independent, setIndependent] = useState(false), [conflictsOnly, setConflictsOnly] = useState(!reviewedDelivery), [query, setQuery] = useState(''), [page, setPage] = useState(0);
  const candidates = projects.filter((project) => !project.parentId && 'nativeView' in project);
  const nativeUpdateMode = mode === 'update';
  useEffect(() => {
    let active = true, unlisten: (() => void) | undefined;
    void listen<{ taskId: string; transferredBytes: number; totalBytes: number }>('file-transfer-progress', (event) => {
      if (active && event.payload.taskId === transfer.current?.id && event.payload.totalBytes > 0) setProgress(Math.min(100, Math.round(event.payload.transferredBytes * 100 / event.payload.totalBytes)));
    }).then((stop) => { if (active) unlisten = stop; else stop(); }).catch(() => undefined);
    return () => { active = false; unlisten?.(); };
  }, []);
  const filtered = useMemo(() => preview?.plan.changes.filter((change) => (!conflictsOnly || change.conflict)
    && `${change.label} ${change.field} ${labels[change.kind]}`.toLowerCase().includes(query.toLowerCase())) ?? [], [preview, conflictsOnly, query]);
  const conflicts = preview?.plan.changes.filter((change) => change.conflict) ?? [];
  const lineage = reviewedDelivery ? session?.nativeSource?.snapshot.lineageId
    : mode === 'new' && independent ? undefined : novelWriterArchiveLineage(session);
  const deliveryAlreadyApplied = !!reviewedDelivery && !!preview?.plan.alreadyApplied;
  const associateExisting = !reviewedDelivery && !!lineage && mode === 'update' && !!preview?.nativeUpdate && preview.plan.alreadyApplied;
  const editorChoiceRequired = !!preview?.nativeUpdate?.editorChoiceRequired;
  const unresolved = conflicts.filter((change) => !choices[change.id]).length
    + (editorChoiceRequired && !choices[NATIVE_EDITOR_CHOICE_KEY] ? 1 : 0);
  const dependencyError = useMemo(() => {
    if (!preview || unresolved || preview.plan.alreadyApplied) return '';
    try {
      const { source, plan, pendingOutputs } = preview.nativeUpdate;
      const selected = resolveProjectMergeV2(plan, choices);
      if (pendingOutputs.length) assertSelectedOutputHistoryFiles(source, pendingOutputs, readProjectArchiveV4Files(selected), selected.media);
      return '';
    } catch (cause) { return cause instanceof Error ? cause.message : t('合并依赖不完整'); }
  }, [preview, choices, unresolved, t]);
  const cleanupSession = async (prepared: PreparedProjectImport) => {
    pendingCleanup.current.add(prepared);
    await closePreparedProjectImport(prepared);
    pendingCleanup.current.delete(prepared);
  };
  const retryCleanup = async () => {
    for (const prepared of [...pendingCleanup.current]) await cleanupSession(prepared);
  };
  const close = async () => {
    if (busy || choosingFile.current) return;
    setBusy(true);
    try {
      await retryCleanup();
      if (sessionRef.current) await cleanupSession(sessionRef.current);
      setPendingDropWarnings([]);
      sessionRef.current = null;
      if (reviewedDelivery) reviewedDelivery.finish('cancelled'); else onClose?.();
    }
    catch (cause) { setError(cause instanceof Error ? cause.message : t('清理暂存素材失败，请重试')); setBusy(false); }
  };
  const chooseFile = async (prepareArchive = prepare) => {
    if (busy || choosingFile.current) return;
    choosingFile.current = true;
    setBusy(true); setError(''); setCancelNotice(''); setPendingDropWarnings([]);
    let next: PreparedProjectImport | null = null;
    try {
      await retryCleanup();
      next = await prepareArchive(); if (!next) return;
      if (sessionRef.current) await cleanupSession(sessionRef.current);
      sessionRef.current = next; setSession(next); setPreview(null); setChoices({}); setIndependent(false);
      setTargetParentError('');
      setMode('new');
      next = null;
    } catch (cause) {
      if (next) await cleanupSession(next).catch(() => undefined);
      setError(pendingCleanup.current.size ? t('清理暂存素材失败，请重试关闭或重新选择项目包') : cause instanceof Error ? cause.message : t('读取项目包失败'));
    } finally {
      choosingFile.current = false;
      setBusy(false);
    }
  };
  const preloadInitialArchive = useEffectEvent((archivePath: string) => {
    void chooseFile(() => prepareDroppedProjectImport(archivePath));
  });
  useEffect(() => {
    if (!initialArchivePath || reviewedDelivery || initialArchiveLoaded.current || sessionRef.current) return;
    initialArchiveLoaded.current = true;
    preloadInitialArchive(initialArchivePath);
  }, [initialArchivePath, reviewedDelivery]);
  const acceptDrop = useEffectEvent((paths: string[]) => {
    if (busy || choosingFile.current || sessionRef.current) return;
    const [path] = paths;
    if (paths.length !== 1 || !path || !/\.aicanvas$/i.test(path)) {
      setError(t('请拖入一个 .aicanvas 项目包。'));
      return;
    }
    void chooseFile(() => prepareDroppedProjectImport(path));
  });
  useEffect(() => {
    if (!showDropZone || typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    const previouslyCaptured = isExternalDropCaptured();
    setExternalDropCaptured(true);
    void import('@tauri-apps/api/webview').then(async ({ getCurrentWebview }) => {
      if (!active) return;
      const stop = await getCurrentWebview().onDragDropEvent(({ payload }) => {
        if (!active) return;
        if (payload.type === 'leave') {
          setDragOver(false);
          return;
        }
        const { x, y } = nativeDropClientPosition(payload.position);
        const button = dropZoneRef.current;
        const inside = !!button && !button.disabled && button.contains(document.elementFromPoint(x, y));
        setDragOver(inside && payload.type !== 'drop');
        if (inside && payload.type === 'drop') acceptDrop(payload.paths);
      });
      if (active) unlisten = stop;
      else stop();
    }).catch(() => {
      if (active) setDropUnavailable(true);
    });
    return () => {
      active = false;
      unlisten?.();
      setExternalDropCaptured(previouslyCaptured);
    };
  }, [showDropZone]);
  const runCompare = async () => {
    if (!session || !targetId) return; setBusy(true); setError(''); setCancelNotice(''); setPendingDropWarnings([]); setPreview(null); setChoices({});
    try {
      reviewedDelivery?.assertTarget();
      reviewedDelivery?.assertReady();
      const result = await compare(session, targetId);
      reviewedDelivery?.assertTarget(result);
      setPreview(result); setPage(0);
    }
    catch (cause) { setError(cause instanceof Error ? cause.message : t('对比失败')); } finally { setBusy(false); }
  };
  const runApply = async (confirmedDropIds?: readonly string[]) => {
    if (!session) return; setBusy(true); setError(''); setCancelNotice('');
    setTargetParentError('');
    if (!confirmedDropIds?.length) setPendingDropWarnings([]);
    setApplying(true);
    const controller = new AbortController(); setTransferStatus('idle'); setProgress(null);
    let finishSync: (() => void) | undefined;
    try {
      await retryCleanup();
      const update = lineage && mode === 'update' ? preview?.nativeUpdate : undefined;
      const targetProjectId = update?.expected.aggregate.project.id;
      if (reviewedDelivery && !lineage) throw new Error(t('请选择 NovelWriter 导出的 v4 项目包。'));
      if (lineage && mode === 'update' && (!update || !preview || preview.sessionId !== session.id
        || preview.targetId !== targetId || update.source.snapshot.lineageId !== lineage)) {
        throw new Error(t('预览后项目内容已变化，请重新对比'));
      }
      if (targetProjectId) {
        const linked = getNovelWriterProjectLineage(targetProjectId);
        if (linked && linked !== lineage) throw new Error(t('这个项目已关联另一个 NovelWriter 作品。'));
      }
      if (lineage && !reviewedDelivery && useAppStore.getState().projects.some((project) =>
        !project.parentId && project.id !== targetProjectId && getNovelWriterProjectLineage(project.id) === lineage)) {
        throw new Error(t('该 NovelWriter 作品已关联其他项目。请更新已关联的项目，或作为独立副本导入。'));
      }
      reviewedDelivery?.assertTarget(preview);
      reviewedDelivery?.assertReady();
      let id: string | undefined;
      if ((associateExisting || deliveryAlreadyApplied) && targetProjectId) {
        // 已接收的版本只建立关系。重新对比确保关联的仍是这个原生项目。
        const latest = await compare(session, targetId);
        const latestUpdate = latest.nativeUpdate;
        if (!latest.plan.alreadyApplied || latest.sessionId !== session.id || latest.targetId !== targetId || !latestUpdate
          || latestUpdate.expected.aggregate.project.id !== targetProjectId || latestUpdate.source.snapshot.lineageId !== lineage) {
          setPreview(latest); setChoices({});
          throw new Error(t('预览后项目内容已变化，请重新对比'));
        }
        reviewedDelivery?.assertTarget(latest);
        id = targetProjectId;
      } else {
        if (targetProjectId) finishSync = beginNovelWriterProjectSync(targetProjectId);
        id = await apply(session, mode === 'update' ? preview : null, choices, {
          appendChat: !nativeUpdateMode && appendChat, appendMemories: !nativeUpdateMode && appendMemories,
          independent: mode === 'new' && independent,
          ...(mode === 'new' && targetParent ? { targetParentCandidate: { candidateId: targetParent.candidateId } } : {}),
          confirmedDropIds,
          signal: controller.signal,
          onTransfer: (id) => {
            if (controller.signal.aborted) return;
            transfer.current = { id, controller };
            setTransferStatus('transfer'); setProgress(0);
          },
          onNativeProgress: (event) => {
            if (controller.signal.aborted) return;
            switch (event.phase) {
              case 'copy':
                transfer.current = { controller };
                setTransferStatus('transfer'); setProgress(event.percent);
                break;
              case 'publish':
                transfer.current = { id: event.taskId, controller };
                setTransferStatus('transfer'); setProgress(0);
                break;
              default:
                transfer.current = null;
                setTransferStatus(event.phase); setProgress(null);
            }
          },
        });
      }
      if (!id || targetProjectId && id !== targetProjectId) throw new Error(t('项目导入未完成'));
      if (lineage && !reviewedDelivery) {
        if (!linkNovelWriterProject(id, lineage)) {
          useAppStore.getState().showToast(t(associateExisting ? '无法保存 NovelWriter 关联。' : '项目已导入，但无法保存 NovelWriter 关联。'), 'info');
        } else if (associateExisting) {
          useAppStore.getState().showToast(t('已关联 NovelWriter'));
        }
      }
      finishSync?.();
      finishSync = undefined;
      // 数据库已提交；暂存清理失败不能误报为项目导入失败。
      await closePreparedProjectImport(session).catch(() => useAppStore.getState().showToast('项目已导入，暂存目录清理失败，可在存储健康中检查', 'info'));
      setPendingDropWarnings([]);
      sessionRef.current = null;
      if (reviewedDelivery) reviewedDelivery.finish(deliveryAlreadyApplied ? 'noChanges' : 'applied'); else onImported?.();
    } catch (cause) {
      if (cause instanceof NativeUpdateDataLossConfirmationError) {
        setPendingDropWarnings(cause.warnings);
      } else if (cause instanceof NativeProjectImportPausedError) {
        setPendingDropWarnings([]);
        setCancelNotice(t('已取消导入，原操作 {id} 已保留，可继续原操作', { id: cause.operationId }));
      } else if (cause instanceof DOMException && cause.name === 'AbortError' && controller.signal.aborted) {
        setPendingDropWarnings([]);
        setCancelNotice(t('已取消导入'));
      } else {
        setPendingDropWarnings([]);
        setError(cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : t('导入失败'));
      }
    } finally {
      finishSync?.();
      transfer.current = null;
      setTransferStatus('idle');
      setApplying(false);
      setBusy(false);
    }
  };
  return <ModalOverlay isOpen onClose={() => void close()} ariaLabel={title}
    zIndex={applying && mode === 'update' && preview?.nativeUpdate ? ACTIVE_UPDATE_Z_INDEX : reviewedDelivery ? 360 : 350} closeOnBackdrop={!busy}
    className="ui-dialog-surface flex max-h-[calc(100dvh-24px)] w-[min(1000px,calc(100vw-24px))] flex-col text-canvas-text">
    <header className="flex items-center justify-between border-b border-canvas-border p-3">
      <h2 className="text-sm font-semibold">{title}</h2><PopupCloseButton onClick={() => void close()} disabled={busy} />
    </header>
    <div className="min-h-0 space-y-3 overflow-y-auto p-3" aria-busy={busy}>
      {showDropZone && <button ref={dropZoneRef} type="button" disabled={busy}
        className={`ui-dropzone w-full disabled:opacity-60${dragOver && !busy ? ' is-dragover' : ''}`}
        aria-label={t('选择项目包')} aria-describedby={dropHintId} onClick={() => void chooseFile()}
        onDragOver={(event) => event.preventDefault()} onDrop={(event) => event.preventDefault()}>
        <span className="ui-dropzone__title">{t(dropUnavailable ? '选择项目包' : '把项目包拖到这里')}</span>
        <span className="ui-dropzone__icon" aria-hidden="true"><Upload size={22} /></span>
        <span id={dropHintId} className="ui-dropzone__hint">{t(dropUnavailable ? '拖放接收不可用，请点击选择项目包' : '支持 .aicanvas 项目包，点击这里也可以选择。')}</span>
      </button>}
      {session && <>
        <div className="flex flex-wrap items-center gap-3">
          {!reviewedDelivery && <button type="button" className="ui-btn ui-btn--secondary" disabled={busy} onClick={() => void chooseFile()}>{t('重新选择项目包')}</button>}
          <span className="min-w-0 break-all text-xs text-canvas-text-secondary">{session.manifest.projectName} · {session.manifest.episodeCount ?? 0} {t('个分集')} · {session.assets.length} {t('个素材')} · v{session.manifest.formatVersion}</span>
        </div>
        {!reviewedDelivery && <fieldset disabled={busy} className="flex flex-wrap gap-3 text-sm"><legend className="sr-only">{t('导入方式')}</legend>
          <label className="flex items-center gap-2"><input type="radio" name="project-import-mode" checked={mode === 'new'} onChange={() => { setMode('new'); setPreview(null); setPendingDropWarnings([]); }} />{t('导入为新项目')}</label>
          <label className="flex items-center gap-2"><input type="radio" name="project-import-mode" checked={mode === 'update'} onChange={() => { setMode('update'); setPendingDropWarnings([]); }} />{t('更新已有项目')}</label>
        </fieldset>}
        {mode === 'update' && <p className="text-xs text-canvas-text-secondary">{t('更新前会核对共同来源并保存恢复点；素材、分集和剪辑工程的冲突需要明确选择。')}</p>}
        {mode === 'new' && <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={independent} disabled={busy} onChange={(event) => setIndependent(event.target.checked)} />{t('作为独立副本，开始新的协作来源')}</label>}
        {mode === 'new' && isDesktop && !reviewedDelivery && (
          <div className="space-y-1.5 rounded-md border border-canvas-border bg-canvas-bg/50 px-2.5 py-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <span className="shrink-0 text-canvas-text-muted">{t('存放位置')}</span>
              <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-canvas-text-secondary" title={targetParent?.path}>
                {targetParent ? targetParent.path : t('默认保存根目录')}
              </span>
              <button
                type="button"
                disabled={busy}
                className="ui-btn ui-btn--secondary ui-btn--sm shrink-0"
                onClick={async () => {
                  try {
                    const picked = await projectStorePickDirectory(t('选择导入存放目录'));
                    if (!picked) return;
                    setTargetParent(picked);
                    setTargetParentError('');
                  } catch (cause) {
                    setTargetParentError(extractSafeProjectErrorReason(cause) ?? t('选择存放目录失败'));
                  }
                }}
              >
                {t('选择目录')}
              </button>
              {targetParent && (
                <button
                  type="button"
                  disabled={busy}
                  className="ui-btn ui-btn--ghost ui-btn--sm shrink-0"
                  onClick={() => {
                    setTargetParent(null);
                    setTargetParentError('');
                  }}
                >
                  {t('恢复默认')}
                </button>
              )}
            </div>
            {targetParentError && <p role="alert" className="ui-error">{targetParentError}</p>}
          </div>
        )}
        {mode === 'update' && <div className="flex flex-wrap items-center gap-2">{reviewedDelivery ? (
          <p className="min-w-0 flex-1 break-words text-sm">{t('同步目标')} · {reviewedDelivery.projectName}</p>
        ) : <Select aria-label={t('要更新的项目')} value={targetId} disabled={busy} onChange={(value) => { setTargetId(value); setPreview(null); setChoices({}); setPendingDropWarnings([]); }} className="min-w-0 flex-1">
            <option value="">{t('请选择目标项目或整部剧')}</option>{candidates.map((project) => <option key={project.id} value={project.id}>{project.name} · {project.id.slice(0, 8)}</option>)}
          </Select>}<button type="button" className="ui-btn ui-btn--secondary" disabled={busy || !targetId} onClick={() => void runCompare()}>{t(preview ? '重新对比' : '对比改动')}</button></div>}
        {preview && mode === 'update' && <>
          {editorChoiceRequired && <fieldset disabled={busy} className="ui-card space-y-2 p-3 text-xs">
            <legend className="font-medium text-canvas-text">{t('选择剪辑工程版本')}</legend>
            <p className="text-canvas-text-secondary">{t('剪辑工程没有可核验的共同版本。请选择保留本机全部工程，或替换为项目包中的全部工程；更新前的工程会保存到恢复点；被删除画布的本机工程会作为历史保留。')}</p>
            <label className="flex items-center gap-2"><input type="radio" name="native-editor-update-choice"
              checked={choices[NATIVE_EDITOR_CHOICE_KEY] === 'local'} onChange={() => { setPendingDropWarnings([]); setChoices((current) => ({ ...current, [NATIVE_EDITOR_CHOICE_KEY]: 'local' })); }} />
              {t('保留本机剪辑工程')} · {preview.nativeUpdate?.expected.editorRecords?.length ?? 0}</label>
            <label className="flex items-center gap-2"><input type="radio" name="native-editor-update-choice"
              checked={choices[NATIVE_EDITOR_CHOICE_KEY] === 'incoming'} onChange={() => { setPendingDropWarnings([]); setChoices((current) => ({ ...current, [NATIVE_EDITOR_CHOICE_KEY]: 'incoming' })); }} />
              {t('使用项目包剪辑工程')} · {preview.nativeUpdate?.source.payload.videoEditor?.records.length ?? 0}</label>
          </fieldset>}
          <p className="text-xs text-canvas-text-secondary" role="status">{preview.plan.alreadyApplied ? t('该版本已处理；重复导入不会覆盖之后的本机修改。')
            : t('可自动合并 {auto} 项，冲突 {conflicts} 项，尚有 {remaining} 项未选择', { auto: preview.plan.changes.length - conflicts.length, conflicts: conflicts.length + (editorChoiceRequired ? 1 : 0), remaining: unresolved })}
            {!!preview.nativeUpdate?.pendingOutputs.length && ` · ${t('输出历史')} +${preview.nativeUpdate.pendingOutputs.length}`}
            {preview.baseStatus === 'externalConfirmed' ? ` · ${t('使用已确认的原始交接包作为共同版本')}` : preview.baseStatus !== 'found' && !preview.plan.alreadyApplied && ` · ${t('共同版本不可用，采用人工对照')}`}</p>
          {!preview.plan.alreadyApplied && preview.plan.changes.length > 0 && <>
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={conflictsOnly} onChange={(event) => { setConflictsOnly(event.target.checked); setPage(0); }} />{t('只看冲突')}</label>
              <input aria-label={t('筛选改动')} className="ui-input min-w-0 flex-1" placeholder={t('搜索名称、字段或类型')} value={query} onChange={(event) => { setQuery(event.target.value); setPage(0); }} />
              {(['local', 'incoming'] as const).map((side) => <button type="button" key={side} className="ui-btn ui-btn--secondary ui-btn--sm" disabled={busy || !filtered.length}
                onClick={() => { setPendingDropWarnings([]); setChoices((current) => ({ ...current, ...Object.fromEntries(filtered.map((change) => [change.id, side])) })); }}>{t(side === 'local' ? '筛选内保留我的（{count}）' : '筛选内采用对方（{count}）', { count: filtered.length })}</button>)}
            </div>
            <div className="space-y-2">{filtered.slice(page * 30, page * 30 + 30).map((change) => <article key={change.id} className="ui-card p-3">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2"><h3 className="min-w-0 break-all text-xs font-semibold">{t(labels[change.kind])} · {change.label} · {change.field}</h3>
                <span className="text-xs text-canvas-text-muted">{change.conflict ? t('冲突') : t('自动合并，可调整')}</span></div>
              <div className="grid gap-2 sm:grid-cols-2">{(['local', 'incoming'] as const).map((side) => <div key={side} className="min-w-0 space-y-2">
                <Value value={change[side]} media={projectImportMediaPreview(session, preview, side, change[side])} /><button type="button" disabled={busy} className={`ui-btn ui-btn--sm ${(choices[change.id] ?? change.automatic) === side ? 'ui-btn--primary' : 'ui-btn--secondary'}`}
                  aria-pressed={(choices[change.id] ?? change.automatic) === side} onClick={() => { setPendingDropWarnings([]); setChoices((current) => ({ ...current, [change.id]: side })); }}>{t(side === 'local' ? '保留我的' : '采用对方的')}</button>
              </div>)}</div><details className="mt-2 text-xs text-canvas-text-secondary"><summary>{t('查看共同版本')}</summary><Value value={change.base} /></details>
            </article>)}{!filtered.length && <p className="p-3 text-xs text-canvas-text-muted">{t('当前筛选没有改动')}</p>}</div>
            {filtered.length > 30 && <nav className="flex items-center justify-end gap-2" aria-label={t('改动分页')}><button className="ui-btn ui-btn--sm" disabled={page === 0} onClick={() => setPage(page - 1)}>{t('上一页')}</button>
              <span className="text-xs">{page + 1} / {Math.ceil(filtered.length / 30)}</span><button className="ui-btn ui-btn--sm" disabled={(page + 1) * 30 >= filtered.length} onClick={() => setPage(page + 1)}>{t('下一页')}</button></nav>}
          </>}
        </>}
        {!nativeUpdateMode && <fieldset disabled={busy} className="flex flex-wrap gap-3 text-xs"><legend className="mb-2 text-canvas-text-secondary">{t('可选追加')}</legend>
          <label className="flex items-center gap-2"><input type="checkbox" checked={appendChat} onChange={(event) => setAppendChat(event.target.checked)} />{t('聊天记录')}</label>
          <label className="flex items-center gap-2"><input type="checkbox" checked={appendMemories} onChange={(event) => setAppendMemories(event.target.checked)} />{t('项目记忆')}</label>
        </fieldset>}
        {mode === 'update' && <p className="text-xs text-canvas-text-secondary">{t(nativeUpdateMode ? '应用前保存恢复点；新项目更新暂不支持追加聊天或项目记忆。' : '应用后保留原项目及其目录，保存更新前恢复点。素材发布到新目录，原文件不覆盖。')}</p>}
      </>}
      {pendingDropWarnings.length > 0 && <section role="alert" className="ui-alert ui-alert--warning flex-col items-stretch gap-2 p-3 text-xs">
        <div className="space-y-1">
          <h3 className="ui-alert__title">{t('以下 {count} 项本机数据在本次更新后将被移除或覆盖', { count: pendingDropWarnings.length })}</h3>
          <p className="text-canvas-text-secondary">{t('当前尚未修改项目。请核对以下受影响内容；如确认继续，应用前会自动保存更新前恢复点，可在项目恢复点中回退。')}</p>
        </div>
        <ul className="max-h-56 space-y-1.5 overflow-y-auto rounded border border-canvas-border bg-canvas-bg p-2">
          {pendingDropWarnings.map((warning) => <li key={warning.id} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 border-b border-canvas-border/50 pb-1 last:border-b-0 last:pb-0">
            <span className="font-semibold text-canvas-text">[{t(dropKindLabels[warning.kind])}]</span>
            <span className="font-medium text-canvas-text">{warning.scope}</span>
            <code className="break-all text-canvas-text-secondary">{warning.path}</code>
            {warning.detail && <span className="break-all text-canvas-text-muted">· {warning.detail}</span>}
          </li>)}
        </ul>
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm" disabled={busy} onClick={() => setPendingDropWarnings([])}>{t('返回调整')}</button>
          <button type="button" className="ui-btn ui-btn--primary ui-btn--sm" disabled={busy} onClick={() => void runApply(pendingDropWarnings.map((item) => item.id))}>{t('已知晓，继续应用更新')}</button>
        </div>
      </section>}
      {(error || dependencyError) && <p role="alert" className="ui-alert ui-alert--danger whitespace-pre-wrap text-xs">{error || `${dependencyError}。${t('请取消“只看冲突”，调整关联节点、分组、连线或素材的选择。')}`}</p>}
    </div>
    <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-canvas-border p-3">
      {(busy || cancelNotice) && <span role="status" className="mr-auto min-w-0 break-words text-xs text-canvas-text-secondary">
        {busy ? t(transferStatus === 'backup' ? '正在准备更新前备份…' : transferStatus === 'transfer' ? '正在传输素材…'
          : transferStatus === 'cancelling' ? '正在停止传输…' : '正在处理，请稍候…') : cancelNotice}
        {transferStatus === 'transfer' && progress !== null ? ` ${progress}%` : ''}
      </span>}
      {busy && transferStatus === 'transfer' && <button type="button" className="ui-btn ui-btn--secondary" onClick={() => {
        const current = transfer.current;
        if (!current) return;
        transfer.current = null;
        setTransferStatus('cancelling');
        current.controller.abort(new DOMException(t('已取消导入'), 'AbortError'));
        if (current.id) void invoke('cancel_file_transfer', { taskId: current.id }).catch(() => undefined);
      }}>{t('取消导入')}</button>}
      <button type="button" className="ui-btn ui-btn--secondary" disabled={busy} onClick={() => void close()}>{t('取消')}</button>
      <button type="button" className="ui-btn ui-btn--primary" disabled={busy || !session || mode === 'new' && !session.nativeSource || mode === 'update' && (!preview || unresolved > 0 || !!dependencyError || preview.plan.alreadyApplied && !associateExisting && !deliveryAlreadyApplied)} onClick={() => void runApply()}>{t(deliveryAlreadyApplied || associateExisting ? '确认' : mode === 'update' ? '应用更新' : '导入为新项目')}</button>
    </footer>
  </ModalOverlay>;
}
