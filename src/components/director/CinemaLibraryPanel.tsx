import { useState } from 'react';
import { Icon } from '@iconify/react';
import { useT } from '../../i18n';
import type { CinemaScene } from '../../types/directorCinema';
import Select from '../shared/Select';
import CinemaModelPreview from './CinemaModelPreview';
import { useCinemaLibrary, type CinemaLibrary } from './useCinemaLibrary';
import type { CinemaEditor } from './useCinemaEditor';
import './cinemaLibrary.css';

function ImportForm({ library, mode, close }: {
  library: CinemaLibrary; mode: 'glb' | 'shape'; close: () => void;
}) {
  const t = useT();
  const { entry, actor, locked } = library;
  const [file, setFile] = useState<File>();
  const [source, setSource] = useState<File>();
  const [name, setName] = useState(mode === 'shape' ? t(actor.name) : '');
  const [append, setAppend] = useState(false);
  const title = append && entry ? entry.name : name.trim();
  return <form className="cinema-library-form" onSubmit={(event) => {
    event.preventDefault();
    if (title && (mode === 'shape' || file)) library.add(title, append, close, file, source);
  }}>
    <h3>{mode === 'shape' ? t('保存当前造型') : t('导入三维模型')}</h3>
    <span className="ui-hint">{mode === 'shape' ? t('仅保存造型，运镜和轨迹留在镜头中。')
      : t('选择静态 GLB，支持纯色材质和部件分组，最大 64 MB。')}</span>
    {mode === 'glb' && <>
      <label className="cinema-file-choice ui-btn ui-btn--secondary">
        <Icon icon="lucide:box" width={15} /><span className="truncate">{file?.name ?? t('选择 GLB 文件')}</span>
        <input type="file" accept=".glb" aria-label={t('选择 GLB 文件')} disabled={locked} onChange={(event) => {
          const picked = event.target.files?.[0];
          setFile(picked);
          if (picked) setName(picked.name.replace(/\.glb$/i, '').slice(0, 96));
          setSource(undefined);
        }} />
      </label>
      <label className="cinema-file-choice ui-btn ui-btn--ghost" aria-disabled={!file}>
        <Icon icon="lucide:paperclip" width={14} /><span className="truncate">{source?.name ?? t('附加 Sculta 源文件（可选）')}</span>
        <input key={file?.name} type="file" accept=".sculta" aria-label={t('附加 Sculta 源文件（可选）')}
          disabled={locked || !file} onChange={(event) => setSource(event.target.files?.[0])} />
      </label>
    </>}
    {entry && <label className="cinema-library-check">
      <input type="checkbox" checked={append} disabled={locked} onChange={(event) => setAppend(event.target.checked)} />
      {t('作为「{name}」的新版本', { name: entry.name })}
    </label>}
    {!append && <label className="ui-field">{t('资产名称')}
      <input className="ui-input" type="text" required disabled={locked} maxLength={96} value={name}
        onChange={(event) => setName(event.target.value)} placeholder={t('输入资产名称')} />
    </label>}
    <div className="cinema-library-actions">
      <button className="ui-btn ui-btn--secondary ui-btn--sm" type="button" onClick={close} disabled={locked}>{t('返回')}</button>
      <button className="ui-btn ui-btn--primary ui-btn--sm" type="submit" disabled={locked || !title || (mode === 'glb' && !file)}>
        {t('保存到资产库')}</button>
    </div>
  </form>;
}

function SyncForm({ library }: { library: CinemaLibrary }) {
  const t = useT();
  const { checked, setChecked, links, closeLinks, entry, locked, version } = library;
  if (!links || !entry || !version) return null;
  return <div className="cinema-library-form">
    <h3>{t('同步到其他镜头')}</h3>
    <div className="cinema-row"><Icon icon="lucide:box" width={16} />
      <strong className="truncate">{entry.name}</strong><span>v{entry.versions.indexOf(version) + 1}</span></div>
    <p className="ui-hint">{t('只更新勾选镜头中的同一资产，保留运镜、轨迹和其他对象。')}</p>
    {links.links.length ? links.links.map((shot) => (
      <label key={shot.nodeId} className="cinema-library-check cinema-link-row">
        <input type="checkbox" disabled={locked} checked={checked.includes(shot.nodeId)}
          onChange={(e) => setChecked(e.target.checked ? [...checked, shot.nodeId] : checked.filter((id) => id !== shot.nodeId))} />
        <span>{shot.title}<small>{shot.actors.map((a) => t(a.name)).join(' · ')}</small></span>
      </label>
    )) : <p>{t('当前画布没有其他镜头引用此资产的不同版本。')}</p>}
    {links.unavailable > 0 && <p className="cinema-alert">{t('{count} 个镜头无法读取，未列入同步', { count: links.unavailable })}</p>}
    <div className="cinema-library-actions">
      <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm" disabled={locked} onClick={closeLinks}>{t('返回')}</button>
      <button type="button" className="ui-btn ui-btn--primary ui-btn--sm" disabled={locked || !checked.length} onClick={library.sync}>
        {t('确认同步 {count} 个镜头', { count: checked.length })}</button>
    </div>
  </div>;
}

