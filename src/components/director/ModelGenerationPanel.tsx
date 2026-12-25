import { useEffect, useRef, useState } from 'react';
import { useT } from '../../i18n';
import { useAppStore } from '../../store/useAppStore';
import { isOpenModelJob, type ModelJob, type ModelJobStatus } from '../../types/model3dJob';
import { initialModelView, readModel3D, type Model3DState, type ModelView } from '../../types/model3d';
import { MODEL_PROFILES, modelOperation } from '../../services/ai/model3d/catalog';
import { adoptModelJob, checkModelJob, dismissModelJob, loadModelJobs, restoreModelCandidate, submitModelJob } from '../../services/ai/model3d/runtime';
import type { ModelViewport } from '../../services/director/cinema/modelViewport';
import ModelGenerationForm from './ModelGenerationForm';
import CinemaModelPreview from './CinemaModelPreview';

const labels: Record<ModelJobStatus, string> = {
  unknown: '提交状态未知，请先查厂商账单，不会自动重投', pending: '等待厂商生成', downloading: '远端已完成，正在取回文件',
  ready: '候选已通过校验', incompatible: '建模结果与当前 GLB 规范不兼容', expired: '任务已过期，请联系厂商取回原件',
  failed: '厂商返回任务失败', published: '模型已入库，节点未修改', applied: '模型已入库并绑定节点', dismissed: '已停止跟踪',
};

function waitForQuery(signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const cancel = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve(); }, 6000);
    signal.addEventListener('abort', cancel, { once: true });
  });
}

function ReviewCandidate({ job, locked, canBind, adopt, editView, restore }: {
  job: ModelJob; locked: boolean; canBind: boolean; editView?: ModelView; restore: () => void;
  adopt: (name: string, view?: ModelViewport, append?: boolean) => void }) {
  const t = useT();
  const [viewport, setViewport] = useState<ModelViewport | null>(null);
  const [name, setName] = useState(() => t('3D 模型') + ' ' + job.id.slice(0, 6));
  const [version] = useState(() => ({ file: job.candidate!, kind: 'glb' as const, addedAt: job.createdAt }));
  const source = useAppStore((state) => state.dramaAssets.cinemaModels?.find((entry) => entry.id === job.base?.modelId)
    ?.versions.find((item) => item.file.sha256 === job.base?.revision && item.kind === job.base?.kind));
  const [original, setOriginal] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [seed, setSeed] = useState(() => {
    if (editView) return editView;
    const binding = readModel3D(useAppStore.getState().nodes.find((n) => n.id === job.nodeId)?.data.model3d);
    return binding && binding.binding.revision === job.base?.revision && !binding.binding.group ? binding.view : initialModelView();
  });
  const [group, setGroup] = useState('');
  const showing = original && source ? source : version;
  return <>
    {source && <div className="flex items-center gap-2 text-xs">
      <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm" disabled={locked || !!group}
        onClick={() => {
          if (viewport) setSeed(viewport.read());
          setViewport(null);
          setOriginal(!original);
        }}>{original ? t('查看候选模型') : t('对比原版本')}</button>
      <span className="ui-hint">{original ? t('原造型') : t('候选造型')} · {t('已保留相对机位，请检查模型朝向和比例')}</span>
    </div>}
    <CinemaModelPreview key={original ? 'base' : 'candidate'} projectId={job.canvasId} version={showing} expanded
      onFailure={() => { if (!original) setUnavailable(true); }}
      group={group} setGroup={setGroup} initialView={seed} showGroups={!original} locked={locked} onReady={setViewport} />
    {unavailable && !original && !viewport && <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm"
      disabled={locked} onClick={restore}>{t('从原任务重新下载候选')}</button>}
    <div className="flex flex-wrap items-center gap-2">
      <label className="flex min-w-0 flex-1 items-center gap-2 text-xs">
        {t('模型名称')}<input className="ui-input min-w-0 flex-1" maxLength={96} disabled={locked}
          value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <span className="ui-hint">{job.triangles?.toLocaleString()} {t('三角面')}</span>
      <button className="ui-btn ui-btn--secondary ui-btn--sm" type="button" disabled={locked || !name.trim() || !viewport || original}
        onClick={() => adopt(name)}>{t('仅存入模型库')}</button>
      {canBind && viewport && <button type="button" className="ui-btn ui-btn--primary ui-btn--sm"
        disabled={locked || !name.trim() || !!group || original} onClick={() => adopt(name, viewport, !!job.base)}>
        {job.base ? t('采用为新版本') : t('采用并绑定节点')}
      </button>}
    </div>
    {group && <p className="ui-hint">{t('请切回完整模型再绑定')}</p>}
  </>;
}

