import { useState } from 'react';
import { Icon } from '@iconify/react';
import { useT } from '../../i18n';
import type { CinemaLibrary } from './useCinemaLibrary';
import './cinemaLibrary.css';

export default function CinemaImportForm({ library, mode, close }: {
  library: Pick<CinemaLibrary, 'locked' | 'add'> & { entry?: CinemaLibrary['entry']; actor?: { name: string } };
  mode: 'glb' | 'shape'; close: () => void;
}) {
  const t = useT();
  const { entry, actor, locked } = library;
  const [file, setFile] = useState<File>();
  const [source, setSource] = useState<File>();
  const [name, setName] = useState(mode === 'shape' && actor ? t(actor.name) : '');
  const [append, setAppend] = useState(false);
  const title = append && entry ? entry.name : name.trim();
  return <form className="cinema-library-form" onSubmit={(event) => {
    event.preventDefault();
    if (title && (mode === 'shape' || file)) library.add(title, append, close, file, source);
  }}>
    <h3>{mode === 'shape' ? t('保存当前造型') : t('导入三维模型')}</h3>
    <span className="ui-hint">{mode === 'shape' ? t('仅保存造型，运镜和轨迹留在镜头中。')
      : t('静态 GLB 最大 64 MB。内嵌基础色贴图仅供查看和出图。')}</span>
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
