import { useEffect, useRef, useState } from 'react';
import { Icon } from '@iconify/react';
import { useT } from '../../i18n';
import { useAppStore } from '../../store/useAppStore';
import type { CinemaModelEntry, CinemaModelVersion } from '../../types/cinemaLibrary';
import type { CinemaPart } from '../../types/directorCinema';
import { initialModelView, type ModelView } from '../../types/model3d';
import { cinemaExample } from '../../services/director/cinema/blueprints';
import { cinemaModel, hasCinemaModel } from '../../services/director/cinema/generation';
import { importProjectModel } from '../../services/director/cinema/libraryFiles';
import { modelActor, readShapeFile, redesignModel } from '../../services/director/cinema/modelShape';
import type { ModelFraming, ModelViewport } from '../../services/director/cinema/modelViewport';
import ModelSelector from '../nodes/shared/ModelSelector';
import Select from '../shared/Select';
import CinemaModelPreview from './CinemaModelPreview';
import { cinemaImportError } from './modelLibraryActions';

export interface ShapeDraft {
  base?: { entry: CinemaModelEntry; version: CinemaModelVersion; parts: CinemaPart[] };
  part: string;
  view: ModelView;
}

export default function ModelShapeEditor({ projectId, nodeId, draft, close, saved }: {
  projectId: string; nodeId?: string; draft: ShapeDraft; close: () => void;
  saved: (entry: CinemaModelEntry, version: CinemaModelVersion, view: ModelView, duplicate: boolean) => void;
}) {
  const t = useT();
  const { base } = draft;
  const defaultText = useAppStore((s) => s.projects.find((p) => p.id === projectId)?.settings?.defaultModels?.text);
  const [model, setModel] = useState(() => cinemaModel(undefined, defaultText));
  const [name, setName] = useState(base?.entry.name ?? '');
  const [parts, setParts] = useState(() => base?.parts ?? cinemaExample().actors[0].parts);
  const [partId, setPartId] = useState(draft.part);
  const [instruction, setInstruction] = useState('');
  const [color, setColor] = useState(() => parts.find((p) => p.id === draft.part)?.pieces[0].color ?? parts[0].pieces[0].color);
  const [candidate, setCandidate] = useState<CinemaPart[]>();
  const [compare, setCompare] = useState(false);
  const [seed, setSeed] = useState(draft.view);
  const [framing, setFraming] = useState<ModelFraming>();
  const [viewport, setViewport] = useState<ModelViewport | null>(null);
  const [busy, setBusy] = useState<'load' | 'ai' | 'save'>();
  const [feedback, setFeedback] = useState('');
  const operation = useRef<AbortController | null>(null);
  useEffect(() => () => operation.current?.abort(), []);
  const showing = candidate && !compare ? candidate : parts;

  async function run(action: NonNullable<typeof busy>, work: (signal: AbortSignal) => Promise<void>) {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(action);
    setFeedback('');
    try {
      await work(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) setFeedback(action === 'load' ? '程序造型文件无效'
        : action === 'save' ? cinemaImportError(error) : error instanceof DOMException && error.name === 'AbortError'
          ? '画布已有变化，本次结果未写入' : '改型未通过，请检查文本模型、造型限制和选区');
    } finally {
      operation.current = null;
      setBusy(undefined);
    }
  }
  function pick(id: string) {
    if (candidate || busy) return;
    setPartId(id);
    setColor((parts.find((p) => p.id === id) ?? parts[0]).pieces[0].color);
  }
  function template(next: CinemaPart[]) {
    setSeed(initialModelView());
    setPartId('');
    setParts(next);
    setColor(next[0].pieces[0].color);
    setFeedback('');
  }
  function review(next?: CinemaPart[], original = false) {
    setSeed(viewport?.read() ?? seed);
    if (!next) setFraming(undefined);
    else if (!candidate) setFraming(viewport?.framing());
    setCandidate(next);
    setCompare(original);
    setFeedback('');
  }
  function generate() {
    void run('ai', async (signal) => {
      const next = await redesignModel({ projectId, nodeId, version: base?.version, name, parts, partId,
        instruction, ...model, signal });
      signal.throwIfAborted();
      review(next);
    });
  }
  function save() {
    if (!viewport || compare || !name.trim() || (base && !candidate)) return;
    const view = viewport.readForAsset();
    void run('save', async (signal) => {
      const result = await importProjectModel({ projectId, signal, assertFresh: () => {
        if (base && !useAppStore.getState().dramaAssets.cinemaModels?.includes(base.entry)) {
          throw new DOMException('Model changed', 'AbortError');
        }
      } }, { kind: 'shape', actor: modelActor(showing, name) }, name, base?.entry.id);
      signal.throwIfAborted();
      saved(result.entry, result.version, view, result.duplicate);
    });
  }

  return <div className="model-shape-editor">
    <div className="flex min-w-0 flex-1 flex-col gap-2">
      <CinemaModelPreview key={showing === parts ? 'original' : 'candidate'} projectId={projectId}
        parts={showing} group="" setGroup={() => {}} locked={!!busy || !!candidate} expanded
        initialView={seed} framing={framing} onReady={setViewport} selectedPart={candidate ? '' : partId} onPick={pick} />
      {candidate ? <div className="flex flex-wrap items-center justify-center gap-2">
        <button type="button" disabled={!!busy} aria-pressed={compare} onClick={() => review(candidate, true)}
          className={compare ? 'ui-btn ui-btn--primary' : 'ui-btn ui-btn--secondary'}>{t('原造型')}</button>
        <button type="button" disabled={!!busy} aria-pressed={!compare} onClick={() => review(candidate)}
          className={!compare ? 'ui-btn ui-btn--primary' : 'ui-btn ui-btn--secondary'}>{t('候选造型')}</button>
        <button type="button" disabled={!!busy} className="ui-btn ui-btn--ghost" onClick={() => review()}>{t('放弃候选')}</button>
      </div> : <p className="ui-hint">{t('点选部件，点击空白处选择整体')}</p>}
    </div>
    <div className="flex min-w-0 flex-col gap-3 overflow-y-auto p-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-semibold">{base ? t('改模型造型') : t('新建程序造型')}</h3>
        <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" disabled={!!busy} onClick={close}>{t('返回模型')}</button>
      </div>
      {base ? <strong className="truncate text-sm">{name}</strong> : <>
        <input className="ui-input" aria-label={t('资产名称')} placeholder={t('输入资产名称')}
          value={name} disabled={!!busy} maxLength={96} onChange={(e) => setName(e.target.value)} />
        {!candidate && <div className="flex flex-wrap gap-1">
          {(['tide', 'rail'] as const).map((kind) => <button key={kind} type="button" disabled={!!busy}
            className="ui-btn ui-btn--secondary ui-btn--sm" onClick={() => template(cinemaExample(kind).actors[0].parts)}>
            {kind === 'tide' ? t('飞行器') : t('磁浮列车')}
          </button>)}
          <label className="ui-btn ui-btn--secondary ui-btn--sm">
            {t('导入造型 JSON')}
            <input type="file" className="sr-only" accept=".json" disabled={!!busy}
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file) void run('load', async (signal) => {
                  const next = await readShapeFile(file);
                  signal.throwIfAborted();
                  template(next);
                  setName(file.name.replace(/\.json$/i, '').slice(0, 96));
                });
              }} />
          </label>
        </div>}
      </>}
      {!candidate && <>
        <Select aria-label={t('模型部件')} value={partId} onChange={pick} disabled={!!busy}
          options={[{ value: '', label: t('完整模型') }, ...parts.map((p) => ({ value: p.id, label: p.name }))]} />
        <div className="flex items-center gap-2">
          <input type="color" className="h-7 w-10 cursor-pointer rounded" aria-label={t('颜色')} value={color}
            disabled={!!busy} onChange={(e) => setColor(e.target.value)} />
          <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm" disabled={!!busy || !viewport}
            onClick={() => review(parts.map((p) => partId && p.id !== partId ? p
              : { ...p, pieces: p.pieces.map((piece) => ({ ...piece, color })) }))}>{t('预览本地换色')}</button>
        </div>
        <textarea className="ui-input min-h-24" rows={4} maxLength={2000} value={instruction} disabled={!!busy}
          placeholder={t('描述想改变的外形、结构或材质…')} aria-label={t('造型修改指令')}
          onChange={(e) => setInstruction(e.target.value)} />
        <ModelSelector nodeType="ai-text" size="sm" selectedModel={model.model} selectedProvider={model.provider}
          disabled={!!busy} persistPreference={false}
          onSelect={(option) => setModel({ model: option.value, provider: option.provider })} />
        <p className="ui-hint">{t('将造型数据与指令发送给所选文本模型，可能计费。')}</p>
        {busy === 'ai' ? <button type="button" className="ui-btn ui-btn--secondary"
          onClick={() => operation.current?.abort()}>{t('取消')}</button>
          : <button type="button" className="ui-btn ui-btn--primary"
            disabled={!!busy || !viewport || !instruction.trim() || !hasCinemaModel(model.model, model.provider)} onClick={generate}>
            <Icon icon="lucide:wand-sparkles" width={14} />{t('生成改型')}</button>}
      </>}
      {(candidate || !base) && <button type="button" disabled={!!busy || compare || !viewport || !name.trim()}
        className={candidate ? 'ui-btn ui-btn--primary' : 'ui-btn ui-btn--secondary'} onClick={save}>
        {base ? t('采用为新版本') : t('保存到资产库')}
      </button>}
      <p className="ui-hint">{t('入库后可另行保存到节点，已有镜头保持原版。')}</p>
      {busy && <span className="ui-spinner" />}
      {feedback && <p className="ui-hint" role="alert">{t(feedback)}</p>}
    </div>
  </div>;
}