export default function ModelGenerationPanel({ projectId, nodeId, onAdopt, initial, visible }: {
  initial?: 'edit' | 'segment'; visible?: Model3DState;
  projectId: string; nodeId?: string; onAdopt: (job: ModelJob) => void;
}) {
  const t = useT();
  const [review, setReview] = useState<{ id: string; view: ModelView }>();
  const instance = useAppStore((s) => s.nodes.find((n) => n.id === nodeId)?.data.model3dInstanceId);
  const [jobs, setJobs] = useState<ModelJob[]>();
  const [selected, setSelected] = useState('');
  const [message, setMessage] = useState('');
  const [progress, setProgress] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => {
    let alive = true;
    void loadModelJobs(projectId).then((rows) => { if (alive) setJobs(rows); })
      .catch(() => { if (alive) setMessage('无法读取三维任务回执'); });
    return () => { alive = false; active.current?.abort(); };
  }, [projectId]);

  const rows = jobs?.filter((item) => !nodeId || item.nodeId === nodeId && item.instanceId === instance);
  const job = rows?.find((item) => item.id === selected) ?? rows?.find(isOpenModelJob);
  const profile = MODEL_PROFILES.find((item) => item.id === job?.profileId);
  function display(next: ModelJob) {
    setJobs((old) => [next, ...(old ?? []).filter((row) => row.id !== next.id)]);
    setSelected(next.id);
    setProgress('');
  }
  async function run(action: (signal: AbortSignal) => Promise<void>, failed: string) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setMessage('');
    setConfirmStop(false);
    setProgress('');
    try {
      await action(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) {
        const reason = error instanceof Error ? error.message : '';
        setMessage(['请检查连线图片和建模参数', '图片尺寸或格式不符合建模要求', '无法保存三维任务回执',
          '请选择本地 PNG、JPEG 或 WebP 图片', '请先配置对应的三维建模连接', '三维建模任务已变化，请重新打开',
          '请使用不同视角的图片', '请检查建模描述和字符上限', '三维资产保存失败，原版本已保留',
          '请检查模型版本、选区和改型参数', '选面改型仅支持不超过 24 MiB 的 GLB', '原任务链接不可用，请提供同一版本的 HTTPS 地址',
          '改几何需要单一、封闭、无贴图的三角网格', '外部文件与当前模型摘要不符，未提交分割', '请先处理已有建模任务',
          '参考图已变化，请重新核对后提交', '模型下载地址无效'].includes(reason) ? reason : failed);
      }
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy(false);
        setProgress('');
        void loadModelJobs(projectId).then(setJobs).catch(() => setMessage('无法读取三维任务回执'));
      }
    }
  }
  function downloadProgress(signal: AbortSignal) {
    return (bytes: number, total?: number) => {
      if (!signal.aborted) setProgress(total ? Math.floor(100 * bytes / total) + '%' : (bytes / 1048576).toFixed(1) + ' MiB');
    };
  }
  async function poll(item: ModelJob, signal: AbortSignal) {
    let next = item;
    for (let attempt = 0; attempt < 300; attempt++) {
      signal.throwIfAborted();
      next = await checkModelJob(next, signal, downloadProgress(signal));
      display(next);
      if (next.status !== 'pending') return;
      await waitForQuery(signal);
    }
    setMessage('已暂停等待，可继续查询原任务');
  }
  return <>
    {!jobs && !message && <span className="ui-spinner m-auto" />}
    {jobs && nodeId && !job && <ModelGenerationForm nodeId={nodeId} jobs={jobs} initial={initial} visible={visible}
      locked={busy} submit={(input, view) => void run(async (signal) => {
      const next = await submitModelJob(projectId, nodeId, input, signal);
      if (view) setReview({ id: next.id, view });
      display(next);
      if (next.status === 'pending') await poll(next, signal);
    }, '建模未完成，请检查输入和任务回执')} />}
    {job && <>
      <div className="ui-card p-3 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <strong>{profile ? profile.name + ' · ' + t(modelOperation(profile)) : job.profileId}</strong>
          <span role="status">{t(labels[job.status])}</span>
          {job.credits !== undefined && <span>{job.credits} {t('积分')}</span>}
          {job.remoteId && <code className="ml-auto select-text break-all text-xs">{job.remoteId}</code>}
        </div>
        {job.status === 'unknown' && <p className="ui-hint mt-2">{t('没有收到任务号。核对厂商记录后再决定是否停止跟踪。')}</p>}
        {job.status === 'failed' && !job.remoteId && <p className="ui-hint mt-2">{t('厂商拒绝提交，请检查密钥、余额和模型参数')}</p>}
      </div>
      {job.status === 'ready' && job.candidate && <ReviewCandidate key={job.id + ':' + job.revision} job={job} locked={busy}
        restore={() => void run(async (signal) => {
          display(await restoreModelCandidate(job, signal, downloadProgress(signal)));
        }, '原任务无法恢复候选，请核对有效期和文件摘要')}
        editView={review?.id === job.id ? review.view : undefined} canBind={job.nodeId === nodeId && !!instance} adopt={(name, view, append) => void run(async (signal) => {
          const result = await adoptModelJob(job, name.trim(), signal, view ? {
            png: view.capture(512), view: view.read(), append: !!append,
          } : undefined);
          signal.throwIfAborted();
          onAdopt(result);
        }, '节点、输入或版本已变化，可选择仅存入模型库')} />}
      <div className="flex flex-wrap items-center gap-2">
        {!busy && job.remoteId && ['pending', 'downloading', 'incompatible'].includes(job.status) &&
          <button type="button" className="ui-btn ui-btn--primary ui-btn--sm"
            onClick={() => void run((signal) => poll(job, signal), '查询或下载中断，请继续查询原任务')}>{t('继续查询原任务')}</button>}
        {!busy && isOpenModelJob(job) && <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm"
          onClick={() => confirmStop ? void run(async () => { display(await dismissModelJob(job)); setSelected(''); },
            '三维建模任务已变化，请重新打开') : setConfirmStop(true)}>
          {confirmStop ? t('确认停止跟踪，远端仍可能计费') : t('停止跟踪')}
        </button>}
        {!busy && !isOpenModelJob(job) && <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm"
          onClick={() => setSelected('')}>{t('返回')}</button>}
      </div>
    </>}
    {busy && <div className="flex items-center gap-2 text-xs">
      <span className="ui-spinner" />{progress}
      <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm" onClick={() => active.current?.abort()}>
        {t('停止本地等待')}
      </button>
      <span className="ui-hint">{t('关闭窗口或停止等待不保证取消远端计费')}</span>
    </div>}
    {message && <p role="alert" className="ui-alert ui-alert--info text-xs">{t(message)}</p>}
    {rows && !busy && <details open={!nodeId && !job} className="text-xs">
      <summary className="cursor-pointer py-2">{t('本画布建模记录')} · {rows.length}</summary>
      {rows.map((row) => <button type="button" key={row.id} className="ui-btn ui-btn--ghost ui-btn--sm w-full"
        onClick={() => { setSelected(row.id); setConfirmStop(false); setMessage(''); }}>
        {new Date(row.createdAt).toLocaleString()} · {row.remoteId ?? row.id.slice(0, 8)} · {t(labels[row.status])}
      </button>)}
    </details>}
    {rows && !rows.length && !nodeId && <p className="ui-hint m-auto">{t('从画布的 3D 模型节点提交建模任务')}</p>}
  </>;
}
