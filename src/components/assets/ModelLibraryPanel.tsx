import { useState } from 'react';
import { Icon } from '@iconify/react';
import { useT } from '../../i18n';
import { useAppStore } from '../../store/useAppStore';
import { isTauriEnv } from '../../services/fileService';

export default function ModelLibraryPanel() {
  const t = useT();
  const projectId = useAppStore((s) => s.currentProjectId);
  const models = useAppStore((s) => s.dramaAssets.cinemaModels);
  const open = useAppStore((s) => s.setModelStudio);
  const ready = useAppStore((s) => s.projectLoadStatus === 'ready');
  const [query, setQuery] = useState('');
  const visible = models?.filter(({ name }) => name.toLowerCase().includes(query.trim().toLowerCase()));
  if (!projectId || !ready || !isTauriEnv()) return <p className="ui-hint m-auto p-3">
    {isTauriEnv() ? t('请先打开项目') : t('仅桌面版可查看本地模型')}
  </p>;
  return <section className="flex min-h-0 flex-1 flex-col gap-3 p-3" aria-label={t('三维模型')}>
    <div className="flex flex-wrap items-center gap-2">
      <input type="search" value={query} className="ui-input min-w-32 flex-1" placeholder={t('搜索项目模型')}
        aria-label={t('搜索项目模型')} onChange={(e) => setQuery(e.target.value)} />
      <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm" onClick={() => open({ projectId, jobs: true })}>
        <Icon icon="lucide:history" width={14} />{t('建模任务')}
      </button>
      <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm" onClick={() => open({ projectId, newShape: true })}>
        <Icon icon="lucide:shapes" width={14} />{t('新建程序造型')}
      </button>
      <button type="button" className="ui-btn ui-btn--primary ui-btn--sm"
        onClick={() => open({ projectId, importing: true })}>
        <Icon icon="lucide:folder-input" width={14} />{t('导入 GLB')}
      </button>
    </div>
    <div className="grid min-h-0 flex-1 auto-rows-min grid-cols-[repeat(auto-fill,minmax(min(100%,220px),1fr))] gap-2 overflow-y-auto p-1">
      {visible?.map((entry) => {
        const version = entry.versions.at(-1)!;
        return <button type="button" key={entry.id} className="ui-card ui-card--interactive"
          onClick={() => open({ projectId, selection: {
            modelId: entry.id, revision: version.file.sha256, kind: version.kind,
          } })}>
          <span className="flex w-full items-center gap-3 p-3">
            <Icon icon={version.kind === 'glb' ? 'lucide:box' : 'lucide:shapes'} width={23} className="shrink-0" />
            <span className="min-w-0 flex-1">
              <strong className="block truncate" title={entry.name}>{entry.name}</strong>
              <span className="ui-hint">{version.kind === 'glb' ? 'GLB' : t('程序造型')} · v{entry.versions.length}</span>
            </span>
            <Icon icon="lucide:maximize-2" width={14} />
          </span>
        </button>;
      })}
      {!visible?.length && <div className="col-span-full flex flex-col items-center gap-3 p-6 text-center text-canvas-text-muted">
        <Icon icon="lucide:box" width={32} />
        <p className="ui-hint">{models?.length ? t('没有匹配的模型') : t('导入 GLB，或在 AI 电影动画中选择「造型入库」。')}</p>
      </div>}
    </div>
  </section>;
}
