import { useEffect, useRef, useState } from 'react';
import { useT } from '../../i18n';
import { listPendingNativeProjectImports, resumeNativeProjectImport, type PendingNativeProjectImport } from '../../services/projectTransfer/nativeProjectImportService';
import { listPendingLegacyProjectUpdates, type PendingLegacyProjectUpdate } from '../../services/indexedDb/projectImportRepository';
import { useAppStore } from '../../store/useAppStore';

type PendingImport = (PendingLegacyProjectUpdate & { kind: 'update' }) | (PendingNativeProjectImport & { kind: 'new' });

export default function PendingProjectImports({ suspended }: { suspended: boolean }) {
  const t = useT();
  const activeOwner = useAppStore((state) => {
    if (state.projectLoadStatus !== 'ready') return undefined;
    if (state.currentProjectId === null) return null;
    const project = state.projects.find((item) => item.id === state.currentProjectId);
    return project && !('nativeView' in project) ? project.parentId ?? project.id : undefined;
  });
  const [rows, setRows] = useState<PendingImport[]>([]);
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  const [resuming, setResuming] = useState<string | null>(null);
  const busy = useRef(false);
  useEffect(() => {
    if (suspended || resuming !== null) return;
    const controller = new AbortController();
    void Promise.allSettled([listPendingNativeProjectImports(controller.signal),
      activeOwner !== undefined ? listPendingLegacyProjectUpdates(controller.signal) : Promise.resolve([])]).then(([copies, updates]) => {
      if (controller.signal.aborted) return;
      const pending: PendingImport[] = [
        ...(copies.status === 'fulfilled' ? copies.value.map((row) => ({ ...row, kind: 'new' as const })) : []),
        ...(updates.status === 'fulfilled' ? updates.value.map((row) => ({ ...row, kind: 'update' as const })) : []),
      ];
      setRows(pending.sort((left, right) => right.updatedAt - left.updatedAt));
      setError(copies.status === 'rejected' || updates.status === 'rejected');
    });
    return () => controller.abort();
  }, [suspended, resuming, revision, activeOwner]);

  async function resume(operation: PendingImport) {
    if (suspended || busy.current) return;
    busy.current = true;
    setResuming(operation.operationId);
    try {
      const state = useAppStore.getState();
      let name = operation.projectName;
      if (operation.kind === 'update') await state.settleProjectTransfer(operation.projectId, operation.operationId, 'continue');
      else name = (await resumeNativeProjectImport(operation.operationId)).projectName;
      setRows((pending) => pending.filter((row) => row.kind !== operation.kind || row.operationId !== operation.operationId));
      // 当前旧画布由 Store 在提交后重载，列表在两类操作收尾后都要刷新。
      try {
        await state.refreshProjectCatalog();
        state.showToast(t('已导入「{name}」', { name }), 'info');
      } catch {
        state.showToast(t('项目已导入，请重新打开项目库'), 'info');
      }
    } catch (cause) {
      useAppStore.getState().showToast(cause instanceof Error ? cause.message : t('原导入未完成，请重试'), 'error');
    } finally {
      busy.current = false;
      setResuming(null);
    }
  }

  const visible = rows.filter((row) => row.kind === 'new' || activeOwner === null || activeOwner === row.projectId);
  if (!visible.length && !error) return null;
  return <section className="mb-3 space-y-2" aria-label={t('待处理导入')} aria-busy={resuming !== null}>
    <h3 className="text-xs font-semibold text-canvas-text">{t('待处理导入')}</h3>
    {error && <div role="alert" className="ui-alert ui-alert--warning items-center justify-between">
      <span>{t('读取待处理导入失败')}</span>
      <button type="button" className="ui-btn ui-btn--sm" disabled={suspended || resuming !== null}
        onClick={() => setRevision((value) => value + 1)}>{t('重试')}</button>
    </div>}
    {visible.map((operation) => <div key={`${operation.kind}:${operation.operationId}`} className="ui-card flex flex-wrap items-center justify-between gap-2 p-2">
      <div className="min-w-0">
        <p className="truncate text-xs font-medium">{operation.projectName || t('未命名项目')}</p>
        <p className="text-xs text-canvas-text-secondary">
          {operation.kind === 'update' && <>{t('更新已有项目')}{' · '}</>}
          {operation.phase === 'db_committed' || operation.phase === 'projected' ? t('项目已导入，待收尾') : t('导入未完成')}
          {' · '}{new Date(operation.updatedAt).toLocaleString()}
        </p>
        <p className="break-all font-mono text-xs text-canvas-text-muted">{operation.operationId}</p>
      </div>
      <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm shrink-0"
        disabled={suspended || resuming !== null} onClick={() => void resume(operation)}>
        {resuming === operation.operationId ? t('正在处理…') : operation.phase === 'db_committed' || operation.phase === 'projected' ? t('完成收尾') : t('继续原导入')}
      </button>
    </div>)}
  </section>;
}
