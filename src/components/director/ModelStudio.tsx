import { useEffect, useRef, useState } from 'react';
import { Icon } from '@iconify/react';
import { useT } from '../../i18n';
import { useAppStore } from '../../store/useAppStore';
import type { ModelStudioRequest } from '../../store/store.ui';
import type { CinemaModelEntry, CinemaModelVersion } from '../../types/cinemaLibrary';
import { initialModelView, readModel3D, type ModelPass, type ModelView } from '../../types/model3d';
import { writeModelToCanvas, type ModelOutput } from '../../services/director/cinema/modelCanvas';
import type { ModelViewport } from '../../services/director/cinema/modelViewport';
import { isTauriEnv } from '../../services/fileService';
import ModelGenerationPanel from './ModelGenerationPanel';
import ModelViewControls from './ModelViewControls';
import { importProjectModel, loadModelShape } from '../../services/director/cinema/libraryFiles';
import ModelShapeEditor, { type ShapeDraft } from './ModelShapeEditor';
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
  const { projectId, nodeId } = request;
  const [saved] = useState(() => readModel3D(useAppStore.getState().nodes.find((n) => n.id === nodeId)?.data.model3d));
  const [viewport, setViewport] = useState<ModelViewport | null>(null);
  const [seed, setSeed] = useState(() => saved?.view ?? initialModelView());
  const [bookmarks, setBookmarks] = useState(saved?.bookmarks ?? []);
  const models = useAppStore((s) => s.dramaAssets.cinemaModels ?? empty);
  const setModelStudio = useAppStore((s) => s.setModelStudio);
  const [pin, setPin] = useState(request.selection);
  const [group, setGroup] = useState(pin?.group ?? '');
  const [part, setPart] = useState('');
  const [geometryAction, setGeometryAction] = useState<'edit' | 'segment'>();
  const [editing, setEditing] = useState<ShapeDraft | undefined>(() => request.newShape ? { part: '', view: seed } : undefined);
  const [generating, setGenerating] = useState(() => !!request.jobs || !!(nodeId && !saved &&
    useAppStore.getState().edges.some((edge) => edge.target === nodeId)));
  const desktop = isTauriEnv();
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
    setPart('');
    setPin({ modelId: item.id, revision: selected.file.sha256, kind: selected.kind });
    const switching = pin?.modelId === item.id;
    setSeed(switching ? viewport?.read() ?? seed : initialModelView());
    if (!switching) { setGroup(''); setBookmarks([]); }
    setFeedback(switching ? '已保留相对机位，请检查模型朝向和比例' : '');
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
  function switchGroup(name: string, view?: ModelView) {
    setPart('');
    setSeed(view ?? initialModelView(viewport?.read().frame));
    setGroup(name);
  }
  function editShape() {
    if (!entry || version?.kind !== 'shape' || !viewport) return;
    const view = viewport.read();
    void run(async (signal) => {
      const parts = await loadModelShape(projectId, version);
      signal.throwIfAborted();
      setSeed(view);
      setEditing({ base: { entry, version, parts }, view, part });
    }, () => '无法读取三维资产，请检查项目文件');
  }
  function editGeometry(action: 'edit' | 'segment') {
    const current = readModel3D(useAppStore.getState().nodes.find((n) => n.id === nodeId)?.data.model3d);
    if (!nodeId || !current || current.binding.group || current.binding.modelId !== entry?.id
      || current.binding.revision !== pin?.revision || group) {
      setFeedback('请先把完整 GLB 保存到 3D 模型节点');
      return;
    }
    if (viewport) setSeed(viewport.read());
    setGeometryAction(action);
    setGenerating(true);
    setFeedback('');
  }
  function output(target: ModelOutput, edge: 1024 | 2048, pass: ModelPass = 'color') {
    if (!pin || !viewport) return;
    void run(async (signal) => {
      const binding = { kind: pin.kind, modelId: pin.modelId, revision: pin.revision, ...(group && { group }) };
      const selected = viewport.parts.find((item) => item.id === part);
      const result = await writeModelToCanvas({ projectId, nodeId, signal, target,
        model: { binding, view: viewport.read(), bookmarks },
        png: viewport.capture(target === 'save' ? 512 : edge, pass === 'mask' ? 'color' : pass),
        pass, part: selected, mask: pass === 'mask' ? viewport.capture(edge, 'mask') : undefined,
        depth: pass === 'depth' ? viewport.depth() : undefined });
      signal.throwIfAborted();
      if (target === 'save' && nodeId) { setFeedback('模型版本、封面和机位已保存到节点'); return; }
      const state = useAppStore.getState();
      if (state.assetsPanelOpen && state.assetsPanelMode !== 'drawer') state.setAssetsPanelOpen(false);
      if (result.fallback) state.showToast('当前视频模型未确认支持该角色，已保留视角图');
      close();
      requestAnimationFrame(() => window.dispatchEvent(new CustomEvent('canvas-focus-node',
        { detail: { nodeId: result.id, pulse: true } })));
    }, (error) => error instanceof DOMException && error.name === 'AbortError'
      ? '画布已变化，请重新操作' : '视角图未能保存，请检查项目存储');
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
    <div className="flex flex-wrap items-center gap-2 border-b border-canvas-border p-3">
      <Icon icon="lucide:box" width={17} />
      <h2 className="mr-auto font-semibold">{t('三维模型')}</h2>
      {desktop && !importing && !editing && <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm" disabled={locked}
        onClick={() => {
          if (viewport) setSeed(viewport.read());
          setGeometryAction(undefined);
          setGenerating(!generating);
          setFeedback('');
        }}>
        <Icon icon={generating ? 'lucide:arrow-left' : 'lucide:wand-sparkles'} width={14} />
        {generating ? t('返回模型') : nodeId ? t('AI 建模') : t('建模任务')}
      </button>}
      {desktop && !importing && !generating && !editing && <>
        <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm" disabled={locked} onClick={() => {
          if (viewport) setSeed(viewport.read());
          setFeedback('');
          setEditing({ part: '', view: initialModelView() });
        }}>{t('新建程序造型')}</button>
        <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm"
          disabled={locked} onClick={() => {
            if (viewport) setSeed(viewport.read());
            setFeedback(''); setImporting(true);
          }}>{t('导入 GLB')}</button>
      </>}
      <PopupCloseButton onClick={close} />
    </div>
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
      {!desktop ? <p className="ui-hint m-auto">{t('仅桌面版可查看本地模型')}</p> : editing ?
        <ModelShapeEditor draft={editing} projectId={projectId} nodeId={nodeId} close={() => setEditing(undefined)}
          saved={(item, next, view, duplicate) => {
            choose(item, next);
            setSeed(view);
            setGroup('');
            setEditing(undefined);
            setFeedback(duplicate ? '该版本已在资产库中' : '入库后可另行保存到节点，已有镜头保持原版。');
          }} /> : generating ?
        <ModelGenerationPanel projectId={projectId} nodeId={nodeId} initial={geometryAction}
          visible={pin && !group ? { binding: pin, view: seed } : undefined}
          onAdopt={(job) => {
          if (job.adopted) {
            setPin(job.adopted);
            setPart('');
            setGroup('');
            const selected = readModel3D(useAppStore.getState().nodes.find((n) => n.id === nodeId)?.data.model3d);
            setSeed(job.status === 'applied' && selected ? selected.view : initialModelView());
            setBookmarks(job.status === 'applied' ? selected?.bookmarks ?? [] : []);
          }
          setFeedback(job.status === 'applied' ? '模型已入库并绑定节点' : '模型已入库，节点未修改');
          setGenerating(false);
        }} /> : importing ? <div className="m-auto w-full max-w-sm p-3">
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
            group={group} setGroup={switchGroup} locked={locked} expanded initialView={seed} onReady={setViewport}
            selectedPart={part} onPick={setPart} />
          {viewport && <ModelViewControls key={version.file.sha256 + group} viewport={viewport} group={group}
            switchGroup={switchGroup} bookmarks={bookmarks} setBookmarks={setBookmarks} locked={locked}
            onCanvas={!!nodeId} output={output} part={part} setPart={setPart} editShape={version.kind === 'shape' ? editShape : undefined} />}
          <div className="flex flex-wrap items-center gap-2">
            {version.kind === 'glb' && <>
              <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm" disabled={locked || !viewport || viewport.textured}
                onClick={() => editGeometry('edit')}><Icon icon="lucide:brush" width={14} />{t('云端改几何')}</button>
              <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm" disabled={locked || !viewport}
                onClick={() => editGeometry('segment')}>{t('智能分割模型')}</button>
            </>}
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
