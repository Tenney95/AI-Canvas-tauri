import { useState } from 'react';
import { Icon } from '@iconify/react';
import { useT } from '../../i18n';
import { initialModelView, MAX_MODEL_BOOKMARKS, MODEL_FRAMES, type ModelBookmark, type ModelView } from '../../types/model3d';
import type { ModelViewport } from '../../services/director/cinema/modelViewport';
import type { ModelOutput } from '../../services/director/cinema/modelCanvas';
import Select from '../shared/Select';

const angles = [
  ['正面', 0], ['右侧', Math.PI / 2], ['背面', Math.PI], ['左侧', -Math.PI / 2], ['俯视', 0],
] as const;

export default function ModelViewControls({ viewport, group, bookmarks, setBookmarks, switchGroup, locked, onCanvas, output }: {
  viewport: ModelViewport; group: string; bookmarks: ModelBookmark[]; setBookmarks: (items: ModelBookmark[]) => void;
  switchGroup: (name: string, view: ModelView) => void;
  locked: boolean; onCanvas: boolean; output: (target: ModelOutput, edge: 1024 | 2048) => void;
}) {
  const t = useT();
  const [settings, setSettings] = useState(() => viewport.read());
  const [edge, setEdge] = useState<1024 | 2048>(1024);
  function apply(view: ModelView) {
    viewport.apply(view);
    setSettings(viewport.read());
  }
  function remember() {
    setBookmarks([...bookmarks, { view: viewport.read(), ...(group && { group }) }]);
  }
  return <fieldset disabled={locked} className="flex min-w-0 flex-col gap-2">
    <div className="flex flex-wrap items-center gap-1">
      {angles.map(([label, offset]) => <button key={label} type="button" className="ui-btn ui-btn--ghost ui-btn--sm"
        onClick={() => apply({ ...viewport.read(), yaw: settings.front + offset,
          polar: label === '俯视' ? 0.0001 : Math.PI / 2 })}>{t(label)}</button>)}
      <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm"
        onClick={() => apply({ ...viewport.read(), front: viewport.read().yaw })}>{t('设为正面')}</button>
      <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm"
        onClick={() => apply({ ...initialModelView(settings.frame), background: settings.background,
          front: settings.front, yaw: settings.front + Math.PI / 4 })}>{t('重置视角')}</button>
      <label className="ml-auto flex items-center gap-2 text-xs">
        {t('视场角')} <input className="w-24" type="range" min={12} max={90} value={settings.fov}
          onChange={(e) => apply({ ...viewport.read(), fov: Number(e.target.value) })} />
        <span className="w-8 tabular-nums">{settings.fov}°</span>
      </label>
    </div>
    <div className="flex flex-wrap items-center gap-2">
      <Select size="sm" value={settings.frame} aria-label={t('画幅')} options={MODEL_FRAMES.map((value) => ({ value, label: value }))}
        onChange={(frame) => apply({ ...viewport.read(), frame })} />
      <Select size="sm" value={settings.background} aria-label={t('背景')}
        options={[{ value: 'studio', label: t('中性底') }, { value: 'transparent', label: t('透明底') }]}
        onChange={(background) => apply({ ...viewport.read(), background })} />
      <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm" disabled={bookmarks.length >= MAX_MODEL_BOOKMARKS}
        onClick={remember}><Icon icon="lucide:bookmark-plus" width={14} />{t('存机位')}</button>
      {bookmarks.map((item, i) => <span key={i} className="flex items-center rounded border border-canvas-border">
        <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" title={item.group ?? t('完整模型')}
          onClick={() => (item.group ?? '') === group ? apply(item.view) : switchGroup(item.group ?? '', item.view)}>
          {i + 1}
        </button>
        <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" aria-label={t('移除机位') + ' ' + (i + 1)}
          onClick={() => setBookmarks(bookmarks.filter((_, index) => index !== i))}><Icon icon="lucide:x" width={12} /></button>
      </span>)}
      <button type="button" className="ui-btn ui-btn--primary ui-btn--sm ml-auto" onClick={() => output('save', edge)}>
        <Icon icon="lucide:save" width={14} />{onCanvas ? t('保存到节点') : t('放到画布')}
      </button>
    </div>
    <div className="flex flex-wrap items-center gap-2 border-t border-canvas-border pt-2">
      <Select size="sm" value={String(edge)} aria-label={t('长边像素')} onChange={(v) => setEdge(v === '1024' ? 1024 : 2048)}
        options={['1024', '2048'].map((value) => ({ value, label: value + ' px' }))} />
      <button type="button" className="ui-btn ui-btn--primary ui-btn--sm" onClick={() => output('png', edge)}>
        <Icon icon="lucide:camera" width={14} />{t('输出视角图')}
      </button>
      {([['image', '发给生图'], ['video', '视频参考'], ['first', '用作首帧']] as const).map(([key, label]) =>
        <button key={key} type="button" className="ui-btn ui-btn--secondary ui-btn--sm"
          onClick={() => output(key, edge)}>{t(label)}</button>)}
      <span className="ui-hint ml-auto">{t('只创建节点，生成需另行确认')}</span>
    </div>
  </fieldset>;
}
