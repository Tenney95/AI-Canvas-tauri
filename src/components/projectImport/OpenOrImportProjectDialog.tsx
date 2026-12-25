/**
 * OpenOrImportProjectDialog — 统一的「打开 / 导入」入口弹窗。
 *
 * 职责：
 * - 支持拖放或原生选择器选中任意位置的：项目文件夹、`project.aicproj` 工程文件、`.aicanvas` 项目归档包；
 * - `.aicanvas` 自动交接至 ProjectImportDialog（携带已选路径，无需二次选择）；
 * - 文件夹 / `project.aicproj` 经 Rust `project_store_inspect_candidate` 核验后严格原地打开，
 *   绝不移动或复制到全局保存根目录，并完整覆盖重复打开、克隆冲突、损坏备份恢复、普通目录二次确认与 v0.11.x 升级。
 */
import { useEffect, useEffectEvent, useId, useRef, useState } from 'react';
import { Icon } from '@iconify/react';
import { FolderOpen, FileCode2, Upload } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import type { NativeProjectViewItem } from '../../store/nativeProjectView';
import { resolveProjectCardTargetId } from '../../store/store.utils';
import { readPendingNewImportProjectIds } from '../../services/indexedDb/nativeProject/projectRepository';
import {
  projectStoreInspectCandidate,
  projectStorePickDirectory,
  projectStorePickFile,
} from '../../services/projectStore/client';
import {
  classifyDroppedProjectPaths,
  formatBackupSize,
  formatBackupTimestamp,
  sortBackupsNewestFirst,
} from '../../services/projectStore/openRouting';
import { upgradeLegacyNativeProjectToFolder } from '../../services/projectStore/legacyNativeUpgrade';
import type {
  CandidateInput,
  CandidateInspection,
  RegisterOpenMode,
} from '../../services/projectStore/types';
import { isExternalDropCaptured, setExternalDropCaptured } from '../../utils/dropCapture';
import { nativeDropClientPosition } from '../../utils/nativeDropPosition';
import ModalOverlay from '../shared/ModalOverlay';
import PopupCloseButton from '../shared/PopupCloseButton';
import { useT } from '../../i18n';

export interface OpenOrImportProjectDialogProps {
  onClose: () => void;
  onOpened: () => void;
  onSwitchToArchiveImport: (archivePath?: string) => void;
  initialDroppedPath?: string;
}

function folderBaseName(path: string): string {
  const cleaned = path.replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || '';
}

