import { useState } from 'react';
import { Icon } from '@iconify/react';
import { useT } from '../../i18n';
import { useAppStore } from '../../store/useAppStore';
import { MODEL_PROFILES, modelConnections, modelOperation, type ModelProfile } from '../../services/ai/model3d/catalog';
import { modelImages, modelTexts } from '../../services/ai/model3d/inputs';
import type { ModelJobInput } from '../../types/model3dJob';
import Select from '../shared/Select';

interface Props {
  nodeId: string;
  locked: boolean;
  submit: (input: ModelJobInput) => void;
}

function suggestedProfile(nodeId: string) {
  const state = useAppStore.getState();
  const count = modelImages(nodeId, state).length;
  const operation = count > 1 ? 'multi' : !count && modelTexts(nodeId, state).length ? 'text' : 'image';
  const configured = MODEL_PROFILES.filter((item) => modelConnections(item, state.config.providers).length);
  const list = configured.length ? configured : MODEL_PROFILES;
  return list.find((item) => item.operation === operation) ?? list.find((item) => item.operation === 'image') ?? list[0];
}

export default function ModelGenerationForm(props: Props) {
  const t = useT();
  const [profile, setProfile] = useState(() => suggestedProfile(props.nodeId));
  return <fieldset disabled={props.locked} className="mx-auto flex w-full max-w-xl flex-col gap-3 py-2">
    <div className="ui-field">
      <label className="ui-label">{t('建模服务')}</label>
      <Select value={profile.id} aria-label={t('建模服务')} disabled={props.locked}
        onChange={(id) => setProfile(MODEL_PROFILES.find((item) => item.id === id)!)}
        options={MODEL_PROFILES.map((item) => ({ value: item.id, label: item.name + ' · ' + t(modelOperation(item)) }))} />
    </div>
    <Parameters key={profile.id} {...props} profile={profile} />
  </fieldset>;
}

