import { useEffect, useRef, useState } from 'react';
import { Icon } from '@iconify/react';
import { useT } from '../../i18n';
import { useAppStore } from '../../store/useAppStore';
import type { ModelStudioRequest } from '../../store/store.ui';
import type { CinemaModelEntry, CinemaModelVersion } from '../../types/cinemaLibrary';
import { importProjectModel } from '../../services/director/cinema/libraryFiles';
import ModalOverlay from '../shared/ModalOverlay';
import PopupCloseButton from '../shared/PopupCloseButton';
import Select from '../shared/Select';
import CinemaModelPreview from './CinemaModelPreview';
import CinemaImportForm from './CinemaImportForm';
import { cinemaImportError, saveModelCopy } from './modelLibraryActions';
import './modelStudio.css';

const empty: CinemaModelEntry[] = [];

export default function ModelStudio({ request }: { request: ModelStudioRequest }) {
  const t = useT();
  const { projectId } = request;
  const models = useAppStore((s) => s.dramaAssets.cinemaModels ?? empty);
  const setModelStudio = useAppStore((s) => s.setModelStudio);
  const [pin, setPin] = useState(request.selection);
  const [group, setGroup] = useState(pin?.group ?? '');
  const [importing, setImporting] = useState(!!request.importing);
  const [feedback, setFeedback] = useState('');
  const [locked, setLocked] = useState(false);
  const operation = useRef<AbortController | null>(null);
  useEffect(() => () => { operation.current?.abort(); }, []);
  const entry = models.find((m) => m.id === pin?.modelId);
  const version = entry?.versions.find((v) => v.kind === pin?.kind && v.file.sha256 === pin.revision);

  function close() {
    operation.current?.abort();
    setModelStudio(null);
  }
  function choose(item: CinemaModelEntry, selected = item.versions.at(-1)!) {
    setPin({ modelId: item.id, revision: selected.file.sha256, kind: selected.kind });
    setGroup('');
    setFeedback('');
  }
  async function run(work: (signal: AbortSignal) => Promise<void>, error: (reason: unknown) => string) {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setLocked(true);
    setFeedback('');
    try {
      await work(controller.signal);
    } catch (cause) {
      if (!controller.signal.aborted) setFeedback(error(cause));
    } finally {
      if (!controller.signal.aborted) setLocked(false);
      operation.current = null;
    }
  }
  function add(name: string, asVersion: boolean, done: () => void, file?: File, source?: File) {
    if (!file || (asVersion && !entry)) return;
    void run(async (signal) => {
      const result = await importProjectModel({ projectId, signal }, { kind: 'glb', file, source },
        name, asVersion ? entry?.id : undefined);
      signal.throwIfAborted();
      done();
      choose(result.entry, result.version);
      if (result.duplicate) setFeedback('该版本已在资产库中');
    }, cinemaImportError);
  }
  function save(item: CinemaModelEntry, selected: CinemaModelVersion, source = false) {
    void run((signal) => saveModelCopy(projectId, item, selected, source, signal),
      () => '无法读取三维资产，请检查项目文件');
  }

  return <ModalOverlay isOpen ariaLabel={t('三维模型')} onClose={close} closeOnBackdrop={false}
    className="model-studio" zIndex={340}>
    <div className="flex items-center gap-2 border-b border-canvas-border p-3">
      <Icon icon="lucide:box" width={17} />
      <h2 className="mr-auto font-semibold">{t('三维模型')}</h2>
      {!importing && <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm"
        disabled={locked} onClick={() => { setFeedback(''); setImporting(true); }}>{t('导入 GLB')}</button>}
      <PopupCloseButton onClick={close} />
    </div>
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
      {importing ? <div className="m-auto w-full max-w-sm p-3">
        <CinemaImportForm mode="glb" library={{ add, entry, locked }}
          close={() => { setImporting(false); setFeedback(''); }} />
      </div> : <>
        <div className="flex flex-wrap items-center gap-2">
          {!!models.length && <Select className="min-w-0 flex-1" value={entry?.id ?? ''} disabled={locked}
            aria-label={t('三维模型')} placeholder={t('选择三维模型')}
            options={models.map(({ id, name }) => ({ value: id, label: name }))}
            onChange={(id) => { const next = models.find((m) => m.id === id); if (next) choose(next); }} />}
          {entry && <Select value={version?.file.sha256 ?? ''} aria-label={t('资产版本')} disabled={locked}
            options={entry.versions.map((v, i) => ({ value: v.file.sha256, label: 'v' + (i + 1) })).reverse()}
            onChange={(hash) => { const v = entry.versions.find((it) => it.file.sha256 === hash); if (v) choose(entry, v); }} />}
        </div>
        {entry && version ? <>
          <CinemaModelPreview key={version.file.sha256} projectId={projectId} version={version}
            group={group} setGroup={setGroup} locked={locked} expanded />
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" disabled={locked}
              onClick={() => save(entry, version)}>
              <Icon icon="lucide:download" width={14} />{t('原文件另存为')} · {version.kind === 'shape' ? 'JSON' : 'GLB'}
            </button>
            {version.source && <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" disabled={locked}
              onClick={() => save(entry, version, true)}><Icon icon="lucide:download" width={14} />Sculta</button>}
          </div>
        </> : <p className="ui-hint m-auto">{pin ? t('三维资产版本缺失，请重新选择') : t('选择三维模型')}</p>}
      </>}
      {locked && <span className="ui-spinner mx-auto" />}
      {feedback && <p role="status" className="ui-hint">{t(feedback)}</p>}
    </div>
  </ModalOverlay>;
}