export default function OpenOrImportProjectDialog({
  onClose,
  onOpened,
  onSwitchToArchiveImport,
  initialDroppedPath,
}: OpenOrImportProjectDialogProps) {
  const t = useT();
  const isDesktop = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
  const openExternalFolderProject = useAppStore((state) => state.openExternalFolderProject);
  const recoverFolderProjectBackup = useAppStore((state) => state.recoverFolderProjectBackup);
  const switchProject = useAppStore((state) => state.switchProject);
  const refreshProjectCatalog = useAppStore((state) => state.refreshProjectCatalog);

  const dropZoneRef = useRef<HTMLDivElement>(null);
  const dropHintId = useId();
  const initialHandledRef = useRef(false);

  const [busy, setBusy] = useState(() => isDesktop && !!initialDroppedPath
    && classifyDroppedProjectPaths([initialDroppedPath]).kind === 'folder-or-manifest');
  const [dragOver, setDragOver] = useState(false);
  const [dropUnavailable, setDropUnavailable] = useState(false);
  const [error, setError] = useState('');
  const [candidate, setCandidate] = useState<CandidateInput | null>(null);
  const [inspection, setInspection] = useState<CandidateInspection | null>(null);
  const [initName, setInitName] = useState('');
  const [selectedBackup, setSelectedBackup] = useState('');

  const inspectCandidate = (nextCandidate: CandidateInput) =>
    projectStoreInspectCandidate(nextCandidate).then(async (result) => {
      if ('projectId' in result && (await readPendingNewImportProjectIds()).has(result.projectId)) {
        throw new Error(t('这个项目尚未完成导入，请先继续原导入操作'));
      }
      setCandidate(nextCandidate);
      setInspection(result);
      if (result.kind === 'plain-folder') {
        setInitName(folderBaseName(result.rootPath));
      } else if (result.kind === 'corrupt-project') {
        const sorted = sortBackupsNewestFirst(result.backups);
        setSelectedBackup(sorted[0]?.fileName ?? '');
      }
    }).catch((cause: unknown) => {
      setCandidate(null);
      setInspection(null);
      setError(cause instanceof Error ? cause.message : t('检查项目目录失败，请确认路径是否有效'));
    }).finally(() => setBusy(false));

  const inspectDroppedPath = useEffectEvent((droppedPath: string) => {
    void inspectCandidate({ droppedPath });
  });

  useEffect(() => {
    if (!initialDroppedPath || initialHandledRef.current) return;
    initialHandledRef.current = true;
    const classified = classifyDroppedProjectPaths([initialDroppedPath]);
    if (classified.kind === 'archive') {
      onSwitchToArchiveImport(classified.path);
      return;
    }
    if (classified.kind === 'folder-or-manifest' && isDesktop) {
      inspectDroppedPath(classified.path);
    }
  }, [initialDroppedPath, isDesktop, onSwitchToArchiveImport]);

  useEffect(() => {
    if (!isDesktop || inspection) return;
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
        const zone = dropZoneRef.current;
        const inside = !!zone && zone.contains(document.elementFromPoint(x, y));
        setDragOver(inside && payload.type !== 'drop');
        if (inside && payload.type === 'drop') {
          const classified = classifyDroppedProjectPaths(payload.paths);
          if (classified.kind === 'invalid') {
            setError(t('请一次拖入一个项目文件夹、project.aicproj 或 .aicanvas 项目包。'));
            return;
          }
          if (classified.kind === 'archive') {
            onSwitchToArchiveImport(classified.path);
            return;
          }
          setBusy(true);
          setError('');
          inspectDroppedPath(classified.path);
        }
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
  }, [isDesktop, inspection, onSwitchToArchiveImport, t]);

  const handlePickFolder = async () => {
    if (busy || !isDesktop) return;
    setBusy(true);
    setError('');
    try {
      const picked = await projectStorePickDirectory(t('选择项目文件夹'));
      if (!picked) return;
      await inspectCandidate({ candidateId: picked.candidateId });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('选择项目文件夹失败'));
    } finally {
      setBusy(false);
    }
  };

  const handlePickFile = async () => {
    if (busy) return;
    if (!isDesktop) {
      onSwitchToArchiveImport();
      return;
    }
    setBusy(true);
    setError('');
    try {
      const picked = await projectStorePickFile(t('选择 project.aicproj 或 .aicanvas 项目包'));
      if (!picked) return;
      if (picked.fileKind === 'project-archive') {
        onSwitchToArchiveImport(picked.path);
        return;
      }
      await inspectCandidate({ candidateId: picked.candidateId });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('选择工程文件失败'));
    } finally {
      setBusy(false);
    }
  };

  const handleRegisterAndOpen = async (
    mode: Exclude<RegisterOpenMode, 'open-registered' | 'upgrade-legacy-native'>,
    customInitName?: string,
  ) => {
    if (!candidate || busy) return;
    setBusy(true);
    setError('');
    try {
      const openedId = await openExternalFolderProject({
        candidate,
        mode,
        ...(customInitName ? { initName: customInitName } : {}),
      });
      if (openedId) onOpened();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('打开项目文件夹失败，请重试'));
    } finally {
      setBusy(false);
    }
  };

  const handleRecoverAndOpen = async () => {
    if (!inspection || inspection.kind !== 'corrupt-project' || !candidate || !selectedBackup || busy) return;
    setBusy(true);
    setError('');
    try {
      const recovered = await recoverFolderProjectBackup(
        inspection.projectId,
        selectedBackup,
        candidate,
      );
      if (!recovered) return;
      const openedId = await openExternalFolderProject({
        candidate,
        mode: 'open',
      });
      if (openedId) onOpened();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('从备份恢复并打开项目失败'));
    } finally {
      setBusy(false);
    }
  };

  const handleUpgradeLegacyAndOpen = async () => {
    if (!inspection || inspection.kind !== 'legacy-native-v11' || !candidate || busy) return;
    setBusy(true);
    setError('');
    try {
      const upgraded = await upgradeLegacyNativeProjectToFolder(inspection.projectId, candidate);
      if (!upgraded) {
        setError(t('无法将该旧目录原地升级，请确认目录权限后重试'));
        return;
      }
      await refreshProjectCatalog();
      const projects = useAppStore.getState().projects;
      const owner = projects.find(item => !item.parentId
        && (item as NativeProjectViewItem).nativeView?.projectId === inspection.projectId);
      if (!owner) throw new Error(t('项目已登记，但目录刷新失败，请重试'));
      const openedId = await switchProject(resolveProjectCardTargetId(projects, owner.id));
      if (openedId) onOpened();
      else setError(t('升级并打开项目失败'));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('升级并打开项目失败'));
    } finally {
      setBusy(false);
    }
  };

  const resetCandidate = () => {
    if (busy) return;
    setCandidate(null);
    setInspection(null);
    setError('');
    setInitName('');
    setSelectedBackup('');
  };

  const sortedBackups = inspection?.kind === 'corrupt-project'
    ? sortBackupsNewestFirst(inspection.backups)
    : [];

  return (
    <ModalOverlay
      isOpen
      onClose={() => { if (!busy) onClose(); }}
      ariaLabel={t('打开或导入项目')}
      zIndex={340}
      closeOnBackdrop={!busy}
      className="ui-dialog-surface flex max-h-[calc(100dvh-24px)] w-[min(620px,calc(100vw-24px))] flex-col text-canvas-text"
    >
      <header className="flex items-center justify-between border-b border-canvas-border p-3">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold">{t('打开 / 导入项目')}</h2>
        </div>
        <PopupCloseButton ariaLabel={t('关闭')} onClick={onClose} disabled={busy} />
      </header>

      <div className="min-h-0 space-y-3 overflow-y-auto p-3" aria-busy={busy}>
        {!inspection ? (
          <>
            {isDesktop ? (
              <div
                ref={dropZoneRef}
                aria-describedby={dropHintId}
                onDragOver={(event) => event.preventDefault()}
                onDrop={(event) => event.preventDefault()}
                className={`ui-dropzone w-full${dragOver && !busy ? ' is-dragover' : ''}`}
              >
                <span className="ui-dropzone__title">
                  {t(dropUnavailable ? '选择本地项目或项目包' : '把项目文件夹、project.aicproj 或 .aicanvas 拖到这里')}
                </span>
                <span className="ui-dropzone__icon" aria-hidden="true">
                  <Upload size={22} />
                </span>
                <span id={dropHintId} className="ui-dropzone__hint">
                  {t('直接打开的项目将留在原位置读写，不会移动或复制到全局保存根目录。')}
                </span>
              </div>
            ) : (
              <div className="ui-alert ui-alert--info text-xs">
                {t('浏览器演示模式仅支持导入 .aicanvas 项目包；原地打开本地项目文件夹请在桌面客户端中使用。')}
              </div>
            )}

            <div className="grid gap-2 sm:grid-cols-2">
              {isDesktop && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handlePickFolder()}
                  className="ui-card ui-card--interactive flex flex-col items-start gap-2 p-3 text-left"
                >
                  <span className="flex h-8 w-8 items-center justify-center rounded-md bg-brand/15 text-brand">
                    <FolderOpen size={17} aria-hidden="true" />
                  </span>
                  <div>
                    <div className="text-xs font-semibold text-canvas-text">{t('打开项目文件夹')}</div>
                    <p className="mt-0.5 text-[11px] leading-4 text-canvas-text-muted">
                      {t('选择任意盘符或路径下的项目文件夹，原地打开并读写')}
                    </p>
                  </div>
                </button>
              )}

              <button
                type="button"
                disabled={busy}
                onClick={() => void handlePickFile()}
                className="ui-card ui-card--interactive flex flex-col items-start gap-2 p-3 text-left"
              >
                <span className="flex h-8 w-8 items-center justify-center rounded-md bg-canvas-hover text-canvas-text-secondary">
                  <FileCode2 size={17} aria-hidden="true" />
                </span>
                <div>
                  <div className="text-xs font-semibold text-canvas-text">
                    {isDesktop ? t('打开工程文件 / 导入项目包') : t('导入 .aicanvas 项目包')}
                  </div>
                  <p className="mt-0.5 text-[11px] leading-4 text-canvas-text-muted">
                    {isDesktop
                      ? t('支持 project.aicproj 工程入口文件或 .aicanvas 离线项目包')
                      : t('从 .aicanvas 项目包导入为新项目或更新已有项目')}
                  </p>
                </div>
              </button>
            </div>

            {isDesktop && (
              <div className="flex items-center justify-between rounded-md border border-canvas-border bg-canvas-bg/50 px-3 py-2 text-xs text-canvas-text-secondary">
                <span>{t('需要对比更新已有项目或处理离线交接包？')}</span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onSwitchToArchiveImport()}
                  className="ui-btn ui-btn--ghost ui-btn--sm shrink-0"
                >
                  {t('进入项目包导入向导')}
                </button>
              </div>
            )}
          </>
        ) : inspection.kind === 'valid-existing' ? (
          <div className="ui-card space-y-3 p-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold text-canvas-text">{inspection.name}</span>
              <span className="ui-badge ui-badge--primary">
                {inspection.projectKind === 'series' ? t('剧集项目') : t('独立项目')}
              </span>
              {inspection.alreadyRegistered && (
                <span className="ui-badge ui-badge--success">{t('已在项目列表')}</span>
              )}
            </div>
            <div className="rounded-md border border-canvas-border bg-canvas-bg px-2.5 py-2 font-mono text-[11px] break-all text-canvas-text-secondary select-all">
              {inspection.rootPath}
            </div>
            <p className="text-xs leading-5 text-canvas-text-secondary">
              {t('将在原路径直接打开并读写工程库与素材，绝不移动或复制到全局保存根目录。')}
            </p>
            <div className="flex flex-wrap justify-end gap-2 pt-1">
              <button type="button" className="ui-btn ui-btn--ghost" disabled={busy} onClick={resetCandidate}>
                {t('重新选择')}
              </button>
              <button
                type="button"
                className="ui-btn ui-btn--primary"
                disabled={busy}
                onClick={() => void handleRegisterAndOpen('open')}
              >
                {busy && <Icon icon="mdi:loading" width="15" height="15" className="animate-spin" aria-hidden="true" />}
                {t('原地打开项目')}
              </button>
            </div>
          </div>
        ) : inspection.kind === 'clone-conflict' ? (
          <div className="space-y-3">
            <div className="ui-alert ui-alert--warning flex-col items-start gap-1.5 text-xs">
              <div className="font-semibold text-canvas-text">
                {t('检测到与已有项目相同的项目标识：{name}', { name: inspection.name })}
              </div>
              <p className="leading-5 text-canvas-text-secondary">
                {t('当前选择的文件夹与已登记项目共享同一项目 ID，可能是复制出的文件夹副本，或原项目文件夹被移动到了新位置。')}
              </p>
            </div>

            <div className="ui-card space-y-2 p-3 text-xs">
              <div>
                <div className="text-[11px] text-canvas-text-muted">{t('本次打开的路径')}</div>
                <div className="mt-0.5 break-all font-mono text-[11px] text-canvas-text select-all">
                  {inspection.candidateRootPath}
                </div>
              </div>
              <div className="border-t border-canvas-border pt-2">
                <div className="flex items-center gap-2 text-[11px] text-canvas-text-muted">
                  <span>{t('当前已登记路径')}</span>
                  <span className={`ui-badge ${inspection.registeredRootExists ? 'ui-badge--success' : 'ui-badge--warning'}`}>
                    {inspection.registeredRootExists ? t('原路径仍存在') : t('原路径已不在')}
                  </span>
                </div>
                <div className="mt-0.5 break-all font-mono text-[11px] text-canvas-text-secondary select-all">
                  {inspection.registeredRootPath}
                </div>
              </div>
            </div>

            <div className="grid gap-2 sm:grid-cols-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleRegisterAndOpen('clone-new-id')}
                className="ui-card ui-card--interactive flex flex-col items-start gap-1.5 p-3 text-left"
              >
                <span className="text-xs font-semibold text-canvas-text">{t('作为独立副本打开')}</span>
                <span className="text-[11px] leading-4 text-canvas-text-muted">
                  {t('在当前文件夹原地重签全新项目 ID，与原项目共存，互不干扰。')}
                </span>
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleRegisterAndOpen('relocate-existing')}
                className="ui-card ui-card--interactive flex flex-col items-start gap-1.5 p-3 text-left"
              >
                <span className="text-xs font-semibold text-canvas-text">{t('按项目搬家重绑')}</span>
                <span className="text-[11px] leading-4 text-canvas-text-muted">
                  {t('将原项目的登记路径更新为此新路径（适合手动移动文件夹后恢复）。')}
                </span>
              </button>
            </div>

            <div className="flex justify-end">
              <button type="button" className="ui-btn ui-btn--ghost" disabled={busy} onClick={resetCandidate}>
                {t('重新选择')}
              </button>
            </div>
          </div>
        ) : inspection.kind === 'corrupt-project' ? (
          <div className="space-y-3">
            <div className="ui-alert ui-alert--danger flex-col items-start gap-1.5 text-xs">
              <div className="font-semibold">
                {t('项目工程库校验未通过：{name}', { name: inspection.name })}
              </div>
              <p className="leading-5">
                {t('主库可能因异常断电或网盘同步冲突受损。恢复时会自动保留原损坏文件为 .corrupt 备份，不会直接删除。')}
              </p>
            </div>
            <div className="rounded-md border border-canvas-border bg-canvas-bg px-2.5 py-2 font-mono text-[11px] break-all text-canvas-text-secondary select-all">
              {inspection.rootPath}
            </div>
            {sortedBackups.length > 0 ? (
              <div className="ui-card space-y-2 p-3">
                <div className="text-xs font-medium text-canvas-text">{t('选择可用的健康备份快照')}</div>
                <div className="space-y-1.5">
                  {sortedBackups.map((backup) => (
                    <label
                      key={backup.fileName}
                      className="flex cursor-pointer items-center justify-between gap-2 rounded-md border border-canvas-border bg-canvas-bg px-2.5 py-2 text-xs"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <input
                          type="radio"
                          name="project-backup-select"
                          checked={selectedBackup === backup.fileName}
                          onChange={() => setSelectedBackup(backup.fileName)}
                          disabled={busy}
                        />
                        <span className="truncate font-mono text-[11px] text-canvas-text">{backup.fileName}</span>
                      </span>
                      <span className="shrink-0 text-[11px] tabular-nums text-canvas-text-muted">
                        {formatBackupTimestamp(backup.createdAt)} · {formatBackupSize(backup.bytes)}
                      </span>
                    </label>
                  ))}
                </div>
                <div className="flex justify-end gap-2 pt-1">
                  <button type="button" className="ui-btn ui-btn--ghost" disabled={busy} onClick={resetCandidate}>
                    {t('重新选择')}
                  </button>
                  <button
                    type="button"
                    className="ui-btn ui-btn--primary"
                    disabled={busy || !selectedBackup}
                    onClick={() => void handleRecoverAndOpen()}
                  >
                    {busy && <Icon icon="mdi:loading" width="15" height="15" className="animate-spin" aria-hidden="true" />}
                    {t('从备份恢复并打开')}
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex items-center justify-between gap-2 text-xs text-canvas-text-secondary">
                <span>{t('该目录内暂未找到可用的自动健康快照。')}</span>
                <button type="button" className="ui-btn ui-btn--ghost" disabled={busy} onClick={resetCandidate}>
                  {t('重新选择')}
                </button>
              </div>
            )}
          </div>
        ) : inspection.kind === 'plain-folder' ? (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              const clean = initName.trim();
              if (clean) void handleRegisterAndOpen('init-plain-folder', clean);
            }}
            className="space-y-3"
          >
            <div className="ui-alert ui-alert--warning flex-col items-start gap-1.5 text-xs">
              <div className="font-semibold text-canvas-text">{t('该文件夹还不是 AI Canvas 项目目录')}</div>
              {inspection.entryCount > 0 && (
                <p className="leading-5">{t('如果要找回旧画布，请在原电脑的「设置 → 文件与应用」中升级。初始化只会新建空白项目。')}</p>
              )}
              <p className="leading-5 text-canvas-text-secondary">
                {t('未检测到 project.aicproj 工程文件（当前文件夹内包含 {count} 个条目）。如需将此目录初始化为新项目，仅会在原地新增 project.aicproj 与 .aicanvas/，不会删除或移动已有文件。', { count: inspection.entryCount })}
              </p>
            </div>
            <div className="rounded-md border border-canvas-border bg-canvas-bg px-2.5 py-2 font-mono text-[11px] break-all text-canvas-text-secondary select-all">
              {inspection.rootPath}
            </div>
            <label className="block space-y-1">
              <span className="text-xs text-canvas-text-secondary">{t('新项目名称')}</span>
              <input
                value={initName}
                onChange={(event) => setInitName(event.target.value)}
                placeholder={t('输入项目名称')}
                disabled={busy}
                className="ui-input w-full select-text"
              />
            </label>
            <div className="flex justify-end gap-2">
              <button type="button" className="ui-btn ui-btn--ghost" disabled={busy} onClick={resetCandidate}>
                {t('取消重选')}
              </button>
              <button
                type="submit"
                className="ui-btn ui-btn--primary"
                disabled={busy || !initName.trim()}
              >
                {busy && <Icon icon="mdi:loading" width="15" height="15" className="animate-spin" aria-hidden="true" />}
                {t('在此文件夹初始化新项目')}
              </button>
            </div>
          </form>
        ) : (
          <div className="ui-card space-y-3 p-3">
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold text-canvas-text">{t('检测到旧版桌面项目目录')}</span>
              <span className="ui-badge ui-badge--info">v0.11</span>
            </div>
            <div className="rounded-md border border-canvas-border bg-canvas-bg px-2.5 py-2 font-mono text-[11px] break-all text-canvas-text-secondary select-all">
              {inspection.rootPath}
            </div>
            <p className="text-xs leading-5 text-canvas-text-secondary">
              {t('将在原路径原地生成 project.aicproj 与 .aicanvas/project.db 并保留原 IndexedDB 只读兜底，绝不移动文件夹。')}
            </p>
            <div className="flex justify-end gap-2">
              <button type="button" className="ui-btn ui-btn--ghost" disabled={busy} onClick={resetCandidate}>
                {t('重新选择')}
              </button>
              <button
                type="button"
                className="ui-btn ui-btn--primary"
                disabled={busy}
                onClick={() => void handleUpgradeLegacyAndOpen()}
              >
                {busy && <Icon icon="mdi:loading" width="15" height="15" className="animate-spin" aria-hidden="true" />}
                {t('原地升级并打开')}
              </button>
            </div>
          </div>
        )}

        {error && (
          <p role="alert" className="ui-alert ui-alert--danger whitespace-pre-wrap text-xs">
            {error}
          </p>
        )}
      </div>

      <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-canvas-border p-3">
        <button type="button" className="ui-btn ui-btn--secondary" disabled={busy} onClick={onClose}>
          {t('关闭')}
        </button>
      </footer>
    </ModalOverlay>
  );
}