function Parameters({ nodeId, profile, submit, locked }: Props & { profile: ModelProfile }) {
  const t = useT();
  const providers = useAppStore((s) => s.config.providers);
  const nodes = useAppStore((s) => s.nodes);
  const edges = useAppStore((s) => s.edges);
  const images = modelImages(nodeId, { nodes, edges });
  const texts = modelTexts(nodeId, { nodes, edges });
  const connections = modelConnections(profile, providers);
  const text = profile.operation === 'text';
  const multi = profile.operation === 'multi';
  const [connectionId, setConnection] = useState(connections[0]?.id);
  const [sourceIds, setSources] = useState<string[]>(() => {
    const first = text ? texts[0] : images[0];
    return first ? [first.id] : [];
  });
  const [draft, setDraft] = useState(() => nodes.find((n) => n.id === nodeId)?.data.prompt ?? '');
  const [faces, setFaces] = useState(profile.faces?.[0]);
  const [approved, setApproved] = useState<{ info: string; values: (string | undefined)[]; config: unknown }>();
  const connection = connections.find((item) => item.id === connectionId);
  const prompt = sourceIds.length ? texts.find((item) => item.id === sourceIds[0])?.text ?? '' : draft;
  const values = text ? [prompt] : sourceIds.map((id) => images.find((item) => item.id === id)?.url);
  const valid = text ? !!prompt.trim() && prompt.length <= (profile.maxPrompt ?? 0)
    : values.every(Boolean) && values.length >= (multi ? 2 : 1) && values.length <= (profile.maxImages ?? 1);
  const info = JSON.stringify([connectionId, sourceIds, faces]);
  const config = providers[connectionId];
  const confirmed = !!approved && approved.info === info && approved.config === config
    && values.every((value, i) => value === approved.values[i]);
  function toggleImage(id: string) {
    if (!multi) setSources([id]);
    else if (sourceIds.includes(id)) setSources(sourceIds.filter((s) => s !== id));
    else if (sourceIds.length < (profile.maxImages ?? 1)) setSources([...sourceIds, id]);
    setApproved(undefined);
  }
  return <>
    {connections.length ? <Select value={connectionId ?? ''} aria-label={t('厂商连接')} disabled={locked}
      options={connections.map(({ id, label }) => ({ value: id, label }))} onChange={(id) => { setConnection(id); setApproved(undefined); }} />
      : <div className="ui-alert ui-alert--info flex flex-wrap items-center gap-2">
        {t('请先配置对应的三维建模连接')}
        <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm" onClick={() => {
          const state = useAppStore.getState();
          state.setModelStudio(null);
          state.openApiKeySettings();
        }}>{t('添加厂商')}</button>
      </div>}
    {text ? <section className="ui-field">
      {texts.length > 0 && <Select value={sourceIds[0] ?? ''} aria-label={t('描述来源')} disabled={locked}
        options={[{ value: '', label: t('手动输入') }, ...texts.map(({ id, label }) => ({ value: id, label }))]}
        onChange={(id) => { setSources(id ? [id] : []); setApproved(undefined); }} />}
      <textarea className="ui-input min-h-24" rows={4} maxLength={profile.maxPrompt}
        value={prompt} readOnly={!!sourceIds.length} placeholder={t('描述物体的外形、比例和结构')}
        aria-label={t('建模描述')} onChange={(e) => { setDraft(e.target.value); setApproved(undefined); }} />
      <span className="ui-hint">{prompt.length} / {profile.maxPrompt}</span>
    </section> : <section className="ui-field">
      <h3 className="ui-label">{t(modelOperation(profile))}</h3>
      {multi && <p className="ui-hint">{t('按顺序选择同一物体的 2–4 张图片，第一张为正面。')}</p>}
      {images.length ? <div className="flex flex-wrap gap-2">
        {images.map((image) => {
          const index = sourceIds.indexOf(image.id);
          return <button key={image.id} type="button" aria-pressed={index >= 0}
            disabled={multi && index < 0 && sourceIds.length >= (profile.maxImages ?? 1)} onClick={() => toggleImage(image.id)}
            className={`flex w-28 flex-col gap-1 rounded-lg border p-1 text-xs ${index >= 0 ? 'border-brand' : 'border-canvas-border'}`}>
            <img src={image.url} alt={image.label} className="h-24 w-full rounded object-contain" />
            <span className="flex w-full items-center gap-1">
              {index >= 0 && (multi ? <b>{index === 0 ? t('正面') : index + 1}</b> : <Icon icon="lucide:check-circle" width={13} />)}
              <span className="truncate">{image.label}</span>
            </span>
          </button>;
        })}
      </div> : <p className="ui-hint">{t('请先将本地图片连到 3D 模型节点')}</p>}
      {multi && <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm"
        onClick={() => { setSources([]); setApproved(undefined); }}>{t('重新选择')}</button>}
      <p className="ui-hint">PNG / JPEG / WebP · {profile.minSide}–{profile.maxSide} px · ≤ {profile.maxImageBytes / 1048576} MiB</p>
      {profile.texture && <p className="ui-hint">{t('此版本含贴图，可查看和出图，暂不支持电影镜头。')}</p>}
    </section>}
    {profile.faces && <div className="ui-field">
      <label className="ui-label">{t('目标面数')}</label>
      <Select value={String(faces)} disabled={locked} aria-label={t('目标面数')}
        onChange={(value) => { setFaces(Number(value)); setApproved(undefined); }}
        options={profile.faces.map((n) => ({ value: String(n), label: n.toLocaleString() }))} />
    </div>}
    <p className="ui-alert ui-alert--info text-xs">
      {t('试验功能。结果必须通过本地静态 GLB 校验，格式不兼容也可能计费。')} {t('预计费用')} {profile.price} · {t('以服务商账单为准')}
    </p>
    <label className="flex items-center gap-2 text-sm">
      <input type="checkbox" disabled={!connection || !valid} checked={confirmed}
        onChange={(e) => setApproved(e.target.checked ? { info, values, config } : undefined)} />
      {t('确认将选中内容发送给该厂商并承担费用')}
    </label>
    <button type="button" className="ui-btn ui-btn--primary" disabled={!confirmed || !valid || !connection}
      onClick={() => {
        if (!valid || !connection || !confirmed) return;
        setApproved(undefined);
        submit({ profileId: profile.id, connectionId: connection.id, sourceIds, faces,
          ...(text && !sourceIds.length && { prompt }) });
      }}>{t('提交建模任务')}</button>
  </>;
}
