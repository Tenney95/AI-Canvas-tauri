import { useState } from 'react';
import { Icon } from '@iconify/react';
import { useT } from '../../i18n';
import { useAppStore } from '../../store/useAppStore';
import { MODEL_PROFILES, modelConnections, type ModelProfile } from '../../services/ai/model3d/catalog';
import { modelImages } from '../../services/ai/model3d/inputs';
import type { ModelJobInput } from '../../types/model3dJob';
import Select from '../shared/Select';

interface Props {
  nodeId: string;
  locked: boolean;
  submit: (input: ModelJobInput) => void;
}

export default function ModelGenerationForm(props: Props) {
  const t = useT();
  const [profile, setProfile] = useState(MODEL_PROFILES[0]);
  return <fieldset disabled={props.locked} className="mx-auto flex w-full max-w-xl flex-col gap-3 py-2">
    <div className="ui-field">
      <label className="ui-label">{t('建模服务')}</label>
      <Select value={profile.id} aria-label={t('建模服务')}
        onChange={(id) => setProfile(MODEL_PROFILES.find((item) => item.id === id)!)}
        options={MODEL_PROFILES.map((item) => ({ value: item.id, label: item.name }))} />
    </div>
    <Parameters key={profile.id} {...props} profile={profile} />
  </fieldset>;
}

function Parameters({ nodeId, profile, submit }: Props & { profile: ModelProfile }) {
  const t = useT();
  const providers = useAppStore((s) => s.config.providers);
  const nodes = useAppStore((s) => s.nodes);
  const edges = useAppStore((s) => s.edges);
  const images = modelImages(nodeId, { nodes, edges });
  const connections = modelConnections(profile, providers);
  const [connectionId, setConnection] = useState(connections[0]?.id);
  const [sourceId, setSourceId] = useState(images[0]?.id);
  const source = images.find((item) => item.id === sourceId);
  const [faces, setFaces] = useState(profile.faces?.[0]);
  const [confirmed, setConfirmed] = useState(false);
  const connection = connections.find((item) => item.id === connectionId);
  return <>
    {connections.length ? <Select value={connectionId ?? ''} aria-label={t('厂商连接')}
      options={connections.map(({ id, label }) => ({ value: id, label }))} onChange={(id) => { setConnection(id); setConfirmed(false); }} />
      : <div className="ui-alert ui-alert--info flex flex-wrap items-center gap-2">
        {t('请先配置对应的三维建模连接')}
        <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm" onClick={() => {
          const state = useAppStore.getState();
          state.setModelStudio(null);
          state.openApiKeySettings();
        }}>{t('添加厂商')}</button>
      </div>}
    <section className="ui-field">
      <h3 className="ui-label">{t('单图生成白模')}</h3>
      {images.length ? <div className="flex flex-wrap gap-2">
        {images.map((image) => <button key={image.id} type="button" aria-pressed={image.id === sourceId}
          onClick={() => { setSourceId(image.id); setConfirmed(false); }}
          className={`flex w-28 flex-col gap-1 rounded-lg border p-1 text-xs ${image.id === sourceId ? 'border-brand' : 'border-canvas-border'}`}>
          <img src={image.url} alt={image.label} className="h-24 w-full rounded object-contain" />
          <span className="flex w-full items-center gap-1">
            {image.id === sourceId && <Icon icon="lucide:check-circle" width={13} />}
            <span className="truncate">{image.label}</span>
          </span>
        </button>)}
      </div> : <p className="ui-hint">{t('请先将本地图片连到 3D 模型节点')}</p>}
      <p className="ui-hint">PNG / JPEG / WebP · {profile.minSide}–{profile.maxSide} px · ≤ {profile.maxImageBytes / 1048576} MiB</p>
    </section>
    {profile.faces && <div className="ui-field">
      <label className="ui-label">{t('目标面数')}</label>
      <Select value={String(faces)} aria-label={t('目标面数')} onChange={(value) => { setFaces(Number(value)); setConfirmed(false); }}
        options={profile.faces.map((n) => ({ value: String(n), label: n.toLocaleString() }))} />
    </div>}
    <p className="ui-alert ui-alert--info text-xs">
      {t('试验功能。结果必须通过本地静态 GLB 校验，格式不兼容也可能计费。')} {t('预计费用')} {profile.price} · {t('以服务商账单为准')}
    </p>
    <label className="flex items-center gap-2 text-sm">
      <input type="checkbox" disabled={!connection || !source} checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
      {t('确认将选中内容发送给该厂商并承担费用')}
    </label>
    <button type="button" className="ui-btn ui-btn--primary" disabled={!confirmed || !source || !connection}
      onClick={() => { if (source && connection) { setConfirmed(false);
        submit({ profileId: profile.id, connectionId: connection.id, sourceIds: [source.id], faces });
      } }}>{t('提交建模任务')}</button>
  </>;
}