function ModelDetails({ library }: { library: CinemaLibrary }) {
  const t = useT();
  const { actor, entry, version, projectId, locked, group, setGroup, fit, setFit } = library;
  if (!entry || !version || !projectId) return null;
  const same = actor.model?.modelId === entry.id && actor.model?.revision === version.file.sha256
    && (actor.model.group ?? '') === group && (version.kind !== 'glb' || !!actor.model.fit === fit);
  const index = entry.versions.indexOf(version);
  return <div className="cinema-library-detail">
    <div className="cinema-row">
      <h3 className="truncate" title={entry.name} tabIndex={-1}>{entry.name}</h3>
      <Select value={String(index)} onChange={(v) => library.choose(entry, entry.versions[Number(v)])}
        options={entry.versions.map((_, i) => ({ value: String(i), label: 'v' + (i + 1) })).reverse()}
        size="sm" disabled={locked || entry.versions.length === 1} aria-label={t('资产版本')} />
    </div>
    <CinemaModelPreview key={version.file.sha256} projectId={projectId} version={version} group={group}
      setGroup={setGroup} locked={locked} />
    <div className="cinema-row cinema-library-download">
      <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" disabled={locked} title={t('原文件另存为')}
        onClick={() => library.saveCopy()}>
        <Icon icon="lucide:download" width={13} />{version.kind === 'glb' ? 'GLB' : 'JSON'}
        <small>{version.file.bytes < 1048576 ? `${Math.ceil(version.file.bytes / 1024)} KB`
          : `${(version.file.bytes / 1048576).toFixed(1)} MB`}</small>
      </button>
      {version.source && <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" disabled={locked}
        onClick={() => library.saveCopy(true)}><Icon icon="lucide:download" width={13} />Sculta</button>}
    </div>
    {version.kind === 'glb' && <label className="cinema-library-check"><input type="checkbox" disabled={locked} checked={fit}
      onChange={(event) => setFit(event.target.checked)} />{t('适配原对象大小')}</label>}
    <div className="cinema-library-actions">
      <button type="button" className="ui-btn ui-btn--primary ui-btn--sm" disabled={locked || same}
        onClick={() => library.preview()}>{same ? t('当前版本') : t('试用替换')}</button>
      <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm" disabled={locked} onClick={library.listShots}>
        <Icon icon="lucide:git-branch" width={14} />{t('同步到镜头')}</button>
    </div>
    {actor.model && <button type="button" disabled={locked} className="ui-btn ui-btn--ghost ui-btn--sm"
      onClick={() => library.preview(true)}>{actor.model.kind === 'glb' ? t('恢复原造型') : t('解除版本绑定')}</button>}
  </div>;
}

export default function CinemaLibraryPanel({ editor, scene }: { editor: CinemaEditor; scene: CinemaScene }) {
  const t = useT();
  const library = useCinemaLibrary(editor, scene);
  const { locked, models, actor, feedback } = library;
  const [form, setForm] = useState<'glb' | 'shape'>();
  const [query, setQuery] = useState('');
  const visible = models.filter((m) => m.name.toLowerCase().includes(query.trim().toLowerCase()))
    .sort((a, b) => Number(b.id === actor.model?.modelId) - Number(a.id === actor.model?.modelId));
  const targetLabel = models.length ? t('替换对象') : t('场景对象');
  if (form) return <ImportForm library={library} mode={form} close={() => { setForm(undefined); setQuery(''); }} />;
  if (library.links) return <SyncForm library={library} />;
  return <div className="cinema-library">
    <div className="cinema-library-target">
      <span className="ui-hint">{targetLabel}</span>
      <Select value={actor.id} size="sm" disabled={locked} aria-label={targetLabel}
        options={scene.actors.map((a) => ({ value: a.id, label: t(a.name) }))}
        onChange={(actorId) => editor.select({ actorId }, true)} />
    </div>
    <div className="cinema-library-actions">
      <button className="ui-btn ui-btn--secondary ui-btn--sm" type="button" disabled={locked} onClick={() => setForm('glb')}>
        <Icon icon="lucide:folder-input" width={14} />{t('导入 GLB')}</button>
      <button className="ui-btn ui-btn--secondary ui-btn--sm" type="button" disabled={locked || actor.model?.kind === 'glb'}
        onClick={() => setForm('shape')}><Icon icon="lucide:package-plus" width={14} />{t('造型入库')}</button>
    </div>
    {feedback && <span className="ui-hint" role="status">{t(feedback)}</span>}
    {!models.length ? <div className="cinema-library-empty">
      <Icon icon="lucide:boxes" width={34} />
      <h3>{t('项目三维资产库')}</h3>
      <p>{t('导入 GLB 或保存当前对象的造型，在其他镜头中复用。')}</p>
      <p>{t('模型随项目导出，每个镜头独立选择版本。')}</p>
    </div> : <>
      <ModelDetails library={library} />
      <div className="cinema-library-list">
        <label className="cinema-library-search"><Icon icon="lucide:search" width={14} />
          <input type="search" className="ui-input" placeholder={t('搜索项目模型')} aria-label={t('搜索项目模型')}
            value={query} onChange={(event) => setQuery(event.target.value)} />
        </label>
        {visible.map((item) => (
          <button className="cinema-object" key={item.id} aria-pressed={item.id === library.entry?.id}
            disabled={locked} type="button" title={item.name} onClick={(event) => {
              library.choose(item);
              const panel = event.currentTarget.closest('.cinema-side');
              panel?.scrollTo({ top: 0 });
              if (!event.detail) panel?.querySelector<HTMLElement>('.cinema-library-detail h3')?.focus({ preventScroll: true });
            }}>
            <Icon icon={item.versions.at(-1)?.kind === 'glb' ? 'lucide:box' : 'lucide:shapes'} width={16} />
            <span className="truncate">{item.name}</span>
            <span className="cinema-spacer" />
            {actor.model?.modelId === item.id && <Icon icon="lucide:pin" width={13} />}
            <small>v{item.versions.length}</small>
          </button>
        ))}
        {!visible.length && <span className="ui-hint">{t('没有匹配的模型')}</span>}
      </div>
    </>}
  </div>;
}
