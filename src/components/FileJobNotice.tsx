/** 文件后台任务的状态和操作。核对提示不能触发重新发布或重试回收。 */
import { useEffect, useState } from 'react';
import { useT } from '../i18n';
import { controlFileJob, observeFileJobs, type FileJob, type JobAction } from '../services/fs/fileJobEvents';

export default function FileJobNotice() {
  const t = useT();
  const [rows, setRows] = useState<FileJob[]>([]);
  const [error, setError] = useState(false);
  useEffect(() => observeFileJobs((job) => {
    setRows((current) => {
      if (job.phase === 'done') return current.filter((row) => row.id !== job.id);
      if (!current.some((row) => row.id === job.id)) return [...current, job];
      return current.map((row) => row.id === job.id ? job : row);
    });
  }, () => setError(true)), []);

  const act = async (job: FileJob, action: JobAction) => {
    try {
      const pending = await controlFileJob(action, job.id);
      if (action === 'ack' && !pending.some((row) => row.id === job.id)) {
        setRows((current) => current.filter((row) => row.id !== job.id));
      }
    } catch { setError(true); }
  };

  if (!error && !rows.length) return null;
  const names = {
    pack: t('归档打包'), unpack: t('归档解包'), trash: t('移入回收站'),
    copy: t('复制文件'), scan: t('素材扫描'), lookup: t('原件查重'),
  };
  const phases = {
    queued: t('排队中'), paused: t('已暂停'), running: t('处理中'), committing: t('提交中'), stopping: t('正在停止'),
    checking: t('提交耗时较长，请勿重复操作'), finished: t('正在收尾'), done: t('已完成'),
    review: t('结果待核对，请检查目标文件或系统回收站，避免重复操作'),
  };
  return (
    <aside className="fixed top-16 right-4 z-[190] max-h-[40vh] w-80 max-w-[90vw] space-y-2 overflow-auto" aria-label={t('文件任务')}>
      {error && <button type="button" className="ui-alert ui-alert--warning" onClick={() => setError(false)}>
        {t('无法核对文件任务，请检查最近的文件操作。点击关闭')}
      </button>}
      {rows.map((job) => (
        <div key={job.id} className="rounded-lg border border-canvas-border bg-canvas-surface text-canvas-text p-3 text-xs shadow-lg">
          <div className="flex justify-between gap-2">
            <strong>{names[job.kind]} · {job.id.slice(-6)}</strong>
            <time>{new Date(parseInt(job.id.slice(0, 16), 16)).toLocaleString()}</time>
          </div>
          <div className="mt-1">{phases[job.phase]}
            {job.bytes > 0 && <> · {(job.bytes / 1048576).toFixed(1)} MiB</>}
            {job.items > 0 && <> · {job.items} {t('项')}</>}
          </div>
          {job.phase === 'review' && job.kind === 'copy' && (
            <div className="mt-1 break-all">
              {t('目标目录中可能有隐藏暂存文件，关闭提示会保留文件')}
              <code className="block select-text">*.{job.id}.part</code>
            </div>
          )}
          <div className="flex gap-2">
            {(job.phase === 'queued' || job.phase === 'paused') && (
              <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm mt-2"
                onClick={() => void act(job, job.phase === 'queued' ? 'pause' : 'resume')}>
                {job.phase === 'queued' ? t('暂停') : t('继续')}
              </button>
            )}
            {['queued', 'paused', 'running'].includes(job.phase) && (
              <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm mt-2"
                onClick={() => void act(job, 'cancel')}>{t('取消')}</button>
            )}
            {job.phase === 'review' && (
              <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm mt-2"
                onClick={() => void act(job, 'ack')}>{t('已核对，关闭提示')}</button>
            )}
          </div>
        </div>
      ))}
    </aside>
  );
}
