import { useEffect, useState } from 'react';
import { Icon } from '@iconify/react';
import { useT } from '../../i18n';
import { useAppStore } from '../../store/useAppStore';
import { readModel3D, type Model3DState, type ModelView } from '../../types/model3d';
import type { ModelJob, ModelJobInput } from '../../types/model3dJob';
import { MODEL_PROFILES, TOKENHUB_3D, type ModelProfile } from '../../services/ai/model3d/catalog';
import { MAX_EDIT_BYTES } from '../../services/director/cinema/modelTopology';
import type { BrushCount, BrushMode, ModelBrush } from '../../services/director/cinema/modelBrush';
import type { ModelViewport } from '../../services/director/cinema/modelViewport';
import Select from '../shared/Select';
import CinemaModelPreview from './CinemaModelPreview';

type Granularity = 'coarse' | 'medium' | 'fine';
interface Props {
  nodeId: string;
  visible?: Model3DState;
  profile: ModelProfile;
  jobs: ModelJob[];
  locked: boolean;
  connectionId?: string;
  submit: (input: ModelJobInput, view?: ModelView) => void;
}

export default function ModelGeometryForm({ nodeId, visible, profile, jobs, locked, connectionId, submit }: Props) {
  const t = useT();
  const editing = profile.operation === 'edit';
  const projectId = useAppStore((s) => s.currentProjectId);
  const config = useAppStore((s) => connectionId && s.config.providers[connectionId]);
  const model = useAppStore((s) => s.nodes.find((n) => n.id === nodeId)?.data.model3d);
  const [base] = useState(() => readModel3D(model));
  const [openedAt] = useState(() => Date.now());
  const entry = useAppStore((s) => s.dramaAssets.cinemaModels?.find((item) => item.id === base?.binding.modelId));
  const version = entry?.versions.find((item) => item.kind === 'glb' && item.file.sha256 === base?.binding.revision);
  const visibleRevision = visible?.binding.revision;
  const origins = jobs.filter((job) => job.connectionId === connectionId && job.remoteId && job.adopted?.revision === visibleRevision
    && job.adopted?.modelId === entry?.id && ['published', 'applied'].includes(job.status)
    && MODEL_PROFILES.some((p) => p.id === job.profileId && p.provider === TOKENHUB_3D.id
      && (!p.validHours || openedAt - job.createdAt < p.validHours * 3600000)));
  const [originId, setOriginId] = useState(origins[0]?.id ?? '');
  const [url, setUrl] = useState('');
  const [granularity, setGranularity] = useState<Granularity>('medium');
  const [instruction, setInstruction] = useState('');
  const [viewport, setViewport] = useState<ModelViewport | null>(null);
  const [problem, setProblem] = useState('');
  const [brush, setBrush] = useState<ModelBrush>();
  const [mode, setMode] = useState<BrushMode>('paint');
  const [radius, setRadius] = useState(14);
  const [count, setCount] = useState<BrushCount>();
  const [whole, setWhole] = useState(false);
  const [approval, setApproval] = useState<unknown>();
  const oversize = editing && (version?.file.bytes ?? 0) > MAX_EDIT_BYTES;
  useEffect(() => { brush?.configure(locked || whole ? 'orbit' : mode, radius); }, [brush, mode, radius, locked, whole]);

  const current = readModel3D(model)?.binding;
  if (!projectId || !version || !entry || !base || base.binding.kind !== 'glb' || base.binding.group
    || visible?.binding.modelId !== entry.id || current?.modelId !== entry.id || current.revision !== visibleRevision || current.group || version.file.sha256 !== visibleRevision) {
    return <p className="ui-alert ui-alert--info">{t('请先把完整 GLB 保存到 3D 模型节点')}</p>;
  }

  function prepare(view: ModelViewport | null) {
    setViewport(view);
    setProblem('');
    setBrush(undefined);
    setCount(undefined);
    setApproval(undefined);
    if (!view || !editing || oversize) return;
    try {
      const tool = view.startBrush((next) => { setCount(next); setApproval(undefined); });
      setBrush(tool);
      setCount({ total: tool.triangles, selected: 0, area: 0 });
    } catch { setProblem('改几何需要单一、封闭、无贴图的三角网格'); }
  }
  const valid = !!connectionId && !!config && !!viewport && (editing
    ? !!brush && !!instruction.trim() && (whole || !!count?.selected)
    : originId ? origins.some((item) => item.id === originId) : url.trim().startsWith('https://'));
  const confirmed = !!config && approval === config;
  function send() {
    if (!valid || !base || !connectionId || !confirmed || locked) return;
    setApproval(undefined);
    const data = { instruction: instruction.trim(), binding: base.binding };
    const mesh: ModelJobInput['mesh'] = editing
      ? { ...data, operation: 'edit', scope: whole ? 'whole' : 'faces', selection: whole ? [] : brush!.faces() }
      : { ...data, operation: 'segment', granularity, ...(originId ? { originJobId: originId } : { url: url.trim() }) };
    submit({ profileId: profile.id, connectionId, sourceIds: [], mesh }, viewport.read());
  }
  return <div className="model-shape-editor model-geometry-editor">
    <div className="flex min-w-0 flex-1 flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <strong className="max-w-full truncate">{entry.name} · v{entry.versions.indexOf(version) + 1}</strong>
        <span>{(version.file.bytes / 1048576).toFixed(2)} MiB</span>
        {count && <span className="ui-hint ml-auto">{t('已选 {n} 面，预计影响约 {area} 面，共 {total} 面',
          { n: count.selected, area: whole ? count.total : count.area, total: count.total })}</span>}
      </div>
      <CinemaModelPreview projectId={projectId} version={version} group="" setGroup={() => {}} showGroups={false}
        brushMode={brush && !locked && !whole && mode !== 'orbit' ? mode : undefined}
        initialView={visible.view} onReady={prepare} locked={locked} expanded />
      {brush && !whole && <div className="flex flex-wrap items-center gap-1">
        {([['orbit', '旋转', 'lucide:rotate-3d'], ['paint', '刷选', 'lucide:brush'], ['erase', '擦除', 'lucide:eraser']] as const)
          .map(([key, label, icon]) => <button key={key} type="button" aria-pressed={mode === key} onClick={() => setMode(key)}
            className={`ui-btn ui-btn--sm ${mode === key ? 'ui-btn--primary' : 'ui-btn--secondary'}`}>
            <Icon icon={icon} width={14} />{t(label)}</button>)}
        <input type="range" min={2} max={60} value={radius} className="w-24" aria-label={t('笔刷半径')}
          onChange={(event) => setRadius(Number(event.target.value))} />
        <span className="ui-hint tabular-nums">{radius} px</span>
        <button className="ui-btn ui-btn--ghost ui-btn--sm ml-auto" type="button" onClick={() => brush.clear()}>{t('清空选区')}</button>
      </div>}
    </div>
    <div className="flex min-w-0 flex-col gap-3 overflow-y-auto p-2">
      {editing ? <>
        <p className="ui-hint">{t('仅限完整、封闭、无贴图的单一网格，最多 50 万三角面、24 MiB。')}</p>
        {oversize || problem ? <p className="ui-alert ui-alert--info text-xs">
          {t(oversize ? '选面改型仅支持不超过 24 MiB 的 GLB' : problem)}</p> : <>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={whole} onChange={(e) => {
              setWhole(e.target.checked); brush?.clear(); setApproval(undefined);
            }} />{t('允许改变整个模型')}
          </label>
          {!whole && <p className="ui-hint">{t('蓝色为已刷选面，橙色为按 16³ 网格估算的邻域。实际改动可能超出选区。')}</p>}
        </>}
      </> : <>
        <p className="ui-hint">{t('将原 GLB 链接交给腾讯分割。先下载核对摘要，不自动上传本地文件。')}</p>
        {(origins.length > 0 || originId) && <Select size="sm" value={originId} disabled={locked}
          aria-label={t('分割文件来源')} onChange={(id) => { setOriginId(id); setApproval(undefined); }}
          options={[...origins.map((job) => ({ value: job.id, label: t('原任务') + ' · ' + job.remoteId })),
            { value: '', label: t('输入同版链接') }]} />}
        {!originId && <input type="url" className="ui-input" aria-label={t('同版 GLB 地址')} autoComplete="off"
          value={url} onChange={(e) => { setUrl(e.target.value); setApproval(undefined); }} placeholder="https://…/model.glb" />}
        <Select value={granularity} size="sm" disabled={locked} aria-label={t('分割粒度')}
          options={[{ value: 'coarse', label: t('粗分割') }, { value: 'medium', label: t('中等粒度') }, { value: 'fine', label: t('精细分割') }]}
          onChange={(v) => { setGranularity(v as Granularity); setApproval(undefined); }} />
      </>}
      <textarea className="ui-input min-h-24" rows={3} maxLength={profile.maxPrompt} value={instruction}
        aria-label={t('造型修改指令')} placeholder={editing ? t('描述要改变的结构或轮廓') : t('希望分出的部件（可选）')}
        onChange={(event) => { setInstruction(event.target.value); setApproval(undefined); }} />
      <div className="ui-alert ui-alert--info text-xs">
        {editing && <p>{t('将完整原始 GLB、选区和指令发给 Meshy。返回无贴图网格，装配组可能改变。')}</p>}
        <p>{t('试验功能。结果必须通过本地静态 GLB 校验，格式不兼容也可能计费。')}</p>
        <strong>{t('预计费用')} {profile.price} · {t('以服务商账单为准')}</strong>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={confirmed} disabled={!valid}
          onChange={(event) => setApproval(event.target.checked ? config : undefined)} />
        {t('确认将选中内容发送给该厂商并承担费用')}
      </label>
      <button type="button" className="ui-btn ui-btn--primary" disabled={!confirmed || !valid || locked} onClick={send}>
        {t('提交建模任务')}
      </button>
    </div>
  </div>;
}
